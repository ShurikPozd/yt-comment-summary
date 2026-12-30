// Сквозной тест расширения в настоящем Chrome на снимках страниц YouTube.
//   node tools/e2e/run.mjs        (или bash tools/e2e/run.sh)
// Безоконный Chrome с временным профилем ставит расширение из этой папки
// (Extensions.loadUnpacked), все запросы к www.youtube.com, i.ytimg.com, боту сводок
// и Groq отвечаются из site.mjs (снимки в fixtures/) — живой YouTube не трогаем,
// капч не бывает, личных данных нет. Контент-скрипты из manifest.json срабатывают
// как на настоящем сайте: адрес страницы тот же — https://www.youtube.com/…
// Проверяется: кнопка в плеере и её меню; сбор комментариев через youtubei;
// кнопки на обложках (video-actions.js, select.js) на /watch и на главной;
// добавление в очередь; своё меню по правому щелчку (ctxmenu.js); «с того же места после обновления» (resume.js);
// сводка в боковой панели доходит до запроса к ИИ (ответ — заглушка).
// Переменные окружения:
//   CHROME     — путь к Chrome (по умолчанию стандартный путь в Windows/Linux/macOS);
//   E2E_OUT    — папка для снимков экрана при сбое (для артефактов CI);
//   E2E_HEADFUL=1 — с окном (посмотреть глазами);
//   E2E_EXT    — папка расширения (по умолчанию корень репозитория).
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { launch, sleep } from "./cdp.mjs";
import { VIDEO, route } from "./site.mjs";

const ROOT = resolve(process.env.E2E_EXT || join(dirname(fileURLToPath(import.meta.url)), "../..")).replace(/\\/g, "/");
const OUT = process.env.E2E_OUT || "";
const T0 = Date.now();
const since = () => ((Date.now() - T0) / 1000).toFixed(1).padStart(5) + " с";

const log = { ai: [], innertube: [], foreign: new Set() };
let passed = 0;
let failed = 0;

const b = await launch();
console.log(`== сквозной тест: ${b.version.product}, расширение из ${ROOT}`);
let finished = false;
const bail = async (code) => {
  if (finished) return;
  finished = true;
  await b.close();
  process.exit(code);
};
process.on("SIGINT", () => void bail(130));
// общий предохранитель: что бы ни зависло — через 4 минуты выходим
setTimeout(() => {
  console.log("FAIL тест завис — прерываю");
  void bail(1);
}, 240000).unref();

// ---------- сети нет: каждая цель (вкладка, фон расширения) идёт через перехват ----------
const sessions = new Map(); // sessionId → targetInfo
const errors = []; // исключения в коде расширения на страницах
const extCtx = new Map(); // вкладка → id мира контент-скриптов расширения
b.on(async (m) => {
  if (m.method === "Target.attachedToTarget") {
    const { sessionId, targetInfo, waitingForDebugger } = m.params;
    sessions.set(sessionId, targetInfo);
    try {
      if (["page", "service_worker", "worker", "iframe", "shared_worker"].includes(targetInfo.type)) {
        await b.send("Fetch.enable", { patterns: [{ urlPattern: "http*" }] }, sessionId);
        if (targetInfo.type === "page" || targetInfo.type === "iframe") {
          await b.send("Runtime.enable", {}, sessionId);
          await b.send("Page.enable", {}, sessionId);
        }
      }
    } catch {}
    if (waitingForDebugger) b.send("Runtime.runIfWaitingForDebugger", {}, sessionId).catch(() => {});
  } else if (m.method === "Target.detachedFromTarget") {
    sessions.delete(m.params.sessionId);
  } else if (m.method === "Fetch.requestPaused") {
    const { requestId, request } = m.params;
    const sid = m.sessionId;
    let res = null;
    try {
      res = route({ url: request.url, method: request.method, headers: request.headers, postData: request.postData }, log);
    } catch (e) {
      console.log("  ! ошибка в site.mjs: " + e.stack);
    }
    if (!res) {
      log.foreign.add(request.url.slice(0, 120));
      b.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }, sid).catch(() => {});
      return;
    }
    if (request.url.endsWith("/api/chat")) await log.hold; // «ИИ думает», пока тест не отпустит
    b.send(
      "Fetch.fulfillRequest",
      {
        requestId,
        responseCode: res.status,
        responseHeaders: Object.entries({ "cache-control": "no-store", ...res.headers }).map(([name, value]) => ({ name, value: String(value) })),
        body: res.body.toString("base64"),
      },
      sid
    ).catch(() => {});
  } else if (m.method === "Runtime.executionContextCreated") {
    // мир контент-скриптов расширения (isolated) — по нему проверяем, что модули встали
    const c = m.params.context;
    if (c.auxData?.type === "isolated" && c.auxData?.isDefault === false && c.origin.startsWith("chrome-extension://")) extCtx.set(m.sessionId, c.id);
  } else if (m.method === "Runtime.exceptionThrown") {
    const d = m.params.exceptionDetails;
    const where = d.url || d.stackTrace?.callFrames?.[0]?.url || "";
    if (where.startsWith("chrome-extension://")) errors.push(`${where.split("/").slice(3).join("/")}:${d.lineNumber + 1} ${d.exception?.description?.split("\n")[0] || d.text}`);
  }
});
await b.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });

// ---------- помощники ----------
async function evalIn(sid, expr) {
  const r = await b.send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true }, sid);
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result?.value;
}
async function until(sid, expr, ms = 10000) {
  let last;
  for (const t = Date.now(); Date.now() - t < ms; ) {
    try {
      last = await evalIn(sid, expr);
      if (last) return last;
    } catch {}
    await sleep(150);
  }
  return last;
}
const sessionOf = (pred) => [...sessions].find(([, t]) => pred(t))?.[0];
async function waitSession(pred, ms = 10000) {
  for (const t = Date.now(); Date.now() - t < ms; ) {
    const s = sessionOf(pred);
    if (s) return s;
    await sleep(100);
  }
  return null;
}
// центр элемента (expr — выражение JS, дающее элемент, можно в тени)
async function centerOf(sid, expr) {
  return evalIn(sid, `(() => { const el = ${expr}; if (!el) return null; el.scrollIntoView?.({ block: "center" }); const r = el.getBoundingClientRect();
    return r.width && r.height ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null; })()`);
}
async function mouse(sid, type, { x, y }) {
  await b.send("Input.dispatchMouseEvent", { type, x, y, button: type === "mouseMoved" ? "none" : "left", clickCount: type === "mouseMoved" ? 0 : 1, pointerType: "mouse" }, sid);
}
async function hover(sid, expr) {
  const c = await centerOf(sid, expr);
  if (!c) throw new Error("нет элемента или он без размеров: " + expr);
  await mouse(sid, "mouseMoved", { x: c.x - 3, y: c.y - 3 });
  await mouse(sid, "mouseMoved", c);
  return c;
}
async function click(sid, expr) {
  const c = await hover(sid, expr);
  await mouse(sid, "mousePressed", c);
  await mouse(sid, "mouseReleased", c);
}
async function shot(sid, name) {
  if (!OUT || !sid) return;
  try {
    mkdirSync(OUT, { recursive: true });
    const { data } = await b.send("Page.captureScreenshot", { format: "png" }, sid);
    writeFileSync(join(OUT, name + ".png"), Buffer.from(data, "base64"));
  } catch {}
}
let shotSid = null; // какую вкладку снимать при сбое
async function step(name, fn, after) {
  const t = Date.now();
  try {
    const note = await fn();
    passed++;
    console.log(`OK   ${name}${note ? " — " + note : ""} (${((Date.now() - t) / 1000).toFixed(1)} с)`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}: ${e.message}`);
    await shot(shotSid, "fail-" + name.replace(/[^\wа-яё-]+/gi, "_").slice(0, 60));
  }
  await after?.(); // убрать за собой и после сбоя: открытое окно роняло бы следующие шаги
}
const must = (cond, msg) => {
  if (!cond) throw new Error(msg);
};
async function openTab(url, { newWindow = false } = {}) {
  const before = new Set(sessions.keys());
  const { targetId } = await b.send("Target.createTarget", { url: "about:blank", newWindow });
  const sid = await waitSession((t) => t.targetId === targetId);
  must(sid && !before.has(sid), "вкладка не открылась");
  await b.send("Emulation.setDeviceMetricsOverride", { width: 1400, height: 1000, deviceScaleFactor: 1, mobile: false }, sid);
  await b.send("Page.navigate", { url }, sid);
  return { sid, targetId };
}

// ---------- расширение ----------
let EXT = "";
let sw = null;
const swEval = (expr) => evalIn(sw, expr);
await step("расширение загружено", async () => {
  const { id } = await b.send("Extensions.loadUnpacked", { path: ROOT });
  EXT = id;
  sw = await waitSession((t) => t.type === "service_worker" && t.url.startsWith(`chrome-extension://${id}/`), 15000);
  must(sw, "фон расширения (service worker) не запустился");
  await until(sw, "typeof chrome !== 'undefined' && Boolean(chrome.storage)", 5000);
  // бот сводок «настроен» — секрет вымышленный, запросы к нему отвечает заглушка
  await swEval(`chrome.storage.local.get("settings").then(({ settings }) => chrome.storage.local.set({ settings: { ...(settings || {}),
    baseUrl: "https://e2e-bot.onrender.com", token: "e2e-token", model: "e2e-model" } }))`);
  const v = await swEval("chrome.runtime.getManifest().version");
  return `id ${id}, версия ${v}`;
});
if (!sw) await bail(1);

// ---------- страница видео ----------
const watchUrl = `https://www.youtube.com/watch?v=${VIDEO.id}`;
const watch = await openTab(watchUrl);
const W = watch.sid;
shotSid = W;

await step("кнопка расширения в плеере", async () => {
  const ok = await until(W, "document.querySelector('#movie_player .ytp-right-controls .ytcs-btn')", 15000);
  must(ok, "кнопки .ytcs-btn в #movie_player нет — контент-скрипт не встал или не нашёл .ytp-settings-button");
  const ver = await evalIn(W, "document.querySelector('.ytcs-btn').dataset.ytcsVersion");
  return `версия на странице ${ver}`;
});

await step("меню кнопки открывается", async () => {
  await click(W, "document.querySelector('#movie_player .ytcs-btn')");
  const n = await until(
    W,
    `(() => { const m = document.querySelector('#movie_player .ytcs-menu.open'); if (!m) return 0;
      return [...m.querySelectorAll('.ytcs-item')].filter((i) => !i.hidden && i.getBoundingClientRect().height > 0).length; })()`,
    5000
  );
  must(n >= 3, `меню не открылось или пусто (видимых пунктов: ${n || 0})`);
  await b.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }, W);
  await b.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }, W);
  const closed = await until(W, "!document.querySelector('#movie_player .ytcs-menu.open')", 3000);
  must(closed, "меню не закрылось по Esc");
  return `пунктов: ${n}`;
});

// Видео стояло на паузе, страницу обновили — само не стартует; своё нажатие запускает. Настройка
// «Не запускать видео само» выключена. Играло — после обновления сайту запускать можно.
await step("F5 на паузе: видео само не стартует", async () => {
  const { sid, targetId } = await openTab(watchUrl);
  const Vid = "document.querySelector('#movie_player video')";
  // как сам YouTube: плеер загрузился — просит играть; без звука браузер это разрешает
  const auto = async () => {
    must(await until(sid, `${Vid}?.readyState > 0`, 10000), "видео не загрузилось");
    return evalIn(sid, `(async () => { const v = ${Vid}; v.muted = true; await v.play().catch(() => {}); await new Promise((r) => setTimeout(r, 200)); return !v.paused; })()`);
  };
  const reload = async () => {
    await evalIn(sid, "window.__old = 1");
    await b.send("Page.reload", {}, sid);
    must(await until(sid, "!window.__old && document.readyState === 'complete'", 10000), "страница не обновилась");
  };
  must(await auto(), "первое открытие: видео должно запускаться");
  await reload();
  must(await auto(), "играло до обновления — и дальше может");
  await evalIn(sid, `${Vid}.pause()`);
  await reload();
  must(!(await auto()), "стояло на паузе, а после обновления стартовало");
  await mouse(sid, "mousePressed", await centerOf(sid, Vid));
  await mouse(sid, "mouseReleased", await centerOf(sid, Vid));
  must(await auto(), "своё нажатие не запускает видео");
  await b.send("Target.closeTarget", { targetId });
});

// Быстрая кнопка «Скрыть полосу прогресса» — слева от кнопки расширения; два нажатия
// прячут и возвращают полосу (стиль #ytcs-hide-progress ставит early.js по storage).
await step("кнопка скрытия полосы прогресса", async () => {
  const placed = await until(
    W,
    "(() => { const p = document.querySelector('#movie_player .ytcs-progbtn'); return Boolean(p && p.nextElementSibling?.classList.contains('ytcs-btn')); })()",
    5000
  );
  must(placed, "кнопки .ytcs-progbtn слева от кнопки расширения нет");
  const pressed = () => evalIn(W, "document.querySelector('#movie_player .ytcs-progbtn').getAttribute('aria-pressed')");
  const was = await pressed();
  must(was === "false", `в начале полоса должна быть видна, aria-pressed=${was}`);
  await click(W, "document.querySelector('#movie_player .ytcs-progbtn')");
  const hid = await until(
    W,
    "Boolean(document.getElementById('ytcs-hide-progress')) && getComputedStyle(document.querySelector('.ytp-progress-bar-container')).display === 'none' && document.querySelector('#movie_player .ytcs-progbtn').getAttribute('aria-pressed') === 'true'",
    4000
  );
  must(hid, "после нажатия полоса не скрылась или кнопка не переключилась");
  await click(W, "document.querySelector('#movie_player .ytcs-progbtn')");
  const back = await until(W, "!document.getElementById('ytcs-hide-progress') && document.querySelector('#movie_player .ytcs-progbtn').getAttribute('aria-pressed') === 'false'", 4000);
  must(back, "второе нажатие не вернуло полосу");
  return "скрыть → показать";
});

