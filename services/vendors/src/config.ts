/** Vendors configuration: payees and agent ids come from the ERC-8004 registration record, not from code. */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getAddress, type Address } from "viem";
import { z } from "zod";
import type { VendorKey } from "./catalog";

const here = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(here, "../../..");

const agentSchema = z.object({ agentId: z.number().int().nonnegative(), name: z.string(), wallet: z.string().regex(/^0x[0-9a-fA-F]{40}$/) });
const agentsFileSchema = z.looseObject({
  chainId: z.number().int(),
  identity: z.string(),
  marketdata: agentSchema,
  webresearch: agentSchema,
  translator: agentSchema,
  shadydata: agentSchema,
});

export interface RegisteredVendor {
  agentId: bigint;
  name: string;
  wallet: Address;
}

export interface VendorsConfig {
  host: string;
  port: number;
  facilitatorUrl: string;
  /** Public base URL the resources are reported under (defaults to http://host:port). */
  publicUrl: string;
  chainId: number;
  identityRegistry: Address;
  vendors: Record<VendorKey, RegisteredVendor>;
  /** Which transfer methods to offer, in preference order. */
  methods: ("eip3009" | "erc7710")[];
  /** Browser origins allowed to pay from the page (the judge sandbox). Default: any ("*"). */
  corsOrigins?: string[];
}

export function loadAgents(path: string) {
  const f = agentsFileSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  const v = (k: VendorKey): RegisteredVendor => ({ agentId: BigInt(f[k].agentId), name: f[k].name, wallet: getAddress(f[k].wallet) });
  return {
    chainId: f.chainId,
    identityRegistry: getAddress(f.identity),
    vendors: { marketdata: v("marketdata"), webresearch: v("webresearch"), translator: v("translator"), shadydata: v("shadydata") },
  };
}

export function readConfig(env: NodeJS.ProcessEnv = process.env): VendorsConfig {
  const host = env.QM_VENDORS_HOST ?? "127.0.0.1";
  const port = Number(env.QM_VENDORS_PORT ?? 4100);
  const agents = loadAgents(env.QM_AGENTS_FILE ?? resolve(REPO, "deployments/44005.agents.json"));
  const methods = (env.QM_VENDORS_METHODS ?? "erc7710,eip3009").split(",").map((s) => s.trim()) as VendorsConfig["methods"];
  for (const m of methods) if (m !== "eip3009" && m !== "erc7710") throw new Error(`QM_VENDORS_METHODS: unknown method "${m}".`);
  return {
    host,
    port,
    facilitatorUrl: env.QM_FACILITATOR_URL ?? "http://127.0.0.1:8402",
    publicUrl: (env.QM_VENDORS_PUBLIC_URL ?? `http://localhost:${port}`).replace(/\/$/, ""),
    methods,
    corsOrigins: (env.QM_CORS_ORIGINS ?? "*").split(",").map((o) => o.trim()).filter(Boolean),
    ...agents,
  };
}
