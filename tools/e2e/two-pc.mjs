// Одна очередь на двух компьютерах: два отдельных Chrome с этим расширением и настоящие
// обработчики бота (two-pc-bot.py) на 127.0.0.1. Наружу не уходит ничего.
//   node tools/e2e/two-pc.mjs      BOT_DIR — папка бота (по умолчанию ../tg-saver-bot-cloud)
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { launch, sleep } from "./cdp.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "../..").replace(/\\/g, "/");
const BOT = resolve(process.env.BOT_DIR || join(ROOT, "../tg-saver-bot-cloud"));
const PORT = Number(process.env.BOT_PORT || 8899);
const HOST = "https://bot.test";
if (!existsSync(join(BOT, "bot.py"))) {
  console.log("нет папки бота — пропускаю: " + BOT);
  process.exit(0);
}

const py = spawn("python", [join(HERE, "two-pc-bot.py"), BOT, String(PORT)], { stdio: ["ignore", "pipe", "pipe"] });
let pyLog = "";
py.stderr.on("data", (d) => (pyLog = (pyLog + d).slice(-3000)));
const ready = new Promise((ok, bad) => {
  py.stdout.on("data", (d) => String(d).includes("READY") && ok());
  py.on("exit", () => bad(new Error("бот не запустился: " + pyLog)));
});

const pcs = [];
let failed = 0;
const bail = async (code) => {
  await Promise.all(pcs.map((p) => p.b.close()));
  py.kill();
  process.exit(code);
};
setTimeout(() => (console.log("FAIL завис — прерываю"), void bail(1)), 90000).unref();
const check = (cond, name, got) => {
  if (!cond) failed++;
  console.log(`${cond ? "OK  " : "FAIL"} ${name}${cond ? "" : " — " + JSON.stringify(got)}`);
};

const calls = [];
async function computer(name) {
  const b = await launch();
  const pc = { name, b, offline: false };
  pcs.push(pc);
  b.on(async (m) => {
    if (m.method === "Target.attachedToTarget") {
      const { sessionId, waitingForDebugger } = m.params;
      await b.send("Fetch.enable", { patterns: [{ urlPattern: "http*" }] }, sessionId).catch(() => {});
      if (waitingForDebugger) b.send("Runtime.runIfWaitingForDebugger", {}, sessionId).catch(() => {});
    } else if (m.method === "Fetch.requestPaused") {
      const { requestId, request } = m.params;
      const fail = () => b.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }, m.sessionId).catch(() => {});
      if (!request.url.startsWith(HOST + "/") || pc.offline) return void fail();
      const { headers } = request;
      const body = (request.postDataEntries || []).map((x) => Buffer.from(x.bytes || "", "base64"));
      try {
        const r = await fetch(`http://127.0.0.1:${PORT}${request.url.slice(HOST.length)}`, { method: request.method, headers: { "X-Sec-Token": headers["X-Sec-Token"] || headers["x-sec-token"] || "" }, body: body.length ? Buffer.concat(body) : undefined });
        if (request.method !== "OPTIONS") calls.push(`${name} ${request.url.slice(HOST.length + 5).replace(/=.*/, "")} ${r.status}`);
        const buf = Buffer.from(await r.arrayBuffer());
        await b.send("Fetch.fulfillRequest", { requestId, responseCode: r.status, responseHeaders: [...r.headers].filter(([k]) => /^(content-type|access-control-)/.test(k)).map(([name, value]) => ({ name, value })), body: buf.toString("base64") }, m.sessionId);
      } catch {
        fail();
      }
    }
  });
  await b.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
  const { id } = await b.send("Extensions.loadUnpacked", { path: ROOT });
  const { targetId } = await b.send("Target.createTarget", { url: `chrome-extension://${id}/library/library.html#v=queue` });
  const { sessionId } = await b.send("Target.attachToTarget", { targetId, flatten: true });
  pc.eval = async (expr) => {
    const r = await b.send("Runtime.evaluate", { expression: `(async () => (${expr}))()`, awaitPromise: true, returnByValue: true }, sessionId);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result?.value;
  };
  for (let i = 0; i < 60 && !(await pc.eval("Boolean(globalThis.chrome?.storage && document.readyState === 'complete')").catch(() => false)); i++) await sleep(150);
  await pc.eval(`chrome.storage.local.set({ settings: { baseUrl: "${HOST}", token: "test-secret-not-real" } })`);
  pc.msg = (o) => pc.eval(`chrome.runtime.sendMessage(${JSON.stringify(o)})`);
  pc.sync = async () => {
    await sleep(250); // журнал пишется по событию хранилища
    return pc.msg({ type: "pcsync:now" });
  };
  pc.add = (...ids) => pc.msg({ type: "queue:add", items: ids.map((x) => ({ id: V(x), title: "Видео " + x, channel: "К", len: 600 })) });
  pc.queue = async () => (await pc.eval("chrome.storage.local.get('queue')")).queue?.map((x) => x.id.replace(/^v0+/, "")).join() || "";
  pc.store = (k) => pc.eval(`chrome.storage.local.get("${k}").then((r) => r["${k}"])`);
  return pc;
}
const V = (n) => `v${String(n).padStart(10, "0")}`;

