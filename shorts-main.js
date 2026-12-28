// Комментарии Shorts — от того ролика, который на экране.
// Ошибка самого YouTube: пролистали дальше, а ответ с комментариями прошлого ролика пришёл позже — и сайт
// пишет их в уже новую панель. Так она и остаётся: 407 комментариев у ролика, а в панели чужие. Если запрос
// оборвался (VPN, слабая сеть), панель остаётся пустой. Видим это — просим у YouTube панель текущего ролика
// заново и ставим её на место: дальше комментарии, ответы и сортировка работают как обычно.
// Мир страницы (world: MAIN): данные панели и настройки клиента видны только здесь.
(() => {
  const KEY = "__ytcsShortsMain";
  window[KEY]?.stop?.(); // копия от прошлой версии расширения

  const ALIEN = 1200; // столько чужие комментарии ещё могут смениться сами
  const EMPTY = 5000; // столько ждём, пока пустая панель загрузится; каждый следующий раз — дольше: сеть может быть просто медленной
  const TRIES = 3;

  const cfg = (k) => window.ytcfg?.get?.(k);
  const cookie = (name) => document.cookie.split("; ").find((c) => c.startsWith(name + "="))?.slice(name.length + 1) || "";
  const current = () => location.pathname.match(/^\/shorts\/([\w-]{11})/)?.[1] || "";
  const panel = () =>
    [...document.querySelectorAll("ytd-shorts #anchored-panel ytd-engagement-panel-section-list-renderer[target-id*='comments'][visibility='ENGAGEMENT_PANEL_VISIBILITY_EXPANDED']")].find(
      (x) => x.getClientRects().length
    );

  /** Что в панели: "ok", "alien" — комментарии другого ролика, "empty" — должны быть, но их нет. */
  function look(p, id) {
    const link = p.querySelector("ytd-comment-thread-renderer a[href*='lc=']")?.getAttribute("href") || "";
    const of = link.match(/\/shorts\/([\w-]{11})|[?&]v=([\w-]{11})/);
    if (of) return (of[1] || of[2]) === id ? "ok" : "alien";
    if (p.querySelector("ytd-comment-thread-renderer, ytd-message-renderer")) return "ok"; // ссылок нет или «комментарии отключены»
    return /[1-9]/.test(p.querySelector("#contextual-info")?.textContent || "") ? "empty" : "ok";
  }

  // подпись запроса — как у самого сайта (то же в playlists-main.js); без входа в аккаунт — без неё
  async function headers() {
    const h = {
      "Content-Type": "application/json",
      "X-Youtube-Client-Name": String(cfg("INNERTUBE_CONTEXT_CLIENT_NAME") ?? "1"),
      "X-Youtube-Client-Version": String(cfg("INNERTUBE_CLIENT_VERSION") || ""),
    };
    const sapisid = cookie("SAPISID") || cookie("__Secure-3PAPISID");
    if (!sapisid) return h;
    const ts = Math.floor(Date.now() / 1000);
    const sum = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(`${ts} ${sapisid} ${location.origin}`));
    h.Authorization = `SAPISIDHASH ${ts}_${[...new Uint8Array(sum)].map((x) => x.toString(16).padStart(2, "0")).join("")}`;
    h["X-Origin"] = location.origin;
    h["X-Goog-AuthUser"] = String(cfg("SESSION_INDEX") ?? "0");
    const [first, second] = String(cfg("DATASYNC_ID") || "").split("||");
    const page = cfg("DELEGATED_SESSION_ID") || (second ? first : "");
    if (page) h["X-Goog-PageId"] = String(page);
    return h;
  }

  /** Панель комментариев ролика — тем же запросом, каким её получает сам YouTube. */
  async function fetchPanel(id) {
    const context = cfg("INNERTUBE_CONTEXT");
    if (!context) return null;
    const el = document.querySelector("ytd-shorts");
    const now = (el?.polymerController || el)?.currentEndpoint?.reelWatchEndpoint;
    const e = now?.videoId === id ? now : {};
    const r = await fetch("/youtubei/v1/reel/reel_item_watch?prettyPrint=false", {
      method: "POST",
      credentials: "include",
      headers: await headers(),
      signal: AbortSignal.timeout(10000),
      body: JSON.stringify({ context, playerRequest: { videoId: id, params: e.playerParams }, params: e.params, disablePlayerResponse: true }),
    });
    if (!r.ok) return null;
    const list = (await r.json()).engagementPanels || [];
    return list.map((x) => x.engagementPanelSectionListRenderer).find((x) => /comments/.test(x?.targetId || x?.panelIdentifier || "")) || null;
  }

  let id = "";
  let bad = ""; // что не так сейчас и с какого времени
  let since = 0;
  let tries = 0;
  let busy = false;

  async function repair(p) {
    busy = true;
    tries++;
    try {
      const want = id;
      const fresh = await fetchPanel(want);
      // пока ждали: листнули дальше, закрыли панель, YouTube успел сам или вы начали писать
      if (!fresh || current() !== want || panel() !== p || look(p, want) === "ok" || writing(p)) return;
      const data = { ...fresh, visibility: "ENGAGEMENT_PANEL_VISIBILITY_EXPANDED" };
      // сперва без содержимого: после оборванного запроса «загрузить ещё» у YouTube застревает — и для этого
      // ролика, и для следующих. Созданное заново, оно снова загружает
      p.data = { ...data, content: undefined };
      await new Promise((r) => setTimeout(r, 120));
      if (current() === want) p.data = data;
    } catch {
      /* сеть: попробуем ещё раз */
    } finally {
      busy = false;
      bad = "";
    }
  }
  const writing = (p) => {
    const at = document.activeElement;
    return p.contains(at) && Boolean(at.isContentEditable || /^(INPUT|TEXTAREA)$/.test(at.tagName));
  };

  function tick() {
    const cur = current();
    if (cur !== id) {
      id = cur;
      bad = "";
      tries = 0;
    }
    if (!cur || busy || tries >= TRIES || document.hidden) return;
    const p = panel();
    const now = p ? look(p, cur) : "ok";
    if (now === "ok") return void (bad = "");
    if (now !== bad) {
      bad = now;
      since = performance.now();
    }
    if (performance.now() - since >= (now === "alien" ? ALIEN : EMPTY * (tries + 1)) && !writing(p)) void repair(p);
  }
  const timer = setInterval(tick, 300);
  window[KEY] = { stop: () => clearInterval(timer) };
})();
