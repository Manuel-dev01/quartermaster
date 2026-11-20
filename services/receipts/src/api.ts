/**
 * Receipts API (Hono).
 *   GET  /health                      signer address, loop health, CDK batch numbers, typical finality timings
 *   GET  /receipts                    ?status&payer&payee&txHash&afterSeq&limit
 *   GET  /receipts/:id                one receipt with its EIP-712 message and signature
 *   GET  /receipts/:id/verify         recovers the signer and compares it with this service's key
 *   GET  /export.csv | /export.json   ledger export (?status&payer&payee)
 *   POST /webhooks                    admin; {url, events?, description?} → {id, secret} (the secret is shown once)
 *   GET  /webhooks, DELETE /webhooks/:id, GET /webhooks/dead-letters   admin
 *   POST /status                      admin (the facilitator); {status: signed|submitted|failed, txHash?|nonce?, resource?, requestHash?, error?}
 * Admin routes need `Authorization: Bearer $QM_RECEIPTS_ADMIN_TOKEN`; with no token set they are off (except on local chains).
 */
import { timingSafeEqual } from "node:crypto";
import { Hono, type Context } from "hono";
import { z } from "zod";
import { toCsv } from "./csv.ts";
import { newWebhookSecret } from "./hmac.ts";
import { type ReceiptService, receiptView } from "./service.ts";
import { STATUS_TEXT, TYPICAL_SECONDS_AFTER_BLOCK } from "./stages.ts";

export interface ApiOptions {
  adminToken?: string;
  /** Local chains: admin routes open without a token, and http:// webhook URLs are allowed anywhere. */
  devMode: boolean;
}

const addr = z.string().regex(/^0x[0-9a-fA-F]{40}$/, "must be an address");
const hash = z.string().regex(/^0x[0-9a-fA-F]{64}$/, "must be a 32-byte hex hash");
const EVENTS = ["receipt.created", "receipt.stage_changed", "receipt.orphaned", "payment.status"] as const;

const ListQuery = z.object({
  status: z.enum(["sequenced", "virtual", "verified", "orphaned"]).optional(),
  payer: addr.optional(),
  payee: addr.optional(),
  txHash: hash.optional(),
  afterSeq: z.coerce.number().int().nonnegative().optional(),
  limit: z.coerce.number().int().min(1).max(5000).optional(),
});

const WebhookBody = z.object({
  url: z.string().url().max(2048),
  events: z.array(z.enum([...EVENTS, "*"])).min(1).default(["*"]),
  description: z.string().max(200).optional(),
});

const StatusBody = z
  .object({
    status: z.enum(["signed", "submitted", "failed"]),
    txHash: hash.optional(),
    nonce: hash.optional(),
    resource: z.string().max(2048).optional(),
    requestHash: hash.optional(),
    error: z.string().max(500).optional(),
  })
  .refine((b) => b.txHash || b.nonce, { message: "give a txHash or an EIP-3009 nonce" });

const plainIssue = (e: z.ZodError) => e.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ");

