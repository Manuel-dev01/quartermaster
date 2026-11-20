/**
 * Read API as a WHATWG fetch handler (Request → Response), served by `server.ts` over node:http. It is framework-neutral
 * so it can be mounted in Hono later with `app.all("*", (c) => handler(c.req.raw))`; `hono` isn't a dependency of this
 * package yet.
 *
 *   GET /health                      cursor, head, lag (p50/p95), last error; 503 when stale
 *   GET /payments                    ?afterId&limit&realm&agent&payee&delegation&kind&txHash&fromBlock&toBlock
 *   GET /budget/:delegationHash      caps from caveat terms vs on-chain spent counters, revocation, breaker
 *   GET /events                      ?name&address&txHash&fromBlock&toBlock&afterId&limit (every decoded log we keep)
 *   GET /revocations | /breaker | /userops | /transfers   ?fromBlock&limit
 */
import { formatUnits, isAddress, isHex } from "viem";
import { TUSD8, TUSD8_DECIMALS, txUrl } from "./chains.ts";
import type { IndexerStore } from "./db.ts";
import { ROOT_AUTHORITY } from "./delegation.ts";
import type { IndexerStatus } from "./indexer.ts";

type Q = Record<string, unknown>;

export interface ApiDeps {
  store: IndexerStore;
  status: () => IndexerStatus;
  /** /health turns 503 when the last successful tick is older than this. */
  staleAfterMs: number;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body, (_k, v) => (typeof v === "bigint" ? v.toString() : v)), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "access-control-allow-origin": "*", "cache-control": "no-store" },
  });

const fail = (status: number, error: string) => json({ error }, status);

class BadRequest extends Error {}

function intParam(u: URLSearchParams, key: string, dflt: number | null, max = Number.MAX_SAFE_INTEGER): number | null {
  const v = u.get(key);
  if (v === null || v === "") return dflt;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw new BadRequest(`${key} must be a non-negative integer`);
  return Math.min(n, max);
}

function addrParam(u: URLSearchParams, key: string): string | null {
  const v = u.get(key);
  if (!v) return null;
  if (!isAddress(v, { strict: false })) throw new BadRequest(`${key} must be an address`);
  return v;
}

function hashParam(u: URLSearchParams, key: string): string | null {
  const v = u.get(key);
  if (!v) return null;
  if (!isHex(v) || v.length !== 66) throw new BadRequest(`${key} must be a 32-byte hex hash`);
  return v;
}

export function paymentView(r: Q) {
  const asset = String(r.asset);
  const amount = String(r.amount);
  return {
    id: r.id as number,
    chainId: r.chain_id as number,
    kind: r.kind as string,
    txHash: r.tx_hash as string,
    logIndex: r.log_index as number,
    blockNumber: r.block_number as number,
    blockHash: r.block_hash as string,
    blockTimestamp: r.block_timestamp as number,
    txFrom: r.tx_from as string,
    realm: r.root_delegator as string,
    agent: (r.leaf_delegator as string | null) ?? null,
    leafDelegate: (r.leaf_delegate as string | null) ?? null,
    redeemer: r.redeemer as string,
    authorityChain: JSON.parse(String(r.chain_json)) as string[],
    depth: r.depth as number,
    purpose: (r.purpose as string | null) ?? null,
    asset,
    payee: r.payee as string,
    amount,
    amountFormatted: asset.toLowerCase() === TUSD8.toLowerCase() ? formatUnits(BigInt(amount), TUSD8_DECIMALS) : null,
    nonce: (r.nonce as string | null) ?? null,
    explorerUrl: txUrl(String(r.tx_hash)),
  };
}
export type PaymentView = ReturnType<typeof paymentView>;

