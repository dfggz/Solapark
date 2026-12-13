// All the maths, written so every result shows how it was worked out.
// Prices are entered in euros; the page converts them to the chosen currency.

export const ASSUMPTIONS = [
  // the roof is made of 1 m² solar shingles from our partner company
  ['Solar shingles', 'panelW', 'Shingle width', 'm', 1],
  ['Solar shingles', 'panelH', 'Shingle length', 'm', 1],
  ['Solar shingles', 'panelWp', 'Shingle power (like a normal panel: ~220 W per m²)', 'W', 220],
  ['Solar shingles', 'panelKg', 'Shingle weight', 'kg', 11],
  ['Layout', 'stallW', 'Parking space width', 'm', 2.5],
  ['Layout', 'minCanopy', 'Shortest canopy', 'm', 5],
  ['Layout', 'maxSpan', 'Max distance between posts', 'm', 7.5],
  ['Layout', 'tilt', 'Roof tilt', '°', 7],
  ['Energy', 'loss', 'System losses (cables, heat, dirt)', '%', 14],
  ['Steel', 'postH', 'Post length incl. base plate', 'm', 3.8],
  ['Steel', 'postKgS', 'Post steel, single canopy (HEA 200)', 'kg/m', 42.3],
  ['Steel', 'postKgD', 'Post steel, double canopy (HEB 240)', 'kg/m', 83.2],
  ['Steel', 'beamKgS', 'Roof beam, single canopy (IPE 240)', 'kg/m', 30.7],
  ['Steel', 'beamKgD', 'Roof beam, double canopy (IPE 300)', 'kg/m', 42.2],
  ['Steel', 'purlinGap', 'Distance between purlins', 'm', 1.2],
  ['Steel', 'purlinKg', 'Purlin steel (Z 200)', 'kg/m', 6.5],
  ['Steel', 'joints', 'Extra for plates, bolts, bracing', '%', 10],
  ['Foundations', 'footS', 'Concrete per post, single canopy', 'm³', 0.9],
  ['Foundations', 'footD', 'Concrete per post, double canopy', 'm³', 1.6],
  ['Foundations', 'rebar', 'Rebar (steel bars) in the concrete', 'kg/m³', 80],
  ['Electrical', 'dcac', 'Solar power ÷ inverter power', '×', 1.2],
  ['Electrical', 'invKw', 'Size of one inverter', 'kW', 50],
  ['Electrical', 'dcPerPanel', 'DC cable per shingle', 'm', 1.5],
  ['Electrical', 'acRoute', 'AC cable detour factor', '×', 1.3],
  ['EV charging', 'spacesPerAC', 'Shaded spaces per 22 kW charger', '', 10],
  ['EV charging', 'kwpPerDC', 'kWp per 150 kW fast charger', 'kWp', 250],
  ['EV charging', 'evKwh100', 'Electric car use per 100 km', 'kWh', 17],
  ['EV charging', 'chargeKwh', 'Energy per charging stop', 'kWh', 25],
  ['Comparisons', 'homeKwh', 'Electricity of one home per year', 'kWh', 3500],
  ['Comparisons', 'co2', 'CO₂ of grid electricity', 'kg/kWh', 0.4],
  ['Prices (in €)', 'pShingleCzk', 'One solar shingle (partner contract, in Kč)', 'Kč', 800],
  ['Prices (in €)', 'pInv', 'Inverters', '€/kW', 70],
  ['Prices (in €)', 'pSteel', 'Steel, made and galvanised', '€/kg', 2.8],
  ['Prices (in €)', 'pConcrete', 'Concrete, poured', '€/m³', 160],
  ['Prices (in €)', 'pRebar', 'Rebar', '€/kg', 1.2],
  ['Prices (in €)', 'pMount', 'Clamps and rails per shingle', '€', 5],
  ['Prices (in €)', 'pDC', 'DC cable', '€/m', 1.5],
  ['Prices (in €)', 'pAC', 'AC cable (thick)', '€/m', 30],
  ['Prices (in €)', 'pACcharger', 'One 22 kW charger', '€', 2500],
  ['Prices (in €)', 'pDCcharger', 'One 150 kW fast charger', '€', 45000],
  ['Prices (in €)', 'pLabour', 'Building work (cranes, crew, electricians)', '€/W', 0.3],
  ['Prices (in €)', 'design', 'Design, permits, grid connection', '%', 10],
  ['Prices (in €)', 'risk', 'Safety margin', '%', 10],
  ['Prices (in €)', 'pPower', 'Value of 1 kWh (business price, saved or sold)', '€/kWh', 0.15],
].map(([group, key, label, unit, value]) => ({ group, key, label, unit, value }));

