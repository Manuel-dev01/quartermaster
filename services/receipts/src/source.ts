/**
 * Where payments come from: the indexer's read API (GET /payments?afterId=…), polled over HTTP. Chosen over reading
 * its SQLite file so the two services can run on different hosts and the indexer stays the only writer of its DB.
 * Every response is validated; a malformed item stops ingestion with a plain-language error instead of a bad receipt.
 */
import { z } from "zod";

const hex = (len?: number) => z.string().regex(len ? new RegExp(`^0x[0-9a-fA-F]{${len}}$`) : /^0x[0-9a-fA-F]*$/);
const address = hex(40);
const hash = hex(64);

export const IndexedPayment = z.object({
  id: z.number().int().positive(),
  chainId: z.number().int().positive(),
  kind: z.enum(["erc7710", "eip3009"]),
  txHash: hash,
  logIndex: z.number().int().nonnegative(),
  blockNumber: z.number().int().nonnegative(),
  blockHash: hash,
  blockTimestamp: z.number().int().nonnegative(),
  txFrom: address,
  realm: address,
  agent: address.nullable(),
  leafDelegate: address.nullable(),
  redeemer: address,
  authorityChain: z.array(hash),
  purpose: hash.nullable(),
  asset: address,
  payee: address,
  amount: z.string().regex(/^\d+$/),
  nonce: hash.nullable(),
});
export type IndexedPayment = z.infer<typeof IndexedPayment>;

const PaymentsPage = z.object({ items: z.array(IndexedPayment), nextAfterId: z.number().int().nonnegative() });

export interface PaymentSource {
  fetchAfter(afterId: number, limit: number): Promise<{ items: IndexedPayment[]; nextAfterId: number }>;
}

export class HttpIndexerSource implements PaymentSource {
  readonly baseUrl: string;
  readonly timeoutMs: number;

  constructor(baseUrl: string, timeoutMs = 15_000) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.timeoutMs = timeoutMs;
  }

  async fetchAfter(afterId: number, limit: number) {
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}/payments?afterId=${afterId}&limit=${limit}`, { signal: AbortSignal.timeout(this.timeoutMs) });
    } catch (e) {
      const why = e instanceof Error && e.name === "TimeoutError" ? `no answer within ${this.timeoutMs / 1000} s` : "connection failed";
      throw new Error(`Couldn't reach the indexer at ${this.baseUrl} (${why}).`);
    }
    if (!res.ok) throw new Error(`The indexer at ${this.baseUrl} answered HTTP ${res.status} for /payments.`);
    const parsed = PaymentsPage.safeParse(await res.json());
    if (!parsed.success) throw new Error(`The indexer returned payments in an unexpected shape: ${parsed.error.issues[0]?.path.join(".")} ${parsed.error.issues[0]?.message}`);
    return parsed.data;
  }
}
