/**
 * One-time setup for the soak (the lead runs it): the treasury owner, qm-cfo via Foundry's `cast` (the keystore is read
 * by path inside `cast` only), signs the soak's root grant(s). Off-chain signatures: free, nothing is broadcast.
 *
 *   tree (default, 3-link payments, the org chart):
 *     pnpm --filter @quartermaster/soak bootstrap -- --lead 0x<soak-lead>
 *   flat (2-link payments, less gas): one root per agent, cap and daily limit split evenly
 *     pnpm --filter @quartermaster/soak bootstrap -- --flat --agents 0x<soak-1>,0x<soak-2>,0x<soak-3>
 *
 *   options: [--cap 0.15] [--per-day 0.12] [--expires 2026-12-15T23:59:59Z] [--out <file>]
 *            [--min-score 80] [--register]   (--register: also POST the roots to QM_SIGNER_URL, for a local signer)
 *
 * Addresses can also be read from a reachable signer (QM_SIGNER_URL + QM_SOAK_SIGNER_TOKEN_FILE): --lead-from-signer,
 * --agents-from-signer (names from QM_SOAK_LEAD / QM_SOAK_AGENTS). On Railway the signer is loopback-only, so pass the
 * addresses printed by `vault list` inside the container.
 * Env: QM_RPC_URL (default Aevum), QM_TREASURY (default: docs/evidence/g1-44005-a.json), QM_DEPLOYMENTS_FILE,
 *      QM_SOAK_CFO_QM (default qm-cfo).
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { formatUnits, getAddress, parseUnits, type Address } from "viem";
import { castSigner } from "@quartermaster/sdk";
import type { Delegation } from "@quartermaster/x402-aevum";
import { REPO, readConfig } from "../src/config";
import { SOAK_DEFAULTS, delegationToJson, grantSoakRoot, writeRootFile, type SoakMode } from "../src/root";
import { makeContext } from "../src/setup";

const argv = process.argv.slice(2);
const flag = (n: string) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const has = (n: string) => argv.includes(`--${n}`);

async function signerAddress(url: string, token: string, name: string): Promise<Address> {
  const r = await fetch(`${url}/agents/${encodeURIComponent(name)}`, { headers: { authorization: `Bearer ${token}` } });
  if (!r.ok) throw new Error(`The signer has no "${name}" key (HTTP ${r.status}); create it with: vault generate ${name}`);
  return getAddress(((await r.json()) as { address: string }).address);
}

async function main() {
  const cfg = readConfig();
  const ctx = await makeContext(cfg);
  if (ctx.chainId !== 44005 && ctx.chainId !== 440050) throw new Error(`${cfg.rpcUrl} is chain ${ctx.chainId}, not Aevum (44005) or its fork (440050).`);
  const treasury = process.env.QM_TREASURY
    ? getAddress(process.env.QM_TREASURY)
    : (() => {
        const p = resolve(REPO, "docs/evidence/g1-44005-a.json");
        if (!existsSync(p)) throw new Error("Set QM_TREASURY (the Kernel v3.1 treasury address).");
        return getAddress(JSON.parse(readFileSync(p, "utf8")).treasury as string);
      })();
  const mode: SoakMode = has("flat") ? "flat" : "tree";
  const needSigner = () => {
    if (!cfg.signerToken) throw new Error("Reading addresses from the signer needs QM_SIGNER_URL and QM_SOAK_SIGNER_TOKEN_FILE.");
    return cfg.signerToken;
  };
  let delegates: Address[];
  if (mode === "tree") {
    const lead = flag("lead") ? getAddress(flag("lead")!) : has("lead-from-signer") ? await signerAddress(cfg.signerUrl, needSigner(), cfg.lead) : undefined;
    if (!lead) throw new Error("Give --lead 0x… (the soak-lead key's address from `vault list`), or --lead-from-signer.");
    delegates = [lead];
  } else {
    const list = flag("agents");
    delegates = list
      ? list.split(",").map((a) => getAddress(a.trim()))
      : has("agents-from-signer")
        ? await Promise.all(cfg.agents.map((n) => signerAddress(cfg.signerUrl, needSigner(), n)))
        : [];
    if (!delegates.length || delegates.length > 8) throw new Error("Give --agents 0xA,0xB,0xC (1 to 8 soak agent addresses), or --agents-from-signer.");
    if (new Set(delegates.map((d) => d.toLowerCase())).size !== delegates.length) throw new Error("--agents has duplicates.");
  }
  if (delegates.some((d) => d.toLowerCase() === treasury.toLowerCase())) throw new Error("A soak key can't be the treasury itself.");

  const cap = flag("cap") ? parseUnits(flag("cap")!, 6) : SOAK_DEFAULTS.cap;
  const perDay = flag("per-day") ? parseUnits(flag("per-day")!, 6) : SOAK_DEFAULTS.perDay;
  const expiresAt = flag("expires") ? BigInt(Math.floor(Date.parse(flag("expires")!) / 1000)) : SOAK_DEFAULTS.expiresAt;
  const payeePolicy = { ...SOAK_DEFAULTS.payeePolicy, ...(flag("min-score") ? { minScore: Number(flag("min-score")) } : {}) };
  const n = BigInt(delegates.length);
  const owner = castSigner(process.env.QM_SOAK_CFO_QM ?? "qm-cfo", REPO);
  const roots: Delegation[] = [];
  for (const delegate of delegates)
    roots.push(await grantSoakRoot(ctx, { treasury, owner, delegate, cap: cap / n, perDay: perDay / n, expiresAt, payeePolicy }));

  const out = flag("out") ?? resolve(REPO, `services/soak/data/soak-root-${ctx.chainId}.json`);
  const written = writeRootFile(out, ctx, mode, roots);
  console.log(`Soak root grant${roots.length > 1 ? "s" : ""} (${mode}) signed by ${owner.address} for treasury ${treasury}:`);
  for (const r of written.roots) {
    console.log(`  → ${r.delegate}  ${r.hash}`);
    for (const l of r.plain) console.log(`      ${l}`);
  }
  console.log(`  total cap ${formatUnits(cap, 6)} tUSD8, ${formatUnits(perDay, 6)} tUSD8/day, expires ${new Date(Number(expiresAt) * 1000).toISOString()}`);
  console.log(`  run ${written.hash}\n  written to ${out}`);
  console.log(`  Railway: set QM_FILE_SOAK_ROOT_JSON_B64 to the base64 of that file (not a secret: only its delegates can use it).`);
  if (has("register")) {
    const token = needSigner();
    for (const d of roots) {
      const r = await fetch(`${cfg.signerUrl}/delegations`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ delegation: delegationToJson(d) }) });
      console.log(r.ok ? `  registered ${d.delegate} with the signer` : `  the signer didn't register it (HTTP ${r.status})`);
    }
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
});
