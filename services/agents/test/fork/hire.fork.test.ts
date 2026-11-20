/**
 * Fork integration (chain 440050 via `bash scripts/fork-stack.sh up 11`): the escrow helpers against the real
 * EngagementEscrow, ValidationRegistry, Kernel treasury and tUSD8, and a CFO single-use approval paying a vendor
 * through the facilitator. Signs with the qm-* keystores (cast); no LLM. Skips unless the fork stack answers.
 * Env: QM_RPC_URL (default http://127.0.0.1:8571), QM_FACILITATOR_URL (:8411), QM_VENDORS_URL (:4111).
 */
import { describe, expect, it, beforeAll } from "vitest";
import { erc20Abi, keccak256, toHex, type Address } from "viem";
import {
  engagementId,
  engagementEscrowAbi,
  engagementState,
  escrowCalls,
  escrowValidationRegistry,
  grantSingleUse,
  newEngagementTerms,
  payX402Approved,
  signEscrowFunding,
  validationCalls,
  deliverableUri,
} from "@quartermaster/sdk";
import { TUSD8 } from "@quartermaster/x402-aevum";
import { loadOrg, tusd, type Org } from "../../src/runtime/org.js";
import { txSender, type TxSender } from "../../src/runtime/tx.js";
import { preflight } from "../../src/showcase/setup.js";

const rpc = process.env.QM_RPC_URL ?? "http://127.0.0.1:8571";
const live = await fetch(rpc, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }) })
  .then((r) => r.json() as Promise<{ result?: string }>)
  .then((j) => j.result === "0x6b6f2")
  .catch(() => false);

describe.skipIf(!live)("fork: hiring and approvals", () => {
  let org: Org;
  let tx: TxSender;
  const bal = (a: Address) => org.ctx.client.readContract({ address: TUSD8.address, abi: erc20Abi, functionName: "balanceOf", args: [a] });

  beforeAll(async () => {
    org = await loadOrg({ rpcUrl: rpc });
    const pf = await preflight(org, tusd("0.2"));
    expect(pf.problems).toEqual([]);
    tx = txSender(org.ctx.client, org.ctx.chainId);
  });

  it("engagementId matches the contract; fund → deliver → validate → release conserves funds", async () => {
    const ctx = org.ctx;
    const validator = org.signer("validator");
    const translator = org.signer("translator");
    const terms = await newEngagementTerms(ctx, {
      buyer: org.treasury,
      providerAgentId: 3n,
      amount: tusd("0.03"),
      deadline: BigInt(Math.floor(Date.now() / 1000) + 3600),
      validator: validator.address,
      jobSpec: "translate 'hello' to es",
      payeePolicy: org.policy.payee,
    });
    const onChainId = await ctx.client.readContract({
      address: ctx.engagementEscrow!,
      abi: engagementEscrowAbi,
      functionName: "engagementId",
      args: [{ ...terms, deadline: Number(terms.deadline) }],
    });
    expect(engagementId(ctx, terms)).toBe(onChainId);
    expect(terms.payee).toBe(org.agents.translator!.wallet);

    const registry = await escrowValidationRegistry(ctx);
    const [heldBefore, treasuryBefore, payeeBefore] = await Promise.all([
      ctx.client.readContract({ address: ctx.engagementEscrow!, abi: engagementEscrowAbi, functionName: "totalHeld" }),
      bal(org.treasury),
      bal(terms.payee),
    ]);
    const funding = await signEscrowFunding(ctx, terms, { owner: org.signer("cfo"), kind: "kernel" });
    const f = await tx.send(org.signer("growth"), escrowCalls.fund(ctx, terms, funding));
    expect(f.ok).toBe(true);
    let st = await engagementState(ctx, terms, registry);
    expect(st.status).toBe("funded");
    expect(st.authorizationUsed).toBe(true);
    expect(await bal(org.treasury)).toBe(treasuryBefore - terms.amount);
    // replaying the same authorization reverts (nonce used / engagement exists)
    await expect(tx.send(org.signer("growth"), escrowCalls.fund(ctx, terms, funding))).rejects.toThrow(/revert/i);
    // nobody can refund a funded, unanswered engagement before the deadline
    await expect(tx.send(org.signer("guardian"), escrowCalls.refund(ctx, st.id))).rejects.toThrow(/revert/i);

    const { uri } = deliverableUri({ translation: "[es] hello" });
    const req = await tx.send(translator, validationCalls.request(registry, validator.address, 3n, uri, terms.requestHash));
    expect(req.ok).toBe(true);
    st = await engagementState(ctx, terms, registry);
    expect(st.releasable).toBe(false); // filed, not answered (the Phase 2 escrow fix)
    expect(st.refundable).toBe(false);

    const resp = await tx.send(validator, validationCalls.respond(registry, terms.requestHash, 95, "", keccak256(toHex("ok")), "qm-test"));
    expect(resp.ok).toBe(true);
    st = await engagementState(ctx, terms, registry);
    expect(st.releasable).toBe(true);
    const rel = await tx.send(translator, escrowCalls.release(ctx, st.id));
    expect(rel.ok).toBe(true);
    st = await engagementState(ctx, terms, registry);
    expect(st.status).toBe("released");
    expect(await bal(terms.payee)).toBe(payeeBefore + terms.amount);
    const heldAfter = await ctx.client.readContract({ address: ctx.engagementEscrow!, abi: engagementEscrowAbi, functionName: "totalHeld" });
    expect(heldAfter).toBe(heldBefore);
    console.log(`gas: fund ${f.gasUsed}, request ${req.gasUsed}, respond ${resp.gasUsed}, release ${rel.gasUsed}`);
  });

  it("a CFO single-use delegation pays exactly the approved payee and amount, once", async () => {
    const ctx = org.ctx;
    const research = org.signer("research");
    const url = `${org.vendorsUrl}/marketdata/report?topic=approval-test`;
    const payee = org.agents.marketdata!.wallet as Address;
    const amount = tusd("0.01");
    const approval = await grantSingleUse(ctx, { treasury: org.treasury, owner: org.signer("cfo"), delegate: research.address, payee, amount });
    const wrong = await payX402Approved(ctx, url, { approval, signer: research, expect: { payTo: payee, amount: amount + 1n }, payeePolicy: org.policy.payee });
    expect(wrong.ok).toBe(false);
    if (!wrong.ok) expect(wrong.stage).toBe("policy");
    const before = await bal(payee);
    const r = await payX402Approved(ctx, url, { approval, signer: research, expect: { payTo: payee, amount }, payeePolicy: org.policy.payee });
    expect(r.ok, r.ok ? "" : r.reason).toBe(true);
    expect(await bal(payee)).toBe(before + amount);
    const again = await payX402Approved(ctx, `${org.vendorsUrl}/marketdata/report?topic=approval-test-2`, { approval, signer: research, expect: { payTo: payee, amount }, payeePolicy: org.policy.payee });
    expect(again.ok).toBe(false);
    console.log(`approval reuse refused: ${again.ok ? "" : again.reason}`);
  });
});
