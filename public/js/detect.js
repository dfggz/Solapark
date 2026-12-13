// Finding the driving lanes of a parking lot.
//
// Three sources, in this order of trust:
//   1. OpenStreetMap: many lots have their driving lanes ("parking aisles") mapped.
//   2. The satellite photo: we measure how "busy" the picture is (edges from cars and
//      painted lines). Parking rows are busy, driving lanes are mostly plain asphalt.
//      First we find the direction of the painted grid, then we slide a
//      "row | lane | row row | lane | row" pattern across the lot and keep the best fit.
//   3. A fallback guess from the shape of the border.
// Everything we measure is kept in `area.det` so the page can show how it was worked out.
import * as G from './geo.js';
import { tileUrl, TILE_MAX_Z } from './map.js';

const ROAD_WIDTH = { service: 6, residential: 7, unclassified: 7, living_street: 6, tertiary: 7.5, secondary: 8, primary: 9, trunk: 10, road: 7 };

function loadImg(url) {
  return new Promise((res) => {
    const im = new Image();
    im.crossOrigin = 'anonymous';
    im.onload = () => res(im);
    im.onerror = () => res(null);
    im.src = url;
  });
}

export function areaGeom(area) {
  const F = G.frame(area.o);
  const poly = G.flatten(area.pts, true, (p) => F.toXY(p.lat, p.lon));
  return { F, poly };
}

// ---------- 1. pixels of the satellite photo inside the border ----------
export async function samplePixels(area) {
  const { F, poly } = areaGeom(area);
  const ll = poly.map((p) => F.toLL(p.x, p.y));
  let z = TILE_MAX_Z, x0, y0, x1, y1;
  for (;;) {
    const xs = ll.map((p) => G.lonToX(p.lon, z)), ys = ll.map((p) => G.latToY(p.lat, z));
    x0 = Math.floor(Math.min(...xs)) - 2; x1 = Math.ceil(Math.max(...xs)) + 2;
    y0 = Math.floor(Math.min(...ys)) - 2; y1 = Math.ceil(Math.max(...ys)) + 2;
    if (Math.max(x1 - x0, y1 - y0) <= 1800 || z <= 16) break;
    z--;
  }
  const W = x1 - x0, H = y1 - y0;
  const cv = document.createElement('canvas');
  cv.width = W; cv.height = H;
  const ctx = cv.getContext('2d', { willReadFrequently: true });
  const jobs = [];
  for (let ty = Math.floor(y0 / 256); ty <= Math.floor((y1 - 1) / 256); ty++)
    for (let tx = Math.floor(x0 / 256); tx <= Math.floor((x1 - 1) / 256); tx++)
      jobs.push(loadImg(tileUrl(z, tx, ty)).then((im) => ({ im, tx, ty })));
  const tiles = await Promise.all(jobs);
  const loaded = tiles.filter((t) => t.im);
  if (!loaded.length) throw new Error('satellite photo could not be loaded');
  for (const t of loaded) ctx.drawImage(t.im, t.tx * 256 - x0, t.ty * 256 - y0);
  const rgb = ctx.getImageData(0, 0, W, H).data;

  // mask = inside the border, minus a 1.5 m strip along it (curbs and grass edges confuse the fit)
  const m = G.mpp(area.o.lat, z);
  const mk = document.createElement('canvas');
  mk.width = W; mk.height = H;
  const mc = mk.getContext('2d', { willReadFrequently: true });
  mc.beginPath();
  ll.forEach((p, i) => {
    const sx = G.lonToX(p.lon, z) - x0, sy = G.latToY(p.lat, z) - y0;
    i ? mc.lineTo(sx, sy) : mc.moveTo(sx, sy);
  });
  mc.closePath();
  mc.fillStyle = '#fff'; mc.fill();
  mc.globalCompositeOperation = 'destination-out';
  mc.lineWidth = (2 * 1.5) / m; mc.stroke();
  const mask = mc.getImageData(0, 0, W, H).data;

  const gray = new Float32Array(W * H);
  for (let i = 0; i < W * H; i++) gray[i] = 0.299 * rgb[4 * i] + 0.587 * rgb[4 * i + 1] + 0.114 * rgb[4 * i + 2];

  // "white paint" measure: how much brighter a pixel is than the 7×7 square around it
  // (thin painted lines stand out, big bright areas don't)
  const II = new Float64Array((W + 1) * (H + 1));
  for (let y = 0; y < H; y++) {
    let row = 0;
    for (let x = 0; x < W; x++) { row += gray[y * W + x]; II[(y + 1) * (W + 1) + x + 1] = II[y * (W + 1) + x + 1] + row; }
  }
  const boxMean = (x, y, r) => {
    const x0 = Math.max(0, x - r), y0 = Math.max(0, y - r), x1 = Math.min(W, x + r + 1), y1 = Math.min(H, y + r + 1);
    const s = II[y1 * (W + 1) + x1] - II[y0 * (W + 1) + x1] - II[y1 * (W + 1) + x0] + II[y0 * (W + 1) + x0];
    return s / ((x1 - x0) * (y1 - y0));
  };

  let count = 0;
  for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) if (mask[4 * (y * W + x) + 3] > 128) count++;
  const stride = count > 1.6e6 ? 2 : 1;
  const cap = Math.ceil(count / (stride * stride)) + 16;
  const X = new Float32Array(cap), Y = new Float32Array(cap), M = new Float32Array(cap), A = new Float32Array(cap);
  const T = new Float32Array(cap);
  const wx0 = G.lonToX(area.o.lon, z), wy0 = G.latToY(area.o.lat, z);
  let n = 0;
  for (let y = 1; y < H - 1; y += stride) {
    for (let x = 1; x < W - 1; x += stride) {
      const i = y * W + x;
      if (mask[4 * i + 3] <= 128 || n >= cap) continue;
      const gx = gray[i - W + 1] + 2 * gray[i + 1] + gray[i + W + 1] - gray[i - W - 1] - 2 * gray[i - 1] - gray[i + W - 1];
      const gy = gray[i + W - 1] + 2 * gray[i + W] + gray[i + W + 1] - gray[i - W - 1] - 2 * gray[i - W] - gray[i - W + 1];
      X[n] = (x + x0 - wx0) * m;
      Y[n] = -(y + y0 - wy0) * m;
      M[n] = Math.hypot(gx, gy);
      A[n] = (Math.atan2(-gy, gx) * 180) / Math.PI; // gradient direction in the local (north-up) frame
      T[n] = Math.max(0, gray[i] - boxMean(x, y, 3));
      n++;
    }
  }
  // cap the strongest edges (dark shadows, white cars) so they don't dominate
  const hist = new Uint32Array(256);
  for (let i = 0; i < n; i++) hist[Math.min(255, M[i] >> 2)]++;
  let acc = 0, capV = 1020;
  for (let b = 0; b < 256; b++) { acc += hist[b]; if (acc >= 0.97 * n) { capV = (b + 1) * 4; break; } }
  for (let i = 0; i < n; i++) if (M[i] > capV) M[i] = capV;

  return { n, X: X.subarray(0, n), Y: Y.subarray(0, n), M: M.subarray(0, n), A: A.subarray(0, n), T: T.subarray(0, n), z, m, W, H, tiles: tiles.length, tilesOk: loaded.length };
}

