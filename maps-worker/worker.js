// radar.ro-weather.app: serves map pictures from the private Backblaze bucket
// "ro-weather-maps" (free, no card). Every reply is kept in Cloudflare's free cache,
// so Backblaze is asked once per picture. Free plan: if the daily request limit is
// hit it stops for the day, it never bills.
let auth = null; // { token, url, until }

async function authorize(env) {
  if (auth && Date.now() < auth.until) return auth;
  // Shared across every Worker copy via KV, so Backblaze is logged in to about once a day
  // (each login counts against its small free daily allowance).
  if (env.LISTS) {
    const saved = await env.LISTS.get("_b2auth", "json");
    if (saved && Date.now() < saved.until) { auth = saved; return auth; }
  }
  const r = await fetch("https://api.backblazeb2.com/b2api/v3/b2_authorize_account", {
    headers: { Authorization: "Basic " + btoa(`${env.B2_KEY_ID}:${env.B2_APP_KEY}`) },
  });
  if (!r.ok) throw new Error("b2 auth " + r.status);
  const j = await r.json();
  auth = { token: j.authorizationToken, url: j.apiInfo.storageApi.downloadUrl, until: Date.now() + 20 * 3600_000 };
  if (env.LISTS) await env.LISTS.put("_b2auth", JSON.stringify(auth), { expirationTtl: 20 * 3600 });
  return auth;
}

// Drawn pictures live in D1 (17 Nov), 16x16 squares packed per row: Backblaze's free
// 2,500 downloads a day ran out. A row: u32 count, then per square u16 x, u16 y, u32 offset,
// u32 length, then the pictures. Big blocks are split into parts, each with its own index.
const B = 16;
const PICT = /^((?:tile|nowcast|s3|gfs\/tile)\/.+)\/(\d+)\/(\d+)\/(\d+)(@2x)?\.webp$/;
// Which of the eight databases a row lives in: two per kind, chosen by the row's own key.
function shard(env, k) {
  // 29 Nov: the charts' data files (and the ECMWF run lists) have their own database: the first, empty one ("DB").
  if (/^(fields\/|ecmwf\/|aifs\/|done-charts-|lists\/done-charts-)/.test(k) && env.DB) return env.DB;
  const kind = k.startsWith("tile/") ? 0 : k.startsWith("nowcast/") ? 1 : k.startsWith("s3/") ? 2 : 3;
  let h = 2166136261;
  for (let i = 0; i < k.length; i++) { h ^= k.charCodeAt(i); h = Math.imul(h, 16777619); }
  return env["T" + (kind * 2 + ((h >>> 0) & 1))];
}
const ALL = (env) => [...[0, 1, 2, 3, 4, 5, 6, 7].map((i) => env["T" + i]), env.DB].filter(Boolean);

async function fromD1(env, key, ctx) {
  const m = PICT.exec(key);
  if (!m || !env.T0) return null;
  const [, g, z, xs, ys, s = ""] = m, x = +xs, y = +ys;
  // 21 Dec: new rows hold 32 x 32 squares ("w" keys); older ones 16 x 16. Try the wide block first.
  for (const blk of [`${g}/${z}/w${Math.floor(x / 32)}/${Math.floor(y / 32)}${s}`, `${g}/${z}/${Math.floor(x / B)}/${Math.floor(y / B)}${s}`]) {
    const r = await fromBlock(env, blk, g, x, y, ctx);
    if (r) return r;
  }
  return null;
}

