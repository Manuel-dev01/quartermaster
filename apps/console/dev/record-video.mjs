#!/usr/bin/env node
/**
 * Records the demo video's screen takes from the hosted console, one MP4 per section of docs/demo/VIDEO_SCRIPT.md.
 * Headless Chrome over the DevTools protocol (no npm dependencies; Node 22). The page is 1536×864 CSS px at 1.25×, so
 * every frame is 1920×1080 and text reads like a 125% browser zoom. A drawn cursor follows eased mouse moves, clicks
 * show a ripple, scrolls are eased, and frames come from Page.startScreencast with their own timestamps, so the MP4s
 * keep real time (the live Try-it take really takes as long as it looks).
 *
 *   node dev/record-video.mjs [outDir=../../tmp/video] [baseUrl=https://quartermaster-console.vercel.app]
 *   env: ONLY=hook,tryit (clip names)  FFMPEG=<path to ffmpeg with libx264>  BROWSER=<chrome>  LIVE=1 (also record
 *        "Run it live" on /story: real DeepSeek calls and about 0.07 tUSD8 of testnet spend)
 *
 * Each clip writes <name>.mp4 and <name>.json (markers: seconds into the clip where each action starts), which the
 * edit notes (docs/demo/EDIT.md) use for cut points.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const OUT = resolve(process.argv[2] ?? "../../tmp/video");
const BASE = (process.argv[3] ?? "https://quartermaster-console.vercel.app").replace(/\/+$/, "");
const ONLY = process.env.ONLY ? process.env.ONLY.split(",") : null;
const EXPLORER = "https://explorer-test.qday.info";
const TX_BLOCKED = "0x84a76908e69dea49fb439d1b6da9bff50244042c7bf58ce13ab491d74c936e19";
const TX_FREEZE = "0x89a799f7b029d3143c75b6d586d74d26dbbd46fc245cc919663e636acf3f92bb";
const W = 1536;
const H = 864;
const SCALE = 1.25;
const FFMPEG = process.env.FFMPEG;
if (!FFMPEG || !existsSync(FFMPEG)) throw new Error("Set FFMPEG to an ffmpeg build with libx264.");
const browserPath = [process.env.BROWSER, "C:/Program Files/Google/Chrome/Application/chrome.exe", "/usr/bin/google-chrome"].filter(Boolean).find((p) => existsSync(p));
if (!browserPath) throw new Error("No Chrome found; set BROWSER.");
mkdirSync(OUT, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PORT = 9500 + Math.floor(Math.random() * 300);
const proc = spawn(
  browserPath,
  ["--headless=new", `--remote-debugging-port=${PORT}`, `--user-data-dir=${mkdtempSync(join(tmpdir(), "qm-rec-"))}`, `--window-size=${W},${H}`, "--hide-scrollbars", "--no-first-run", "--disable-extensions", "--force-color-profile=srgb", "about:blank"],
  { stdio: "ignore" },
);

// ── DevTools plumbing ────────────────────────────────────────────────────────────────────────────────────────────
let ws;
let id = 0;
const pending = new Map();
let onFrame = null;
const send = (method, params = {}) => {
  const msgId = ++id;
  ws.send(JSON.stringify({ id: msgId, method, params }));
  return new Promise((res, rej) => pending.set(msgId, { res, rej }));
};
async function evaluate(expr) {
  const r = await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(`page error: ${r.exceptionDetails.text} ${r.exceptionDetails.exception?.description ?? ""}`);
  return r.result.value;
}
async function waitFor(expr, timeoutMs = 60_000, label = expr) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const v = await evaluate(expr).catch(() => undefined);
    if (v) return v;
    if (Date.now() > until) throw new Error(`timed out waiting for ${label}`);
    await sleep(150);
  }
}

// ── The drawn cursor, eased scrolls (installed in every document) ───────────────────────────────────────────────
const PAGE_KIT = `(() => {
  if (window.__qm) return;
  const st = { x: ${Math.round(W * 0.82)}, y: ${Math.round(H * 0.78)} };
  try { const s = JSON.parse(sessionStorage.getItem("__qmc") || "null"); if (s) Object.assign(st, s); } catch {}
  let el;
  const place = () => { if (el) el.style.transform = "translate(" + st.x + "px," + st.y + "px)"; };
  const mount = () => {
    if (el || !document.documentElement) return;
    el = document.createElement("div");
    el.setAttribute("aria-hidden", "true");
    el.innerHTML = '<svg width="24" height="24" viewBox="0 0 24 24"><path d="M3.5 2.2 L3.5 19.2 L8.1 15 L11.1 21.8 L14 20.5 L11.1 13.9 L17.4 13.9 Z" fill="#fff" stroke="#0b0d10" stroke-width="1.3" stroke-linejoin="round"/></svg>';
    Object.assign(el.style, { position: "fixed", left: "0", top: "0", width: "24px", height: "24px", margin: "-3px 0 0 -4px", zIndex: "2147483647", pointerEvents: "none", filter: "drop-shadow(0 2px 3px rgba(0,0,0,.5))" });
    document.documentElement.appendChild(el);
    place();
    const css = document.createElement("style");
    css.textContent = "@keyframes __qmr{from{transform:translate(-50%,-50%) scale(.3);opacity:.9}to{transform:translate(-50%,-50%) scale(1);opacity:0}} html{scroll-behavior:auto !important} ::-webkit-scrollbar{display:none}";
    document.documentElement.appendChild(css);
  };
  addEventListener("mousemove", (e) => { st.x = e.clientX; st.y = e.clientY; place(); try { sessionStorage.setItem("__qmc", JSON.stringify(st)); } catch {} }, true);
  addEventListener("mousedown", (e) => {
    const r = document.createElement("div");
    Object.assign(r.style, { position: "fixed", left: e.clientX + "px", top: e.clientY + "px", width: "46px", height: "46px", borderRadius: "50%", border: "2px solid rgba(255,255,255,.85)", background: "rgba(255,255,255,.12)", zIndex: "2147483646", pointerEvents: "none", animation: "__qmr .55s ease-out forwards" });
    document.documentElement.appendChild(r);
    setTimeout(() => r.remove(), 700);
  }, true);
  const ease = (p) => (p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2);
  window.__qm = {
    pos: () => st,
    show: (on) => { mount(); if (el) el.style.opacity = on ? "1" : "0"; return true; },
    scrollTo: (y, ms) => new Promise((res) => {
      const el = document.scrollingElement || document.documentElement;
      const s = el.scrollTop, to = Math.max(0, Math.min(y, el.scrollHeight - innerHeight)), d = to - s, t0 = performance.now();
      if (Math.abs(d) < 1) return res(s);
      const f = (t) => { const p = Math.min(1, (t - t0) / ms); el.scrollTop = s + d * ease(p); p < 1 ? requestAnimationFrame(f) : res(to); };
      requestAnimationFrame(f);
    }),
    // centre of the first visible element matching sel (optionally whose text matches re), in viewport CSS px
    box: (sel, re) => {
      const rx = re ? new RegExp(re, "i") : null;
      for (const e of document.querySelectorAll(sel)) {
        if (rx && !rx.test(e.textContent || "")) continue;
        const b = e.getBoundingClientRect();
        if (b.width && b.height && getComputedStyle(e).visibility !== "hidden") return { x: b.x + b.width / 2, y: b.y + b.height / 2, top: b.top + scrollY, h: b.height, w: b.width };
      }
      return null;
    },
  };
  if (document.documentElement) mount(); else addEventListener("DOMContentLoaded", mount);
  addEventListener("DOMContentLoaded", mount);
})();`;

let mouse = { x: Math.round(W * 0.82), y: Math.round(H * 0.78) };
const ease = (p) => (p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2);
async function moveTo(x, y, ms = 750) {
  const from = { ...mouse };
  const steps = Math.max(2, Math.round(ms / 16));
  for (let i = 1; i <= steps; i++) {
    const p = ease(i / steps);
    mouse = { x: from.x + (x - from.x) * p, y: from.y + (y - from.y) * p };
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: mouse.x, y: mouse.y });
    await sleep(16);
  }
}
async function box(sel, re, timeoutMs = 20_000) {
  return waitFor(`window.__qm && __qm.box(${JSON.stringify(sel)}, ${JSON.stringify(re ?? null)})`, timeoutMs, `${sel} ${re ?? ""}`);
}
/** Scroll el into the middle band if needed, then glide to it. */
async function hover(sel, re, { ms = 800, settle = 300 } = {}) {
  let b = await box(sel, re);
  if (b.y < 90 || b.y > H - 90) {
    await evaluate(`__qm.scrollTo(${Math.round(b.top - H * 0.45)}, 900)`);
    await sleep(200);
    b = await box(sel, re);
  }
  await moveTo(b.x + Math.min(0, 0), b.y, ms);
  await sleep(settle);
  return b;
}
async function click(sel, re, opts) {
  await hover(sel, re, opts);
  await send("Input.dispatchMouseEvent", { type: "mousePressed", x: mouse.x, y: mouse.y, button: "left", clickCount: 1 });
  await sleep(90);
  await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: mouse.x, y: mouse.y, button: "left", clickCount: 1 });
}
async function key(k) {
  const codes = { ArrowRight: 39, ArrowLeft: 37 };
  await send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: k, code: k, windowsVirtualKeyCode: codes[k] });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: k, code: k, windowsVirtualKeyCode: codes[k] });
}
const scrollTo = (y, ms = 1200) => evaluate(`__qm.scrollTo(${y}, ${ms})`);
async function open(url, ready = "true") {
  await send("Page.navigate", { url });
  await waitFor(`document.readyState === "complete" && (${ready})`, 60_000, url);
  await evaluate(`document.fonts.ready.then(() => true)`);
  await sleep(1_800);
  // put the drawn cursor where the real one is
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: mouse.x, y: mouse.y });
}

