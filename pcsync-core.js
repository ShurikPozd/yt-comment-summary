// Одна очередь и заметки на нескольких компьютерах — чистая логика без chrome.*,
// проверяется в node. Обмен с ботом — pcsync-bg.js.
//
// Общее состояние (его хранит бот, и копия есть у каждого компьютера):
//   { v: 1,
//     q:   { id: { i, a, t, c, l, s, p, pt } — видео в очереди | { o } — убрано },
//     ord: [id…], oa — порядок очереди и когда её последний раз переставляли,
//     n:   { id видео: { t, c, l, x: { имя заметки (at): { s, x, m } | { o } } } } }
//   i / o — когда добавили / убрали; p — секунда, где остановились, pt — когда;
//   m — когда заметку написали или правили. Всё в мс по часам компьютера.
//
// Сливаем поштучно: у каждого видео, места просмотра и заметки побеждает более позднее
// изменение. «Убрано» хранится отметкой — иначе видео возвращалось бы с другого компьютера.
// Поэтому порядок обмена не важен, а повтор и откат состояния у бота ничего не теряют.

const ID_RE = /^[A-Za-z0-9_-]{11}$/;
const KEEP_GONE = 180 * 24 * 3600 * 1000; // отметки «убрано» — полгода
const num = (x) => Math.max(0, Math.floor(Number(x) || 0));
const own = (o, k) => (o && Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined);

export const emptyState = () => ({ v: 1, q: {}, ord: [], oa: 0, n: {} });

/** Чужое состояние — только то, что понимаем; негодное целиком — null. */
export function cleanState(s) {
  if (!s || typeof s !== "object" || s.v !== 1 || !s.q || typeof s.q !== "object") return null;
  const out = emptyState();
  for (const [id, r] of Object.entries(s.q)) {
    if (!ID_RE.test(id) || !r) continue;
    if (num(r.i)) out.q[id] = queueRec(r);
    else if (num(r.o)) out.q[id] = { o: num(r.o) };
  }
  const seen = new Set();
  for (const id of Array.isArray(s.ord) ? s.ord : []) {
    if (!out.q[id]?.i || seen.has(id)) continue;
    seen.add(id);
    out.ord.push(id);
  }
  for (const id of Object.keys(out.q)) if (out.q[id].i && !seen.has(id)) out.ord.push(id);
  out.oa = num(s.oa);
  for (const [id, v] of Object.entries(s.n && typeof s.n === "object" ? s.n : {})) {
    if (!ID_RE.test(id) || !v?.x || typeof v.x !== "object") continue;
    const x = {};
    for (const [at, r] of Object.entries(v.x)) {
      if (!num(at) || !r) continue;
      if (num(r.m) && r.x) x[num(at)] = { s: num(r.s), x: String(r.x).slice(0, 500), m: num(r.m) };
      else if (num(r.o)) x[num(at)] = { o: num(r.o) };
    }
    if (Object.keys(x).length) out.n[id] = { t: String(v.t || "").slice(0, 300), c: String(v.c || "").slice(0, 120), l: num(v.l), x };
  }
  return out;
}

const queueRec = (r) => ({
  i: num(r.i),
  a: num(r.a),
  t: String(r.t || "").slice(0, 300),
  c: String(r.c || "").slice(0, 120),
  l: num(r.l),
  s: r.s ? 1 : 0,
  p: num(r.p),
  pt: num(r.pt),
});

const sameOrder = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

/** Что изменилось между двумя значениями хранилища — в журнал { q, p, n: {id: когда}, o: когда }. */
export function noteChanges(dirty, ch, now) {
  const d = { q: { ...dirty?.q }, p: { ...dirty?.p }, n: { ...dirty?.n }, o: num(dirty?.o) };
  if (Array.isArray(ch.queue?.newValue) && Array.isArray(ch.queue.oldValue)) {
    const was = ch.queue.oldValue.map((x) => x.id);
    const is = ch.queue.newValue.map((x) => x.id);
    const a = new Set(was);
    const b = new Set(is);
    for (const id of is) if (!a.has(id)) d.q[id] = now;
    for (const id of was) if (!b.has(id)) d.q[id] = now;
    if (!sameOrder(was.filter((x) => b.has(x)), is.filter((x) => a.has(x)))) d.o = now;
  }
  if (ch.queuePos) {
    const was = ch.queuePos.oldValue || {};
    const is = ch.queuePos.newValue || {};
    for (const id of new Set([...Object.keys(was), ...Object.keys(is)])) if (own(was, id) !== own(is, id)) d.p[id] = now;
  }
  if (ch.tcNotes) {
    const was = ch.tcNotes.oldValue || {};
    const is = ch.tcNotes.newValue || {};
    for (const id of new Set([...Object.keys(was), ...Object.keys(is)])) {
      if (JSON.stringify(own(was, id)) !== JSON.stringify(own(is, id))) d.n[id] = now;
    }
  }
  return d;
}

