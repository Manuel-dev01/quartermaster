/**
 * A stateful in-memory gateway that speaks the @quartermaster/api contract. Used three ways:
 *  - in the browser with NEXT_PUBLIC_QM_MOCK=1 (`mockFetch()`), so designers need no backend;
 *  - by dev/fork-gateway.ts (Node) for every route the fork doesn't answer for real;
 *  - by test/mocks.test.ts, which validates every response against the schemas.
 * It never touches a chain. Its sandbox sessions are fake (the sandbox engine simulates payments for them).
 */
import { keccak256, toHex, getAddress } from "viem";
import type { Alert, Approval, KillRequest, Lineage, PolicyPreview, Receipt, ResetRequest, RunEvent, SandboxSession, Settlement, Stats, TreeNode } from "@quartermaster/api";
import * as fx from "./fixtures";

export type Handler = (req: Request) => Promise<Response | undefined>;

export interface MockState {
  tree: TreeNode[];
  receipts: Receipt[];
  approvals: Approval[];
  alerts: Alert[];
  sessions: Map<string, SandboxSession>;
  settlements: Map<string, { createdAt: number; tx: string }>;
  runs: Map<string, RunEvent[]>;
  realmFrozen: boolean;
  ticks: number;
}

export interface MockOptions {
  /** Artificial latency per request (ms). Default 120 in the browser, 0 in tests. */
  latencyMs?: number;
  /** Delay between SSE events (ms). */
  eventDelayMs?: number;
  /** Simulate agents spending while the console polls the tree (draining allowances). Default true. */
  live?: boolean;
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const err = (status: number, error: string) => json({ error }, status);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const randHex = (bytes: number) => {
  const b = new Uint8Array(bytes);
  globalThis.crypto.getRandomValues(b);
  return toHex(b);
};
const iso = () => new Date().toISOString();

/** Plain-words purposes the real gateway derives from sandbox sessions, one-time approvals and showcase runs. */
const MOCK_PURPOSES: Record<string, string> = {
  "rcpt-1": "Showcase run: research pay WebResearch",
  "rcpt-3": "One-time approval: Q4 market report on ETH liquidity",
  "rcpt-4": "Showcase run: translator pay Translator",
};

export function createMockState(): MockState {
  return {
    tree: fx.treeNodes().map((n) => ({ ...n, breaker: null, revokeBy: n.delegator.toLowerCase() === fx.TREASURY.toLowerCase() ? ("treasury" as const) : null, revokedTx: null })),
    receipts: fx.receipts().map((r) => ({ ...r, purposeText: MOCK_PURPOSES[r.id] ?? null })),
    approvals: fx.approvals(),
    alerts: fx.alerts(),
    sessions: new Map(),
    settlements: new Map(),
    runs: new Map(),
    realmFrozen: false,
    ticks: 0,
  };
}

/** Descendants of a node (inclusive), following parentId. */
function subtree(nodes: TreeNode[], id: string): Set<string> {
  const out = new Set([id]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const n of nodes) if (n.parentId && out.has(n.parentId) && !out.has(n.id)) (out.add(n.id), (grew = true));
  }
  return out;
}

/** One simulated purchase by Research, so allowances drain while someone watches the tree. */
function tick(s: MockState) {
  if (s.ticks >= 12 || s.realmFrozen) return;
  const research = s.tree.find((n) => n.id === fx.H.research);
  const root = s.tree.find((n) => n.id === fx.H.root);
  if (!research || !root || research.status !== "active" || root.status !== "active") return;
  const price = s.ticks % 2 ? 2_000n : 1_500n;
  if (BigInt(research.remaining ?? "0") < price) {
    research.status = "spent";
    research.statusReason = "The allowance is used up.";
    return;
  }
  s.ticks++;
  for (const n of [research, root]) {
    n.spent = (BigInt(n.spent ?? "0") + price).toString();
    n.remaining = (BigInt(n.cap ?? "0") - BigInt(n.spent)).toString();
  }
  const tx = randHex(32);
  const web = s.ticks % 2 === 0;
  s.receipts.unshift({
    id: `rcpt-live-${s.ticks}`,
    tx,
    explorerUrl: `${fx.EXPLORER}${tx}`,
    block: null,
    stage: "sequenced",
    stageText: "In a block on Aevum; waiting for the batch to reach L1.",
    payer: fx.TREASURY,
    payee: web ? fx.VENDOR_WALLETS.webresearch : fx.VENDOR_WALLETS.marketdata,
    payeeLabel: web ? "WebResearch (agent 2)" : "MarketData (agent 1)",
    amount: price.toString(),
    purpose: randHex(32),
    authorityChain: [randHex(32), fx.H.research, fx.H.root],
    agent: "research",
    createdAt: iso(),
    signature: null,
    purposeText: web ? "Live demo: news scan for the weekly brief" : "Live demo: ETH price check",
  });
}

