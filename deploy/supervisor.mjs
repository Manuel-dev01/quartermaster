#!/usr/bin/env node
/**
 * Quartermaster supervisor and edge proxy. Zero dependencies (node: built-ins only).
 *
 * Two jobs, one process:
 *  1. Supervisor: starts the services named in QM_SERVICES (default: all that exist) on loopback, in dependency
 *     order, and restarts any that exit (exponential backoff). Used on Fly / Railway, where one machine runs the
 *     whole backend so the signer can stay loopback-only next to the gateway.
 *  2. Edge: one public HTTP port (PORT, default 8080) that path-routes to the public services and adds CORS for
 *     the console's origin(s). Used everywhere, including docker compose (QM_SERVICES=none, upstreams by DNS name).
 *
 *     /api/*            → gateway      (path kept: the gateway serves under /api)
 *     /vendors/*        → vendors      (prefix stripped; set QM_VENDORS_PUBLIC_URL=<public base>/vendors)
 *     /facilitator/*    → facilitator  (prefix stripped)
 *     /soak/*           → soak         (prefix stripped; read-only stats; only when QM_SOAK_ENABLED=1)
 *     /healthz          → aggregate health of every known service, signer included (no addresses, no secrets)
 *     /livez            → this process is up
 *   Indexer, receipts, watchtower and signer are never routed: the gateway reaches them on the private side.
 *
 * The Phase 5 soak (services/soak: scripted agents making real micro-payments) is OFF unless QM_SOAK_ENABLED=1; even
 * then it pays on Aevum only with QM_SOAK_LIVE=1, and only with its own scoped signer token (QM_SOAK_SIGNER_TOKEN_FILE).
 *
 * Secrets: env vars named QM_FILE_<NAME>_B64 are decoded into $QM_SECRETS_DIR/<name> (lower case, "_" → "-"),
 * mode 0400, and removed from the environment the services see. That is how keystores and password files reach a
 * Fly / Railway machine without being in the image. Contents are never logged.
 *
 * When started as root (Fly / Railway volumes mount root-owned), it chowns the data and secrets dirs to the `node`
 * user and drops to it before starting anything.
 */
