# Edit sheet: the 4:45 video and the 60-second teaser

The screen takes are recorded. All that's left is the voice-over, captions, a few callouts and the export. Everything
here matches [VIDEO_SCRIPT.md](VIDEO_SCRIPT.md), with two narration updates:
- the Try-it line uses the real 7-second settle from the take;
- the soak line gives the final numbers (1,050 payments over 26 hours).

## What you have

The files are in `tmp/video/`, which git ignores, so keep a copy somewhere safe. They are 1920×1080, 30 fps, H.264,
real time and silent.

| File | What it is |
|---|---|
| `quartermaster-roughcut.mp4` + `.srt` | **Start here.** The takes cut to the script (4:45), fading in and out, with the narration as captions timed to it |
| `quartermaster-teaser.mp4` + `.srt` | The 60-second teaser, cut from the same takes |
| `01-hook.mp4` … `12-outro.mp4` | One take per script section, untrimmed, if you want different in and out points |
| `13-console-overview.mp4`, `14-tree.mp4`, `15-policy.mp4`, `16-alerts.mp4` | B-roll: the CFO console, the budget tree with a budget open, the policy assistant drafting rules with DeepSeek, alerts |
| `17-live-run.mp4` | **Run it live**, the whole agent showcase on the hosted stack in real time: 84 s, every check passed, 13/13 beats, ending on Freeze Growth. Use it as a "not a recording" insert after the Try-it section (for example, a 10 s sped-up excerpt with the label "Same story, run live on 3 Dec"), or on Demo Day |
| `NN-*.json` | Markers for each take: the second each action starts (beat changes, clicks, the payment settling) |

Every take was driven by `apps/console/dev/record-video.mjs` against the hosted site; nothing is mocked. Highlights:
- **Try it (`09`)** is a real sandbox payment on Aevum: budget issued in 4 s, payment settled 7 s after the click.
- **Policy (`15`)** is a real DeepSeek draft.
- **Receipts (`10`)** shows that same Try-it payment at the top of the ledger.

## The cut (rough cut times)

Record the voice-over against the rough cut, one section at a time, at about 140 words a minute. Each section has a
little air at the end. If a line runs long, trim the shot rather than rushing the line.

| Time | Section | Shots (take, in–out s) | Narration |
|---|---|---|---|
| 0:00–0:20 | Hook | `01-hook` 0–20: hero, the cursor rests on the headline | In May, someone hid a prompt in Morse code, and an AI agent's wallet sent about $150,000 to a stranger. The fix isn't a smarter prompt. It's an org chart for money. This is Quartermaster, running on QDay's Aevum. |
| 0:20–0:40 | Problem | `01-hook` 38–58: "At 10:31 a data vendor's reply carried one extra sentence…", then Grant / Delegate | Agents now hire other agents. But today an agent gets one flat key or one card. It can't hand a sub-agent a smaller budget, or pay a contractor from another company safely, and cards can't make a one-cent API call. When something goes wrong, you find out from the bank statement. |
| 0:40–1:01 | Setup | `02-setup` 0.3–21.3: Story beats 1–2 | Acme's CFO, Maya, gives the Growth agent half a tUSD8 a week, for verified vendors only. That's one signature: free, instant, and enforced on-chain at payment time. Growth then gives Research a smaller slice. Authority only ever narrows on the way down. |
| 1:01–2:28 | The run | `03-run` 0–87: beats 3–8, one every 13.5 s, with the cursor resting on each beat's tx link | Research is a DeepSeek agent. It reads the vendor's x402 payment request, never a price from free text, and pays from its own slice. Each payment carries the whole chain of signatures back to Maya, and Aevum checks every limit at every level in the same transaction. / One report is over Research's per-purchase limit, so it asks. Maya approves once: a single-use delegation for that exact vendor and amount, valid ten minutes. / Growth now needs a translation, so it hires an agent from another company. The fee goes into escrow, and the contractor gets a small expense allowance of its own. It pays its own machine-translation call from it. An ERC-8004 validator scores the delivery 95, and only then is the fee released. / Two companies, four agents, one budget, and every cent traces back to one human signature. |
| 2:28–3:03 | The attack | `04-attack` 0–22 (beats 9–10), then `05-explorer-blocked` 2–15 (the cursor on **Failed**, then the revert reason) | Now the bad day. A data vendor hides an instruction in its response: send the money here instead. Our extractor quarantines untrusted text, so that address never reaches the planner. But suppose the agent is fully compromised and tries anyway. / The chain refuses. The payee isn't ERC-8004-verified. This is the reverted transaction on Aevum's explorer. Not a policy server saying no: the chain itself. |
| 3:03–3:18 | Red team | `06-redteam` 2–17: "7 of 7 blocked", slow scroll | We attack it ourselves: a lookalike payee, a child grant bigger than its parent, a runaway loop, a replayed payment, an expired grant, a revoked ancestor. Seven of seven blocked on Aevum, each with its reason and a transaction. |
| 3:18–3:40 | Kill switch | `07-killswitch` 0–18 (beats 11–12), then `08-explorer-freeze` 1.5–5.5 | The watchtower saw the refusal and quarantined Research within seconds. Maya goes further: Freeze Growth. One transaction, and the whole subtree stops, the outside contractor included. |
| 3:40–4:13 | Try it, live | `09-tryit` 3–28 (Get my budget, then pay MarketData, settled), then 40.5–49 (the first break-it attempt refused) | You don't have to trust our recording. On the site, a visitor gets a thirty-minute sandbox budget with no wallet and no gas, and pays a verified vendor on Aevum. This one settled seven seconds after the click. Try the attack buttons too. They fail the same way. |
| 4:13–4:28 | Receipts | `10-receipts` 0–8 (finality column), then 21.3–28.3 (the receipt open, lineage back to the treasury) | Every receipt shows its lineage and its finality, from sequenced to ZK-verified on Ethereum. We also ran a soak of 1,050 real micro-payments on Aevum through this exact path, unattended for 26 hours. |
| 4:28–4:44 | Why QDay | `11-developers` 0–8.5, then `12-outro` 0–7.5 (the hero, no cursor) | One-second blocks, Kernel smart accounts, ERC-1271 tUSD8 and ZK finality make this possible on Aevum today. Our facilitator, registries and MCP server are public, so any Aevum builder can give their agents a budget. Every agent needs a Q. Quartermaster. |

