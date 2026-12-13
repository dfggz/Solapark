# Solapark – shade designer

Draw the border of a parking lot on a satellite photo. Solapark then:
1. finds the driving lanes, using OpenStreetMap data and the photo itself,
2. places solar shade canopies over the parking rows, leaving the lanes out,
3. works out solar shingles, power, energy per year (EU PVGIS sun data), steel, concrete,
   cables, EV chargers, cost and payback, and shows every step of the maths.

No dependencies: only Node.js 18 or newer.

## Run it on your PC
Double-click `start.bat`, or run `node server.js` and open http://localhost:4790.

## Put it online later (so phones and other networks can open it)
GitHub keeps the code, a host runs it. **GitHub Pages won't work**: it can't run `server.js`,
which does the address search, sun data, exchange rates and OpenStreetMap lookups.

1. **GitHub**: New repository → "uploading an existing file" → drag in `public/`, `server.js`,
   `package.json`, `README.md` (and `start.bat`) → Commit changes. `server.js` and `package.json` must be
   at the top level, not inside another folder.
2. **Render.com**: New → Web Service → connect the repository → Language: Node ·
   Build command: `npm install` · Start command: `node server.js` · Instance type: Free.
3. Open the `…onrender.com` address it gives you. Every new commit on GitHub is put online automatically.

The free version falls asleep after 15 minutes without visitors and takes up to a minute to wake,
so open it shortly before a presentation.

Railway, Fly.io or a VPS work too: start with `node server.js`.

The host sets `PORT` itself. When `PORT` is set, the server listens on all addresses.
Without it, the server stays local to this PC.

Projects are saved in each browser (localStorage). Use **Project → Save project to a file**
to move a project to another device.

## Data sources (free, please keep the credits shown on the map)
- Satellite photos: Esri World Imagery
- Addresses and roads: © OpenStreetMap contributors (Nominatim, Overpass)
- Sun data: EU JRC PVGIS
- Exchange rates: European Central Bank via frankfurter.app

## Files
- `server.js`: serves the page and forwards lookups (address search, sun data, rates, OSM roads)
- `public/js/map.js`: the satellite map
- `public/js/detect.js`: lane finding (OSM, photo analysis)
- `public/js/layout.js`: rows → canopies → panels and posts
- `public/js/calc.js`: all the maths and the assumptions list
- `public/js/app.js`: the page, tools and panels