try {
  await ready;
  const [pc, mac] = await Promise.all([computer("ПК"), computer("Mac")]);
  await pc.add(1, 2, 3);
  await mac.add(3, 4);
  let r = [await pc.sync(), await mac.sync(), await pc.sync()];
  check(r.every((x) => x?.ok) && (await pc.queue()) === "1,2,3,4" && (await mac.queue()) === "1,2,3,4", "первый обмен: очереди сложились", [r, await pc.queue(), await mac.queue(), calls]);

  await pc.msg({ type: "queue:remove", ids: [V(2)], why: "done" });
  await mac.msg({ type: "queue:pos", id: V(1), t: 120, len: 600 });
  await mac.add(5);
  await mac.sync(), await pc.sync(), await mac.sync();
  check((await pc.queue()) === "1,3,4,5" && (await mac.queue()) === "1,3,4,5", "досмотрели на ПК, добавили на Mac", [await pc.queue(), await mac.queue()]);
  check((await pc.store("queuePos"))?.[V(1)] === 120, "место просмотра с Mac видно на ПК", await pc.store("queuePos"));

  pc.offline = true;
  await pc.add(6);
  await pc.msg({ type: "queue:remove", ids: [V(3)], why: "drop" });
  const off = await pc.sync();
  await mac.msg({ type: "queue:bottom", ids: [V(1)] });
  await mac.sync();
  pc.offline = false;
  await pc.sync(), await mac.sync();
  check(off?.err && (await pc.queue()) === (await mac.queue()) && (await pc.queue()).split(",").sort().join() === "1,4,5,6", "ПК был без сети — его правки доехали потом", [off, await pc.queue(), await mac.queue()]);

  const note = (id, text, at) => `chrome.storage.local.get("tcNotes").then(({ tcNotes = {} }) => { (tcNotes["${id}"] ||= { title: "Т", channel: "К", len: 600, at: ${at}, items: [] }).items.push({ t: 5, text: "${text}", at: ${at} }); return chrome.storage.local.set({ tcNotes }); })`;
  const now = Date.now();
  await pc.eval(note(V(4), "с ПК", now));
  await mac.eval(note(V(4), "с Mac", now + 1));
  await Promise.all([pc.sync(), mac.sync()]); // одновременно
  await pc.sync(), await mac.sync();
  const [n1, n2] = [await pc.store("tcNotes"), await mac.store("tcNotes")].map((n) => n?.[V(4)]?.items.map((x) => x.text).join("|"));
  check(n1 === "с ПК|с Mac" && n2 === n1, "заметки, написанные одновременно, есть на обоих", [n1, n2]);

  const before = calls.length;
  await pc.sync(), await mac.sync();
  check(calls.slice(before).every((c) => c.includes("?have")), "менять нечего — ничего не отправляем", calls.slice(before));
  const leak = await pc.eval("chrome.storage.local.get(null).then((x) => JSON.stringify(x.pcSyncState).includes('not-real'))");
  check(!leak, "секрета бота в общем состоянии нет");
} catch (e) {
  failed++;
  console.log("FAIL " + e.stack + "\n" + pyLog);
}
console.log(failed ? `не прошло: ${failed}` : "всё сошлось");
await bail(failed ? 1 : 0);
