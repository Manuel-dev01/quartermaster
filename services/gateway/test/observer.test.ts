/** Facilitator failures → watchtower: a real facilitator ledger file, read read-only, forwarded once each. */
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { Ledger } from "@quartermaster/x402-aevum";
import { FacilitatorObserver } from "../src/observer";
import { Registry } from "../src/registry";
import { TREASURY, WT_TOKEN, closeAll, startUpstreams, tmp } from "./helpers";

afterAll(() => closeAll());

describe("facilitator observer", () => {
  it("starts from now, then forwards each new failure to the watchtower once", async () => {
    const dir = tmp("qm-gw-obs-");
    const state = { receiptsUp: true, alerts: [], events: [] as { posted?: Record<string, unknown> }[], payments: [], receipts: [] };
    const up = await startUpstreams(state);
    const ledger = new Ledger(join(dir, "facilitator.sqlite"));
    const row = (id: string) => ({ id, method: "erc7710" as const, payer: TREASURY, payTo: TREASURY, asset: TREASURY, amount: "1", network: "eip155:440050", payload: JSON.stringify({ x402Version: 2, payload: { permissionContext: "0x00" } }), requirements: "{}", validBefore: null, startBlock: null });
    ledger.begin(row("erc7710:old"));
    ledger.transition("erc7710:old", "failed", { errorReason: "invalid_exact_evm_payload_simulation_failed", errorMessage: "old failure" });
    const registry = new Registry(":memory:");
    const obs = new FacilitatorObserver({ facilitatorDb: join(dir, "facilitator.sqlite"), watchtowerUrl: up.watchtower, watchtowerToken: WT_TOKEN, registry });
    expect(await obs.tick()).toBe(0); // history isn't replayed
    await new Promise((r) => setTimeout(r, 5));
    ledger.begin(row("erc7710:new"));
    ledger.transition("erc7710:new", "failed", { errorReason: "invalid_exact_evm_payload_simulation_failed", errorMessage: "VerifiedPayeeEnforcer:payee-not-verified" });
    expect(await obs.tick()).toBe(1);
    expect(await obs.tick()).toBe(0);
    const posted = state.events.map((e) => e.posted).filter(Boolean);
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ source: "facilitator", errorReason: "invalid_exact_evm_payload_simulation_failed", errorMessage: "VerifiedPayeeEnforcer:payee-not-verified", paymentPayload: { payload: { permissionContext: "0x00" } } });
    obs.close();
    ledger.close();
    registry.close();
  });
});
