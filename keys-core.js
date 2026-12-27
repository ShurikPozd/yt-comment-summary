"use strict";

// Свои горячие клавиши — чистая логика: какие действия можно переназначить, как записать
// сочетание («Shift+KeyC»), как его показать и что делать с нажатием. Настройка —
// settings.xKeys = { действие: сочетание | "" (выключено) }. Проверяется в tests/run.mjs.
(() => {
  if (globalThis.__ytcsKeysCore) return;

  // [действие, название, клавиши по умолчанию]
  const ACTIONS = [
    ["next", "Следующее видео очереди", "BracketRight"],
    ["prev", "Предыдущее видео очереди", "BracketLeft"],
    ["done", "Досмотрел — убрать из очереди", "Shift+BracketRight"],
    ["note", "Заметка к этому моменту", "KeyN"],
    ["speech", "Поиск по речи", "Ctrl+Shift+KeyF"],
    ["word", "Перевод слова из речи", "KeyQ"],
    ["shot", "Снимок кадра", "Shift+KeyS"],
    ["loopA", "Повтор отрезка: начало", "KeyA"],
    ["loopB", "Повтор отрезка: конец", "KeyB"],
    ["dual", "Двойные субтитры", "Shift+KeyC"],
    ["audio", "Только звук", "Shift+KeyV"],
    ["intro", "Вступление до сюда", "Shift+KeyI"],
  ];
  const MODS = ["Ctrl", "Alt", "Shift", "Meta"];
  const MOD_CODE = /^(?:Control|Shift|Alt|Meta|OS)(?:Left|Right)?$|^CapsLock$|^$/;

  function comboOf(e) {
    if (!e.code || MOD_CODE.test(e.code)) return "";
    return [e.ctrlKey && "Ctrl", e.altKey && "Alt", e.shiftKey && "Shift", e.metaKey && "Meta", e.code].filter(Boolean).join("+");
  }
  function parse(combo) {
    const p = String(combo).split("+");
    const has = (m) => p.includes(m);
    return { code: p[p.length - 1], ctrlKey: has("Ctrl"), altKey: has("Alt"), shiftKey: has("Shift"), metaKey: has("Meta") };
  }
  const META = /^Mac/.test(globalThis.navigator?.platform || "") ? "⌘" : "Win";
  const NAMES = {
    BracketRight: "]", BracketLeft: "[", Semicolon: ";", Quote: "'", Comma: ",", Period: ".", Slash: "/", Backslash: "\\", Backquote: "`", Minus: "-", Equal: "=",
    ArrowLeft: "←", ArrowRight: "→", ArrowUp: "↑", ArrowDown: "↓", Space: "Пробел", Escape: "Esc", PageUp: "PgUp", PageDown: "PgDn",
  };
  // «Shift+KeyC» → ["Shift", "C"]
  function parts(combo) {
    if (!combo) return [];
    return String(combo)
      .split("+")
      .map((x) => (MODS.includes(x) ? (x === "Meta" ? META : x) : NAMES[x] || x.replace(/^Key|^Digit/, "").replace(/^Numpad/, "Num ")));
  }
  const valid = (s) => typeof s === "string" && (s === "" || (/^(?:(?:Ctrl|Alt|Shift|Meta)\+)*[A-Z][A-Za-z0-9]+$/.test(s) && !MOD_CODE.test(parse(s).code)));

  // Полная раскладка: действие → сочетание
  function layout(custom) {
    const out = {};
    const own = new Set(ACTIONS.map(([id]) => custom?.[id]).filter((x) => x && valid(x)));
    // клавишу по умолчанию вы уже отдали другому действию (например, новому — вашу старую) — ваше важнее
    for (const [id, , def] of ACTIONS) out[id] = valid(custom?.[id]) ? custom[id] : own.has(def) ? "" : def;
    return out;
  }
  // Кто уже занял сочетание (кроме самого действия) — или null
  const takenBy = (custom, combo, except) => {
    const l = layout(custom);
    return ACTIONS.find(([id]) => id !== except && combo && l[id] === combo) || null;
  };
  // Что сделать с нажатием: null — ничего; "mute" — наши обработчики не должны его видеть
  // (клавишу по умолчанию освободили); объект — показать им клавиши по умолчанию
  function resolve(custom, combo) {
    if (!combo) return null;
    const l = layout(custom);
    const hit = ACTIONS.find(([id]) => l[id] === combo);
    if (hit) return hit[2] === combo ? null : parse(hit[2]);
    return ACTIONS.some(([, , def]) => def === combo) ? "mute" : null;
  }

  // Функции, выключенные в настройках («Функции в плеере»): их клавиши свободны
  const OFF = { xNotes: ["note"], xAb: ["loopA", "loopB"] };
  const offActions = (settings) => Object.keys(OFF).flatMap((k) => (settings?.[k] === false ? OFF[k] : []));
  const withOff = (settings) => ({ ...(settings?.xKeys || {}), ...Object.fromEntries(offActions(settings).map((id) => [id, ""])) });

  // Команды Chrome (Alt+Shift+буква). На Mac Chrome узнаёт их по напечатанному знаку: в раскладке
  // «Русская — ПК» Option+Shift+S даёт «Z», и команда молчит. Нажатие тогда доходит до страницы,
  // и команду находим по самой клавише. Панель (_execute_action) открывает только сам Chrome.
  const isCommandPress = (e) => e.altKey && e.shiftKey && !e.ctrlKey && !e.metaKey && !e.repeat && !e.isComposing && /^Key[A-Z]$/.test(e.code || "");
  function commandFor(commands, code) {
    const hit = (commands || []).find(({ name, shortcut = "" }) => {
      const m = /^(.*?)\+?([A-Z])$/.exec(shortcut);
      return m && name !== "_execute_action" && "Key" + m[2] === code && /^(?:(?:Alt|Option|⌥)\+?(?:Shift|⇧)|(?:Shift|⇧)\+?(?:Alt|Option|⌥))$/.test(m[1]);
    });
    return hit ? hit.name : "";
  }

  globalThis.__ytcsKeysCore = { isCommandPress, commandFor, ACTIONS, comboOf, parse, parts, valid, layout, takenBy, resolve, offActions, withOff };
})();
