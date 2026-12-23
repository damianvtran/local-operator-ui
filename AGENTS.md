# AGENTS.md

`AGENTS.md` governs checkout, isolation, security, required CI, approvals,
merge/release, install and public notes. `guide://delivery` governs
scope/allocation and review convergence; it does not relax validation.

## Repository Context

- Project: `local-operator-ui`
- Stack: Electron + React + TypeScript, **Tailwind v4 + shadcn** (migrating off MUI 6 + Emotion)
- Primary branch for releases: `main`
- Version source of truth: `package.json` (`version`)
- Release tag format: `v<semver>` (example: `v0.12.8`)
- Package/build tooling: `pnpm` scripts in `package.json`

## General Project Guidelines

- **Full-auto end-to-end feature ownership:** You own every feature or fix you
  work on end-to-end through review, merge, and release — full-auto unless a
  human explicitly opted into the loop (an explicit hold/review request, an
  unapproved destructive/irreversible/spend/new-trust-boundary action, or a true
  human-only gate). Never hunt for, ask for, or wait on a "feature owner",
  "area owner", "domain owner", "branch owner", "service owner", "security
  owner", or "platform owner"; never ask peer agents for permission to do your
  work; and never reach out to humans to ask operational, codebase, or ownership
  info they would not know. When open PRs, branches, or active sessions show
  another agent actively working on overlapping code or resources right now,
  collaborate directly as peers to avoid conflicts without taking over their
  in-progress edits or waiting on their permission.
- Keep changes scoped to the requested task; do not refactor unrelated areas or
  revert/overwrite unrelated user changes.
