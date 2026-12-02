import { describe, expect, it } from "vitest";
import type { QmContext } from "@quartermaster/sdk";
import { Guardian } from "../src";

const REALM = "0x00000000000000000000000000000000000c0ffe" as const;
const HASH = `0x${"12".repeat(32)}` as const;
const SENT = `0x${"ef".repeat(32)}` as const;

function guardian(o: { send: () => Promise<`0x${string}`>; wait: () => Promise<never> }) {
  const client = {
    readContract: async ({ functionName }: { functionName: string }) => functionName === "isGuardian",
    getTransactionCount: async () => 1,
    getGasPrice: async () => 1_000_000_000n,
    estimateGas: async () => 50_000n,
    sendRawTransaction: o.send,
    waitForTransactionReceipt: o.wait,
  };
  const ctx = { chainId: 440050, breakerRegistry: "0x00000000000000000000000000000000000b4e4e", client } as unknown as QmContext;
  return new Guardian({ ctx, key: { address: "0x00000000000000000000000000000000000000aa", signTransaction: async () => "0xf86b" }, receiptTimeoutMs: 10 });
}

describe("guardian wording", () => {
  it("a tx that was sent but not confirmed in time is reported as such, with its hash (not 'didn't go through')", async () => {
    const g = guardian({ send: async () => SENT, wait: async () => { throw new Error("Timed out while waiting for transaction"); } });
    const r = await g.stop({ type: "delegation", realm: REALM, delegationHash: HASH } as never, "test");
    expect(r).toMatchObject({ status: "failed", txHash: SENT });
    expect(r.status === "failed" && r.error).toMatch(/was sent but its confirmation didn't arrive in time.*check it on the explorer/);
  });

  it("a tx the node refused still says it didn't go through", async () => {
    const g = guardian({ send: async () => { throw new Error("nonce too low"); }, wait: async () => { throw new Error("unreachable"); } });
    const r = await g.stop({ type: "delegation", realm: REALM, delegationHash: HASH } as never, "test");
    expect(r.status === "failed" && r.error).toMatch(/didn't go through: nonce too low/);
  });
});