function listPayments(store: IndexerStore, u: URLSearchParams) {
  const where: string[] = [];
  const args: (string | number)[] = [];
  const afterId = intParam(u, "afterId", 0)!;
  const limit = intParam(u, "limit", 100, 1000)!;
  where.push("p.id > ?");
  args.push(afterId);
  for (const [key, col] of [["realm", "root_delegator"], ["agent", "leaf_delegator"], ["payee", "payee"]] as const) {
    const v = addrParam(u, key);
    if (v) (where.push(`p.${col} = ?`), args.push(v));
  }
  const tx = hashParam(u, "txHash");
  if (tx) (where.push("p.tx_hash = ?"), args.push(tx));
  const kind = u.get("kind");
  if (kind) {
    if (kind !== "erc7710" && kind !== "eip3009") throw new BadRequest("kind must be erc7710 or eip3009");
    where.push("p.kind = ?");
    args.push(kind);
  }
  const from = intParam(u, "fromBlock", null);
  const to = intParam(u, "toBlock", null);
  if (from !== null) (where.push("p.block_number >= ?"), args.push(from));
  if (to !== null) (where.push("p.block_number <= ?"), args.push(to));
  const del = hashParam(u, "delegation");
  if (del) (where.push("p.id IN (SELECT payment_id FROM payment_links WHERE delegation_hash = ?)"), args.push(del));
  const rows = store.db.prepare(`SELECT p.* FROM payments p WHERE ${where.join(" AND ")} ORDER BY p.id LIMIT ${limit}`).all(...args) as Q[];
  const items = rows.map(paymentView);
  return { items, nextAfterId: items.length ? items.at(-1)!.id : afterId, indexedThrough: store.getCursor()?.block.toString() ?? null };
}

function listEvents(store: IndexerStore, u: URLSearchParams) {
  const where = ["id > ?"];
  const args: (string | number)[] = [intParam(u, "afterId", 0)!];
  const limit = intParam(u, "limit", 100, 1000)!;
  const name = u.get("name");
  if (name) (where.push("name = ?"), args.push(name));
  const address = addrParam(u, "address");
  if (address) (where.push("address = ?"), args.push(address));
  const tx = hashParam(u, "txHash");
  if (tx) (where.push("tx_hash = ?"), args.push(tx));
  const from = intParam(u, "fromBlock", null);
  const to = intParam(u, "toBlock", null);
  if (from !== null) (where.push("block_number >= ?"), args.push(from));
  if (to !== null) (where.push("block_number <= ?"), args.push(to));
  const rows = store.db.prepare(`SELECT * FROM events WHERE ${where.join(" AND ")} ORDER BY id LIMIT ${limit}`).all(...args) as Q[];
  const items = rows.map((r) => ({
    id: r.id,
    name: r.name,
    address: r.address,
    txHash: r.tx_hash,
    logIndex: r.log_index,
    blockNumber: r.block_number,
    blockTimestamp: r.block_timestamp,
    args: JSON.parse(String(r.args_json)),
  }));
  return { items, nextAfterId: items.length ? items.at(-1)!.id : args[0] };
}

const SIMPLE: Record<string, { table: string; map: (r: Q) => unknown }> = {
  revocations: {
    table: "revocations",
    map: (r) => ({ txHash: r.tx_hash, logIndex: r.log_index, blockNumber: r.block_number, blockTimestamp: r.block_timestamp, kind: r.kind, delegationHash: r.delegation_hash, delegator: r.delegator, delegate: r.delegate }),
  },
  breaker: {
    table: "breaker_events",
    map: (r) => ({ txHash: r.tx_hash, logIndex: r.log_index, blockNumber: r.block_number, blockTimestamp: r.block_timestamp, kind: r.kind, realm: r.realm, delegationHash: r.delegation_hash, agent: r.agent, guardian: r.guardian, by: r.by_addr, enabled: r.enabled === null ? null : r.enabled === 1, reason: r.reason }),
  },
  userops: {
    table: "userops",
    map: (r) => ({ txHash: r.tx_hash, logIndex: r.log_index, blockNumber: r.block_number, blockTimestamp: r.block_timestamp, userOpHash: r.user_op_hash, sender: r.sender, paymaster: r.paymaster, nonce: r.nonce, success: r.success === 1, actualGasCost: r.actual_gas_cost, actualGasUsed: r.actual_gas_used, revertReason: r.revert_reason, bundler: r.bundler }),
  },
  transfers: {
    table: "transfers",
    map: (r) => ({ txHash: r.tx_hash, logIndex: r.log_index, blockNumber: r.block_number, blockTimestamp: r.block_timestamp, token: r.token, from: r.from_addr, to: r.to_addr, value: r.value }),
  },
};

