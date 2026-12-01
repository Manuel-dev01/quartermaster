/**
 * Hiring an external agent: an EngagementEscrow fee released on a validated delivery (ERC-8004 ValidationRegistry).
 *
 * Funding path. The escrow pulls the fee with tUSD8 `receiveWithAuthorization(bytes signature)`, signed by the buyer.
 * The buyer is the Kernel v3.1 treasury, so the signature is an ERC-1271 one from the treasury's root validator (the
 * CFO). Agents can't produce it, and delegations can't fund the escrow either: the root grant only allows
 * `tUSD8.transfer`, and the escrow only credits funds it pulled itself. So every escrowed fee is a CFO approval: one
 * signature over the exact terms, because the EIP-3009 nonce *is* `engagementId(terms)` (payee, amount, deadline,
 * validator, threshold, request hash). It's single-use (nonce) and short-lived (`validBefore`, 10 minutes by
 * default). Anyone can then submit `fund(...)`.
 *
 * Release path. The provider files `validationRequest(validator, agentId, uri, requestHash)` with the request hash
 * fixed in the terms; the validator answers with `validationResponse(requestHash, score, uri, responseHash, tag)`;
 * anyone calls `release(id)` once score ≥ minResponse. A validator that fails work must post a responseHash (or a
 * tag), otherwise the escrow treats a bare 0 as "pending" and refunds only after the deadline.
 *
 * Everything here returns calldata or typed data; sending transactions is the caller's job (as `revokeCall`).
 */
import {
  bytesToHex,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  hashTypedData,
  keccak256,
  parseAbi,
  toHex,
  type Address,
  type Hex,
} from "viem";
import { TUSD8, randomBytes, signAsKernelV31, tusd8Abi } from "@quartermaster/x402-aevum/browser";
import type { QmContext } from "./context";
import { DEFAULT_PAYEE_POLICY, checkPayeeAgent, type PayeePolicy } from "./payee";
import type { DelegateSigner } from "./signer";

export const engagementEscrowAbi = parseAbi([
  "struct Terms { address buyer; address payee; uint256 providerAgentId; uint128 amount; uint40 deadline; address validator; bytes32 requestHash; uint8 minResponse; bytes32 salt; }",
  "function fund(Terms t, uint256 validAfter, uint256 validBefore, bytes signature) returns (bytes32)",
  "function release(bytes32 id)",
  "function accept(bytes32 id)",
  "function refund(bytes32 id)",
  "function engagementId(Terms t) view returns (bytes32)",
  "function getEngagement(bytes32 id) view returns (Terms terms, uint8 status)",
  "function token() view returns (address)",
  "function validation() view returns (address)",
  "function totalFunded() view returns (uint256)",
  "function totalReleased() view returns (uint256)",
  "function totalRefunded() view returns (uint256)",
  "function totalHeld() view returns (uint256)",
  "event Funded(bytes32 indexed id, address indexed buyer, address indexed payee, uint256 amount, uint40 deadline)",
  "event Released(bytes32 indexed id, address indexed payee, uint256 amount, uint8 response, bool byBuyer)",
  "event Refunded(bytes32 indexed id, address indexed buyer, uint256 amount, bool failedValidation)",
  "error AlreadyExists(bytes32 id)",
  "error NotFunded(bytes32 id)",
  "error NotBuyer()",
  "error NotValidated()",
  "error NotRefundable()",
  "error BadTerms()",
]);

export const validationRegistryAbi = parseAbi([
  "function validationRequest(address validatorAddress, uint256 agentId, string requestURI, bytes32 requestHash)",
  "function validationResponse(bytes32 requestHash, uint8 response, string responseURI, bytes32 responseHash, string tag)",
  "function getValidationStatus(bytes32 requestHash) view returns (address validatorAddress, uint256 agentId, uint8 response, bytes32 responseHash, string tag, uint256 lastUpdate)",
  "event ValidationRequest(address indexed validatorAddress, uint256 indexed agentId, string requestURI, bytes32 indexed requestHash)",
  "event ValidationResponse(address indexed validatorAddress, uint256 indexed agentId, bytes32 indexed requestHash, uint8 response, string responseURI, bytes32 responseHash, string tag)",
]);

