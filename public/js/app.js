// Solapark shade designer – the page.
import * as G from './geo.js';
import { MapView } from './map.js';
import { detectArea, areaGeom } from './detect.js';
import { layoutLot } from './layout.js';
import { PART_CELL, partCell } from './detect.js';
import { calculate, defaultAssumptions, ASSUMPTIONS, roughYield, compassName } from './calc.js';

const KEY = 'solapark.project.v1';
const PV_KEY = 'solapark.sundata.v1';
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const fmt = (x, d = 0) => Number(x).toLocaleString('en', { minimumFractionDigits: d, maximumFractionDigits: d });

// ---------------- state ----------------
const blank = () => ({
  view: { lat: 50.0755, lon: 14.4378, zoom: 13 },
  areas: [], excludes: [], A: defaultAssumptions(), currency: 'EUR',
  layers: { panels: true, spaces: true, lanes: true, posts: true, sizes: false, m2: false }, nextId: 1, chargers: [],
});
function load() {
  try {
    const s = JSON.parse(localStorage.getItem(KEY));
    if (s && Array.isArray(s.areas)) return normalise(s);
  } catch { /* fresh start */ }
  return blank();
}
function normalise(s) {
  const b = blank();
  return { ...b, ...s, A: { ...b.A, ...(s.A || {}) }, layers: { ...b.layers, ...(s.layers || {}) }, excludes: s.excludes || [], chargers: s.chargers || [] };
}
let S = load();
// only the assumptions you changed are stored, so better default numbers reach old projects too
function changedA() {
  const def = defaultAssumptions();
  return Object.fromEntries(Object.entries(S.A).filter(([k, v]) => def[k] !== v));
}
const toJSON = () => JSON.stringify({ ...S, A: changedA() }, (k, v) => (k.startsWith('_') ? undefined : v));
let saveTimer;
function save() { clearTimeout(saveTimer); saveTimer = setTimeout(() => localStorage.setItem(KEY, toJSON()), 300); }

const results = new Map(); // area id -> layout
let calcOut = null;
let rates = { EUR: 1, CZK: 24.5, USD: 1.08 }, ratesDate = 'fallback';
const sunCache = (() => { try { return JSON.parse(localStorage.getItem(PV_KEY)) || {}; } catch { return {}; } })();
const sunPending = new Set();

let tool = 'hand';
let laneDir = 'along';
let chargerType = 'ac'; // 'ac' = normal 22 kW, 'dc' = fast 150 kW
let drawing = null; // { kind: 'border'|'exclude', pts: [{lat,lon}] }
let selected = null; // { type: 'area'|'exclude', id }
let hover = null; // screen point
let busyCount = 0;

// ---------------- map ----------------
const map = new MapView($('#map'), drawOverlay);
map.setView(S.view.lat, S.view.lon, S.view.zoom);

function money(eur, precise) {
  const cur = S.currency, v = eur * (rates[cur] || 1);
  const a = Math.abs(v);
  const digits = precise ? (a < 1 ? 3 : a < 100 ? 2 : 0) : 0;
  return v.toLocaleString('en', { style: 'currency', currency: cur, currencyDisplay: 'narrowSymbol', minimumFractionDigits: digits, maximumFractionDigits: digits });
}

// affine helper: local (u, v) of an area → screen
function uvScreen(lay) {
  const at = (u, v) => { const p = lay.rot.toXY(u, v); const ll = lay.F.toLL(p.x, p.y); return map.project(ll.lat, ll.lon); };
  const o = at(0, 0), a = at(1, 0), b = at(0, 1);
  const ux = a.x - o.x, uy = a.y - o.y, vx = b.x - o.x, vy = b.y - o.y;
  return (u, v) => ({ x: o.x + u * ux + v * vx, y: o.y + u * uy + v * vy });
}
const llScreen = (p) => map.project(p.lat, p.lon);
function areaScreenPath(area) {
  return G.flatten(area.pts, true, (p) => { const s = llScreen(p); return { x: s.x, y: s.y }; }, 20);
}
function pathPoly(ctx, pts, close = true) {
  ctx.beginPath();
  pts.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
  if (close) ctx.closePath();
}
function quad(ctx, S2, u0, v0, u1, v1) {
  const a = S2(u0, v0), b = S2(u1, v0), c = S2(u1, v1), d = S2(u0, v1);
  ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.lineTo(c.x, c.y); ctx.lineTo(d.x, d.y); ctx.closePath();
}

