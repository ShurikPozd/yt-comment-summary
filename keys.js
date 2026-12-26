// Свои горячие клавиши (settings.xKeys, выбираются в настройках панели). Стоит раньше всех
// наших обработчиков клавиш и подменяет им код нажатия: вы нажали своё сочетание — они
// «видят» клавиши по умолчанию; клавишу по умолчанию освободили — не видят ничего.
// Подмена живёт только в изолированном мире расширения: YouTube видит настоящее нажатие.
(() => {
  if (globalThis.__ytcsKeys) return;
  const C = globalThis.__ytcsKeysCore;
  if (!C) return;
  globalThis.__ytcsKeys = true;
  let custom = null;
  let last = null; // держим событие, чтобы браузер не пересоздал его обёртку вместе с подменой

  const typing = (t) => Boolean(t && (t.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName)));
  // Alt+Shift+буква, которую Chrome не узнал из-за раскладки (см. commandFor) — фон решит, чья она
  window.addEventListener(
    "keydown",
    (e) => {
      if (!e.isTrusted || !C.isCommandPress(e) || typing(e.composedPath()[0])) return;
      try {
        chrome.runtime.sendMessage({ type: "key:command", code: e.code }).catch(() => {});
      } catch (err) {
        /* расширение обновилось — до F5 */
      }
    },
    true
  );
  window.addEventListener(
    "keydown",
    (e) => {
      if (!custom || typing(e.composedPath()[0])) return;
      const r = C.resolve(custom, C.comboOf(e));
      if (!r) return;
      last = e;
      const as = r === "mute" ? { code: "", key: "" } : { ...r, key: "" };
      for (const k in as) Object.defineProperty(last, k, { value: as[k], configurable: true });
    },
    true
  );

  const apply = (s) => (custom = s?.xKeys && Object.keys(s.xKeys).length ? C.withOff(s) : null);
  try {
    chrome.storage.local.get("settings").then((o) => apply(o.settings), () => {});
    chrome.storage.onChanged.addListener((ch, area) => area === "local" && ch.settings && apply(ch.settings.newValue));
  } catch (e) {
    /* расширение обновилось — клавиши по умолчанию до F5 */
  }
})();
