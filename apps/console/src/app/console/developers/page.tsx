"use client";
/**
 * Developers (designs/Directory Lookout.dc.html, #developers): connect an agent over MCP (Claude Code, Claude
 * Desktop) or the TypeScript SDK, with snippets pointed at this deployment's public backend. The side panel shows a
 * real budget from the live tree the way get_budget reports it, and what each on-chain refusal code means.
 */
import { useMemo, useState } from "react";
import Link from "next/link";
import type { TreeNode } from "@quartermaster/api";
import { CodeBlock, EmptyState, ErrorState, Kicker, LoadingState, PageHeader, Tabs, amount3 } from "@/components/qm";
import { useOrg, useTree, useVendors } from "@/hooks";
import { GATEWAY_URL } from "@/lib/config";
import { AEVUM_RPC, REFUSALS, REPO_URL, TOOLS, claudeCode, claudeDesktop, http, sdk, setupSteps, type Endpoints, type Snippet } from "./snippets";

type Tab = "code" | "desktop" | "sdk" | "http";

/** The budget get_budget would report for one agent: its link plus every ancestor, smallest remaining cap wins. */
function pickBudget(nodes: TreeNode[], byId: Map<string, TreeNode>) {
  const active = nodes.filter((n) => n.status === "active" && n.kind === "grant" && n.cap !== null);
  const depth = (n: TreeNode) => {
    let d = 0;
    for (let p = n.parentId ? byId.get(n.parentId) : undefined; p; p = p.parentId ? byId.get(p.parentId) : undefined) d++;
    return d;
  };
  const node = active.find((n) => /research/i.test(n.delegateLabel)) ?? [...active].sort((a, b) => depth(b) - depth(a))[0];
  if (!node) return null;
  const chain: TreeNode[] = [node];
  for (let p = node.parentId ? byId.get(node.parentId) : undefined; p && chain.length < 12; p = p.parentId ? byId.get(p.parentId) : undefined) chain.push(p);
  let left: bigint | null = null;
  for (const l of chain) if (l.remaining !== null) left = left === null || BigInt(l.remaining) < left ? BigInt(l.remaining) : left;
  const path = [chain[chain.length - 1]!.delegatorLabel, ...[...chain].reverse().map((l) => l.delegateLabel)];
  return { node, left, path };
}

function Snips({ list }: { list: Snippet[] }) {
  return (
    <>
      {list.map((s) => (
        <CodeBlock key={s.label} label={s.label} code={s.code} note={s.note} />
      ))}
    </>
  );
}

