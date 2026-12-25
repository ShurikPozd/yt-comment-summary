// Данные обновились — блок рисуется заново. Чтобы человек этого не заметил: открытый
// список не захлопывается, а фокус (Tab, стрелки) остаётся на той же кнопке.

/** Человек сейчас в поле или в списке: буквы и стрелки — туда, а не страничным клавишам.
    В раскрытом списке нажатия приходят от его строки (option). */
export const inField = (t) => Boolean(t?.isContentEditable || t?.closest?.("input, textarea, select"));

/** Открытый список внутри root. */
export const openList = (root) => [...root.querySelectorAll("select")].find((s) => s.matches(":open")) || null;

/** Выполнить fn, когда список закроют (сразу он закрываться не обязан). */
const waiting = new WeakSet();
export function onListClosed(sel, fn) {
  if (waiting.has(sel)) return;
  waiting.add(sel);
  const t = setInterval(() => {
    if (sel.isConnected && sel.matches(":open")) return;
    clearInterval(t);
    waiting.delete(sel);
    fn();
  }, 200);
}

// Как найти этот же элемент после перерисовки: по id или по data-полям
function mark(el) {
  if (el.id) return `#${CSS.escape(el.id)}`;
  const data = [...el.attributes].filter((a) => a.name.startsWith("data-") && a.name !== "data-sure");
  return el.tagName.toLowerCase() + data.map((a) => `[${a.name}="${CSS.escape(a.value)}"]`).join("");
}

/** Перерисовать root функцией paint, вернув фокус туда, где он был. */
export function keepFocus(root, paint) {
  const el = document.activeElement;
  if (!el || el === document.body || !root.contains(el)) return paint();
  const q = mark(el);
  const i = [...root.querySelectorAll(q)].indexOf(el);
  const out = paint();
  if (!el.isConnected && (!document.activeElement || document.activeElement === document.body)) root.querySelectorAll(q)[i]?.focus({ preventScroll: true });
  return out;
}
