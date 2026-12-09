/* =========================================================
 *  PixelForge — ブラウザで動くレイヤー対応の画像エディタ
 *  依存ライブラリなし。index.html をブラウザで開くだけで動作します。
 * ========================================================= */
(() => {
'use strict';

/* ================= ユーティリティ ================= */
const $ = (s, r = document) => r.querySelector(s);
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform);
const MOD = IS_MAC ? '⌘' : 'Ctrl+';
const pct = (v) => Math.round(v * 100) + '%';

function createCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  return c;
}
function cloneCanvas(src) {
  const c = createCanvas(src.width, src.height);
  c.getContext('2d').drawImage(src, 0, 0);
  return c;
}
function hexToRgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}
function rgbToHex(r, g, b) {
  return '#' + [r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('');
}
function rgbaStr(hex, a) {
  const { r, g, b } = hexToRgb(hex);
  return `rgba(${r},${g},${b},${a})`;
}
function el(tag, props = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null) continue;
    if (k === 'class') e.className = v;
    else if (k.startsWith('on') && typeof v === 'function') e.addEventListener(k.slice(2), v);
    else if (k in e) e[k] = v;
    else e.setAttribute(k, v);
  }
  for (const c of children) if (c != null) e.append(c);
  return e;
}

const checkerTile = (() => {
  const c = createCanvas(16, 16);
  const x = c.getContext('2d');
  x.fillStyle = '#ffffff'; x.fillRect(0, 0, 16, 16);
  x.fillStyle = '#cccccc'; x.fillRect(0, 0, 8, 8); x.fillRect(8, 8, 8, 8);
  return c;
})();

/* ================= 状態 ================= */
const state = {
  doc: null,            // { width, height, layers: [], active }
  docName: 'untitled',
  tool: 'brush',
  fg: '#000000',
  bg: '#ffffff',
  zoom: 1, panX: 0, panY: 0,
  selection: null,      // { kind: 'rect'|'ellipse'|'poly', x, y, w, h, points, inverted }
  cropRect: null,
  pointer: null,
  modalOpen: false,
  opts: {
    brush: { size: 20, hardness: 0.8, opacity: 1 },
    eraser: { size: 40, hardness: 0.8, opacity: 1 },
    marquee: { kind: 'rect' },
    bucket: { tolerance: 32, contiguous: true, opacity: 1 },
    gradient: { type: 'linear', toTransparent: false, opacity: 1 },
    shape: { kind: 'rect', fill: true, stroke: false, strokeWidth: 4, strokeColor: '#000000', radius: 16, newLayer: true },
    text: { size: 48, font: 'sans-serif', bold: false, italic: false },
  },
};

const view = $('#view');
const vctx = view.getContext('2d');
const workspace = $('#workspace');
const comp = createCanvas(1, 1);
const compCtx = comp.getContext('2d', { willReadFrequently: true });

let dirtyComp = true, renderQueued = false, strokeDirty = false;
let drag = null, panDrag = null, spaceDown = false, antsOffset = 0;
let clipboard = null, textEdit = null, lastPaintPos = null;

/* ================= レイヤー ================= */
let layerSeq = 1;
function makeLayer(w, h, name) {
  const canvas = createCanvas(w, h);
  const id = layerSeq++;
  return {
    id, name: name || `レイヤー ${id}`, canvas, ctx: canvas.getContext('2d'),
    visible: true, opacity: 1, blend: 'source-over', dirty: true,
  };
}
const activeLayer = () => state.doc.layers[state.doc.active];
const markDirty = (...ls) => ls.forEach((l) => { l.dirty = true; });

function insertLayer(l) {
  const d = state.doc;
  d.layers.splice(d.active + 1, 0, l);
  d.active += 1;
}

function checkEditable(layer) {
  if (!layer.visible) { toast('非表示のレイヤーは編集できません'); return false; }
  return true;
}

/* ================= ヒストリー =================
 * 各エントリはドキュメント全体のスナップショット。
 * 変更されていないレイヤーのキャンバスは直前のスナップショットと共有してメモリを節約する。 */
const hist = {
  stack: [], index: -1, max: 60,
  push(label) {
    const d = state.doc;
    const prev = this.stack[this.index] ? this.stack[this.index].snap : null;
    const snap = {
      width: d.width, height: d.height, active: d.active,
      selection: state.selection ? JSON.parse(JSON.stringify(state.selection)) : null,
      layers: d.layers.map((l) => {
        let canvas = null;
        if (!l.dirty && prev) {
          const p = prev.layers.find((pl) => pl.id === l.id);
          if (p && p.canvas.width === l.canvas.width && p.canvas.height === l.canvas.height) canvas = p.canvas;
        }
        if (!canvas) canvas = cloneCanvas(l.canvas);
        l.dirty = false;
        return { id: l.id, name: l.name, visible: l.visible, opacity: l.opacity, blend: l.blend, canvas };
      }),
    };
    this.stack.splice(this.index + 1);
    this.stack.push({ label, snap });
    while (this.stack.length > this.max) this.stack.shift();
    this.index = this.stack.length - 1;
    onDocChanged();
  },
  reset(label) { this.stack = []; this.index = -1; this.push(label); },
  restore(i) {
    if (i < 0 || i >= this.stack.length || drag) return;
    if (textEdit) cancelText();
    const { snap } = this.stack[i];
    state.doc = {
      width: snap.width, height: snap.height, active: snap.active,
      layers: snap.layers.map((s) => {
        const canvas = cloneCanvas(s.canvas);
        return { id: s.id, name: s.name, visible: s.visible, opacity: s.opacity, blend: s.blend, canvas, ctx: canvas.getContext('2d'), dirty: false };
      }),
    };
    state.selection = snap.selection ? JSON.parse(JSON.stringify(snap.selection)) : null;
    state.cropRect = null;
    this.index = i;
    onDocChanged();
    buildOptionsBar();
  },
  undo() { if (this.index > 0) this.restore(this.index - 1); },
  redo() { if (this.index < this.stack.length - 1) this.restore(this.index + 1); },
};

function onDocChanged() {
  requestRender();
  refreshLayersPanel();
  refreshHistoryPanel();
  updateStatus();
}

/* ================= ドキュメント ================= */
function newDocument(w, h, bgColor) {
  const layer = makeLayer(w, h, '背景');
  if (bgColor) { layer.ctx.fillStyle = bgColor; layer.ctx.fillRect(0, 0, w, h); }
  state.doc = { width: w, height: h, layers: [layer], active: 0 };
  state.selection = null;
  state.cropRect = null;
  hist.reset('新規ドキュメント');
  fitToScreen(1);
}

function openImageAsDocument(img, name) {
  const w = img.naturalWidth || img.width, h = img.naturalHeight || img.height;
  const layer = makeLayer(w, h, '背景');
  layer.ctx.drawImage(img, 0, 0);
  state.doc = { width: w, height: h, layers: [layer], active: 0 };
  state.selection = null;
  state.cropRect = null;
  state.docName = name || 'untitled';
  hist.reset('開く');
  fitToScreen(1);
}

function placeImage(img, name) {
  const d = state.doc;
  const iw = img.naturalWidth || img.width, ih = img.naturalHeight || img.height;
  const s = Math.min(1, d.width / iw, d.height / ih);
  const w = iw * s, h = ih * s;
  const l = makeLayer(d.width, d.height, name || '配置した画像');
  l.ctx.imageSmoothingQuality = 'high';
  l.ctx.drawImage(img, (d.width - w) / 2, (d.height - h) / 2, w, h);
  insertLayer(l);
  hist.push('画像を配置');
}

function loadImageFile(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('画像を読み込めませんでした')); };
    img.src = url;
  });
}
const baseName = (n) => (n || 'untitled').replace(/\.[^.]+$/, '');

function confirmDiscard() {
  return hist.stack.length <= 1 || window.confirm('現在の編集内容は破棄されます。続けますか？');
}

/* ================= 選択範囲 ================= */
function selectionPath(s, dx = 0, dy = 0) {
  const p = new Path2D();
  if (s.kind === 'rect') p.rect(s.x + dx, s.y + dy, s.w, s.h);
  else if (s.kind === 'ellipse') {
    p.ellipse(s.x + dx + s.w / 2, s.y + dy + s.h / 2, Math.max(0.01, s.w / 2), Math.max(0.01, s.h / 2), 0, 0, Math.PI * 2);
  } else if (s.kind === 'poly' && s.points.length) {
    p.moveTo(s.points[0].x + dx, s.points[0].y + dy);
    for (const q of s.points) p.lineTo(q.x + dx, q.y + dy);
    p.closePath();
  }
  return p;
}
function clipToSelection(ctx) {
  const s = state.selection;
  if (!s) return;
  const p = new Path2D();
  if (s.inverted) p.rect(0, 0, state.doc.width, state.doc.height);
  p.addPath(selectionPath(s));
  ctx.clip(p, s.inverted ? 'evenodd' : 'nonzero');
}
function selectionBounds(s) {
  const d = state.doc;
  if (s.inverted) return { x: 0, y: 0, w: d.width, h: d.height };
  if (s.kind === 'poly') {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const q of s.points) { x0 = Math.min(x0, q.x); y0 = Math.min(y0, q.y); x1 = Math.max(x1, q.x); y1 = Math.max(y1, q.y); }
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }
  return { x: s.x, y: s.y, w: s.w, h: s.h };
}
function intRect(r, pad = 0) {
  const d = state.doc;
  const x0 = clamp(Math.floor(r.x - pad), 0, d.width), y0 = clamp(Math.floor(r.y - pad), 0, d.height);
  const x1 = clamp(Math.ceil(r.x + r.w + pad), 0, d.width), y1 = clamp(Math.ceil(r.y + r.h + pad), 0, d.height);
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}
function offsetSelection(s, dx, dy) {
  const n = JSON.parse(JSON.stringify(s));
  if (n.kind === 'poly') n.points.forEach((q) => { q.x += dx; q.y += dy; });
  else { n.x += dx; n.y += dy; }
  return n;
}
/** 選択範囲（なければ全体）の内容を切り出す */
function extractSelection(layer) {
  const d = state.doc;
  const b = state.selection ? intRect(selectionBounds(state.selection)) : { x: 0, y: 0, w: d.width, h: d.height };
  if (b.w < 1 || b.h < 1) return null;
  const c = createCanvas(b.w, b.h);
  const x = c.getContext('2d');
  x.translate(-b.x, -b.y);
  clipToSelection(x);
  x.drawImage(layer.canvas, 0, 0);
  return { canvas: c, x: b.x, y: b.y };
}
function clearSelectionOn(ctx) {
  ctx.save();
  clipToSelection(ctx);
  ctx.clearRect(0, 0, state.doc.width, state.doc.height);
  ctx.restore();
}
function dragRect(a, b, square, fromCenter) {
  let dx = b.x - a.x, dy = b.y - a.y;
  if (square) {
    const m = Math.max(Math.abs(dx), Math.abs(dy));
    dx = Math.sign(dx || 1) * m; dy = Math.sign(dy || 1) * m;
  }
  if (fromCenter) return { x: a.x - Math.abs(dx), y: a.y - Math.abs(dy), w: Math.abs(dx) * 2, h: Math.abs(dy) * 2 };
  return { x: Math.min(a.x, a.x + dx), y: Math.min(a.y, a.y + dy), w: Math.abs(dx), h: Math.abs(dy) };
}

/* ================= 描画（ビュー） ================= */
function requestRender(compChanged = true) {
  if (compChanged) { dirtyComp = true; navThumbDirty = true; }
  if (!renderQueued) { renderQueued = true; requestAnimationFrame(render); }
}

function ensureComposite() {
  if (strokeDirty) flushStroke();
  if (!dirtyComp) return;
  const d = state.doc;
  if (comp.width !== d.width || comp.height !== d.height) { comp.width = d.width; comp.height = d.height; }
  else compCtx.clearRect(0, 0, d.width, d.height);
  for (const l of d.layers) {
    if (!l.visible || l.opacity <= 0) continue;
    compCtx.globalAlpha = l.opacity;
    compCtx.globalCompositeOperation = l.blend;
    compCtx.drawImage(l.canvas, 0, 0);
  }
  compCtx.globalAlpha = 1;
  compCtx.globalCompositeOperation = 'source-over';
  dirtyComp = false;
}

function render() {
  renderQueued = false;
  if (!state.doc) return;
  ensureComposite();
  const dpr = window.devicePixelRatio || 1;
  const cw = workspace.clientWidth, ch = workspace.clientHeight;
  const pw = Math.round(cw * dpr), ph = Math.round(ch * dpr);
  if (view.width !== pw || view.height !== ph) { view.width = pw; view.height = ph; }

  const d = state.doc, z = state.zoom, px = state.panX, py = state.panY;
  const dw = d.width * z, dh = d.height * z;
  vctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  vctx.clearRect(0, 0, cw, ch);

  vctx.save();
  vctx.shadowColor = 'rgba(0,0,0,0.6)';
  vctx.shadowBlur = 18;
  vctx.fillStyle = '#fff';
  vctx.fillRect(px, py, dw, dh);
  vctx.restore();
  const pat = vctx.createPattern(checkerTile, 'repeat');
  pat.setTransform(new DOMMatrix().translate(px, py));
  vctx.fillStyle = pat;
  vctx.fillRect(px, py, dw, dh);

  vctx.imageSmoothingEnabled = z < 1;
  vctx.imageSmoothingQuality = 'high';
  vctx.drawImage(comp, px, py, dw, dh);

  // ドキュメント座標系のオーバーレイ
  vctx.save();
  vctx.translate(px, py);
  vctx.scale(z, z);
  if (state.cropRect) drawCropOverlay(vctx, z);
  if (state.selection) drawSelectionOutline(vctx, z);
  if (drag && drag.preview) drag.preview(vctx, z);
  vctx.restore();

  // ブラシカーソル
  if (state.pointer && !panDrag && !spaceDown && (state.tool === 'brush' || state.tool === 'eraser')) {
    const r = Math.max(1, (state.opts[state.tool].size * z) / 2);
    vctx.lineWidth = 1;
    vctx.beginPath(); vctx.arc(state.pointer.x, state.pointer.y, r, 0, Math.PI * 2);
    vctx.strokeStyle = 'rgba(0,0,0,0.85)'; vctx.stroke();
    vctx.beginPath(); vctx.arc(state.pointer.x, state.pointer.y, r + 1, 0, Math.PI * 2);
    vctx.strokeStyle = 'rgba(255,255,255,0.85)'; vctx.stroke();
  }
  updateCursor();
  renderNav();
}