// Быстрая кнопка «Вырезать клип» — слева от кнопки полосы прогресса; открывает окно клипа.
await step("кнопка «Вырезать клип» в панели плеера", async () => {
  const placed = await until(W, "(() => { const c = document.querySelector('#movie_player .ytcs-clipbtn'); return Boolean(c && c.nextElementSibling?.classList.contains('ytcs-progbtn') && c.querySelector('svg')); })()", 5000);
  must(placed, "кнопки .ytcs-clipbtn слева от кнопки полосы прогресса нет");
  await click(W, "document.querySelector('#movie_player .ytcs-clipbtn')");
  const opened = await until(W, "Boolean(document.getElementById('ytcs-clip')?.shadowRoot?.querySelector('.dlg'))", 6000);
  must(opened, "по кнопке окно клипа не открылось");
  // тянем ручки мышью: кружок полосы стоит на краю отрезка, а не прыгает за отстающим видео
  for (const [side, dx, want] of [["start", -60, 0], ["end", 60, 100]]) {
    const p = await evalIn(W, `(() => { const r = document.getElementById('ytcs-clip').shadowRoot.querySelector('.h[data-h="${side}"]').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    const mouse = (type, x) => b.send("Input.dispatchMouseEvent", { type, x, y: p.y, button: "left", buttons: type === "mouseReleased" ? 0 : 1, clickCount: 1 }, W);
    await mouse("mousePressed", p.x);
    await sleep(250);
    await evalIn(W, `(() => { const q = document.getElementById('ytcs-clip').shadowRoot, k = q.querySelector('.pv-knob'), s = q.querySelector('.pv-seek'); window.__knob = [];
      const f = () => { if (!window.__knob) return; window.__knob.push(s.classList.contains('outside') ? -1 : parseFloat(k.style.left)); requestAnimationFrame(f); }; requestAnimationFrame(f); })()`);
    for (let i = 1; i <= 24; i++) {
      await mouse("mouseMoved", p.x + dx * Math.sin((i / 24) * Math.PI * 1.5));
      await sleep(16);
    }
    await sleep(150);
    const seen = await evalIn(W, "(() => { const a = window.__knob; window.__knob = null; return a; })()");
    await mouse("mouseReleased", p.x - dx);
    const bad = seen.filter((v) => Math.abs(v - want) > 0.5);
    must(seen.length > 10 && !bad.length, `ручка ${side}: полоса дёргается, кадров не на месте ${bad.length} из ${seen.length} (${bad.slice(0, 6).join(", ")})`);
  }
  // кнопка просмотра одной ширины в обоих состояниях — полоса рядом не прыгает
  const widths = await evalIn(W, `(() => { const q = document.getElementById('ytcs-clip').shadowRoot, p = q.querySelector('.pv-play'), s = q.querySelector('.pv-seek');
    const m = () => [p.innerText.trim(), p.getBoundingClientRect().width, s.getBoundingClientRect().width]; const a = m(); p.click(); const c = m(); p.click(); return [a, c]; })()`);
  must(widths[0][0] === "Смотреть" && widths[1][0] === "Пауза" && widths[0][1] === widths[1][1] && widths[0][2] === widths[1][2], `кнопка просмотра меняет ширину: ${JSON.stringify(widths)}`);
  // щипок на тачпаде (мелкий шаг с ctrlKey) заметно меняет масштаб шкалы, Ctrl + колесо — как обычное колесо
  // меряем видимую часть на мини-полосе: сам отрезок при отдалении у начала видео может уйти за край шкалы
  const zoom = await evalIn(W, `(async () => { const q = document.getElementById('ytcs-clip').shadowRoot, t = q.querySelector('.track'), win = q.querySelector('.rail .win'), r = t.getBoundingClientRect();
    const spin = async (n, deltaY, ctrlKey) => { for (let i = 0; i < n; i++) t.dispatchEvent(new WheelEvent('wheel', { bubbles: true, composed: true, cancelable: true, deltaY, ctrlKey, clientX: r.x + r.width / 2, clientY: r.y + 9 })); await new Promise((f) => setTimeout(f, 700)); return win.getBoundingClientRect().width; };
    const w0 = await spin(0), out = await spin(20, 3, true), back = await spin(20, -3, true), wheel = await spin(1, 100, true); return [out / w0, back / w0, wheel / back]; })()`);
  must(zoom[0] > 2 && Math.abs(zoom[1] - 1) < 0.1 && zoom[2] > 1.1 && zoom[2] < 1.3, `масштаб шкалы щипком: ${zoom.map((x) => x.toFixed(2)).join(", ")}`);
  await b.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }, W);
  await b.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }, W);
  const closed = await until(W, "!document.getElementById('ytcs-clip')", 3000);
  must(closed, "окно клипа не закрылось по Esc");
  return "окно открылось, полоса при перетаскивании не дёргается, закрылось";
});

// Все модули плеера встали на странице видео (модуль без своего ядра или без записи
// в content_scripts тихо не работает — снаружи этого не видно).
const PLAYER_MODS = ["SpeedCore", "Speed", "SilenceCore", "Silence", "SleepCore", "Sleep", "Stats", "ResumeCore", "Resume",
  "NotesCore", "Notes", "Limit", "VolumeCore", "Audio", "Volume", "DualCore", "Dual", "IntroCore", "Intro", "FrameShot", "Words", "SpeechCore", "Speech", "AudioOnlyCore", "AudioOnly", "AbCore", "Ab"];
await step("модули плеера загружены", async () => {
  const ctx = extCtx.get(W);
  must(ctx, "мир контент-скриптов расширения на странице не найден");
  const expr = `(${JSON.stringify(PLAYER_MODS)}).filter((n) => !globalThis["__ytcs" + n])`;
  let miss = [];
  for (let i = 0; i < 20; i++) {
    const r = await b.send("Runtime.evaluate", { expression: expr, contextId: ctx, returnByValue: true }, W);
    miss = r.result?.value || ["?"];
    if (!miss.length) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  must(!miss.length, "не загрузились: " + miss.join(", "));
  const main = await evalIn(W, "[window.__ytcsVolumeMain, window.__ytcsDualMain, window.__ytcsAudioOnlyMain].every(Boolean)");
  must(main, "скрипты мира страницы (volume-main.js, dualsubs-main.js, audioonly-main.js) не встали");
  return `${PLAYER_MODS.length} модулей + 3 в мире страницы`;
});

// «Только звук» (audioonly.js): Shift+V — кадр скрыт, обложка с названием, плеер просит самое
// низкое качество; ещё раз Shift+V — видео и прежнее качество («авто») вернулись
await step("«Только звук» по Shift+V", async () => {
  await evalIn(W, `(() => { const p = document.getElementById("movie_player"); window.__e2eQ = [];
    p.setPlaybackQualityRange = (a, b) => window.__e2eQ.push(a + "-" + b); return 1; })()`);
  const shiftV = async () => {
    for (const type of ["keyDown", "keyUp"]) await b.send("Input.dispatchKeyEvent", { type, key: "V", code: "KeyV", modifiers: 8, windowsVirtualKeyCode: 86 }, W);
  };
  await shiftV();
  const st = await until(
    W,
    `(() => { const p = document.getElementById("movie_player"); const h = document.getElementById("ytcs-audio-only");
      if (!p.classList.contains("ytcs-ao") || !h || h.hidden) return null;
      const r = h.getBoundingClientRect(), pr = p.getBoundingClientRect();
      return { op: getComputedStyle(p.querySelector("video")).opacity, title: h.shadowRoot.querySelector(".title").textContent,
        full: Math.abs(r.width - pr.width) < 1 && Math.abs(r.height - pr.height) < 1, q: window.__e2eQ.join() }; })()`,
    5000
  );
  must(st, "обложка не появилась (нет #ytcs-audio-only или класса ytcs-ao у плеера)");
  must(st.op === "0", "кадр видео не скрыт: opacity " + st.op);
  must(st.title && st.full, "обложка без названия или не во весь плеер: " + JSON.stringify(st));
  const low = await until(W, "window.__e2eQ.join()", 3000);
  must(low === "medium-medium", "низкое качество не запрошено: " + (low || "нет вызовов"));
  await shiftV();
  const back = await until(W, `!document.getElementById("movie_player").classList.contains("ytcs-ao") && document.getElementById("ytcs-audio-only").hidden && window.__e2eQ.join()`, 3000);
  must(back === "medium-medium,auto-auto", "видео или качество не вернулись: " + back);
  const sticky = await evalIn(W, "sessionStorage.getItem('ytcsAudioOnly')");
  must(sticky === null, "режим остался записан во вкладке");
  return `обложка «${st.title.slice(0, 30)}», качество: ${back}`;
});

// настройки «x…», как их пишет панель (extra-settings.js, keys-settings.js)
const setX = (o) => swEval(`chrome.storage.local.get("settings").then(({ settings }) => chrome.storage.local.set({ settings: { ...(settings || {}), ...${JSON.stringify(o)} } }))`);
// Классы на плеере ставит сам YouTube — здесь повторяем снятое с живой страницы: спрятал панель,
// перемотка (…seek-hide-controls), через секунду показал. Мышь — настоящая.
await step("панель плеера — только от мышки: перемотка и пауза её не показывают", async () => {
  const cls = (add, del = "") => evalIn(W, `(() => { const c = document.getElementById('movie_player').classList; for (const x of "${del}".split(" ").filter(Boolean)) c.remove(x); for (const x of "${add}".split(" ").filter(Boolean)) c.add(x); })()`);
  const hidden = () => evalIn(W, "document.getElementById('movie_player').classList.contains('ytp-autohide')");
  const buttons = () => evalIn(W, "getComputedStyle(document.querySelector('#movie_player .ytp-chrome-controls')).opacity");
  // место на самом видео: без стилей YouTube части полосы в снимке растянуты
  const box = await evalIn(W, `(() => { const r = document.getElementById('movie_player').getBoundingClientRect();
    const free = (x, y) => { const el = document.elementFromPoint(x, y); return el?.closest('#movie_player') && !el.closest('.ytp-chrome-bottom'); };
    for (let y = r.y + 20; y < r.bottom - 20; y += 20) for (let x = r.x + 10; x < r.right - 80; x += 20) if ([0, 30, 32, 60].every((d) => free(x + d, y))) return { x: Math.round(x), y: Math.round(y) };
    return null; })()`);
  must(box, "нет свободного места на видео");
  const move = (dx) => mouse(W, "mouseMoved", { x: box.x + dx, y: box.y });
  await cls("", "ytp-autohide unstarted-mode ad-showing");
  await move(0);
  await move(30);
  await sleep(100);
  must(!(await hidden()), "панель спряталась от движения мыши");
  await evalIn(W, "document.querySelector('#movie_player .ytp-chrome-bottom button').focus()"); // фокус остался на кнопке после Esc
  await cls("ytp-autohide"); // YouTube спрятал
  await sleep(50);
  await cls("paused-mode", "ytp-autohide playing-mode"); // пауза: YouTube показывает
  await sleep(50);
  must(await hidden(), "пауза показала панель");
  await cls("ytp-unified-seek-active ytp-unified-seek-hide-controls", "ytp-autohide"); // перемотка
  await sleep(50);
  await cls("", "ytp-unified-seek-active ytp-unified-seek-hide-controls ytp-autohide");
  await sleep(50);
  must(await hidden(), "после перемотки панель появилась");
  must((await buttons()) === "0", "после перемотки проступают кнопки");
  await move(32); // дрогнула рука
  await sleep(50);
  must(await hidden(), "панель появилась от дрожания мыши");
  await move(60);
  await sleep(50);
  must(!(await hidden()) && (await buttons()) === "1", "движение мыши не вернуло панель");
  // перемотка сразу после движения мыши — панель тоже уходит
  await cls("ytp-unified-seek-hide-controls");
  await sleep(50);
  await cls("", "ytp-unified-seek-hide-controls");
  await sleep(50);
  must(await hidden(), "перемотка после движения мыши оставила панель");
  await setX({ xMouseUi: false });
  must(await until(W, "!document.getElementById('movie_player').classList.contains('ytp-autohide')", 2000), "выключили — а панель осталась спрятанной");
  await cls("ytp-autohide");
  await cls("", "ytp-autohide");
  await sleep(50);
  must(!(await hidden()), "выключено, а панель держится спрятанной");
  await setX({ xMouseUi: true });
  await cls("playing-mode", "paused-mode");
});

await step("маленькое видео: переносится в угол, меняет размер, наверху снова обычное", async () => {
  const V = "document.querySelector('#movie_player video')";
  const st = () => evalIn(W, `(() => { const r = document.getElementById('movie_player').getBoundingClientRect(); return { c: document.documentElement.dataset.ytcsMini, x: r.x, y: r.y, w: r.width, h: r.height, vw: innerWidth, vh: innerHeight, paused: ${V}.paused }; })()`);
  const drag = async (x, y, X, Y) => {
    const go = (type, x, y) => b.send("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: type === "mouseReleased" ? 0 : 1, clickCount: type === "mouseMoved" ? 0 : 1, pointerType: "mouse" }, W);
    await mouse(W, "mouseMoved", { x, y });
    await go("mousePressed", x, y);
    for (let i = 1; i <= 5; i++) await go("mouseMoved", x + ((X - x) * i) / 5, y + ((Y - y) * i) / 5);
    await sleep(120); // остановили — не бросок
    await go("mouseMoved", X, Y);
    await go("mouseReleased", X, Y);
    await sleep(500);
  };
  try {
    await evalIn(W, `(() => { const s = document.createElement('div'); s.id = 'e2e-tall'; s.style.height = '4000px'; document.body.append(s); window.__rs = 0; addEventListener('resize', () => window.__rs++);
      // в снимке у видео только звук — даём ему картинку: без неё маленького видео не бывает
      const c = document.createElement('canvas'); c.width = 320; c.height = 180; const g = c.getContext('2d'); window.__paint = setInterval(() => { g.fillStyle = '#' + Math.random().toString(16).slice(2, 8).padEnd(6, '0'); g.fillRect(0, 0, 320, 180); }, 60);
      const v = ${V}; v.srcObject = c.captureStream(); 
      const p = document.getElementById('movie_player'); p.scrollTop = 0; p.style.overflow = 'clip'; // без стилей YouTube плеер прокручивается внутри себя
      const h = p.closest('ytd-player'); h.style.display = 'block'; h.style.height = p.offsetHeight + 'px'; // и место под него схлопывается
      return v.play().then(() => true, () => false); })()`);
    await evalIn(W, "scrollTo(0, document.getElementById('movie_player').getBoundingClientRect().bottom + scrollY + 200)");
    must(await until(W, "document.documentElement.classList.contains('ytcs-mini')", 4000), "маленькое видео не появилось");
    await sleep(400);
    let a = await st();
    must(a.c === "br" && a.x > a.vw / 2 && Math.abs(a.y + a.h - (a.vh - 24)) < 2, `не в правом нижнем углу: ${JSON.stringify(a)}`);
    await drag(a.x + a.w / 2, a.y + a.h / 2, 260, 260);
    a = await st();
    must(a.c === "tl" && a.x === 24 && a.y === 72, `не встало в левый верхний угол: ${JSON.stringify(a)}`);
    must(!a.paused, "перенос поставил видео на паузу");
    const w0 = a.w;
    await drag(a.x + a.w - 10, a.y + a.h - 10, a.x + a.w + 90, a.y + a.h + 40);
    a = await st();
    must(Math.abs(a.w - w0 - 100) < 3 && Math.abs(a.h - (a.w * 9) / 16) <= 1, `размер не изменился: ${w0} → ${a.w}×${a.h}`);
    must(!a.paused, "изменение размера поставило видео на паузу");
    const saved = await swEval("chrome.storage.local.get('miniPlace').then((o) => JSON.stringify(o.miniPlace))");
    must(saved === JSON.stringify({ c: "tl", w: Math.round(a.w) }), `место не запомнилось: ${saved}`);
    const n = await evalIn(W, "window.__rs");
    await evalIn(W, "scrollTo(0, 0)");
    must(await until(W, "!document.documentElement.classList.contains('ytcs-mini')", 4000), "наверху видео осталось маленьким");
    must((await evalIn(W, "window.__rs")) > n, "YouTube не узнал, что размер снова обычный");
  } finally {
    await evalIn(W, `(() => { scrollTo(0, 0); document.getElementById('e2e-tall')?.remove(); clearInterval(window.__paint); const p = document.getElementById('movie_player'); p.style.overflow = ''; p.closest('ytd-player').style.cssText = ''; const v = ${V}; v.pause(); v.srcObject = null; })()`);
    await sleep(300);
  }
});

await step("свои клавиши: Shift+M открывает заметку, N — уже нет", async () => {
  const editor = "Boolean(document.getElementById('ytcs-note-editor')?.shadowRoot?.querySelector('.ed.show'))";
  const press = async (key, code, vk, modifiers = 0) => {
    for (const type of ["keyDown", "keyUp"]) await b.send("Input.dispatchKeyEvent", { type, key, code, modifiers, windowsVirtualKeyCode: vk }, W);
  };
  await setX({ xKeys: { note: "Shift+KeyM" } });
  await sleep(300);
  await press("n", "KeyN", 78);
  await sleep(400);
  must(!(await evalIn(W, editor)), "освобождённая N всё ещё открывает заметку");
  await press("M", "KeyM", 77, 8);
  must(await until(W, editor, 3000), "Shift+M не открыл заметку");
  await press("Escape", "Escape", 27);
  await setX({ xKeys: {} });
  await sleep(300);
  must(!(await evalIn(W, editor)), "Esc не закрыл заметку");
  return "клавиша поменялась и вернулась";
});

await step("Alt+Shift+S, которую Chrome не узнал из-за раскладки (Mac), открывает плейлисты", async () => {
  // на Mac в «Русская — ПК» это сочетание печатает «Z»: команда Chrome молчит, нажатие доходит до страницы
  const press = async (key, code, vk) => {
    for (const type of ["rawKeyDown", "keyUp"]) await b.send("Input.dispatchKeyEvent", { type, key, code, modifiers: 9, windowsVirtualKeyCode: vk }, W);
  };
  const auto = "chrome.storage.local.get('settings').then((o) => Boolean(o.settings.noAutoplay))";
  const was = await swEval(auto);
  await press("Z", "KeyS", 90);
  must(await until(W, "document.querySelector('#ytcs-playlists')", 8000), "окно «Сохранить в плейлисты» не открылось");
  await sleep(350);
  const lay = await evalIn(W, `(() => { const q = document.getElementById("ytcs-playlists").shadowRoot, d = q.querySelector(".dlg").getBoundingClientRect(), v = document.getElementById("movie_player").getBoundingClientRect();
    return { free: Math.max(0, Math.min(d.left, v.right) - v.left) / v.width, hole: q.querySelector(".bg").style.clipPath, w: d.width, out: d.right > innerWidth }; })()`);
  must(lay.free >= 0.55 && /evenodd/.test(lay.hole) && lay.w >= 379 && !lay.out, `окно закрывает видео: ${JSON.stringify(lay)}`);
  for (const type of ["rawKeyDown", "keyUp"]) await b.send("Input.dispatchKeyEvent", { type, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }, W);
  must(await until(W, "!document.querySelector('#ytcs-playlists')", 5000), "окно не закрылось по Esc");
  await press("Л", "KeyK", 75);
  must(await until(sw, `${auto}.then((v) => v !== ${was})`, 4000), "Alt+Shift+K не переключила «Не запускать само»");
  await sleep(700);
  must((await swEval(auto)) !== was, "Alt+Shift+K сработала дважды");
  await press("Л", "KeyK", 75);
  must(await until(sw, `${auto}.then((v) => v === ${was})`, 4000), "обратно не вернулась");
  await evalIn(W, "(() => { const i = document.createElement('input'); i.id = 'e2e-in'; document.body.append(i); i.focus(); })()");
  await press("Z", "KeyS", 90);
  await sleep(600);
  const typed = await evalIn(W, "Boolean(document.querySelector('#ytcs-playlists'))");
  await evalIn(W, "document.querySelector('#e2e-in').remove()");
  must(!typed, "сработала, пока человек печатает");
});

await step("комментарии собираются через youtubei", async () => {
  const st = await until(
    sw,
    `chrome.storage.session.get(["collect:${VIDEO.id}", "comments:${VIDEO.id}"]).then((o) => { const s = o["collect:${VIDEO.id}"];
      return s && s.status !== "loading" ? { status: s.status, fetched: s.fetched, error: s.error, first: o["comments:${VIDEO.id}"]?.[0] } : null; })`,
    15000
  );
  must(st, `сбор не закончился (запросы youtubei: ${log.innertube.join(", ") || "нет"})`);
  must(st.status === "done" && st.fetched === 6, `сбор: ${JSON.stringify(st)}`);
  must(st.first?.author === "@zritel1" && st.first?.hearted === true && st.first?.likes === 42, "первый комментарий разобран не так: " + JSON.stringify(st.first));
  return `${st.fetched} комм., запросы: ${log.innertube.join(" → ")}`;
});

const lockupThumb = (i) => `document.querySelectorAll('#secondary yt-lockup-view-model yt-thumbnail-view-model')[${i}]`;
const vaButtons = `(() => { const r = document.getElementById('ytcs-tldr')?.shadowRoot; if (!r) return 0;
  return [...r.querySelectorAll('[data-va]')].filter((x) => x.getBoundingClientRect().width > 0).map((x) => x.dataset.va).join(','); })()`;
const selHov = "document.getElementById('ytcs-select')?.shadowRoot?.querySelector('.hov.show')";

await step("кнопки на обложках рекомендаций (/watch)", async () => {
  await hover(W, lockupThumb(0));
  const va = await until(W, vaButtons, 5000);
  must(va, "при наведении на обложку нет кнопок video-actions.js (#ytcs-tldr)");
  const sel = await until(W, `Boolean(${selHov})`, 3000);
  must(sel, "при наведении на обложку нет кружка выбора select.js (#ytcs-select .hov)");
  return `кнопки: ${va}`;
});

// «Средний щелчок — в очередь» (queue.js): колёсико гасится только над ссылкой на видео.
// Раньше пустой адрес «без ссылки» дополнялся адресом /watch — и автопрокрутка колёсиком пропадала на всей странице.
await step("предпросмотр у видео справа (related-preview-main.js)", async () => {
  // окошко рисует сам YouTube — здесь проверяем, что его просят о нужном ролике и вовремя закрывают
  await evalIn(W, `(() => {
    window.__rp = []; const cfg = window.yt.config_; cfg.EXPERIMENT_FLAGS = cfg.EXPERIMENT_FLAGS || {};
    window.addEventListener("yt-action", (e) => /video-preview/.test(e.detail.actionName) && window.__rp.push([e.detail.actionName.replace(/yt-|-video-preview-action/g, ""), e.detail.args[0]?.videoPreviewData.inlinePlaybackEndpoint.watchEndpoint.videoId, cfg.EXPERIMENT_FLAGS.enable_web_watch_next_imp_client]));
  })()`);
  const card = "[...document.querySelectorAll('ytd-watch-flexy yt-lockup-view-model')].find((x) => x.querySelector(\"a[href*='/watch?']\") && !/list=/.test(x.querySelector(\"a[href*='/watch?']\").href) && x.querySelector('yt-thumbnail-view-model'))";
  const id = await evalIn(W, `${card}.querySelector("a[href*='/watch?']").href.match(/v=([\\w-]{11})/)[1]`);
  await hover(W, `${card}.querySelector('yt-thumbnail-view-model')`);
  must(await until(W, "window.__rp.length", 3000), "предпросмотр не попросили");
  await hover(W, "document.querySelector('#movie_player')");
  must(await until(W, "window.__rp.length > 1", 3000), "мышь ушла — предпросмотр не закрыли");
  const got = await evalIn(W, "JSON.stringify(window.__rp)");
  const [a, z] = JSON.parse(got);
  must(a[0] === "open" && a[1] === id && a[2] === true && z[0] === "terminate", `события: ${got}, ждали ${id}`);
  return id;
});
await step("средний щелчок мимо ссылок не гасит автопрокрутку (/watch)", async () => {
  const { queueOpts } = await swEval(`chrome.storage.local.get("queueOpts")`);
  await swEval(`chrome.storage.local.set({ queueOpts: { ...${JSON.stringify(queueOpts || {})}, intercept: true } })`);
  try {
    await until(W, "new Promise((r) => setTimeout(() => r(true), 300))", 2000);
    const md = (expr) => evalIn(W, `(() => { const el = ${expr}; if (!el) return "нет элемента"; const r = el.getBoundingClientRect();
      const ev = new MouseEvent("mousedown", { bubbles: true, cancelable: true, composed: true, button: 1, buttons: 4, clientX: r.x + 2, clientY: r.y + 2, view: window });
      el.dispatchEvent(ev); return ev.defaultPrevented; })()`);
    const off = await md("document.querySelector('#movie_player') || document.body");
    must(off === false, `средний щелчок по плееру гасится (${off}) — автопрокрутка колёсиком не включится`);
    const link = await md("document.querySelector('#secondary a[href*=watch]')");
    must(link === true, `средний щелчок по ссылке на видео не перехвачен (${link})`);
    return "мимо ссылок — автопрокрутка, по ссылке — в очередь";
  } finally {
    await swEval(`chrome.storage.local.set({ queueOpts: ${JSON.stringify(queueOpts || {})} })`);
  }
});

await step("добавление в очередь (выбор → «В очередь»)", async () => {
  await swEval(`chrome.storage.local.set({ queue: [] })`);
  await hover(W, lockupThumb(0));
  await until(W, `Boolean(${selHov})`, 3000);
  await click(W, selHov);
  const bar = await until(W, "(() => { const b = document.getElementById('ytcs-select')?.shadowRoot?.querySelector('.bar'); return b && !b.hidden; })()", 3000);
  must(bar, "после выбора карточки не появилась полоса «Выбрано»");
  await click(W, "document.getElementById('ytcs-select').shadowRoot.querySelector('.bar [data-act=queue]')");
  const q = await until(sw, `chrome.storage.local.get("queue").then(({ queue }) => (queue || []).length ? queue : null)`, 5000);
  must(q?.length === 1, "очередь пуста после «В очередь»");
  must(q[0].id === "vid00000002", `в очереди не то видео: ${JSON.stringify(q[0])}`);
  return `в очереди: ${q[0].id}, «${q[0].title || "без названия"}»`;
});

// Своё меню по правому щелчку (ctxmenu.js): правый щелчок по карточке рекомендаций — наше меню
// (а не меню браузера), «В очередь» кладёт видео в очередь; Shift + правый щелчок — меню браузера
const ctxMenuOpen = "(() => { const m = document.getElementById('ytcs-ctxmenu')?.shadowRoot?.querySelector('.m'); return m && !m.hidden ? [...m.querySelectorAll('.it')].map((x) => x.dataset.k).join(',') : ''; })()";
async function rightClick(sid, expr, modifiers = 0) {
  const c = await hover(sid, expr);
  for (const type of ["mousePressed", "mouseReleased"]) await b.send("Input.dispatchMouseEvent", { type, x: c.x, y: c.y, button: "right", buttons: type === "mousePressed" ? 2 : 0, clickCount: 1, modifiers, pointerType: "mouse" }, sid);
}
await step("своё меню по правому щелчку: карточка → «В очередь»", async () => {
  await swEval(`chrome.storage.local.set({ queue: [] })`);
  await sleep(300);
  await rightClick(W, lockupThumb(1));
  const keys = await until(W, ctxMenuOpen, 4000);
  must(keys, "после правого щелчка по карточке нет своего меню (#ytcs-ctxmenu)");
  for (const k of ["play", "tab", "queue", "save", "preview", "tldr", "copy"]) must(keys.split(",").includes(k), `в меню нет пункта ${k}: ${keys}`);
  const id = await evalIn(W, `(${lockupThumb(1)}).closest('yt-lockup-view-model').querySelector('a[href*="watch?v="]').href.match(/v=([A-Za-z0-9_-]{11})/)[1]`);
  await click(W, "document.getElementById('ytcs-ctxmenu').shadowRoot.querySelector('.it[data-k=queue]')");
  const q = await until(sw, `chrome.storage.local.get("queue").then(({ queue }) => (queue || []).length ? queue : null)`, 5000);
  must(q?.length === 1 && q[0].id === id, `в очереди не то: ${JSON.stringify(q)} (ждали ${id})`);
  must(!(await evalIn(W, ctxMenuOpen)), "меню не закрылось после выбора");
  // Shift + правый щелчок — меню браузера, своё не открывается
  await rightClick(W, lockupThumb(1), 8);
  await sleep(400);
  must(!(await evalIn(W, ctxMenuOpen)), "Shift + правый щелчок открыл своё меню, а не меню браузера");
  return `пунктов ${keys.split(",").length}, в очереди: ${id}`;
});

// «Скачать видео» (download.js): правый щелчок → карточка → скрытая рамка собирает видео →
// файл в загрузках. Смотреть при этом можно дальше: плеер, звук и фокус страницы не тронуты.
await step("«Скачать видео»: карточка, ход, файл в загрузках", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ytcs-e2e-dl-"));
  await b.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: dir });
  const card = (expr) => `(() => { const r = document.getElementById("ytcs-download")?.shadowRoot; const $ = (s) => r?.querySelector(s); return r ? ${expr} : null; })()`;
  const open = async () => {
    await rightClick(W, lockupThumb(1));
    must((await until(W, ctxMenuOpen, 4000)).split(",").includes("download"), "в меню карточки нет «Скачать видео»");
    await click(W, "document.getElementById('ytcs-ctxmenu').shadowRoot.querySelector('.it[data-k=download]')");
    must(await until(W, card("!$('.pick').hidden"), 5000), "карточка скачивания не открылась");
  };
  try {
    await open();
    for (const type of ["rawKeyDown", "keyUp"]) await b.send("Input.dispatchKeyEvent", { type, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }, W);
    must(await until(W, "!document.getElementById('ytcs-download')", 2000), "Esc не закрыл карточку");
    await open();
    must((await evalIn(W, card("$('.name').textContent"))).startsWith("Карточка"), "в карточке нет названия видео");
    const src = await evalIn(W, "document.querySelector('#movie_player video').currentSrc");
    await evalIn(W, "localStorage.setItem('yt-player-volume', 'моя')");
    await click(W, "document.getElementById('ytcs-download').shadowRoot.querySelector('.go')");
    must(await until(W, "Boolean(document.getElementById('ytcs-download-frame')?.contentWindow.__ytcsDownloadFrame)", 8000), "скрипты в скрытую рамку не встали");
    // рамка: без звука, фокус не берёт, громкость и качество плеера в общее хранилище не пишет
    const quiet = await evalIn(W, `(() => { const w = document.getElementById("ytcs-download-frame").contentWindow, x = w.document.createElement("video");
      x.muted = false; w.document.body.tabIndex = 0; w.document.body.focus(); w.localStorage.setItem("yt-player-volume", "рамки");
      return JSON.stringify([x.muted, document.activeElement?.tagName !== "IFRAME", w.localStorage.getItem("yt-player-volume"), localStorage.getItem("yt-player-volume")]); })()`);
    must(quiet === JSON.stringify([true, true, "рамки", "моя"]), `рамка задела страницу: ${quiet}`);
    const done = await until(W, card("/Сохранено|err/.test($('.txt').textContent + $('.c').className) && $('.txt').textContent"), 15000);
    must(/^Сохранено в загрузки · 240p/.test(done || ""), `не скачалось: ${done || (await evalIn(W, card("$('.txt').textContent")))}`);
    must(!(await evalIn(W, "Boolean(document.getElementById('ytcs-download-frame'))")), "скрытая рамка осталась на странице");
    must((await evalIn(W, "document.querySelector('#movie_player video').currentSrc")) === src, "скачивание перезагрузило видео в плеере");
    let file = null;
    for (let i = 0; i < 30 && !file; i++, await sleep(100)) file = readdirSync(dir).find((f) => f.endsWith(".mp4"));
    must(file, "файла в загрузках нет");
    const bytes = readFileSync(join(dir, file));
    must(bytes.toString("latin1", 4, 8) === "ftyp" && bytes.includes("avc1") && bytes.includes("mp4a"), "в файле нет видео или звука");
    return `${file}, ${bytes.length} байт`;
  } finally {
    await evalIn(W, "localStorage.removeItem('yt-player-volume')");
    rmSync(dir, { recursive: true, force: true });
  }
});

// Esc при открытом своём меню закрывает только меню: выбор карточек (select.js) остаётся
await step("своё меню: Esc закрывает меню, выбор карточек остаётся", async () => {
  const esc = async () => {
    for (const type of ["rawKeyDown", "keyUp"]) await b.send("Input.dispatchKeyEvent", { type, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }, W);
  };
  const barShown = "(() => { const b = document.getElementById('ytcs-select')?.shadowRoot?.querySelector('.bar'); return Boolean(b && !b.hidden); })()";
  await hover(W, lockupThumb(0));
  await until(W, `Boolean(${selHov})`, 3000);
  await click(W, selHov);
  must(await until(W, barShown, 3000), "карточка не выбралась (нет полосы «Выбрано»)");
  await rightClick(W, lockupThumb(1));
  must(await until(W, ctxMenuOpen, 4000), "при выбранной карточке своё меню не открылось");
  await esc();
  await sleep(300);
  must(!(await evalIn(W, ctxMenuOpen)), "Esc не закрыл своё меню");
  must(await evalIn(W, barShown), "Esc при открытом меню снял выбор карточек");
  await esc();
  must(await until(W, `!${barShown}`, 2000), "второй Esc не снял выбор");
  return "меню закрылось, выбор остался; второй Esc снял выбор";
});

await step("с того же места после обновления (resume.js)", async () => {
  const ready = await until(W, "(() => { const v = document.querySelector('#movie_player video'); return v && v.readyState >= 1 && v.duration > 0 && v.duration; })()", 10000);
  must(ready, "медиа плеера стенда не загрузилось");
  const T = 123;
  await evalIn(W, `(() => { const v = document.querySelector('#movie_player video'); v.pause(); v.currentTime = ${T}; })()`);
  const saved = await until(W, `(() => { try { const r = JSON.parse(sessionStorage.getItem('ytcs:resume')); return r && Math.abs(r.t - ${T}) < 1 && r; } catch { return null; } })()`, 5000);
  must(saved, "место не записалось в sessionStorage (ytcs:resume)");
  await b.send("Page.reload", {}, W);
  await sleep(500);
  const back = await until(
    W,
    `(() => { const v = document.querySelector('#movie_player video'); return v && v.readyState >= 1 && Math.abs(v.currentTime - ${T}) < 1.5 && v.currentTime; })()`,
    10000
  );
  must(back, `после обновления видео не на ${T} с: ${await evalIn(W, "document.querySelector('#movie_player video')?.currentTime")}`);
  // YouTube (заглушка) откатывает на своё место из истории — resume.js должен вернуть
  await evalIn(W, "void window.dispatchEvent(new CustomEvent('yt-navigate-finish'))"); // страница догрузилась
  await sleep(1700);
  const t = await evalIn(W, "document.querySelector('#movie_player video').currentTime");
  must(Math.abs(t - T) < 1.5, `видео откатилось на ${t.toFixed(1)} с`);
  // YouTube просится играть — видео стояло на паузе, получает отказ; дальше любое нажатие это снимает
  must(await evalIn(W, "document.querySelector('#movie_player video').play().then(() => false, () => true)"), "после F5 на паузе видео стартовало само");
  // откат сразу после пробела (раньше принимался за перемотку пользователя), место «из истории» — на 20 с раньше
  await b.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Shift", code: "ShiftLeft", windowsVirtualKeyCode: 16 }, W);
  await b.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Shift", code: "ShiftLeft", windowsVirtualKeyCode: 16 }, W);
  await evalIn(W, `document.querySelector('#movie_player video').currentTime = ${T - 20}`);
  const again = await until(W, `Math.abs(document.querySelector('#movie_player video').currentTime - ${T}) < 1.5`, 3000);
  must(again, `откат после нажатия не исправлен: ${await evalIn(W, "document.querySelector('#movie_player video').currentTime")}`);
  // а своя перемотка стрелкой — остаётся
  await b.send("Input.dispatchKeyEvent", { type: "keyDown", key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 }, W);
  await b.send("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 }, W);
  await evalIn(W, `document.querySelector('#movie_player video').currentTime = ${T - 10}`);
  await sleep(700);
  const mineT = await evalIn(W, "document.querySelector('#movie_player video').currentTime");
  must(Math.abs(mineT - (T - 10)) < 1.5, `своя перемотка назад отменилась: ${mineT}`);
  await evalIn(W, `document.querySelector('#movie_player video').currentTime = ${T}`);
  await sleep(300);
  return `было ${T} с, после F5 — ${t.toFixed(1)} с; поздний откат исправлен, своя перемотка цела`;
});

// «Поиск по речи» (после resume.js: перемотка и запуск видео не мешают его проверке):
// Ctrl+Shift+F → поле поверх плеера → «собака» находит «Собаки» и «собаку» → сразу выбрано
// ближайшее место после текущего (2:03 → 3:32), ↑/↓ → Enter перематывает
await step("поиск по речи (speech.js)", async () => {
  const key = (type, k, code, vk, modifiers = 0) => b.send("Input.dispatchKeyEvent", { type, key: k, code, windowsVirtualKeyCode: vk, modifiers }, W);
  const press = async (k, code, vk, modifiers = 0) => {
    await key("rawKeyDown", k, code, vk, modifiers);
    await key("keyUp", k, code, vk, modifiers);
  };
  await until(W, "(() => { const v = document.querySelector('#movie_player video'); return v && v.readyState >= 1; })()", 10000);
  await evalIn(W, "document.querySelector('#movie_player video').pause()");
  await click(W, "document.querySelector('#movie_player video')");
  await evalIn(W, "document.querySelector('#movie_player video').pause()");
  await press("F", "KeyF", 70, 2 | 8); // Ctrl+Shift
  const root = "document.getElementById('ytcs-speech')?.shadowRoot";
  const opened = await until(W, `${root}?.querySelector('.box.show') && ${root}.activeElement?.tagName === 'INPUT'`, 5000);
  must(opened, "Ctrl+Shift+F не открыл поле (или фокус не в поле)");
  await b.send("Input.insertText", { text: "собака" }, W);
  const rows = await until(W, `(() => { const r = [...${root}.querySelectorAll('.it')]; return r.length && r.map((x) => x.querySelector('.tc').textContent + ' ' + [...x.querySelectorAll('mark')].map((m) => m.textContent).join('+')); })()`, 8000);
  must(rows && rows.length === 2, "места не нашлись: " + JSON.stringify(rows) + " / " + (await evalIn(W, `${root}?.querySelector('.state')?.textContent`)));
  must(rows[0] === "0:37 Собаки" && rows[1] === "3:32 собаку", "не те места или подсветка: " + JSON.stringify(rows));
  // видео стоит на 2:03 (после resume.js) — сразу выбрано ближайшее место впереди, 3:32
  const sel = () => evalIn(W, `${root}.querySelector('.it[aria-selected=true] .tc')?.textContent`);
  const s0 = await sel();
  await press("ArrowUp", "ArrowUp", 38);
  const s1 = await sel();
  await press("ArrowDown", "ArrowDown", 40);
  const s2 = await sel();
  must(s0 === "3:32" && s1 === "0:37" && s2 === "3:32", `выбор: сразу ${s0}, ↑ ${s1}, ↓ ${s2} (ждали 3:32, 0:37, 3:32)`);
  await press("Enter", "Enter", 13);
  const t = await until(W, "(() => { const v = document.querySelector('#movie_player video'); return Math.abs(v.currentTime - 212) < 1.5 && v.currentTime; })()", 5000);
  must(t, "Enter не перемотал на 3:32: " + (await evalIn(W, "document.querySelector('#movie_player video').currentTime")));
  must(await evalIn(W, `!${root}.querySelector('.box.show')`), "после перехода поле не закрылось");
  await evalIn(W, "document.querySelector('#movie_player video').pause()");
  return `2 места, выбрано ${s0}, Enter → ${t.toFixed(1)} с`;
});

// «Перевод слова»: Q → пауза и фразы → щелчок по слову → карточка → повтор места → Q → дальше с того же места.
// Субтитры здесь английские (у тестового видео — русские), переводчик подменён: словаря в чистом Chrome нет
await step("перевод слова из речи (lookup.js)", async () => {
  const V = "document.querySelector('#movie_player video')";
  const R = "document.getElementById('ytcs-lookup')?.shadowRoot";
  const ext = async (expression) => (await b.send("Runtime.evaluate", { expression, contextId: extCtx.get(W), returnByValue: true, awaitPromise: true }, W)).result?.value;
  const press = async (key, code, vk) => {
    await b.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key, code, windowsVirtualKeyCode: vk }, W);
    await b.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: vk }, W);
  };
  const isOpen = () => ext("globalThis.__ytcsLookup.isOpen()");
  await ext(`(() => {
    globalThis.__was = globalThis.__ytcsGetTranscript;
    globalThis.__ytcsGetTranscript = async () => ({ segments: [[4, "Hello there"], [30, "Most people would give"], [33, "up after the first winter."], [38, "But I didn't."], [60, "Later"]].map(([t, text]) => ({ t, text })) });
    globalThis.LanguageDetector = { create: async () => ({ detect: async () => [{ detectedLanguage: "en" }] }) };
    globalThis.Translator = { create: async () => ({ translate: async (t) => { await new Promise((r) => setTimeout(r, t === "winter" ? 400 : 20)); return "[" + t + "]"; } }) };
  })()`);
  const stand = async (t) => {
    await evalIn(W, `(() => { const v = ${V}; v.pause(); v.currentTime = ${t}; })()`);
    must(await until(W, `Math.abs(${V}.currentTime - ${t}) < 0.3 && !${V}.seeking`, 4000), "видео не встало на " + t);
  };
  await stand(39);
  await b.send("Runtime.evaluate", { expression: `${V}.play()`, userGesture: true, awaitPromise: true }, W);
  await press("й", "KeyQ", 81); // русская раскладка
  must(await until(W, `${R}?.querySelectorAll('.box.show .r').length`, 4000), "Q не открыл фразы");
  must(await evalIn(W, `${V}.paused`), "видео не встало на паузу");
  const at = await evalIn(W, `${V}.currentTime`);
  const rows = await evalIn(W, `[...${R}.querySelectorAll('.r')].map((r) => (r.hasAttribute('aria-current') ? '*' : '') + r.innerText.replace(/\\s+/g, ' ').trim()).join(' | ')`);
  must(rows === "0:04 Hello there | 0:30 Most people would give | 0:33 up after the first winter. | *0:38 But I didn't.", "фразы: " + rows);
  const spot = (w) => evalIn(W, `(() => { const r = [...${R}.querySelectorAll('.w')].find((x) => x.textContent === ${JSON.stringify(w)}).getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`)
  const mouse = (type, [x, y], buttons = 0) => b.send("Input.dispatchMouseEvent", { type, x, y, button: type === "mouseMoved" && !buttons ? "none" : "left", buttons, clickCount: type === "mouseMoved" ? 0 : 1 }, W);
  const pick = async (from, to = from) => {
    const [p, q] = [await spot(from), await spot(to)];
    await mouse("mouseMoved", p);
    await mouse("mousePressed", p, 1);
    if (from !== to) for (const k of [0.3, 0.7, 1]) await mouse("mouseMoved", [p[0] + (q[0] - p[0]) * k, p[1] + (q[1] - p[1]) * k], 1);
    await mouse("mouseReleased", q);
  };
  const card = (s, ms = 2500) => until(W, `(() => { const c = ${R}.querySelector('.card:not([hidden])'); const t = c && ['.src', '.tr', '.ph'].map((q) => c.querySelector(q)?.textContent).join(' | '); return t === ${JSON.stringify(s)} && t; })()`, ms);
  const now = () => evalIn(W, `${R}.querySelector('.card').textContent`);
  // щелчок по карточке её убирает (в тесном плеере она закрывает строку выше);
  // быстрые щелчки: медленный ответ на первое слово не затирает второе
  await pick("winter");
  await evalIn(W, `${R}.querySelector('.card').click()`);
  must(await evalIn(W, `${R}.querySelector('.card').hidden && !${R}.querySelector('.on')`), "щелчок по карточке её не убрал");
  await pick("winter");
  await pick("after");
  must(await card("after | [after] | [Most people would give up after the first winter.]"), "второе слово в строке: " + (await now()));
  await pick("But");
  await pick("winter");
  await evalIn(W, `${R}.querySelector('.card').click()`);
  await pick("people");
  must(await card("people | [people] | [Most people would give up after the first winter.]"), "карточка слова: " + (await now()));
  await sleep(600);
  must(await card("people | [people] | [Most people would give up after the first winter.]", 300), "старый ответ затёр новый: " + (await now()));
  await pick("give", "up");
  must(await card("give up | [give up] | [Most people would give up after the first winter.]"), "два слова через строку: " + (await now()));
  // «Уточнить перевод»: без нажатия запросов нет; двойное нажатие — один запрос; ответ — текстом; повторно — из памяти
  const btn = `${R}.querySelector('.card .more')`;
  const word = () => (log.word || []).length;
  must(await until(W, btn, 2000), "нет кнопки «Уточнить перевод»");
  must(word() === 0, "запрос к ИИ ушёл без нажатия «Уточнить перевод»");
  await evalIn(W, `(() => { const m = ${btn}; m.click(); m.click(); })()`);
  const exact = "give up | сдаться | Большинство сдалось бы после первой зимы.";
  must(await card(exact), "«Уточнить перевод» не уточнила: " + (await now()));
  must(await evalIn(W, `${R}.querySelector('.card .nt').textContent === "<b>идиома</b>" && !${R}.querySelector('.card b') && !${btn}`), "пояснение вставлено не текстом или кнопка осталась");
  must(word() === 1 && log.word[0].word === "give up" && /Hello there.*But I didn't/.test(log.word[0].text) && !log.ai.some((x) => /give up/.test(x.body)), "запрос «Уточнить перевод»: " + JSON.stringify(log.word));
  await pick("after");
  must(await card("after | [after] | [Most people would give up after the first winter.]"), "после «Уточнить перевод» другое слово: " + (await now()));
  await pick("give", "up");
  must(await card(exact), "уточнённое слово не вспомнилось: " + (await now()));
  must(word() === 1, "повторный щелчок потратил запрос");
  await pick("people");
  must(await until(W, btn, 2000), "нет кнопки у нового слова");
  await evalIn(W, `${btn}.click()`);
  must(await until(W, `/кончились/.test(${R}.querySelector('.card .mr')?.textContent || "")`, 2500), "лимит: нет сообщения — " + (await now()));
  must(await card("people | [people] | [Most people would give up after the first winter.]", 300), "лимит: перевод Chrome пропал — " + (await now()));
  must(await evalIn(W, `${V}.paused && Math.abs(${V}.currentTime - ${at}) < 0.05`), "щелчки по словам сдвинули или запустили видео");
  // пока видео грузится, плеер YouTube через миг после паузы сам запускает его снова — окно не поддаётся
  const retry = () => evalIn(W, `${V}.addEventListener("pause", () => setTimeout(() => ${V}.play(), 9), { once: true })`);
  // повтор места: играет фразу и снова встаёт
  await retry();
  await evalIn(W, `${R}.querySelectorAll('.tc')[2].click()`);
  must(await until(W, `!${V}.paused && ${V}.currentTime >= 33 && ${V}.currentTime < 36`, 4000), "щелчок по времени не повторил место");
  must(await until(W, `${V}.paused && ${V}.currentTime >= 37.9 && ${V}.currentTime < 38.7`, 9000), "повтор не остановился в конце фразы: " + (await evalIn(W, `${V}.currentTime`)));
  await sleep(200);
  must((await isOpen()) && (await evalIn(W, `${V}.paused`)), "после повтора окно закрылось или видео пошло само");
  await press("q", "KeyQ", 81);
  must(!(await isOpen()), "Q не закрыл");
  must(await until(W, `!${V}.paused && ${V}.currentTime >= ${at} - 0.2 && ${V}.currentTime < ${at} + 3`, 4000), "видео не пошло дальше с того же места: " + (await evalIn(W, `${V}.currentTime`)));
  // стояло на паузе — Esc оставляет на паузе
  await stand(34);
  await press("q", "KeyQ", 81);
  must(await isOpen(), "Q на паузе не открыл");
  await evalIn(W, `${R}.querySelectorAll('.tc')[1].click()`);
  must(await until(W, `!${V}.paused`, 3000), "повтор с паузы не начался");
  await retry();
  await press("Escape", "Escape", 27);
  await sleep(300);
  must(!(await isOpen()) && (await evalIn(W, `${V}.paused && Math.abs(${V}.currentTime - 34) < 0.3`)), "Esc: не закрыл или сдвинул видео");
  // в поле ввода Q — это буква
  await evalIn(W, "(() => { const i = document.createElement('input'); i.id = 'e2e-q'; document.body.append(i); i.focus(); })()");
  await press("q", "KeyQ", 81);
  must(!(await isOpen()), "Q в поле ввода открыл перевод");
  await evalIn(W, "document.getElementById('e2e-q').remove()");
  await stand(1);
  await press("q", "KeyQ", 81);
  must(!(await isOpen()) && (await evalIn(W, `!${R}.querySelector('.flash').hidden`)), "до первой фразы — нет сообщения");
  await stand(39); // дальше окно открывают во весь экран — там нужна фраза
  return "слово, два слова, «Уточнить перевод», повтор места, Q и Esc";
}, () => b.send("Runtime.evaluate", { expression: "globalThis.__ytcsLookup?.close({ resume: false }); globalThis.__ytcsGetTranscript = globalThis.__was || globalThis.__ytcsGetTranscript", contextId: extCtx.get(W) }, W));

// Chrome без окна сам на Esc не реагирует — проверяем то, что делает расширение: первый Esc
// закрывает окно (и не выходит, пока клавишу держат), следующий выходит из полного экрана
await step("Esc во весь экран: сначала окно, потом полный экран (escape.js)", async () => {
  const esc = async (repeat = 0) => {
    for (let i = 0; i <= repeat; i++) await b.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, autoRepeat: i > 0 }, W);
    await b.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }, W);
    await sleep(300);
  };
  const fs = () => evalIn(W, "Boolean(document.fullscreenElement)");
  const enter = async () => {
    await b.send("Runtime.evaluate", { expression: "document.getElementById('movie_player').requestFullscreen()", userGesture: true, awaitPromise: true }, W);
    must(await until(W, "Boolean(document.fullscreenElement)", 3000), "полный экран не включился");
    await sleep(300);
  };
  const windows = [
    ["поиск по речи", "globalThis.__ytcsSpeech.open()", "globalThis.__ytcsSpeech.isOpen()"],
    ["перевод слова", "globalThis.__ytcsLookup.open()", "globalThis.__ytcsLookup.isOpen()"],
    ["меню расширения", "document.querySelector('#movie_player .ytcs-btn').click()", "Boolean(document.querySelector('.ytcs-menu.open'))"],
    ["окно клипа", "document.querySelector('#movie_player .ytcs-clipbtn').click()", "Boolean(document.getElementById('ytcs-clip'))"],
    ["заметка", "globalThis.__ytcsNotes.open()", "Boolean(document.getElementById('ytcs-note-editor')?.shadowRoot.querySelector('.ed.show'))"],
  ];
  const ext = async (expression) => (await b.send("Runtime.evaluate", { expression, contextId: extCtx.get(W), returnByValue: true }, W)).result?.value;
  await enter();
  for (const [name, open, isOpen] of windows) {
    await ext(open);
    for (let i = 0; i < 30 && !(await ext(isOpen)); i++) await sleep(100);
    must(await ext(isOpen), `${name}: не открылось во весь экран`);
    await sleep(200);
    await esc(4);
    must(!(await ext(isOpen)), `${name}: Esc не закрыл`);
    must(await fs(), `${name}: Esc закрыл, но и вышел из полного экрана`);
  }
  await esc();
  must(!(await fs()), "Esc без открытых окон не вышел из полного экрана");
  await evalIn(W, "document.querySelector('#movie_player video').pause()");
  return windows.map(([n]) => n).join(", ");
});

await step("повтор отрезка A–B (abloop.js)", async () => {
  const V = "document.querySelector('#movie_player video')";
  const press = async (key, code, vk) => {
    await b.send("Input.dispatchKeyEvent", { type: "keyDown", key, code, windowsVirtualKeyCode: vk, text: key.length === 1 ? key : undefined }, W);
    await b.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: vk }, W);
  };
  const at = async (t) => {
    await evalIn(W, `(() => { const v = ${V}; v.pause(); v.currentTime = ${t}; })()`);
    must(await until(W, `Math.abs(${V}.currentTime - ${t}) < 0.3 && !${V}.seeking`, 4000), `видео не встало на ${t} с (стоит на ${await evalIn(W, V + ".currentTime")})`);
  };
  // resume.js после F5 ещё 4 с возвращает видео на место из истории — ждём, пока отпустит
  await sleep(3000);
  // A на 20 с, B на 23 с — видео сразу возвращается к 20 с
  await at(20);
  await press("a", "KeyA", 65);
  await at(23);
  await press("b", "KeyB", 66);
  must(await until(W, `Math.abs(${V}.currentTime - 20) < 0.5`, 3000), `после B видео не вернулось к началу отрезка: ${await evalIn(W, V + ".currentTime")}`);
  const pill = await until(W, "document.getElementById('ytcs-abloop-notice')?.shadowRoot.querySelector('.n.show .txt')?.textContent", 3000);
  must(pill === "Повтор 0:20–0:23", `плашка: «${pill}»`);
  const band = await until(W, "document.getElementById('ytcs-abloop-marks')?.shadowRoot.querySelector('.band:not([hidden])')?.style.left", 3000);
  must(band, "на полосе прогресса нет отрезка");
  // играет: крутится внутри 20–23 с и хотя бы раз возвращается к началу
  await evalIn(W, `${V}.play().then(() => true, () => false)`);
  const seen = await evalIn(W, `new Promise((res) => { const v = ${V}; const ts = []; const id = setInterval(() => ts.push(v.currentTime), 100);
    setTimeout(() => { clearInterval(id); v.pause(); res(ts); }, 5000); })`);
  const out = seen.filter((t) => t < 19.8 || t > 23.25);
  const wraps = seen.filter((t, i) => i && t < seen[i - 1] - 1).length;
  must(!out.length, `вышло за отрезок: ${out.map((t) => t.toFixed(2)).join(", ")}`);
  must(wraps >= 1, `за 5 с ни разу не вернулось к началу (время: ${seen[0]?.toFixed(1)}…${seen.at(-1)?.toFixed(1)})`);
  // Esc при открытом своём меню плеера (правый щелчок) закрывает только меню — повтор остаётся
  await rightClick(W, V);
  must(await until(W, ctxMenuOpen, 4000), "правый щелчок по плееру не открыл своё меню");
  await press("Escape", "Escape", 27);
  await sleep(300);
  must(!(await evalIn(W, ctxMenuOpen)), "Esc не закрыл своё меню плеера");
  must(await evalIn(W, "Boolean(document.getElementById('ytcs-abloop-marks')?.isConnected)"), "Esc при открытом меню плеера снял повтор A–B");
  // Esc — снять: ни плашки, ни отметок
  await press("Escape", "Escape", 27);
  const off = await until(W, "!document.getElementById('ytcs-abloop-marks')?.isConnected && !document.getElementById('ytcs-abloop-notice')?.shadowRoot.querySelector('.n.show')", 3000);
  must(off, "Esc не снял повтор");
  return `кругов за 5 с: ${wraps}, плашка «${pill}»`;
});

// Свёрнутое предложение «Пропустить» (стрелка у левого края) стоит на месте, когда YouTube
// прячет и показывает панель плеера, — иначе оно убегает из-под курсора
await step("свёрнутая плашка «Пропустить» не скачет и нажимается", async () => {
  const V = "document.querySelector('#movie_player video')";
  const R = "document.getElementById('ytcs-sb-notice')?.shadowRoot";
  // у плеера стенда внутренность прокручивается, когда тест ищет в нём кнопку; у настоящего — нет
  const noScroll = (on) => evalIn(W, `(() => { const p = document.getElementById('movie_player'); p.scrollTop = 0; p.style.overflow = ${on} ? 'clip' : ''; })()`);
  await noScroll(true);
  await evalIn(W, `(() => { const v = ${V}; v.currentTime = 255; return v.play().then(() => true, () => false); })()`);
  must(await until(W, `${R}?.querySelector('.n.show .act')?.textContent === 'Пропустить'`, 5000), "предложение не появилось");
  await evalIn(W, `${V}.pause()`);
  await sleep(400);
  await click(W, `${R}.querySelector('.x')`);
  must(await until(W, `${R}.querySelector('.tab.show')`, 2000), "✕ не свернул предложение в стрелку");
  await sleep(700);
  const top = () => evalIn(W, `${R}.querySelector('.tab').getBoundingClientRect().top`);
  const hide = (on) => evalIn(W, `document.getElementById('movie_player').classList.toggle('ytp-autohide', ${on})`);
  const ys = [];
  await setX({ xMouseUi: false }); // панель показываем и прячем сами
  await sleep(200);
  for (const on of [true, false, true]) {
    await hide(on);
    await sleep(400);
    ys.push(await top());
  }
  await setX({ xMouseUi: true });
  must(new Set(ys).size === 1, `стрелка скачет: ${ys.join(" → ")}`);
  await click(W, `${R}.querySelector('.tab')`);
  must(await until(W, `!${R}.querySelector('.n.away') && ${R}.querySelector('.n.show')`, 2000), "щелчок по стрелке не вернул предложение");
  await sleep(400);
  await click(W, `${R}.querySelector('.act')`);
  must(await until(W, `Math.abs(${V}.currentTime - 280) < 1.5`, 3000), `«Пропустить» не перемотал: ${await evalIn(W, V + ".currentTime")}`);
  // то же клавишей Enter — и когда фокус остался на кнопке плеера после щелчка мышью
  await evalIn(W, `(() => { const v = ${V}; v.currentTime = 200; return v.play().then(() => true, () => false); })()`);
  await sleep(600);
  await evalIn(W, `(() => { ${V}.currentTime = 255; })()`);
  must(await until(W, `${R}.querySelector('.n.show:not(.away) .act')?.textContent === 'Пропустить'`, 5000), "предложение не появилось второй раз");
  await evalIn(W, `${V}.pause()`);
  await evalIn(W, "document.querySelector('#movie_player .ytcs-btn').focus()"); // как после щелчка мышью по кнопке плеера
  for (const type of ["keyDown", "keyUp"]) await b.send("Input.dispatchKeyEvent", { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: type === "keyDown" ? "\r" : undefined }, W);
  must(await until(W, `Math.abs(${V}.currentTime - 280) < 1.5`, 3000), `Enter не пропустил вставку: ${await evalIn(W, V + ".currentTime")}`);
  await hide(false);
  await noScroll(false);
  await evalIn(W, `${V}.pause()`);
  return `высота ${ys[0]} при любой панели, «Пропустить» и Enter → 4:40`;
});

// «Не запускать видео само»: щелчок запускает видео и на занятой странице (событие play
// приходит через две секунды), и если щелчок достался анимации перехода YouTube (<html>);
// без щелчка видео стоит, а начатое не гаснет от перехода без цели.
await step("«Не запускать видео само»: щелчок запускает с первого раза", async () => {
  await setX({ noAutoplay: true });
  const { sid, targetId } = await openTab(watchUrl);
  const V = "document.querySelector('#movie_player video')";
  const wait = (ms) => `new Promise((r) => setTimeout(r, ${ms}))`;
  const fresh = async () => {
    await evalIn(sid, "sessionStorage.removeItem('ytcs:paused'); window.__old = 1");
    await b.send("Page.navigate", { url: watchUrl }, sid);
    must(await until(sid, `!window.__old && document.readyState === 'complete' && ${V}?.readyState > 0`, 10000), "видео не загрузилось");
    // YouTube: сам просит играть, а по щелчку в плеер — запускает
    return evalIn(sid, `(async () => { const p = document.getElementById("movie_player"), v = ${V}; v.muted = true;
      p.addEventListener("click", () => { p.playVideo(); for (const z = performance.now(); window.__busy && performance.now() - z < 1800; ); });
      p.playVideo(); await ${wait(300)}; return !v.paused; })()`);
  };
  const press = async () => {
    const c = await centerOf(sid, V);
    await mouse(sid, "mousePressed", c);
    await mouse(sid, "mouseReleased", c);
  };
  try {
    must(!(await fresh()), "видео запустилось само");
    await evalIn(sid, "window.__busy = true");
    await press();
    await sleep(2300);
    must(await evalIn(sid, `!${V}.paused`), "страница была занята — щелчок не запустил видео");
    await evalIn(sid, "window.dispatchEvent(new CustomEvent('yt-navigate-start')); window.dispatchEvent(new CustomEvent('yt-navigate-finish'))");
    await sleep(400);
    must(await evalIn(sid, `!${V}.paused`), "переход без цели остановил начатое видео");
    // ушли на главную и вернулись: играет в мини-плеере — играет и дальше; стояло на паузе — само не стартует
    const trip = (away) => evalIn(sid, `(async () => { const v = ${V}, p = document.getElementById("movie_player"), here = location.pathname + location.search;
      const go = async (url) => { window.dispatchEvent(new CustomEvent("yt-navigate-start", { detail: { url } })); history.pushState({}, "", url); await ${wait(50)}; window.dispatchEvent(new CustomEvent("yt-navigate-finish")); await ${wait(150)}; };
      await go("/"); ${away}; await ${wait(100)}; await go(here); p.playVideo(); await ${wait(400)}; return !v.paused; })()`);
    must(await trip(""), "развернули мини-плеер — видео остановилось");
    must(!(await trip("v.pause()")), "вернулись к видео, которое стояло на паузе, — запустилось само");
    must(!(await fresh()), "видео запустилось само (второй раз)");
    await evalIn(sid, "document.body.style.pointerEvents = 'none'; for (const e of document.body.querySelectorAll('*')) e.style.pointerEvents = 'none'");
    await press();
    await sleep(500);
    must(await evalIn(sid, `${V}.paused`), "запустилось раньше, чем кончилась анимация");
    await evalIn(sid, "document.body.style.pointerEvents = ''; for (const e of document.body.querySelectorAll('*')) e.style.pointerEvents = ''");
    must(await until(sid, `!${V}.paused`, 3000), "щелчок во время анимации пропал");
  } finally {
    await setX({ noAutoplay: false });
    await b.send("Target.closeTarget", { targetId });
  }
  return "занятая страница, анимация, переход без цели";
});

await step("выключенные функции: нет ни в меню, ни на клавишах", async () => {
  const keys = ["[data-act=note]", "[data-act=ab]", "[data-toggle=channelVolume]", "[data-toggle=audioOnlyChannels]"];
  const hidden = async () => {
    await evalIn(W, "document.querySelector('#movie_player .ytcs-btn').click()");
    await until(W, "Boolean(document.querySelector('.ytcs-menu.open'))", 3000);
    const r = await evalIn(W, `[...${JSON.stringify(keys)}.map((s) => document.querySelector('.ytcs-menu ' + s).hidden), document.querySelector('[data-pane-open=tools] .ytcs-label').textContent]`);
    await evalIn(W, "document.querySelector('#movie_player .ytcs-btn').click()");
    return r.join();
  };
  const press = async (key, code, vk) => {
    for (const type of ["rawKeyDown", "keyUp"]) await b.send("Input.dispatchKeyEvent", { type, key, code, windowsVirtualKeyCode: vk }, W);
    await sleep(300);
  };
  await setX({ xNotes: false, xAb: false, channelVolume: false, audioOnlyChannels: false });
  await sleep(300);
  const off = await hidden();
  await press("n", "KeyN", 78);
  await press("a", "KeyA", 65);
  const quiet = await evalIn(W, "!document.getElementById('ytcs-note-editor')?.shadowRoot?.querySelector('.ed.show') && !document.getElementById('ytcs-abloop-notice')?.shadowRoot.querySelector('.n.show')");
  await setX({ xNotes: true, xAb: true, channelVolume: true, audioOnlyChannels: true });
  await sleep(300);
  const on = await hidden();
  must(off === "true,true,true,true,Таймер и звук", `выключены, а в меню: ${off}`);
  must(quiet, "клавиши N и A работают у выключенных функций");
  const row = await evalIn(W, "[...document.querySelectorAll('.ytcs-quick .ytcs-label')].map((x) => x.textContent).join() + '|' + document.querySelector('.ytcs-menu [data-act=note]').closest('.ytcs-pane').dataset.pane");
  must(row === "Сводка,Библиотека,В очередь,В плейлист|video", `верхний ряд меню: ${row}`);
  must(on === "false,false,false,false,Таймер, повтор, звук", `включили обратно, а в меню: ${on}`);
  return "заметки, повтор, звук по каналам";
});

await step("«Быстрый доступ»: кнопки меню и полосы добавляются, убираются и запоминаются", async () => {
  const M = "document.querySelector('.ytcs-menu')";
  const tap = (sel) => evalIn(W, `${M}.querySelector(${JSON.stringify(sel)}).click()`);
  const state = () => evalIn(W, `[...document.querySelectorAll('.ytcs-quick .ytcs-tile:not([hidden])')].map((x) => x.dataset.quick).join() + '|' + [...document.querySelectorAll('#movie_player .ytcs-pbtn:not([hidden])')].map((x) => x.dataset.bar).join()`);
  const saved = async (want) => {
    for (let i = 0; i < 20; i++) {
      const got = await swEval("chrome.storage.local.get('settings').then((o) => JSON.stringify([o.settings.quickMenu || null, o.settings.quickBar || null]))");
      if (got === want) return true;
      await sleep(100);
    }
    return false;
  };
  must((await state()) === "panel,library,defer,playlists|clip,progress", `сначала: ${await state()}`);
  await evalIn(W, "document.querySelector('#movie_player .ytcs-btn').click()");
  await tap('[data-pane-open="player"]');
  await tap('[data-pane-open="tune"]');
  // подряд, без пауз — ни одна отметка не теряется
  await evalIn(W, `for (const [id, w] of [["library", "menu"], ["frameshot", "menu"], ["note", "menu"], ["clip", "bar"], ["playlists", "bar"]]) ${M}.querySelector('[data-tune="' + id + '"] [data-where="' + w + '"]').click()`);
  const want = "panel,defer,playlists,frameshot,note|progress,playlists";
  must((await state()) === want, `отметили: ${await state()}`);
  must(await saved('[["panel","defer","playlists","frameshot","note"],["progress","playlists"]]'), "не записалось");
  await sleep(400);
  must((await state()) === want, `после записи: ${await state()}`);
  await evalIn(W, "document.querySelector('#movie_player .ytcs-btn').click()");
  // кнопка на полосе работает
  await click(W, "document.querySelector('#movie_player .ytcs-pbtn[data-bar=playlists]')");
  must(await until(W, "document.getElementById('ytcs-playlists')", 5000), "«В плейлист» на полосе не открыла окно");
  for (const type of ["rawKeyDown", "keyUp"]) await b.send("Input.dispatchKeyEvent", { type, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }, W);
  await until(W, "!document.getElementById('ytcs-playlists')", 5000);
  await tap("[data-tune-reset]");
  must((await state()) === "panel,library,defer,playlists|clip,progress", `вернули: ${await state()}`);
  must(await saved("[null,null]"), "сброс не записался");
  return "добавили, убрали, вернули";
});

// ---------- родное окно YouTube «Выберите плейлист» ----------
// окно — как у YouTube (номера плейлистов в данных элементов), каталог — из двух плейлистов с видео канала
await step("«Выберите плейлист»: подходящие — сверху, при поиске — обычный список", async () => {
  await swEval(`new Promise((ok, no) => { const r = indexedDB.open("ytcs-library", 1); r.onupgradeneeded = () => r.result.createObjectStore("kv"); r.onerror = () => no(r.error);
    r.onsuccess = () => { const tx = r.result.transaction("kv", "readwrite"); const v = (id, title, channel, pl) => ({ id, title, channel, in: [[pl, 0, ""]] });
      tx.objectStore("kv").put({ at: 1, playlists: [1, 2, 3, 4, 5, 6, 7].map((n) => ({ id: "PLe2e" + n, title: "Список " + n })), videos: [
        ...["a", "b", "c", "d"].map((x) => v("fit5" + x, "Видео " + x, ${JSON.stringify(VIDEO.channel)}, "PLe2e5")), v("fit1a", "Другое", "Чужой канал", "PLe2e1"), v("fit2a", "Ещё", "Чужой канал", "PLe2e2")] }, "catalog");
      tx.oncomplete = () => { r.result.close(); ok(1); }; tx.onerror = () => no(tx.error); }; })`);
  await evalIn(W, `(() => {
    const pop = document.createElement("ytd-popup-container"); pop.id = "e2e-pop"; pop.style.cssText = "display:block;position:fixed;left:20px;top:80px;width:400px;z-index:9999;background:#222";
    pop.innerHTML = '<yt-contextual-sheet-layout style="display:flex;flex-direction:column"><div class="ytContextualSheetLayoutContentContainer" style="height:220px;overflow:auto"><yt-list-view-model style="display:flex;flex-direction:column"></yt-list-view-model></div></yt-contextual-sheet-layout>';
    const list = pop.querySelector("yt-list-view-model");
    for (let n = 1; n <= 7; n++) {
      const it = document.createElement("toggleable-list-item-view-model"); it.style.display = "block";
      it.innerHTML = '<yt-collection-thumbnail-view-model></yt-collection-thumbnail-view-model><span class="ytListItemViewModelTitle">Список ' + n + '</span><br><span class="ytListItemViewModelSubtitle">Ограниченный доступ</span>';
      const side = (k) => ({ listItemViewModel: { rendererContext: { commandContext: { onTap: { parallelCommand: { commands: [{ innertubeCommand: { playlistEditEndpoint: { playlistId: "PLe2e" + n, actions: [{ [k]: ${JSON.stringify(VIDEO.id)} }] } } }] } } } } } });
      it.data = { defaultListItem: side("addedVideoId"), toggledListItem: side("removedVideoId") };
      list.append(it);
    }
    document.body.append(pop);
    const b = document.createElement("button"); document.body.append(b); b.click(); b.remove();
  })()`);
  const order = "[...document.querySelectorAll('#e2e-pop toggleable-list-item-view-model')].filter((x) => x.getClientRects().length).sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top).map((x) => x.getAttribute('data-ytcs-pl').slice(-1)).join('')";
  must(await until(W, "document.querySelector('#e2e-pop .ytcs-plq-fit [data-ytcs-fit]')", 6000), "«Подходит» не появилось");
  const first = await evalIn(W, order);
  must(first === "5123467", `порядок строк: ${first}`);
  const why = await evalIn(W, "[...document.querySelectorAll('#e2e-pop [data-ytcs-sec]')].map((x) => x.getAttribute('data-ytcs-sec') + ' ' + x.style.getPropertyValue('--ytcs-why')).sort().join(' | ')");
  must(/Подходит "4 видео этого канала"/.test(why) && /Все плейлисты/.test(why), `подписи: ${why}`);
  const type = (t) => evalIn(W, `(() => { const i = document.querySelector('#e2e-pop .ytcs-plq input'); i.value = ${JSON.stringify(t)}; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await type("список");
  const found = await evalIn(W, order);
  must(found === "1234567", `при поиске порядок: ${found}`);
  // «наруто» по-русски → плейлист NARUTO; и он же — набранный в другой раскладке капсом
  const nameIt = (t) => evalIn(W, `document.querySelectorAll('#e2e-pop toggleable-list-item-view-model .ytListItemViewModelTitle')[2].textContent = ${JSON.stringify(t)}`);
  await nameIt("NARUTO");
  for (const q of ["Наруто", "ТФКГЕЩ", "нару"]) {
    await type(q);
    const got = await evalIn(W, order);
    must(got === "3", `«${q}» → «${got}»`);
  }
  await nameIt("Список 3");
  await type("");
  must((await evalIn(W, order)) === "5123467", "поиск стёрли — «Подходит» не вернулось");
  // видео уже лежит в 7-м — он в самом верху, отдельным разделом; убрали прямо здесь — строка остаётся на месте
  await evalIn(W, "document.querySelectorAll('#e2e-pop toggleable-list-item-view-model').forEach((x) => { const i = document.createElement('i'); i.setAttribute('aria-pressed', 'false'); x.append(i); })");
  const press = (n, on) => evalIn(W, `document.querySelectorAll('#e2e-pop toggleable-list-item-view-model')[${n - 1}].querySelector('i').setAttribute('aria-pressed', '${on}')`);
  await press(7, true);
  must(await until(W, `(${order}) === '7512346'`, 3000), `уже добавленный не сверху: ${await evalIn(W, order)}`);
  const secs = await evalIn(W, "[...document.querySelectorAll('#e2e-pop [data-ytcs-sec]')].map((x) => x.getAttribute('data-ytcs-sec') + ' ' + x.getAttribute('data-ytcs-pl').slice(-1)).sort().join(', ')");
  must(secs === "Все плейлисты 1, Подходит 5, Уже добавлено 7", `разделы: ${secs}`);
  await evalIn(W, "document.querySelectorAll('#e2e-pop toggleable-list-item-view-model')[6].querySelector('.ytListItemViewModelTitle').click()");
  await press(7, false);
  await sleep(200);
  must((await evalIn(W, order)) === "7512346", `строка уехала после щелчка: ${await evalIn(W, order)}`);
  // «Какие плейлисты предлагать»: сняли галочку — плейлиста нет в «Подходит», порядок обычный
  const D = "document.getElementById('ytcs-playlists')?.shadowRoot";
  await evalIn(W, "(() => { document.cookie = 'SAPISID=e2e; path=/'; document.querySelector('#e2e-pop .ytcs-plq button').click(); })()"); // «вход в аккаунт» — только на этот шаг
  must(await until(W, `${D}?.querySelectorAll('.row').length === 7 && ${D}.querySelector('h2').textContent === 'Какие плейлисты предлагать'`, 8000), `окно выбора не открылось: ${await evalIn(W, `${D}?.querySelector('.list')?.textContent`)}`);
  // под окном открыто меню YouTube, и он гасит прокрутку всюду, кроме него — наш список всё равно крутится
  const at = await evalIn(W, `(() => { const m = document.createElement('tp-yt-iron-dropdown'); m.id = 'e2e-lock'; m.style.cssText = 'display:block;position:fixed;right:0;bottom:0;width:20px;height:20px';
    document.body.append(m); window.__lock = (e) => e.composedPath().includes(m) || e.preventDefault(); document.addEventListener('wheel', window.__lock, { capture: true, passive: false });
    const l = ${D}.querySelector('.list'); l.style.maxHeight = '150px'; const r = l.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + 60 }; })()`);
  await b.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: at.x, y: at.y, deltaX: 0, deltaY: 80 }, W);
  const rolled = await until(W, `${D}.querySelector('.list').scrollTop > 0`, 3000);
  await evalIn(W, `(() => { document.removeEventListener('wheel', window.__lock, { capture: true }); document.getElementById('e2e-lock').remove(); const l = ${D}.querySelector('.list'); l.style.maxHeight = ''; l.scrollTop = 0; })()`);
  must(rolled, "список не прокручивается, пока под ним открыто меню YouTube");
  await evalIn(W, `${D}.querySelector('.row[data-id=PLe2e5]').click()`);
  must((await evalIn(W, `${D}.querySelector('.info').textContent`)) === "Предлагаются 6 из 7", "счётчик не поменялся");
  await evalIn(W, `${D}.querySelector('.go').click()`);
  must(await until(W, `!${D} && document.querySelectorAll('#e2e-pop [data-ytcs-fit]').length === 0`, 5000), "«Готово»: окно не закрылось или плейлист всё ещё предлагается");
  must((await evalIn(W, order)) === "1234567", `без подсказки порядок: ${await evalIn(W, order)}`);
  must(JSON.stringify(await swEval("chrome.storage.local.get('plNoFit').then((r) => r.plNoFit)")) === '["PLe2e5"]', "выбор не сохранился");
  await swEval("chrome.storage.local.remove('plNoFit').then(() => 1)");
  await evalIn(W, "void (document.cookie = 'SAPISID=; path=/; max-age=0')");
  // Shorts: номера плейлиста в данных нет — узнаём по названию; два одинаковых названия — не угадываем
  const again = async (twin) => {
    await evalIn(W, `(() => { const p = document.getElementById("e2e-pop"); p.style.display = "none"; })()`);
    await until(W, "!document.querySelector('#e2e-pop .ytcs-plq')", 3000);
    await evalIn(W, `(() => { const p = document.getElementById("e2e-pop"); p.style.display = "block";
      [...p.querySelectorAll("toggleable-list-item-view-model")].forEach((it, i) => {
        it.data = { defaultListItem: { listItemViewModel: { rendererContext: { commandContext: { onTap: { parallelCommand: { commands: [{ innertubeCommand: { feedbackEndpoint: { contentId: ${JSON.stringify(VIDEO.id)} } } }] } } } } } } };
        it.querySelector(".ytListItemViewModelTitle").textContent = "Список " + (${twin} && i === 6 ? 5 : i + 1); });
      const b = document.createElement("button"); document.body.append(b); b.click(); b.remove(); })()`);
    await until(W, "document.querySelector('#e2e-pop .ytcs-plq')", 5000);
  };
  await again(false);
  must(await until(W, "document.querySelector('#e2e-pop .ytcs-plq-fit [data-ytcs-fit] .ytListItemViewModelTitle')?.textContent === 'Список 5'", 4000), "Shorts: плейлист не узнан по названию");
  await again(true);
  await sleep(600);
  must((await evalIn(W, "document.querySelectorAll('#e2e-pop [data-ytcs-fit]').length")) === 0, "два одинаковых названия — а плейлист выбран");
  // выбрали плейлист — окно не закрывается; не сохранилось — отметка возвращается; щелчок мимо строк закрывает как обычно
  const stay = await evalIn(W, `(async () => {
    const pop = document.getElementById("e2e-pop"), it = pop.querySelector("toggleable-list-item-view-model"), out = {};
    let closed = 0, own = 0;
    pop.polymerController = { closeSheet: () => closed++ };
    it.addEventListener("click", (e) => e.target === it && own++);
    const wait = () => new Promise((r) => setTimeout(r, 400));
    const pick = async (q) => { it.querySelector(".ytListItemViewModelTitle").click(); pop.polymerController.closeSheet(); await fetch("/youtubei/v1/browse/edit_playlist" + q, { method: "POST", body: "{}" }); await wait(); return closed + ":" + own; };
    out.before = await pick("");
    const j = await (await fetch("/youtubei/v1/get_panel?e2e=playlists", { method: "POST", body: "{}" })).json();
    out.cmd = JSON.stringify(j.items.map((x) => x.toggleableListItemViewModel.rendererContext?.commandContext?.onTap || null));
    out.pick = await pick("");
    out.fail = await pick("?fail=1");
    document.body.click(); pop.polymerController.closeSheet();
    out.other = closed + ":" + own;
    return JSON.stringify(out);
  })()`);
  must(stay === JSON.stringify({ before: "1:0", cmd: '[{"serialCommand":{"commands":[{}]}},null]', pick: "1:0", fail: "1:1", other: "2:1" }), `окно после выбора: ${stay}`);
  await evalIn(W, "document.getElementById('e2e-pop').remove()");
  // заголовок вкладки испорчен — в шапке окна всё равно название со страницы
  const ext = async (expression) => (await b.send("Runtime.evaluate", { expression, contextId: extCtx.get(W), returnByValue: true }, W)).result?.value;
  const tab = await evalIn(W, "(() => { const t = document.title; document.title = 'How How How How - YouTube'; return t; })()");
  await ext(`void globalThis.__ytcsPlaylists.open({ videoId: ${JSON.stringify(VIDEO.id)} })`);
  const named = await until(W, `${D}?.querySelector('.sub').textContent`, 3000);
  const h1 = await evalIn(W, "document.querySelector('ytd-watch-metadata h1').textContent.trim()");
  await ext("globalThis.__ytcsPlaylists.close()");
  await until(W, `!${D}`, 3000);
  await evalIn(W, `void (document.title = ${JSON.stringify(tab)})`);
  must(named === h1, `в шапке окна «${named}», а не название видео «${h1}»`);
  return why;
});

// ---------- Shorts ----------
// наша «Сохранить» — вместо родной (та сразу кладёт в «Saved Shorts»), и колонка — справа от ролика, а не на нём (в обеих раскладках YouTube)
const shortsTab = await openTab(`https://www.youtube.com/shorts/${VIDEO.id}`);
await step("Shorts: колонка кнопок рядом с роликом, а не на нём", async () => {
  const Z = shortsTab.sid;
  must(await until(Z, "document.getElementById('ytcs-shorts-css')", 8000), "окно плейлистов на Shorts не подгрузилось");
  // в колонку YouTube ничего не вставляем: чужой элемент ломал её при листании
  must((await evalIn(Z, "document.querySelectorAll('reel-action-bar-view-model [class*=ytcs]').length")) === 0, "в колонке YouTube есть наш элемент");
  // щелчок по родной «Сохранить» до YouTube не доходит — открывается наше окно; уже сохранён ею — доходит
  await evalIn(Z, "(window.__native = 0, document.querySelector('reel-action-bar-view-model > toggle-button-view-model button').addEventListener('click', () => window.__native++))");
  const press = async () => {
    const [x, y] = await evalIn(Z, "(() => { const r = document.querySelector('reel-action-bar-view-model > toggle-button-view-model button').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()");
    for (const type of ["mousePressed", "mouseReleased"]) await b.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 }, Z);
  };
  await press();
  must(await until(Z, "document.getElementById('ytcs-playlists')", 5000), "щелчок по «Сохранить» не открыл окно плейлистов");
  must((await evalIn(Z, "window.__native")) === 0, "щелчок дошёл до YouTube — ролик попал бы в Saved Shorts");
  for (const type of ["rawKeyDown", "keyUp"]) await b.send("Input.dispatchKeyEvent", { type, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }, Z);
  must(await until(Z, "!document.getElementById('ytcs-playlists')", 5000), "окно не закрылось");
  await evalIn(Z, "document.querySelector('toggle-button-view-model button').setAttribute('aria-pressed', 'true')");
  await press();
  must((await until(Z, "window.__native", 2000)) === 1, "уже сохранённый: щелчок не дошёл до YouTube");
  const gap = () => evalIn(Z, "Math.round(document.querySelector('reel-action-bar-view-model').getBoundingClientRect().left - document.querySelector('ytd-shorts > i').getBoundingClientRect().right)");
  const wide = await gap();
  must(wide >= 0, `широкое окно: колонка на ролике (${wide} px)`);
  await evalIn(Z, "document.querySelector('yt-reel-player-overlay-view-model').className = 'ytReelPlayerOverlayViewModelHostExtractActionBar old'");
  const narrow = await gap();
  must(narrow >= 0, `узкое окно: колонка на ролике (${narrow} px)`);
  // открыли комментарии: подписи — слева от ролика; закрыли — как было; окно комментариев поверх ролика — не трогаем
  const meta = () => evalIn(Z, "(() => { const m = document.querySelector('.ytReelPlayerOverlayViewModelMetadataContainer').getBoundingClientRect(), v = document.getElementById('shorts-player').getBoundingClientRect(); return [document.documentElement.dataset.ytcsSmeta || '', m.right <= v.left].join(); })()");
  await evalIn(Z, `(() => {
    const h = document.querySelector("ytd-shorts");
    // как у YouTube: ролик и панель едут переходом right .3s linear
    h.insertAdjacentHTML("beforeend", \`<style>
      #shorts-inner-container { position: fixed; left: 0; top: 60px; width: 100vw; height: 500px; } #shorts-inner-container > div { position: relative; }
      #e2e-reel { position: relative; margin-left: 450px; width: 370px; height: 500px; right: 0; transition: right .3s linear; }
      #e2e-reel > reel-action-bar-view-model { position: absolute !important; inset: 0 auto auto var(--e2e-bar, 386px) !important; width: 60px; }
      #anchored-panel { position: fixed; top: 60px; width: 300px; height: 500px; right: -310px; transition: right .3s linear; }
      ytd-shorts[is-watch-while-mode] #e2e-reel { right: 100px; } ytd-shorts[is-watch-while-mode] #anchored-panel { right: calc(100vw - 1200px); }
    </style><div id="shorts-inner-container"><div><div id="e2e-reel"></div></div></div><div id="anchored-panel"></div>\`);
    const over = document.querySelector(".ytReelPlayerOverlayViewModelMetadataContainer").parentElement;
    over.style.cssText = "position:absolute;left:0!important;top:0;width:442px;height:500px";
    document.getElementById("e2e-reel").append(over, document.querySelector("reel-action-bar-view-model"));
    over.insertAdjacentHTML("afterend", '<div id="shorts-player" style="position:absolute;inset:0"></div>');
    window.__move = () => new Promise((done) => {
      const F = [], t0 = performance.now(), ch = new MessageChannel(); // замер — сразу после отрисовки кадра
      ch.port1.onmessage = () => {
        F.push([Math.round(document.getElementById("shorts-player").getBoundingClientRect().left), +getComputedStyle(document.querySelector(".ytReelPlayerOverlayViewModelMetadataContainer")).opacity]);
        if (performance.now() - t0 < 900) return requestAnimationFrame(() => ch.port2.postMessage(0));
        const dir = Math.sign(F.at(-1)[0] - F[0][0]);
        done({ from: F[0][0], to: F.at(-1)[0], back: Math.max(0, ...F.slice(1).map((f, i) => (F[i][0] - f[0]) * dir)), seen: F.some((f) => f[1] > 0.05 && f[0] !== F[0][0] && f[0] !== F.at(-1)[0]), end: F.at(-1)[1], steps: new Set(F.map((f) => f[0])).size });
      };
      h.toggleAttribute("is-watch-while-mode");
      requestAnimationFrame(() => ch.port2.postMessage(0));
    });
  })()`);
  // пока комментарии выезжают и уезжают, подписей не видно (раньше прыгали), а ролик едет ровно, без откатов
  const ride = () => evalIn(Z, "window.__move()");
  const smooth = (r) => r.back <= 1 && !r.seen && r.end === 1 && r.steps > 3;
  await sleep(200);
  const r1 = await ride();
  const r2 = await ride();
  const r3 = await ride();
  must([r1, r2, r3].every(smooth) && r1.to > 350 && r1.to === r3.to && r2.to === 450, "ролик при открытии и закрытии комментариев: " + JSON.stringify([r1, r2, r3]));
  must((await meta()) === "side,true", `комментарии открыты, подписи: ${await meta()}`);
  // колонка кнопок — посередине между роликом и комментариями
  const mid = () => evalIn(Z, `(() => { const q = (s) => document.querySelector(s).getBoundingClientRect(); const v = q("#shorts-player"), c = q("reel-action-bar-view-model"), p = q("#anchored-panel"); return [c.left - v.right, p.left - c.right].map(Math.round).join(); })()`);
  must((await mid()) === "16,16", `кнопки между роликом и комментариями: ${await mid()}`);
  // листаем: пока новый ролик не заиграл, YouTube держит колонку поверх него — место под неё всё равно остаётся
  await evalIn(Z, "(document.getElementById('e2e-reel').style.setProperty('--e2e-bar', '300px'), document.dispatchEvent(new Event('yt-navigate-finish')))");
  await sleep(500);
  await evalIn(Z, "document.getElementById('e2e-reel').style.removeProperty('--e2e-bar')");
  must((await mid()) === "16,16", `после перелистывания кнопки: ${await mid()}`);
  // листнули, видео ещё грузится: YouTube кнопки прячет — показываем, но только когда в них уже новый ролик
  const early = await evalIn(Z, `(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const o = document.querySelector("yt-reel-player-overlay-view-model"), reel = document.getElementById("e2e-reel"), box = document.getElementById("shorts-inner-container");
    const home = reel.parentElement, was = location.pathname, cls = o.className, HIDE = "ytReelPlayerOverlayViewModelHostHide", out = [];
    document.head.insertAdjacentHTML("beforeend", "<style id=e2e-hide>." + HIDE + " { visibility: hidden; }</style>");
    const seen = () => getComputedStyle(o).visibility === "visible" ? "видно" : "спрятано";
    document.dispatchEvent(new Event("playing"));
    await wait(550);
    const next = document.createElement("div");
    box.append(next);
    o.className = HIDE;
    next.append(reel);
    await wait(120); // адрес YouTube меняет чуть позже
    history.replaceState(null, "", "/shorts/e2eNextOne_");
    await wait(300);
    out.push(seen()); // данные ещё прошлого ролика
    const tag = document.createElement("span");
    tag.textContent = "новый ролик";
    o.append(tag);
    await wait(300);
    out.push(seen());
    o.className = cls; // заиграл
    await wait(100);
    out.push(seen(), o.classList.contains("ytcs-early"));
    tag.remove(); home.append(reel); next.remove(); document.getElementById("e2e-hide").remove();
    history.replaceState(null, "", was);
    return out.join();
  })()`);
  must(early === "спрятано,видно,видно,false", `кнопки, пока грузится видео: ${early}`);
  // «Во весь экран»: рядом с «⋮», нажимает родную F, до ролика щелчок не доходит
  await evalIn(Z, `(() => {
    const v = document.getElementById("shorts-player");
    v.insertAdjacentHTML("afterend", '<div class="player-controls" style="position:absolute;inset:0 0 auto;height:72px;z-index:1"><ytd-shorts-player-controls style="display:block"><div id="right-controls" style="position:absolute;right:16px;top:16px;width:48px;height:48px"></div></ytd-shorts-player-controls></div>');
    window.__f = 0; window.__reel = 0;
    document.addEventListener("keydown", (e) => e.key === "f" && e.keyCode === 70 && window.__f++);
    document.getElementById("e2e-reel").addEventListener("click", () => window.__reel++);
  })()`);
  const spot = await evalIn(Z, "(() => { const r = document.querySelector('#right-controls').getBoundingClientRect(); return [r.left - 32, r.top + 24]; })()");
  await b.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: spot[0], y: spot[1] + 200 }, Z);
  await sleep(150);
  for (const type of ["mousePressed", "mouseReleased"]) await b.send("Input.dispatchMouseEvent", { type, x: spot[0], y: spot[1], button: "left", clickCount: 1 }, Z);
  await sleep(150);
  const fs = await evalIn(Z, "[document.querySelectorAll('.player-controls > .ytcs-sfs').length, window.__f, window.__reel].join()");
  must(fs === "1,1,0", `кнопка «Во весь экран» (кнопок, нажатий F, щелчков по ролику): ${fs}`);
  await evalIn(Z, "document.querySelector('.player-controls').remove()");
  await evalIn(Z, "(document.getElementById('anchored-panel').style.cssText = 'transition: none; right: calc(100vw - 800px)', document.querySelector('ytd-shorts').style.setProperty('--x', '1'))");
  await sleep(600);
  must((await meta()).startsWith(","), "комментарии поверх ролика, а подписи сдвинуты");
  // «Не запускать видео само», ролик ещё не начат: щелчок по нашему окну поверх него — не «играть», по ролику — «играть»
  await setX({ noAutoplay: true });
  await evalIn(Z, `(() => {
    const p = document.getElementById("shorts-player");
    p.innerHTML = "<video></video>";
    p.playVideo = () => (window.__started = (window.__started || 0) + 1);
    document.body.insertAdjacentHTML("beforeend", '<div id="ytcs-e2e" style="position:fixed;left:430px;top:400px;width:200px;height:100px;z-index:9999"></div>');
  })()`);
  const tap = async (x, y) => {
    for (const type of ["mousePressed", "mouseReleased"]) await b.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 }, Z);
    await sleep(250);
    return evalIn(Z, "window.__started || 0");
  };
  try {
    await sleep(200);
    must((await tap(500, 450)) === 0, "щелчок по нашему окну запустил ролик");
    must((await tap(450, 200)) === 1, "щелчок по ролику его не запустил");
  } finally {
    await setX({ noAutoplay: false });
  }
  return `отступ ${wide} и ${narrow} px, комментарии: ролик ${r1.from} → ${r1.to} → ${r2.to}, ${r1.steps} шагов`;
});
await step("Shorts: чужие и незагруженные комментарии заменяются (shorts-main.js)", async () => {
  const Z = shortsTab.sid;
  // панель YouTube: комментарии рисуются из data; оборванный запрос «застревает», пока содержимое не уберут
  await evalIn(Z, `(() => {
    window.ytcfg = { get: (k) => ({ INNERTUBE_CONTEXT: { client: { clientName: "WEB" } } })[k] };
    const host = document.querySelector("ytd-shorts");
    host.insertAdjacentHTML("beforeend", '<div id="anchored-panel" class="e2e-second"><ytd-engagement-panel-section-list-renderer id="e2e-cpanel" target-id="engagement-panel-comments-section" visibility="ENGAGEMENT_PANEL_VISIBILITY_EXPANDED" style="display:block"><b id="contextual-info">407</b><div class="list"></div></ytd-engagement-panel-section-list-renderer></div>');
    const p = document.getElementById("e2e-cpanel");
    let stuck = false, d = {};
    const draw = (id) => (p.querySelector(".list").innerHTML = id ? '<ytd-comment-thread-renderer><a href="/shorts/' + id + '?lc=abc">автор</a></ytd-comment-thread-renderer>' : "");
    Object.defineProperty(p, "data", { get: () => d, set: (v) => { d = v; p.setAttribute("visibility", v.visibility); if (!v.content) return void (stuck = false, draw("")); if (!stuck) draw(v.content.e2e); } });
    window.__cp = { alien: () => draw("vid00000099"), fail: () => (draw(""), (stuck = true)) };
    window.__cp.alien();
  })()`);
  const own = "document.querySelector('#e2e-cpanel a')?.getAttribute('href').includes(location.pathname)";
  must(!(await evalIn(Z, own)), "стенд: комментарии уже свои");
  must(await until(Z, own, 5000), "чужие комментарии остались");
  await evalIn(Z, "window.__cp.fail()");
  must(await until(Z, own, 15000), "пустая панель не загрузилась");
  // после замены приходят два списка: второй стёр бы свежий лайк и задвоил раскрытые ответы
  const lists = () =>
    evalIn(Z, `(async () => {
      const out = [];
      for (const v of [location.pathname.slice(8), "vid00000077", location.pathname.slice(8)])
        out.push(/commentThreadRenderer/.test(await (await fetch("/youtubei/v1/browse?prettyPrint=false&list=" + v, { method: "POST", body: "{}" })).text()) ? 1 : 0);
      return out.join("");
    })()`);
  const now = await lists();
  must(now === "110", `списки сразу после замены: ${now}, а должно быть 110`);
  await sleep(2300);
  const later = await lists();
  must(later === "111", `списки позже (сортировка): ${later}, а должно быть 111`);
  return "чужие → свои, пустая → свои; второй список после замены не проходит, сортировка проходит";
});
await step("Shorts: пробел — пауза, удержание — 2× (shorts.js)", async () => {
  const Z = shortsTab.sid;
  await evalIn(Z, `(async () => {
    const v = document.createElement("video");
    v.id = "e2e-reel-video"; v.muted = true; v.loop = true; v.src = "/e2e/media.wav?d=60"; v.style.cssText = "position:absolute;left:0;top:0;width:200px;height:200px";
    document.querySelectorAll("ytd-shorts video").forEach((x) => x.remove()); // пустое видео стенда
    document.querySelector("ytd-shorts").append(v);
    window.__sp = [];
    for (const t of ["mousedown", "mouseup"]) document.addEventListener(t, (e) => window.__sp.push(t + (e.target === v ? "" : "?")));
    document.addEventListener("keydown", (e) => e.code === "KeyK" && window.__sp.push("K"));
    await v.play();
  })()`);
  must(await until(Z, "document.getElementById('e2e-reel-video').played.length", 5000), "стенд: ролик не играет");
  await evalIn(Z, "document.activeElement?.blur()");
  const key = (type, autoRepeat = false) => b.send("Input.dispatchKeyEvent", { type, key: " ", code: "Space", windowsVirtualKeyCode: 32, autoRepeat }, Z);
  const hold = async (ms) => {
    await evalIn(Z, "void (window.__sp.length = 0)");
    await key("rawKeyDown");
    await sleep(ms);
    await key("rawKeyDown", true);
    await key("keyUp");
    await sleep(200);
    return evalIn(Z, "window.__sp.join()");
  };
  const long = await hold(650);
  must(long === "mousedown,mouseup", `удержание: ${long}`);
  const short = await hold(80);
  must(short === "mousedown,mouseup,K", `короткое нажатие: ${short}`);
  return "удержание не ставит на паузу, короткое ставит";
});
await b.send("Target.closeTarget", { targetId: shortsTab.targetId });

