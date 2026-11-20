/** HTTP surface of the facilitator (x402 v2 §7): /supported, /verify, /settle, plus /health and /settlements/:id. */
import { Hono } from "hono";
import { cors } from "hono/cors";
import type { PublicClient } from "viem";
import { describeZodError, settleRequestSchema, verifyRequestSchema, type Facilitator } from "@quartermaster/x402-aevum";

export interface AppDeps {
  facilitator: Facilitator;
  client: PublicClient;
  log?: (e: { level: string; msg: string; [k: string]: unknown }) => void;
  /** Browser origins allowed to call /verify (read-only simulation), e.g. the console. Default: any ("*"). */
  corsOrigins?: string[];
}

export function createApp({ facilitator, client, log, corsOrigins }: AppDeps) {
  const app = new Hono();
  // Read endpoints are safe to call from a browser (status polling). /verify is a read-only simulation the judge
  // sandbox uses to show refusals; /settle stays server-to-server (merchants), so it gets no CORS.
  app.use("/supported", cors());
  app.use("/settlements/*", cors());
  app.use("/health", cors());
  const origins = corsOrigins && corsOrigins.length ? corsOrigins : ["*"];
  app.use("/verify", cors({ origin: origins.includes("*") ? "*" : origins, allowMethods: ["POST", "OPTIONS"], allowHeaders: ["Content-Type"] }));

  app.onError((err, c) => {
    log?.({ level: "error", msg: "unhandled", path: c.req.path, err: String(err) });
    return c.json({ error: "The facilitator hit an internal error. Nothing was charged by this request." }, 500);
  });

  app.get("/supported", (c) => c.json(facilitator.supported()));

  app.get("/health", async (c) => {
    let gas: string | null = null;
    let head: string | null = null;
    try {
      [gas, head] = (await Promise.all([client.getBalance({ address: facilitator.relayerAddress }), client.getBlockNumber()])).map(String) as [string, string];
    } catch {
      /* RPC down: report it below */
    }
    const pending = facilitator.ledger.listByState(["submitted", "sequenced"], 1000).length;
    return c.json(
      {
        ok: gas !== null,
        network: facilitator.network,
        relayer: facilitator.relayerAddress,
        relayerGasWei: gas,
        head,
        methods: facilitator.methods,
        queueDepth: facilitator.queue.pending,
        pendingSettlements: pending,
      },
      gas !== null ? 200 : 503,
    );
  });

  const body = async (c: { req: { json: () => Promise<unknown> } }) => {
    try {
      return { ok: true as const, value: await c.req.json() };
    } catch {
      return { ok: false as const };
    }
  };

  app.post("/verify", async (c) => {
    const b = await body(c);
    if (!b.ok) return c.json({ isValid: false, invalidReason: "invalid_payload", invalidMessage: "The request body isn't JSON." }, 400);
    const parsed = verifyRequestSchema.safeParse(b.value);
    if (!parsed.success) {
      const v = (b.value as { x402Version?: unknown } | null)?.x402Version;
      const reason = v !== undefined && v !== 2 ? "invalid_x402_version" : "invalid_payload";
      return c.json({ isValid: false, invalidReason: reason, invalidMessage: `The verify request is malformed: ${describeZodError(parsed.error)}` }, 400);
    }
    return c.json(await facilitator.verify(parsed.data.paymentPayload, parsed.data.paymentRequirements));
  });

  app.post("/settle", async (c) => {
    const b = await body(c);
    const bad = (msg: string) => c.json({ success: false, errorReason: "invalid_payload", errorMessage: msg, transaction: "", network: facilitator.network }, 400);
    if (!b.ok) return bad("The request body isn't JSON.");
    const parsed = settleRequestSchema.safeParse(b.value);
    if (!parsed.success) return bad(`The settle request is malformed: ${describeZodError(parsed.error)}`);
    return c.json(await facilitator.settle(parsed.data.paymentPayload, parsed.data.paymentRequirements));
  });

  app.get("/settlements/:id", async (c) => {
    const view = await facilitator.getSettlement(decodeURIComponent(c.req.param("id")));
    if (!view) return c.json({ error: "No settlement with that id. Ids look like eip3009:<payer>:<nonce> or erc7710:<leafHash>." }, 404);
    return c.json(view);
  });

  return app;
}
