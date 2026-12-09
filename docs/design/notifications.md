# Notifications — Borderless Blended-Inset Layout

Status: **Shipped** — borderless layout shipped in `v0.72.0` (`#2303`, commit
`468a193427`), with follow-up text-only `Esc` hint polish (`#2306`, commit
`5b9457adfd`) landed on `main` after `v0.72.0`.

Read with: [`docs/branding.md`](../branding.md) (design contract) and
[`docs/AGENTS.md`](../AGENTS.md) (workspace checklist).

Notifications is the reference implementation for borderless inset primary
pages: seamless `bg-canvas` ground inside `<WorkspaceFrame>`, zero horizontal
divider walls, a height-locked `40px` toolbar across filter and selection
modes, borderless `ghost`/`tonal` controls, `0px` vertical spine drift across
LTR and RTL, a recessed borderless `From` metadata card, flush narrow sticky
detail header geometry, and complete `:active` suppression on inert
`aria-disabled` controls.

---

## 1. Inset Shell, Vertical Cadence & Zero Divider Walls

Implementation:
[`notifications-page.tsx`](../../src/renderer/src/features/notifications/components/notifications-page.tsx).

- **Root ground:** `<div data-notifications-page="" data-glass-region="canvas">`
  fills `<WorkspaceFrame>` directly on seamless `bg-canvas`.
- **Compact route identity & `12px` top inset:** `<PageHeader variant="compact"
  />` renders an `sr-only` `<h1>` (absolutely positioned, zero flex gap) inside
  the top band wrapper `px-6 pt-3 pb-1` (`12px` top inset, `24px` inline inset,
  `4px` bottom breathing room). The toolbar is the first visible row in the
  inset, eliminating the redundant page-title row.
- **`0px` top and bottom-left horizontal lines:**
  - Zero `border-hairline border-b` under the toolbar (`Toolbar` separates from
    the list via `mt-1.5` spacing alone).
  - Zero `border-hairline border-t` above `LowHiddenFooter` (`mx-3 px-3 pt-2
    pb-5`).
  - Zero horizontal hairline separator (`h-px bg-hairline`) inside conversation
    group headers (trailing `Dismiss session` separates by `flex-1` whitespace).
- **Split gap & detail margins:** wide split mode separates list and detail
  with `gap-3` (`12px`) rather than a stroke; detail panel uses `me-6 mb-5`
  wide and `mx-6 mb-5` narrow.

---

## 2. Locked `40px` Toolbar & Trailing Controls

`Toolbar` renders `data-notifications-toolbar="filters"` at rest and replaces
itself in place with `data-notifications-toolbar="selection"` while any row is
checked:

- **Locked `40px` height (`min-h-10 py-1`):** both filter and selection modes
  share `min-h-10` (`40px`), guaranteeing `0px` vertical jump on the list below
  when toggling selection mode.
- **Trailing group (`data-notifications-toolbar-trailing=""`, `ms-auto gap-1.5`):**
  persists in both modes and holds:
  - **Conditional `N new` back-to-top chip (`data-notifications-back-to-top=""`):**
    `Button variant="tonal" size="sm"` (`28px` height, matching filter chips so
    mounting never grows the toolbar). Clicking resets to the top with an
    instant `scrollTo({ top: 0 })` (never smooth scroll, which triggers scroll
    anchoring and stops short while prepending late rows).
  - **Refresh button (`data-notifications-refresh=""`):** `Button
    variant="ghost" size="icon-sm"` (`28px`, `text-ink-dim hover:bg-row-hover
    hover:text-ink`).

---

## 3. Borderless `ghost` & `tonal` Control Grammar

Every secondary bordered `Button variant="secondary"` on the page and detail
pane was retired in `#2303`:

- **Segmented `Unread` / `All` radiogroup (`data-glass-well=""`):** recessed
  `rounded-md bg-sunken p-0.5` track; segments are `h-7 rounded-sm px-2.5
  text-meta` with `bg-elevated font-medium text-ink` active and `text-ink-dim
  hover:text-ink` inactive. The unread tally renders as a plain `tabular-nums`
  numeral (`font-normal text-ink-dim text-meta-sm`) inside the segment rather
  than a nested badge pill.
- **Filter dropdown chips (`Kind`, `Priority`, `From`, `Group`):** `Button
  variant="ghost" size="sm"`. At default value: `font-normal text-ink-dim`
  label + `text-ink-muted` value (`FilterChipText`) + `size-3! text-ink-dim`
  chevron. When non-default: steps up to `bg-row-selected font-medium text-ink`
  (`hover:bg-accent-wash`) without drawing a border.
- **Quiet toolbar actions:** `Mark all read`, `Dismiss all`, bulk `Mark read` /
  `Mark unread` / `Dismiss`, `Review asks`, and `Clear` all use `Button
  variant="ghost" size="sm"` (`font-normal text-ink-muted hover:bg-row-hover
  hover:text-ink`).
- **Text-only `Esc` shortcut hint (`#2306`):** inside the selection-mode
  `Clear` button, `<kbd className="ms-1 text-ink-dim text-meta">Esc</kbd>`
  stays plain muted text — never an unedged `bg-sunken` plate that collides
  with the ghost button's hover fill.
- **`tonal` secondary CTAs:** reserved for standalone calls to action (`Show
  all`, `Clear filters`, `Retry`, `N new` back-to-top, and withheld
  deleted-conversation actions in the detail pane).

---

## 4. `0px` Vertical Spine Alignment Across LTR & RTL

The toolbar's select-all checkbox and every row's lead slot (unread dot at rest
swapping to checkbox on hover/focus/selection) align on one exact vertical
spine with `0px` horizontal drift in both LTR and RTL:

| Surface | Inline-start geometry | Slot width | Center coordinate |
|---|---|---|---|
| **Toolbar select-all slot** | Header wrapper `px-6` (`24px`) | `size-5` (`20px`; `pointer-coarse:size-11`) | `24 + 10 = 34px` |
| **Notification row lead cell** | Scroller `ps-3` (`12px`) + row `px-3` (`12px`) | `w-5` (`20px`) | `12 + 12 + 10 = 34px` |
| **Skeleton row lead cell** | Container `ps-3` (`12px`) + row `px-3` (`12px`) | `w-5` (`20px`) | `12 + 12 + 10 = 34px` |

All horizontal insets use logical utilities (`ps-3 pe-1.5`, `ms-auto`, `me-6`),
so the `34px` spine mirrors identically from the right edge in RTL locales
(such as `ur`). Inside each row
([`notification-row.tsx`](../../src/renderer/src/features/notifications/components/notification-row.tsx)),
`FIRST_LINE_CELL` sizes the lead cell, priority glyph (`w-4`), and trailing
action slot to the title's exact first-line height (`19.5px`) so controls never
drift vertically on multi-line rows.

---

## 5. List Rows, Sticky Group Bands & Scroll Cues

- **Inset pill rows (`NotificationRow`):** `min-h-14` (`56px` floor),
  `rounded-md px-3 py-2.5 gap-2.5` inside `gap-0.5` groups (`not-first:mt-2`).
  Unread titles use `font-medium text-ink`; read titles use `font-normal
  text-ink-muted`. High-priority notify items wear a borderless `warning`
  badge (`border-0 font-medium`); repeat counts wear `Badge
  variant="attentionQuiet"`. Row hover actions (`RowAction`) hover onto
  `hover:bg-row-selected`.
- **Compact `28px` sticky group headers:** `sticky top-0 z-[1] h-7 rounded-sm
  bg-canvas px-3 font-medium text-ink-dim text-meta` carrying
  `data-glass-plane="band-backdrop"` so rows scrolling beneath never bleed
  through on solid themes or Window Glass; collapsible headers keep a `min-h-6`
  (`24px`) interactive target.
- **Scroll cues & far-right scrollbar:** the list scroller
  (`data-notifications-list=""`) carries `data-lo-pane-edge-cues="bottom"` (so
  sticky group headers at `top-0` are never dimmed by a top fade) and
  `[scrollbar-gutter:stable]` flush at the far trailing edge.

---

## 6. Detail Pane, Recessed `From` Card & Narrow Sticky Header

Implementation:
[`notification-detail.tsx`](../../src/renderer/src/features/notifications/components/notification-detail.tsx).

- **Quiet empty state (`DetailEmpty`):** centered `18px` `Bell` (`text-ink-dim`)
  over a single muted prompt line.
- **Recessed `From` metadata card (and orphan-ask status/action card):**
  separates by stepping one ground down from its host pane with zero border —
  `bg-canvas` when mounted on the Notifications page's `surface` panel, and
  `bg-surface` when mounted inside the drawer's `elevated` sheet.
- **Narrow sticky header geometry:** when `narrow` is true, the detail scroller
  omits top padding (`narrow ? "pt-0" : "pt-5"`) so the sticky top action bar
  (`sticky top-0 z-10 -mx-6 shrink-0 px-6 pt-3 pb-2` on the pane's own ground
  `bg-surface` or `bg-elevated`) sits flush at `y=0` with no negative top
  margin colliding with the title underneath it.
- **Detail action hierarchy:** primary `Open conversation` keeps `primary` when
  live and steps to withheld `tonal` when the conversation is deleted;
  `Mark read/unread`, `Dismiss`, `From`-card `Dismiss all`, and orphan-ask
  `Dismiss` render as quiet `ghost` controls; orphan-ask withheld `Send` and
  `Decline` use `tonal`.

---

## 7. Inert `aria-disabled` `:active` Suppression (OD6)

Native `:disabled` suppresses `:active` automatically in Tailwind, but
`aria-disabled="true"` (used where controls remain focusable for tooltips or
screen-reader explanations, such as `writesPaused`, deleted conversations, or
ask-only selections with `dismissableCount === 0`) does **not**. Without
explicit overrides, `Button variant="ghost"` flashes `active:bg-accent-wash
active:text-accent` when clicked while inert, and `tonal` flashes its pressed
step.

Every `aria-disabled` action on Notifications therefore suppresses both hover
and active feedback explicitly:

- **Inert `ghost` controls** (toolbar `Mark all read`, bulk `Mark read` /
  `Mark unread` / `Dismiss`, detail `Mark read/unread` / `Dismiss`, `From`-card
  `Dismiss all`, orphan-ask `Dismiss`):
  `text-ink-disabled hover:bg-transparent hover:text-ink-disabled
  active:bg-transparent active:text-ink-disabled` (or `aria-disabled:*`
  variants).
- **Inert `tonal` controls** (deleted-conversation `Open conversation`,
  orphan-ask withheld `Send` / `Decline`):
  `text-ink-disabled hover:bg-sunken active:bg-sunken`.

---

## 8. Verification & Guard Tests

- [`scripts/notifications-page-pill.test.mjs`](../../scripts/notifications-page-pill.test.mjs)
  pins OD6 inert `:active` suppression across every toolbar and detail control,
  D1 locked `min-h-10` toolbar height across filter/selection modes, and `N new`
  pill behavior.
- [`scripts/notifications-detail-asks-pane.test.mjs`](../../scripts/notifications-detail-asks-pane.test.mjs)
  pins detail pane / narrow sticky layout and embedded asks behavior.
- Visual verification covers Light (`localOperatorLight`), Dark
  (`localOperatorDark`), Window Glass, narrow split replacement, and RTL (`ur`)
  verifying `0px` spine drift and `0px` filter/selection vertical jump.
