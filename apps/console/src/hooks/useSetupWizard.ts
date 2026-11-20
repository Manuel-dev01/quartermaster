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
import { createWalletClient, custom, getAddress, type Address, type EIP1193Provider, type Hex } from "viem";
import type { PolicyPreview, SetupKernelPlan, TxResult } from "@quartermaster/api";
import { gateway } from "@/lib/api";
import { plainError } from "@/lib/format";

export type SetupStep = "idle" | "connecting" | "connected" | "planning" | "planned" | "signing" | "signed" | "submitting" | "done" | "error";

/** Anything that can produce the owner's signature over a hash. Defaults to the injected browser wallet. */
export interface WizardSigner {
  connect(): Promise<Address>;
  signHash(owner: Address, hash: Hex): Promise<Hex>;
}

export function injectedSigner(): WizardSigner {
  const provider = () => {
    const eth = (globalThis as { ethereum?: EIP1193Provider }).ethereum;
    if (!eth) throw new Error("No browser wallet found. Install MetaMask or Rabby, or use the judge sandbox, which needs no wallet.");
    return createWalletClient({ transport: custom(eth) });
  };
  return {
    async connect() {
      const [a] = await provider().requestAddresses();
      if (!a) throw new Error("The wallet didn't share an address.");
      return getAddress(a);
    },
    signHash: (owner, hash) => provider().signMessage({ account: owner, message: { raw: hash } }),
  };
}

export interface SetupWizard {
  step: SetupStep;
  owner: Address | null;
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
    plan,
    signature,
    result,
    error,
    connect,
    makePlan,
    sign,
    submit,
    back: () => (setStep(lastGood), setError(null)),
    reset: () => (setStep("idle"), setLastGood("idle"), setOwner(null), setPlan(null), setSignature(null), setResult(null), setError(null)),
  };
}
