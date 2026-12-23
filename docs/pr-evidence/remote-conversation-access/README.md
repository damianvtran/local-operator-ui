# Remote conversation no longer shared with this device

Frames of the real `CanonicalTranscript`, from the Storybook group
`Chat/Notification feed states`, captured at 1280x720 (2x) and cropped to the
content. Regenerate with `node scripts/with-storybook.mjs -- <capture>`.

| Frame | Story | What it shows |
| --- | --- | --- |
| `before-connection-lost-{dark,light}.png` | `ConnectionLostWithPaint` | What this case used to end in after about 23 s of retries. Still the notice for a real connection failure. |
| `access-ended-{dark,light}.png` | `AccessEnded` | What it shows now, as soon as the owner device answers. |
