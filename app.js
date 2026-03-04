import { openDB, tx, idbGet, idbPut, idbDel } from "./idb.js";
/**
 * DrawNote Pro — Stable v3
 * - Vector ink (pen/marker) + vector segment eraser
 * - Raster ink + true pixel eraser (tile-based infinite bitmap layer)
 * - Infinite canvas with pinch zoom (2-finger) always
 * - Hand tool for 1-finger pan
 * - Shapes (line/rect/ellipse) + optional Snap
 * - Layers (vector layers: reorder/hide/lock/opacity)
 * - “Make space” buttons = nudge view (fast, OneNote-like)
 * - Offline persistence (IndexedDB): notebook + raster tiles
 *
 * NOTE: Keep index.html tool data-tool values matching Tool enum below.
 */

// ------------------------- Helpers -------------------------
const $ = (q) => document.querySelector(q);
const $$ = (q) => Array.from(document.querySelectorAll(q));
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const now = () => Date.now();
const uuid = () =>
  (globalThis.crypto?.randomUUID?.() ||
    (String(Date.now()) + Math.random().toString(16).slice(2)));

function showToast(msg) {
  const el = $("#toast");
  if (!el) return;
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.add("hidden"), 1500);
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (m) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#039;"
  }[m]));
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

async function exportPNGView() {
  const r = wrap.getBoundingClientRect();
  const out = document.createElement("canvas");
  out.width = Math.round(r.width);
  out.height = Math.round(r.height);
  const c = out.getContext("2d", { alpha: false });

  // draw same as render(), but onto out canvas
  // background
  c.fillStyle = "#fff";
  c.fillRect(0, 0, out.width, out.height);

  // mimic your background grid in screen space
  // (reuse existing function but it depends on wrap/view, so easiest:
  // call drawBackgroundGrid(c) after temporarily faking ctx2 using same r/view)
  // You can directly call your existing drawBackgroundGrid(c) because it uses wrap + view.
  drawBackgroundGrid(c);

  // world content
  c.save();
  c.translate(view.offsetX, view.offsetY);
  c.scale(view.scale, view.scale);

  drawRaster(c);

  for (const layer of notebook.layers) {
    if (!layer.visible) continue;
    c.save();
    c.globalAlpha = layer.opacity ?? 1;
    for (const it of (layer.items || [])) {
      if (it.kind === "stroke") drawStroke(c, it);
      else if (it.kind === "shape") drawShape(c, it);
      else if (it.kind === "text") drawText(c, it);
      else if (it.kind === "image") drawImage(c, it);
    }
    c.restore();
  }

  c.restore();

  const blob = await new Promise(res => out.toBlob(res, "image/png"));
  downloadBlob(blob, `${(notebook.title || "note").replace(/[^a-z0-9\\-_ ]/gi,"")}-view.png`);
}

async function exportPNGAll() {
  // compute bounds from vector items
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;

  for (const layer of notebook.layers) {
    for (const it of (layer.items || [])) {
      const b = bboxOfItem(it);
      if (!b) continue;
      minX = Math.min(minX, b.x1);
      minY = Math.min(minY, b.y1);
      maxX = Math.max(maxX, b.x2);
      maxY = Math.max(maxY, b.y2);
    }
  }

  // include raster tiles bounds from DB (not only loaded tiles)
  const rows = await dbAllByIndex("tiles", "noteId", notebook.id);
  for (const row of rows) {
    const x1 = row.tx * TILE_WORLD;
    const y1 = row.ty * TILE_WORLD;
    const x2 = x1 + TILE_WORLD;
    const y2 = y1 + TILE_WORLD;
    minX = Math.min(minX, x1);
    minY = Math.min(minY, y1);
    maxX = Math.max(maxX, x2);
    maxY = Math.max(maxY, y2);
  }

  if (!isFinite(minX)) {
    showToast("Nothing to export");
    return;
  }

  // add padding
  const pad = 40;
  minX -= pad; minY -= pad; maxX += pad; maxY += pad;

  // limit export size to avoid memory crash
  const maxPx = 5000; // safe-ish
  const w = maxX - minX;
  const h = maxY - minY;
  const scale = Math.min(1, maxPx / Math.max(w, h));

  const out = document.createElement("canvas");
  out.width = Math.round(w * scale);
  out.height = Math.round(h * scale);
  const c = out.getContext("2d", { alpha: false });

  c.fillStyle = "#fff";
  c.fillRect(0, 0, out.width, out.height);

  c.save();
  c.scale(scale, scale);
  // translate world so minX/minY maps to 0,0
  c.translate(-minX, -minY);

  // Apply view transform NOT needed here; we want world directly
  // Draw raster tiles from loaded memory if present:
  // We'll draw from loaded tiles Map for those present.
  if (notebook.raster?.visible) {
    c.save();
    c.globalAlpha = notebook.raster.opacity ?? 1;
    for (const [key, t] of tiles.entries()) {
      const [txS, tyS] = key.split(",");
      const txN = Number(txS), tyN = Number(tyS);
      c.drawImage(t.canvas, txN * TILE_WORLD, tyN * TILE_WORLD, TILE_WORLD, TILE_WORLD);
    }
    c.restore();
  }

  // Draw vectors
  for (const layer of notebook.layers) {
    if (!layer.visible) continue;
    c.save();
    c.globalAlpha = layer.opacity ?? 1;
    for (const it of (layer.items || [])) {
      if (it.kind === "stroke") drawStroke(c, it);
      else if (it.kind === "shape") drawShape(c, it);
      else if (it.kind === "text") drawText(c, it);
      else if (it.kind === "image") drawImage(c, it);
    }
    c.restore();
  }

  c.restore();

  const blob = await new Promise(res => out.toBlob(res, "image/png"));
  downloadBlob(blob, `${(notebook.title || "note").replace(/[^a-z0-9\\-_ ]/gi,"")}-all.png`);
}

function dist2(a, b) {
  const dx = a.x - b.x, dy = a.y - b.y;
  return dx * dx + dy * dy;
}

// ------------------------- Tool Model -------------------------
const Tool = Object.freeze({
  pen: "pen",
  marker: "marker",
  eraserVector: "eraserVector",
  rasterPen: "rasterPen",
  eraserPixel: "eraserPixel",
  shape: "shape",
  hand: "hand",
  text: "text",
  image: "image",
  select: "select",
});

const TOOL_ALIASES = {
  eraser: Tool.eraserVector,
  pixelEraser: Tool.eraserPixel,
  rasterInk: Tool.rasterPen
};

function normalizeTool(t) {
  return TOOL_ALIASES[t] || t;
}


// ------------------------- DB -------------------------
const DB_NAME = "drawnote_pro_v3";
const DB_VER = 2;

let db;

// stores:
// notebooks: {id, title, updatedAt, view, layers, activeLayerId, raster:{opacity,visible}}
// tiles: { id: `${noteId}:${tx}:${ty}`, noteId, tx, ty, pngBlob }

async function initDB() {
  db = await openDB(DB_NAME, DB_VER, {
    upgrade(db, tx) {
    if (!db.objectStoreNames.contains("notebooks")) {
      const nb = db.createObjectStore("notebooks", { keyPath: "id" });
      nb.createIndex("updatedAt", "updatedAt");
    }
    if (!db.objectStoreNames.contains("tiles")) {
      const tiles = db.createObjectStore("tiles", { keyPath: "id" });
      tiles.createIndex("noteId", "noteId");
    }
    if (!db.objectStoreNames.contains("meta")) {
      db.createObjectStore("meta", { keyPath: "key" });
    }
  }
  });
}

