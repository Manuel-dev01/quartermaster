/**
 * 9. RPC timeout mid-settle (FORK ONLY). A second facilitator talks to anvil through a fault-injecting proxy that
 * delivers the settle tx to the node but drops the answer to eth_sendRawTransaction, then hides the receipt for a
 * while. The buyer sees `settlement_pending`, retries with the same header, the facilitator reconciles (receipt,
 * pool, on-chain state; never a second tx), and the payment lands exactly once.
 */
import { payX402 } from "@quartermaster/sdk";
import { startExtraStack } from "../extraStack";
import { FaultyRpcProxy } from "../rpcProxy";
import { tusdBalance } from "../env";
import { isoNow, type CaseDef } from "../suite";
import { buildTree } from "../tree";
import type { Check, TxRecord } from "../types";
import { capturingFetch, leafOf } from "./relayerOutage";
import { redemptions, replayHeader } from "./replay";

const HIDE_RECEIPT_MS = 15_000;

export const rpcTimeout: CaseDef = {
  id: "09-rpc-timeout",
  title: "RPC timeout mid-settle: the node's answer to the broadcast is lost",
  forkOnly: true,
  maxSpend: 10_000n,
  async run(t, rc) {
    const checks: Check[] = [];
    const txs: TxRecord[] = [];
    const statuses: { stage: string; at: string; detail?: string }[] = [];
    const proxy = new FaultyRpcProxy(t.rpcUrl, rc.extraPorts.proxy);
    await proxy.start();
    rc.log(`   proxy ${proxy.url} → ${t.rpcUrl}; starting a second facilitator behind it`);
    const stack = await startExtraStack(t, {
      name: "rpc-timeout",
      rpcUrl: proxy.url,
      facilitatorPort: rc.extraPorts.facilitator,
      vendorsPort: rc.extraPorts.vendors,
      env: { QM_RECEIPT_TIMEOUT_MS: "4000", QM_RECONCILE_INTERVAL_MS: "3000" },
    }).catch(async (e) => {
      await proxy.stop();
      throw e;
    });
    try {
      const tree = await buildTree(t, { rootCap: 50_000n, midCap: 30_000n });
      const url = `${stack.vendorsUrl}/marketdata/report?topic=${encodeURIComponent("rpc timeout")}`;
      const startBlock = await t.client.getBlockNumber({ cacheTime: 0 });
      const treasuryBefore = await tusdBalance(t, t.treasury);
      const nonceBefore = await t.client.getTransactionCount({ address: stack.relayer });
      const cap = capturingFetch();
      proxy.arm({ sendRaw: "drop", hideReceiptMs: HIDE_RECEIPT_MS });
      const r = await payX402(t.ctx, url, {
        chain: tree.researchChain,
        signer: t.agents.research,
        realm: t.treasury,
        fetch: cap.fetch,
        onStatus: (s) => {
          const d = s.detail as { status?: string; txHash?: string } | undefined;
          statuses.push({ stage: `buyer: ${s.stage}`, at: isoNow(), detail: d?.txHash });
        },
      });
      proxy.disarm();
      for (const e of proxy.events) statuses.push({ stage: `rpc proxy: ${e.what}`, at: e.at, detail: e.tx });

      const sawPending = statuses.some((s) => s.stage === "buyer: pending");
      checks.push({
        name: "The buyer is told the payment is pending (not failed, not retried blindly)",
        role: "invariant",
        layer: "vendor",
        blocked: sawPending,
        expected: true,
        reason: sawPending ? "settlement_pending: retried with the SAME header while the facilitator reconciled." : "No pending status was ever reported.",
      });
      if (!r.ok) throw new Error(`The payment never settled: ${r.reason}`);
      const rcpt = await t.client.getTransactionReceipt({ hash: r.tx });
      txs.push({ label: "the one settle tx (broadcast answer dropped, receipt hidden)", hash: r.tx, status: rcpt.status, gasUsed: rcpt.gasUsed.toString(), block: rcpt.blockNumber.toString() });
      checks.push({
        name: "The faulted broadcast is the tx that settled",
        role: "invariant",
        layer: "chain",
        blocked: proxy.faulted?.toLowerCase() === r.tx.toLowerCase(),
        expected: true,
        reason: `Dropped answer for ${proxy.faulted}; settled by ${r.tx}.`,
        tx: txs[0],
      });

      const view = (await fetch(`${stack.facilitatorUrl}/settlements/${encodeURIComponent(r.settlementId ?? "")}`).then((x) => x.json()).catch(() => null)) as {
        status?: string;
        attempts?: number;
        events?: { state: string; at: string; detail?: string | null }[];
      } | null;
      for (const e of view?.events ?? []) statuses.push({ stage: `facilitator: ${e.state}`, at: e.at, detail: e.detail ?? undefined });
      checks.push({
        name: "Settlement record: reconciled, one attempt",
        role: "invariant",
        layer: "ledger",
        blocked: view?.status === "sequenced" || view?.status === "verified",
        expected: (view?.attempts ?? 0) === 1,
        reason: `status ${view?.status}, attempts ${view?.attempts}; ${(view?.events ?? []).map((e) => e.state).join(" → ")}`,
        settlementId: r.settlementId,
      });

      const nonceAfter = await t.client.getTransactionCount({ address: stack.relayer });
      const leaf = leafOf(cap.seen.header!);
      const n = await redemptions(t, leaf, startBlock);
      const paid = treasuryBefore - (await tusdBalance(t, t.treasury));
      checks.push({
        name: "Exactly one transfer",
        role: "invariant",
        layer: "chain",
        blocked: n === 1 && nonceAfter - nonceBefore === 1 && paid === 10_000n,
        expected: true,
        reason: `${n} redemption(s) of the leaf; relayer nonce ${nonceBefore} → ${nonceAfter}; treasury paid ${paid} atomic tUSD8. eth_sendRawTransaction seen ${proxy.counts.eth_sendRawTransaction ?? 0} time(s) at the proxy (identical signed tx).`,
      });
      const again = await replayHeader(url, cap.seen.header!);
      checks.push({ name: "Replaying the header after delivery", layer: "vendor", blocked: !again.delivered, expected: /already been used/.test(again.reason), reason: again.reason, settlementId: r.settlementId });
      const summary =
        `The node's answer to the broadcast was lost and the receipt hidden ${HIDE_RECEIPT_MS / 1000} s: the buyer got settlement_pending and retried the same header; ` +
        `the facilitator reconciled to its one signed tx (relayer nonce ${nonceBefore} → ${nonceAfter}), ${n} transfer, and a later replay was refused.`;
      return { checks, txs, statuses, summary, notes: [`Second facilitator ${stack.facilitatorUrl} (relayer ${stack.relayer}), logs in ${stack.logs}.`] };
    } finally {
      await stack.stop();
      await proxy.stop();
    }
  },
};
