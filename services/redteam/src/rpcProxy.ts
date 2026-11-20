/**
 * A fault-injecting JSON-RPC proxy for "RPC timeout mid-settle" (fork only). It sits between a facilitator and
 * anvil and, once armed:
 *   - forwards the first eth_sendRawTransaction to the node (so the tx really lands), then either drops the
 *     connection without answering ("drop") or answers only after `delayMs` ("delay");
 *   - answers `null` to eth_getTransactionReceipt for that tx until `hideReceiptMs` after it was sent, as a lagging
 *     node would.
 * Everything else passes through. JSON-RPC batches are handled element by element.
 */
import { createServer, type IncomingMessage, type Server } from "node:http";
import { keccak256, type Hex } from "viem";

export interface FaultPlan {
  sendRaw: "drop" | "delay" | "pass";
  delayMs?: number;
  hideReceiptMs?: number;
}

export interface ProxyEvent {
  at: string;
  what: string;
  method?: string;
  tx?: Hex;
}

type RpcReq = { jsonrpc: "2.0"; id: number | string | null; method: string; params?: unknown[] };

export class FaultyRpcProxy {
  private server?: Server;
  private plan: FaultPlan = { sendRaw: "pass" };
  private armed = false;
  private faultedTx?: Hex;
  private sentAt = 0;
  readonly events: ProxyEvent[] = [];
  readonly counts: Record<string, number> = {};

  constructor(
    private readonly upstream: string,
    private readonly port: number,
    private readonly host = "127.0.0.1",
  ) {}

  get url() {
    return `http://${this.host}:${this.port}`;
  }

  /** The tx whose broadcast answer was faulted (its hash), once it happened. */
  get faulted(): Hex | undefined {
    return this.faultedTx;
  }

  arm(plan: FaultPlan) {
    this.plan = plan;
    this.armed = true;
    this.faultedTx = undefined;
    this.log("armed", undefined, undefined);
  }

  disarm() {
    this.armed = false;
    this.log("disarmed");
  }

  private log(what: string, method?: string, tx?: Hex) {
    this.events.push({ at: new Date().toISOString(), what, ...(method ? { method } : {}), ...(tx ? { tx } : {}) });
  }

  private async forward(body: string): Promise<string> {
    const r = await fetch(this.upstream, { method: "POST", headers: { "content-type": "application/json" }, body });
    return r.text();
  }

  private hidden(req: RpcReq): boolean {
    if (req.method !== "eth_getTransactionReceipt" || !this.faultedTx) return false;
    const h = String((req.params ?? [])[0] ?? "").toLowerCase();
    return h === this.faultedTx.toLowerCase() && Date.now() - this.sentAt < (this.plan.hideReceiptMs ?? 0);
  }

  async start(): Promise<void> {
    this.server = createServer(async (req, res) => {
      try {
        const body = await readBody(req);
        let parsed: RpcReq | RpcReq[];
        try {
          parsed = JSON.parse(body);
        } catch {
          res.writeHead(400).end();
          return;
        }
        const list = Array.isArray(parsed) ? parsed : [parsed];
        for (const r of list) this.counts[r.method] = (this.counts[r.method] ?? 0) + 1;

        const raw = list.find((r) => r.method === "eth_sendRawTransaction");
        const faultThis = this.armed && raw && !this.faultedTx && this.plan.sendRaw !== "pass";
        if (faultThis) {
          this.faultedTx = keccak256(String(raw!.params?.[0]) as Hex);
          this.sentAt = Date.now();
          const answer = await this.forward(body); // the node gets the tx
          if (this.plan.sendRaw === "drop") {
            this.log("eth_sendRawTransaction forwarded to the node; response dropped (connection reset)", "eth_sendRawTransaction", this.faultedTx);
            req.socket.destroy();
            return;
          }
          this.log(`eth_sendRawTransaction forwarded; response delayed ${this.plan.delayMs ?? 0} ms`, "eth_sendRawTransaction", this.faultedTx);
          await new Promise((r) => setTimeout(r, this.plan.delayMs ?? 0));
          if (!res.writableEnded && !req.socket.destroyed) res.writeHead(200, { "content-type": "application/json" }).end(answer);
          return;
        }

        const hide = list.map((r) => this.armed && this.hidden(r));
        if (!hide.some(Boolean)) {
          const answer = await this.forward(body);
          res.writeHead(200, { "content-type": "application/json" }).end(answer);
          return;
        }
        // Answer hidden receipts with null; forward the rest of the batch.
        const rest = list.filter((_, i) => !hide[i]);
        const forwarded: { id: unknown }[] = rest.length ? [].concat(JSON.parse(await this.forward(JSON.stringify(rest)))) : [];
        const byId = new Map(forwarded.map((x) => [JSON.stringify(x.id), x]));
        const out = list.map((r, i) => {
          if (hide[i]) {
            this.log("eth_getTransactionReceipt answered null (node lagging)", r.method, this.faultedTx);
            return { jsonrpc: "2.0", id: r.id, result: null };
          }
          return byId.get(JSON.stringify(r.id));
        });
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(Array.isArray(parsed) ? out : out[0]));
      } catch (e) {
        if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" }).end(JSON.stringify({ error: String(e) }));
      }
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(this.port, this.host, () => resolve());
    });
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    this.server.closeAllConnections?.();
    await new Promise<void>((r) => this.server!.close(() => r()));
    this.server = undefined;
  }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}