async function dbPut(storeName, value) {
  const [store, t] = tx(db, storeName, "readwrite");
  await idbPut(store, value);
  await new Promise((res, rej) => { t.oncomplete = res; t.onerror = () => rej(t.error); });
}

async function dbGet(storeName, key) {
  const [store, t] = tx(db, storeName, "readonly");
  const v = await idbGet(store, key);
  await new Promise((res, rej) => { t.oncomplete = res; t.onerror = () => rej(t.error); });
  return v;
}

async function dbAllByIndex(storeName, indexName, key) {
  const [store, t] = tx(db, storeName, "readonly");
  const idx = store.index(indexName);
  const out = await new Promise((resolve) => {
    const arr = [];
    const req = idx.openCursor(IDBKeyRange.only(key));
    req.onsuccess = () => {
      const cur = req.result;
      if (cur) { arr.push(cur.value); cur.continue(); }
      else resolve(arr);
    };
    req.onerror = () => resolve(arr);
  });
  await new Promise((res, rej) => { t.oncomplete = res; t.onerror = () => rej(t.error); });
  return out;
}

async function renameCurrentNotebook() {
  if (!notebook) return;

  const title = prompt("Rename file:", notebook.title || "My Infinite Notebook");
  if (title === null) return;

  notebook.title = title.trim() || notebook.title;
  scheduleSaveNotebook();       // uses your existing autosave logic
  showToast("Renamed");
}

async function dbDel(storeName, key) {
  const [store, t] = tx(db, storeName, "readwrite");
  await idbDel(store, key);
  await new Promise((res, rej) => { t.oncomplete = res; t.onerror = () => rej(t.error); });
}

async function metaGet(key) {
  const [store, t] = tx(db, "meta", "readonly");
  const v = await idbGet(store, key);
  await new Promise((res, rej) => { t.oncomplete = res; t.onerror = () => rej(t.error); });
  return v?.value ?? null;
}

async function deleteCurrentNotebook() {
  if (!notebook) return;

  const ok = confirm(`Delete "${notebook.title}"?\nThis will also delete all raster tiles of this file.`);
  if (!ok) return;

  // delete tiles for this notebook
  const rows = await dbAllByIndex("tiles", "noteId", notebook.id);
  for (const row of rows) {
    await dbDel("tiles", row.id);
  }

  // delete notebook record
  await dbDel("notebooks", notebook.id);

  // pick another notebook if exists, else create a fresh one
  const [store] = tx(db, "notebooks", "readonly");
  const all = await new Promise((resolve) => {
    const out = [];
    const req = store.openCursor();
    req.onsuccess = () => {
      const cur = req.result;
      if (cur) { out.push(cur.value); cur.continue(); }
      else resolve(out);
    };
    req.onerror = () => resolve(out);
  });

  if (all.length) {
    all.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    notebook = all[0];
    await metaSet("activeNotebookId", notebook.id);
    await loadTilesForNotebook();
    refreshLayersUI();
    requestRender();
    showToast("Deleted file (switched)");
  } else {
    await createNewNotebook();
  }
}

async function metaSet(key, value) {
  const [store, t] = tx(db, "meta", "readwrite");
  await idbPut(store, { key, value });
  await new Promise((res, rej) => { t.oncomplete = res; t.onerror = () => rej(t.error); });
}


// ------------------------- App State -------------------------
const state = {
  tool: Tool.pen,
  shapeKind: "line", // line | rect | ellipse
  snap: false,       // IMPORTANT: default OFF for continuous rotation
  snapStepDeg: 15,   // used only when snap=true

  color: "#111111",
  width: 6,
  opacity: 1.0,

  markerAlphaMult: 0.35,
  smooth: 0.55
};

const view = { scale: 1, min: 0.25, max: 5, offsetX: 0, offsetY: 0 };

let notebook = null; // loaded notebook
let saveTimer = null;

// DOM
let wrap, canvas, overlay, ctx, octx, docStatus;
let sizeEl, opacityEl, colorEl, sizeVal, opacityVal, paletteEl;
let shapeKindEl, btnSnap;
let layersListEl, layerOpacityEl, layerOpacityVal;
let filePicker;

// Shift / space buttons
let btnShiftUp, btnShiftDown, btnShiftLeft, btnShiftRight, btnWriteMode;
const NUDGE = 260; // world-space nudge per click

// Pointer interaction
let pointers = new Map();     // pointerId -> {x,y}
let pinch = null;             // pinch info for 2-touch zoom/pan
let dragStart = null;         // for hand tool

// Live drawing
let liveStroke = null;        // vector stroke preview
let shapeStart = null;
let previewShape = null;

// ------------------------- Selection (Select tool) -------------------------
let sel = {
  active: false,
  // current selected item reference:
  layerId: null,
  itemId: null,
  // current bbox in world coords:
  bbox: null,           // {x1,y1,x2,y2}
  // interaction mode:
  mode: null,           // "move" | "resize"
  handle: null,         // "nw"|"ne"|"sw"|"se"|"n"|"s"|"e"|"w"|"p1"|"p2"
  startWorld: null,     // {x,y}
  startItem: null       // snapshot copy
};

const HANDLE_R = 10;       // handle radius in world units
const HANDLE_HIT = 14;     // hit threshold

// Raster gesture tracking (for saving dirty tiles efficiently)
let rasterGesture = null;     // {touchedKeys:Set}

// ------------------------- Palette -------------------------
const palette = new Set(["#111111", "#ef4444", "#22c55e", "#3b82f6", "#f59e0b", "#a855f7", "#06b6d4"]);
function renderPalette() {
  if (!paletteEl) return;
  paletteEl.innerHTML = "";
  [...palette].slice(0, 12).forEach(c => {
    const d = document.createElement("div");
    d.className = "swatch";
    d.style.background = c;
    d.title = c;
    d.addEventListener("click", () => { state.color = c; colorEl.value = c; });
    paletteEl.appendChild(d);
  });
}
function addToPalette(c) {
  palette.add(c);
  renderPalette();
}

// ------------------------- Notebook Model -------------------------
function defaultNotebook() {
  const layer1 = { id: uuid(), name: "Layer 1", visible: true, locked: false, opacity: 1, items: [] };
  return {
    id: uuid(),
    title: "My Infinite Notebook",
    updatedAt: now(),
    view: { scale: 1, offsetX: 0, offsetY: 0 },
    raster: { visible: true, opacity: 1 },
    layers: [layer1],
    activeLayerId: layer1.id,
  };
}

function getLayer(id) {
  return notebook.layers.find(l => l.id === id);
}
function activeLayer() {
  return getLayer(notebook.activeLayerId);
}

// ------------------------- Save -------------------------
function setStatus(msg) {
  if (docStatus) docStatus.textContent = msg;
}

function scheduleSaveNotebook() {
  setStatus("Saving…");
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    if (!notebook) return;
    notebook.updatedAt = now();
    notebook.view = { scale: view.scale, offsetX: view.offsetX, offsetY: view.offsetY };
    try {
      await dbPut("notebooks", notebook);
      setStatus("Auto-saved");
    } catch {
      setStatus("Save failed");
    }
  }, 300);
}

