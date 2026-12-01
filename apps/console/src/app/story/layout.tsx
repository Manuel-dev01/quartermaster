import type { Metadata } from "next";
import type { ReactNode } from "react";

export const metadata: Metadata = {
  title: "The full story",
  description: "Acme's agents, from Maya's first grant to the one-click freeze, replayed beat by beat from a real run on QDay Aevum.",
};

export default function StoryLayout({ children }: { children: ReactNode }) {
  return children;
}
