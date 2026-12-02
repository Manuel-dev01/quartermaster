"use client";
/**
 * The setup wizard's last three steps for a treasury it created (lib/firstBudget.ts does the work):
 *   sign     idle → creating-key → drafting → signing → registering → granted   (any → error; retry() resumes)
 *   fund     the treasury's tUSD8 balance, polled every 5 s once the budget is signed (GET /api/setup/treasury/:kernel);
 *            `sendFromWallet(amount)` sends tUSD8 from the owner's wallet (sending → sent | error)
 *   pay      idle → paying → paid | failed: the agent key pays a verified vendor from the treasury (x402 erc7710)
 * The agent key lives in sessionStorage only; reloading the tab resumes from what was saved.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { FinalityStage, PolicyPreview, SetupGrantDraft, SetupTreasury, Vendor } from "@quartermaster/api";
import type { Address, Hex } from "viem";
import { gateway } from "@/lib/api";
import { loadFirstBudget, payFirst, signFirstBudget, type FirstBudgetSaved, type FirstBudgetStage } from "@/lib/firstBudget";
import { explorerTx, plainError } from "@/lib/format";
import type { Layer } from "@/lib/rails";
import type { WizardSigner } from "./useSetupWizard";

export type FirstBudgetPhase = "idle" | FirstBudgetStage | "granted" | "error";
export type FirstPayPhase = "idle" | "paying" | "paid" | "failed";

export interface FirstPayment {
  vendorKey: string;
  stage: FinalityStage;
  ladder: { stage: FinalityStage; at: number; note?: string }[];
  startedAt: number;
  tx: Hex | null;
  explorerUrl: string | null;
  reason: string | null;
  layer: Layer | null;
  code: string | null;
}

export interface FirstBudget {
  phase: FirstBudgetPhase;
  error: string | null;
  saved: FirstBudgetSaved | null;
  /** The grant's rules in plain English, from the gateway's draft (while signing) */
  summary: string[];
  sign: (policy: PolicyPreview["policy"]) => Promise<void>;
  /** Funding */
  treasury: SetupTreasury | null;
  treasuryError: string | null;
  sendStatus: "idle" | "sending" | "sent" | "error";
  sendTx: Hex | null;
  sendError: string | null;
  sendFromWallet: (amount: bigint) => Promise<void>;
  /** First payment */
  payPhase: FirstPayPhase;
  payment: FirstPayment | null;
  pay: (v: Vendor) => Promise<void>;
}

