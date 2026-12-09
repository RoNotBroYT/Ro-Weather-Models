/**
 * ECMWF open data for Charts (owner, 29 Nov): IFS (the main model, "HRES") and AIFS (their AI model), free under
 * CC BY 4.0 (credit "ECMWF"). Files: https://data.ecmwf.int/forecasts/<date>/<hh>z/<model>/0p25/oper/, one GRIB2 per
 * step with a JSON index. Their packing (CCSDS, template 5.42) is turned into plain packing by ECMWF's own free tool
 * (eccodes' grib_set) before our reader decodes it. Fields come back on the same layout as GFS (row 0 = 90 N,
 * col 0 = 0 E) but at 0.25 deg: 1440 x 721 (IFS at 0.1 deg since 9 Dec: 3600 x 1801).
 */
import { decodeGrib2 } from "./grib2";
import { execFile } from "child_process";
import { promisify } from "util";
import { mkdtemp, writeFile, readFile, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import type { GlobalGrid } from "./gfs";
const run$ = promisify(execFile);

export type EcModel = "ifs" | "aifs";
const BASE = "https://data.ecmwf.int/forecasts";
const ymd = (t: number) => new Date(t).toISOString().slice(0, 10).replace(/-/g, "");
const hh = (t: number) => String(new Date(t).getUTCHours()).padStart(2, "0");
// Owner, 9 Dec: the main model (IFS) at its full 9 km (0.1 deg), free and open since 20 Oct 2026. Those files are split
// into surface (-sfc) and pressure-level (-pl) parts and come out about 2 hours after the 0.25 deg ones. AIFS stays 0.25.
const NINE = (m: EcModel) => m === "ifs";
const file = (m: EcModel, run: number, step: number, pl = false) =>
  `${BASE}/${ymd(run)}/${hh(run)}z/${m === "ifs" ? "ifs" : "aifs-single"}/${NINE(m) ? "0p1" : "0p25"}/oper/${ymd(run)}${hh(run)}0000-${step}h-oper-fc${NINE(m) ? (pl ? "-pl" : "-sfc") : ""}`;

/** The longest each offers (owner: longest forecast each model has): 00/12 UTC runs to 15 days. */
export const EC_LEADS: Record<EcModel, number[]> = {
  ifs: [...Array.from({ length: 49 }, (_, i) => i * 3), ...Array.from({ length: 35 }, (_, i) => 150 + i * 6)],   // 3-hourly to 6 days, then 6-hourly to 15
  aifs: Array.from({ length: 61 }, (_, i) => i * 6),                                                            // 6-hourly to 15 days
};

const idxCache = new Map<string, Promise<any[]>>();
function index(m: EcModel, run: number, step: number, pl = false) {
  const u = file(m, run, step, pl) + ".index";
  let p = idxCache.get(u);
  if (!p) {
    p = fetch(u, { signal: AbortSignal.timeout(20_000) }).then(async (r) => {
      if (!r.ok) throw new Error(`ECMWF index ${r.status}`);
      return (await r.text()).trim().split("\n").map((l) => JSON.parse(l));
    });
    p.catch(() => idxCache.delete(u)); idxCache.set(u, p);
    while (idxCache.size > 300) idxCache.delete(idxCache.keys().next().value!);
  }
  return p;
}

/** Newest 00/12 UTC run whose last step is out (checked, not assumed). */
export async function latestEcRun(m: EcModel): Promise<number | null> {
  const newest = Math.floor(Date.now() / 43_200_000) * 43_200_000;
  for (let k = 0; k < 4; k++) {
    const run = newest - k * 43_200_000, last = EC_LEADS[m].at(-1)!;
    const ok = await fetch(file(m, run, last) + ".index", { method: "HEAD", signal: AbortSignal.timeout(8000) }).then((r) => r.ok).catch(() => false);
    if (ok) return run;
  }
  return null;
}

const rawCache = new Map<string, Promise<GlobalGrid>>();
/** One field ("param" or "param@level" for pressure levels), unpacked, as a 0.25 deg grid from 0 E. */
export function ecRaw(m: EcModel, run: number, step: number, field: string): Promise<GlobalGrid> {
  const key = `${m}|${run}|${step}|${field}`;
  let p = rawCache.get(key);
  if (!p) {
    p = (async () => {
      const [param, level] = field.split("@");
      const pl = NINE(m) && !!level;
      const e = (await index(m, run, step, pl)).find((j) => j.param === param && (level ? String(j.levelist) === level : j.levtype !== "pl"));
      if (!e) throw new Error(`ECMWF ${m}: ${field} not in step ${step}`);
      const r = await fetch(file(m, run, step, pl) + ".grib2", { headers: { Range: `bytes=${e._offset}-${e._offset + e._length - 1}` }, signal: AbortSignal.timeout(60_000) });
      if (r.status !== 206 && r.status !== 200) throw new Error(`ECMWF download ${r.status}`);
      const dir = await mkdtemp(join(tmpdir(), "ec-"));
      try {
        await writeFile(join(dir, "a"), Buffer.from(await r.arrayBuffer()));
        await run$("grib_set", ["-r", "-s", "packingType=grid_simple", join(dir, "a"), join(dir, "b")]);
        const f = decodeGrib2(await readFile(join(dir, "b")));
        // Their grid runs west from 180 W; turn it to start at 0 E like GFS.
        const ni = f.ni, nj = f.nj, out = new Float32Array(ni * nj), half = ni / 2;
        for (let y = 0; y < nj; y++) for (let x = 0; x < ni; x++) out[y * ni + ((x + half) % ni)] = f.values[y * ni + x];
        return { values: out, ni, nj };
      } finally { await rm(dir, { recursive: true, force: true }); }
    })();
    p.catch(() => rawCache.delete(key)); rawCache.set(key, p);
    while (rawCache.size > 80) rawCache.delete(rawCache.keys().next().value!);
  }
  return p;
}
