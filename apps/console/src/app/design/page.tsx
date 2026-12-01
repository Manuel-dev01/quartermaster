import type { Metadata } from "next";
import { DesignGallery } from "./gallery";

export const metadata: Metadata = { title: "Components" };
// Rendered per request so the mock times (countdowns, expiries) are fresh rather than frozen at build time.
export const dynamic = "force-dynamic";

/** Every shared qm component in every state, with mock data (mirrors designs/Components Lookout.dc.html). */
export default function DesignPage() {
  return <DesignGallery />;
}
