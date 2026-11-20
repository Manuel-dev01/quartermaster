import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Hex } from "viem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { csvCell, toCsv } from "../src/csv.ts";
import { HttpZkevmClient, type Tracked, type ZkevmSnapshot, applySnapshot } from "../src/finality.ts";
import { isForward, stageFor } from "../src/stages.ts";

const H = (c: string) => `0x${c.repeat(64)}` as Hex;

describe("finality state machine", () => {
  it("maps batch numbers to stages", () => {
    expect(stageFor(10n, 9n, 5n)).toBe("sequenced");
    expect(stageFor(9n, 9n, 5n)).toBe("virtual");
    expect(stageFor(5n, 9n, 5n)).toBe("verified");
    expect(isForward("virtual", "sequenced")).toBe(false);
    expect(isForward(null, "sequenced")).toBe(true);
  });

  const snap = (virtualBatch: bigint, verifiedBatch: bigint, blocks: [bigint, bigint | null, Hex | null][]): ZkevmSnapshot => ({
    trustedBatch: 100n, virtualBatch, verifiedBatch, blocks: new Map(blocks.map(([b, batch, hash]) => [b, { batch, hash }])),
  });
  const item = (id: string, block: bigint, stage: Tracked["stage"], batch: bigint | null = null, hash = H("a")): Tracked => ({ id, blockNumber: block, blockHash: hash, stage, batch });

  it("learns the batch, then advances only forward", () => {
    expect(applySnapshot([item("r", 1n, "sequenced")], snap(5n, 1n, [[1n, 8n, H("a")]]))).toEqual([{ id: "r", stage: "sequenced", previous: "sequenced", batch: 8n, orphaned: false, stageChanged: false }]);
    expect(applySnapshot([item("r", 1n, "sequenced", 8n)], snap(5n, 1n, [[1n, 8n, H("a")]]))).toEqual([]);
    expect(applySnapshot([item("r", 1n, "sequenced", 8n)], snap(8n, 1n, [[1n, 8n, H("a")]]))[0]).toMatchObject({ stage: "virtual", stageChanged: true });
    // verified number jumps past the batch in one poll: sequenced → verified directly
    expect(applySnapshot([item("r", 1n, "sequenced", 8n)], snap(9n, 9n, [[1n, 8n, H("a")]]))[0]).toMatchObject({ stage: "verified", previous: "sequenced" });
    // a node that lags behind (lower numbers) never moves a receipt backwards
    expect(applySnapshot([item("r", 1n, "verified", 8n)], snap(2n, 1n, [[1n, 8n, H("a")]]))).toEqual([]);
  });

  it("flags a receipt whose block hash changed as orphaned", () => {
    expect(applySnapshot([item("r", 1n, "sequenced", 8n)], snap(1n, 1n, [[1n, 8n, H("b")]]))[0]).toMatchObject({ orphaned: true });
  });
});

describe("HttpZkevmClient (one JSON-RPC batch per poll)", () => {
  let server: Server;
  let url = "";
  let bodies: { method: string; params: unknown[] }[][] = [];
  let mode: "ok" | "error" = "ok";
  beforeAll(async () => {
    server = createServer((req, res) => {
      let s = "";
      req.on("data", (d) => (s += d)).on("end", () => {
        const calls = JSON.parse(s) as { id: number; method: string; params: unknown[] }[];
        bodies.push(calls);
        const result = (m: string) =>
          ({ zkevm_batchNumber: "0x64", zkevm_virtualBatchNumber: "0x50", zkevm_verifiedBatchNumber: "0x40", zkevm_batchNumberByBlockNumber: "0x45", eth_getBlockByNumber: { hash: H("a") } })[m];
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(calls.map((c) => (mode === "error" ? { jsonrpc: "2.0", id: c.id, error: { code: -32601, message: "method not found" } } : { jsonrpc: "2.0", id: c.id, result: result(c.method) })).reverse()));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => server.close());

  it("batches the batch numbers and per-block lookups into one request", async () => {
    bodies = [];
    const s = await new HttpZkevmClient(url).snapshot([7n, 7n, 9n]);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]!.map((c) => c.method)).toEqual([
      "zkevm_batchNumber", "zkevm_virtualBatchNumber", "zkevm_verifiedBatchNumber",
      "zkevm_batchNumberByBlockNumber", "eth_getBlockByNumber", "zkevm_batchNumberByBlockNumber", "eth_getBlockByNumber",
    ]);
    expect(s).toMatchObject({ trustedBatch: 100n, virtualBatch: 80n, verifiedBatch: 64n });
    expect(s.blocks.get(9n)).toEqual({ batch: 0x45n, hash: H("a") });
  });

  it("explains failures in plain language", async () => {
    mode = "error";
    await expect(new HttpZkevmClient(url, { attempts: 1 }).snapshot([1n])).rejects.toThrow(`Couldn't read finality from ${url} (the RPC rejected a call: method not found).`);
    mode = "ok";
    await expect(new HttpZkevmClient("http://127.0.0.1:1", { attempts: 1, timeoutMs: 2000 }).snapshot([1n])).rejects.toThrow(/Couldn't read finality/);
  });
});

describe("CSV", () => {
  it("escapes per RFC 4180", () => {
    expect(csvCell("plain")).toBe("plain");
    expect(csvCell("a,b")).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell("line1\nline2")).toBe('"line1\nline2"');
    expect(csvCell(null)).toBe("");
    expect(csvCell(42)).toBe("42");
  });

  it("neutralises spreadsheet formulas in text cells", () => {
    expect(csvCell("=HYPERLINK(\"x\")")).toBe("\"'=HYPERLINK(\"\"x\"\")\"");
    expect(csvCell("+1")).toBe("'+1");
    expect(csvCell("@SUM(A1)")).toBe("'@SUM(A1)");
    expect(csvCell(-5)).toBe("-5"); // real numbers are untouched
  });

  it("joins rows with CRLF and ends with one", () => {
    expect(toCsv(["a", "b"], [[1, "x,y"]])).toBe('a,b\r\n1,"x,y"\r\n');
  });
});
