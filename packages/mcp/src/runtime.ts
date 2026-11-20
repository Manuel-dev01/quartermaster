/**
 * Everything the tools share: the SDK context, the agent's delegation chain and signer, and the config. Built once
 * per process. Tests inject a context, signer and fetch.
 */
import { readFileSync } from "node:fs";
import { getAddress, isAddressEqual, type Address } from "viem";
import { createContext, type DelegateSigner, type PayeePolicy, type QmContext } from "@quartermaster/sdk";
import type { Delegation } from "@quartermaster/x402-aevum";
import { ConfigError, loadChain, resolveFrom, type McpConfig } from "./config";
import { loadExtractor, type Extract } from "./external";
import { makeSigner, registerChain } from "./signers";

export interface Runtime {
  cfg: McpConfig;
  ctx: QmContext;
  /** Leaf-most first (this agent's own grant), root last. */
  chain: Delegation[];
  signer: DelegateSigner;
  realm: Address;
  payeePolicy?: PayeePolicy;
  /** Origins pay_x402 may call. */
  allowedOrigins: string[];
  fetch: typeof fetch;
  now: () => bigint;
  /** The quarantined extractor, when enabled in the config and a key is available. */
  extract?: Extract;
  /** Startup notes worth logging (never secrets). */
  notes: string[];
}

export interface RuntimeOverrides {
  ctx?: QmContext;
  signer?: DelegateSigner;
  chain?: Delegation[];
  fetch?: typeof fetch;
  now?: () => bigint;
  extract?: Extract;
}

export async function createRuntime(cfg: McpConfig, o: RuntimeOverrides = {}): Promise<Runtime> {
  let ctx = o.ctx;
  if (!ctx) {
    let deployments: Record<string, unknown>;
    try {
      deployments = JSON.parse(readFileSync(resolveFrom(cfg, cfg.deploymentsFile), "utf8"));
    } catch (e) {
      throw new ConfigError(`Couldn't read the deployments file ${cfg.deploymentsFile}: ${(e as Error).message}`);
    }
    ctx = await createContext({ rpcUrl: cfg.rpcUrl, deployments });
  }
  const file = o.chain ? { chain: o.chain, realm: undefined } : loadChain(resolveFrom(cfg, cfg.chainFile));
  const chain = file.chain;
  const signer = o.signer ?? (await makeSigner(cfg));
  if (!isAddressEqual(signer.address, chain[0]!.delegate))
    throw new ConfigError(`The signer is ${signer.address}, but the chain's leaf delegation is to ${chain[0]!.delegate}: this signer can't spend it.`);
  const realm = getAddress(cfg.realm ?? file.realm ?? chain[chain.length - 1]!.delegator);
  const allowedOrigins = (cfg.allowedOrigins ?? [cfg.vendorsUrl]).map((u) => new URL(u).origin);
  const notes: string[] = [];
  if (!o.signer && cfg.signer.kind === "remote" && cfg.signer.registerChain) {
    const n = await registerChain(signer, chain);
    if (n) notes.push(`registered ${n} chain link(s) with the remote signer`);
  }
  let extract = o.extract;
  if (!extract && cfg.extractor?.enabled) {
    const ex = await loadExtractor(cfg);
    extract = ex.extract;
    if (ex.note) notes.push(ex.note);
    else notes.push("vendor bodies go through the quarantined extractor");
  }
  return {
    cfg,
    ctx,
    chain,
    signer,
    realm,
    payeePolicy: cfg.payeePolicy ? { ...cfg.payeePolicy, minCount: BigInt(cfg.payeePolicy.minCount) } : undefined,
    allowedOrigins,
    fetch: o.fetch ?? fetch,
    now: o.now ?? (() => BigInt(Math.floor(Date.now() / 1000))),
    extract,
    notes,
  };
}
