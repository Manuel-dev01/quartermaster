/**
 * Typed gateway client. Every JSON response is validated with the @quartermaster/api schemas, so a component never
 * sees data that doesn't match the contract; a mismatch becomes a GatewayError with a plain-language message.
 *
 * With NEXT_PUBLIC_QM_MOCK=1 the same client talks to an in-browser mock (src/mocks/gateway.ts) through an injected
 * fetch, so the mock goes through exactly the same validation.
 */
import {
  Alert,
  Approval,
  ApproveResult,
  Health,
  KillResult,
  Lineage,
  Org,
  PolicyPreview,
  ReceiptsPage,
  ResetResult,
  RevokeResult,
  RunEvent,
  RunStarted,
  SandboxSession,
  SetupGrantDraft,
  SetupGrantResult,
  SetupKernelPlan,
  SetupTreasury,
  Settlement,
  Stats,
  Tree,
  TxResult,
  Vendor,
  type ApproveResult as ApproveResultT,
  type KillRequest,
  type ResetRequest,
  type RunEvent as RunEventT,
  type SetupKernelPlan as SetupKernelPlanT,
} from "@quartermaster/api";
import { z } from "zod";
import { GATEWAY_URL, MOCK, STORAGE } from "./config";

export type { Alert, Approval, Health, Lineage, LineageHop, Org, PolicyPreview, ReceiptsPage, Receipt, ResetRequest, RunEvent, SandboxSession, Settlement, Stats, Tree, TreeNode, TxResult, Vendor } from "@quartermaster/api";
export type RunStartedT = z.infer<typeof RunStarted>;
export type PolicyPreviewRequestT = { text: string; parent?: `0x${string}` };
export type SetupKernelRequestT = { owner: `0x${string}`; initialGrant?: z.infer<typeof PolicyPreview>["policy"] };

export class GatewayError extends Error {
  readonly status: number;
  readonly route: string;
  /** Schema issues when the response didn't match the contract. */
  readonly issues?: string[];
  readonly code?: string;
  constructor(message: string, o: { status: number; route: string; issues?: string[]; code?: string }) {
    super(message);
    this.name = "GatewayError";
    this.status = o.status;
    this.route = o.route;
    this.issues = o.issues;
    this.code = o.code;
  }
}

export interface GatewayClient {
  readonly baseUrl: string;
  readonly mock: boolean;
  health(): Promise<Health>;
  org(): Promise<Org>;
  tree(): Promise<Tree>;
  /** `delegation`: only payments under that budget; `tx`: only those tx hashes (both server-side filters). */
  receipts(q?: { limit?: number; cursor?: string | null; delegation?: string; tx?: string[] }): Promise<ReceiptsPage>;
  receiptsCsv(): Promise<string>;
  approvals(): Promise<Approval[]>;
  approve(id: string, body?: { signature?: `0x${string}` }): Promise<ApproveResultT>;
  /** `reason` (optional, ≤ 200 chars) is saved with the rejection and shown to the agent. */
  reject(id: string, reason?: string): Promise<Approval>;
  alerts(): Promise<Alert[]>;
  kill(req: KillRequest): Promise<TxResult>;
  /** Undo a kill switch (admin): one treasury UserOp, signed by the CFO, relayed by the gateway. */
  resetKill(req: ResetRequest): Promise<TxResult>;
  /** Revoke a delegation for good (admin): DelegationManager.disableDelegation from its delegator (see TreeNode.revokeBy). */
  revoke(req: { delegationHash: `0x${string}` }): Promise<TxResult>;
  /** Spending today / last 7 days / by agent. `tzOffset` = Date#getTimezoneOffset() so "today" is the viewer's day. */
  stats(q?: { tzOffset?: number }): Promise<z.infer<typeof Stats>>;
  /** Each hop of a receipt's authority chain, leaf first, with labels, caveats and signatures. */
  lineage(receiptId: string): Promise<z.infer<typeof Lineage>>;
  policyPreview(req: PolicyPreviewRequestT): Promise<PolicyPreview>;
  createSandboxSession(req: { address: `0x${string}`; captcha?: string }): Promise<SandboxSession>;
  getSandboxSession(address: string): Promise<SandboxSession>;
  settlement(id: string): Promise<Settlement>;
  runShowcase(): Promise<RunStartedT>;
  runRedteam(cases?: string[]): Promise<RunStartedT>;
  /** Stream a run's events (SSE). Resolves when the run is done, the stream ends, or `signal` aborts. */
  streamRun(eventsUrl: string, onEvent: (e: RunEventT) => void, o?: { signal?: AbortSignal }): Promise<void>;
  vendors(): Promise<Vendor[]>;
  setupKernel(req: SetupKernelRequestT): Promise<SetupKernelPlanT>;
  setupKernelSubmit(req: { userOp: Record<string, unknown>; signature: `0x${string}` }): Promise<TxResult>;
  /** First budget: the unsigned grant from a wizard-made treasury to the browser's agent key, plus what the wallet signs. */
  setupGrantDraft(req: { kernel: `0x${string}`; delegate: `0x${string}`; policy: z.infer<typeof PolicyPreview>["policy"] }): Promise<z.infer<typeof SetupGrantDraft>>;
  /** Register the owner-signed grant (checked by ERC-1271 on the treasury). */
  setupGrant(req: { delegation: Record<string, unknown>; label?: string }): Promise<z.infer<typeof SetupGrantResult>>;
  /** A wizard-made treasury's tUSD8 balance and registered grants. */
  setupTreasury(kernel: string): Promise<z.infer<typeof SetupTreasury>>;
}

