import { afterEach, describe, expect, it, vi } from "vitest";
import { HttpZkevmClient } from "../src/finality";

afterEach(() => vi.unstubAllGlobals());

describe("RPC batch limit (Aevum refuses batches over 100 calls)", () => {
  it("splits large batches into chunks of at most 100 and keeps the order", async () => {
    const sizes: number[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => {
      const reqs = JSON.parse(init.body) as { id: number; params: [number] }[];
      sizes.push(reqs.length);
      if (reqs.length > 100) return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "batch limit 100 exceeded" } });
      return Response.json(reqs.map((r) => ({ jsonrpc: "2.0", id: r.id, result: r.params[0] })).reverse());
    });
    const client = new HttpZkevmClient("http://rpc.test", { attempts: 1 });
    const calls = Array.from({ length: 253 }, (_, i) => ["echo", [i]] as [string, unknown[]]);
    const out = await client.batch(calls);
    expect(sizes).toEqual([100, 100, 53]);
    expect(out).toEqual(calls.map((_, i) => i));
  });
  it("reports the node's refusal in plain language", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "batch limit 100 exceeded" } }));
    const client = new HttpZkevmClient("http://rpc.test", { attempts: 1 });
    await expect(client.batch([["echo", [1]]])).rejects.toThrow(/refused the batch: batch limit 100 exceeded/);
  });
});