export function createApp(svc: ReceiptService, opts: ApiOptions): Hono {
  const app = new Hono();
  const chainId = svc.opts.chainId;

  app.use("*", async (c, next) => {
    await next();
    c.header("access-control-allow-origin", "*");
    c.header("cache-control", "no-store");
  });
  app.onError((_e, c) => c.json({ error: "The receipts service hit an internal error." }, 500));
  app.notFound((c) => c.json({ error: "Not found." }, 404));

  const admin = (c: Context): Response | null => {
    if (!opts.adminToken) return opts.devMode ? null : c.json({ error: "Admin routes are off: set QM_RECEIPTS_ADMIN_TOKEN." }, 503);
    const got = Buffer.from((c.req.header("authorization") ?? "").replace(/^Bearer\s+/i, ""));
    const want = Buffer.from(opts.adminToken);
    if (got.length !== want.length || !timingSafeEqual(got, want)) return c.json({ error: "Missing or wrong admin token." }, 401);
    return null;
  };

  const list = (c: Context) => {
    const q = ListQuery.safeParse(c.req.query());
    if (!q.success) return { error: plainIssue(q.error) };
    return { rows: svc.store.listReceipts(q.data).map((r) => receiptView(r, chainId)) };
  };

  app.get("/health", (c) => {
    const h = svc.health;
    const stale = (t: number | null, ms: number) => t === null || Date.now() - t > ms;
    const ok = !stale(h.ingest.lastOkAt, 60_000) && !stale(h.finality.lastOkAt, 120_000);
    const counts = svc.store.db.prepare("SELECT status, COUNT(*) AS n FROM receipts GROUP BY status").all() as { status: string; n: number }[];
    return c.json(
      { ok, chainId, signer: svc.signer, ...h, receipts: Object.fromEntries(counts.map((r) => [r.status, r.n])), typicalSecondsAfterBlock: TYPICAL_SECONDS_AFTER_BLOCK, stages: STATUS_TEXT },
      ok ? 200 : 503,
    );
  });

  app.get("/receipts", (c) => {
    const r = list(c);
    if ("error" in r) return c.json({ error: r.error }, 400);
    return c.json({ items: r.rows, nextAfterSeq: r.rows.at(-1)?.seq ?? Number(c.req.query("afterSeq") ?? 0) });
  });

  app.get("/receipts/:id/verify", async (c) => {
    const v = await svc.verify(c.req.param("id"));
    return v ? c.json({ id: c.req.param("id"), ...v }) : c.json({ error: "No receipt with that id." }, 404);
  });

  app.get("/receipts/:id", (c) => {
    const r = svc.store.getReceipt(c.req.param("id"));
    return r ? c.json(receiptView(r, chainId)) : c.json({ error: "No receipt with that id." }, 404);
  });

  app.get("/export.json", (c) => {
    const r = list(c);
    if ("error" in r) return c.json({ error: r.error }, 400);
    c.header("content-disposition", 'attachment; filename="quartermaster-receipts.json"');
    return c.json({ chainId, signer: svc.signer, exportedAt: new Date().toISOString(), receipts: r.rows });
  });

  app.get("/export.csv", (c) => {
    const r = list(c);
    if ("error" in r) return c.json({ error: r.error }, 400);
    const header = ["receipt_id", "status", "block_time_utc", "tx_hash", "log_index", "block", "batch", "payer", "agent", "payee", "asset", "amount", "amount_formatted", "purpose", "request_hash", "authority_chain", "to_virtual_s", "to_verified_s", "explorer_url", "signature"];
    const rows = r.rows.map((x) => [
      x.id, x.status, new Date(x.blockTimestamp * 1000).toISOString(), x.txHash, x.logIndex, x.blockNumber, x.batchNumber, x.payer, x.agent, x.payee, x.asset,
      x.amount, x.amountFormatted, x.purpose, x.requestHash, x.authorityChain.join(" "), x.timings.toVirtualS, x.timings.toVerifiedS, x.explorerUrl, x.signature,
    ]);
    return c.body(toCsv(header, rows), 200, { "content-type": "text/csv; charset=utf-8", "content-disposition": 'attachment; filename="quartermaster-receipts.csv"' });
  });

  app.post("/webhooks", async (c) => {
    const denied = admin(c);
    if (denied) return denied;
    const body = WebhookBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: plainIssue(body.error) }, 400);
    const u = new URL(body.data.url);
    const local = u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]";
    if (u.protocol !== "https:" && !(u.protocol === "http:" && (local || opts.devMode))) {
      return c.json({ error: "Webhook URLs must use https:// (http:// is only allowed for localhost)." }, 400);
    }
    const w = svc.store.addWebhook({ url: body.data.url, secret: newWebhookSecret(), events: body.data.events, description: body.data.description ?? null });
    return c.json({ id: w.id, url: w.url, events: w.events, secret: w.secret, signing: "x-qday-signature: t=<unix>,v1=hex(HMAC-SHA256(secret, `${t}.${rawBody}`))", note: "Store the secret now; it isn't shown again." }, 201);
  });

  app.get("/webhooks/dead-letters", (c) => admin(c) ?? c.json({ items: svc.store.deadLetters() }));

  app.get("/webhooks", (c) => admin(c) ?? c.json({ items: svc.store.listWebhooks().map(({ secret: _s, ...w }) => w) }));

  app.delete("/webhooks/:id", (c) => admin(c) ?? (svc.store.deleteWebhook(c.req.param("id")) ? c.json({ deleted: true }) : c.json({ error: "No active webhook with that id." }, 404)));

  app.post("/status", async (c) => {
    const denied = admin(c);
    if (denied) return denied;
    const body = StatusBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: plainIssue(body.error) }, 400);
    const row = await svc.reportStatus(body.data);
    return c.json({ key: row.key, status: row.status, statusText: STATUS_TEXT[body.data.status] }, 202);
  });

  return app;
}
