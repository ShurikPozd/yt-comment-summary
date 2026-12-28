// Автостоп «у источника»: скрипт работает в мире самой страницы (world: MAIN)
// с самого начала загрузки и не даёт плееру YouTube вообще начать
// воспроизведение без вашего действия — play() отклоняется так же, как его
// отклоняет сам браузер при запрете автозапуска (NotAllowedError), и плеер
// показывает кнопку play. Пауза по событию «play» (early.js) пропускала
// первые доли секунды. Настройки и «разрешено» приходят от early.js
// событиями на document (чтения chrome.storage в этом мире нет).
(() => {
  if (window.__ytcsMainPlay) return;
  window.__ytcsMainPlay = true;

  let on = false;
  try {
    on = Boolean(JSON.parse(localStorage.getItem("ytcs:player-prefs") || "{}").noAutoplay);
  } catch (e) {
    /* без кеша — ждём событие от early.js */
  }

  let gestureAt = 0;
  let allowedId = null;
  let navigating = false;
  let navTo = null; // куда ведёт текущий переход (URL), если YouTube его сообщил
  const videoId = () => new URLSearchParams(location.search).get("v");
  // Shorts: на паузе ждёт только тот, с которого открылась страница (новая вкладка,
  // ссылка, F5) — до вашего действия; дальше они листаются и играют как обычно.
  let heldShort = location.pathname.startsWith("/shorts/") ? location.pathname : null;
  // Обновили страницу (F5), а видео стояло на паузе — пусть и дальше стоит, пока не нажмёте сами;
  // от настройки «Не запускать видео само» не зависит. Помним в самой вкладке; early.js читает то же.
  const PAUSED_KEY = "ytcs:paused";
  let heldReload = null;
  let reloadHeld = false; // плеер уже просился играть и получил отказ — дальше любое ваше нажатие снимает ожидание,
  let settled = false; // но не раньше, чем страница догрузилась: сразу после перехода YouTube просит играть ещё раз
  window.addEventListener("yt-navigate-finish", () => setTimeout(() => (settled = true), 1500), { once: true });
  window.addEventListener("load", () => setTimeout(() => (settled = true), 6000), { once: true }); // событие не пришло
  const freeReload = () => {
    heldReload = null;
    document.dispatchEvent(new CustomEvent("ytcs-reload-free")); // и early.js больше не ждёт
  };
  for (const t of ["pointerdown", "keydown"]) window.addEventListener(t, (e) => e.isTrusted && heldReload && reloadHeld && settled && !["Shift", "Control", "Alt", "Meta"].includes(e.key) && freeReload(), true);
  try {
    if (performance.getEntriesByType("navigation")[0]?.type === "reload" && location.pathname === "/watch") heldReload = sessionStorage.getItem(PAUSED_KEY) || null;
  } catch (e) {
    /* хранилище закрыто — как обычно */
  }
  window.addEventListener("pagehide", () => {
    try {
      const v = location.pathname === "/watch" ? mainVideo() : null;
      if (v?.paused && !v.ended) sessionStorage.setItem(PAUSED_KEY, videoId() || "");
      else if (!v && heldReload && heldReload === videoId()) return; // F5 ещё раз, а плеер не успел появиться — помним
      else sessionStorage.removeItem(PAUSED_KEY);
    } catch (e) {
      /* не запомнили — запустится как обычно */
    }
  });
  const recentGesture = () => Date.now() - gestureAt < 1500;
  const mainVideo = () =>
    [...document.querySelectorAll("video.html5-main-video, #movie_player video")].find((v) => v.getClientRects().length) || null;
  // Страница, к которой относится play(): во время перехода адрес ещё старый,
  // а играть собирается уже новая страница (Shorts, другое видео).
  const targetUrl = () => {
    if (navigating && navTo) {
      try {
        return new URL(navTo, location.origin);
      } catch (e) {
        /* неизвестный формат — по текущему адресу */
      }
    }
    return new URL(location.href); // у самого location нет searchParams
  };

  document.addEventListener("ytcs-prefs", (e) => {
    try {
      const was = on;
      const p = JSON.parse(e.detail);
      on = Boolean(p.noAutoplay);
      // включили посреди просмотра — уже играющее видео не трогаем: его
      // запустили вы, и play() после рекламы или смены качества не отклоняем
      if (!on || was || p.first) return;
      const v = mainVideo();
      if (v && !v.paused) allow(videoId());
      // шортс уже идёт — он больше не «ждёт вас», иначе первый щелчок не ставил бы на паузу
      const short = document.querySelector("#shorts-player video");
      if (heldShort && short && !short.paused) {
        heldShort = null;
        document.dispatchEvent(new CustomEvent("ytcs-short-free"));
      }
    } catch (err) {
      /* не наше событие */
    }
  });
  // клик по таймкоду в панели — разрешаем текущее видео
  document.addEventListener("ytcs-allow", () => {
    gestureAt = Date.now();
    allow(videoId());
    if (heldShort) releaseShort(false); // запускает сам, кто разрешил
  });

  // Разрешение действует на видео, а не на полторы секунды после щелчка: пока страница
  // занята или видео ещё грузится, play() приходит и позже. Решает этот скрипт, early.js
  // узнаёт сразу — иначе один пропускал запуск, а другой тут же ставил на паузу.
  const allow = (id) => {
    if (!id) return;
    allowedId = id;
    document.dispatchEvent(new CustomEvent("ytcs-ok", { detail: id }));
  };
  const asked = () => {
    gestureAt = Date.now();
    const to = targetUrl();
    const id = to.searchParams.get("v");
    // идёт переход: разрешаем, только когда адрес уже новый — иначе щелчок был по прежнему видео
    if (to.pathname === "/watch" && (!navigating || id === videoId())) allow(id);
  };
  // кнопки панели плеера, кроме «Смотреть», его меню и подсказки — не просьба играть
  const isSideButton = (el) =>
    Boolean(el.closest(".ytp-chrome-controls, .ytp-chrome-top, .ytp-popup, .ytp-ce-element, .ytp-endscreen-content") && !el.closest(".ytp-play-button"));

  // Ваш ли это щелчок «играть»: по самому плееру или по таймкоду этого же видео. Наши кнопки и
  // плашки поверх видео, правая и средняя кнопки — нет.
  const PLAYER = "#movie_player, ytd-player, ytd-shorts, #player-container-id";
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
      if (e.target.closest(PLAYER) || isTimecodeLink(e.target)) asked();
    },
    true
  );
  // Сразу после загрузки YouTube показывает анимацию перехода: 1–4 секунды щелчки достаются
  // <html>, а не плееру. Видео ждёт вас — значит, щелчок по нему не теряем: запускаем,
  // как только анимация кончится.
  let lateClick = 0;
  window.addEventListener(
    "pointerdown",
    (e) => {
      if (!e.isTrusted || e.button !== 0 || e.target !== document.documentElement || location.pathname !== "/watch") return;
      const waiting = () => {
        const v = mainVideo();
        return Boolean(v?.paused && !v.played.length);
      };
      if (!(on || heldReload || reloadHeld) || !waiting()) return;
      const { clientX: x, clientY: y } = e;
      const r = document.getElementById("movie_player")?.getBoundingClientRect();
      if (!r || x <= r.left || x >= r.right || y <= r.top || y >= r.bottom) return;
      const id = videoId();
      const until = Date.now() + 6000;
      clearInterval(lateClick);
      lateClick = setInterval(() => {
        const el = document.elementFromPoint(x, y);
        const covered = !el || el === document.documentElement;
        if (covered && Date.now() < until && videoId() === id) return;
        clearInterval(lateClick);
        if (covered || videoId() !== id || !waiting() || !el.closest("#movie_player") || isSideButton(el) || isOurs(el)) return;
        asked();
        document.getElementById("movie_player")?.playVideo?.();
      }, 80);
    },
    true
  );
  window.addEventListener(
    "keydown",
    (e) => {
      if (!e.isTrusted) return;
      if (e.composedPath()[0]?.closest?.("input, textarea, [contenteditable='true'], [contenteditable='']")) return;
      if ([" ", "k", "K", "л", "Л", "MediaPlayPause", "MediaPlay"].includes(e.key)) asked();
      // Enter по кнопке play в плеере (навигация с клавиатуры)
      else if (e.key === "Enter" && e.target.closest?.("#movie_player, ytd-player") && !isSideButton(e.target)) asked();
    },
    true
  );
  let beforeNav = null; // что было разрешено до перехода с неизвестной целью
  let fromWatch = location.pathname === "/watch"; // с какой страницы уходим («назад» меняет адрес раньше события)
  window.addEventListener("yt-navigate-start", (e) => {
    navigating = true;
    clearInterval(lateClick);
    gestureAt = 0;
    const d = e.detail || {};
    navTo = d.url || d.endpoint?.commandMetadata?.webCommandMetadata?.url || null;
    let toVideo = null;
    try {
      toVideo = navTo ? new URL(navTo, location.origin).searchParams.get("v") : null;
    } catch (err) {
      /* без цели — как раньше */
    }
    // Разрешение снимаем только при переходе к другому видео: уход на главную
    // с мини-плеером и разворачивание его обратно — то же видео, не трогаем.
    beforeNav = navTo ? null : allowedId;
    if (!navTo || (toVideo && (toVideo !== allowedId || !fromWatch))) allowedId = null;
    // early.js (изолированный мир) деталей события не видит — передаём строкой
    document.dispatchEvent(new CustomEvent("ytcs-nav", { detail: navTo || "" }));
    // Возврат на страницу видео: играет в мини-плеере — это вы его запустили, пусть играет и дальше;
    // мини-плеер закрыт или на паузе — видео снова ждёт вас.
    if (toVideo && !fromWatch) {
      const p = document.getElementById("movie_player");
      const v = p?.querySelector("video");
      if (v && !v.paused && p.getVideoData?.()?.video_id === toVideo) allow(toVideo);
    }
  });
  window.addEventListener("yt-navigate-finish", () => {
    navigating = false;
    navTo = null;
    fromWatch = location.pathname === "/watch";
    // цель была неизвестна, а видео осталось то же — вы его уже запускали
    if (!allowedId && beforeNav && beforeNav === videoId()) allow(beforeNav);
    beforeNav = null;
  });

  // Видео идёт в мини-плеере (на главной, в поиске) — развернёте, и оно должно идти дальше.
  // О начале такого перехода YouTube не сообщает, поэтому разрешаем уже сейчас.
  document.addEventListener(
    "playing",
    (e) => {
      if (location.pathname === "/watch" || location.pathname.startsWith("/shorts/")) return;
      const p = e.target instanceof HTMLVideoElement && e.target.closest("#movie_player");
      if (p) allow(p.getVideoData?.()?.video_id);
    },
    true
  );

  // Медиаклавиши (наушники, клавиатура, кнопки Chrome) приходят не событием
  // клавиатуры, а через MediaSession: YouTube регистрирует свой обработчик
  // «play». Оборачиваем его — нажатие медиаклавиши считается вашим действием.
  const markGesture = () => {
    asked();
    document.dispatchEvent(new CustomEvent("ytcs-gesture")); // early.js тоже должен знать
  };
  try {
    const ms = navigator.mediaSession;
    if (ms && typeof ms.setActionHandler === "function") {
      const origSet = ms.setActionHandler.bind(ms);
      let pageSetPlay = false;
      ms.setActionHandler = (action, handler) => {
        if (action === "play") pageSetPlay = true;
        if (action === "play" && typeof handler === "function") {
          return origSet(action, function (...args) {
            markGesture();
            return handler.apply(this, args);
          });
        }
        return origSet(action, handler);
      };
      // Если YouTube свой «play» не задал, браузер запускает видео сам, в
      // обход play() — и запасная пауза его тут же остановила бы. Ставим свой:
      // нажатие засчитываем и запускаем основное видео.
      window.addEventListener("load", () =>
        setTimeout(() => {
          if (pageSetPlay) return;
          origSet("play", () => {
            markGesture();
            mainVideo()?.play(); // видимое видео, а не скрытый плеер другой страницы
          });
        }, 3000)
      );
    }
  } catch (e) {
    /* без MediaSession — медиаклавиши как раньше */
  }

  const isMainVideo = (el) =>
    el instanceof HTMLVideoElement && !el.closest?.("ytd-video-preview") && (el.classList.contains("html5-main-video") || Boolean(el.closest?.("#movie_player, ytd-player")));

  // Ваше действие отпускает первый шортс. Не начатый ролик плеер Shorts по щелчку и
  // пробелу сам не запускает — просим его. Листание (колесо, ↑ ↓) просто снимает паузу.
  let idleShort = null; // отпущен кнопкой или колесом, но так и не начат: щелчок по видео его запустит
  function releaseShort(start) {
    const was = heldShort || idleShort;
    if (!was) return;
    const held = Boolean(heldShort);
    heldShort = null;
    idleShort = start ? null : was;
    if (!held && location.pathname !== was) return;
    document.dispatchEvent(new CustomEvent("ytcs-short-free")); // и early.js больше не ждёт
    if (!start || !on) return;
    setTimeout(() => {
      const p = document.getElementById("shorts-player");
      const v = p?.querySelector("video");
      if (v?.paused && (held || !v.played.length) && location.pathname.startsWith("/shorts/")) p.playVideo?.();
    }, 120);
  }
  let downShort = null; // null — не там, true — по самому видео, false — по кнопке или ссылке рядом
  window.addEventListener(
    "pointerdown",
    (e) => {
      downShort = null;
      if (!(heldShort || idleShort) || !e.isTrusted || e.button !== 0 || !e.target.closest) return;
      if (e.target.closest("[id^='ytcs-']")) return; // наше окно поверх ролика («Перевод слова») — не просьба играть
      const btn = e.target.closest("a, button, input, [role='button'], [class*='ytcs-']");
      const r = document.getElementById("shorts-player")?.getBoundingClientRect();
      const over = r && e.clientX > r.left && e.clientX < r.right && e.clientY > r.top && e.clientY < r.bottom;
      // пока ролик не начат, видео под курсором может не быть (цель — <html>): смотрим на место
      if (over || e.target.closest("ytd-shorts")) downShort = Boolean(over && (!btn || btn.closest(".ytp-large-play-button")));
    },
    true
  );
  window.addEventListener("pointerup", () => downShort !== null && releaseShort(downShort), true);
  window.addEventListener("wheel", (e) => e.isTrusted && heldShort && !e.ctrlKey && Math.abs(e.deltaY) > 3 && releaseShort(false), { capture: true, passive: true });
  window.addEventListener(
    "keydown",
    (e) => {
      if (!(heldShort || idleShort) || !e.isTrusted || e.composedPath()[0]?.closest?.("input, textarea, [contenteditable='true'], [contenteditable='']")) return;
      if (["Space", "KeyK", "MediaPlayPause"].includes(e.code)) releaseShort(true);
      else if (["ArrowDown", "ArrowUp", "PageDown", "PageUp"].includes(e.code)) releaseShort(false);
    },
    true
  );

  const origPlay = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function play(...args) {
    if (on && heldShort && isMainVideo(this)) {
      if (targetUrl().pathname !== heldShort) heldShort = null;
      else return Promise.reject(new DOMException("Автозапуск отключён расширением", "NotAllowedError"));
    }
    if (heldReload && isMainVideo(this) && targetUrl().pathname === "/watch") {
      if (recentGesture() || allowedId === heldReload || targetUrl().searchParams.get("v") !== heldReload) freeReload();
      else {
        reloadHeld = true;
        return Promise.reject(new DOMException("Видео стояло на паузе до обновления страницы", "NotAllowedError"));
      }
    }
    if (on && targetUrl().pathname === "/watch" && isMainVideo(this)) {
      if (recentGesture()) {
        allow(targetUrl().searchParams.get("v")); // это вы нажали play
      } else if ((navigating && !navTo) || !allowedId || allowedId !== targetUrl().searchParams.get("v")) {
        // во время перехода сравниваем с видео, к которому идём (мини-плеер
        // разворачивается в то же видео); цель неизвестна — блокируем
        return Promise.reject(new DOMException("Автозапуск отключён расширением", "NotAllowedError"));
      }
    }
    return origPlay.apply(this, args);
  };
})();
