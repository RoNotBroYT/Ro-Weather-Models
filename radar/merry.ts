/**
 * Christmas countdown (owner, 24 Dec 2026): words drawn on a few radar pictures only. Every scan from 21:35
 * say how long is left (in the middle of the UK, with Christmas tree lights over the land that swap on and off each scan); 00:00 says
 * It's Christmas and 09:00 Merry Christmas. merry/<time>.png is the list: no file, no words.
 * Up to the app's normal UK view (zoom 7 and below; owner, 24 Dec), so close in on a town the radar is always the real one, in colours with a white
 * edge that no rain has. The rain data, storm cells and the forecast are never touched. Any trouble: the plain picture.
 */
import { readdirSync, promises as fs } from "fs";
import { createCanvas, loadImage } from "@napi-rs/canvas";

const DIR = new URL("./merry/", import.meta.url);
const TIMES = new Set<number>((() => { try { return readdirSync(DIR).filter((f) => /^\d+\.png$/.test(f)).map((f) => parseInt(f)); } catch { return []; } })());
const WEST = -13, EAST = 4, NORTH = 62.2;   // the ground each picture covers (web map shape)
const KEY = /^tile\/(\d+)\/(\d+)\/(\d+)\/(\d+)@2x\.webp$/;
const words = new Map<number, ReturnType<typeof loadImage>>();

export async function merry(key: string, buf: Buffer): Promise<Buffer> {
  const m = KEY.exec(key);
  if (!m || +m[2] > 7 || !TIMES.has(+m[1])) return buf;
  try {
    const t = +m[1];
    if (!words.has(t)) words.set(t, fs.readFile(new URL(`${t}.png`, DIR)).then((b) => loadImage(b)));
    const w = await words.get(t)!;
    const pic = await loadImage(buf), S = pic.width, n = 2 ** +m[2];
    const ww = ((EAST - WEST) / 360) * n * S, hh = (ww * w.height) / w.width, r = (NORTH * Math.PI) / 180;
    const x = ((WEST + 180) / 360) * n * S - +m[3] * S;
    const y = ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n * S - +m[4] * S;
    if (x > S || y > S || x + ww < 0 || y + hh < 0) return buf;
    const c = createCanvas(S, S), g = c.getContext("2d");
    g.drawImage(pic, 0, 0); g.drawImage(w, x, y, ww, hh);
    return Buffer.from(await c.encode("webp", 92));
  } catch (e) { console.warn("merry", String(e).slice(0, 150)); return buf; }
}