// ------------------------- Infinite Canvas Transforms -------------------------
function resize() {
  const dpr = Math.max(1, window.devicePixelRatio || 1);
  const r = wrap.getBoundingClientRect();
  canvas.width = Math.round(r.width * dpr);
  canvas.height = Math.round(r.height * dpr);
  overlay.width = canvas.width;
  overlay.height = canvas.height;

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  octx.setTransform(dpr, 0, 0, dpr, 0, 0);
  requestRender();
}

function screenToWorld(sx, sy) {
  const r = wrap.getBoundingClientRect();
  return {
    x: (sx - r.left - view.offsetX) / view.scale,
    y: (sy - r.top - view.offsetY) / view.scale
  };
}

function applyView(ctx2) {
  ctx2.save();
  ctx2.translate(view.offsetX, view.offsetY);
  ctx2.scale(view.scale, view.scale);
}
function resetView(ctx2) { ctx2.restore(); }

// ------------------------- Background Grid (screen space) -------------------------
function drawBackgroundGrid(ctx2) {
  const r = wrap.getBoundingClientRect();
  ctx2.fillStyle = "#fff";
  ctx2.fillRect(0, 0, r.width, r.height);

  const spacing = 32 * view.scale;
  if (spacing < 12) return;

  ctx2.save();
  ctx2.strokeStyle = "rgba(107,114,128,0.12)";
  ctx2.lineWidth = 1;

  const ox = ((view.offsetX % spacing) + spacing) % spacing;
  const oy = ((view.offsetY % spacing) + spacing) % spacing;

  for (let x = ox; x < r.width; x += spacing) {
    ctx2.beginPath(); ctx2.moveTo(x, 0); ctx2.lineTo(x, r.height); ctx2.stroke();
  }
  for (let y = oy; y < r.height; y += spacing) {
    ctx2.beginPath(); ctx2.moveTo(0, y); ctx2.lineTo(r.width, y); ctx2.stroke();
  }
  ctx2.restore();
}

// ------------------------- Vector Drawing -------------------------
function inkAlpha(it) {
  const isMarker = it.tool === Tool.marker;
  return (it.opacity ?? 1) * (isMarker ? state.markerAlphaMult : 1);
}

function drawStroke(ctx2, stroke) {
  const pts = stroke.points;
  if (!pts || pts.length < 2) return;

  ctx2.save();
  ctx2.globalAlpha = inkAlpha(stroke);
  ctx2.strokeStyle = stroke.color;
  ctx2.lineWidth = stroke.width;
  ctx2.lineCap = "round";
  ctx2.lineJoin = "round";

  ctx2.beginPath();
  ctx2.moveTo(pts[0].x, pts[0].y);
  for (let i = 1; i < pts.length - 1; i++) {
    const midX = (pts[i].x + pts[i + 1].x) / 2;
    const midY = (pts[i].y + pts[i + 1].y) / 2;
    ctx2.quadraticCurveTo(pts[i].x, pts[i].y, midX, midY);
  }
  const last = pts[pts.length - 1];
  ctx2.lineTo(last.x, last.y);
  ctx2.stroke();
  ctx2.restore();
}

function drawShape(ctx2, it) {
  ctx2.save();
  ctx2.globalAlpha = it.opacity ?? 1;
  ctx2.strokeStyle = it.color;
  ctx2.lineWidth = it.width;
  ctx2.lineCap = "round";
  ctx2.lineJoin = "round";

  const x1 = it.x1, y1 = it.y1, x2 = it.x2, y2 = it.y2;
  const left = Math.min(x1, x2), top = Math.min(y1, y2);
  const w = Math.abs(x2 - x1), h = Math.abs(y2 - y1);

  ctx2.beginPath();
  if (it.shape === "line") {
    ctx2.moveTo(x1, y1);
    ctx2.lineTo(x2, y2);
  } else if (it.shape === "rect") {
    ctx2.rect(left, top, w, h);
  } else {
    ctx2.ellipse(left + w / 2, top + h / 2, w / 2, h / 2, 0, 0, Math.PI * 2);
  }
  ctx2.stroke();
  ctx2.restore();
}

// ---- Text & Image rendering ----
const imageCache = new Map();

function drawText(ctx2, it) {
  ctx2.save();
  ctx2.globalAlpha = it.opacity ?? 1;
  ctx2.fillStyle = it.color || "#111";
  ctx2.font = `${it.size || 22}px system-ui, -apple-system, Segoe UI, Arial`;
  ctx2.textBaseline = "top";
  ctx2.fillText(it.text || "", it.x, it.y);
  ctx2.restore();
}

function drawImage(ctx2, it) {
  let img = imageCache.get(it.id);
  if (!img) {
    img = new Image();
    img.src = it.dataUrl;
    imageCache.set(it.id, img);
  }
  if (img.complete) {
    ctx2.drawImage(img, it.x, it.y, it.w, it.h);
  }
}

// ------------------------- Select helpers -------------------------
function bboxOfItem(it) {
  if (it.kind === "image") {
    return { x1: it.x, y1: it.y, x2: it.x + it.w, y2: it.y + it.h };
  }
  if (it.kind === "text") {
    // rough box (fast). You can improve later with measureText if needed.
    const w = Math.max(60, (it.text?.length || 1) * (it.size || 22) * 0.55);
    const h = (it.size || 22) * 1.3;
    return { x1: it.x, y1: it.y, x2: it.x + w, y2: it.y + h };
  }
  if (it.kind === "shape") {
    const x1 = Math.min(it.x1, it.x2);
    const y1 = Math.min(it.y1, it.y2);
    const x2 = Math.max(it.x1, it.x2);
    const y2 = Math.max(it.y1, it.y2);
    return { x1, y1, x2, y2 };
  }
  if (it.kind === "stroke") {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const p of (it.points || [])) {
      minX = Math.min(minX, p.x); minY = Math.min(minY, p.y);
      maxX = Math.max(maxX, p.x); maxY = Math.max(maxY, p.y);
    }
    if (!isFinite(minX)) return null;
    return { x1: minX, y1: minY, x2: maxX, y2: maxY };
  }
  return null;
}

function pointInBBox(p, b) {
  return p.x >= b.x1 && p.x <= b.x2 && p.y >= b.y1 && p.y <= b.y2;
}

function distTo(p, q) {
  const dx = p.x - q.x, dy = p.y - q.y;
  return Math.hypot(dx, dy);
}

function getHandlesForItem(it, b) {
  // Handles differ per item type
  if (it.kind === "shape" && it.shape === "line") {
    return [
      { id: "p1", x: it.x1, y: it.y1 },
      { id: "p2", x: it.x2, y: it.y2 }
    ];
  }
  // rect/ellipse/image: corner handles
  return [
    { id: "nw", x: b.x1, y: b.y1 },
    { id: "ne", x: b.x2, y: b.y1 },
    { id: "sw", x: b.x1, y: b.y2 },
    { id: "se", x: b.x2, y: b.y2 }
  ];
}

function hitHandle(world, it, b) {
  const handles = getHandlesForItem(it, b);
  for (const h of handles) {
    if (distTo(world, h) <= HANDLE_HIT) return h.id;
  }
  return null;
}

function cloneItem(it) {
  return JSON.parse(JSON.stringify(it));
}

