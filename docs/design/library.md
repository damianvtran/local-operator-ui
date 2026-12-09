# Library — Blended-Inset Editorial Gallery, Detail Viewer, and Performance Contract

Status: **Target design spec** (incoming — not yet shipped on `main`). On
`main`, Library still mounts its `192px` left `LibraryFilterRail`
(`data-library-rail=""` / `data-library-filter-rail=""`), mobile filter
`<Sheet>` (`data-library-filter-sheet=""`), resting `448px` right dock, and
unconditional `data-glass-split=""`. Shipped pins preserved across this redesign
(such as `data-library-header=""` on the gallery top header, `bg-surface`
`rowCurrent` grounding, `data-lo-pane-edge-cues=""`, and `USER_CONTENT_CLASS`)
are called out explicitly below.

Read with: [`docs/branding.md`](../branding.md) (design contract),
[`docs/AGENTS.md`](../AGENTS.md) (workspace checklist), and
[`docs/design/wysiwyg-editor.md`](./wysiwyg-editor.md) (shared Markdown editor
target contract used inside Library Detail).

This spec defines the incoming blended-inset Library redesign, which renders
artifacts, documents, images, code, spreadsheets, presentations, HTML pages,
audio, and video collected across conversations inside one full-width blended
inset. It retires the current `192px` left filter rail, mobile filter sheet,
empty `448px` right placeholder dock, uniform `16:10` glyph cards, and
oversized `128x96` list thumbnails in favor of a quiet two-layer borderless
header, content-first editorial cards, a compact list view, a spacious blended
detail viewer with a collapsible Info drawer, and an end-to-end sub-30 ms query
and instant-load caching architecture.

---

## 1. Blended-Inset Shell & Layout Geometry

- **Single full-width inset (`<WorkspaceFrame>`).** The route root carries
  `data-library-page=""` and `data-glass-region="canvas"` directly on the
  seamless `bg-canvas` ground. The target shell removes the permanent left
  filter rail and mobile filter `<Sheet>`.
- **No empty right placeholder dock.** When no asset is selected, the gallery
  occupies 100% of the inset width (reclaiming `640px` over the retired
  `192px` rail + `448px` empty dock).
- **Conditional split dock & narrow replacement.**
  - When wide (`dockEligible`) and an asset is selected, the route mounts
    `<ResizableDivider>` + `<aside data-library-dock="" data-glass-region="pane">`
    holding `<LibraryPreview>`, and applies `data-glass-split=""` on the root
    only while the docked pane is mounted.
  - When narrow (`!dockEligible`) or expanded (`?full=1`), `<LibraryPreview
    standalone />` replaces the gallery inside the inset rather than overlaying
    it.
- **Scroll edges & scrollbar placement.** The results scroll container
  (`data-library-results=""`, `aria-busy={listing.isLoading || listing.isFetching}`)
  carries `data-lo-pane-edge-cues=""` and `[scrollbar-gutter:stable]` so paired
  top and bottom fades activate only when content scrolls past an edge and the
  scrollbar stays pinned to the far trailing edge without reflowing columns.
  The borderless top header stays outside the scroller so fades never dim
  controls.
- **Zero `transition-*` or `animate-*` on scrollers.** Pinned by
  [`scripts/scrollbar-activity.test.mjs`](../../scripts/scrollbar-activity.test.mjs).

---

## 2. Quiet Two-Layer Borderless Header

Modeled on the borderless Notifications toolbar
([`notifications.md`](./notifications.md)), separated from scrolling cards by
spacing and `data-lo-pane-edge-cues` with zero `border-b` wall:

- **Gallery top header wrapper (`<header data-library-header="">`):** keeps the
  shipped `data-library-header=""` hook on the gallery route's top header
  container (mounted even when no asset is selected), directly containing
  `<PageHeader variant="compact" />`, the primary toolbar row, and the
  conditional status/chip row (including `data-library-building=""` as a direct
  child) immediately preceding the sibling container that wraps
  `[data-library-results]`. This preserves the shipped DOM contracts
  (`building.parentElement === header`,
  `header.nextElementSibling?.contains(results)`, and `[data-library-page]
  [data-library-header]` in
  [`scripts/library-page.cases.mjs`](../../scripts/library-page.cases.mjs) and
  [`scripts/mac-proof-capture.test.mjs`](../../scripts/mac-proof-capture.test.mjs)).
- **Accessible route identity.** `<PageHeader variant="compact" />` emits an
  `sr-only` `<h1>` with zero visual height so the first visible band in the
  inset is the functional toolbar.
