/**
 * An extra facilitator + vendors pair on our own ports (8430–8439), for the fork-only cases. Started like
 * scripts/fork-stack.sh does: a throwaway relayer key generated here (never printed or written to disk), funded on
 * the fork only, and passed to the facilitator process through its environment.
 */
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { mkdirSync, openSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { parseEther, type Address } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { REPO, forkSetBalance, type Target } from "./env";

export interface ExtraStack {
  facilitatorUrl: string;
  vendorsUrl: string;
  relayer: Address;
  logs: string;
  stop(): Promise<void>;
}

const ALLOWED = (p: number) => p >= 8430 && p <= 8439;

function freePorts(ports: number[]) {
  if (process.platform === "win32") {
    try {
      execFileSync(
        "powershell",
        ["-NoProfile", "-Command", `Get-NetTCPConnection -LocalPort ${ports.join(",")} -State Listen -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }`],
        { stdio: "ignore" },
      );
    } catch {
      /* nothing listening */
    }
  } else {
    for (const p of ports) {
      try {
        execFileSync("fuser", ["-k", `${p}/tcp`], { stdio: "ignore" });
      } catch {
        /* nothing listening */
      }
    }
  }
}

async function waitHealthy(url: string, ms: number) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await fetch(`${url}/health`).then((r) => r.ok).catch(() => false)) return;
    await new Promise((r) => setTimeout(r, 1_000));
  }
  throw new Error(`${url} didn't come up within ${ms / 1000} s.`);
}

export async function startExtraStack(
  t: Target,
  o: { name: string; rpcUrl: string; facilitatorPort: number; vendorsPort: number; env?: Record<string, string> },
): Promise<ExtraStack> {
  if (!t.isFork) throw new Error("The extra facilitator stack is fork-only.");
  if (!ALLOWED(o.facilitatorPort) || !ALLOWED(o.vendorsPort)) throw new Error("Extra stack ports must be in 8430–8439.");
  const logs = resolve(REPO, "services/redteam/.cache", o.name);
  rmSync(logs, { recursive: true, force: true });
  mkdirSync(logs, { recursive: true });
  freePorts([o.facilitatorPort, o.vendorsPort]);

  const key = generatePrivateKey();
  const relayer = privateKeyToAccount(key).address;
  await forkSetBalance(t, relayer, parseEther("100"));
  const children: ChildProcess[] = [];
  const npx = process.platform === "win32" ? "npx.cmd" : "npx";
  const run = (cwd: string, env: Record<string, string>, log: string) => {
    const out = openSync(resolve(logs, log), "w");
    const c = spawn(npx, ["tsx", "src/main.ts"], { cwd: resolve(REPO, cwd), env: { ...process.env, ...env }, stdio: ["ignore", out, out], shell: process.platform === "win32" });
    children.push(c);
    return c;
  };
  const facilitatorUrl = `http://127.0.0.1:${o.facilitatorPort}`;
  const vendorsUrl = `http://127.0.0.1:${o.vendorsPort}`;
  run(
    "services/facilitator",
    {
      QM_RPC_URL: o.rpcUrl,
      FACILITATOR_DEV_PRIVATE_KEY: key,
      QM_FACILITATOR_DB: resolve(logs, "facilitator.sqlite"),
      PORT: String(o.facilitatorPort),
      NODE_NO_WARNINGS: "1",
      ...o.env,
    },
    "facilitator.log",
  );
  run(
    "services/vendors",
    { QM_FACILITATOR_URL: facilitatorUrl, QM_VENDORS_PORT: String(o.vendorsPort), QM_VENDORS_PUBLIC_URL: vendorsUrl, NODE_NO_WARNINGS: "1" },
    "vendors.log",
  );
  const stop = async () => {
    for (const c of children) c.kill();
    freePorts([o.facilitatorPort, o.vendorsPort]);
  };
  try {
    await waitHealthy(facilitatorUrl, 120_000);
    await waitHealthy(vendorsUrl, 120_000);
  } catch (e) {
    await stop();
    throw e;
  }
  return { facilitatorUrl, vendorsUrl, relayer, logs, stop };
}
