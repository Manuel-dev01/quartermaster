/**
 * The live budget tree (`GET /api/tree`). Nodes are the delegations the registry knows under our treasury; their
 * numbers come from the chain: the SDK's `getBudget` per link (spent counter, revoked flag, breaker code; batched
 * through Multicall3), combined along each node's ancestry, so a node is blocked when any link above it is. Caveats
 * are the SDK's `describeDelegation`, with addresses labelled. Cached ~2 s, single-flight.
 */
import { getAddress, isAddressEqual, type Address, type Hex } from "viem";
import { BREAKER_CODES, describeDelegation, getBudget, linkTerms, type LinkBudget, type QmContext } from "@quartermaster/sdk";
import type { Tree, TreeNode } from "@quartermaster/api";
import type { Delegation } from "@quartermaster/x402-aevum";
import type { Labels } from "./labels";
import { delegationFromJson, isRoot, type NodeKind, type Registry, type RegistryEntry } from "./registry";
import { fetchJson, iso, short } from "./util";

export interface ApprovalGrantFeed {
  id: string;
  delegation: Delegation;
  label: string;
}

export interface TreeDeps {
  ctx: QmContext;
  registry: Registry;
  labels: Labels;
  treasury: Address;
  indexerUrl?: string;
  /** CFO single-use grants from the approvals store. */
  approvalGrants?: () => ApprovalGrantFeed[];
  /** Additive: more treasuries whose trees to follow (visitor treasuries created through the setup wizard). */
  treasuries?: () => Address[];
  /** Additive: who can revoke a link through the gateway, and the disableDelegation tx if the gateway sent one. */
  revokeBy?: (delegator: Address) => "treasury" | "issuer" | null;
  revokedTx?: (hash: Hex) => Hex | null;
  cacheMs: number;
  hideAfterSeconds: number;
  maxNodes?: number;
  now?: () => number;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

type Status = TreeNode["status"];

interface RedeemedEvent {
  id: number;
  args: { rootDelegator?: string; delegation?: Record<string, unknown> };
}

export class TreeService {
  private cache?: { at: number; tree: Tree };
  private inflight?: Promise<Tree>;
  constructor(private readonly d: TreeDeps) {}

  private now() {
    return (this.d.now ?? Date.now)();
  }

  invalidate() {
    this.cache = undefined;
  }

  async get(): Promise<Tree> {
    const t = this.now();
    if (this.cache && t - this.cache.at < this.d.cacheMs) return this.cache.tree;
    if (!this.inflight)
      this.inflight = this.build()
        .then((tree) => {
          this.cache = { at: this.now(), tree };
          return tree;
        })
        .finally(() => {
          this.inflight = undefined;
        });
    return this.inflight;
  }

  /** A payment leaf (to the facilitator, single-use, Redeemer caveat) isn't a budget: keep it out of the tree. */
  private isPaymentLeaf(d: Delegation): boolean {
    return d.caveats.some((c) => isAddressEqual(c.enforcer, this.d.ctx.dep.RedeemerEnforcer));
  }

  /** Every treasury the tree follows: the demo treasury first, then visitor treasuries. */
  private treasurySet(): Address[] {
    const out = [this.d.treasury];
    for (const t of this.d.treasuries?.() ?? []) if (!out.some((x) => isAddressEqual(x, t))) out.push(getAddress(t));
    return out;
  }

  /** Re-sync the registry's feeds (indexer events, approval grants) without building the tree. */
  async syncSources(): Promise<void> {
    await this.syncIndexer().catch((e: unknown) => this.d.log?.("tree: indexer sync skipped", { err: e instanceof Error ? e.message : String(e) }));
    for (const g of this.d.approvalGrants?.() ?? []) this.d.registry.put(g.delegation, { kind: "approval", label: g.label, source: "approvals" });
  }

