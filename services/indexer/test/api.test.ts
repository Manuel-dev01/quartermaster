import { beforeAll, describe, expect, it } from "vitest";
import { createApi } from "../src/api.ts";
import { IndexerStore } from "../src/db.ts";
import { decodeReceipts } from "../src/decode.ts";
import type { IndexerStatus } from "../src/indexer.ts";
import { FUND, G1, PAY1, PAY2, RESEARCH_LINK, ROOT_HASH, TREASURY, TRANSLATOR_LINK, ctx } from "./fixtures.ts";

const store = new IndexerStore(":memory:");
let status: IndexerStatus;
const api = createApi({ store, status: () => status, staleAfterMs: 30_000 });
const get = async (path: string) => {
  const r = await api(new Request(`http://x${path}`));
  return { status: r.status, body: (await r.json()) as any };
};

beforeAll(() => {
  const c = ctx();
  const decoded = decodeReceipts(G1, c);
  store.writeChunk(decoded, [], { block: 3606600n, hash: null });
  status = {
    chainId: 44005, head: "3606601", target: "3606600", cursor: "3606600", lagBlocks: 1, lagSeconds: 2.1,
    lag: { n: 1, p50: 2.1, p95: 2.1, max: 2.1 }, lastTickAt: new Date().toISOString(), lastSuccessAt: new Date().toISOString(),
    consecutiveFailures: 0, lastError: null, reorgs: 0, backfilling: false,
  };
});

describe("indexer API", () => {
  it("/payments lists both G1 payments with lineage, paginated by id", async () => {
    const { status: s, body } = await get("/payments");
    expect(s).toBe(200);
    expect(body.items).toHaveLength(2);
    const [p1, p2] = body.items;
    expect(p1).toMatchObject({ txHash: PAY1.transactionHash, realm: TREASURY, amount: "10000", amountFormatted: "0.01", depth: 3, kind: "erc7710" });
    expect(p1.authorityChain).toEqual([expect.any(String), RESEARCH_LINK, ROOT_HASH]);
    expect(p1.explorerUrl).toBe(`https://explorer-test.qday.info/tx/${PAY1.transactionHash}`);
    expect(p2.txHash).toBe(PAY2.transactionHash);
    const page = await get(`/payments?afterId=${p1.id}&limit=1`);
    expect(page.body.items.map((x: any) => x.id)).toEqual([p2.id]);
    expect(page.body.nextAfterId).toBe(p2.id);
  });

  it("/payments filters by delegation, payee and block", async () => {
    expect((await get(`/payments?delegation=${TRANSLATOR_LINK}`)).body.items.map((x: any) => x.amount)).toEqual(["5000"]);
    expect((await get(`/payments?delegation=${ROOT_HASH}`)).body.items).toHaveLength(2);
    expect((await get(`/payments?payee=0xfd0f2b2d6f0396ac8d2551bca376c211f19d4c29`)).body.items).toHaveLength(1);
    expect((await get(`/payments?toBlock=3606500`)).body.items).toHaveLength(1);
  });

  it("/budget/:hash shows the on-chain spent counter against the cap", async () => {
    const { status: s, body } = await get(`/budget/${ROOT_HASH}`);
    expect(s).toBe(200);
    expect(body).toMatchObject({ isRoot: true, delegator: TREASURY, spent: "15000", spentSource: "ERC20TransferAmountEnforcer.IncreasedSpentMap", revoked: true });
    expect(BigInt(body.cap)).toBeGreaterThanOrEqual(15000n);
    expect(BigInt(body.remaining)).toBe(BigInt(body.cap) - 15000n);
    expect(body.payments).toMatchObject({ count: 2, total: "15000", totalFormatted: "0.015" });
    expect(body.children.map((c: any) => c.hash).sort()).toEqual([RESEARCH_LINK, TRANSLATOR_LINK].sort());

    const research = (await get(`/budget/${RESEARCH_LINK}`)).body;
    expect(research).toMatchObject({ parent: ROOT_HASH, tripped: true, spent: "10000" });
    expect(research.breaker.reason).toMatch(/unverified payee/);
  });

  it("/budget rejects bad input in plain language", async () => {
    expect((await get(`/budget/0x${"11".repeat(32)}`)).status).toBe(404);
    const bad = await get("/budget/0x1234");
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatch(/32-byte hex/);
    expect((await get("/payments?limit=-1")).status).toBe(400);
    expect((await get("/payments?realm=nope")).status).toBe(400);
  });

  it("/events, /revocations, /breaker, /userops, /transfers", async () => {
    const reds = (await get("/events?name=RedeemedDelegation")).body.items;
    expect(reds).toHaveLength(6);
    expect(reds[0].args.delegationHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect((await get("/revocations")).body.items).toEqual([expect.objectContaining({ kind: "disabled", delegationHash: ROOT_HASH })]);
    const breaker = (await get("/breaker")).body.items;
    expect(breaker.map((b: any) => b.kind)).toEqual(["GuardianSet", "DelegationTripped"]); // CFO appoints the guardian, guardian trips
    expect(breaker[1]).toMatchObject({ delegationHash: RESEARCH_LINK, enabled: null });
    expect(breaker[0]).toMatchObject({ realm: TREASURY, enabled: true });
    expect((await get("/userops")).body.items.length).toBeGreaterThanOrEqual(3);
    expect((await get("/transfers")).body.items.map((t: any) => t.txHash)).toContain(FUND.transactionHash);
  });

  it("/health is 200 when fresh, 503 with a plain reason when stale; writes are refused", async () => {
    expect((await get("/health")).status).toBe(200);
    status = { ...status, lastSuccessAt: new Date(Date.now() - 120_000).toISOString(), lastError: "eth_blockNumber failed after 4 attempts: fetch failed" };
    const h = await get("/health");
    expect(h.status).toBe(503);
    expect(h.body.problem).toMatch(/No successful poll for 120 s: eth_blockNumber failed/);
    expect((await api(new Request("http://x/payments", { method: "POST" }))).status).toBe(405);
  });
});