import { spawn } from "node:child_process";
import { chmodSync, chownSync, copyFileSync, existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import { dirname, join } from "node:path";

const APP = process.env.QM_APP_DIR ?? "/app";
const DATA = process.env.QM_DATA_DIR ?? "/data";
const SECRETS = process.env.QM_SECRETS_DIR ?? "/run/qm-secrets";
const CHAIN = process.env.QM_CHAIN_ID ?? "44005";
const RUN_UID = Number(process.env.QM_RUN_UID ?? 1000);
const RUN_GID = Number(process.env.QM_RUN_GID ?? 1000);
const EDGE_PORT = Number(process.env.QM_EDGE_PORT ?? process.env.PORT ?? 8080);
const EDGE_HOST = process.env.QM_EDGE_HOST ?? "0.0.0.0";
const MAX_HEADER_BYTES = 64 * 1024; // erc7710 PAYMENT-SIGNATURE headers reach ~32 KB at 8 links (see services/vendors)
const SOAK_ENABLED = process.env.QM_SOAK_ENABLED === "1";
const PUBLIC = process.env.QM_PUBLIC_URL ? process.env.QM_PUBLIC_URL.replace(/\/$/, "") : undefined;

const log = (level, msg, extra = {}) => {
  const line = JSON.stringify({ t: new Date().toISOString(), svc: "supervisor", level, msg, ...extra });
  (level === "error" ? console.error : console.log)(line);
};

// ---------------------------------------------------------------------------------------------------------------
// Service table. Ports are the services' own defaults; hosts are loopback. `env` is what this supervisor sets for
// the child (on top of the inherited environment); anything already set explicitly in the environment wins for
// URLs and paths, never for host/port (those must match the table so routing and health checks line up).
// ---------------------------------------------------------------------------------------------------------------
const loop = (port) => `http://127.0.0.1:${port}`;
const SERVICES = {
  facilitator: {
    port: 8402,
    health: "/health",
    after: [],
    bind: { QM_HOST: "127.0.0.1", PORT: "8402" },
    env: { QM_FACILITATOR_DB: `${DATA}/facilitator-${CHAIN}.sqlite` },
  },
  vendors: {
    port: 4100,
    health: "/health",
    after: ["facilitator"],
    bind: { QM_VENDORS_HOST: "127.0.0.1", QM_VENDORS_PORT: "4100" },
    env: {
      QM_FACILITATOR_URL: loop(8402),
      ...(process.env.QM_PUBLIC_URL ? { QM_VENDORS_PUBLIC_URL: `${process.env.QM_PUBLIC_URL.replace(/\/$/, "")}/vendors` } : {}),
    },
  },
  indexer: {
    port: 4400,
    health: "/health",
    after: [],
    bind: { QM_INDEXER_HOST: "127.0.0.1", QM_INDEXER_PORT: "4400" },
    env: { QM_INDEXER_DB: `${DATA}/indexer-${CHAIN}.sqlite` },
  },
  receipts: {
    port: 4200,
    health: "/health",
    after: ["indexer"],
    bind: { QM_RECEIPTS_HOST: "127.0.0.1", QM_RECEIPTS_PORT: "4200" },
    env: { QM_INDEXER_URL: loop(4400), QM_RECEIPTS_DB: `${DATA}/receipts-${CHAIN}.sqlite` },
  },
  watchtower: {
    port: 7420,
    health: "/health",
    after: ["indexer"],
    bind: { QM_WATCHTOWER_HOST: "127.0.0.1", QM_WATCHTOWER_PORT: "7420" },
    env: { QM_INDEXER_URL: loop(4400), QM_WATCHTOWER_DB: `${DATA}/watchtower-${CHAIN}.sqlite` },
  },
  signer: {
    port: 7410,
    health: "/health",
    // reads the facilitator's relayer from /health at startup, reports refusals to the watchtower
    after: ["facilitator", "watchtower"],
    // one machine, one environment: the signer's reporter token has its own global name
    alias: { QM_WATCHTOWER_TOKEN_FILE: "QM_SIGNER_WATCHTOWER_TOKEN_FILE" },
    bind: { QM_SIGNER_HOST: "127.0.0.1", QM_SIGNER_PORT: "7410" },
    env: {
      QM_FACILITATOR_URL: loop(8402),
      QM_WATCHTOWER_URL: loop(7420),
      QM_SIGNER_DB: `${DATA}/signer-${CHAIN}.sqlite`,
      QM_SIGNER_VAULT_DIR: `${DATA}/vault`,
    },
  },
  gateway: {
    port: 4500,
    health: "/api/health",
    after: ["facilitator", "vendors", "indexer", "receipts", "watchtower", "signer"],
    // the gateway reads alerts with the watchtower's admin token; the signer reports with a scoped one
    alias: { QM_WATCHTOWER_TOKEN_FILE: "QM_GATEWAY_WATCHTOWER_TOKEN_FILE" },
    // names from services/gateway/src/config.ts
    bind: { QM_GATEWAY_HOST: "127.0.0.1", QM_GATEWAY_PORT: "4500" },
    env: {
      QM_FACILITATOR_URL: loop(8402),
      QM_VENDORS_URL: loop(4100),
      QM_INDEXER_URL: loop(4400),
      QM_RECEIPTS_URL: loop(4200),
      QM_WATCHTOWER_URL: loop(7420),
      QM_SIGNER_URL: loop(7410),
      QM_GATEWAY_DB: `${DATA}/gateway-${CHAIN}.sqlite`,
      QM_APPROVALS_DB: `${DATA}/approvals-${CHAIN}.sqlite`,
      QM_SANDBOX_ROOT_FILE: `${DATA}/sandbox-root-${CHAIN}.json`,
      QM_FACILITATOR_DB: `${DATA}/facilitator-${CHAIN}.sqlite`, // the gateway's observer opens it read-only
      QM_GATEWAY_TRUST_PROXY: "1",
      // The host's proxy (Railway/Fly) and this edge each append one X-Forwarded-For entry: the client is 2 from the right.
      // Set QM_GATEWAY_TRUSTED_HOPS=1 when nothing sits in front of the edge.
      QM_GATEWAY_TRUSTED_HOPS: process.env.QM_GATEWAY_TRUSTED_HOPS ?? "2",
      ...(process.env.QM_PUBLIC_URL
        ? {
            QM_VENDORS_PUBLIC_URL: `${process.env.QM_PUBLIC_URL.replace(/\/$/, "")}/vendors`,
            QM_FACILITATOR_PUBLIC_URL: `${process.env.QM_PUBLIC_URL.replace(/\/$/, "")}/facilitator`,
          }
        : {}),
    },
  },
  // Phase 5 soak: off by default (QM_SOAK_ENABLED=1). It pays the public vendors URL (the same path judges' browsers use)
  // and reads the facilitator's ledger to reconcile; its signer token is scoped to the soak keys only.
  soak: {
    port: 4600,
    health: "/health",
    after: ["facilitator", "vendors", "signer"],
    // the soak never sees the gateway's all-agents signer token: only its own scoped one, or none
    alias: { QM_SIGNER_TOKEN_FILE: "QM_SOAK_SIGNER_TOKEN_FILE" },
    bind: { QM_SOAK_HOST: "127.0.0.1", QM_SOAK_PORT: "4600" },
    env: {
      QM_SIGNER_URL: loop(7410),
      QM_SOAK_DB: `${DATA}/soak-${CHAIN}.sqlite`,
      QM_SOAK_ROOT_FILE: `${DATA}/soak-root-${CHAIN}.json`,
      QM_SOAK_VENDORS_URL: PUBLIC ? `${PUBLIC}/vendors` : loop(4100),
      QM_SOAK_FACILITATOR_URL: PUBLIC ? `${PUBLIC}/facilitator` : loop(8402),
    },
  },
};

// A service is runnable once its package has an entry point (services/gateway is still being written).
const exists = (name) => existsSync(join(APP, "services", name, "src", "main.ts"));
const allowed = (name) => name !== "soak" || SOAK_ENABLED; // the soak spends real funds: only behind its flag
const upstream = (name) => (process.env[`QM_UPSTREAM_${name.toUpperCase()}`] ?? loop(SERVICES[name].port)).replace(/\/$/, "");

function selected(spec, fallback) {
  if (spec === undefined || spec.trim() === "" || spec.trim() === "all") return fallback;
  if (spec.trim() === "none") return [];
  return spec.split(",").map((s) => s.trim()).filter(Boolean);
}
const RUN_ALL = selected(process.env.QM_SERVICES, Object.keys(SERVICES).filter(exists).filter(allowed));
for (const n of RUN_ALL) if (!SERVICES[n]) throw new Error(`QM_SERVICES: unknown service "${n}" (known: ${Object.keys(SERVICES).join(", ")}).`);
if (RUN_ALL.some((n) => !allowed(n))) log("warn", "not starting the soak: set QM_SOAK_ENABLED=1 to run it");
const RUN = RUN_ALL.filter(allowed);
const missing = RUN.filter((n) => !exists(n));
if (missing.length) log("warn", "skipping services that aren't in this image", { missing });
const SPAWN = RUN.filter(exists);
// What /healthz reports on: the spawned set, or (edge-only mode) QM_HEALTH_SERVICES.
const WATCH = selected(process.env.QM_HEALTH_SERVICES, SPAWN.length ? SPAWN : Object.keys(SERVICES).filter(exists).filter(allowed));
for (const n of WATCH) if (!SERVICES[n]) throw new Error(`QM_HEALTH_SERVICES: unknown service "${n}".`);

// ---------------------------------------------------------------------------------------------------------------
// Boot: materialize file secrets, fix ownership, drop root.
// ---------------------------------------------------------------------------------------------------------------
function materializeSecrets() {
  const childEnv = { ...process.env };
  const names = [];
  for (const [k, v] of Object.entries(process.env)) {
    const m = /^QM_FILE_([A-Z0-9_]+)_B64$/.exec(k);
    if (!m) continue;
    delete childEnv[k];
    if (!v) continue;
    mkdirSync(SECRETS, { recursive: true, mode: 0o700 });
    const file = join(SECRETS, m[1].toLowerCase().replace(/_/g, "-"));
    writeFileSync(file, Buffer.from(v, "base64"), { mode: 0o400 });
    names.push(file);
  }
  if (names.length) log("info", "wrote file secrets", { files: names }); // paths only
  return childEnv;
}

/**
 * First-boot seeding for hosts without file upload (Railway): the encrypted vault and the sandbox root can arrive as
 * file secrets (QM_FILE_AGENTS_VAULT_JSON_B64, QM_FILE_SANDBOX_ROOT_JSON_B64) and are copied onto the data volume
 * only if the volume doesn't have them yet. Never overwrites: rotate by deleting the file on the volume.
 */
function seedDataFiles() {
  const seeds = [
    [join(SECRETS, "agents-vault-json"), join(DATA, "vault", "agents.vault.json")],
    [join(SECRETS, "sandbox-root-json"), join(DATA, `sandbox-root-${CHAIN}.json`)],
    [join(SECRETS, "soak-root-json"), join(DATA, `soak-root-${CHAIN}.json`)], // QM_FILE_SOAK_ROOT_JSON_B64 (not secret)
  ];
  for (const [from, to] of seeds) {
    if (!existsSync(from) || existsSync(to)) continue;
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(from, to);
    chmodSync(to, 0o600);
    log("info", "seeded data file", { to }); // path only
  }
}

function chownTree(dir, depth = 0) {
  if (!existsSync(dir) || depth > 4) return;
  chownSync(dir, RUN_UID, RUN_GID);
  if (!statSync(dir).isDirectory()) return;
  for (const e of readdirSync(dir)) chownTree(join(dir, e), depth + 1);
}

function dropPrivileges() {
  if (typeof process.getuid !== "function" || process.getuid() !== 0) return;
  mkdirSync(DATA, { recursive: true });
  chownTree(DATA);
  if (existsSync(SECRETS)) {
    chownTree(SECRETS);
    chmodSync(SECRETS, 0o700);
  }
  process.setgid(RUN_GID);
  process.setuid(RUN_UID);
  log("info", "dropped root", { uid: RUN_UID, gid: RUN_GID });
}

// ---------------------------------------------------------------------------------------------------------------
// Health probes (cached), used for start ordering and /healthz.
// ---------------------------------------------------------------------------------------------------------------
const probes = new Map(); // name → { ok, status, at, ms }
async function probe(name) {
  const t0 = Date.now();
  let r;
  try {
    const res = await fetch(`${upstream(name)}${SERVICES[name].health}`, { signal: AbortSignal.timeout(4000) });
    r = { ok: res.ok, status: res.status };
    await res.body?.cancel();
  } catch (e) {
    r = { ok: false, status: 0, error: e?.cause?.code ?? e?.name ?? "unreachable" };
  }
  r.ms = Date.now() - t0;
  r.at = Date.now();
  probes.set(name, r);
  return r;
}
async function healthOf(name) {
  const p = probes.get(name);
  return p && Date.now() - p.at < 5000 ? p : probe(name);
}

// ---------------------------------------------------------------------------------------------------------------
// Supervisor
// ---------------------------------------------------------------------------------------------------------------
const kids = new Map(); // name → { child, restarts, startedAt, backoff, timer }
let stopping = false;

function prefixLines(stream, name, out) {
  let buf = "";
  stream.setEncoding("utf8");
  stream.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      out.write(`[${name}] ${buf.slice(0, i)}\n`);
      buf = buf.slice(i + 1);
    }
  });
  stream.on("end", () => buf && out.write(`[${name}] ${buf}\n`));
}

