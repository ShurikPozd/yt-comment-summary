// Shorts: «Сохранить» открывает наше окно плейлистов, а подписи при открытых комментариях
// не закрывают ролик (settings.xShortsClear, включено). Сверху на ролике — кнопка «Во весь экран».
//
// В колонку кнопок YouTube ничего не вставляем: при листании он переставляет одну и ту же колонку,
// и чужой элемент в ней ломал перерисовку — пропадали все кнопки и название. Поэтому кнопка
// родная, а щелчок по ней перехватываем раньше YouTube.
(() => {
  if (globalThis.__ytcsShorts) return;
  globalThis.__ytcsShorts = true;
  const inShorts = () => location.pathname.startsWith("/shorts/");

  // ---------- «Сохранить» ----------
  // Родная с первого нажатия молча кладёт ролик в «Saved Shorts». Уже сохранён ею (нажата) —
  // не трогаем: она открывает список и ничего сама не добавляет. Не вошли — там ссылка на вход.
  const SAVE = "ytd-shorts reel-action-bar-view-model > toggle-button-view-model";
  window.addEventListener(
    "click",
    (e) => {
      if (!inShorts() || !e.isTrusted) return;
      const btn = e.target.closest?.(SAVE)?.querySelector("button");
      const lazy = globalThis.__ytcsLazy;
      if (!btn || btn.getAttribute("aria-pressed") === "true" || !lazy?.alive()) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      lazy.load("playlists").then((ok) => {
        if (ok) void globalThis.__ytcsPlaylists.open();
        else globalThis.__ytcsPageToast?.("Не получилось открыть плейлисты — обновите страницу (F5)", "err");
      });
    },
    true
  );

  // ---------- подписи при открытых комментариях ----------
  // Канал, название и звук YouTube кладёт прямо на ролик. Ставим их слева от него, как при закрытых
  // комментариях; места мало — подписи видны, только пока мышь на ролике. Сам ролик придвигаем
  // к комментариям так, чтобы колонка кнопок стояла ровно посередине между ними.
  const GAP = 24; // от подписей до ролика и до края
  const WANT = 360; // удобная ширина подписей
  const MID = 46; // от края ролика до середины колонки кнопок
  const MIN = 190; // уже — кнопка «Подписаться» и название не помещаются
  const root = document.documentElement;
  let host = null; // ytd-shorts
  let opened = false; // комментарии открыты
  const HOST = "ytd-shorts[is-watch-while-mode]";
  const META = ".ytReelPlayerOverlayViewModelMetadataContainer";
  let on = true;

  const css = document.createElement("style");
  css.id = "ytcs-shorts";
  css.textContent = `
    /* сдвинутое не должно удлинять ленту вправо: YouTube прокручивал её вбок */
    html:is([data-ytcs-smeta], [data-ytcs-smove]) ytd-shorts #shorts-inner-container { overflow-x: clip; }
    ytd-shorts #shorts-inner-container > * { left: var(--ytcs-sx, 0px); }
    /* так же, как YouTube двигает ролик и панель (right .3s linear): браузер ведёт оба сдвига в ногу */
    html[data-ytcs-smove] ytd-shorts #shorts-inner-container > * { transition: left .3s linear; }
    /* панель комментариев едет — подписей не видно, проявятся уже на своём месте */
    html[data-ytcs-smove] ytd-shorts ${META} { opacity: 0 !important; transition: none !important; }
    /* и места они не занимают — иначе сжимают подписи под кнопками */
    html[data-ytcs-smove] ${HOST} ${META} { position: absolute !important; right: 100%; bottom: 0; }
    html:is([data-ytcs-smeta], [data-ytcs-smove]) ${HOST} #experiment-overlay { overflow: visible !important; }
    html[data-ytcs-smeta="side"] ${HOST} ${META} { position: absolute !important; right: 100%; bottom: 0; width: var(--ytcs-sw) !important; max-width: none !important;
      margin: 0 ${GAP}px 0 0 !important; padding: 0 0 12px !important; box-sizing: border-box; background: none !important; }
    html:is([data-ytcs-smeta="side"], [data-ytcs-smove]) ${HOST} ${META} + * { margin-left: auto; } /* колонка кнопок остаётся справа от ролика */
    html[data-ytcs-smeta] ${HOST} ${META} + * { flex: none !important; translate: var(--ytcs-bx, 0px) 0; } /* flex: иначе «Поделиться» обрезается */
    /* на странице, а не на видео: цвет текста — как у страницы */
    html[data-ytcs-smeta="side"]:not([dark]) ${HOST} ${META} :is(span, a, h2, yt-formatted-string):not(button *, a[class*="ButtonShape"] *, a[class*="ButtonShape"]) { color: var(--yt-spec-text-primary, #0f0f0f) !important; text-shadow: none !important; }
    html[data-ytcs-smeta="hover"] ${HOST} ${META} { opacity: 0; transition: opacity .15s ease; }
    html[data-ytcs-smeta="hover"] ${HOST} ytd-reel-video-renderer:hover ${META},
    html[data-ytcs-smeta="hover"] ${HOST} ytd-reel-video-renderer-cow:hover ${META},
    html[data-ytcs-smeta="hover"] ${HOST} ${META}:focus-within { opacity: 1; }`;

  const visible = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.top < innerHeight - 40 && r.bottom > 80 ? r : null;
  };
  /** Где всё стоит без нашего сдвига: края ролика, середина колонки кнопок (от ролика), панель, границы ленты */
  function measure(el) {
    const player = [...el.querySelectorAll("#shorts-player")].find(visible);
    const side = el.querySelector("#anchored-panel") || el;
    const panel = visible(side);
    if (!player || !panel) return null;
    const video = player.getBoundingClientRect();
    const bar = [...el.querySelectorAll("reel-action-bar-view-model")].map(visible).find(Boolean);
    const box = el.getBoundingClientRect();
    const row = player.closest("#shorts-inner-container > *");
    const was = (row && parseFloat(getComputedStyle(row).left)) || 0; // насколько ролик сейчас сдвинут нами
    // пока новый ролик не заиграл, YouTube держит колонку спрятанной и поверх него — такой замер не годится (null)
    const mid = bar && bar.left >= video.right - 1 ? bar.left + bar.width / 2 - video.right - (parseFloat(root.style.getPropertyValue("--ytcs-bx")) || 0) : null;
    return { player, side, left: video.left - was, right: video.right - was, mid, panel: panel.left, from: box.left };
  }
  /** Как поставить подписи при таком расположении; null — комментарии лежат поверх ролика */
  function plan(g) {
    // в узком окне комментарии — отдельным окном поверх всего: ролик всё равно закрыт
    if (!g || g.panel < g.right - 1) return null;
    const left = g.left - g.from;
    const shift = Math.max(0, Math.round(g.panel - g.right - 2 * MID));
    const room = Math.floor(Math.min(WANT, left + shift - 2 * GAP));
    return { shift, room, mode: room >= MIN ? "side" : "hover" };
  }
  function place() {
    const el = inShorts() && on ? document.querySelector(HOST) : null;
    const g = el && measure(el);
    const p = plan(g);
    root.style.setProperty("--ytcs-sx", (p?.shift || 0) + "px");
    if (!p) return void (root.style.removeProperty("--ytcs-bx"), delete root.dataset.ytcsSmeta);
    // колонка — точно посередине: в разных раскладках YouTube ставит её на пару пикселей по-разному
    if (g.mid !== null) root.style.setProperty("--ytcs-bx", ((g.panel - g.right - p.shift) / 2 - g.mid).toFixed(1) + "px");
    root.style.setProperty("--ytcs-sw", p.room + "px");
    if (root.dataset.ytcsSmeta !== p.mode) root.dataset.ytcsSmeta = p.mode;
  }

  // ---------- комментарии выезжают и уезжают ----------
  // Панель и ролик YouTube двигает переходом треть секунды. Куда они приедут, видно из самого перехода —
  // туда же и за то же время едет наш сдвиг, а подписи проявляются уже на месте.
  let finish = null; // не null — едем
  let limit = 0;
  const move = (x) => x.getAnimations().find((a) => a.transitionProperty === "right");
  /** Сколько элементу ещё ехать влево */
  const toGo = (x) => {
    const to = parseFloat(move(x)?.effect.getKeyframes().at(-1).right);
    return Number.isFinite(to) ? to - parseFloat(getComputedStyle(x).right) : 0;
  };
  function glide(el, open) {
    clearTimeout(limit);
    root.dataset.ytcsSmove = "";
    delete root.dataset.ytcsSmeta;
    root.style.removeProperty("--ytcs-bx");
    const g = measure(el);
    let dv = 0;
    for (let x = g?.player; x && x !== el; x = x.parentElement) dv += toGo(x);
    const dp = g ? toGo(g.side) : 0;
    const p = open && g ? plan({ ...g, left: g.left - dv, right: g.right - dv, panel: g.panel - dp }) : null;
    root.style.setProperty("--ytcs-sx", (p?.shift || 0) + "px");
    const end = () => {
      if (finish !== end) return; // передумали — едет уже обратно
      finish = null;
      clearTimeout(limit);
      place(); // пока подписи ещё скрыты — иначе мелькнут на старом месте
      delete root.dataset.ytcsSmove;
      soon(); // раскладку колонки YouTube меняет чуть позже — проверим ещё раз
      if (!dp || root.dataset.ytcsSmeta === "hover") return;
      for (const m of el.querySelectorAll(META)) if (visible(m)) m.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 180, easing: "ease-out" });
    };
    finish = end;
    if (!dp) return end(); // узкое окно: комментарии появляются сразу и поверх ролика
    move(g.side).finished.then(end, () => {});
    limit = setTimeout(end, 1000);
  }

  let timer = 0;
  function soon() {
    if (finish || (!inShorts() && !root.dataset.ytcsSmeta)) return;
    place();
    clearTimeout(timer);
    timer = setTimeout(() => finish || place(), 350); // окно меняет размер — ролик ещё едет на место
  }
  const seen = new MutationObserver(() => {
    const now = host.hasAttribute("is-watch-while-mode");
    if (now === opened) return void (soon(), inShorts() && watch());
    opened = now;
    if (on && inShorts()) glide(host, now);
    else soon();
  });
  const size = new ResizeObserver(soon);
  function attach() {
    const el = inShorts() ? document.querySelector("ytd-shorts") : null;
    if (el && el !== host) {
      host = el;
      opened = el.hasAttribute("is-watch-while-mode");
      seen.disconnect();
      size.disconnect();
      seen.observe(el, { attributes: true, attributeFilter: ["is-watch-while-mode", "style"] });
      size.observe(el);
      if (!css.isConnected) root.append(css);
    }
    soon();
  }
  document.addEventListener("yt-navigate-finish", attach);
  document.addEventListener("yt-page-data-updated", attach);
  attach();

  // ---------- «Во весь экран» ----------
  // Родной полный экран Shorts спрятан в меню «⋮» и на клавише F. Кнопка — рядом с «⋮», в полосе
  // верхних кнопок ролика (сама колонка справа — чужая, туда нельзя); нажимает ту же F.
  const FS = "ytcs-sfs";
  const full = document.createElement("button");
  full.type = "button";
  full.className = FS;
  full.title = "Во весь экран (F)";
  full.setAttribute("aria-label", "Во весь экран");
  const pic = (cls, d) => {
    const NS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(NS, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("class", cls);
    const path = document.createElementNS(NS, "path");
    path.setAttribute("d", d);
    svg.append(path);
    return svg;
  };
  full.append(pic("in", "M14 4h6v6M20 4l-6.5 6.5M10 20H4v-6M4 20l6.5-6.5"), pic("out", "M19.5 10.5h-6v-6M13.5 10.5L20 4M4.5 13.5h6v6M10.5 13.5L4 20"));
  for (const t of ["pointerdown", "mousedown", "pointerup", "mouseup", "dblclick"]) full.addEventListener(t, (e) => e.stopPropagation());
  full.addEventListener("click", (e) => {
    e.stopPropagation(); // до ролика щелчок не доходит — иначе он встал бы на паузу
    full.blur(); // пробел после этого — снова пауза, а не наша кнопка
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "f", code: "KeyF", keyCode: 70, which: 70, bubbles: true, cancelable: true }));
  });
  const fullCss = document.createElement("style");
  fullCss.textContent = `
    .${FS} { all: unset; box-sizing: border-box; position: absolute; top: 16px; right: var(--r, 72px); width: 48px; height: 48px; border-radius: 50%;
      display: grid; place-items: center; cursor: pointer; pointer-events: auto; color: #fff; background: rgba(0, 0, 0, .3); transition: background-color .14s ease; }
    .${FS}:hover { background: rgba(0, 0, 0, .55); }
    .${FS}:focus-visible { outline: 2px solid #fff; outline-offset: -2px; }
    .${FS} svg { width: 24px; height: 24px; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
    ytd-shorts:not([is-fullscreen]) .${FS} .out, ytd-shorts[is-fullscreen] .${FS} .in { display: none; }`;
  function button() {
    const right = inShorts() && [...document.querySelectorAll("ytd-shorts ytd-shorts-player-controls #right-controls")].find((x) => visible(x));
    const box = right && right.closest(".player-controls");
    if (!box) return;
    const b = box.getBoundingClientRect();
    if (b.width < 320) return void full.remove(); // узкий ролик: место нужно ползунку громкости
    if (!fullCss.isConnected) root.append(fullCss);
    full.style.setProperty("--r", Math.round(b.right - right.getBoundingClientRect().left + 8) + "px");
    if (full.parentElement !== box) box.append(full);
  }
  // верхние кнопки YouTube рисует не сразу и в каждом ролике заново: пока он грузится, ждём их —
  // наша появляется вместе с «⋮». Мышь на ролике — они точно есть
  let hunt = 0;
  function chase() {
    if (!inShorts()) return;
    clearInterval(hunt);
    const till = performance.now() + 3000;
    hunt = setInterval(() => {
      button();
      if (performance.now() > till || !inShorts()) clearInterval(hunt);
    }, 60);
  }
  document.addEventListener("pointerover", (e) => inShorts() && e.target.closest?.("ytd-shorts") && !visible(full) && button(), { capture: true, passive: true });
  document.addEventListener("loadstart", chase, true);
  document.addEventListener("playing", () => inShorts() && (button(), chase(), watch(), setTimeout(soon, 400), setTimeout(() => watch(), 400)), true);
  document.addEventListener("fullscreenchange", () => setTimeout(button, 300));
  button();

  // ---------- кнопки сразу, а не когда видео догрузится ----------
  // При листании YouTube прячет кнопки и подписи, пока новый ролик не заиграл, — при медленной сети это
  // секунды, хотя сами они готовы через 0,2 с. Показываем, как только в них данные нового ролика:
  // сменились и адрес, и содержимое. До этого там ещё прошлый ролик — лайк ушёл бы ему.
  const OVER = "yt-reel-player-overlay-view-model";
  const HIDE = "ytReelPlayerOverlayViewModelHostHide";
  const EARLY = "ytcs-early";
  const BAR = "ytReelPlayerOverlayViewModelHostExtractActionBar";
  // look — как YouTube показывал кнопки в прошлый раз: "on" — на ролике, "bar" — справа от него,
  // "side" — справа, а название — слева на странице. Пока не показывал ни разу — не торопимся и мы.
  const early = { el: null, look: "", wide: "", base: null, sig: "", since: 0, timer: 0 };
  const earlyCss = document.createElement("style");
  earlyCss.textContent = `
    ytd-shorts ${OVER}.${EARLY} { visibility: visible !important; }
    /* колонка — справа от ролика (блок при этом шириной с ролик) */
    ytd-shorts #experiment-overlay:has(.${EARLY}-out) { overflow: visible !important; }
    ytd-shorts .${EARLY}-out > ${META} + * { position: absolute !important; top: 0; bottom: 0; left: 100%; width: max-content; min-width: 76px; }
    /* название слева от ролика: для него YouTube раздвигает всю ленту — это оставляем ему */
    ytd-shorts .${EARLY}-side > ${META} + * { transform: translateX(12px) !important; }
    ytd-shorts .${EARLY}-side > ${META} { opacity: 0 !important; }`;
  const beside = () => Boolean(host?.hasAttribute("is-watch-while-mode")); // комментарии открыты — кнопки всегда справа
  const win = () => innerWidth + "x" + innerHeight;
  const put = (show) => {
    const el = early.el;
    const look = beside() ? (early.look === "on" ? "on" : "bar") : early.wide === win() ? "side" : early.look;
    el.classList.toggle(BAR, show && look !== "on");
    el.classList.toggle(EARLY, show);
    el.classList.toggle(EARLY + "-out", show && look !== "on");
    el.classList.toggle(EARLY + "-side", show && look === "side");
  };
  const row = () => early.el.closest("#shorts-inner-container > *");
  function peek() {
    const el = early.el;
    if (!inShorts()) {
      // ушли из Shorts, пока ролик грузился
      clearInterval(early.timer);
      early.timer = 0;
      return void (el.classList.contains(EARLY) && put(false));
    }
    if (!el.isConnected) return void watch(early.base); // YouTube поставил вместо этого блока новый
    if (!el.classList.contains(HIDE)) {
      // YouTube показал сам — вид теперь его
      clearInterval(early.timer);
      early.timer = 0;
      if (el.classList.contains(EARLY)) el.classList.remove(EARLY, EARLY + "-out", EARLY + "-side");
      return;
    }
    const at = row();
    const sig = el.textContent;
    if (at !== early.base.row) {
      if (el.classList.contains(EARLY)) put(false); // листнули дальше, не дождавшись
      early.base = { row: at, path: location.pathname, sig };
    }
    if (sig !== early.sig) {
      early.sig = sig;
      early.since = performance.now();
    }
    if (el.classList.contains(EARLY) || location.pathname === early.base.path || sig === early.base.sig || performance.now() - early.since < 90) return;
    put(true);
    soon();
  }
  function look(from) {
    const el = early.el;
    if (!el.classList.contains(HIDE)) {
      if (el.classList.contains(EARLY)) return void peek();
      const side = el.classList.contains("ytReelPlayerOverlayViewModelHostExtractOverlay");
      early.look = side ? "side" : el.classList.contains(BAR) ? "bar" : "on";
      if (side) early.wide = win();
      return void (early.timer && peek());
    }
    if (early.timer || !(early.look || beside())) return;
    // from — что было в прежнем блоке: новый мог появиться уже с новым роликом
    early.base = { row: row(), path: from?.path ?? location.pathname, sig: from?.sig ?? el.textContent };
    early.sig = "";
    early.timer = setInterval(peek, 40);
  }
  const hides = new MutationObserver(() => look());
  function watch(from) {
    const el = [...document.querySelectorAll("ytd-shorts " + OVER)].find((x) => visible(x));
    if (!el || el === early.el) return;
    clearInterval(early.timer);
    early.timer = 0;
    early.el = el;
    hides.disconnect();
    hides.observe(el, { attributes: true, attributeFilter: ["class"] });
    if (!earlyCss.isConnected) root.append(earlyCss);
    look(from);
  }

  // ---------- слой кнопок после листания ----------
  // На время листания YouTube делает слой прозрачным и возвращает его, только когда лента совсем
  // замрёт: ролик уже играет, а кнопок нет секунду-две (инерция тачпада — дольше, иногда и насовсем).
  // Ролик встал на место, и кнопки в нём уже его — показываем сразу. Поехал дальше — снова как у YouTube.
  const calm = { timer: 0, y: null, at: 0, till: 0 };
  const calmCss = document.createElement("style");
  calmCss.textContent = `html[data-ytcs-scalm] ytd-shorts #experiment-overlay { opacity: 1 !important; }`;
  const restless = () => {
    clearInterval(calm.timer);
    calm.timer = 0;
    calm.y = null;
    delete root.dataset.ytcsScalm;
  };
  function settle() {
    const layer = inShorts() && [...document.querySelectorAll("ytd-shorts #experiment-overlay")].find((x) => visible(x));
    if (!layer) return void (inShorts() ? delete root.dataset.ytcsScalm : restless());
    const now = performance.now();
    if (layer.style.opacity !== "0") return void (now > calm.till && restless()); // YouTube вернул сам
    const y = layer.getBoundingClientRect().top;
    if (calm.y === null || Math.abs(y - calm.y) > 1) {
      calm.y = y;
      calm.at = now;
      delete root.dataset.ytcsScalm;
      return;
    }
    const over = layer.querySelector(OVER);
    const ready = over && (!over.classList.contains(HIDE) || over.classList.contains(EARLY));
    if (now - calm.at < 120 || Math.abs(y) > innerHeight / 5 || !ready) return;
    if (!calmCss.isConnected) root.append(calmCss);
    root.dataset.ytcsScalm = "";
  }
  document.addEventListener(
    "scroll",
    (e) => {
      if (e.target?.id !== "shorts-container" || !inShorts()) return;
      calm.till = performance.now() + 1500;
      if (root.dataset.ytcsScalm !== undefined) settle();
      calm.timer ||= setInterval(settle, 50);
    },
    { capture: true, passive: true }
  );

  // ---------- клавиши: Esc, Enter, пробел ----------
  // Esc закрывает комментарии, Enter открывает. Пробел YouTube в Shorts принимает, но на паузу не ставит
  // (K при этом работает) — если за ним ничего не произошло, нажимаем K. Починят у себя — вмешиваться не будем.
  const PANEL = "ytd-shorts #anchored-panel ytd-engagement-panel-section-list-renderer[visibility='ENGAGEMENT_PANEL_VISIBILITY_EXPANDED']";
  const field = (el) => Boolean(el?.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el?.tagName || ""));
  const panelOpen = () => [...document.querySelectorAll(PANEL)].find((x) => x.getClientRects().length);
  // открыто меню или окно — своё или YouTube: клавиши его
  const busy = () =>
    Boolean(globalThis.__ytcsOverlayOpen?.()) ||
    [...document.querySelectorAll("tp-yt-iron-dropdown, tp-yt-paper-dialog, yt-sheet-view-model")].some((x) => x.getClientRects().length && getComputedStyle(x).visibility !== "hidden");
  /** Закрыть комментарии; пишете комментарий — сперва выйти из поля. true — было что закрывать. */
  function closePanel() {
    const panel = inShorts() && !busy() && panelOpen();
    if (!panel) return false;
    const at = document.activeElement;
    if (field(at) && !panel.contains(at)) return false; // поиск YouTube
    if (field(at)) at.blur();
    else panel.querySelector("#visibility-button button")?.click();
    return true;
  }
  globalThis.__ytcsShortsEsc = closePanel; // во весь экран Esc ведёт escape.js
  function openComments() {
    const bar = [...document.querySelectorAll("ytd-shorts reel-action-bar-view-model")].find((x) => visible(x));
    const all = [...(bar?.querySelectorAll(":scope > button-view-model button") || [])];
    const btn = all.find((b) => /comment|коммент/i.test(b.ariaLabel || "")) || all[0];
    btn?.click();
    return Boolean(btn);
  }
  let byTab = false; // фокус переводили клавишей Tab — тогда Enter и пробел нажимают то, что в фокусе
  window.addEventListener("pointerdown", () => (byTab = false), { capture: true, passive: true });
  let space = null; // пробел нажат: ролик, стоял ли он и когда нажали
  // Удерживаете пробел — 2×, как на странице видео. В Shorts YouTube ускоряет только при удержании мыши, поэтому
  // говорим плееру, что держат её: и ускорение, и значок «2x» — его собственные, включаются через полсекунды.
  const HOLD = 500;
  const hand = { x: 0, y: 0 }; // где мышь: сдвиг дальше 10 точек плеер считает перетаскиванием
  window.addEventListener("pointermove", (e) => inShorts() && ((hand.x = e.clientX), (hand.y = e.clientY)), { capture: true, passive: true });
  const mouse = (el, type) => el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, composed: true, button: 0, buttons: type === "mousedown" ? 1 : 0, clientX: hand.x, clientY: hand.y }));
  /** Пробел отпущен (или окно ушло): вернуть обычную скорость. Возвращает, что было нажато. */
  function release() {
    const s = space;
    space = null;
    if (s) mouse(s.v.isConnected ? s.v : document, "mouseup");
    return s;
  }
  window.addEventListener("blur", release);
  const nowVideo = () => [...document.querySelectorAll("ytd-shorts video")].find((v) => visible(v));
  window.addEventListener(
    "keydown",
    (e) => {
      if (e.key === "Tab") byTab = true;
      if (!e.isTrusted || !inShorts() || e.isComposing || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
      const at = e.composedPath()[0];
      const eat = () => {
        e.preventDefault();
        e.stopImmediatePropagation();
      };
      if (e.key === "Escape") return void (!e.repeat && !document.fullscreenElement && closePanel() && eat());
      const own = at?.closest?.("a, button, [role='button']");
      if ((e.key !== "Enter" && e.code !== "Space") || e.repeat || field(at) || (own && byTab) || busy()) return;
      if (e.key === "Enter") return void (!panelOpen() && openComments() && eat());
      const v = nowVideo();
      release();
      if (!v || !v.played.length) return;
      space = { v, paused: v.paused, at: performance.now() };
      if (own) eat(); // щёлкнули «Нравится», потом пробел — это пауза, а не ещё раз «Нравится»
      mouse(v, "mousedown");
    },
    true
  );
  window.addEventListener(
    "keyup",
    (e) => {
      if (e.code !== "Space" || !space) return;
      const { v, paused, at } = release();
      if (e.composedPath()[0]?.closest?.("a, button, [role='button']")) e.preventDefault();
      if (performance.now() - at >= HOLD) return; // держали ради 2×
      setTimeout(() => {
        if (!inShorts() || !visible(v) || v.paused !== paused) return; // YouTube справился сам
        document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "k", code: "KeyK", keyCode: 75, which: 75, bubbles: true, cancelable: true }));
      }, 40);
    },
    true
  );

  const read = (s) => {
    on = s?.xShortsClear !== false;
    if (!on) finish?.();
    soon();
  };
  chrome.storage.local.get("settings").then((o) => read(o.settings)).catch(() => {});
  chrome.storage.onChanged.addListener((ch, area) => area === "local" && ch.settings && read(ch.settings.newValue));
})();
