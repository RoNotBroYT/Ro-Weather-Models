/**
 * Radio interference (22 Dec): a transmitter in line with a radar paints a dead straight, narrow beam of "rain"
 * pointing back at that radar (Dublin's south beam, Castor Bay's over Anglesey). Nothing in the source marks it.
 *
 * What gives it away: a transmitter's signal is the same strength all along the beam, and the radar corrects every
 * echo for distance, so a false beam climbs at exactly 20 log10(distance). Measured on 22 Dec: beams stay within
 * 0.2 to 0.7 dB of that curve over 60 km; the straightest real rain strays by 1.7 dB or more. Only echo on the
 * curve is replaced, by the rain beside it; rain stronger than the beam is kept.
 */
import { lonLatToGrid } from "./operaRadar";
import type { LaeaGrid } from "./operaRadar";

export const RADARS: [string, number, number][] = [
  ["Dublin", 53.43, -6.26], ["Shannon", 52.69, -8.92], ["Castor Bay", 54.5, -6.34], ["Chenies", 51.69, -0.53],
  ["Clee Hill", 52.4, -2.6], ["Cobbacombe", 50.96, -3.45], ["Crug-y-Gorrllwyn", 51.98, -4.44], ["Dean Hill", 51.03, -1.65],
  ["Druim a'Starraig", 58.21, -6.18], ["Hameldon Hill", 53.75, -2.29], ["Hill of Dudwick", 57.43, -2.04], ["High Moorsley", 54.81, -1.48],
  ["Ingham", 53.34, -0.56], ["Jersey", 49.21, -2.2], ["Munduff Hill", 56.21, -3.21], ["Predannack", 50.0, -5.22],
  ["Thurnham", 51.29, 0.6], ["Holehead", 56.02, -4.22],
];
const AZ = 720, NEAR = 15, FAR = 255, RUN = 60; // half degrees; km
const FILL = 0.85, WOBBLE = 0.8;
export const DRY = -99;

/** Cells to change: cell number to the dBZ of the rain beside the beam, or DRY. `dbz` gives a cell's value (DRY when none). */
export function findSpokes(g: LaeaGrid, dbz: (cell: number) => number, log?: (s: string) => void): Map<number, number> {
  const fix = new Map<number, number>();
  const km = g.xscale / 1000, W = FAR + 1;
  const far = new Float32Array(W);
  for (let r = 1; r <= FAR; r++) far[r] = 20 * Math.log10(r);
  for (const [name, lat, lon] of RADARS) {
    const o = lonLatToGrid(lon, lat, g), n = lonLatToGrid(lon, lat + 0.5, g);
    const north = Math.atan2(n.col - o.col, o.row - n.row); // the grid's own tilt here
    const cellAt = (a: number, r: number) => { // a in half degrees, may be a fraction
      const th = (a / AZ) * 2 * Math.PI + north;
      const cc = Math.round(o.col + (Math.sin(th) * r) / km), rr = Math.round(o.row - (Math.cos(th) * r) / km);
      return cc < 0 || rr < 0 || cc >= g.cols || rr >= g.rows ? -1 : rr * g.cols + cc;
    };
    const v = new Float32Array(AZ * W).fill(DRY);
    for (let a = 0; a < AZ; a++) for (let r = NEAR; r <= FAR; r++) { const k = cellAt(a, r); if (k >= 0) v[a * W + r] = dbz(k); }
    const at = (a: number, r: number) => v[((a + AZ) % AZ) * W + r];
    const mid3 = (x: number, y: number, z: number) => Math.max(Math.min(x, y), Math.min(Math.max(x, y), z));
    // The rain beside the ray: the stronger of the two sides' middle values, 2 to 3 degrees away.
    const beside = (a: number, r: number) => Math.max(mid3(at(a - 4, r), at(a - 5, r), at(a - 6, r)), mid3(at(a + 4, r), at(a + 5, r), at(a + 6, r)));
    for (let a = 0; a < AZ; a++) {
      // Echo on this ray (or the ones touching it) standing out from both sides, with the distance taken off.
      const level = new Float32Array(W).fill(DRY), sum = new Uint16Array(W + 1);
      for (let r = NEAR; r <= FAR; r++) {
        const x = Math.max(at(a, r), at(a - 1, r), at(a + 1, r));
        if (x > DRY && x - Math.max(beside(a, r), 0) >= 6) level[r] = x - far[r];
        sum[r + 1] = sum[r] + (level[r] > DRY ? 1 : 0);
      }
      let strength = NaN, wobble = WOBBLE, from = 0;
      for (let r = NEAR; r + RUN <= FAR + 1; r++) {
        if (sum[r + RUN] - sum[r] < FILL * RUN) continue;
        const x = [...level.subarray(r, r + RUN)].filter((q) => q > DRY).sort((p, q) => p - q), m = x[x.length >> 1];
        const off = x.map((q) => Math.abs(q - m)).sort((p, q) => p - q)[x.length >> 1];
        if (off < wobble) { wobble = off; strength = m; from = r; }
      }
      if (strength !== strength) continue;
      log?.(`${name} ${(a / 2).toFixed(1)} deg, from ${from} km, wobble ${wobble.toFixed(1)} dB`);
      for (let r = NEAR; r <= FAR; r++) {
        const b = beside(a, r), top = strength + far[r] + 3;
        const here = Math.max(at(a, r), at(a - 1, r), at(a + 1, r));
        if (here <= b || here > top) continue; // nothing false here, or real rain stronger than the beam
        for (let d = -3; d <= 3; d += 0.4) {
          const k = cellAt(a + d, r), w = k < 0 ? DRY : dbz(k);
          if (w > b && w <= top) fix.set(k, b);
        }
      }
    }
  }
  return fix;
}
