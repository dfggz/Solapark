// Turning a lot (border + driving lanes) into solar shade canopies.
//
// Picture the lot turned so the driving lanes run left-right ("u" = along the lanes,
// "v" = across). Cars park in rows on both sides of every lane, one row deep (d).
// Two rows that touch back-to-back get one wide "double" canopy on a central post;
// a lonely row gets a "single" canopy. A canopy only goes where the whole row depth
// is inside the border and not on a lane, a cut-out zone or a plain gap.
import * as G from './geo.js';
import { areaGeom, rowGaps, stallProfile, fitStalls, findParts, partRows, partCell } from './detect.js';

const STEP = 0.5; // metres between test points

export function panelFit(L, D, A) {
  // roof shingles sit edge to edge (the tiny extra only guards against rounding: 4.9999 m is 5 m)
  const pw = A.panelW, ph = A.panelH, fits = (len, size) => Math.floor(len / size + 1e-6);
  const a = { cols: fits(L, pw), rows: fits(D, ph), w: pw, h: ph };
  const b = { cols: fits(L, ph), rows: fits(D, pw), w: ph, h: pw };
  const best = a.cols * a.rows >= b.cols * b.rows ? a : b;
  best.n = Math.max(0, best.cols) * Math.max(0, best.rows);
  return best;
}

// The whole lot: the main grid, plus every part that faces another way (found in the photo).
// Each part is laid out in its own direction; its canopies carry `lay` so the page knows
// which grid they belong to. lay.canopies holds all of them, so the maths counts everything.
export function layoutLot(area, excludes, A) {
  const parts = area.partsOn === false ? [] : findParts(area);
  const mainRot = G.rotator(area.angle || 0);
  const cellAt = (x, y) => { const r = mainRot.toUV(x, y); return partCell(r.u, r.v); };
  const taken = new Set();
  parts.forEach((p) => p.cells.forEach((k) => taken.add(k)));
  const lay = layoutArea(area, excludes, A, taken.size ? { allow: (x, y) => !taken.has(cellAt(x, y)) } : {});
  lay.canopies.forEach((c) => (c.lay = lay));
  lay.parts = [];
  lay.partCells = taken;
  for (const p of parts) {
    // a stand-in "area" turned to the part's direction (keeps its own photo caches)
    p.pseudo = Object.assign(p.pseudo || {}, {
      id: area.id, o: area.o, pts: area.pts, angle: p.angle, d: area.d, aisles: [], cross: [],
      cuts: area.cuts || [], gapsOn: area.gapsOn, det: area.det, _px: area._px,
    });
    const rows = partRows(p.pseudo, p, area.d || 5, cellAt);
    if (!rows.length) continue;
    const pl = layoutArea(p.pseudo, excludes, A, { allow: (x, y) => p.cells.has(cellAt(x, y)), rows });
    pl.part = p;
    pl.canopies.forEach((c) => (c.lay = pl));
    lay.parts.push(pl);
    lay.canopies.push(...pl.canopies);
  }
  return lay;
}

