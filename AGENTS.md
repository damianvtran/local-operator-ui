# AGENTS.md

This file defines project-specific operating guidelines for AI coding agents working in this repository.

## Repository Context

- Project: `local-operator-ui`
- Stack: Electron + React + TypeScript, **Tailwind v4 + shadcn** (migrating off MUI 6 + Emotion)
- Primary branch for releases: `main`
- Version source of truth: `package.json` (`version`)
- Release tag format: `v<semver>` (example: `v0.12.8`)
- Package/build tooling: `pnpm` scripts in `package.json`

## General Project Guidelines

- Keep changes scoped to the requested task; do not refactor unrelated areas.
- Do not revert or overwrite user changes that are outside your task.
- Never launch the app in a way that takes the operator's window focus. Every
  agent-driven run names a window mode; see *Running the app without taking the
  operator's focus* below.
- Prefer small, explicit commits with clear conventional-style messages.
- Before finalizing, run the narrowest relevant checks for touched code.
- Follow existing code style and project conventions (Biomes/TS settings already configured).
- No emojis in code, comments, UI copy, or commit messages.
- Claims must cite values that still hold. When a number moves — the chat column's floor is 172px, not
  the 220px early docs assumed — comments and guarantees compiled against the old value are false until
  re-read; re-read them in the same change that moves it. (Siblings: *What a capture may claim*, below.)
- The family applies upward, to what an engineer may claim: **a pin carries its why** (a pin without its
  reason is indistinguishable from a stale value); **a failure must not wear a verdict's clothes** (a refusal is
  not a frame, an unknown is not a pass); **when a guard and a constant disagree, ask which is right, not who decides**;
  **an "anywhere"/"all" claim is a claim you must sweep** (a universal is only true if you looked everywhere it claims).
  Log the expectation before the reading, and let it fail in public. (Siblings: *What a capture may claim*, below.)

## Design and branding — read before any visual change

**[Branding and design system](docs/branding.md) is the design contract.**
Read it before changing any visual surface, and read § 7 before touching
anything that renders agent output. The short version of the parts most often
got wrong:

- **Name roles, never colours.** `bg-surface`, `text-ink-muted`,
  `border-control` — never a hex, never `theme.palette.*` in ported files. If a
  value maps to no role, the system is missing one; add it to the contract
  rather than working around it.
- **Fifty-nine themes are user-selectable.** A "Dracula" theme is a promise to a
  user, so the brand ports as roles with contrast floors, not as brand green
  applied everywhere. Only the two `localOperator*` palettes are the brand.
- **`hairline` vs `border-control`.** Decorative rules vs the sole boundary of
  a control. The second has a 3:1 floor; conflating them is how the app once
  shipped inputs bounded at 1.25:1.