export interface ClientOptions {
  baseUrl?: string;
  fetch?: typeof fetch;
  /** Bearer token for admin routes (approve, kill, runs). Read on every request. */
  adminToken?: () => string | null | undefined;
  mock?: boolean;
}

function issuesOf(e: z.ZodError): string[] {
  return e.issues.slice(0, 8).map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);
}

function plainStatus(status: number): string {
  if (status === 400) return "The request wasn't accepted.";
  if (status === 401 || status === 403) return "This action needs the console's admin token.";
  if (status === 404) return "Not found.";
  if (status === 409) return "That has already been done.";
  if (status === 429) return "Too many requests. Wait a few seconds and try again.";
  if (status >= 500) return "The gateway had a problem. Try again in a moment.";
  return `The gateway answered ${status}.`;
}

export function createGatewayClient(o: ClientOptions = {}): GatewayClient {
  const baseUrl = (o.baseUrl ?? GATEWAY_URL).replace(/\/+$/, "");
  const f: typeof fetch = o.fetch ?? ((...a) => globalThis.fetch(...a));
  const url = (path: string) => (/^https?:\/\//.test(path) ? path : `${baseUrl}${path.startsWith("/") ? "" : "/"}${path}`);

  const headers = (json: boolean): Headers => {
    const h = new Headers();
    if (json) h.set("content-type", "application/json");
    h.set("accept", "application/json");
    const t = o.adminToken?.();
    if (t) h.set("authorization", `Bearer ${t}`);
    return h;
  };

  async function request(method: "GET" | "POST", path: string, body?: unknown): Promise<Response> {
    let res: Response;
    // Never wait forever: a stalled answer would leave a screen on its spinner (polls skip while one is in flight).
    // POSTs get longer, since some wait for a transaction (sandbox session, setup, kill switches).
    const limitMs = method === "GET" ? 30_000 : 150_000;
    try {
      res = await f(url(path), { method, headers: headers(body !== undefined), body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(limitMs) });
    } catch (e) {
      const name = (e as { name?: string } | null)?.name;
      if (name === "TimeoutError" || name === "AbortError")
        throw new GatewayError(`The gateway didn't answer within ${limitMs / 1000} s. Try again in a moment.`, { status: 0, route: path });
      throw new GatewayError(`Couldn't reach the gateway at ${baseUrl}. Is it running?`, { status: 0, route: path });
    }
    if (!res.ok) {
      let message = plainStatus(res.status);
      let code: string | undefined;
      try {
        const j = (await res.json()) as { error?: unknown; message?: unknown; code?: unknown };
        const m = typeof j.error === "string" ? j.error : typeof j.message === "string" ? j.message : undefined;
        if (m) message = m;
        if (typeof j.code === "string") code = j.code;
      } catch {
        // not JSON; keep the status text
      }
      throw new GatewayError(message, { status: res.status, route: path, code });
    }
    return res;
  }

  async function json<T>(schema: z.ZodType<T>, method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    const res = await request(method, path, body);
    let raw: unknown;
    try {
      raw = await res.json();
    } catch {
      throw new GatewayError(`The gateway's answer for ${path} isn't JSON.`, { status: res.status, route: path });
    }
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      throw new GatewayError(`The gateway's answer for ${path} doesn't match the console's contract.`, { status: res.status, route: path, issues: issuesOf(parsed.error) });
    }
    return parsed.data;
  }

  const enc = encodeURIComponent;

  return {
    baseUrl,
    mock: Boolean(o.mock),
    health: () => json(Health, "GET", "/api/health"),
    org: () => json(Org, "GET", "/api/org"),
    tree: () => json(Tree, "GET", "/api/tree"),
    receipts: (q = {}) => {
      const p = new URLSearchParams();
      if (q.limit) p.set("limit", String(q.limit));
      if (q.cursor) p.set("cursor", q.cursor);
      if (q.delegation) p.set("delegation", q.delegation);
      if (q.tx?.length) p.set("tx", q.tx.join(","));
      const s = p.toString();
      return json(ReceiptsPage, "GET", `/api/receipts${s ? `?${s}` : ""}`);
    },
    receiptsCsv: async () => (await request("GET", "/api/receipts/export.csv")).text(),
    approvals: () => json(z.array(Approval), "GET", "/api/approvals"),
    approve: (id, body = {}) => json(ApproveResult, "POST", `/api/approvals/${enc(id)}/approve`, body),
    reject: (id, reason) => json(Approval, "POST", `/api/approvals/${enc(id)}/reject`, reason?.trim() ? { reason: reason.trim().slice(0, 200) } : {}),
    alerts: () => json(z.array(Alert), "GET", "/api/alerts"),
    kill: (req) => json(KillResult, "POST", "/api/kill", req),
    resetKill: (req) => json(ResetResult, "POST", "/api/kill/reset", req),
    revoke: (req) => json(RevokeResult, "POST", "/api/revoke", req),
    stats: (q = {}) => json(Stats, "GET", `/api/stats${q.tzOffset !== undefined ? `?tzOffset=${Math.trunc(q.tzOffset)}` : ""}`),
    lineage: (id) => json(Lineage, "GET", `/api/receipts/${enc(id)}/lineage`),
    policyPreview: (req) => json(PolicyPreview, "POST", "/api/policy/preview", req),
    createSandboxSession: (req) => json(SandboxSession, "POST", "/api/sandbox/session", req),
    getSandboxSession: (address) => json(SandboxSession, "GET", `/api/sandbox/session/${enc(address)}`),
    settlement: (id) => json(Settlement, "GET", `/api/settlements/${enc(id)}`),
    runShowcase: () => json(RunStarted, "POST", "/api/showcase/run", {}),
    runRedteam: (cases) => json(RunStarted, "POST", "/api/redteam/run", cases ? { cases } : {}),
    streamRun: (eventsUrl, onEvent, so = {}) => streamSse(f, url(eventsUrl), headers(false), onEvent, so.signal),
    vendors: () => json(z.array(Vendor), "GET", "/api/vendors"),
    setupKernel: (req) => json(SetupKernelPlan, "POST", "/api/setup/kernel", req),
    setupKernelSubmit: (req) => json(TxResult, "POST", "/api/setup/kernel/submit", req),
    setupGrantDraft: (req) => json(SetupGrantDraft, "POST", "/api/setup/grant/draft", req),
    setupGrant: (req) => json(SetupGrantResult, "POST", "/api/setup/grant", req),
    setupTreasury: (kernel) => json(SetupTreasury, "GET", `/api/setup/treasury/${enc(kernel)}`),
  };
}

