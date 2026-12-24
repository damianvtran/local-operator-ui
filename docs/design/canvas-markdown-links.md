# Canvas markdown links: click-to-open and a hover toolbar

The operator's ask (2026-12-24): "clicking links in markdown in the canvas will
open those up in the canvas — clicking markdown links to local files currently
doesn't seem to do anything in the canvas". Plus hover controls over links:
copy, open in canvas, open with the OS default, etc.

The transcript already has this (`docs/design/chat-link-affordances.md`), and
that design explicitly excluded "the canvas, the WYSIWYG editor". This is the
canvas half, built on the same classifier, probe, matrix and effect modules
rather than a second copy of them.

## What is broken today

`WysiwygMarkdownEditor` (`src/renderer/src/features/chat/components/canvas/`)
renders markdown into a `contentEditable` through `markdownToHtml`, so a
`[brief.md](brief.md)` becomes a plain `<a href="brief.md">`. A single click on
it is a caret move inside the editable text and does nothing else. The only
link code is a `dblclick` handler that calls `window.open(linkElement.href)` —
which resolves a relative href against the renderer's own URL and cannot reach
a local document; for a local path it is a silent no-op. There is no hover
affordance at all.

## Surface

The WYSIWYG markdown editor when it is hosted by the canvas, which is the one
host that passes `conversationId` (`CanvasContent` inside `canvas/index.tsx`).
The two other hosts — the Library's markdown detail viewer and the Settings
system-prompt editor — pass no conversation, have no canvas pane in reach, and
keep their own behaviour unchanged: no click handling, no hover strip, and (the
Library viewer, which sets no codec) the pre-existing double-click on a link
still opens it with `window.open`. The canvas host renders no double-click
handler at all. `useCanvasPane()`'s `null` answer is the existing spelling of
"no pane here" and the same rule the transcript anchor uses.

## Targets: resolving an href against the document

A transcript anchor is standalone (no document around it), so its classifier
(`classifyHref`) names only URLs and `file://` URLs and calls every relative
token `other`. A canvas document is a file on disk, so a RELATIVE destination
has a root to resolve against: the document's own directory.

One pure resolver translates an anchor's raw `href` attribute and the
document's path into the existing `LinkTarget` shape:

| href shape | result |
|---|---|
| `http(s)://…` | `{ kind: "url" }` (same as the classifier) |
| `file://…` (local host) | `{ kind: "file", target: <path> }` |
| `~/…` | `{ kind: "file", target: "~/…" }` — the probe and the openers already expand the tilde |
| `/abs/path` | `{ kind: "file", target: "/abs/path" }` |
| `brief.md`, `./brief.md`, `../topics/brief.md` | `{ kind: "file", target: <normalized absolute path under the document's directory> }` |
| `brief.md#part`, `brief.md?raw=1`, `../a.md#x` | `{ kind: "file", target: <the path before the first `#` or `?`> }` — a fragment or query names a place inside the destination file, not part of its path |
| `#heading`, `mailto:`, other schemes, relative with no resolvable document path | `other` — unchanged, inert |

The fragment/query strip applies to the RELATIVE branch only: a URL's fragment
is the browser's (`https://x/y#z` stays whole), and `file://` URLs and rooted
paths keep the classifier's answer untouched. The split happens before percent
decoding, so a `%23` in a relative path is a literal `#` in the file's name.

Percent-encoding is decoded once, fail-safe, the same way `link-actions.ts`
does it for `file://` (`%20`, `%25`, `%C3%A9`, a malformed `%2` left verbatim).
The RAW `getAttribute("href")` is read — never the anchor's `.href` property,
which Chromium resolves against the renderer's base URL.

## The click

`clickDecision`'s matrix, unchanged, with the canvas pane always in reach for
this host:

- a local file → `openPathInCanvas(conversationId, resolved)`; a `false`
  answer (no viewer, a directory, a read that failed, a path known gone) falls
  back to `openLocalTarget(resolved)` — the OS default app and its own refusal
  toast;
- a URL → `openUrlTarget(href)` (the system browser, the same refusal
  surface the transcript uses);
- a drag that ends on the link (`selectionTouches(anchor)`) does not open:
  the reader was selecting text, not pressing the link;