// ---------- главная ----------
const home = await openTab("https://www.youtube.com/");
const H = home.sid;
shotSid = H;
await step("кнопки на обложках главной", async () => {
  const n = await until(H, "document.querySelectorAll('ytd-rich-grid-renderer ytd-rich-item-renderer yt-lockup-view-model').length", 8000);
  must(n >= 3, `в снимке главной нет карточек (${n})`);
  await sleep(600);
  await hover(H, "document.querySelector('ytd-rich-item-renderer yt-lockup-view-model yt-thumbnail-view-model')");
  const va = await until(H, vaButtons, 5000);
  must(va, "при наведении на обложку главной нет кнопок video-actions.js");
  const sel = await until(H, `Boolean(${selHov})`, 3000);
  must(sel, "на главной нет кружка выбора select.js");
  // «Открыть в новой вкладке»: одна вкладка, фоном, с этим видео; очередь не меняется
  must(va.split(",").at(-1) === "tab", `кнопка новой вкладки не последняя: ${va}`);
  const snap = () => swEval(`Promise.all([chrome.tabs.query({}), chrome.storage.local.get("queue")]).then(([t, q]) => ({ ids: t.map((x) => x.id), on: t.filter((x) => x.active).map((x) => x.id).join(), q: (q.queue || []).length }))`);
  const was = await snap();
  const vid = await evalIn(H, "document.querySelector('ytd-rich-item-renderer yt-lockup-view-model a[href*=\"/watch\"]').href.match(/v=([\\w-]{11})/)[1]");
  await evalIn(H, "document.getElementById('ytcs-tldr').shadowRoot.querySelector('[data-va=tab]').click()");
  let fresh = [];
  for (let i = 0; i < 30 && !fresh.length; i++) {
    await sleep(100);
    fresh = await swEval(`chrome.tabs.query({}).then((t) => t.filter((x) => !${JSON.stringify(was.ids)}.includes(x.id)).map((x) => ({ id: x.id, url: x.pendingUrl || x.url })))`);
  }
  const now = await snap();
  await swEval(`chrome.tabs.remove(${JSON.stringify(fresh.map((x) => x.id))})`);
  must(fresh.length === 1 && fresh[0].url.includes(vid) && now.on === was.on && now.q === was.q, `новая вкладка: ${JSON.stringify({ fresh, vid, was, now })}`);
  // Shorts на полке — тоже карточки
  const shorts = await evalIn(H, "document.querySelectorAll('ytm-shorts-lockup-view-model, ytm-shorts-lockup-view-model-v2').length");
  return `карточек ${n}, Shorts ${shorts}, кнопки: ${va}`;
});

