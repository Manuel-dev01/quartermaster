#!/usr/bin/env node
/**
 * G4 timing in a real browser (headless Chrome/Edge over the DevTools protocol; no npm dependencies; Node 22).
 * A first-time visitor: open the landing page → "Try it" → Start → Pay → settled, then the three break-it attempts.
 * Prints the timings as JSON and saves screenshots.
 *
 *   node dev/g4-timing.mjs [baseUrl=http://127.0.0.1:3021] [outDir=dev/screenshots]
 *   env: BROWSER=<path to chrome/msedge>, WIDTH=390 HEIGHT=844 (phone), READ_MS=0 (pause before each click, to model reading)
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const BASE = (process.argv[2] ?? "http://127.0.0.1:3021").replace(/\/+$/, "");
const OUT = resolve(process.argv[3] ?? "dev/screenshots");
const WIDTH = Number(process.env.WIDTH ?? 390);
const HEIGHT = Number(process.env.HEIGHT ?? 844);
const READ_MS = Number(process.env.READ_MS ?? 0);
const PORT = 9300 + Math.floor(Math.random() * 500);
const candidates = [
  process.env.BROWSER,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
].filter(Boolean);
const browserPath = candidates.find((p) => existsSync(p));
if (!browserPath) throw new Error("No Chrome or Edge found; set BROWSER.");
mkdirSync(OUT, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const profile = mkdtempSync(join(tmpdir(), "qm-g4-"));
const proc = spawn(browserPath, ["--headless=new", `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, `--window-size=${WIDTH},${HEIGHT}`, "--no-first-run", "--disable-extensions", "about:blank"], { stdio: "ignore" });

let ws;
let id = 0;
const pending = new Map();
function send(method, params = {}) {
  const msgId = ++id;
  ws.send(JSON.stringify({ id: msgId, method, params }));
  return new Promise((res, rej) => pending.set(msgId, { res, rej }));
}
async function evaluate(expr) {
  const r = await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(`page error: ${r.exceptionDetails.text} ${r.exceptionDetails.exception?.description ?? ""}`);
  return r.result.value;
}
async function waitFor(expr, timeoutMs = 120_000, label = expr) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const v = await evaluate(expr).catch(() => undefined);
    if (v) return v;
    if (Date.now() > until) throw new Error(`timed out waiting for ${label}`);
    await sleep(100);
  }
}
async function shot(name) {
  const r = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
  writeFileSync(join(OUT, `${name}.png`), Buffer.from(r.data, "base64"));
}
const click = (sel) => evaluate(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e || e.disabled) return false; e.click(); return true; })()`);

try {
  let list;
  for (let i = 0; i < 50; i++) {
    try {
      list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      if (list.some((t) => t.type === "page")) break;
    } catch {}
    await sleep(200);
  }
  const page = list.find((t) => t.type === "page");
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (d.id && pending.has(d.id)) {
      const p = pending.get(d.id);
      pending.delete(d.id);
      d.error ? p.rej(new Error(d.error.message)) : p.res(d.result);
    }
  };
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: WIDTH, height: HEIGHT, deviceScaleFactor: 1, mobile: WIDTH < 600 });

  const t = {};
  const tNav = Date.now();
  await send("Page.navigate", { url: `${BASE}/` });
  await waitFor(`document.readyState === "complete" && !!document.querySelector('a[href="/try"]')`, 60_000, "landing");
  t.landingLoadedMs = Date.now() - tNav;
  t.navigation = await evaluate(`(() => { const n = performance.getEntriesByType("navigation")[0]; return n ? { ttfbMs: Math.round(n.responseStart), domContentLoadedMs: Math.round(n.domContentLoadedEventEnd), loadMs: Math.round(n.loadEventEnd), transferBytes: n.transferSize } : null })()`);
  t.jsBytes = await evaluate(`performance.getEntriesByType("resource").filter(r => r.initiatorType === "script").reduce((a, r) => a + (r.transferSize || 0), 0)`);
  await shot("01-landing");
  await sleep(READ_MS);
  await evaluate(`[...document.querySelectorAll('main a[href="/try"]')][0].click()`);
  await waitFor(`!!document.querySelector('[data-testid=start]')`, 60_000, "try page");
  await shot("02-try");
  await sleep(READ_MS);
  const tStart = Date.now();
  await click("[data-testid=start]");
  await waitFor(`document.querySelector('[data-testid=sandbox]')?.dataset.phase === "ready"`, 60_000, "session ready");
  t.startToReadyMs = Date.now() - tStart;
  await shot("03-session");
  await sleep(READ_MS);
  const tPay = Date.now();
  await click("[data-testid=pay]");
  await waitFor(`["settled","failed"].includes(document.querySelector('[data-testid=payment]')?.dataset.status)`, 120_000, "payment");
  t.payClickToSettledMs = Date.now() - tPay;
  t.paymentStatus = await evaluate(`document.querySelector('[data-testid=payment]').dataset.status`);
  t.app = await evaluate(`(() => { const e = document.querySelector('[data-testid=timing]'); return e ? { clickToSettledMs: Number(e.dataset.clickMs), pageToSettledMs: Number(e.dataset.pageMs) } : null })()`);
  t.wallClockLandingToSettledMs = Date.now() - tNav;
  await shot("04-paid");
  t.attacks = {};
  for (const k of ["unverified-payee", "over-cap", "replay"]) {
    const t0 = Date.now();
    await click(`[data-testid=attack-${k}] button`);
    await waitFor(`!["idle","running"].includes(document.querySelector('[data-testid=attack-${k}]')?.dataset.status)`, 60_000, k);
    t.attacks[k] = { status: await evaluate(`document.querySelector('[data-testid=attack-${k}]').dataset.status`), ms: Date.now() - t0, text: await evaluate(`document.querySelector('[data-testid=attack-${k}] p')?.textContent ?? ""`) };
  }
  await shot("05-break-it");
  for (const [path, name] of [["/console", "06-console"], ["/console/tree", "07-tree"], ["/console/receipts", "08-receipts"], ["/console/redteam", "09-redteam"], ["/console/policy", "10-policy"]]) {
    await send("Page.navigate", { url: `${BASE}${path}` });
    await waitFor(`document.readyState === "complete"`, 30_000, path);
    await sleep(1_500);
    await shot(name);
  }
  t.viewport = `${WIDTH}x${HEIGHT}`;
  t.base = BASE;
  console.log(JSON.stringify(t, null, 2));
} finally {
  try {
    ws?.close();
  } catch {}
  proc.kill();
}