/**
 * Состояние этого компьютера: прошлое общее (prev) + то, что с тех пор изменилось здесь.
 * local — { queue, queuePos, tcNotes }; нет очереди в хранилище вовсе (не пустая, а нет) —
 * это не «всё убрали», прошлое остаётся. dirty — журнал, когда что менялось.
 */
export function stamp(prev, local, dirty, now) {
  const first = !prev;
  const old = prev || emptyState();
  const out = { v: 1, q: { ...old.q }, ord: old.ord, oa: old.oa, n: { ...old.n } };
  if (Array.isArray(local.queue)) {
    const pos = local.queuePos || {};
    const ids = [];
    const here = new Set();
    for (const r of local.queue) {
      if (!ID_RE.test(r?.id || "") || here.has(r.id)) continue;
      here.add(r.id);
      ids.push(r.id);
      const was = own(old.q, r.id);
      const p = num(own(pos, r.id));
      const added = num(r.addedAt);
      const rec = queueRec({ i: was?.i, a: added || was?.a, t: r.title || was?.t, c: r.channel || was?.c, l: r.len || was?.l, s: r.short, p, pt: was?.pt });
      if (!was?.i) {
        // первый обмен этого компьютера: видео добавили тогда, когда добавили, а не сейчас
        rec.i = Math.max(first ? added || 1 : own(dirty?.q, r.id) || now, num(was?.o) + 1);
        rec.pt = p ? own(dirty?.p, r.id) || (first ? rec.i : now) : 0;
      } else {
        rec.i = Math.max(was.i, num(own(dirty?.q, r.id))); // убрали и добавили снова
        if (p !== was.p) rec.pt = Math.max(own(dirty?.p, r.id) || now, num(was.pt) + 1);
      }
      out.q[r.id] = rec;
    }
    for (const [id, r] of Object.entries(old.q)) if (r.i && !here.has(id)) out.q[id] = { o: Math.max(own(dirty?.q, id) || now, r.i + 1) };
    const known = new Set(old.ord);
    if (!sameOrder(old.ord.filter((x) => here.has(x)), ids.filter((x) => known.has(x)))) out.oa = Math.max(num(dirty?.o) || now, old.oa + 1);
    out.ord = ids;
  }
  if (local.tcNotes && typeof local.tcNotes === "object") {
    for (const id of new Set([...Object.keys(old.n), ...Object.keys(local.tcNotes)])) {
      if (!ID_RE.test(id)) continue;
      const was = own(old.n, id);
      const v = own(local.tcNotes, id);
      const when = own(dirty?.n, id) || now;
      const x = { ...was?.x };
      const here = new Set();
      for (const it of Array.isArray(v?.items) ? v.items : []) {
        const at = num(it?.at);
        if (!at || !it.text) continue;
        here.add(String(at));
        const w = own(x, at);
        if (w?.m && w.x === it.text && w.s === num(it.t)) continue;
        x[at] = { s: num(it.t), x: String(it.text), m: Math.max(w ? when : first ? at : when, num(w?.m || w?.o) + (w ? 1 : 0)) };
      }
      for (const [at, w] of Object.entries(x)) if (w.m && !here.has(at)) x[at] = { o: Math.max(when, w.m + 1) };
      if (Object.keys(x).length) out.n[id] = { t: v?.title || was?.t || "", c: v?.channel || was?.c || "", l: num(v?.len || was?.l), x };
    }
  }
  return out;
}

function mergeRec(a, b) {
  if (!a || !b) return a || b;
  if (!a.i || !b.i) {
    const live = a.i ? a : b.i ? b : null;
    if (!live) return a.o >= b.o ? a : b;
    const gone = live === a ? b : a;
    return live.i >= gone.o ? live : gone;
  }
  // поровну — как в общем (b): иначе два компьютера без конца перебивали бы друг друга
  const [x, y] = a.i > b.i ? [a, b] : [b, a];
  const p = a.pt > b.pt ? a : b;
  return { i: x.i, a: x.a || y.a, t: x.t || y.t, c: x.c || y.c, l: x.l || y.l, s: x.s, p: p.p, pt: p.pt };
}