  /** Pull new RedeemedDelegation events (full delegations, minus signatures) from the indexer. */
  async syncIndexer(maxPages = 10): Promise<number> {
    if (!this.d.indexerUrl) return 0;
    const key = "indexer:redeemed:afterId";
    let after = Number(this.d.registry.getKv(key) ?? 0);
    let added = 0;
    const ts = this.treasurySet();
    for (let page = 0; page < maxPages; page++) {
      const r = await fetchJson<{ items: RedeemedEvent[]; nextAfterId: number }>("indexer", `${this.d.indexerUrl}/events?name=RedeemedDelegation&afterId=${after}&limit=500`, { timeoutMs: 5_000 });
      for (const e of r.items) {
        const root = e.args.rootDelegator;
        if (!root || !ts.some((t) => isAddressEqual(getAddress(root), t)) || !e.args.delegation) continue;
        let del: Delegation;
        try {
          del = delegationFromJson({ ...e.args.delegation, signature: "0x" });
        } catch {
          continue;
        }
        if (this.isPaymentLeaf(del)) continue;
        this.d.registry.put(del, { source: "indexer" });
        added++;
      }
      after = r.nextAfterId;
      this.d.registry.setKv(key, String(after));
      if (r.items.length < 500) break;
    }
    return added;
  }

  private kindOf(e: RegistryEntry, hasChildren: boolean): NodeKind {
    if (e.kind) return e.kind;
    const dep = this.d.ctx.dep;
    if (isRoot(e.delegation)) return e.delegation.caveats.some((c) => isAddressEqual(c.enforcer, dep.LimitedCallsEnforcer)) ? "approval" : "root";
    return hasChildren ? "grant" : "leaf";
  }