await step("предпросмотр Shorts на главной (related-preview-main.js)", async () => {
  await evalIn(H, `(() => { window.__rp = []; window.addEventListener("yt-action", (e) => /video-preview/.test(e.detail.actionName) && window.__rp.push([e.detail.actionName, e.detail.args[0]])); })()`);
  const card = "[...document.querySelectorAll('ytm-shorts-lockup-view-model')].find((x) => x.querySelector(\"a[href*='/shorts/']\") && x.querySelector('yt-thumbnail-view-model, .shortsLockupViewModelHostThumbnailContainer')?.getClientRects().length)";
  const id = await evalIn(H, `${card}?.querySelector("a[href*='/shorts/']").href.match(/shorts\\/([\\w-]{11})/)[1]`);
  must(id, "на главной стенда нет Shorts");
  await hover(H, `${card}.querySelector('yt-thumbnail-view-model, .shortsLockupViewModelHostThumbnailContainer')`);
  must(await until(H, "window.__rp.length", 3000), "предпросмотр не попросили");
  const got = await evalIn(H, "(([, o]) => [o.videoPreviewData.inlinePlaybackEndpoint.watchEndpoint.videoId, o.videoPreviewData.navigationEndpoint.reelWatchEndpoint?.videoId, o.centerCrop, o.hideScrubber, window.yt?.config_?.EXPERIMENT_FLAGS?.enable_web_watch_next_imp_client || false].join())(window.__rp[0])");
  must(got === [id, id, true, false, false].join(), `просьба: ${got}, ждали ${id}`);
  await mouse(H, "mouseMoved", { x: 3, y: 3 });
  must(await until(H, "window.__rp.some((x) => /terminate/.test(x[0]))", 3000), "мышь ушла — предпросмотр не закрыли");
  // YouTube открывает сам (поиск): добавляем полосу и звук
  const nat = await evalIn(H, `(() => { const c = ${card}, o = { mediaRenderer: c, thumbnail: c.querySelector('yt-thumbnail-view-model, .shortsLockupViewModelHostThumbnailContainer'), hideScrubber: true, forceMutedVolume: true, videoPreviewDurationMs: 5000, videoPreviewData: {} };
    c.dispatchEvent(new CustomEvent("yt-action", { bubbles: true, composed: true, detail: { actionName: "yt-open-video-preview-action", args: [o] } })); return [o.hideScrubber, o.forceMutedVolume, o.videoPreviewDurationMs].join(); })()`);
  must(nat === "false,false,", `родной предпросмотр: ${nat}`);
  return id;
});
await step("«Чистая главная»: Shorts и каналы из списка спрятаны, дыр нет", async () => {
  const cards = 'ytd-browse[page-subtype="home"] ytd-rich-grid-renderer > #contents > ytd-rich-item-renderer';
  const ch = await evalIn(H, `(document.querySelector('${cards} .ytContentMetadataViewModelMetadataText, ${cards} .yt-content-metadata-view-model__metadata-text')?.textContent || "").trim()`);
  must(ch, "не нашлось имя канала в карточке");
  await setX({ xFeedShorts: true, xFeedWords: ch });
  const hid = await until(H, "document.querySelectorAll('[data-ytcs-ff=words]').length", 4000);
  must(hid, `видео канала «${ch}» не спрятались`);
  const r = JSON.parse(await evalIn(H, `JSON.stringify({ shorts: [...document.querySelectorAll('ytm-shorts-lockup-view-model, ytm-shorts-lockup-view-model-v2')].filter((x) => x.offsetParent).length,
    left: [...document.querySelectorAll('${cards}')].filter((x) => x.offsetParent).length })`));
  must(!r.shorts, `на виду осталось Shorts: ${r.shorts}`);
  must(r.left > 0, "спрятались все карточки");
  await setX({ xFeedShorts: false, xFeedWords: "" });
  must(await until(H, "!document.querySelector('[data-ytcs-ff]') && !document.documentElement.classList.contains('ytcs-ff')", 3000), "фильтр не выключился");
  return `«${ch}»: спрятано ${hid}, осталось ${r.left}`;
});

