/**
 * The judge sandbox (`POST /api/sandbox/session`, public; `GET /api/sandbox/session/:address`). A visitor's browser
 * makes an ephemeral key; the gateway hands it a redelegation from the sandbox issuer (cap 0.05 tUSD8, 30-minute
 * expiry, the treasury's breaker), signed by the issuer key inside the signer under its pre-sign policy. The issuer
 * holds one root grant from the treasury (scripts/sandbox-bootstrap.ts: capped, with a daily period limit and the
 * ERC-8004 payee rule), so the chain bounds the worst case whatever happens here.
 *
 * Payments then go browser → vendor → facilitator (gas paid by the facilitator relayer); the gateway only issues the
 * delegation and reports its budget.
 *
 * Abuse controls, in order: optional captcha, one live session per address (asking again returns it), per-IP and
 * global rate limits, a daily off-chain budget across sessions, and the issuer's on-chain budget.
 */
import { existsSync, readFileSync } from "node:fs";
import { getAddress, isAddressEqual, type Address } from "viem";
import { getBudget, linkTerms, redelegate, type QmContext } from "@quartermaster/sdk";
import { delegationHash, type Delegation } from "@quartermaster/x402-aevum";
import type { SandboxSession } from "@quartermaster/api";
import type { SandboxConfig } from "./config";
import { delegationFromJson, delegationToJson, type Registry, type SandboxSessionRow } from "./registry";
import type { SignerHub } from "./signers";
import { sandboxLabel } from "./tree";
import { HttpError, WindowLimiter, tusd } from "./util";

export interface SandboxDeps {
  ctx: QmContext;
  treasury: Address;
  registry: Registry;
  signers: SignerHub;
  cfg: SandboxConfig;
  vendorsUrl: string;
  facilitatorUrl: string;
  /** Addresses a visitor may not use (treasury, our keys, vendors, the relayer). */
  reserved?: () => Address[];
  fetch?: typeof fetch;
  now?: () => number;
  onIssued?: () => void;
}

export interface SandboxRoot {
  delegation: Delegation;
  issuer: Address;
}

export class SandboxService {
  private root?: SandboxRoot;
  private registered = false;
  private readonly perIp: WindowLimiter;
  private readonly global: WindowLimiter;
  private readonly inflight = new Map<string, Promise<SandboxSession>>();

  constructor(private readonly d: SandboxDeps) {
    this.perIp = new WindowLimiter(d.cfg.perIpPerHour, 3_600_000, d.now);
    this.global = new WindowLimiter(d.cfg.globalPerMinute, 60_000, d.now);
  }

  private now() {
    return (this.d.now ?? Date.now)();
  }

  /** The issuer's root grant: the bootstrap file (re-read when it changes on disk). */
  loadRoot(): SandboxRoot {
    if (this.root) return this.root;
    const f = this.d.cfg.rootFile;
    if (!existsSync(f)) throw new HttpError(503, "The sandbox isn't set up yet: its root grant hasn't been bootstrapped (scripts/sandbox-bootstrap.ts).");
    const j = JSON.parse(readFileSync(f, "utf8")) as { delegation: unknown; issuer: string };
    const delegation = delegationFromJson(j.delegation);
    if (!isAddressEqual(delegation.delegator, this.d.treasury)) throw new HttpError(503, `The sandbox root grant is from ${delegation.delegator}, not this treasury.`);
    this.root = { delegation, issuer: getAddress(j.issuer) };
    this.d.registry.put(delegation, { kind: "root", label: "Judge sandbox issuer", source: "bootstrap" });
    return this.root;
  }

  setRoot(r: SandboxRoot) {
    this.root = r;
    this.registered = false;
    this.d.registry.put(r.delegation, { kind: "root", label: "Judge sandbox issuer", source: "bootstrap" });
  }

  private async issuer() {
    const root = this.loadRoot();
    const s = await this.d.signers.get("issuer");
    if (!isAddressEqual(s.address, root.delegation.delegate)) throw new HttpError(503, "The signer's sandbox key isn't the delegate of the sandbox root grant; re-run the bootstrap.");
    if (!this.registered) {
      await s.registerDelegation(root.delegation).catch((e: unknown) => {
        throw new HttpError(503, `The signer wouldn't accept the sandbox root grant: ${e instanceof Error ? e.message : String(e)}`);
      });
      this.registered = true;
    }
    return { s, root };
  }

  private view(row: SandboxSessionRow, remaining: bigint | null): SandboxSession {
    return {
      address: row.address,
      chain: row.chain.map(delegationToJson),
      cap: row.cap.toString(),
      expiresAt: row.expiresAt,
      vendorsUrl: this.d.vendorsUrl,
      facilitatorUrl: this.d.facilitatorUrl,
      remaining: remaining === null ? null : remaining.toString(),
    };
  }

