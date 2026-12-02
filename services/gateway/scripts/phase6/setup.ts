/**
 * Phase 6, item 6: the console's setup wizard on Aevum with a fresh throwaway wallet (qm-throwaway-p6). The live
 * gateway builds the plan (`POST /api/setup/kernel`: deploy the owner's Kernel v3.1, install the DelegationManager as
 * executor, appoint the owner as guardian of the new realm); the owner signs the userOpHash; the gateway relays it
 * (`POST /api/setup/kernel/submit`). The plan's hash is recomputed on chain before signing. The resulting Kernel is
 * the throwaway realm for item 4.
 *
 * Usage: tsx scripts/phase6/setup.ts
 */
import { getAddress, type Hex } from "viem";
import { ENTRY_POINT, entryPointAbi, pack, type UserOpJson } from "../../src/setup";
import { castKey, context, done, recordTx } from "./lib";

const BACKEND = "https://backend-production-0fb17e65.up.railway.app";
const LIVE_TREASURY = getAddress("0xC19314F353a846E5E3332c69B596CC7731295A68");

async function post<T>(path: string, body: unknown): Promise<{ status: number; json: T }> {
  const r = await fetch(`${BACKEND}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: r.status, json: (await r.json()) as T };
}

async function main() {
  const ctx = await context();
  if (ctx.chainId !== 44005) throw new Error("The setup wizard runs against the live gateway, so only on Aevum (44005).");
  const item = "setup-wizard";
  const prev = done(ctx.chainId, item);
  if (prev) return console.log(`${item} already done: ${prev.tx}`);
  const owner = castKey("qm-throwaway-p6", ctx.chainId);

  const plan = await post<{ kernel: string; deployed: boolean; userOpHash: Hex; userOp: UserOpJson; error?: string }>("/api/setup/kernel", { owner: owner.address });
  if (plan.status !== 200) throw new Error(`The gateway refused the plan (${plan.status}): ${JSON.stringify(plan.json)}`);
  const kernel = getAddress(plan.json.kernel);
  if (kernel === LIVE_TREASURY) throw new Error("The plan targets the live treasury; refusing.");
  const op = plan.json.userOp;
  if (getAddress(op.sender) !== kernel) throw new Error("The plan's UserOp isn't from the planned Kernel.");
  const onchainHash = await ctx.client.readContract({ address: ENTRY_POINT, abi: entryPointAbi, functionName: "getUserOpHash", args: [pack(op)] });
  if (onchainHash.toLowerCase() !== plan.json.userOpHash.toLowerCase()) throw new Error("The plan's userOpHash doesn't match the EntryPoint's.");
  console.log(`plan: Kernel ${kernel} (deployed=${plan.json.deployed}), userOpHash ${onchainHash}`);

  const signature = await owner.sign({ hash: onchainHash });
  const sub = await post<{ tx: Hex; status: string; gasUsed: string | null; explorerUrl: string | null; error?: string }>("/api/setup/kernel/submit", { userOp: op, signature });
  console.log(`submit → ${sub.status}: ${JSON.stringify(sub.json)}`);
  if (sub.status !== 200 || !sub.json.tx) throw new Error(`The gateway didn't relay the setup: ${JSON.stringify(sub.json)}`);
  const code = await ctx.client.getCode({ address: kernel });
  await recordTx(ctx, item, sub.json.tx, "Setup wizard on Aevum: a fresh wallet's Kernel v3.1 treasury created in one UserOp (deploy + DelegationManager executor + owner as realm guardian), relayed by the live gateway", {
    owner: owner.address,
    kernel,
    userOpHash: onchainHash,
    gatewayStatus: sub.json.status,
    deployed: Boolean(code && code !== "0x"),
  });
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
