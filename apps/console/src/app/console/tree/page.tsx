"use client";
/** Live budget tree (polled every 3 s) with the node drawer and branch / agent kill switches. */
import { ErrorNote, NodeDrawer, TreeList } from "@/components/bare";
import { KillDialog } from "@/components/KillDialog";
import { useKill, useTree } from "@/hooks";
import { relativeTime } from "@/lib/format";

export default function TreePage() {
  const t = useTree();
  const kill = useKill();
  const n = t.selected;
  const branch = n ? t.subtreeOf(n.id).length : 0;
  return (
    <>
      <h1>Budget tree</h1>
      <p role="status">
        {t.loading ? "Loading…" : t.updatedAt ? `Updated ${relativeTime(new Date(t.updatedAt))}` : ""}
        {t.stale && " (showing the last good data)"}
      </p>
      <ErrorNote error={t.error} />
      <TreeList items={t.roots} onSelect={t.select} selectedId={n?.id} />
      <KillDialog kill={kill} />
      {n && (
        <NodeDrawer
          node={n}
          onClose={() => t.select(null)}
          actions={
            n.status === "active" ? (
              <p>
                <button type="button" onClick={() => kill.freezeBranch(n.id as `0x${string}`, `CFO froze ${n.delegateLabel} from the console`, `${n.delegateLabel}'s branch`)}>
                  Freeze branch ({branch} delegation{branch === 1 ? "" : "s"})
                </button>{" "}
                <button type="button" onClick={() => kill.quarantineAgent(n.delegate as `0x${string}`, `CFO quarantined ${n.delegateLabel}`, n.delegateLabel)}>
                  Quarantine {n.delegateLabel}
                </button>
              </p>
            ) : null
          }
        />
      )}
    </>
  );
}
