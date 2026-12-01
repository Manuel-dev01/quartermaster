/**
 * Read-only HTTP (node:http, no dependencies):
 *   GET /health   liveness + run state, for the supervisor's /healthz (200 while the soak is healthy, finished or
 *                 paused; 503 when it can't run: not configured, not allowed on this chain, or stopped by a guard)
 *   GET /stats    the full live statistics (counts, latency, gas, spend, relayer, finality, samples)
 * There are no write routes: the soak is started and stopped by its process (and QM_SOAK_ENABLED on Railway).
 */
import http from "node:http";
import type { SoakStats } from "./stats";

export interface StatusSource {
  health(): { ok: boolean; state: string; reason?: string; chainId?: number; settled?: number; target?: number };
  stats(samples?: number): SoakStats | undefined;
}

const json = (res: http.ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
};

export function createServer(src: StatusSource): http.Server {
  let cache: { at: number; n: number; body: SoakStats | undefined } | undefined;
  return http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://soak");
    if (req.method !== "GET" && req.method !== "HEAD") return json(res, 405, { error: "The soak's API is read-only." });
    if (url.pathname === "/health") {
      const h = src.health();
      return json(res, h.ok ? 200 : 503, h);
    }
    if (url.pathname === "/stats") {
      const n = Math.min(50, Math.max(0, Number(url.searchParams.get("samples") ?? 10) || 0));
      if (!cache || Date.now() - cache.at > 5_000 || cache.n !== n) cache = { at: Date.now(), n, body: src.stats(n) };
      return cache.body ? json(res, 200, cache.body) : json(res, 503, { error: "The soak hasn't started a run yet.", ...src.health() });
    }
    if (url.pathname === "/") return json(res, 200, { service: "quartermaster-soak", routes: ["/health", "/stats?samples=10"] });
    json(res, 404, { error: "Not found. Routes: /health, /stats." });
  });
}