function start(name, env) {
  const s = SERVICES[name];
  const state = kids.get(name) ?? { restarts: 0, backoff: 1000 };
  const childEnv = { ...env, ...Object.fromEntries(Object.entries(s.env).filter(([k]) => env[k] === undefined || env[k] === "")), ...s.bind };
  for (const [k, from] of Object.entries(s.alias ?? {})) {
    if (env[from]) childEnv[k] = env[from];
    else delete childEnv[k]; // never hand one service another service's token by accident
  }
  // keystore/password variables belong to exactly one service each
  const owned = { QM_RELAYER_: "facilitator", FACILITATOR_DEV_PRIVATE_KEY: "facilitator", QM_RECEIPTS_KEYSTORE: "receipts", QM_RECEIPTS_PASSWORD_FILE: "receipts", QM_RECEIPTS_ADMIN_TOKEN: "receipts", QM_GUARDIAN_: "watchtower", QM_SIGNER_MASTER_PASSWORD_FILE: "signer", DEEPSEEK_API_KEY: "gateway", QM_SOAK_SIGNER_TOKEN_FILE: "soak" };
  for (const k of Object.keys(childEnv)) {
    const o = Object.entries(owned).find(([p]) => k.startsWith(p));
    if (o && o[1] !== name) delete childEnv[k];
  }
  const child = spawn("sh", [join(APP, "deploy/bin/qm-run.sh"), name], { env: childEnv, stdio: ["ignore", "pipe", "pipe"] });
  prefixLines(child.stdout, name, process.stdout);
  prefixLines(child.stderr, name, process.stderr);
  Object.assign(state, { child, startedAt: Date.now() });
  kids.set(name, state);
  log("info", "started", { service: name, pid: child.pid, restarts: state.restarts });
  child.on("exit", (code, signal) => {
    if (stopping) return;
    const ranMs = Date.now() - state.startedAt;
    if (ranMs > 60_000) state.backoff = 1000; // it was healthy for a while: restart quickly
    log("warn", "exited; restarting", { service: name, code, signal, ranSeconds: Math.round(ranMs / 1000), inSeconds: state.backoff / 1000 });
    state.restarts += 1;
    state.timer = setTimeout(() => start(name, env), state.backoff);
    state.backoff = Math.min(state.backoff * 2, 60_000);
  });
}

