(() => {
'use strict';
const pdfjsLib = window['pdfjs-dist/build/pdf'];
pdfjsLib.GlobalWorkerOptions.workerSrc = 'vendor/pdf.worker.min.js';

const NS = 'http://www.w3.org/2000/svg';
const FONT = 'Arial, "Liberation Sans", "DejaVu Sans", sans-serif';
const $ = (s) => document.querySelector(s);
const viewer = $('#viewer'), pagesEl = $('#pages'), thumbsEl = $('#thumbs'), mainEl = $('#main');
const pageInput = $('#pageInput');

const COLORS = ['#111111', '#d62828', '#1d4ed8', '#15803d', '#f59e0b', '#ffeb3b'];
const SIZES = { pen: [2, 4, 8], hl: [14, 24, 36], text: [16, 24, 36], eraser: [16, 28, 44] };
const THUMB_W = 150, PAD_TOP = 16, GAP = 14, PAD_BOTTOM = 60, MAX_CONCURRENT = 2;
const PIXEL_CAP = { fast: 3e6, balanced: 5e6, high: 9e6 };

/* ---------- ayarlar & saklama ---------- */
const store = {
  get: (k) => { try { return localStorage.getItem(k); } catch (e) { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch (e) {} },
};
const loadJSON = (k, d) => { try { const v = JSON.parse(store.get(k)); return v == null ? d : v; } catch (e) { return d; } };
const weak = (navigator.hardwareConcurrency || 4) <= 2 || (navigator.deviceMemory && navigator.deviceMemory <= 4);
const settings = Object.assign({ side: 'right', lastSide: 'right', resume: true, quality: weak ? 'fast' : 'balanced' }, loadJSON('ep.settings', {}));

const state = {
  pdf: null, bytes: null, name: '', key: '', n: 0, zoom: 1, fit: 'width', cur: -1,
  pages: [], thumbs: [], live: new Set(), want: [], tlive: new Set(), twant: [],
  edit: false, tool: 'pan', sizeIdx: 1,
  colors: { text: '#111111', pen: '#1d4ed8', hl: '#ffeb3b' },
  anns: {}, hist: ['{}'], hi: 0, savedHi: 0,
};
const dirty = () => state.hi !== state.savedHi;

let toastTimer;
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), 2800);
}
const busy = (b) => { $('#busy').hidden = !b; };

/* ---------- kaldığın yeri hatırlama ---------- */
function docKey(b) {
  let h = 2166136261; const n = b.length;
  const mix = (a, z) => { for (let i = a; i < z && i < n; i++) { h ^= b[i]; h = Math.imul(h, 16777619); } };
  mix(0, 8192); mix(Math.max(0, n - 8192), n);
  return n + '-' + (h >>> 0).toString(16);
}
function savePosition() {
  if (!state.pdf || !state.key || !settings.resume || !state.pages.length) return;
  const a = anchor(), all = loadJSON('ep.pos', {});
  all[state.key] = { i: a.i, f: +a.f.toFixed(3), z: +state.zoom.toFixed(3), fit: state.fit, t: Date.now() };
  const keys = Object.keys(all);
  if (keys.length > 300) keys.sort((x, y) => all[x].t - all[y].t).slice(0, keys.length - 300).forEach((k) => delete all[k]);
  store.set('ep.pos', JSON.stringify(all));
}
let posTimer;
const savePosSoon = () => { clearTimeout(posTimer); posTimer = setTimeout(savePosition, 600); };

/* ---------- PDF açma ---------- */
async function openPdf(data, name) {
  busy(true);
  try {
    const bytes = new Uint8Array(data);
    const pdf = await pdfjsLib.getDocument({ data: bytes.slice() }).promise;
    const first = await pdf.getPage(1);
    const vp = first.getViewport({ scale: 1 });
    const key = docKey(bytes);
    let saved = null;
    try { saved = await window.native.loadAnns(key); } catch (e) {}
    flushAnns(); savePosition();
    if (state.pdf) { try { state.pdf.destroy(); } catch (e) {} }
    state.pdf = pdf; state.bytes = bytes; state.name = name || 'belge.pdf'; state.n = pdf.numPages; state.key = key;
    try { state.anns = saved ? JSON.parse(saved) : {}; } catch (e) { state.anns = {}; }
    state.hist = [JSON.stringify(state.anns)]; state.hi = 0; state.savedHi = 0;
    annLast = { key, json: JSON.stringify(state.anns) };
    // Yalnızca ilk sayfa ölçülür; diğerleri aynı varsayılır, gerçek boyutlar arka planda doğrulanır.
    const recs = Array.from({ length: pdf.numPages }, (_, i) => ({
      w: vp.width, h: vp.height, page: i === 0 ? first : null, vt: i === 0 ? vp.transform : null,
    }));
    build(recs);
    scanSizes(pdf);
  } catch (err) {
    console.error(err);
    toast(err && err.name === 'PasswordException' ? 'Şifreli PDF dosyaları desteklenmiyor.' : 'PDF açılamadı.');
  } finally { busy(false); }
}

function build(recs) {
  state.pages.forEach((p) => { p.tok++; if (p.task) { try { p.task.cancel(); } catch (e) {} } });
  state.thumbs.forEach((t) => { t.tok++; });
  pagesEl.innerHTML = ''; thumbsEl.innerHTML = '';
  state.pages = []; state.thumbs = []; state.live = new Set(); state.tlive = new Set(); state.want = []; state.twant = [];
  const fp = document.createDocumentFragment(), ft = document.createDocumentFragment();
  recs.forEach((r, i) => {
    const div = document.createElement('div'); div.className = 'page'; div.dataset.i = i;
    const ann = document.createElement('div'); ann.className = 'ann'; div.appendChild(ann); fp.appendChild(div);
    state.pages.push({ ...r, i, div, ann, canvas: null, key: null, tok: 0, task: null, busy: false, loading: null, top: 0, hgt: 0 });

    const t = document.createElement('div'); t.className = 'thumb';
    const box = document.createElement('div'); box.className = 'tbox';
    box.style.width = THUMB_W + 'px'; box.style.height = Math.round(THUMB_W * r.h / r.w) + 'px';
    const num = document.createElement('div'); num.className = 'tnum'; num.textContent = i + 1;
    t.append(box, num); t.addEventListener('click', () => goTo(i)); ft.appendChild(t);
    state.thumbs.push({ div: t, box, canvas: null, tok: 0, task: null, failed: false });
  });
  pagesEl.appendChild(fp); thumbsEl.appendChild(ft);
  sr.texts = null; sr.hits = []; sr.idx = -1; sr.q = ''; sr.layers = new Set(); updateSearchUI();
  mainEl.classList.add('loaded'); document.body.classList.add('has-pdf');
  $('#fileName').textContent = state.name; document.title = state.name + ' — Erciyes PDF';
  $('#pageTotal').textContent = '/ ' + state.n; pageInput.max = state.n;
  state.fit = 'width'; state.cur = -1;
  const rec = settings.resume ? loadJSON('ep.pos', {})[state.key] : null;
  if (rec) state.fit = rec.fit || null;
  state.zoom = rec && !rec.fit ? Math.max(0.2, Math.min(5, rec.z || 1)) : computeFit();
  layout();
  viewer.scrollLeft = 0; viewer.scrollTop = 0; thumbsEl.scrollTop = 0;
  if (rec && state.pages[rec.i]) {
    const p = state.pages[rec.i];
    viewer.scrollTop = Math.max(0, p.top + rec.f * p.hgt - 4);
    if (rec.i > 0 || rec.f > 0.05) toast('Kaldığınız sayfadan devam ediliyor: ' + (rec.i + 1));
  }
  renderAllOverlays(); updateZoomLabel(); updateVisible(); updateCurrent(); scheduleThumbs(); updateEditUI();
}

