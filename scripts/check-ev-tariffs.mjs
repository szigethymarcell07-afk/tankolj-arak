// Keeps the EV charging tariffs (src/data/evTariffs.json) fresh. Runs once a day in the price workflow.
//
//   node scripts/check-ev-tariffs.mjs            -> checks, updates, fails (exit 1) when something needs a human
//   node scripts/check-ev-tariffs.mjs --dry-run  -> the same, but writes nothing (a local try)
//
// Two kinds of sources (the review of 2026-12-15, docs/claude/adatforrasok-es-arak.md in the app repo):
// 1. Official tariff pages that are plain HTML, allowed by robots.txt and whose terms do not forbid it: MOL Plugee,
//    OMV eMotion, E.ON Drive (edri.com). Their prices are read and written into evTariffs.json automatically, but
//    only when every price was found and none moved more than MAX_JUMP; anything else leaves the file as it is and
//    fails the run (GitHub mails the owner), so a changed page or an odd number is looked at by a person.
// 2. Pages only watched (WATCH): the Mobiliti tables are images and IONITY has only a per-country line, so a summary
//    of each page (the image names, the Hungarian line on ionity.eu) is kept in src/data/evTariffWatch.json. When one
//    changes, the new summary is saved and the run fails once with what changed: a person then checks the prices and
//    edits evTariffs.json by hand.
// Left out on purpose: Shell (its terms of use forbid copying without written permission) and tolts.hu (its terms
// forbid automated copying or extraction of its content, 3.3). Tesla, Parkl, Penny and ALTE-GO have no usable
// official page, so they are checked by hand.
// One request per page a day, a User-Agent that says who we are (no browser disguise).

import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { withRetries } from './update-station-prices.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TARIFF_FILE = path.join(ROOT, 'src', 'data', 'evTariffs.json');
const WATCH_FILE = path.join(ROOT, 'src', 'data', 'evTariffWatch.json');
const HEADERS = { 'User-Agent': 'TankoljOkosan/1.0 (hobby iOS app; daily check of published EV charging tariffs)' };
const DRY_RUN = process.argv.includes('--dry-run');
export const MAX_JUMP = 0.3; // a price moving more than 30% at once is not taken over automatically
const PRICE_RANGE = [40, 600]; // Ft/kWh, a sanity bound

// ---- page text ----

export function pageText(html) {
  const decoded = html
    .replace(/<(script|style|noscript)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&#160;/g, ' ')
    .replace(/&ndash;|&#8211;/g, '–')
    .replace(/&amp;/g, '&')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&[a-z]+;/gi, ' ');
  return decoded.replace(/\s+/g, ' ').trim();
}

const num = (s) => Number(String(s).replace(/\s/g, ''));
const hash = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 12);

function need(m, what) {
  if (!m) throw new Error(`${what} nem található az oldalon (megváltozott az oldal?)`);
  return m;
}

// ---- 1. official pages: page text -> the network's bands, in evTariffs.json's own shape ----

