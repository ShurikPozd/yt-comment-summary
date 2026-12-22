"use strict";

// «Чистая главная» — чистая логика: прятать ли карточку ленты. Проверяется в tests/run.mjs.
(() => {
  if (globalThis.__ytcsFeedCore) return;

  const flat = (s) => String(s || "").toLowerCase().replace(/ё/g, "е").replace(/\s+/g, " ").trim();
  const num = (v) => (Number(v) > 0 ? Number(v) : 0);

  function rules(s) {
    const r = {
      shorts: Boolean(s?.xFeedShorts),
      watched: Boolean(s?.xFeedWatched),
      min: num(s?.xFeedMin) * 60,
      max: num(s?.xFeedMax) * 60,
      words: [...new Set(String(s?.xFeedWords || "").split(/[\n,;]+/).map(flat).filter((w) => w.length > 1))],
    };
    r.any = Boolean(r.shorts || r.watched || r.min || r.max || r.words.length);
    return r;
  }

  // card: { title, channel, len (с, 0 — неизвестно), seen (0…100 %), short } → причина или ""
  function why(card, r) {
    if (card.short) return r.shorts ? "shorts" : "";
    if (r.watched && card.seen >= 85) return "watched";
    if (card.len > 0 && ((r.min && card.len < r.min) || (r.max && card.len > r.max))) return "length";
    if (r.words.length) {
      const t = flat(card.title);
      const c = flat(card.channel);
      if (r.words.some((w) => t.includes(w) || c.includes(w))) return "words";
    }
    return "";
  }

  globalThis.__ytcsFeedCore = { rules, why };
})();