// ---------- сводка в боковой панели ----------
await step("сводка комментариев доходит до запроса к ИИ", async () => {
  // видео — активная вкладка своего окна, панель — отдельным окном (как на телефоне/в окне)
  await b.send("Target.activateTarget", { targetId: watch.targetId });
  const panel = await openTab(`chrome-extension://${EXT}/sidepanel/sidepanel.html`, { newWindow: true });
  shotSid = panel.sid;
  const P = panel.sid;
  const n = await until(P, "document.readyState === 'complete' && document.getElementById('btn-analyze') && performance.now() > 800", 10000);
  must(n, "панель не загрузилась");
  for (let i = 0; i < 20 && !log.ai.some((x) => x.url.endsWith("/api/chat")); i++) {
    await evalIn(P, "document.getElementById('btn-analyze').click()");
    await sleep(700);
  }
  const req = log.ai.find((x) => x.url.endsWith("/api/chat"));
  must(req, "панель не отправила запрос к боту (/api/chat)");
  const body = JSON.parse(req.body || "{}");
  const all = JSON.stringify(body.messages || []);
  must(all.includes("Наконец-то понятное объяснение"), "в запросе к ИИ нет собранных комментариев");
  must(body.model === "e2e-model", "в запросе не та модель: " + body.model);
  return `запрос к ${new URL(req.url).host}${new URL(req.url).pathname}, сообщений: ${body.messages?.length}, модель ${body.model}`;
});

