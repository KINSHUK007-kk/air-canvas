/* ============================================================================
   Air Canvas — main application logic
   ----------------------------------------------------------------------------
   Pipeline:  webcam  ->  MediaPipe Hands  ->  landmarks  ->  gesture logic
              ->  draw on <canvas>  /  hover the in-canvas toolbar.

   Two stacked canvases share one coordinate space:
     • #overlay : the mirrored camera feed + hand skeleton + cursor  (redrawn every frame)
     • #draw    : the persistent artwork that actually gets saved      (never auto-cleared)
   ========================================================================== */

'use strict';

/* ----------------------------- DOM handles ------------------------------ */
const videoEl    = document.getElementById('video');
const overlay    = document.getElementById('overlay');
const drawCanvas = document.getElementById('draw');
const octx       = overlay.getContext('2d');
const dctx       = drawCanvas.getContext('2d');

const toolbarEl  = document.getElementById('toolbar');
const colorRowEl = document.getElementById('colorRow');
const sizeSlider = document.getElementById('sizeSlider');
const hintEl     = document.getElementById('hint');
const cameraBadge= document.getElementById('cameraBadge');
const airCursor  = document.getElementById('airCursor');

/* --------------------------- application state -------------------------- */
const COLORS = [
  { name: 'White',  hex: '#ffffff' },
  { name: 'Red',    hex: '#ff4d5e' },
  { name: 'Green',  hex: '#38e17f' },
  { name: 'Blue',   hex: '#4d8bff' },
  { name: 'Cyan',   hex: '#38e1ff' },
  { name: 'Yellow', hex: '#ffd34d' },
  { name: 'Violet', hex: '#a97bff' },
];

/* Live camera filters cycled inside the two-hand rectangle. Each fn edits one
   RGBA pixel in place (d = pixel array, i = offset of the red channel). */
const FILTERS = [
  { name: 'B&W', fn: (d, i) => { const v = 0.299*d[i] + 0.587*d[i+1] + 0.114*d[i+2]; d[i]=d[i+1]=d[i+2]=v; } },
  { name: 'Red', fn: (d, i) => { const v = 0.299*d[i] + 0.587*d[i+1] + 0.114*d[i+2]; d[i]=v; d[i+1]=v*0.15; d[i+2]=v*0.15; } },
  { name: 'Negative', fn: (d, i) => { d[i]=255-d[i]; d[i+1]=255-d[i+1]; d[i+2]=255-d[i+2]; } },
  { name: 'Sepia', fn: (d, i) => { const r=d[i], g=d[i+1], b=d[i+2];
      d[i]=Math.min(255, r*0.393+g*0.769+b*0.189);
      d[i+1]=Math.min(255, r*0.349+g*0.686+b*0.168);
      d[i+2]=Math.min(255, r*0.272+g*0.534+b*0.131); } },
  { name: 'Cyan', fn: (d, i) => { const v = 0.299*d[i] + 0.587*d[i+1] + 0.114*d[i+2]; d[i]=v*0.1; d[i+1]=v; d[i+2]=v; } },
];

const state = {
  tool: 'brush',          // 'brush' | 'eraser'
  color: COLORS[0].hex,
  size: 6,
  showCam: true,
  mirror: true,           // mirror the feed for natural "selfie" interaction
  facing: 'user',         // 'user' = front camera, 'environment' = back (mobile)
  hoverId: null,          // id of the toolbar chip currently hovered
  dwellStart: 0,          // timestamp when the current hover began (for dwell-select)

  // ---- object model: each drawn shape is its own selectable/movable object ----
  strokes: [],            // committed objects: { points:[{x,y}], color, size, bbox }
  current: null,          // the stroke being drawn right now (not yet committed)
  dirty: true,            // does the artwork bitmap need re-rendering this frame?

  // ---- pinch-to-move a single object ----
  moving: false,          // has a pinch been latched this gesture?
  selectedIndex: null,    // index into strokes of the grabbed object (null = grabbed empty air)
  moveAnchor: null,       // pinch point where the grab started
  moveOrigin: null,       // deep copy of the grabbed object's points at grab time

  // ---- undo / redo ----
  redo: [],               // objects removed by undo, waiting to be re-added

  // ---- two-hand camera filter ----
  filterIndex: 0,         // which FILTERS entry is active
  lastFilterSwitch: 0,    // timestamp of the last pinch-to-cycle (debounce)
  pinchWasOpen: true,     // edge-detect: was the pinch released since last switch?

  // ---- air cursor over the whole page (pinch-to-click any control) ----
  uiClickLatch: false,    // has this pinch already fired a UI click?
  airHoverEl: null,       // DOM control currently highlighted by the air cursor
};

