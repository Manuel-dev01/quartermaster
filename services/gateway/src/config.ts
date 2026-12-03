/**
 * Gateway configuration, read only from the environment (docs/api/gateway.md#configuration has the full table). Secrets (tokens) are
 * referenced by *path* (`..._FILE`); a plain env value is accepted too for hosting platforms that inject secrets as
 * env vars. Nothing here is ever logged.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getAddress, type Address } from "viem";

const here = dirname(fileURLToPath(import.meta.url));
export const REPO = resolve(here, "../../..");
export const GATEWAY_DIR = resolve(here, "..");

export interface SandboxConfig {
  /** Atomic tUSD8 per session (default 0.05). */
  cap: bigint;
  ttlSeconds: number;
  /** Atomic tUSD8 the gateway may hand out per UTC day across all sessions (off-chain budget). */
  dailyBudget: bigint;
  perIpPerHour: number;
  globalPerMinute: number;
  /** File with the issuer's root grant (written by scripts/sandbox-bootstrap.ts). */
  rootFile: string;
  /** Optional captcha hook (Turnstile / hCaptcha `siteverify`-compatible). */
  captchaVerifyUrl?: string;
  captchaSecret?: string;
}

export interface GatewayConfig {
  host: string;
  port: number;
  rpcUrl: string;
  rpcTimeoutMs: number;
  deploymentsFile: string;
  agentsFile: string;
  treasury: Address;
  /** Where the gateway talks to services (server-side). */
  facilitatorUrl: string;
  vendorsUrl: string;
  /** Where a browser reaches them (sandbox sessions). Defaults to the server-side URLs. */
  facilitatorPublicUrl: string;
  vendorsPublicUrl: string;
  indexerUrl?: string;
  receiptsUrl?: string;
  watchtowerUrl?: string;
  watchtowerToken?: string;
  signerUrl?: string;
  signerToken?: string;
  /** Signer-vault names of the keys the gateway uses. */
  keys: { cfo: string; guardian: string; ops: string; issuer: string };
  adminTokens: string[];
  dbPath: string;
  approvalsDb?: string;
  corsOrigins: string[];
  trustProxy: boolean;
  trustedHops: number;
  /** Broadcasting on Aevum 44005 needs QM_GATEWAY_LIVE=1 (kills, escrow funding, setup submits, runs). */
  live: boolean;
  treeCacheMs: number;
  treeHideAfterSeconds: number;
  runCooldownSeconds: number;
  runTimeoutSeconds: number;
  escrowGraceMs: number;
  approveWaitMs: number;
  sandbox: SandboxConfig;
  facilitatorDb?: string;
  observePollMs: number;
  addressesFile?: string;
  labels: Record<string, string>;
  deepseekApiKey?: string;
  policyPerIpPerHour: number;
  /** QM_GATEWAY_PUBLIC_SHOWCASE=1: anyone may start a showcase run (capped per day and per IP). */
  publicShowcase?: { perDay: number; perIpPerDay: number };
  setupPerIpPerHour: number;
  setupGlobalPerHour: number;
  explorerTx: string;
  /** Shown in /api/org when the signer is unreachable. */
  cfoAddress?: Address;
  guardianAddress?: Address;
  showcaseArgs: string[];
  redteamArgs: string[];
}

const firstLine = (path: string) => readFileSync(path, "utf8").split(/\r?\n/)[0]!.trim();
const secret = (env: NodeJS.ProcessEnv, name: string): string | undefined => {
  const file = env[`${name}_FILE`];
  if (file) return firstLine(file);
  const v = env[name];
  return v ? v.trim() : undefined;
};
const num = (v: string | undefined, d: number) => (v === undefined || v === "" ? d : Number(v));
const big = (v: string | undefined, d: bigint) => (v === undefined || v === "" ? d : BigInt(v));
const url = (v: string | undefined) => (v ? v.replace(/\/+$/, "") : undefined);

function defaultTreasury(): Address {
  const p = resolve(REPO, "docs/evidence/g1-44005-a.json");
  if (!existsSync(p)) throw new Error("Set QM_TREASURY (the Kernel v3.1 treasury address).");
  return getAddress(JSON.parse(readFileSync(p, "utf8")).treasury as string);
}

