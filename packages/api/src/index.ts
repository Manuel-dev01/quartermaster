/**
 * @quartermaster/api: the contract between the console (apps/console) and the gateway (services/gateway).
 * Every response body is validated with these schemas on both sides. Amounts are atomic tUSD8 (6 decimals) as
 * decimal strings; addresses are checksummed 0x strings; times are ISO-8601 strings unless named `...At` in unix s.
 *
 * Routes (all JSON unless noted; the gateway serves them under /api):
 *   GET  /api/health                         → Health
 *   GET  /api/org                            → Org
 *   GET  /api/tree                           → Tree           (live budget tree, polled by the console every ~3 s)
 *   GET  /api/receipts?limit&cursor          → ReceiptsPage
 *   GET  /api/receipts/export.csv            → text/csv
 *   GET  /api/approvals                      → Approval[]
 *   GET  /api/approvals/:id/draft            → ApprovalDraft  (own org: the hash the treasury owner's wallet signs)
 *   POST /api/approvals/:id/approve          ← ApproveRequest → ApproveResult  (admin token for the demo org;
 *                                              own org: {draftId, signature}, checked by ERC-1271 on the treasury)
 *   POST /api/approvals/:id/reject           → Approval
 *   GET  /api/alerts                         → Alert[]        (watchtower, proxied with the admin token)
 *   POST /api/kill                           ← KillRequest → KillResult      (admin token; guardian tx)
 *   POST /api/policy/preview                 ← PolicyPreviewRequest → PolicyPreview (DeepSeek; never signs)
 *   POST /api/sandbox/session                ← SandboxSessionRequest → SandboxSession (public, rate-limited)
 *   GET  /api/sandbox/session/:address       → SandboxSession
 *   GET  /api/settlements/:id                → Settlement     (facilitator, proxied)
 *   POST /api/showcase/run                   → RunStarted     (admin; runs the scripted showcase)
 *   POST /api/redteam/run                    ← { cases?: string[] } → RunStarted (admin)
 *   GET  /api/runs/:id/events                → text/event-stream of RunEvent (SSE)
 *   GET  /api/vendors                        → Vendor[]       (catalog + ERC-8004 verification)
 *   POST /api/registry/delegations           ← RegisterDelegations → RegisterDelegationsResult (admin; runtimes
 *                                              that sign grants off-chain feed the live tree)
 * Errors: any non-2xx answer has an ApiError body ({error, code?}); admin routes take `Authorization: Bearer <token>`.
 * Explorer links are null (never "") on chains without an explorer, such as the local fork 440050.
 * Run events (SSE) are unnamed `data: <RunEvent JSON>` events with `id: <seq>`; resume with `Last-Event-ID`.
 * Setup wizard (a visitor's own treasury; the visitor's wallet signs, our relayer submits handleOps):
 *   POST /api/setup/kernel                   ← SetupKernelRequest → SetupKernelPlan
 *   POST /api/setup/kernel/submit            ← SetupKernelSubmit → TxResult
 */
import { z } from "zod";

export const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
export const hex32 = z.string().regex(/^0x[0-9a-fA-F]{64}$/);
export const hex = z.string().regex(/^0x[0-9a-fA-F]*$/);
export const atomic = z.string().regex(/^\d+$/);
export const iso = z.string();

/** Body of every non-2xx answer. `code` is a stable machine-readable tag (e.g. rate_limited); `error` is plain language. */
export const ApiError = z.object({ error: z.string(), code: z.string().optional() }).loose();
export type ApiError = z.infer<typeof ApiError>;

export const FinalityStage = z.enum(["signed", "submitted", "sequenced", "virtual", "verified", "failed", "orphaned"]);
export type FinalityStage = z.infer<typeof FinalityStage>;

export const Health = z.object({ ok: z.boolean(), chainId: z.number().int(), services: z.record(z.string(), z.boolean()) });
export type Health = z.infer<typeof Health>;

export const Org = z.object({
  chainId: z.number().int(),
  network: z.string(), // "eip155:44005"
  /** tx URL prefix, e.g. https://explorer-test.qday.info/tx/; null where no explorer exists (a local fork), see explorerNote. */
  explorer: z.string().nullable(),
  explorerNote: z.string().optional(),
  treasury: address,
  treasuryBalance: atomic,
  cfo: address,
  guardian: address,
  facilitator: z.object({ url: z.string(), relayer: address, relayerGasWei: atomic.nullable() }),
  contracts: z.record(z.string(), address),
  agents: z.array(z.object({ name: z.string(), role: z.string(), address, agentId: z.string().nullable() })),
});
export type Org = z.infer<typeof Org>;