- Never launch the app in a way that takes the operator's window focus. Every
  agent-driven run names a window mode (see *Running the app without taking the
  operator's focus*).
- Prefer small, explicit commits with clear conventional messages; run the
  narrowest relevant checks for touched code before finalizing.
- Follow existing Biome and TypeScript conventions; no emojis in code, comments,
  UI copy, or commit messages.
- **Claims must stay current and honest:** when a constant moves (for example,
  the chat column floor is `172px`, not `220px`), update comments and guarantees
  compiled against the old value in the same change. Every pin states *why*; a
  refusal is not a frame and an unknown is not a pass; when a guard and a
  constant disagree, ask which is right; an "all"/"anywhere" claim requires an
  actual sweep. Log the expectation before the reading and let failures surface
  in public (see *What a capture may claim*).

## Design and branding — read before any visual change

**[Branding and design system](docs/branding.md) is the design contract.** Read
it before changing any visual surface, and read § 7 before touching anything
that renders agent output. See also the [workspace checklist](docs/AGENTS.md)
and the blended-inset surface specs:
[Notifications](docs/design/notifications.md) (shipped),
[Library](docs/design/library.md) (target spec, incoming), and
[Markdown WYSIWYG editor](docs/design/wysiwyg-editor.md) (target spec, incoming).

- **Name roles, never colours.** Use semantic tokens (`bg-surface`,
  `text-ink-muted`, `border-control`) — never hex values or `theme.palette.*` in
  ported files. If a value maps to no role, add the role to the contract rather
  than working around it.
- **Fifty-nine themes are user-selectable.** Brand identity ports as roles with
  contrast floors, not brand green forced everywhere; only the two
  `localOperator*` palettes are the brand.
- **`hairline` vs `border-control`.** `hairline` is for decorative rules;
  `border-control` is the sole boundary of a control and carries a 3:1 contrast
  floor.
- **Follow the [Floating panels](docs/branding.md#floating-panels) contract**
  for pickers, dialogs, and floating cards: shared borderless treatment, subtle
  palette-driven gradient, one `shadow-overlay`, preserving Window glass and
  focus. In-flow cards get no shadow.
- **Disabled changes colour, never opacity. Focus is `outline`, never
  `box-shadow`** (scroll containers with `overflow: hidden` clip box-shadow
  rings).
- **Nothing lifts, scales, or translates on hover.** Hover is a colour step.
- **Attention counts use the shared accent badge; totals use the subtle
  numeral** (`AttentionBadge` in
  `src/renderer/src/shared/components/ui/attention-badge.tsx`).
- **Agent output has a hierarchy** (§ 7): a question for the user is the most
  prominent element; internal reasoning is hidden by default; a completed action
  is one quiet line, not a card.
- **Keep the [Nested dock](docs/branding.md#composer-the-nested-dock) out of the
  transcript scroller.** Keep activity above it, the shelf separate from the
  editor, and staged files inside the editor (full previews are dialogs).
  Preserve compact access, local focus indicators, and the transcript anchor. Do
  not give the dock floating elevation or a resting/focus frame; matte changes
  must not alter Window glass coverage.
- **Use one [Shared inset](docs/branding.md#shared-inset-for-primary-pages)**
  for the primary workspace, not a card per column. Keep edge-to-edge rails,
  title-bar controls, and inner scroll cues distinct. Primary pages keep
  borderless `bg-canvas` surfaces with `ghost`/`tonal` controls and zero
  horizontal divider walls (shipped in Notifications; incoming target contract
  for Library's rail/dock removal).
- **Window glass is off by default** (`defaultEnabled: false`, opt-in on macOS;
  [Window glass](docs/branding.md#window-glass-translucency-off-by-default-opt-in-where-supported)).
  In-flow glass panels use `data-glass-panel="subtle"` (palette-derived recessed
  lane tone, never over-bright ink veils), and `.workspace-frame` plus
  scroll-masked lists keep `isolation: isolate` to prevent vibrancy tearing.
- Write copy in sentence case (including `SidebarSectionHeading` — quiet
  `font-normal text-ink-dim text-meta`, no uppercase transform). Monospace is
  machine voice only.

### Where colour comes from

One source, two consumers: `src/renderer/src/shared/themes/palettes/*.ts` holds
one `ThemePalette` object per selectable theme (59 today). MUI consumes them as
hex (for `alpha()` call sites), and Tailwind consumes CSS variables generated
from the same objects. After editing any palette run `pnpm gen-themes`; never
hand-edit `src/renderer/src/styles/themes.generated.css`.

`pnpm check-themes` enforces freshness and contrast floors over component
triples (ground + fill + border + ink) rather than token pairs. **Adding a
component with its own fill and border means adding a row to `CONTROLS` in
`src/shared/theme-engine/contract-tables.mjs`** (shared between the renderer's
composition engine and `scripts/contrast-contract.mjs`) — green output about an
unlisted component is not evidence about it. `pnpm check-themes` also runs the
contract across the four non-Standard contrast presets
(`scripts/check-contrast-presets.mjs`: Soft, Gentle, Strong, High).

### Shared inset for primary pages

Use one [Shared inset](docs/branding.md#shared-inset-for-primary-pages) at the
route body boundary. The outlet keeps the frame through loading, error, and
content. Ordinary routes spend native clearance before their frame. Settings and
Agents keep their secondary rail edge-to-edge and their content frame evenly
inset; each column spends the clearance once inside its ground, outside its
scrollport. Keep the drag lane/band out of controls and do not add a second pad
to nested content. Trim redundant route headings, not selected-item or
conversation context, instructions, or feedback.

Share the frame, not the page layout: keep pane grounds, sticky bands, focus,
and local scroll ownership. Keep Notifications borderless on `bg-canvas`
(spacing + `data-lo-pane-edge-cues` instead of toolbar `border-b` rules);
Library follows the same borderless inset direction in its incoming target spec
([`docs/design/library.md`](docs/design/library.md) — `main` still ships
Library's route-local left filter rail and resting right dock until that PR
lands). Chat's outer 40px header (`[data-workspace-header]`, plus docked Right
Canvas pill tabs) and Browser's tab/address rails stay outside their own body
frame; the outlet never wraps those bodies again. Team Bridge mounts its left
rail in the shell and takes the outlet frame on the right. Browser clips its
live `WebContentsView` directly via native `setBorderRadius` matching
`--workspace-frame-radius`. Keep the embedded Chat Browser inside Chat's
`<WorkspaceFrame>`. Source checks are not rendered or native verification.

### Panels run to the window edge

These rules cover genuine edge-to-edge chrome, shell rails, and documented
legacy routes, not columns inside a Shared inset.

- **A full-height edge-to-edge panel starts at y0, including under the invisible
  titlebar.** Use `panel-flush` on a full-height route root and `panel-top-pad`
  on a full-height panel column (`src/renderer/src/styles/index.css`). Clearance
  is **padding inside the panel**, never an inset or top margin. **The element
  wearing `panel-top-pad` must be the same box that paints the panel's ground**
  (an ungrounded padded wrapper creates a visible band; a content column inside
  a grounded `panel-flush` ancestor needs no second ground). Ordinary Shared
  inset routes use a shell-owned boundary below the lane; do not add panel
  padding to other framed routes.
- **Full screen keeps the same rule with a smaller inset.** Every OS and chrome
  mode resolves `--chrome-strip-h` to `--chrome-fullscreen-top` (`8px` in
  `src/renderer/src/styles/index.css`) rather than `0`, with no transition
  (flips in the same frame as `data-chrome-fullscreen`). Legacy panel grounds
  still reach y0 while the drag lane and route band hide. Verified by
  `scripts/chrome-fullscreen-inset.test.mjs`.
- **Separate panels by ground value; a panel's edge may carry at most one
  `PanelEdge` seam, never a border.** Use `PanelEdge`
  (`src/renderer/src/shared/components/common/panel-edge.tsx`, positioned 1px
  `hairline` at 75%, per
  [edge-to-edge rail rules](docs/branding.md#edge-to-edge-rails-and-legacy-flush-panels)).
  An inset gutter replaces the seam; a new `border-l`/`border-r` on a panel is a
  regression.
- **Translucent panels and sticky headers must occlude what scrolls beneath
  them** (use the panel's ground and theme blur so rows never bleed through).
- **Scrollbars sit in the gutter outside the content measure** so text does not
  reflow when a scrollbar appears.

### Shared inset chat workspace

Follow the [Shared inset design contract](docs/branding.md#shared-inset-chat-workspace).
Keep native chat chrome edge-to-edge in the single borderless 40px outer
`[data-workspace-header]` band (avatar/title/inline rename + minimal trailing
controls; zero heavy top workspace tab strip and zero right icon panel rail).
Inset the shared chat and docked Right Canvas frame below it, using the shared
clearance once with no panel seams, card backing, border, or shell shadow. When
Right Canvas is docked, blend it onto `bg-canvas` (solid) or
`data-glass-region="pane"` (glass) and promote its floating pill tabs into
`[data-workspace-header-canvas-tabs]` above the canvas column, preserving drag
exclusions, hit areas, and focus. Keep `<CanonicalTranscript>` full width so
transcript and composer stay dead-center (`centerDeltaPx = 0`) with the
scrollbar flush at the far trailing edge, render `OverviewCard` as an
always-floating top-right surface (`gutter` / `balanced` / `overlay` +
ephemeral canvas space-yield), and keep `CheckpointRail` user-only ticks on the
inline-start edge (`start-3`). Keep sidebar glyphs neutral (`text-ink-dim`),
rows and Teams/Agents launchers muted (`text-ink-muted`), section headings in
sentence case, transcript fades in the scroller, and the Nested dock matte
without changing its geometry or glass coverage.

Use the [Shared inset evidence](docs/branding.md#shared-inset-evidence) checks
for visual changes; hidden renderer captures do not prove native clicks or drag.

### One trap worth knowing

Always route `className` through `cn` from `@shared/lib/utils`
(`src/renderer/src/shared/lib/utils.ts`). It registers custom scales with
`tailwind-merge`; without it, a type step and an ink role in the same call
collide and one is dropped silently.

## Internationalization: mandatory policy

### Internationalization maintainer pointer

**No new user-facing copy ships unkeyed, and no new feature ships in English
only.** These rules are gates, not aspirations. Read
[`docs/I18N.md`](docs/I18N.md) for the contributor HOWTO and audit-evidence
contract.

- **All user-facing copy goes through `t()`.** No hardcoded strings in JSX text,
  props, `aria-label`, `placeholder`, `title`, `alt`, toasts, dialogs, menus, or
  window copy. English is just another catalogue; there is no direct-string path.
- **Every key, every language.** `i18n/languages.json` is the machine-readable
  manifest of supported languages, shared byte-for-byte with the core repo; read
  it rather than inferring from directories. Every new or changed key must exist
  in every language whose status is `supported` — including languages added
  later. A feature is not done until localized in all of them.
- **Idiomatic, never literal.** Translations are produced by an LLM translator
  and reviewed by a different, independent auditor agent - never the same agent.
  Routine PR deltas (≤ ~30 new/changed keys) batch that work: one translator
  pass across all changed locales, then one independent consolidated auditor
  pass across them; per-locale splits are for bulk migrations (> ~50 keys) or a
  new language. Batching changes the shape of the work, not what is required:
  the second audit, per-(locale, namespace) receipts and the coverage/evidence
  gates all stay in full.
  Follow the core glossary and each locale's style guide; preserve placeholders,
  ICU syntax, plural/select arms and `<Trans>` tags exactly. RTL locales follow
  the direction rules and must never contain manual bidi control characters.
- **Adding a language** requires a manifest row, style guide, mirrored
  `src/i18n/catalogues/<locale>/` namespaces preserving English keys/ICU args,
  regeneration (`bundledCatalogues`, where `en` aliases `bundledEnglish`),
  audited ledger rows for every namespace, and coordinated backend activation.
  **Removing one** is a product decision, never an autonomous cleanup.
- **Generated files are hands-off.** Never hand-edit `src/i18n/keys.gen.ts` or
  generated locale data; regenerate via `node scripts/i18n/generate.mjs`.
- **Core & single owner of language:** `src/i18n/` owns typed catalogues, ICU
  `t()`, and formatters (`registerCatalogue(locale, messages)` layers over
  bundled English fallback); React bindings live in
  `src/renderer/src/shared/i18n/`. The backend `language` setting is the sole
  owner (General Settings writes it via `settings.edit`; UI reads the resolved
  tag from `GET /v1/capabilities` when `features.i18n` is advertised; `auto`
  follows the backend OS-locale resolver). Pre-negotiation fallback is the
  last-confirmed cache (`src/renderer/src/shared/i18n/last-language.ts`), then
  `navigator.language`, then `en`. Never add a localStorage preference or a
  production `setLocale()` override. Resolved-language changes invalidate cached
  queries via `refreshServerLocalizedQueries`.
- **Adding strings:** put stable semantic `ui.<area>.<name>` keys in
  `src/i18n/catalogues/en/ui.<area>.json` (optional sibling
  `ui.<area>.context.json` for translator context), use ICU placeholders instead
  of string concatenation, run `node scripts/i18n/generate.mjs`, and commit
  `src/i18n/keys.gen.ts`.
- **Gates:**
  - `pnpm check-i18n` runs `check-i18n:catalogues` (`scripts/i18n/generate.mjs
    --check`, `scripts/i18n/check-duplicates.mjs`,
    `scripts/i18n/check-strings.mjs`, `scripts/i18n/ledger-check.mjs`,
    `scripts/i18n/context-parity.mjs`), `check-i18n:added-strings`
    (`scripts/i18n/check-added-strings.mjs`), and `check-i18n:coverage`
    (`scripts/i18n/check-coverage.mjs`). Run `pnpm check-i18n:clean-view`
    (`scripts/i18n/check-clean-view.mjs`) to verify against a clean
    `git archive HEAD`. `pnpm check-types` validates keys and ICU parameter types
    at compile time.
  - `i18n/coverage-allowance.json` is shrink-only and key-by-key (each
    `(locale, namespace)` entry lists exact sorted missing key IDs, a tracking
    PR/session in the JSON `owner` field, and a `payoff` ticket or ISO date). CI
    enforces it in `Language Coverage` for any change under `src/i18n/**`,
    `i18n/**`, or `scripts/i18n/**` against the PR base.
  - The literal ratchet (`i18n/baseline.json`) blocks on every finding (no
    advisory scope). New files with literals fail unless captured via a reviewed
    `node scripts/i18n/check-strings.mjs --init --force`; lower ceilings with
    `node scripts/i18n/check-strings.mjs --update <paths>`. The only exemptions
    are reasoned `i18n/allowlist.json` entries and `i18n: ignore` comments. No
    client-side locale-management CLI exists in this repository.

## Useful Commands

| Command | Purpose |
| --- | --- |
| `pnpm install` | Install deps (`prepare` wires git hooks and the evidence merge driver). |
| `pnpm dev` / `pnpm dev:headless` | Dev app (requires `.env` from `.env.template`); `:headless` disables window, notifications, telemetry. |
| `pnpm app:headless <electron args>` | Built app headless (NO `--` before args; carries notification + telemetry kill switches). |
| `pnpm app:driver` | Drive built app headless via `scripts/renderer-driver.mjs` (`docs/agent-driver.md`). |
| `pnpm lint` / `pnpm lint:fix` | Biome check/fix over `src`, `bin`, and `scripts/linux-sandbox.test.mjs` (omits the rest of `scripts/`). |
| `pnpm lint:scripts` | Biome check over touched `scripts/` files vs `origin/main` (`scripts/check-scripts-lint.mjs`). |
| `pnpm check-changed` | Local equivalent of CI `Change Scope` job selection (`scripts/ci-scope.mjs`). |
| `pnpm test:affected --run --evidence` | Targeted PR tests + `GUARD_TESTS` (`scripts/affected-tests.mjs`; guards only: `pnpm test:guards`). |
| `pnpm test:desktop` | Full desktop contract suite via `scripts/run-desktop-tests.mjs` (never bare `node --test`). |
| `pnpm merge-gate <n>` | Cycles `ready-to-merge` label to run the PR's single merge gate (`scripts/merge-gate.mjs`). |
| `pnpm check-types` / `pnpm build` | Typecheck (`tsconfig.node.json` + `tsconfig.app.json`) / Electron build. |
| `pnpm check-themes` / `pnpm gen-themes` | Theme freshness + contrast preset floors / regenerate `styles/themes.generated.css`. |
| `pnpm check-i18n` / `pnpm check-i18n:clean-view` | Full i18n policy gate / clean-HEAD verification. |
| `pnpm bundle-size` / `pnpm startup-closure` | Bundle size and startup closure checks. |
| `pnpm storybook` / `node scripts/with-storybook.mjs -- <cmd>` | Component gallery; **rigs/QA must use `with-storybook.mjs`** (exports `STORYBOOK_ORIGIN`, reaps process group). |
| `pnpm evidence:fold` (`:install` / `:check`) | Merge-resolve + re-derive + stage `docs/evidence/manifest.json` (`scripts/evidence-fold.mjs`). |
| `node scripts/check-evidence-structure.mjs` | Fast structural evidence check (runs in CI and `check-changed`, decodes no pixels). |
| `pnpm check-evidence` | Full local pixel sweep (release step 2b, not CI). |

### Key operational rules and traps

- **Targeted PR tests vs full suite:** Never run the full `pnpm test:desktop`
  suite for a routine PR. Run `pnpm test:affected --run --evidence`, add missed
  callers/neighbours by judgement plus any exempt `pnpm test:*` it names, cover
  or explain every `UNREACHED` and `BROAD` path, and record output under the
  PR's `## Targeted test evidence` fresh on the current head. The full suite runs
  in `.github/workflows/full-suite.yml` on the PR merge gate
  (`ready-to-merge`, see *The merge gate (full suite)*), nightly on `main`, and
  via `workflow_dispatch` (no issue is auto-filed on red `main`). After merging,
  verify `main`'s next nightly run and fix forward or revert if your change
  broke it.
- **Storybook cache:** `.storybook/main.ts` invokes
  `scripts/storybook-cache-prune.mjs` at start (evicts entries > 48 h, then
  oldest down to 40, keeping entries touched within 6 h; fails open; disable
  with `STORYBOOK_CACHE_PRUNE=off`, tune via `STORYBOOK_CACHE_MAX_AGE_HOURS` /
  `_MAX_ENTRIES` / `_MIN_KEEP_HOURS`).
- **Evidence pixel sweep (`pnpm check-evidence`):** Not in CI (fresh checkouts
  have no gitignored `docs/evidence-frames/`); CI and `check-changed` run
  `node scripts/check-evidence-structure.mjs`, while the pixel sweep is step 2b
  of the release procedure. Admits **one sweep per machine** across worktrees
  and isolated `HOME`/`TMPDIR` runs via Python 3 POSIX `flock` on
  `/tmp/local-operator-ui-check-evidence.lock` (niceness ≥ 10 where permitted).
  A busy lease exits **75** (`DEFERRED`) without checking frames — retry after
  the holder finishes. **Never delete the lock file** or reclaim by PID/age
  (splits the inode; dead holders release automatically; missing locking or
  wrong owner fails closed). Contract tests:
  `node --test --test-concurrency=1 scripts/evidence-run-guard.test.mjs`.
- **Evidence manifest folds (`docs/evidence/manifest.json`):** `srcTree` and
  `scriptsTree` are retired (`scripts/drop-evidence-stamps.mjs` removed them;
  `RETIRED_TOP_LEVEL_FIELDS` in `scripts/evidence-manifest.test.mjs` forbids
  re-adding them). A merge touching only `src/` or `scripts/` no longer rewrites
  the manifest. **Keep one manifest-touching fold in flight** when two lanes
  edit the manifest, story list, theme list, or frames
  (`scripts/check-fold-keys.mjs`; coordinate asynchronously with any active
  release-window batching session — found via step 1 of the release procedure —
  or announce the short fold window in your lane so manifest merges serialize
  for one CI cycle; this is conflict-avoidance coordination, never a permission
  gate).
  - **Fold first, re-derive second (one command, not two commits):** merge
    `origin/main`, then run `pnpm evidence:fold` **before pushing**.
    `scripts/evidence-fold.mjs` merges git's three sides by field: this branch
    owns pass-describing fields when both sides edit them, listings are unioned,
    and shared objects merge by key at every depth. Re-derive counts from the
    pending merge index or committed `HEAD`, not unstaged files (including
    `partialCapture.refreshedFrames` outside `supplementary`). The tool checks
    `stampFailures`, `citationFailures`, and (when deep enough)
    `citationAncestryFailures`, restoring the conflict via `git checkout -m` on
    refusal. In a pending merge, stage the result in that merge; after a merge,
    amend only if the manifest is the sole staged path and `HEAD` is not
    reachable from a remote-tracking ref. Otherwise the tool prints the
    `git commit` command instead. `pnpm evidence:fold:install` wires
    the merge driver (also run by `prepare`); `pnpm evidence:fold:check` checks
    the merge-driver wiring (not the push hook). The driver resolves **merges
    only** and refuses rebase, cherry-pick, revert, `am`, and stash-pop.
  - **Never quote a moving tree hash in manifest notes.** Write a pass's bare
    SHA (`git rev-parse HEAD:src` at that commit).
    `scripts/evidence-manifest.test.mjs` enforces shrink-only
    `LEGACY_STAMP_QUOTING_NOTES` (`STAMP_BINDING_NOTES` is retired).
  - **What the manifest certifies:** frame counts outside declared sets, story
    and theme counts from `scripts/capture-evidence.mjs`, pass tallies,
    `unjudgedFrames` across `FRAME_CONTAINERS` (`.webp`, `.png`, `.jpg`,
    `.jpeg`, `.avif`, `.gif` — frames are judged by theme filename across
    containers, not `.webp` alone; add any new container format to
    `FRAME_CONTAINERS` in the same commit), and capture-commit citations. It
    does **not** catch post-capture `src/` drift — reviewers judge that from the
    diff and frames (`pnpm check-evidence` still prints
    `tree under review: src=… scripts=…`).
- **Shallow-clone citation blind spot:** Check
  `git rev-parse --is-shallow-repository` in the checkout you are using. The
  default CI checkout is shallow; on a shallow checkout
  `evidence-manifest.test.mjs` skips citation ancestry. Even a deep local
  checkout can appear to pass via sibling scratch branches. Before citing a
  manifest pass, fetch the PR branch (`git fetch origin <branch>`) and unshallow
  if needed (`git fetch --unshallow`). Depth makes the history readable; it is
  not proof of reachability. Run both `citationFailures` and
  `citationAncestryFailures` from `scripts/check-evidence.mjs` with a git reader
  restricted to `refs/remotes/**` and `refs/tags/**`, asking ancestry against
  `origin/<branch>`, not `HEAD`.
- **Missing-summary rule (CI log truncation):** `gh run view --log` truncates
  large logs mid-suite. Before diagnosing any CI failure, fetch the complete raw
  log via
  `gh api --allow-escape-sequences repos/<owner>/<repo>/actions/jobs/<id>/logs`
  (or download the job's 7-day failure artifact). A TAP log ending without
  `# pass`/`# fail` is **unread**, not a crash; never rerun solely to retrieve
  evidence.
- **Desktop test runner guards (`scripts/run-desktop-tests.mjs`):**
  `pnpm test:desktop` bundles TypeScript modules in memory over loopback HTTP
  (its Electron IPC fixture is not native or visual proof; note some legacy
  tests still synchronize on wall-clock timers, e.g.
  `scripts/storybook-query-fixture.test.mjs` — deferred cleanup lives in PR
  threads rather than filed issues). **Always run desktop tests through
  `pnpm test:desktop` or `node scripts/run-desktop-tests.mjs <files>`, never a
  bare `node --test`:**
  - *Concurrency governor (`scripts/desktop-test-concurrency.mjs`):* caps local
    and agent sessions (`LOCAL_OPERATOR_AGENT_SHELL=1` enforces the cap even
    when `CI=1`; dedicated CI without `LOCAL_OPERATOR_AGENT_SHELL` keeps all
    cores) to `min(cores / 2, available_mem / 192 MB)` and prints its decision
    before the first test. At ≤ `3,648 MB` available RAM, pressure mode drops to
    2 workers (slower by design — check the concurrency line before assuming a
    regression). Override with `LOCAL_OPERATOR_UI_TEST_CONCURRENCY=N` or
    `--test-concurrency=N`.
  - *Memory watchdog (`scripts/desktop-test-memory-guard.mjs` +
    `scripts/desktop-test-keeper.mjs`):* runs the suite in its own process group
    and samples group `max(phys footprint, RSS)` every 2 s (`/usr/bin/footprint`
    on macOS; `/proc` RSS floor on Linux) against `max(9.5 GB, 25% of RAM)`
    capped at 62.5% of RAM (stays active on CI; override with
    `LOCAL_OPERATOR_UI_TEST_MEMORY_BUDGET_MB=<MB|off>`). A breach SIGKILLs the
    whole group plus verified out-of-group descendants and exits **137**
    (`desktop tests: MEMORY LIMIT EXCEEDED ...`). Failed/timed-out probe ticks
    never kill; 5 consecutive blind ticks warn
    (`WARNING … the run is NOT reliably bounded`) while still enforcing verified
    breaches. Pipe-tethered `scripts/desktop-test-keeper.mjs` kills the test
    group if the runner itself is `kill -9`'d. Forwarded `SIGINT`/`SIGTERM` do
    not reach `setsid`/`detached` descendants (only a memory trip walks them).
    Never hand-roll an unbounded runner for long-lived tests or rigs: a timeout
    bounds time, not memory, and `--max-old-space-size` does not bound Buffers.
  - *Drop `NODE_TEST_CONTEXT`:* any wrapper spawning `node --test` must unset
    `NODE_TEST_CONTEXT` (`run-desktop-tests.mjs` filters it out, pinned by
    `scripts/run-desktop-tests.test.mjs`), or nested `node --test` skips every
    file and exits **0** (false green).
- **Isolation env hygiene & worktrees:**
  - Isolated tests, harnesses, and app rigs must use fresh temp directories,
    loopback port `0`, isolated `HOME`/`LOCAL_OPERATOR_CONFIG_DIR`/
    `LOCAL_OPERATOR_LOG_DIR`/`--user-data-dir`, and **strip inherited `CMUX_*`,
    `LOP_*`, `XPC_FLAGS`, and `NODE_TEST_CONTEXT`**: an inherited
    `CMUX_WORKSPACE_ID` can leak into or rename the operator's live cmux
    workspace, `LOP_*` leaks parent session state, and `XPC_FLAGS=0x2` breaks
    child DNS resolution on this fleet.
  - Prefer `<repo>/.worktrees/<name>` sharing dependencies via
    `ln -s ../../node_modules node_modules` (~0 bytes). **Never `cp -Rc` a pnpm
    `node_modules` tree** — pnpm store hardlinks materialize as full copies and
    exhaust disk. Because pnpm refuses symlinked `node_modules`, invoke
    `node_modules/.bin/<tool>` directly inside symlinked worktrees. Sibling
    `../<repo>-<topic>` worktrees are tolerated only with APFS-cloned deps or an
    absolute link; never create worktrees in session scratchpads, `/tmp`,
    `$TMPDIR`, `$HOME` top level, or ad-hoc sibling roots. Remove clean
    worktrees with `git worktree remove` when merged/closed
    (`~/local-operator/scripts/worktree_janitor.py --repo ~/local-operator-ui`
    lists stragglers).

## Running the app without taking the operator's focus

Every agent-driven launch must name a window mode (or pass a switch that implies
`headless`). Resolved from `--window-mode=<mode>` or
`LOCAL_OPERATOR_UI_WINDOW_MODE` (flag wins), with size from `--window-size=WxH`
or `LOCAL_OPERATOR_UI_WINDOW_SIZE` (clamped at the `800x600` floor and logged):

| Mode | The window | Use it for |
| --- | --- | --- |
| `headless` | created at the requested size, **never shown**, unfocusable, page unthrottled, no native banners | every test, QA, harness, and evidence run — the default choice |
| `inactive` | shown with `showInactive()`: visible, never activated, never takes focus | watched runs, native dialogs, compositor vibrancy, and focus-dependent checks |
| `normal` | `show()` — raises and focuses the window | a human starting the app; **never an agent run** |

**Launch-time authority:** `src/main/index.ts` takes a `launchEnv` snapshot
before dotenv. Resolve window mode, dev-driver opt-in, and telemetry from that
snapshot, never the post-dotenv `process.env`: a checkout `.env` must not raise
a window, arm the driver, or re-enable telemetry.

**Assumed-headless signals:** omitting the mode resolves to `headless` (logged
on stdout with the triggering signal) when either: (1) a rig switch is present
(`--user-data-dir` or `--remote-debugging-port`), on any platform, or (2) on
macOS/Linux the launch is unpackaged (`packaged === false`) and neither stdin
nor stdout is a TTY. Windows excludes only the TTY heuristic; without a mode
or rig switch it defaults to `normal`. A staged `.app` bundle has
`packaged === true`, so staged-bundle rigs must pass `--window-mode=headless`
(or `inactive`) or a rig switch. An empty/blank `LOCAL_OPERATOR_UI_WINDOW_MODE`
counts as unset; an unrecognized typo falls back to `normal` and logs loudly.
The renderer dev driver (`LOCAL_OPERATOR_UI_DEV_DRIVER=1`) refuses to arm unless
the resolved mode is `headless` or `inactive`, and the browser host uses the
plan's `show` flag to suppress consent banners.

**Post-launch focus calls:** the mode governs window creation, not renderer/CDP
calls. Rigs must **never** call `window.focus()`, `Page.bringToFront`, or
`Target.activateTarget` (use `input.focus()`, `document.body.focus()`, or CDP
`Emulation.setFocusEmulationEnabled`). `scripts/window-mode.test.mjs` scans
`src/main` for off-site raises and scans `scripts/`, `docs/evidence/*/harness/`,
and `bin/` for those three calls. Measure focus safety directly via
`docs/evidence/window-mode/harness/run.sh`.

```bash
# Built app over CDP, no window. NO `--` before extra switches: pnpm forwards
# `--` to Electron and Chromium stops parsing flags after it, silently dropping
# `--user-data-dir` onto the operator's real profile.
pnpm app:headless --remote-debugging-port=9451 --user-data-dir="$SCRATCH/profile" \
  --window-size=1380x900

# Dev app, no window (`electron-vite dev` drops extra Chromium argv/ELECTRON_CLI_ARGS,
# so a dev run needing a scratch profile should build first and use app:headless).
pnpm dev:headless

# Raw Electron spawns MUST pass both kill switches explicitly (app:headless / dev:headless set them).
LOCAL_OPERATOR_UI_WINDOW_MODE=headless LOCAL_OPERATOR_UI_TELEMETRY=off \
  LOCAL_OPERATOR_NO_NOTIFICATIONS=1 npx electron . --remote-debugging-port=9451
LOCAL_OPERATOR_UI_TELEMETRY=off LOCAL_OPERATOR_NO_NOTIFICATIONS=1 \
  npx electron ./out/main/index.js --window-mode=headless --window-size=1380x900
```

**What a scratch profile does NOT move:** on macOS, `app.getPath("home")` calls
`NSHomeDirectory()` and ignores `$HOME`, so logs and `managed-python/dev/`
(`src/main/backend/managed-python-options.ts`) still target the operator's real
Application Support directory unless isolated (`LOCAL_OPERATOR_LOG_DIR` for
logs; `LOCAL_OPERATOR_SUPPORT_PATH` / `LOCAL_OPERATOR_VENV_PATH` when testing
`src/main/backend/scripts/macos-install-script.sh` directly). Do not run
first-run provisioning against an empty `managed-python/dev/` on the operator's
host.

`npx local-operator-ui` forwards this environment too (requires version ≥ 0.19.2
for window mode; piped unpackaged launches assume `headless` unless
`--window-mode=normal` is explicit).

**Single-instance, park queue, minimize, quit, and `[window-raise]` contracts:**

- The single-instance lock is per `--user-data-dir`. A losing second launch
  forwards its resolved mode (`LOCAL_OPERATOR_UI_WINDOW_MODE` and
  `--window-mode=<mode>`, which survives macOS `open --args`) and prints
  `[second-instance] this launch did not start a window of its own: ...`
  (without printing `[window-mode]`). The winning instance applies the
  **requester's** plan (`scripts/window-mode.test.mjs` guards every present site
  in window creation).
- Under `headless` (`requested=never`), a second launch never creates or raises
  a window. If it names a conversation against an open window that is idle, it
  delivers it (`delivered=<id> applied=conversation+replaced`); if the operator
  is actively using that window, it refuses replacement and parks it
  (`applied=parked+in-use`); if no window is open, it parks it
  (`applied=parked`).
- **Park queue:** bounded to 16 entries (17th evicts oldest: `applied=evicted`),
  drained in arrival order by the next created window (window creator's own
  requested conversation wins initial session; parked entries follow). An entry
  leaves the queue only after reaching a loaded renderer (`applied=delivered`);
  a window closed before first paint leaves entries queued
  (`applied=left+waiting`), and remaining entries at shutdown log
  `trigger=app-quit ... applied=dropped+quit`.
- A macOS Dock click (`app.on("activate")` on a windowless app) opens a window
  under the operator's plan, not the launch's.
- An `inactive` request never un-minimises a Dock-ed window
  (`applied=skipped+minimised`; undeclared/`normal` still restores).
- Any create/raise/park request arriving after `before-quit` begins is refused
  (`applied=skipped+quitting`) at `setupMainWindowWithUpdateService` /
  `openSessionInWindow`, and released if quit is cancelled (e.g., declining
  "Quit without setup?").
- Every raise logs one `[window-raise]` line (one-shot `ready-to-show`) naming
  its trigger (`initial-present`, `second-instance`, `activate`, `banner-click`,
  `viewer-focus`, `viewer-resume`, `mini-view`), `mode`, `requested`, optional
  cross-instance `pid`/`cwd` (e.g., `cwd=~/project`), and `applied`.

### An agent-driven run does not banner either

`headless` silences `DesktopNotifier` in the app, but **not** the backend's
`local_operator/tui/notify.py` (`osascript` banners attributed to Script Editor
on macOS). `scripts/notifications-off.mjs` sets
`LOCAL_OPERATOR_NO_NOTIFICATIONS=1` on child environments, and
`scripts/notification-spawn-sites.test.mjs` enumerates and enforces every spawn
site: `scripts/run-desktop-tests.mjs` (covering live backend spawns such as
`scripts/submit-latency.test.mjs`), app-proof rigs
(`scripts/browser-chrome-proof.mjs`, `scripts/renderer-driver.mjs`,
`scripts/browser-host-proof.mjs`, `scripts/mentioned-files-app-proof.mjs`,
`scripts/session-cookie-restart-proof.mjs`, `scripts/notification-hop-proof.mjs`),
and `pnpm app:headless` / `pnpm dev:headless` (deliberate exceptions:
`scripts/notification-evidence.mjs`, interactive `pnpm dev` / `pnpm start`).

- **Presence-based:** `notify.py` treats any non-empty value (`0`, `1`, `no`) as
  silenced; an empty value at launch also silences. To re-enable banners, unset
  the key (`env -u LOCAL_OPERATOR_NO_NOTIFICATIONS pnpm start` or
  `export -n LOCAL_OPERATOR_NO_NOTIFICATIONS`).
- **Launch env beats `.env`:** `src/main/backend/notification-launch.ts`
  (applied in `backendSpawnEnv`) resolves from the launch environment so a
  working-directory `.env` (dotenv `override: true` in
  `src/main/backend/config.ts`) or shell rc overlay cannot re-arm notifications.
  The local pin does not assert `_ENV_DISABLE` in the separately installed backend
  (`local_operator/tui/notify.py`): test the installed consumer if the spelling
  changes; a version pin alone does not prove it. The backend's own package-root
  `.env` can still override the inherited value. `VITE_DISABLE_BACKEND_MANAGER=true`
  prevents the app spawning the backend, but rigs using it still set the switch.
- **Process-tree ownership (review-enforced):** any rig booting the app must
  spawn the runtime binary directly (never `node_modules/.bin/electron`), spawn
  `detached`, signal the process group, and keep an exact-pid profile-match reap
  backstop. Re-runnable hop proof: `scripts/notification-hop-proof.mjs` and
  `docs/evidence/desktop-notifications-off/`.

### An agent-driven run sends no telemetry either

The app ships a live default `VITE_PUBLIC_POSTHOG_KEY` in both
`src/main/backend/config.ts` and the renderer's `env-schema.ts`. Agent runs must
set `LOCAL_OPERATOR_UI_TELEMETRY=off` so test/QA traffic never pollutes usage
metrics or session replays.

- **Resolution (`launchEnv` beats `.env`):** `on`/`1`/`true`/`yes` keep it on;
  `off`/`0`/`false`/`no` disable it; unset defers to the user's opt-in consent
  on a person's launch; empty reads as unset; an unrecognized typo fails closed
  to **OFF** and prints a warning. When off, stdout prints
  `[telemetry] off: switched off by LOCAL_OPERATOR_UI_TELEMETRY="off"`.
- **Unset is OFF under a CI or test runner:** a launch that does not set the
  switch is refused when its environment carries `CI`, `GITHUB_ACTIONS`,
  `NODE_TEST_CONTEXT` (`node --test`), `JEST_WORKER_ID`, `VITEST` or
  `NODE_ENV=test`. An explicit `on` outranks that. This is a backstop, not the
  rule: a rig started from a plain shell carries none of those names, so the
  explicit `off` above stays mandatory.
- **Storybook mounts no analytics client:** `.storybook/preview.tsx` has no
  provider and no story may import `posthog-js` (both pinned by
  `scripts/telemetry-launch.test.mjs`). The old decorator sent `$web_vitals` and
  `$exception` from `localhost` to the live project on every run.
- **Both processes disabled:** main (`src/main/telemetry-launch.ts` /
  `src/main/index.ts`) constructs no `posthog-node` client when off or when
  `VITE_PUBLIC_POSTHOG_KEY` is blank (never throws `new PostHog("")`). Main
  passes `--lo-telemetry=on|off` in `additionalArguments` (`rendererArgumentFlags`)
  on **every** window; preload exposes `window.api.telemetryEnabled`, and
  `src/renderer/src/shared/config/telemetry.ts` fails closed (`true` or nothing)
  so no PostHog provider or feature-flag reload mounts when off.
- **Enforcement & precedence:** `scripts/telemetry-off.mjs` (`withTelemetryOff`)
  and `scripts/telemetry-spawn-sites.test.mjs` enforce every app/suite spawn
  site — including wrapper/variable rigs (`scripts/attach-frame-evidence.mjs`,
  `scripts/panels-without-session-evidence.mjs`, `scripts/hold-lifetime-rig.mjs`,
  `scripts/run-panel-reveal-proof.mjs`), CI's `scripts/npx-smoke-test.mjs`, and
  `scripts/verify-signed-update.mjs` (exceptions:
  `scripts/session-cookie-electron.test.mjs`,
  `scripts/notification-evidence.mjs`, published `npx local-operator-ui`;
  decision logic pinned by `scripts/telemetry-launch.test.mjs`). `pnpm dev` uses
  `dotenv-cli` non-override so `dev:headless`'s prefix outranks `.env`, while a
  blank `VITE_PUBLIC_POSTHOG_KEY=` in `.env` still fails closed to off.

### A `headless` run takes no Dock tile, and leaves when its launcher does

Implemented in `src/main/window-mode.ts` (`hideDock`,
`resolveLauncherWatchPlan`), `src/main/index.ts`, and
`src/main/launcher-watch.ts` (`endHeadlessRun` / `armHeadlessExitDeadline`):

- **No macOS Dock tile:** `headless` hides the Dock tile; `inactive` keeps it
  and is not launcher-bound. `LOCAL_OPERATOR_UI_HEADLESS_KEEP_ALIVE=1` extends
  lifetime only (does not restore the Dock tile).
- **Launcher-bound exit & signals:** polls startup `ppid` every 2 s and quits
  after 2 consecutive misses or reparenting (`app.quit()`, then 10 s hard exit).
  `SIGTERM`/`SIGINT` trigger the same bounded exit in `headless` only;
  `window-all-closed` covers CDP window close. **Escalated exits still return
  status 0** — read the `[window-mode]` or `launcher probe` log line, not the
  exit code.
- **Output format:** non-`normal` modes print the mode line (with any assumed
  reason trailing the sentence so prefix matchers work on both forms):
  `window mode headless: 1380x900, window created and never shown, page throttling off, no Dock tile (mode assumed: ...)`
  followed by the launcher policy line. `normal` prints neither.
- **Boundaries:** a process already orphaned (`ppid 1`) at startup is not
  watched (`detached: true` / `setsid` still have a real `ppid` until the parent
  exits); emergency shutdown kills only registered owned backend children; a
  live driver must still terminate its spawned app by exact pid (never `pkill`).

### `headless` is a full-fidelity rendering path, not a degraded one

`headless` keeps `document.visibilityState === "visible"`, ticks
`requestAnimationFrame`, and produces pixel-identical full-DPI
`webContents.capturePage()` / CDP `Page.captureScreenshot` frames without ever
activating the app (`src/main/window-raise.ts` is the sole main-process module
calling `show`/`showInactive`/`focus`, asserted by
`scripts/window-mode.test.mjs`). Never use `win.isFocused()` or
`focusable: false` as proof of non-activation on macOS.

Four evidence consequences:

- **Read the actual viewport from the page and label frames with it** (window
  chrome height shifts across Electron versions; `--window-size` below `800x600`
  is clamped and logged).
- **Focus-dependent rendering** (carets, `:focus`/`:focus-visible`,
  `document.hasFocus()`) needs `inactive` or CDP
  `Emulation.setFocusEmulationEnabled(true)` — state which you used.
- **Focus-dependent behaviour** (`visible && focused` watch lease,
  `sessions.seen` acks, notifier focus gate) cannot be tested in `headless`.
- **Native dialogs** (`dialog.showOpenDialog`) require a parent window
  (`inactive`). Native banners are suppressed in `headless`.

### A rig's Chrome does not touch the keychain either

A rig running Chrome under a scratch `HOME` has no login keychain; without mock
encryption, macOS raises "Keychain Not Found" prompts and `Network.setCookie`
silently drops cookies. Route every rig Chrome argv through `withMockKeychain`
(`scripts/chrome-keychain.mjs` -> `--use-mock-keychain`).
`scripts/chrome-keychain.test.mjs` scans `.mjs`/`.js`/`.cjs` files in
`scripts/`, `bin/`, and `docs/evidence/*/harness/` for Chrome spawns lacking it
(review covers `.ts` and other paths).

Deliberate real-keychain proofs (`scripts/session-cookie-restart-proof.mjs`,
`scripts/session-cookie-electron.test.mjs`) are outside that scan. Embedded app
Chromium (`scripts/browser-chrome-proof.mjs`, `scripts/browser-host-proof.mjs`)
checks `~/Library/Keychains/login.keychain-db` first in
`src/main/browser/session-cookies.ts` and fails closed rather than blocking on
`safeStorage` or SecurityAgent.

### Capturing the frame

Capture from inside the app (`webContents.capturePage()` or CDP), never with an
interactive or full-screen macOS `screencapture`. Storybook captures use
`node scripts/capture-evidence.mjs <storybook-origin>` (private `--headless=new`
Chrome).

- **Sanctioned vibrancy capture:** `scripts/mac-proof-capture.mjs`
  ([`docs/mac-proof-capture.md`](docs/mac-proof-capture.md)) takes a window-only
  `screencapture -x -o -l <windowid>` of an `inactive` window it launches and
  reaps in one self-contained command, refusing `normal` or `focused=true`.
  **Claim pending Mac measurement:** until measured on a Mac, frames from this
  path must carry receipt method
  `screencapture -l (real vibrancy, pending Mac measurement)`. Run with a caller
  timeout of at least `--timeout` + 60 s so the harness can reap its `lop serve`.
- **Prefer the shared renderer driver:** `scripts/renderer-driver.mjs`
  (`docs/agent-driver.md`) boots the built app headless in a scratch profile and
  captures via `capturePage()`. Read its limitations (focus rendering, embedded
  browser pages, backend-gated screens) before presenting a frame as proof.
- **When `inactive` is genuinely required** (native panels/sheets, vibrancy,
  focus-dependent states), run it as **one self-contained command** that
  launches, captures, and reaps by exact pid before returning.

### What a capture may claim

**A capture may claim only the state it captured — refuse, don't fake.** A
stated "cannot be captured" gap is honest evidence; a misleading placeholder or
unsettled frame under a real state's name is worse than no frame.

- **Shutter latch:** stories whose claimed state settles asynchronously hold
  `document.documentElement.dataset.capturePending` until on screen and clear it
  once settled (`holdShutter(until, text?)` in
  `src/renderer/src/features/agent-hub/agent-hub.stories.tsx` or `HubHold` in
  `src/renderer/src/shared/components/navigation/docs-library.stories.tsx`). An
  expired hold sets `data-capture-failed`, and both `scripts/capture-evidence.mjs`
  and `scripts/capture-docs-library.mjs` refuse to emit a frame.
- **Zone pin:** frames rendering timestamps are captured under the pinned zone
  in `scripts/evidence-tz.mjs` (`America/New_York`), logging the overridden
  ambient zone so re-shoots stay byte-comparable across hosts.
- **Bare sweep hazard:** `scripts/capture-evidence.mjs` without `--only`,
  `--themes`, or `--dirs` runs `clearSweptFrames` first (deleting swept frames
  before capturing; `supplementary` sets and `manifest.json` survive). Scope
  re-shoots with `--only` (append mode).

### Probes and carrier scripts are not the app

Standalone scripts that boot Electron and create their own `BrowserWindow` do
not load `src/main/index.ts` and inherit **none** of its window-mode guards.

- **Measure hidden:** use `win.isVisible()`, `BrowserWindow.getFocusedWindow()`,
  and `capturePage()` (never `win.isFocused()`).
- **No N-launch visible matrices:** bound checks to one launch where possible;
  if a shown window is genuinely needed, use `showInactive()`, reap by exact pid
  in the same command, and **announce the count before starting**.
- **Never sweep `show()`/`focus()` variants**; if a focus question truly needs
  measurement, measure it once.

### A packaged bundle is never run in node mode (F2 fuses)

Packaged builds enable Electron fuses (`build.electronFuses` in `package.json`;
table and rationale in `scripts/electron-fuse-policy.mjs`): `RunAsNode`,
`NODE_OPTIONS`, and `--inspect` are OFF; asar integrity, only-load-from-asar,
and cookie encryption are ON.

- **Never run `ELECTRON_RUN_AS_NODE=1` against a `dist/` or installed bundle** —
  it boots the full app. To probe whether a packaged bundle loads its
  `app.asar`/bytecode, run:
  ```bash
  LOCAL_OPERATOR_LOG_DIR=<scratch>/logs <exe> --lo-launch-probe \
    --user-data-dir=<scratch> --use-mock-keychain --window-mode=headless
  ```
  It prints `LOCAL_OPERATOR_LAUNCH_PROBE {...}` before acquiring locks, windows,
  or backend and exits 0 (`src/main/launch-probe.ts`). The npm
  `node_modules/.bin/electron` binary remains unfused.
- **Pass `--use-mock-keychain` on every packaged launch under a scratch `HOME`**
  (cookie encryption is on).
- **`NODE_OPTIONS`, `--inspect*`, and `ELECTRON_RENDERER_URL` are inert when
  packaged** (`devRendererUrl` in `src/main/dev-renderer-url.ts` ignores it when
  packaged).
- **Do not mutate a packaged `app.asar` and expect it to boot:** integrity
  verification aborts on header or startup-file (`out/main/index.jsc`) mismatch.
- **Launch probes must not write to the operator's real logs:** probes disable
  file logging (`logFilesEnabled` in `src/main/backend/log-dir.ts`), and rigs
  also pass `LOCAL_OPERATOR_LOG_DIR=<scratch>` to guard older bundles.
- **Tamper tests use ad-hoc re-signed copies, never launched Developer ID
  copies:** launching a tampered Developer ID copy triggers a Gatekeeper prompt
  even without quarantine (`com.apple.provenance`). Run
  `codesign --force --deep --sign -` before tampering/launching, and verify
  Developer ID signatures statically with `codesign --verify --deep --strict`.

### What already opens no window, so a rebase does not re-introduce one

`pnpm test:desktop`, the CI `npx` smoke test, and Storybook/CDP headless Chrome
scripts open no window. Windows come from live-app harnesses (`pnpm dev`,
`npx electron .`, `npx local-operator-ui`), so window mode belongs in each
harness's own spawn call rather than ambient shell state.

### A page that reloads on its own does not sit in the operator's browser

Do not park a self-reloading page or run an unattended multi-state sweep in the
operator's browser (including this app's Browser pane). Watched, deliberately
stepped passes in their browser remain sanctioned where a surface's
`docs/evidence/<surface>/README.md` specifies them.

- Boot Storybook through `node scripts/with-storybook.mjs -- <command>` so its
  process group is torn down on exit, failure, and `SIGINT`/`SIGTERM`/`SIGHUP`.
- Open stories via the manager URL carrying the server-channel token — never a
  bare top-level `iframe.html?id=…` URL, which lacks the token and can loop
  reloads.
- Run multi-state sweeps in a self-spawned, self-reaped browser
  (`scripts/capture-evidence.mjs` / `scripts/click-proof.mjs` via
  `scripts/chrome-keychain.mjs`, or headless `scripts/renderer-driver.mjs`).
  Never hand sweep URLs to macOS `open`.
- If you encounter a page looping in the operator's pane, stop the loop (close
  the tab or stop the server) and report which stop you used.

## The browser host's hidden views

Agent-opened tabs run in a `setVisible(false)` `WebContentsView` sized to
`BACKGROUND_VIEWPORT` (`1280x720`) so agent `open` never steals the user's
presented tab. Two invariants prevent hidden-geometry regressions:

- **Size the view BEFORE it is first hidden (`src/main/browser/index.ts`).** A
  `0x0` renderer collapses viewport-measured poppers (e.g., Radix select
  `--radix-select-content-available-height`) and makes
  `document.elementsFromPoint` (`hit_test`) return empty.
- **Capture without resizing the page:** `Page.captureScreenshot` always passes
  `captureBeyondViewport: false` (`true` + `clip` resizes the viewport and
  dismisses open `radix-ui/react-select` popups).

Enforced by `scripts/browser-host.test.mjs` and verified end-to-end by
`scripts/browser-host-proof.mjs` §5d (`--capture-ladder`).

### The page rect is never a window drag region

Because the window is frameless (`titleBarStyle: "hidden"`), any attached view's
`app-region: drag` rect intercepts pointer clicks as window drags and
double-clicks as zoom (while CDP still lands).

- **Tab pages never contribute or retain drag regions:** every tab view is armed
  at creation (`src/main/browser/page-drag-regions.ts`) with a user-origin sheet
  resetting `app-region` and reporting a single `no-drag` root rect plus shadow
  re-style (`pnpm test:browser-drag-regions`).
- **The content rect is `no-drag`:** the content element in
  `src/renderer/src/features/browser/components/browser-surface.tsx` carries
  `data-titlebar-no-drag`, and no shell drag surface may overlay it afterwards
  (`scripts/browser-drag-region-proof.mjs`).

## The code-sealed bundle, and what may write in it

Four mechanisms keep CPython bytecode caches out of an installed `.app`; read
`src/main/python-bytecode-cache.ts` and `src/main/update-install.ts` before
modifying any of them:

1. **Spawn env (`withPythonBytecodeCache`):** every app-spawned python and
   shipped install script sets `PYTHONPYCACHEPREFIX` under `userData` (keeping
   an operator's prefix only if absolute and outside every `.app`) plus
   `PYTHONDONTWRITEBYTECODE=1`.
2. **In-venv guard (`ensureVenvBytecodeGuard`):** writes `sitecustomize.py` into
   the app-managed venv's `site-packages` to protect managed-runtime identity
   when external shells/CLIs invoke python (not sufficient alone for `site.py`
   or `-I`/`-E` smoke invocations such as `-I -B` in
   `src/main/backend/managed-python.ts`).
3. **Zero shipped `.pyc`:** enforced at build time
   (`scripts/setup-python-resource.sh`) and at release time
   (`scripts/verify-macos-artifacts.mjs`), so no legitimate `.pyc` exists inside
   the bundle (a rewritten shipped `.pyc` would be `file modified:`, which
   cannot be healed).
4. **In-place heal (`healPythonBytecode` in `src/main/update-install.ts`):** at
   startup and update pre-flight, unlinks every `codesign`-reported
   `file added:` `.pyc` under `BUNDLED_PYTHON_DIRS` (with no `__pycache__`
   segment filter, because `PYTHONPYCACHEPREFIX` mirrors absolute paths without
   one; empty added directories are left intact and re-probed; any other seal
   break keeps the reinstall refusal).

The legacy ACL seal (`sealPythonInterpreterTrees`) is retired deliberately (ZIP
updates strip ACLs; the structural fix is running the managed interpreter
outside `.app`). **Never reintroduce a `chmod`/mode-bit seal:** clearing write
bits on directories makes the `.app` undeletable and stops `healPythonBytecode`
from unlinking `.pyc` files.

## Updates: the managed runtime, the inert seed, and the start-up repair

Three mechanisms keep in-place updates off any running Python interpreter,
defined solely in `src/shared/bundled-runtime-layout.json` (`seedNamespace`,
`architectures`, `legacyResourceNames`, `version`/`buildDate`/`tkVersion`):

1. **Inert seed inside the bundle:** `Contents/Resources/python-runtime-seed/<arch>`
   (`arm64` or `x64`, matching the artifact filename), carrying the complete
   runtime (`bin/python3` and `lib/python3.14/encodings`), zero `.pyc`, no
   absolute/escaping symlinks, and no hardlinks/special files. Never read or
   executed in place.
2. **Managed runtime outside every bundle:** on first use the app copies the
   seed into `~/Library/Application Support/Local Operator/managed-python/`,
   hashes signed bytes with bytecode caches excluded
   (`runtimeManifest`/`runtimeIdentity`), and builds its venv there. Nothing
   outside `managedPythonRoot` may be read, walked, or removed; `outsideApp`
   refuses paths resolving inside any `.app`.
3. **No legacy in-bundle interpreter:** `privatePythonSeedCheck`
   (`scripts/python-artifact-layout.mjs`) fails any artifact containing
   `Contents/Resources/python` or `Contents/Resources/python_aarch64`, or an
   empty/aliased/wrong-arch/incomplete seed. Those two legacy names stay in
   `BUNDLED_PYTHON_DIRS` (`isPythonBytecodePath` in `src/main/update-install.ts`)
   solely so older bundles being replaced remain healable.

### The start-up repair

Every launch probes the installed bundle with `codesign` and repairs
`file added:` `.pyc` files inside interpreter directories via
`healPythonBytecode` (never `modified` violations or files outside those trees;
any other break triggers the reinstall refusal). Startup and update pre-flight
share `readBundleSeal`/`repairBundleSeal` in `src/main/update-service.ts` — do
not add a second copy. A probe that cannot execute retries once and then allows
startup to proceed. (`docs/PYTHON_BUNDLING.md` is outdated; this section and the
files named here are authoritative.)

### A launch during a live install stands down

Because Squirrel's ShipIt aborts with `SQRLInstallerErrorDomain Code=-9`
(`App Still Running Error`) if the app is open during the bundle swap,
`holdLaunchForLiveInstall` (`src/main/update-service.ts`) checks inside
`whenReady` — before menus, backend, or windows — notifies the user, and quits:

- **Liveness vs registration:** `isInstallInFlight` + `installJobState` require
  a current pending marker **and** a `running` launchd job (`launchctl list`
  has `"PID" = n;`), not a merely `registered` job (which persists after
  installs finish). Reached versions or markers past
  `PENDING_INSTALL_LAUNCH_HOLD_SECONDS` open normally; the hold never mutates
  the marker, job, or staging tree.
- **Watchdog margin:** the hold ends before the relaunch watchdog's hard bound
  (`LAUNCH_HOLD_END_MARGIN_SECONDS`). The watchdog intentionally checks job
  registration (`shipItJobLabel`) as the conservative direction.
- **Bounded notice and quit:** app banner gets `LAUNCH_HOLD_NOTICE_DEADLINE_MS`
  then falls back to `osascript`, wrapped in `LAUNCH_HOLD_NOTICE_BUDGET_MS`
  (silenced by `LOCAL_OPERATOR_NO_NOTIFICATIONS`; channel logged to
  `update-service.log`); `ensureRelaunchWatchdog` runs before quit; wedged quits
  are forced at `LAUNCH_HOLD_FORCE_QUIT_DEADLINE_MS`.
- **Diagnostics:** `scripts/update-window-report.mjs` (read-only install window
  report), `scripts/hold-lifetime-rig.mjs --job running|registered|absent`
  (packaged launch-hold timing), and `scripts/sec-check.c` (compile via
  `clang -O2 -o /tmp/lo-sec-check scripts/sec-check.c -framework Security -framework CoreFoundation`,
  run with `--via-launchd` or `--background` to measure Squirrel's
  `SecStaticCodeCheckValidityWithErrors` cost across contexts).

## Which pnpm may install and package

Every workflow that installs pnpm pins **`10.29.2`** (`pnpm/action-setup`;
`ci.yml` `changes` and `runtime-deps` install nothing). `pnpm` 10.29.3 through
at least 10.34.x (`pnpm/pnpm#10601`) drops transitive production dependency
edges from `pnpm list --prod --json --depth Infinity` (such as
`electron-updater > builder-util-runtime > debug > ms`), causing
`electron-builder` to silently pack an `app.asar` that crashes at launch with
`Cannot find module 'ms'`.

When packaging locally with a newer `pnpm` on `PATH`, shadow only the packaging
step:

```bash
npm install --prefix /tmp/pnpm-good pnpm@10.29.2
PATH=/tmp/pnpm-good/node_modules/.bin:$PATH CSC_IDENTITY_AUTO_DISCOVERY=false \
  pnpm exec electron-builder --dir --arm64
```

Verify the packaged closure by launching it (a blank `VITE_PUBLIC_POSTHOG_KEY`
is valid no-telemetry in both `src/main/telemetry-launch.ts` and
`src/renderer/src/shared/config/telemetry.ts`; pass
`LOCAL_OPERATOR_UI_TELEMETRY=off` at runtime):

```bash
LOCAL_OPERATOR_UI_SMOKE_TEST=true LOCAL_OPERATOR_UI_WINDOW_MODE=headless \
  LOCAL_OPERATOR_UI_TELEMETRY=off \
  "dist/mac-arm64/Local Operator.app/Contents/MacOS/Local Operator"
# expect: LOCAL_OPERATOR_UI_READY electron=<version>, exit 0
```

### Removing the pin

All three checks must pass on a candidate `pnpm` version before changing
workflow `version:` pins:

```bash
# 1. Production dependency graph retains "ms" (expect ["ms"]).
pnpm list --prod --json --depth Infinity | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const t=JSON.parse(s)[0];const d=t.dependencies["electron-updater"].dependencies["builder-util-runtime"].dependencies["debug"];console.log(Object.keys(d.dependencies ?? {}))})'

# 2. Packaged closure includes every resolved production dependency.
pnpm exec electron-builder --dir --arm64   # with candidate pnpm on PATH
node scripts/check-packaged-closure.mjs --dist dist

# 3. Packaged app boots cleanly and prints LOCAL_OPERATOR_UI_READY (exit 0).
LOCAL_OPERATOR_UI_SMOKE_TEST=true LOCAL_OPERATOR_UI_WINDOW_MODE=headless \
  LOCAL_OPERATOR_UI_TELEMETRY=off \
  "dist/mac-arm64/Local Operator.app/Contents/MacOS/Local Operator"
```

## Change scope

PR CI runs a consolidated 2-job Linux pass (`CI Gate` + `Bytecode Build Check`
in `.github/workflows/ci.yml`) plus the diff-scoped merge gate
(`Merge gate (full suite)` in `.github/workflows/full-suite.yml`), all
classified by `scripts/ci-scope.mjs` — the exact module `pnpm check-changed`
runs locally (against the `origin/main` merge base over index, working tree, and
untracked files).

- **A skipped check is a claim, not a pass.** Read the `Classify the change`
  step summary (base SHA, changed paths/categories, flag reasons, run/skip plan)
  before trusting green CI; an unjustified skip is a finding.
- **Inert set:** `docs/**` (excluding `docs/evidence/**`, which is live test
  input) and root `*.md`. Anything unrecognized counts as live.
- **Fail-open rules:** `.github/**`, non-`pull_request` events, unresolvable
  bases, and classifier errors set all flags `true` and warn. Workflows gate on
  `<flag> != 'false'` (never `== 'true'`), so a missing output runs rather than
  skips.
- **Path-scoped `release_contracts`:** runs `scripts/test-publish-workflow.mjs`,
  `scripts/ci-scope.test.mjs`, `scripts/check-build-env.mjs`, etc. only when
  `.github/**`, non-bump `package.json`, lockfiles, build config, or release/CI
  scripts change (fail-open on unrecognized paths).
- **Version-only `package.json` bump:** runs only `version-bump-guard` +
  classification in `ci.yml` (~20 s, zero `pnpm install`) and skips unit/native
  work cleanly in `full-suite.yml` (~25 s).
- **Local vs CI (`pnpm check-changed`):** runs `pnpm test:guards` (not the full
  desktop suite) and `node scripts/check-evidence-structure.mjs` (not the pixel
  sweep), and prints local exclusions (`browser-owner-finish`, `audit`). Exit
  code **75** is reported as `DEFERRED` (exits 0, withholds the "all selected
  gates passed" claim).

## CI and test efficiency standards

GitHub runner minutes (especially macOS at 10x billing weight and a 5-slot
account-wide concurrency cap) and PR wall-clock time are a shared commons. Keep
both workflows and tests fast by construction:

### CI topology (Option 2B)

- **PR pushes (`.github/workflows/ci.yml`):** exactly **2 Linux jobs, 0 macOS
  jobs**:
  1. `CI Gate` (`ubuntu-latest`): single checkout + single
     `pnpm install --frozen-lockfile --ignore-scripts`, runs base-ref
     `ci-scope.mjs` + `version-bump-guard` (exits in ~20 s with zero install on
     1-line release bumps and docs-only diffs), then runs scope-flagged `lint`,
     `lint:scripts`, `i18n-coverage`, `locale-activation`, `condense-parity`,
     `runtime-deps`, `evidence`, `audit`, `check-types`, path-scoped
     `release-contracts`, `guards`, and `browser-owner-finish`.
  2. `Bytecode Build Check` (`ubuntu-latest`, literal matrix-free required
     check): runs `LOCAL_OPERATOR_UI_MAIN_ONLY=true pnpm build` to compile only
     `out/main/index.jsc` (+ `preload`) without building the renderer, and exits
     cleanly when `bytecode == 'false'`.
  - `qa-bundle`, `bytecode-build-macos`, and `music-acceptance` are opt-in via
    `workflow_dispatch` only.
- **PR merge gate (`.github/workflows/full-suite.yml`, `pull_request: [labeled]`):**
  - Preserves literal matrix-free required check `Merge gate (full suite)`.
  - 1-line `chore(release)` version bumps and inert `docs/**` diffs fast-pass
    with zero test execution (`mode=skip`).
  - Ordinary feature/bugfix PRs run 2-hop diff-scoped `scripts/affected-tests.mjs`
    (+ direct `literalPins` + `GUARD_TESTS`) on **1 Ubuntu runner** with **0
    macOS jobs** and cached `.github/actions/electron-runtime` restoration.
  - `BROAD` changes (manifest, lockfile, tsconfig, vite config, workflows,
    merge-gate selector/verdict, desktop runner) or PRs carrying the
    `run-full-suite` opt-in label run the full sharded desktop suite.
- **Nightly backstop (`.github/workflows/full-suite.yml`, `schedule`):**
  - Checks whether `main`'s HEAD SHA already has a green `schedule` run; skips
    in ~15 s if unchanged (`mode=unchanged`).
  - Otherwise runs the full sharded desktop suite + Linux-built shared renderer
    + cached `Native App Proofs (macOS)` + macOS `npx` smoke test.
  - Require the latest nightly `main` run to be green before cutting a release;
    use `workflow_dispatch` (`native_proofs=true`) on branches explicitly
    modifying Electron fuses, signing, notifications, dock badges, or packaging.

### Test authoring rules

- **Always tear down async resources and timers.** Every test using
  `QueryClient`, `MutationCache`, `withDeadline`, intervals, servers, or child
  processes MUST configure `gcTime: 0` (or call `clear()` / `close()` / abort
  timers in `afterEach` / `t.after`) so `node --test` processes exit immediately
  without waiting out 5-minute idle GC timers.
- **Never add pure source-text-grep tests or historical i18n paydown-copy tests.**
  `pnpm check-i18n` (`catalogues`, `added-strings`, `coverage`) and `tsc`
  already enforce zero-baseline i18n coverage and typed keys; assert runtime
  behaviour or contracts instead of scanning source text for copy strings.
- **Never loop redundant heavy computations or burn multi-second real sleeps in
  unit tests.** Do not repeat identical `applyContrast()` / theme calculations
  across inner loops when a single precomputed result suffices, and use injected
  clocks or millisecond-scale bounds instead of multi-second `setTimeout` waits.
- **Use the pre-merged i18n test preload rather than bundling 14 MB of locale
  JSON per test file.** Avoid pulling all locale catalogues through esbuild when
  testing ordinary UI components.

### Workflow authoring rules

- **Never add per-push macOS runners.** macOS runs belong in nightly
  `full-suite.yml`, `publish.yml`, or explicit opt-in `workflow_dispatch`.
- **Never add redundant `electron-vite build` steps.** Use
  `LOCAL_OPERATOR_UI_MAIN_ONLY=true` for bytecode / per-platform main passes and
  `LOCAL_OPERATOR_UI_RENDERER_ONLY=true` to compile the OS-independent renderer
  once on Ubuntu and share it across platforms.
- **Never check out the full tree for small scripts or cron sweeps.** Use
  `sparse-checkout` (with `fetch-depth: 1`) on cron, gate, and orchestration
  jobs, and pass `--ignore-scripts` to `pnpm install` whenever a job does not
  boot Electron.
- **Never add duplicate `push: main` full matrices.** Branch protection enforces
  required checks before merge; use nightly SHA-deduped schedules for post-merge
  drift instead of re-running the matrix on every merge commit.
- **Batch combined releases instead of cutting single-PR releases every hour.**
  Each `publish.yml` run spends macOS signing/notarization minutes across two
  architectures; wider combined release windows (~4–8 h) cut release runner
  spend proportionally.

## The pre-push gate

`git push` runs `.githooks/pre-push` (`scripts/pre-push-gate.mjs`), wired per
clone to local `core.hooksPath` by `scripts/hooks-install.mjs` (`prepare` passes
`--tolerate-failure`; manual `pnpm hooks:install` / `pnpm hooks:check` exit
non-zero on failure; full details in [`docs/hooks.md`](docs/hooks.md)).

- **Subject is the pushed ref from git stdin, not `HEAD`:** refuses foreign
  refs, dirty files that a leg would read, unreadable stdin, extra args beyond
  remote name/URL, or unknown flags.
- **Three delta-scoped legs (`scripts/ci-scope.mjs`):** touched `scripts/` via
  `lint:scripts`, touched `src/`/`bin/` via `biome`, and **serial**
  `pnpm check-types` only when TypeScript files change. Prose-only,
  evidence-only, and version-only diffs run nothing.
- **CI remains the authority:** build, pack/launch, audit, runtime-deps, and
  tests stay in CI (the gate prints omitted CI jobs on every push).
- **Never `--no-verify`:** if blocked locally, run equivalent legs manually and
  push with `PREPUSH_BYPASS="<reason>"`. Note that `PREPUSH_BYPASS` skips
  **every** leg at once — disclose the reason and manual verification for every
  dropped leg on the PR.
- **Worktrees predating `.githooks/` fail loudly** rather than pushing ungated.

Dry-run and contract test commands:

```bash
node scripts/pre-push-gate.mjs --since "$(git merge-base origin/main HEAD)"
node --test --test-concurrency=1 scripts/pre-push-gate.test.mjs
```

### Condense parity fixture: conflicts and the pin

`scripts/fixtures/condense.parity.json` and its manifest are GENERATED, and
`desktop.sourceHash` pins only bundle inputs that emit code (esbuild
`bytesInOutput > 0`). Never hand-edit either file (`scripts/condense-parity.test.mjs`
enforces it). When merging `origin/main` conflicts only on these fixtures, run
`node scripts/generate-condense-parity.mjs --resolve-merge` (refuses if any
other path is unmerged) and commit.

## Releasing: one owner per window, and no version bumps inside feature PRs

**Releasing is batched separately from merging — not a human-permission or
feature-ownership gate.** Agents own their features and fixes end-to-end through
review, merge, and release full-auto unless a human explicitly opted into a hold.
Merges accumulate on `main`; a single **release-window batching session** (the
window's "release owner") aggregates merged commits into one version bump, tag,
and pre-release GitHub Release so concurrent lanes do not race tags. Publishing
that Release with a non-`GITHUB_TOKEN` credential (for example `gh release
create` under the authenticated operator token — no manual human click required)
triggers `.github/workflows/publish.yml` directly (no manual pipeline steps):
tag validation, pre-release hold, npm publish, multi-platform
builds/installers/update metadata, signed-update verification
(`scripts/verify-signed-update.mjs`), and promotion to `latest`.

**macOS signing and notarization:** `.github/workflows/publish.yml` and
`.github/workflows/signed-update-candidate.yml` sign with the Radient Inc.
Developer ID Application identity (`MACOS_DEVID_APP_P12_BASE64` / `_PASSWORD`),
embed `MACOS_APP_PROFILE_BASE64` for the passkey keychain group, and notarize
via App Store Connect API key (`APPLE_API_KEY_P8_BASE64`, `APPLE_API_KEY_ID`,
`APPLE_API_ISSUER`). Retired secrets (`CSC_CONTENT`, `CSC_KEY_PASSWORD`,
`APPLE_ID`, `APPLE_ID_PASSWORD`) stay unused and guarded by
`scripts/mac-build-arch.test.mjs`. Renew the p12 certificate (expires
`2027-12-02`) and provisioning profile as a **pair**. Never add the WebAuthn
group to `entitlementsInherit`
(`docs/design/browser-challenges-and-passkeys.md` §3.4).

### PRs do not bump the version; merging is not releasing

`package.json` stays at the last released version on every feature and fix
branch. `scripts/version-bump-guard.mjs` (inside `CI Gate`) fails both:

1. any PR changing `package.json`'s `version` line without a `chore(release):`
   title (dependency/metadata edits are unaffected); and
2. the mirror-image defect: a `chore(release):` PR whose diff does **not** move
   `version`.

A mechanical 1-line `chore(release):` bump PR touching only `package.json`'s
`version` line is classified as a release bump: `CI Gate` runs `Change Scope`
and `Version Bump Guard` (~20 s, zero install), and `full-suite.yml` fast-passes
(`mode=skip`). That deterministic CI check plus `scripts/apply-release-bump.mjs`
and `scripts/validate-release.mjs` invariants gate a 1-line mechanical bump
without multi-agent review or QA ceremonies; a bump commit carrying any other
change is a defect.

Never use `--admin` to bypass a red guard or required check — `--admin` only
completes a core contributor's PR blocked solely by the missing approval (see
*Who may merge: two tiers*).

### The merge gate (full suite)

**The diff-scoped merge gate runs ONCE per final PR head, and a red gate blocks
merge.** Review rounds stay cheap because per-push CI does not run desktop tests
or macOS native proofs. Triggered by `pull_request: [labeled]` in
`.github/workflows/full-suite.yml`, its literal matrix-free verdict check is
`Merge gate (full suite)` (aggregating `changes`, `affected-tests`, `test`,
`desktop-tests-result`, `build-renderer-for-native`, and `native-proofs`):

- Ordinary feature/bugfix PRs run 2-hop `affected-tests` on 1 Linux runner (0
  macOS jobs).
- `BROAD` changes, the `run-full-suite` label, or **more than 210 selected
  affected test files** (`affected.json.files.length` after two-hop selection,
  not the number of files changed by the PR) trigger the full sharded suite.
- 1-line `chore(release)` bumps and inert `docs/**` PRs fast-pass (`mode=skip`).
- Nightly `schedule` on `main` (and manual
  `gh workflow run full-suite.yml --ref <branch> -f native_proofs=true`) run the
  full sharded suite + macOS `native-proofs` + `npx` smoke.

**Procedure:** once review rounds are clean and the head is final, run
`pnpm merge-gate <n>` (`scripts/merge-gate.mjs`), which removes and re-adds
`ready-to-merge` (re-adding an already-present label fires no event) and prints
the run URL. Do not run the full desktop suite locally as a substitute. Any
later push strands `Merge gate (full suite)` on the old SHA (`Expected`) and
requires running `pnpm merge-gate <n>` again; never retry a single job.

**Invariants:** no job `if:` in `full-suite.yml` may inspect labels (GitHub
counts a `skipped` required check as passing, so `run-full-suite` is evaluated
inside `changes`'s script). GitHub Merge Queue is unavailable on
personal-account repositories, so `ready-to-merge` replaces it. Because
`strict_required_status_checks_policy` is `false`, a green gate certifies the PR
head against base at run time; nightly `main` is the post-merge backstop. Verify
the live required checks on `main` via
`gh api repos/damianvtran/local-operator-ui/rules/branches/main`.

### The PR owner merges; nobody queues for a number

Merge your PR as soon as its review rounds are clean and fresh and required CI
checks are classified-green (exception: manifest-touching PRs serialize through
the fold window). Always read `Change Scope`'s summary — a skipped check is a
claim, not a pass.

**Fork PRs and `NPX Sanity Check`:** GitHub withholds repository secrets
(`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `MICROSOFT_CLIENT_ID`,
`MICROSOFT_TENANT_ID`) from fork PRs, causing `replaceBackendConfigPlugin` to
fail on `VITE_GOOGLE_CLIENT_ID` before diff-specific checks run. On a fork PR
that failure is environmental (evaluate all runnable checks plus agent review);
on same-repo branches it remains a real failure.

### Choosing the bump BY MATERIALITY, not by commit type

Choose **one** bump per combined window based on user-visible materiality:

- **`patch`** (default; prefer under-calling): fixes, internal improvements,
  performance work, and incremental features.
- **`minor`**: only when at least one PR in the window delivers a step-function
  capability users would call a new thing the app can do (many ordinary PRs do
  not add up to a minor).
- **`major`**: explicit human decision only (does not arise pre-1.0).

Every PR body includes `Release: <patch|minor> — <one-line user impact>`, which
the release notes quote verbatim (omit rather than inventing one if absent).
Commit types do not select version bumps.

### The window, and the release owner's procedure

**One batching session per window (release aggregation only, never a
feature-ownership or permission gate); the open claim PR is the lock (never a
message alone):**

1. **Check for an existing lock (list + `--jq`, never `--search` — parentheses
   break GitHub search):**
   ```bash
   gh pr list --state open --limit 500 --json number,title,headRefName,createdAt \
     --jq '.[] | select((.headRefName | startswith("release-next") or startswith("release/claim")) or (.title | startswith("chore(release)")))'
   ```
   Any output means an owner already holds the window: send that session (pid in
   its PR body) your PR number, merge SHA, and `Release:` line rather than
   starting a second release.
2. **Claim the lock first** by opening a draft PR from branch `release-next`
   with one empty commit naming your `lop sessions` pid and checklist, then
   announce via `send`.
3. **Tie-break two claims by earliest `createdAt`:** the later claimant closes
   its PR, deletes its branch, and hands off to the earlier owner.
4. **Adopt a dead owner** only if its pid is absent from `lop sessions` **and**
   both the PR's `updatedAt` and last owner comment are > 15 minutes old
   (comment on the PR, update pid in body, resume checklist).

Contributors merging during an open window must send their PR number, merge SHA,
and `Release:` line to the owner immediately; the owner **re-derives the window
immediately before `gh release create`**.

```bash
# 0. Dedicated in-repo throwaway worktree at a stable path (never $TMPDIR, never root checkout).
#    Confirm step 1 above returned no open release lock first.
WT=~/local-operator-ui/.worktrees/release-next
git fetch origin --tags
git worktree add "$WT" origin/main
git -C "$WT" switch -c release-next
git -C "$WT" commit --allow-empty -m 'chore(release): claim release window'
git -C "$WT" push -u origin release-next
gh pr create --draft --base main --head release-next --assignee damianvtran \
  --title 'chore(release): claim release window' \
  --body 'Release window claimed. Owner session pid: <pid from lop sessions>.
Window (tick as each merges):
- [ ] #<n> — <Release: line>'

# 1. Collect the window (--first-parent, never --merges) and verify no stray version bump.
#    The ^[-+] anchor is load-bearing so context lines do not false-match.
git log --first-parent --oneline v<PREV>..origin/main
gh pr list --state merged --limit 60 --json number,title,mergedAt,mergeCommit
git diff v<PREV>..origin/main -- package.json | grep '^[-+].*"version"'  # must be empty

# 2. Apply the 1-line bump, amend the SAME commit/PR, verify the invariant, then arm required CI.
#    Always pass --package "$WT/package.json" (default is CWD) and -o package.json (never -am).
#    Contract tested by scripts/release-baseline.test.mjs.
node "$WT/scripts/apply-release-bump.mjs" --package "$WT/package.json" --version X.Y.Z
git -C "$WT" commit --amend -o package.json -m 'chore(release): bump version to X.Y.Z'
git -C "$WT" push --force-with-lease origin release-next
gh pr edit <claim-pr-number> --title 'chore(release): bump version to X.Y.Z'
gh pr ready <claim-pr-number>
# When the 1-line invariant check is clean and the head is final:
(cd "$WT" && pnpm merge-gate <claim-pr-number>)
# Inspect all three named required checks; after they pass and the bump PR merges:
MERGE_SHA=$(gh pr view <claim-pr-number> --json mergeCommit --jq .mergeCommit.oid)

# 2b. Release-time pixel sweep on a captured checkout.
#     CI's Evidence Structure checks only tracked structure because docs/evidence-frames/
#     is gitignored. Most declared sets are live/hand captures rather than regenerated
#     frames from scripts/capture-evidence.mjs, so seed the frames tree once from a
#     captured checkout via APFS clone only if the destination does not exist.
#     Set CAPTURED_CHECKOUT to the source checkout before seeding. Copying into
#     an existing directory would nest evidence-frames; sweep it in place instead.
frames="$WT/docs/evidence-frames"
if [ ! -e "$frames" ] && [ ! -L "$frames" ]; then
  cp -Rc "${CAPTURED_CHECKOUT:?set the captured checkout}/docs/evidence-frames" "$frames"
fi && (cd "$WT" && node scripts/check-evidence.mjs)
#     Record `tree under review: src=... scripts=...` and `Evidence holds: ...` in the
#     release PR body and Release notes. If frames are absent/empty, record
#     `pixel sweep: not performed (no frames tree)` (never claim pixel coverage;
#     the sweep exits 1 and identifies the missing/empty input).
#     Exit 75 = machine-wide lease busy -> retry rather than reading 75 as a verdict.

# 3. Refresh origin/main; re-derive the window immediately before tagging. Include
#    every content PR reachable from the bump SHA (not later merges or the bump
#    PR itself). Hand-write notes, scan for draft markers, and target $MERGE_SHA:
git fetch origin main
git log --first-parent --oneline v<PREV>..origin/main
git log --first-parent --oneline "v<PREV>..$MERGE_SHA"
cp .github/RELEASE_TEMPLATE.md /tmp/vX.Y.Z.md && $EDITOR /tmp/vX.Y.Z.md
grep -inE '^# *draft|re-verify' /tmp/vX.Y.Z.md   # must match nothing
gh release create vX.Y.Z --target "$MERGE_SHA" --prerelease \
  --title 'X.Y.Z: <theme>' --notes-file /tmp/vX.Y.Z.md

# 4. Verify the peeled commit target (^{commit} handles annotated tags) and watch publish.yml:
git fetch origin --tags
git rev-parse "vX.Y.Z^{commit}"   # must equal $MERGE_SHA
gh run list --workflow=publish.yml --limit 3 && gh run watch <id>

# 5. Announce tag + Release URL on every PR in the window and to running contributors,
#    then remove the clean release worktree (investigate before forcing if dirty):
git -C ~/local-operator-ui worktree remove "$WT"
```

**Release pipeline behaviour & repair rules:**

- **`--target` vs bare tags:** never pre-create `git tag vX.Y.Z && git push --tags`;
  a bare tag triggers nothing, and `gh release create` against an existing tag
  attaches notes to whatever SHA it already points at. `scripts/validate-release.mjs`
  pins tag, commit SHA, and `package.json` version together.
- **`--prerelease` hold:** `electron-updater` polls `/releases/latest`, which
  ignores pre-releases; publishing as a pre-release keeps the previous complete
  Release answering until `publish.yml` builds, attaches, verifies, and promotes
  via `finalize-release`.
- **Hand-written notes enforcement:** `scripts/release-state.mjs` fails
  `open-release-window` (gating npm publish, builds, and promotion) on an empty
  body or GitHub's generated `## What's Changed`, and annotates missing
  `## What's New` or `Full Changelog`. Never use `--generate-notes` or the web
  UI's "Generate release notes". Recover by editing the Release body and
  re-running the failed workflow run (workflow-code fixes require a new run).
- **Repairs (`workflow_dispatch` on `publish.yml` with `release_tag` +
  `expected_source_sha`):** re-attaches missing assets without promoting
  (`scripts/release-state.mjs` refuses promotion on `workflow_dispatch`) or
  requiring the old Release to rewrite its notes. It **refuses npm publish by
  design** (`Manual repair requires the matching npm version to already exist`).
  If npm genuinely missed, re-run the original Release workflow run so the
  tarball V8-bytecode check still executes; never hand-publish an npm tarball.
- **Asset upload reconciliation (`scripts/upload-release.mjs`):** streams large
  installers with per-attempt timeouts and bounded retries; skips complete
  assets with matching byte size; refuses complete assets with a mismatched size
  (true collision); deletes and re-uploads incomplete `starter` records.
- **npm registry propagation lag:** a 404 right after `Build and Publish to NPM`
  succeeds is not proof of failure (registry recording lag has exceeded 27 min).
  Check the finished job for `+ local-operator-ui@X.Y.Z` and provenance (npm
  accepted it) and `npm view local-operator-ui time` (npm recorded it). An
  accepted version without a `time` entry is still recording; a `time` entry
  without the version/dist-tag is replication lag. Only neither signal after
  the job finishes is a genuine miss; budget for the worst measured recording lag.
- **Version-surface protection:** `version-bump-guard` (PR level),
  `scripts/validate-release.mjs` (release level), and the owner's anchored
  `git diff v<PREV>..origin/main -- package.json | grep '^[-+].*"version"'` check
  (window level — compare `git show <last-tag>:package.json` vs
  `git show origin/main:package.json` if needed) are the three layers guarding
  against stray bumps.

### Invariants a future agent must not break

- **Never weaken the artifact gate:** `build-macos` runs
  `pnpm verify-macos-artifacts` and `scripts/check-packaged-closure.mjs` before
  upload, `publish.yml` runs `scripts/verify-signed-update.mjs`, and
  `finalize-release` promotes to `latest` only once assets verify.
- **Tag the bump commit, never `main`'s head** (`scripts/validate-release.mjs`
  requires tag, SHA, and `package.json` version to agree).
- **Never pre-create a bare tag** — let `gh release create --target` create it.
- **Always publish as `--prerelease`** and let `finalize-release` promote it.
- **Derive the window with `git log --first-parent --oneline`**, never
  `--merges` (which silently drops squashed PRs).
- **No version bumps on feature branches** — enforced at PR time by
  `version-bump-guard` and verified at window time by the anchored
  `^[-+].*"version"` diff check.
- **A `DIRTY` PR gets no new CI:** always check
  `gh pr view <n> --json mergeStateStatus` (and `gh pr checks <n>`) before
  trusting green checks, and re-check after any rebase or merge.
- **A classified-inert head does no substantive work beyond `Change Scope`
  and `Version Bump Guard`:** the other required checks still report the
  classified no-op result on their normal triggers. Read the classification
  summary before treating a green check list as evidence.
- **Never force-push (`non_fast_forward`), and never merge on a red required
  check.** Verify required checks live with
  `gh api repos/damianvtran/local-operator-ui/rules/branches/main`.
- **Write access to `main` is release authority:** branch rulesets plus the
  visible Release creation boundary govern what reaches users (the
  `signed-update-candidate` environment does not narrow it).
- **Never leave an orphaned bump on `main`:** either finish the release
  (`gh release create vX.Y.Z --target <bump-sha> --prerelease --notes-file <notes>`)
  or revert it (`git revert <bump-sha>`).
- **Linux AppImage `.upd_info` is written only during toolset prep:**
  `build-linux` prepares the runtime via
  `scripts/appimage-update-info.mjs prepare-toolset` (`APPIMAGE_TOOLS_PATH`).
  Never edit a finished AppImage post-build (breaks blockmap and
  `latest-linux.yml`), and keep uploading `dist/*.AppImage.zsync`.

## Notes for Future Agents

- **Do not bump versions inside feature PRs.** Land the PR once review rounds
  are clean/fresh and required CI is classified-green; keep `package.json` at
  the last released version on feature branches.
- **Ship full-auto through the combined release window (unless held).** Unless
  the operator explicitly asked for PR-only, merge-only, or a release hold,
  complete delivery end-to-end after merging: hand your PR number, merge SHA,
  and `Release:` line to the active release-window batching session if a lock
  PR is already open, or claim the window and cut the combined Release yourself
  (following *The window, and the release owner's procedure* literally, lock
  first).
- **Hand-write release notes from `.github/RELEASE_TEMPLATE.md`:** never
  `--generate-notes`; list every PR from `git log --first-parent`, keep the
  compare link, write `## What's New` as user-facing prose, and place PR numbers
  and verbatim `Release:` lines under `## PRs`.
- **Choose bump by materiality, not commit type:** one bump per window, `patch`
  default; every PR body carries `Release: <patch|minor> — <one-line impact>`.
- Never discard unrelated uncommitted changes; scope every commit strictly.

## Who may merge: two tiers

**`.github/CODEOWNERS` is intentionally pattern-free** so opening a PR never
triggers automatic review requests (the owner set is documented in its comments).

**Live branch rules are the source of truth:** inspect active rulesets with
`gh api repos/damianvtran/local-operator-ui/rules/branches/main` — **never** the
legacy `branches/main/protection` endpoint (which returns `404` even when modern
rulesets enforce protections). On `main`, the branch rules enforce `non_fast_forward`,
`required_approving_review_count: 1` (with `allowed_merge_methods: [merge,
squash, rebase]` and `require_extra_approval_for_unattributed_changes: true`),
and required status checks (`Bytecode Build Check`, `CI Gate`, and
`Merge gate (full suite)`). On a personal-account repo, `RepositoryRole` id 5
(`bypass_mode: always`) belongs solely to the owner (`damianvtran`); any
user-scoped `bypass_mode: pull_request` actors still need separate write access,
cannot push directly, and must not use the bypass on a Tier-2 PR. Get the ruleset IDs from the
branch-rules response and inspect actor modes with
`gh api repos/damianvtran/local-operator-ui/rulesets/<id>`; verify current write
access via the collaborators endpoint below. A ruleset entry or a pending
invitation is not proof of write access.

- **`REVIEW_REQUIRED` is not a stop sign on a core contributor's PR.** The ruleset
  applies one rule to every author, so GitHub shows "Review required", `BLOCKED`
  and "the base branch policy prohibits the merge" on a core contributor's PR too.
  That block exists for everyone else. Look the PR's author up in the core
  contributor list in `.github/CODEOWNERS` **on `main`**, never on the PR's
  branch, because a PR can edit that file and add its own author: `git fetch
  origin main && git show origin/main:.github/CODEOWNERS`. If the author is on it,
  the PR's agent rounds are clean and the required checks are green, merge; when
  only the missing approval blocks the merge, use `--admin`. Do not ask anyone for
  an approval.
- **Tier 1 — the PR is a core contributor's:** `damianvtran`, `bbqben`,
  `olafagbemi`, `sherman-tsui` and `SanaKetabchi`, as listed in
  `.github/CODEOWNERS`. **No human approval is needed** (operator decision,
  2026-12-23): a clean, fresh, independent agent review plus classified-green
  required CI is sufficient to merge. An agent acting for any of them, under that
  contributor's account, opens the PR, gets it reviewed and merges it; it does not
  hand it to the owner, and another core contributor's agent may complete the merge
  too. Because GitHub forbids approving your own PR (`422 Review Can not approve
  your own pull request`), try normal merge first; if refused solely for missing
  approval, complete with `gh pr merge --admin` (it needs the ruleset bypass each
  core contributor has, not the admin role) and **disclose plainly** on the PR (and
  release notes if shipped) that independent agent review served as approval
  because an account cannot approve its own PR (never frame it as bypassing a
  broken control — the approval count protects Tier 2). Never `--admin` past a red
  required check.
- **Tier 2 — the PR is anyone else's:** someone not on that list, even with write
  access. It requires **both** an approving GitHub review from a core contributor
  **or a core contributor's agent** **and** a clean independent agent review. An
  agent's approval says that an agent recorded it. **Never use `--admin` on a
  Tier-2 PR.** An agent acting for an outside contributor asks for that approval in
  a plain PR comment, with no `@`-tag and no reviewer added.
- **Never approve your own work:** author and reviewer must be distinct agents.
  Post `### Agent review — round <N>` on the pushed head with `Reviewer:` (actual
  agent and model) and `Scope: <base>..<head>`. A stale head is not an approval;
  retain clean rounds across a mechanical rebase only with a `git range-diff`
  `=` / identical-patch proof and no file overlap. Check any overlapping delta.
- **Focused 2-wave review rhythm (see `guide://delivery`):**
  - **Wave 1:** push one clean head and run applicable streams concurrently —
    consolidated `reviewer` (code diff + real-path QA) and, only when
    user-visible surfaces or interaction flows change, consolidated `designer`
    (visual craft + end-to-end UX). Surface genuine BLOCKER/MAJOR findings
    upfront (pre-existing defects are `out of scope — pre-existing` and never
    gate). Batch all accepted Wave 1 findings and CI fixes into **one**
    remediation commit with regression tests and **one** concise reply disposing
    each finding.
  - **Wave 2:** verify only `<prev-head>..<head>` and direct regressions,
    re-running only streams whose surface moved; defer remaining minors/nits
    in-thread rather than opening Waves 3+. **Clean rounds are terminal** —
    never post an empty "no findings" remediation reply.
  - Mechanical 1-line `chore(release):` version-bump PRs rely on deterministic
    CI and a short independent check of the 1-line release invariant (see
    `CONTRIBUTING.md`); no separate QA/design or multi-agent waves. This does
    not waive required checks or either tier's merge authorization.
- **PRs open non-draft, with no human reviewers or `@`-tags** unless the
  operator explicitly asks for reviewers on that PR (sole draft exception: the
  release-claim lock PR). When reviewers are explicitly requested, run
  `gh pr edit <n> --add-reviewer <handle>` without a leading `@` and confirm
  write access via `gh api repos/damianvtran/local-operator-ui/collaborators`.
  Assign ordinary PRs to `damianvtran`; assignment is not a review request.

### Desktop CI capacity partitions

Per-push PR CI does not run desktop shards; `.github/workflows/full-suite.yml`
runs them at the PR merge gate for `BROAD`, more than 210 selected affected test
files (not changed files), or `run-full-suite`; also nightly on `main` and via
`workflow_dispatch`.

- **Derived inventory (`scripts/desktop-test-inventory.mjs`):** every
  `scripts/**/*.test.mjs` minus the explained `EXEMPT` table plus explicit
  `EXTERNAL_TESTS` registrations (inspect live via
  `node scripts/desktop-test-inventory.mjs list`). Adding a test under `scripts/`
  edits no shared list; any display-bound/heavy/separate-job test is added to
  `EXEMPT` with its reason in the same PR. Local `pnpm test:desktop` runs the
  whole inventory through the guarded runner; `pnpm check-changed` runs
  `pnpm test:guards` in its place.
- **Sharding (`scripts/desktop-test-shards.mjs`):** `SHARD_COUNT` (currently 6)
  is the single source of truth — `partition`, all modes, and CI's matrix
  (`fromJSON(needs.changes.outputs.shards)`) derive from it, and the planner's
  test in `GUARD_TESTS` fails if the workflow hardcodes lanes. Raise
  `SHARD_COUNT` rather than tuning `SHARD_SALT` when lanes approach capacity.
  Keep the memory and concurrency guards, 50-minute cap, and cancellation
  policy; extra shards buy capacity/headroom, not proof of leak repair or
  balanced runtimes. `SHARD_FILE_CEILING` (`210` files, precautionary cap) fails
  a plan above 210; do not raise it without a measured run at the proposed size.
  `SHARD_WARNING_LANE` (`200`) prints an additive stderr warning on every plan
  at/above that threshold; it never replaces the hard failure.
  Tag-dialog tests belong to shard 0 only; native QA bundling runs via `ci.yml`'s
  opt-in `qa-bundle` (`workflow_dispatch`).
- **Fail-closed aggregate (`desktop-tests-result`):** consumes every
  same-head/checkout/inventory receipt, rejects missing/failed/cancelled shards,
  and reconstructs the disjoint complete file inventory. Explicit `unit=false`
  skips workers/result; unknown classification or failed workers cannot produce
  a green aggregate.
