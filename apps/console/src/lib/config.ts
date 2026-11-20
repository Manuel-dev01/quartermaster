/**
 * Console configuration. NEXT_PUBLIC_* values are inlined into the browser bundle at build time, so each one is
 * written out in full (Next.js can't inline `process.env[name]`).
 */

/** Gateway origin (services/gateway). Its routes live under /api. */
export const GATEWAY_URL = (process.env.NEXT_PUBLIC_GATEWAY_URL?.trim() || "http://127.0.0.1:4500").replace(/\/+$/, "");

/**
 * `1` (or `true`): every gateway call is answered in the browser by src/mocks (schema-valid fixtures, stateful), so
 * designers can run the console with no backend. The sandbox then simulates payments too.
 */
export const MOCK = /^(1|true|yes)$/i.test(process.env.NEXT_PUBLIC_QM_MOCK?.trim() ?? "");

/**
 * How the browser reaches the x402 vendors and the facilitator's /verify in the judge sandbox:
 *  - `direct`: plain cross-origin fetch (needs CORS on the vendors, allowing the PAYMENT-SIGNATURE request header).
 *  - `proxy`: through this app's /api/x402-proxy route (same origin; the payment is still built and signed here).
 *  - `auto` (default): direct, and the proxy for any origin a direct fetch can't reach.
 */
export type VendorTransportMode = "auto" | "direct" | "proxy";
export const VENDOR_TRANSPORT: VendorTransportMode = (() => {
  const v = process.env.NEXT_PUBLIC_VENDOR_TRANSPORT?.trim();
  return v === "direct" || v === "proxy" ? v : "auto";
})();

/** Tree poll interval (ms). */
export const TREE_POLL_MS = 3_000;
/** Approvals and alerts poll interval (ms). */
export const INBOX_POLL_MS = 5_000;

/** sessionStorage keys. The sandbox key never goes to localStorage, so it dies with the tab. */
export const STORAGE = {
  sandbox: "qm:sandbox:v1",
  adminToken: "qm:admin-token",
} as const;
