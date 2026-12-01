# Design & UX review — round 2 — reader composer (PR #2204)

Reviewer: designer (anthropic/claude-fable-5-1)
Worktree: `~/local-operator-ui/.worktrees/subagent-composer` @ 4d85359388c
Scope: 1f1fda279e8..4d85359388c (remediation be2746ca667 + i18n audit + parity re-pin, rebased onto main @ 30582cd039c)
Retest: D1 D2 D3 D4 (+ M1 visual: operator row); regressions: equal-weight geometry, locale fit

## How the frames were taken

Same rig as round 1: `with-storybook.mjs --port 6031` (pid/pgid 24845, isolated `HOME`),
harness `browser` (desktop app's hidden 1280×720 view, 2× device pixels), bare
`iframe.html?id=…&args=theme:<id>;locale:<tag>` canvases. `capture-evidence.mjs`
still refuses while the operator's `lop serve :1111` is live (not this review's to stop).
Storybook reaped by exact pgid (`storybook teardown: pid gone, port 6031 closed`).
Frames pushed to the orphan branch `evidence/pr-2204` @ `ba130454cbc` (`round-2/`,
PNG-only, additive; `PREPUSH_BYPASS` stated — no product tree for the gate).
Console: 0 errors (2 pre-existing React Router future-flag warnings).

| Frame (`round-2/`) | Story / state |
|---|---|
| `design-reader-composer-localOperatorDark.png` | `reader-composer`, live child, operator row "You", band collapsed |
| `design-reader-composer-localOperatorLight.png` | same, light, typed draft |
| `design-stop-tooltip-localOperatorDark.png` | Stop hovered: "Pause this subagent (resumable)" |
| `design-send-tooltip-localOperatorDark.png` | typed draft, Send hovered: "Send while the subagent works (Enter steers its current turn)" |
| `design-model-picker-localOperatorDark.png` | model chip's card, start-aligned inside the pane |
| `design-split-localOperatorDark.png` | `reader-composer-split`, 640 px pane |
| `design-send-tooltip-fr-localOperatorDark.png` | `locale:fr`, Send hovered (longest LTR hint family) |
| `design-send-tooltip-ur-localOperatorLight.png` | `locale:ur`, RTL mirror, Send hovered |

## Measured (browser `styles` / `query` / `hit_test`, contrast computed from the read-back colours)

- **D1** Stop `aria-label="Stop"`, tooltip "Pause this subagent (resumable)"; `[data-child-composer] button[aria-keyshortcuts]` → 0 matches.
  Send (typed) tooltip "Send while the subagent works (Enter steers its current turn)" — no Esc clause. Resume story: Send tooltip "Send message".
- **D2** `[data-child-composer] .composer-dock-shelf` → `display:none`, rect 0×0 (live, resume, split; dark and light). No ring, nothing to click.
  Child wrapper 420×157.8 (was 184.8 with the band); form 90 px (textarea 34 + controls row).
- **D3** Pane 816–1236 (420). Chip left 865; card (`dialog`, position:fixed) 865–1153 × 455–614 (288 wide), 83 px inside the seam at the right, 49 px inside at the left. Round 1: 715–1003 (101 px over the parent transcript).
- **D4** Note (default `steer`): "Messages go to this subagent, not to the parent. Enter steers its current turn." `childLiveNoteKey` test pins `queue`/`both` keys; `busyDefault` is not a story arg, so those two were verified by the unit test + catalogue text, not a frame.
- **M1** Operator row: `bg-message-surface` bubble 329.8×63.4 at 890–1220 (right-aligned, `max-w-[85%]`, r16), caption "You" `text-meta text-ink-muted` 21×17.4 below right. Dark: text 13.0:1 on bubble, bubble vs pane 1.06:1. Light: text 16.05:1, bubble vs pane 1.02:1 (same token as the parent's own user bubble on canvas, 1.13:1 — pre-existing).
- **Equal weight** (`chat-composer-placement--run-details-open` vs child, same `MessageInput`): textarea 14 px / 21.7 px line-height, `padding 6px 8px`, 34 px tall — both; attach/mic/send 32×32 r6, send r-full accent (22,19,14 on 90,213,132 = 9.96:1) — both; chip `h-6 px-1.5 text-meta` 12 px — both; order attach → model → mic → send — both. Parent form 227 px (its dock shelf with readings is shown); child form 90 px (shelf collapsed by D2) — the delta is the withheld band, not the composer.
  Split story: pane 596–1236 (640 = floor(1280/2)), form 640×90, textarea 614×34, shelf `display:none`.
- **Locales** (all 8 catalogues): `stop_hint` 13–56 chars, `steer_hint_*` 24–103 chars, `note_live*` 33–108 chars. Tooltip is `max-w-64 whitespace:normal` (256 px, wraps): fr `steer_hint_steer` renders 256×42.8 (two lines), ur mirrors to the left edge (RTL) and wraps to two lines; nothing clipped (`text-overflow: clip` never engaged, `overflow: visible`).
- Note/caption contrast: 7.55:1 dark, 8.78:1 light (unchanged).

## Tests run on head (isolated HOME)

`node scripts/run-desktop-tests.mjs scripts/child-composer.test.mjs scripts/child-composer-host.test.mjs` → 16/16 pass (7.3 s); host test alone 8/8 (incl. `controlHints.stop` "Pause…", steer hint `doesNotMatch /Esc/`, `stopKeyshortcuts === null`, `withholdContext === true`).

## Verdicts

D1 FIXED · D2 FIXED · D3 FIXED · D4 FIXED · M1 (visual) FIXED. D5, D6, D7 unchanged — deferred.

New (non-gating): D8 MINOR lead — at the 320 px pane floor the start-aligned card (chip +49 px, 288 wide = 337 px) would extend ≈17 px past the pane's right edge onto the 44 px icon rail (never the parent transcript; the viewport clamp holds). Not photographable at this head (D5: `width` is not a story arg); verify with the floor story D5 asks for.

Out of scope — pre-existing: light-theme user-bubble ground 1.02:1 (shared `bg-message-surface` token, parent's own bubble 1.13:1); disabled mic contrast; picker's "No models match" in the preview story (no catalogue in `preview` mode).

**APPROVED — TERMINAL.**
