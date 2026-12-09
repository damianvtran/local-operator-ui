/**
 * The tool row: the TUI's dense ledger line, in the app's own medium.
 *
 * The TUI paints one fixed-column row per tool call —
 * `<glyph> <name padded> <summary> … <+N> <-M> <outcome> <duration>` — and the
 * reason it reads well is not that it is a terminal. It is that every fact sits
 * in the same place on every row, so a run of twenty calls is scanned by
 * position rather than parsed by reading. That property is what this ports.
 *
 * What deliberately does NOT port is the emulation. The TUI measures in cells
 * because that is the only unit it has; a browser has proportional text, real
 * column layout and a hover ground, so the columns here are `grid` tracks and
 * the hover state is a colour step rather than a repainted row. The result is
 * the same ledger with none of the pretend-terminal chrome — which is exactly
 * the operator's "without the borderless chrome but more tightly packed".
 *
 * Layout, left to right:
 *
 *   [glyph] [verb] [object, flexes] [+N] [-M] [outcome] [dur]
 *
 * - The VERB is §E1's (`Ran`, `Read`, `Searched the web`), in sans at its own
 *   width, and the object follows it 8px later, so the row reads as a sentence.
 *   It replaced a SHARED NAME COLUMN holding the tool's wire name (the TUI's
 *   8-24ch `TOOL_NAME_COL`), which put snake_case identifiers in the sans face
 *   and left a hole after every short name (chat redesign, design round 1, D5).
 *   The rail the eye scans down is the glyph column, which is still aligned.
 * - The DURATION slot is fixed at 5ch, right-aligned, so the outcome glyph
 *   lands on the same x whether a call took `0.4s` or `12.3s`. That single
 *   column of ticks down the left of the durations is most of what makes the
 *   ledger scannable, and it is why the slot is reserved even when a replayed
 *   row has no duration to put in it.
 * - The SHED order under pressure is the TUI's: diff counters go first, then
 *   the object truncates, and the verb never does. "How a write went
 *   is core, how much it wrote is meta" — so the outcome column always
 *   survives. Here the first two rungs are `min-w-0` plus `truncate` on the
 *   summary and a container query that drops the counters on a narrow row,
 *   rather than arithmetic, because the browser already measures.
 *
 * Colour is by ROLE and each state's ground is a lightness step, never a
 * border: running is `elevated`, a settled failure is `danger-wash`, settled is
 * the surface it sits on, hover is `elevated`. Identity is the tool's CATEGORY —
 * `read` and `meta` take a hue, the rest the neutral ramp — and the tool glyph
 * and the name read ONE expression (`rowInk`), so the pair can never disagree.
 * State outranks it: a running row is `accent` and a failed one `danger`
 * whatever its tool was. The duration stays `ink-dim` in every state — `✓ 0.4s`
 * is not all-green — and the outcome is carried by the glyph's SHAPE so it
 * survives with no colour at all.
 *
 * The row keeps the app's one disclosure idiom (`Disclosure`, § 7): the whole
 * line is the trigger, it is a focus stop, and the detail is closed by default.
 */

import { Disclosure } from "@shared/components/ui/disclosure";
import { t } from "@shared/i18n";
import { useTextDirection } from "@shared/i18n/use-document-direction";
import { cn } from "@shared/lib/utils";
import { type ReactNode, memo, useEffect, useState } from "react";
import {
	AwaitingAcceptanceGlyph,
	DeliveryUnconfirmedGlyph,
	InboxOnlyGlyph,
	InterruptedGlyph,
	MailboxGlyph,
	toolIcon,
} from "./tool-glyphs";
import {
	type SendDeliveryState,
	type ToolCategory,
	deliveryLabel,
	deliverySettledVerb,
	deliveryShortWord,
	deliveryTitle,
	deliveryWord,
	displayName,
	formatDuration,
	formatSettledDuration,
	toolCategory,
	toolRowLabel,
} from "./tool-row-model";

export type ToolRowOutcome =
	| "running"
	| "success"
	| "error"
	| "interrupted"
	/**
	 * A call that SETTLED without failing and without the plain success either:
	 * a `send` whose message landed but whose wake went unanswered (`mailbox`),
	 * or whose landing could not be confirmed (`unconfirmed`). Which of the two
	 * is the row's `deliveryState`, which also picks the word, the mark and the
	 * hover.
	 *
	 * A state of its own rather than `success` or `error`, for the same reason
	 * `not-run` is: either alternative is a false claim. `success` would paint
	 * the silent tick the ledger reserves for "it worked", and `error` would
	 * paint the danger wash, count it in the fold's "N failed" and arm the
	 * failed-row jump for a message that may well be sitting in the peer's
	 * mailbox. It wears the WARNING ink - the amber the TUI's partial glyph
	 * already uses for "answered, not whole" - and never the danger wash.
	 *
	 * The amber-versus-red hue step is deliberately NOT the only channel: each
	 * state has its own WORD and its own MARK (`MailboxGlyph`,
	 * `DeliveryUnconfirmedGlyph`), so the states read apart with the colour off.
	 */
	| "partial"
	/**
	 * A RECEIPT: a ledger row that reports an event rather than a call — an
	 * inbound peer message, a wake delivery.
	 *
	 * It exists because the two alternatives are both wrong. A receipt has no
	 * outcome to report, so `success` would paint a tick on a peer's words — a
	 * claim that something was accomplished — and the empty status column alone
	 * would read as "still running" (that is the whole reason a running row's
	 * column is empty). Naming the state is what keeps those three apart, and it
	 * costs nothing on screen: like `running`, it draws no glyph and no duration,
	 * and the slot stays reserved so a receipt in a run of calls does not move the
	 * column. The TUI's receipt blocks draw neither either
	 * (`PeerMessageBlock._build_row`, `WakeBlock._build_row`).
	 */
	| "receipt"
	/**
	 * A call the harness announced and then NEVER RAN (`ToolCallComposeEvent.
	 * not_run_reason`): parked at planning on invalid arguments or an unknown
	 * tool, or skipped by steering.
	 *
	 * A state of its own rather than `error`, because it is not a result. The
	 * call returned nothing, so `error` would claim a tool reported a failure,
	 * and `interrupted` would blame a stop that never happened. What the row has
	 * instead is the harness's own verdict, which the caller renders as the row's
	 * body, and a record of how far the model got before it was told nothing
	 * would receive the call.
	 *
	 * It wears the error ink on the glyph and the summary, and the cross glyph, which
	 * is the TUI's treatment (`ToolCard.mark_not_run` settles the card into the
	 * `tool-error` class: `never sent · N composed` under the harness's reason) — a
	 * cross says the call did not succeed, which is true, and the LABEL is what
	 * keeps it apart from a failure: the row's summary reads `never sent`, never
	 * `failed`, and its accessible label is "never ran".
	 *
	 * ONE CHANNEL DELIBERATELY DOES NOT FOLLOW, and it is the region one: the
	 * `bg-danger-wash` ground is gated on the `error` outcome alone
	 * (`failed = outcome === "error"`), because it marks a call that returned a
	 * FAILED RESULT — this row returned no result at all, which is the whole
	 * state. So a reader gets the same words, status glyph and name ink as a
	 * failure, on the plain surface, and no wash claiming a result that does not
	 * exist.
	 *
	 * THE INK IS NOT PART OF THAT DISTINCTION, and it is worth being exact about
	 * because it used to be: the tool ICON took `ink-dim` here while the NAME took
	 * `danger`, which is the glyph/name disagreement the one-expression rule fixed.
	 * Both now read `rowInk(outcome, toolName)`, so this row is `danger` on the
	 * name and on the tool glyph and hueless on neither — `not-run` is a state,
	 * and states outrank the category the tool would otherwise have taken.
	 *
	 * SCOPE OF THAT DISTINCTION, because it is on the LIVE path only. A row read
	 * back from the durable transcript is the harness's record of a call it did
	 * send and that came back an error — the never-run verdicts settle a row the
	 * composing surface announced and leave no mark on the durable row — so such a
	 * row is not this state and must not be dressed as one: it wears the failure
	 * treatment identifier-for-identifier against the comparison surface
	 * (`chat-tool-rows/states`), which is exactly right for a call that really
	 * failed.
	 *
	 * The TURN-DEATH ending also lands here, one glyph away: a row still being
	 * dictated or waiting to run when the turn ended was never sent either, and
	 * only a verdict gives it a reason, so a death with no verdict has no body and
	 * keeps the interrupt's own state instead (see `neverSent`).
	 */
	| "not-run";