export const NodeStatus = z.enum(["active", "revoked", "expired", "frozen", "quarantined", "spent"]);
export const TreeNode = z.object({
  id: hex32, // delegation hash
  parentId: hex32.nullable(),
  kind: z.enum(["root", "grant", "approval", "leaf"]),
  delegator: address,
  delegate: address,
  delegatorLabel: z.string(),
  delegateLabel: z.string(),
  cap: atomic.nullable(),
  spent: atomic.nullable(),
  remaining: atomic.nullable(),
  period: z.object({ amount: atomic, seconds: z.number().int() }).nullable(),
  expiresAt: z.number().int().nullable(),
  status: NodeStatus,
  statusReason: z.string().nullable(),
  /** Plain-English caveats (sdk describeDelegation). */
  caveats: z.array(z.string()),
  createdAt: iso.nullable(),
});
export type TreeNode = z.infer<typeof TreeNode>;
export const Tree = z.object({ updatedAt: iso, nodes: z.array(TreeNode) });
export type Tree = z.infer<typeof Tree>;

export const Receipt = z.object({
  id: z.string(),
  tx: hex32.nullable(),
  explorerUrl: z.string().nullable(),
  block: z.string().nullable(),
  stage: FinalityStage,
  stageText: z.string(), // plain language
  payer: address, // treasury
  payee: address,
  payeeLabel: z.string(),
  amount: atomic,
  purpose: hex32.nullable(),
  /** Leaf-first chain of delegation hashes back to the root (lineage); the root is signed by the CFO. */
  authorityChain: z.array(hex32),
  agent: z.string(), // label of the paying agent
  createdAt: iso,
  signature: hex.nullable(), // EIP-712 receipt signature by the receipts service
});
export type Receipt = z.infer<typeof Receipt>;
export const ReceiptsPage = z.object({ items: z.array(Receipt), cursor: z.string().nullable() });
export type ReceiptsPage = z.infer<typeof ReceiptsPage>;

export const Approval = z.object({
  id: z.string(),
  kind: z.enum(["payment", "escrow"]),
  status: z.enum(["pending", "approved", "rejected", "expired", "used"]),
  requestedBy: z.string(),
  payee: address,
  payeeLabel: z.string(),
  amount: atomic,
  reason: z.string(),
  createdAt: iso,
  expiresAt: iso.nullable(),
});
export type Approval = z.infer<typeof Approval>;
/**
 * Own org: what the treasury owner's wallet signs to approve. `hash` is Kernel v3.1's wrapped hash of the grant
 * (a single-use delegation for payments, the escrow's receiveWithAuthorization for hires); sign it as raw ECDSA or
 * with personal_sign over the 32 raw bytes (Kernel's ECDSA validator accepts both). Valid until `expiresAt`.
 */
export const ApprovalDraft = z.object({
  approvalId: z.string(),
  draftId: z.string(),
  kind: z.enum(["payment", "escrow"]),
  treasury: address,
  hash: hex32,
  signWith: z.string(),
  summary: z.array(z.string()),
  expiresAt: iso,
});
export type ApprovalDraft = z.infer<typeof ApprovalDraft>;
/** Demo org: the gateway signs with qm-cfo via the signer. Own org: the console sends the wallet's signature over the draft. */
export const ApproveRequest = z.object({ signature: hex.optional(), draftId: z.string().optional() });
export const ApproveResult = z.object({ approval: Approval, delegationHash: hex32.nullable(), tx: hex32.nullable() });
export type ApproveResult = z.infer<typeof ApproveResult>;

export const Alert = z.object({
  id: z.string(),
  agent: address,
  agentLabel: z.string(),
  reason: z.string(),
  action: z.enum(["quarantine", "trip", "none"]),
  tx: hex32.nullable(),
  explorerUrl: z.string().nullable(),
  at: iso,
});
export type Alert = z.infer<typeof Alert>;