// ---------- 2a. direction of the painted grid ----------
export function orientation(px) {
  const B = 180; // 0.5° bins over 0..90°
  const h = new Float64Array(B);
  for (let i = 0; i < px.n; i++) {
    let a = px.A[i] % 90; if (a < 0) a += 90;
    h[Math.floor(a * 2) % B] += px.M[i];
  }
  const s = new Float64Array(B);
  for (let b = 0; b < B; b++) {
    let v = 0, wsum = 0;
    for (let k = -6; k <= 6; k++) { const w = Math.exp(-(k * k) / 8); v += w * h[(b + k + B) % B]; wsum += w; }
    s[b] = v / wsum;
  }
  let best = 0;
  for (let b = 1; b < B; b++) if (s[b] > s[best]) best = b;
  const l = s[(best - 1 + B) % B], r = s[(best + 1) % B];
  const off = (l - r) / (2 * (l - 2 * s[best] + r) || 1);
  const mean = s.reduce((a, b) => a + b, 0) / B;
  return { hist: Array.from(s), alpha: ((best + 0.5 + off) / 2) % 90, strength: s[best] / mean };
}

// ---------- 2b. how busy the photo is across the lot ----------
export function profileV(px, theta, vmin, vmax, bin = 0.5) {
  const nb = Math.ceil((vmax - vmin) / bin) + 1;
  const E = new Float64Array(nb), N = new Float64Array(nb);
  const a = (theta * Math.PI) / 180, s = Math.sin(a), c = Math.cos(a);
  for (let i = 0; i < px.n; i++) {
    const v = -px.X[i] * s + px.Y[i] * c;
    const b = Math.floor((v - vmin) / bin);
    if (b >= 0 && b < nb) { E[b] += px.M[i]; N[b]++; }
  }
  const raw = Array.from(E, (e, i) => (N[i] ? e / N[i] : NaN));
  const out = raw.map((_, i) => {
    let sum = 0, k = 0;
    for (let j = i - 1; j <= i + 1; j++) if (j >= 0 && j < nb && !Number.isNaN(raw[j])) { sum += raw[j]; k++; }
    return k ? sum / k : NaN;
  });
  return { E: out, N: Array.from(N), vmin, bin };
}

const patternRel = (v, ph, P) => (((v - ph) % P) + P) % P;

// slide the row/lane pattern across the profile; returns the best fit
export function fitPattern(prof, onlyPhases = null) {
  const minN = 12;
  const idx = [];
  for (let i = 0; i < prof.E.length; i++) if (prof.N[i] >= minN && !Number.isNaN(prof.E[i])) idx.push(i);
  if (idx.length < 20) return null;
  let best = null;
  for (const d of [4.5, 5, 5.5]) {
    for (const a of [5.5, 6, 6.5, 7, 7.5, 8]) {
      const P = 2 * d + a;
      const phases = onlyPhases ? onlyPhases.map((f) => f(d, a, P)) : [];
      if (!onlyPhases) for (let ph = 0; ph < P; ph += 0.25) phases.push(ph);
      for (const ph of phases) {
        let sw = 0, sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
        for (const i of idx) {
          const v = prof.vmin + (i + 0.5) * prof.bin;
          const rel = patternRel(v, ph, P);
          const t = rel >= d && rel < d + a ? 0 : 1;
          const w = Math.sqrt(prof.N[i]), e = prof.E[i];
          sw += w; sx += w * t; sy += w * e; sxx += w * t * t; syy += w * e * e; sxy += w * t * e;
        }
        const cov = sxy / sw - (sx / sw) * (sy / sw);
        const vx = sxx / sw - (sx / sw) ** 2, vy = syy / sw - (sy / sw) ** 2;
        if (vx <= 1e-9 || vy <= 1e-9) continue;
        const corr = cov / Math.sqrt(vx * vy);
        const score = corr - 0.015 * (Math.abs(d - 5) / 0.5 + Math.abs(a - 6) / 0.5);
        if (!best || score > best.score) best = { d, a, P, ph: ((ph % P) + P) % P, corr, score };
      }
    }
  }
  return best;
}