async function waitHealthy(names, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const rs = await Promise.all(names.map(probe));
    if (rs.every((r) => r.ok)) return true;
    if (Date.now() > deadline) return false;
    await new Promise((r) => setTimeout(r, 1000));
  }
}

async function superviseAll(env) {
  const started = new Set();
  const pending = [...SPAWN];
  while (pending.length && !stopping) {
    const ready = pending.filter((n) => SERVICES[n].after.every((d) => !SPAWN.includes(d) || started.has(d)));
    if (!ready.length) throw new Error(`dependency cycle among ${pending.join(", ")}`);
    for (const n of ready) {
      start(n, env);
      started.add(n);
      pending.splice(pending.indexOf(n), 1);
    }
    // the next wave waits for this one to answer /health (or 120 s, then starts anyway and keeps restarting)
    const ok = await waitHealthy(ready, 120_000);
    if (!ok) log("warn", "starting the next services before these are healthy", { services: ready.filter((n) => !probes.get(n)?.ok) });
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Edge proxy
// ---------------------------------------------------------------------------------------------------------------
const ORIGINS = (process.env.QM_CORS_ORIGINS ?? "").split(",").map((s) => s.trim().replace(/\/$/, "")).filter(Boolean);
const EXPOSE = ["PAYMENT-REQUIRED", "PAYMENT-RESPONSE", "X-PAYMENT-RESPONSE"];
const allowOrigin = (origin) => (origin && (ORIGINS.includes("*") || ORIGINS.includes(origin)) ? origin : null);
const HOP = new Set(["connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade", "te", "trailer"]);

const ROUTES = [
  { prefix: "/api", service: "gateway", strip: false },
  { prefix: "/vendors", service: "vendors", strip: true },
  { prefix: "/facilitator", service: "facilitator", strip: true },
  ...(SOAK_ENABLED ? [{ prefix: "/soak", service: "soak", strip: true }] : []),
];

function sendJson(res, status, body, extra = {}) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra });
  res.end(JSON.stringify(body));
}