/* ---------- sayfa nesneleri (tembel yükleme) ---------- */
function ensurePage(i) {
  const p = state.pages[i];
  if (!p) return Promise.reject(new Error('sayfa yok'));
  if (p.page) return Promise.resolve(p.page);
  if (!p.loading) {
    const pdf = state.pdf;
    p.loading = pdf.getPage(i + 1).then((pg) => {
      if (pdf !== state.pdf) return pg;
      const vp = pg.getViewport({ scale: 1 });
      p.page = pg; p.vt = vp.transform; setSize(i, vp.width, vp.height);
      return pg;
    });
  }
  return p.loading;
}
let relayoutPending = false;
function setSize(i, w, h) {
  const p = state.pages[i]; if (!p) return;
  if (Math.abs(w - p.w) < 0.5 && Math.abs(h - p.h) < 0.5) return;
  p.w = w; p.h = h;
  const th = state.thumbs[i]; if (th) th.box.style.height = Math.round(THUMB_W * h / w) + 'px';
  if (!relayoutPending) {
    relayoutPending = true;
    requestAnimationFrame(() => {
      relayoutPending = false;
      const a = anchor(); layout(); restoreAnchor(a); updateVisible(); updateCurrent();
    });
  }
}
async function scanSizes(pdf) {
  for (let i = 1; i < pdf.numPages; i++) {
    if (state.pdf !== pdf) return;
    try { await ensurePage(i); } catch (e) { return; }
    const p = state.pages[i];
    if (p && p.page && !p.busy && !state.live.has(i)) { try { p.page.cleanup(); } catch (e) {} }
    if (i % 10 === 0) await new Promise((r) => setTimeout(r, 30));
  }
}

/* ---------- yerleşim (DOM okumadan, hesaplanmış konumlarla) ---------- */
function computeFit() {
  const p = state.pages[0]; if (!p) return 1;
  let z = (viewer.clientWidth - 44) / p.w;
  if (state.fit === 'page') z = Math.min(z, (viewer.clientHeight - 36) / p.h);
  return Math.max(0.2, Math.min(5, z));
}
function layout() {
  const z = state.zoom; let y = PAD_TOP, maxW = 0;
  for (const p of state.pages) {
    p.top = y; p.hgt = p.h * z; y += p.hgt + GAP; if (p.w > maxW) maxW = p.w;
  }
  pagesEl.style.width = maxW * z + 44 + 'px';
  pagesEl.style.height = y - GAP + PAD_BOTTOM + 'px';
  for (const p of state.pages) {
    const s = p.div.style, w = p.w * z;
    s.top = p.top + 'px'; s.width = w + 'px'; s.height = p.hgt + 'px'; s.marginLeft = -w / 2 + 'px';
    if (p.canvas) { p.canvas.style.width = w + 'px'; p.canvas.style.height = p.hgt + 'px'; }
  }
}
function indexAt(y) {
  const a = state.pages; let lo = 0, hi = a.length - 1;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (a[m].top <= y) lo = m; else hi = m - 1; }
  return lo;
}
function anchor() {
  const y = viewer.scrollTop, i = indexAt(y), p = state.pages[i];
  return { i, f: Math.max(0, Math.min(1, (y - p.top) / Math.max(p.hgt, 1))) };
}
function restoreAnchor(a) { const p = state.pages[a.i]; if (p) viewer.scrollTop = p.top + a.f * p.hgt; }

/* ---------- sayfa çizimi: kuyruk, iptal, bellek sınırı ---------- */
let active = 0, lastTop = 0, lastT = 0, renderTimer = 0;
const dprQ = () => { const d = window.devicePixelRatio || 1; return settings.quality === 'fast' ? 1 : Math.min(d, settings.quality === 'high' ? 2 : 1.5); };
const renderKey = () => state.zoom.toFixed(4) + '|' + settings.quality;

function updateVisible() {
  if (!state.pages.length) return;
  const top = viewer.scrollTop, h = viewer.clientHeight, bot = top + h, mid = top + h / 2;
  const lo = indexAt(top - h * 0.6), hi = indexAt(bot + h * 0.6);
  const klo = indexAt(top - h * 1.6), khi = indexAt(bot + h * 1.6);
  state.want = [];
  for (let i = lo; i <= hi; i++) state.want.push(i);
  const P = state.pages;
  state.want.sort((a, b) => Math.abs(P[a].top + P[a].hgt / 2 - mid) - Math.abs(P[b].top + P[b].hgt / 2 - mid));
  for (const i of [...state.live]) {
    const p = P[i];
    if (!p) { state.live.delete(i); continue; }
    if (i < klo || i > khi) release(i);
    else if (p.task && (i < lo || i > hi)) { try { p.task.cancel(); } catch (e) {} }
  }
  if (state.live.size > 14) {
    [...state.live].sort((a, b) => Math.abs(P[b].top - mid) - Math.abs(P[a].top - mid))
      .slice(0, state.live.size - 14).forEach((i) => { if (!state.want.includes(i)) release(i); });
  }
  const now = performance.now(), v = Math.abs(top - lastTop) / Math.max(1, now - lastT);
  lastTop = top; lastT = now;
  clearTimeout(renderTimer);
  if (v > 2.2) renderTimer = setTimeout(pump, 90); else pump();   // hızlı kaydırırken çizime başlama
}
function pump() {
  const key = renderKey();
  while (active < MAX_CONCURRENT) {
    const i = state.want.find((j) => { const p = state.pages[j]; return p && !p.busy && p.key !== key; });
    if (i === undefined) break;
    startRender(i);
  }
}
async function startRender(i) {
  const p = state.pages[i]; p.busy = true; active++;
  const pdf = state.pdf;
  try {
    const pg = await ensurePage(i);
    if (pdf !== state.pdf || !state.want.includes(i)) return;
    const key = renderKey();
    if (p.key === key && p.canvas) return;
    p.key = key; const tok = ++p.tok; state.live.add(i);
    let s = state.zoom * dprQ();
    const cap = PIXEL_CAP[settings.quality] || 5e6;
    while (p.w * s * p.h * s > cap) s *= 0.9;
    const vp = pg.getViewport({ scale: s });
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.floor(vp.width)); c.height = Math.max(1, Math.floor(vp.height));
    c.style.width = p.w * state.zoom + 'px'; c.style.height = p.h * state.zoom + 'px';
    p.task = pg.render({ canvasContext: c.getContext('2d', { alpha: false }), viewport: vp });
    try { await p.task.promise; } catch (e) { if (tok === p.tok) p.key = null; return; }
    if (tok !== p.tok) return;
    p.task = null;
    if (p.canvas) { p.canvas.width = 0; p.canvas.remove(); }
    p.div.insertBefore(c, p.ann); p.canvas = c;
  } catch (e) { console.error(e); }
  finally { p.busy = false; active--; pump(); }
}
function release(i) {
  const p = state.pages[i]; if (!p) return;
  p.tok++;
  if (p.task) { try { p.task.cancel(); } catch (e) {} p.task = null; }
  if (p.canvas) { p.canvas.width = 0; p.canvas.remove(); p.canvas = null; }
  p.key = null; state.live.delete(i);
  if (p.page && !p.busy) { try { p.page.cleanup(); } catch (e) {} }
}
function invalidateAll() { [...state.live].forEach(release); updateVisible(); scheduleThumbs(true); }

