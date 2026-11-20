import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import Link from "next/link";
import "./globals.css";

export const metadata: Metadata = {
  title: { default: "Quartermaster", template: "%s · Quartermaster" },
  description: "An org chart for agent money on QDay Aevum: delegated, revocable budgets for AI agents, settled over x402.",
};
export const viewport: Viewport = { width: "device-width", initialScale: 1 };

const nav = [
  ["/", "Home"],
  ["/try", "Try it"],
  ["/console", "Console"],
  ["/console/tree", "Budget tree"],
  ["/console/approvals", "Approvals"],
  ["/console/receipts", "Receipts"],
  ["/console/alerts", "Alerts"],
  ["/console/redteam", "Red team"],
  ["/console/policy", "Policy assistant"],
  ["/console/vendors", "Vendors"],
  ["/console/setup", "Your treasury"],
] as const;

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <header>
          <nav aria-label="Main">
            <ul>
              {nav.map(([href, label]) => (
                <li key={href}>
                  <Link href={href}>{label}</Link>
                </li>
              ))}
            </ul>
          </nav>
        </header>
        <main>{children}</main>
      </body>
    </html>
  );
}
