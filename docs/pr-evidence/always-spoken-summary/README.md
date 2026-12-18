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
| before (base, #2547) | "Spoken summary" + inert Replay + "Voice is off. Turn it on to replay." | `before-voice-off-*` (the existing `voice-spoken-summary/13-static-voice-off-*` frames, copied: the base renders it unchanged) |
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