- **Primary row (`h-10`, single line, `px-6 pt-3 pb-1`, `data-library-toolbar=""`):**
  - **Start — horizontal scrollable category tabs:** `All`, `Images`,
    `Documents`, `Presentations`, `Spreadsheets`, `Code`, `Sound`, `Video`,
    `Other`. Tabs scroll horizontally without wrapping; the active tab uses a
    quiet `bg-row-selected` / ink step without heavy bordered boxes, and counts
    use muted `tabular-nums`.
  - **End (`ms-auto flex items-center gap-1.5`):**
    - **Search input:** `240px` desktop measure (`w-52 sm:w-60`, `h-8`,
      `rounded-full`), whisper `bg-ink/[0.04]` fill with zero resting border,
      `data-library-search=""`, and an inline clear button when non-empty.
    - **Compact `Filters` popover:** quiet `ghost` trigger (`SlidersHorizontal`
      icon + active filter count indicator when non-default) opening a
      borderless floating `Popover` (`data-lo-floating`, `bg-elevated
      shadow-overlay`) grouping **Scope** (`Final` / `All`), **Source**
      (`Generated` / `Created` / `Mentioned`), **Status** (`Favorites` /
      `Highlighted` / `Unorganized`), and **Tags** (compact searchable list
      with counts).
    - **Sort menu:** `ghost` `DropdownMenu` trigger.
    - **View toggle:** compact segmented Grid / List control (`h-8`,
      `data-glass-well=""`).
    - **Quiet Librarian trigger:** mounted inside a reserved
      `data-library-librarian-track=""` slot (`data-library-librarian=""`) with
      a subtle status indicator or unorganized count badge, opening a compact
      borderless popover with `Organize now`, `Pause` / `Resume`, `Open
      Librarian`, and last-run age.
- **Conditional slim status/chip row (mounted only when active):**
  - Dismissible active-filter chips (Category, Source, Status, Tag, Session,
    Scope when non-default) plus `Clear all`.
  - Indexing progress indicator (`data-library-building=""`) while
    `state === "building"`.
  - Inline partial-refetch warning (`data-library-partial-error=""`) when a
    background refresh fails while cached rows stay readable.

---

## 3. Editorial `@container` Masonry Grid & Card Previews

### 3.1 Container-Driven Deterministic Masonry

The results container declares `@container` and scales columns smoothly with
available inset width (including when the detail dock opens or closes):

| Container width | Columns |
|---|---|
| `< 440px` | 1 |
| `>= 440px` (`@[440px]`) | 2 |
| `>= 680px` (`@[680px]`) | 3 |
| `>= 960px` (`@[960px]`) | 4 |
| `>= 1280px` (`@[1280px]`) | 5 |
| `>= 1560px` (`@[1560px]`) | 6 |

**Why deterministic shortest-column distribution instead of CSS `columns-*`.**
Pure CSS multi-column layouts flow top-to-bottom per column, which causes
already-visible items to jump across columns whenever infinite scroll appends
page 2. A lightweight deterministic shortest-column distributor assigns each
asset sequentially into `colCount` flex columns using known content-aware
aspect ratios (measured via `ResizeObserver` on the container). This preserves
left-to-right chronological reading order, prevents column jumping on
`loadMore`, and keeps scroll anchored to the active or top visible card when
dock open/close changes column count.

### 3.2 Card Surface, Zero Stacked Metadata, and Hover Fade Mask

- **Surface & selection contract:** Every grid card (`data-library-card-id`)
  renders `rounded-2xl bg-surface` with a subtle hairline ring
  (`border-ink/[0.06]` light / `border-ink/[0.07]` dark, zero shadow at rest).
  Grounding cards and list rows on `bg-surface` satisfies the `rowCurrent`
  surface contract pinned by
  [`scripts/chat-sidebar-selection.test.mjs`](../../scripts/chat-sidebar-selection.test.mjs).
  Nothing lifts, scales, or translates on hover.
- **Zero stacked metadata walls underneath grid cards.** File size, dates,
  source paths, tags, and conversation lists never stack beneath a masonry
  card; they live in compact List View and the Detail Viewer's collapsible Info
  drawer.
