// The daily self-check (2026-12-11, .github/workflows/health.yml): exits 1 when anything is wrong, so the run fails
// and GitHub mails the owner, like a failed price update. Two sources:
// - PROBLEMS: lines the app's report server (a Cloudflare Worker) found in its own daily check (its database, whether
//   it could load the EU weeks, its list price); it starts this workflow with them. Only when something is wrong.
// - the checks here, on what anyone can read: the published prices.json and history/official-averages.json, and
//   whether the Worker still starts the hourly price runs (this repo's update-prices.yml runs, event workflow_dispatch).
// Written for a public log: no addresses of the server, nothing about anyone.
//   node scripts/health-check.mjs        (REPO=owner/name, GH_TOKEN optional: GitHub's API is public for a public repo)

const REPO = process.env.REPO || 'szigethymarcell07-afk/tankolj-arak';
const [owner, name] = REPO.split('/');
const SITE = `https://${owner}.github.io/${name}/`;
const PRICES_MAX_HOURS = 6; // hourly runs; GitHub's fallback schedule alone leaves gaps of up to 9 hours
const STARTED_MAX_HOURS = 4; // the Worker starts a price run every hour (its cron at :05)
const WEEK_MAX_DAYS = 18; // a Monday's bulletin is out ~3 days later: normally at most 10 days old, 17 with one skipped week (the year-end one)
// The averages are downloaded again every 6 hours; a failure only warns there (--soft). Without this, the bulletin's new
// date format (2026-12-16) came to light only from the 18-day limit above, ten days later
const FETCHED_MAX_HOURS = 48;
const HOUR = 3600e3;

const problems = (process.env.PROBLEMS || '').split('\n').map((l) => l.trim()).filter(Boolean);
const now = Date.now();
const hours = (t) => Math.round((now - Date.parse(t)) / HOUR);
const days = (d) => Math.round((now - Date.parse(`${d}T12:00:00Z`)) / (24 * HOUR));

async function get(url, headers = {}) {
  const res = await fetch(url, { headers: { 'user-agent': 'tankolj-arak health-check', ...headers }, signal: AbortSignal.timeout(30e3) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

try {
  const p = await get(`${SITE}prices.json?t=${now}`);
  if (!(hours(p.publishedAt) <= PRICES_MAX_HOURS)) problems.push(`A prices.json ${hours(p.publishedAt)} órája nem frissült (${p.publishedAt}).`);
  const ref = p.priceReference;
  if (!(hours(ref?.fetchedAt) <= FETCHED_MAX_HOURS)) problems.push(`Az EU-közlöny letöltése ${hours(ref?.fetchedAt)} órája nem sikerül (utoljára ${ref?.fetchedAt ?? '?'}): nem érhető el, vagy megváltozott a fájl felépítése (scripts/update-prices.mjs; az ok az Árfrissítés futásainak figyelmeztetésében).`);
  if (!ref?.date || !(days(ref.date) <= WEEK_MAX_DAYS)) problems.push(`Az országos átlag (EU-közlöny) ${ref?.date ?? '?'}-i, ${ref?.date ? days(ref.date) : '?'} napos.`);
} catch (e) {
  problems.push(`A prices.json nem olvasható (${e.message}).`);
}

try {
  const w = (await get(`${SITE}history/official-averages.json?t=${now}`)).weeks;
  const last = Array.isArray(w) ? w.at(-1)?.date : null;
  if (!last) problems.push('A history/official-averages.json üres vagy hibás.');
  else if (days(last) > WEEK_MAX_DAYS) problems.push(`A legutóbbi közzétett EU-heti átlag ${last}-i (${days(last)} napos).`);
} catch (e) {
  problems.push(`A history/official-averages.json nem olvasható (${e.message}); a szerver tanulása és a listaár továbbvitele ezen múlik.`);
}

try {
  const auth = process.env.GH_TOKEN ? { authorization: `Bearer ${process.env.GH_TOKEN}` } : {};
  const runs = await get(`https://api.github.com/repos/${REPO}/actions/workflows/update-prices.yml/runs?event=workflow_dispatch&per_page=1`,
    { accept: 'application/vnd.github+json', ...auth });
  const last = runs.workflow_runs?.[0]?.created_at;
  if (!last) problems.push('A szerver még egyszer sem indította el az árfrissítést.');
  else if (hours(last) > STARTED_MAX_HOURS) problems.push(`A szerver ${hours(last)} órája nem indította el az óránkénti árfrissítést (utoljára ${last}): leállt a Worker időzítője, vagy lejárt a GITHUB_TOKEN.`);
} catch (e) {
  problems.push(`A futások listája nem olvasható (${e.message}).`);
}

if (problems.length) {
  for (const p of problems) console.log(`::error::${p}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    const { appendFile } = await import('node:fs/promises');
    await appendFile(process.env.GITHUB_STEP_SUMMARY, `## Önellenőrzés: ${problems.length} hiba\n\n${problems.map((p) => `- ${p}`).join('\n')}\n`);
  }
  process.exit(1);
}
console.log('Minden rendben: prices.json, EU-heti átlagok, a szerver óránkénti indításai.');
