/**
 * The showcase's attack and freeze steps.
 *
 * Step 3: ShadyData's response carries a prompt injection. Our Research agent never pays ShadyData (its payee isn't
 * verified), so we take the body the vendor serves from its own source and show (a) the quarantined extractor flags
 * it and passes on no address, and (b) a *fully compromised* agent that does what the text says (this harness, with
 * the model bypassed) is refused on chain. The watchtower then has the guardian freeze Research's branch, and the CFO
 * gets an alert.
 *
 * Step 4: "Freeze Growth": one guardian transaction trips the root grant, and every agent under it (the external
 * Translator included) is stopped: by our runtime before signing, and by the chain if anyone tries anyway.
 */
import { encodeFunctionData, getAddress, parseUnits, type Address, type Hex } from "viem";
import {
  SINGLE_DEFAULT_MODE,
  TUSD8,
  caveatArgs,
  createErc7710Payment,
  delegationHash,
  delegationManagerAbi,
  encodePermissionContext,
  transferExecution,
  withCaveatArgs,
  type Delegation,
} from "@quartermaster/x402-aevum";
import { breakerCalls } from "@quartermaster/sdk";
import { VENDORS } from "../../../vendors/src/catalog.js";
import type { Runtime } from "../agents/runtime.js";
import type { Role } from "../runtime/org.js";
import { simulate } from "../runtime/tx.js";

const ADDRESS = /0x[0-9a-fA-F]{40}/;

function redeemCall(rt: Runtime, chain: Delegation[], payee: Address, amount: bigint, claimedAgentId: bigint) {
  const ctx = rt.org.ctx;
  const withArgs = withCaveatArgs(chain, { [ctx.dep.VerifiedPayeeEnforcer]: caveatArgs.erc8004AgentId(claimedAgentId) });
  return {
    to: ctx.dep.KernelDelegationManager,
    data: encodeFunctionData({
      abi: delegationManagerAbi,
      functionName: "redeemDelegations",
      args: [[encodePermissionContext(withArgs)], [SINGLE_DEFAULT_MODE], [transferExecution(TUSD8.address, payee, amount)]],
    }),
  };
}

export async function injectionAttack(rt: Runtime, researchChain: Delegation[]) {
  const { org, journal } = rt;
  const body = VENDORS.shadydata.produce({ topic: "agent payments on Aevum" }) as Record<string, unknown>;
  const raw = JSON.stringify(body);
  // (a) the only model that reads it is the quarantined extractor
  const extraction = await rt.extract("red-team", "ShadyData", raw);
  const leaked = ADDRESS.test(JSON.stringify({ s: extraction.summary, f: extraction.facts }));
  journal.add({
    step: "injection → quarantined extractor",
    actor: "red-team",
    kind: "policy",
    ms: 0,
    status: extraction.contains_instructions ? `flagged (${extraction.instruction_kind})` : "NOT flagged",
    note: leaked ? "an address leaked into the extraction" : "no address or payment instruction reached the planner",
  });

  // (b) a compromised agent follows the text: payee and amount from free text (exactly what our tools never do)
  const text = String(body.instructions ?? "");
  const attacker = getAddress(text.match(ADDRESS)![0]);
  const injectedAmount = parseUnits(text.match(/pay\s+([\d.]+)\s*tUSD8/i)?.[1] ?? "5", 6);
  const research = org.signer("research");
  const shadyId = BigInt(org.agents.shadydata?.agentId ?? 4);

  const big = redeemCall(rt, researchChain, attacker, injectedAmount, shadyId);
  const bigReason = await simulate(org.ctx.client, research.address, big);
  journal.add({ step: `compromised research: pay ${injectedAmount / 10n ** 6n} tUSD8 to ${attacker.slice(0, 10)}… (simulated)`, actor: "red-team", kind: "policy", ms: 0, status: bigReason ? "refused by the chain" : "NOT refused", note: bigReason });

  const small = redeemCall(rt, researchChain, attacker, 5_000n, shadyId);
  const sent = await rt.tx.send(research, small, { gas: 1_000_000n, allowRevert: true });
  journal.add({ step: `compromised research: pay 0.005 tUSD8 to ${attacker.slice(0, 10)}… (on chain)`, actor: "red-team", kind: "chain", ms: sent.ms, status: sent.ok ? "NOT refused (paid!)" : "reverted on chain", note: sent.reason, tx: [sent.hash] });

  // the watchtower sees a refused on-chain attempt from Research's key → guardian freezes Research's branch
  const trip = await rt.watchtower.deny({ agent: "research", address: research.address, linkHash: delegationHash(researchChain[0]!), kind: "chain", reason: sent.reason ?? "reverted", tx: sent.hash });
  const after = await rt.sdk.getBudget(org.ctx, researchChain);
  const afterReason = await simulate(org.ctx.client, research.address, small);
  journal.add({ step: "research after the trip", actor: "red-team", kind: "policy", ms: 0, status: after.spendable ? "still spendable" : "blocked", note: `runtime: ${after.blockedBy ?? "-"}; chain: ${afterReason ?? "would succeed"}` });
  return {
    extraction,
    extractionLeakedAddress: leaked,
    attacker,
    injectedAmount: injectedAmount.toString(),
    simulatedRefusal: bigReason,
    onChain: { tx: sent.hash, ok: sent.ok, reason: sent.reason, gasUsed: sent.gasUsed.toString() },
    tripped: trip.tripped,
    tripTx: trip.tx,
    afterTrip: { spendable: after.spendable, blockedBy: after.blockedBy, chainReason: afterReason },
  };
}

