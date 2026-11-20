/**
 * MetaMask Delegation Framework (ERC-7710) structs as used on Aevum: encoding of the x402 `erc7710`
 * permission context, delegation hashes, EIP-712 signing, caveat-term builders for our deployed
 * enforcers, and the OpenZeppelin-compatible payee Merkle tree used by VerifiedPayeeEnforcer.
 */
import {
  concat,
  decodeAbiParameters,
  encodeAbiParameters,
  encodeFunctionData,
  encodePacked,
  getAddress,
  hashTypedData,
  keccak256,
  toHex,
  type Address,
  type Hex,
  type LocalAccount,
} from "viem";
import { z } from "zod";
import { delegationArrayParams, tusd8Abi } from "./abi";
import { DELEGATION_MANAGER_DOMAIN, ROOT_AUTHORITY } from "./constants";
import { signAsKernelV31, type RawHashSigner } from "./kernel";
import { addressSchema } from "./schemas";

export interface Caveat {
  enforcer: Address;
  terms: Hex;
  /** Redeemer-supplied and unsigned (not part of the delegation hash). */
  args: Hex;
}

export interface Delegation {
  delegate: Address;
  delegator: Address;
  authority: Hex;
  caveats: Caveat[];
  salt: bigint;
  signature: Hex;
}

// ------------------------------------------------------------------ deployment

/** `deployments/<chainId>.json` as written by the contracts workstream. */
export const deploymentSchema = z.looseObject({
  chainId: z.number().int(),
  KernelDelegationManager: addressSchema,
  AllowedTargetsEnforcer: addressSchema,
  AllowedMethodsEnforcer: addressSchema,
  ValueLteEnforcer: addressSchema,
  ERC20TransferAmountEnforcer: addressSchema,
  ERC20PeriodTransferEnforcer: addressSchema,
  TimestampEnforcer: addressSchema,
  LimitedCallsEnforcer: addressSchema,
  RedeemerEnforcer: addressSchema,
  BreakerRegistry: addressSchema,
  CircuitBreakerEnforcer: addressSchema,
  PurposeTagEnforcer: addressSchema,
  VerifiedPayeeEnforcer: addressSchema,
  tUSD8: addressSchema,
});
export type Deployment = z.infer<typeof deploymentSchema>;

export function parseDeployment(json: unknown): Deployment {
  return deploymentSchema.parse(json);
}

// ------------------------------------------------------------------ encoding

type AbiDelegation = {
  delegate: Address;
  delegator: Address;
  authority: Hex;
  caveats: readonly { enforcer: Address; terms: Hex; args: Hex }[];
  salt: bigint;
  signature: Hex;
};

/** The x402 `erc7710` permission context: `abi.encode(Delegation[])`, leaf first, root last. */
export function encodePermissionContext(chain: readonly Delegation[]): Hex {
  return encodeAbiParameters(delegationArrayParams, [chain.map((d) => ({ ...d, caveats: d.caveats.map((c) => ({ ...c })) }))]);
}

export function decodePermissionContext(ctx: Hex): Delegation[] {
  const [arr] = decodeAbiParameters(delegationArrayParams, ctx) as unknown as [readonly AbiDelegation[]];
  return arr.map((d) => ({
    delegate: getAddress(d.delegate),
    delegator: getAddress(d.delegator),
    authority: d.authority,
    caveats: d.caveats.map((c) => ({ enforcer: getAddress(c.enforcer), terms: c.terms, args: c.args })),
    salt: d.salt,
    signature: d.signature,
  }));
}

// ------------------------------------------------------------------ hashing / signing

const DELEGATION_TYPEHASH = keccak256(
  toHex("Delegation(address delegate,address delegator,bytes32 authority,Caveat[] caveats,uint256 salt)Caveat(address enforcer,bytes terms)"),
);
const CAVEAT_TYPEHASH = keccak256(toHex("Caveat(address enforcer,bytes terms)"));

/** Same as `DelegationManager.getDelegationHash` (EncoderLib): args and signature are excluded. */
export function delegationHash(d: Pick<Delegation, "delegate" | "delegator" | "authority" | "caveats" | "salt">): Hex {
  const caveatHashes = d.caveats.map((c) =>
    keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "address" }, { type: "bytes32" }], [CAVEAT_TYPEHASH, c.enforcer, keccak256(c.terms)])),
  );
  const caveatsHash = keccak256(caveatHashes.length ? concat(caveatHashes) : "0x");
  return keccak256(
    encodeAbiParameters(
      [{ type: "bytes32" }, { type: "address" }, { type: "address" }, { type: "bytes32" }, { type: "bytes32" }, { type: "uint256" }],
      [DELEGATION_TYPEHASH, d.delegate, d.delegator, d.authority, caveatsHash, d.salt],
    ),
  );
}