/**
 * The ledger row's own height, overriding the shared disclosure default.
 *
 * `Disclosure`'s `ROW` is `min-h-6 py-0.5`, which is right for a disclosure
 * sitting alone but wrong for a run of forty. The text occupies 17.4px, so the
 * default spends 6.6px per row on chrome, and over a transcript that is the
 * difference between 32 and 44 rows on a 900px screen.
 *
 * The 28px pitch this replaced had TWO contributors, and the distinction
 * matters because they live in different files. The box is `border-box`, so
 * `min-h-6` (24px) dominates `py-0.5` rather than adding to it and the old row
 * measured 24px, not 28px; the other 4px was the old `trace` gap (`mt-1`) that
 * `transcript-rows.ts` puts BETWEEN adjacent ledger rows. The fix cut both —
 * row 24→20 here, trace gap 4→0 there — and the gap then came back to 2px,
 * because a run at zero read as one fused column with no boundary between
 * consecutive calls. So THIS constant is the row's height and not the pitch:
 * a run measures `N × 20px + (N-1) × 2px`, and a reader chasing the spacing
 * model needs `transcript-rows.ts`'s `GAP` as well as this constant. Changing
 * one without reading the other is how the two drift.
 *
 * The TUI reference the operator sent measures ~20.4px per line, and the
 * designer rendered the same four rows at 28px and at this height: at 28 they
 * float as separate items, here they cohere into a block the eye runs down.
 * Density is the substance of "more tightly packed", not a finish detail.
 *
 * Read that comparison as 28 against the shipped 22 — this 20px box plus the
 * hairline — NOT as an endorsement of a 20px pitch. A 20px pitch is the
 * gap-at-zero state the tier has since moved off, because a run with no gap at
 * all fused into one column; a designer who reads this paragraph as "20 is the
 * cohering pitch" would be reading the argument for the row's HEIGHT as an
 * argument about the distance between rows, which is the confusion the
 * paragraph above exists to prevent.
 *
 * 20px with no padding: `min-h-5` clears the 17.4px text box by 2.6px, so the
 * line still has air around it and nothing clips at any theme's type scale —
 * the scales are identical across the set, since colour is the only thing a
 * palette supplies. Scoped to this row type through `rowClassName` — `min-h-6`
 * remains the app-wide idiom and other disclosure consumers keep it.
 */
const ROW_HEIGHT = "min-h-5 py-0";

export type ToolRowProps = {
	/** Wire name. Drives the glyph and the category ink; displayed via `displayName`. */
	toolName: string;
	/**
	 * The call's operation token (`toolOp`), for the meta tools whose name alone
	 * cannot say what the call did (`agent`, `team`, `hub`, and the rest of the
	 * op tier in `tool-row-model.ts`). Empty when the arguments are not in hand
	 * yet - a composing row - which takes the generic verb rather than guessing.
	 */
	op?: string;
	/**
	 * Draw the row with NO verb column, for a receipt whose summary is already a
	 * complete sentence (see the destructured `verbless` for why).
	 */
	verbless?: boolean;
	/** Pre-derived argument summary (`summaryFromArgs`). */
	summary: string;
	/**
	 * What to show when `summary` turns out to be nothing but the tool's name.
	 *
	 * That case is dropped as a stutter (see the summary column below), which
	 * leaves the object column — the row's whole identity — empty. The caller
	 * knows facts this component does not, so it supplies the stand-in rather
	 * than this reaching for one: today the output's first line.
	 */
	summaryFallback?: string | null;
	/**
	 * Whether the object column is HELD PAST THE MARK THRESHOLD.
	 *
	 * The caller holds the column empty while a label read can still answer it
	 * (`labelPending`), and after `LABEL_HOLD_MARK_MS` of that hold the empty cell
	 * stops being honest about what the reader is waiting for. This is the LATE
	 * state of the same hold: static, textless, dim - see the cell below.
	 */
	summaryHold?: boolean;
	/**
	 * Let the summary WRAP instead of truncating. Default false, because a row's
	 * object is a glance and one line is the glance; a RECEIPT whose sentence ends
	 * in the ask id is the exception — truncated at a narrow width it lost exactly
	 * the token that tells two receipts apart (UX round 1, U1), so that row asks
	 * for its whole sentence at the cost of a second line.
	 */
	summaryWrap?: boolean;
	/**
	 * The summary is a sentence the CATALOGUE wrote (`composing · 2.4 KB`,
	 * `never sent`), not text built from the call's arguments.
	 *
	 * The summary cell forces `ltr` because it normally holds machine voice (a
	 * path, a command, an identifier). Keyed status copy is the other kind: it is
	 * written in the language and must read in that language's direction, or an
	 * RTL row prints its datum at the start edge, ahead of the status word, and a
	 * narrow row clips the status word first - the reverse of every LTR locale
	 * (design review round 1, D1). Default false: every other caller's summary is
	 * arguments, a name or a peer's text, and keeps the machine-voice direction.
	 */
	summaryIsCopy?: boolean;
	outcome: ToolRowOutcome;
	/**
	 * How a `send` call's delivery ended, when the result stated it
	 * (`details.delivery.state`). `null`/absent is "no statement" and leaves the
	 * row exactly as it was before the field existed.
	 *
	 * It refines `outcome` rather than replacing it: `partial` needs it to choose
	 * between its two words, and `error` uses it to say `not delivered` for a
	 * send instead of the generic `failed`. On any other outcome it is ignored.
	 */
	deliveryState?: SendDeliveryState | null;
	/**
	 * The settled verb the RESULT states, over the tool's own: Team Bridge's
	 * `Couldn't post in` for a refused or failed call, where `Posted in …
	 * refused` would be the row contradicting itself (the `Attempted` rule
	 * `deliverySettledVerb` applies to `send`). `null` keeps the tool's verb.
	 */
	settledVerb?: string | null;
	/**
	 * Named receipt label (e.g. `"Wake"`) used strictly when `outcome === "receipt"`
	 * so a receipt row renders `<receiptVerb> <summary>` without falling through
	 * to `"Called <toolName> <summary>"` or altering `TOOL_VERBS` for real calls.
	 */
	receiptVerb?: string | null;
	/**
	 * Quiet right-aligned metadata (e.g. local firing clock on expanded `WakeRow`)
	 * rendered in `StatusCluster` strictly when `outcome === "receipt"` in place
	 * of the empty duration slot.
	 */
	trailingMeta?: ReactNode;
	/** A failed row's own trailing word; see `StatusCluster`'s copy. */
	failureWord?: string | null;
	/**
	 * Seconds. A settled row shows the tenth-of-a-second format under ten
	 * seconds. `null` on a settled row is a replay whose duration the transcript
	 * did not keep — the slot stays reserved and empty rather than claiming zero.
	 *
	 * A RUNNING row does not have this yet (the backend only reports a duration
	 * on `tool_execution_end`); it counts from `startedAt` instead.
	 */
	durationS: number | null;
	/**
	 * Wall-clock ms the call began executing, for a running row's own clock.
	 *
	 * A running row cannot get its elapsed time from `durationS`, which stays
	 * `null` until the call ends — so without this the row rendered `0s` for its
	 * whole life and a four-minute `bash` was indistinguishable from an instant
	 * one. The spec makes this number load-bearing: the empty status column says
	 * "still running" and the ticking clock says for how long.
	 */
	startedAt?: number | null;
	/** Lines added, when the call reported a diff. Zero renders nothing. */
	added?: number;
	/** Lines removed, when the call reported a diff. Zero renders nothing. */
	removed?: number;
	/** Detail behind the row's disclosure. Absent makes the row static. */
	details?: ReactNode;
	/** Open the disclosure initially (stories and measurement surfaces). */
	defaultOpen?: boolean;
	/** Extra classes on the row. */
	className?: string;
	/** Rendered under the row, inside its ground: tool-result screenshots. */
	media?: ReactNode;
};

