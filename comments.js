// Комментарии под видео (страница /watch):
//  1. Таймкоды из комментариев — точками на полосе прогресса, если у видео нет глав.
//     Комментарии читаются (две страницы, content.js) только когда вы навели мышь на
//     полосу; рисует точки notes.js — там же, где заметки.
//  2. «Перевести» под комментариями не на русском и «Перевести все» в шапке — встроенным
//     переводчиком Chrome: бесплатно, без лимитов, текст никуда не уходит.
// Настройки: xCommentMarks и xCommentTranslate (по умолчанию включено).
(() => {
  if (window.top !== window || globalThis.__ytcsCommentsUi) return;
  const C = globalThis.__ytcsCommentsCore;
  if (!C) return;
  globalThis.__ytcsCommentsUi = true;

  const alive = () => {
    try {
      return Boolean(chrome.runtime?.id);
    } catch (e) {
      return false;
    }
  };
  const on = { marks: true, translate: true };
  const vid = () => (location.pathname === "/watch" ? new URLSearchParams(location.search).get("v") : null);

  // ---------- 1. точки на полосе ----------
  let asked = null; // видео, про которое уже спросили
  async function loadMarks() {
    const id = vid();
    if (!on.marks || !id || asked === id || !alive()) return;
    const p = document.getElementById("movie_player");
    const v = p?.querySelector("video");
    if (!v || !Number.isFinite(v.duration) || p.classList.contains("ad-showing")) return;
    asked = id;
    if (p.querySelectorAll(".ytp-chapters-container .ytp-chapter-hover-container").length > 1) return; // есть главы
    const list = await globalThis.__ytcsFirstComments?.(id).catch(() => null);
    if (!list || vid() !== id || !on.marks) return;
    globalThis.__ytcsNotes?.extra?.(id, C.marksOf(list, v.duration));
  }
  document.addEventListener("pointerover", (e) => e.target.closest?.(".ytp-progress-bar-container") && void loadMarks(), { passive: true, capture: true });

  // ---------- 2. перевод ----------
  const CSS = `
    .ytcs-tr { display: inline-flex; align-items: center; height: 24px; margin: 4px 0 0; padding: 2px 0 0; box-sizing: border-box; border: 0; background: none; cursor: pointer;
      color: var(--yt-spec-text-secondary, #aaa); font: 500 14px/22px Roboto, Arial, sans-serif; }
    .ytcs-tr:hover { color: var(--yt-spec-text-primary, #f1f1f1); }
    .ytcs-tr:focus-visible, .ytcs-tr-all:focus-visible { outline: 2px solid #ff3b5c; outline-offset: 2px; border-radius: 6px; }
    .ytcs-tr[disabled] { cursor: default; }
    .ytcs-tr-text { color: var(--yt-spec-text-primary, #f1f1f1); font: 400 14px/20px Roboto, Arial, sans-serif; white-space: pre-wrap; overflow-wrap: anywhere; }
    .ytcs-tr-on > #expander { display: none !important; }
    .ytcs-tr-all { height: 36px; margin-left: 24px; padding: 2px 16px 0; box-sizing: border-box; border: 0; border-radius: 18px; cursor: pointer; white-space: nowrap;
      background: var(--yt-spec-badge-chip-background, rgba(255,255,255,.1)); color: var(--yt-spec-text-primary, #f1f1f1); font: 500 14px/34px Roboto, Arial, sans-serif; }
    .ytcs-tr-all[aria-pressed="true"] { background: #ff3b5c; color: #fff; }`;
  const supported = typeof Translator !== "undefined" && typeof LanguageDetector !== "undefined";
  const TARGET = "ru";
  let detector = null;
  const engines = new Map(); // язык → Promise<Translator>
  let all = false; // «Перевести все» — и те, что подгрузятся ниже

  async function engine(lang, onProgress) {
    if (!engines.has(lang))
      engines.set(
        lang,
        Translator.create({
          sourceLanguage: lang,
          targetLanguage: TARGET,
          monitor: (m) => m.addEventListener("downloadprogress", (e) => onProgress?.(e.loaded)),
        })
      );
    try {
      return await engines.get(lang);
    } catch (e) {
      engines.delete(lang);
      throw e;
    }
  }
  async function translate(text, onProgress) {
    detector ||= LanguageDetector.create();
    let d;
    try {
      d = await detector;
    } catch (e) {
      detector = null;
      throw e;
    }
    const lang = (await d.detect(text))[0]?.detectedLanguage || "en";
    if (lang === TARGET) return text;
    return (await engine(lang === "und" ? "en" : lang, onProgress)).translate(text);
  }

  // текст комментария вместе со смайликами (они картинками) и переносами строк
  function textOf(el) {
    let s = "";
    (function walk(n) {
      for (const c of n.childNodes) {
        if (c.nodeType === 3) s += c.data;
        else if (c.nodeName === "IMG") s += c.alt || "";
        else if (c.nodeName === "BR") s += "\n";
        else walk(c);
      }
    })(el);
    return s.trim();
  }

  const state = new WeakMap(); // комментарий → { text, btn, out }
  function drop(c) {
    const s = state.get(c);
    s?.btn.remove();
    s?.out?.remove();
    s?.main.classList.remove("ytcs-tr-on");
    state.delete(c);
  }
  function show(s, translated) {
    s.main.classList.toggle("ytcs-tr-on", translated);
    if (s.out) s.out.hidden = !translated;
    s.btn.textContent = translated ? "Показать оригинал" : "Перевести";
  }
  let line = Promise.resolve(); // переводим по одному — переводчик один на всех
  function run(c, bulk = false) {
    const s = state.get(c);
    if (!s || s.busy) return;
    if (s.out) return show(s, true);
    s.busy = true;
    s.btn.disabled = true;
    s.btn.textContent = "Перевожу…";
    line = line.then(async () => {
      if (state.get(c) !== s) return; // YouTube переиспользовал строку для другого комментария
      if (bulk && !all) {
        // «Показать оригиналы» нажали раньше, чем дошла очередь
        s.busy = false;
        s.btn.disabled = false;
        return show(s, false);
      }
      try {
        const t = await translate(s.text, (p) => (s.btn.textContent = `Готовлю переводчик… ${Math.round(p * 100)} %`));
        if (state.get(c) !== s) return;
        s.busy = false;
        s.out = document.createElement("div");
        s.out.className = "ytcs-tr-text";
        s.out.textContent = t;
        s.btn.before(s.out);
        show(s, !bulk || all);
      } catch (e) {
        s.btn.textContent = e?.name === "NotAllowedError" ? "Нажмите ещё раз, чтобы перевести" : "Не получилось перевести — ещё раз";
      }
      s.busy = false;
      s.btn.disabled = false;
    });
  }

  function scan() {
    const box = document.querySelector("ytd-comments#comments");
    if (!box || !vid()) return;
    let n = 0;
    for (const c of box.querySelectorAll("ytd-comment-view-model, ytd-comment-renderer")) {
      const src = c.querySelector("#content-text");
      const text = src ? textOf(src) : "";
      const s = state.get(c);
      if (s && s.text === text && s.btn.isConnected && on.translate) {
        n++;
        continue;
      }
      if (s) drop(c);
      const exp = c.querySelector("#expander");
      if (!on.translate || !exp || !C.foreign(text)) continue;
      n++;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "ytcs-tr";
      btn.textContent = "Перевести";
      btn.addEventListener("click", () => {
        const cur = state.get(c);
        if (cur?.main.classList.contains("ytcs-tr-on")) show(cur, false);
        else run(c);
      });
      exp.after(btn);
      state.set(c, { text, btn, out: null, main: exp.parentElement, busy: false });
      if (all) run(c, true);
    }
    header(box, n);
  }
  function header(box, n) {
    const host = box.querySelector("ytd-comments-header-renderer #additional-section") || box.querySelector("ytd-comments-header-renderer #title");
    let b = box.querySelector(".ytcs-tr-all");
    if (!on.translate) all = false;
    if (!on.translate || n < 3 || !host) return void (all || b?.remove());
    if (!b) {
      b = document.createElement("button");
      b.type = "button";
      b.className = "ytcs-tr-all";
      b.addEventListener("click", () => {
        all = !all;
        for (const c of box.querySelectorAll("ytd-comment-view-model, ytd-comment-renderer")) {
          const s = state.get(c);
          if (s) all ? run(c, true) : s.out && show(s, false);
        }
        label(b);
      });
      host.append(b);
    }
    label(b);
  }
  function label(b) {
    b.setAttribute("aria-pressed", String(all));
    const t = all ? "Показать оригиналы" : "Перевести все";
    if (b.textContent !== t) b.textContent = t;
  }

  let timer = 0;
  const soon = () => (timer ||= setTimeout(() => ((timer = 0), scan()), 400));
  let watched = null;
  const mo = new MutationObserver(soon);
  function attach() {
    const box = document.querySelector("ytd-comments#comments");
    if (box === watched) return;
    mo.disconnect();
    watched = box;
    if (box) mo.observe(box, { childList: true, subtree: true });
  }
  function onPage() {
    all = false;
    attach();
    soon();
  }
  if (supported) {
    const st = document.createElement("style");
    st.id = "ytcs-tr-style";
    st.textContent = CSS;
    document.head.append(st);
    window.addEventListener("yt-navigate-finish", onPage);
    // раздел комментариев YouTube создаёт не сразу
    const wait = setInterval(() => {
      if (!alive()) return clearInterval(wait);
      if (vid() && !watched?.isConnected) attach(), soon();
    }, 2000);
    onPage();
  }

  function apply(s) {
    const was = on.marks;
    on.marks = s?.xCommentMarks !== false;
    on.translate = s?.xCommentTranslate !== false;
    if (was !== on.marks) {
      asked = null;
      if (!on.marks) globalThis.__ytcsNotes?.extra?.(vid(), []);
    }
    if (supported) soon();
  }
  if (!alive()) return;
  chrome.storage.local.get("settings").then((o) => apply(o.settings), () => {});
  chrome.storage.onChanged.addListener((ch, area) => area === "local" && ch.settings && apply(ch.settings.newValue));
})();
