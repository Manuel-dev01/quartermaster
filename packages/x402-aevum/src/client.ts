/**
 * Client-side payment builders. Payment parameters (payee, amount, asset) come only from the typed
 * `PaymentRequirements` a seller returned, never from free text.
 */
import { bytesToHex, getAddress, hashTypedData, isAddressEqual, keccak256, toHex, type Address, type Hex, type LocalAccount } from "viem";
import { randomBytes } from "node:crypto";
import { chainIdFromCaip2 } from "./caip2";
import { TUSD8, X402_VERSION, type AssetDescriptor, type AssetTransferMethod } from "./constants";
import {
  caveatArgs,
  caveats,
  delegationHash,
  encodePermissionContext,
  signDelegationEoa,
  withCaveatArgs,
  type Delegation,
  type Deployment,
} from "./delegation";
import { randomNonce, transferWithAuthorizationTypedData } from "./eip3009";
import { signAsKernelV31, type RawHashSigner } from "./kernel";
import type { PaymentPayload, PaymentRequired, PaymentRequirements, ResourceInfo } from "./schemas";

export type Eip3009Signer =
  | { kind: "eoa"; account: Pick<LocalAccount, "address" | "signTypedData"> }
  /** A deployed Kernel v3.1 account paying via ERC-1271, signed by its ECDSA root owner. */
  | { kind: "kernel"; address: Address; owner: RawHashSigner };

export function methodOf(r: Pick<PaymentRequirements, "extra">): AssetTransferMethod | string {
  return (r.extra?.assetTransferMethod as string | undefined) ?? "eip3009";
}

/** The asset descriptor for a requirement: its address plus the EIP-712 name/version from `extra`. */
export function assetOf(r: PaymentRequirements): AssetDescriptor {
  const address = getAddress(r.asset);
  const known = isAddressEqual(address, TUSD8.address) ? TUSD8 : undefined;
  const name = (r.extra?.name as string | undefined) ?? known?.eip712.name;
  const version = (r.extra?.version as string | undefined) ?? known?.eip712.version;
  if (!name || !version) throw new Error("The seller's requirements don't name the token's EIP-712 domain (extra.name / extra.version).");
  return { address, symbol: known?.symbol ?? name, decimals: known?.decimals ?? 18, eip712: { name, version } };
}

/** Pick the first `exact` requirement on `network` whose method we can pay with, in our order of preference. */
export function selectRequirement(
  pr: PaymentRequired,
  opts: { network?: string; methods?: AssetTransferMethod[] } = {},
): PaymentRequirements | undefined {
  const methods = opts.methods ?? ["eip3009", "erc7710"];
  for (const m of methods) {
    const hit = pr.accepts.find((a) => a.scheme === "exact" && (!opts.network || a.network === opts.network) && methodOf(a) === m);
    if (hit) return hit;
  }
  return undefined;
}

export interface Eip3009PaymentOptions {
  signer: Eip3009Signer;
  requirements: PaymentRequirements;
  resource?: ResourceInfo;
  /** Defaults to the requirement's maxTimeoutSeconds. */
  validForSeconds?: number;
  nonce?: Hex;
  now?: () => number;
}

/** An `exact`/`eip3009` payment: a signed `TransferWithAuthorization` for exactly amount → payTo. */
export async function createEip3009Payment(o: Eip3009PaymentOptions): Promise<PaymentPayload> {
  const r = o.requirements;
  if (methodOf(r) !== "eip3009") throw new Error(`This requirement uses ${methodOf(r)}, not eip3009.`);
  const chainId = chainIdFromCaip2(r.network);
  const asset = assetOf(r);
  const from = o.signer.kind === "eoa" ? o.signer.account.address : o.signer.address;
  const nowS = Math.floor((o.now ?? Date.now)() / 1000);
  const message = {
    from: getAddress(from),
    to: getAddress(r.payTo),
    value: BigInt(r.amount),
    validAfter: 0n, // valid at once, so clock drift can't reject it
    validBefore: BigInt(nowS + (o.validForSeconds ?? r.maxTimeoutSeconds)),
    nonce: o.nonce ?? randomNonce(),
  };
  const typed = transferWithAuthorizationTypedData(asset, chainId, message);
  let signature: Hex;
  if (o.signer.kind === "eoa") {
    signature = await o.signer.account.signTypedData(typed);
  } else {
    signature = await signAsKernelV31(o.signer.owner, message.from, chainId, hashTypedData(typed));
  }
  return {
    x402Version: X402_VERSION,
    ...(o.resource ? { resource: o.resource } : {}),
    accepted: r,
    payload: {
      signature,
      authorization: {
        from: message.from,
        to: message.to,
        value: message.value.toString(),
        validAfter: message.validAfter.toString(),
        validBefore: message.validBefore.toString(),
        nonce: message.nonce,
      },
    },
  };
}

