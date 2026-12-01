/**
 * One Hono app serving all demo vendors:
 *   GET /                     catalog (free)
 *   GET /<vendor>             the vendor's public card: agent id, payout wallet, priced resource (free)
 *   GET /<vendor><path>       the paid resource(s), behind the x402 paywall (exact, tUSD8)
 * The agent cards registered on ERC-8004 point at /<vendor>.
 */
import { Hono } from "hono";
import { cors } from "hono/cors";
import { paywall, type PaywallOptions } from "@quartermaster/x402-aevum";
import { VENDORS, type VendorKey, type VendorResource } from "./catalog";
import type { VendorsConfig } from "./config";

export interface AppOptions {
  /** Injected for tests: how the paywall reaches the facilitator. */
  fetch?: PaywallOptions["fetch"];
  onEvent?: (e: { vendor: VendorKey; stage: string; key?: string; detail?: unknown }) => void;
}

export function createVendorsApp(cfg: VendorsConfig, opts: AppOptions = {}) {
  const app = new Hono();
  // Browsers pay from the page (judge sandbox): allow the payment header in, and let scripts read the x402 headers.
  const origins = cfg.corsOrigins && cfg.corsOrigins.length ? cfg.corsOrigins : ["*"];
  app.use(
    "*",
    cors({
      origin: origins.includes("*") ? "*" : origins,
      allowMethods: ["GET", "POST", "OPTIONS"],
      allowHeaders: ["Content-Type", "PAYMENT-SIGNATURE"],
      exposeHeaders: ["PAYMENT-REQUIRED", "PAYMENT-RESPONSE"],
      maxAge: 600,
    }),
  );
  const keys = Object.keys(VENDORS) as VendorKey[];
  const card = (k: VendorKey) => {
    const spec = VENDORS[k];
    const reg = cfg.vendors[k];
    return {
      name: reg.name,
      agentId: reg.agentId.toString(),
      identityRegistry: `eip155:${cfg.chainId}:${cfg.identityRegistry}`,
      payTo: reg.wallet,
      resource: { url: `${cfg.publicUrl}/${k}${spec.path}`, method: "GET", price: spec.price, asset: "tUSD8", description: spec.description },
      ...(spec.more?.length
        ? { more: spec.more.map((r) => ({ url: `${cfg.publicUrl}/${k}${r.path}`, method: "GET", price: r.price, asset: "tUSD8", description: r.description })) }
        : {}),
      x402: { version: 2, scheme: "exact", methods: cfg.methods },
    };
  };

  app.get("/", (c) => c.json({ vendors: keys.map(card) }));
  app.get("/health", (c) => c.json({ ok: true }));

  for (const k of keys) {
    const reg = cfg.vendors[k];
    app.get(`/${k}`, (c) => c.json(card(k)));
    // the primary resource, then any more from the same vendor (same agent id, same registered payout wallet)
    const spec = VENDORS[k];
    for (const res of [spec, ...(spec.more ?? [])]) mountPaid(k, res, reg);
  }

  function mountPaid(k: VendorKey, spec: VendorResource, reg: VendorsConfig["vendors"][VendorKey]) {
    app.use(
      `/${k}${spec.path}`,
      paywall({
        price: spec.price,
        payTo: reg.wallet,
        description: spec.description,
        mimeType: spec.mimeType,
        serviceName: reg.name,
        facilitatorUrl: cfg.facilitatorUrl,
        methods: cfg.methods,
        // A hint for the buyer's payee caveat; buyers confirm it with getAgentWallet(agentId) on the registry.
        extra: { erc8004AgentId: reg.agentId.toString(), erc8004Registry: cfg.identityRegistry },
        resourceUrl: (c) => `${cfg.publicUrl}${new URL(c.req.url).pathname}`,
        fetch: opts.fetch,
        onEvent: (e) => opts.onEvent?.({ vendor: k, ...e }),
      }),
    );
    app.get(`/${k}${spec.path}`, (c) => c.json(spec.produce(c.req.query())));
  }
  return app;
}