- **Hover gradient fade mask preventing title jump.** Non-image cards share a
  single-line `40px` (`h-10`) internal top header (`KindGlyph` + truncated
  title). Floating trailing hover actions (Favorite heart + `...` menu) fade in
  over the header on hover or `:focus-within` while the title applies a logical
  trailing-edge CSS mask (`mask-image: linear-gradient(to left, transparent 0,
  transparent 52px, black 76px)` in LTR, mirrored to `to right` in RTL) so
  revealed buttons never shift or reflow the title text. Favorited assets show
  a persistent subtle `data-library-favorite-mark=""`.
- **Skeleton cards:** Loading states carry `data-library-skeleton=""` matching
  the mixed editorial aspect ratios.

### 3.3 Content-Aware Aspect Ratios & Rich Preview Tiers

| Kind | Aspect ratio | Card header | Preview body |
|---|---|---|---|
| **Image** | Clamped natural `0.65..1.8` (fallback `4:3`) | Headerless full-bleed | Cached WebP via `/thumbnail`; floating top-end hover actions over a subtle top gradient scrim |
| **Markdown** | `4:5` portrait | `40px` internal header + hover fade | Scaled mini heading + muted body/bullet lines from `preview.meta` (YAML frontmatter stripped) |
| **Code** | `4:5` portrait | `40px` internal header + hover fade | Tinted mini code sheet with language pill + up to 14 monospace lines (lightweight regex tinting, zero per-card CodeMirror mount) |
| **PDF** | `4:5` portrait | `40px` internal header + hover fade | Document page sheet with title + page-1 excerpt + subtle bottom-end `N pages` pill |
| **DOCX** | `4:5` portrait | `40px` internal header + hover fade | Embedded `docProps/thumbnail.*` via `/thumbnail` when `has_thumbnail === true`, else headings + excerpt sheet |
| **Plain text** | `4:5` portrait | `40px` internal header + hover fade | Clean monospace/body excerpt lines with soft bottom fade |
| **Spreadsheet** | `16:9` landscape | `40px` internal header + hover fade | Mini data grid (`headers` + up to 4x4 `rows`, `tabular-nums`, optional `+N sheets` pill) |
| **Presentation (PPTX)** | `16:9` landscape | `40px` internal header + hover fade | Embedded `docProps/thumbnail.*` via `/thumbnail` when `has_thumbnail === true`, else 16:9 slide card with slide-1 title, excerpt, and `N slides` badge |
| **HTML** | `16:9` landscape | `40px` internal header + hover fade | Mini page frame with `<title>` / `<h1>` + visible body excerpt (scripts/styles stripped) |
| **Video** | `16:9` landscape | `40px` internal header + hover fade | Sunken media stage with centered play glyph + duration pill |
| **Audio** | `16:7` compact | `40px` internal header + hover fade | Tactile inline `SoundPlayer` waveform well + duration |

### 3.4 Additive Wire Contract & Backwards Compatibility

All preview enrichment is strictly additive on existing routes
(`GET /v1/desktop/library/assets`, `GET /v1/desktop/library/assets/{asset_id}`,
`GET /v1/desktop/library/assets/{asset_id}/thumbnail`):

- `preview.snippet?: string | null` — plain-text card excerpt (`<= 600` chars).
- `preview.meta?: DesktopLibraryPreviewMeta | null` — structured per-format
  payload (`<= 2 KiB` JSON) covering `markdown`, `code`, `text`, `spreadsheet`,
  `pdf`, `pptx`, `docx`, and `html`.
- `preview.has_thumbnail?: boolean` — `true` when `/thumbnail` serves a raster
  preview (images, plus PPTX/DOCX carrying embedded `docProps/thumbnail.*`).
- **Bounded occurrences:** list responses return at most the 5 most-recent
  `occurrences` per row alongside exact `session_count`; detail responses
  return full `occurrences` (defensively capped at 200).
- **Graceful degradation:** against an older backend where `snippet`, `meta`,
  and `has_thumbnail` are absent, the UI calls `/thumbnail` only when
  `asset.preview.has_thumbnail ?? (asset.kind === "image")` (zero spurious 404
  storms) and renders clean typographic/skeleton fallbacks.

---

## 4. Compact List View

`LibraryRow` replaces oversized `128x96` thumbnails with dense scannable rows
on `bg-surface`:

- **Row geometry:** `48px` (`h-12`) rows with `36x36` `rounded-lg` thumbnail or
  kind glyph.
- **Columns:** **Name** (`flex-1 truncate` + favorite mark), **Kind** (`w-24`,
  `text-ink-muted`), **Source / Conversation** (`w-40 hidden @md:block
  truncate`), **Size** (`w-20 text-end tabular-nums`), **Modified**
  (`w-24 text-end tabular-nums`), **Tags** (compact pill + `+N`), and trailing
  `LibraryAssetMenu`.
