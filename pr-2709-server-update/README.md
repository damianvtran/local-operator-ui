# PR #2709 rendered QA evidence (head 3a7113830b5ed0521b1bcc9c5ea16e76a040be9e)

Captured from built Electron (`out/` from commit `3a7113830b`) headless runs against isolated loopback fake daemons by independent Wave 2 reviewers.

- `01-open-session-mid-drain-single-blue.png` — Open session mid-drain after releasing pre-fence 200: one blue updating strip, no red line
- `02-open-session-stragglers-held-blue.png` — Open session after sequential pre-fence straggler 200s: blue strip continuous
- `03-nonchat-projects-fence-blue.png` — Projects during fence: single blue updating banner
- `04-nonchat-projects-planeclosed-blue.png` — Projects after execve + planeClosed: same blue updating banner
- `05-nonchat-projects-post-close-clean.png` — Projects 8s after clean close: zero banners/strips
- `06-projects-remount-post-close-no-red.png` — Projects remount after close with cached update error: no red Alert, no Try again
- `07-agent-hub-agents-update-one-voice.png` — Agent Hub Agents tab during update: single blue banner, update error withheld
- `08-nonupdate-error-still-visible.png` — Non-update store 500 during update: its own error line shown, update sentence once in blue strip
- `09-negative-control-genuine-outage.png` — Negative control genuine outage without fence: red unreachable strip with Retry, zero update text