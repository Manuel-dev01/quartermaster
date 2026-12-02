/**
 * Phase 6, item 2: EngagementEscrow on the live deployment.
 *   refund  fund an engagement with a short deadline, let it pass with no validator answer, then `refund(id)` (anyone
 *           may call; the fee can only go back to the buyer)
 *   accept  fund an engagement, then the buyer (the Kernel treasury) releases it with `accept(id)` in a UserOp
 * The buyer is the treasury: funding is tUSD8 `receiveWithAuthorization` with an ERC-1271 signature from the CFO
 * (Kernel owner), nonce = engagementId(terms). The payee is the provider's ERC-8004 agentWallet, read from the registry
 * and checked against the verified payee set (never typed in). qm-ops submits `fund`/`refund` and relays the UserOp.
 * Terms are stored with the fund row, so an interrupted run resumes without funding twice.
 *
 * Usage: tsx scripts/phase6/escrow.ts refund|accept
 */
import { getAddress, type Hex } from "viem";
import {
  engagementEscrowAbi,
  engagementId,
  engagementState,
  escrowCalls,
  newEngagementTerms,
  signEscrowFunding,
  type EngagementTerms,
} from "@quartermaster/sdk";
import { castKey, context, done, kernelUserOp, loadRows, recordTx, relayUserOp, send, sleep, tusd } from "./lib";

const TREASURY = getAddress("0xC19314F353a846E5E3332c69B596CC7731295A68");
const PROVIDER_AGENT = 3n; // Translator: the escrow's intended provider
const FEE = 1_000n; // 0.001 tUSD8

const termsToJson = (t: EngagementTerms) => ({ ...t, providerAgentId: t.providerAgentId.toString(), amount: t.amount.toString(), deadline: t.deadline.toString() });
const termsFromJson = (j: Record<string, string | number>): EngagementTerms => ({
  buyer: getAddress(String(j.buyer)),
  payee: getAddress(String(j.payee)),
  providerAgentId: BigInt(j.providerAgentId!),
  amount: BigInt(j.amount!),
  deadline: BigInt(j.deadline!),
  validator: getAddress(String(j.validator)),
  requestHash: j.requestHash as Hex,
  minResponse: Number(j.minResponse),
  salt: j.salt as Hex,
});

async function main() {
  const mode = process.argv[2];
  if (mode !== "refund" && mode !== "accept") throw new Error("Usage: escrow.ts refund|accept");
  const ctx = await context();
  const finalItem = mode === "refund" ? "escrow-refund" : "escrow-accept";
  const fundItem = `${finalItem}-fund`;
  const prev = done(ctx.chainId, finalItem);
  if (prev) return console.log(`${finalItem} already done: ${prev.tx}`);

  const ops = castKey("qm-ops", ctx.chainId);
  const cfo = castKey("qm-cfo", ctx.chainId);
  const guardian = castKey("qm-guardian", ctx.chainId);
  const escrow = ctx.engagementEscrow!;

  let terms: EngagementTerms;
  const funded = loadRows(ctx.chainId).find((r) => r.item === fundItem && r.status === "success");
  if (funded) {
    terms = termsFromJson(funded.extra!.terms as Record<string, string>);
    console.log(`resuming: ${fundItem} was ${funded.tx}`);
  } else {
    const now = BigInt((await ctx.client.getBlock()).timestamp);
    terms = await newEngagementTerms(ctx, {
      buyer: TREASURY,
      providerAgentId: PROVIDER_AGENT,
      amount: FEE,
      // refund: 90 s, then refundable; accept: an hour (released long before)
      deadline: now + (mode === "refund" ? 90n : 3_600n),
      // the validator never answers in either path: refund relies on the deadline, accept on the buyer
      validator: guardian.address,
      jobSpec: `phase6 ${mode} evidence: translate "hello" to French`,
      minResponse: 80,
    });
    const id = engagementId(ctx, terms);
    console.log(`terms: payee ${terms.payee} (agent ${terms.providerAgentId}), ${tusd(terms.amount)}, deadline ${terms.deadline}, id ${id}`);
    const auth = await signEscrowFunding(ctx, terms, { owner: cfo as never, kind: "kernel", validForSeconds: 600 });
    const sent = await send(ctx, ops, escrowCalls.fund(ctx, terms, auth));
    if (!sent.ok) throw new Error(`fund reverted: ${sent.hash}`);
    await recordTx(ctx, fundItem, sent.hash, `EngagementEscrow.fund: the treasury's ERC-1271 receiveWithAuthorization pulls ${tusd(terms.amount)} into escrow (nonce = engagementId)`, {
      engagementId: id,
      terms: termsToJson(terms),
    });
  }
  const id = engagementId(ctx, terms);

  let st = await engagementState(ctx, terms);
  console.log(`state: ${st.status} – ${st.summary}`);
  if (st.status !== "funded") throw new Error(`Engagement ${id} is ${st.status}; nothing to do.`);

  if (mode === "refund") {
    for (;;) {
      const ts = BigInt((await ctx.client.getBlock()).timestamp);
      if (ts > terms.deadline) break;
      console.log(`  waiting for the deadline: ${terms.deadline - ts + 1n}s`);
      await sleep(Number(terms.deadline - ts + 3n) * 1_000);
    }
    st = await engagementState(ctx, terms);
    if (!st.refundable) throw new Error(`Not refundable yet: ${st.summary}`);
    const sent = await send(ctx, ops, escrowCalls.refund(ctx, id));
    if (!sent.ok) throw new Error(`refund reverted: ${sent.hash}`);
    await recordTx(ctx, finalItem, sent.hash, "EngagementEscrow.refund after the deadline passed with no validator answer: the fee went back to the treasury (I7 funded = released + refunded + held)", {
      engagementId: id,
    });
  } else {
    const call = { target: escrow, value: 0n, callData: escrowCalls.accept(ctx, id).data };
    const op = await kernelUserOp(ctx, TREASURY, [call], { call: 200_000n });
    const { sent, userOpHash } = await relayUserOp(ctx, op, cfo, ops, [call]);
    await recordTx(ctx, finalItem, sent.hash, "EngagementEscrow.accept by the buyer: a CFO-signed treasury UserOp (handleOps relayed by ops) released the fee to the provider", {
      engagementId: id,
      userOpHash,
    });
  }
  const [f, r, rf, h] = await Promise.all(
    (["totalFunded", "totalReleased", "totalRefunded", "totalHeld"] as const).map((fn) => ctx.client.readContract({ address: escrow, abi: engagementEscrowAbi, functionName: fn })),
  );
  console.log(`escrow totals: funded ${f} = released ${r} + refunded ${rf} + held ${h} → ${f === r! + rf! + h! ? "I7 holds" : "MISMATCH"}`);
  console.log(`final: ${(await engagementState(ctx, terms)).summary}`);
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
