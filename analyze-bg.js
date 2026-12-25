// Анализ комментариев в фоне: панель только просит начать и показывает ход, поэтому её
// можно закрыть — сводка допишется и сохранится. Анализ один на всё расширение (лимит ИИ
// общий): новый останавливает прежний.
//
// От панели: {type:"an:start", vid, title, startedAt, comments, lang, server},
// {type:"an:cancel", vid}, {type:"an:state"} → {job}. Панелям: {type:"an:job", job} — ход работы и раз в 15 секунд
// просто «жив», {type:"an:end", vid, title, startedAt, ok | cancelled | error} — чем кончилось.
import { GroqProxy } from "./groq.js";
import { keepAlive } from "./keep-alive.js";
import { FAIL_KEY, packSummary, runAnalysis, safeSessionSet, saveHistory } from "./analyze-core.js";
import { pacer } from "./tldr-bg.js";

let current = null; // { ac, view: { vid, title, startedAt, note, frac, text, warn } }

export const isAnalyzing = () => Boolean(current);

// панель закрыта — слушать некому, это не ошибка
const tell = (msg) => void chrome.runtime.sendMessage(msg).catch(() => {});

async function run(job, { comments, lang, server }) {
  const { vid, title, startedAt } = job.view;
  const release = keepAlive();
  const alive = () => current === job && !job.ac.signal.aborted;
  const push = () => alive() && tell({ type: "an:job", job: job.view });
  const beat = setInterval(push, 15000);
  let timer = 0; // сводка идёт по слову — в панель не чаще ~12 раз в секунду
  let end = null;
  push();
  try {
    await chrome.storage.session.remove(FAIL_KEY);
    const result = await runAnalysis({
      comments,
      lang,
      proxy: new GroqProxy(server),
      pacer,
      signal: job.ac.signal,
      onUpdate(patch) {
        Object.assign(job.view, patch);
        timer ||= setTimeout(() => {
          timer = 0;
          push();
        }, 80);
      },
    });
    if (!alive()) return;
    await safeSessionSet({ [`summary:${vid}`]: packSummary(result, comments) }, { keepVideoId: vid });
    await saveHistory(vid, result, comments, { title });
    end = { ok: true };
  } catch (e) {
    if (!alive()) return;
    const error = String(e?.message || e);
    // панель могла быть закрыта — покажет причину, когда её откроют
    await chrome.storage.session.set({ [FAIL_KEY]: { vid, error } }).catch(() => {});
    end = { error };
  } finally {
    clearTimeout(timer);
    clearInterval(beat);
    release();
    if (current === job) {
      current = null;
      if (end) tell({ type: "an:end", vid, title, startedAt, ...end });
    }
  }
}

function stop() {
  const job = current;
  current = null;
  job?.ac.abort();
  return job;
}

globalThis.chrome?.runtime?.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === "ai:spent") return void pacer.note(msg.in, msg.out);
  if (!String(msg?.type).startsWith("an:") || !sender.url?.startsWith(chrome.runtime.getURL(""))) return;
  if (msg.type === "an:state") {
    sendResponse({ job: current?.view || null });
  } else if (msg.type === "an:cancel") {
    if (current?.view.vid !== msg.vid) return;
    const { vid, title, startedAt } = stop().view;
    tell({ type: "an:end", vid, title, startedAt, cancelled: true });
  } else if (msg.type === "an:start") {
    stop();
    current = {
      ac: new AbortController(),
      view: { vid: msg.vid, title: msg.title || "", startedAt: msg.startedAt, note: "Готовлю комментарии…", frac: 0.03, text: null, warn: "" },
    };
    void run(current, msg);
    sendResponse({ ok: true });
  }
});
