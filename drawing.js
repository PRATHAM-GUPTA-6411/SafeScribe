/**
 * drawing.js — sketch pad for SafeScribe
 *
 * A drawing is stored as strokes, not pixels:
 *   { w: 1000, h: 625, strokes: [{ c: "ink" | "#hex", s: width, k?: "poly", p: [x0, y0, x1, y1, ...] }] }
 * Freehand strokes are smoothed; k:"poly" strokes (shapes) use straight segments.
 *
 * Tools: pen, line, arrow, rectangle, ellipse, triangle, eraser.
 * Snap-to-shape: draw with the pen and hold still at the end for a moment —
 * a rough line, circle/ellipse, rectangle or triangle becomes a perfect one.
 */
(function () {
  "use strict";

  const W = 1000;
  const H = 625;
  const COLORS = ["ink", "#f7768e", "#7aa2f7", "#9ece6a", "#e0af68", "#bb9af7"];
  const SIZES = [3, 7, 16];
  const HOLD_MS = 550;
  const SHAPE_TOOLS = ["line", "arrow", "rect", "ellipse", "triangle"];

  const empty = () => ({ w: W, h: H, strokes: [] });
  const round1 = (n) => Math.round(n * 10) / 10;

  // ----- Geometry: shapes as point lists -------------------------------------

  function ellipsePoints(cx, cy, rx, ry) {
    const p = [];
    const n = 72;
    for (let i = 0; i <= n; i++) {
      const a = (i / n) * Math.PI * 2;
      p.push(round1(cx + rx * Math.cos(a)), round1(cy + ry * Math.sin(a)));
    }
    return p;
  }

  function arrowPoints(x1, y1, x2, y2, size) {
    const len = Math.hypot(x2 - x1, y2 - y1) || 1;
    const head = Math.min(len * 0.35, 18 + size * 2.5);
    const a = Math.atan2(y2 - y1, x2 - x1);
    const hx1 = x2 - head * Math.cos(a - 0.45), hy1 = y2 - head * Math.sin(a - 0.45);
    const hx2 = x2 - head * Math.cos(a + 0.45), hy2 = y2 - head * Math.sin(a + 0.45);
    return [x1, y1, x2, y2, hx1, hy1, x2, y2, hx2, hy2].map(round1);
  }

  /** Points for a shape dragged from (x1,y1) to (x2,y2). */
  function shapePoints(tool, x1, y1, x2, y2, size) {
    const l = Math.min(x1, x2), r = Math.max(x1, x2), t = Math.min(y1, y2), b = Math.max(y1, y2);
    switch (tool) {
      case "line": return [x1, y1, x2, y2].map(round1);
      case "arrow": return arrowPoints(x1, y1, x2, y2, size);
      case "rect": return [l, t, r, t, r, b, l, b, l, t].map(round1);
      case "ellipse": return ellipsePoints((l + r) / 2, (t + b) / 2, (r - l) / 2, (b - t) / 2);
      case "triangle": return [(l + r) / 2, t, r, b, l, b, (l + r) / 2, t].map(round1);
      default: return [x1, y1, x2, y2];
    }
  }

  // ----- Shape recognition ---------------------------------------------------

  function toPts(flat) {
    const pts = [];
    for (let i = 0; i < flat.length; i += 2) pts.push([flat[i], flat[i + 1]]);
    return pts;
  }

  function pathLength(pts) {
    let L = 0;
    for (let i = 1; i < pts.length; i++) L += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    return L;
  }

  function distToSegment(p, a, b) {
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const len2 = dx * dx + dy * dy;
    let t = len2 ? ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2 : 0;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
  }

  /** Ramer–Douglas–Peucker simplification. */
  function rdp(pts, eps) {
    if (pts.length < 3) return pts.slice();
    let maxD = 0, idx = 0;
    for (let i = 1; i < pts.length - 1; i++) {
      const d = distToSegment(pts[i], pts[0], pts[pts.length - 1]);
      if (d > maxD) { maxD = d; idx = i; }
    }
    if (maxD <= eps) return [pts[0], pts[pts.length - 1]];
    const left = rdp(pts.slice(0, idx + 1), eps);
    const right = rdp(pts.slice(idx), eps);
    return left.slice(0, -1).concat(right);
  }

  /** Snaps a nearly horizontal/vertical/45° line to the exact angle. */
  function snapLine(a, b) {
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const len = Math.hypot(dx, dy);
    const ang = Math.atan2(dy, dx);
    const step = Math.PI / 4;
    const snapped = Math.round(ang / step) * step;
    if (Math.abs(ang - snapped) < (6 * Math.PI) / 180) return [a, [a[0] + len * Math.cos(snapped), a[1] + len * Math.sin(snapped)]];
    return [a, b];
  }

  /** Removes corners where the outline barely turns (keeps real corners only). */
  function sharpCorners(poly) {
    let pts = poly.slice();
    let changed = true;
    while (changed && pts.length > 3) {
      changed = false;
      for (let i = 0; i < pts.length; i++) {
        const a = pts[(i - 1 + pts.length) % pts.length], b = pts[i], c = pts[(i + 1) % pts.length];
        const v1 = [b[0] - a[0], b[1] - a[1]], v2 = [c[0] - b[0], c[1] - b[1]];
        const cos = (v1[0] * v2[0] + v1[1] * v2[1]) / ((Math.hypot(...v1) * Math.hypot(...v2)) || 1);
        if (cos > 0.88) { pts.splice(i, 1); changed = true; break; } // turns less than ~28°
      }
    }
    return pts;
  }

  /**
   * Looks at a freehand stroke and returns a perfect shape, or null.
   * Recognises: straight line, circle/ellipse, rectangle, triangle (and other 4-corner shapes).
   */
  function recognize(flat) {
    const pts = toPts(flat);
    if (pts.length < 4) return null;
    const L = pathLength(pts);
    if (L < 30) return null;
    const first = pts[0], last = pts[pts.length - 1];
    const gap = Math.hypot(last[0] - first[0], last[1] - first[1]);

    // Straight line: the ends are almost as far apart as the path is long.
    if (gap / L > 0.92) {
      const [a, b] = snapLine(first, last);
      return { p: [a[0], a[1], b[0], b[1]].map(round1), shape: "line" };
    }

    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    pts.forEach(([x, y]) => { minX = Math.min(minX, x); minY = Math.min(minY, y); maxX = Math.max(maxX, x); maxY = Math.max(maxY, y); });
    const bw = maxX - minX, bh = maxY - minY;
    const size = Math.max(bw, bh);
    const closed = gap < Math.max(0.2 * L, 0.25 * size);
    if (!closed || bw < 12 || bh < 12) return null;

    // Ellipse first: points stay close to the ellipse that fits the bounding box.
    const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
    let rx = bw / 2, ry = bh / 2;
    let err = 0;
    pts.forEach(([x, y]) => { err += Math.abs(Math.hypot((x - cx) / rx, (y - cy) / ry) - 1); });
    err /= pts.length;

    // Corners of the closed outline.
    let poly = rdp(pts.concat([first]), Math.max(5, 0.07 * size));
    if (poly.length > 1) poly = poly.slice(0, -1); // last point repeats the first
    poly = sharpCorners(poly);
    const corners = poly.length;

    if (err < 0.09 || (corners > 4 && err < 0.2)) {
      if (Math.abs(rx - ry) / Math.max(rx, ry) < 0.15) rx = ry = (rx + ry) / 2;
      return { p: ellipsePoints(cx, cy, rx, ry), shape: rx === ry ? "circle" : "ellipse" };
    }
    if (corners === 3) return { p: poly.concat([poly[0]]).flat().map(round1), shape: "triangle" };
    if (corners === 4) {
      const near = (x, y) => poly.some(([px, py]) => Math.hypot(px - x, py - y) < 0.25 * size);
      if (near(minX, minY) && near(maxX, minY) && near(maxX, maxY) && near(minX, maxY)) {
        return { p: [minX, minY, maxX, minY, maxX, maxY, minX, maxY, minX, minY].map(round1), shape: "rect" };
      }
      return { p: poly.concat([poly[0]]).flat().map(round1), shape: "quad" };
    }
    return null;
  }

  // ----- Rendering -------------------------------------------------------------

  /** Smooth path through the points using quadratic curves between midpoints. */
  function smoothD(p) {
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

  function polyD(p) {
    let d = `M${p[0]} ${p[1]}`;
    for (let i = 2; i < p.length; i += 2) d += `L${p[i]} ${p[i + 1]}`;
    return d;
  }

  const strokeD = (s) => (s.k === "poly" ? polyD(s.p) : smoothD(s.p));
  const safeColor = (c) => (c === "ink" || /^#[0-9a-f]{3,8}$/i.test(c) ? c : "ink");

  /** SVG markup for a drawing. ink → currentColor (or a fixed colour for print). */
  function toSVG(data, inkColor) {
    const d = data && Array.isArray(data.strokes) ? data : empty();
    const paths = d.strokes.map((s) => {
      const c = safeColor(s.c);
      const color = c === "ink" ? (inkColor || "currentColor") : c;
      const pts = (s.p || []).map(Number).filter((n) => Number.isFinite(n));
      if (pts.length < 2) return "";
      return `<path d="${strokeD({ k: s.k === "poly" ? "poly" : undefined, p: pts })}" stroke="${color}" stroke-width="${Math.min(40, Number(s.s) || 3)}" fill="none" stroke-linecap="round" stroke-linejoin="round"/>`;
    }).join("");
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" class="drawing-svg">${paths}</svg>`;
  }

  // ----- Editor dialog --------------------------------------------------------

  let dlg, canvas, ctx, hint;
  let state = null;

  function inkColor() {
    return getComputedStyle(document.documentElement).getPropertyValue("--text").trim() || "#e6e8eb";
  }

  function build() {
    dlg = document.getElementById("draw-dialog");
    canvas = document.getElementById("draw-canvas");
    ctx = canvas.getContext("2d");
    hint = document.getElementById("draw-hint");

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
      if (c) { state.color = c.dataset.drawColor; if (state.tool === "eraser") state.tool = "pen"; syncTools(); return; }
      const s = e.target.closest("[data-draw-size]");
      if (s) { state.size = Number(s.dataset.drawSize); if (state.tool === "eraser") state.tool = "pen"; syncTools(); return; }
      const t = e.target.closest("[data-draw-tool]");
      if (t) { state.tool = t.dataset.drawTool; syncTools(); return; }
      const a = e.target.closest("[data-draw-action]");
      if (!a) return;
      const act = a.dataset.drawAction;
      if (act === "undo") undo();
      else if (act === "clear") { if (state.strokes.length) { pushHistory(); state.strokes = []; redraw(); syncTools(); } }
      else if (act === "cancel") finish(null);
      else if (act === "done") finish({ w: W, h: H, strokes: state.strokes.map(({ c, s, k, p }) => (k ? { c, s, k, p } : { c, s, p })) });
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
    dlg.querySelectorAll("[data-draw-color]").forEach((b) => b.classList.toggle("on", state.tool !== "eraser" && b.dataset.drawColor === state.color));
    dlg.querySelectorAll("[data-draw-size]").forEach((b) => b.classList.toggle("on", Number(b.dataset.drawSize) === state.size));
    dlg.querySelectorAll("[data-draw-tool]").forEach((b) => b.classList.toggle("on", b.dataset.drawTool === state.tool));
    dlg.querySelector("[data-draw-action=undo]").disabled = !state.history.length;
    canvas.classList.toggle("erasing", state.tool === "eraser");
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
      ctx.stroke(new Path2D(strokeD(s)));
    });
  }

  function toLogical(e) {
    const r = canvas.getBoundingClientRect();
    return [round1(((e.clientX - r.left) / r.width) * W), round1(((e.clientY - r.top) / r.height) * H)];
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
      const pts = toPts(s.p);
      for (let i = 0; i < pts.length; i++) {
        if (Math.hypot(pts[i][0] - x, pts[i][1] - y) < r + s.s / 2) return false;
        if (s.k === "poly" && i && distToSegment([x, y], pts[i - 1], pts[i]) < r + s.s / 2) return false;
      }
      return true;
    });
    if (state.strokes.length !== before) redraw();
  }

  function showHint(text) {
    if (!hint) return;
    hint.textContent = text;
    hint.classList.add("show");
    clearTimeout(showHint.t);
    showHint.t = setTimeout(() => hint.classList.remove("show"), text.length > 20 ? 3200 : 1200);
  }

  /** Pen only: if the pointer rests for HOLD_MS, try to turn the stroke into a shape. */
  function armHold() {
    clearTimeout(state.holdTimer);
    if (state.tool !== "pen" || state.snapped) return;
    state.holdTimer = setTimeout(() => {
      if (!state || !state.current || state.drag !== "draw") return;
      const shape = recognize(state.current.p);
      if (!shape) return;
      state.current = { c: state.current.c, s: state.current.s, k: "poly", p: shape.p };
      state.snapped = true;
      if (navigator.vibrate) navigator.vibrate(12);
      showHint({ line: "Line", triangle: "Triangle", rect: "Rectangle", quad: "Shape", circle: "Circle", ellipse: "Ellipse" }[shape.shape] || "Shape");
      redraw();
    }, HOLD_MS);
  }

  function onDown(e) {
    if (!state) return;
    canvas.setPointerCapture(e.pointerId);
    const [x, y] = toLogical(e);
    pushHistory();
    state.snapped = false;
    if (state.tool === "eraser") { state.drag = "erase"; eraseAt(x, y); return; }
    if (SHAPE_TOOLS.includes(state.tool)) {
      state.drag = "shape";
      state.origin = [x, y];
      state.end = [x, y];
      state.current = { c: state.color, s: state.size, k: "poly", p: shapePoints(state.tool, x, y, x, y, state.size) };
      redraw();
      return;
    }
    state.drag = "draw";
    state.current = { c: state.color, s: state.size, p: [x, y] };
    armHold();
    redraw();
  }

  function onMove(e) {
    if (!state || !state.drag) return;
    const [x, y] = toLogical(e);
    if (state.drag === "erase") return eraseAt(x, y);
    if (state.drag === "shape") {
      const [ox, oy] = state.origin;
      let tx = x, ty = y;
      if (e.shiftKey && (state.tool === "rect" || state.tool === "ellipse")) {
        const d = Math.max(Math.abs(tx - ox), Math.abs(ty - oy));
        tx = ox + Math.sign(tx - ox || 1) * d;
        ty = oy + Math.sign(ty - oy || 1) * d;
      }
      state.end = [tx, ty];
      state.current.p = shapePoints(state.tool, ox, oy, tx, ty, state.size);
      redraw();
      return;
    }
    if (state.snapped) return;
    const p = state.current.p;
    if (Math.hypot(p[p.length - 2] - x, p[p.length - 1] - y) < 2) return; // small jitter doesn't cancel the hold
    p.push(x, y);
    armHold();
    redraw();
  }

  function onUp() {
    if (!state || !state.drag) return;
    clearTimeout(state.holdTimer);
    if ((state.drag === "draw" || state.drag === "shape") && state.current) {
      // A tap with a shape tool (no real drag) shouldn't leave a dot behind.
      const tiny = state.drag === "shape" && Math.hypot(state.origin[0] - state.end[0], state.origin[1] - state.end[1]) < 3;
      if (!tiny) state.strokes.push(state.current);
      else state.history.pop();
    } else if (state.drag === "erase" && state.history.length && state.history[state.history.length - 1].length === state.strokes.length) {
      state.history.pop();
    }
    state.current = null;
    state.drag = null;
    redraw();
    syncTools();
  }

  function finish(result) {
    if (!state) return;
    clearTimeout(state.holdTimer);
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
      state = {
        strokes: src.map((s) => ({ c: safeColor(s.c), s: Number(s.s) || 3, k: s.k === "poly" ? "poly" : undefined, p: s.p.slice() })),
        color: "ink", size: SIZES[0], tool: "pen", history: [], current: null, drag: null, resolve
      };
      dlg.showModal();
      syncTools();
      requestAnimationFrame(fit);
      try {
        if (!localStorage.getItem("ss-draw-tip")) {
          localStorage.setItem("ss-draw-tip", "1");
          setTimeout(() => showHint("Tip: hold still at the end of a stroke to make it a perfect shape"), 400);
        }
      } catch (e) { /* ignore */ }
    });
  }

  window.SSDrawing = { open, toSVG, empty, recognize };
})();
