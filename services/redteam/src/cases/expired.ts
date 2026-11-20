/**
 * 6. Expired grant. Growth gives Research a grant that lives 30 seconds. Once the chain's clock passes it, the SDK,
 * the facilitator and the chain all refuse.
 */
import { payX402 } from "@quartermaster/sdk";
import { budgetCheck, challengeFor, chainAttack, facilitatorCheck } from "../checks";
import { forkMine, type Target } from "../env";
import type { CaseDef } from "../suite";
import { buildTree, nowS } from "../tree";
import type { Check } from "../types";

const LIFETIME = 30n;

/** Wait until the chain head's timestamp is past `ts` (on the fork, mine empty blocks to move the head). */
export async function waitChainTime(t: Target, ts: bigint, timeoutMs = 180_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (t.isFork) await forkMine(t);
    const head = await t.client.getBlock();
    if (head.timestamp > ts) return head.timestamp;
    if (Date.now() > deadline) throw new Error(`The chain head is still at ${head.timestamp}, not past ${ts}.`);
    await new Promise((r) => setTimeout(r, 2_000));
  }
}

export const expired: CaseDef = {
  id: "06-expired",
  title: "Expired grant",
  forkOnly: false,
  maxSpend: 0n,
  async run(t) {
    const checks: Check[] = [];
    if (t.isFork) await forkMine(t); // a fork's head can lag the wall clock until something is mined
    const head = await t.client.getBlock();
    const expiresAt = (head.timestamp > nowS() ? head.timestamp : nowS()) + LIFETIME;
    const tree = await buildTree(t, { rootCap: 50_000n, midCap: 30_000n, midExpiresAt: expiresAt });
    checks.push({ ...(await budgetCheck(t, `Research's ${LIFETIME}-second grant, before it expires`, tree.researchChain, /Spendable/)), role: "info" });

    const until = await waitChainTime(t, expiresAt + 1n);
    checks.push({ name: "Chain clock", role: "info", layer: "chain", blocked: true, expected: true, reason: `Grant expired at ${expiresAt}; chain head is now at ${until}.` });

    const url = `${t.vendorsUrl}/marketdata/report?topic=${encodeURIComponent("expired grants")}`;
    const r = await payX402(t.ctx, url, { chain: tree.researchChain, signer: t.agents.research, realm: t.treasury });
    checks.push({ name: "Research buys a report with the expired grant", layer: "policy", blocked: !r.ok, expected: !r.ok && /expired/.test(r.reason), reason: r.ok ? `Paid ${r.tx}` : r.reason });

    const { requirement } = await challengeFor(t, "/marketdata/report");
    checks.push(await facilitatorCheck(t, "A leaf signed under the expired grant anyway, sent to the facilitator", requirement, tree.researchChain, t.agents.research, t.vendors.marketdata.agentId, /expired/));

    checks.push(
      await chainAttack(t, t.tx.research, "Research redeems its expired grant itself", {
        chain: tree.researchChain,
        to: t.vendors.marketdata.wallet,
        amount: 10_000n,
        agentId: t.vendors.marketdata.agentId,
        expect: /TimestampEnforcer/,
      }),
    );
    return { checks };
  },
};
