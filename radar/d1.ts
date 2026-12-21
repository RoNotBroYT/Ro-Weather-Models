import { backupKeep } from "./backup";
// Drawn map pictures and chart files in Cloudflare D1, through radar.ro-weather.app/_put (17 Nov):
// Backblaze's free 2,500 downloads a day ran out. Squares are packed 16x16 per row (one row per
// square would be past D1's free 100,000 writes a day); see maps-worker/worker.js for the format.
const PUT_KEY = process.env.MAPS_PUT_KEY;
export const d1On = !!PUT_KEY && !!process.env.R2_ENDPOINT;
const PICT = /^((?:tile|nowcast|s3|gfs\/tile)\/.+)\/(\d+)\/(\d+)\/(\d+)(@2x)?\.webp$/;
// 21 Dec (owner: never run out again): 32 x 32 squares per row, about a quarter of the rows (and saves) of 16 x 16.
// Wide blocks are keyed "<group>/<z>/w<bx>/<by>" so the Worker can still read older 16 x 16 rows.
const BLK = 32, PART_MAX = 1_800_000;
export const pending = new Map<string, Map<string, [number, number, Buffer][]>>();
/**
 * Owner, 28 Nov (never touch the free write limit): squares already inside a frame's ready-made picture ("sheet") are not
 * stored again one by one. The app and site cut them from the sheet. Key: "<group>|<zoom>" -> [x0, x1, y0, y1].
 */
export const sheetsMade = new Map<string, readonly [number, number, number, number]>();

/** The 16 x 16 block a picture is stored in ("tile/T/z/bx/by@2x"), or null if it isn't a map square. */
export function blockOf(Key: string): string | null {
  const m = PICT.exec(Key);
  if (!m) return null;
  const [, g, z, xs, ys, sfx = ""] = m;
  return `${g}/${z}/w${Math.floor(+xs / BLK)}/${Math.floor(+ys / BLK)}${sfx}`;
}

/** Keep a drawn square for its frame's block; false if the key isn't a map square. */
export function hold(Key: string, buf: Buffer) {
  const m = PICT.exec(Key);
  if (!m) return false;
  const [, g, z, xs, ys, sfx = ""] = m, x = +xs, y = +ys;
  const blk = `${g}/${z}/w${Math.floor(x / BLK)}/${Math.floor(y / BLK)}${sfx}`;
  let gm = pending.get(g); if (!gm) pending.set(g, (gm = new Map()));
  let sq = gm.get(blk); if (!sq) gm.set(blk, (sq = []));
  sq.push([x, y, buf]);
  return true;
}

const rec = (k: string, part: number, exp: number, data: Buffer) => {
  const kb = Buffer.from(k), m = Buffer.alloc(2), t = Buffer.alloc(12);
  m.writeUInt16BE(kb.length); t.writeUInt32BE(part, 0); t.writeUInt32BE(exp, 4); t.writeUInt32BE(data.length, 8);
  return [m, kb, t, data];
};
let cleaned = false;
/** 1 Dec: once the Worker says its daily limit is reached, this run makes no more calls (it was retrying hundreds
 *  of chart files every 5 minutes, which kept using the limit up the moment it reset). */
export let limited = false;
async function send(recs: Buffer[], what: string) {
  if (limited) throw new Error(`d1 put ${what}: Worker daily limit reached, skipped`);
  // At most ~6 MB a request (big satellite frames were turned away whole), each tried 3 times.
  // About 1 MB a request (23 Nov): 6 MB ones ran past the free Worker's CPU limit and failed ("exceededResources").
  const MAX = 1_000_000;
  for (let i = 0; i < recs.length; ) {
    const part: Buffer[] = [];
    let size = 0;
    while (i < recs.length && (part.length === 0 || size + recs[i].length + recs[i + 1].length + recs[i + 2].length + recs[i + 3].length < MAX)) {
      for (let k = 0; k < 4; k++) { size += recs[i].length; part.push(recs[i++]); }
    }
    for (let a = 1; ; a++) {
      try { await sendOne(part, what); break; }
      catch (e) { if (limited || a >= 3) throw e; await new Promise((r) => setTimeout(r, 2000 * a)); }
    }
  }
}
async function sendOne(recs: Buffer[], what: string) {
  const r = await fetch(`https://radar.ro-weather.app/_put${cleaned ? "" : "?clean"}`, { method: "POST", headers: { "x-put-key": PUT_KEY! }, body: Buffer.concat(recs), signal: AbortSignal.timeout(60_000) });
  if (!r.ok) {
    const t = (await r.text()).slice(0, 200);
    if (r.status === 429 || t.includes("1027")) { limited = true; console.warn("[d1] Worker daily limit reached: no more saves this run"); }
    throw new Error(`d1 put ${what} ${r.status} ${t}`);
  }
  cleaned = true;
}

