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
    html:is([data-ytcs-smeta="side"], [data-ytcs-smove]) ytd-shorts #shorts-inner-container > * { translate: var(--ytcs-sx, 0px) 0; }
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
  // насколько ролик сейчас сдвинут нами
  const shifted = () => (root.dataset.ytcsSmeta === "side" || "ytcsSmove" in root.dataset ? parseFloat(root.style.getPropertyValue("--ytcs-sx")) || 0 : 0);
  /** Где всё стоит без нашего сдвига: край ролика, правый край ролика с кнопками, панель, границы ленты */
  function measure(el) {
    const video = [...el.querySelectorAll("#shorts-player")].map(visible).find(Boolean);
    const panel = visible(el.querySelector("#anchored-panel") || el);
    if (!video || !panel) return null;
    const bar = [...el.querySelectorAll("reel-action-bar-view-model")].map(visible).find(Boolean);
    const box = el.getBoundingClientRect();
    const was = shifted();
    return { left: video.left - was, right: video.right - was, bar: (bar ? Math.max(bar.right, video.right) : video.right) - was, panel: panel.left, from: box.left, to: box.right };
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
    if (!p) return void delete root.dataset.ytcsSmeta;
    root.style.setProperty("--ytcs-sx", p.shift + "px");
    root.style.setProperty("--ytcs-sw", p.room + "px");
    if (root.dataset.ytcsSmeta !== p.mode) root.dataset.ytcsSmeta = p.mode;
  }

  // ---------- комментарии выезжают и уезжают ----------
  // Панель едет треть секунды. Ролик YouTube двигает то вместе с ней, то сразу рывком — поэтому
  // ведём его сами: от места, где он был виден, до конечного, в ногу с панелью. Куда всё приедет,
  // знаем заранее (by) и уточняем по факту.
  const by = { panel: 578, video: 264 };
  let raf = 0;
  let limit = 0;
  // Мерить надо то, что YouTube уже передвинул в этом кадре, а порядок в очереди на кадр не наш.
  // ResizeObserver срабатывает после всей очереди и до отрисовки: меняем размер пустышки — он зовёт step
  let step = null;
  const probe = document.createElement("div");
  probe.style.cssText = "position:fixed;left:0;top:0;width:1px;height:1px;visibility:hidden;pointer-events:none";
  const late = new ResizeObserver(() => step?.());
  const poke = () => (probe.style.width = probe.style.width === "1px" ? "2px" : "1px");
  const halt = () => (cancelAnimationFrame(raf), clearTimeout(limit), late.disconnect(), probe.remove(), (step = null));
  let finish = null; // не null — едем
  let shown = null; // где ролик был виден перед нажатием
  let rest = null; // где он стоит при закрытых комментариях
  function note() {
    if (!inShorts() || !host || finish) return;
    const g = measure(host);
    shown = g ? g.left + shifted() : null;
    if (!opened) rest = g ? g.left : null;
  }
  for (const t of ["pointerdown", "keydown"]) window.addEventListener(t, note, { capture: true, passive: true });
  function glide(el, open) {
    halt();
    const g0 = measure(el);
    const start = g0 && (finish || shown === null ? g0.left + shifted() : shown);
    const end = !g0 ? 0 : open ? g0.to - by.panel : g0.to;
    // узкое окно: комментарии появляются сразу и поверх ролика — ничего не едет
    if (!g0 || (open && g0.panel < g0.right - 1) || (Math.abs(start - g0.left) < 1 && Math.abs(g0.panel - end) < 1)) return void ((finish = null), delete root.dataset.ytcsSmove, soon());
    const part = Math.max(0, Math.min(1, (g0.panel - end) / (open ? by.panel : -by.panel))); // не дали доехать — осталось меньше
    const native = open ? (rest === null ? g0.left - by.video * part : rest - by.video) : (rest ?? g0.left + by.video * part);
    const go = g0.left - native;
    const p = open ? plan({ ...g0, left: native, right: g0.right - go, bar: g0.bar - go, panel: end }) : null;
    const target = native + (p?.mode === "side" ? p.shift : 0);
    root.style.setProperty("--ytcs-sx", (start - g0.left).toFixed(1) + "px");
    root.dataset.ytcsSmove = "";
    delete root.dataset.ytcsSmeta;
    const t0 = performance.now();
    let last = g0.panel;
    let still = 0;
    finish = () => {
      finish = null;
      halt();
      const g = open && rest !== null ? measure(el) : null;
      if (g && plan(g) && g.to - g.panel > 100) Object.assign(by, { panel: g.to - g.panel, video: rest - g.left });
      shown = null;
      place(); // пока подписи ещё скрыты — иначе мелькнут на старом месте
      delete root.dataset.ytcsSmove;
      if (root.dataset.ytcsSmeta === "hover") return;
      for (const m of el.querySelectorAll(META)) if (visible(m)) m.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 180, easing: "ease-out" });
    };
    step = () => {
      const g = measure(el);
      const x = g && Math.abs(end - g0.panel) > 1 ? Math.max(0, Math.min(1, (g.panel - g0.panel) / (end - g0.panel))) : 1;
      if (g) root.style.setProperty("--ytcs-sx", (start + (target - start) * x - g.left).toFixed(1) + "px");
      still = g && Math.abs(g.panel - last) < 0.5 ? still + 1 : 0;
      last = g?.panel;
      if ((x === 1 && still) || (still > 3 && performance.now() - t0 > 200)) return finish?.();
      raf = requestAnimationFrame(poke);
    };
    root.append(probe);
    late.observe(probe); // первый вызов — уже в этом кадре
    limit = setTimeout(() => finish?.(), 1200); // вкладку свернули — кадров нет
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
  const size = new ResizeObserver(() => {
    shown = rest = null; // окно другого размера — ролик стоит не там
    soon();
  });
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