function applyMove(it, dx, dy) {
  if (it.kind === "image" || it.kind === "text") {
    it.x += dx; it.y += dy;
    return;
  }
  if (it.kind === "shape") {
    it.x1 += dx; it.y1 += dy;
    it.x2 += dx; it.y2 += dy;
    return;
  }
  if (it.kind === "stroke") {
    for (const p of it.points) { p.x += dx; p.y += dy; }
    return;
  }
}

function applyResize(it, handle, start, cur) {
  // For image + rect/ellipse shapes: resize bbox corners
  if (it.kind === "image") {
    let x = it.x, y = it.y, w = it.w, h = it.h;
    const x2 = x + w, y2 = y + h;

    if (handle === "nw") { x = cur.x; y = cur.y; w = x2 - x; h = y2 - y; }
    if (handle === "ne") { y = cur.y; w = cur.x - x; h = y2 - y; }
    if (handle === "sw") { x = cur.x; w = x2 - x; h = cur.y - y; }
    if (handle === "se") { w = cur.x - x; h = cur.y - y; }

    // keep minimum size
    w = Math.max(30, w); h = Math.max(30, h);

    it.x = x; it.y = y; it.w = w; it.h = h;
    return;
  }

  if (it.kind === "shape") {
    if (it.shape === "line") {
      if (handle === "p1") { it.x1 = cur.x; it.y1 = cur.y; }
      if (handle === "p2") { it.x2 = cur.x; it.y2 = cur.y; }
      return;
    }

    // rect/ellipse: adjust endpoints based on handle
    const sx1 = start.x1, sy1 = start.y1, sx2 = start.x2, sy2 = start.y2;
    // start bbox corners
    const minX = Math.min(sx1, sx2), minY = Math.min(sy1, sy2);
    const maxX = Math.max(sx1, sx2), maxY = Math.max(sy1, sy2);

    let a = { x: minX, y: minY };
    let b = { x: maxX, y: maxY };

    if (handle === "nw") a = { x: cur.x, y: cur.y };
    if (handle === "ne") { a = { x: minX, y: cur.y }; b = { x: cur.x, y: maxY }; }
    if (handle === "sw") { a = { x: cur.x, y: minY }; b = { x: maxX, y: cur.y }; }
    if (handle === "se") b = { x: cur.x, y: cur.y };

    // enforce min size
    const w = Math.max(20, Math.abs(b.x - a.x));
    const h = Math.max(20, Math.abs(b.y - a.y));
    const x1 = a.x, y1 = a.y;
    const x2 = a.x + Math.sign(b.x - a.x || 1) * w;
    const y2 = a.y + Math.sign(b.y - a.y || 1) * h;

    it.x1 = x1; it.y1 = y1; it.x2 = x2; it.y2 = y2;
  }
}

// helpers for Image tool
function fileToDataURL(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });
}

function loadImage(src) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(img);
    img.src = src;
  });
}

function smoothPoint(prev, cur, k) {
  if (!prev) return cur;
  return {
    x: prev.x + (cur.x - prev.x) * (1 - k),
    y: prev.y + (cur.y - prev.y) * (1 - k)
  };
}

// ------------------------- Shape Snapping -------------------------
function snapLine(start, end) {
  if (!state.snap) return end;
  const dx = end.x - start.x, dy = end.y - start.y;
  const ang = Math.atan2(dy, dx);
  const step = (state.snapStepDeg * Math.PI) / 180;
  const snapped = Math.round(ang / step) * step;
  const len = Math.hypot(dx, dy);
  return { x: start.x + Math.cos(snapped) * len, y: start.y + Math.sin(snapped) * len };
}
function snapSquare(start, end) {
  if (!state.snap) return end;
  const dx = end.x - start.x, dy = end.y - start.y;
  const s = Math.max(Math.abs(dx), Math.abs(dy));
  return { x: start.x + Math.sign(dx || 1) * s, y: start.y + Math.sign(dy || 1) * s };
}
function makeShapePreview(start, end) {
  let e = end;
  if (state.shapeKind === "line") e = snapLine(start, end);
  else e = snapSquare(start, end);

  return {
    id: "preview",
    kind: "shape",
    shape: state.shapeKind,
    x1: start.x, y1: start.y,
    x2: e.x, y2: e.y,
    color: state.color,
    width: state.width,
    opacity: state.opacity
  };
}

// ------------------------- Vector Eraser (segment splitting) -------------------------
function eraseVectorAt(world, radius) {
  const r2 = radius * radius;
  let changed = false;

  for (const layer of notebook.layers) {
    if (!layer.visible || layer.locked) continue;

    const out = [];
    for (const it of (layer.items || [])) {
      if (it.kind !== "stroke") { out.push(it); continue; }

      const pts = it.points || [];
      if (pts.length < 2) { out.push(it); continue; }

      let hit = false;
      let seg = [];
      const segments = [];

      for (const p of pts) {
        const inside = dist2(p, world) <= r2;
        if (inside) {
          hit = true;
          if (seg.length >= 2) segments.push(seg);
          seg = [];
        } else seg.push(p);
      }
      if (seg.length >= 2) segments.push(seg);

      if (!hit) out.push(it);
      else {
        changed = true;
        for (const s of segments) {
          out.push({ ...it, id: uuid(), points: s.map(pp => ({ x: pp.x, y: pp.y })) });
        }
      }
    }
    layer.items = out;
  }

  if (changed) {
    scheduleSaveNotebook();
    requestRender();
  }
}

// ------------------------- Raster Layer (tile-based) -------------------------
const TILE_SIZE = 512;     // tile pixel resolution
const TILE_WORLD = 512;    // tile world units (1:1 mapping for stability)

const tiles = new Map();   // key -> {canvas, ctx, dirty, lastUsed}
function tileKey(tx, ty) { return `${tx},${ty}`; }
function tileId(noteId, tx, ty) { return `${noteId}:${tx}:${ty}`; }

function worldToTile(x, y) {
  return { tx: Math.floor(x / TILE_WORLD), ty: Math.floor(y / TILE_WORLD) };
}
function worldToTilePixel(x, y, tx, ty) {
  return { px: x - tx * TILE_WORLD, py: y - ty * TILE_WORLD };
}
function getTile(tx, ty) {
  const key = tileKey(tx, ty);
  let t = tiles.get(key);
  if (!t) {
    const c = document.createElement("canvas");
    c.width = TILE_SIZE;
    c.height = TILE_SIZE;
    const cctx = c.getContext("2d");
    cctx.clearRect(0, 0, TILE_SIZE, TILE_SIZE);
    t = { canvas: c, ctx: cctx, dirty: false, lastUsed: now() };
    tiles.set(key, t);
  } else {
    t.lastUsed = now();
  }
  return t;
}

function rasterDab(world, radius, color, alpha, erase) {
  const { tx, ty } = worldToTile(world.x, world.y);
  const t = getTile(tx, ty);
  const { px, py } = worldToTilePixel(world.x, world.y, tx, ty);

  const c = t.ctx;
  c.save();
  c.globalCompositeOperation = erase ? "destination-out" : "source-over";
  c.globalAlpha = erase ? 1 : alpha;
  c.fillStyle = color;
  c.beginPath();
  c.ellipse(px, py, radius, radius, 0, 0, Math.PI * 2);
  c.fill();
  c.restore();

  t.dirty = true;
  if (rasterGesture) rasterGesture.touchedKeys.add(tileKey(tx, ty));
}