export const OFFICIAL = {
  'MOL Plugee': {
    url: 'https://molplugee.hu/hu/araink',
    parse(text) {
      // The current table comes first; older tables (2021) further down use other labels
      const row = (label) => {
        const m = need(text.match(new RegExp(`${label}[^0-9]{0,40}?(\\d{2,3}) ?Ft/ ?kWh (\\d{2,3}) ?Ft/ ?kWh (\\d{2,3}) ?Ft/ ?kWh`, 'i')), label);
        return [num(m[1]), num(m[2]), num(m[3])];
      };
      const member = row('MOL move ár \\(green \\+ Silver\\)');
      const app = row('Regisztráltál már');
      const adhoc = row('Eseti felhasználó vagy');
      const rapidKw = num(need(text.match(/RAPID \(DC\) (\d{2,3}) ?KW/i), 'A RAPID (DC) teljesítményhatára')[1]);
      return [
        { dc: false, upToKw: null, adhoc: adhoc[0], app: app[0], member: member[0] },
        { dc: true, upToKw: rapidKw, adhoc: adhoc[1], app: app[1], member: member[1] },
        { dc: true, upToKw: null, adhoc: adhoc[2], app: app[2], member: member[2] }
      ];
    },
    // the per-minute fee in the note: a change is reported, not rewritten
    noteCheck: (text) => (/30 perc után további 0,5 Ft\/perc/.test(text) ? null : 'a DC percdíj szövege („30 perc után további 0,5 Ft/perc”) eltűnt vagy megváltozott: nézd meg a „note” mezőt')
  },
  'OMV eMotion': {
    url: 'https://www.omv.hu/hu/utazas/omv-emotion/dijcsomagok',
    parse(text) {
      const plus = need(text.match(/PREMIUM PLUS\b[^0-9]{0,60}?(\d{2,3}) ?Ft\/kWh (\d[\d ]{0,6}) ?Ft havidíj/), 'A PREMIUM PLUS díjcsomag');
      const premium = need(text.match(/PREMIUM\s*[–-]\s*[^0-9]{0,60}?(\d{2,3}) ?Ft\/kWh/), 'A PREMIUM díjcsomag');
      const basic = need(text.match(/BASIC\s+(\d{2,3}) ?Ft\/kWh/), 'A BASIC díjcsomag');
      const band = { upToKw: null, adhoc: num(basic[1]), app: num(premium[1]), member: num(plus[1]) };
      return [{ dc: false, ...band }, { dc: true, ...band }];
    },
    noteCheck(text, network) {
      const fee = need(text.match(/PREMIUM PLUS\b[^0-9]{0,60}?\d{2,3} ?Ft\/kWh (\d[\d ]{0,6}) ?Ft havidíj/), 'A PREMIUM PLUS havidíja')[1].trim();
      return network.memberNote?.includes(`${fee} Ft havidíj`) ? null : `a Premium Plus havidíja most ${fee} Ft: frissítsd a „memberNote” mezőt`;
    }
  },
  'E.ON Drive': {
    url: 'https://www.edri.com/hu-hu/tariffs',
    parse(text) {
      // three blocks: normal (AC and DC), fast DC, HPC; each with its kW range, night price and on-site day price
      const blocks = [...text.matchAll(/(\d{2,3}) ?[-–] ?(\d{2,3}) kW teljesítmény.{0,200}?Éjszakai töltési díj: (\d{2,3}) Ft\/ ?kWh.{0,120}?Ár helyszíni fizetés esetén (\d{2,3}) Ft\/ ?kWh/g)];
      if (blocks.length !== 3) throw new Error(`3 díjsáv helyett ${blocks.length} található az oldalon (megváltozott az oldal?)`);
      const [normal, fast, hpc] = blocks.map(m => ({ upTo: num(m[2]), night: num(m[3]), day: num(m[4]) }));
      return [
        { dc: false, upToKw: normal.upTo, adhoc: normal.day, night: normal.night },
        { dc: true, upToKw: normal.upTo, adhoc: normal.day, night: normal.night },
        { dc: true, upToKw: fast.upTo, adhoc: fast.day, night: fast.night },
        { dc: true, upToKw: null, adhoc: hpc.day, night: hpc.night }
      ];
    }
  }
};

const PRICE_KEYS = ['adhoc', 'app', 'member', 'night'];
const prices = (v) => (Array.isArray(v) ? v : [v]);

// What changed between the bands in the file and the ones read; the problems that block an automatic update
export function compareBands(oldBands, newBands) {
  const changes = [];
  const problems = [];
  if (oldBands.length !== newBands.length) problems.push(`a sávok száma ${oldBands.length} helyett ${newBands.length}`);
  newBands.forEach((nb, i) => {
    const ob = oldBands[i] || {};
    const at = `${nb.dc ? 'DC' : 'AC'}${nb.upToKw ? ` ${nb.upToKw} kW-ig` : ''}`;
    if (ob.dc !== nb.dc || ob.upToKw !== nb.upToKw) {
      changes.push(`${i + 1}. sáv: ${ob.dc ? 'DC' : 'AC'} ${ob.upToKw ?? '–'} kW → ${at}`);
      problems.push(`a ${i + 1}. sáv határa megváltozott (${ob.upToKw ?? 'nincs'} → ${nb.upToKw ?? 'nincs'} kW)`);
    }
    for (const k of PRICE_KEYS) {
      if (JSON.stringify(ob[k]) === JSON.stringify(nb[k])) continue;
      changes.push(`${at} ${k}: ${ob[k] ?? '–'} → ${nb[k] ?? '–'} Ft/kWh`);
      if (ob[k] == null || nb[k] == null) { problems.push(`${at}: a(z) „${k}” ár ${ob[k] == null ? 'megjelent' : 'eltűnt'}`); continue; }
      for (const [o, n] of prices(ob[k]).map((o, j) => [o, prices(nb[k])[j]])) {
        if (!(n >= PRICE_RANGE[0] && n <= PRICE_RANGE[1])) problems.push(`${at} ${k}: ${n} Ft/kWh nem lehet valódi ár`);
        else if (Math.abs(n - o) / o > MAX_JUMP) problems.push(`${at} ${k}: ${o} → ${n} Ft/kWh, több mint ${MAX_JUMP * 100}% ugrás`);
      }
    }
  });
  return { changes, problems };
}

