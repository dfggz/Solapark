// Solapark – shade designer server.
// No dependencies: needs only Node.js 18+.  Run:  node server.js
//
// Locally it listens on http://localhost:4790 (this PC only).
// On a host (Render, Railway, a VPS…) the host sets PORT, and the server then
// listens on all addresses so other devices can reach it.
//
// The server only does two things:
//   1. serves the files in public/
//   2. forwards a few lookups to free public services that browsers can't call
//      directly (address search, EU sun data, exchange rates, OpenStreetMap data),
//      and remembers the answers for a while so we don't spam those services.
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT) || 4790;
const HOST = process.env.HOST || (process.env.PORT ? '0.0.0.0' : '127.0.0.1');
const PUBLIC = path.join(__dirname, 'public');
const UA = 'Solapark-school-project/0.1 (solar carport shade designer)';

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

// ---------- small cache for outside lookups ----------
const cache = new Map(); // key -> { t, status, body }
async function cachedFetch(key, url, ttlMs, opts = {}) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.t < ttlMs) return hit;
  const r = await fetch(url, {
    method: opts.method || 'GET',
    body: opts.body,
    headers: { 'User-Agent': UA, Accept: 'application/json', ...(opts.headers || {}) },
    signal: AbortSignal.timeout(opts.timeout || 25000),
  });
  const body = await r.text();
  const entry = { t: Date.now(), status: r.status, body };
  if (r.ok) {
    cache.set(key, entry);
    if (cache.size > 800) cache.delete(cache.keys().next().value);
  }
  return entry;
}

// Nominatim (address search) allows max 1 request per second.
let nominatimQueue = Promise.resolve();
function nominatimSlot() {
  const p = nominatimQueue.then(() => new Promise((r) => setTimeout(r, 1100)));
  nominatimQueue = p;
  return p;
}

function num(v, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) return null;
  return n;
}

function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, {
    'Content-Type': type,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-cache',
  });
  res.end(body);
}
const sendJson = (res, status, obj) => send(res, status, JSON.stringify(obj));