const delegationTypes = {
  Delegation: [
    { name: "delegate", type: "address" },
    { name: "delegator", type: "address" },
    { name: "authority", type: "bytes32" },
    { name: "caveats", type: "Caveat[]" },
    { name: "salt", type: "uint256" },
  ],
  Caveat: [
    { name: "enforcer", type: "address" },
    { name: "terms", type: "bytes" },
  ],
} as const;

export function delegationTypedData(
  d: Pick<Delegation, "delegate" | "delegator" | "authority" | "caveats" | "salt">,
  chainId: number,
  delegationManager: Address,
) {
  return {
    domain: { ...DELEGATION_MANAGER_DOMAIN, chainId, verifyingContract: delegationManager },
    types: delegationTypes,
    primaryType: "Delegation" as const,
    message: {
      delegate: d.delegate,
      delegator: d.delegator,
      authority: d.authority,
      caveats: d.caveats.map((c) => ({ enforcer: c.enforcer, terms: c.terms })),
      salt: d.salt,
    },
  };
}

/** The EIP-712 digest a delegator signs (what `isValidSignature` / ECDSA recovery sees). */
export function delegationDigest(d: Pick<Delegation, "delegate" | "delegator" | "authority" | "caveats" | "salt">, chainId: number, dm: Address): Hex {
  return hashTypedData(delegationTypedData(d, chainId, dm));
}

export type UnsignedDelegation = Omit<Delegation, "signature">;

/** Sign a delegation whose delegator is an EOA. */
export async function signDelegationEoa(
  account: Pick<LocalAccount, "address" | "signTypedData">,
  d: UnsignedDelegation,
  chainId: number,
  delegationManager: Address,
): Promise<Delegation> {
  if (getAddress(account.address) !== getAddress(d.delegator)) throw new Error("The signer is not this delegation's delegator.");
  const signature = await account.signTypedData(delegationTypedData(d, chainId, delegationManager));
  return { ...d, signature };
}

/** Sign a delegation whose delegator is a Kernel v3.1 account, with its ECDSA root owner. */
export async function signDelegationKernel(owner: RawHashSigner, d: UnsignedDelegation, chainId: number, delegationManager: Address): Promise<Delegation> {
  const signature = await signAsKernelV31(owner, d.delegator, chainId, delegationDigest(d, chainId, delegationManager));
  return { ...d, signature };
}

// ------------------------------------------------------------------ caveats (terms formats of our deployed enforcers)

export const TRANSFER_SELECTOR: Hex = "0xa9059cbb";

export const caveats = {
  allowedTargets: (enforcer: Address, targets: Address[]): Caveat => ({ enforcer, terms: concat(targets), args: "0x" }),
  allowedMethods: (enforcer: Address, selectors: Hex[]): Caveat => ({ enforcer, terms: concat(selectors), args: "0x" }),
  valueLte: (enforcer: Address, max: bigint): Caveat => ({ enforcer, terms: encodeAbiParameters([{ type: "uint256" }], [max]), args: "0x" }),
  erc20TransferAmount: (enforcer: Address, token: Address, cap: bigint): Caveat => ({
    enforcer,
    terms: encodePacked(["address", "uint256"], [token, cap]),
    args: "0x",
  }),
  timestamp: (enforcer: Address, afterThreshold: bigint, beforeThreshold: bigint): Caveat => ({
    enforcer,
    terms: encodePacked(["uint128", "uint128"], [afterThreshold, beforeThreshold]),
    args: "0x",
  }),
  limitedCalls: (enforcer: Address, limit: bigint): Caveat => ({ enforcer, terms: encodeAbiParameters([{ type: "uint256" }], [limit]), args: "0x" }),
  redeemer: (enforcer: Address, redeemers: Address[]): Caveat => ({ enforcer, terms: concat(redeemers), args: "0x" }),
  /** Required purpose (32 bytes), or any non-zero purpose when omitted. The redeemer supplies it as args. */
  purposeTag: (enforcer: Address, purpose?: Hex): Caveat => ({ enforcer, terms: purpose ?? "0x", args: purpose ?? "0x" }),
  circuitBreaker: (enforcer: Address, realm: Address): Caveat => ({ enforcer, terms: realm.toLowerCase() as Hex, args: "0x" }),
  verifiedPayeeMerkle: (enforcer: Address, merkleRoot: Hex): Caveat => ({
    enforcer,
    terms: encodeAbiParameters(
      [{ type: "uint8" }, { type: "address" }, { type: "bytes32" }, { type: "uint8" }, { type: "uint64" }, { type: "uint40" }],
      [2, "0x0000000000000000000000000000000000000000", merkleRoot, 0, 0n, 0],
    ),
    args: "0x",
  }),
  verifiedPayeeErc8004: (enforcer: Address, registry: Address, minScore: number, minCount: bigint, maxAge: number): Caveat => ({
    enforcer,
    terms: encodeAbiParameters(
      [{ type: "uint8" }, { type: "address" }, { type: "bytes32" }, { type: "uint8" }, { type: "uint64" }, { type: "uint40" }],
      [1, registry, `0x${"00".repeat(32)}`, minScore, minCount, maxAge],
    ),
    args: "0x",
  }),
};

