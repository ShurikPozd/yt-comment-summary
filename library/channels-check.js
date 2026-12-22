// «Моя библиотека» → «Подписки»: проверка подписок, «Отписаться» и «Популярное на канале».
//
// Список подписок и популярные видео читаются через вкладку YouTube (playlists-main.js),
// последние видео каналов — из открытых лент YouTube (RSS, без входа и ключей), не чаще
// 6 запросов в секунду. Итог помнится неделю (IndexedDB, «subs:check»). Отписка — только
// по вашей кнопке, с подтверждением и «Вернуть».

import { icon } from "../sidepanel/icons.js";
import { IC, dg, dropChannel, toast } from "./digest.js";
import { $, esc, nf, plural, state } from "./state.js";
import { kv } from "./store.js";
import { QUIET, judge, parseRss, span } from "./channels-core.js";
import { ago, fmtLen } from "./view-lib.js";
import { releaseTab, yt } from "./youtube.js";

const KEEP = 7 * 864e5;
const PER_SEC = 6;
const PAGE = 30; // строк в разделе, дальше — «Показать все»

const sc = { open: false, list: [], feeds: {}, at: 0, busy: false, done: 0, stop: false, err: "", quiet: QUIET[1], all: new Set(), top: new Map() };

const chUrl = (id) => `https://www.youtube.com/channel/${encodeURIComponent(id)}`;
const free = () => (state.syncing || dg.loading || sc.busy ? null : releaseTab().catch(() => {}));
const WHY = {
  loggedout: "Войдите в аккаунт YouTube в этом браузере — список подписок виден только вам.",
  denied: "YouTube не пустил к подпискам. Откройте YouTube и войдите заново.",
};

// ---------- отписаться / вернуть ----------
// Первое нажатие спрашивает прямо на кнопке, второе — отписывает
export async function unsubscribe(btn, id, name) {
  const calm = () => {
    delete btn.dataset.sure;
    btn.classList.remove("danger");
    btn.innerHTML = `${IC.unsub(16)}Отписаться`;
  };
  if (!btn.dataset.sure) {
    btn.dataset.sure = String(Date.now());
    btn.classList.add("danger");
    btn.innerHTML = `${icon("close", { size: 16 })}Точно отписаться?`;
    setTimeout(() => btn.isConnected && !btn.disabled && calm(), 4000);
    return;
  }
  if (Date.now() - Number(btn.dataset.sure) < 600) return; // двойной щелчок — ещё не «да»
  btn.disabled = true;
  try {
    await yt("subscription", { channelId: id, on: false });
  } catch (e) {
    btn.disabled = false;
    calm();
    return toast(esc(WHY[e?.code] || "YouTube не ответил — подписка осталась. Попробуйте ещё раз"));
  } finally {
    void free();
  }
  const back = dropChannel(id);
  const row = sc.list.find((c) => c.id === id);
  sc.list = sc.list.filter((c) => c.id !== id);
  void save();
  render();
  toast(`Вы отписались от «${esc(name)}»`, async () => {
    try {
      await yt("subscription", { channelId: id, on: true });
      back();
      if (row) sc.list.push(row);
      void save();
      render();
      toast(`Снова подписаны на «${esc(name)}»`);
    } catch (e) {
      toast("Не получилось подписаться обратно — откройте канал на YouTube");
    } finally {
      void free();
    }
  });
}

// ---------- популярное на канале ----------
async function loadTop(id) {
  const got = sc.top.get(id);
  if (got && got !== "err") return;
  sc.top.set(id, "load");
  paintTop(id);
  try {
    const r = await yt("channelTop", { channelId: id });
    sc.top.set(id, r?.items || []);
  } catch (e) {
    sc.top.set(id, "err");
  }
  void free();
  paintTop(id);
}
export function topHtml(id) {
  const t = sc.top.get(id);
  if (t === "load") return `<div class="sc-note">Смотрю, что на канале популярно…</div>`;
  if (t === "err") return `<div class="sc-note">YouTube не ответил — попробуйте ещё раз</div>`;
  if (!t?.length) return `<div class="sc-note">Видео на канале нет</div>`;
  return `<ul class="st-vs sc-top">${t
    .slice(0, 6)
    .map(
      (x) => `<li><a class="st-v" href="https://www.youtube.com/watch?v=${esc(x.id)}" target="_blank" rel="noopener" title="${esc(x.title)}">
      <span class="st-v-th"><img loading="lazy" decoding="async" alt="" src="https://i.ytimg.com/vi/${esc(x.id)}/mqdefault.jpg" />${x.len ? `<span class="dur">${fmtLen(x.len)}</span>` : ""}</span>
      <span class="st-v-tx"><b>${esc(x.title)}</b><span>${esc([x.views, x.ago].filter(Boolean).join(" · "))}</span></span>
    </a></li>`
    )
    .join("")}</ul>`;
}
function paintTop(id) {
  for (const el of document.querySelectorAll(`[data-top-box="${CSS.escape(id)}"]`)) el.innerHTML = topHtml(id);
}
export function toggleTop(btn, id) {
  const boxes = [...document.querySelectorAll(`[data-top-box="${CSS.escape(id)}"]`)];
  const on = boxes.some((b) => b.hidden);
  for (const b of boxes) b.hidden = !on;
  btn.setAttribute("aria-expanded", String(on));
  if (on) void loadTop(id);
}

