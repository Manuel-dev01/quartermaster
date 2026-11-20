/**
 * Off-chain mirror of the Delegation Framework's EncoderLib hashing, plus readable decoders for the caveat terms of
 * the enforcers we deploy. Used for lineage (hash every link of a redeemed chain) and budgets (caps from terms).
 */
import {
  type Address,
  type Hex,
  concat,
  decodeAbiParameters,
  encodeAbiParameters,
  getAddress,
  hexToBigInt,
  keccak256,
  size,
  slice,
  toHex,
} from "viem";

export const ROOT_AUTHORITY: Hex = "0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff";
export const ANY_DELEGATE: Address = "0x0000000000000000000000000000000000000a11";

export const DELEGATION_TYPEHASH = keccak256(
  toHex(
    "Delegation(address delegate,address delegator,bytes32 authority,Caveat[] caveats,uint256 salt)Caveat(address enforcer,bytes terms)",
  ),
);
export const CAVEAT_TYPEHASH = keccak256(toHex("Caveat(address enforcer,bytes terms)"));

export interface Caveat {
  enforcer: Address;
  terms: Hex;
  args: Hex;
}

export interface Delegation {
  delegate: Address;
  delegator: Address;
  authority: Hex;
  caveats: readonly Caveat[];
  salt: bigint;
  signature: Hex;
}

export function caveatHash(c: Pick<Caveat, "enforcer" | "terms">): Hex {
  return keccak256(
    encodeAbiParameters([{ type: "bytes32" }, { type: "address" }, { type: "bytes32" }], [CAVEAT_TYPEHASH, c.enforcer, keccak256(c.terms)]),
  );
}

/** Same as DelegationManager.getDelegationHash (args and signature are not hashed). */
export function delegationHash(d: Omit<Delegation, "signature"> & { signature?: Hex }): Hex {
  const caveatsHash = keccak256(d.caveats.length ? concat(d.caveats.map(caveatHash)) : "0x");
  return keccak256(
    encodeAbiParameters(
      [{ type: "bytes32" }, { type: "address" }, { type: "address" }, { type: "bytes32" }, { type: "bytes32" }, { type: "uint256" }],
      [DELEGATION_TYPEHASH, d.delegate, d.delegator, d.authority, caveatsHash, d.salt],
    ),
  );
}

/** Enforcer names as they appear in deployments/<chainId>.json. */
export type EnforcerName =
  | "AllowedMethodsEnforcer"
  | "AllowedTargetsEnforcer"
  | "CircuitBreakerEnforcer"
  | "ERC20PeriodTransferEnforcer"
  | "ERC20TransferAmountEnforcer"
  | "LimitedCallsEnforcer"
  | "PurposeTagEnforcer"
  | "RedeemerEnforcer"
  | "TimestampEnforcer"
  | "ValueLteEnforcer"
  | "VerifiedPayeeEnforcer";

export type DecodedTerms = Record<string, string | number | boolean | string[]>;

function packed(terms: Hex, width: number): Hex[] {
  const n = size(terms);
  if (n === 0 || n % width !== 0) throw new Error(`terms length ${n} is not a multiple of ${width}`);
  const out: Hex[] = [];
  for (let i = 0; i < n; i += width) out.push(slice(terms, i, i + width));
  return out;
}

/**
 * Human-readable view of a caveat's terms. Returns `{ error }` instead of throwing on malformed terms, since terms are
 * whatever the delegator signed and the indexer must not stall on them.
 */
export function decodeTerms(name: EnforcerName | undefined, terms: Hex): DecodedTerms {
  try {
    switch (name) {
      case "ERC20TransferAmountEnforcer": {
        if (size(terms) !== 52) throw new Error("expected 52 bytes");
        return { token: getAddress(slice(terms, 0, 20)), maxAmount: hexToBigInt(slice(terms, 20, 52)).toString() };
      }
      case "ERC20PeriodTransferEnforcer": {
        if (size(terms) !== 116) throw new Error("expected 116 bytes");
        return {
          token: getAddress(slice(terms, 0, 20)),
          periodAmount: hexToBigInt(slice(terms, 20, 52)).toString(),
          periodDuration: Number(hexToBigInt(slice(terms, 52, 84))),
          startDate: Number(hexToBigInt(slice(terms, 84, 116))),
        };
      }
      case "TimestampEnforcer": {
        if (size(terms) !== 32) throw new Error("expected 32 bytes");
        return { validAfter: Number(hexToBigInt(slice(terms, 0, 16))), validUntil: Number(hexToBigInt(slice(terms, 16, 32))) };
      }
      case "LimitedCallsEnforcer":
        if (size(terms) !== 32) throw new Error("expected 32 bytes");
        return { limit: Number(hexToBigInt(terms)) };
      case "ValueLteEnforcer":
        if (size(terms) !== 32) throw new Error("expected 32 bytes");
        return { maxValue: hexToBigInt(terms).toString() };
      case "AllowedTargetsEnforcer":
        return { targets: packed(terms, 20).map((a) => getAddress(a)) };
      case "RedeemerEnforcer":
        return { redeemers: packed(terms, 20).map((a) => getAddress(a)) };
      case "AllowedMethodsEnforcer":
        return { selectors: packed(terms, 4) };
      case "CircuitBreakerEnforcer":
        if (size(terms) !== 20) throw new Error("expected 20 bytes");
        return { realm: getAddress(terms) };
      case "PurposeTagEnforcer":
        return size(terms) === 0 ? { purpose: "any" } : { purpose: terms };
      case "VerifiedPayeeEnforcer": {
        const [mode, registry, merkleRoot, minScore, minCount, maxAge] = decodeAbiParameters(
          [{ type: "uint8" }, { type: "address" }, { type: "bytes32" }, { type: "uint8" }, { type: "uint64" }, { type: "uint40" }],
          terms,
        );
        return {
          mode: mode === 1 ? "erc8004" : mode === 2 ? "merkle" : `unknown(${mode})`,
          registry,
          merkleRoot,
          minScore,
          minCount: Number(minCount),
          maxAge,
        };
      }
      default:
        return { raw: terms };
    }
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e), raw: terms };
  }
}