export function layoutArea(area, excludes, A, opts = {}) {
  const { F, poly } = areaGeom(area);
  const rot = G.rotator(area.angle || 0);
  const toUV = (x, y) => { const r = rot.toUV(x, y); return { x: r.u, y: r.v }; };
  const pUV = poly.map((p) => toUV(p.x, p.y));
  const bb = G.bbox(pUV);
  const areaM2 = G.polyArea(poly);

  const ex = excludes.map((e) => {
    const p = e.pts.map((q) => { const l = F.toXY(q.lat, q.lon); return toUV(l.x, l.y); });
    return { p, bb: G.bbox(p) };
  }).filter((e) => e.bb.x1 > bb.x0 && e.bb.x0 < bb.x1 && e.bb.y1 > bb.y0 && e.bb.y0 < bb.y1);
  const cuts = (area.cuts || []).map((c) => {
    const a = toUV(c.ax, c.ay), b = toUV(c.bx, c.by);
    return { ax: a.x, ay: a.y, bx: b.x, by: b.y, r: c.w / 2 };
  });
  const cross = (area.cross || []).map((c) => ({ u0: c.u - c.w / 2, u1: c.u + c.w / 2 }));

  const allow = opts.allow;
  const free = (u, v) => {
    if (!G.pointInPoly(u, v, pUV)) return false;
    if (allow) { const q = rot.toXY(u, v); if (!allow(q.x, q.y)) return false; }
    for (const c of cross) if (u >= c.u0 && u <= c.u1) return false;
    for (const e of ex) if (u >= e.bb.x0 && u <= e.bb.x1 && v >= e.bb.y0 && v <= e.bb.y1 && G.pointInPoly(u, v, e.p)) return false;
    for (const c of cuts) if (G.distToSeg(u, v, c.ax, c.ay, c.bx, c.by) < c.r) return false;
    return true;
  };

  // ----- parking rows from the lanes -----
  const d = area.d || 5;
  const aisles = [...(area.aisles || [])].sort((p, q) => p.v - q.v);
  let rows = [];
  if (opts.rows) {
    rows = opts.rows.map((r) => ({ ...r }));
  } else if (aisles.length) {
    const cand = [];
    aisles.forEach((a, i) => {
      cand.push({ v0: a.v - a.w / 2 - d, v1: a.v - a.w / 2, lane: i, side: -1 });
      cand.push({ v0: a.v + a.w / 2, v1: a.v + a.w / 2 + d, lane: i, side: +1 });
    });
    // between two lanes: two rows back-to-back (they share the middle),
    // two separate rows (wide island between), one row, or nothing
    for (let i = 0; i + 1 < aisles.length; i++) {
      const top = aisles[i].v + aisles[i].w / 2, bot = aisles[i + 1].v - aisles[i + 1].w / 2;
      const g = bot - top;
      const hi = cand.find((r) => r.lane === i && r.side === 1);
      const lo = cand.find((r) => r.lane === i + 1 && r.side === -1);
      if (g >= 2 * d + 2.5) continue; // wide island: two single rows
      if (g >= 1.6 * d) { hi.v1 = lo.v0 = top + g / 2; continue; } // back-to-back
      lo.drop = true;
      if (g >= 0.8 * d) hi.v1 = top + Math.min(g, d); else hi.drop = true;
    }
    rows = cand.filter((r) => !r.drop);
  } else {
    for (let v = bb.y0; v + 0.8 * d <= bb.y1; v += d) rows.push({ v0: v, v1: Math.min(v + d, bb.y1), side: 0 });
  }
  // leftover strips (e.g. where you removed a lane) become rows too
  if (aisles.length && !opts.rows) {
    const taken = [...aisles.map((a) => [a.v - a.w / 2, a.v + a.w / 2]), ...rows.map((r) => [r.v0, r.v1])].sort((p, q) => p[0] - q[0]);
    let at = bb.y0;
    // rows start next to the lanes/rows; any spare bit ends up along the border
    const fill = (a, b) => {
      const w = b - a;
      if (w < 0.8 * d) return;
      const n = Math.max(1, Math.round(w / d - 0.2));
      const dd = Math.min(d, w / n);
      const fromTop = a <= bb.y0 + 0.01;
      for (let k = 0; k < n; k++) {
        rows.push(fromTop
          ? { v0: b - (k + 1) * dd, v1: b - k * dd, side: 0, filler: true }
          : { v0: a + k * dd, v1: a + (k + 1) * dd, side: 0, filler: true });
      }
    };
    for (const [a, b] of taken) { if (a > at) fill(at, Math.min(a, bb.y1)); at = Math.max(at, b); }
    if (at < bb.y1) fill(at, bb.y1);
  }
  rows = rows.filter((r) => r.v1 > bb.y0 && r.v0 < bb.y1).sort((p, q) => p.v0 - q.v0);

  // ----- which bits of each row are usable -----
  const u0 = Math.floor(bb.x0 / STEP) * STEP;
  const nu = Math.ceil((bb.x1 - u0) / STEP) + 1;
  const gapsAll = [];
  for (const r of rows) {
    const gaps = area.gapsOn !== false ? rowGaps(area, r.v0, r.v1, u0, u0 + nu * STEP) : [];
    gaps.forEach((g) => gapsAll.push({ ...g, v0: r.v0, v1: r.v1 }));
    const vs = [];
    for (let v = r.v0 + STEP / 2; v < r.v1; v += STEP) vs.push(v);
    r.ok = new Uint8Array(nu);
    for (let k = 0; k < nu; k++) {
      const u = u0 + (k + 0.5) * STEP;
      if (gaps.some((g) => u >= g.u0 && u <= g.u1)) continue;
      let good = 0;
      for (const v of vs) if (free(u, v)) good++;
      r.ok[k] = good >= 0.9 * vs.length ? 1 : 0;
    }
  }

  // ----- pair back-to-back rows, then cut into canopies -----
  const canopies = [];
  const minLen = A.minCanopy;
  const runs = (cls, fn) => {
    let start = -1, cur = 0;
    for (let k = 0; k <= nu; k++) {
      const c = k < nu ? cls[k] : 0;
      if (c !== cur) {
        if (cur && start >= 0) fn(cur, u0 + start * STEP, u0 + k * STEP);
        start = c ? k : -1; cur = c;
      }
    }
  };
  const used = new Set();
  for (let i = 0; i < rows.length; i++) {
    if (used.has(i)) continue;
    const r = rows[i], s = rows[i + 1];
    if (s && !used.has(i + 1) && Math.abs(s.v0 - r.v1) < 0.3) {
      used.add(i); used.add(i + 1);
      const cls = new Uint8Array(nu);
      for (let k = 0; k < nu; k++) cls[k] = r.ok[k] && s.ok[k] ? 3 : r.ok[k] ? 1 : s.ok[k] ? 2 : 0;
      runs(cls, (c, a, b) => {
        if (b - a < minLen) return;
        if (c === 3) canopies.push(makeCanopy('double', a, b, r.v0, s.v1, (r.v1 + s.v0) / 2, A));
        // a half pair: post on the back side, where the other row would have been
        else if (c === 1) canopies.push(makeCanopy('single', a, b, r.v0, r.v1, r.v1 - 0.5, A));
        else canopies.push(makeCanopy('single', a, b, s.v0, s.v1, s.v0 + 0.5, A));
      });
    } else {
      used.add(i);
      // post on the back side of the row (away from its lane)
      const post = r.side === 1 ? r.v1 - 0.5 : r.v0 + 0.5;
      runs(r.ok, (c, a, b) => { if (b - a >= minLen) canopies.push(makeCanopy('single', a, b, r.v0, r.v1, post, A)); });
    }
  }

  // painted space lines under each canopy (only used for drawing and chargers)
  const grids = fitStalls(canopies.map((c) => stallProfile(area, c.u0, c.u1, c.v0, c.v1)));
  canopies.forEach((c, i) => (c.grid = grids[i]));

  // roof faces whichever side of the lanes is closer to south
  const vx = -Math.sin((area.angle * Math.PI) / 180), vy = Math.cos((area.angle * Math.PI) / 180);
  const sgn = vy <= 0 ? 1 : -1; // facing vector = sgn * v, pointing south-ish
  const fx = sgn * vx, fy = sgn * vy;
  const compass = ((Math.atan2(fx, fy) * 180) / Math.PI + 360) % 360; // 0 = north, 90 = east
  let aspect = compass - 180; if (aspect > 180) aspect -= 360; if (aspect < -180) aspect += 360;

  return {
    F, rot, areaM2, poly, pUV, bb, rows, canopies, aisles, gaps: gapsAll, cuts: area.cuts || [],
    cross: area.cross || [], facing: compass, aspect: Math.round(aspect),
    uStart: u0, step: STEP, // to look up rows[i].ok at a position u
  };
}

function makeCanopy(type, ua, ub, va, vb, postV, A) {
  const L = ub - ua, D = vb - va;
  const fit = panelFit(L, D, A);
  const ov = Math.min(1.0, L / 4); // end posts sit 1 m in from the ends
  const bays = Math.max(1, Math.ceil((L - 2 * ov) / A.maxSpan));
  const posts = [];
  for (let k = 0; k <= bays; k++) posts.push({ u: ua + ov + ((L - 2 * ov) * k) / bays, v: postV });
  return {
    type, u0: ua, u1: ub, v0: va, v1: vb, L, D,
    rows: type === 'double' ? 2 : 1,
    spaces: Math.floor(L / A.stallW) * (type === 'double' ? 2 : 1),
    panels: fit, posts, bays,
  };
}
