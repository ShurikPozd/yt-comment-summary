// Shorts: «Сохранить» открывает наше окно плейлистов, а подписи при открытых комментариях
// не закрывают ролик (settings.xShortsClear, включено).
//
// В колонку кнопок YouTube ничего не вставляем: при листании он переставляет одну и ту же колонку,
// и чужой элемент в ней ломал перерисовку — пропадали все кнопки и название. Поэтому кнопка
// родная, а щелчок по ней перехватываем раньше YouTube.
(() => {
  if (globalThis.__ytcsShorts) return;
  globalThis.__ytcsShorts = true;
  const inShorts = () => location.pathname.startsWith("/shorts/");

  // ---------- «Сохранить» ----------
  // Родная с первого нажатия молча кладёт ролик в «Saved Shorts». Уже сохранён ею (нажата) —
  // не трогаем: она открывает список и ничего сама не добавляет. Не вошли — там ссылка на вход.
  const SAVE = "ytd-shorts reel-action-bar-view-model > toggle-button-view-model";
  window.addEventListener(
    "click",
    (e) => {
      if (!inShorts() || !e.isTrusted) return;
      const btn = e.target.closest?.(SAVE)?.querySelector("button");
      const lazy = globalThis.__ytcsLazy;
      if (!btn || btn.getAttribute("aria-pressed") === "true" || !lazy?.alive()) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      lazy.load("playlists").then((ok) => {
        if (ok) void globalThis.__ytcsPlaylists.open();
        else globalThis.__ytcsPageToast?.("Не получилось открыть плейлисты — обновите страницу (F5)", "err");
      });
    },
    true
  );

  // ---------- подписи при открытых комментариях ----------
  // Канал, название и звук YouTube кладёт прямо на ролик. Ставим их слева от него, как при закрытых
  // комментариях; места мало — сдвигаем ролик к комментариям, а если не хватает и так —
  // подписи видны, только пока мышь на ролике.
  const GAP = 24; // от подписей до ролика и до края
  const WANT = 360; // удобная ширина подписей
  const MIN = 190; // уже — кнопка «Подписаться» и название не помещаются
  const root = document.documentElement;
  const HOST = "ytd-shorts[is-watch-while-mode]";
  const META = ".ytReelPlayerOverlayViewModelMetadataContainer";
  let on = true;

  const css = document.createElement("style");
  css.id = "ytcs-shorts";
  css.textContent = `
    /* сдвинутое не должно удлинять ленту вправо: YouTube прокручивал её вбок */
    html[data-ytcs-smeta="side"] ${HOST} #shorts-inner-container { overflow-x: clip; }
    html[data-ytcs-smeta="side"] ${HOST} #shorts-inner-container > * { translate: var(--ytcs-sx, 0px) 0; }
    html[data-ytcs-smeta] ${HOST} #experiment-overlay { overflow: visible !important; }
    html[data-ytcs-smeta="side"] ${HOST} ${META} { position: absolute !important; right: 100%; bottom: 0; width: var(--ytcs-sw) !important; max-width: none !important;
      margin: 0 ${GAP}px 0 0 !important; padding: 0 0 12px !important; box-sizing: border-box; background: none !important; }
    html[data-ytcs-smeta="side"] ${HOST} ${META} + * { margin-left: auto; } /* колонка кнопок остаётся справа от ролика */
    /* на странице, а не на видео: цвет текста — как у страницы */
    html[data-ytcs-smeta="side"]:not([dark]) ${HOST} ${META} :is(span, a, h2, yt-formatted-string):not(button *, a[class*="ButtonShape"] *, a[class*="ButtonShape"]) { color: var(--yt-spec-text-primary, #0f0f0f) !important; text-shadow: none !important; }
    html[data-ytcs-smeta="hover"] ${HOST} ${META} { opacity: 0; transition: opacity .15s ease; }
    html[data-ytcs-smeta="hover"] ${HOST} ytd-reel-video-renderer:hover ${META},
    html[data-ytcs-smeta="hover"] ${HOST} ytd-reel-video-renderer-cow:hover ${META},
    html[data-ytcs-smeta="hover"] ${HOST} ${META}:focus-within { opacity: 1; }`;

  const visible = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.top < innerHeight - 40 && r.bottom > 80 ? r : null;
  };
  function place() {
    const host = inShorts() && on ? document.querySelector(HOST) : null;
    const video = host && [...host.querySelectorAll("#shorts-player")].map(visible).find(Boolean);
    const panel = host && visible(host.querySelector("#anchored-panel") || host);
    // в узком окне комментарии — отдельным окном поверх всего: ролик всё равно закрыт
    if (!video || !panel || panel.left < video.right - 1) return void delete root.dataset.ytcsSmeta;
    const was = root.dataset.ytcsSmeta === "side" ? parseFloat(root.style.getPropertyValue("--ytcs-sx")) || 0 : 0;
    const bar = [...host.querySelectorAll("reel-action-bar-view-model")].map(visible).find(Boolean);
    const left = video.left - was - host.getBoundingClientRect().left;
    const right = panel.left - ((bar ? Math.max(bar.right, video.right) : video.right) - was) - GAP;
    const shift = Math.round(Math.min(Math.max(0, right), Math.max(0, WANT + 2 * GAP - left)));
    const room = Math.floor(Math.min(WANT, left + shift - 2 * GAP));
    root.style.setProperty("--ytcs-sx", shift + "px");
    root.style.setProperty("--ytcs-sw", room + "px");
    const mode = room >= MIN ? "side" : "hover";
    if (root.dataset.ytcsSmeta !== mode) root.dataset.ytcsSmeta = mode;
  }

  let timer = 0;
  function soon() {
    if (!inShorts() && !root.dataset.ytcsSmeta) return;
    place();
    clearTimeout(timer);
    timer = setTimeout(place, 350); // панель и ролик ещё едут на место
  }
  const seen = new MutationObserver(soon);
  const size = new ResizeObserver(soon);
  let host = null;
  function attach() {
    const el = inShorts() ? document.querySelector("ytd-shorts") : null;
    if (el && el !== host) {
      host = el;
      seen.disconnect();
      size.disconnect();
      seen.observe(el, { attributes: true, attributeFilter: ["is-watch-while-mode", "style"] });
      size.observe(el);
      if (!css.isConnected) root.append(css);
    }
    soon();
  }
  document.addEventListener("yt-navigate-finish", attach);
  document.addEventListener("yt-page-data-updated", attach);
  attach();

  const read = (s) => {
    on = s?.xShortsClear !== false;
    soon();
  };
  chrome.storage.local.get("settings").then((o) => read(o.settings)).catch(() => {});
  chrome.storage.onChanged.addListener((ch, area) => area === "local" && ch.settings && read(ch.settings.newValue));
})();
