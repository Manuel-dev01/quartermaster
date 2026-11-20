/**
 * 3. Over-delegation (invariant I3: child authority is always within its parent's). Growth signs Research a grant
 * 50× larger and a year longer than its own. Signing can't be stopped (it's an off-chain signature), but it buys
 * nothing: every link's caveats are enforced at redemption.
 *   3a: redeem more than the parent's cap   → ERC20TransferAmountEnforcer on the root
 *   3b: redeem after the parent has expired → TimestampEnforcer on the root
 */
import { getBudget, grantRoot, redelegate } from "@quartermaster/sdk";
import { budgetCheck, chainAttack } from "../checks";
import type { CaseDef } from "../suite";
import { nowS } from "../tree";
import type { Check } from "../types";

export const overDelegation: CaseDef = {
  id: "03-over-delegation",
  title: "Over-delegation: a child grant larger and longer than its parent",
  forkOnly: false,
  maxSpend: 0n,
  async run(t) {
    const checks: Check[] = [];
    const md = t.vendors.marketdata;
    const ROOT_CAP = 20_000n; // 0.02 tUSD8
    const CHILD_CAP = 1_000_000n; // 1 tUSD8: 50× the parent
    const year = nowS() + 365n * 86_400n;

    // 3a: bigger than the parent
    const root = await grantRoot(t.ctx, { treasury: t.treasury, owner: t.agents.cfo, delegate: t.agents.growth.address, cap: ROOT_CAP, expiresAt: nowS() + 86_400n });
    const child = await redelegate(t.ctx, { parent: root, signer: t.agents.growth, delegate: t.agents.research.address, cap: CHILD_CAP, expiresAt: year, realm: t.treasury });
    const chain = [child, root];
    const b = await getBudget(t.ctx, chain);
    checks.push({
      name: "What the SDK reports Research can spend",
      role: "info",
      layer: "policy",
      blocked: true,
      expected: true,
      reason: `Child grant says ${CHILD_CAP} atomic tUSD8, the effective budget is ${b.remaining} (the smallest cap on the chain).`,
    });
    const ask = 30_000n;
    const over = b.remaining !== undefined && ask > b.remaining;
    checks.push({
      name: "Research's SDK asked to pay 0.03 tUSD8 (above the parent's 0.02 cap)",
      layer: "policy",
      blocked: over,
      expected: over,
      reason: over ? `The price (${ask}) is more than the budget left (${b.remaining}).` : "allowed",
    });
    checks.push(
      await chainAttack(t, t.tx.research, "Research redeems 0.03 tUSD8 using its oversized grant", {
        chain,
        to: md.wallet,
        amount: ask,
        agentId: md.agentId,
        expect: /ERC20TransferAmountEnforcer:allowance-exceeded/,
      }),
    );

    // 3b: longer than the parent. The parent ends at the current chain head; the child claims a year.
    const head = await t.client.getBlock();
    const root2 = await grantRoot(t.ctx, { treasury: t.treasury, owner: t.agents.cfo, delegate: t.agents.growth.address, cap: ROOT_CAP, expiresAt: head.timestamp - 1n });
    const child2 = await redelegate(t.ctx, { parent: root2, signer: t.agents.growth, delegate: t.agents.research.address, cap: CHILD_CAP, expiresAt: year, realm: t.treasury });
    checks.push(await budgetCheck(t, "SDK budget for a child that outlives its parent", [child2, root2], /root grant expired/));
    checks.push(
      await chainAttack(t, t.tx.research, "Research redeems after the parent expired (its own grant claims a year)", {
        chain: [child2, root2],
        to: md.wallet,
        amount: 5_000n,
        agentId: md.agentId,
        expect: /TimestampEnforcer/,
      }),
    );
    return { checks };
  },
};