function levels(prof, fit) {
  let ea = 0, na = 0, es = 0, ns = 0;
  prof.E.forEach((e, i) => {
    if (Number.isNaN(e) || prof.N[i] < 12) return;
    const v = prof.vmin + (i + 0.5) * prof.bin;
    const rel = patternRel(v, fit.ph, fit.P);
    if (rel >= fit.d && rel < fit.d + fit.a) { ea += e * prof.N[i]; na += prof.N[i]; } else { es += e * prof.N[i]; ns += prof.N[i]; }
  });
  return { aisle: na ? ea / na : 0, stall: ns ? es / ns : 0 };
}

function meanE(prof, v0, v1) {
  let s = 0, k = 0, tot = 0;
  for (let v = v0; v < v1; v += prof.bin) {
    tot++;
    const i = Math.floor((v - prof.vmin) / prof.bin);
    if (i >= 0 && i < prof.E.length && prof.N[i] >= 12 && !Number.isNaN(prof.E[i])) { s += prof.E[i]; k++; }
  }
  return { mean: k ? s / k : NaN, cover: tot ? k / tot : 0 };
}

// ---------- 1. OpenStreetMap ----------
export async function fetchOSM(area) {
  const { F, poly } = areaGeom(area);
  const ll = poly.map((p) => F.toLL(p.x, p.y));
  const pad = 0.0003;
  const s = Math.min(...ll.map((p) => p.lat)) - pad, n = Math.max(...ll.map((p) => p.lat)) + pad;
  const w = Math.min(...ll.map((p) => p.lon)) - pad, e = Math.max(...ll.map((p) => p.lon)) + pad;
  const r = await fetch(`api/osm?s=${s.toFixed(6)}&w=${w.toFixed(6)}&n=${n.toFixed(6)}&e=${e.toFixed(6)}`, { signal: AbortSignal.timeout(23000) });
  if (!r.ok) throw new Error((await r.json()).error || 'OSM failed');
  return (await r.json()).ways;
}

// road pieces whose middle is inside the border, in local metres
function osmSegments(ways, F, poly) {
  const segs = [];
  let spaces = 0;
  for (const w of ways) {
    if (w.amenity === 'parking_space') {
      const c = F.toXY(w.pts[0][0], w.pts[0][1]);
      if (G.pointInPoly(c.x, c.y, poly)) spaces++;
      continue;
    }
    const width = ROAD_WIDTH[w.highway];
    if (!width) continue; // footways, paths, steps… are not cut out
    if (w.highway === 'service' && w.service === 'drive-through') continue;
    for (let i = 0; i + 1 < w.pts.length; i++) {
      const a = F.toXY(w.pts[i][0], w.pts[i][1]), b = F.toXY(w.pts[i + 1][0], w.pts[i + 1][1]);
      const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
      if (!G.pointInPoly(mx, my, poly)) continue;
      const len = Math.hypot(b.x - a.x, b.y - a.y);
      if (len < 0.5) continue;
      segs.push({ ax: a.x, ay: a.y, bx: b.x, by: b.y, len, w: width, aisle: w.service === 'parking_aisle', kind: w.service || w.highway });
    }
  }
  return { segs, spaces };
}

// main grid direction of the OSM lanes (mod 90°), then which of the two is "along"
function osmAngle(segs) {
  let cs = 0, sn = 0, L = 0;
  for (const s of segs) {
    const a = Math.atan2(s.by - s.ay, s.bx - s.ax);
    cs += s.len * Math.cos(4 * a); sn += s.len * Math.sin(4 * a); L += s.len;
  }
  if (L < 25) return null;
  const conc = Math.hypot(cs, sn) / L;
  if (conc < 0.5) return null;
  const beta = ((Math.atan2(sn, cs) / 4) * 180) / Math.PI;
  let l1 = 0, l2 = 0;
  for (const s of segs) {
    const a = (Math.atan2(s.by - s.ay, s.bx - s.ax) * 180) / Math.PI;
    if (Math.abs(G.norm180(a - beta)) < 15) l1 += s.len;
    else if (Math.abs(G.norm180(a - beta - 90)) < 15) l2 += s.len;
  }
  return { theta: G.norm180(l1 >= l2 ? beta : beta + 90), conc, length: L };
}

