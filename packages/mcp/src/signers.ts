/**
 * The agent's signer, behind the SDK's DelegateSigner interface. The MCP server never sees a key:
 *  - "cast": a qm-* Foundry keystore, decrypted inside the `cast` process only (castSigner).
 *  - "remote": the isolated signer service (services/signer), through its client's `remoteSigner(url, token, agent)`.
 *    Its pre-sign policy mirrors the on-chain caveats; a refusal comes back as a plain-language error.
 * A dry-run signer refuses to sign, which stops the SDK's own pre-sign checks at the exact point of signing.
 */
import { readFileSync } from "node:fs";
import { getAddress, type Hex, type TypedDataDefinition } from "viem";
import { castSigner, type DelegateSigner } from "@quartermaster/sdk";
import type { Delegation } from "@quartermaster/x402-aevum";
import { REPO, resolveFrom, type McpConfig } from "./config";

/** What a remote signer may add to DelegateSigner (services/signer's RemoteSigner). */
export interface RegisteringSigner extends DelegateSigner {
  registerDelegation?(d: Delegation): Promise<Hex>;
}

type RemoteFactory = (url: string, token: string, agent: string) => Promise<RegisteringSigner>;

export async function makeSigner(cfg: McpConfig, load: (spec: string) => Promise<Record<string, unknown>> = (m) => import(m)): Promise<RegisteringSigner> {
  const s = cfg.signer;
  if (s.kind === "cast") return castSigner(s.name, s.repo ? resolveFrom(cfg, s.repo) : REPO);
  let mod: Record<string, unknown>;
  try {
    mod = await load(s.module);
  } catch {
    throw new Error(`The remote signer client "${s.module}" couldn't be loaded. Add it as a dependency of @quartermaster/mcp, or use a "cast" signer.`);
  }
  const make = mod.remoteSigner as RemoteFactory | undefined;
  if (typeof make !== "function") throw new Error(`"${s.module}" doesn't export remoteSigner().`);
  let token: string | undefined;
  if (s.tokenEnv) {
    token = process.env[s.tokenEnv];
    if (!token) throw new Error(`The signer token env var ${s.tokenEnv} isn't set.`);
  } else if (s.tokenFile) {
    try {
      token = readFileSync(resolveFrom(cfg, s.tokenFile), "utf8").trim();
    } catch {
      throw new Error(`Couldn't read the signer token file ${s.tokenFile}.`);
    }
  }
  const signer = await make(s.url, token!, s.agent);
  if (!signer || typeof signer.signTypedData !== "function" || typeof signer.address !== "string")
    throw new Error("remoteSigner() didn't return a DelegateSigner (address + signTypedData).");
  // Keep the object as is (it's frozen and its methods close over the connection); just normalise the address check.
  getAddress(signer.address);
  return signer;
}

/** Tell a remote signer about the agent's chain, root first, so its pre-sign policy can check what it signs. */
export async function registerChain(signer: RegisteringSigner, chain: readonly Delegation[]): Promise<number> {
  if (typeof signer.registerDelegation !== "function") return 0;
  let n = 0;
  for (const d of [...chain].reverse()) {
    try {
      await signer.registerDelegation(d);
      n++;
    } catch (e) {
      throw new Error(`The signer wouldn't accept link ${chain.length - n} of the chain: ${(e as Error).message}`);
    }
  }
  return n;
}

/** Thrown by the dry-run signer: carries what would have been signed. */
export class DryRunStop extends Error {
  constructor(readonly typedData: TypedDataDefinition) {
    super("dry run: nothing was signed");
  }
}

export function dryRunSigner(real: Pick<DelegateSigner, "address">): DelegateSigner {
  return {
    address: real.address,
    signTypedData: async (td) => {
      throw new DryRunStop(td);
    },
    sign: async () => {
      throw new DryRunStop({ types: {}, primaryType: "", message: {} } as unknown as TypedDataDefinition);
    },
  };
}
