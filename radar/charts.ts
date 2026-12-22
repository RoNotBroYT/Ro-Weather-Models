/**
 * Draws the Charts page (GFS) into Backblaze, so the site's server never draws charts.
 * Runs as the "charts" machine of the Radar workflow (every 5 min, ~4 min of work each);
 * a new GFS run fills in over the following runs, nearest hours first.
 *
 * Keys (served by radar.ro-weather.app):
 *   gfs/meta.json                                  newest run + which hours are ready
 *   gfs/tile/<layer>/<run>/<lead>/<z>/<x>/<y>.webp  colour fill (drawn at 2x)
 *   gfs/isobars/<run>/<lead>.json
 *   gfs/contours/<layer>/<run>/<lead>.json
 *   gfs/windgrid/<run>/<lead>.json
 *
 * Space (free plan is 10 GB, shared with radar): only the run on show is kept, to +120 h;
 * older chart runs are deleted as soon as a newer one is on show (15 Nov: the cap was hit).
 */
import "./count";
import { d1On, hold, flush, putFile } from "./d1";
import * as d1 from "./d1";
import { S3Client, PutObjectCommand, GetObjectCommand, ListObjectVersionsCommand, DeleteObjectsCommand } from "@aws-sdk/client-s3";
import { kvGet, kvPut } from "./kv";
import { latestGfsRun, GFS_LEADS, RAIN_LEADS, setSource, MISSING, type ChartModel } from "./lib/server/gfs";
import { EC_LEADS } from "./lib/server/ecmwf";
import { ICON_LEADS } from "./lib/server/icon";
// Owner, 29 Nov: a model picker. CHART_MODEL picks the model this step draws (the workflow runs one step per model):
// gfs -> files under gfs/ (as before), ifs (ECMWF's main model) -> ecmwf/, aifs (ECMWF's AI model) -> aifs/.
// 6 Dec (owner): "gfsx" = GFS days 6-16, "icon" = DWD ICON-EU. These and AIFS live on GitHub Pages only (no D1
// saves, so the free daily share is left for GFS days 1-5 and ECMWF).
const ARG = process.env.CHART_MODEL || "gfs";
const GFSX = ARG === "gfsx";
const MODEL = (GFSX ? "gfs" : ARG) as ChartModel;
setSource(MODEL);
const P = GFSX ? "gfsx" : MODEL === "gfs" ? "gfs" : MODEL === "ifs" ? "ecmwf" : MODEL;
const PAGES = GFSX || MODEL === "aifs" || MODEL === "icon" || MODEL === "ifs";   // 6 Dec: ECMWF too (the Worker's daily limit kept refusing its saves)
import { renderGfsTile, gfsIsobars, gfsContours, gfsWindGrid } from "./lib/server/gfsRender";
import { fieldFile, FIELD_AREA, FINE_AREA, FIELD_RANGE } from "./lib/server/fields";
// 9 Dec: ECMWF IFS (9 km) and ICON-EU (full 0.0625 deg) over the UK and near Europe only; the rest keep the wide area.
// 21 Dec (owner): ECMWF HRES is the default chart and covers the same full area as GFS; only ICON-EU (regional) stays fine.
const FAREA = MODEL === "icon" ? FINE_AREA : FIELD_AREA;

const CHART_BACKUP = `https://raw.githubusercontent.com/RoNotBroYT/Ro-Weather-Models/backup-charts-${P}`;
const { mkdirSync, writeFileSync } = await import("node:fs");
function chartBackup(Key: string, body: Buffer | string) {
  try { const f = `../backup-out/${Key}`; mkdirSync(f.replace(/\/[^/]+$/, ""), { recursive: true }); writeFileSync(f, body); }
  catch (e) { console.warn("chart backup", Key, String(e).slice(0, 120)); }
}
const s3 = new S3Client({
  region: process.env.R2_REGION ?? "auto",
  endpoint: process.env.R2_ENDPOINT,
  credentials: { accessKeyId: process.env.R2_ACCESS_KEY_ID!, secretAccessKey: process.env.R2_SECRET_ACCESS_KEY! },
});
const Bucket = process.env.R2_BUCKET ?? "ro-weather-maps";
const local = !process.env.R2_ENDPOINT;
const fs = await import("fs/promises");
const started = Date.now();
const BUDGET = Number(process.env.CHART_BUDGET_MS ?? 240_000);

