// Страницы для замера центровки (tools/align/shot.mjs, check.sh).
//   url    — путь на сервере стендов (serve.py);
//   w, h   — ширина окна и высота (h — наибольшая: окно подгоняется под длину страницы);
//   wait   — выражение JS: страница готова;
//   act    — выражение JS после готовности (открыть окно, выбрать карточки…), можно async;
//   settle — сколько ждать после act, мс;
//   roots  — выражение JS: где искать элементы (по умолчанию вся страница);
//   extra  — дополнительные селекторы элементов с подписью (плашки, тосты).
const LIB = "/library/library.html?mem=1&queue=24";
const libReady = "document.querySelector('.card, .empty') && performance.now() > 1500";
// «Плейлисты»: каталог собран (карточки видео), а не заглушка «Собираю ваши плейлисты»
const plReady = "document.querySelector('#grid .card') && document.querySelector('#pl-list .pl') && performance.now() > 2500";
const click = (sel) => `document.querySelector(${JSON.stringify(sel)})?.click()`;
// Ctrl+щелчок по двум карточкам — включается выбор и полоса «Выбрано: N»
const pickTwo = `(() => { const cs = [...document.querySelectorAll('#grid .card, #cont .card, #digest .card')].slice(0, 2);
  for (const c of cs) c.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true, button: 0 })); return cs.length; })()`;
// своё меню по правому щелчку (ctxmenu.js) на n-й карточке — у её левого верхнего угла
const ctxMenu = (sel, n) => `(() => { const c = document.querySelectorAll(${JSON.stringify(sel)})[${n}]; const r = c.querySelector('.thumb').getBoundingClientRect();
  c.querySelector('.thumb').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 24, clientY: r.top + 24, button: 2 }));
  return document.querySelectorAll('#ctx-menu .ctx-item').length; })()`;
// открыть «Уборку очереди» и дождаться конца проверки (модуль грузится по нажатию)
const qtidyDone = `(async () => { ${click("[data-qt=open]")};
  for (let i = 0; i < 150; i++) { const b = document.getElementById("qtidy"); if (b?.querySelector(".qt-foot, .qt-clean") && !b.querySelector("[data-qt=stop]")) return i; await new Promise((r) => setTimeout(r, 100)); } return -1; })()`;
const shadow = (id) => `[document.getElementById(${JSON.stringify(id)})?.shadowRoot]`;
// шрифт YouTube (Roboto с Google Fonts) загружен — без сети стенды YouTube не откроются
const roboto = `[...document.fonts].some((f) => f.family.replace(/["']/g, "") === "Roboto" && f.status === "loaded")`;
const ytReady = roboto + " && document.querySelector('.ytcs-btn') && performance.now() > 1200";
// своё меню правого щелчка: подгружены кнопки обложек и скорость (yt-stub.js, &ctx=1)
const ctxReady = ytReady + " && window.__ytcsVideoActions && window.__ytcsSpeed && document.querySelector('#secondary yt-lockup-view-model')";
// встроенный плеер: кнопка встала в строку нового плеера (#player-controls)
const embedReady = roboto + " && document.querySelector('#player-controls .ytcs-btn') && performance.now() > 1200";

// блок «Мягкий лимит» в панели: стенд панели без скриптов — подключаем модуль с заглушкой хранилища
const limitPanel = `(async () => { const L = await import("/limit-core.js");
  window.chrome = { storage: { local: { get: async () => ({ watchLimit: { on: true, min: 120 }, watchLimitDay: { day: L.limitDay(), sec: 6000 } }), set: async () => {} },
    onChanged: { addListener() {} } } };
  await import("/sidepanel/limit-settings.js"); await new Promise((r) => setTimeout(r, 200)); return document.querySelectorAll(".lim-chip").length; })()`;

// «Чистая главная» и «Клавиши на странице видео» в панели: остальные блоки спрятаны
const keysPanel = `(async () => { const s = { xKeys: { note: "Shift+KeyM", loopA: "" }, xFeedShorts: true, xFeedMin: 3, xFeedWords: "кликбейт\\nИван Иванов" };
  window.chrome = { storage: { local: { get: async () => ({ settings: s }), set: async () => {} }, onChanged: { addListener() {} } } };
  await import("/keys-core.js"); await import("/sidepanel/extra-settings.js"); await import("/sidepanel/keys-settings.js"); await new Promise((r) => setTimeout(r, 200));
  const two = [document.getElementById("keys-list").closest(".settings-block"), document.querySelector("[data-xv]").closest(".settings-block")];
  for (const b of document.querySelectorAll(".settings-block")) if (!two.includes(b)) b.style.display = "none";
  const v = document.getElementById("view-settings");
  for (let n = v; n && n.id !== "app"; n = n.parentElement) for (const x of n.parentElement.children) if (x !== n) x.style.setProperty("display", "none", "important");
  document.querySelector('[data-key="shot"]').click(); return document.querySelectorAll(".key-row").length; })()`;
