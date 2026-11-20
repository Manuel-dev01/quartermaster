/**
 * The payment status ladder: signed → submitted → sequenced → virtual → verified.
 *   signed, submitted  off-chain, reported by the facilitator (POST /status) before the tx lands
 *   sequenced          in an Aevum block from the trusted sequencer (what the indexer sees first)
 *   virtual            its batch is sequenced on L1 (zkevm_virtualBatchNumber ≥ batch)
 *   verified           its batch's ZK proof is verified on L1 (zkevm_verifiedBatchNumber ≥ batch)
 * Off the ladder: failed (never landed, or reverted) and orphaned (its block was reorged away).
 *
 * Measured on Aevum testnet for the G1 txs (2026-11-19, 20 s polling): virtual 1,698–2,011 s after the block,
 * verified 4,707–4,849 s after the block. So, roughly: virtual ≈ 30 min, verified ≈ 80 min. The verified number moves
 * in large jumps (≈190 batches at once), so a payment's stage often goes straight from "virtual" to "verified".
 */
export const STAGES = ["signed", "submitted", "sequenced", "virtual", "verified"] as const;
export type Stage = (typeof STAGES)[number];
export type Problem = "failed" | "orphaned";
export type Status = Stage | Problem;

/** Values used in the signed EIP-712 receipt (finalityStage). Only on-chain stages are ever signed. */
export const STAGE_CODE: Record<Stage, number> = { signed: 1, submitted: 2, sequenced: 3, virtual: 4, verified: 5 };
export const ONCHAIN_STAGES: Stage[] = ["sequenced", "virtual", "verified"];

/** Typical seconds from block to stage on Aevum testnet today (see header). For ETAs in the UI and docs. */
export const TYPICAL_SECONDS_AFTER_BLOCK: Partial<Record<Stage, number>> = { sequenced: 1, virtual: 1800, verified: 4800 };

export const STATUS_TEXT: Record<Status, string> = {
  signed: "Payment authorised and signed; not sent to the chain yet.",
  submitted: "Sent to Aevum; waiting to be included in a block.",
  sequenced: "Included in an Aevum block by the sequencer. Final in practice, not yet proven (usually ~30 min to virtual).",
  virtual: "Its batch is posted to L1. Waiting for the ZK proof (usually ~80 min after the block in total).",
  verified: "ZK-proven and verified on L1. This payment is final.",
  failed: "The payment didn't go through on-chain.",
  orphaned: "The block holding this payment was replaced by a chain reorganisation; the receipt is void.",
};

export function stageIndex(s: Stage): number {
  return STAGES.indexOf(s);
}

/** Stages only move forward. */
export function isForward(from: Stage | null, to: Stage): boolean {
  return from === null || stageIndex(to) > stageIndex(from);
}

/** On-chain stage of a block in batch `batch`, given the node's virtual and verified batch numbers. */
export function stageFor(batch: bigint, virtualBatch: bigint, verifiedBatch: bigint): "sequenced" | "virtual" | "verified" {
  if (batch <= verifiedBatch) return "verified";
  if (batch <= virtualBatch) return "virtual";
  return "sequenced";
}