- a click with `detail > 1` (the second press of a double-click) does not open
  again; the canvas host renders NO `dblclick` handler (the old
  `dblclick` → `window.open` handler is scoped to the hosts with no pane —
  the Library markdown viewer keeps it);
- Option/Alt+click is NOT intercepted: it places the caret inside the link
  so its text and destination stay editable through the existing link dialog.
  It is no longer the ONLY way to edit a link — the strip offers `Edit link`
  (see below);
- every press the app handles calls `preventDefault()`, so the anchor's own
  default navigation never runs inside the renderer.

## The hover toolbar

The same strip the transcript raises (`FloatingToolbar` chrome, the same
labels, icons and per-state matrix from `linkToolbarModel`/`canvasActionFor`),
without Quote and Speak, which are transcript actions. A URL gets `Copy link` +
`Open in browser`; a local file gets `Copy path` + `Open in canvas` (when the
pane has a viewer for it) + `Open in default app` + `Open folder`; a missing
path keeps the model's reason note; a type with no viewer keeps the model's
single `Open`; `other` raises nothing.

- Subject: the anchor under a pointer that has rested on it for the same
  `HOVER_DWELL_MS` the transcript uses. One strip at a time.
- Probe: `probeTarget`/`probeTargets` (the same cache and `window.api.probeFiles`
  bridge), asked for the RESOLVED path so the strip's liveness is the file's.
  A URL target is never probed.
- Placement: above the link, flipped below when there is no room OR when the
  link is not on its block's first line (the transcript's round-1 mid-row rule:
  the block is `anchor.closest("p,li,h1,h2,h3,h4,h5,h6,blockquote,td,th,dt,dd,pre,figcaption")`,
  falling back to the editor root), clamped to the editor's scroll viewport,
  hidden when the link's line leaves the viewport; the pointer can cross the
  gap to the strip without dismissing it, while a pointer that leaves the
  window (`pointerout` with no `relatedTarget`) dismisses it. Escape dismisses
  it; a non-collapsed selection yields to the editor's own
  `TextSelectionControls`.
- Copy copies the target the press acts on: the resolved path for a local file,
  the href for a URL. `Copied` belongs to the press and to that visit: the
  subject changing clears it, so a second hover of the same link starts
  un-pressed.
- `Edit link` (`ui.chat.canonical.link_actions.edit_link`) LEADS the strip, and
  only this strip has it: how to edit a link is a property of the canvas
  surface (a document whose text can be rewritten), not of the target, so it is
  rendered beside `linkToolbarModel`'s matrix and the transcript's matrix stays
  byte-identical. Pressing it dismisses the strip, selects the anchor's own
  text in the editor, and opens the existing `InsertLinkDialog` pre-filled with
  that text and the anchor's RAW `getAttribute("href")` (never the resolved
  `.href` property). Apply rewrites that anchor's `href` and text IN PLACE and
  reports the content change; Cancel (Escape, backdrop, the Cancel button)
  writes nothing and hands focus and the selection back to the editor root.
- Keyboard (round 1, design D2): the editor's root is its one tab stop and its
  anchors are not focusable, so the link under the caret is read from the
  selection. `Shift+F10` and the `ContextMenu` key raise the strip and focus
  its first button; `Tab` does the same when the caret is inside a link, EXCEPT
  inside a list item, where the editor's own Tab rule (indent) wins. There is
  no trap: Tab off the last button walks on out of the strip, `Shift+Tab` off
  the first button returns to the editor root, and Escape inside the strip
  `preventDefault()`s, closes it and returns focus to the editor root. A strip
  that holds focus is the keyboard's: pointer movement neither dismisses it
  nor swaps its subject, and clearing a subject a focused strip holds moves
  focus to the editor root rather than unmounting the focused button to
  `<body>`. A focus-out from the strip (focus leaving it) or a non-collapsed
  selection dismisses it. `FloatingToolbar` cancels `mousedown`, so a pointer
  press never puts focus into the strip (and a pointer-raised strip is still
  dismissed by pointer-out).

## Invariants

- The editor element is an undo scope (`data-undo-scope`); any attribute write
  in its subtree counts as a content change. Classification happens at
  interaction time — nothing is written into the document's DOM.
