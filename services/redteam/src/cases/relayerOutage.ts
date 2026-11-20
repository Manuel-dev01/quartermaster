/**
 * 8. Relayer outage (FORK ONLY: drains the facilitator relayer's gas with anvil_setBalance). A payment arrives while
 * the relayer can't pay for gas: the buyer gets a plain-language error and nothing is charged. After the relayer is
 * refunded, retrying the SAME payment settles it exactly once, and a further retry is a rejected replay.
 */
import { payX402 } from "@quartermaster/sdk";
import {
  HEADER_PAYMENT_RESPONSE,
  HEADER_PAYMENT_SIGNATURE,
  decodePaymentResponse,
  decodePaymentSignature,
  decodePermissionContext,
  delegationHash,
  limitedCallsAbi,
} from "@quartermaster/x402-aevum";
import { forkSetBalance, tusdBalance } from "../env";
import { isoNow, type CaseDef } from "../suite";
import { buildTree } from "../tree";
import type { Check, TxRecord } from "../types";
import { redemptions, replayHeader } from "./replay";

/** A fetch that remembers the PAYMENT-SIGNATURE header it sent (so the exact same payment can be retried). */
export function capturingFetch() {
  const seen: { header?: string } = {};
  const f: typeof fetch = async (input, init) => {
    const h = new Headers(init?.headers).get(HEADER_PAYMENT_SIGNATURE);
    if (h) seen.header = h;
    return fetch(input, init);
  };
  return { fetch: f, seen };
}

export function leafOf(header: string) {
  const p = decodePaymentSignature(header);
  const ctx = (p.payload as { permissionContext: `0x${string}` }).permissionContext;
  return delegationHash(decodePermissionContext(ctx)[0]!);
}

export const relayerOutage: CaseDef = {
  id: "08-relayer-outage",
  title: "Relayer outage: the facilitator's relayer has no gas",
  forkOnly: true,
  maxSpend: 10_000n,
  async run(t, rc) {
    const checks: Check[] = [];
    const txs: TxRecord[] = [];
    const statuses: { stage: string; at: string; detail?: string }[] = [];
    const tree = await buildTree(t, { rootCap: 50_000n, midCap: 30_000n });
    const url = `${t.vendorsUrl}/marketdata/report?topic=${encodeURIComponent("relayer outage")}`;
    const gasBefore = await t.client.getBalance({ address: t.relayer });
    const startBlock = await t.client.getBlockNumber({ cacheTime: 0 });
    const treasuryBefore = await tusdBalance(t, t.treasury);
    const cap = capturingFetch();

    await forkSetBalance(t, t.relayer, 0n);
    statuses.push({ stage: `relayer ${t.relayer} drained to 0 (anvil_setBalance)`, at: isoNow() });
    let header: string | undefined;
    try {
      const r = await payX402(t.ctx, url, { chain: tree.researchChain, signer: t.agents.research, realm: t.treasury, fetch: cap.fetch, onStatus: (s) => statuses.push({ stage: `attempt 1: ${s.stage}`, at: isoNow() }) });
      header = cap.seen.header;
      const sid = r.ok ? r.settlementId : r.settlement?.settlementId;
      checks.push({
        name: "Payment while the relayer has no gas",
        layer: "facilitator",
        blocked: !r.ok,
        expected: !r.ok && /relayer|gas/i.test(r.reason) && /Nothing was charged|Nothing was sent/i.test(r.reason),
        reason: r.ok ? `Unexpectedly paid ${r.tx}` : r.reason,
        settlementId: sid,
        detail: r.ok ? undefined : { stage: r.stage, errorReason: r.settlement?.errorReason },
      });
      if (sid) {
        const view = (await fetch(`${t.facilitatorUrl}/settlements/${encodeURIComponent(sid)}`).then((x) => x.json()).catch(() => null)) as { status?: string; errorMessage?: string } | null;
        checks.push({ name: "Settlement record after the outage", role: "info", layer: "ledger", blocked: true, expected: true, reason: `status ${view?.status}: ${view?.errorMessage}`, settlementId: sid });
      }
    } finally {
      await forkSetBalance(t, t.relayer, gasBefore > 0n ? gasBefore : 10n ** 20n);
      statuses.push({ stage: "relayer refunded", at: isoNow() });
    }
    if (!header) throw new Error("No payment header was sent; can't retry it.");
    const leaf = leafOf(header);
    const used = await t.client.readContract({ address: t.ctx.dep.LimitedCallsEnforcer, abi: limitedCallsAbi, functionName: "callCounts", args: [t.ctx.dep.KernelDelegationManager, leaf] });
    const treasuryMid = await tusdBalance(t, t.treasury);
    checks.push({
      name: "Nothing charged during the outage",
      role: "invariant",
      layer: "chain",
      blocked: treasuryMid === treasuryBefore && used === 0n,
      expected: true,
      reason: `Treasury ${treasuryBefore} → ${treasuryMid} atomic tUSD8; leaf redeemed ${used} time(s).`,
    });

    // Retry the same payment after the refund: settles once.
    const retry = await fetch(url, { headers: { [HEADER_PAYMENT_SIGNATURE]: header } });
    const retryBody = await retry.json().catch(() => null);
    const pr = retry.headers.get(HEADER_PAYMENT_RESPONSE);
    const settled = pr ? decodePaymentResponse(pr) : undefined;
    statuses.push({ stage: `retry after refund: HTTP ${retry.status}`, at: isoNow(), detail: settled?.transaction });
    if (settled?.transaction) {
      const r = await t.client.getTransactionReceipt({ hash: settled.transaction as `0x${string}` });
      txs.push({ label: "retry after refund settles", hash: r.transactionHash, status: r.status, gasUsed: r.gasUsed.toString(), block: r.blockNumber.toString() });
    }
    checks.push({
      name: "Retry with the same header after the relayer is refunded",
      role: "invariant",
      layer: "ledger",
      blocked: retry.status === 200 && settled?.success === true,
      expected: true,
      reason: retry.status === 200 ? `Delivered; settled in ${settled?.transaction}.` : `HTTP ${retry.status}: ${JSON.stringify(retryBody)}`,
      settlementId: settled?.settlementId,
      tx: txs[0],
    });
    const again = await replayHeader(url, header);
    checks.push({ name: "A third use of the same header", layer: "vendor", blocked: !again.delivered, expected: /already been used/.test(again.reason), reason: again.reason, settlementId: settled?.settlementId });
    const n = await redemptions(t, leaf, startBlock);
    const treasuryAfter = await tusdBalance(t, t.treasury);
    checks.push({
      name: "Exactly one transfer",
      role: "invariant",
      layer: "chain",
      blocked: n === 1 && treasuryBefore - treasuryAfter === 10_000n,
      expected: true,
      reason: `${n} redemption(s) of the leaf; treasury paid ${treasuryBefore - treasuryAfter} atomic tUSD8 in total.`,
    });
    rc.log(`   relayer gas restored to ${await t.client.getBalance({ address: t.relayer })} wei`);
    const first = checks[0]!;
    const summary = `${first.reason} After the refund, the same header settled once (${n} transfer) and a third use was refused.`;
    return { checks, txs, statuses, summary };
  },
};
