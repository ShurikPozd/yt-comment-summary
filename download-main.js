// Скрытая рамка скачивания (download.js): вторая, невидимая страница видео, из которой
// clip-main.js собирает ролик. Скрипт живёт в мире страницы ЭТОЙ рамки и следит, чтобы
// она никак не задела вас:
//  - всегда без звука;
//  - не забирает фокус: плеер при запуске ставит его себе, и клавиши уходили бы в рамку;
//  - громкость и качество плеера YouTube помнит в общем хранилище — рамка держит их у себя;
//  - не засыпает, когда вкладка на заднем плане;
//  - в историю и «просмотренные» не попадает: отметки о просмотре не отправляются.
(() => {
  if (window === window.top || window.__ytcsDownloadFrame) return;
  window.__ytcsDownloadFrame = true;

  const M = HTMLMediaElement.prototype;
  const muted = Object.getOwnPropertyDescriptor(M, "muted");
  const hush = (el) => muted.set.call(el, true);
  Object.defineProperty(M, "muted", {
    ...muted,
    set() {
      hush(this);
    },
  });
  const play = M.play;
  M.play = function () {
    hush(this);
    return play.call(this);
  };
  document.addEventListener("play", (e) => e.target instanceof HTMLMediaElement && hush(e.target), true);

  HTMLElement.prototype.focus = function () {};
  window.focus = () => {};

  // Вкладка минут пять на заднем плане — и Chrome пускает таймеры раз в минуту: плеер
  // рамки перестаёт разбирать полученное. Просроченные таймеры запускает толчок от
  // расширения (heartbeat в download.js).
  const timers = new Map(); // id → { due, every, run }
  const { setTimeout: later, clearTimeout: drop, setInterval: repeat, clearInterval: stop } = window;
  window.setTimeout = function (fn, ms = 0, ...args) {
    if (typeof fn !== "function") return later.call(window, fn, ms, ...args);
    const run = () => {
      if (!timers.delete(id)) return;
      drop.call(window, id);
      fn.apply(window, args);
    };
    const id = later.call(window, run, ms);
    timers.set(id, { due: performance.now() + (Number(ms) || 0), run });
    return id;
  };
  window.setInterval = function (fn, ms = 0, ...args) {
    if (typeof fn !== "function") return repeat.call(window, fn, ms, ...args);
    const every = Math.max(4, Number(ms) || 0);
    const run = () => {
      const t = timers.get(id);
      if (!t) return;
      t.due = performance.now() + every;
      fn.apply(window, args);
    };
    const id = repeat.call(window, run, ms);
    timers.set(id, { due: performance.now() + every, run });
    return id;
  };
  // номера у таймеров общие: clearTimeout снимает и интервал, и наоборот
  for (const [name, orig] of [["clearTimeout", drop], ["clearInterval", stop]])
    window[name] = function (id) {
      timers.delete(id);
      orig.call(window, id);
    };
  document.addEventListener("ytcs-clip-tick", () => {
    if (!document.hidden) return;
    const now = performance.now();
    for (const t of [...timers.values()]) {
      if (t.due > now) continue;
      try {
        t.run();
      } catch (e) {
        later.call(window, () => { throw e; }); // как у обычного таймера: ошибка — в консоль, остальные идут дальше
      }
    }
  });

  const S = Storage.prototype;
  const own = (k) => String(k).startsWith("yt-player-");
  const kept = new Map(); // своё — в памяти рамки: по нему плеер сразу берёт выбранное качество
  const { getItem, setItem, removeItem } = S;
  S.getItem = function (k) {
    return kept.has(String(k)) ? kept.get(String(k)) : getItem.call(this, k);
  };
  S.setItem = function (k, v) {
    if (own(k)) kept.set(String(k), String(v));
    else setItem.call(this, k, v);
  };
  S.removeItem = function (k) {
    if (own(k)) kept.set(String(k), null);
    else removeItem.call(this, k);
  };

  const WATCHED = /\/api\/stats\/(playback|watchtime|delayplay)\b/;
  const beacon = navigator.sendBeacon?.bind(navigator);
  if (beacon) navigator.sendBeacon = (url, data) => (WATCHED.test(String(url)) ? true : beacon(url, data));
  const fetch0 = window.fetch;
  window.fetch = function (input, init) {
    const url = typeof input === "string" ? input : input?.url || String(input);
    return WATCHED.test(url) ? Promise.resolve(new Response(null, { status: 204 })) : fetch0.call(this, input, init);
  };
  const X = XMLHttpRequest.prototype;
  const open = X.open;
  const send = X.send;
  const skip = new WeakSet();
  X.open = function (method, url, ...rest) {
    if (WATCHED.test(String(url))) skip.add(this);
    else skip.delete(this);
    return open.call(this, method, url, ...rest);
  };
  X.send = function (body) {
    if (!skip.has(this)) return send.call(this, body);
  };
})();
