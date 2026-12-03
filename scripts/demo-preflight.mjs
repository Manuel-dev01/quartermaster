#!/usr/bin/env node
// Demo Day preflight: read-only checks that the public demo will work, in plain language.
//   node scripts/demo-preflight.mjs            (exit 1 if anything FAILs; WARNs don't fail)
// Env (all optional): QM_BACKEND, QM_CONSOLE, QM_RPC_URL.
// Used by hand before rehearsals and Demo Day, and on a schedule by .github/workflows/uptime.yml.
// No dependencies (Node 22 fetch only). It never sends a transaction or creates a session.

const BACKEND = (process.env.QM_BACKEND ?? "https://backend-production-0fb17e65.up.railway.app").replace(/\/+$/, "");
const CONSOLE = (process.env.QM_CONSOLE ?? "https://quartermaster-console.vercel.app").replace(/\/+$/, "");
const RPC = process.env.QM_RPC_URL ?? "https://rpc-test.qday.info";
const TUSD8 = "0x456569838f1d43009A91ebA4263147Afd7233483";
const TREASURY = "0xC19314F353a846E5E3332c69B596CC7731295A68";
const RELAYER = "0x1dD58Fb4531b58DC4C84b7bEB2F4F693eEBF5ACD";
const GUARDIAN = "0xb1489730875fB2B2830187cB2e679561885580F1";
const OPS = "0xdaDB5BC359DCBE591Bb7bB64831625f97fD272D0";
const SHOWCASE_AGENTS = {
  growth: "0x50e77d69C43c874423367f6F32a8C69923259825",
  research: "0x3Ab772Fb4c81a80dB24631155d06372b6E5faCAF",
  translator: "0x486a10005F478851214e26518079D958193e7B49",
};

const results = [];
const add = (level, what, detail) => results.push({ level, what, detail });

async function get(url, o = {}) {
  const r = await fetch(url, { signal: AbortSignal.timeout(o.timeoutMs ?? 20_000), redirect: "manual", headers: o.headers });
  return r;
}
async function rpc(method, params) {
  const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(20_000) });
  const j = await r.json();
  if (j.error) throw new Error(j.error.message);
  return j.result;
}
const eth = (wei) => Number(BigInt(wei)) / 1e18;
const tusd = async (addr) => Number(BigInt(await rpc("eth_call", [{ to: TUSD8, data: `0x70a08231${addr.slice(2).toLowerCase().padStart(64, "0")}` }, "latest"]))) / 1e6;
// level by threshold: below fail → FAIL, below warn → WARN
const tier = (v, fail, warn) => (v < fail ? "FAIL" : v < warn ? "WARN" : "OK");

async function check(what, fn) {
  try {
    await fn();
  } catch (e) {
    add("FAIL", what, `couldn't check: ${String(e?.message ?? e).split("\n")[0]}`);
  }
}

