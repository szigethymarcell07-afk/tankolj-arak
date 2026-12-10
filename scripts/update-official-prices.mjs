// Updates src/data/officialPrices.json with the pump prices the networks publish themselves, with their permission.
//
//   node scripts/update-official-prices.mjs          -> always downloads, fails (old file kept) on any problem
//   node scripts/update-official-prices.mjs --soft   -> skips when checked in the last FRESH_HOURS, never fails
//
// Today one network: Auchan (MH Benzinkutak Kft., written permission 2026-12-10: the data and logos on
// auchan.hu/benzinkutak may be used in the app; docs/claude/kiadas-elotti-teendok.md, „Az Auchan válasza”).
// Every station page of auchan.hu/benzinkutak is a Nuxt page whose payload (<script id="__NUXT_DATA__">, devalue
// format) lists all Auchan stations with their prices (pinia.storesAndPetrolsStore.petrolStations), so one request
// covers the country. robots.txt allows everything. The User-Agent says who we are (no browser disguise).
//
// Independent of the daily source (benzinkutarak.hu, STATION_PRICES): this file is used in every build, also in
// `npm run build:estimates`.
//
// Output: { version: 1, checkedAt, changedAt, networks: { [brand]: { name, url } }, stations: { [station id]:
// { [fuel]: Ft } }, since: { [station id]: { [fuel]: unix hour first seen at this price } }, unmatched: [names] }

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { withRetries } from './update-station-prices.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const OUT_FILE = path.join(ROOT, 'src', 'data', 'officialPrices.json');
const STATIONS_FILE = path.join(ROOT, 'src', 'data', 'stations.json');
const HEADERS = { 'User-Agent': 'TankoljOkosan/1.0 (hobby iOS app; hourly price refresh with the network\'s permission)' };
const SOFT = process.argv.includes('--soft');
export const FRESH_HOURS = 3;

const AUCHAN = {
  brand: 'Auchan',
  name: 'auchan.hu',
  url: 'https://auchan.hu/benzinkutak',
  // any station page carries the whole list; the slugs of the last run are tried after this one
  pages: ['mh-auchan-albertfalva-benzinkut'],
  // auchan.hu petrol token -> app fuel key (pb_gas_23 / pg_gas_11: bottled gas, Ft per bottle, not autogas)
  fuels: { petrol_95: 'benzin95', petrol_diesel: 'diesel', petrol_pro_100: 'premium95', petrol_smart_diesel: 'premiumDiesel' },
  minStations: 15,
  // the coordinates are the store's, 43-373 m from the station (2026-12-10)
  maxMatchM: 600
};

const PRICE_RANGE = [300, 1200]; // Ft/l, a sanity bound