- **Memoization:** `LibraryCard`, `LibraryRow`, and `LibraryCardPreview` are
  wrapped in `React.memo` with stable memoized callbacks so scrolling or opening
  a detail pane avoids full-list re-renders.

---

## 5. Spacious Blended Detail Viewer & Collapsible Info Drawer

`<LibraryPreview>` (`data-library-preview=""`) eliminates the retired ~180 px
stacked metadata/description/tag header wall in favor of a single slim header
and a collapsible Info drawer:

- **Slim `44px` (`h-11`) borderless 3-column detail header:**
  - **Start:** Back (`ChevronLeft` standalone) or Close (`X` docked) +
    `KindGlyph` + single-line inline-editable title (click to edit; Enter or
    blur commits).
  - **Center:** Conditional live-file status pill (`data-library-file-live=""`)
    only when the backing file changed or went missing on disk.
  - **End:** Compact `ghost` icon actions — Open externally, Reveal in file
    manager, Download, Favorite heart, **Info** drawer toggle (`Info` icon),
    Expand (when docked), and `LibraryAssetMenu`.
  (Note: `data-library-header=""` belongs strictly to § 2's gallery top header,
  not to `<LibraryPreview>`'s detail header.)
- **Seamless blended `<LibraryViewer>` body:** fills remaining height directly
  on the inset ground with zero `bg-sunken` wrapper box and strictly one scroll
  container:
  - **Editable Markdown:** mounts `<WysiwygMarkdownEditor surface="transparent"
    measure={expanded ? "fill" : "reading"} />` directly — zero `bg-sunken`
    outer scroll container and zero redundant `Library / ...` breadcrumb
    (see [`wysiwyg-editor.md`](./wysiwyg-editor.md)).
  - **Read-only Markdown:** uses `.lo-markdown` (from
    `features/chat/components/markdown.css`) with `USER_CONTENT_CLASS` and
    matching `720px` / `980px` reading measure.
  - **Code:** renders `<ReadOnlyCanvasText privateContent tabStop edgeCues
    searchable />` (CodeMirror 6 syntax highlighting across all 59 themes, line
    numbers, virtualization, and `Cmd/Ctrl+F` search).
  - **Plain text:** memoized UTF-8 decode rendered in `<pre>` carrying
    `USER_CONTENT_CLASS`.
  - **Spreadsheet:** memoized `XLSX.read`, multi-sheet tab bar when
    `SheetNames.length > 1`, proper base-26 column headers (`A..Z`, `AA..`),
    and opaque `bg-sunken` sticky column strip on glass.
  - **PPTX:** sets `phase: "ready"` immediately once `renderer.load(bytes)`
    resolves so slide 1 paints instantaneously, then progressively populates
    the thumbnail strip in cancellable idle batches of 4 prioritized around the
    active slide (never applying `rtl:-scale-x-100`).
- **Collapsible Info Drawer (`LibraryInfoDrawer`):** toggled via the header
  `Info` icon (and auto-opened via `focusRequest` when the user triggers
  "Edit metadata" or "Edit tags" from an asset menu). Houses editable
  description, `InlineTagEditor`, `display_path` + Copy path, file facts (kind,
  size, dimensions/duration, created/modified), origin and organized state,
  lock toggle, and clickable source conversations (`occurrences`).
- **Footer:** collapsible `<LibraryTrajectory data-library-trajectory="" />`
  and `<LibraryComposer>` resolving image bytes lazily on send from the shared
  LRU media cache rather than re-fetching full image bytes on mount.

---

## 6. Instant-Load Caching & Backend Performance Budget

### 6.1 Backend Performance Budget (`damianvtran/local-operator`)

Measured against a 50,000+ asset SQLite catalog (schema v4, in-place v3 -> v4
migration in `< 500 ms`):

| Operation | p95 Target | Architectural Mechanism |
|---|---|---|
| `list_assets(scope="final", limit=60)` | `< 15 ms` | Single-snapshot `list_bundle()`, O(1) `idx_counts` total, zero `LEFT JOIN assets` |
| `list_assets(scope="all", limit=60)` | `< 25 ms` | `idx_counts` total + composite `(is_final, last_ts DESC, asset_id DESC)` index |
| Filtered / sorted listings (`origins`, `favorite`, `organized=False`, `sort=size\|name`) | `< 25 ms` | `origins_mask` bitmask + mirrored `favorite`, `organized_at`, `session_count` on `idx_assets` + covering/partial indexes (zero `json_each` scans) |
| `librarian_stats()` (`GET /v1/desktop/librarian`) | `< 5 ms` | `store.librarian_counts()` over `idx_counts` + partial `idx_assets_organized_sort`, dispatched via `asyncio.to_thread` |
| `MetadataStore.stats()` (`library` tool) | `< 10 ms` | Partial index `idx_assets_organized_at` + `asyncio.to_thread` dispatch |
| Concurrent `/health` under Library load | `< 50 ms` max stall | Zero blocking file `stat`/`read_bytes` or SQLite reads on the FastAPI event loop |

- **Hybrid derived previews (`idx_previews`):** the background `library-thumbs`
  worker owns all durable `idx_previews` and sharded `thumbs/<key[:2]>/` writes
  (priority deque nudged for visible `page_ids`, startup sweep ordered
  `is_final DESC, last_ts DESC`, bounded archive/XML/PDF read caps, denylist
  enforcement, negative-cache stamps on corrupt files). `service._list()` adds
  a strictly read-only in-memory fast-path for cold local text/markdown/code/
  csv/html files (`< 256 KiB`, max 12 rows, `15 ms` wall-clock cap, zero SQLite
  writes on GET).
- **Lazy authoritative `assets` writes:** derived stubs are never eagerly
  inserted during indexing or read-only `get_asset()`; one-time chunked
  compaction prunes pure derived stubs while preserving user-edited, tagged,
  chatted, and organized rows.

### 6.2 Frontend Caching, Preloading & Zero-Flash Navigation

- **Shared LRU media cache (`library-media-cache.ts`):**
  - Thumbnail cache: max `160` entries / `32 MiB` budget, storing persistent
    `objectUrl`s created once and revoked only on LRU eviction (zero repeat IPC
    or Blob churn on scroll or route return).
  - Content cache: max `24` entries / `48 MiB` budget with in-flight promise
    deduplication keyed by `assetId:revision` (shared between `ImageViewer` and
    `LibraryComposer`).
  - Concurrency limiter: max `4` concurrent thumbnail IPC reads with
    `AbortSignal` cancellation for cards that unmount while queued.
- **Zero-flash React Query transitions:** `useLibraryAssets` sets
  `placeholderData: keepPreviousData` and `staleTime: 30_000` (`15_000` for
  detail, preserving `refetchInterval: 2000` while `state === "building"`).
  Single-asset writes patch `detail(id)` and cached list pages in place rather
  than calling `invalidateQueries({ queryKey: libraryKeys.all })`.
- **Preloading & state retention:** `LibraryPage` uses `preloadableImport` +
  idle preload when `features.library` is enabled; sidebar nav hover/focus
  preloads both the chunk and listing query; card hover prefetches detail after
  a `75 ms` debounce; module-level view memory restores exact scroll offset and
  raw search input across `/library` <-> `/chat` switches; `useLibraryFileWatch`
  suppresses state updates when `mtimeMs`, `sizeBytes`, and `missing` are
  unchanged.

---

## 7. Invariants & Verification

- **Preserved vs retired hooks (shipped pins kept across the incoming
  redesign):** `data-library-page`, `data-library-header` (on § 2's gallery top
  header wrapper, directly parenting `data-library-building` and preceding the
  results container), `data-library-building`, `data-library-results`,
  `data-library-toolbar`, `data-library-search`, `data-library-card-id`,
  `data-library-favorite-mark`, `data-library-skeleton`, `data-library-dock`,
  `data-library-preview`, `data-library-file-live`, `data-library-librarian`,
  `data-library-librarian-track`, `data-library-partial-error`, and
  `data-library-trajectory`. Only the filter-rail hooks (`data-library-rail`,
  `data-library-filter-rail`, and `data-library-filter-sheet`) are retired when
  the target redesign lands.
- **Logical RTL & privacy:** all directional padding, margin, and hover fade
  masks use logical properties (`ms-`/`me-`/`ps-`/`pe-`/`start-`/`end-` +
  `rtl:` gradient flip); all user-authored text previews carry
  `USER_CONTENT_CLASS` (`scripts/autocapture-privacy.test.mjs`).
- **59-theme & Window Glass parity:** semantic role tokens only, zero hardcoded
  hex/rgb values, verified via `pnpm check-themes`, Light / Dark / Window Glass
  and RTL (`ur`) frames at narrow (`760px`), standard (`1280px`), split dock
  (`1440px`), and expanded (`?full=1`) widths.
