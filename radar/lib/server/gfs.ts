/**
 * WORLDWIDE forecast fields for the Charts page: NOAA's GFS model at 0.5°
 * (~55 km), every 3 hours to +120 h, from NOAA's open-data bucket on AWS
 * (noaa-gfs-bdp-pds — public, no key, no rate limit).
 *
 * Only the messages needed are downloaded: each GFS file has an .idx
 * listing where every field starts, so one field is one HTTP range request
 * (~150–300 KB), decoded by lib/server/grib2.ts (checked against the raw
 * values: PRMSL 935–1053 hPa worldwide, London 1010.8 hPa on the 29 Sep
 * 18 UTC run, +3 h).
 *
 * FIELDS (units as drawn)
 *   pressure     mean sea-level pressure, hPa (GFS PRMSL)
 *   temperature  air temperature 2 m above ground, °C
 *   wind         mean wind speed 10 m above ground, mph (from U/V)
 *   gusts        surface wind gust, mph (GFS GUST)
 *   cape         surface-based CAPE, J/kg
 *   shear        bulk shear 10 m → 500 hPa, knots: |V500 − V10|
 *   z500         500 hPa geopotential height, decametres (GFS HGT gpm ÷ 10)
 *   t850         850 hPa temperature, °C
 *   thickness    1000–500 hPa thickness, dam (HGT500 − HGT1000)
 * Each is the model's value AT the forecast hour (GFS GUST: the gust at
 * that hour). Model forecast, not observation.
 */
import { decodeGrib2, type Grib2Field } from "./grib2";
import { ecRaw, EC_LEADS, latestEcRun, type EcModel } from "./ecmwf";
import { iconRaw, ICON_LEADS, latestIconRun } from "./icon";

const BUCKET = "https://noaa-gfs-bdp-pds.s3.amazonaws.com";
export const GFS_LEADS = Array.from({ length: 41 }, (_, i) => i * 3); // 0..120 h
export type GfsLayer = "pressure" | "temperature" | "wind" | "gusts" | "cape" | "shear" | "rain" | "z500" | "t850" | "thickness" | "winter" | "winterdepth" | "snowdepth" | "cloud" | "raincloud" | "dewpoint" | "tmax" | "tmin" | "wind850" | "lifted" | "pwat" | "jet" | "z850" | "freezing" | "ptype";
/**
 * Winter overview (rain/snow type fill, optional snow depth beneath, thickness + isobar lines):
 * "winter" / "winterdepth" are tile layers, "snowdepth" the snow-lying field (depth shading, lines,
 * point readout). All on RAIN_LEADS: PRATE, the categorical type fields and SNOD are in every file to +384 h.
 */
export const WINTER_LAYERS: GfsLayer[] = ["winter", "winterdepth", "snowdepth", "raincloud"];
export const GFS_LAYERS: GfsLayer[] = ["pressure", "temperature", "wind", "gusts", "cape", "shear", "z500", "t850", "thickness", "dewpoint", "tmax", "tmin", "wind850", "lifted", "pwat", "jet", "z850", "freezing"];
/** Layers drawn with their own contour lines (/api/gfs/contours/<layer>/…). */
export const GFS_CONTOUR_LAYERS: GfsLayer[] = ["z500", "t850", "thickness", "z850"];
/**
 * Rain goes the whole way (16 days): every 3 h to +120 h, then every 6 h to +384 h. Each step is
 * the model's rain rate at that hour (GFS PRATE), in mm/h; none at +0 h.
 */
export const RAIN_LEADS = [
  ...Array.from({ length: 40 }, (_, i) => (i + 1) * 3),
  ...Array.from({ length: 44 }, (_, i) => 126 + i * 6),
];

