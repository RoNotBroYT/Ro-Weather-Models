/**
 * Merry Christmas (owner, 24 Dec 2026): the words drawn on two radar pictures only, 00:00 and 09:00 on Christmas Day.
 * Only zoomed out (zoom 6 and below), so close in on a town the radar is always the real one, and in green, which is
 * not a rain, sleet or snow colour. The rain data, storm cells and the forecast are never touched. Any trouble: the
 * plain picture is used.
 */
import { promises as fs } from "fs";
import { createCanvas, loadImage } from "@napi-rs/canvas";

const TIMES = new Set([Date.UTC(2026, 11, 25, 0), Date.UTC(2026, 11, 25, 9)]);
const LON = -3.6, LAT = 54.9, WIDE = 11.6;   // middle of the words, and how many degrees across
const KEY = /^tile\/(\d+)\/(\d+)\/(\d+)\/(\d+)@2x\.webp$/;
let words: ReturnType<typeof loadImage> | null = null;

export async function merry(key: string, buf: Buffer, times = TIMES): Promise<Buffer> {
  const m = KEY.exec(key);
  if (!m || !times.has(+m[1]) || +m[2] > 6) return buf;
  try {
    const w = await (words ??= fs.readFile(new URL("./merry.png", import.meta.url)).then((b) => loadImage(b)));
    const pic = await loadImage(buf), S = pic.width, n = 2 ** +m[2];
    const ww = (WIDE / 360) * n * S, hh = (ww * w.height) / w.width, r = (LAT * Math.PI) / 180;
    const x = ((LON + 180) / 360) * n * S - ww / 2 - +m[3] * S;
    const y = ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n * S - hh / 2 - +m[4] * S;
    if (x > S || y > S || x + ww < 0 || y + hh < 0) return buf;
    const c = createCanvas(S, S), g = c.getContext("2d");
    g.drawImage(pic, 0, 0); g.drawImage(w, x, y, ww, hh);
    return Buffer.from(await c.encode("webp", 92));
  } catch (e) { console.warn("merry", String(e).slice(0, 150)); return buf; }
}