await check("backend health", async () => {
  const j = await (await get(`${BACKEND}/healthz`)).json();
  const down = Object.entries(j.services ?? {}).filter(([, v]) => !v.ok).map(([k]) => k);
  add(j.ok && !down.length ? "OK" : "FAIL", "backend health", down.length ? `down: ${down.join(", ")}` : "every service answers");
});
await check("console pages", async () => {
  const bad = [];
  for (const p of ["/", "/try", "/story", "/console", "/console/tree", "/console/receipts"]) {
    const r = await get(CONSOLE + p);
    if (r.status !== 200) bad.push(`${p} ${r.status}`);
  }
  add(bad.length ? "FAIL" : "OK", "console pages", bad.length ? bad.join(", ") : "6 pages answer 200");
});
await check("vendors", async () => {
  const v = await (await get(`${BACKEND}/api/vendors`)).json();
  const keys = v.map((x) => x.key);
  const verified = v.filter((x) => x.verified).length;
  const distinct = new Set(keys).size === keys.length;
  add(distinct && verified >= 3 ? "OK" : "FAIL", "vendors", `${keys.join(", ")}; ${verified} verified${distinct ? "" : " (DUPLICATE KEYS: Buy would pay the wrong vendor)"}`);
  const r = await get(v[0].resourceUrl);
  add(r.status === 402 ? "OK" : "FAIL", "x402 challenge", `${v[0].name} answers ${r.status} (expect 402)`);
});
await check("facilitator", async () => {
  const s = await (await get(`${BACKEND}/facilitator/supported`)).json();
  const k = (s.kinds ?? []).find((x) => x.network === "eip155:44005");
  const m = k?.extra?.assetTransferMethods ?? [];
  add(k && m.includes("erc7710") && m.includes("eip3009") ? "OK" : "FAIL", "facilitator", k ? `eip155:44005 · ${m.join(", ")}` : "no eip155:44005 kind");
});
await check("Aevum RPC", async () => {
  const n = BigInt(await rpc("eth_blockNumber", []));
  add("OK", "Aevum RPC", `block ${n}`);
});
await check("relayer gas", async () => {
  const v = eth(await rpc("eth_getBalance", [RELAYER, "latest"]));
  add(tier(v, 0.03, 0.1), "relayer gas", `${v.toFixed(4)} tQDAY (pays every sandbox payment, ~0.0006 each)`);
});
await check("guardian gas", async () => {
  const v = eth(await rpc("eth_getBalance", [GUARDIAN, "latest"]));
  add(tier(v, 0.001, 0.003), "guardian gas", `${v.toFixed(4)} tQDAY (freezes and quarantines)`);
});
await check("ops gas", async () => {
  const v = eth(await rpc("eth_getBalance", [OPS, "latest"]));
  add(tier(v, 0.002, 0.01), "ops gas", `${v.toFixed(4)} tQDAY (setup wizard, escrow, UserOps)`);
});
// The live showcase ("Run it live") refuses to start if any agent key it sends from has under 0.001 tQDAY
// (services/agents/src/showcase/setup.ts); the guardian doubles as the validator and is checked above.
for (const [role, addr] of Object.entries(SHOWCASE_AGENTS)) {
  await check(`${role} gas`, async () => {
    const v = eth(await rpc("eth_getBalance", [addr, "latest"]));
    add(tier(v, 0.001, 0.004), `${role} gas`, `${v.toFixed(5)} tQDAY (the ${role} agent sends transactions in "Run it live"; it won't start under 0.001)`);
  });
}
await check("treasury tUSD8", async () => {
  const v = await tusd(TREASURY);
  add(tier(v, 0.15, 0.5), "treasury tUSD8", `${v.toFixed(4)} tUSD8 (sandbox sessions and showcase runs draw on it)`);
});
await check("sandbox budget", async () => {
  const t = await (await get(`${BACKEND}/api/tree`)).json();
  const issuer = (t.nodes ?? []).find((n) => /sandbox issuer/i.test(n.delegateLabel ?? "") && n.kind === "root");
  if (!issuer) return add("FAIL", "sandbox budget", "no judge sandbox issuer grant in the tree");
  const left = issuer.remaining === null || issuer.remaining === undefined ? Infinity : Number(BigInt(issuer.remaining)) / 1e6;
  const exp = issuer.expiresAt ? new Date(Number(issuer.expiresAt) * 1000) : null;
  const days = exp ? (exp.getTime() - Date.now()) / 86_400_000 : Infinity;
  add(issuer.status !== "active" ? "FAIL" : tier(Math.min(left, days >= 2 ? Infinity : 0), 0.1, 0.3), "sandbox budget", `${issuer.status}, ${left === Infinity ? "no cap" : `${left.toFixed(3)} tUSD8 left of its lifetime cap`}${exp ? `, expires ${exp.toISOString().slice(0, 10)}` : ""}`);
});
await check("frozen branches", async () => {
  const t = await (await get(`${BACKEND}/api/tree`)).json();
  const stopped = (t.nodes ?? []).filter((n) => n.status === "frozen" || n.status === "quarantined").map((n) => n.delegateLabel);
  add(stopped.length ? "WARN" : "OK", "frozen branches", stopped.length ? `stopped: ${stopped.join(", ")} (fine after a showcase run; reset before the demo if it's on screen)` : "none");
});

const w = Math.max(...results.map((r) => r.what.length));
for (const r of results) console.log(`${r.level.padEnd(4)}  ${r.what.padEnd(w)}  ${r.detail}`);
const fails = results.filter((r) => r.level === "FAIL").length;
const warns = results.filter((r) => r.level === "WARN").length;
console.log(`\n${fails ? `NOT READY: ${fails} failing` : "READY"}${warns ? ` (${warns} warning${warns === 1 ? "" : "s"})` : ""}`);
process.exit(fails ? 1 : 0);
