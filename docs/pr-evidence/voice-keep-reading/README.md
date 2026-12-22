# Keep reading while I talk (evidence for issue 2638)

Branch `feat/voice-keep-reading`, based on `origin/main` ea1dd41ae2.

## Settings frames (Storybook, 1280x720, native browser tool)

| Frame | Story | What it shows |
| --- | --- | --- |
| `before-settings-no-keep-reading-light.png` | `Settings/Speech` - `WithVoiceVolume` | Settings > Speech as `origin/main` draws it: Session voice, Voice volume, then Voice Lock. Captured with the one new line (`<VoiceKeepReadingSetting />` in `speech-section.tsx`) temporarily replaced by `{null}` and restored right after; the diff shows it is the only change to the section. |
| `after-settings-keep-reading-off-light.png` | `WithVoiceVolume` | The new "Keep reading while I talk" row, default OFF, with its hint (including the headphones advice). |
| `after-settings-keep-reading-on-light.png` | `WithKeepReadingOn` | The same row switched on. |
| `after-settings-keep-reading-on-dark.png` | `WithKeepReadingOn`, dark | Same in the dark theme. |

Not shown: the sound itself (Storybook has no voice page). The behaviour is pinned
by tests, below, and not by a frame. Default OFF changes no behaviour; the only
OFF-side difference is the new playback lines in the backend log.

## Red / green (behaviour)

- `red.txt`: the new tests run against `origin/main` with no implementation. 16 new
  tests fail (plus `voice-controls.test.mjs`, which cannot even load the new row).
  The two tests that pin TODAY's default (take drops the queue; a reply landing after
  the next take is not read) pass on both sides, which is the point: default OFF
  keeps today's behaviour.
- `green.txt`: the same tests with the change.

What the tests drive, by barge-in point (all four are gated by the one switch):

| Point | Where | Test |
| --- | --- | --- |
| page detector cuts its own audio | `src/voice-page/vad.ts` | `scripts/voice-page.test.mjs` "VAD: with keep-reading on ..." |
| main stops fetching and says "cancelled" | `src/main/voice/byok-voice.ts` | `scripts/byok-voice-main.test.mjs` "KEEP READING: speech_start mid-reply ..." |
| renderer: hearing stops runner, drops queue, closes window | `qwen-voice-controller.tsx` (`yields`) | `scripts/voice-turns.test.mjs` "KEEP READING: hearing yields only by default ..." |
| turn fold: a take / a typed message drops the queue | `voice-turns.ts` | `scripts/voice-turns.test.mjs` "KEEP READING on/off: ..." |

## The 16:56 EST "heard nothing" case (Bill v2 session 6104f3e0af2d, 2026-12-21)

Read from the session transcript and the desktop app's `backend-service.log`:

- Reply `cf98cda46b39` (has `Spoken:`) was persisted 16:56:52.279, 14 ms AFTER the
  person's utterance upload (16:56:52.265) had armed a take. `voice-turns.ts` then
  closes the window and drops the queue, and no `/v1/desktop/voice/text` request was
  ever made for it: it was never read. This is the overlap this PR makes optional.
- The harness-injected turn alone does NOT skip playback: at 16:55:02 (person silent
  since 16:54:47) the pair `7b2593d8bc66` / `724d4d195fc5` produced `voice/text` at
  16:55:04.37 and 16:55:14.80, each followed by two `voice/speech` chunks: both
  replies were read, in order. `voice-turns.ts` already exempts
  `provider_payload.harness_injected` rows.
- NOT EXPLAINED: reply `22177e...` (16:56:56) did get `voice/text` (16:56:56.4) and
  two `voice/speech` chunks (16:56:57.06, 16:56:58.72; chunk 2 is only requested after
  the page reports chunk 1 started), so the voice page was told to play it, and the
  person reports hearing nothing. No renderer error was logged. Volume 0, mute, the
  output device, or the page's own detector cutting it (`vad.ts`, `byok-voice.ts`)
  are all possible and none is proven. This PR adds one main-log line per playback
  step (started / ended / cut with the cause / failed, reply and session ids only)
  so the next case can be traced.
- Separate item, not fixed here: `[renderer] [voice] nothing to speak` warnings
  (HTTP 404 from `voice/text`) at 16:56:01 and 16:58:16.

## Echo probe (not run by the author)

The author did not play audio on the shared machine. The question "does the voice
page's microphone hear the reply from the speakers" is answered by code reasoning
only: the reply plays through the voice page's own `AudioContext`
(`src/voice-page/main.ts`), the same document that captures with
`echoCancellation: true` (`src/voice-page/vad-mic.ts`), so the browser's echo
canceller has the reply as its reference. That is reasoning, not a measurement.

`probe-voice-echo.mjs` measures it. It plays one spoken sentence (about 8 s, macOS
`say`) twice through the default speakers (echo cancellation ON as the app captures,
then OFF as a control), listens with the default microphone, and prints dB levels and
a plain verdict. Samples stay in memory in a hidden window and are never written,
sent or played back; the temp folder it makes for the sentence is deleted on exit.
`--selftest` checks the maths on synthetic signals (passes). The Electron and audio path itself has only been syntax-checked.

Run: `node docs/pr-evidence/voice-keep-reading/probe-voice-echo.mjs`
