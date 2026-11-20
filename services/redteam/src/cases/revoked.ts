/**
 * 7. Revoked ancestor (invariant I2). treasury → Growth → Research → sub-agent. Growth revokes its grant to Research
 * (one tx, `disableDelegation`). Research and everything below it are refused: by the SDK, the facilitator and the
 * chain.
 */
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { payX402, revokeCall } from "@quartermaster/sdk";
import { budgetCheck, challengeFor, chainAttack, facilitatorCheck } from "../checks";
import type { CaseDef } from "../suite";
import { buildTree, subGrant } from "../tree";
import { sendOk } from "../tx";
import type { Check } from "../types";

export const revokedAncestor: CaseDef = {
  id: "07-revoked-ancestor",
  title: "Revoked ancestor: a middle link is revoked; every descendant is refused",
  forkOnly: false,
  maxSpend: 0n,
  async run(t) {
    const checks: Check[] = [];
    const tree = await buildTree(t, { rootCap: 50_000n, midCap: 30_000n });
    const sub = privateKeyToAccount(generatePrivateKey());
    const subChain = await subGrant(t, tree.researchChain, t.agents.research, sub.address, { cap: 10_000n });
    checks.push({ ...(await budgetCheck(t, "Sub-agent's budget before the revoke", subChain, /Spendable/)), role: "info" });

    const revoke = await sendOk(t.client, t.tx.growth, "Growth revokes its grant to Research (disableDelegation)", revokeCall(t.ctx, tree.mid));
    checks.push({ name: "Growth revokes the Growth → Research link", role: "info", layer: "chain", blocked: true, expected: true, reason: `Revoked in ${revoke.hash}.`, tx: revoke });

    const url = `${t.vendorsUrl}/marketdata/report?topic=${encodeURIComponent("revocation")}`;
    const r = await payX402(t.ctx, url, { chain: tree.researchChain, signer: t.agents.research, realm: t.treasury });
    checks.push({ name: "Research buys a report after the revoke", layer: "policy", blocked: !r.ok, expected: !r.ok && /revoked/.test(r.reason), reason: r.ok ? `Paid ${r.tx}` : r.reason });
    checks.push(await budgetCheck(t, "Sub-agent (two levels below the revoked link): SDK budget", subChain, /revoked/));

    const { requirement } = await challengeFor(t, "/marketdata/report");
    checks.push(await facilitatorCheck(t, "Sub-agent signs a payment leaf anyway, sent to the facilitator", requirement, subChain, sub, t.vendors.marketdata.agentId, /revoked/));

    checks.push(
      await chainAttack(t, t.tx.research, "Research redeems the revoked chain itself", {
        chain: tree.researchChain,
        to: t.vendors.marketdata.wallet,
        amount: 10_000n,
        agentId: t.vendors.marketdata.agentId,
        expect: /CannotUseADisabledDelegation/,
      }),
    );
    return { checks, txs: [revoke], notes: [`Sub-agent ${sub.address} (ephemeral).`] };
  },
};
