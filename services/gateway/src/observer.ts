/**
 * Facilitator failures → watchtower, without changing the facilitator: when the gateway runs next to the facilitator
 * (QM_FACILITATOR_DB), it reads the facilitator's idempotency ledger read-only and forwards every settlement that
 * reached `failed` to the watchtower's `POST /events` as a facilitator report (the watchtower decodes the agent, leaf
 * and realm from the payment payload, and counts only real denials, not transient errors).
 *
 * Limits: only settle attempts reach the ledger; a payment refused at /verify never gets a row. Reporting /verify refusals
 * from the facilitator itself would close that gap.
 */
import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import type { Registry } from "./registry";
import { fetchJson } from "./util";

export interface ObserverDeps {
  facilitatorDb: string;
  watchtowerUrl: string;
  watchtowerToken: string;
  registry: Registry;
  fetch?: typeof fetch;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

interface FailedRow {
  id: string;
  error_reason: string | null;
  error_message: string | null;
  payload: string;
  updated_at: number;
}

export class FacilitatorObserver {
  private db?: DatabaseSync;
  constructor(private readonly d: ObserverDeps) {}

  private open(): DatabaseSync | undefined {
    if (this.db) return this.db;
    if (!existsSync(this.d.facilitatorDb)) return undefined;
    this.db = new DatabaseSync(this.d.facilitatorDb, { readOnly: true });
    return this.db;
  }

  /** Forward failures newer than the cursor; returns how many were forwarded. */
  async tick(): Promise<number> {
    const db = this.open();
    if (!db) return 0;
    const key = "observer:facilitator:cursor";
    if (this.d.registry.getKv(key) === undefined) {
      // first run: start from now, so old failures don't count against agents again
      const last = db.prepare("SELECT MAX(updated_at) AS t FROM settlements").get() as { t: number | null };
      this.d.registry.setKv(key, `${last.t ?? 0}|~`);
      return 0;
    }
    const [atS, idS] = (this.d.registry.getKv(key) ?? "0|").split("|");
    const at = Number(atS);
    const rows = db
      .prepare("SELECT id, error_reason, error_message, payload, updated_at FROM settlements WHERE state = 'failed' AND (updated_at > ? OR (updated_at = ? AND id > ?)) ORDER BY updated_at, id LIMIT 100")
      .all(at, at, idS ?? "") as unknown as FailedRow[];
    let n = 0;
    for (const r of rows) {
      let paymentPayload: unknown;
      try {
        paymentPayload = JSON.parse(r.payload);
      } catch {
        paymentPayload = undefined;
      }
      try {
        await fetchJson("watchtower", `${this.d.watchtowerUrl}/events`, {
          headers: { authorization: `Bearer ${this.d.watchtowerToken}` },
          body: { source: "facilitator", errorReason: r.error_reason ?? "settle_failed", errorMessage: (r.error_message ?? "The settlement failed.").slice(0, 500), paymentPayload },
          fetch: this.d.fetch,
          timeoutMs: 5_000,
        });
      } catch (e) {
        // a malformed payload is the watchtower's 400: skip it; anything else: retry next tick
        if (!(e instanceof Error && /answered/.test(e.message))) break;
        this.d.log?.("observer: watchtower refused a facilitator event", { id: r.id, err: e.message });
      }
      this.d.registry.setKv(key, `${r.updated_at}|${r.id}`);
      n++;
    }
    return n;
  }

  close() {
    this.db?.close();
  }
}
