/**
 * Background runs (`POST /api/showcase/run`, `POST /api/redteam/run`, `GET /api/runs/:id/events` as SSE). The
 * showcase runner (services/agents) and the red-team suite (services/redteam) run as child processes exactly as
 * their CLIs do; each output line becomes a RunEvent. One run at a time, a cooldown between runs, a hard timeout.
 * Nothing goes through a shell, and red-team case ids are validated.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { resolve } from "node:path";
import type { RunEvent } from "@quartermaster/api";
import { HttpError, txUrl } from "./util";

export type RunKind = "showcase" | "redteam";

export interface RunCommand {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export interface RunsDeps {
  /** How to start each kind (injected in tests). */
  command: (kind: RunKind, o: { cases?: string[] }) => RunCommand;
  cooldownSeconds: number;
  timeoutSeconds: number;
  /** tx URL prefix; null on chains without an explorer (the local fork). */
  explorerTx: string | null;
  maxEvents?: number;
  now?: () => number;
}

interface Run {
  id: string;
  kind: RunKind;
  events: RunEvent[];
  done: boolean;
  child?: ChildProcess;
  emitter: EventEmitter;
  startedAt: number;
}

const TX = /0x[0-9a-fA-F]{64}/;

/** "status (note)" where the status may itself contain parentheses: the note is the last balanced group. */
function splitNote(s: string): { status: string; note: string | null } {
  const t = s.trimEnd();
  if (!t.endsWith(")")) return { status: t.trim(), note: null };
  let depth = 0;
  for (let i = t.length - 1; i >= 0; i--) {
    if (t[i] === ")") depth++;
    else if (t[i] === "(" && --depth === 0) return i > 0 && t[i - 1] === " " ? { status: t.slice(0, i - 1).trim(), note: t.slice(i + 1, -1) } : { status: t.trim(), note: null };
  }
  return { status: t.trim(), note: null };
}

/** One output line → actor/step/status/note (or undefined for table rows and blank lines). */
export function parseLine(kind: RunKind, raw: string): Pick<RunEvent, "actor" | "step" | "status" | "note" | "tx"> | undefined {
  let line = raw.replace(/\u001b\[[0-9;]*m/g, "").trimEnd();
  line = line.replace(/^\[showcase [^\]]*\]\s?/, "").replace(/^\[redteam\]\s?/, "");
  if (!line.trim() || line.startsWith("|")) return undefined;
  const tx = (TX.exec(line)?.[0] ?? null) as RunEvent["tx"];
  let m = /^\[([^\]]+)\] (.+?): (.*)$/.exec(line);
  if (m) {
    const rest = m[3]!.replace(/\s*tx 0x[0-9a-fA-F]{64}(, 0x[0-9a-fA-F]{64})*\s*$/, "");
    const n = splitNote(rest);
    return { actor: m[1]!, step: m[2]!, status: n.status || "info", note: n.note, tx };
  }
  if ((m = /^(ok {2}|FAIL) (.+?)(?: \((.*)\))?$/.exec(line))) return { actor: "check", step: m[2]!, status: m[1]!.trim() === "ok" ? "ok" : "fail", note: m[3] ?? null, tx };
  if ((m = /^ALERT \(([^)]+)\) ([^:]+): (.*)$/.exec(line))) return { actor: m[2]!, step: "alert", status: m[1]!, note: m[3]!.replace(/\s*tx 0x[0-9a-fA-F]{64}\s*$/, ""), tx };
  if ((m = /^── ([^:]+): (.*)$/.exec(line))) return { actor: "redteam", step: m[1]!, status: "running", note: m[2]!, tx };
  if ((m = /^\s+=> (\w+): (.*)$/.exec(line))) return { actor: "redteam", step: "case result", status: m[1]!, note: m[2]!, tx };
  if ((m = /^\s+([·✓✗]) \[([^\]]+)\] ([^:]+): (.*)$/.exec(line)))
    return { actor: m[2]!, step: m[3]!, status: m[1] === "✓" ? "blocked" : m[1] === "✗" ? "not blocked" : "info", note: m[4]!.replace(/ \(tx 0x[0-9a-fA-F]{64} \w+\)$/, ""), tx };
  if ((m = /^(BLOCKED|FAILED|ERROR|SKIPPED|PASSED)\s+(\S+)\s+(.*)$/.exec(line))) return { actor: "redteam", step: m[2]!, status: m[1]!.toLowerCase(), note: m[3]!, tx };
  return { actor: kind, step: line.trim().slice(0, 200), status: "info", note: null, tx };
}

export class RunManager {
  private readonly runs = new Map<string, Run>();
  private current?: Run;
  private lastEndedAt = 0;
  constructor(private readonly d: RunsDeps) {}

  private now() {
    return (this.d.now ?? Date.now)();
  }

  get(id: string): Run | undefined {
    return this.runs.get(id);
  }

  /** What a recent showcase / red-team run said about transaction `tx` (for receipt purposes), or undefined. */
  noteForTx(tx: string): string | undefined {
    const t = tx.toLowerCase();
    for (const run of this.runs.values())
      for (const e of run.events)
        if (e.tx && e.tx.toLowerCase() === t) return `${run.kind === "showcase" ? "Showcase run" : "Red-team run"}: ${e.actor} ${e.step}`.slice(0, 200);
    return undefined;
  }

  /** Throws the same 409 / 429 that start() would (one run at a time, cooldown), without starting anything. */
  assertCanStart(): void {
    if (this.current && !this.current.done) throw new HttpError(409, `A ${this.current.kind} run is already going (${this.current.id}); one at a time.`, { runId: this.current.id });
    const wait = this.lastEndedAt + this.d.cooldownSeconds * 1000 - this.now();
    if (wait > 0) throw new HttpError(429, `The last run just finished; try again in ${Math.ceil(wait / 1000)} s.`, { retryAfter: Math.ceil(wait / 1000) });
  }

