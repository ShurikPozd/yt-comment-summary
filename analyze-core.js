// Анализ комментариев: разбор частями, итоговая сводка, её хранение. Работает в фоне
// (analyze-bg.js), поэтому не зависит от панели: её можно закрыть. Панель берёт отсюда
// чтение истории и оценку токенов для поиска.
import {
  clean,
  extractJson,
  isInputLimitError,
  isOutputLimitError,
  isRateLimitError,
  isDailyLimitError,
  isSizeLimitError,
  normalizeSummary,
  retryAfterMs,
  sleep,
} from "./groq.js";
import { CHUNK_ANALYZE_SYSTEM, chunkUser, FINAL_SYSTEM, finalUser } from "./prompts.js";
import { dedupeTexts, mergeTopics } from "./sidepanel/insights.js";

// Анализ пачками. Лимиты Groq free на qwen/qwen3.8-27b (одна учётка на бота и расширение):
//   ITPM ~7000 входных токенов/мин, OTPM 1000 ВЫХОДНЫХ токенов/мин.
// OTPM жёстче: любой запрос с max_tokens > 1000 отклоняется целиком (429), поэтому
// max_tokens держим заметно ниже лимита, а выходные токены тоже учитываем в паузах.
// Вход части без учёта промпта. Крупнее часть — меньше раз повторяется
// системный промпт; 2400 + промпт укладываются в ~3 тыс., по 2 части в минуту.
const CHUNK_MAX_TOKENS = 2400;
export const CHUNK_MAX_OUTPUT_TOKENS = 800; // < OTPM 1000, с запасом
// Бюджет для createPacer — одинаковый у панели и фона.
export const PACE = {
  itpm: 6000, // < ~7000, с запасом: ключ общий с ботом
  otpm: 900, // фактический выход всех запросов за минуту
  gapMs: 1500, // Groq не любит ОЧЕНЬ частые мелкие вызовы
  maxOut: CHUNK_MAX_OUTPUT_TOKENS,
};

// грубая оценка «токенов» комментария для нарезки (1 токен ≈ 3 символа-ru,
// с запасом; лучше переоценить — меньше риска 413)
function tokensOf(text) {
  const t = String(text || "");
  return Math.ceil(t.length / 3);
}

// Сколько комментариев максимум отдаём ИИ за один анализ (самые залайканные).
const ANALYZE_MAX = 200;

// Индексы комментариев для анализа: все, если их немного; иначе самые
// залайканные, но в исходном порядке (так соседние по ветке остаются рядом).
function analysisPool(comments, max = ANALYZE_MAX) {
  const idx = comments.map((_, i) => i);
  if (idx.length <= max) return idx;
  return idx
    .sort((a, b) => (comments[b].likes || 0) - (comments[a].likes || 0) || a - b)
    .slice(0, max)
    .sort((a, b) => a - b);
}

function buildChunks(comments) {
  const chunks = [];
  let cur = [];
  let curTokens = 0;
  for (const c of comments) {
    // текст режется до 300 символов в chunkUser(); + «№|» и перевод строки
    const t = tokensOf(String(c.text || "").slice(0, 300)) + 4;
    if (cur.length && curTokens + t > CHUNK_MAX_TOKENS) {
      chunks.push(cur);
      cur = [];
      curTokens = 0;
    }
    cur.push(c);
    curTokens += t;
  }
  if (cur.length) chunks.push(cur);
  return chunks;
}

// прикидка входных токенов запроса: системный промпт + юзер + накладные (roles/json)
export function estimateRequestTokens(sysText, userText) {
  return tokensOf(sysText) + tokensOf(userText) + 120;
}


// Лёгкая чистка итоговой сводки: только markdown и обёртка в кавычки целиком.
// Один и тот же вид во время стрима и после — текст не «прыгает» в конце.
export function tidySummary(text) {
  return normalizeSummary(String(text || ""), 2000)
    .replace(/^\s*["«„](.*)["»“]\s*$/s, "$1")
    .trim();
}

