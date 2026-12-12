/**
 * Owner, 29 Nov: charts are drawn on the phone. For each model, run, hour and chart, one small data file of the field
 * itself (no colours) over Europe and the North Atlantic, at the model's own detail; the app colours it, smooths it
 * and draws the lines on the graphics chip. 16-bit values in red (high byte) and green (low byte) of a lossless WebP:
 * value = lo + (red * 256 + green) / 65535 * (hi - lo); blue = 255 where there is a value (0 = none).
 */
import { gfsLayer, type GfsLayer } from "./gfs";
import { createCanvas } from "@napi-rs/canvas";

/** Europe + North Atlantic + a margin (lows forming over Newfoundland, the Mediterranean, Scandinavia). */
export const FIELD_AREA = { north: 75, south: 25, west: -65, east: 45 } as const;
/**
 * Owner, 9 Dec ("ECMWF 9 km, ICON sharper"): the fine models cover the UK and the nearer parts of Europe only, so their
 * files stay about the size they were (GitHub Pages holds every model's run in 1 GB). Iceland to Spain, Ireland to Poland.
 * 12 Dec (owner: Scandinavia was cut off at 64 N / 22 E): now every area the app offers except the North Atlantic
 * (Scandinavia & the north to 72 N, North East Europe to 40 E, Mediterranean to 30 N). Keep icon.ts's grid the same.
 */
export const FINE_AREA = { north: 72, south: 30, west: -12, east: 40 } as const;
export type FieldArea = { north: number; south: number; west: number; east: number };
/** Fixed value range per chart (the app reads it from the meta file): wide enough never to clip. */
export const FIELD_RANGE: Record<string, [number, number]> = {
  pressure: [920, 1070], temperature: [-60, 55], dewpoint: [-70, 40], tmax: [-60, 55], tmin: [-60, 55], t850: [-50, 40],
  wind: [0, 150], gusts: [0, 200], wind850: [0, 200], jet: [0, 300], cape: [0, 8000], shear: [0, 120], lifted: [-20, 50],
  pwat: [0, 90], z500: [460, 610], z850: [90, 180], thickness: [480, 600], freezing: [0, 6500], rain: [0, 60],
  cloud: [0, 100], snowdepth: [0, 500], ptype: [0, 4],
};

export async function fieldFile(layer: GfsLayer, run: number, lead: number, area: FieldArea = FIELD_AREA): Promise<Buffer> {
  const g = await gfsLayer(run, lead, layer);
  // ICON-EU is a regional grid (its own corner and spacing); the global models start at 90 N, 0 E.
  const res = g.res ?? 360 / g.ni, lat0 = g.lat0 ?? 90, lon0 = g.lon0 ?? 0, [lo, hi] = FIELD_RANGE[layer] ?? [0, 1];
  const A = area;
  const W = Math.round((A.east - A.west) / res) + 1, H = Math.round((A.north - A.south) / res) + 1;
  const c = createCanvas(W, H), ctx = c.getContext("2d"), img = ctx.createImageData(W, H);
  for (let y = 0; y < H; y++) {
    const row = Math.round((lat0 - (A.north - y * res)) / res);
    if (row < 0 || row >= g.nj) continue;
    for (let x = 0; x < W; x++) {
      const lon = A.west + x * res;
      const col = g.lon0 == null ? Math.round((((lon % 360) + 360) % 360) / res) % g.ni : Math.round((lon - lon0) / res);
      if (col < 0 || col >= g.ni) continue;
      const v = g.values[row * g.ni + col], o = (y * W + x) * 4;
      if (!(v === v)) continue;
      // 4,096 steps (12 bits) is finer than any model is accurate (pressure: 0.04 hPa) and packs far smaller.
      const q = Math.round(Math.max(0, Math.min(1, (v - lo) / (hi - lo))) * 4095) * 16;
      img.data[o] = q >> 8; img.data[o + 1] = q & 255; img.data[o + 2] = 255; img.data[o + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return Buffer.from(await c.encode("png"));
}