function distanceM(a, b) {
  const R = 6371000;
  const r = (d) => (d * Math.PI) / 180;
  const h = Math.sin(r(b.lat - a.lat) / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(r(b.lng - a.lng) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

// Nuxt's payload: a flat JSON array where numbers inside objects and arrays point to other entries; ['Reactive', i]
// and similar wrap a value
export function reviveNuxt(html) {
  const m = html.match(/<script[^>]*id="__NUXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (!m) throw new Error('auchan.hu: no __NUXT_DATA__ in the page (the site changed?)');
  const arr = JSON.parse(m[1]);
  const memo = new Map();
  const WRAPPERS = new Set(['Reactive', 'ShallowReactive', 'Ref', 'ShallowRef', 'EmptyRef', 'NuxtError']);
  const rev = (i) => {
    if (typeof i !== 'number' || i < 0) return i;
    if (memo.has(i)) return memo.get(i);
    const v = arr[i];
    if (Array.isArray(v)) {
      if (WRAPPERS.has(v[0])) { const r = rev(v[1]); memo.set(i, r); return r; }
      if (['Set', 'Map', 'Date', 'RegExp', 'BigInt'].includes(v[0])) { memo.set(i, null); return null; }
      const out = [];
      memo.set(i, out);
      for (const x of v) out.push(rev(x));
      return out;
    }
    if (v && typeof v === 'object') {
      const o = {};
      memo.set(i, o);
      for (const [k, x] of Object.entries(v)) o[k] = rev(x);
      return o;
    }
    memo.set(i, v);
    return v;
  };
  return rev(0);
}

// The stations of an auchan.hu page: [{ name, slug, lat, lng, prices: { [fuel]: Ft } }]
export function auchanStations(html) {
  const list = reviveNuxt(html)?.pinia?.storesAndPetrolsStore?.petrolStations;
  if (!Array.isArray(list)) throw new Error('auchan.hu: no petrolStations in the payload (the site changed?)');
  return list.filter(Boolean).map((s) => {
    const c = s.address?.coordinates || {};
    let lat = Number(c.latitude);
    let lng = Number(c.longitude);
    if (!(lat > 0 && lng > 0)) {
      const q = decodeURIComponent(String(s.googleMapsLink || '')).match(/query=([\d.]+),([\d.]+)/);
      if (q) [lat, lng] = [Number(q[1]), Number(q[2])];
    }
    const prices = {};
    for (const p of Array.isArray(s.prices) ? s.prices : []) {
      const fuel = AUCHAN.fuels[p?.petrolToken];
      const gross = Number(p?.price?.gross);
      if (fuel && gross >= PRICE_RANGE[0] && gross <= PRICE_RANGE[1]) prices[fuel] = Math.round(gross);
    }
    return { name: String(s.name || ''), slug: String(s.slug || ''), lat, lng, prices };
  });
}

// Each source station to the nearest of our stations of the brand, within maxM, both ways the nearest (a store whose
// nearest station is another store's is left out: the M0 Sziget store, 2.7 km from the Csepel station)
export function matchStations(sources, ours, maxM) {
  const nearest = (p, list) => list.reduce((best, x) => {
    const m = distanceM(p, x);
    return !best || m < best.m ? { m, x } : best;
  }, null);
  const out = new Map();
  const unmatched = [];
  for (const s of sources) {
    const best = Number.isFinite(s.lat) ? nearest(s, ours) : null;
    const back = best && nearest(best.x, sources.filter(x => Number.isFinite(x.lat)));
    if (best && best.m <= maxM && back?.x === s) out.set(best.x.id, s);
    else unmatched.push(s.name);
  }
  return { matched: out, unmatched };
}

const hourOf = (ms) => Math.floor(ms / 3600e3);

async function fetchAuchan(previousSlugs) {
  const slugs = [...new Set([...AUCHAN.pages, ...previousSlugs])].slice(0, 4);
  let lastError;
  for (const slug of slugs) {
    try {
      const res = await fetch(`${AUCHAN.url}/${slug}`, { headers: HEADERS, signal: AbortSignal.timeout(30000) });
      if (!res.ok) throw new Error(`auchan.hu ${slug}: HTTP ${res.status}`);
      const list = auchanStations(await res.text());
      if (list.length < AUCHAN.minStations) throw new Error(`auchan.hu: only ${list.length} stations in the payload`);
      return list;
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError;
}

export async function updateOfficialPrices({ soft = false, log = console.log } = {}) {
  const previous = JSON.parse(await fs.readFile(OUT_FILE, 'utf8').catch(() => 'null'));
  if (soft && previous?.checkedAt && Date.now() - Date.parse(previous.checkedAt) < FRESH_HOURS * 3600e3) {
    log(`Hivatalos kútárak: friss (${previous.checkedAt}), kihagyva.`);
    return previous;
  }
  const stationsFile = JSON.parse(await fs.readFile(STATIONS_FILE, 'utf8'));
  const ours = (Array.isArray(stationsFile) ? stationsFile : stationsFile.stations).filter(s => s.brand === AUCHAN.brand);

  // A network error or 5xx is tried again (20 s, 1 and 3 minutes, as for the daily source); not with --soft
  const task = () => fetchAuchan(previous?.slugs?.[AUCHAN.brand] || []);
  const list = soft ? await task() : await withRetries(task, { log });
  const { matched, unmatched } = matchStations(list, ours, AUCHAN.maxMatchM);
  if (matched.size < AUCHAN.minStations - 1) throw new Error(`auchan.hu: only ${matched.size} stations matched`);

  const now = Date.now();
  const hour = hourOf(now);
  const stations = {};
  const since = {};
  for (const [id, s] of [...matched].sort(([a], [b]) => a.localeCompare(b))) {
    if (!Object.keys(s.prices).length) continue;
    stations[id] = s.prices;
    since[id] = Object.fromEntries(Object.entries(s.prices).map(([fuel, price]) => [
      fuel,
      previous?.stations?.[id]?.[fuel] === price && previous?.since?.[id]?.[fuel] ? previous.since[id][fuel] : hour
    ]));
  }
  const changed = JSON.stringify(stations) !== JSON.stringify(previous?.stations);
  const out = {
    version: 1,
    checkedAt: new Date(now).toISOString(),
    changedAt: changed || !previous?.changedAt ? new Date(now).toISOString() : previous.changedAt,
    networks: { [AUCHAN.brand]: { name: AUCHAN.name, url: AUCHAN.url } },
    stations,
    since,
    unmatched,
    slugs: { [AUCHAN.brand]: list.map(s => s.slug).filter(Boolean).slice(0, 6) }
  };
  await fs.writeFile(OUT_FILE, `${JSON.stringify(out)}\n`);
  log(`Hivatalos kútárak: ${Object.keys(stations).length} Auchan-kút${changed ? ', változott' : ''}${unmatched.length ? `; párosítatlan: ${unmatched.join(', ')}` : ''}.`);
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  updateOfficialPrices({ soft: SOFT }).catch((e) => {
    if (SOFT) {
      console.warn(`Hivatalos kútárak: nem sikerült (${e.message}), a régi fájl marad.`);
      return;
    }
    console.error(`Hivatalos kútárak: ${e.message}`);
    process.exit(1);
  });
}