const keysRoots = `["#keys-list", "[data-xv]"].map((q) => document.querySelector(q).closest(".settings-block"))`;

export const PAGES = [
  // боковая панель — вся разметка сразу (все вкладки видны)
  { key: "panel", url: "/sidepanel/stand.html", w: 420, h: 7000, wait: "window.ok === 1" },
  { key: "panel-keys", url: "/sidepanel/stand.html", w: 420, h: 1300, wait: "window.ok === 1", act: keysPanel, settle: 300, roots: keysRoots },
  // «Моя библиотека» (заглушка с вымышленным каталогом)
  { key: "lib", url: LIB + "#", w: 1200, h: 2000, wait: libReady },
  { key: "lib-queue", url: LIB + "#v=queue", w: 1200, h: 2000, wait: libReady },
  { key: "lib-digest", url: LIB + "#v=digest", w: 1200, h: 2000, wait: libReady },
  { key: "lib-stats", url: LIB + "#v=stats", w: 1200, h: 2000, wait: libReady + " && performance.now() > 2500" },
  // «Плейлисты» с выбранным плейлистом: плашка в поле поиска, «Плейлист: … ▾», строка над видео —
  // панель 360 (тёмная) и 750 (светлая), широкая библиотека; открытый список плейлистов
  { key: "lib-pl-360", url: LIB + "&panel=1#pl=P12", w: 360, h: 1400, wait: plReady, roots: "[document.querySelector('.search'), document.querySelector('.side'), document.getElementById('list-bar')]", extra: ".pl-chip" },
  { key: "lib-pl-750", url: LIB + "&panel=1&theme=light#pl=P12", w: 750, h: 1400, wait: plReady, roots: "[document.querySelector('.search'), document.querySelector('.side'), document.getElementById('list-bar')]", extra: ".pl-chip" },
  { key: "lib-pl-wide", url: LIB + "#pl=P12", w: 1440, h: 1400, wait: plReady, roots: "[document.querySelector('.search'), document.getElementById('list-bar')]", extra: ".pl-chip" },
  { key: "lib-pl-1000", url: LIB + "&theme=light#pl=P2", w: 1000, h: 1400, wait: plReady, roots: "[document.querySelector('.search'), document.querySelector('.side'), document.getElementById('list-bar')]", extra: ".pl-chip" },
  { key: "lib-pl-pop", url: LIB + "&panel=1#pl=P2", w: 360, h: 1400, wait: plReady, act: click("#pl-pick"), settle: 500, roots: "[document.getElementById('pl-pop'), document.getElementById('pl-pick')]" },
  // очередь в боковой панели: строка над видео — «27 видео · ≈ 13 ч», порядок, длина (#q-bar)
  { key: "lib-queue-bar", url: LIB + "&panel=1#v=queue", w: 400, h: 1400, wait: libReady, roots: "[document.getElementById('list-bar'), document.getElementById('q-play')]" },
  // своё меню по правому щелчку на карточке (ctxmenu.js): очередь, «Подписки» (светлая тема), выбрано несколько
  { key: "lib-ctxmenu", url: LIB + "#v=queue", w: 1200, h: 1400, wait: libReady, act: ctxMenu("#grid .card", 3), roots: "[document.getElementById('ctx-menu')]" },
  { key: "lib-subcheck", url: LIB + "&digest=1&mem=1#v=digest", w: 1200, h: 1100, wait: "document.querySelector('#digest .card') && performance.now() > 1500", act: "(document.querySelector('.sc-start').click(), new Promise((r) => setTimeout(() => { document.querySelector('[data-sc-top]').click(); setTimeout(r, 600); }, 3500)))", settle: 800, roots: "[document.getElementById('dcheck')]" },
  { key: "lib-subcheck-narrow", url: LIB + "&digest=1&mem=1#v=digest", w: 420, h: 1900, wait: "document.querySelector('#digest .card') && performance.now() > 1500", act: "(document.querySelector('.sc-start').click(), new Promise((r) => setTimeout(r, 4000)))", settle: 800, roots: "[document.getElementById('dcheck')]" },
  { key: "lib-digest-channel", url: LIB + "&digest=1#v=digest", w: 1200, h: 900, wait: "document.querySelector('#digest .card') && performance.now() > 1500", act: "(document.querySelectorAll('#d-side [data-dch]')[1].click(), new Promise((r) => setTimeout(() => { document.querySelector('[data-dtop]').click(); setTimeout(r, 600); }, 300)))", settle: 600, roots: "[document.querySelector('.d-chead'), document.getElementById('d-side')]" },
  { key: "lib-ctxmenu-digest", url: LIB + "&digest=1&theme=light#v=digest", w: 1200, h: 1400, wait: "document.querySelector('#digest .card') && performance.now() > 1500", act: ctxMenu("#digest .card", 1), roots: "[document.getElementById('ctx-menu')]" },
  { key: "lib-ctxmenu-multi", url: LIB + "&panel=1#v=queue", w: 400, h: 1400, wait: libReady + " && document.querySelectorAll('#cont .card').length > 1", act: `(async () => { ${pickTwo}; await new Promise((r) => setTimeout(r, 200)); return ${ctxMenu("#cont .card", 0)}; })()`, roots: "[document.getElementById('ctx-menu')]" },
  // полоса выбора (multi.js) — в очереди и в плейлистах
  { key: "lib-sel-queue", url: LIB + "#v=queue", w: 1200, h: 1400, wait: libReady + " && document.querySelectorAll('#cont .card').length > 1", act: pickTwo, roots: "[document.getElementById('sel-bar')]" },
  // «⋯ Ещё» в шапке: действия раздела и общие (more-menu.js)
  { key: "lib-more", url: LIB + "#v=queue", w: 1512, h: 860, wait: libReady, act: click("#more-btn"), roots: "[document.getElementById('more-menu')]" },
  { key: "lib-more-digest", url: LIB + "&digest=1#v=digest", w: 1512, h: 860, wait: "document.querySelector('#digest .card') && performance.now() > 1500", act: click("#more-btn"), roots: "[document.getElementById('more-menu')]" },
  // окна разбора очереди и резервной копии
  { key: "lib-triage", url: LIB + "#v=queue", w: 1200, h: 1400, wait: libReady, act: click("[data-act=triage]"), roots: "[document.getElementById('triage')]" },
  { key: "lib-backup", url: LIB + "#v=queue", w: 1200, h: 1400, wait: libReady, act: click("[data-bk=open]"), roots: "[document.getElementById('backup')]" },
  // она же в боковой панели: кнопка во всю ширину, галочка под ней
  { key: "lib-backup-narrow", url: LIB + "&panel=1#v=queue", w: 350, h: 4600, wait: libReady + " && document.querySelector('[data-bk=open]')", act: click("[data-bk=open]"), roots: "[document.getElementById('backup')]" },
  // «Уборка очереди»: ждём конца проверки доступности (подделка oEmbed в lib-stub.js, 5 запросов в секунду)
  { key: "lib-qtidy", url: LIB + "#v=queue", w: 1200, h: 2000, wait: libReady, act: qtidyDone, roots: "[document.getElementById('qtidy')]" },
  // она же, пока идёт проверка («Остановить»), в узком окне
  { key: "lib-qtidy-run", url: LIB.replace("?", "?odelay=600000&") + "#v=queue", w: 720, h: 2600, wait: libReady, act: click("[data-qt=open]"), settle: 1500, roots: "[document.getElementById('qtidy')]" },
  // приветственная страница «Что умеет расширение»
  { key: "welcome", url: "/welcome/welcome.html", w: 1200, h: 7000, wait: "document.querySelector('.cards .card, .cards article, .klist *') && performance.now() > 800" },
  // на широком экране корневой шрифт крупнее (clamp по ширине окна) — другие доли пикселя
  { key: "welcome-wide", url: "/welcome/welcome.html", w: 1920, h: 7000, wait: "document.querySelector('.cards .card, .cards article, .klist *') && performance.now() > 800" },
  // колонка очереди на странице YouTube и подборка «Что дальше» поверх плеера
  { key: "queue", url: "/watch?v=vid00000000&stand=queue", w: 1440, h: 1200, wait: roboto + " && document.getElementById('secondary-inner').childElementCount && performance.now() > 1200" },
  // окна расширения на странице YouTube
  { key: "yt-menu", url: "/watch?v=dQw4w9WgXcQ", w: 1280, h: 900, wait: ytReady, act: "__stand.menu()" },
  { key: "yt-toast", url: "/watch?v=dQw4w9WgXcQ", w: 1280, h: 900, wait: ytReady, act: "__stand.toast()", extra: ".ytcs-toast" },
  { key: "yt-preview", url: "/watch?v=dQw4w9WgXcQ", w: 1280, h: 900, wait: ytReady, act: "__stand.preview()", settle: 1200, roots: shadow("ytcs-preview") },
  { key: "yt-clip", url: "/watch?v=dQw4w9WgXcQ", w: 1280, h: 900, wait: ytReady, act: "__stand.clip()", settle: 1200, roots: shadow("ytcs-clip") },
  { key: "yt-pltoast", url: "/watch?v=dQw4w9WgXcQ", w: 1280, h: 900, wait: ytReady, act: "__stand.plToast()", settle: 900, extra: "#ytcs-pl-toast" },
  { key: "yt-playlists", url: "/watch?v=dQw4w9WgXcQ", w: 1280, h: 900, wait: ytReady, act: "__stand.playlists()", settle: 1200, roots: shadow("ytcs-playlists") },
  { key: "yt-playlists-tune", url: "/watch?v=dQw4w9WgXcQ", w: 1280, h: 900, wait: ytReady, act: "(__stand.playlists(), setTimeout(() => document.getElementById('ytcs-playlists').shadowRoot.querySelector('.tune').click(), 900))", settle: 1600, roots: shadow("ytcs-playlists") },
  // плашки поверх плеера: «Вы остановились на 2:30 · Продолжить» и затухание таймера сна
  { key: "yt-resume", url: "/watch?v=dQw4w9WgXcQ&resume=1", w: 1280, h: 900, wait: ytReady + " && document.getElementById('ytcs-resume-offer')", settle: 700, roots: shadow("ytcs-resume-offer") },
  // мягкий лимит: плашка «Сегодня уже 2 ч на YouTube», карточка в «Статистике», блок в настройках панели
  { key: "yt-limit", url: "/watch?v=dQw4w9WgXcQ", w: 1280, h: 900, wait: ytReady, act: "__ytcsLimit.show('2 ч')", settle: 700, roots: shadow("ytcs-limit-notice") },
  { key: "yt-limit-narrow", url: "/watch?v=dQw4w9WgXcQ", w: 560, h: 900, wait: ytReady, act: "(document.getElementById('movie_player').style.width = '520px', __ytcsLimit.show('2 ч 15 мин'))", settle: 700, roots: shadow("ytcs-limit-notice") },
  { key: "lib-limit", url: LIB + "&limit=1#v=stats", w: 1200, h: 1400, wait: libReady + " && document.querySelector('#st-limit .st-limit')", roots: "[document.getElementById('st-limit')]" },
  { key: "lib-watched", url: LIB + "&limit=1#v=stats", w: 1200, h: 2300, wait: libReady + " && document.querySelector('.st-watched li')", act: "document.querySelector('.st-watched').scrollIntoView()", settle: 600, roots: "[document.querySelector('.st-watched')]" },
  { key: "lib-watched-narrow", url: LIB + "&limit=1#v=stats", w: 420, h: 4200, wait: libReady + " && document.querySelector('.st-watched li')", act: "document.querySelector('.st-watched').scrollIntoView()", settle: 600, roots: "[document.querySelector('.st-watched')]" },
  { key: "lib-limit-narrow", url: LIB + "&limit=over#v=stats", w: 420, h: 1600, wait: libReady + " && document.querySelector('#st-limit .st-limit')", roots: "[document.getElementById('st-limit')]" },
  { key: "panel-limit", url: "/sidepanel/stand.html", w: 420, h: 7000, wait: "window.ok === 1", act: limitPanel, settle: 300, roots: "[document.querySelector('.lim-block')]" },
  // громкость по каналам: плашка «Громкость 150 % для канала «…» · Сбросить» и экран меню «Плеер ›»
  { key: "yt-volume", url: "/watch?v=dQw4w9WgXcQ&volume=1", w: 1280, h: 900, wait: ytReady + " && document.getElementById('ytcs-volume-notice')", settle: 700, roots: shadow("ytcs-volume-notice") },
  { key: "yt-menu-player", url: "/watch?v=dQw4w9WgXcQ&volume=1", w: 1280, h: 900, wait: ytReady + " && document.getElementById('ytcs-volume-notice')", act: "__stand.playerPane()", settle: 900, roots: "[document.querySelector('.ytcs-menu')]" },
  // пропуск вступлений: «Вступление пропущено · Вернуть», предложение запомнить и экран «Плеер ›»
  { key: "yt-intro", url: "/watch?v=dQw4w9WgXcQ&intro=1", w: 1280, h: 900, wait: ytReady + " && document.getElementById('ytcs-intro-notice')", act: "__ytcsIntro.show('skipped')", settle: 700, roots: shadow("ytcs-intro-notice") },
  { key: "yt-intro-marked", url: "/watch?v=dQw4w9WgXcQ&intro=1", w: 1280, h: 900, wait: ytReady + " && document.getElementById('ytcs-intro-notice')", act: "__ytcsIntro.mark()", settle: 700, roots: shadow("ytcs-intro-notice") },
  { key: "yt-intro-offer", url: "/watch?v=dQw4w9WgXcQ&intro=offer", w: 1280, h: 900, wait: ytReady, act: "__stand.introSeek()", settle: 2400, roots: shadow("ytcs-intro-notice") },
  { key: "yt-intro-offer-narrow", url: "/watch?v=dQw4w9WgXcQ&intro=offer", w: 560, h: 900, wait: ytReady, act: "(document.getElementById('movie_player').style.width = '520px', __stand.introSeek())", settle: 2400, roots: shadow("ytcs-intro-notice") },
  { key: "yt-menu-intro", url: "/watch?v=dQw4w9WgXcQ&intro=1", w: 1280, h: 900, wait: ytReady + " && document.getElementById('ytcs-intro-notice')", act: "__stand.playerPane().then(() => { const m = document.querySelector('.ytcs-menu'); m.scrollTop = m.scrollHeight; })", settle: 900, roots: "[document.querySelector('.ytcs-menu')]" },
  // списки каналов со скоростью и громкостью в настройках панели
  { key: "panel-lists", url: "/sidepanel/stand.html?lists=1", w: 420, h: 7000, wait: "window.ok === 1", roots: "[document.getElementById('cs-list'), document.getElementById('cv-list')]" },
  { key: "yt-sleep", url: "/watch?v=dQw4w9WgXcQ&sleep=fade", w: 1280, h: 900, wait: ytReady, act: "__ytcsSleep.set('end')", settle: 900, roots: shadow("ytcs-sleep-notice") },
  // «Двойные субтитры»: плашка над полосой прогресса — одна строка (замер) и две (оригинал + перевод)
  { key: "yt-dualsubs", url: "/watch?v=dQw4w9WgXcQ&dual=1", w: 1280, h: 900, wait: ytReady + " && document.getElementById('ytcs-dualsubs')?.shadowRoot?.querySelector('.box:not([hidden])')", settle: 600, roots: shadow("ytcs-dualsubs"), extra: ".box" },
  { key: "yt-dualsubs-2", url: "/watch?v=dQw4w9WgXcQ&dual=2", w: 1280, h: 900, wait: ytReady + " && document.getElementById('ytcs-dualsubs')?.shadowRoot?.querySelector('.box:not([hidden]) .t:not(:empty)')", settle: 600, roots: shadow("ytcs-dualsubs"), extra: ".box" },
  // заметки с таймкодами (notes.js): поле поверх плеера и плашка «Заметка сохранена»
  { key: "yt-note", url: "/watch?v=dQw4w9WgXcQ&notes=1", w: 1280, h: 900, wait: ytReady + " && document.getElementById('ytcs-note-marks')", act: "__stand.note()", settle: 900, roots: shadow("ytcs-note-editor") },
  // поле заметки при «Двойных субтитрах» — над строкой перевода, а не поверх неё
  { key: "yt-comments", url: "/watch?v=dQw4w9WgXcQ&comments=1", w: 1280, h: 1100, wait: ytReady + " && performance.now() > 3000", act: "(document.querySelector('.ytp-progress-bar-container').dispatchEvent(new PointerEvent('pointerover', { bubbles: true })), document.querySelector('.ytcs-tr')?.click(), new Promise((r) => setTimeout(() => { document.querySelector('#ytcs-note-marks')?.shadowRoot.querySelectorAll('.d')[1]?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); r(); }, 900)))", settle: 500, roots: "[document.querySelector('ytd-comments')]" },
  { key: "yt-note-dual", url: "/watch?v=dQw4w9WgXcQ&notes=1&dual=2", w: 1280, h: 900, wait: ytReady + " && document.getElementById('ytcs-note-marks') && document.getElementById('ytcs-dualsubs')?.shadowRoot?.querySelector('.box:not([hidden]) .t:not(:empty)')", act: "__stand.note()", settle: 900, roots: shadow("ytcs-note-editor") },
  // «Снимок кадра» (frame-shot.js): «Кадр 1:01 скопирован · Сохранить», узкий плеер с отказом буфера
  // (плашка переносится карточкой) и экран меню «Видео и превью ›» с новым пунктом
  { key: "yt-frame", url: "/watch?v=dQw4w9WgXcQ&frame=1", w: 1280, h: 900, wait: ytReady + " && window.__ytcsFrameShot", act: "__stand.frame()", settle: 900, roots: shadow("ytcs-frame-notice") },
  { key: "yt-frame-narrow", url: "/watch?v=dQw4w9WgXcQ&frame=nocopy", w: 560, h: 900, wait: ytReady + " && window.__ytcsFrameShot", act: "(document.getElementById('movie_player').style.width = '420px', __stand.frame())", settle: 900, roots: shadow("ytcs-frame-notice") },
  { key: "yt-frame-wait", url: "/watch?v=dQw4w9WgXcQ&frame=wait", w: 1280, h: 900, wait: ytReady + " && window.__ytcsFrameShot", act: "__stand.frame()", settle: 900, roots: shadow("ytcs-frame-notice"), extra: ".n" },
  { key: "yt-menu-video", url: "/watch?v=dQw4w9WgXcQ&frame=1", w: 1280, h: 900, wait: ytReady + " && window.__ytcsFrameShot", act: "__stand.videoPane()", settle: 900, roots: "[document.querySelector('.ytcs-menu')]" },
  { key: "yt-menu-tune", url: "/watch?v=dQw4w9WgXcQ", w: 1280, h: 900, wait: ytReady, act: "__stand.tunePane()", settle: 900, roots: "[document.querySelector('.ytcs-menu')]" },
  { key: "yt-menu-many", url: "/watch?v=dQw4w9WgXcQ", w: 1280, h: 900, wait: ytReady, act: "__stand.tunePane(true)", settle: 900, roots: "[document.querySelector('.ytcs-menu')]" },
  // встроенный плеер «Моей библиотеки» (новая разметка YouTube, stands/embed.html): кнопка расширения
  // в строке сверху справа, меню раскрывается вниз — первый экран и «Плеер ›»; в узкой библиотеке тоже
  { key: "yt-embed-menu", url: "/embed/dQw4w9WgXcQ", w: 988, h: 556, wait: embedReady, act: "__stand.menu()", settle: 900, roots: "[document.querySelector('.ytcs-menu'), document.querySelector('.ytcs-btn')]" },
  { key: "yt-embed-player", url: "/embed/dQw4w9WgXcQ?volume=1", w: 988, h: 556, wait: embedReady, act: "__stand.playerPane()", settle: 900, roots: "[document.querySelector('.ytcs-menu')]" },
  { key: "yt-embed-narrow", url: "/embed/dQw4w9WgXcQ", w: 560, h: 315, wait: embedReady, act: "__stand.playerPane()", settle: 900, roots: "[document.querySelector('.ytcs-menu')]" },
  // поле заметки во встроенном плеере — в слое над панелью управления (нажатия доходят)
  { key: "yt-embed-note", url: "/embed/dQw4w9WgXcQ?notes=1", w: 988, h: 556, wait: embedReady, act: "__stand.note()", settle: 900, roots: shadow("ytcs-note-editor") },
  // «Поиск по речи» (speech.js): поле и места с таймкодами, плашка «не загрузились · Ещё раз», узкий плеер
  { key: "yt-speech", url: "/watch?v=dQw4w9WgXcQ", w: 1280, h: 900, wait: ytReady, act: "__stand.speech('дом')", settle: 900, roots: shadow("ytcs-speech"), extra: ".tc" },
  { key: "yt-speech-error", url: "/watch?v=dQw4w9WgXcQ", w: 1280, h: 900, wait: ytReady, act: "__stand.speech('', 'error')", settle: 1200, roots: shadow("ytcs-speech") },
  { key: "yt-speech-narrow", url: "/watch?v=dQw4w9WgXcQ", w: 560, h: 900, wait: ytReady, act: "(document.getElementById('movie_player').style.width = '520px', document.getElementById('movie_player').style.height = '293px', __stand.speech('дом'))", settle: 900, roots: shadow("ytcs-speech"), extra: ".tc" },
  // «Перевод слова» (lookup.js): фразы и карточка у слова; несколько слов; не загрузилось; узкий и низкий плеер
  { key: "yt-lookup", url: "/watch?v=dQw4w9WgXcQ", w: 1280, h: 900, wait: ytReady, act: "__stand.lookup('3')", settle: 900, roots: shadow("ytcs-lookup"), extra: ".tc" },
  { key: "yt-lookup-pick", url: "/watch?v=dQw4w9WgXcQ", w: 1920, h: 1080, wait: ytReady, act: "__stand.lookup('3-4', 'early')", settle: 900, roots: shadow("ytcs-lookup"), extra: ".tc" },
  { key: "yt-lookup-error", url: "/watch?v=dQw4w9WgXcQ", w: 1280, h: 900, wait: ytReady, act: "__stand.lookup('', 'error')", settle: 900, roots: shadow("ytcs-lookup") },
  { key: "yt-lookup-msg", url: "/watch?v=dQw4w9WgXcQ", w: 1280, h: 900, wait: ytReady, act: "__stand.lookup('3', 'msg')", settle: 900, roots: shadow("ytcs-lookup") },
  { key: "yt-lookup-exact", url: "/watch?v=dQw4w9WgXcQ", w: 1280, h: 900, wait: ytReady, act: "__stand.lookup('3', 'exact')", settle: 1200, roots: shadow("ytcs-lookup"), extra: ".tc" },
  { key: "yt-lookup-limit", url: "/watch?v=dQw4w9WgXcQ", w: 1280, h: 900, wait: ytReady, act: "__stand.lookup('3', 'limit')", settle: 1200, roots: shadow("ytcs-lookup"), extra: ".tc" },
  { key: "yt-lookup-wait", url: "/watch?v=dQw4w9WgXcQ", w: 1280, h: 900, wait: ytReady, act: "__stand.lookup('3', 'wait')", settle: 1200, roots: shadow("ytcs-lookup"), extra: ".tc" },
  { key: "yt-lookup-narrow", url: "/watch?v=dQw4w9WgXcQ", w: 560, h: 900, wait: ytReady, act: "(document.getElementById('movie_player').style.width = '520px', document.getElementById('movie_player').style.height = '293px', __stand.lookup('3'))", settle: 900, roots: shadow("ytcs-lookup"), extra: ".tc" },
  // повтор отрезка A–B (abloop.js): плашка «Повтор 1:23–1:41 · Снять», «Начало 1:23 · конец — B»,
  // узкий плеер и меню с раскрытым пунктом «Повтор отрезка» (A / B / «Снять»)
  { key: "yt-abloop", url: "/watch?v=dQw4w9WgXcQ", w: 1280, h: 900, wait: ytReady, act: "__stand.ab(83, 101)", settle: 900, roots: shadow("ytcs-abloop-notice") },
  { key: "yt-abloop-a", url: "/watch?v=dQw4w9WgXcQ", w: 1280, h: 900, wait: ytReady, act: "__stand.ab(83, null)", settle: 900, roots: shadow("ytcs-abloop-notice") },
  { key: "yt-abloop-narrow", url: "/watch?v=dQw4w9WgXcQ", w: 560, h: 900, wait: ytReady, act: "(document.getElementById('movie_player').style.width = '400px', __stand.ab(83, null))", settle: 900, roots: shadow("ytcs-abloop-notice") },
  // своё меню по правому щелчку (ctxmenu.js): карточка справа (тёмная и светлая тема), таймкод в описании,
  // плеер (вместо меню YouTube), узкое окно (строки крупнее), встроенный плеер «Моей библиотеки»
  { key: "yt-ctx-card", url: "/watch?v=dQw4w9WgXcQ&ctx=1", w: 1300, h: 900, wait: ctxReady, act: "__stand.ctx('#secondary yt-lockup-view-model:nth-child(2) yt-thumbnail-view-model')", settle: 500, roots: shadow("ytcs-ctxmenu") },
  { key: "yt-ctx-card-light", url: "/watch?v=dQw4w9WgXcQ&ctx=1&light=1", w: 1300, h: 900, wait: ctxReady, act: "__stand.ctx('#secondary yt-lockup-view-model yt-thumbnail-view-model')", settle: 500, roots: shadow("ytcs-ctxmenu") },
  { key: "yt-ctx-link", url: "/watch?v=dQw4w9WgXcQ&ctx=1", w: 1300, h: 900, wait: ctxReady, act: "__stand.ctx('#description a', 12, 10)", settle: 500, roots: shadow("ytcs-ctxmenu") },
  { key: "yt-ctx-player", url: "/watch?v=dQw4w9WgXcQ&ctx=1", w: 1300, h: 900, wait: ctxReady, act: "__stand.ctx('#movie_player', 420, 90)", settle: 500, roots: shadow("ytcs-ctxmenu") },
  { key: "yt-ctx-narrow", url: "/watch?v=dQw4w9WgXcQ&ctx=1&light=1", w: 400, h: 1100, wait: ctxReady, act: "(document.getElementById('movie_player').style.width = '368px', document.getElementById('movie_player').style.height = '207px', __stand.ctx('#secondary yt-lockup-view-model:nth-child(3) yt-thumbnail-view-model', 140, 40))", settle: 500, roots: shadow("ytcs-ctxmenu") },
  { key: "yt-embed-ctx", url: "/embed/dQw4w9WgXcQ", w: 988, h: 556, wait: embedReady, act: "__stand.ctx('#player-controls', 300, 110)", settle: 600, roots: shadow("ytcs-ctxmenu") },
  { key: "yt-menu-tools", url: "/watch?v=dQw4w9WgXcQ", w: 1280, h: 900, wait: ytReady, act: "(__stand.menu(), document.querySelector('.ytcs-menu [data-pane-open=tools]').click())", settle: 900, roots: "[document.querySelector('.ytcs-menu')]" },
  { key: "yt-menu-ab", url: "/watch?v=dQw4w9WgXcQ", w: 1280, h: 900, wait: ytReady, act: "__stand.abMenu()", settle: 900, roots: "[document.querySelector('.ytcs-menu')]" },
  // «Моя библиотека» → «Заметки» и заметки под встроенным плеером (notes-view.js)
  { key: "lib-notes", url: LIB.replace("?", "?notes=1&tg=1&") + "#notes", w: 1200, h: 2000, wait: "document.querySelector('.nt-card') && performance.now() > 1500", roots: "[document.getElementById('notes')]" },
  // правка заметки (поле и кнопки в строке) и плашка «Заметка удалена · Вернуть»
  { key: "lib-notes-edit", url: LIB.replace("?", "?notes=1&tg=1&") + "#notes", w: 1200, h: 1600, wait: "document.querySelector('.nt-card') && performance.now() > 1500", act: `(async () => { document.querySelectorAll(".nt-row [data-nt=del]")[1].click(); await new Promise((r) => setTimeout(r, 300)); document.querySelector(".nt-row [data-nt=edit]").click(); })()`, settle: 900, roots: "[document.querySelector('.nt-card'), document.getElementById('nt-toast')]" },
  { key: "lib-notes-watch", url: LIB.replace("?", "?notes=1&tg=1&") + "#notes", w: 1200, h: 1600, wait: "document.querySelector('.nt-card') && performance.now() > 1500", act: click(".nt-row a.nt-tc"), settle: 1200, roots: "[document.getElementById('w-notes')]" },
  // «Только звук» (audioonly.js): обложка вместо видео и плашка «Только звук для канала · Показать видео»;
  // с субтитрами — крупная текущая фраза; в узком плеере плашка без подписи, обложки нет
  { key: "yt-audio", url: "/watch?v=dQw4w9WgXcQ&audio=1", w: 1280, h: 900, wait: ytReady + " && document.getElementById('ytcs-audio-only')?.hidden === false", settle: 700, roots: shadow("ytcs-audio-only") },
  { key: "yt-audio-say", url: "/watch?v=dQw4w9WgXcQ&audio=2", w: 1280, h: 900, wait: ytReady + " && document.getElementById('ytcs-audio-only')?.hidden === false", settle: 700, roots: shadow("ytcs-audio-only") },
  { key: "yt-audio-narrow", url: "/watch?v=dQw4w9WgXcQ&audio=2", w: 460, h: 900, wait: ytReady + " && document.getElementById('ytcs-audio-only')?.hidden === false", act: "document.getElementById('movie_player').style.cssText = 'width: 400px; height: 225px'", settle: 900, roots: shadow("ytcs-audio-only") },
];
