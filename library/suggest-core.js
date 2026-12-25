// «Подходит» в окне «Сохранить в плейлисты»: какие ваши плейлисты похожи на это видео.
// Только по уже собранному каталогу «Моей библиотеки» — без сети и ИИ, сразу:
//   - в плейлисте уже лежат видео этого канала (чем их больше и чем плейлист «чище», тем выше);
//   - слова названия встречаются в названии плейлиста и в названиях его видео, в том числе
//     написанные на другом языке: «Лего» ↔ «Lego» (translit-core.js).
// Модуль чистый (без DOM), проверяется в tests/run.mjs.
import "../words-core.js"; // globalThis.__ytcsWords
import { soundIndex } from "./translit-core.js";

const { norm, tokens, stem } = globalThis.__ytcsWords;
const SKIP = new Set(["LL", "WL"]); // «Понравившиеся» и «Смотреть позже» — не по теме
const STOP = new Set("это как что для или если все всё его она они мне меня вам вас нас при без под над про так там тут уже был была были есть ещё еще the and for you your with this that from are was how why what who not new official video full видео часть серия выпуск".split(" ").map(stem));

const bag = (t) => new Set(tokens(norm(t || "")).map(stem).filter((w) => w.length > 2 && !STOP.has(w) && !/^\d+$/.test(w)));
// основа → написания в тексте; длинная основа — тоже написание («Соника» → «соник»)
const formsOf = (t) => {
  const out = new Map();
  for (const w of tokens(norm(t || ""))) {
    const s = stem(w);
    if (!out.has(s)) out.set(s, new Set(s.length > 4 ? [s] : []));
    out.get(s).add(w);
  }
  return out;
};
const chKey = (t) => norm(t || "").trim();

/** Сводка каталога: сколько видео каждого канала и слова — по плейлистам. */
export function buildProfile(cat) {
  const lists = new Map();
  const forms = new Map(); // основа → написания (до 6)
  const learn = (t) => {
    for (const [s, set] of formsOf(t)) {
      const cur = forms.get(s);
      if (!cur) forms.set(s, set);
      else for (const w of set) if (cur.size < 6) cur.add(w);
    }
  };
  for (const p of cat?.playlists || []) if (!SKIP.has(p.id)) lists.set(p.id, { id: p.id, title: p.title || "", name: bag(p.title), n: 0, ch: new Map(), words: new Map() });
  for (const v of cat?.videos || []) {
    const into = [...new Set((v.in || []).map((x) => x[0]))].map((id) => lists.get(id)).filter(Boolean);
    if (!into.length) continue;
    const w = bag(v.title);
    learn(v.title);
    const c = chKey(v.channel);
    for (const l of into) {
      l.n++;
      if (c) l.ch.set(c, (l.ch.get(c) || 0) + 1);
      for (const x of w) l.words.set(x, (l.words.get(x) || 0) + 1);
    }
  }
  for (const l of lists.values()) learn(l.title);
  // в скольких плейлистах встречается слово: общее для всех ничего не говорит
  const df = new Map();
  for (const l of lists.values()) for (const x of new Set([...l.words.keys(), ...l.name])) df.set(x, (df.get(x) || 0) + 1);
  return { lists: [...lists.values()], df, twins: soundIndex([...forms].filter(([s]) => df.has(s))) };
}

/** → [{ id, score, why }], лучшие первыми; пусто — уверенных нет. skip — какие плейлисты не предлагать. */
export function suggest(profile, video, { limit = 3, min = 2.2, skip = null } = {}) {
  const N = Math.max(1, profile.lists.length);
  // слово и его двойники на другом языке — как одно
  const forms = formsOf(video?.title);
  const words = [...bag(video?.title)].map((w) => [w, ...profile.twins(forms.get(w) || [])]);
  const c = chKey(video?.channel);
  const out = [];
  for (const l of profile.lists) {
    if (skip?.has(l.id)) continue;
    const same = (c && l.ch.get(c)) || 0;
    // один канал: 1 видео — намёк, 5 и больше — почти наверняка
    let score = same ? (1 + 1.4 * Math.log2(1 + same)) * Math.pow(same / Math.max(1, l.n), 0.2) : 0;
    let hits = 0;
    let named = false;
    for (const twins of words) {
      const idf = Math.log((N + 1) / (Math.max(...twins.map((w) => profile.df.get(w) || 0)) + 0.5));
      if (idf <= 0) continue;
      if (twins.some((w) => l.name.has(w))) {
        score += 0.6 + 1.6 * idf;
        named = true;
        hits++;
      }
      const k = twins.reduce((n, w) => n + (l.words.get(w) || 0), 0);
      // слово из одного-единственного видео — случайность, из доли плейлиста — тема
      if (k > 1) {
        score += idf * Math.min(1.2, 0.25 * Math.log2(1 + k) + 1.5 * (k / l.n));
        hits++;
      }
    }
    if (score < min || (!same && !named && hits < 2)) continue;
    const why = same > 1 ? `${same} видео этого канала` : named ? "похоже по названию" : same ? "есть видео этого канала" : "похожие видео";
    out.push({ id: l.id, score, why, sure: Boolean(same || named) });
  }
  // канал или название — надёжнее, чем общие слова: большой плейлист «обо всём» их не обгоняет
  out.sort((a, b) => b.sure - a.sure || b.score - a.score);
  // второй и третий — только если не намного слабее первого
  return out.filter((x) => x.score >= out[0].score * 0.45).slice(0, limit);
}

/** Для нескольких видео — плейлисты, которые подходят большинству. */
export function suggestMany(profile, videos, opts = {}) {
  if (videos.length < 2) return suggest(profile, videos[0], opts);
  const sum = new Map();
  for (const v of videos.slice(0, 50))
    for (const s of suggest(profile, v, { ...opts, limit: 5 })) {
      const cur = sum.get(s.id) || { id: s.id, score: 0, n: 0 };
      cur.score += s.score;
      cur.n++;
      sum.set(s.id, cur);
    }
  const total = Math.min(50, videos.length);
  return [...sum.values()]
    .filter((x) => x.n * 2 >= total)
    .sort((a, b) => b.score - a.score)
    .slice(0, opts.limit || 3)
    .map((x) => ({ id: x.id, score: x.score / total, why: `подходит ${x.n} из ${total}` }));
}
