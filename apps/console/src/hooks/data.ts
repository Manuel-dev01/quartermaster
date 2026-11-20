"use client";
/**
 * Read hooks, one per screen. Each returns `Polled<T>` fields (data, error, loading, stale, updatedAt, refresh) plus
 * screen-specific derived values. All data is schema-validated by src/lib/api.ts before it gets here.
 */
import { useCallback, useMemo, useState } from "react";
import type { Alert, Health, Org, Receipt, Tree, TreeNode, Vendor } from "@quartermaster/api";
import { downloadText, gateway } from "@/lib/api";
import { INBOX_POLL_MS, TREE_POLL_MS } from "@/lib/config";
import { plainError } from "@/lib/format";
import { usePoll, type Polled } from "./usePoll";

export function useHealth(): Polled<Health> {
  return usePoll(() => gateway().health(), 15_000);
}

export function useOrg(): Polled<Org> & { org: Org | undefined } {
  const p = usePoll(() => gateway().org(), 30_000);
  return { ...p, org: p.data };
}

export function useVendors(): Polled<Vendor[]> & { vendors: Vendor[]; verified: Vendor[]; unverified: Vendor[] } {
  const p = usePoll(() => gateway().vendors(), null);
  const vendors = p.data ?? [];
  return { ...p, vendors, verified: vendors.filter((v) => v.verified), unverified: vendors.filter((v) => !v.verified) };
}

export interface TreeItem extends TreeNode {
  children: TreeItem[];
  depth: number;
}

/** Nest nodes by parentId. Nodes whose parent isn't in the list become roots (e.g. CFO approvals). */
export function nestTree(nodes: TreeNode[]): TreeItem[] {
  const byId = new Map<string, TreeItem>(nodes.map((n) => [n.id, { ...n, children: [], depth: 0 }]));
  const roots: TreeItem[] = [];
  for (const n of byId.values()) {
    const parent = n.parentId ? byId.get(n.parentId) : undefined;
    if (parent) parent.children.push(n);
    else roots.push(n);
  }
  const depth = (items: TreeItem[], d: number) => items.forEach((i) => ((i.depth = d), depth(i.children, d + 1)));
  depth(roots, 0);
  return roots;
}

/** Live budget tree, polled every 3 s. `selected` + `select` back the node drawer. */
export function useTree(): Polled<Tree> & {
  nodes: TreeNode[];
  roots: TreeItem[];
  byId: Map<string, TreeNode>;
  selected: TreeNode | null;
  select: (id: string | null) => void;
  /** Ids of a node and everything under it (what "Freeze branch" stops). */
  subtreeOf: (id: string) => string[];
} {
  const p = usePoll(() => gateway().tree(), TREE_POLL_MS);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const nodes = p.data?.nodes ?? [];
  const roots = useMemo(() => nestTree(nodes), [nodes]);
  const byId = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const subtreeOf = useCallback(
    (id: string) => {
      const out = [id];
      for (let i = 0; i < out.length; i++) for (const n of nodes) if (n.parentId === out[i]) out.push(n.id);
      return out;
    },
    [nodes],
  );
  return { ...p, nodes, roots, byId, selected: selectedId ? (byId.get(selectedId) ?? null) : null, select: setSelectedId, subtreeOf };
}

/** Receipts ledger: first page refreshed every 5 s, `loadMore` pages older rows, `exportCsv` downloads the ledger. */
export function useReceipts(o: { pageSize?: number } = {}): {
  items: Receipt[];
  loading: boolean;
  error: string | null;
  hasMore: boolean;
  loadMore: () => Promise<void>;
  refresh: () => Promise<void>;
  exportCsv: () => Promise<void>;
  exporting: boolean;
  exportError: string | null;
} {
  const size = o.pageSize ?? 50;
  const first = usePoll(() => gateway().receipts({ limit: size }), INBOX_POLL_MS);
  const [older, setOlder] = useState<Receipt[]>([]);
  const [cursor, setCursor] = useState<string | null | undefined>(undefined);
  const [moreError, setMoreError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const nextCursor = cursor === undefined ? (first.data?.cursor ?? null) : cursor;
  const items = useMemo(() => {
    const seen = new Set<string>();
    return [...(first.data?.items ?? []), ...older].filter((r) => (seen.has(r.id) ? false : (seen.add(r.id), true)));
  }, [first.data, older]);
  const loadMore = useCallback(async () => {
    if (!nextCursor) return;
    try {
      const page = await gateway().receipts({ limit: size, cursor: nextCursor });
      setOlder((o2) => [...o2, ...page.items]);
      setCursor(page.cursor);
      setMoreError(null);
    } catch (e) {
      setMoreError(plainError(e));
    }
  }, [nextCursor, size]);
  const exportCsv = useCallback(async () => {
    setExporting(true);
    setExportError(null);
    try {
      const text = await gateway().receiptsCsv();
      downloadText(`quartermaster-receipts-${new Date().toISOString().slice(0, 10)}.csv`, text);
    } catch (e) {
      setExportError(plainError(e));
    } finally {
      setExporting(false);
    }
  }, []);
  return { items, loading: first.loading, error: first.error ?? moreError, hasMore: Boolean(nextCursor), loadMore, refresh: first.refresh, exportCsv, exporting, exportError };
}

export function useAlerts(): Polled<Alert[]> & { alerts: Alert[]; critical: Alert[] } {
  const p = usePoll(() => gateway().alerts(), INBOX_POLL_MS);
  const alerts = p.data ?? [];
  return { ...p, alerts, critical: alerts.filter((a) => a.action !== "none") };
}
