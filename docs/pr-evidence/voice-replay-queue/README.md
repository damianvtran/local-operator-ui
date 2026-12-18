# Voice: Replay on every card and the read-aloud queue

Real renders of shipped components from Storybook (`Voice/Spoken summary`, `Voice/Composer band`), headless Chrome over
CDP, 960 x 900 viewport at 1x (the 900 px "wide" chat column), PNG like `../voice-spoken-summary/`.
`light` = `localOperatorLight`, `dark` = `localOperatorDark`.

- **after-\*** frames: rendered from commit `80877a342a` (branch `feat/voice-replay-queue`).
- **before-\*** frames: rendered from `origin/main`. Its `src/renderer/src/features/voice/` is identical to the merge base
  `136d60a2f4` (`git diff 136d60a2f4 origin/main -- src/renderer/src/features/voice` is empty), so they are the same
  render as `origin/main` at `713c0c04a9`.

| File | Story | What it shows |
|---|---|---|
| `before-chat-card-spoken-light-wide.png` | `voice-spoken-summary--spoken` (main) | Chat card "Spoken aloud" with Replay; the strip has no queue position. |
| `after-chat-card-queued-up-next-light-wide.png` | `voice-spoken-summary--queued-behind-one` | Second of three: card reads "Up next · 2 of 3" with its own Replay; the strip is "Speaking" with the footer position "1 of 3". |
| `before-chat-card-older-voice-off-light-wide.png` | `voice-spoken-summary--static-voice-off` (main) | An older voiced turn, voice off: label only, no Replay. |
| `after-chat-card-voice-off-light-wide.png` | `voice-spoken-summary--voice-off` | The same older card now has Replay on it (dimmed, `aria-disabled`) with "Voice is off. Turn it on to replay." |
| `after-chat-card-not-played-dark-wide.png` | `voice-spoken-summary--not-played` | Dropped before it was spoken (the person typed or spoke): "Not played" plus Replay. New state, no before. |
| `before-history-last-2-light-wide.png` | `voice-composer-band--history-open` (main) | History, reply rows have no Replay. |
| `after-history-last-5-scrolltop-light-wide.png` | `voice-composer-band--five-row-history-open` | History last 5, scrolled to top: the first reply row has a Replay icon. |
| `after-history-last-5-scrollmid-light-wide.png` | same, `scrollTop = 620` | Row order is Replay icon, then "Full reply in chat ↑". |
| `after-history-last-5-scrollmid-dark-wide.png` | same, dark | Same frame in dark. |
| `after-focus-history-replay-dark-wide.png` | same, dark, `scrollTop = 620`, Tab key until focus | Keyboard focus on a History Replay: `:focus-visible` is true, 2 px green outline, 1 px offset. |

## Not captured

- **No live audio.** Every frame is a static store seeded through the store's own actions; nothing was played.
- **Queue timing** (advance to the next card, drop on typing or speaking, interrupt by Replay, epoch guard on runner
  restore) is covered by the controller tests (`scripts/voice-read-aloud.test.mjs`), not by frames.
- **No multi-card frame.** No story draws several cards in one transcript, so "Replay on every card, before only on the
  newest" is shown by the older-voice-off pair (card without Replay vs with Replay), not by a stack of cards.
- Narrow (393 px) frames, RTL and the other themes' variants of these states are in `../voice-spoken-summary/` or were
  checked in review but are not kept here.