const DWELL_MS = 650;     // how long to hover a toolbar item to trigger it

/* ============================================================================
   1. TOOLBAR — build the in-canvas hit-boxes that the finger can hover.
      Each item has an id, a type, and a rectangle (filled in on layout()).
   ========================================================================== */
const toolbarItems = [
  ...COLORS.map(c => ({ id: 'col:' + c.hex, type: 'color', value: c.hex, label: c.name })),
  { id: 'tool:brush',  type: 'tool',   value: 'brush',  label: '🖌' },
  { id: 'tool:eraser', type: 'tool',   value: 'eraser', label: '🧽' },
  { id: 'act:clear',   type: 'action', value: 'clear',  label: '🗑' },
  { id: 'act:save',    type: 'action', value: 'save',   label: '💾' },
];

function buildToolbar() {
  toolbarEl.innerHTML = '';
  for (const item of toolbarItems) {
    const el = document.createElement('div');
    el.className = 'tool-chip' + (item.type === 'color' ? ' is-color' : '');
    el.dataset.id = item.id;
    if (item.type === 'color') el.style.setProperty('--c', item.value);
    else el.textContent = item.label;
    el.appendChild(Object.assign(document.createElement('div'), { className: 'ring' }));
    toolbarEl.appendChild(el);
    item.el = el;
  }
  refreshActiveChips();
}

/* Cache each chip's rectangle relative to the canvas, so we can hit-test the
   fingertip against it. Recomputed on resize. */
function layoutToolbar() {
  const base = overlay.getBoundingClientRect();
  for (const item of toolbarItems) {
    const r = item.el.getBoundingClientRect();
    // store in the canvas' *internal pixel* space
    const sx = overlay.width / base.width;
    const sy = overlay.height / base.height;
    item.rect = {
      x: (r.left - base.left) * sx,
      y: (r.top  - base.top ) * sy,
      w: r.width  * sx,
      h: r.height * sy,
    };
  }
}

function refreshActiveChips() {
  for (const item of toolbarItems) {
    const active =
      (item.type === 'color' && item.value === state.color && state.tool === 'brush') ||
      (item.type === 'tool'  && item.value === state.tool);
    item.el.classList.toggle('active', active);
  }
}

/* ============================================================================
   2. RIGHT-PANEL controls (mouse/touch fallback so it works without a webcam).
   ========================================================================== */
function buildColorRow() {
  colorRowEl.innerHTML = '';
  COLORS.forEach(c => {
    const dot = document.createElement('button');
    dot.className = 'color-dot';
    dot.style.background = c.hex;
    dot.title = c.name;
    dot.onclick = () => setColor(c.hex);
    dot.dataset.hex = c.hex;
    colorRowEl.appendChild(dot);
  });
  syncColorRow();
}
function syncColorRow() {
  [...colorRowEl.children].forEach(d =>
    d.classList.toggle('active', d.dataset.hex === state.color && state.tool === 'brush'));
}

document.querySelectorAll('.btn[data-action]').forEach(btn => {
  btn.onclick = () => handleAction(btn.dataset.action);
});
sizeSlider.addEventListener('input', () => setSize(+sizeSlider.value));

function handleAction(action) {
  switch (action) {
    case 'brush':       setTool('brush');  break;
    case 'eraser':      setTool('eraser'); break;
    case 'clear':       clearCanvas();     break;
    case 'save':        saveImage();       break;
    case 'undo':        undo();            break;
    case 'redo':        redo();            break;
    case 'toggleCam':   state.showCam = !state.showCam; break;
    case 'toggleMirror':state.mirror  = !state.mirror;  break;
    case 'switchCam':   switchCamera(); break;
  }
}

// keyboard shortcuts: Ctrl+Z undo, Ctrl+Y / Ctrl+Shift+Z redo
window.addEventListener('keydown', (e) => {
  if (!(e.ctrlKey || e.metaKey)) return;
  const k = e.key.toLowerCase();
  if (k === 'z' && !e.shiftKey) { e.preventDefault(); undo(); }
  else if (k === 'y' || (k === 'z' && e.shiftKey)) { e.preventDefault(); redo(); }
});

/* ------------------------------ setters -------------------------------- */
function setTool(t)  { state.tool = t;  updateStatus(); refreshActiveChips(); syncColorRow();
  document.querySelectorAll('.btn[data-action="brush"],.btn[data-action="eraser"]')
    .forEach(b => b.classList.toggle('active', b.dataset.action === t)); }
function setColor(hex){ state.color = hex; state.tool = 'brush'; updateStatus(); refreshActiveChips(); syncColorRow(); setTool('brush'); }
function setSize(px)  { state.size = px; sizeSlider.value = px; updateStatus(); }

