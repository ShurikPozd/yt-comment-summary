// «Подходит» для окна «Сохранить в плейлисты» (playlists.js): каталог «Моей библиотеки»
// лежит в IndexedDB расширения — странице YouTube его читает и считает фон.
import { kv } from "./library/store.js";
import { fingerprint } from "./omnibox-core.js";
import { buildProfile, suggestMany } from "./library/suggest-core.js";

let memo = null; // { at, cat: время каталога, profile } — пока фон жив, пересчитываем не чаще раза в минуту

async function profileNow() {
  if (memo && Date.now() - memo.at < 60000) return memo.profile;
  const cat = await kv("catalog").catch(() => null);
  if (!cat?.videos?.length) return null;
  const key = fingerprint(cat); // и когда видео лишь добавили в другой плейлист
  if (memo?.key === key) memo.at = Date.now();
  else memo = { at: Date.now(), key, profile: buildProfile(cat) };
  return memo.profile;
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type !== "pl:suggest") return;
  const videos = (Array.isArray(msg.videos) ? msg.videos : []).slice(0, 50).map((v) => ({ title: String(v?.title || "").slice(0, 300), channel: String(v?.channel || "").slice(0, 120) }));
  if (!videos.length) return void sendResponse({ ok: false });
  // plNoFit — плейлисты, которые просили не предлагать («Настроить» в окне сохранения)
  Promise.all([profileNow(), chrome.storage.local.get("plNoFit")])
    .then(([p, { plNoFit }]) => {
      const skip = new Set(Array.isArray(plNoFit) ? plNoFit : []);
      sendResponse({ ok: true, ready: Boolean(p), items: p ? suggestMany(p, videos, { skip }).map((x) => ({ ...x, title: p.lists.find((l) => l.id === x.id)?.title || "" })) : [] });
    })
    .catch(() => sendResponse({ ok: false }));
  return true;
});
