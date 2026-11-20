/**
 * Preflight for the showcase. On the local fork (440050) it fixes what it can with anvil cheats (gas for the agent
 * keys, tUSD8 for the treasury, the Translator key as operator of agent 3, the guardian); on Aevum it only reads and
 * lists what the lead has to do (it never broadcasts setup).
 */
import { execFileSync } from "node:child_process";
import { encodeFunctionData, erc20Abi, formatEther, formatUnits, getAddress, parseAbi, type Address, type Hex } from "viem";
import { breakerRegistryAbi, canFileValidation, identityOperatorAbi } from "@quartermaster/sdk";
import { TUSD8 } from "@quartermaster/x402-aevum";
import type { Org, Role } from "../runtime/org.js";

const GAS_ROLES: Role[] = ["growth", "research", "translator", "guardian", "validator"];

export interface Preflight {
  ok: boolean;
  problems: string[];
  fixed: string[];
  treasuryTusd8: bigint;
}

async function anvil(org: Org, method: string, params: unknown[]) {
  return org.ctx.client.request({ method: method as never, params: params as never });
}

async function sendAs(org: Org, from: Address, to: Address, data: Hex) {
  await anvil(org, "anvil_impersonateAccount", [from]);
  await anvil(org, "anvil_setBalance", [from, "0x56BC75E2D63100000"]);
  const hash = (await anvil(org, "eth_sendTransaction", [{ from, to, data }])) as Hex;
  await org.ctx.client.waitForTransactionReceipt({ hash });
  await anvil(org, "anvil_stopImpersonatingAccount", [from]);
  return hash;
}

export async function preflight(org: Org, needTusd8: bigint): Promise<Preflight> {
  const fork = org.ctx.chainId === 440050;
  const c = org.ctx.client;
  const problems: string[] = [];
  const fixed: string[] = [];

  const [fac, ven] = await Promise.all([
    fetch(`${org.facilitatorUrl}/health`).then((r) => r.json() as Promise<{ network?: string }>).catch(() => undefined),
    fetch(`${org.vendorsUrl}/health`).then((r) => r.ok).catch(() => false),
  ]);
  if (!fac) problems.push(`The facilitator isn't reachable at ${org.facilitatorUrl}.`);
  else if (fac.network !== `eip155:${org.ctx.chainId}`) problems.push(`The facilitator at ${org.facilitatorUrl} serves ${fac.network}, not eip155:${org.ctx.chainId}.`);
  if (!ven) problems.push(`The vendors service isn't reachable at ${org.vendorsUrl}.`);

  for (const role of GAS_ROLES) {
    const a = org.signer(role).address;
    const bal = await c.getBalance({ address: a });
    if (bal >= 10n ** 15n) continue;
    if (fork) {
      await anvil(org, "anvil_setBalance", [a, "0x8AC7230489E80000"]);
      fixed.push(`gas for ${role} (${a})`);
    } else problems.push(`${role} key ${a} has ${formatEther(bal)} tQDAY; it sends transactions in the showcase and needs about 0.002 tQDAY.`);
  }

  let tusd = await c.readContract({ address: TUSD8.address, abi: erc20Abi, functionName: "balanceOf", args: [org.treasury] });
  if (tusd < needTusd8) {
    if (fork) {
      execFileSync("bash", ["scripts/fork-deal.sh", org.treasury, "10"], { cwd: org.repo, env: { ...process.env, FORK_RPC: rpcUrlOf(org) }, stdio: "ignore" });
      tusd = await c.readContract({ address: TUSD8.address, abi: erc20Abi, functionName: "balanceOf", args: [org.treasury] });
      fixed.push(`treasury topped up to ${formatUnits(tusd, 6)} tUSD8`);
    } else problems.push(`The treasury holds ${formatUnits(tusd, 6)} tUSD8; a run needs about ${formatUnits(needTusd8, 6)}.`);
  }

  const guardian = org.signer("guardian").address;
  const isGuardian = await c.readContract({ address: org.ctx.breakerRegistry, abi: breakerRegistryAbi, functionName: "isGuardian", args: [org.treasury, guardian] });
  if (!isGuardian) {
    if (fork) {
      await sendAs(org, org.treasury, org.ctx.breakerRegistry, encodeFunctionData({ abi: breakerRegistryAbi, functionName: "setGuardian", args: [guardian, true] }));
      fixed.push(`guardian ${guardian} appointed (fork)`);
    } else problems.push(`${guardian} isn't a guardian of the treasury (treasury UserOp: BreakerRegistry.setGuardian).`);
  }

  for (const id of org.policy.hire.hireable) {
    const operator = org.signer("translator").address;
    if (await canFileValidation(org.ctx, id, operator)) continue;
    const owner = getAddress(await c.readContract({ address: org.ctx.identityRegistry, abi: identityOperatorAbi, functionName: "ownerOf", args: [id] }));
    if (fork) {
      await sendAs(org, owner, org.ctx.identityRegistry, encodeFunctionData({ abi: identityOperatorAbi, functionName: "approve", args: [operator, id] }));
      fixed.push(`translator key ${operator} approved as operator of agent ${id} (fork)`);
    } else problems.push(`${operator} can't file validation requests for agent ${id}: the owner ${owner} must run identity.approve(${operator}, ${id}).`);
  }

  const escrowCode = org.ctx.engagementEscrow ? await c.getCode({ address: org.ctx.engagementEscrow }) : undefined;
  if (!escrowCode || escrowCode === "0x") problems.push("EngagementEscrow has no code at the deployed address.");
  const paused = await c
    .readContract({ address: org.ctx.dep.KernelDelegationManager, abi: parseAbi(["function paused() view returns (bool)"]), functionName: "paused" })
    .catch(() => false);
  if (paused) problems.push("The DelegationManager is paused.");
  return { ok: problems.length === 0, problems, fixed, treasuryTusd8: tusd };
}

function rpcUrlOf(org: Org): string {
  return process.env.QM_RPC_URL ?? (org.ctx.client.transport as { url?: string }).url ?? "http://127.0.0.1:8571";
}