/** Последний неудачный анализ: { vid, error } (storage.session). */
export const FAIL_KEY = "analyze:fail";

const ORDER_KEY = "svc:order";
// Запись в session с вытеснением старых видео при переполнении квоты (10 МБ):
// комментарии всех просмотренных видео накапливаются, пока браузер открыт,
// поэтому при Resource::kQuotaBytes удаляем кэш совсем старых видео (кроме активного).
export async function safeSessionSet(patch, { keepVideoId = null } = {}) {
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      await chrome.storage.session.set(patch);
      return;
    } catch (e) {
      if (!/quota|QuotaBytes/i.test(String(e?.message || e))) throw e;
      let order;
      try {
        const o = await chrome.storage.session.get(ORDER_KEY);
        order = Array.isArray(o[ORDER_KEY]) ? o[ORDER_KEY].slice() : [];
      } catch (er) {
        order = [];
      }
      const victims = order.filter((v) => v !== keepVideoId);
      if (!victims.length) {
        try {
          const all = await chrome.storage.session.get(null);
          const stale = Object.keys(all)
            .filter((k) => /^(comments|collect|meta):/i.test(k))
            .filter((k) => !keepVideoId || !k.endsWith(":" + keepVideoId));
          if (stale.length) await chrome.storage.session.remove(stale);
        } catch (er) {
          /* partial */
        }
        break;
      }
      const victim = victims[victims.length - 1];
      const keys = ["comments:", "collect:", "meta:", "summary:"].map((p) => p + victim);
      try {
        await chrome.storage.session.remove(keys);
        order = order.filter((v) => v !== victim);
        await chrome.storage.session.set({ [ORDER_KEY]: order.slice(0, 30) });
      } catch (er) {
        break;
      }
    }
  }
}
// ---------------- История сводок (storage.local, переживает перезапуск) ----------------
export const HIST_PREFIX = "hist:";
export const HIST_INDEX = "hist:index";
export const HIST_MAX = 60;

// Темы в сохранённой сводке ссылаются на комментарии по id, а не по номеру:
// после пересбора порядок комментариев меняется (и в сессии, и в истории).
// индексы → id комментариев и обратно (для хранения: набор мог пересобраться)
const SENT_KINDS = ["positive", "neutral", "negative"];

export function packSummary(summary, comments) {
  const sentimentCids = summary.sentimentCids || {};
  if (summary.sentimentIds) {
    for (const k of SENT_KINDS) sentimentCids[k] = (summary.sentimentIds[k] || []).map((i) => comments[i]?.id).filter(Boolean);
  }
  const { sentimentIds, ...rest } = summary;
  return {
    ...rest,
    sentimentCids,
    topics: (summary.topics || []).map((t) => ({
      name: t.name,
      count: t.count,
      cids: t.cids || (t.ids || []).map((i) => comments[i]?.id).filter(Boolean),
    })),
  };
}

export function unpackSummary(entry, comments) {
  if (!entry) return null;
  const pos = new Map(comments.map((c, i) => [c.id, i]));
  const sentimentIds = {};
  for (const k of SENT_KINDS) {
    sentimentIds[k] = (entry.sentimentCids?.[k] || []).map((id) => pos.get(id)).filter((i) => i !== undefined);
  }
  return {
    ...entry,
    sentimentIds,
    // сводка из версии, которая ещё не отмечала примеры по тональности
    sentimentLegacy: !entry.sentimentCids,
    topics: (entry.topics || []).map((t) => ({
      name: t.name,
      count: t.count,
      ids: t.cids ? t.cids.map((id) => pos.get(id)).filter((i) => i !== undefined) : t.ids || [],
    })),
  };
}