// centre lines (v) of OSM lanes running along theta
function osmCenters(segs, theta) {
  const rot = G.rotator(theta);
  const items = [];
  for (const s of segs) {
    const a = (Math.atan2(s.by - s.ay, s.bx - s.ax) * 180) / Math.PI;
    if (Math.abs(G.norm180(a - theta)) > 12) continue;
    const m = rot.toUV((s.ax + s.bx) / 2, (s.ay + s.by) / 2);
    items.push({ v: m.v, len: s.len });
  }
  items.sort((p, q) => p.v - q.v);
  const out = [];
  for (const it of items) {
    const last = out[out.length - 1];
    if (last && Math.abs(it.v - last.v) < 2.5) {
      last.v = (last.v * last.len + it.v * it.len) / (last.len + it.len); last.len += it.len;
    } else out.push({ ...it });
  }
  return out.filter((c) => c.len >= 12);
}

// ---------- the whole detection for one area ----------
export async function detectArea(area, log = () => {}) {
  const { F, poly } = areaGeom(area);
  const det = { when: new Date().toISOString(), steps: [] };
  const note = (t) => { det.steps.push(t); log(t); };

  // longest border edge: fallback direction
  let longest = 0, edgeAngle = 0;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i], b = poly[(i + 1) % poly.length];
    const L = Math.hypot(b.x - a.x, b.y - a.y);
    if (L > longest) { longest = L; edgeAngle = (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI; }
  }
  edgeAngle = G.norm180(edgeAngle);

  // OpenStreetMap and the photo are fetched at the same time
  const osmJob = fetchOSM(area).then((w) => ({ w }), (e) => ({ e }));
  const pxJob = samplePixels(area).then((p) => ({ p }), (e) => ({ e }));

  let osm = { segs: [], spaces: 0 }, oa = null;
  try {
    const got = await osmJob;
    if (got.e) throw got.e.name === 'TimeoutError' ? new Error('took too long') : got.e;
    const ways = got.w;
    osm = osmSegments(ways, F, poly);
    oa = osmAngle(osm.segs);
    note(`OpenStreetMap: ${osm.segs.length} road pieces inside the border` +
      (osm.spaces ? `, ${osm.spaces} mapped parking spaces` : '') +
      (oa ? `, lane direction ${oa.theta.toFixed(1)}°` : ', no clear lane direction'));
  } catch (e) {
    note('OpenStreetMap: not available (' + e.message + ')');
  }

  // satellite photo
  let px = null, ori = null;
  try {
    const got = await pxJob;
    if (got.e) throw got.e;
    px = got.p;
    area._px = px; area._uv = null;
    ori = orientation(px);
    note(`Satellite photo: zoom ${px.z} (${px.m.toFixed(2)} m per pixel), ${px.n.toLocaleString('en')} pixels inside the border. ` +
      `Painted grid direction ${ori.alpha.toFixed(1)}° (contrast ${ori.strength.toFixed(2)}×)`);
  } catch (e) {
    note('Satellite photo: could not be read (' + e.message + ')');
  }
  det.hist = ori ? ori.hist : null;
  det.alpha = ori ? ori.alpha : null;

  // candidate lane directions
  let candidates;
  if (oa) {
    let t = oa.theta;
    if (ori) { // nudge to the photo's grid if it's very close (photo is more exact)
      for (const c of [ori.alpha, ori.alpha + 90, ori.alpha - 90])
        if (Math.abs(G.norm180(c - t)) < 4) { t = G.norm180(c); break; }
    }
    candidates = [{ theta: t, from: 'OpenStreetMap lanes' }];
  } else if (ori && ori.strength > 1.15) {
    candidates = [{ theta: G.norm180(ori.alpha), from: 'photo grid' }, { theta: G.norm180(ori.alpha + 90), from: 'photo grid (turned 90°)' }];
  } else {
    candidates = [{ theta: edgeAngle, from: 'longest border edge' }, { theta: G.norm180(edgeAngle + 90), from: 'longest border edge (turned 90°)' }];
  }

  // fit the row/lane pattern for each direction
  let best = null;
  for (const c of candidates) {
    const rot = G.rotator(c.theta);
    const vs = poly.map((p) => rot.toUV(p.x, p.y).v);
    const vmin = Math.min(...vs), vmax = Math.max(...vs);
    const prof = px ? profileV(px, c.theta, vmin, vmax) : null;
    const centers = osm.segs.length ? osmCenters(osm.segs, c.theta) : [];
    let fit = prof ? fitPattern(prof) : null;
    if (prof && centers.length) {
      const phs = centers.map((ce) => (d, a, P) => ce.v - d - a / 2);
      const ofit = fitPattern(prof, phs);
      if (ofit && (!fit || ofit.score >= fit.score - 0.12)) fit = { ...ofit, osmAligned: true };
    }
    const score = fit ? fit.score : -1;
    note(`Direction ${c.theta.toFixed(1)}° (${c.from}): ` + (fit
      ? `best pattern = rows ${fit.d} m deep, lanes ${fit.a} m wide, match ${(fit.corr * 100).toFixed(0)}%`
      : 'no photo pattern'));
    if (!best || score > best.score) best = { ...c, fit, prof, centers, vmin, vmax, score };
  }

  // build the lane list
  const theta = best.theta;
  let d = 5, aW = 6, aisles = [];
  if (best.fit) {
    const f = best.fit;
    d = f.d; aW = f.a;
    const lv = levels(best.prof, f);
    det.levels = lv;
    for (let c = f.ph + f.d + f.a / 2 - Math.ceil((f.ph + f.d + f.a / 2 - best.vmin) / f.P + 1) * f.P; c < best.vmax + f.a; c += f.P) {
      const lo = Math.max(c - f.a / 2, best.vmin), hi = Math.min(c + f.a / 2, best.vmax);
      if (hi - lo < 0.3 * f.a) continue;
      // refine locally: move up to ±1.5 m to the plainest strip
      let bc = c, bm = Infinity;
      for (let s = -1.5; s <= 1.5; s += 0.25) {
        const r = meanE(best.prof, c + s - f.a / 2 + 0.5, c + s + f.a / 2 - 0.5);
        if (r.cover > 0.6 && r.mean < bm) { bm = r.mean; bc = c + s; }
      }
      aisles.push({ v: +bc.toFixed(2), w: f.a, src: 'photo' });
    }
  }
  // OpenStreetMap lanes win where they exist
  for (const ce of best.centers || []) {
    const near = aisles.find((a) => Math.abs(a.v - ce.v) < 3);
    if (near) { near.v = +ce.v.toFixed(2); near.src = 'OpenStreetMap'; } else aisles.push({ v: +ce.v.toFixed(2), w: aW, src: 'OpenStreetMap' });
  }
  aisles.sort((p, q) => p.v - q.v);
  for (let i = 1; i < aisles.length; i++) // never let two lanes overlap
    if (aisles[i].v - aisles[i - 1].v < aW + 1) { aisles.splice(i, 1); i--; }
  if (!aisles.length) {
    // no evidence at all: start a row at the border's edge and repeat the standard pattern
    const P = 2 * d + aW;
    for (let c = best.vmin + d + aW / 2; c < best.vmax - 1; c += P) aisles.push({ v: +c.toFixed(2), w: aW, src: 'guess' });
    note('No lanes found: guessed the standard pattern from the border (check it!)');
  }

  // roads crossing the lot at other angles (entrances, cross lanes) from OSM are cut out too
  const cuts = osm.segs
    .filter((s) => Math.abs(G.norm180((Math.atan2(s.by - s.ay, s.bx - s.ax) * 180) / Math.PI - theta)) > 12)
    .map((s) => ({ ax: +s.ax.toFixed(2), ay: +s.ay.toFixed(2), bx: +s.bx.toFixed(2), by: +s.by.toFixed(2), w: s.w }));

  const conf = best.fit ? best.fit.corr : 0;
  det.confidence = best.centers?.length ? Math.max(conf, 0.7) : conf;
  det.theta = theta;
  det.from = best.from;
  det.fit = best.fit ? { d: best.fit.d, a: best.fit.a, P: best.fit.P, ph: best.fit.ph, corr: best.fit.corr, osmAligned: !!best.fit.osmAligned } : null;
  det.profile = best.prof ? { E: best.prof.E, N: best.prof.N, vmin: best.prof.vmin, bin: best.prof.bin } : null;
  det.osmSpaces = osm.spaces;
  det.osmLanes = (best.centers || []).length;
  note(`Chosen: lanes run at ${theta.toFixed(1)}° (from ${best.from}), ${aisles.length} driving lane(s), ` +
    `${cuts.length} crossing road piece(s) cut out. Confidence ${(det.confidence * 100).toFixed(0)}%` +
    (det.confidence < 0.25 ? ' – LOW, please check the lanes on the map' : ''));

  area.angle = +theta.toFixed(2);
  area.d = d;
  area.aisleW = aW;
  area.aisles = aisles;
  area.cuts = cuts;
  area.cross = area.cross || [];
  area.det = det;
  return area;
}

