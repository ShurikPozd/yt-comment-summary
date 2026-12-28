// Окно «Сохранить в плейлисты»: поиск по плейлистам, галочки на несколько
// сразу, новый плейлист из строки поиска. Запросы к YouTube — в
// playlists-main.js (мир страницы), здесь — окно, порядок «недавние сверху»
// и обложки (chrome.storage.local).
(() => {
  if (globalThis.__ytcsPlaylists) return;

  const RECENT_KEY = "plRecent"; // id плейлистов, куда сохраняли последними
  const LIB_KEY = "plLibrary"; // обложки и «обновлено…» со страницы библиотеки
  const NAMES_KEY = "plNames"; // названия недавних плейлистов — для «Сохранить в «…»» в меню плеера
  const NOFIT_KEY = "plNoFit"; // id плейлистов, которые не предлагать в «Подходит» (читает suggest-bg.js)
  const LIB_TTL = 6 * 3600 * 1000;
  const ERRORS = {
    loggedout: "Войдите в аккаунт YouTube, чтобы сохранять в плейлисты",
    noconfig: "Обновите страницу (F5) и попробуйте ещё раз",
    denied: "YouTube не принял запрос — обновите страницу (F5) и попробуйте ещё раз",
    noreply: "Обновите страницу видео (F5): расширение обновилось",
    fail: "YouTube не ответил — попробуйте ещё раз",
  };
  const PRIVACY = { PRIVATE: "Приватный", UNLISTED: "Доступ по ссылке", PUBLIC: "Открытый" };

  const SVG = (paths) =>
    `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
  const ICON = {
    tg: SVG('<g transform="translate(-.75 -.4)"><path d="M20.4 4.3L3.7 10.8c-.9.35-.85 1.6.06 1.88l4.04 1.25 1.6 5.03c.25.8 1.25 1 1.83.4l2.2-2.25 4.3 3.17c.7.5 1.7.12 1.88-.72l2.73-12.6c.2-.92-.7-1.67-1.58-1.33z"/><path d="M7.8 13.93l9.7-6.43-6.6 7.4-.5 4.4"/></g>'),
    close: SVG('<path d="M6 6l12 12"/><path d="M18 6L6 18"/>'),
    search: SVG('<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/>'),
    plus: SVG('<path d="M12 5v14"/><path d="M5 12h14"/>'),
    check: SVG('<path d="M5 12.5l4.5 4.5L19 7.5"/>'),
    back: SVG('<path d="M14.5 6l-6 6 6 6"/>'),
    dash: SVG('<path d="M6.5 12h11"/>'),
    lock: SVG('<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>'),
    link: SVG('<path d="M10 14a4.5 4.5 0 0 0 6.4 0l3-3a4.5 4.5 0 0 0-6.4-6.4l-1.2 1.2"/><path d="M14 10a4.5 4.5 0 0 0-6.4 0l-3 3a4.5 4.5 0 0 0 6.4 6.4l1.2-1.2"/>'),
    globe: SVG('<circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3a14 14 0 0 1 0 18a14 14 0 0 1 0-18"/>'),
    list: SVG('<path d="M4 4.6h16"/><path d="M4 10.6h16"/><path d="M4 16.6h6.75"/><path d="M17.25 13.85v5.5"/><path d="M14.5 16.6H20"/>'),
  };
  const privIcon = (p) => (p === "PUBLIC" ? ICON.globe : p === "UNLISTED" ? ICON.link : ICON.lock);

  // ---------- связь с playlists-main.js ----------
  const newId = () => `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const waiting = new Map();
  window.addEventListener("message", (e) => {
    if (e.source !== window || !e.data || typeof e.data.__ytcsPl !== "string") return;
    const w = waiting.get(e.data.__ytcsPl);
    if (!w) return;
    waiting.delete(e.data.__ytcsPl);
    clearTimeout(w.timer);
    e.data.ok ? w.resolve(e.data.data) : w.reject(Object.assign(new Error(e.data.message || e.data.error), { code: e.data.error }));
  });
  function call(op, args = {}, timeout = 20000) {
    const id = newId();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiting.delete(id);
        reject(Object.assign(new Error("noreply"), { code: "noreply" }));
      }, timeout);
      waiting.set(id, { resolve, reject, timer });
      document.dispatchEvent(new CustomEvent("ytcs-pl:3", { detail: JSON.stringify({ op, id, ...args }) })); // имя — как в playlists-main.js
    });
  }

  // ---------- хранилище ----------
  const alive = () => {
    try {
      return Boolean(chrome.runtime?.id);
    } catch (e) {
      return false;
    }
  };
  async function load(key) {
    if (!alive()) return undefined;
    try {
      return (await chrome.storage.local.get(key))[key];
    } catch (e) {
      return undefined;
    }
  }
  function save(key, value) {
    if (!alive()) return;
    try {
      chrome.storage.local.set({ [key]: value }).catch(() => {});
    } catch (e) {
      /* не страшно */
    }
  }

  // ---------- поиск ----------
  const norm = (s) =>
    String(s || "")
      .toLowerCase()
      .replace(/ё/g, "е")
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim();
  // слова запроса — как набрано или в другой раскладке («ащщв» → «food»), что нашлось
  const swap = (s) => globalThis.__ytcsPage?.swapLayout?.(s) || "";
  function wordsFor(query, items) {
    const as = (t) => {
      const w = norm(t).split(" ").filter(Boolean);
      return { words: w, found: w.length ? items.filter((p) => w.every((x) => norm(p.title).includes(x))) : [] };
    };
    const a = as(query);
    if (a.found.length || !a.words.length) return a;
    const b = as(swap(query));
    if (b.found.length) return { ...b, swapped: true };
    // «наруто» → NARUTO: подсветить нечего, буквы другие
    const near = items.filter((p) => globalThis.__ytcsPage?.soundsLike?.(a.words, norm(p.title)));
    return near.length ? { words: [], found: near, swapped: true } : a;
  }
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  // подсветка найденных слов в названии
  function mark(title, words) {
    if (!words.length) return esc(title);
    const lower = String(title).toLowerCase().replace(/ё/g, "е");
    const hits = [];
    for (const w of words) {
      let i = lower.indexOf(w);
      while (i >= 0) {
        hits.push([i, i + w.length]);
        i = lower.indexOf(w, i + w.length);
      }
    }
    if (!hits.length) return esc(title);
    hits.sort((a, b) => a[0] - b[0]);
    let out = "";
    let pos = 0;
    for (const [a, b] of hits) {
      if (a < pos) continue;
      out += esc(title.slice(pos, a)) + `<mark>${esc(title.slice(a, b))}</mark>`;
      pos = b;
    }
    return out + esc(title.slice(pos));
  }

  // ---------- окно ----------
  const CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    .wrap { position: fixed; inset: 0; z-index: 2147483000; display: grid; place-items: center; padding: 16px;
      font: 500 14px/1.35 Roboto, "YouTube Sans", "Segoe UI", system-ui, sans-serif; color: #f1f1f1; }
    .bg { position: absolute; inset: 0; background: rgba(8, 8, 10, .55);
      -webkit-backdrop-filter: blur(6px); backdrop-filter: blur(6px); opacity: 0; transition: opacity .2s ease-out; }
    .dlg { --z: 1; zoom: var(--z); position: relative; display: flex; flex-direction: column; gap: 14px;
      width: min(480px, calc(var(--w, 100vw - 32px) / var(--z))); max-height: calc((100vh - 32px) / var(--z));
      padding: 20px; border-radius: 18px; background: rgba(28, 28, 30, .95);
      -webkit-backdrop-filter: blur(24px) saturate(1.6); backdrop-filter: blur(24px) saturate(1.6);
      box-shadow: 0 24px 70px rgba(0, 0, 0, .55), inset 0 0 0 1px rgba(255, 255, 255, .07);
      opacity: 0; transform: translateY(8px) scale(.97);
      transition: opacity .18s ease-out, transform .26s cubic-bezier(.23, 1, .32, 1); }
    @media (min-width: 1600px) and (min-height: 860px) { .dlg { --z: 1.2; } }
    @media (min-width: 2200px) and (min-height: 1150px) { .dlg { --z: 1.45; } }
    .wrap.aside { justify-items: start; } /* рядом с видео — место ставит beside() */
    .wrap.open .bg { opacity: 1; }
    .wrap.open .dlg { opacity: 1; transform: none; }
    .dlg > * { flex-shrink: 0; }

    /* шапка окна отделена линией — сразу видно, где заголовок */
    .top { display: flex; align-items: center; gap: 12px; margin: 0 -20px; padding: 0 20px 14px; border-bottom: 1px solid rgba(255, 255, 255, .1); }
    .heads { flex: 1; min-width: 0; }
    h2 { margin: 0; font-size: 20px; font-weight: 700; line-height: 1.25; }
    .sub { margin-top: 3px; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; color: #a6a6ad; font-size: 13px; line-height: 17px; }

    button { all: unset; box-sizing: border-box; cursor: pointer; display: inline-flex; align-items: center;
      justify-content: center; gap: 6px; height: 36px; padding: 0 14px 1px; border-radius: 10px;
      font: inherit; font-weight: 600; color: #f1f1f1; background: rgba(255, 255, 255, .1); white-space: nowrap;
      transition: background-color .14s ease, transform .1s ease-out, opacity .14s ease; }
    button:hover { background: rgba(255, 255, 255, .18); }
    button:active { transform: scale(.97); }
    button:focus-visible { outline: 2px solid rgba(255, 255, 255, .75); outline-offset: 2px; }
    button:disabled { cursor: default; opacity: .45; transform: none; }
    button svg { width: 18px; height: 18px; flex: none; }
    .x { flex: none; width: 36px; padding: 0; border-radius: 50%; }

    .search { position: relative; }
    .search svg { position: absolute; left: 12px; top: 50%; width: 18px; height: 18px; margin-top: -9px; color: #8e8e95; pointer-events: none; }
    input { all: unset; box-sizing: border-box; width: 100%; height: 42px; padding: 0 14px 1px 40px; border-radius: 12px;
      background: rgba(255, 255, 255, .08); box-shadow: inset 0 0 0 1px rgba(255, 255, 255, .08);
      font: inherit; font-size: 15px; color: #fff; }
    input::placeholder { color: #8e8e95; }
    input:focus { box-shadow: inset 0 0 0 2px rgba(255, 255, 255, .5); }

    .list { flex: 1 1 auto; flex-shrink: 1; min-height: 120px; max-height: 52vh; overflow: auto; overscroll-behavior: contain; margin: 0 -12px 0 -8px;
      padding: 0 0 0 8px; scrollbar-gutter: stable; } /* полоса — в поле окна, строки вровень с поиском */
    /* полоса прокрутки: тонкая, скруглённая, без кнопок-стрелок */
    .list::-webkit-scrollbar { width: 12px; }
    .list::-webkit-scrollbar-track { background: transparent; }
    .list::-webkit-scrollbar-button { display: none; }
    .list::-webkit-scrollbar-thumb { min-height: 36px; border: 3px solid transparent; border-radius: 6px; background: rgba(255, 255, 255, .28) content-box; }
    .list::-webkit-scrollbar-thumb:hover { background-color: rgba(255, 255, 255, .5); }
    .sec { padding: 10px 4px 6px; color: #8e8e95; font-size: 12px; font-weight: 600; letter-spacing: .02em; }
    .sec.act { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 4px 0 4px 4px; }
    .tune { height: 34px; padding: .7px 12px 0; font-size: 13px; }
    .tuning .sub { margin-top: 4px; } /* чётная высота — кнопки не встают на полпикселя */
    .back { flex: none; padding: 1px 14px 0 8px; gap: 2px; line-height: 18px; }
    .back svg { transform: translateY(-.5px); }
    .back[hidden], .all[hidden] { display: none; }
    .all { height: 42px; padding: 1px 16px 0; font-size: 15px; }
    .row { display: flex; align-items: center; gap: 12px; width: 100%; height: auto; min-height: 56px; padding: 6px 8px;
      border-radius: 12px; background: none; text-align: left; font-weight: 500; }
    .row:hover { background: rgba(255, 255, 255, .07); }
    .row:focus-visible { outline: none; background: rgba(255, 255, 255, .1); box-shadow: inset 0 0 0 2px rgba(255, 255, 255, .45); }
    .thumb { position: relative; flex: none; width: 72px; height: 40px; border-radius: 8px; overflow: hidden;
      background: rgba(255, 255, 255, .08) center / cover no-repeat; display: grid; place-items: center; color: #8e8e95; }
    .thumb svg { width: 20px; height: 20px; }
    .thumb img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; }
    .txt { flex: 1; min-width: 0; }
    .t { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; overflow-wrap: break-word; line-height: 19px; font-size: 14.5px; color: #f1f1f1; }
    .t mark { background: rgba(255, 59, 92, .32); color: #fff; border-radius: 3px; padding: 0 1px; }
    .m { display: flex; align-items: center; gap: 5px; margin-top: 2px; color: #8e8e95; font-size: 12.5px;
      overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
    .m svg { width: 13px; height: 13px; flex: none; }
    .box { flex: none; width: 24px; height: 24px; border-radius: 7px; box-shadow: inset 0 0 0 2px rgba(255, 255, 255, .35);
      display: grid; place-items: center; color: transparent; transition: background-color .14s ease, box-shadow .14s ease; }
    .box svg { display: block; width: 16px; height: 16px; stroke-width: 2.6; }
    .box .ck2 { display: none; }
    .row[aria-checked="true"] .box { background: #ff3b5c; box-shadow: none; color: #fff; }
    /* часть выбранных видео уже в плейлисте */
    .row[aria-checked="mixed"] .box { background: rgba(255, 59, 92, .3); box-shadow: inset 0 0 0 2px #ff3b5c; color: #fff; }
    .row[aria-checked="mixed"] .box .ck1 { display: none; }
    .row[aria-checked="mixed"] .box .ck2 { display: block; }
    .row.changed .t::after { content: "•"; margin-left: 6px; color: #ff6b85; }
    .row.create .thumb { background: rgba(255, 59, 92, .16); color: #ff6b85; }
    .empty { padding: 28px 8px; color: #a6a6ad; text-align: center; line-height: 1.5; }
    .skel { height: 56px; margin: 4px 0; border-radius: 12px; background: linear-gradient(90deg, rgba(255,255,255,.05), rgba(255,255,255,.1), rgba(255,255,255,.05));
      background-size: 200% 100%; animation: sk 1.2s linear infinite; }
    @keyframes sk { to { background-position: -200% 0; } }

    .foot { display: flex; align-items: center; gap: 10px; }
    .info { flex: 1; min-width: 0; color: #a6a6ad; font-size: 13px; }
    .info.err { color: #ff8095; }
    .tg { height: 42px; padding: 1px 16px 0 13px; font-size: 15px; }
    .tg[hidden] { display: none; }
    .go { height: 42px; padding: 1px 20px 0; background: #ff3b5c; color: #fff; font-size: 15px; }
    .go:hover { background: #ff2149; }

    .msg { position: absolute; left: 50%; bottom: 24px; z-index: 3; padding: 9px 16px 10px; border-radius: 999px;
      background: rgba(28, 28, 30, .94); box-shadow: 0 8px 24px rgba(0, 0, 0, .4); font-size: 13.5px; white-space: nowrap;
      transform: translate(-50%, 8px); opacity: 0; pointer-events: none;
      transition: opacity .16s ease-out, transform .22s cubic-bezier(.23, 1, .32, 1); }
    .msg.show { opacity: 1; transform: translate(-50%, 0); }
    @media (prefers-reduced-motion: reduce) { .bg, .dlg, .msg { transition: none; } .skel { animation: none; } }
  `;

  let ui = null;

  function videoIdFromPage() {
    const v = new URLSearchParams(location.search).get("v");
    if (location.pathname === "/watch" && v) return v;
    return location.pathname.match(/^\/shorts\/([A-Za-z0-9_-]{6,20})/)?.[1] || null;
  }
  // название — из заголовка под видео: заголовок вкладки бывает испорчен («How How How…»)
  const pageTitle = () => globalThis.__ytcsPage?.openNow().title || document.title.replace(/^\(\d+\)\s*/, "").replace(/\s*-\s*YouTube$/, "");

  function toast(text, ms = 2400) {
    if (!ui) return;
    const m = ui.$(".msg");
    m.textContent = text;
    m.classList.add("show");
    clearTimeout(ui.msgTimer);
    ui.msgTimer = setTimeout(() => m.classList.remove("show"), ms);
  }
  function setInfo(text, err = false) {
    const el = ui.$(".info");
    el.textContent = text;
    el.classList.toggle("err", err);
  }

  // Отметки плейлистов: has — как было при открытии, want — как отмечено сейчас.
  // "all" — видео там (все выбранные), "some" — часть выбранных, "none" — нет.
  const changes = () => ui.items.filter((p) => p.want !== p.has);
  const ARIA = { all: "true", some: "mixed", none: "false" };
  const stateOf = (p) => (p.contains ? "all" : "none");

  function rowHtml(p, words, why = "") {
    const lib = ui.lib.get(p.id);
    const src = lib?.thumb && !ui.badThumb.has(lib.thumb) ? lib.thumb : "";
    const meta = [why || PRIVACY[p.privacy] || "", why ? "" : lib?.updated || ""].filter(Boolean).join(" · ");
    const title = p.has === "some" && p.want === "some" ? ` title="Здесь уже часть выбранных видео"` : "";
    return `<button class="row${p.want !== p.has ? " changed" : ""}" role="checkbox" aria-checked="${ARIA[p.want]}" data-id="${esc(p.id)}"${title}>
      <span class="thumb">${ICON.list}${src ? `<img alt="" src="${esc(src)}">` : ""}</span>
      <span class="txt"><div class="t">${mark(p.title, words)}</div><div class="m">${privIcon(p.privacy)}${esc(meta)}</div></span>
      <span class="box"><span class="ck1">${ICON.check}</span><span class="ck2">${ICON.dash}</span></span>
    </button>`;
  }

  // «Какие плейлисты предлагать»: снята галочка — плейлиста нет в «Подходит», а сохранить в него можно как раньше
  function tuneRow(p, words) {
    const lib = ui.lib.get(p.id);
    const src = lib?.thumb && !ui.badThumb.has(lib.thumb) ? lib.thumb : "";
    return `<button class="row" role="checkbox" aria-checked="${!ui.noFit.has(p.id)}" data-id="${esc(p.id)}">
      <span class="thumb">${ICON.list}${src ? `<img alt="" src="${esc(src)}">` : ""}</span>
      <span class="txt"><div class="t">${mark(p.title, words)}</div><div class="m">${esc(lib?.updated || PRIVACY[p.privacy] || "")}</div></span>
      <span class="box"><span class="ck1">${ICON.check}</span></span>
    </button>`;
  }
  // «Понравившиеся» и «Смотреть позже» не предлагаются никогда — и в списке их нет
  const tunable = () => ui.items.filter((p) => p.id !== "LL" && p.id !== "WL");
  function toggleFit(id) {
    ui.noFit.has(id) ? ui.noFit.delete(id) : ui.noFit.add(id);
    save(NOFIT_KEY, [...ui.noFit]);
    ui.root.querySelector(`.row[data-id="${CSS_ESCAPE(id)}"]`)?.setAttribute("aria-checked", String(!ui.noFit.has(id)));
    renderFoot();
  }
  function toggleAllFit() {
    const all = tunable();
    const off = all.some((p) => !ui.noFit.has(p.id));
    for (const p of all) off ? ui.noFit.add(p.id) : ui.noFit.delete(p.id);
    save(NOFIT_KEY, [...ui.noFit]);
    render();
  }
  function heads() {
    ui.wrap.classList.toggle("tuning", ui.tune);
    ui.$(".back").hidden = !ui.tune;
    ui.$(".all").hidden = !ui.tune;
    ui.$(".tg").hidden = ui.tune || !globalThis.__ytcsVideoActions?.archiveReady?.();
    ui.$("h2").textContent = ui.tune ? "Какие плейлисты предлагать" : ui.head;
    ui.$(".sub").textContent = !ui.tune
      ? ui.subText
      : ui.fitReady
        ? "Без галочки плейлист не попадёт в «Подходит»"
        : "Подсказки появятся, когда расширение соберёт ваши плейлисты: откройте «Мою библиотеку».";
    ui.$("input").placeholder = ui.tune ? "Найти плейлист" : "Найти плейлист или создать новый";
    ui.$(".go").textContent = ui.tune ? "Готово" : "Сохранить";
  }
  function setTune(on) {
    ui.tune = on;
    ui.query = ui.$("input").value = "";
    heads();
    render();
    ui.$(".list").scrollTop = 0;
    ui.$("input").focus({ preventScroll: true });
  }
  async function endTune() {
    const mine = ui;
    if (mine.saving) return;
    if (mine.goBack?.()) return close(); // открыли из окна YouTube, и оно ещё на экране
    mine.saving = true; // подбор заново — доли секунды
    await Promise.race([getFit(mine), new Promise((r) => setTimeout(r, 1000))]);
    mine.saving = false;
    if (ui === mine) setTune(false);
  }
  function getFit(mine) {
    return ask({ type: "pl:suggest", videos: mine.about }).then((r) => {
      if (ui !== mine || !Array.isArray(r?.items)) return;
      mine.fitReady = r.ready !== false;
      mine.fit = r.items;
    });
  }

  function render() {
    if (!ui) return;
    const list = ui.$(".list");
    if (ui.loading) {
      list.innerHTML = '<div class="skel"></div>'.repeat(6);
      return;
    }
    if (ui.error) {
      list.innerHTML = `<div class="empty">${esc(ui.error)}</div>`;
      ui.$(".go").disabled = true;
      return;
    }
    const q = norm(ui.query);
    let html = "";
    // «Настроить» — у «Подходит», а без подсказок — в первом же заголовке списка
    const sec = (t, first) =>
      first && ui.fitReady ? `<div class="sec act"><span>${t}</span><button class="tune" title="Какие плейлисты предлагать">Настроить</button></div>` : `<div class="sec">${t}</div>`;
    if (ui.tune) {
      const { words, found } = q ? wordsFor(ui.query, tunable()) : { words: [], found: tunable() };
      html = found.map((p) => tuneRow(p, words)).join("") || `<div class="empty">Плейлистов с «${esc(ui.query.trim())}» нет</div>`;
    } else if (q) {
      const { words, found, swapped } = wordsFor(ui.query, ui.items);
      // точного совпадения нет — предлагаем создать плейлист с этим названием
      const create = ui.items.some((p) => norm(p.title) === q)
        ? ""
        : `<button class="row create" data-create="1"><span class="thumb">${ICON.plus}</span>
          <span class="txt"><div class="t">Создать «${esc(ui.query.trim())}»</div><div class="m">${ICON.lock}Новый приватный плейлист — видео сразу в нём</div></span></button>`;
      const rows = found.map((p) => rowHtml(p, words)).join("");
      html += swapped ? rows + create : create + rows; // нашлось в другой раскладке — сначала оно
      if (!found.length) html += `<div class="empty">Плейлистов с «${esc(ui.query.trim())}» нет</div>`;
    } else {
      // где видео уже лежит (has — как было при открытии: отметили сейчас — строка не прыгает)
      const inside = ui.items.filter((p) => p.has !== "none");
      const fit = ui.fit.map((f) => ({ f, p: ui.items.find((p) => p.id === f.id) })).filter((x) => x.p && !inside.includes(x.p));
      const fitIds = fit.map((x) => x.p.id);
      if (inside.length) html += `${sec("Уже добавлено", !fit.length)}${inside.map((p) => rowHtml(p, [])).join("")}`;
      if (fit.length) html += `${sec("Подходит", true)}${fit.map((x) => rowHtml(x.p, [], x.f.why)).join("")}`;
      const recentIds = ui.recent.filter((id) => !fitIds.includes(id) && ui.items.some((p) => p.id === id && !inside.includes(p))).slice(0, 5);
      const recent = recentIds.map((id) => ui.items.find((p) => p.id === id));
      if (recent.length) {
        html += `${sec("Недавние", !fit.length && !inside.length)}${recent.map((p) => rowHtml(p, [])).join("")}`;
      }
      if (recent.length || fit.length || inside.length || ui.fitReady) html += sec(`Все плейлисты · ${ui.items.length}`, !recent.length && !fit.length && !inside.length);
      html += ui.items
        .filter((p) => !recentIds.includes(p.id) && !fitIds.includes(p.id) && !inside.includes(p))
        .map((p) => rowHtml(p, []))
        .join("");
    }
    list.innerHTML = html;
    // высота списка — по первому полному показу: при поиске окно не прыгает
    if (!q && !ui.listH && ui.items.length) {
      ui.listH = list.offsetHeight;
      list.style.height = `${ui.listH}px`;
    }
    renderFoot();
  }

  function renderFoot() {
    if (!ui || ui.loading || ui.error) return;
    if (ui.tune) {
      const all = tunable();
      const n = all.filter((p) => !ui.noFit.has(p.id)).length;
      setInfo(`Предлагаются ${n} из ${all.length}`);
      ui.$(".all").textContent = n ? "Снять все" : "Отметить все";
      ui.$(".go").disabled = false;
      return;
    }
    const ch = changes();
    const add = ch.filter((p) => p.want === "all").length;
    const del = ch.length - add;
    const inN = ui.items.filter((p) => p.want === "all").length;
    const someN = ui.items.filter((p) => p.want === "some").length;
    const n = ui.videoIds.length;
    const parts = [];
    if (add) parts.push(`+${add}`);
    if (del) parts.push(`−${del}`);
    let info;
    if (n === 1) info = ch.length ? `Изменения: ${parts.join(", ")} · видео будет в ${inN}` : inN ? `Видео уже в ${inN} ${plural(inN)}` : "Отметьте плейлисты галочками";
    else if (ch.length) info = `Изменения: ${parts.join(", ")} · для ${n} видео`;
    else if (inN) info = `Все ${n} видео уже в ${inN} ${plural(inN)}` + (someN ? `, часть — ещё в ${someN}` : "");
    else if (someN) info = `Часть видео уже в ${someN} ${plural(someN)}`;
    else info = "Отметьте плейлисты галочками";
    setInfo(info);
    ui.$(".go").disabled = !ch.length || ui.saving;
  }
  const plural = (n) => (n % 10 === 1 && n % 100 !== 11 ? "плейлисте" : "плейлистах");

  // Клик по плейлисту: есть ↔ нет; если там была часть видео — по кругу
  // «во всех» → «ни в одном» → «как было».
  function toggle(id) {
    const p = ui.items.find((x) => x.id === id);
    if (!p || ui.saving) return;
    if (p.has === "some") p.want = p.want === "some" ? "all" : p.want === "all" ? "none" : "some";
    else p.want = p.want === "all" ? "none" : "all";
    const row = ui.root.querySelector(`.row[data-id="${CSS_ESCAPE(id)}"]`);
    // обновляем строку на месте — фокус и прокрутка не прыгают
    if (row) {
      row.setAttribute("aria-checked", ARIA[p.want]);
      row.classList.toggle("changed", p.want !== p.has);
    }
    renderFoot();
  }
  // globalThis.CSS — встроенный CSS.escape (здесь CSS — строка со стилями окна)
  const CSS_ESCAPE = (s) => (globalThis.CSS?.escape ? globalThis.CSS.escape(s) : String(s).replace(/"/g, '\\"'));

  async function createFromQuery() {
    const title = ui.query.trim();
    if (!title || ui.saving || ui.loading || ui.error) return;
    const mine = ui;
    const n = ui.videoIds.length;
    ui.saving = true;
    setInfo(`Создаю «${title}»…`);
    try {
      const { id } = await call("create", { title, privacy: "PRIVATE", videoIds: ui.videoIds });
      markSaved(mine.videoIds, true);
      if (ui !== mine) return;
      ui.items.unshift({ id, title, privacy: "PRIVATE", has: "all", want: "all" });
      if (ui.per) for (const v of ui.videoIds) ui.per.get(v)?.add(id);
      remember(mine, [id]);
      ui.query = "";
      ui.$("input").value = "";
      const text = n > 1 ? `Создан плейлист «${title}», в нём ${n} видео` : `Создан плейлист «${title}», видео в нём`;
      // больше ничего не отмечено — дело сделано, окно закрываем; есть отметки — ждём «Сохранить»
      if (!changes().length) {
        mine.onSaved?.(mine.videoIds.slice()); // отмеченные в ленте видео — снять выбор
        close();
        return pageToast(text);
      }
      toast(text);
    } catch (e) {
      if (ui === mine) setInfo(ERRORS[e.code] || ERRORS.fail, true);
    } finally {
      if (ui === mine) {
        ui.saving = false;
        render();
      }
    }
  }

  function remember(state, ids) {
    state.recent = [...ids, ...state.recent.filter((x) => !ids.includes(x))].slice(0, 20);
    save(RECENT_KEY, state.recent);
    void saveNames(state.recent, state.items);
  }

  // Названия недавних плейлистов — меню плеера показывает «Сохранить в «…»» сразу, без запроса
  async function saveNames(recent, items) {
    const old = (await load(NAMES_KEY)) || {};
    const names = {};
    for (const id of recent.slice(0, 20)) {
      const t = items.find((p) => p.id === id)?.title || old[id];
      if (t) names[id] = t;
    }
    save(NAMES_KEY, names);
  }

  // Сообщение на странице — когда окна нет (сохранение доведено без него, «в последний плейлист»)
  function pageToast(text) {
    document.getElementById("ytcs-pl-toast")?.remove();
    const t = document.createElement("div");
    t.id = "ytcs-pl-toast";
    t.textContent = text;
    t.setAttribute("role", "status");
    // отступ сверху больше, чем снизу: Roboto сидит в строке высоко (замер tools/align)
    t.style.cssText =
      "position:fixed;left:50%;top:72px;z-index:2147483001;transform:translateX(-50%);max-width:calc(100vw - 32px);" +
      "padding:13px 20px 10px;border-radius:999px;background:rgba(28,28,30,.94);color:#f1f1f1;" +
      "font:500 15px/1.3 Roboto,Arial,sans-serif;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;" +
      "box-shadow:0 8px 30px rgba(0,0,0,.4);transition:opacity .2s ease;pointer-events:none";
    (document.fullscreenElement || document.documentElement).appendChild(t);
    setTimeout(() => (t.style.opacity = "0"), 2600);
    setTimeout(() => t.remove(), 2900);
  }

  // Сохранить отмеченное: по одному запросу на плейлист и видео, неспешно.
  // Сохранение доводится до конца, даже если окно закрыли посреди него или
  // автовоспроизведение ушло на другое видео: итог — сообщением на странице.
  async function apply() {
    if (!ui || ui.loading || ui.error || ui.saving) return;
    const ch = changes();
    if (!ch.length) return;
    const mine = ui;
    const videoIds = ui.videoIds;
    const n = videoIds.length;
    mine.saving = true;
    mine.$(".go").disabled = true;
    // где «часть видео» — какие именно, узнали при открытии (mine.per): лишний раз не добавляем и не убираем
    const per = mine.per;
    const isIn = (p, v) => (p.has === "all" ? true : p.has === "none" ? false : per.get(v).has(p.id));
    // по плейлисту — одним запросом на пачку до 50 видео (одно видео — обычный edit)
    const jobs = [];
    for (const p of ch) {
      const add = p.want === "all";
      const vids = videoIds.filter((v) => isIn(p, v) !== add);
      for (let i = 0; i < vids.length; i += 50) jobs.push({ p, vids: vids.slice(i, i + 50), add });
    }
    const failed = new Set();
    let done = 0;
    for (const j of jobs) {
      done++;
      if (ui === mine) setInfo(jobs.length > 1 ? `Сохраняю… ${done} из ${jobs.length}` : "Сохраняю…");
      try {
        if (j.vids.length === 1) await call("edit", { playlistId: j.p.id, videoId: j.vids[0], add: j.add });
        else await call("editMany", { playlistId: j.p.id, add: j.add ? j.vids : [], remove: j.add ? [] : j.vids }, 30000);
        if (per) for (const v of j.vids) j.add ? per.get(v).add(j.p.id) : per.get(v).delete(j.p.id);
      } catch (e) {
        failed.add(j.p);
        // своя причина от YouTube — покажем её, а не «попробуйте ещё раз»
        j.p.why = e.code === "yt" ? e.message.trim().replace(/\.$/, "") : "";
      }
    }
    for (const p of ch) {
      if (!failed.has(p)) p.has = p.want;
      // не всё получилось — пересчитываем по тому, что на самом деле сделано
      else if (per) {
        const c = videoIds.filter((v) => per.get(v).has(p.id)).length;
        p.has = p.want = c === 0 ? "none" : c === n ? "all" : "some";
      }
    }
    mine.saving = false;
    const okList = ch.filter((p) => !failed.has(p));
    const added = okList.filter((p) => p.want === "all");
    if (added.length) remember(mine, added.map((p) => p.id));
    // отметка «Сохранено» на кнопке Shorts: одно видео — знаем точно, несколько — спросим заново
    markSaved(videoIds, n === 1 ? mine.items.some((p) => p.has === "all") : null);
    const a = added.length;
    const d = okList.length - a;
    const parts = [];
    if (a) parts.push(`добавлено в ${a}`);
    if (d) parts.push(`убрано из ${d}`);
    const lc = (s) => s.charAt(0).toLowerCase() + s.slice(1);
    const failedList = [...failed];
    const fail = failedList.length
      ? `Не получилось: ${failedList.map((p) => (p.why ? `«${p.title}» — ${lc(p.why)}` : `«${p.title}»`)).join("; ")}` +
        (failedList.some((p) => !p.why) ? " — попробуйте ещё раз" : "")
      : "";
    const okText = `Сохранено${n > 1 ? ` ${n} видео` : ""}: ${parts.join(", ")}`;
    if (!fail) {
      try {
        mine.onSaved?.(videoIds.slice());
      } catch (e) {
        /* выбор в ленте — не главное */
      }
    }
    if (ui !== mine) {
      pageToast(fail || okText);
      return;
    }
    if (fail) {
      render();
      return setInfo(fail, true);
    }
    // сохранили — окно сразу уходит, итог — сообщением на странице
    close();
    pageToast(okText);
  }

  // ---------- клавиши ----------
  function onKeys(e) {
    if (!ui) return;
    e.stopImmediatePropagation(); // горячие клавиши YouTube не срабатывают
    const k = e.key;
    const ae = ui.root.activeElement;
    const rows = () => [...ui.root.querySelectorAll(".row")];
    if (k === "Escape") {
      e.preventDefault();
      return ui.tune ? void endTune() : close();
    }
    if (k === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      return ui.tune ? void endTune() : apply();
    }
    if (k === "ArrowDown" || k === "ArrowUp") {
      e.preventDefault();
      const r = rows();
      if (!r.length) return;
      const i = r.indexOf(ae);
      const next = k === "ArrowDown" ? (i < 0 ? 0 : Math.min(r.length - 1, i + 1)) : i <= 0 ? -1 : i - 1;
      if (next < 0) ui.$("input").focus();
      else r[next].focus();
      return;
    }
    if (k === "Tab") {
      // фокус не уходит на страницу под окном
      const items = [ui.$("input"), ...ui.root.querySelectorAll(".list button, .foot button, .back, .x")].filter((el) => el && !el.disabled && !el.hidden);
      const i = items.indexOf(ae);
      e.preventDefault();
      items[e.shiftKey ? (i <= 0 ? items.length - 1 : i - 1) : (i + 1) % items.length]?.focus();
      return;
    }
    if (ui.loading || ui.error) return;
    if (ae?.tagName === "INPUT") {
      if (k === "Enter" && !e.repeat) {
        e.preventDefault();
        // Пустой поиск — сохранить. Есть плейлист с точно таким названием или
        // найден ровно один — отметить его. Ничего не найдено — создать.
        const q = norm(ui.query);
        if (ui.tune) {
          if (!q) return void endTune();
          if (rows().length === 1) toggleFit(rows()[0].dataset.id);
          return;
        }
        if (!q) return apply();
        const exact = ui.items.find((p) => norm(p.title) === q);
        const r = rows().filter((x) => !x.dataset.create); // и найденное в другой раскладке
        if (exact) toggle(exact.id);
        else if (r.length === 1) toggle(r[0].dataset.id);
        else if (!r.length) createFromQuery();
      }
      return;
    }
    if (k === "Enter" && ae?.classList.contains("row")) {
      // Enter на строке — как клик: галочка или «Создать»; сохранить — Ctrl+Enter
      e.preventDefault();
      if (e.repeat) return;
      if (ui.tune) toggleFit(ae.dataset.id);
      else if (ae.dataset.create) createFromQuery();
      else toggle(ae.dataset.id);
      return;
    }
    // печать букв в любом месте окна — сразу в поиск
    if (k.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey && k !== " ") {
      ui.$("input").focus();
    }
  }

  // ---------- окно не закрывает видео ----------
  // На странице есть ролик — окно встаёт сбоку от него, а в размытом фоне под ролик вырез: можно смотреть дальше.
  const GAP = 24;
  const EDGE = 16;
  /** Видео на экране: { x, y, r, b, radius } или null (нет его, или почти всё прокручено). */
  function stage() {
    const sel = location.pathname.startsWith("/shorts/") ? "ytd-shorts #shorts-player" : location.pathname === "/watch" ? "#movie_player" : null;
    if (!sel) return null;
    const full = document.fullscreenElement;
    const top = full ? 0 : Math.max(0, document.querySelector("#masthead-container")?.getBoundingClientRect().bottom || 0);
    for (const el of document.querySelectorAll(sel)) {
      const q = el.getBoundingClientRect();
      const s = { x: Math.max(0, q.left), y: Math.max(top, q.top), r: Math.min(innerWidth, q.right), b: Math.min(innerHeight, q.bottom), radius: 0 };
      if (!q.width || !q.height || s.r - s.x < q.width / 2 || s.b - s.y < q.height / 2) continue;
      for (let p = el, i = 0; p && i < 6; p = p.parentElement, i++) s.radius = Math.max(s.radius, parseFloat(getComputedStyle(p).borderTopLeftRadius) || 0);
      return s;
    }
    return null;
  }
  /** Куда поставить окно шириной w рядом с видео s: { left, width }, { center } или null — видео всё равно не видно. */
  function beside(s, w, W) {
    const min = Math.min(w, 380);
    if ((W - w) / 2 >= s.r + EDGE || (W + w) / 2 <= s.x - EDGE) return { center: true }; // и так не мешает
    const right = W - s.r - EDGE * 2;
    const left = s.x - EDGE * 2;
    if (right >= min || left >= min) {
      const onRight = right >= min; // там же, где кнопка «Сохранить»
      const width = Math.min(w, onRight ? right : left);
      const gap = Math.min(GAP, (onRight ? right : left) - width + EDGE);
      return { width, left: onRight ? s.r + gap : s.x - gap - width };
    }
    // места сбоку нет (широкий экран, весь экран, узкое окно) — к правому краю, если больше половины видео останется видно
    const width = [w, min].find((k) => W - EDGE - k - s.x >= (s.r - s.x) * 0.55);
    return width ? { width, left: W - EDGE - width } : null;
  }
  function arrange(cur) {
    const { wrap } = cur;
    const s = stage();
    const dlg = wrap.querySelector(".dlg");
    const at = s && beside(s, 480 * (parseFloat(getComputedStyle(dlg).zoom) || 1), wrap.clientWidth);
    const aside = Boolean(at?.width);
    wrap.classList.toggle("aside", aside);
    wrap.style.paddingLeft = aside ? `${at.left}px` : "";
    wrap.style.paddingRight = aside ? "0" : "";
    wrap.style.setProperty("--w", aside ? `${at.width}px` : "100vw - 32px");
    let hole = "";
    if (at) {
      const { x, y, r, b } = s;
      const k = Math.min(s.radius, (r - x) / 2, (b - y) / 2);
      const arc = (dx, dy) => `a${k} ${k} 0 0 1 ${dx} ${dy}`;
      hole = `path(evenodd, "M0 0H${innerWidth}V${innerHeight}H0ZM${x + k} ${y}H${r - k}${arc(k, k)}V${b - k}${arc(-k, k)}H${x + k}${arc(-k, -k)}V${y + k}${arc(k, -k)}Z")`;
    }
    if (cur.hole !== hole) wrap.querySelector(".bg").style.clipPath = cur.hole = hole;
  }

  // ---------- открыть / закрыть ----------
  // вошли во весь экран или вышли — окно осталось бы под видео
  document.addEventListener("fullscreenchange", () => close());
  function close() {
    if (!ui) return;
    const cur = ui;
    ui = null;
    cur.wrap.classList.remove("open");
    cur.wrap.style.pointerEvents = "none";
    window.removeEventListener("keydown", onKeys, true);
    clearInterval(cur.watch);
    setTimeout(() => cur.host.remove(), 220);
    cur.prevFocus?.focus?.({ preventScroll: true });
  }

  // opts: { videoId, title } — одно видео (по умолчанию — видео этой страницы);
  // { videos: [{ id, title }], onSaved(ids) } — несколько, из выбора в ленте.
  async function open(opts = {}) {
    const videos = (Array.isArray(opts.videos) ? opts.videos : []).filter((v) => /^[A-Za-z0-9_-]{11}$/.test(v?.id || ""));
    const videoIds = videos.length ? [...new Set(videos.map((v) => v.id))] : [opts.videoId || videoIdFromPage()].filter(Boolean);
    if (!videoIds.length) return false;
    const videoId = videoIds[0];
    const multi = videoIds.length > 1;
    if (videos.length === 1 && !opts.title) opts = { ...opts, title: videos[0].title || "" };
    close();
    globalThis.__ytcsClip?.close?.(); // одно окно за раз — иначе спорят за клавиши
    const host = document.createElement("div");
    host.id = "ytcs-playlists";
    const root = host.attachShadow({ mode: "open" });
    root.innerHTML = `<style>${CSS}</style>
      <div class="wrap">
        <div class="bg"></div>
        <div class="dlg" role="dialog" aria-modal="true" aria-labelledby="t">
          <div class="top">
            <button class="back" hidden>${ICON.back}Назад</button>
            <div class="heads"><h2 id="t">Сохранить в плейлисты</h2><div class="sub"></div></div>
            <button class="x" aria-label="Закрыть (Esc)" title="Закрыть (Esc)">${ICON.close}</button>
          </div>
          <label class="search">${ICON.search}<input placeholder="Найти плейлист или создать новый" spellcheck="false" aria-label="Поиск плейлиста" /></label>
          <div class="list" role="group" aria-label="Плейлисты"></div>
          <div class="foot">
            <div class="info" aria-live="polite"></div>
            <button class="tg" hidden title="Сохранить видео в бот-архив Telegram">${ICON.tg}В Telegram</button>
            <button class="all" hidden>Снять все</button>
            <button class="go" disabled>Сохранить</button>
          </div>
        </div>
        <div class="msg" role="status"></div>
      </div>`;
    (document.fullscreenElement || document.documentElement).appendChild(host);
    const wrap = root.querySelector(".wrap");
    ui = {
      host,
      root,
      wrap,
      $: (s) => root.querySelector(s),
      videoIds,
      onSaved: typeof opts.onSaved === "function" ? opts.onSaved : null,
      items: [],
      lib: new Map(),
      recent: [],
      fit: [], // «Подходит»: { id, why }
      fitReady: false, // каталог библиотеки собран — есть что настраивать
      noFit: new Set(),
      tune: Boolean(opts.tune), // «Какие плейлисты предлагать»
      goBack: typeof opts.goBack === "function" ? opts.goBack : null,
      head: "Сохранить в плейлисты",
      subText: "",
      badThumb: new Set(),
      query: "",
      loading: true,
      error: null,
      saving: false,
      prevFocus: document.activeElement,
    };
    const mine = ui;
    const own = !multi && videoId === videoIdFromPage();
    // для «В Telegram»: те же поля, что у кнопки на обложке
    mine.about = multi
      ? videoIds.map((id) => ({ videoId: id, ...(({ title, channel, len }) => ({ title, channel, len }))(videos.find((v) => v.id === id) || {}) }))
      : [{ videoId, title: opts.title || (own ? pageTitle() : ""), channel: opts.channel || (own ? pageChannel() : ""), len: opts.len || 0 }];
    const sub = root.querySelector(".sub");
    if (multi) {
      const names = videos.map((v) => v.title).filter(Boolean);
      const shown = names.slice(0, 2).map((t) => `«${t}»`).join(", ");
      const rest = videoIds.length - Math.min(2, names.length);
      ui.subText = `${videoIds.length} видео` + (shown ? `: ${shown}${rest ? ` и ещё ${rest}` : ""}` : "");
      sub.title = names.join("\n");
      ui.head = `Сохранить ${videoIds.length} видео в плейлисты`;
    } else ui.subText = opts.title || (own ? pageTitle() : "Ролик из ленты");
    // ролик не этой страницы (правый клик по превью) — название и канал берём у YouTube: они нужны и для «Подходит»
    const known = mine.about[0];
    const named =
      multi || own || (known.title && known.channel)
        ? Promise.resolve()
        : Promise.resolve(globalThis.__ytcsPage?.about?.(videoId))
            .then((d) => {
              if (ui !== mine || !d?.title) return;
              if (!opts.title) mine.subText = d.title;
              heads();
              Object.assign(known, { title: known.title || d.title, channel: known.channel || d.channel });
            })
            .catch(() => {});
    root.querySelector(".bg").addEventListener("click", close);
    wrap.addEventListener("click", (e) => e.target === wrap && close()); // щелчок по видео в вырезе
    root.querySelector(".x").addEventListener("click", close);
    root.querySelector(".go").addEventListener("click", () => (ui?.tune ? endTune() : apply()));
    root.querySelector(".back").addEventListener("click", () => void endTune());
    root.querySelector(".all").addEventListener("click", toggleAllFit);
    const tg = root.querySelector(".tg");
    heads();
    tg.addEventListener("click", () => void sendToBot(mine));
    // обложка не загрузилась (удалили первое видео, устарела ссылка) — остаётся значок, свежую спросим у YouTube
    root.querySelector(".list").addEventListener(
      "error",
      (e) => {
        if (e.target.tagName !== "IMG") return;
        mine.badThumb.add(e.target.getAttribute("src"));
        e.target.remove();
        void refreshCovers(mine);
      },
      true
    );
    const input = root.querySelector("input");
    input.addEventListener("input", () => {
      ui.query = input.value;
      render();
      ui.$(".list").scrollTop = 0;
    });
    root.querySelector(".list").addEventListener("click", (e) => {
      if (e.target.closest(".tune")) return setTune(true);
      const row = e.target.closest(".row");
      if (!row) return;
      if (ui.tune) toggleFit(row.dataset.id);
      else if (row.dataset.create) createFromQuery();
      else toggle(row.dataset.id);
    });
    // клики и колесо не уходят в плеер под окном
    for (const t of ["click", "mousedown", "pointerdown", "dblclick"]) wrap.addEventListener(t, (e) => e.stopPropagation());
    window.addEventListener("keydown", onKeys, true);
    render();
    arrange(mine);
    mine.watch = setInterval(() => arrange(mine), 150); // окно браузера, комментарии, прокрутка — видео сдвинулось
    void wrap.offsetWidth;
    wrap.classList.add("open");
    input.focus({ preventScroll: true });

    if (!alive()) {
      ui.loading = false;
      ui.error = ERRORS.noreply;
      return render(), true;
    }
    // «Подходит» — по каталогу «Моей библиотеки» (suggest-bg.js), параллельно со списком
    const fitWait = named
      .then(() => ask({ type: "pl:suggest", videos: mine.about }))
      .then((r) => {
        if (ui !== mine || !Array.isArray(r?.items)) return;
        mine.fitReady = r.ready !== false;
        if (mine.loading) mine.fit = r.items; // список уже на экране — поздно, строки прыгнули бы
        if (mine.tune) heads();
      });
    // недавние и обложки — из хранилища сразу, список — с YouTube
    const [recent, lib, noFit] = await Promise.all([load(RECENT_KEY), load(LIB_KEY), load(NOFIT_KEY)]);
    if (ui !== mine) return true;
    ui.recent = Array.isArray(recent) ? recent : [];
    ui.noFit = new Set(Array.isArray(noFit) ? noFit : []);
    for (const it of lib?.items || []) ui.lib.set(it.id, it);
    try {
      // YouTube отвечает про одно видео за запрос — для нескольких спрашиваем
      // про каждое (по три сразу) и сами считаем: во всех, в части, ни в одном
      let items;
      if (!multi) items = (await call("list", { videoIds })).map((p) => ({ ...p, has: stateOf(p) }));
      else {
        const per = new Map();
        let base = null;
        let k = 0;
        const queue = videoIds.slice();
        const worker = async () => {
          while (queue.length && ui === mine) {
            const v = queue.shift();
            const rows = await call("list", { videoIds: [v] });
            per.set(v, new Set(rows.filter((r) => r.contains).map((r) => r.id)));
            base ||= rows;
            if (ui === mine) setInfo(`Смотрю, где уже лежат видео… ${++k} из ${videoIds.length}`);
          }
        };
        await Promise.all([worker(), worker(), worker()]);
        if (ui !== mine) return true;
        ui.per = per;
        items = base.map((p) => {
          const c = videoIds.filter((v) => per.get(v).has(p.id)).length;
          return { ...p, has: c === 0 ? "none" : c === videoIds.length ? "all" : "some" };
        });
      }
      // подсказка почти всегда уже готова; не успела — показываем без неё, чтобы строки потом не прыгали
      await Promise.race([fitWait, new Promise((r) => setTimeout(r, 400))]);
      if (ui !== mine) return true;
      ui.items = items.map((p) => ({ ...p, want: p.has }));
      if (!multi) markSaved(videoIds, ui.items.some((p) => p.has === "all"));
      void saveNames(ui.recent, ui.items);
      ui.loading = false;
      render();
    } catch (e) {
      if (ui !== mine) return true;
      ui.loading = false;
      ui.error = ERRORS[e.code] || ERRORS.fail;
      render();
      return true;
    }
    // обложки устарели — обновляем тихо в фоне
    if (!lib?.ts || Date.now() - lib.ts > LIB_TTL) void refreshCovers(mine);
    return true;
  }

  // свежие обложки и «обновлено…» со страницы «Плейлисты» — раз за окно
  function refreshCovers(mine) {
    if (mine.coversAsked || !alive()) return;
    mine.coversAsked = true;
    return call("library", {}, 30000)
      .then((items) => {
        if (!items?.length) return; // пусто — не запоминаем на 6 часов
        save(LIB_KEY, { ts: Date.now(), items });
        if (ui !== mine) return;
        for (const it of items) ui.lib.set(it.id, it);
        const scroll = ui.$(".list").scrollTop;
        render();
        ui.$(".list").scrollTop = scroll;
      })
      .catch(() => {});
  }

  const pageChannel = () => globalThis.__ytcsPage?.openNow().channel || "";
  function ask(msg) {
    try {
      return chrome.runtime.sendMessage(msg).catch(() => null);
    } catch (e) {
      return Promise.resolve(null);
    }
  }

  // «В Telegram» — видео в бот-архив, как кнопка на обложке; плейлисты не трогает
  async function sendToBot(mine) {
    const va = globalThis.__ytcsVideoActions;
    if (!va?.archive || mine.sending) return;
    mine.sending = true;
    const b = mine.$(".tg");
    b.disabled = true;
    let n = 0;
    for (const v of mine.about) {
      const r = await va.archive(v);
      if (r?.ok) n++;
    }
    mine.sending = false;
    if (ui !== mine) return;
    b.disabled = n === mine.about.length;
    if (n) b.lastChild.textContent = n === mine.about.length ? "В архиве" : `В архиве ${n} из ${mine.about.length}`;
  }

  window.addEventListener("yt-navigate-start", close);

  // ---------- «Сохранить» на Shorts ----------
  // Кнопка там родная (щелчок по ней перехватывает shorts.js), в вёрстку YouTube ничего не
  // вставляем. Ролик уже хоть в одном вашем плейлисте — закладка на ней закрашена.
  const FILL = `url("data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M5 3h14v18l-7-4.7L5 21z"/></svg>')}")`;
  const SAVE_BTN = 'html[data-ytcs-short-saved] ytd-shorts reel-action-bar-view-model > toggle-button-view-model button[aria-pressed="false"]';
  const SHORTS_CSS = `
    ${SAVE_BTN} svg { visibility: hidden; }
    ${SAVE_BTN} .ytIconWrapperHost { background: currentColor; -webkit-mask: ${FILL} center / 24px 24px no-repeat; mask: ${FILL} center / 24px 24px no-repeat; }
    /* подписи колонки («Поделиться») стояли впритык к видео — отодвигаем её;
       затемнение под названием у YouTube на те же 12 px уже ролика — справа оставалась светлая полоса.
       В раскладке ExtractOverlay (декабрь 2026) название — слева от ролика, и этим же отступом YouTube
       обводит колонку вокруг видео: там его не трогаем, иначе кнопки ложатся на ролик */
    ytd-shorts .ytReelPlayerOverlayViewModelHostExtractActionBar > .ytReelPlayerOverlayViewModelActionsContainer { transform: translateX(10px); }
    ytd-shorts #experiment-overlay:has(.ytReelPlayerOverlayViewModelHostExtractActionBar) { overflow: visible !important; } /* иначе слой YouTube срезает край «Поделиться» */
    ytd-shorts .ytReelPlayerOverlayViewModelHostExtractOverlay > .ytReelPlayerOverlayViewModelActionsContainer { transform: translateX(12px); }
    ytd-shorts .ytReelPlayerOverlayViewModelHostExtractActionBar:not(.ytReelPlayerOverlayViewModelHostExtractOverlay) > .ytReelPlayerOverlayViewModelMetadataContainer { margin-right: -12px; }`;

  // id ролика → есть ли он хоть в одном вашем плейлисте. Узнаём лениво —
  // когда Short оказался на экране, одним запросом; после сохранения — сразу.
  const savedCache = new Map();
  let savedAsking = null;
  let savedFails = 0;
  let savedWait = 0; // после сбоя не спрашиваем раньше этого времени
  // ids: какие видео; saved: true/false — знаем точно, null — забыть и спросить заново
  function markSaved(ids, saved) {
    for (const id of ids) saved === null ? savedCache.delete(id) : savedCache.set(id, saved);
    syncShort();
  }

  function syncShort() {
    const id = location.pathname.startsWith("/shorts/") && alive() ? videoIdFromPage() : null;
    document.documentElement.toggleAttribute("data-ytcs-short-saved", Boolean(id && savedCache.get(id)));
    if (!id) return;
    if (!document.getElementById("ytcs-shorts-css")) {
      const st = document.createElement("style");
      st.id = "ytcs-shorts-css";
      st.textContent = SHORTS_CSS;
      (document.head || document.documentElement).appendChild(st);
    }
    if (savedCache.has(id) || savedAsking || Date.now() < savedWait) return; // по одному запросу; следующий — на следующем тике
    savedAsking = id;
    call("list", { videoIds: [id] }, 15000)
      .then((rows) => {
        savedFails = 0;
        savedCache.set(id, rows.some((r) => r.contains));
      })
      .catch((e) => {
        // не вошли в аккаунт — остаётся «Сохранить», по кругу не спрашиваем; сбой сети — спросим ещё, всё реже
        if (e?.code === "loggedout" || e?.code === "denied") return void savedCache.set(id, false);
        savedWait = Date.now() + Math.min(60000, 3000 * 2 ** savedFails++);
      })
      .finally(() => {
        savedAsking = null;
        syncShort();
      });
  }
  setInterval(syncShort, 1000);

  // ---------- «Сохранить в последний плейлист» ----------
  // Последний — тот, куда вы сохраняли в окне последним (plRecent[0]).
  async function last() {
    const [recent, names] = await Promise.all([load(RECENT_KEY), load(NAMES_KEY)]);
    const id = Array.isArray(recent) ? recent[0] : null;
    return id ? { id, title: names?.[id] || "" } : null;
  }

  let quickBusy = false;
  async function quickSave() {
    const videoId = videoIdFromPage();
    if (!videoId) return pageToast("Откройте видео, чтобы сохранить его"), false;
    if (!alive()) return pageToast(ERRORS.noreply), false;
    if (quickBusy) return false;
    const target = await last();
    // ещё ни разу не сохраняли — обычное окно, после него «последний» появится
    if (!target) return open();
    quickBusy = true;
    try {
      const rows = await call("list", { videoIds: [videoId] });
      const p = rows.find((r) => r.id === target.id);
      if (!p) {
        pageToast("Последнего плейлиста больше нет — выберите, куда сохранить");
        return open();
      }
      if (p.title && p.title !== target.title) {
        const names = (await load(NAMES_KEY)) || {};
        save(NAMES_KEY, { ...names, [p.id]: p.title });
      }
      if (p.contains) {
        pageToast(`Уже в «${p.title}»`);
        markSaved([videoId], true);
        return true;
      }
      await call("edit", { playlistId: p.id, videoId, add: true });
      markSaved([videoId], true);
      pageToast(`Сохранено в «${p.title}»`);
      return true;
    } catch (e) {
      pageToast(e.code === "yt" ? `Не получилось: ${e.message.trim().replace(/\.$/, "")}` : ERRORS[e.code] || ERRORS.fail);
      return false;
    } finally {
      quickBusy = false;
    }
  }

  // команда «Сохранить в последний плейлист» (своя клавиша — chrome://extensions/shortcuts)
  try {
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (msg?.type !== "yt:quicksave") return;
      sendResponse({ ok: true });
      void quickSave();
    });
  } catch (e) {
    /* расширение обновилось — эта копия скрипта уже не главная */
  }

  globalThis.__ytcsPlaylists = { open, close, last, quickSave };
})();
