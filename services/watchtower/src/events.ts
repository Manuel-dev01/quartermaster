/**
 * Incoming denial reports, normalised to `{agent, delegationHash, realm, reason, source, kind, at}`.
 *
 * Sources: the signer (already normalised), the agent runtime, and the facilitator. A facilitator may send its raw
 * verify/settle failure with the payment payload instead; the agent (the leaf's delegator), the leaf hash and the
 * realm (the root's breaker realm, else the root delegator) are then decoded from the permission context, so the
 * facilitator needs no Quartermaster-specific logic.
 *
 * `kind: "error"` marks infrastructure trouble (RPC timeouts, pending settlements): recorded, never counted.
 */
import { getAddress, isAddressEqual, type Address, type Hex } from "viem";
import { z } from "zod";
import { decodePermissionContext, delegationHash, type Deployment } from "@quartermaster/x402-aevum";

export type Source = "signer" | "agent" | "facilitator";

export interface DenialEvent {
  agent?: Address;
  agentName?: string;
  delegationHash?: Hex;
  realm?: Address;
  reason: string;
  code?: string;
  source: Source;
  kind: "denied" | "error";
  /** ISO time the denial happened (the reporter's clock). */
  at: string;
}

const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/).transform((s) => getAddress(s));
const hash = z.string().regex(/^0x[0-9a-fA-F]{64}$/).transform((s) => s.toLowerCase() as Hex);
const text = z.string().max(2000);

export const eventSchema = z.object({
  agent: address.optional(),
  agentName: z.string().max(64).optional(),
  delegationHash: hash.optional(),
  realm: address.optional(),
  reason: text.optional(),
  code: z.string().max(64).optional(),
  source: z.enum(["signer", "agent", "facilitator"]),
  kind: z.enum(["denied", "error"]).optional(),
  at: z.string().datetime({ offset: true }).optional(),
  // facilitator shape
  invalidReason: z.string().max(200).optional(),
  invalidMessage: text.optional(),
  errorReason: z.string().max(200).optional(),
  errorMessage: text.optional(),
  paymentPayload: z.object({ payload: z.object({ permissionContext: z.string().regex(/^0x[0-9a-fA-F]*$/) }).loose() }).loose().optional(),
  permissionContext: z.string().regex(/^0x[0-9a-fA-F]*$/).optional(),
});

/** Infrastructure trouble, not an attempt to overspend. */
const TRANSIENT = /timeout|timed out|unavailable|unreachable|ECONN|ETIMEDOUT|rate.?limit|settlement_pending|pending|nonce too low|replacement|insufficient funds for gas|couldn't read|rpc/i;

export type NormaliseResult = { ok: true; event: DenialEvent } | { ok: false; error: string };

export function normalise(raw: unknown, o: { dep?: Pick<Deployment, "CircuitBreakerEnforcer">; now?: () => Date } = {}): NormaliseResult {
  const p = eventSchema.safeParse(raw);
  if (!p.success) return { ok: false, error: "The event doesn't match {agent?, delegationHash?, realm?, reason, source, at?} (or a facilitator failure with paymentPayload)." };
  const e = p.data;
  let { agent, delegationHash: dh, realm } = e;
  const ctx = e.permissionContext ?? (e.paymentPayload?.payload.permissionContext as string | undefined);
  if (ctx) {
    try {
      const chain = decodePermissionContext(ctx as Hex);
      const leaf = chain[0];
      const root = chain[chain.length - 1];
      if (leaf && root) {
        agent ??= leaf.delegator;
        dh ??= delegationHash(leaf).toLowerCase() as Hex;
        if (!realm) {
          const cb = o.dep ? root.caveats.find((c) => isAddressEqual(c.enforcer, o.dep!.CircuitBreakerEnforcer) && c.terms.length === 42) : undefined;
          realm = cb ? getAddress(cb.terms) : root.delegator;
        }
      }
    } catch {
      return { ok: false, error: "The permissionContext isn't abi.encode(Delegation[])." };
    }
  }
  const reason = e.reason ?? e.invalidMessage ?? e.errorMessage ?? e.invalidReason ?? e.errorReason;
  if (!reason) return { ok: false, error: "The event has no reason." };
  if (!agent && !dh) return { ok: false, error: "The event names neither an agent nor a delegation." };
  const code = e.code ?? e.invalidReason ?? e.errorReason;
  const kind = e.kind ?? (e.source !== "signer" && TRANSIENT.test(`${code ?? ""} ${reason}`) ? "error" : "denied");
  return {
    ok: true,
    event: { agent, agentName: e.agentName, delegationHash: dh, realm, reason: reason.slice(0, 500), code, source: e.source, kind, at: e.at ?? (o.now ?? (() => new Date()))().toISOString() },
  };
}