function clearCanvas() {
  state.strokes = [];
  state.current = null;
  state.redo = [];
  state.dirty = true;
  flash('Canvas cleared');
}

function saveImage() {
  // Composite a dark background + the artwork so the PNG isn't transparent.
  const out = document.createElement('canvas');
  out.width = drawCanvas.width; out.height = drawCanvas.height;
  const o = out.getContext('2d');
  o.fillStyle = '#0a0f1c';
  o.fillRect(0, 0, out.width, out.height);
  o.drawImage(drawCanvas, 0, 0);
  const a = document.createElement('a');
  a.download = 'air-canvas-' + Date.now() + '.png';
  a.href = out.toDataURL('image/png');
  a.click();
  flash('Saved PNG ✓');
}

/* --------------------------- status readout ---------------------------- */
function updateStatus() {
  document.getElementById('statTool').textContent = state.tool === 'brush' ? 'Brush' : 'Eraser';
  document.getElementById('statSize').textContent = state.size + ' px';
  document.getElementById('sizeLabel').textContent = state.size + ' px';
  const swatch = document.getElementById('statColorSwatch');
  swatch.style.background = state.tool === 'eraser' ? 'transparent' : state.color;
  swatch.style.boxShadow  = state.tool === 'eraser' ? '0 0 0 2px var(--danger)' : ('0 0 8px ' + state.color);
  document.getElementById('sizeDot').style.width  = state.size + 'px';
  document.getElementById('sizeDot').style.height = state.size + 'px';
  document.getElementById('sizeDot').style.background = state.tool === 'eraser' ? '#fff' : state.color;
}

let flashTimer = null;
function flash(msg, isError = false) {
  hintEl.textContent = msg;
  hintEl.classList.toggle('error', isError);
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => {
    hintEl.classList.remove('error');
    hintEl.textContent = '☝️ draw · ✌️ move cursor over panels · 🤏 pinch = click / grab';
  }, 2200);
}

/* ============================================================================
   3. CANVAS SIZING — keep both canvases at the camera's native resolution
      so drawing coordinates map 1:1 to what MediaPipe reports.
   ========================================================================== */
function sizeCanvases(w, h) {
  [overlay, drawCanvas].forEach(cv => {
    if (cv.width !== w || cv.height !== h) {
      // Preserve existing artwork when the draw canvas is resized.
      if (cv === drawCanvas && cv.width) {
        const snap = dctx.getImageData(0, 0, cv.width, cv.height);
        cv.width = w; cv.height = h;
        dctx.putImageData(snap, 0, 0);
      } else {
        cv.width = w; cv.height = h;
      }
    }
  });
  layoutToolbar();
}
window.addEventListener('resize', layoutToolbar);

/* ============================================================================
   4. GESTURE LOGIC
      Landmarks are the 21 points MediaPipe returns (normalized 0..1).
      We decide which fingers are "up" and derive the interaction mode.
   ========================================================================== */
// MediaPipe landmark indices
const TIP  = { thumb: 4, index: 8, middle: 12, ring: 16, pinky: 20 };
const PIP  = { index: 6, middle: 10, ring: 14, pinky: 18 };

function fingersUp(lm, handedness) {
  // For the four fingers: tip is above (smaller y) its PIP joint => extended.
  const up = {
    index:  lm[TIP.index] .y < lm[PIP.index] .y,
    middle: lm[TIP.middle].y < lm[PIP.middle].y,
    ring:   lm[TIP.ring]  .y < lm[PIP.ring]  .y,
    pinky:  lm[TIP.pinky] .y < lm[PIP.pinky] .y,
  };
  // Thumb: compare x against its IP joint; direction depends on which hand.
  const isRight = handedness === 'Right';
  up.thumb = isRight ? lm[TIP.thumb].x < lm[3].x : lm[TIP.thumb].x > lm[3].x;
  return up;
}

/* Map a normalized landmark to internal canvas pixels (respecting mirroring). */
function toCanvas(lm) {
  const x = (state.mirror ? (1 - lm.x) : lm.x) * overlay.width;
  const y = lm.y * overlay.height;
  return { x, y };
}

/* Detect a pinch (thumb tip ~touching index tip). We normalise the tip-to-tip
   distance by palm size so it works at any distance from the camera. Returns
   the pinch state plus the pinch point (midpoint of the two tips) in canvas px. */
