# AGENTS.md

Project-specific operating guidelines for AI coding agents working in `local-operator-ui`.

## Repository Context

- **Project / Stack:** `local-operator-ui` — Electron + React + TypeScript, **Tailwind v4 + shadcn** (migrating off MUI 6 + Emotion).
- **Branches & Releases:** Release branch `main`; version source of truth `package.json` (`version`); tag format `v<semver>` (e.g., `v0.12.8`); scripts managed via `pnpm`.

## General Project Guidelines

- Keep changes scoped to the task; never revert or overwrite unrelated user changes.
- Follow existing Biome/TS conventions, use small conventional commits, and run the narrowest relevant checks before finalizing.
- No emojis in code, comments, UI copy, or commit messages.
- Never steal the operator's window focus — every agent-driven launch names a window mode (see below).
- Keep claims current and honest: update comments/guarantees whenever constants move (e.g., chat column floor is `172px`); every pin must state *why*; never report a refusal or unknown as a pass; sweep before making an "all"/"anywhere" claim.

## Design and branding

**[Branding and design system](docs/branding.md)** is the design contract (read before visual changes; read §7 before touching agent output). See also the [workspace checklist](docs/AGENTS.md).

- **Name roles, never colours:** Use semantic tokens (`bg-surface`, `text-ink-muted`, `border-control`) — never hex values or `theme.palette.*` in ported files. Fifty-nine themes are user-selectable; only the two `localOperator*` palettes are the brand.
- **One palette source, two consumers:** Edit `shared/themes/palettes/*.ts`, then run `pnpm gen-themes`; never hand-edit `styles/themes.generated.css`. `pnpm check-themes` verifies freshness and contrast floors over component triples (ground + fill + border + ink) across all palettes and the four non-Standard contrast presets (`scripts/check-contrast-presets.mjs`: Soft, Gentle, Strong, High). **Adding a component with its own fill and border requires adding a row to `CONTROLS` in `src/shared/theme-engine/contract-tables.mjs`** (imported by `scripts/contrast-contract.mjs`).
- **Borders, states, motion & voice:**
  - `hairline` is for decorative rules; `border-control` is for control boundaries (3:1 contrast floor).
  - Disabled changes colour, never opacity. Focus uses `outline`, never `box-shadow` (clipped by `overflow: hidden` scroll containers).
  - Nothing lifts, scales, or translates on hover — hover is a colour step.
  - Pickers, dialogs, and floating cards follow [Floating panels](docs/branding.md#floating-panels) (borderless, subtle palette gradient, one `shadow-overlay`; in-flow cards get no shadow).
  - Attention counts use `AttentionBadge` (`shared/components/ui/attention-badge.tsx`); totals use subtle numerals.
  - Agent output hierarchy (§7): user questions are most prominent; internal reasoning is hidden by default; completed actions are one quiet line.
  - Write copy in sentence case (Shared inset sidebar group labels use uppercase CSS presentation only). Monospace is machine voice only.
- **Shared inset & Nested dock:**
  - Keep the [Nested dock](docs/branding.md#composer-the-nested-dock) outside the transcript scroller (activity above, shelf separate from editor, staged files inside editor, full previews in dialogs; no floating elevation or resting/focus frame; preserve Window glass).
  - Use one [Shared inset](docs/branding.md#shared-inset-for-primary-pages) at the route body boundary, preserving pane grounds, sticky bands, focus, and local scroll ownership. Settings and Agents keep their secondary rail edge-to-edge; Chat tabs and Browser tab/address rails stay outside their body frame; Team Bridge mounts its left rail in the shell. For chat, follow [Shared inset chat workspace](docs/branding.md#shared-inset-chat-workspace) and [evidence checks](docs/branding.md#shared-inset-evidence) (hidden captures do not prove native clicks or drag).
- **Edge-to-edge panels (`styles/index.css`):**
  - Apply `panel-flush` on full-height route roots and `panel-top-pad` on the **same element that paints the panel's ground** — titlebar clearance is internal padding, never a top margin or ungrounded wrapper. Full screen resolves `--chrome-strip-h` to `--chrome-fullscreen-top` (`8px`) via `data-chrome-fullscreen` with no transition (`scripts/chrome-fullscreen-inset.test.mjs`).
  - Separate full-height panels by ground value; use at most one `PanelEdge` seam (`panel-edge.tsx`, positioned 1px `hairline` at 75%), never `border-l`/`border-r` (see [edge-to-edge rail rules](docs/branding.md#edge-to-edge-rails-and-legacy-flush-panels)).
  - Translucent sticky headers must occlude scrolling rows; keep scrollbars in the gutter outside the content measure.
- **Critical trap — `cn()`:** Always route `className` through `cn` from `@shared/lib/utils`, which registers custom scales with `tailwind-merge`. Without it, a type step and an ink role in the same call collide and one is dropped silently.

## Internationalization: mandatory policy

**No new user-facing copy ships unkeyed, and no new feature ships in English only.** Read [`docs/I18N.md`](docs/I18N.md) for the contributor HOWTO and audit-evidence contract.

- **All UI copy goes through `t()`:** No hardcoded strings in JSX text, props, `aria-label`, `placeholder`, `title`, `alt`, toasts, dialogs, menus, or window copy. `src/i18n/` owns typed catalogues, ICU `t()`, and formatters; React bindings live in `src/renderer/src/shared/i18n/`. English is the bundled fallback; `registerCatalogue(locale, messages)` layers translations.
- **Manifest & coverage:** `i18n/languages.json` (shared byte-for-byte with core) is the authoritative list of `status: "supported"` languages — read it rather than inferring from directories. Every new or changed key must exist in every `supported` language. Adding a language requires a manifest row, style guide, mirrored `src/i18n/catalogues/<locale>/` namespaces, regenerated output, and audited ledger rows; removing a language is a product decision, never an autonomous cleanup.
- **Translation & audit workflow (efficiency rule):** Produce idiomatic translations (following the core glossary and each locale's style guide; preserving ICU syntax, plural/select arms, placeholders, and `<Trans>` tags; no manual bidi controls in RTL) and have a **different, independent** auditor agent review them. **For routine PR deltas (≤ ~30 new/changed keys), translate all supported locales in ONE single `i18n-translator` pass and audit all changed locales in ONE independent `i18n-auditor` pass — never fan out 7–14 parallel subagents for small PRs; reserve per-locale splits for bulk migrations (> ~50 keys) or onboarding a new language.**
- **Single owner of language:** The backend `language` setting owns locale selection (General Settings writes it via `settings.edit`; UI reads the resolved tag from `GET /v1/capabilities` when `features.i18n` is advertised; `auto` uses the backend OS-locale resolver). Pre-negotiation fallback is the last backend-confirmed cache (`src/renderer/src/shared/i18n/last-language.ts`), then `navigator.language`, then `en`. Never add a localStorage preference or production `setLocale()` override. Resolved-language changes invalidate cached queries via `refreshServerLocalizedQueries`.
- **Adding strings & generated files:** Put stable semantic `ui.<area>.<name>` keys in `src/i18n/catalogues/en/ui.<area>.json` (optional sibling `ui.<area>.context.json` for translator context), use ICU placeholders instead of string concatenation, run `node scripts/i18n/generate.mjs`, and commit `src/i18n/keys.gen.ts`. Never hand-edit generated files.
- **Gates:**
  - `pnpm check-i18n` runs generator freshness (`--check`), duplicate-key check, `scripts/i18n/check-strings.mjs`, ledger/context checks, added-string guard, and `scripts/i18n/check-coverage.mjs` (`i18n/coverage-allowance.json` is shrink-only; CI enforces it in `Language Coverage`). Run `pnpm check-i18n:clean-view` to verify against a clean `git archive HEAD`. `pnpm check-types` validates keys and ICU params at compile time.
  - Literal ratchet (`i18n/baseline.json`): every finding blocks (new files with literals fail unless captured via reviewed `node scripts/i18n/check-strings.mjs --init --force`; lower ceilings with `--update <paths>`; only exemptions are reasoned `i18n/allowlist.json` entries or `i18n: ignore` comments).

## Useful Commands

| Command | Purpose |
| --- | --- |
| `pnpm install` | Install dependencies (wires git hooks & evidence merge driver via `prepare`). |
| `pnpm dev` / `pnpm dev:headless` | Dev app (requires `.env` from `.env.template`); `:headless` disables window, notifications, telemetry. |
| `pnpm app:headless <electron args>` | Built app headless (NO `--` before args; carries notifications + telemetry kill switches). |
| `pnpm app:driver` | Drive built app headless via `scripts/renderer-driver.mjs` (see `docs/agent-driver.md`). |
| `pnpm lint` / `pnpm lint:fix` | Biome lint/fix over app sources (**omits `scripts/`**). |
| `pnpm lint:scripts` | Biome check over touched `scripts/` files vs `origin/main` (`scripts/check-scripts-lint.mjs`). |
| `pnpm check-types` / `pnpm build` | TypeScript typecheck / Electron production build. |
| `pnpm check-themes` / `pnpm gen-themes` | Theme freshness + contrast preset checks / regenerate `styles/themes.generated.css`. |
| `pnpm check-i18n` / `pnpm check-i18n:clean-view` | Full i18n policy gate / clean-HEAD verification. |
| `pnpm check-changed` | Local equivalent of CI `Change Scope` job selection (`scripts/ci-scope.mjs`). |
| `pnpm test:affected --run --evidence` | Targeted PR tests + tree-wide guards (`scripts/affected-tests.mjs`; guards only: `pnpm test:guards`). |
| `pnpm test:desktop` | Full desktop contract suite via `scripts/run-desktop-tests.mjs` (never bare `node --test`). |
| `pnpm merge-gate <pr-number>` | Cycles `ready-to-merge` label to trigger the single PR full-suite CI run. |
| `pnpm bundle-size` / `pnpm startup-closure` | Bundle size and startup closure checks. |
| `pnpm storybook` / `node scripts/with-storybook.mjs -- <cmd>` | Component gallery; **always use `with-storybook.mjs` in rigs/QA** (exports `STORYBOOK_ORIGIN`, reaps its process group). |
| `pnpm evidence:fold` (`:install` / `:check`) | Merge-resolve + re-derive + stage `docs/evidence/manifest.json` (`scripts/evidence-fold.mjs`). |
| `node scripts/check-evidence-structure.mjs` | Fast evidence structure gate (runs in CI and `check-changed`, decodes no pixels). |
| `pnpm check-evidence` | Full local pixel sweep (release step 5, not CI). |

**Key caveats & traps:**

- **Targeted tests vs full CI:** Never run the full `pnpm test:desktop` suite on a routine PR. Run `pnpm test:affected --run --evidence`, add missed callers/neighbours plus any exempt `pnpm test:*` it names, cover or explain every `UNREACHED`/`BROAD` path, and record output under the PR's `## Targeted test evidence`. The full suite runs once at merge (`pnpm merge-gate <n>`) and on `main`/nightly (`full-suite.yml`). After merging, watch `main`'s next full-suite run and fix forward or revert if your commit broke it.
- **Desktop test runner guards (`scripts/run-desktop-tests.mjs`):** Always invoke via `pnpm test:desktop` or `node scripts/run-desktop-tests.mjs <files>`, never bare `node --test`:
  - *Memory watchdog (`scripts/desktop-test-memory-guard.mjs` + `scripts/desktop-test-keeper.mjs`):* samples group `max(phys footprint, RSS)` every 2s against `max(9.5 GB, 25% RAM)` capped at 62.5% RAM; kills whole process group on breach (exit **137**). Override: `LOCAL_OPERATOR_UI_TEST_MEMORY_BUDGET_MB=<MB|off>`.
  - *Concurrency governor (`scripts/desktop-test-concurrency.mjs`):* caps local/agent sessions (`LOCAL_OPERATOR_AGENT_SHELL=1` enforces cap even when `CI=1`; dedicated CI keeps all cores). Override: `LOCAL_OPERATOR_UI_TEST_CONCURRENCY=N` or `--test-concurrency=N`. At ≤ `3,648 MB` available RAM, pressure mode drops to 2 workers (slower by design — read the concurrency line first).
  - *Drop `NODE_TEST_CONTEXT`:* any wrapper spawning `node --test` must unset `NODE_TEST_CONTEXT`, or nested Node skips all files and exits **0** (false green).
- **CI log truncation:** `gh run view --log` truncates large logs mid-suite. Always fetch complete raw logs via `gh api --allow-escape-sequences repos/<owner>/<repo>/actions/jobs/<id>/logs` (or the job's failure artifact) before diagnosing; a TAP log without `# pass`/`# fail` is unread, not a crash.
- **Evidence sweep, manifest folds & shallow clones:**
  - `pnpm check-evidence` takes one machine-wide `flock` lease at `/tmp/local-operator-ui-check-evidence.lock` (exit **75** = `DEFERRED` if busy; **never delete the lock file**). Contract tests: `node --test --test-concurrency=1 scripts/evidence-run-guard.test.mjs`.
  - `srcTree`/`scriptsTree` are retired; `docs/evidence/manifest.json` certifies counts, `unjudgedFrames` (across `FRAME_CONTAINERS`), and commit citations — never quote moving tree hashes in notes. Keep one manifest-touching fold in flight (`scripts/check-fold-keys.mjs`). Merge `origin/main` first, then run `pnpm evidence:fold` **before pushing** (merge-only driver; does not resolve rebase/cherry-pick/stash-pop).
  - Local and default CI checkouts are shallow, so `evidence-manifest.test.mjs` skips citation ancestry and local greens do **not** prove remote reachability. Verify citations with `git fetch --unshallow` or check `citationFailures`/`citationAncestryFailures` against `origin/<branch>` restricted to `refs/remotes/**` and `refs/tags/**`.
- **Storybook cache:** `.storybook/main.ts` prunes `node_modules/.cache/storybook` automatically (`scripts/storybook-cache-prune.mjs`; disable: `STORYBOOK_CACHE_PRUNE=off`; tune: `STORYBOOK_CACHE_MAX_AGE_HOURS`, `_MAX_ENTRIES`, `_MIN_KEEP_HOURS`).
- **Worktrees & `node_modules`:** Prefer `<repo>/.worktrees/<name>` with `ln -s ../../node_modules node_modules` — never `cp -Rc` a pnpm tree (hardlinks bloat disk). Because pnpm refuses symlinked `node_modules`, call `node_modules/.bin/<tool>` directly inside symlinked worktrees. Remove merged worktrees with `git worktree remove` (`~/local-operator/scripts/worktree_janitor.py --repo ~/local-operator-ui` lists stragglers).

## Running the app without taking the operator's focus

Every agent-driven launch must stay out of the operator's focus, notifications, Dock, keychain, and analytics.

- **Window modes** (`--window-mode=<mode>` or `LOCAL_OPERATOR_UI_WINDOW_MODE`; flag wins; size via `--window-size=WxH` or `LOCAL_OPERATOR_UI_WINDOW_SIZE`, 800x600 minimum floor):
  - `headless` *(default for all tests/QA/rigs)* — created at requested size, **never shown**, unfocusable, page unthrottled, no native banners, no macOS Dock tile, full-fidelity rendering (`visibilityState === "visible"`, live `rAF`, full-DPI `capturePage()`/`Page.captureScreenshot`).
  - `inactive` — shown via `showInactive()` (visible, never activated/focused); use only for human-watched runs, native dialogs, focus-dependent rendering/behaviour (`:focus`, carets, `document.hasFocus()`, `sessions.seen`, watch leases), or compositor vibrancy.
  - `normal` — raises and focuses (`show()`); **human launches only, never agent runs**.
- **Implicit `headless` vs staged `.app`:** Unpackaged non-TTY launches (macOS/Linux) and any launch passing `--user-data-dir` or `--remote-debugging-port` auto-resolve to `headless` and log `[window-mode] ...`. Staged `.app` bundles have `packaged === true` so non-TTY alone stays `normal` — always pass `--window-mode=headless` (or `inactive`) explicitly. Invalid mode strings warn and fall back to `normal`.
- **Safe launch shapes & arg traps:**
  ```bash
  # Built app headless over CDP — NO `--` before switches (Chromium stops parsing at `--`)
  pnpm app:headless --remote-debugging-port=9451 --user-data-dir="$SCRATCH/profile" --window-size=1380x900

  # Dev app headless (`electron-vite dev` drops Chromium argv switches; build first for scratch profile/size)
  pnpm dev:headless

  # Direct Electron spawn: ALWAYS pass an absolute app path (never switches alone) + both kill switches
  LOCAL_OPERATOR_NO_NOTIFICATIONS=1 LOCAL_OPERATOR_UI_TELEMETRY=off LOCAL_OPERATOR_UI_WINDOW_MODE=headless \
    /abs/path/to/electron /abs/path/to/repo/out/main/index.js --window-mode=headless --user-data-dir="$SCRATCH/profile"
  ```
- **Ban focus-stealing calls after launch:** Never call `window.focus()`, `Page.bringToFront`, or `Target.activateTarget` (enforced across `scripts/`, `bin/`, and `docs/evidence/*/harness/` by `scripts/window-mode.test.mjs`). Use element `.focus()` or CDP `Emulation.setFocusEmulationEnabled(true)`. All main-process raises funnel through `src/main/window-raise.ts` (`[window-raise]`); never trust `win.isFocused()` or `focusable: false` alone as non-activation proof.
- **Silence backend notifications & PostHog telemetry:**
  - `LOCAL_OPERATOR_NO_NOTIFICATIONS=1` (`scripts/notifications-off.mjs`, enforced by `scripts/notification-spawn-sites.test.mjs`): **presence-based** in backend `notify.py` (`0` still silences; use `env -u LOCAL_OPERATOR_NO_NOTIFICATIONS` to re-enable). Launch env outranks `.env`.
  - `LOCAL_OPERATOR_UI_TELEMETRY=off` (`scripts/telemetry-off.mjs`, enforced by `scripts/telemetry-spawn-sites.test.mjs` & `scripts/telemetry-launch.test.mjs`): disables both main `posthog-node` and renderer `posthog-js` via fail-closed `--lo-telemetry=on|off`. `off`/`0`/`false`/`no` and typos disable; launch env outranks `.env` (`pnpm app:headless` and `pnpm dev:headless` set both switches).
- **Lifecycle, Dock & teardown (`scripts/app-tree-teardown.mjs`):**
  - `headless` hides its macOS Dock tile, handles `SIGTERM`/`SIGINT`, and polls startup `ppid` every 2s (quitting after 2 misses with a 10s exit deadline; opt out with `LOCAL_OPERATOR_UI_HEADLESS_KEEP_ALIVE=1`; orphaned `ppid 1` launches are not watched).
  - Rigs booting the app must spawn the runtime binary directly (not the `node_modules/.bin/electron` shim) with `detached: true` and tear down on every exit/signal path via `scripts/app-tree-teardown.mjs` (signals `-pid` group, escalates to `SIGKILL` after 5s, backstops with exact-pid `--user-data-dir` match, fails closed). Never `pkill`.
- **Second-instance lock:** Single-instance locks are per `--user-data-dir`. A second launch forwards its requested mode: `headless` never creates/raises a window (parking up to 16 conversations when windowless or in-use); `inactive` never un-minimises; quitting refuses all window creation.
- **Scratch profile & Keychain traps:**
  - On macOS, `app.getPath("home")` ignores `$HOME`, so logs and `managed-python/dev` stay in the operator's Application Support unless overridden (`LOCAL_OPERATOR_LOG_DIR=<scratch>`; install scripts accept `LOCAL_OPERATOR_SUPPORT_PATH` / `LOCAL_OPERATOR_VENV_PATH`).
  - Route every Chrome-spawning rig through `withMockKeychain` in `scripts/chrome-keychain.mjs` (`--use-mock-keychain`, checked by `scripts/chrome-keychain.test.mjs`) and pass `--use-mock-keychain` on packaged runs under a scratch `HOME` so macOS never shows "Keychain Not Found".
- **Driving & capturing frames:**
  - Prefer `pnpm app:driver` (`scripts/renderer-driver.mjs`, `LOCAL_OPERATOR_UI_DEV_DRIVER=1`, contract in [`docs/agent-driver.md`](docs/agent-driver.md)), `webContents.capturePage()`, or CDP over ad-hoc rigs. Read actual CSS viewport from the page (chrome reservation varies across Electron versions).
  - Never use interactive or full-screen macOS `screencapture`. Any required visible (`inactive`) capture — including macOS vibrancy via `scripts/mac-proof-capture.mjs` ([`docs/mac-proof-capture.md`](docs/mac-proof-capture.md), `screencapture -x -o -l <windowid>`) — must run as **one self-contained launch → capture → exact-pid reap command** (never leave an `inactive` window open across steps).
  - Claim only the state captured: async stories hold `data-capture-pending` / fail on `data-capture-failed` (`holdShutter` / `HubHold`); timestamped captures use `scripts/evidence-tz.mjs` (`America/New_York`); scope re-shoots with `capture-evidence.mjs --only` (a bare sweep clears existing swept frames first).
- **Custom `BrowserWindow` probes:** Standalone Electron scripts inherit none of the app's guards — construct windows with `show: false`, measure via `isVisible()`/`getFocusedWindow()`/`capturePage()`, collapse multi-config checks to one launch (or announce count + use `showInactive()` + reap), and never sweep `show()`/`focus()` variants.
- **Packaged bundles & F2 fuses (`scripts/electron-fuse-policy.mjs`):**
  - `RunAsNode`, `NODE_OPTIONS`, `--inspect*`, and `ELECTRON_RENDERER_URL` are disabled in packaged builds — **`ELECTRON_RUN_AS_NODE=1 <packaged exe>` boots the entire app**. Smoke-probe packaged bundles with:
    `LOCAL_OPERATOR_LOG_DIR=<scratch>/logs <exe> --lo-launch-probe --user-data-dir=<scratch> --use-mock-keychain --window-mode=headless`
  - `app.asar` integrity verification aborts on edits. Tamper tests must ad-hoc re-sign a copy (`codesign --force --deep --sign -`) before tampering/launching — never launch a tampered Developer ID copy (triggers Gatekeeper UI); verify Developer ID signatures statically with `codesign --verify --deep --strict`.
- **Operator's browser & Storybook:** Always boot Storybook through `node scripts/with-storybook.mjs -- <cmd>` and open stories via the manager URL (never bare `iframe.html?id=...` top-level). Never hand URLs to `open` or run unattended state sweeps in the operator's browser (use private headless Chrome via `capture-evidence.mjs`/`click-proof.mjs` or `renderer-driver.mjs`); if a tab is looping, close it or stop its server immediately.

## The browser host's hidden views

Agent-opened tabs run in a hidden (`setVisible(false)`) `WebContentsView` sized to `BACKGROUND_VIEWPORT` (`1280x720`) so they never switch the user's active tab. Two geometry invariants apply (enforced by `scripts/browser-host.test.mjs`, proved end-to-end by `scripts/browser-host-proof.mjs` §5d `/hidden-viewport` and `--capture-ladder`):

- **Size before first hide:** In `src/main/browser/index.ts`, set bounds **before** calling `setVisible(false)`. Reversing the order makes `innerWidth`/`innerHeight`/`clientWidth`/`visualViewport` report `0x0`, collapsing viewport-measured poppers (e.g., Radix `--radix-select-content-available-height: 0`) and making `document.elementsFromPoint` (`hit_test`) return empty.
- **Captures never resize the page:** Call `Page.captureScreenshot` with `captureBeyondViewport: false` on every view. Using `true` + `clip` emulates the clip box as the viewport, firing `resize` and dismissing open popups (e.g., `radix-ui/react-select`) before subsequent DOM reads.

## The code-sealed bundle, and what may write in it

Four mechanisms keep CPython's `.pyc` bytecode cache out of a signed `.app` bundle; treat them as a set (`src/main/python-bytecode-cache.ts`, `src/main/update-install.ts`):

1. **Spawn environment (`withPythonBytecodeCache` + the three shipped install scripts):** every Python spawned by the app receives `PYTHONPYCACHEPREFIX` under app `userData` and `PYTHONDONTWRITEBYTECODE=1`. An operator's own `PYTHONPYCACHEPREFIX` is preserved only when absolute and outside every `.app`; relative or in-bundle values are replaced.
2. **In-venv guard (`ensureVenvBytecodeGuard`):** writes `sitecustomize.py` into the managed venv's `site-packages` so external pythons (shell/CLI/launchd/agent) and `-I`/`-E` children (e.g., the `-I -B` smoke check in `src/main/backend/managed-python.ts`) do not disturb the managed runtime's sha256 identity. Insufficient alone: `site.py` startup imports compile before `sitecustomize` runs.
3. **Zero shipped `.pyc`:** stripped at build (`scripts/setup-python-resource.sh`) and enforced at release (`scripts/verify-macos-artifacts.mjs`). A rewritten shipped `.pyc` triggers `codesign` `file modified:` (unhealable); shipping none ensures any in-tree `.pyc` is `file added:` and safe to unlink.
4. **In-place heal (`healPythonBytecode` in `src/main/update-install.ts`):** runs at startup and update pre-flight; unlinks only `codesign`-reported `file added:` `.pyc` files under `BUNDLED_PYTHON_DIRS` (deliberately no `__pycache__` segment filter, because `PYTHONPYCACHEPREFIX` mirrors absolute paths without it). Empty directories are left in place; re-probing `codesign` decides success. Any other violation keeps the reinstall refusal.

**Never seal with ACLs or `chmod`:** ACL sealing (`sealPythonInterpreterTrees`) is retired because Squirrel ZIP updates drop ACLs. Clearing directory write bits with `chmod` breaks bundle deletion (`rm -rf` / Trash fail) and prevents `healPythonBytecode` from unlinking `.pyc` files. Durability is structural: no venv resolves its stdlib inside any `.app`.

## Updates: the managed runtime, the inert seed, and the start-up repair

`src/shared/bundled-runtime-layout.json` is the single source of truth (`seedNamespace`, `architectures`, `legacyResourceNames`, and `version`/`buildDate`/`tkVersion` expanding `{pyver}`/`{pyminor}`/`{tkver}`) shared by the app, packager, and release gate. (`docs/PYTHON_BUNDLING.md` is obsolete.)

1. **Inert seed (`Contents/Resources/python-runtime-seed/<arch>`):** one arch per artifact (`arm64`/`x64`, asserted against filename), complete runtime (`bin/python3` + `lib/python3.14/encodings`), zero `.pyc`, no absolute/escaping symlinks, no hardlinks or special files. Never executed in place.
2. **Managed runtime outside every `.app`:** on first use, the app copies the seed to `~/Library/Application Support/Local Operator/managed-python/` (`src/main/backend/managed-python.ts`), hashes signed bytes excluding bytecode caches (`runtimeManifest`/`runtimeIdentity`), and builds its venv there. `outsideApp` refuses any path resolving inside a `.app`.
3. **No legacy in-bundle layouts:** `scripts/python-artifact-layout.mjs` (`privatePythonSeedCheck`) rejects `Contents/Resources/python`, `Contents/Resources/python_aarch64`, and empty/aliased/incomplete/wrong-arch seeds. `BUNDLED_PYTHON_DIRS` (`isPythonBytecodePath`) keeps the legacy names only so older bundles being replaced stay healable.

### Start-up repair and live-install stand-down

- **Shared seal probe/repair:** `readBundleSeal`/`repairBundleSeal` (`src/main/update-service.ts` — never duplicate) probe `codesign` on launch and pre-flight, heal only `file added:` `.pyc` under `BUNDLED_PYTHON_DIRS` (preventing `-67028 errSecCSBadBundleFormat`), and refuse other corruption. A probe that cannot execute retries once and proceeds.
- **Stand-down during live install (`holdLaunchForLiveInstall`):** ShipIt aborts with `SQRLInstallerErrorDomain Code=-9` if the app is running at swap time. Inside `whenReady` (before menu/backend/window), stand down and quit only when a current pending marker AND a **running** ShipIt job (`installJobState` checks `"PID" = n;` in `launchctl list`, `isInstallInFlight`) coexist — never merely `registered`, since launchd keeps ShipIt jobs registered indefinitely after completion.
- **Watchdog & bounded quit:** the watchdog deliberately checks `registered` (`shipItJobLabel`). The hold expires before the watchdog hard bound (`LAUNCH_HOLD_END_MARGIN_SECONDS`) and past `PENDING_INSTALL_LAUNCH_HOLD_SECONDS`. Notices fall back to `osascript` under bounded deadlines (`LAUNCH_HOLD_NOTICE_DEADLINE_MS`, `LAUNCH_HOLD_NOTICE_BUDGET_MS`, `LAUNCH_HOLD_FORCE_QUIT_DEADLINE_MS`), respect `LOCAL_OPERATOR_NO_NOTIFICATIONS`, and invoke `ensureRelaunchWatchdog` before quitting.
- **Diagnostics:** `scripts/update-window-report.mjs` (read-only window report), `pnpm sec-check --via-launchd <path>` / `--background` (`scripts/sec-check.c`), and `scripts/hold-lifetime-rig.mjs --job running|registered|absent`.

## Which pnpm may install and package

Every workflow that installs pnpm pins **10.29.2** (`pnpm/action-setup`; `ci.yml`'s `changes` and `runtime-deps` install nothing). `pnpm` 10.29.3–10.34.x+ (`pnpm/pnpm#10601`) drops transitive production edges from `pnpm list --prod --json --depth Infinity` (e.g., `electron-updater > builder-util-runtime > debug > ms`), causing `electron-builder` to silently pack an `app.asar` that crashes at launch (`Cannot find module 'ms'`).

When packaging locally with a newer `pnpm` on `PATH`, shadow only the packaging step:

```bash
npm install --prefix /tmp/pnpm-good pnpm@10.29.2
PATH=/tmp/pnpm-good/node_modules/.bin:$PATH CSC_IDENTITY_AUTO_DISCOVERY=false pnpm exec electron-builder --dir --arm64
```

All three checks must pass before removing the pin (or to verify a local package):
1. `pnpm list --prod --json --depth Infinity` retains `ms` under `electron-updater > builder-util-runtime > debug`.
2. `node scripts/check-packaged-closure.mjs --dist dist` reports every resolved production dependency present.
3. Smoke launch exits 0 with `LOCAL_OPERATOR_UI_READY` (blank `VITE_PUBLIC_POSTHOG_KEY` is valid no-telemetry in main `src/main/telemetry-launch.ts` and renderer `src/renderer/src/shared/config/telemetry.ts`; `LOCAL_OPERATOR_UI_TELEMETRY=off` disables at runtime):
   `LOCAL_OPERATOR_UI_SMOKE_TEST=true LOCAL_OPERATOR_UI_WINDOW_MODE=headless "dist/mac-arm64/Local Operator.app/Contents/MacOS/Local Operator"`

## Change scope

`scripts/ci-scope.mjs` gates both CI jobs and local `pnpm check-changed` (classifying index + working tree + untracked files against the `origin/main` merge base).

- **A skipped job is a claim, not a pass:** inspect `Change Scope`'s summary before trusting green CI. Inert paths are `docs/**` (excluding `docs/evidence/**`, which is live test input) and root `*.md`. Version-only `package.json` diffs skip all scoped `ci.yml` jobs (only `Change Scope` + `Version Bump Guard` run). `.github/**`, non-PR events, unrecognized paths, and classifier errors fail open (all flags true; jobs gate on `<flag> != 'false'`).
- **Local vs CI & exclusions:** `pnpm check-changed` runs `pnpm test:guards` (never the full desktop suite) and `node scripts/check-evidence-structure.mjs` (structural only; pixel sweep is release-time). Local exclusions printed on run: `browser-owner-finish`, `bytecode-build-macos`, `qa-bundle`, `audit`, and `npx-sanity-check` (manual: `pnpm pack` + `node scripts/npx-smoke-test.mjs <tarball>`).
- **rc 75 deferral:** exit code `75` means DEFERRED (machine-wide lease busy), not failure — `ci-scope` exits 0, names deferred commands, and withholds the "all selected gates passed" claim; retry before treating as cover.
- **Targeted PR tests vs merge gate:** use `pnpm test:affected --run --evidence` during review. The full desktop suite (derived by `scripts/desktop-test-inventory.mjs` from `scripts/**/*.test.mjs` minus `EXEMPT` + `EXTERNAL_TESTS`; inspect via `node scripts/desktop-test-inventory.mjs list`; sharded by `scripts/desktop-test-shards.mjs` `SHARD_COUNT` with `SHARD_FILE_CEILING=210`, tag-dialog tests on shard 0) and macOS native proofs run once on the final head via `pnpm merge-gate <n>` (`scripts/merge-gate.mjs` cycles `ready-to-merge` → `full-suite.yml` `Merge gate (full suite)`; jobs have no label condition because GitHub treats `skipped` as passing; any later push strands the check and requires re-running). On-demand QA native proofs: `gh workflow run full-suite.yml --ref <branch> -f native_proofs=true`.

## The pre-push gate

`.githooks/pre-push` (`scripts/pre-push-gate.mjs`) is wired per clone by `pnpm hooks:install` (`scripts/hooks-install.mjs`; `prepare` passes `--tolerate-failure`; check with `pnpm hooks:check`; dry-run `node scripts/pre-push-gate.mjs --since "$(git merge-base origin/main HEAD)"`; full detail in `docs/hooks.md`).

- **Subject & legs:** classifies pushed refs from git's stdin (refuses foreign refs, dirty files a leg reads, unreadable stdin, or worktrees predating `.githooks/`). Runs delta `lint:scripts`, changed-file `biome`, and serial `pnpm check-types` (only when TS files change); prose-only, evidence-only, and version-only diffs run nothing. Build, pack, audit, runtime-deps, and the full suite stay in CI.
- **Never `--no-verify`:** if blocked locally, run equivalent legs manually and use `PREPUSH_BYPASS="<reason>"` (skips **all** legs; disclose every dropped leg and manual substitute on the PR).
- **Condense parity conflicts:** `scripts/fixtures/condense.parity.json` and its manifest are generated (`scripts/condense-parity.test.mjs`). Never hand-edit; if they are the only merge conflicts against `origin/main`, run `node scripts/generate-condense-parity.mjs --resolve-merge`.

## Releasing: one owner per window, and no version bumps inside feature PRs

**Merging is not releasing.** Merges accumulate on `main`; a release owner spends one version per window and creates a pre-release GitHub Release, which triggers `.github/workflows/publish.yml` to validate the tag, publish to npm, build/attach installers and update metadata, run signed-update verification, and promote to `latest`.

- **Version bump guard:** feature/fix PRs never touch `package.json` `version`. `scripts/version-bump-guard.mjs` (`CI Gate`) fails both a version change without a `chore(release):` title and a `chore(release):` PR whose diff does not change `version`. A 1-line `chore(release):` bump PR is mechanical — gated by `Version Bump Guard` + `Change Scope` (`CI Gate`) and release invariants without multi-agent review ceremonies.
- **Bump by materiality (not commit type):** default `patch` (prefer under-calling); `minor` only when a single PR adds a step-function capability; `major` is a human decision. Every PR body includes `Release: <patch|minor> — <one-line user impact>`.
- **Signing, notarization & packaging invariants:**
  - `publish.yml` and `signed-update-candidate.yml` sign with Radient Inc. Developer ID Application (`MACOS_DEVID_APP_P12_BASE64` / `_PASSWORD`), embed `MACOS_APP_PROFILE_BASE64` (renew p12 + profile as a pair; cert expires `2027-12-02`), and notarize via App Store Connect API key (`APPLE_API_KEY_P8_BASE64`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`). Retired secrets (`CSC_CONTENT`, `CSC_KEY_PASSWORD`, `APPLE_ID`, `APPLE_ID_PASSWORD`) must never be read (`scripts/mac-build-arch.test.mjs`). Never add the WebAuthn keychain group to `entitlementsInherit`.
  - Never weaken the artifact gate: `build-macos` runs `pnpm verify-macos-artifacts` and `scripts/check-packaged-closure.mjs` before upload; `finalize-release` promotes to `latest` only once all assets verify.
  - Linux AppImage `.upd_info` ELF section is written only during toolset prep (`scripts/appimage-update-info.mjs prepare-toolset`, `APPIMAGE_TOOLS_PATH`); never edit post-build (invalidates blockmap/`latest-linux.yml`), and keep uploading `dist/*.AppImage.zsync`.

### Release owner procedure

1. **Check the window lock** (list + `--jq`, never `--search` — parentheses break GitHub search):
   ```bash
   gh pr list --state open --limit 500 --json number,title,headRefName,createdAt \
     --jq '.[] | select((.headRefName | startswith("release-next") or startswith("release/claim")) or (.title | startswith("chore(release)")))'
   ```
   Any output means an owner holds the window (send them your PR/SHA/`Release:` line). Tie-break two claims by earliest `createdAt`; adopt an abandoned lock only if owner pid is gone from `lop sessions` and the PR's `updatedAt` + last owner comment are >15 min old.
2. **Claim the lock in a dedicated in-repo worktree** (stable path, never `$TMPDIR`, never root checkout):
   ```bash
   WT=~/local-operator-ui/.worktrees/release-next
   git fetch origin --tags && git worktree add "$WT" origin/main && git -C "$WT" switch -c release-next
   git -C "$WT" commit --allow-empty -m 'chore(release): claim release window'
   git -C "$WT" push -u origin release-next
   gh pr create --draft --base main --head release-next --assignee damianvtran \
     --title 'chore(release): claim release window' --body 'Owner session pid: <pid>. Window checklist:'
   ```
3. **Collect the window and check version surface** (use `--first-parent`, never `--merges` which drops squashes; anchor `^[-+]`):
   ```bash
   git log --first-parent --oneline v<PREV>..origin/main
   git diff v<PREV>..origin/main -- package.json | grep '^[-+].*"version"'  # must be empty
   ```
4. **Apply 1-line bump, amend the same commit/PR, and merge** (pass `--package "$WT/package.json"` and `-o package.json`, never `-am`):
   ```bash
   node "$WT/scripts/apply-release-bump.mjs" --package "$WT/package.json" --version X.Y.Z
   git -C "$WT" commit --amend -o package.json -m 'chore(release): bump version to X.Y.Z'
   git -C "$WT" push --force-with-lease origin release-next
   gh pr edit <pr> --title 'chore(release): bump version to X.Y.Z' && gh pr ready <pr>
   # merge once CI Gate passes, then capture:
   MERGE_SHA=$(gh pr view <pr> --json mergeCommit --jq .mergeCommit.oid)
   ```
5. **Run the release-time pixel sweep on a captured checkout:** CI's `Evidence Structure` cannot judge pixels because `docs/evidence-frames/` is gitignored and `scripts/capture-evidence.mjs` only builds regenerated frames for story-covered sets (most declared sets are live/hand captures). Seed once via APFS clone from a captured checkout and run:
   ```bash
   cp -Rc <captured-checkout>/docs/evidence-frames "$WT/docs/evidence-frames"
   (cd "$WT" && node scripts/check-evidence.mjs)
   ```
   Record the `tree under review:` and `Evidence holds:` lines in the PR body and Release notes. If frames are absent/empty, record `pixel sweep: not performed (no frames tree)` (never claim coverage). Exit 75 = machine lease busy → retry.
6. **Re-derive window, hand-write notes from template, and create pre-release** (always `--target "$MERGE_SHA"` and `--prerelease`; never pre-create a bare `git tag`, never `--generate-notes`):
   ```bash
   git log --first-parent --oneline v<PREV>..origin/main  # exclude bump PR from ## PRs
   cp .github/RELEASE_TEMPLATE.md /tmp/vX.Y.Z.md && $EDITOR /tmp/vX.Y.Z.md
   grep -inE '^# *draft|re-verify' /tmp/vX.Y.Z.md        # must match nothing
   gh release create vX.Y.Z --target "$MERGE_SHA" --prerelease --title 'X.Y.Z: <theme>' --notes-file /tmp/vX.Y.Z.md
   ```
   `scripts/release-state.mjs` refuses empty or GitHub-generated (`## What's Changed`) bodies; edit the Release body and re-run `publish.yml` to recover.
7. **Confirm peeled tag pin, watch pipeline, announce, and remove worktree:**
   ```bash
   git fetch origin --tags && git rev-parse "vX.Y.Z^{commit}"  # must equal $MERGE_SHA
   gh run list --workflow=publish.yml --limit 3 && gh run watch <id>
   git -C ~/local-operator-ui worktree remove "$WT"
   ```
   Post the tag and Release URL on every PR in the window.

- **Repairs & edge cases:** `workflow_dispatch` on `publish.yml` (`release_tag`, `expected_source_sha`) repairs assets via `scripts/upload-release.mjs` (skips exact-size complete assets, deletes stalled `starter` records, refuses size collisions), never promotes, and refuses npm publish (re-run the original Release run if npm genuinely missed). Verify both job log `+ local-operator-ui@X.Y.Z` + provenance and `npm view local-operator-ui time` before treating a 404 as a failed publish (registry lag can exceed 25 min). Never leave an orphaned bump on `main`: either cut `gh release create vX.Y.Z --target <bump-sha> --prerelease` or `git revert <bump-sha>` (`scripts/validate-release.mjs` ties tag, SHA, and `package.json` version together).

## Review, merging, and notes

- **Two merge tiers (`Main Protection` ruleset `23841604`):** inspect live rules via `gh api repos/damianvtran/local-operator-ui/rules/branches/main` (never legacy `/protection`). Enforces `non_fast_forward`, `Bytecode Build Check`, `CI Gate` (plus `Merge gate (full suite)` once bound), and 1 approving review. Always confirm `gh pr view <n> --json mergeStateStatus` is not `DIRTY` (conflicted PRs run no new CI) and justify `Change Scope` skips.
  - **Tier 1 (owner's PR, acting for `damianvtran`):** clean, fresh independent agent review + classified-green CI is sufficient. Try normal merge first; if refused solely for missing approval (GitHub forbids self-approval), complete with `gh pr merge --admin` and **disclose plainly** on the PR (and release notes if shipped) that agent review served as approval because the owner cannot approve their own PR. Never `--admin` past a red required check.
  - **Tier 2 (outside contributor / non-owner PR):** requires **both** a collaborator's GitHub approval and a clean agent review. **Never use `--admin` on a Tier-2 PR.** (Fork PRs fail `NPX Sanity Check` because `VITE_*` secrets are withheld; evaluate runnable checks + agent review.)
- **No human reviewers or `@`-tags:** `.github/CODEOWNERS` is intentionally pattern-free. Open ordinary PRs **non-draft** (only the release-claim lock opens as draft). Add **no** reviewers and `@`-tag **nobody** in `damianvtran/local-operator-ui` unless explicitly asked on that PR (when asked: `gh pr edit <n> --add-reviewer <handle>` without `@`; verify write access via `gh api repos/damianvtran/local-operator-ui/collaborators`).
- **Focused 2-wave review rhythm:** author and reviewer must be distinct agents (never self-approve).
  - **Wave 1:** run consolidated `reviewer` (code diff + real-path QA) and, when user-visible surfaces or flows change, consolidated `designer` (visual craft + end-to-end UX) concurrently on one pushed head. Batch all Wave 1 findings and CI fixes into **one** remediation commit and **one** reply disposing each finding.
  - **Wave 2:** verify only the remediation delta and direct regressions, re-running only streams whose surface moved; defer remaining minors/nits. **Clean rounds are terminal** — never post an empty "no findings" remediation reply.
  - Mechanical 1-line `chore(release):` bump PRs rely on CI + release invariants without multi-agent review ceremonies.
- **Working hygiene:** implementing is not releasing (land the PR and stop unless a release was requested); do not discard unrelated uncommitted changes; scope every commit strictly.
