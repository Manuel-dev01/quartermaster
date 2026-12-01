/**
 * Live soak statistics, computed from the store's rows (pure, so `/stats`, the report and the tests agree):
 * counts by outcome, p50/p95 latency of settled payments, gas and tQDAY from receipts, tUSD8 spent, relayer balance,
 * finality, the most common failure reasons and ~10 sample transactions spread across the run.
 */
import { formatEther, formatUnits } from "viem";
import { EXPLORER_TX } from "./config";
import { UNRESOLVED, type LinkRow, type PaymentRow } from "./store";

export interface RunInfo {
  chainId: number;
  run: string;
  treasury: string;
  /** tree mode: the soak lead (the root's delegate); flat mode: null */
  lead: { name: string; address: string } | null;
  mode: string;
  resourceUrl: string;
  state: string;
  stateReason?: string;
}

export interface SoakStats {
  chainId: number;
  run: string;
  treasury: string;
  lead: { name: string; address: string } | null;
  mode: string;
  resource: string;
  state: string;
  stateReason?: string;
  generatedAt: string;
  window: { firstAt: string | null; lastAt: string | null; hours: number };
  counts: { attempts: number; settled: number; settledViaReconcile: number; refused: number; failed: number; abandoned: number; unresolved: number };
  successRate: number | null;
  ratePerHour: number | null;
  latencyMs: { n: number; p50: number | null; p95: number | null; max: number | null; mean: number | null };
  gas: { receipts: number; total: string; perPayment: number | null; avgGasPriceGwei: number | null; tqdaySpent: string; reverted: number };
  tusd8: { spentAtomic: string; spent: string; avgPriceAtomic: string | null };
  relayer: { address: string | null; firstWei: string | null; latestWei: string | null; latest: string | null; minWei: string | null; latestAt: string | null; samples: number };
  finality: Record<string, number>;
  agents: { name: string; address: string; link: string; settled: number; refused: number; failed: number; unresolved: number; spentAtomic: string }[];
  reasons: { outcome: string; reason: string; count: number }[];
  samples: { id: number; at: string; agent: string; tx: string; url: string | null; gasUsed: string | null; latencyMs: number | null; finality: string | null }[];
}

/** Nearest-rank percentile of a sorted array. */
export function percentile(sorted: number[], p: number): number | null {
  if (!sorted.length) return null;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1]!;
}

/** `n` items spread evenly over `xs` (first and last included). */
export function spread<T>(xs: T[], n: number): T[] {
  if (xs.length <= n) return [...xs];
  if (n <= 1) return xs.slice(0, n);
  const out: T[] = [];
  for (let i = 0; i < n; i++) out.push(xs[Math.round((i * (xs.length - 1)) / (n - 1))]!);
  return out;
}

const iso = (ms: number | null | undefined) => (ms === null || ms === undefined ? null : new Date(ms).toISOString());

export function explorerTx(chainId: number, tx: string): string | null {
  return chainId === 44005 ? `${EXPLORER_TX}${tx}` : null;
}

