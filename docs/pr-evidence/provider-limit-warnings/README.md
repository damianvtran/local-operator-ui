# PR #2568 — provider-limit warning copy: rendered before/after evidence

Reviewer: designer (lopdev) · anthropic/claude-opus-5-5 · captured 2026-12-19
Scope: a0c297cbeb34b37f73152beca06563e8fa348f18 (before, main) .. fbec257a0235d3146b387377742cbaa5060adf1e (after, PR head)

## Method (real renderer, synthetic data, read-only trees)
- Fixture: the PR's own `provider-limit-warning.stories.tsx` (6 stories), copied byte-for-byte except its three relative
  imports, which point at each tree's real `canonical-transcript`, `transcript-reducer` and `styles/index.css`
  (`stories-after/` diff against the PR file = empty after re-relativising; `stories-before/` is the same fixture on main).
  BEFORE renders main's code on the identical payloads (main ignores `provider_limit`).
- Storybook 8.6.12 per tree, booted through each tree's own `scripts/with-storybook.mjs` (process group reaped: both logs end
  `storybook teardown: pid gone, port … closed`), using each tree's own `.storybook/main.ts` + `preview.tsx` (theme/locale
  decorators) via a scratch config dir (`cfg-before/`, `cfg-after/`): stories narrowed to the one file, Vite root pinned to the
  tree, Vite + Storybook caches redirected to `cache/` (STORYBOOK_CACHE_PRUNE=off, CACHE_DIR=scratch). No file in either worktree
  changed (`git status --short` = 0 lines on both, HEADs unchanged); shared node_modules/.cache untouched (mtime Dec 18).
- Capture: `capture.mjs` — private headless Chrome over raw CDP (same launch shape as `scripts/capture-evidence.mjs`:
  `--headless=new`, `withMockKeychain`, throwaway profile, TZ pinned to America/New_York via `pinnedEvidenceEnv`),
  `iframe.html?id=chat-canonical-provider-limit-warnings--<story>&args=theme:<t>;locale:<l>`, animations/transitions frozen,
  DPR 2, CSS viewport 1024x330 and 420x330 (PNG 2048x660 / 840x660). DOM geometry, per-text line counts, clip/ellipsis,
  overflow, `dir`, computed contrast and button boxes recorded per frame in `frames/<side>/manifest.json`
  (`file` paths are relative to that `frames/<side>/` directory).