function detectPinch(lm) {
  const dx = lm[TIP.thumb].x - lm[TIP.index].x;
  const dy = lm[TIP.thumb].y - lm[TIP.index].y;
  const dist = Math.hypot(dx, dy);
  const palm = Math.hypot(lm[0].x - lm[5].x, lm[0].y - lm[5].y) || 1;  // wrist -> index MCP
  const mid = { x: (lm[TIP.thumb].x + lm[TIP.index].x) / 2,
                y: (lm[TIP.thumb].y + lm[TIP.index].y) / 2 };
  return { isPinch: dist / palm < 0.45, point: toCanvas(mid) };
}

/* ============================================================================
   5. PER-FRAME HANDLER — MediaPipe calls this with detection results.
   ========================================================================== */
function onResults(results) {
  const w = results.image.width, h = results.image.height;
  sizeCanvases(w, h);

  // --- draw the camera feed (mirrored) on the overlay ---
  octx.save();
  octx.clearRect(0, 0, overlay.width, overlay.height);
  if (state.mirror) { octx.translate(overlay.width, 0); octx.scale(-1, 1); }
  if (state.showCam) {
    octx.globalAlpha = 0.9;
    octx.drawImage(results.image, 0, 0, overlay.width, overlay.height);
  } else {
    octx.fillStyle = '#05070d';
    octx.fillRect(0, 0, overlay.width, overlay.height);
  }
  octx.restore();
  cameraBadge.style.opacity = state.showCam ? 1 : 0.35;

  const nHands = results.multiHandLandmarks ? results.multiHandLandmarks.length : 0;
  if (nHands === 0) {
    endStroke();
    endMove();
    clearAirHover(); highlightChip(null);
    airCursor.className = 'air-cursor hidden';
    renderArtwork();
    document.getElementById('statMode').textContent = 'No hand';
    return;
  }

  // ===== TWO HANDS: framing rectangle + live camera filter =====
  if (nHands >= 2) {
    endStroke(); endMove(); clearAirHover(); highlightChip(null);
    airCursor.className = 'air-cursor hidden';
    for (const h of results.multiHandLandmarks) drawSkeleton(h);
    handleTwoHandFilter(results.multiHandLandmarks[0], results.multiHandLandmarks[1]);
    renderArtwork();
    return;
  }

  const lm = results.multiHandLandmarks[0];
  const handedness = results.multiHandedness?.[0]?.label || 'Right';
  const up = fingersUp(lm, handedness);
  const pinch = detectPinch(lm);
  drawSkeleton(lm);

  // ---- the air cursor lives in PAGE coordinates so it can reach the side
  //      panels, not just the canvas. Map the fingertip to the whole window. ----
  const sp = screenPoint(lm[TIP.index]);
  const rect = drawCanvas.getBoundingClientRect();
  const overCanvas = sp.sx >= rect.left && sp.sx <= rect.right &&
                     sp.sy >= rect.top  && sp.sy <= rect.bottom;
  const canvasPt = {
    x: (sp.sx - rect.left) / rect.width  * drawCanvas.width,
    y: (sp.sy - rect.top)  / rect.height * drawCanvas.height,
  };
  // which DOM control is under the cursor (only look outside the canvas)?
  const uiEl = overCanvas ? null : controlAt(sp.sx, sp.sy);
  // which in-canvas top-toolbar chip is under the cursor?
  const chip = overCanvas ? toolbarItems.find(it => it.rect && inRect(canvasPt, it.rect)) : null;

  const drawMode = up.index && !up.middle && !up.ring && !up.pinky;   // ☝️  draw / point
  const navMode  = up.index &&  up.middle && !up.ring && !up.pinky;   // ✌️  travel without drawing

  let mode = 'Idle', cursorKind = 'idle';

  if (pinch.isPinch) {
    endStroke();
    if (uiEl) {                                   // 🤏 click a side-panel control
      setAirHover(uiEl); highlightChip(null);
      clickControl(uiEl, sp.sx);
      mode = 'Click'; cursorKind = 'click';
    } else if (chip) {                            // 🤏 click a top-toolbar chip
      highlightChip(chip); clearAirHover();
      if (!state.uiClickLatch) { state.uiClickLatch = true; activateChip(chip.id); pulse(chip.el); }
      mode = 'Click'; cursorKind = 'click';
    } else if (overCanvas) {                       // 🤏 grab & move a shape
      clearAirHover(); highlightChip(null);
      handleMove(canvasPt);
      mode = 'Move'; cursorKind = 'move';
    } else { endMove(); }
  } else {
    endMove();
    state.uiClickLatch = false;                    // pinch released -> re-arm clicks
    if (drawMode && overCanvas && !chip) {         // ☝️ draw on the canvas
      clearAirHover(); highlightChip(null);
      strokeTo(canvasPt);
      mode = state.tool === 'eraser' ? 'Erasing' : 'Drawing';
      cursorKind = state.tool;
    } else {                                        // pointing / navigating over UI
      endStroke();
      setAirHover(uiEl); highlightChip(chip);
      mode = navMode ? 'Navigate' : 'Point'; cursorKind = 'point';
    }
  }

  document.getElementById('statMode').textContent = mode;
  positionAirCursor(sp.sx, sp.sy, cursorKind);

  renderArtwork();          // repaint the shapes if anything changed this frame
  drawSelectionBox();       // outline the grabbed object on the overlay
}