/**
 * Settled identity ink by category, mirroring `_TOOL_CATEGORY`'s five bindings.
 *
 * The mapping is intent-preserving rather than hex-preserving — the TUI's
 * `signal` blue is this app's `info`, its `label` violet is `accentAlt`, and its
 * two `muted` categories are `ink-muted` — because this app's palette set is the
 * user's to choose and the TUI ships one ramp. What ports is which categories
 * are SEPARATE, not what colour each one was in the dark theme.
 *
 * ## Why `meta` is `accentAlt` and not `accent`
 *
 * `accent` is what this map bought `meta` before, and it is a COLLISION rather
 * than a mapping: `accent` is this very row's LIVENESS ink (`running`, below),
 * so a settled `hub` row and a running `bash` row differed only by their ground.
 * `accentAlt` is the token the port sourced from the TUI's own `label` — the
 * role `tool.row.name_meta` derives from — and `index.css` declares it for
 * exactly this use: "identity and category, never interaction or selection".
 * The palette contract separately holds it ΔE00 >= 15 from `accent` on all 59
 * palettes, so the two routes are not interchangeable and this one is the one
 * that cannot be mistaken for liveness.
 *
 * ## The other identity ink, and the pair the two make
 *
 * `read` is `info`, so THIS row's two hues are the ones a reader has to tell
 * apart — the settled ledger's whole colour vocabulary. That pair is asserted
 * at the palette gate's `IDENTITY_PAIR_FLOOR` (15) rather than at the reduced 8
 * the role's decorative sites take, because two ~12px inks a line apart in one
 * column is the side-by-side case the 15 is for. Five palettes cannot reach it
 * and are pinned there with their refusing constraint named; the run's
 * `Identity pairs:` line prints the tightest pair the fleet actually holds, from
 * the gate's own `deltaE`, so no figure in this comment can drift from it.
 *
 * The `read` side of that pair has a second bound, on the ink `info` must NOT be
 * confused with: a RUNNING row's `accent` (`LIVENESS_PAIR_FLOOR`, 8). On four
 * palettes `info` IS `accent` — that is those themes' whole design — and they
 * are pinned rather than moved, because the running row still says "live" three
 * other ways (its raised ground, its live clock, its absent outcome mark).
 *
 * ## What is deliberately NOT a hue
 *
 * `mutate` and `exec` derive from `muted` — the neutral ramp — and `plain`
 * resolves to the same `ink-muted` the unclassified fallback has always used.
 * That is the TUI's own answer, not an oversight: a row that edited a file is
 * not a warning, and an unknown tool must not be filed anywhere. So only `read`
 * and `meta` are separate by COLOUR; all five stay separate by the tool glyph's
 * SHAPE (`tool-glyphs.ts`), which is the channel that survives with no colour at
 * all.
 */
const CATEGORY_INK: Record<ToolCategory, string> = {
	read: "text-info",
	mutate: "text-ink-muted",
	exec: "text-ink-muted",
	meta: "text-accent-alt",
	plain: "text-ink-muted",
};

/**
 * The ink a row takes, for its NAME and for its TOOL GLYPH — one expression, so
 * the two can never disagree.
 *
 * That single-expression rule is the one thing the hueless pass got right, and
 * it is the fix for the defect that started this: the glyph read `running ?
 * accent : failed ? danger : ink-dim` while the name read the category table, so
 * `task`/`hub`/`todo` shipped an accent name beside a grey glyph. One call, two
 * spans, and the TUI does the same thing in the same place — `_build_row`
 * assigns `icon_style = ... if running else name_style` after deriving
 * `name_style` from the category (tool_card.py:3411).
 *
 * ## Liveness outranks identity, and a RECEIPT is neither
 *
 * State is checked FIRST and a settled row is the only row whose category is
 * consulted, because a row cannot report "what kind of thing it was" and "what
 * is happening now" in one ink: `running` is `accent`, `error` and `not-run` are
 * `danger`, and everything else — success, `interrupted` — falls through to
 * identity. Two signals on one span would mean the ledger said both things in
 * the same place, which is how the outcome column lost its own meaning before
 * D12 was narrowed.
 *
 * `interrupted` is NOT an exception to that, and it is worth being exact about
 * because an earlier round recorded the opposite: it has no ink OF ITS OWN —
 * correct, and unchanged — but it is a SETTLED row, so it takes the identity ink
 * its tool earns, exactly as the TUI's own settled row does. An interrupted
 * `read` is `info` and an interrupted `bash` is the neutral identity ink. What
 * distinguishes the interrupt is its glyph (the slashed circle), its duration
 * and its summary's own words (`never sent`, not `failed`) — the same three
 * channels a settled `not-run` row would need if it had no colour, which it does.
 */
const rowInk = (outcome: ToolRowOutcome, toolName: string): string => {
	if (outcome === "running") return "text-accent";
	if (outcome === "error" || outcome === "not-run") return "text-danger";
	/*
	 * A RECEIPT takes the neutral, and it takes it WITHOUT consulting the map.
	 *
	 * A receipt is not a call. `peer` and `wake` are the transcript's receipts — a
	 * cross-session message arriving, a scheduled wake firing — and the TUI draws
	 * both as BLOCKS that never ask the category table for anything:
	 * `PeerMessageBlock` and `WakeBlock` each paint the icon `dim` and the name
	 * `muted` (transcript.py:2836-2837 and :2152-2153), and `_category_element`
	 * has exactly ONE caller in the whole TUI — `tool_card.py:3240`, inside
	 * `ToolCard`. `wake`'s entry in `_TOOL_CATEGORY` is real, and it is for a
	 * `wake` TOOL CARD (the agent invoking the tool), not for the delivery block.
	 *
	 * So consulting the map here made the wake RECEIPT the one row in the ledger
	 * wearing an identity ink it had not earned — `meta`'s `accentAlt`, a colour
	 * no other receipt takes — and the receipt that was meant to be quiet became
	 * the loudest row on a settled screen. It is also the row the ink is least
	 * affordable on: no receipt carries a tool glyph's identity because no receipt
	 * IS a tool call. Both receipts now read the same ink, which is what their two
	 * TUI analogues do.
	 *
	 * The rule the map keeps: a settled row that came from a CLASSIFIED CALL takes
	 * its tool's category ink. The rule this keeps: a receipt is settled too, and
	 * its ink is the neutral name column's, because there is no category for it to
	 * take.
	 */
	if (outcome === "receipt") return CATEGORY_INK.plain;
	return CATEGORY_INK[toolCategory(toolName)];
};

/**
 * The ink the VERB takes, which is the row's state and nothing else (§E1, D8).
 *
 * The row has two spans and they used to share one expression, on the rule that
 * identity and state must not be painted differently inside one row. That rule
 * survives where it matters - the glyph still takes `rowInk`, so shape and ink
 * agree about what happened - but it was the wrong rule for the NAME, and D8 is
 * its consequence: a settled `read` row drew its verb in `info` and its glyph in
 * `info`, so the loudest ink on a settled ledger was the tool's name, and the
 * name is the one part of the row that says the least. What a reader wants from
 * a settled row is the RESULT, and the result is the summary beside it.
 *
 * So the verb is quiet: `ink-muted`, the same ink the object takes, with state
 * as its only colour - the accent while the call is live (§B7's liveness
 * exemption; it is the row that is animating), and `danger` when the call failed
 * or never ran, where the row also prints the state WORD. Identity moves
 * entirely into the glyph's SHAPE, which is the channel that survives with no
 * colour at all (`tool-glyphs.ts`), and its ink is left as `rowInk` decided.
 *
 * WHAT THIS DOES NOT DO, and why: §E1 also asks for the GLYPH at `ink-dim`. That
 * is a change to the palette gate, not to this row - `IDENTITY_PAIR_FLOOR` (15)
 * exists precisely because `read`'s `info` and `meta`'s `accentAlt` sit one line
 * apart in one column, five palettes are PINNED to it with their refusing
 * constraint named, and the binding is asserted in `check-themes`. Moving the
 * glyph off identity ink is a branding amendment with a gate to re-derive, so it
 * belongs with §L's amendments rather than in the transcript's own commit.
 */