export const defaultAssumptions = () => Object.fromEntries(ASSUMPTIONS.map((a) => [a.key, a.value]));

// rough yearly yield when the EU sun data can't be reached
export const roughYield = (lat) => Math.round(Math.max(700, Math.min(1700, 1300 - 14 * (Math.abs(lat) - 35))));

export function calculate(items, A, money, placed = [], czkPerEur = 24.5) {
  const price = (eur) => money(eur, true); // unit prices keep their decimals
  // items: [{ name, lay, energy: { yearly, source, rough }, hubDist(canopy) }]
  const fmt = (x, d = 0) => Number(x).toLocaleString('en', { minimumFractionDigits: d, maximumFractionDigits: d });
  const groups = [];
  let cur;
  const group = (title) => { cur = { title, steps: [] }; groups.push(cur); };
  const step = (label, formula, value, strong) => cur.steps.push({ label, formula, value, strong });

  const cans = items.flatMap((it) => it.lay.canopies.map((c) => ({ ...c, item: it })));
  const doubles = cans.filter((c) => c.type === 'double'), singles = cans.filter((c) => c.type === 'single');
  const sum = (arr, f) => arr.reduce((s, x) => s + f(x), 0);

  // ----- the lot -----
  group('The lot');
  const lotM2 = sum(items, (it) => it.lay.areaM2);
  step('Area inside the border(s)', items.map((it) => fmt(it.lay.areaM2) + ' m²').join(' + ') || '0', fmt(lotM2) + ' m²');
  const lanes = sum(items, (it) => (it.area.aisles || []).length);
  step('Driving lanes left out', `${lanes} lane(s) found`, lanes);
  const shadeM2 = sum(cans, (c) => c.L * c.D);
  step('Canopies', `${doubles.length} double (2 rows of cars) + ${singles.length} single`, cans.length);
  step('Shaded area', cans.length ? `Σ length × depth of each canopy` : '—', fmt(shadeM2) + ' m²');
  step('Share of the lot that gets shade', `${fmt(shadeM2)} ÷ ${fmt(lotM2)}`, lotM2 ? fmt((100 * shadeM2) / lotM2, 0) + ' %' : '—');
  const spaces = sum(cans, (c) => c.spaces);
  step('Parking spaces in the shade', `Σ floor(canopy length ÷ ${A.stallW} m) × rows`, fmt(spaces), true);

  // ----- panels & power -----
  group('Solar shingles and power');
  const panels = sum(cans, (c) => c.panels.n);
  step('Solar shingles', `Σ (shingles along × shingles across) per canopy, each ${A.panelW} × ${A.panelH} m`, fmt(panels), true);
  const kWp = (panels * A.panelWp) / 1000;
  step('Peak power', `${fmt(panels)} shingles × ${A.panelWp} W`, fmt(kWp, 1) + ' kWp', true);
  step('Solar roof area', `${fmt(panels)} × ${A.panelW} m × ${A.panelH} m`, fmt(panels * A.panelW * A.panelH) + ' m²');
  step('Weight of the shingles', `${fmt(panels)} × ${A.panelKg} kg`, fmt((panels * A.panelKg) / 1000, 1) + ' t');

  // ----- energy -----
  group('Energy per year');
  let kWh = 0;
  for (const it of items) {
    const p = sum(it.lay.canopies, (c) => c.panels.n);
    if (!p) continue;
    const k = (p * A.panelWp) / 1000;
    const e = it.energy;
    const y = e ? e.yearly : null;
    const facing = `roof tilted ${A.tilt}°, facing ${compassName(it.lay.facing)} (${Math.round(it.lay.facing)}°)`;
    step(`${it.name}: sun yield`, (e ? (e.rough ? 'ROUGH guess from latitude (sun data not loaded)' : e.source) : 'loading…') + ', ' + facing, y ? fmt(y) + ' kWh per kWp' : '…');
    if (y) {
      step(`${it.name}: energy`, `${fmt(k, 1)} kWp × ${fmt(y)} kWh/kWp`, fmt((k * y) / 1000, 1) + ' MWh');
      kWh += k * y;
    }
  }
  step('Energy per year', 'sum of the areas', fmt(kWh / 1000, 1) + ' MWh', true);
  step('Energy per day (average)', `${fmt(kWh)} kWh ÷ 365`, fmt(kWh / 365) + ' kWh');

  group('What that energy can do');
  step('Electric car kilometres per year', `${fmt(kWh)} kWh ÷ ${A.evKwh100} kWh × 100 km`, fmt((kWh / A.evKwh100) * 100) + ' km', true);
  step('Car charging stops per day', `${fmt(kWh / 365)} kWh ÷ ${A.chargeKwh} kWh`, fmt(kWh / 365 / A.chargeKwh, 1));
  step('Homes it could power', `${fmt(kWh)} kWh ÷ ${fmt(A.homeKwh)} kWh`, fmt(kWh / A.homeKwh, 1));
  step('CO₂ saved per year', `${fmt(kWh)} kWh × ${A.co2} kg`, fmt((kWh * A.co2) / 1000, 1) + ' t', true);

  // ----- steel -----
  group('Steel structure');
  const postsD = sum(doubles, (c) => c.posts.length), postsS = sum(singles, (c) => c.posts.length);
  step('Posts', `each canopy: posts every ≤ ${A.maxSpan} m → ${postsD} (double) + ${postsS} (single)`, fmt(postsD + postsS));
  const postKg = postsD * A.postH * A.postKgD + postsS * A.postH * A.postKgS;
  step('Post steel', `${postsD} × ${A.postH} m × ${A.postKgD} kg/m + ${postsS} × ${A.postH} m × ${A.postKgS} kg/m`, fmt(postKg) + ' kg');
  const beamKg = sum(doubles, (c) => c.posts.length * c.D * A.beamKgD) + sum(singles, (c) => c.posts.length * c.D * A.beamKgS);
  step('Roof beams (one on every post, as long as the canopy is deep)', `Σ posts × depth × kg/m`, fmt(beamKg) + ' kg');
  const purlinM = sum(cans, (c) => (Math.ceil(c.D / A.purlinGap) + 1) * c.L);
  step('Purlins (the rails the shingles sit on)', `Σ (depth ÷ ${A.purlinGap} m + 1 lines) × length`, fmt(purlinM) + ' m');
  const purlinKg = purlinM * A.purlinKg;
  step('Purlin steel', `${fmt(purlinM)} m × ${A.purlinKg} kg/m`, fmt(purlinKg) + ' kg');
  const steelKg = (postKg + beamKg + purlinKg) * (1 + A.joints / 100);
  step('Total steel', `(${fmt(postKg)} + ${fmt(beamKg)} + ${fmt(purlinKg)}) × ${1 + A.joints / 100}`, fmt(steelKg / 1000, 1) + ' t', true);

  // ----- foundations -----
  group('Foundations');
  const concrete = postsD * A.footD + postsS * A.footS;
  step('Concrete', `${postsD} × ${A.footD} m³ + ${postsS} × ${A.footS} m³`, fmt(concrete, 1) + ' m³', true);
  const rebarKg = concrete * A.rebar;
  step('Rebar', `${fmt(concrete, 1)} m³ × ${A.rebar} kg/m³`, fmt(rebarKg) + ' kg');
  step('Concrete trucks (8 m³ each)', `${fmt(concrete, 1)} ÷ 8`, fmt(Math.ceil(concrete / 8)));

  // ----- electrical -----
  group('Electrical');
  const acKw = kWp / A.dcac;
  step('Inverter power', `${fmt(kWp, 1)} kWp ÷ ${A.dcac}`, fmt(acKw, 1) + ' kW');
  const inverters = kWp > 0 ? Math.ceil(acKw / A.invKw) : 0;
  step('Inverters', `${fmt(acKw, 1)} kW ÷ ${A.invKw} kW, rounded up`, fmt(inverters));
  const dcM = panels * A.dcPerPanel;
  step('DC cable', `${fmt(panels)} shingles × ${A.dcPerPanel} m`, fmt(dcM) + ' m');
  const acM = sum(cans, (c) => c.hubDist || 0) * A.acRoute;
  step('AC cable to the main switchboard', `Σ straight distance from each canopy to the middle × ${A.acRoute}`, fmt(acM) + ' m');

  group('EV charging');
  let acChargers, dcChargers;
  if (placed.length) {
    // the chargers you put on the map
    acChargers = placed.filter((c) => c.type !== 'dc').length;
    dcChargers = placed.filter((c) => c.type === 'dc').length;
    step('22 kW chargers', 'placed by you on the map', fmt(acChargers), true);
    step('150 kW fast chargers', 'placed by you on the map', fmt(dcChargers), true);
  } else {
    acChargers = Math.floor(spaces / A.spacesPerAC);
    step('22 kW chargers (estimate)', `${fmt(spaces)} shaded spaces ÷ ${A.spacesPerAC} · place your own with the Chargers tool`, fmt(acChargers));
    dcChargers = Math.floor(kWp / A.kwpPerDC);
    step('150 kW fast chargers (estimate)', `${fmt(kWp, 1)} kWp ÷ ${A.kwpPerDC} kWp, rounded down`, fmt(dcChargers));
  }
  const nCh = acChargers + dcChargers;
  step('Charging power if all are used at once', `${acChargers} × 22 kW + ${dcChargers} × 150 kW`, fmt(acChargers * 22 + dcChargers * 150) + ' kW');
  if (nCh) step('Solar energy per charger per day', `${fmt(kWh / 365)} kWh ÷ ${nCh} chargers`, fmt(kWh / 365 / nCh) + ' kWh');

  // ----- cost -----
  group('Cost');
  const c = {};
  const cost = (key, label, formula, eur) => { c[key] = eur; step(label, formula, money(eur)); };
  // the shingle price is fixed in Kč by the contract, so it's turned into € at today's rate
  cost('panels', 'Solar shingles (partner contract)', `${fmt(panels)} shingles × ${fmt(A.pShingleCzk)} Kč (1 € = ${fmt(czkPerEur, 2)} Kč)`, (panels * A.pShingleCzk) / czkPerEur);
  cost('mount', 'Clamps and rails', `${fmt(panels)} × ${price(A.pMount)}`, panels * A.pMount);
  cost('inv', 'Inverters', `${fmt(acKw, 1)} kW × ${price(A.pInv)}`, acKw * A.pInv);
  cost('steel', 'Steel', `${fmt(steelKg)} kg × ${price(A.pSteel)}`, steelKg * A.pSteel);
  cost('concrete', 'Concrete', `${fmt(concrete, 1)} m³ × ${price(A.pConcrete)}`, concrete * A.pConcrete);
  cost('rebar', 'Rebar', `${fmt(rebarKg)} kg × ${price(A.pRebar)}`, rebarKg * A.pRebar);
  cost('cable', 'Cables', `${fmt(dcM)} m × ${price(A.pDC)} + ${fmt(acM)} m × ${price(A.pAC)}`, dcM * A.pDC + acM * A.pAC);
  cost('labour', 'Building work', `${fmt(kWp * 1000)} W × ${price(A.pLabour)}`, kWp * 1000 * A.pLabour);
  const base = Object.values(c).reduce((s, x) => s + x, 0);
  cost('design', 'Design, permits, grid connection', `${money(base)} × ${A.design} %`, (base * A.design) / 100);
  const sub = base + c.design;
  cost('risk', 'Safety margin', `${money(sub)} × ${A.risk} %`, (sub * A.risk) / 100);
  const solarTotal = sub + c.risk;
  step('Solar shades total', 'sum of the lines above', money(solarTotal), true);
  step('Per kWp', `${money(solarTotal)} ÷ ${fmt(kWp, 1)} kWp`, kWp ? money(solarTotal / kWp) : '—');
  const chargers = acChargers * A.pACcharger + dcChargers * A.pDCcharger;
  step('EV chargers (extra)', `${acChargers} × ${money(A.pACcharger)} + ${dcChargers} × ${money(A.pDCcharger)}`, money(chargers));
  step('Everything together', `${money(solarTotal)} + ${money(chargers)}`, money(solarTotal + chargers), true);

  group('Pays for itself in…');
  const value = kWh * A.pPower;
  step('Value of the energy per year', `${fmt(kWh)} kWh × ${price(A.pPower)}`, money(value), true);
  const payback = value ? solarTotal / value : Infinity;
  step('Payback time (solar shades only)', `${money(solarTotal)} ÷ ${money(value)} per year`, Number.isFinite(payback) ? fmt(payback, 1) + ' years' : '—', true);
  step('Value over 25 years', `${money(value)} × 25 years × 0.94 (shingles age a little)`, money(value * 25 * 0.94));

  return {
    groups,
    totals: { lotM2, shadeM2, spaces, panels, kWp, kWh, steelKg, concrete, solarTotal, chargers, payback, co2t: (kWh * A.co2) / 1000, canopies: cans.length },
  };
}

export function compassName(deg) {
  const names = ['north', 'north-east', 'east', 'south-east', 'south', 'south-west', 'west', 'north-west'];
  return names[Math.round(((deg % 360) + 360) % 360 / 45) % 8];
}
