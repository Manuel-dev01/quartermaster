import Link from "next/link";
import { SiteHeader } from "@/components/qm";

/** Landing: the pitch in one screen (server component, no client JS). */
export default function Landing() {
  return (
    <>
      <SiteHeader />
      <main className="qm-plain">
      <h1>Quartermaster: an org chart for agent money</h1>
      <p>
        A company treasury on QDay Aevum gives each AI agent a signed budget. Agents hand narrower slices to sub-agents and to contractors from
        other companies, and pay x402 vendors directly. Every payment carries its full chain of authority, so the chain itself refuses anything
        outside the rules: unverified payees, over-cap spends, replays, and anything under a frozen branch.
      </p>
      <ul>
        <li>Grants are signatures: free and instant. Payments settle on Aevum in about a second.</li>
        <li>Payees must be ERC-8004-verified agents. A poisoned prompt can&apos;t choose who gets paid.</li>
        <li>One guardian transaction freezes a whole branch, external contractors included.</li>
        <li>Every receipt traces back to a human signature, with ZK-verified finality.</li>
      </ul>
      <p>
        <Link href="/try">Try it (no wallet needed)</Link> · <Link href="/console/redteam">Run the demo</Link> · <Link href="/console">Open the console</Link>
      </p>
      </main>
    </>
  );
}