// Draw only visible tiles
function drawRaster(ctx2) {
  if (!notebook?.raster?.visible) return;

  const r = wrap.getBoundingClientRect();
  const leftWorld = (-view.offsetX) / view.scale;
  const topWorld = (-view.offsetY) / view.scale;
  const rightWorld = (r.width - view.offsetX) / view.scale;
  const bottomWorld = (r.height - view.offsetY) / view.scale;

  const t0 = worldToTile(leftWorld, topWorld);
  const t1 = worldToTile(rightWorld, bottomWorld);

  ctx2.save();
  ctx2.globalAlpha = notebook.raster.opacity ?? 1;

  for (let ty = t0.ty; ty <= t1.ty; ty++) {
    for (let tx = t0.tx; tx <= t1.tx; tx++) {
      const key = tileKey(tx, ty);
      const t = tiles.get(key);
      if (!t) continue;
      const wx = tx * TILE_WORLD;
      const wy = ty * TILE_WORLD;
      ctx2.drawImage(t.canvas, wx, wy, TILE_WORLD, TILE_WORLD);
    }
  }
  ctx2.restore();
}

async function loadTilesForNotebook() {
  tiles.clear();
  const rows = await dbAllByIndex("tiles", "noteId", notebook.id);
  for (const row of rows) {
    const { tx, ty, pngBlob } = row;
    const t = getTile(tx, ty);
    if (pngBlob) {
      const bmp = await createImageBitmap(pngBlob);
      t.ctx.clearRect(0, 0, TILE_SIZE, TILE_SIZE);
      t.ctx.drawImage(bmp, 0, 0);
    }
    t.dirty = false;
  }
}

async function saveDirtyTiles(keys) {
  // Save only touched tiles at end of raster gesture (fast)
  const tasks = [];
  for (const key of keys) {
    const t = tiles.get(key);
    if (!t || !t.dirty) continue;

    const [txS, tyS] = key.split(",");
    const txN = Number(txS), tyN = Number(tyS);
    const id = tileId(notebook.id, txN, tyN);

    const blob = await new Promise((resolve) => t.canvas.toBlob(resolve, "image/png"));
    tasks.push(dbPut("tiles", { id, noteId: notebook.id, tx: txN, ty: tyN, pngBlob: blob }));
    t.dirty = false;
  }
  await Promise.all(tasks);
}

// ------------------------- Rendering (with RAF throttle) -------------------------
let rafPending = false;
function requestRender() {
  if (rafPending) return;
  rafPending = true;
  requestAnimationFrame(() => {
    rafPending = false;
    render();
  });
}

function clearOverlay() {
  const r = wrap.getBoundingClientRect();
  octx.clearRect(0, 0, r.width, r.height);
}

function drawOverlay() {
  clearOverlay();

  const hasPreview = !!liveStroke || !!previewShape;
  const hasSel = sel.active && sel.bbox;

  if (!hasPreview && !hasSel) return;

  applyView(octx);

  // previews
  if (liveStroke) drawStroke(octx, liveStroke);
  if (previewShape) drawShape(octx, previewShape);

  // selection box + handles
  if (hasSel) {
    const b = sel.bbox;

    octx.save();
    octx.strokeStyle = "rgba(96,165,250,.95)";
    octx.lineWidth = 2;
    octx.setLineDash([6, 4]);
    octx.strokeRect(b.x1, b.y1, b.x2 - b.x1, b.y2 - b.y1);
    octx.setLineDash([]);

    // handles
    const layer = getLayer(sel.layerId);
    const it = layer?.items?.find(x => x.id === sel.itemId);
    if (it) {
      const handles = getHandlesForItem(it, b);
      octx.fillStyle = "rgba(96,165,250,.95)";
      for (const h of handles) {
        octx.beginPath();
        octx.ellipse(h.x, h.y, HANDLE_R, HANDLE_R, 0, 0, Math.PI * 2);
        octx.fill();
      }
    }
    octx.restore();
  }

  resetView(octx);
}

function render() {
  if (!notebook) return;
  const r = wrap.getBoundingClientRect();
  ctx.clearRect(0, 0, r.width, r.height);

  // screen-space background
  drawBackgroundGrid(ctx);

  // world-space content
  applyView(ctx);

  // raster first
  drawRaster(ctx);

  // vector layers above
  for (const layer of notebook.layers) {
    if (!layer.visible) continue;

    ctx.save();
    ctx.globalAlpha = layer.opacity ?? 1;
    for (const it of (layer.items || [])) {
        if (it.kind === "stroke") drawStroke(ctx, it);
        else if (it.kind === "shape") drawShape(ctx, it);
        else if (it.kind === "text") drawText(ctx, it);
        else if (it.kind === "image") drawImage(ctx, it);
}
    ctx.restore();
  }

  resetView(ctx);

  // overlay previews
  drawOverlay();
}

// ------------------------- Layers UI -------------------------
function refreshLayersUI() {
  if (!layersListEl || !notebook) return;
  layersListEl.innerHTML = "";

  // Raster "layer" first
  const rEl = document.createElement("div");
  rEl.className = "layerItem";
  rEl.innerHTML = `
    <div class="layerTop">
      <div class="layerName">Raster Layer</div>
    </div>
    <div class="layerBtns">
      <button class="pill rVis ${notebook.raster.visible ? "on" : ""}">👁</button>
      <button class="pill rOp">Opacity: ${Math.round((notebook.raster.opacity ?? 1) * 100)}%</button>
    </div>
  `;
  rEl.querySelector(".rVis").addEventListener("click", () => {
    notebook.raster.visible = !notebook.raster.visible;
    scheduleSaveNotebook();
    requestRender();
    refreshLayersUI();
  });
  rEl.querySelector(".rOp").addEventListener("click", () => {
    const cur = Math.round((notebook.raster.opacity ?? 1) * 100);
    const v = prompt("Raster opacity (10-100):", String(cur));
    const n = clamp(Number(v || cur), 10, 100) / 100;
    notebook.raster.opacity = n;
    scheduleSaveNotebook();
    requestRender();
    refreshLayersUI();
  });
  layersListEl.appendChild(rEl);

  // Vector layers
  for (const layer of notebook.layers) {
    const el = document.createElement("div");
    el.className = "layerItem" + (layer.id === notebook.activeLayerId ? " active" : "");
    el.innerHTML = `
      <div class="layerTop">
        <div class="layerName">${escapeHtml(layer.name)}</div>
        <div class="layerBtns">
          <button class="pill up">↑</button>
          <button class="pill down">↓</button>
        </div>
      </div>
      <div class="layerBtns">
        <button class="pill vis ${layer.visible ? "on" : ""}">👁</button>
        <button class="pill lock ${layer.locked ? "on" : ""}">🔒</button>
        <button class="pill act">Active</button>
        <button class="pill op">Opacity: ${Math.round((layer.opacity ?? 1) * 100)}%</button>
      </div>
    `;
    el.querySelector(".vis").addEventListener("click", () => {
      layer.visible = !layer.visible;
      scheduleSaveNotebook(); requestRender(); refreshLayersUI();
    });
    el.querySelector(".lock").addEventListener("click", () => {
      layer.locked = !layer.locked;
      scheduleSaveNotebook(); refreshLayersUI();
    });
    el.querySelector(".act").addEventListener("click", () => {
      notebook.activeLayerId = layer.id;
      scheduleSaveNotebook(); refreshLayersUI();
    });
    el.querySelector(".op").addEventListener("click", () => {
      const cur = Math.round((layer.opacity ?? 1) * 100);
      const v = prompt("Layer opacity (10-100):", String(cur));
      layer.opacity = clamp(Number(v || cur), 10, 100) / 100;
      scheduleSaveNotebook(); requestRender(); refreshLayersUI();
    });
    el.querySelector(".up").addEventListener("click", () => moveLayer(layer.id, -1));
    el.querySelector(".down").addEventListener("click", () => moveLayer(layer.id, +1));

    layersListEl.appendChild(el);
  }
}

