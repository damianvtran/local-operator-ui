# Local web links open in the app's own browser

## Operator report

Clicking a localhost link (e.g. `http://localhost:3000`) in a chat transcript
showed the toast "Could not open that link. The app does not open links to your
own machine or local network." The operator asked for local web links to open in
the in-app (lop) browser, side by side with the chat, so local app previews can
be reviewed from the conversation.

## The boundary

The OS-browser door is unchanged. `externalUrlVerdict` (`src/main/window-guards.ts`)
still refuses loopback and private-network hosts: a renderer-controlled link
never reaches `shell.openExternal` for those hosts, so app content cannot make
the user's browser hit the loopback daemon, a router console or a dev server
with the browser's cookies.

What changed is the renderer side of a local web link. `localWebUrl`
(`src/shared/local-host.ts`) recognises an http(s) link whose host is
loopback/private (the same `isLocalOrPrivateHost` predicate the OS door, the
preview CSP and the frame-containment rule use; it moved verbatim out of
`window-guards.ts`, which re-exports it). Such a link is routed into the app's
own browser instead of the OS door:

- `openUrlTarget` (`src/renderer/src/features/chat/utils/link-open.ts`) - the
  link toolbar's Open, canvas markdown links, settings links;
- one document-level click router installed from `src/renderer/src/main.tsx`
  (`installLocalWebLinkRouter`), intercepting primary clicks and middle-button
  auxclicks on `<a href>` whose href is a local web URL, so transcript anchors,
  project markdown and team-bridge markdown all get it without editing each
  renderer. It skips events an earlier handler already `preventDefault`ed and
  anchors inside `contenteditable="true"` (the WYSIWYG editor owns its clicks);
  public links keep their existing `target="_blank"` -> `window.open` -> OS
  browser path;
- two callers that opened links directly: the selection toolbar's Open
  (`text-selection-controls.tsx`) and the message attachment web-URL click
  (`message-item/index.tsx`).

## Opening, attribution and pane reveal

`openLocalWebLink` calls the new `browser-open-url` IPC with the URL and the
conversation on screen (`panelSessionIdOfView`, the same expression `app.tsx`
uses for `displayedSessionId`; null on a draft without a session).
`BrowserHost.openUserUrl(url, sessionId)` creates a plain USER-OWNED tab
(`owner: "user"`, no nonce, no agent capability - same ownership rules as
`newTab`), attributed to that conversation, already loading the normalized URL.
Only http(s) is accepted (`nav_failed` otherwise). A dead preview port does not
reject the IPC: the load failure stays in the tab for the chrome to show, the
same end state as typing a dead address in the URL bar. User tabs stay free of
CDP debugger attachments, as `createUserTab` documents.

Only the renderer knows which conversation is displayed, so it also reveals the
surface. On the chat route it opens a PENDING browser canvas tab in the
conversation's right slot BEFORE calling the open (`createBrowserCanvasTab(null)`
via `openCanvasTab`, the same first step as the app's own New tab button): the
host's new tab arrives active, and the right canvas's browser body activates
whichever canvas tab it shows when that differs from the host's active tab, so
opening the URL first would let an existing conversation browser tab be
activated back over the link the user just clicked. The pending tab early-returns
from that effect and `syncBrowserTabs` promotes it to the new live tab (active)
when the state event lands; if the open fails the pending tab stays as the
browser's unavailable state beside the error toast, as New tab does. On
`/browser` the surface is already showing every tab; on any other route the
click navigates to `#/browser` after the open.

## Paths changed

- `src/shared/local-host.ts` (new; moved predicate + `localWebUrl`)
- `src/main/window-guards.ts` (import/re-export, behaviour unchanged)
- `src/main/browser/host.ts` (`openUserUrl`), `src/main/browser/ipc.ts`
  (`browser-open-url`), `src/preload/index.ts` + `index.d.ts` (`openUrl`)
- `src/renderer/src/shared/lib/local-web-link.ts` (new), `main.tsx` (installer),
  `features/chat/utils/link-open.ts`, `text-selection-controls.tsx`,
  `message-item/index.tsx`
- Tests: `scripts/local-web-link.test.mjs` (new), `external-open-refusal`,
  `browser-host` and `window-guards` suites.

## What was tested

- `scripts/local-web-link.test.mjs`: the `localWebUrl` table (local forms
  normalized; public hosts, other schemes, credentialed and malformed input
  refused); `openUrlTarget("http://localhost:3000")` calls
  `window.api.browser.openUrl(url, sessionId)` and never `openExternal`, and
  opens the chat's pending browser canvas tab; a public URL still goes to the OS
  door; the click router intercepts local anchors and skips public anchors,
  contenteditable editors, already-handled events and non-primary auxclicks;
  uninstall removes the listeners; a rejected `openUrl` returns false, toasts
  the unwrapped message and keeps the pending tab (New tab's own behaviour);
  with an existing `browser:7` active canvas tab the pending/new tab (not
  `browser:7`) is active while the open is in flight and after the state sync
  promotes it to `browser:8`.
- `scripts/browser-host.test.mjs`: `openUserUrl` creates an active user tab at
  the URL, attributed to the passed session (null when absent) with no agent
  capability; refuses non-http(s) with `nav_failed`; a rejected load still
  resolves and leaves the tab open and active.
- `scripts/external-open-refusal.test.mjs`: a local link never reaches
  `openExternal`; the remaining refusal classes and the pushed toast still
  behave as before.
- `scripts/window-guards.test.mjs`: unchanged suite passes; the shared
  predicate is still exported from `window-guards`.

This note is the design record for the change; the app-level visual proof of a
clicked local link side-by-side with chat is the reviewer's real-path QA.
