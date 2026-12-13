// A small satellite map drawn on a canvas (no libraries).
import * as G from './geo.js';

export const TILE_MAX_Z = 19;
export const tileUrl = (z, x, y) =>
  `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`;

export class MapView {
  constructor(canvas, onDraw) {
    this.cv = canvas;
    this.ctx = canvas.getContext('2d');
    this.onDraw = onDraw; // (ctx, map) => draws the overlay
    this.lat = 50.08; this.lon = 14.43; this.zoom = 15;
    this.tiles = new Map();
    this.queued = false;
    new ResizeObserver(() => this.resize()).observe(canvas);
    this.resize();
  }
  resize() {
    const r = this.cv.getBoundingClientRect();
    this.dpr = window.devicePixelRatio || 1;
    this.W = r.width; this.H = r.height;
    this.cv.width = Math.round(r.width * this.dpr);
    this.cv.height = Math.round(r.height * this.dpr);
    this.redraw();
  }
  // ----- coordinates -----
  center() { return { x: G.lonToX(this.lon, this.zoom), y: G.latToY(this.lat, this.zoom) }; }
  project(lat, lon) {
    const c = this.center();
    return { x: G.lonToX(lon, this.zoom) - c.x + this.W / 2, y: G.latToY(lat, this.zoom) - c.y + this.H / 2 };
  }
  unproject(sx, sy) {
    const c = this.center();
    return { lat: G.yToLat(sy - this.H / 2 + c.y, this.zoom), lon: G.xToLon(sx - this.W / 2 + c.x, this.zoom) };
  }
  metersPerPx() { return G.mpp(this.lat, this.zoom); }
  // ----- moving -----
  panBy(dx, dy) {
    const c = this.center();
    this.lon = G.xToLon(c.x - dx, this.zoom);
    this.lat = G.yToLat(c.y - dy, this.zoom);
    this.redraw();
  }
  zoomAt(sx, sy, newZoom) {
    newZoom = Math.max(3, Math.min(22, newZoom));
    const ll = this.unproject(sx, sy);
    this.zoom = newZoom;
    const p = this.project(ll.lat, ll.lon);
    this.panBy(sx - p.x, sy - p.y);
  }
  setView(lat, lon, zoom) { this.lat = lat; this.lon = lon; if (zoom) this.zoom = zoom; this.redraw(); }
  fitBounds(s, n, w, e, pad = 40) {
    for (let z = 21; z >= 3; z--) {
      const wpx = G.lonToX(e, z) - G.lonToX(w, z), hpx = G.latToY(s, z) - G.latToY(n, z);
      if (wpx <= this.W - 2 * pad && hpx <= this.H - 2 * pad) {
        this.zoom = z; break;
      }
      this.zoom = z;
    }
    this.lat = (s + n) / 2; this.lon = (w + e) / 2;
    this.redraw();
  }
  // ----- tiles -----
  tile(z, x, y) {
    const key = z + '/' + x + '/' + y;
    let t = this.tiles.get(key);
    if (!t) {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      t = { img, ok: false };
      img.onload = () => { t.ok = true; this.redraw(); };
      img.src = tileUrl(z, x, y);
      this.tiles.set(key, t);
      if (this.tiles.size > 700) this.tiles.delete(this.tiles.keys().next().value);
    }
    return t;
  }
  redraw() {
    if (this.queued) return;
    this.queued = true;
    requestAnimationFrame(() => { this.queued = false; this.draw(); });
  }
  draw() {
    const ctx = this.ctx;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.fillStyle = '#dfe6ee';
    ctx.fillRect(0, 0, this.W, this.H);
    const tz = Math.max(1, Math.min(TILE_MAX_Z, Math.round(this.zoom)));
    const scale = 2 ** (this.zoom - tz);
    const size = 256 * scale;
    const c = this.center();
    const ox = c.x - this.W / 2, oy = c.y - this.H / 2; // world px (at this.zoom) of the screen's top-left
    const n = 2 ** tz;
    const x0 = Math.floor(ox / size), x1 = Math.floor((ox + this.W) / size);
    const y0 = Math.max(0, Math.floor(oy / size)), y1 = Math.min(n - 1, Math.floor((oy + this.H) / size));
    ctx.imageSmoothingQuality = 'high';
    for (let ty = y0; ty <= y1; ty++) {
      for (let tx = x0; tx <= x1; tx++) {
        const wx = ((tx % n) + n) % n;
        const sx = tx * size - ox, sy = ty * size - oy;
        const t = this.tile(tz, wx, ty);
        if (t.ok) { ctx.drawImage(t.img, sx, sy, size + 0.5, size + 0.5); continue; }
        // not loaded yet: stretch a loaded parent tile meanwhile
        for (let up = 1; up <= 4 && tz - up >= 1; up++) {
          const p = this.tiles.get((tz - up) + '/' + (wx >> up) + '/' + (ty >> up));
          if (p && p.ok) {
            const k = 256 / 2 ** up;
            ctx.drawImage(p.img, (wx % 2 ** up) * k, (ty % 2 ** up) * k, k, k, sx, sy, size + 0.5, size + 0.5);
            break;
          }
        }
      }
    }
    if (this.onDraw) this.onDraw(ctx, this);
  }
}
