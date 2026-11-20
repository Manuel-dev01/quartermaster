/**
 * How the browser reaches x402 vendors and the facilitator. `direct` is a plain cross-origin fetch; `proxy` goes
 * through this app's /api/x402-proxy route, carrying PAYMENT-SIGNATURE in the JSON body (so neither CORS nor a
 * 16 KB request-header limit on our side matters). In `auto`, the first network failure on an origin switches that
 * origin to the proxy for the rest of the page's life. The payment itself is always built and signed in the browser.
 */
import { VENDOR_TRANSPORT, type VendorTransportMode } from "./config";

export interface ProxyRequest {
  url: string;
  method: "GET" | "POST";
  /** Only these request headers are forwarded. */
  headers?: { "payment-signature"?: string; "content-type"?: string };
  body?: string;
}

export const PROXY_PATH = "/api/x402-proxy";

function headerObject(h: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  new Headers(h).forEach((v, k) => (out[k.toLowerCase()] = v));
  return out;
}

export function viaProxy(proxyPath = PROXY_PATH, base?: typeof fetch): typeof fetch {
  const f = base ?? ((...a: Parameters<typeof fetch>) => globalThis.fetch(...a));
  return async (input, init = {}) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const h = headerObject(init.headers);
    const req: ProxyRequest = {
      url,
      method: (init.method?.toUpperCase() === "POST" ? "POST" : "GET") as ProxyRequest["method"],
      headers: {
        ...(h["payment-signature"] ? { "payment-signature": h["payment-signature"] } : {}),
        ...(h["content-type"] ? { "content-type": h["content-type"] } : {}),
      },
      body: typeof init.body === "string" ? init.body : undefined,
    };
    return f(proxyPath, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(req), signal: init.signal });
  };
}

export interface Transport {
  fetch: typeof fetch;
  /** The mode an origin ended up using (for the UI and the handoff's timing notes). */
  modeFor(url: string): "direct" | "proxy";
}

export function createTransport(mode: VendorTransportMode = VENDOR_TRANSPORT, o: { proxyPath?: string; base?: typeof fetch } = {}): Transport {
  const base = o.base ?? ((...a: Parameters<typeof fetch>) => globalThis.fetch(...a));
  const proxy = viaProxy(o.proxyPath, base);
  const forced = new Set<string>();
  const origin = (u: string) => {
    try {
      return new URL(u).origin;
    } catch {
      return u;
    }
  };
  const urlOf = (i: Parameters<typeof fetch>[0]) => (typeof i === "string" ? i : i instanceof URL ? i.toString() : i.url);
  return {
    modeFor: (u) => (mode === "proxy" || (mode === "auto" && forced.has(origin(u))) ? "proxy" : "direct"),
    fetch: async (input, init) => {
      const o2 = origin(urlOf(input));
      if (mode === "proxy" || forced.has(o2)) return proxy(input, init);
      try {
        return await base(input, init);
      } catch (e) {
        if (mode === "direct" || (e as Error)?.name === "AbortError") throw e;
        forced.add(o2); // CORS or network refusal: use the same-origin proxy from now on
        return proxy(input, init);
      }
    },
  };
}
