/**
 * MCP server configuration: one JSON file per connected agent. It names the chain RPC, the deployments file, the
 * vendors catalog, the agent's delegation chain (a JSON file of Delegation objects, salts as decimal strings) and
 * how to reach the agent's signer. Keys are never in this file: a signer is a qm-* keystore name (used through
 * `cast`) or the URL of the isolated signer service.
 */
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getAddress, isAddressEqual, parseUnits, type Address, type Hex } from "viem";
import { z } from "zod";
import { ROOT_AUTHORITY, delegationHash, type Delegation } from "@quartermaster/x402-aevum";

/** The repository root (packages/mcp/src → ../../..). */
export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

const ADDRESS_MSG = "must be a 0x address (0x followed by 40 hex characters)";
export const addressInput = z.string().regex(/^0x[0-9a-fA-F]{40}$/, ADDRESS_MSG);
const hexInput = z.string().regex(/^0x([0-9a-fA-F]{2})*$/, "must be 0x-prefixed hex");

/** A tUSD8 amount in human units ("0.05"), at most 6 decimals. */
export const tusdInput = z
  .string()
  .trim()
  .regex(/^\d{1,12}(\.\d{1,6})?$/, 'must be a tUSD8 amount like "0.05" (up to 6 decimals)');
export const toAtomic = (s: string): bigint => parseUnits(s, 6);

const limitsSchema = z
  .object({
    /** Most this MCP session may pay in total (tUSD8). The on-chain caps still apply on top. */
    sessionSpendCap: tusdInput.default("0.10"),
    /** Most a single pay_x402 call may pay (tUSD8). */
    maxPerPayment: tusdInput.default("0.05"),
    /** All tool calls, per session, per rolling minute. */
    callsPerMinute: z.number().int().positive().default(60),
    /** pay_x402 calls, per session, per rolling minute. */
    paymentsPerMinute: z.number().int().positive().default(10),
    /** Vendor bodies are truncated to this many characters before they're returned. */
    maxBodyChars: z.number().int().min(200).max(100_000).default(4_000),
    /** Most this session may hand on through delegate_budget and hire_agent allowances, in total (tUSD8). */
    sessionDelegationCap: tusdInput.default("0.10"),
    /**
     * How long pay_x402 keeps retrying the same payment while settlement is pending before it answers "submitted,
     * not confirmed yet" (retrying never pays twice). Keep it under the MCP client's request timeout (60 s default).
     */
    payTimeoutMs: z.number().int().min(500).max(600_000).default(45_000),
  })
  .strict();

const signerSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("cast"),
      /** A qm-* Foundry keystore under .secrets/keystores (the key is decrypted inside `cast` only). */
      name: z.string().regex(/^qm-[a-z0-9-]+$/, "must be a qm-* keystore name"),
      /** Repository holding scripts/qm-keys.sh and .secrets/ (defaults to this checkout). */
      repo: z.string().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("remote"),
      /** Base URL of the isolated signer service (services/signer). */
      url: z.string().url(),
      /** The agent name in the signer's vault (e.g. "research"). */
      agent: z.string().min(1).max(64),
      /** Module exporting `remoteSigner(url, token, agent) => Promise<DelegateSigner>` (services/signer's client). */
      module: z.string().default("@quartermaster/signer/client"),
      /** Name of an env var holding the bearer token (never the token itself). */
      tokenEnv: z.string().regex(/^[A-Z][A-Z0-9_]*$/).optional(),
      /** Or a file holding the token (e.g. the one `vault token <path>` wrote). */
      tokenFile: z.string().optional(),
      /** Register the chain with the signer at startup, root first, so its pre-sign policy can check children (default true). */
      registerChain: z.boolean().default(true),
    })
    .strict()
    .refine((s) => !!s.tokenEnv !== !!s.tokenFile, { message: "a remote signer needs exactly one of tokenEnv or tokenFile" }),
]);

