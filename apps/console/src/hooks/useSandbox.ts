"use client";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { gateway } from "@/lib/api";
import { SandboxController, type AttackKind, type SandboxState } from "@/lib/sandbox";

let shared: SandboxController | null = null;
/** One controller per tab, so navigating away and back keeps the session and its timing. */
function controller(): SandboxController {
  shared ??= new SandboxController({ gateway: gateway() });
  return shared;
}

export interface UseSandbox extends SandboxState {
  start: () => Promise<void>;
  selectVendor: (key: string) => void;
  pay: (vendorKey?: string) => Promise<unknown>;
  attack: (kind: AttackKind) => Promise<unknown>;
  tryUnverifiedPayee: () => Promise<unknown>;
  tryOverCap: () => Promise<unknown>;
  tryReplay: () => Promise<unknown>;
  reset: () => void;
}

/** The judge sandbox state machine (see src/lib/sandbox.ts for the states). Resumes this tab's session on mount. */
export function useSandbox(): UseSandbox {
  const c = useMemo(controller, []);
  const s = useSyncExternalStore(c.subscribe, c.getState, c.getState);
  useEffect(() => {
    void c.restore();
  }, [c]);
  return {
    ...s,
    start: () => c.start(),
    selectVendor: (k) => c.selectVendor(k),
    pay: (k) => c.pay(k),
    attack: (k) => c.attack(k),
    tryUnverifiedPayee: () => c.attack("unverified-payee"),
    tryOverCap: () => c.attack("over-cap"),
    tryReplay: () => c.attack("replay"),
    reset: () => c.reset(),
  };
}