// ---------------- drawing the overlay ----------------
function drawOverlay(ctx) {
  const pxPerM = 1 / map.metersPerPx();
  for (const area of S.areas) {
    const lay = results.get(area.id);
    const path = areaScreenPath(area);
    if (lay) {
      const S2 = uvScreen(lay);
      const s2s = new Map([[lay, S2]]);
      const S2of = (L) => { if (!s2s.has(L)) s2s.set(L, uvScreen(L)); return s2s.get(L); };
      const bb = lay.bb;
      if (S.layers.lanes) {
        ctx.save(); pathPoly(ctx, path); ctx.clip();
        // roads from the map and the empty strips of the turned parts are drawn everywhere…
        for (const c of lay.cuts) {
          const a = llScreen(lay.F.toLL(c.ax, c.ay)), b = llScreen(lay.F.toLL(c.bx, c.by));
          ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y);
          ctx.lineWidth = Math.max(2, c.w * pxPerM); ctx.lineCap = 'round';
          ctx.strokeStyle = 'rgba(30,111,217,0.30)'; ctx.stroke(); ctx.lineCap = 'butt';
        }
        for (const pl of lay.parts || []) {
          const P2 = S2of(pl);
          for (const g of pl.gaps) {
            quad(ctx, P2, g.u0, g.v0, g.u1, g.v1);
            ctx.fillStyle = 'rgba(30,111,217,0.14)'; ctx.fill();
          }
        }
        // …the main lanes stop where a part that faces another way begins
        if (lay.partCells && lay.partCells.size) {
          ctx.beginPath();
          ctx.rect(-1e4, -1e4, 3e4, 3e4);
          for (const k of lay.partCells) {
            const [i, j] = k.split(',').map(Number);
            const a = S2(i * PART_CELL, j * PART_CELL), b = S2((i + 1) * PART_CELL, j * PART_CELL), c = S2((i + 1) * PART_CELL, (j + 1) * PART_CELL), d = S2(i * PART_CELL, (j + 1) * PART_CELL);
            ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.lineTo(c.x, c.y); ctx.lineTo(d.x, d.y); ctx.closePath();
          }
          ctx.clip('evenodd');
        }
        for (const a of lay.aisles) {
          quad(ctx, S2, bb.x0 - 20, a.v - a.w / 2, bb.x1 + 20, a.v + a.w / 2);
          ctx.fillStyle = 'rgba(30,111,217,0.30)'; ctx.fill();
          const p = S2(bb.x0 - 20, a.v), q = S2(bb.x1 + 20, a.v);
          ctx.beginPath(); ctx.moveTo(p.x, p.y); ctx.lineTo(q.x, q.y);
          ctx.setLineDash([10, 8]); ctx.strokeStyle = 'rgba(255,255,255,0.85)'; ctx.lineWidth = 1.5; ctx.stroke(); ctx.setLineDash([]);
        }
        for (const c of lay.cross) {
          quad(ctx, S2, c.u - c.w / 2, bb.y0 - 20, c.u + c.w / 2, bb.y1 + 20);
          ctx.fillStyle = 'rgba(30,111,217,0.30)'; ctx.fill();
        }
        for (const g of lay.gaps) {
          quad(ctx, S2, g.u0, g.v0, g.u1, g.v1);
          ctx.fillStyle = 'rgba(30,111,217,0.14)'; ctx.fill();
          ctx.setLineDash([4, 4]); ctx.strokeStyle = 'rgba(30,111,217,0.7)'; ctx.lineWidth = 1; ctx.stroke(); ctx.setLineDash([]);
        }
        ctx.restore();
      }
      // canopies
      const pw = lay.canopies.length ? lay.canopies[0].panels.w * pxPerM : 0;
      for (const c of lay.canopies) {
        const CL = c.lay || lay, S2 = S2of(CL); // parts that face another way have their own grid
        quad(ctx, S2, c.u0, c.v0, c.u1, c.v1);
        ctx.fillStyle = c.type === 'double' ? 'rgba(46,158,91,0.42)' : 'rgba(46,158,91,0.32)';
        ctx.fill();
        if (S.layers.panels && pw >= 3) {
          const f = c.panels, seam = 0.04; // the seam is only drawn, the shingles touch
          const totW = f.cols * f.w, totH = f.rows * f.h;
          const su = c.u0 + (c.L - totW) / 2, sv = c.v0 + (c.D - totH) / 2;
          ctx.fillStyle = tool === 'charger' ? 'rgba(23,64,126,0.25)' : '#17407e'; // see-through while placing chargers
          for (let i = 0; i < f.cols; i++) for (let j = 0; j < f.rows; j++) {
            const u = su + i * f.w, v = sv + j * f.h;
            quad(ctx, S2, u, v, u + f.w - seam, v + f.h - seam); ctx.fill();
          }
        }
        if ((tool === 'charger' || S.layers.spaces) && pxPerM > 2) {
          // parking spaces (the same ones the charger snaps to)
          const L = stallLines(c), n = L.us.length;
          ctx.save(); quad(ctx, S2, c.u0, c.v0, c.u1, c.v1); ctx.clip(); // tilted lines stay inside the canopy
          // while placing chargers: light = a charger fits there
          if (tool === 'charger') for (const row of rowsOfCanopy(CL, c)) {
            const vr = (row.v0 + row.v1) / 2;
            for (let k = 0; k + 1 < n; k++) {
              if (!frontFree(CL, row, (lineU(L, k, vr) + lineU(L, k + 1, vr)) / 2)) continue;
              const pts = [[lineU(L, k, row.v0), row.v0], [lineU(L, k + 1, row.v0), row.v0], [lineU(L, k + 1, row.v1), row.v1], [lineU(L, k, row.v1), row.v1]].map(([u, v]) => S2(u, v));
              pathPoly(ctx, pts); ctx.fillStyle = 'rgba(255,255,255,0.22)'; ctx.fill();
            }
          }
          ctx.beginPath();
          for (let k = 0; k < n; k++) { const a = S2(lineU(L, k, c.v0), c.v0), b = S2(lineU(L, k, c.v1), c.v1); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); }
          if (c.type === 'double') {
            const m = (c.v0 + c.v1) / 2, a = S2(lineU(L, 0, m), m), b = S2(lineU(L, n - 1, m), m);
            ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y);
          }
          ctx.lineWidth = 1.5; ctx.strokeStyle = L.found ? 'rgba(255,255,255,0.95)' : 'rgba(255,255,255,0.55)';
          ctx.stroke();
          ctx.restore();
        }
        quad(ctx, S2, c.u0, c.v0, c.u1, c.v1);
        ctx.lineWidth = 1.6; ctx.strokeStyle = '#2e9e5b'; ctx.stroke();
        if (S.layers.posts && pxPerM > 2.5) {
          for (const p of c.posts) {
            const s = S2(p.u, p.v);
            ctx.beginPath(); ctx.arc(s.x, s.y, Math.max(2.5, 0.25 * pxPerM), 0, 7);
            ctx.fillStyle = '#fff'; ctx.fill(); ctx.lineWidth = 1.5; ctx.strokeStyle = '#1d2733'; ctx.stroke();
          }
        }
      }
    }
    const isSel = selected && selected.type === 'area' && selected.id === area.id;
    pathPoly(ctx, path);
    if (isSel) { ctx.lineWidth = 5; ctx.strokeStyle = 'rgba(255,255,255,0.7)'; ctx.stroke(); }
    ctx.lineWidth = 2.5; ctx.strokeStyle = '#2e9e5b'; ctx.stroke();
  }
  // no-shade zones (on top, so they're easy to see)
  for (const e of S.excludes) {
    const pts = e.pts.map(llScreen);
    pathPoly(ctx, pts);
    ctx.fillStyle = 'rgba(214,69,69,0.30)'; ctx.fill();
    ctx.setLineDash([6, 4]); ctx.lineWidth = 2; ctx.strokeStyle = '#d64545'; ctx.stroke(); ctx.setLineDash([]);
  }
  // EV chargers: red square outlines (fast ones get a lightning bolt)
  for (const c of S.chargers) drawCharger(ctx, c, pxPerM);
  if (S.layers.sizes || S.layers.m2) drawMeasures(ctx, pxPerM);
  // edit handles
  if (selected && tool === 'hand') {
    for (const h of handles()) {
      ctx.beginPath();
      if (h.kind === 'vertex') {
        ctx.rect(h.x - 5, h.y - 5, 10, 10); ctx.fillStyle = '#fff'; ctx.fill();
        ctx.lineWidth = 2; ctx.strokeStyle = h.ex ? '#d64545' : '#2e9e5b'; ctx.stroke();
      } else {
        if (h.curved) {
          ctx.save(); ctx.setLineDash([3, 3]); ctx.lineWidth = 1; ctx.strokeStyle = 'rgba(255,255,255,0.8)';
          ctx.beginPath(); ctx.moveTo(h.a.x, h.a.y); ctx.lineTo(h.ctrl.x, h.ctrl.y); ctx.lineTo(h.b.x, h.b.y); ctx.stroke(); ctx.restore();
          ctx.beginPath();
        }
        ctx.arc(h.x, h.y, 4.5, 0, 7);
        ctx.fillStyle = h.curved ? '#1e6fd9' : 'rgba(255,255,255,0.9)'; ctx.fill();
        ctx.lineWidth = 1.5; ctx.strokeStyle = '#1e6fd9'; ctx.stroke();
      }
    }
  }
  // the shape being drawn
  if (drawing) {
    const pts = drawing.pts.map(llScreen);
    const col = drawing.kind === 'exclude' ? '#d64545' : '#f5b82e';
    if (pts.length) {
      pathPoly(ctx, hover ? [...pts, hover] : pts, false);
      ctx.lineWidth = 2.5; ctx.strokeStyle = col; ctx.stroke();
      pts.forEach((p, i) => {
        ctx.beginPath(); ctx.arc(p.x, p.y, i === 0 && pts.length >= 3 ? 7 : 4.5, 0, 7);
        ctx.fillStyle = i === 0 ? col : '#fff'; ctx.fill(); ctx.lineWidth = 2; ctx.strokeStyle = col; ctx.stroke();
      });
    }
  }
}