export const KillRequest = z.discriminatedUnion("action", [
  z.object({ action: z.literal("tripDelegation"), delegationHash: hex32, reason: z.string().max(200) }),
  z.object({ action: z.literal("quarantineAgent"), agent: address, reason: z.string().max(200) }),
  z.object({ action: z.literal("tripRealm"), reason: z.string().max(200) }),
]);
export type KillRequest = z.infer<typeof KillRequest>;
export const TxResult = z.object({ tx: hex32, explorerUrl: z.string().nullable(), status: z.enum(["submitted", "sequenced", "failed"]), gasUsed: atomic.nullable() });
export type TxResult = z.infer<typeof TxResult>;
export const KillResult = TxResult;

export const PolicyPreviewRequest = z.object({ text: z.string().min(3).max(1000), parent: hex32.optional() });
export const PolicyPreview = z.object({
  /** Structured policy the model proposed; the human reviews and signs it; nothing is signed here. */
  policy: z.object({
    delegateLabel: z.string(),
    cap: atomic,
    period: z.object({ amount: atomic, seconds: z.number().int() }).nullable(),
    expiresInSeconds: z.number().int(),
    maxPerPayment: atomic.nullable(),
    payees: z.enum(["erc8004-verified", "listed"]),
    minReputation: z.number().int().min(0).max(100),
  }),
  plain: z.array(z.string()),
  warnings: z.array(z.string()),
});
export type PolicyPreview = z.infer<typeof PolicyPreview>;

export const SandboxSessionRequest = z.object({ address, captcha: z.string().optional() });
export const SandboxSession = z.object({
  address,
  /** The session key's delegation first, root last (permission-context order, without the payment leaf). */
  chain: z.array(z.record(z.string(), z.unknown())), // Delegation JSON (bigint salt as decimal string)
  cap: atomic,
  expiresAt: z.number().int(),
  vendorsUrl: z.string(),
  facilitatorUrl: z.string(),
  remaining: atomic.nullable(),
});
export type SandboxSession = z.infer<typeof SandboxSession>;

export const Settlement = z.object({
  id: z.string(),
  status: z.string(),
  finality: FinalityStage.nullable(),
  transaction: z.string().nullable(),
  explorerUrl: z.string().nullable(),
  errorMessage: z.string().nullable(),
});
export type Settlement = z.infer<typeof Settlement>;

export const RunStarted = z.object({ id: z.string(), eventsUrl: z.string() });
export const RunEvent = z.object({
  runId: z.string(),
  seq: z.number().int(),
  at: iso,
  actor: z.string(),
  step: z.string(),
  status: z.string(),
  note: z.string().nullable(),
  tx: hex32.nullable(),
  explorerUrl: z.string().nullable(),
  done: z.boolean(),
  pass: z.boolean().nullable(),
});
export type RunEvent = z.infer<typeof RunEvent>;

export const Vendor = z.object({
  key: z.string(),
  name: z.string(),
  agentId: z.string(),
  payTo: address,
  verified: z.boolean(),
  verifiedReason: z.string().nullable(),
  resourceUrl: z.string(),
  price: z.string(),
  description: z.string(),
});
export type Vendor = z.infer<typeof Vendor>;

export const SetupKernelRequest = z.object({ owner: address, initialGrant: PolicyPreview.shape.policy.optional() });
export const SetupKernelPlan = z.object({
  kernel: address, // counterfactual Kernel v3.1 address for this owner
  deployed: z.boolean(),
  /** UserOp hash the owner's wallet signs (raw ECDSA over the hash; nonce key 0 = root validator). */
  userOpHash: hex32,
  userOp: z.record(z.string(), z.unknown()),
  steps: z.array(z.string()),
});
export type SetupKernelPlan = z.infer<typeof SetupKernelPlan>;
export const SetupKernelSubmit = z.object({ userOp: z.record(z.string(), z.unknown()), signature: hex });

/** Delegation JSON as in SandboxSession.chain (bigint salt as a decimal string). */
export const RegisterDelegations = z.object({
  delegations: z.array(z.record(z.string(), z.unknown())).min(1).max(50),
  kind: z.enum(["root", "grant", "approval", "leaf"]).optional(),
  label: z.string().max(80).optional(),
});
export const RegisterDelegationsResult = z.object({ hashes: z.array(hex32) });
