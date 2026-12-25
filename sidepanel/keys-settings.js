// «Свои клавиши» в настройках панели: список действий на странице видео, щелчок по
// клавишам — нажмите новое сочетание. Логика — keys-core.js, применяет — keys.js.

const box = document.getElementById("keys-list");
const C = globalThis.__ytcsKeysCore;
const LIST = C ? C["ACTIONS"] : [];
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
let custom = {};
let off = []; // действия функций, выключенных в «Функциях в плеере», — в списке их нет
let wait = ""; // действие, для которого ждём клавиши
let msg = "";

const kbd = (combo) => (combo ? C.parts(combo).map((p) => `<kbd>${esc(p)}</kbd>`).join("+") : "выключено");
function render() {
  const l = C.layout(custom);
  const focus = document.activeElement?.dataset?.key;
  box.innerHTML =
    `<p class="hint key-msg" role="status">${msg ? esc(msg) : "Щёлкните по клавишам и нажмите новое сочетание. <kbd>Esc</kbd> — отмена, <kbd>Backspace</kbd> — выключить."}</p>` +
    LIST.filter(([id]) => !off.includes(id)).map(
      ([id, name, def]) => `<div class="sc key-row"><span>${esc(name)}</span>
        <button type="button" class="key-reset" data-reset="${id}" title="Вернуть ${esc(C.parts(def).join("+"))}" aria-label="Вернуть клавиши по умолчанию: ${esc(name)}" ${l[id] === def ? "hidden" : ""}>↺</button>
        <button type="button" class="key-btn${wait === id ? " wait" : ""}" data-key="${id}" title="${wait === id ? "Esc — отмена, Backspace — выключить" : "Поменять клавиши"}">${wait === id ? "Нажмите клавиши…" : kbd(l[id])}</button></div>`
    ).join("");
  if (focus) box.querySelector(`[data-key="${focus}"]`)?.focus();
}
async function save(id, combo) {
  const { settings = {} } = await chrome.storage.local.get("settings");
  const next = { ...(settings.xKeys || {}) };
  const def = LIST.find(([x]) => x === id)[2];
  if (combo === def) delete next[id];
  else next[id] = combo;
  settings.xKeys = next;
  custom = C.withOff(settings);
  await chrome.storage.local.set({ settings }); // вкладки YouTube подхватят сразу
}

if (box && C) {
  box.addEventListener("click", (e) => {
    const k = e.target.closest("[data-key]")?.dataset.key;
    const r = e.target.closest("[data-reset]")?.dataset.reset;
    if (k) {
      wait = wait === k ? "" : k;
      msg = "";
      render();
      box.querySelector(`[data-key="${k}"]`)?.focus();
    } else if (r) {
      const def = LIST.find(([x]) => x === r)[2];
      const busy = C.takenBy(custom, def, r);
      msg = busy ? `${C.parts(def).join("+")} сейчас занято: «${busy[1]}». Сначала поменяйте его.` : "";
      if (!busy) void save(r, def).then(render);
      render();
    }
  });
  window.addEventListener(
    "keydown",
    (e) => {
      if (!wait) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      const id = wait;
      const bare = !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey;
      if (e.code === "Escape") {
        wait = "";
        return render();
      }
      const combo = bare && (e.code === "Backspace" || e.code === "Delete") ? "" : C.comboOf(e);
      if (!combo && !(bare && (e.code === "Backspace" || e.code === "Delete"))) return; // пока зажаты только Ctrl, Shift…
      const busy = C.takenBy(custom, combo, id);
      if (busy) msg = `${C.parts(combo).join("+")} уже занято: «${busy[1]}». Нажмите другое сочетание.`;
      else if (combo && !C.valid(combo)) msg = "Эту клавишу назначить нельзя. Нажмите другую.";
      else {
        wait = "";
        msg = "";
        void save(id, combo).then(render);
      }
      render();
    },
    true
  );
  document.addEventListener("pointerdown", (e) => {
    if (wait && !box.contains(e.target)) {
      wait = "";
      render();
    }
  });
  chrome.storage.local.get("settings").then((o) => {
    custom = C.withOff(o.settings);
    off = C.offActions(o.settings);
    render();
  });
  chrome.storage.onChanged.addListener((ch, area) => {
    if (area !== "local" || !ch.settings) return;
    custom = C.withOff(ch.settings.newValue);
    off = C.offActions(ch.settings.newValue);
    if (!wait) render();
  });
}
