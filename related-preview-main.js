// Предпросмотр там, где YouTube его не показывает: у видео справа от ролика и у обложек Shorts (главная, каналы,
// подписки). Как у обычных видео на главной: навели на обложку, и видео пошло, по полосе можно листать.
// Окошко предпросмотра YouTube есть на всех страницах, но этим обложкам он не отдаёт данные для запуска.
// Зовём то же самое окошко сами: звук, перемотку, субтитры и закрытие при уходе мыши делает YouTube.
// Мир страницы (world: MAIN): событие с элементами внутри и флаги сайта видны только здесь.
(() => {
  const KEY = "__ytcsRelatedPreview";
  window[KEY]?.stop?.(); // копия от прошлой версии расширения

  const DELAY = 450; // мышь просто едет мимо — не запускаем
  const FLAGS = [
    "enable_web_watch_next_imp_client", // без него YouTube на странице видео предпросмотр не открывает
    "web_watch_next_imp_auto_resume_player", // включили звук в предпросмотре — главное видео встало; ушли с обложки — пошло дальше
  ];
  const CARD = "ytd-watch-flexy yt-lockup-view-model";
  const SHORT = "ytm-shorts-lockup-view-model, ytm-shorts-lockup-view-model-v2";
  const THUMB = "yt-thumbnail-view-model, .shortsLockupViewModelHostThumbnailContainer";
  // вид окошка на вертикальной обложке — как у самого YouTube в поиске, но с полосой, звуком и без остановки через 5 секунд
  const SHORT_LOOK = { showPlayerControls: true, centerCrop: true, roundedCornersSize: 2, forceMutedVolume: false, forceCaptionsOff: true, hideCaptionsToggleButton: true, hideTimeDisplay: false, hideScrubber: false, videoPreviewDurationMs: undefined };
  const failed = new WeakSet(); // видео, которые YouTube не дал показать: второй раз не просим

  let timer = 0;
  let over = null; // карточка под мышью
  let shown = null; // карточка, для которой открыли предпросмотр
  let before = null; // какими были флаги: на других страницах они меняют вид кнопок предпросмотра

  const flags = () => window.ytcfg?.get?.("EXPERIMENT_FLAGS");
  function setFlags(on) {
    const f = flags();
    if (!f) return false;
    if (on && !before) {
      before = FLAGS.map((k) => f[k]);
      for (const k of FLAGS) f[k] = true;
    } else if (!on && before) {
      FLAGS.forEach((k, i) => (before[i] === undefined ? delete f[k] : (f[k] = before[i])));
      before = null;
    }
    return true;
  }

  const onWatch = () => location.pathname === "/watch";
  const isShort = (card) => card.matches(SHORT);
  const thumbOf = (card) => card.querySelector(THUMB);
  /** Ссылка карточки — только обычное видео: у миксов и плейлистов предпросмотра нет. */
  function hrefOf(card) {
    if (isShort(card)) return card.querySelector("a[href*='/shorts/']")?.getAttribute("href") || "";
    const href = card.querySelector("a[href*='/watch?']")?.getAttribute("href") || "";
    return /[?&]v=[\w-]{11}/.test(href) && !/[?&]list=/.test(href) ? href : "";
  }
  const idIn = (href) => href.match(/(?:[?&]v=|\/shorts\/)([\w-]{11})/)?.[1] || "";
  const playingOn = (card) => {
    const p = document.querySelector("ytd-video-preview.ytdVideoPreviewActive")?.getBoundingClientRect();
    const t = p && thumbOf(card)?.getBoundingClientRect();
    return Boolean(t) && Math.abs(p.top - t.top) < 4 && Math.abs(p.left - t.left) < 4;
  };

  // Полосу перемотки и кнопку звука YouTube рисует по пометке в ответе плеера, а для видео справа её не ставит.
  // Дописываем её только в ответ того ролика, который сейчас попросили, и сразу убираем свою обёртку.
  let unwrap = () => {};
  function allowControls(videoId) {
    unwrap();
    const own = window.fetch;
    let live = true;
    const wrapped = async function (...args) {
      const res = await own.apply(this, args);
      if (!live) return res;
      const url = typeof args[0] === "string" ? args[0] : args[0]?.url || String(args[0] || "");
      if (!url.includes("/youtubei/v1/player")) return res;
      const mark = (data) => {
        if (data?.videoDetails?.videoId !== videoId || !data.playerConfig) return data;
        data.playerConfig.inlinePlaybackConfig = { ...data.playerConfig.inlinePlaybackConfig, showAudioControls: true, showScrubbingControls: true };
        return data;
      };
      const { json, text } = res;
      res.json = async () => mark(await json.call(res));
      res.text = async () => {
        const raw = await text.call(res);
        try {
          return JSON.stringify(mark(JSON.parse(raw)));
        } catch {
          return raw;
        }
      };
      return res;
    };
    window.fetch = wrapped;
    const t = setTimeout(() => unwrap(), 4000);
    unwrap = () => {
      clearTimeout(t);
      live = false; // поверх мог обернуть кто-то ещё — тогда просто пропускаем всё насквозь
      if (window.fetch === wrapped) window.fetch = own;
      unwrap = () => {};
    };
  }

  // Shorts, у которых YouTube открывает предпросмотр сам (поиск): то же окошко, только с полосой и звуком
  const ours = new WeakSet(); // что открыли мы
  function onNative(e) {
    if (e.detail?.actionName !== "yt-open-video-preview-action") return;
    const opts = e.detail.args?.[0];
    const card = opts?.thumbnail?.closest?.(SHORT);
    if (!card || ours.has(opts)) return;
    clearTimeout(timer);
    shown = card;
    const id = idIn(hrefOf(card));
    if (!id || window.__ytcsClipBusy) return;
    Object.assign(opts, SHORT_LOOK);
    allowControls(id);
  }

  function open(card) {
    const thumbnail = thumbOf(card);
    const href = hrefOf(card);
    if (window.__ytcsClipBusy) return; // clip-main.js собирает клип
    if (!href || !thumbnail?.isConnected || document.fullscreenElement || failed.has(card) || shown === card || playingOn(card)) return;
    if (document.querySelector("ytd-app")?.isInlinePreviewEnabled === false) return; // выключен в настройках YouTube
    const videoId = idIn(href);
    if (!videoId || (onWatch() && !setFlags(true))) return;
    const short = isShort(card);
    const go = (extra) => ({
      commandMetadata: { webCommandMetadata: { url: href, webPageType: "WEB_PAGE_TYPE_WATCH", rootVe: 3832 } },
      watchEndpoint: { videoId, ...extra },
    });
    const opts = {
      mediaRenderer: card,
      thumbnail,
      showPlayerControls: true,
      isAutoplay: false,
      onPlaybackResult: (r) => r === 1 && failed.add(card),
      videoPreviewData: {
        inlinePlaybackEndpoint: go({ playerParams: "YAHIAQ%3D%3D", playerExtraUrlParams: [{ key: "inline", value: "1" }] }),
        navigationEndpoint: short
          ? { commandMetadata: { webCommandMetadata: { url: href, webPageType: "WEB_PAGE_TYPE_SHORTS", rootVe: 37414 } }, reelWatchEndpoint: { videoId } }
          : go(),
        accessibilityText: card.querySelector("h3")?.textContent.trim() || "",
      },
      ...(short ? SHORT_LOOK : {}),
    };
    ours.add(opts);
    allowControls(videoId);
    shown = card;
    send(card, "yt-open-video-preview-action", [opts]);
  }

  const send = (el, actionName, args) =>
    el.dispatchEvent(
      new CustomEvent("yt-action", { bubbles: true, composed: true, cancelable: true, detail: { actionName, optionalAction: true, args, returnValue: [] } })
    );

  // с самого окошка YouTube уход мыши видит, а с названия ролика — нет: за этим у него следит сама обложка
  function closeIfLeft(el) {
    if (!shown || shown.contains(el) || el.closest?.("ytd-video-preview, ytd-video-preview-loader, [id^='ytcs-']")) return;
    const card = shown;
    shown = null;
    send(card.isConnected ? card : document.body, "yt-terminate-video-preview-action", []);
  }

  function onOver(e) {
    if (e.pointerType !== "mouse") return;
    closeIfLeft(e.target);
    const thumb = e.target.closest?.(THUMB);
    const card = thumb?.closest(SHORT) || (onWatch() && thumb?.closest(CARD)) || null;
    if (card === over) return;
    clearTimeout(timer);
    over = card;
    if (!card || e.buttons) return;
    timer = setTimeout(() => {
      if (over === card && card.isConnected && card.matches(":hover")) open(card);
    }, DELAY);
  }
  const cancel = () => clearTimeout(timer);
  function onNavigate() {
    cancel();
    over = shown = null;
    if (!onWatch()) setFlags(false);
  }

  document.addEventListener("pointerover", onOver, { capture: true, passive: true });
  document.addEventListener("pointerdown", cancel, { capture: true, passive: true });
  document.addEventListener("yt-navigate-finish", onNavigate);
  window.addEventListener("yt-action", onNative, true);
  window[KEY] = {
    stop() {
      cancel();
      unwrap();
      setFlags(false);
      document.removeEventListener("pointerover", onOver, { capture: true });
      document.removeEventListener("pointerdown", cancel, { capture: true });
      document.removeEventListener("yt-navigate-finish", onNavigate);
      window.removeEventListener("yt-action", onNative, true);
    },
  };
})();
