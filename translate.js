"use strict";

// Перевод на русский встроенным переводчиком Chrome (Translator + LanguageDetector): бесплатно,
// без лимитов, текст никуда не уходит. Один на всех: комментарии (comments.js) и перевод слова
// из субтитров (lookup.js). Первый раз для языка Chrome скачивает словарь — ход в onProgress(0…1).
// Скачивание Chrome начинает только после нажатия: иначе — NotAllowedError, помогает ещё один щелчок.
(() => {
  if (globalThis.__ytcsTranslate) return;
  const TARGET = "ru";
  const supported = () => typeof Translator !== "undefined" && typeof LanguageDetector !== "undefined";

  let detector = null;
  /** Язык текста («en»); не понял — "und" */
  async function detect(text) {
    detector ||= LanguageDetector.create();
    let d;
    try {
      d = await detector;
    } catch (e) {
      detector = null;
      throw e;
    }
    return (await d.detect(text))[0]?.detectedLanguage || "und";
  }

  const engines = new Map(); // язык → { ready: Promise<Translator>, watch: Set<onProgress> }
  async function engine(lang, onProgress) {
    let e = engines.get(lang);
    if (!e) {
      const watch = new Set();
      e = {
        watch,
        ready: Translator.create({
          sourceLanguage: lang,
          targetLanguage: TARGET,
          monitor: (m) => m.addEventListener("downloadprogress", (ev) => watch.forEach((f) => f(ev.loaded))),
        }),
      };
      engines.set(lang, e);
    }
    if (onProgress) e.watch.add(onProgress);
    try {
      return await e.ready;
    } catch (err) {
      if (engines.get(lang) === e) engines.delete(lang);
      throw err;
    } finally {
      e.watch.delete(onProgress);
    }
  }

  /** from — язык, если уже известен; иначе определяется по самому тексту */
  async function translate(text, { from = "", onProgress } = {}) {
    let lang = from || (await detect(text));
    if (lang === "und") lang = "en";
    if (lang === TARGET) return text;
    return (await engine(lang, onProgress)).translate(text);
  }

  globalThis.__ytcsTranslate = { target: TARGET, supported, detect, engine, translate };
})();