// ── Screencast → MP4 ─────────────────────────────────────────────────────────────────────────────────────────────
let clip = null;
async function record(name, fn) {
  const dir = join(OUT, `.frames-${name}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const frames = [];
  const markers = [];
  const t0 = Date.now();
  clip = { mark: (label) => markers.push({ t: +((Date.now() - t0) / 1000).toFixed(2), label }) };
  onFrame = (p) => {
    const f = join(dir, `${String(frames.length).padStart(5, "0")}.jpg`);
    writeFileSync(f, Buffer.from(p.data, "base64"));
    frames.push({ f, ts: p.metadata?.timestamp ?? Date.now() / 1000, wall: Date.now() / 1000 });
  };
  await send("Page.startScreencast", { format: "jpeg", quality: 92, maxWidth: W * SCALE, maxHeight: H * SCALE, everyNthFrame: 1 });
  let err = null;
  try {
    await fn();
  } catch (e) {
    err = e;
    console.error(`  ${name}: ${e.message}`);
  }
  await sleep(400);
  await send("Page.stopScreencast");
  const end = Date.now() / 1000;
  onFrame = null;
  if (!frames.length) throw new Error(`${name}: no frames`);
  let list = "ffconcat version 1.0\n";
  for (let i = 0; i < frames.length; i++) {
    const d = i + 1 < frames.length ? frames[i + 1].ts - frames[i].ts : end - frames[i].wall;
    list += `file '${frames[i].f.replace(/\\/g, "/")}'\nduration ${Math.max(0.001, d).toFixed(4)}\n`;
  }
  list += `file '${frames.at(-1).f.replace(/\\/g, "/")}'\n`;
  writeFileSync(join(dir, "list.txt"), list);
  const mp4 = join(OUT, `${name}.mp4`);
  const r = spawnSync(FFMPEG, ["-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", join(dir, "list.txt"), "-vf", `fps=30,scale=${W * SCALE}:${H * SCALE}:flags=lanczos:out_range=tv,format=yuv420p`, "-c:v", "libx264", "-preset", "slow", "-crf", "16", "-movflags", "+faststart", mp4], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`ffmpeg failed for ${name}: ${r.stderr}`);
  const secs = +(end - frames[0].wall).toFixed(1);
  writeFileSync(join(OUT, `${name}.json`), JSON.stringify({ name, seconds: secs, frames: frames.length, ok: !err, error: err?.message ?? null, markers }, null, 2));
  rmSync(dir, { recursive: true, force: true });
  console.log(`  ${name}.mp4  ${secs} s  ${frames.length} frames${err ? "  (ended early: " + err.message + ")" : ""}`);
}
const mark = (l) => clip?.mark(l);
const hold = (ms) => sleep(ms);

// ── The takes ────────────────────────────────────────────────────────────────────────────────────────────────────
const storyReady = `!!document.querySelector(".st-seg")`;
async function storyAt(n) {
  await open(`${BASE}/story`, storyReady);
  // beat 1 is index 0; step with the keyboard like a presenter
  await evaluate(`(document.activeElement && document.activeElement.blur && document.activeElement.blur(), true)`);
  for (let i = 0; i < 12; i++) await key("ArrowLeft");
  for (let i = 1; i < n; i++) await key("ArrowRight");
  await moveTo(W * 0.1, H * 0.62, 10);
  await sleep(1_200);
}
async function beat(label, ms) {
  mark(label);
  // glide to the beat's transaction link, if it shows one
  const tx = await evaluate(`(() => { const a = [...document.querySelectorAll('a[href*="/tx/0x"]')].find(e => { const b = e.getBoundingClientRect(); return b.width && b.y > 80 && b.y < innerHeight - 40; }); return !!a; })()`);
  await sleep(Math.min(2_500, ms / 3));
  if (tx) await hover('a[href*="/tx/0x"]', null, { ms: 1_000 });
  await sleep(ms - Math.min(2_500, ms / 3) - (tx ? 1_300 : 0));
}

const CLIPS = {
  // 0:00–0:40 Hook + Problem: hero, then an unhurried scroll down the landing page
  async hook() {
    await open(`${BASE}/`, `!!document.querySelector(".lp-hero h1")`);
    await moveTo(W * 0.6, H * 0.22, 10);
    await record("01-hook", async () => {
      mark("hero");
      await hold(4_000);
      await hover(".lp-hero h1", null, { ms: 1_600 });
      await hold(3_000);
      await hover(".lp-btn-primary", null, { ms: 1_200 });
      await hold(2_500);
      await moveTo(W * 0.9, H * 0.7, 1_000);
      mark("scroll");
      const total = await evaluate(`document.scrollingElement.scrollHeight - innerHeight`);
      const step = H * 0.8;
      for (let y = step; y < total + step; y += step) {
        await scrollTo(Math.min(y, total), 2_200);
        await hold(2_300);
      }
      mark("bottom");
      await hold(2_000);
    });
  },

  // 0:40–1:00 Setup: beats 1–2
  async setup() {
    await storyAt(1);
    await record("02-setup", async () => {
      await beat("beat 1 grant", 11_000);
      await key("ArrowRight");
      await beat("beat 2 delegate", 11_000);
    });
  },

  // 1:00–2:30 The run: beats 3–8
  async run() {
    await storyAt(3);
    await record("03-run", async () => {
      const ids = ["model", "approval", "web", "hire", "approved", "tpay"];
      for (let i = 0; i < ids.length; i++) {
        if (i) await key("ArrowRight");
        await beat(`beat ${i + 3} ${ids[i]}`, 13_500);
      }
    });
  },

  // 2:30–3:05 The attack: beats 9–10
  async attack() {
    await storyAt(9);
    await record("04-attack", async () => {
      await beat("beat 9 attack", 11_000);
      await key("ArrowRight");
      await beat("beat 10 blocked", 10_000);
    });
  },

  // … then the reverted transaction on the explorer
  async explorerBlocked() {
    await open(`${EXPLORER}/tx/${TX_BLOCKED}`, `/fail|revert|error/i.test(document.body.innerText)`);
    await sleep(2_500);
    await record("05-explorer-blocked", async () => {
      mark("tx page");
      await hold(2_000);
      await hover("*:not(:has(*))", "^\\s*(failed|error|reverted)", { ms: 1_200 }).catch(() => {});
      await hold(3_500);
      await hover("*:not(:has(*))", "revert|execution reverted|error", { ms: 1_000 }).catch(() => {});
      await hold(4_000);
      await scrollTo(H * 0.5, 1_800);
      await hold(3_000);
    });
  },

  // 3:05–3:20 Red-team lab (recorded run), slow scroll
  async redteam() {
    await open(`${BASE}/console/redteam`, `document.body.innerText.length > 500`);
    await sleep(1_500);
    await record("06-redteam", async () => {
      mark("lab");
      await hold(2_500);
      const total = await evaluate(`document.scrollingElement.scrollHeight - innerHeight`);
      // one slow pass down the seven blocked cases, a pause on each third of the list
      await hover("*:not(:has(*))", "of 7 blocked", { ms: 1_200 }).catch(() => {});
      await hold(3_000);
      for (const f of [0.4, 0.75, 1]) {
        await scrollTo(Math.round(total * f), 3_200);
        await hold(2_600);
      }
      await hold(1_500);
    });
  },

  // 3:20–3:40 Kill switch: beats 11–13, then the freeze tx
  async killswitch() {
    await storyAt(11);
    await record("07-killswitch", async () => {
      await beat("beat 11 lookout", 9_000);
      await key("ArrowRight");
      await beat("beat 12 freeze", 10_000);
      await key("ArrowRight");
      await beat("beat 13 ledger", 8_000);
    });
  },
  async explorerFreeze() {
    await open(`${EXPLORER}/tx/${TX_FREEZE}`, `/success/i.test(document.body.innerText)`);
    await sleep(2_500);
    await record("08-explorer-freeze", async () => {
      mark("tx page");
      await hold(1_500);
      await hover("*:not(:has(*))", "^\\s*success", { ms: 1_200 }).catch(() => {});
      await hold(5_000);
    });
  },

  // 3:40–4:00 Try it, live on Aevum: budget, one payment, the three break-it attempts
  async tryit() {
    await open(`${BASE}/try`, `!!document.querySelector("[data-testid=start]")`);
    await record("09-tryit", async () => {
      mark("try page");
      await hold(3_000);
      await click("[data-testid=start]", null, { ms: 1_100 });
      mark("get budget clicked");
      await waitFor(`document.querySelector("[data-testid=sandbox]")?.dataset.phase === "ready"`, 60_000, "sandbox ready");
      mark("budget ready");
      await hold(2_500);
      await hover("[data-testid=pay]", null, { ms: 1_000 });
      await hold(1_200);
      await click("[data-testid=pay]", null, { ms: 200, settle: 100 });
      mark("pay clicked");
      await moveTo(mouse.x + 40, mouse.y + 160, 900);
      await waitFor(`["settled","failed"].includes(document.querySelector("[data-testid=payment]")?.dataset.status)`, 120_000, "payment");
      mark(`payment ${await evaluate(`document.querySelector("[data-testid=payment]").dataset.status`)}`);
      await hold(1_000);
      await hover("[data-testid=payment]", null, { ms: 900 });
      await hold(4_000);
      await click("button", "now try to break it", { ms: 1_000 });
      mark("break it");
      await hold(2_500);
      for (const k of ["unverified-payee", "over-cap", "replay"]) {
        await click(`[data-testid=attack-${k}] button`, null, { ms: 1_000 });
        mark(`attack ${k}`);
        await waitFor(`!["idle","running"].includes(document.querySelector("[data-testid=attack-${k}]")?.dataset.status)`, 60_000, k);
        await hold(600);
        await hover(`[data-testid=attack-${k}] p`, null, { ms: 700 }).catch(() => {});
        await hold(3_500);
      }
      await hold(2_000);
    });
  },

  // 4:00–4:15 Receipts: lineage and the finality chips, then one receipt open
  async receipts() {
    await open(`${BASE}/console/receipts`, `document.querySelectorAll(".qm-ledger [data-id]").length > 2`);
    await record("10-receipts", async () => {
      mark("receipts");
      await hold(2_500);
      // the finality column of the newest receipts: the column head, then down onto the first rows
      const head = await box(".qm-ledger-head span", "^finality$");
      await moveTo(head.x, head.y + 34, 1_300);
      await hold(2_500);
      await moveTo(head.x, head.y + 120, 1_500);
      await hold(1_500);
      await moveTo(mouse.x, mouse.y + 140, 1_200);
      await hold(1_500);
      await click(".qm-ledger [data-id] button.qm-rrow-who", null, { ms: 1_000 });
      mark("receipt open");
      await hold(2_500);
      await hover("aside *:not(:has(*)), [role=dialog] *:not(:has(*))", "lineage|treasury", { ms: 1_100 }).catch(() => {});
      await hold(5_000);
    });
  },

  // 4:15–4:30 Developers, then end on the landing hero
  async developers() {
    await open(`${BASE}/console/developers`, `document.body.innerText.length > 500`);
    await record("11-developers", async () => {
      mark("developers");
      await hold(2_500);
      const total = await evaluate(`document.scrollingElement.scrollHeight - innerHeight`);
      const step = H * 0.6;
      for (let y = step; y < total + step; y += step) {
        await scrollTo(Math.min(y, total), 1_800);
        await hold(2_000);
      }
      await hold(1_000);
    });
  },
  async outro() {
    await open(`${BASE}/`, `!!document.querySelector(".lp-hero h1")`);
    await evaluate(`__qm.show(false)`);
    await record("12-outro", async () => {
      mark("hero");
      await hold(8_000);
    });
  },

  // B-roll: the console a CFO uses (overview, the budget tree with one budget open, approvals, policy, alerts)
  async console() {
    await open(`${BASE}/console`, `document.body.innerText.length > 400`);
    await record("13-console-overview", async () => {
      mark("overview");
      await hold(3_000);
      await scrollTo(H * 0.6, 1_800);
      await hold(3_000);
      await scrollTo(0, 1_500);
      await hold(1_500);
    });
    await open(`${BASE}/console/tree`, `document.body.innerText.length > 400`);
    await record("14-tree", async () => {
      mark("tree");
      await hold(2_500);
      await hover("*:not(:has(*))", "^\\s*judge sandbox issuer\\s*$", { ms: 1_200 }).catch(() => {});
      await hold(2_500);
      mark("rules");
      await hover("*:not(:has(*))", "^\\s*rules\\s*$", { ms: 1_200 }).catch(() => {});
      await moveTo(mouse.x + 40, mouse.y + 120, 1_400);
      await hold(3_000);
      mark("line of authority");
      await hover("*:not(:has(*))", "^\\s*line of authority\\s*$", { ms: 1_200 }).catch(() => {});
      await hold(3_500);
    });
    await open(`${BASE}/console/policy`, `!!document.querySelector("textarea")`);
    await record("15-policy", async () => {
      mark("policy");
      await hold(2_500);
      await hover("textarea", null, { ms: 1_200 });
      await hold(2_000);
      const before = await evaluate(`document.querySelector("main").innerText.length`);
      await click("button", "^\\s*draft rules\\s*$", { ms: 1_000 });
      mark("draft clicked");
      await moveTo(mouse.x + 300, mouse.y + 160, 1_000);
      await waitFor(`document.querySelector("main").innerText.length > ${before} + 200 || /couldn|error|try again/i.test(document.querySelector("main").innerText)`, 90_000, "draft");
      mark("draft shown");
      await hold(2_000);
      const total = await evaluate(`document.scrollingElement.scrollHeight - innerHeight`);
      if (total > 40) {
        await scrollTo(Math.min(total, H * 0.7), 2_500);
        await hold(3_000);
        if (total > H * 0.7) {
          await scrollTo(total, 2_500);
          await hold(3_000);
        }
      } else await hold(4_000);
    });
    await open(`${BASE}/console/alerts`, `document.body.innerText.length > 300`);
    await record("16-alerts", async () => {
      mark("alerts");
      await hold(4_000);
      await scrollTo(H * 0.6, 1_800);
      await hold(3_000);
    });
  },

  // Optional: the whole agent showcase live on the hosted stack (LIVE=1)
  async live() {
    if (process.env.LIVE !== "1") return console.log("  live: skipped (set LIVE=1)");
    await open(`${BASE}/story`, storyReady);
    await record("17-live-run", async () => {
      mark("story");
      await hold(2_500);
      await click("button", "^\\s*run it live", { ms: 1_100 });
      mark("run it live clicked");
      await waitFor(`/live run in progress|live run finished|couldn|used up|admin token|already/i.test(document.querySelector(".st-source")?.innerText || "")`, 30_000, "live run start");
      let started = await evaluate(`/live run in progress|live run finished/i.test(document.querySelector(".st-source").innerText)`);
      // public cap used up: type the admin token (QM_ADMIN_TOKEN, never printed) into the page's masked token box
      if (!started && process.env.QM_ADMIN_TOKEN && (await evaluate(`!!document.querySelector(".st-token input")`))) {
        mark("token box");
        await click(".st-token input", null, { ms: 900 });
        await send("Input.insertText", { text: process.env.QM_ADMIN_TOKEN.trim() });
        await hold(600);
        await click(".st-token button[type=submit]", null, { ms: 700 });
        await waitFor(`/live run in progress|live run finished|stopped/i.test(document.querySelector(".st-source")?.innerText || "") || !!document.querySelector(".st-source [role=alert]")`, 30_000, "live run start (token)");
        started = await evaluate(`/live run in progress|live run finished/i.test(document.querySelector(".st-source").innerText)`);
      }
      if (!started) {
        mark("refused: " + (await evaluate(`document.querySelector(".st-source").innerText`)));
        await hold(3_000);
        return;
      }
      await moveTo(W * 0.9, H * 0.85, 900);
      await waitFor(`/live run finished|stopped/i.test(document.querySelector(".st-source")?.innerText || "")`, 240_000, "live run end");
      mark(await evaluate(`document.querySelector(".st-source").innerText.split("\\n")[0]`));
      mark("run " + (await evaluate(`(performance.getEntriesByType("resource").map((r) => r.name).find((n) => /run-showcase-/.test(n)) || "").match(/run-showcase-[0-9a-f]+/)?.[0] || "?"`)));
      await hold(4_000);
    });
  },
};

// ── Main ─────────────────────────────────────────────────────────────────────────────────────────────────────────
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
    if (d.method === "Page.screencastFrame") {
      send("Page.screencastFrameAck", { sessionId: d.params.sessionId }).catch(() => {});
      onFrame?.(d.params);
    } else if (d.id && pending.has(d.id)) {
      const p = pending.get(d.id);
      pending.delete(d.id);
      d.error ? p.rej(new Error(d.error.message)) : p.res(d.result);
    }
  };
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: W, height: H, deviceScaleFactor: SCALE, mobile: false });
  await send("Page.addScriptToEvaluateOnNewDocument", { source: PAGE_KIT });
  const names = Object.keys(CLIPS).filter((n) => !ONLY || ONLY.includes(n));
  console.log(`Recording ${names.join(", ")} from ${BASE} into ${OUT}`);
  for (const n of names) {
    try {
      await CLIPS[n]();
    } catch (e) {
      console.error(`  ${n}: FAILED: ${e.message}`);
    }
  }
} finally {
  try {
    ws?.close();
  } catch {}
  proc.kill();
}
