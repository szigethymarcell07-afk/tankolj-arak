// Builds _site/ for GitHub Pages: the files the TankoljOkosan app downloads at runtime.
//
//   node scripts/build-site.mjs
//
// _site/prices.json = { version, publishedAt, stationsGeneratedAt, stationPrices, officialPrices, priceReference, chargers,
//                      evTariffs }
//   stationPrices       per-station pump prices (src/data/stationPrices.json, scripts/update-station-prices.mjs), with
//                       `checkedAt` set to this run's successful check of the source (the file itself is only rewritten
//                       when a price changes, so its own checkedAt can be hours old)
//   officialPrices      the networks' own published prices, used with their permission (src/data/officialPrices.json,
//                       scripts/update-official-prices.mjs; today Auchan, auchan.hu, permission of 2026-12-10).
//                       Independent of STATION_PRICES. Left out when the file is missing or malformed.
//   priceReference      official national averages, fallback (src/data/priceReference.json, scripts/update-prices.mjs)
//   stationsGeneratedAt the station list the prices were matched to; the app compares it with its own
//   publishedAt         when this workflow run finished (the price files only change when a price changes)
//   chargers            { version, generatedAt, osmTimestamp, count, path } of _site/chargers.json: the app downloads
//                       that file (EV charging sites, scripts/build-chargers.mjs, daily) only when it is newer
//   evTariffs           the EV charging tariffs, src/data/evTariffs.json as is (edited by hand). Left out when the
//                       file has an error (the app keeps the tariffs it has); the run then fails so it gets noticed.
//   history             { version, from, updatedAt, national, stations, shards } of the price history (history/,
//                       scripts/price-history.mjs), published as _site/history/: the app downloads the national file
//                       for its chart and a station's shard for its detail sheet. Left out when there is none.
//
// STATION_PRICES=off (the repository variable, .github/workflows/update-prices.yml): without the per-station prices
// and the history made from them (benzinkutarak.hu's data, if they do not allow its use): prices.json has
// stationPrices: null, the app and the report server then use the national averages.

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SHARDS } from './price-history.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DATA = path.join(ROOT, 'src', 'data');
const OUT = path.join(ROOT, '_site');

const read = async (name) => JSON.parse(await fs.readFile(path.join(DATA, name), 'utf8'));
const STATION_PRICES = process.env.STATION_PRICES !== 'off';

const [stationPrices, priceReference, stations, chargers] = await Promise.all([
  STATION_PRICES ? read('stationPrices.json') : null,
  read('priceReference.json'),
  read('stations.json'),
  read('chargers.json')
]);
if (!Array.isArray(chargers?.chargers) || !chargers.meta?.generatedAt) throw new Error('Charger file is incomplete');
if ((STATION_PRICES && !stationPrices?.stations) || !priceReference?.averages) throw new Error('Price files are incomplete');

// The time of the last successful check of the source, written by update-station-prices.mjs on every run
const checkedMs = Number(await fs.readFile(path.join(ROOT, 'node_modules', '.cache', 'station-prices-checked'), 'utf8').catch(() => 0));
if (stationPrices && checkedMs > Date.parse(stationPrices.checkedAt)) stationPrices.checkedAt = new Date(checkedMs).toISOString();

// The networks' own prices: published whatever STATION_PRICES is; a missing or malformed file is left out
const officialPrices = await read('officialPrices.json').catch(() => null);
const officialOk = officialPrices?.version === 1 && Date.parse(officialPrices.checkedAt) > 0 && Object.keys(officialPrices.stations || {}).length > 0;
if (!officialOk) console.error('src/data/officialPrices.json is not published (missing or malformed)');

// The same rules as validEvTariffs in the app (src/data/evTariffs.js): a file the app would reject is not published
const PRICE_KEYS = ['adhoc', 'app', 'member', 'night'];
const isPrice = (v) => (typeof v === 'number' && v > 0) || (Array.isArray(v) && v.length === 2 && v.every(n => typeof n === 'number' && n > 0));
function tariffErrors(file) {
  const errors = [];
  if (file?.version !== 1) errors.push('"version" must be 1');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(file?.checked || '')) errors.push('"checked" must be a date like "2026-09-27"');
  if (!file?.networks?.['Egyéb töltő']) errors.push('the "Egyéb töltő" network (fallback) is missing');
  for (const [key, n] of Object.entries(file?.networks || {})) {
    if (typeof n?.abbr !== 'string' || typeof n?.color !== 'string') errors.push(`${key}: "abbr" and "color" are required`);
    if (!Array.isArray(n?.bands)) {
      errors.push(`${key}: "bands" must be a list`);
      continue;
    }
    n.bands.forEach((b, i) => {
      const at = `${key}, band ${i + 1}`;
      if (typeof b?.dc !== 'boolean') errors.push(`${at}: "dc" must be true or false`);
      if (!(b?.upToKw === null || (typeof b?.upToKw === 'number' && b.upToKw > 0))) errors.push(`${at}: "upToKw" must be a number or null`);
      if (!PRICE_KEYS.some(k => b?.[k] != null)) errors.push(`${at}: no price (${PRICE_KEYS.join(', ')})`);
      for (const k of PRICE_KEYS) if (b?.[k] != null && !isPrice(b[k])) errors.push(`${at}: "${k}" must be a number or [min, max]`);
    });
  }
  return errors;
}
let evTariffs = null;
let tariffProblems;
try {
  evTariffs = await read('evTariffs.json');
  tariffProblems = tariffErrors(evTariffs);
} catch (err) {
  tariffProblems = [`cannot be read: ${err.message}`];
}
if (tariffProblems.length) console.error(`src/data/evTariffs.json is not published:\n  ${tariffProblems.join('\n  ')}`);

