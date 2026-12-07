# Design & UX review — round 1 — reader composer (PR #2204)

Reviewer: designer (anthropic/claude-fable-5-1)
Worktree: `~/local-operator-ui/.worktrees/subagent-composer` @ 1f1fda279e8
Scope: 83341789f6e..1f1fda279e8

## How the frames were taken

`node scripts/with-storybook.mjs --port 6031 -- node scripts/capture-evidence.mjs … --only=chat-run-panel--reader`
refused to run: `assertBackendDown` found the operator's own `lop serve --port 1111`
(pid 45205, a global generation, not this review's to stop). The frames were taken
instead with the harness `browser` tool (the desktop app's hidden 1280×720 view,
2× device pixels) against a Storybook this review booted through
`with-storybook.mjs` on port 6031 and reaped by exact pgid afterwards. Stories read
at the bare `iframe.html?id=…` canvas (Storybook 8.6; no reload loop observed, console
clean). Frames live under `$LOCAL_OPERATOR_SCRATCHPAD/design-pr2204/` — rig output,
not committed, per the frames/proof split in `capture-evidence.mjs`.

| Frame | Story / state |
|---|---|
| `dark-context-click.png`, `crop-composer-dark.png` | `reader-composer`, localOperatorDark, live child, after one click on the context ring |
| `composer-light.png`, `crop-composer-light.png` | `reader-composer`, localOperatorLight |
| `split-dark.png`, `crop-split.png` | `reader-composer-split` (640 px pane at 1280) |
| `resume-dark.png`, `crop-resume.png` | `reader-composer-resume` (settled child) |
| `unsupported-dark.png`, `crop-unsupported.png` | `reader-live` (no capability: read-only line + "predates" sentence) |
| `model-picker-dark.png` | `reader-composer` with the model chip's card open |
| `typed-send-tooltip-dark.png`, `crop-typed-tooltip.png` | `reader-composer` with a typed draft, Send hovered |
| `parent-placement-dark.png` | `chat-composer-placement--run-details-open` — the parent composer, for the side-by-side |

## Measured (browser `styles`, `contrast_pairs.py`, `copy_scan.py`)

Child vs parent composer geometry (same `MessageInput`): textarea 14 px / 21.7 px
line-height, `padding 6px 8px`, 34 px tall in both; form 117 px tall in both;
attach / mic / send-stop 32×32 r6 in both; model chip `h-6 px-1.5 text-meta` (12 px)
in both; status-row → textarea → attach → model → (effort) → mic → send order identical.
Child wrapper (`[data-child-composer]`) 420×184.8 at the 420 pane (two-line note),
`border-top 1px hairline`; note `text-meta` 12 px / 17.4 px, `px-3 pb-2`.

Split story at 1280: pane 640 px, conversation column ≈596 px (1280 − 640 − 44 rail),
toggle `aria-pressed=true`, lit `text-accent` rgb(56,201,106).

Contrast: note text dark `#c1bcb0` on `#2e2a20` **7.55:1**; light `#4e4940` on
`#fefdfa` **8.78:1**; split toggle accent on pane **6.61:1**; disabled mic 2.08:1 dark /
2.96:1 light (disabled, exempt; shared component, pre-existing).
`copy_scan.py` over `run-child-composer.tsx`, `child-model-picker.tsx`,
`en/ui.chat.run_details.json`: 243 strings, 0 findings.

Model/effort card (`cardPlacement`): chip rect 865..1003 × 620; card rect
**715.08..1003 × 455..614** — pane left edge is 816, so the card hangs **101 px** over
the parent transcript.

## Ledger

| ID | Sev | State / step | Observed | Fix |
|---|---|---|---|---|
| D1 | MAJOR | live child, Stop hovered; typed draft, Send hovered | Tooltips say "Stop this session's current work (Esc)" and "… · Esc stops the turn", `aria-keyshortcuts="Escape"` on Stop. In the child box Esc never pauses: `use-child-composer.ts:364-379` recalls only when a steer is queued, otherwise the pane ladder (`run-panel.tsx:527-535`, `escapeFromAnywhere`) leaves the reader. Wrong subject (session), wrong verb (Stop vs pause-resumable), wrong key. | Let the host override the Stop/Send hints (`canonicalStop.hint`, a `sendHintOverride`, or `aria-keyshortcuts` off) — child copy: "Pause this subagent (resumable)" / "Send while the subagent works (Enter)". |
| D2 | MAJOR | live/resume/pending, status band | The band above the box carries only a context ring reading "Context: no reading yet. Click for the full breakdown"; the click opens nothing (`onCommand` drops `/context`, `use-child-composer.ts:440-446`; strip offers it whenever `onCommand` is set, `session-status-strip.tsx:2098-2102`). `child_status` carries no context fields, so the ring is permanently empty and the click permanently dead — a 35 px band for one inert control. | Give the strip a way to withhold the context reading (and collapse the band when nothing else is in it) for the child frontend; or route `/context` to a real child breakdown if the wire grows one. |
| D3 | MAJOR | model chip → card | `cardPlacement` right-aligns the card to the anchor (built for right-edge row controls); the chip is at the composer's left, so the card is drawn 101 px into the parent conversation across the pane seam at 420; at the 320 floor it would sit ~98 px outside the pane. | Start-align this card (`left = clamp(anchor.left, 8, vw − 288 − 8)`), or reuse the parent's picker host. |
| D4 | MINOR | live note | `note_live` hard-codes "Enter steers its current turn", but Enter resolves through `busyDefault` (`resolveChildSend` → `resolveBusyDelivery`); with `delivery.busy_default = queue` the sentence is false, and it duplicates the Send tooltip's chord hint. | Pick the note by `busyDefault` (steer / queue variants) or drop the chord clause and let the tooltip carry it. |
| D5 | MINOR | evidence set | No composer frame at the pane floor (320 px) or the 800 px window; no `pending` composer frame; the `-split` story's left column has no parent composer, so the "equal size composer side by side" the operator asked for is never photographed. `width` is not a story arg, so a reader cannot take these without editing the worktree. | Add `reader-composer-floor` (800×700), `reader-composer-pending`, and give the split story a parent composer (or capture the pair from the live app). |
| D6 | MINOR | typing in the child box, Esc | With nothing queued, Esc from the child textarea leaves the page (pane ladder) — the parent's Esc habit (stop) now removes the surface under the caret. Draft survives via the draft key, but nothing says so. | Mention it in `note_live` ("Esc leaves this page") or claim Esc as a no-op while the box has text. |
| D7 | NIT | header toggle | 28×28 target (matches the sibling close); stays lit where the split cannot be honoured (row < 2 × floors). | Consider disabling with a tooltip reason below the floors. |

Out of scope — pre-existing: disabled mic contrast (shared button variant); picker
`Input` focus ring weight; the parent's own Esc-with-pane-open semantics.

## Verdict

Not approved: D1–D3 open. Everything else about the brief holds in the frames: same
component, same geometry and chips in both themes, placeholder/state copy per contract
§ 5, split toggle discoverable (icon + tooltip + `aria-pressed`), equal halves at 1280,
unsupported foot states its reason.