/** ERC-721 operator surface of the identity registry: who may file validation requests for an agent. */
export const identityOperatorAbi = parseAbi([
  "function ownerOf(uint256 agentId) view returns (address)",
  "function getApproved(uint256 agentId) view returns (address)",
  "function isApprovedForAll(address owner, address operator) view returns (bool)",
  "function approve(address to, uint256 agentId)",
]);

export interface EngagementTerms {
  buyer: Address;
  /** Provider's payout wallet: always the ERC-8004 agentWallet of `providerAgentId`, never model text. */
  payee: Address;
  providerAgentId: bigint;
  /** Fee in atomic tUSD8. */
  amount: bigint;
  /** Unix seconds; refundable after. */
  deadline: bigint;
  validator: Address;
  requestHash: Hex;
  /** 0..100 */
  minResponse: number;
  salt: Hex;
}

export const EngagementStatus = { None: 0, Funded: 1, Released: 2, Refunded: 3 } as const;
export const ENGAGEMENT_STATUS_NAMES = ["none", "funded", "released", "refunded"] as const;
export type EngagementStatusName = (typeof ENGAGEMENT_STATUS_NAMES)[number];

const TERMS_TYPEHASH = keccak256(
  toHex(
    "Engagement(address buyer,address payee,uint256 providerAgentId,uint128 amount,uint40 deadline,address validator,bytes32 requestHash,uint8 minResponse,bytes32 salt)",
  ),
);

const termsParams = [
  { type: "address" },
  { type: "address" },
  { type: "uint256" },
  { type: "uint128" },
  { type: "uint40" },
  { type: "address" },
  { type: "bytes32" },
  { type: "uint8" },
  { type: "bytes32" },
] as const;

const termsTuple = (t: EngagementTerms) =>
  [t.buyer, t.payee, t.providerAgentId, t.amount, Number(t.deadline), t.validator, t.requestHash, t.minResponse, t.salt] as const;

const termsStruct = (t: EngagementTerms) => ({
  buyer: t.buyer,
  payee: t.payee,
  providerAgentId: t.providerAgentId,
  amount: t.amount,
  deadline: Number(t.deadline),
  validator: t.validator,
  requestHash: t.requestHash,
  minResponse: t.minResponse,
  salt: t.salt,
});

export function requireEscrow(ctx: QmContext): Address {
  if (!ctx.engagementEscrow) throw new Error("deployments has no EngagementEscrow; run the Phase 2 deploy (scripts/phase2-registries.sh).");
  return ctx.engagementEscrow;
}

/** Same as `EngagementEscrow.engagementId(t)`: keccak256(abi.encode(TERMS_TYPEHASH, chainid, escrow, t)). */
export function engagementId(ctx: Pick<QmContext, "chainId" | "engagementEscrow">, t: EngagementTerms): Hex {
  const escrow = requireEscrow(ctx as QmContext);
  return keccak256(
    encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }, { type: "address" }, ...termsParams], [TERMS_TYPEHASH, BigInt(ctx.chainId), escrow, ...termsTuple(t)]),
  );
}

/** The validation request hash both sides agree on before work starts: binds the job spec to this engagement's salt. */
export function engagementRequestHash(jobSpec: string, salt: Hex): Hex {
  return keccak256(encodeAbiParameters([{ type: "string" }, { type: "bytes32" }, { type: "bytes32" }], ["qm-engagement-v1", keccak256(toHex(jobSpec)), salt]));
}

export interface NewEngagement {
  /** The treasury (or any EIP-3009 payer) that funds the fee. */
  buyer: Address;
  providerAgentId: bigint;
  amount: bigint;
  deadline: bigint;
  validator: Address;
  /** What's being bought (free text is fine here: it only feeds the request hash). */
  jobSpec: string;
  minResponse?: number;
  salt?: Hex;
  /** The provider must be in the verified payee set under this policy. */
  payeePolicy?: PayeePolicy;
}

