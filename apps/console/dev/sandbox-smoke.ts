/**
 * Drive the judge-sandbox state machine from Node against a gateway (default: dev/fork-gateway.ts on :4521), with
 * the live rail: real x402 payment on the fork plus the three break-it attempts. Prints each attempt and the timing.
 *   pnpm --filter @quartermaster/console exec tsx dev/sandbox-smoke.ts
 */
import { createGatewayClient } from "../src/lib/api";
import { SandboxController } from "../src/lib/sandbox";
import { createTransport } from "../src/lib/transport";

const gw = createGatewayClient({ baseUrl: process.env.GATEWAY ?? "http://127.0.0.1:4521" });
const mem = new Map<string, string>();
const c = new SandboxController({
  gateway: gw,
  transport: createTransport("direct"),
  storage: { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => void mem.set(k, v), removeItem: (k) => void mem.delete(k) },
  pollMs: 1_000,
  finalityTimeoutMs: 5_000,
  pageStart: Date.now(),
});
await c.start();
const s0 = c.getState();
if (s0.phase !== "ready") throw new Error(`not ready: ${s0.phase} ${s0.error}`);
console.log("limits:", s0.limits);
const run = await c.pay(process.env.VENDOR ?? "webresearch");
console.log("payment:", run?.status, run?.stage, run?.tx, run?.reason ?? "", run?.ladder.map((l) => `${l.stage}+${l.at - run.startedAt}ms`).join(" "));
for (const k of ["unverified-payee", "over-cap", "replay"] as const) {
  const a = await c.attack(k);
  console.log(`${k}:`, a.status, "|", a.layer, "|", a.reason);
}
const t = c.getState().timing;
console.log("timing:", { keyMs: t.keyAt! - t.startedAt!, sessionMs: t.sessionAt! - t.startedAt!, vendorsMs: t.vendorsAt! - t.startedAt!, clickToSettledMs: t.clickToSettledMs });
console.log("remaining:", c.getState().remaining);
await new Promise((r) => setTimeout(r, 2_500));
console.log("finality note:", c.getState().payment?.finalityNote);
c.dispose();
