/**
 * The vendor catalog: a typed source (zod-validated JSON from the vendors service) of resource URLs an agent may
 * buy. The model may only pick a URL whose origin and path match a catalog entry it's allowed to use; the query
 * string is the model's (it's the request, not a payment parameter). Price, payee and asset still come only from the
 * vendor's PaymentRequired, confirmed against ERC-8004.
 */
import { z } from "zod";

export const CatalogEntry = z.looseObject({
  name: z.string(),
  agentId: z.string(),
  payTo: z.string(),
  resource: z.looseObject({ url: z.string(), method: z.string(), price: z.string(), asset: z.string(), description: z.string() }),
});
export type CatalogEntry = z.infer<typeof CatalogEntry> & { key: string };

const CatalogFile = z.looseObject({ vendors: z.array(CatalogEntry) });

export async function fetchCatalog(vendorsUrl: string, f: typeof fetch = fetch): Promise<CatalogEntry[]> {
  const res = await f(`${vendorsUrl.replace(/\/$/, "")}/`);
  if (!res.ok) throw new Error(`The vendors catalog at ${vendorsUrl} answered HTTP ${res.status}.`);
  const parsed = CatalogFile.parse(await res.json());
  // The vendor's segment is the one just before the resource: `/marketdata/report` locally, `/vendors/marketdata/report`
  // behind the hosted edge proxy (where the first segment is the proxy prefix and would match no vendor).
  return parsed.vendors.map((v) => ({ ...v, key: new URL(v.resource.url).pathname.split("/").filter(Boolean).at(-2) ?? v.name.toLowerCase() }));
}

const norm = (u: URL) => `${u.protocol}//${u.host.toLowerCase()}${u.pathname.replace(/\/+$/, "")}`;

/** The catalog entry `url` points at, if it's one of `allowed` (vendor keys); else undefined. */
export function matchCatalog(catalog: CatalogEntry[], allowed: readonly string[], url: string): CatalogEntry | undefined {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return undefined;
  }
  if (u.username || u.password || url.length > 1_000) return undefined;
  return catalog.find((e) => allowed.includes(e.key) && norm(new URL(e.resource.url)) === norm(u));
}

/** What the model is shown: names, descriptions, list prices (informational) and URLs. */
export function catalogForPrompt(catalog: CatalogEntry[], allowed: readonly string[]): string {
  return catalog
    .filter((e) => allowed.includes(e.key))
    .map((e) => `- ${e.name} (ERC-8004 agent ${e.agentId}): ${e.resource.description} List price ${e.resource.price} tUSD8. URL: ${e.resource.url}`)
    .join("\n");
}