function moveLayer(layerId, dir) {
  const idx = notebook.layers.findIndex(l => l.id === layerId);
  const ni = idx + dir;
  if (idx < 0 || ni < 0 || ni >= notebook.layers.length) return;
  const tmp = notebook.layers[idx];
  notebook.layers[idx] = notebook.layers[ni];
  notebook.layers[ni] = tmp;
  scheduleSaveNotebook();
  requestRender();
  refreshLayersUI();
}

// ------------------------- Make Space (Nudge View) -------------------------
function nudgeView(dx, dy) {
  // This creates “new space” in view without moving content (fast & reliable)
  view.offsetX += dx * view.scale;
  view.offsetY += dy * view.scale;
  scheduleSaveNotebook();
  requestRender();
  setTool(Tool.pen);
}

// ------------------------- Tool wiring -------------------------
function setTool(tool) {
  state.tool = tool;
  $$(".tool").forEach(b => b.classList.toggle("active", b.dataset.tool === tool));
  showToast(`Tool: ${tool}`);
}

// ------------------------- Pointer Events -------------------------
function bindPointerEvents() {

    // ---- SELECT tool end ----
    if (state.tool === Tool.select && sel.active) {
        scheduleSaveNotebook();
        requestRender();
        return;
    }

  wrap.addEventListener("pointerdown", (e) => {
    wrap.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    // Start raster gesture tracking when raster tool active
    if (state.tool === Tool.rasterPen || state.tool === Tool.eraserPixel) {
      rasterGesture = { touchedKeys: new Set() };
    }

    const world = screenToWorld(e.clientX, e.clientY);

    // ---- SELECT tool (move/resize) ----
    if (state.tool === Tool.select) {
    // clear previous selection if any
    sel.active = false;
    sel.layerId = null;
    sel.itemId = null;
    sel.bbox = null;
    sel.mode = null;
    sel.handle = null;
    sel.startWorld = null;
    sel.startItem = null;

    // hit test top-most item by searching layers from top to bottom
    // (last layer in array is visually on top due to draw order)
    for (let li = notebook.layers.length - 1; li >= 0; li--) {
        const layer = notebook.layers[li];
        if (!layer.visible) continue;

        // hit-test last item first (top-most)
        for (let ii = (layer.items || []).length - 1; ii >= 0; ii--) {
        const it = layer.items[ii];

        // only allow selecting these item types
        if (!(it.kind === "image" || it.kind === "shape" || it.kind === "text")) continue;

        const b = bboxOfItem(it);
        if (!b) continue;

        // handle hit first (resize)
        const handle = hitHandle(world, it, b);
        if (handle) {
            sel.active = true;
            sel.layerId = layer.id;
            sel.itemId = it.id;
            sel.bbox = b;
            sel.mode = "resize";
            sel.handle = handle;
            sel.startWorld = { x: world.x, y: world.y };
            sel.startItem = cloneItem(it);
            requestRender();
            return;
        }

        // inside bbox => move
        if (pointInBBox(world, b)) {
            sel.active = true;
            sel.layerId = layer.id;
            sel.itemId = it.id;
            sel.bbox = b;
            sel.mode = "move";
            sel.startWorld = { x: world.x, y: world.y };
            sel.startItem = cloneItem(it);
            requestRender();
            return;
        }
        }
    }

    // nothing hit => no selection
    requestRender();
    return;
    }

    // ---- TEXT tool ----
    if (state.tool === Tool.text) {
    const L = activeLayer();
    if (!L || L.locked) { showToast("Layer locked"); return; }

    const t = prompt("Enter text:");
    if (!t) return;

    L.items.push({
        id: uuid(),
        kind: "text",
        x: world.x,
        y: world.y,
        text: t,
        color: state.color,
        size: Math.max(14, Math.round(state.width * 3.2)),
        opacity: state.opacity
    });

    scheduleSaveNotebook();
    requestRender();
    setTool(Tool.pen);
    return;
    }

    // ---- IMAGE tool ----
    if (state.tool === Tool.image) {
    const L = activeLayer();
    if (!L || L.locked) { showToast("Layer locked"); return; }

    if (!filePicker) { showToast("filePicker missing"); return; }
    filePicker._place = world;
    filePicker.value = "";
    filePicker.click();
    return;
    }

    // Two-finger pinch always wins (touch)
    if (pointers.size === 2) {
      const pts = [...pointers.values()];
      pinch = {
        dist: Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y),
        mid: { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2 },
        startScale: view.scale,
        startOffsetX: view.offsetX,
        startOffsetY: view.offsetY
      };
      liveStroke = null;
      previewShape = null;
      shapeStart = null;
      return;
    }

    // Hand tool (one-finger pan)
    if (state.tool === Tool.hand) {
      dragStart = { x: e.clientX, y: e.clientY };
      return;
    }

    // Pixel eraser (raster)
    if (state.tool === Tool.eraserPixel) {
      const radius = Math.max(8, state.width * 1.5);
      rasterDab(world, radius, "#000", 1, true);
      requestRender();
      return;
    }

    // Raster ink
    if (state.tool === Tool.rasterPen) {
      const radius = Math.max(2, state.width * 0.9);
      rasterDab(world, radius, state.color, state.opacity, false);
      requestRender();
      return;
    }

    // Vector eraser
    if (state.tool === Tool.eraserVector) {
      const radius = Math.max(18, state.width * 2.2);
      eraseVectorAt(world, radius);
      return;
    }

    // Shapes
    if (state.tool === Tool.shape) {
      shapeStart = world;
      previewShape = makeShapePreview(shapeStart, world);
      requestRender();
      return;
    }

    // Vector pen/marker
    if (state.tool === Tool.pen || state.tool === Tool.marker) {
      const L = activeLayer();
      if (!L || L.locked) { showToast("Layer locked"); return; }

      liveStroke = {
        id: uuid(),
        kind: "stroke",
        tool: state.tool,
        color: state.color,
        width: state.width,
        opacity: state.opacity,
        points: [{ x: world.x, y: world.y }]
      };
      requestRender();
    }
  });

  wrap.addEventListener("pointermove", (e) => {
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    const world = screenToWorld(e.clientX, e.clientY);

    // ---- SELECT tool drag ----
    if (state.tool === Tool.select && sel.active && sel.layerId && sel.itemId) {
    const layer = getLayer(sel.layerId);
    const it = layer?.items?.find(x => x.id === sel.itemId);
    if (!layer || !it) return;

    // don't edit locked layers
    if (layer.locked) return;

    if (sel.mode === "move" && sel.startWorld) {
        const dx = world.x - sel.startWorld.x;
        const dy = world.y - sel.startWorld.y;

        // restore from snapshot then apply move (prevents drift)
        const base = cloneItem(sel.startItem);
        layer.items[layer.items.findIndex(x => x.id === it.id)] = base;

        applyMove(base, dx, dy);

        sel.bbox = bboxOfItem(base);
        requestRender();
        return;
    }

    if (sel.mode === "resize" && sel.startItem) {
        const base = cloneItem(sel.startItem);
        layer.items[layer.items.findIndex(x => x.id === it.id)] = base;

        applyResize(base, sel.handle, sel.startItem, world);
        sel.bbox = bboxOfItem(base);
        requestRender();
        return;
    }
    }

    // Pinch zoom/pan
    if (pointers.size === 2 && pinch) {
      const pts = [...pointers.values()];
      const mid = { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2 };
      const d = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      const factor = d / pinch.dist;

      view.scale = clamp(pinch.startScale * factor, view.min, view.max);
      view.offsetX = pinch.startOffsetX + (mid.x - pinch.mid.x);
      view.offsetY = pinch.startOffsetY + (mid.y - pinch.mid.y);

      scheduleSaveNotebook();
      requestRender();
      return;
    }

    // Hand tool pan
    if (state.tool === Tool.hand && dragStart) {
      const dx = e.clientX - dragStart.x;
      const dy = e.clientY - dragStart.y;
      view.offsetX += dx;
      view.offsetY += dy;
      dragStart = { x: e.clientX, y: e.clientY };
      scheduleSaveNotebook();
      requestRender();
      return;
    }

    // Pixel eraser / raster ink continuous
    if (state.tool === Tool.eraserPixel) {
      const radius = Math.max(8, state.width * 1.5);
      rasterDab(world, radius, "#000", 1, true);
      requestRender();
      return;
    }
    if (state.tool === Tool.rasterPen) {
      const radius = Math.max(2, state.width * 0.9);
      rasterDab(world, radius, state.color, state.opacity, false);
      requestRender();
      return;
    }

    // Vector eraser continuous
    if (state.tool === Tool.eraserVector) {
      const radius = Math.max(18, state.width * 2.2);
      eraseVectorAt(world, radius);
      return;
    }

    // Shape preview
    if (state.tool === Tool.shape && shapeStart) {
      previewShape = makeShapePreview(shapeStart, world);
      requestRender();
      return;
    }

    // Realtime vector ink
    if (liveStroke) {
      const pts = liveStroke.points;
      const last = pts[pts.length - 1];
      const sm = smoothPoint(last, { x: world.x, y: world.y }, state.smooth);
      const dx = sm.x - last.x, dy = sm.y - last.y;
      if ((dx * dx + dy * dy) < 0.6) return;
      pts.push(sm);
      requestRender();
    }
  });

  wrap.addEventListener("pointerup", async (e) => {
    pointers.delete(e.pointerId);
    if (pointers.size < 2) pinch = null;

    // End hand pan
    if (state.tool === Tool.hand) dragStart = null;

    // Commit shape
    if (state.tool === Tool.shape && previewShape && shapeStart) {
      const L = activeLayer();
      if (L && !L.locked) {
        L.items.push({ ...previewShape, id: uuid() });
        scheduleSaveNotebook();
      }
      previewShape = null;
      shapeStart = null;
      requestRender();
      return;
    }

    // Commit vector stroke
    if (liveStroke) {
      const L = activeLayer();
      if (L && !L.locked) {
        L.items.push(liveStroke);
        scheduleSaveNotebook();
      }
      liveStroke = null;
      requestRender();
    }

    // Save raster tiles touched in this gesture
    if (rasterGesture) {
      const keys = rasterGesture.touchedKeys;
      rasterGesture = null;
      try {
        await saveDirtyTiles(keys);
        scheduleSaveNotebook();
      } catch {
        // ignore tile save error; app still works
      }
    }
  });

  wrap.addEventListener("pointercancel", async () => {
    pointers.clear();
    pinch = null;
    dragStart = null;
    liveStroke = null;
    previewShape = null;
    shapeStart = null;
    requestRender();

    if (rasterGesture) {
      const keys = rasterGesture.touchedKeys;
      rasterGesture = null;
      try { await saveDirtyTiles(keys); } catch {}
    }
  });
}