// The price history as it is (scripts/update-history.mjs keeps it); none yet, or unreadable: not published
let history = null;
if (STATION_PRICES) try {
  const national = JSON.parse(await fs.readFile(path.join(ROOT, 'history', 'national.json'), 'utf8'));
  if (national?.version === 1 && Array.isArray(national.days)) {
    history = { version: 1, from: national.from, updatedAt: national.updatedAt, national: 'history/national.json', stations: 'history/stations/{shard}.json', shards: SHARDS };
  }
} catch (err) {
  if (err.code !== 'ENOENT') console.error(`history/ is not published: ${err.message}`);
}

const prices = {
  version: 1,
  publishedAt: new Date().toISOString(),
  stationsGeneratedAt: stations.meta?.generatedAt ?? null,
  stationPrices,
  ...(officialOk ? { officialPrices } : {}),
  priceReference,
  chargers: {
    version: 1,
    generatedAt: chargers.meta.generatedAt,
    osmTimestamp: chargers.meta.osmTimestamp,
    count: chargers.chargers.length,
    path: 'chargers.json'
  },
  ...(tariffProblems.length ? {} : { evTariffs }),
  ...(history ? { history } : {})
};

await fs.rm(OUT, { recursive: true, force: true });
await fs.mkdir(OUT, { recursive: true });
await fs.writeFile(path.join(OUT, 'prices.json'), JSON.stringify(prices));
await fs.writeFile(path.join(OUT, 'chargers.json'), JSON.stringify(chargers));
if (history) await fs.cp(path.join(ROOT, 'history'), path.join(OUT, 'history'), { recursive: true });
// The EU bulletin's weekly averages (history/official-averages.json, update-prices.mjs recordWeek): public, official
// data, published whatever STATION_PRICES is; the report server learns against them (server worker.js officialWeeks).
// 2026-12-11: with STATION_PRICES=off (since 2026-11-30) the whole history/ was left out, this file with it.
else await fs.mkdir(path.join(OUT, 'history'), { recursive: true }).then(() => fs.cp(path.join(ROOT, 'history', 'official-averages.json'), path.join(OUT, 'history', 'official-averages.json')))
  .catch((err) => console.error(`history/official-averages.json is not published: ${err.message}`));
// The app's privacy notice and support page (App Store Connect asks for both addresses): adatvedelem.html, tamogatas.html
await fs.cp(path.join(ROOT, 'pages'), OUT, { recursive: true });
await fs.writeFile(
  path.join(OUT, 'index.html'),
  `<!doctype html><meta charset="utf-8"><title>TankoljOkosan árak</title>
<p>A TankoljOkosan app üzemanyagár-adatai. Fájlok: <a href="prices.json">prices.json</a>, <a href="chargers.json">chargers.json</a>.
Frissítve: ${prices.publishedAt}. ${stationPrices ? `Kútárak forrása: ${stationPrices.source}, o` : 'O'}rszágos átlag: ${priceReference.source}.</p>
<p>A töltőlista (chargers.json): © OpenStreetMap-közreműködők, <a href="https://opendatacommons.org/licenses/odbl/1-0/">ODbL 1.0</a>.</p>\n`
);
console.log(stationPrices
  ? `_site/prices.json: ${stationPrices.count} priced stations (checked ${stationPrices.checkedAt}), averages of ${priceReference.date}`
  : `_site/prices.json: no station prices (STATION_PRICES=off), averages of ${priceReference.date}`);
if (officialOk) console.log(`_site/prices.json: official prices of ${Object.keys(officialPrices.stations).length} stations (checked ${officialPrices.checkedAt})`);
console.log(`_site/chargers.json: ${chargers.chargers.length} charging sites (OSM ${chargers.meta.osmTimestamp})`);
console.log(history ? `_site/history: since ${history.from}, updated ${history.updatedAt}` : '_site/history: none yet');
if (tariffProblems.length) {
  // The files above are still published (the prices keep flowing); the failed step makes the error visible in Actions
  process.exitCode = 1;
} else {
  console.log(`evTariffs: ${Object.keys(evTariffs.networks).length} networks (checked ${evTariffs.checked})`);
}
