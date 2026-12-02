# Recording runbook

How to record the 4:30 video and the 60-second teaser from [VIDEO_SCRIPT.md](VIDEO_SCRIPT.md). Allow about 2 hours
for setup, three full takes, and the edit.

## 1. Before you record (10 min)

1. **Check the stack.** Open https://backend-production-0fb17e65.up.railway.app/healthz. Every service should say
   `"ok": true`. If one doesn't, stop and fix it first; the Try-it beat is live.
2. **Check the relayer's gas.** It pays the gas for sandbox payments. Its balance is on the explorer:
   https://explorer-test.qday.info/address/0x1dD58Fb4531b58DC4C84b7bEB2F4F693eEBF5ACD. Above 0.05 tQDAY is plenty for
   the video.
3. **Do a dry run of Try it** once, before recording, so the first live payment of the day isn't on camera.
4. **Browser:**
   - Use a fresh Chrome profile: no extensions, no bookmarks bar, no notifications.
   - Set the window to 1920×1080 and the zoom to 110% or 125%, so text is readable in a phone-sized YouTube player.
   - Use light or dark mode, but keep it the same for every take.
5. **Open the 8 tabs** from the script's table, in order. On the Story page, press ← until you are on beat 1.
6. **Turn off** Windows notifications (Focus Assist) and close Discord, Slack and mail.

## 2. Recording

- **Tool:** OBS Studio (free).
  - Canvas and output 1920×1080, 30 fps.
  - Recording format MKV (it survives a crash), then remux to MP4 (File → Remux Recordings).
  - Mic: a headset or USB mic, 30–40 cm away. Add the "Noise Suppression" filter (RNNoise).
- **Takes:** record the narration and the screen together, one section at a time (the `###` headings in the script).
  Short takes are easy to redo; join them in the edit.
- Move the mouse slowly and pause it on whatever you are talking about. Hover over transaction links rather than
  clicking them, except for the two planned explorer tabs.
- If Try it is slow or fails on camera, keep going. Re-record just that section later. If it is still failing, use the
  dry-run recording.

## 3. Edit

- **Any editor works.** Options: DaVinci Resolve (free), CapCut, or Clipchamp (built into Windows).
- **Captions:** burn them in, since many judges watch muted. CapCut and Clipchamp can auto-caption; check the
  spellings of "Quartermaster", "Aevum", "x402", "ERC-8004" and "tUSD8".
- **Callouts:** add a small label when a transaction hash is on screen, for example "Reverted on Aevum ·
  0x84a7…6e19".
- **Length:** the 4:30 version must stay between 3 and 5 minutes (DoraHacks asks for 3–5). Cut the teaser from the
  same takes (table at the end of the script).
- **Export:** MP4, H.264, 1080p.

## 4. Publish

- **Upload:** YouTube, visibility **Unlisted** (anyone with the link can watch; no login).
- **Title:** "Quartermaster: an org chart for agent money (QDay Aevum Builder Challenge)".
- **Description:** paste the "Links" block from [docs/SUBMISSION.md](../SUBMISSION.md).
- **Check the link:** open it in a private window to confirm it plays without a login.
- **Paste the URL into:**
  - `docs/SUBMISSION.md`;
  - the README's links table;
  - `docs/EVIDENCE.md` §1 ("Demo video").

## 5. Demo Day backup (15 Dec)

Keep the full MP4 on the laptop *and* on a USB stick. If the live demo stalls for more than 15 seconds, switch to the
recording at the same section.
