"use strict";

// «Перевод слова» (lookup.js) — чистая логика без DOM, проверяется в tests/run.mjs:
// какие фразы показать к этому моменту, разбивка на слова, предложение вокруг слова.
// Фразы — сегменты расшифровки { t, text } (transcript.js): у них есть только начало.
(() => {
  if (globalThis.__ytcsLookupCore) return;

  const BACK = 15; // столько последних секунд видно сразу
  const MIN_ROWS = 3;
  const MAX_ROWS = 7;
  const MAX_SENT = 260; // длина предложения для перевода, символов

  const clean = (segs) =>
    (segs || [])
      .map((s) => ({ t: Number(s?.t), text: String(s?.text || "").replace(/\s+/g, " ").trim() }))
      .filter((s) => Number.isFinite(s.t) && s.text)
      .sort((a, b) => a.t - b.t);

  /** Фраза, которая звучит в момент time (или последняя прозвучавшая); до первой — -1 */
  function indexAt(segs, time) {
    let lo = 0;
    let hi = segs.length - 1;
    let r = -1;
    while (lo <= hi) {
      const m = (lo + hi) >> 1;
      if (segs[m].t <= time + 0.05) {
        r = m;
        lo = m + 1;
      } else hi = m - 1;
    }
    return r;
  }

  /** С какой фразы показывать: последние 15 секунд, но не меньше трёх фраз и не больше семи */
  function firstShown(segs, i, time) {
    let j = i;
    while (j > 0 && i - j + 1 < MAX_ROWS && (segs[j].t > time - BACK || i - j + 1 < MIN_ROWS)) j--;
    return Math.max(0, j);
  }

  /**
   * Где кончается фраза i: начало следующей. До неё долгая тишина (или фраза последняя) — считаем по
   * длине текста, не быстрее 10 знаков в секунду; не короче 1,2 с.
   */
  function endOf(segs, i, duration) {
    const { t, text } = segs[i];
    const said = text.length / 10;
    const next = segs[i + 1]?.t;
    const end = next == null ? t + Math.max(4, said) : Math.min(t + Math.max(12, said), Math.max(t + 1.2, next));
    return duration > 0 ? Math.min(end, duration - 0.05) : end;
  }

  // Слова — Intl.Segmenter: «don't» — одно слово, японский и китайский делятся без пробелов
  const segmenters = new Map();
  function segmenter(lang) {
    if (!segmenters.has(lang)) {
      let s;
      try {
        s = new Intl.Segmenter(lang || undefined, { granularity: "word" });
      } catch (e) {
        s = new Intl.Segmenter(undefined, { granularity: "word" });
      }
      segmenters.set(lang, s);
    }
    return segmenters.get(lang);
  }
  /** Текст по кускам: [{ s, a, word }] — a: место в строке, word: слово (по нему можно щёлкнуть) */
  const tokens = (text, lang = "") => [...segmenter(lang).segment(String(text))].map((x) => ({ s: x.segment, a: x.index, word: Boolean(x.isWordLike) }));

  /** Выбранное от места a в строке i до места b в строке j (b — конец последнего слова) */
  function picked(segs, i, a, j, b) {
    if (i === j) return segs[i].text.slice(a, b);
    const mid = segs.slice(i + 1, j).map((s) => s.text);
    return [segs[i].text.slice(a), ...mid, segs[j].text.slice(0, b)].join(" ");
  }

  // Конец предложения: точка и пробел (не «3.5», не «Mr. », не «U.S.», не инициал)
  const STOP = /[.!?…。！？]["'»”’)\]]*(?=\s|$)/g;
  const ABBR = /(?:^|[\s("'«“])(?:Mr|Mrs|Ms|Dr|St|vs|Jr|Sr|Prof|[A-HJ-Za-z]|(?:[A-Za-z]\.)+[A-Za-z])\.$/;
  function stops(text) {
    const out = [];
    for (const m of text.matchAll(STOP)) {
      const end = m.index + m[0].length;
      if (m[0][0] === "." && ABBR.test(text.slice(0, m.index + 1))) continue;
      out.push(end);
    }
    return out;
  }

  /**
   * Предложение вокруг выбранного (строки i…j, места a и b). У своих субтитров автора есть точки —
   * предложение собирается через границы строк; у автоматических их нет — берём строки целиком.
   */
  function sentence(segs, i, a, j, b) {
    let lo = i;
    let hi = j;
    const near = segs.slice(Math.max(0, i - 3), j + 4);
    const marked = near.filter((s) => stops(s.text).length).length;
    if (!marked) return picked(segs, i, 0, j, segs[j].text.length);
    const own = picked(segs, i, a, j, b);
    // только своё предложение: после последней точки перед словом и до первой точки после него
    // (точка может стоять вплотную к выбранному: «Mr» + «.»)
    let head = segs[i].text.slice(0, a);
    let tail = segs[j].text.slice(b);
    const last = own.slice(own.lastIndexOf(" ") + 1);
    const from = (s) => stops(s).at(-1) || 0;
    const to = (s) => (stops(last + s).find((x) => x > last.length) ?? last.length + s.length) - last.length;
    const closed = (s) => to(s) < s.length || stops(last + s).includes(last.length + s.length);
    const size = () => head.length - from(head) + own.length + to(tail);
    while (!from(head) && lo > 0 && i - lo < 3 && segs[lo].t - segs[lo - 1].t < 16) {
      const more = segs[lo - 1].text;
      if (from(more) === more.length || size() + more.length - from(more) > MAX_SENT) break;
      head = more + " " + head;
      lo--;
    }
    while (!closed(tail) && hi < segs.length - 1 && hi - j < 3 && segs[hi + 1].t - segs[hi].t < 16) {
      const more = segs[hi + 1].text;
      if (size() + (stops(more)[0] ?? more.length) > MAX_SENT) break;
      tail += " " + more;
      hi++;
    }
    return (head.slice(from(head)) + own + tail.slice(0, to(tail))).replace(/\s+/g, " ").trim();
  }

  /** Соседние фразы для «Уточнить перевод»: выбранные строки и вокруг них — до 450 знаков раньше и до 250 позже */
  function around(segs, i, j, before = 450, after = 250) {
    let lo = i;
    let hi = j;
    for (let n = 0; lo > 0 && (n += segs[lo - 1].text.length + 1) <= before; ) lo--;
    for (let n = 0; hi < segs.length - 1 && (n += segs[hi + 1].text.length + 1) <= after; ) hi++;
    return segs.slice(lo, hi + 1).map((s) => s.text).join(" ");
  }

  // Переводчик любит начинать с большой буквы и ставить точку — у слова им не место
  function tidy(src, tr) {
    let s = String(tr || "").trim();
    if (!/[.!?…]$/.test(src)) s = s.replace(/(?<!\.)\.$/, "");
    const first = String(src).trim()[0] || "";
    if (s && first !== first.toUpperCase() && s.slice(1) === s.slice(1).toLowerCase()) s = s[0].toLowerCase() + s.slice(1);
    return s;
  }
  // «СУБТИТРЫ БОЛЬШИМИ БУКВАМИ» переводятся хуже — обычными (короткое — может быть сокращением)
  const soften = (s) => (s.length > 4 && s === s.toUpperCase() && s !== s.toLowerCase() ? s.toLowerCase() : s);

  /** Кусочки со всего видео — по ним определяется язык: по одному слову легко ошибиться */
  function sample(segs, n = 14) {
    const step = Math.max(1, segs.length / n);
    const out = [];
    for (let i = 0; i < segs.length; i += step) out.push(segs[Math.floor(i)].text);
    return out.join(" ").slice(0, 1500);
  }
  /** Русский виден по буквам, без определителя: кириллица без украинских и других своих букв */
  function russian(text) {
    const s = String(text);
    const all = (s.match(/\p{L}/gu) || []).length;
    const cyr = (s.match(/\p{Script=Cyrillic}/gu) || []).length;
    return all > 0 && cyr / all > 0.6 && !/[іїєґўјљњћђџқңғүұһөәӣӯ]/iu.test(s) && /[ыэё]/iu.test(s);
  }

  globalThis.__ytcsLookupCore = { BACK, MIN_ROWS, MAX_ROWS, clean, indexAt, firstShown, endOf, tokens, picked, sentence, around, tidy, soften, sample, russian };
})();
