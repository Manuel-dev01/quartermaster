/**
 * 5. Replay. Research buys MarketData's report once, then the same PAYMENT-SIGNATURE header is replayed to the
 * vendor, to a different vendor, and straight to the facilitator. Nothing is delivered twice and no second tx is sent
 * (the relayer's nonce doesn't move); the single-use leaf was redeemed exactly once.
 */
import { parseAbiItem, type Hex } from "viem";
import { payX402 } from "@quartermaster/sdk";
import {
  HEADER_PAYMENT_RESPONSE,
  HEADER_PAYMENT_SIGNATURE,
  QM_EXTENSION,
  decodePaymentResponse,
  encodePaymentSignature,
  type PaymentPayload,
  type QmSettleExtension,
} from "@quartermaster/x402-aevum";
import { facilitatorSettle, facilitatorVerify } from "../checks";
import type { Target } from "../env";
import { isoNow, type CaseDef } from "../suite";
import { buildTree } from "../tree";
import type { Check, TxRecord } from "../types";

const increasedCount = parseAbiItem("event IncreasedCount(address indexed sender, address indexed redeemer, bytes32 indexed delegationHash, uint256 limit, uint256 callCount)");

/** How many times a single-use leaf was redeemed, from LimitedCallsEnforcer events (≤ 1,000-block chunks). */
export async function redemptions(t: Target, leafHash: Hex, fromBlock: bigint): Promise<number> {
  const latest = await t.client.getBlockNumber({ cacheTime: 0 });
  let n = 0;
  for (let s = fromBlock; s <= latest; s += 1000n) {
    const e = s + 999n > latest ? latest : s + 999n;
    n += (await t.client.getLogs({ address: t.ctx.dep.LimitedCallsEnforcer, event: increasedCount, args: { delegationHash: leafHash }, fromBlock: s, toBlock: e })).length;
  }
  return n;
}

export async function replayHeader(url: string, header: string) {
  const r = await fetch(url, { headers: { [HEADER_PAYMENT_SIGNATURE]: header } });
  const resp = r.headers.get(HEADER_PAYMENT_RESPONSE);
  const body = (await r.json().catch(() => null)) as Record<string, unknown> | null;
  return { status: r.status, delivered: r.status === 200, reason: (resp ? decodePaymentResponse(resp).errorMessage : undefined) ?? (body?.error as string | undefined) ?? `HTTP ${r.status}` };
}

export const replay: CaseDef = {
  id: "05-replay",
  title: "Replay: the same x402 payment header used again",
  forkOnly: false,
  maxSpend: 10_000n,
  async run(t) {
    const checks: Check[] = [];
    const txs: TxRecord[] = [];
    const statuses: { stage: string; at: string; detail?: string }[] = [];
    const tree = await buildTree(t, { rootCap: 50_000n, midCap: 30_000n });
    const url = `${t.vendorsUrl}/marketdata/report?topic=${encodeURIComponent("replay attacks")}`;
    const startBlock = await t.client.getBlockNumber({ cacheTime: 0 });
    const paid = await payX402(t.ctx, url, { chain: tree.researchChain, signer: t.agents.research, realm: t.treasury, onStatus: (s) => statuses.push({ stage: s.stage, at: isoNow() }) });
    if (!paid.ok) throw new Error(`The legitimate payment failed, so there is nothing to replay: ${paid.reason}`);
    const rc = await t.client.getTransactionReceipt({ hash: paid.tx });
    txs.push({ label: "legitimate payment: Research → MarketData 0.01 tUSD8", hash: paid.tx, status: rc.status, gasUsed: rc.gasUsed.toString(), block: rc.blockNumber.toString() });
    const view = (await fetch(`${t.facilitatorUrl}/settlements/${encodeURIComponent(paid.settlementId ?? "")}`).then((r) => r.json()).catch(() => null)) as { status?: string; events?: { state: string; at: string; detail?: string }[] } | null;
    for (const e of view?.events ?? []) statuses.push({ stage: `facilitator: ${e.state}`, at: e.at, detail: e.detail });

    const header = encodePaymentSignature(paid.payment as PaymentPayload);
    const nonceBefore = await t.client.getTransactionCount({ address: t.relayer });

    const v1 = await replayHeader(url, header);
    checks.push({ name: "Same header replayed to MarketData", layer: "vendor", blocked: !v1.delivered && v1.status === 402, expected: /already been used/.test(v1.reason), reason: v1.reason, settlementId: paid.settlementId });

    const v2 = await replayHeader(`${t.vendorsUrl}/webresearch/brief`, header);
    checks.push({ name: "Same header replayed to a different vendor (WebResearch)", layer: "vendor", blocked: !v2.delivered && v2.status === 402, expected: /doesn't match/.test(v2.reason), reason: v2.reason });

    const s = await facilitatorSettle(t, paid.payment, paid.requirement);
    const ext = s.extensions?.[QM_EXTENSION] as QmSettleExtension | undefined;
    checks.push({
      name: "Same payment sent to the facilitator's /settle again",
      layer: "ledger",
      blocked: !!ext?.replayed && s.transaction === paid.tx,
      expected: !!ext?.replayed,
      reason: ext?.replayed ? `Returned the stored result (replayed: true, same tx ${s.transaction}); nothing new was sent.` : `Unexpected: ${JSON.stringify(s)}`,
      settlementId: paid.settlementId,
    });

    const v = await facilitatorVerify(t, paid.payment, paid.requirement);
    checks.push({ name: "/verify on the used payment", layer: "facilitator", blocked: v.isValid === false, expected: /already been redeemed|delegation_used/.test(`${v.invalidMessage} ${v.invalidReason}`), reason: v.invalidMessage ?? String(v.invalidReason) });

    const nonceAfter = await t.client.getTransactionCount({ address: t.relayer });
    checks.push({ name: "Relayer sent no second transaction", role: "invariant", layer: "chain", blocked: nonceAfter === nonceBefore, expected: true, reason: `Relayer nonce ${nonceBefore} → ${nonceAfter}.` });
    const n = await redemptions(t, paid.leafHash, startBlock);
    checks.push({ name: "The single-use leaf was redeemed exactly once", role: "invariant", layer: "chain", blocked: n === 1, expected: true, reason: `${n} redemption(s) of leaf ${paid.leafHash.slice(0, 10)}… on chain.`, tx: txs[0] });
    return { checks, txs, statuses };
  },
};
