import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { keccak256 } from "viem";
import { FaultyRpcProxy } from "../src/rpcProxy";

// A fake node: answers every method with its own name (receipts with {status}), and remembers what it received.
const received: string[] = [];
let upstream: Server;
const UP = 18491;
const PX = 18492;

beforeAll(async () => {
  upstream = createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => {
      const p = JSON.parse(b);
      const one = (r: { id: number; method: string }) => {
        received.push(r.method);
        return { jsonrpc: "2.0", id: r.id, result: r.method === "eth_getTransactionReceipt" ? { status: "0x1" } : r.method };
      };
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(Array.isArray(p) ? p.map(one) : one(p)));
    });
  });
  await new Promise<void>((r) => upstream.listen(UP, "127.0.0.1", () => r()));
});
afterAll(async () => {
  await new Promise<void>((r) => upstream.close(() => r()));
});

const rpc = (body: unknown, port = PX) => fetch(`http://127.0.0.1:${port}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const RAW = "0xf86c0a8502540be400825208940000000000000000000000000000000000000001880de0b6b3a76400008025a0" as const;

describe("FaultyRpcProxy", () => {
  it("passes through when disarmed, drops the first broadcast answer when armed, then hides that receipt", async () => {
    const p = new FaultyRpcProxy(`http://127.0.0.1:${UP}`, PX);
    await p.start();
    try {
      expect(await (await rpc({ jsonrpc: "2.0", id: 1, method: "eth_chainId" })).json()).toMatchObject({ result: "eth_chainId" });

      p.arm({ sendRaw: "drop", hideReceiptMs: 60_000 });
      await expect(rpc({ jsonrpc: "2.0", id: 2, method: "eth_sendRawTransaction", params: [RAW] })).rejects.toThrow();
      expect(received).toContain("eth_sendRawTransaction"); // the node did get it
      expect(p.faulted).toBe(keccak256(RAW));

      // only the first broadcast is faulted
      expect(await (await rpc({ jsonrpc: "2.0", id: 3, method: "eth_sendRawTransaction", params: [RAW] })).json()).toMatchObject({ result: "eth_sendRawTransaction" });

      // its receipt is hidden, alone and inside a batch; other receipts and methods pass
      expect(await (await rpc({ jsonrpc: "2.0", id: 4, method: "eth_getTransactionReceipt", params: [p.faulted] })).json()).toMatchObject({ id: 4, result: null });
      const batch = (await (
        await rpc([
          { jsonrpc: "2.0", id: 5, method: "eth_getTransactionReceipt", params: [p.faulted] },
          { jsonrpc: "2.0", id: 6, method: "eth_getTransactionReceipt", params: ["0x" + "11".repeat(32)] },
          { jsonrpc: "2.0", id: 7, method: "eth_blockNumber" },
        ])
      ).json()) as { id: number; result: unknown }[];
      expect(batch.map((x) => x.id)).toEqual([5, 6, 7]);
      expect(batch[0]!.result).toBeNull();
      expect(batch[1]!.result).toEqual({ status: "0x1" });
      expect(batch[2]!.result).toBe("eth_blockNumber");

      p.disarm();
      expect(await (await rpc({ jsonrpc: "2.0", id: 8, method: "eth_getTransactionReceipt", params: [p.faulted] })).json()).toMatchObject({ result: { status: "0x1" } });
      expect(p.events.some((e) => /dropped/.test(e.what))).toBe(true);
    } finally {
      await p.stop();
    }
  });

  it("delay mode answers late instead of never", async () => {
    // own port: a keep-alive socket from the previous test's (stopped) proxy must not be reused
    const p = new FaultyRpcProxy(`http://127.0.0.1:${UP}`, PX + 1);
    await p.start();
    try {
      p.arm({ sendRaw: "delay", delayMs: 300 });
      const t0 = Date.now();
      const r = await rpc({ jsonrpc: "2.0", id: 1, method: "eth_sendRawTransaction", params: [RAW] }, PX + 1);
      expect(await r.json()).toMatchObject({ result: "eth_sendRawTransaction" });
      expect(Date.now() - t0).toBeGreaterThanOrEqual(280);
    } finally {
      await p.stop();
    }
  });
});
