/** Minimal node:http adapter for a fetch-style handler (GET-only API, so request bodies are ignored). */
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";

export function serveFetch(handler: (req: Request) => Promise<Response>, port: number, host = "127.0.0.1"): Promise<{ server: Server; url: string }> {
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
      const url = `http://${req.headers.host ?? `${host}:${port}`}${req.url ?? "/"}`;
      const response = await handler(new Request(url, { method: req.method ?? "GET", headers }));
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "internal error" }));
    }
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      const a = server.address() as AddressInfo;
      resolve({ server, url: `http://${host}:${a.port}` });
    });
  });
}
