/**
 * Phase 6, item 4: a realm freeze (`BreakerRegistry.tripRealm`) by the guardian key, on a THROWAWAY realm only: the
 * Kernel the setup wizard created for qm-throwaway-p6 (item 6). Never the live demo treasury.
 *   1. the throwaway Kernel appoints qm-guardian (UserOp signed by its owner, relayed by qm-ops)
 *   2. qm-guardian calls tripRealm(throwaway, reason): every budget of that realm is frozen
 *   3. the realm itself resumes with resetRealm() (UserOp): only the realm can undo a freeze
 *
 * Usage: tsx scripts/phase6/realm.ts [kernel]   (default: the Kernel recorded by setup.ts)
 */
import { encodeFunctionData, getAddress, parseAbi, type Address } from "viem";
import { breakerRegistryAbi } from "@quartermaster/sdk";
import { castKey, context, done, kernelUserOp, loadRows, recordTx, relayUserOp, send } from "./lib";

const LIVE_TREASURY = getAddress("0xC19314F353a846E5E3332c69B596CC7731295A68");
const resetAbi = parseAbi(["function resetRealm()"]);

async function main() {
  const ctx = await context();
  const setupRow = loadRows(44005).find((r) => r.item === "setup-wizard" && r.status === "success");
  const realm = getAddress((process.argv[2] ?? (setupRow?.extra?.kernel as string | undefined) ?? "") as Address);
  if (realm === LIVE_TREASURY) throw new Error("Refusing: that's the live demo treasury's realm.");
  const code = await ctx.client.getCode({ address: realm });
  if (!code || code === "0x") throw new Error(`${realm} isn't deployed; run setup.ts first.`);
  const owner = castKey("qm-throwaway-p6", ctx.chainId);
  const guardian = castKey("qm-guardian", ctx.chainId);
  const ops = castKey("qm-ops", ctx.chainId);
  const breaker = ctx.breakerRegistry;
  const read = <T>(functionName: "isGuardian" | "isRealmTripped", args: readonly unknown[]) =>
    ctx.client.readContract({ address: breaker, abi: breakerRegistryAbi, functionName, args } as never) as Promise<T>;
  console.log(`realm ${realm}: guardian(qm-guardian)=${await read<boolean>("isGuardian", [realm, guardian.address])}, tripped=${await read<boolean>("isRealmTripped", [realm])}`);

  if (!done(ctx.chainId, "realm-set-guardian")) {
    if (!(await read<boolean>("isGuardian", [realm, guardian.address]))) {
      const call = { target: breaker, value: 0n, callData: encodeFunctionData({ abi: breakerRegistryAbi, functionName: "setGuardian", args: [guardian.address, true] }) };
      const op = await kernelUserOp(ctx, realm, [call], { call: 150_000n });
      const { sent, userOpHash } = await relayUserOp(ctx, op, owner, ops, [call]);
      await recordTx(ctx, "realm-set-guardian", sent.hash, "Throwaway realm appoints the guardian key (BreakerRegistry.setGuardian from the realm, UserOp)", { realm, guardian: guardian.address, userOpHash });
    }
  }

  if (!done(ctx.chainId, "realm-trip")) {
    const call = { to: breaker, data: encodeFunctionData({ abi: breakerRegistryAbi, functionName: "tripRealm", args: [realm, "phase6 evidence: realm freeze on a throwaway treasury"] }) };
    const sent = await send(ctx, guardian, call);
    if (!sent.ok) throw new Error(`tripRealm reverted: ${sent.hash}`);
    const check = await ctx.client.readContract({
      address: breaker,
      abi: breakerRegistryAbi,
      functionName: "check",
      args: [realm, `0x${"00".repeat(32)}`, realm, guardian.address],
    });
    console.log(`  check(realm, …) = ${check} (1 = realm tripped)`);
    await recordTx(ctx, "realm-trip", sent.hash, "BreakerRegistry.tripRealm by the guardian key: one tx freezes every budget of the (throwaway) realm; check() returns 1", {
      realm,
      guardian: guardian.address,
      checkAfter: Number(check),
    });
  }

  if (!done(ctx.chainId, "realm-reset") && (await read<boolean>("isRealmTripped", [realm]))) {
    const call = { target: breaker, value: 0n, callData: encodeFunctionData({ abi: resetAbi, functionName: "resetRealm" }) };
    const op = await kernelUserOp(ctx, realm, [call], { call: 100_000n });
    const { sent, userOpHash } = await relayUserOp(ctx, op, owner, ops, [call]);
    await recordTx(ctx, "realm-reset", sent.hash, "Only the realm can resume: resetRealm() from the throwaway Kernel (UserOp) clears the freeze", { realm, userOpHash });
  }
  console.log(`final: tripped=${await read<boolean>("isRealmTripped", [realm])}`);
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