const hireSchema = z
  .object({
    /** The ERC-8004 validator whose validationResponse releases the escrowed fee. */
    validator: addressInput,
    /** The provider's deadline; the fee is refundable after it. */
    deadlineHours: z.number().positive().max(24 * 30).default(2),
    /** Validator score (0..100) needed to release the fee. */
    minResponse: z.number().int().min(0).max(100).default(80),
    maxAllowance: tusdInput.optional(),
    maxFee: tusdInput.optional(),
    /** If set, only these ERC-8004 agent ids can be hired. */
    hireable: z.array(z.string().regex(/^d+$/)).optional(),
    /** The CFO approval queue (services/agents ApprovalStore). Default: QM_APPROVALS_DB or services/agents/data/approvals-<chain>.sqlite. */
    approvalsDb: z.string().optional(),
    /** How long the request stays open for the CFO. */
    approvalWaitMinutes: z.number().int().positive().max(24 * 60).default(30),
  })
  .strict();

const extractorSchema = z
  .object({
    /** Route vendor bodies through the quarantined extractor (services/agents) instead of returning them fenced. */
    enabled: z.boolean().default(false),
    /** Env var holding the DeepSeek key; when unset the server falls back to fenced bodies. */
    apiKeyEnv: z.string().regex(/^[A-Z][A-Z0-9_]*$/).default("DEEPSEEK_API_KEY"),
  })
  .strict();

const httpSchema = z
  .object({
    host: z.string().default("127.0.0.1"),
    port: z.number().int().min(1).max(65_535).default(8790),
    /** Name of an env var holding a bearer token clients must send; unset = no auth (keep host on loopback). */
    tokenEnv: z.string().regex(/^[A-Z][A-Z0-9_]*$/).optional(),
    maxSessions: z.number().int().positive().default(8),
  })
  .strict();

export const configSchema = z
  .object({
    /** HTTPS JSON-RPC (Aevum has no WebSocket), or a local fork. */
    rpcUrl: z.string().url(),
    /** deployments/<chain>.json; relative paths resolve against the config file's directory. */
    deploymentsFile: z.string(),
    /** Base URL of the vendors service (catalog at GET /). */
    vendorsUrl: z.string().url(),
    /** JSON file: Delegation[] leaf-most first, root last, or { chain: Delegation[], realm? }. */
    chainFile: z.string(),
    signer: signerSchema,
    /** A display name for the connected agent. */
    agentName: z.string().min(1).max(64).default("agent"),
    /** Treasury whose breaker governs this agent; defaults to the root delegator. */
    realm: addressInput.optional(),
    /** Check everything, sign and send nothing. */
    dryRun: z.boolean().default(false),
    /** Origins pay_x402 may call. Defaults to the vendors service's origin only. */
    allowedOrigins: z.array(z.string().url()).optional(),
    /** If set, delegate_budget only hands budget to these addresses. */
    allowedDelegates: z.array(addressInput).optional(),
    /** Where delegate_budget writes the child's chain file (ready for a sub-agent's config). */
    delegationsOutDir: z.string().optional(),
    /** JSONL file report() appends to. */
    reportsFile: z.string().optional(),
    /** ERC-8004 payee policy for pre-sign checks (the on-chain caveat is authoritative). */
    payeePolicy: z
      .object({ minScore: z.number().int().min(0).max(100), minCount: z.number().int().nonnegative(), maxAge: z.number().int().nonnegative() })
      .strict()
      .optional(),
    limits: limitsSchema.default(limitsSchema.parse({})),
    http: httpSchema.optional(),
    /** hire_agent settings; without them hire_agent refuses. */
    hire: hireSchema.optional(),
    /** Off by default: vendor bodies are returned fenced and labelled untrusted. */
    extractor: extractorSchema.optional(),
  })
  .strict();

export type McpConfig = z.infer<typeof configSchema> & { configDir: string };

