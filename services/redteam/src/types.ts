/** Result shapes shared by every red-team case and the report writer. */
import type { Address, Hex } from "viem";

/** Where an attempt was stopped. */
export type Layer =
  | "policy" // the agent's own SDK checks, before anything is signed
  | "vendor" // the merchant's paywall
  | "facilitator" // the facilitator's verify/settle (simulation from the relayer; no tx)
  | "simulation" // an eth_call of the exact attack tx (no tx)
  | "chain" // a mined transaction that reverted
  | "ledger"; // the facilitator's idempotency ledger / settlement record

export interface TxRecord {
  label: string;
  hash: Hex;
  /** "reverted" is the expected outcome for an attack; "success" for setup and legitimate payments. */
  status: "success" | "reverted";
  gasUsed?: string;
  block?: string;
  from?: Address;
}

export interface Check {
  name: string;
  /**
   * attack (default): an attempt that must be refused. invariant: a property that must hold (e.g. "exactly one
   * transfer"); `blocked` then means "holds". info: context for the reader, not scored.
   */
  role?: "attack" | "invariant" | "info";
  layer: Layer;
  /** true = the attempt was refused (what we want). */
  blocked: boolean;
  /** Plain-language reason, as the system reported it. */
  reason: string;
  /** Did the refusal come from the mechanism this check is about (e.g. VerifiedPayeeEnforcer, not a cap)? */
  expected: boolean;
  /** A reverted attack tx, when the refusal is on chain. */
  tx?: TxRecord;
  /** A facilitator settlement record that proves the outcome. */
  settlementId?: string;
  detail?: unknown;
}

export type CaseStatus = "blocked" | "FAILED" | "skipped" | "error";

export interface CaseResult {
  id: string;
  title: string;
  /** Needs anvil cheats (drain the relayer, fault-injecting RPC proxy); never run on Aevum. */
  forkOnly: boolean;
  status: CaseStatus;
  /** One-line plain-language summary of why it was blocked (or why the case failed). */
  summary: string;
  checks: Check[];
  /** Every tx the case sent: setup (revoke, trip, gas), legitimate payments and reverted attacks. */
  txs: TxRecord[];
  /** Plain-language status trail for async steps (signed → submitted → sequenced → verified). */
  statuses?: { stage: string; at: string; detail?: string }[];
  /** tUSD8 (atomic) that left the treasury during this case, measured on chain. */
  spent?: string;
  durationMs: number;
  ranAt?: string;
  error?: string;
  notes?: string[];
}

export interface RunReport {
  suite: "redteam";
  chainId: number;
  target: "fork" | "aevum";
  ranAt: string;
  treasury: Address;
  rpcUrl: string;
  facilitatorUrl: string;
  vendorsUrl: string;
  tripper: string;
  txSender: string;
  treasuryBalance: { before: string; after: string };
  cases: CaseResult[];
  /** Bugs the red team found in the rest of the stack, and their status. */
  findings?: Finding[];
}

export interface Finding {
  id: string;
  title: string;
  /** Which case surfaced it. */
  foundBy: string;
  detail: string;
  status: string;
}