// ---------------- measurements ----------------
// "Measurements" writes how long things are, "m² in the middle" writes their area.
// The most important labels go first; a label that would cover another one is left out
// until you zoom in and there's room for it.
function drawMeasures(ctx, pxPerM) {
  const { sizes, m2 } = S.layers;
  const taken = [];
  ctx.save();
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  // spots = places to try, best one first
  const label = (spots, lines, color, size = 11.5) => {
    ctx.font = `600 ${size}px "Segoe UI", system-ui, sans-serif`;
    const w = Math.max(...lines.map((t) => ctx.measureText(t).width)) + 10, lh = size + 3, h = lines.length * lh + 4;
    for (const p of spots) {
      const x = p.x - w / 2, y = p.y - h / 2;
      if (taken.some((t) => x < t.x + t.w + 2 && x + w + 2 > t.x && y < t.y + t.h + 2 && y + h + 2 > t.y)) continue;
      taken.push({ x, y, w, h });
      ctx.beginPath(); ctx.rect(x, y, w, h);
      ctx.fillStyle = 'rgba(255,255,255,0.94)'; ctx.fill();
      ctx.lineWidth = 1.2; ctx.strokeStyle = color; ctx.stroke();
      ctx.fillStyle = '#1d2733';
      lines.forEach((t, i) => ctx.fillText(t, p.x, y + 2 + (i + 0.5) * lh));
      return;
    }
  };
  const m = (x) => fmt(x, 1) + ' m', sq = (x) => fmt(x) + ' m²';
  // the length of every side of a shape, written just outside it (curved sides along the curve)
  const sides = (pts, color) => {
    const F = G.frame(pts[0]);
    const outline = G.flatten(pts, true, llScreen);
    pts.forEach((p, i) => {
      const line = G.flatten([p, pts[(i + 1) % pts.length]], false, (q) => F.toXY(q.lat, q.lon));
      let len = 0;
      for (let k = 1; k < line.length; k++) len += Math.hypot(line[k].x - line[k - 1].x, line[k].y - line[k - 1].y);
      if (len * pxPerM < 30) return;
      const a = llScreen(p), b = llScreen(pts[(i + 1) % pts.length]);
      const mid = p.c ? G.curveMid(a, llScreen(p.c), b) : { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      const d = Math.hypot(b.x - a.x, b.y - a.y) || 1;
      let nx = -(b.y - a.y) / d, ny = (b.x - a.x) / d;
      if (G.pointInPoly(mid.x + nx * 4, mid.y + ny * 4, outline)) { nx = -nx; ny = -ny; }
      const off = 14 + 16 * Math.abs(nx); // labels are wide, so upright sides need more distance
      label([{ x: mid.x + nx * off, y: mid.y + ny * off }], [m(len)], color);
    });
  };
  const middle = (pts) => { // centre of gravity, so the label sits in the middle of odd shapes too
    let A = 0, x = 0, y = 0;
    pts.forEach((p, i) => {
      const q = pts[(i + 1) % pts.length], f = p.x * q.y - q.x * p.y;
      A += f; x += (p.x + q.x) * f; y += (p.y + q.y) * f;
    });
    return Math.abs(A) < 1e-6 ? pts[0] : { x: x / (3 * A), y: y / (3 * A) };
  };

  for (const area of S.areas) {
    const lay = results.get(area.id);
    if (lay && m2) label([middle(areaScreenPath(area))], [sq(lay.areaM2)], '#237a46', 15);
    if (sizes) sides(area.pts, '#2e9e5b');
  }
  for (const e of S.excludes) {
    const F = G.frame(e.pts[0]);
    if (m2) label([middle(e.pts.map(llScreen))], [sq(G.polyArea(e.pts.map((p) => F.toXY(p.lat, p.lon))))], '#d64545');
    if (sizes) sides(e.pts, '#d64545');
  }
  for (const area of S.areas) {
    const lay = results.get(area.id);
    if (!lay || !S.layers.lanes) continue;
    const S2 = uvScreen(lay), bb = lay.bb;
    // the longest piece of a lane that is inside the border and not in a turned part
    const lane = (from, to, at, w) => {
      let best = null, start = null;
      for (let t = from; t <= to + 0.5; t += 0.5) {
        const p = at(t);
        const ok = t <= to && G.pointInPoly(p.u, p.v, lay.pUV) &&
          !(lay.partCells && lay.partCells.has(partCell(p.u, p.v)));
        if (ok && start === null) start = t;
        if (!ok && start !== null) { if (!best || t - start > best.len) best = { start, len: t - start }; start = null; }
      }
      if (!best || best.len < 3) return;
      const lines = [];
      if (sizes) lines.push(`${fmt(best.len, 1)} × ${m(w)}`);
      if (m2) lines.push(sq(best.len * w));
      label([0.5, 0.3, 0.7, 0.15, 0.85].map((f) => { const p = at(best.start + f * best.len); return S2(p.u, p.v); }), lines, '#1e6fd9');
    };
    for (const a of lay.aisles) lane(bb.x0, bb.x1, (t) => ({ u: t, v: a.v }), a.w);
    for (const c of lay.cross) lane(bb.y0, bb.y1, (t) => ({ u: c.u, v: t }), c.w);
  }
  for (const area of S.areas) {
    const lay = results.get(area.id);
    if (!lay) continue;
    const frames = new Map();
    for (const c of [...lay.canopies].sort((a, b) => b.L * b.D - a.L * a.D)) {
      if (c.L * pxPerM < 22) continue;
      const CL = c.lay || lay;
      if (!frames.has(CL)) frames.set(CL, uvScreen(CL));
      const S2 = frames.get(CL), lines = [];
      if (sizes) lines.push(`${fmt(c.L, 1)} × ${m(c.D)}`);
      if (m2) lines.push(sq(c.L * c.D));
      label([0.5, 0.25, 0.75].map((f) => S2(c.u0 + f * c.L, (c.v0 + c.v1) / 2)), lines, '#17407e');
    }
  }
  ctx.restore();
}

// ---------------- handles (edit points) ----------------
function handles() {
  const out = [];
  if (!selected) return out;
  if (selected.type === 'area') {
    const area = S.areas.find((a) => a.id === selected.id);
    if (!area) return out;
    const n = area.pts.length;
    area.pts.forEach((p, i) => {
      const a = llScreen(p), b = llScreen(area.pts[(i + 1) % n]);
      out.push({ kind: 'vertex', i, x: a.x, y: a.y, owner: area });
      if (p.c) {
        const c = llScreen(p.c), m = G.curveMid(a, c, b);
        out.push({ kind: 'seg', i, x: m.x, y: m.y, curved: true, a, b, ctrl: c, owner: area });
      } else out.push({ kind: 'seg', i, x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, curved: false, a, b, owner: area });
    });
  } else {
    const ex = S.excludes.find((e) => e.id === selected.id);
    if (!ex) return out;
    const n = ex.pts.length;
    ex.pts.forEach((p, i) => {
      const a = llScreen(p), b = llScreen(ex.pts[(i + 1) % n]);
      out.push({ kind: 'vertex', i, x: a.x, y: a.y, owner: ex, ex: true });
      out.push({ kind: 'seg', i, x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, curved: false, a, b, owner: ex, ex: true });
    });
  }
  return out;
}
const touchy = () => matchMedia('(pointer: coarse)').matches;
function hitHandle(x, y) {
  const r = touchy() ? 16 : 9;
  let best = null, bd = r;
  for (const h of handles()) {
    const d = Math.hypot(h.x - x, h.y - y);
    if (d <= bd + (h.kind === 'vertex' ? 1 : 0)) { bd = d; best = h; }
  }
  return best;
}
function hitShape(x, y) {
  const ll = map.unproject(x, y);
  for (const e of [...S.excludes].reverse()) {
    const F = G.frame(e.pts[0]);
    const p = F.toXY(ll.lat, ll.lon);
    if (G.pointInPoly(p.x, p.y, e.pts.map((q) => F.toXY(q.lat, q.lon)))) return { type: 'exclude', id: e.id };
  }
  for (const a of [...S.areas].reverse()) {
    const { F, poly } = areaGeom(a);
    const p = F.toXY(ll.lat, ll.lon);
    if (G.pointInPoly(p.x, p.y, poly)) return { type: 'area', id: a.id };
  }
  return null;
}

// ---------------- pointer input ----------------
const cv = $('#map');
const pointers = new Map();
let gesture = null;
const pos = (e) => { const r = cv.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };

cv.addEventListener('pointerdown', (e) => {
  cv.setPointerCapture(e.pointerId);
  const p = pos(e);
  pointers.set(e.pointerId, p);
  if (pointers.size === 2) {
    const [a, b] = [...pointers.values()];
    gesture = { kind: 'pinch', d0: Math.hypot(a.x - b.x, a.y - b.y), z0: map.zoom, mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } };
    return;
  }
  if (pointers.size > 2) return;
  let h = null;
  if (tool === 'hand' && selected) h = hitHandle(p.x, p.y);
  gesture = { kind: h ? 'handle' : 'pan', h, start: p, last: p, moved: false, t: Date.now() };
});
cv.addEventListener('pointermove', (e) => {
  const p = pos(e);
  hover = drawing ? p : null;
  if (!pointers.has(e.pointerId)) { if (drawing) map.redraw(); setCursor(p); return; }
  pointers.set(e.pointerId, p);
  if (!gesture) return;
  if (gesture.kind === 'pinch' && pointers.size === 2) {
    const [a, b] = [...pointers.values()];
    const d = Math.hypot(a.x - b.x, a.y - b.y);
    const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    map.panBy(mid.x - gesture.mid.x, mid.y - gesture.mid.y);
    gesture.mid = mid;
    map.zoomAt(mid.x, mid.y, gesture.z0 + Math.log2(d / gesture.d0));
    return;
  }
  if (Math.hypot(p.x - gesture.start.x, p.y - gesture.start.y) > 4) gesture.moved = true;
  if (gesture.kind === 'pan') {
    if (gesture.moved) { map.panBy(p.x - gesture.last.x, p.y - gesture.last.y); }
  } else if (gesture.kind === 'handle' && gesture.moved) {
    dragHandle(gesture.h, p);
    map.redraw();
  }
  gesture.last = p;
});
function endPointer(e) {
  const p = pos(e);
  pointers.delete(e.pointerId);
  const g = gesture;
  if (!g) return;
  if (g.kind === 'pinch') { if (pointers.size === 0) gesture = null; saveView(); return; }
  gesture = null;
  if (g.kind === 'handle') {
    if (g.moved) changed(g.h.owner);
    else if (Date.now() - (lastTap.t || 0) < 350 && lastTap.h && lastTap.h.kind === g.h.kind && lastTap.h.i === g.h.i) { handleDouble(g.h); lastTap = {}; return; }
    lastTap = { t: Date.now(), h: g.h };
    return;
  }
  if (!g.moved) click(p);
  saveView();
}
let lastTap = {};
cv.addEventListener('pointerup', endPointer);
cv.addEventListener('pointercancel', (e) => { pointers.delete(e.pointerId); gesture = null; });
cv.addEventListener('pointerleave', () => { if (drawing) { hover = null; map.redraw(); } });
cv.addEventListener('wheel', (e) => {
  e.preventDefault();
  const p = pos(e);
  const k = e.deltaMode === 1 ? 0.05 : 0.0022;
  map.zoomAt(p.x, p.y, map.zoom - e.deltaY * k);
  saveView();
}, { passive: false });
cv.addEventListener('dblclick', (e) => {
  e.preventDefault();
  if (drawing && drawing.pts.length >= 3) finishDrawing();
});