const nameInk = (outcome: ToolRowOutcome): string => {
	if (outcome === "running") return "text-accent";
	if (outcome === "error" || outcome === "not-run") return "text-danger";
	return "text-ink-muted";
};

/**
 * The diff counters.
 *
 * Never `+0` or `-0`: a zero states that nothing was added, which is a
 * different claim from "the count is unknown", and the rows carrying no counts
 * are the second kind. `tabular-nums` so a column of counters stays a column.
 *
 * `@[34rem]/toolrow:flex` is the shed: on a narrow row the counters are hidden
 * and everything else survives, which is the TUI's own first rung ("how a write
 * went is core, how much it wrote is meta"). It is a CONTAINER query, not a
 * viewport one, because the transcript narrows with the canvas open while the
 * window does not.
 */
const DiffCounters = ({
	added,
	removed,
	settledFresh = false,
}: {
	added: number;
	removed: number;
	settledFresh?: boolean;
}) => {
	if (added <= 0 && removed <= 0) return null;
	return (
		<span
			className={cn(
				"hidden shrink-0 gap-1 font-mono text-mono-sm tabular-nums @[34rem]/toolrow:flex",
				settledFresh && "lo-tool-state-fade",
			)}
		>
			{/*
			 * COLOURED AGAIN (operator report on PR #534, 2026-09-26): `+N` in
			 * `text-success`, `-N` in `text-danger` - the pair is meant to be
			 * scannable at a glance.
			 *
			 * D8 dimmed both (`ink-dim`) on the argument that the ledger states a
			 * state once. That argument was about the OUTCOME column, and these
			 * counters answer a DIFFERENT question: which side of the diff a count is,
			 * additions or deletions. The `+`/`-` glyphs carry that meaning and stay
			 * the primary channel, so the colour is reinforcement rather than the only
			 * signal - and `danger` on a deletion count is not the ledger claiming a
			 * failure (the only loud status in a trace is a FAILED call, and its word
			 * lives in the status column). `tabular-nums` keeps a column of them a
			 * column.
			 */}
			{added > 0 && <span className={cn("text-success")}>+{added}</span>}
			{removed > 0 && <span className={cn("text-danger")}>-{removed}</span>}
		</span>
	);
};

/**
 * What the outcome glyph says in words, for assistive tech.
 *
 * `interrupted` is "interrupted" rather than "failed" for the same reason its
 * OUTCOME MARK is hueless — `text-ink-dim` on the slashed circle, which is a
 * statement about that mark and not about the row: the tool glyph beside it
 * still takes its category ink. The user stopped the call, and reporting that
 * as a failure blames the agent for the user's own decision.
 */
const OUTCOME_LABEL_KEY = {
	running: "",
	success: "ui.chat.canonical.tool_row.outcome.succeeded",
	error: "ui.chat.canonical.tool_row.outcome.failed",
	interrupted: "ui.chat.canonical.tool_row.outcome.interrupted",
	// NOT "failed": the call produced no result to fail, and the harness's own
	// verdict names what stopped it before it was sent to a tool. Announced
	// rather than silent for the same reason `error` is: it is a settled outcome
	// the row is the only carrier of, and a reader who cannot see the glyph would
	// otherwise hear only the size.
	"not-run": "ui.chat.canonical.tool_row.outcome.never_ran",
	// The partial states do not announce through the table: their sentence is
	// `SEND_DELIVERY_LABEL`'s (`delivered, wake unconfirmed` / `delivery
	// unconfirmed`), which says more than the drawn word and is rendered where
	// the drawn one is (`StatusCluster`). Empty here rather than a shorter
	// duplicate, so the row cannot read its own outcome out twice.
	partial: "",
	// Nothing to report: a receipt is not an action, so it has no outcome to
	// announce. Silence here is not the running row's silence — that one is
	// covered by the working line, which names the running phase in turn.
	receipt: "",
} as const;

/**
 * The row's verdict word for `outcome`, resolved when the row renders.
 *
 * Keyed rather than literal, and resolved in a function rather than held in a
 * table of English: a module-level `t()` freezes the locale the process started
 * in, so the word would stay in the language the app launched with.
 */
const outcomeLabel = (outcome: ToolRowOutcome): string => {
	const key = OUTCOME_LABEL_KEY[outcome];
	return key === "" ? "" : t(key);
};

/** The row's clock ticks at 1Hz because it shows whole seconds (`CLOCK_INTERVAL_S`). */
const ROW_CLOCK_MS = 1000;

/**
 * Seconds elapsed since `startedAt`, re-rendered once a second; `null` when the
 * row is not running.
 *
 * The interval exists only while a row is actually running, so a settled
 * transcript of forty rows holds zero timers — which is why this is scoped to
 * `StatusCluster` rather than hoisted to the transcript: the common case is
 * that nothing is running, and one shared ticker would repaint every memoised
 * row each second to move one number.
 *
 * Seeded synchronously rather than at the first tick so a row that mounts into
 * an already-running call (a reconnect, or scrolling it back into view) shows
 * the true elapsed time immediately instead of restarting at `0s`.
 */
function useRunningElapsed(startedAt: number | null): number | null {
	const [elapsed, setElapsed] = useState<number | null>(() =>
		startedAt === null ? null : Math.max(0, (Date.now() - startedAt) / 1000),
	);
	useEffect(() => {
		if (startedAt === null) {
			setElapsed(null);
			return;
		}
		const read = () => setElapsed(Math.max(0, (Date.now() - startedAt) / 1000));
		read();
		const timer = window.setInterval(read, ROW_CLOCK_MS);
		return () => window.clearInterval(timer);
	}, [startedAt]);
	return elapsed;
}

/**
 * The outcome + duration cluster, the right edge of every row.
 *
 * The duration slot is `w-[5ch]` and right-aligned in EVERY state including the
 * empty one, which is the whole reason the glyphs line up. A running row
 * occupies the glyph slot with a reserved empty box rather than closing up:
 * closing up would slide the clock sideways at the instant the call settles,
 * and a column that moves when nothing conceptually moved reads as
 * misalignment.
 */
