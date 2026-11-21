/** Small shared helpers: JSON over HTTP with timeouts and plain-language errors, errors with HTTP status, formatting. */
import { formatUnits, getAddress, isAddress, type Address } from "viem";

/** An error the API turns into `{error}` with this HTTP status. Messages are plain language. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export class UpstreamError extends Error {
  constructor(
    readonly service: string,
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

export interface FetchJsonOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

const wire = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x));

/** fetch + JSON with a timeout. Throws UpstreamError (plain language) for transport errors and non-2xx answers. */
export async function fetchJson<T = unknown>(service: string, url: string, o: FetchJsonOptions = {}): Promise<T> {
  let res: Response;
  try {
    res = await (o.fetch ?? fetch)(url, {
      method: o.method ?? (o.body === undefined ? "GET" : "POST"),
      headers: { accept: "application/json", ...(o.body === undefined ? {} : { "content-type": "application/json" }), ...(o.headers ?? {}) },
      body: o.body === undefined ? undefined : wire(o.body),
      signal: AbortSignal.timeout(o.timeoutMs ?? 8_000),
    });
  } catch {
    throw new UpstreamError(service, `The ${service} isn't reachable right now.`);
  }
  const text = await res.text();
  let body: unknown;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    body = undefined;
  }
  if (!res.ok) {
    const msg = body && typeof body === "object" && "error" in body ? String((body as { error: unknown }).error) : `HTTP ${res.status}`;
    throw new UpstreamError(service, `The ${service} answered: ${msg}`, res.status);
  }
  return body as T;
}

/** An explorer link for `hash`, or null when this chain has no explorer (prefix null) or there's no hash. Never "". */
export const txUrl = (prefix: string | null | undefined, hash: string | null | undefined): string | null => (prefix && hash ? `${prefix}${hash}` : null);

export const tusd = (v: bigint | string) => `${formatUnits(BigInt(v), 6)} tUSD8`;
export const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
export const nowS = () => Math.floor(Date.now() / 1000);
export const iso = (ms: number) => new Date(ms).toISOString();
export const toAddress = (s: string): Address | undefined => (isAddress(s, { strict: false }) ? getAddress(s) : undefined);
export const json = (v: unknown) => JSON.parse(wire(v));

/** A sliding-window counter per key (in memory). */
export class WindowLimiter {
  private readonly hits = new Map<string, number[]>();
  constructor(
    private readonly max: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {}
  /** true and counts the hit when under the limit; false otherwise (nothing counted). */
  take(key: string): boolean {
    const t = this.now();
    const arr = (this.hits.get(key) ?? []).filter((x) => t - x < this.windowMs);
    if (arr.length >= this.max) {
      this.hits.set(key, arr);
      return false;
    }
    arr.push(t);
    this.hits.set(key, arr);
    if (this.hits.size > 10_000) for (const [k, v] of this.hits) if (!v.some((x) => t - x < this.windowMs)) this.hits.delete(k);
    return true;
  }
  /** Seconds until the next hit for `key` would be allowed. */
  retryAfter(key: string): number {
    const t = this.now();
    const arr = (this.hits.get(key) ?? []).filter((x) => t - x < this.windowMs);
    if (arr.length < this.max) return 0;
    return Math.ceil((this.windowMs - (t - arr[0]!)) / 1000);
  }
}
