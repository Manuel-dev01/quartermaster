/**
 * The gateway's HTTP API (Hono): the routes in @quartermaster/api, each response parsed with its schema before it is
 * sent (a mismatch is a 500 and a log line, never a malformed body). Errors are `{error}` in plain language.
 *
 * Public: health, org, tree, receipts (+ CSV), approvals (read), alerts, settlements, vendors, policy preview,
 * sandbox session, setup wizard, run event streams. Admin (bearer token): approve/reject, kill, showcase/redteam runs,
 * registry feed, revoke.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { Hono, type Context, type Next } from "hono";
import { cors } from "hono/cors";
import { streamSSE } from "hono/streaming";
import { getConnInfo } from "@hono/node-server/conninfo";
import { z, type ZodType } from "zod";
import * as api from "@quartermaster/api";
import type { ApprovalsService } from "./approvals";
import { assertCanBroadcast } from "./chain";
import type { InfoService } from "./info";
import { kill, type KillDeps } from "./kill";
import type { Labels } from "./labels";
import { previewPolicy, type PolicyDeps } from "./policy";
import type { PurposeBook } from "./purposes";
import type { ReceiptsService } from "./receipts";
import { delegationFromJson, type Registry } from "./registry";
import { resetBreaker, type ResetDeps } from "./reset";
import { revoke, type RevokeDeps } from "./revoke";
import type { RunManager } from "./runs";
import type { SandboxService } from "./sandbox";
import type { SetupService } from "./setup";
import { computeStats, parseTzOffset } from "./stats";
import type { TreeService } from "./tree";
import { HttpError, UpstreamError, WindowLimiter } from "./util";

export interface AppDeps {
  chainId: number;
  live: boolean;
  adminTokens: string[];
  corsOrigins: string[];
  trustProxy: boolean;
  /** Trusted proxies that each append one X-Forwarded-For entry (e.g. 2 = Railway's proxy + our edge). */
  trustedHops?: number;
  info: InfoService;
  tree: TreeService;
  receipts: ReceiptsService;
  approvals?: ApprovalsService;
  killDeps: KillDeps;
  policy: PolicyDeps;
  policyPerIpPerHour: number;
  /**
   * Showcase runs anyone may start without the admin token (judges on the hosted demo): at most `perDay` per UTC day
   * across everyone and `perIpPerDay` per client IP. Off when absent. The admin token bypasses both.
   */
  publicShowcase?: { perDay: number; perIpPerDay: number };
  sandbox: SandboxService;
  setup: SetupService;
  runs: RunManager;
  registry: Registry;
  /** Additive: receipt purposes + lineage (`GET /api/receipts/:id/lineage`). */
  purposes?: PurposeBook;
  labels?: Labels;
  /** Additive: kill-switch undo (`POST /api/kill/reset`); same deps as the kill switch. */
  resetDeps?: ResetDeps;
  /** Additive: permanent revocation (`POST /api/revoke`). */
  revokeDeps?: RevokeDeps;
  now?: () => number;
  log?: (e: { level: string; msg: string; [k: string]: unknown }) => void;
}

/** Stable machine-readable error tags by HTTP status. */
export function codeFor(status: number): string {
  const m: Record<number, string> = { 400: "bad_request", 401: "unauthorized", 403: "forbidden", 404: "not_found", 409: "conflict", 422: "unprocessable", 429: "rate_limited", 500: "internal", 501: "not_implemented", 502: "upstream", 503: "unavailable" };
  return m[status] ?? (status >= 500 ? "internal" : "error");
}

const digest = (s: string) => createHash("sha256").update(s, "utf8").digest();
const plainIssues = (e: z.ZodError) => e.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ");