// ---------- проверка ----------
const save = () => kv("subs:check", { at: sc.at, list: sc.list, feeds: sc.feeds }).catch(() => {});

async function run(fresh) {
  if (sc.busy) return;
  Object.assign(sc, { busy: true, stop: false, err: "", done: 0 });
  render();
  try {
    if (fresh || !sc.list.length) {
      const seen = new Map();
      let token = null;
      for (let p = 0; p < 40; p++) {
        const r = await yt("subsList", token ? { token } : {});
        for (const c of r?.items || []) seen.set(c.id, c);
        if (!r?.next || sc.stop) break;
        token = r.next;
      }
      // остановили, не дочитав список, — остаётся прежний (в первый раз — никакого)
      if (!sc.stop) sc.list = [...seen.values()];
    }
    const now = Date.now();
    const need = sc.list.filter((c) => fresh || !(now - (sc.feeds[c.id]?.t || 0) < KEEP)); // прежний ответ живёт, пока не придёт новый
    sc.done = sc.list.length - need.length;
    render();
    let i = 0;
    const worker = async () => {
      while (i < need.length && !sc.stop) {
        const c = need[i++];
        const t0 = Date.now();
        const f = await feedOf(c.id);
        if (f) sc.feeds[c.id] = { t: Date.now(), v: judge(f) };
        sc.done++;
        bar();
        await new Promise((r) => setTimeout(r, Math.max(0, (4 / PER_SEC) * 1000 - (Date.now() - t0))));
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    if (!sc.stop) {
      sc.at = Date.now();
      const ids = new Set(sc.list.map((c) => c.id));
      sc.feeds = Object.fromEntries(Object.entries(sc.feeds).filter(([id]) => ids.has(id)));
    }
    await save();
  } catch (e) {
    sc.err = WHY[e?.code] || "YouTube не ответил. Попробуйте ещё раз чуть позже.";
  }
  sc.busy = false;
  void free();
  render();
}
// лента канала; удалённый или пустой канал YouTube отдаёт как 404 — «не ответил»
async function feedOf(id) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), 12000);
  try {
    const r = await fetch(`https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(id)}`, { credentials: "omit", signal: ac.signal });
    return r.ok ? parseRss(await r.text()) : null;
  } catch (e) {
    return null;
  } finally {
    clearTimeout(t);
  }
}