// порядок main; чего в нём нет — сразу за тем видео, за которым оно стоит в other
function mergeOrder(main, other, live) {
  const inMain = new Set(main);
  const after = new Map();
  let anchor = null;
  for (const id of other) {
    if (inMain.has(id)) anchor = id;
    else if (live.has(id)) after.set(anchor, [...(after.get(anchor) || []), id]);
  }
  const out = [...(after.get(null) || [])];
  for (const id of main) out.push(...(live.has(id) ? [id] : []), ...(after.get(id) || []));
  return out;
}

/** Слить своё состояние (a) с общим (b). */
export function merge(a, b) {
  const out = emptyState();
  for (const id of new Set([...Object.keys(b.q), ...Object.keys(a.q)])) out.q[id] = mergeRec(own(a.q, id), own(b.q, id));
  const live = new Set(Object.keys(out.q).filter((id) => out.q[id].i));
  const [main, other] = a.oa > b.oa ? [a, b] : [b, a];
  out.ord = mergeOrder(main.ord, other.ord, live);
  out.oa = main.oa;
  for (const id of new Set([...Object.keys(b.n), ...Object.keys(a.n)])) {
    const x = own(a.n, id);
    const y = own(b.n, id);
    if (!x || !y) {
      out.n[id] = x || y;
      continue;
    }
    const items = { ...y.x };
    for (const [at, r] of Object.entries(x.x)) {
      const w = own(items, at);
      const [tr, tw] = [r.m || r.o, w ? w.m || w.o : 0];
      if (!w || tr > tw || (tr === tw && r.m && !w.m)) items[at] = r;
    }
    out.n[id] = { t: y.t || x.t, c: y.c || x.c, l: y.l || x.l, x: items };
  }
  return out;
}

/** Старые отметки «убрано» больше не нужны: все компьютеры о них давно знают. */
export function prune(s, now) {
  const stale = (r) => r.o && r.o < now - KEEP_GONE;
  const n = {};
  for (const [id, v] of Object.entries(s.n)) {
    const x = Object.fromEntries(Object.entries(v.x).filter(([, r]) => !stale(r)));
    if (Object.keys(x).length) n[id] = { ...v, x };
  }
  return { ...s, q: Object.fromEntries(Object.entries(s.q).filter(([, r]) => !stale(r))), n };
}

/** Одинаковы ли состояния (порядок ключей не важен). */
export function sameState(a, b) {
  const flat = (v) =>
    Array.isArray(v) || !v || typeof v !== "object" ? v : Object.fromEntries(Object.keys(v).sort().map((k) => [k, flat(v[k])]));
  return JSON.stringify(flat(a)) === JSON.stringify(flat(b));
}

/** Что записать в хранилище, чтобы оно стало как состояние s: только изменившиеся ключи. */
export function applyState(s, local) {
  const patch = {};
  const queue = Array.isArray(local.queue) ? local.queue : [];
  const byId = new Map(queue.map((x) => [x.id, x]));
  const next = s.ord.map((id) => {
    const r = s.q[id];
    const cur = byId.get(id);
    return { ...cur, id, title: r.t, channel: r.c, len: r.l, short: Boolean(r.s), addedAt: r.a || cur?.addedAt || r.i };
  });
  if (!sameState(next, queue) && (next.length || queue.length)) patch.queue = next;
  const pos = { ...local.queuePos };
  for (const x of queue) if (!s.q[x.id]?.i) delete pos[x.id];
  for (const id of s.ord) {
    if (s.q[id].p) pos[id] = s.q[id].p;
    else delete pos[id];
  }
  if (!sameState(pos, local.queuePos || {})) patch.queuePos = pos;
  const notes = {};
  for (const [id, v] of Object.entries(s.n)) {
    const items = Object.entries(v.x)
      .filter(([, r]) => r.m)
      .map(([at, r]) => ({ t: r.s, text: r.x, at: Number(at) }))
      .sort((a, b) => a.t - b.t || a.at - b.at);
    if (!items.length) continue;
    const cur = own(local.tcNotes, id);
    const same = cur && sameState(cur.items, items) && cur.title === v.t && cur.channel === v.c && num(cur.len) === v.l;
    notes[id] = same ? cur : { title: v.t, channel: v.c, len: v.l, at: Math.max(...Object.values(v.x).map((r) => r.m || 0)), items };
  }
  if (!sameState(notes, local.tcNotes || {})) patch.tcNotes = notes;
  return patch;
}
