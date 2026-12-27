// Что и на каких ширинах проверять. Стенды те же, что у центровки (../align/pages.mjs).
// Боковая панель Chrome — 320–480; окно YouTube на MacBook 14" — 1512, с открытой панелью ~1120,
// в половину экрана 756; высота окна там — около 860 точек.
import { PAGES } from "../align/pages.mjs";

const PANEL = [320, 360, 400, 480];
const PAGE = [756, 1120, 1512];
const LIB = "/library/library.html?mem=1&queue=24";
const by = (key) => {
  const p = PAGES.find((x) => x.key === key);
  if (!p) throw new Error(`нет стенда ${key}`);
  return p;
};
// стенд библиотеки: в панели (panel=1) или страницей
const url = (u, panel, light) => {
  const [head, hash = ""] = u.replace(/&panel=1|&theme=light/g, "").split("#");
  return `${head}${panel ? "&panel=1" : ""}${light ? "&theme=light" : ""}#${hash}`;
};
const lib = (key, extra = {}) => {
  const p = { ...by(key), h: 860, full: true, ...extra };
  return [
    { ...p, key: `${key}-panel`, url: url(p.url, true), widths: PANEL },
    { ...p, key: `${key}-page`, url: url(p.url, false, true), widths: PAGE },
  ];
};
// открыто всплывающее меню: окно не растягиваем — меню должно поместиться в настоящую высоту
const pop = (key, extra = {}) => lib(key, { full: false, ...extra });
// плеер на стенде фиксированный — даём ему ту ширину, что была бы у YouTube в таком окне
const player = `(() => { const p = document.getElementById("movie_player"); const w = innerWidth < 1000 ? innerWidth - 48 : Math.min(innerWidth - 474, 1280);
  p.style.width = w + "px"; p.style.height = Math.round((w * 9) / 16) + "px"; dispatchEvent(new Event("resize")); return new Promise((r) => setTimeout(r, 250)); })()`;
const yt = (key, extra = {}) => ({ ...by(key), h: 860, widths: PAGE, ...extra, before: player });
const queued = "document.querySelectorAll('#cont .card').length > 1 && performance.now() > 1500";
const has = (sel) => `document.querySelector(${JSON.stringify(sel)}) && performance.now() > 1500`;

// главные кнопки стенда — должны быть видны без прокрутки (run.mjs, must); у первой карточки
// меряем обложку: до первого видео не должно быть горы кнопок
const MUST = {
  "lib-queue": ["#q-play", "[data-act=triage]", "#more-btn"],
  "lib-digest": ["#d-read", "#d-show button", "#digest .card:first-child img", "#more-btn"],
  "lib-pl-360": ["#grid .card:first-child img", "#more-btn"],
  "lib-triage": [".t-acts.main .t-btn"],
  "lib-notes-edit": [".nt-eb button"],
  "lib-backup": ["[data-bk=export]"],
  "lib-more": ["#more-menu .ctx-item"],
  "lib-more-digest": ["#more-menu .ctx-item"],
  "yt-menu": [".ytcs-pane:not([hidden]) .ytcs-item"],
  "yt-menu-tools": [".ytcs-pane:not([hidden]) .ytcs-item"],
  "yt-menu-video": [".ytcs-pane:not([hidden]) .ytcs-item"],
};
const PLANS = [
  { ...by("panel"), h: 860, full: true, widths: PANEL },
  { ...by("panel-lists"), h: 860, full: true, widths: PANEL },
  { ...by("panel-limit"), h: 860, full: true, widths: PANEL },
  { ...by("panel-keys"), h: 860, full: true, widths: PANEL },
  ...lib("lib-pl-360"),
  ...lib("lib-queue"),
  ...lib("lib-digest", { url: LIB + "&digest=1#v=digest", wait: has("#digest .card") }),
  ...lib("lib-stats"),
  ...lib("lib-watched", { act: "" }),
  ...lib("lib-notes"),
  ...lib("lib-notes-edit"),
  ...lib("lib-triage", { wait: queued }),
  ...pop("lib-more"),
  ...pop("lib-more-digest", { url: LIB + "&digest=1#v=digest", wait: has("#digest .card") }),
  ...lib("lib-backup", { wait: has("[data-bk=open]") }),
  ...lib("lib-qtidy", { wait: has("[data-qt=open]") }),
  ...lib("lib-subcheck"),
  ...lib("lib-digest-channel"),
  ...pop("lib-pl-pop"),
  ...pop("lib-ctxmenu"),
  ...pop("lib-ctxmenu-digest"),
  ...pop("lib-sel-queue"),
  ...pop("lib-notes-watch"),
  { ...by("welcome"), h: 860, full: true, widths: [360, 480, ...PAGE] },
  { ...by("queue"), h: 860, widths: [1120, 1512] },
  ...["yt-menu", "yt-menu-player", "yt-menu-video", "yt-menu-tune", "yt-menu-many", "yt-menu-intro", "yt-menu-tools", "yt-menu-ab", "yt-toast", "yt-preview", "yt-clip", "yt-playlists", "yt-playlists-tune", "yt-pltoast", "yt-resume", "yt-limit", "yt-volume",
    "yt-intro", "yt-intro-offer", "yt-note", "yt-frame", "yt-speech", "yt-lookup", "yt-lookup-exact", "yt-lookup-limit", "yt-abloop", "yt-ctx-card", "yt-ctx-card-light", "yt-ctx-player", "yt-comments", "yt-audio"].map((k) => yt(k)),
  { ...by("yt-embed-menu"), widths: [320, 480, 988], h: 420 },
  { ...by("yt-embed-player"), widths: [320, 480, 988], h: 420 },
  { ...by("yt-embed-ctx"), widths: [320, 480, 988], h: 420 },
];
export const PLAN = PLANS.map((p) => ({ ...p, must: MUST[p.key.replace(/-(panel|page)$/, "")] }));
