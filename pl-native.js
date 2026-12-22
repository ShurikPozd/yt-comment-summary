"use strict";

// Поиск в родном окне YouTube «Выберите плейлист» (кнопка «Добавить в плейлист», «⋮ → Сохранить»):
// строка поиска между заголовком и списком. Понимает другую раскладку («ащщв» → «food»).
// Ничего не нажимает и не сохраняет — только прячет неподходящие строки.
(() => {
  if (globalThis.__ytcsPlNative) return;
  globalThis.__ytcsPlNative = true;
  const MIN = 6; // короткий список и так весь на виду

  const CSS = `
    .ytcs-plq { display: block; box-sizing: border-box; padding: 4px 16px 8px; }
    .ytcs-plq input { all: unset; box-sizing: border-box; display: block; width: 100%; height: 40px; padding: 0 14px 0 40px; border-radius: 20px;
      font: 400 15px/40px Roboto, Arial, sans-serif; color: #0f0f0f; cursor: text;
      background: rgba(0, 0, 0, .06) url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%23777' stroke-width='2' stroke-linecap='round'%3E%3Ccircle cx='11' cy='11' r='7'/%3E%3Cpath d='M20 20l-3.5-3.5'/%3E%3C/svg%3E") 13px 50% / 18px 18px no-repeat; }
    html[dark] .ytcs-plq input { color: #f1f1f1; background-color: rgba(255, 255, 255, .1); }
    .ytcs-plq input::placeholder { color: #777; }
    html[dark] .ytcs-plq input::placeholder { color: #aaa; }
    .ytcs-plq input:focus { box-shadow: inset 0 0 0 2px #e8002d; }
    html[dark] .ytcs-plq input:focus { box-shadow: inset 0 0 0 2px #ff3b5c; }
    .ytcs-plq-none { display: none; padding: 20px 16px; text-align: center; font: 400 14px/1.4 Roboto, Arial, sans-serif; color: #606060; }
    html[dark] .ytcs-plq-none { color: #aaa; }
    .ytcs-plq-off { display: none !important; }`;

  const norm = (s) => String(s || "").toLowerCase().replace(/ё/g, "е").replace(/[^\p{L}\p{N}]+/gu, " ").trim();

  function sheet() {
    for (const s of document.querySelectorAll("ytd-popup-container yt-contextual-sheet-layout")) {
      if (!s.getClientRects().length) continue;
      const items = s.querySelectorAll("toggleable-list-item-view-model");
      const box = s.querySelector(".ytContextualSheetLayoutContentContainer") || items[0]?.closest("yt-list-view-model")?.parentElement;
      if (box && items.length >= MIN && items[0].querySelector("yt-collection-thumbnail-view-model")) return { s, box, items: [...items] };
    }
    return null;
  }

  function filter(sh, q, none) {
    const titleOf = (it) => norm(it.querySelector(".ytListItemViewModelTitle")?.textContent || it.textContent);
    const run = (t) => {
      const w = norm(t).split(" ").filter(Boolean);
      return new Set(sh.items.filter((it) => w.every((x) => titleOf(it).includes(x))));
    };
    let hit = run(q);
    if (q.trim() && !hit.size) hit = run(globalThis.__ytcsPage?.swapLayout(q) || q);
    for (const it of sh.items) it.classList.toggle("ytcs-plq-off", !hit.has(it));
    none.style.display = hit.size ? "none" : "block";
    sh.box.scrollTop = 0;
  }

  function mount(sh) {
    if (sh.s.querySelector(".ytcs-plq")) return true;
    if (!document.getElementById("ytcs-plq-css")) {
      const st = document.createElement("style");
      st.id = "ytcs-plq-css";
      st.textContent = CSS;
      (document.head || document.documentElement).append(st);
    }
    const row = document.createElement("label");
    row.className = "ytcs-plq";
    row.id = "ytcs-plq";
    const input = document.createElement("input");
    input.type = "text";
    input.placeholder = "Найти плейлист";
    input.setAttribute("aria-label", "Найти плейлист");
    input.autocomplete = "off";
    input.spellcheck = false;
    row.append(input);
    const none = document.createElement("div");
    none.className = "ytcs-plq-none";
    none.textContent = "Плейлистов с таким названием нет";
    // высота списка — как была: при поиске окно не прыгает
    const h = sh.box.clientHeight;
    if (h) sh.box.style.height = `${h}px`;
    sh.box.before(row);
    sh.box.append(none);
    // список мог дорисоваться, а окно — открыться для другого видео: строки берём заново
    const again = () => filter({ box: sh.box, items: [...sh.s.querySelectorAll("toggleable-list-item-view-model")] }, input.value, none);
    input.addEventListener("input", again);
    for (const t of ["keydown", "keypress", "keyup"]) input.addEventListener(t, (e) => e.key !== "Escape" && e.key !== "Tab" && e.stopPropagation());
    for (const t of ["click", "mousedown", "pointerdown", "tap"]) row.addEventListener(t, (e) => e.stopPropagation());
    // закрыли окно — в следующий раз чистый список и прежняя высота
    const seen = new IntersectionObserver(() => {
      if (sh.s.getClientRects().length && row.isConnected) return;
      seen.disconnect();
      for (const it of sh.s.querySelectorAll(".ytcs-plq-off")) it.classList.remove("ytcs-plq-off");
      sh.box.style.height = "";
      row.remove();
      none.remove();
    });
    seen.observe(row);
    window.dispatchEvent(new Event("resize")); // окно стало выше — YouTube поставит его заново
    input.focus({ preventScroll: true });
    return true;
  }

  // Окно появляется после щелчка (или Enter) — ждём его недолго, постоянно за страницей не следим
  let n = 0;
  function look() {
    const my = ++n;
    for (const ms of [120, 300, 600, 1000, 1600, 2500, 4000])
      setTimeout(() => {
        if (my !== n) return;
        const sh = sheet();
        if (sh && mount(sh)) n++;
      }, ms);
  }
  const OPENER = "button, a, yt-list-item-view-model, ytd-menu-service-item-renderer, tp-yt-paper-item, [role='menuitem']";
  document.addEventListener("click", (e) => e.target instanceof Element && !e.target.closest(".ytcs-plq, toggleable-list-item-view-model") && e.target.closest(OPENER) && look(), true);
})();
