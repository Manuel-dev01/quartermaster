# Demo Day runbook (Tue 15 Dec, 06:00 UTC / 07:00 WAT)

The top 5 present live for 3–5 minutes, and winners are announced the same day. This page covers:
- what to show;
- what to check, and when;
- what to do when something breaks.

The video script ([VIDEO_SCRIPT.md](VIDEO_SCRIPT.md)) is the spine. The recording ([RECORDING.md](RECORDING.md)) is the backup.

**Preflight:** `node scripts/demo-preflight.mjs` checks everything below in about 20 seconds. It prints `READY` or what's wrong, in plain words, and it never spends funds. The [Uptime workflow](../../.github/workflows/uptime.yml) runs the same check every 30 minutes from 11 to 15 Dec, and GitHub emails you if it fails.

## 1. Pick the format

| | **A. Safe (default)** | **B. Live agents (optional)** |
|---|---|---|
| **What's live** | Try it: a sandbox payment and the three break-it attempts. Explorer links. | The same, plus the whole showcase (Growth → Research → hire Translator → attack → freeze), started with **Run it live** on /story |
| **Spine** | Story page, recorded run (real Aevum txs from 20 Nov) | Story page in live mode: the beats follow the hosted run as it happens |
| **Risk** | Low: only the sandbox path, proven at both widths on 2 Dec | Medium: an LLM (DeepSeek) and more moving parts. A run takes about 1 minute (53 s on 2 Dec) |
| **Cost per run** | about 0.01–0.04 tUSD8 | about 0.07 tUSD8 + about $0.01 of DeepSeek |
| **Use it if** | always | all 5 rehearsals pass and the pre-demo preflight is green |

Both formats run entirely on the hosted stack, so nothing depends on this laptop.

**Run it live** is open to anyone, so judges can use it too, within a cap:
- 8 runs a day across everyone, and 2 per network. Your admin token bypasses the cap; type it into the token box on /story.
- One run at a time, with a 2-minute cooldown between runs.
- The caps reset when the backend restarts.

If it can't start (busy, cooling down, or the cap is used up), the page stays on the recording and says why.

**Plan for the length.** A hosted run took 53 s on 2 Dec. The beats arrive faster than you can narrate them, so let the run finish, then step back through the beats with ← and →. The page keeps the run, and every beat has its tx link.

## 2. The live script (format A, about 4 min)

Same beats as the video, with these differences:

| Time | Screen | Say / do |
|---|---|---|
| 0:00 | Landing | The hook: an AI wallet lost about $150,000 to a hidden prompt. "It's an org chart for money." |
| 0:20 | Story, beats 1–2 | Maya grants Growth, Growth narrows it for Research. One signature each, free. |
| 0:45 | Story, beats 3–8 (step with →) | Research pays from its slice. The over-limit purchase goes to Maya for a single-use approval. Growth hires the Translator from another company, with escrow, validation and the fee released. |
| 1:45 | Story, beats 9–10, then the explorer tab | The injected address. The chain refuses it: point at the reverted tx. |
| 2:15 | Story, beats 11–12 | The watchtower quarantines Research. Freeze Growth: one tx stops the whole subtree. |
| 2:40 | **Try it, live** | "Don't trust our recording." Get a budget, buy MarketData (about 7 s), then press all three break-it buttons. Each is refused, with the reason and the layer that stopped it. |
| 3:30 | Receipts | Lineage plus finality chips. "1,050 payments over 26 hours, unattended." |
| 3:50 | Developers, then the Landing page | Public facilitator, registries, MCP. "Every agent needs a Q." |

For format B, press **Run it live** on /story at 0:20, right after the hook. The run takes about a minute; let it finish while you explain the problem. Then step through its beats with → in place of the recorded ones: same narration, real transactions made a minute ago. Open the Receipts tab to show the new payments arriving.

## 3. Timeline

| When | Do |
|---|---|
| **By 10 Dec 18:00 UTC** | Submit (docs/SUBMISSION.md). Record the backup video. |
| **11 Dec** | Make sure the Uptime workflow is enabled and has run green (Actions tab). Set notifications for failed workflows to email. |
| **12–14 Dec (judging)** | Check email for Uptime failures once or twice a day. Run the preflight after any deploy. **No deploys unless something is broken.** |
| **13 or 14 Dec** | 5 rehearsals of the format you picked, timed, and logged below. Top up anything the preflight warns about. |
| **15 Dec, T-60 min** | Preflight `READY`. Do one sandbox payment as a warm-up, so the first one of the day isn't on stage. |
| **T-15 min** | Open the tabs in order (VIDEO_SCRIPT.md has the list). Story on beat 1. Close everything else. Notifications off. |
| **T-5 min** | Preflight once more. Keep the backup MP4 open in a player, paused at 0:00. |

## 4. When something breaks on stage

| Symptom | Do this, right away |
|---|---|
| Try it takes more than 15 s to get a budget, or a payment hangs more than 20 s | Say "Aevum's RPC is having a moment", switch to the recording at the same beat, and carry on. Don't debug live. |
| The console doesn't load | Switch to the recording. (Afterwards: `vercel ls` and redeploy if needed.) |
| A payment fails with a reason | Read the reason out loud. It's plain language and it names the layer, which is itself the point of the product. Then pay again. |
| Format B: the live run stalls (more than 30 s with no new beat) | Say "here's the same run recorded on Aevum", press **Back to the recording**, and go to the matching beat. |
| Format B: **Run it live** says the cap is used up or a run is going | Type the admin token into the box on /story (it bypasses the cap; a running run still has to finish). Or present format A. |
| The internet drops | Switch to the MP4 on the laptop (also kept on a USB stick). |

