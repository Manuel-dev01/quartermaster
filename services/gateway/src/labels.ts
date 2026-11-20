/**
 * Human labels for addresses: the treasury, the gateway's own keys, the facilitator relayer, ERC-8004 vendors
 * (deployments/<chain>.agents.json), the qm-* testnet keys (`.secrets/addresses.txt`, addresses only) and
 * QM_GATEWAY_LABELS. Anything unknown is shown shortened.
 */
import { existsSync, readFileSync } from "node:fs";
import { getAddress, isAddress, type Address } from "viem";
import { short } from "./util";

const PRETTY: Record<string, string> = {
  "qm-cfo": "CFO",
  "qm-guardian": "Guardian",
  "qm-ops": "Ops",
  "qm-relayer": "Facilitator relayer",
  "qm-receipts": "Receipts signer",
  "qm-agent-growth": "Growth agent",
  "qm-agent-research": "Research agent",
  "qm-agent-translator": "Translator agent",
};

export class Labels {
  private readonly map = new Map<string, string>();

  set(address: string, label: string, override = false) {
    if (!isAddress(address, { strict: false })) return;
    const k = address.toLowerCase();
    if (override || !this.map.has(k)) this.map.set(k, label);
  }

  get(address: string): string | undefined {
    return this.map.get(address.toLowerCase());
  }

  /** The label, or the shortened address. */
  of(address: string): string {
    return this.get(address) ?? short(getAddress(address));
  }

  /** Replace every known 0x-address in a sentence with "Label (0x12…cdef)". */
  annotate(text: string): string {
    return text.replace(/0x[0-9a-fA-F]{40}/g, (a) => {
      const l = this.get(a);
      return l ? `${l} (${short(a)})` : short(a);
    });
  }

  loadAgentsFile(path: string) {
    if (!existsSync(path)) return;
    const f = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    for (const v of Object.values(f)) {
      if (v && typeof v === "object" && "wallet" in v && "name" in v) {
        const a = v as { wallet: string; name: string; agentId: number };
        this.set(a.wallet, `${a.name} (ERC-8004 #${a.agentId})`);
      }
    }
  }

  /** `name   0xaddress` lines (scripts/qm-keys.sh writes them; addresses only, never keys). */
  loadAddressesFile(path: string) {
    if (!existsSync(path)) return;
    for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
      const m = /^\s*([a-z0-9-]+)\s+(0x[0-9a-fA-F]{40})\s*$/.exec(line);
      if (m) this.set(m[2]!, PRETTY[m[1]!] ?? m[1]!);
    }
  }

  entries(): [Address, string][] {
    return [...this.map.entries()].map(([k, v]) => [getAddress(k), v]);
  }
}
