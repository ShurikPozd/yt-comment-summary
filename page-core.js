"use strict";

// Общие мелочи страниц YouTube и «Моей библиотеки» — чистая логика, проверяется в tests/run.mjs:
//  - cleanTitle: название видео без служебных слов из подписи для экранного диктора
//    («Воспроизвести короткое видео "…", 1,4 миллиона просмотров», «… 1 час 23 минуты»);
//  - swapLayout: тот же текст в другой раскладке («ащщв» → «food»);
//  - healThumbs: обложка не загрузилась — ещё две попытки вместо значка битой картинки;
//  - peekFrames: навели на обложку — по очереди кадры из самого видео;
//  - wheelThrough: колесо над кнопками, лежащими поверх страницы, крутит то, что под ними;
//  - underMini: место закрыто маленьким видео в углу — кнопки поверх него не рисуем;
//  - freeScroll: наш список прокручивается, даже когда под ним открыто меню YouTube.
(() => {
  if (globalThis.__ytcsPage) return;

  const UNIT = {
    h: "час(?:а|ов)?|годин[аи]?|hours?",
    m: "минут[аы]?|хвилин[аи]?|minutes?",
    s: "секунд[аы]?|seconds?",
  };
  const part = (u) => `(?:(\\d+)\\s+(?:${UNIT[u]})(?![\\p{L}]))`;
  const GAP = "[\\s,]+(?:(?:и|and)\\s+)?";
  const DUR = new RegExp(`(^|[\\s,])(?:${part("h")}(?:${GAP}${part("m")})?(?:${GAP}${part("s")})?|${part("m")}(?:${GAP}${part("s")})?|${part("s")})$`, "iu");
  // «за 5 минут», «in 10 minutes» — это слова названия, а не длительность
  const PREP = /(?:^|[\s"«(])(?:за|на|в|через|до|от|из|о|по|всего|ровно|каждые|for|in|of|under|just|only|every|after|за)$/iu;

  /** Длительность в конце текста: { sec, at, exact } или null. */
  function tailDuration(t) {
    const m = DUR.exec(t);
    if (!m) return null;
    const n = (x) => Number(x || 0);
    const h = n(m[2]);
    const sec = h * 3600 + (n(m[3]) + n(m[5])) * 60 + n(m[4]) + n(m[6]) + n(m[7]);
    const at = m.index + m[1].length;
    return { sec, at, rough: h > 0 && !m[4], bare: PREP.test(t.slice(0, at).trim()) };
  }

  const SHORT = [
    /^(?:Воспроизвести|Смотреть|Відтворити) (?:короткое видео|коротке відео|Short|видео Shorts?)\s*["«“„](.+)["»”]\s*(?:[,.–—-].*)?$/iu,
    /^Play Shorts?\s*[:"«“]\s*(.+?)["»”]?\s*(?:,\s*[\d.,\s]+\s*(?:thousand|million|billion)?\s*views?)?$/iu,
    /^(.+?),\s*[\d.,\s]+(?:\s*(?:тыс\.?|тысяч[аи]?|млн\.?|миллион(?:а|ов)?|млрд\.?|миллиард(?:а|ов)?|thousand|million|billion|K|M|B))?\s*(?:просмотр(?:а|ов)?|перегляд(?:и|ів)?|views?)\s*[–—-]\s*.*Shorts?.*$/iu,
  ];

  /**
   * Чистое название. label — текст взят из aria-label (служебный хвост точно есть или
   * может быть); без label — сохранённое название: длительность в конце срезаем, только
   * если она совпала с длиной видео len (сек) — настоящие слова названия не трогаем.
   */
  function cleanTitle(raw, { label = false, len = 0 } = {}) {
    const src = String(raw || "").replace(/\s+/g, " ").trim();
    let t = src;
    for (const re of SHORT) {
      const m = re.exec(t);
      if (m?.[1]?.trim()) {
        t = m[1].trim();
        break;
      }
    }
    // старая подпись: «Название Автор: Канал 2 года назад 12 минут 1 234 просмотра»
    if (label) t = t.replace(/\s+(?:Автор|Від|by)[: ].+(?:просмотр(?:а|ов)?|перегляд(?:и|ів)?|views)$/iu, "").trim() || t;
    const d = tailDuration(t);
    if (d && d.at > 0 && !d.bare) {
      const same = len > 0 && Math.abs(d.sec - len) <= (d.rough ? 60 : 1);
      if (same || (label && !len)) t = t.slice(0, d.at).replace(/[\s,–—-]+$/u, "").trim() || t;
    }
    return t || src;
  }

  const RU = "йцукенгшщзхъфывапролджэячсмитьбюё";
  const EN = "qwertyuiop[]asdfghjkl;'zxcvbnm,.`";
  const MAP = new Map([...RU].flatMap((c, i) => [[c, EN[i]], [EN[i], c]]));
  /** Текст, набранный не в той раскладке: каждая буква — та же клавиша в другой. */
  const swapLayout = (s) => [...String(s || "").toLowerCase()].map((c) => MAP.get(c) || c).join("");

  /** Ближайший прокручиваемый по вертикали предок (сквозь границы shadow DOM), кроме самой страницы. */
  function scroller(el) {
    for (let n = el; n && n !== document.body && n !== document.documentElement; n = n.parentElement || n.getRootNode?.()?.host) {
      if (n.scrollHeight <= n.clientHeight + 1) continue;
      const o = getComputedStyle(n).overflowY;
      if (o === "auto" || o === "scroll") return n;
    }
    return null;
  }
  /** Колесо над нашим слоем → прокрутка блока под ним. el — что под слоем (или найдём по точке). */
  function wheelThrough(e, { el = null, skip = [] } = {}) {
    if (e.ctrlKey || e.shiftKey || !e.deltaY) return false;
    let under = el;
    if (!under) {
      under = document.elementsFromPoint(e.clientX, e.clientY).find((x) => !skip.includes(x.id)) || null;
      while (under?.shadowRoot) {
        const inner = under.shadowRoot.elementsFromPoint(e.clientX, e.clientY)[0];
        if (!inner || inner === under) break;
        under = inner;
      }
    }
    const box = scroller(under);
    if (!box) return false; // прокручивается сама страница — браузер справится
    e.preventDefault();
    box.scrollTop += e.deltaY * (e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? box.clientHeight : 1);
    return true;
  }

  // Пока открыто меню или окно YouTube, он отменяет прокрутку всюду, кроме него (обработчик
  // на document) — и в нашем окне поверх. Над своим списком до YouTube событие не пускаем.
  const POPUP = "tp-yt-iron-dropdown, tp-yt-paper-dialog";
  function freeScroll(e) {
    const path = e.composedPath();
    const own = path.findIndex((x) => typeof x.id === "string" && x.id.startsWith("ytcs"));
    if (own < 0) return false;
    const list = path.slice(0, own + 1).some((x) => x.nodeType === 1 && x.scrollHeight > x.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(x).overflowY));
    if (!list || ![...document.querySelectorAll(POPUP)].some((x) => x.getClientRects().length)) return false;
    e.stopImmediatePropagation();
    return true;
  }
  if (globalThis.location?.hostname === "www.youtube.com") for (const t of ["wheel", "touchmove"]) window.addEventListener(t, freeScroll, { capture: true, passive: true });

  // Обложка не загрузилась (сеть моргнула, VPN переключился) — пробуем ещё раз через 2 и 8 с,
  // не вышло — прячем значок битой картинки, остаётся ровный фон карточки.
  // root — document или shadowRoot: ошибки картинок за его пределы не выходят.
  const THUMB_RE = /^https:\/\/i\d?\.ytimg\.com\/vi\//;
  function healThumbs(root) {
    root.addEventListener(
      "error",
      (e) => {
        const img = e.target;
        if (!(img instanceof HTMLImageElement) || !THUMB_RE.test(img.src)) return;
        const n = Number(img.dataset.retry || 0);
        const src = img.src.replace(/[?#].*$/, "");
        img.style.visibility = "hidden";
        if (n >= 2) return;
        img.dataset.retry = n + 1;
        setTimeout(() => img.isConnected && img.src.startsWith(src) && (img.src = `${src}?r=${n + 1}`), n ? 8000 : 2000);
      },
      true
    );
    root.addEventListener("load", (e) => e.target instanceof HTMLImageElement && e.target.dataset.retry && (e.target.style.visibility = ""), true);
  }

  // Навели на обложку — по очереди три кадра из самого видео (их YouTube хранит рядом с
  // обложкой: mq1…mq3.jpg), чтобы понять, что внутри. Без запросов к YouTube и без звука.
  function peekFrames(root, boxes) {
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    let box = null;
    let img = null;
    let timer = 0;
    let turn = 0; // ушли с обложки и вернулись, пока кадры грузились, — старая загрузка не в счёт
    const stop = () => {
      turn++;
      clearTimeout(timer);
      img?.remove();
      box = img = null;
    };
    async function start(b, base) {
      const mine = turn;
      const pics = await Promise.all(
        [1, 2, 3].map((n) => {
          const i = new Image();
          i.src = `${base}/mq${n}.jpg`;
          return i.decode().then(() => (i.naturalWidth > 120 ? i.src : ""), () => ""); // 120×90 — заглушка «нет кадра»
        })
      );
      const ok = pics.filter(Boolean);
      if (turn !== mine || box !== b || !b.isConnected || ok.length < 2) return;
      img = document.createElement("img");
      img.alt = "";
      img.className = "fr-peek";
      img.style.cssText = "position:absolute;inset:0;width:100%;height:100%;object-fit:cover;transform:none";
      const main = b.querySelector("img");
      main.after(img); // поверх обложки, но под длительностью и отметками
      let k = 0;
      const next = () => {
        if (box !== b || !b.isConnected) return stop();
        img.src = ok[k++ % ok.length];
        timer = setTimeout(next, 900);
      };
      next();
    }
    root.addEventListener("pointerover", (e) => {
      const b = e.pointerType === "mouse" && e.target.closest?.(boxes);
      if (!b || b === box) return void (!b && box && stop());
      stop();
      const m = /^(https:\/\/i\d?\.ytimg\.com\/vi\/[\w-]{11})\/(?:mq|hq)default/.exec(b.querySelector("img")?.src || "");
      if (!m) return;
      box = b;
      timer = setTimeout(() => box === b && void start(b, m[1]), 400);
    });
    root.addEventListener("pointerout", (e) => box && !box.contains(e.relatedTarget) && stop());
  }

  // Что открыто — видео или Shorts. YouTube держит страницу видео живой и под Shorts (и наоборот),
  // поэтому название, канал и плеер берём только с той, что на экране.
  function openNow() {
    const text = (sel) => (document.querySelector(sel)?.textContent || "").replace(/\s+/g, " ").trim();
    const tab = document.title.replace(/^\(\d+\)\s*/, "").replace(/\s*-\s*YouTube$/, "");
    if (location.pathname.startsWith("/shorts/")) {
      const who = (root) => text(`${root} yt-reel-channel-bar-view-model a, ${root} .ytReelChannelBarViewModelChannelName a, ${root} ytd-channel-name a`);
      return { title: tab, channel: who("ytd-reel-video-renderer[is-active]") || who("ytd-shorts"), video: document.querySelector("#shorts-player video") };
    }
    return {
      title: text("ytd-watch-metadata h1 yt-formatted-string, h1.ytd-watch-metadata") || tab,
      channel: text("ytd-watch-metadata #channel-name a, #owner #channel-name a"),
      video: document.querySelector("#movie_player video") || document.querySelector("video.html5-main-video"),
    };
  }

  /** Название и канал видео по номеру: открытое на странице — с неё, другое — у YouTube (oembed). */
  async function about(id) {
    const here = new URLSearchParams(location.search).get("v") || location.pathname.match(/^\/shorts\/([\w-]{11})/)?.[1];
    if (here === id) {
      const { title, channel } = openNow();
      if (title && channel) return { title, channel };
    }
    const r = await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(`https://www.youtube.com/watch?v=${id}`)}`).catch(() => null);
    const d = r?.ok ? await r.json().catch(() => null) : null;
    return { title: d?.title || "", channel: d?.author_name || "" };
  }

  /** Закрыто ли место на экране маленьким видео в углу (mini.js): наши кнопки лежат слоем выше. */
  function underMini(r) {
    if (!document.documentElement.classList.contains("ytcs-mini")) return false;
    const m = document.getElementById("movie_player")?.getBoundingClientRect();
    return Boolean(m && r.left < m.right && r.right > m.left && r.top < m.bottom && r.bottom > m.top);
  }

  /** Низ шапки вместе с закреплённой под ней полосой тем. */
  function headerBottom() {
    let y = 0;
    for (const el of document.querySelectorAll("#masthead-container, #frosted-glass, #chips-wrapper")) {
      const r = el.getBoundingClientRect();
      if (r.height && r.top <= 60 && r.bottom < 240 && getComputedStyle(el).position === "fixed") y = Math.max(y, r.bottom);
    }
    return y;
  }

  /** Едет ли элемент вместе со страницей: не внутри закреплённого блока и не в своей прокрутке. */
  function withPage(el) {
    for (let n = el; n && n !== document.body && n !== document.documentElement; n = n.parentElement || n.getRootNode()?.host) {
      const cs = getComputedStyle(n);
      if (cs.position === "fixed" || cs.position === "sticky") return false;
      if (/auto|scroll/.test(cs.overflowY) && n.scrollHeight > n.clientHeight + 1) return false;
    }
    return true;
  }

  globalThis.__ytcsPage = { underMini, headerBottom, withPage, openNow, about, peekFrames, cleanTitle, swapLayout, tailDuration, wheelThrough, healThumbs };
})();
