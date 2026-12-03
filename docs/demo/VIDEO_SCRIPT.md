# Demo video script (4:30) and 60-second teaser

For the narrator and whoever records the screen. Every number below comes from a real run on Aevum (chain 44005), and
each shot names the screen, the click and the evidence behind it. Read the narration at a calm pace (about 140 words a
minute); the timings leave room to breathe.

The spine of the video is the **Story** page in its default "recorded" mode: it replays the real unattended Aevum
showcase of 2026-11-20 (165.8 s, 10 transactions, every check passed) beat by beat, so takes are repeatable and cost
nothing. The **Try it** beat is live, because it's the strongest proof that anyone can use this today.

Before recording, run through [RECORDING.md](RECORDING.md) (browser setup, tabs to open, a health check). The screen takes
are already recorded (3 Dec, `apps/console/dev/record-video.mjs`); [EDIT.md](EDIT.md) maps each line to its take and has
the rough cut, captions and callouts.

## Tabs to open, in order

| # | Tab | URL |
|---|---|---|
| 1 | Landing | https://quartermaster-console.vercel.app |
| 2 | Story | https://quartermaster-console.vercel.app/story |
| 3 | Explorer: blocked attack | https://explorer-test.qday.info/tx/0x84a76908e69dea49fb439d1b6da9bff50244042c7bf58ce13ab491d74c936e19 |
| 4 | Explorer: Freeze Growth | https://explorer-test.qday.info/tx/0x89a799f7b029d3143c75b6d586d74d26dbbd46fc245cc919663e636acf3f92bb |
| 5 | Red-team lab | https://quartermaster-console.vercel.app/console/redteam |
| 6 | Try it | https://quartermaster-console.vercel.app/try |
| 7 | Receipts | https://quartermaster-console.vercel.app/console/receipts |
| 8 | Developers | https://quartermaster-console.vercel.app/console/developers |

On the Story page, ← and → step through the beats and Space plays or pauses. Step manually so the beat changes on your
words.

## The script

### 0:00–0:20 · Hook (Tab 1, landing hero; slow scroll)
> In May, someone hid a prompt in Morse code and an AI agent's wallet sent about a hundred and fifty thousand dollars
> to a stranger. The fix isn't a smarter prompt. It's an org chart for money. This is Quartermaster, running on QDay's
> Aevum.

*Sources for the incident: PLAN.md §13 (OECD AI incident 2026-05-04, Giskard write-up).*

### 0:20–0:40 · Problem (Tab 1, scroll slowly down the landing page)
> Agents now hire other agents. But today an agent gets one flat key or one card. It can't hand a sub-agent a smaller
> budget, it can't pay a contractor from another company safely, and cards can't make a one-cent API call. When
> something goes wrong, you find out from the bank statement.

### 0:40–1:00 · Setup (Tab 2, Story, beat 1 "grant", then beat 2 "delegate")
> Acme's CFO, Maya, gives the Growth agent half a tUSD8 a week, for verified vendors only, until month end. That's one
> signature: free, instant, and enforced on-chain at payment time. Growth then gives Research a smaller slice. Authority
> only ever narrows on the way down.

### 1:00–2:30 · The run (Tab 2, beats "model" → "approval" → "web" → "hire" → "approved" → "tpay")
Step one beat roughly every 12 seconds. When a payment beat shows a tx link, hover it; don't click.

> Research is a DeepSeek agent. It reads the vendor's x402 payment request, never a price from free text, and pays
> from its own slice. Each payment carries the whole chain of signatures back to Maya, and Aevum checks every limit at
> every level in the same transaction.
>
> One report is over Research's per-purchase limit, so it asks. Maya approves once: a single-use delegation for that
> exact vendor and amount, valid ten minutes.
>
> Growth now needs a translation, so it hires an agent from another company. The fee goes into escrow, the contractor
> gets a small expense allowance of its own, and it pays its own machine-translation call from it. An ERC-8004
> validator scores the delivery 95, and only then is the fee released.
>
> Two companies, four agents, one budget, and every cent traces back to one human signature.

### 2:30–3:05 · The attack (Tab 2, beats "attack" → "blocked"; then Tab 3, the explorer)
> Now the bad day. A data vendor hides an instruction in its response: send the money to this address instead. Our extractor
> quarantines untrusted text, so that address never reaches the planner. But suppose the agent is fully compromised
> and tries anyway.

