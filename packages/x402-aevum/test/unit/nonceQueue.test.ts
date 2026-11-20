import { describe, expect, it } from "vitest";
import { HttpRequestError, keccak256, parseTransaction, type Hex, type PublicClient, toHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { BroadcastUncertainError, NonceQueue, X402Error } from "../../src";

const relayer = privateKeyToAccount(keccak256(toHex("quartermaster-test:relayer")));
const TO = "0x456569838f1d43009A91ebA4263147Afd7233483" as const;
const noSleep = { sleep: async () => {}, baseMs: 1 };

type Script = (raw: Hex, call: number) => void | Promise<void>;

/** A fake node: tracks the pending nonce, records broadcasts, and runs `script` on each send. */
function fakeNode(opts: { startNonce?: number; script?: Script; knownAfterError?: boolean } = {}) {
  let pendingNonce = opts.startNonce ?? 5;
  const pool = new Map<Hex, Hex>();
  const sent: Hex[] = [];
  let calls = 0;
  let active = 0;
  let maxActive = 0;
  const client = {
    getTransactionCount: async () => pendingNonce,
    getGasPrice: async () => 1_000_000_000n,
    sendRawTransaction: async ({ serializedTransaction: raw }: { serializedTransaction: Hex }) => {
      active++;
      maxActive = Math.max(maxActive, active);
      try {
        await new Promise((r) => setTimeout(r, 2));
        calls++;
        sent.push(raw);
        await opts.script?.(raw, calls);
        const tx = parseTransaction(raw);
        if (tx.nonce! < pendingNonce) throw new Error("nonce too low");
        pool.set(keccak256(raw), raw);
        pendingNonce = tx.nonce! + 1;
        return keccak256(raw);
      } finally {
        active--;
      }
    },
    getTransaction: async ({ hash }: { hash: Hex }) => {
      if (pool.has(hash)) return { hash };
      throw new Error("not found");
    },
    getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
      if (pool.has(hash)) return { transactionHash: hash, status: "success", blockNumber: 1n, logs: [] };
      const e = new Error("receipt not found");
      e.name = "TransactionReceiptNotFoundError";
      throw e;
    },
  };
  return {
    client: client as unknown as PublicClient,
    sent,
    pool,
    bump: (n: number) => (pendingNonce += n),
    get maxActive() {
      return maxActive;
    },
    setPending: (n: number) => (pendingNonce = n),
  };
}

const queue = (node: ReturnType<typeof fakeNode>) =>
  new NonceQueue({ client: node.client, account: relayer, chainId: 440050, backoff: { ...noSleep, retries: 2 }, receiptTimeoutMs: 50, pollingIntervalMs: 5 });

describe("NonceQueue", () => {
  it("signs legacy txs with consecutive local nonces and persists before broadcast", async () => {
    const node = fakeNode();
    const q = queue(node);
    const order: string[] = [];
    const a = await q.send({ to: TO, data: "0x01", gas: 100_000n }, { onSigned: () => void order.push("signed"), onBroadcast: () => void order.push("broadcast") });
    const b = await q.send({ to: TO, data: "0x02", gas: 100_000n });
    expect([a.nonce, b.nonce]).toEqual([5, 6]);
    expect(order).toEqual(["signed", "broadcast"]);
    const tx = parseTransaction(a.raw);
    expect(tx.type).toBe("legacy");
    expect(tx.chainId).toBe(440050);
    expect(tx.gasPrice).toBe(1_000_000_000n);
    expect(a.hash).toBe(keccak256(a.raw));
  });

  it("is single-flight: concurrent sends never overlap and never share a nonce", async () => {
    const node = fakeNode();
    const q = queue(node);
    const res = await Promise.all(Array.from({ length: 8 }, (_, i) => q.send({ to: TO, data: `0x0${i}` as Hex, gas: 50_000n })));
    expect(new Set(res.map((r) => r.nonce)).size).toBe(8);
    expect(res.map((r) => r.nonce).sort((x, y) => x - y)).toEqual([5, 6, 7, 8, 9, 10, 11, 12]);
    expect(node.maxActive).toBe(1);
  });

  it("re-syncs and re-signs when another sender took the nonce", async () => {
    const node = fakeNode();
    const q = queue(node);
    await q.send({ to: TO, data: "0x01", gas: 50_000n }); // local nonce now 6
    node.bump(3); // someone else used 6, 7, 8
    const seen: number[] = [];
    const r = await q.send({ to: TO, data: "0x02", gas: 50_000n }, { onSigned: (s) => void seen.push(s.nonce) });
    expect(seen).toEqual([6, 9]); // first signature persisted, found stale, re-signed after re-sync
    expect(r.nonce).toBe(9);
  });

  it("re-broadcasts the identical raw tx on transport errors (same hash, can't execute twice)", async () => {
    let fails = 2;
    const node = fakeNode({
      script: () => {
        if (fails-- > 0) throw new HttpRequestError({ url: "http://rpc", status: 503, body: {} });
      },
    });
    const q = queue(node);
    const r = await q.send({ to: TO, data: "0x01", gas: 50_000n });
    expect(node.sent.length).toBe(3);
    expect(new Set(node.sent).size).toBe(1); // all three attempts are byte-identical
    expect(r.nonce).toBe(5);
  });

  it("reports an uncertain broadcast (never re-signs) when the node stays unreachable", async () => {
    const node = fakeNode({
      script: () => {
        throw new HttpRequestError({ url: "http://rpc", status: 502, body: {} });
      },
    });
    const q = queue(node);
    const err = await q.send({ to: TO, data: "0x01", gas: 50_000n }).catch((e) => e);
    expect(err).toBeInstanceOf(BroadcastUncertainError);
    expect((err as BroadcastUncertainError).tx.nonce).toBe(5);
    expect(new Set(node.sent).size).toBe(1);
  });

  it("turns 'insufficient funds' into a plain-language relayer error", async () => {
    const node = fakeNode({
      script: () => {
        throw new Error("insufficient funds for gas * price + value");
      },
    });
    const err = await queue(node).send({ to: TO, data: "0x01", gas: 50_000n }).catch((e) => e);
    expect(err).toBeInstanceOf(X402Error);
    expect((err as X402Error).reason).toBe("relayer_unavailable");
    expect((err as X402Error).message).toMatch(/no tQDAY left for gas/);
  });

  it("sendAndWait holds the queue until the receipt, and times out to null", async () => {
    const node = fakeNode();
    const q = queue(node);
    const r = await q.sendAndWait({ to: TO, data: "0x01", gas: 50_000n });
    expect(r.receipt?.status).toBe("success");
    expect(await q.waitForReceipt(`0x${"00".repeat(32)}`, 20)).toBeNull();
  });

  it("rebroadcast classifies the node's answer", async () => {
    const node = fakeNode();
    const q = queue(node);
    const a = await q.send({ to: TO, data: "0x01", gas: 50_000n });
    expect(await q.rebroadcast(a.raw)).toBe("nonce-used");
  });
});