function listSimple(store: IndexerStore, name: string, u: URLSearchParams) {
  const s = SIMPLE[name]!;
  const from = intParam(u, "fromBlock", 0)!;
  const limit = intParam(u, "limit", 100, 1000)!;
  const rows = store.db.prepare(`SELECT * FROM ${s.table} WHERE block_number >= ? ORDER BY block_number, log_index LIMIT ${limit}`).all(from) as Q[];
  return { items: rows.map(s.map) };
}

/** Budget view of one delegation link. `spent` prefers the enforcer's own on-chain counter (IncreasedSpentMap). */
export function budget(store: IndexerStore, hash: string) {
  const link = store.db.prepare("SELECT * FROM links WHERE hash = ?").get(hash) as Q | undefined;
  const latest = (kind: string) =>
    store.db.prepare("SELECT * FROM spends WHERE delegation_hash = ? AND kind = ? ORDER BY block_number DESC, log_index DESC LIMIT 1").get(hash, kind) as Q | undefined;
  const lifetime = latest("lifetime");
  const period = latest("period");
  const calls = latest("calls");
  const pays = store.db
    .prepare("SELECT p.amount, p.asset FROM payments p JOIN payment_links l ON l.payment_id = p.id WHERE l.delegation_hash = ?")
    .all(hash) as { amount: string; asset: string }[];
  const rev = store.db.prepare("SELECT kind, tx_hash, block_number FROM revocations WHERE delegation_hash = ? ORDER BY block_number DESC, log_index DESC LIMIT 1").get(hash) as Q | undefined;
  const brk = store.db
    .prepare("SELECT kind, reason, by_addr, tx_hash, block_number FROM breaker_events WHERE delegation_hash = ? ORDER BY block_number DESC, log_index DESC LIMIT 1")
    .get(hash) as Q | undefined;
  if (!link && !lifetime && !pays.length && !rev && !brk) return null;

  const caveats = link ? (JSON.parse(String(link.caveats_json)) as { enforcerName: string | null; decoded: Record<string, unknown> }[]) : [];
  const capCaveat = caveats.find((c) => c.enforcerName === "ERC20TransferAmountEnforcer")?.decoded;
  const periodCaveat = caveats.find((c) => c.enforcerName === "ERC20PeriodTransferEnforcer")?.decoded;
  const expiry = caveats.find((c) => c.enforcerName === "TimestampEnforcer")?.decoded;
  const callsCaveat = caveats.find((c) => c.enforcerName === "LimitedCallsEnforcer")?.decoded;

  const paidThrough = pays.reduce((s, p) => s + BigInt(p.amount), 0n);
  const cap = capCaveat?.maxAmount !== undefined ? BigInt(String(capCaveat.maxAmount)) : lifetime ? BigInt(String(lifetime.lim)) : null;
  const spent = lifetime ? BigInt(String(lifetime.spent)) : paidThrough;
  const asset = (capCaveat?.token as string | undefined) ?? pays[0]?.asset ?? null;
  const fmt = (v: bigint | null) => (v === null || !asset || asset.toLowerCase() !== TUSD8.toLowerCase() ? null : formatUnits(v, TUSD8_DECIMALS));
  const children = store.db.prepare("SELECT hash, delegator, delegate FROM links WHERE authority = ?").all(hash) as Q[];
  const authority = link ? String(link.authority) : null;
  return {
    delegationHash: hash,
    known: !!link,
    delegator: link?.delegator ?? null,
    delegate: link?.delegate ?? null,
    parent: authority && authority.toLowerCase() !== ROOT_AUTHORITY ? authority : null,
    isRoot: authority ? authority.toLowerCase() === ROOT_AUTHORITY : null,
    children: children.map((c) => ({ hash: c.hash, delegator: c.delegator, delegate: c.delegate })),
    asset,
    cap: cap?.toString() ?? null,
    spent: spent.toString(),
    remaining: cap !== null ? (cap > spent ? cap - spent : 0n).toString() : null,
    capFormatted: fmt(cap),
    spentFormatted: fmt(spent),
    remainingFormatted: cap !== null ? fmt(cap > spent ? cap - spent : 0n) : null,
    spentSource: lifetime ? "ERC20TransferAmountEnforcer.IncreasedSpentMap" : "sum of indexed payments",
    period: period
      ? { amount: String(period.lim), spentInPeriod: String(period.spent), periodDuration: period.period_duration, startDate: period.period_start }
      : periodCaveat
        ? { amount: periodCaveat.periodAmount, spentInPeriod: null, periodDuration: periodCaveat.periodDuration, startDate: periodCaveat.startDate }
        : null,
    calls: calls ? { limit: Number(calls.lim), used: Number(calls.spent) } : callsCaveat ? { limit: callsCaveat.limit, used: 0 } : null,
    validAfter: expiry?.validAfter ?? null,
    validUntil: expiry?.validUntil ?? null,
    payments: { count: pays.length, total: paidThrough.toString(), totalFormatted: fmt(paidThrough) },
    revoked: rev ? rev.kind === "disabled" : false,
    revocation: rev ? { kind: rev.kind, txHash: rev.tx_hash, blockNumber: rev.block_number } : null,
    tripped: brk ? brk.kind === "DelegationTripped" : false,
    breaker: brk ? { kind: brk.kind, reason: brk.reason, by: brk.by_addr, txHash: brk.tx_hash, blockNumber: brk.block_number } : null,
    caveats,
  };
}