async function fromBlock(env, blk, g, x, y, ctx) {
  // The whole block, kept in Cloudflare's cache after the first read (23 Nov): the app asks for 16 neighbouring
  // squares at once, and each used to read the same block (up to 1.8 MB) from D1 again. Recent blocks only briefly
  // (a block waiting for a late radar is written again), older ones for a day.
  const ck = new Request("https://blocks.ro-weather.internal/" + encodeURIComponent(blk));
  let parts = null;
  const hit = await caches.default.match(ck).catch(() => null);
  if (hit) {
    const all = new Uint8Array(await hit.arrayBuffer()), dv = new DataView(all.buffer);
    parts = []; let o = 4;
    for (let i = 0, n = dv.getUint32(0); i < n; i++) { const len = dv.getUint32(o); o += 4; parts.push(all.subarray(o, o + len)); o += len; }
  } else {
    let { results } = await shard(env, blk).prepare("SELECT data FROM tiles WHERE k = ?").bind(blk).all();
    if (!results?.length && env.DB) ({ results } = await env.DB.prepare("SELECT data FROM tiles WHERE k = ?").bind(blk).all());
    parts = (results ?? []).map((r) => new Uint8Array(r.data));
    // 21 Dec: rows the job could not save here (over the day's share) are on the GitHub backup.
    if (!parts.length && g.startsWith("tile/")) {
      for (let i = 0; i < 6; i++) {
        const r = await fetch(`https://raw.githubusercontent.com/RoNotBroYT/Ro-Weather-Models/backup-radar/rowsbak/${blk}/${i}.bin`, { cf: { cacheTtl: 300 } }).catch(() => null);
        if (!r?.ok) break;
        parts.push(new Uint8Array(await r.arrayBuffer()));
      }
    }
    if (parts.length) {
      const size = 4 + parts.reduce((a, p) => a + 4 + p.length, 0), all = new Uint8Array(size), dv = new DataView(all.buffer);
      dv.setUint32(0, parts.length); let o = 4;
      for (const p of parts) { dv.setUint32(o, p.length); o += 4; all.set(p, o); o += p.length; }
      const t = Number(g.split("/")[1]);
      const age = Number.isFinite(t) && Date.now() - t < 40 * 60_000 ? 120 : 86400;
      if (ctx) ctx.waitUntil(caches.default.put(ck, new Response(all, { headers: { "Cache-Control": `public, max-age=${age}` } })).catch(() => {}));
    }
  }
  for (const part of parts ?? []) {
    const u = part, v = new DataView(u.buffer, u.byteOffset, u.byteLength);
    const n = v.getUint32(0), base = 4 + n * 12;
    for (let i = 0; i < n; i++) {
      const o = 4 + i * 12;
      if (v.getUint16(o) === x && v.getUint16(o + 2) === y) {
        const off = v.getUint32(o + 4), len = v.getUint32(o + 8);
        return u.slice(base + off, base + off + len);
      }
    }
  }
  return null;
}

// The radar job sends finished blocks here (secret key). Body: per row u16 key length, key,
// u32 part, u32 expiry (unix seconds), u32 data length, data. Old rows go each time.
/**
 * Owner, 29 Nov ("I need something that just doesn't run out"): a daily save allowance per part, kept in the "DB"
 * database. D1's free plan allows 100,000 row writes a day for the whole account; the shares below add up to 95,000,
 * so the radar's share can never be used by anything else, and a runaway bug in one part stops only that part.
 * Each stored row is counted twice (its save now, and its delete when it expires) plus once per key replaced.
 */
const SHARE = { radar: 45000, charts: 25000, satellite: 15000, other: 10000 };
const partOf = (k) => /^(tile|nowcast|lists|data|cells)\//.test(k) ? "radar" : /^(gfs|fields|ecmwf|aifs)\/|^done-charts-/.test(k) ? "charts" : k.startsWith("s3/") ? "satellite" : "other";
let budgetReady = false, pend = {}, lastFlush = 0;
async function budget(env, need) {
  if (!env.DB) return null;
  if (!budgetReady) { await env.DB.prepare("CREATE TABLE IF NOT EXISTS budget (day TEXT NOT NULL, part TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (day, part))").run(); budgetReady = true; }
  const day = new Date().toISOString().slice(0, 10);
  const used = Object.fromEntries((await env.DB.prepare("SELECT part, n FROM budget WHERE day = ?").bind(day).all()).results.map((r) => [r.part, r.n]));
  // 20 Dec (owner: radar out from 19:25 on a wet day while charts/satellite had saves left): a part over its own
  // share may borrow what the others have not used, up to twice its share, while the whole day stays under 95,000
  // (D1's free limit is 100,000). The same rule as radar/count.ts. Still a hard stop for the account.
  const all = Object.keys(SHARE).reduce((s, p) => s + (used[p] ?? 0) + (pend[p] ?? 0), 0);
  const total = Object.values(SHARE).reduce((s, v) => s + v, 0);
  const extra = Object.values(need).reduce((s, v) => s + v, 0);
  for (const [part, n] of Object.entries(need)) {
    const u = (used[part] ?? 0) + (pend[part] ?? 0);
    if (u + n <= SHARE[part]) continue;
    // 21 Dec: the radar comes first. Charts borrowed 33,000 saves by 16:00 and left the radar too little for the
    // evening; only the radar may borrow past 70,000 for the day (GFS charts then come from their GitHub backup).
    if (u + n <= SHARE[part] * 2 && all + extra <= (part === "radar" ? total : 70_000)) continue;
    return { part, used: u, day };
  }
  return { day, ok: true };
}