async function createNewNotebook() {
  const title = prompt("New file name:", "My Infinite Notebook");
  if (title === null) return;

  notebook = defaultNotebook();
  notebook.title = title.trim() || "My Infinite Notebook";

  await dbPut("notebooks", notebook);
  await metaSet("activeNotebookId", notebook.id);

  await loadTilesForNotebook();
  refreshLayersUI();
  requestRender();

  setStatus("Auto-saved");
  showToast("Created new file");
}

// ------------------------- Load / Create Notebook -------------------------
async function loadOrCreateNotebook() {
  const activeId = await metaGet("activeNotebookId");
  if (activeId) {
    const found = await dbGet("notebooks", activeId);
    if (found) {
      notebook = found;
    }
  }
  const [store] = tx(db, "notebooks", "readonly");
  const all = await new Promise((resolve) => {
    const out = [];
    const req = store.openCursor();
    req.onsuccess = () => {
      const cur = req.result;
      if (cur) { out.push(cur.value); cur.continue(); }
      else resolve(out);
    };
    req.onerror = () => resolve(out);
  });

  async function createNewNotebook() {
    const title = prompt("New file name:", "My Infinite Notebook");
    if (title === null) return;
    notebook = defaultNotebook();
    notebook.title = title.trim() || "My Infinite Notebook";
    await dbPut("notebooks", notebook);
    await metaSet("activeNotebookId", notebook.id);
    await loadTilesForNotebook();
    refreshLayersUI();
    requestRender();
    setStatus("Auto-saved");
    showToast("Created new file");
  }

  async function renameCurrentNotebook() {
    if (!notebook) return;
    const title = prompt("Rename file:", notebook.title || "My Infinite Notebook");
    if (title === null) return;
    notebook.title = title.trim() || notebook.title;
    scheduleSaveNotebook(); // uses your existing saver
    showToast("Renamed");
  }

  async function deleteCurrentNotebook() {
    if (!notebook) return;
    const ok = confirm(`Delete "${notebook.title}" ? This will remove all its raster tiles too.`);
    if (!ok) return;

    // delete all tiles for this notebook
    const rows = await dbAllByIndex("tiles", "noteId", notebook.id);
    for (const row of rows) {
      await dbDel("tiles", row.id);
    }

    // delete notebook itself
    await dbDel("notebooks", notebook.id);

    // load another notebook or create fresh
    const [store] = tx(db, "notebooks", "readonly");
    const all = await new Promise((resolve) => {
      const out = [];
      const req = store.openCursor();
      req.onsuccess = () => {
        const cur = req.result;
        if (cur) { out.push(cur.value); cur.continue(); }
        else resolve(out);
      };
      req.onerror = () => resolve(out);
    });

    if (all.length) {
      all.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      notebook = all[0];
      await metaSet("activeNotebookId", notebook.id);
      await loadTilesForNotebook();
      refreshLayersUI();
      requestRender();
      showToast("Switched to another file");
    } else {
      await createNewNotebook();
  }
}

  if (all.length) {
    all.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    notebook = all[0];
  } else {
    notebook = defaultNotebook();
    await dbPut("notebooks", notebook);
  }

  view.scale = notebook.view?.scale ?? 1;
  view.offsetX = notebook.view?.offsetX ?? 0;
  view.offsetY = notebook.view?.offsetY ?? 0;

  notebook.raster = notebook.raster || { visible: true, opacity: 1 };
  notebook.layers = notebook.layers || [];
  if (!notebook.layers.length) {
    const layer1 = { id: uuid(), name: "Layer 1", visible: true, locked: false, opacity: 1, items: [] };
    notebook.layers = [layer1];
    notebook.activeLayerId = layer1.id;
  }

  await loadTilesForNotebook();
  await metaSet("activeNotebookId", notebook.id);
  refreshLayersUI();
}

