"use client";
/** Console chrome for every /console/* route. Pages render their content only (start with <PageHeader>). */
import type { ReactNode } from "react";
import { usePathname } from "next/navigation";
import { ConsoleShell } from "@/components/qm";
import { useApprovals, useOrg } from "@/hooks";

export default function ConsoleLayout({ children }: { children: ReactNode }) {
  const path = usePathname() ?? "/console";
  const { org } = useOrg();
  const { pending } = useApprovals();
  const orgLine = org ? `Acme treasury · ${org.chainId === 44005 ? "Aevum testnet" : `chain ${org.chainId}`}` : "Acme treasury";
  return (
    <ConsoleShell currentPath={path} orgLine={orgLine} user="Demo org · CFO view" badges={{ "/console/approvals": pending.length || null }}>
      {children}
    </ConsoleShell>
  );
}
