# Voice strip: speed and volume (evidence)

Frames for "Speed and volume on the voice strip" (branch `feat/voice-inline-controls`).
Each frame is a 1280x720 PNG of a Storybook story, captured with the native
browser tool against `node scripts/with-storybook.mjs` (the Storybook was stopped
afterwards). Themes are the URL's `args=theme:localOperatorLight` /
`localOperatorDark`.

| Frame | Story | What it shows |
| --- | --- | --- |
| `before-strip-wide-light.png` | `Voice/Composer band` - `ControlsClosed` | The strip as `origin/main` draws it: status chip, "You said", Pause, Silence, History. Captured with the one new line (`<VoiceControls />`) removed from `voice-composer.tsx`, which is the only change to the strip. |
| `before-strip-narrow-light.png` | `NarrowClosed` | Same at the 393 px dock, controls removed. |
| `after-strip-wide-light.png` | `ControlsClosed` | The control beside Silence, showing the saved speed (`1.25×`). |
| `after-strip-narrow-light.png` | `NarrowClosed` | The 393 px dock: icon only (no room for the speed text); the History chevron is still inside the band. |
| `after-controls-open-wide-light.png` | `ControlsOpen` | The panel: Speed choices (saved speed selected and focused), Volume slider, "More voice settings", Reset. |
| `after-controls-open-wide-dark.png` | `ControlsOpen`, dark | Same in the dark theme. |
| `after-controls-open-narrow-light.png` | `NarrowControlsOpen` | The panel at the 393 px dock; it is clamped to the window. |
| `after-strip-volume0-wide-light.png` | `ControlsSilent` | Volume saved at 0: the trigger shows a muted icon in the warning colour beside the speed. Its accessible name also says the volume is off. |
| `after-controls-open-volume0-wide-light.png` | `ControlsSilentOpen` | The panel at volume 0 (slider at the left end, `0%`). |
| `before-settings-speech-light.png` | `Settings/Speech` - `RadientPass` | Settings > Speech as `origin/main` draws it: no Voice volume row. |
| `after-settings-volume-light.png` | `Settings/Speech` - `WithVoiceVolume` | The new "Voice volume" row under Session voice. Speed is the existing Pace row further down. |

Not shown: the sound itself (Storybook has no voice page), so the volume's effect
on the gain node is covered by `scripts/voice-page.test.mjs` and
`scripts/byok-voice-main.test.mjs`, not by a frame. The "before" frames are not a
checkout of `origin/main`; the strip's other code is untouched, which the diff
shows.
