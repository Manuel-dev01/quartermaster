/**
 * The soak's root grant(s): treasury → soak lead (tree) or treasury → each agent (flat), signed once off-chain by the treasury owner (qm-cfo via `castSigner`,
 * scripts/bootstrap.ts). tUSD8 transfers only, a lifetime cap, a daily period limit, an expiry, the treasury's breaker
 * and the ERC-8004 verified-payee rule. A signed delegation isn't a bearer secret: only its delegate can use it.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { concat, getAddress, isAddressEqual, keccak256, type Address, type Hex } from "viem";
import { describeDelegation, grantRoot, type DelegateSigner, type PayeePolicy, type QmContext } from "@quartermaster/sdk";
import { ROOT_AUTHORITY, delegationHash, type Delegation } from "@quartermaster/x402-aevum";

export const SOAK_DEFAULTS = {
  cap: 150_000n, // 0.15 tUSD8 in total: 1,050 ticks at 0.0001 is 0.105
  perDay: 120_000n, // 0.12 tUSD8 per day on chain; the runner pauses at 95 % of it
  expiresAt: BigInt(Date.UTC(2026, 11, 15, 23, 59, 59) / 1000), // through Demo Day
  payeePolicy: { minScore: 80, minCount: 1n, maxAge: 0 } satisfies PayeePolicy,
};

export interface SoakRootInput {
  treasury: Address;
  owner: DelegateSigner;
  /** The root's delegate: the soak lead (tree) or one paying agent (flat). */
  delegate: Address;
  cap: bigint;
  perDay: bigint;
  expiresAt: bigint;
  payeePolicy: PayeePolicy;
}

export async function grantSoakRoot(ctx: QmContext, i: SoakRootInput): Promise<Delegation> {
  if (i.perDay > i.cap) throw new Error("The daily limit can't be above the lifetime cap.");
  if (i.expiresAt <= BigInt(Math.floor(Date.now() / 1000))) throw new Error("The expiry is in the past.");
  return grantRoot(ctx, {
    treasury: i.treasury,
    owner: i.owner,
    delegate: i.delegate,
    cap: i.cap,
    expiresAt: i.expiresAt,
    payeePolicy: i.payeePolicy,
    period: { amount: i.perDay, periodSeconds: 86_400n },
  });
}

export interface DelegationJson {
  delegate: string;
  delegator: string;
  authority: string;
  caveats: { enforcer: string; terms: string; args: string }[];
  salt: string;
  signature: string;
}

export const delegationToJson = (d: Delegation): DelegationJson => ({
  delegate: d.delegate,
  delegator: d.delegator,
  authority: d.authority,
  caveats: d.caveats.map((c) => ({ enforcer: c.enforcer, terms: c.terms, args: c.args })),
  salt: d.salt.toString(),
  signature: d.signature,
});

export function delegationFromJson(j: unknown): Delegation {
  const o = j as DelegationJson;
  if (!o || typeof o !== "object" || !Array.isArray(o.caveats)) throw new Error("That isn't a delegation.");
  return {
    delegate: getAddress(o.delegate),
    delegator: getAddress(o.delegator),
    authority: o.authority as Hex,
    caveats: o.caveats.map((c) => ({ enforcer: getAddress(c.enforcer), terms: c.terms as Hex, args: (c.args ?? "0x") as Hex })),
    salt: BigInt(o.salt),
    signature: o.signature as Hex,
  };
}

/**
 * Two shapes, chosen at bootstrap:
 *   tree  treasury → soak lead (one root); the lead signs each agent's link in the signer. Payments carry 3 links
 *         (leaf, agent link, root), like G2 and the org chart.
 *   flat  treasury → each agent directly (one root per agent, cap and daily limit split evenly). Payments carry 2
 *         links (leaf, root): less calldata and fewer enforcer calls per redemption, so less gas.
 */
export type SoakMode = "tree" | "flat";

export interface RootFile {
  chainId: number;
  mode: SoakMode;
  treasury: Address;
  /** tree: the root's delegate. */
  lead?: Address;
  roots: Delegation[];
  /** The run id: the root's hash (tree) or keccak of the roots' hashes (flat). */
  hash: Hex;
  createdAt: string;
}

export function runHash(mode: SoakMode, roots: Delegation[]): Hex {
  if (!roots.length) throw new Error("No root grants.");
  return mode === "tree" ? delegationHash(roots[0]!) : keccak256(concat(roots.map((r) => delegationHash(r))));
}

export function writeRootFile(path: string, ctx: QmContext, mode: SoakMode, roots: Delegation[]) {
  if (mode === "tree" && roots.length !== 1) throw new Error("A tree soak has exactly one root (treasury → lead).");
  mkdirSync(dirname(path), { recursive: true });
  const out = {
    kind: "quartermaster-soak-root",
    chainId: ctx.chainId,
    mode,
    treasury: roots[0]!.delegator,
    ...(mode === "tree" ? { lead: roots[0]!.delegate } : {}),
    hash: runHash(mode, roots),
    roots: roots.map((d) => ({ hash: delegationHash(d), delegate: d.delegate, plain: describeDelegation(ctx, d), delegation: delegationToJson(d) })),
    createdAt: new Date().toISOString(),
  };
  writeFileSync(path, JSON.stringify(out, null, 2) + "\n");
  return out;
}

export function readRootFile(path: string): RootFile {
  let j: Record<string, unknown>;
  try {
    j = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error(`There's no soak root grant at ${path}. Run the bootstrap first (pnpm --filter @quartermaster/soak bootstrap).`);
  }
  const mode: SoakMode = j.mode === "flat" ? "flat" : "tree";
  const list = Array.isArray(j.roots) ? (j.roots as { delegation: unknown }[]) : [];
  const roots = list.map((r) => delegationFromJson(r.delegation));
  if (!roots.length) throw new Error(`${path} has no root grants.`);
  const treasury = roots[0]!.delegator;
  if (roots.some((r) => !isAddressEqual(r.delegator, treasury))) throw new Error(`${path} mixes roots from different treasuries.`);
  if (roots.some((r) => r.authority.toLowerCase() !== ROOT_AUTHORITY.toLowerCase())) throw new Error(`${path} holds a delegation that isn't a root grant.`);
  if (mode === "tree" && roots.length !== 1) throw new Error(`${path}: a tree soak has exactly one root.`);
  const hash = runHash(mode, roots);
  if (typeof j.hash === "string" && j.hash.toLowerCase() !== hash.toLowerCase()) throw new Error(`${path} is inconsistent: its hash doesn't match its roots.`);
  return { chainId: Number(j.chainId), mode, treasury, ...(mode === "tree" ? { lead: roots[0]!.delegate } : {}), roots, hash, createdAt: String(j.createdAt ?? "") };
}