function corsHeaders(origin) {
  return origin ? { "access-control-allow-origin": origin, vary: "Origin" } : {};
}

async function healthz(res, cors) {
  const entries = await Promise.all(WATCH.map(async (n) => [n, await healthOf(n)]));
  const services = Object.fromEntries(entries.map(([n, p]) => [n, { ok: p.ok, status: p.status, ms: p.ms, restarts: kids.get(n)?.restarts ?? null }]));
  const ok = entries.every(([, p]) => p.ok);
  sendJson(res, ok ? 200 : 503, { ok, chainId: Number(CHAIN), uptimeSeconds: Math.round(process.uptime()), services }, cors);
}

function proxy(req, res, route, cors) {
  const base = new URL(upstream(route.service));
  let path = route.strip ? req.url.slice(route.prefix.length) : req.url;
  if (!path.startsWith("/")) path = `/${path}`; // "/vendors" or "/vendors?x" → "/" or "/?x"
  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) if (!HOP.has(k)) headers[k] = v;
  const fwdFor = req.headers["x-forwarded-for"];
  const peer = req.socket.remoteAddress ?? "";
  headers["x-forwarded-for"] = fwdFor ? `${fwdFor}, ${peer}` : peer;
  headers["x-forwarded-proto"] = req.headers["x-forwarded-proto"] ?? "http";
  headers["x-forwarded-host"] = req.headers["x-forwarded-host"] ?? req.headers.host ?? "";
  headers["x-forwarded-prefix"] = route.strip ? route.prefix : "";
  headers.host = base.host;
  const up = http.request(
    { hostname: base.hostname, port: base.port || 80, method: req.method, path, headers, maxHeaderSize: MAX_HEADER_BYTES },
    (ur) => {
      const out = {};
      for (const [k, v] of Object.entries(ur.headers)) if (!HOP.has(k)) out[k] = v;
      if (cors["access-control-allow-origin"]) {
        out["access-control-allow-origin"] = cors["access-control-allow-origin"];
        out.vary = out.vary ? `${out.vary}, Origin` : "Origin";
        const cur = String(out["access-control-expose-headers"] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
        for (const e of EXPOSE) if (!cur.some((c) => c.toLowerCase() === e.toLowerCase())) cur.push(e);
        out["access-control-expose-headers"] = cur.join(", ");
      } else {
        delete out["access-control-allow-origin"]; // only the edge decides which browser origins may read responses
      }
      res.writeHead(ur.statusCode ?? 502, out);
      ur.pipe(res);
    },
  );
  up.setTimeout(0); // streams (SSE) may stay open for long; only the wait for the first byte is bounded below
  // No answer at all within 3 minutes (longer than any route's own transaction wait): give up with the 502 below.
  const firstByte = setTimeout(() => up.destroy(new Error("upstream didn't answer")), 180_000);
  up.on("response", () => clearTimeout(firstByte));
  up.on("error", () => {
    clearTimeout(firstByte);
    if (!res.headersSent) sendJson(res, 502, { error: `The ${route.service} service isn't answering right now. Nothing was charged by this request; try again in a moment.` }, cors);
    else res.destroy();
  });
  req.on("aborted", () => up.destroy());
  // The browser went away (closed tab, abandoned event stream): close the upstream too instead of leaking it.
  res.on("close", () => {
    clearTimeout(firstByte);
    if (!res.writableFinished) up.destroy();
  });
  req.pipe(up);
}

