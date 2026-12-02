import { describe, expect, it } from "vitest";
import { catalogForPrompt, fetchCatalog, matchCatalog } from "../src/runtime/catalog.js";

// The hosted backend serves vendors behind the edge proxy's /vendors prefix; the catalog must still key by vendor.
const card = (k: string, name: string, id: string) => ({ name, agentId: id, payTo: "0x0000000000000000000000000000000000000001", resource: { url: `https://backend.test/vendors/${k}/x`, method: "GET", price: "0.01", asset: "tUSD8", description: `${k} data` } });
const fakeFetch = (async () => Response.json({ vendors: [card("marketdata", "MarketData", "1"), card("webresearch", "WebResearch", "2")] })) as unknown as typeof fetch;

describe("catalog behind a path prefix", () => {
  it("keys entries by the vendor segment, so allowed vendors are shown and matched", async () => {
    const cat = await fetchCatalog("https://backend.test/vendors", fakeFetch);
    expect(cat.map((e) => e.key)).toEqual(["marketdata", "webresearch"]);
    expect(catalogForPrompt(cat, ["marketdata"])).toContain("URL: https://backend.test/vendors/marketdata/x");
    expect(matchCatalog(cat, ["marketdata"], "https://backend.test/vendors/marketdata/x?topic=a")?.key).toBe("marketdata");
    expect(matchCatalog(cat, ["marketdata"], "https://backend.test/vendors/webresearch/x")).toBeUndefined(); // not allowed
  });
});
