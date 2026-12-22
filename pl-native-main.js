"use strict";

// Помощник окна YouTube «Выберите плейлист» (pl-native.js). Номер плейлиста у строки и видео, для
// которого окно открыто, лежат в данных элементов — их видно только из мира страницы. По событию
// "ytcs-plq:1" от окна подписывает их атрибутами. Ничего не запрашивает и не нажимает.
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
})();
