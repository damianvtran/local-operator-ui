# Security findings on Team Bridge alert cards

A scanner alert (Vector CVE rollup, SonarQube, Sentry) can now carry a
`security` block beside `alert_meta`. When it is present the card shows how many
findings were reported, their severities, which repositories or services are
affected, and the scanner's raw metadata behind a closed disclosure. Every
string is plain text; a link prints its host and is drawn only for `https:` URLs
without credentials.

**The block has to be sent.** Nothing on this branch reads server data: the
frames below are synthetic fixtures, because the hub copy
(`agent-server` `feat/security-alert-block-c1a5`) is being built in parallel.
Until that ships, alerts without the block render exactly as they do today (see
*Before*).

## How the frames were taken

- Repository rig: `scripts/capture-evidence.mjs`, run from a scratch copy scoped
  to the `Team Bridge / Security alert cards` story file in `.storybook` (the
  story list and output directory are the only scoping changes). The committed
  `scripts/capture-evidence.mjs` is unchanged by this branch and has no entry
  for these stories; the scoped copy also added the two shutter assertions
  below. Plain `localOperatorDark` and `localOperatorLight` themes, pinned
  `America/New_York` frame timezone.
- Storybook 8.6.12 (`Team Bridge/Security alert cards`,
  `src/renderer/src/features/team-bridge/team-bridge-alert-security.stories.tsx`),
  no backend: the stories never make a network request (verified: the
  document's only requests are its own Storybook origin), and the rig was run
  with its `--allow-backend` opt-in for that reason.
- Fixtures are invented: `acme/*` repositories, `example.com` hosts and
  `CVE-2026-90xxx` / `GHSA-0000-0000-0000` ids. No real alert channel is copied.
- In that scoped copy, each frame held the shutter until (a) no descendant left
  the card box at that width and (b) no `<a>`/`<button>` inside the card was
  shorter than 24 px. Those two assertions live in the scoped copy, not in the
  committed repository script. `vector-cve-rollup-focus` is captured after real
  Tab presses stop on `Show raw metadata`, so the focus outline is the global
  outline.

## Frames

| Frame | Theme | Viewport / state | Notes |
| --- | --- | --- | --- |
| `yaml-message-today-dark.webp`, `yaml-message-today-light.webp` | dark, light | 820 × 1420, **before** | Today's plain Vector message: prose plus the fenced raw YAML block. Unchanged by this branch; alerts without the block are not touched. |
| `yaml-message-today-in-thread-dark.webp`, `yaml-message-today-in-thread-light.webp` | dark, light | 416 × 1400, **before**, thread pane | The same message inside the narrow thread pane. |
| `vector-cve-rollup-dark.webp`, `vector-cve-rollup-light.webp` | dark, light | 820 × 900 | CVE rollup: counts line (28 findings · 19 affected repositories · 2 actionable · 26 informational · 7 more not listed), severity badges Critical 1 / High 9 / Medium 14 / Low 4, top five actionable-then-worst repositories with at most three finding ids each, then `Show 5 informational repositories` (with the folded High badge) and `Show raw metadata`. |
| `vector-cve-rollup-expanded-dark.webp`, `vector-cve-rollup-expanded-light.webp` | dark, light | 820 × 1700, pressed | Same card after pressing `Show 1 more finding`, `Show 2 informational findings`, `Show 5 informational repositories` and `Show raw metadata`: hidden findings, informational rows and the raw JSON in its own sunken scroller. |
| `vector-cve-rollup-focus-dark.webp`, `vector-cve-rollup-focus-light.webp` | dark, light | 820 × 900, keyboard | Tab walk lands on `Show raw metadata` with the global focus outline; the disclosure's `aria-expanded` is false. |
| `sonar-qube-quality-gate-dark.webp`, `sonar-qube-quality-gate-light.webp` | dark, light | 820 × 820 | SonarQube: project target with linked finding rows (rule key, host, severity word, title) and a project link; `Show 2 more findings` because only three appear per row. |
| `sentry-errors-dark.webp`, `sentry-errors-light.webp` | dark, light | 820 × 760 | Sentry: two service targets, one severity-unknown finding, no severity badge on the target that has none, no raw metadata section (none was sent). |
| `resolved-dark.webp`, `resolved-light.webp` | dark, light | 820 × 900 | Resolved alert: the breakdown stays, the note says it was reported before resolution, severity badges and ink drop to the neutral resolved register, no actionable claim on rows. |
| `twenty-targets-fifty-findings-dark.webp`, `twenty-targets-fifty-findings-light.webp` | dark, light | 820 × 1100 | Hub caps: 20 targets, 50 findings. Five targets and three findings per row are shown; `Show 15 more repositories` and each `Show 1 more finding` are labelled. |
| `narrow-390-dark.webp`, `narrow-390-light.webp` | dark, light | 430 × 1000 (390 card) | Narrow channel column: counts wrap, long ids wrap rather than scroll, folds stack. |
| `thread-pane-416-dark.webp`, `thread-pane-416-light.webp` | dark, light | 416 × 1060 | The thread pane at its upper width bound. |
| `thread-pane-288-dark.webp`, `thread-pane-288-light.webp` | dark, light | 288 × 1240 | The thread pane at its lower width bound, with a long package name that wraps inside the column (no horizontal scroll). |
| `right-to-left-urdu-dark.webp`, `right-to-left-urdu-light.webp` | dark, light | 820 × 1500, `ur`, RTL | Document direction RTL, Urdu strings; finding ids and hosts stay LTR. |

## What these frames do not prove

- No live hub or production channel: the `alert_meta.security` wire was driven
  through the story fixtures, the schema parser and the model tests, not a
  server.
- Light/dark are the two brand palettes; the contrast floors are checked by
  `pnpm check-themes` (the card reuses existing `surface` / `sunken` /
  `hairline` / ink and semantic badge roles; no new colour role was added).
- The compact thread-pane note in the design sketch (designer follow-up) is not
  a separate density variant here: the same card is shown at 288–416 px and
  wraps.
