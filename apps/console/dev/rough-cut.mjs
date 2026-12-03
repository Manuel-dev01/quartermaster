#!/usr/bin/env node
/**
 * Cuts the takes from record-video.mjs into a silent rough cut that follows docs/demo/VIDEO_SCRIPT.md, plus burn-free
 * captions (SRT) of the narration timed to it, and the 60-second teaser. Narration and music go on top in the editor.
 *
 *   FFMPEG=<ffmpeg with libx264> node dev/rough-cut.mjs [videoDir=../../tmp/video]
 *
 * Writes Quartermaster-demo-full.mp4 / .srt / -voiceover.txt (crossfaded, one continuous video) and the same for
 * Quartermaster-teaser into videoDir.
 */
import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const DIR = resolve(process.argv[2] ?? "../../tmp/video");
const FFMPEG = process.env.FFMPEG;
if (!FFMPEG || !existsSync(FFMPEG)) throw new Error("Set FFMPEG to an ffmpeg build with libx264.");

// [clip, in, out] in seconds of that take; each section's lines are spread over its shots.
const FULL = [
  {
    section: "Hook",
    shots: [["01-hook", 0, 20]],
    lines: [
      "In May, someone hid a prompt in Morse code,",
      "and an AI agent's wallet sent about $150,000 to a stranger.",
      "The fix isn't a smarter prompt. It's an org chart for money.",
      "This is Quartermaster, running on QDay's Aevum.",
    ],
  },
  {
    section: "Problem",
    shots: [["01-hook", 38, 58]],
    lines: [
      "Agents now hire other agents. But today an agent gets one flat key or one card.",
      "It can't hand a sub-agent a smaller budget, or pay a contractor from another company safely,",
      "and cards can't make a one-cent API call.",
      "When something goes wrong, you find out from the bank statement.",
    ],
  },
  {
    section: "Setup",
    shots: [["02-setup", 0.3, 21.3]],
    lines: [
      "Acme's CFO, Maya, gives the Growth agent half a tUSD8 a week, for verified vendors only.",
      "That's one signature: free, instant, and enforced on-chain at payment time.",
      "Growth then gives Research a smaller slice.",
      "Authority only ever narrows on the way down.",
    ],
  },
  {
    section: "The run",
    shots: [["03-run", 0, 87]],
    lines: [
      "Research is a DeepSeek agent. It reads the vendor's x402 payment request,",
      "never a price from free text, and pays from its own slice.",
      "Each payment carries the whole chain of signatures back to Maya,",
      "and Aevum checks every limit at every level in the same transaction.",
      "One report is over Research's per-purchase limit, so it asks.",
      "Maya approves once: a single-use delegation for that exact vendor and amount, valid ten minutes.",
      "Growth now needs a translation, so it hires an agent from another company.",
      "The fee goes into escrow, and the contractor gets a small expense allowance of its own.",
      "It pays its own machine-translation call from it.",
      "An ERC-8004 validator scores the delivery 95, and only then is the fee released.",
      "Two companies, four agents, one budget,",
      "and every cent traces back to one human signature.",
    ],
  },
  {
    section: "The attack",
    shots: [
      ["04-attack", 0, 22],
      ["05-explorer-blocked", 2, 15],
    ],
    lines: [
      "Now the bad day. A data vendor hides an instruction in its response: send the money here instead.",
      "Our extractor quarantines untrusted text, so that address never reaches the planner.",
      "But suppose the agent is fully compromised and tries anyway.",
      "The chain refuses. The payee isn't ERC-8004-verified.",
      "This is the reverted transaction on Aevum's explorer.",
      "Not a policy server saying no: the chain itself.",
    ],
  },
  {
    section: "Red team",
    shots: [["06-redteam", 2, 17]],
    lines: [
      "We attack it ourselves: a lookalike payee, a child grant bigger than its parent,",
      "a runaway loop, a replayed payment, an expired grant, a revoked ancestor.",
      "Seven of seven blocked on Aevum, each with its reason and a transaction.",
    ],
  },
  {
    section: "Kill switch",
    shots: [
      ["07-killswitch", 0, 18],
      ["08-explorer-freeze", 1.5, 5.5],
    ],
    lines: [
      "The watchtower saw the refusal and quarantined Research within seconds.",
      "Maya goes further: Freeze Growth.",
      "One transaction, and the whole subtree stops, the outside contractor included.",
    ],
  },
  {
    section: "Try it, live",
    shots: [
      ["09-tryit", 3, 28],
      ["09-tryit", 40.5, 49],
    ],
    lines: [
      "You don't have to trust our recording.",
      "On the site, a visitor gets a thirty-minute sandbox budget with no wallet and no gas,",
      "and pays a verified vendor on Aevum. This one settled seven seconds after the click.",
      "Try the attack buttons too. They fail the same way.",
    ],
  },
  {
    section: "Run it live",
    shots: [["17-live-run", 7.5, 90.5, 7]],
    lines: [
      "The whole agent story isn't only a recording either. Anyone can press Run it live.",
      "This is a real run from today, sped up: thirteen beats, every check passed.",
    ],
  },
  {
    section: "Receipts",
    shots: [
      ["10-receipts", 0, 8],
      ["10-receipts", 21.3, 28.3],
    ],
    lines: [
      "Every receipt shows its lineage and its finality, from sequenced to ZK-verified on Ethereum.",
      "We also ran a soak of 1,050 real micro-payments on Aevum through this exact path, unattended for 26 hours.",
    ],
  },
  {
    section: "Why QDay",
    shots: [
      ["11-developers", 0, 8.5],
      ["12-outro", 0, 7.5],
    ],
    lines: [
      "One-second blocks, Kernel smart accounts, ERC-1271 tUSD8 and ZK finality make this possible on Aevum today.",
      "Our facilitator, registries and MCP server are public, so any Aevum builder can give their agents a budget.",
      "Every agent needs a Q. Quartermaster.",
    ],
  },
];

