/**
 * Kill-switch undo on the fork (additive `POST /api/kill/reset`): the guardian trips a link / quarantines an agent /
 * trips the whole realm through `POST /api/kill`, then the gateway undoes each with one treasury UserOp that the CFO key
 * (the Kernel's owner) signs and the ops key relays through `EntryPoint.handleOps` via the signer's /sign-tx.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getAddress, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import * as api from "@quartermaster/api";
import { breakerRegistryAbi } from "@quartermaster/sdk";
import { ENTRY_POINT } from "../../src";
import { call, client, startForkStack, unavailable } from "./env";

const skip = await unavailable();
if (skip) console.warn(`[gateway reset fork] skipped: ${skip}`);

describe.skipIf(Boolean(skip))("kill switch undo on the fork", () => {
  let s: Awaited<ReturnType<typeof startForkStack>>;
  beforeAll(async () => {
    s = await startForkStack();
  }, 240_000);
  afterAll(() => s?.stop());

  const read = (functionName: "isTripped" | "isQuarantined" | "isRealmTripped", args: readonly unknown[]) =>
    client.readContract({ address: s.ctx.breakerRegistry, abi: breakerRegistryAbi, functionName, args: [s.cfg.treasury, ...args] as never });

  const reset = async (body: api.ResetRequest) => {
    const t0 = performance.now();
    const r = await call<api.TxResult>(s.gateway, "POST", "/api/kill/reset", body, true);
    if (r.status !== 200) throw new Error(`reset ${body.action} → ${r.status}: ${JSON.stringify(r.json)}`);
    const tx = api.ResetResult.parse(r.json);
    console.log(`${body.action}: handleOps ${tx.tx} ${tx.status}, ${tx.gasUsed} gas, ${Math.round(performance.now() - t0)} ms`);
    expect(tx.status).toBe("sequenced");
    const rec = await client.getTransactionReceipt({ hash: tx.tx as Hex });
    expect(getAddress(rec.from)).toBe(s.ops.address);
    expect(getAddress(rec.to!)).toBe(getAddress(ENTRY_POINT));
    expect(rec.type).toBe("legacy");
    return tx;
  };
  const kill = async (body: api.KillRequest) => {
    const r = await call<api.TxResult>(s.gateway, "POST", "/api/kill", body, true);
    expect(r.status).toBe(200);
    expect(api.KillResult.parse(r.json).status).toBe("sequenced");
  };

  it("needs the admin token", async () => {
    expect((await call(s.gateway, "POST", "/api/kill/reset", { action: "resetRealm" })).status).toBe(401);
  });

  it("trip a link → unfreeze it", async () => {
    const hash = generatePrivateKey(); // any bytes32: the breaker keys trips by hash
    await kill({ action: "tripDelegation", delegationHash: hash, reason: "fork test: freeze" });
    expect(await read("isTripped", [hash])).toBe(true);
    await reset({ action: "resetDelegation", delegationHash: hash });
    expect(await read("isTripped", [hash])).toBe(false);
  });

  it("quarantine an agent → release it", async () => {
    const agent = privateKeyToAccount(generatePrivateKey()).address;
    await kill({ action: "quarantineAgent", agent, reason: "fork test: quarantine" });
    expect(await read("isQuarantined", [agent])).toBe(true);
    await reset({ action: "releaseAgent", agent });
    expect(await read("isQuarantined", [agent])).toBe(false);
  });

  it("freeze the whole treasury → unfreeze it", async () => {
    await kill({ action: "tripRealm", reason: "fork test: everything" });
    expect(await read("isRealmTripped", [])).toBe(true);
    await reset({ action: "resetRealm" });
    expect(await read("isRealmTripped", [])).toBe(false);
  });
});