  start(kind: RunKind, o: { cases?: string[] } = {}): { id: string } {
    this.assertCanStart();
    for (const c of o.cases ?? []) if (!/^[a-z0-9-]{1,40}$/.test(c)) throw new HttpError(400, `"${c}" isn't a red-team case id.`);
    const cmd = this.d.command(kind, o);
    const run: Run = { id: `run-${kind}-${randomBytes(4).toString("hex")}`, kind, events: [], done: false, emitter: new EventEmitter(), startedAt: this.now() };
    run.emitter.setMaxListeners(100);
    this.runs.set(run.id, run);
    this.current = run;
    for (const [k, v] of this.runs) if (v.done && this.runs.size > 20) this.runs.delete(k);
    this.push(run, { actor: "gateway", step: `start ${kind}`, status: "started", note: null, tx: null });
    let child: ChildProcess;
    try {
      child = spawn(cmd.command, cmd.args, { cwd: cmd.cwd, env: cmd.env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    } catch (e) {
      this.finish(run, false, `couldn't start: ${e instanceof Error ? e.message : String(e)}`);
      return { id: run.id };
    }
    run.child = child;
    const timer = setTimeout(() => {
      this.push(run, { actor: "gateway", step: "timeout", status: "stopping", note: `no result after ${this.d.timeoutSeconds} s`, tx: null });
      child.kill();
    }, this.d.timeoutSeconds * 1000);
    const lines = (s: NodeJS.ReadableStream) => {
      let buf = "";
      s.setEncoding("utf8");
      s.on("data", (chunk: string) => {
        buf += chunk;
        let i: number;
        while ((i = buf.indexOf("\n")) >= 0) {
          const l = buf.slice(0, i);
          buf = buf.slice(i + 1);
          const p = parseLine(kind, l);
          if (p) this.push(run, p);
        }
      });
      s.on("end", () => {
        const p = buf ? parseLine(kind, buf) : undefined;
        if (p) this.push(run, p);
      });
    };
    lines(child.stdout!);
    lines(child.stderr!);
    child.on("error", (e) => {
      clearTimeout(timer);
      this.finish(run, false, `couldn't start: ${e.message}`);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      this.finish(run, code === 0, code === 0 ? "passed" : `exited with code ${code}`);
    });
    return { id: run.id };
  }

  private push(run: Run, p: Pick<RunEvent, "actor" | "step" | "status" | "note" | "tx">, done = false, pass: boolean | null = null) {
    if (run.done) return;
    const e: RunEvent = {
      runId: run.id,
      seq: run.events.length + 1,
      at: new Date(this.now()).toISOString(),
      actor: p.actor.slice(0, 64),
      step: p.step.slice(0, 200),
      status: p.status.slice(0, 64),
      note: p.note ? p.note.slice(0, 500) : null,
      tx: p.tx,
      explorerUrl: txUrl(this.d.explorerTx, p.tx),
      done,
      pass,
    };
    if (run.events.length < (this.d.maxEvents ?? 5_000) || done) run.events.push(e);
    run.emitter.emit("event", e);
  }

  private finish(run: Run, pass: boolean, note: string) {
    if (run.done) return;
    this.push(run, { actor: "gateway", step: `${run.kind} finished`, status: pass ? "pass" : "fail", note, tx: null }, true, pass);
    run.done = true;
    this.lastEndedAt = this.now();
    run.emitter.emit("done");
  }

  /** Replays events after `afterSeq`, then follows live ones until the run ends. */
  subscribe(id: string, afterSeq: number, onEvent: (e: RunEvent) => void, onDone: () => void): () => void {
    const run = this.runs.get(id);
    if (!run) throw new HttpError(404, `There's no run ${id}.`);
    for (const e of run.events) if (e.seq > afterSeq) onEvent(e);
    if (run.done) {
      onDone();
      return () => {};
    }
    const ev = (e: RunEvent) => e.seq > afterSeq && onEvent(e);
    run.emitter.on("event", ev);
    run.emitter.once("done", onDone);
    return () => {
      run.emitter.off("event", ev);
      run.emitter.off("done", onDone);
    };
  }

  stopAll() {
    for (const r of this.runs.values()) if (!r.done) r.child?.kill();
  }
}

/** The real commands: the services' own entry points under tsx (node, no shell). */
export function defaultCommands(o: { repo: string; env: NodeJS.ProcessEnv; live: boolean; chainId: number; showcaseArgs?: string[]; redteamArgs?: string[] }) {
  return (kind: RunKind, x: { cases?: string[] }): RunCommand => {
    const aevum = o.chainId === 44005;
    if (kind === "showcase")
      return {
        command: process.execPath,
        args: ["--import", "tsx", "src/showcase/run.ts", ...(o.showcaseArgs ?? [])],
        cwd: resolve(o.repo, "services/agents"),
        env: { ...o.env, ...(aevum && o.live ? { QM_ALLOW_AEVUM: "1" } : {}), NODE_NO_WARNINGS: "1", FORCE_COLOR: "0" },
      };
    const args = ["--import", "tsx", "src/main.ts", ...(o.redteamArgs ?? [])];
    if (x.cases?.length) args.push("--cases", x.cases.join(","));
    if (aevum && o.live) args.push("--target", "aevum", "--confirm-aevum");
    return { command: process.execPath, args, cwd: resolve(o.repo, "services/redteam"), env: { ...o.env, NODE_NO_WARNINGS: "1", FORCE_COLOR: "0" } };
  };
}
