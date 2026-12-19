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
// 2 Dec (owner: per-part cap): each part has a daily share of the Worker's 100,000 free requests. At the start of a
// run the day's total so far is read (one call); a part over its share skips the run. At the end the run's count is
// added to the total (one call). About 65,000 a day for all parts together, leaving ~35,000 for people using the maps.
const SHARE: Record<string, number> = { radar: 10000, forecast: 8000, lightning: 11000, sat: 16000, charts: 12000, ecmwf: 4000, aifs: 4000 };
const PART = process.env.CHART_MODEL === "ifs" ? "ecmwf" : process.env.CHART_MODEL === "aifs" ? "aifs" : process.env.PART ?? "";
const KEY = process.env.MAPS_PUT_KEY;
// RW_BACKUP_ONLY=1 forces the backup-only mode (a local dry run).
if (process.env.RW_BACKUP_ONLY === "1") (globalThis as { __rwBackupOnly?: boolean }).__rwBackupOnly = true;
if (KEY && SHARE[PART]) {
  const b = await real("https://radar.ro-weather.app/_budget", { headers: { "x-put-key": KEY }, signal: AbortSignal.timeout(10_000) })
    .then((r) => (r.ok ? r.json() : null)).catch(() => null) as { used?: Record<string, number> } | null;
  const own = b?.used?.[`calls-${PART}`] ?? 0;
  // 19 Dec (owner: the radar forecast stopped at 13:00 though the day's total was far from the limit): a part over
  // its own share may borrow what the others left unused, up to twice its share, while the whole day stays
  // under 85,000 of the 100,000.
  const total = Object.entries(b?.used ?? {}).filter(([k]) => k.startsWith("calls-")).reduce((a, [, v]) => a + (Number(v) || 0), 0);
  const borrow = own >= SHARE[PART] && own < SHARE[PART] * 2 && total > 0 && total < 85_000;
  const used = borrow ? 0 : own;
  console.log(`[worker-cap] ${PART}: ${own} of ${SHARE[PART]} calls used today (all parts ${total})${borrow ? ", borrowing unused share" : ""}`);
  // 12 Dec (owner: radar froze for hours at the cap): the radar part then runs "backup only" (predraw.ts): the newest
  // frames' whole-area pictures go to the backup branch alone, with no Worker call at all (any is refused below).
  if (used >= SHARE[PART] && PART === "radar" && process.env.RW_NO_BACKUP_ONLY !== "1") {
    console.log(`[worker-cap] ${PART} is over today's share: backup-only run (newest frames to branch backup-${PART}, no Worker calls)`);
    (globalThis as { __rwBackupOnly?: boolean }).__rwBackupOnly = true;
  } else if (used >= SHARE[PART]) { console.log(`[worker-cap] ${PART} is over today's share: run skipped`); process.exit(0); }
  if (!(globalThis as { __rwBackupOnly?: boolean }).__rwBackupOnly) {
  let sent: Promise<unknown> | null = null;
  const send = () => (sent ??= real("https://radar.ro-weather.app/_calls", { method: "POST", headers: { "x-put-key": KEY, "Content-Type": "application/json" },
    body: JSON.stringify({ part: PART, n: [...counts.values()].reduce((a, c) => a + c, 0) + 2 }), signal: AbortSignal.timeout(10_000) }).catch(() => null));
  process.on("beforeExit", () => { void send(); });
  // Parts that end with process.exit (lightning, a failed radar file) report first too.
  const realExit = process.exit.bind(process);
  // Synchronous (curl), so nothing after process.exit runs while the report goes out.
  process.exit = ((code?: number) => {
    if (!sent) try {
      sent = Promise.resolve();
      const n = [...counts.values()].reduce((a, c) => a + c, 0) + 2;
      require("node:child_process").execFileSync("curl", ["-s", "-m", "10", "-X", "POST", "-H", `x-put-key: ${KEY}`, "-H", "Content-Type: application/json",
        "--data", JSON.stringify({ part: PART, n }), "https://radar.ro-weather.app/_calls"], { stdio: "ignore" });
    } catch { /* never block the exit */ }
    return realExit(code);
  }) as typeof process.exit;
  }
}
// Backup only: every call to the Worker is refused (a hard stop; nothing counted, nothing reported).
if ((globalThis as { __rwBackupOnly?: boolean }).__rwBackupOnly) globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
  const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (u.includes("radar.ro-weather.app")) return Promise.reject(new Error(`backup-only: no Worker calls (${u.slice(0, 80)})`));
  return real(input as never, init);
}) as typeof fetch;
export {};
