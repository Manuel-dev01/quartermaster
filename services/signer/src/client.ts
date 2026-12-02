/**
 * `remoteSigner(url, token, agent)`: the SDK's DelegateSigner backed by the isolated signer process. The agent runtime
 * (and any LLM context) holds only this object: an address, a URL and a bearer token. Keys stay in the signer.
 *
 *   const research = await remoteSigner("http://127.0.0.1:7410", token, "research");
 *   await payX402(ctx, url, { chain, signer: research });            // the leaf is signed (or refused) remotely
 *
 * A refusal throws `SignerRefusal` with the signer's plain-language reason and a stable `code`.
 */
import { getAddress, type Address, type Hex, type TransactionSerializableLegacy, type TypedDataDefinition } from "viem";
import type { DelegateSigner } from "@quartermaster/sdk";
import type { Delegation } from "@quartermaster/x402-aevum";

export class SignerRefusal extends Error {
  override name = "SignerRefusal";
  constructor(
    readonly code: string,
    readonly reason: string,
    readonly delegationHash?: Hex,
    readonly realm?: Address,
  ) {
    super(`The signer refused: ${reason}`);
  }
}

export class SignerUnavailable extends Error {
  override name = "SignerUnavailable";
}

export interface RemoteSigner extends DelegateSigner {
  readonly agent: string;
  readonly kernelOwner: boolean;
  /** Raw-hash signing; the signer refuses unless this key is a Kernel owner. */
  sign(args: { hash: Hex }): Promise<Hex>;
  /** Tell the signer about a delegation granted to (or above) this agent, so it can check children against it. */
  registerDelegation(d: Delegation): Promise<Hex>;
  /** Delegations the signer knows that were granted to this agent. */
  grants(): Promise<Delegation[]>;
  /**
   * Sign a legacy (type-0) transaction under this key's tx policy (POST /sign-tx): only allowlisted contracts and
   * functions, value and gas caps. Returns the serialized signed tx, ready for eth_sendRawTransaction.
   */
  signTransaction(tx: TransactionSerializableLegacy & { chainId: number; nonce: number; to: Address }): Promise<Hex>;
}

export interface RemoteSignerOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
}

const wire = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x));

export async function remoteSigner(url: string, token: string, agent: string, o: RemoteSignerOptions = {}): Promise<RemoteSigner> {
  const base = url.replace(/\/$/, "");
  const doFetch = o.fetch ?? fetch;
  const call = async (method: "GET" | "POST", path: string, body?: unknown) => {
    let res: Response;
    try {
      res = await doFetch(`${base}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        body: body === undefined ? undefined : wire(body),
        signal: AbortSignal.timeout(o.timeoutMs ?? 30_000),
      });
    } catch (e) {
      // A timeout means the signer is up but slow (it reads the budget from the chain before signing); say so.
      const name = (e as { name?: string } | null)?.name;
      if (name === "TimeoutError" || name === "AbortError")
        throw new SignerUnavailable(`The signer at ${base} didn't answer within ${Math.round((o.timeoutMs ?? 30_000) / 1000)} s, usually because the chain RPC is slow. Nothing was paid; try again shortly.`);
      throw new SignerUnavailable(`The signer at ${base} isn't reachable.`);
    }
    const out = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (res.status === 403 && out.refused) throw new SignerRefusal(String(out.code), String(out.reason), out.delegationHash as Hex | undefined, out.realm as Address | undefined);
    if (!res.ok) throw new SignerUnavailable(`The signer answered HTTP ${res.status}: ${String(out.error ?? "no details")}`);
    return out;
  };
  const enc = encodeURIComponent(agent);
  const info = await call("GET", `/agents/${enc}`);
  const address = getAddress(String(info.address));
  const parseDelegation = (d: Record<string, unknown>): Delegation => ({
    delegate: getAddress(String(d.delegate)),
    delegator: getAddress(String(d.delegator)),
    authority: d.authority as Hex,
    caveats: (d.caveats as { enforcer: string; terms: Hex; args?: Hex }[]).map((c) => ({ enforcer: getAddress(c.enforcer), terms: c.terms, args: c.args ?? "0x" })),
    salt: BigInt(String(d.salt)),
    signature: d.signature as Hex,
  });
  return Object.freeze({
    agent,
    address,
    kernelOwner: Boolean(info.kernelOwner),
    async signTypedData(td: TypedDataDefinition): Promise<Hex> {
      if (td.primaryType !== "Delegation") throw new SignerRefusal("bad-request", "This signer only signs ERC-7710 delegations.");
      const out = await call("POST", `/agents/${enc}/sign-delegation`, { typedData: { domain: td.domain, primaryType: td.primaryType, message: td.message } });
      return out.signature as Hex;
    },
    async sign({ hash }: { hash: Hex }): Promise<Hex> {
      const out = await call("POST", `/agents/${enc}/sign-hash`, { hash });
      return out.signature as Hex;
    },
    async registerDelegation(d: Delegation): Promise<Hex> {
      const out = await call("POST", "/delegations", { delegation: d });
      return out.hash as Hex;
    },
    async signTransaction(tx: TransactionSerializableLegacy & { chainId: number; nonce: number; to: Address }): Promise<Hex> {
      const out = await call("POST", "/sign-tx", {
        agent,
        tx: { type: "legacy", chainId: tx.chainId, nonce: tx.nonce, gasPrice: tx.gasPrice ?? 0n, gas: tx.gas ?? 0n, to: tx.to, value: tx.value ?? 0n, data: tx.data ?? "0x" },
      });
      return out.signedTx as Hex;
    },
    async grants(): Promise<Delegation[]> {
      const out = (await call("GET", `/agents/${enc}/grants`)) as unknown as { delegation: Record<string, unknown> }[];
      return out.map((g) => parseDelegation(g.delegation));
    },
  });
}
