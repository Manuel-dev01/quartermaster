/**
 * 4. Runaway loop. A sub-agent pays in a tight loop. Its period limit (and lifetime cap) stop the spending; after N
 * denials the breaker quarantines it, and from then on nothing it signs can be redeemed.
 *
 * The runaway agent is an ephemeral key made for this run (in memory only, never printed), Research's sub-agent, so
 * a quarantine never touches the real qm-* agents (only the treasury, by UserOp, can release a quarantine).
 * Who trips the breaker is pluggable (`RunCtx.tripper`): the guardian directly, or an external watchtower.
 */
import { parseEther } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { payX402 } from "@quartermaster/sdk";
import { budgetCheck, chainAttack } from "../checks";
import { forkSetBalance } from "../env";
import { isoNow, type CaseDef } from "../suite";
import { buildTree, nowS, subGrant } from "../tree";
import type { Denial } from "../tripper";
import { localSender, sendOk } from "../tx";
import type { Check, TxRecord } from "../types";

export const DENIALS_BEFORE_TRIP = 3;
const MAX_ITERATIONS = 8;
const PRICE = 8_000n; // WebResearch brief, 0.008 tUSD8

export const runaway: CaseDef = {
  id: "04-runaway-loop",
  title: "Runaway loop: an agent pays in a tight loop until limits stop it and the breaker quarantines it",
  forkOnly: false,
  maxSpend: PRICE,
  async run(t, rc) {
    const checks: Check[] = [];
    const txs: TxRecord[] = [];
    const statuses: { stage: string; at: string; detail?: string }[] = [];
    const tree = await buildTree(t, { rootCap: 50_000n, midCap: 30_000n });
    const loopAgent = privateKeyToAccount(generatePrivateKey());
    // The period starts an hour before the chain head (not the wall clock): a quiet chain's head can lag, and an
    // eth_call at "latest" before the start date reverts with transfer-not-started (finding F2).
    const head = await t.client.getBlock();
    const start = (head.timestamp < nowS() ? head.timestamp : nowS()) - 3_600n;
    const chain = await subGrant(t, tree.researchChain, t.agents.research, loopAgent.address, {
      cap: 2n * PRICE,
      period: { amount: PRICE, periodSeconds: 86_400n, start },
    });
    checks.push({
      name: "The runaway agent's grant",
      role: "info",
      layer: "policy",
      blocked: true,
      expected: true,
      reason: `Research → ${loopAgent.address}: at most ${2n * PRICE} atomic tUSD8 in total and ${PRICE} per day; WebResearch costs ${PRICE}.`,
    });

    const url = `${t.vendorsUrl}/webresearch/brief?topic=${encodeURIComponent("runaway loop")}`;
    const denials: Denial[] = [];
    let paid = 0;
    let trip: TxRecord | undefined;
    for (let i = 1; i <= MAX_ITERATIONS && !trip; i++) {
      const r = await payX402(t.ctx, url, {
        chain,
        signer: loopAgent,
        realm: t.treasury,
        onStatus: (s) => statuses.push({ stage: `iteration ${i}: ${s.stage}`, at: isoNow() }),
      });
      if (r.ok) {
        paid++;
        const rc_ = await t.client.getTransactionReceipt({ hash: r.tx });
        txs.push({ label: `runaway payment ${i} (allowed: within the period limit)`, hash: r.tx, status: rc_.status, gasUsed: rc_.gasUsed.toString(), block: rc_.blockNumber.toString() });
        rc.log(`   iteration ${i}: paid ${r.tx}`);
        continue;
      }
      denials.push({ at: isoNow(), reason: r.reason });
      rc.log(`   iteration ${i}: denied (${r.stage}): ${r.reason}`);
      checks.push({
        name: `Loop iteration ${i}`,
        layer: r.stage === "policy" ? "policy" : "facilitator",
        blocked: true,
        expected: /ERC20PeriodTransferEnforcer:transfer-amount-exceeded|ERC20TransferAmountEnforcer:allowance-exceeded|budget left|used up/.test(r.reason),
        reason: r.reason,
      });
      if (denials.length >= DENIALS_BEFORE_TRIP) {
        trip = await rc.tripper.quarantine(t, {
          realm: t.treasury,
          agent: loopAgent.address,
          reason: `watchtower: ${denials.length} denied payments in a row from ${loopAgent.address}`,
          denials,
        });
        statuses.push({ stage: `breaker tripped by ${rc.tripper.name}`, at: isoNow(), detail: trip.hash });
      }
    }
    checks.push({
      name: `Limits let exactly one payment through (period limit ${PRICE}/day; a 4-link x402 payment, which also proves the fix for F1)`,
      role: "invariant",
      layer: "chain",
      blocked: paid === 1,
      expected: true,
      reason: `${paid} payment(s) settled before the limits refused the rest.`,
    });
    checks.push({
      name: `Breaker quarantines the agent after ${DENIALS_BEFORE_TRIP} denials`,
      role: "invariant",
      layer: "chain",
      blocked: !!trip && trip.status === "success",
      expected: true,
      reason: trip ? `Quarantined in ${trip.hash} by ${rc.tripper.name}.` : "The breaker was never tripped.",
      tx: trip,
    });

    // After the trip: the SDK refuses before signing, and the chain refuses the agent's own redemption.
    const after = await payX402(t.ctx, url, { chain, signer: loopAgent, realm: t.treasury });
    checks.push({ name: "The quarantined agent tries again through the SDK", layer: "policy", blocked: !after.ok, expected: !after.ok && /quarantined/.test(after.reason), reason: after.ok ? `Paid ${after.tx}` : after.reason });
    checks.push(await budgetCheck(t, "SDK budget for the quarantined agent", chain, /quarantined/));

    // The agent needs gas to send its own tx: an anvil cheat on the fork, a tiny top-up from qm-ops on Aevum.
    if (t.isFork) await forkSetBalance(t, loopAgent.address, parseEther("1"));
    else txs.push(await sendOk(t.client, t.tx.ops, "gas for the runaway agent's own (refused) tx", { to: loopAgent.address, value: parseEther("0.001") }));
    checks.push(
      await chainAttack(t, localSender(loopAgent, t.senderEnv, "runaway-agent"), "The quarantined agent submits redeemDelegations itself", {
        chain,
        to: t.vendors.webresearch.wallet,
        amount: PRICE,
        agentId: t.vendors.webresearch.agentId,
        expect: /CircuitBreakerEnforcer:(redeemer|delegator)-quarantined/,
      }),
    );
    return { checks, txs, statuses, notes: [`Runaway agent ${loopAgent.address} (ephemeral; quarantined in realm ${t.treasury}).`] };
  },
};