function drawSelectionOutline(ctx, z) {
  const s = state.selection;
  const paths = [selectionPath(s)];
  if (s.inverted) { const r = new Path2D(); r.rect(0, 0, state.doc.width, state.doc.height); paths.push(r); }
  ctx.lineWidth = 1 / z;
  for (const p of paths) {
    ctx.setLineDash([]);
    ctx.strokeStyle = '#fff';
    ctx.stroke(p);
    ctx.setLineDash([4 / z, 4 / z]);
    ctx.lineDashOffset = -antsOffset / z;
    ctx.strokeStyle = '#000';
    ctx.stroke(p);
  }
  ctx.setLineDash([]);
}

function drawCropOverlay(ctx, z) {
  const r = state.cropRect, d = state.doc;
  const p = new Path2D();
  p.rect(0, 0, d.width, d.height);
  p.rect(r.x, r.y, r.w, r.h);
  ctx.fillStyle = 'rgba(0,0,0,0.55)';
  ctx.fill(p, 'evenodd');
  ctx.lineWidth = 1 / z;
  ctx.strokeStyle = 'rgba(255,255,255,0.45)';
  ctx.beginPath();
  for (let i = 1; i < 3; i++) {
    const x = r.x + (r.w * i) / 3, y = r.y + (r.h * i) / 3;
    ctx.moveTo(x, r.y); ctx.lineTo(x, r.y + r.h);
    ctx.moveTo(r.x, y); ctx.lineTo(r.x + r.w, y);
  }
  ctx.stroke();
  ctx.lineWidth = 2 / z;
  ctx.strokeStyle = '#fff';
  ctx.strokeRect(r.x, r.y, r.w, r.h);
}

let lastCursor = '';
function updateCursor() {
  let c = 'crosshair';
  if (panDrag) c = 'grabbing';
  else if (spaceDown || state.tool === 'hand') c = 'grab';
  else if (state.tool === 'move') c = 'move';
  else if (state.tool === 'zoom') c = 'zoom-in';
  else if (state.tool === 'text') c = 'text';
  else if (state.tool === 'brush' || state.tool === 'eraser') c = state.opts[state.tool].size * state.zoom >= 6 ? 'none' : 'crosshair';
  if (c !== lastCursor) { view.style.cursor = c; lastCursor = c; }
}

setInterval(() => {
  if (state.selection && !state.modalOpen) { antsOffset = (antsOffset + 1) % 8; requestRender(false); }
}, 120);

/* ---------- ナビゲーター ---------- */
const navCanvas = $('#navCanvas');
const navCtx = navCanvas.getContext('2d');
const navThumb = createCanvas(1, 1);
let navThumbDirty = true, navThumbTime = 0, navTimer = null, navGeom = null;

function renderNav() {
  const dpr = window.devicePixelRatio || 1;
  const cw = navCanvas.clientWidth, ch = navCanvas.clientHeight;
  if (!cw || !ch) return;
  if (navCanvas.width !== Math.round(cw * dpr) || navCanvas.height !== Math.round(ch * dpr)) {
    navCanvas.width = Math.round(cw * dpr); navCanvas.height = Math.round(ch * dpr);
  }
  const d = state.doc;
  const s = Math.min((cw - 16) / d.width, (ch - 16) / d.height);
  const w = d.width * s, h = d.height * s, ox = (cw - w) / 2, oy = (ch - h) / 2;
  navGeom = { s, ox, oy };
  if (navThumbDirty) {
    const now = performance.now();
    if (now - navThumbTime > 200) {
      navThumb.width = Math.max(1, Math.round(w * dpr));
      navThumb.height = Math.max(1, Math.round(h * dpr));
      const t = navThumb.getContext('2d');
      t.imageSmoothingQuality = 'high';
      t.drawImage(comp, 0, 0, navThumb.width, navThumb.height);
      navThumbDirty = false;
      navThumbTime = now;
    } else if (!navTimer) {
      navTimer = setTimeout(() => { navTimer = null; requestRender(false); }, 220);
    }
  }
  navCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
  navCtx.clearRect(0, 0, cw, ch);
  navCtx.fillStyle = navCtx.createPattern(checkerTile, 'repeat');
  navCtx.fillRect(ox, oy, w, h);
  navCtx.drawImage(navThumb, ox, oy, w, h);
  const z = state.zoom;
  navCtx.strokeStyle = '#ff4d4d';
  navCtx.lineWidth = 1.5;
  navCtx.strokeRect(ox + (-state.panX / z) * s, oy + (-state.panY / z) * s, (workspace.clientWidth / z) * s, (workspace.clientHeight / z) * s);
}
function navPan(e) {
  if (!navGeom) return;
  const r = navCanvas.getBoundingClientRect();
  const dx = (e.clientX - r.left - navGeom.ox) / navGeom.s;
  const dy = (e.clientY - r.top - navGeom.oy) / navGeom.s;
  state.panX = workspace.clientWidth / 2 - dx * state.zoom;
  state.panY = workspace.clientHeight / 2 - dy * state.zoom;
  afterViewChange();
}
navCanvas.addEventListener('pointerdown', (e) => { navCanvas.setPointerCapture(e.pointerId); navPan(e); });
navCanvas.addEventListener('pointermove', (e) => { if (e.buttons & 1) navPan(e); });

/* ================= ズーム / パン ================= */
const ZOOM_STEPS = [0.02, 0.05, 0.0833, 0.125, 0.1667, 0.25, 0.3333, 0.5, 0.6667, 1, 1.5, 2, 3, 4, 6, 8, 12, 16, 24, 32];

function afterViewChange() {
  requestRender(false);
  updateStatus();
  if (textEdit) positionTextInput();
}
function setZoom(z, ax, ay) {
  z = clamp(z, 0.02, 32);
  if (ax == null) { ax = workspace.clientWidth / 2; ay = workspace.clientHeight / 2; }
  const dx = (ax - state.panX) / state.zoom, dy = (ay - state.panY) / state.zoom;
  state.zoom = z;
  state.panX = ax - dx * z;
  state.panY = ay - dy * z;
  afterViewChange();
}
function zoomStep(dir, ax, ay) {
  const z = state.zoom;
  const next = dir > 0
    ? (ZOOM_STEPS.find((s) => s > z * 1.001) || 32)
    : ([...ZOOM_STEPS].reverse().find((s) => s < z / 1.001) || 0.02);
  setZoom(next, ax, ay);
}
function fitToScreen(maxZoom = Infinity) {
  const d = state.doc;
  const cw = workspace.clientWidth, ch = workspace.clientHeight;
  state.zoom = clamp(Math.min((cw - 48) / d.width, (ch - 48) / d.height, maxZoom), 0.02, 32);
  centerView();
}
function centerView() {
  const d = state.doc;
  state.panX = Math.round((workspace.clientWidth - d.width * state.zoom) / 2);
  state.panY = Math.round((workspace.clientHeight - d.height * state.zoom) / 2);
  afterViewChange();
}
function screenToDoc(e) {
  const r = view.getBoundingClientRect();
  return { x: (e.clientX - r.left - state.panX) / state.zoom, y: (e.clientY - r.top - state.panY) / state.zoom };
}
function localPoint(e) {
  const r = view.getBoundingClientRect();
  return { x: e.clientX - r.left, y: e.clientY - r.top };
}

/* ================= ブラシ / 消しゴム ================= */
function pressure(e) {
  return e.pointerType === 'pen' ? Math.max(0.05, e.pressure || 0) : 1;
}
function makeTip(size, hardness, color) {
  const s = Math.max(2, Math.ceil(size));
  const c = createCanvas(s, s);
  const x = c.getContext('2d');
  const r = s / 2;
  if (hardness >= 0.99) {
    x.fillStyle = color;
    x.beginPath(); x.arc(r, r, r, 0, Math.PI * 2); x.fill();
  } else {
    const g = x.createRadialGradient(r, r, r * hardness, r, r, r);
    g.addColorStop(0, rgbaStr(color, 1));
    g.addColorStop(1, rgbaStr(color, 0));
    x.fillStyle = g;
    x.fillRect(0, 0, s, s);
  }
  return c;
}
function dab(s, x, y, pr) {
  const sz = Math.max(1, s.o.size * pr);
  s.sctx.drawImage(s.tip, x - sz / 2, y - sz / 2, sz, sz);
}
function strokeTo(s, p, pr) {
  const dx = p.x - s.last.x, dy = p.y - s.last.y;
  const dist = Math.hypot(dx, dy);
  const spacing = Math.max(0.5, s.o.size * (s.o.hardness >= 0.99 ? 0.1 : 0.2));
  if (dist < spacing) return;
  const n = Math.floor(dist / spacing);
  for (let i = 1; i <= n; i++) {
    const t = (i * spacing) / dist;
    dab(s, s.last.x + dx * t, s.last.y + dy * t, s.lastP + (pr - s.lastP) * t);
  }
  const t = (n * spacing) / dist;
  s.last = { x: s.last.x + dx * t, y: s.last.y + dy * t };
  s.lastP += (pr - s.lastP) * t;
}
function flushStroke() {
  strokeDirty = false;
  const s = drag;
  if (!s || !s.stroke) return;
  const ctx = s.layer.ctx;
  ctx.clearRect(0, 0, s.before.width, s.before.height);
  ctx.drawImage(s.before, 0, 0);
  ctx.save();
  clipToSelection(ctx);
  ctx.globalAlpha = s.o.opacity;
  ctx.globalCompositeOperation = s.isEraser ? 'destination-out' : 'source-over';
  ctx.drawImage(s.stroke, 0, 0);
  ctx.restore();
  dirtyComp = true;
}
function paintTool(isEraser) {
  return {
    down(p, e) {
      if (!isEraser && e.altKey) { pickColor(p, false); return; }
      const layer = activeLayer();
      if (!checkEditable(layer)) return;
      const o = isEraser ? state.opts.eraser : state.opts.brush;
      const d = state.doc;
      const stroke = createCanvas(d.width, d.height);
      drag = {
        layer, o, isEraser, stroke, sctx: stroke.getContext('2d'),
        before: cloneCanvas(layer.canvas),
        tip: makeTip(o.size, o.hardness, isEraser ? '#000000' : state.fg),
        last: p, lastP: pressure(e),
      };
      if (e.shiftKey && lastPaintPos) {
        drag.last = lastPaintPos;
        dab(drag, lastPaintPos.x, lastPaintPos.y, 1);
        strokeTo(drag, p, drag.lastP);
      } else {
        dab(drag, p.x, p.y, drag.lastP);
      }
      strokeDirty = true;
      requestRender();
    },
    move(p, e) {
      if (!drag || !drag.stroke) return;
      const evs = e.getCoalescedEvents ? e.getCoalescedEvents() : [];
      if (evs.length) for (const ev of evs) strokeTo(drag, screenToDoc(ev), pressure(ev));
      else strokeTo(drag, p, pressure(e));
      strokeDirty = true;
      requestRender();
    },
    up(p) {
      if (!drag || !drag.stroke) { drag = null; return; }
      flushStroke();
      lastPaintPos = p;
      const layer = drag.layer;
      drag = null;
      markDirty(layer);
      hist.push(isEraser ? '消しゴム' : 'ブラシ');
    },
  };
}

/* ================= 塗りつぶし ================= */
function floodFill(layer, sx, sy) {
  const d = state.doc, W = d.width, H = d.height, o = state.opts.bucket;
  const img = layer.ctx.getImageData(0, 0, W, H);
  const px = img.data;
  const i0 = (sy * W + sx) * 4;
  const tr = px[i0], tg = px[i0 + 1], tb = px[i0 + 2], ta = px[i0 + 3];
  const tol = o.tolerance;
  const match = (p) => {
    const i = p * 4;
    return Math.abs(px[i] - tr) <= tol && Math.abs(px[i + 1] - tg) <= tol &&
           Math.abs(px[i + 2] - tb) <= tol && Math.abs(px[i + 3] - ta) <= tol;
  };
  const mask = new Uint8Array(W * H);
  if (o.contiguous) {
    const stack = [sx, sy];
    while (stack.length) {
      const y = stack.pop(), x = stack.pop();
      const row = y * W;
      if (mask[row + x] || !match(row + x)) continue;
      let l = x, r = x;
      while (l > 0 && !mask[row + l - 1] && match(row + l - 1)) l--;
      while (r < W - 1 && !mask[row + r + 1] && match(row + r + 1)) r++;
      for (let i = l; i <= r; i++) mask[row + i] = 1;
      for (const ny of [y - 1, y + 1]) {
        if (ny < 0 || ny >= H) continue;
        const nrow = ny * W;
        let inSpan = false;
        for (let i = l; i <= r; i++) {
          const q = nrow + i;
          if (!mask[q] && match(q)) {
            if (!inSpan) { stack.push(i, ny); inSpan = true; }
          } else inSpan = false;
        }
      }
    }
  } else {
    for (let p = 0; p < W * H; p++) if (match(p)) mask[p] = 1;
  }
  const out = new ImageData(W, H);
  const od = out.data;
  const { r, g, b } = hexToRgb(state.fg);
  for (let p = 0; p < W * H; p++) {
    if (!mask[p]) continue;
    const i = p * 4;
    od[i] = r; od[i + 1] = g; od[i + 2] = b; od[i + 3] = 255;
  }
  const tmp = createCanvas(W, H);
  tmp.getContext('2d').putImageData(out, 0, 0);
  const ctx = layer.ctx;
  ctx.save();
  clipToSelection(ctx);
  ctx.globalAlpha = o.opacity;
  ctx.drawImage(tmp, 0, 0);
  ctx.restore();
}