- **Follow the [Floating panels](docs/branding.md#floating-panels) contract**
  for pickers, dialogs and other floating cards: use the shared, borderless
  treatment with a subtle palette-driven gradient and one `shadow-overlay`.
  Preserve Window glass and focus; in-flow cards do not get the shadow.
- **Disabled changes colour, never opacity. Focus is `outline`, never
  `box-shadow`** — this app is mostly scroll containers, and box-shadow rings
  get clipped by `overflow: hidden`.
- **Nothing lifts, scales or translates on hover.** Hover is a colour step.
- **Attention counts use the shared accent badge; totals use the subtle numeral.**
  (`AttentionBadge` in `shared/components/ui/attention-badge.tsx`, operator
  2026-10-28.)
- **Agent output has a hierarchy** (§ 7): a question for the user is the most
  prominent thing on screen; internal reasoning is hidden by default. A
  completed action is one quiet line, not a card.
- **Keep the [Nested dock](docs/branding.md#composer-the-nested-dock) out of
  the transcript scroller.** Keep activity above it, the shelf separate from
  the editor, and staged files inside the editor (full previews are dialogs).
  Preserve compact access, local focus indicators and the transcript anchor.
  Do not give the dock floating elevation or a resting/focus frame; matte
  changes must not alter Window glass coverage.
- **Use one [Shared inset](docs/branding.md#shared-inset-for-primary-pages)** for
  the primary workspace, not a card per column. Keep edge-to-edge rails,
  title-bar controls and inner scroll cues distinct; see the
  [workspace checklist](docs/AGENTS.md).
- Write copy in sentence case. The Shared inset's sidebar group labels use
  uppercase presentation only. Monospace is machine voice only.

### Where colour comes from

One source, two consumers. `shared/themes/palettes/*.ts` holds one `ThemePalette` object per selectable
theme — fifty-nine of them today; MUI consumes them as hex (≈299 `alpha()` call sites
cannot take a `var()`), and Tailwind consumes CSS variables generated from the
same objects. After editing any palette run `pnpm gen-themes`, and never
hand-edit `styles/themes.generated.css`.

`pnpm check-themes` enforces both freshness and the contrast floors, asserting
over component triples (ground + fill + border + ink) rather than token pairs.
**Adding a component with its own fill and border means adding a row to
`CONTROLS` in `src/shared/theme-engine/contract-tables.mjs`** (the contract's
tables live there so the renderer's composition engine holds composed palettes to
the same floors; `scripts/contrast-contract.mjs` imports them) — green output
about a component nobody listed is not evidence about that component.
`pnpm check-themes` also runs the contract at the four non-Standard contrast
presets (`scripts/check-contrast-presets.mjs`), so a new row must hold on every
palette at Soft, Gentle, Strong and High too.

### Shared inset for primary pages

Use one [Shared inset](docs/branding.md#shared-inset-for-primary-pages) at the route
body boundary. The outlet keeps the frame through loading, error and content.
Ordinary routes spend native clearance before their frame. Settings and Agents
keep their secondary rail edge-to-edge and their content frame evenly inset;
each column spends the clearance once inside its ground, outside its scrollport.
Keep the drag lane/band out of controls and do not add a second pad to nested
content. Trim redundant route headings, not selected-item or conversation
context, instructions or feedback.

Share the frame, not the page layout: keep pane grounds, sticky bands, focus
and local scroll ownership. Chat's tabs and Browser's tab/address rails stay
outside their own body frame; the outlet never wraps those bodies again. Team
Bridge mounts its left rail in the shell and takes the outlet frame on the
right. Browser reports a rectangular host fully inside the rounded clip, not
rounded native hit testing. Keep the embedded Chat Browser unchanged. Source
checks are not rendered or native verification.

### Panels run to the window edge

These rules cover genuine edge-to-edge chrome, shell rails and documented
legacy routes, not columns inside a Shared inset.

- **A full-height edge-to-edge panel starts at y0, including under the invisible
  titlebar.** The mechanism is two utilities in `styles/index.css`:
  `panel-flush` on a route root that owns the whole window height, and
  `panel-top-pad` on a full-height panel column. The lane is a single
  transparent overlay that reserves no height, so there is no route opt-in and
  no per-route inset to compute. Never inset a panel or give
  it a top margin to clear the traffic lights. The clearance is **padding inside the panel**, so the panel's own
  ground reaches the window edge while its content starts below the controls.
  The difference is visible in one direction only: padding is invisible, an
  offset panel is a band. This was reported three times (the Library sidebar,
  the canvas right bar, and Team Bridge) and each time the bug was the same
  relocation — the space existed, but outside the surface that should own it.
  An ordinary Shared inset route instead has a shell-owned boundary below the
  lane. Only the matched full-height split routes use the inset panel contract
  above; do not add panel padding to any other framed route.
  **The element that wears `panel-top-pad` must be the same box that paints the
  panel's ground.** A padded wrapper with no ground of its own is exactly the
  band this rule forbids; a content column inside a grounded, `panel-flush`
  ancestor needs no ground of its own, and adding one there is a second tone
  step where the panel already has one.
- **Full screen keeps the same rule with a smaller number.** With no OS
  controls over the window, every OS and chrome mode resolves the top inset to
  `--chrome-fullscreen-top` (one 8px step, `styles/index.css`) instead of 0, so
  first rows do not sit hard against the screen edge. It is still **padding
  inside each edge-to-edge panel or above the workspace frame** — it rides
  `--chrome-strip-h`, which `panel-top-pad`, `panel-scroll` and the shell's
  `<main>` already read. Legacy panel grounds still reach y0, and the lane and
  route band are hidden
  so no drag surface or second inset appears. Windowed layouts (mac lane, WCO
  insets, native frames) do not change. No transition on the padding; it flips
  in the frame the `data-chrome-fullscreen` attribute does.
  `scripts/chrome-fullscreen-inset.test.mjs` resolves the cascade per state.
- **Separate panels by ground value; a panel's edge may carry one `PanelEdge`
  seam, never a border.** The tone step is what separates two planes, and the
  old borders were removed three times, each time because the line started
  below the titlebar strip and stopped in mid-air. On 2026-10-30 the other half
  of that trade surfaced: between two full-height planes the step alone (ΔE00
  2.32 in `localOperatorLight`) is a field-sized difference, so one sanctioned
  mark was added — `PanelEdge`, a positioned 1px `hairline` at 75%, defined in
  `panel-edge.tsx` and specified in
  [edge-to-edge rail rules](docs/branding.md#edge-to-edge-rails-and-legacy-flush-panels).
  An inset gutter replaces the seam. A new `border-l`/`border-r` on a panel is
  still a regression by construction: the
  earlier removals were about a border in the wrong place, not about the idea
  of an edge, and a border costs the panel a pixel while a scroll container
  cannot spare one.
- **A translucent panel must still occlude what scrolls beneath it.** A sticky
  header whose ground lets rows bleed through is not "glass"; it is a
  readability failure. Use the panel's ground (and its blur, where the theme
  asks) so the content behind is hidden, not merely dimmed.
- **Scrollbars sit outside the content constraint.** Size the content column
  so its scrollbar occupies the gutter rather than narrowing the measure; a
  scrollbar inside the padding makes text reflow when it appears, which reads
  as a jump.

### Shared inset chat workspace

Follow the [Shared inset design contract](docs/branding.md#shared-inset-chat-workspace).
Keep native chat chrome edge-to-edge; inset only the shared chat and docked
inspector frame below it. Use the shared clearance once. Do not add panel
seams, card backing, a border or shadow to that shell. Keep tabs in the OS
titlebar; preserve drag exclusions, hit areas, focus and pinned-lane behavior.
Keep Teams/Agents launchers and group headings consistent with the conversation
list, transcript fades in the scroller, and the Nested dock matte without
changing its geometry or glass coverage. Treat auto-cleanup as an opt-in design
pending Core verification, not a shipped guarantee.

Use the [Shared inset evidence](docs/branding.md#shared-inset-evidence) checks
for visual changes; hidden renderer captures do not prove native clicks or drag.

### One trap worth knowing

Always route `className` through `cn` from `@shared/lib/utils`. It registers
our custom scales with `tailwind-merge`; without that, a type step and an ink
role in the same call collide and one is dropped **silently** — the component
still looks right because colour inherits from `body`, until it renders on a
ground where it does not.

## Internationalization: mandatory policy

**No new user-facing copy ships unkeyed, and no new feature ships in English
only.** These rules are gates, not aspirations.

- **All user-facing copy goes through `t()`.** No hardcoded strings in JSX text,
  props, `aria-label`, `placeholder`, `title`, `alt`, toasts, dialogs, menus or
  window copy. English is just another catalogue; there is no direct-string path.
- **Every key, every language.** `i18n/languages.json` is the machine-readable
  manifest of supported languages, shared byte-for-byte with the core repo;
  read it, do not infer the set from locale directories. Every new or changed
  key must exist in every language whose status is `supported` - including
  languages added later. A feature is not done until it is localized in all of
  them; English-only is a missing feature, not a follow-up.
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
- **Adding a language** means a manifest row, a style guide and audited ledger
  rows for every namespace. **Removing one** is a product decision, never a
  cleanup an agent makes on its own.
- **Generated files are hands-off.** `src/i18n/keys.gen.ts` and any shipped-locale
  data are generated; never hand-edit them. Regenerate instead.

Read `docs/I18N.md` for the contributor HOWTO and audit-evidence contract.
The mechanics:

- **Core:** `src/i18n/` owns the typed catalogue, ICU-message `t()` and locale-aware
  formatters; React bindings live in `src/renderer/src/shared/i18n/`. Use `t()` for
  interface copy, not text-as-key or a second translation mechanism. English is
  bundled as the per-key fallback; `registerCatalogue(locale, messages)` layers
  additional messages over it.
- **Language has one owner:** the backend `language` setting. General Settings'
  interface-language picker writes it through `settings.edit`; the UI reads the
  resolved tag from `GET /v1/capabilities` when `features.i18n` is advertised.
  `auto` follows the backend's OS-locale resolver (subject to its override and
  shipped-locale rules). Before negotiation, the main window uses the tag the
  backend last confirmed (a localStorage CACHE written only from a capabilities
  answer, `src/renderer/src/shared/i18n/last-language.ts`), else
  `navigator.language`, then `en`; with an older backend, the device. Do not add
  a localStorage preference or use `setLocale()` as a production override;
  backend choices own availability. A change of the backend's resolved language
  invalidates every cached query (`refreshServerLocalizedQueries`), because the
  backend renders much of its copy per request in that language.
- **Add a string:** put a stable semantic `ui.<area>.<name>` key in
  `src/i18n/catalogues/en/ui.<area>.json` (for example
  `ui.settings.language.external_notice` in `ui.settings.json`), and translate it
  into every language whose status is `supported` in `i18n/languages.json`,
  following the locale's style guide. Use ICU placeholders for values/plurals
  rather than concatenated sentences; optional sibling
  `ui.<area>.context.json` files describe translator context, not keys. Run
  `node scripts/i18n/generate.mjs` and commit `src/i18n/keys.gen.ts` with the
  catalogue change. `t()`'s generated types reject unknown keys and missing,
  extra-on-bare-key or wrongly typed parameters at compile time.
- **Add a locale:** add its row to `i18n/languages.json` and mirror the
  namespace files under `src/i18n/catalogues/<locale>/`, preserving English keys
  and ICU arguments. The generator discovers every present locale directory and
  emits `bundledCatalogues` (`en` aliases `bundledEnglish`). Regenerate before
  the backend can select the tag and coordinate backend eligibility/rollout: a
  directory alone is not audited activation. Do not hand-edit generated types
  for translations.
- **Commands/gate:** `pnpm check-i18n` runs generator freshness (`--check`),
  `scripts/i18n/check-strings.mjs`, the ledger and context gates, and
  `scripts/i18n/check-coverage.mjs`, which fails when a `supported` manifest
  language is missing an English key — key by key, so a new key added inside
  an already-incomplete namespace cannot slip through. Known gaps live in
  `i18n/coverage-allowance.json`, one `(locale, namespace)` entry per reason
  with the exact sorted missing key IDs, an owner and a payoff (ticket or ISO
  date). That list is shrink-only: a listed key that is no longer missing fails
  until `--update` drops it, and the check fails when the allowance grows
  relative to the base branch. CI runs this gate in the `Language Coverage` job
  for any change under `src/i18n/**`, `i18n/**` or `scripts/i18n/**` — including
  an allowance-only edit — with the comparison base taken from the pull
  request, so the policy is enforced at merge rather than by convention.
  `pnpm check-types` checks typed call sites. The
  scanner ratchets literal JSX text and copy attributes against
  `i18n/baseline.json`, and every finding blocks: there is no advisory scope.
  A file with counted literals and no recorded entry fails rather than starting
  at zero, so a new file is covered from its first commit — capture it with a
  reviewed `node scripts/i18n/check-strings.mjs --init --force`, whose
  added/raised/pruned summary is the baseline diff a reviewer reads. Lower
  ceilings with `node scripts/i18n/check-strings.mjs --update <paths>` when
  extracting copy; the only exemptions are `i18n/allowlist.json` entries and
  `i18n: ignore` comments, both of which require a reason. It does not yet scan
  every string expression. No locale-management CLI is defined in this UI repo;
  these are its existing developer commands, not a client-side
  language-setting command.

## Useful Commands

- Install deps: `pnpm install`
- Dev app: `pnpm dev` (needs `.env`; copy from `.env.template`)
- Dev app, no window: `pnpm dev:headless`
- Built app, no window: `pnpm app:headless <extra electron args>` (no `--`
  separator — see the launch section)
- Built app, driven by an agent: `pnpm app:driver` (see `docs/agent-driver.md`)
- Lint: `pnpm lint`
- Lint fix: `pnpm lint:fix`
- Lint scope over the scripts tree: `pnpm lint:scripts`. `pnpm lint`'s path list is
  hand-written and leaves `scripts/` out — the proof harnesses, evidence rigs and
  release gates, i.e. the code that decides whether other things are verified —
  which is how a formatter error rode into a merged pull request green. This gate
  runs the same `biome check` over the `scripts/` files a change touches, compared
  against a base ref (`origin/main` locally, the merge commit's first parent in
  CI), so a violation cannot ride in with the diff that introduces it. The rest of
  that tree's pre-existing backlog is burnt down as files are touched; widening
  `pnpm lint` to name `scripts/` outright is the follow-up once it is gone. See
  `scripts/check-scripts-lint.mjs`.
- Change scope, and the local equivalent of the whole CI job set:
  `pnpm check-changed`. It runs `scripts/ci-scope.mjs`, the same module the
  `Change Scope` job in `ci.yml` runs, so a developer's run and the workflow
  cannot drift into two opinions about which jobs apply — the same ethos as
  `pnpm lint:scripts` above, and the same reason this repository states it. See
  *Change scope* below.
- Targeted tests: never run the full desktop suite for a PR. Start from
  `pnpm test:affected` (tests the diff reaches, plus the tree-wide guards),
  then add callers and neighbours it missed by judgement, and run any exempt
  `pnpm test:*` it names. Record `pnpm test:affected --run --evidence` under
  the PR's `## Targeted test evidence`, fresh on the current head; cover or
  state every UNREACHED and BROAD path. The full suite runs in `full-suite.yml`
  on each `main` push and nightly, and ONCE on a pull request: at the merge gate,
  from a `ready-to-merge` label event (*The merge gate (full suite)*). It never
  runs per push on a PR; no issue is filed for a red `main`. After merging, follow
  `main`'s next full-suite run for your merge commit; if it is red because of
  your change, fix forward or revert. See `scripts/affected-tests.mjs`.
- The merge gate: `pnpm merge-gate <n>` removes and re-adds the `ready-to-merge`
  label - the only trigger the full suite has on a pull request - and prints the
  run it started. Run it when the review rounds are clean and the head is final,
  and again after any later push. See *The merge gate (full suite)*.
- Typecheck: `pnpm check-types`
- Build: `pnpm build`
- Theme gates: `pnpm check-themes` (freshness + contrast floors)
- Regenerate theme CSS: `pnpm gen-themes`
- Bundle size: `pnpm bundle-size`, `pnpm startup-closure`
- Component gallery: `pnpm storybook`
- Storybook cache: Storybook 8.6 never evicts `node_modules/.cache/storybook` (one
  hash-named dir per config dir, i.e. per worktree; 85 / 6 GiB by `du` in six days), so
  `.storybook/main.ts` runs `scripts/storybook-cache-prune.mjs` at every start: entries
  older than 48 h go, then oldest-first down to 40, never one touched in the last 6 h or
  the current run's. It is all regenerable and fails open. Off: `STORYBOOK_CACHE_PRUNE=off`;
  tune: `STORYBOOK_CACHE_MAX_AGE_HOURS` / `_MAX_ENTRIES` / `_MIN_KEEP_HOURS`.
- Storybook for a rig or a QA lane: `node scripts/with-storybook.mjs -- <command>`
  (see the rig rules below) boots one, exports `STORYBOOK_ORIGIN`, and stops its whole
  process group on every exit path - do not leave a bare `storybook dev` running.
- Fold an evidence stamp after a merge: `pnpm evidence:fold` (resolves
  `docs/evidence/manifest.json` per field, re-derives the counts from the merged
  tree, runs the guards and stages the result - one commit per fold).
  `pnpm evidence:fold:install` wires the clone's merge driver once, so `git merge
  origin/main` does not stop on a manifest conflict at all; `pnpm evidence:fold:check`
  is the read-only form (the merge-driver wiring, not the push hook). The driver
  resolves a MERGE and nothing else - a rebase, cherry-pick or stash-pop still stops
  on the manifest, by design (see the evidence section below).

`pnpm check-evidence` is the PIXEL sweep, and it runs where the frames are: it is
not in CI (a fresh checkout has no frames tree) and its CI half is
`node scripts/check-evidence-structure.mjs`; on this fleet it is the release
path's step 2b. It admits **one sweep per machine**, across worktrees and
isolated `HOME`/`TMPDIR` runs. It requires Python 3 with POSIX `flock` (macOS/Linux)
and uses the permanent `/tmp/local-operator-ui-check-evidence.lock` file. A busy
lease exits **75** with `DEFERRED` and checks no frames; retry after the owner
finishes, rather than waiting inside the command. The sweeping process holds the lease
itself, for the whole decode: frames are decoded in process (no child to
inherit the descriptor), so a killed sweep releases admission when it dies.
Dead holders recover automatically when the last descriptor closes: **never
delete the lock file** or reclaim it by PID/age, which splits the lock inode.
Missing locking support or a file owned by another OS user fails closed. The
worker and, where the guard can set it, the sweep's own process run at niceness of
at least 10 where permitted; a priority failure warns without disabling
admission. This bounds the full sweep,
not independent capture scripts importing the single-frame predicate. Run
`node --test --test-concurrency=1 scripts/evidence-run-guard.test.mjs` for the
lightweight subprocess/CLI contract tests; they use isolated synthetic evidence,
not the committed image set.

**A manifest-touching merge is still a fold, but no longer a chore.**
`docs/evidence/manifest.json` used to pin `srcTree`/`scriptsTree` to
`git rev-parse HEAD:src`/`HEAD:scripts`, and the gate failed a mismatch with
"re-capture and re-stamp" rather than a warning - so `main` moving a rig, or any
sibling branch landing one, invalidated the stamp for everybody holding a branch,
whether or not that branch's own frames changed. Measured 2026-10-03: 32
first-parent merges onto `origin/main` in 24 hours, 29 of them moving `src/` or
`scripts/`, with a median gap of ~30 minutes - and 51 of the last 120
manifest-touching commits were re-derives, 33 of which moved ONLY the pair. That
pair is now RETIRED (`scripts/drop-evidence-stamps.mjs` is the one-shot that
removed it): the manifest declares its counts and its citations, and the tree it
describes is no longer asserted. See "What this file certifies" below for what
that gives up.

What is left of the fold is real but small: `pnpm evidence:fold` resolves the
manifest a field at a time when two lanes genuinely both edited it, re-derives
the counts when a merge moved the story list, the theme list or the frames, and
stages the result:

```
git merge origin/main        # with `pnpm evidence:fold:install` once per clone,
                             # this does not stop on the manifest at all
pnpm evidence:fold           # resolve + re-derive + stage, one commit
```

A fold whose upstream moved only `src/` or `scripts/` now prints *"the manifest
already describes this tree - nothing to do"* and writes nothing - that is the
normal case, not a rare one, and it is the invariant the change was made for.

`scripts/evidence-fold.mjs` resolves `docs/evidence/manifest.json` a FIELD at a time
from the three sides git already holds (pass-describing fields are this branch's,
listings are the union, ANY object both sides hold is merged per key at every
depth - never taken wholesale from the side that moved it, which is how a nested
key the other side still carries used to vanish (`main` lost
`partialCapture.addedSurfacesNote` at PR #748's merge, and the next fold onto this
branch propagated the loss) - and the derived fields are re-derived from the
merged tree -
that includes `partialCapture.refreshedFrames`, re-derived whenever the merged
file carries a `partialCapture` at all and counted over the frames OUTSIDE every
declared `supplementary` set, which is the denominator its own guard asks it
about), runs the guards over the result and refuses to write a manifest that
fails them: `stampFailures` (the tree half, which already folds the
`partialCapture` and `countsMean` checks in) and `citationFailures`, plus
`citationAncestryFailures` wherever the clone is deep enough to answer it - a
shallow clone cannot, and the run SAYS so rather than reporting a failure it
cannot know. A refusal leaves nothing half-resolved: the merge's conflict on the
manifest is restored with `git checkout -m`, so `git status` shows the same
unmerged path the run started with, and the refusal names the way forward.
`--install` wires its merge driver into the clone's local config (and `prepare`
does it on install); `--check` is the read-only form for THAT wiring - the merge
driver, not the push hook - and exits non-zero with what to run when it is
missing. The driver resolves a MERGE and nothing else: outside a merge git hands
a driver the UPSTREAM side as `%A`, so under a rebase, `pull --rebase`,
cherry-pick, revert, `am` or stash-pop it exits non-zero and git stops on the
conflict exactly as it did before the driver existed. It can name the operation
where git leaves a marker it can read - `rebase`/`pull --rebase` and `am` - and
refuses the rest generically: a single-commit cherry-pick, a revert and a
stash-pop record no marker until the step they are running finishes, so those
refusals say that rather than guess. Run the
tool BEFORE pushing: it amends the merge tip, and it refuses to amend a tip that
is already reachable from a remote-tracking ref (printing the `git commit`
command instead, so the values ride a commit on top). It does NOT weaken any
guard that is left: every field the manifest still claims about its tree is
written by the tool and checked by the real guards before anything is staged.
What it no longer does is store or re-derive a hash of `src/` or `scripts/` -
see "What this file certifies" below for what that retires and what it gives up.

**MANIFEST-TOUCHING MERGES ARE STILL SERIALIZED, BUT THE BAR IS LOWER.** A
manifest-touching merge is one that touches `docs/evidence/manifest.json` or
moves `src/` or `scripts/`. `main` moves every ~32 minutes (median, measured
2026-10-03), and while the tree stamps existed every one of those merges
invalidated every open branch's stamp, which is why the file had to be a
one-at-a-time window. The stamps are retired now, so a merge that only moves
`src/` no longer changes the file at all - but a merge that moves the evidence
set, the story list or the theme list still does, and two lanes editing the
manifest at once still meet in it. **Keep one manifest-touching fold in flight**
as the house rule; `scripts/check-fold-keys.mjs` still polices what a fold
resolution may not do, and a green head here is still perishable: a 19-35 minute
CI wait against a 32-minute merge cadence means it is routinely superseded
before it can be used. If you need the window, ask the
current release-window owner to hold merges for one CI cycle - that role exists
only while a release PR is open — branch `release-next*` or `release/claim*`, or
title `chore(release)…` (find it with the lookup in step 1 of the release
procedure, never a `--search`), so if no
window is claimed, say so in the fold's own lane and take it: announce the hold where lanes
read, then fold, push and merge. What the one-at-a-time window was buying is now
bought by the retirement itself: the churn that made a green head expire was a
stored hash of a tree the file does not own, and it is gone.

`scripts/evidence-manifest.test.mjs` checks the counts and
needs no lease: it runs inside `pnpm test:desktop`, fails in well under a second, and
it is what caught the stale values that reached `main` once - so a stale value is
visible locally without a sweep, contrary to what this paragraph used to say. Only
the sweep half, `pnpm check-evidence`, takes the machine-wide lease and defers (exit
75) while another sweep holds it. Re-derive them from the tree the commit names -
which is the MERGED tree, so the derivation happens after the merge or sync commit
exists. Deriving them while the change is still in the working tree reads
`git show HEAD:scripts/capture-evidence.mjs` and gets the PRE-merge head's literal:
a real file, so the diff looks right, just not this one's (fold 11 shipped exactly
that to `main`; fold 10 was stale from the other side one commit earlier, its merge
commit declaring its second parent's trees until a follow-up re-derived them). When
the change also touches `scripts/`, that count cannot include the edit until the
edit is committed, so the order is commit, derive, write the values in, `--amend` -
the amendment moves `docs/` only, and the value written stays true. **Run it BEFORE
pushing**: the amend rewrites the tip, and the tool refuses to amend a tip that is
already reachable from a remote-tracking ref (it prints the `git commit` command
instead, so the values land on top rather than rewriting published history).

**A note must not quote a stamp that moves.** A note that names a tree hash binds
itself to a value every content commit moves, so every re-derive has to rewrite
each note that names it: 128 values in `docs/evidence/manifest.json` quote such a
token (measured 2026-09-27), and that is what spread a two-line re-derive across
nineteen merge regions of a 2.5 MB file. Write a pass's identity as the bare SHAs
the pass itself read (`git rev-parse HEAD:src` at that commit), which is what the
sentence needs and does not move when a sibling branch lands. The pair itself is
retired - the file makes no such binding any more (`srcTree`/`scriptsTree` are in
`RETIRED_TOP_LEVEL_FIELDS`, and `scripts/evidence-manifest.test.mjs` fails if the
shipped file carries them) - but the ledger below still has work to do, because
the NOTES still quote historical values.
`scripts/evidence-manifest.test.mjs` fails a note that quotes a token and names the
key - mechanically, with no lease, inside `pnpm test:desktop`. The notes that
already do are carried in that file's frozen `LEGACY_STAMP_QUOTING_NOTES` ledger:
it may shrink as each is repaired in a `docs/`-only re-derive, a fold that RENAMES
a note carries the new name into it in the same commit, and it may never gain a
name, because a new binding is the defect the assertion exists for. The convention
it replaces - `STAMP_BINDING_NOTES`, which held its members to the pair the file
SHIPS - kept those notes bound across every fold; both that convention and the
binding it served are gone, and the ledger is a historical record now.

**What this file certifies, after the tree stamps were retired.**
`docs/evidence/manifest.json` no longer stores a hash of `src/` or `scripts/`. It declares what it can
be checked against: the frame count on disk outside its declared sets, the story
and theme counts parsed from `scripts/capture-evidence.mjs`, the pass tallies, and
the commit its frames were captured at - which must still resolve and still be an
ancestor of `HEAD`. The single thing the repo can **no longer** catch for you is
the one the stored pair used to: a `src/` change landing after a capture that
alters a surface the committed frames render, with no re-capture. That class is
now a review question - look at the frames and the diff, and say so - not a gate.
Everything else the pair was credited with catching it in fact never caught: every
recorded re-derive in this repository's history is explicitly *"re-stamped, not
re-captured"*, so a stored pair never proved any frame was freshly shot. Its
load-bearing effect was to force a mechanical re-derive on every fold, and that is
exactly the cost this change removes. `pnpm check-evidence` still PRINTS the tree
under review (`tree under review: src=… scripts=…`) as a reading, so a reviewer
still sees which source the frames sit on without the file making a claim a
sibling's commit can falsify.

**Fold first, re-derive second - which is now one command, not two commits.** The fold
is where the two-commit rule above kept biting: the re-derive reads like part of the
merge, and sweeping it in reads the values against the pre-fold head. `pnpm
evidence:fold` is that separation made mechanical: it re-derives from the MERGED tree
(the index, before the merge commit exists, and `HEAD` after it), stages the values,
and amends only when the tip IS the merge commit and the only staged change is this
file - so the value and the tree it names sit inside one commit either way. Merge
`origin/main` in one commit; run it; commit once.

Manifest-touching merges are still serialized - the paragraph above states it, and
the figures there are re-measured rather than copied.

Measured 2026-09-27, WHEN THE STAMPS STILL EXISTED - three PRs in one night, twice
during a fold. #553 (`feat/provider-setup`, `a10e43c25f`) carried 28 frames while
also moving `src/` and `scripts/`, and `pnpm test:desktop` named both: `srcTree` is
`8e4e9a963` but `HEAD:src` is `bcb460a19`, `scriptsTree` is `5cb6ff58d` but
`HEAD:scripts` is `093faaf43`. #555 (`feat/installer-panel-refresh`) named
`scriptsTree` is `3fea1efbc` but `HEAD:scripts` is `63d3b1d90`. #554
(`feat/condensed-group-images`) swept a `trace-fold.stories.tsx` comment into the
fold's re-stamp, so the `srcTree` it shipped described the tree before itself, and
`fabea58083` had to re-derive it: `srcTree is 05b975ca5 but HEAD:src is e5e46f9c6`.
That failure message is gone with the pair; what those three cases are kept here
for is the shape - values that looked right and described another tree - and the
counts are what catch it now.

The failure those three produced was in
`the SHIPPED manifest's stamps describe the tree it ships in`, which is now
`the SHIPPED manifest's counts describe the tree it ships in`
(`scripts/evidence-manifest.test.mjs`), inside `pnpm test:desktop`. A
`DIRTY` head keeps the older green run and acquires no new one, so the first
symptom is often a PR with no checks reported at all: fold first, do not wait.

**`gh run view` can cut a log off mid-run, so an absent diagnostic may only be
past the cut.** On #553's failed `Desktop Tests` job, `gh run view --job
<job-id> --log` returned 18.7 MB of a 37.7 MB job log (the run-level `gh run view
<run> --log` returned 19.3 MB), ending mid-suite at test 1034 with the post-job
cleanup as the next line and no `# fail` line - while the failing assertion
itself, `not ok 1900`, the manifest-stamp test above, sat in the six minutes the
reader had dropped. Fetch the job log from the API instead: `gh api
/repos/<owner>/<repo>/actions/jobs/<job-id>/logs`, which returned all 37.7 MB.
Pass `--allow-escape-sequences`, or `gh` refuses the body outright ("the response
contains terminal escape sequences") and prints nothing.

**Missing-summary rule: acquire the complete log BEFORE proposing a cause.**
`gh run view --log` truncates (measured at ~3.7 MB of a 40 MB job log). For any
CI failure analysis, fetch the raw log with
`gh api --allow-escape-sequences repos/<owner>/<repo>/actions/jobs/<id>/logs`.
A desktop TAP log that ends without `# pass`/`# fail` is UNREAD, not a crash —
never infer a cause from a cut tail. This describes an incompletely acquired
log, not a guarantee that the runner cannot crash: only after checking the raw
log should a genuinely absent summary trigger exit/signal/watchdog investigation.
On #1180, job `117770071277`, the last ok 2114 was where the retrieval stopped:
the 3,743,446-byte rendered log omitted the rest of the 40,046,456-byte raw log,
which ended normally with `pass 9182`, `fail 2` and suite exit 1. The two actual
assertions were i18n fallback expectations, not evidence of a worker-memory
failure. The desktop CI job also retains its complete suite log as a failure
artifact for seven days; use that or the raw API, never a rerun just to retrieve
evidence.

**A green `evidence-manifest.test.mjs` is not evidence about the CITATIONS.** The
counts half above is sound. The citation half is not, in two ways that both live on a
shallow clone. (1) The ancestry test (`the SHIPPED manifest's head citations lie in
the history it ships in`) STANDS DOWN when the checkout is shallow - and every
checkout on this machine is (`git rev-parse --is-shallow-repository` -> `true`), as
is `actions/checkout`'s default - so it SKIPS rather than passes, and a local `35/35`
says nothing about whether `head`, `partialCapture.addedAtHead` or
`partialCapture.refreshedAtHead` name commits a reviewer can fetch. (2) The
reachability half is worse: it is not bound to the shipped manifest at all, and it is
answered against EVERY local ref, of which this machine carries around a thousand
(sibling sessions' branches), so a citation kept alive only by a peer's scratch
branch passes locally and dies in a fresh clone. Five citation failures shipped
behind a local green for exactly that reason (design review round 2, D2b).

**The sweep's citation half is checked NOWHERE on this fleet today, and that is stated where the sweep runs.** `ci.yml`'s `Evidence Structure` job does not run the sweep at all any more (the pixel half moved to the release path, step 2b). When a release owner runs `pnpm check-evidence` on this machine the checkout is SHALLOW - every checkout here is - so every citation in the manifest reads as missing at once, which says the CLONE is truncated, not that the commits are gone. `pnpm check-evidence` therefore judges only the citations that clone can answer and prints NOTHING about the rest: a stand-down notice on 100% of runs is a standing excuse that reads as a covered check, the same green-by-absence the job's wiring was added to remove, one level up. The scope is declared where a reader meets the gate - the release step's own paragraph and `citationWalk`'s - and `git fetch --unshallow` is what answers it.

**"Local-only" would UNDERSTATE that, and this is the trap to hold on to: every
checkout on this fleet is shallow, not just CI's.** `git rev-parse
--is-shallow-repository` is `true` in this repository's own checkout (measured
2026-10-04), so a developer's `pnpm check-evidence` stands the half down exactly as
CI does, and `evidence-manifest.test.mjs`'s ancestry test SKIPS here for the same
reason. Four citations are known to be reachable from no remote ref today, and that
is the consequence - not a state a local green covers. What DOES answer it: `git
fetch --unshallow` before the run, and the synthetic manifests in
`evidence-manifest.test.mjs`. A green run, local or in CI, is not evidence about
the citations.

Do not put the whole-tree sweep on the local `check-changed` path either: it is a
whole-tree decode of the captured frame set behind a machine-wide lease, and its
lease's exit 75 is a DEFERRAL the runner names rather than a failure. What IS on
that path is the cheap half: `node scripts/check-evidence-structure.mjs` (the
`evidence` job's own command, so local and CI cannot drift), which asserts the
tracked structure and never decodes. The pixel sweep lives on the release path -
step 2b of *The window, and the release owner's procedure* - because that is
where a checkout with frames exists.

**A frame is judged by its NAME, not by its container - and the rest are COUNTED.**
`check-evidence.mjs`'s `frames()` judges any frame whose filename names a theme
(`<theme>.webp` anywhere, and any other committed container whose stem IS a palette
id), plus every `.webp`, which must name one. It used to be `.webp` and nothing
else, and that made the container a hiding place: QA's round on the wiring found
174 theme-named `.png` app pictures across six surfaces that the walk stepped over
for no reason but their extension. The frames that name NO theme (the compositor's
pre-paint buffers - one flat colour, which is exactly what the uniformity ceiling
refuses - screenshots and props) are not judged in any container, so they are
recorded instead: `manifest.json`'s `unjudgedFrames` carries both counts
(inside/outside the declared sets) and a `why`, and `unjudgedFrameFailures` fails
when the tree disagrees - which is what makes a non-theme frame added or moved
anywhere a number a reviewer sees rather than a silence. `FRAME_CONTAINERS` names
the containers the accounting covers (`.webp`, `.png`, `.jpg`, `.jpeg`, `.avif`,
`.gif` - the tree commits the first two today); a format that list does not name
would be invisible to the walk AND the accounting at once, so a new one belongs
there in the same commit as the first frame packed in it.

Before quoting a local manifest pass, ask the citations directly against a
REMOTE-BACKED ref: `git fetch origin <branch>`, then call `citationFailures` and
`citationAncestryFailures` from `scripts/check-evidence.mjs` with a `git` reader
restricted to `refs/remotes/**` and `refs/tags/**`, and with the ancestry question
asked against `origin/<branch>` rather than `HEAD`. A remote branch tip is the
strongest thing to cite, because a fresh clone of the PR gets it by construction.
Measured 2026-09-27 with that reader: the three head citations came back clean once
re-pointed, while eight `supplementary[].capturedAtHead` citations in
`docs/evidence/manifest.json` are reachable from no remote ref (all eight
byte-identical on `origin/main`, so pre-existing and not any one branch's).

`pnpm test:desktop` runs focused desktop transport/security contract checks with
Node's built-in runner. It bundles the actual TypeScript modules in memory and
uses real loopback HTTP; its Electron IPC fixture is not native-app or visual
proof. Broader verification remains typecheck, lint, the theme gates, a real
build, and rendered evidence from the live app or Storybook as appropriate.

**The desktop suite caps its own concurrency.** It runs through
`scripts/run-desktop-tests.mjs` rather than `node --test` directly, so node's
default of one file worker per core (minus one) — 13 on a 14-core box — never
applies here. The cap is the smaller of half the cores and a memory budget,
resolved by `scripts/desktop-test-concurrency.mjs`, and the runner prints the
number it chose, the term that bound and the inputs behind it before the first
test, because that line is what a reviewer reads to know what actually ran.

It exists because this repo is worked through many concurrent git worktrees and
several agent sessions run this suite at once on one laptop. **What reproduces is
the concurrency it removes**, not one RSS figure: 13 file workers by default
against 5-7 under the cap, and with them the peak process count (this branch's
rounds: 25-28 processes uncapped against 15-19 capped; QA's pass: 32 against 24)
in two independent passes — this branch's own, run before the rebases onto main
(23 files then, base `79d0dc889`), and QA's at a cap of 7. Peak tree RSS is round-
and pressure-dependent and a single band should not be quoted as the property of
the change: this branch measured 666-892 MB at caps of 5-7 against 1,187-1,291 MB
uncapped, while QA's pass at cap 7 measured a 998 MB / 24-process peak against a
1,253 MB / 32-process baseline with median and p95 RSS essentially unchanged. A
suite's peak is dominated by whichever heavy file is in flight, not by how many
run at once. Wall time overlaps in the unpressured case: 91.5-93.3 s uncapped
against 93.1-95.7 s capped.

**Know the pressure mode's cost before judging the cap.** The memory arm has a
floor: at or below **3,648 MB available** on this host — the 3,072 MB reserve
plus three workers' worth, where the arm returns 3 and one byte less returns 2 —
it can return nothing above `_MIN_WORKERS`. Wall time then grows by roughly half
to double, because two workers serialise the whole suite: **+47% to +98%** across
QA's two A/B passes (+46.7%: 133.4 s against 91.0 s, both arms in one window on
the head QA tested; +98%: 180.6 s against 91.4 s, on a busier box in round 1).
The direction is the point and the multiple follows what else the host is doing.
That is the deliberate trade rather than a regression to tune away: the condition
is a host already swapping, and the point of the floor is that this suite is not
what pushes it over. A `test:desktop` run that looks slow should be read as its
concurrency line first and its timer second.

**Recorded, not done: a class of desktop tests still synchronises on the wall
clock.** A lane reported, and a reviewer corroborated, that **41 sites across 19
files** use a wall-clock budget as their synchronisation, with the same `5000` ms
budget in four other files; one site was measured convertible in ~1035 ms, and
only two `healed` waits were judged to need a real event. Those counts and that
classification are the reporting lane's, not a reading of this file - and the
`healed` code checked here (`scripts/storybook-query-fixture.test.mjs`) heals on a
`setTimeout` and then polls `Date.now()`, so it is not itself evidence for that
exception. The sweep was not performed: out of scope for the change that recorded
it, and the fleet was under disk pressure at the time. No issue was filed - this
repository's convention is that deferred findings live in the PR thread.

**Bound your rigs: the desktop suite is memory-bounded, and so should anything
else you run unattended.** On 2026-09-30 a `node --test` run grew to a ~198 GB
owned footprint while `ps` showed ~1.4 GB; swap pegged and about a dozen agent
sessions died before a person killed it by hand. `timeout` bounds time, not
memory, and `--max-old-space-size` does not bound Buffers (measured: a
128 MB heap cap still held 1,536 MB of Buffers and exited 0), so neither is a
net. `scripts/run-desktop-tests.mjs` is. **Run the desktop tests through it
(`pnpm test:desktop`, or `node scripts/run-desktop-tests.mjs <files>`), never a
bare `node --test`**: it starts the suite in its own process group and, every
2 s, sums the group's `max(phys footprint, RSS)` (footprint from
`/usr/bin/footprint` on macOS - RSS alone is blind to compressed/swapped pages;
the reasoning, probe costs and constants are in
`scripts/desktop-test-memory-guard.mjs`).

- **What a kill looks like.** One line on stderr, `desktop tests: MEMORY LIMIT
  EXCEEDED — killed process group <pid> (<n> processes): <X> owned (...) >=
  budget <Y>`, and exit status **137**. It means the whole group was SIGKILLed
  (including grandchildren such as an app or backend a test launched, and any
  that left the group, which are re-verified by start time before being signalled
  by pid) because a successful reading was at or over the budget. The line also
  says when something was NOT done: out-of-group processes it could not verify
  (check for strays), kill errors, or that the process table was unreadable so the
  figure may undercount. Read the figure first: a test that legitimately needs
  more is a reason to raise the budget; one that holds gigabytes is a leak, and
  the budget did its job.
- **The budget** is `max(9.5 GB, 25% of RAM)` capped at 62.5% of RAM. The floor
  is 2.7x the development host's measured peak: one full `pnpm test:desktop` (330
  files, concurrency 7) peaked at **3,041 MB** of `max(footprint, RSS)` across the
  tree. It is sized for the HOSTED runner too, and there the ceiling is what used
  to decide: at the old 50% a 16 GB runner (15,983 MB) computed
  `min(max(8,192, 3,995), 7,991)` = **7.8 GB**, below the sharded suite's real
  peak, so it killed four healthy runs at 7.9 / 8.2 / 8.5 / 9.4 GB (runs
  40992181176, 40996898976, 41030488151, 41040832734) with no failing test. The
  floor now clears the highest of those and the 62.5% ceiling keeps the floor
  reachable on any runner down to 15.2 GB (why 0.625 and not 0.65: a non-binary
  fraction prints `65.00000000000001` in the evidence line). Small hosts stay
  capped — an 8 GB box gets 5,120 MB. Green CI is not proof of capacity: a kill
  names a budget, a failing test name does not. It stays ACTIVE on CI (unlike the
  concurrency governor): a runaway there is otherwise a 35-minute timeout and a
  nameless OOM kill. Override with `LOCAL_OPERATOR_UI_TEST_MEMORY_BUDGET_MB=<MB>`
  (honoured unclamped) or `=off` (announced on stdout).
- **When the watchdog cannot see the whole tree it says so, and the bound is
  narrower.** A probe that fails or times out skips that tick (unknown never
  kills, and a starved `ps` must not wedge the run). If the process-table read
  fails the watchdog rebuilds the membership itself — macOS by walking `pgrep -P`
  from the leader, Linux by rebuilding the whole table from `/proc` (no
  subprocess, so it cannot be starved; RSS is the only instrument there, and a
  floor rather than a claim — a swapping Linux box holds pages out of RSS just as
  macOS holds them in its compressor, and the watchdog has no second reading to
  notice with) — and keeps enforcing on whatever it could read. If that finds nothing it is reading only the ~17 MB `node --test`
  coordinator, which is NOT a bound on the test-file processes that hold the
  memory. Any such tick (and any macOS tick with no footprint reading) counts as
  **blind**; after five in a row the runner prints `WARNING … the run is NOT
  reliably bounded`. A reading that is over budget still kills, blind or not.
- **If the runner itself is killed**, a small keeper process
  (`scripts/desktop-test-keeper.mjs`, its own session, tethered by a pipe the
  kernel closes however the runner dies) SIGKILLs the test group, so a harness's
  `kill -9` of the runner's group no longer leaves the tree running unwatched. It
  covers the group only, and not the keeper itself being killed.
- **Ctrl-C/SIGTERM** are forwarded to the test group; a descendant that called
  `setsid` (an Electron a rig launched `detached`) is not reached by them, as
  under plain `node --test`. Only a memory trip walks out-of-group descendants.
- **Do not hand-roll an unbounded runner** for another long-lived test or rig. If
  it cannot go through this runner, give it its own process group and a
  footprint-based watchdog that kills the group, not a pid.
- **Site a rig's `node_modules` by the symlink shape, never a copy.** Do not
  `cp -Rc` a pnpm tree: its store hardlinks materialise as real files on copy
  (measured: ~7.6 GB of real allocation, and ENOSPC at 3.3 GB logical on this
  host). Use an in-repo `.worktrees/<name>` with `ln -s ../../node_modules
  node_modules` (~0 bytes). pnpm refuses a symlinked `node_modules`, so scripts in
  such a worktree must call `node_modules/.bin/<tool>` directly rather than
  `pnpm <tool>`.
- **Where worktrees live.** Prefer `<repo>/.worktrees/<name>` sharing the primary dependency tree; a sibling `../<repo>-<topic>` is tolerated with APFS-cloned deps or an absolute link; never session scratchpads, /tmp or `$TMPDIR` dirs, `$HOME` top level or ad-hoc sibling roots. `git worktree remove` (clean only, never discard unpushed work) once the PR merges or the lane closes; `~/local-operator/scripts/worktree_janitor.py --repo ~/local-operator-ui` lists stragglers.

**Anything that spawns `node --test` must drop `NODE_TEST_CONTEXT`.** Node
exports it into every test-file process, and a nested `node --test` that inherits
it does not run the files at all: it warns (`node:test run() is being called
recursively within a test file. skipping running files.`), writes **0 bytes** to
stdout and **exits 0**. Measured on node 26.5.0. So an inherited copy turns a red
suite green — `env NODE_TEST_CONTEXT=child-v8 pnpm test:desktop` reported success
in 0.41 s on a deliberately failing tree, which is the false-green class this
whole change exists to remove. `scripts/run-desktop-tests.mjs` filters that one
key out of the environment it hands its child (`_TEST_CONTEXT_ENV`), and
`run-desktop-tests.test.mjs` pins it by running a failing suite through the
runner with the variable genuinely ambient.

Several files here also spawn real children — the esbuild binary that most of
them bundle through, a real `/usr/bin/codesign` run in
`update-robustness.test.mjs`, node subprocesses in `linux-sandbox.test.mjs` —
which is why the memory budget divides by a 192 MB per-worker envelope the
measurements do not themselves justify; the constant's own comment in
`scripts/desktop-test-concurrency.mjs` says exactly what those measurements do
and do not bound.

Override the number, or bypass the governor entirely:

```sh
LOCAL_OPERATOR_UI_TEST_CONCURRENCY=12 pnpm test:desktop        # honoured unclamped
node scripts/run-desktop-tests.mjs --test-concurrency=12 <files...>  # bypasses it
```

An explicit `--test-concurrency=N` is forwarded untouched; whoever passed it
knows how wide they want to run. **CI keeps every core:** `CI` set without
`LOCAL_OPERATOR_AGENT_SHELL` takes node's own default untouched, because a
hosted runner is dedicated and taking parallelism away from it is a regression
paid on every run. Our own bash tool sets `CI=1` on agent-run commands, so it
also sets `LOCAL_OPERATOR_AGENT_SHELL=1`; the governor denies that marker and
takes the developer path, which is the only reason agent-run suites on a laptop
are capped at all. A probe failure degrades to a CPU-only cap, and the governor
never raises a machine's parallelism above what node itself would have used.

## Running the app without taking the operator's focus

Agents run this app on the operator's own desktop, several at a time. Until the
window mode existed, every one of those runs ended at `ready-to-show` with
`show()`, which activates the app and takes the keyboard focus away from
whatever the operator was doing — a seven-cycle QA matrix is seven
interruptions, and it is the most disruptive thing an agent can do in this
repository.

**Every agent-driven launch must name a window mode, or pass a switch that
implies `headless`.** The app resolves it from `--window-mode=<mode>` or
`LOCAL_OPERATOR_UI_WINDOW_MODE` (the argument wins), and takes
`--window-size=WxH` or `LOCAL_OPERATOR_UI_WINDOW_SIZE` for the size:

| Mode | The window | Use it for |
| --- | --- | --- |
| `headless` | created at the requested size, **never shown**, unfocusable, page unthrottled, no native banners | every test, QA, harness and evidence run — the default choice |
| `inactive` | shown with `showInactive()`: visible, but the app is never activated and the window never takes focus | a run somebody wants to watch or click into, and anything focus-dependent |
| `normal` | `show()` — raises and focuses the window | a human starting the app. Never an agent run |

**Leaving the mode out of a rig-shaped launch is `headless`, not `normal`.** A
launch has said it is a run rather than a person using the app in either of two
ways, and either one resolves it to `headless` with the startup line naming which
signal said so. The first is a switch only a rig passes: a scratch
`--user-data-dir` or a `--remote-debugging-port`. The second is shape rather than
vocabulary — **the launch is not a packaged app and has no terminal on either
stream**, which is what every tool-spawned launch looks like: a harness boots
`out/main/index.js` out of a checkout, a QA matrix boots a copy of one under
`/tmp`, and a tool spawns both with pipes where a person's terminal would be.
That second signal is not decoration. Measured on this machine after the
switch-based assumption shipped: every launch in a full afternoon's shared app
log still ran `normal` — including ten boots in seven minutes from a flagless
harness — because the rigs that take the operator's focus are exactly the ones
that never learned to pass a switch. `packaged` is the half that keeps the
shipped app out of it: the `.app` a person double-clicks also has no terminal, so
it is never assumed headless, whatever its streams look like. This is the belt to
the rule's braces: the rule above is enforced by every caller remembering it, and
the afternoon on this machine that left nine Electron windows in the dock — each
of them stealing focus as it appeared — was nine callers that had not. A launch
that names no mode, passes neither switch, and is either packaged or still
attached to a terminal is the operator's own app, and stays `normal`.
An empty or blank `LOCAL_OPERATOR_UI_WINDOW_MODE` (`env MODE="$MODE"` with
`MODE` unset, a harness env block with an empty default) names nothing and is
treated the same way; a value the app cannot parse is a *typo*, keeps its
`normal` fallback, and is reported, because a caller who reached for the mode is
asking to be told rather than defaulted at.

The `packaged` half cuts the other way for a RIG, and the shape rule is the part
it blinds. A launch of a **staged `.app`** — an artifact smoke test, a signature
or update rehearsal, anything that boots a built bundle out of `/tmp` — is
`packaged === true`, which is the half that keeps a double-clicked app out of the
assumption, so shape alone resolves it `normal` **however it is piped**. The
switch signal is packaging-blind and still applies: a scratch `--user-data-dir`
or a `--remote-debugging-port` resolves `headless` for a bundled launch exactly as
it does for a checkout. So a staged-bundle rig passes one of those, or names the
mode — `headless` for a run, `inactive` for the one capture that cannot render
hidden (*Capturing the frame*) — and the bundle was staged to exercise the
artifact, not to put it in front of the operator.

The shape signal is read on **macOS and Linux only**. Windows is deliberately
outside it: a Windows GUI-subsystem process takes its stdio through
`AttachConsole` rather than an inherited handle, so `isTTY` there is not the
terminal fact it is on the platform this rule was measured on, and hiding a
window on an unmeasured signal is the worse failure. A Windows rig keeps the
historical `normal` for a flagless launch and names its mode, exactly as it had
to before the shape rule existed; enabling it is one measured Windows boot away.

Two things follow from the assumption, and neither is only about pixels. The
`--remote-debugging-port` half is the deliberately loose one: attaching DevTools
to your own app is a normal thing to do, and such a launch resolves `headless`
too — name `--window-mode=inactive` when you want to watch a run, since that
mode is shown without ever being activated. And the mode is read by two other
decisions: the renderer dev driver refuses to arm unless the mode is `headless`
or `inactive`, so `LOCAL_OPERATOR_UI_DEV_DRIVER=1` on an assumed-headless launch
now arms instead of printing a refusal, and the browser host takes the plan's
`show` to suppress consent banners. Both directions are the safe one, and both
are why an assumed mode is reported on stdout rather than left implicit.

**The mode governs the WINDOW; it cannot promise what the rig does afterwards.**
A launch that resolves `headless` is never shown and is unfocusable — that is the
property the mode owns. The property an operator actually feels is a different
one: whether anything the run does *afterwards* asks the OS to make it frontmost.
Measured on this machine while the policy was holding exactly as documented —
zero windows across every rig launch sampled, and one windowless, unfocusable
instance still the frontmost application for seconds at a time — so "never shown"
is not "cannot take the operator's focus". Re-derive it rather than take that on
faith: `docs/evidence/window-mode/harness/run.sh` prints the
`frontmost application in <STOLE> of <TOTAL> samples` line for a run, which is
where this section's other numbers come from too.

So a rig never calls `window.focus()` (which asks macOS to order the window *and*
activate the app) and never sends `Page.bringToFront` or `Target.activateTarget`
over CDP. Element focus — `input.focus()`, `document.body.focus()` — moves a
caret inside the page, and `Emulation.setFocusEmulationEnabled` makes a page that
is not on screen read as focused; between them they cover every focus assertion a
rig needs, which is why the rule bans the three calls that leave the page rather
than focus itself. `scripts/window-mode.test.mjs` scans for those three the same
way it scans `src/main` for off-site raises: `scripts/` in every executable a
driver is written in (`.mjs`, `.js`, `.cjs`, `.ts`, `.tsx`, `.html`), the CDP
harnesses under `docs/evidence/*/harness/`, and `bin/` — because the `src/main`
scan cannot see a request a rig makes from the renderer side, which is where a rig
reaches the OS. Comments are blanked with the repository's own `blankComments`
helper, so the rule can be documented in prose while a call hiding behind a
comment is still found.

```bash
# The built app, driven over CDP at an exact size, with no window at all.
#
# NO `--` BEFORE THE EXTRA SWITCHES. `pnpm run <script> -- x` passes that `--`
# through to Electron's argv as well, and CHROMIUM STOPS READING SWITCHES AT
# `--`: everything after it is ignored, so a run that believes it is on a
# scratch profile silently lands on the operator's own one instead (measured,
# QA round 1 Q-1: the flag was in argv and `USER_DATA` stayed
# `~/Library/Application Support/Electron`). pnpm forwards the switches
# themselves without it.
pnpm app:headless --remote-debugging-port=9451 --user-data-dir="$SCRATCH/profile" \
  --window-size=1380x900

# The dev app, same rule.
pnpm dev:headless

# `electron-vite dev` takes its own options and spawns Electron itself, so a
# Chromium switch handed to it — with or without a `--` — does not reach the
# app's argv (measured: the app reported the default 1380x900 when
# ELECTRON_CLI_ARGS asked for 1024x768). A dev run that needs a scratch profile
# therefore cannot get one from argv; build first and use the line above, or
# accept the profile the dev app already uses.

# A harness that already spawns Electron itself: the switch rides the environment.
LOCAL_OPERATOR_UI_WINDOW_MODE=headless LOCAL_OPERATOR_UI_TELEMETRY=off npx electron . --remote-debugging-port=9451

# Omit the mode and it is still headless: the scratch profile says what this is.
# The telemetry switch does not ride along with that assumption - name it, or the
# run reports to the product's own analytics as a user and a session replay.
LOCAL_OPERATOR_UI_TELEMETRY=off npx electron . --user-data-dir="$SCRATCH/profile" --remote-debugging-port=9451

# And a launch that passes NOTHING is a run too, when it is not a packaged app
# and has no terminal on either stream. That is a rig's shape rather than a
# person's — a person typing the same command in a terminal still gets a window
# — and it is the shape that was still stealing focus, so name the mode anyway.
LOCAL_OPERATOR_UI_TELEMETRY=off npx electron ./out/main/index.js --window-mode=headless --window-size=1380x900
```

**WHAT A SCRATCH PROFILE DOES NOT COVER, and an unpackaged run on a FRESH machine
will hit it (QA round 1, Q6).** `--user-data-dir` and a redirected `HOME` cover
the Chromium profile and the pieces that read `$HOME` (the daemon's run record,
for instance), but **two of the app's own roots do not move**: the log path and
the managed-Python root both come from `app.getPath("home")`, which on macOS is
`NSHomeDirectory()` and ignores `$HOME`, and `managed-python-options.ts` offers no
override. Measured on this machine: a headless run with `HOME` pointed at a
scratch directory logged `Log path: <the operator's own Application Support>/logs`
and `Virtual environment path: .../managed-python/dev/no-environment-selected`,
and on darwin `BackendInstaller.isInstalled()` *is* `managedSelectionReady()` -
so on a machine whose `managed-python/dev/` is empty, the next step of that run is
a real first-run install of ~100 MB into the operator's own Application Support
directory. It writes log lines either way. Until the app accepts a support-root
override (the shape `macos-install-script.sh` already takes as
`LOCAL_OPERATOR_SUPPORT_PATH`), treat a first-run check as something that touches
the operator's real roots: run it where `managed-python/dev/` already has a
selection, or drive the provisioning directly against an isolated
`LOCAL_OPERATOR_SUPPORT_PATH`/`LOCAL_OPERATOR_VENV_PATH` as the install-script CI
job does, rather than booting the app and hoping.

`pnpm app:headless` and `pnpm dev:headless` carry both kill switches themselves
(the notification one and the telemetry one — see *An agent-driven run does not
banner either* and *An agent-driven run sends no telemetry either* below); a raw
`npx electron` line names them, because nothing else on that path would and the
environment variable is the only channel a launch that bypasses the npm scripts
has.

`npx local-operator-ui` spawns Electron with this process's environment, so the
same switch covers a check of the published launcher — **from the release that
carries the shape rule**. Two version floors matter, and they are not the same
one. Window mode itself (the `--window-mode` flag and the environment variable)
landed in 0.19.2; the shape rule lands in the release carrying this change. An
install older than 0.19.2 — the one on this machine was 0.17.2 — contains no
window mode at all and **cannot be silenced**: it pops a window however it is
piped, and the environment variable is inert, so naming it there proves nothing
and reads as a broken rule rather than a stale install. Check the launcher from
a checkout's own build, or upgrade, and only then name the mode. From 0.19.2 the
variable works; from the release carrying the shape rule the launcher is also an
unpackaged launch, so a *piped* one (`local-operator-ui | tee run.log`, a
launcher script, a CI job) is assumed `headless` by the shape rule above — a
non-terminal launcher that really wants a window names `--window-mode=normal`,
which wins over every assumption here. Any mode but `normal`
prints a `[window-mode] ...` line to the process's own output, so a run says out
loud that it was headless instead of looking identical to one that popped a
window — including when the mode was assumed, which it names along with the
signal that implied it. A mode or size the app could not honour is printed there
too, not only to the backend log: a typo like
`LOCAL_OPERATOR_UI_WINDOW_MODE=hedless` falls back to `normal`, which is the
difference between a headless run and an interruption, and it must be visible to
whoever launched it.

**A second launch raises the window only as far as the REQUESTING launch asked.**
Why it is not automatic: the single-instance lock is taken PER PROFILE, so a run
that shares the operator's profile is refused by it and the instance that ALREADY
holds the lock is the one that decides what happens next. It used to decide with
its own plan, so an agent's deliberately invisible run answered as an ordinary
launch — `show()` + `focus()` for a running app — and pulled the operator's window
to the front. The mode now travels with the request, and either channel is
enough: the losing launch forwards the mode it resolved (the
`LOCAL_OPERATOR_UI_WINDOW_MODE` it was launched with), and `--window-mode=<mode>`
on its command line is read as well, because that is the spelling that survives a
launcher which drops the environment (macOS `open --args`). An UNDECLARED second
launch keeps today's `show()` + `focus()`, since that is a person double-clicking
the app while it runs; a `headless` request delivers the conversation it names to
the renderer and raises nothing at all.

That last promise holds in every state the running app can be in, INCLUDING the
one where it holds the lock with no window open (Cmd+W on macOS keeps the process
alive), and it is why `never` is the one plan that may not create a window at all.
An `inactive` request that arrives then makes a window, and that window is
presented under the REQUESTER's plan rather than the running app's: whoever
threads a new present site through the window-creation path has to carry that plan
with it, and `scripts/window-mode.test.mjs` fails on a present site that reaches
for the process's own plan instead.

A `headless` request that NAMES A CONVERSATION against an app that already HAS a
window delivers the conversation to that window and raises nothing, which is the
mode's promise — with ONE exception, the refusal below: when that window is the one
the operator is USING, a `second-instance` delivery is PARKED rather than applied
(`applied=parked+in-use`), because installing it re-keys the panel and costs him the
caret he was typing into. Against an app with NO window it creates nothing and parks
the conversation instead, and the NEXT WINDOW THE APP CREATES opens it — a park is
drained by a window's creation, not by a window being open, which is why a park can
be waiting while the app has a window up. An invisible window
is not a harmless one: macOS keeps the app alive with the renderer warm, so the
Dock icon would activate an app showing nothing while a conversation sat in a
screen nobody could reach. Nothing appears and nothing is raised — and a park is
NOT silent: the winner writes `trigger=second-instance mode=headless requested=never
parked=<id> applied=parked` (the conversation that is waiting), so the log answers
"what happened to what I asked for" for the requests that raise nothing.

THE QUEUE IS BOUNDED, AND EVERY WAY AN ENTRY LEAVES IT IS A LINE. At most sixteen
conversations wait in memory; a seventeenth drops the oldest, and the drop is
written (`applied=evicted`) rather than being silent, because a bound nobody can see
is the same class of silence the park line removed. A park that reaches a renderer
says so (`applied=delivered`), which is what lets the log answer "did the
conversation I parked ever arrive?" — the question a park without an ending left
open. AN ENTRY LEAVES THE QUEUE WHEN IT HAS ACTUALLY REACHED A RENDERER, not when a
window is created — and that includes the entry that becomes the next window's
INITIAL SESSION, which is CLAIMED at creation and released when that window's first
frame has loaded, because a window that dies before its first paint used to destroy
that one conversation while every other entry survived (review round 4, MAJOR-1). A
window closed before its renderer finishes loading therefore leaves the conversation
queued (`applied=left+waiting`, one line PER entry, each with its own requester) for
the next window rather than taking it away silently, and anything still waiting when
the process quits is written as `trigger=app-quit ... applied=dropped+quit`. A park
that was a REFUSAL is written as `applied=parked+in-use` rather than
`applied=parked`, and that token is the only one here that means somebody tried to
take the screen the operator was working on: the delivery it names leaves no other
trace, because the one plan a refusal applies to is `never`, which is silent by
design. A delivery that REPLACES the conversation an existing window was showing
says so, whatever verb it arrived on
(`delivered=<id> applied=conversation+replaced` — logged by the send rather than by
the trigger, because under `never` nothing else is written for one). All of
those names come from the app's own `[window-raise]` line, and
`scripts/window-mode.test.mjs` holds the shapes.

THE PARK IS A QUEUE, AND THE CREATOR OF A WINDOW ALWAYS WINS IT. Every parked
request waits, and the next window drains them in ARRIVAL ORDER: the first becomes
that window's initial session (its first frame, not a swap) when the window's own
request named no conversation, and the rest are delivered to it once its renderer
can hear them. A window opened for something else — a catalogue click, a viewer
`resume_session`, a banner click, a person's launch that named a conversation —
opens what ITS request asked for, and the parked conversations follow it, so the
last one is what the operator lands on and none is dropped.

For the same reason an app with NO window answers a second launch that names no
conversation at all: a request that may come forward opens the app's own window (it
used to do nothing, so launching the app again looked like nothing happening),
while `headless` still opens nothing. A DOCK CLICK PRESENTS THE WINDOW UNDER THE
OPERATOR'S PLAN, not under the launch's: the window mode is a promise about the
LAUNCH, and `app.on("activate")` — which runs when the app has NO window, that being
the only state it creates one in — is a person asking for the app they already have
open. Answering that with a window nobody can see would leave the parked
conversation in an invisible screen with the queue emptied into it.

The losing launch says what it did, because nothing else can: it prints
`[second-instance] this launch did not start a window of its own: the app already
open is the instance answering (profile: <path>), and this launch's window mode
(<mode>) was handed to it — <what the running app will do>. Quit that app to start
a fresh instance. Exiting.` The profile path is the proof a rig needs and the app-is-
already-open fact is what a person can act on; the effect names what the mode can
actually do (a `headless` request's conversation is delivered when the app has a
window to deliver it to — the one already open, or the next one it creates when that
window is in use — and not when the request lands). It does NOT print the
`[window-mode]` line, which
describes the window this process never creates.

An `inactive` request orders a window that is already on screen and never
un-minimises one, BY ORDERING OR BY RESTORING: `restore()` is a focus-class act, and
macOS deminiaturises a window as part of ordering it, so `showInactive()` alone
brought a Dock-ed window back (measured). A minimised window is therefore left
exactly where it is — and the decline is REPORTED (`applied=skipped+minimised`),
because a request that was declined must not look like one that never arrived.
Undeclared and `normal` requests keep restoring, because those are the ones that
mean "bring this to me".

A request that arrives while the app is QUITTING is declined and for a stronger
reason: a window created by a process on its way out dies with the shutdown,
which is exactly what an immediate relaunch used to open onto (issue #636 — the
window appeared over the teardown and closed ~0.5 s later). The whole request is
refused — nothing created, nothing raised, nothing parked — and reported
(`applied=skipped+quitting`), for a second launch and for a Dock click alike and
for every request that would have to CREATE the window (a banner click, the
consent toast's reopen, the viewer's `resume_session` and `focusWindow`
recreate); that create gate sits in `setupMainWindowWithUpdateService`, the one
function every creation goes through, and ahead of the park decision in
`openSessionInWindow`. A delivery into a window that still exists is not refused
by it — the window is already up and dies with the shutdown either way, and the
refusal that matters is of requests that would ADD one. The state is set at the
first `before-quit` entry, which is BEFORE the session-cookie hold can wait, so
the refusal covers the whole teardown — and a quit that is CANCELLED lets go of
it beside its own cancellation (the setup window's declined "Quit without
setup?" is the one cancellation a running quit has), so a cancelled quit refuses
nothing later. The next launch — the one that finds the process gone — opens
normally.

Every raise writes one line to the backend log, naming the site, the mode and
what it did — ONE line per present: the window's `ready-to-show` handler is
one-shot, because it can fire twice for one window (a reload) and two identical
lines for one window is a log a person cannot read.

```
[window-raise] trigger=second-instance mode=normal requested=focus pid=9182 \
  cwd=/Users/someone/project applied=restore+show+focus
```

The triggers are `initial-present` (this process's own launch, including a window
created for a conversation and presented late), `second-instance`, `activate` (a
macOS Dock click on a windowless app — a person's request, not this process's own
launch), `banner-click`, `viewer-focus`, `viewer-resume` and `mini-view` (the
global hotkey's mini composer, which presents only through `presentMiniView`) —
one name per
REQUEST, so the three requests that deliver a conversation before raising are
told apart rather than collapsing into one. `mode` is the mode token a reader greps for; `requested` is the show
policy it produced; `pid`/`cwd` are printed only when the requester declared them
across the single-instance boundary, and their absence means this process asked
itself. A mode that raises nothing writes nothing: a headless run leaves no trace,
its log included. The one line near this that is not a raise is
`reportConversationReplaced`'s (`delivered=<id> applied=conversation+replaced`),
which records a delivery that installed a conversation over the one an existing
window was showing — written for EVERY such delivery rather than for the viewer's
only, because under `never` it moves the window nowhere and reports nothing, so that
line is the only account of it.

### An agent-driven run does not banner either

`headless` silences the **app's** own notification (`window-mode.ts` feeds
`DesktopNotifier`) and has no reach into the **backend's**: a session parking on
a gate announces itself from `session/runtime/serving.py::_announce_pending`
through `local_operator/tui/notify.py`, and on macOS that ends at `osascript -e
'display notification'` — a banner in the operator's ACTUAL Notification Center,
wearing Script Editor's identity. That is where the ~46 that arrived in six
minutes came from.

Where they came from *mechanically* is worth stating exactly, because it is easy
to get wrong in the direction that makes this guard look like it covers a path it
does not (review round 1). **No file in `test:desktop` spawns Electron** —
measured over the whole list — so the suite does not boot the app. Its live
backend is a python `serve` started directly by `scripts/submit-latency.test.mjs`,
which builds its child environment from the runner's, and that is the leg the
runner's switch closes. The five app-proof rigs DO boot the app, but each sets
`VITE_DISABLE_BACKEND_MANAGER=true`, so their app spawns no backend at all; the
switch is set at their launch because a rig that stops disabling the manager, or
the next rig somebody writes, would otherwise spawn one. The app-spawns-backend
hop (`backendSpawnEnv`) is the shipped app's own path — the one a `.env` could
reach — and it is protected on the app side rather than here.

`scripts/notifications-off.mjs` is that switch applied to a child environment,
and every path in this repo that spawns the app or the suite sets it:
`run-desktop-tests.mjs`, the app-proof rigs (`browser-chrome-proof`,
`renderer-driver`, `browser-host-proof`, `mentioned-files-app-proof`,
`session-cookie-restart-proof`), the hop rig
(`notification-hop-proof`, which booted with the manager ENABLED on purpose —
the environment that backend child is handed is what it measures, so the switch
is load-bearing twice over there) and the `app:headless` / `dev:headless` scripts.
`scripts/notification-spawn-sites.test.mjs` enumerates those sites and fails on
a new one that is not in its table, because the rig somebody adds next month is
exactly the one that will forget. Its reach is the site, its index and the
kill-switch binding: the tree-ownership rule above - `detached`, the group signal,
the profile reap - is asserted by no test, so it is enforced by review (R4). The
deliberate exceptions
(`notification-evidence.mjs`, interactive `pnpm dev` / `pnpm start`) are named in
that module and in the table. Telemetry is the same shape one project over
(`scripts/telemetry-off.mjs`, pinned by a SIBLING scan rather than by another
column here — the two disagree on real rows, see *An agent-driven run sends no
telemetry either* below).

**The switch is about PRESENCE, not about the value.** `notify.py` reads it with
`os.environ.get()` and silences on any non-empty string, so `0`, `1` and `no` all
mean SILENCED — `LOCAL_OPERATOR_NO_NOTIFICATIONS=0` does **not** "keep your own
banners on", and in a `.env` it is the spelling that silently re-arms the
incident behind a variable that looks switched off. The only way back on is to
unset the key for that launch:

```sh
env -u LOCAL_OPERATOR_NO_NOTIFICATIONS pnpm start   # banners on, one launch
export -n LOCAL_OPERATOR_NO_NOTIFICATIONS           # banners on, this shell
```

An absent value therefore means "banners on"; an EMPTY one is not a choice
anybody made — a stale export, or a `.env` line in the empty shape — so the
helper reads it as OFF rather than leaving every banner armed behind a variable
that looks switched off, and the app reads an empty value that reached its LAUNCH
the same way. An empty value that only ever existed in the folded file, on a
launch that stated nothing, is left alone: that is a person's own app, where the
banner is the feature.

**A `.env` in the working directory cannot replace it.** The app resolves the
key from its own launch environment (`src/main/backend/notification-launch.ts`,
applied in `backendSpawnEnv`) rather than from `process.env`, because
`backend/config.ts` folds a `.env` from the working directory over the launch
with dotenv `override: true` and `loadMacOSEnvironment` merges the operator's
shell rc on top of that. Measured before the fix, through `pnpm app:headless`: a
`.env` carrying `0` or an empty value reached the backend child as exactly that
— and the empty one reads as ENABLED, i.e. the incident back with every gate
still green. The value the launch was given now wins, so a stale `.env` cannot
defeat an agent-driven run — and an empty value that reaches the launch at all
still silences the backend, because empty is not a choice.

**What this pin does not cover — two folds and one rename.** The consumer is
`local_operator/tui/notify.py`, which lives in a SEPARATELY INSTALLED backend
package that this repo does not pin (`src/main/update-install.ts` installs it with
`pip install --upgrade local-operator`). Nothing here reads that file, so if
upstream ever renames `_ENV_DISABLE`, every switch this repo sets becomes a
variable nobody reads: the incident returns with all of these tests green. The pin
guards the local spelling, not the contract; a cheap pin would need the installed
backend's own NAME asserted against this repo's — a version assertion would not
close it, because the contract is the name rather than the number — and nothing
here can reach that name today.

The same package folds a `.env` of its OWN, one hop past the app: `env.py:18-19`
runs `load_dotenv(Path(__file__).parent.parent / ".env", override=True)` at
import time — `…/site-packages/.env` for a wheel, uv or pipx install, the source
checkout root for an editable one — inside the backend process the app has just
handed `1` to. Reproduced against the shipped consumer with the package root in
scratch: inherited `1` → `''` → `notifications_enabled()` True. It is latent on
this machine (neither of those paths exists, and the backend's own `.env.template`
does not carry the key), and it is the same class as the fold this PR fixes, one
layer further in: what the app-side resolution guarantees is that a `.env` in the
APP's working directory cannot replace the launch, not that nothing downstream of
the app ever can.

`docs/evidence/desktop-notifications-off/` carries the before/after proof, stood
on a shim `osascript` so neither case can touch the real one, and the measurement
of the app→backend hop — which `scripts/notification-hop-proof.mjs` makes
re-runnable rather than a command retyped from the transcript. **A rig that boots
the app owns the whole process TREE**: spawn the runtime binary rather than the
`node_modules/.bin/electron` shim (the shim's child is the app, so a signal to the
pid the rig holds orphans it), spawn `detached` and signal the GROUP, and keep a
profile-match reap as a backstop whose kills are still by exact pid. Measured:
the hand-run hop command left two headless trees of eight processes each with
roots at `ppid 1`, and the app's single-instance lock - PER `--user-data-dir`
rather than machine-wide, as `renderer-driver.mjs` measures - then turned the
following launch in that same tree into "Another instance is already running".

### An agent-driven run sends no telemetry either

The app ships a live PostHog project key by DEFAULT (`VITE_PUBLIC_POSTHOG_KEY`'s
schema default in both `src/main/backend/config.ts` and the renderer's
`env-schema.ts` is the real `phc_…` key), and it uses it in two processes: main
constructs a `posthog-node` client at module load and the renderer mounts
`posthog-js`'s provider with `capture_exceptions`. Every test, harness, QA and CI
run therefore arrived in the "Local Operator Usage" project as a USER, with the
renderer's session recorder making it a replay to watch as well — which is what
inflated its MAU and filled its replay list with runs nobody made.

`LOCAL_OPERATOR_UI_TELEMETRY` is the switch, and it is resolved like the window
mode and the driver's opt-in: from `launchEnv`, the environment the process was
LAUNCHED with, never from `process.env` after `backend/config.ts` folds a
working-directory `.env` over it. A file in a checkout can therefore neither
silence a real user's analytics nor speak for a rig. `on`/`1`/`true`/`yes` keep
it; `off`/`0`/`false`/`no` switch it off; NOTHING SET keeps it on, because that is
the shipped app on a user's own machine. A value that is none of those is refused
loudly and lands on OFF — the same "refuse rather than obey or ignore" rule as
`window-mode.ts`, with the OPPOSITE fallback: there a typo keeps `normal` because
the alternative is a silently hidden window, here a typo means no telemetry
because the alternative is a run's events in a customer-facing dashboard. An
EMPTY value is not a choice in either direction (a stale export, a `.env` line in
the empty shape) and reads as unset.

Off means no client exists at all, in either process:

- **Main** constructs none (`src/main/telemetry-launch.ts` decides, and
  `src/main/index.ts` constructs only on `true`), so there is no queue, no flush
  and nothing to shut down — `posthogClient` is `null` and the exit handler's
  `shutdown` is conditional. A blank or absent `VITE_PUBLIC_POSTHOG_KEY` gets the
  same no-client answer, which is what fixes the crash this file used to record:
  `new PostHog("")` throws at module load, before `app.whenReady()`, and surfaced
  as a main-process error dialog rather than a log line.
- **The renderer** is told through the window's `additionalArguments`, because its
  own configuration is inlined at BUILD time and a runtime switch cannot reach it
  as a variable: main composes `--lo-telemetry=on|off` into every window's
  `webPreferences` (in `rendererArgumentFlags`, the one place that unions those
  entries), the preload reads it out of its own `argv` and exposes
  `window.api.telemetryEnabled`, and `shared/config/telemetry.ts` reads that.
  WRITTEN ON EVERY WINDOW, unlike the dev driver's opt-in entry, precisely so
  "no entry" can never be a normal launch's spelling: the renderer's rule is
  fail-closed (`true` or nothing), and a window created by a future path that
  forgot the entry must report nothing rather than report by default. With it off
  the provider is not mounted (no pageview, no autocapture, no session replay, no
  exception capture) and the feature-flag provider runs its all-defaults branch,
  which never calls `posthog.reloadFeatureFlags()` and never initializes
  anything.

A launch that switched it off says so on stdout — `[telemetry] off: switched off
by LOCAL_OPERATOR_UI_TELEMETRY="off"` — for the same reason the window mode
announces itself: a rig that believes it sent nothing and one that really sent
nothing have to be told apart from outside the app.

`scripts/telemetry-off.mjs` applies it to a child environment
(`withTelemetryOff`), and `scripts/telemetry-spawn-sites.test.mjs` enumerates the
sites that boot the app or the suite, failing on a new one that is not in its
table. Two halves, and the split is worth knowing before trusting the word
"every": the scan sees the sites whose COMMAND is the runtime binary, and a
second list in the same file names the app-booting paths a text scan cannot see —
the suite's runner, the CI smoke test, the signed-update verifier, and four rigs
that boot the app through a variable or a wrapper
(`scripts/attach-frame-evidence.mjs` and
`scripts/panels-without-session-evidence.mjs` spawn their helper's `command`
argument; `scripts/hold-lifetime-rig.mjs` spawns a packaged `.app`'s
`CFBundleExecutable`; `scripts/run-panel-reveal-proof.mjs` spawns
`npx electron`). Each of those rows asserts the switch's call is present, so a
rig that loses it fails the scan by name. **It is a sibling of the notification scan rather than another column in
it, because the two disagree on real rows**: `scripts/npx-smoke-test.mjs` (the
macOS `npx` smoke step in `full-suite.yml`'s `native-proofs` job, which LAUNCHES
the packed app on macOS) and
`scripts/verify-signed-update.mjs` (which boots the real packaged app three times
on GitHub's runner) are deliberately unguarded for notifications — a released
build has no parked gate to banner about — and are guarded here, because they are
exactly the runs that were reporting from a hosted runner on every release. The
rigs that boot a bare Electron scenario rather than the app
(`session-cookie-electron.test.mjs`, `notification-evidence.mjs`) and the
published launcher are exempt, each with its reason in the table, and
`scripts/telemetry-launch.test.mjs` pins the decision itself in process
(off-spellings, the refused typo, the blank key, the argv round-trip, and the
renderer's fail-closed reader).

What it does NOT cover, stated because it is easy to over-read: a rig that boots
the app WITHOUT the switch still reports (this repository cannot switch off a
launch it does not make — that is why the scan exists); `pnpm start`, `pnpm dev`
and the published `npx local-operator-ui` keep their analytics, since those are a
person's own app on their own screen; and the switch reaches the app's own two
clients and nothing else in the stack, because the backend is a separately
installed package this repository does not pin. A caller who sets `on`
deliberately is also obeyed — `withTelemetryOff` is a default rather than an
override, and an export of `on` in the shell a rig runs from travels into that
rig's child by that rule.

A `.env` IN A CHECKOUT CANNOT RE-ARM TELEMETRY, and `pnpm dev` is the one path
where a file gets a hearing at all — so it is worth stating how far that goes,
and the one place where it reaches further. `dev` loads the working directory's
`.env` through `dotenv-cli`, whose default is NOT
to overwrite a variable already in the environment: the LAUNCH's value wins for
every key, and the file supplies the keys the launch did not set. That is
deliberate and load-bearing rather than incidental, because `dev:headless` is
`pnpm dev` with the switch as a prefix: the prefix has to outrank the file for
the agent-driven dev launch to hold. An earlier spelling of `dev` re-exported the
file inside its own shell after that prefix, which let a `.env` line reading
`LOCAL_OPERATOR_UI_TELEMETRY=` (empty — the app folds it back to "unset", so
telemetry stayed ON with no off-line printed) or `=on` re-arm the run;
`scripts/telemetry-spawn-sites.test.mjs` now runs that body against a scratch
`.env` in all three shapes and fails if the precedence moves back. The trade that
buys one rule for every key, in one sentence: a `pnpm dev` started from a terminal
that injects `VITE_*` variables — the Cursor/vscode case the re-export was
written for — now has the terminal's value beat the checkout's `.env` for every
key, rather than the other way round.

The KEY runs the other way, and the paragraph above is deliberately narrow about
it: a file can make a `dev` run quieter than its launcher asked, but never
louder. `src/main/backend/config.ts` folds a checkout `.env` over `process.env`
with dotenv `override: true`, and `src/main/telemetry-launch.ts` resolves main's
switch from `backendConfig.VITE_PUBLIC_POSTHOG_KEY` — correct and deliberate,
because a build's key IS product configuration and that fold is exactly where it
is supposed to come from. So a blank `VITE_PUBLIC_POSTHOG_KEY=` line in a
checkout resolves a `pnpm dev` run to off (`offReason: "this build carries no
PostHog project key"`), because the schema's `.default()` fills only an ABSENT
value. Fail-closed, and not a leak: the switch half above is the half the
guarantee is about, and it is the half a file cannot move.

### A `headless` run takes no Dock tile, and leaves when its launcher does

Two things `headless` does differently from every other mode, both of them about
not accumulating on the operator's machine. The behaviour is in
`src/main/window-mode.ts` (`hideDock`, `resolveLauncherWatchPlan`), applied in
`src/main/index.ts`, and the watch itself is `src/main/launcher-watch.ts`. The
three ends a harness can set off — its window closing, its launcher going, a
signal — all funnel through `endHeadlessRun`/`armHeadlessExitDeadline`; the app's
other quit descents (the smoke-test exit, the update-install path) keep the
bounds they already had.

- **No Dock tile (macOS).** A headless run is an app nobody is using — the
  window is never shown, so the tile leads nowhere — and it is the mode this
  repository boots tens of times over on one laptop. Measured: one evidence
  session left ~30 of them in the operator's Dock, which is how the defect below
  was noticed. `inactive` keeps its tile and icon and is the path back for a run
  somebody wants to find and click into; `headless` is for runs nobody is
  watching. (That path back is a MODE, so it also drops the lifetime behaviour:
  only `headless` is launcher-bound, and an `inactive` run is ended by a person
  or by its own window, not by the watch. `LOCAL_OPERATOR_UI_HEADLESS_KEEP_ALIVE=1`
  extends a run's LIFE and not its visibility — it does not bring the tile back.)
- **It leaves when its launcher does.** The pid that launched the app (its
  `ppid` at startup) is polled every 2 s, and the app quits when that process is
  gone — after two consecutive misses, because a single one is a race. Being
  reparented (`process.ppid` no longer naming the launcher) counts as the same
  fact seen from the child's side. `app.quit()` goes first; if the process is
  still alive 10 s later it exits anyway. **An escalated exit is still status
  0**, on all three paths, for the reason each of them is legitimate: the
  launcher path is a run ending because the thing watching it went away, a signal
  or a closed window is a run the caller asked to end, and in every case the
  deadline says only that the graceful descent did not finish in time. So a
  harness must not read the exit status as the signal; the `[window-mode]` line
  (or the `launcher probe` line in the log) is what says which path ended it.
- **A signal ends it too.** `SIGTERM`/`SIGINT` are handled in `headless` only
  (never on the shipped app: Ctrl-C must not change meaning for a person), which
  turns Chromium's shutdown — it closes the window and then leaves the process
  alive — into the same bounded exit. `window-all-closed` covers the other case,
  a genuinely closed window (a driver closing it over CDP reaches it, measured
  at ~1 s), and NOT a signal: an app-initiated quit emits no
  `window-all-closed` at all.

What a rig can read: every mode but `normal` prints the mode line and then the
launcher policy — `window mode headless: 1380x900, window created and never
shown, page throttling off, no Dock tile` (the tile clause is macOS-only, and a
Linux or Windows rig sees the same line without it), then `headless run launched
by pid N; it quits when that process goes` (or the reason it is *not*
launcher-bound).

A launch that was **assumed** to be a run appends the reason it decided that, and
the aside trails the sentence so the prefix above is the same on both spellings:

```
window mode headless: 1380x900, window created and never shown, page throttling off, no Dock tile (mode assumed: --user-data-dir marks an agent-driven launch, and no window mode was named)
```

Both spellings are quoted because a rig anchored on the whole named sentence
never matches an assumed run, which is the common case for a harness. (The aside
trails rather than sitting after the mode because of what an infix cost: 86
characters between `headless` and its colon, which moved the colon to printed offset 120
(106 in the sentence itself, before the `[window-mode] ` prefix) and made a
wrapped row begin with `: 1380x900, …` — design round 4, D18.)

`normal` prints neither, so a harness waiting for a policy line on a `normal`
boot waits forever. The mode line deliberately says nothing about the launcher:
it is printed before that policy is resolved and would be wrong in exactly the
two cases where a run does not leave by itself.

Same defect, both halves of it: a harness that signalled the launcher — the
`node` process the pnpm `electron` shim `exec`s — rather than the app left the
app running with no driver, one instance per boot. Measured here: 13 boots in a
QA round left 13 survivors, all `ppid 1`, and a matrix left ~30. Both halves are
closed as this repository now stands: **the watch** ends a run whose launcher is
gone, and **the driver** (`#190`, `e83ab9b1f`) spawns the app binary itself,
signals the app's own main process by exact pid — `SIGTERM`, then `SIGKILL` on
that same pid — and reaps what it started, however the run ends.

What this does NOT cover, stated because it is easy to over-read:

- A run with **no launcher at startup** (`ppid 1`) is left alone rather than
  guessed at. Note what does and does not produce that: neither `detached: true`
  nor `setsid(2)` reparents a child — only the parent's exit does — so a
  `detached: true` spawn still has a real launcher pid and **is** watched. What
  `ppid 1` at startup means is that the run was orphaned before it could look,
  and such a run **must reap its own instances** — nothing here can end it.
  `LOCAL_OPERATOR_UI_HEADLESS_KEEP_ALIVE=1` is the explicit way to say "this run
  means to outlive its launcher".
- The escalation's emergency stop kills a **registered** owned backend child. A
  boot still installing its managed runtime has no such child yet, so a deadline
  that lands in that window can leave that work behind; the `serve` child a
  harness boots against is registered long before the window is driven.
- A launcher that kills *nothing* still leaks: the watch fires when the launcher
  is **gone**, so a driver that stops the wrapper and stays alive itself holds
  its app until the driver exits.
- A harness of your own is still yours to stop by **pid**: a `pkill` by pattern
  takes the operator's own running app with it. (`stopApp()` in
  `scripts/renderer-driver.mjs` used to signal the launcher rather than the app;
  that half has since landed — see the paragraph above.)

### `headless` is a full-fidelity rendering path, not a degraded one

That is what makes it usable as evidence rather than only as a way to stay out
of the way. Measured on Electron 35.5.1 / macOS 25.6, with a 1380x900 window:

- `document.visibilityState` stays `"visible"` and `requestAnimationFrame`
  keeps ticking (124-132 frames/s in the runs below), so a run is not measuring
  a paused page;
- CDP `Page.captureScreenshot` — and `webContents.capturePage()` on a
  `show: false` window in a platform probe — return a complete frame: 2760x1744
  pixels at devicePixelRatio 2, the same size a shown window gives. The settled
  chat frame differs from the one captured from a shown (`inactive`) window in
  one `62x19` box and nowhere else: the seeded transcript's message time, which
  the seeder stamps with `Date.now()`. Two `headless` runs differ in that same
  box, so the residual is the wall clock rather than the mode, and apart from it
  the frames reproduce pixel-for-pixel;
- the app is never the frontmost application while it runs. Sampled from
  outside, by pid, in a headless run: **0 of 8** samples, and that run includes
  a second launch on the same profile (the `second-instance` path, which raises
  a window in the other modes). The control is the same harness in `normal`: the
  app was frontmost in 5 of 8, 4 of 7, 3 of 3, 2 of 4 and 1 of 3 samples across
  runs, and never in a `headless` or `inactive` one.

Do not reach for `win.isFocused()` as the proof of that, and do not trust
`focusable: false` to save you: on macOS `NativeWindowMac::Show()` calls
`activateIgnoringOtherApps:YES` for every non-panel window whatever `focusable`
says, so a `show()` on a non-focusable window makes the app frontmost while
`isFocused()` keeps reading false (measured). What makes a headless run safe is
that nothing raises the window at all — `src/main/window-raise.ts` is the only
module in the main process that calls `show`, `showInactive` or `focus` on a
window, and `scripts/window-mode.test.mjs` asserts that.

Four consequences for how you take evidence:

- **Read the viewport from the page and label frames with it.** A
  `BrowserWindow` size includes the platform's window chrome, so 1380x900 is a
  1380x872 CSS viewport on macOS **on Electron 35.5.1, a 1380x868 one on 44.3.0,
  and a 1380x900 one on 45.1.0** (all measured; the chrome the runtime reserves
  moved between them), so
  treat the number as something the run reports rather than a constant to recall —
  a committed frame labelled with the other version's viewport is a caption that
  does not match its bytes. A `--window-size` under the verified 800x600 floor is
  clamped to it and reported in the log, so a frame cannot be labelled with a size
  the window never had.
- **Focus-dependent rendering differs.** A window that is never shown cannot be
  focused: text carets, `:focus`/`:focus-visible` rings, and anything gated on
  `document.hasFocus()`. For a change about those, drive it in `inactive` mode,
  or force focus with CDP `Emulation.setFocusEmulationEnabled(true)` — and say
  which you did.
- **Focus-dependent behaviour differs too**, which is easy to miss because it
  is silent: the watch lease reports `visible && focused`, so a headless run
  reads as "nobody is watching", and the `sessions.seen` ack is gated on
  `document.hasFocus()`. `headless` is therefore the wrong mode for anything
  about read receipts, leases, or the notifier's own focus gate.
- **Native dialogs have no parent window** in `headless` (`dialog.showOpenDialog`
  is called with the window). A change that opens a file picker needs
  `inactive`.

Native banners are suppressed entirely in `headless` (the notifier's delivery
gate), because the run has nobody at the screen and a toast would interrupt
whoever is really at the machine — and because a banner's own click handler is
a path that raises a window.

### A rig's Chrome does not touch the keychain either

The same rule one runtime over: a capture rig's browser must not reach the
operator's desktop. On 2026-09-15 the rigs below started raising **"Keychain Not
Found — A keychain cannot be found to store "Chrome.""** on the operator's
screen, Chrome's icon and `Cancel` / `Reset To Defaults` included. macOS
resolves the keychain from `HOME`, and these runs are normally invoked with
`HOME` and `TMPDIR` pointed at a scratch directory so a run cannot write into the
operator's own config and session store — in which case there is no login
keychain in reach at all. Chrome then cannot encrypt its cookie store
(`Encryption is not available.` on its stderr), a `Network.setCookie` that
answers `success: true` writes no row to the profile, and macOS logs `authd …
Failed to authorize right 'system.keychain.create.loginkc' by client
'/Applications/Google Chrome.app'` — Chrome trying to CREATE one, which is the
alert. Two such denials two minutes apart (`17:29:36`, `17:31:42`), with the
same log showing five Chrome processes reaching the Security framework in
`17:27:40`–`17:29:36`, is why it kept coming back.

`scripts/chrome-keychain.mjs` exports `withMockKeychain`, which puts
`--use-mock-keychain` on a rig's Chrome argv so OSCrypt uses a constant mock key
and Keychain Services is never called. Every rig that launches Chrome routes its
argv through it — the nine in `scripts/` and the three under
`docs/evidence/<surface>/harness/`, which are archived beside their frames but
are still runnable — and `scripts/chrome-keychain.test.mjs` scans for the calls
that start Chrome and fails on one that does not. That scan states its own
bound rather than promising more than it can see: `.mjs`/`.js`/`.cjs` files under
`scripts/`, `bin/` and each `docs/evidence/<surface>/harness/` tree, a command
token that says `chrome`, and a spawn spelled with one of six call names
(`spawn`, `spawnSync`, `exec`, `execSync`, `execFile`, `execFileSync`, a namespace
prefix like `cp.spawn` included). A rig added as a `.ts` file, or in a directory
outside those roots, is review's business rather than that test's — the test's
own docstring says the same thing, and so does this paragraph.

What this deliberately does not touch: the rigs that boot the PRODUCT are
outside the Chrome scan by construction, and the ones that reach the real
keychain do it on purpose — `session-cookie-restart-proof.mjs` symlinks the
scratch `HOME`'s `Library/Keychains` at the real one, and
`session-cookie-electron.test.mjs` does not override `HOME` at all, because
Electron's own `safeStorage` round-trip is what they prove. The rigs that boot
the app with an EMBEDDED Chromium under a scratch `HOME` (`browser-chrome-proof`,
`browser-host-proof`) do not prompt either, and the reason lives in the app
rather than in them: `src/main/browser/session-cookies.ts` asks the cheap
question first — whether `~/Library/Keychains/login.keychain-db` exists — and
fails closed, because calling `safeStorage` in that state can block the main
thread (measured: 7785 ms in Electron 44.3.0) or wait on a SecurityAgent prompt
an unattended launch can never answer.

### Capturing the frame

Capture from inside the app — `webContents.capturePage()` or CDP — and never
with an interactive or full-screen macOS `screencapture`, which photographs
whatever is in front and so invites exactly the focus theft this section exists
to remove. Storybook evidence is unaffected: `node scripts/capture-evidence.mjs
<storybook-origin>` already drives a private `--headless=new` Chrome.

**The one sanctioned window-server capture is the vibrancy path.** An in-app
capture cannot see macOS vibrancy (the window server composites the blurred
desktop; the page never paints it), so a frame that must show it is taken by
`scripts/mac-proof-capture.mjs` ([`docs/mac-proof-capture.md`](docs/mac-proof-capture.md)):
a window-only `screencapture -x -o -l <windowid>` of an `inactive` window that
harness launched itself, in one self-contained command that launches, captures
and reaps. `-l` names one window by its CGWindowID, so nothing is activated,
raised or focused, and the harness refuses a run whose app reports `normal` or
`focused=true`. **Claim pending Mac measurement**: that `-l` of a non-front
`inactive` window carries real vibrancy with no activation or focus change has
not yet been measured on a Mac; until it has, frames from this path say so
(receipt method `screencapture -l (real vibrancy, pending Mac measurement)`).
Run it as a background job or with a caller timeout of at least `--timeout` +
60 s: a SIGKILLed harness cannot reap the rig's `lop serve`.

**Driving the renderer is a supported path now, not a rig per agent.**
`scripts/renderer-driver.mjs` boots the built app headless in an isolated
scratch profile, arms an opt-in bridge that exists only when the launch asked for
it, and captures frames with the app's own `capturePage()`. `docs/agent-driver.md`
is the contract: the exact commands, the verbs, what it can and cannot prove, and
the reason it is not a substitute for the `browser` tool. Reach for it before
writing a new rig — and read its limitations section before you present a frame
from it as evidence for anything it cannot see (focus-dependent rendering, an
embedded browser page, and backend-gated screens among them).

When the thing being captured genuinely cannot render hidden — a native macOS
panel or sheet, a compositor effect, a frame that exists only while a window is
ordered front — `inactive` is the mode for it, as it is for a run somebody means
to watch or click into and for focus-dependent rendering (*`headless` is a
full-fidelity rendering path, not a degraded one* **above**). In every one of
those cases it is **one self-contained command**: launch, capture, reap by exact
pid before it returns. A visible window held across the steps of a run is
indistinguishable, to the person whose screen it is on, from the leak this section
exists to prevent — and the run's own `[window-mode]` line, which names the mode
it resolved (`window mode inactive`), is not what they see.

### What a capture may claim

**A capture may claim only the state it captured — refuse, don't fake.** A
frame, its folder name and the README all assert "this is the state"; the
capture path cannot verify that, and where the claim cannot be kept the record
states the gap: a stated "cannot be captured" is evidence, while a placeholder
presenting under a real frame's name is worse than no frame. Three measured
instances of the class:

- `shell-app-shell--settings` throws `useSidebarFrame` under its story frame — a
  bare `SidebarNavigation` outside `ChatLayout` — so no honest before-frame can
  be taken; the lane declined to file the rail-and-empty-ground skeleton,
  stating: "any frame filed today as `main`'s settings page would be a caption
  the pixels do not carry" (#807's README).
- Frames that print a time bake the host's zone: the committed
  `chat-turn-collapse` fifty read `Oct 9, 2025, 4:54 AM` (a generation captured
  under `America/New_York`), while a re-shoot in the host's own zone
  (`Europe/London`) read `9:54 AM` — a fake rendering regression, not a re-shoot
  (`transcriptDisplayModesFoldReshootNote`; PR #805's review named the class).
- #807's three `unreadable/` frames photographed `Checking whether this machine
  can speak aloud…` while the story, folder and README claimed the failed read —
  no latch armed, so the rig's element-count gate fired inside the retry window;
  fixed with the story's latch plus a re-capture.

**The shutter latch is how a story holds the rig to its claim.** A story whose
claimed state arrives after paint — an async result, a press whose outcome
settles, a provider-availability check — holds
`document.documentElement.dataset.capturePending` while the claim settles and
clears it once on screen; the rigs' readiness probes (`capture-evidence.mjs`,
`capture-docs-library.mjs`) wait for the clear, because a loader-and-count gate
is only a proxy for settledness and only the surface knows. An expired hold is a
refusal, not a frame — the story sets `data-capture-failed` and both rigs refuse
a frame carrying it rather than hand the shutter back mid-play. Opt in with
`holdShutter(until, text?)` (`agent-hub.stories.tsx`) or `HubHold`
(`docs-library.stories.tsx`).

**Beside the latch: the zone pin.** Frames that print a time are captured under
the pinned zone (`scripts/evidence-tz.mjs` — `America/New_York`, the zone the
committed generations carry), and each run prints the ambient zone it overrode,
keeping a re-shoot on another host byte-comparable with the set.

**A bare sweep clears before it captures — scope re-shoots with `--only`.**
A tool hazard, not a claim defect: with no narrowing flag (`--only`, `--themes`,
`--dirs`), `capture-evidence.mjs` calls `clearSweptFrames` first, deleting every
swept frame (declared supplementary sets, `manifest.json` and non-frame files
survive) before a single new one is written — a mid-flight death takes
everything not yet re-taken with it and writes no manifest. `--only` is append
mode: nothing is deleted.

### Probes and carrier scripts are not the app

A scratch script that boots Electron and constructs its own `BrowserWindow` — a
mechanism probe, a carrier hosting a fragment of the app, a one-file reproduction
— inherits **none** of the above. The mode is resolved by this app's main process,
so a probe that never loads it has no guard to inherit, and a `show: true` in such
a script is a window on the operator's screen with nothing in the app to stop it.
This is not hypothetical. On 2026-09-18 a probe of this class swept five
visibility configurations as **five processes** — each one launching Electron
once, calling `showInactive()` once, and exiting — and left a window titled after
the mechanism itself in front of the operator for the length of the sweep. Every
launch was, in isolation, exactly the "one launch" this repository asks for; what
made it noise was the MATRIX, and the app-side guard on `main` could not see any
of it, because that is the one surface it does not reach.

The rule for the class is therefore about the sweep as much as the launch:

- **Measure hidden.** `win.isVisible()`, `BrowserWindow.getFocusedWindow()` and
  `capturePage()` answer visibility questions without a window on screen — and for
  a carrier that DOES load this app, so does its `[window-mode]` line, which a
  bare probe has no equivalent of and must not be told to read. Do NOT reach for
  `win.isFocused()` as the proof of anything — the measured warning under
  *`headless` is a full-fidelity rendering path, not a degraded one* applies to
  probes too.
- **A sweep of N configurations is not N launches.** A matrix whose every cell
  shows a window is the incident above. Bound the question to one launch where it
  allows it; where a shown window is genuinely required per configuration, use
  `showInactive()` rather than `show()`, reap by exact pid in the same command as
  its capture, and **announce the count before you start** — a sweep that will put
  up five windows is five windows on somebody's screen, not a detail discovered by
  watching.
- **Never sweep `show()`/`focus()` variants to find the one that reproduces.**
  Visibility that is only announced and reaped is one thing; the focus-taking half
  is another, and a matrix of THOSE is never acceptable whatever it measures,
  because the interruption is the measurement's side effect rather than its
  subject. If the question genuinely needs focus, measure it once.

### A packaged bundle is never run in node mode (F2 fuses)

Packaged builds flip Electron's fuses (`build.electronFuses` in `package.json`;
the table and its reasons are in `scripts/electron-fuse-policy.mjs`): RunAsNode,
`NODE_OPTIONS` and `--inspect` are OFF, asar integrity, only-load-from-asar and
cookie encryption are ON. They exist so a same-uid process cannot run its own
code inside the genuine signed app, which the runtime relies on to treat card
answers from the app as the operator's. For a rig that means:

- **`ELECTRON_RUN_AS_NODE=1 <packaged exe> …` now BOOTS THE WHOLE APP** — a
  window, the backend, the keychain — instead of running a Node one-liner. Never
  use node mode against a `dist/` or installed bundle. To ask a packaged bundle
  "do you start and load your own `app.asar`/bytecode?", run it with
  `LOCAL_OPERATOR_LOG_DIR=<scratch>/logs <exe> --lo-launch-probe
  --user-data-dir=<scratch> --use-mock-keychain --window-mode=headless`: it prints one `LOCAL_OPERATOR_LAUNCH_PROBE {...}` line
  before its lock, window or backend and exits 0 (`src/main/launch-probe.ts`,
  the release gate's `app-spawn`). The npm `electron` binary is unfused, so dev
  and CI uses of node mode with `node_modules/.bin/electron` are unaffected.
- **Pass `--use-mock-keychain` on every packaged launch under a scratch `HOME`.**
  With cookie encryption on, Chromium encrypts its cookie store with a keychain
  key, so a scratch `HOME` with no login keychain raises the "Keychain Not Found"
  prompt class described above.
- **`NODE_OPTIONS`, `--inspect*` and `ELECTRON_RENDERER_URL` do nothing to a
  packaged app.** The last is now read only through `devRendererUrl`
  (`src/main/dev-renderer-url.ts`), which ignores it when packaged; a rig that
  wants a dev renderer runs the unpackaged app.
- **Do not edit a built bundle's `app.asar` and expect it to run.** The integrity
  fuse checks the archive header against the hash in `Info.plist` at launch, and
  each file against its block hashes when that file is first read; a mismatch
  aborts (that is the point). A tamper test must change the header or a file
  read at start-up (`out/main/index.jsc`): a renderer asset only fails later.
- **The launch probe must not touch the operator's real logs.** The app's log
  directory is `~/Library/Application Support/Local Operator/logs` under the OS
  account's home, which neither a scratch `HOME` nor `--user-data-dir` moves. A
  probe launch writes no log files (`logFilesEnabled` in
  `src/main/backend/log-dir.ts`), and every rig and gate that launches the probe
  also sets `LOCAL_OPERATOR_LOG_DIR=<scratch>` so an older bundle cannot write
  there either (native QA on PR #1948 measured five lines landing in the
  operator's files from one probe).
- **Tamper rows use ad-hoc re-signed copies, never a launched Developer ID
  copy.** Launching a tampered Developer ID–signed bundle makes Gatekeeper show
  a code-evaluation prompt on the operator's screen, even for a non-quarantined
  copy (the `com.apple.provenance` xattr is enough). Re-sign the copy ad hoc
  (`codesign --force --deep --sign -`) before tampering and launching it, and
  prove the Developer ID signature row statically with `codesign --verify
  --deep --strict`, without launching that copy.

### What already opens no window, so a rebase does not re-introduce one

`pnpm test:desktop` bundles modules in process; the CI npx smoke test prints its
marker from `whenReady()` and exits before a window exists; the Storybook and
CDP capture scripts run headless Chrome. The windows come from live-app
harnesses — `pnpm dev`, `npx electron .`, `npx local-operator-ui` — which is why
the mode belongs in the harness's own spawn call and not in whatever the shell
happened to export.

### A page that reloads on its own does not sit in the operator's browser

The rules above are about windows this repository's code *opens*. This one is about
the window a run can leave *misbehaving*: **a page whose reload cadence the run does
not control does not get parked in the operator's browser — this app's Browser pane
included — and a sweep of many states does not run there either.**

That is narrower than it first sounds, because their browser is a sanctioned
instrument in this repository and this rule does not replace it:
`docs/agent-driver.md` sends you to the `browser` tool "when the real browser is what
is under test"; `docs/evidence/draft-splash-browser/` was shot with it, `chat-search/`
was re-shot through it, and `chat-image-expand/`'s README calls its browser pass "one
half of the evidence" beside the rig that produced the other. The `manifest.json`
entries that record a re-capture as OWED — `chat-run-panel/mcp-grant-confirm` and the
`mcp-key-*` set — record it because a scripted headless Chromium is not the instrument
there. What none of those passes does is leave a page looping in their browser while
they work, or turn a story sweep into N unattended navigations of it.

Measured on 2026-09-19, and the reason the sweep half is a rule. Two Storybooks were
being looked at through this app's own Browser pane while the app was frontmost, each
loaded as a **bare `…/iframe.html?id=<story>&viewMode=story` top-level page — the
form that carries no server-channel token** (Storybook 9 mints that token per run and
validates it on `/storybook-server-channel`; it is not a flag a caller can pass or
drop. This repository pins 8.6.x, where that channel is ungated, so the actionable
half below is the URL form, which holds either way). Every reload of those pages was
paired in the server's log with
`Rejecting WebSocket connection: Error: Invalid websocket token`, and the pane
navigated continuously: **773 navigations on one port, 364 on another, 76 in a single
minute at the peak, for half an hour.** The operator reported being unable to type
while it ran.

What was measured, and what was not. The app's host process logged every navigation it
was handed (`did-navigate` in `src/main/browser/index.ts` fires for page-initiated
navigations too), no CDP client was connected to the app's debugging ports, and no file
in those worktrees was being rewritten — so nothing outside the page was driving it.
**Whether a pane navigation is what took the composer's keyboard focus was never
established**, which is why the durable half is a follow-up rather than a claim here:
park a pane that navigates in a loop, and never let a background pane's load take the
keyboard focus. The pairing between the refused channel and each reload is likewise an
observation rather than a sourced mechanism, so the rule below is written to avoid the
pairing rather than to explain it.

What follows for a run:

- **Boot the Storybook through `scripts/with-storybook.mjs`**
  (`node scripts/with-storybook.mjs -- <command>`): it owns the server's process
  group and tears it down on exit, failure and SIGINT/SIGTERM/SIGHUP, so no dev
  server outlives its run.
- **Open a story through the manager URL that carries the token**, never a bare
  `iframe.html?id=…` as the page's top-level URL: the bare form is the one the server
  channel refuses, and that refusal is what each reload was paired with.
- **A sweep belongs in a browser the run launched and reaped itself, in one of the two
  shapes this repository already has.** `scripts/capture-evidence.mjs` and
  `scripts/click-proof.mjs` spawn their own private `--headless=new` Chrome with a
  scratch `--user-data-dir`, argv routed through `scripts/chrome-keychain.mjs`;
  `scripts/renderer-driver.mjs` launches no Chrome at all — it boots the built app in
  `--window-mode=headless` and photographs it with `capturePage()`. Those are not the
  only instruments in `docs/evidence/`: each set's README —
  `docs/evidence/<surface>/README.md`, one level above its `harness/` tree — says which
  one produced its frames, and `composer-status-clear/` records a third (the operator's
  own browser for the story states, its own Vite-served harness for the interaction).
  Spawn the binary directly: **do not hand the URL to `open`**, which delivers it to
  whatever Chrome is already running — the operator's.
- **What decides is the cadence and who is watching, not whose page it is.** A
  watched, deliberately-stepped pass in their browser is what the committed sets
  above did — `chat-image-expand`'s was on a running Storybook — and that stays
  sanctioned. What this rule forbids is a sweep of many states run there
  unattended, and any page left reloading while nobody is looking at it.
- **If you find a page looping in their pane, stop the loop and say which stop you
  used** — close the tab, or stop the server feeding it. A loop does not end by
  itself, and their UI stays unusable until somebody acts on it.

## The browser host's hidden views

A tab an agent opens is never the presented one (design 11.4: an agent's `open`
must not switch the tab the user is looking at), so an agent drives a
`setVisible(false)` `WebContentsView` sized to `BACKGROUND_VIEWPORT` 1280x720. Two
properties of that state are invariants, and both were broken by the same class of
bug — a driven page's geometry, which no text read reports:

- **A driven page always reports a real viewport** — `innerWidth`/`innerHeight`,
  `document.documentElement.clientWidth`, `visualViewport`. A hidden view whose
  renderer reports 0x0 collapses every popper that measures itself against the
  viewport (Radix's select content reaches `max-height: 0` through
  `--radix-select-content-available-height`) and makes `document.elementsFromPoint`
  — the primitive behind `hit_test` — answer an empty stack. It holds because the
  view is SIZED BEFORE IT IS FIRST HIDDEN (`src/main/browser/index.ts`), not because
  anything re-measures at call time; the order is the mechanism, and reversing the
  two lines is the measured regression.
- **A capture never moves the page.** `Page.captureScreenshot` is issued with
  `captureBeyondViewport: false` on every view, which copies the composited surface.
  The `true` + `clip` form emulates the clip box AS the viewport: it resizes the
  renderer and fires a page `resize`, and `resize` closes an open
  `radix-ui/react-select` popup — so an agent's own screenshot dismissed the popup it
  was about to read, and an agent that captured and then read the DOM was reading a
  different page from the one it captured.

Enforced by `scripts/browser-host.test.mjs` — "a driven view is sized before it is
ever hidden", and the capture contract inside "a background tab captures without a
route, without activation, through the product's own path" — and measured
end-to-end by `scripts/browser-host-proof.mjs` §5d against its `/hidden-viewport`
fixture, whose `--capture-ladder` leg is the re-runnable comparison of capture
shapes on one view.

### The page rect is never a window drag region

The window is frameless to Electron (`titleBarStyle: "hidden"`), so every attached
view's `app-region: drag` rects are title bar to the OS, first claimant wins, no
z-order: a press there moves the window instead of reaching the page and a
double-click zooms it, while CDP input still lands. Two rules keep the page
clickable by a person, and neither touches focus:

- **A tab page never contributes a region, and never leaves one behind.** Electron
  never clears a tab's stored region and a document with no drag style reports
  nothing, so one page's rect would outlive it for the life of the tab. Every tab
  view is armed where it is built (`src/main/browser/page-drag-regions.ts`): on
  each document a user-origin sheet resets `app-region` on every element and
  makes the root report one `no-drag` rect - an EMPTY stored region, whatever the
  tab held - then one re-style re-matches shadow trees. Measured against
  Electron's own region log by `pnpm test:browser-drag-regions`.
- **The content rect is no-drag.** The content element in `browser-surface.tsx`
  carries `data-titlebar-no-drag`; a shell drag surface must not be laid out after
  it over the same rect. Measured by `scripts/browser-drag-region-proof.mjs`.

## The code-sealed bundle, and what may write in it

Four mechanisms keep CPython's bytecode cache out of an installed app, and they
are a set: read `src/main/python-bytecode-cache.ts` and the heal's own docstrings
in `src/main/update-install.ts` before changing one, because each covers a case
the others cannot and the bug they exist for comes back when one is dropped on
the assumption that another already has it.

1. Every python the app spawns is handed `PYTHONPYCACHEPREFIX` pointing under the
   app's userData, with `PYTHONDONTWRITEBYTECODE=1` beside it
   (`withPythonBytecodeCache`, and the same defaults in the three shipped install
   scripts). The prefix is the half that keeps the cache *working* and the flag is
   the refusal. An operator's own prefix is kept when it is absolute and outside
   every `.app`, and replaced when it is not - a **relative** value resolves
   against whatever cwd the writing process happens to have, which may be inside a
   bundle, so it is not a placement anyone chose.
2. The pair above reaches only the pythons this app starts, and this app does not
   start every python that runs under its runtime: one started by a shell, a CLI
   script, launchd or an agent carries no environment of ours (measured: a venv
   over the bundled tree wrote 25 `.pyc` into it that way, which is the class the
   operator's own 163 in-bundle `.pyc` belong to), and a child can ignore the
   environment by design - `-I`/`-E` mean "do not read `PYTHON*`", and the app's
   own smoke child for the managed runtime is started exactly that way (`-I -B`
   in `src/main/backend/managed-python.ts`) - so an environment alone cannot be
   the whole answer. The app-managed venv therefore carries the refusal *inside*
   it:
   `ensureVenvBytecodeGuard` writes a `sitecustomize.py` into the venv's own
   `site-packages`, which `site` imports on every start. Since the interpreter
   moved out of the bundle this guard protects the managed runtime's **identity**
   - the sha256 of the signed bytes it was copied from, which a stray cache file
   must not disturb - rather than a sealed tree. It is the cheap half and not
   sufficient alone: `site.py`'s own startup imports are compiled before
   `sitecustomize` runs.
3. Nothing we ship is a `.pyc` at all, and that is enforced at build time
   (`scripts/setup-python-resource.sh`, with the release gate in
   `scripts/verify-macos-artifacts.mjs`), because a *shipped* `.pyc` that gets
   rewritten is `file modified:` - the one class codesign cannot accept again and
   the heal cannot repair. It is also what makes the next mechanism safe: a
   `.pyc` found inside the interpreter trees has no legitimate way to be there, so
   `added` + our tree + `.pyc` is the whole entitlement.
4. A bundle an interpreter has already written into is repaired in place, at
   start-up and in the update pre-flight, by `healPythonBytecode`
   (`update-install.ts`): every path `codesign` reported `file added:` that is a
   `.pyc` under `BUNDLED_PYTHON_DIRS` in the bundle being healed is unlinked, one
   file at a time, and a bundle broken any other way keeps the reinstall refusal.
   There is deliberately **no `__pycache__` segment test** any more: an
   interpreter under `PYTHONPYCACHEPREFIX` mirrors the absolute source path under
   the prefix with no such segment, and the field incident of 2026-09-15 was 19
   added `.pyc` in exactly that layout, which the old test called "outside the
   bundled python trees" and which cost the operator an in-place repair the heal
   exists to perform. The directories such a write leaves behind are left behind
   on purpose - an added empty directory still verifies - so the re-probe, not a
   tidy tree, is what decides whether the heal worked.

**The ACL seal that used to be mechanism 2 is retired, deliberately** - no
`sealPythonInterpreterTrees` symbol exists in `src`. It could not be a
correctness mechanism: `ditto` carries an access-control entry but the ZIP
Squirrel stages does not, so a bundle that
arrives by in-app update is unsealed from the swap until something re-applies it,
and the writers in that window are pythons this app never starts. Re-applying it
at startup or from the update watchdog only narrows a race it cannot close. The
durable half is structural: no venv resolves its stdlib inside any `.app` at all
(`backend/managed-python.ts`), so there is no interpreter left in a bundle for a
cache write to land in, and mechanisms 1-4 above are defense in depth for the
processes that still run one.

**Do not reintroduce a seal built on `chmod`/mode bits.** One write bit on a
directory covers both creating an entry and unlinking one, so clearing it refuses
the write but also makes the app undeletable (`rm -rf` exits 1 with `Directory
not empty`, and emptying the Trash cannot reclaim the tree) and stops the app
healing its own bundle, because mechanism 4 repairs one by *unlinking* the `.pyc`
CPython added. Measured on a mode-sealed copy: `healable=false removed=0`. The
symptom of a regression in any of this is a `file added:` violation the heal can
no longer remove.

## Updates: the managed runtime, the inert seed, and the start-up repair

The interpreter is the one part of an install that an in-place update must not be
standing on. Three mechanisms make that true, and they are a set: the seed, the
managed runtime outside the bundle, and the bytecode guards described above.

**1. The bundle ships the interpreter as inert data, under a namespace of its own.**
The tree is `Contents/Resources/python-runtime-seed/<arch>` — one architecture per
artifact (`arm64` or `x64`, matching the `-<arch>.zip`/`-<arch>.dmg` filename, and
asserted against it), carrying the *complete* runtime (`bin/python3` and
`lib/python3.14/encodings`, not just the executable), no `.pyc` anywhere, no
absolute or escaping symlinks, no hardlinks or special files. `python-runtime-seed`
is a **namespace, not a name**: nothing may read or execute it in place, and the
point of the name is that an incumbent venv cannot reach it by accident between
ShipIt's swap and the candidate's first instruction.

**2. The runtime the app actually runs lives outside every bundle.** On first use the
app copies the seed into its own managed root under
`~/Library/Application Support/Local Operator/managed-python/`, hashes what it
copied, and builds its venv against that copy. Two properties come out of this: an
in-place update replaces a bundle that has no running interpreter under it, and the
runtime's identity is the **signed bytes** — `runtimeManifest`/`runtimeIdentity`
hash the tree with bytecode caches excluded, because a cache is derived data and
counting it once made every later comparison disagree with a tree that had not
changed. Nothing outside `managedPythonRoot` may be read, walked or removed, and
`outsideApp` refuses any managed path that resolves inside a `.app`.

**3. Nothing may reintroduce a legacy in-bundle interpreter.** `Contents/Resources/python`
and `Contents/Resources/python_aarch64` are the layout this repository shipped
*before* the split, and their existence in a new artifact is a release failure:
`privatePythonSeedCheck` (`scripts/python-artifact-layout.mjs`) refuses either name
in the packaged app, alongside the empty/aliased seed, the wrong-architecture seed
and an incomplete one. The app keeps the same two names in
`BUNDLED_PYTHON_DIRS` (`isPythonBytecodePath`, `src/main/update-install.ts`) even
though it no longer creates them, because a bundle being **replaced** may still be
the old layout and its stale bytecode has to stay healable. Why it matters: those
aliases are exactly what let an incumbent venv resolve into the new signed seed.

The single definition of all of this is `src/shared/bundled-runtime-layout.json`
(`seedNamespace`, `architectures`, `legacyResourceNames`, and the `version` /
`buildDate` / `tkVersion` the prune list's `{pyver}` / `{pyminor}` / `{tkver}`
tokens expand). The app, the packer and the release gate read that one file so
their lists cannot diverge — they did once, and a bundle built by the branch that
had moved the interpreter reported every bytecode violation as unhealable, which
is the reinstall refusal on exactly the install the heal exists to repair.

### The start-up repair

Every launch probes the installed bundle's code seal with `codesign` and repairs the
one break this project causes itself: a CPython bytecode cache written *into* the
sealed tree, which macOS reports as `file added:` and which the next in-place update
would refuse with `-67028 errSecCSBadBundleFormat`. `healPythonBytecode` deletes
exactly those files — never a `modified` violation, never a file outside the
interpreter's own directories — and a bundle broken any other way gets the reinstall
refusal with its remedy, because the alternative is a half-healed bundle the app
believes in. The probe, its single retry and the heal are shared with the
update-time pre-flight (`readBundleSeal`/`repairBundleSeal` in
`src/main/update-service.ts`): the pre-flight is the update policy on top of them,
and it must not grow a second copy of either. A probe that *could not run* is
retried and then allowed to proceed — "we could not ask" is not "the bundle is bad".

`docs/PYTHON_BUNDLING.md` predates this layout (it still describes
`resources/python` and a `pnpm setup-python-standalone` script that no longer
exists); this section and the files it names are authoritative for anything about
where the interpreter lives or how it is updated.

### A launch during a live install stands down

Squirrel's ShipIt asks whether any instance of the target app is running ONCE, as its
last check before it swaps the bundle, and abandons the install when one is (`App Still
Running Error`, `SQRLInstallerErrorDomain Code=-9`). So a launch that finds a LIVE
install does not open a window: `holdLaunchForLiveInstall`
(`src/main/update-service.ts`) reads the pending marker, asks launchd what the install's
job is doing, tells the user and quits - inside `whenReady`, before the menu, the backend
or a window exists. Measured on this machine against a packaged bundle by
`scripts/hold-lifetime-rig.mjs`: 0.79 s, 2.29 s and 2.48 s of process, exit 0, no window
and no `Update service initialized` line (QA measured 4.03 s and 5.98 s on a host at load
165-190, so quote the bound rather than the small number). The facts that decide it: 

- **A RUNNING job plus a current marker is an install in flight** (`isInstallInFlight`),
  and the launch is held. NOT a merely registered one, and this is the part that was
  wrong first: launchd keeps the job registered after the install ends - measured here,
  the app's job is still listed 72 minutes after a successful install with
  `state = not running`, and so are other applications' ShipIt jobs, indefinitely. Read
  as liveness, a registration turned the gate into "a marker younger than ~29 minutes",
  so the launch the watchdog made after a SUCCESSFUL update showed a banner and quit and
  every click for the next half hour did the same, with no way to open the app at all.
  `installJobState` separates `running` from `registered` (`launchctl list` carries the
  job's `"PID" = n;` field only while its program executes), and the same reading decides
  recovery: a marker the running version has REACHED is `succeeded` and a job that is not
  running is not an install, so the app opens, clears the marker, and - when the install
  really did fail - draws the "the last update didn't finish" panel a person goes looking
  for. A marker past `PENDING_INSTALL_LAUNCH_HOLD_SECONDS` opens too; the marker, the
  install's job and its staging tree are never touched by the hold.
- **The hold ends before the watchdog's hard bound** (`LAUNCH_HOLD_END_MARGIN_SECONDS`).
  That bound is where the relaunch watchdog deliberately starts the app into a live
  install rather than leave a user with no app; a hold that swallowed it would ensure a
  watchdog on its way out and repeat forever. The WATCHDOG still asks the registered
  question deliberately - its job is to keep the app from opening back into its own
  install, and a registration that outlives an install is the conservative direction - so
  the two readings differ by design, and `shipItJobLabel` says why.
- **The notice is bounded, the caller bounds it again, and the quit is bounded twice.**
  The app's own banner gets `LAUNCH_HOLD_NOTICE_DEADLINE_MS`, then the notice falls back
  to the channel the install's own messages use (`osascript`, the same one the relaunch
  watchdog notifies through) when the banner does not report itself shown, and the whole
  notice budget is also armed by the caller (`LAUNCH_HOLD_NOTICE_BUDGET_MS`) so a notice
  that wedges costs the message and never the quit; a quit that wedges is forced
  (`LAUNCH_HOLD_FORCE_QUIT_DEADLINE_MS`). The delivered channel is written to
  `update-service.log` before the quit, and `LOCAL_OPERATOR_NO_NOTIFICATIONS` silences it,
  because a rig that switches notifications off must not put a banner on the operator's
  screen. The relaunch promise holds here too, and it is stated only when
  `ensureRelaunchWatchdog` actually arranged one - the watchdog is ensured BEFORE the
  quit, which is the rule every other quit path follows.

`scripts/update-window-report.mjs` measures the closed window this is about (read-only,
with the baselines in its header, and it names a running installer's own `ps` facts), and
`scripts/sec-check.c` times the call the install blocks in:
`pnpm sec-check --via-launchd <path>` measures it from an ordinary process and as a job
submitted to launchd, and `--background` under `taskpolicy -b` - seconds against minutes
on identical content, with under a second of CPU. **What that difference IS, stated no
further than the measurement goes (review R1):** the same validation costs 0.25-3.85 s
from a shell (eight runs), 33.3 s when submitted as a launchd job on the same bundle in
the same minute, and 331-777 s under the background class, while the 11:59 install spent
4 min 27 s inside it at 4.3% of a core. Which part of that context costs the time -
launchd's scheduling, the Security framework's own worker threads, or this machine's
contention - is NOT established, and the installer's own job carries `nice = -1` with no
background process type, so an earlier "it is the scheduling class" reading does not
survive the machine. What IS established is that the cost belongs to the context, not to
this app's bundle: file count is refuted as the lever (a `ditto` of the full 1808-file
bundle produced 19-21 Gatekeeper scans; the same write with the Python seed removed, 269
files, produced 32 and 17). `scripts/hold-lifetime-rig.mjs` measures the launch side of
this against a packaged build with the machine's own launchd (`--job running|registered|
absent`), so the numbers above can be re-derived rather than quoted; it says so in its
header, including what it does NOT show (a headless run cannot prove a window's absence).

## Which pnpm may install and package

Every workflow that INSTALLS pnpm pins it to **10.29.2** (the `version:` input
on `pnpm/action-setup`) — `ci.yml`'s `changes` and `runtime-deps` are the two
jobs that install nothing at all, the first because the change-scope classifier
is node builtins plus two sibling files and must not go red for a dependency
reason (see *Change scope*), the second because its check reads `package.json`
and nothing else — and that pin is load-bearing rather than a preference:
**pnpm 10.29.3 through at least 10.34.x drops dependency edges from
`pnpm list --prod --json --depth Infinity`**, which is the command
electron-builder runs to decide what goes inside `app.asar`
(`app-builder-lib/out/node-module-collector/pnpmNodeModulesCollector.js`). The
packaged app then ships without a module it needs, and nothing about the build
looks wrong until it is launched.

Measured on this repository, one tree, only pnpm changed:

- **10.30.3**: the command reports the `debug` node reached through
  `electron-updater > builder-util-runtime` without its `ms` dependency - that
  node's `dependencies` map is empty, and the edge survives only on copies of
  `debug` the production closure does not reach - so the packager copies 43
  packages / 5.2 MB and the built app dies at load with `Cannot find module
  'ms'` (require stack `app.asar/node_modules/debug/src/common.js`).
- **10.29.2**: the same command reports that edge, the packager copies 96
  packages / 6.0 MB, and the app starts.

Upstream: pnpm/pnpm#10601, open at the time of writing, last known good 10.29.2.
CI's copy is whatever the workflows pin, but a local `pnpm build` followed by
`electron-builder` uses whatever pnpm is on `PATH`, and an affected one produces
the broken asar silently. So when packaging locally from a newer pnpm, put a good
one in front of the packaging step only:

```bash
npm install --prefix /tmp/pnpm-good pnpm@10.29.2
PATH=/tmp/pnpm-good/node_modules/.bin:$PATH CSC_IDENTITY_AUTO_DISCOVERY=false \
  pnpm exec electron-builder --dir --arm64
```

**The end-to-end check is the launch, not the build.** With a valid build env —
any `VITE_PUBLIC_POSTHOG_KEY` INCLUDING a blank one, which is now a supported
"no telemetry" rather than the crash it used to be (an empty key threw inside
`new PostHog(...)` at module load, before `app.whenReady()`, and surfaced as a
main-process error dialog rather than a log line; `src/main/telemetry-launch.ts`
constructs no client for it and `LOCAL_OPERATOR_UI_TELEMETRY=off` is the switch a
run uses; and the RENDERER is held to the same blank key —
`src/renderer/src/shared/config/telemetry.ts` resolves it against the key that
build inlined, so a blank-key build mounts no provider there either, which is the
half that used to answer differently from main) — the marker proves the closure
came through:

```bash
LOCAL_OPERATOR_UI_SMOKE_TEST=true "dist/mac-arm64/Local Operator.app/Contents/MacOS/Local Operator"
# expect: LOCAL_OPERATOR_UI_READY electron=35.5.1, exit 0
```

### Removing the pin

Three checks, in order of cost. All three must pass on the candidate version
before the `version:` inputs change:

```bash
# 1. Does this pnpm still hide dependency edges? Expect ["ms"]. An empty array
#    means the regression is still there and the pin stays.
pnpm list --prod --json --depth Infinity | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const t=JSON.parse(s)[0];const d=t.dependencies["electron-updater"].dependencies["builder-util-runtime"].dependencies["debug"];console.log(Object.keys(d.dependencies ?? {}))})'

# 2. Does the package it produces contain the whole runtime closure? Expect
#    "OK: every resolved production dependency is present".
pnpm exec electron-builder --dir --arm64   # with that pnpm on PATH, see above
node scripts/check-packaged-closure.mjs --dist dist

# 3. Does the packaged app start? Expect the marker line and exit 0.
LOCAL_OPERATOR_UI_SMOKE_TEST=true LOCAL_OPERATOR_UI_WINDOW_MODE=headless \
  "dist/mac-arm64/Local Operator.app/Contents/MacOS/Local Operator"
```

## Change scope

CI runs a consolidated 2-job Linux pass on every pull request (`CI Gate` +
`Bytecode Build Check`) plus a diff-scoped merge gate (`Merge gate (full suite)`
in `.github/workflows/full-suite.yml`), gated by `scripts/ci-scope.mjs` — the
SAME module `pnpm check-changed` runs locally, so the local gate and CI cannot
drift into two opinions.

What that means when you read a check list:

- **A skipped check is a CLAIM, not a pass.** The `Classify the change` step
  writes the diff base and its SHA, every changed path with the category it got,
  every flag with its reason and the resulting run/skip plan into that run's step
  summary, and into the job's own log. Read it before treating a green PR as
  evidence, and treat a skip you cannot justify as a finding.
- **The inert set is `docs/**` (minus `docs/evidence/**`) and root `*.md`.**
  `docs/evidence/**` is committed test INPUT — several `test:desktop` files read it
  at runtime — so it keeps the desktop suite. Anything unrecognised counts as live.
- **Some diffs run everything on purpose.** Any `.github/**` path (the gating
  itself), non-`pull_request` events, and every fail-open path: an unresolvable
  diff base or a failed `git diff` sets every flag true and prints a `::warning::`
  rather than guessing.
- **No gate can be skipped silently.** Every step reads `<flag> != 'false'` and
  never `== 'true'`, because an output that was never written is empty — so a
  classifier that died runs the checks rather than skipping them.
- **Path-scoped `release_contracts`:** the ~60s release/workflow contract suite
  (`test-publish-workflow.mjs`, `ci-scope.test.mjs`, `check-build-env.mjs`, etc.)
  runs only when `.github/**`, `package.json` (non-bump), lockfiles, build config,
  or release/CI scripts change (fail-open on unrecognised paths).
- **A version-only `package.json` bump runs only `version-bump-guard` and
  classification** in `ci.yml` (~20s, zero `pnpm install`) and skips unit/native
  work cleanly in `full-suite.yml` (~25s). See *PRs do not bump the version;
  merging is not releasing*.

`pnpm check-changed` is the local equivalent of the check set: it classifies
the index, the working tree and untracked files against the merge base with
`origin/main`, then runs the selected checks' own commands. It prints each check it
does not run locally and why (`audit` and hosted PR-head checks). A green
`pnpm check-changed` means "the gates CI will run on this diff passed", never
"everything passed".

## CI and test efficiency standards

GitHub runner minutes (especially macOS at 10x billing weight and a 5-slot
account-wide concurrency cap) and PR wall-clock time are a shared commons. Keep
both workflows and tests fast by construction:

### CI topology (Option 2B)

- **PR pushes (`.github/workflows/ci.yml`):** exactly **2 Linux jobs, 0 macOS
  jobs**:
  1. `CI Gate` (`ubuntu-latest`): single checkout + single
     `pnpm install --frozen-lockfile --ignore-scripts`, runs base-ref
     `ci-scope.mjs` + `version-bump-guard` (exits in ~20s with zero install on
     1-line release bumps and docs-only diffs), then runs scope-flagged `lint`,
     `lint:scripts`, `i18n-coverage`, `locale-activation`, `condense-parity`,
     `runtime-deps`, `evidence`, `audit`, `check-types`, path-scoped
     `release-contracts`, `guards`, and `browser-owner-finish`.
  2. `Bytecode Build Check` (`ubuntu-latest`, literal matrix-free required
     check): runs `LOCAL_OPERATOR_UI_MAIN_ONLY=true pnpm build` to compile only
     `out/main/index.jsc` (+ `preload`) without building the 7,600+ module
     renderer, and exits cleanly when `bytecode == 'false'`.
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
    `run-full-suite` opt-in label run the full 6-shard desktop suite.
- **Nightly backstop (`.github/workflows/full-suite.yml`, `schedule`):**
  - Checks whether `main`'s HEAD SHA already has a green `schedule` run;
    skips in ~15s if unchanged (`mode=unchanged`).
  - Otherwise runs the full 6-shard desktop suite + Linux-built shared renderer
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
  JSON per test file.** Avoid pulling all 81 locale catalogues through esbuild
  when testing ordinary UI components.

### Workflow authoring rules

- **Never add per-push macOS runners.** macOS runs belong in nightly
  `full-suite.yml`, `publish.yml`, or explicit opt-in `workflow_dispatch`.
- **Never add redundant `electron-vite build` steps.** Use
  `LOCAL_OPERATOR_UI_MAIN_ONLY=true` for bytecode / per-platform main passes and
  `LOCAL_OPERATOR_UI_RENDERER_ONLY=true` to compile the OS-independent renderer
  once on Ubuntu and share it across platforms.
- **Never check out the full ~490 MB tree for small scripts or cron sweeps.**
  Use `sparse-checkout` (with `fetch-depth: 1`) on cron, gate, and orchestration
  jobs, and pass `--ignore-scripts` to `pnpm install` whenever a job does not
  boot Electron.
- **Never add duplicate `push: main` full matrices.** Branch protection enforces
  required checks before merge with zero bypasses; use nightly SHA-deduped
  schedules for post-merge drift instead of re-running the entire matrix on every
  merge commit.
- **Batch combined releases instead of cutting single-PR releases every hour.**
  Each `publish.yml` run still spends macOS signing/notarization minutes across
  two architectures; widening combined release windows from ~60 min to ~4-8 h
  cuts release runner spend proportionally.

## The pre-push gate

`git push` runs `.githooks/pre-push`, a DELTA-SCOPED gate: it costs what the diff
costs, not what the tree costs. It is wired per clone by
`scripts/hooks-install.mjs` (run from `prepare`, and by hand as
`pnpm hooks:install`). `prepare` passes `--tolerate-failure`, because an install
must never be broken by a hook helper, and it says loudly what is not gated when it
cannot wire; `hooks:install` and `hooks:check` are the spellings that exit non-zero.
The config is written to the LOCAL scope explicitly, a `core.hooksPath` configured
elsewhere is named rather than replaced in silence, and `.git/hooks/` being disowned
by that setting is said out loud. Full detail and the wiring's failure modes:
`docs/hooks.md`.

- **Its subject is the ref being pushed, not `HEAD`.** Git writes the refs to the
  hook's stdin and that is what gets classified. **Anything that would make the legs
  read bytes other than the pushed ones is refused, loudly — not gated against
  something else**: a subject other
  than the checked-out `HEAD` (a foreign branch, a tag, or an ancestor whose files
  the worktree has since changed — an old violating commit pushed from a fixed
  worktree once reported a pass), a file a leg would read that has uncommitted
  edits, and a stdin that exists but cannot be read (no fallback to `HEAD`). The
  two positional arguments git appends (the remote's name and URL) are accepted,
  ignored **and named in the report**; a third is refused, and an unknown flag
  still is.
- **It runs three legs, and `scripts/ci-scope.mjs` decides whether each applies.**
  `scripts/` files this change touches go through the `lint:scripts` ratchet;
  changed `src/`/`bin/` files go through the same `biome` `pnpm lint` names, over
  those paths; the typecheck runs both projects in the order `pnpm check-types`
  uses, **serially**, because two concurrent `tsc` processes are what this host's
  memory budget cannot take. A prose-only diff, a committed-evidence-only diff and
  a version-only `package.json` bump run nothing at all.
- **CI remains the authority.** The build, the pack/launch, the audit and the
  runtime-dependency allowlist are NOT run here — none is delta-scoped — and the
  desktop suite runs in neither: only `full-suite.yml` on `main` runs it. The gate prints which jobs it is leaving to CI on every
  push, so a green push is never read as a green PR.
- **The types leg is the one that costs the tree**, because TypeScript has no
  per-file mode; it therefore runs only when the diff touches a TypeScript file.
- **Never `--no-verify`.** If a leg cannot run in your environment, run the
  equivalent legs BY HAND and record that in the PR. To bypass deliberately, use
  `PREPUSH_BYPASS="<reason>"`, which prints the reason on the push itself: the
  four disclosed bypasses this fleet produced in one night were all hooks that
  could not finish, and a silent skip and a pass are indistinguishable
  afterwards. It is not a per-leg skip — **it skips EVERY leg at once**, so the
  push is ungated end to end and the banner names each leg it dropped; record the
  equivalent runs for all of them beside the reason, not only for the one leg
  that could not run.
- **A fresh worktree is gated or refused, never silently ungated.** A worktree
  whose branch predates `.githooks/` fails the push and names both ways forward —
  because git skips a missing hook file without a word, which is exactly how a
  worktree pushed ungated while reporting no problem.

**Measurements: NOT RUN as of 2026-10-01** (the host was below the fleet's floor —
4.6 GiB free, swap 26.5 of 27.6 GB, load 28-37 — and heavy lanes were stopped). The
commands are:

```sh
# wall time and peak RSS for a representative change: one src/ file and one script
/usr/bin/time -l node scripts/pre-push-gate.mjs --since "$(git merge-base origin/main HEAD)"
# the whole hook, exactly as a push runs it
/usr/bin/time -l git push <a scratch remote> <branch>
```

What HAS been executed: `node --test --test-concurrency=1
scripts/pre-push-gate.test.mjs` against real scratch clones, the REAL tracked hook,
the REAL dispatcher and REAL `git push` runs: an inert push SUCCEEDING (the
regression for the revision whose launcher forwarded git's own arguments and
therefore refused every push), a violating change FAILING the push, a clean change
passing, the subject being the pushed ref rather than `HEAD`, a foreign ref and a
missing hook refused, a deletion carrying nothing to read, the disclosed bypass and
its empty-reason refusal, idempotent local wiring, a wiring failure not failing an
install, and the refusals for an unresolvable base and a missing tool. The fixtures
link this checkout's `node_modules`, so the `scripts/` lint leg runs the
repository's own biome; the `tsc` leg is out of reach there and rests on the
classifier's tests and CI.

### Condense parity fixture: conflicts and the pin

`scripts/fixtures/condense.parity.json` and its manifest are GENERATED, and
`desktop.sourceHash` pins only the bundle inputs that emit code (esbuild
`bytesInOutput > 0`), not every file the build reads. When a merge of `origin/main`
conflicts and the fixtures are the only unmerged paths, run
`node scripts/generate-condense-parity.mjs --resolve-merge`: it takes our side,
regenerates both from the merged tree, stages them and says to commit. It refuses
if anything else is unmerged. Never hand-edit either file; the generator header
explains the invariant and `scripts/condense-parity.test.mjs` enforces it.

## Releasing: one owner per window, and no version bumps inside feature PRs

**Releasing is a decision a person makes, separately from merging.** Merging
accumulates commits on `main`; a **release owner** then spends one version number
for the whole window, tags it, writes the Release notes by hand and publishes a
GitHub Release. That Release is what starts `.github/workflows/publish.yml`, which
validates the tag, holds the Release out of `/releases/latest`, publishes to npm,
builds and attaches every platform's installers and update metadata, dispatches the
signed-update verification and promotes the Release once its assets are complete —
with no manual step on the pipeline. So **merging is not releasing**: a merged PR
that has not been released yet is the normal state of `main`, not a problem to fix,
and a request to *implement* something is not a request to *release* it.

**What the macOS build signs and notarizes with.** Both `publish.yml` and
`signed-update-candidate.yml` sign with the Radient Inc. organization's Developer ID
Application identity (`MACOS_DEVID_APP_P12_BASE64` / `_PASSWORD`), embed its
Developer ID provisioning profile (`MACOS_APP_PROFILE_BASE64`) so the main
executable can carry the passkey keychain group, and notarize with an App Store
Connect API key (`APPLE_API_KEY_P8_BASE64`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`).
The team id did not change in the move off the individual account, so installed
apps' designated requirements still accept the new signature. The retired secrets
(`CSC_CONTENT`, `CSC_KEY_PASSWORD`, `APPLE_ID`, `APPLE_ID_PASSWORD`) stay for
rollback and nothing may read them (`scripts/mac-build-arch.test.mjs`). Renewal is
a pair: the certificate expires 2027-12-02, and a Developer ID profile embeds its
certificate, so a new p12 always ships with a NEW profile — the comment above
`publish.yml`'s staging step is the runbook. Never put the WebAuthn group on
`entitlementsInherit` (the 0.29.6 brick; `docs/design/browser-challenges-and-passkeys.md` §3.4).

That used to be the other way round, and the history is worth keeping because it
explains why the trigger is a *published Release* and nothing else. The deleted
`.github/workflows/auto-release.yml` derived a version from merged commit subjects,
landed the bump on `main`, tagged it and created the Release with `GITHUB_TOKEN`. A
Release created with that token starts no workflow run at all — GitHub's
anti-recursion rule — so the pipeline could only be reached through a
`repository_dispatch` carrying the tag, its commit and the release ID: three moving
parts around a version nobody chose, and both of that design's failures lived in the
dispatch (the node-id spelling documented at the top of `scripts/validate-release.mjs`,
and an empty derivation read downstream as "nothing to release"). A person creating
the Release removes the mechanism instead of maintaining it: a human-created Release
fires `release: published` directly, and the tag, its commit and its ID arrive in
that event's own payload.

### PRs do not bump the version; merging is not releasing

`package.json` stays at the **last released version** on every feature and fix
branch. A PR never touches it, and the reviewer round treats a version change
inside a feature PR as a finding.

**CI checks this**, in the `version-bump-guard` job of `ci.yml` behind `CI Gate`
(`.github/workflows/ci.yml`, `scripts/version-bump-guard.mjs`). A
pull request whose diff changes the `version` line fails unless its title starts
with `chore(release):`. Dependency and metadata edits to `package.json` are
unaffected — the guard reads the version line, not the file.

**On a release-bump PR that guard is the only check.** A version-only
`package.json` diff is classified as a release bump, so every scope-flagged job in
`ci.yml` is a deliberate skip and that pull request's whole PR-side evidence is
`Version Bump Guard` plus `Change Scope` behind `CI Gate` (see *Change
scope*). Do not read those green checks as a matrix: the review round on the
one-line diff is the rest of the assurance.

It makes the violation loud; it does not make it impossible. This repository's
`main` DOES configure required status checks - `Main Protection` (ruleset
`23841604`) requires the `Bytecode Build Check` and `CI Gate` contexts, measured
2026-11-08 with `gh api repos/<owner>/<repo>/rules/branches/main` - so a red
required check is mechanically fatal rather than merely loud, and
`Merge gate (full suite)` joins that list once it is bound (*The merge gate (full
suite)*). Required checks are not "nothing else is required" either: the same
ruleset carries a `pull_request` rule with
`required_approving_review_count: 1` (*Who may merge: two tiers*). Measured 2026-09-24 on the v0.30.24 bump PR #492: a merge
without `--admin` was refused with `is not mergeable: the base branch policy
prohibits the merge`, and it completed only through the owner's `always` bypass
actor with `--admin`, disclosed on the PR. Read a refusal for what it is — **a
refusal naming
the base branch policy is the missing approval, not the merge method and not CI**;
`allowed_merge_methods` on that rule is `[merge, squash, rebase]`, so the method
was never the obstacle. `--admin` is the sanctioned completion for the owner's own
reviewed PR, never a route around a red guard. Treat a failing
`version-bump-guard` as a stop signal rather than an obstacle to route around: the
job is the reviewer's missing memory, not a lock.

The guard fails the **mirror-image** case too: a PR titled
`chore(release): bump version to X.Y.Z` whose diff does not change the version.
That one is the more dangerous direction, because it ships the *previous*
release's code under a new number — the tag, the Release and the installers all
agree with each other about the wrong tree, so nothing looks wrong. It has
already happened: an owner amended the bump onto a detached HEAD, the branch ref
never followed the amend, `push --force-with-lease` reported success honestly
(nothing needed overwriting, so the lease was never violated), the retitle and
un-draft applied because PR metadata is independent of the ref, CI went green,
and the guard passed through its early exit. Four green signals on a broken
state, because each answered a question about a different object than the one
being released.

The job exists because prose was not enough. In the backend repository
(`local-operator`) the rule was already written and already told reviewers to
treat a bump as a finding, when two feature PRs each landed one and both review
rounds passed anyway: `main` then advertised a version that no tag, GitHub
Release or artifact had ever been built from, two numbers were consumed without
ever being published, and the next window had to skip them because a published
version cannot be reused. A rule that depends on every reviewer remembering to
look is a rule that fails on the day someone does not.

### The merge gate (full suite)

**The diff-scoped merge gate runs for a pull request EXACTLY ONCE, at the merge
gate, and a red gate blocks the merge.** Review rounds stay cheap: nothing here
runs the desktop test suite or macOS native scenes per push (*Targeted tests*
above). The trigger is a LABEL EVENT - `pull_request: [labeled]` in
`.github/workflows/full-suite.yml` - and the check carrying the verdict is
`Merge gate (full suite)`, reported by that workflow's `merge-gate` job from
the `changes`, `affected-tests`, `test`, `desktop-tests-result`,
`build-renderer-for-native`, and `native-proofs` results. Ordinary PRs execute
2-hop `affected-tests` on 1 Linux runner (0 macOS jobs); `BROAD` / `>210`-file /
`run-full-suite`-labelled PRs run the full 6-shard `test` + `desktop-tests-result`
suite; and nightly `schedule` runs on `main` (plus on-demand
`gh workflow run full-suite.yml --ref <branch> -f native_proofs=true`) run the
full 6-shard suite + macOS `native-proofs` + `npx` smoke.

**The procedure.** When the code, QA, design and UX rounds are clean and the head
is FINAL, run `pnpm merge-gate <n>` (`scripts/merge-gate.mjs`). It creates
`ready-to-merge` if the repository has never had one, removes and re-adds it - an
add on a label that is already present delivers NO event and starts nothing - and
prints the run URL plus how to follow it. Then read `Merge gate (full suite)`.
Do not run the desktop suite locally for this: locally it is not run at all, and
`check-changed` runs the guards in its place.

**A push after the gate ran strands the check on the OLD SHA**, so the new head
carries no `Merge gate (full suite)` and the pull request is blocked (GitHub shows
`Expected`). That is the intended block, not a dead end: run the ritual again on
the final head. Never retry a single job - the gate is the whole suite or it is
nothing.

**A green gate is a verdict about the PR head, not a promise about `main`.** The
gate certifies this pull request's head with the base as it stood when it ran
(`Main Protection` has `strict_required_status_checks_policy: false`, so the
branch is never forced up to date), and two individually-green pull requests can
still compose red on `main`. `main`'s own full-suite run after the merge is the
backstop for that - semantic conflicts between two green diffs are the one thing
this check cannot see.

**Why a label, and why no label CONDITION on the jobs.** GitHub counts a
`skipped` check as SATISFYING a required status check, and `pull_request:
[labeled]` fires for EVERY label. A suite job behind `if: contains(...
'ready-to-merge')` would therefore report `skipped` - a pass - on a run some
OTHER label started, and a red pull request would merge. So no job in that
workflow carries a label condition: any label on a pull request costs one full
run, and that is the accepted trade.

**Why not the merge queue.** `repository.mergeQueue` is null on this repository
and the `enableMergeQueue` mutation does not exist there - GitHub limits merge
queue to organisation-owned public repositories (or private organisation
repositories on Enterprise Cloud) and this one is owned by a user account.
Measured, not assumed: the label event is what replaces it.

**The one activation step is not a code change.** `Main Protection` requires the
`Bytecode Build Check` and `CI Gate` contexts today; `Merge gate (full suite)`
becomes mechanically blocking once it is added to that list (Settings -> Rules ->
`Main Protection`, or `gh api -X PUT` on `repos/<owner>/<repo>/rulesets/23841604`
with the ruleset's full body). Until it is bound the check still runs and still
reports, but nothing refuses the merge on it - so bind it before treating a red
gate as fatal.

### The PR owner merges; nobody queues for a number

**The owner of a PR merges it the moment its review rounds are clean and fresh
and CI is green** — no release queue, no waiting for a predecessor, no handing
the "next number" to whoever is behind you. (Exception: a manifest-touching PR
lands through the serialized fold window instead — see *A commit that moves
`src/` or `scripts/` costs every open branch one command*.)

**Green means the jobs that ran passed, so read the classification.** CI runs only
the jobs a diff can affect (see *Change scope*), which makes the `Change Scope`
job's step summary part of the merge decision rather than a curiosity: it names
the diff base, every changed path with its category, every flag with its reason and
every job as run or skipped. **A skipped job is a claim, not a pass** — the owner
justifies each skip before merging, and a skip they cannot justify is a finding.

**A pull request opened from a FORK cannot pass the two `NPX Sanity Check` legs,
and that is environmental rather than a finding.** The job's `Build and pack` step
reads four repository secrets — `secrets.GOOGLE_CLIENT_ID`,
`GOOGLE_CLIENT_SECRET`, `MICROSOFT_CLIENT_ID` and `MICROSOFT_TENANT_ID`, wired to
the `VITE_*` names `electron.vite.config.js` requires — and GitHub withholds
repository secrets from a `pull_request` run whose head is a fork, so the build
dies in `replaceBackendConfigPlugin` with `Error: VITE_GOOGLE_CLIENT_ID is not
set` before anything diff-specific runs. Measured on 2026-09-22: #449
(`SanaKetabchi/fix/mac-x64-bytecode-arch`, run 35776483172) failed both legs in
45 s and 1 m 13 s at that step while `Change Scope`, `Lint`, `Type Checking`,
`Desktop Tests`, `Runtime Dependencies`, `Security Audit` and `Version Bump Guard`
all passed; the same job passes on a same-repo branch (#451, run 35775784209,
both legs green). So **green means every job that can run on that head**, and
those two legs cannot run on a fork head — an outside contributor's PR is read on
the jobs that can run plus its agent rounds, which is exactly why "green" is not
a check-list length. This is **not** a licence to ignore a red job that *can* run:
those two legs are read normally on a same-repo branch, and every other job is read
normally wherever the head lives.

The failure this prevents is measured, not theoretical. The backend repository
used to have each PR bump its own patch. On 2026-09-05, with ten agent sessions
each holding a reserved patch number, `0.47.1` → `0.48.0` took close to five
hours of agents serialising behind one another — the tags land at 05:24, 05:58,
06:16, 06:50, 07:38, 08:27 and 10:08 UTC, each one a PR that could not merge
until its predecessor had released. Every rebase across another session's bump
was a version-file conflict, several were resolved into **dirty merge states**,
and two out-of-queue releases consumed numbers other sessions had been told were
theirs. None of that work needed a distinct version; it needed to land.

### Choosing the bump BY MATERIALITY, not by commit type

One bump covers the whole window, and its size is a judgement about what users
receive, argued per window rather than derived per commit:

- **patch** is the default, and it is the right answer for almost every window: a
  set of fixes, internal changes, performance work and small features that together
  make the app better without changing what it is.
- **minor** when a single PR in the window is a step-function capability in its own
  right — something a user would call a new thing the app can do, not more of what
  it already did. One such PR is enough; a window of many ordinary changes is not.
- **major** only for "a version considered a distinct product from its predecessor".
  Nothing in a commit history can assert that, so it is a human decision with a
  human sentence attached to it, and pre-1.0 it does not arise at all.

Two habits make this cheap. The **direction of the error** matters, and this
repository prefers under-calling: an under-called bump is corrected by the next
release, while an over-called minor permanently misreports how much changed. And
every PR carries its own claim in its body — `Release: <patch|minor> — <one-line
user impact>` — which is what the owner reads when collecting a window, and what
the Release notes quote verbatim. A PR without one contributes no sentence, which
the notes say rather than inventing one.

Commit *types* no longer choose anything: the machinery that read them is deleted,
and a `docs:`-only window can be released as a patch if a user-visible fix rode
along with it. Conventional types still describe the change, and the review round
still reads them; they simply stopped being a version.

### The window, and the release owner's procedure

A **window** is the PRs merged since the previous tag that land around the same
time — in practice, everything that merged before the owner starts cutting. The
owner picks **one** bump for all of it, and a PR that lands late rides the *next*
window rather than delaying this one: the owner never waits for an unready PR.

**One owner per window, and the lock on a window is the open claim PR, not a
message.** A `lop sessions` snapshot plus a `send` cannot be the lock: that state
goes stale in minutes here (the runtime swaps restarted sessions without
recording a stop), and two sessions that both look in the same minute each see
"nobody owns it" and both proceed — which is how the backend repository cut two
out-of-queue releases in one window. A pull request is observable to every session
through the forge, so the claim PR is the lock. In order:

1. **Look for the lock — list and match locally, never `--search`.**
   ```bash
   gh pr list --state open --limit 500 --json number,title,headRefName,createdAt \
     --jq '.[] | select((.headRefName | startswith("release-next") or startswith("release/claim")) or (.title | startswith("chore(release)")))'
   ```
   ANY line of output means the window has an owner — claim or bump PR alike: its
   body names the owning session's pid, so send that session your PR number, merge
   SHA and `Release:` line and let it aggregate. Do not start a second release.
   Why not a `--search`: the claim PR is a draft titled `chore(release): claim
   release window`, and a `--search` on `chore(release)` matches it only when the
   phrase is quoted exactly right — unquoted, GitHub reads the parentheses as
   syntax and returns nothing, which reads as "no owner" (measured 2026-11-14:
   `chore(release)` and `chore(release) in:title` returned nothing while claim PR
   #1908 was open). Sessions that searched titles nearly claimed the windows #1908
   and #1878 already held. The branch arm survives the claim→bump retitle; the
   title arm — a plain local string match in `--jq`, where parentheses are not
   syntax — catches release PRs pushed from other branch names (#1797
   `release-0529`, #1649 `release/hub-skill-adoption-window`). `--limit 500`
   because `gh pr list` stops at 30 by default and the core repo routinely has
   more than 30 open PRs.
2. **Take the lock by opening the claim PR** — the owner's *first* act, before
   collecting anything (step 0 of the procedure below). Its branch MUST start with
   `release-next`. It starts as one empty
   commit titled `chore(release): claim release window`, opened as a draft PR whose
   body names the owner's session pid from `lop sessions` and carries an empty
   checklist of the window's PRs; only then is it announced with `send` to the
   other live sessions — the message is what reaches a session not watching the
   forge, the PR is what that session can check afterwards, and it is the PR that
   is the lock. It becomes the bump once the version is decided: the same commit is
   amended and the same PR retitled, so the lock's number never changes.
3. **Tie-break by `createdAt`.** If two claim PRs are open, the earlier one owns
   the window; the author of the later one closes it, deletes its branch, and hands
   its contents to the earlier PR's owner.
4. **Adopt a dead owner.** An agent arriving cold cannot know how long a pid has
   been gone, so the clock is anchored on what the forge shows: if the owner pid is
   absent from `lop sessions` *now* **and** the lock PR's `updatedAt` and its last
   owner comment are both more than 15 minutes old, any agent may adopt the window
   — comment on the PR that it is taking over, put its own pid in the body, and
   continue from wherever the checklist stopped. Nothing is reset, so an owner
   still working keeps the PR current; silence is what makes a window adoptable.

Two things follow for everyone else. **If you merge while a window is open, send
the owner your PR number and merge SHA at merge time**, not when you next happen
to talk to them: a PR that merges after the owner starts cutting can ride *this*
window unlisted, because the tag names a SHA and everything reachable from it
ships — the backend shipped #731 that way, merged above the bump commit after the
owner had polled every peer, and absent from the notes. And the owner **re-derives
the window immediately before `gh release create`**, not once when claiming it,
because a window derived correctly at the start is stale by the time the tag is
cut.

Two owners at once produce two tags on two commits, and the second Release is the
one that ships the wrong tree.

```bash
# 0. A THROWAWAY worktree, never the working checkout — and the LOCK comes
#    first. The bump branch has to be cut somewhere, and cutting it in the root
#    checkout (`git switch -c release-next`) moves the owner's own branch onto the
#    release: the amendment in step 2 would then rewrite a commit on top of
#    whatever that checkout had staged or modified, so the tagged tree would be
#    whatever `git commit` happened to find rather than the one line the review
#    round read. Every mutating command below is `git -C "$WT"`, and the root
#    checkout's branch is never touched. The version is not known yet (the bump is
#    decided from the window in step 1), so the claim is ONE EMPTY commit on
#    `release-next`, opened as a DRAFT PR; step 2 amends that same commit into the
#    version change and retitles this same PR, so the lock's number never moves.
#    Push the branch and open the PR only after step 1 of *The window, and the
#    release owner's procedure* has found no open release-next*/release/claim*
#    or chore(release) PR (list-and-match lookup, never --search).
# In-repo and at a STABLE path, never mktemp -d: eight $TMPDIR release cuts were
# stranded after their releases. No `trap` and no `$$`: this recipe spans many
# separate shell invocations (claim, edit, review round, merge, publish), so an
# EXIT trap would fire after the first one and `$$` would differ in each.
# If the release aborts, run the step-5 removal below (clean tree only) first.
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

# 1. Collect the window and pick ONE bump by materiality (see above).
git log --first-parent --oneline v<PREV>..origin/main
gh pr list --state merged --limit 60 --json number,title,mergedAt,mergeCommit

#    BEFORE landing the bump, prove nothing already spent this version: the two
#    version entries must be identical. A moved version line means a merged PR
#    carried its own bump and consumed a number nobody published; a diff that
#    touches only other fields (`scripts`) is expected. This check is the whole of
#    that guarantee now.
git diff v<PREV>..origin/main -- package.json | grep '^[-+].*"version"'

# 2. The bump: amend that SAME commit and retitle the SAME PR — the lock must not
#    change number. package.json only, one line, independent review round on that
#    diff, then `gh pr ready` and green CI. Then merge it.
#    Green CI here is ONE guard plus the classifier: a version-only package.json
#    diff is a release bump, so every other job in ci.yml is a deliberate skip
#    (see *Change scope*). The one-line diff's review round is the rest.
#    The version line is written by this repository's own script rather than by
#    sed: `scripts/apply-release-bump.mjs` replaces that one line textually and
#    *refuses* — non-zero exit, `Bump refused: ...` — unless the result is
#    line-for-line identical to the input except for it, which is the property the
#    review round is checking and the one a re-serialised JSON does not preserve
#    (this file's two-space indentation and field order are its own, and
#    `JSON.parse` -> `JSON.stringify` keeps neither). Its
#    contract is CI-covered by `scripts/release-baseline.test.mjs`, wired into the
#    "Check release contracts" step of `.github/workflows/ci.yml`, so the check
#    that ran locally is the one CI keeps.
#    Name `--package` explicitly: its default is CWD-relative, so run from the root
#    checkout a bare `node "$WT/scripts/apply-release-bump.mjs"` rewrites the ROOT
#    checkout's package.json and leaves the worktree's alone (measured 2026-09-22).
node "$WT/scripts/apply-release-bump.mjs" --package "$WT/package.json" --version X.Y.Z

#    `-o package.json`, never `-am`: `--only` holds the amended commit to the one
#    file the review round read, where `-a` stages every modified tracked file in
#    the tree. Measured 2026-09-22: a two-line edit to an unrelated file rode into
#    the bump commit under `--amend -am` and was left out under
#    `--amend -o package.json`.
git -C "$WT" commit --amend -o package.json -m 'chore(release): bump version to X.Y.Z'
git -C "$WT" push --force-with-lease origin release-next
gh pr edit <claim-pr-number> --title 'chore(release): bump version to X.Y.Z'
gh pr ready <claim-pr-number>
MERGE_SHA=$(gh pr view <claim-pr-number> --json mergeCommit --jq .mergeCommit.oid)

# 2b. THE PIXEL SWEEP, before the tag - on a checkout that HAS the frames.
#     Frames are rig output in the ignored `docs/evidence-frames/` and are not
#     committed, so a fresh CI checkout has none: `ci.yml`'s `Evidence Structure`
#     job checks the tracked structure (no committed frames, the manifest and its
#     declarations, the proof artefacts) and CANNOT judge a pixel. The pixels are
#     checked HERE, and this is a MOVE from every-PR CI to release-time, not a
#     coverage claim.
#
#     THE FRAMES TREE IS NOT REGENERABLE FOR MOST SETS. `node
#     scripts/capture-evidence.mjs` regenerates only the story-covered sets -
#     111 STORIES prefixes against 230 declared sets - while 205 of the 230 sets
#     have a top-level directory outside that table (189 distinct directories,
#     4,319 frame containers): live-app captures, hand-taken PNG pairs and rigs
#     with no producer in `scripts/` (`schedules-page-before` 300 frames,
#     `right-slot-memory` 120, `sidebar-tags-v2-2` 46 including its 11 `.jpg`,
#     which the manifest counts in `unjudgedFrames`). A capture-only tree
#     therefore fails the sweep's arithmetic; dropping just `sidebar-tags-v2-2`
#     moves `unjudgedFrames.insideDeclaredSets` 803 -> 757.
#
#     SO THE TREE IS SEEDED ONCE, from a checkout that already carries the
#     frames: a pre-split checkout still has every frame at `docs/evidence/`
#     (`git rm --cached` leaves the files), and the split's own working tree has
#     them under `docs/evidence-frames/`. Copy that tree once (APFS clone: no new
#     bytes) into the release worktree. This is a ONE-TIME migration step, not
#     part of every release - a worktree that already holds the tree needs only
#     the sweep below.
cp -Rc <captured-checkout>/docs/evidence-frames "$WT/docs/evidence-frames"
cd "$WT" && node scripts/check-evidence.mjs
#    Record, in the release PR body and the Release notes' evidence section:
#      `tree under review: src=... scripts=...`
#      `Evidence holds: <n> frames are pictures of their own theme (worst ...)`
#    IF THE FRAMES TREE IS ABSENT OR EMPTY, THE SWEEP IS NOT PERFORMED: record
#    `pixel sweep: not performed (no frames tree)` and do NOT claim the release
#    was pixel-checked. `check-evidence.mjs` exits 1 and says which it found; that
#    refusal is the honest reading of "cannot check", not a verdict. The sweep
#    takes the machine-wide lease and exits 75 when another holds it - retry
#    rather than reading 75 as a verdict.

# 3. RE-DERIVE the window here, then tag and Release in ONE step on that SHA, notes
#    hand-written from the template. Anything merged since step 1 rides this tag —
#    the tag names a SHA and everything reachable from it ships — so this is the
#    moment the notes' PR list is composed, not when the window was claimed.
#    The range includes the release's own bump PR (it merged after the
#    predecessor tag) - exclude it by number: `## PRs` lists the window's
#    content PRs, as every release since v0.31.24 has done.
#    Scan the notes body for working markers before creating the Release
#    (`grep -inE '^# *draft|re-verify'`): v0.31.27 shipped a "# DRAFT" heading
#    and needed a post-publish edit (2026-10-01).
git log --first-parent --oneline v<PREV>..origin/main
cp .github/RELEASE_TEMPLATE.md /tmp/vX.Y.Z.md && $EDITOR /tmp/vX.Y.Z.md
gh release create vX.Y.Z --target "$MERGE_SHA" --prerelease \
  --title 'X.Y.Z: <theme>' --notes-file /tmp/vX.Y.Z.md

# 4. Confirm the pin and watch; nothing manual follows.
#    Peel it. `git ls-remote --tags origin vX.Y.Z` prints the TAG OBJECT when the
#    tag is annotated - v0.23.5 reads fc5ab4a90 there against a commit of
#    4043e95fd - so the unpeeled form reads as a mismatch on a tag that is
#    perfectly good, at the one moment the check exists for. `^{commit}` answers
#    for both spellings, and the forge is still the one answering it.
git fetch origin --tags
git rev-parse "vX.Y.Z^{commit}"   # must print $MERGE_SHA
gh run list --workflow=publish.yml --limit 3 && gh run watch <id>

# 5. Post the tag and the Release URL on every PR in the window, and send them to
#    each contributor still running — the PR comment is the record, the message is
#    what reaches someone who has already moved on. Then reclaim the throwaway
#    worktree: it is scratch, and a release must not leave one behind holding
#    `release-next`. A removal that REFUSES means something is still untracked or
#    modified inside it — read that before forcing, because it means the tree the
#    release came out of was not the one the review round read (the commit itself
#    was still `package.json` only, which `-o` guarantees).
git -C ~/local-operator-ui worktree remove "$WT"
```

**Why `--target` and not `git tag vX.Y.Z && git push --tags`.** A bare tag
publishes nothing — `publish.yml` triggers on the *Release* — and `gh release
create` against a pre-existing tag attaches the notes to whatever SHA that tag
already points at, which is how this repository once shipped the previous release's
code under a new number. `--target` creates the tag on exactly that commit, and
`scripts/validate-release.mjs` re-resolves it and pins it before anything is built.

**Always publish the Release as a pre-release.** `--prerelease` is the hold, not a
formality: `electron-updater` reads its feed from `/releases/latest`, which answers
with the newest non-prerelease Release whether or not it has assets, so a full
Release published before its installers exist points the feed at a Release with no
`latest*.yml` for the whole 25-35 minute build, the metadata request 404s, and every
running app filters that into "no updates available". Publishing it as a
pre-release means the previous, complete Release keeps answering until this one
can.

**The writeup is hand-written, and the pipeline enforces it.**
`scripts/release-state.mjs` refuses a Release whose body is empty or is GitHub's
generated draft (`## What's Changed`), and annotates one that carries neither a
`## What's New` heading (matched case-insensitively; every release here since
v0.23.0 spells it `## What's new`) nor a `Full Changelog` compare link. The refusal is
raised in the run's second job, and every job that can ship something names it as a
dependency — the npm publish and the three installers declare it directly
(`needs: [validate-release, open-release-window]`) and the promote,
`finalize-release`, reaches it transitively through the builds (`needs:
[validate-release, attach-to-release]`, and `attach-to-release` needs the three
builds) — so a refused writeup skips all of them rather than publishing to npm
beside them:
Actions never cancels a sibling for another job's failure, and a job gated on
`validate-release` alone would happily run next to a failing window. Recovery is
editing the Release body and re-running the failed run: the re-run replays the
Release event and the script re-reads the Release, so the corrected body passes. A
fix to the workflow's own code is *not* picked up that way. Never
`--generate-notes`, and never the web UI's "Generate release notes".
`.github/RELEASE_TEMPLATE.md` is the shape, and its header carries the rules.

**Repairing a Release** is a `workflow_dispatch` of `publish.yml` with
`release_tag` and `expected_source_sha`. It re-attaches assets for an older tag and
**never promotes** — `scripts/release-state.mjs` refuses a promotion on that path,
and that refusal is load-bearing: a repair must not move `latest` onto an old tag.
It is also not gated on the writeup, because an old Release's body is whatever it
shipped with.

**A negative npm read after a publish is not evidence that the publish failed.**
Measured 2026-09-24 releasing v0.30.24, ~20 minutes *after* the `Build and Publish
to NPM` job reported success — its own output carrying `+ local-operator-ui@0.30.24`
and a provenance statement in the sigstore transparency log —
`registry.npmjs.org` still answered `dist-tags.latest: 0.30.23` with no `0.30.24` in
`versions`, **404** on `/local-operator-ui/0.30.24` and **404** on the tarball
`/-/local-operator-ui-0.30.24.tgz`, while v0.30.23 read **200** on those same
endpoints and two mirrors agreed with the stale reading. The cause was the
registry's own record rather than the cache in front of it: `npm view
local-operator-ui time` dates `0.30.24` at **08:41:48Z**, 27m06s after the Release
event, against 6m54s-8m40s for the five versions before it (0.30.23 `05:41:16` on a
`05:32:36` Release, 0.30.22 `04:16:22` on `04:08:41`, 0.30.21 `00:35:02` on
`00:28:08`, 0.30.20 `22:01:58` on `21:54:14`, 0.30.19 `18:34:20` on `18:26:15`).
The edge was relaying that state, not inventing it: the packument answered
`cf-cache-status: HIT` with `age: 131` under `cache-control: public, max-age=300`,
so the copy the edge served had been fetched from npm 131 seconds earlier — fresh by
cache standards and stale in content. So **timestamp the read and vary the key**: a
different cache key shows only what some replica holds *now*, and it returns 404
just as willingly while the origin has nothing, which is why the two discriminating
reads here — a cache-buster on the tarball URL, and the
`Accept: application/vnd.npm.install-v1+json` packument, which is its own cache
entry — flipped only once npm's own record existed; that ordering is what npm's
`time` entry implies rather than something observed, since the reads carried no
timestamps. Read them as "the version is there now", never as "the publish worked
all along", and report an absence as an absence rather than as a failed publish.
**Give an absence a test before acting on it, and know which case you are in.** The
job's own `+ <pkg>@<version>` line and its provenance entry are the proof npm
*accepted* the publish; npm's `time` entry is the proof it *records* it. A `+` line
with no `time` entry is the case this paragraph is about — npm has the version and
has not recorded it yet, there is nothing to repair, and every cache key reports an
absence meanwhile. `time` present while `versions` still lags is a replication wait.
And the one shape that is a real miss is **neither signal, with the job finished**.
For either wait, use the **worst** lag measured here — 27m06s for
v0.30.24, against 6m54s-8m40s for the five versions before it — because a wait sized
on the ordinary case would have declared 0.30.24 missing for eighteen minutes while
npm was still recording it, which is the too-early repair this paragraph exists to
prevent.

**A `workflow_dispatch` repair cannot publish to npm, and that is by design.** The
npm steps are gated on the event rather than on the tag — `Ensure npm supports
trusted publishing`, `Install dependencies`, `Pack and assert the tarball ships no
V8 bytecode` and `Publish to npm` all carry
`if: github.event_name != 'workflow_dispatch'` (the last two also
`&& steps.check_version.outputs.published == 'false'`) — because a repair exists to
re-attach assets for an older tag whose npm version is already published, so npm is
the one channel it must skip. `Check if version already published` refuses out loud
on that path, and the refusal is an `exit 1`: `Manual repair requires the matching
npm version to already exist; refusing publish.` So a genuinely missing npm artifact
turns a repair run **red** at that step rather than being fixed quietly by it —
which is the honest outcome and the wrong tool either way. The tool for it is a
re-run of the release run for that tag, because a hand-published artifact would have
to reproduce what the job does: the pack step asserts the tarball ships no V8
bytecode and `npm publish <tarball>` publishes exactly those bytes, where a bare
`npm publish` rebuilds and ships an artifact nothing asserted.

**Attaching an asset is repairable by re-running the job, and the rule that makes
that true is about the asset, not about its name.** `scripts/upload-release.mjs`
streams each installer to the pinned release ID — never buffered whole, since the mac
dmg alone is 158 MB — with a per-attempt timeout and a bounded backoff retry on a
transient failure (a timeout, a reset connection, a 5xx), because a stall nothing
bounds is a job that hangs until the runner kills it. The one write the path makes to
the release's own records, the DELETE of an incomplete upload, carries its own
deadline for the same reason. The recoverability lives in how
what is already attached is reconciled, decided per artifact by name and size: an
absent name is uploaded; a complete asset at **our** byte count is skipped, so a
re-run over an intact release writes nothing at all; a complete asset at a
**different** byte count is refused, naming both sizes, because that is a genuine
collision with somebody else's asset; and an asset still in the `starter` state — the
record the upload endpoint creates when an upload *starts* — is deleted and
re-uploaded, because it is the wreckage of an attempt that never finished, not an
asset. **Never replace a complete asset; never treat a `starter` record as a
collision.** That last case is what cost three releases on 2026-09-16: after v0.26.5
published, a stalled POST of the 158 MB arm64 dmg left a `starter` record, and every
later attempt — a re-run, a repair dispatch — was refused over the name that record
held, so the release could not be repaired without hand-surgery on the API. A failure
reports the HTTP status and the endpoint's own message for the file that failed, and
calls something a collision only when the reconciliation really found one.

**What this deliberately gave up.** The deleted `scripts/derive-release.mjs` carried
`assertVersionSurface`, an assertion that `main`'s `package.json` version was itself
a released tag before any derivation ran — the check that caught a merged PR
carrying its own bump. There is no on-`main` guard left, because there is no
derivation to guard. What remains:

- **at PR level**, `version-bump-guard` still refuses a version change outside a
  `chore(release):` PR;
- **at release level**, `scripts/validate-release.mjs` still ties the tag, the
  `package.json` at that commit and the resolved SHA together, so a tag cannot name
  a tree whose version disagrees with it;
- **at window level**, the owner's
  `git diff <last-tag>..origin/main -- package.json | grep '^[-+].*"version"'` check
  above, which is now the only thing standing between a stray bump and a skipped
  release — run it every window, and read it against the right field. The stop is
  on the **version** entry: compare `git show <last-tag>:package.json | grep
  '"version"'` against `git show origin/main:package.json | grep '"version"'`, and
  stop only if those disagree. The `^[-+]` in the diff form is load-bearing rather
  than decoration: `git diff` prints an unchanged line as context when it falls
  inside a hunk, and `"version"` sits on line 3, so an unanchored grep cannot tell
  an unmoved version line from a moved one. A non-empty diff that touches only
  other fields is expected rather than alarming — a feature PR adding a `scripts`
  entry makes the diff non-empty most windows, and an owner who reads the diff's
  non-emptiness as the signal stalls a window that is perfectly legitimate.

### Invariants a future agent must not break

- **The artifact gate is the safety net that makes a release from a tag
  defensible, and it must not be weakened.** `build-macos` runs
  `pnpm verify-macos-artifacts` and `check-packaged-closure.mjs` before anything is
  attached, and `finalize-release` promotes a Release to `latest` only once its
  assets are attached and verified. A release that fails the gate stays a
  pre-release with no assets, out of `/releases/latest` — which is exactly what
  `v0.23.2` did, and it worked.
- **The tag goes on the bump commit, never on `main`'s head.** `validate-release.mjs`
  re-reads `package.json` at the tag and requires it to equal the tag's number;
  tagging the head publishes the previous release's code under a new number, and the
  tag, the Release, the installers and `package.json` all agree with each other about
  the wrong tree, so nothing looks wrong. Do not "simplify" that check away — it is
  the only thing tying four artifacts to one tree.
- **Never pre-create a bare tag** (`git tag vX.Y.Z && git push --tags`) and then
  build a Release from it, for the same reason plus one more: a bare tag publishes
  nothing at all, and `gh release create` against an existing tag attaches notes to
  whatever SHA that tag already points at. Let `gh release create --target` create
  the tag.
- **Always publish the Release as a pre-release**, and let `finalize-release`
  promote it. A full Release published before its assets exist is the outage above;
  the flag, not a person, is what holds the window open.
- **Derive the window from the commits, not from the commit shape** — plain
  `git log --first-parent --oneline <the newest released tag>..origin/main`, never
  `--merges`. GitHub's merge button produces a merge commit that `--merges` sees and
  its squash button produces a single-parent commit that `--merges` silently drops,
  so a wrong window is not empty, it is **partially listed**, and a partially
  correct window looks right.
- **A version bump on a feature branch is still a defect.** There is no longer a
  derivation to refuse over it, which makes it *easier* to miss rather than safer:
  `main` advertising a version nobody released is now caught by the owner's
  `git diff <last-tag>..origin/main -- package.json | grep '^[-+].*"version"'` check
  in the procedure above and by nothing else. A branch that ships its own bump
  consumes a number the next window has to skip, and the tag that finally lands
  carries code nobody reviewed under that number.
- **A `DIRTY` branch gets no CI at all, so a green head is not evidence on its
  own.** GitHub does not run workflows on a merge commit it cannot create: a PR with
  a conflict keeps the *older* green run and acquires no new one. Check
  `gh pr view <n> --json mergeStateStatus` (or `gh pr checks <n>`) before you rely
  on green, and re-check after any rebase. The same trap in a different costume is
  reviewing a SHA that is no longer the head.
- **A classified-inert head is the second way a green check list can mean little.**
  A diff that only touches prose deliberately runs `Change Scope` and
  `Version Bump Guard` and nothing else, so two green checks on such a PR are the
  whole of what CI has to say about it — not a matrix that happened to be short.
  Read the classification summary (see *Change scope*) before treating either
  shape as evidence.
- **Never force-push, and never merge on a red required job.** The `Main
  Protection` ruleset (ruleset `23841604`, attached 2026-09-22) requires the
  `Bytecode Build Check` and `CI Gate` contexts and carries `non_fast_forward`
  and the approval count (measured 2026-11-08 with `gh api
  repos/<owner>/<repo>/rules/branches/main`), so a red required check refuses the
  merge mechanically and `non_fast_forward` refuses a force-push the same way.
  `Merge gate (full suite)` is the merge gate's context once it is bound (*The
  merge gate (full suite)*). A green check list is still not proof on its own -
  read the classification, and the stale-head shot above.
- **Write access to `main` is release authority, and it is the widest control this
  repository has.** `main` is governed by the `Main Protection` ruleset —
  `gh api repos/<owner>/<repo>/rules/branches/main`, the check this file already
  prescribes, names it, ruleset `23841604` — and past its approval count stand
  **five** bypass actors rather than one: `RepositoryRole` id 5 with
  `bypass_mode: always`, which on a repository owned by a personal account is the
  owner alone, plus four user-scoped actors at `bypass_mode: pull_request` —
  `bbqben`, `olafagbemi`, `sherman-tsui` and `SanaKetabchi`. A bypass *entry* is
  not access: merging a pull request also needs write access, which the first three
  hold and `SanaKetabchi` does not until she accepts the invitation sent
  2026-09-22, and the mode means they may merge a pull request the count would
  otherwise refuse while still being unable to push to the branch at all (*Who may
  merge: two tiers*). What the
  Release trigger adds on top is a single, visible act between a merge and a shipped
  version: nothing reaches users until somebody creates a Release, and that Release,
  its notes and its tag are all attributable to whoever ran the command. Read every
  "who can reach the signing key" question against that boundary: the
  `signed-update-candidate` environment does not narrow it (*The release owner's
  procedure* says exactly what does).
- **A bump that lands without a Release leaves `main` advertising a version nobody
  published, and there is no automation left to notice.** Nothing refuses the next
  window any more; the owner's `git diff` check is the detection. Either finish the
  release —
  `gh release create vX.Y.Z --target <the orphaned bump commit> --prerelease --notes-file <notes>`
  — or drop the bump with `git revert <the bump commit>` and cut the version the
  window actually wants. Neither is something to leave unattended: a version that
  was bumped but never tagged is a number the next window has to skip.
- **The Linux AppImage must be built from the prepared toolset, and never edited
  post-build.** The update information AppImageUpdate reads lives in the AppImage
  runtime's `.upd_info` ELF section, and the only place it can be written is that
  runtime inside the toolset `build-linux` prepares
  (`scripts/appimage-update-info.mjs prepare-toolset`, wired to the build through
  `APPIMAGE_TOOLS_PATH`); electron-builder prepends it verbatim. Editing the
  finished AppImage instead — an in-place section write, an appimagetool repack —
  invalidates the embedded blockmap and/or `latest-linux.yml`, which
  electron-updater consumes, and the release ships metadata describing bytes nobody
  downloads. The `finalize` step is what turns that into a failed build instead of
  an un-updatable release, and the `dist/*.AppImage.zsync` upload glob is what
  carries the update channel to the release.

## Notes for Future Agents

- **Merging is not releasing, and implementing is not releasing.** Land the PR as
  soon as its review rounds are clean and fresh and CI is green (having read the
  run's classification summary — a skipped job is a claim, not a pass; see
  *Change scope*). Nothing is published by a merge. Do not bump the version on
  your branch —
  `version-bump-guard` fails that on a PR, and a bump that reaches `main` without a
  Release consumes a number the next window has to skip (there is no longer a
  derivation to refuse it; see *Invariants*).
- **A request to *implement* something is not a request to release it.** The
  default is to land the work, report the merged PR and stop. Cut a Release only
  when the developer asked for one, or when you are acting as the release owner for
  a window in which the work already landed — and when you do, follow *The window,
  and the release owner's procedure* literally, including the ownership claim.
- **Your release notes are hand-written, from the committed template.**
  `.github/RELEASE_TEMPLATE.md` is the shape; `scripts/release-state.mjs` refuses an
  empty body or GitHub's generated draft, so `--generate-notes` and the web UI's
  "Generate release notes" produce a release that will not build. Cover **every** PR
  in the window (`git log --first-parent --oneline <prev>..origin/main`), keep the
  compare link, and write `## What's New` as prose about what a user gets — the PR
  numbers and the `Release:` lines belong under `## PRs`.
- **Choose the bump by materiality, not by commit type**: one bump for the window,
  patch unless a single PR is a step-function capability in its own right. A PR body
  still carries `Release: <patch|minor> — <one-line impact>` as its argument for the
  window, and the notes quote that line verbatim for that PR; a PR without one
  contributes no impact sentence, which the notes say rather than inventing one.
- If there are unrelated uncommitted changes, do not discard them; proceed
  carefully and scope your commit.

## Who may merge: two tiers

**No path in `.github/CODEOWNERS` declares a code owner.** That file carried a `*`
line until 2026-09-16 that routed an automatic review request to `bbqben` on every
PR the moment it opened -- including the ones still churning through review rounds
-- and a matching pattern is the only thing that creates that request (GitHub has
no setting that keeps the map and drops the notification). It is now pattern-free,
which is deliberate: nothing is requested automatically when a PR opens, and the
owner set whose judgement stands in for the project's is recorded in that file's
comment instead.

**The `Main Protection` ruleset is attached, and the forge now enforces an approval
where it used to enforce nothing.** It is this repository's ruleset id `23841604`,
created 2026-09-22, configured for the default branch and mirroring the backend
repository's (`local-operator`, ruleset 3622629): a
`non_fast_forward` rule, plus a `pull_request` rule with
`required_approving_review_count: 1`, `require_code_owner_review: false`,
`required_review_thread_resolution: false`, `dismiss_stale_reviews_on_push:
false`, `require_last_push_approval: false`,
`require_extra_approval_for_unattributed_changes: true` (GitHub's *Require an
additional approval for unattributed Copilot pull requests* — scoped to a pull
request that **Copilot** opened under its own app identity, so an unattributed
Copilot PR needs two approvals and nothing here does) and
`allowed_merge_methods: [merge, squash, rebase]`. It carries **five** bypass
actors, not one. The first is `RepositoryRole` id 5 with `bypass_mode: always` —
and on a repository owned by a personal account **that role is the owner's
alone**: such a repository
has only two permission levels, owner and collaborator, and GitHub refuses `admin`
and `maintain` on one (`422 Cannot assign <user> permission of admin`), so that
`always` bypass belongs to `damianvtran` and to no collaborator (GitHub, *Permission levels
for a personal account repository*; the same page names the escape hatch —
transferring the repository to an organization is what would create those roles,
and what would permit team-scoped bypass actors). The other four are user-scoped
and deliberately narrower: `bbqben`, `olafagbemi`, `sherman-tsui` and
`SanaKetabchi`, each `bypass_mode: pull_request`, which GitHub grants *without*
allowing a direct push — the actor must open a pull request, so the trail survives
— which is not access: merging also needs write access of its own, and of these
four `SanaKetabchi` holds only the invitation sent 2026-09-22 until she accepts it
(the owner set, `.github/CODEOWNERS`). The four are where this paragraph went
stale, and it was right when it was written: the ruleset's own history shows one
bypass actor at its creation on 2026-09-22, two by 2026-09-24T11:27:14 and all
five by 2026-09-24T11:27:33, and this section was committed four minutes after
that creation — so the four user-scoped actors are a later ruleset edit, not a
review error. Confirm what is actually
enforced, rather than trusting this paragraph, with
`gh api repos/damianvtran/local-operator-ui/rules/branches/main` — that endpoint is
the state, and it returns the ruleset above today; this paragraph is the record,
the API is the truth — and never with the legacy `branches/main/protection`
endpoint: that one answers `404 Branch not protected` even for a branch a modern
ruleset *is* enforcing, so it is the wrong question. Before 2026-09-22 that
endpoint answered `[]` here — no ruleset existed — and the rules below were a
discipline with nothing mechanical behind them. The disciplines are unchanged,
and the settings above encode a deliberate two-tier policy; this section exists so
nobody "fixes" one half without understanding what the other half is for.

**Tier 1 — the PR is the owner's.** When the agent is **acting for the owner** —
the operator, running on their machine and under their account, which is the
normal case here — the standing agent review gate **is** the approval. A clean,
fresh, independent agent review round plus green CI is **sufficient to merge**;
the agent does not need to find a second human to click approve. That authorizes
the merge; it does not move the count. The round is recorded as a **comment**, and
a comment is an approving review to nobody: `required_approving_review_count`
moves only for an *approving review* from an account other than the author, so a
PR whose only "approval" is the agent round still reads `BLOCKED` with
`REVIEW_REQUIRED` and `reviews: []` while it is open — #511 and #513 are in that
state today — and the v0.30.31 bump PR #510 did too before it merged on
2026-09-25 by the owner's bypass with zero reviews. (Read those three fields on an
*open* PR: GitHub stops computing mergeability once one merges, and #510 reads
`UNKNOWN` there now.) On an
owner-authored PR that means the completion is `--admin`, because GitHub refuses
`422 Review Can not approve your own pull request` — no account here can approve
the pull request it opened, so the rule the reviewer would satisfy by clicking is
one they are forbidden from satisfying. #451 sat `BLOCKED`/`REVIEW_REQUIRED` for
exactly this reason. *How the forge records tier 1* below is the path and the
disclosure it requires. Green here is the
*classified* green: read the run's classification summary before treating the
check list as evidence, because a job this diff skipped appears there as a skip
rather than as a pass (*Change scope*).

**Tier 2 — the PR is anyone else's.** An outside contributor's PR needs **both**
an approving review **and** a clean agent review round. The approval is the
ruleset's `required_approving_review_count: 1` doing its job — it must come from a
collaborator other than the author, and with no code owners declared it is not
constrained to the owner set. **The four user-scoped bypass actors named above
are not a route around this tier**: they are the owner's own collaborators, and
an agent is forbidden from using `--admin` on a tier-2 PR (*Never use `--admin` on
a tier-2 PR* below), so an outsider's PR still needs the approval however it is
completed. The agent round is this file's standing gate.
Neither substitutes for the other, and this tier is why the review count must not
be lowered: at 0 an outsider could land on `main` with nobody having looked at it.

**How the forge records tier 1.** GitHub prohibits approving your own pull request
(`422 Review Can not approve your own pull request`), and every agent here pushes
as the owner's account, so an agent-authored PR the owner created can never be
*clicked* approved by the account that opened it. The ruleset anticipates exactly
this: its `always` bypass actor is the owner's own, so that bypass is the
**sanctioned** way the owner's reviewed PR completes, not a hole. Concretely, for
an agent acting for the owner with a clean
independent round and classified-green CI: try the normal merge first (a
collaborator may already have approved); if the ruleset refuses because nobody
else has approved, complete it with `--admin` **and disclose that on the PR** in
the terms below. Do not sit on finished, reviewed work waiting for a click that
may never come — and do not pretend the click happened.

This is a statement about *authority*, not about rigour. Every requirement still
holds in full: an **independent** reviewer subagent (never the agent that wrote
the code), rounds repeated until no blocker or major remains, review freshness
against the current head, QA evidence from the real running surface, and a
design/UX round for anything user-visible — which, in this repository, is most
changes. Merging is authorized by the review being genuinely clean, never by the
merger being entitled to it.

Three things this does not license:

- **Never approve your own work to satisfy the rule.** The author and the
  reviewer must be different agents. GitHub cannot tell them apart, because every
  agent here pushes as the same account — so this separation is a discipline the
  agents keep, not one the forge enforces.
- **`--admin` stays disclosed, always — and described accurately.** Whenever a
  merge is completed with `--admin`, say plainly on the PR — and in the release
  notes if it ships — that no human clicked approve, and that the merge completed
  on the agent-review path with the review round as its approval. Say **why** the
  bypass was needed: an account cannot approve its own pull request, so an
  agent-authored PR the owner opened cannot be clicked approved by whoever opened
  it. Do **not** describe it as "bypassing a broken control": the control is not
  broken (its review count is what guards tier 2), and that framing invites
  someone to remove it. A tag that implies a review it never had is the failure
  this section exists to prevent.
- **Never use `--admin` on a tier-2 PR.** An outside contributor's PR that lacks
  an approving review from a collaborator is not finished, however clean its agent
  round. The bypass is for completing the owner's own reviewed work, not for
  waving through someone else's.

An agent that is **not** acting for the owner prepares the PR, records the review
rounds, and hands it to the owner. The owner approves it as a human first — that
click is the tier-2 requirement and nothing else satisfies it — and only then
merges, or lets their own agent complete the merge.

**PRs are opened non-draft, and no reviewer is added unless the operator asks for
reviewers on that PR.** With no patterns in `.github/CODEOWNERS` there is nothing
to suppress with a draft flag, and a draft PR cannot be merged at all, so on an
ordinary PR the flag now only delays the merge — the one exception is the
release-claim lock PR, which opens as a draft for its own reason (*The window, and
the release owner's procedure*). A human review is a deliberate act when one is
wanted — `gh pr edit <n> --add-reviewer <handle>` (no leading `@`: gh <= 2.100
only strips it for `@me` and `@copilot`), preferring the owner set recorded in
`.github/CODEOWNERS`; verify a handle with
`gh api repos/damianvtran/local-operator-ui/collaborators`, since a handle without
write access is silently ignored by an approval rule. Tagging a person in a
*comment* is what says the PR is waiting on them, so neither is done casually.


### Desktop CI capacity partitions

Pull-request CI no longer runs these shards: `full-suite.yml`'s `test` job does,
on each `main` push and nightly (see *Targeted tests* under the commands). The
`test` job uses four deterministic file-count partitions of the desktop
inventory, which is DERIVED rather than listed: every `*.test.mjs` under
`scripts/` (recursively) minus the explained `EXEMPT` table in
`scripts/desktop-test-inventory.mjs` (`node scripts/desktop-test-inventory.mjs
list` prints it), plus that module's explicit `EXTERNAL_TESTS` registrations
preserving main's existing colocated desktop coverage. Adding a test file under
`scripts/` edits nothing shared; a suite that must not
run in the shared lanes (display-bound, its own CI step, too heavy) is exempted
in the PR that adds it, with its reason. The old literal `test:desktop` line was
rewritten by every PR that added a test, so any two conflicted - #1466 was
re-conflicted seven times in about five hours on 2026-10-31. Local
`pnpm test:desktop` still runs the whole inventory once through the existing
guarded runner. CI delegates each
partition to that same runner with the same concurrency, memory and lane caps;
four workers are extra capacity and per-shard memory headroom, not measured
runtime balancing, a hung-lane cure, or a memory-leak fix. The fourth shard was
added on 2026-10-30 because the 7.8 GB process-group budget sat inside the
run-to-run distribution of a three-shard lane at concurrency 3 — 7.9 GB (run
40992181176) and 8.2 GB (run 40996898976) on the same 205-file inventory, both dying
at `ok 1060` with zero failures — so each partition now carries ~25% fewer files.
The budget, the concurrency guard, the 50-minute cap and the cancellation policy
do not change. `scripts/desktop-test-shards.mjs` refuses a plan whose largest
shard would hold more than `SHARD_FILE_CEILING` (210 files), naming the shard,
its size, the ceiling, the runway at measured growth and those two runs, so
growth is answered with another lane instead of silently rebuilding a lane that
already died; the planner's own test is in `GUARD_TESTS`, so that ceiling fails
a pull request rather than waiting for a main run to find it.

210 is a PRECAUTION, not a measured threshold, and the comment beside it says
so in as many words: in both runs cited above the deal was 206 / 206 / 205,
both 206-file shards PASSED and only the 205-file lane died, and those deaths
ran under a 7.8 GB budget while `_BUDGET_FLOOR_MB` is 9728 MB (9.5 GB) today —
22% more headroom than the runs that failed had. An earlier version of that
comment claimed 199 was "the only measured passing lane" and 204 "the largest
value the evidence permits"; both were false. The ceiling's blind spot is
named rather than hidden: 207 through 210 have never been measured at all, and
the guard permits them — above a size that has already failed twice — so the
first evidence about that range will be a shard OOM. A lane at or above 200
warns on stderr without failing — every plan, every lane's log — which is
additive to the hard failure at ceiling + 1 and never a substitute for it.

The lane count lives only in `SHARD_COUNT`: `partition`, all four modes and
CI's matrix derive from it (`full-suite.yml` expands
`fromJSON(needs.changes.outputs.shards)`, emitted by the planner's `matrix`
mode), so a fifth lane is a one-line change and the planner's test fails if the
workflow ever lists lanes again — a matrix and a constant that disagree would
dispatch a partial suite and read green, which is why `run`/`receipt` reject an
index outside the count and `verify` demands exactly one receipt per lane. The
other lever, re-picking `SHARD_SALT`, is worth at most 2 files: a 20,000-salt
sweep over the 786-file inventory bottoms out at 197, the arithmetic floor
`ceil(786/4)`. Tag-dialog tests are owned by shard 0
only; the native QA bundle lives in `ci.yml`'s opt-in `qa-bundle` job
(`workflow_dispatch`).

The suite's aggregate is still **Desktop Tests** (`desktop-tests-result`), now
in `full-suite.yml`, where `report` reads it; it is no longer a per-push PR check,
though the merge gate runs it once per ready head (*The merge gate (full suite)*).
It consumes every same-head/checkout/inventory receipt, rejects missing,
failed or cancelled work, and reconstructs the disjoint complete file inventory.
An explicit false unit scope skips the workers/result; unknown classification or
failed workers cannot become a green aggregate. The result is a CI-only local
exclusion: locally the full desktop suite is not run at all, and
`check-changed` runs the guards (`pnpm test:guards`) in its place.
Queue demand rises by three runners and no completion-time guarantee is implied.