export function createApi(deps: ApiDeps): (req: Request) => Promise<Response> {
  const { store } = deps;
  return async (req: Request) => {
    const url = new URL(req.url);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, OPTIONS" } });
    if (req.method !== "GET") return fail(405, "This API is read-only; use GET.");
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const u = url.searchParams;
    try {
      if (path === "/health") {
        const s = deps.status();
        const last = s.lastSuccessAt ? Date.parse(s.lastSuccessAt) : null;
        const ok = last !== null && Date.now() - last < deps.staleAfterMs;
        const counts = Object.fromEntries((["payments", "links", "revocations", "breaker_events", "userops", "transfers", "events", "watched"] as const).map((t) => [t, store.count(t)]));
        return json({ ok, ...s, counts, problem: ok ? null : last === null ? "The indexer hasn't completed a poll yet." : `No successful poll for ${Math.round((Date.now() - last) / 1000)} s: ${s.lastError ?? "unknown error"}` }, ok ? 200 : 503);
      }
      if (path === "/payments") return json(listPayments(store, u));
      if (path === "/events") return json(listEvents(store, u));
      const m = /^\/budget\/(0x[0-9a-fA-F]{64})$/.exec(path);
      if (m) {
        const b = budget(store, m[1]!);
        return b ? json(b) : fail(404, "No delegation with that hash has been seen on-chain yet (it appears once redeemed, revoked or tripped).");
      }
      if (path.startsWith("/budget/")) return fail(400, "delegationHash must be a 32-byte hex hash.");
      const name = path.slice(1);
      if (SIMPLE[name]) return json(listSimple(store, name, u));
      if (path === "/watched") return json({ items: store.watched() });
      if (path === "/") return json({ service: "@quartermaster/indexer", endpoints: ["/health", "/payments", "/budget/:delegationHash", "/events", "/revocations", "/breaker", "/userops", "/transfers", "/watched"] });
      return fail(404, "Not found.");
    } catch (e) {
      if (e instanceof BadRequest) return fail(400, e.message);
      return fail(500, "The indexer hit an internal error reading its database.");
    }
  };
}