  private async build(): Promise<Tree> {
    const { registry, labels, ctx } = this.d;
    await this.syncSources();
    const ts = this.treasurySet();

    // everything that descends from our treasury, through known links
    const all = new Map(registry.all().map((e) => [e.hash.toLowerCase(), e]));
    const rootOf = (e: RegistryEntry): RegistryEntry | undefined => {
      let cur: RegistryEntry | undefined = e;
      for (let i = 0; cur && i < 10; i++) {
        if (!cur.parent) return cur;
        cur = all.get(cur.parent.toLowerCase());
      }
      return undefined;
    };
    const treasuryOf = new Map<string, Address>();
    const ours = [...all.values()].filter((e) => {
      const r = rootOf(e);
      const t = r && ts.find((x) => isAddressEqual(r.delegation.delegator, x));
      if (t) treasuryOf.set(e.hash.toLowerCase(), t);
      return Boolean(t);
    });
    if (!ours.length) return { updatedAt: iso(this.now()), nodes: [] };

    // one getBudget per link (batched through Multicall3)
    const nowS = BigInt(Math.floor(this.now() / 1000));
    const link = new Map<string, LinkBudget>();
    await Promise.all(
      ours.map(async (e) => {
        const b = await getBudget(ctx, [e.delegation], nowS);
        link.set(e.hash.toLowerCase(), b.links[0]!);
      }),
    );
    const children = new Map<string, number>();
    for (const e of ours) if (e.parent) children.set(e.parent.toLowerCase(), (children.get(e.parent.toLowerCase()) ?? 0) + 1);

    type Block = { status: Status; reason: string; breaker?: NonNullable<TreeNode["breaker"]> };
    const describeBlock = (l: LinkBudget, own: boolean, e: RegistryEntry): Block | undefined => {
      const where = own ? "This delegation" : `Its parent link (${labels.of(e.delegation.delegator)} → ${labels.of(e.delegation.delegate)})`;
      if (l.disabled) return { status: "revoked", reason: `${where} has been revoked.` };
      if (l.expired) return { status: "expired", reason: `${where} expired${l.expiresAt ? ` at ${iso(Number(l.expiresAt) * 1000)}` : ""}.` };
      if (l.breaker !== 0) {
        const text = BREAKER_CODES[l.breaker] ?? `breaker code ${l.breaker}`;
        const agent = l.breaker === 3 ? getAddress(e.delegation.delegator) : l.breaker === 4 ? getAddress(e.delegation.delegate) : null;
        return { status: l.breaker <= 2 ? "frozen" : "quarantined", reason: `${where}: ${text}.`, breaker: { code: l.breaker, link: e.hash, agent } };
      }
      if (l.remaining === 0n) return { status: "spent", reason: `${where} has no budget left.` };
      return undefined;
    };

    const nodes: (TreeNode & { _active: boolean; _at: number })[] = [];
    for (const e of ours) {
      const own = link.get(e.hash.toLowerCase())!;
      // ancestry, leaf-first
      const chain: RegistryEntry[] = [];
      for (let cur: RegistryEntry | undefined = e; cur; cur = cur.parent ? all.get(cur.parent.toLowerCase()) : undefined) chain.push(cur);
      let block: Block | undefined;
      let remaining: bigint | undefined;
      for (const [i, c] of chain.entries()) {
        const l = link.get(c.hash.toLowerCase());
        if (!l) continue;
        block ??= describeBlock(l, i === 0, c);
        if (l.remaining !== undefined) remaining = remaining === undefined || l.remaining < remaining ? l.remaining : remaining;
      }
      const t = linkTerms(ctx, e.delegation);
      const kind = this.kindOf(e, (children.get(e.hash.toLowerCase()) ?? 0) > 0);
      const delegateLabel = e.label ?? labels.of(e.delegation.delegate);
      nodes.push({
        id: e.hash,
        parentId: e.parent,
        kind,
        delegator: getAddress(e.delegation.delegator),
        delegate: getAddress(e.delegation.delegate),
        delegatorLabel: labels.of(e.delegation.delegator),
        delegateLabel,
        cap: own.cap?.toString() ?? null,
        spent: own.spent?.toString() ?? null,
        remaining: block ? "0" : (remaining?.toString() ?? null),
        period: t.period ? { amount: t.period.amount.toString(), seconds: Number(t.period.periodSeconds) } : null,
        expiresAt: t.expiresAt !== undefined ? Number(t.expiresAt) : null,
        status: block?.status ?? "active",
        statusReason: block?.reason ?? null,
        breaker: block?.breaker ?? null,
        revokeBy: this.d.revokeBy?.(getAddress(e.delegation.delegator)) ?? null,
        revokedTx: this.d.revokedTx?.(e.hash) ?? null,
        treasury: treasuryOf.get(e.hash.toLowerCase()),
        caveats: describeDelegation(ctx, e.delegation).map((l) => labels.annotate(l)),
        createdAt: iso(e.createdAt),
        _active: !block,
        _at: e.createdAt,
      });
    }

    // show active nodes, recent inactive ones, and the ancestors of anything shown
    const horizon = this.now() - this.d.hideAfterSeconds * 1000;
    const byId = new Map(nodes.map((n) => [n.id.toLowerCase(), n]));
    const keep = new Set<string>();
    const sorted = [...nodes].sort((a, b) => Number(b._active) - Number(a._active) || b._at - a._at);
    for (const n of sorted) {
      if (keep.size >= (this.d.maxNodes ?? 300)) break;
      if (!n._active && n._at < horizon) continue;
      for (let cur: (typeof nodes)[number] | undefined = n; cur && !keep.has(cur.id.toLowerCase()); cur = cur.parentId ? byId.get(cur.parentId.toLowerCase()) : undefined) keep.add(cur.id.toLowerCase());
    }
    const out = nodes
      .filter((n) => keep.has(n.id.toLowerCase()))
      .sort((a, b) => a._at - b._at)
      .map(({ _active: _a, _at: _t, ...n }) => n as TreeNode);
    return { updatedAt: iso(this.now()), nodes: out };
  }
}

/** Label for an approval grant node. */
export const approvalLabel = (id: string, amount: string, payee: string) => `CFO approval ${id}: ${Number(amount) / 1e6} tUSD8 to ${payee}`;
export const sandboxLabel = (address: Hex | string) => `Sandbox visitor ${short(getAddress(address))}`;