const TEASER = [
  { section: "Hook", shots: [["01-hook", 0, 5]], lines: ["An AI wallet lost $150,000 to a hidden prompt."] },
  { section: "Grant", shots: [["02-setup", 0.3, 12.3]], lines: ["Quartermaster gives agents budgets the way a company does:", "a CFO signs, and authority only narrows on the way down."] },
  { section: "Hire", shots: [["03-run", 41.9, 51.9]], lines: ["Agents hire agents, even from other companies, with escrow and verified delivery."] },
  { section: "Refused", shots: [["05-explorer-blocked", 2, 12]], lines: ["When an agent is tricked into paying an attacker, the chain itself refuses."] },
  { section: "Freeze", shots: [["07-killswitch", 10.5, 18.5]], lines: ["One transaction freezes a whole branch."] },
  { section: "Try it", shots: [["09-tryit", 14, 24]], lines: ["Try it in fifteen seconds. No wallet, no gas. Live on QDay's Aevum."] },
  { section: "Outro", shots: [["12-outro", 0, 5]], lines: ["Every agent needs a Q."] },
];

const ts = (s) => {
  const ms = Math.round(s * 1000);
  const p = (n, w = 2) => String(n).padStart(w, "0");
  return `${p(Math.floor(ms / 3_600_000))}:${p(Math.floor(ms / 60_000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`;
};

/** Renders plan to <name>.mp4 + .srt (+ <name>-voiceover.txt). xf = crossfade seconds between shots (0 = hard cuts). */
function build(name, plan, xf = 0) {
  const shots = plan.flatMap((sec) => sec.shots.map(([c, a, b, speed = 1]) => ({ c, a, b, speed, len: (b - a) / speed })));
  const inputs = [...new Set(shots.map((x) => x.c))];
  const args = ["-y", "-loglevel", "error"];
  for (const c of inputs) args.push("-i", join(DIR, `${c}.mp4`));
  const parts = shots.map((x, i) => `[${inputs.indexOf(x.c)}:v]trim=${x.a}:${x.b},setpts=(PTS-STARTPTS)/${x.speed},fps=30,settb=1/30[s${i}]`);
  // where each shot starts in the output (each crossfade overlaps the next shot onto the previous one)
  const starts = [];
  let len = 0;
  shots.forEach((x, i) => {
    starts.push(i ? len - xf : 0);
    len = i ? len - xf + x.len : x.len;
  });
  let chain;
  if (xf > 0) {
    chain = "";
    let prev = "s0";
    for (let i = 1; i < shots.length; i++) {
      chain += `[${prev}][s${i}]xfade=transition=fade:duration=${xf}:offset=${starts[i].toFixed(3)}[x${i}];`;
      prev = `x${i}`;
    }
    chain += `[${prev}]`;
  } else chain = `${shots.map((_, i) => `[s${i}]`).join("")}concat=n=${shots.length}:v=1:a=0,`;
  const tail = `fade=t=in:st=0:d=0.8,fade=t=out:st=${(len - 1.2).toFixed(2)}:d=1.2,scale=out_range=tv,format=yuv420p[v]`;
  const graph = `${parts.join(";")};${chain}${tail}`;
  args.push("-filter_complex", graph, "-map", "[v]", "-c:v", "libx264", "-preset", "slow", "-crf", "17", "-movflags", "+faststart", join(DIR, `${name}.mp4`));
  const r = spawnSync(FFMPEG, args, { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`ffmpeg: ${r.stderr}`);

  // captions and the voice-over sheet: each section's lines share its time, weighted by length
  let n = 0;
  let k = 0;
  let srt = "";
  let vo = `${name}.mp4 · ${mmss(len)} · read at about 140 words a minute; each block starts at its timecode.

`;
  const sections = [];
  plan.forEach((sec, si) => {
    const from = starts[k];
    k += sec.shots.length;
    const to = si + 1 < plan.length ? starts[k] : len;
    sections.push({ section: sec.section, from, to });
    vo += `[${mmss(from)}–${mmss(to)}] ${sec.section.toUpperCase()}
${sec.lines.join(" ")}

`;
    const chars = sec.lines.reduce((x, l) => x + l.length, 0);
    let at = from + 0.4;
    const usable = to - from - 0.8;
    for (const l of sec.lines) {
      const d = (usable * l.length) / chars;
      srt += `${++n}
${ts(at)} --> ${ts(at + d - 0.1)}
${l}

`;
      at += d;
    }
  });
  writeFileSync(join(DIR, `${name}.srt`), srt);
  writeFileSync(join(DIR, `${name}-voiceover.txt`), vo);
  console.log(`${name}.mp4  ${len.toFixed(1)} s (${mmss(len)})`);
  for (const x of sections) console.log(`  ${mmss(x.from)}–${mmss(x.to)}  ${x.section}`);
}
const mmss = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

build("Quartermaster-demo-full", FULL, 0.6);
build("Quartermaster-teaser", TEASER, 0.4);
