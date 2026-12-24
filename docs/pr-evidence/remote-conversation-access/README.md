# Remote conversation no longer shared with this device

Frames of the real `CanonicalTranscript` and composer, from the Storybook group
`Chat/Notification feed states`, captured at 1280x720 (2x) and cropped to the
content.

To take them again, run `pnpm storybook` and open
`http://localhost:6006/iframe.html?viewMode=story&id=<id>&args=theme:<theme>`
with an id from the table and `localOperatorDark` or `localOperatorLight`.

| Frame | Story id | What it shows |
| --- | --- | --- |
| `before-connection-lost-{dark,light}.png` | `chat-notification-feed-states--connection-lost-with-paint` | What this case used to end in after about 23 s of retries. Still the notice for a real connection failure. |
| `access-ended-{dark,light}.png` | `chat-notification-feed-states--access-ended` | What it shows now, as soon as the owner device answers, with the composer below it. |
| `access-ended-narrow-long-device.png` | `chat-notification-feed-states--access-ended-narrow-long-device` | A 390 px pane and a device name with nowhere to break. |
