"use client";
/**
 * Setup wizard for a visitor's own treasury: connect wallet → plan (POST /api/setup/kernel) → the wallet signs the
 * UserOp hash → submit (our relayer sends handleOps). The wallet signs with personal_sign over the 32-byte hash;
 * Kernel v3.1's ECDSA validator accepts both raw and EIP-191-prefixed signatures over the UserOp hash.
 *
 * States: idle → connecting → connected → planning → planned → signing → signed → submitting → done
 *         (any step) → error, with `error` in plain language; `back()` returns to the last good state.
 */
import { useCallback, useState } from "react";
import { createWalletClient, custom, encodeFunctionData, erc20Abi, getAddress, numberToHex, type Address, type EIP1193Provider, type Hex } from "viem";
import type { PolicyPreview, SetupGrantDraft, SetupKernelPlan, TxResult } from "@quartermaster/api";
import { AEVUM_CHAIN_ID, AEVUM_EXPLORER_URL, AEVUM_RPC_URL, TUSD8 } from "@quartermaster/x402-aevum/browser";
import { GatewayError } from "@/lib/api";
import { gateway } from "@/lib/api";
import { plainError } from "@/lib/format";

export type SetupStep = "idle" | "connecting" | "connected" | "planning" | "planned" | "signing" | "signed" | "submitting" | "done" | "error";

/** Anything that can produce the owner's signature over a hash. Defaults to the injected browser wallet. */
export interface WizardSigner {
  connect(): Promise<Address>;
  signHash(owner: Address, hash: Hex): Promise<Hex>;
  /** eth_signTypedData_v4 over Kernel's EIP-712 wrapper (the first budget). Switches the wallet to the domain's chain first. */
  signKernelTypedData?(owner: Address, typedData: SetupGrantDraft["typedData"]): Promise<Hex>;
  /** Send tUSD8 from the owner's wallet to the treasury (a legacy transfer, which Aevum takes). Returns the tx hash. */
  sendTusd8?(owner: Address, to: Address, amount: bigint, chainId: number): Promise<Hex>;
}

/** Ask the wallet to use `chainId` (adding Aevum if it doesn't know it). A wallet signs typed data only for its active chain. */
async function ensureChain(eth: EIP1193Provider, chainId: number) {
  const now = Number(await eth.request({ method: "eth_chainId" }));
  if (now === chainId) return;
  const hex = numberToHex(chainId);
  try {
    await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: hex }] });
  } catch (e) {
    const code = (e as { code?: number }).code;
    if (code !== 4902 || chainId !== AEVUM_CHAIN_ID) throw new Error(`Switch your wallet to chain ${chainId} (${chainId === AEVUM_CHAIN_ID ? "QDay Aevum testnet" : "the local fork"}) and try again.`);
    await eth.request({
      method: "wallet_addEthereumChain",
      params: [{ chainId: hex, chainName: "QDay Aevum testnet", nativeCurrency: { name: "tQDAY", symbol: "tQDAY", decimals: 18 }, rpcUrls: [AEVUM_RPC_URL], blockExplorerUrls: [AEVUM_EXPLORER_URL] }],
    });
  }
}

export function injectedSigner(): WizardSigner {
  const provider = () => {
    const eth = (globalThis as { ethereum?: EIP1193Provider }).ethereum;
    if (!eth) throw new Error("No browser wallet found. Install MetaMask or Rabby, or use the judge sandbox, which needs no wallet.");
    return createWalletClient({ transport: custom(eth) });
  };
  const eth = () => (globalThis as { ethereum?: EIP1193Provider }).ethereum!;
  return {
    async connect() {
      const [a] = await provider().requestAddresses();
      if (!a) throw new Error("The wallet didn't share an address.");
      return getAddress(a);
    },
    signHash: (owner, hash) => provider().signMessage({ account: owner, message: { raw: hash } }),
    async signKernelTypedData(owner, td) {
      const w = provider();
      await ensureChain(eth(), td.domain.chainId);
      return w.signTypedData({ account: owner, domain: { ...td.domain, verifyingContract: td.domain.verifyingContract as Address }, types: td.types, primaryType: "Kernel", message: { hash: td.message.hash as Hex } });
    },
    async sendTusd8(owner, to, amount, chainId) {
      const w = provider();
      await ensureChain(eth(), chainId);
      const data = encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [to, amount] });
      return w.sendTransaction({ account: owner, chain: null, to: TUSD8.address, data, type: "legacy" });
    },
  };
}