/* ===================== AIR CURSOR (whole-page pointer) =====================
   The fingertip drives a floating cursor across the entire window so it can
   operate the side panels too, and PINCH acts as a click. Mouse still works
   because we never disable the real controls. */

/* Fingertip -> page pixels (respecting the mirror so it feels like a selfie). */
function screenPoint(lm) {
  return {
    sx: (state.mirror ? (1 - lm.x) : lm.x) * window.innerWidth,
    sy: lm.y * window.innerHeight,
  };
}

/* The interactive control under a page point, if any (button / color / slider). */
function controlAt(sx, sy) {
  const el = document.elementFromPoint(sx, sy);
  if (!el) return null;
  return el.closest('.btn[data-action], .color-dot, #sizeSlider');
}

/* Move + restyle the floating cursor element. */
function positionAirCursor(sx, sy, kind) {
  const c = airCursor;
  c.style.left = sx + 'px';
  c.style.top  = sy + 'px';
  c.className = 'air-cursor ' + kind;
  // reflect the live brush color/size when drawing
  if (kind === 'brush') {
    c.style.width = c.style.height = Math.max(14, state.size) + 'px';
    c.style.background = state.color;
  } else {
    c.style.width = c.style.height = '';
    c.style.background = '';
  }
}

/* Highlight (and remember) the control under the cursor. */
function setAirHover(el) {
  if (state.airHoverEl === el) return;
  if (state.airHoverEl) state.airHoverEl.classList.remove('air-hover');
  state.airHoverEl = el;
  if (el) el.classList.add('air-hover');
}
function clearAirHover() { setAirHover(null); }

/* Fire the action of whatever control was pinched (once per pinch, except the
   slider which tracks continuously while pinched). */
function clickControl(el, sx) {
  if (el.id === 'sizeSlider') { setSliderFromX(sx); return; }   // continuous
  if (state.uiClickLatch) return;
  state.uiClickLatch = true;
  if (el.dataset.action) { handleAction(el.dataset.action); pulse(el); }
  else if (el.classList.contains('color-dot')) { setColor(el.dataset.hex); pulse(el); }
}
function setSliderFromX(sx) {
  const r = sizeSlider.getBoundingClientRect();
  const t = Math.min(1, Math.max(0, (sx - r.left) / r.width));
  setSize(Math.round(2 + t * (40 - 2)));
}

/* Activate a top-toolbar chip by its id ('col:#fff' | 'tool:brush' | 'act:clear'). */
function activateChip(id) {
  const [kind, val] = id.split(':');
  if (kind === 'col')  setColor(val);
  if (kind === 'tool') setTool(val);
  if (kind === 'act' && val === 'clear') clearCanvas();
  if (kind === 'act' && val === 'save')  saveImage();
}
function highlightChip(chip) {
  for (const it of toolbarItems) it.el.classList.toggle('hover', it === chip);
}

/* A quick visual "clicked" pulse on any element. */
function pulse(el) {
  el.classList.add('air-pulse');
  setTimeout(() => el.classList.remove('air-pulse'), 220);
}

/* Highlight the currently grabbed object so the user sees what they picked up.
   Drawn on the overlay (not the artwork) so it never ends up in the saved PNG. */
function drawSelectionBox() {
  if (state.selectedIndex === null) return;
  const s = state.strokes[state.selectedIndex];
  if (!s) return;
  const b = s.bbox;
  octx.save();
  octx.strokeStyle = '#a97bff';
  octx.lineWidth = 2;
  octx.setLineDash([7, 5]);
  octx.strokeRect(b.minX, b.minY, b.maxX - b.minX, b.maxY - b.minY);
  // little corner handles
  octx.setLineDash([]);
  octx.fillStyle = '#a97bff';
  for (const [cx, cy] of [[b.minX, b.minY], [b.maxX, b.minY], [b.minX, b.maxY], [b.maxX, b.maxY]]) {
    octx.fillRect(cx - 4, cy - 4, 8, 8);
  }
  octx.restore();
}