function edge() {
  const server = http.createServer({ maxHeaderSize: MAX_HEADER_BYTES }, (req, res) => {
    const origin = allowOrigin(req.headers.origin);
    const cors = corsHeaders(origin);
    const url = req.url ?? "/";
    const pathOnly = url.split("?")[0];
    if (req.method === "OPTIONS" && req.headers["access-control-request-method"]) {
      if (!origin) return sendJson(res, 403, { error: "This origin isn't allowed to call the Quartermaster API." });
      res.writeHead(204, {
        ...cors,
        "access-control-allow-methods": "GET, POST, OPTIONS",
        "access-control-allow-headers": req.headers["access-control-request-headers"] ?? "content-type",
        "access-control-max-age": "600",
      });
      return res.end();
    }
    if (pathOnly === "/livez") return sendJson(res, 200, { ok: true }, cors);
    if (pathOnly === "/healthz") return void healthz(res, cors);
    const route = ROUTES.find((r) => pathOnly === r.prefix || pathOnly.startsWith(`${r.prefix}/`));
    if (route) return proxy(req, res, route, cors);
    if (pathOnly === "/" && process.env.QM_ROOT_REDIRECT) {
      res.writeHead(302, { location: process.env.QM_ROOT_REDIRECT });
      return res.end();
    }
    if (pathOnly === "/") return sendJson(res, 200, { service: "quartermaster", routes: ["/api/*", "/vendors/*", "/facilitator/*", "/healthz"] }, cors);
    sendJson(res, 404, { error: "Not found. Routes: /api/*, /vendors/*, /facilitator/*, /healthz." }, cors);
  });
  server.requestTimeout = 0; // SSE (/api/runs/:id/events) stays open
  server.headersTimeout = 30_000;
  server.keepAliveTimeout = 65_000;
  server.listen(EDGE_PORT, EDGE_HOST, () => log("info", "edge up", { url: `http://${EDGE_HOST}:${EDGE_PORT}`, spawn: SPAWN, watch: WATCH, corsOrigins: ORIGINS }));
  return server;
}

// ---------------------------------------------------------------------------------------------------------------
const env = materializeSecrets();
seedDataFiles();
dropPrivileges();
const server = edge();
superviseAll(env).catch((e) => {
  log("error", "supervisor failed", { err: e instanceof Error ? e.message : String(e) });
  process.exit(1);
});

function shutdown(sig) {
  if (stopping) return;
  stopping = true;
  log("info", "stopping", { signal: sig });
  server.close();
  for (const s of kids.values()) {
    clearTimeout(s.timer);
    s.child?.kill("SIGTERM");
  }
  const force = setTimeout(() => {
    for (const s of kids.values()) s.child?.kill("SIGKILL");
    process.exit(0);
  }, 20_000);
  force.unref();
  const wait = () => ([...kids.values()].every((s) => !s.child || s.child.exitCode !== null || s.child.signalCode !== null) ? process.exit(0) : setTimeout(wait, 200));
  wait();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