/** Terms for hiring ERC-8004 agent `providerAgentId`. The payee is read from the registry and must be verified. */
export async function newEngagementTerms(ctx: QmContext, n: NewEngagement): Promise<EngagementTerms> {
  requireEscrow(ctx);
  if (n.amount <= 0n) throw new Error("An engagement fee must be more than zero.");
  const minResponse = n.minResponse ?? 80;
  if (!Number.isInteger(minResponse) || minResponse < 0 || minResponse > 100) throw new Error("minResponse must be an integer from 0 to 100.");
  const payee = await providerWallet(ctx, n.providerAgentId, n.payeePolicy);
  const salt = n.salt ?? bytesToHex(randomBytes(32));
  return {
    buyer: getAddress(n.buyer),
    payee,
    providerAgentId: n.providerAgentId,
    amount: n.amount,
    deadline: n.deadline,
    validator: getAddress(n.validator),
    requestHash: engagementRequestHash(n.jobSpec, salt),
    minResponse,
    salt,
  };
}

/** The registered, verified payout wallet of an ERC-8004 agent (throws in plain language otherwise). */
export async function providerWallet(ctx: QmContext, agentId: bigint, policy: PayeePolicy = DEFAULT_PAYEE_POLICY): Promise<Address> {
  let wallet: Address;
  try {
    wallet = await ctx.client.readContract({
      address: ctx.identityRegistry,
      abi: parseAbi(["function getAgentWallet(uint256 agentId) view returns (address)"]),
      functionName: "getAgentWallet",
      args: [agentId],
    });
  } catch {
    throw new Error(`There's no ERC-8004 agent ${agentId}.`);
  }
  const check = await checkPayeeAgent(ctx, wallet, agentId, policy);
  if (!check.ok) throw new Error(check.reason);
  return check.wallet;
}

