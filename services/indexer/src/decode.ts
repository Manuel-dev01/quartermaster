/**
 * Pure decoding: full transaction receipts → typed rows. No I/O, so it is unit-tested against the real G1 receipts.
 *
 * Lineage. DelegationManager.redeemDelegations emits, after every execution in the batch, one RedeemedDelegation per
 * link, leaf first and root last, each carrying the full Delegation struct. A chain therefore ends at the link whose
 * authority is ROOT_AUTHORITY. Executions run in batch order before any of those events, so the k-th chain whose root
 * is R pays with the k-th unclaimed token Transfer from R that precedes its events. The PurposeTagEnforcer's afterHook
 * emits PurposeTagged(manager, delegationHash, purpose, …) for the link that carries it.
 */
import { type Abi, type Address, type Hex, decodeEventLog, getAddress } from "viem";
import { breakerAbi, delegationManagerAbi, enforcerAbi, entryPointAbi, tokenAbi } from "./abi.ts";
import { type Delegation, ROOT_AUTHORITY, decodeTerms, delegationHash } from "./delegation.ts";
import type { IndexerConfig } from "./config.ts";
import type {
  AuthorizationRow,
  BreakerRow,
  Decoded,
  EventRow,
  LinkRow,
  PaymentRow,
  RawLog,
  RawReceipt,
  RevocationRow,
  SpendRow,
  TransferRow,
  UserOpRow,
} from "./types.ts";

export interface DecodeContext {
  chainId: number;
  contracts: IndexerConfig["contracts"];
  /** Lower-cased addresses whose token transfers, authorizations and UserOps we keep. */
  watched: Set<string>;
  /** Block number → unix timestamp (seconds). */
  timestamps: Map<bigint, bigint>;
}

interface DecodedLog {
  log: RawLog;
  name: string;
  args: Record<string, unknown>;
}

const lc = (a: string) => a.toLowerCase();

/** JSON-safe copy: bigints become decimal strings. */
export function jsonable(v: unknown): unknown {
  if (typeof v === "bigint") return v.toString();
  if (Array.isArray(v)) return v.map(jsonable);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, jsonable(x)]));
  return v;
}

function abiFor(address: Address, ctx: DecodeContext): Abi | null {
  const a = lc(address);
  const c = ctx.contracts;
  if (a === lc(c.delegationManager)) return delegationManagerAbi;
  if (a === lc(c.breakerRegistry)) return breakerAbi;
  if (c.enforcers[a]) return enforcerAbi;
  if (c.tokens.some((t) => lc(t) === a)) return tokenAbi;
  if (a === lc(c.entryPoint)) return entryPointAbi;
  return null;
}

export function decodeLog(log: RawLog, ctx: DecodeContext): DecodedLog | null {
  const abi = abiFor(log.address, ctx);
  if (!abi || log.topics.length === 0) return null;
  try {
    const d = decodeEventLog({ abi, data: log.data, topics: log.topics as [Hex, ...Hex[]], strict: true });
    return { log, name: String(d.eventName), args: (d.args ?? {}) as Record<string, unknown> };
  } catch {
    return null; // an event we don't model (e.g. Approval, SetDomain)
  }
}

function emptyDecoded(): Decoded {
  return { payments: [], links: [], spends: [], revocations: [], breaker: [], userops: [], transfers: [], authorizations: [], events: [], realms: [] };
}

function linkRow(d: Delegation, hash: Hex, log: RawLog, ctx: DecodeContext): LinkRow {
  return {
    hash,
    delegator: getAddress(d.delegator),
    delegate: getAddress(d.delegate),
    authority: d.authority,
    salt: d.salt.toString(),
    caveats: d.caveats.map((c) => {
      const name = ctx.contracts.enforcers[lc(c.enforcer)];
      return { enforcer: getAddress(c.enforcer), enforcerName: name ?? null, terms: c.terms, decoded: decodeTerms(name, c.terms) };
    }),
    blockNumber: Number(log.blockNumber),
    txHash: log.transactionHash,
  };
}

