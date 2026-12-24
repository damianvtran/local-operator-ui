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
stay exactly as they are. `useCanvasPane()`'s `null` answer is the existing
spelling of "no pane here" and the same rule the transcript anchor uses.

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
| `#heading`, `mailto:`, other schemes, relative with no resolvable document path | `other` — unchanged, inert |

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
  again; the old `dblclick` → `window.open` handler is removed;
- Option/Alt+click is NOT intercepted: it places the caret inside the link
  so its text and destination stay editable through the existing link dialog;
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
- Placement: above the link, flipped below when there is no room, clamped to
  the editor's scroll viewport, hidden when the link's line leaves the
  viewport; the pointer can cross the gap to the strip without dismissing it.
  Escape dismisses it; a non-collapsed selection yields to the editor's own
  `TextSelectionControls`.
- Copy copies the target the press acts on: the resolved path for a local file,
  the href for a URL.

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