let lastMeta = "";
let skipped = 0;   // files that went only to the backup (daily share used up): their hour isn't ready
const put = async (Key: string, body: Buffer | string, type: string, maxAge = 86400) => {
  // 1 Dec: every chart file (data files, lines, run info, done list) is also kept for the backup copy on GitHub
  // (branch backup-charts-<model>), so charts still load when our maps service is down. GFS squares are left out.
  if (!local && !/\/tile\//.test(Key)) {
    chartBackup(Key, body);
    if (PAGES) return;   // GitHub Pages is the store for these (pushed after this step)
    // 7 Dec: GFS's new files (precipitation type) live on GitHub Pages only: no D1 writes for them.
    if (/\/ptype\.png$/.test(Key)) return;
    // While our maps service refuses saves, the backup copy is the store: count the file as saved.
    // 13 Dec: GFS's branch copy (charts.ro-weather.app is built from it) counts as saved, so a Worker daily limit
    // no longer stops its hours being "ready" and the page switching to the new run (06Z stuck on 00Z).
    try { return await putMain(Key, body, type, maxAge); } catch (e) { if (d1.limited || /daily limit|some chart files/.test(String(e))) { if (MODEL !== "gfs") skipped++; return; } throw e; }
  }
  return putMain(Key, body, type, maxAge);
};
const putMain = async (Key: string, body: Buffer | string, type: string, maxAge = 86400) => {
  // Chart squares and line files go to D1 (17 Nov: Backblaze's free downloads ran out); the
  // run list and done lists stay in KV as before.
  if (!local && d1On) {
    if (Buffer.isBuffer(body) && hold(Key, body)) return;
    // 29 Nov: every model's "done" list lives in D1 too (it was in KV, whose 1,000 free writes a day ran out, so the
    // job forgot what it had drawn and saved everything again every 5 minutes: 45,000 needless writes by 10am).
    if (/^(gfs|ecmwf|aifs)\/(isobars|contours|windgrid)/.test(Key) || /^(ecmwf|aifs)\/meta\.json$|^done-charts-|^fields\//.test(Key)) return putFile(Key, body, 36);
  }
  // The chart run and the done list go to KV too (the Worker reads them from there).
  // GFS's run info stays in KV (the site and app read it there), written only when it changes.
  if (!local && Key === "gfs/meta.json") { if (Buffer.from(body).toString() === lastMeta) return; lastMeta = Buffer.from(body).toString(); await kvPut(Key, body); }
  if (local) { await fs.mkdir(`out/${Key}`.replace(/\/[^/]+$/, ""), { recursive: true }); return void (await fs.writeFile(`out/${Key}`, body)); }
  await s3.send(new PutObjectCommand({ Bucket, Key, Body: body, ContentType: type, CacheControl: maxAge ? `public, max-age=${maxAge}${maxAge >= 86400 ? ", immutable" : ""}` : "no-store" }));
};
const getJson = async <T,>(Key: string, fallback: T): Promise<T> => {
  try {
    if (local) return JSON.parse(await fs.readFile(`out/${Key}`, "utf8"));
    // The ECMWF models keep their run and done lists in D1 only (read back through the Worker): no KV, no Backblaze.
    // Pages models: their own branch is the store (fresher than the Pages copy).
    if (PAGES) { const b = await fetch(`${CHART_BACKUP}/${Key}?n=${Date.now()}`, { signal: AbortSignal.timeout(15_000) }).catch(() => null); return b?.ok ? await b.json() : fallback; }
    // 13 Dec: GFS's done list from its own branch first (written every run), so the Worker limit can't empty it.
    if (MODEL === "gfs" && /^done-charts-/.test(Key)) {
      const b = await fetch(`${CHART_BACKUP}/${Key}?n=${Date.now()}`, { signal: AbortSignal.timeout(15_000) }).catch(() => null);
      if (b?.ok) return await b.json();
    }
    if (MODEL !== "gfs" || /^done-charts-/.test(Key)) {
      const r = await fetch(`https://radar.ro-weather.app/${Key}?n=${Date.now()}`, { signal: AbortSignal.timeout(15_000) }).catch(() => null);
      if (r?.ok) return await r.json();
      // Our maps service down: the backup copy's list, so a run isn't drawn again from the start.
      const b = await fetch(`${CHART_BACKUP}/${Key}?n=${Date.now()}`, { signal: AbortSignal.timeout(15_000) }).catch(() => null);
      if (b?.ok) return await b.json();
      if (MODEL !== "gfs") return fallback;          // GFS: an older list may still be in KV (the first run after the move)
    }
    const k = await kvGet(Key);
    if (k) return JSON.parse(k);
    return JSON.parse(await (await s3.send(new GetObjectCommand({ Bucket, Key }))).Body!.transformToString());
  } catch { return fallback; }
};

// Squares drawn: world at 2, Europe at 3–4, the UK and neighbours at 5 (the page opens on these).
// Closer in, the map stretches the zoom-5 picture (GFS is ~50 km, so no detail is lost).
const AREA = [[2, 0, 3, 0, 3], [3, 2, 5, 0, 3], [4, 5, 10, 3, 7], [5, 13, 18, 7, 12]] as const;
const SQ: [number, number, number][] = [];
for (const [z, x0, x1, y0, y1] of AREA) for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) SQ.push([z, x, y]);