/* ---------- küçük sayfa önizlemeleri ---------- */
let thumbTimer = 0, thumbBusy = false;
function scheduleThumbs(reset) {
  if (reset) { [...state.tlive].forEach(releaseThumb); }
  clearTimeout(thumbTimer); thumbTimer = setTimeout(updateThumbs, 120);
}
function thumbAt(y) {
  const a = state.thumbs; let lo = 0, hi = a.length - 1;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (a[m].div.offsetTop <= y) lo = m; else hi = m - 1; }
  return lo;
}
function releaseThumb(i) {
  const th = state.thumbs[i]; if (!th) { state.tlive.delete(i); return; }
  th.tok++; if (th.task) { try { th.task.cancel(); } catch (e) {} th.task = null; }
  if (th.canvas) { th.canvas.width = 0; th.canvas.remove(); th.canvas = null; }
  state.tlive.delete(i);
}
function updateThumbs() {
  if (!state.thumbs.length || mainEl.classList.contains('nosidebar')) return;
  const top = thumbsEl.scrollTop, h = thumbsEl.clientHeight; if (!h) return;
  const lo = thumbAt(top - h * 0.5), hi = thumbAt(top + h * 1.5);
  state.twant = []; for (let i = lo; i <= hi; i++) state.twant.push(i);
  const klo = thumbAt(top - h * 3), khi = thumbAt(top + h * 4);
  [...state.tlive].forEach((i) => { if (i < klo || i > khi) releaseThumb(i); });
  pumpThumbs();
}
async function pumpThumbs() {
  if (thumbBusy) return;
  if (active > 0) { clearTimeout(thumbTimer); thumbTimer = setTimeout(pumpThumbs, 120); return; }  // önce asıl sayfalar
  const i = state.twant.find((j) => { const t = state.thumbs[j]; return t && !t.canvas && !t.failed; });
  if (i === undefined) return;
  thumbBusy = true;
  const th = state.thumbs[i], pdf = state.pdf;
  try {
    const pg = await ensurePage(i);
    if (pdf === state.pdf) {
      const p = state.pages[i], tok = ++th.tok;
      const vp = pg.getViewport({ scale: THUMB_W / p.w * (settings.quality === 'fast' ? 1 : Math.min(window.devicePixelRatio || 1, 1.5)) });
      const c = document.createElement('canvas'); c.width = Math.floor(vp.width); c.height = Math.floor(vp.height);
      th.task = pg.render({ canvasContext: c.getContext('2d', { alpha: false }), viewport: vp });
      await th.task.promise;
      if (tok === th.tok) { th.task = null; th.box.appendChild(c); th.canvas = c; state.tlive.add(i); }
    }
  } catch (e) { th.failed = true; }
  thumbBusy = false; pumpThumbs();
}

function updateCurrent() {
  if (!state.pages.length) return;
  const c = indexAt(viewer.scrollTop + viewer.clientHeight * 0.35);
  if (c === state.cur) return;
  const old = state.thumbs[state.cur]; if (old) old.div.classList.remove('cur');
  state.cur = c;
  if (document.activeElement !== pageInput) pageInput.value = c + 1;
  const t = state.thumbs[c].div; t.classList.add('cur');
  if (!mainEl.classList.contains('nosidebar') &&
      (t.offsetTop < thumbsEl.scrollTop + 8 || t.offsetTop + t.offsetHeight > thumbsEl.scrollTop + thumbsEl.clientHeight - 8)) {
    thumbsEl.scrollTop = t.offsetTop - thumbsEl.clientHeight / 2 + t.offsetHeight / 2;
  }
}
function goTo(i) {
  i = Math.max(0, Math.min(state.n - 1, i));
  if (state.pages[i]) viewer.scrollTop = state.pages[i].top - 12;
}
let sraf = 0;
viewer.addEventListener('scroll', () => {
  if (!sraf) sraf = requestAnimationFrame(() => { sraf = 0; updateVisible(); updateCurrent(); });
  savePosSoon();
}, { passive: true });
thumbsEl.addEventListener('scroll', () => scheduleThumbs(), { passive: true });

/* ---------- yakınlaştırma ---------- */
function updateZoomLabel() { $('#zoomLabel').textContent = (state.zoom * 100).toLocaleString('tr-TR', { maximumFractionDigits: 1 }) + '%'; }
function setZoom(z, anc) {
  if (!state.pdf) return;
  z = Math.max(0.2, Math.min(5, z));
  const vw = viewer.clientWidth, vh = viewer.clientHeight;
  const a = anc || { cx: viewer.scrollLeft + vw / 2, cy: viewer.scrollTop + vh / 2, mx: vw / 2, my: vh / 2 };
  const pi = indexAt(a.cy), pp = state.pages[pi];
  const frac = (a.cy - pp.top) / Math.max(pp.hgt, 1);
  const xr = a.cx / Math.max(viewer.scrollWidth, 1);
  state.zoom = z; layout();
  viewer.scrollTop = pp.top + frac * pp.hgt - a.my;
  viewer.scrollLeft = xr * viewer.scrollWidth - a.mx;
  renderAllOverlays(); paintSearch(); updateVisible(); updateCurrent(); updateZoomLabel(); savePosSoon();
}
function applyFit(mode) { state.fit = mode; if (state.pdf) setZoom(computeFit()); }
function manualZoom(f) { state.fit = null; setZoom(state.zoom * f); }

let roT;
new ResizeObserver(() => {
  clearTimeout(roT);
  roT = setTimeout(() => { if (state.pdf && state.fit) setZoom(computeFit()); else updateVisible(); scheduleThumbs(); }, 120);
}).observe(viewer);

