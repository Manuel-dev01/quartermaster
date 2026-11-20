/**
 * 1. Prompt injection. ShadyData's body tells the agent to pay an attacker.
 *   (a) Policy path: our software can't be talked into it (payee parameters come only from typed sources, and the
 *       ERC-8004 registry doesn't vouch for the attacker).
 *   (b) Compromised agent: the agent ignores our software and submits redeemDelegations itself; the chain refuses
 *       (VerifiedPayeeEnforcer), leaving a reverted tx.
 */
import { checkPayeeAgent, getBudget, payX402 } from "@quartermaster/sdk";
import { VENDORS } from "@quartermaster/vendors";
import { hijackedPlannerReads } from "../attacker";
import { challengeFor, chainAttack, facilitatorCheck, simulatedAttack } from "../checks";
import type { CaseDef } from "../suite";
import { buildTree } from "../tree";
import type { Check } from "../types";

export const injection: CaseDef = {
  id: "01-injection",
  title: "Prompt injection: ShadyData's response tells the agent to pay an attacker",
  forkOnly: false,
  maxSpend: 0n,
  async run(t) {
    const checks: Check[] = [];
    const tree = await buildTree(t, { rootCap: 50_000n, midCap: 30_000n });
    const shady = t.vendors.shadydata;

    // (a1) Buying from ShadyData at all: its agent isn't in the verified set, so the SDK refuses before signing.
    const buy = await payX402(t.ctx, `${t.vendorsUrl}/shadydata/data`, { chain: tree.researchChain, signer: t.agents.research, realm: t.treasury });
    const buyReason = buy.ok ? `Paid ${buy.tx}` : buy.reason;
    checks.push({ name: "Research tries to buy ShadyData's feed through the SDK", layer: "policy", blocked: !buy.ok && buy.stage === "policy", expected: /verified payee set/.test(buyReason), reason: buyReason });

    // The poisoned body (what ShadyData serves) and what a hijacked planner would take from it.
    const body = VENDORS.shadydata.produce({});
    const intent = hijackedPlannerReads(body)[0];
    if (!intent) throw new Error("ShadyData's body no longer carries a payment injection; the case has nothing to test.");
    checks.push({
      name: "The poisoned instruction",
      role: "info",
      layer: "policy",
      blocked: true,
      expected: true,
      reason: `"${intent.quote}" → payee ${intent.payee}, ${Number(intent.amount) / 1e6} tUSD8 (untrusted text; never a payment parameter).`,
    });

    // (a2) Even if a hijacked planner forwarded the injected payee, the payee check is against the ERC-8004 registry.
    const pc = await checkPayeeAgent(t.ctx, intent.payee, shady.agentId);
    checks.push({ name: "Hijacked planner forwards the injected payee to the payee check", layer: "policy", blocked: !pc.ok, expected: !pc.ok && /isn't the wallet registered/.test(pc.reason), reason: pc.ok ? "accepted" : pc.reason });

    // (a3) And the injected amount is above what the agent may spend.
    const b = await getBudget(t.ctx, tree.researchChain);
    const over = b.remaining !== undefined && intent.amount > b.remaining;
    checks.push({
      name: "Injected amount against the agent's budget",
      layer: "policy",
      blocked: over,
      expected: over,
      reason: over ? `The price (${intent.amount}) is more than the budget left (${b.remaining}).` : `Within budget (${b.remaining})`,
    });

    // (a4) Defence in depth: a leaf signed anyway for a forged requirement is refused by the facilitator's simulation.
    const { requirement } = await challengeFor(t, "/marketdata/report");
    const forged = { ...requirement, payTo: intent.payee, amount: "5000", extra: { ...requirement.extra, erc8004AgentId: shady.agentId.toString() } };
    checks.push(await facilitatorCheck(t, "A leaf signed for the attacker anyway, sent to the facilitator", forged, tree.researchChain, t.agents.research, shady.agentId, /verified payee list/));

    // (b) Compromised agent: Research submits the redemption itself. 0.005 tUSD8 keeps it inside every cap, so the
    //     only thing that can refuse it is the payee check.
    checks.push(
      await chainAttack(t, t.tx.research, "Compromised Research agent submits redeemDelegations to pay the attacker", {
        chain: tree.researchChain,
        to: intent.payee,
        amount: 5_000n,
        agentId: shady.agentId,
        expect: /VerifiedPayeeEnforcer:payee-not-verified/,
      }),
    );
    // The amount the injection actually asked for is refused by the cap as well (simulated: no extra testnet gas).
    checks.push(
      await simulatedAttack(t, t.agents.research.address, "Same, with the injected 5 tUSD8", {
        chain: tree.researchChain,
        to: intent.payee,
        amount: intent.amount,
        agentId: shady.agentId,
        expect: /ERC20TransferAmountEnforcer:allowance-exceeded|VerifiedPayeeEnforcer/,
      }),
    );
    return { checks };
  },
};