/* ================= シェイプ / グラデーション ================= */
function snapAngle(a, b) {
  const dx = b.x - a.x, dy = b.y - a.y;
  const ang = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
  const len = Math.hypot(dx, dy);
  return { x: a.x + Math.cos(ang) * len, y: a.y + Math.sin(ang) * len };
}
function drawShape(ctx, a, b, constrain) {
  const o = state.opts.shape;
  ctx.save();
  if (o.kind === 'line') {
    const e = constrain ? snapAngle(a, b) : b;
    ctx.strokeStyle = state.fg;
    ctx.lineWidth = o.strokeWidth;
    ctx.lineCap = 'round';
    ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(e.x, e.y); ctx.stroke();
    ctx.restore();
    return;
  }
  const r = dragRect(a, b, constrain, false);
  const path = new Path2D();
  if (o.kind === 'ellipse') path.ellipse(r.x + r.w / 2, r.y + r.h / 2, r.w / 2, r.h / 2, 0, 0, Math.PI * 2);
  else if (o.kind === 'roundrect') {
    const rad = Math.min(o.radius, r.w / 2, r.h / 2);
    if (path.roundRect) path.roundRect(r.x, r.y, r.w, r.h, rad);
    else path.rect(r.x, r.y, r.w, r.h);
  } else path.rect(r.x, r.y, r.w, r.h);
  if (o.fill) { ctx.fillStyle = state.fg; ctx.fill(path); }
  if (o.stroke) { ctx.strokeStyle = o.strokeColor; ctx.lineWidth = o.strokeWidth; ctx.stroke(path); }
  if (!o.fill && !o.stroke) { ctx.strokeStyle = state.fg; ctx.lineWidth = 1; ctx.stroke(path); }
  ctx.restore();
}
function drawGradient(ctx, a, b) {
  const d = state.doc, o = state.opts.gradient;
  let g;
  if (o.type === 'radial') g = ctx.createRadialGradient(a.x, a.y, 0, a.x, a.y, Math.max(1, Math.hypot(b.x - a.x, b.y - a.y)));
  else g = ctx.createLinearGradient(a.x, a.y, b.x, b.y);
  g.addColorStop(0, state.fg);
  g.addColorStop(1, o.toTransparent ? rgbaStr(state.fg, 0) : state.bg);
  ctx.save();
  clipToSelection(ctx);
  ctx.globalAlpha = o.opacity;
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, d.width, d.height);
  ctx.restore();
}

/* ================= 移動 ================= */
function beginMove(layer) {
  const m = { layer, moved: false };
  if (state.selection) {
    m.float = extractSelection(layer);
    if (!m.float) return null;
    m.base = cloneCanvas(layer.canvas);
    clearSelectionOn(m.base.getContext('2d'));
    m.sel0 = JSON.parse(JSON.stringify(state.selection));
  } else {
    m.before = cloneCanvas(layer.canvas);
  }
  return m;
}
function applyMoveOffset(m, dx, dy) {
  const ctx = m.layer.ctx;
  ctx.clearRect(0, 0, m.layer.canvas.width, m.layer.canvas.height);
  if (m.float) {
    ctx.drawImage(m.base, 0, 0);
    ctx.drawImage(m.float.canvas, m.float.x + dx, m.float.y + dy);
    state.selection = offsetSelection(m.sel0, dx, dy);
  } else {
    ctx.drawImage(m.before, dx, dy);
  }
  m.moved = dx !== 0 || dy !== 0;
  requestRender();
}
function nudge(dx, dy) {
  const layer = activeLayer();
  if (!checkEditable(layer)) return;
  const m = beginMove(layer);
  if (!m) return;
  applyMoveOffset(m, dx, dy);
  markDirty(layer);
  hist.push('移動');
}

/* ================= テキスト ================= */
const textInput = $('#textInput');
const fontStr = (o, size) => `${o.italic ? 'italic ' : ''}${o.bold ? 'bold ' : ''}${size}px ${o.font}`;

function startText(p) {
  textEdit = { x: p.x, y: p.y };
  textInput.value = '';
  textInput.hidden = false;
  styleTextInput();
  setTimeout(() => textInput.focus(), 0);
}
function styleTextInput() {
  if (!textEdit) return;
  const o = state.opts.text;
  textInput.style.font = fontStr(o, o.size * state.zoom);
  textInput.style.lineHeight = '1.2';
  textInput.style.color = state.fg;
  positionTextInput();
  autosizeTextInput();
}
function positionTextInput() {
  if (!textEdit) return;
  textInput.style.left = (state.panX + textEdit.x * state.zoom - 1) + 'px';
  textInput.style.top = (state.panY + textEdit.y * state.zoom - 1) + 'px';
}
function autosizeTextInput() {
  const o = state.opts.text;
  compCtx.save();
  compCtx.font = fontStr(o, o.size * state.zoom);
  const lines = textInput.value.split('\n');
  const w = Math.max(...lines.map((l) => compCtx.measureText(l || ' ').width));
  compCtx.restore();
  textInput.style.width = Math.ceil(w + o.size * state.zoom * 0.6 + 4) + 'px';
  textInput.style.height = Math.ceil(lines.length * o.size * state.zoom * 1.2 + 4) + 'px';
}
function commitText() {
  if (!textEdit) return;
  const t = textEdit;
  textEdit = null;
  textInput.hidden = true;
  const text = textInput.value;
  if (!text.trim()) return;
  const o = state.opts.text, d = state.doc;
  const layer = makeLayer(d.width, d.height, 'テキスト: ' + text.split('\n')[0].slice(0, 16));
  const ctx = layer.ctx;
  ctx.font = fontStr(o, o.size);
  ctx.fillStyle = state.fg;
  ctx.textBaseline = 'top';
  text.split('\n').forEach((line, i) => ctx.fillText(line, t.x, t.y + o.size * 0.1 + i * o.size * 1.2));
  insertLayer(layer);
  hist.push('テキスト');
}
function cancelText() {
  textEdit = null;
  textInput.hidden = true;
}
textInput.addEventListener('input', autosizeTextInput);
textInput.addEventListener('blur', () => commitText());
textInput.addEventListener('keydown', (e) => {
  e.stopPropagation();
  if (e.key === 'Escape') { cancelText(); }
  else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); commitText(); }
});

/* ================= スポイト ================= */
function pickColor(p, toBg) {
  ensureComposite();
  const x = Math.floor(p.x), y = Math.floor(p.y);
  if (x < 0 || y < 0 || x >= state.doc.width || y >= state.doc.height) return;
  const [r, g, b] = compCtx.getImageData(x, y, 1, 1).data;
  const hex = rgbToHex(r, g, b);
  if (toBg) setColors(state.fg, hex); else setColors(hex, state.bg);
}

/* ================= ツール定義 ================= */
const TOOLS = {
  move: {
    down(p) {
      const layer = activeLayer();
      if (!checkEditable(layer)) return;
      const m = beginMove(layer);
      if (!m) return;
      m.start = p;
      drag = m;
    },
    move(p, e) {
      if (!drag) return;
      let dx = Math.round(p.x - drag.start.x), dy = Math.round(p.y - drag.start.y);
      if (e.shiftKey) { if (Math.abs(dx) > Math.abs(dy)) dy = 0; else dx = 0; }
      applyMoveOffset(drag, dx, dy);
    },
    up() {
      const m = drag;
      drag = null;
      if (m && m.moved) { markDirty(m.layer); hist.push('移動'); }
    },
  },
  marquee: {
    down(p) {
      drag = { a: { x: Math.round(p.x), y: Math.round(p.y) }, hadSel: !!state.selection };
      state.selection = null;
    },
    move(p, e) {
      if (!drag) return;
      const r = dragRect(drag.a, { x: Math.round(p.x), y: Math.round(p.y) }, e.shiftKey, e.altKey);
      state.selection = { kind: state.opts.marquee.kind, ...r, inverted: false };
    },
    up() {
      const s = state.selection;
      if (s && (s.w < 1 || s.h < 1)) state.selection = null;
      const had = drag.hadSel;
      drag = null;
      if (state.selection) hist.push('選択範囲');
      else if (had) hist.push('選択を解除');
    },
  },
  lasso: {
    down(p) {
      drag = { pts: [p], hadSel: !!state.selection };
      state.selection = { kind: 'poly', points: drag.pts, inverted: false };
    },
    move(p) {
      if (!drag) return;
      const last = drag.pts[drag.pts.length - 1];
      if (Math.hypot(p.x - last.x, p.y - last.y) * state.zoom > 2) drag.pts.push(p);
    },
    up() {
      const pts = drag.pts, had = drag.hadSel;
      drag = null;
      if (pts.length < 3) {
        state.selection = null;
        if (had) hist.push('選択を解除');
        return;
      }
      state.selection = { kind: 'poly', points: pts.map((q) => ({ x: q.x, y: q.y })), inverted: false };
      hist.push('なげなわ選択');
    },
  },
  crop: {
    down(p) {
      const d = state.doc;
      const c = (q) => ({ x: clamp(Math.round(q.x), 0, d.width), y: clamp(Math.round(q.y), 0, d.height) });
      drag = { a: c(p), c };
      state.cropRect = null;
    },
    move(p, e) {
      if (!drag) return;
      state.cropRect = dragRect(drag.a, drag.c(p), e.shiftKey, false);
      const d = state.doc, r = state.cropRect;
      r.w = Math.min(r.w, d.width - r.x); r.h = Math.min(r.h, d.height - r.y);
    },
    up() {
      drag = null;
      const r = state.cropRect;
      if (r && (r.w < 2 || r.h < 2)) state.cropRect = null;
      buildOptionsBar();
    },
  },
  eyedropper: {
    down(p, e) { pickColor(p, e.altKey); },
    move(p, e) { pickColor(p, e.altKey); },
  },
  brush: paintTool(false),
  eraser: paintTool(true),
  bucket: {
    down(p) {
      const layer = activeLayer();
      if (!checkEditable(layer)) return;
      const x = Math.floor(p.x), y = Math.floor(p.y);
      if (x < 0 || y < 0 || x >= state.doc.width || y >= state.doc.height) return;
      floodFill(layer, x, y);
      markDirty(layer);
      hist.push('塗りつぶし');
    },
  },
  gradient: {
    down(p) {
      const layer = activeLayer();
      if (!checkEditable(layer)) return;
      drag = {
        layer, a: p, b: p, shift: false,
        preview(ctx, z) {
          ctx.lineWidth = 1.5 / z;
          ctx.strokeStyle = '#fff';
          ctx.fillStyle = '#000';
          ctx.beginPath(); ctx.moveTo(this.a.x, this.a.y); ctx.lineTo(this.b.x, this.b.y); ctx.stroke();
          for (const q of [this.a, this.b]) { ctx.beginPath(); ctx.arc(q.x, q.y, 4 / z, 0, Math.PI * 2); ctx.fill(); ctx.stroke(); }
        },
      };
    },
    move(p, e) { if (drag) drag.b = e.shiftKey ? snapAngle(drag.a, p) : p; },
    up() {
      const g = drag;
      drag = null;
      if (Math.hypot(g.b.x - g.a.x, g.b.y - g.a.y) < 1) return;
      drawGradient(g.layer.ctx, g.a, g.b);
      markDirty(g.layer);
      hist.push('グラデーション');
    },
  },
  text: {
    down(p) {
      if (textEdit) { commitText(); return; }
      startText(p);
    },
  },
  shape: {
    down(p) {
      if (!state.opts.shape.newLayer && !checkEditable(activeLayer())) return;
      drag = { a: p, b: p, shift: false, preview(ctx) { drawShape(ctx, this.a, this.b, this.shift); } };
    },
    move(p, e) { if (drag) { drag.b = p; drag.shift = e.shiftKey; } },
    up() {
      const s = drag;
      drag = null;
      if (Math.hypot(s.b.x - s.a.x, s.b.y - s.a.y) < 1) return;
      let layer;
      if (state.opts.shape.newLayer) {
        layer = makeLayer(state.doc.width, state.doc.height, 'シェイプ');
        insertLayer(layer);
      } else layer = activeLayer();
      layer.ctx.save();
      clipToSelection(layer.ctx);
      drawShape(layer.ctx, s.a, s.b, s.shift);
      layer.ctx.restore();
      markDirty(layer);
      hist.push('シェイプ');
    },
  },
  hand: {},
  zoom: {
    down(p, e) { const l = localPoint(e); zoomStep(e.altKey ? -1 : 1, l.x, l.y); },
  },
};

