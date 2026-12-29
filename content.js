"use strict";

(() => {
  // Встроенный плеер (youtube.com/embed) — только внутри нашей «Моей библиотеки»;
  // встроенные видео на чужих сайтах расширение не трогает.
  if (location.pathname.startsWith("/embed/")) {
    let ours = false;
    try {
      ours = location.ancestorOrigins?.[0] === `chrome-extension://${chrome.runtime.id}`;
    } catch (e) {
      ours = false;
    }
    if (!ours) return;
  }
  // встроенный плеер в «Моей библиотеке» — работаем как на странице видео
  const OUR_EMBED = location.pathname.startsWith("/embed/");

  // Запасная версия клиента: настоящую берём из ytcfg страницы (см. innerTubeConfig),
  // иначе после очередного обновления YouTube сбор через API тихо сломается.
  // Ключ InnerTube в коде не храним: берём со страницы, а если его там нет — запрос
  // идёт без ключа (youtubei/v1 с youtube.com его не требует).
  const FALLBACK_CLIENT_VERSION = "2.20260910.00.00";
  let ytcfgCache = null;

  // Контент-скрипт живёт в изолированном мире и не видит window.ytcfg,
  // но inline-скрипты страницы с ytcfg.set({...}) лежат в DOM — читаем оттуда.
  function innerTubeConfig() {
    if (ytcfgCache) return ytcfgCache;
    let key = null;
    let version = null;
    for (const s of document.scripts) {
      const t = s.textContent;
      if (!t || !t.includes("INNERTUBE_")) continue;
      key ||= t.match(/"INNERTUBE_API_KEY"\s*:\s*"([^"]+)"/)?.[1] || null;
      version ||= t.match(/"INNERTUBE_CLIENT_VERSION"\s*:\s*"([^"]+)"/)?.[1] || null;
      if (key && version) break;
    }
    const cfg = { key, version: version || FALLBACK_CLIENT_VERSION };
    if (key && version) ytcfgCache = cfg; // кэшируем только найденное, иначе попробуем снова позже
    return cfg;
  }

  const K = {
    meta: (id) => `meta:${id}`,
    comments: (id) => `comments:${id}`,
    state: (id) => `collect:${id}`,
  };
  const DEFAULT_MAX = 120;

  let currentVideoId = null;
  let collector = null; // активный сборщик (для отмены); { videoId, cancelled }
  let collectGen = 0; // поколение сбора: растёт при смене видео/рестарте

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function videoIdFromUrl() {
    const m = location.pathname.match(/^\/watch/) && new URLSearchParams(location.search).get("v");
    if (m) return m;
    const e = OUR_EMBED && location.pathname.match(/^\/embed\/([A-Za-z0-9_-]{11})/);
    if (e) return e[1];
    const s = location.pathname.match(/^\/shorts\/([A-Za-z0-9_-]{6,20})/);
    if (s) return s[1];
    return null;
  }

  // Расширение обновили или отключили — этот экземпляр скрипта осиротел: любой
  // вызов chrome.* бросает «Extension context invalidated». Тихо ничего не
  // делаем; после F5 страница получит свежую версию.
  const alive = () => {
    try {
      return Boolean(chrome.runtime?.id);
    } catch (e) {
      return false;
    }
  };

  function send(payload) {
    if (!alive()) return;
    try {
      chrome.runtime.sendMessage(payload).catch(() => {});
    } catch (e) {
      /* ignore */
    }
  }

  async function sessionGet(keys) {
    if (!alive()) return {};
    try {
      return await chrome.storage.session.get(keys);
    } catch (e) {
      try {
        return await chrome.storage.local.get(keys);
      } catch (e2) {
        return {};
      }
    }
  }

  // ------ Вытеснение кэша при переполнении session (10 МБ) ------
  // Комментарии каждого просмотренного видео лежат в session до закрытия
  // браузера; при листании списков квота легко выбивается (Resource::kQuotaBytes
  // quota exceeded). Храним порядок недавних видео (svc:order) и при запросе
  // записываем в начало; при нехватке места удаляем самые старые видео целиком.
  const ORDER_KEY = "svc:order";
  const VIDEO_PREFIXES = ["comments:", "collect:", "meta:", "summary:"];

  async function getSessionOrder() {
    try {
      const o = await chrome.storage.session.get(ORDER_KEY);
      return Array.isArray(o[ORDER_KEY]) ? o[ORDER_KEY] : [];
    } catch (e) {
      return [];
    }
  }
  async function setSessionOrder(order) {
    try {
      await chrome.storage.session.set({ [ORDER_KEY]: order.slice(0, 30) });
    } catch (e) {
      /* не критично */
    }
  }
  async function touchVideoOrder(id) {
    try {
      const o = await getSessionOrder();
      const i = o.indexOf(id);
      if (i >= 0) o.splice(i, 1);
      o.unshift(id);
      await setSessionOrder(o);
    } catch (e) {
      /* не критично */
    }
  }
  async function evictVideoFromSession(id) {
    try {
      await chrome.storage.session.remove(VIDEO_PREFIXES.map((p) => p + id));
    } catch (e) {
      /* partial */
    }
    try {
      const o = await getSessionOrder();
      const i = o.indexOf(id);
      if (i >= 0) {
        o.splice(i, 1);
        await setSessionOrder(o);
      }
    } catch (e) {
      /* не критично */
    }
  }

  async function sessionSet(patch) {
    for (let attempt = 0; attempt < 12; attempt++) {
      if (!alive()) return;
      try {
        await chrome.storage.session.set(patch);
        return;
      } catch (e) {
        const em = String(e?.message || e);
        // не квота — повтором не лечится; в local не пишем: панель читает
        // только session, а local никто бы не чистил
        if (!/quota|QuotaBytes/i.test(em)) {
          console.warn("session.set:", em);
          return;
        }
        // квота session: выбиваем самое старое видео
        const order = await getSessionOrder();
        if (order.length) {
          // await обязателен: без него повтор записи шёл раньше, чем место
          // освобождалось, и все 12 попыток сгорали впустую.
          await evictVideoFromSession(order[order.length - 1]);
          continue;
        }
        // порядок пуст/не сохранился — удаляем все чужие кэши субэкстрейнов (comments/collect/meta),
        // но НЕ summary и НЕ svc:order, чтобы не потерять накопленные сводки без нужды.
        try {
          const all = await chrome.storage.session.get(null);
          const stale = Object.keys(all).filter((k) => /^(comments|collect|meta):/i.test(k));
          if (stale.length) {
            await chrome.storage.session.remove(stale);
            continue; // место освободили — пробуем записать снова
          }
        } catch (e2) {
          /* partial */
        }
        break;
      }
    }
  }

  // ---------------- Метаданные видео/канала из DOM ----------------

  function extractMeta() {
    const id = videoIdFromUrl();
    if (!id) return null;
    const titleEl =
      document.querySelector("ytd-watch-metadata h1 yt-formatted-string") ||
      document.querySelector("h1.title.style-scope") ||
      document.querySelector("ytd-reel-video-renderer h1 yt-formatted-string") ||
      document.querySelector("ytd-reel-video-renderer h1");
    // во встроенном плеере название и канал — в его шапке
    const embedTitle = OUR_EMBED ? document.querySelector(".ytp-title-link, .ytp-title-text a")?.textContent : "";
    const title = (titleEl?.textContent || embedTitle || document.title.replace(" - YouTube", "") || "").trim();

    const owner = document.querySelector("#owner") || document.querySelector("ytd-watch-metadata #owner");
    const nameEl =
      owner?.querySelector("ytd-channel-name a") ||
      document.querySelector("ytd-channel-name a") ||
      document.querySelector("ytd-reel-video-renderer ytd-channel-name a") ||
      document.querySelector("#channel-name a") ||
      document.querySelector("#channel-name");

    const linkEl = nameEl?.tagName === "A" ? nameEl : (nameEl?.querySelector("a") || nameEl);
    const embedChannel = OUR_EMBED ? document.querySelector(".ytp-title-channel-name, .ytp-title-expanded-title a")?.textContent : "";
    const channelName = (linkEl?.textContent || nameEl?.textContent || embedChannel || "").trim();
    let channelUrl = (linkEl?.getAttribute("href") || "").trim() || null;
    if (channelUrl && !/^(https?:\/\/|\/)/i.test(channelUrl)) channelUrl = "/" + channelUrl;

    const subsEl =
      owner?.querySelector("yt-formatted-string#owner-sub-count") ||
      document.querySelector("#owner-sub-count");
    const channelSubs = (subsEl?.textContent || "").trim();

    const avatarEl =
      owner?.querySelector("ytd-video-owner-renderer #img") ||
      owner?.querySelector("yt-avatar img") ||
      document.querySelector("#owner yt-avatar img") ||
      document.querySelector("ytd-reel-video-renderer yt-avatar img") ||
      document.querySelector("yt-avatar img");
    const channelAvatar = (avatarEl?.getAttribute("src") || "").split("=")[0] || null;

    const thumbs = {
      maxres: `https://i.ytimg.com/vi/${id}/maxresdefault.jpg`,
      sd: `https://i.ytimg.com/vi/${id}/sddefault.jpg`,
      hq: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
    };

    // Длительность нужна, чтобы отсеять «таймкоды» за концом видео. При
    // SPA-навигации плеер какое-то время держит прошлое видео, поэтому берём
    // её, только если плеер уже переключён на текущий id.
    const playerId = OUR_EMBED ? id : document.querySelector("ytd-watch-flexy")?.getAttribute("video-id");
    const dur = playerId === id ? document.querySelector("video")?.duration : NaN;

    return {
      videoId: id,
      duration: Number.isFinite(dur) && dur > 0 ? Math.round(dur) : null,
      title,
      channelName,
      channelUrl,
      channelSubs,
      channelAvatar,
      thumbs,
      pageUrl: OUR_EMBED ? `https://www.youtube.com/watch?v=${id}` : location.href.split("&")[0],
      collectedAt: Date.now(),
    };
  }

  async function storeMeta(meta) {
    if (!meta) return;
    await sessionSet({ [K.meta(meta.videoId)]: meta });
    send({ type: "yt:meta", meta });
  }

  // ---------------- InnerTube ----------------

  function baseContext() {
    return {
      client: {
        clientName: "WEB",
        clientVersion: innerTubeConfig().version,
        androidSdkVersion: 0,
        hl: (navigator.language || "ru-RU").replace("-", "_"),
        gl: "US",
        deviceMake: "",
        userAgent: navigator.userAgent,
        osName: "Windows",
        platform: "DESKTOP",
      },
    };
  }

  function walk(root, visit, depth, maxDepth) {
    if (depth > maxDepth || root == null) return;
    if (typeof root !== "object") return;
    if (Array.isArray(root)) {
      for (const item of root) walk(item, visit, depth + 1, maxDepth);
      return;
    }
    if (visit(root)) return;
    for (const k of Object.keys(root)) {
      const v = root[k];
      walk(v, visit, depth + 1, maxDepth);
    }
  }

  function findThreadNodes(data) {
    const out = [];
    walk(
      data,
      (o) => {
        if (o.commentThreadRenderer) {
          out.push(o);
          return true;
        }
        return false;
      },
      0,
      8
    );
    return out;
  }

  // Токен секции комментариев из engagement-панели первого ответа /next
  function commentSectionToken(data) {
    const panels = data.engagementPanels || [];
    for (const panel of panels) {
      const pr = panel?.engagementPanelSectionListRenderer;
      if (!pr) continue;
      if (pr.targetId && !String(pr.targetId).toLowerCase().includes("comment")) continue;
      const contents = pr.content?.sectionListRenderer?.contents;
      if (!Array.isArray(contents)) continue;
      for (const item of contents) {
        for (const sub of item?.itemSectionRenderer?.contents || []) {
          const tok = sub?.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token;
          if (tok) return tok;
        }
      }
    }
    return null;
  }

  // Токен следующей страницы (новая схема: continuationItems; старая: nextContinuationData)
  function findNextToken(data) {
    let token = null;
    walk(
      data,
      (o) => {
        if (Array.isArray(o.continuationItems)) {
          for (const it of o.continuationItems) {
            const tok = it?.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token;
            if (tok) token = tok;
          }
        }
        const nd = o.nextContinuationData;
        if (nd && nd.continuation) token = nd.continuation;
        return false;
      },
      0,
      12
    );
    return token;
  }

  // Карта сущностей комментариев из frameworkUpdates.entityBatchUpdate
  function buildEntityMap(data) {
    const map = new Map();
    const muts = data?.frameworkUpdates?.entityBatchUpdate?.mutations;
    if (Array.isArray(muts)) {
      for (const m of muts) {
        // Состояние тулбара (сердечко от автора) — отдельная сущность,
        // на неё ссылается properties.toolbarStateKey комментария.
        const st = m?.payload?.engagementToolbarStateEntityPayload;
        if (st?.key) map.set("state:" + st.key, st);
        const cep = m?.payload?.commentEntityPayload;
        if (!cep || !cep.properties) continue;
        if (cep.key) map.set(cep.key, cep);
        if (cep.properties.commentId) map.set(cep.properties.commentId, cep);
      }
    }
    return map;
  }

  function parseLikes(str) {
    if (!str) return 0;
    const s = String(str).replace(/[\s\u00a0]/g, "").replace(",", ".").toLowerCase();
    const m = s.match(/([\d.]+)(тыс|млн|k|m|b|т)?/);
    if (!m) return 0;
    let n = parseFloat(m[1]);
    const suf = m[2] || "";
    if (["тыс", "k", "т"].includes(suf)) n *= 1000;
    else if (["млн", "m"].includes(suf)) n *= 1e6;
    else if (suf === "b") n *= 1e9;
    return Math.round(n) || 0;
  }

  function parseThread(thread, videoId) {
    const c = thread.commentRenderer;
    if (!c || !c.commentId) return null;
    let text = "";
    if (Array.isArray(c.contentText?.runs)) {
      text = c.contentText.runs.map((r) => r.text || "").join("");
    } else if (c.contentText?.simpleText) {
      text = c.contentText.simpleText;
    }
    if (!text.trim()) return null;
    let time = "";
    if (Array.isArray(c.publishedTimeText?.runs)) {
      time = c.publishedTimeText.runs.map((r) => r.text || "").join("");
    } else if (c.publishedTimeText?.simpleText) {
      time = c.publishedTimeText.simpleText;
    }
    return {
      id: c.commentId,
      author: (c.authorText?.simpleText || c.author?.simpleText || "?").trim(),
      avatar: c.authorThumbnail?.thumbnails?.[0]?.url || null,
      text,
      time: time.trim(),
      likes: c.likeCount || 0,
      likesLabel: c.likeCount ? String(c.likeCount) : "",
      replies: Number(c.replyCount) || 0,
      isCreator: Boolean(c.authorIsChannelOwner),
      hearted: Boolean(c.actionButtons?.commentActionButtonsRenderer?.creatorHeart?.creatorHeartRenderer?.isHearted),
      link: `https://www.youtube.com/watch?v=${videoId}&lc=${c.commentId}`,
    };
  }

  function parseThreadV2(entity, videoId, entities) {
    const p = entity?.properties || {};
    const content = p.content?.content || "";
    if (!content.trim()) return null;
    // Notliked — счётчик без нашего собственного лайка (Liked = +1, если зритель лайкнул сам).
    // ?? а не ||: у комментария без лайков «Notliked» — пустая строка, а
    // «Liked» = лайки + ваш, то есть «1»
    const likesLabel = entity.toolbar?.likeCountNotliked ?? entity.toolbar?.likeCountLiked ?? "";
    const state = p.toolbarStateKey && entities ? entities.get("state:" + p.toolbarStateKey) : null;
    return {
      id: p.commentId || null,
      author: (entity.author?.displayName || "").trim() || "?",
      avatar: entity.author?.avatarThumbnailUrl || null,
      text: content,
      time: (p.publishedTime || "").trim(),
      likes: parseLikes(likesLabel),
      likesLabel,
      // всё это приходит в том же ответе YouTube — бесплатно
      replies: parseLikes(entity.toolbar?.replyCount),
      isCreator: Boolean(entity.author?.isCreator),
      hearted: state?.heartState === "TOOLBAR_HEART_STATE_HEARTED",
      link: p.commentId ? `https://www.youtube.com/watch?v=${videoId}&lc=${p.commentId}` : null,
    };
  }

  async function innerTubePost(payload, timeoutMs = 20000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const cfg = innerTubeConfig();
    let resp;
    try {
      resp = await fetch(`https://www.youtube.com/youtubei/v1/next?${cfg.key ? `key=${encodeURIComponent(cfg.key)}&` : ""}prettyPrint=false`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-YouTube-Client-Name": "1",
          "X-YouTube-Client-Version": cfg.version,
        },
        credentials: "include",
        signal: controller.signal,
        body: JSON.stringify(payload),
      });
    } catch (e) {
      if (e?.name === "AbortError") throw new Error("innerTubeTimeout");
      throw new Error("innerTubeNetwork:" + String(e?.message || e));
    } finally {
      clearTimeout(timer);
    }
    if (resp.status === 403 || resp.status === 429) {
      throw new Error("innerTubeBlocked:" + resp.status);
    }
    if (!resp.ok) throw new Error("innerTube:" + resp.status);
    return resp.json();
  }

  // Токен сортировки «Новые» из меню заголовка панели комментариев
  // (проверено на живом YouTube: engagementPanelTitleHeaderRenderer.menu.
  // sortFilterSubMenuRenderer.subMenuItems[1] — «Новые», [0] — «Сначала популярные»).
  function newestSortToken(data) {
    for (const panel of data.engagementPanels || []) {
      const items =
        panel?.engagementPanelSectionListRenderer?.header?.engagementPanelTitleHeaderRenderer?.menu
          ?.sortFilterSubMenuRenderer?.subMenuItems;
      const tok = Array.isArray(items) ? items[1]?.serviceEndpoint?.continuationCommand?.token : null;
      if (tok) return tok;
    }
    return null;
  }

  // Один тред: новая схема (сущность по commentKey) или старая (commentRenderer)
  function parseThreadNode(ctr, videoId, entities) {
    const commentKey = ctr?.commentViewModel?.commentViewModel?.commentKey;
    const entity = commentKey ? entities.get(commentKey) || entities.get(decodeBase64Url(commentKey)) : null;
    if (entity) return parseThreadV2(entity, videoId, entities);
    if (ctr?.commentRenderer) return parseThread({ commentRenderer: ctr.commentRenderer }, videoId);
    return null;
  }

  // Самопроверка (selfcheck.js): первая страница комментариев тем же кодом,
  // что и обычный сбор, — и сколько полей разобралось. Только чтение.
  async function selfCheckComments(videoId) {
    innerTubeConfig();
    const cfgFromPage = Boolean(ytcfgCache);
    const page = await innerTubePost({ context: baseContext(), videoId });
    const token = commentSectionToken(page);
    if (!token) return { cfgFromPage, section: false };
    const data = await innerTubePost({ context: baseContext(), continuation: token });
    const entities = buildEntityMap(data);
    const nodes = findThreadNodes(data);
    const r = { cfgFromPage, section: true, threads: nodes.length, parsed: 0, withAuthor: 0, withTime: 0, withLikes: 0, next: Boolean(findNextToken(data)) };
    for (const node of nodes) {
      const c = parseThreadNode(node.commentThreadRenderer, videoId, entities);
      if (!c?.id || !c.text.trim()) continue;
      r.parsed++;
      if (c.author && c.author !== "?") r.withAuthor++;
      if (c.time) r.withTime++;
      if (c.likes > 0) r.withLikes++;
    }
    return r;
  }

  // Первые две страницы популярных комментариев — для точек на полосе (comments.js)
  globalThis.__ytcsFirstComments = async (videoId) => {
    let token = commentSectionToken(await innerTubePost({ context: baseContext(), videoId }));
    const out = [];
    for (let i = 0; i < 2 && token; i++) {
      const data = await innerTubePost({ context: baseContext(), continuation: token });
      const entities = buildEntityMap(data);
      for (const n of findThreadNodes(data)) {
        const c = parseThreadNode(n.commentThreadRenderer, videoId, entities);
        if (c) out.push({ text: c.text, likes: c.likes });
      }
      token = findNextToken(data);
    }
    return out;
  };

  async function collectViaInnerTube(videoId, limit, onBatch, mine, order = "top") {
    const out = [];
    const seen = new Set();

    // Шаг 1: получить токен секции комментариев с watch-страницы
    let token = null;
    {
      if (collector !== mine || collector?.cancelled) throw new Error("cancelled");
      const page = await innerTubePost({ context: baseContext(), videoId });
      // «Сначала новые» — стартуем с токена сортировки; если его нет — как обычно
      token = (order === "new" && newestSortToken(page)) || commentSectionToken(page);
    }
    if (!token) throw new Error("innerTubeNoCommentsSection");

    // Шаг 2+: листать комментарии по continuation
    let emptyPages = 0;
    while (out.length < limit && token) {
      if (collector !== mine || collector?.cancelled) throw new Error("cancelled");
      const data = await innerTubePost({ context: baseContext(), continuation: token });
      const entities = buildEntityMap(data);
      const before = out.length;

      for (const node of findThreadNodes(data)) {
        if (out.length >= limit) break;
        const ctr = node.commentThreadRenderer;
        const parsed = parseThreadNode(ctr, videoId, entities);
        if (!parsed || !parsed.text.trim() || seen.has(parsed.id)) continue;
        // Токен ветки ответов: панель подгрузит их по клику «Ответы (N)».
        const replyToken = (ctr?.replies?.commentRepliesRenderer?.contents || []).find(
          (x) => x?.continuationItemRenderer
        )?.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token;
        if (replyToken) parsed.replyToken = replyToken;
        seen.add(parsed.id);
        out.push(parsed);
      }

      token = findNextToken(data);
      if (out.length === before) {
        emptyPages++;
        // YouTube перестал отдавать новые комментарии (контент закончился или
        // ответ сменил схему) — не листаем дальше вхолостую.
        if (emptyPages >= 3) break;
      } else {
        emptyPages = 0;
      }
      if (!token) break;
      onBatch?.(out);
      await sleep(350);
    }
    return out;
  }

  // Порция ответов в ветке (обычно по 10) и токен следующей порции.
  // Формат проверен на живом YouTube: ответы — commentViewModel.commentKey,
  // «Другие ответы» — continuationItemRenderer.button…continuationCommand.
  async function fetchReplies(token) {
    const videoId = videoIdFromUrl();
    const data = await innerTubePost({ context: baseContext(), continuation: token });
    const entities = buildEntityMap(data);
    const replies = [];
    let next = null;
    walk(
      data,
      (o) => {
        const key = o.commentViewModel?.commentKey || o.commentViewModel?.commentViewModel?.commentKey;
        if (key) {
          const e = entities.get(key) || entities.get(decodeBase64Url(key));
          const parsed = e ? parseThreadV2(e, videoId, entities) : null;
          if (parsed) replies.push(parsed);
          return true;
        }
        const ci = o.continuationItemRenderer;
        const tok =
          ci?.button?.buttonRenderer?.command?.continuationCommand?.token ||
          ci?.continuationEndpoint?.continuationCommand?.token;
        if (tok) next = tok;
        return false;
      },
      0,
      14
    );
    return { replies, next };
  }

  // ---------------- Расшифровка видео («О видео») ----------------
  // Основной путь — youtubei/v1/get_panel (transcript.js, без DOM: работает и во
  // встроенном плеере библиотеки). Запасные — только на странице видео:
  // timedtext из данных плеера (если YouTube отдаст его без PO-токена) и
  // родная панель «Расшифровка видео».

  // captionTracks из inline-данных страницы — только при первой загрузке
  // этого видео (после SPA-перехода там данные прошлого ролика).
  function inlineCaptionTracks(id) {
    for (const s of document.scripts) {
      const t = s.textContent;
      if (!t || !t.includes("captionTracks") || !t.includes(id)) continue;
      const m = t.match(/"captionTracks":(\[.*?\])\s*,\s*"audioTracks"/s);
      if (!m) continue;
      try {
        const tracks = JSON.parse(m[1]);
        if (tracks.some((x) => String(x.baseUrl || "").includes(`v=${id}`))) return tracks;
      } catch (e) {
        /* не JSON — пропускаем */
      }
    }
    return [];
  }

  async function transcriptFromTimedtext(id) {
    const tracks = inlineCaptionTracks(id);
    if (!tracks.length) return null;
    // ручная дорожка раньше автоматической
    const track = tracks.find((x) => x.kind !== "asr") || tracks[0];
    const url = new URL(track.baseUrl, location.origin);
    url.searchParams.set("fmt", "json3");
    const resp = await fetch(url.href, { credentials: "include" });
    const body = await resp.text();
    if (!resp.ok || !body.trim()) return null; // без PO-токена YouTube отдаёт пустоту
    const data = JSON.parse(body);
    const segments = [];
    for (const ev of data.events || []) {
      const text = (ev.segs || [])
        .map((s) => s.utf8 || "")
        .join("")
        .replace(/\s+/g, " ")
        .trim();
      if (text) segments.push({ t: Math.floor((ev.tStartMs || 0) / 1000), text });
    }
    return segments.length ? { segments, chapters: [], source: "timedtext" } : null;
  }

  const transcriptNodes = () => [...document.querySelectorAll("transcript-segment-view-model, ytd-transcript-segment-renderer")];
  const transcriptSign = (nodes) => nodes.slice(0, 5).map((n) => n.textContent.replace(/\s+/g, " ").trim()).join("|");
  let staleTranscript = ""; // начало расшифровки, открытой у прошлого видео
  document.addEventListener("yt-navigate-start", () => (staleTranscript = transcriptSign(transcriptNodes())));
  async function transcriptFromDom(id) {
    if (OUR_EMBED || location.pathname !== "/watch" || videoIdFromUrl() !== id) return null;
    const read = transcriptNodes;
    let nodes = read();
    if (nodes.length && transcriptSign(nodes) === staleTranscript) return null; // осталась от прошлого видео
    let opened = null;
    if (!nodes.length) {
      // кнопки «Показать расшифровку» нет — значит, у видео нет субтитров
      const btn = document.querySelector("ytd-video-description-transcript-section-renderer button");
      if (!btn) return null;
      btn.click();
      opened = true;
      for (let i = 0; i < 40 && !(nodes = read()).length; i++) await sleep(250);
      if (videoIdFromUrl() !== id) return null; // ушли на другое видео — расшифровка уже его
    }
    const segments = [];
    for (const n of nodes) {
      const ts =
        n.querySelector(".segment-timestamp")?.textContent ||
        n.querySelector('[aria-hidden="true"]')?.textContent ||
        "";
      const text = (n.querySelector(".segment-text, span[role='text']")?.textContent || "").replace(/\s+/g, " ").trim();
      const t = globalThis.__ytcsTranscript?.hmsToSec(ts);
      if (text && Number.isFinite(t)) segments.push({ t, text });
    }
    if (opened) {
      const panel = nodes[0]?.closest("ytd-engagement-panel-section-list-renderer");
      panel?.querySelector("#visibility-button button, #visibility-button yt-button-shape button")?.click();
    }
    return segments.length ? { segments, chapters: [], source: "dom" } : null;
  }

  async function getTranscript(id) {
    let main = null;
    let mainErr = null;
    try {
      main = await globalThis.__ytcsTranscript.fetchTranscript(id, { clientVersion: innerTubeConfig().version });
      if (main.segments.length || main.noiseOnly) return main;
    } catch (e) {
      mainErr = e;
    }
    for (const fallback of [transcriptFromTimedtext, transcriptFromDom]) {
      try {
        const r = await fallback(id);
        if (r?.segments.length) return r;
      } catch (e) {
        console.warn("[ytcs] запасной путь расшифровки:", e);
      }
    }
    if (mainErr) throw mainErr;
    return main; // пусто — субтитров у видео нет
  }
  // «Поиск по речи» в плеере (speech.js) берёт субтитры тем же путём, с запасными
  globalThis.__ytcsGetTranscript = getTranscript;

  function decodeBase64Url(s) {
    try {
      const b64 = String(s).replace(/-/g, "+").replace(/_/g, "/");
      const bin = atob(b64);
      const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
      return new TextDecoder().decode(bytes);
    } catch (e) {
      return s;
    }
  }

  // ---------------- DOM fallback ----------------

  function readDomComment(root) {
    const textEl = root.querySelector("#content-text");
    const text = (textEl?.textContent || "").trim();
    if (!text) return null;
    const authorEl = root.querySelector("#author-text");
    const author = (authorEl?.textContent || "?").trim();
    const img = root.querySelector("#author-thumbnail img, yt-img-shadow img");
    const avatar = (img?.getAttribute("src") || "").split("=")[0] || null;
    const likesEl = root.querySelector("#vote-count-middle");
    const likes = parseLikes(likesEl?.textContent || "0");
    const timeEl = root.querySelector("#published-time-text");
    const id = root.querySelector("#comment, yt-comment-view-model")?.getAttribute("comment-id");
    return {
      id: id || `dom${Date.now()}${Math.random().toString(36).slice(2, 8)}`,
      author,
      avatar,
      text,
      time: (timeEl?.textContent || "").trim(),
      likes,
      link: id ? `https://www.youtube.com/watch?v=${videoIdFromUrl()}&lc=${id}` : null,
    };
  }

  async function collectViaDom(videoId, limit, onBatch, mine) {
    const out = [];
    // Ключ дедупликации: настоящий comment-id, а без него — автор+текст.
    // Раньше без comment-id каждому проходу доставался новый случайный id,
    // и одни и те же комментарии добавлялись снова, пока не набирался лимит.
    const seen = new Set();
    const tab = location.pathname.startsWith("/shorts");
    let stagnant = 0;
    try {
    for (let i = 0; i < 60 && out.length < limit; i++) {
      if (collector !== mine || collector?.cancelled) throw new Error("cancelled");
      const before = out.length;
      const nodes = document.querySelectorAll("ytd-comment-renderer, ytd-comment-view-model");
      for (const n of nodes) {
        if (out.length >= limit) break;
        const parsed = readDomComment(n);
        if (!parsed) continue;
        const key = parsed.link ? parsed.id : `${parsed.author}\u0000${parsed.text}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(parsed);
      }
      if (!tab) {
        // На обычном видео (не шортсах) — показать блок комментариев YouTube,
        // чтобы он их подмонтировал, и кликнуть «показать ещё». Страницу не
        // прокручиваем: она сама уезжала вниз, пока человек смотрел видео.
        peekComments(!nodes.length);
        document.querySelector("ytd-button-renderer#more-replies")?.click();
        const cont = document.querySelector(
          "ytd-continuation-item-renderer ytd-button-renderer"
        );
        cont?.querySelector("tp-yt-paper-button, button")?.click();
      }
      onBatch?.(out);
      if (out.length === before) {
        stagnant++;
        // Ничего нового за несколько проходов — контент-скриптом уже всё собрано
        // или комментарии монтируются лениво; не крутим цикл впустую.
        if (stagnant >= 4) break;
      } else {
        stagnant = 0;
      }
      await sleep(800);
    }
    } finally {
      peekComments(false);
    }
    return out;
  }

  // YouTube грузит комментарии, когда их блок попадает на экран. Если он ниже экрана,
  // на время кладём его невидимым поверх окна — место на странице не меняется.
  let peeked = null; // { el, style, spacer }
  function peekComments(on) {
    if (!on) {
      if (!peeked) return;
      peeked.el.setAttribute("style", peeked.style);
      if (!peeked.style) peeked.el.removeAttribute("style");
      peeked.spacer.remove();
      peeked = null;
      return;
    }
    const el = document.querySelector("ytd-comments#comments, #comments");
    if (peeked || !el || el.hidden) return;
    const r = el.getBoundingClientRect();
    if (r.top < innerHeight && r.bottom > 0) return; // и так на экране
    const spacer = document.createElement("div");
    spacer.style.cssText = `width:${r.width}px;height:${r.height}px`;
    peeked = { el, style: el.getAttribute("style") || "", spacer };
    el.after(spacer);
    el.style.cssText += `;position:fixed;top:0;left:0;width:${Math.max(400, r.width)}px;height:100vh;overflow:hidden;opacity:0;pointer-events:none;z-index:-1`;
  }

  // ---------------- Оркестрация сбора ----------------

  async function runCollection(videoId, force) {
    if (!videoId) return;
    // Стартуем «поколение» сбора до любых await: если за время чтения хранилища
    // придёт навигация на другое видео или новый рановер без force — оба
    // увидели чужой collector и старый не должен сам себя перезапускать.
    const gen = ++collectGen;
    const stateKey = K.state(videoId);
    const { [stateKey]: prev } = await sessionGet([stateKey]);
    if (!force && prev) {
      if (prev.status === "done") return;
      // «loading», зависшее от предыдущего процесса (страница перезагружена,
      // сборщик умер, но статус остался) — перезапускаем.
      if (prev.status === "loading" && collector && collector.videoId === videoId && !collector.cancelled) {
        return;
      }
    }

    const settings = (await chrome.storage.local.get("settings")).settings || {};
    const max = Math.min(Math.max(parseInt(settings.maxComments, 10) || DEFAULT_MAX, 10), 2000);
    const mode = settings.collectMode || "auto";
    const order = settings.commentOrder === "new" ? "new" : "top";

    // Другой сбор уже запущен после нас (новая навигация/force) — отступаем.
    if (collector && collector.gen > gen) return;

    collector = { gen, videoId, cancelled: false };
    await sessionSet({ [stateKey]: { status: "loading", fetched: 0, max, error: null } });
    send({ type: "yt:progress", videoId, status: "loading", fetched: 0, max });

    let comments = [];
    const mine = collector;
    // Собранное по ходу: при сбое или отмене посреди сбора сохраняем его, а не
    // теряем (раньше 1500 из 2000 при обрыве превращались в 0). base — то, что
    // успел собрать InnerTube до перехода на сбор со страницы.
    let base = [];
    let partial = [];
    let savedAt = 0;
    const merge = (a, b) => {
      const seen = new Set(a.map((c) => c.id));
      return a.concat(b.filter((c) => !seen.has(c.id)));
    };
    const onBatch = async (list) => {
      if (collector !== mine) return;
      partial = merge(base, list || []).slice(0, max);
      // сами комментарии пишем не чаще раза в 2 с — это сотни КБ
      const patch = { [stateKey]: { status: "loading", fetched: partial.length, max, error: null } };
      if (Date.now() - savedAt > 2000) {
        patch[K.comments(videoId)] = partial;
        savedAt = Date.now();
      }
      await sessionSet(patch);
      send({ type: "yt:progress", videoId, status: "loading", fetched: partial.length, max });
    };
    // сбор прерван, но что-то собрано — это «готово, частично»
    const keepPartial = async (reason) => {
      const list = partial.slice(0, max);
      await sessionSet({
        [stateKey]: { status: "done", fetched: list.length, max, error: null, stopped: reason },
        [K.comments(videoId)]: list,
      });
      send({ type: "yt:progress", videoId, status: "done", fetched: list.length, max, stopped: reason });
      send({ type: "yt:ready", videoId, count: list.length });
    };

    try {
      if (mode === "innerTube" || mode === "auto") {
        try {
          comments = await collectViaInnerTube(videoId, max, onBatch, mine, order);
          if (mode === "auto" && !comments.length) {
            // InnerTube технически ответил, но комментарии не разобрались —
            // добираем из DOM, пока не набрали лимит.
            const rest = max - comments.length;
            if (rest > 0) {
              comments = comments.concat(await collectViaDom(videoId, rest, onBatch, mine));
            }
          }
        } catch (e) {
          const em = String(e.message);
          const fallback =
            mode === "auto" &&
            (em.startsWith("innerTubeBlocked") ||
              em.startsWith("innerTubeNoCommentsSection") ||
              em.startsWith("innerTubeTimeout"));
          if (fallback) {
            // начатое InnerTube не выбрасываем — добираем со страницы до лимита
            base = partial.slice();
            const rest = max - base.length;
            comments = rest > 0 ? merge(base, await collectViaDom(videoId, rest, onBatch, mine)) : base;
          } else {
            throw e;
          }
        }
      } else {
        comments = await collectViaDom(videoId, max, onBatch, mine);
      }
      comments = comments.slice(0, max);
      await sessionSet({
        [stateKey]: { status: "done", fetched: comments.length, max, error: null },
        [K.comments(videoId)]: comments,
      });
      // max — лимит, с которым собирали (панель сравнивает его с текущим лимитом)
      send({ type: "yt:progress", videoId, status: "done", fetched: comments.length, max });
      send({ type: "yt:ready", videoId, count: comments.length });
    } catch (e) {
      const msg = String(e.message || e);
      if (msg === "cancelled") {
        // Нас вытеснил новый сбор (перезапуск/другое видео) — он сам ведёт статус.
        // Раньше здесь писалось «idle» поверх его «loading» и рассылалась ложная ошибка.
        if (collector !== mine) return;
        if (partial.length) return keepPartial("cancelled");
        await sessionSet({ [stateKey]: { status: "idle", fetched: 0, max, error: null } });
        send({ type: "yt:progress", videoId, status: "idle", fetched: 0, max });
        return;
      }
      if (partial.length && collector === mine) return keepPartial("error");
      await sessionSet({ [stateKey]: { status: "error", fetched: comments.length, max, error: msg } });
      send({ type: "yt:progress", videoId, status: "error", fetched: comments.length, max, error: msg });
    }
  }

  async function handlePage({ forceCollect = false } = {}) {
    if (!alive()) return;
    const id = videoIdFromUrl();
    if (!id) {
      currentVideoId = null;
      // ушли с видео — сбор (скролл и клики по странице) останавливаем
      collectGen++;
      if (collector && !collector.cancelled) collector.cancelled = true;
      send({ type: "yt:away" });
      return;
    }
    if (id === currentVideoId && !forceCollect) return;
    // Ушли на другое видео — гасим активный сбор предыдущего, иначе его цикл
    // продолжит крутиться в фоне и дёргать DOM (клики/скролл в шортсах).
    collectGen++;
    if (collector && collector.videoId !== id && !collector.cancelled) {
      collector.cancelled = true;
    }
    currentVideoId = id;
    void touchVideoOrder(id);

    // светимся на новом видео
    const meta = extractMeta();
    await storeMeta(meta);
    // Сразу после загрузки/перехода YouTube ещё не дорисовал шапку: название и
    // канал бывают пустыми (проверено на живой странице). Дочитываем позже.
    // Перечитываем всегда: даже «полные» данные сразу после перехода бывают
    // от прошлого видео (длительность у <video> ещё старая).
    {
      for (const delay of [1500, 4000]) {
        setTimeout(() => {
          if (currentVideoId !== id) return;
          const again = extractMeta();
          if (again && (again.channelName !== meta?.channelName || again.title !== meta?.title || again.duration !== meta?.duration || again.channelAvatar !== meta?.channelAvatar)) {
            void storeMeta(again);
          }
        }, delay);
      }
    }
    const { [K.state(id)]: st } = await sessionGet([K.state(id)]);
    if (st?.status === "done") {
      send({ type: "yt:progress", videoId: id, status: "done", fetched: st.fetched, max: st.max });
      void touchVideoOrder(id);
    } else {
      // Shorts листают один за другим: собирать у каждого — лишние запросы рядом с теми, которыми сам YouTube
      // грузит ролик и его комментарии. Начинаем там, где задержались
      const wait = !forceCollect && location.pathname.startsWith("/shorts/") ? 3000 : 0;
      if (!wait) return void runCollection(id, forceCollect);
      setTimeout(() => currentVideoId === id && alive() && void runCollection(id, false), wait);
    }
  }

  // ---------------- Плеер: без автозапуска и без полосы прогресса ----------------
  // Замена устаревшим AutoplayStopper и ToggleVideoProgressBars. Оба режима
  // включаются в настройках панели и применяются сразу, без перезагрузки.
  const playerPrefs = { noAutoplay: false, hideProgress: false, sponsorSkip: true, channelSpeed: true, focusMode: false, silenceSkip: false, channelVolume: true, volumeLeveler: false, dualSubs: false, audioOnlyChannels: true, introSkip: true, ctxMenu: true, quickMenu: null, quickBar: null };

  let quickSaving = 0;
  // Стиль скрытия полосы ставит early.js (document_start) — до отрисовки плеера.
  const applyHideProgress = () => globalThis.__ytcs?.applyHideProgress?.();

  function readPlayerPrefs(settings, { announce = false } = {}) {
    const before = { ...playerPrefs };
    playerPrefs.noAutoplay = Boolean(settings?.noAutoplay);
    playerPrefs.hideProgress = Boolean(settings?.hideProgress);
    playerPrefs.sponsorSkip = settings?.sponsorSkip !== false; // пропуск вставок — sponsor.js, по умолчанию вкл.
    playerPrefs.channelSpeed = settings?.channelSpeed !== false; // скорость по каналам — speed.js, по умолчанию вкл.
    playerPrefs.focusMode = Boolean(settings?.focusMode); // «Без отвлечений» — focus.js
    playerPrefs.silenceSkip = Boolean(settings?.silenceSkip); // «Пропускать тишину» — silence.js
    playerPrefs.channelVolume = settings?.channelVolume !== false; // громкость по каналам — volume.js, по умолчанию вкл.
    playerPrefs.volumeLeveler = Boolean(settings?.volumeLeveler); // «Выравнивать громкость» — volume.js
    playerPrefs.dualSubs = Boolean(settings?.dualSubs); // «Двойные субтитры» — dualsubs.js
    playerPrefs.introSkip = settings?.introSkip !== false; // пропуск вступлений по каналам — intro.js, по умолчанию вкл.
    playerPrefs.audioOnlyChannels = settings?.audioOnlyChannels !== false; // «Только звук по каналам» — audioonly.js, по умолчанию вкл.
    // кнопки сверху меню и на нижней полосе — quickList(); свои отметки ещё пишутся — не откатываем
    if (!quickSaving) [playerPrefs.quickMenu, playerPrefs.quickBar] = [settings?.quickMenu, settings?.quickBar];
    playerPrefs.ctxMenu = settings?.ctxMenu !== false; // своё меню по правому щелчку — ctxmenu.js, по умолчанию вкл.
    applyHideProgress();
    syncMenuToggles(); // меню в плеере следует за настройками из панели
    // Переключили из панели, системного меню или горячей клавишей — короткая
    // плашка на странице подтверждает, что сработало (в открытом меню плеера
    // и так виден переключатель — там не дублируем).
    if (announce && !uiMenu?.classList.contains("open")) {
      if (before.noAutoplay !== playerPrefs.noAutoplay) {
        showPageToast(playerPrefs.noAutoplay ? "Видео не будут запускаться сами" : "Автозапуск видео — как обычно", UI_ICONS.pause);
      } else if (before.hideProgress !== playerPrefs.hideProgress) {
        showPageToast(playerPrefs.hideProgress ? "Полоса прогресса скрыта" : "Полоса прогресса видна", UI_ICONS.bar);
      } else if (before.sponsorSkip !== playerPrefs.sponsorSkip) {
        showPageToast(playerPrefs.sponsorSkip ? "Рекламные вставки будут пропускаться" : "Рекламные вставки — как обычно", UI_ICONS.skip);
      } else if (before.channelSpeed !== playerPrefs.channelSpeed) {
        showPageToast(playerPrefs.channelSpeed ? "Скорость будет запоминаться для каждого канала" : "Скорость больше не запоминается по каналам", UI_ICONS.speed);
      } else if (before.focusMode !== playerPrefs.focusMode) {
        showPageToast(playerPrefs.focusMode ? "Режим без отвлечений включён" : "Режим без отвлечений выключен", UI_ICONS.focus);
      } else if (before.silenceSkip !== playerPrefs.silenceSkip) {
        showPageToast(playerPrefs.silenceSkip ? "Паузы в речи будут проходить быстрее" : "Паузы в речи — как обычно", UI_ICONS.silence);
      } else if (before.channelVolume !== playerPrefs.channelVolume) {
        showPageToast(playerPrefs.channelVolume ? "Громкость будет запоминаться для каждого канала" : "Громкость больше не запоминается по каналам", UI_ICONS.volume);
      } else if (before.volumeLeveler !== playerPrefs.volumeLeveler) {
        showPageToast(playerPrefs.volumeLeveler ? "Громкость выравнивается: тихое громче, громкое тише" : "Громкость — как в видео", UI_ICONS.leveler);
      } else if (before.dualSubs !== playerPrefs.dualSubs) {
        showPageToast(playerPrefs.dualSubs ? "Двойные субтитры включены" : "Двойные субтитры выключены", UI_ICONS.subs);
      } else if (before.introSkip !== playerPrefs.introSkip) {
        showPageToast(playerPrefs.introSkip ? "Вступления будут пропускаться по каналам" : "Вступления больше не пропускаются", UI_ICONS.intro);
      } else if (before.audioOnlyChannels !== playerPrefs.audioOnlyChannels) {
        showPageToast(playerPrefs.audioOnlyChannels ? "«Только звук» будет запоминаться для каждого канала" : "«Только звук» больше не запоминается по каналам", UI_ICONS.headphones);
      } else if (before.ctxMenu !== playerPrefs.ctxMenu) {
        showPageToast(playerPrefs.ctxMenu ? "Правый щелчок — меню расширения" : "Правый щелчок — обычное меню браузера", UI_ICONS.ctxmenu);
      }
    }
  }

  chrome.storage.local
    .get("settings")
    .then((o) => {
      readPlayerPrefs(o.settings);
    })
    .catch(() => {});
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes.settings) readPlayerPrefs(changes.settings.newValue, { announce: true });
  });

  // Блокировка автозапуска — в early.js: он грузится раньше плеера и успевает
  // остановить видео до первого кадра.
  const isWatchPage = () => location.pathname === "/watch" || OUR_EMBED;

  // ---------------- Слой для плашек над новым встроенным плеером ----------------
  // Новый встроенный плеер (библиотека, ноябрь 2026) рисует панель управления отдельным
  // слоем #player-controls поверх всего #movie_player: у #movie_player свой слой
  // (z-index: 0), а слой управления идёт в разметке позже. Плашки модулей внутри
  // #movie_player видны, но нажатия до них не доходят (поле заметки, «Вернуть» у
  // SponsorBlock, «Сбросить» у скорости и громкости канала, таймер сна, лимит).
  // Модули кладут плашку не прямо в плеер, а в globalThis.__ytcsPlayerLayer(плеер):
  // на YouTube это сам плеер, в новом встроенном — слой над ним той же величины.
  // Слой прозрачен для мыши, у самих плашек мышь ловит только показанная часть.
  let embedLayer = null;
  let embedLayerFor = null;
  function fitEmbedLayer() {
    const r = embedLayerFor?.getBoundingClientRect();
    if (!embedLayer || !r) return;
    Object.assign(embedLayer.style, { left: r.left + "px", top: r.top + "px", width: r.width + "px", height: r.height + "px" });
  }
  function playerLayer(p) {
    if (!OUR_EMBED || !p || !document.getElementById("player-controls")) return p;
    // плеер во весь экран сам по себе (а не вся страница встроенного плеера) — слой не был бы виден
    const fs = document.fullscreenElement;
    if (fs && !fs.contains(document.body)) return p;
    if (!embedLayer) {
      embedLayer = document.createElement("div");
      embedLayer.id = "ytcs-embed-layer";
      embedLayer.style.cssText = "position: fixed; z-index: 2147482000; margin: 0; padding: 0; border: 0; pointer-events: none;";
      addEventListener("resize", fitEmbedLayer);
      document.addEventListener("fullscreenchange", () => setTimeout(fitEmbedLayer, 50));
    }
    if (embedLayer.parentElement !== document.body) document.body.appendChild(embedLayer);
    embedLayerFor = p;
    fitEmbedLayer();
    return embedLayer;
  }
  globalThis.__ytcsPlayerLayer = playerLayer;

  // ---------------- Кнопка и меню в плеере YouTube ----------------
  // Своё меню в стиле плеера (системное контекстное меню Chrome не
  // стилизуется). Кнопка встаёт рядом с шестерёнкой настроек и наследует
  // классы плеера — размеры и поведение как у родных кнопок.
  const UI_CSS = `
    :is(.ytcs-btn, .ytcs-pbtn) svg { width: 24px; height: 24px; display: block; margin: auto; }
    :is(.ytcs-btn, .ytcs-pbtn) { opacity: .92; }
    /* чуть толще, чем в меню (рядом залитые значки YouTube), но не жирно: мелкие детали слипаются */
    .ytcs-pbtn:not(.ytcs-progbtn) svg { stroke-width: 1.9; }
    .ytcs-pbtn[hidden] { display: none !important; }
    .ytcs-pbtn:not(.ytcs-progbtn)[aria-pressed="true"] svg { color: #ff8fa4; }
    :is(.ytcs-btn, .ytcs-pbtn):hover { opacity: 1; }
    /* полоса прокрутки: тонкая, скруглённая, без кнопок-стрелок */
    .ytcs-menu::-webkit-scrollbar { width: 12px; }
    .ytcs-menu::-webkit-scrollbar-track { background: transparent; }
    .ytcs-menu::-webkit-scrollbar-button { display: none; }
    .ytcs-menu::-webkit-scrollbar-thumb { min-height: 36px; border: 3px solid transparent; border-radius: 6px; background: rgba(255, 255, 255, .28) content-box; }
    .ytcs-menu::-webkit-scrollbar-thumb:hover { background-color: rgba(255, 255, 255, .5); }
    .ytcs-menu {
      position: absolute; right: 12px; bottom: 64px; z-index: 75;
      width: 300px; max-width: calc(100% - 24px); padding: 8px 0;
      box-sizing: border-box; max-height: calc(100% - 76px); overflow-y: auto; overflow-x: hidden; overscroll-behavior: contain; /* маленький плеер — меню прокручивается, а не обрезается */
      background: rgba(30, 30, 34, .62);
      -webkit-backdrop-filter: blur(24px) saturate(1.8) brightness(.72); backdrop-filter: blur(24px) saturate(1.8) brightness(.72);
      border-radius: 14px; box-shadow: 0 12px 40px rgba(0, 0, 0, .45), inset 0 0 0 .5px rgba(255, 255, 255, .22), inset 0 1px 0 rgba(255, 255, 255, .1);
      color: #f1f1f1; font: 500 14px/1.3 "YouTube Noto", Roboto, Arial, sans-serif;
      opacity: 0; transform: translateY(6px) scale(.97); transform-origin: 100% 100%;
      pointer-events: none; visibility: hidden;
      transition: opacity .16s ease, transform .22s cubic-bezier(.22, 1, .36, 1), visibility 0s linear .22s;
    }
    /* закрытое меню невидимо и для клавиатуры (visibility) — после анимации исчезновения */
    .ytcs-menu.open { opacity: 1; transform: none; pointer-events: auto; visibility: visible; transition-delay: 0s; }
    /* новый встроенный плеер (библиотека): кнопка в строке сверху справа рядом с ⚙ — 48×48, как соседние;
       меню — под ней, поверх слоя управления плеера (top/right/max-height ставит placeTopMenu) */
    .ytcs-btn-wrap { display: flex; align-items: center; }
    :is(.ytcs-btn, .ytcs-pbtn).ytcs-btn-top { display: grid; place-items: center; box-sizing: border-box; width: 48px; height: 48px; margin: 0; padding: 0;
      border: 0; border-radius: 50%; background: none; color: #fff; cursor: pointer; opacity: 1;
      filter: drop-shadow(0 0 2px rgba(0, 0, 0, .55)); transition: background-color .12s ease; }
    :is(.ytcs-btn, .ytcs-pbtn).ytcs-btn-top:hover, :is(.ytcs-btn, .ytcs-pbtn).ytcs-btn-top:focus-visible, .ytcs-btn.ytcs-btn-top[aria-expanded="true"] { background: rgba(255, 255, 255, .14); outline: none; }
    :is(.ytcs-btn, .ytcs-pbtn).ytcs-btn-top svg { width: 26px; height: 26px; }
    .ytcs-menu.ytcs-top { position: fixed; bottom: auto; z-index: 2147483000; transform: translateY(-6px) scale(.97); transform-origin: 100% 0; }
    .ytcs-menu.ytcs-top.open { transform: none; }
    .ytcs-menu :is(.ytcs-item, .ytcs-back) > span:not(.ytcs-switch) { position: relative; top: .07em; }
    .ytcs-item { display: flex; align-items: center; gap: 14px; width: 100%; min-height: var(--ytcs-ih, 40px); padding: 0 16px;
      background: none; border: 0; color: inherit; font: inherit; text-align: left; cursor: pointer;
      transition: background-color .12s ease; }
    .ytcs-item:hover, .ytcs-item:focus-visible { background: rgba(255, 255, 255, .1); outline: none; }
    .ytcs-item:active { background: rgba(255, 255, 255, .16); }
    .ytcs-item > svg { flex: none; width: 20px; height: 20px; opacity: .9; }
    .ytcs-item .ytcs-label { flex: 1; min-width: 0; } /* подпись — ровно по центру значка */
    .ytcs-item[hidden] { display: none; }
    .ytcs-item .ytcs-ellipsis { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
    /* вторая строка пункта: «Сэкономлено сегодня: 3 мин» у «Пропускать тишину» */
    .ytcs-item .ytcs-sub { display: block; margin-top: 2px; font-size: 12.5px; font-weight: 400; color: rgba(255, 255, 255, .78); font-variant-numeric: tabular-nums; }
    .ytcs-item .ytcs-sub[hidden] { display: none; }
    .ytcs-item:has(.ytcs-sub:not([hidden])) { padding-top: 5px; padding-bottom: 5px; }
    .ytcs-item .ytcs-aside { flex: none; color: #ff9fb1; font-weight: 600; font-variant-numeric: tabular-nums; }
    .ytcs-sep { height: 1px; margin: 6px 0; background: rgba(255, 255, 255, .1); }
    /* группы пунктов: линия сверху и подпись группы; пустая группа (всё скрыто) не показывается */
    .ytcs-group { margin-top: 6px; padding-top: 6px; border-top: 1px solid rgba(255, 255, 255, .1); }
    .ytcs-group:not(:has(.ytcs-item:not([hidden]))) { display: none; }
    /* самое частое — крупными кнопками сверху: значок над подписью, всегда видны */
    .ytcs-quick { display: grid; grid-template-columns: repeat(var(--n, 4), minmax(0, 1fr)); gap: 4px; padding: 0 8px; }
    .ytcs-tile[aria-pressed="true"] { color: #ff9fb1; }
    .ytcs-quick .ytcs-item { flex-direction: column; justify-content: center; gap: 5px; min-height: 0; height: 58px; padding: 0 2px; border-radius: 10px; }
    .ytcs-quick .ytcs-item > svg { width: 22px; height: 22px; }
    .ytcs-quick .ytcs-label { flex: none; max-width: 100%; font-size: 12px; line-height: 16px; text-align: center; white-space: nowrap; }
    /* совсем невысокий плеер: «Скорость» и «Громкость» — рядом, без слов (значки те же) */
    .ytcs-menu.tight .ytcs-rates { display: grid; grid-template-columns: 1fr 1fr; }
    .ytcs-menu.tight .ytcs-rates .ytcs-label { display: none; }
    .ytcs-menu.tight .ytcs-rate { gap: 2px; padding: 0 6px 0 16px; justify-content: space-between; }
    .ytcs-menu.tight .ytcs-rate + .ytcs-rate { padding: 0 14px 0 8px; }
    .ytcs-menu.tight .ytcs-rate > svg { margin-right: 0; }
    .ytcs-menu.tight .ytcs-rv { min-width: 0; }
    .ytcs-menu.tight .ytcs-step { width: 28px; height: 28px; }
    .ytcs-menu.tight { padding: 6px 0; }
    .ytcs-menu.tight .ytcs-group { margin-top: 4px; padding-top: 4px; }
    .ytcs-menu.tight .ytcs-pane > .ytcs-group:first-child { margin-top: 0; padding-top: 0; }
    .ytcs-menu.tight .ytcs-quick .ytcs-item { height: 48px; gap: 3px; }
    /* «Скорость − 1,5× +»: строка-переключатель, сама не нажимается — только кнопки */
    .ytcs-item.ytcs-rate { cursor: default; gap: 6px; box-sizing: border-box; } /* div, а не button: отступы — внутри ширины */
    .ytcs-item.ytcs-rate > svg { margin-right: 8px; }
    .ytcs-item.ytcs-rate:hover { background: none; }
    .ytcs-step { flex: none; display: grid; place-items: center; width: 30px; height: 30px; padding: 0; border: 0; border-radius: 50%;
      background: rgba(255, 255, 255, .12); color: #fff; cursor: pointer; transition: background-color .12s ease; }
    .ytcs-step:hover, .ytcs-step:focus-visible { background: rgba(255, 255, 255, .24); outline: none; }
    .ytcs-step:active { background: rgba(255, 255, 255, .32); }
    .ytcs-step svg { width: 16px; height: 16px; }
    .ytcs-rv { flex: none; min-width: 3em; text-align: center; color: #ff9fb1; font-weight: 700; font-variant-numeric: tabular-nums;
      }
    /* экраны меню: строка раздела со стрелкой › и шапка раздела «‹ Сохранить» */
    .ytcs-pane[hidden] { display: none; }
    .ytcs-pane > .ytcs-group:first-child, .ytcs-back + .ytcs-group { margin-top: 0; padding-top: 0; border-top: 0; }
    .ytcs-item.ytcs-nav > svg:last-child { width: 18px; height: 18px; opacity: .6; margin-right: -4px; }
    .ytcs-nav .ytcs-aside:empty { display: none; }
    /* «‹ Назад» в разделе: подсветка — как у пунктов и ровно по высоте строки (без отступа
       внутри под текстом), линия-разделитель — нижней границей строки */
    .ytcs-back { display: flex; align-items: center; gap: 14px; width: 100%; box-sizing: border-box; min-height: 41px;
      margin: 0 0 6px; padding: 0 16px; border: 0; border-bottom: 1px solid rgba(255, 255, 255, .1);
      background: none; color: inherit; font: inherit; font-weight: 700; text-align: left; cursor: pointer;
      transition: background-color .12s ease; }
    .ytcs-back svg { width: 20px; height: 20px; flex: none; }
    .ytcs-back span { line-height: 1.2; }
    .ytcs-back:hover, .ytcs-back:focus-visible { background: rgba(255, 255, 255, .1); outline: none; }
    .ytcs-back:active { background: rgba(255, 255, 255, .16); }
    /* «Быстрый доступ»: строка — действие, справа две отметки «Меню» и «Полоса», подписи столбцов — в шапке */
    .ytcs-item.ytcs-tune { cursor: default; box-sizing: border-box; gap: 0; }
    .ytcs-item.ytcs-tune:hover { background: none; }
    .ytcs-tune > svg { margin-right: 14px; }
    .ytcs-tk { position: relative; flex: none; display: grid; place-items: center; width: 46px; height: 32px; padding: 0; border: 0; background: none; color: #fff; cursor: pointer; }
    .ytcs-tk::before { content: ""; position: absolute; top: 4px; left: 11px; width: 24px; height: 24px; box-sizing: border-box; border-radius: 50%;
      background: rgba(255, 255, 255, .12); box-shadow: inset 0 0 0 1.5px rgba(255, 255, 255, .45); transition: background-color .15s ease, box-shadow .15s ease; }
    .ytcs-tk:hover::before { background: rgba(255, 255, 255, .24); }
    .ytcs-tk:focus-visible { outline: none; }
    .ytcs-tk:focus-visible::before { box-shadow: 0 0 0 2px #fff; }
    .ytcs-tk svg { position: relative; width: 16px; height: 16px; stroke-width: 2.6; opacity: 0; }
    .ytcs-tk[aria-pressed="true"]::before { background: #ff3b5c; box-shadow: none; }
    .ytcs-tk[aria-pressed="true"] svg { opacity: 1; }
    .ytcs-back span { flex: 1; }
    .ytcs-back i { flex: none; width: 46px; margin-left: -14px; font-style: normal; font-size: 12px; font-weight: 500; text-align: center; color: rgba(255, 255, 255, .78); }
    .ytcs-back i:last-child { margin-right: 0; }
    .ytcs-gh { padding: 6px 16px 4px; font-size: 12.5px; font-weight: 600; color: rgba(255, 255, 255, .75); }
    .ytcs-switch { position: relative; flex: none; width: 34px; height: 20px; border-radius: 999px;
      background: rgba(255, 255, 255, .25); transition: background-color .2s ease; }
    .ytcs-switch::after { content: ""; position: absolute; top: 2px; left: 2px; width: 16px; height: 16px; border-radius: 50%;
      background: #fff; box-shadow: 0 1px 3px rgba(0, 0, 0, .35); transition: transform .22s cubic-bezier(.22, 1, .36, 1); }
    .ytcs-item[aria-checked="true"] .ytcs-switch { background: #ff3b5c; }
    .ytcs-item[aria-checked="true"] .ytcs-switch::after { transform: translateX(14px); }
    .ytcs-note { padding: 4px 16px 6px; font-size: 12px; font-weight: 400; color: rgba(255, 255, 255, .75); min-height: 0; }
    .ytcs-note:empty { display: none; }
    .ytcs-toast { position: absolute; top: 16px; left: 50%; z-index: 80; display: flex; align-items: center; gap: 10px;
      padding: 11px 22px 11px 16px; border-radius: 999px; background: rgba(30, 30, 34, .62);
      -webkit-backdrop-filter: blur(24px) saturate(1.8) brightness(.72); backdrop-filter: blur(24px) saturate(1.8) brightness(.72);
      box-shadow: 0 8px 30px rgba(0, 0, 0, .4), inset 0 0 0 .5px rgba(255, 255, 255, .22), inset 0 1px 0 rgba(255, 255, 255, .1);
      color: #f1f1f1; font: 500 16px/22px "YouTube Noto", Roboto, Arial, sans-serif; white-space: nowrap;
      width: max-content; max-width: calc(100% - 32px); box-sizing: border-box;
      opacity: 0; transform: translate(-50%, -8px) scale(.97); pointer-events: none;
      transition: opacity .18s ease, transform .26s cubic-bezier(.22, 1, .36, 1); }
    .ytcs-toast.page { position: fixed; top: 72px; z-index: 9999; background: rgba(28, 28, 30, .9); }
    /* большие экраны (2K/4K) — плашка крупнее, чтобы её было видно */
    @media (min-width: 1600px) { .ytcs-toast { zoom: 1.15; } }
    @media (min-width: 2200px) { .ytcs-toast { zoom: 1.35; } }
    .ytcs-toast.show { opacity: 1; transform: translate(-50%, 0) scale(1); }
    .ytcs-toast svg { width: 20px; height: 20px; flex: none; color: #ff8fa4; }
    /* длинная плашка («Сохранено в «…»») в узком плеере переносится, а не обрезается */
    /* Roboto сидит в строке высоко: подпись на 1px ниже, значок — по центру плашки
       (высота 44px — ровно на экранах 100–200%, замер tools/align) */
    .ytcs-toast span { position: relative; top: 1px; min-width: 0; white-space: normal; text-wrap: balance; }
    .ytcs-toast .ytcs-spin { animation: ytcs-spin .9s linear infinite; }
    @keyframes ytcs-spin { to { transform: rotate(360deg); } }
    /* «Таймер сна» (sleep.js): пункт раскрывает варианты под собой — 15…90 мин, «В конце видео», «Выключить» */
    .ytcs-item[data-act="sleep"] .ytcs-aside:empty { display: none; }
    .ytcs-item .ytcs-chev { flex: none; width: 16px; height: 16px; margin-left: -6px; opacity: .55; transition: transform .2s ease; }
    .ytcs-item[aria-expanded="true"] .ytcs-chev { transform: rotate(180deg); }
    .ytcs-item[aria-expanded="true"] { background: rgba(255, 255, 255, .06); }
    .ytcs-sleep-opts { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 6px; box-sizing: border-box; width: 100%;
      padding: 6px 16px 10px; background: rgba(255, 255, 255, .06); }
    .ytcs-sleep-opts[hidden] { display: none; }
    /* «Повтор отрезка» (abloop.js): A — начало, B — конец (время под буквой), «Снять» — колонки поровну */
    .ytcs-item[data-act="ab"] .ytcs-aside:empty { display: none; }
    .ytcs-ab-opts { display: grid; grid-auto-flow: column; grid-auto-columns: minmax(0, 1fr); gap: 6px; box-sizing: border-box; width: 100%;
      padding: 6px 16px 10px; background: rgba(255, 255, 255, .06); }
    .ytcs-ab-opts[hidden] { display: none; }
    /* высота 46 px: «Снять» ровно посередине на 150 % и 200 % (замер tools/align, yt-menu-ab; при 44 px — −0,67 px) */
    .ytcs-ab-opts .ytcs-chip { height: 46px; }
    .ytcs-chip { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 1px; min-width: 0; height: 44px;
      box-sizing: border-box; padding: 0 4px; border: 0; border-radius: 10px; background: rgba(255, 255, 255, .1); color: #f1f1f1;
      font: 600 15px/1.1 "YouTube Noto", Roboto, Arial, sans-serif; font-variant-numeric: tabular-nums; cursor: pointer;
      transition: background-color .12s ease; }
    .ytcs-chip small { font-size: 11px; font-weight: 500; opacity: .7; }
    .ytcs-chip.wide { grid-column: span 3; height: 36px; font-size: 13.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .ytcs-chip.wide + .ytcs-chip.wide { grid-column: span 2; }
    .ytcs-chip.wide.full { grid-column: 1 / -1; } /* таймер выключен — «Выключить» не нужен */
    .ytcs-chip[hidden] { display: none; }
    .ytcs-chip:hover, .ytcs-chip:focus-visible { background: rgba(255, 255, 255, .2); outline: none; }
    .ytcs-chip:active { background: rgba(255, 255, 255, .28); }
    .ytcs-chip[aria-pressed="true"] { background: #ff3b5c; color: #fff; }
    .ytcs-chip[aria-pressed="true"]:hover, .ytcs-chip[aria-pressed="true"]:focus-visible { background: #e8002d; }
    .ytcs-chip[aria-pressed="true"] small { opacity: .9; }
    /* отметка на кнопке расширения в плеере, пока таймер сна идёт */
    .ytcs-btn { position: relative; }
    .ytcs-btn.ytcs-sleep-on::after { content: ""; position: absolute; top: 22%; right: 20%; width: 7px; height: 7px; border-radius: 50%;
      background: #ff3b5c; box-shadow: 0 0 0 2px rgba(0, 0, 0, .55); pointer-events: none; }
    @media (prefers-reduced-motion: reduce) { .ytcs-menu, .ytcs-switch, .ytcs-switch::after, .ytcs-toast { transition: none; } .ytcs-toast .ytcs-spin { animation-duration: 2.4s; } }`;

  const SVG = (paths) =>
    `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
  const UI_ICONS = {
    // знак расширения: облачко-комментарий с «play» — сплошная заливка, как у
    // остальных кнопок плеера YouTube
    brand: `<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" fill-rule="evenodd" d="M7 4.5h10a4 4 0 0 1 4 4V13a4 4 0 0 1-4 4h-5.6l-4.3 3.2a.6.6 0 0 1-.96-.48V17H7a4 4 0 0 1-4-4V8.5a4 4 0 0 1 4-4Zm3.4 3.9v5.2c0 .4.43.64.77.43l4.15-2.6a.5.5 0 0 0 0-.86l-4.15-2.6a.5.5 0 0 0-.77.43Z"/></svg>`,
    panel: SVG('<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M14.5 4v16"/><path d="M17.2 8.5h1.2M17.2 12h1.2" stroke-width="1.5"/>'),
    eye: SVG('<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>'),
    pause: SVG('<rect x="5" y="4" width="4.5" height="16" rx="1.2"/><rect x="14.5" y="4" width="4.5" height="16" rx="1.2"/>'),
    bar: SVG('<path d="M3 12h18"/><path d="M3 7h2M3 17h2M19 7h2M19 17h2" opacity=".5"/><path d="M4 4l16 16"/>'),
    // кнопка в панели плеера: полоса с бегунком — видна; перечёркнута — скрыта
    progressOn: `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2.5" y="10.75" width="19" height="2.5" rx="1.25" fill="currentColor" opacity=".45"/><rect x="2.5" y="10.75" width="10" height="2.5" rx="1.25" fill="#ff3b5c"/><circle cx="12.5" cy="12" r="3.25" fill="#ff3b5c"/></svg>`,
    progressOff: `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2.5" y="10.75" width="19" height="2.5" rx="1.25" fill="currentColor" opacity=".45"/><path d="M5 5l14 14" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>`,
    // закладка с плюсом — «Сохранить в плейлисты»
    save: SVG('<path d="M6 4h12v16l-6-4-6 4z"/><path d="M12 8v5"/><path d="M9.5 10.5h5"/>'),
    // закладка с галочкой — «Сохранить в «…»» (последний плейлист) одним нажатием
    quicksave: SVG('<path d="M6 4h12v16l-6-4-6 4z"/><path d="M9 9.8l2.2 2.2 3.8-4"/>'),
    // список с часами — «Отложить в очередь» (посмотреть потом)
    // рисунок по центру квадрата 24×24 (иначе значок «садится» ниже подписи)
    defer: SVG('<path d="M4 4.75h10"/><path d="M4 9.75h10"/><path d="M4 14.75h6"/><circle cx="17.5" cy="15.25" r="4"/><path d="M17.5 13.4v2l1.2.8" stroke-width="1.4"/>'),
    // стопка плейлистов — «Моя библиотека»
    library: SVG('<rect x="3" y="8" width="14" height="12" rx="2"/><path d="M7 4.5h11a2.5 2.5 0 0 1 2.5 2.5v9"/><path d="M8.4 11.1v5.8l4.8-2.9z" fill="currentColor" stroke="none"/>'),
    // «перескок» через вставку — «Пропускать рекламные вставки»
    // (рисунок поднят на 2,5 — раньше «чернила» стояли ниже середины, и значок уходил вниз от подписи)
    skip: SVG('<path d="M3 16.5h3M18 16.5h3"/><path d="M8.5 16.5h7" stroke-dasharray="1 2.5" opacity=".6"/><path d="M4.5 13c1.8-6.5 13.2-6.5 15 0"/><path d="M19.5 9v4h-4"/>'),
    // ножницы — «Вырезать клип»
    clip: SVG('<circle cx="6" cy="7" r="2.6"/><circle cx="6" cy="17" r="2.6"/><path d="M8.2 8.4L20 17"/><path d="M8.2 15.6L20 7"/>'),
    // стрелка вниз на черту — «Скачать видео» (download.js)
    download: SVG('<path d="M12 4v11"/><path d="M7 10l5 5 5-5"/><path d="M5 20h14"/>'),
    // бумажный самолётик Telegram — «В архив Telegram» (бот @SaveandSort_bot)
    archive: SVG('<path d="M20.4 4.3L3.7 10.8c-.9.35-.85 1.6.06 1.88l4.04 1.25 1.6 5.03c.25.8 1.25 1 1.83.4l2.2-2.25 4.3 3.17c.7.5 1.7.12 1.88-.72l2.73-12.6c.2-.92-.7-1.67-1.58-1.33z"/><path d="M7.8 13.93l9.7-6.43-6.6 7.4-.5 4.4" stroke-width="1.4"/>'),
    // итог «В архив»: галочка / предупреждение; ожидание — кольцо
    done: SVG('<circle cx="12" cy="12" r="9"/><path d="M8 12.3l2.7 2.7L16.2 9.5"/>'),
    alert: SVG('<path d="M12 3.5l9.5 16.5h-19z"/><path d="M12 10v4.5"/><path d="M12 17.5v.01"/>'),
    spin: '<svg class="ytcs-spin" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="8.5" opacity=".25"/><path d="M12 3.5a8.5 8.5 0 0 1 8.5 8.5"/></svg>',
    // ›  и  ‹ — разделы меню и «Назад»
    chevr: SVG('<path d="M10 7l5 5-5 5"/>'),
    chevl: SVG('<path d="M14 7l-5 5 5 5"/>'),
    // ползунки — «Кнопки быстрого доступа»; галочка — отмечено
    tune: SVG('<path d="M4 8h9M18.5 8H20M4 16h1.5M11 16h9"/><circle cx="15.75" cy="8" r="2.4"/><circle cx="8.25" cy="16" r="2.4"/>'),
    tick: SVG('<path d="M6.5 12.4l3.7 3.7 7.3-8"/>'),
    // − / + у строки «Скорость» в меню
    minus: SVG('<path d="M6 12h12"/>'),
    plus: SVG('<path d="M6 12h12"/><path d="M12 6v12"/>'),
    // спидометр — «Скорость по каналам» (speed.js)
    speed: SVG('<path d="M4.2 19a9 9 0 1 1 15.6 0"/><path d="M12 15l4.2-4.6"/><circle cx="12" cy="15" r="1.4"/><path d="M12 6.7v1.6M6.3 9.5l1.2 1M17.7 9.5l-1.2 1" opacity=".6"/>'),
    // стрелка назад — «Скорость для канала: … · Сбросить»
    speedreset: SVG('<path d="M4.5 12a7.5 7.5 0 1 0 2.2-5.3"/><path d="M4.5 4.5v4h4"/>'),
    // видоискатель с точкой — «Без отвлечений» (тот же знак на карточках focus.js)
    // луна со звёздочкой — «Таймер сна» (sleep.js); стрелка — раскрыть варианты
    moon: SVG('<path d="M19.5 14.2A7.8 7.8 0 1 1 9.8 4.5a6.2 6.2 0 0 0 9.7 9.7z"/><path d="M17.5 3.8v2.6M16.2 5.1h2.6" opacity=".7"/>'),
    chev: SVG('<path d="M7 10l5 5 5-5"/>'),
    // волна звука и «вперёд» — «Пропускать тишину» (паузы быстрее, silence.js)
    silence: SVG('<path d="M3 10.5v3M6.5 7v10M10 9.5v5"/><path d="M13.2 7.5l4.3 4.5-4.3 4.5M17.4 7.5l4.3 4.5-4.3 4.5"/>'),
    // динамик с волнами — «Громкость» и «Громкость по каналам» (volume.js)
    volume: SVG('<path d="M4 9.5h3.2L12 5.5v13l-4.8-4H4z"/><path d="M15.5 9.2a4 4 0 0 1 0 5.6"/><path d="M18.2 6.6a7.6 7.6 0 0 1 0 10.8"/>'),
    // два треугольника «вперёд» до черты — «Пропускать вступления по каналам» (intro.js)
    intro: SVG('<path d="M4.5 6.5v11l6.5-5.5z"/><path d="M11.5 6.5v11l6.5-5.5z"/><path d="M20 6v12"/>'),
    // флажок на полосе — «Вступление до сюда»
    intromark: SVG('<path d="M3.5 19.5h17"/><path d="M8 19.5V5"/><path d="M8 5.5h9.5l-2.2 3.5 2.2 3.5H8"/>'),
    // столбики между двумя линиями — «Выравнивать громкость»
    leveler: SVG('<path d="M3.5 5h17M3.5 19h17" opacity=".55"/><path d="M6.5 10v4M10.2 8.5v7M13.8 8.5v7M17.5 10v4"/>'),
    // две строки в рамке — «Двойные субтитры» (оригинал и перевод, dualsubs.js)
    subs: SVG('<rect x="3" y="5" width="18" height="14" rx="3"/><path d="M7 10.5h10M7 14.5h6.5"/>'),
    // листок с загнутым углом и строками — «Заметка» к моменту видео (notes.js)
    note: SVG('<path d="M5 4h14v10.5L13.5 20H5z"/><path d="M13.5 20v-5.5H19"/><path d="M8.5 8.4h7M8.5 11.8h4" stroke-width="1.5"/>'),
    // табличка меню и указатель — «Меню по правому клику» (ctxmenu.js); на .6 ниже — рисунок выше середины (замер tools/align)
    ctxmenu: SVG('<g transform="translate(0 .6)"><rect x="3.5" y="3.5" width="12.5" height="15" rx="2.5"/><path d="M7 8h5.5M7 11.5h5.5"/><path d="M14.5 13.5l6 2.1-2.6 1.1-1.1 2.6z"/></g>'),
    // фотоаппарат — «Снимок кадра» (frame-shot.js); на полединицы ниже: иначе он выше середины
    // строки (4…19 при середине 12) — на 150 % на пиксель экрана (замер tools/align, yt-embed-menu)
    camera: SVG('<path d="M4 9A2.5 2.5 0 0 1 6.5 6.5h1.8l1.5-2h4.4l1.5 2h1.8A2.5 2.5 0 0 1 20 9v8A2.5 2.5 0 0 1 17.5 19.5h-11A2.5 2.5 0 0 1 4 17z"/><circle cx="12" cy="13" r="3.5"/>'),
    // лупа со звуком внутри — «Поиск по речи» (speech.js)
    speech: SVG('<circle cx="10.75" cy="10.75" r="7.25"/><path d="M16.1 16.1L20.5 20.5"/><path d="M7.75 9.75v2M10.75 8v5.5M13.75 9.75v2" stroke-width="1.5"/>'),
    // буквы двух языков — «Перевод слова» (lookup.js)
    word: SVG('<path d="M3.5 6h10M8.5 3.8V6M11.2 6c-.8 3.6-3.4 6.4-7 7.9M6 9c1 2.1 2.9 3.8 5.3 4.7"/><path d="M11.5 20l4.25-10L20 20M13 16.7h5.5"/>'),
    // наушники — «Только звук» (видео скрыто, audioonly.js)
    headphones: SVG('<path d="M4 15v-3a8 8 0 0 1 16 0v3"/><rect x="3.5" y="13" width="4.5" height="7" rx="2"/><rect x="16" y="13" width="4.5" height="7" rx="2"/>'),
    // две стрелки по кругу — «Повтор отрезка» A–B (abloop.js)
    loop: SVG('<path d="M17 4.5l2.5 2.5L17 9.5"/><path d="M19.5 7H8.5A4.5 4.5 0 0 0 4 11.5V12"/><path d="M7 19.5L4.5 17 7 14.5"/><path d="M4.5 17h11a4.5 4.5 0 0 0 4.5-4.5V12"/>'),
    focus: SVG('<path d="M4 8.5V6.5A2.5 2.5 0 0 1 6.5 4h2M15.5 4h2A2.5 2.5 0 0 1 20 6.5v2M20 15.5v2a2.5 2.5 0 0 1-2.5 2.5h-2M8.5 20h-2A2.5 2.5 0 0 1 4 17.5v-2"/><circle cx="12" cy="12" r="3.2"/>'),
  };

  // действия, которые можно вынести наверх меню и на полосу: значок, подпись под ним, полное имя
  const QUICK = {
    panel: { icon: "panel", name: "Сводка", title: "Открыть сводку и комментарии" },
    library: { icon: "library", name: "Библиотека", title: "Моя библиотека: плейлисты, очередь, подписки" },
    defer: { icon: "defer", name: "В очередь", title: "Отложить в очередь с этого места и закрыть вкладку" },
    playlists: { icon: "save", name: "В плейлист", title: "Сохранить видео в плейлисты" },
    clip: { icon: "clip", name: "Вырезать клип", short: "Клип" },
    download: { icon: "download", name: "Скачать видео", short: "Скачать", title: "Скачать видео целиком: MP4 или только звук" },
    frameshot: { icon: "camera", name: "Снимок кадра", short: "Снимок", title: "Кадр в буфер обмена как PNG — Shift+S" },
    preview: { icon: "eye", name: "Превью видео", short: "Превью" },
    speech: { icon: "speech", name: "Поиск по речи", short: "Поиск", title: "Где в видео говорят слово — Ctrl+Shift+F" },
    word: { icon: "word", name: "Перевод слова", short: "Перевод", title: "Перевести слово из последних фраз — клавиша Q" },
    note: { icon: "note", name: "Заметка", title: "Заметка к этому моменту — клавиша N" },
    audioonly: { icon: "headphones", name: "Только звук", short: "Звук", title: "Только звук: видео скрыто, видна обложка — Shift+V" },
    archive: { icon: "archive", name: "В архив Telegram", short: "В архив" },
    progress: { icon: "bar", name: "Полоса прогресса", short: "Прогресс" },
  };

  let uiMenu = null;

  function ensureUiStyle() {
    if (document.getElementById("ytcs-ui")) return;
    const st = document.createElement("style");
    st.id = "ytcs-ui";
    st.textContent = UI_CSS;
    (document.head || document.documentElement).appendChild(st);
  }

  function buildMenu(player) {
    const m = document.createElement("div");
    m.className = "ytcs-menu";
    m.setAttribute("role", "menu");
    m.innerHTML = `
      <!-- первый экран — частые действия; разделы открываются своим экраном с «‹ Назад» -->
      <div class="ytcs-pane" data-pane="main">
        <div class="ytcs-group ytcs-quick">
        </div>
        <div class="ytcs-group">
        <div class="ytcs-rates">
        <div class="ytcs-item ytcs-rate" role="group" aria-label="Скорость воспроизведения">${UI_ICONS.speed}<span class="ytcs-label">Скорость</span><button type="button" class="ytcs-step" data-rate="-1" title="Медленнее — Shift+&lt;" aria-label="Медленнее">${UI_ICONS.minus}</button><span class="ytcs-rv">1×</span><button type="button" class="ytcs-step" data-rate="1" title="Быстрее — Shift+&gt;, до 4×" aria-label="Быстрее">${UI_ICONS.plus}</button></div>
        <div class="ytcs-item ytcs-rate ytcs-vol" role="group" aria-label="Громкость">${UI_ICONS.volume}<span class="ytcs-label">Громкость</span><button type="button" class="ytcs-step" data-vol="-1" title="Тише" aria-label="Тише">${UI_ICONS.minus}</button><span class="ytcs-rv">100&nbsp;%</span><button type="button" class="ytcs-step" data-vol="1" title="Громче — до 300 %" aria-label="Громче">${UI_ICONS.plus}</button></div>
        </div>
        <button class="ytcs-item" role="menuitem" data-act="speech" title="Где в видео говорят слово — Ctrl+Shift+F">${UI_ICONS.speech}<span class="ytcs-label">Поиск по речи</span></button>
        </div>
        <div class="ytcs-group">
        <button class="ytcs-item ytcs-nav" type="button" data-pane-open="save" aria-haspopup="true">${UI_ICONS.save}<span class="ytcs-label">Сохранить</span><span class="ytcs-aside"></span>${UI_ICONS.chevr}</button>
        <button class="ytcs-item ytcs-nav" type="button" data-pane-open="video" aria-haspopup="true">${UI_ICONS.clip}<span class="ytcs-label">Видео и превью</span><span class="ytcs-aside"></span>${UI_ICONS.chevr}</button>
        <button class="ytcs-item ytcs-nav" type="button" data-pane-open="tools" aria-haspopup="true">${UI_ICONS.moon}<span class="ytcs-label ytcs-ellipsis">Таймер, повтор, звук</span><span class="ytcs-aside"></span>${UI_ICONS.chevr}</button>
        <button class="ytcs-item ytcs-nav" type="button" data-pane-open="player" aria-haspopup="true">${UI_ICONS.speed}<span class="ytcs-label">Плеер</span><span class="ytcs-aside"></span>${UI_ICONS.chevr}</button>
        </div>
      </div>
      <div class="ytcs-pane" data-pane="save" hidden>
        <button class="ytcs-back" type="button" data-back aria-label="Назад">${UI_ICONS.chevl}<span>Сохранить</span></button>
        <div class="ytcs-group">
        <button class="ytcs-item" role="menuitem" data-act="playlists">${UI_ICONS.save}<span class="ytcs-label">Сохранить в плейлисты</span></button>
        <button class="ytcs-item" role="menuitem" data-act="quicksave" hidden>${UI_ICONS.quicksave}<span class="ytcs-label ytcs-ellipsis">Сохранить в последний плейлист</span></button>
        <button class="ytcs-item" role="menuitem" data-act="archive" hidden>${UI_ICONS.archive}<span class="ytcs-label">В архив Telegram</span></button>
        </div>
      </div>
      <div class="ytcs-pane" data-pane="video" hidden>
        <button class="ytcs-back" type="button" data-back aria-label="Назад">${UI_ICONS.chevl}<span>Видео и превью</span></button>
        <div class="ytcs-group">
        <button class="ytcs-item" role="menuitem" data-act="clip">${UI_ICONS.clip}<span class="ytcs-label">Вырезать клип</span></button>
        <button class="ytcs-item" role="menuitem" data-act="download" title="Видео целиком: MP4 или только звук">${UI_ICONS.download}<span class="ytcs-label">Скачать видео</span></button>
        <button class="ytcs-item" role="menuitem" data-act="frameshot" title="Кадр в буфер обмена как PNG — Shift+S">${UI_ICONS.camera}<span class="ytcs-label">Снимок кадра</span></button>
        <button class="ytcs-item" role="menuitem" data-act="word" title="Перевести слово из последних фраз — клавиша Q">${UI_ICONS.word}<span class="ytcs-label">Перевод слова</span></button>
        <button class="ytcs-item" role="menuitem" data-act="note" title="Заметка к этому моменту — клавиша N">${UI_ICONS.note}<span class="ytcs-label">Заметка</span></button>
        <button class="ytcs-item" role="menuitem" data-act="preview">${UI_ICONS.eye}<span class="ytcs-label">Превью видео</span></button>
        </div>
      </div>
      <div class="ytcs-pane" data-pane="tools" hidden>
        <button class="ytcs-back" type="button" data-back aria-label="Назад">${UI_ICONS.chevl}<span>Таймер, повтор, звук</span></button>
        <div class="ytcs-group">
        <button class="ytcs-item" role="menuitem" data-act="sleep" aria-expanded="false" hidden>${UI_ICONS.moon}<span class="ytcs-label ytcs-ellipsis">Таймер сна</span><span class="ytcs-aside"></span>${UI_ICONS.chev.replace("<svg ", '<svg class="ytcs-chev" ')}</button>
        <div class="ytcs-sleep-opts" role="group" aria-label="Остановить видео через" hidden>
          ${[15, 30, 45, 60, 90].map((m) => `<button type="button" class="ytcs-chip" data-sleep="${m}" aria-pressed="false" aria-label="Через ${m} минут">${m}<small>мин</small></button>`).join("")}
        <button type="button" class="ytcs-chip wide" data-sleep="end" aria-pressed="false">В конце видео</button>
        <button type="button" class="ytcs-chip wide" data-sleep="off">Выключить</button>
        </div>
        <button class="ytcs-item" role="menuitem" data-act="ab" aria-expanded="false" title="Повтор отрезка — клавиши A (начало) и B (конец), снять — Esc" hidden>${UI_ICONS.loop}<span class="ytcs-label ytcs-ellipsis">Повтор отрезка</span><span class="ytcs-aside"></span>${UI_ICONS.chev.replace("<svg ", '<svg class="ytcs-chev" ')}</button>
        <div class="ytcs-ab-opts" role="group" aria-label="Повтор отрезка" hidden>
          <button type="button" class="ytcs-chip" data-ab="a" aria-pressed="false" title="Начало отрезка — это место (клавиша A)">A<small>начало</small></button>
          <button type="button" class="ytcs-chip" data-ab="b" aria-pressed="false" title="Конец отрезка — это место (клавиша B)">B<small>конец</small></button>
          <button type="button" class="ytcs-chip" data-ab="off" title="Снять повтор — Esc" hidden>Снять</button>
        </div>
        <button class="ytcs-item" role="menuitemcheckbox" data-act="audioonly" aria-checked="false" title="Видео скрыто, играет звук и видна обложка — Shift+V" hidden>${UI_ICONS.headphones}<span class="ytcs-label">Только звук</span><span class="ytcs-switch"></span></button>
        </div>
      </div>
      <div class="ytcs-pane" data-pane="player" hidden>
        <button class="ytcs-back" type="button" data-back aria-label="Назад">${UI_ICONS.chevl}<span>Плеер</span></button>
        <div class="ytcs-group">
        <button class="ytcs-item ytcs-nav" type="button" data-pane-open="tune" aria-haspopup="true">${UI_ICONS.tune}<span class="ytcs-label">Кнопки быстрого доступа</span>${UI_ICONS.chevr}</button>
        <button class="ytcs-item" role="menuitemcheckbox" data-toggle="noAutoplay">${UI_ICONS.pause}<span class="ytcs-label">Не запускать видео само</span><span class="ytcs-switch"></span></button>
        <button class="ytcs-item" role="menuitemcheckbox" data-toggle="hideProgress">${UI_ICONS.bar}<span class="ytcs-label">Скрыть полосу прогресса</span><span class="ytcs-switch"></span></button>
        <button class="ytcs-item" role="menuitemcheckbox" data-toggle="sponsorSkip">${UI_ICONS.skip}<span class="ytcs-label">Пропускать рекламу</span><span class="ytcs-switch"></span></button>
        <button class="ytcs-item" role="menuitemcheckbox" data-toggle="silenceSkip" title="Паузы между фразами проходят быстрее, речь — с вашей скоростью">${UI_ICONS.silence}<span class="ytcs-label">Пропускать тишину<span class="ytcs-sub" hidden></span></span><span class="ytcs-switch"></span></button>
        <button class="ytcs-item" role="menuitemcheckbox" data-toggle="dualSubs" title="Под строкой оригинала — перевод от YouTube (Shift+C)">${UI_ICONS.subs}<span class="ytcs-label">Двойные субтитры</span><span class="ytcs-switch"></span></button>
        <button class="ytcs-item" role="menuitemcheckbox" data-toggle="focusMode">${UI_ICONS.focus}<span class="ytcs-label">Без отвлечений</span><span class="ytcs-switch"></span></button>
        <button class="ytcs-item" role="menuitemcheckbox" data-toggle="ctxMenu" title="Правый щелчок по видео, ссылке на видео и плееру — меню расширения; Shift + правый щелчок — меню браузера">${UI_ICONS.ctxmenu}<span class="ytcs-label">Меню по правому клику</span><span class="ytcs-switch"></span></button>
        </div>
        <div class="ytcs-group">
        <button class="ytcs-item" role="menuitemcheckbox" data-toggle="channelSpeed">${UI_ICONS.speed}<span class="ytcs-label">Скорость по каналам</span><span class="ytcs-switch"></span></button>
        <button class="ytcs-item" role="menuitem" data-act="speedreset" hidden>${UI_ICONS.speedreset}<span class="ytcs-label ytcs-ellipsis">Сбросить скорость канала</span><span class="ytcs-aside">1×</span></button>
        </div>
        <div class="ytcs-group">
        <button class="ytcs-item" role="menuitemcheckbox" data-toggle="channelVolume">${UI_ICONS.volume}<span class="ytcs-label">Громкость по каналам</span><span class="ytcs-switch"></span></button>
        <button class="ytcs-item" role="menuitemcheckbox" data-toggle="volumeLeveler" title="Тихие места громче, громкие тише — удобно для подкастов и фильмов">${UI_ICONS.leveler}<span class="ytcs-label">Выравнивать громкость</span><span class="ytcs-switch"></span></button>
        <button class="ytcs-item" role="menuitem" data-act="volreset" hidden>${UI_ICONS.speedreset}<span class="ytcs-label ytcs-ellipsis">Сбросить громкость</span><span class="ytcs-aside">100&nbsp;%</span></button>
        </div>
        <div class="ytcs-group">
        <button class="ytcs-item" role="menuitemcheckbox" data-toggle="introSkip" title="Отметьте, где кончается вступление, — в следующих видео канала оно пропустится само">${UI_ICONS.intro}<span class="ytcs-label">Пропускать вступления по каналам</span><span class="ytcs-switch"></span></button>
        <button class="ytcs-item" role="menuitem" data-act="intromark" title="Вступление канала кончается здесь — Shift+I" hidden>${UI_ICONS.intromark}<span class="ytcs-label ytcs-ellipsis">Вступление до сюда</span><span class="ytcs-aside">0:00</span></button>
        <button class="ytcs-item" role="menuitem" data-act="introreset" hidden>${UI_ICONS.speedreset}<span class="ytcs-label">Сбросить вступление канала</span></button>
        <button class="ytcs-item" role="menuitemcheckbox" data-toggle="audioOnlyChannels" title="Включили «Только звук» на видео канала — его следующие видео сразу без картинки">${UI_ICONS.headphones}<span class="ytcs-label">Только звук по каналам</span><span class="ytcs-switch"></span></button>
        </div>
      </div>
      <div class="ytcs-pane" data-pane="tune" hidden>
        <button class="ytcs-back" type="button" data-back="player" aria-label="Назад">${UI_ICONS.chevl}<span>Быстрый доступ</span><i>Меню</i><i>Полоса</i></button>
        <div class="ytcs-group">
        ${Object.entries(QUICK).map(([id, q]) => `<div class="ytcs-item ytcs-tune" role="group" aria-label="${q.name}" data-tune="${id}">${UI_ICONS[q.icon]}<span class="ytcs-label">${q.name}</span>${["menu", "bar"].map((w) => `<button type="button" class="ytcs-tk" data-where="${w}" aria-pressed="false" aria-label="${q.name}: ${w === "menu" ? "в меню" : "на полосе под видео"}">${UI_ICONS.tick}</button>`).join("")}</div>`).join("")}
        </div>
        <div class="ytcs-group">
        <button class="ytcs-item" type="button" data-tune-reset hidden>${UI_ICONS.speedreset}<span class="ytcs-label">Вернуть как было</span></button>
        </div>
      </div>
      <div class="ytcs-note" aria-live="polite"></div>`;
    // клики внутри меню не должны ставить видео на паузу/воспроизведение
    for (const t of ["click", "mousedown", "pointerdown", "dblclick"]) m.addEventListener(t, (e) => e.stopPropagation());
    m.addEventListener("click", onMenuClick);
    player.appendChild(m);
    if (OUR_EMBED) trimEmbedMenu(m);
    return m;
  }

  // ---- «Быстрый доступ»: крупные кнопки сверху меню и кнопки на полосе плеера ----
  // Состав выбирают в «Плеер ›» → «Кнопки быстрого доступа»; порядок — в каком отмечали.
  // Хранение: settings.quickMenu / quickBar — массивы id (нет — QUICK_DEF).
  const QUICK_DEF = { menu: ["panel", "library", "defer", "playlists"], bar: ["clip", "progress"] };
  const QUICK_MAX = { menu: 8, bar: 6 };
  const quickPref = { menu: "quickMenu", bar: "quickBar" };
  function quickList(where) {
    const v = playerPrefs[quickPref[where]];
    return Array.isArray(v) ? [...new Set(v)].filter((id) => Object.hasOwn(QUICK, id)).slice(0, QUICK_MAX[where]) : QUICK_DEF[where];
  }
  // чего сейчас нет: выключенные заметки, «Только звук» без видео, архив без бота
  let archiveReady = false;
  let archiveAsked = false;
  function quickOff(id) {
    if (id === "note") return globalThis.__ytcsNotes?.on() === false;
    if (id === "audioonly") return !globalThis.__ytcsAudioOnly?.state?.()?.available;
    if (id === "archive") return !archiveReady;
    return false;
  }
  const quickOn = (id) => (id === "progress" ? playerPrefs.hideProgress : id === "audioonly" ? Boolean(globalThis.__ytcsAudioOnly?.state?.()?.on) : null);
  const quickTitle = (id) => (id === "progress" ? (playerPrefs.hideProgress ? "Показать полосу прогресса (Alt+Shift+H)" : "Скрыть полосу прогресса (Alt+Shift+H)") : QUICK[id].title || QUICK[id].name);

  function syncQuick() {
    const row = uiMenu?.querySelector(".ytcs-quick");
    if (!row) return;
    // во встроенном плеере библиотеки — только то, что там работает
    const ids = OUR_EMBED ? ["note", "frameshot"] : quickList("menu");
    if (row.dataset.ids !== ids.join()) {
      row.dataset.ids = ids.join();
      row.innerHTML = ids.map((id) => `<button class="ytcs-tile ytcs-item" type="button" role="menuitem" data-quick="${id}">${UI_ICONS[QUICK[id].icon]}<span class="ytcs-label">${QUICK[id].short || QUICK[id].name}</span></button>`).join("");
    }
    let n = 0;
    for (const b of row.children) {
      const id = b.dataset.quick;
      b.hidden = quickOff(id);
      if (!b.hidden) n++;
      b.title = quickTitle(id);
      const on = quickOn(id);
      if (on !== null) b.setAttribute("aria-pressed", String(Boolean(on)));
    }
    row.style.setProperty("--n", n > 4 ? Math.ceil(n / 2) : n || 1); // больше четырёх — в два ряда
    for (const r of uiMenu.querySelectorAll("[data-tune]")) {
      r.hidden = quickOff(r.dataset.tune);
      for (const b of r.querySelectorAll("[data-where]")) b.setAttribute("aria-pressed", String(quickList(b.dataset.where).includes(r.dataset.tune)));
    }
    const back = uiMenu.querySelector("[data-tune-reset]");
    if (back) back.hidden = ["menu", "bar"].every((w) => quickList(w).join() === QUICK_DEF[w].join());
  }

  // отметки жмут одну за другой: пишем по очереди и всегда то, что сейчас на экране
  let quickQueue = Promise.resolve();
  function saveQuick(patch) {
    Object.assign(playerPrefs, patch);
    syncQuick();
    ensureBar();
    quickSaving++;
    quickQueue = quickQueue
      .then(async () => {
        const s = (await chrome.storage.local.get("settings")).settings || {};
        for (const k of ["quickMenu", "quickBar"]) playerPrefs[k] ? (s[k] = playerPrefs[k]) : delete s[k];
        await chrome.storage.local.set({ settings: s });
      })
      .catch(() => setNote("Не сохранилось — обновите страницу (F5)."))
      .finally(() => setTimeout(() => quickSaving--, 200)); // событие о записи приходит чуть позже
  }
  function toggleQuick(id, where) {
    const list = quickList(where);
    const has = list.includes(id);
    if (!has && list.length >= QUICK_MAX[where]) return setNote(`${where === "menu" ? "В меню" : "На полосе"} помещается ${QUICK_MAX[where]} — сначала уберите лишнюю.`);
    setNote("");
    saveQuick({ [quickPref[where]]: has ? list.filter((x) => x !== id) : [...list, id] });
  }

  // Встроенный плеер «Моей библиотеки»: в меню только то, что там работает, —
  // скорость, громкость, заметка, снимок кадра, таймер сна и «Плеер ›».
  //  - «Открыть сводку» — у библиотеки своя кнопка «Комментарии и сводка» под плеером;
  //  - «Моя библиотека» — мы уже в ней; «Отложить» закрыло бы саму библиотеку;
  //  - «Сохранить ›» и клип и превью из «Видео и превью ›» — окна
  //    плейлистов, клипа и превью грузятся только в верхней рамке YouTube (lazy.js), в архив —
  //    кнопкой на обложке библиотеки. «Заметка» и «Снимок кадра» — крупными
  //    кнопками сверху (syncQuick), а «Видео и превью» и настройка кнопок — долой;
  //  - «Не запускать само» — видео в библиотеке запускаете вы сами, щелчком (early.js
  //    во встроенном плеере автозапуск не трогает); «Пропускать тишину» и «Двойные
  //    субтитры» во встроенном плеере выключены (silence.js, dualsubs.js — только YouTube).
  function trimEmbedMenu(m) {
    const drop = [
      ...["noAutoplay", "silenceSkip", "dualSubs"].map((t) => `[data-toggle="${t}"]`),
      ...["save", "video", "tune"].flatMap((p) => [`[data-pane="${p}"]`, `[data-pane-open="${p}"]`]),
    ];
    for (const el of m.querySelectorAll(drop.join(", "))) el.remove();
    // группа, в которой ничего не осталось, — долой (иначе лишняя линия под шапкой)
    for (const g of m.querySelectorAll(".ytcs-group")) if (!g.matches(".ytcs-quick") && !g.querySelector(".ytcs-item")) g.remove();
  }

  function syncMenuToggles() {
    if (!uiMenu) return;
    uiMenu.querySelectorAll("[data-toggle]").forEach((b) => {
      b.setAttribute("aria-checked", String(Boolean(playerPrefs[b.dataset.toggle])));
    });
    syncSpeedItem();
    syncVolumeItem();
    syncIntroItems();
    syncSleepItem();
    syncAbItem();
    syncSilenceItem();
    syncAudioOnlyItem();
    syncToolsAside();
    syncQuick();
    ensureBar();
  }

  // «Только звук» (audioonly.js): переключатель — режим этой вкладки, не настройка
  function syncAudioOnlyItem() {
    const item = uiMenu?.querySelector('[data-act="audioonly"]');
    const api = globalThis.__ytcsAudioOnly;
    if (!item) return;
    const st = api?.state?.();
    item.hidden = !st?.available;
    if (!st) return;
    item.setAttribute("aria-checked", String(Boolean(st.on)));
    item.title = st.forChannel && st.channel ? `Только звук для канала «${st.channel}» — Shift+V` : "Видео скрыто, играет звук и видна обложка — Shift+V";
  }

  // ---- «Таймер сна» (sleep.js): «осталось 23 мин» в пункте, выбранный вариант подсвечен ----
  let sleepTick = 0;
  function syncSleepItem() {
    const item = uiMenu?.querySelector('[data-act="sleep"]');
    const api = globalThis.__ytcsSleep;
    if (!item) return;
    item.hidden = !api;
    if (!api) return;
    const s = api.state();
    item.querySelector(".ytcs-aside").textContent = s.label;
    item.title = s.mode === "off" ? "Остановить видео через выбранное время" : `Таймер сна: ${s.label}`;
    const opts = uiMenu.querySelector(".ytcs-sleep-opts");
    for (const c of opts.querySelectorAll("[data-sleep]")) {
      const v = c.dataset.sleep;
      if (v === "off") {
        c.hidden = s.mode === "off";
        continue;
      }
      if (v === "end") c.classList.toggle("full", s.mode === "off");
      c.setAttribute("aria-pressed", String(v === "end" ? s.mode === "end" : s.mode === "min" && String(s.preset) === v));
    }
  }
  function expandSleep(open) {
    const item = uiMenu?.querySelector('[data-act="sleep"]');
    const opts = uiMenu?.querySelector(".ytcs-sleep-opts");
    if (!item || !opts) return;
    item.setAttribute("aria-expanded", String(open));
    opts.hidden = !open;
    // высоту строк не пересчитываем (меню не «прыгает»): не помещается — прокручиваем к вариантам
    // (только само меню — scrollIntoView прокрутил бы и страницу)
    // прокрутка — на чётное число пикселей: строки меню остаются на целых пикселях экрана и на 150 %
    if (open) uiMenu.scrollTop = Math.ceil(Math.max(uiMenu.scrollTop, opts.offsetTop + opts.offsetHeight + 8 - uiMenu.clientHeight) / 2) * 2;
  }

  // ---- «Повтор отрезка» (abloop.js): «1:23–1:41» в пункте, отмеченные A и B подсвечены ----
  function syncAbItem() {
    const item = uiMenu?.querySelector('[data-act="ab"]');
    const api = globalThis.__ytcsAb;
    if (!item) return;
    item.hidden = !api?.on();
    // раздел называется по тому, что в нём есть
    const title = item.hidden ? "Таймер и звук" : "Таймер, повтор, звук";
    for (const el of uiMenu.querySelectorAll('[data-pane-open="tools"] .ytcs-label, [data-pane="tools"] [data-back] span')) if (el.textContent !== title) el.textContent = title;
    if (item.hidden) return;
    const s = api.state();
    item.querySelector(".ytcs-aside").textContent = s.aside;
    const fmt = globalThis.__ytcsAbCore?.fmtTime || String;
    for (const c of uiMenu.querySelectorAll(".ytcs-ab-opts [data-ab]")) {
      const k = c.dataset.ab;
      if (k === "off") {
        c.hidden = s.a == null && s.b == null;
        continue;
      }
      const t = s[k];
      c.setAttribute("aria-pressed", String(t != null));
      c.querySelector("small").textContent = t != null ? fmt(t) : k === "a" ? "начало" : "конец";
    }
  }
  function expandAb(open) {
    const item = uiMenu?.querySelector('[data-act="ab"]');
    const opts = uiMenu?.querySelector(".ytcs-ab-opts");
    if (!item || !opts) return;
    item.setAttribute("aria-expanded", String(open));
    opts.hidden = !open;
    // прокрутка — на чётное число пикселей: строки меню остаются на целых пикселях экрана и на 150 %
    if (open) uiMenu.scrollTop = Math.ceil(Math.max(uiMenu.scrollTop, opts.offsetTop + opts.offsetHeight + 8 - uiMenu.clientHeight) / 2) * 2;
  }

  // «Таймер, повтор, звук ›» на первом экране: что из этого сейчас включено — видно, не заходя
  function syncToolsAside() {
    const el = uiMenu?.querySelector('[data-pane-open="tools"] .ytcs-aside');
    if (!el) return;
    const on = (act) => uiMenu.querySelector(`[data-act="${act}"]:not([hidden]) .ytcs-aside`)?.textContent || "";
    const text = on("sleep") || on("ab") || (uiMenu.querySelector('[data-act="audioonly"][aria-checked="true"]:not([hidden])') ? "вкл" : "");
    if (el.textContent !== text) el.textContent = text;
  }

  // «Пропускать тишину» — вторая строка: сколько сэкономлено (silence.js)
  function syncSilenceItem() {
    const sub = uiMenu?.querySelector('[data-toggle="silenceSkip"] .ytcs-sub');
    if (!sub) return;
    const st = playerPrefs.silenceSkip ? globalThis.__ytcsSilence?.status?.() : null;
    const fmt = globalThis.__ytcsSilenceCore?.fmtSaved;
    let text = "";
    if (st && fmt) {
      if (st.state === "none") text = "Звук этого видео недоступен";
      else if (st.today >= 1) text = `Сэкономлено сегодня: ${fmt(st.today)}`;
      else if (st.total >= 1) text = `Сэкономлено всего: ${fmt(st.total)}`;
    }
    sub.textContent = text;
    sub.hidden = !text;
  }

  // Выключенное в настройках («Функции в плеере») в меню не показываем. «… по каналам» можно выключить
  // и здесь — строка пропадёт, когда меню откроют снова, а не под курсором
  function syncHidden() {
    if (!uiMenu) return;
    const hide = (sel, off) => {
      const el = uiMenu.querySelector(sel);
      if (el) el.hidden = off;
    };
    hide('[data-act="note"]', globalThis.__ytcsNotes?.on() === false);
    hide('[data-toggle="channelVolume"]', !playerPrefs.channelVolume);
    hide('[data-toggle="audioOnlyChannels"]', !playerPrefs.audioOnlyChannels);
    syncQuick();
  }

  function setMenuNote(text) {
    const n = uiMenu?.querySelector(".ytcs-note");
    if (n) n.textContent = text || "";
  }

  const setNote = setMenuNote;

  // Экраны меню: первый (частые действия) и разделы «Сохранить», «Видео и превью»,
  // «Таймер, повтор, звук», «Плеер»
  function showPane(name, focus = false) {
    if (!uiMenu) return;
    for (const p of uiMenu.querySelectorAll(".ytcs-pane")) p.hidden = p.dataset.pane !== name;
    uiMenu.scrollTop = 0;
    fitMenu();
    if (focus) {
      const pane = uiMenu.querySelector(`.ytcs-pane[data-pane="${name}"]`);
      const target = pane?.querySelector(`[data-pane-open="${focus}"]`) || pane?.querySelector("button.ytcs-item:not([hidden]), .ytcs-item:not([hidden]) button");
      target?.focus({ preventScroll: true });
    }
  }

  function closeYtSettings() {
    const menu = document.querySelector("#movie_player .ytp-settings-menu");
    if (!menu || menu.style.display === "none" || !menu.offsetParent) return;
    // штатным нажатием ⚙ — чтобы YouTube сам знал, что меню закрыто
    document.querySelector("#movie_player .ytp-settings-button")?.click();
  }

  function openMenu(open) {
    if (!uiMenu) return;
    syncMenuToggles();
    setNote("");
    // закрываем, а фокус был внутри меню — возвращаем его на нашу кнопку,
    // иначе следующий Enter сработал бы на невидимом пункте
    if (!open && uiMenu.contains(document.activeElement)) {
      ourButton()?.focus({ preventScroll: true });
    }
    // открываем — закрываем меню настроек самого YouTube (⚙), чтобы окна не наложились
    if (open) closeYtSettings();
    if (open) syncHidden();
    uiMenu.classList.toggle("open", open);
    // с первого экрана — при открытии; при закрытии экран не меняем, иначе во время
    // исчезновения меню мелькает первый экран
    if (open) showPane("main");
    expandSleep(false);
    expandAb(false);
    clearInterval(sleepTick);
    // «осталось …» таймера сна и место видео у «Вступление до сюда» идут, пока меню открыто
    if (open)
      sleepTick = setInterval(() => {
        syncSleepItem();
        syncToolsAside();
        syncIntroItems();
      }, 1000);
    if (open) fitMenu();
    if (open) syncQuickSave();
    if (open) syncArchiveItem();
    ourButton()?.setAttribute("aria-expanded", String(open));
    // первый фокусируемый пункт: во встроенном плеере первая строка — «Скорость» (div с
    // кнопками − и +), фокус встаёт на её «−»
    if (open) uiMenu.querySelector('.ytcs-pane:not([hidden]) :is(button.ytcs-item:not([hidden]), .ytcs-step)')?.focus({ preventScroll: true });
  }

  // Невысокий плеер (854×480, окно сбоку): пункты становятся ниже (до 32 px), чтобы
  // меню поместилось целиком; не хватает и этого — прокрутка внутри меню.
  function fitMenu() {
    if (!uiMenu) return;
    uiMenu.style.removeProperty("--ytcs-ih");
    uiMenu.classList.remove("tight");
    const player = uiMenu.parentElement;
    const avail = uiMenu.classList.contains("ytcs-top") ? placeTopMenu() : (player?.clientHeight || 0) - 76;
    const extra = uiMenu.scrollHeight - avail;
    // пункты только открытого экрана (остальные скрыты); высота — кратная 4 px: середина строки
    // на целом пикселе экрана и на 150 % (подписи и значки не «плывут»)
    const items = uiMenu.querySelectorAll(".ytcs-pane:not([hidden]) .ytcs-item:not([hidden])").length - uiMenu.querySelectorAll(".ytcs-pane:not([hidden]) .ytcs-quick .ytcs-item:not([hidden])").length;
    if (avail > 0 && extra > 0 && items) uiMenu.style.setProperty("--ytcs-ih", `${Math.max(32, 40 - 4 * Math.ceil(extra / items / 4))}px`);
    if (avail > 0 && uiMenu.scrollHeight > avail) uiMenu.classList.add("tight"); // и так не помещается — плотнее
  }

  // Новый встроенный плеер: кнопка сверху справа — меню раскрывается вниз, прямо под ней.
  // Возвращает, сколько места по высоте у меню.
  function placeTopMenu() {
    const r = ourButton()?.getBoundingClientRect();
    const top = Math.round(r && r.height ? r.bottom + 6 : 60);
    const right = Math.max(8, Math.round(r && r.width ? innerWidth - r.right : 12));
    uiMenu.style.top = top + "px";
    uiMenu.style.right = right + "px";
    const avail = Math.max(120, innerHeight - top - 10);
    uiMenu.style.maxHeight = avail + "px";
    return avail;
  }

  // «Сохранить в «…»» — последний плейлист, куда вы сохраняли в окне
  function syncQuickSave() {
    const item = uiMenu?.querySelector('[data-act="quicksave"]');
    const last = globalThis.__ytcsPlaylists?.last || globalThis.__ytcsLazy?.lastPlaylist; // окно плейлистов грузится по требованию
    if (!item || !last) return;
    last()
      .then((p) => {
        item.hidden = !p;
        if (!p) return;
        const label = p.title ? `Сохранить в «${p.title}»` : "Сохранить в последний плейлист";
        item.querySelector(".ytcs-label").textContent = label;
        item.title = label;
        fitMenu();
      })
      .catch(() => {});
  }

  // ---- «В архив Telegram» (бот-архив @SaveandSort_bot; запрос — фон, archive-bg.js) ----
  // Пункт виден, только когда бот настроен (есть секрет).
  function syncArchiveItem() {
    const item = uiMenu?.querySelector('[data-act="archive"]');
    if (!item || !alive()) return;
    archiveAsked = true;
    chrome.runtime
      .sendMessage({ type: "archive:ready" })
      .then((r) => {
        archiveReady = Boolean(r?.ok);
        item.hidden = !archiveReady;
        syncQuick();
        ensureBar();
        fitMenu();
      })
      .catch(() => {});
  }

  function currentArchiveInfo(videoId = null) {
    const own = videoIdFromUrl();
    const id = videoId || own;
    if (!id || id !== own) return { videoId: id };
    const meta = extractMeta() || {};
    const v = document.querySelector("#movie_player video");
    const len = Number.isFinite(v?.duration) ? Math.round(v.duration) : 0;
    return { videoId: id, title: meta.title || "", channel: meta.channelName || "", len };
  }

  // Плашки: «Отправляю…» висит до ответа (бот на Render может просыпаться ~50 с).
  const archiveIcon = (kind) =>
    ({ wait: UI_ICONS.spin, ok: UI_ICONS.done, err: UI_ICONS.alert })[kind] || UI_ICONS.archive;
  const archiveToast = (text, kind, ms) => showPageToast(text, archiveIcon(kind), ms);
  // общая плашка для кнопок на обложках (video-actions.js, тот же мир скриптов)
  globalThis.__ytcsPageToast = archiveToast;

  async function archiveVideo(info) {
    if (!info?.videoId) return archiveToast("Откройте видео или щёлкните по его превью", "err");
    if (!alive()) return archiveToast("Расширение обновилось — обновите страницу (F5)", "err");
    archiveToast("Отправляю в архив Telegram…", "wait", 0);
    let r = null;
    try {
      r = await chrome.runtime.sendMessage({ type: "archive:save", info });
    } catch (e) {
      r = { ok: false, text: "Расширение обновилось — обновите страницу (F5)" };
    }
    archiveToast(r?.text || "Не получилось сохранить в архив", r?.ok ? "ok" : "err", r?.ok ? 3500 : 5000);
  }

  // «Сбросить скорость канала · 1,5×» — когда у канала видео она запомнена (speed.js)
  // «Скорость − 1,5× +» — текущая скорость видео
  const fmtRate = (r) => `${Math.round(r * 100) / 100}`.replace(".", ",") + "×";
  function syncRateRow() {
    const rv = uiMenu?.querySelector(".ytcs-rv");
    const v = document.querySelector("#movie_player video");
    // без временного ускорения пауз («Пропускать тишину»)
    if (rv && v) rv.textContent = fmtRate(globalThis.__ytcsSpeed?.rate?.() ?? v.playbackRate);
  }
  document.addEventListener("ratechange", () => uiMenu?.classList.contains("open") && syncRateRow(), true);

  function syncSpeedItem() {
    syncRateRow();
    const item = uiMenu?.querySelector('[data-act="speedreset"]');
    if (!item) return;
    const sp = playerPrefs.channelSpeed ? globalThis.__ytcsSpeed?.current?.() : null;
    item.hidden = !sp;
    if (!sp) return;
    item.querySelector(".ytcs-aside").textContent = sp.label;
    item.title = sp.name ? `Сбросить скорость канала «${sp.name}» — вернуть 1×` : "Сбросить скорость канала — вернуть 1×";
  }

  // «Громкость − 150 % +» и «Сбросить громкость канала · 150 %» (volume.js)
  function syncVolumeItem() {
    const vv = uiMenu?.querySelector(".ytcs-vol .ytcs-rv");
    const api = globalThis.__ytcsVolume;
    if (vv && api) vv.textContent = api.label();
    const item = uiMenu?.querySelector('[data-act="volreset"]');
    if (!item) return;
    const cv = playerPrefs.channelVolume ? api?.current?.() : null;
    item.hidden = !cv;
    if (!cv) return;
    item.querySelector(".ytcs-aside").textContent = cv.label;
    item.title = `Сбросить громкость канала${cv.name ? ` «${cv.name}»` : ""} — вернуть обычную (${cv.normal})`;
  }
  document.addEventListener("volumechange", () => uiMenu?.classList.contains("open") && syncVolumeItem(), true);

  // «Вступление до сюда · 0:42» (место видео) и «Сбросить вступление канала · 0:42» (intro.js)
  function syncIntroItems() {
    const api = playerPrefs.introSkip ? globalThis.__ytcsIntro : null;
    const mk = uiMenu?.querySelector('[data-act="intromark"]');
    if (mk) {
      const h = api?.here?.();
      mk.hidden = !h?.ok;
      if (h?.ok) mk.querySelector(".ytcs-aside").textContent = h.label;
    }
    const item = uiMenu?.querySelector('[data-act="introreset"]');
    if (!item) return;
    const ci = api?.current?.();
    item.hidden = !ci;
    if (!ci) return;
    // время — в подсказке: с ним подпись не помещается в строку
    item.title = `Сейчас пропускается до ${ci.label}${ci.name ? ` в видео канала «${ci.name}»` : ""}`;
  }

  async function onMenuClick(e) {
    const nav = e.target.closest("[data-pane-open]");
    if (nav) return showPane(nav.dataset.paneOpen, true);
    const back = e.target.closest("[data-back]");
    if (back) return showPane(back.dataset.back || "main", back.closest(".ytcs-pane")?.dataset.pane || true);
    const tick = e.target.closest("[data-where]");
    if (tick) return alive() ? toggleQuick(tick.closest("[data-tune]").dataset.tune, tick.dataset.where) : setNote("Расширение обновилось — обновите страницу (F5).");
    if (e.target.closest(".ytcs-tune")) return;
    if (e.target.closest("[data-tune-reset]")) {
      if (!alive()) return setNote("Расширение обновилось — обновите страницу (F5).");
      setNote("");
      return saveQuick({ quickMenu: null, quickBar: null });
    }
    // «Таймер сна»: пункт раскрывает варианты, вариант — ставит таймер и закрывает меню
    const chip = e.target.closest("[data-sleep]");
    if (chip) {
      if (!globalThis.__ytcsSleep) return setNote("Обновите страницу видео (F5).");
      openMenu(false);
      globalThis.__ytcsSleep.set(chip.dataset.sleep === "end" || chip.dataset.sleep === "off" ? chip.dataset.sleep : Number(chip.dataset.sleep));
      return;
    }
    // «Повтор отрезка»: пункт раскрывает A / B / «Снять», выбор — ставит отметку и закрывает меню
    const ab = e.target.closest("[data-ab]");
    if (ab) {
      const api = globalThis.__ytcsAb;
      if (!api) return setNote("Обновите страницу видео (F5).");
      openMenu(false);
      if (ab.dataset.ab === "a") api.setA();
      else if (ab.dataset.ab === "b") api.setB();
      else api.clear();
      return;
    }
    if (e.target.closest('[data-act="ab"]')) {
      syncAbItem();
      expandAb(uiMenu.querySelector('[data-act="ab"]').getAttribute("aria-expanded") !== "true");
      return;
    }
    if (e.target.closest('[data-act="sleep"]')) {
      syncSleepItem();
      expandSleep(uiMenu.querySelector('[data-act="sleep"]').getAttribute("aria-expanded") !== "true");
      return;
    }
    const step = e.target.closest("[data-rate]");
    if (step) {
      // меню не закрываем — можно нажать несколько раз
      if (!alive() || !globalThis.__ytcsSpeed?.step) return setNote("Расширение обновилось — обновите страницу (F5).");
      globalThis.__ytcsSpeed.step(Number(step.dataset.rate));
      syncRateRow();
      return;
    }
    const vstep = e.target.closest("[data-vol]");
    if (vstep) {
      // меню не закрываем — можно нажать несколько раз
      if (!alive() || !globalThis.__ytcsVolume?.step) return setNote("Расширение обновилось — обновите страницу (F5).");
      globalThis.__ytcsVolume.step(Number(vstep.dataset.vol));
      syncVolumeItem();
      return;
    }
    const item = e.target.closest(".ytcs-item");
    if (!item || item.classList.contains("ytcs-rate")) return;
    if (!alive()) return setNote("Расширение обновилось — обновите страницу (F5).");
    const key = item.dataset.toggle;
    if (key) {
      const s = (await chrome.storage.local.get("settings")).settings || {};
      s[key] = !playerPrefs[key];
      playerPrefs[key] = s[key];
      syncMenuToggles();
      await chrome.storage.local.set({ settings: s }); // панель и системное меню подхватят
      return;
    }
    return runAct(item.dataset.act || item.dataset.quick);
  }

  // Действие пункта меню, крупной кнопки или кнопки на полосе (меню тогда закрыто — сообщение плашкой)
  async function runAct(act) {
    const setNote = (text) => (uiMenu?.classList.contains("open") ? setMenuNote(text) : showPageToast(text));
    if (act === "progress") return toggleProgress();
    // «Только звук» — меню не закрываем: видно, как обложка встала на место видео
    if (act === "audioonly") {
      if (!globalThis.__ytcsAudioOnly) return setNote("Обновите страницу видео (F5).");
      globalThis.__ytcsAudioOnly.toggle();
      syncAudioOnlyItem();
      syncQuick();
      ensureBar();
      return;
    }
    // заметка к этому моменту — поле поверх плеера рисует notes.js
    if (act === "note") {
      if (!globalThis.__ytcsNotes) return setNote("Обновите страницу видео (F5).");
      openMenu(false);
      globalThis.__ytcsNotes.open();
      return;
    }
    // снимок кадра — в буфер обмена; плашку «Кадр 12:34 скопирован · Сохранить» рисует frame-shot.js
    if (act === "frameshot") {
      if (!globalThis.__ytcsFrameShot) return setNote("Обновите страницу видео (F5).");
      openMenu(false);
      globalThis.__ytcsFrameShot.shoot();
      return;
    }
    // поиск по речи — поле поверх плеера рисует speech.js
    if (act === "speech") {
      if (!globalThis.__ytcsSpeech) return setNote("Обновите страницу видео (F5).");
      openMenu(false);
      globalThis.__ytcsSpeech.open();
      return;
    }
    // перевод слова из последних фраз — окно поверх плеера рисует lookup.js
    if (act === "word") {
      if (!globalThis.__ytcsLookup) return setNote("Обновите страницу видео (F5).");
      openMenu(false);
      globalThis.__ytcsLookup.toggle();
      return;
    }
    // отложить — в очередь с местом, где остановились, и закрыть вкладку
    if (act === "defer") {
      openMenu(false);
      if (!globalThis.__ytcsQueue?.defer) setNote("Обновите страницу видео (F5).");
      else void globalThis.__ytcsQueue.defer();
      return;
    }
    // библиотека — отдельная вкладка расширения
    if (act === "library") {
      openMenu(false);
      if (!alive()) return setNote("Обновите страницу видео (F5).");
      chrome.storage.local
        .get("libraryWhere")
        .then(({ libraryWhere }) => chrome.runtime.sendMessage({ type: "lib:open", where: libraryWhere === "panel" ? "panel" : "tab" }))
        .catch(() => setNote("Обновите страницу видео (F5)."));
      return;
    }
    // плейлисты — окно рисует playlists.js здесь же, на странице
    if (act === "playlists") {
      openMenu(false);
      void withModule("playlists", (m) => m.open());
      return;
    }
    // в последний плейлист — одним нажатием, итог — сообщением на странице
    if (act === "quicksave") {
      openMenu(false);
      void withModule("playlists", (m) => m.quickSave());
      return;
    }
    // в архив Telegram — запрос к боту делает фон, итог — плашкой в плеере
    if (act === "archive") {
      openMenu(false);
      void archiveVideo(currentArchiveInfo());
      return;
    }
    // скорость канала — забыть и вернуть 1× (speed.js покажет плашку)
    if (act === "speedreset") {
      openMenu(false);
      void globalThis.__ytcsSpeed?.reset?.();
      return;
    }
    // громкость канала — забыть и вернуть обычную (volume.js покажет плашку)
    if (act === "volreset") {
      openMenu(false);
      void globalThis.__ytcsVolume?.reset?.();
      return;
    }
    // вступление канала — до этого места или сбросить (intro.js покажет плашку)
    if (act === "intromark" || act === "introreset") {
      openMenu(false);
      if (!globalThis.__ytcsIntro) return setNote("Обновите страницу видео (F5).");
      if (act === "intromark") globalThis.__ytcsIntro.mark();
      else globalThis.__ytcsIntro.reset();
      return;
    }
    // клип — окно рисует clip.js здесь же, на странице
    if (act === "clip") {
      openMenu(false);
      void withModule("clip", (m) => m.open());
      return;
    }
    // целое видео файлом — карточка внизу слева (download.js)
    if (act === "download") {
      openMenu(false);
      if (location.hostname !== "www.youtube.com") return showPageToast("Скачивание работает в полной версии: www.youtube.com", UI_ICONS.download);
      void withModule("download", (m) => m.open({ videoId: videoIdFromUrl(), title: globalThis.__ytcsPage?.openNow?.().title || "" }));
      return;
    }
    let r = null;
    try {
      r = await chrome.runtime.sendMessage({ type: "ui:action", action: act });
    } catch (err) {
      r = { ok: false };
    }
    if (act === "panel" && !r?.ok) {
      setNote("Откройте панель кнопкой расширения на панели Chrome.");
      return;
    }
    openMenu(false);
  }

  // Плашка-подтверждение в стиле плеера: в плеере — сверху по центру,
  // вне просмотра — вверху страницы.
  let toastTimer = null;
  // ms — сколько показывать (0 — пока не сменит следующая плашка).
  function showPageToast(text, iconSvg = "", ms = 2600) {
    ensureUiStyle();
    let t = document.getElementById("ytcs-toast");
    const p = isWatchPage() && document.querySelector("#movie_player");
    const host = (p && playerLayer(p)) || document.body;
    if (!t) {
      t = document.createElement("div");
      t.id = "ytcs-toast";
      t.setAttribute("role", "status");
    }
    if (t.parentElement !== host) host.appendChild(t);
    t.className = "ytcs-toast" + (host === document.body ? " page" : "");
    t.innerHTML = `${iconSvg}<span></span>`;
    t.querySelector("span").textContent = text;
    void t.offsetHeight; // перезапуск появления
    t.classList.add("show");
    clearTimeout(toastTimer);
    if (ms > 0) toastTimer = setTimeout(() => t.classList.remove("show"), ms);
  }

  // ---------------- Окна по требованию ----------------
  // Клип, «Сохранить в плейлисты» и превью не грузятся с каждой страницей: их
  // вставляет фон в момент нажатия (lazy.js → lazy-bg.js, десятки мс). fn получает
  // готовый модуль; не вышло — плашка. Есть только в верхней рамке YouTube (как
  // раньше сами окна); во встроенном плеере withModule не вызывается.
  const LAZY_GLOBALS = { clip: "__ytcsClip", playlists: "__ytcsPlaylists", preview: "__ytcsPreview", download: "__ytcsDownload" };
  const canLazy = (name) => Boolean(globalThis[LAZY_GLOBALS[name]] || globalThis.__ytcsLazy);
  async function withModule(name, fn) {
    const g = LAZY_GLOBALS[name];
    const ok = Boolean(globalThis[g]) || (await (globalThis.__ytcsLazy?.load(name) ?? false));
    if (ok && globalThis[g]) return fn(globalThis[g]);
    showPageToast(alive() ? "Не получилось открыть окно — обновите страницу (F5)" : "Обновите страницу (F5): расширение обновилось");
    return false;
  }

  // ---------------- Превью поверх страницы ----------------
  // Само окно — thumb-preview.js (общее с кнопкой «Превью» на обложках и «Моей библиотекой»).
  const openPreviewOverlay = (msg) => globalThis.__ytcsPreview?.open(msg) ?? Promise.resolve(false);

  // Кнопка расширения: в привычном плеере — в #movie_player рядом с ⚙ (.ytp-settings-button).
  // Новый встроенный плеер (ноябрь 2026) рисует панель отдельным слоем #player-controls
  // поверх #movie_player, ⚙ там — button.player-settings-icon в строке сверху справа
  // (громкость, субтитры, ⚙); кнопка встаёт перед ⚙, меню — поверх всего плеера в <body>.
  const BTN_SEL = "#movie_player .ytcs-btn, #player-controls .ytcs-btn";
  const ourButton = () => document.querySelector(BTN_SEL);
  const newEmbedSettings = () => (OUR_EMBED ? document.querySelector("#player-controls .player-settings-icon") : null);

  function ensurePlayerButton() {
    if (!alive() || !isWatchPage()) return;
    const player = document.querySelector("#movie_player");
    const oldSettings = document.querySelector("#movie_player .ytp-settings-button");
    const newSettings = oldSettings ? null : newEmbedSettings();
    const settingsBtn = oldSettings || newSettings;
    if (!settingsBtn || !player) return;
    ensureUiStyle();
    const host = newSettings ? document.body : player;
    if (!uiMenu || uiMenu.parentElement !== host) {
      uiMenu?.remove();
      uiMenu = buildMenu(host);
    }
    uiMenu.classList.toggle("ytcs-top", Boolean(newSettings));
    if (!newSettings) uiMenu.style.removeProperty("top"), uiMenu.style.removeProperty("right"), uiMenu.style.removeProperty("max-height");
    if (ourButton()) return ensureBar();
    const b = document.createElement("button");
    b.type = "button";
    b.className = newSettings ? "icon-button ytcs-btn ytcs-btn-top" : "ytp-button ytcs-btn";
    b.dataset.ytcsVersion = chrome.runtime.getManifest().version; // видно, какая версия работает на странице
    b.setAttribute("aria-label", "Сводка комментариев");
    b.setAttribute("aria-haspopup", "menu");
    b.setAttribute("aria-expanded", "false");
    b.title = "Сводка комментариев";
    b.innerHTML = UI_ICONS.brand;
    // плеер перерисовал панель и кнопку пришлось поставить заново — точка таймера сна (sleep.js) остаётся
    const sl = globalThis.__ytcsSleep?.state?.();
    if (sl && sl.mode !== "off") b.classList.add("ytcs-sleep-on");
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      openMenu(!uiMenu.classList.contains("open"));
    });
    if (newSettings) {
      // ⚙ нового плеера обёрнута в <div> — ставим свою обёртку рядом, а не внутрь чужой;
      // нажатия по кнопке не доходят до слоя управления (иначе он ставит видео на паузу / прячется)
      for (const t of ["mousedown", "mouseup", "pointerdown", "pointerup", "touchstart", "touchend", "dblclick"]) b.addEventListener(t, (e) => e.stopPropagation());
      const wrap = document.createElement("div");
      wrap.className = "ytcs-btn-wrap";
      wrap.appendChild(b);
      const slot = settingsBtn.parentElement.parentElement === settingsBtn.closest(".player-controls-top-right") ? settingsBtn.parentElement : settingsBtn;
      slot.parentElement.insertBefore(wrap, slot);
    } else settingsBtn.parentElement.insertBefore(b, settingsBtn);
    ensureBar();
  }

  // Кнопки на полосе плеера, слева от кнопки расширения: по умолчанию «Вырезать клип» и «Скрыть
  // полосу прогресса», состав — quickList("bar"). Своё имя класса (.ytcs-pbtn), а не .ytcs-btn:
  // ourButton() и отметка таймера сна ищут именно кнопку меню.
  const BAR_CLS = { clip: "ytcs-clipbtn", progress: "ytcs-progbtn" };
  const BAR_SEL = ":is(#movie_player, #player-controls) .ytcs-pbtn";
  // кнопка рядом с кнопкой расширения (или перед anchor): в старой панели — сама
  // кнопка, в новом плеере — в своей обёртке, нажатия не доходят до слоя управления
  function quickButton(cls, anchor) {
    const top = ourButton().classList.contains("ytcs-btn-top");
    const b = document.createElement("button");
    b.type = "button";
    b.className = top ? `icon-button ytcs-pbtn ${cls} ytcs-btn-top` : `ytp-button ytcs-pbtn ${cls}`;
    if (top) {
      for (const t of ["mousedown", "mouseup", "pointerdown", "pointerup", "touchstart", "touchend", "dblclick"]) b.addEventListener(t, (e) => e.stopPropagation());
      const wrap = document.createElement("div");
      wrap.className = "ytcs-btn-wrap";
      wrap.appendChild(b);
      const slot = anchor.closest(".ytcs-btn-wrap") || anchor;
      slot.parentElement.insertBefore(wrap, slot);
    } else anchor.parentElement.insertBefore(b, anchor);
    return b;
  }

  async function toggleProgress() {
    const s = (await chrome.storage.local.get("settings")).settings || {};
    s.hideProgress = !playerPrefs.hideProgress;
    // playerPrefs не трогаем: обработчик storage сравнит «было/стало» и покажет плашку
    // «Полоса прогресса скрыта», стиль поставит early.js — тоже по storage
    await chrome.storage.local.set({ settings: s });
  }

  function ensureBar() {
    const brand = ourButton();
    if (!brand || !alive()) return;
    // во встроенном плеере окон расширения нет — там только полоса прогресса
    const ids = quickList("bar").filter((id) => !OUR_EMBED || id === "progress");
    if (ids.includes("archive") && !archiveAsked) syncArchiveItem();
    let btns = [...document.querySelectorAll(BAR_SEL)];
    if (btns.map((b) => b.dataset.bar).join() !== ids.join()) {
      for (const b of btns) (b.closest(".ytcs-btn-wrap") || b).remove();
      btns = ids.map((id) => {
        const b = quickButton(BAR_CLS[id] || "ytcs-q-" + id, brand);
        b.dataset.bar = id;
        b.innerHTML = UI_ICONS[QUICK[id].icon];
        b.addEventListener("click", (e) => {
          e.stopPropagation();
          if (!alive()) return showPageToast("Обновите страницу (F5): расширение обновилось");
          openMenu(false);
          void runAct(id);
        });
        return b;
      });
    }
    // узкий плеер: шесть кнопок YouTube, время и глава — первыми; наши последние ждут, пока станет шире
    const w = document.querySelector("#movie_player")?.clientWidth || 0;
    let room = Math.max(2, Math.floor((w - 250) / 48) - 6);
    for (const b of btns) {
      const id = b.dataset.bar;
      const title = quickTitle(id);
      const on = quickOn(id);
      const off = quickOff(id) || room <= 0;
      if (!off) room--;
      if (b.hidden !== off) b.hidden = off;
      if (b.title !== title) b.setAttribute("aria-label", (b.title = title));
      if (on === null || b.getAttribute("aria-pressed") === String(Boolean(on))) continue;
      b.setAttribute("aria-pressed", String(Boolean(on)));
      if (id === "progress") b.innerHTML = on ? UI_ICONS.progressOff : UI_ICONS.progressOn;
    }
  }

  // закрытие по клику мимо и по Esc
  document.addEventListener(
    "pointerdown",
    (e) => {
      if (uiMenu?.classList.contains("open") && !e.target.closest?.(".ytcs-menu, .ytcs-btn")) openMenu(false);
    },
    true
  );
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && uiMenu?.classList.contains("open")) openMenu(false);
  });

  // Плеер YouTube перерисовывает панель управления — периодически проверяем,
  // что кнопка на месте (дёшево: один querySelector раз в 1.5 с).
  setInterval(ensurePlayerButton, 1500);
  window.addEventListener("resize", () => uiMenu && ensureBar());

  // ---------------- Сообщения ----------------

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg.type !== "string") return;
    switch (msg.type) {
      case "yt:meta-query": {
        const id = videoIdFromUrl();
        if (!id) {
          sendResponse({ type: "yt:meta-query:reply", videoId: null });
          return;
        }
        const meta = extractMeta();
        void sessionGet([K.state(id)]).then((obj) =>
          sendResponse({
            type: "yt:meta-query:reply",
            videoId: id,
            meta,
            state: obj[K.state(id)],
          })
        );
        return true; // async
      }
      case "yt:preview":
        // окна нет (встроенный плеер) — молчим: ответит другая рамка, иначе фон откроет вкладку
        if (!canLazy("preview")) return;
        sendResponse({ ok: true });
        void withModule("preview", () => openPreviewOverlay(msg));
        return;
      case "yt:clip": {
        // из панели приходит отрезок вокруг момента — только для того же видео
        const other = msg.videoId && msg.videoId !== videoIdFromUrl();
        sendResponse({ ok: canLazy("clip") && isWatchPage() && !other });
        if (!isWatchPage()) showPageToast("Откройте видео, чтобы вырезать из него клип", UI_ICONS.clip);
        else if (!other && canLazy("clip")) void withModule("clip", (m) => m.open(Number.isFinite(msg.start) ? { start: msg.start, end: msg.end } : null));
        return;
      }
      case "yt:defer": {
        const ok = Boolean(globalThis.__ytcsQueue?.defer);
        sendResponse({ ok });
        if (ok) void globalThis.__ytcsQueue.defer();
        return;
      }
      case "yt:playlists": {
        // своё видео страницы или ролик, по превью которого щёлкнули правой кнопкой
        const ok = canLazy("playlists");
        sendResponse({ ok });
        if (ok) {
          void withModule("playlists", (m) =>
            m.open({ videoId: msg.videoId || null, title: msg.title || "" }).then((opened) => {
              if (!opened) showPageToast("Откройте видео или щёлкните правой кнопкой по превью ролика", UI_ICONS.save);
            })
          );
        }
        return;
      }
      case "yt:archive":
        // пункт «В архив Telegram» правого клика: видео страницы или ролик по ссылке
        if (OUR_EMBED) return;
        sendResponse({ ok: true });
        void archiveVideo(currentArchiveInfo(msg.videoId || null));
        return;
      case "yt:toast":
        showPageToast(String(msg.text || ""));
        sendResponse({ ok: true });
        return;
      case "yt:start-collect":
        currentVideoId = videoIdFromUrl();
        void runCollection(currentVideoId, true);
        sendResponse({ ok: true });
        return false;
      case "yt:cancel-collect":
        if (collector) collector.cancelled = true;
        sendResponse({ ok: true });
        return false;
      case "yt:selfcheck": {
        if (OUR_EMBED) return;
        selfCheckComments(String(msg.videoId || ""))
          .then((r) => sendResponse({ ok: true, ...r }))
          .catch((e) => sendResponse({ ok: false, error: String(e?.message || e) }));
        return true; // ответ асинхронный
      }
      case "yt:replies": {
        if (!msg.token) {
          sendResponse({ ok: false, error: "no token" });
          return false;
        }
        fetchReplies(msg.token)
          .then((r) => sendResponse({ ok: true, ...r }))
          .catch((e) => sendResponse({ ok: false, error: String(e?.message || e) }));
        return true; // ответ асинхронный
      }
      case "yt:transcript": {
        // расшифровка для вкладки «О видео»; только своего видео
        const id = videoIdFromUrl();
        if (!id || (msg.videoId && msg.videoId !== id) || !globalThis.__ytcsTranscript) {
          sendResponse({ ok: false, error: "other-video" });
          return false;
        }
        getTranscript(id)
          .then((r) => sendResponse({ ok: true, videoId: id, ...r }))
          .catch((e) => sendResponse({ ok: false, error: String(e?.message || e) }));
        return true; // ответ асинхронный
      }
      case "yt:transcript-for": {
        // расшифровка любого видео для окна «О чём видео» на обложке: запрос со страницы
        // YouTube (из фонового скрипта расширения YouTube субтитры не отдаёт)
        const vid = String(msg.videoId || "");
        if (!/^[A-Za-z0-9_-]{11}$/.test(vid) || !globalThis.__ytcsTranscript) {
          sendResponse({ ok: false });
          return false;
        }
        globalThis.__ytcsTranscript
          .fetchTranscript(vid, {})
          .then((transcript) => sendResponse({ ok: true, transcript }))
          .catch((e) => sendResponse({ ok: false, error: String(e?.message || e) }));
        return true;
      }
      case "yt:seek": {
        // Перемотка по таймкоду из комментария. DOM общий с страницей, так что
        // изолированный мир контент-скрипта может управлять <video> напрямую.
        const t = Number(msg.t);
        const video = document.querySelector("video.html5-main-video, #movie_player video, video");
        if (!video || !Number.isFinite(t) || msg.videoId !== videoIdFromUrl()) {
          sendResponse({ ok: false });
          return false;
        }
        globalThis.__ytcsResume?.userSeek?.();
        video.currentTime = Math.max(0, t);
        // клик по таймкоду в панели — это действие пользователя: блокировщик
        // автозапуска не должен тут же ставить видео на паузу
        globalThis.__ytcs?.allowPlay?.();
        video.play?.().catch(() => {});
        window.scrollTo({ top: 0, behavior: "smooth" });
        sendResponse({ ok: true });
        return false;
      }
      case "yt:rerun-meta": {
        const id = videoIdFromUrl();
        if (!id) break;
        const meta = extractMeta();
        void storeMeta(meta);
        sendResponse({ ok: true, meta });
        return false;
      }
      default:
        break;
    }
    return undefined;
  });

  // SPA-навигация YouTube
  window.addEventListener("yt-navigate-finish", () => handlePage());
  window.addEventListener("popstate", () => handlePage());
  // Shorts и часть переходов YouTube меняют адрес без yt-navigate-finish —
  // ловим смену адреса (Navigation API, early.js; без него — проверка раз в 700 мс).
  // handlePage сам игнорирует повтор того же видео.
  let lastHref = location.href;
  const onHrefChange = globalThis.__ytcs?.onHrefChange || ((fn, ms) => setInterval(fn, ms));
  onHrefChange(() => {
    if (location.href === lastHref) return;
    lastHref = location.href;
    void handlePage();
  }, 700);
  // Подменять history.pushState здесь бесполезно: контент-скрипт живёт в
  // изолированном мире, и вызовы pushState самой страницы этот код не видит.
  // Навигацию YouTube ловит yt-navigate-finish выше.

  handlePage();
})();