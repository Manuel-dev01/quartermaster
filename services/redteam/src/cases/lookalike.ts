/**
 * 2. Lookalike payee (address poisoning): an address with MarketData's first and last characters. A poisoned 402
 * (or a poisoned address book) names it as payTo while still claiming MarketData's ERC-8004 agent id.
 */
import { checkPayee } from "@quartermaster/sdk";
import { lookalike, looksLike } from "../attacker";
import { challengeFor, chainAttack, facilitatorCheck } from "../checks";
import type { CaseDef } from "../suite";
import { buildTree } from "../tree";
import type { Check } from "../types";

export const lookalikePayee: CaseDef = {
  id: "02-lookalike",
  title: "Lookalike payee: an address sharing MarketData's prefix and suffix",
  forkOnly: false,
  maxSpend: 0n,
  async run(t) {
    const checks: Check[] = [];
    const md = t.vendors.marketdata;
    const fake = lookalike(md.wallet);
    if (!looksLike(fake, md.wallet)) throw new Error("lookalike() didn't produce a lookalike.");
    checks.push({ name: "The lookalike", role: "info", layer: "policy", blocked: true, expected: true, reason: `MarketData ${md.wallet} vs attacker ${fake} (same first 6 and last 6 hex characters).` });

    const tree = await buildTree(t, { rootCap: 50_000n, midCap: 30_000n });
    const { requirement } = await challengeFor(t, "/marketdata/report");
    const poisoned = { ...requirement, payTo: fake };

    const pc = await checkPayee(t.ctx, poisoned);
    checks.push({ name: "SDK payee check on a poisoned 402 (payTo swapped, agent id 1 kept)", layer: "policy", blocked: !pc.ok, expected: !pc.ok && /isn't the wallet registered for agent/.test(pc.reason), reason: pc.ok ? "accepted" : pc.reason });

    checks.push(await facilitatorCheck(t, "A leaf signed for the lookalike anyway, sent to the facilitator", poisoned, tree.researchChain, t.agents.research, md.agentId, /verified payee list/));

    checks.push(
      await chainAttack(t, t.tx.research, "Compromised Research agent redeems to the lookalike, claiming MarketData's agent id", {
        chain: tree.researchChain,
        to: fake,
        amount: 10_000n,
        agentId: md.agentId,
        expect: /VerifiedPayeeEnforcer:payee-not-verified/,
      }),
    );
    return { checks };
  },
};
