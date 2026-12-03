/**
 * One-time setup for the judge sandbox: the treasury owner (qm-cfo, via Foundry's `cast` and its keystore, read by
 * path inside `cast` only) signs the sandbox issuer's root grant. Off-chain signature: free, nothing is broadcast.
 *
 *   pnpm --filter @quartermaster/gateway sandbox:bootstrap -- [--issuer 0x…] [--cap 1] [--per-day 0.5]
 *        [--expires 2026-12-31T23:59:59Z] [--out services/gateway/data/sandbox-root.json] [--no-register]
 *        [--owner-from-signer cfo]
 *
 * --owner-from-signer <key>: sign as that key in the signer's vault (it must be a Kernel owner there) instead of the
 * qm-cfo keystore. The Docker fork stack uses it: its throwaway vault "cfo" is made the treasury's owner on the fork.
 *
 * The issuer defaults to the signer's `sandbox` key (QM_SIGNER_URL + QM_SIGNER_TOKEN_FILE, GET /agents/sandbox); the
 * grant is then registered with the signer (POST /delegations) so it can check the sessions it signs against it.
 * Env: QM_RPC_URL, QM_TREASURY, QM_DEPLOYMENTS_FILE, QM_GATEWAY_CFO_QM (default qm-cfo).
 */
import { formatUnits, getAddress, parseUnits, type Address } from "viem";
import { castSigner, type DelegateSigner } from "@quartermaster/sdk";
import { remoteSigner } from "@quartermaster/signer";
import { makeContext } from "../src/chain";
import { REPO, readGatewayConfig } from "../src/config";
import { SANDBOX_DEFAULTS, bootstrapSandbox, writeSandboxRoot } from "../src/bootstrap";
import { delegationToJson } from "../src/registry";

const argv = process.argv.slice(2);
const flag = (n: string) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 ? argv[i + 1] : undefined;
};

async function main() {
  const cfg = readGatewayConfig();
  const ctx = await makeContext(cfg.rpcUrl, cfg.deploymentsFile, cfg.rpcTimeoutMs);
  if (ctx.chainId !== 44005 && ctx.chainId !== 440050) throw new Error(`${cfg.rpcUrl} is chain ${ctx.chainId}, not Aevum or its fork.`);
  const auth = cfg.signerToken ? { authorization: `Bearer ${cfg.signerToken}` } : undefined;
  let issuer: Address | undefined = flag("issuer") ? getAddress(flag("issuer")!) : undefined;
  if (!issuer) {
    if (!cfg.signerUrl || !auth) throw new Error("Give --issuer 0x…, or set QM_SIGNER_URL and QM_SIGNER_TOKEN_FILE so I can read the signer's sandbox key.");
    const r = await fetch(`${cfg.signerUrl}/agents/${encodeURIComponent(cfg.keys.issuer)}`, { headers: auth });
    if (!r.ok) throw new Error(`The signer has no "${cfg.keys.issuer}" key (HTTP ${r.status}); create it with: pnpm --filter @quartermaster/signer vault generate ${cfg.keys.issuer}`);
    issuer = getAddress(((await r.json()) as { address: string }).address);
  }
  const fromSigner = flag("owner-from-signer");
  let owner: DelegateSigner;
  if (fromSigner) {
    if (!cfg.signerUrl || !cfg.signerToken) throw new Error("--owner-from-signer needs QM_SIGNER_URL and QM_SIGNER_TOKEN_FILE.");
    owner = await remoteSigner(cfg.signerUrl, cfg.signerToken, fromSigner);
  } else owner = castSigner(process.env.QM_GATEWAY_CFO_QM ?? "qm-cfo", REPO);
  const cap = flag("cap") ? parseUnits(flag("cap")!, 6) : SANDBOX_DEFAULTS.cap;
  const perDay = flag("per-day") ? parseUnits(flag("per-day")!, 6) : SANDBOX_DEFAULTS.perDay;
  const expiresAt = flag("expires") ? BigInt(Math.floor(Date.parse(flag("expires")!) / 1000)) : SANDBOX_DEFAULTS.expiresAt;
  const root = await bootstrapSandbox(ctx, { treasury: cfg.treasury, owner, issuer, cap, perDay, expiresAt, payeePolicy: SANDBOX_DEFAULTS.payeePolicy });
  const out = flag("out") ?? cfg.sandbox.rootFile;
  const written = writeSandboxRoot(out, ctx, root, issuer);
  console.log(`Sandbox root grant signed by ${owner.address} (treasury ${cfg.treasury} → issuer ${issuer}):`);
  for (const l of written.plain) console.log(`  ${l}`);
  console.log(`  cap ${formatUnits(cap, 6)} tUSD8, ${formatUnits(perDay, 6)} tUSD8/day, expires ${new Date(Number(expiresAt) * 1000).toISOString()}`);
  console.log(`  hash ${written.hash}\n  written to ${out}`);
  if (!argv.includes("--no-register") && cfg.signerUrl && auth) {
    const r = await fetch(`${cfg.signerUrl}/delegations`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ delegation: delegationToJson(root) }) });
    console.log(r.ok ? "  registered with the signer" : `  the signer didn't register it (HTTP ${r.status}): ${JSON.stringify(await r.json().catch(() => ({})))}`);
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
});
