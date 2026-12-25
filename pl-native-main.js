"use strict";

// Помощник окна YouTube «Выберите плейлист» (pl-native.js). Номер плейлиста у строки и видео, для
// которого окно открыто, лежат в данных элементов — их видно только из мира страницы. По событию
// "ytcs-plq:1" от окна подписывает их атрибутами. Сам ничего не запрашивает и не сохраняет.
//
// Ещё — окно не закрывается после выбора: видео часто кладут сразу в несколько плейлистов.
//  - closeSheet сразу после щелчка по строке пропускаем (Esc, щелчок мимо и «Новый» закрывают как раньше);
//  - отметку YouTube переключает сам, если у строки есть своя команда, — в ответе get_panel
//    добавляем пустую. Без неё галочка осталась бы прежней, а второй щелчок снова добавлял бы.
(() => {
  const EV = "ytcs-plq:1";
  if (window[`__ytcsPlqMain:${EV}`]) return;
  window[`__ytcsPlqMain:${EV}`] = true;

  // «Добавить» и «убрать» — две стороны одной строки; номера в обеих одинаковые.
  // У Shorts номера плейлиста нет (feedbackEndpoint) — только видео; плейлист узнают по названию.
  function edit(item) {
    for (const side of [item.data?.defaultListItem, item.data?.toggledListItem]) {
      const tap = side?.listItemViewModel?.rendererContext?.commandContext?.onTap;
      for (const c of [tap, ...(tap?.parallelCommand?.commands || []), ...(tap?.serialCommand?.commands || [])]) {
        const short = c?.innertubeCommand?.feedbackEndpoint?.contentId;
        if (short) return { pl: "", video: String(short) };
        const e = c?.innertubeCommand?.playlistEditEndpoint;
        if (!e?.playlistId) continue;
        const a = e.actions?.[0] || {};
        return { pl: String(e.playlistId), video: String(a.addedVideoId || a.removedVideoId || "") };
      }
    }
    return null;
  }

  document.addEventListener(EV, (ev) => {
    const sheet = ev.target;
    if (!(sheet instanceof Element)) return;
    let video = "";
    for (const it of sheet.querySelectorAll("toggleable-list-item-view-model")) {
      let e = null;
      try {
        e = edit(it);
      } catch {} // YouTube поменял данные — окно просто останется без «Подходит»
      if (e?.pl) it.setAttribute("data-ytcs-pl", e.pl);
      else it.removeAttribute("data-ytcs-pl");
      video ||= e?.video || "";
    }
    sheet.setAttribute("data-ytcs-video", video);
  });

  // ---------- окно остаётся открытым ----------
  const ROW = "toggleable-list-item-view-model";
  let keepTill = 0;
  let row = null; // строка, по которой щёлкнули
  let armed = false; // строкам дали свою команду
  let quiet = false;

  function patchClose() {
    for (const box of document.querySelectorAll("ytd-popup-container")) {
      const c = box.polymerController || box.inst;
      if (typeof c?.closeSheet !== "function" || c.closeSheet.ytcs) continue;
      const orig = c.closeSheet;
      c.closeSheet = function (...a) {
        if (performance.now() < keepTill) return;
        return orig.apply(this, a);
      };
      c.closeSheet.ytcs = true;
    }
  }
  const closes = (it) => JSON.stringify(it?.defaultListItem?.listItemViewModel?.rendererContext?.commandContext?.onTap || "").includes('"hideSheetCommand"');

  window.addEventListener(
    "click",
    (e) => {
      if (quiet) return;
      const it = e.target instanceof Element ? e.target.closest(ROW) : null;
      // строки плейлистов — с обложкой; отметку переключать не научили — пусть закрывается, как у YouTube
      const ours = armed && Boolean(it?.querySelector("yt-collection-thumbnail-view-model"));
      row = ours ? it : null;
      keepTill = ours ? performance.now() + 1000 : 0;
      if (ours) patchClose();
    },
    true
  );

  /** Команда-пустышка строкам, которые закрывают окно (совсем пустой список YouTube отбрасывает). → сколько поправили. */
  function arm(o) {
    let n = 0;
    if (!o || typeof o !== "object") return n;
    const it = o.toggleableListItemViewModel;
    if (it && closes(it) && !it.rendererContext?.commandContext?.onTap) {
      it.rendererContext = { ...it.rendererContext, commandContext: { ...it.rendererContext?.commandContext, onTap: { serialCommand: { commands: [{}] } } } };
      n++;
    }
    for (const k in o) n += arm(o[k]);
    return n;
  }
  async function panel(r) {
    try {
      if (!r.ok) return r;
      const t = await r.clone().text();
      if (!t.includes('"toggleableListItemViewModel"')) return r;
      const d = JSON.parse(t);
      if (!arm(d)) return r;
      armed = true;
      return new Response(JSON.stringify(d), { status: r.status, statusText: r.statusText, headers: r.headers });
    } catch {
      return r;
    }
  }
  // не сохранилось — возвращаем отметку: щелчок по самой строке переключает только её
  function check(p, it) {
    const back = () => {
      quiet = true;
      it.dispatchEvent(new MouseEvent("click", { bubbles: false }));
      quiet = false;
    };
    p.then(async (r) => {
      const d = r.ok ? await r.clone().json().catch(() => null) : null;
      if (!r.ok || d?.status === "STATUS_FAILED") back();
    }, back);
  }
  const fetch0 = window.fetch;
  window.fetch = function (...a) {
    const p = fetch0.apply(this, a);
    const url = String(a[0]?.url || a[0] || "");
    if (url.includes("/youtubei/v1/get_panel")) return p.then(panel);
    if (row && /\/youtubei\/v1\/(?:browse\/edit_playlist|feedback)\b/.test(url)) {
      check(p, row);
      row = null;
    }
    return p;
  };
})();
