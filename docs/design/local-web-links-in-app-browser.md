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

- `openUrlTarget` (`src/renderer/src/features/chat/utils/link-open.ts`), which
  every link opener in the app now calls: the transcript link toolbar's Open,
  the canvas WYSIWYG editor's plain click on the canvas host (#2681), the
  no-canvas host's double-click (`handleExternalDoubleClick`, which serves the
  Library markdown viewer and the settings prompt and used to call
  `window.open`), the selection bubble's Open-in-browser
  (`selection-bubble-toolbar.tsx`), the text-selection control's Open
  (`text-selection-controls.tsx`), and attachment web-URL clicks
  (`message-item/index.tsx`). A local web link opens in the app's own browser;
  a public URL keeps the `openExternal` OS door;
- one document-level click router installed from `src/renderer/src/main.tsx`
  (`installLocalWebLinkRouter`), intercepting primary clicks and middle-button
  auxclicks on `<a href>` whose href is a local web URL, so transcript anchors,
  project markdown and team-bridge markdown all get it without editing each
  renderer. It skips events an earlier handler already `preventDefault`ed and
  anchors inside `contenteditable="true"` (the WYSIWYG editor owns its clicks,
  and its own openers route through `openUrlTarget` too). The anchor is resolved
  from `event.composedPath()` first (first `HTMLAnchorElement` with an `href`), so
  a click inside a shadow root is found even though `event.target` is retargeted
  to the shadow host; `closest("a[href]")` on the target is the fallback.
  Public links keep their existing `target="_blank"` -> `window.open` -> OS
  browser path.

## Opening, attribution and pane reveal

`openLocalWebLink` calls the new `browser-open-url` IPC with the URL, the
conversation on screen (`panelSessionIdOfView`, the same expression `app.tsx`
uses for `displayedSessionId`; null on a draft without a session) and the
projection's `presentation` stamp. `BrowserHost.openUserUrl(url, sessionId)`
creates a plain USER-OWNED tab (`owner: "user"`, no nonce, no agent capability -
same ownership rules as `newTab`), attributed to that conversation, loading the
normalized URL. Main enforces the scheme AND locality/credentials itself rather
than trusting the renderer (defense in depth): only http(s) (`permittedScheme`)
and only a `localWebUrl` (same predicate the renderer filters with) is accepted,
so a public host and a credentialed URL (`http://user:pass@localhost:3000/`) are
refused with `nav_failed` and create no tab. The call does NOT wait for the load:
it starts `loadURL` (swallowing the rejection, so a refused port is no unhandled
rejection) and returns the chrome state right away, so the renderer reveals the
surface immediately instead of gating on load settle. A dead preview port does
not reject the IPC either: the view's `did-fail-load` wiring records the failure
in the tab for the chrome to show, the same end state as typing a dead address
in the URL bar. User tabs stay free of CDP debugger attachments, as
`createUserTab` documents.

## The hand-off fence

`browser-open-url` is fenced like `browser-new-tab`: an intent that arrives
during a browser hand-off in progress, or with a `presentation` stamp that no
longer matches the surface, answers `false` instead of creating a tab behind the
reservation (`host.acceptsBrowserAction(presentation)`). The renderer checks the
shared browser projection (`readBrowserProjection()`) first: while
`handoffPending` is true a link click shows the generic failure toast
(`ui.notices.links.open_failed`) and prepares/opens nothing. An invoke that
answers exactly `false` (the fence flipped between the read and the IPC) is
treated the same way: toast, no reveal, `false`. Leftover edge: in that second
case the pending canvas tab prepared before the invoke stays as the browser's own
unavailable state, the same as a failed open.

## The pending destination while a link-opened tab loads