function setCursor(p) {
  if (tool === 'hand') cv.style.cursor = selected && hitHandle(p.x, p.y) ? 'pointer' : 'grab';
  else cv.style.cursor = 'crosshair';
}
let viewTimer;
function saveView() {
  clearTimeout(viewTimer);
  viewTimer = setTimeout(() => { S.view = { lat: map.lat, lon: map.lon, zoom: map.zoom }; save(); }, 400);
}

function click(p) {
  if (tool === 'border' || tool === 'exclude') {
    if (!drawing) drawing = { kind: tool, pts: [] };
    const first = drawing.pts[0] && llScreen(drawing.pts[0]);
    if (first && drawing.pts.length >= 3 && Math.hypot(first.x - p.x, first.y - p.y) < (touchy() ? 18 : 11)) return finishDrawing();
    // ignore the second click of a double-click
    const last = drawing.pts[drawing.pts.length - 1] && llScreen(drawing.pts[drawing.pts.length - 1]);
    if (last && Math.hypot(last.x - p.x, last.y - p.y) < 3) return;
    drawing.pts.push(map.unproject(p.x, p.y));
    updateDrawbar(); map.redraw();
    return;
  }
  if (tool === 'lane') return laneClick(p);
  if (tool === 'charger') return chargerClick(p);
  // hand: select
  selected = hitShape(p.x, p.y);
  renderAreas(); map.redraw();
}

function dragHandle(h, p) {
  const ll = map.unproject(p.x, p.y);
  const pts = h.owner.pts;
  if (h.kind === 'vertex') { pts[h.i].lat = ll.lat; pts[h.i].lon = ll.lon; return; }
  if (h.ex) return; // no curves for no-shade zones (double-click adds a corner)
  const a = pts[h.i], b = pts[(h.i + 1) % pts.length];
  const c = G.ctrlFromMid({ x: a.lon, y: a.lat }, { x: ll.lon, y: ll.lat }, { x: b.lon, y: b.lat });
  a.c = { lat: c.y, lon: c.x };
}
function handleDouble(h) {
  const pts = h.owner.pts;
  if (h.kind === 'vertex') {
    if (pts.length > 3) pts.splice(h.i, 1);
  } else if (h.curved) {
    delete pts[h.i].c;
  } else {
    const ll = map.unproject(h.x, h.y);
    pts.splice(h.i + 1, 0, { lat: ll.lat, lon: ll.lon });
  }
  changed(h.owner);
}

function laneClick(p) {
  const hit = hitShape(p.x, p.y);
  if (!hit || hit.type !== 'area') return toast('Click inside a parking lot border to add a lane.');
  const area = S.areas.find((a) => a.id === hit.id);
  const ll = map.unproject(p.x, p.y);
  const { F } = areaGeom(area);
  const xy = F.toXY(ll.lat, ll.lon);
  // a crossing road piece from OpenStreetMap?
  const ci = (area.cuts || []).findIndex((c) => G.distToSeg(xy.x, xy.y, c.ax, c.ay, c.bx, c.by) < c.w / 2);
  if (ci >= 0) { area.cuts.splice(ci, 1); selected = hit; return changed(area); }
  const r = G.rotator(area.angle).toUV(xy.x, xy.y);
  if (laneDir === 'across') {
    const i = area.cross.findIndex((c) => Math.abs(c.u - r.u) < c.w / 2);
    if (i >= 0) area.cross.splice(i, 1);
    else area.cross.push({ u: +r.u.toFixed(2), w: area.aisleW || 6 });
  } else {
    const i = area.aisles.findIndex((a) => Math.abs(a.v - r.v) < a.w / 2);
    if (i >= 0) area.aisles.splice(i, 1);
    else { area.aisles.push({ v: +r.v.toFixed(2), w: area.aisleW || 6, src: 'you' }); area.aisles.sort((a, b) => a.v - b.v); }
  }
  selected = hit;
  changed(area);
}

// ---------------- EV chargers ----------------
const CHARGER_SIZE = 1.4; // metres: the red square inside a 2.5 m wide space

function drawCharger(ctx, c, pxPerM) {
  const F = G.frame(c), R = G.rotator(c.angle || 0);
  const h = CHARGER_SIZE / 2;
  const at = (u, v) => { const q = R.toXY(u, v); return llScreen(F.toLL(q.x, q.y)); };
  const centre = llScreen(c);
  let pts = [at(-h, -h), at(h, -h), at(h, h), at(-h, h)];
  const sidePx = CHARGER_SIZE * pxPerM;
  if (sidePx < 7) { // zoomed far out: keep them visible
    const k = 7 / sidePx;
    pts = pts.map((p) => ({ x: centre.x + (p.x - centre.x) * k, y: centre.y + (p.y - centre.y) * k }));
  }
  pathPoly(ctx, pts);
  ctx.lineWidth = 5; ctx.strokeStyle = 'rgba(255,255,255,0.85)'; ctx.stroke();
  ctx.lineWidth = 2.5; ctx.strokeStyle = '#e02424'; ctx.stroke();
  if (c.type === 'dc') {
    const s = Math.max(7, sidePx) / 2;
    const bolt = [[0.15, -0.65], [-0.3, 0.08], [0, 0.08], [-0.15, 0.65], [0.3, -0.08], [0, -0.08]];
    ctx.beginPath();
    bolt.forEach(([x, y], i) => (i ? ctx.lineTo(centre.x + x * s, centre.y + y * s) : ctx.moveTo(centre.x + x * s, centre.y + y * s)));
    ctx.closePath(); ctx.fillStyle = '#e02424'; ctx.fill();
  }
}

// space lines along a canopy: the painted lines found in the photo (maybe tilted), or an even grid.
// Line k crosses the middle of the canopy (v = vc) at us[k] and leans t metres along per metre across.
function stallLines(c) {
  if (c.grid && c.grid.found) {
    const { W, ph, t, vc } = c.grid;
    const us = [];
    for (let u = ph + Math.ceil((c.u0 - ph) / W - 1e-6) * W; u <= c.u1 + 1e-6; u += W) us.push(u);
    if (us.length >= 2) return { us, t, vc, found: true, tilt: c.grid.tilt };
  }
  const W = S.A.stallW, n = Math.max(1, Math.floor(c.L / W)), off = (c.L - n * W) / 2;
  const us = [];
  for (let k = 0; k <= n; k++) us.push(c.u0 + off + k * W);
  return { us, t: 0, vc: (c.v0 + c.v1) / 2, found: false, tilt: 0 };
}
const lineU = (L, k, v) => L.us[k] + (v - L.vc) * L.t;
const rowsOfCanopy = (lay, c) => lay.rows.filter((r) => (r.v0 + r.v1) / 2 > c.v0 && (r.v0 + r.v1) / 2 < c.v1);