// ------------------------- Main -------------------------
(async function main() {
  // DOM
  wrap = $("#wrap");
  canvas = $("#canvas");
  overlay = $("#overlay");
  ctx = canvas.getContext("2d", { alpha: false });
  octx = overlay.getContext("2d", { alpha: true });
  docStatus = $("#docStatus");

  sizeEl = $("#size");
  opacityEl = $("#opacity");
  colorEl = $("#color");
  sizeVal = $("#sizeVal");
  opacityVal = $("#opacityVal");
  paletteEl = $("#palette");
  shapeKindEl = $("#shapeKind");
  btnSnap = $("#btnSnap");

  layersListEl = $("#layersList");
  layerOpacityEl = $("#layerOpacity");       // optional if exists
  layerOpacityVal = $("#layerOpacityVal");   // optional if exists

  btnShiftUp = $("#btnShiftUp");
  btnShiftDown = $("#btnShiftDown");
  btnShiftLeft = $("#btnShiftLeft");
  btnShiftRight = $("#btnShiftRight");
  btnWriteMode = $("#btnWriteMode");

  filePicker = $("#filePicker");
  
  const docFilePicker = $("#docFilePicker");
  const btnImportDoc = $("#btnImportDoc");

  const btnNewDoc = $("#btnNewDoc");
  const btnRenameDoc = $("#btnRenameDoc");
  const btnDeleteDoc = $("#btnDeleteDoc");
  const btnExportView = $("#btnExportView");
  const btnExportAll = $("#btnExportAll");


  if (!filePicker) {
    console.error("Missing #filePicker input in index.html");
  }
  // Guard
  if (!wrap || !canvas || !overlay) {
    console.error("Missing #wrap/#canvas/#overlay in HTML");
    return;
  }

  // Tool buttons
  $$(".tool").forEach(btn => {
    btn.addEventListener("click", () => {
      const raw = btn.dataset.tool;
      const t = normalizeTool(raw);

      if (!Object.values(Tool).includes(t)) {
        showToast(`Unknown tool: ${raw}`);
        return;
      }
      setTool(t);
    });
  });

  // Controls

  filePicker?.addEventListener("change", async () => {
    const f = filePicker.files?.[0];
    if (!f) return;

    // Allow only PNG/JPEG
    const okMime = (f.type === "image/png" || f.type === "image/jpeg");
    const name = (f.name || "").toLowerCase();
    const okExt = (name.endsWith(".png") || name.endsWith(".jpg") || name.endsWith(".jpeg"));

    if (!(okMime || okExt)) {
      showToast("Only PNG or JPEG images are allowed.");
      filePicker.value = "";
      return;
    }

    const L = activeLayer();
    if (!L || L.locked) {
      showToast("Layer locked");
      return;
    }

    const dataUrl = await fileToDataURL(f);
    const img = await loadImage(dataUrl);

    const place = filePicker._place || { x: 0, y: 0 };
    const maxW = 480;
    const scale = Math.min(1, maxW / (img.width || 1));
    const w = (img.width || 300) * scale;
    const h = (img.height || 200) * scale;

    const it = { id: uuid(), kind: "image", x: place.x - w / 2, y: place.y - h / 2, w, h, dataUrl };
    L.items.push(it);

    imageCache.set(it.id, img);
    scheduleSaveNotebook();
    requestRender();
    setTool(Tool.pen);
  });
    opacityEl?.addEventListener("input", () => {
      state.opacity = (+opacityEl.value) / 100;
      if (opacityVal) opacityVal.textContent = `${opacityEl.value}%`;
  });
  colorEl?.addEventListener("input", () => {
    state.color = colorEl.value;
    addToPalette(state.color);
  });

  shapeKindEl?.addEventListener("change", () => {
    state.shapeKind = shapeKindEl.value;
  });

  btnSnap?.addEventListener("click", () => {
    state.snap = !state.snap;
    btnSnap.textContent = state.snap ? "ON" : "OFF";
    showToast(`Snap: ${state.snap ? "ON" : "OFF"}`);
  });

  btnImportDoc?.addEventListener("click", () => {
    docFilePicker.value = "";
    docFilePicker.click();
  });

  docFilePicker?.addEventListener("change", async () => {
  const f = docFilePicker.files?.[0];
  if (!f) return;

  try {
    const text = await f.text();
    const data = JSON.parse(text);

    if (!data || !data.notebook) {
      alert("Invalid file");
      return;
    }

    // Create new notebook from imported content
    const imported = data.notebook;
    const oldId = imported.id;
    imported.id = uuid();
    imported.updatedAt = now();
    imported.title = imported.title || f.name.replace(/\\.[^.]+$/, "");

    await dbPut("notebooks", imported);

    // import tiles if present
    if (Array.isArray(data.tiles)) {
      for (const t of data.tiles) {
        // t: {tx,ty,pngBase64}
        const id = `${imported.id}:${t.tx}:${t.ty}`;
        const blob = await (await fetch(t.pngBase64)).blob();
        await dbPut("tiles", { id, noteId: imported.id, tx: t.tx, ty: t.ty, pngBlob: blob });
      }
    }

    await metaSet("activeNotebookId", imported.id);
    notebook = imported;
    await loadTilesForNotebook();
    refreshLayersUI();
    requestRender();
    showToast("Imported file");
  } catch (e) {
    alert("Import failed");
  }
  });

  // Make space buttons = nudge view then back to pen
  btnShiftUp?.addEventListener("click", () => nudgeView(0, -NUDGE));
  btnShiftDown?.addEventListener("click", () => nudgeView(0, NUDGE));
  btnShiftLeft?.addEventListener("click", () => nudgeView(-NUDGE, 0));
  btnShiftRight?.addEventListener("click", () => nudgeView(NUDGE, 0));
  btnWriteMode?.addEventListener("click", () => setTool(Tool.pen));

  
  btnNewDoc?.addEventListener("click", createNewNotebook);
  btnRenameDoc?.addEventListener("click", renameCurrentNotebook);
  btnDeleteDoc?.addEventListener("click", deleteCurrentNotebook);

  btnExportView?.addEventListener("click", exportPNGView);
  btnExportAll?.addEventListener("click", exportPNGAll);


  // Init
  setStatus("Starting…");
  await initDB();
  renderPalette();
  await loadOrCreateNotebook();

  // Defaults from UI
  if (sizeEl) { state.width = +sizeEl.value; if (sizeVal) sizeVal.textContent = String(state.width); }
  if (opacityEl) { state.opacity = (+opacityEl.value) / 100; if (opacityVal) opacityVal.textContent = `${opacityEl.value}%`; }
  if (colorEl) state.color = colorEl.value;

  window.addEventListener("resize", resize);

  bindPointerEvents();
  resize();
  setTool(Tool.pen);
  setStatus("Auto-saved");
  showToast("Ready ✍️  (Snap is OFF for continuous lines)");
})();