export async function saveHistory(videoId, summary, comments, meta) {
  try {
    const entry = {
      ...packSummary(summary, comments),
      commentCount: summary.commentCount || comments.length,
      // id собранных комментариев — чтобы в следующий раз показать новые
      seenIds: comments.slice(0, 1000).map((c) => c.id).filter(Boolean),
      title: meta?.title || "",
      savedAt: Date.now(),
    };
    const idx = (await chrome.storage.local.get(HIST_INDEX))[HIST_INDEX] || [];
    const next = [videoId, ...idx.filter((v) => v !== videoId)];
    const evicted = next.slice(HIST_MAX);
    await chrome.storage.local.set({ [HIST_PREFIX + videoId]: entry, [HIST_INDEX]: next.slice(0, HIST_MAX) });
    if (evicted.length) await chrome.storage.local.remove(evicted.map((v) => HIST_PREFIX + v));
  } catch (e) {
    console.warn("history save:", e);
  }
}

// ---------------- Анализ ----------------

/**
 * Разбирает комментарии и пишет сводку. onUpdate({ note, frac, text, warn }) — ход работы:
 * строка состояния, доля 0…1, текст сводки по мере написания, предупреждение.
 * Отмена (signal) бросает ошибку с cancelled. Возвращает готовую сводку.
 */