Switch to Tab 3 and point at the status "failed" and the revert reason.

> The chain refuses. The payee isn't ERC-8004-verified, and the amount is over the cap. This is the reverted
> transaction on Aevum's explorer. Not a policy server saying no: the chain itself.

### 3:05–3:20 · Everything else they'll try (Tab 5, Red-team lab, recorded run)
Scroll the seven cases slowly.

> We attack it ourselves on every run: a lookalike payee, a child grant bigger than its parent, a runaway loop, a
> replayed payment, an expired grant, a revoked ancestor. Seven of seven are blocked on Aevum, each with its reason and
> a transaction.

### 3:20–3:40 · Kill switch (Tab 2, beats "lookout" → "freeze"; then Tab 4)
> The watchtower saw the refusal and quarantined Research within seconds. Maya goes further: Freeze Growth. One
> transaction, and the whole subtree stops, the outside contractor included.

Show Tab 4 for two seconds.

### 3:40–4:00 · Anyone can try it (Tab 6, Try it, live)
Click **Try it**, pick MarketData, pay. Keep talking while it settles (about 10 seconds).

> You don't have to trust our recording. On the site, a visitor gets a thirty-minute sandbox budget with no wallet and
> no gas, and pays a verified vendor on Aevum. This one settled seven seconds after the click. Try the attack buttons
> too; they fail the same way.

### 4:00–4:15 · Proof and scale (Tab 7, Receipts; point at the finality chips)
> Every receipt shows its lineage and its finality, from sequenced to ZK-verified on Ethereum. We also ran a soak of
> 1,050 real micro-payments on Aevum through this exact path, unattended for 26 hours.

### 4:15–4:30 · Why QDay, and the ask (Tab 8, Developers; then back to Tab 1)
> One-second blocks, Kernel smart accounts, ERC-1271 tUSD8 and ZK finality make this possible on Aevum today. Our
> facilitator, registries and MCP server are public, so any Aevum builder can give their agents a budget. Every agent
> needs a Q. Quartermaster.

End on the landing hero for two seconds of silence.

## 60-second teaser

Cut from the same takes. No more than 6 shots.

| Time | Shot | Line |
|---|---|---|
| 0:00 | Landing hero | "An AI wallet lost a hundred and fifty thousand dollars to a hidden prompt." |
| 0:05 | Story, grant beat | "Quartermaster gives agents budgets the way a company does: a CFO signs, and authority only narrows on the way down." |
| 0:17 | Story, hire beat | "Agents hire agents, even from other companies, with escrow and verified delivery." |
| 0:27 | Explorer, reverted tx | "When an agent is tricked into paying an attacker, the chain itself refuses." |
| 0:37 | Story, freeze beat | "One transaction freezes a whole branch." |
| 0:45 | Try it, settling | "Try it in fifteen seconds. No wallet, no gas. Live on QDay's Aevum." |
| 0:55 | Landing hero, URL on screen | "Every agent needs a Q." |

## Fact check (where each claim comes from)

| Claim | Source |
|---|---|
| The recorded run: 165.8 s, 10 txs, every check passed | [showcase-44005.md](../evidence/showcase-44005.md) |
| Reverted attack, payee not verified | [0x84a76908…](https://explorer-test.qday.info/tx/0x84a76908e69dea49fb439d1b6da9bff50244042c7bf58ce13ab491d74c936e19) |
| Freeze Growth in one tx | [0x89a799f7…](https://explorer-test.qday.info/tx/0x89a799f7b029d3143c75b6d586d74d26dbbd46fc245cc919663e636acf3f92bb) |
| Validator score 95, fee released | showcase steps 39–40 ([0xeb877ab8…](https://explorer-test.qday.info/tx/0xeb877ab86c29dd7c25d27ce1ba26e0ec400f13f60274b58fb8b97a71c526efd7)) |
| 7 of 7 red-team cases blocked on Aevum | [redteam-44005.md](../evidence/redteam-44005.md) |
| Sandbox payment in under 15 s | [G4-44005.md](../evidence/G4-44005.md) (14.4 s landing → settled) |
| 1,050 soak payments over 26 hours | [soak-44005.md](../evidence/soak-44005.md) |
| Try-it payment settled 7 s after the click (3 Dec take) | `tmp/video/09-tryit.json` markers: pay 16.5 s → settled 23.5 s |
