// Интерфейс плеера — только от мыши (settings.xMouseUi, включено по умолчанию).
// YouTube после перемотки стрелками прячет панель и через секунду показывает её на пару
// секунд; на паузу — тоже. Здесь: плеер спрятал интерфейс (класс ytp-autohide) или начал
// перемотку с клавиатуры — класс держим, пока не подвинут мышь. Сам класс — YouTube'а,
// поэтому вместе с панелью прячутся градиент, курсор и наши отметки над полосой.
(() => {
  if (globalThis.__ytcsQuiet) return;
  globalThis.__ytcsQuiet = true;

  const HIDDEN = "ytp-autohide";
  const SEEK = "ytp-unified-seek-hide-controls"; // перемотка с клавиатуры: YouTube сам прячет панель
  // после перемотки гаснет только тонкая полоса: без этого вместе с ней на четверть секунды
  // проступали кнопки
  const SOUGHT = "data-ytcs-sought";
  const MOVE = 4; // px: дрожание при щелчке по тачпаду — не движение
  let on = true;
  let player = null;
  let quiet = false;
  let from = null; // где стояла мышь, когда интерфейс спрятался (экранные px)
  let last = null;
  let tabbing = false; // по кнопкам плеера ходят клавишей Tab

  // открыто меню, идёт реклама, видео ещё не начато, мышь на панели — как у YouTube. Просто
  // фокус на кнопке не считается: он остаётся там после Esc и щелчка.
  const busy = () => player.matches(".ad-showing, .unstarted-mode, .ytp-settings-shown") || Boolean(player.querySelector(".ytp-chrome-bottom:hover" + (tabbing ? ", .ytp-chrome-bottom :focus" : "")));

  function check() {
    if (!on || !player) return;
    const c = player.classList;
    if (!quiet) {
      if (!c.contains(HIDDEN) && !(c.contains(SEEK) && !busy())) return;
      quiet = true;
      from = last;
    }
    if (c.contains(SEEK) && !player.hasAttribute(SOUGHT)) player.setAttribute(SOUGHT, "");
    if (c.contains(HIDDEN)) return;
    if (busy()) return drop();
    c.add(HIDDEN);
  }

  function drop() {
    quiet = false;
    player?.removeAttribute(SOUGHT);
  }

  function wake() {
    if (!quiet) return;
    drop();
    // YouTube мог уже считать интерфейс показанным — снимаем класс сами, спрячет он его как обычно
    player?.classList.remove(HIDDEN);
  }

  const seen = new MutationObserver(check);
  function attach() {
    const p = document.getElementById("movie_player");
    if (!p || p === player) return;
    player = p;
    drop();
    seen.disconnect();
    seen.observe(p, { attributes: true, attributeFilter: ["class"] });
    check();
  }

  window.addEventListener(
    "pointermove",
    (e) => {
      tabbing = false;
      last = { x: e.screenX, y: e.screenY };
      if (!player?.isConnected) attach();
      if (!quiet || !player?.contains(e.target)) return;
      if (from && Math.hypot(last.x - from.x, last.y - from.y) < MOVE) return;
      wake();
    },
    { capture: true, passive: true }
  );
  // Tab по кнопкам плеера: их должно быть видно; касание пальцем — тоже «показать»
  window.addEventListener(
    "keydown",
    (e) => {
      if (e.key !== "Tab" || !player?.contains(document.activeElement)) return;
      tabbing = true;
      wake();
    },
    true
  );
  window.addEventListener("pointerdown", (e) => e.pointerType === "touch" && player?.contains(e.target) && wake(), { capture: true, passive: true });
  document.addEventListener("yt-navigate-finish", attach);
  document.addEventListener("play", attach, true); // плеер появился после загрузки страницы

  function read(s) {
    on = s?.xMouseUi !== false;
    if (!on) wake();
    else check();
  }
  const css = document.createElement("style");
  css.id = "ytcs-quiet";
  css.textContent = `#movie_player[${SOUGHT}] :is(.ytp-chrome-controls, .ytp-chrome-top) { opacity: 0 !important; }`;
  document.documentElement.append(css);
  attach();
  globalThis.chrome?.storage?.local.get("settings").then((o) => read(o.settings)).catch(() => {});
  globalThis.chrome?.storage?.onChanged.addListener((ch, area) => area === "local" && ch.settings && read(ch.settings.newValue));
})();