/**
 * SSE over fetch (not EventSource): it can send the admin token, and the mock can answer it with a ReadableStream.
 * Reconnects up to 3 times with Last-Event-ID (the event's `seq`) and drops duplicates by `seq`.
 */
async function streamSse(f: typeof fetch, url: string, baseHeaders: Headers, onEvent: (e: RunEventT) => void, signal?: AbortSignal): Promise<void> {
  let lastSeq = -1;
  for (let attempt = 0; attempt < 4; attempt++) {
    if (signal?.aborted) return;
    const h = new Headers(baseHeaders);
    h.set("accept", "text/event-stream");
    if (lastSeq >= 0) h.set("last-event-id", String(lastSeq));
    let res: Response;
    try {
      res = await f(url, { headers: h, signal });
    } catch (e) {
      if (signal?.aborted) return;
      if (attempt === 3) throw new GatewayError("Lost the connection to the run's event stream.", { status: 0, route: url });
      await new Promise((r) => setTimeout(r, 1_000 * (attempt + 1)));
      continue;
    }
    if (!res.ok || !res.body) throw new GatewayError(plainStatus(res.status), { status: res.status, route: url });
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buf = "";
    let done = false;
    try {
      for (;;) {
        const { value, done: end } = await reader.read();
        if (end) break;
        buf += value;
        let i: number;
        while ((i = buf.search(/\r?\n\r?\n/)) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + (buf[i] === "\r" ? 4 : 2));
          const data = block
            .split(/\r?\n/)
            .filter((l) => l.startsWith("data:"))
            .map((l) => l.slice(5).replace(/^ /, ""))
            .join("\n");
          if (!data) continue;
          let raw: unknown;
          try {
            raw = JSON.parse(data);
          } catch {
            continue;
          }
          const ev = RunEvent.safeParse(raw);
          if (!ev.success) continue; // a keep-alive or an event from a newer contract
          if (ev.data.seq <= lastSeq) continue;
          lastSeq = ev.data.seq;
          onEvent(ev.data);
          if (ev.data.done) done = true;
        }
        if (done) break;
      }
    } catch (e) {
      if (signal?.aborted) return;
    } finally {
      reader.releaseLock?.();
    }
    if (done || signal?.aborted) return;
  }
}

