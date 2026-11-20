#!/usr/bin/env node
/**
 * qm-mcp: the Quartermaster MCP server.
 *
 *   tsx src/main.ts --config <file> [--dry-run]                    stdio (Claude Desktop / Claude Code)
 *   tsx src/main.ts --config <file> --http [--port N] [--host H]   Streamable HTTP at http://H:N/mcp
 *
 * The config path can also come from QM_MCP_CONFIG, and QM_MCP_DRY_RUN=1 forces dry-run. stdout carries the MCP
 * protocol on stdio, so every log line goes to stderr.
 */
import { randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { ConfigError, loadConfig, type McpConfig } from "./config";
import { tusd } from "./format";
import { createRuntime, type Runtime } from "./runtime";
import { createQmServer } from "./server";
import { Session } from "./session";

const log = (...a: unknown[]) => console.error("[qm-mcp]", ...a);

function args(argv: string[]) {
  const out: { config?: string; http: boolean; port?: number; host?: string; dryRun: boolean } = { http: false, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--config") out.config = argv[++i];
    else if (a === "--http") out.http = true;
    else if (a === "--port") out.port = Number(argv[++i]);
    else if (a === "--host") out.host = argv[++i];
    else if (a === "--dry-run") out.dryRun = true;
    else if (a === "--help" || a === "-h") {
      console.error("usage: qm-mcp --config <file> [--dry-run] [--http [--port N] [--host H]]");
      process.exit(0);
    } else throw new ConfigError(`Unknown argument ${a}. Try --help.`);
  }
  return out;
}

async function main() {
  const a = args(process.argv.slice(2));
  const path = a.config ?? process.env.QM_MCP_CONFIG;
  if (!path) throw new ConfigError("No config file: pass --config <file> or set QM_MCP_CONFIG.");
  const cfg: McpConfig = loadConfig(path);
  if (a.dryRun || process.env.QM_MCP_DRY_RUN === "1") cfg.dryRun = true;
  const rt = await createRuntime(cfg);
  log(
    `agent ${cfg.agentName} ${rt.signer.address} on eip155:${rt.ctx.chainId}; ${rt.chain.length}-link chain; ` +
      `session limit ${tusd(new Session(cfg).cap)}${cfg.dryRun ? "; DRY RUN" : ""}`,
  );
  for (const n of rt.notes) log(n);
  if (a.http) return serveHttp(rt, a.host ?? cfg.http?.host ?? "127.0.0.1", a.port ?? cfg.http?.port ?? 8790);
  const server = createQmServer(rt, new Session(cfg, "stdio"));
  await server.connect(new StdioServerTransport());
  log("ready on stdio");
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 1_000_000) throw new Error("request body too large");
    chunks.push(c as Buffer);
  }
  const s = Buffer.concat(chunks).toString("utf8");
  return s ? JSON.parse(s) : undefined;
}

function serveHttp(rt: Runtime, host: string, port: number) {
  const tokenEnv = rt.cfg.http?.tokenEnv;
  const token = tokenEnv ? process.env[tokenEnv] : undefined;
  if (tokenEnv && !token) throw new ConfigError(`http.tokenEnv names ${tokenEnv}, but it isn't set.`);
  if (!token && host !== "127.0.0.1" && host !== "localhost" && host !== "::1")
    throw new ConfigError("Refusing to serve on a non-loopback host without a bearer token (set http.tokenEnv).");
  const maxSessions = rt.cfg.http?.maxSessions ?? 8;
  const sessions = new Map<string, StreamableHTTPServerTransport>();
  const authorised = (req: IncomingMessage) => {
    if (!token) return true;
    const got = Buffer.from(String(req.headers.authorization ?? ""));
    const want = Buffer.from(`Bearer ${token}`);
    return got.length === want.length && timingSafeEqual(got, want);
  };
  const http = createServer(async (req, res) => {
    const fail = (code: number, message: string) => {
      if (res.headersSent) return res.end();
      res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }));
    };
    try {
      const path = new URL(req.url ?? "/", "http://x").pathname;
      if (path === "/health") return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, sessions: sessions.size }));
      if (path !== "/mcp") return fail(404, "Not found: the MCP endpoint is /mcp.");
      if (!authorised(req)) return fail(401, "Missing or wrong bearer token.");
      const sid = req.headers["mcp-session-id"];
      const existing = typeof sid === "string" ? sessions.get(sid) : undefined;
      if (existing) return void (await existing.handleRequest(req, res, req.method === "POST" ? await readJson(req) : undefined));
      if (req.method !== "POST") return fail(400, "No such session: start one with an initialize request.");
      const body = await readJson(req);
      if (!isInitializeRequest(body)) return fail(400, "No valid session id: start with an initialize request.");
      if (sessions.size >= maxSessions) return fail(503, `Too many open sessions (limit ${maxSessions}).`);
      const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        enableDnsRebindingProtection: true,
        allowedHosts: [`${host}:${port}`, `localhost:${port}`, `127.0.0.1:${port}`],
        onsessioninitialized: (id) => {
          sessions.set(id, transport);
          log(`http session ${id} opened`);
        },
        onsessionclosed: (id) => {
          sessions.delete(id);
        },
      });
      transport.onclose = () => {
        if (transport.sessionId) sessions.delete(transport.sessionId);
      };
      const server = createQmServer(rt, new Session(rt.cfg, `http-${randomUUID().slice(0, 8)}`));
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (e) {
      log("http error:", (e as Error).message);
      fail(400, (e as Error).message.includes("JSON") ? "The request body isn't valid JSON." : "The request couldn't be handled.");
    }
  });
  http.listen(port, host, () => log(`ready on http://${host}:${port}/mcp`));
}

main().catch((e) => {
  log(e instanceof ConfigError ? e.message : `startup failed: ${(e as Error).message}`);
  process.exit(1);
});