const openPanel = async () => {
  await b.send("Target.activateTarget", { targetId: watch.targetId });
  const p = await openTab(`chrome-extension://${EXT}/sidepanel/sidepanel.html`, { newWindow: true });
  must(await until(p.sid, "document.readyState === 'complete' && !document.documentElement.classList.contains('booting')", 10000), "панель не загрузилась");
  return p;
};
const chats = () => log.ai.filter((x) => x.url.endsWith("/api/chat")).length;

await step("«О видео»: пересказ не прерывается, если закрыть панель", async () => {
  const key = `tldr:${VIDEO.id}`;
  // анализ из прошлого шага дописывается в фоне — его запросы не путаем со своими
  await until(sw, `chrome.storage.session.get("summary:${VIDEO.id}").then((o) => Boolean(o["summary:${VIDEO.id}"]))`, 8000);
  await swEval(`chrome.storage.local.remove("${key}")`);
  let release;
  log.hold = new Promise((r) => (release = r));
  try {
    let p = await openPanel();
    const before = chats();
    await evalIn(p.sid, "document.querySelector('.tab[data-tab=video]').click()");
    must(await until(p.sid, "Boolean(document.querySelector('#tldr [data-tldr=go]'))", 4000), "нет кнопки «Пересказать видео»");
    await evalIn(p.sid, "document.querySelector('#tldr [data-tldr=go]').click()");
    for (let i = 0; i < 30 && chats() === before; i++) await sleep(200);
    must(chats() === before + 1, "пересказ не начался");
    await b.send("Target.closeTarget", { targetId: p.targetId });
    await sleep(300);
    p = await openPanel();
    must(await until(p.sid, "Boolean(document.querySelector('#tldr .tldr-run'))", 4000), "после открытия панели не видно, что пересказ идёт");
    await b.send("Target.closeTarget", { targetId: p.targetId });
    release();
    must(await until(sw, `chrome.storage.local.get("${key}").then((o) => o["${key}"]?.about || "")`, 8000), "без панели пересказ не дописался");
    p = await openPanel();
    shotSid = p.sid;
    const got = await until(p.sid, "/Как утеплить дом[^]*Тёплый пол/.test(document.getElementById('tldr').textContent)", 4000);
    must(got && chats() === before + 1, `готового пересказа в панели нет (запросов: ${chats() - before})`);
  } finally {
    release();
    log.hold = null;
  }
});