const ICONS = {
  move: '<path d="M12 2v20M2 12h20M12 2 9 5M12 2l3 3M12 22l-3-3M12 22l3-3M2 12l3-3M2 12l3 3M22 12l-3-3M22 12l-3 3"/>',
  marquee: '<rect x="4" y="4" width="16" height="16" stroke-dasharray="3 2.5"/>',
  lasso: '<path d="M8 17.5C4 16 2.5 12.5 4.5 9 7 4.8 15 3.5 19 6.5c3 2.4 1.6 6.8-3.5 8.5-3 1-6.5 1-8.5.5"/><path d="M8 15.5c-1.5 1-1.5 3 0 3.6 1.4.6 1.6 2.2.5 2.9"/>',
  crop: '<path d="M6 2v16h16M2 6h16v16"/>',
  eyedropper: '<path d="m14.5 5.5 4 4M20.5 3.5a2.1 2.1 0 0 0-3 0l-3 3 3 3 3-3a2.1 2.1 0 0 0 0-3ZM16 8l-9.5 9.5L4 20l2.5-2.5"/><path d="M13.5 5.5 4 15v5h5l9.5-9.5"/>',
  brush: '<path d="M19 3.5 21 5.5 12 14.5 9.5 12Z"/><path d="M9.5 12C6.5 12 5 14 5 16.5 5 18.5 4 19.5 2.5 20c3.5 1.5 9.5.8 9.5-4 0-.7-.2-1.3-.5-2"/>',
  eraser: '<path d="M16 3.5 21 8.5 11 18.5H6L3 15.5Z"/><path d="M9.5 10 14.5 15M11 18.5h10"/>',
  bucket: '<path d="M5 11 12 4l7 7-7 7Z"/><path d="M5 11h14M20 15s2 2.8 2 4a2 2 0 0 1-4 0c0-1.2 2-4 2-4Z"/>',
  gradient: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 4v16" opacity=".9"/><path d="M11 4v16" opacity=".6"/><path d="M15 4v16" opacity=".35"/>',
  text: '<path d="M5 6V4h14v2M12 4v16M9 20h6"/>',
  shape: '<rect x="3" y="3" width="11" height="11" rx="1"/><circle cx="15.5" cy="15.5" r="5.5"/>',
  hand: '<path d="M8 13V5a1.5 1.5 0 0 1 3 0v6M11 10.5V3.5a1.5 1.5 0 0 1 3 0v7M14 10.5V5a1.5 1.5 0 0 1 3 0v6M17 9a1.5 1.5 0 0 1 3 0v5a8 8 0 0 1-8 8h-.6a7 7 0 0 1-5.9-3.2L2.8 14a1.6 1.6 0 0 1 2.6-1.8L8 15"/>',
  zoom: '<circle cx="10" cy="10" r="6.5"/><path d="m15 15 6 6M10 7v6M7 10h6"/>',
};
const ICON_EYE = '<svg viewBox="0 0 24 24"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></svg>';

const TOOL_DEFS = [
  { id: 'move', name: '移動ツール', key: 'V', code: 'KeyV' },
  { id: 'marquee', name: '選択ツール', key: 'M', code: 'KeyM' },
  { id: 'lasso', name: 'なげなわツール', key: 'L', code: 'KeyL' },
  { id: 'crop', name: '切り抜きツール', key: 'C', code: 'KeyC' },
  { id: 'eyedropper', name: 'スポイトツール', key: 'I', code: 'KeyI' },
  { id: 'brush', name: 'ブラシツール', key: 'B', code: 'KeyB' },
  { id: 'eraser', name: '消しゴムツール', key: 'E', code: 'KeyE' },
  { id: 'bucket', name: '塗りつぶしツール', key: 'K', code: 'KeyK' },
  { id: 'gradient', name: 'グラデーションツール', key: 'G', code: 'KeyG' },
  { id: 'text', name: 'テキストツール', key: 'T', code: 'KeyT' },
  { id: 'shape', name: 'シェイプツール', key: 'U', code: 'KeyU' },
  { id: 'hand', name: '手のひらツール', key: 'H', code: 'KeyH' },
  { id: 'zoom', name: 'ズームツール', key: 'Z', code: 'KeyZ' },
];

function setTool(id) {
  if (textEdit) commitText();
  if (state.cropRect && id !== 'crop') state.cropRect = null;
  state.tool = id;
  document.querySelectorAll('.tool').forEach((b) => b.classList.toggle('active', b.dataset.tool === id));
  buildOptionsBar();
  requestRender(false);
}

/* ================= オプションバー ================= */
function ctlRange(label, obj, key, min, max, step, fmt = String) {
  const val = el('span', { class: 'val' }, fmt(obj[key]));
  const input = el('input', { type: 'range', min, max, step, value: obj[key] });
  input.addEventListener('input', () => {
    obj[key] = parseFloat(input.value);
    val.textContent = fmt(obj[key]);
    requestRender(false);
  });
  return el('label', { class: 'opt' }, label, input, val);
}
function ctlSelect(label, obj, key, options, onChange) {
  const sel = el('select');
  for (const [v, l] of options) sel.append(el('option', { value: v }, l));
  sel.value = obj[key];
  sel.addEventListener('change', () => { obj[key] = sel.value; onChange && onChange(); sel.blur(); });
  return el('label', { class: 'opt' }, label, sel);
}
function ctlCheck(label, obj, key, onChange) {
  const cb = el('input', { type: 'checkbox', checked: !!obj[key] });
  cb.addEventListener('change', () => { obj[key] = cb.checked; onChange && onChange(); });
  return el('label', { class: 'opt' }, cb, label);
}
function ctlColor(label, obj, key) {
  const c = el('input', { type: 'color', value: obj[key] });
  c.addEventListener('input', () => { obj[key] = c.value; });
  return el('label', { class: 'opt' }, label, c);
}
const ctlButton = (text, fn, primary) => el('button', { class: 'btn' + (primary ? ' primary' : ''), onclick: fn }, text);
const hint = (t) => el('span', { class: 'hint' }, t);

const FONTS = [
  ['sans-serif', 'ゴシック (標準)'],
  ['"Hiragino Mincho ProN", "Yu Mincho", serif', '明朝'],
  ['"Hiragino Maru Gothic ProN", "Arial Rounded MT Bold", sans-serif', '丸ゴシック'],
  ['Georgia, serif', 'Georgia'],
  ['Impact, "Arial Black", sans-serif', 'Impact'],
  ['"Courier New", monospace', '等幅'],
  ['cursive', '手書き風'],
];

function buildOptionsBar() {
  const bar = $('#optionsbar');
  bar.innerHTML = '';
  const def = TOOL_DEFS.find((t) => t.id === state.tool);
  bar.append(el('span', { class: 'opt-title' }, def.name));
  const o = state.opts;
  switch (state.tool) {
    case 'brush':
    case 'eraser': {
      const b = o[state.tool];
      bar.append(
        ctlRange('サイズ', b, 'size', 1, 500, 1, (v) => v + 'px'),
        ctlRange('硬さ', b, 'hardness', 0, 1, 0.01, pct),
        ctlRange('不透明度', b, 'opacity', 0.01, 1, 0.01, pct),
        hint(state.tool === 'brush' ? 'Alt+クリック: 色を拾う / Shift+クリック: 直線 / [ ]: サイズ' : 'Shift+クリック: 直線 / [ ]: サイズ'),
      );
      break;
    }
    case 'marquee':
      bar.append(
        ctlSelect('形状', o.marquee, 'kind', [['rect', '長方形'], ['ellipse', '楕円形']]),
        ctlButton('すべて選択', selectAll), ctlButton('選択を解除', deselect), ctlButton('選択範囲を反転', invertSelection),
        hint('Shift: 正方形/正円  Alt: 中心から'),
      );
      break;
    case 'lasso':
      bar.append(ctlButton('選択を解除', deselect), ctlButton('選択範囲を反転', invertSelection), hint('ドラッグで自由な形に選択'));
      break;
    case 'crop':
      if (state.cropRect) {
        const r = state.cropRect;
        bar.append(
          hint(`${Math.round(r.w)} × ${Math.round(r.h)} px`),
          ctlButton('切り抜きを適用 (Enter)', applyCrop, true),
          ctlButton('キャンセル (Esc)', () => { state.cropRect = null; buildOptionsBar(); requestRender(false); }),
        );
      } else bar.append(hint('ドラッグで範囲を指定し、Enter またはダブルクリックで切り抜き'));
      break;
    case 'eyedropper':
      bar.append(hint('クリック: 描画色に設定 / Alt+クリック: 背景色に設定'));
      break;
    case 'bucket':
      bar.append(
        ctlRange('許容値', o.bucket, 'tolerance', 0, 255, 1),
        ctlCheck('隣接', o.bucket, 'contiguous'),
        ctlRange('不透明度', o.bucket, 'opacity', 0.01, 1, 0.01, pct),
      );
      break;
    case 'gradient':
      bar.append(
        ctlSelect('種類', o.gradient, 'type', [['linear', '線形'], ['radial', '円形']]),
        ctlCheck('描画色から透明に', o.gradient, 'toTransparent'),
        ctlRange('不透明度', o.gradient, 'opacity', 0.01, 1, 0.01, pct),
        hint('ドラッグで方向を指定 / Shift: 45°単位'),
      );
      break;
    case 'text':
      bar.append(
        ctlSelect('フォント', o.text, 'font', FONTS, styleTextInput),
        ctlRange('サイズ', o.text, 'size', 6, 400, 1, (v) => v + 'px'),
        ctlCheck('太字', o.text, 'bold', styleTextInput),
        ctlCheck('斜体', o.text, 'italic', styleTextInput),
        hint('クリックして入力 / Ctrl+Enter か外側クリックで確定 / Esc で取消'),
      );
      bar.querySelector('input[type=range]').addEventListener('input', styleTextInput);
      break;
    case 'shape':
      bar.append(
        ctlSelect('形状', o.shape, 'kind', [['rect', '長方形'], ['roundrect', '角丸長方形'], ['ellipse', '楕円'], ['line', '直線']], buildOptionsBar),
        ctlCheck('塗り (描画色)', o.shape, 'fill'),
        ctlCheck('線', o.shape, 'stroke'),
        ctlColor('線の色', o.shape, 'strokeColor'),
        ctlRange('線幅', o.shape, 'strokeWidth', 1, 100, 1, (v) => v + 'px'),
      );
      if (o.shape.kind === 'roundrect') bar.append(ctlRange('角の半径', o.shape, 'radius', 0, 200, 1, (v) => v + 'px'));
      bar.append(ctlCheck('新規レイヤーに描画', o.shape, 'newLayer'));
      break;
    case 'hand':
    case 'zoom':
      bar.append(
        ctlButton('100%', () => setZoom(1)),
        ctlButton('画面に合わせる', () => fitToScreen()),
        hint(state.tool === 'zoom' ? 'クリック: 拡大 / Alt+クリック: 縮小' : 'ドラッグで表示位置を移動（Space キーでも一時切替）'),
      );
      break;
    case 'move':
      bar.append(hint('ドラッグでレイヤー（選択範囲があればその中身）を移動 / 矢印キーで 1px、Shift+矢印で 10px'));
      break;
  }
}

/* ================= 色 ================= */
const fgInput = $('#fgInput'), bgInput = $('#bgInput');
function setColors(fg, bg) {
  state.fg = fg; state.bg = bg;
  fgInput.value = fg; bgInput.value = bg;
  $('#fgSwatch').style.background = fg;
  $('#bgSwatch').style.background = bg;
  if (textEdit) textInput.style.color = fg;
}
fgInput.addEventListener('input', () => setColors(fgInput.value, state.bg));
bgInput.addEventListener('input', () => setColors(state.fg, bgInput.value));
$('#swapColors').addEventListener('click', () => setColors(state.bg, state.fg));
$('#resetColors').addEventListener('click', () => setColors('#000000', '#ffffff'));

/* ================= 選択コマンド ================= */
function selectAll() {
  const d = state.doc;
  state.selection = { kind: 'rect', x: 0, y: 0, w: d.width, h: d.height, inverted: false };
  hist.push('すべてを選択');
}
function deselect() {
  if (!state.selection) return;
  state.selection = null;
  hist.push('選択を解除');
}
function invertSelection() {
  if (!state.selection) { toast('選択範囲がありません'); return; }
  state.selection.inverted = !state.selection.inverted;
  hist.push('選択範囲を反転');
}

/* ================= 編集コマンド ================= */
function copySelection(cut) {
  const layer = activeLayer();
  const ex = extractSelection(layer);
  if (!ex) return;
  clipboard = ex;
  try {
    if (navigator.clipboard && window.ClipboardItem) {
      ex.canvas.toBlob((blob) => {
        navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]).catch(() => {});
      });
    }
  } catch (_) { /* システムのクリップボードが使えなくても内部クリップボードで動く */ }
  if (cut) {
    if (!checkEditable(layer)) return;
    clearSelectionOn(layer.ctx);
    markDirty(layer);
    hist.push('カット');
  } else toast('コピーしました');
}
function pasteInternal() {
  if (!clipboard) { toast('クリップボードが空です'); return; }
  const d = state.doc;
  const l = makeLayer(d.width, d.height, 'ペースト');
  let { x, y } = clipboard;
  if (x + clipboard.canvas.width > d.width || y + clipboard.canvas.height > d.height) {
    x = Math.round((d.width - clipboard.canvas.width) / 2);
    y = Math.round((d.height - clipboard.canvas.height) / 2);
  }
  l.ctx.drawImage(clipboard.canvas, x, y);
  insertLayer(l);
  hist.push('ペースト');
}
async function pasteFromMenu() {
  try {
    if (navigator.clipboard && navigator.clipboard.read) {
      const items = await navigator.clipboard.read();
      for (const item of items) {
        const type = item.types.find((t) => t.startsWith('image/'));
        if (type) { await pasteBlob(await item.getType(type)); return; }
      }
    }
  } catch (_) { /* 権限がない場合は内部クリップボードを使う */ }
  pasteInternal();
}
async function pasteBlob(blob) {
  const img = await loadImageFile(blob);
  // 自分でコピーした画像と同じサイズなら、元の位置を保つため内部クリップボードを使う
  if (clipboard && img.naturalWidth === clipboard.canvas.width && img.naturalHeight === clipboard.canvas.height) {
    pasteInternal();
    return;
  }
  placeImage(img, 'ペーストした画像');
}
function clearArea() {
  const layer = activeLayer();
  if (!state.selection) { toast('選択範囲がありません'); return; }
  if (!checkEditable(layer)) return;
  clearSelectionOn(layer.ctx);
  markDirty(layer);
  hist.push('消去');
}
function fillArea(color) {
  const layer = activeLayer();
  if (!checkEditable(layer)) return;
  const ctx = layer.ctx;
  ctx.save();
  clipToSelection(ctx);
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, state.doc.width, state.doc.height);
  ctx.restore();
  markDirty(layer);
  hist.push('塗りつぶし');
}
function cmdStrokeSelection() {
  if (!state.selection) { toast('選択範囲がありません'); return; }
  const layer = activeLayer();
  if (!checkEditable(layer)) return;
  openDialog({
    title: '境界線を描く',
    fields: [{ key: 'width', label: '幅 (px)', type: 'range', min: 1, max: 100, value: 4 }],
    onOk(v) {
      const s = state.selection;
      const ctx = layer.ctx;
      ctx.save();
      ctx.strokeStyle = state.fg;
      ctx.lineWidth = v.width;
      ctx.lineJoin = 'round';
      ctx.stroke(selectionPath(s));
      if (s.inverted) ctx.strokeRect(0, 0, state.doc.width, state.doc.height);
      ctx.restore();
      markDirty(layer);
      hist.push('境界線を描く');
    },
  });
}