export function computeStats(
  info: RunInfo,
  rows: PaymentRow[],
  links: LinkRow[],
  relayer: { at: number; address: string; wei: bigint }[],
  o: { now?: number; samples?: number } = {},
): SoakStats {
  const now = o.now ?? Date.now();
  const settled = rows.filter((r) => r.state === "settled");
  const count = (s: string) => rows.filter((r) => r.state === s).length;
  const unresolved = rows.filter((r) => UNRESOLVED.includes(r.state)).length;
  const firstAt = rows.length ? Math.min(...rows.map((r) => r.startedAt)) : null;
  const lastAt = rows.length ? Math.max(...rows.map((r) => r.endedAt ?? r.startedAt)) : null;
  const hours = firstAt !== null && lastAt !== null ? (lastAt - firstAt) / 3_600_000 : 0;

  const lat = settled
    .filter((r) => !r.reconciled && r.latencyMs !== null)
    .map((r) => r.latencyMs!)
    .sort((a, b) => a - b);
  const withGas = settled.filter((r) => r.gasUsed !== null && r.gasPrice !== null);
  const gasTotal = withGas.reduce((a, r) => a + r.gasUsed!, 0n);
  const weiTotal = withGas.reduce((a, r) => a + r.gasUsed! * r.gasPrice!, 0n);
  const spent = settled.reduce((a, r) => a + r.amount, 0n);
  const decided = settled.length + count("refused") + count("failed") + count("abandoned");

  const finality: Record<string, number> = {};
  for (const r of settled) finality[r.finality ?? "sequenced"] = (finality[r.finality ?? "sequenced"] ?? 0) + 1;

  const reasonMap = new Map<string, { outcome: string; reason: string; count: number }>();
  for (const r of rows) {
    if (r.state === "settled" || UNRESOLVED.includes(r.state)) continue;
    const reason = (r.reason ?? "(no reason recorded)").slice(0, 200);
    const k = `${r.state}|${reason}`;
    const e = reasonMap.get(k) ?? { outcome: r.state, reason, count: 0 };
    e.count += 1;
    reasonMap.set(k, e);
  }

  const latest = relayer.at(-1);
  const minWei = relayer.length ? relayer.reduce((m, s) => (s.wei < m ? s.wei : m), relayer[0]!.wei) : null;
  const agentNames = [...new Set([...links.map((l) => l.agent), ...rows.map((r) => r.agent)])].sort();

  return {
    chainId: info.chainId,
    run: info.run,
    treasury: info.treasury,
    lead: info.lead,
    mode: info.mode,
    resource: info.resourceUrl,
    state: info.state,
    ...(info.stateReason ? { stateReason: info.stateReason } : {}),
    generatedAt: new Date(now).toISOString(),
    window: { firstAt: iso(firstAt), lastAt: iso(lastAt), hours: Math.round(hours * 100) / 100 },
    counts: {
      attempts: rows.length,
      settled: settled.length,
      settledViaReconcile: settled.filter((r) => r.reconciled).length,
      refused: count("refused"),
      failed: count("failed"),
      abandoned: count("abandoned"),
      unresolved,
    },
    successRate: decided ? Math.round((settled.length / decided) * 10_000) / 100 : null,
    ratePerHour: hours > 0 ? Math.round((settled.length / hours) * 10) / 10 : null,
    latencyMs: {
      n: lat.length,
      p50: percentile(lat, 50),
      p95: percentile(lat, 95),
      max: lat.length ? lat[lat.length - 1]! : null,
      mean: lat.length ? Math.round(lat.reduce((a, b) => a + b, 0) / lat.length) : null,
    },
    gas: {
      receipts: withGas.length,
      total: gasTotal.toString(),
      perPayment: withGas.length ? Number(gasTotal / BigInt(withGas.length)) : null,
      avgGasPriceGwei: gasTotal > 0n ? Math.round(Number((weiTotal * 1000n) / gasTotal) / 1e9) / 1000 : null,
      tqdaySpent: formatEther(weiTotal),
      reverted: settled.filter((r) => r.receiptStatus === "reverted").length,
    },
    tusd8: { spentAtomic: spent.toString(), spent: formatUnits(spent, 6), avgPriceAtomic: settled.length ? (spent / BigInt(settled.length)).toString() : null },
    relayer: {
      address: latest?.address ?? null,
      firstWei: relayer[0]?.wei.toString() ?? null,
      latestWei: latest?.wei.toString() ?? null,
      latest: latest ? formatEther(latest.wei) : null,
      minWei: minWei?.toString() ?? null,
      latestAt: iso(latest?.at),
      samples: relayer.length,
    },
    finality,
    agents: agentNames.map((name) => {
      const mine = rows.filter((r) => r.agent === name);
      const link = links.find((l) => l.agent === name);
      return {
        name,
        address: link?.address ?? "",
        link: link?.hash ?? "",
        settled: mine.filter((r) => r.state === "settled").length,
        refused: mine.filter((r) => r.state === "refused").length,
        failed: mine.filter((r) => r.state === "failed" || r.state === "abandoned").length,
        unresolved: mine.filter((r) => UNRESOLVED.includes(r.state)).length,
        spentAtomic: mine.filter((r) => r.state === "settled").reduce((a, r) => a + r.amount, 0n).toString(),
      };
    }),
    reasons: [...reasonMap.values()].sort((a, b) => b.count - a.count).slice(0, 10),
    samples: spread(
      settled.filter((r) => r.tx),
      o.samples ?? 10,
    ).map((r) => ({
      id: r.id,
      at: iso(r.endedAt ?? r.startedAt)!,
      agent: r.agent,
      tx: r.tx!,
      url: explorerTx(info.chainId, r.tx!),
      gasUsed: r.gasUsed?.toString() ?? null,
      latencyMs: r.latencyMs,
      finality: r.finality,
    })),
  };
}
