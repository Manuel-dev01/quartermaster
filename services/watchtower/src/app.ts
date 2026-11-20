/**
 * Watchtower HTTP API (Hono, loopback by default).
 *
 *   GET  /health                no auth
 *   POST /events                bearer token (optionally scoped to one source); 202 {counted, count, alert?}
 *   GET  /alerts?realm&agent&limit   admin token (source "*"); the console proxies it server-side
 *   GET  /alerts/:id            admin token
 *   GET  /events?agent&limit    admin token
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { Hono, type Context, type Next } from "hono";
import type { Source } from "./events";
import type { Watchtower } from "./watchtower";

export interface WatchtowerToken {
  token: string;
  /** Restrict POST /events to one source; "*" for any. */
  source: Source | "*";
}

const digest = (s: string) => createHash("sha256").update(s, "utf8").digest();

export function createWatchtowerApp(w: Watchtower, o: { tokens: WatchtowerToken[]; info?: () => Record<string, unknown> }) {
  const grants = o.tokens.map((t) => {
    if (t.token.length < 24) throw new Error("Watchtower tokens must be at least 24 characters.");
    return { ...t, d: digest(t.token) };
  });
  const app = new Hono<{ Variables: { grant: WatchtowerToken } }>();
  const adminOnly = async (c: Context<{ Variables: { grant: WatchtowerToken } }>, next: Next) => {
    if (c.get("grant").source !== "*") return c.json({ error: "Reading alerts and events needs the watchtower's admin token." }, 403);
    await next();
  };

  // public: liveness only. No agents, realms, addresses or alert contents.
  app.get("/health", (c) =>
    c.json({
      ok: true,
      service: "@quartermaster/watchtower",
      rule: { threshold: w.o.rule.threshold, windowSeconds: Math.round(w.o.rule.windowMs / 1000) },
      guardianConfigured: Boolean(w.o.guardian),
      ...(o.info?.() ?? {}),
    }),
  );

  app.use("*", async (c, next) => {
    const m = /^Bearer (.+)$/.exec(c.req.header("authorization") ?? "");
    if (!m) return c.json({ error: "Missing bearer token." }, 401);
    const d = digest(m[1]!);
    const g = grants.find((x) => timingSafeEqual(x.d, d));
    if (!g) return c.json({ error: "That token isn't valid for this watchtower." }, 401);
    c.set("grant", g);
    await next();
  });

  app.post("/events", async (c) => {
    const raw = (await c.req.json().catch(() => undefined)) as { source?: string } | undefined;
    if (!raw || typeof raw !== "object") return c.json({ error: "Send a JSON event." }, 400);
    const g = c.get("grant");
    if (g.source !== "*" && raw.source !== g.source) return c.json({ error: `This token may only report events from the ${g.source}.` }, 403);
    const r = await w.ingest(raw);
    if (!r.ok) return c.json({ error: r.error }, 400);
    return c.json({ accepted: true, counted: r.counted, count: r.count, alert: r.alert ? { id: r.alert.id, status: r.alert.status, message: r.alert.message } : undefined }, 202);
  });

  // reads are admin-only (a token not scoped to one source); the console proxies them server-side
  app.use("/alerts/*", adminOnly);
  app.use("/alerts", adminOnly);
  app.use("/events", async (c, next) => (c.req.method === "GET" ? adminOnly(c, next) : next()));

  app.get("/alerts", (c) => c.json(w.o.store.alerts({ realm: c.req.query("realm"), agent: c.req.query("agent"), limit: Number(c.req.query("limit") ?? 100) })));
  app.get("/alerts/:id", (c) => {
    const a = w.o.store.getAlert(c.req.param("id"));
    return a ? c.json(a) : c.json({ error: "Unknown alert." }, 404);
  });
  app.get("/events", (c) => c.json(w.o.store.events({ agent: c.req.query("agent"), limit: Number(c.req.query("limit") ?? 100) })));
  return app;
}
