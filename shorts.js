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
  let host = null; // ytd-shorts
  let opened = false; // комментарии открыты
  const HOST = "ytd-shorts[is-watch-while-mode]";
  const META = ".ytReelPlayerOverlayViewModelMetadataContainer";
  let on = true;

  const css = document.createElement("style");
  css.id = "ytcs-shorts";
  css.textContent = `
    /* сдвинутое не должно удлинять ленту вправо: YouTube прокручивал её вбок */
    html:is([data-ytcs-smeta="side"], [data-ytcs-smove]) ytd-shorts #shorts-inner-container { overflow-x: clip; }
    ytd-shorts #shorts-inner-container > * { left: var(--ytcs-sx, 0px); }
    /* так же, как YouTube двигает ролик и панель (right .3s linear): браузер ведёт оба сдвига в ногу */
    html[data-ytcs-smove] ytd-shorts #shorts-inner-container > * { transition: left .3s linear; }
    /* панель комментариев едет — подписей не видно, проявятся уже на своём месте */
    html[data-ytcs-smove] ytd-shorts ${META} { opacity: 0 !important; transition: none !important; }
    /* и места они не занимают — иначе сжимают подписи под кнопками */
    html[data-ytcs-smove] ${HOST} ${META} { position: absolute !important; right: 100%; bottom: 0; }
    html:is([data-ytcs-smeta], [data-ytcs-smove]) ${HOST} #experiment-overlay { overflow: visible !important; }
    html[data-ytcs-smeta="side"] ${HOST} ${META} { position: absolute !important; right: 100%; bottom: 0; width: var(--ytcs-sw) !important; max-width: none !important;
      margin: 0 ${GAP}px 0 0 !important; padding: 0 0 12px !important; box-sizing: border-box; background: none !important; }
    html:is([data-ytcs-smeta="side"], [data-ytcs-smove]) ${HOST} ${META} + * { margin-left: auto; } /* колонка кнопок остаётся справа от ролика */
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
  /** Где всё стоит без нашего сдвига: края ролика, правый край ролика с кнопками, панель, границы ленты */
  function measure(el) {
    const player = [...el.querySelectorAll("#shorts-player")].find(visible);
    const side = el.querySelector("#anchored-panel") || el;
    const panel = visible(side);
    if (!player || !panel) return null;
    const video = player.getBoundingClientRect();
    const bar = [...el.querySelectorAll("reel-action-bar-view-model")].map(visible).find(Boolean);
    const box = el.getBoundingClientRect();
    const row = player.closest("#shorts-inner-container > *");
    const was = (row && parseFloat(getComputedStyle(row).left)) || 0; // насколько ролик сейчас сдвинут нами
    return { player, side, left: video.left - was, right: video.right - was, bar: (bar ? Math.max(bar.right, video.right) : video.right) - was, panel: panel.left, from: box.left };
  }
  /** Как поставить подписи при таком расположении; null — комментарии лежат поверх ролика */
  function plan(g) {
    // в узком окне комментарии — отдельным окном поверх всего: ролик всё равно закрыт
    if (!g || g.panel < g.right - 1) return null;
    const left = g.left - g.from;
    const free = g.panel - g.bar - GAP;
    const shift = Math.round(Math.min(Math.max(0, free), Math.max(0, WANT + 2 * GAP - left)));
    const room = Math.floor(Math.min(WANT, left + shift - 2 * GAP));
    return { shift, room, mode: room >= MIN ? "side" : "hover" };
  }
  function place() {
    const el = inShorts() && on ? document.querySelector(HOST) : null;
    const p = el && plan(measure(el));
    root.style.setProperty("--ytcs-sx", (p?.mode === "side" ? p.shift : 0) + "px");
    if (!p) return void delete root.dataset.ytcsSmeta;
    root.style.setProperty("--ytcs-sw", p.room + "px");
    if (root.dataset.ytcsSmeta !== p.mode) root.dataset.ytcsSmeta = p.mode;
  }

  // ---------- комментарии выезжают и уезжают ----------
  // Панель и ролик YouTube двигает переходом треть секунды. Куда они приедут, видно из самого перехода —
  // туда же и за то же время едет наш сдвиг, а подписи проявляются уже на месте.
  let finish = null; // не null — едем
  let limit = 0;
  const move = (x) => x.getAnimations().find((a) => a.transitionProperty === "right");
  /** Сколько элементу ещё ехать влево */
  const toGo = (x) => {
    const to = parseFloat(move(x)?.effect.getKeyframes().at(-1).right);
    return Number.isFinite(to) ? to - parseFloat(getComputedStyle(x).right) : 0;
  };
  function glide(el, open) {
    clearTimeout(limit);
    root.dataset.ytcsSmove = "";
    delete root.dataset.ytcsSmeta;
    const g = measure(el);
    let dv = 0;
    for (let x = g?.player; x && x !== el; x = x.parentElement) dv += toGo(x);
    const dp = g ? toGo(g.side) : 0;
    const p = open && g ? plan({ ...g, left: g.left - dv, right: g.right - dv, bar: g.bar - dv, panel: g.panel - dp }) : null;
    root.style.setProperty("--ytcs-sx", (p?.mode === "side" ? p.shift : 0) + "px");
    const end = () => {
      if (finish !== end) return; // передумали — едет уже обратно
      finish = null;
      clearTimeout(limit);
      place(); // пока подписи ещё скрыты — иначе мелькнут на старом месте
      delete root.dataset.ytcsSmove;
      if (!dp || root.dataset.ytcsSmeta === "hover") return;
      for (const m of el.querySelectorAll(META)) if (visible(m)) m.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 180, easing: "ease-out" });
    };
    finish = end;
    if (!dp) return end(); // узкое окно: комментарии появляются сразу и поверх ролика
    move(g.side).finished.then(end, () => {});
    limit = setTimeout(end, 1000);
  }

  let timer = 0;
  function soon() {
    if (finish || (!inShorts() && !root.dataset.ytcsSmeta)) return;
    place();
    clearTimeout(timer);
    timer = setTimeout(() => finish || place(), 350); // окно меняет размер — ролик ещё едет на место
  }
  const seen = new MutationObserver(() => {
    const now = host.hasAttribute("is-watch-while-mode");
    if (now === opened) return soon();
    opened = now;
    if (on && inShorts()) glide(host, now);
    else soon();
  });
  const size = new ResizeObserver(soon);
  function attach() {
    const el = inShorts() ? document.querySelector("ytd-shorts") : null;
    if (el && el !== host) {
      host = el;
      opened = el.hasAttribute("is-watch-while-mode");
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
    if (!on) finish?.();
    soon();
  };
  chrome.storage.local.get("settings").then((o) => read(o.settings)).catch(() => {});
  chrome.storage.onChanged.addListener((ch, area) => area === "local" && ch.settings && read(ch.settings.newValue));
})();
