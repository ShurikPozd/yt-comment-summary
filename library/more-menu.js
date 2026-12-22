// «⋯ Ещё» в шапке «Моей библиотеки» — всё редкое в одном месте, всегда на виду: шапка не
// уезжает при прокрутке. Сверху — действия открытого раздела, ниже — общие. Раньше они
// лежали в самом низу колонки, под плейлистами и видео.
// Своих механизмов здесь нет: пункты несут те же метки (data-qt, data-act, data-dact,
// data-td, data-bk, data-welcome, #where), что и прежние кнопки, их слушают свои модули.
//   - Esc, щелчок мимо, выбор пункта — закрыть (переключатели меню не закрывают); ↑/↓, Home/End — по пунктам;
//   - «Очистить очередь» спрашивает вторым нажатием — меню при первом остаётся открытым.

import { icon } from "../sidepanel/icons.js";
import { $, EMBED, state } from "./state.js";

const btn = $("#more-btn");
const box = $("#more-menu");
const row = (attrs, ic, label, title = "", cls = "") =>
  `<button type="button" role="menuitem" class="ctx-item ${cls}" ${attrs}${title ? ` title="${title}"` : ""}>${icon(ic, { size: 18 })}<span>${label}</span></button>`;

box.innerHTML = `
  <div class="mm-group">
    ${row('data-qt="open"', "sparkles", "Уборка очереди", "Недоступные, дубли, почти досмотренное и давно лежащее — найти и убрать разом", "queue-only mm-q")}
    ${row('data-more="qset"', "settings", "Как работает очередь", "Убирать досмотренное, следующее — само, что предлагать в конце", "queue-only mm-qset")}
    ${row('data-act="qclear"', "close", "Очистить очередь", "", "queue-only mm-q danger")}
    ${row('data-dact="check"', "search", "Проверить подписки", "Кто давно ничего не выпускал и какие каналы похожи на перепроданные", "digest-only sc-start")}
    ${row('data-more="dgrp" aria-checked="false"', "library", "Группировать по каналам", "", "digest-only mm-dnarrow").replace('"menuitem"', '"menuitemcheckbox"')}
    ${row('data-more="dshorts" aria-checked="false"', "eye", "Скрывать Shorts", "", "digest-only mm-dnarrow").replace('"menuitem"', '"menuitemcheckbox"')}
  </div>
  <div class="mm-group">
    ${EMBED ? row('data-more="stats"', "chart", "Статистика", "Сколько смотрели и сколько сэкономили") : ""}
    ${row('data-td="open"', "library", "Порядок в плейлистах", "Удалённые видео, повторы, видео во многих плейлистах")}
    ${row('data-bk="open"', "file", "Резервная копия и обмен", "Очередь, настройки и плейлисты — в файл и в Telegram; одна очередь на всех компьютерах")}
  </div>
  <div class="mm-group">
    ${EMBED ? "" : row('id="welcome-btn" data-welcome', "help", "Что умеет расширение", "Все возможности, клавиши и что нового", "welcome-btn")}
    ${row('id="where"', EMBED ? "external" : "panel", EMBED ? "Открыть во вкладке" : "Открыть в боковой панели", EMBED ? "Развернуть во вкладку (и открывать так дальше)" : "")}
  </div>`;

let armed = 0; // когда нажали «Очистить очередь» в первый раз
const items = () => [...box.querySelectorAll(".ctx-item")].filter((x) => x.getClientRects().length);

// пункты очереди: пустую очередь убирать и чистить незачем; подпись «Точно очистить?» — обратно
export function syncMore() {
  const empty = !state.queue?.length;
  for (const b of box.querySelectorAll(".mm-q")) b.hidden = empty;
  // пока ждём подтверждения, «Точно очистить?» не прячем — иначе следующий щелчок очистил бы молча
  if (Date.now() - armed > 4000) box.querySelector("[data-act=qclear]").innerHTML = `${icon("close", { size: 18 })}<span>Очистить очередь</span>`;
}

