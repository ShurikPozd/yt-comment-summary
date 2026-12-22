// Мини-плеер: пока видео играет, а вы листаете вниз к комментариям, — видео в углу.
// Это тот же плеер YouTube, только закреплённый стилями: ничего не перезапускается.
// Щелчок — пауза, «Вверх» — обратно к видео, крестик — убрать до следующего видео.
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
  // всё, кроме самого видео, рекламы (у неё своя кнопка «Пропустить») и наших кнопок, прячем
  const KEEP = ".html5-video-container, #ytcs-mini-ui, .video-ads, .ytp-ad-module, .ytp-spinner";
  const CSS = `
    html.${CLS} #movie_player { position: fixed !important; left: auto !important; top: auto !important; right: 24px !important; bottom: 24px !important;
      width: var(--ytcs-mini-w) !important; height: calc(var(--ytcs-mini-w) * 9 / 16) !important; z-index: 2010; border-radius: 12px; overflow: hidden;
      background: #000; box-shadow: 0 12px 40px rgba(0, 0, 0, .55), 0 0 0 1px rgba(255, 255, 255, .12); --ytcs-mini-w: clamp(320px, 26vw, 480px); }
    /* view-transition-name у обёртки плеера держит его ниже рекомендаций справа */
    html.${CLS} :is(#player-container, #player-full-bleed-container, #full-bleed-container) { view-transition-name: none !important; }
    html.${CLS} #movie_player > :not(${KEEP}) { visibility: hidden !important; pointer-events: none !important; }
    html.${CLS} #movie_player:hover { --ytcs-mini-top: 1; }
    html.${CLS} #movie_player .html5-video-container { position: absolute; inset: 0; width: 100%; height: 100%; }
    html.${CLS} #movie_player video { width: 100% !important; height: 100% !important; left: 0 !important; top: 0 !important; object-fit: contain; }`;
  const UI = `
    <style>
      :host { all: initial; position: absolute; inset: 0; z-index: 70; pointer-events: none; font: 600 14px/1 Roboto, Arial, sans-serif; }
      .top { position: absolute; top: 0; left: 0; right: 0; display: flex; justify-content: flex-end; gap: 8px; padding: 10px; box-sizing: border-box;
        background: linear-gradient(rgba(0, 0, 0, .55), transparent); transition: opacity .15s ease; }
      .top { opacity: var(--ytcs-mini-top, 0); }
      .top:focus-within, :host([paused]) .top { opacity: 1; }
      button { display: inline-flex; align-items: center; justify-content: center; gap: 6px; height: 36px; min-width: 36px; padding: 0 12px; box-sizing: border-box; border: 0;
        border-radius: 18px; background: rgba(28, 28, 30, .85); color: #fff; font: inherit; cursor: pointer; pointer-events: auto; }
      button:hover { background: rgba(60, 60, 64, .95); }
      button:focus-visible { outline: 2px solid #ff3b5c; outline-offset: 2px; }
      button.x { padding: 0; }
      svg { width: 18px; height: 18px; display: block; }
      .bar { position: absolute; left: 0; right: 0; bottom: 0; height: 4px; background: rgba(255, 255, 255, .25); }
      .bar i { display: block; height: 100%; width: 0; background: #ff3b5c; }
    </style>
    <div class="top">
      <button type="button" class="up" title="Вернуться к видео"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 19V5M6 11l6-6 6 6"/></svg>Вверх</button>
      <button type="button" class="x" aria-label="Убрать мини-плеер" title="Убрать мини-плеер до следующего видео"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
    </div>
    <div class="bar"><i></i></div>`;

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
      // нажатия на наши кнопки не должны ставить видео на паузу
      for (const t of ["click", "dblclick", "mousedown", "mouseup", "pointerdown", "pointerup"]) ui.addEventListener(t, (e) => e.stopPropagation());
    }
    player().append(ui);
    root.classList.add(CLS);
    tick();
  }
  function leave() {
    if (!isOn()) return;
    root.classList.remove(CLS);
    ui?.remove();
  }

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
  for (const t of ["pause", "timeupdate"]) document.addEventListener(t, (e) => isOn() && isMain(e) && tick(), true);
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
  chrome.storage.local.get("settings").then((o) => apply(o.settings), () => {});
  chrome.storage.onChanged.addListener((ch, area) => area === "local" && ch.settings && apply(ch.settings.newValue));
})();
