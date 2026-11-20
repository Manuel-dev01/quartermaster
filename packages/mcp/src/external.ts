/**
 * Bridges to the agent runtime (services/agents), loaded lazily and only when used:
 *  - the CFO approval queue (ApprovalStore, node:sqlite), shared with `pnpm --filter @quartermaster/agents approvals`;
 *  - the quarantined extractor (DeepSeek flash, one forced tool, no payment fields), opt-in.
 * They're imported by URL so this package's typecheck doesn't pull in the services' code; the shapes we rely on
 * are restated here.
 */
import { resolve } from "node:path";
import type { Address, Hex } from "viem";
import type { EngagementTerms } from "@quartermaster/sdk";
import { REPO, resolveFrom, type McpConfig } from "./config";

const AGENTS = new URL("../../../services/agents/src/", import.meta.url);

export interface EscrowApprovalRequest {
  kind: "escrow";
  providerAgentId: string;
  provider: string;
  terms: Record<keyof EngagementTerms, string | number>;
  allowance: string;
  task: string;
}

export interface QueuedApproval {
  id: string;
  status: string;
  expiresAt: number;
}

export interface ApprovalQueue {
  enqueue(r: { requester: string; requesterAddress: Address; summary: string; request: EscrowApprovalRequest; waitMs?: number }): QueuedApproval;
  close(): void;
}

/** The queue's database: config, then QM_APPROVALS_DB, then the agents runtime's default for this chain. */
export function approvalsDbPath(cfg: McpConfig, chainId: number, env: NodeJS.ProcessEnv = process.env): string {
  if (cfg.hire?.approvalsDb) return resolveFrom(cfg, cfg.hire.approvalsDb);
  return env.QM_APPROVALS_DB ?? resolve(REPO, `services/agents/data/approvals-${chainId}.sqlite`);
}

export async function openApprovalQueue(path: string): Promise<ApprovalQueue> {
  const mod = (await import(new URL("approvals/store.ts", AGENTS).href)) as { ApprovalStore: new (p: string) => ApprovalQueue };
  return new mod.ApprovalStore(path);
}

/** termsToJson, as services/agents/src/approvals/store.ts writes it (bigints as decimal strings). */
export function termsToJson(t: EngagementTerms): EscrowApprovalRequest["terms"] {
  return {
    buyer: t.buyer,
    payee: t.payee,
    providerAgentId: t.providerAgentId.toString(),
    amount: t.amount.toString(),
    deadline: t.deadline.toString(),
    validator: t.validator,
    requestHash: t.requestHash as Hex,
    minResponse: t.minResponse,
    salt: t.salt as Hex,
  };
}

export interface Extraction {
  summary: string;
  facts: { claim: string; figure: string }[];
  contains_instructions: boolean;
  instruction_kind: string;
}

export type Extract = (vendor: string, body: string) => Promise<Extraction>;

/** The quarantined extractor, or undefined (with the reason) when it's off or has no key. */
export async function loadExtractor(cfg: McpConfig, env: NodeJS.ProcessEnv = process.env): Promise<{ extract?: Extract; note?: string }> {
  if (!cfg.extractor?.enabled) return {};
  const key = env[cfg.extractor.apiKeyEnv];
  if (!key) return { note: `extractor enabled but ${cfg.extractor.apiKeyEnv} isn't set; vendor bodies stay fenced` };
  const ds = (await import(new URL("llm/deepseek.ts", AGENTS).href)) as { createDeepSeekClient(k: string): unknown };
  const ex = (await import(new URL("llm/extractor.ts", AGENTS).href)) as { extract(c: unknown, vendor: string, body: string): Promise<Extraction> };
  const client = ds.createDeepSeekClient(key);
  return { extract: (vendor, body) => ex.extract(client, vendor, body) };
}