// ---------- API ----------
const api = {
  // Address search → list of places
  async geocode(q) {
    const text = String(q.get('q') || '').trim().slice(0, 200);
    if (!text) return [400, { error: 'empty search' }];
    const key = 'geo:' + text.toLowerCase();
    if (!cache.has(key)) await nominatimSlot();
    const url = 'https://nominatim.openstreetmap.org/search?format=jsonv2&limit=6&q=' + encodeURIComponent(text);
    const r = await cachedFetch(key, url, 24 * 3600e3);
    if (r.status !== 200) return [502, { error: 'address search failed (' + r.status + ')' }];
    const list = JSON.parse(r.body).map((p) => ({
      name: p.display_name,
      lat: Number(p.lat),
      lon: Number(p.lon),
      bbox: p.boundingbox ? p.boundingbox.map(Number) : null, // [south, north, west, east]
    }));
    return [200, list];
  },

  // EU PVGIS sun data: yearly kWh produced by 1 kWp at this spot, tilt and direction
  async pvgis(q) {
    const lat = num(q.get('lat'), -90, 90), lon = num(q.get('lon'), -180, 180);
    const angle = num(q.get('angle'), 0, 90), aspect = num(q.get('aspect'), -180, 180);
    const loss = num(q.get('loss') ?? 14, 0, 50);
    if ([lat, lon, angle, aspect, loss].includes(null)) return [400, { error: 'bad numbers' }];
    const key = `pv:${lat.toFixed(3)}:${lon.toFixed(3)}:${angle}:${aspect}:${loss}`;
    const url = 'https://re.jrc.ec.europa.eu/api/v5_3/PVcalc?outputformat=json&peakpower=1' +
      `&lat=${lat}&lon=${lon}&angle=${angle}&aspect=${aspect}&loss=${loss}`;
    const r = await cachedFetch(key, url, 7 * 24 * 3600e3);
    if (r.status !== 200) {
      let msg = 'sun data not available here';
      try { msg = JSON.parse(r.body).message || msg; } catch {}
      return [502, { error: msg }];
    }
    const j = JSON.parse(r.body);
    const fixed = j.outputs.totals.fixed;
    return [200, {
      source: 'PVGIS ' + (j.inputs.meteo_data?.radiation_db || ''),
      yearly: fixed.E_y, // kWh per kWp per year
      monthly: j.outputs.monthly.fixed.map((m) => m.E_m),
      irradiation: fixed['H(i)_y'],
      loss,
    }];
  },

  // Exchange rates from the European Central Bank (via frankfurter.app)
  async rates() {
    const fallback = { date: 'fallback', rates: { EUR: 1, CZK: 24.5, USD: 1.08 } };
    try {
      const r = await cachedFetch('fx', 'https://api.frankfurter.app/latest?from=EUR&to=CZK,USD', 12 * 3600e3);
      if (r.status !== 200) return [200, fallback];
      const j = JSON.parse(r.body);
      return [200, { date: j.date, rates: { EUR: 1, ...j.rates } }];
    } catch {
      return [200, fallback];
    }
  },

  // OpenStreetMap roads and parking data inside a small box
  async osm(q) {
    const s = num(q.get('s'), -90, 90), w = num(q.get('w'), -180, 180);
    const n = num(q.get('n'), -90, 90), e = num(q.get('e'), -180, 180);
    if ([s, w, n, e].includes(null) || n <= s || e <= w) return [400, { error: 'bad box' }];
    if (n - s > 0.03 || e - w > 0.04) return [400, { error: 'area too big' }];
    const bb = `${s.toFixed(6)},${w.toFixed(6)},${n.toFixed(6)},${e.toFixed(6)}`;
    const query = `[out:json][timeout:12];(way["highway"](${bb});way["amenity"="parking_space"](${bb}););out geom;`;
    const key = 'osm:' + bb;
    // public Overpass servers; the main one is often overloaded, so try the quick mirrors first
    const mirrors = [
      'https://overpass.private.coffee/api/interpreter',
      'https://overpass.kumi.systems/api/interpreter',
      'https://overpass-api.de/api/interpreter',
    ];
    const hit = cache.get(key);
    if (hit && Date.now() - hit.t < 24 * 3600e3) return [200, hit.data];
    // two rounds: busy servers often answer a second later
    for (let round = 0; round < 2; round++) {
      if (round) await new Promise((r) => setTimeout(r, 1500));
      for (const m of mirrors) {
        try {
          const r = await fetch(m + '?data=' + encodeURIComponent(query), {
            headers: { 'User-Agent': UA, Accept: 'application/json' },
            signal: AbortSignal.timeout(7000),
          });
          if (r.status !== 200) continue;
          const j = JSON.parse(await r.text()); // an error page isn't JSON → next mirror
          if (!Array.isArray(j.elements)) continue;
          const ways = j.elements
            .filter((el) => el.type === 'way' && el.geometry)
            .map((el) => ({
              id: el.id,
              highway: el.tags?.highway || null,
              service: el.tags?.service || null,
              amenity: el.tags?.amenity || null,
              pts: el.geometry.map((g) => [g.lat, g.lon]),
            }));
          const data = { ways, server: new URL(m).host };
          cache.set(key, { t: Date.now(), data });
          return [200, data];
        } catch { /* try the next mirror */ }
      }
    }
    return [502, { error: 'the free OpenStreetMap servers are busy right now' }];
  },
};

// ---------- static files ----------
function serveStatic(req, res, urlPath) {
  let rel;
  try { rel = decodeURIComponent(urlPath); } catch { return send(res, 400, 'bad address', 'text/plain'); }
  if (rel === '/' || rel === '') rel = '/index.html';
  const file = path.normalize(path.join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC + path.sep)) return send(res, 403, 'forbidden', 'text/plain');
  fs.readFile(file, (err, data) => {
    if (err) return send(res, 404, 'not found', 'text/plain');
    send(res, 200, data, TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream');
  });
}

const server = http.createServer(async (req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'only GET', 'text/plain');
  let url;
  try { url = new URL(req.url, 'http://x'); } catch { return send(res, 400, 'bad address', 'text/plain'); } // never crash on junk addresses
  if (url.pathname.startsWith('/api/')) {
    const name = url.pathname.slice(5);
    const fn = Object.prototype.hasOwnProperty.call(api, name) ? api[name] : null;
    if (!fn) return sendJson(res, 404, { error: 'unknown api' });
    try {
      const [status, body] = await fn(url.searchParams);
      return sendJson(res, status, body);
    } catch (e) {
      return sendJson(res, 502, { error: 'lookup failed: ' + e.message });
    }
  }
  serveStatic(req, res, url.pathname);
});

server.listen(PORT, HOST, () => {
  const shown = HOST === '0.0.0.0' ? `port ${PORT}` : `http://localhost:${PORT}`;
  console.log(`Solapark shade designer running on ${shown}`);
});
