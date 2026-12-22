// «Чистая главная»: на главной YouTube прячет Shorts, просмотренное, слишком короткие и
// длинные видео, каналы и слова из вашего списка (настройки панели, ключи xFeed…).
// Аккаунту и рекомендациям YouTube ничего не сообщается — карточки просто не показываются.
(() => {
  if (window.top !== window || globalThis.__ytcsFeed) return;
  const C = globalThis.__ytcsFeedCore;
  if (!C) return;
  globalThis.__ytcsFeed = true;

  const ATTR = "data-ytcs-ff";
  const CARD = 'ytd-browse[page-subtype="home"] ytd-rich-item-renderer';
  // спрятанная карточка оставила бы дыру перед полкой: плотная сетка поднимает на её место следующую
  const GRID = 'html.ytcs-ff ytd-browse[page-subtype="home"] ytd-rich-grid-renderer > #contents';
  const CSS = `[${ATTR}] { display: none !important; }
    ${GRID} { display: grid !important; grid-template-columns: repeat(var(--ytd-rich-grid-items-per-row, 3), minmax(0, 1fr)); grid-auto-flow: row dense; }
    ${GRID} > :not(ytd-rich-item-renderer) { grid-column: 1 / -1; }
    ${GRID} > ytd-rich-item-renderer { width: auto !important; }
    html.ytcs-ff-shorts ytd-browse[page-subtype="home"] ytd-rich-section-renderer:has(ytm-shorts-lockup-view-model, ytm-shorts-lockup-view-model-v2, ytd-rich-shelf-renderer[is-shorts]) { display: none !important; }`;
  let r = C.rules(null);
  let timer = 0;

  const text = (el) => (el?.textContent || "").replace(/\s+/g, " ").trim();
  function read(card) {
    const time = [...card.querySelectorAll("[class*='BadgeShapeText'], .yt-badge-shape__text, ytd-thumbnail-overlay-time-status-renderer #text, badge-shape")].map(text).find((x) => /^\d+(:\d+)+$/.test(x));
    const bar = card.querySelector("[class*='WatchedProgressBarSegment'], ytd-thumbnail-overlay-resume-playback-renderer #progress");
    return {
      title: text(card.querySelector("h3")) || text(card.querySelector("#video-title")),
      channel: text(card.querySelector("ytd-channel-name a, .ytContentMetadataViewModelMetadataText, .yt-content-metadata-view-model__metadata-text")),
      len: time ? time.split(":").reduce((s, x) => s * 60 + Number(x), 0) : 0,
      seen: bar ? parseFloat(bar.style.width) || 0 : 0,
      short: Boolean(card.querySelector('a[href^="/shorts/"]')),
    };
  }
  function scan() {
    timer = 0;
    if (location.pathname !== "/") return;
    const cards = document.querySelectorAll(CARD);
    // спрятали почти всё, что YouTube отдал, — дальше не прячем: иначе лента грузилась бы без конца
    let shown = 0;
    let hidden = 0;
    for (const c of cards) {
      const w = r.any && !(hidden > 300 && shown < 12) ? C.why(read(c), r) : "";
      if (w) hidden++;
      else shown++;
      if (w !== (c.getAttribute(ATTR) || "")) w ? c.setAttribute(ATTR, w) : c.removeAttribute(ATTR);
    }
  }
  const soon = () => r.any && (timer ||= setTimeout(scan, 250));
  const mo = new MutationObserver(soon);
  function apply(s) {
    r = C.rules(s);
    document.documentElement.classList.toggle("ytcs-ff", r.any);
    document.documentElement.classList.toggle("ytcs-ff-shorts", r.shorts);
    if (r.any && !document.getElementById("ytcs-ff-style")) {
      const st = document.createElement("style");
      st.id = "ytcs-ff-style";
      st.textContent = CSS;
      document.head.append(st);
    }
    mo.disconnect();
    const app = document.querySelector("ytd-app") || document.body;
    if (r.any && location.pathname === "/") mo.observe(app, { childList: true, subtree: true });
    scan();
  }
  let last = null;
  const reload = (s) => ((last = s), apply(s));
  window.addEventListener("yt-navigate-finish", () => apply(last));
  try {
    chrome.storage.local.get("settings").then((o) => reload(o.settings), () => {});
    chrome.storage.onChanged.addListener((ch, area) => area === "local" && ch.settings && reload(ch.settings.newValue));
  } catch (e) {
    /* расширение обновилось — до F5 без фильтра */
  }
})();