## 5. Keeping it funded

The preflight thresholds (FAIL / WARN):

| Thing | Needs | If low |
|---|---|---|
| **Relayer gas** `0x1dD5…ACD` | FAIL below 0.03 tQDAY, WARN below 0.1 | Claim tQDAY from the QDay faucet **straight to the relayer address** (the faucet won't pay qm-ops again) |
| **Treasury tUSD8** `0xC193…5A68` | FAIL below 0.15, WARN below 0.5 | `cast send 0x4565…3483 "transfer(address,uint256)" 0xC19314F353a846E5E3332c69B596CC7731295A68 <atomic> --legacy --gas-price 1gwei --rpc-url https://rpc-test.qday.info --keystore .secrets/keystores/qm-ops --password-file .secrets/qm-ops.pw` (qm-ops holds about 3.75 tUSD8; `<atomic>` = tUSD8 × 10⁶) |
| **Sandbox lifetime cap** (the issuer's root grant: 1 tUSD8 total, 0.5 per day) | FAIL below 0.1 left, WARN below 0.3 | Sign a new issuer grant (`pnpm --filter @quartermaster/gateway sandbox:bootstrap`, CFO key), update `QM_FILE_SANDBOX_ROOT_JSON_B64` on Railway, then redeploy |
| **Guardian gas** / **ops gas** | 0.001 / 0.002 tQDAY | Send a little tQDAY from qm-ops or the faucet |
| **Agent gas** (growth `0x50e7…9825`, research `0x3Ab7…aCAF`, translator `0x486a…7B49`) | FAIL below 0.001 tQDAY (**Run it live** refuses to start), WARN below 0.004 | `cast send <agent> --value 0.01ether --legacy --gas-price 1gwei --rpc-url https://rpc-test.qday.info --keystore .secrets/keystores/qm-ops --password-file .secrets/qm-ops.pw`. Research spends the most (it sends the reverted attack every run). Found on 3 Dec, when research ran dry after the rehearsals. The qm-ops keystore (`0xa476…aBD7`, not the signer's ops key) held only 0.0053 tQDAY after that top-up, so claim the faucet straight to the agent address next time |
| **Frozen branches** | none on screen | After a format-B run, Growth stays frozen (by design). That's fine, but reset it from the tree with the admin token if it would confuse the story |

## 6. Rehearsal log

The target is 5 clean runs of the chosen format, each within 3:30–4:30.

| # | Date | Format | Time | Preflight | What went wrong | Fixed? |
|---|---|---|---|---|---|---|
| 1 | 2 Dec | B (hosted, `curl` + SSE) | 53 s run | READY | Attempt 1: the keystore path was mangled by Git Bash. Attempt 2: the agents' catalog was empty behind the `/vendors` prefix. Attempt 3: **PASS**, 12/12 checks. Attempt 2's escrow (0.03) is refunded after its deadline | Yes (`bde98df` and Railway variables) |
| 2 | 2 Dec | B, judge path (**Run it live** on the hosted /story, headless Chrome) | 55 s | READY | Nothing: all 13 beats followed live, "Live run finished · every check passed.", no page errors | n/a |
| 3 | 2–3 Dec | B, judge path (**Run it live** on the hosted /story, public; after a backend restart (fresh public counters)) | 73 s | READY | Nothing: 13/13 beats, every check passed, 7 tx links, no page errors | n/a |
| 4 | 2–3 Dec | B, judge path (**Run it live** on the hosted /story, public; public slot 2) | 61 s | READY | Nothing: 13/13 beats, every check passed, 7 tx links, no page errors | n/a |
| 5 | 2–3 Dec | B, judge path (**Run it live** on the hosted /story, public; after another restart) | 55 s | READY | Nothing: 13/13 beats, every check passed, 7 tx links, no page errors | n/a |

| 6 | 3 Dec | B, judge path (**Run it live**, recorded for the video) | 84 s | READY (after the agent-gas top-up) | The first two tries failed at the showcase's preflight: the research key was below 0.001 tQDAY. Topped up all three agent keys; the preflight now checks them | Yes |

**On-stage fallback checked (3 Dec):** the cap-used-up answer showed the token box, the admin token typed into it started the run, and it passed in 52 s.

### Format B without the hosted stack (last resort)

If Railway is down but Aevum is up, the same showcase can run from this laptop with its local keystores:

```bash
QM_ALLOW_AEVUM=1 QM_RPC_URL=https://rpc-test.qday.info QM_FACILITATOR_URL=<a facilitator> QM_VENDORS_URL=<a vendors base> QM_SHOWCASE_EVIDENCE_DIR=./tmp/rehearsals pnpm --filter @quartermaster/agents showcase
```

This needs a facilitator and vendors running somewhere. Without the hosted backend, that means the local stack (`scripts/demo-up.sh aevum`). The recording is the simpler fallback.