/** GET /api/stats, as the gateway computes it (today = the viewer's local day, week = rolling 7 days). */
export function mockStats(s: MockState, tzOffset = 0, now = Date.now()): Stats {
  const DAY = 86_400_000;
  const local = now - tzOffset * 60_000;
  const todaySince = local - (((local % DAY) + DAY) % DAY) + tzOffset * 60_000;
  const weekSince = now - 7 * DAY;
  const today = { spent: 0n, payments: 0 };
  const week = { spent: 0n, payments: 0 };
  let failedWeek = 0;
  const by = new Map<string, { spentToday: bigint; spentWeek: bigint; paymentsWeek: number; lastAt: number }>();
  for (const r of s.receipts) {
    const at = Date.parse(r.createdAt);
    if (at < weekSince) continue;
    if (r.stage === "failed" || r.stage === "orphaned") {
      failedWeek++;
      continue;
    }
    const a = by.get(r.agent) ?? { spentToday: 0n, spentWeek: 0n, paymentsWeek: 0, lastAt: 0 };
    const amt = BigInt(r.amount);
    week.spent += amt;
    week.payments++;
    a.spentWeek += amt;
    a.paymentsWeek++;
    a.lastAt = Math.max(a.lastAt, at);
    if (at >= todaySince) {
      today.spent += amt;
      today.payments++;
      a.spentToday += amt;
    }
    by.set(r.agent, a);
  }
  const pending = s.approvals.filter((a) => a.status === "pending");
  const oldest = pending.reduce<number | null>((m, a) => (m === null || Date.parse(a.createdAt) < m ? Date.parse(a.createdAt) : m), null);
  return {
    updatedAt: new Date(now).toISOString(),
    todaySince: new Date(todaySince).toISOString(),
    weekSince: new Date(weekSince).toISOString(),
    today: { spent: today.spent.toString(), payments: today.payments },
    week: { spent: week.spent.toString(), payments: week.payments },
    byAgent: [...by.entries()]
      .sort((x, y) => (y[1].spentWeek > x[1].spentWeek ? 1 : y[1].spentWeek < x[1].spentWeek ? -1 : 0))
      .map(([agent, a]) => ({ agent, spentToday: a.spentToday.toString(), spentWeek: a.spentWeek.toString(), paymentsWeek: a.paymentsWeek, lastAt: new Date(a.lastAt).toISOString() })),
    failedWeek,
    pendingApprovals: pending.length,
    oldestPendingAt: oldest === null ? null : new Date(oldest).toISOString(),
  };
}

const mockSig = (hash: string) => `${keccak256(toHex(`sig:${hash}`))}${keccak256(toHex(`sig2:${hash}`)).slice(2, 68)}`;
const cap = (t: string) => (t ? t[0]!.toUpperCase() + t.slice(1) : t);

/** GET /api/receipts/:id/lineage from the mock tree (the payment leaf itself isn't in the tree). */
export function mockLineage(s: MockState, r: Receipt): Lineage {
  return {
    receiptId: r.id,
    hops: r.authorityChain.map((hash, i) => {
      const n = s.tree.find((x) => x.id === hash);
      if (n) return { hash, kind: n.kind, known: true, delegator: n.delegator, delegatorLabel: n.delegatorLabel, delegate: n.delegate, delegateLabel: n.delegateLabel, signature: mockSig(hash), caveats: n.caveats };
      if (i === 0)
        return {
          hash,
          kind: "leaf" as const,
          known: true,
          delegator: null,
          delegatorLabel: cap(r.agent),
          delegate: fx.RELAYER,
          delegateLabel: "Facilitator relayer",
          signature: mockSig(hash),
          caveats: [`Pays ${r.payeeLabel} exactly ${Number(BigInt(r.amount)) / 1e6} tUSD8, once.`, "Only the facilitator's relayer can redeem it."],
        };
      return { hash, kind: null, known: false, delegator: null, delegatorLabel: null, delegate: null, delegateLabel: null, signature: null, caveats: [] };
    }),
  };
}

