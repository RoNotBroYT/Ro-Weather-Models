/**
 * DWD ICON-EU for Charts (owner, 6 Dec): Germany's weather service's European model, free open data
 * (opendata.dwd.de, credit "Deutscher Wetterdienst"). One GRIB2 file per field and hour on a
 * 0.0625 deg grid (29.5-70.5 N, 23.5 W-62.5 E). Since 9 Dec we keep the full 0.0625 deg over the UK and near Europe
 * so the data files stay small. Fields come back as a regional grid (lat0/lon0 = its north-west corner).
 */
import { decodeGrib2 } from "./grib2";
import { execFile } from "child_process";
import { promisify } from "util";
import { mkdtemp, writeFile, readFile, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import type { GlobalGrid } from "./gfs";
const run$ = promisify(execFile);

// DWD's layout since 2026 (the old icon-eu/grib/ folders are gone): one plain GRIB2 file per field, level and hour.
const BASE = "https://opendata.dwd.de/weather/nwp/v1/m/icon-eu/p";
const runDir = (t: number) => new Date(t).toISOString().slice(0, 13) + "%3A00";
const pt = (n: number) => `PT${String(n).padStart(3, "0")}H00M.grib2`;
const url = (run: number, step: number, v: string, level?: string) => level
  ? `${BASE}/${v.toUpperCase()}/lvt1/100/lv1/${Number(level) * 100}/r/${runDir(run)}/s/${pt(step)}`
  : `${BASE}/${v.toUpperCase()}/r/${runDir(run)}/s/${pt(step)}`;

/** 00 and 12 UTC runs, every 3 hours to 5 days (owner: 00Z and 12Z only, to keep within free limits). */
export const ICON_LEADS = Array.from({ length: 41 }, (_, i) => i * 3);

/** Newest 00/12 UTC run whose last hour is out (checked, not assumed). DWD keeps about a day of runs. */
export async function latestIconRun(): Promise<number | null> {
  const newest = Math.floor(Date.now() / 43_200_000) * 43_200_000;
  for (let k = 0; k < 3; k++) {
    const run = newest - k * 43_200_000;
    const ok = await fetch(url(run, ICON_LEADS.at(-1)!, "pmsl"), { method: "HEAD", signal: AbortSignal.timeout(8000) }).then((r) => r.ok).catch(() => false);
    if (ok) return run;
  }
  return null;
}

// Our grid for ICON-EU (9 Dec, owner: sharper): the model's own 0.0625 deg over the UK and near Europe (row 0 = north).
const RES = 0.09375, NORTH = 72, SOUTH = 30, WEST = -12, EAST = 40;   // 12 Dec: = FINE_AREA in fields.ts (keep the two the same)
const NI = Math.round((EAST - WEST) / RES) + 1, NJ = Math.round((NORTH - SOUTH) / RES) + 1;

async function plain(u: string): Promise<Float32Array> {
  const r = await fetch(u, { signal: AbortSignal.timeout(60_000) });
  if (!r.ok) throw new Error(`ICON-EU download ${r.status}`);
  const dir = await mkdtemp(join(tmpdir(), "icon-"));
  try {
    await writeFile(join(dir, "a"), Buffer.from(await r.arrayBuffer()));
    await run$("grib_set", ["-r", "-s", "packingType=grid_simple", join(dir, "a"), join(dir, "b")]);
    return decodeGrib2(await readFile(join(dir, "b"))).values;
  } finally { await rm(dir, { recursive: true, force: true }); }
}
/** Which of our squares each model point falls in (-1 = outside), from the run's own point places. */
const maps = new Map<number, Promise<Int32Array>>();
function gridMap(run: number): Promise<Int32Array> {
  let p = maps.get(run);
  if (!p) {
    p = (async () => {
      const [la, lo] = await Promise.all([plain(`${BASE}/CLAT/r/${runDir(run)}/s/${pt(0)}`), plain(`${BASE}/CLON/r/${runDir(run)}/s/${pt(0)}`)]);
      const m = new Int32Array(la.length);
      for (let i = 0; i < la.length; i++) {
        const y = Math.round((NORTH - la[i]) / RES), x = Math.round((lo[i] - WEST) / RES);
        m[i] = y >= 0 && y < NJ && x >= 0 && x < NI ? y * NI + x : -1;
      }
      return m;
    })();
    p.catch(() => maps.delete(run)); maps.set(run, p);
  }
  return p;
}

const cache = new Map<string, Promise<GlobalGrid>>();
/** One field ("var" or "var@level"), as a 0.125 deg regional grid, rows north to south. */
export function iconRaw(run: number, step: number, field: string): Promise<GlobalGrid> {
  const key = `${run}|${step}|${field}`;
  let p = cache.get(key);
  if (!p) {
    p = (async () => {
      const [v, level] = field.split("@");
      const r = await fetch(url(run, step, v, level), { signal: AbortSignal.timeout(60_000) });
      if (r.status === 404) throw new Error(`ICON-EU: ${field} not in step ${step}`);
      if (!r.ok) throw new Error(`ICON-EU download ${r.status}`);
      const dir = await mkdtemp(join(tmpdir(), "icon-"));
      try {
        await writeFile(join(dir, "a"), Buffer.from(await r.arrayBuffer()));
        await run$("grib_set", ["-r", "-s", "packingType=grid_simple", join(dir, "a"), join(dir, "b")]);
        const f = decodeGrib2(await readFile(join(dir, "b")));
        // DWD's triangle grid onto ours: each of our squares is the average of the model points inside it.
        const m = await gridMap(run);
        const sum = new Float32Array(NI * NJ), n = new Uint8Array(NI * NJ);
        for (let i = 0; i < f.values.length; i++) {
          const c = m[i], v = f.values[i];
          if (c >= 0 && v === v) { sum[c] += v; n[c]++; }
        }
        for (let c = 0; c < sum.length; c++) sum[c] = n[c] ? sum[c] / n[c] : NaN;
        // At the model's own spacing a few squares get no point; they take the mean of their filled neighbours.
        for (let pass = 0; pass < 2; pass++) {
          const src = sum.slice();
          for (let y = 0; y < NJ; y++) for (let x = 0; x < NI; x++) {
            const c = y * NI + x; if (src[c] === src[c]) continue;
            let t = 0, k = 0;
            for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
              const yy = y + dy, xx = x + dx; if (yy < 0 || yy >= NJ || xx < 0 || xx >= NI) continue;
              const v = src[yy * NI + xx]; if (v === v) { t += v; k++; }
            }
            if (k >= 3) sum[c] = t / k;
          }
        }
        return { values: sum, ni: NI, nj: NJ, lat0: NORTH, lon0: WEST, res: RES };
      } finally { await rm(dir, { recursive: true, force: true }); }
    })();
    p.catch(() => cache.delete(key)); cache.set(key, p);
    while (cache.size > 60) cache.delete(cache.keys().next().value!);
  }
  return p;
}