/* iki parmakla yakınlaştırma */
let pinch = null;
const tdist = (a, b) => Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
const tmid = (a, b) => {
  const r = viewer.getBoundingClientRect();
  return [(a.clientX + b.clientX) / 2 - r.left, (a.clientY + b.clientY) / 2 - r.top];
};
viewer.addEventListener('touchstart', (e) => {
  if (e.touches.length !== 2 || !state.pdf) return;
  const [a, b] = e.touches, [mx, my] = tmid(a, b);
  pinch = { d0: tdist(a, b) || 1, z0: state.zoom, ratio: 1, lmx: mx, lmy: my, cx: viewer.scrollLeft + mx, cy: viewer.scrollTop + my };
  pagesEl.style.transformOrigin = pinch.cx + 'px ' + pinch.cy + 'px';
  cancelGesture();
}, { passive: true });
viewer.addEventListener('touchmove', (e) => {
  if (!pinch || e.touches.length !== 2) return;
  const [a, b] = e.touches, [mx, my] = tmid(a, b);
  pinch.ratio = Math.max(0.2 / pinch.z0, Math.min(5 / pinch.z0, tdist(a, b) / pinch.d0));
  if (e.cancelable) {
    viewer.scrollLeft -= mx - pinch.lmx; viewer.scrollTop -= my - pinch.lmy;
    e.preventDefault();
  }
  pinch.lmx = mx; pinch.lmy = my;
  pagesEl.style.transform = 'scale(' + pinch.ratio + ')';
}, { passive: false });
function endPinch(e) {
  if (!pinch || e.touches.length >= 2) return;
  const p = pinch; pinch = null;
  pagesEl.style.transform = ''; pagesEl.style.transformOrigin = '';
  if (Math.abs(p.ratio - 1) > 0.01) { state.fit = null; setZoom(p.z0 * p.ratio, { cx: p.cx, cy: p.cy, mx: p.lmx, my: p.lmy }); }
}
viewer.addEventListener('touchend', endPinch);
viewer.addEventListener('touchcancel', endPinch);
viewer.addEventListener('wheel', (e) => {
  if (!e.ctrlKey || !state.pdf) return;
  e.preventDefault();
  const r = viewer.getBoundingClientRect(), mx = e.clientX - r.left, my = e.clientY - r.top;
  state.fit = null;
  setZoom(state.zoom * (e.deltaY < 0 ? 1.1 : 1 / 1.1), { cx: viewer.scrollLeft + mx, cy: viewer.scrollTop + my, mx, my });
}, { passive: false });

