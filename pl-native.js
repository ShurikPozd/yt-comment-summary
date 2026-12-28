"use strict";

// Родное окно YouTube «Выберите плейлист» (кнопка «Добавить в плейлист», «⋮ → Сохранить», «Сохранить» у Shorts):
//  - строка поиска между заголовком и списком. Понимает другую раскладку («ащщв» → «food»);
//  - «Уже добавлено»: плейлисты, где это видео уже лежит, — в самом верху, чтобы убрать не разыскивая;
//  - «Подходит»: до трёх плейлистов, куда это видео просится, — первыми, с причиной. Подбор тот же, что
//    в нашем окне (suggest-bg.js). Строки не переставляем — только меняем порядок показа стилем;
//  - ползунки справа от поиска — «Какие плейлисты предлагать» (наше окно, playlists.js).
// После выбора окно не закрывается — можно отметить несколько плейлистов подряд (pl-native-main.js).
// Ничего не нажимает и не сохраняет.
(() => {
  if (globalThis.__ytcsPlNative) return;
  globalThis.__ytcsPlNative = true;
  const MIN = 6; // короткий список и так весь на виду

  const CSS = `
    .ytcs-plq { display: block; box-sizing: border-box; padding: 4px 16px 8px; }
    .ytcs-plq { display: flex; align-items: center; gap: 8px; }
    .ytcs-plq button { all: unset; box-sizing: border-box; flex: none; display: grid; place-items: center; width: 40px; height: 40px; border-radius: 50%; cursor: pointer; color: #0f0f0f; }
    .ytcs-plq button svg { display: block; width: 22px; height: 22px; }
    .ytcs-plq button:hover { background: rgba(0, 0, 0, .08); }
    .ytcs-plq button:focus-visible { box-shadow: inset 0 0 0 2px #e8002d; }
    html[dark] .ytcs-plq button { color: #f1f1f1; }
    html[dark] .ytcs-plq button:hover { background: rgba(255, 255, 255, .15); }
    html[dark] .ytcs-plq button:focus-visible { box-shadow: inset 0 0 0 2px #ff3b5c; }
    .ytcs-plq input { all: unset; box-sizing: border-box; display: block; flex: 1; min-width: 0; height: 40px; padding: 0 14px 0 40px; border-radius: 20px;
      font: 400 15px/40px Roboto, Arial, sans-serif; color: #0f0f0f; cursor: text;
      background: rgba(0, 0, 0, .06) url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%23777' stroke-width='2' stroke-linecap='round'%3E%3Ccircle cx='11' cy='11' r='7'/%3E%3Cpath d='M20 20l-3.5-3.5'/%3E%3C/svg%3E") 13px 50% / 18px 18px no-repeat; }
    html[dark] .ytcs-plq input { color: #f1f1f1; background-color: rgba(255, 255, 255, .1); }
    .ytcs-plq input::placeholder { color: #777; }
    html[dark] .ytcs-plq input::placeholder { color: #aaa; }
    .ytcs-plq input:focus { box-shadow: inset 0 0 0 2px #e8002d; }
    html[dark] .ytcs-plq input:focus { box-shadow: inset 0 0 0 2px #ff3b5c; }
    .ytcs-plq-none { display: none; padding: 20px 16px; text-align: center; font: 400 14px/1.4 Roboto, Arial, sans-serif; color: #606060; }
    html[dark] .ytcs-plq-none { color: #aaa; }
    .ytcs-plq-off { display: none !important; }
    .ytcs-plq-fit [data-ytcs-in] { order: -9; }
    .ytcs-plq-fit [data-ytcs-fit] { order: -1; }
    .ytcs-plq-fit [data-ytcs-fit="0"] { order: -3; }
    .ytcs-plq-fit [data-ytcs-fit="1"] { order: -2; }
    .ytcs-plq-fit [data-ytcs-sec] { height: auto; }
    .ytcs-plq-fit [data-ytcs-sec]::before { content: attr(data-ytcs-sec); display: block; padding: 8px 16px 6px; cursor: default;
      font: 500 13px/18px Roboto, Arial, sans-serif; color: #606060; }
    html[dark] .ytcs-plq-fit [data-ytcs-sec]::before { color: #aaa; }
    .ytcs-plq-fit [data-ytcs-fit] .ytListItemViewModelSubtitle { font-size: 0; }
    .ytcs-plq-fit [data-ytcs-fit] .ytListItemViewModelSubtitle::before { content: var(--ytcs-why); font-size: var(--ytcs-fs, 12px); }`;

  const nameOf = (it) => (it.querySelector(".ytListItemViewModelTitle")?.textContent || "").replace(/\s+/g, " ").trim();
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
    sh.items[0]?.parentElement.classList.toggle("ytcs-plq-fit", !q.trim()); // ищут — подсказка не мешает
    let hit = run(q);
    if (q.trim() && !hit.size) hit = run(globalThis.__ytcsPage?.swapLayout(q) || q);
    // «наруто» → NARUTO
    if (q.trim() && !hit.size) hit = new Set(sh.items.filter((it) => globalThis.__ytcsPage?.soundsLike?.(norm(q).split(" ").filter(Boolean), titleOf(it))));
    for (const it of sh.items) it.classList.toggle("ytcs-plq-off", !hit.has(it));
    none.style.display = hit.size ? "none" : "block";
    sh.box.scrollTop = 0;
  }

  const alive = () => {
    try {
      return Boolean(chrome.runtime?.id);
    } catch {
      return false;
    }
  };

  function clearFit(s) {
    for (const it of s.querySelectorAll("[data-ytcs-fit], [data-ytcs-sec], [data-ytcs-in]")) {
      it.removeAttribute("data-ytcs-in");
      it.removeAttribute("data-ytcs-fit");
      it.removeAttribute("data-ytcs-sec");
      it.style.removeProperty("--ytcs-why");
      it.style.removeProperty("--ytcs-fs");
    }
  }

  /** Порядок и заголовки: «Уже добавлено», «Подходит» (top — [{ f, it }]), «Все плейлисты». */
  function arrange(s, row, top = []) {
    clearFit(s);
    const items = [...s.querySelectorAll("toggleable-list-item-view-model")];
    const inside = items.filter((it) => it.querySelector('[aria-pressed="true"]'));
    top = top.filter((x) => !inside.includes(x.it));
    if (!items.length || (!inside.length && !top.length)) return;
    for (const it of inside) it.setAttribute("data-ytcs-in", "");
    const sub = items[0].querySelector(".ytListItemViewModelSubtitle");
    const fs = sub ? getComputedStyle(sub).fontSize : ""; // подпись — того же размера, что у соседних строк
    top.forEach(({ f, it }, i) => {
      if (parseFloat(fs)) it.style.setProperty("--ytcs-fs", fs);
      it.setAttribute("data-ytcs-fit", i);
      it.style.setProperty("--ytcs-why", JSON.stringify(String(f.why || "")));
    });
    inside[0]?.setAttribute("data-ytcs-sec", "Уже добавлено");
    top[0]?.it.setAttribute("data-ytcs-sec", "Подходит");
    items.find((x) => !x.hasAttribute("data-ytcs-fit") && !x.hasAttribute("data-ytcs-in"))?.setAttribute("data-ytcs-sec", "Все плейлисты");
    if (!row.querySelector("input").value.trim()) items[0].parentElement.classList.add("ytcs-plq-fit");
  }

  // «Подходит»: своё видео страницы — название с неё, чужое (карточка в ленте) — у YouTube
  async function fit(sh, row) {
    const { s, box } = sh;
    arrange(s, row); // «Уже добавлено» — сразу, подсказки — когда подберутся
    if (!alive()) return;
    let picked = false; // уже выбирают — строки больше не двигаем
    const pick = (e) => e.target instanceof Element && e.target.closest("toggleable-list-item-view-model") && (picked = true);
    box.addEventListener("click", pick, true);
    // pl-native-main.js подпишет строки; в первый миг данных у них ещё нет — спрашиваем до полутора секунд
    const mark = () => {
      s.dispatchEvent(new CustomEvent("ytcs-plq:1", { bubbles: true }));
      return s.getAttribute("data-ytcs-video");
    };
    let id = mark();
    for (let k = 0; !id && k < 10; k++) {
      await new Promise((ok) => setTimeout(ok, 150));
      if (!row.isConnected) return;
      id = mark();
    }
    if (!id) return;
    // мышь уже над списком — строки из-под неё не убираем, подождём, пока уйдёт
    let busy = false;
    const over = (e) => (e.type !== "pointermove" || e.movementX || e.movementY) && (busy = true);
    const EVS = ["pointermove", "pointerdown", "wheel"];
    for (const t of EVS) box.addEventListener(t, over, { passive: true });
    let r = null;
    try {
      const v = await globalThis.__ytcsPage?.about(id);
      if (v?.title) r = await chrome.runtime.sendMessage({ type: "pl:suggest", videos: [v] });
    } catch {}
    const show = () => {
      for (const t of EVS) box.removeEventListener(t, over);
      if (picked || !row.isConnected || mark() !== id) return; // уже выбирают, окно закрыли или в нём другое видео
      const items = [...s.querySelectorAll("toggleable-list-item-view-model")];
      // у Shorts номеров нет — по названию, если оно в списке одно (два одинаковых — не угадываем)
      const rowOf = (f) => {
        const byId = items.find((x) => x.getAttribute("data-ytcs-pl") === f.id);
        if (byId) return byId;
        const name = String(f.title || "").replace(/\s+/g, " ").trim();
        const same = items.filter((x) => !x.hasAttribute("data-ytcs-pl") && nameOf(x) === name);
        return name && same.length === 1 ? same[0] : null;
      };
      arrange(s, row, (r?.items || []).map((f) => ({ f, it: rowOf(f) })).filter((x) => x.it));
    };
    if (busy && box.matches(":hover")) box.addEventListener("pointerleave", show, { once: true });
    else show();
    // YouTube мог показать окно из памяти, а свежие отметки получить чуть позже
    const late = new MutationObserver(() => box.matches(":hover") || show());
    late.observe(box, { subtree: true, attributes: true, attributeFilter: ["aria-pressed"] });
    setTimeout(() => {
      late.disconnect();
      box.removeEventListener("click", pick, true);
    }, 5000);
  }

  function mount(sh) {
    if (sh.s.querySelector(".ytcs-plq")) return true;
    if (!document.getElementById("ytcs-plq-css")) {
      const st = document.createElement("style");
      st.id = "ytcs-plq-css";
      st.textContent = CSS;
      (document.head || document.documentElement).append(st);
    }
    const row = document.createElement("div");
    row.className = "ytcs-plq";
    row.id = "ytcs-plq";
    const input = document.createElement("input");
    input.type = "text";
    input.placeholder = "Найти плейлист";
    input.setAttribute("aria-label", "Найти плейлист");
    input.autocomplete = "off";
    input.spellcheck = false;
    const tune = document.createElement("button");
    tune.type = "button";
    tune.title = "Какие плейлисты предлагать";
    tune.setAttribute("aria-label", tune.title);
    // значок собираем узлами: innerHTML на странице YouTube запрещён (Trusted Types)
    const NS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(NS, "svg");
    for (const [k, v] of Object.entries({ viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": "1.8", "stroke-linecap": "round", "aria-hidden": "true" })) svg.setAttribute(k, v);
    const path = document.createElementNS(NS, "path");
    path.setAttribute("d", "M4 7h8M18 7h2M4 17h2M12 17h8M15 4.5v5M9 14.5v5");
    svg.append(path);
    tune.append(svg);
    tune.addEventListener("click", async () => {
      const id = sh.s.getAttribute("data-ytcs-video");
      if (!id || !(await globalThis.__ytcsLazy?.load("playlists"))) return;
      // «Готово»: окно YouTube ещё на экране — возвращаемся в него с новым подбором, иначе — в наше
      const goBack = () => {
        if (!row.isConnected || !row.getClientRects().length) return false;
        clearFit(sh.s);
        void fit(sh, row);
        return true;
      };
      void globalThis.__ytcsPlaylists.open({ videoId: id, tune: true, goBack });
    });
    row.append(input, tune);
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
      clearFit(sh.s);
      sh.box.style.height = "";
      row.remove();
      none.remove();
    });
    seen.observe(row);
    window.dispatchEvent(new Event("resize")); // окно стало выше — YouTube поставит его заново
    input.focus({ preventScroll: true });
    clearFit(sh.s);
    void fit(sh, row);
    return true;
  }

  // Окно появляется после щелчка (или Enter) — ждём его недолго, постоянно за страницей не следим
  let n = 0;
  function look() {
    const my = ++n;
    for (const ms of [120, 300, 600, 1000, 1600, 2500, 4000, 6000, 9000, 13000])
      setTimeout(() => {
        if (my !== n) return;
        const sh = sheet();
        if (sh && mount(sh)) n++;
      }, ms);
  }
  const OPENER = "button, a, yt-list-item-view-model, ytd-menu-service-item-renderer, tp-yt-paper-item, [role='menuitem']";
  document.addEventListener("click", (e) => e.target instanceof Element && !e.target.closest(".ytcs-plq, toggleable-list-item-view-model") && e.target.closest(OPENER) && look(), true);
})();