export function readGatewayConfig(env: NodeJS.ProcessEnv = process.env): GatewayConfig {
  const facilitatorUrl = url(env.QM_FACILITATOR_URL) ?? "http://127.0.0.1:8402";
  const vendorsUrl = url(env.QM_VENDORS_URL) ?? "http://127.0.0.1:4100";
  const admin = secret(env, "QM_GATEWAY_ADMIN_TOKEN");
  const adminTokens = admin ? [admin] : [];
  for (const t of adminTokens) if (t.length < 24) throw new Error("QM_GATEWAY_ADMIN_TOKEN must be at least 24 characters.");
  return {
    host: env.QM_GATEWAY_HOST ?? "127.0.0.1",
    port: num(env.QM_GATEWAY_PORT ?? env.PORT, 4500),
    rpcUrl: env.QM_RPC_URL ?? "https://rpc-test.qday.info",
    rpcTimeoutMs: num(env.QM_RPC_TIMEOUT_MS, 20_000),
    deploymentsFile: env.QM_DEPLOYMENTS_FILE ?? resolve(REPO, "deployments/44005.json"),
    agentsFile: env.QM_AGENTS_FILE ?? resolve(REPO, "deployments/44005.agents.json"),
    treasury: env.QM_TREASURY ? getAddress(env.QM_TREASURY) : defaultTreasury(),
    facilitatorUrl,
    vendorsUrl,
    facilitatorPublicUrl: url(env.QM_FACILITATOR_PUBLIC_URL) ?? facilitatorUrl,
    vendorsPublicUrl: url(env.QM_VENDORS_PUBLIC_URL) ?? vendorsUrl,
    indexerUrl: url(env.QM_INDEXER_URL),
    receiptsUrl: url(env.QM_RECEIPTS_URL),
    watchtowerUrl: url(env.QM_WATCHTOWER_URL),
    watchtowerToken: secret(env, "QM_WATCHTOWER_TOKEN"),
    signerUrl: url(env.QM_SIGNER_URL),
    signerToken: secret(env, "QM_SIGNER_TOKEN"),
    keys: {
      cfo: env.QM_GATEWAY_CFO_KEY ?? "cfo",
      guardian: env.QM_GATEWAY_GUARDIAN_KEY ?? "guardian",
      ops: env.QM_GATEWAY_OPS_KEY ?? "ops",
      issuer: env.QM_SANDBOX_ISSUER_KEY ?? "sandbox",
    },
    adminTokens,
    dbPath: env.QM_GATEWAY_DB ?? resolve(GATEWAY_DIR, "data/gateway.sqlite"),
    approvalsDb: env.QM_APPROVALS_DB,
    corsOrigins: (env.QM_GATEWAY_CORS_ORIGINS ?? "*")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    trustProxy: env.QM_GATEWAY_TRUST_PROXY === "1",
    trustedHops: num(env.QM_GATEWAY_TRUSTED_HOPS, 1),
    live: env.QM_GATEWAY_LIVE === "1",
    treeCacheMs: num(env.QM_GATEWAY_TREE_CACHE_MS, 2_000),
    treeHideAfterSeconds: num(env.QM_GATEWAY_TREE_HIDE_AFTER_S, 24 * 3_600),
    runCooldownSeconds: num(env.QM_GATEWAY_RUN_COOLDOWN_S, 120),
    runTimeoutSeconds: num(env.QM_GATEWAY_RUN_TIMEOUT_S, 900),
    escrowGraceMs: num(env.QM_GATEWAY_ESCROW_GRACE_MS, 5_000),
    approveWaitMs: num(env.QM_GATEWAY_APPROVE_WAIT_MS, 30_000),
    sandbox: {
      cap: big(env.QM_SANDBOX_CAP, 50_000n),
      ttlSeconds: num(env.QM_SANDBOX_TTL_S, 1_800),
      dailyBudget: big(env.QM_SANDBOX_DAILY_BUDGET, 1_000_000n),
      perIpPerHour: num(env.QM_SANDBOX_IP_PER_HOUR, 5),
      globalPerMinute: num(env.QM_SANDBOX_GLOBAL_PER_MIN, 20),
      rootFile: env.QM_SANDBOX_ROOT_FILE ?? resolve(GATEWAY_DIR, "data/sandbox-root.json"),
      captchaVerifyUrl: env.QM_SANDBOX_CAPTCHA_VERIFY_URL,
      captchaSecret: secret(env, "QM_SANDBOX_CAPTCHA_SECRET"),
    },
    facilitatorDb: env.QM_FACILITATOR_DB,
    observePollMs: num(env.QM_GATEWAY_OBSERVE_POLL_MS, 5_000),
    addressesFile: env.QM_GATEWAY_ADDRESSES_FILE,
    labels: env.QM_GATEWAY_LABELS ? (JSON.parse(env.QM_GATEWAY_LABELS) as Record<string, string>) : {},
    deepseekApiKey: env.DEEPSEEK_API_KEY,
    policyPerIpPerHour: num(env.QM_GATEWAY_POLICY_IP_PER_HOUR, 30),
    publicShowcase: env.QM_GATEWAY_PUBLIC_SHOWCASE === "1" ? { perDay: num(env.QM_GATEWAY_PUBLIC_SHOWCASE_PER_DAY, 8), perIpPerDay: num(env.QM_GATEWAY_PUBLIC_SHOWCASE_PER_IP, 2) } : undefined,
    setupPerIpPerHour: num(env.QM_GATEWAY_SETUP_IP_PER_HOUR, 5),
    setupGlobalPerHour: num(env.QM_GATEWAY_SETUP_GLOBAL_PER_HOUR, 30),
    explorerTx: env.QM_EXPLORER_TX ?? "https://explorer-test.qday.info/tx/",
    cfoAddress: env.QM_GATEWAY_CFO_ADDRESS ? getAddress(env.QM_GATEWAY_CFO_ADDRESS) : undefined,
    guardianAddress: env.QM_GATEWAY_GUARDIAN_ADDRESS ? getAddress(env.QM_GATEWAY_GUARDIAN_ADDRESS) : undefined,
    showcaseArgs: (env.QM_GATEWAY_SHOWCASE_ARGS ?? "").split(" ").filter(Boolean),
    redteamArgs: (env.QM_GATEWAY_REDTEAM_ARGS ?? "").split(" ").filter(Boolean),
  };
}