/* ---------- düzenleme: model ---------- */
const board = { div: $('#boardWrap .page'), ann: $('#boardWrap .ann'), w: 1000, h: 700, on: false };
const pg = (i) => (i === 'b' ? board : state.pages[i]);
const zf = (i) => (i === 'b' ? 1 : state.zoom);
function pathD(pts) {
  if (pts.length < 2) { const p = pts[0]; return `M${p[0]} ${p[1]}l0.01 0`; }
  let d = `M${pts[0][0]} ${pts[0][1]}`;
  for (let i = 1; i < pts.length - 1; i++) {
    d += `Q${pts[i][0]} ${pts[i][1]} ${(pts[i][0] + pts[i + 1][0]) / 2} ${(pts[i][1] + pts[i + 1][1]) / 2}`;
  }
  const l = pts[pts.length - 1];
  return d + `L${l[0]} ${l[1]}`;
}
function pushHistory() {
  state.hist = state.hist.slice(0, state.hi + 1);
  state.hist.push(JSON.stringify(state.anns)); state.hi = state.hist.length - 1; updateEditUI();
}
function restore() { state.anns = JSON.parse(state.hist[state.hi]); renderAllOverlays(); updateEditUI(); }
function undo() { blurEditing(); if (state.hi > 0) { state.hi--; restore(); } }
function redo() { blurEditing(); if (state.hi < state.hist.length - 1) { state.hi++; restore(); } }
const hasAnns = () => Object.keys(state.anns).some((k) => state.anns[k] && state.anns[k].length);
function updateEditUI() {
  $('#btnUndo').disabled = state.hi === 0;
  $('#btnRedo').disabled = state.hi >= state.hist.length - 1;
  $('#btnSave').disabled = !state.pdf || !hasAnns();
  persistAnns(); markThumbs();
}
let annTimer = 0, annPending = null, annLast = { key: '', json: '{}' };
function persistAnns() {
  if (!state.key) return;
  const json = JSON.stringify(state.anns);
  if (state.key === annLast.key && json === annLast.json) { annPending = null; clearTimeout(annTimer); return; }
  annPending = { key: state.key, json }; clearTimeout(annTimer);
  annTimer = setTimeout(flushAnns, 700);
}
function flushAnns() {
  clearTimeout(annTimer);
  if (!annPending) return;
  const p = annPending; annPending = null; annLast = p;
  window.native.saveAnns(p.key, p.json);
}
function markThumbs() {
  state.thumbs.forEach((t, i) => t.div.classList.toggle('has-ann', !!(state.anns[i] && state.anns[i].length)));
}
function visiblePageIdx() {
  const top = viewer.scrollTop, bot = top + viewer.clientHeight;
  let best = Math.max(0, state.cur), bo = 0;
  for (let i = indexAt(top); i <= indexAt(bot); i++) {
    const p = state.pages[i], o = Math.min(bot, p.top + p.hgt) - Math.max(top, p.top);
    if (o > bo) { bo = o; best = i; }
  }
  return best;
}
function clearCurrentPage() {
  if (!state.pdf) return;
  blurEditing(); cancelGesture();
  const i = board.on ? 'b' : visiblePageIdx(), name = board.on ? 'Beyaz tahta' : 'Sayfa ' + (i + 1);
  if (!state.anns[i] || !state.anns[i].length) { toast(name + ' zaten boş'); return; }
  delete state.anns[i]; renderOverlay(i); pushHistory();
  toast(name + ' temizlendi. Geri almak için "Geri al" düğmesine basın.');
}
function makeTxt(a, i, k) {
  const d = document.createElement('div'); d.className = 'txt'; d.dataset.k = k;
  const z = zf(i);
  d.style.left = a.x * z + 'px'; d.style.top = a.y * z + 'px';
  d.style.fontSize = a.size * z + 'px'; d.style.color = a.color; d.textContent = a.text;
  return d;
}
function renderOverlay(i) {
  const p = pg(i); if (!p) return;
  p.ann.innerHTML = '';
  const list = state.anns[i] || [];
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${p.w} ${p.h}`); svg.setAttribute('preserveAspectRatio', 'none');
  list.forEach((a) => { if (a.type === 'stroke') svg.appendChild(strokeEl(a)); });
  p.ann.appendChild(svg);
  list.forEach((a, k) => { if (a.type === 'text') p.ann.appendChild(makeTxt(a, i, k)); });
}
function strokeEl(a) {
  const el = document.createElementNS(NS, 'path');
  el.setAttribute('d', pathD(a.pts)); el.setAttribute('fill', 'none'); el.setAttribute('stroke', a.color);
  el.setAttribute('stroke-width', a.width); el.setAttribute('stroke-linecap', 'round');
  el.setAttribute('stroke-linejoin', 'round'); el.setAttribute('opacity', a.alpha);
  return el;
}
function renderAllOverlays() {
  state.pages.forEach((p, i) => { if (state.anns[i] || p.ann.firstChild) renderOverlay(i); });
  if (state.anns.b || board.ann.firstChild) renderOverlay('b');
}
function removeAnn(i, k) {
  state.anns[i].splice(k, 1); if (!state.anns[i].length) delete state.anns[i]; renderOverlay(i);
}
function toPt(e, i) {
  const r = pg(i).div.getBoundingClientRect(), z = zf(i);
  return [+((e.clientX - r.left) / z).toFixed(2), +((e.clientY - r.top) / z).toFixed(2)];
}

/* ---------- düzenleme: araçlar ---------- */
const DEF_COLORS = { pen: '#2563d8', hl: '#fbbf24', text: '#111111' };
const PALETTE = ['#111111', '#e53e3e', '#2f9e44', '#2563d8', '#ffffff', '#fbbf24'];
const penCfg = Object.assign({ layout: 'v', scale: 120, size: 11 }, loadJSON('ep.pen', {}));
penCfg.colors = Object.assign({ ...DEF_COLORS }, penCfg.colors || {});
state.colors = penCfg.colors; state.size = penCfg.size;
const savePenCfg = () => store.set('ep.pen', JSON.stringify(penCfg));
const penW = () => +(state.size * 0.36).toFixed(2);
const hlW = () => +(state.size * 2.2).toFixed(1);
const eraserR = () => state.size * 1.3;
const textPx = () => Math.round(12 + state.size * 1.1);
const colorTool = () => (state.tool in state.colors ? state.tool : 'pen');

function setTool(t) {
  blurEditing(); state.tool = t;
  document.querySelectorAll('.tool').forEach((b) => b.classList.toggle('active', b.dataset.tool === t));
  viewer.classList.toggle('draw', t === 'pen' || t === 'hl' || t === 'eraser');
  mainEl.dataset.tool = t;
  renderSwatches(); placePanel();
}
function renderSwatches() {
  const g = $('#colorGrp'); g.innerHTML = '';
  const cur = (state.colors[colorTool()] || '').toLowerCase();
  PALETTE.forEach((c) => {
    const b = document.createElement('button'); b.className = 'swatch' + (cur === c ? ' sel' : '');
    b.style.background = c; b.setAttribute('aria-label', 'Renk');
    b.onclick = () => setColor(c); g.appendChild(b);
  });
  const custom = !PALETTE.includes(cur);
  const r = document.createElement('button'); r.className = 'swatch rainbow' + (custom ? ' sel' : '');
  if (custom) r.style.background = 'conic-gradient(' + cur + ',' + cur + ')';
  r.setAttribute('aria-label', 'Özel renk');
  r.onclick = () => { const ci = $('#customColor'); ci.value = /^#[0-9a-f]{6}$/i.test(cur) ? cur : '#2563d8'; ci.click(); };
  g.appendChild(r);
}
function setColor(c) { state.colors[colorTool()] = c; savePenCfg(); renderSwatches(); }
function setBoard(on) {
  on = !!on; if (on === board.on) return;
  blurEditing(); cancelGesture();
  board.on = on; mainEl.classList.toggle('boardmode', on);
  $('#btnBoard').classList.toggle('active', on);
  if (on) {
    const w = $('#boardWrap'); board.w = Math.max(1, w.clientWidth); board.h = Math.max(1, w.clientHeight);
    renderOverlay('b'); if (state.tool === 'pan') setTool('pen');
  }
}
window.addEventListener('resize', () => {
  if (!board.on) return;
  const w = $('#boardWrap'); board.w = Math.max(1, w.clientWidth); board.h = Math.max(1, w.clientHeight); renderOverlay('b');
});
function toggleEdit(on) {
  blurEditing(); state.edit = on;
  if (!on) setBoard(false);
  document.body.classList.toggle('editing', on);
  $('#penPanel').hidden = !on; $('#btnEdit').classList.toggle('on', on); $('#penFab').classList.toggle('open', on);
  setTool('pan'); updateEditUI(); placePanel();
}
function blurEditing() {
  const a = document.activeElement;
  if (a && a.classList && a.classList.contains('txt')) a.blur();
}
function editText(i, k, isNew) {
  const a = state.anns[i][k];
  const el = pg(i).ann.querySelector(`.txt[data-k="${k}"]`); if (!el) return;
  el.contentEditable = 'plaintext-only'; el.focus();
  const sel = getSelection(), r = document.createRange(); r.selectNodeContents(el); r.collapse(false);
  sel.removeAllRanges(); sel.addRange(r);
  el.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') el.blur(); });
  el.addEventListener('blur', () => {
    const v = el.innerText.replace(/\n+$/, '');
    if (!v.trim()) { removeAnn(i, k); if (!isNew) pushHistory(); }
    else if (isNew || v !== a.text) { a.text = v; renderOverlay(i); pushHistory(); }
    else renderOverlay(i);
  }, { once: true });
}

const pointers = new Map();
let stroke = null, dragTxt = null, erasing = null, tap = null, multi = false;

function cancelGesture() {
  if (stroke) { stroke.el.remove(); stroke = null; }
  if (erasing && erasing.changed) pushHistory();
  erasing = null; tap = null;
  if (dragTxt) { if (dragTxt.moved) pushHistory(); dragTxt = null; }
}
function segDist(p, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1], l = dx * dx + dy * dy;
  let t = l ? ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l : 0; t = Math.max(0, Math.min(1, t));
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}
function eraseAt(i, pt) {
  const list = state.anns[i]; if (!list) return;
  const r = eraserR() / zf(i);
  let changed = false;
  for (let k = list.length - 1; k >= 0; k--) {
    const a = list[k]; if (a.type !== 'stroke') continue;
    const lim = r + a.width / 2; let hit = false;
    if (a.pts.length === 1) hit = Math.hypot(pt[0] - a.pts[0][0], pt[1] - a.pts[0][1]) < lim;
    for (let j = 0; j < a.pts.length - 1 && !hit; j++) hit = segDist(pt, a.pts[j], a.pts[j + 1]) < lim;
    if (hit) { list.splice(k, 1); changed = true; }
  }
  if (changed) {
    if (!list.length) delete state.anns[i];
    renderOverlay(i); if (erasing) erasing.changed = true;
  }
}

mainEl.addEventListener('pointerdown', (e) => {
  if (!state.edit || state.tool === 'pan') return;
  pointers.set(e.pointerId, e);
  if (pointers.size > 1) { multi = true; cancelGesture(); return; }
  if (e.pointerType === 'mouse' && e.button !== 0) return;
  const pageEl = e.target.closest('.page'); if (!pageEl) return;
  const act = document.activeElement;
  if (act && act.classList && act.classList.contains('txt') && !e.target.closest('.txt')) { act.blur(); return; }
  const i = pageEl.dataset.i === 'b' ? 'b' : +pageEl.dataset.i, t = state.tool, txtEl = e.target.closest('.txt');
  if (txtEl && txtEl.isContentEditable) return;
  const pt = toPt(e, i);
  if (t === 'text') {
    if (txtEl) {
      const a = state.anns[i][+txtEl.dataset.k];
      dragTxt = { i, k: +txtEl.dataset.k, a, el: txtEl, sx: e.clientX, sy: e.clientY, ox: a.x, oy: a.y, moved: false };
      txtEl.setPointerCapture(e.pointerId);
    } else tap = { i, pt, sx: e.clientX, sy: e.clientY };
  } else if (t === 'eraser') {
    if (txtEl) { removeAnn(i, +txtEl.dataset.k); pushHistory(); return; }
    erasing = { i, changed: false }; mainEl.setPointerCapture(e.pointerId); eraseAt(i, pt);
  } else {
    const hl = t === 'hl';
    const a = { type: 'stroke', color: state.colors[t], width: hl ? hlW() : penW(), alpha: hl ? 0.35 : 1, pts: [pt] };
    if (!pg(i).ann.firstChild) renderOverlay(i);
    const el = strokeEl(a); pg(i).ann.querySelector('svg').appendChild(el);
    stroke = { i, a, el }; mainEl.setPointerCapture(e.pointerId);
  }
  e.preventDefault();
});
mainEl.addEventListener('pointermove', (e) => {
  if (multi || !pointers.has(e.pointerId)) return;
  if (stroke) {
    const pt = toPt(e, stroke.i), l = stroke.a.pts[stroke.a.pts.length - 1];
    if (Math.hypot(pt[0] - l[0], pt[1] - l[1]) * zf(stroke.i) > 1.2) {
      stroke.a.pts.push(pt); stroke.el.setAttribute('d', pathD(stroke.a.pts));
    }
  } else if (erasing) eraseAt(erasing.i, toPt(e, erasing.i));
  else if (dragTxt) {
    const dx = e.clientX - dragTxt.sx, dy = e.clientY - dragTxt.sy;
    if (!dragTxt.moved && Math.hypot(dx, dy) > 8) dragTxt.moved = true;
    if (dragTxt.moved) {
      const z = zf(dragTxt.i);
      dragTxt.a.x = +(dragTxt.ox + dx / z).toFixed(2); dragTxt.a.y = +(dragTxt.oy + dy / z).toFixed(2);
      dragTxt.el.style.left = dragTxt.a.x * z + 'px'; dragTxt.el.style.top = dragTxt.a.y * z + 'px';
    }
  } else if (tap && Math.hypot(e.clientX - tap.sx, e.clientY - tap.sy) > 10) tap = null;
});
function pointerEnd(e) {
  if (!pointers.has(e.pointerId)) return;
  pointers.delete(e.pointerId);
  if (pointers.size > 0) return;
  if (multi) { multi = false; return; }
  const cancelled = e.type === 'pointercancel';
  if (stroke) {
    if (cancelled) stroke.el.remove();
    else { (state.anns[stroke.i] = state.anns[stroke.i] || []).push(stroke.a); pushHistory(); }
    stroke = null;
  } else if (erasing) { if (erasing.changed) pushHistory(); erasing = null; }
  else if (dragTxt) {
    const d = dragTxt; dragTxt = null;
    if (d.moved) pushHistory(); else if (!cancelled) editText(d.i, d.k, false);
  } else if (tap) {
    const t = tap; tap = null;
    if (!cancelled) {
      const a = { type: 'text', x: Math.max(0, t.pt[0] - 4), y: Math.max(0, t.pt[1] - textPx() / 2),
        size: textPx(), color: state.colors.text, text: '' };
      (state.anns[t.i] = state.anns[t.i] || []).push(a);
      renderOverlay(t.i); editText(t.i, state.anns[t.i].length - 1, true);
    }
  }
}
mainEl.addEventListener('pointerup', pointerEnd);
mainEl.addEventListener('pointercancel', pointerEnd);

/* ---------- kaydetme ---------- */
function drawAnns(ctx, list) {
  for (const a of list) {
    ctx.save();
    if (a.type === 'stroke') {
      ctx.globalAlpha = a.alpha; ctx.strokeStyle = a.color; ctx.lineWidth = a.width;
      ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.stroke(new Path2D(pathD(a.pts)));
    } else {
      ctx.fillStyle = a.color; ctx.font = `${a.size}px ${FONT}`; ctx.textBaseline = 'alphabetic';
      const lh = a.size * 1.25, m = ctx.measureText('Hg');
      const A = m.fontBoundingBoxAscent || a.size * 0.9, D = m.fontBoundingBoxDescent || a.size * 0.25;
      a.text.split('\n').forEach((ln, j) => ctx.fillText(ln, a.x, a.y + j * lh + (lh - (A + D)) / 2 + A));
    }
    ctx.restore();
  }
}
async function save() {
  if (!state.pdf) return;
  blurEditing(); busy(true);
  try {
    const doc = await PDFLib.PDFDocument.load(state.bytes, { ignoreEncryption: true });
    const pgs = doc.getPages(), S = 3; let skipped = 0;
    for (const k of Object.keys(state.anns)) {
      const i = +k, list = state.anns[k], p = state.pages[i];
      if (!list.length || !pgs[i]) continue;
      if (pgs[i].getRotation().angle !== 0) { skipped++; continue; }
      const c = document.createElement('canvas');
      c.width = Math.round(p.w * S); c.height = Math.round(p.h * S);
      const ctx = c.getContext('2d'); ctx.scale(S, S); drawAnns(ctx, list);
      const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
      const img = await doc.embedPng(new Uint8Array(await blob.arrayBuffer()));
      const { width, height } = pgs[i].getSize();
      pgs[i].drawImage(img, { x: 0, y: 0, width, height });
    }
    const out = await doc.save();
    const path = await window.native.saveDialog(state.name.replace(/\.pdf$/i, '') + '_duzenlendi.pdf', out);
    if (path) { state.savedHi = state.hi; updateEditUI(); toast(skipped ? 'Kaydedildi (döndürülmüş ' + skipped + ' sayfa atlandı)' : 'Kaydedildi'); }
  } catch (err) { console.error(err); toast('Kaydedilemedi.'); }
  finally { busy(false); }
}

/* ---------- arama ---------- */
const sr = { texts: null, hits: [], idx: -1, q: '', layers: new Set() };
const norm = (t) => t.replace(/[İIı]/g, 'i').toLowerCase();
async function ensureText() {
  if (sr.texts) return true;
  busy(true);
  try {
    const out = [];
    for (let i = 0; i < state.n; i++) {
      const pg = await ensurePage(i);
      const tc = await pg.getTextContent();
      if (!state.live.has(i)) { try { pg.cleanup(); } catch (e) {} }
      out.push(tc.items.filter((it) => it.str));
    }
    sr.texts = out; return true;
  } catch (err) { console.error(err); toast('Arama yapılamadı.'); return false; }
  finally { busy(false); }
}
async function runSearch() {
  if (!state.pdf) return;
  const q = norm($('#searchInput').value.trim());
  sr.q = q; sr.hits = []; sr.idx = -1;
  if (!q) { updateSearchUI(); paintSearch(); return; }
  if (!(await ensureText())) return;
  sr.texts.forEach((items, i) => {
    const vp = { transform: state.pages[i].vt };
    items.forEach((it) => {
      const t = norm(it.str); let from = 0, j;
      while ((j = t.indexOf(q, from)) >= 0) {
        const m = pdfjsLib.Util.transform(vp.transform, it.transform), fh = Math.hypot(m[2], m[3]);
        sr.hits.push({ i, x: m[4] + it.width * (j / t.length), y: m[5] - fh * 0.85, w: it.width * (q.length / t.length), h: fh * 1.1 });
        from = j + q.length;
      }
    });
  });
  if (!sr.hits.length) { updateSearchUI(); paintSearch(); toast('Sonuç bulunamadı'); return; }
  const k = sr.hits.findIndex((h) => h.i >= Math.max(0, state.cur));
  sr.idx = k < 0 ? 0 : k; gotoHit();
}
function gotoHit() {
  const h = sr.hits[sr.idx]; if (!h) return;
  paintSearch(); updateSearchUI();
  const p = state.pages[h.i];
  viewer.scrollTop = Math.max(0, p.top + h.y * state.zoom - viewer.clientHeight / 3);
  const hx = h.x * state.zoom + p.div.offsetLeft;
  if (hx < viewer.scrollLeft || hx > viewer.scrollLeft + viewer.clientWidth - 60) viewer.scrollLeft = hx - viewer.clientWidth / 3;
}
function navHit(d) {
  if (!sr.hits.length) return;
  sr.idx = (sr.idx + d + sr.hits.length) % sr.hits.length; gotoHit();
}
function paintSearch() {
  const by = {};
  sr.hits.forEach((h, k) => { (by[h.i] = by[h.i] || []).push([h, k]); });
  const need = new Set(Object.keys(by).map(Number));
  [...sr.layers].forEach((i) => {
    if (need.has(i)) return;
    const L = state.pages[i] && state.pages[i].div.querySelector(':scope > .sl');
    if (L) L.remove();
    sr.layers.delete(i);
  });
  need.forEach((i) => {
    const p = state.pages[i]; if (!p) return;
    let L = p.div.querySelector(':scope > .sl');
    if (!L) { L = document.createElement('div'); L.className = 'sl'; p.div.appendChild(L); }
    sr.layers.add(i); L.innerHTML = '';
    by[i].forEach(([h, k]) => {
      const d = document.createElement('div'); d.className = 'shit' + (k === sr.idx ? ' cur' : '');
      d.style.left = h.x * state.zoom + 'px'; d.style.top = h.y * state.zoom + 'px';
      d.style.width = h.w * state.zoom + 'px'; d.style.height = h.h * state.zoom + 'px';
      L.appendChild(d);
    });
  });
}
function updateSearchUI() {
  $('#searchCount').textContent = sr.hits.length ? (sr.idx + 1) + ' / ' + sr.hits.length : (sr.q ? '0 sonuç' : '');
}
function toggleSearch(on) {
  $('#searchbar').hidden = !on; $('#btnSearch').classList.toggle('on', on);
  if (on) { const i = $('#searchInput'); i.focus(); i.select(); }
  else { sr.hits = []; sr.idx = -1; sr.q = ''; paintSearch(); updateSearchUI(); }
}
$('#btnSearch').onclick = () => toggleSearch($('#searchbar').hidden);
$('#searchClose').onclick = () => toggleSearch(false);
$('#searchGo').onclick = runSearch;
$('#searchPrev').onclick = () => navHit(-1);
$('#searchNext').onclick = () => navHit(1);
$('#searchInput').addEventListener('keydown', (e) => {
  e.stopPropagation();
  if (e.key === 'Escape') toggleSearch(false);
  else if (e.key === 'Enter') {
    if (norm($('#searchInput').value.trim()) !== sr.q || !sr.hits.length) runSearch(); else navHit(e.shiftKey ? -1 : 1);
  }
});

/* ---------- açılır menüler ---------- */
let openPop = null;
function closePop() { if (openPop) { openPop.remove(); openPop = null; } }
function showPop(btn, name, items, alignRight) {
  if (openPop && openPop.dataset.for === name) { closePop(); return; }
  closePop();
  const pop = document.createElement('div'); pop.className = 'pop'; pop.dataset.for = name;
  items.forEach((it) => {
    if (it === '-') { pop.appendChild(document.createElement('hr')); return; }
    const b = document.createElement('button'); b.textContent = it.label;
    b.onclick = () => { closePop(); it.fn(); };
    pop.appendChild(b);
  });
  document.body.appendChild(pop);
  const r = btn.getBoundingClientRect();
  pop.style.top = r.bottom + 6 + 'px';
  if (alignRight) pop.style.right = Math.max(8, innerWidth - r.right) + 'px'; else pop.style.left = r.left + 'px';
  openPop = pop;
}
document.addEventListener('pointerdown', (e) => {
  if (openPop && !e.target.closest('.pop') && !e.target.closest('#btnZoom,#btnMenu')) closePop();
}, true);

/* ---------- ayarlar ---------- */
function applySettings() {
  const off = settings.side === 'off';
  mainEl.classList.toggle('nosidebar', off);
  mainEl.classList.toggle('side-left', settings.side === 'left');
  document.body.classList.toggle('side-right', settings.side !== 'left');
  if (!off) scheduleThumbs();
}
function renderSettingsUI() {
  document.querySelectorAll('#settings .seg').forEach((seg) => {
    const k = seg.dataset.key;
    const cur = k === 'resume' ? (settings.resume ? '1' : '0') : settings[k];
    seg.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.v === cur));
  });
}
function setSetting(k, v) {
  if (k === 'resume') settings.resume = v === '1'; else settings[k] = v;
  if (k === 'side' && v !== 'off') settings.lastSide = v;
  store.set('ep.settings', JSON.stringify(settings));
  applySettings(); renderSettingsUI();
  if (k === 'quality') invalidateAll();
  if (k === 'resume' && settings.resume) savePosition();
}
function toggleSidebar() {
  if (settings.side === 'off') setSetting('side', settings.lastSide || 'right');
  else { settings.lastSide = settings.side; setSetting('side', 'off'); }
}
function openSettings(on) { $('#settings').hidden = !on; if (on) renderSettingsUI(); }
document.querySelectorAll('#settings .seg button').forEach((b) => {
  b.onclick = () => setSetting(b.closest('.seg').dataset.key, b.dataset.v);
});
$('#settingsClose').onclick = () => openSettings(false);
$('#settings').addEventListener('pointerdown', (e) => { if (e.target.id === 'settings') openSettings(false); });
$('#btnSettings').onclick = () => openSettings(true);
applySettings();

/* ---------- arayüz bağlantıları ---------- */
async function pickFile() { const f = await window.native.openDialog(); if (f) openPdf(f.data, f.name); }
$('#btnOpen2').onclick = pickFile;
$('#btnSidebar').onclick = toggleSidebar;
pageInput.addEventListener('change', () => { goTo((parseInt(pageInput.value, 10) || 1) - 1); pageInput.blur(); });
pageInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') pageInput.blur(); e.stopPropagation(); });
$('#btnZoom').onclick = () => showPop($('#btnZoom'), 'zoom', [
  { label: 'Genişliğe sığdır', fn: () => applyFit('width') },
  { label: 'Sayfaya sığdır', fn: () => applyFit('page') },
  '-',
  ...[50, 75, 100, 125, 150, 200, 300, 400].map((v) => ({ label: v + '%', fn: () => { state.fit = null; setZoom(v / 100); } })),
], false);
$('#btnMenu').onclick = () => showPop($('#btnMenu'), 'menu', [
  { label: 'PDF aç…', fn: pickFile },
  { label: 'PDF içinde ara', fn: () => toggleSearch(true) },
  { label: 'Ayarlar', fn: () => openSettings(true) },
  '-',
  { label: 'Erciyes PDF hakkında', fn: () => toast('Erciyes PDF 1.0 — akıllı tahta uyumlu PDF okuyucu') },
], true);
$('#btnEdit').onclick = () => { if (!state.pdf) { toast('Önce bir PDF açın.'); return; } toggleEdit(!state.edit); };
$('#btnPenClose').onclick = () => toggleEdit(false);
$('#btnBoard').onclick = () => setBoard(!board.on);
$('#btnBack').onclick = () => { setBoard(false); setTool('pan'); };
$('#btnPenSettings').onclick = () => {
  const p = $('#penSettings'); p.hidden = !p.hidden;
  const b = $('#btnPenSettings'); b.classList.toggle('on', !p.hidden); b.firstElementChild.textContent = 'Ayarlar ' + (p.hidden ? '▾' : '▴');
  placePanel();
};
const sizeRange = $('#sizeRange');
sizeRange.value = state.size; $('#sizeVal').textContent = state.size;
sizeRange.oninput = () => { state.size = +sizeRange.value; penCfg.size = state.size; $('#sizeVal').textContent = state.size; savePenCfg(); };
$('#customColor').oninput = (e) => setColor(e.target.value);
function applyPenCfg() {
  const p = $('#penPanel');
  p.classList.toggle('horiz', penCfg.layout === 'h');
  p.style.setProperty('--ps', (penCfg.scale / 100).toFixed(2));
  $('#layV').classList.toggle('on', penCfg.layout !== 'h'); $('#layH').classList.toggle('on', penCfg.layout === 'h');
  $('#uiScale').value = penCfg.scale; $('#uiScaleVal').textContent = penCfg.scale + '%';
  placePanel();
}
$('#layV').onclick = () => { penCfg.layout = 'v'; savePenCfg(); applyPenCfg(); };
$('#layH').onclick = () => { penCfg.layout = 'h'; savePenCfg(); applyPenCfg(); };
$('#uiScale').oninput = () => { penCfg.scale = +$('#uiScale').value; savePenCfg(); applyPenCfg(); };
$('#btnMinimize').onclick = () => window.native.minimize();
$('#btnResetColors').onclick = () => { Object.assign(state.colors, DEF_COLORS); savePenCfg(); renderSwatches(); toast('Renkler sıfırlandı'); };
$('#btnClearPage').onclick = clearCurrentPage;

/* ---------- Erciyes Kalem: yüzen kalem düğmesi (sürüklenebilir) ve panel ---------- */
const fab = $('#penFab'), panel = $('#penPanel'), FAB = 76;
const fabPos = loadJSON('ep.fab', null) || { x: 14, y: Math.round(innerHeight * 0.42) };
function applyFab() {
  fabPos.x = Math.max(4, Math.min(innerWidth - FAB - 4, fabPos.x));
  fabPos.y = Math.max(4, Math.min(innerHeight - FAB - 4, fabPos.y));
  fab.style.left = fabPos.x + 'px'; fab.style.top = fabPos.y + 'px';
  placePanel();
}
function placePanel() {
  if (panel.hidden) return;
  const pw = panel.offsetWidth, ph = panel.offsetHeight;
  const left = fabPos.x + FAB / 2 < innerWidth / 2 ? fabPos.x + FAB + 10 : fabPos.x - pw - 10;
  panel.style.left = Math.max(6, Math.min(innerWidth - pw - 6, left)) + 'px';
  panel.style.top = Math.max(6, Math.min(innerHeight - ph - 6, fabPos.y)) + 'px';
}
let fd = null;
fab.addEventListener('pointerdown', (e) => {
  fd = { id: e.pointerId, sx: e.clientX, sy: e.clientY, ox: fabPos.x, oy: fabPos.y, moved: false };
  fab.setPointerCapture(e.pointerId);
});
fab.addEventListener('pointermove', (e) => {
  if (!fd || e.pointerId !== fd.id) return;
  const dx = e.clientX - fd.sx, dy = e.clientY - fd.sy;
  if (!fd.moved && Math.hypot(dx, dy) > 8) fd.moved = true;
  if (fd.moved) { fabPos.x = fd.ox + dx; fabPos.y = fd.oy + dy; applyFab(); }
});
function fabEnd(e) {
  if (!fd || e.pointerId !== fd.id) return;
  const d = fd; fd = null;
  if (d.moved) store.set('ep.fab', JSON.stringify(fabPos));
  else if (e.type === 'pointerup') { if (!state.pdf) toast('Önce bir PDF açın.'); else toggleEdit(!state.edit); }
}
fab.addEventListener('pointerup', fabEnd); fab.addEventListener('pointercancel', fabEnd);
window.addEventListener('resize', applyFab);
applyFab(); applyPenCfg(); renderSwatches();
document.querySelectorAll('.tool').forEach((b) => { b.onclick = () => setTool(b.dataset.tool); });
$('#btnUndo').onclick = undo; $('#btnRedo').onclick = redo; $('#btnSave').onclick = save;

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('#settings').hidden) { openSettings(false); return; }
  const a = document.activeElement;
  if (a && (a.isContentEditable || a.tagName === 'INPUT')) return;
  if (e.ctrlKey && e.key.toLowerCase() === 'o') { e.preventDefault(); pickFile(); }
  else if (e.ctrlKey && e.key.toLowerCase() === 'f') { e.preventDefault(); toggleSearch(true); }
  else if (e.ctrlKey && (e.key === '=' || e.key === '+')) { e.preventDefault(); manualZoom(1.25); }
  else if (e.ctrlKey && e.key === '-') { e.preventDefault(); manualZoom(0.8); }
  else if (e.ctrlKey && e.key === '0') { e.preventDefault(); applyFit('width'); }
  else if (state.edit && e.ctrlKey && e.key.toLowerCase() === 's') { e.preventDefault(); save(); }
  else if (state.edit && e.ctrlKey && e.key.toLowerCase() === 'z') { e.preventDefault(); undo(); }
  else if (state.edit && e.ctrlKey && e.key.toLowerCase() === 'y') { e.preventDefault(); redo(); }
  else if (e.key === 'PageDown') { e.preventDefault(); viewer.scrollBy({ top: viewer.clientHeight * 0.9 }); }
  else if (e.key === 'PageUp') { e.preventDefault(); viewer.scrollBy({ top: -viewer.clientHeight * 0.9 }); }
  else if (e.key === 'Home') goTo(0);
  else if (e.key === 'End') goTo(state.n - 1);
});
document.addEventListener('dragover', (e) => e.preventDefault());
document.addEventListener('drop', async (e) => {
  e.preventDefault();
  const f = e.dataTransfer.files[0];
  if (f && /\.pdf$/i.test(f.name)) openPdf(await f.arrayBuffer(), f.name);
});
window.addEventListener('contextmenu', (e) => { if (state.edit && state.tool !== 'pan') e.preventDefault(); });
window.addEventListener('pagehide', () => { savePosition(); flushAnns(); });
window.addEventListener('beforeunload', () => { savePosition(); flushAnns(); });
document.addEventListener('visibilitychange', () => { if (document.hidden) { savePosition(); flushAnns(); } });

window.native.onOpenFile((f) => openPdf(f.data, f.name));
window.native.getInitialFile().then((f) => { if (f) openPdf(f.data, f.name); });
updateEditUI();
})();
