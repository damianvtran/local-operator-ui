# Always-spoken summary: the card's own Play (voice off / not the holder / paused)

Real renders of the shipped `CanonicalTranscript` row above the shipped `MessageInput`, from the
`Voice/Spoken summary` Storybook stories (`src/renderer/src/features/voice/spoken-summary.stories.tsx`):
`summary-play-*` and `narrow-summary-play-*`. The speech store is seeded through its own state
(`loadingKey`, `playingKey`, `keyOutcomes`, the fields `speak` writes). The speech gate is the REAL gate:
open states answer `credentials.list` with a Radient key; the gate frame leaves it unanswered, so the real
"could not be checked" sentence shows. Captured in the harness browser against a Storybook booted by
`scripts/with-storybook.mjs` (reaped after).

File name: `<state>-<theme>-<width>.png`; `light` = `localOperatorLight`, `dark` = `localOperatorDark`;
`wide` = 900 px chat column, `narrow` = 393 px column.

| State | Card | Files |
|---|---|---|
| before (origin/main) | "Spoken summary" + inert Replay + "Voice is off. Turn it on to replay." | `before-voice-off-*`: RE-RENDERED from real `origin/main` (`8439107d0f`, a detached worktree booted on its own Storybook, `static-voice-off` and `narrow-static`), no longer copied from the older set |
| idle | "Spoken summary" + Play | `idle-*` wide, narrow |
| loading | "Preparing audio…" + Stop | `loading-*` wide |
| playing | "Speaking" + Stop | `playing-*` wide, narrow |
| finished | "Spoken aloud" + Replay | `finished-*` wide |
| stopped | "Spoken aloud · stopped early" + Replay (voice took the floor, or Stop) | `stopped-*` wide |
| error | "Couldn't play the summary" + Try again | `error-*` wide, narrow |
| gate | Play `aria-disabled` + the gate's own reason line | `gate-disabled-*` wide, narrow |
| voice-on (unchanged) | holder's "Spoken aloud" + Replay, exactly as merged | `voice-on-unchanged-*` wide, narrow |

Notes: at 393 px the button's word is `sr-only` (icon only; its `aria-label` carries the word), as the lane's Replay
already does. The "Set up speech" link shows on the sign-in gate arm only; this frame is the could-not-check arm,
which carries no link by design. The story `play` functions assert the control and gate state of each frame.

## Review round 1 remediation frames

Same stories file, same harness; each frame below is a real render of the shipped row. The sign-in frame
answers the account read "no credential" (HTTP 409) and `credentials.list` with no keys, so the REAL gate
classifies `sign-in` (the previous gate frame left `credentials.list` unanswered and hit the could-not-check arm).

| Frame | What it shows | Files |
|---|---|---|
| sign-in gate | Play `aria-disabled`; reason line `Sign in to Radient in Settings to enable speaking aloud · Set up speech` with the `·` separator and the underlined link (`summary-play-sign-in`) | `signin-*` light/dark, wide + narrow |
| mid-stream, voice off (D1) | the card's words and NO control while the reply is still streaming (`summary-play-streaming`) | `streaming-voice-off-*` light/dark, wide + narrow |
| interplay: speaker playing | action row pinned visible with the speaker as Stop while the card reads "Spoken aloud · stopped early" + Replay (`speaker-playing-card-stopped`) | `interplay-speaker-playing-card-stopped-*` light/dark wide |
| interplay: card playing | card "Speaking" + Stop while the row's speaker rests (`card-playing-speaker-resting`) | `interplay-card-playing-speaker-resting-*` light/dark wide |
| paused holder | voice on for this chat but paused: the card offers its own Play, the composer says Paused (`summary-play-paused`) | `paused-holder-*` light/dark wide |
| focus ring | keyboard focus on the card's Play (`summary-play-focused`, script focus after the composer's autofocus so `:focus-visible` matches; the story's `play` asserts it) | `focus-ring-*` light/dark wide |
| RTL | Urdu locale (`?args=locale:ur`), stopped-early card: button at the start edge, text right-aligned (`summary-play-stopped`) | `rtl-ur-stopped-*` light/dark wide |
| 393 px loading, stopped | `narrow-summary-play-loading` (spinner + "Preparing audio…" + Stop), `narrow-summary-play-stopped` | `loading-*-narrow`, `stopped-*-narrow` light/dark |

Not captured as a frame: the Play-enabled press paths (they need a live speech service); those are the DOM tests in
`scripts/spoken-summary-transcript.test.mjs` and `scripts/speech-store.test.mjs`. The older `loading-*`/`stopped-*`
wide frames and the lane frames are unchanged by this remediation.

## Setting row (Settings > Advanced > Voice mode)

The setting is switched on at Settings > Advanced > "Voice mode" > "Always add a spoken summary", then Save. It is a
registry section rendered by the Advanced panel; `voice.summary_always` is tier core, so the section opens on arrival.
The "Speech voicing" panel does not render registry section `voice`. Frames are from the real Settings dialog with the
backend registry fixture (a throwaway story, not committed).

File name: `setting-row-<theme>-<state>.png`; `light` = `localOperatorLight`, `dark` = `localOperatorDark`.

| State | Files |
|---|---|
| off (as loaded) | `setting-row-light-off.png` |
| switched on, not yet saved | `setting-row-light-staged.png` |
| on, saved | `setting-row-light-on-saved.png`, `setting-row-dark-on-saved.png` |