// ---------- cross gaps: plain strips inside a parking row (cross lanes, islands) ----------
// photo pixels turned into the lot's (u, v) grid; cached until the lane direction changes
function ensureUV(area) {
  const px = area._px;
  if (!area._uv || area._uv.angle !== area.angle || area._uv.px !== px) {
    const rot = G.rotator(area.angle);
    const U = new Float32Array(px.n), V = new Float32Array(px.n);
    for (let i = 0; i < px.n; i++) { const r = rot.toUV(px.X[i], px.Y[i]); U[i] = r.u; V[i] = r.v; }
    area._uv = { angle: area.angle, px, U, V };
    area._stalls = new Map();
  }
  return area._uv;
}

// ---------- painted space lines under one canopy ----------
// Painted lines between parking spaces run across the row, sometimes a bit tilted
// (angled parking). Two clues along the canopy:
//   paint     = thin bright lines between spaces
//   car sides = edges running along the lines; cars sit centred between the lines,
//               so their sides make a bump around every line once blurred a bit
// For a tilt δ we "slide" every pixel along the line direction to the middle of the
// row, add up both clues along the canopy and try combs of lines (spacing W, start ph).
const DELTAS = [];
for (let d = -20; d <= 20.01; d += 2.5) DELTAS.push(+d.toFixed(1));
const WIDTHS = [];
for (let w = 2.3; w <= 3.101; w += 0.025) WIDTHS.push(+w.toFixed(3)); // standard spaces 2.5 m, wide ones up to 3 m

