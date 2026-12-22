// Выполняется на странице стенда: что сломалось на этой ширине. Возвращает список строк.
//   вылез    — текст или кнопка вышли за рамку своей карточки или за окно;
//   обрезан  — подпись кнопки не помещается (в том числе многоточием);
//   впритык  — подпись занимает кнопку до самой рамки;
//   накрыт   — середину кнопки закрывает чужой элемент;
//   по буквам — короткое слово разорвано на две строки;
//   прокрутка — страница шире окна.
(() => {
  const out = [];
  const seen = new Set();
  const all = [];
  const walk = (root) => {
    for (const e of root.querySelectorAll("*")) {
      all.push(e);
      if (e.shadowRoot) walk(e.shadowRoot);
    }
  };
  walk(document);
  const up = (e) => e.parentElement || (e.getRootNode() instanceof ShadowRoot ? e.getRootNode().host : null);
  const css = new Map();
  const cs = (e) => css.get(e) || (css.set(e, getComputedStyle(e)), css.get(e));
  const vis = (e) => {
    const r = e.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return null;
    if (cs(e).visibility === "hidden" || e.checkVisibility?.({ contentVisibilityAuto: true }) === false) return null;
    for (let p = e; p; p = up(p)) {
      if (cs(p).opacity === "0") return null;
      if (cs(p).clipPath.startsWith("inset(50%") || cs(p).clip === "rect(0px, 0px, 0px, 0px)") return null;
    }
    return r;
  };
  const name = (e) => {
    const c = typeof e.className === "string" && e.className ? "." + e.className.trim().split(/\s+/).slice(0, 2).join(".") : "";
    const t = (e.innerText || e.getAttribute("aria-label") || e.title || "").trim().replace(/\s+/g, " ").slice(0, 28);
    return `${e.tagName.toLowerCase()}${e.id ? "#" + e.id : ""}${c} «${t}»`;
  };
  const add = (kind, e, more = "") => {
    const s = `${kind}: ${name(e)}${more}`;
    if (!seen.has(s)) out.push(s);
    seen.add(s);
  };
  // макет самого YouTube на стенде — не наш
  const foreign = (e) => {
    if (!window.__stand) return false;
    for (let p = e; p; p = up(p)) if (/ytcs/.test(`${p.id} ${typeof p.className === "string" ? p.className : ""}`)) return false;
    return true;
  };
  const box = (c) => parseFloat(c.borderRightWidth) > 0 || (c.backgroundColor !== "rgba(0, 0, 0, 0)" && c.backgroundColor !== "transparent");
  const CTRL = "button, a[href], input:not([type=hidden]), select, textarea, [role=button], [role=menuitem], summary";
  const vw = document.documentElement.clientWidth;
  for (const e of all) {
    if (foreign(e)) continue;
    const own = [...e.childNodes].some((n) => n.nodeType === 3 && n.nodeValue.trim());
    const ctrl = e.matches(CTRL);
    if (!own && !ctrl) continue;
    const r = vis(e);
    if (!r) continue;
    // вылез
    let clipped = false;
    let fixed = false;
    for (let p = e, q = up(e); q && q !== document.body && q !== document.documentElement; p = q, q = up(q)) {
      const pos = cs(p).position;
      if (pos === "fixed") fixed = true;
      if (fixed) break;
      const c = cs(q);
      const b = q.getBoundingClientRect();
      if (pos === "absolute" && c.position === "static") continue;
      const over = r.right > b.right + 1.5 || r.left < b.left - 1.5;
      if (c.overflowX !== "visible" && over) {
        clipped = true;
        // край кнопки срезан, и прокрутить к нему нельзя
        if (ctrl && c.overflowX === "hidden" && b.width > 40) add("вылез", e, ` — срезан краем ${name(q)}`);
        break;
      }
      if (pos !== "absolute" && over && box(c) && b.width > 8) {
        add("вылез", e, ` из ${name(q)} на ${Math.round(Math.max(r.right - b.right, b.left - r.left))} px`);
        break;
      }
    }
    if (!clipped && (r.right > vw + 1.5 || r.left < -1.5)) add("вылез", e, ` за окно на ${Math.round(Math.max(r.right - vw, -r.left))} px`);
    if (clipped) continue;
    // прокручено внутри списка (меню, список плейлистов) — не видно, но и не сломано
    let hidden = false;
    for (let q = up(e); q && q !== document.body; q = up(q)) {
      if (cs(q).overflowY === "visible") continue;
      const b = q.getBoundingClientRect();
      if (r.bottom > b.bottom + 1.5 || r.top < b.top - 1.5) hidden = true;
    }
    if (hidden) continue;
    if (fixed && (r.bottom > innerHeight + 1.5 || r.top < -1.5)) add("вылез", e, ` за край окна по высоте на ${Math.round(Math.max(r.bottom - innerHeight, -r.top))} px`);
    // обрезан: подпись внутри кнопки
    const holder = e.closest?.("button, a[class], [role=button], [role=menuitem], label, .chip, th");
    if (holder && own && !e.matches("select, input, textarea") && cs(e).overflowX !== "visible" && e.scrollWidth > e.clientWidth + 1) add("обрезан", e, ` (${e.scrollWidth} в ${e.clientWidth} px)`);
    // впритык: подпись занимает кнопку до самой рамки
    const btn = own && e.closest("button");
    if (btn && box(cs(btn)) && cs(e).position !== "absolute") {
      const b = btn.getBoundingClientRect();
      const g = document.createRange();
      const lines = [...e.childNodes].filter((n) => n.nodeType === 3 && n.nodeValue.trim()).map((n) => (g.selectNodeContents(n), g.getBoundingClientRect()));
      const gap = Math.min(...lines.map((t) => Math.min(b.right - t.right, t.left - b.left)));
      if (r.width > 30 && gap < 4 && cs(e).overflowX === "visible") add("впритык", e, ` — до края кнопки ${gap.toFixed(1)} px`);
    }
    if (e.matches("input[placeholder]") && !e.value && e.placeholder) {
      const m = document.createElement("canvas").getContext("2d");
      m.font = cs(e).font;
      const w = m.measureText(e.placeholder).width;
      const room = e.clientWidth - parseFloat(cs(e).paddingLeft) - parseFloat(cs(e).paddingRight);
      if (w > room + 1) add("обрезан", e, ` подсказка «${e.placeholder}» (${Math.round(w)} в ${Math.round(room)} px)`);
    }
    // по буквам (название, обрезанное на второй строке многоточием, — не разрыв слова)
    if (own && r.width < 400 && ["none", ""].includes(cs(e).webkitLineClamp)) {
      for (const n of e.childNodes) {
        if (n.nodeType !== 3) continue;
        for (const m of n.nodeValue.matchAll(/[\p{L}\d]{2,24}/gu)) {
          const g = document.createRange();
          g.setStart(n, m.index);
          g.setEnd(n, m.index + m[0].length);
          const q = [...g.getClientRects()].filter((x) => x.width > 0.5);
          if (q.length > 1 && q.at(-1).top - q[0].top > 6) add("по буквам", e, ` — «${m[0]}»`);
        }
      }
    }
    // накрыт
    if (ctrl && r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= vw && cs(e).pointerEvents !== "none" && !e.disabled) {
      const root = e.getRootNode();
      let t = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      if (root instanceof ShadowRoot && t === root.host) t = root.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      const kin = (a, b) => {
        for (let p = a; p; p = up(p)) if (p === b) return true;
        return false;
      };
      // всплывающее меню и закреплённая шапка накрывают страницу под собой — так и задумано
      const layer = (x) => {
        for (let p = x; p && p !== document.body; p = up(p)) if (["fixed", "sticky"].includes(cs(p).position) || (cs(p).position === "absolute" && Number(cs(p).zIndex) > 0)) return p;
        return null;
      };
      const top = t && layer(t);
      if (t && t.matches?.(CTRL) && !kin(t, e) && !kin(e, t) && (!top || kin(e, top))) add("накрыт", e, ` под ${name(t)}`);
    }
  }
  const wide = document.documentElement.scrollWidth - vw;
  if (wide > 1) out.push(`прокрутка: страница шире окна на ${wide} px`);
  return out;
})()