// ---- 2. watched pages: page text -> a short summary; a different summary means a person should look ----

export const WATCH = {
  'mobiliti-dijak': {
    url: 'https://www.mobiliti.hu/emobilitas/nyilvanos-toltes/mennyiert-tolthetek-regisztralt-ugyfelkent/dijak',
    what: 'Mobiliti és Lidl díjtáblája (kép)',
    summary(html, text) {
      const images = [...html.matchAll(/src="([^"]*\/Content\/Images\/[^"]+)"/gi)].map(m => m[1].split('/').pop());
      if (!images.length) throw new Error('nincs díjtábla-kép az oldalon (megváltozott az oldal?)');
      const notes = [...text.matchAll(/\*{2,4} ?[^*]{5,160}/g)].map(m => m[0].trim()).join(' ');
      return `képek: ${images.join(', ')}; lábjegyzetek: ${hash(notes)}`;
    }
  },
  'mobiliti-lidl': {
    url: 'https://www.mobiliti.hu/emobilitas/nyilvanos-toltes/hol-tolthetek/lidl-toltok',
    what: 'Mobiliti Lidl-oldala',
    summary(html, text) {
      const body = need(text.match(/Utolsó módosítás.*?(?=Adatvédelem Minőségpolitika|$)/), 'Az oldal szövege')[0];
      return `szöveg: ${hash(body)}`;
    }
  },
  'ionity-hu': {
    url: 'https://www.ionity.eu/stories/why-are-charging-prices-changing-across-europe',
    what: 'IONITY magyar díjai (ionity.eu)',
    summary(html, text) {
      const m = need(text.match(/Hungary Subscription prices from HUF ([\d.,]+) ?\/kWh Direct\/ad-hoc prices up to HUF ([\d.,]+)/), 'A magyar sor');
      return `előfizetéssel ${Math.round(Number(m[1].replace(',', '')))}-tól, eseti legfeljebb ${Math.round(Number(m[2].replace(',', '')))} Ft/kWh`;
    }
  }
};

// ---- file format: the tariff file is edited by hand, so it is written back in its own layout ----

const inline = (v) => {
  if (Array.isArray(v)) return `[${v.map(inline).join(', ')}]`;
  if (v && typeof v === 'object') {
    const e = Object.entries(v);
    return e.length ? `{ ${e.map(([k, x]) => `${JSON.stringify(k)}: ${inline(x)}`).join(', ')} }` : '{}';
  }
  return JSON.stringify(v);
};
const HEAD_KEYS = ['abbr', 'color', 'textColor'];

export function formatTariffs(file) {
  const nets = Object.entries(file.networks).map(([name, n]) => {
    const lines = [];
    const head = HEAD_KEYS.filter(k => k in n).map(k => `${JSON.stringify(k)}: ${inline(n[k])}`);
    if (head.length) lines.push(`      ${head.join(', ')}`);
    for (const [k, v] of Object.entries(n)) {
      if (HEAD_KEYS.includes(k)) continue;
      if (k === 'bands') {
        lines.push(v.length ? `      "bands": [\n${v.map(b => `        ${inline(b)}`).join(',\n')}\n      ]` : '      "bands": []');
      } else lines.push(`      ${JSON.stringify(k)}: ${inline(v)}`);
    }
    return `    ${JSON.stringify(name)}: {\n${lines.join(',\n')}\n    }`;
  });
  const top = Object.entries(file).filter(([k]) => k !== 'networks').map(([k, v]) => `  ${JSON.stringify(k)}: ${inline(v)}`);
  return `{\n${[...top, `  "networks": {\n${nets.join(',\n')}\n  }`].join(',\n')}\n}\n`;
}