function csv(rows: Receipt[]): string {
  const head = ["id", "createdAt", "agent", "payee", "payeeLabel", "amount_atomic", "amount_tusd8", "stage", "tx", "explorerUrl", "authorityChain"];
  const q = (v: unknown) => {
    const t = v === null || v === undefined ? "" : String(v);
    return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
  };
  const tusd = (a: string) => {
    const n = BigInt(a);
    return `${n / 1_000_000n}.${(n % 1_000_000n).toString().padStart(6, "0")}`;
  };
  return [head.join(","), ...rows.map((r) => [r.id, r.createdAt, r.agent, r.payee, r.payeeLabel, r.amount, tusd(r.amount), r.stage, r.tx, r.explorerUrl, r.authorityChain.join(" > ")].map(q).join(","))].join("\n") + "\n";
}

/** A deterministic, plain-language policy preview: a stand-in for the gateway's DeepSeek call. Nothing is signed. */
export function mockPolicyPreview(text: string): PolicyPreview {
  const t = text.toLowerCase();
  const num = (re: RegExp) => {
    const m = t.match(re);
    return m ? m[1] : undefined;
  };
  const toAtomic = (s: string) => {
    const [w, f = ""] = s.split(".");
    return (BigInt(w || "0") * 1_000_000n + BigInt((f + "000000").slice(0, 6))).toString();
  };
  const amount = num(/\$?\s*(\d+(?:\.\d+)?)\s*(?:tusd8|usd|dollars?)?\s*(?:\/|a|per|every)\s*(?:day|week|month|hour)/) ?? num(/\$\s*(\d+(?:\.\d+)?)/) ?? num(/(\d+(?:\.\d+)?)\s*tusd8/) ?? "1";
  const unit = (t.match(/(?:\/|a|per|every)\s*(day|week|month|hour)/) ?? [])[1];
  const seconds = unit === "day" ? 86_400 : unit === "week" ? 604_800 : unit === "hour" ? 3_600 : unit === "month" ? 2_592_000 : null;
  const maxPer =
    num(/no (?:single )?(?:payment|purchase|call) (?:may |can |should )?(?:be )?(?:exceed|over|above|more than)\s*\$?\s*(\d+(?:\.\d+)?)/) ??
    num(/(?:max(?:imum)?|at most|up to)\s*(?:of )?\$?\s*(\d+(?:\.\d+)?)\s*(?:tusd8|usd)?\s*(?:per|each|a)\s*(?:payment|call|purchase)/);
  const minRep = Number(num(/reputation\s*(?:≥|>=|of at least|at least|above|over)?\s*(\d{1,3})/) ?? "70");
  const days = num(/(\d+)\s*days?/);
  const expiresInSeconds = /month end|end of (?:the )?month/.test(t) ? 30 * 86_400 : days ? Number(days) * 86_400 : /24 ?h|a day|one day|tomorrow/.test(t) ? 86_400 : 7 * 86_400;
  const who = (text.match(/\b(?:give|grant|let|allow)\s+(?:the\s+)?([A-Z][\w-]*(?:\s+agent)?)/) ?? [])[1] ?? "New agent";
  const cap = toAtomic(amount);
  const policy: PolicyPreview["policy"] = {
    delegateLabel: who.replace(/\s+agent$/i, ""),
    cap: seconds ? (BigInt(cap) * BigInt(Math.max(1, Math.ceil(expiresInSeconds / seconds)))).toString() : cap,
    period: seconds ? { amount: cap, seconds } : null,
    expiresInSeconds,
    maxPerPayment: maxPer ? toAtomic(maxPer) : null,
    payees: /allow ?list|listed|only (?:these|the following)/.test(t) ? "listed" : "erc8004-verified",
    minReputation: Math.min(100, Math.max(0, minRep)),
  };
  const f = (a: string) => `${Number(BigInt(a)) / 1e6} tUSD8`;
  const plain = [
    `${policy.delegateLabel} may spend at most ${f(policy.cap)} in total.`,
    ...(policy.period ? [`At most ${f(policy.period.amount)} every ${unit}.`] : []),
    ...(policy.maxPerPayment ? [`No single payment may exceed ${f(policy.maxPerPayment)}.`] : []),
    policy.payees === "erc8004-verified" ? `Only ERC-8004-verified agents with reputation ≥ ${policy.minReputation} can be paid.` : "Only payees on an approved list can be paid.",
    `The grant expires in ${Math.round(policy.expiresInSeconds / 86_400)} day(s).`,
    "A guardian can freeze it instantly.",
  ];
  const warnings: string[] = [];
  if (!/\d/.test(t)) warnings.push("No amount was given, so a 1 tUSD8 default was used. Check the cap before you sign.");
  if (policy.minReputation < 50) warnings.push("A reputation minimum below 50 lets low-trust agents be paid.");
  if (!policy.maxPerPayment) warnings.push("There's no per-payment limit; one payment could use the whole period's budget.");
  return { policy, plain, warnings };
}