/* ================= レイヤーコマンド ================= */
function newLayer() {
  const d = state.doc;
  insertLayer(makeLayer(d.width, d.height));
  hist.push('新規レイヤー');
}
function duplicateLayer() {
  const src = activeLayer(), d = state.doc;
  const l = makeLayer(d.width, d.height, src.name + ' のコピー');
  l.ctx.drawImage(src.canvas, 0, 0);
  l.opacity = src.opacity; l.blend = src.blend; l.visible = src.visible;
  insertLayer(l);
  hist.push('レイヤーを複製');
}
function deleteLayer() {
  const d = state.doc;
  if (d.layers.length <= 1) { toast('最後のレイヤーは削除できません'); return; }
  d.layers.splice(d.active, 1);
  d.active = Math.max(0, d.active - 1);
  hist.push('レイヤーを削除');
}
function mergeDown() {
  const d = state.doc;
  if (d.active === 0) { toast('下にレイヤーがありません'); return; }
  const upper = d.layers[d.active], lower = d.layers[d.active - 1];
  if (upper.visible) {
    lower.ctx.save();
    lower.ctx.globalAlpha = upper.opacity;
    lower.ctx.globalCompositeOperation = upper.blend;
    lower.ctx.drawImage(upper.canvas, 0, 0);
    lower.ctx.restore();
  }
  d.layers.splice(d.active, 1);
  d.active -= 1;
  markDirty(lower);
  hist.push('下のレイヤーと結合');
}
function flattenImage() {
  ensureComposite();
  const d = state.doc;
  const l = makeLayer(d.width, d.height, '背景');
  l.ctx.drawImage(comp, 0, 0);
  d.layers = [l];
  d.active = 0;
  hist.push('画像を統合');
}
function moveLayerTo(from, to) {
  const d = state.doc;
  to = clamp(to, 0, d.layers.length - 1);
  if (from === to) return;
  const [l] = d.layers.splice(from, 1);
  d.layers.splice(to, 0, l);
  d.active = to;
  hist.push('レイヤーの順序変更');
}
function flipLayer(horizontal) {
  const layer = activeLayer();
  if (!checkEditable(layer)) return;
  const src = cloneCanvas(layer.canvas);
  const ctx = layer.ctx, d = state.doc;
  ctx.save();
  ctx.clearRect(0, 0, d.width, d.height);
  if (horizontal) { ctx.translate(d.width, 0); ctx.scale(-1, 1); } else { ctx.translate(0, d.height); ctx.scale(1, -1); }
  ctx.drawImage(src, 0, 0);
  ctx.restore();
  markDirty(layer);
  hist.push(horizontal ? 'レイヤーを左右反転' : 'レイヤーを上下反転');
}

/* ================= 画像（ドキュメント全体）コマンド ================= */
function replaceLayerCanvases(newW, newH, drawFn) {
  const d = state.doc;
  for (const l of d.layers) {
    const c = createCanvas(newW, newH);
    const x = c.getContext('2d');
    x.imageSmoothingQuality = 'high';
    drawFn(x, l.canvas);
    l.canvas = c;
    l.ctx = x;
    l.dirty = true;
  }
  d.width = newW;
  d.height = newH;
  state.selection = null;
  state.cropRect = null;
}
function cropDoc(r, label) {
  const x = Math.round(r.x), y = Math.round(r.y), w = Math.round(r.w), h = Math.round(r.h);
  if (w < 1 || h < 1) return;
  replaceLayerCanvases(w, h, (ctx, src) => ctx.drawImage(src, -x, -y));
  hist.push(label);
  fitToScreen(1);
}
function applyCrop() {
  if (!state.cropRect) return;
  const r = state.cropRect;
  state.cropRect = null;
  cropDoc(r, '切り抜き');
  buildOptionsBar();
}
function cropToSelection() {
  if (!state.selection || state.selection.inverted) { toast('選択範囲がありません'); return; }
  const b = intRect(selectionBounds(state.selection));
  cropDoc(b, '選択範囲で切り抜き');
}
function resample(src, w, h) {
  let cur = src, cw = src.width, ch = src.height;
  while (cw / 2 >= w && ch / 2 >= h) {
    cw = Math.round(cw / 2); ch = Math.round(ch / 2);
    const t = createCanvas(cw, ch);
    const x = t.getContext('2d');
    x.imageSmoothingQuality = 'high';
    x.drawImage(cur, 0, 0, cw, ch);
    cur = t;
  }
  const out = createCanvas(w, h);
  const x = out.getContext('2d');
  x.imageSmoothingQuality = 'high';
  x.drawImage(cur, 0, 0, w, h);
  return out;
}
function rotateDoc(kind) {
  const d = state.doc, w = d.width, h = d.height;
  if (kind === 'cw') replaceLayerCanvases(h, w, (x, s) => { x.translate(h, 0); x.rotate(Math.PI / 2); x.drawImage(s, 0, 0); });
  else if (kind === 'ccw') replaceLayerCanvases(h, w, (x, s) => { x.translate(0, w); x.rotate(-Math.PI / 2); x.drawImage(s, 0, 0); });
  else if (kind === '180') replaceLayerCanvases(w, h, (x, s) => { x.translate(w, h); x.rotate(Math.PI); x.drawImage(s, 0, 0); });
  else if (kind === 'flipH') replaceLayerCanvases(w, h, (x, s) => { x.translate(w, 0); x.scale(-1, 1); x.drawImage(s, 0, 0); });
  else if (kind === 'flipV') replaceLayerCanvases(w, h, (x, s) => { x.translate(0, h); x.scale(1, -1); x.drawImage(s, 0, 0); });
  const labels = { cw: '90° 時計回りに回転', ccw: '90° 反時計回りに回転', '180': '180° 回転', flipH: 'カンバスを左右反転', flipV: 'カンバスを上下反転' };
  hist.push(labels[kind]);
  fitToScreen(1);
}
function cmdImageSize() {
  const d = state.doc, ratio = d.width / d.height;
  openDialog({
    title: '画像解像度',
    fields: [
      { key: 'width', label: '幅 (px)', type: 'number', min: 1, max: 10000, value: d.width },
      { key: 'height', label: '高さ (px)', type: 'number', min: 1, max: 10000, value: d.height },
      { key: 'lock', label: '縦横比を固定', type: 'checkbox', value: true },
    ],
    onChange(v, key, api) {
      if (!v.lock) return;
      if (key === 'width') api.set('height', Math.max(1, Math.round(v.width / ratio)));
      else if (key === 'height') api.set('width', Math.max(1, Math.round(v.height * ratio)));
    },
    onOk(v) {
      const w = clamp(Math.round(v.width) || 1, 1, 10000), h = clamp(Math.round(v.height) || 1, 1, 10000);
      if (w === d.width && h === d.height) return;
      replaceLayerCanvases(w, h, (x, s) => x.drawImage(resample(s, w, h), 0, 0));
      hist.push('画像解像度');
      fitToScreen(1);
    },
  });
}
function cmdCanvasSize() {
  const d = state.doc;
  openDialog({
    title: 'カンバスサイズ',
    fields: [
      { key: 'width', label: '幅 (px)', type: 'number', min: 1, max: 10000, value: d.width },
      { key: 'height', label: '高さ (px)', type: 'number', min: 1, max: 10000, value: d.height },
      { key: 'anchor', label: '基準位置', type: 'select', value: '0.5,0.5', options: [
        ['0,0', '左上'], ['0.5,0', '上'], ['1,0', '右上'], ['0,0.5', '左'], ['0.5,0.5', '中央'],
        ['1,0.5', '右'], ['0,1', '左下'], ['0.5,1', '下'], ['1,1', '右下']] },
    ],
    onOk(v) {
      const w = clamp(Math.round(v.width) || 1, 1, 10000), h = clamp(Math.round(v.height) || 1, 1, 10000);
      const [ax, ay] = v.anchor.split(',').map(Number);
      const ox = Math.round((w - d.width) * ax), oy = Math.round((h - d.height) * ay);
      replaceLayerCanvases(w, h, (x, s) => x.drawImage(s, ox, oy));
      hist.push('カンバスサイズ');
      fitToScreen(1);
    },
  });
}
function cmdNew() {
  const d = state.doc;
  openDialog({
    title: '新規ドキュメント',
    fields: [
      { key: 'preset', label: 'プリセット', type: 'select', value: 'custom', options: [
        ['custom', 'カスタム'], ['1920x1080', 'フルHD (1920×1080)'], ['1280x720', 'HD (1280×720)'],
        ['1080x1080', '正方形 (1080×1080)'], ['1080x1920', '縦長 (1080×1920)'],
        ['2480x3508', 'A4 300dpi (2480×3508)'], ['800x600', '800×600']] },
      { key: 'width', label: '幅 (px)', type: 'number', min: 1, max: 10000, value: d.width },
      { key: 'height', label: '高さ (px)', type: 'number', min: 1, max: 10000, value: d.height },
      { key: 'bg', label: '背景', type: 'select', value: 'white', options: [
        ['white', 'ホワイト'], ['transparent', '透明'], ['fg', '描画色'], ['bg', '背景色']] },
    ],
    onChange(v, key, api) {
      if (key === 'preset' && v.preset !== 'custom') {
        const [w, h] = v.preset.split('x').map(Number);
        api.set('width', w); api.set('height', h);
      }
    },
    onOk(v) {
      if (!confirmDiscard()) return;
      const w = clamp(Math.round(v.width) || 1, 1, 10000), h = clamp(Math.round(v.height) || 1, 1, 10000);
      const bg = { white: '#ffffff', transparent: null, fg: state.fg, bg: state.bg }[v.bg];
      state.docName = 'untitled';
      newDocument(w, h, bg);
    },
  });
}

/* ================= ファイル ================= */
const fileInput = $('#fileInput');
function openFile(asLayer) {
  fileInput.dataset.mode = asLayer ? 'layer' : 'doc';
  fileInput.value = '';
  fileInput.click();
}
fileInput.addEventListener('change', async () => {
  const file = fileInput.files[0];
  if (!file) return;
  try {
    const img = await loadImageFile(file);
    if (fileInput.dataset.mode === 'layer') placeImage(img, baseName(file.name));
    else if (confirmDiscard()) openImageAsDocument(img, baseName(file.name));
  } catch (err) { toast(err.message); }
});

function exportImage(type, quality = 0.92) {
  ensureComposite();
  let src = comp;
  if (type === 'image/jpeg') {
    src = createCanvas(comp.width, comp.height);
    const x = src.getContext('2d');
    x.fillStyle = '#ffffff';
    x.fillRect(0, 0, src.width, src.height);
    x.drawImage(comp, 0, 0);
  }
  const ext = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' }[type];
  src.toBlob((blob) => {
    if (!blob) { toast('書き出しに失敗しました'); return; }
    const a = el('a', { href: URL.createObjectURL(blob), download: `${state.docName}.${ext}` });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 3000);
    toast(`${state.docName}.${ext} を書き出しました`);
  }, type, quality);
}
function cmdExportLossy(type) {
  openDialog({
    title: type === 'image/jpeg' ? 'JPEG で書き出し' : 'WebP で書き出し',
    fields: [{ key: 'q', label: '画質', type: 'range', min: 1, max: 100, value: 90 }],
    okLabel: '書き出し',
    onOk(v) { exportImage(type, v.q / 100); },
  });
}

