# Agent notes — workspace layout and chrome

Use this checklist alongside the [branding contract](branding.md), which owns
geometry, material and interaction rationale, and the surface specs under
`docs/design/`:

- [Library](design/library.md) *(target design spec, incoming)* —
  blended-inset gallery shell, editorial masonry cards, rich preview tiers,
  compact list view, detail viewer, Info drawer, and caching/query budgets.
- [Markdown WYSIWYG editor](design/wysiwyg-editor.md) *(target design spec,
  incoming)* — shared full-bleed editor across Library Detail, Right Canvas,
  and Settings System Prompt.
- [Notifications](design/notifications.md) *(shipped)* — borderless
  Notifications layout shipped in `v0.72.0` (`#2303`), with follow-up `#2306`
  on `main`.

## Primary workspace and rails

- **One rounded, unbordered [Shared inset](branding.md#shared-inset-for-primary-pages).**
  Use `WorkspaceFrame` across route states. Chat, Agent Hub, Library, Projects
  and Notifications share that boundary, not a common layout. Settings and
  Agents frame only their content, with even gutters beside their edge-to-edge
  secondary rails. Do not nest frames, add canvas backing, outline layout
  regions, add arbitrary horizontal divider walls (`border-b`) under toolbars,
  or turn layout columns into a card grid.
- **Borderless inset primary pages.** Notifications ships this pattern on
  `main`: seamless `bg-canvas` inside `WorkspaceFrame`, `PageHeader
  variant="compact"` (`sr-only` h1), quiet `ghost` / `tonal` toolbar controls,
  and spacing + `data-lo-pane-edge-cues` instead of toolbar `border-b` rules.
  For Library (incoming target contract in [design/library.md](design/library.md);
  `main` still ships the route-local left filter rail and resting right dock
  until that PR lands), target a compact top toolbar filter popover instead of
  a permanent left rail, hide empty right docks until an asset is selected, and
  do not stack metadata walls underneath grid cards (keep metadata in compact
  list rows and collapsible Info drawers).
- **Keep the app sidebar full height and visually calm.** At an edge-to-edge
  rail, the box that paints the ground also owns title-bar clearance, outside
  the scroller. Use the shared rail top cue (`data-lo-sidebar-edge-cues` in the
  app sidebar), not an inset band or a border. A legacy flush join may have one
  `PanelEdge`; no seam where an inset gutter already separates the grounds.
  Navigation icons rest neutral in `text-ink-dim`, conversation and launcher
  rows rest in `text-ink-muted` without cards or pills, and
  `SidebarSectionHeading` renders in quiet sentence case (`font-normal
  text-ink-dim text-meta`, no uppercase CSS transform).
- **Fade the inner scroll edges, not the frame.** Use `data-lo-pane-edge-cues`
  for the paired cues where content can scroll further; use `="bottom"` when a
  pinned top section header would be dimmed (for example Notifications sticky
  group bands) and keep controls out of the mask. Chat uses its own transcript
  cue and keeps the composer outside the scroller. Never put `transition-*` or
  `animate-*` on a scroll container (`scripts/scrollbar-activity.test.mjs`).
  When Library or Notifications detail cannot fit beside its list, replace the
  list instead of floating the dock over it.

## Minimal top chrome, Overview card, WYSIWYG and composer

- **Minimal 40px outer workspace header (`[data-workspace-header]`).** Chat
  keeps its conversation avatar/title/inline rename and minimal trailing
  controls in the outer 40px band directly above `.workspace-frame`, with zero
  heavy top workspace tab bar and zero right icon panel rail (both retired in
  v0.70.0). Leave empty space draggable (`data-titlebar-drag`) and reserve
  `data-titlebar-no-drag` for full interactive hit areas. When Right Canvas is
  docked, promote its floating pill tabs (`RightCanvasTabStrip surface="header"`)
  into `[data-workspace-header-canvas-tabs]` directly above the docked canvas
  column; blend the docked canvas onto `bg-canvas` (solid) or
  `data-glass-region="pane"` (glass). Native Browser owns its separate outer
  tab/address chrome and native `WebContentsView.setBorderRadius` clipping.
- **Centered chat inset, floating Overview card, and left checkpoint ticks.**
  Keep `<CanonicalTranscript>` full width inside the inset so the transcript
  and composer remain dead-center (`centerDeltaPx = 0`) and the scrollbar stays
  flush at the far trailing edge. Render `OverviewCard` as an always-floating
  264px top-right surface (`end-3.5`, `gutter` / `balanced` / `overlay` tiers)
  that yields ephemerally when narrow, when Right Canvas overlays, or on an
  empty New Chat splash — with `ghost`/`tonal` controls, hover-reveal right
  chevrons, single-line subagent/PR rows with hover cards, and collapsed
  secondary sections (`monitors`, `wakes`, `mcp`). Keep `CheckpointRail` user
  ticks on the inline-start edge (`start-3`), user turns only.
- **Shared Markdown WYSIWYG (incoming target contract in
  [design/wysiwyg-editor.md](design/wysiwyg-editor.md)).** Preserve the shipped
  `inRightCanvas` / gated `data-glass-plane` / `data-undo-scope` / table
  padding pins; target seamless `surface="transparent"` blending in Library
  Detail and docked Right Canvas (single plate in Settings System Prompt) with
  zero double-boxed scrollers, clickable full-bleed inline gutters, a slim
  borderless toolbar (`ghost` `TextStyleDropdown`), one unified borderless
  floating `SelectionBubbleToolbar` (`data-lo-floating` + `shadow-overlay`),
  and a `/` `SlashCommandMenu`.
- **Quiet, visible states and opt-in Window glass.** Workspace chrome controls
  rest without paper or stroke; keep hover and `:focus-visible` outlines clear
  without moving rows or controls, and suppress `:active` flashes on
  `aria-disabled` ghost/tonal controls. Window glass is **off by default** on
  new installs (opt-in on macOS): use `data-glass-panel="subtle"` for calm
  in-flow glass panels and preserve `isolation: isolate` on `.workspace-frame`
  and scroll-masked lists.
- **Keep the [Nested dock](branding.md#composer-the-nested-dock) matte in Chat.**
  Status above; context shelf and writing well in one dock; staged files and
  draft actions in the editor. Frost/gloss is subtle, strips specular ridges
  and drop halos over glass, and must not change glass coverage or add a
  resting or focus frame. Keep visible caret and control focus.

For public asset reuse, follow the [signature helix](branding.md#signature-helix-optional-brand-motion)
contract: optional decorative motion with a complete static fallback.