export interface SetupWizard {
  step: SetupStep;
  owner: Address | null;
  /** The treasury: the plan's, or one this owner already had (the gateway answers 409 with its address). */
  kernel: Address | null;
  /** The signer, for the first-budget steps. */
  signer: WizardSigner;
  plan: SetupKernelPlan | null;
  signature: Hex | null;
  result: TxResult | null;
  error: string | null;
  connect: () => Promise<void>;
  /** Ask the gateway for the deployment plan, optionally with a first grant from the policy assistant. */
  makePlan: (initialGrant?: PolicyPreview["policy"]) => Promise<void>;
  sign: () => Promise<void>;
  submit: () => Promise<void>;
  back: () => void;
  reset: () => void;
}

export function useSetupWizard(signer: WizardSigner = injectedSigner()): SetupWizard {
  const [step, setStep] = useState<SetupStep>("idle");
  const [lastGood, setLastGood] = useState<SetupStep>("idle");
  const [owner, setOwner] = useState<Address | null>(null);
  const [plan, setPlan] = useState<SetupKernelPlan | null>(null);
  const [signature, setSignature] = useState<Hex | null>(null);
  const [result, setResult] = useState<TxResult | null>(null);
  const [existing, setExisting] = useState<Address | null>(null);
  const [error, setError] = useState<string | null>(null);
  const ok = (s: SetupStep) => (setStep(s), setLastGood(s), setError(null));
  const fail = (prefix: string, e: unknown) => {
    const m = plainError(e);
    setError(/reject|denied|cancel/i.test(m) ? `${prefix}: you declined in the wallet.` : `${prefix}: ${m}`);
    setStep("error");
  };

  const connect = useCallback(async () => {
    setStep("connecting");
    try {
      setOwner(await signer.connect());
      ok("connected");
    } catch (e) {
      fail("Couldn't connect the wallet", e);
    }
  }, [signer]);

  const makePlan = useCallback(
    async (initialGrant?: PolicyPreview["policy"]) => {
      if (!owner) return fail("Connect a wallet first", new Error("no owner"));
      setStep("planning");
      try {
        setPlan(await gateway().setupKernel({ owner, ...(initialGrant ? { initialGrant } : {}) }));
        setSignature(null);
        ok("planned");
      } catch (e) {
        // this owner's treasury is already fully set up: carry on with it (first budget, funding, payment)
        const k = e instanceof GatewayError && e.status === 409 ? /0x[0-9a-fA-F]{40}/.exec(e.message)?.[0] : undefined;
        if (k && /already set up/.test(e instanceof Error ? e.message : "")) {
          setExisting(getAddress(k));
          return ok("done");
        }
        fail("Couldn't prepare your treasury", e);
      }
    },
    [owner],
  );

  const sign = useCallback(async () => {
    if (!owner || !plan) return;
    setStep("signing");
    try {
      setSignature(await signer.signHash(owner, plan.userOpHash as Hex));
      ok("signed");
    } catch (e) {
      fail("The wallet didn't sign", e);
    }
  }, [owner, plan, signer]);

  const submit = useCallback(async () => {
    if (!plan || !signature) return;
    setStep("submitting");
    try {
      const r = await gateway().setupKernelSubmit({ userOp: plan.userOp, signature });
      setResult(r);
      if (r.status === "failed") throw new Error("The setup transaction failed on chain; nothing was deployed.");
      ok("done");
    } catch (e) {
      fail("Couldn't submit the setup", e);
    }
  }, [plan, signature]);

  return {
    step,
    owner,
    kernel: plan?.kernel ? getAddress(plan.kernel) : existing,
    signer,
    plan,
    signature,
    result,
    error,
    connect,
    makePlan,
    sign,
    submit,
    back: () => (setStep(lastGood), setError(null)),
    reset: () => (setStep("idle"), setLastGood("idle"), setOwner(null), setPlan(null), setSignature(null), setResult(null), setExisting(null), setError(null)),
  };
}
