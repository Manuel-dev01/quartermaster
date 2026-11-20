/**
 * Budget trees for the cases (fresh per case, so cases never share spend or breaker state), and the building blocks
 * of a "compromised agent" attack: the agent ignores our software and calls `redeemDelegations` on its own chain.
 */
import { bytesToHex, encodeFunctionData, type Address, type Hex } from "viem";
import { randomBytes } from "node:crypto";
import { grantRoot, redelegate, type DelegateSigner } from "@quartermaster/sdk";
import {
  SINGLE_DEFAULT_MODE,
  TUSD8,
  caveatArgs,
  delegationHash,
  delegationManagerAbi,
  encodePermissionContext,
  transferExecution,
  withCaveatArgs,
  type Delegation,
} from "@quartermaster/x402-aevum";
import type { Target } from "./env";

export const nowS = () => BigInt(Math.floor(Date.now() / 1000));
const salt = () => BigInt(bytesToHex(randomBytes(16)));

export interface TreeSpec {
  rootCap: bigint;
  rootExpiresAt?: bigint;
  midCap: bigint;
  midExpiresAt?: bigint;
}

export interface Tree {
  root: Delegation;
  /** Growth → Research. */
  mid: Delegation;
  /** Research's authority, leaf-most first: [mid, root]. */
  researchChain: Delegation[];
}

/** treasury ─root→ Growth ─mid→ Research. Signed off chain (free, instant). */
export async function buildTree(t: Target, s: TreeSpec): Promise<Tree> {
  const root = await grantRoot(t.ctx, {
    treasury: t.treasury,
    owner: t.agents.cfo,
    delegate: t.agents.growth.address,
    cap: s.rootCap,
    expiresAt: s.rootExpiresAt ?? nowS() + 7n * 86_400n,
    salt: salt(),
  });
  const mid = await redelegate(t.ctx, {
    parent: root,
    signer: t.agents.growth,
    delegate: t.agents.research.address,
    cap: s.midCap,
    expiresAt: s.midExpiresAt ?? nowS() + 86_400n,
    realm: t.treasury,
    salt: salt(),
  });
  return { root, mid, researchChain: [mid, root] };
}

/** Research (or any delegate) hands a narrower slice to a sub-agent. */
export async function subGrant(
  t: Target,
  parentChain: Delegation[],
  signer: DelegateSigner,
  delegate: Address,
  o: { cap: bigint; expiresAt?: bigint; period?: { amount: bigint; periodSeconds: bigint; start?: bigint } },
): Promise<Delegation[]> {
  const link = await redelegate(t.ctx, {
    parent: parentChain[0]!,
    signer,
    delegate,
    cap: o.cap,
    expiresAt: o.expiresAt ?? nowS() + 86_400n,
    realm: t.treasury,
    period: o.period,
    salt: salt(),
  });
  return [link, ...parentChain];
}

/**
 * Calldata for `redeemDelegations([chain], [single/default], [tUSD8.transfer(to, amount)])`, sent by the chain's
 * delegate itself. `agentId` is what the attacker claims for the root's ERC-8004 VerifiedPayee caveat.
 */
export function redeemCalldata(t: Target, chain: Delegation[], to: Address, amount: bigint, agentId: bigint): Hex {
  const withArgs = withCaveatArgs(chain, { [t.ctx.dep.VerifiedPayeeEnforcer]: caveatArgs.erc8004AgentId(agentId) });
  return encodeFunctionData({
    abi: delegationManagerAbi,
    functionName: "redeemDelegations",
    args: [[encodePermissionContext(withArgs)], [SINGLE_DEFAULT_MODE], [transferExecution(TUSD8.address, to, amount)]],
  });
}

export const hashes = (chain: Delegation[]) => chain.map((d) => delegationHash(d));

/** Gas for a forced (reverting) redemption: comfortably above a 3–4 link redemption (~630k on Aevum). */
export const FORCED_GAS = 900_000n;
