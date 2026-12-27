// Мини-плеер: пока видео играет, а вы листаете вниз к комментариям, — видео в углу.
// Это тот же плеер YouTube, только закреплённый стилями: ничего не перезапускается.
// Щелчок — пауза, «Вверх» — обратно к видео, крестик — убрать до следующего видео.
// Потянуть за картинку — перенести в любой угол, за край или уголок — изменить размер;
// место и размер запоминаются на этом компьютере (storage.local.miniPlace { c, w }).
// Настройка xMiniPlayer (по умолчанию включено); только страница /watch.
(() => {
  if (window.top !== window || globalThis.__ytcsMini) return;
  globalThis.__ytcsMini = true;

  const alive = () => {
    try {
      return Boolean(chrome.runtime?.id);
    } catch (e) {
      return false;
    }
  };
  const CLS = "ytcs-mini";
  const root = document.documentElement;
  // всё, кроме самого видео, рекламы (у неё своя кнопка «Пропустить») и наших кнопок, прячем;
  // visibility мало: метки вставок на полосе видны и внутри спрятанного — поэтому ещё и opacity
  const KEEP = ".html5-video-container, #ytcs-mini-ui, .video-ads, .ytp-ad-module, .ytp-spinner, #ytcs-lookup";
  const CSS = `
    html.${CLS} #movie_player { position: fixed !important; left: auto !important; top: auto !important; right: 24px !important; bottom: 24px !important;
      cursor: grab; width: var(--ytcs-mini-w) !important; height: round(var(--ytcs-mini-w) * 9 / 16, 2px) !important; z-index: 2010; border-radius: 16px; overflow: hidden;
      background: #000; box-shadow: 0 18px 50px rgba(0, 0, 0, .5), 0 4px 14px rgba(0, 0, 0, .3), 0 0 0 .5px rgba(255, 255, 255, .2); transition: box-shadow .25s ease; 
      /* целые чётные px: на дробных подписи кнопок встают мимо середины */
      --ytcs-mini-w: round(clamp(260px, var(--ytcs-mini-user, clamp(320px, 26vw, 480px)), min(100vw - 48px, 70vw, (100vh - 120px) * 16 / 9)), 2px); }
    /* углы: t/b — верх (под шапкой YouTube) и низ, l/r — лево и право */
    html.${CLS}[data-ytcs-mini^="t"] #movie_player { top: 72px !important; bottom: auto !important; }
    html.${CLS}[data-ytcs-mini$="l"] #movie_player { left: 24px !important; right: auto !important; }
    html.ytcs-mini-drag #movie_player { box-shadow: 0 32px 80px rgba(0, 0, 0, .6), 0 8px 24px rgba(0, 0, 0, .35), 0 0 0 .5px rgba(255, 255, 255, .28) !important; }
    html.ytcs-mini-drag, html.ytcs-mini-drag * { cursor: grabbing !important; user-select: none !important; }
    html.ytcs-mini-size, html.ytcs-mini-size * { user-select: none !important; }
    /* view-transition-name у обёртки плеера держит его ниже рекомендаций справа */
    html.${CLS} :is(#player-container, #player-full-bleed-container, #full-bleed-container) { view-transition-name: none !important; }
    html.${CLS} #movie_player > :not(${KEEP}) { visibility: hidden !important; opacity: 0 !important; pointer-events: none !important; }
    html.${CLS} #movie_player:hover { --ytcs-mini-top: 1; }
    html.${CLS} #movie_player .html5-video-container { position: absolute; inset: 0; width: 100%; height: 100%; }
    html.${CLS} #movie_player video { width: 100% !important; height: 100% !important; left: 0 !important; top: 0 !important; object-fit: contain; }`;
  const UI = `
    <style>
      :host { all: initial; position: absolute; inset: 0; z-index: 70; pointer-events: none; font: 600 14px/1 Roboto, Arial, sans-serif; }
      .top { position: absolute; top: 0; left: 0; right: 0; display: flex; justify-content: flex-end; gap: 8px; padding: 12px 12px 28px; box-sizing: border-box;
        background: linear-gradient(rgba(0, 0, 0, .45), transparent); transition: opacity .22s ease; }
      .top { opacity: var(--ytcs-mini-top, 0); }
      .top:focus-within, :host([paused]) .top { opacity: 1; }
      button { display: inline-flex; align-items: center; justify-content: center; gap: 6px; height: 34px; min-width: 34px; padding: 0 14px 0 10px; box-sizing: border-box; border: 0;
        border-radius: 17px; background: rgba(44, 44, 48, .58); -webkit-backdrop-filter: blur(20px) saturate(1.8) brightness(.8); backdrop-filter: blur(20px) saturate(1.8) brightness(.8);
        box-shadow: inset 0 0 0 .5px rgba(255, 255, 255, .22); color: #fff; font: inherit; cursor: pointer; pointer-events: auto;
        transition: background-color .15s ease, transform .15s ease; }
      button:hover { background: rgba(92, 92, 98, .72); }
      button:active { transform: scale(.94); }
      button:focus-visible { outline: 2px solid #ff3b5c; outline-offset: 2px; }
      button.x { padding: 0; }
      button span { padding-top: 2px; } /* заглавные Roboto сидят выше середины строки — по замеру */
      svg { width: 18px; height: 18px; display: block; }
      /* размер: тянут за края и уголок, обращённые к середине экрана */
      .rs { position: absolute; pointer-events: auto; touch-action: none; }
      .rs.x-edge { top: 0; bottom: 0; left: 0; width: 8px; cursor: ew-resize; }
      .rs.y-edge { left: 0; right: 0; top: 0; height: 8px; cursor: ns-resize; }
      .rs.both { left: 0; top: 0; width: 30px; height: 30px; cursor: nwse-resize; opacity: calc(var(--ytcs-mini-top, 0) * .85); transition: opacity .22s ease; }
      .rs.both:hover { opacity: 1; }
      .rs.both svg { width: 30px; height: 30px; filter: drop-shadow(0 0 2px rgba(0, 0, 0, .7)); }
      :host([c$="l"]) .rs.x-edge { left: auto; right: 0; }
      :host([c^="t"]) .rs.y-edge { top: auto; bottom: 0; }
      :host([c="bl"]) .rs.both { left: auto; right: 0; cursor: nesw-resize; transform: scaleX(-1); }
      :host([c="tr"]) .rs.both { top: auto; bottom: 0; cursor: nesw-resize; transform: scaleY(-1); }
      :host([c="tl"]) .rs.both { left: auto; right: 0; top: auto; bottom: 0; transform: scale(-1); }
      :host([c="bl"]) .top { justify-content: flex-start; }
      .bar { position: absolute; left: 0; right: 0; bottom: 0; height: 3px; background: rgba(255, 255, 255, .25); }
      @media (prefers-reduced-motion: reduce) { .top, .rs.both, button { transition: none; } }
      .bar i { display: block; height: 100%; width: 0; background: #ff3b5c; }
    </style>
    <div class="top">
      <button type="button" class="up" title="Вернуться к видео"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 19V5M6 11l6-6 6 6"/></svg><span>Вверх</span></button>
      <button type="button" class="x" aria-label="Убрать мини-плеер" title="Убрать мини-плеер до следующего видео"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
    </div>
    <div class="bar"><i></i></div>
    <div class="rs x-edge"></div><div class="rs y-edge"></div>
    <div class="rs both" title="Потяните, чтобы изменить размер. Двойной щелчок — обычный размер"><svg viewBox="0 0 30 30" fill="none" stroke="#fff" stroke-width="3.2" stroke-linecap="round" aria-hidden="true"><path d="M6.5 19.5V16.5A10 10 0 0 1 16.5 6.5H19.5"/></svg></div>`;

  let enabled = true;
  let hideProgress = false;
  let closedFor = null; // видео, для которого мини-плеер убрали крестиком
  let ui = null;
  const vid = () => (location.pathname === "/watch" ? new URLSearchParams(location.search).get("v") : null);
  const player = () => document.querySelector("ytd-watch-flexy #movie_player");
  const video = () => player()?.querySelector("video.html5-main-video, video");
  const isOn = () => root.classList.contains(CLS);

  function can() {
    const p = player();
    const v = video();
    return Boolean(
      enabled && alive() && vid() && closedFor !== vid() && p && v && !v.paused && !v.ended && v.videoWidth &&
        !p.classList.contains("ad-showing") && !document.fullscreenElement && !document.pictureInPictureElement &&
        !p.classList.contains("ytcs-ao") && innerWidth >= 900
    );
  }
  function tick() {
    const v = video();
    if (!ui || !v) return;
    if (player().classList.contains("ytcs-ao")) return leave(); // включили «Только звук»
    ui.toggleAttribute("paused", v.paused);
    const bar = ui.shadowRoot.querySelector(".bar");
    bar.hidden = hideProgress;
    bar.style.display = hideProgress ? "none" : "";
    bar.firstElementChild.style.width = v.duration > 0 && Number.isFinite(v.duration) ? `${Math.min(100, (v.currentTime / v.duration) * 100)}%` : "0";
  }
  function enter() {
    if (isOn() || !can()) return;
    if (!document.getElementById("ytcs-mini-style")) {
      const st = document.createElement("style");
      st.id = "ytcs-mini-style";
      st.textContent = CSS;
      document.head.append(st);
    }
    if (!ui) {
      ui = document.createElement("div");
      ui.id = "ytcs-mini-ui";
      ui.attachShadow({ mode: "open" }).innerHTML = UI;
      ui.shadowRoot.querySelector(".up").addEventListener("click", () => window.scrollTo({ top: 0, behavior: "smooth" }));
      ui.shadowRoot.querySelector(".x").addEventListener("click", () => {
        closedFor = vid();
        leave();
      });
      ui.shadowRoot.querySelector(".rs.both").addEventListener("dblclick", () => keep({ w: 0 }));
      // нажатия на наши кнопки не должны ставить видео на паузу
      for (const t of ["click", "dblclick", "mousedown", "mouseup", "pointerdown", "pointerup"]) ui.addEventListener(t, (e) => e.stopPropagation());
    }
    player().append(ui);
    place();
    root.classList.add(CLS);
    if (!calm()) player().animate([{ transform: "scale(.94)", opacity: 0 }, { transform: "none", opacity: 1 }], { duration: 260, easing: "cubic-bezier(.2, .8, .2, 1)" });
    tick();
  }
  function leave() {
    if (!isOn()) return;
    drop(false);
    root.classList.remove(CLS);
    ui?.remove();
    refit();
  }
  // Пока видео было в углу, YouTube мог запомнить маленький размер картинки и панели — и наверху
  // они так и оставались маленькими. По событию resize он считает размеры заново.
  function refit() {
    const go = () => window.dispatchEvent(new Event("resize"));
    go();
    for (const ms of [150, 500, 1200]) {
      setTimeout(() => {
        const p = player();
        const v = video();
        if (!isOn() && p && v && v.offsetWidth < p.clientWidth - 2 && v.offsetHeight < p.clientHeight - 2) go();
      }, ms);
    }
  }

  // ---------- место и размер ----------
  const PLACE = "miniPlace";
  let spotAt = { c: "br", w: 0 }; // угол: t|b + l|r; ширина, px (0 — обычная)
  function clean(x) {
    const w = Math.round(Number(x?.w));
    return { c: /^[tb][lr]$/.test(x?.c) ? x.c : "br", w: w >= 260 && w <= 4000 ? w : 0 };
  }
  function place() {
    root.dataset.ytcsMini = spotAt.c;
    ui?.setAttribute("c", spotAt.c);
    if (spotAt.w) root.style.setProperty("--ytcs-mini-user", `${spotAt.w}px`);
    else root.style.removeProperty("--ytcs-mini-user");
  }
  function keep(next) {
    spotAt = clean({ ...spotAt, ...next });
    place();
    if (alive()) chrome.storage.local.set({ [PLACE]: spotAt }).catch(() => {});
  }

  const calm = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
  let grab = null; // тянут: { move(e), end(ok) }
  let dragged = false; // был перенос — щелчок после него не ставит паузу
  function startDrag(e) {
    const p = player();
    const box = p.getBoundingClientRect();
    const at = { x: e.clientX, y: e.clientY };
    let d = null;
    let last = { x: at.x, y: at.y, t: e.timeStamp };
    let speed = { x: 0, y: 0 }; // px/мс, сглаженная: бросили — долетит до угла, куда летело
    return {
      move(m) {
        const dx = m.clientX - at.x;
        const dy = m.clientY - at.y;
        if (!d && Math.hypot(dx, dy) < 6) return;
        if (!d) root.classList.add("ytcs-mini-drag");
        dragged = true;
        const dt = m.timeStamp - last.t;
        if (dt > 0) {
          speed = { x: speed.x * 0.4 + ((m.clientX - last.x) / dt) * 0.6, y: speed.y * 0.4 + ((m.clientY - last.y) / dt) * 0.6 };
          last = { x: m.clientX, y: m.clientY, t: m.timeStamp };
        }
        d = {
          x: Math.min(Math.max(dx, 8 - box.left), innerWidth - 8 - box.right),
          y: Math.min(Math.max(dy, 64 - box.top), innerHeight - 8 - box.bottom),
        };
        p.style.transform = `translate(${d.x}px, ${d.y}px)`;
      },
      end(ok, t) {
        root.classList.remove("ytcs-mini-drag");
        p.style.transform = "";
        if (!ok || !d) return;
        const fly = t - last.t < 80 ? 220 : 0; // остановили и отпустили — не бросок
        const mid = { x: box.left + d.x + box.width / 2 + speed.x * fly, y: box.top + d.y + box.height / 2 + speed.y * fly };
        keep({ c: (mid.y < (innerHeight + 56) / 2 ? "t" : "b") + (mid.x < innerWidth / 2 ? "l" : "r") });
        // из-под руки — плавно в угол, с лёгкой пружиной
        const now = p.getBoundingClientRect();
        if (!calm())
          p.animate([{ transform: `translate(${box.left + d.x - now.left}px, ${box.top + d.y - now.top}px)` }, { transform: "none" }], { duration: 420, easing: "cubic-bezier(.22, 1.18, .36, 1)" });
      },
    };
  }
  function startSize(e, side) {
    const p = player();
    const w0 = p.getBoundingClientRect().width;
    const sx = spotAt.c[1] === "r" ? -1 : 1;
    const sy = spotAt.c[0] === "b" ? -1 : 1;
    let moved = false;
    root.classList.add("ytcs-mini-size");
    return {
      move(m) {
        const x = (m.clientX - e.clientX) * sx;
        const y = ((m.clientY - e.clientY) * sy * 16) / 9;
        const by = side === "x" ? x : side === "y" ? y : Math.abs(x) > Math.abs(y) ? x : y;
        if (!moved && Math.abs(by) < 3) return;
        moved = dragged = true;
        root.style.setProperty("--ytcs-mini-user", `${Math.max(260, Math.round(w0 + by))}px`);
      },
      end(ok) {
        root.classList.remove("ytcs-mini-size");
        if (ok && moved) keep({ w: p.getBoundingClientRect().width });
        else place();
      },
    };
  }
  // Нажатие на маленькое видео до YouTube не доходит: иначе, пока его тянут, он включает
  // скорость 2×. Щелчок (пауза) остаётся как был. Реклама — целиком его.
  const onMini = (e) => isOn() && player()?.contains(e.target) && !e.target.closest?.(".video-ads, .ytp-ad-module");
  const inUi = (e) => ui && e.composedPath().includes(ui);
  window.addEventListener(
    "pointerdown",
    (e) => {
      dragged = false;
      if (e.button || e.pointerType === "touch" || !onMini(e)) return;
      const rs = inUi(e) ? e.composedPath().find((x) => x.classList?.contains("rs")) : null;
      if (inUi(e) && !rs) return; // «Вверх» и крестик
      e.stopImmediatePropagation();
      grab?.end(false);
      grab = rs ? startSize(e, rs.classList.contains("x-edge") ? "x" : rs.classList.contains("y-edge") ? "y" : "") : startDrag(e);
    },
    true
  );
  window.addEventListener("mousedown", (e) => grab && onMini(e) && e.stopImmediatePropagation(), true);
  window.addEventListener(
    "pointermove",
    (e) => {
      if (!grab) return;
      if (!(e.buttons & 1)) return void drop(false); // отпустили за окном
      grab.move(e);
    },
    true
  );
  function drop(ok, t = 0) {
    const g = grab;
    grab = null;
    g?.end(ok, t);
    setTimeout(() => (dragged = false), 50); // щелчок приходит сразу за отпусканием; не пришёл — забыли
  }
  window.addEventListener("pointerup", (e) => grab && drop(true, e.timeStamp), true);
  window.addEventListener("pointercancel", () => grab && drop(false), true);
  window.addEventListener("dragstart", (e) => grab && e.preventDefault(), true);
  window.addEventListener(
    "click",
    (e) => {
      if (!dragged) return;
      dragged = false;
      e.stopImmediatePropagation();
      e.preventDefault();
    },
    true
  );

  // место плеера на странице: ушло из вида — мини, вернулось — обратно
  let seen = true;
  let spot = null;
  const io = new IntersectionObserver(
    (list) => {
      const e = list[list.length - 1];
      if (!e.boundingClientRect.height) return;
      seen = e.intersectionRatio > 0.2;
      seen || e.boundingClientRect.top > 0 ? leave() : enter();
    },
    { threshold: [0, 0.1, 0.2, 0.3], rootMargin: "-56px 0px 0px 0px" }
  );
  function watch() {
    const el = player()?.closest("ytd-player") || null;
    if (el === spot) return;
    io.disconnect();
    spot = el;
    if (el) io.observe(el);
  }
  const isMain = (e) => e.target instanceof HTMLVideoElement && e.target === video();
  document.addEventListener("play", (e) => isMain(e) && (watch(), seen || enter(), tick()), true);
  // видео могло заиграть раньше, чем загрузилось расширение, — место плеера находим и по ходу
  // пролистали, пока шла реклама или у видео ещё не было размеров, — входим, как только станет можно
  const late = () => !seen && spot?.getBoundingClientRect().top < 0 && enter();
  for (const t of ["pause", "timeupdate"]) document.addEventListener(t, (e) => isMain(e) && (watch(), isOn() ? tick() : late()), true);
  document.addEventListener("fullscreenchange", () => document.fullscreenElement && leave());
  document.addEventListener("enterpictureinpicture", leave, true);
  window.addEventListener("yt-navigate-start", leave);
  window.addEventListener("yt-navigate-finish", () => {
    if (!vid()) leave();
    seen = true;
    watch();
  });
  watch();

  function apply(s) {
    enabled = s?.xMiniPlayer !== false;
    hideProgress = Boolean(s?.hideProgress);
    if (!enabled) leave();
  }
  if (!alive()) return;
  chrome.storage.local.get(["settings", PLACE]).then((o) => {
    spotAt = clean(o[PLACE]);
    if (isOn()) place();
    apply(o.settings);
  }, () => {});
  chrome.storage.onChanged.addListener((ch, area) => {
    if (area !== "local") return;
    if (ch.settings) apply(ch.settings.newValue);
    if (ch[PLACE] && !grab) {
      spotAt = clean(ch[PLACE].newValue); // переставили в другой вкладке
      if (isOn()) place();
    }
  });
})();
