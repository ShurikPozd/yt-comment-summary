"use strict";

// Комментарии под видео — чистая логика без страницы (проверяется в tests/run.mjs):
//  - timecodes / marksOf: таймкоды из комментариев → метки для полосы прогресса;
//  - foreign: комментарий на другом языке (показывать «Перевести»).
(() => {
  if (globalThis.__ytcsCommentsCore) return;

  const TC = /(?<![\d:.,])(?:(\d{1,2}):)?(\d{1,3}):([0-5]\d)(?![\d:])/g;
  const secs = (h, m, s) => (Number(h) || 0) * 3600 + Number(m) * 60 + Number(s);
  const trim = (s) => s.replace(/^[\s\-–—:|•.,)\]]+|[\s\-–—:|•,([]+$/g, "").replace(/\s+/g, " ").trim();

  // «1:23 текст» построчно → [{ t, text }]; у строки из одного таймкода подпись — весь комментарий
  function timecodes(text) {
    const out = [];
    const all = trim(String(text || "").replace(TC, " "));
    for (const line of String(text || "").split(/\n+/)) {
      const found = [...line.matchAll(TC)].filter((m) => !(m[1] && Number(m[2]) > 59));
      if (!found.length) continue;
      const label = trim(line.replace(TC, " ")) || all;
      for (const m of found.slice(0, 4)) out.push({ t: secs(m[1], m[2], m[3]), text: label.slice(0, 200) });
    }
    return out;
  }

  // comments: [{ text, likes }] → не больше max меток. Рядом стоящие (до gap секунд) — одна,
  // с подписью из комментария, где больше лайков; важнее те моменты, о которых пишут чаще.
  function marksOf(comments, duration, { max = 14, gap = 0 } = {}) {
    if (!(duration > 60)) return [];
    const near = gap || Math.max(5, duration / 120);
    const hits = [];
    for (const c of comments || []) {
      const seen = new Set();
      for (const h of timecodes(c.text)) {
        if (h.t < 3 || h.t > duration - 2 || seen.has(h.t)) continue;
        seen.add(h.t);
        hits.push({ ...h, w: 1 + Math.log2(1 + (Number(c.likes) || 0)) });
      }
    }
    hits.sort((a, b) => b.w - a.w);
    const groups = [];
    for (const h of hits) {
      const g = groups.find((x) => Math.abs(x.t - h.t) <= near);
      if (!g) groups.push({ t: h.t, text: h.text, w: h.w });
      else {
        g.w += h.w;
        g.text ||= h.text;
      }
    }
    return groups
      .filter((g) => g.text)
      .sort((a, b) => b.w - a.w)
      .slice(0, max)
      .sort((a, b) => a.t - b.t)
      .map(({ t, text }) => ({ t, text }));
  }

  // Не по-русски: букв хотя бы четыре и кириллицы меньше половины
  function foreign(text) {
    const s = String(text || "").replace(/https?:\/\/\S+|@[\w.-]+/g, " ");
    const all = (s.match(/\p{L}/gu) || []).length;
    const cyr = (s.match(/\p{Script=Cyrillic}/gu) || []).length;
    return all >= 4 && cyr / all < 0.5;
  }

  globalThis.__ytcsCommentsCore = { timecodes, marksOf, foreign };
})();