const StatusCluster = ({
	toolName = "",
	outcome,
	deliveryState = null,
	failureWord = null,
	durationS,
	startedAt,
	trailingMeta,
	settledFresh = false,
	settledDurationFresh = false,
}: {
	/** Picks the tool-specific delivery copy (`bridge` rewords `unconfirmed`). */
	toolName?: string;
	/**
	 * A failed row's own trailing word, over the generic `failed`: Team Bridge's
	 * `refused · not_member` / `failed · post_failed`, which name the cause the
	 * reader acts on. Drawn in the same danger ink as the word it replaces.
	 */
	failureWord?: string | null;
	outcome: ToolRowOutcome;
	/**
	 * How a `send` call's delivery ended, when the result stated it. Only the two
	 * states that draw a WORD need it here: it picks which word (`wake unconfirmed`
	 * or `unconfirmed`), the mark beside it, and the spoken label.
	 */
	deliveryState?: SendDeliveryState | null;
	durationS: number | null;
	startedAt?: number | null;
	/** Optional right-aligned metadata rendered strictly on `outcome === "receipt"`. */
	trailingMeta?: ReactNode;
	/** True only after a live `running -> settled` transition on this mounted row. */
	settledFresh?: boolean;
	/**
	 * True only when the settled duration is appearing from an empty slot (the
	 * running row had no live clock). When a ticking clock was already painted,
	 * the duration stays at steady full opacity so settling never blinks.
	 */
	settledDurationFresh?: boolean;
}) => {
	const running = outcome === "running";
	const elapsed = useRunningElapsed(running ? (startedAt ?? null) : null);
	/*
	 * SUCCESS IS SILENT (§E1/D8). A settled successful row draws no outcome mark
	 * at all: the per-row tick said the same thing forty times down the ledger and
	 * was the second loudest column in it. What the tick carried is not lost — the
	 * accessible name still states the outcome — but the screen stops repeating it.
	 *
	 * FAILURE takes the WORD instead of a mark, rendered below. `not-run` shares
	 * the treatment and keeps its own words (`never ran`): shape was the primary
	 * channel only while both drew a glyph, and a word is unambiguous.
	 */
	const failedLike = outcome === "error" || outcome === "not-run";
	/*
	 * THE AMBER MIDDLE, AND WHY IT IS A THIRD TREATMENT rather than one of the two
	 * above. A `send` that settled `mailbox` or `unconfirmed` is not a success - a
	 * silent row would say the wake was answered and it was not - and it is not a
	 * failure, which is the claim this whole state model exists to stop making. So
	 * it prints a WORD like a failure does, in the WARNING role (`warning` is
	 * already this app's "attention, not failure": the parked-approval ink, and
	 * the TUI's `tool.status.partial_glyph`), and it draws a MARK of its own beside
	 * that word.
	 *
	 * The mark is not decoration: two states share this treatment, and the amber
	 * step is deliberately not the only thing telling them apart - each draws its
	 * own SHAPE (`MailboxGlyph`, `DeliveryUnconfirmedGlyph`) beside its own WORD, so
	 * a reader with no colour still reads `mailbox` from `unconfirmed`.
	 */
	const partial = outcome === "partial";
	/*
	 * THE STATE WORD, at `text-meta`/500, on the trailing edge where the eye
	 * already is for the duration (§E1). For a `send` that stated its delivery this
	 * is `SEND_DELIVERY_WORD` (`wake unconfirmed`, `delivery unconfirmed`,
	 * `not delivered`) and the ink is the ROLE - amber for the two partial states,
	 * danger for `failed`; every other failure keeps its own words (`failed`,
	 * `never ran`) in the danger role.
	 */
	const stateWord = deliveryWord(deliveryState, toolName);
	const word = partial
		? stateWord
		: failedLike
			? (stateWord ?? failureWord ?? outcomeLabel(outcome))
			: null;
	const wordInk = partial ? "text-warning" : "text-danger";
	/*
	 * THE DROP BELOW THE WIDTH THAT HOLDS THE WORD (design note §3(b) Narrow; UX
	 * round 1, U7). The word is ALL-OR-NOTHING: at 320px the mailbox row measured
	 * 262px of content against a 240px row - a 22px overflow - because the word
	 * never gives way and the summary, already at `truncate`, cannot go below
	 * zero. So the word is drawn only while the row can hold it whole, and the row
	 * already owns the mechanism: `@container/toolrow` on the row box and a
	 * container variant on the sibling that sheds first (`DiffCounters`,
	 * `@[34rem]/toolrow:flex`).
	 *
	 * `19rem` (304px) is DERIVED, not chosen: the cluster is the word (~134px for
	 * the longest, `delivery unconfirmed`) + the 6px gap + the 14px mark + the 6px
	 * gap + the 5ch right-aligned duration slot (~48px) = ~208px, and a summary
	 * below ~96px is not a summary - eight characters of the mono step. Below
	 * that the row sheds the word and the MARK plus the sr-only sentence carry the
	 * state, which is the half that must never be colour-only.
	 *
	 * WHY ONLY THE TWO AMBER STATES CARRY THE GATE. The fallback is the mark, and
	 * only the partial pair has one: a failed row's word IS its whole non-colour
	 * carrier (`not delivered`), so shedding it at a narrow width would leave the
	 * danger WASH - colour alone - saying the row had failed. That row keeps
	 * today's behaviour exactly: the word is always drawn.
	 *
	 * WHAT CONTAINS THE FAILURE ROW INSTEAD (QA round 2, Q1). At 320px the refusal
	 * measured 259px of content in a 240px box - a 19px overflow, and it is THIS
	 * branch's longer word that caused it (`not delivered` is 75.6px against the
	 * 31.9px `failed` `origin/main` prints). The word is frozen and the mark is not
	 * available to it, so the slot that gives way above it is the DURATION: below
	 * this width the trailing `0.1s` is shed on every row. That is the app's own
	 * shed order - `DiffCounters` hides on the same container four lines up - and
	 * the duration is the one thing in the cluster that says nothing about whether
	 * the call worked. The gate is the same breakpoint as the word's on purpose:
	 * one number for "the row's trailing edge sheds", rather than a second
	 * breakpoint a hair away that nothing could derive. The frames the design
	 * measured (390px) sit above it - measured, the frame's row is 310px =
	 * 19.375rem against the 304px breakpoint, so the margin is 6px and not the
	 * 38px the story's 48px inset would suggest (design round 3, D6: the frame's
	 * row inset is 80px) - so they are unchanged.
	 */
	/*
	 * THE THREE-STEP SHED for a state that has a SHORT word (Team Bridge's
	 * `not posted` / `awaiting` / `unconfirmed`; design round 1, D1). The full
	 * words are up to ~164px, so the one 19rem gate above let the caution take
	 * 54% of a 414px pane (a ~334px row: the transcript insets it ~80px) and cut
	 * the summary to `Sent to `. The caution now degrades BEFORE the summary,
	 * from the same cluster sum the 19rem gate derives:
	 * - full word (~164px) + mark + gaps + duration slot = ~238px; with ~90px of
	 *   icon and verb the summary keeps 40% of the row from ~560px, so the full
	 *   word starts at `40rem` (640px), margin for the longer locales;
	 * - short word (~62px) -> cluster ~136px, so from `20rem` (320px) the
	 *   summary keeps ~90px+ - the 414px pane's row (334px) lands here and reads
	 *   `Sent to a teammate · Rel… not posted`;
	 * - below 20rem only the MARK draws, with the spoken label beside it, which
	 *   is the half that must never be colour-only (the gate's own fallback).
	 * `send`'s states have no short word and keep the 19rem gate unchanged.
	 */
	const shortWord = partial ? deliveryShortWord(deliveryState, toolName) : null;
	const wordClass = cn(
		"font-medium text-meta",
		wordInk,
		settledFresh && "lo-tool-state-fade",
		partial &&
			(shortWord
				? "hidden @[40rem]/toolrow:inline"
				: "hidden @[19rem]/toolrow:inline"),
	);
	const shortWordClass = cn(
		"font-medium text-meta",
		wordInk,
		settledFresh && "lo-tool-state-fade",
		"hidden @[20rem]/toolrow:inline @[40rem]/toolrow:hidden",
	);
	/*
	 * The word the row STATES and the words it SPEAKS are not the same sentence for
	 * the partial states: the drawn word is short enough to sit at the row's edge
	 * (`wake unconfirmed`) while the spoken one carries the fact the word abbrevi-
	 * ates (`delivered, wake unconfirmed`). Where the two differ the drawn word is
	 * `aria-hidden` and only the spoken label reaches assistive tech; where they are
	 * the same string (the failure words) the drawn text is already the announce-
	 * ment and nothing is repeated - the rule the sr-only span below has always had.
	 */
	const spoken = partial ? deliveryLabel(deliveryState, toolName) : null;
	const title = partial ? deliveryTitle(deliveryState, toolName) : undefined;
	/*
	 * The outcome MARK: the interrupted slashed circle, or the partial state's own
	 * shape. Its ink used to be hueless (`ink-dim`) because the word carried the
	 * statement alone; the partial pair takes the WARNING ink so the mark and the
	 * word beside it read as one statement, which is what the TUI's `◐` does
	 * (`tool.status.partial_glyph`). `interrupted` keeps the hueless mark - that is
	 * a statement about the mark (the USER stopped the call), not about the row.
	 */
	const Glyph = partial
		? deliveryState === "mailbox"
			? MailboxGlyph
			: deliveryState === "unconfirmed"
				? DeliveryUnconfirmedGlyph
				: deliveryState === "inbox_only"
					? InboxOnlyGlyph
					: deliveryState === "awaiting_acceptance"
						? AwaitingAcceptanceGlyph
						: null
		: outcome === "interrupted"
			? InterruptedGlyph
			: null;
	/*
	 * The mark's ink follows the MARK, not the outcome (QA round 1, Q3): with a
	 * `partial` outcome and no state there is no glyph to tint, and the empty span
	 * kept the warning ink it could not spend. Unreachable from the app - the
	 * ladder derives `partial` FROM the state - but an empty slot tinted amber is
	 * the kind of reading a screenshot later cannot tell from a real one.
	 */
	const glyphInk = Glyph && partial ? "text-warning" : "text-ink-dim";
	/*
	 * The status column of a RUNNING row, which is either its own clock or
	 * NOTHING AT ALL.
	 *
	 * A composing row passes `startedAt: null` because nothing has run yet — the
	 * model is still dictating the arguments — and this used to fall through to
	 * `?? 0`, painting `0s` on the one row that is demonstrably doing something.
	 * The TUI refuses to paint an execution time for that state at all
	 * (`tool_card.py:2503-2507`: "Nothing has RUN, so there is no execution time
	 * to report") and keeps the dictation clock in the summary beside the byte
	 * count. The app keeps the phase age on the working line instead, so the slot
	 * here stays RESERVED and empty: the column still holds, and the row no longer
	 * claims a call took no time to compose itself.
	 */
	const text = running
		? startedAt == null
			? ""
			: formatDuration(elapsed ?? 0)
		: formatSettledDuration(durationS);
	return (
		<span className={cn("flex shrink-0 items-center gap-1.5")}>
			{/*
			 * THE STATE WORD, at `text-meta`/500, on the trailing edge where the eye
			 * already is for the duration (§E1). This is the row's only loud ink, and
			 * it is printed for a settled FAILURE (`danger`, its own words) and for a
			 * `send` whose delivery the result stated (`SEND_DELIVERY_WORD`, in the
			 * role that state earns: `warning` for the two partial states, `danger` for
			 * `not delivered`).
			 */}
			{word ? (
				<span
					className={wordClass}
					// The hover is the explanation the word cannot fit: it exists for the
					// two partial states only (`SEND_DELIVERY_TITLE`), and `send` is the one
					// row whose word is a hedge rather than a verdict.
					title={title}
					// Spoken by the sr-only label instead, where the two differ.
					aria-hidden={spoken ? true : undefined}
				>
					{word}
				</span>
			) : null}
			{word && shortWord ? (
				<span
					className={shortWordClass}
					title={title}
					aria-hidden={spoken ? true : undefined}
					data-status-word="short"
				>
					{shortWord}
				</span>
			) : null}
			{/*
			 * THE MARK SLOT ONLY RESERVES A BOX WHEN THERE IS A MARK IN IT (design
			 * round 3, D5). `size-3.5` used to be unconditional, so a `failed` row -
			 * which draws no glyph by design, having no non-colour mark of its own -
			 * paid for an empty box at every width, and at the row's floor (320px) that
			 * was the difference between a summary and a single character (`Attempted w
			 * not delivered`). With the box collapsed the summary cell measures 7px ->
			 * 21px there, i.e. `w` -> `w…` (design round 4, D9: the reclaimed width is
			 * the slot's own 14px - the cluster's 6px gap is NOT reclaimed, because the
			 * empty span still sits in the flex row and still draws its gap; an earlier
			 * version of this comment said 20px, which was a sum nobody measured).
			 * The sr-only children inside cannot hold the box open themselves -
			 * `sr-only` is absolutely positioned - so nothing is lost when the slot
			 * shrinks, and rows that DO draw a mark (`running` draws none either, for
			 * the same reason) are unchanged.
			 */}
			<span
				className={cn(
					"flex shrink-0 [&_svg]:size-3.5",
					Glyph && "size-3.5",
					glyphInk,
					settledFresh && Boolean(Glyph) && "lo-tool-state-fade",
				)}
			>
				{Glyph ? <Glyph aria-hidden={true} /> : null}
				{/*
				 * The outcome in words, for a reader who cannot see the glyph.
				 *
				 * The mark itself is `aria-hidden` — it is decorative to assistive
				 * tech — so without this a row announced its name, summary and
				 * duration but never whether the call succeeded, which is the one
				 * fact the row exists to carry. `sr-only` is the established idiom
				 * here. A running row says nothing: the working line already
				 * announces the phase in its own live region, and repeating it per
				 * row would read the whole ledger out on every tick.
				 */}
				{/* Announced, never drawn twice: the failure word above is already
				    text, so repeating it here would read the row's outcome out twice. */}
				{!failedLike && outcomeLabel(outcome) ? (
					<span className={cn("sr-only")}>{outcomeLabel(outcome)}</span>
				) : null}
				{/* The partial states' SPOKEN sentence, which is longer than the word the
				    row draws (`SEND_DELIVERY_LABEL`); the drawn word is `aria-hidden`
				    above so the two do not both announce. */}
				{spoken ? <span className={cn("sr-only")}>{spoken}</span> : null}
			</span>
			{outcome === "receipt" && trailingMeta ? (
				trailingMeta
			) : (
				<span
					className={cn(
						"hidden w-[5ch] text-right font-mono text-ink-dim text-mono-sm tabular-nums @[19rem]/toolrow:inline",
						settledDurationFresh && Boolean(text) && "lo-tool-state-fade",
					)}
				>
					{text}
				</span>
			)}
		</span>
	);
};