const MSG: Record<string, string> = {
  prmsl: ":PRMSL:mean sea level:",
  t2m: ":TMP:2 m above ground:",
  // 29 Nov (Charts batch 1): dew point, the highest / lowest temperature since the last step, wind ~1.5 km up.
  dpt2m: ":DPT:2 m above ground:",
  tmax: ":TMAX:2 m above ground:",
  tmin: ":TMIN:2 m above ground:",
  u850: ":UGRD:850 mb:",
  // Charts batch 2: lifted index, all the water in the air, the jet stream, 850 hPa height.
  lftx: ":LFTX:surface:",
  pwat: ":PWAT:entire atmosphere (considered as a single layer):",
  u250: ":UGRD:250 mb:",
  v250: ":VGRD:250 mb:",
  z850: ":HGT:850 mb:",
  frzl: ":HGT:0C isotherm:",
  v850: ":VGRD:850 mb:",
  u10: ":UGRD:10 m above ground:",
  v10: ":VGRD:10 m above ground:",
  gust: ":GUST:surface:",
  cape: ":CAPE:surface:",
  prate: ":PRATE:surface:",
  u500: ":UGRD:500 mb:",
  v500: ":VGRD:500 mb:",
  z500: ":HGT:500 mb:",
  z1000: ":HGT:1000 mb:",
  t850: ":TMP:850 mb:",
  tcdc: ":TCDC:entire atmosphere:",
  snod: ":SNOD:surface:",
  csnow: ":CSNOW:surface:",
  crain: ":CRAIN:surface:",
  cfrzr: ":CFRZR:surface:",
  cicep: ":CICEP:surface:",
};
type Raw = keyof typeof MSG;

/** A global field on GFS's 0.5° grid: row 0 = 90°N, col 0 = 0°E, 720 × 361. */
export interface GlobalGrid {
  values: Float32Array;
  ni: number;
  nj: number;
  /** A regional grid (ICON-EU): its north-west corner and spacing in degrees. Absent = the whole globe from 0 E, 90 N. */
  lat0?: number;
  lon0?: number;
  res?: number;
}

