#!/usr/bin/env node
/**
 * Screenshots of the console screens (overview, tree, approvals, receipts, alerts) at 1280 and 390 px, in the live
 * state plus the ?state=loading|empty|error|stale previews, with a few interactions (open a budget, open a receipt,
 * open a kill dialog). Flags horizontal overflow and console errors. Headless Chrome/Edge over CDP; no dependencies.
 *
 *   node dev/screens-console.mjs [baseUrl=http://127.0.0.1:3047] [outDir=dev/screenshots/screens]
 *   env: ONLY=tree,receipts  THEME=light
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const BASE = (process.argv[2] ?? "http://127.0.0.1:3047").replace(/\/+$/, "");
const OUT = resolve(process.argv[3] ?? "dev/screenshots/screens");
const ONLY = process.env.ONLY ? process.env.ONLY.split(",") : null;
const THEME = process.env.THEME ?? "dark";
const PORT = 9800 + Math.floor(Math.random() * 150);
const browserPath = [process.env.BROWSER, "C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "/usr/bin/google-chrome"].filter(Boolean).find((p) => existsSync(p));
if (!browserPath) throw new Error("No Chrome or Edge found; set BROWSER.");
mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const proc = spawn(browserPath, ["--headless=new", `--remote-debugging-port=${PORT}`, `--user-data-dir=${mkdtempSync(join(tmpdir(), "qm-screens-"))}`, "--window-size=1280,800", "--no-first-run", "--disable-extensions", "about:blank"], { stdio: "ignore" });

let ws;
let id = 0;
const pending = new Map();
const errors = [];
const send = (method, params = {}) => {
  const m = ++id;
  ws.send(JSON.stringify({ id: m, method, params }));
  return new Promise((res, rej) => pending.set(m, { res, rej }));
};
const evaluate = async (expr) => {
  const r = await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
  return r.result.value;
};
const waitFor = async (expr, ms = 60_000) => {
  const until = Date.now() + ms;
  for (;;) {
    if (await evaluate(expr).catch(() => false)) return true;
    if (Date.now() > until) return false;
    await sleep(150);
  }
};
const click = (sel) => evaluate(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e || e.disabled) return false; e.click(); return true; })()`);

async function shot(name) {
  const r = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
  writeFileSync(join(OUT, `${name}.png`), Buffer.from(r.data, "base64"));
}
async function visit(path, width, height) {
  await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 600 });
  await send("Page.navigate", { url: `${BASE}${path}` });
  await waitFor(`document.readyState === "complete" && !!document.querySelector("h1")`, 90_000);
  await evaluate(`(() => { try { localStorage.setItem("qm:theme", ${JSON.stringify(THEME)}); document.documentElement.dataset.theme = ${JSON.stringify(THEME)}; } catch {} return true; })()`);
}
const overflow = () => evaluate(`(() => { const w = document.documentElement.clientWidth; const bad = [...document.querySelectorAll("body *")].filter((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.right > w + 1; }).slice(0, 4).map((e) => e.tagName.toLowerCase() + "." + [...e.classList].join(".") + " → " + Math.round(e.getBoundingClientRect().right)); return document.documentElement.scrollWidth > w ? { scrollWidth: document.documentElement.scrollWidth, width: w, bad } : null; })()`);

const report = [];
async function capture(name, path, w, h, after) {
  if (ONLY && !ONLY.some((o) => name.startsWith(o))) return;
  await visit(path, w, h);
  await sleep(1_800);
  if (after) await after();
  await sleep(700);
  const of = await overflow();
  report.push({ name, overflow: of });
  await shot(`console-${name}-${w}${THEME === "light" ? "-light" : ""}`);
}

try {
  let list;
  for (let i = 0; i < 60; i++) {
    try {
      list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      if (list.some((t) => t.type === "page")) break;
    } catch {}
    await sleep(200);
  }
  ws = new WebSocket(list.find((t) => t.type === "page").webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (d.id && pending.has(d.id)) {
      const p = pending.get(d.id);
      pending.delete(d.id);
      d.error ? p.rej(new Error(d.error.message)) : p.res(d.result);
    } else if (d.method === "Runtime.exceptionThrown") errors.push(d.params.exceptionDetails?.exception?.description?.split("\n")[0] ?? "exception");
    else if (d.method === "Runtime.consoleAPICalled" && d.params.type === "error") errors.push(d.params.args.map((a) => a.value ?? a.description ?? "").join(" ").slice(0, 300));
  };
  await send("Page.enable");
  await send("Runtime.enable");

  for (const [w, h] of [[1280, 800], [390, 844]]) {
    await capture("overview", "/console", w, h);
    await capture("tree", "/console/tree", w, h, async () => {
      await waitFor(`!!document.querySelector(".qm-drawer")`, 20_000);
    });
    await capture("tree-select", "/console/tree", w, h, async () => {
      await waitFor(`document.querySelectorAll("button.qm-node").length > 1`, 20_000);
      await evaluate(`(() => { const b = document.querySelectorAll("button.qm-node"); b[1]?.click(); return true; })()`);
    });
    await capture("approvals", "/console/approvals", w, h);
    await capture("approvals-reject", "/console/approvals", w, h, async () => {
      await waitFor(`[...document.querySelectorAll(".qm-approval button")].some((b) => b.textContent.trim() === "Reject")`, 20_000);
      await evaluate(`(() => { [...document.querySelectorAll(".qm-approval button")].find((b) => b.textContent.trim() === "Reject")?.click(); return true; })()`);
    });
    await capture("receipts", "/console/receipts", w, h);
    await capture("receipts-open", "/console/receipts", w, h, async () => {
      await waitFor(`document.querySelectorAll("button.qm-rrow-who").length > 0`, 20_000);
      await evaluate(`(() => { const btns = [...document.querySelectorAll("button.qm-rrow-who")]; (btns.find((b) => b.textContent.includes("WebResearch")) ?? btns[0]).click(); return true; })()`);
      await waitFor(`!!document.querySelector(".qm-lineage .qm-lineage-sig")`, 20_000);
      await sleep(800);
    });
    await capture("alerts", "/console/alerts", w, h);
    await capture("alerts-kill", "/console/alerts", w, h, async () => {
      await waitFor(`!!document.querySelector(".qm-killcard .qm-kill-btn:not([disabled])")`, 20_000);
      await click(".qm-killcard .qm-kill-btn");
    });
    for (const st of ["loading", "empty", "error", "stale"]) {
      if (w !== 390 && st === "stale") continue;
      for (const [n, p] of [["overview", "/console"], ["tree", "/console/tree"], ["approvals", "/console/approvals"], ["receipts", "/console/receipts"], ["alerts", "/console/alerts"]]) {
        if (st !== "error" && st !== "empty" && n !== "overview" && n !== "receipts") continue;
        await capture(`${n}-${st}`, `${p}?state=${st}`, w, h);
      }
    }
  }
  console.log(JSON.stringify({ base: BASE, out: OUT, overflow: report.filter((r) => r.overflow), errors: [...new Set(errors)].slice(0, 20), shots: report.length }, null, 2));
} catch (e) {
  console.error(e);
  process.exitCode = 1;
} finally {
  ws?.close();
  proc.kill();
}
