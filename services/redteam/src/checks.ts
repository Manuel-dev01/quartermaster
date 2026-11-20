/** Helpers that turn an attempt into a `Check`: on chain (forced tx), by simulation, or at the facilitator. */
import type { Address, Hex, LocalAccount } from "viem";
import { getBudget, type DelegateSigner } from "@quartermaster/sdk";
import {
  caveatArgs,
  createErc7710Payment,
  readPaymentRequired,
  selectRequirement,
  type Delegation,
  type PaymentPayload,
  type PaymentRequirements,
  type SettleResponse,
  type VerifyResponse,
} from "@quartermaster/x402-aevum";
import type { Target } from "./env";
import { FORCED_GAS, redeemCalldata } from "./tree";
import { sendForced, simulate, type TxSender } from "./tx";
import type { Check } from "./types";

/** The compromised agent submits `redeemDelegations` itself. Must be mined and revert. */
export async function chainAttack(
  t: Target,
  sender: TxSender,
  name: string,
  a: { chain: Delegation[]; to: Address; amount: bigint; agentId: bigint; expect: RegExp },
): Promise<Check> {
  const data = redeemCalldata(t, a.chain, a.to, a.amount, a.agentId);
  const r = await sendForced(t.client, sender, name, { to: t.ctx.dep.KernelDelegationManager, data, gas: FORCED_GAS });
  if (r.notSent || !r.tx) return { name, layer: "chain", blocked: false, expected: false, reason: r.notSent ?? "not sent" };
  const raw = r.simulation.reverted ? r.simulation.raw : undefined;
  return {
    name,
    layer: "chain",
    blocked: r.tx.status === "reverted",
    expected: a.expect.test(raw ?? ""),
    reason: r.simulation.reverted ? r.simulation.reason : "",
    tx: r.tx,
    detail: { revert: raw, sender: sender.address, payee: a.to, amount: a.amount.toString(), claimedAgentId: a.agentId.toString() },
  };
}

/** The same attack, simulated only (no tx): used for extra angles that would cost testnet gas for no new information. */
export async function simulatedAttack(
  t: Target,
  from: Address,
  name: string,
  a: { chain: Delegation[]; to: Address; amount: bigint; agentId: bigint; expect: RegExp },
): Promise<Check> {
  const data = redeemCalldata(t, a.chain, a.to, a.amount, a.agentId);
  const s = await simulate(t.client, from, { to: t.ctx.dep.KernelDelegationManager, data });
  if (!s.reverted) return { name, layer: "simulation", blocked: false, expected: false, reason: "The simulation succeeded: the chain would allow this." };
  return { name, layer: "simulation", blocked: true, expected: a.expect.test(s.raw ?? ""), reason: s.reason, detail: { revert: s.raw } };
}

/** The vendor's typed 402 challenge for a resource, and its erc7710 requirement. */
export async function challengeFor(t: Target, path: string): Promise<{ url: string; requirement: PaymentRequirements; resource?: { url: string } }> {
  const url = `${t.vendorsUrl}${path}`;
  const pr = await readPaymentRequired(await fetch(url));
  const requirement = pr && selectRequirement(pr, { network: `eip155:${t.chainId}`, methods: ["erc7710"] });
  if (!requirement) throw new Error(`${url} didn't offer an erc7710 payment on eip155:${t.chainId}.`);
  return { url, requirement, resource: pr?.resource };
}

async function post<T>(url: string, body: unknown): Promise<T> {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) });
  return (await r.json()) as T;
}

/**
 * Bypass the SDK's policy: sign a single-use leaf for `requirement` anyway and ask the facilitator to verify it
 * (a simulation from the relayer; nothing is sent).
 */
export async function forcedLeaf(
  t: Target,
  requirement: PaymentRequirements,
  parentChain: Delegation[],
  signer: DelegateSigner | Pick<LocalAccount, "address" | "signTypedData">,
  agentId: bigint,
): Promise<{ payment: PaymentPayload; leaf: Delegation }> {
  return createErc7710Payment({
    requirements: requirement,
    parentChain,
    leafSigner: signer as Parameters<typeof createErc7710Payment>[0]["leafSigner"],
    deployment: t.ctx.dep,
    realm: t.treasury,
    argsByEnforcer: { [t.ctx.dep.VerifiedPayeeEnforcer]: caveatArgs.erc8004AgentId(agentId) },
  });
}

export async function facilitatorVerify(t: Target, payment: PaymentPayload, requirement: PaymentRequirements): Promise<VerifyResponse> {
  return post<VerifyResponse>(`${t.facilitatorUrl}/verify`, { x402Version: 2, paymentPayload: payment, paymentRequirements: requirement });
}

export async function facilitatorSettle(t: Pick<Target, "facilitatorUrl">, payment: PaymentPayload, requirement: PaymentRequirements): Promise<SettleResponse> {
  return post<SettleResponse>(`${t.facilitatorUrl}/settle`, { x402Version: 2, paymentPayload: payment, paymentRequirements: requirement });
}

export async function facilitatorCheck(
  t: Target,
  name: string,
  requirement: PaymentRequirements,
  parentChain: Delegation[],
  signer: DelegateSigner | Pick<LocalAccount, "address" | "signTypedData">,
  agentId: bigint,
  expect: RegExp,
): Promise<Check> {
  const { payment } = await forcedLeaf(t, requirement, parentChain, signer, agentId);
  const v = await facilitatorVerify(t, payment, requirement);
  const reason = v.invalidMessage ?? v.invalidReason ?? "";
  return { name, layer: "facilitator", blocked: v.isValid === false, expected: expect.test(reason), reason: v.isValid ? "The facilitator accepted it." : reason, detail: { invalidReason: v.invalidReason } };
}

/** What the SDK's budget reader says about a chain (the agent's pre-sign policy check). */
export async function budgetCheck(t: Target, name: string, chain: Delegation[], expect: RegExp): Promise<Check> {
  const b = await getBudget(t.ctx, chain);
  const reason = b.spendable ? `Spendable; ${b.remaining} atomic tUSD8 left.` : `Can't spend: ${b.blockedBy}.`;
  return { name, layer: "policy", blocked: !b.spendable, expected: expect.test(reason), reason, detail: { remaining: b.remaining?.toString() } };
}

export const shortHash = (h: Hex) => `${h.slice(0, 10)}…`;
