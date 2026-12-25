// Ничего ли не ломается в узких окнах: каждый стенд на ряде ширин, проверка — probe.js.
//   node tools/widths/run.mjs [ключ…]
//   WIDTHS_PORT — порт сервера стендов (по умолчанию 8799, поднимается сам);
//   WIDTHS_OUT  — папка для снимков (без неё снимки не делаются);
//   WIDTHS_CDP  — порт уже запущенного Chrome с --remote-debugging-port (например, на Mac через ssh -L);
//   WIDTHS_ORIGIN — адрес сервера стендов, каким его видит этот Chrome (ssh -R);
//   WIDTHS_DPR  — плотность экрана (2); WIDTHS_ONLY=360,756 — только эти ширины;
//   WIDTHS_SET=700,1920 — страницы (не панель) на этих ширинах вместо обычных.
// Допустимое — allow.txt рядом: «ключ@ширина | текст :: причина» (регулярные выражения).
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PLAN } from "./plan.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const PORT = process.env.WIDTHS_PORT || 8799;
const ORIGIN = process.env.WIDTHS_ORIGIN || `http://127.0.0.1:${PORT}`;
const OUT = process.env.WIDTHS_OUT || "";
const DPR = Number(process.env.WIDTHS_DPR || 2);
const only = (process.env.WIDTHS_ONLY || "").split(",").filter(Boolean).map(Number);
const SET = (process.env.WIDTHS_SET || "").split(",").filter(Boolean).map(Number);
const keys = process.argv.slice(2);
// окно Chrome на MacBook 14" — 949 вместе с шапкой Chrome и панелью закладок
const MUST_H = Number(process.env.WIDTHS_MUST_H || 800);
const TABS = Number(process.env.WIDTHS_TABS || 4);
const probe = readFileSync(join(HERE, "probe.js"), "utf8");
const allow = readFileSync(join(HERE, "allow.txt"), "utf8")
  .split(/\r?\n/)
  .filter((l) => l.trim() && !l.startsWith(";"))
  .map((l) => {
    const [head, why = ""] = l.split(" :: ");
    const [k, t] = head.split(" | ");
    return { k: new RegExp(k), t: new RegExp(t), why, used: 0 };
  });
if (OUT) mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const jobs = [];
for (const p of PLAN) {
  if (keys.length && !keys.some((k) => (k.endsWith("*") ? p.key.startsWith(k.slice(0, -1)) : p.key === k))) continue;
  for (const w of SET.length && !p.key.startsWith("panel") && !p.key.endsWith("-panel") ? SET : p.widths) if (!only.length || only.includes(w)) jobs.push({ ...p, w, tag: `${p.key}@${w}` });
}
if (!jobs.length) {
  console.error("нет таких стендов; есть:", PLAN.map((p) => p.key).join(", "));
  process.exit(2);
}

const kids = [];
let prof = "";
kids.push(spawn("python", [join(HERE, "../align/serve.py"), String(PORT)], { stdio: "ignore" }));
let cdp = process.env.WIDTHS_CDP;
if (!cdp) {
  prof = resolve(mkdtempSync(join(tmpdir(), "ytcs-widths-")));
  cdp = 9800 + Math.floor(Math.random() * 150);
  kids.push(
    spawn(
      process.env.CHROME || "C:/Program Files/Google/Chrome/Application/chrome.exe",
      ["--headless=new", "--disable-gpu", "--force-prefers-reduced-motion", "--mute-audio", "--no-first-run", "--no-default-browser-check",
        `--remote-debugging-port=${cdp}`, `--user-data-dir=${prof}`, "about:blank"],
      { stdio: "ignore" }
    )
  );
}
let cleaned = false;
function cleanup() {
  if (cleaned) return;
  cleaned = true;
  for (const k of kids) k.kill();
  if (!prof) return;
  for (let i = 0; i < 15; i++) {
    try {
      rmSync(prof, { recursive: true, force: true });
      return;
    } catch {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    }
  }
}
process.on("exit", cleanup);
process.on("SIGINT", () => process.exit(130));

async function openTab() {
  let t;
  for (let i = 0; i < 100 && !t; i++) {
    t = await fetch(`http://127.0.0.1:${cdp}/json/new?about:blank`, { method: "PUT" }).then((r) => r.json(), () => null);
    if (!t) await sleep(200);
  }
  if (!t) throw new Error("Chrome не запустился");
  // адрес из ответа — каким его видит сам Chrome; порт мог прийти через туннель
  const ws = new WebSocket(t.webSocketDebuggerUrl.replace(/\/\/[^/]+/, `//127.0.0.1:${cdp}`));
  await new Promise((ok, bad) => ((ws.onopen = ok), (ws.onerror = () => bad(new Error("нет связи со вкладкой")))));
  let seq = 0;
  const wait = new Map();
  const errors = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.method === "Runtime.exceptionThrown") errors.push(m.params.exceptionDetails.exception?.description?.split("\n").slice(0, 2).join(" ") || m.params.exceptionDetails.text);
    if (m.method === "Log.entryAdded" && m.params.entry.level === "error") errors.push(`${m.params.entry.text} ${m.params.entry.url || ""}`);
    if (m.id) wait.get(m.id)?.(m), wait.delete(m.id);
  };
  const send = (method, params = {}) => new Promise((ok) => (wait.set(++seq, ok), ws.send(JSON.stringify({ id: seq, method, params }))));
  const js = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description?.split("\n")[0] || r.result.exceptionDetails.text);
    return r.result?.result?.value;
  };
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Log.enable");
  if (process.env.WIDTHS_SLOW) await send("Emulation.setCPUThrottlingRate", { rate: Number(process.env.WIDTHS_SLOW) });
  await send("Emulation.setFocusEmulationEnabled", { enabled: true });
  return { send, js, errors, close: () => (ws.close(), fetch(`http://127.0.0.1:${cdp}/json/close/${t.id}`).catch(() => {})) };
}