/* ============================================================================
   OBJECT MODEL
   Every shape you draw is stored as its own object (a list of points + style)
   instead of being flattened into one bitmap. That's what lets you later pinch
   ONE shape and move just it. The draw canvas is re-rendered from these objects
   whenever something changes (state.dirty).
   ========================================================================== */

/* Axis-aligned bounding box of a point list, padded by the stroke thickness. */
function computeBBox(points, size) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of points) {
    if (p.x < minX) minX = p.x; if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x; if (p.y > maxY) maxY = p.y;
  }
  const pad = size / 2 + 6;
  return { minX: minX - pad, minY: minY - pad, maxX: maxX + pad, maxY: maxY + pad };
}

/* Render one object onto a given 2D context. */
function paintStroke(ctx, s) {
  if (s.points.length === 0) return;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = s.color;
  ctx.lineWidth = s.size;
  ctx.shadowColor = s.color;
  ctx.shadowBlur = Math.max(2, s.size * 0.5);
  ctx.beginPath();
  ctx.moveTo(s.points[0].x, s.points[0].y);
  if (s.points.length === 1) { ctx.lineTo(s.points[0].x + 0.1, s.points[0].y); }
  else for (let i = 1; i < s.points.length; i++) ctx.lineTo(s.points[i].x, s.points[i].y);
  ctx.stroke();
  ctx.shadowBlur = 0;
}

/* Repaint the whole artwork from the object list (only when something changed). */
function renderArtwork() {
  if (!state.dirty) return;
  dctx.clearRect(0, 0, drawCanvas.width, drawCanvas.height);
  for (const s of state.strokes) paintStroke(dctx, s);
  if (state.current) paintStroke(dctx, state.current);
  state.dirty = false;
}

/* Which object is under a point? Returns the topmost (most recently drawn). */
function hitTest(pt) {
  for (let i = state.strokes.length - 1; i >= 0; i--) {
    const b = state.strokes[i].bbox;
    if (pt.x >= b.minX && pt.x <= b.maxX && pt.y >= b.minY && pt.y <= b.maxY) return i;
  }
  return null;
}

/* ------------------------- drawing a stroke ---------------------------- */
function strokeTo(pt) {
  if (state.tool === 'eraser') {          // eraser = delete whole objects it touches
    const hit = hitTest(pt);
    if (hit !== null) { state.strokes.splice(hit, 1); state.dirty = true; }
    return;
  }
  if (!state.current) {                    // start a new object
    state.current = { points: [pt], color: state.color, size: state.size };
  } else {
    state.current.points.push(pt);
  }
  state.dirty = true;
}

/* Commit the in-progress object into the persistent list. */
function endStroke() {
  if (state.current) {
    state.current.bbox = computeBBox(state.current.points, state.current.size);
    state.strokes.push(state.current);
    state.current = null;
    state.redo = [];        // a fresh stroke invalidates the redo history
    state.dirty = true;
  }
}

/* ------------------ pinch to select + move ONE object ------------------ */
/* On the first pinched frame we hit-test the pinch point against every object
   and latch onto the one underneath (e.g. pinch inside/near a square). While
   the pinch holds we translate just that object's points by the drag delta. */
function handleMove(pt) {
  if (!state.moving) {
    state.moving = true;
    state.selectedIndex = hitTest(pt);
    if (state.selectedIndex === null) {
      flash('🤏 Nothing here — pinch on a shape to grab it');
      return;
    }
    state.moveAnchor = pt;
    // remember the grabbed object's original points so translation is exact
    state.moveOrigin = state.strokes[state.selectedIndex].points.map(p => ({ x: p.x, y: p.y }));
    flash('🤏 Grabbed a shape — move it anywhere, release to drop');
    return;
  }
  if (state.selectedIndex === null) return;          // grabbed empty air; ignore
  const dx = pt.x - state.moveAnchor.x;
  const dy = pt.y - state.moveAnchor.y;
  const s = state.strokes[state.selectedIndex];
  s.points = state.moveOrigin.map(p => ({ x: p.x + dx, y: p.y + dy }));
  s.bbox = computeBBox(s.points, s.size);
  state.dirty = true;
}
function endMove() {
  state.moving = false;
  state.selectedIndex = null;
  state.moveAnchor = null;
  state.moveOrigin = null;
}

/* ================= TWO-HAND FRAME + LIVE CAMERA FILTER ==================
   Both index fingertips become opposite corners of a rectangle. The camera
   pixels inside that rectangle get the current filter (B&W / Red / Negative /
   Sepia / Cyan). Pinch with EITHER hand to cycle to the next filter. */