// A charger stands at the front of a space (the end away from the driving lane).
// It only fits if no other parking space is right there, nose to nose.
function frontFree(lay, row, u) {
  const k = Math.floor((u - lay.uStart) / lay.step);
  const sides = row.side === 1 ? [1] : row.side === -1 ? [-1] : [1, -1];
  for (const s of sides) {
    const other = lay.rows.find((r2) => r2 !== row && (s > 0 ? Math.abs(r2.v0 - row.v1) < 0.3 : Math.abs(r2.v1 - row.v0) < 0.3));
    if (other && other.ok && other.ok[k]) return false;
  }
  return true;
}

function chargerClick(p) {
  const pxPerM = 1 / map.metersPerPx();
  // clicking a charger removes it
  const hitR = Math.max(10, 1.2 * pxPerM);
  const i = S.chargers.findIndex((c) => { const s = llScreen(c); return Math.hypot(s.x - p.x, s.y - p.y) < hitR; });
  if (i >= 0) { S.chargers.splice(i, 1); return recompute(); }

  const hit = hitShape(p.x, p.y);
  if (!hit || hit.type !== 'area') return toast('Click a parking space inside a lot.');
  const area = S.areas.find((a) => a.id === hit.id);
  const lay = results.get(area.id);
  if (!lay) return;
  const ll = map.unproject(p.x, p.y);
  const xy = lay.F.toXY(ll.lat, ll.lon);
  // which grid: a part that faces another way, if one of its canopies is under the click
  let L = lay, r = lay.rot.toUV(xy.x, xy.y);
  for (const pl of lay.parts || []) {
    const rr = pl.rot.toUV(xy.x, xy.y);
    if (pl.canopies.some((c) => rr.u >= c.u0 && rr.u <= c.u1 && rr.v >= c.v0 && rr.v <= c.v1)) { L = pl; r = rr; break; }
  }
  const W = S.A.stallW;
  const row = L.rows.find((rw) => r.v >= rw.v0 && r.v <= rw.v1);
  if (!row) return toast('That looks like a driving lane: click a parking space.');
  let u = null, tilt = 0;
  const vr = (row.v0 + row.v1) / 2;
  // 1. under a canopy: snap between its space lines (painted lines from the photo if found)
  const can = lay.canopies.find((c) => (c.lay || lay) === L && r.u >= c.u0 && r.u <= c.u1 && r.v >= c.v0 && r.v <= c.v1);
  if (can) {
    const L = stallLines(can), n = L.us.length;
    let k = 0;
    while (k + 2 < n && r.u >= lineU(L, k + 1, r.v)) k++; // the space the click is in
    u = (lineU(L, k, vr) + lineU(L, k + 1, vr)) / 2; // its middle, at the middle of the row
    tilt = L.tilt;
  } else {
    // 2. a parking row without a canopy: even grid
    u = (Math.floor(r.u / W) + 0.5) * W;
  }
  if (!frontFree(L, row, u)) {
    return toast('No room for a charger: another parking space is right in front of this one. Try a lit-up space.');
  }
  const spot = { u, v: vr };
  const q = L.rot.toXY(spot.u, spot.v);
  const sll = lay.F.toLL(q.x, q.y);
  const F = G.frame(sll);
  if (S.chargers.some((c) => { const d = F.toXY(c.lat, c.lon); return Math.hypot(d.x, d.y) < 1; })) return toast('There is already a charger there.');
  S.chargers.push({ id: S.nextId++, lat: sll.lat, lon: sll.lon, angle: (L.part ? L.part.angle : area.angle) - tilt, type: chargerType, area: area.id });
  selected = { type: 'area', id: area.id };
  recompute();
}

// ---------------- drawing shapes ----------------
function finishDrawing() {
  if (!drawing || drawing.pts.length < 3) return;
  const pts = drawing.pts;
  const kind = drawing.kind;
  drawing = null; hover = null;
  updateDrawbar();
  if (kind === 'exclude') {
    const ex = { id: S.nextId++, pts };
    S.excludes.push(ex);
    selected = { type: 'exclude', id: ex.id };
    setTool('hand');
    recompute();
    return;
  }
  const area = {
    id: S.nextId++, name: 'Parking lot ' + (S.areas.length + 1), o: G.centroidLL(pts), pts,
    angle: 0, d: 5, aisleW: 6, aisles: [], cross: [], cuts: [], gapsOn: true, det: null,
  };
  S.areas.push(area);
  selected = { type: 'area', id: area.id };
  setTool('hand');
  runDetect(area);
}
function updateDrawbar() {
  $('#drawbar').hidden = !drawing || !drawing.pts.length;
  $('#finishDraw').disabled = !drawing || drawing.pts.length < 3;
}
$('#undoPt').onclick = () => { if (drawing) { drawing.pts.pop(); updateDrawbar(); map.redraw(); } };
$('#cancelDraw').onclick = () => { drawing = null; updateDrawbar(); map.redraw(); };
$('#finishDraw').onclick = finishDrawing;

// ---------------- tools ----------------
const HINTS = {
  hand: 'Drag to move the map · scroll or pinch to zoom · click a lot to select it. ' +
    'Drag the <b>square points</b> to move corners, drag the <b>round dots</b> to bend a side into a curve. ' +
    'Double-click a round dot to add a corner (or straighten a curve), double-click a corner to remove it.',
  border: 'Click around the edge of the parking lot to place corners. Click the <b>first point</b> (or Finish / Enter) to close it. ' +
    'Backspace removes the last point. You can bend the sides afterwards.',
  lane: 'Click on a lot to <b>add</b> a driving lane, click a blue lane to <b>remove</b> it.',
  charger: 'Click a parking space to put a charger in the <b>middle</b> of it. Click a charger to remove it.',
  exclude: 'Draw around things that can\'t get a shade: trees, entrances, buildings, petrol pumps. Same as drawing a border.',
};
function setTool(t) {
  tool = t;
  if (t !== 'border' && t !== 'exclude') { drawing = null; updateDrawbar(); }
  else if (drawing && drawing.kind !== t) { drawing = null; updateDrawbar(); }
  document.querySelectorAll('#tools button').forEach((b) => b.classList.toggle('on', b.dataset.tool === t));
  let h = HINTS[t];
  if (t === 'lane') h += ` <span class="seg"><button data-dir="along" class="${laneDir === 'along' ? 'on' : ''}">Along the rows</button><button data-dir="across" class="${laneDir === 'across' ? 'on' : ''}">Across the rows</button></span>`;
  if (t === 'charger') h += ` <span class="seg"><button data-ct="ac" class="${chargerType === 'ac' ? 'on' : ''}">Normal 22 kW</button><button data-ct="dc" class="${chargerType === 'dc' ? 'on' : ''}">Fast 150 kW ⚡</button></span>`;
  $('#hint').innerHTML = h;
  $('#hint').querySelectorAll('[data-dir]').forEach((b) => (b.onclick = () => { laneDir = b.dataset.dir; setTool('lane'); }));
  $('#hint').querySelectorAll('[data-ct]').forEach((b) => (b.onclick = () => { chargerType = b.dataset.ct; setTool('charger'); }));
  cv.style.cursor = t === 'hand' ? 'grab' : 'crosshair';
  map.redraw();
}
document.querySelectorAll('#tools button').forEach((b) => (b.onclick = () => setTool(b.dataset.tool)));

