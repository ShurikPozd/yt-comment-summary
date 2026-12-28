// Одно имя на двух языках: «Лего» ↔ «Lego», «Соник» ↔ «Sonic», «Майнкрафт» ↔ «Minecraft».
// Слова сравниваются по звучанию, без словаря и сети; перевод по смыслу («Человек-паук» ↔
// «Spider-Man») так не узнать. Для «Подходит» (suggest-core.js). Чистый модуль, проверяется в tests/run.mjs.

import "../page-core.js"; // globalThis.__ytcsPage: сравнение одно и для поиска плейлистов на странице
export const { sound, alike } = globalThis.__ytcsPage;
const { bones, isCyr } = globalThis.__ytcsPage;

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