export class ConfigError extends Error {}

/** Load and validate a config file; relative paths inside it resolve against its directory. */
export function loadConfig(path: string): McpConfig {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new ConfigError(`Couldn't read the config file ${path}: ${(e as Error).message}`);
  }
  return parseConfig(raw, dirname(resolve(path)));
}

export function parseConfig(raw: unknown, configDir: string): McpConfig {
  const r = configSchema.safeParse(raw);
  if (!r.success) throw new ConfigError(`The config file is invalid: ${r.error.issues.map((i) => `${i.path.join(".") || "(root)"} ${i.message}`).join("; ")}`);
  const c = r.data;
  if (toAtomic(c.limits.maxPerPayment) > toAtomic(c.limits.sessionSpendCap))
    throw new ConfigError("limits.maxPerPayment is larger than limits.sessionSpendCap.");
  return { ...c, configDir };
}

export const resolveFrom = (cfg: Pick<McpConfig, "configDir">, p: string) => (isAbsolute(p) ? p : resolve(cfg.configDir, p));

// ------------------------------------------------------------------ delegation chain file

const caveatSchema = z.object({ enforcer: addressInput, terms: hexInput, args: hexInput.default("0x") });
const delegationSchema = z.object({
  delegate: addressInput,
  delegator: addressInput,
  authority: z.string().regex(/^0x[0-9a-fA-F]{64}$/, "must be a 32-byte hex hash"),
  caveats: z.array(caveatSchema),
  salt: z.union([z.string().regex(/^\d+$/, "salt must be a decimal string"), z.number().int().nonnegative()]),
  signature: hexInput,
});
const chainFileSchema = z.union([z.array(delegationSchema).min(1), z.object({ chain: z.array(delegationSchema).min(1), realm: addressInput.optional() })]);

export interface ChainFile {
  chain: Delegation[];
  realm?: Address;
}

/** Parse a chain file and check that the links connect (leaf-most first, root last). */
export function parseChain(raw: unknown): ChainFile {
  const r = chainFileSchema.safeParse(raw);
  if (!r.success) throw new ConfigError(`The delegation chain file is invalid: ${r.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`);
  const list = Array.isArray(r.data) ? r.data : r.data.chain;
  const realm = Array.isArray(r.data) ? undefined : r.data.realm;
  const chain: Delegation[] = list.map((d) => ({
    delegate: getAddress(d.delegate),
    delegator: getAddress(d.delegator),
    authority: d.authority as Hex,
    caveats: d.caveats.map((c) => ({ enforcer: getAddress(c.enforcer), terms: c.terms as Hex, args: c.args as Hex })),
    salt: BigInt(d.salt),
    signature: d.signature as Hex,
  }));
  const root = chain[chain.length - 1]!;
  if (root.authority.toLowerCase() !== ROOT_AUTHORITY) throw new ConfigError("The last delegation in the chain file must be the root grant (ROOT_AUTHORITY).");
  for (let i = 0; i < chain.length - 1; i++) {
    const child = chain[i]!;
    const parent = chain[i + 1]!;
    if (child.authority.toLowerCase() !== delegationHash(parent).toLowerCase())
      throw new ConfigError(`Chain link ${i} doesn't point at link ${i + 1} (authority mismatch): list the chain leaf-most first, root last.`);
    if (!isAddressEqual(child.delegator, parent.delegate)) throw new ConfigError(`Chain link ${i} is signed by ${child.delegator}, but link ${i + 1} delegates to ${parent.delegate}.`);
  }
  return { chain, realm: realm ? getAddress(realm) : undefined };
}

export function loadChain(path: string): ChainFile {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new ConfigError(`Couldn't read the delegation chain file ${path}: ${(e as Error).message}`);
  }
  return parseChain(raw);
}

/** JSON with bigints as decimal strings (the chain-file format). */
export const toJson = (v: unknown, space?: number) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x), space);