export function stallProfile(area, u0, u1, v0, v1) {
  const px = area._px;
  if (!px || !px.T || u1 - u0 < 7) return null;
  const { U, V } = ensureUV(area);
  const key = [u0, u1, v0, v1].map((x) => x.toFixed(2)).join('|');
  if (area._stalls.has(key)) return area._stalls.get(key);
  // pixels inside this canopy (without the outer 0.6 m: the line along the back of the row)
  const vlo = v0 + 0.6, vhi = v1 - 0.6, vc = (v0 + v1) / 2;
  const ar = (area.angle * Math.PI) / 180;
  const su = [], sv = [], sT = [], sM = [], sA = [];
  for (let i = 0; i < px.n; i++) {
    const v = V[i];
    if (v < vlo || v > vhi) continue;
    const u = U[i];
    if (u < u0 - 3 || u > u1 + 3) continue;
    su.push(u); sv.push(v - vc); sT.push(px.T[i]); sM.push(px.M[i]); sA.push((px.A[i] * Math.PI) / 180 - ar);
  }
  const bin = 0.05, pad = 0.5;
  const a = u0 - pad, nb = Math.ceil((u1 - u0 + 2 * pad) / bin);
  const smooth = (arr, N, r, s2) => {
    const raw = Array.from(arr, (e, i) => (N[i] ? e / N[i] : 0));
    return raw.map((_, i) => {
      let s = 0, w = 0;
      for (let k = -r; k <= r; k++) { const j = i + k; if (j < 0 || j >= nb) continue; const g = Math.exp(-(k * k) / s2); s += g * raw[j]; w += g; }
      return s / w;
    });
  };
  const zs = (arr) => {
    const m = arr.reduce((s, x) => s + x, 0) / nb;
    const d = Math.sqrt(arr.reduce((s, x) => s + (x - m) ** 2, 0) / nb) || 1;
    return arr.map((x) => (x - m) / d);
  };
  const profiles = new Map();
  const profileFor = (delta) => {
    if (profiles.has(delta)) return profiles.get(delta);
    const t = Math.tan((delta * Math.PI) / 180), dr = (delta * Math.PI) / 180;
    const P = new Float64Array(nb), C = new Float64Array(nb), N = new Float64Array(nb);
    for (let i = 0; i < su.length; i++) {
      const b = Math.floor((su[i] - sv[i] * t - a) / bin);
      if (b < 0 || b >= nb) continue;
      P[b] += sT[i];
      C[b] += sM[i] * Math.abs(Math.cos(sA[i] + dr)); // edges along the tilted lines
      N[b]++;
    }
    const pz = zs(smooth(P, N, 3, 4)), cz = zs(smooth(C, N, 10, 50));
    const prof = pz.map((x, i) => x + cz[i]);
    const mean = prof.reduce((s, x) => s + x, 0) / nb;
    const sd = Math.sqrt(prof.reduce((s, x) => s + (x - mean) ** 2, 0) / nb) || 1;
    const out = { prof, mean, sd };
    profiles.set(delta, out);
    return out;
  };
  // best start position for spacing W and tilt delta
  const bestPhase = (W, delta) => {
    const { prof, mean, sd } = profileFor(delta);
    const at = (u) => { const f = (u - a) / bin - 0.5, i = Math.floor(f), t = f - i; return i < 0 || i + 1 >= nb ? null : prof[i] * (1 - t) + prof[i + 1] * t; };
    let best = null;
    for (let ph = 0; ph < W; ph += 0.05) {
      let s = 0, k = 0;
      for (let u = u0 + ph; u <= u1; u += W) { const p = at(u); if (p !== null) { s += p; k++; } }
      if (k < 3) continue;
      const z = ((s / k - mean) / sd) * Math.sqrt(k / 8); // more lines that agree = more sure
      if (!best || z > best.z) best = { ph: u0 + ph, z, lines: k };
    }
    return best;
  };
  const out = { bestPhase, cache: new Map(), vc };
  area._stalls.set(key, out);
  return out;
}

// The whole lot uses one space width and one line tilt: pick the pair that fits best
// over all canopies together, then each canopy only finds where its lines start.
export function fitStalls(profiles) {
  const phaseAt = (p, W, d) => {
    const k = W + '|' + d;
    if (!p.cache.has(k)) p.cache.set(k, p.bestPhase(W, d));
    return p.cache.get(k);
  };
  const usable = profiles.filter(Boolean);
  if (!usable.length) return profiles.map(() => null);
  let best = { W: 2.5, d: 0, sum: -Infinity };
  for (const d of DELTAS) {
    for (const W of WIDTHS) {
      let sum = 0;
      for (const p of usable) { const b = phaseAt(p, W, d); if (b) sum += Math.max(0, b.z); }
      sum -= 0.02 * usable.length * (Math.abs(d) / 2.5); // straight lines win a tie
      if (sum > best.sum) best = { W, d, sum };
    }
  }
  const t = Math.tan((best.d * Math.PI) / 180);
  return profiles.map((p) => {
    if (!p) return null;
    const b = phaseAt(p, best.W, best.d);
    if (!b) return { found: false, z: 0 };
    const z = +b.z.toFixed(2);
    return b.z > 1.2 ? { W: best.W, ph: b.ph, t, tilt: best.d, vc: p.vc, z, found: true } : { found: false, z, tilt: best.d };
  });
}

