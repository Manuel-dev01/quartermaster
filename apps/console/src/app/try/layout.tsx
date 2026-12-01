import type { Metadata } from "next";
import type { ReactNode } from "react";

export const metadata: Metadata = {
  title: "Try it",
  description: "Get a 0.05 tUSD8 budget for 30 minutes, pay a verified vendor from your browser, then try to break the rules. No wallet needed.",
};

export default function TryLayout({ children }: { children: ReactNode }) {
  return children;
}