export const ToolRow = memo(function ToolRow({
	toolName,
	op = "",
	/*
	 * THE ROW'S SENTENCE IS ITS WHOLE LABEL (design round 2, D13).
	 *
	 * A receipt whose summary already opens with the receipt's own verb stuttered:
	 * `ask_response` painted "Asked Answered late - the agent was told (ask a-91be)",
	 * the name column's verb running straight into the sentence's first word. This is
	 * the designer's own first remedy - drop the label when the sentence already
	 * carries it - applied to the ask receipt FAMILY rather than keyed on the leading
	 * word, because the timeout row reads better without it too ("Timed out after 15m
	 * - the agent goes ahead without your answer") and a string test would have to
	 * know each sentence's first word.
	 *
	 * The verb column is SKIPPED rather than blanked, so the row's gap does not hold
	 * a space for a word that is not there.
	 */
	verbless = false,
	summary,
	summaryFallback = null,
	summaryHold = false,
	summaryWrap = false,
	summaryIsCopy = false,
	outcome,
	deliveryState = null,
	settledVerb = null,
	receiptVerb = null,
	trailingMeta,
	failureWord = null,
	durationS,
	startedAt = null,
	added = 0,
	removed = 0,
	details,
	defaultOpen = false,
	className,
	media,
}: ToolRowProps) {
	/* A subscription, not a value: `outcomeLabel` resolves through `t()` when the
	 * row renders, and an interface-language switch has to repaint the verdict
	 * word rather than wait for the next stream event. `useTextDirection` is the
	 * same subscription (it reads `useI18nLocale`) and also answers the locale's
	 * direction, which a keyed-copy summary takes (see `summaryIsCopy`). */
	const direction = useTextDirection();
	const running = outcome === "running";
	const hasRunningClock = running && startedAt != null;
	/*
	 * Live post-mount settle transitions (strictly post-mount, never on history
	 * or cold open): fade ONLY genuinely newly-appearing marks (`DiffCounters`,
	 * error/partial `Glyph`, verdict word, and duration appearing from an empty
	 * slot when the running row had no live clock). Already-visible summary text
	 * and ticking durations stay at steady full opacity so updates never blink.
	 * `settledFresh` / `settledDurationFresh` clear after the settle fade window
	 * so resizing a settled row across container-query breakpoints never replays.
	 */
	const [rowMotion, setRowMotion] = useState<{
		prevOutcome: ToolRowOutcome;
		prevHadRunningClock: boolean;
		settledFresh: boolean;
		settledDurationFresh: boolean;
	}>({
		prevOutcome: outcome,
		prevHadRunningClock: hasRunningClock,
		settledFresh: false,
		settledDurationFresh: false,
	});
	if (
		rowMotion.prevOutcome !== outcome ||
		rowMotion.prevHadRunningClock !== hasRunningClock
	) {
		const justSettled =
			rowMotion.prevOutcome === "running" && outcome !== "running";
		const restarted =
			rowMotion.prevOutcome !== "running" && outcome === "running";
		setRowMotion({
			prevOutcome: outcome,
			prevHadRunningClock: hasRunningClock,
			settledFresh: justSettled
				? true
				: restarted
					? false
					: rowMotion.settledFresh,
			settledDurationFresh: justSettled
				? !rowMotion.prevHadRunningClock
				: restarted
					? false
					: rowMotion.settledDurationFresh,
		});
	}
	const settledFresh = rowMotion.settledFresh;
	const settledDurationFresh = rowMotion.settledDurationFresh;
	useEffect(() => {
		if (!settledFresh && !settledDurationFresh) return;
		if (
			typeof window !== "undefined" &&
			window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
		) {
			setRowMotion((prev) =>
				prev.settledFresh || prev.settledDurationFresh
					? { ...prev, settledFresh: false, settledDurationFresh: false }
					: prev,
			);
			return;
		}
		const timer = window.setTimeout(() => {
			setRowMotion((prev) =>
				prev.settledFresh || prev.settledDurationFresh
					? { ...prev, settledFresh: false, settledDurationFresh: false }
					: prev,
			);
		}, 180);
		return () => window.clearTimeout(timer);
	}, [settledFresh, settledDurationFresh]);
	// The GROUND is gated on the `error` outcome alone, deliberately: see
	// `neverSent` below, which states why a not-run row does not claim the wash.
	// Its INK is not gated the same way — the name and the tool glyph take
	// `danger` for `not-run` as for `error`, through the one expression below.
	const failed = outcome === "error";
	const Icon = toolIcon(toolName);
	const name = displayName(toolName);
	/*
	 * §E1's verb (design round 1, D5): `Ran`, `Read`, `Searched the web` - the
	 * wire name is the GLYPH's job now. A tool the verb table does not know keeps
	 * its display name at the head of the object, so an MCP call still says
	 * which call it was.
	 *
	 * The composition lives in `toolRowLabel` (`tool-row-model.ts`) because the
	 * trace fold's condensed header names a running call with the SAME words —
	 * the row paints it, the fold lifts it. The two columns keep their names
	 * here: `seed-label-gap.test.mjs` pins the held cell's own expressions
	 * (`summaryHold ? undefined : summaryText`), and those are wiring, not
	 * naming.
	 */
	const effectiveReceiptVerb =
		outcome === "receipt" ? (receiptVerb ?? null) : null;
	const { verb: verbText, object: summaryText } = toolRowLabel(
		toolName,
		summary,
		summaryFallback,
		running,
		op,
		/*
		 * The one row whose settled verb its own result overrides (UX round 1, U8):
		 * a `send` that provably delivered nothing must not open with `Sent`.
		 * Receipt rows with `receiptVerb` (e.g. `"Wake"`) bypass the generic
		 * `"Called <name>"` fallback cleanly without touching `TOOL_VERBS`.
		 */
		effectiveReceiptVerb ?? settledVerb ?? deliverySettledVerb(deliveryState),
		effectiveReceiptVerb !== null,
	);

	const row = (
		<span className={cn("flex min-w-0 flex-1 items-center gap-2")}>
			<span
				aria-hidden={true}
				className={cn(
					"flex size-3.5 shrink-0 transition-colors duration-fast ease-out-quart [&_svg]:size-3.5",
					// THE ONE EXPRESSION. The tool glyph reads exactly the ink the name
					// below reads, so identity and state cannot be painted differently
					// inside one row — this pair used to be two expressions, and the
					// mismatch it produced (`task`/`hub`/`todo` accent names beside grey
					// glyphs, and then a grey glyph on every settled row once the pair
					// was collapsed the wrong way) is the operator's own report. Liveness
					// is the accent on this glyph plus the raised ground: a still frame
					// has to read "live" without motion (D26).
					rowInk(outcome, toolName),
				)}
			>
				<Icon />
			</span>
			{/*
			 * THE VERB, AT ITS OWN WIDTH, AND THE OBJECT RIGHT AFTER IT (design round
			 * 1, D5). This was a fixed column shared by every visible row
			 * (`calc(${nameColumn}ch + 0.25rem)`, the TUI's 8-24ch name column) holding
			 * the tool's wire name, so `read` left a hole before its path and the row
			 * never read as a sentence. The rail the eye scans is the GLYPH column,
			 * which stays aligned; the verb and the object are one phrase, 8px apart
			 * (`gap-2`, the row's own step), which is how Cursor 3 and Codex set it.
			 *
			 * The object collapses FIRST: it is `flex-1` (basis 0), so at any width
			 * it takes only what the verb leaves, and the verb's own flex-shrink
			 * (default 1, scaled by its content basis) is the only one that bites
			 * once the object is at zero. The verb used to be `shrink-0
			 * whitespace-nowrap`, which was right for the five-letter English verbs
			 * and wrong for the translated ones (`Включает аварийную блокировку`,
			 * `Mise à jour de saisie sécurisée`): at 284px and 184px transcript
			 * rows they ran past the row's edge and pushed the duration out or
			 * clipped mid-word (design round 1, D1). `min-w-0 truncate` lets a verb
			 * that cannot fit end in an ellipsis instead; the full phrase stays
			 * readable on hover (`title`) and, being real DOM text rather than a
			 * CSS-generated one, to assistive tech - truncation is paint only.
			 */}
			{verbless ? null : (
				<span
					data-trace-verb=""
					className={cn(
						// §E1: the verb is a word, so it takes the sans ramp at
						// `text-body-sm`/13; the monospace belongs to the OBJECT.
						"min-w-0 truncate text-body-sm transition-colors duration-fast ease-out-quart",
						nameInk(outcome),
					)}
					// The tool's wire name stays on the hover for tool calls; suppress
					// the redundant `(<name>)` suffix on receipts (e.g. never `"Wake (wake)"`).
					title={outcome === "receipt" ? verbText : `${verbText} (${name})`}
				>
					{verbText}
				</span>
			)}
			<span
				className={cn(
					// §E1: the object is `text-mono-sm`/12 `ink-muted` in EVERY state. It
					// used to drop to `ink-dim` once settled, which made the one column a
					// reader scans for the result the quietest thing on a finished turn.
					// The live/settled difference is the working line and the missing
					// duration (§E7), not a dimmer summary.
					/*
					 * TWO WHOLE STRINGS, not a base plus a token (#1363 CI, desktop shard 2/3):
					 * the default must stay BYTE-IDENTICAL to what it was before this prop
					 * existed - `tool-row.test.mjs` pins the rendered `min-w-0 flex-1
					 * truncate` order, and a conditional token appended after the base
					 * moved `truncate` behind `font-mono`, which that test read as "the
					 * summary no longer truncates first" (CI, shard 2/3).
					 * WRAP INSTEAD OF TRUNCATE on the rows that ask for it: a receipt's last
					 * token is the ask id, and the ellipsis ate it. `break-words` keeps one
					 * long token from overflowing the row.
					 */
					summaryWrap
						? "min-w-0 flex-1 break-words whitespace-normal font-mono text-ink-muted text-mono-sm"
						: "min-w-0 flex-1 truncate font-mono text-ink-muted text-mono-sm",
				)}
				// The name beside it has carried a `title` since it became truncatable;
				// this cell truncates too, and at 390px the summary is the half that
				// loses: measured 126.4px of box against 461px of text, so a peer row's
				// preview read as `"review-agent" · ca…` with no way to see the rest
				// short of opening the row (UX round 1, U4).
				/*
				 * NO TITLE WHILE HELD: the cell's title is the summary it prints, and a
				 * held cell prints none - a tooltip stating a fact the cell refuses to
				 * state would be the same wrong answer one hover later.
				 */
				title={summaryHold ? undefined : summaryText}
			>
				{/*
				 * A summary identical to the name beside it is dropped.
				 *
				 * The TUI's `_summary_from_args` falls back to the tool's own name
				 * when no argument is summarisable, and there it is nearly
				 * invisible: the name column is 8 cells, so `list_variables` is
				 * truncated to `list_var` and the summary is the only place the
				 * full name appears. This column GROWS to the longest visible name,
				 * which turns that same fallback into `list_variables
				 * list_variables` — the exact stutter the fallback exists to avoid.
				 *
				 * Dropping it preserves the rule's INTENT (the summary carries what
				 * the name does not) rather than its literal output, which is the
				 * only sense in which a port to a different measure can be faithful.
				 *
				 * The test lives in `isBareToolName` because the transcript needs the
				 * same answer to decide whether to supply `summaryFallback` — two
				 * copies of this rule could disagree and leave a row blank with a
				 * usable fact in hand.
				 */}
				{summaryHold ? (
					/*
					 * THE LATE-HOLD MARK (design round 2, D6). The held column has waited past
					 * `LABEL_HOLD_MARK_MS` with no answer, so an empty cell no longer says
					 * "an answer is coming" - this does, without stating a fact: ONE glyph,
					 * static, no motion, no count, no output text, in the dimmest ink the
					 * contract has. It is deliberately not the stand-in: the stand-in is
					 * ellipsis-PLUS-CONTENT and means "the output is the answer"; this is the
					 * ellipsis alone and means "a value belongs here and is not known yet".
					 * It resolves to the command, or to the stand-in at the terminal release
					 * (`labelOwed`), exactly as the blank did.
					 */
					/*
					 * The glyph is `aria-hidden` and the SPELLED-OUT STATE rides beside it, which is
					 * this row's own idiom for a mark that says something (`OUTCOME_LABEL`'s
					 * `sr-only` word): a glyph is not pronounceable, but the pending state is a fact
					 * the row is the only carrier of, and a reader who cannot see it otherwise hears
					 * an empty cell for the whole hold - 49.9 s on a wedged owner, 25.0 s on the
					 * refusing route (UX round 4, U7).
					 *
					 * WHY IT IS INSIDE THIS BRANCH AND NOT A LIVE REGION. The word exists only while
					 * the mark stands, so nothing announces on the rows that are merely blank before
					 * the threshold, and the release takes the word away with the mark - no stale
					 * claim survives either transition. Deliberately NOT `aria-live`: the mark's
					 * arrival is one event for a whole hold batch (26 rows in the reported
					 * conversation, all in the same frame), so a live region here would announce 26
					 * times at the instant of the threshold - the "not repeatedly" failure rather
					 * than its fix. A batch-level announcement ("N labels pending", once per hold)
					 * belongs at the transcript, not at the row; it is not added here.
					 * Real reading, stated rather than implied: the row is not a live region today,
					 * so a reader hears the state when they reach the row - the same way they hear
					 * "succeeded" - not pushed at them when it begins.
					 */
					<>
						<span
							className="text-ink-dim"
							data-label-hold="true"
							aria-hidden={true}
						>
							…
						</span>
						<span className={cn("sr-only")}>
							{t("ui.chat.canonical.tool_row.pending")}
						</span>
					</>
				) : (
					/*
					 * A TOOL SUMMARY IS MACHINE VOICE (design round 1, D2). It carries
					 * paths and commands, and in an RTL paragraph a leading `/` is a neutral
					 * character: `tmp/qa-rtl/ledger.md/` reordered the slash onto the far
					 * side of the run. `dir="ltr"` on an isolated run keeps the token's own
					 * order without imposing direction on the row it sits in.
					 *
					 * EXCEPT keyed status copy (`summaryIsCopy`, design round 1, D1): words
					 * the catalogue wrote take the LOCALE's direction - stated, not
					 * `auto`, for the same reason the fold's units state it (an `auto`
					 * isolate follows the first strong letter, and a copy that opens with
					 * a Latin tool name would lay out against its row). In a left-to-right
					 * locale that is `ltr` again, so every LTR row is byte-identical to
					 * before; the size inside the copy is already its own FSI..PDI run.
					 */
					<bdi dir={summaryIsCopy ? direction : "ltr"}>{summaryText}</bdi>
				)}
			</span>
			<DiffCounters
				added={added}
				removed={removed}
				settledFresh={settledFresh}
			/>
			<StatusCluster
				toolName={toolName}
				outcome={outcome}
				deliveryState={deliveryState}
				failureWord={failureWord}
				durationS={durationS}
				startedAt={startedAt}
				trailingMeta={outcome === "receipt" ? trailingMeta : undefined}
				settledFresh={settledFresh}
				settledDurationFresh={settledDurationFresh}
			/>
		</span>
	);

	// The state ground, applied to the row box rather than to a card: § 2's
	// elevation-is-a-lightness-step, and the TUI's own `.tool-running` /
	// `.tool-error` rules, which set a background and never a border.
	/*
	 * A RUNNING ROW IS THE ROW THAT IS THE SUBJECT, which on window glass is the
	 * selected step's claim; `data-glass-state` lets the stylesheet paint that step
	 * as an ink overlay instead of this opaque `elevated` slab (near-opaque at its
	 * dark floor). The marker rides the element that paints the ground (see
	 * `Disclosure`'s `triggerData`). Off glass it selects nothing.
	 *
	 * A FAILED row keeps its `danger-wash` for now: a danger overlay has to be
	 * derived (ΔE00 step plus AA inks) before a failure may go transient - the
	 * design note's V2.
	 */
	const glassState = running
		? ({ "data-glass-state": "running" } as const)
		: undefined;
	const ground = running
		? "bg-elevated"
		: failed
			? "bg-danger-wash"
			: // `row-hover`, the hover role branding §5 defines for a list row, rather
				// than the `elevated` GROUND: `elevated` is the app's lightest in-flow
				// plane (the composer's), and a hover state is a response, not a rung.
				"hover:bg-row-hover";

	// `Disclosure`'s disabled branch deliberately refuses `triggerClassName` — a
	// hover response on something that does not answer a click is a lie — so a
	// static row takes its ground on the wrapper instead. The ground is the
	// row's STATE, not its affordance, and a running row that printed nothing
	// yet still has to read as running.
	const body = details ? (
		<Disclosure
			animate
			summary={row}
			chevron="leading"
			defaultOpen={defaultOpen}
			// Keep the symmetrical 8px outer bleed on both branches so switching
			// `(running, no-details) -> (settled, with-details)` lets the outer
			// wrapper fade its running ground smoothly without shifting its box.
			className={cn("@container/toolrow -mx-2 rounded-sm px-2", className)}
			triggerData={glassState}
			rowClassName={ROW_HEIGHT}
			// The whole row is the target, so it takes a row-shaped ground that
			// bleeds 8px past the text on both sides while the text stays on the
			// rail — `w-[calc(100%+1rem)]` matches `TurnSummary` and the disabled
			// wrapper's `100% + 16px` box so the right edge shifts 0px when a
			// composing row becomes expandable.
			triggerClassName={cn("-mx-2 w-[calc(100%+1rem)] rounded-sm px-2", ground)}
		>
			{details}
		</Disclosure>
	) : (
		<Disclosure
			disabled
			summary={row}
			// Both branches take the same height, or a run alternates between two
			// pitches depending on which calls happened to produce output.
			triggerData={glassState}
			rowClassName={ROW_HEIGHT}
			className={cn(
				"@container/toolrow -mx-2 rounded-sm px-2",
				(running || failed) && ground,
				className,
			)}
		/>
	);

	if (!media) return body;
	// Tool-result screenshots sit UNDER the settled row and inside its ground,
	// which is where the TUI mounts them (`session_presentation.py:846-848`).
	return (
		<div className={cn("flex flex-col")}>
			{body}
			{media}
		</div>
	);
});
