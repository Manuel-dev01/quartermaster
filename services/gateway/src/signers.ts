/**
 * The gateway's keys, all held by the isolated signer (services/signer); this process holds a URL, a bearer token
 * and addresses only.
 *   cfo       Kernel owner of the demo treasury: signs CFO approvals (raw-hash, ERC-1271)
 *   guardian  breaker calls only (POST /sign-tx, guardian tx policy)
 *   ops       the setup wizard's handleOps and escrow funding (POST /sign-tx, ops tx policy); never the facilitator's
 *             relayer, so their nonces can't clash
 *   sandbox   the sandbox issuer: signs typed redelegations to visitors under the signer's pre-sign policy
 */
import { remoteSigner, type RemoteSigner } from "@quartermaster/signer";
import { HttpError } from "./util";

export type KeyRole = "cfo" | "guardian" | "ops" | "issuer";

export interface SignerHub {
  get(role: KeyRole): Promise<RemoteSigner>;
  /** Whether the signer is configured at all (health). */
  configured: boolean;
  url?: string;
  /** Names → addresses the signer knows (for labels); [] when unreachable. */
  list(): Promise<{ name: string; address: string }[]>;
}

export function signerHub(o: { url?: string; token?: string; names: Record<KeyRole, string>; fetch?: typeof fetch }): SignerHub {
  const cache = new Map<KeyRole, Promise<RemoteSigner>>();
  return {
    configured: Boolean(o.url && o.token),
    url: o.url,
    get(role) {
      if (!o.url || !o.token) throw new HttpError(503, "The signer isn't configured on this gateway (QM_SIGNER_URL, QM_SIGNER_TOKEN_FILE).");
      let p = cache.get(role);
      if (!p) {
        p = remoteSigner(o.url, o.token, o.names[role], { fetch: o.fetch }).catch((e: unknown) => {
          cache.delete(role);
          throw new HttpError(503, `The ${role} key isn't available from the signer: ${e instanceof Error ? e.message : String(e)}`);
        });
        cache.set(role, p);
      }
      return p;
    },
    async list() {
      if (!o.url || !o.token) return [];
      try {
        const r = await (o.fetch ?? fetch)(`${o.url}/agents`, { headers: { authorization: `Bearer ${o.token}` }, signal: AbortSignal.timeout(5_000) });
        return r.ok ? ((await r.json()) as { name: string; address: string }[]) : [];
      } catch {
        return [];
      }
    },
  };
}