async function store(req, env) {
  if (!env.PUT_KEY || req.headers.get("x-put-key") !== env.PUT_KEY) return new Response("no", { status: 403 });
  const u = new Uint8Array(await req.arrayBuffer()), v = new DataView(u.buffer);
  const td = new TextDecoder(), rows = [];
  for (let o = 0; o < u.length; ) {
    const kl = v.getUint16(o); o += 2;
    const k = td.decode(u.subarray(o, o + kl)); o += kl;
    const part = v.getUint32(o), exp = v.getUint32(o + 4), dl = v.getUint32(o + 8); o += 12;
    rows.push([k, part, exp, u.slice(o, o + dl)]); o += dl;
  }
  // The daily allowance: refuse (429) a part that has used its share; nothing is written.
  const need = {};
  for (const [k] of rows) { const p = partOf(k); need[p] = (need[p] ?? 0) + 3; }
  const b = await budget(env, need).catch(() => null);
  if (b && !b.ok) return new Response(`over today's ${b.part} share (${b.used} of ${SHARE[b.part]})`, { status: 429 });
  // Per database: drop the old rows of these keys, then write the new ones.
  const per = new Map();
  for (const r of rows) { const db = shard(env, r[0]); if (!per.has(db)) per.set(db, []); per.get(db).push(r); }
  for (const [db, rs] of per) {
    const keys = [...new Set(rs.map((r) => r[0]))];
    const write = () => db.batch([
      ...keys.map((k) => db.prepare("DELETE FROM tiles WHERE k = ?").bind(k)),
      ...rs.map(([k, part, exp, d]) => db.prepare("INSERT OR REPLACE INTO tiles (k, part, exp, data) VALUES (?, ?, ?, ?)").bind(k, part, exp, d)),
    ]);
    try { await write(); }
    catch (e) {
      // A full database (500 MB free limit) stopped the radar on 19 Nov 2026: make room by dropping
      // the rows closest to expiring (throwaway copies, redrawn when needed), then retry.
      if (!/maximum DB size/i.test(String(e?.message ?? e))) throw e;
      await db.prepare("DELETE FROM tiles WHERE k IN (SELECT k FROM tiles ORDER BY exp ASC LIMIT 400)").run();
      await write();
    }
  }
  // Counted in memory and written in one go every ~600 rows or minute (the counter must not itself use up the writes).
  if (b?.ok) {
    for (const [part, n] of Object.entries(need)) pend[part] = (pend[part] ?? 0) + n;
    const total = Object.values(pend).reduce((a, c) => a + c, 0);
    if (total >= 600 || Date.now() - lastFlush > 60_000) {
      const flush = pend; pend = {}; lastFlush = Date.now();
      await env.DB.batch(Object.entries(flush).map(([part, n]) => env.DB.prepare("INSERT INTO budget (day, part, n) VALUES (?, ?, ?) ON CONFLICT (day, part) DO UPDATE SET n = n + excluded.n").bind(b.day, part, n))).catch(() => { for (const [k, v] of Object.entries(flush)) pend[k] = (pend[k] ?? 0) + v; });
    }
  }
  // Expired rows are no longer cleared on every save (20 Nov: that, and an index on exp, made each
  // stored row cost ~4 of D1's 100,000 free writes a day and the radar stopped at 20:15). They are
  // cleared once an hour by /_health (radar/health.ts) instead.
  return new Response(`stored ${rows.length}`, { status: 200 });
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    // Free-limit check (radar/health.ts): each shard's size, from D1's own answer.
    // 2 Dec: per-part cap on Worker calls. Each job part reports its run's calls here once at the end (one D1 write);
    // the totals for the day are in /_budget as "calls-<part>", and a part over its share skips its runs (radar/count.ts).
    if (url.pathname === "/_calls" && req.method === "POST" && env.DB) {
      if (!env.PUT_KEY || req.headers.get("x-put-key") !== env.PUT_KEY) return new Response("no", { status: 403 });
      const { part, n } = await req.json().catch(() => ({}));
      if (!/^[a-z0-9-]{1,20}$/.test(part ?? "") || !(n >= 0 && n < 100000)) return new Response("bad", { status: 400 });
      const day = new Date().toISOString().slice(0, 10);
      await env.DB.prepare("INSERT INTO budget (day, part, n) VALUES (?, ?, ?) ON CONFLICT (day, part) DO UPDATE SET n = n + excluded.n").bind(day, `calls-${part}`, Math.round(n)).run().catch(() => null);
      return new Response("ok");
    }
    if (url.pathname === "/_budget" && env.DB) {
      // 29 Nov security check: key needed (it showed everyone how close each part is to its daily cut-off).
      if (!env.PUT_KEY || req.headers.get("x-put-key") !== env.PUT_KEY) return new Response("no", { status: 403 });
      const day = new Date().toISOString().slice(0, 10);
      const r = await env.DB.prepare("SELECT part, n FROM budget WHERE day = ?").bind(day).all().catch(() => ({ results: [] }));
      return new Response(JSON.stringify({ day, share: SHARE, used: Object.fromEntries(r.results.map((x) => [x.part, x.n])) }), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
    }
    if (url.pathname === "/_health") {
      if (!env.PUT_KEY || req.headers.get("x-put-key") !== env.PUT_KEY) return new Response("no", { status: 403 });
      const dbs = [...ALL(env), env.DB].filter(Boolean);
      const sizes = await Promise.all(dbs.map(async (db) => {
        try {
          // Hourly: delete what has expired (moved here from every save).
          const now = Math.floor(Date.now() / 1000);
          await db.prepare("DELETE FROM tiles WHERE exp < ?").bind(now).run().catch(() => null);
          const r = await db.prepare("SELECT 1").run();
          // Space really in use: the file minus pages SQLite has freed (re-used before it grows).
          let file = r.meta?.size_after ?? null;
          // ?trim: a shard over 75% loses its soonest-to-expire rows (oldest frames, going soon anyway)
          // in rounds until under 70%, so it never reaches "full". Freed space is re-used at once.
          if (url.searchParams.has("trim") && file != null) {
            try {
              for (let k = 0; k < 12 && file / (500 * 1024 * 1024) > 0.75; k++) {
                const d = await db.prepare("DELETE FROM tiles WHERE k IN (SELECT k FROM tiles ORDER BY exp ASC LIMIT 200)").run();
                file = d.meta?.size_after ?? file;
                if (!d.meta?.changes) break;
              }
            } catch (e) { return { file, free: null, trimError: String(e?.message ?? e).slice(0, 160) }; }
          }
          return { file, free: null };
        } catch { return null; }
      }));
      return Response.json({ sizes });
    }
    if (req.method === "POST" && url.pathname === "/_put") return store(req, env).catch((e) => new Response("store failed: " + String(e?.message ?? e).slice(0, 300), { status: 500 }));
    if (req.method !== "GET" && req.method !== "HEAD") return new Response("no", { status: 405 });
    const key = decodeURIComponent(url.pathname.slice(1));
    if (!key) return new Response("Ro-Weather maps", { status: 200 });
    const cache = caches.default;
    const cacheKey = new Request(url.origin + url.pathname);
    let res = await cache.match(cacheKey);
    if (res) return res;
    // The frame lists ("done-*.json") from D1 first (23 Nov): KV's free 1,000 writes a day ran out and the
    // radar froze; the job now also saves each list to D1 as "lists/<name>" (one row each time).
    if (env.T0 && /^done-[a-z]+\.json$/.test(key)) {
      const lk = "lists/" + key;
      const row = await shard(env, lk).prepare("SELECT data FROM tiles WHERE k = ? AND part = 0").bind(lk).first().catch(() => null);
      if (row) {
        let body = new Uint8Array(row.data);
        // 12 Dec (owner): when the radar job is over its daily share it draws only the newest frames to the backup
        // copy (GitHub, free). If the main list is over 20 min old, add the backup list's newer frames; their
        // pictures are sent on to the backup copy below (tile/<t>/sheetN.webp redirect). No website change needed.
        if (key === "done-radar.json") {
          try {
            const main = JSON.parse(new TextDecoder().decode(body));
            const ts = main.filter((g) => g.startsWith("tile/")).map((g) => Number(g.split("/")[1])).filter(Number.isFinite);
            const newest = ts.length ? Math.max(...ts) : 0;
            if (Date.now() - newest > 20 * 60_000) {
              const r = await fetch("https://raw.githubusercontent.com/RoNotBroYT/Ro-Weather-Models/backup-radar/lists/backup-radar.json", { cf: { cacheTtl: 60 } });
              const more = r.ok ? await r.json() : [];
              const add = more.filter((g) => typeof g === "string" && g.startsWith("tile/") && Number(g.split("/")[1]) > newest);
              if (add.length) body = new TextEncoder().encode(JSON.stringify([...main, ...add]));
            }
          } catch {}
        }
        res = new Response(body, { status: 200, headers: { "Access-Control-Allow-Origin": "*", "Cache-Control": "public, max-age=30", "Content-Type": "application/json" } });
        ctx.waitUntil(cache.put(cacheKey, res.clone()));
        return res;
      }
    }
    // The small lists the radar job keeps (what's ready, the chart run): from KV, free and
    // generous, so they never use up Backblaze's daily download allowance (16 Nov).
    if (env.LISTS && /\.(json|bin)$/.test(key)) {
      const v = await env.LISTS.get(key, "arrayBuffer");
      if (v) {
        const hk = new Headers({ "Access-Control-Allow-Origin": "*", "Cache-Control": "public, max-age=60",
          "Content-Type": key.endsWith(".json") ? "application/json" : "application/octet-stream" });
        res = new Response(v, { status: 200, headers: hk });
        ctx.waitUntil(cache.put(cacheKey, res.clone()));
        return res;
      }
    }
    const pic = await fromD1(env, key, ctx).catch(() => null);
    if (pic) {
      const hk = new Headers({ "Access-Control-Allow-Origin": "*", "Cache-Control": "public, max-age=86400, immutable",
        "Content-Type": pic[0] === 0x52 && pic[1] === 0x49 ? "image/webp" : "image/jpeg" });
      res = new Response(pic, { status: 200, headers: hk });
      ctx.waitUntil(cache.put(cacheKey, res.clone()));
      return res;
    }
    // Chart line files and wind grids, stored whole in D1 under their own address.
    // 24 Nov: + each radar frame's ready-made world / Europe / UK pictures ("tile/<t>/sheet4.webp").
    if (env.T0 && (/^((gfs|ecmwf|aifs)\/(isobars|contours|windgrid)|lightning|snowcover|cells|fields)\//.test(key) || /^(ecmwf|aifs)\/meta\.json$|^done-charts-/.test(key) || /^(tile|nowcast)\/[\d/]+\/sheet\d(\.webp|p\.png)$/.test(key))) {
      const row = await shard(env, key).prepare("SELECT data FROM tiles WHERE k = ? AND part = 0").bind(key).first().catch(() => null);
      if (row) {
        // Live lightning changes every 20 s, its list every 5 min, the newest storm cells every 5 min; the rest never changes.
        const age = /^(ecmwf|aifs)\/meta\.json$|^done-charts-/.test(key) ? "public, max-age=30" : key === "lightning/live.json" || key === "cells/latest.json" ? "public, max-age=15" : key === "lightning/index.json" ? "public, max-age=60" : key.startsWith("snowcover/") ? "public, max-age=1800" : "public, max-age=86400, immutable";
        res = new Response(new Uint8Array(row.data), { status: 200, headers: { "Access-Control-Allow-Origin": "*", "Cache-Control": age, "Content-Type": key.endsWith(".png") ? "image/png" : key.endsWith(".webp") ? "image/webp" : "application/json" } });
        ctx.waitUntil(cache.put(cacheKey, res.clone()));
        return res;
      }
    }
    // 12 Dec (owner: radar froze at the job's daily Worker share): a radar frame's whole-area picture not in D1 may have
    // been drawn by a "backup only" run (branch backup-radar on GitHub, free). Sent there instead of asking Backblaze
    // (these pictures were never in Backblaze); a frame not drawn at all gets GitHub's 404. Same single request here.
    if (/^tile\/\d+\/sheet\d\.webp$/.test(key)) return new Response(null, { status: 302, headers: { "Location": `https://raw.githubusercontent.com/RoNotBroYT/Ro-Weather-Models/backup-radar/${key}?via=backup`, "Access-Control-Allow-Origin": "*", "Cache-Control": "public, max-age=60" } });
    // 29 Nov: the ECMWF charts and every chart data file live only in D1; not there = not drawn yet (never ask Backblaze).
    // 21 Dec: GFS charts not saved here (over the day's share) are read from their GitHub backup copy.
    if (/^(fields\/gfs|gfs\/(contours|isobars|windgrid))\//.test(key)) return new Response(null, { status: 302, headers: { "Location": `https://raw.githubusercontent.com/RoNotBroYT/Ro-Weather-Models/backup-charts-gfs/${key}`, "Access-Control-Allow-Origin": "*", "Cache-Control": "public, max-age=300" } });
    if (/^(fields|ecmwf|aifs)\/|^done-charts-/.test(key)) return new Response("not drawn yet", { status: 404, headers: { "Access-Control-Allow-Origin": "*", "Cache-Control": "public, max-age=30" } });
    let a = await authorize(env);
    const path = `${a.url}/file/${env.B2_BUCKET}/${key.split("/").map(encodeURIComponent).join("/")}`;
    let b = await fetch(path, { headers: { Authorization: a.token } });
    if (b.status === 401) { auth = null; if (env.LISTS) await env.LISTS.delete("_b2auth"); a = await authorize(env); b = await fetch(path, { headers: { Authorization: a.token } }); }
    const h = new Headers();
    h.set("Access-Control-Allow-Origin", "*");
    h.set("Content-Type", b.headers.get("Content-Type") ?? "application/octet-stream");
    if (!b.ok) {
      // Never keep a real failure (a 502 was served for hours, 17 Nov). But a "not there" is kept 5 minutes at the edge
      // (29 Nov security check): repeated asks for made-up names would otherwise each cost a Backblaze download.
      if (b.status === 404) {
        h.set("Cache-Control", "public, max-age=300");
        res = new Response(null, { status: 404, headers: h });
        ctx.waitUntil(cache.put(cacheKey, res.clone()));
        return res;
      }
      h.set("Cache-Control", "no-store");
      return new Response(null, { status: 502, headers: h });
    } else {
      // Live files (lists, lightning) change; drawn pictures never do.
      const live = /\.(json|bin)$/.test(key);
      h.set("Cache-Control", live ? "public, max-age=60" : "public, max-age=86400, immutable");
      res = new Response(b.body, { status: 200, headers: h });
    }
    ctx.waitUntil(cache.put(cacheKey, res.clone()));
    return res;
  },
};
