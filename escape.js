// Esc во весь экран: сначала закрывает то, что открыто поверх видео (поиск по речи, клип,
// плейлисты, заметку, меню, настройки плеера), и только следующий Esc выходит из полного экрана.
// Обычно Chrome забирает Esc себе и сразу сворачивает видео — страница нажатия даже не видит.
// Поэтому на время полного экрана берём клавишу себе (Keyboard Lock API). Держим её всё время, а
// не только пока открыто окно: на каждое взятие и отпускание Chrome показывает надпись «чтобы
// выйти, нажмите Esc» — так она одна, при входе, как и раньше. Долгий Esc Chrome обрабатывает
// сам — выйти можно всегда.
(() => {
  if (globalThis.__ytcsOverlayOpen) return;
  const inShadow = (id, sel) => Boolean(document.getElementById(id)?.shadowRoot?.querySelector(sel));
  // открыто своё окно или меню: Esc закроет его (своим обработчиком), Enter — тоже его (sponsor.js)
  const ourOpen = (globalThis.__ytcsOverlayOpen = () =>
    Boolean(globalThis.__ytcsCtxMenu?.isOpen?.() || globalThis.__ytcsSpeech?.isOpen?.() || globalThis.__ytcsLookup?.isOpen?.()) ||
    Boolean(document.querySelector("#ytcs-clip, #ytcs-playlists, #ytcs-preview, .ytcs-menu.open")) ||
    inShadow("ytcs-note-editor", ".ed.show") ||
    inShadow("ytcs-download", ".pick:not([hidden])") ||
    inShadow("ytcs-tldr", ".pop:not([hidden])"));

  const kb = navigator.keyboard;
  if (window !== window.top || !kb?.lock) return; // во встроенном плеере клавишу не дают

  let held = false; // клавиша у нас
  let eating = false; // этим нажатием вышли из полного экрана — повторы и отпускание странице не нужны

  // только если Chrome не станет спрашивать разрешение (вопрос поверх видео хуже, чем было)
  async function allowed() {
    try {
      return (await navigator.permissions.query({ name: "keyboard-lock" })).state === "granted";
    } catch {
      return true; // Chrome старее этого разрешения — не спрашивает
    }
  }
  // фокус во фрейме (чат трансляции): нажатия туда нам не видны — Esc возвращаем Chrome
  const wanted = () => Boolean(document.fullscreenElement) && document.activeElement?.tagName !== "IFRAME";
  async function sync() {
    if (wanted() === held) return;
    if (held) {
      held = false;
      kb.unlock();
      return;
    }
    if (!(await allowed()) || !wanted() || held) return;
    held = true;
    try {
      await kb.lock(["Escape"]);
    } catch {
      held = false;
    }
  }
  document.addEventListener("fullscreenchange", sync);
  window.addEventListener("blur", () => setTimeout(sync, 0));
  window.addEventListener("focus", sync);

  const shown = (el) => Boolean(el?.getClientRects().length);
  // меню самого плеера: настройки, меню по правому щелчку
  const playerPopup = () => [...document.querySelectorAll("#movie_player :is(.ytp-settings-menu, .ytp-contextmenu)")].find((el) => shown(el) && getComputedStyle(el).visibility !== "hidden");

  for (const type of ["keydown", "keyup"]) {
    window.addEventListener(
      type,
      (e) => {
        if (e.key !== "Escape" || !e.isTrusted) return;
        const eat = () => {
          e.preventDefault();
          e.stopImmediatePropagation();
        };
        if (type === "keyup") {
          if (eating) eat();
          eating = false;
          return;
        }
        if (eating && e.repeat) return eat();
        eating = false;
        if (!document.fullscreenElement || e.isComposing) return;
        if (e.repeat) return eat(); // окно закрылось первым нажатием, клавишу ещё держат
        if (ourOpen() || playerPopup()) return;
        if (globalThis.__ytcsShortsEsc?.()) return eat(); // комментарии Shorts — сначала они
        eat();
        eating = true;
        document.exitFullscreen().catch(() => {});
      },
      true
    );
  }
})();
