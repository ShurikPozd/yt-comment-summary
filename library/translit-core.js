// Одно имя на двух языках: «Лего» ↔ «Lego», «Соник» ↔ «Sonic», «Майнкрафт» ↔ «Minecraft».
// Слова сравниваются по звучанию, без словаря и сети; перевод по смыслу («Человек-паук» ↔
// «Spider-Man») так не узнать. Для «Подходит» (suggest-core.js). Чистый модуль, проверяется в tests/run.mjs.

const CYR = {
  а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ж: "J", з: "z", и: "i", й: "i", к: "k", л: "l", м: "m", н: "n", о: "o", п: "p",
  р: "r", с: "s", т: "t", у: "u", ф: "f", х: "h", ц: "ts", ч: "C", ш: "S", щ: "S", ъ: "", ы: "i", ь: "", э: "e", ю: "iu", я: "ia",
};
const single = (s) => s.replace(/(.)\1+/g, "$1");
const isCyr = (w) => /^[а-яё]+$/.test(w);
const isLat = (w) => /^[a-z]+$/.test(w);

/** Как слово звучит (условная запись); "" — не русское и не английское слово. */
export function sound(w) {
  if (isCyr(w)) return single(w.replace(/дж/g, "J").replace(/./g, (c) => (c === "J" ? c : CYR[c] ?? "")));
  if (!isLat(w)) return "";
  return single(
    w
      .replace(/tch|ch/g, "C").replace(/sch|sh/g, "S").replace(/zh|j/g, "J").replace(/kh/g, "h").replace(/ph/g, "f").replace(/th/g, "t")
      .replace(/ck/g, "k").replace(/qu/g, "kv").replace(/x/g, "ks").replace(/ee|ea/g, "i").replace(/oo/g, "u").replace(/ow/g, "ou")
      .replace(/c(?=[eiy])/g, "s").replace(/[cq]/g, "k").replace(/w/g, "v").replace(/y/g, "i")
  );
}

// костяк: согласные и отметка гласной в начале
const bones = (s) => single((/^[aeiou]/.test(s) ? "." : "") + s.replace(/[aeiou]/g, ""));
const vowels = (s) => (s.match(/[aeiou]+/g) || []).length;

function distance(a, b) {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let k = 1; k <= b.length; k++) next[k] = Math.min(row[k] + 1, next[k - 1] + 1, row[k - 1] + (a[i - 1] === b[k - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}

/** Похоже ли звучат две записи (sound). Короткие — только одинаковые, длинные — с разницей в гласных. */
export function alike(a, b) {
  if (a.length < 4 || b.length < 4) return false;
  if (a === b) return true;
  const c = bones(a);
  if (c.length < 4 || c !== bones(b)) return false;
  const [x, y] = [a, b].map((s) => s.replace(/e$/, "")); // немая «e» на конце: Fortnite
  if (Math.abs(vowels(x) - vowels(y)) > (c.length > 4 ? 1 : 0)) return false;
  return distance(x, y) <= Math.max(x.length, y.length) * 0.34;
}

/** Указатель слов: words — [[ключ, [написания]]]. twins(написания) → ключи, что звучат так же на другом языке. */
export function soundIndex(words) {
  const by = new Map(); // "язык:костяк" → [{ key, s }]
  for (const [key, forms] of words)
    for (const w of forms) {
      const s = sound(w);
      if (s.length < 4) continue;
      const k = (isCyr(w) ? "c:" : "l:") + bones(s);
      if (!by.has(k)) by.set(k, []);
      by.get(k).push({ key, s });
    }
  return (forms) => {
    const out = new Set();
    for (const w of forms) {
      const s = sound(w);
      if (s.length < 4) continue;
      for (const x of by.get((isCyr(w) ? "l:" : "c:") + bones(s)) || []) if (alike(s, x.s)) out.add(x.key);
    }
    return out;
  };
}