- Commands (from each tree root):
  `STORYBOOK_CACHE_PRUNE=off CACHE_DIR=$S/cache/sb-<side> STORYBOOK_DISABLE_TELEMETRY=1 WITH_STORYBOOK_BIN=$S/sb-<side>.sh node scripts/with-storybook.mjs --port <6567|6568> -- sh -c 'node $S/capture.mjs "$STORYBOOK_ORIGIN" <side> $S/frames/<side> <tree>'`
  (`sb-<side>.sh` = that tree's `node_modules/.bin/storybook "$@" -c $S/cfg-<side>`). Exit 0 both sides.
  `$S` is the designer's scratch capture root outside the repository; scratch `cfg-*`, `stories-*`, `capture.mjs`,
  `cache/` and logs are not committed to this pack (only `README.md`, `MANIFEST.tsv`, `frames/`, `sheets/`).

## Matrix
6 stories x 8 locales (en es fr hi ru ur vi zh-CN) x 2 widths, dark (localOperatorDark); plus githubLight for en/hi/ur.
132 frames per side, 264 total. SHA-256 per frame: `MANIFEST.tsv`. Contact sheets in `sheets/`.

## Network
Per side: every request went to the Storybook origin except exactly one `GET http://localhost:1111/health` per page (132/side,
identical before and after) — the shared `useConnectivityStatus`/`HealthApi` liveness probe, pre-existing. No remote origin, no
account, credit, balance, provider or billing endpoint was requested. Console errors: 0 both sides.

## English, 1024px (before → after)
| story | before | after |
|---|---|---|
| subscription-limit-with-reset | · deepseek/deepseek-chat | Your subscription limit has been reached. It resets in 59 minutes. |
| subscription-reset-elapsed | · deepseek/deepseek-chat | Your subscription limit has been reached. |
| deep-seek-balance | · deepseek/deepseek-chat | You've run out of credits on your DeepSeek account. |
| radient-balance | You're out of credits. If you haven't verified your email yet, verify it to claim free credits and start using Local Operator for free. | You're out of credits. If you haven't verified your email yet, verify it to claim free credits and start using Local Operator for free. |
| plain-throttle-fallback | · deepseek/deepseek-chat | Too many requests right now. Try again later. |
| legacy-uncertain-quota | The provider’s usage limit was reached. | You may have reached an account limit. Try again later. |

(Prose column = longest text node; definite states render as `Error:` label + sentence · provider object; uncertain quota renders
the heading sentence in the error colour, as main did.)

## Line count of the changed sentence, before→after, by locale (en es fr hi ru ur vi zh-CN)
| story | width | en | es | fr | hi | ru | ur | vi | zh-CN |
|---|---|---|---|---|---|---|---|---|---|
| subscription-limit-wit | 1024 | 1→1 | 1→1 | 1→1 | 1→1 | 1→1 | 1→1 | 1→1 | 1→1 |
| subscription-limit-wit | 420 | 1→2 | 1→2 | 1→2 | 1→2 | 1→2 | 1→2 | 1→2 | 1→1 |
| subscription-reset-ela | 1024 | 1→1 | 1→1 | 1→1 | 1→1 | 1→1 | 1→1 | 1→1 | 1→1 |
| subscription-reset-ela | 420 | 1→1 | 1→2 | 1→2 | 1→1 | 1→1 | 1→1 | 1→1 | 1→1 |
| deep-seek-balance | 1024 | 1→1 | 1→1 | 1→1 | 1→1 | 1→1 | 1→1 | 1→1 | 1→1 |
| deep-seek-balance | 420 | 1→2 | 1→2 | 1→2 | 1→1 | 1→2 | 1→2 | 1→1 | 1→1 |
| plain-throttle-fallbac | 1024 | 1→1 | 1→1 | 1→1 | 1→1 | 1→1 | 1→1 | 1→1 | 1→1 |
| plain-throttle-fallbac | 420 | 1→1 | 1→2 | 1→2 | 1→2 | 1→2 | 1→2 | 1→1 | 1→1 |
| legacy-uncertain-quota | 1024 | 1→1 | 1→1 | 1→1 | 1→1 | 1→1 | 1→1 | 1→1 | 1→1 |
| legacy-uncertain-quota | 420 | 1→2 | 1→2 | 1→2 | 1→2 | 1→2 | 1→2 | 1→1 | 1→1 |

## Measured gates (after, all 132 frames)
- Horizontal overflow: 0 (frame scrollWidth == clientWidth, document scrollWidth == viewport). Clipped/ellipsised text: 0.
  Off-viewport text: 0. Max 2 lines at 420px, 1 line at 1024px for every changed sentence.
- Vertical overflow only in `radient-balance` (22/22 frames before AND after: story frame is a fixed 280px; unchanged copy) —
  fixture artefact, pre-existing.
- `dir=rtl` on ur, `ltr` elsewhere (0 mismatches). Urdu reset clause reads `یہ حد 59 منٹ میں دوبارہ بحال ہو جائے گی۔`
  with the numeral in correct RTL position (sheets/ur-420-reset-crop.png, ur-1024-light-reset-crop.png); `{brand}` arrives
  FSI/PDI-isolated (`\u2068DeepSeek\u2069`).
- Contrast (WCAG, computed colour vs resolved background): min body text 4.94:1 (githubLight `Error:` red), provider object
  4.99:1 dark / 4.91:1 light (oklab converted), everything else 5.42–14.44:1. Buttons 32px tall (>= 24px desktop).
- Subscription reset-elapsed: sentence without reset clause in all 8 locales; reset-future: `in 59 minutes` localized via
  Intl relative time in all 8 locales.

## Sheets
- sheets/after-420-dark-def-states-all-locales.png sha256 d6714e9bf8d03d3e4848033f6d37b8f4371dca8e5e88ddc0a4fbd813692b9da4
- sheets/after-420-throttle-uncertain.png sha256 dd04f0ce22639f4be96cb6dbecf2813b7315e953ce54082d5685da627d4b51a9
- sheets/en-1024-dark-before-after.png sha256 79e6cd5e211cc1fb3660370932fadc23423229f248297dfef83c8bce61fec885
- sheets/ur-1024-light-reset-crop.png sha256 fc4172f820a802e5f76420d937c514a44cb7f1c36136fbd45219310a26345a9a
- sheets/ur-420-reset-crop.png sha256 18b43d98e1ddea70565fdaf438ca80f523ca4a7f21ba4345073dc2e4ea3898da