A link-opened tab is created at `about:blank`; until the provisional load
commits, Chromium reports `about:blank` and the renderer's `useBrowserChrome` has
no pending note for it (that note only covers an address the user submitted in
the URL bar). That painted the New Tab start page over the in-flight load, hid
the native view and focused a URL bar drafted from the empty URL. So main tracks
a pending URL per tab (`pendingUrls` in `BrowserHost`, set before the load starts
in `openUserUrl`) and projects it as the top-level `chromeState().pendingUrl` for
the ACTIVE tab only. It is self-clearing: reported only while the active tab's
committed `displayUrlFor(...)` is still a start URL (`""` or `about:blank`), and
cleared outright by `clearPendingUrl` from `did-navigate`, `did-fail-load`,
`destroyed`, `closeTab` and `closeTabs`. In the renderer, `BrowserChromeState`
carries an optional `pendingUrl?`, and the hook exposes the URL-bar note when it
matches the active tab, else `state.pendingUrl ?? null`. `browserOwnStateFor`
already consumes `chrome.pendingUrl`, so the start page and the view-suppression
decision follow with no other change.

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
click navigates to `#/browser` once the open has resolved - the open resolves as
soon as main has created the tab and STARTED the load, not after the load
settles.

## Paths changed

- `src/shared/local-host.ts` (new; moved predicate + `localWebUrl`)
- `src/main/window-guards.ts` (import/re-export, behaviour unchanged)
- `src/main/browser/host.ts` (`openUserUrl`, `pendingUrls` / `clearPendingUrl`,
  `chromeState().pendingUrl`), `src/main/browser/index.ts` (`did-navigate` /
  `did-fail-load` / `destroyed` clear the pending URL), `src/main/browser/ipc.ts`
  (`browser-open-url`, fenced), `src/preload/index.ts` + `index.d.ts`
  (`openUrl(url, sessionId?, presentation?)`)
- `src/renderer/src/shared/lib/local-web-link.ts` (new; hand-off fence,
  composed-path anchor resolution), `main.tsx` (installer),
  `features/chat/utils/link-open.ts`, `text-selection-controls.tsx`,
  `message-item/index.tsx`, `selection-bubble-toolbar.tsx`,
  `wysiwyg-markdown-editor.tsx` (`handleExternalDoubleClick`),
  `features/browser/hooks/use-browser-chrome.ts` (`pendingUrl` projection
  fallback)
- Tests: `scripts/local-web-link.test.mjs`, `external-open-refusal`,
  `browser-host`, `window-guards`, `canvas-markdown-links`, `wysiwyg-editor`
  and `browser-start-page` suites.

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
  capability; refuses non-http(s), public and credentialed URLs with `nav_failed`
  and creates no tab; resolves once the load has STARTED (a never-settling
  `loadURL` does not block it); a rejected load is swallowed (no unhandled
  rejection) and leaves the tab open and active; the pending destination is
  projected for the active tab only, clears via `clearPendingUrl`, drops when the
  committed URL leaves the start state, and goes with a closed tab.
- `scripts/browser-start-page.test.mjs`: a link-opened tab whose projection
  carries `pendingUrl` does not paint the start page (the view is reported as a
  live page, not an own-state page).
- `scripts/local-web-link.test.mjs`: the hand-off fence (a projection with
  `handoffPending: true` refuses before preparing anything: no `openUrl`, no
  pending canvas tab, the generic toast, returns false); an invoke answering
  `false` toasts, does not reveal and returns false; the click router finds an
  anchor inside a shadow root through `event.composedPath()`.
- `scripts/canvas-markdown-links.test.mjs` and `scripts/wysiwyg-editor.test.mjs`:
  the no-canvas host's double-click and the selection bubble's Open-in-browser
  route a localhost link to `window.api.browser.openUrl` (normalized URL,
  attributed conversation or null) and never `openExternal` or `window.open`; a
  public URL on the no-canvas host keeps the `openExternal` door.
- `scripts/external-open-refusal.test.mjs`: a local link never reaches
  `openExternal`; the remaining refusal classes and the pushed toast still
  behave as before.
- `scripts/window-guards.test.mjs`: unchanged suite passes; the shared
  predicate is still exported from `window-guards`.

This note is the design record for the change; the app-level visual proof of a
clicked local link side-by-side with chat is the reviewer's real-path QA.
