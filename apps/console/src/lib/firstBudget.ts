/**
 * The setup wizard's first budget, framework-free (the React hook wraps it; the gateway's fork test drives it from Node):
 *
 *   1. agent key   the browser makes the visitor's agent key (sessionStorage only, like the judge sandbox; the gateway
 *                  and the wallet only ever see its address)
 *   2. draft       POST /api/setup/grant/draft: the gateway builds the unsigned root grant treasury → agent key with the
 *                  policy's caveats (cap, period, expiry, the treasury's breaker, ERC-8004-verified payees)
 *   3. sign        the owner's wallet signs Kernel v3.1's EIP-712 wrapper (eth_signTypedData_v4: domain Kernel / 0.3.1 /
 *                  chainId / the treasury, Kernel(bytes32 hash) = the delegation digest); ERC-1271 sig = 0x00 ‖ it
 *   4. register    POST /api/setup/grant: the gateway checks isValidSignature on the treasury and puts it in the tree
 *   5. fund        the owner sends tUSD8 to the treasury (GET /api/setup/treasury/:kernel shows the balance)
 *   6. pay         the agent key pays a verified vendor from the treasury: same x402 erc7710 rail as /try, with the
 *                  facilitator's relayer paying the gas
 *
 * Payment parameters (payee, amount, asset) come only from the vendor's typed PaymentRequired (see rails.ts).
 */
import type { Org, PolicyPreview, SandboxSession, SetupGrantDraft, Vendor } from "@quartermaster/api";
import { getAddress, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { GatewayClient } from "./api";
import { createLiveRail, createSimulatedRail, parseDelegation, type PayOutcome } from "./rails";
import { createTransport, type Transport } from "./transport";

export const FIRST_BUDGET_STORAGE = (kernel: string) => `qm:setup:v1:${kernel.toLowerCase()}`;

/** What this tab keeps for a wizard-made treasury. The private key never leaves sessionStorage. */
export interface FirstBudgetSaved {
  kernel: Address;
  agentKey: Hex;
  agent: Address;
  /** The signed root grant (Delegation JSON), once registered. */
  delegation: Record<string, unknown> | null;
  delegationHash: Hex | null;
  label: string;
}

type KV = Pick<Storage, "getItem" | "setItem" | "removeItem">;
const session = (): KV | undefined => {
  try {
    return globalThis.sessionStorage ?? undefined;
  } catch {
    return undefined;
  }
};

export function loadFirstBudget(kernel: string, storage: KV | undefined = session()): FirstBudgetSaved | null {
  try {
    const raw = storage?.getItem(FIRST_BUDGET_STORAGE(kernel));
    if (!raw) return null;
    const s = JSON.parse(raw) as FirstBudgetSaved;
    if (!/^0x[0-9a-fA-F]{64}$/.test(s.agentKey) || privateKeyToAccount(s.agentKey).address !== getAddress(s.agent)) return null;
    return s;
  } catch {
    return null;
  }
}

function save(s: FirstBudgetSaved, storage: KV | undefined) {
  try {
    storage?.setItem(FIRST_BUDGET_STORAGE(s.kernel), JSON.stringify(s));
  } catch {
    // storage blocked: the key lives in memory for this page only
  }
}

/** The agent key for this treasury: the saved one, or a fresh one made here. */
export function agentKeyFor(kernel: Address, label: string, storage: KV | undefined = session()): FirstBudgetSaved {
  const had = loadFirstBudget(kernel, storage);
  if (had) return had;
  const agentKey = generatePrivateKey();
  const s: FirstBudgetSaved = { kernel: getAddress(kernel), agentKey, agent: privateKeyToAccount(agentKey).address, delegation: null, delegationHash: null, label };
  save(s, storage);
  return s;
}

/** The owner's wallet: eth_signTypedData_v4 over Kernel's EIP-712 wrapper. */
export type SignKernelTypedData = (owner: Address, typedData: SetupGrantDraft["typedData"]) => Promise<Hex>;

export type FirstBudgetStage = "creating-key" | "drafting" | "signing" | "registering";

/**
 * Steps 1–4. Resumable: an agent key and a registered grant saved in this tab are reused, so asking again after a
 * reload never makes a second budget. `onStage` reports where it is, for the UI.
 */
export async function signFirstBudget(o: {
  gateway: GatewayClient;
  kernel: Address;
  owner: Address;
  policy: PolicyPreview["policy"];
  signTypedData: SignKernelTypedData;
  storage?: KV;
  onStage?: (s: FirstBudgetStage, draft?: SetupGrantDraft) => void;
}): Promise<FirstBudgetSaved> {
  const storage = o.storage ?? session();
  o.onStage?.("creating-key");
  const label = `${o.policy.delegateLabel.trim() || "Agent"} (your agent)`;
  const key = agentKeyFor(o.kernel, label, storage);
  if (key.delegation && key.delegationHash) return key;
  o.onStage?.("drafting");
  const draft = await o.gateway.setupGrantDraft({ kernel: o.kernel, delegate: key.agent, policy: o.policy });
  if (getAddress(String(draft.delegation.delegate)) !== key.agent || getAddress(String(draft.delegation.delegator)) !== getAddress(o.kernel))
    throw new Error("The gateway's draft isn't a grant from your treasury to your agent key; nothing was signed.");
  o.onStage?.("signing", draft);
  const sig = await o.signTypedData(o.owner, draft.typedData);
  if (!/^0x[0-9a-fA-F]{130}$/.test(sig)) throw new Error("The wallet's signature isn't a 65-byte ECDSA signature.");
  const signature = `0x00${sig.slice(2)}` as Hex; // Kernel v3.1: root validator byte ‖ ECDSA over the wrapped hash
  o.onStage?.("registering", draft);
  const r = await o.gateway.setupGrant({ delegation: { ...draft.delegation, signature }, label });
  const out: FirstBudgetSaved = { ...key, label, delegation: r.delegation, delegationHash: r.delegationHash as Hex };
  save(out, storage);
  return out;
}

/** Step 6: the agent key pays `vendor` from the visitor's treasury (one link: the owner-signed root grant). */
export async function payFirst(o: {
  org: Org;
  saved: FirstBudgetSaved;
  vendor: Vendor;
  mock?: boolean;
  transport?: Transport;
  onStage?: Parameters<ReturnType<typeof createLiveRail>["pay"]>[1];
}): Promise<PayOutcome> {
  if (!o.saved.delegation) throw new Error("Sign the first budget before paying from it.");
  const root = parseDelegation(o.saved.delegation);
  const pseudo: SandboxSession = {
    address: o.saved.agent,
    chain: [o.saved.delegation],
    cap: "0",
    expiresAt: 0,
    vendorsUrl: new URL(o.vendor.resourceUrl).origin,
    facilitatorUrl: o.org.facilitator.url,
    remaining: null,
  };
  if (getAddress(root.delegate) !== getAddress(o.saved.agent)) throw new Error("The saved budget isn't for this tab's agent key.");
  const rail = o.mock
    ? createSimulatedRail({ explorer: o.org.explorer, speed: 0.5 })
    : createLiveRail({ session: pseudo, org: o.org, account: privateKeyToAccount(o.saved.agentKey), transport: o.transport ?? createTransport() });
  return rail.pay(o.vendor, o.onStage ?? (() => {}));
}
