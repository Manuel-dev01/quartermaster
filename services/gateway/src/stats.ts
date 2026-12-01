/**
 * `GET /api/stats`: the overview's spending numbers, computed from the receipts ledger (never from model output).
 * "Today" starts at local midnight for the caller's time zone (`tzOffset`, minutes as Date#getTimezoneOffset()), the
 * week is a rolling 7 days. Failed and dropped payments moved no money, so they're counted separately, not as spend.
 */
import type { Approval, Receipt, Stats } from "@quartermaster/api";

const DAY_MS = 86_400_000;

/** Local midnight (as a UTC instant) for a viewer whose Date#getTimezoneOffset() is `tzOffsetMin`. */
export function startOfDay(nowMs: number, tzOffsetMin = 0): number {
  const local = nowMs - tzOffsetMin * 60_000;
  return local - (((local % DAY_MS) + DAY_MS) % DAY_MS) + tzOffsetMin * 60_000;
}

/** Clamp a tzOffset query value to a real offset (−14 h … +14 h); anything else is 0 (UTC). */
export function parseTzOffset(v: string | undefined | null): number {
  if (!v || !/^-?\d{1,4}$/.test(v)) return 0;
  const n = Number(v);
  return n >= -840 && n <= 840 ? n : 0;
}

const NO_MONEY = new Set<Receipt["stage"]>(["failed", "orphaned"]);

export function computeStats(receipts: readonly Receipt[], approvals: readonly Approval[], o: { now: number; tzOffset?: number }): Stats {
  const todaySince = startOfDay(o.now, o.tzOffset ?? 0);
  const weekSince = o.now - 7 * DAY_MS;
  const today = { spent: 0n, payments: 0 };
  const week = { spent: 0n, payments: 0 };
  let failedWeek = 0;
  const agents = new Map<string, { spentToday: bigint; spentWeek: bigint; paymentsWeek: number; lastAt: number | null }>();
  for (const r of receipts) {
    const at = Date.parse(r.createdAt);
    if (!Number.isFinite(at) || at < weekSince || at > o.now + 60_000) continue;
    if (NO_MONEY.has(r.stage)) {
      failedWeek++;
      continue;
    }
    const amt = BigInt(r.amount);
    const a = agents.get(r.agent) ?? { spentToday: 0n, spentWeek: 0n, paymentsWeek: 0, lastAt: null };
    week.spent += amt;
    week.payments++;
    a.spentWeek += amt;
    a.paymentsWeek++;
    a.lastAt = a.lastAt === null ? at : Math.max(a.lastAt, at);
    if (at >= todaySince) {
      today.spent += amt;
      today.payments++;
      a.spentToday += amt;
    }
    agents.set(r.agent, a);
  }
  const pending = approvals.filter((a) => a.status === "pending");
  const oldest = pending.reduce<number | null>((m, a) => {
    const t = Date.parse(a.createdAt);
    return Number.isFinite(t) && (m === null || t < m) ? t : m;
  }, null);
  return {
    updatedAt: new Date(o.now).toISOString(),
    todaySince: new Date(todaySince).toISOString(),
    weekSince: new Date(weekSince).toISOString(),
    today: { spent: today.spent.toString(), payments: today.payments },
    week: { spent: week.spent.toString(), payments: week.payments },
    byAgent: [...agents.entries()]
      .sort((x, y) => (y[1].spentWeek > x[1].spentWeek ? 1 : y[1].spentWeek < x[1].spentWeek ? -1 : y[1].paymentsWeek - x[1].paymentsWeek))
      .map(([agent, a]) => ({
        agent,
        spentToday: a.spentToday.toString(),
        spentWeek: a.spentWeek.toString(),
        paymentsWeek: a.paymentsWeek,
        lastAt: a.lastAt === null ? null : new Date(a.lastAt).toISOString(),
      })),
    failedWeek,
    pendingApprovals: pending.length,
    oldestPendingAt: oldest === null ? null : new Date(oldest).toISOString(),
  };
}
