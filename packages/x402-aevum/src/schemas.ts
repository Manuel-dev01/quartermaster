/**
 * x402 v2 core types (x402-specification-v2.md §5, §7) and the EVM `exact` scheme payloads
 * (schemes/exact/scheme_exact_evm.md), as zod schemas with inferred TypeScript types.
 */
import { z } from "zod";
import type { Address, Hex } from "viem";

export const addressSchema = z
  .string()
  .regex(/^0x[0-9a-fA-F]{40}$/, "must be a 20-byte hex address")
  .transform((v) => v as Address);
export const hexSchema = z
  .string()
  .regex(/^0x([0-9a-fA-F]{2})*$/, "must be 0x-prefixed hex with an even number of digits")
  .transform((v) => v as Hex);
export const bytes32Schema = z
  .string()
  .regex(/^0x[0-9a-fA-F]{64}$/, "must be 32 bytes of hex")
  .transform((v) => v as Hex);
/** Non-negative integer in a decimal string (atomic token units, unix seconds). */
export const uintStringSchema = z.string().regex(/^(0|[1-9][0-9]*)$/, "must be a non-negative integer string");
export const networkSchema = z
  .string()
  .regex(/^[-a-z0-9]{3,8}:[-_a-zA-Z0-9]{1,32}$/, "must be a CAIP-2 network id, e.g. eip155:44005");

const extraSchema = z.record(z.string(), z.unknown());
const extensionsSchema = z.record(z.string(), z.unknown());

export const resourceInfoSchema = z.object({
  url: z.string().min(1),
  description: z.string().optional(),
  mimeType: z.string().optional(),
  serviceName: z.string().max(32).optional(),
  tags: z.array(z.string().max(32)).max(5).optional(),
  iconUrl: z.string().max(2048).optional(),
});
export type ResourceInfo = z.infer<typeof resourceInfoSchema>;

export const paymentRequirementsSchema = z.object({
  scheme: z.string().min(1),
  network: networkSchema,
  amount: uintStringSchema,
  asset: z.string().min(1),
  payTo: z.string().min(1),
  maxTimeoutSeconds: z.number().int().positive(),
  extra: extraSchema.optional(),
});
export type PaymentRequirements = z.infer<typeof paymentRequirementsSchema>;

export const paymentRequiredSchema = z.object({
  x402Version: z.literal(2),
  error: z.string().optional(),
  resource: resourceInfoSchema,
  accepts: z.array(paymentRequirementsSchema),
  extensions: extensionsSchema.optional(),
});
export type PaymentRequired = z.infer<typeof paymentRequiredSchema>;

export const paymentPayloadSchema = z.object({
  x402Version: z.literal(2),
  resource: resourceInfoSchema.optional(),
  accepted: paymentRequirementsSchema,
  payload: z.record(z.string(), z.unknown()),
  extensions: extensionsSchema.optional(),
});
export type PaymentPayload = z.infer<typeof paymentPayloadSchema>;

/** `exact` / `eip3009` payload. */
export const eip3009AuthorizationSchema = z.object({
  from: addressSchema,
  to: addressSchema,
  value: uintStringSchema,
  validAfter: uintStringSchema,
  validBefore: uintStringSchema,
  nonce: bytes32Schema,
});
export type Eip3009Authorization = z.infer<typeof eip3009AuthorizationSchema>;
export const eip3009PayloadSchema = z.object({
  /** 65-byte ECDSA signature for an EOA payer, or any-length ERC-1271 signature for a smart-account payer. */
  signature: hexSchema,
  authorization: eip3009AuthorizationSchema,
});
export type Eip3009Payload = z.infer<typeof eip3009PayloadSchema>;

/** `exact` / `erc7710` payload. */
export const erc7710PayloadSchema = z.object({
  delegationManager: addressSchema,
  /** For the MetaMask Delegation Framework: `abi.encode(Delegation[])`, leaf first, root last. */
  permissionContext: hexSchema,
  /** The root delegator, i.e. the account the funds leave. */
  delegator: addressSchema,
});
export type Erc7710Payload = z.infer<typeof erc7710PayloadSchema>;

export const verifyRequestSchema = z.object({
  x402Version: z.literal(2),
  paymentPayload: paymentPayloadSchema,
  paymentRequirements: paymentRequirementsSchema,
});
export type VerifyRequest = z.infer<typeof verifyRequestSchema>;
export const settleRequestSchema = verifyRequestSchema;
export type SettleRequest = VerifyRequest;

export const verifyResponseSchema = z.object({
  isValid: z.boolean(),
  invalidReason: z.string().optional(),
  invalidMessage: z.string().optional(),
  payer: z.string().optional(),
  extensions: extensionsSchema.optional(),
  extra: extraSchema.optional(),
});
export type VerifyResponse = z.infer<typeof verifyResponseSchema>;

export const settleResponseSchema = z.object({
  success: z.boolean(),
  errorReason: z.string().optional(),
  errorMessage: z.string().optional(),
  payer: z.string().optional(),
  transaction: z.string(),
  network: z.string(),
  amount: z.string().optional(),
  extensions: extensionsSchema.optional(),
  /**
   * Quartermaster additions (lead's decision for `settlement_pending`): the merchant's 402 carries
   * `{status: "pending", txHash, settlementId}` so the client can poll `GET /settlements/:id` and retry
   * with the same PAYMENT-SIGNATURE. Also set on success/failure for symmetry.
   */
  status: z.enum(["pending", "settled", "failed"]).optional(),
  txHash: z.string().optional(),
  settlementId: z.string().optional(),
});
export type SettleResponse = z.infer<typeof settleResponseSchema>;

export const supportedKindSchema = z.object({
  x402Version: z.number().int(),
  scheme: z.string(),
  network: z.string(),
  extra: extraSchema.optional(),
});
export type SupportedKind = z.infer<typeof supportedKindSchema>;
export const supportedResponseSchema = z.object({
  kinds: z.array(supportedKindSchema),
  extensions: z.array(z.string()),
  signers: z.record(z.string(), z.array(z.string())),
});
export type SupportedResponse = z.infer<typeof supportedResponseSchema>;

/** Our namespaced extension on settle responses: where to follow the settlement's status. */
export const QM_EXTENSION = "quartermaster" as const;
export interface QmSettleExtension {
  settlementId: string;
  status: SettlementStatus;
  /** True when this response replays an earlier settle of the same payment (no new transaction was sent). */
  replayed: boolean;
  explorerUrl?: string;
}

/** The user-facing lifecycle every async payment step reports: signed → submitted → sequenced → verified. */
export type SettlementStatus = "signed" | "submitted" | "sequenced" | "verified" | "failed";

/** Pretty-print a zod error as one plain-language line. */
export function describeZodError(err: z.ZodError): string {
  return err.issues
    .slice(0, 5)
    .map((i) => `${i.path.length ? i.path.join(".") : "(root)"}: ${i.message}`)
    .join("; ");
}