// что на странице, если она так и не открылась: без этого сбой на GitHub не разобрать
const WAIT_MS = Number(process.env.WIDTHS_WAIT || 20000);
const STUCK = `JSON.stringify({ адрес: location.hash, готовность: document.readyState, раздел: { ...document.body?.dataset }, экран: (document.body?.innerText || "").replace(/\\s+/g, " ").slice(0, 160),
  модулей: performance.getEntriesByType("resource").length, пустые: performance.getEntriesByType("resource").filter((r) => r.responseStatus !== 200).map((r) => r.name.split("/").pop() + ":" + r.responseStatus).slice(0, 5) })`;
async function check(tab, j, last) {
  const size = (h) => tab.send("Emulation.setDeviceMetricsOverride", { width: j.w, height: h, deviceScaleFactor: DPR, mobile: false });
  await size(j.h || 860);
  await tab.send("Page.navigate", { url: "about:blank" });
  await sleep(60);
  await tab.send("Page.navigate", { url: ORIGIN + j.url });
  tab.errors.length = 0;
  const t0 = Date.now();
  for (;;) {
    if (await tab.js(`Boolean(${j.wait})`).catch(() => false)) break;
    if (Date.now() - t0 > WAIT_MS) throw new Error(`стенд не дождался готовности — ${await tab.js(STUCK).catch((e) => e.message)}${tab.errors.length ? "; ошибки: " + tab.errors.slice(0, 4).join(" | ") : ""}`);
    await sleep(120);
  }
  if (j.before) await tab.js(j.before);
  if (j.act) await tab.js(j.act);
  await sleep(j.settle ?? 600);
  await tab.js("document.fonts.ready.then(() => 1)");
  // главные кнопки (must) — на экране сразу, без прокрутки: и по высоте окна MacBook 14"
  let low = [];
  if (j.must) {
    if (j.full) await size(MUST_H), await sleep(200);
    const look = () => tab.js(`(${JSON.stringify(j.must)}).flatMap((q) => {
      const list = [...document.querySelectorAll(q)].filter((e) => e.getClientRects().length);
      if (!list.length) return ["не видно: " + q + " — нет на экране"];
      return (q.endsWith(" img") ? list.slice(0, 1) : list).flatMap((e) => { const r = e.getBoundingClientRect(); let b = innerHeight, t = 0;
        for (let p = e.parentElement; p; p = p.parentElement) if (getComputedStyle(p).overflowY !== "visible") { const c = p.getBoundingClientRect(); b = Math.min(b, c.bottom); t = Math.max(t, c.top); }
        const d = Math.max(r.bottom - b, t - r.top);
        return d > 1 ? ["не видно: " + q + " «" + (e.textContent || "").trim().slice(0, 24) + "» — за краем по высоте на " + Math.round(d) + " px"] : []; });
    })`);
    low = await look();
    if (low.length) await sleep(1000), (low = await look()); // стенд мог ещё дорисовываться
    // кнопки нет вовсе: под нагрузкой щелчок стенда приходит раньше, чем страница готова, — открываем
    // её заново; нет и во второй раз — это ошибка
    if (!last && low.some((s) => s.endsWith("нет на экране"))) throw new Error("главной кнопки нет на экране");
    if (j.full) await size(j.h || 860), await sleep(100);
  }
  if (j.full) {
    // вся страница целиком: то, что ниже окна, тоже проверяем
    const doc = await tab.js("Math.max(document.documentElement.scrollHeight, document.body.scrollHeight)");
    await size(Math.min(Math.max(doc, 600), 7500));
    await sleep(250);
  }
  let bad = await tab.js(probe);
  if (bad.length) {
    // страница могла ещё дорисовываться: поломка — только то, что осталось и через секунду
    await sleep(1000);
    const again = new Set(await tab.js(probe));
    bad = bad.filter((s) => again.has(s));
  }
  if (OUT) {
    const s = await tab.send("Page.captureScreenshot", { format: "png" });
    if (s.result?.data) writeFileSync(join(OUT, `${j.tag}.png`), Buffer.from(s.result.data, "base64"));
  }
  return [...low, ...bad];
}

const results = [];
const queue = jobs.slice();
await sleep(400);
await Promise.all(
  Array.from({ length: Math.min(TABS, jobs.length) }, async () => {
    const tab = await openTab();
    for (let j; (j = queue.shift()); ) {
      let bad;
      for (let i = 0; i < 2 && !bad; i++) {
        try {
          bad = await check(tab, j, i > 0);
        } catch (e) {
          if (i) bad = [`стенд: ${e.message}`];
        }
      }
      results.push({ tag: j.tag, bad });
    }
    await tab.close();
  })
);
let n = 0;
for (const r of results.sort((a, b) => a.tag.localeCompare(b.tag, "en", { numeric: true }))) {
  const left = r.bad.filter((s) => {
    const a = allow.find((x) => x.k.test(r.tag) && x.t.test(s));
    if (a) a.used++;
    return !a;
  });
  n += left.length;
  if (left.length) console.log(`${r.tag}\n${left.slice(0, 14).map((s) => "   " + s).join("\n")}${left.length > 14 ? `\n   … ещё ${left.length - 14}` : ""}`);
}
if (!keys.length && !only.length) for (const a of allow) if (!a.used) console.log(`allow.txt: больше не нужно — ${a.k.source} | ${a.t.source}`);
console.log(`ширины: проверено ${results.length} видов, замечаний ${n}`);
cleanup();
process.exit(n ? 1 : 0);