export function useFirstBudget(kernel: Address | null, owner: Address | null, signer: WizardSigner): FirstBudget {
  const [phase, setPhase] = useState<FirstBudgetPhase>("idle");
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<FirstBudgetSaved | null>(null);
  const [summary, setSummary] = useState<string[]>([]);
  const [treasury, setTreasury] = useState<SetupTreasury | null>(null);
  const [treasuryError, setTreasuryError] = useState<string | null>(null);
  const [sendStatus, setSendStatus] = useState<FirstBudget["sendStatus"]>("idle");
  const [sendTx, setSendTx] = useState<Hex | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);
  const [payPhase, setPayPhase] = useState<FirstPayPhase>("idle");
  const [payment, setPayment] = useState<FirstPayment | null>(null);
  const signerRef = useRef(signer);
  signerRef.current = signer;

  // resume this tab's saved grant for this treasury
  useEffect(() => {
    if (!kernel) {
      // the wizard was started over (or has no treasury yet): steps 5-7 start over with it
      setPhase("idle");
      setError(null);
      setSaved(null);
      setSummary([]);
      setTreasury(null);
      setTreasuryError(null);
      setSendStatus("idle");
      setSendTx(null);
      setSendError(null);
      setPayPhase("idle");
      setPayment(null);
      return;
    }
    const s = loadFirstBudget(kernel);
    if (s?.delegation) {
      setSaved(s);
      setPhase("granted");
    }
  }, [kernel]);

  const sign = useCallback(
    async (policy: PolicyPreview["policy"]) => {
      if (!kernel || !owner) return;
      const sig = signerRef.current.signKernelTypedData;
      if (!sig) return void (setError("This wallet connection can't sign typed data."), setPhase("error"));
      setError(null);
      try {
        const out = await signFirstBudget({
          gateway: gateway(),
          kernel,
          owner,
          policy,
          signTypedData: (o, td) => sig.call(signerRef.current, o, td),
          onStage: (s, draft?: SetupGrantDraft) => {
            setPhase(s);
            if (draft) setSummary(draft.summary);
          },
        });
        setSaved(out);
        setPhase("granted");
      } catch (e) {
        const m = plainError(e);
        setError(/reject|denied|cancel/i.test(m) ? "You declined in the wallet. Nothing was signed." : m);
        setPhase("error");
      }
    },
    [kernel, owner],
  );

  // poll the balance once the budget exists (the "fund" step), every 5 s while the tab is visible
  useEffect(() => {
    if (!kernel || phase !== "granted") return;
    let alive = true;
    const tick = async () => {
      if (typeof document !== "undefined" && document.hidden) return;
      try {
        const t = await gateway().setupTreasury(kernel);
        if (alive) (setTreasury(t), setTreasuryError(null));
      } catch (e) {
        if (alive) setTreasuryError(plainError(e));
      }
    };
    void tick();
    const id = setInterval(() => void tick(), 5_000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [kernel, phase]);

  const sendFromWallet = useCallback(
    async (amount: bigint) => {
      const send = signerRef.current.sendTusd8;
      if (!kernel || !owner || !send) return;
      setSendStatus("sending");
      setSendError(null);
      try {
        const org = await gateway().org();
        setSendTx(await send.call(signerRef.current, owner, kernel, amount, org.chainId));
        setSendStatus("sent");
      } catch (e) {
        const m = plainError(e);
        setSendError(/reject|denied|cancel/i.test(m) ? "You declined in the wallet. Nothing was sent." : /insufficient|exceeds balance/i.test(m) ? "Your wallet doesn't hold enough tUSD8 (or tQDAY for gas). Get some from the QDay faucet first." : m);
        setSendStatus("error");
      }
    },
    [kernel, owner],
  );

  const pay = useCallback(
    async (v: Vendor) => {
      if (!saved?.delegation) return;
      const startedAt = Date.now();
      const p: FirstPayment = { vendorKey: v.key, stage: "signed", ladder: [], startedAt, tx: null, explorerUrl: null, reason: null, layer: null, code: null };
      setPayment(p);
      setPayPhase("paying");
      try {
        const org = await gateway().org();
        const out = await payFirst({
          org,
          saved,
          vendor: v,
          mock: gateway().mock,
          onStage: (stage, note) => setPayment((x) => (x ? { ...x, stage, ladder: [...x.ladder, { stage, at: Date.now(), note }] } : x)),
        });
        if (out.ok) {
          setPayment((x) => (x ? { ...x, stage: "sequenced", ladder: [...x.ladder, { stage: "sequenced", at: Date.now(), note: "In a block on Aevum." }], tx: out.tx, explorerUrl: out.explorerUrl ?? explorerTx(org.explorer, out.tx) } : x));
          setPayPhase("paid");
        } else {
          setPayment((x) => (x ? { ...x, stage: "failed", reason: out.reason, layer: out.layer, code: out.code ?? null } : x));
          setPayPhase("failed");
        }
      } catch (e) {
        setPayment((x) => (x ? { ...x, stage: "failed", reason: plainError(e), layer: "browser" } : x));
        setPayPhase("failed");
      }
    },
    [saved],
  );

  return { phase, error, saved, summary, sign, treasury, treasuryError, sendStatus, sendTx, sendError, sendFromWallet, payPhase, payment, pay };
}