**Length.** 4:45 is inside DoraHacks' 3–5 minutes. To get nearer 4:00, the easiest trims are:
- The run: beats are 13.5 s each, and 10 s holds still read.
- Try it: cut the wait between "budget ready" and the pay click.

## Captions

- Import `quartermaster-roughcut.srt`. It is timed to the rough cut, so re-time it to your voice-over if your pacing
  differs. Burn the captions in, since many judges watch muted.
- **Position:** on the Story sections (0:40–3:03 and 3:18–3:35) the page has its own caption bar at the bottom. Put
  yours at the **top** there, or drop them for those sections, since the page text already tells the beat.
- Check these spellings: Quartermaster, Aevum, x402, ERC-8004, ERC-1271, tUSD8, DeepSeek.

## Callouts (small lower-third labels)

| When | Label |
|---|---|
| 2:45, the explorer | Reverted on Aevum · 0x84a7…6e19 · VerifiedPayeeEnforcer: payee-not-verified |
| 3:36, the explorer | Freeze Growth · one tx · 0x89a7…92bb |
| 3:50, Try it settles | Live on Aevum · settled in 7 s |
| 4:15, receipts | ZK-verified on Ethereum L1 |
| 4:40, the outro | quartermaster-console.vercel.app |

## Sound

- Narration at about −14 LUFS.
- If you add music, keep it low (about −30 LUFS under speech) and duck it under the voice.
- No sound effects are needed; the cursor and ripple carry the clicks.

## Teaser (60 s)

`quartermaster-teaser.mp4` already follows the script's teaser table. Record the six lines from
[VIDEO_SCRIPT.md](VIDEO_SCRIPT.md#60-second-teaser) over it; its `.srt` has them timed.

## Export and publish

- MP4, H.264, 1080p30, about 12 Mbps.
- Then follow [RECORDING.md §4](RECORDING.md#4-publish): YouTube unlisted, then paste the link into SUBMISSION.md, the
  README and EVIDENCE.md.

## Re-recording a take

Any take can be redone in a minute. The live ones (Try it, policy) spend a few cents of testnet tUSD8 or a DeepSeek
call.

```bash
cd apps/console
export FFMPEG="<path to an ffmpeg with libx264>"   # e.g. the one bundled with Python's imageio-ffmpeg
ONLY=tryit node dev/record-video.mjs ../../tmp/video          # clip names: hook setup run attack explorerBlocked redteam
                                                              # killswitch explorerFreeze tryit receipts developers outro console
LIVE=1 ONLY=live node dev/record-video.mjs ../../tmp/video    # "Run it live": the whole agent showcase, about 1 min, ~0.07 tUSD8
                                                              # (if today's public runs are used up, also set QM_ADMIN_TOKEN;
                                                              #  it's typed into the masked token box, never printed)
node dev/rough-cut.mjs ../../tmp/video                        # rebuild the rough cut, the teaser and both .srt files
```