export function decodeReceipts(receipts: RawReceipt[], ctx: DecodeContext): Decoded {
  const out = emptyDecoded();
  const seenLinks = new Set<string>();
  const realms = new Set<string>();
  for (const r of receipts) decodeReceipt(r, ctx, out, seenLinks, realms);
  out.realms = [...realms].map((a) => getAddress(a));
  return out;
}

function decodeReceipt(r: RawReceipt, ctx: DecodeContext, out: Decoded, seenLinks: Set<string>, realms: Set<string>): void {
  if (r.status !== "success") return;
  const ts = Number(ctx.timestamps.get(r.blockNumber) ?? 0n);
  const dm = lc(ctx.contracts.delegationManager);
  const logs = [...r.logs].sort((a, b) => a.logIndex - b.logIndex);
  const decoded = logs.map((l) => decodeLog(l, ctx)).filter((x): x is DecodedLog => x !== null);
  const base = (l: RawLog) => ({ txHash: l.transactionHash, logIndex: l.logIndex, blockNumber: Number(l.blockNumber) });

  const isOurs = (d: DecodedLog): boolean => {
    const a = lc(d.log.address);
    if (a === dm || a === lc(ctx.contracts.breakerRegistry)) return true;
    if (ctx.contracts.enforcers[a]) {
      // Enforcer events are keyed by the calling manager; only count ones raised through ours.
      const mgr = (d.args.sender ?? d.args.delegationManager) as string | undefined;
      return !!mgr && lc(mgr) === dm;
    }
    return false;
  };

  // ------------------------------------------------------------ chains (leaf → root) from RedeemedDelegation
  type Group = { root: Address; redeemer: Address; links: Delegation[]; hashes: Hex[]; firstLog: number };
  const groups: Group[] = [];
  let cur: Group | null = null;
  for (const d of decoded) {
    if (lc(d.log.address) !== dm) continue;
    if (d.name === "RedeemedDelegation") {
      const del = d.args.delegation as Delegation;
      const hash = delegationHash(del);
      cur ??= { root: getAddress(d.args.rootDelegator as Address), redeemer: getAddress(d.args.redeemer as Address), links: [], hashes: [], firstLog: d.log.logIndex };
      cur.links.push(del);
      cur.hashes.push(hash);
      if (!seenLinks.has(hash)) {
        seenLinks.add(hash);
        out.links.push(linkRow(del, hash, d.log, ctx));
      }
      if (lc(del.authority) === ROOT_AUTHORITY) {
        groups.push(cur);
        cur = null;
      }
    } else if (d.name === "DisabledDelegation" || d.name === "EnabledDelegation") {
      const del = d.args.delegation as Delegation;
      const hash = d.args.delegationHash as Hex;
      out.revocations.push({
        ...base(d.log),
        blockTimestamp: ts,
        kind: d.name === "DisabledDelegation" ? "disabled" : "enabled",
        delegationHash: hash,
        delegator: getAddress(d.args.delegator as Address),
        delegate: getAddress(d.args.delegate as Address),
      } satisfies RevocationRow);
      if (!seenLinks.has(hash)) {
        seenLinks.add(hash);
        out.links.push(linkRow(del, hash, d.log, ctx));
      }
    }
  }
  if (cur) groups.push(cur); // malformed (no root link); keep what we saw

  // ------------------------------------------------------------ claim transfers and purpose tags per chain
  const tokenTransfers = decoded.filter((d) => d.name === "Transfer" && ctx.contracts.tokens.some((t) => lc(t) === lc(d.log.address)));
  const claimed = new Set<number>();
  const purposeLogs = decoded.filter((d) => d.name === "PurposeTagged" && isOurs(d));
  const claimedPurpose = new Set<number>();

  for (const g of groups) {
    realms.add(lc(g.root));
    const t = tokenTransfers.find((x) => !claimed.has(x.log.logIndex) && lc(x.args.from as string) === lc(g.root) && x.log.logIndex < g.firstLog);
    const hashSet = new Set(g.hashes.map(lc));
    const p = purposeLogs.find((x) => !claimedPurpose.has(x.log.logIndex) && hashSet.has(lc(x.args.delegationHash as string)));
    if (p) claimedPurpose.add(p.log.logIndex);
    if (!t) continue; // a redemption that moved no tracked token (e.g. an approve); its links and events are still kept
    claimed.add(t.log.logIndex);
    const leaf = g.links[0]!;
    out.payments.push({
      chainId: ctx.chainId,
      kind: "erc7710",
      ...base(t.log),
      blockHash: r.blockHash,
      blockTimestamp: ts,
      txFrom: getAddress(r.from),
      rootDelegator: g.root,
      leafDelegator: getAddress(leaf.delegator),
      leafDelegate: getAddress(leaf.delegate),
      redeemer: g.redeemer,
      chain: g.hashes,
      purpose: p ? (p.args.purpose as Hex) : null,
      asset: getAddress(t.log.address),
      payee: getAddress(t.args.to as Address),
      amount: (t.args.value as bigint).toString(),
      nonce: null,
    } satisfies PaymentRow);
  }

  // ------------------------------------------------------------ EIP-3009 payments (x402 exact/eip3009)
  const watchedOrRealm = (a: string) => ctx.watched.has(lc(a)) || realms.has(lc(a));
  const auths = decoded.filter((d) => d.name === "AuthorizationUsed" && ctx.contracts.tokens.some((t) => lc(t) === lc(d.log.address)));
  const claimedAuth = new Set<number>();
  for (const a of auths) {
    const authorizer = lc(a.args.authorizer as string);
    const t =
      tokenTransfers.find((x) => !claimed.has(x.log.logIndex) && lc(x.log.address) === lc(a.log.address) && lc(x.args.from as string) === authorizer && x.log.logIndex > a.log.logIndex) ??
      tokenTransfers.find((x) => !claimed.has(x.log.logIndex) && lc(x.log.address) === lc(a.log.address) && lc(x.args.from as string) === authorizer);
    if (!t || !(watchedOrRealm(authorizer) || watchedOrRealm(t.args.to as string))) continue;
    claimed.add(t.log.logIndex);
    claimedAuth.add(a.log.logIndex);
    out.payments.push({
      chainId: ctx.chainId,
      kind: "eip3009",
      ...base(t.log),
      blockHash: r.blockHash,
      blockTimestamp: ts,
      txFrom: getAddress(r.from),
      rootDelegator: getAddress(authorizer),
      leafDelegator: null,
      leafDelegate: null,
      redeemer: getAddress(r.from),
      chain: [],
      purpose: null,
      asset: getAddress(t.log.address),
      payee: getAddress(t.args.to as Address),
      amount: (t.args.value as bigint).toString(),
      nonce: a.args.nonce as Hex,
    } satisfies PaymentRow);
  }

  // ------------------------------------------------------------ everything else
  const revertReasons = new Map<string, Hex>();
  for (const d of decoded) if (d.name === "UserOperationRevertReason") revertReasons.set(lc(d.args.userOpHash as string), d.args.revertReason as Hex);

  for (const d of decoded) {
    const l = d.log;
    let keep = isOurs(d);
    switch (d.name) {
      case "IncreasedSpentMap":
      case "IncreasedCount":
      case "TransferredInPeriod": {
        if (!isOurs(d)) break;
        out.spends.push({
          ...base(l),
          enforcer: getAddress(l.address),
          kind: d.name === "IncreasedSpentMap" ? "lifetime" : d.name === "IncreasedCount" ? "calls" : "period",
          delegationHash: d.args.delegationHash as Hex,
          redeemer: getAddress(d.args.redeemer as Address),
          limit: String(d.args.limit ?? d.args.periodAmount),
          spent: String(d.args.spent ?? d.args.callCount ?? d.args.transferredInCurrentPeriod),
          periodDuration: d.args.periodDuration !== undefined ? Number(d.args.periodDuration) : null,
          periodStart: d.args.startDate !== undefined ? Number(d.args.startDate) : null,
        } satisfies SpendRow);
        break;
      }
      case "GuardianSet":
      case "DelegationTripped":
      case "AgentQuarantined":
      case "RealmTripped":
      case "DelegationReset":
      case "AgentReleased":
      case "RealmReset": {
        if (lc(l.address) !== lc(ctx.contracts.breakerRegistry)) break;
        const a = d.args;
        out.breaker.push({
          ...base(l),
          blockTimestamp: ts,
          kind: d.name,
          realm: getAddress(a.realm as Address),
          delegationHash: (a.delegationHash as Hex | undefined) ?? null,
          agent: a.agent ? getAddress(a.agent as Address) : null,
          guardian: a.guardian ? getAddress(a.guardian as Address) : null,
          by: a.by ? getAddress(a.by as Address) : null,
          enabled: typeof a.enabled === "boolean" ? a.enabled : null,
          reason: (a.reason as string | undefined) ?? null,
        } satisfies BreakerRow);
        break;
      }
      case "Transfer": {
        if (!ctx.contracts.tokens.some((t) => lc(t) === lc(l.address))) break;
        const from = d.args.from as Address;
        const to = d.args.to as Address;
        if (!(claimed.has(l.logIndex) || watchedOrRealm(from) || watchedOrRealm(to))) break;
        keep = true;
        out.transfers.push({ ...base(l), blockTimestamp: ts, token: getAddress(l.address), from: getAddress(from), to: getAddress(to), value: (d.args.value as bigint).toString() } satisfies TransferRow);
        break;
      }
      case "AuthorizationUsed": {
        if (!(claimedAuth.has(l.logIndex) || watchedOrRealm(d.args.authorizer as string))) break;
        keep = true;
        out.authorizations.push({ ...base(l), token: getAddress(l.address), authorizer: getAddress(d.args.authorizer as Address), nonce: d.args.nonce as Hex } satisfies AuthorizationRow);
        break;
      }
      case "UserOperationEvent": {
        if (lc(l.address) !== lc(ctx.contracts.entryPoint) || !watchedOrRealm(d.args.sender as string)) break;
        keep = true;
        const hash = d.args.userOpHash as Hex;
        out.userops.push({
          ...base(l),
          blockTimestamp: ts,
          userOpHash: hash,
          sender: getAddress(d.args.sender as Address),
          paymaster: getAddress(d.args.paymaster as Address),
          nonce: (d.args.nonce as bigint).toString(),
          success: d.args.success as boolean,
          actualGasCost: (d.args.actualGasCost as bigint).toString(),
          actualGasUsed: (d.args.actualGasUsed as bigint).toString(),
          revertReason: revertReasons.get(lc(hash)) ?? null,
          bundler: getAddress(r.from),
        } satisfies UserOpRow);
        break;
      }
      case "UserOperationRevertReason":
        keep = keep || (lc(l.address) === lc(ctx.contracts.entryPoint) && watchedOrRealm(d.args.sender as string));
        break;
    }
    if (keep) {
      const args = { ...d.args };
      if (d.name === "RedeemedDelegation" || d.name === "DisabledDelegation" || d.name === "EnabledDelegation") {
        // Store the link hash next to the struct so /events readers needn't re-hash; drop the bulky signature.
        const del = args.delegation as Delegation;
        args.delegationHash ??= delegationHash(del);
        args.delegation = { ...del, signature: undefined };
      }
      out.events.push({ ...base(l), blockTimestamp: ts, address: getAddress(l.address), name: d.name, args: jsonable(args) as Record<string, unknown> } satisfies EventRow);
    }
  }
}
