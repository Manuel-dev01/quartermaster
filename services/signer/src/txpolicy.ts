/**
 * Narrow transaction signing (`POST /sign-tx`). Operational keys (the guardian, the gateway's ops relayer) need to send
 * a few specific transactions; a raw-hash signer could sign *any* transaction, so they never get one. Instead each key
 * may have a `TxPolicy`: the exact contracts it may call, the 4-byte functions on each, a value ceiling (0 by default),
 * and gas / gas-price ceilings. Anything else is refused in plain language before a signature exists.
 *
 * Presets (resolved against deployments/<chain>.json):
 *   guardian  BreakerRegistry: tripDelegation, quarantineAgent, tripRealm
 *   ops       EntryPoint v0.7: handleOps; EngagementEscrow: fund, release, refund
 *   issuer    KernelDelegationManager: disableDelegation (the sandbox issuer revoking its own sessions)
 */
import { getAddress, isAddress, isAddressEqual, parseAbi, toFunctionSelector, type AbiFunction, type AbiItem, type Address, type Hex } from "viem";
import { z } from "zod";

export const ENTRY_POINT_V07: Address = "0x0000000071727De22E5E9d8BAf0edAc6f37da032";

export interface TxAllow {
  to: Address;
  /** 4-byte selectors, lowercase 0x-hex. */
  selectors: Hex[];
  /** Optional names for messages. */
  label?: string;
}

export interface TxPolicy {
  allow: TxAllow[];
  maxGas: bigint;
  maxGasPrice: bigint;
  maxValue: bigint;
}

export type TxRefusalCode =
  | "tx-not-allowed"
  | "wrong-chain"
  | "tx-not-legacy"
  | "tx-target-not-allowed"
  | "tx-selector-not-allowed"
  | "tx-value-not-allowed"
  | "tx-gas-too-high"
  | "tx-gas-price-too-high";

export interface LegacyTxRequest {
  chainId: number;
  nonce: number;
  gasPrice: bigint;
  gas: bigint;
  to: Address;
  value: bigint;
  data: Hex;
}

export type TxVerdict = { ok: true; tx: LegacyTxRequest; selector: Hex; target: string } | { ok: false; code: TxRefusalCode | "bad-request"; reason: string };

/** Function signatures the presets and named selectors know. */
const KNOWN = parseAbi([
  "function tripDelegation(address realm, bytes32 delegationHash, string reason)",
  "function quarantineAgent(address realm, address agent, string reason)",
  "function tripRealm(address realm, string reason)",
  "function handleOps((address sender, uint256 nonce, bytes initCode, bytes callData, bytes32 accountGasLimits, uint256 preVerificationGas, bytes32 gasFees, bytes paymasterAndData, bytes signature)[] ops, address beneficiary)",
  "struct Terms { address buyer; address payee; uint256 providerAgentId; uint128 amount; uint40 deadline; address validator; bytes32 requestHash; uint8 minResponse; bytes32 salt; }",
  "function fund(Terms t, uint256 validAfter, uint256 validBefore, bytes signature)",
  "function release(bytes32 id)",
  "function refund(bytes32 id)",
  "function disableDelegation((address delegate, address delegator, bytes32 authority, (address enforcer, bytes terms, bytes args)[] caveats, uint256 salt, bytes signature) delegation)",
]);

/** A known function name (e.g. "quarantineAgent") or a 0x 4-byte selector → the selector. */
export function selectorOf(nameOrSelector: string): Hex {
  if (/^0x[0-9a-fA-F]{8}$/.test(nameOrSelector)) return nameOrSelector.toLowerCase() as Hex;
  const item = (KNOWN as readonly AbiItem[]).find((i): i is AbiFunction => i.type === "function" && i.name === nameOrSelector);
  if (!item) throw new Error(`Unknown function "${nameOrSelector}" in a tx policy; give its 4-byte selector instead.`);
  return toFunctionSelector(item).toLowerCase() as Hex;
}

const GWEI = 1_000_000_000n;

/** Resolve a deployment name ("BreakerRegistry", "EngagementEscrow", "EntryPoint") or an address. */
function targetOf(nameOrAddress: string, deployments: Record<string, unknown>): Address {
  if (isAddress(nameOrAddress, { strict: false })) return getAddress(nameOrAddress);
  if (nameOrAddress === "EntryPoint") return ENTRY_POINT_V07;
  const v = deployments[nameOrAddress];
  if (typeof v !== "string" || !isAddress(v, { strict: false })) throw new Error(`deployments has no ${nameOrAddress} for a tx policy.`);
  return getAddress(v);
}

export const TX_PRESETS = {
  guardian: { allow: [{ to: "BreakerRegistry", selectors: ["tripDelegation", "quarantineAgent", "tripRealm"] }], maxGas: "300000", maxGasPriceGwei: "100", maxValue: "0" },
  ops: {
    allow: [
      { to: "EntryPoint", selectors: ["handleOps"] },
      { to: "EngagementEscrow", selectors: ["fund", "release", "refund"] },
    ],
    maxGas: "2000000",
    maxGasPriceGwei: "100",
    maxValue: "0",
  },
  issuer: { allow: [{ to: "KernelDelegationManager", selectors: ["disableDelegation"] }], maxGas: "200000", maxGasPriceGwei: "100", maxValue: "0" },
} as const;
export type TxPreset = keyof typeof TX_PRESETS;