// «Подписки»: переключатели в меню повторяют переключатели раздела (в узком окне самих переключателей нет)
const byChannel = () => document.querySelector('#d-grp [data-dgrp="channel"]');
function syncDigest() {
  const grp = box.querySelector("[data-more=dgrp]");
  grp.setAttribute("aria-checked", byChannel().getAttribute("aria-checked"));
  grp.disabled = byChannel().disabled; // открыт один канал — группировать нечего
  box.querySelector("[data-more=dshorts]").setAttribute("aria-checked", String($("#d-shorts").value === "hide"));
}

export function closeMore(focus = false) {
  if (box.hidden) return;
  box.hidden = true;
  btn.setAttribute("aria-expanded", "false");
  if (focus) btn.focus({ preventScroll: true });
}

function openMore() {
  syncMore();
  syncDigest();
  box.hidden = false;
  btn.setAttribute("aria-expanded", "true");
  items()[0]?.focus({ preventScroll: true });
}

btn.addEventListener("click", () => (box.hidden ? openMore() : closeMore()));
addEventListener("blur", () => closeMore()); // в панели щелчок мимо приходит в другую рамку
document.addEventListener("pointerdown", (e) => !e.target.closest?.("#more-menu, #more-btn") && closeMore(), true);
document.addEventListener(
  "keydown",
  (e) => {
    if (box.hidden) return;
    const list = items();
    const i = list.indexOf(document.activeElement);
    const to = { ArrowDown: (i + 1) % list.length, ArrowUp: (i <= 0 ? list.length : i) - 1, Home: 0, End: list.length - 1 }[e.key];
    if (e.key === "Escape") closeMore(true);
    else if (to != null) list[to]?.focus();
    else {
      if (e.key === "Tab") closeMore();
      return;
    }
    e.preventDefault();
    e.stopPropagation(); // Esc и стрелки сейчас — меню, а не списку под ним
  },
  true
);

// окна «Порядок…», «Резервная копия» и «Уборка» рисуются над списком видео: открыта статистика,
// заметки или плеер — сначала выходим к списку, а «Порядок…» живёт в «Плейлистах».
// Слушаем на погружении — раньше, чем сработает сам пункт.
box.addEventListener(
  "click",
  (e) => {
    const it = e.target.closest(".ctx-item");
    if (!it || it.matches("[data-more=stats], [data-welcome], #where, [data-act=qclear], [data-more^=d]")) return;
    const view = it.matches("[data-td]") ? "lib" : state.view;
    const { stats, notes } = document.body.dataset;
    if (stats || notes || view !== state.view || !$("#watch").hidden) {
      const tab = document.querySelector(`.views [data-view="${view}"]`);
      if (view === state.view && !$("#watch").hidden) void import("./watch.js").then((m) => m.closeWatch());
      tab?.click();
    }
  },
  true
);
box.addEventListener("click", (e) => {
  const it = e.target.closest(".ctx-item");
  if (!it) return;
  if (it.dataset.act === "qclear" && Date.now() - armed > 4000) return void (armed = Date.now()); // ждём подтверждения
  armed = 0;
  if (it.dataset.dact === "check") void import("./channels-check.js").then((m) => m.openCheck());
  if (it.dataset.more === "dgrp") (it.getAttribute("aria-checked") === "true" ? document.querySelector('#d-grp [data-dgrp="day"]') : byChannel()).click();
  if (it.dataset.more === "dshorts") {
    $("#d-shorts").value = it.getAttribute("aria-checked") === "true" ? "shelf" : "hide";
    $("#d-shorts").dispatchEvent(new Event("change"));
  }
  if (it.matches('[role="menuitemcheckbox"]')) return syncDigest(); // меню не закрываем — видно, что переключилось
  if (it.dataset.more === "stats") $("#st-tab").click();
  if (it.dataset.more === "qset") {
    // узкое окно: настройки очереди не стоят перед видео — показываются отсюда
    document.body.classList.add("qset-on");
    const d = $("#q-side .q-set");
    if (d) (d.open = true), d.scrollIntoView({ block: "center", behavior: "smooth" });
  }
  setTimeout(closeMore, 0); // сначала сработает сам пункт
});
// свернули настройки очереди — в узком окне они снова только в меню
document.addEventListener("toggle", (e) => e.target.classList?.contains("q-set") && !e.target.open && document.body.classList.remove("qset-on"), true);