document.addEventListener('keydown', (e) => {
  if (e.target.matches('input, select, textarea')) return;
  if (e.key === 'Enter' && drawing) finishDrawing();
  else if (e.key === 'Escape') { if (drawing) { drawing = null; updateDrawbar(); map.redraw(); } else setTool('hand'); }
  else if (e.key === 'Backspace' && drawing) { e.preventDefault(); drawing.pts.pop(); updateDrawbar(); map.redraw(); }
  else if ((e.key === 'Delete') && selected && !drawing) deleteSelected();
  else if (e.key === 'h' || e.key === 'H') setTool('hand');
  else if (e.key === 'b' || e.key === 'B') setTool('border');
  else if (e.key === 'l' || e.key === 'L') setTool('lane');
  else if (e.key === 'x' || e.key === 'X') setTool('exclude');
  else if (e.key === 'c' || e.key === 'C') setTool('charger');
});
function deleteSelected() {
  if (!selected) return;
  if (selected.type === 'area') {
    S.areas = S.areas.filter((a) => a.id !== selected.id);
    S.chargers = S.chargers.filter((c) => c.area !== selected.id); // its chargers go with it
    results.delete(selected.id);
  }
  else S.excludes = S.excludes.filter((e) => e.id !== selected.id);
  selected = null;
  recompute();
}

// layer toggles
document.querySelectorAll('[data-layer]').forEach((c) => {
  c.checked = !!S.layers[c.dataset.layer];
  c.onchange = () => { S.layers[c.dataset.layer] = c.checked; save(); map.redraw(); };
});

// ---------------- busy / toast ----------------
function busy(on, text) {
  busyCount += on ? 1 : -1;
  if (text) $('#busyText').textContent = text;
  $('#busy').hidden = busyCount <= 0;
}
let toastTimer;
function toast(t) {
  $('#busyText').textContent = t;
  $('#busy').querySelector('.spin').style.display = 'none';
  $('#busy').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('#busy').querySelector('.spin').style.display = ''; if (busyCount <= 0) $('#busy').hidden = true; }, 2600);
}

// ---------------- detection, layout, energy, maths ----------------
async function runDetect(area) {
  busy(true, 'Finding the driving lanes…');
  try {
    await detectArea(area, (msg) => { $('#busyText').textContent = msg.split(':')[0] + '…'; });
  } catch (e) {
    console.error(e);
    toast('Lane detection failed: ' + e.message);
  } finally {
    busy(false);
  }
  recompute();
}

function changed(owner) {
  if (owner && owner.o && owner.pts) {
    // keep the area's own frame; nothing else needed
  }
  recompute();
}

function recompute() {
  for (const area of S.areas) {
    try { results.set(area.id, layoutLot(area, S.excludes, S.A)); } catch (e) { console.error(e); }
  }
  // middle of everything = where the main switchboard goes (for the AC cable estimate)
  const centres = [];
  for (const area of S.areas) {
    const lay = results.get(area.id); if (!lay) continue;
    for (const c of lay.canopies) {
      const p = (c.lay || lay).rot.toXY((c.u0 + c.u1) / 2, (c.v0 + c.v1) / 2);
      c.ll = lay.F.toLL(p.x, p.y);
      centres.push(c.ll);
    }
  }
  if (centres.length) {
    const hub = G.centroidLL(centres);
    const F = G.frame(hub);
    for (const area of S.areas) {
      const lay = results.get(area.id); if (!lay) continue;
      for (const c of lay.canopies) { const p = F.toXY(c.ll.lat, c.ll.lon); c.hubDist = Math.hypot(p.x, p.y); }
    }
  }
  for (const area of S.areas) needSun(area);
  save();
  renderAll();
}

function sunKey(area) {
  const lay = results.get(area.id);
  const aspect = lay ? Math.round(lay.aspect / 5) * 5 : 0;
  return `${area.o.lat.toFixed(2)},${area.o.lon.toFixed(2)},${S.A.tilt},${aspect},${S.A.loss}`;
}
function sunFor(area) {
  const k = sunKey(area);
  if (sunCache[k]) return sunCache[k];
  return null;
}
async function needSun(area) {
  const k = sunKey(area);
  if (sunCache[k] || sunPending.has(k)) return;
  sunPending.add(k);
  const [lat, lon, tilt, aspect, loss] = k.split(',');
  try {
    const r = await fetch(`api/pvgis?lat=${lat}&lon=${lon}&angle=${tilt}&aspect=${aspect}&loss=${loss}`);
    const j = await r.json();
    if (!r.ok) throw new Error(j.error);
    sunCache[k] = { yearly: j.yearly, source: `${j.source} sun data for ${lat}, ${lon}`, monthly: j.monthly };
  } catch (e) {
    sunCache[k] = { yearly: roughYield(+lat), rough: true, source: 'rough guess (' + e.message + ')', temp: true };
  }
  sunPending.delete(k);
  try {
    const keep = Object.fromEntries(Object.entries(sunCache).filter(([, v]) => !v.temp));
    localStorage.setItem(PV_KEY, JSON.stringify(keep));
  } catch { /* storage full: fine */ }
  renderPanel();
}

// ---------------- panel ----------------
function renderAll() { renderPanel(); map.redraw(); }

function renderPanel() {
  const items = S.areas.filter((a) => results.has(a.id)).map((a) => ({ area: a, name: a.name, lay: results.get(a.id), energy: sunFor(a) }));
  calcOut = calculate(items, S.A, money, S.chargers, rates.CZK || 24.5);
  renderTotals();
  renderAreas();
  renderSteps();
  renderDetection();
}

function renderTotals() {
  const t = calcOut.totals;
  if (!S.areas.length) {
    $('#totals').innerHTML = '';
    return;
  }
  const tiles = [
    ['green', fmt(t.spaces), 'parking spaces shaded'],
    ['', fmt(t.panels), 'solar shingles'],
    ['blue', fmt(t.kWp, 0) + ' kWp', 'peak power'],
    ['blue', fmt(t.kWh / 1000, 0) + ' MWh', 'energy per year'],
    ['', money(t.solarTotal), 'cost of the shades'],
    ['green', Number.isFinite(t.payback) ? fmt(t.payback, 1) + ' yrs' : '—', 'pays for itself in'],
  ];
  $('#totals').innerHTML = tiles.map(([c, v, l]) => `<div class="tile ${c}"><div class="v">${esc(v)}</div><div class="l">${l}</div></div>`).join('');
}