export function createGatewayApp(d: AppDeps) {
  const app = new Hono();
  const log = d.log ?? (() => {});
  const admins = d.adminTokens.map(digest);
  const policyLimiter = new WindowLimiter(d.policyPerIpPerHour, 3_600_000);

  app.use("/api/*", cors({ origin: d.corsOrigins.includes("*") ? "*" : d.corsOrigins, allowHeaders: ["authorization", "content-type", "last-event-id"], allowMethods: ["GET", "POST", "OPTIONS"], maxAge: 600 }));
  app.use("/api/*", async (c, next) => {
    await next();
    if (!c.res.headers.has("cache-control")) c.header("cache-control", "no-store");
  });

  /** Every non-2xx body is an ApiError: {error (plain language), code (stable tag), ...details}. */
  const fail = (c: Context, status: number, error: string, extra: Record<string, unknown> = {}) =>
    c.json(api.ApiError.parse({ code: codeFor(status), ...extra, error }), status as 400);
  app.onError((err, c) => {
    if (err instanceof HttpError) {
      if (err.status === 429 && typeof err.extra.retryAfter === "number") c.header("retry-after", String(err.extra.retryAfter));
      return fail(c, err.status, err.message, err.extra);
    }
    if (err instanceof UpstreamError) return fail(c, err.status === 503 ? 503 : 502, err.message);
    log({ level: "error", msg: "unhandled", path: c.req.path, err: err instanceof Error ? err.message : String(err) });
    return fail(c, 500, "The gateway hit an internal error.");
  });
  app.notFound((c) => fail(c, 404, "Not found."));

  /** Validate the response with the contract before sending it. */
  const send = <S extends ZodType>(c: Context, schema: S, value: z.input<S>, status = 200) => {
    const p = schema.safeParse(value);
    if (!p.success) {
      log({ level: "error", msg: "response doesn't match the api contract", path: c.req.path, issues: plainIssues(p.error) });
      return fail(c, 500, "The gateway built a response that doesn't match its contract; this is a bug.", { code: "contract_mismatch" });
    }
    return c.json(p.data as object, status as 200);
  };
  const body = async <S extends ZodType>(c: Context, schema: S): Promise<z.output<S>> => {
    const raw = await c.req.json().catch(() => undefined);
    const p = schema.safeParse(raw ?? {});
    if (!p.success) throw new HttpError(400, `The request doesn't fit: ${plainIssues(p.error)}`);
    return p.data;
  };
  const ipOf = (c: Context) => {
    if (d.trustProxy) {
      // Never the first entry: a client can send any X-Forwarded-For it likes. Each trusted proxy appends the address
      // it saw, so the client is `trustedHops` entries from the right (QM-03, docs/security).
      const f = clientIpFromForwarded(c.req.header("x-forwarded-for"), d.trustedHops ?? 1);
      if (f) return f;
    }
    try {
      return getConnInfo(c).remote.address ?? "unknown";
    } catch {
      return "unknown";
    }
  };
  const admin = async (c: Context, next: Next) => {
    if (!admins.length) throw new HttpError(503, "Admin actions are off: this gateway has no admin token (QM_GATEWAY_ADMIN_TOKEN_FILE).");
    const m = /^Bearer (.+)$/.exec(c.req.header("authorization") ?? "");
    const ok = m ? admins.some((a) => timingSafeEqual(a, digest(m[1]!))) : false;
    if (!ok) throw new HttpError(401, "This action needs the gateway's admin token.");
    await next();
  };
  const approvals = () => {
    if (!d.approvals) throw new HttpError(503, "The approvals queue isn't available on this gateway.");
    return d.approvals;
  };

  // ---------------------------------------------------------------- reads
  app.get("/api/health", async (c) => send(c, api.Health, await d.info.health()));
  app.get("/api/org", async (c) => send(c, api.Org, await d.info.org()));
  app.get("/api/tree", async (c) => send(c, api.Tree, await d.tree.get()));
  app.get("/api/receipts", async (c) => {
    const limit = Number(c.req.query("limit") ?? 50);
    const hex = (v: string | undefined) => (v && /^0x[0-9a-fA-F]{64}$/.test(v) ? v : undefined);
    const delegation = c.req.query("delegation");
    if (delegation !== undefined && !hex(delegation)) throw new HttpError(400, "delegation must be a 32-byte hex hash (0x + 64 hex digits).");
    const txParam = c.req.query("tx");
    const tx = txParam === undefined ? undefined : txParam.split(",").map((t) => t.trim()).filter(Boolean);
    if (tx && (tx.length === 0 || tx.length > 50 || tx.some((t) => !hex(t)))) throw new HttpError(400, "tx must be 1 to 50 comma-separated tx hashes (0x + 64 hex digits).");
    return send(c, api.ReceiptsPage, await d.receipts.page(Number.isFinite(limit) ? limit : 50, c.req.query("cursor") ?? undefined, { delegation, tx }));
  });
  app.get("/api/receipts/:id/lineage", async (c) => {
    const id = c.req.param("id");
    const r = await d.receipts.get(id);
    if (!r) throw new HttpError(404, `There's no receipt ${id}.`);
    if (!d.purposes || !d.labels) throw new HttpError(503, "Lineage isn't available on this gateway.");
    return send(c, api.Lineage, d.purposes.lineage(d.killDeps.ctx, d.labels, r.id, r.authorityChain));
  });
  app.get("/api/stats", async (c) => {
    const receipts = await d.receipts.all();
    return send(c, api.Stats, computeStats(receipts, d.approvals?.list() ?? [], { now: (d.now ?? Date.now)(), tzOffset: parseTzOffset(c.req.query("tzOffset")) }));
  });
  app.get("/api/receipts/export.csv", async (c) => c.body(await d.receipts.csv(), 200, { "content-type": "text/csv; charset=utf-8", "content-disposition": 'attachment; filename="quartermaster-receipts.csv"' }));
  app.get("/api/approvals", (c) => send(c, z.array(api.Approval), approvals().list()));
  app.get("/api/alerts", async (c) => send(c, z.array(api.Alert), await d.info.alerts()));
  app.get("/api/settlements/:id", async (c) => send(c, api.Settlement, await d.info.settlement(c.req.param("id") ?? "")));
  app.get("/api/vendors", async (c) => send(c, z.array(api.Vendor), await d.info.vendors()));

  // ---------------------------------------------------------------- approvals
  app.get("/api/approvals/:id/draft", async (c) => send(c, api.ApprovalDraft, await approvals().draft(c.req.param("id"))));
  app.post("/api/approvals/:id/approve", async (c) => {
    const b = await body(c, api.ApproveRequest);
    // own-org approvals carry the owner's signature (checked by ERC-1271); the demo org needs the admin token
    if (!b.signature) await admin(c, async () => {});
    return send(c, api.ApproveResult, await approvals().approve(c.req.param("id"), { signature: b.signature as `0x${string}` | undefined, draftId: b.draftId }));
  });
  app.post("/api/approvals/:id/reject", admin, async (c) => {
    const b = await body(c, z.object({ reason: z.string().max(200).optional() }));
    return send(c, api.Approval, approvals().reject(c.req.param("id") ?? "", b.reason));
  });

  // ---------------------------------------------------------------- kill switches
  app.post("/api/kill", admin, async (c) => send(c, api.KillResult, await kill(d.killDeps, await body(c, api.KillRequest))));
  app.post("/api/kill/reset", admin, async (c) => {
    const b = await body(c, api.ResetRequest);
    if (!d.resetDeps) throw new HttpError(503, "Undoing a kill switch isn't available on this gateway.");
    return send(c, api.ResetResult, await resetBreaker(d.resetDeps, b));
  });

  app.post("/api/revoke", admin, async (c) => {
    const b = await body(c, api.RevokeRequest);
    if (!d.revokeDeps) throw new HttpError(503, "Revoking isn't available on this gateway.");
    return send(c, api.RevokeResult, await revoke(d.revokeDeps, b.delegationHash));
  });

  // ---------------------------------------------------------------- policy assistant (never signs)
  app.post("/api/policy/preview", async (c) => {
    const b = await body(c, api.PolicyPreviewRequest);
    const ip = ipOf(c);
    if (!policyLimiter.take(ip)) throw new HttpError(429, "Too many policy previews from your network; try again later.", { retryAfter: policyLimiter.retryAfter(ip) });
    return send(c, api.PolicyPreview, await previewPolicy(d.policy, b.text, b.parent));
  });

  // ---------------------------------------------------------------- judge sandbox
  app.post("/api/sandbox/session", async (c) => {
    const b = await body(c, api.SandboxSessionRequest);
    return send(c, api.SandboxSession, await d.sandbox.create(b.address, ipOf(c), b.captcha));
  });
  app.get("/api/sandbox/session/:address", async (c) => send(c, api.SandboxSession, await d.sandbox.status(c.req.param("address"))));

  // ---------------------------------------------------------------- setup wizard
  app.post("/api/setup/kernel", async (c) => {
    const b = await body(c, api.SetupKernelRequest);
    return send(c, api.SetupKernelPlan, await d.setup.plan(b.owner, ipOf(c), b.initialGrant));
  });
  app.post("/api/setup/kernel/submit", async (c) => {
    const b = await body(c, api.SetupKernelSubmit);
    return send(c, api.TxResult, await d.setup.submit(b.userOp, b.signature as `0x${string}`, ipOf(c)));
  });

  // first budget for a wizard-made treasury (additive): the owner's wallet signs; the treasury checks it (ERC-1271)
  app.post("/api/setup/grant/draft", async (c) => {
    const b = await body(c, api.SetupGrantDraftRequest);
    return send(c, api.SetupGrantDraft, await d.setup.draftGrant(b.kernel, b.delegate, b.policy, ipOf(c)));
  });
  app.post("/api/setup/grant", async (c) => {
    const b = await body(c, api.SetupGrantRequest);
    return send(c, api.SetupGrantResult, await d.setup.registerGrant(b.delegation, b.label, ipOf(c)));
  });
  app.get("/api/setup/treasury/:kernel", async (c) => send(c, api.SetupTreasury, await d.setup.treasury(c.req.param("kernel"))));

  // ---------------------------------------------------------------- background runs (SSE)
  const started = (c: Context, id: string) => send(c, api.RunStarted, { id, eventsUrl: `/api/runs/${id}/events` }, 202);
  const isAdmin = (c: Context) => {
    const m = /^Bearer (.+)$/.exec(c.req.header("authorization") ?? "");
    return m ? admins.some((a) => timingSafeEqual(a, digest(m[1]!))) : false;
  };
  const publicDay = new WindowLimiter(d.publicShowcase?.perDay ?? 0, 86_400_000);
  const publicIp = new WindowLimiter(d.publicShowcase?.perIpPerDay ?? 0, 86_400_000);
  app.post("/api/showcase/run", async (c) => {
    if (!isAdmin(c)) {
      if (!d.publicShowcase) {
        if (!admins.length) throw new HttpError(503, "Admin actions are off: this gateway has no admin token (QM_GATEWAY_ADMIN_TOKEN_FILE).");
        throw new HttpError(401, "This action needs the gateway's admin token.");
      }
      // A run spends real testnet tUSD8 from the demo treasury: everyone shares a small daily allowance.
      assertCanBroadcast(d.chainId, d.live, "The showcase");
      d.runs.assertCanStart(); // busy or cooling down: answer that without using up a slot
      // per-IP first, so one network's refusals don't eat into everyone's daily allowance
      if (!publicIp.take(ipOf(c))) throw new HttpError(429, "You've started today's live runs from this network already. The recorded run shows the same flow.", { retryAfter: 3_600 });
      if (!publicDay.take("all")) throw new HttpError(429, "Today's public live runs are used up. The recorded run above is the same flow on Aevum; they reset 24 hours after the first one.", { retryAfter: 3_600 });
    }
    assertCanBroadcast(d.chainId, d.live, "The showcase");
    return started(c, d.runs.start("showcase").id);
  });
  app.post("/api/redteam/run", admin, async (c) => {
    const b = await body(c, z.object({ cases: z.array(z.string().max(40)).max(20).optional() }));
    assertCanBroadcast(d.chainId, d.live, "The red-team suite");
    return started(c, d.runs.start("redteam", { cases: b.cases }).id);
  });
  app.get("/api/runs/:id/events", async (c) => {
    const id = c.req.param("id");
    if (!d.runs.get(id)) throw new HttpError(404, `There's no run ${id}.`);
    const after = Number(c.req.header("last-event-id") ?? c.req.query("after") ?? 0) || 0;
    return streamSSE(c, async (stream) => {
      let resolveDone!: () => void;
      const done = new Promise<void>((r) => (resolveDone = r));
      const queue: api.RunEvent[] = [];
      let wake: (() => void) | undefined;
      const unsubscribe = d.runs.subscribe(
        id,
        after,
        (e) => {
          queue.push(api.RunEvent.parse(e));
          wake?.();
        },
        () => resolveDone(),
      );
      let finished = false;
      void done.then(() => {
        finished = true;
        wake?.();
      });
      stream.onAbort(() => {
        finished = true;
        unsubscribe();
        wake?.();
      });
      // keep-alive as an SSE comment: no event reaches listeners
      const ping = setInterval(() => void stream.write(": ping\n\n").catch(() => undefined), 15_000);
      try {
        for (;;) {
          while (queue.length) {
            const e = queue.shift()!;
            // unnamed (default "message") events, so EventSource.onmessage and fetch-based readers both see them
            await stream.writeSSE({ id: String(e.seq), data: JSON.stringify(e) });
          }
          if (finished) break;
          await new Promise<void>((r) => (wake = r));
          wake = undefined;
        }
      } finally {
        clearInterval(ping);
        unsubscribe();
      }
    });
  });

  // ---------------------------------------------------------------- registry feed (runtimes that sign grants off-chain)
  app.post("/api/registry/delegations", admin, async (c) => {
    const b = await body(c, api.RegisterDelegations);
    const hashes = b.delegations.map((j) => {
      let del;
      try {
        del = delegationFromJson(j);
      } catch {
        throw new HttpError(400, "Each delegation needs delegate, delegator, authority, caveats, salt (decimal string) and signature.");
      }
      return d.registry.put(del, { kind: b.kind, label: b.label, source: "registered" });
    });
    d.tree.invalidate();
    return send(c, api.RegisterDelegationsResult, { hashes });
  });

  return app;
}

/**
 * The client address from an X-Forwarded-For chain when `hops` trusted proxies each appended the address they saw:
 * the entry `hops` from the right. Entries further left are whatever the client sent and are never trusted.
 */
export function clientIpFromForwarded(header: string | undefined, hops: number): string | undefined {
  const parts = (header ?? "").split(",").map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return undefined;
  return parts[Math.max(0, parts.length - Math.max(1, hops))];
}