/* ================= フィルター / 色調補正 ================= */
function boxesForGauss(sigma, n) {
  const wIdeal = Math.sqrt((12 * sigma * sigma) / n + 1);
  let wl = Math.floor(wIdeal);
  if (wl % 2 === 0) wl--;
  const wu = wl + 2;
  const mIdeal = (12 * sigma * sigma - n * wl * wl - 4 * n * wl - 3 * n) / (-4 * wl - 4);
  const m = Math.round(mIdeal);
  const sizes = [];
  for (let i = 0; i < n; i++) sizes.push(i < m ? wl : wu);
  return sizes;
}
function boxBlurH(src, dst, w, h, r) {
  const inv = 1 / (2 * r + 1);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let acc = 0;
    for (let k = -r; k <= r; k++) acc += src[row + clamp(k, 0, w - 1)];
    for (let x = 0; x < w; x++) {
      dst[row + x] = acc * inv;
      const add = x + r + 1, rem = x - r;
      acc += src[row + (add > w - 1 ? w - 1 : add)] - src[row + (rem < 0 ? 0 : rem)];
    }
  }
}
function boxBlurV(src, dst, w, h, r) {
  const inv = 1 / (2 * r + 1);
  for (let x = 0; x < w; x++) {
    let acc = 0;
    for (let k = -r; k <= r; k++) acc += src[clamp(k, 0, h - 1) * w + x];
    for (let y = 0; y < h; y++) {
      dst[y * w + x] = acc * inv;
      const add = y + r + 1, rem = y - r;
      acc += src[(add > h - 1 ? h - 1 : add) * w + x] - src[(rem < 0 ? 0 : rem) * w + x];
    }
  }
}
/** アルファを考慮したガウスぼかし（ボックスブラー 3 回で近似） */
function blurImageData(img, radius) {
  if (radius <= 0) return;
  const { width: w, height: h, data: d } = img;
  const n = w * h;
  const ch = [new Float32Array(n), new Float32Array(n), new Float32Array(n), new Float32Array(n)];
  for (let i = 0; i < n; i++) {
    const a = d[i * 4 + 3];
    const al = a / 255;
    ch[0][i] = d[i * 4] * al; ch[1][i] = d[i * 4 + 1] * al; ch[2][i] = d[i * 4 + 2] * al; ch[3][i] = a;
  }
  const tmp = new Float32Array(n);
  const boxes = boxesForGauss(radius, 3);
  for (const c of ch) {
    for (const bs of boxes) {
      const r = (bs - 1) / 2;
      if (r <= 0) continue;
      boxBlurH(c, tmp, w, h, r);
      boxBlurV(tmp, c, w, h, r);
    }
  }
  for (let i = 0; i < n; i++) {
    const a = ch[3][i];
    const al = a / 255;
    d[i * 4 + 3] = a;
    if (al > 0.0001) {
      d[i * 4] = ch[0][i] / al; d[i * 4 + 1] = ch[1][i] / al; d[i * 4 + 2] = ch[2][i] / al;
    }
  }
}
function convolve(img, k) {
  const { width: w, height: h, data: d } = img;
  const src = new Uint8ClampedArray(d);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let r = 0, g = 0, b = 0;
      for (let ky = -1; ky <= 1; ky++) {
        const sy = clamp(y + ky, 0, h - 1);
        for (let kx = -1; kx <= 1; kx++) {
          const sx = clamp(x + kx, 0, w - 1);
          const i = (sy * w + sx) * 4, kv = k[(ky + 1) * 3 + kx + 1];
          r += src[i] * kv; g += src[i + 1] * kv; b += src[i + 2] * kv;
        }
      }
      const o = (y * w + x) * 4;
      d[o] = r; d[o + 1] = g; d[o + 2] = b;
    }
  }
}
function applyLUT(img, lut) {
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) { d[i] = lut[d[i]]; d[i + 1] = lut[d[i + 1]]; d[i + 2] = lut[d[i + 2]]; }
}
function hue2rgb(p, q, t) {
  if (t < 0) t += 1;
  if (t > 1) t -= 1;
  if (t < 1 / 6) return p + (q - p) * 6 * t;
  if (t < 1 / 2) return q;
  if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
  return p;
}

const Filters = {
  brightnessContrast(img, { brightness, contrast }) {
    const b = brightness * 2.55, c = contrast * 2.55;
    const f = (259 * (c + 255)) / (255 * (259 - c));
    const lut = new Uint8ClampedArray(256);
    for (let i = 0; i < 256; i++) lut[i] = f * (i - 128) + 128 + b;
    applyLUT(img, lut);
  },
  levels(img, { inBlack, gamma, inWhite, outBlack, outWhite }) {
    const lut = new Uint8ClampedArray(256);
    const span = Math.max(1, inWhite - inBlack);
    for (let i = 0; i < 256; i++) {
      let v = clamp((i - inBlack) / span, 0, 1);
      v = Math.pow(v, 1 / gamma);
      lut[i] = outBlack + v * (outWhite - outBlack);
    }
    applyLUT(img, lut);
  },
  hueSaturation(img, { hue, saturation, lightness }) {
    const d = img.data, hs = hue / 360, sat = saturation / 100, lig = lightness / 100;
    for (let i = 0; i < d.length; i += 4) {
      let r = d[i] / 255, g = d[i + 1] / 255, b = d[i + 2] / 255;
      const max = Math.max(r, g, b), min = Math.min(r, g, b);
      let h = 0, s = 0, l = (max + min) / 2;
      if (max !== min) {
        const dd = max - min;
        s = l > 0.5 ? dd / (2 - max - min) : dd / (max + min);
        if (max === r) h = (g - b) / dd + (g < b ? 6 : 0);
        else if (max === g) h = (b - r) / dd + 2;
        else h = (r - g) / dd + 4;
        h /= 6;
      }
      h = (h + hs) % 1; if (h < 0) h += 1;
      s = sat >= 0 ? s + (1 - s) * sat * (s > 0 ? 1 : 0) : s * (1 + sat);
      l = lig >= 0 ? l + (1 - l) * lig : l * (1 + lig);
      if (s === 0) { r = g = b = l; }
      else {
        const q = l < 0.5 ? l * (1 + s) : l + s - l * s, p = 2 * l - q;
        r = hue2rgb(p, q, h + 1 / 3); g = hue2rgb(p, q, h); b = hue2rgb(p, q, h - 1 / 3);
      }
      d[i] = r * 255; d[i + 1] = g * 255; d[i + 2] = b * 255;
    }
  },
  grayscale(img) {
    const d = img.data;
    for (let i = 0; i < d.length; i += 4) {
      const v = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
      d[i] = d[i + 1] = d[i + 2] = v;
    }
  },
  invert(img) {
    const d = img.data;
    for (let i = 0; i < d.length; i += 4) { d[i] = 255 - d[i]; d[i + 1] = 255 - d[i + 1]; d[i + 2] = 255 - d[i + 2]; }
  },
  sepia(img) {
    const d = img.data;
    for (let i = 0; i < d.length; i += 4) {
      const r = d[i], g = d[i + 1], b = d[i + 2];
      d[i] = 0.393 * r + 0.769 * g + 0.189 * b;
      d[i + 1] = 0.349 * r + 0.686 * g + 0.168 * b;
      d[i + 2] = 0.272 * r + 0.534 * g + 0.131 * b;
    }
  },
  posterize(img, { levels }) {
    const step = 255 / (levels - 1);
    const lut = new Uint8ClampedArray(256);
    for (let i = 0; i < 256; i++) lut[i] = Math.round(Math.round(i / step) * step);
    applyLUT(img, lut);
  },
  threshold(img, { level }) {
    const d = img.data;
    for (let i = 0; i < d.length; i += 4) {
      const v = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2] >= level ? 255 : 0;
      d[i] = d[i + 1] = d[i + 2] = v;
    }
  },
  gaussianBlur(img, { radius }) { blurImageData(img, radius); },
  unsharp(img, { amount, radius }) {
    const blurred = new ImageData(new Uint8ClampedArray(img.data), img.width, img.height);
    blurImageData(blurred, radius);
    const d = img.data, b = blurred.data, k = amount / 100;
    for (let i = 0; i < d.length; i += 4) {
      d[i] += (d[i] - b[i]) * k; d[i + 1] += (d[i + 1] - b[i + 1]) * k; d[i + 2] += (d[i + 2] - b[i + 2]) * k;
    }
  },
  noise(img, { amount, mono }) {
    const d = img.data, k = amount * 2.55;
    for (let i = 0; i < d.length; i += 4) {
      if (mono) { const n = (Math.random() * 2 - 1) * k; d[i] += n; d[i + 1] += n; d[i + 2] += n; }
      else { d[i] += (Math.random() * 2 - 1) * k; d[i + 1] += (Math.random() * 2 - 1) * k; d[i + 2] += (Math.random() * 2 - 1) * k; }
    }
  },
  pixelate(img, { size }) {
    const { width: w, height: h, data: d } = img;
    const s = Math.max(1, Math.round(size));
    for (let by = 0; by < h; by += s) {
      for (let bx = 0; bx < w; bx += s) {
        const ex = Math.min(bx + s, w), ey = Math.min(by + s, h);
        let r = 0, g = 0, b = 0, a = 0, n = 0;
        for (let y = by; y < ey; y++) for (let x = bx; x < ex; x++) {
          const i = (y * w + x) * 4, al = d[i + 3];
          r += d[i] * al; g += d[i + 1] * al; b += d[i + 2] * al; a += al; n++;
        }
        const R = a ? r / a : 0, G = a ? g / a : 0, B = a ? b / a : 0, A = a / n;
        for (let y = by; y < ey; y++) for (let x = bx; x < ex; x++) {
          const i = (y * w + x) * 4;
          d[i] = R; d[i + 1] = G; d[i + 2] = B; d[i + 3] = A;
        }
      }
    }
  },
  emboss(img) { convolve(img, [-2, -1, 0, -1, 1, 1, 0, 1, 2]); },
  edges(img) { convolve(img, [-1, -1, -1, -1, 8, -1, -1, -1, -1]); },
  vignette(img, { amount, size }) {
    const { width: w, height: h, data: d } = img;
    const cx = w / 2, cy = h / 2, maxR = Math.hypot(cx, cy), inner = (size / 100) * maxR;
    const k = amount / 100;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const dist = Math.hypot(x - cx, y - cy);
      if (dist <= inner) continue;
      const t = Math.min(1, (dist - inner) / Math.max(1, maxR - inner));
      const f = 1 - k * t * t;
      const i = (y * w + x) * 4;
      d[i] *= f; d[i + 1] *= f; d[i + 2] *= f;
    }
  },
};

const FILTER_DEFS = {
  brightnessContrast: { label: '明るさ・コントラスト', fields: [
    { key: 'brightness', label: '明るさ', type: 'range', min: -100, max: 100, value: 0 },
    { key: 'contrast', label: 'コントラスト', type: 'range', min: -100, max: 100, value: 0 }] },
  levels: { label: 'レベル補正', fields: [
    { key: 'inBlack', label: '入力: シャドウ', type: 'range', min: 0, max: 253, value: 0 },
    { key: 'gamma', label: '入力: 中間調 (γ)', type: 'range', min: 0.1, max: 5, step: 0.01, value: 1 },
    { key: 'inWhite', label: '入力: ハイライト', type: 'range', min: 2, max: 255, value: 255 },
    { key: 'outBlack', label: '出力: 最小', type: 'range', min: 0, max: 255, value: 0 },
    { key: 'outWhite', label: '出力: 最大', type: 'range', min: 0, max: 255, value: 255 }] },
  hueSaturation: { label: '色相・彩度', fields: [
    { key: 'hue', label: '色相', type: 'range', min: -180, max: 180, value: 0 },
    { key: 'saturation', label: '彩度', type: 'range', min: -100, max: 100, value: 0 },
    { key: 'lightness', label: '明度', type: 'range', min: -100, max: 100, value: 0 }] },
  grayscale: { label: '白黒' },
  invert: { label: '階調の反転' },
  sepia: { label: 'セピア' },
  posterize: { label: 'ポスタリゼーション', fields: [{ key: 'levels', label: '階調数', type: 'range', min: 2, max: 32, value: 4 }] },
  threshold: { label: '2 階調化', fields: [{ key: 'level', label: 'しきい値', type: 'range', min: 1, max: 255, value: 128 }] },
  gaussianBlur: { label: 'ぼかし (ガウス)', pad: (v) => v.radius * 3, fields: [
    { key: 'radius', label: '半径 (px)', type: 'range', min: 0.1, max: 100, step: 0.1, value: 4 }] },
  unsharp: { label: 'アンシャープマスク', pad: (v) => v.radius * 3, fields: [
    { key: 'amount', label: '量 (%)', type: 'range', min: 1, max: 500, value: 100 },
    { key: 'radius', label: '半径 (px)', type: 'range', min: 0.1, max: 50, step: 0.1, value: 1.5 }] },
  noise: { label: 'ノイズを加える', fields: [
    { key: 'amount', label: '量 (%)', type: 'range', min: 0, max: 100, value: 15 },
    { key: 'mono', label: 'グレースケールノイズ', type: 'checkbox', value: true }] },
  pixelate: { label: 'モザイク', fields: [{ key: 'size', label: 'セルの大きさ (px)', type: 'range', min: 2, max: 200, value: 12 }] },
  emboss: { label: 'エンボス', pad: () => 2 },
  edges: { label: '輪郭検出', pad: () => 2 },
  vignette: { label: '周辺光量を落とす', fields: [
    { key: 'amount', label: '量 (%)', type: 'range', min: 0, max: 100, value: 60 },
    { key: 'size', label: '中心の明るい範囲 (%)', type: 'range', min: 0, max: 95, value: 40 }] },
};

/** 選択範囲（なければレイヤー全体）にフィルターを適用する。original は適用前のレイヤー内容 */
function applyFilter(layer, original, id, params) {
  const def = FILTER_DEFS[id], d = state.doc;
  const pad = def.pad ? Math.ceil(def.pad(params)) : 0;
  const s = state.selection;
  // ビネットは常にレイヤー全体を基準にする
  const base = s && id !== 'vignette' ? selectionBounds(s) : { x: 0, y: 0, w: d.width, h: d.height };
  const b = intRect(base, pad);
  if (b.w < 1 || b.h < 1) return;
  const tmp = createCanvas(b.w, b.h);
  const tctx = tmp.getContext('2d', { willReadFrequently: true });
  tctx.drawImage(original, -b.x, -b.y);
  const img = tctx.getImageData(0, 0, b.w, b.h);
  Filters[id](img, params);
  tctx.putImageData(img, 0, 0);
  const ctx = layer.ctx;
  ctx.clearRect(0, 0, d.width, d.height);
  ctx.drawImage(original, 0, 0);
  ctx.save();
  clipToSelection(ctx);
  ctx.clearRect(b.x, b.y, b.w, b.h);
  ctx.drawImage(tmp, b.x, b.y);
  ctx.restore();
  requestRender();
}
function runFilter(id) {
  const layer = activeLayer();
  if (!checkEditable(layer)) return;
  const def = FILTER_DEFS[id];
  const original = cloneCanvas(layer.canvas);
  const restore = () => {
    layer.ctx.clearRect(0, 0, state.doc.width, state.doc.height);
    layer.ctx.drawImage(original, 0, 0);
    requestRender();
  };
  if (!def.fields) {
    applyFilter(layer, original, id, {});
    markDirty(layer);
    hist.push(def.label);
    return;
  }
  openDialog({
    title: def.label,
    fields: def.fields,
    preview: true,
    onChange(v) { if (v.__preview) applyFilter(layer, original, id, v); else restore(); },
    onOk(v) {
      applyFilter(layer, original, id, v);
      markDirty(layer);
      hist.push(def.label);
    },
    onCancel: restore,
  });
}