/** Send one finished frame's squares (packed, split if big); kept `hours` hours. */
// How long each kind is kept, so each pair of free databases (500 MB each) never fills:
// radar 7 h (the lists offer 6 h), forecast 2 h (only the newest run is shown), satellite 13 h
// (the 12 h loop), charts 14 h (the newest run and the one before; runs come every 6 h).
// 24 h loop (owner, 7 Dec): frames on the hour and half hour are kept 25 h, the rest 7 h (fits the free D1 space).
// Owner, 8 Dec: the 24 h loop is 15-min frames back to 24 h, 10-min to 12 h, 5-min for the last 6 h.
export const frameKeepH = (t: number) => !(t > 0) ? 7 : t % 900_000 === 0 ? 25 : t % 600_000 === 0 ? 13 : 7;
export const halfHour = (k: string) => frameKeepH(Number(k.split("/")[1])) > 7;
export const keepHours = (k: string) => k.startsWith("fields/") ? 30 : k.startsWith("snowcover/") ? 72 : k.startsWith("lightning/") ? 26 : k.startsWith("tile/") || k.startsWith("data/") || k.startsWith("cells/") ? frameKeepH(Number(k.split("/")[1])) : k.startsWith("nowcast/") ? 2 : k.startsWith("s3/") ? 13 : 14;

export async function flush(g: string, _hours?: number) {
  const gm = pending.get(g);
  if (!gm) return;
  const exp = Math.floor(Date.now() / 1000) + keepHours(g) * 3600;
  const recs: Buffer[] = [];
  const rows: [string, number, Buffer][] = [];
  for (const [blk, sq0] of gm) {
    const z = +blk.split("/").at(-3)!;
    const a = sheetsMade.get(`${g}|${z}`);
    const sq = a ? sq0.filter(([x, y]) => x < a[0] || x > a[1] || y < a[2] || y > a[3]) : sq0;
    if (!sq.length) continue;
    let part = 0;
    for (let i = 0; i < sq.length; ) {
      const chunk: [number, number, Buffer][] = [];
      let size = 0;
      while (i < sq.length && (chunk.length === 0 || size + sq[i][2].length < PART_MAX)) { size += sq[i][2].length; chunk.push(sq[i++]); }
      const head = Buffer.alloc(4 + chunk.length * 12);
      head.writeUInt32BE(chunk.length, 0);
      let off = 0;
      chunk.forEach(([x, y, b], j) => { const o = 4 + j * 12; head.writeUInt16BE(x, o); head.writeUInt16BE(y, o + 2); head.writeUInt32BE(off, o + 4); head.writeUInt32BE(b.length, o + 8); off += b.length; });
      const data = Buffer.concat([head, ...chunk.map((c) => c[2])]);
      if (g.startsWith("tile/")) rows.push([blk, part, data]);
      recs.push(...rec(blk, part++, exp, data));
    }
  }
  // 21 Dec (owner: the backup failed too): radar rows the Worker would not take go to the GitHub backup as they are,
  // so zoomed-in squares still load (the Worker reads rowsbak/<block>/<part>.bin when D1 has no row).
  try { await send(recs, g); }
  catch (e) { for (const [blk, part, data] of rows) backupKeep(`rowsbak/${blk}/${part}.bin`, data); throw e; }
  pending.delete(g);
}

/** 1 Dec: chart files wait here and go together, about 1 MB a request (each was its own request: ~900 a run). */
const fileQueue: Buffer[] = [];
let fileQueueSize = 0;
/** A batch that failed: the run's done list must then not be saved (it would claim files that were never stored). */
let lostFiles = false;
const BATCHED = /^(fields|ecmwf|aifs|gfs)\//;
export async function flushFiles() {
  if (!fileQueue.length) return;
  const recs = fileQueue.splice(0);
  fileQueueSize = 0;
  try { await send(recs, `${recs.length / 4} chart files`); }
  catch (e) { lostFiles = true; throw e; }
}

/** A whole file (chart lines, wind grid) under its own address; kept `hours` hours. */
export async function putFile(Key: string, body: Buffer | string, _hours?: number) {
  backupKeep(Key, body);
  const r = rec(Key, 0, Math.floor(Date.now() / 1000) + keepHours(Key) * 3600, Buffer.from(body));
  if (BATCHED.test(Key) && !/meta\.json$/.test(Key)) {
    fileQueue.push(...r);
    fileQueueSize += r.reduce((a, b) => a + b.length, 0);
    if (fileQueueSize >= 900_000) await flushFiles();
    return;
  }
  // Lists and run info go last, after every file they point to has been saved.
  await flushFiles();
  if (lostFiles && /^done-/.test(Key)) throw new Error(`d1 put ${Key}: some chart files were not saved this run, list kept as it was`);
  await send(r, Key);
}
// Anything still waiting when the job ends is sent then.
process.on("beforeExit", () => { if (fileQueue.length && !limited) void flushFiles().catch((e) => console.warn("d1 final", String(e).slice(0, 150))); });
