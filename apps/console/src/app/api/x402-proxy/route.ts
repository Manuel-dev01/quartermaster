/**
 * Same-origin relay for the judge sandbox: forwards one x402 request (GET a vendor resource, or POST the
 * facilitator's /verify) and returns the upstream status, body and x402 headers. The browser builds and signs the
 * payment; this route only carries bytes, and only to allowlisted origins (it is not an open proxy).
 *
 * Allowlist: QM_PROXY_ALLOW (comma-separated origins, server-only env). Outside production, loopback origins
 * (127.0.0.1 / localhost, any port) are also allowed, so the fork stack works with no configuration.
 */
import type { ProxyRequest } from "@/lib/transport";

export const dynamic = "force-dynamic";

const PASS_HEADERS = ["payment-required", "payment-response", "content-type"];
const MAX_BODY = 128 * 1024;

function allowed(url: URL): boolean {
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  const list = (process.env.QM_PROXY_ALLOW ?? "")
    .split(",")
    .map((s) => s.trim().replace(/\/+$/, ""))
    .filter(Boolean);
  if (list.includes(url.origin)) return true;
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
  return process.env.NODE_ENV !== "production" && loopback;
}

const fail = (status: number, error: string) => Response.json({ error }, { status });

export async function POST(request: Request): Promise<Response> {
  const text = await request.text();
  if (text.length > MAX_BODY) return fail(413, "That request is too large to relay.");
  let r: ProxyRequest;
  try {
    r = JSON.parse(text) as ProxyRequest;
  } catch {
    return fail(400, "The relay request isn't JSON.");
  }
  let url: URL;
  try {
    url = new URL(r.url);
  } catch {
    return fail(400, "The relay request has no valid url.");
  }
  if (!allowed(url)) return fail(403, `This relay doesn't forward to ${url.origin}. Add it to QM_PROXY_ALLOW.`);
  const method = r.method === "POST" ? "POST" : "GET";
  // A GET may only fetch a resource; a POST may only reach a facilitator's /verify (never /settle).
  if (method === "POST" && !/\/verify$/.test(url.pathname)) return fail(403, "The relay only POSTs to a facilitator's /verify.");
  const headers = new Headers();
  if (r.headers?.["payment-signature"]) headers.set("payment-signature", r.headers["payment-signature"]);
  if (r.headers?.["content-type"]) headers.set("content-type", r.headers["content-type"]);
  let upstream: Response;
  try {
    // redirect: "manual": an allowlisted origin must not be able to bounce the relay to a host outside the allowlist.
    upstream = await fetch(url, { method, headers, body: method === "POST" ? r.body : undefined, cache: "no-store", redirect: "manual", signal: AbortSignal.timeout(60_000) });
  } catch {
    return fail(502, `Couldn't reach ${url.origin}.`);
  }
  const out = new Headers({ "cache-control": "no-store" });
  for (const h of PASS_HEADERS) {
    const v = upstream.headers.get(h);
    if (v) out.set(h, v);
  }
  return new Response(await upstream.arrayBuffer(), { status: upstream.status, headers: out });
}