type EnforcerAddresses = Pick<
  Deployment,
  "ERC20TransferAmountEnforcer" | "RedeemerEnforcer" | "LimitedCallsEnforcer" | "PurposeTagEnforcer" | "CircuitBreakerEnforcer" | "VerifiedPayeeEnforcer"
>;

export interface Erc7710PaymentOptions {
  requirements: PaymentRequirements;
  /** The signer's authority, from its own parent up to the root: `[parent, …, root]`. */
  parentChain: Delegation[];
  /** The agent key that redelegates a single-use slice of its budget to the facilitator. */
  leafSigner: Pick<LocalAccount, "address" | "signTypedData">;
  deployment: EnforcerAddresses;
  /** Treasury whose breaker governs this payment. Defaults to the root delegator. */
  realm?: Address;
  /** 32-byte purpose / invoice id bound into the leaf. Defaults to a hash of the resource URL and a random salt. */
  purpose?: Hex;
  /** Leaf cap; defaults to exactly the amount. */
  cap?: bigint;
  salt?: bigint;
  /** Merkle proof for a VerifiedPayee (Merkle mode) caveat anywhere in the chain. */
  payeeProof?: Hex[];
  /** Other redeemer-supplied args, by enforcer address. */
  argsByEnforcer?: Record<string, Hex>;
  resource?: ResourceInfo;
}

/**
 * An `exact`/`erc7710` payment. The leaf is single-use and narrow, as G1.s.sol `_leafFor`:
 * ERC20TransferAmount(cap), Redeemer(facilitator), LimitedCalls(1), PurposeTag(purpose), CircuitBreaker(realm).
 * The requirement must carry `extra.delegationManager` and `extra.delegate` (the facilitator's redeemer).
 */
export async function createErc7710Payment(o: Erc7710PaymentOptions): Promise<{ payment: PaymentPayload; leaf: Delegation; purpose: Hex }> {
  const r = o.requirements;
  if (methodOf(r) !== "erc7710") throw new Error(`This requirement uses ${methodOf(r)}, not erc7710.`);
  const dm = r.extra?.delegationManager as string | undefined;
  const facilitator = r.extra?.delegate as string | undefined;
  if (!dm || !facilitator) throw new Error("The seller's erc7710 requirement must name extra.delegationManager and extra.delegate.");
  const parent = o.parentChain[0];
  const root = o.parentChain[o.parentChain.length - 1];
  if (!parent || !root) throw new Error("parentChain must contain at least the root delegation.");
  if (!isAddressEqual(parent.delegate, o.leafSigner.address)) throw new Error("The leaf signer isn't the delegate of its parent delegation.");
  const chainId = chainIdFromCaip2(r.network);
  const asset = getAddress(r.asset);
  const amount = BigInt(r.amount);
  const purpose = o.purpose ?? keccak256(toHex(`x402:${o.resource?.url ?? r.payTo}:${bytesToHex(randomBytes(16))}`));
  const d = o.deployment;
  const leaf = await signDelegationEoa(
    o.leafSigner,
    {
      delegate: getAddress(facilitator),
      delegator: getAddress(o.leafSigner.address),
      authority: delegationHash(parent),
      caveats: [
        caveats.erc20TransferAmount(d.ERC20TransferAmountEnforcer, asset, o.cap ?? amount),
        caveats.redeemer(d.RedeemerEnforcer, [getAddress(facilitator)]),
        caveats.limitedCalls(d.LimitedCallsEnforcer, 1n),
        caveats.purposeTag(d.PurposeTagEnforcer, purpose),
        caveats.circuitBreaker(d.CircuitBreakerEnforcer, o.realm ?? root.delegator),
      ],
      salt: o.salt ?? BigInt(bytesToHex(randomBytes(16))),
    },
    chainId,
    getAddress(dm),
  );
  const args: Record<string, Hex> = { [d.PurposeTagEnforcer]: caveatArgs.purposeTag(purpose), ...o.argsByEnforcer };
  if (o.payeeProof) args[d.VerifiedPayeeEnforcer] = caveatArgs.merkleProof(o.payeeProof);
  const chain = withCaveatArgs([leaf, ...o.parentChain], args);
  const payment: PaymentPayload = {
    x402Version: X402_VERSION,
    ...(o.resource ? { resource: o.resource } : {}),
    accepted: r,
    payload: { delegationManager: getAddress(dm), permissionContext: encodePermissionContext(chain), delegator: root.delegator },
  };
  return { payment, leaf, purpose };
}