// ---- run ----

async function fetchText(url) {
  const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

export async function checkEvTariffs({ dryRun = false, log = console.log, fetchPage } = {}) {
  const get = fetchPage || ((url) => withRetries(() => fetchText(url), { log }));
  const raw = await fs.readFile(TARIFF_FILE, 'utf8');
  const tariffs = JSON.parse(raw);
  // a hand edit in another layout: the prices are still checked, but the file is not rewritten (it would be reformatted)
  const writable = formatTariffs(tariffs) === raw;
  const watchState = JSON.parse(await fs.readFile(WATCH_FILE, 'utf8').catch(() => 'null')) || { version: 1, pages: {} };

  const alerts = []; // need a person: fail the run
  const updated = [];
  if (!writable) alerts.push('az evTariffs.json formája eltér a megszokottól (kézi szerkesztés?), ezért a díjakat ellenőriztem, de nem írtam bele: igazítsd vissza a formát (README, „Töltési díjak frissítése”)');

  for (const [name, src] of Object.entries(OFFICIAL)) {
    const network = tariffs.networks[name];
    try {
      if (!network) throw new Error('nincs ilyen hálózat az evTariffs.json-ban');
      const text = pageText(await get(src.url));
      const bands = src.parse(text);
      const noteProblem = src.noteCheck?.(text, network);
      if (noteProblem) alerts.push(`${name}: ${noteProblem} (${src.url})`);
      const { changes, problems } = compareBands(network.bands, bands);
      if (!changes.length) { log(`${name}: változatlan.`); continue; }
      if (problems.length || !writable) {
        if (!problems.length) problems.push('a fájl formája miatt nem írhatok bele');
        alerts.push(`${name}: az oldal szerint változott (${changes.join('; ')}), de nem írtam át, mert ${problems.join('; ')}. Nézd meg kézzel: ${src.url}`);
        continue;
      }
      network.bands = bands;
      updated.push(`${name}: ${changes.join('; ')}`);
    } catch (e) {
      alerts.push(`${name}: nem sikerült kiolvasni (${e.message}). Nézd meg: ${src.url}`);
    }
  }

  const now = new Date().toISOString();
  let watchChanged = false;
  for (const [key, src] of Object.entries(WATCH)) {
    try {
      const html = await get(src.url);
      const summary = src.summary(html, pageText(html));
      const before = watchState.pages[key];
      if (!before) {
        log(`${src.what}: első ellenőrzés, kiinduló állapot elmentve.`);
      } else if (before.summary === summary) {
        log(`${src.what}: változatlan.`);
        continue;
      } else {
        alerts.push(`${src.what} megváltozott: „${before.summary}” → „${summary}”. Nézd meg, és ha kell, írd át kézzel az evTariffs.json-t: ${src.url}`);
      }
      watchState.pages[key] = { summary, since: now };
      watchChanged = true;
    } catch (e) {
      alerts.push(`${src.what}: nem sikerült ellenőrizni (${e.message}). Nézd meg: ${src.url}`);
    }
  }

  if (updated.length) {
    for (const u of updated) log(`::notice title=Töltési díj frissítve::${u}`);
    if (!dryRun) await fs.writeFile(TARIFF_FILE, formatTariffs(tariffs));
  }
  if (watchChanged && !dryRun) {
    watchState.checkedAt = now;
    await fs.writeFile(WATCH_FILE, `${JSON.stringify(watchState, null, 2)}\n`);
  }
  return { updated, alerts };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  checkEvTariffs({ dryRun: DRY_RUN }).then(({ alerts }) => {
    for (const a of alerts) console.log(`::error title=Töltési díjak::${a}`);
    if (alerts.length) process.exit(1);
  }).catch((e) => {
    console.error(`Töltési díjak: ${e.message}`);
    process.exit(1);
  });
}