const receiveWithAuthorizationTypes = {
  ReceiveWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;

/** tUSD8 `ReceiveWithAuthorization` typed data for funding `t` (to = escrow, nonce = engagement id). */
export function escrowFundingTypedData(ctx: QmContext, t: EngagementTerms, validAfter: bigint, validBefore: bigint) {
  return {
    domain: { name: TUSD8.eip712.name, version: TUSD8.eip712.version, chainId: ctx.chainId, verifyingContract: TUSD8.address },
    types: receiveWithAuthorizationTypes,
    primaryType: "ReceiveWithAuthorization" as const,
    message: { from: t.buyer, to: requireEscrow(ctx), value: t.amount, validAfter, validBefore, nonce: engagementId(ctx, t) },
  };
}

export interface FundingAuthorization {
  validAfter: bigint;
  validBefore: bigint;
  signature: Hex;
  /** = engagementId(terms); the EIP-3009 nonce and the idempotency key. */
  nonce: Hex;
}

/**
 * The buyer's single-use funding signature. For a Kernel v3.1 buyer (the treasury) `owner` is its ECDSA root
 * owner and the signature is ERC-1271 (0x00 ‖ ECDSA over Kernel's wrapped hash); for an EOA buyer, pass the EOA.
 */
export async function signEscrowFunding(
  ctx: QmContext,
  t: EngagementTerms,
  o: { owner: DelegateSigner; kind: "kernel" | "eoa"; validForSeconds?: number; now?: bigint },
): Promise<FundingAuthorization> {
  const now = o.now ?? BigInt(Math.floor(Date.now() / 1000));
  const validAfter = 0n;
  const validBefore = now + BigInt(o.validForSeconds ?? 600);
  const td = escrowFundingTypedData(ctx, t, validAfter, validBefore);
  let signature: Hex;
  if (o.kind === "kernel") {
    if (!o.owner.sign) throw new Error("The treasury owner must be able to sign raw hashes (Kernel ERC-1271).");
    signature = await signAsKernelV31(o.owner as Parameters<typeof signAsKernelV31>[0], t.buyer, ctx.chainId, hashTypedData(td));
  } else {
    if (getAddress(o.owner.address) !== t.buyer) throw new Error("The signer isn't the engagement's buyer.");
    signature = await o.owner.signTypedData(td);
  }
  return { validAfter, validBefore, signature, nonce: td.message.nonce };
}

/** Calldata for the escrow and the validation registry (send them as legacy txs). */
export const escrowCalls = {
  fund: (ctx: QmContext, t: EngagementTerms, a: Pick<FundingAuthorization, "validAfter" | "validBefore" | "signature">) => ({
    to: requireEscrow(ctx),
    data: encodeFunctionData({ abi: engagementEscrowAbi, functionName: "fund", args: [termsStruct(t), a.validAfter, a.validBefore, a.signature] }),
  }),
  release: (ctx: QmContext, id: Hex) => ({ to: requireEscrow(ctx), data: encodeFunctionData({ abi: engagementEscrowAbi, functionName: "release", args: [id] }) }),
  refund: (ctx: QmContext, id: Hex) => ({ to: requireEscrow(ctx), data: encodeFunctionData({ abi: engagementEscrowAbi, functionName: "refund", args: [id] }) }),
  /** Buyer-only (a treasury UserOp). */
  accept: (ctx: QmContext, id: Hex) => ({ to: requireEscrow(ctx), data: encodeFunctionData({ abi: engagementEscrowAbi, functionName: "accept", args: [id] }) }),
};

export const validationCalls = {
  /** Filed by the provider agent's owner or an approved operator. */
  request: (registry: Address, validator: Address, agentId: bigint, requestURI: string, requestHash: Hex) => ({
    to: registry,
    data: encodeFunctionData({ abi: validationRegistryAbi, functionName: "validationRequest", args: [validator, agentId, requestURI, requestHash] }),
  }),
  /** Sent by the validator. `responseHash` must be non-zero for a failing score to count before the deadline. */
  respond: (registry: Address, requestHash: Hex, response: number, responseURI: string, responseHash: Hex, tag: string) => {
    if (!Number.isInteger(response) || response < 0 || response > 100) throw new Error("A validation response is an integer from 0 to 100.");
    return {
      to: registry,
      data: encodeFunctionData({ abi: validationRegistryAbi, functionName: "validationResponse", args: [requestHash, response, responseURI, responseHash, tag] }),
    };
  },
};

/** The ValidationRegistry the escrow reads (its immutable `validation()`). */
export async function escrowValidationRegistry(ctx: QmContext): Promise<Address> {
  return ctx.client.readContract({ address: requireEscrow(ctx), abi: engagementEscrowAbi, functionName: "validation" });
}

export interface ValidationView {
  validator: Address;
  agentId: bigint;
  response: number;
  responseHash: Hex;
  tag: string;
  lastUpdate: bigint;
}

/** undefined when nothing was filed for `requestHash` (the registry reverts "unknown"). */
export async function getValidation(ctx: QmContext, registry: Address, requestHash: Hex): Promise<ValidationView | undefined> {
  try {
    const [validator, agentId, response, responseHash, tag, lastUpdate] = await ctx.client.readContract({
      address: registry,
      abi: validationRegistryAbi,
      functionName: "getValidationStatus",
      args: [requestHash],
    });
    return { validator: getAddress(validator), agentId, response, responseHash, tag, lastUpdate };
  } catch {
    return undefined;
  }
}

/** Mirrors `EngagementEscrow._validationResult`: answered only by the agreed validator, for the agreed agent, with a score, hash or tag. */
export function validationResult(t: Pick<EngagementTerms, "validator" | "providerAgentId">, v: ValidationView | undefined): { answered: boolean; response: number } {
  if (!v) return { answered: false, response: 0 };
  const responded = v.response !== 0 || BigInt(v.responseHash) !== 0n || v.tag.length !== 0;
  const ok = getAddress(v.validator) === getAddress(t.validator) && v.agentId === t.providerAgentId && v.lastUpdate !== 0n && responded;
  return ok ? { answered: true, response: v.response } : { answered: false, response: 0 };
}

export interface EngagementState {
  id: Hex;
  status: EngagementStatusName;
  /** The funding authorization was consumed on tUSD8 (by our fund() or anyone's). */
  authorizationUsed: boolean;
  validation?: ValidationView;
  answered: boolean;
  response: number;
  releasable: boolean;
  refundable: boolean;
  /** Plain-language summary for logs and consoles. */
  summary: string;
}

/** Everything a runner needs to decide its next step, read in one go (idempotent resume after a crash). */
export async function engagementState(ctx: QmContext, t: EngagementTerms, registry?: Address, now = BigInt(Math.floor(Date.now() / 1000))): Promise<EngagementState> {
  const id = engagementId(ctx, t);
  const reg = registry ?? (await escrowValidationRegistry(ctx));
  const [eng, used, v] = await Promise.all([
    ctx.client.readContract({ address: requireEscrow(ctx), abi: engagementEscrowAbi, functionName: "getEngagement", args: [id] }),
    ctx.client.readContract({ address: TUSD8.address, abi: tusd8Abi, functionName: "authorizationState", args: [t.buyer, id] }),
    getValidation(ctx, reg, t.requestHash),
  ]);
  const status = ENGAGEMENT_STATUS_NAMES[Number(eng[1])] ?? "none";
  const r = validationResult(t, v);
  const funded = status === "funded";
  const releasable = funded && r.answered && r.response >= t.minResponse;
  const failed = r.answered && r.response < t.minResponse;
  const refundable = funded && (failed || now > t.deadline);
  const summary =
    status === "none"
      ? used
        ? "The funding authorization was used, but not by this escrow for these terms."
        : "Not funded yet."
      : status === "released"
        ? "The fee was released to the provider."
        : status === "refunded"
          ? "The fee was refunded to the buyer."
          : releasable
            ? `Validated (${r.response} ≥ ${t.minResponse}): the fee can be released.`
            : failed
              ? `The validator scored the work ${r.response} (< ${t.minResponse}): the fee can be refunded.`
              : v
                ? "Funded; delivery filed, waiting for the validator."
                : "Funded; waiting for the provider to deliver.";
  return { id, status, authorizationUsed: used, validation: v, answered: r.answered, response: r.response, releasable, refundable, summary };
}

/** Can `operator` file validation requests for `agentId` (owner, approved, or operator-for-all)? */
export async function canFileValidation(ctx: QmContext, agentId: bigint, operator: Address): Promise<boolean> {
  const id = ctx.identityRegistry;
  const owner = await ctx.client.readContract({ address: id, abi: identityOperatorAbi, functionName: "ownerOf", args: [agentId] });
  if (getAddress(owner) === getAddress(operator)) return true;
  const [approved, all] = await Promise.all([
    ctx.client.readContract({ address: id, abi: identityOperatorAbi, functionName: "getApproved", args: [agentId] }),
    ctx.client.readContract({ address: id, abi: identityOperatorAbi, functionName: "isApprovedForAll", args: [owner, operator] }),
  ]);
  return getAddress(approved) === getAddress(operator) || all;
}

/** A small, self-describing deliverable URI (data: JSON) and its hash. */
export function deliverableUri(content: unknown): { uri: string; hash: Hex } {
  const json = JSON.stringify(content, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
  return { uri: `data:application/json;base64,${utf8ToBase64(json)}`, hash: keccak256(toHex(json)) };
}

/** UTF-8 → base64 without Node's Buffer, so this module also works from the browser entry. */
function utf8ToBase64(text: string): string {
  let bin = "";
  for (const b of new TextEncoder().encode(text)) bin += String.fromCharCode(b);
  return btoa(bin);
}