- No new second copy of the classifier, matrix, probe or effects: the resolver
  is the one new rule, and the toolbar consumes the existing model (extended
  only by the option to omit Quote, defaulting to today's behaviour).
- All copy through `t()`, every supported locale (existing
  `ui.chat.canonical.link_actions.*` keys where the model already provides the
  label).

## Non-goals

The Library markdown viewer and the Settings system-prompt editor; the
read-only artifact text preview and `ReadOnlyCanvasText` (CodeMirror text, not
markdown); in-document `#heading` scrolling; any backend change.

## Implementation notes

- **The pane is built from `conversationId`, not `useCanvasPane()`.** The canvas
  host (`CanvasContent`) does not mount `CanvasPaneProvider` (only the canonical
  transcript does), so `useCanvasPane()` answers `null` inside the canvas editor.
  The editor treats its own `conversationId` prop as the pane in reach — the
  same signal the design names for the surface boundary — and builds the same
  `CanvasPane` opener shape (`{ openInCanvas: (path) => openPathInCanvas(conversationId, path) }`)
  for the click handler and the strip, so both reach `openPathInCanvas`
  identically. With no `conversationId` (Library viewer, Settings prompt editor)
  there is no pane and nothing changes.
- **A URL press in the canvas is the app's, not the browser's.** `clickDecision`
  answers `browse` for a URL because a transcript URL anchor relies on its own
  browser default. The canvas editor cancels that default on every press it
  handles (design: "every press the app handles calls `preventDefault()`"), so
  a URL is followed with `openUrlTarget` and the `selectionTouches` drag guard
  is applied to it explicitly before that call; `clickDecision` still owns the
  drag hold for a local file.
- **`HOVER_DWELL_MS` and `LINK_TOOLBAR_ATTR` moved to `link-actions.ts`** (still
  re-exported from `use-link-subject.ts`, so the transcript's imports are
  unchanged): the canvas strip needs the same dwell and marker without importing
  a transcript hook module into the canvas.
- **Round-1 remediation, placement (design D1).** `measure()` derives the link's
  block with `anchor.closest(LINK_ROW_SELECTOR) ?? editor` and passes `row` +
  `belowWhenOffFirstLine: true` to `placeQuoteControl`, so a link off its
  block's first line gets the strip BELOW it (the transcript's rule,
  `quote-anchor.ts`). The placement effect depends on a primitive
  `modelKey` (`actions ids + note`) instead of the fresh `model` object, so it no
  longer tears down its scroll/resize listeners and ResizeObservers on every
  render (design D4). A subject whose anchor is detached (`!isConnected`, an
  external repaint of the editor's body) is cleared on measure. `pointerout`
  with no `relatedTarget` (the pointer left the window) dismisses rather than
  reading the corridor's anchor box as still hovered.
- **Round-1 remediation, keyboard and focus (design D2).** The container
  listens for `keydown` (Tab / Shift+F10 / ContextMenu), `focusout` (focus
  leaving the strip dismisses it) alongside the pointer events; the document
  listener answers Escape only for keys whose target is outside the strip. A
  keyboard raise sets a pending-focus ref that a layout effect honours once the
  strip has a placement (an `invisible` strip cannot take focus); the strip's
  own `onKeyDown` answers Escape with `preventDefault()`, dismisses, and focuses
  the editor root. `clearSubject` moves focus to the editor root when the strip
  held it, and pointer events are ignored while the strip has focus.
- **Round-1 remediation, editing and host parity (design D3 and code review
  MAJOR 2).** `CanvasLinkToolbar` takes `onEditLink` from the editor, which
  selects the anchor's text and opens `InsertLinkDialog` seeded from
  `getAttribute("href")`; `handleInsertLink` updates `editingLinkRef`'s anchor in
  place (codec or not) and `closeLinkDialog` restores focus and the selection on
  a cancelled edit. The pre-existing `insertLink` handler now seeds from
  `getAttribute("href")` too (it was reading the resolved `.href` property).
  The old `onDoubleClick` handler is kept as
  `handleExternalDoubleClick` and mounted only when `canvasPane` is null, so the
  Library viewer's double-click → `window.open` works as before while the
  canvas host renders no double-click handler.