// ---------- отрисовка ----------
function bar() {
  const el = $("#dcheck .sc-prog");
  if (!el) return;
  el.querySelector("span").textContent = `${nf.format(sc.done)} из ${nf.format(sc.list.length)}`;
  el.querySelector(".wl-bar > div").style.width = `${sc.list.length ? Math.round((sc.done / sc.list.length) * 100) : 0}%`;
}
function row(c) {
  const v = sc.feeds[c.id]?.v || {};
  const ava = /^https:\/\/yt\d?\.(?:ggpht|googleusercontent)\.com\/[^'"()\s\\]+$/.test(c.avatar || "") ? c.avatar : "";
  const sub = [v.odd ? v.reasons.join("; ") : "", v.last ? `последнее видео ${Date.now() - v.last > 60 * 864e5 ? `${span(Date.now() - v.last)} назад` : ago(v.last)}` : ""].filter(Boolean).join(" · ");
  return `<li class="sc-row">
    <div class="sc-line">
      ${ava ? `<span class="d-ava big"><img loading="lazy" alt="" src="${esc(ava)}" referrerpolicy="no-referrer" /></span>` : `<span class="d-ava big none">${esc((c.name || "?").charAt(0).toUpperCase())}</span>`}
      <div class="sc-tx"><b title="${esc(c.name)}">${esc(c.name)}</b><small>${esc(sub.replace(/^./, (x) => x.toUpperCase()))}</small></div>
      <div class="d-gacts">
        <button type="button" class="ghost" data-sc-top="${esc(c.id)}" aria-expanded="false">${icon("eye", { size: 16 })}Что за канал</button>
        <button type="button" class="ghost" data-sc-open="${esc(c.id)}" title="Открыть канал на YouTube">${icon("external", { size: 16 })}Канал</button>
        <button type="button" class="ghost" data-sc-unsub="${esc(c.id)}" data-name="${esc(c.name)}">${IC.unsub(16)}Отписаться</button>
      </div>
    </div>
    <div class="sc-topbox" data-top-box="${esc(c.id)}" hidden></div>
  </li>`;
}
function section(key, title, why, list, extra = "") {
  const shown = sc.all.has(key) ? list : list.slice(0, PAGE);
  return `<section class="qt-sec sc-sec">
    <div class="sc-h"><div><h3>${title}<span class="qt-n">${nf.format(list.length)}</span></h3><p>${why}</p></div>${extra}</div>
    ${list.length ? `<ul class="sc-list">${shown.map(row).join("")}</ul>` : `<div class="sc-note">Таких нет</div>`}
    ${list.length > shown.length ? `<button type="button" class="ghost qt-more" data-sc="all" data-key="${key}">Показать все · ${nf.format(list.length)}</button>` : ""}
  </section>`;
}
function render() {
  const box = $("#dcheck");
  document.body.classList.toggle("sc-open", sc.open);
  box.hidden = !sc.open;
  if (!sc.open) return void (box.innerHTML = "");
  const val = (c) => sc.feeds[c.id]?.v;
  const odd = sc.list.filter((c) => val(c)?.odd);
  const quiet = sc.list.filter((c) => !val(c)?.odd && val(c)?.quiet >= sc.quiet).sort((a, b) => val(a).last - val(b).last);
  const mute = sc.list.filter((c) => !val(c) || val(c).quiet == null).length;
  const n = sc.list.length;
  const years = { 180: "полгода", 365: "год", 730: "два года" };
  box.innerHTML = `<section class="tidy qt sc" aria-label="Проверка подписок">
    <div class="td-top"><b>Проверка подписок</b><button type="button" class="ghost" data-sc="close">${icon("close", { size: 16 })}Закрыть</button></div>
    ${sc.err ? `<div class="td-msg wl-err">${esc(sc.err)}</div>` : ""}
    ${
      sc.busy
        ? `<div class="qt-check sc-prog" role="status"><div class="qt-check-t"><b>${n ? "Смотрю, когда каналы выпускали видео" : "Читаю список подписок"}</b><span>${n ? `${nf.format(sc.done)} из ${nf.format(n)}` : ""}</span></div><div class="wl-bar"><div style="width:${n ? Math.round((sc.done / n) * 100) : 0}%"></div></div><button type="button" class="ghost" data-sc="stop">${icon("close", { size: 16 })}Остановить</button></div>`
        : n
          ? `<div class="sc-sum"><span>${nf.format(n)} ${plural(n, "подписка", "подписки", "подписок")}${sc.at ? ` · проверено ${ago(sc.at)}` : ""}${mute ? ` · без ответа ${nf.format(mute)}` : ""}</span><button type="button" class="ghost" data-sc="again">${icon("refresh", { size: 16 })}Проверить заново</button></div>`
          : `<div class="sc-sum"><span>Подписки ещё не проверены</span><button type="button" class="ghost" data-sc="again">${icon("refresh", { size: 16 })}Проверить</button></div>`
    }
    ${
      n && (!sc.busy || sc.at)
        ? section("odd", "Подозрительные", "Похоже, канал сменил хозяина или тему. Это догадка по последним 15 видео — загляните, прежде чем отписываться", odd) +
          section("quiet", "Давно молчат", `Не выпускали видео больше чем ${years[sc.quiet]}`, quiet, `<div class="st-range" role="radiogroup" aria-label="Сколько молчат">${QUIET.map((d) => `<button type="button" role="radio" data-sc-quiet="${d}" aria-checked="${d === sc.quiet}">${years[d].replace(/^./, (x) => x.toUpperCase())}</button>`).join("")}</div>`)
        : ""
    }
  </section>`;
}

export async function openCheck() {
  sc.open = true;
  if (!sc.at && !sc.busy) {
    const old = await kv("subs:check").catch(() => null);
    if (old?.list) Object.assign(sc, { at: Number(old.at) || 0, list: old.list, feeds: old.feeds || {} });
  }
  render();
  window.scrollTo({ top: 0 });
  if (!sc.busy && Date.now() - sc.at > KEEP) void run(Boolean(sc.at));
}
export function closeCheck() {
  sc.open = false;
  render();
}

// выбрали канал слева, «Новые / Вся неделя», ищете или ушли в другой раздел — снова лента
const away = () => sc.open && closeCheck();
document.addEventListener("ytcs-lib:digest-shown", away);
$("#q").addEventListener("input", away);

$("#dcheck").addEventListener("click", (e) => {
  const t = e.target;
  const un = t.closest("[data-sc-unsub]");
  if (un) return void unsubscribe(un, un.dataset.scUnsub, un.dataset.name);
  const top = t.closest("[data-sc-top]");
  if (top) return toggleTop(top, top.dataset.scTop);
  const op = t.closest("[data-sc-open]");
  if (op) return void chrome.tabs.create({ url: chUrl(op.dataset.scOpen) });
  const q = t.closest("[data-sc-quiet]");
  if (q) {
    sc.quiet = Number(q.dataset.scQuiet);
    return render();
  }
  const a = t.closest("[data-sc]");
  if (!a) return;
  if (a.dataset.sc === "close") closeCheck();
  else if (a.dataset.sc === "stop") sc.stop = true;
  else if (a.dataset.sc === "again") void run(true);
  else if (a.dataset.sc === "all") {
    sc.all.add(a.dataset.key);
    render();
  }
});