export function createMockHandler(state: MockState = createMockState(), o: MockOptions = {}): Handler {
  const live = o.live ?? true;
  const eventDelay = o.eventDelayMs ?? 450;

  const startRun = (kind: "showcase" | "redteam", events: ReturnType<typeof fx.redteamEvents>) => {
    const id = `${kind}-${Date.now().toString(36)}`;
    const start = Date.now();
    const list: RunEvent[] = events.map((ev, i) => ({
      runId: id,
      seq: i,
      at: new Date(start + i * eventDelay).toISOString(),
      ...ev,
      pass: ev.pass ?? null,
      done: false,
    }));
    list.push({ runId: id, seq: list.length, at: new Date(start + list.length * eventDelay).toISOString(), actor: kind, step: kind === "showcase" ? "showcase finished" : "suite finished", status: "pass", note: kind === "showcase" ? "every check passed" : `${events.length / 2} of ${events.length / 2} cases blocked`, tx: null, explorerUrl: null, pass: true, done: true });
    state.runs.set(id, list);
    return json({ id, eventsUrl: `/api/runs/${id}/events` });
  };

  const sse = (events: RunEvent[], after: number) => {
    const enc = new TextEncoder();
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      async start(c) {
        for (const ev of events.filter((x) => x.seq > after)) {
          await sleep(eventDelay);
          if (cancelled) return;
          c.enqueue(enc.encode(`id: ${ev.seq}\nevent: run\ndata: ${JSON.stringify(ev)}\n\n`));
        }
        c.close();
      },
      cancel() {
        cancelled = true;
      },
    });
    return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
  };

  /** Wizard-made treasuries (kernel → owner, live after submit) and their tUSD8 balance polls. */
  const kernels = new Map<string, { owner: string; live: boolean; polls: number }>();

  const kill = (k: KillRequest) => {
    const tx = randHex(32);
    if (k.action === "tripDelegation") {
      const ids = subtree(state.tree, k.delegationHash);
      if (!state.tree.some((n) => n.id === k.delegationHash)) return err(404, "That delegation isn't in this treasury's tree.");
      for (const n of state.tree) if (ids.has(n.id) && n.status === "active") (n.status = "frozen"), (n.statusReason = `${n.id === k.delegationHash ? "This delegation" : "A budget above it"}: frozen by the guardian. ${k.reason}`), (n.breaker = { code: 2, link: k.delegationHash, agent: null });
      const top = state.tree.find((n) => n.id === k.delegationHash)!;
      state.alerts.unshift({ id: `al-${Date.now()}`, agent: top.delegate as `0x${string}`, agentLabel: top.delegateLabel, reason: `${top.delegateLabel}'s branch and everything under it are frozen. ${k.reason}`, action: "trip", tx, explorerUrl: `${fx.EXPLORER}${tx}`, at: iso() });
    } else if (k.action === "quarantineAgent") {
      const hit = state.tree.filter((n) => n.delegate.toLowerCase() === k.agent.toLowerCase());
      if (!hit.length) return err(404, "That agent has no delegation in this treasury.");
      for (const n of hit) if (n.status === "active") (n.status = "quarantined"), (n.statusReason = `Agent quarantined: ${k.reason}`), (n.breaker = { code: 4, link: n.id, agent: getAddress(k.agent) });
      state.alerts.unshift({ id: `al-${Date.now()}`, agent: k.agent, agentLabel: hit[0]!.delegateLabel, reason: `${hit[0]!.delegateLabel} is quarantined; every chain it is in is refused. ${k.reason}`, action: "quarantine", tx, explorerUrl: `${fx.EXPLORER}${tx}`, at: iso() });
    } else {
      state.realmFrozen = true;
      const top = state.tree.find((n) => !n.parentId)?.id ?? fx.H.root;
      for (const n of state.tree) if (n.status === "active") (n.status = "frozen"), (n.statusReason = `Treasury frozen: ${k.reason}`), (n.breaker = { code: 1, link: top, agent: null });
      state.alerts.unshift({ id: `al-${Date.now()}`, agent: fx.TREASURY, agentLabel: "Acme treasury", reason: `The whole treasury is frozen. ${k.reason}`, action: "trip", tx, explorerUrl: `${fx.EXPLORER}${tx}`, at: iso() });
    }
    return json({ tx, explorerUrl: `${fx.EXPLORER}${tx}`, status: "sequenced", gasUsed: "52212" });
  };

  /** Undo a kill: nodes blocked by exactly that stop become active again. */
  const reset = (r: ResetRequest) => {
    const tx = randHex(32);
    const hit = state.tree.filter((n) =>
      r.action === "resetDelegation"
        ? n.breaker?.code === 2 && n.breaker.link === r.delegationHash
        : r.action === "releaseAgent"
          ? (n.breaker?.code === 3 || n.breaker?.code === 4) && n.breaker.agent?.toLowerCase() === r.agent.toLowerCase()
          : n.breaker?.code === 1,
    );
    if (r.action === "resetRealm") state.realmFrozen = false;
    for (const n of hit) (n.status = "active"), (n.statusReason = null), (n.breaker = null);
    const label = r.action === "resetRealm" ? "Acme treasury" : r.action === "releaseAgent" ? (hit[0]?.delegateLabel ?? r.agent) : (state.tree.find((n) => n.id === r.delegationHash)?.delegateLabel ?? "A branch");
    const what = r.action === "resetRealm" ? "The treasury is unfrozen." : r.action === "releaseAgent" ? `${label} is released.` : `${label}'s branch is unfrozen.`;
    state.alerts.unshift({ id: `al-${Date.now()}`, agent: r.action === "releaseAgent" ? getAddress(r.agent) : fx.TREASURY, agentLabel: label, reason: `${what} Treasury UserOp signed by the CFO.`, action: "none", tx, explorerUrl: `${fx.EXPLORER}${tx}`, at: iso() });
    return json({ tx, explorerUrl: `${fx.EXPLORER}${tx}`, status: "sequenced", gasUsed: "118430" });
  };

  return async (req) => {
    const u = new URL(req.url);
    const p = u.pathname.replace(/\/+$/, "");
    const m = req.method.toUpperCase();
    if (o.latencyMs) await sleep(o.latencyMs);
    const body = async <T>() => (await req.json().catch(() => ({}))) as T;
    let mm: RegExpMatchArray | null;

    if (m === "GET" && p === "/api/health") return json({ ok: true, chainId: 44005, services: { facilitator: true, vendors: true, receipts: true, watchtower: true, signer: true, mock: true } });
    if (m === "GET" && p === "/api/org") return json(fx.org());
    if (m === "GET" && p === "/api/tree") {
      if (live) tick(state);
      return json({ updatedAt: iso(), nodes: state.tree });
    }
    if (m === "GET" && p === "/api/receipts") {
      const limit = Math.min(200, Math.max(1, Number(u.searchParams.get("limit") ?? "50") || 50));
      const start = Number(u.searchParams.get("cursor") ?? "0") || 0;
      const del = u.searchParams.get("delegation")?.toLowerCase();
      const txs = u.searchParams.get("tx")?.toLowerCase().split(",");
      const rows = state.receipts.filter((r) => (!del || r.authorityChain.some((h) => h.toLowerCase() === del)) && (!txs || (r.tx !== null && txs.includes(r.tx.toLowerCase()))));
      const items = rows.slice(start, start + limit);
      return json({ items, cursor: start + limit < rows.length ? String(start + limit) : null });
    }
    if (m === "GET" && p === "/api/stats") return json(mockStats(state, Number(u.searchParams.get("tzOffset") ?? "0") || 0));
    if (m === "GET" && (mm = p.match(/^\/api\/receipts\/([^/]+)\/lineage$/))) {
      const r = state.receipts.find((x) => x.id === decodeURIComponent(mm![1]!));
      return r ? json(mockLineage(state, r)) : err(404, "There's no receipt with that id.");
    }
    if (m === "POST" && p === "/api/revoke") {
      const b = await body<{ delegationHash?: string }>();
      const top = state.tree.find((n) => n.id.toLowerCase() === String(b.delegationHash ?? "").toLowerCase());
      if (!top) return err(404, "The gateway doesn't know that delegation, so it can't build the revocation. Nothing was sent.");
      if (!top.revokeBy) return err(403, `Only the delegator (${top.delegatorLabel}) can revoke this budget, and the gateway doesn't hold that key.`);
      if (top.status === "revoked") return err(409, "This budget is already revoked. Nothing was sent.");
      const tx = randHex(32);
      const ids = subtree(state.tree, top.id);
      for (const n of state.tree)
        if (ids.has(n.id)) (n.status = "revoked"), (n.remaining = "0"), (n.statusReason = n.id === top.id ? "This delegation has been revoked." : `Its parent link (${top.delegatorLabel} → ${top.delegateLabel}) has been revoked.`);
      top.revokedTx = tx;
      return json({ tx, explorerUrl: `${fx.EXPLORER}${tx}`, status: "sequenced", gasUsed: "195416" });
    }
    if (m === "POST" && p === "/api/kill/reset") {
      const r = await body<ResetRequest>();
      if (!r || !["resetDelegation", "releaseAgent", "resetRealm"].includes((r as { action?: string }).action ?? "")) return err(400, "Say what to undo: a branch, an agent or the whole treasury.");
      return reset(r);
    }
    if (m === "GET" && p === "/api/receipts/export.csv") return new Response(csv(state.receipts), { headers: { "content-type": "text/csv" } });
    if (m === "GET" && p === "/api/approvals") return json(state.approvals);
    if (m === "POST" && (mm = p.match(/^\/api\/approvals\/([^/]+)\/(approve|reject)$/))) {
      const a = state.approvals.find((x) => x.id === decodeURIComponent(mm![1]!));
      if (!a) return err(404, "There's no approval request with that id.");
      if (a.status !== "pending") return err(409, `This request is already ${a.status}.`);
      if (mm[2] === "reject") {
        a.status = "rejected";
        return json(a);
      }
      a.status = "approved";
      return json({ approval: a, delegationHash: randHex(32), tx: null });
    }
    if (m === "GET" && p === "/api/alerts") return json(state.alerts);
    if (m === "POST" && p === "/api/kill") {
      const k = await body<KillRequest>();
      if (!k || !["tripDelegation", "quarantineAgent", "tripRealm"].includes((k as { action?: string }).action ?? "")) return err(400, "Say what to stop: a branch, an agent or the whole treasury.");
      return kill(k);
    }
    if (m === "POST" && p === "/api/policy/preview") {
      const b = await body<{ text?: string }>();
      if (!b.text || b.text.trim().length < 3) return err(400, "Describe the budget in a sentence first.");
      await sleep(600);
      return json(mockPolicyPreview(b.text));
    }
    if (m === "POST" && p === "/api/sandbox/session") {
      const b = await body<{ address?: string }>();
      if (!b.address || !/^0x[0-9a-fA-F]{40}$/.test(b.address)) return err(400, "That isn't an address.");
      const address = getAddress(b.address);
      const existing = state.sessions.get(address.toLowerCase());
      if (existing && existing.expiresAt * 1000 > Date.now()) return json(existing);
      const now = Math.floor(Date.now() / 1000);
      const d = (delegate: string, delegator: string, authority: string, salt: string) => ({ delegate, delegator, authority, caveats: [], salt, signature: "0x" });
      const s: SandboxSession = {
        address,
        chain: [d(address, fx.SANDBOX_ISSUER, fx.H.sandbox, String(now)), d(fx.SANDBOX_ISSUER, fx.TREASURY, `0x${"f".repeat(64)}`, "1")],
        cap: "50000",
        expiresAt: now + 30 * 60,
        vendorsUrl: "mock://vendors",
        facilitatorUrl: "mock://facilitator",
        remaining: "50000",
      };
      state.sessions.set(address.toLowerCase(), s);
      return json(s);
    }
    if (m === "GET" && (mm = p.match(/^\/api\/sandbox\/session\/(0x[0-9a-fA-F]{40})$/))) {
      const s = state.sessions.get(mm[1]!.toLowerCase());
      return s ? json(s) : err(404, "There's no sandbox session for that key. Start a new one.");
    }
    if (m === "GET" && (mm = p.match(/^\/api\/settlements\/(.+)$/))) {
      const id = decodeURIComponent(mm[1]!);
      let rec = state.settlements.get(id);
      if (!rec) state.settlements.set(id, (rec = { createdAt: Date.now(), tx: randHex(32) }));
      const age = Date.now() - rec.createdAt;
      const finality = age > 45_000 ? "verified" : age > 15_000 ? "virtual" : "sequenced";
      const st: Settlement = { id, status: finality === "verified" ? "verified" : "sequenced", finality, transaction: rec.tx, explorerUrl: `${fx.EXPLORER}${rec.tx}`, errorMessage: null };
      return json(st);
    }
    if (m === "POST" && p === "/api/showcase/run") return startRun("showcase", fx.SHOWCASE_EVENTS);
    if (m === "POST" && p === "/api/redteam/run") {
      const b = await body<{ cases?: string[] }>();
      return startRun("redteam", fx.redteamEvents(b.cases));
    }
    if (m === "GET" && (mm = p.match(/^\/api\/runs\/([^/]+)\/events$/))) {
      const run = state.runs.get(decodeURIComponent(mm[1]!));
      if (!run) return err(404, "There's no run with that id.");
      return sse(run, Number(req.headers.get("last-event-id") ?? "-1"));
    }
    if (m === "GET" && p === "/api/vendors") return json(fx.vendors());
    if (m === "POST" && p === "/api/setup/kernel") {
      const b = await body<{ owner?: string }>();
      if (!b.owner || !/^0x[0-9a-fA-F]{40}$/.test(b.owner)) return err(400, "Connect a wallet first: the owner address is missing.");
      const kernel = getAddress(`0x${keccak256(toHex(`kernel:${b.owner.toLowerCase()}`)).slice(26)}`);
      if (!kernels.has(kernel.toLowerCase())) kernels.set(kernel.toLowerCase(), { owner: getAddress(b.owner), live: false, polls: 0 });
      const userOp = { sender: kernel, nonce: "0x0", initCode: "0x", callData: "0x", accountGasLimits: `0x${"0".repeat(64)}`, preVerificationGas: "0x0", gasFees: `0x${"0".repeat(64)}`, paymasterAndData: "0x", signature: "0x" };
      return json({
        kernel,
        deployed: false,
        userOpHash: keccak256(toHex(`userop:${kernel}:${Date.now()}`)),
        userOp,
        steps: [
          `Deploy your Kernel v3.1 treasury at ${kernel} (counterfactual address, owned by your wallet).`,
          "Install the Quartermaster DelegationManager as an executor, so signed delegations can spend from it.",
          "Appoint the guardian on the BreakerRegistry, so a branch can be frozen in one transaction.",
          "Our relayer submits the UserOp and pays the gas; your wallet only signs.",
        ],
      });
    }
    if (m === "POST" && p === "/api/setup/grant/draft") {
      const b = await body<{ kernel?: string; delegate?: string; policy?: PolicyPreview["policy"] }>();
      const k = kernels.get(String(b.kernel ?? "").toLowerCase());
      if (!k?.live) return err(404, `${b.kernel} isn't a treasury created by this setup wizard (or it isn't live yet). Create it first.`);
      if (!b.delegate || !/^0x[0-9a-fA-F]{40}$/.test(b.delegate) || !b.policy) return err(400, "The request doesn't fit: kernel, delegate and policy are needed.");
      const kernel = getAddress(b.kernel!);
      const delegation = { delegate: getAddress(b.delegate), delegator: kernel, authority: `0x${"f".repeat(64)}`, caveats: [], salt: String(Date.now()), signature: "0x" };
      const hash = keccak256(toHex(JSON.stringify(delegation)));
      const pol = b.policy;
      return json({
        kernel,
        delegationHash: hash,
        delegation,
        typedData: { domain: { name: "Kernel", version: "0.3.1", chainId: 44005, verifyingContract: kernel }, types: { Kernel: [{ name: "hash", type: "bytes32" }] }, primaryType: "Kernel", message: { hash: keccak256(toHex(`digest:${hash}`)) } },
        summary: [
          `${kernel} lets ${getAddress(b.delegate)} spend from this budget.`,
          "Only tUSD8 transfers are allowed.",
          `At most ${Number(pol.cap) / 1e6} tUSD8 in total.`,
          ...(pol.period ? [`At most ${Number(pol.period.amount) / 1e6} tUSD8 every ${Math.round(pol.period.seconds / 86_400)} day(s).`] : []),
          `Only ERC-8004-verified agents with reputation ≥ ${pol.minReputation} can be paid.`,
          `A guardian of treasury ${kernel} can freeze it instantly.`,
        ],
      });
    }
    if (m === "POST" && p === "/api/setup/grant") {
      const b = await body<{ delegation?: Record<string, unknown>; label?: string }>();
      const d = b.delegation ?? {};
      const k = kernels.get(String(d.delegator ?? "").toLowerCase());
      if (!k?.live) return err(404, "That isn't a treasury created by this setup wizard.");
      if (!/^0x00[0-9a-fA-F]{130}$/.test(String(d.signature ?? ""))) return err(400, "The signature must be 0x00 followed by the wallet's 65-byte signature (Kernel's root validator).");
      const hash = keccak256(toHex(JSON.stringify({ ...d, signature: "0x" })));
      const kernel = getAddress(String(d.delegator));
      if (!state.tree.some((n) => n.id === hash))
        state.tree.push({ id: hash, parentId: null, kind: "root", delegator: kernel, delegate: getAddress(String(d.delegate)), delegatorLabel: `Your treasury ${kernel.slice(0, 6)}…${kernel.slice(-4)}`, delegateLabel: b.label ?? "Your agent", cap: "1500000", spent: "0", remaining: "1500000", period: null, expiresAt: Math.floor(Date.now() / 1000) + 2_592_000, status: "active", statusReason: null, caveats: ["Only tUSD8 transfers are allowed."], createdAt: iso(), breaker: null, revokeBy: null, revokedTx: null, treasury: kernel });
      return json({ delegationHash: hash, treasury: kernel, delegation: d });
    }
    if (m === "GET" && (mm = p.match(/^\/api\/setup\/treasury\/(0x[0-9a-fA-F]{40})$/))) {
      const k = kernels.get(mm[1]!.toLowerCase());
      if (!k?.live) return err(404, `${mm[1]} isn't a treasury created by this setup wizard (or it isn't live yet).`);
      k.polls++;
      const kernel = getAddress(mm[1]!);
      // the mock "receives" 1 tUSD8 after a few polls, so the funding step shows both states
      return json({ kernel, owner: k.owner, balance: k.polls > 2 ? "1000000" : "0", grants: state.tree.filter((n) => n.treasury === kernel).map((n) => n.id) });
    }
    if (m === "POST" && p === "/api/setup/kernel/submit") {
      const b = await body<{ signature?: string; userOp?: { sender?: string } }>();
      if (!b.signature || !/^0x[0-9a-fA-F]+$/.test(b.signature)) return err(400, "The wallet's signature is missing.");
      const k = kernels.get(String(b.userOp?.sender ?? "").toLowerCase());
      if (k) k.live = true;
      const tx = randHex(32);
      return json({ tx, explorerUrl: `${fx.EXPLORER}${tx}`, status: "sequenced", gasUsed: "412000" });
    }
    return undefined;
  };
}

/** A `fetch` answered by the mock (browser mock mode). Unknown routes get a plain 404. */
export function mockFetch(o: MockOptions = { latencyMs: 120 }): typeof fetch {
  const handle = createMockHandler(createMockState(), o);
  return async (input, init) => {
    const req = input instanceof Request ? input : new Request(typeof input === "string" ? input : input.toString(), init);
    return (await handle(req)) ?? err(404, `The mock gateway has no route for ${req.method} ${new URL(req.url).pathname}.`);
  };
}