/** Redeemer args for the enforcers that take them. */
export const caveatArgs = {
  purposeTag: (purpose: Hex): Hex => encodeAbiParameters([{ type: "bytes32" }], [purpose]),
  merkleProof: (proof: Hex[]): Hex => encodeAbiParameters([{ type: "bytes32[]" }], [proof]),
  erc8004AgentId: (agentId: bigint): Hex => encodeAbiParameters([{ type: "uint256" }], [agentId]),
};

/**
 * Set the redeemer-supplied args on every caveat of `chain` whose enforcer is a key of `argsByEnforcer`
 * (like QMBase._withArgs). Args aren't signed, so this never invalidates a signature.
 */
export function withCaveatArgs(chain: readonly Delegation[], argsByEnforcer: Record<string, Hex>): Delegation[] {
  const map = new Map(Object.entries(argsByEnforcer).map(([k, v]) => [k.toLowerCase(), v]));
  return chain.map((d) => ({
    ...d,
    caveats: d.caveats.map((c) => {
      const a = map.get(c.enforcer.toLowerCase());
      return a === undefined ? { ...c } : { ...c, args: a };
    }),
  }));
}

// ------------------------------------------------------------------ execution

/** ERC-7579 single-call execution data: `abi.encodePacked(target, value, callData)`. */
export function singleExecution(target: Address, value: bigint, callData: Hex): Hex {
  return encodePacked(["address", "uint256", "bytes"], [target, value, callData]);
}

/** The only execution the facilitator ever redeems: `asset.transfer(payTo, amount)`. */
export function transferExecution(asset: Address, payTo: Address, amount: bigint): Hex {
  return singleExecution(asset, 0n, encodeFunctionData({ abi: tusd8Abi, functionName: "transfer", args: [payTo, amount] }));
}

export function isRootAuthority(authority: Hex): boolean {
  return authority.toLowerCase() === ROOT_AUTHORITY;
}

// ------------------------------------------------------------------ payee allowlist Merkle tree (OpenZeppelin MerkleProof-compatible)

/** OpenZeppelin StandardMerkleTree leaf for an address: keccak256(bytes.concat(keccak256(abi.encode(addr)))). */
export function payeeLeaf(payee: Address): Hex {
  return keccak256(keccak256(encodeAbiParameters([{ type: "address" }], [payee])));
}

const hashPair = (a: Hex, b: Hex): Hex => (BigInt(a) < BigInt(b) ? keccak256(concat([a, b])) : keccak256(concat([b, a])));

/** A sorted-pair Merkle tree over payee leaves; `MerkleProof.verify` accepts its proofs. */
export function payeeMerkleTree(payees: Address[]): { root: Hex; proof: (payee: Address) => Hex[] } {
  if (payees.length === 0) throw new Error("A payee allowlist needs at least one payee.");
  const leaves = [...new Set(payees.map((p) => payeeLeaf(getAddress(p))))].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1));
  const layers: Hex[][] = [leaves];
  while (layers[layers.length - 1]!.length > 1) {
    const prev = layers[layers.length - 1]!;
    const next: Hex[] = [];
    for (let i = 0; i < prev.length; i += 2) next.push(i + 1 < prev.length ? hashPair(prev[i]!, prev[i + 1]!) : prev[i]!);
    layers.push(next);
  }
  return {
    root: layers[layers.length - 1]![0]!,
    proof(payee: Address): Hex[] {
      let idx = leaves.indexOf(payeeLeaf(getAddress(payee)));
      if (idx < 0) throw new Error(`${payee} is not in the payee allowlist.`);
      const proof: Hex[] = [];
      for (let l = 0; l < layers.length - 1; l++) {
        const layer = layers[l]!;
        const sib = idx % 2 === 0 ? idx + 1 : idx - 1;
        if (sib < layer.length) proof.push(layer[sib]!);
        idx = Math.floor(idx / 2);
      }
      return proof;
    },
  };
}
