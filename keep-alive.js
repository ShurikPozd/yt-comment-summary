// Chrome гасит фон через 30 секунд без событий, а запрос к ИИ может молчать и дольше
// (сервер ждёт окно лимита). Пока идёт долгая работа, раз в 20 секунд трогаем API.
let users = 0;
let timer = 0;

/** Идёт долгая работа — перезапускать расширение сейчас нельзя. */
export const isBusy = () => users > 0;

/** Держит фон живым, пока не вызвали возвращённую функцию. */
export function keepAlive() {
  users++;
  timer ||= setInterval(() => void chrome.runtime.getPlatformInfo(() => {}), 20000);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    if (--users) return;
    clearInterval(timer);
    timer = 0;
  };
}