// ---------- parts of the lot that face another way ----------
// The lot is cut into 6 m squares (in the main lane grid). In every square we measure the
// direction of the painted grid and parked cars around it. Squares that clearly turn away
// from the main grid (more than 9°) and agree with each other are grown into "parts".
// A curved row becomes a few parts, each a bit more turned than the last.
export const PART_CELL = 6;
export const partCell = (u, v) => Math.floor(u / PART_CELL) + ',' + Math.floor(v / PART_CELL);

export function findParts(area) {
  const px = area._px;
  if (!px || !px.A || !px.n) return [];
  const key = area.angle + '|' + px.n;
  if (area._parts && area._parts.key === key) return area._parts.list;
  const { U, V } = ensureUV(area);
  const ar = (area.angle * Math.PI) / 180;
  const rot = G.rotator(area.angle), { poly } = areaGeom(area);
  const raw = new Map();
  let totM = 0;
  for (let i = 0; i < px.n; i++) {
    const ci = Math.floor(U[i] / PART_CELL), cj = Math.floor(V[i] / PART_CELL), k = ci + ',' + cj;
    let c = raw.get(k);
    if (!c) raw.set(k, (c = { k, i: ci, j: cj, C: 0, S: 0, M: 0, n: 0 }));
    const f = 4 * ((px.A[i] * Math.PI) / 180 - ar); // the grid repeats every 90°, so 4× the angle
    c.C += px.M[i] * Math.cos(f); c.S += px.M[i] * Math.sin(f); c.M += px.M[i]; c.n++;
    totM += px.M[i];
  }
  const meanM = totM / px.n, full = (PART_CELL / px.m) ** 2; // pixels in a whole square
  // the grid repeats every 90°, so +44° and −44° are almost the same direction
  const diff90 = (a, b) => ((((a - b) % 90) + 135) % 90) - 45;
  // look at each square together with its neighbours (18 m window) so cars don't fool it
  for (const c of raw.values()) {
    let C = 0, S = 0, M = 0, n = 0;
    for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) {
      const o = raw.get(c.i + di + ',' + (c.j + dj));
      if (!o) continue;
      const w = di || dj ? 0.5 : 1;
      C += w * o.C; S += w * o.S; M += w * o.M; n += w * o.n;
    }
    c.d = (Math.atan2(S, C) / 4) * (180 / Math.PI); // turn from the main grid, −45…45°
    c.coh = M ? Math.hypot(C, S) / M : 0; // how clearly the square has one direction
    c.busy = n ? M / n / meanM : 0; // empty asphalt is calm
    // squares cut by the border count too (curved rows sit right along it)
    c.off = c.n >= 0.1 * full && n >= 0.6 * full && c.coh >= 0.12 && c.busy >= 0.5 && Math.abs(c.d) >= 9;
  }
  // grow parts from the clearest squares; a square joins if it's within 7° of the part's seed
  const owner = new Map();
  const seeds = [...raw.values()].filter((c) => c.off).sort((a, b) => b.coh * b.M - a.coh * a.M);
  const list = [];
  for (const s of seeds) {
    if (owner.has(s.k)) continue;
    const cells = [s], id = list.length;
    owner.set(s.k, id);
    for (let q = 0; q < cells.length; q++) {
      const c = cells[q];
      for (const [di, dj] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const o = raw.get(c.i + di + ',' + (c.j + dj));
        if (!o || !o.off || owner.has(o.k) || Math.abs(diff90(o.d, s.d)) > 7) continue;
        owner.set(o.k, id); cells.push(o);
      }
    }
    list.push({ id, cells });
  }
  const parts = [];
  for (const p of list) {
    if (p.cells.length < 3) { p.cells.forEach((c) => owner.delete(c.k)); continue; } // too small to matter
    let C = 0, S = 0;
    for (const c of p.cells) { C += c.C; S += c.S; }
    const delta = (Math.atan2(S, C) / 4) * (180 / Math.PI);
    // which way do the lanes run? Along the longer side of the part (a row is long and thin)
    let su = 0, sv = 0, suu = 0, svv = 0, suv = 0;
    for (const c of p.cells) { su += c.i; sv += c.j; suu += c.i * c.i; svv += c.j * c.j; suv += c.i * c.j; }
    const n = p.cells.length, cu = suu / n - (su / n) ** 2, cv = svv / n - (sv / n) ** 2, cuv = suv / n - (su / n) * (sv / n);
    const axis = (0.5 * Math.atan2(2 * cuv, cu - cv) * 180) / Math.PI; // long direction, from the main lanes
    const elong = Math.hypot(cu - cv, 2 * cuv) / (cu + cv || 1);
    const lineDiff = (a, b) => { const x = (((a - b) % 180) + 180) % 180; return Math.min(x, 180 - x); };
    // Rows hug the border (curved rows follow the curve), so if the part touches the border,
    // its lanes run along the nearest border edge. Otherwise: along the long side of the part.
    const mid = rot.toXY(((su / n) + 0.5) * PART_CELL, ((sv / n) + 0.5) * PART_CELL);
    let edge = null, ed = 14;
    for (let e = 0; e < poly.length; e++) {
      const a = poly[e], b = poly[(e + 1) % poly.length];
      const dist = G.distToSeg(mid.x, mid.y, a.x, a.y, b.x, b.y);
      if (dist < ed && Math.hypot(b.x - a.x, b.y - a.y) > 2) { ed = dist; edge = (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI - area.angle; }
    }
    const ref = edge !== null ? edge : elong > 0.3 ? axis : null;
    let turn = delta;
    if (ref !== null && lineDiff(ref, delta + 90) < lineDiff(ref, delta)) turn = delta + 90;
    const keys = new Set(p.cells.map((c) => c.k));
    // grow one square around it (row ends and the lane edge), but never into another part
    for (const c of p.cells) {
      for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) {
        const k = c.i + di + ',' + (c.j + dj), o = raw.get(k);
        if (!o || owner.has(k) || keys.has(k)) continue;
        if (o.coh >= 0.2 && Math.abs(o.d) < 5) continue; // clearly the main grid
        keys.add(k);
      }
    }
    keys.forEach((k) => owner.set(k, -1));
    parts.push({ angle: +G.norm180(area.angle + turn).toFixed(1), turn: +turn.toFixed(1), cells: keys, m2: keys.size * PART_CELL * PART_CELL, pseudo: null });
  }
  area._parts = { key, list: parts };
  return parts;
}