// панель закрыли посреди анализа — он идёт в фоне; открыли — тот же ход, потом готовая сводка
await step("анализ не прерывается, если закрыть панель", async () => {
  const key = `summary:${VIDEO.id}`;
  const run = "(() => { const c = document.getElementById('btn-cancel-analyze'); return c && !c.classList.contains('hidden') && document.getElementById('summary-placeholder').textContent; })()";
  // прошлый шаг мог оставить сводку или анализ
  for (const t of await b.send("Target.getTargets").then((r) => r.targetInfos)) if (t.url.includes("/sidepanel/")) await b.send("Target.closeTarget", { targetId: t.targetId });
  await until(sw, `chrome.storage.session.get("${key}").then((o) => Boolean(o["${key}"]))`, 8000);
  await swEval(`Promise.all([chrome.storage.session.remove("${key}"), chrome.storage.local.remove("hist:${VIDEO.id}")])`);
  let release;
  log.hold = new Promise((r) => (release = r));
  try {
    let p = await openPanel();
    const before = chats();
    await evalIn(p.sid, "document.getElementById('btn-analyze').click()");
    for (let i = 0; i < 30 && chats() === before; i++) await sleep(200);
    must(chats() === before + 1, "анализ не начался");
    await b.send("Target.closeTarget", { targetId: p.targetId });
    await sleep(500);
    // открыли снова: анализ идёт, второй раз не запускается
    p = await openPanel();
    const note = await until(p.sid, run, 4000);
    must(/Читаю комментарии/.test(note || ""), `после открытия панели не видно, что анализ идёт: ${note}`);
    must(await evalIn(p.sid, "document.getElementById('btn-analyze').disabled"), "кнопка «Анализировать» доступна посреди анализа");
    await b.send("Target.closeTarget", { targetId: p.targetId });
    await sleep(300);
    release();
    must(await until(sw, `chrome.storage.session.get("${key}").then((o) => o["${key}"]?.summary || "")`, 10000), "без панели сводка не дописалась");
    must(chats() === before + 2, `запросов к ИИ: ${chats() - before}, а нужно 2`);
    p = await openPanel();
    shotSid = p.sid;
    const got = await until(p.sid, "(() => { const t = document.getElementById('summary-text').innerText; return /хвалят понятное/.test(t) && t + ' | ' + document.getElementById('summary-topics').innerText; })()", 5000);
    must(got && /Утепление стен/.test(got), `готовой сводки в панели нет: ${got}`);
    // отмена и ошибка: кнопка снова доступна, причина видна и после закрытия панели
    log.hold = new Promise((r) => (release = r));
    await evalIn(p.sid, "document.getElementById('btn-analyze').click()");
    must(await until(p.sid, run, 3000), "повторный анализ не начался");
    await evalIn(p.sid, "document.getElementById('btn-cancel-analyze').click()");
    must(await until(p.sid, "!document.getElementById('btn-analyze').disabled && /хвалят понятное/.test(document.getElementById('summary-text').innerText)", 3000), "после отмены прежняя сводка не вернулась");
    release();
    log.fail = true;
    await evalIn(p.sid, "document.getElementById('btn-analyze').click()");
    await sleep(100);
    await b.send("Target.closeTarget", { targetId: p.targetId });
    must(await until(sw, 'chrome.storage.session.get("analyze:fail").then((o) => o["analyze:fail"]?.error || "")', 10000), "ошибка анализа не записалась");
    p = await openPanel();
    const err = await until(p.sid, "document.querySelector('#summary-placeholder .error-box')?.innerText || ''", 4000);
    must(/Не получилось обновить/.test(err || ""), `причина сбоя не видна: ${err}`);
    must(/хвалят понятное/.test(await evalIn(p.sid, "document.getElementById('summary-text').innerText")), "прежняя сводка пропала из-за ошибки");
  } finally {
    release();
    log.hold = null;
    log.fail = false;
  }
  return "закрыли дважды — дописалась; отмена и ошибка";
});

// ---------- итог ----------
if (errors.length) {
  failed++;
  console.log("FAIL исключения в коде расширения на страницах:\n  " + [...new Set(errors)].slice(0, 10).join("\n  "));
}
if (log.foreign.size) console.log("  (отклонены чужие запросы: " + [...log.foreign].slice(0, 8).join(", ") + ")");
console.log(`${failed ? "ЕСТЬ ОШИБКИ" : "всё работает"}: пройдено ${passed}, не пройдено ${failed} — за ${since().trim()}`);
await bail(failed ? 1 : 0);
