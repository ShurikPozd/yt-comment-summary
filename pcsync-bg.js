// Одна очередь и заметки на нескольких компьютерах — обмен с ботом (/api/ext-sync).
//
// Общее состояние хранит бот; слияние — здесь (pcsync-core.js). Один обмен:
//   1) спросить бота, есть ли новое (have — отпечаток последнего виденного);
//   2) сложить своё: прошлое общее состояние + что изменилось здесь, слить с новым,
//      записать в хранилище — внутри очереди записи фона, чтобы ничего не затереть;
//   3) если у нас есть чего нет у бота — отправить (base — отпечаток, поверх которого).
//      Бот ответил 409 — другой компьютер успел раньше: слить с его состоянием и повторить.
//
// Когда: через минуту после изменения очереди или заметок, через 5 минут — после изменения
// одного только места просмотра, при запуске браузера и раз в 5 минут, пока открыт YouTube
// (вместе с отметками с телефона, yqsync-bg.js). Без бота или секрета — молча ничего.

import { serverSettings } from "./bot-settings.js";
import { applyState, cleanState, merge, noteChanges, prune, sameState, stamp } from "./pcsync-core.js";

export const PC_SYNC_KEY = "pcSync"; // { on, rev, clean, at (последний удачный), err, tried }
const STATE = "pcSyncState"; // общее состояние, каким этот компьютер видел его в последний раз
const DIRTY = "pcSyncDirty"; // журнал: что и когда здесь менялось с последнего обмена
const DATA = ["queue", "queuePos", "tcNotes"];
const ALARM = "ytcs-pcsync";
const SOON = 60 * 1000;
const POS_SOON = 5 * 60 * 1000;
const RETRY = 10 * 60 * 1000;
const TIMEOUT = 60 * 1000; // бот на бесплатном Render просыпается до ~50 с
const RECHECK = 1500;

let serial = (fn) => fn();
let journal = Promise.resolve(); // записи в журнал — по одной
let running = null;

/** background.js отдаёт сюда свою очередь записи (qSerial): очередь пишется только через неё. */
export function initPcSync({ serial: s }) {
  serial = s;
}

const get = (keys) => chrome.storage.local.get(keys);
const inJournal = (fn) => (journal = journal.then(fn, fn));

async function gzip(text) {
  return new Uint8Array(await new Response(new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer());
}
async function unpack(b64) {
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const text = await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"))).text();
  const s = cleanState(JSON.parse(text));
  if (!s) throw new Error("Бот прислал непонятное состояние");
  return s;
}

async function ask(s, query, body) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), TIMEOUT);
  try {
    const r = await fetch(`${s.baseUrl.replace(/\/+$/, "")}/api/ext-sync?${new URLSearchParams(query)}`, {
      method: "POST",
      headers: { "Content-Type": "application/gzip", "X-Sec-Token": s.token },
      ...(body ? { body } : {}),
      signal: ac.signal,
    });
    const d = await r.json().catch(() => ({}));
    if (r.status === 404) throw new Error("Бот ещё не умеет — обновите бота");
    if (r.status !== 409 && (!r.ok || !d.ok)) throw new Error(d.error || `Бот ответил ${r.status}`);
    return { rev: String(d.rev || ""), state: d.state ? await unpack(d.state) : null, conflict: r.status === 409 };
  } catch (e) {
    throw e?.name === "AbortError" ? new Error("Бот не ответил за 60 с (просыпается?)") : e;
  } finally {
    clearTimeout(t);
  }
}

// сложить своё с общим и записать; → { state, rev, need } — need: у бота этого ещё нет
function absorb({ rev, state: remote }) {
  return serial(() =>
    inJournal(async () => {
      for (;;) {
        const r = await get([...DATA, STATE, DIRTY, PC_SYNC_KEY]);
        const now = Date.now();
        const prev = r[STATE] || null;
        const mine = stamp(prev, r, r[DIRTY], now);
        const state = prune(remote ? merge(mine, remote) : mine, now);
        const st = r[PC_SYNC_KEY] || {};
        const need = remote ? !sameState(state, remote) : !st.clean || st.rev !== rev || !prev || !sameState(state, prev);
        const patch = applyState(state, r);
        // заметки пишут и страницы YouTube, мимо фона: изменились, пока считали, — пересчитать
        if (patch.tcNotes && !sameState((await get("tcNotes")).tcNotes ?? null, r.tcNotes ?? null)) continue;
        await chrome.storage.local.set({ ...patch, [STATE]: state, [DIRTY]: {}, [PC_SYNC_KEY]: { ...st, rev, clean: !need } });
        return { state, need, notes: patch.tcNotes || null, before: r.tcNotes || {} };
      }
    })
  );
}