function handleTwoHandFilter(lm0, lm1) {
  const a = toCanvas(lm0[TIP.index]);
  const b = toCanvas(lm1[TIP.index]);
  const rect = {
    x: Math.min(a.x, b.x), y: Math.min(a.y, b.y),
    w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y),
  };

  // pinch with either hand cycles the filter (edge-detected + debounced)
  const pinching = detectPinch(lm0).isPinch || detectPinch(lm1).isPinch;
  const now = performance.now();
  if (pinching && state.pinchWasOpen && now - state.lastFilterSwitch > 500) {
    state.filterIndex = (state.filterIndex + 1) % FILTERS.length;
    state.lastFilterSwitch = now;
    state.pinchWasOpen = false;
    flash('Filter: ' + FILTERS[state.filterIndex].name);
  }
  if (!pinching) state.pinchWasOpen = true;

  document.getElementById('statMode').textContent = 'Filter · ' + FILTERS[state.filterIndex].name;

  if (rect.w > 20 && rect.h > 20) applyRegionFilter(rect);

  // corner markers on the two fingertips
  for (const p of [a, b]) {
    octx.beginPath(); octx.arc(p.x, p.y, 7, 0, Math.PI * 2);
    octx.strokeStyle = '#38e1ff'; octx.lineWidth = 2; octx.stroke();
  }
}

/* Apply the active filter to the camera pixels inside a rectangle on the overlay. */
function applyRegionFilter(rect) {
  // clamp to canvas bounds and snap to integers
  let x = Math.max(0, Math.round(rect.x));
  let y = Math.max(0, Math.round(rect.y));
  let w = Math.round(rect.w), h = Math.round(rect.h);
  if (x + w > overlay.width)  w = overlay.width  - x;
  if (y + h > overlay.height) h = overlay.height - y;
  if (w <= 0 || h <= 0) return;

  const img = octx.getImageData(x, y, w, h);
  const d = img.data;
  const fn = FILTERS[state.filterIndex].fn;
  for (let i = 0; i < d.length; i += 4) fn(d, i);
  octx.putImageData(img, x, y);

  // neon frame + label so the effect region is obvious
  octx.save();
  octx.strokeStyle = '#38e1ff';
  octx.lineWidth = 3;
  octx.shadowColor = '#38e1ff'; octx.shadowBlur = 12;
  octx.strokeRect(x, y, w, h);
  octx.shadowBlur = 0;
  octx.fillStyle = '#38e1ff';
  octx.font = 'bold 18px Segoe UI, sans-serif';
  octx.fillText('▚ ' + FILTERS[state.filterIndex].name, x + 8, y + 24);
  octx.restore();
}

/* ------------------------------ undo / redo ---------------------------- */
function undo() {
  endStroke();
  if (state.strokes.length === 0) { flash('Nothing to undo'); return; }
  state.redo.push(state.strokes.pop());
  state.dirty = true;
  flash('Undo');
}
function redo() {
  if (state.redo.length === 0) { flash('Nothing to redo'); return; }
  state.strokes.push(state.redo.pop());
  state.dirty = true;
  flash('Redo');
}

/* ------------------------- hover / dwell select ------------------------ */
function handleHover(pt) {
  const hit = toolbarItems.find(it => it.rect && inRect(pt, it.rect));
  if (!hit) { clearHover(); return; }

  if (state.hoverId !== hit.id) {
    clearHover();
    state.hoverId = hit.id;
    state.dwellStart = performance.now();
    hit.el.classList.add('hover');
  }

  // dwell progress -> when full, trigger the item
  const elapsed = performance.now() - state.dwellStart;
  const pct = Math.min(1, elapsed / DWELL_MS);
  hit.el.querySelector('.ring').style.borderColor =
    `rgba(56,225,255,${0.15 + 0.85 * pct})`;

  if (elapsed >= DWELL_MS) {
    triggerItem(hit);
    // brief cool-down so it doesn't fire repeatedly
    state.dwellStart = performance.now() + 400;
  }
}
function clearHover() {
  if (state.hoverId) {
    const prev = toolbarItems.find(it => it.id === state.hoverId);
    if (prev) { prev.el.classList.remove('hover'); prev.el.querySelector('.ring').style.borderColor = 'transparent'; }
  }
  state.hoverId = null;
}
function triggerItem(item) {
  if (item.type === 'color')  setColor(item.value);
  if (item.type === 'tool')   setTool(item.value);
  if (item.type === 'action' && item.value === 'clear') clearCanvas();
  if (item.type === 'action' && item.value === 'save')  saveImage();
}
function inRect(p, r) { return p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h; }