// The page's visible layers, by the tile layer each one draws (lib/chartLayers.ts).
const TILE_LAYERS_ALL = ["pressure", "wind", "gusts", "temperature", "cape", "shear", "z500", "t850", "thickness", "raincloud", "winterdepth", "dewpoint", "tmax", "tmin", "wind850", "lifted", "pwat", "jet", "z850", "freezing"] as const;
const TILE_LAYERS = TILE_LAYERS_ALL.filter((l) => !MISSING[MODEL].includes(l as never) && !(MODEL === "aifs" && (l === "raincloud" ? false : false)));
// Rain/winter only to +120 h like the rest (to +384 h was most of the space: free cap is 10 GB).
// The longest each model offers (owner): GFS charts to 5 days (rain overview too), ECMWF to 15 days.
// GFS days 6-16: every 3 hours to day 10, then every 6 hours to day 16.
const GFSX_LEADS = [...Array.from({ length: 40 }, (_, i) => 123 + i * 3), ...Array.from({ length: 24 }, (_, i) => 246 + i * 6)];
const MODEL_LEADS = GFSX ? GFSX_LEADS : MODEL === "gfs" ? GFS_LEADS : MODEL === "icon" ? ICON_LEADS : EC_LEADS[MODEL];
const RAIN_SHORT = GFSX ? GFSX_LEADS : MODEL === "gfs" ? RAIN_LEADS.filter((l) => l <= 120) : MODEL_LEADS.filter((l) => l > 0);
const leadsFor = (l: string) => (l === "raincloud" || l === "winterdepth" ? RAIN_SHORT : MODEL_LEADS);
const ALL_LEADS = [...new Set([...MODEL_LEADS, ...RAIN_SHORT])].sort((a, b) => a - b);
// The charts sent as data files: the tile charts' own fields (the overviews are built on the phone from rain, cloud,
// temperature, pressure, thickness and snow depth).
const FIELD_LAYERS = new Set<string>([...TILE_LAYERS.filter((l) => l !== "raincloud" && l !== "winterdepth"), "rain", "cloud", ...(MISSING[MODEL].includes("snowdepth" as never) ? [] : ["snowdepth"]),
  // 7 Dec (owner: "use the real model snow"): the model's own precipitation type, for the Snow outlook (Pages models only).
  // GFS days 0-5: the type files go to GitHub Pages only (never D1), like every other model's files.
  "ptype"]);