function renderAreas() {
  const box = $('#areas');
  if (!S.areas.length) {
    box.innerHTML = `<div class="empty"><b>How to start</b><br>1. Search the address of a parking lot (top bar) and zoom in.<br>
      2. Pick <b>Draw border</b> and click around the edge of the lot. Click the first point to close it.<br>
      3. Solapark finds the driving lanes, places the shades and works out panels, steel, concrete, energy and cost.<br>
      4. Fix anything with <b>Lanes</b> or <b>No-shade zone</b>, or change the numbers in <i>Assumptions</i>.</div>`;
    return;
  }
  // keep focus if the user is typing in a name field
  const active = document.activeElement;
  if (active && box.contains(active) && active.matches('input')) return;
  box.innerHTML = S.areas.map((a) => {
    const lay = results.get(a.id);
    const cans = lay ? lay.canopies : [];
    const panels = cans.reduce((s, c) => s + c.panels.n, 0);
    const conf = a.det ? a.det.confidence : null;
    const badge = !a.det ? '<span class="badge">lanes not searched yet</span>'
      : conf < 0.25 ? `<span class="badge low">check the lanes (confidence ${fmt(conf * 100)}%)</span>`
        : `<span class="badge ok">lanes found from ${esc(a.det.from)} · ${fmt(conf * 100)}%</span>`;
    const sel = selected && selected.type === 'area' && selected.id === a.id;
    return `<div class="area ${sel ? 'sel' : ''}" data-id="${a.id}">
      <div class="head"><input type="text" value="${esc(a.name)}" data-k="name" aria-label="Name">
        <button class="ghost small" data-act="zoom">Zoom to</button></div>
      <div class="facts">${lay ? fmt(lay.areaM2) : '…'} m² · ${cans.length} canopies · ${fmt(panels)} shingles · roof faces ${lay ? compassName(lay.facing) : '…'}</div>
      <div>${badge}</div>
      <div class="row"><span>Lane direction</span>
        <button class="ghost small" data-act="rot" data-v="-0.5">◀</button>
        <input type="number" step="0.5" value="${(+a.angle).toFixed(1)}" data-k="angle"> °
        <button class="ghost small" data-act="rot" data-v="0.5">▶</button>
        <button class="ghost small" data-act="rot" data-v="90">turn 90°</button></div>
      <div class="row"><span>Move all lanes</span>
        <button class="ghost small" data-act="shift" data-v="-0.5">◀ 0.5 m</button>
        <button class="ghost small" data-act="shift" data-v="0.5">0.5 m ▶</button></div>
      <div class="row"><span>Row depth</span><input type="number" step="0.25" min="3.5" max="7" value="${a.d}" data-k="d"> m
        <span style="width:auto;margin-left:10px;color:var(--muted)">Lane width</span><input type="number" step="0.5" min="3" max="12" value="${a.aisleW}" data-k="aisleW"> m</div>
      <div class="row"><label><input type="checkbox" data-k="gapsOn" ${a.gapsOn !== false ? 'checked' : ''}> Skip empty strips seen in the photo (cross lanes, islands)</label></div>
      <div class="row"><label><input type="checkbox" data-k="partsOn" ${a.partsOn !== false ? 'checked' : ''}> Find parts that face another way (curves, odd corners)</label></div>
      <div class="btns">
        <button class="ghost small" data-act="redetect">Find lanes again</button>
        <button class="ghost small" data-act="clear">Remove all lanes</button>
        <button class="danger small" data-act="delete">Delete lot</button>
      </div></div>`;
  }).join('');
  box.querySelectorAll('.area').forEach((el) => {
    const area = S.areas.find((a) => a.id === +el.dataset.id);
    el.addEventListener('click', (e) => {
      if (e.target.closest('button, input')) return;
      selected = { type: 'area', id: area.id }; renderAreas(); map.redraw();
    });
    el.querySelectorAll('[data-k]').forEach((inp) => {
      inp.addEventListener('change', () => {
        const k = inp.dataset.k;
        if (k === 'name') area.name = inp.value.trim() || area.name;
        else if (k === 'gapsOn' || k === 'partsOn') area[k] = inp.checked;
        else {
          const v = Number(inp.value);
          if (!Number.isFinite(v)) return;
          if (k === 'angle') setAngle(area, v);
          else if (k === 'aisleW') { area.aisleW = v; area.aisles.forEach((x) => (x.w = v)); area.cross.forEach((x) => (x.w = v)); }
          else area[k] = v;
        }
        inp.blur();
        recompute();
      });
    });
    el.querySelectorAll('[data-act]').forEach((b) => (b.onclick = () => {
      const act = b.dataset.act, v = Number(b.dataset.v);
      if (act === 'zoom') zoomToArea(area);
      else if (act === 'rot') { setAngle(area, area.angle + v); recompute(); }
      else if (act === 'shift') { area.aisles.forEach((x) => (x.v += v)); recompute(); }
      else if (act === 'redetect') runDetect(area);
      else if (act === 'clear') { area.aisles = []; area.cross = []; area.cuts = []; recompute(); }
      else if (act === 'delete') {
        if (b.dataset.sure) { selected = { type: 'area', id: area.id }; deleteSelected(); }
        else { b.dataset.sure = '1'; b.textContent = 'Click again to delete'; setTimeout(() => { b.textContent = 'Delete lot'; delete b.dataset.sure; }, 3000); }
      }
    }));
  });
}
// turning the lanes keeps them where they are on the ground as well as possible (turn around the lot's middle)
function setAngle(area, deg) {
  deg = G.norm180(deg);
  const { F, poly } = areaGeom(area);
  const cx = poly.reduce((s, p) => s + p.x, 0) / poly.length, cy = poly.reduce((s, p) => s + p.y, 0) / poly.length;
  const vOld = G.rotator(area.angle).toUV(cx, cy).v, vNew = G.rotator(deg).toUV(cx, cy).v;
  area.aisles.forEach((a) => (a.v += vNew - vOld));
  area.angle = deg;
}
function zoomToArea(area) {
  const lats = area.pts.map((p) => p.lat), lons = area.pts.map((p) => p.lon);
  map.fitBounds(Math.min(...lats), Math.max(...lats), Math.min(...lons), Math.max(...lons), 60);
  saveView();
}

function renderSteps() {
  if (!S.areas.length) { $('#steps').innerHTML = '<p class="empty">Draw a parking lot border to see the maths.</p>'; return; }
  $('#steps').innerHTML = calcOut.groups.map((g) => `<div class="group"><h4>${esc(g.title)}</h4>` +
    g.steps.map((s) => `<div class="step ${s.strong ? 'strong' : ''}"><span class="lab">${esc(s.label)}</span><span class="val">${esc(s.value)}</span>` +
      `<span class="f">${esc(s.formula)}</span></div>`).join('') + '</div>').join('') +
    `<p class="cap" style="font-size:12px;color:var(--muted)">Exchange rate: 1 EUR = ${rates.CZK} CZK = ${rates.USD} USD (${esc(ratesDate)})</p>`;
}

function renderDetection() {
  const box = $('#detInfo');
  if (!S.areas.length) { box.innerHTML = '<p class="empty">Nothing searched yet.</p>'; return; }
  box.innerHTML = S.areas.map((a) => {
    if (!a.det) return `<div class="det"><p><b>${esc(a.name)}</b>: not searched yet.</p></div>`;
    const lanes = (a.aisles || []).map((x) => `${fmt(x.v, 1)} m (${x.src})`).join(', ') || 'none';
    return `<div class="det" data-id="${a.id}"><p><b>${esc(a.name)}</b></p><ol>${a.det.steps.map((s) => `<li>${esc(s)}</li>`).join('')}</ol>
      <p>Lanes now (distance across the lot): ${esc(lanes)}</p>
      <p>${esc(partsSummary(a))}</p>
      <p>${esc(stallSummary(a))}</p>
      ${a.det.hist ? '<canvas data-chart="hist"></canvas><div class="cap">Edge directions in the photo (0–90°). The peak is the direction of the painted grid.</div>' : ''}
      ${a.det.profile ? '<canvas data-chart="prof"></canvas><div class="cap">How busy the photo is across the lot (dark line). Blue bands = driving lanes chosen. Parking rows are busy (cars, lines), lanes are plain.</div>' : ''}
    </div>`;
  }).join('');
  box.querySelectorAll('.det[data-id]').forEach((el) => {
    const a = S.areas.find((x) => x.id === +el.dataset.id);
    const h = el.querySelector('[data-chart=hist]'), p = el.querySelector('[data-chart=prof]');
    if (h) chartHist(h, a.det);
    if (p) chartProfile(p, a);
  });
}
function partsSummary(a) {
  const lay = results.get(a.id);
  if (a.partsOn === false) return 'Parts that face another way: switched off.';
  if (!a._px || !lay) return '';
  const ps = lay.parts || [];
  if (!ps.length) return 'Parts that face another way: none found, the whole lot follows one grid.';
  return `Parts that face another way: ${ps.length} found in the photo, turned ` +
    ps.map((pl) => {
      const t = Math.abs(((((pl.part.turn % 90) + 135) % 90) - 45)); // how far from the main grid
      const n = pl.canopies.length;
      return `${t.toFixed(0)}° (${n} ${n === 1 ? 'canopy' : 'canopies'})`;
    }).join(', ') +
    '. Each one gets its own rows. A curved row shows up as a few parts, each turned a bit more.';
}
function stallSummary(a) {
  const lay = results.get(a.id);
  if (!lay || !lay.canopies.length) return '';
  if (!a._px) return 'Painted space lines: photo not loaded yet.';
  const found = lay.canopies.filter((c) => c.grid && c.grid.found);
  const avg = found.length ? found.reduce((s, c) => s + c.grid.W, 0) / found.length : 0;
  return `Painted space lines found in the photo under ${found.length} of ${lay.canopies.length} canopies` +
    (found.length ? ` (spaces about ${avg.toFixed(2)} m wide, lines tilted ${found[0].grid.tilt}° from square).` : '.') +
    ' The others use an even grid of ' + S.A.stallW + ' m.';
}
function chartCtx(cv) {
  const w = cv.clientWidth || 380, h = cv.clientHeight || 120, dpr = window.devicePixelRatio || 1;
  cv.width = w * dpr; cv.height = h * dpr;
  const ctx = cv.getContext('2d'); ctx.scale(dpr, dpr);
  return { ctx, w, h };
}
function chartHist(cv, det) {
  const { ctx, w, h } = chartCtx(cv);
  const d = det.hist, max = Math.max(...d);
  ctx.beginPath();
  d.forEach((v, i) => { const x = 6 + (i / (d.length - 1)) * (w - 12), y = h - 14 - (v / max) * (h - 24); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); });
  ctx.strokeStyle = '#1d2733'; ctx.lineWidth = 1.5; ctx.stroke();
  const ax = 6 + (det.alpha / 90) * (w - 12);
  ctx.strokeStyle = '#2e9e5b'; ctx.setLineDash([4, 3]); ctx.beginPath(); ctx.moveTo(ax, 4); ctx.lineTo(ax, h - 14); ctx.stroke(); ctx.setLineDash([]);
  ctx.fillStyle = '#5b6b7c'; ctx.font = '11px Segoe UI, sans-serif';
  ctx.fillText('0°', 4, h - 2); ctx.fillText('90°', w - 24, h - 2); ctx.fillStyle = '#2e9e5b'; ctx.fillText(det.alpha.toFixed(1) + '°', Math.min(w - 40, ax + 4), 14);
}
function chartProfile(cv, a) {
  const { ctx, w, h } = chartCtx(cv);
  const pr = a.det.profile;
  const vals = pr.E.filter((v) => v !== null && !Number.isNaN(v));
  if (!vals.length) return;
  const max = Math.max(...vals), min = Math.min(...vals);
  const n = pr.E.length;
  const X = (v) => 6 + ((v - pr.vmin) / (n * pr.bin)) * (w - 12);
  // lanes as bands (only valid for the angle the profile was measured at)
  if (Math.abs(G.norm180(a.angle - a.det.theta)) < 0.01) {
    ctx.fillStyle = 'rgba(30,111,217,0.22)';
    for (const l of a.aisles) ctx.fillRect(X(l.v - l.w / 2), 4, X(l.v + l.w / 2) - X(l.v - l.w / 2), h - 18);
  }
  ctx.beginPath();
  let started = false;
  pr.E.forEach((v, i) => {
    if (v === null || Number.isNaN(v)) { started = false; return; }
    const x = X(pr.vmin + (i + 0.5) * pr.bin), y = h - 14 - ((v - min) / (max - min || 1)) * (h - 24);
    started ? ctx.lineTo(x, y) : ctx.moveTo(x, y); started = true;
  });
  ctx.strokeStyle = '#1d2733'; ctx.lineWidth = 1.3; ctx.stroke();
  ctx.fillStyle = '#5b6b7c'; ctx.font = '11px Segoe UI, sans-serif';
  ctx.fillText('0 m', 4, h - 2); ctx.fillText(fmt(n * pr.bin) + ' m', w - 40, h - 2);
}

