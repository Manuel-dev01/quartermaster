"use client";
/** "Run the demo": the scripted showcase and the red-team suite, streamed live over SSE. */
import type { RunEvent } from "@quartermaster/api";
import { ErrorNote, TxLink } from "@/components/bare";
import { useAdminToken, useRun } from "@/hooks";

function Events({ events }: { events: RunEvent[] }) {
  return (
    <ol>
      {events.map((e) => (
        <li key={e.seq} data-tone={e.pass === false ? "bad" : /refused|blocked/.test(e.status) ? "good" : undefined}>
          <strong>{e.actor}</strong> {e.step}: {e.status}
          {e.note ? ` (${e.note})` : ""} <TxLink href={e.explorerUrl} tx={e.tx} />
        </li>
      ))}
    </ol>
  );
}

export default function RedTeamPage() {
  const showcase = useRun("showcase");
  const redteam = useRun("redteam");
  const { token, setToken } = useAdminToken();
  return (
    <>
      <h1>Run the demo</h1>
      <details>
        <summary>Admin token {token ? "(set)" : "(needed on the hosted demo)"}</summary>
        <label>
          Token <input type="password" autoComplete="off" defaultValue={token ?? ""} onBlur={(e) => setToken(e.currentTarget.value || null)} />
        </label>
      </details>
      <section aria-labelledby="sc-h">
        <h2 id="sc-h">Showcase</h2>
        <p>The full story: Growth delegates to Research, hires an external Translator, a poisoned vendor is refused on chain, and the CFO freezes Growth.</p>
        <button type="button" disabled={showcase.status === "running" || showcase.status === "starting"} onClick={() => void showcase.start()}>
          Run the showcase
        </button>{" "}
        <span role="status">
          {showcase.status}
          {showcase.pass !== null ? (showcase.pass ? ": passed" : ": failed") : ""}
        </span>
        <ErrorNote error={showcase.error} />
        <Events events={showcase.events} />
      </section>
      <section aria-labelledby="rt-h">
        <h2 id="rt-h">Red team</h2>
        <p>Seven attacks against the live treasury; each must be refused with a reason and an on-chain record.</p>
        <button type="button" disabled={redteam.status === "running" || redteam.status === "starting"} onClick={() => void redteam.start()}>
          Run the red team
        </button>{" "}
        <span role="status">
          {redteam.status}
          {redteam.pass !== null ? (redteam.pass ? ": every case blocked" : ": a case got through") : ""}
        </span>
        <ErrorNote error={redteam.error} />
        <Events events={redteam.events} />
      </section>
    </>
  );
}