// Snow on the ground, once a day (NOAA IMS, see snowcover.ts): a see-through picture for the maps.
if (!local && d1On && MODEL === "gfs" && !GFSX) try {
  const have = await fetch("https://radar.ro-weather.app/snowcover/latest.json", { signal: AbortSignal.timeout(15_000) }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  const { latestIms, snowPicture, BOUNDS } = await import("./snowcover");
  const ims = await latestIms();
  if (ims && have?.day !== ims.day) {
    await putFile("snowcover/latest.png", await snowPicture(ims.grid));
    await putFile("snowcover/latest.json", JSON.stringify({ day: ims.day, bounds: BOUNDS, source: "NOAA/NESDIS IMS 4 km snow and ice analysis" }));
    console.log("snow cover saved for", ims.day);
  }
} catch (e) { console.warn("snow cover", String(e).slice(0, 160)); }

const run = await latestGfsRun(GFSX ? 384 : undefined);
if (run == null) { console.log(`no complete ${MODEL} run found`); process.exit(0); }

type Meta = { run: number; leads: number[]; rainLeads: number[]; ready: number[]; source: string; prev?: number };
const meta = await getJson<Meta | null>(`${P}/meta.json`, null);
lastMeta = meta ? JSON.stringify(meta) : "";
// 9 Dec: a run already on show at the old area is left as it is (its files would be overwritten under the app);
// the new area starts with the next run.
if (meta && meta.run === run && JSON.stringify((meta as { area?: unknown }).area ?? FIELD_AREA) !== JSON.stringify(FAREA)) {
  console.log(`[charts ${MODEL}] run on show uses the old area; the new one starts next run`); process.exit(0);
}
const DONE = MODEL === "gfs" && !GFSX ? `done-charts-${run}.json` : `done-charts-${P}-${run}.json`;
// "d1" marks a list whose files are in D1; an older one (files in Backblaze) starts afresh.
const done = new Set(await getJson<string[]>(DONE, []).then((l) => (!PAGES && !local && d1On && !l.includes("d1") ? [] : l)));
if (!PAGES && !local && d1On) done.add("d1");
// 4 Dec: a list can say an hour's data files are saved when they are not (ECMWF's files were all missing from D1
// while its list said 84/84 ready, so nothing was ever drawn again). One look at the first file: missing = draw the files again.
// 6 Dec: Pages models too (AIFS's old lists came over from D1 days, so its runs were never drawn onto its branch).
if (!local && (PAGES || d1On) && [...done].some((k) => k.startsWith("field/") && (PAGES || !k.startsWith("field/ptype/")))) {
  const first = [...done].find((k) => k.startsWith("field/") && (PAGES || !k.startsWith("field/ptype/")))!;          // field/<layer>/<lead>
  const [, l, ld] = first.split("/");
  const r = await fetch(`${PAGES || MODEL === "gfs" ? CHART_BACKUP : "https://radar.ro-weather.app"}/fields/${P}/${run}/${ld}/${l}.png?n=${Date.now()}`, { signal: AbortSignal.timeout(15_000) }).catch(() => null);
  if (r && r.status === 404) {
    for (const k of [...done]) if (k.startsWith("field/")) done.delete(k);
    console.warn(`[charts ${MODEL}] data files missing although listed as saved: drawing them again`);
  }
}

// Same for isobar files (4 Dec: +0 h and +3 h missing although listed). A few random listed hours per run,
// kept small for the Worker's free daily request limit; a missing one is drawn again.
if (!PAGES && !local && d1On) {
  const iso = [...done].filter((k) => k.startsWith("iso/")).sort(() => Math.random() - 0.5).slice(0, 3);
  for (const k of iso) {
    const r = await fetch(`https://radar.ro-weather.app/${P}/isobars/${run}/${k.split("/")[1]}.json?n=${Date.now()}`, { signal: AbortSignal.timeout(15_000) }).catch(() => null);
    if (r && r.status === 404) { done.delete(k); console.warn(`[charts ${MODEL}] ${k} missing although listed: drawing again`); }
  }
}

let drawn = 0, failed = 0;
const out = () => Date.now() - started > BUDGET;
async function pool(jobs: (() => Promise<void>)[], n = 8) {
  let i = 0;
  await Promise.all(Array.from({ length: n }, async () => {
    while (i < jobs.length && !out()) await jobs[i++]().catch((e) => { failed++; console.warn(String(e).slice(0, 160)); });
  }));
}

// One "group" = everything for one hour of one layer; recorded only once all of it is saved.
async function group(key: string, work: () => Promise<void>) {
  if (done.has(key) || out()) return;
  const before = failed, skippedBefore = skipped;
  await work();
  // 5 Dec: an hour whose files were only backed up isn't "ready" (the app drew a bare map).
  if (failed === before && skipped === skippedBefore && !out()) done.add(key);
}

// Nearest hours first (what people look at), all layers of an hour together.
for (const lead of ALL_LEADS) {
  if (out()) break;
  const jsonJobs: (() => Promise<void>)[] = [];
  if (!PAGES) {
  jsonJobs.push(() => group(`iso/${lead}`, async () => put(`${P}/isobars/${run}/${lead}.json`, JSON.stringify(await gfsIsobars(run, lead)), "application/json")));
  if (MODEL_LEADS.includes(lead)) {
    jsonJobs.push(() => group(`wind/${lead}`, async () => put(`${P}/windgrid/${run}/${lead}.json`, JSON.stringify(await gfsWindGrid(run, lead)), "application/json")));
    for (const c of ["z500", "t850", "thickness", "z850"])
      jsonJobs.push(() => group(`con/${c}/${lead}`, async () => put(`${P}/contours/${c}/${run}/${lead}.json`, JSON.stringify(await gfsContours(run, lead, c)), "application/json")));
  }
  if (RAIN_SHORT.includes(lead) && !MISSING[MODEL].includes("snowdepth" as never)) {
    jsonJobs.push(() => group(`con/snowdepth/${lead}`, async () => put(`${P}/contours/snowdepth/${run}/${lead}.json`, JSON.stringify(await gfsContours(run, lead, "snowdepth")), "application/json")));
    if (!MODEL_LEADS.includes(lead)) jsonJobs.push(() => group(`con/thickness/${lead}`, async () => put(`${P}/contours/thickness/${run}/${lead}.json`, JSON.stringify(await gfsContours(run, lead, "thickness")), "application/json")));
  }
  }
  await pool(jsonJobs, 3);
  // 29 Nov (owner: charts drawn on the phone): one small data file per chart for this hour (every model).
  const fieldLayers = [...FIELD_LAYERS].filter((l) => !(["rain", "cloud", "snowdepth", "ptype"].includes(l)) || RAIN_SHORT.includes(lead) || MODEL !== "gfs");
  await pool(fieldLayers.map((l) => () => group(`field/${l}/${lead}`, async () => {
    if (!leadsFor(l).includes(lead) && !MODEL_LEADS.includes(lead)) return;
    // A chart the model doesn't publish at this hour (AIFS: no water vapour at hour 0) is skipped, not a failure.
    const f = await fieldFile(l as never, run, lead, FAREA).catch((e) => { if (/not in step/.test(String(e))) return null; throw e; });
    if (f) await put(`fields/${P}/${run}/${lead}/${l}.png`, f, "image/png");
  })), 4);
}
// Owner, 5 Dec: the website and the app now draw charts from the data files above, so every hour's data files come
// first; GFS's ready-made squares (older app versions, the app's radar temperature) after, as the daily save share allows.
// The ECMWF models never had squares (they would not fit in the free space).
if (MODEL === "gfs" && !GFSX) for (const lead of ALL_LEADS) {
  if (out()) break;
  for (const l of [...TILE_LAYERS].sort((a, b) => (a === "temperature" ? -1 : b === "temperature" ? 1 : 0))) {
    if (!leadsFor(l).includes(lead)) continue;
    await group(`tile/${l}/${lead}`, () => pool(SQ.map(([z, x, y]) => async () => {
      const buf = await renderGfsTile(l, run, lead, z, x, y, 2, false);
      await put(`${P}/tile/${l}/${run}/${lead}/${z}/${x}/${y}.webp`, buf, "image/webp");
      drawn++;
    }), 8).then(async () => {
      if (local || !d1On || out()) return;
      await flush(`${P}/tile/${l}/${run}/${lead}`, 36).catch((e) => { failed++; console.warn(String(e).slice(0, 160)); });
    }));
  }
}

// An hour is "ready" when every layer and line file for it is saved.
const need = (lead: number) => MODEL !== "gfs" || GFSX ? [...FIELD_LAYERS].map((l) => `field/${l}/${lead}`) : [
  `iso/${lead}`,
  ...(MODEL_LEADS.includes(lead) ? [`wind/${lead}`, "z500", "t850", "thickness", "z850"].map((c) => (c.startsWith("wind") ? c : `con/${c}/${lead}`)) : []),
  ...(RAIN_SHORT.includes(lead) ? [`con/snowdepth/${lead}`, ...(MODEL_LEADS.includes(lead) ? [] : [`con/thickness/${lead}`])] : []),
  ...[...FIELD_LAYERS].filter((l) => (!["rain", "cloud", "snowdepth", "ptype"].includes(l) || RAIN_SHORT.includes(lead)) && (leadsFor(l).includes(lead) || MODEL_LEADS.includes(lead))).map((l) => `field/${l}/${lead}`),
];
const ready = ALL_LEADS.filter((ld) => need(ld).every((k) => done.has(k)));
await put(DONE, JSON.stringify([...done]), "application/json", 0);

// Switch the page to the new run once its first day is there (until then it keeps the old run).
const firstDay = GFSX ? MODEL_LEADS.slice(0, 8) : MODEL_LEADS.filter((l) => l <= 24);
const switchNow = !meta || meta.run === run || firstDay.every((l) => ready.includes(l));
if (switchNow) {
  // 21 Dec: ECMWF's main site keeps only the newest run (full area is larger); the run before is on the second site.
  // 22 Dec: it must still be NAMED here for every model with a run switch: the second site only publishes the run named as prev,
  // and the app hides the switch without it (ECMWF, AIFS and ICON lost it on 21 Dec). None named yet: the run 12 h before.
  const prev = GFSX ? undefined : meta && meta.run !== run ? meta.run : meta?.prev ?? (PAGES ? run - 12 * 3600_000 : undefined);
  const source = MODEL === "icon" ? "DWD ICON-EU open data, 0.0625° (Deutscher Wetterdienst) — model forecast, not observation" : MODEL === "gfs" ? "NOAA GFS 0.5° (open data on AWS) — model forecast, not observation"
    : MODEL === "ifs" ? "ECMWF IFS open data, 9 km / 0.1° (CC BY 4.0) — model forecast, not observation" : "ECMWF AIFS open data, 0.25° (CC BY 4.0) — model forecast, not observation";
  await put(`${P}/meta.json`, JSON.stringify({ run, leads: MODEL_LEADS, rainLeads: RAIN_SHORT, ready, prev, source, model: MODEL, layers: TILE_LAYERS, fields: [...FIELD_LAYERS], area: FAREA, prevArea: meta && meta.run !== run ? (meta as { area?: unknown }).area : (meta as { prevArea?: unknown } | null)?.prevArea, ranges: FIELD_RANGE } satisfies Meta & Record<string, unknown>), "application/json", 60);
  // Keep only the run on show: every other chart run is deleted (free storage is 10 GB, shared with radar).
  // Only when a NEW run goes on show (4 times a day): listing the bucket counts against
  // Backblaze's free daily transaction cap, and doing it every 5 minutes used it up (15 Nov).
  if (!local && meta && meta.run !== run && MODEL === "gfs" && !GFSX) await deleteOldRuns(new Set([run]));   // ECMWF rows expire by themselves (30 h)
}
console.log(`[charts ${MODEL}] run ${new Date(run).toISOString()}: drew ${drawn} squares, ${ready.length}/${ALL_LEADS.length} hours ready, ${failed} failed, ${Math.round((Date.now() - started) / 1000)} s`);

async function deleteOldRuns(keep: Set<number>) {
  let n = 0;
  for (const Prefix of [`${P}/tile/`, `${P}/isobars/`, `${P}/contours/`, `${P}/windgrid/`, MODEL === "gfs" ? "done-charts-1" : `done-charts-${P}-`]) {
    let km: string | undefined, vm: string | undefined;
    do {
      const r = await s3.send(new ListObjectVersionsCommand({ Bucket, Prefix, KeyMarker: km, VersionIdMarker: vm, MaxKeys: 1000 }));
      const items = [...(r.Versions ?? []), ...(r.DeleteMarkers ?? [])].filter((o) => {
        const m = o.Key!.match(/(\d{13})/);
        return m && !keep.has(Number(m[1]));
      });
      for (let i = 0; i < items.length; i += 1000)
        await s3.send(new DeleteObjectsCommand({ Bucket, Delete: { Objects: items.slice(i, i + 1000).map((o) => ({ Key: o.Key!, VersionId: o.VersionId })), Quiet: true } }));
      n += items.length;
      km = r.IsTruncated ? r.NextKeyMarker : undefined; vm = r.IsTruncated ? r.NextVersionIdMarker : undefined;
    } while (km);
  }
  if (n) console.log(`[charts] deleted ${n} files from older runs`);
}