/* ================= ダイアログ ================= */
let dlg = null;
function openDialog({ title, fields = [], html = null, onChange = null, onOk = null, onCancel = null, okLabel = 'OK', cancelLabel = 'キャンセル', preview = false }) {
  closeMenus();
  if (textEdit) commitText();
  const body = $('#dlgBody');
  body.innerHTML = '';
  $('#dlgTitle').textContent = title;
  $('#dlgOk').textContent = okLabel;
  $('#dlgCancel').textContent = cancelLabel || '';
  $('#dlgCancel').hidden = !cancelLabel;

  const vals = {}, setters = {};
  let timer = null;
  const api = { set(key, v) { vals[key] = v; if (setters[key]) setters[key](v); } };
  const fire = (key) => {
    if (!onChange) return;
    if (preview) { clearTimeout(timer); timer = setTimeout(() => onChange({ ...vals }, key, api), 80); }
    else onChange({ ...vals }, key, api);
  };
  if (html) body.insertAdjacentHTML('beforeend', html);

  for (const f of fields) {
    vals[f.key] = f.value;
    if (f.type === 'checkbox') {
      const cb = el('input', { type: 'checkbox', checked: !!f.value });
      cb.addEventListener('change', () => { vals[f.key] = cb.checked; fire(f.key); });
      setters[f.key] = (v) => { cb.checked = v; };
      body.append(el('label', { class: 'field wide' }, el('span', {}, f.label), el('span', {}, cb)));
    } else if (f.type === 'select') {
      const sel = el('select');
      for (const [v, l] of f.options) sel.append(el('option', { value: v }, l));
      sel.value = f.value;
      sel.addEventListener('change', () => { vals[f.key] = sel.value; fire(f.key); });
      setters[f.key] = (v) => { sel.value = v; };
      body.append(el('label', { class: 'field wide' }, el('span', {}, f.label), sel));
    } else if (f.type === 'number') {
      const num = el('input', { type: 'number', min: f.min, max: f.max, step: f.step || 1, value: f.value });
      num.addEventListener('input', () => {
        const v = parseFloat(num.value);
        if (!isNaN(v)) { vals[f.key] = v; fire(f.key); }
      });
      setters[f.key] = (v) => { num.value = v; };
      body.append(el('label', { class: 'field wide' }, el('span', {}, f.label), num));
    } else {
      const range = el('input', { type: 'range', min: f.min, max: f.max, step: f.step || 1, value: f.value });
      const num = el('input', { type: 'number', min: f.min, max: f.max, step: f.step || 1, value: f.value });
      range.addEventListener('input', () => {
        const v = parseFloat(range.value);
        num.value = v; vals[f.key] = v; fire(f.key);
      });
      num.addEventListener('input', () => {
        const v = parseFloat(num.value);
        if (isNaN(v)) return;
        const c = clamp(v, f.min, f.max);
        range.value = c; vals[f.key] = c; fire(f.key);
      });
      setters[f.key] = (v) => { range.value = v; num.value = v; };
      body.append(el('label', { class: 'field' }, el('span', {}, f.label), range, num));
    }
  }
  if (preview) {
    vals.__preview = true;
    const cb = el('input', { type: 'checkbox', checked: true });
    cb.addEventListener('change', () => { vals.__preview = cb.checked; fire('__preview'); });
    body.append(el('label', { class: 'field wide' }, el('span', {}, 'プレビュー'), el('span', {}, cb)));
  }

  dlg = { onOk, onCancel, vals, clear: () => clearTimeout(timer) };
  $('#modal').hidden = false;
  state.modalOpen = true;
  if (preview && onChange) onChange({ ...vals }, null, api);
  setTimeout(() => {
    const first = body.querySelector('input[type=number], select');
    (first || $('#dlgOk')).focus();
  }, 0);
  return api;
}
function closeDialog(ok) {
  if (!dlg) return;
  const d = dlg;
  dlg = null;
  d.clear();
  $('#modal').hidden = true;
  state.modalOpen = false;
  if (ok) { if (d.onOk) d.onOk({ ...d.vals }); }
  else if (d.onCancel) d.onCancel();
}
$('#dlgOk').addEventListener('click', () => closeDialog(true));
$('#dlgCancel').addEventListener('click', () => closeDialog(false));

function showHelp() {
  const rows = [
    ['V / M / L / C', '移動 / 選択 / なげなわ / 切り抜き'],
    ['I / B / E / K / G', 'スポイト / ブラシ / 消しゴム / 塗りつぶし / グラデーション'],
    ['T / U / H / Z', 'テキスト / シェイプ / 手のひら / ズーム'],
    ['Space + ドラッグ', '一時的に手のひらツール'],
    ['[ / ]', 'ブラシサイズを小さく / 大きく'],
    ['X / D', '描画色と背景色を入れ替え / 初期設定に戻す'],
    [`${MOD}Z / ${MOD}Shift+Z`, '取り消し / やり直し'],
    [`${MOD}A / ${MOD}D / ${MOD}Shift+I`, 'すべて選択 / 選択解除 / 選択範囲を反転'],
    [`${MOD}C / ${MOD}X / ${MOD}V`, 'コピー / カット / ペースト（新規レイヤー）'],
    ['Delete', '選択範囲を消去'],
    [`Alt+Delete / ${MOD}Delete`, '描画色 / 背景色で塗りつぶし'],
    [`${MOD}J / ${MOD}E / ${MOD}Shift+N`, 'レイヤーを複製 / 下と結合 / 新規レイヤー'],
    [`${MOD}+ / ${MOD}- / ${MOD}0 / ${MOD}1`, '拡大 / 縮小 / 画面に合わせる / 100%'],
    [`${MOD}O / ${MOD}S`, '開く / PNG で書き出し'],
    ['ホイール / Ctrl+ホイール', 'スクロール / ズーム（トラックパッドはピンチでズーム）'],
    ['矢印キー', '移動ツールで 1px 移動（Shift で 10px）'],
  ];
  const html = '<table class="help-table">' + rows.map(([k, v]) => `<tr><td>${k}</td><td>${v}</td></tr>`).join('') + '</table>' +
    '<p class="hint" style="margin:6px 0 0">画像はウィンドウへのドラッグ＆ドロップ、またはクリップボードからのペーストでも読み込めます。</p>';
  openDialog({ title: 'キーボードショートカット', html, okLabel: '閉じる', cancelLabel: null });
}

/* ================= メニュー ================= */
const MENUS = [
  { label: 'ファイル', items: [
    ['新規...', '', cmdNew],
    ['開く...', 'Ctrl+O', () => openFile(false)],
    ['画像をレイヤーとして配置...', '', () => openFile(true)],
    '-',
    ['PNG で書き出し', 'Ctrl+S', () => exportImage('image/png')],
    ['JPEG で書き出し...', '', () => cmdExportLossy('image/jpeg')],
    ['WebP で書き出し...', '', () => cmdExportLossy('image/webp')],
  ] },
  { label: '編集', items: [
    ['取り消し', 'Ctrl+Z', () => hist.undo()],
    ['やり直し', 'Ctrl+Shift+Z', () => hist.redo()],
    '-',
    ['カット', 'Ctrl+X', () => copySelection(true)],
    ['コピー', 'Ctrl+C', () => copySelection(false)],
    ['ペースト', 'Ctrl+V', pasteFromMenu],
    ['消去', 'Delete', clearArea],
    '-',
    ['描画色で塗りつぶし', 'Alt+Delete', () => fillArea(state.fg)],
    ['背景色で塗りつぶし', 'Ctrl+Delete', () => fillArea(state.bg)],
    ['境界線を描く...', '', cmdStrokeSelection],
  ] },
  { label: 'イメージ', items: [
    ['明るさ・コントラスト...', '', () => runFilter('brightnessContrast')],
    ['レベル補正...', '', () => runFilter('levels')],
    ['色相・彩度...', '', () => runFilter('hueSaturation')],
    ['白黒', '', () => runFilter('grayscale')],
    ['セピア', '', () => runFilter('sepia')],
    ['階調の反転', '', () => runFilter('invert')],
    ['ポスタリゼーション...', '', () => runFilter('posterize')],
    ['2 階調化...', '', () => runFilter('threshold')],
    '-',
    ['画像解像度...', '', cmdImageSize],
    ['カンバスサイズ...', '', cmdCanvasSize],
    ['選択範囲で切り抜き', '', cropToSelection],
    '-',
    ['90° 時計回りに回転', '', () => rotateDoc('cw')],
    ['90° 反時計回りに回転', '', () => rotateDoc('ccw')],
    ['180° 回転', '', () => rotateDoc('180')],
    ['カンバスを左右反転', '', () => rotateDoc('flipH')],
    ['カンバスを上下反転', '', () => rotateDoc('flipV')],
  ] },
  { label: 'レイヤー', items: [
    ['新規レイヤー', 'Ctrl+Shift+N', newLayer],
    ['レイヤーを複製', 'Ctrl+J', duplicateLayer],
    ['レイヤーを削除', '', deleteLayer],
    '-',
    ['下のレイヤーと結合', 'Ctrl+E', mergeDown],
    ['画像を統合', '', flattenImage],
    '-',
    ['レイヤーを左右反転', '', () => flipLayer(true)],
    ['レイヤーを上下反転', '', () => flipLayer(false)],
  ] },
  { label: '選択範囲', items: [
    ['すべてを選択', 'Ctrl+A', selectAll],
    ['選択を解除', 'Ctrl+D', deselect],
    ['選択範囲を反転', 'Ctrl+Shift+I', invertSelection],
  ] },
  { label: 'フィルター', items: [
    ['ぼかし (ガウス)...', '', () => runFilter('gaussianBlur')],
    ['アンシャープマスク...', '', () => runFilter('unsharp')],
    ['ノイズを加える...', '', () => runFilter('noise')],
    ['モザイク...', '', () => runFilter('pixelate')],
    ['周辺光量を落とす...', '', () => runFilter('vignette')],
    '-',
    ['エンボス', '', () => runFilter('emboss')],
    ['輪郭検出', '', () => runFilter('edges')],
  ] },
  { label: '表示', items: [
    ['ズームイン', 'Ctrl++', () => zoomStep(1)],
    ['ズームアウト', 'Ctrl+-', () => zoomStep(-1)],
    ['画面に合わせる', 'Ctrl+0', () => fitToScreen()],
    ['100%', 'Ctrl+1', () => setZoom(1)],
  ] },
  { label: 'ヘルプ', items: [
    ['キーボードショートカット', '', showHelp],
  ] },
];

let menuActive = false;
function closeMenus() {
  document.querySelectorAll('.menu.open').forEach((m) => m.classList.remove('open'));
  menuActive = false;
}
function buildMenus() {
  const nav = $('#menus');
  for (const m of MENUS) {
    const wrap = el('div', { class: 'menu' });
    const btn = el('button', { class: 'menu-btn' }, m.label);
    const dd = el('div', { class: 'dropdown' });
    for (const it of m.items) {
      if (it === '-') { dd.append(el('hr')); continue; }
      const [label, sc, fn] = it;
      const shortcut = sc ? sc.replace('Ctrl+', MOD).replace('Shift+', IS_MAC ? '⇧' : 'Shift+').replace('Alt+', IS_MAC ? '⌥' : 'Alt+') : '';
      dd.append(el('button', { class: 'menu-item', onclick: () => { closeMenus(); fn(); } },
        el('span', {}, label), el('span', { class: 'sc' }, shortcut)));
    }
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const open = wrap.classList.contains('open');
      closeMenus();
      if (!open) { wrap.classList.add('open'); menuActive = true; }
    });
    btn.addEventListener('mouseenter', () => {
      if (menuActive && !wrap.classList.contains('open')) { closeMenus(); wrap.classList.add('open'); menuActive = true; }
    });
    wrap.append(btn, dd);
    nav.append(wrap);
  }
  document.addEventListener('pointerdown', (e) => { if (!e.target.closest('.menu')) closeMenus(); });
}

/* ================= パネル ================= */
const BLEND_MODES = [
  ['source-over', '通常'], ['multiply', '乗算'], ['screen', 'スクリーン'], ['overlay', 'オーバーレイ'],
  ['darken', '比較 (暗)'], ['lighten', '比較 (明)'], ['color-dodge', '覆い焼きカラー'], ['color-burn', '焼き込みカラー'],
  ['hard-light', 'ハードライト'], ['soft-light', 'ソフトライト'], ['difference', '差の絶対値'], ['exclusion', '除外'],
  ['hue', '色相'], ['saturation', '彩度'], ['color', 'カラー'], ['luminosity', '輝度'],
];
const blendSelect = $('#blendSelect'), opacityRange = $('#opacityRange'), opacityVal = $('#opacityVal');
for (const [v, l] of BLEND_MODES) blendSelect.append(el('option', { value: v }, l));
blendSelect.addEventListener('change', () => {
  activeLayer().blend = blendSelect.value;
  blendSelect.blur();
  hist.push('描画モードの変更');
});
opacityRange.addEventListener('input', () => {
  activeLayer().opacity = opacityRange.value / 100;
  opacityVal.textContent = opacityRange.value + '%';
  requestRender();
});
opacityRange.addEventListener('change', () => hist.push('不透明度の変更'));