export default function DevelopersPage() {
  const [tab, setTab] = useState<Tab>("code");
  const { org } = useOrg();
  const { vendors } = useVendors();
  const tree = useTree();

  const e: Endpoints = useMemo(() => {
    let vend = "https://<vendors-host>";
    try {
      if (vendors[0]) {
        // resourceUrl is <vendors base>/<vendor>/<resource>; the base keeps any proxy prefix (e.g. /vendors on the
        // hosted backend), so drop only the last two segments.
        const u = new URL(vendors[0].resourceUrl);
        const base = u.pathname.split("/").filter(Boolean).slice(0, -2).join("/");
        vend = base ? `${u.origin}/${base}` : u.origin;
      }
    } catch {
      /* mock:// or a bad URL: keep the placeholder */
    }
    if (vend.startsWith("mock:") || vend === "null") vend = "https://<vendors-host>";
    const chainId = org?.chainId ?? 44005;
    return { gateway: GATEWAY_URL, vendors: vend, rpc: chainId === 44005 ? AEVUM_RPC : "http://127.0.0.1:8545", chainId };
  }, [vendors, org?.chainId]);

  const b = useMemo(() => pickBudget(tree.nodes, tree.byId), [tree.nodes, tree.byId]);
  const steps = setupSteps(e);

  return (
    <>
      <PageHeader kicker="BUILD" title="Developers" />
      <p className="qm-dev-lede">Connect an agent. It gets a budget, not a wallet key.</p>

      <div className="qm-lab-split">
        <section className="qm-lab-main" aria-label="Connect an agent">
          <Tabs
            label="Connection method"
            value={tab}
            onChange={setTab}
            tabs={[
              { value: "code", label: "Claude Code · MCP" },
              { value: "desktop", label: "Claude Desktop · MCP" },
              { value: "sdk", label: "TypeScript SDK" },
              { value: "http", label: "HTTP API" },
            ]}
          >
            {tab === "code" && <Snips list={[...steps, ...claudeCode()]} />}
            {tab === "desktop" && <Snips list={[...steps, ...claudeDesktop()]} />}
            {tab === "sdk" && <Snips list={sdk(e)} />}
            {tab === "http" && <Snips list={http(e)} />}
          </Tabs>
          <p className="qm-muted-sm">
            The MCP server and SDK aren&apos;t published to npm yet, so they run from the repository. Backend for this console: <span className="mono">{e.gateway}</span>
            {org ? ` · chain ${org.chainId}` : ""}.
          </p>

          <div className="qm-dev-tools">
            <h2 className="qm-dev-h3">Tools your agent gets</h2>
            {TOOLS.map((t) => (
              <div key={t.name}>
                <code>{t.name}</code>
                <span>{t.desc}</span>
              </div>
            ))}
          </div>
        </section>

        <aside className="qm-lab-side" aria-label="What an agent sees">
          <section className="qm-lab-panel qm-dev-budget" aria-labelledby="dev-budget-h">
            <h2 id="dev-budget-h" className="qm-kicker" data-tone="amber">
              {b ? `What ${b.node.delegateLabel} can spend · get_budget` : "What an agent can spend · get_budget"}
            </h2>
            {tree.loading && !tree.data ? (
              <LoadingState label="Reading the budget tree…" rows={2} />
            ) : tree.error && !tree.data ? (
              <ErrorState title="We couldn't load the agent budgets." body={`${tree.error} The snippets still work; get_budget reads the chain directly.`} onRetry={() => void tree.refresh()} />
            ) : !b ? (
              <EmptyState
                title="No agents connected yet."
                body="Grant a budget in the console, then give its delegation (chain.json) to your agent with one of these snippets."
                action={
                  <Link className="btn btn-primary" href="/console/tree">
                    Open the budget tree
                  </Link>
                }
              />
            ) : (
              <>
                <span className="qm-dev-budget-big qm-num">
                  {b.left === null ? "No cap" : amount3(b.left)}{" "}
                  <small>
                    tUSD8 left{b.node.cap ? ` of ${amount3(b.node.cap)}` : ""}
                  </small>
                </span>
                <ul>
                  {b.node.caveats.map((c) => (
                    <li key={c} title={c}>
                      {c.replace(/0x[0-9a-fA-F]{40}/g, (a) => `${a.slice(0, 6)}…${a.slice(-4)}`)}
                    </li>
                  ))}
                </ul>
                <span className="qm-muted-sm">Why: {b.path.join(" → ")}. Each line above comes from one of those budgets; the smallest remaining cap on the chain is what&apos;s left.</span>
              </>
            )}
          </section>

          <section className="qm-dev-codes" aria-labelledby="dev-ref-h">
            <h2 id="dev-ref-h" className="qm-dev-h3" style={{ marginTop: 0 }}>
              Why was a payment refused?
            </h2>
            {REFUSALS.map((r) => (
              <div key={r.code}>
                <code>{r.code}</code>
                <span>{r.means}</span>
                <span className="qm-muted-sm">{r.todo}</span>
              </div>
            ))}
            <Kicker className="qm-kicker-xs">Agents get these as a plain sentence followed by the code.</Kicker>
          </section>

          <a className="btn btn-primary" href={`${REPO_URL}/blob/main/packages/mcp/README.md`} target="_blank" rel="noreferrer" style={{ justifyContent: "flex-start" }}>
            Read the MCP docs <span aria-hidden="true">↗</span>
            <span className="sr-only"> (opens GitHub)</span>
          </a>
        </aside>
      </div>
    </>
  );
}