const ymd = (t: number) => {
  const d = new Date(t);
  return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}${String(d.getUTCDate()).padStart(2, "0")}`;
};
const hh = (t: number) => String(new Date(t).getUTCHours()).padStart(2, "0");
const fileUrl = (run: number, lead: number) =>
  `${BUCKET}/gfs.${ymd(run)}/${hh(run)}/atmos/gfs.t${hh(run)}z.pgrb2.0p50.f${String(lead).padStart(3, "0")}`;

type G = {
  __gfsRun?: { at: number; run: number };
  __gfsIdx?: Map<string, Promise<string[]>>;
  __gfsRaw?: Map<string, Promise<GlobalGrid>>;
  __gfsLayer?: Map<string, Promise<GlobalGrid>>;
};
const g = globalThis as unknown as G;
const idxCache = (g.__gfsIdx ??= new Map());
const rawCache = (g.__gfsRaw ??= new Map());
const layerCache = (g.__gfsLayer ??= new Map());
const trim = (m: Map<string, unknown>, max: number) => {
  while (m.size > max) m.delete(m.keys().next().value!);
};

/**
 * The newest GFS run whose +120 h file is published (a run appears ~3.5–5 h
 * after its nominal time and fills in lead by lead; waiting for the last
 * lead means every step on the slider exists). Checked, not assumed.
 */
export async function latestGfsRun(lastLead = GFS_LEADS[GFS_LEADS.length - 1]): Promise<number | null> {
  if (SOURCE === "icon") return latestIconRun();
  if (SOURCE !== "gfs") return latestEcRun(SOURCE);
  if (g.__gfsRun && Date.now() - g.__gfsRun.at < 10 * 60_000) return g.__gfsRun.run;
  const newest = Math.floor(Date.now() / 21_600_000) * 21_600_000;
  const cands = Array.from({ length: 5 }, (_, i) => newest - i * 21_600_000);
  const ok = await Promise.all(
    cands.map((run) =>
      fetch(`${fileUrl(run, lastLead)}.idx`, { method: "HEAD", cache: "no-store", signal: AbortSignal.timeout(8000) })
        .then((r) => r.ok)
        .catch(() => false)
    )
  );
  const i = ok.indexOf(true);
  if (i < 0) return null;
  g.__gfsRun = { at: Date.now(), run: cands[i] };
  return cands[i];
}

function idx(run: number, lead: number): Promise<string[]> {
  const url = `${fileUrl(run, lead)}.idx`;
  let p = idxCache.get(url);
  if (!p) {
    p = fetch(url, { signal: AbortSignal.timeout(20_000) })
      .then((r) => {
        if (!r.ok) throw new Error(`GFS idx ${r.status}`);
        return r.text();
      })
      .then((t) => t.trim().split("\n"));
    p.catch(() => idxCache.delete(url));
    idxCache.set(url, p);
    trim(idxCache, 200);
  }
  return p;
}

/**
 * Which model the chart fields come from (owner, 29 Nov: a model picker). "gfs" reads NOAA's files as before; "ifs" and
 * "aifs" read ECMWF's open data (lib/server/ecmwf.ts), turned into the same fields and units, so every chart, line
 * and colour scale is drawn by the same code. Set once per process (the chart job runs one model per step).
 */
export type ChartModel = "gfs" | EcModel | "icon";
export let SOURCE: ChartModel = "gfs";
export function setSource(m: ChartModel) { SOURCE = m; }
/** The fields each ECMWF model does NOT have (those charts are not offered for it). */
export const MISSING: Record<ChartModel, GfsLayer[]> = {
  gfs: [],
  ifs: ["lifted", "freezing"],
  aifs: ["lifted", "freezing", "gusts", "cape", "tmax", "tmin", "winter", "winterdepth", "snowdepth", "shear"],
  icon: ["lifted", "winter", "winterdepth"],
};
async function ecField(run: number, lead: number, name: Raw): Promise<GlobalGrid> {
  const m = SOURCE as EcModel;
  const scale = (a: GlobalGrid, k: number, add = 0): GlobalGrid => { const o = new Float32Array(a.values.length); for (let i = 0; i < o.length; i++) o[i] = a.values[i] * k + add; return { values: o, ni: a.ni, nj: a.nj }; };
  const six = EC_LEADS[m].includes(lead) && lead > 144 ? 6 : 3;
  switch (name) {
    case "prmsl": return ecRaw(m, run, lead, "msl");
    case "t2m": return ecRaw(m, run, lead, "2t");
    case "dpt2m": return ecRaw(m, run, lead, "2d");
    case "u10": return ecRaw(m, run, lead, "10u");
    case "v10": return ecRaw(m, run, lead, "10v");
    // Gusts are "10fg" (since the last step); some steps only carry the 3 or 6 hour version.
    case "gust": return ecRaw(m, run, lead, "10fg").catch(() => ecRaw(m, run, lead, six === 6 ? "10fg6" : "10fg3")).catch(() => ecRaw(m, run, lead, "10fg6"));
    case "cape": return ecRaw(m, run, lead, "mucape");
    case "tmax": return ecRaw(m, run, lead, six === 6 ? "mx2t6" : "mx2t3");
    case "tmin": return ecRaw(m, run, lead, six === 6 ? "mn2t6" : "mn2t3");
    case "pwat": return ecRaw(m, run, lead, "tcwv");
    case "tcdc": { const a = await ecRaw(m, run, lead, "tcc"); let mx = 0; for (const v of a.values) mx = Math.max(mx, v); return mx <= 1.01 ? scale(a, 100) : a; }
    case "snod": {   // water equivalent (m) -> depth (m), using the snow's density where the model gives it
      const sd = await ecRaw(m, run, lead, "sd");
      const rsn = m === "ifs" ? await ecRaw(m, run, lead, "rsn").catch(() => null) : null;
      const o = new Float32Array(sd.values.length);
      for (let i = 0; i < o.length; i++) o[i] = sd.values[i] * 1000 / Math.max(50, rsn ? rsn.values[i] : 150);
      return { values: o, ni: sd.ni, nj: sd.nj };
    }
    case "prate": {
      if (m === "ifs") return ecRaw(m, run, lead, "tprate");
      // AIFS gives the total since the start (mm): the rate is the last step's share.
      const steps = EC_LEADS[m]; const k = steps.indexOf(lead);
      if (k <= 0) return scale(await ecRaw(m, run, steps[1], "tp"), 0);
      const [a, b] = await Promise.all([ecRaw(m, run, lead, "tp"), ecRaw(m, run, steps[k - 1], "tp")]);
      const o = new Float32Array(a.values.length), dt = (lead - steps[k - 1]) * 3600;
      for (let i = 0; i < o.length; i++) o[i] = Math.max(0, a.values[i] - b.values[i]) / dt;
      return { values: o, ni: a.ni, nj: a.nj };
    }
    case "crain": case "csnow": case "cfrzr": case "cicep": {
      // IFS precipitation type codes: 1 rain, 3 freezing rain, 5 snow, 6 wet snow, 7 rain and snow, 8 ice pellets, 12 freezing drizzle.
      const want: Record<string, number[]> = { crain: [1, 7], csnow: [5, 6], cfrzr: [3, 12], cicep: [8] };
      const t = await ecRaw(m, run, lead, "ptype");
      const o = new Float32Array(t.values.length);
      for (let i = 0; i < o.length; i++) o[i] = want[name].includes(Math.round(t.values[i])) ? 1 : 0;
      return { values: o, ni: t.ni, nj: t.nj };
    }
    default: {
      const pl: Record<string, string> = { u500: "u@500", v500: "v@500", z500: "gh@500", z1000: "gh@1000", t850: "t@850", u850: "u@850", v850: "v@850", u250: "u@250", v250: "v@250", z850: "gh@850" };
      if (pl[name]) return ecRaw(m, run, lead, pl[name]);
      throw new Error(`ECMWF ${m}: no ${name}`);
    }
  }
}

// ICON-EU (owner, 6 Dec): DWD's names for the same fields, turned into GFS's units.
async function iconField(run: number, lead: number, name: Raw): Promise<GlobalGrid> {
  const scale = (a: GlobalGrid, k: number): GlobalGrid => { const o = new Float32Array(a.values.length); for (let i = 0; i < o.length; i++) o[i] = a.values[i] * k; return { ...a, values: o }; };
  const sl: Record<string, string> = { prmsl: "pmsl", t2m: "t_2m", dpt2m: "td_2m", u10: "u_10m", v10: "v_10m", gust: "vmax_10m", cape: "cape_ml",
    tmax: "tmax_2m", tmin: "tmin_2m", pwat: "tqv", tcdc: "clct", snod: "h_snow", frzl: "hzerocl" };
  if (sl[name]) return iconRaw(run, lead, sl[name]);
  const pl: Record<string, string> = { u500: "u@500", v500: "v@500", u850: "u@850", v850: "v@850", u250: "u@250", v250: "v@250", t850: "t@850" };
  if (pl[name]) return iconRaw(run, lead, pl[name]);
  const gh: Record<string, string> = { z500: "fi@500", z1000: "fi@1000", z850: "fi@850" };   // geopotential -> metres
  if (gh[name]) return scale(await iconRaw(run, lead, gh[name]), 1 / 9.80665);
  if (name === "prate") {   // total since the start (mm): the rate is the last 3 hours' share
    const k = ICON_LEADS.indexOf(lead);
    if (k <= 0) return scale(await iconRaw(run, ICON_LEADS[1], "tot_prec"), 0);
    const [a, b] = await Promise.all([iconRaw(run, lead, "tot_prec"), iconRaw(run, ICON_LEADS[k - 1], "tot_prec")]);
    const o = new Float32Array(a.values.length), dt = (lead - ICON_LEADS[k - 1]) * 3600;
    for (let i = 0; i < o.length; i++) o[i] = Math.max(0, a.values[i] - b.values[i]) / dt;
    return { ...a, values: o };
  }
  throw new Error(`ICON-EU: no ${name}`);
}

function raw(run: number, lead: number, name: Raw): Promise<GlobalGrid> {
  if (SOURCE === "icon") return iconField(run, lead, name);
  if (SOURCE !== "gfs") return ecField(run, lead, name);
  const key = `${run}|${lead}|${name}`;
  let p = rawCache.get(key);
  if (!p) {
    p = (async () => {
      const lines = await idx(run, lead);
      const i = lines.findIndex((l) => l.includes(MSG[name]));
      if (i < 0) throw new Error(`GFS: ${name} not in file`);
      const start = Number(lines[i].split(":")[1]);
      const end = i + 1 < lines.length ? Number(lines[i + 1].split(":")[1]) - 1 : undefined;
      const r = await fetch(fileUrl(run, lead), {
        headers: { Range: `bytes=${start}-${end ?? ""}` },
        signal: AbortSignal.timeout(30_000),
      });
      if (r.status !== 206 && r.status !== 200) throw new Error(`GFS download ${r.status}`);
      const f: Grib2Field = decodeGrib2(Buffer.from(await r.arrayBuffer()));
      if (f.ni !== 720 || f.nj !== 361 || f.dLat > 0) throw new Error("GFS: unexpected grid");
      return { values: f.values, ni: f.ni, nj: f.nj };
    })();
    p.catch(() => rawCache.delete(key));
    rawCache.set(key, p);
    trim(rawCache, 120);
  }
  return p;
}

const MS_TO_MPH = 2.236936;
const MS_TO_KT = 1.943844;

/** One drawable layer at one forecast hour, in the units listed at the top. */
export function gfsLayer(run: number, lead: number, layer: GfsLayer): Promise<GlobalGrid> {
  const key = `${SOURCE}|${run}|${lead}|${layer}`;
  let p = layerCache.get(key);
  if (!p) {
    p = (async (): Promise<GlobalGrid> => {
      const map1 = (a: GlobalGrid, fn: (v: number) => number): GlobalGrid => {
        const out = new Float32Array(a.values.length);
        for (let i = 0; i < out.length; i++) out[i] = fn(a.values[i]);
        return { ...a, values: out };
      };
      switch (layer) {
        case "pressure":
          return map1(await raw(run, lead, "prmsl"), (v) => v / 100);
        case "temperature":
          return map1(await raw(run, lead, "t2m"), (v) => v - 273.15);
        case "dewpoint":
          return map1(await raw(run, lead, "dpt2m"), (v) => v - 273.15);
        // Highest / lowest since the last step; the first hour (+0 h) has none, so it shows the temperature then.
        case "tmax":
          return map1(await raw(run, lead, "tmax").catch(() => raw(run, lead, "t2m")), (v) => v - 273.15);
        case "tmin":
          return map1(await raw(run, lead, "tmin").catch(() => raw(run, lead, "t2m")), (v) => v - 273.15);
        case "wind850": {
          const [u, v] = await Promise.all([raw(run, lead, "u850"), raw(run, lead, "v850")]);
          const out = new Float32Array(u.values.length);
          for (let i = 0; i < out.length; i++) out[i] = Math.hypot(u.values[i], v.values[i]) * MS_TO_MPH;
          return { ...u, values: out };
        }
        case "lifted":
          return raw(run, lead, "lftx");
        case "pwat":
          return raw(run, lead, "pwat");
        case "freezing":
          return map1(await raw(run, lead, "frzl"), (v) => Math.max(0, v));
        case "z850":
          return map1(await raw(run, lead, "z850"), (v) => v / 10);
        case "jet": {
          const [u, v] = await Promise.all([raw(run, lead, "u250"), raw(run, lead, "v250")]);
          const out = new Float32Array(u.values.length);
          for (let i = 0; i < out.length; i++) out[i] = Math.hypot(u.values[i], v.values[i]) * MS_TO_MPH;
          return { ...u, values: out };
        }
        case "gusts":
          return map1(await raw(run, lead, "gust"), (v) => v * MS_TO_MPH);
        case "cape":
          return raw(run, lead, "cape");
        case "cloud":
          return map1(await raw(run, lead, "tcdc"), (v) => Math.min(100, Math.max(0, v)));
        case "ptype":
          return modelPrecipType(run, lead);
        case "snowdepth":
          return map1(await raw(run, lead, "snod"), (v) => Math.max(0, v * 100)); // m → cm
        case "winter":
        case "winterdepth":
        case "raincloud":
        case "rain":
          return map1(await raw(run, lead, "prate"), (v) => Math.max(0, v * 3600));
        case "z500":
          return map1(await raw(run, lead, "z500"), (v) => v / 10);
        case "t850":
          return map1(await raw(run, lead, "t850"), (v) => v - 273.15);
        case "thickness": {
          const [a, b] = await Promise.all([raw(run, lead, "z500"), raw(run, lead, "z1000")]);
          const out = new Float32Array(a.values.length);
          for (let i = 0; i < out.length; i++) out[i] = (a.values[i] - b.values[i]) / 10;
          return { ...a, values: out };
        }
        case "wind": {
          const [u, v] = await Promise.all([raw(run, lead, "u10"), raw(run, lead, "v10")]);
          const out = new Float32Array(u.values.length);
          for (let i = 0; i < out.length; i++) out[i] = Math.hypot(u.values[i], v.values[i]) * MS_TO_MPH;
          return { ...u, values: out };
        }
        case "shear": {
          const [u1, v1, u2, v2] = await Promise.all([
            raw(run, lead, "u10"),
            raw(run, lead, "v10"),
            raw(run, lead, "u500"),
            raw(run, lead, "v500"),
          ]);
          const out = new Float32Array(u1.values.length);
          for (let i = 0; i < out.length; i++)
            out[i] = Math.hypot(u2.values[i] - u1.values[i], v2.values[i] - v1.values[i]) * MS_TO_KT;
          return { ...u1, values: out };
        }
      }
    })();
    p.catch(() => layerCache.delete(key));
    layerCache.set(key, p);
    trim(layerCache, 60);
  }
  return p;
}

/** 10 m wind components (m/s) for arrows. */
export async function gfsWindUV(run: number, lead: number): Promise<[GlobalGrid, GlobalGrid]> {
  return Promise.all([raw(run, lead, "u10"), raw(run, lead, "v10")]);
}

/** Bilinear sample at lat/lon (any longitude; wraps round the globe). NaN outside. */
export function sampleGlobal(f: GlobalGrid, lat: number, lon: number): number {
  const res = 360 / f.ni;                         // 0.5 deg for GFS, 0.25 for ECMWF
  const y = (90 - lat) / res;
  if (y < 0 || y > f.nj - 1) return NaN;
  const x = ((((lon % 360) + 360) % 360) / res);
  const x0 = Math.floor(x), y0 = Math.min(Math.floor(y), f.nj - 2);
  const x1 = (x0 + 1) % f.ni;
  const tx = x - x0, ty = y - y0;
  const v = f.values;
  return (
    v[y0 * f.ni + x0] * (1 - tx) * (1 - ty) +
    v[y0 * f.ni + x1] * tx * (1 - ty) +
    v[(y0 + 1) * f.ni + x0] * (1 - tx) * ty +
    v[(y0 + 1) * f.ni + x1] * tx * ty
  );
}

/** Precipitation type at the forecast hour: GFS categorical fields (1 = yes), instantaneous. */
export async function gfsPrecipType(run: number, lead: number) {
  const [rain, snow, frzr, icep] = await Promise.all([
    raw(run, lead, "crain"), raw(run, lead, "csnow"), raw(run, lead, "cfrzr"), raw(run, lead, "cicep"),
  ]);
  return { rain, snow, frzr, icep };
}
/** 0 none, 1 rain, 2 snow, 3 freezing rain, 4 sleet (ice pellets): the strongest bilinear share wins, ties to the wintrier type. */
export function pickPrecipType(t: Awaited<ReturnType<typeof gfsPrecipType>>, lat: number, lon: number): number {
  const c = [sampleGlobal(t.icep, lat, lon), sampleGlobal(t.frzr, lat, lon), sampleGlobal(t.snow, lat, lon), sampleGlobal(t.rain, lat, lon)];
  const code = [4, 3, 2, 1];
  let best = 0, bv = 0.5;
  for (let i = 0; i < 4; i++) if (c[i] >= bv) { bv = c[i]; best = code[i]; if (c[i] > 0.99) break; }
  return best;
}

const cr = (p0: number, p1: number, p2: number, p3: number, t: number) =>
  p1 + 0.5 * t * (p2 - p0 + t * (2 * p0 - 5 * p1 + 4 * p2 - p3 + t * (3 * (p1 - p2) + p3 - p0)));
/**
 * Smooth (Catmull-Rom bicubic) sample for drawing tiles: the 0.5° grid looks chunky with plain
 * bilinear. Clamped to the range of the four nearest grid values, so no overshoot: heavy-rain
 * cores keep their peak and dry areas stay dry. Drawing only; readouts use sampleGlobal.
 */
export function sampleGlobalSmooth(f: GlobalGrid, lat: number, lon: number): number {
  const res = 360 / f.ni;                         // 0.5 deg for GFS, 0.25 for ECMWF
  const y = (90 - lat) / res;
  if (y < 0 || y > f.nj - 1) return NaN;
  const x = ((((lon % 360) + 360) % 360) / res);
  const x0 = Math.floor(x), y0 = Math.min(Math.floor(y), f.nj - 2);
  const tx = x - x0, ty = y - y0;
  const v = f.values;
  const col = (xi: number) => ((xi % f.ni) + f.ni) % f.ni;
  const row = (yi: number) => Math.min(f.nj - 1, Math.max(0, yi));
  const rows: number[] = [];
  let lo = Infinity, hi = -Infinity;
  for (let j = -1; j <= 2; j++) {
    const r = row(y0 + j) * f.ni;
    const a = v[r + col(x0 - 1)], b = v[r + col(x0)], c = v[r + col(x0 + 1)], d = v[r + col(x0 + 2)];
    rows.push(cr(a, b, c, d, tx));
    if (j === 0 || j === 1) { lo = Math.min(lo, b, c); hi = Math.max(hi, b, c); }
  }
  const out = cr(rows[0], rows[1], rows[2], rows[3], ty);
  return out < lo ? lo : out > hi ? hi : out;
}

/**
 * Owner, 7 Dec ("use the real model snow"): each model's OWN precipitation type, one code per grid point:
 * 0 none, 1 rain, 2 snow, 3 sleet (rain and snow mixed, or ice pellets), 4 freezing rain (or freezing drizzle).
 * GFS: its categorical CRAIN/CSNOW/CFRZR/CICEP. IFS: its "ptype". ICON-EU: its present-weather code WW.
 * AIFS (no type field): the snow share of its own precipitation over the last step (sf / tp).
 */
export async function modelPrecipType(run: number, lead: number): Promise<GlobalGrid> {
  const out = (a: GlobalGrid, fn: (i: number) => number): GlobalGrid => { const o = new Float32Array(a.values.length); for (let i = 0; i < o.length; i++) o[i] = fn(i); return { ...a, values: o }; };
  if (SOURCE === "gfs") {
    const t = await gfsPrecipType(run, lead).catch((e) => { throw new Error(`GFS ptype not in step ${lead}: ${String(e).slice(0, 80)}`); });
    return out(t.rain, (i) => t.frzr.values[i] >= 0.5 ? 4 : t.icep.values[i] >= 0.5 || (t.snow.values[i] >= 0.5 && t.rain.values[i] >= 0.5) ? 3 : t.snow.values[i] >= 0.5 ? 2 : t.rain.values[i] >= 0.5 ? 1 : 0);
  }
  if (SOURCE === "ifs") {
    // IFS codes: 1 rain, 3 freezing rain, 5 snow, 6 wet snow, 7 rain and snow, 8 ice pellets, 12 freezing drizzle.
    const t = await ecRaw("ifs", run, lead, "ptype");
    const map: Record<number, number> = { 1: 1, 3: 4, 5: 2, 6: 2, 7: 3, 8: 3, 12: 4 };
    return out(t, (i) => map[Math.round(t.values[i])] ?? 0);
  }
  if (SOURCE === "icon") {
    // WMO 4677 present weather: 56/57/66/67 freezing, 68/69/83/84 rain and snow, 70-79/85/86 snow, 50-67/80-82/95-99 rain.
    const t = await iconRaw(run, lead, "ww");
    return out(t, (i) => { const w = Math.round(t.values[i]);
      return [56, 57, 66, 67].includes(w) ? 4 : [68, 69, 83, 84].includes(w) ? 3 : (w >= 70 && w <= 79) || w === 85 || w === 86 ? 2 : (w >= 50 && w <= 67) || (w >= 80 && w <= 82) || w >= 95 ? 1 : 0; });
  }
  const steps = EC_LEADS.aifs, k = steps.indexOf(lead);
  if (k <= 0) throw new Error("AIFS ptype not in step 0");
  const [tp, tp0, sf, sf0] = await Promise.all([ecRaw("aifs", run, lead, "tp"), ecRaw("aifs", run, steps[k - 1], "tp"), ecRaw("aifs", run, lead, "sf"), ecRaw("aifs", run, steps[k - 1], "sf")]);
  // tp and sf are totals since the start, in the same unit (kg/m2 = mm, or metres: then 0.1 mm = 1e-4).
  let mx = 0; for (const v of tp.values) if (v > mx) mx = v;
  const wet = mx > 5 ? 0.1 : 1e-4;
  return out(tp, (i) => { const p = tp.values[i] - tp0.values[i]; if (!(p >= wet)) return 0; const f = (sf.values[i] - sf0.values[i]) / p; return f >= 0.75 ? 2 : f >= 0.25 ? 3 : 1; });
}