/** Admin token for the demo org, kept in sessionStorage (never in the bundle). */
export function getAdminToken(): string | null {
  try {
    return globalThis.sessionStorage?.getItem(STORAGE.adminToken) ?? null;
  } catch {
    return null;
  }
}
export function setAdminToken(token: string | null): void {
  try {
    if (token) sessionStorage.setItem(STORAGE.adminToken, token);
    else sessionStorage.removeItem(STORAGE.adminToken);
  } catch {
    // storage blocked: the token lasts for this page only
  }
}

let singleton: GatewayClient | undefined;

/** The app-wide client: the HTTP gateway, or the in-browser mock when NEXT_PUBLIC_QM_MOCK=1. */
export function gateway(): GatewayClient {
  if (singleton) return singleton;
  if (MOCK) {
    // Loaded on first use so the mock and its fixtures stay out of the production bundle's main chunk.
    const mockFetch = import("../mocks/gateway").then((m) => m.mockFetch());
    singleton = createGatewayClient({ baseUrl: "http://mock.gateway", fetch: async (i, init) => (await mockFetch)(i, init), adminToken: getAdminToken, mock: true });
  } else {
    singleton = createGatewayClient({ adminToken: getAdminToken });
  }
  return singleton;
}

/** Save a string as a file (CSV export). Browser only. */
export function downloadText(filename: string, text: string, type = "text/csv"): void {
  const blob = new Blob([text], { type });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1_000);
}