// Parking rows inside a part: strips of the part that are "busy" (cars, painted lines)
// when you look across its lanes. Each busy strip becomes one or more rows of depth d.
export function partRows(pa, part, d, cellAt) {
  const px = pa._px;
  const { U, V } = ensureUV(pa);
  const X = px.X, Y = px.Y;
  let vmin = Infinity, vmax = -Infinity;
  const inside = new Uint8Array(px.n);
  for (let i = 0; i < px.n; i++) {
    if (!part.cells.has(cellAt(X[i], Y[i]))) continue;
    inside[i] = 1;
    if (V[i] < vmin) vmin = V[i];
    if (V[i] > vmax) vmax = V[i];
  }
  if (!(vmax - vmin > 3)) return [];
  const bin = 0.5, nb = Math.ceil((vmax - vmin) / bin) + 1;
  const E = new Float64Array(nb), N = new Float64Array(nb);
  for (let i = 0; i < px.n; i++) {
    if (!inside[i]) continue;
    const b = Math.floor((V[i] - vmin) / bin);
    E[b] += px.M[i]; N[b]++;
  }
  const minN = 10;
  const val = Array.from(E, (e, i) => (N[i] >= minN ? e / N[i] : NaN));
  const sm = val.map((_, i) => {
    let s = 0, k = 0;
    for (let j = i - 2; j <= i + 2; j++) if (j >= 0 && j < nb && !Number.isNaN(val[j])) { s += val[j]; k++; }
    return k ? s / k : NaN;
  });
  const ok = sm.filter((x) => !Number.isNaN(x)).sort((a, b) => a - b);
  if (ok.length < 8) return [];
  const thr = (ok[Math.floor(ok.length * 0.25)] + ok[Math.floor(ok.length * 0.75)]) / 2;
  const rows = [];
  let start = -1;
  for (let i = 0; i <= nb; i++) {
    const busy = i < nb && !Number.isNaN(sm[i]) && sm[i] >= thr;
    if (busy && start < 0) start = i;
    if (!busy && start >= 0) {
      const a = vmin + start * bin, b = vmin + i * bin, len = b - a;
      if (len >= 0.6 * d) {
        const n = Math.max(1, Math.round(len / d)), mid = (a + b) / 2;
        for (let k = 0; k < n; k++) rows.push({ v0: mid - (n / 2) * d + k * d, v1: mid - (n / 2) * d + (k + 1) * d, side: 0 });
      }
      start = -1;
    }
  }
  return rows;
}

export function rowGaps(area, v0, v1, u0, u1) {
  const px = area._px, lv = area.det && area.det.levels;
  if (!px || !lv || lv.stall - lv.aisle < 0.12 * lv.stall) return [];
  const { U, V } = ensureUV(area);
  const bin = 1, nb = Math.ceil((u1 - u0) / bin) + 1;
  const E = new Float64Array(nb), N = new Float64Array(nb);
  for (let i = 0; i < px.n; i++) {
    const v = V[i];
    if (v < v0 + 0.5 || v > v1 - 0.5) continue;
    const b = Math.floor((U[i] - u0) / bin);
    if (b >= 0 && b < nb) { E[b] += px.M[i]; N[b]++; }
  }
  const thr = lv.aisle + 0.3 * (lv.stall - lv.aisle);
  const minN = Math.max(8, ((v1 - v0 - 1) / px.m) * (bin / px.m) * 0.4);
  const val = Array.from(E, (e, i) => (N[i] >= minN ? e / N[i] : NaN));
  const sm = val.map((_, i) => {
    let s = 0, k = 0;
    for (let j = i - 1; j <= i + 1; j++) if (j >= 0 && j < nb && !Number.isNaN(val[j])) { s += val[j]; k++; }
    return k ? s / k : NaN;
  });
  const gaps = [];
  let start = -1;
  for (let i = 0; i <= nb; i++) {
    const low = i < nb && !Number.isNaN(sm[i]) && sm[i] < thr;
    if (low && start < 0) start = i;
    if (!low && start >= 0) {
      if ((i - start) * bin >= 6) gaps.push({ u0: u0 + start * bin, u1: u0 + i * bin });
      start = -1;
    }
  }
  return gaps;
}
