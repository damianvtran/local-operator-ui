# Shared Markdown WYSIWYG Editor — Blended Surface & Controls Contract

Status: **Target design spec** (incoming — not yet shipped on `main`).
Already-shipped pins on `main` (`inRightCanvas ? "bg-transparent" : "bg-canvas"`,
gated `data-glass-plane={glassSurface ? "clear" : undefined}`,
`data-undo-scope="true"`, zero `transition-*`/`animate-*` on scrollers, logical
table cell padding `[&_:is(th,td)]:pe-4` / `:last-child:pe-0`, accessible
toolbar `aria-label`s, and borderless `data-lo-floating` + `shadow-overlay`
surfaces) are preserved verbatim; the new `surface`/`chrome` props, full-bleed
clickable inline margins, ghost `TextStyleDropdown`, unified
`SelectionBubbleToolbar`, `/` `SlashCommandMenu`, 6-level heading scale, dotted
editing links, translucent code washes, and hairline blockquotes are the
incoming target contract.

Read with: [`docs/branding.md`](../branding.md) (design contract),
[`docs/AGENTS.md`](../AGENTS.md) (workspace checklist), and
[`docs/design/library.md`](./library.md) (Library Detail host target spec).

[`WysiwygMarkdownEditor`](../../src/renderer/src/features/chat/components/canvas/wysiwyg-markdown-editor.tsx)
is the single shared rich-text Markdown editor mounted across three hosts:

1. **Library Detail Viewer** (`MarkdownAssetView` in `library-viewers.tsx`) —
   editable Markdown files inside Library's blended inset or docked pane.
2. **Right Canvas Markdown Tab** (`canvas-content.tsx`) — live collaborative
   document editing beside Chat (docked blended inset or narrow overlay sheet).
3. **Settings System Prompt** (`system-prompt-editor.tsx`) — Rich Text mode for
   agent/workspace system prompts inside the Settings dialog.

Every visual, interaction, and source-guard invariant below applies uniformly
across all three hosts so editing feels identical everywhere in the app.

---

## 1. Host Surface & Single-Scroller Architecture

### 1.1 Blended Surface Contract (`surface` & `inRightCanvas`)

`WysiwygMarkdownEditor` exposes two backwards-compatible optional props:

- `surface?: "canvas" | "transparent"` (default `"canvas"` outside Right Canvas)
- `chrome?: "toolbar" | "minimal"` (default `"toolbar"`; both modes mount the
  floating selection bubble and `/` slash command menu)

| Host | Ground & Props | Resulting Surface |
|---|---|---|
| **Library Detail Viewer** | `surface="transparent"`, `measure={expanded ? "fill" : "reading"}` | Renders directly inside Library's `flex-1 min-h-0` pane on the inset ground — zero outer `bg-sunken` wrapper, zero `Library / ...` breadcrumb, strictly one scrollbar |
| **Right Canvas (docked)** | `inRightCanvas` -> `bg-transparent`, `measure="reading"` | Blends directly into docked Right Canvas (`bg-canvas` solid, `data-glass-region="pane"` on glass) |
| **Right Canvas (narrow overlay)** | `inRightCanvas` -> `bg-transparent`, `measure="reading"` | Blends cleanly over the solid `bg-elevated` overlay sheet |
| **Settings System Prompt** | `surface="transparent"` inside one `rounded-xl border border-hairline/60 bg-canvas` dialog plate | Eliminates the retired double-ground `bg-surface`-around-`bg-canvas` box while keeping `aria-label`, `inert`, `codec`, and `sourceVersion` unchanged |

**Window Glass plane rule:** never emit an unconditional
`data-glass-plane="clear"`. Always gate on active glass
(`data-glass-plane={glassSurface ? "clear" : undefined}`), and preserve the
exact `inRightCanvas ? "bg-transparent" : "bg-canvas"` fallback branch required
by [`scripts/right-canvas-tabs.test.mjs`](../../scripts/right-canvas-tabs.test.mjs).

### 1.2 Full-Bleed Clickable Inline Margins

Instead of boxing editable text inside a fixed centered `max-w-160` inner
column (where clicking in the left or right margin did nothing and scrollbars
could sit awkwardly inside wrappers), the editor applies full-bleed responsive
inline padding directly on the scroll/content surface:

- **Reading measure (`measure !== "fill"`):**
  `padding-inline: max(24px, calc((100% - 720px) / 2))`
- **Fill measure (`measure === "fill"`):**
  `padding-inline: 24px`

This guarantees three properties simultaneously:

1. Clicking anywhere in the left or right margin focuses the editor cleanly.
2. The scrollbar always pins to the far trailing edge of the pane.
3. Strictly one scroller (`editorContentRef`) owns vertical scroll, with zero
   `transition-*` or `animate-*` utilities on that scroll container
   ([`scripts/scrollbar-activity.test.mjs`](../../scripts/scrollbar-activity.test.mjs)).

---

## 2. Quiet Chrome, Floating Selection Bubble & `/` Slash Menu

### 2.1 Slim Borderless Inline Toolbar

- **No divider wall:** the `h-9` (`36px`) inline toolbar drops the retired
  `border-hairline/50 border-b` line and separates from the document through
  quiet spacing and scroll-driven edge fade cues.
- **Ghost text-style trigger:**
  [`TextStyleDropdown`](../../src/renderer/src/features/chat/components/canvas/wysiwyg/text-style-dropdown.tsx)
  replaces the bordered `<Select>` trigger with a whisper-quiet borderless
  ghost button (`border-0 bg-transparent shadow-none hover:bg-row-hover h-7
  px-2 text-body-sm text-ink-muted hover:text-ink`), keeping Radix keyboard
  navigation and its accessible `aria-label`.
- **Inline code formatting (`Cmd/Ctrl+E`):** included in primary text formats,
  wrapping/unwrapping `<code>` via the Range/Selection API with clean Markdown
  backtick round-tripping in `htmlToMarkdown`.
- **Honest active pressed states:** `updateFormattingState` detects enclosing
  `<ul>`, `<ol>`, and `ul.contains-task-list` / `li.task-list-item` so Bullet
  list, Numbered list, and Checklist buttons accurately reflect `aria-pressed`
  and `ACTIVE_TOGGLE_CLASS`.
- **Preserved accessible labels:** toolbar and overflow controls retain exact
  `aria-label` strings (`undo`, `redo`, `insert_image`, `more_formatting`)
  pinned by
  [`scripts/system-prompt-dialog.test.mjs`](../../scripts/system-prompt-dialog.test.mjs).

### 2.2 Unified `SelectionBubbleToolbar`

Inside `WysiwygMarkdownEditor`, a single unified `SelectionBubbleToolbar`
replaces raw `<TextSelectionControls>` (eliminating dual-popover collisions
when text is highlighted) and mounts whenever `!reviewState && !draft?.disabled`:

- **Floating surface contract:** renders as a borderless floating panel per
  [`docs/branding.md#floating-panels`](../branding.md#floating-panels) —
  `data-lo-floating=""` + `bg-elevated shadow-overlay rounded-xl px-1.5 py-1`
  with **zero `border-*` utility and zero second `shadow-*` utility**
  ([`scripts/floating-surface-no-border.test.mjs`](../../scripts/floating-surface-no-border.test.mjs)).
- **Clamped positioning:** anchored to `Range.getBoundingClientRect()` and
  clamped inside `scrollableContainerRef`.
- **Selection preservation:** every button calls `onMouseDown={(e) =>
  e.preventDefault()}` so pointer clicks never collapse the active DOM
  `Selection`; Link and Image dialogs snapshot the active `Range` into
  `selectionRef` before opening.
- **Control groups (separated by one subtle hairline divider):**
  - **Formatting:** compact `TextStyle`, `Bold`, `Italic`, `Inline Code`,
    `Strikethrough`, `Link`.
  - **AI & actions:** `Ask AI` (`onEdit`, when `document.path` is present),
    `Refer` (when `document.path` is present), `Copy`, and `Read aloud`.

### 2.3 `/` `SlashCommandMenu`

- **Trigger:** typing `/` at the start of an empty line or after whitespace
  opens a lightweight popover anchored to the caret rect.
- **Floating surface contract:** wears `data-lo-floating=""` + `bg-elevated
  shadow-overlay rounded-xl py-1 w-56` (zero border, zero second shadow).
- **Commands & keyboard flow:** supports `ArrowUp` / `ArrowDown` / `Enter` /
  `Escape` and live substring filtering over `Heading 1`, `Heading 2`,
  `Heading 3`, `Bullet list`, `Numbered list`, `Checklist`, `Quote`,
  `Code block`, `Table`, `Divider`, and `Image`.
- **Atomic undo & observer isolation:** executing a command removes the
  `/query` trigger text and inserts the block transform in one undo snapshot
  (`undoManagerRef.current?.saveCurrentState()`). Both `SelectionBubbleToolbar`
  and `SlashCommandMenu` mount **outside** `[data-undo-scope="true"]` so
  opening or repositioning popovers never triggers `MutationObserver` undo
  entries.

---

## 3. Editorial Typography & Prose Tokens

All typography and structural surfaces use semantic theme roles so every
element clears contrast floors across all 59 palettes (light, dark, and
contrast presets) and Window Glass:

| Element | Styling Contract | Rationale |
|---|---|---|
| **Headings `H1`–`H6`** | Distinct 6-level scale: `H1 1.5em` (`font-semibold tracking-tight mt-7 mb-2.5`), `H2 1.25em` (`font-semibold tracking-tight mt-6 mb-2`), `H3 1.15em` (`font-semibold mt-5 mb-1.5`), `H4 1em` (`font-semibold mt-4 mb-1`), `H5 0.9375em` (`font-medium mt-3 mb-1`), `H6 0.875em` (`font-medium text-ink-muted mt-3 mb-1`); `:first-child { mt-0 }` | Eliminates flat `H2 == H3` / `H4 == H5` steps and establishes clear editorial hierarchy |
| **Body & paragraphs** | `my-2.5 leading-[1.68]` | Generous arm's-length reading rhythm matching desktop prose |
| **Lists & checklists** | `my-2.5 ps-6` (logical start padding); checkboxes use `accent-accent rounded-xs` | Clean LTR/RTL mirroring using the semantic accent role token without custom heavy widget chrome |
| **Links (while editing)** | `underline decoration-dotted decoration-ink-dim underline-offset-3 text-ink hover:text-accent hover:decoration-accent` | Distinguishes links cleanly from body prose without loud neon-accent clutter while drafting |
| **Inline `<code>`** | `bg-ink/[0.06] px-1 py-0.5 rounded-xs font-mono text-[0.875em]` | Translucent palette-ink wash stays legible on solid light, solid dark, and Window Glass without opaque slabs |
| **Code blocks (`<pre>`)** | `rounded-lg border border-hairline/60 bg-ink/[0.04] p-3.5 font-mono text-mono-sm` | Calm, glass-safe machine-voice surface |
| **Blockquotes** | `border-s-2 border-ink/25 ps-3.5 py-0.5 text-ink-muted bg-transparent` | Quiet hairline start rule instead of heavy filled boxes |
| **Horizontal rules (`<hr>`)** | `my-5 border-0 border-t border-hairline/70` | Subtle section break |
| **Tables** | Vertical-borderless, horizontal hairline dividers only; logical cell padding `[&_:is(th,td)]:pe-4` and `[&_:is(th,td):last-child]:pe-0` | Calm editorial tables with exact RTL parity |

---

## 4. Dark, Light & Window Glass Parity

- **Zero hardcoded hex/rgb values:** every fill, rule, and ink step resolves
  from Tailwind role tokens (`text-ink`, `text-ink-muted`, `text-ink-dim`,
  `bg-canvas`, `bg-elevated`, `bg-ink/[0.06]`, `bg-ink/[0.04]`,
  `border-hairline`).
- **Window Glass:** when active in docked Right Canvas or Library Detail, the
  editor surface carries `data-glass-plane="clear"` so the enclosing
  `data-glass-region="pane"` or `"canvas"` owns the single alpha layer; code
  washes use relative `bg-ink/[...]` steps rather than opaque fills; floating
  popovers (`SelectionBubbleToolbar`, `SlashCommandMenu`) inherit
  `data-lo-floating`'s translucent overlay blur and darkened contact shadow.

---

## 5. Mandatory Source-Guard Contracts

Any edit to `wysiwyg-markdown-editor.tsx` or its subcomponents must keep these
existing test pins green without weakening them:

| Guard Test | Pinned Invariant |
|---|---|
| [`scripts/right-canvas-tabs.test.mjs`](../../scripts/right-canvas-tabs.test.mjs) | Preserves `'inRightCanvas ? "bg-transparent" : "bg-canvas"'` fallback and forbids unconditional `'data-glass-plane="clear"'` |
| [`scripts/scrollbar-activity.test.mjs`](../../scripts/scrollbar-activity.test.mjs) | Preserves `data-undo-scope="true"` on `[data-wysiwyg-editor-root]` and forbids `transition-*` / `animate-*` on any scroll container |
| [`scripts/rtl-layout.test.mjs`](../../scripts/rtl-layout.test.mjs) | Preserves `[&_:is(th,td)]:pe-4` and `[&_:is(th,td):last-child]:pe-0` on WYSIWYG tables; logical `ps-`/`pe-`/`ms-`/`me-` utilities throughout |
| [`scripts/system-prompt-dialog.test.mjs`](../../scripts/system-prompt-dialog.test.mjs) | Preserves exact accessible `aria-label` values for `undo`, `redo`, and `insert_image` |
| [`scripts/floating-surface-no-border.test.mjs`](../../scripts/floating-surface-no-border.test.mjs) | Every `shadow-overlay` floating bubble/menu wears `data-lo-floating` with zero `border-*` and zero second `shadow-*` |
