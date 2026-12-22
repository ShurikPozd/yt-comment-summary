// «Проверка подписок»: чистая логика без страницы — разбор открытой ленты канала
// (RSS, последние 15 видео) и признаки «давно молчит» / «похоже, канал сменил хозяина».
// Это подсказки с причинами, а не приговор. Проверяется в tests/run.mjs.

const DAY = 864e5;
export const QUIET = [180, 365, 730]; // дней тишины на выбор

const unxml = (s) =>
  String(s || "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .trim();

// → [{ id, title, at, views }], новые сверху
export function parseRss(xml) {
  const out = [];
  for (const m of String(xml || "").matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
    const pick = (re) => re.exec(m[1])?.[1] || "";
    const at = Date.parse(pick(/<published>([^<]+)</));
    const id = pick(/<yt:videoId>([\w-]{11})</);
    if (!id || !at) continue;
    out.push({ id, title: unxml(pick(/<title>([\s\S]*?)<\/title>/)), at, views: Number(pick(/<media:statistics[^>]*views="(\d+)"/)) || 0 });
  }
  return out.sort((a, b) => b.at - a.at);
}

const median = (a) => {
  const s = [...a].sort((x, y) => x - y);
  return s.length ? s[Math.floor(s.length / 2)] : 0;
};
// доля кириллицы среди букв названий; букв почти нет — null
function cyr(items) {
  const t = items.map((x) => x.title).join(" ");
  const c = (t.match(/[а-яёіїєґ]/gi) || []).length;
  const l = (t.match(/[a-z]/gi) || []).length;
  return c + l < 20 ? null : c / (c + l);
}
// основы слов от 4 букв — грубо, чтобы сравнить темы
const stems = (items) =>
  new Set(
    items
      .flatMap((x) => x.title.toLowerCase().replace(/ё/g, "е").match(/\p{L}{4,}/gu) || [])
      .map((w) => w.slice(0, 5))
  );

// промежуток словами: «8 месяцев», «год», «3 года», «11 лет»
export function span(ms) {
  const word = (n, one, few, many) => {
    const d = n % 100;
    return d > 10 && d < 20 ? many : n % 10 === 1 ? one : n % 10 > 1 && n % 10 < 5 ? few : many;
  };
  const m = Math.max(1, Math.round(ms / (30.4 * DAY)));
  if (m < 12) return m === 1 ? "месяц" : `${m} ${word(m, "месяц", "месяца", "месяцев")}`;
  const y = Math.floor(m / 12);
  return y === 1 ? "год" : `${y} ${word(y, "год", "года", "лет")}`;
}

// items — новые сверху. → { last, quiet (дней), reasons: [строка], odd }
export function judge(items, now = Date.now()) {
  const last = items[0]?.at || 0;
  const res = { last, quiet: last ? Math.floor((now - last) / DAY) : null, reasons: [], odd: false };
  if (items.length < 8) return res;
  const cut = Math.min(5, Math.floor(items.length / 2));
  let fresh = items.slice(0, cut);
  let old = items.slice(cut);

  // долгая тишина, а потом снова видео — делим «до» и «после» по ней
  let gap = 0;
  let at = -1;
  for (let i = 0; i < items.length - 1; i++) {
    const g = items[i].at - items[i + 1].at;
    if (g > gap) [gap, at] = [g, i + 1];
  }
  const woke = gap >= 180 * DAY && at >= 2 && items.length - at >= 3;
  if (woke) [fresh, old] = [items.slice(0, at), items.slice(at)];

  const a = cyr(old);
  const b = cyr(fresh);
  const lang = a != null && b != null && Math.abs(a - b) >= 0.6;
  if (lang) res.reasons.push(a > b ? "названия были на русском, теперь на другом языке" : "названия были на другом языке, теперь на русском");
  if (woke) res.reasons.push(`молчал ${span(gap)}, потом начал снова`);

  let weak = 0;
  const so = stems(old);
  const sf = stems(fresh);
  if (so.size >= 12 && sf.size >= 8 && ![...sf].some((w) => so.has(w))) {
    weak++;
    res.reasons.push("в новых названиях ни одного слова из прежних");
  }
  const step = (list) => median(list.slice(0, -1).map((x, i) => x.at - list[i + 1].at));
  const s1 = step(fresh);
  const s0 = step(old);
  if (fresh.length >= 4 && old.length >= 4 && s1 > 0 && s1 < DAY && s0 > s1 * 8) {
    weak++;
    res.reasons.push("видео стали выходить намного чаще");
  }
  const settled = fresh.filter((x) => now - x.at > 3 * DAY && x.views > 0);
  const v0 = median(old.map((x) => x.views).filter(Boolean));
  const v1 = median(settled.map((x) => x.views));
  if (settled.length >= 3 && v0 > 2000 && v1 * 20 < v0) {
    weak++;
    res.reasons.push(`просмотров стало примерно в ${Math.round(v0 / Math.max(1, v1))} раз меньше`);
  }
  res.odd = lang || (woke && weak > 0) || weak > 1;
  return res;
}