$('#btnNewLayer').addEventListener('click', newLayer);
$('#btnDupLayer').addEventListener('click', duplicateLayer);
$('#btnDelLayer').addEventListener('click', deleteLayer);
$('#btnMergeDown').addEventListener('click', mergeDown);
$('#btnLayerUp').addEventListener('click', () => moveLayerTo(state.doc.active, state.doc.active + 1));
$('#btnLayerDown').addEventListener('click', () => moveLayerTo(state.doc.active, state.doc.active - 1));

function drawThumb(target, src) {
  const x = target.getContext('2d');
  const W = target.width, H = target.height;
  x.clearRect(0, 0, W, H);
  const s = Math.min(W / src.width, H / src.height);
  const w = src.width * s, h = src.height * s, ox = (W - w) / 2, oy = (H - h) / 2;
  x.fillStyle = x.createPattern(checkerTile, 'repeat');
  x.fillRect(ox, oy, w, h);
  x.imageSmoothingQuality = 'high';
  x.drawImage(src, ox, oy, w, h);
}
function renameLayer(l, nameEl) {
  const input = el('input', { type: 'text', value: l.name, class: 'rename' });
  nameEl.replaceWith(input);
  input.focus();
  input.select();
  let done = false;
  const finish = (ok) => {
    if (done) return;
    done = true;
    const v = input.value.trim();
    if (ok && v && v !== l.name) { l.name = v; hist.push('レイヤー名の変更'); }
    else refreshLayersPanel();
  };
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') finish(true);
    else if (e.key === 'Escape') finish(false);
  });
  input.addEventListener('blur', () => finish(true));
  input.addEventListener('click', (e) => e.stopPropagation());
}
function refreshLayersPanel() {
  const d = state.doc, ul = $('#layerList');
  ul.innerHTML = '';
  for (let i = d.layers.length - 1; i >= 0; i--) {
    const l = d.layers[i];
    const thumb = createCanvas(72, 72);
    drawThumb(thumb, l.canvas);
    const eye = el('button', {
      class: 'eye' + (l.visible ? '' : ' off'), title: '表示 / 非表示',
      onclick: (e) => { e.stopPropagation(); l.visible = !l.visible; hist.push(l.visible ? 'レイヤーを表示' : 'レイヤーを非表示'); },
    });
    eye.innerHTML = ICON_EYE;
    const name = el('span', { class: 'name' }, l.name);
    const metaParts = [];
    if (l.blend !== 'source-over') metaParts.push(BLEND_MODES.find((b) => b[0] === l.blend)[1]);
    if (l.opacity < 1) metaParts.push(pct(l.opacity));
    const li = el('li', {
      class: 'layer' + (i === d.active ? ' active' : '') + (l.visible ? '' : ' hidden'),
      draggable: true,
      title: 'ダブルクリックで名前を変更 / ドラッグで並べ替え',
      onclick: () => { if (d.active !== i) { d.active = i; refreshLayersPanel(); } },
    }, eye, thumb, el('div', { class: 'info' }, name, metaParts.length ? el('span', { class: 'meta' }, metaParts.join(' · ')) : null));
    li.addEventListener('dblclick', () => renameLayer(l, name));
    li.addEventListener('dragstart', (e) => { e.dataTransfer.setData('text/x-layer', String(i)); e.dataTransfer.effectAllowed = 'move'; });
    li.addEventListener('dragover', (e) => {
      if (e.dataTransfer.types.includes('text/x-layer')) { e.preventDefault(); li.classList.add('drop'); }
    });
    li.addEventListener('dragleave', () => li.classList.remove('drop'));
    li.addEventListener('drop', (e) => {
      e.preventDefault();
      e.stopPropagation();
      li.classList.remove('drop');
      const from = parseInt(e.dataTransfer.getData('text/x-layer'), 10);
      if (!isNaN(from) && from !== i) moveLayerTo(from, i);
    });
    ul.append(li);
  }
  const a = activeLayer();
  blendSelect.value = a.blend;
  opacityRange.value = Math.round(a.opacity * 100);
  opacityVal.textContent = Math.round(a.opacity * 100) + '%';
}
function refreshHistoryPanel() {
  const ul = $('#historyList');
  ul.innerHTML = '';
  hist.stack.forEach((h, i) => {
    ul.append(el('li', {
      class: (i === hist.index ? 'current' : '') + (i > hist.index ? ' future' : ''),
      onclick: () => hist.restore(i),
    }, h.label));
  });
  const cur = ul.children[hist.index];
  if (cur) cur.scrollIntoView({ block: 'nearest' });
}

/* ================= ステータス ================= */
function updateStatus() {
  const d = state.doc;
  $('#stZoom').textContent = `${Math.round(state.zoom * 1000) / 10}%`;
  $('#stSize').textContent = `${d.width} × ${d.height} px`;
  $('#stName').textContent = `${state.docName} — レイヤー ${d.layers.length}`;
}
let toastTimer = null;
function toast(msg) {
  const m = $('#stMsg');
  m.textContent = msg;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { m.textContent = ''; }, 2800);
}

/* ================= 入力イベント ================= */
view.addEventListener('pointerdown', (e) => {
  if (state.modalOpen) return;
  closeMenus();
  if (textEdit && state.tool !== 'text') commitText();
  const p = screenToDoc(e);
  if (e.button === 1 || (e.button === 0 && (spaceDown || state.tool === 'hand'))) {
    e.preventDefault();
    view.setPointerCapture(e.pointerId);
    panDrag = { x: e.clientX, y: e.clientY, px: state.panX, py: state.panY };
    requestRender(false);
    return;
  }
  if (e.button !== 0) return;
  view.setPointerCapture(e.pointerId);
  const t = TOOLS[state.tool];
  if (t.down) t.down(p, e);
  requestRender(false);
});
view.addEventListener('pointermove', (e) => {
  state.pointer = localPoint(e);
  const p = screenToDoc(e);
  $('#stPos').textContent = `X: ${Math.floor(p.x)}  Y: ${Math.floor(p.y)}`;
  if (panDrag) {
    state.panX = panDrag.px + (e.clientX - panDrag.x);
    state.panY = panDrag.py + (e.clientY - panDrag.y);
    afterViewChange();
    return;
  }
  const t = TOOLS[state.tool];
  if ((e.buttons & 1) && t.move) t.move(p, e);
  requestRender(false);
});
function endPointer(e) {
  if (panDrag) { panDrag = null; requestRender(false); return; }
  if (drag) {
    const t = TOOLS[state.tool];
    if (t.up) t.up(screenToDoc(e), e); else drag = null;
  }
  requestRender(false);
}
view.addEventListener('pointerup', endPointer);
view.addEventListener('pointercancel', endPointer);
view.addEventListener('pointerleave', () => { state.pointer = null; requestRender(false); });
view.addEventListener('dblclick', () => { if (state.tool === 'crop' && state.cropRect) applyCrop(); });
view.addEventListener('contextmenu', (e) => e.preventDefault());
view.addEventListener('wheel', (e) => {
  e.preventDefault();
  if (e.ctrlKey || e.metaKey || e.altKey) {
    const l = localPoint(e);
    // トラックパッドのピンチ（小さい delta）とマウスホイール（大きい delta）で感度を変える
    const k = Math.abs(e.deltaY) < 40 ? 0.01 : 0.0025;
    setZoom(state.zoom * Math.exp(-e.deltaY * k), l.x, l.y);
  } else {
    state.panX -= e.shiftKey && !e.deltaX ? e.deltaY : e.deltaX;
    state.panY -= e.shiftKey && !e.deltaX ? 0 : e.deltaY;
    afterViewChange();
  }
}, { passive: false });

window.addEventListener('resize', () => requestRender(false));
window.addEventListener('beforeunload', (e) => {
  if (hist.stack.length > 1) { e.preventDefault(); e.returnValue = ''; }
});

function isTypingTarget(t) {
  if (!t || !t.tagName) return false;
  if (t.tagName === 'TEXTAREA' || t.tagName === 'SELECT') return true;
  if (t.tagName === 'INPUT') return !['range', 'checkbox', 'color', 'button'].includes(t.type);
  return t.isContentEditable;
}

document.addEventListener('keydown', (e) => {
  if (e.isComposing) return;
  if (state.modalOpen) {
    if (e.key === 'Escape') { e.preventDefault(); closeDialog(false); }
    else if (e.key === 'Enter' && e.target.tagName !== 'BUTTON') { e.preventDefault(); closeDialog(true); }
    return;
  }
  if (isTypingTarget(e.target)) return;
  const mod = e.ctrlKey || e.metaKey;
  const code = e.code;

  if (mod) {
    let handled = true;
    if (code === 'KeyZ') { if (e.shiftKey) hist.redo(); else hist.undo(); }
    else if (code === 'KeyY') hist.redo();
    else if (code === 'KeyA') selectAll();
    else if (code === 'KeyD') deselect();
    else if (code === 'KeyI' && e.shiftKey) invertSelection();
    else if (code === 'KeyC') copySelection(false);
    else if (code === 'KeyX') copySelection(true);
    else if (code === 'KeyV') handled = false;            // paste イベントで処理
    else if (code === 'KeyO') openFile(false);
    else if (code === 'KeyS') exportImage('image/png');
    else if (code === 'KeyJ') duplicateLayer();
    else if (code === 'KeyE') mergeDown();
    else if (code === 'KeyN' && e.shiftKey) newLayer();
    else if (e.key === '0') fitToScreen();
    else if (e.key === '1') setZoom(1);
    else if (e.key === '=' || e.key === '+' || e.key === ';') zoomStep(1);
    else if (e.key === '-') zoomStep(-1);
    else if (e.key === 'Backspace' || e.key === 'Delete') fillArea(state.bg);
    else handled = false;
    if (handled) e.preventDefault();
    return;
  }

  if (e.key === ' ') {
    e.preventDefault();
    if (!spaceDown) { spaceDown = true; requestRender(false); }
    return;
  }
  if (e.altKey && (e.key === 'Backspace' || e.key === 'Delete')) { e.preventDefault(); fillArea(state.fg); return; }
  if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); clearArea(); return; }
  if (e.key === 'Escape') {
    if (state.cropRect) { state.cropRect = null; buildOptionsBar(); requestRender(false); }
    return;
  }
  if (e.key === 'Enter') { if (state.cropRect) applyCrop(); return; }
  if (e.key === '[' || e.key === ']') {
    const o = state.opts[state.tool];
    if (o && 'size' in o) {
      const step = o.size < 10 ? 1 : o.size < 50 ? 5 : o.size < 100 ? 10 : 25;
      o.size = clamp(o.size + (e.key === ']' ? step : -step), 1, state.tool === 'text' ? 400 : 500);
      buildOptionsBar();
      styleTextInput();
      requestRender(false);
    }
    return;
  }
  if (e.key.startsWith('Arrow') && state.tool === 'move') {
    e.preventDefault();
    const s = e.shiftKey ? 10 : 1;
    const dx = e.key === 'ArrowLeft' ? -s : e.key === 'ArrowRight' ? s : 0;
    const dy = e.key === 'ArrowUp' ? -s : e.key === 'ArrowDown' ? s : 0;
    nudge(dx, dy);
    return;
  }
  if (e.altKey) return;
  if (code === 'KeyX') { setColors(state.bg, state.fg); return; }
  if (code === 'KeyD') { setColors('#000000', '#ffffff'); return; }
  const def = TOOL_DEFS.find((t) => t.code === code);
  if (def) {
    if (def.id === 'marquee' && state.tool === 'marquee') {
      state.opts.marquee.kind = state.opts.marquee.kind === 'rect' ? 'ellipse' : 'rect';
      buildOptionsBar();
    } else setTool(def.id);
  }
});
document.addEventListener('keyup', (e) => {
  if (e.key === ' ') { spaceDown = false; requestRender(false); }
});
window.addEventListener('blur', () => { spaceDown = false; });

document.addEventListener('paste', async (e) => {
  if (state.modalOpen || isTypingTarget(e.target)) return;
  const items = e.clipboardData ? [...e.clipboardData.items] : [];
  const imgItem = items.find((it) => it.kind === 'file' && it.type.startsWith('image/'));
  e.preventDefault();
  try {
    if (imgItem) await pasteBlob(imgItem.getAsFile());
    else pasteInternal();
  } catch (err) { toast(err.message); }
});

// ドラッグ＆ドロップで画像を開く
workspace.addEventListener('dragover', (e) => {
  if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); workspace.classList.add('dragover'); }
});
workspace.addEventListener('dragleave', (e) => { if (e.target === workspace || e.target === view) workspace.classList.remove('dragover'); });
workspace.addEventListener('drop', async (e) => {
  workspace.classList.remove('dragover');
  const files = [...e.dataTransfer.files].filter((f) => f.type.startsWith('image/'));
  if (!files.length) return;
  e.preventDefault();
  try {
    // 未編集のドキュメントなら新規に開き、それ以外はレイヤーとして配置する
    let first = true;
    for (const f of files) {
      const img = await loadImageFile(f);
      if (first && hist.stack.length <= 1) openImageAsDocument(img, baseName(f.name));
      else placeImage(img, baseName(f.name));
      first = false;
    }
  } catch (err) { toast(err.message); }
});

/* ================= 起動 ================= */
function buildToolbar() {
  const tb = $('#tools');
  for (const t of TOOL_DEFS) {
    const b = el('button', { class: 'tool', title: `${t.name} (${t.key})`, onclick: () => setTool(t.id) });
    b.dataset.tool = t.id;
    b.innerHTML = `<svg viewBox="0 0 24 24">${ICONS[t.id]}</svg>`;
    tb.append(b);
  }
}

buildMenus();
buildToolbar();
setColors('#000000', '#ffffff');
newDocument(1280, 800, '#ffffff');
setTool('brush');
toast('画像をドラッグ＆ドロップするか、ファイル > 開く で読み込めます');
})();