function renderAssumptions() {
  const def = defaultAssumptions();
  let html = '<div class="assume">', g = '';
  for (const a of ASSUMPTIONS) {
    if (a.group !== g) { g = a.group; html += `<h4>${esc(g)}</h4>`; }
    html += `<label class="arow ${S.A[a.key] !== def[a.key] ? 'changed' : ''}"><span>${esc(a.label)}</span>` +
      `<input type="number" step="any" data-a="${a.key}" value="${S.A[a.key]}"><span class="u">${esc(a.unit)}</span></label>`;
  }
  html += '<p style="margin-top:10px"><button class="ghost small" id="resetA">Reset all to defaults</button></p></div>';
  $('#assumptions').innerHTML = html;
  $('#assumptions').querySelectorAll('[data-a]').forEach((inp) => (inp.onchange = () => {
    const v = Number(inp.value);
    if (!Number.isFinite(v) || v < 0) { inp.value = S.A[inp.dataset.a]; return; }
    S.A[inp.dataset.a] = v;
    inp.closest('.arow').classList.toggle('changed', v !== def[inp.dataset.a]);
    recompute();
  }));
  $('#resetA').onclick = () => { S.A = defaultAssumptions(); renderAssumptions(); recompute(); };
}

// ---------------- search ----------------
$('#search').addEventListener('submit', async (e) => {
  e.preventDefault();
  const q = $('#q').value.trim();
  if (!q) return;
  const box = $('#results');
  box.hidden = false;
  box.innerHTML = '<div class="msg">Searching…</div>';
  try {
    const r = await fetch('api/geocode?q=' + encodeURIComponent(q));
    const list = await r.json();
    if (!r.ok) throw new Error(list.error);
    if (!list.length) { box.innerHTML = '<div class="msg">Nothing found. Try adding the city.</div>'; return; }
    box.innerHTML = list.map((p, i) => `<button type="button" data-i="${i}">${esc(p.name)}</button>`).join('');
    box.querySelectorAll('button').forEach((b) => (b.onclick = () => { goTo(list[+b.dataset.i]); box.hidden = true; }));
    if (list.length === 1) { goTo(list[0]); box.hidden = true; }
  } catch (err) {
    box.innerHTML = `<div class="msg">Search failed: ${esc(err.message)}</div>`;
  }
});
document.addEventListener('pointerdown', (e) => {
  if (!e.target.closest('#search')) $('#results').hidden = true;
  if (!e.target.closest('.menu')) $('#menuList').hidden = true;
});
function goTo(p) {
  if (p.bbox) {
    const [s, n, w, e] = p.bbox;
    map.fitBounds(s, n, w, e, 40);
    if (map.zoom > 19) map.setView(map.lat, map.lon, 19);
    if (map.zoom < 16) map.setView(p.lat, p.lon, 17);
  } else map.setView(p.lat, p.lon, 18);
  saveView();
}

// ---------------- currency, project menu ----------------
$('#currency').value = S.currency;
$('#currency').onchange = () => { S.currency = $('#currency').value; save(); renderPanel(); };
fetch('api/rates').then((r) => r.json()).then((j) => { rates = j.rates; ratesDate = j.date === 'fallback' ? 'fixed fallback rate' : 'ECB rate of ' + j.date; renderPanel(); }).catch(() => {});

$('#menuBtn').onclick = () => { $('#menuList').hidden = !$('#menuList').hidden; };
$('#exportBtn').onclick = () => {
  const blob = new Blob([toJSON()], { type: 'application/json' });
  const a = document.createElement('a');
  const name = (S.areas[0]?.name || 'project').replace(/[^\w\- ]+/g, '').trim() || 'project';
  a.href = URL.createObjectURL(blob); a.download = `Solapark - ${name}.json`;
  a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  $('#menuList').hidden = true;
};
$('#importBtn').onclick = () => { $('#importFile').click(); $('#menuList').hidden = true; };
$('#importFile').onchange = async () => {
  const f = $('#importFile').files[0];
  if (!f) return;
  try {
    const s = JSON.parse(await f.text());
    if (!Array.isArray(s.areas)) throw new Error('not a Solapark project');
    S = normalise(s);
    results.clear(); selected = null;
    map.setView(S.view.lat, S.view.lon, S.view.zoom);
    $('#currency').value = S.currency;
    renderAssumptions(); recompute();
    toast('Project opened. Press "Find lanes again" on a lot to re-check its photo.');
  } catch (e) { toast('Could not open that file: ' + e.message); }
  $('#importFile').value = '';
};
$('#newBtn').onclick = () => {
  const b = $('#newBtn');
  if (!b.dataset.sure) { b.dataset.sure = '1'; b.textContent = 'Sure? Click again (save first!)'; setTimeout(() => { b.textContent = 'Start a new project'; delete b.dataset.sure; }, 3000); return; }
  const view = { lat: map.lat, lon: map.lon, zoom: map.zoom };
  S = blank(); S.view = view;
  results.clear(); selected = null;
  $('#currency').value = S.currency;
  $('#menuList').hidden = true;
  renderAssumptions(); recompute();
};

// ---------------- start ----------------
setTool('hand');
renderAssumptions();
recompute();
// photo pixels aren't saved: read them again in the background so "skip empty strips" works after a reload
(async () => {
  for (const a of S.areas) {
    if (!a.det || a._px) continue;
    try {
      const { samplePixels } = await import('./detect.js');
      a._px = await samplePixels(a);
      recompute();
    } catch { /* fine without */ }
  }
})();

// handy for testing in the browser console
window.__solapark = { get S() { return S; }, results, map, recompute, runDetect, money };
