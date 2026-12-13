// Map maths: Web-Mercator tiles, local metre frames, polygon helpers.
export const R = 6378137;
const D2R = Math.PI / 180;

// ----- Web Mercator (256-px tiles) -----
export const worldSize = (z) => 256 * 2 ** z;
export const lonToX = (lon, z) => ((lon + 180) / 360) * worldSize(z);
export function latToY(lat, z) {
  const s = Math.sin(Math.max(-85.05, Math.min(85.05, lat)) * D2R);
  return (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * worldSize(z);
}
export const xToLon = (x, z) => (x / worldSize(z)) * 360 - 180;
export function yToLat(y, z) {
  const n = Math.PI - (2 * Math.PI * y) / worldSize(z);
  return Math.atan(Math.sinh(n)) / D2R;
}
// metres per pixel at a latitude and zoom
export const mpp = (lat, z) => (2 * Math.PI * R * Math.cos(lat * D2R)) / worldSize(z);

// ----- local frame in metres (x = east, y = north) around an origin -----
export function frame(o) {
  const c = Math.cos(o.lat * D2R);
  return {
    o,
    toXY: (lat, lon) => ({ x: (lon - o.lon) * D2R * R * c, y: (lat - o.lat) * D2R * R }),
    toLL: (x, y) => ({ lat: o.lat + y / (R * D2R), lon: o.lon + x / (R * c * D2R) }),
  };
}

// ----- rotation into the parking grid (u = along the driving lanes, v = across) -----
export function rotator(angleDeg) {
  const a = angleDeg * D2R, c = Math.cos(a), s = Math.sin(a);
  return {
    toUV: (x, y) => ({ u: x * c + y * s, v: -x * s + y * c }),
    toXY: (u, v) => ({ x: u * c - v * s, y: u * s + v * c }),
  };
}

// ----- polygons: arrays of {x, y} -----
export function polyArea(p) {
  let a = 0;
  for (let i = 0, j = p.length - 1; i < p.length; j = i++) a += (p[j].x + p[i].x) * (p[j].y - p[i].y);
  return Math.abs(a / 2);
}
export function pointInPoly(x, y, p) {
  let inside = false;
  for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
    const xi = p[i].x, yi = p[i].y, xj = p[j].x, yj = p[j].y;
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
export function distToSeg(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const l2 = dx * dx + dy * dy;
  let t = l2 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0;
  t = Math.max(0, Math.min(1, t));
  const qx = ax + t * dx, qy = ay + t * dy;
  return Math.hypot(px - qx, py - qy);
}
export function bbox(p) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const q of p) {
    if (q.x < x0) x0 = q.x; if (q.x > x1) x1 = q.x;
    if (q.y < y0) y0 = q.y; if (q.y > y1) y1 = q.y;
  }
  return { x0, y0, x1, y1 };
}

// A drawn border: points with an optional curve handle `c` on the segment that
// starts at that point (quadratic curve to the next point). Works on any objects
// that have the same keys (x/y or lat/lon) through `get`.
export function flatten(pts, closed, get, steps = 14) {
  const out = [];
  const n = pts.length;
  const segs = closed ? n : n - 1;
  for (let i = 0; i < n; i++) {
    const a = get(pts[i]);
    out.push(a);
    if (i >= segs) continue;
    const b = get(pts[(i + 1) % n]);
    if (pts[i].c) {
      const c = get(pts[i].c);
      for (let k = 1; k < steps; k++) {
        const t = k / steps, m = 1 - t;
        out.push({ x: m * m * a.x + 2 * m * t * c.x + t * t * b.x, y: m * m * a.y + 2 * m * t * c.y + t * t * b.y });
      }
    }
  }
  return out;
}
// point on a quadratic curve at t = 0.5 (where the curve handle is drawn)
export const curveMid = (a, c, b) => ({ x: 0.25 * a.x + 0.5 * c.x + 0.25 * b.x, y: 0.25 * a.y + 0.5 * c.y + 0.25 * b.y });
// control point that makes the curve pass through m at t = 0.5
export const ctrlFromMid = (a, m, b) => ({ x: 2 * m.x - 0.5 * (a.x + b.x), y: 2 * m.y - 0.5 * (a.y + b.y) });

export const centroidLL = (pts) => ({
  lat: pts.reduce((s, p) => s + p.lat, 0) / pts.length,
  lon: pts.reduce((s, p) => s + p.lon, 0) / pts.length,
});
export const norm180 = (a) => { a = ((a % 180) + 180) % 180; return a > 90 ? a - 180 : a; };