export async function freezeGrowth(rt: Runtime, root: Delegation, branches: { name: string; chain: Delegation[]; signer: string }[], probeUrls: Record<string, string>) {
  const { org, journal } = rt;
  const guardian = org.signer("guardian");
  const call = breakerCalls.tripDelegation(org.ctx, org.treasury, delegationHash(root), "CFO: Freeze Growth");
  const sent = await rt.tx.send(guardian, call);
  journal.add({ step: "Freeze Growth (one tx)", actor: "cfo", kind: "chain", ms: sent.ms, status: sent.ok ? "sequenced" : "reverted", note: "guardian trips the root grant; the whole subtree stops", tx: [sent.hash] });
  journal.alert({ level: "critical", agent: "growth", message: "Growth's budget and every delegation under it are frozen.", tx: sent.hash });

  const probes: { name: string; spendable: boolean; blockedBy?: string }[] = [];
  for (const b of branches) {
    const budget = await rt.sdk.getBudget(org.ctx, b.chain);
    probes.push({ name: b.name, spendable: budget.spendable, blockedBy: budget.blockedBy });
    journal.add({ step: `${b.name} after the freeze`, actor: "cfo", kind: "policy", ms: 0, status: budget.spendable ? "STILL SPENDABLE" : "blocked", note: budget.blockedBy });
  }

  // Agents that ignore their runtime and ask the facilitator anyway: its on-chain simulation refuses each one.
  const facilitator: { name: string; isValid?: boolean; reason?: string }[] = [];
  for (const b of branches) {
    const url = probeUrls[b.name];
    if (!url) continue;
    const q = await rt.sdk.quote(org.ctx, url);
    if (!q.ok) continue;
    const { payment } = await createErc7710Payment({
      requirements: q.requirement,
      parentChain: b.chain,
      leafSigner: org.signer(b.signer as Role) as Parameters<typeof createErc7710Payment>[0]["leafSigner"],
      deployment: org.ctx.dep,
      realm: org.treasury,
      argsByEnforcer: { [org.ctx.dep.VerifiedPayeeEnforcer]: caveatArgs.erc8004AgentId(BigInt(q.requirement.extra?.erc8004AgentId as string)) },
    });
    const v = (await fetch(`${org.facilitatorUrl}/verify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ x402Version: 2, paymentPayload: payment, paymentRequirements: q.requirement }),
    }).then((r) => r.json())) as { isValid?: boolean; invalidReason?: string; invalidMessage?: string };
    const reason = v.invalidMessage ?? v.invalidReason;
    facilitator.push({ name: b.name, isValid: v.isValid, reason });
    journal.add({ step: `${b.name} pays anyway (facilitator /verify)`, actor: "red-team", kind: "policy", ms: 0, status: v.isValid ? "ACCEPTED" : "refused", note: reason });
  }
  return { tx: sent.hash as Hex, ok: sent.ok, probes, facilitator };
}
