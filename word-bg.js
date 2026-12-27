// «Уточнить перевод» в карточке перевода слова (lookup.js): слово и соседние фразы уходят боту
// (POST /api/word), он спрашивает ИИ на Cloudflare — запас Groq не тратится. Старый бот этого
// адреса не знает и отвечает 404: тоже без запроса к Groq.
// {type:"word:ready"} → {ok} — есть ли секрет бота (без него кнопки нет);
// {type:"word:known", …место} → {known} — ответ, который уже получали (без запроса);
// {type:"word:exact", …место, word, phrase, text} → {ok, word, note, phrase} | {ok:false, kind, text}.
// Место — videoId, at (время фразы и место в строке) и само выражение: повторный щелчок
// берёт ответ из памяти браузера и запас ИИ не тратит.

import { serverSettings } from "./bot-settings.js";

import { keepAlive } from "./keep-alive.js";
export const WORD_PATH = "/api/word";
export const WORD_STORE = "wordExact"; // { ключ: { w, n, p, t } }
export const WORD_KEEP = 300; // столько ответов помним
export const WORD_TIMEOUT_MS = 80000;

const line = (s, cap) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, cap);

/** Ключ ответа: видео, место, выражение. Пусто — место непонятно */
export function wordKey({ videoId, at, word } = {}) {
  const w = line(word, 400);
  return /^[A-Za-z0-9_-]{6,20}$/.test(String(videoId)) && w ? `${videoId}|${line(at, 40)}|${w}` : "";
}

export function wordBody({ word, phrase, text } = {}) {
  const w = line(word, 401);
  if (!w || w.length > 400) return null;
  const p = line(phrase, 800) || w;
  return { word: w, phrase: p, text: line(text, 1500) || p };
}

/** Ответ бота → итог для карточки. status: 0 — нет сети, -1 — не дождались */
export function wordResult(status, data) {
  const word = typeof data?.word === "string" ? line(data.word, 400) : "";
  if (status === 200 && word) return { ok: true, word, note: typeof data.note === "string" ? line(data.note, 200) : "", phrase: typeof data.phrase === "string" ? line(data.phrase, 1200) : "" };
  const [kind, text] =
    status === 0
      ? ["net", "Нет связи — уточнить не вышло"]
      : status === 429
        ? ["limit", "Уточнения на сегодня кончились"]
        : status === 403
          ? ["setup", "Сервер не принял ключ"]
          : status === 404
            ? ["old", "Сервер ещё не умеет уточнять"]
            : ["ai", "Уточнить не вышло — попробуйте позже"];
  return { ok: false, kind, text };
}

/** Новый ответ в память; больше предела — забываем самые старые */
export function rememberWord(map, key, r, now = Date.now(), keep = WORD_KEEP) {
  const all = { ...(map && typeof map === "object" ? map : {}), [key]: { w: r.word, n: r.note, p: r.phrase, t: now } };
  return Object.fromEntries(Object.entries(all).sort((a, b) => (b[1]?.t || 0) - (a[1]?.t || 0)).slice(0, keep));
}

export function knownWord(map, key) {
  const v = key ? map?.[key] : null;
  return v && typeof v.w === "string" && v.w ? { ok: true, word: v.w, note: String(v.n || ""), phrase: String(v.p || "") } : null;
}

async function botConfig() {
  const s = await serverSettings();
  return { baseUrl: String(s.baseUrl || "").replace(/\/+$/, ""), token: String(s.token || "") };
}
const loadAll = async () => (await chrome.storage.local.get(WORD_STORE))[WORD_STORE] || {};

let saving = Promise.resolve(); // записи — по очереди: два ответа сразу не затрут друг друга
const save = (key, r) =>
  (saving = saving.then(async () => chrome.storage.local.set({ [WORD_STORE]: rememberWord(await loadAll(), key, r) })).catch(() => {}));

const inflight = new Map(); // ключ → Promise: двойное нажатие — один запрос

export async function exactWord(m) {
  const key = wordKey(m);
  const body = wordBody(m);
  if (!key || !body) return wordResult(400);
  if (inflight.has(key)) return inflight.get(key);
  const job = (async () => {
    const known = knownWord(await loadAll(), key);
    if (known) return known;
    const { baseUrl, token } = await botConfig();
    if (!baseUrl || !token) return wordResult(403);
    let status = 0;
    let data = null;
    const release = keepAlive(); // бот может просыпаться до минуты
    const signal = AbortSignal.timeout(WORD_TIMEOUT_MS);
    try {
      const r = await fetch(baseUrl + WORD_PATH, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Sec-Token": token },
        body: JSON.stringify(body),
        signal,
      });
      status = r.status;
      data = await r.json().catch(() => null);
    } catch (e) {
      status = signal.aborted ? -1 : 0;
    } finally {
      release();
    }
    const res = wordResult(status, data);
    if (res.ok) await save(key, res);
    return res;
  })();
  inflight.set(key, job);
  try {
    return await job;
  } finally {
    inflight.delete(key);
  }
}

// (globalThis.chrome?. — модуль проверяют и в node, без браузера)
globalThis.chrome?.runtime?.onMessage.addListener((msg, sender, sendResponse) => {
  const type = msg?.type;
  if ((type !== "word:ready" && type !== "word:known" && type !== "word:exact") || !sender.tab) return;
  const answer =
    type === "word:ready"
      ? botConfig().then(({ baseUrl, token }) => ({ ok: Boolean(baseUrl && token) }))
      : type === "word:known"
        ? loadAll().then((all) => ({ known: knownWord(all, wordKey(msg)) }))
        : exactWord(msg);
  answer.then(sendResponse, () => sendResponse(type === "word:exact" ? wordResult(-1) : {}));
  return true;
});