  private async remaining(row: SandboxSessionRow): Promise<bigint | null> {
    try {
      const b = await getBudget(this.d.ctx, row.chain);
      return b.spendable ? (b.remaining ?? null) : 0n;
    } catch {
      return null;
    }
  }

  async status(address: string): Promise<SandboxSession> {
    const a = this.addressOf(address);
    const row = this.d.registry.latestSession(a);
    if (!row) throw new HttpError(404, "There's no sandbox session for that address.");
    return this.view(row, await this.remaining(row));
  }

  private addressOf(s: string): Address {
    if (!/^0x[0-9a-fA-F]{40}$/.test(s)) throw new HttpError(400, "That isn't an address.");
    return getAddress(s);
  }

  async verifyCaptcha(token: string | undefined, ip: string): Promise<void> {
    const { captchaVerifyUrl: url, captchaSecret: secret } = this.d.cfg;
    if (!url || !secret) return;
    if (!token) throw new HttpError(400, "Please complete the captcha first.");
    let ok = false;
    try {
      const r = await (this.d.fetch ?? fetch)(url, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ secret, response: token, remoteip: ip }).toString(),
        signal: AbortSignal.timeout(8_000),
      });
      ok = r.ok && Boolean(((await r.json()) as { success?: boolean }).success);
    } catch {
      throw new HttpError(503, "The captcha check isn't reachable right now; try again in a moment.");
    }
    if (!ok) throw new HttpError(403, "The captcha check didn't pass; please try again.");
  }

  async create(address: string, ip: string, captcha?: string): Promise<SandboxSession> {
    const a = this.addressOf(address);
    const key = a.toLowerCase();
    const running = this.inflight.get(key);
    if (running) return running;
    const job = this.createOnce(a, ip, captcha).finally(() => this.inflight.delete(key));
    this.inflight.set(key, job);
    return job;
  }

  private async createOnce(a: Address, ip: string, captcha?: string): Promise<SandboxSession> {
    const nowS = Math.floor(this.now() / 1000);
    // one live session per address: asking again returns it (costs nothing, counts nothing)
    const live = this.d.registry.latestSession(a);
    if (live && live.expiresAt > nowS + 30) return this.view(live, await this.remaining(live));
    const reserved = [this.d.treasury, ...(this.d.reserved?.() ?? [])];
    if (reserved.some((r) => isAddressEqual(r, a))) throw new HttpError(400, "That address belongs to the org itself; use a fresh browser key.");
    const code = await this.d.ctx.client.getCode({ address: a }).catch(() => undefined);
    if (code && code !== "0x") throw new HttpError(400, "That address is a contract; the sandbox needs a fresh key made in your browser.");
    await this.verifyCaptcha(captcha, ip);
    if (!this.perIp.take(ip)) throw new HttpError(429, `Too many sandbox sessions from your network; try again in ${Math.ceil(this.perIp.retryAfter(ip) / 60)} min.`, { retryAfter: this.perIp.retryAfter(ip) });
    if (!this.global.take("*")) throw new HttpError(429, "The sandbox is busy right now; try again in a minute.", { retryAfter: this.global.retryAfter("*") });
    const day = new Date(this.now());
    day.setUTCHours(0, 0, 0, 0);
    const cap = this.d.cfg.cap;
    const issued = this.d.registry.issuedSince(day.getTime());
    if (issued + cap > this.d.cfg.dailyBudget) throw new HttpError(429, `Today's sandbox budget (${tusd(this.d.cfg.dailyBudget)}) is used up; it resets at 00:00 UTC.`);

    const { s, root } = await this.issuer();
    const rb = await getBudget(this.d.ctx, [root.delegation]);
    if (!rb.spendable) throw new HttpError(503, `The sandbox can't hand out budget right now: ${rb.blockedBy}.`);
    if (rb.remaining !== undefined && rb.remaining < cap) throw new HttpError(503, `The sandbox has only ${tusd(rb.remaining)} left in total; it's used up for now.`);
    const rootExpiry = linkTerms(this.d.ctx, root.delegation).expiresAt;
    let expiresAt = BigInt(nowS + this.d.cfg.ttlSeconds);
    if (rootExpiry !== undefined && rootExpiry < expiresAt) expiresAt = rootExpiry;
    let session: Delegation;
    try {
      session = await redelegate(this.d.ctx, { parent: root.delegation, signer: s, delegate: a, cap, expiresAt, realm: this.d.treasury });
    } catch (e) {
      throw new HttpError(503, `The sandbox issuer couldn't sign your session: ${e instanceof Error ? e.message : String(e)}`);
    }
    const row: SandboxSessionRow = { address: a, hash: delegationHash(session), ip, cap, expiresAt: Number(expiresAt), createdAt: this.now(), chain: [session, root.delegation] };
    this.d.registry.putSession(row);
    this.d.registry.put(session, { kind: "leaf", label: sandboxLabel(a), source: "sandbox" });
    this.d.onIssued?.();
    return this.view(row, cap);
  }
}
