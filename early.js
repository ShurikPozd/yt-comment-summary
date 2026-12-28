// Режимы плеера, которым важно успеть до старта видео. Скрипт запускается в
// самом начале загрузки страницы (document_start), раньше плеера YouTube:
//  - «не запускать видео автоматически» (замена AutoplayStopper) — раньше
//    взвод срабатывал после перехода, и видео успевало проиграть ~секунду;
//  - «скрыть полосу прогресса» — стиль ставится до отрисовки плеера, без мелькания.
// Остальное (кнопка в плеере, меню, сбор комментариев) — в content.js; оба
// скрипта живут в одном изолированном мире и общаются через globalThis.__ytcs.
(() => {
  if (globalThis.__ytcs) return;

  // Встроенный плеер (youtube.com/embed) — только внутри нашей «Моей библиотеки»;
  // встроенные видео на чужих сайтах расширение не трогает.
  if (location.pathname.startsWith("/embed/")) {
    let ours = false;
    try {
      ours = location.ancestorOrigins?.[0] === `chrome-extension://${chrome.runtime.id}`;
    } catch (e) {
      ours = false;
    }
    if (!ours) return;
  }

  const CACHE_KEY = "ytcs:player-prefs"; // копия настроек для синхронного старта
  const prefs = { noAutoplay: false, hideProgress: false };
  try {
    Object.assign(prefs, JSON.parse(localStorage.getItem(CACHE_KEY) || "{}"));
  } catch (e) {
    /* нет кеша — дождёмся chrome.storage */
  }

  // ---------- Полоса прогресса ----------
  // Классы проверены на живом YouTube: полоса — .ytp-progress-bar-container,
  // «/ 1:58:54» — .ytp-time-separator + .ytp-time-duration. Текущее время остаётся.
  // Новый встроенный плеер (библиотека, ноябрь 2026): полоса — yt-progress-bar в слое
  // #player-controls, «/ 0:19» — .ytwPlayerTimeDisplayTimeDelimiter + …TimeDuration.
  const HIDE_PROGRESS_CSS = `
    .ytp-progress-bar-container,
    .ytp-time-separator,
    .ytp-time-duration,
    .ytp-bound-time-right,
    #player-controls yt-progress-bar,
    .ytwPlayerTimeDisplayTimeDelimiter,
    .ytwPlayerTimeDisplayTimeDuration { display: none !important; }`;

  function applyHideProgress() {
    let el = document.getElementById("ytcs-hide-progress");
    if (prefs.hideProgress) {
      if (!el) {
        el = document.createElement("style");
        el.id = "ytcs-hide-progress";
        el.textContent = HIDE_PROGRESS_CSS;
        (document.head || document.documentElement).appendChild(el);
      }
    } else {
      el?.remove();
    }
  }
  applyHideProgress();

  // ---------- Автозапуск ----------
  // Запуск основного плеера без вашего действия ставится на паузу. Действие —
  // клик по самому плееру, клавиша play/pause или клик по таймкоду в панели.
  // Видео, которое вы запустили сами, дальше играет свободно; переход к
  // другому видео (клик по превью, автопереход в конце) снова его запрещает.
  let navTo = null; // куда ведёт текущий переход (сообщает early-main.js)
  // во время перехода адрес ещё старый — решаем по странице, куда идём
  const isWatch = () => {
    if (navigating && navTo) {
      try {
        return new URL(navTo, location.origin).pathname === "/watch";
      } catch (e) {
        /* как по текущему адресу */
      }
    }
    return location.pathname === "/watch";
  };
  const videoId = () => new URLSearchParams(location.search).get("v");
  // видео, к которому относится play(): при известной цели перехода — её, при
  // неизвестной во время перехода — никакое (блокируем)
  const targetVideo = () => {
    if (!navigating) return videoId();
    try {
      return navTo ? new URL(navTo, location.origin).searchParams.get("v") : null;
    } catch (e) {
      return null;
    }
  };
  // видимое видео — то же, что выбирает early-main.js (а не спрятанный плеер другой страницы)
  const mainVideo = () => [...document.querySelectorAll("#movie_player video, video.html5-main-video")].find((v) => v.getClientRects().length) || null;
  let gestureAt = 0;
  let allowedId = null;
  let beforeNav = null; // что было разрешено до перехода с неизвестной целью
  let fromWatch = location.pathname === "/watch";
  // шортс, с которого открылась страница, ждёт вашего действия (см. early-main.js)
  let heldShort = location.pathname.startsWith("/shorts/") ? location.pathname : null;
  // F5 на паузе — видео и после обновления ждёт вас (запоминает early-main.js); здесь — запасная пауза
  let heldReload = null;
  try {
    if (performance.getEntriesByType("navigation")[0]?.type === "reload" && location.pathname === "/watch") heldReload = sessionStorage.getItem("ytcs:paused") || null;
  } catch (e) {
    /* хранилище закрыто — как обычно */
  }
  document.addEventListener("ytcs-reload-free", () => (heldReload = null));
  // early-main.js пропустил запуск этого видео по вашему щелчку — здесь его уже не останавливаем,
  // даже если событие «play» придёт поздно (страница занята, видео ещё грузится)
  document.addEventListener("ytcs-ok", (e) => {
    if (typeof e.detail === "string" && e.detail) allowedId = e.detail;
  });
  let navigating = false;
  const recentGesture = () => Date.now() - gestureAt < 1500;

  // Ваш ли это щелчок «играть»: по самому плееру или по таймкоду этого же видео. Наши кнопки и
  // плашки поверх видео, правая и средняя кнопки — нет.
  const PLAYER = "#movie_player, ytd-player, ytd-shorts, #player-container-id";
  const isSideButton = (el) =>
    Boolean(el.closest(".ytp-chrome-controls, .ytp-chrome-top, .ytp-popup, .ytp-ce-element, .ytp-endscreen-content") && !el.closest(".ytp-play-button"));
  const isOurs = (el) => Boolean(el.closest("[id^='ytcs-'], .ytcs-btn, .ytcs-pbtn, .ytcs-menu"));
  const isTimecodeLink = (el) => {
    const a = el.closest("a[href]");
    if (!a || !/[?&#]t=\d/.test(a.getAttribute("href") || "")) return false;
    try {
      const v = new URL(a.getAttribute("href"), location.origin).searchParams.get("v");
      return !v || v === videoId();
    } catch (e) {
      return false;
    }
  };
  window.addEventListener(
    "pointerdown",
    (e) => {
      if (!e.isTrusted || e.button !== 0 || !e.target.closest || isOurs(e.target) || isSideButton(e.target)) return;
      if (e.target.closest(PLAYER) || isTimecodeLink(e.target)) gestureAt = Date.now();
    },
    true
  );
  window.addEventListener(
    "keydown",
    (e) => {
      if (!e.isTrusted) return;
      if (e.composedPath()[0]?.closest?.("input, textarea, [contenteditable='true'], [contenteditable='']")) return;
      if ([" ", "k", "K", "л", "Л", "MediaPlayPause", "MediaPlay"].includes(e.key)) gestureAt = Date.now();
      // Enter по кнопке play в плеере (навигация с клавиатуры)
      else if (e.key === "Enter" && e.target.closest?.("#movie_player, ytd-player")) gestureAt = Date.now();
    },
    true
  );

  // ---------- Печатаете в нашем окне — плеер этого не слышит ----------
  // Поле ввода внутри shadow DOM YouTube не узнаёт (видит только <div>) и по пробелу
  // ставил видео на паузу. keydown гасят сами окна, остальное — здесь, раньше YouTube.
  for (const type of ["keypress", "keyup"]) {
    window.addEventListener(
      type,
      (e) => {
        const p = e.composedPath();
        const f = p[0];
        if (!(f?.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(f?.tagName || ""))) return;
        if (p.some((n) => typeof n.id === "string" && n.id.startsWith("ytcs-"))) e.stopImmediatePropagation();
      },
      true
    );
  }

  // ---------- Кнопки поверх видео не забирают клавиатуру ----------
  // Щелчок мышью по нашей плашке («Пропустить», «Вернуть», «Продолжить»…) или кнопке в
  // панели плеера не переносит на неё фокус — стрелки и пробел дальше работают как были.
  const OVER = '[id^="ytcs-"][id$="-notice"], #ytcs-resume-offer, #ytcs-audio-only, .ytcs-volpill, .ytcs-pbtn, .ytcs-btn';
  window.addEventListener(
    "mousedown",
    (e) => {
      const el = e.target.closest?.(OVER);
      if (el && !e.composedPath().some((n) => /^(INPUT|TEXTAREA|SELECT)$/.test(n.tagName || ""))) e.preventDefault();
    },
    true
  );
  // нажали с клавиатуры, и плашка ушла — фокус на невидимой кнопке: отдаём его плееру
  window.addEventListener("click", (e) => {
    const el = e.target.closest?.('[id^="ytcs-"][id$="-notice"], #ytcs-resume-offer');
    if (el) setTimeout(() => document.activeElement === el && document.getElementById("movie_player")?.focus({ preventScroll: true }), 0);
  }, true);

  document.addEventListener("ytcs-short-free", () => (heldShort = null));

  // медиаклавиша (через MediaSession, см. early-main.js) — тоже ваше действие
  document.addEventListener("ytcs-gesture", () => {
    gestureAt = Date.now();
  });

  // play не всплывает, но проходит фазу захвата — ловим на document.
  document.addEventListener(
    "play",
    (e) => {
      const v = e.target;
      if (prefs.noAutoplay && heldShort && v instanceof HTMLVideoElement && v.closest("#shorts-player, ytd-shorts")) {
        if (location.pathname !== heldShort || recentGesture()) heldShort = null;
        else return v.pause();
      }
      if (heldReload && (recentGesture() || allowedId === heldReload || targetVideo() !== heldReload)) heldReload = null;
      if (!(prefs.noAutoplay || heldReload) || !isWatch()) return;
      if (!(v instanceof HTMLVideoElement) || !v.closest("#movie_player, ytd-player") || v.closest("ytd-video-preview")) return;
      if (recentGesture()) {
        allowedId = targetVideo() || allowedId; // это вы нажали play
        return;
      }
      if (allowedId && allowedId === targetVideo()) return;
      v.pause();
    },
    true
  );

  // Переход начался (клик по другому видео, автопереход) — до загрузки нового
  // видео снимаем разрешение, иначе оно стартует, пока адрес ещё старый.
  window.addEventListener("yt-navigate-start", () => {
    navigating = true;
    gestureAt = 0;
  });
  // Цель перехода присылает early-main.js (детали события видны только в мире
  // страницы). Разрешение снимаем лишь при переходе к другому видео: уход на
  // главную с мини-плеером и разворачивание обратно — то же видео.
  document.addEventListener("ytcs-nav", (e) => {
    navigating = true;
    navTo = typeof e.detail === "string" && e.detail ? e.detail : null;
    let toVideo = null;
    try {
      toVideo = navTo ? new URL(navTo, location.origin).searchParams.get("v") : null;
    } catch (err) {
      /* без цели — как раньше */
    }
    beforeNav = navTo ? null : allowedId;
    if (!navTo || (toVideo && (toVideo !== allowedId || !fromWatch))) allowedId = null; // играющее в мини-плеере early-main.js тут же разрешит
  });
  window.addEventListener("yt-navigate-finish", () => {
    navigating = false;
    navTo = null;
    fromWatch = location.pathname === "/watch";
    if (!allowedId && beforeNav && beforeNav === videoId()) allowedId = beforeNav; // видео то же — вы его уже запускали
    beforeNav = null;
    checkPlaying();
  });

  // Видео уже играет без разрешения (скрипт загрузился позже плеера, адрес
  // сменился без событий YouTube) — останавливаем.
  function checkPlaying() {
    if (!prefs.noAutoplay || !isWatch() || recentGesture()) return;
    const v = mainVideo();
    if (v && !v.paused && allowedId !== videoId()) v.pause();
  }

  let lastHref = location.href;
  const hrefCheck = () => {
    if (location.href === lastHref) return;
    lastHref = location.href;
    checkPlaying();
  };
  onHrefChange(hrefCheck, 500);

  // Смена адреса страницы (pushState/replaceState YouTube, «назад»): Navigation API
  // сообщает о ней и изолированному миру — без опроса раз в полсекунды на каждой
  // вкладке. Нет API — по-старому, проверка адреса по таймеру. Проверяем с той же
  // задержкой, что была у опроса в среднем: YouTube успевает дорисовать страницу.
  function onHrefChange(fn, ms) {
    const nav = globalThis.navigation;
    if (!nav?.addEventListener) return void setInterval(fn, ms);
    let t = 0;
    nav.addEventListener("currententrychange", () => {
      clearTimeout(t);
      t = setTimeout(fn, ms / 2);
    });
  }

  // ---------- Настройки ----------
  function readPrefs(settings, first = false) {
    const was = prefs.noAutoplay;
    prefs.noAutoplay = Boolean(settings?.noAutoplay);
    // включили посреди просмотра — играющее видео запустили вы, его не трогаем
    // (первое чтение при загрузке — не «включили»: видео могло успеть стартовать само)
    if (prefs.noAutoplay && !was && !first) {
      const v = mainVideo();
      if (v && !v.paused) allowedId = videoId();
    }
    prefs.hideProgress = Boolean(settings?.hideProgress);
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify(prefs));
    } catch (e) {
      /* без кеша просто чуть позже */
    }
    // early-main.js (мир страницы) отклоняет play() — сообщаем ему настройки
    document.dispatchEvent(new CustomEvent("ytcs-prefs", { detail: JSON.stringify({ ...prefs, first }) }));
    applyHideProgress();
  }
  chrome.storage.local
    .get("settings")
    .then((o) => {
      readPrefs(o.settings, true);
      checkPlaying();
    })
    .catch(() => {});
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes.settings) readPrefs(changes.settings.newValue);
  });

  globalThis.__ytcs = {
    // клик по таймкоду в панели — действие пользователя: можно играть
    allowPlay() {
      gestureAt = Date.now();
      allowedId = videoId();
      document.dispatchEvent(new CustomEvent("ytcs-allow"));
    },
    applyHideProgress,
    onHrefChange, // общий для content.js и lazy.js (тот же изолированный мир)
  };
})();
