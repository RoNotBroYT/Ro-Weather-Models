// 30 Nov: counts this run's calls to the maps Worker (radar.ro-weather.app) by kind and prints them at the end,
// to find what was using up the Worker's free 100,000 requests a day. Imported first by predraw.ts and charts.ts.
const counts = new Map<string, number>();
const kindOf = (u: string) => {
  const p = new URL(u).pathname.slice(1);
  if (p === "_put") return "_put (saves)";
  if (p.startsWith("_")) return p;
  const parts = p.split("/");
  return parts.length > 1 ? `${parts[0]}/${parts[1].replace(/[0-9]+/g, "#")}` : p.replace(/[0-9]+/g, "#");
};
const real = globalThis.fetch;
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
  try {
    const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (u.includes("radar.ro-weather.app")) { const k = kindOf(u); counts.set(k, (counts.get(k) ?? 0) + 1); }
  } catch { /* never break a fetch for counting */ }
  return real(input as never, init);
}) as typeof fetch;
let done = false;
const report = () => {
  if (done || !counts.size) return;
  done = true;
  const total = [...counts.values()].reduce((a, b) => a + b, 0);
  console.log(`[worker-calls] ${process.env.PART ?? "?"}${process.env.CHART_MODEL ? "/" + process.env.CHART_MODEL : ""} total ${total}: ` +
    [...counts].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([k, n]) => `${k} ${n}`).join(", "));
};
process.on("beforeExit", report);
process.on("exit", report);
export {};
