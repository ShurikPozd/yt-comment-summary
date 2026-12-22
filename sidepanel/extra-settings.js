// Настройки, у которых нет своего кода в панели: input data-x="ключ" — переключатель
// (включён по умолчанию — data-x-on), input/textarea data-xv="ключ" — значение.
// Сам читает и пишет chrome.storage.local.settings; sidepanel.js не затирает ключи
// на «x» + заглавная.

const all = (sel) => [...document.querySelectorAll(sel)];

function fill(s = {}) {
  for (const el of all("[data-x]")) el.checked = s[el.dataset.x] === undefined ? "xOn" in el.dataset : Boolean(s[el.dataset.x]);
  for (const el of all("[data-xv]")) if (el !== document.activeElement) el.value = s[el.dataset.xv] ?? "";
}

async function save(el) {
  const { x, xv } = el.dataset || {};
  if (!x && !xv) return;
  clearTimeout(timer);
  const value = x ? el.checked : el.type === "number" ? Math.max(0, Number(el.value) || 0) || "" : el.value.trim();
  const { settings = {} } = await chrome.storage.local.get("settings");
  settings[x || xv] = value;
  await chrome.storage.local.set({ settings }); // вкладки YouTube подхватят сразу
}
let timer = 0;
document.addEventListener("change", (e) => void save(e.target));
// текст — через полсекунды после ввода: панель могут закрыть, не выходя из поля
document.addEventListener("input", (e) => {
  if (!e.target.dataset?.xv) return;
  clearTimeout(timer);
  timer = setTimeout(save, 500, e.target);
});
chrome.storage.local.get("settings").then((o) => fill(o.settings));
chrome.storage.onChanged.addListener((ch, area) => area === "local" && ch.settings && fill(ch.settings.newValue));