export async function runAnalysis({ comments, lang, proxy, pacer, signal, onUpdate = () => {} }) {
  const stop = () => {
    if (signal.aborted) throw Object.assign(new Error("Анализ отменён"), { cancelled: true });
  };
  const note = (t) => onUpdate({ note: t });
  const frac = (f) => onUpdate({ frac: f });
  const waitNote = (prefix) => (sec) => note(`${prefix} Бесплатный лимит ИИ занят, жду ~${sec} с…`.trim());
  // пауза обрывается сразу при отмене
  const pause = async (ms) => {
    await Promise.race([sleep(ms), new Promise((r) => signal.addEventListener("abort", r, { once: true }))]);
    stop();
  };
  onUpdate({ note: "Готовлю комментарии…", frac: 0.03 });
  // Пул для ИИ: при большом сборе берём самые залайканные (в исходном
  // порядке) — иначе 2000 комментариев на бесплатном лимите это ~20 минут.
  // Обзор, моменты и поиск по тексту всё равно работают по всем.
  let pool = analysisPool(comments);
  let poolComments = pool.map((i) => comments[i]);
  let nodes = buildChunks(poolComments);
  if (!nodes.length) throw new Error("Нет комментариев для анализа.");
  // Запас ИИ на сегодня: не хватает даже вместе с запасной моделью — разбираем меньше
  // (самые залайканные), чтобы анализ дошёл до конца, а не оборвался на середине.
  const need = (ns) =>
    ns.reduce((s, n) => s + estimateRequestTokens(CHUNK_ANALYZE_SYSTEM, chunkUser(n, [])) + 280, 0) + 2200;
  const reserve = await proxy.limits({ timeoutMs: 3500 });
  stop();
  if (reserve) {
    const usable = (reserve.main?.left || 0) + (reserve.fallback?.left || 0);
    const want = need(nodes);
    if (usable < want && pool.length > 40) {
      const k = Math.max(40, Math.floor((pool.length * Math.max(0, usable * 0.9 - 2200)) / Math.max(1, want - 2200)));
      if (k < pool.length) {
        const before = pool.length;
        pool = analysisPool(comments, k);
        poolComments = pool.map((i) => comments[i]);
        nodes = buildChunks(poolComments);
        onUpdate({ warn: `Запас ИИ на сегодня почти кончился — разбираю ${k} самых залайканных комментариев из ${before}.` });
      }
    } else if ((reserve.main?.left || 0) < want && reserve.fallback?.left) {
      note("Основная модель на сегодня почти исчерпана — часть разберёт запасная…");
    }
  }

  let baseOffset = 0;
  let partLabel = "";
  const topicMap = {}; // name -> { ids: Set(globalIndices), n }
  const points = [];
  const notableIds = [];
  const sentiment = { positive: 0, neutral: 0, negative: 0 };
  const sentimentIds = { positive: [], neutral: [], negative: [] };
  const notableComments = [];
  // локальный № внутри части → индекс в comments; номер за пределами своей
  // части отбрасываем (иначе модель «дотягивалась» до соседней части)
  const toGlobal = (localBase, id, len) => {
    const n = Number(id);
    if (!Number.isInteger(n) || n < 0 || n >= len) return -1;
    const k = localBase + n;
    return k < pool.length ? pool[k] : -1;
  };
  // Самые крупные темы на данный момент — подсказка следующим частям,
  // чтобы модель называла одну тему одинаково.
  const knownTopics = () =>
    Object.entries(topicMap)
      .sort((a, b) => b[1].n - a[1].n)
      .slice(0, 10)
      .map(([name]) => name);

  const absorb = (data, localBase, len) => {
    if (!data) return;
    if (data.topics && typeof data.topics === "object") {
      for (const [name, val] of Object.entries(data.topics)) {
        const nm = clean(name);
        // новый формат {n, ids}; старый — просто массив номеров
        const ids = Array.isArray(val) ? val : Array.isArray(val?.ids) ? val.ids : null;
        if (!nm || !ids) continue;
        const t = (topicMap[nm] ||= { ids: new Set(), n: 0 });
        let added = 0;
        for (const id of ids) {
          const g = toGlobal(localBase, id, len);
          if (g >= 0 && !t.ids.has(g)) {
            t.ids.add(g);
            added++;
          }
        }
        t.n += Math.max(Number(val?.n) || 0, added);
      }
    }
    if (Array.isArray(data.points)) {
      for (const p of data.points) {
        const pg = clean(p);
        if (pg) points.push(pg.slice(0, 160));
      }
    }
    if (Array.isArray(data.notable)) {
      for (const id of data.notable) {
        const g = toGlobal(localBase, id, len);
        if (g >= 0 && !notableIds.includes(g)) notableIds.push(g);
      }
    }
    const s = data.sentiment || {};
    sentiment.positive += Number(s.positive) || 0;
    sentiment.neutral += Number(s.neutral) || 0;
    sentiment.negative += Number(s.negative) || 0;
    // примеры по тональности — для клика по цветной полосе
    const ex = data.ex || {};
    for (const [key, kind] of [["p", "positive"], ["u", "neutral"], ["n", "negative"]]) {
      if (!Array.isArray(ex[key])) continue;
      for (const id of ex[key].slice(0, 4)) {
        const g = toGlobal(localBase, id, len);
        if (g >= 0 && !sentimentIds[kind].includes(g)) sentimentIds[kind].push(g);
      }
    }
  };

  // Рекурсивно разбираем порцию комментариев: нормальный размер → 1 запрос;
  // при лимите ВХОДНЫХ токенов делим пополам (обе половины!), при лимите
  // ВЫХОДНЫХ — ждём окно и повторяем ту же порцию (дробление не помогает).
  // rateTries ограничивает повторы при OTPM, чтобы не уйти в бесконечный цикл:
  // depth тут не растёт, поэтому сторож дроблений его бы не поймал.
  // Возвращает true, если вся порция разобрана без ошибок.
  const processPortion = async (portion, localBase, depth, rateTries = 0) => {
    if (!portion.length) return true;
    stop();
    if (depth > 6) throw new Error("Комментарии слишком большие или лимит ИИ закончился");
    if (rateTries > 3) throw new Error("Лимит ИИ не освободился за 3 минуты — сделайте перерыв и запустите анализ ещё раз.");

    // оцениваем токены порции; если она уже мала для лимита, но всё равно
    // получили 429 — значит уперлись в общий бюджет бота+расширения: ждём окно.
    const userText = chunkUser(portion, knownTopics());
    const est = estimateRequestTokens(CHUNK_ANALYZE_SYSTEM, userText);
    // В OTPM Groq считает ФАКТИЧЕСКИ сгенерированные токены, а не max_tokens.
    // Компактный формат ответа — ~200 токенов на часть; резерв с запасом,
    // после ответа pacer.settle() поправит его на факт.
    const estOut = 280;
    const slot = await pacer.pace(est, estOut, waitNote(partLabel));
    stop(); // отменили, пока ждали окно лимита
    try {
      const raw = await proxy.chat(
        [
          { role: "system", content: CHUNK_ANALYZE_SYSTEM },
          { role: "user", content: userText },
        ],
        // сервер сам ждёт окно Groq (до 3 попыток с паузами) — даём ему время
        { jsonMode: true, maxTokens: CHUNK_MAX_OUTPUT_TOKENS, timeoutMs: 330000, signal }
      );
      pacer.settle(slot, raw);
      const data = extractJson(raw);
      if (!data) throw new Error("Модель вернула не JSON");
      absorb(data, localBase, portion.length);
      return true;
    } catch (e) {
      // OTPM (лимит ВЫХОДНЫХ токенов) дроблением НЕ лечится: меньше входа —
      // не меньше выхода, а запросов станет больше и OTPM только усугубится.
      // Лечится паузой на минутное окно (Groq сам пишет, сколько ждать).
      if (isDailyLimitError(e)) throw e;
      if (isOutputLimitError(e)) {
        const waitMs = Math.max(30000, retryAfterMs(e, 30000));
        note(`Бесплатный лимит ИИ занят — жду ~${Math.round(waitMs / 1000)} с, затем повтор…`);
        // Сдвигаем и локальный бюджет, иначе pacer.pace сразу повторит запрос.
        pacer.pushAfterOutputError(waitMs);
        await pause(waitMs);
        // Повторяем ту же порцию (глубина не растёт — растёт счётчик rateTries).
        return processPortion(portion, localBase, depth, rateTries + 1);
      }
      // Настоящий лимит ВХОДНЫХ токенов (413/ITPM) — тут помогает дробление.
      if (isInputLimitError(e) && portion.length > 1) {
        note(`Комментариев много — делю на части…`);
        await pause(2000);
        const half = Math.ceil(portion.length / 2);
        const okFirst = await processPortion(portion.slice(0, half), localBase, depth + 1);
        const okSecond = await processPortion(portion.slice(half), localBase + half, depth + 1);
        return okFirst && okSecond;
      }
      // Не влезает по размеру даже одиночная порция: ждать минутное окно тут
      // нечего, надо уменьшать объём — показываем честный текст ошибки.
      if (isSizeLimitError(e)) {
        throw e;
      }
      // Портция уже мала, а входной лимит всё равно упёрся: занят общий
      // ITPM-бюджет (бот + расширение). Ждём окно и пробуем ту же порцию.
      if (isInputLimitError(e)) {
        const waitMs = Math.max(60000, retryAfterMs(e, 60000));
        note(`Бесплатный лимит ИИ занят, жду ~${Math.round(waitMs / 1000)} с, затем повтор…`);
        await pause(waitMs);
        return processPortion(portion, localBase, depth, rateTries + 1);
      }
      // Прочий 429 (лимит запросов в минуту, иная формулировка Groq) — тоже
      // ждём окно, а не выбрасываем всё уже разобранное.
      if (isRateLimitError(e) && rateTries < 3) {
        const waitMs = Math.max(20000, retryAfterMs(e, 30000));
        note(`Бесплатный лимит ИИ занят, жду ~${Math.round(waitMs / 1000)} с, затем повтор…`);
        await pause(waitMs);
        return processPortion(portion, localBase, depth, rateTries + 1);
      }
      throw e;
    }
  };

  // Сбой одной части (сервер, лимит, кривой ответ) не перечёркивает остальные:
  // сводка строится по разобранным частям, и панель честно пишет, сколько их.
  let partsFailed = 0;
  let lastPartError = null;
  for (let ci = 0; ci < nodes.length; ci++) {
    stop();
    partLabel = nodes.length > 1 ? `Часть ${ci + 1} из ${nodes.length}.` : "";
    note(nodes.length > 1 ? `Читаю комментарии: часть ${ci + 1} из ${nodes.length}…` : "Читаю комментарии…");
    frac((ci + 0.3) / (nodes.length + 1));
    try {
      await processPortion(nodes[ci], baseOffset, 0);
    } catch (pe) {
      if (pe?.cancelled || signal.aborted) throw pe;
      // размер не лечится следующими частями — дальше пробовать бессмысленно
      if (isSizeLimitError(pe) || isDailyLimitError(pe) || nodes.length === 1) throw pe;
      partsFailed++;
      lastPartError = pe;
      // не warn: сбой части обработан (панель покажет «разобрано N из M частей») и не должен
      // попадать в «Ошибки» на chrome://extensions
      console.info("часть анализа не удалась:", pe?.message || pe);
    }
    baseOffset += nodes[ci].length;
  }
  stop();
  if (partsFailed === nodes.length) throw lastPartError;
  frac(nodes.length / (nodes.length + 1));

  const topics = mergeTopics(Object.entries(topicMap).map(([name, t]) => ({ name, ids: [...t.ids], n: t.n })))
    .map((t) => ({ name: t.name, count: t.n, ids: t.ids }))
    .slice(0, 12);

  // Яркие — по одному-два из каждой части; оставляем 6 самых залайканных.
  for (const g of notableIds
    .slice()
    .sort((a, b) => (comments[b].likes || 0) - (comments[a].likes || 0))
    .slice(0, 6)) {
    notableComments.push(comments[g]);
  }

  note("Пишу итоговую сводку…");
  onUpdate({ text: "" }); // пустой текст — панель рисует заготовку строк
  // Финальный запрос идёт сразу после чанков — OTPM ещё выбран, поэтому
  // заранее ждём место в окне под его выходные токены.
  stop();
  const finIn = estimateRequestTokens(FINAL_SYSTEM, finalUser({ topics, points, sentiment, notableComments, lang }));
  // Сводка ≤380 символов ≈ 150–200 токенов: резервируем 350, а не max_tokens.
  const finSlot = await pacer.pace(finIn, 350, waitNote("Осталась итоговая сводка."));
  stop();
  note("Пишу итоговую сводку…");
  let fin = "";
  // Финал обычно последний и самый «весомый» — именно он чаще всего упирается
  // в OTPM. На OTPM ждём окно и повторяем (дробление тут невозможно), на прочих
  // ошибках — одна попытка, дальше покажем пользователю текст.
  for (let finTry = 0; finTry <= 3; finTry++) {
    stop();
    try {
      fin = await proxy.chatStream(
        [
          { role: "system", content: FINAL_SYSTEM },
          { role: "user", content: finalUser({ topics, points, sentiment, notableComments, lang }) },
        ],
        { jsonMode: false, maxTokens: 700, timeoutMs: 330000, signal },
        (full) => onUpdate({ text: tidySummary(full) })
      );
      break;
    } catch (fe) {
      if (isDailyLimitError(fe)) throw fe;
      if (isOutputLimitError(fe) && finTry < 3) {
        const waitMs = Math.max(30000, retryAfterMs(fe, 30000));
        note(`Осталась общая сводка, лимит ИИ занят — жду ~${Math.round(waitMs / 1000)} с, затем повтор…`);
        pacer.pushAfterOutputError(waitMs);
        await pause(waitMs);
        continue;
      }
      if (isRateLimitError(fe) && finTry < 3) {
        const waitMs = Math.max(20000, retryAfterMs(fe, 30000));
        note(`Бесплатный лимит ИИ занят, жду ~${Math.round(waitMs / 1000)} с, затем повтор…`);
        await pause(waitMs);
        continue;
      }
      throw fe;
    }
  }
  pacer.settle(finSlot, fin);
  const summary = tidySummary(fin) || "Сводка не получена.";
  // по каждой тональности — до 12 примеров, сначала самые залайканные
  const byLikes = (a, b) => (comments[b]?.likes || 0) - (comments[a]?.likes || 0);
  for (const k of Object.keys(sentimentIds)) sentimentIds[k] = sentimentIds[k].sort(byLikes).slice(0, 12);
  return {
    summary,
    topics,
    sentimentIds,
    points: dedupeTexts(points, 6),
    notable: notableComments,
    sentiment,
    updatedAt: Date.now(),
    commentCount: comments.length,
    analyzed: pool.length,
    ...(partsFailed ? { parts: { failed: partsFailed, total: nodes.length } } : {}),
  };
}