// Страница YouTube могла прочитать заметки до нашей записи и записать после — тогда
// заметки с другого компьютера пропали бы здесь, а потом и везде. Проверяем и возвращаем.
async function recheckNotes({ notes, before }) {
  if (!notes) return;
  await new Promise((r) => setTimeout(r, RECHECK));
  const { tcNotes = {} } = await get("tcNotes");
  let lost = 0;
  const next = { ...tcNotes };
  for (const [id, v] of Object.entries(notes)) {
    const had = new Set((before[id]?.items || []).map((x) => x.at));
    const have = new Set((next[id]?.items || []).map((x) => x.at));
    const back = v.items.filter((x) => !had.has(x.at) && !have.has(x.at));
    if (!back.length) continue;
    lost += back.length;
    next[id] = { ...v, ...next[id], items: [...(next[id]?.items || []), ...back].sort((a, b) => a.t - b.t || a.at - b.at) };
  }
  if (lost) await chrome.storage.local.set({ tcNotes: next });
}

async function patchStatus(patch) {
  await inJournal(async () => {
    const st = (await get(PC_SYNC_KEY))[PC_SYNC_KEY] || {};
    await chrome.storage.local.set({ [PC_SYNC_KEY]: { ...st, ...patch } });
  });
}

async function exchange() {
  const s = await serverSettings();
  if (!s.baseUrl || !s.token) return { skip: "setup" };
  const st = (await get(PC_SYNC_KEY))[PC_SYNC_KEY] || {};
  if (st.on === false) return { skip: "off" };
  // Chrome вправе усыпить фон, пока бот просыпается (ответа нет дольше 30 с), — тогда до catch
  // дело не дойдёт. Поэтому повтор ставим заранее, а после удачного обмена снимаем.
  const spare = await later(RETRY);
  try {
    let got = await ask(s, { have: st.rev || "" });
    for (let i = 0; ; i++) {
      const mine = await absorb(got);
      await recheckNotes(mine);
      if (!mine.need) break;
      if (i >= 4) throw new Error("Другой компьютер меняет очередь прямо сейчас — попробую позже");
      const r = await ask(s, { base: got.rev }, await gzip(JSON.stringify(mine.state)));
      if (!r.conflict) {
        await patchStatus({ rev: r.rev, clean: true });
        break;
      }
      got = r;
    }
    await patchStatus({ at: Date.now(), err: "" });
    if (spare) await cancelSpare(spare);
    return { ok: true };
  } catch (e) {
    const err = String(e?.message || e);
    await patchStatus({ err, tried: Date.now() });
    await later(RETRY);
    return { err };
  }
}

/** Обмен; два одновременных вызова — один обмен. */
export function syncPc() {
  if (running) return running;
  running = exchange()
    .catch((e) => ({ err: String(e?.message || e) }))
    .finally(() => (running = null));
  return running;
}

// будильник не позже чем через ms (уже стоящий раньше — не отодвигаем); → когда, если поставили
async function later(ms) {
  const when = Date.now() + ms;
  const cur = await chrome.alarms.get(ALARM).catch(() => null);
  if (cur && cur.scheduledTime <= when) return 0;
  await chrome.alarms.create(ALARM, { when }).catch(() => {});
  return when;
}

// снять запасной повтор — если за время обмена его не заменил более ранний (ваша новая правка)
const cancelSpare = (when) =>
  inJournal(async () => {
    const cur = await chrome.alarms.get(ALARM).catch(() => null);
    if (cur && cur.scheduledTime >= when - 1000) await chrome.alarms.clear(ALARM).catch(() => {});
  });

export const setupPcSync = () => later(SOON);

async function onLocalChange(ch) {
  await inJournal(async () => {
    const r = await get([DIRTY, PC_SYNC_KEY]);
    // журнал ведём и при выключенном обмене: иначе после включения старые правки сошли бы
    // за сегодняшние и перебили более новые с другого компьютера
    await chrome.storage.local.set({ [DIRTY]: noteChanges(r[DIRTY], ch, Date.now()) });
    if (r[PC_SYNC_KEY]?.on === false) return;
    await later(ch.queue || ch.tcNotes ? SOON : POS_SOON);
  });
}

// обработчики — сразу при загрузке фона (так MV3 будит его по будильнику);
// вне расширения (проверки в Node) chrome нет — тогда ничего не вешаем
if (globalThis.chrome?.alarms && globalThis.chrome?.storage?.onChanged && globalThis.chrome?.runtime?.onMessage) {
  chrome.storage.onChanged.addListener((ch, area) => {
    // вместе с STATE пишем только мы сами: это чужие изменения, а не ваши
    if (area === "local" && !ch[STATE] && DATA.some((k) => ch[k])) void onLocalChange(ch);
  });
  chrome.alarms.onAlarm.addListener((a) => {
    if (a.name === ALARM) void syncPc();
  });
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === "pcsync:now") {
      void syncPc().then(sendResponse);
      return true;
    }
    if (msg?.type === "pcsync:toggle") {
      void patchStatus({ on: Boolean(msg.on), err: "" })
        .then(() => (msg.on ? later(SOON) : null))
        .then(() => sendResponse({ ok: true }));
      return true;
    }
  });
}
