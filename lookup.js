"use strict";

// «Перевод слова» в открытом видео и в Shorts: услышали незнакомое слово — нажали Q.
//  - видео на паузе, внизу плеера — фразы за последние секунды (субтитры YouTube включать не нужно);
//  - щелчок по слову — рядом карточка: перевод слова и всей фразы; провели по нескольким — вместе;
//  - щелчок по времени — повторить это место; колесо вверх — более ранние фразы;
//  - Q или Esc — закрыть: видео идёт дальше с того же места (стояло на паузе — так и останется).
//    Нажали «воспроизвести» сами — окно просто уходит;
//  - «Уточнить перевод» в карточке — только по нажатию: слово и соседние фразы уходят боту и к ИИ (word-bg.js),
//    ответ запоминается. Нет ключа бота — нет и кнопки.
// Пока Q не нажали, здесь ничего не работает и ничего не грузится. Фразы — тем же путём, что «Поиск
// по речи» (__ytcsGetTranscript), логика — lookup-core.js, перевод — translate.js (Chrome, бесплатно).
(() => {
  if (window.top !== window || globalThis.__ytcsLookup) return;
  const C = globalThis.__ytcsLookupCore;
  const T = globalThis.__ytcsTranslate;
  const S = globalThis.__ytcsSpeechCore;
  if (!C || !T || !S) return;

  const OLDER = 25; // столько более ранних фраз держим над видимыми и добавляем при прокрутке

  const alive = () => {
    try {
      return Boolean(chrome.runtime?.id);
    } catch (e) {
      return false;
    }
  };
  // в Shorts плеер свой; страница обычного видео при этом может остаться в документе, скрытая
  const SHORTS = /^\/shorts\/([A-Za-z0-9_-]{6,20})/;
  const inShorts = () => SHORTS.test(location.pathname);
  const player = () => (inShorts() ? [...document.querySelectorAll("#shorts-player")].find((p) => p.getClientRects().length) || null : document.querySelector("#movie_player"));
  const video = () => player()?.querySelector("video.html5-main-video") || player()?.querySelector("video") || null;
  const adShowing = () => Boolean(player()?.classList.contains("ad-showing"));
  const videoIdNow = () => (location.pathname === "/watch" ? new URLSearchParams(location.search).get("v") : SHORTS.exec(location.pathname)?.[1] || null);

  // ---------- фразы: один раз на видео ----------
  const cache = new Map(); // id → { state: "loading" | "ok" | "none" | "error", segs, lang: Promise<"en">, at, done }
  function load(id) {
    let c = cache.get(id);
    // ошибка — спросить снова; «нет субтитров» — тоже не навсегда: YouTube мог временно отдать пусто
    if (c && c.state !== "error" && !(c.state === "none" && Date.now() - c.at > 30000)) return c;
    c = { state: "loading", segs: [], lang: null, at: Date.now(), done: null };
    cache.delete(id);
    cache.set(id, c);
    if (cache.size > 4) cache.delete(cache.keys().next().value);
    const get = globalThis.__ytcsGetTranscript || ((v) => globalThis.__ytcsTranscript.fetchTranscript(v, {}));
    c.done = Promise.resolve()
      .then(() => get(id))
      .then((r) => {
        c.segs = C.clean(r?.segments);
        c.state = c.segs.length ? "ok" : "none";
        if (c.state === "ok") void langOf(c);
      })
      .catch((e) => {
        console.warn("[ytcs] перевод слова: субтитры не загрузились", e);
        c.state = "error";
      });
    return c;
  }

  // язык — по всему видео; не определился (словарь ещё не скачан) — при щелчке по слову спросим снова
  function langOf(c) {
    const text = C.sample(c.segs);
    c.lang ||= C.russian(text)
      ? Promise.resolve(T.target)
      : T.detect(text).catch(() => {
          c.lang = null;
          return "und";
        });
    return c.lang;
  }

  // ---------- перевод ----------
  const memo = new Map(); // «язык|текст» → Promise<перевод>
  // ход скачивания словаря — в открытой карточке, какое бы слово ни щёлкнули
  function onProgress(p) {
    const el = ui.open && p < 1 && ui.card.querySelector(".tr.pending");
    if (!el) return;
    el.classList.add("msg");
    el.textContent = `Скачиваю словарь… ${Math.round(p * 100)} %`;
    placeCard();
  }
  function translate(lang, text) {
    const key = lang + "|" + text;
    let p = memo.get(key);
    if (!p) {
      p = T.translate(text, { from: lang, onProgress });
      memo.set(key, p);
      p.catch(() => memo.delete(key));
      if (memo.size > 400) memo.delete(memo.keys().next().value);
    }
    return p;
  }
  const whyNot = (e) =>
    e?.name === "NotAllowedError"
      ? "Щёлкните слово ещё раз — Chrome скачает словарь"
      : e?.name === "NotSupportedError"
        ? "Chrome не умеет переводить с этого языка"
        : "Не получилось перевести — щёлкните ещё раз";

  // ---------- «Уточнить перевод» ----------
  let sharp = false; // есть ли ключ бота — узнаём при каждом открытии окна
  const ask = async (type, m = {}) => {
    try {
      return (await chrome.runtime.sendMessage({ type, ...m })) || {};
    } catch (e) {
      return {}; // расширение обновилось, а страница ещё старая
    }
  };

  // ---------- окно ----------
  const SVG = (d, w = "2") => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
  const ICONS = {
    x: SVG('<path d="M6 6l12 12M18 6L6 18"/>', "2.2"),
    alert: SVG('<path d="M12 3.5l9.5 16.5h-19z"/><path d="M12 10v4.5"/><path d="M12 17.5v.01"/>', "1.8"),
    spin: '<svg class="spin" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="8.5" opacity=".25"/><path d="M12 3.5a8.5 8.5 0 0 1 8.5 8.5"/></svg>',
  };
  const GLASS = `-webkit-backdrop-filter: blur(24px) saturate(1.8) brightness(.72); backdrop-filter: blur(24px) saturate(1.8) brightness(.72);
      box-shadow: 0 12px 40px rgba(0, 0, 0, .5), inset 0 0 0 .5px rgba(255, 255, 255, .22), inset 0 1px 0 rgba(255, 255, 255, .1);`;
  // Размеры — целыми пикселями; во весь экран на большом мониторе всё крупнее (zoom: --z)
  const CSS = `
    :host { all: initial; position: absolute; inset: 0; z-index: 79; display: flex; align-items: flex-end; justify-content: center;
      box-sizing: border-box !important; padding: 0 16px var(--lift, 72px) !important; pointer-events: none; overflow: hidden; /* !important — YouTube обнуляет отступы всему в плеере */
      font: 500 15px/20px "YouTube Noto", Roboto, Arial, sans-serif; color: #f1f1f1; -webkit-font-smoothing: antialiased; }
    /* Shorts: поверх ролика лежит слой YouTube (название, пауза) — окно над ним, по размеру ролика */
    :host([shorts]) { position: fixed; inset: auto; left: var(--x); top: var(--y); width: var(--w); height: var(--h); z-index: 2010; padding: 0 8px var(--lift, 12px) !important; border-radius: 12px; }
    [hidden] { display: none !important; }
    .box { position: relative; display: flex; flex-direction: column; width: min(760px, 100%); max-height: var(--maxh, 420px); min-height: 0; box-sizing: border-box; padding: 8px;
      border-radius: 18px; background: rgba(30, 30, 34, .68); zoom: var(--z, 1); ${GLASS}
      opacity: 0; transform: translateY(8px) scale(.98); transition: opacity .16s ease, transform .22s cubic-bezier(.22, 1, .36, 1); }
    .box.show { opacity: 1; transform: none; pointer-events: auto; }
    .hint { flex: none; margin: 0 44px 6px; height: 32px; padding-top: 1px; box-sizing: border-box; display: grid; place-items: center; text-align: center; color: rgba(255, 255, 255, .75); font-size: 14px; }
    button { border: 0; cursor: pointer; font: 600 14px/1 "YouTube Noto", Roboto, Arial, sans-serif; transition: background-color .12s ease; }
    .x { position: absolute; top: 8px; right: 8px; z-index: 1; display: grid; place-items: center; width: 32px; height: 32px; padding: 0; border-radius: 50%; background: rgba(255, 255, 255, .1); color: #fff; }
    .x svg { width: 18px; height: 18px; }
    .x:hover, .x:focus-visible { background: rgba(255, 255, 255, .22); outline: none; }
    .state { flex: none; display: flex; align-items: center; justify-content: center; gap: 8px; min-height: 32px; margin: 0 40px; text-align: center; color: rgba(255, 255, 255, .85); }
    .state svg { width: 20px; height: 20px; flex: none; }
    .state .again { height: 32px; margin-left: 6px; padding: 1px 14px 0; border-radius: 999px; background: #ff3b5c; color: #fff; }
    .state .again:hover, .state .again:focus-visible { background: #e8002d; outline: none; }
    .state .alert { color: #ff8fa4; display: grid; }
    .spin { animation: spin .9s linear infinite; color: #ff8fa4; }
    @keyframes spin { to { transform: rotate(360deg); } }
    .list { flex: 0 1 auto; min-height: 0; overflow-y: auto; overscroll-behavior: contain; overflow-anchor: none; user-select: none; }
    .list::-webkit-scrollbar { width: 12px; }
    .list::-webkit-scrollbar-track { background: transparent; }
    .list::-webkit-scrollbar-button { display: none; }
    .list::-webkit-scrollbar-thumb { min-height: 36px; border: 3px solid transparent; border-radius: 6px; background: rgba(255, 255, 255, .28) content-box; }
    .list::-webkit-scrollbar-thumb:hover { background-color: rgba(255, 255, 255, .5); }
    .r { display: flex; align-items: flex-start; gap: 12px; padding: 5px 10px 5px 8px; border-radius: 12px; }
    .r[aria-current] { background: rgba(255, 255, 255, .12); }
    .tc { flex: none; display: grid; place-items: center; min-width: 54px; height: 24px; padding: 1px 8px 0; box-sizing: border-box; border-radius: 999px;
      background: rgba(255, 59, 92, .18); color: #ff8fa3; font-weight: 700; font-variant-numeric: tabular-nums; }
    .hours .tc { min-width: 74px; }
    .tc:hover, .tc:focus-visible { background: rgba(255, 59, 92, .4); color: #fff; outline: none; }
    .r[aria-current] .tc, .r.play .tc { background: #ff3b5c; color: #fff; }
    .r.play .tc { animation: play 1s ease-in-out infinite alternate; }
    @keyframes play { to { background: #b3203a; } }
    .tx { flex: 1 1 auto; min-width: 0; margin: 0; color: rgba(255, 255, 255, .86); font-size: 18px; line-height: 24px; font-weight: 400; overflow-wrap: anywhere; }
    .r[aria-current] .tx { color: #fff; }
    /* слово: подсветка чуть шире букв, соседние не сдвигаются */
    .w, .g { padding: 2px 0; -webkit-box-decoration-break: clone; box-decoration-break: clone; }
    .w { cursor: pointer; border-radius: 6px; transition: background-color .1s ease; }
    .w:hover { background: rgba(255, 255, 255, .2); box-shadow: 0 0 0 2px rgba(255, 255, 255, .2); }
    .on, .w.on:hover { background: #e8002d; color: #fff; box-shadow: none; border-radius: 0; }
    .on.first { border-top-left-radius: 6px; border-bottom-left-radius: 6px; }
    .on.last { border-top-right-radius: 6px; border-bottom-right-radius: 6px; }
    /* карточка: над окном напротив слова (растёт вверх), в тесном плеере — у самого слова */
    .card { position: absolute; left: 0; box-sizing: border-box; width: max-content; min-width: 200px; max-width: min(440px, var(--cw, 440px)); padding: 14px 18px 15px; border-radius: 16px;
      background: rgba(38, 38, 43, .84); zoom: var(--z, 1); text-align: center; pointer-events: auto; cursor: default; ${GLASS}
      animation: pop .18s cubic-bezier(.22, 1, .36, 1); }
    @keyframes pop { from { opacity: 0; transform: translateY(6px) scale(.97); } }
    .src { color: #ff9fb1; font-size: 14px; overflow-wrap: anywhere; }
    .tr { margin-top: 2px; color: #fff; font-size: 22px; line-height: 28px; font-weight: 700; overflow-wrap: anywhere; text-wrap: balance; }
    .tr.long { font-size: 18px; line-height: 25px; }
    .tr.msg { font-size: 15px; line-height: 21px; font-weight: 500; }
    .ph { margin-top: 10px; padding-top: 10px; border-top: 1px solid rgba(255, 255, 255, .16); color: rgba(255, 255, 255, .86); font-size: 15px; line-height: 21px; font-weight: 400; overflow-wrap: anywhere; text-wrap: pretty; }
    .nt { margin-top: 4px; color: rgba(255, 255, 255, .72); font-size: 14px; line-height: 19px; overflow-wrap: anywhere; text-wrap: balance; }
    /* «Уточнить перевод»: место под кнопку есть сразу — карточка не прыгает */
    .mr { display: flex; align-items: center; justify-content: center; gap: 7px; min-height: 28px; margin-top: 10px; color: rgba(255, 255, 255, .72); font-size: 14px; line-height: 19px; }
    .mr svg { width: 16px; height: 16px; flex: none; }
    .more { height: 28px; padding: 1px 14px 0; border-radius: 999px; background: rgba(255, 255, 255, .12); color: rgba(255, 255, 255, .9); }
    .more:hover, .more:focus-visible { background: rgba(255, 255, 255, .24); color: #fff; outline: none; }
    .wait { height: 14px; margin: 7px auto; border-radius: 7px; background: rgba(255, 255, 255, .18); animation: wait .8s ease-in-out infinite alternate; }
    @keyframes wait { to { background: rgba(255, 255, 255, .07); } }
    .flash { align-self: flex-end; max-width: 100%; box-sizing: border-box; padding: 11px 18px 10px; border-radius: 999px; background: rgba(30, 30, 34, .68); zoom: var(--z, 1); text-align: center; ${GLASS} }
    /* низкий плеер: без подсказки, строки плотнее */
    :host([slim]) .long { display: none; } /* узкий плеер и Shorts: одна строка */
    :host([compact]) .hint { display: none; }
    :host([compact]) .list { margin-right: 36px; }
    :host([compact]) .tx { font-size: 16px; line-height: 24px; }
    :host([compact]) .r { gap: 8px; padding: 3px 6px 3px 4px; }
    :host([compact]) .card { padding: 9px 14px 10px; }
    :host([compact]) .tr { font-size: 18px; line-height: 24px; }
    :host([compact]) .nt { margin-top: 2px; font-size: 13px; line-height: 17px; }
    :host([compact]) .mr { margin-top: 6px; min-height: 24px; font-size: 13px; line-height: 17px; }
    :host([compact]) .more { height: 24px; padding: 1px 12px 0; }
    :host([compact]) .ph { margin-top: 6px; padding-top: 6px; font-size: 14px; line-height: 19px; }
    @media (prefers-reduced-motion: reduce) { .box, button, .w { transition: none; } .card, .wait, .r.play .tc { animation: none; } .spin { animation-duration: 2.4s; } }`;

  const ui = {
    host: null, root: null, box: null, list: null, card: null,
    open: false, id: "", turn: 0, // turn — какое это открытие: ответ, пришедший после закрытия, не нужен
    at: 0, wasPlaying: false, moved: false, backTo: 0, // откуда продолжать и куда прокрутить обратно
    segs: [], idx: -1, lo: 0,
    replay: null, seekTo: null, seekAt: 0, // повтор фразы { i, end }, куда и когда перемотали сами
    more: null, // нажатие «Уточнить перевод» в открытой карточке
    sel: null, req: 0, drag: null, // выбранное { i, a, j, b }, номер запроса перевода
    video: null, raf: 0, flash: 0, follow: 0, size: null,
  };
  const $ = (s) => ui.root.querySelector(s);

  function host() {
    const p = player();
    if (!p) return null;
    if (!ui.host) {
      const h = document.createElement("div");
      h.id = "ytcs-lookup";
      const root = h.attachShadow({ mode: "open" });
      root.innerHTML = `<style>${CSS}</style>
        <div class="box" role="dialog" aria-label="Перевод слова" hidden>
          <button type="button" class="x" title="Закрыть — Q" aria-label="Закрыть">${ICONS.x}</button>
          <div class="hint"><span>Щёлкните слово<span class="long"> или проведите по нескольким</span></span></div>
          <div class="state" role="status" aria-live="polite" hidden></div>
          <div class="list"></div>
        </div>
        <div class="card" role="status" aria-live="polite" hidden></div>
        <div class="flash" role="status" aria-live="polite" hidden></div>`;
      ui.host = h;
      ui.root = root;
      ui.box = $(".box");
      ui.list = $(".list");
      ui.card = $(".card");
      root.querySelector(".x").addEventListener("click", () => close());
      $(".state").addEventListener("click", (e) => e.target.closest?.(".again") && void start());
      ui.list.addEventListener("click", (e) => {
        const tc = e.target.closest?.(".tc");
        if (tc) replay(Number(tc.parentElement.dataset.i));
      });
      ui.list.addEventListener("pointerdown", onDown);
      ui.list.addEventListener("pointermove", onMove);
      ui.list.addEventListener("pointerup", onUp);
      ui.list.addEventListener("pointercancel", () => ui.drag && ((ui.drag = null), pick(null)));
      ui.list.addEventListener("scroll", onScroll, { passive: true });
      // карточка закрыла строку выше — щелчок её убирает; «Уточнить перевод» — уточняет
      ui.card.addEventListener("click", (e) => (e.target.closest?.(".more") ? ui.more?.() : pick(null)));
      // щелчки внутри не управляют плеером (пауза, полный экран) и не уводят фокус с него
      for (const t of ["click", "mousedown", "mouseup", "pointerdown", "pointerup", "dblclick", "wheel", "contextmenu"]) h.addEventListener(t, (e) => e.stopPropagation());
      h.addEventListener("mousedown", (e) => e.preventDefault());
    }
    const into = inShorts() ? document.fullscreenElement || document.body : p;
    ui.host.toggleAttribute("shorts", into !== p);
    if (ui.host.parentElement !== into) into.appendChild(ui.host);
    if (!document.getElementById("ytcs-lookup-style")) {
      const st = document.createElement("style");
      st.id = "ytcs-lookup-style";
      st.textContent = "[data-ytcs-lookup] .ytp-caption-window-container { display: none !important; }";
      document.head.append(st);
    }
    return ui.host;
  }

  // Внизу плеера, над полосой прогресса: у плеера разные размеры (обычный, кинорежим, полный экран)
  let z = 1;
  function place() {
    const p = player();
    if (!p || !ui.host) return;
    const pr = p.getBoundingClientRect();
    let top = Infinity;
    for (const sel of [".ytp-progress-bar-container", ".ytp-chrome-bottom"]) {
      const r = p.querySelector(sel)?.getBoundingClientRect();
      if (r && r.height > 0 && r.top > pr.top) top = Math.min(top, r.top);
    }
    const short = ui.host.hasAttribute("shorts");
    if (short) for (const [k, v] of [["--x", pr.x], ["--y", pr.y], ["--w", pr.width], ["--h", pr.height]]) ui.host.style.setProperty(k, Math.round(v) + "px");
    const lift = short ? 12 : Number.isFinite(top) ? Math.max(12, Math.round(pr.bottom - top + 10)) : 64;
    const w = p.clientWidth || 0;
    const h = p.clientHeight || 0;
    z = w >= 2200 ? 1.35 : w >= 1600 ? 1.15 : 1;
    const room = h - lift - 12;
    ui.host.style.setProperty("--lift", lift + "px");
    ui.host.style.setProperty("--z", String(z));
    ui.host.style.setProperty("--maxh", Math.max(80, Math.floor(Math.min(room, Math.max(230, h * 0.6)) / z)) + "px");
    ui.host.style.setProperty("--cw", Math.floor((w - 24) / z) + "px");
    ui.host.toggleAttribute("compact", room < 300 || w < 340);
    ui.host.toggleAttribute("slim", w < 480);
    placeCard();
  }

  // ---------- фразы ----------
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  function row(i) {
    const s = ui.segs[i];
    const words = C.tokens(s.text)
      .map((x) => `<span class="${x.word ? "w" : "g"}" data-a="${x.a}" data-b="${x.a + x.s.length}">${esc(x.s)}</span>`)
      .join("");
    return `<div class="r" data-i="${i}"${i === ui.idx ? ' aria-current="true"' : ""}><button type="button" class="tc" title="Повторить это место" aria-label="Повторить с ${S.fmtTime(s.t)}">${S.fmtTime(s.t)}</button><p class="tx">${words}</p></div>`;
  }
  const rows = (from, to) => ui.segs.slice(from, to).map((_, k) => row(from + k)).join("");

  function render() {
    pick(null);
    ui.idx = C.indexAt(ui.segs, ui.at);
    const first = C.firstShown(ui.segs, ui.idx, ui.at);
    ui.lo = Math.max(0, first - OLDER);
    ui.list.innerHTML = rows(ui.lo, ui.idx + 1);
    ui.list.classList.toggle("hours", ui.segs[ui.idx].t >= 3600);
    fit(first);
  }
  // высота списка — ровно под фразы за последние секунды; более ранние — выше, под прокруткой
  function fit(first = C.firstShown(ui.segs, ui.idx, ui.at)) {
    const el = ui.list.querySelector(`.r[data-i="${first}"]`);
    if (!el) return;
    ui.list.style.height = "auto";
    ui.list.style.height = ui.list.scrollHeight - (el.offsetTop - ui.list.firstElementChild.offsetTop) + "px";
    ui.list.scrollTop = ui.list.scrollHeight;
  }
  function onScroll() {
    if (!ui.open) return;
    if (ui.sel && !ui.drag) placeCard();
    if (ui.list.scrollTop > 120 || !ui.lo) return;
    const was = ui.list.scrollHeight - ui.list.scrollTop;
    const lo = Math.max(0, ui.lo - OLDER);
    ui.list.insertAdjacentHTML("afterbegin", rows(lo, ui.lo));
    ui.lo = lo;
    ui.list.scrollTop = ui.list.scrollHeight - was;
  }

  // ---------- выбор слов ----------
  const wordOf = (el) => (el?.classList?.contains("w") ? { i: Number(el.closest(".r").dataset.i), a: Number(el.dataset.a), b: Number(el.dataset.b) } : null);
  const span = (x, y) => {
    const back = y.i < x.i || (y.i === x.i && y.a < x.a);
    const [p, q] = back ? [y, x] : [x, y];
    return { i: p.i, a: p.a, j: q.i, b: q.b };
  };
  function mark(sel) {
    for (const el of ui.list.querySelectorAll(".on")) el.classList.remove("on", "first", "last");
    if (!sel) return;
    for (let i = sel.i; i <= sel.j; i++) {
      const on = [...ui.list.querySelectorAll(`.r[data-i="${i}"] :is(.w, .g)`)].filter((el) => (i > sel.i || Number(el.dataset.a) >= sel.a) && (i < sel.j || Number(el.dataset.b) <= sel.b));
      on.forEach((el) => el.classList.add("on"));
      on[0]?.classList.add("first");
      on.at(-1)?.classList.add("last");
    }
  }
  function onDown(e) {
    if (e.button !== 0) return;
    const w = wordOf(e.target);
    if (!w) return void (e.target.closest?.(".tc") || pick(null));
    ui.drag = { from: w, to: w };
    pick(null, true);
    mark(span(w, w));
    if (e.pointerType === "mouse") ui.list.setPointerCapture(e.pointerId);
  }
  function onMove(e) {
    if (!ui.drag) return;
    const w = wordOf(ui.root.elementFromPoint(e.clientX, e.clientY));
    if (!w || (w.i === ui.drag.to.i && w.a === ui.drag.to.a) || Math.abs(w.i - ui.drag.from.i) > 3) return;
    ui.drag.to = w;
    mark(span(ui.drag.from, w));
  }
  function onUp() {
    if (!ui.drag) return;
    const { from, to } = ui.drag;
    ui.drag = null;
    pick(span(from, to));
  }

  // ---------- карточка ----------
  function pick(sel, keepMark = false) {
    ui.sel = sel;
    ui.req++;
    ui.more = null;
    if (!sel) {
      ui.card.hidden = true;
      if (!keepMark) mark(null);
      return;
    }
    mark(sel);
    void show(sel, ui.req);
  }
  async function show(sel, my) {
    const c = cache.get(ui.id);
    const raw = C.picked(ui.segs, sel.i, sel.a, sel.j, sel.b);
    const src = C.soften(raw);
    const whole = C.soften(C.sentence(ui.segs, sel.i, sel.a, sel.j, sel.b));
    const phrase = whole.length > src.length + 1 ? whole : "";
    const spot = { videoId: ui.id, at: `${ui.segs[sel.i].t.toFixed(1)}:${sel.a}`, word: src };
    const known = sharp ? ask("word:known", spot) : null; // уже уточняли — ответ из памяти, без запроса
    ui.card.innerHTML = `<div class="src" dir="auto">${esc(raw)}</div><div class="tr pending"><div class="wait" style="width:120px"></div></div>${phrase ? '<div class="ph"><div class="wait" style="width:220px"></div></div>' : ""}${sharp ? '<div class="mr"></div>' : ""}`;
    ui.card.hidden = false;
    ui.card.style.animation = "none";
    void ui.card.offsetHeight;
    ui.card.style.animation = "";
    placeCard();
    const tr = ui.card.querySelector(".tr");
    let ph = ui.card.querySelector(".ph");
    const mr = ui.card.querySelector(".mr");
    const mine = () => my === ui.req && ui.open;
    let exact = false; // ответ «Уточнить перевод» уже в карточке — перевод Chrome его не затирает
    const put = (el, text, cls = "") => {
      el.classList.remove("pending", "msg");
      if (cls) el.classList.add(cls);
      el.textContent = text;
      placeCard();
    };
    const say = (...a) => mine() && !exact && put(...a);
    // весь чужой текст — только через textContent
    const setExact = (r) => {
      if (!mine()) return;
      exact = true;
      mr?.remove();
      const t = C.tidy(src, r.word);
      if (r.note) {
        const nt = document.createElement("div");
        nt.className = "nt";
        nt.textContent = r.note;
        tr.after(nt);
      }
      if (phrase && r.phrase) {
        if (!ph?.isConnected) {
          ph = document.createElement("div");
          ph.className = "ph";
          ui.card.append(ph);
        }
        put(ph, r.phrase);
      }
      put(tr, t, t.length > 34 ? "long" : "");
    };
    const refine = async () => {
      ui.more = null; // второе нажатие ничего не делает
      mr.innerHTML = `${ICONS.spin}<span>Уточняю…</span>`;
      const r = await ask("word:exact", { ...spot, phrase: whole, text: C.around(ui.segs, sel.i, sel.j) });
      if (r.ok) return setExact(r);
      if (!mine()) return;
      mr.textContent = r.text || "Обновите страницу — тогда получится уточнить";
      placeCard();
    };
    known?.then((r) => r.known && setExact(r.known));
    try {
      const lang = await langOf(c);
      if (!mine()) return;
      const word = translate(lang, src);
      if (ph)
        translate(lang, phrase).then(
          (t) => say(ph, t),
          () => mine() && !exact && (ph.remove(), placeCard())
        );
      const t = C.tidy(src, await word);
      say(tr, t, t.length > 34 ? "long" : "");
      if (!mr) return;
      await known;
      if (!mine() || exact) return;
      mr.innerHTML = '<button type="button" class="more" title="Спросить ИИ: слово и соседние фразы уйдут на ваш сервер">Уточнить перевод</button>';
      ui.more = refine;
    } catch (e) {
      say(tr, whyNot(e), "msg");
      if (!exact) mr?.remove();
      placeCard();
    }
  }
  function placeCard() {
    if (!ui.sel || !ui.open || ui.card.hidden) return;
    const on = [...ui.list.querySelectorAll(".on")];
    if (!on.length) return;
    // выбрано в нескольких строках — карточка у последней
    const last = on.at(-1).getBoundingClientRect();
    const line = on.map((el) => el.getBoundingClientRect()).filter((r) => r.bottom > last.top && r.top < last.bottom);
    const left = Math.min(...line.map((r) => r.left));
    const right = Math.max(...line.map((r) => r.right));
    const start = on[0].getBoundingClientRect().top;
    const hr = ui.host.getBoundingClientRect();
    const lr = ui.list.getBoundingClientRect();
    // слово уехало при прокрутке — карточка уходит вместе с ним
    ui.card.style.visibility = last.bottom < lr.top + 4 || last.top > lr.bottom - 4 ? "hidden" : "";
    const cw = ui.card.offsetWidth * z;
    const ch = ui.card.offsetHeight * z;
    const x = Math.max(12, Math.min((left + right) / 2 - hr.left - cw / 2, hr.width - cw - 12));
    // есть место над окном — карточка там, ровно над словом: фразы не закрыты, можно сразу щёлкнуть другое.
    // Тесно — вплотную над словом (или под ним)
    const overBox = ui.box.getBoundingClientRect().top - hr.top - 8;
    const above = overBox - ch >= 8 ? overBox : Math.min(start, last.top) - hr.top - 8;
    const below = last.bottom - hr.top + 8;
    ui.card.style.left = Math.round(x / z) + "px";
    if (above - ch >= 8 || above >= hr.height - below) {
      ui.card.style.top = "auto";
      ui.card.style.bottom = Math.round(Math.min(hr.height - above, hr.height - ch - 8) / z) + "px";
    } else {
      ui.card.style.bottom = "auto";
      ui.card.style.top = Math.round(Math.max(8, Math.min(below, hr.height - ch - 8)) / z) + "px";
    }
  }

  // ---------- повтор места ----------
  // Пока видео грузится, плеер YouTube через миг после чужой паузы запускает его снова. Это не вы:
  // полторы секунды держим паузу, пока сами что-нибудь не нажмёте (мимо окна) или не запустим мы.
  let release = null;
  let userAt = 0;
  function halt(v) {
    release?.();
    const at = (ui.haltAt = Date.now());
    const onPlay = () => (userAt > at ? release?.() : v.pause());
    const timer = setTimeout(() => release?.(), 1500);
    v.addEventListener("play", onPlay);
    release = () => {
      release = null;
      clearTimeout(timer);
      v.removeEventListener("play", onPlay);
    };
    v.pause();
  }
  const noteUser = (e) => {
    if (e.isTrusted && !e.target?.closest?.("#ytcs-lookup")) userAt = Date.now() + 1; // и в ту же миллисекунду
  };
  function play(v) {
    release?.();
    // это ваше нажатие — блокировщик автозапуска не должен тут же ставить видео на паузу
    globalThis.__ytcs?.allowPlay?.();
    void v.play?.()?.catch?.(() => {});
  }
  function seek(v, t) {
    ui.seekTo = t;
    ui.seekAt = Date.now();
    v.currentTime = t;
  }
  function replay(i) {
    const v = video();
    if (!v || !ui.segs[i] || adShowing()) return;
    ui.replay = { i, end: C.endOf(ui.segs, i, v.duration) };
    ui.moved = true;
    for (const r of ui.list.querySelectorAll(".r")) r.classList.toggle("play", Number(r.dataset.i) === i);
    seek(v, ui.segs[i].t);
    play(v);
    cancelAnimationFrame(ui.raf);
    ui.raf = requestAnimationFrame(tick);
  }
  function stopReplay() {
    ui.replay = null;
    cancelAnimationFrame(ui.raf);
    ui.list.querySelector(".r.play")?.classList.remove("play");
  }
  function tick() {
    const v = video();
    if (!ui.replay || !v) return;
    if (!adShowing() && v.currentTime >= ui.replay.end) {
      stopReplay();
      halt(v);
      return;
    }
    cancelAnimationFrame(ui.raf);
    ui.raf = requestAnimationFrame(tick);
  }

  function onVideo(e) {
    const v = video();
    if (!ui.open || !v || e.target !== v) return;
    if (e.type === "timeupdate") return tick();
    // нажали паузу посреди повтора — повтор окончен
    if (e.type === "pause") return void (ui.replay && v.paused && v.currentTime < ui.replay.end - 0.05 && !v.seeking && stopReplay());
    // запустили видео сами — дальше смотрим, окно не нужно
    if (e.type === "play") return void (!ui.replay && !v.paused && !(release && userAt <= ui.haltAt) && close({ resume: false }));
    // перемотали сами — фразы для нового места
    if (ui.replay) return void (ui.seekTo = null);
    if (Math.abs(v.currentTime - ui.at) < 0.3) return;
    if (ui.seekTo != null && Math.abs(v.currentTime - ui.seekTo) < 1.5) return void (ui.seekTo = null);
    ui.at = v.currentTime;
    ui.moved = false;
    if (ui.segs.length && C.indexAt(ui.segs, ui.at) >= 0) render();
  }
  function bind(v) {
    for (const t of ["play", "pause", "seeked", "timeupdate"]) {
      ui.video?.removeEventListener(t, onVideo);
      v?.addEventListener(t, onVideo);
    }
    ui.video = v;
    // плеер меняет размер позже окна браузера (и сам: кинорежим, полный экран) — следим за ним самим
    ui.size?.disconnect();
    ui.size = v ? new ResizeObserver(() => again()) : null;
    if (v) ui.size.observe(player());
    // в Shorts окно не внутри плеера: ролик сдвинулся (открыли комментарии) — идём за ним
    clearInterval(ui.follow);
    if (v && inShorts()) ui.follow = setInterval(() => (onNavigate(), ui.open && moved() && again()), 300);
  }
  let spot = "";
  function moved() {
    const r = player()?.getBoundingClientRect();
    const now = r ? [r.x, r.y, r.width, r.height].map(Math.round).join() : "";
    const was = spot;
    spot = now;
    return Boolean(was && now && was !== now);
  }

  // ---------- открыть и закрыть ----------
  /** Короткое сообщение внизу плеера — когда переводить нечего (видео не останавливаем) */
  function flash(text) {
    if (!host()) return;
    place();
    clearTimeout(ui.flash);
    const el = $(".flash");
    el.textContent = text;
    el.hidden = false;
    ui.flash = setTimeout(() => (el.hidden = true), 3000);
  }
  const NOTHING = {
    none: "У этого видео нет субтитров — переводить нечего",
    ru: "Видео и так на русском",
    before: "До этого места ещё ничего не сказали",
  };
  const nothing = (c, t) => (c.state === "none" ? "none" : c.ru ? "ru" : c.state === "ok" && C.indexAt(c.segs, t) < 0 ? "before" : "");

  function state(html) {
    const el = $(".state");
    el.innerHTML = html;
    el.hidden = !html;
    $(".hint").hidden = Boolean(html);
    ui.list.hidden = Boolean(html);
  }

  // загрузить фразы и показать; переводить нечего — сказать об этом и отпустить видео
  async function start() {
    const my = ui.turn;
    const c = load(ui.id);
    const mine = () => ui.open && ui.turn === my;
    if (c.state === "loading") {
      state(`${ICONS.spin}<span>Загружаю субтитры…</span>`);
      await c.done;
      if (!mine()) return;
    }
    if (c.state === "error") return state(`<span class="alert">${ICONS.alert}</span><span>Не получилось загрузить субтитры</span><button type="button" class="again">Ещё раз</button>`);
    const why = nothing(c, ui.at);
    if (why) return void (close(), flash(NOTHING[why]));
    ui.segs = c.segs;
    state("");
    render();
    place();
    fit();
    const lang = await langOf(c);
    if (lang === T.target) c.ru = true;
    if (!mine()) return;
    if (c.ru) return void (close(), flash(NOTHING.ru));
    // переводчик готовим заранее — первый щелчок ответит сразу; не вышло — скажет карточка
    T.engine(lang === "und" ? "en" : lang, onProgress).catch(() => {});
  }

  function open() {
    if (!alive()) return false;
    const id = videoIdNow();
    const v = video();
    if (!id || !v || !host()) return false;
    if (ui.open) return true;
    if (adShowing()) return flash("Идёт реклама — перевод будет после неё"), true;
    if (!T.supported()) return flash("Переводчику нужен Chrome 138 или новее"), true;
    const known = cache.get(id);
    const why = known && known.state !== "error" && !(known.state === "none" && Date.now() - known.at > 30000) ? nothing(known, v.currentTime) : "";
    if (why) return flash(NOTHING[why]), true;
    globalThis.__ytcsSpeech?.close?.(); // «Поиск по речи» — такое же окно, вместе им тесно
    $(".flash").hidden = true;
    ui.turn++;
    Object.assign(ui, { open: true, id, at: v.currentTime, wasPlaying: !v.paused && !v.ended, moved: false, segs: [], replay: null, seekTo: null, drag: null });
    halt(v);
    reveal();
    bind(v);
    // свои и родные субтитры, плашки на том же месте — уступают (dualsubs.js, resume.js, sponsor.js)
    player().toggleAttribute("data-ytcs-lookup", true);
    ui.box.hidden = false;
    ui.list.innerHTML = "";
    void ask("word:ready").then((r) => (sharp = r.ok === true));
    void start();
    place();
    void ui.box.offsetHeight;
    ui.box.classList.add("show");
    return true;
  }

  /** resume: false — видео не трогать (его уже запустили или это другое видео); back: false — не возвращать к комментариям */
  function close({ resume = true, back = true } = {}) {
    if (!ui.open) return;
    ui.open = false;
    ui.drag = null;
    stopReplay();
    pick(null);
    const v = video();
    bind(null);
    document.querySelectorAll("[data-ytcs-lookup]").forEach((el) => el.removeAttribute("data-ytcs-lookup"));
    ui.box.classList.remove("show");
    ui.box.hidden = true;
    ui.list.innerHTML = "";
    if (!resume || !v || videoIdNow() !== ui.id) return void release?.();
    if (back && ui.backTo) window.scrollTo({ top: ui.backTo, behavior: "instant" });
    if (ui.moved) putBack(v, ui.id, ui.at);
    if (ui.wasPlaying) play(v);
    else halt(v);
  }
  // во время повтора началась реклама — на место вернём после неё
  function putBack(v, id, at) {
    if (!adShowing()) return seek(v, at);
    const wait = setInterval(() => {
      if (videoIdNow() !== id || ui.open || !alive()) return clearInterval(wait);
      if (adShowing()) return;
      clearInterval(wait);
      seek(v, at);
    }, 300);
  }
  // плеер уехал вверх (вы читаете комментарии) или свёрнут в угол — показать его; закроете — вернёмся
  function reveal() {
    ui.backTo = 0;
    if (inShorts() || document.fullscreenElement) return;
    if (!document.documentElement.classList.contains("ytcs-mini") && player().getBoundingClientRect().bottom > 220) return;
    ui.backTo = window.scrollY;
    window.scrollTo({ top: 0, behavior: "instant" });
  }
  const toggle = () => (ui.open ? close() : open());

  // ---------- клавиши ----------
  // на window в фазе перехвата — раньше YouTube; по месту клавиши (code), раскладка не важна
  const typing = (e) => {
    const el = e.composedPath?.()[0];
    return el instanceof Element && (el.isContentEditable || Boolean(el.closest("input, textarea, select, [contenteditable]:not([contenteditable='false'])")));
  };
  window.addEventListener(
    "keydown",
    (e) => {
      const q = e.code === "KeyQ" && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey;
      const x = e.key === "Escape" && ui.open;
      if ((!q && !x) || e.isComposing || typing(e) || globalThis.__ytcsCtxMenu?.isOpen?.()) return;
      if (document.querySelector("#ytcs-clip, #ytcs-playlists, #ytcs-preview")) return; // окно поверх нашего — клавиши его
      if (q && !ui.open && (!videoIdNow() || !video())) return;
      // открыт клип, плейлисты, меню — клавиша не для нас
      if (q && !ui.open && !globalThis.__ytcsSpeech?.isOpen?.() && globalThis.__ytcsOverlayOpen?.()) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (!e.repeat) q ? toggle() : close();
    },
    true
  );

  // ---------- переходы и размеры ----------
  const onNavigate = () => ui.open && videoIdNow() !== ui.id && close({ resume: false });
  for (const t of ["pointerdown", "keydown"]) window.addEventListener(t, noteUser, { capture: true, passive: true });
  window.addEventListener("yt-navigate-start", onNavigate);
  window.addEventListener("yt-navigate-finish", onNavigate);
  window.addEventListener("popstate", onNavigate);
  globalThis.__ytcs?.onHrefChange?.(onNavigate, 1000); // Shorts листаются без событий выше
  const again = () => ui.open && (host(), place(), ui.segs.length && fit(), placeCard());
  document.addEventListener("fullscreenchange", () => ui.open && setTimeout(again, 150));

  globalThis.__ytcsLookup = { open, close, toggle, isOpen: () => ui.open, seeking: () => Date.now() - ui.seekAt < 1000 };
})();