/* ---------------------------- overlay art ------------------------------ */
function drawSkeleton(lm) {
  // Map normalized -> mirrored canvas points for the connectors.
  const pts = lm.map(toCanvas);
  const CONNECTIONS = window.HAND_CONNECTIONS;
  octx.lineWidth = 2;
  octx.strokeStyle = 'rgba(56,225,255,0.55)';
  if (CONNECTIONS) {
    for (const [a, b] of CONNECTIONS) {
      octx.beginPath(); octx.moveTo(pts[a].x, pts[a].y); octx.lineTo(pts[b].x, pts[b].y); octx.stroke();
    }
  }
  for (const p of pts) {
    octx.beginPath(); octx.arc(p.x, p.y, 3, 0, Math.PI * 2);
    octx.fillStyle = 'rgba(124,92,255,0.9)'; octx.fill();
  }
}

function drawCursor(pt, mode) {
  const r = Math.max(8, state.size);
  octx.save();
  octx.beginPath();
  octx.arc(pt.x, pt.y, r, 0, Math.PI * 2);
  if (mode === 'eraser')      { octx.strokeStyle = '#ff5c7a'; octx.lineWidth = 2; octx.stroke(); }
  else if (mode === 'select') { octx.strokeStyle = '#38e1ff'; octx.lineWidth = 2; octx.setLineDash([4,4]); octx.stroke(); }
  else if (mode === 'move')   { // four-way "grab" cursor in violet
    octx.strokeStyle = '#a97bff'; octx.lineWidth = 2.5; octx.stroke();
    octx.beginPath();
    octx.moveTo(pt.x - r - 6, pt.y); octx.lineTo(pt.x + r + 6, pt.y);
    octx.moveTo(pt.x, pt.y - r - 6); octx.lineTo(pt.x, pt.y + r + 6);
    octx.stroke();
  }
  else if (mode === 'idle')   { octx.strokeStyle = 'rgba(255,255,255,0.4)'; octx.lineWidth = 1.5; octx.stroke(); }
  else { octx.fillStyle = state.color; octx.globalAlpha = 0.9; octx.fill(); }  // brush: filled dot in the pen color
  octx.restore();
}

/* ============================================================================
   6. BOOTSTRAP — configure MediaPipe Hands and start the camera.
   ========================================================================== */
// phones are slower and have front/back cameras -> tune for them
const IS_MOBILE = /Mobi|Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
let hands = null;      // the MediaPipe Hands instance (built once)
let camera = null;     // the current Camera (rebuilt when switching front/back)

async function startCamera() {
  if (camera) { try { await camera.stop(); } catch (_) {} }
  camera = new Camera(videoEl, {
    onFrame: async () => { await hands.send({ image: videoEl }); },
    width:  IS_MOBILE ? 480 : 960,     // smaller capture = smoother on phones
    height: IS_MOBILE ? 640 : 720,
    facingMode: state.facing,          // 'user' (front/selfie) or 'environment' (back)
  });
  await camera.start();
}

/* Flip between the front and back camera (mobile). */
async function switchCamera() {
  state.facing = state.facing === 'user' ? 'environment' : 'user';
  // back camera is not mirrored; front (selfie) is
  state.mirror = state.facing === 'user';
  flash('Camera: ' + (state.facing === 'user' ? 'Front' : 'Back'));
  try { await startCamera(); }
  catch (err) { console.error(err); flash('Could not switch camera', true); }
}

async function main() {
  buildToolbar();
  buildColorRow();
  updateStatus();
  setTool('brush');

  if (typeof Hands === 'undefined') {
    flash('MediaPipe failed to load — check your internet connection.', true);
    return;
  }

  hands = new Hands({
    locateFile: (f) => `https://cdn.jsdelivr.net/npm/@mediapipe/hands/${f}`,
  });
  hands.setOptions({
    maxNumHands: 2,                    // needed for the two-hand filter frame
    modelComplexity: IS_MOBILE ? 0 : 1, // lighter model on phones
    minDetectionConfidence: 0.7,
    minTrackingConfidence: 0.6,
  });
  hands.onResults(onResults);

  // expose the connection list for the skeleton renderer
  window.HAND_CONNECTIONS = window.HAND_CONNECTIONS || (typeof HAND_CONNECTIONS !== 'undefined' ? HAND_CONNECTIONS : null);

  // must be a secure context (https:// or localhost) or the camera is blocked
  if (!window.isSecureContext) {
    flash('Camera needs HTTPS. Open this page over https:// (see README).', true);
  }

  try {
    await startCamera();
    flash('Ready! Raise your index finger to draw.');
  } catch (err) {
    console.error(err);
    flash('Cannot access the camera. Allow permission and reload.', true);
  }
}

window.addEventListener('load', main);
