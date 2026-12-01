/**
 * drawing.js — simple sketch pad for SafeScribe
 *
 * A drawing is stored as strokes, not pixels:
 *   { w: 1000, h: 625, strokes: [{ c: "ink" | "#hex", s: width, p: [x0, y0, x1, y1, ...] }] }
 * Small, sharp at any size, and "ink" follows the light/dark theme.
 */
(function () {
  "use strict";

  const W = 1000;
  const H = 625;
  const COLORS = ["ink", "#f7768e", "#7aa2f7", "#9ece6a", "#e0af68", "#bb9af7"];
  const SIZES = [3, 7, 16];

  const empty = () => ({ w: W, h: H, strokes: [] });

  /** Smooth path through the points using quadratic curves between midpoints. */
  function pathD(p) {
    if (p.length < 4) return `M${p[0]} ${p[1]}l0.01 0`;
    let d = `M${p[0]} ${p[1]}`;
    for (let i = 2; i < p.length - 2; i += 2) {
      const mx = (p[i] + p[i + 2]) / 2;
      const my = (p[i + 1] + p[i + 3]) / 2;
      d += `Q${p[i]} ${p[i + 1]} ${mx.toFixed(1)} ${my.toFixed(1)}`;
    }
    d += `L${p[p.length - 2]} ${p[p.length - 1]}`;
    return d;
  }

  const safeColor = (c) => (c === "ink" || /^#[0-9a-f]{3,8}$/i.test(c) ? c : "ink");

  /** SVG markup for a drawing. ink → currentColor (or a fixed colour for print). */
  function toSVG(data, inkColor) {
    const d = data && Array.isArray(data.strokes) ? data : empty();
    const paths = d.strokes.map((s) => {
      const c = safeColor(s.c);
      const color = c === "ink" ? (inkColor || "currentColor") : c;
      const pts = (s.p || []).map(Number).filter((n) => Number.isFinite(n));
      if (pts.length < 2) return "";
      return `<path d="${pathD(pts)}" stroke="${color}" stroke-width="${Math.min(40, Number(s.s) || 3)}" fill="none" stroke-linecap="round" stroke-linejoin="round"/>`;
    }).join("");
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" class="drawing-svg">${paths}</svg>`;
  }

  // ----- Editor dialog --------------------------------------------------------

  let dlg, canvas, ctx;
  let state = null; // { strokes, color, size, erasing, history, current, resolve }

  function inkColor() {
    return getComputedStyle(document.documentElement).getPropertyValue("--text").trim() || "#e6e8eb";
  }

  function build() {
    dlg = document.getElementById("draw-dialog");
    canvas = document.getElementById("draw-canvas");
    ctx = canvas.getContext("2d");

    const colorRow = document.getElementById("draw-colors");
    COLORS.forEach((c) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "swatch";
      b.dataset.drawColor = c;
      b.style.background = c === "ink" ? "var(--text)" : c;
      b.setAttribute("aria-label", c === "ink" ? "Default ink" : "Colour " + c);
      colorRow.appendChild(b);
    });
    const sizeRow = document.getElementById("draw-sizes");
    SIZES.forEach((s) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "size-btn";
      b.dataset.drawSize = String(s);
      b.setAttribute("aria-label", "Pen size " + s);
      b.innerHTML = `<i style="width:${Math.max(4, s)}px;height:${Math.max(4, s)}px"></i>`;
      sizeRow.appendChild(b);
    });

    dlg.addEventListener("click", (e) => {
      const c = e.target.closest("[data-draw-color]");
      if (c) { state.color = c.dataset.drawColor; state.erasing = false; syncTools(); return; }
      const s = e.target.closest("[data-draw-size]");
      if (s) { state.size = Number(s.dataset.drawSize); state.erasing = false; syncTools(); return; }
      const a = e.target.closest("[data-draw-action]");
      if (!a) return;
      const act = a.dataset.drawAction;
      if (act === "eraser") { state.erasing = !state.erasing; syncTools(); }
      else if (act === "undo") undo();
      else if (act === "clear") { if (state.strokes.length) { pushHistory(); state.strokes = []; redraw(); } }
      else if (act === "cancel") finish(null);
      else if (act === "done") finish({ w: W, h: H, strokes: state.strokes });
    });
    dlg.addEventListener("cancel", (e) => { e.preventDefault(); finish(null); });

    canvas.addEventListener("pointerdown", onDown);
    canvas.addEventListener("pointermove", onMove);
    canvas.addEventListener("pointerup", onUp);
    canvas.addEventListener("pointercancel", onUp);
    window.addEventListener("resize", () => { if (state) fit(); });
    document.addEventListener("keydown", (e) => {
      if (state && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") { e.preventDefault(); undo(); }
    });
  }

  function syncTools() {
    dlg.querySelectorAll("[data-draw-color]").forEach((b) => b.classList.toggle("on", !state.erasing && b.dataset.drawColor === state.color));
    dlg.querySelectorAll("[data-draw-size]").forEach((b) => b.classList.toggle("on", Number(b.dataset.drawSize) === state.size));
    dlg.querySelector("[data-draw-action=eraser]").classList.toggle("on", state.erasing);
    dlg.querySelector("[data-draw-action=undo]").disabled = !state.history.length;
    canvas.classList.toggle("erasing", state.erasing);
  }

  function fit() {
    const stage = canvas.parentElement;
    const cs = getComputedStyle(stage);
    const availW = stage.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight) - 2;
    const availH = stage.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom) - 2;
    let w = availW;
    let h = (w * H) / W;
    if (h > availH) { h = availH; w = (h * W) / H; }
    const dpr = window.devicePixelRatio || 1;
    canvas.style.width = w + "px";
    canvas.style.height = h + "px";
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    redraw();
  }

  function redraw() {
    const scale = canvas.width / W;
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    ctx.clearRect(0, 0, W, H);
    const ink = inkColor();
    const all = state.current ? state.strokes.concat([state.current]) : state.strokes;
    all.forEach((s) => {
      ctx.strokeStyle = s.c === "ink" ? ink : s.c;
      ctx.lineWidth = s.s;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.stroke(new Path2D(pathD(s.p)));
    });
  }

  function toLogical(e) {
    const r = canvas.getBoundingClientRect();
    return [Math.round(((e.clientX - r.left) / r.width) * W * 10) / 10, Math.round(((e.clientY - r.top) / r.height) * H * 10) / 10];
  }

  function pushHistory() {
    state.history.push(state.strokes.slice());
    if (state.history.length > 60) state.history.shift();
  }

  function undo() {
    if (!state.history.length) return;
    state.strokes = state.history.pop();
    redraw();
    syncTools();
  }

  function eraseAt(x, y) {
    const r = 14;
    const before = state.strokes.length;
    state.strokes = state.strokes.filter((s) => {
      for (let i = 0; i < s.p.length; i += 2) {
        if (Math.hypot(s.p[i] - x, s.p[i + 1] - y) < r + s.s / 2) return false;
      }
      return true;
    });
    if (state.strokes.length !== before) redraw();
  }

  function onDown(e) {
    if (!state) return;
    canvas.setPointerCapture(e.pointerId);
    const [x, y] = toLogical(e);
    pushHistory();
    if (state.erasing) { state.drag = "erase"; eraseAt(x, y); return; }
    state.drag = "draw";
    state.current = { c: state.color, s: state.size, p: [x, y] };
    redraw();
  }

  function onMove(e) {
    if (!state || !state.drag) return;
    const [x, y] = toLogical(e);
    if (state.drag === "erase") return eraseAt(x, y);
    const p = state.current.p;
    if (Math.hypot(p[p.length - 2] - x, p[p.length - 1] - y) < 2) return;
    p.push(x, y);
    redraw();
  }

  function onUp() {
    if (!state || !state.drag) return;
    if (state.drag === "draw" && state.current) state.strokes.push(state.current);
    else if (state.drag === "erase" && state.history.length && state.history[state.history.length - 1].length === state.strokes.length) state.history.pop();
    state.current = null;
    state.drag = null;
    redraw();
    syncTools();
  }

  function finish(result) {
    if (!state) return;
    const resolve = state.resolve;
    state = null;
    dlg.close();
    resolve(result);
  }

  /** Opens the pad. Resolves with the new drawing, or null if cancelled. */
  function open(data) {
    if (!dlg) build();
    return new Promise((resolve) => {
      const src = data && Array.isArray(data.strokes) ? data.strokes : [];
      state = { strokes: src.map((s) => ({ c: safeColor(s.c), s: Number(s.s) || 3, p: s.p.slice() })), color: "ink", size: SIZES[0], erasing: false, history: [], current: null, drag: null, resolve };
      dlg.showModal();
      syncTools();
      requestAnimationFrame(fit);
    });
  }

  window.SSDrawing = { open, toSVG, empty };
})();
