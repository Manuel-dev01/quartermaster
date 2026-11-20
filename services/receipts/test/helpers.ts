import { type Hex, getAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { ZkevmClient, ZkevmSnapshot } from "../src/finality.ts";
import { ReceiptService, silentLogger } from "../src/service.ts";
import { devReceiptsKey } from "../src/signer.ts";
import type { IndexedPayment, PaymentSource } from "../src/source.ts";
import { ReceiptsStore } from "../src/store.ts";

export const TREASURY = "0xC19314F353a846E5E3332c69B596CC7731295A68";
export const MARKETDATA = getAddress("0xfd0f2b2d6f0396ac8d2551bca376c211f19d4c29");
const RELAYER = getAddress("0x1dd58fb4531b58dc4c84b7beb2f4f693eebf5acd");
export const TUSD8 = "0x456569838f1d43009A91ebA4263147Afd7233483";
export const H = (c: string) => `0x${c.repeat(64 / c.length)}` as Hex;

/** Shaped like the indexer's /payments items for G1 PAY1 / PAY2. */
export function payment(over: Partial<IndexedPayment> = {}): IndexedPayment {
  return {
    id: 1, chainId: 44005, kind: "erc7710", txHash: "0x369230af27553ece1a138e8f0945fd2ef2701a0d3e83d317736296508b9edf7f", logIndex: 4,
    blockNumber: 3606416, blockHash: "0x82ea62faa08f84756705125cb9f5636f0870213eca4cf94429b9d808f545309e", blockTimestamp: 1795121495,
    txFrom: RELAYER, realm: TREASURY, agent: getAddress("0x3ab772fb4c81a80db24631155d06372b6e5facaf"),
    leafDelegate: RELAYER, redeemer: RELAYER,
    authorityChain: [H("b0"), "0xc87e1df416012f5ed8db12b25457769dfc32d29602e9cb2b7b46d928fd9ef162", "0xcbc0c6150b453944bd3fb735b64fd2ee74336878eaf12a477d9aab9f6d3a3b27"],
    purpose: H("04"), asset: TUSD8, payee: MARKETDATA, amount: "10000", nonce: null, ...over,
  };
}

export class FakeSource implements PaymentSource {
  items: IndexedPayment[] = [];
  async fetchAfter(afterId: number, limit: number) {
    const items = this.items.filter((p) => p.id > afterId).slice(0, limit);
    return { items, nextAfterId: items.at(-1)?.id ?? afterId };
  }
}

export class FakeZkevm implements ZkevmClient {
  virtualBatch = 0n;
  verifiedBatch = 0n;
  batchOf = new Map<bigint, bigint>();
  hashOf = new Map<bigint, Hex>();
  calls = 0;
  async snapshot(blocks: bigint[]): Promise<ZkevmSnapshot> {
    this.calls++;
    return {
      trustedBatch: 999_999n, virtualBatch: this.virtualBatch, verifiedBatch: this.verifiedBatch,
      blocks: new Map(blocks.map((b) => [b, { batch: this.batchOf.get(b) ?? null, hash: this.hashOf.get(b) ?? null }])),
    };
  }
  async batchTimestamp(): Promise<number | null> {
    return null;
  }
}

export function setup(now = () => Date.now()) {
  const store = new ReceiptsStore(":memory:");
  const source = new FakeSource();
  const zk = new FakeZkevm();
  const svc = new ReceiptService(store, source, zk, { chainId: 44005, account: privateKeyToAccount(devReceiptsKey()), now }, silentLogger);
  return { store, source, zk, svc };
}
