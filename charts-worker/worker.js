// charts.ro-weather.app (owner, 19 Dec): the chart files read straight from the public backup-charts-*
// branches the chart jobs save to, cached at Cloudflare. GitHub Pages froze on 18 Dec (every upload
// "succeeded" but it kept serving the old copy), so the site no longer depends on Pages.
const REPO = "https://raw.githubusercontent.com/RoNotBroYT/Ro-Weather-Models";
const MODELS = new Set(["ecmwf", "aifs", "icon", "gfsx", "gfs"]);

export default {
  async fetch(req, env, ctx) {
    if (req.method !== "GET" && req.method !== "HEAD") return new Response("Method not allowed", { status: 405 });
    const url = new URL(req.url);
    const path = url.pathname.replace(/^\/+/, "");
    const parts = path.split("/");
    const model = parts[0] === "fields" ? parts[1] : parts[0];
    if (!MODELS.has(model) || path.includes("..")) return new Response("Not found", { status: 404 });
    // The run lists change every few hours: a short cache. Pictures for a run never change: a long one.
    const isList = path.endsWith("meta.json") || path.endsWith("index.json");
    const ttl = isList ? 60 : 86400;
    const cache = caches.default;
    const key = new Request(`https://charts.ro-weather.app/${path}`);
    let res = await cache.match(key);
    if (!res) {
      const up = await fetch(`${REPO}/backup-charts-${model}/${path}`, { cf: { cacheTtl: isList ? 60 : 3600, cacheEverything: true } });
      if (!up.ok) return new Response("Not found", { status: up.status === 404 ? 404 : 502, headers: { "cache-control": "max-age=30" } });
      const type = path.endsWith(".json") ? "application/json" : path.endsWith(".png") ? "image/png" : path.endsWith(".webp") ? "image/webp"
        : up.headers.get("content-type") || "application/octet-stream";
      res = new Response(up.body, { headers: {
        "content-type": type,
        "cache-control": `public, max-age=${ttl}, s-maxage=${ttl}`,
        "access-control-allow-origin": "*",
      } });
      ctx.waitUntil(cache.put(key, res.clone()));
    }
    return res;
  },
};