const rawTxPolicy = z.union([
  z.enum(["guardian", "ops", "issuer"]),
  z.object({
    allow: z.array(z.object({ to: z.string(), selectors: z.array(z.string()).min(1) })).min(1),
    maxGas: z.union([z.string(), z.number()]).optional(),
    maxGasPriceGwei: z.union([z.string(), z.number()]).optional(),
    maxValue: z.union([z.string(), z.number()]).optional(),
  }),
]);

/** `"guardian"`, `"ops"`, `"issuer"` or `{allow:[{to, selectors}], maxGas?, maxGasPriceGwei?, maxValue?}` → a TxPolicy. */
export function parseTxPolicy(raw: unknown, deployments: Record<string, unknown>): TxPolicy {
  const p = rawTxPolicy.parse(raw);
  const o = typeof p === "string" ? TX_PRESETS[p] : p;
  return {
    allow: o.allow.map((a) => ({ to: targetOf(a.to, deployments), selectors: a.selectors.map(selectorOf), label: isAddress(a.to, { strict: false }) ? undefined : a.to })),
    maxGas: BigInt(String(o.maxGas ?? 1_000_000)),
    maxGasPrice: BigInt(String(o.maxGasPriceGwei ?? 100)) * GWEI,
    maxValue: BigInt(String(o.maxValue ?? 0)),
  };
}

const uint = z.union([z.string().regex(/^\d+$/), z.number().int().nonnegative()]).transform((v) => BigInt(v));
export const txRequestSchema = z.object({
  type: z.literal("legacy").optional(),
  chainId: z.number().int().positive(),
  nonce: z.number().int().nonnegative(),
  gasPrice: uint,
  gas: uint,
  to: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
  value: uint.optional(),
  data: z.string().regex(/^0x([0-9a-fA-F]{2})*$/).optional(),
});

const gwei = (v: bigint) => `${Number(v) / 1e9} gwei`;

/** Decide whether `raw` (a legacy tx request) may be signed by a key with `policy` on chain `chainId`. */
export function checkTx(policy: TxPolicy | undefined, chainId: number, raw: unknown): TxVerdict {
  if (raw && typeof raw === "object" && "type" in raw && (raw as { type?: unknown }).type !== undefined && (raw as { type?: unknown }).type !== "legacy")
    return { ok: false, code: "tx-not-legacy", reason: "Only legacy (type-0) transactions are signed here; Aevum takes legacy txs." };
  const p = txRequestSchema.safeParse(raw);
  if (!p.success) return { ok: false, code: "bad-request", reason: "Send {agent, tx: {chainId, nonce, gasPrice, gas, to, value, data}} with integers as decimal strings." };
  const t = p.data;
  const tx: LegacyTxRequest = { chainId: t.chainId, nonce: t.nonce, gasPrice: t.gasPrice, gas: t.gas, to: getAddress(t.to), value: t.value ?? 0n, data: (t.data ?? "0x") as Hex };
  if (!policy) return { ok: false, code: "tx-not-allowed", reason: "This key isn't allowed to sign transactions." };
  if (tx.chainId !== chainId) return { ok: false, code: "wrong-chain", reason: `This signer only signs for chain ${chainId}, not ${tx.chainId}.` };
  const rule = policy.allow.find((a) => isAddressEqual(a.to, tx.to));
  if (!rule) return { ok: false, code: "tx-target-not-allowed", reason: `This key may not call ${tx.to}; it may only call ${policy.allow.map((a) => a.label ?? a.to).join(", ")}.` };
  const name = rule.label ?? rule.to;
  const selector = (tx.data.length >= 10 ? tx.data.slice(0, 10).toLowerCase() : "0x") as Hex;
  if (!rule.selectors.includes(selector))
    return { ok: false, code: "tx-selector-not-allowed", reason: selector === "0x" ? `A call to ${name} must name a function; plain transfers aren't allowed.` : `This key may not call function ${selector} on ${name}.` };
  if (tx.value > policy.maxValue) return { ok: false, code: "tx-value-not-allowed", reason: policy.maxValue === 0n ? "This key may not send native value." : `The value (${tx.value} wei) is above this key's limit (${policy.maxValue} wei).` };
  if (tx.gas > policy.maxGas) return { ok: false, code: "tx-gas-too-high", reason: `The gas limit (${tx.gas}) is above this key's cap (${policy.maxGas}).` };
  if (tx.gasPrice > policy.maxGasPrice) return { ok: false, code: "tx-gas-price-too-high", reason: `The gas price (${gwei(tx.gasPrice)}) is above this key's cap (${gwei(policy.maxGasPrice)}).` };
  return { ok: true, tx, selector, target: name };
}
