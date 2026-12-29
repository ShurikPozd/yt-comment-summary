// «Скачать видео»: целое видео или Shorts — файлом MP4 (или только звук, M4A).
// Собирает тот же clip-main.js, что и клипы, но не в вашем плеере, а в скрытой рамке с
// этим же видео: смотреть и листать дальше можно как обычно. Внизу слева — карточка:
// сначала качество, потом ход скачивания. Грузится по требованию (lazy-bg.js).
//
// API: globalThis.__ytcsDownload.open({ videoId, title }) — показать карточку; .close();
//      .busy() — сейчас что-то качается.
(() => {
  if (globalThis.__ytcsDownload) return;

  const MODES = [
    { id: "hd1080", label: "1080p" },
    { id: "hd720", label: "720p" },
    { id: "audio", label: "Только звук" },
  ];
  // до этого размера файл собирается в памяти: оглавление в начале, видео играет сразу после
  // отправки; больше — пишем по частям, оглавление в конце (память не растёт с длиной)
  const IN_MEMORY = 200 * 1048576;
  const PLAYER_WAIT = 45000; // столько ждём плеер в рамке
  const FRAME_WAIT = 10000; // а столько — первого ответа: изредка страница в рамке застревает на загрузке
  const FRAME_TRIES = 3; // тогда открываем рамку заново
  const AD_WAIT = 120000; // и конца рекламы перед видео
  const ERRORS = {
    ad: "Реклама перед видео не заканчивается — попробуйте ещё раз",
    live: "Прямую трансляцию скачать нельзя — только запись, когда она закончится",
    codec: "YouTube не отдаёт это видео в MP4",
    stall: "YouTube перестал отдавать видео — проверьте связь и попробуйте ещё раз",
    noplayer: "Видео не открылось — проверьте связь и попробуйте ещё раз",
    noreply: "Обновите страницу (F5): расширение обновилось",
    mux: "Не получилось собрать файл",
    fail: "Не получилось скачать видео",
  };

  const SVG = (p) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${p}</svg>`;
  const ICON = {
    download: SVG('<path d="M12 4v11"/><path d="M7 10l5 5 5-5"/><path d="M5 20h14"/>'),
    close: SVG('<path d="M6 6l12 12"/><path d="M18 6L6 18"/>'),
  };

  const alive = () => {
    try {
      return Boolean(chrome.runtime?.id);
    } catch (e) {
      return false;
    }
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const fail = (code, text = "") => Object.assign(new Error(code), { code, text });
  const safeName = (s) =>
    String(s || "")
      .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 120)
      .replace(/[. ]+$/, "") || "Видео YouTube";
  const size = (n) => {
    const mb = n / 1048576;
    return mb >= 1000 ? `${(mb / 1024).toFixed(1).replace(".", ",")} ГБ` : `${mb.toFixed(mb > 10 ? 0 : 1).replace(".", ",")} МБ`;
  };
  const left = (sec) => (sec < 60 ? "меньше минуты" : `около ${Math.round(sec / 60)} мин`);

  // ---------- сборка файла ----------
  let libLoading = null;
  function mediabunny() {
    if (globalThis.__ytcsMediabunny) return Promise.resolve(globalThis.__ytcsMediabunny);
    libLoading ||= chrome.runtime.sendMessage({ type: "clip:lib" }).then((r) => {
      libLoading = null;
      if (!r?.ok || !globalThis.__ytcsMediabunny) throw new Error(r?.error || "mediabunny not loaded");
      return globalThis.__ytcsMediabunny;
    });
    return libLoading;
  }

  // Приёмник записи: куски файла приходят по порядку, а в конце библиотека возвращается
  // исправить размеры в начале. Держим их в Blob — большие Chrome хранит на диске.
  function blobSink() {
    let parts = [];
    let end = 0;
    return {
      stream: new WritableStream({
        write({ data, position }) {
          const piece = new Blob([data]);
          if (position === end) parts.push(piece);
          else {
            const all = new Blob(parts);
            parts = [all.slice(0, position), piece, all.slice(position + piece.size)];
          }
          end = Math.max(end, position + piece.size);
        },
      }),
      blob: (type) => new Blob(parts, { type }),
    };
  }

  // Дорожки (Blob с фрагментами MP4) → один файл. Без перекодирования: пакеты как есть,
  // видео и звук вперемежку по времени. Blob пришёл из рамки — для библиотеки он «чужой»,
  // поэтому оборачиваем своим (данные при этом не копируются).
  async function mux(tracks, isCancelled = () => false) {
    const M = await mediabunny();
    const total = tracks.reduce((n, t) => n + t.blob.size, 0);
    const sink = blobSink();
    const out = new M.Output({
      format: new M.Mp4OutputFormat({ fastStart: total <= IN_MEMORY ? "in-memory" : false }),
      target: new M.StreamTarget(sink.stream, { chunked: true, chunkSize: 4 * 1048576 }),
    });
    const lanes = [];
    for (const kind of ["vide", "soun"]) {
      const t = tracks.find((x) => x.kind === kind);
      if (!t) continue;
      const input = new M.Input({ source: new M.BlobSource(new Blob([t.blob])), formats: M.ALL_FORMATS });
      const track = await (kind === "vide" ? input.getPrimaryVideoTrack() : input.getPrimaryAudioTrack());
      if (!track) throw new Error(`no ${kind}`);
      const src = kind === "vide" ? new M.EncodedVideoPacketSource(track.codec) : new M.EncodedAudioPacketSource(track.codec);
      if (kind === "vide") out.addVideoTrack(src);
      else out.addAudioTrack(src);
      const packets = new M.EncodedPacketSink(track).packets();
      lanes.push({ src, packets, meta: { decoderConfig: await track.getDecoderConfig() }, next: (await packets.next()).value });
    }
    if (!lanes.length) throw new Error("no tracks");
    await out.start();
    for (;;) {
      const ready = lanes.filter((l) => l.next);
      if (!ready.length) break;
      if (isCancelled()) {
        await out.cancel();
        throw fail("cancelled");
      }
      const lane = ready.reduce((a, b) => (b.next.timestamp < a.next.timestamp ? b : a));
      await lane.src.add(lane.next, lane.meta);
      lane.meta = undefined;
      lane.next = (await lane.packets.next()).value;
    }
    await out.finalize();
    return sink.blob(tracks.some((t) => t.kind === "vide") ? "video/mp4" : "audio/mp4");
  }

  function saveFile(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    a.style.display = "none";
    document.documentElement.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  // ---------- скрытая рамка ----------
  // Вкладку убрали на задний план — Chrome со временем будит её таймеры раз в минуту, и
  // сбор почти встал бы. Фон расширения подталкивает его сам.
  function heartbeat(beat) {
    let port = null;
    let on = true;
    const connect = () => {
      if (!on || !alive()) return;
      port = chrome.runtime.connect({ name: "download" });
      port.onMessage.addListener(beat);
      port.onDisconnect.addListener(() => setTimeout(connect, 1000));
    };
    connect();
    return () => {
      on = false;
      port?.disconnect();
    };
  }

  async function capture(job) {
    for (let n = 1; ; n++) {
      try {
        return await captureOnce(job, n < FRAME_TRIES);
      } catch (e) {
        if (e?.code !== "deaf" || job.cancelled) throw e;
      }
    }
  }

  // again — можно ли сдаться и открыть рамку заново (ошибка "deaf"), если она не отвечает
  async function captureOnce(job, again) {
    const frame = document.createElement("iframe");
    frame.id = "ytcs-download-frame";
    frame.allow = "autoplay";
    frame.inert = true; // ни фокуса, ни щелчков
    frame.setAttribute("aria-hidden", "true");
    frame.style.cssText = "position:fixed;left:0;top:0;width:640px;height:360px;border:0;opacity:0;pointer-events:none;z-index:-1";
    frame.src = `https://www.youtube.com/watch?v=${job.id}`;
    document.documentElement.appendChild(frame);
    const waiting = new Map(); // id запроса → обработчик ответов clip-main.js
    let win = null;
    const onMessage = (e) => {
      const d = e.data;
      if (d && typeof d === "object" && d.__ytcsClip) waiting.get(d.__ytcsClip)?.(d);
    };
    const tell = (msg) => frame.contentDocument?.dispatchEvent(new CustomEvent("ytcs-clip", { detail: JSON.stringify(msg) }));
    const newId = () => `dl${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    const stopBeat = heartbeat(() => frame.contentDocument?.dispatchEvent(new CustomEvent("ytcs-clip-tick")));
    let clipId = null;
    let over = false; // рамку уже убрали — ожидания внутри work() больше ни к чему
    let quit = null;
    const cancelled = new Promise((_, rej) => (quit = rej));
    job.stop = () => {
      if (clipId) tell({ op: "cancel", id: clipId });
      quit(fail("cancelled"));
    };

    const work = async () => {
      // свои скрипты — как только в рамке началась настоящая страница (не пустая до неё)
      while (!/\/watch/.test(frame.contentDocument?.URL || "") || !frame.contentDocument.documentElement) {
        if (over) return;
        await sleep(20);
      }
      const r = await chrome.runtime.sendMessage({ type: "download:frame" });
      if (over) return;
      if (!r?.ok) throw fail(again ? "deaf" : "noplayer");
      win = frame.contentWindow;
      win.addEventListener("message", onMessage);

      // плеер готов и рекламы нет
      let inf = null;
      let since = Date.now();
      let ads = false;
      for (;;) {
        const id = newId();
        inf = await new Promise((res) => {
          waiting.set(id, res);
          setTimeout(() => res(null), 1500);
          tell({ op: "info", id });
        });
        waiting.delete(id);
        if (over) return;
        if (inf?.ok) answered();
        if (inf?.reason) throw fail("blocked", inf.reason);
        if (inf?.live) throw fail("live");
        if (inf?.ok && inf.videoId === job.id && inf.duration > 0 && inf.levels.length && !inf.ad) break;
        if (Boolean(inf?.ad) !== ads) {
          ads = !ads;
          since = Date.now();
          if (ads) job.say("Перед видео реклама — жду её конца…");
        }
        if (Date.now() - since > (ads ? AD_WAIT : PLAYER_WAIT)) throw fail(ads ? "ad" : "noplayer");
        await sleep(300);
      }
      if (inf.title && !job.title) job.setTitle(inf.title);

      clipId = newId();
      const audio = job.mode === "audio";
      return await new Promise((res, rej) => {
        const dog = setTimeout(() => rej(fail("noreply")), 6000);
        waiting.set(clipId, (d) => {
          clearTimeout(dog);
          if (d.type === "progress") job.progress(d);
          else if (d.type === "done") res(d);
          else if (d.type === "error") rej(fail(d.code));
        });
        tell({ op: "start", id: clipId, whole: true, start: 0, end: inf.duration, quality: audio ? "tiny" : job.mode, audioOnly: audio });
      });
    };

    let frameTimer = 0;
    let answered = null;
    const deaf = new Promise((_, rej) => {
      frameTimer = setTimeout(() => rej(fail(again ? "deaf" : "noplayer")), again ? FRAME_WAIT : PLAYER_WAIT);
      answered = () => clearTimeout(frameTimer);
    });
    try {
      return await Promise.race([work(), cancelled, deaf]);
    } finally {
      over = true;
      answered();
      job.stop = null;
      stopBeat();
      win?.removeEventListener("message", onMessage);
      frame.remove();
    }
  }

  // ---------- карточка ----------
  const CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    :host { --bg: #fff; --fg: #0f0f0f; --muted: #606068; --line: rgba(0, 0, 0, .1); --btn: rgba(0, 0, 0, .06); --btn-h: rgba(0, 0, 0, .11);
      --on: #fff; --err: #c5221f; --shadow: 0 12px 40px rgba(0, 0, 0, .22); }
    :host([dark]) { --bg: #282828; --fg: #f1f1f1; --muted: #aaaab2; --line: rgba(255, 255, 255, .12); --btn: rgba(255, 255, 255, .1);
      --btn-h: rgba(255, 255, 255, .18); --on: rgba(255, 255, 255, .2); --err: #ff8a80; --shadow: 0 12px 40px rgba(0, 0, 0, .5); }
    .c { position: fixed; left: 24px; bottom: 24px; z-index: 2147483002; width: min(380px, calc(100vw - 32px)); padding: 14px 16px 16px;
      border-radius: 16px; background: var(--bg); color: var(--fg); box-shadow: var(--shadow), 0 0 0 1px var(--line);
      font: 400 14px/20px Roboto, "Segoe UI", system-ui, sans-serif; animation: in .2s cubic-bezier(.23, 1, .32, 1); }
    @media (max-width: 480px) { .c { left: 16px; bottom: 16px; } }
    @keyframes in { from { opacity: 0; transform: translateY(8px); } }
    .top { display: flex; align-items: center; gap: 10px; }
    svg { flex: none; width: 20px; height: 20px; display: block; }
    .name { flex: 1; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font-size: 15px; font-weight: 500; }
    button { display: inline-flex; align-items: center; justify-content: center; gap: 8px; margin: 0; padding: 0 16px; height: 36px; border: 0;
      border-radius: 18px; background: var(--btn); color: var(--fg); font: 500 14px/20px Roboto, "Segoe UI", system-ui, sans-serif; cursor: pointer; }
    button:hover { background: var(--btn-h); }
    button:focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }
    .x { flex: none; width: 32px; height: 32px; padding: 0; margin-right: -6px; background: none; }
    .x svg { width: 18px; height: 18px; }
    .modes { display: grid; grid-template-columns: 1fr 1fr 1.35fr; gap: 3px; margin-top: 12px; padding: 3px; border-radius: 12px; background: var(--btn); }
    .modes button { height: 34px; padding: 0 8px; border-radius: 9px; background: none; color: var(--muted); }
    .modes button:hover { color: var(--fg); }
    .modes button[aria-pressed="true"] { background: var(--on); color: var(--fg); box-shadow: 0 1px 3px rgba(0, 0, 0, .14); }
    .go { width: 100%; height: 40px; margin-top: 12px; border-radius: 20px; background: #e1002d; color: #fff; }
    .go:hover { background: #c70028; }
    .row { display: flex; align-items: center; gap: 12px; margin-top: 8px; }
    .txt { flex: 1; min-width: 0; color: var(--muted); font-variant-numeric: tabular-nums; }
    .bar { height: 4px; margin-top: 12px; border-radius: 2px; background: var(--btn-h); overflow: hidden; }
    .fill { width: 0; height: 100%; border-radius: 2px; background: #e1002d; transition: width .4s linear; }
    .err .txt { color: var(--err); }
    [hidden] { display: none !important; }
    @media (prefers-reduced-motion: reduce) { .c { animation: none; } .fill { transition: none; } }`;

  let ui = null; // { host, root, card, $, info, state: "pick" | "work" | "done" | "error" }
  let job = null; // что качается
  let hideTimer = 0;

  const fsParent = () => {
    const fs = document.fullscreenElement;
    return fs && !(fs instanceof HTMLVideoElement) ? fs : document.documentElement;
  };
  // Во весь экран выбор виден поверх видео, а ход скачивания — нет: он бы закрывал картинку
  const place = () => {
    if (!ui) return;
    const parent = ui.state === "work" ? document.documentElement : fsParent();
    if (ui.host.parentNode !== parent) parent.appendChild(ui.host);
  };

  function build() {
    const host = document.createElement("div");
    host.id = "ytcs-download";
    const root = host.attachShadow({ mode: "open" });
    root.innerHTML = `<style>${CSS}</style>
      <div class="c" role="dialog" aria-label="Скачать видео">
        <div class="top">${ICON.download}<div class="name"></div><button class="x" type="button" aria-label="Закрыть" title="Закрыть">${ICON.close}</button></div>
        <div class="pick">
          <div class="modes" role="group" aria-label="Что скачать">${MODES.map((m) => `<button type="button" data-mode="${m.id}" aria-pressed="false">${m.label}</button>`).join("")}</div>
          <button class="go" type="button">Скачать</button>
        </div>
        <div class="work" hidden>
          <div class="bar"><div class="fill"></div></div>
          <div class="row"><div class="txt" role="status"></div><button class="act" type="button"></button></div>
        </div>
      </div>`;
    const $ = (s) => root.querySelector(s);
    ui = { host, root, $, info: null, state: "pick", mode: "hd1080" };
    $(".x").addEventListener("click", close);
    $(".modes").addEventListener("click", (e) => {
      const b = e.target.closest("button");
      if (b) setMode(b.dataset.mode, true);
    });
    $(".go").addEventListener("click", () => void start());
    $(".act").addEventListener("click", () => (ui.state === "work" ? cancel() : void start()));
    // нажатия в карточке — не команды плееру
    for (const t of ["keydown", "keyup", "keypress", "click", "mousedown", "pointerdown", "dblclick", "contextmenu"])
      host.addEventListener(t, (e) => e.stopPropagation());
    return ui;
  }

  function setMode(id, save = false) {
    if (!ui || !MODES.some((m) => m.id === id)) return;
    ui.mode = id;
    ui.root.querySelectorAll(".modes button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.mode === id)));
    if (save && alive()) chrome.storage.local.set({ downloadMode: id }).catch(() => {});
  }

  function setState(state, text = "", act = "") {
    if (!ui) return;
    ui.state = state;
    clearTimeout(hideTimer);
    const { $ } = ui;
    $(".pick").hidden = state !== "pick";
    $(".work").hidden = state === "pick";
    $(".bar").hidden = state !== "work";
    $(".x").hidden = state === "work"; // пока качается — «Отменить», крестик их бы путал
    $(".c").classList.toggle("err", state === "error");
    $(".txt").textContent = text;
    $(".act").textContent = act;
    $(".act").hidden = !act;
    place();
  }
  const setTitle = (t) => {
    if (!ui) return;
    ui.$(".name").textContent = t || "Скачать видео";
    ui.$(".name").title = t || "";
  };

  async function open(info) {
    if (!/^[\w-]{11}$/.test(info?.videoId || "") || !alive()) return false;
    // одно за другим: пока качается, показываем, что именно
    if (job) {
      const was = ui.$(".txt").textContent;
      ui.$(".txt").textContent = "Сначала докачаю это видео";
      place();
      setTimeout(() => ui?.state === "work" && ui.$(".txt").textContent === "Сначала докачаю это видео" && (ui.$(".txt").textContent = was), 2500);
      return true;
    }
    if (!ui) build();
    ui.info = { videoId: info.videoId, title: info.title || "" };
    ui.host.toggleAttribute("dark", document.documentElement.hasAttribute("dark"));
    setTitle(ui.info.title);
    setState("pick");
    setMode(ui.mode);
    ui.$(".go").focus({ preventScroll: true, focusVisible: false });
    const saved = await chrome.storage.local.get("downloadMode").catch(() => ({}));
    if (ui?.state === "pick") setMode(saved.downloadMode);
    return true;
  }

  function close() {
    if (job) return cancel();
    clearTimeout(hideTimer);
    ui?.host.remove();
    ui = null;
  }

  // отменили — сразу можно скачивать другое, прежнее само доубирает за собой
  function cancel() {
    if (!job) return;
    const was = job;
    job = null;
    was.cancelled = true;
    was.stop?.();
    close();
  }

  const warnLeave = (e) => e.preventDefault(); // закрыть вкладку посреди скачивания — Chrome переспросит

  async function start() {
    if (job || !ui?.info) return;
    if (!alive()) return setState("error", ERRORS.noreply);
    const { videoId, title } = ui.info;
    const mine = (job = { id: videoId, title, mode: ui.mode, cancelled: false, stop: null });
    const fill = (share) => ui && job === mine && (ui.$(".fill").style.width = `${(share * 100).toFixed(1)}%`);
    let from = null; // первый сдвиг — от него считаем скорость
    mine.say = (t) => ui && job === mine && (ui.$(".txt").textContent = t);
    mine.setTitle = (t) => setTitle((mine.title = t));
    mine.progress = ({ share, ad, retry }) => {
      if (ad) return mine.say("Реклама — жду её конца…");
      if (retry) return mine.say("YouTube притормозил — пробую ещё раз…");
      if (!from && share > 0) from = { at: Date.now(), share };
      const gone = from ? (Date.now() - from.at) / 1000 : 0;
      const speed = gone > 4 ? (share - from.share) / gone : 0;
      fill(share * 0.97);
      mine.say(`${Math.floor(share * 100)}%${speed > 0 ? ` · осталось ${left((1 - share) / speed)}` : ""}`);
    };
    fill(0);
    setState("work", "Открываю видео…", "Отменить");
    addEventListener("beforeunload", warnLeave);
    try {
      const lib = mediabunny();
      lib.catch(() => {});
      const got = await capture(mine);
      mine.say("Собираю файл…");
      fill(0.98);
      let blob;
      try {
        await lib;
        blob = await mux(got.tracks, () => mine.cancelled);
      } catch (e) {
        if (e?.code === "cancelled" || mine.cancelled) throw fail("cancelled");
        console.warn("download mux:", e);
        throw fail("mux");
      }
      if (mine.cancelled) throw fail("cancelled");
      const audio = mine.mode === "audio";
      saveFile(blob, `${safeName(mine.title)}.${audio ? "m4a" : "mp4"}`);
      job = null;
      setState("done", `Сохранено в загрузки · ${audio ? "звук" : `${got.lines}p`} · ${size(blob.size)}`);
      hideTimer = setTimeout(() => ui?.state === "done" && close(), 7000);
    } catch (e) {
      if (mine.cancelled) return;
      job = null;
      if (!ERRORS[e?.code] && e?.code !== "blocked") console.warn("download:", e);
      setState("error", e?.code === "blocked" ? `YouTube не показывает это видео: ${e.text}` : ERRORS[e?.code] || (alive() ? ERRORS.fail : ERRORS.noreply), alive() ? "Ещё раз" : "");
    } finally {
      if (job === mine) job = null;
      if (!job) removeEventListener("beforeunload", warnLeave);
    }
  }

  document.addEventListener("fullscreenchange", place);
  // Esc закрывает выбор качества; пока качается — клавиша не наша
  window.addEventListener(
    "keydown",
    (e) => {
      if (e.key !== "Escape" || ui?.state !== "pick") return;
      e.preventDefault();
      e.stopImmediatePropagation();
      close();
    },
    true
  );

  globalThis.__ytcsDownload = { open, close, busy: () => Boolean(job) };
})();
