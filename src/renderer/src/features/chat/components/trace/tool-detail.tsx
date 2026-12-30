/**
 * The expanded tool detail: ONE pane, one ground, no JSON.
 *
 * The TUI's expansion is a single widget — a labelled block per argument key,
 * then the result body, separated by whitespace (`ToolCard._build_content`,
 * `tui/widgets/tool_card.py`). What this replaced did not read that way: the
 * arguments went through `JSON.stringify(record.args, null, 2)` inside one
 * bordered `<pre>`, the result landed in a second bordered block underneath, and
 * a `write` showed the model's own file content as escaped JSON. Two nested
 * boxes around a machine dump is the opposite of the structure the terminal has
 * had for longer than this app has existed, and it is the operator's report.
 *
 * What the pane keeps from the app it replaces: the ground (`sunken`, the code
 * ground of § 2) and the result's ink (`text-ink` for stdout, `text-danger` for
 * a failure). What it changes is the structure — the boxes collapse to one, the
 * argument keys become labels instead of JSON keys, and a JSON result is
 * structured by the same rules as a JSON argument (`tool-detail-model`).
 *
 * THE BORDER STAYS, and it is not chrome this change forgot to delete. The pane
 * is drawn on the transcript's `canvas` ground, and `canvas`/`sunken` cannot be
 * separated by luminance in the near-black palettes at all — obsidian's canvas
 * is #09090B against a sunken #030307, ΔE00 1.23, and there is no darker value
 * left to move to. That measurement is why `output-block.tsx` and `log-block.tsx`
 * carry `border-hairline`, and `scripts/contrast-contract.mjs` records it. ONE
 * hairline around the whole pane is the neutral form of that edge; the second
 * box the operator reported is what comes off.
 *
 * The SCROLL REGION is the other half of the TUI port, and it keeps the
 * terminal's REPORT. The terminal caps each block at
 * `INPUT_MAX_LINES`/`EXPAND_MAX_LINES` and reports the remainder as
 * "… N more lines", because a fixed grid has nowhere to put the rest; a browser
 * does, so the bound moves to the container and a huge `write` payload stays
 * fully readable by scrolling. What did NOT move with it was the report, and that
 * was a defect rather than a simplification (design round 1, D1): with the cap on
 * the whole pane, a long argument list pushed the `Output` label and the entire
 * result below the pane's own bottom edge — measured at label top y=416 against a
 * pane bottom of 408 — and an ordinary ten-line result was sliced through its own
 * glyphs, with nothing on screen saying more existed. Every committed frame had
 * `scrollHeight == clientHeight`, so no frame could show it. Two things fix that,
 * and both are visible in the frames this change committed:
 *
 * 1. THE CAP IS PER SECTION. The input block and the result each get their own
 *    ceiling, so neither can spend the other's budget: a long argument list
 *    cannot push the result's label out of the pane.
 * 2. THE REMAINDER IS SPELLED, AND IT KEEPS ITS LINE. A section whose content
 *    does not fit prints `detailOverflowLabel` under itself — the terminal's own
 *    line, in the app's existing vocabulary for it (`diff-block.tsx` prints the
 *    same shape for a capped diff). It counts what is below the fold RIGHT NOW,
 *    so it is true at rest and stops claiming lines once the reader has scrolled
 *    to the end; a number that did not move would go on counting lines the
 *    reader had already read. At that point the line goes QUIET rather than
 *    away. A block that leaves the flow takes its own 21.4px with it, and the
 *    thing under a capped section is the `Output` label and the result — so the
 *    reader's last wheel notch at the section's end moved all of it a line, the
 *    next notch put it back, and the transcript netted zero progress over eight
 *    notches of gesture (design round 2 D6, UX round 2 U5, QA round 2 Q-7). The
 *    count is the reader's own unit, too: see `useSectionReport`. It sits
 *    OUTSIDE the scroller, which is what makes it visible at rest — macOS paints
 *    overlay scrollbars only while scrolling, so the scroll region's own
 *    overflow is otherwise invisible.
 *
 * For the same reason the pane anchors its content to the TOP rather than to
 * the bottom the way `output-block.tsx` does (`flex-col-reverse`): the reader
 * opens the expansion to see the CALL, and a bottom-anchored pane would hide the
 * command in order to show the last line of its output — which the collapsed row
 * already carries as an outcome.
 */

import { USER_CONTENT_CLASS } from "@shared/analytics/autocapture-privacy";
import { Disclosure } from "@shared/components/ui/disclosure";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import {
	type FC,
	type ReactNode,
	type RefObject,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { TeamBridgeMarkdown } from "../../../team-bridge/team-bridge-markdown";
import type { BridgeRowView } from "./bridge-row-model";
import {
	type DetailLine,
	SUBPIXEL_TOLERANCE,
	argumentLines,
	detailOverflowLabel,
	linesBelowFold,
	resultLines,
} from "./tool-detail-model";

/**
 * One nesting step, in pixels.
 *
 * Two steps of § 5's 4px ramp: nesting is a within-component distinction, and
 * one ramp step is what separates two lines of the same block. The model counts
 * depth in LEVELS and `detailText` prints it in cells; this is the same rule in
 * the one medium the app actually paints.
 */
const NEST_STEP_PX = 8;

/**
 * How much of EACH section the pane shows before it reports the remainder.
 *
 * A shared ceiling rather than two tuned ones, because the two halves of a call
 * are the same kind of thing and a reader should not have to learn two budgets.
 *
 * 320px, which is §E5's own number. It was 240px before this commit, argued from
 * the panes it replaced: ~13 argument lines at `text-mono-sm`'s 17.4px line box
 * plus the
 * block's 4px row gap: taller than any ordinary call's arguments (the panes this
 * replaced measured 129-223px for their whole content), short enough that a
 * `write` carrying a whole file cannot push the result's label off the screen.
 *
 * It is spent as a LITERAL Tailwind class below rather than interpolated from a
 * constant, because Tailwind compiles the utilities it can SEE in the source: a
 * `max-h-[${n}px]` template is simply not one of them. The number lives here so
 * there is one place to read it, and in `SECTION_MAX` so the two cannot drift.
 */
/*
 * `min(320px, 40vh)` (design round 1, open question d): 320 at 900 and 768
 * tall, 240 at 600. At 800x600 the transcript is 360px, and a flat 320 would
 * let one open detail fill 89% of the scroller and push its own row off-screen.
 */
const SECTION_MAX = "max-h-[min(320px,40vh)]";

/**
 * The section cap, for a caller that renders its own section in this idiom.
 *
 * Exported rather than copied: the never-run body on a tool row is the second
 * section in the trace that is a long machine payload under a label, and a
 * second `max-h-[240px]` literal is a second cap free to drift from this one.
 */
export const DETAIL_SECTION_MAX = SECTION_MAX;

export type ToolDetailProps = {
	/** The call's arguments, or `null` when the row has none to show. */
	args: Record<string, unknown> | null;
	/** The result text, or `null` when the call has not returned one. */
	output: string | null;
	/** The call failed, so its result is ink`danger` and labelled `Error`. */
	isError: boolean;
	/**
	 * The call was INTERRUPTED rather than run to a verdict (design round 1,
	 * D1): a steering skip, a cancelled call, or the user's stop, as the record's
	 * own `stopped` says. The section keeps the output treatment's geometry but
	 * stops calling a verdict-less body `Output` - it produced no output, it was
	 * stopped - so it is labelled `Interrupted`, the word the row's own sr-only
	 * announcement and the TUI use, in the neutral label ink with the body in
	 * ordinary ink. An interruption never reaches here with `isError` set (the
	 * reducer clears it), and the belt-and-braces conditions below keep the
	 * danger treatment for any state that somehow did.
	 */
	interrupted?: boolean;
	/**
	 * A reader-facing sentence about the RESULT, printed between the arguments and
	 * the result body.
	 *
	 * It exists because the result body cannot carry one (UX round 1, U1): the
	 * output block is one `whitespace-pre` line in an `overflow-x: auto` box, and
	 * the half of a long result that says what to DO sits off the right edge behind
	 * a scrollbar macOS does not draw at rest. A caller whose result means
	 * something to a READER - the `send` row's delivery states are the first - puts
	 * that sentence here, where it WRAPS, and leaves the machine line below as it
	 * is. `null`/absent keeps every other tool's expansion exactly as it was, and
	 * the slot is a node rather than a string so it stays this component's own
	 * geometry with the caller's own copy.
	 */
	note?: ReactNode;
};

/**
 * One `key: value` line.
 *
 * The label and the value are two spans in ONE flowing paragraph, which is the
 * TUI's rule ported rather than restated: `_append_input_body` wraps the key
 * WITH its value instead of printing the key and clipping the value beside it.
 * There the clip silently deleted the middle of the first row — a 100-column
 * `pytest … -k expansion --maxfail=1` rendered as `-k expa… --maxfail=1`, which
 * is not a shortened command but a different one. Here the same rule is the
 * absence of `truncate`: the value wraps under its own label, so the reader sees
 * all of it, and nothing depends on a measured budget that could disagree with
 * the render at another zoom.
 */
const DetailLineRow: FC<{ line: DetailLine }> = ({ line }) => (
	<div
		// Tool arguments and output are user content: no text in analytics or replay.
		className={cn("whitespace-pre-wrap break-words", USER_CONTENT_CLASS)}
		style={{ paddingInlineStart: (line.depth - 1) * NEST_STEP_PX }}
	>
		{/* The LABEL is the identity and the value is the detail, which is the slot
		 * rule the tool row above follows: `ink-muted` is a row's label, `ink-dim`
		 * its detail. These two were the reverse — the key dimmer than its own
		 * value — which is the only place in the tree the two inks were in that
		 * order (the colour pass's ledger, F12). */}
		{line.key ? (
			<span className={cn("text-ink-muted")}>{line.key}: </span>
		) : null}
		<span className={cn("text-ink-dim")}>{line.value}</span>
	</div>
);

/** A run of detail lines, in the pane's own vertical rhythm. */
/* `section` is the `data-detail-lines` hook (a selector token), not copy: it was
 * `label` until the i18n scanner started counting that prop name as prose. */
const DetailLines: FC<{ lines: readonly DetailLine[]; section: string }> = ({
	lines,
	section,
}) => (
	<div className={cn("flex flex-col gap-1")} data-detail-lines={section}>
		{lines.map((line, index) => (
			// The dotted path is unique for every REAL wire payload, but not by
			// construction: an argument key that itself contains a dot (`{"a.b": 1}`
			// beside `{a: {b: 2}}`) collides with its own subtree's path. The list is
			// rebuilt whole on every render and never reordered, so position is the
			// identity that cannot collide — the same bargain `diff-block.tsx` makes.
			// biome-ignore lint/suspicious/noArrayIndexKey: an immutable ordered record
			<DetailLineRow key={index} line={line} />
		))}
	</div>
);

/**
 * What a capped section owes its reader, right now: the LINES below the fold,
 * and whether the section overflows at all.
 *
 * GEOMETRY rather than a line cap, because the section is a real scroll region
 * and the number has to stay true while the reader scrolls: a count of the lines
 * a cap hid would go on claiming lines the reader had already read. The count is
 * the LINE BOXES whose bottom edge sits past the box's, which is the reader's own
 * unit and `detailOverflowLabel`'s own contract — "the rows of the section that
 * are not fully inside its box, so a wrapped value counts as the rows it
 * occupies". Dividing the overflow by the block's ROW PITCH (line-height plus
 * row-gap) answers a different question and gets a different number: the pitch is
 * the ARGUMENT block's rhythm, so at a width where every value wraps it counts two
 * text lines as one and printed `… 27 more lines` for the 33 a reader counts (QA
 * round 2, Q-6). A row is walked as its line boxes (`Math.round(height /
 * line-height)`) and each box is tested on its own bottom edge, so a wrapped value
 * counts as the lines it occupies and a value between two others counts as one.
 *
 * `overflowing` — content taller than box — is measured for the marker's LAYOUT
 * rather than for its text, and it is deliberately not derived from `scrollTop`:
 * anything the reader's own offset decides would let the marker's mount move the
 * pane under them (see `Remainder`). `max-h` fixes the box's height, so this can
 * only change when the CONTENT does — the CONTENT is what the observer watches
 * rather than the box, because a result streaming into an open pane grows the
 * content and resizes nothing the box itself could report.
 *
 * BOTH comparisons take `SUBPIXEL_TOLERANCE`, and it is one constant rather than
 * two numbers because they answer the same question about the same edge: a
 * screenshot at 560 left the last line box 0.203px past the box's bottom edge at
 * the section's own scroll limit, and a count with no tolerance turned that
 * invisible residue into a line the reader was told they could not reach
 * (reviewer round 3 F8, design round 3 D7).
 */
function useSectionReport(ref: RefObject<HTMLDivElement | null>): {
	lines: number;
	overflowing: boolean;
} {
	const [lines, setLines] = useState(0);
	const [overflowing, setOverflowing] = useState(false);
	// Deliberately no dependency array: the content is rebuilt on every render of
	// an open row, and the effect is a few style reads and one rect walk.
	// `setState` with an unchanged value is a no-op in React, so it cannot loop.
	useLayoutEffect(() => {
		const box = ref.current;
		if (!box) return;
		const content = box.firstElementChild as HTMLElement | null;
		const target = content ?? box;
		let cachedLineHeight = Number.NaN;
		const readLineHeight = () => {
			cachedLineHeight = Number.parseFloat(getComputedStyle(target).lineHeight);
			return cachedLineHeight;
		};
		const measure = (refreshStyle: boolean) => {
			const lineHeight =
				refreshStyle || !Number.isFinite(cachedLineHeight)
					? readLineHeight()
					: cachedLineHeight;
			if (!Number.isFinite(lineHeight) || lineHeight <= 0) {
				setLines(0);
				setOverflowing(false);
				return;
			}
			const boxRect = box.getBoundingClientRect();
			const contentRect = target.getBoundingClientRect();
			// A half pixel of tolerance: the cap and the content are both rects, and
			// a section that fits exactly is not an overflow.
			const isOverflowing =
				contentRect.height > boxRect.height + SUBPIXEL_TOLERANCE;
			setOverflowing(isOverflowing);
			if (!isOverflowing) {
				setLines(0);
				return;
			}
			/*
			 * The `<pre>` a raw result prints in holds its text as a text node rather
			 * than as child elements, so it is walked as the one row it is and its own
			 * newlines are the line boxes inside it.
			 *
			 * Read here, decided in the model: a DOM read is the part of this that
			 * needs a browser, and the count it feeds is the part that can be wrong
			 * on its own (see `linesBelowFold`).
			 */
			const rows =
				target.children.length > 0 ? Array.from(target.children) : [target];
			setLines(
				linesBelowFold(
					rows.map((row) => {
						const rect = row.getBoundingClientRect();
						return { top: rect.top, height: rect.height };
					}),
					lineHeight,
					boxRect.bottom,
					SUBPIXEL_TOLERANCE,
				),
			);
		};
		measure(true);
		let scrollFrame = 0;
		const onScroll = () => {
			if (scrollFrame !== 0) return;
			scrollFrame = requestAnimationFrame(() => {
				scrollFrame = 0;
				measure(false);
			});
		};
		const onResize = () => measure(true);
		box.addEventListener("scroll", onScroll, { passive: true });
		const observer = new ResizeObserver(onResize);
		observer.observe(target);
		return () => {
			if (scrollFrame !== 0) cancelAnimationFrame(scrollFrame);
			box.removeEventListener("scroll", onScroll);
			observer.disconnect();
		};
	});
	return { lines, overflowing };
}

/**
 * The line under a capped section that says how much of it is still below.
 *
 * OUTSIDE the scroller, which is the whole point: it has to be visible while the
 * reader is at rest, and a pinned row inside the region would be the reader's
 * own scroll position deciding whether the pane admits to holding more.
 *
 * ITS LINE STAYS IN THE FLOW while its section overflows, and the count at
 * `lines === 0` is a non-breaking space rather than an absent row. The marker
 * disappearing at the section's end is right — it must not go on claiming lines
 * the reader has read — but a block that leaves the flow takes its 21.4px of
 * layout with it, and what sits under a capped section is the `Output` label and
 * the result. Measured before that rule: the label and everything below moved
 * 21.4px at the section's end and back again on the way off it, and eight wheel
 * notches of 120px left the transcript where it started — the reader's gesture
 * spent on the marker's mount cycle instead of on scrolling (design round 2 D6,
 * UX round 2 U5, QA round 2 Q-7).
 *
 * `overflowing` is what decides the box is there at all, and it is measured from
 * the content's height rather than from the reader's scroll offset, so nothing
 * the reader does can move it.
 */
const Remainder: FC<{ lines: number; overflowing: boolean }> = ({
	lines,
	overflowing,
}) =>
	overflowing ? (
		<span className={cn("mt-1 block text-ink-dim")}>
			{lines > 0 ? detailOverflowLabel(lines) : "\u00a0"}
		</span>
	) : null;

export const ToolDetail: FC<ToolDetailProps> = ({
	args,
	output,
	isError,
	interrupted = false,
	note = null,
}) => {
	// The section label is read at render, so a live language switch repaints it.
	useI18nLocale();
	const input = argumentLines(args);
	const structured = resultLines(output);
	const inputRef = useRef<HTMLDivElement>(null);
	const outputRef = useRef<HTMLDivElement>(null);
	const inputBelow = useSectionReport(inputRef);
	const outputBelow = useSectionReport(outputRef);

	/*
	 * Nothing to paint, so nothing is painted.
	 *
	 * `hasDetail` is the CHEAP gate and this is the exact one, and they agree on
	 * every input the pane can be handed — but the gate is bounded, and where its
	 * bound runs out it answers optimistically. The reader must never pay for that
	 * with a bordered, padded, empty `sunken` box, which is what QA's Q-2
	 * photographed, so the pane refuses to draw one whatever it was asked.
	 */
	if (input.length === 0 && !output && !note) return null;

	return (
		<div
			className={cn(
				// §E5: `sunken`, radius 10, NO border (design round 1, D9). The
				// `sunken` step already separates the block from the page; a hairline
				// on top of it is one of the drawn lines §B3's complete border list
				// does not include.
				"w-full rounded-md bg-sunken p-3 font-mono text-mono-sm",
			)}
		>
			{input.length > 0 && (
				<div data-detail-section="input">
					<div ref={inputRef} className={cn(SECTION_MAX, "overflow-auto")}>
						<DetailLines lines={input} section="input" />
					</div>
					<Remainder
						lines={inputBelow.lines}
						overflowing={inputBelow.overflowing}
					/>
				</div>
			)}
			{note && (
				/*
				 * The reader's sentence, in the reader's voice: `font-sans` because the
				 * whole box is `font-mono` (the machine payload's face), and
				 * `whitespace-normal` because the point of this slot is that it WRAPS.
				 * Positioned after the arguments and before the result body, which is the
				 * order the design note fixes for a delivery note (`target`,
				 * `message`, then the note) and the order the reader asked for: what they
				 * are told to DO, then the machine line that proves it.
				 */
				<div
					className={cn(
						"whitespace-normal font-sans text-body-sm text-ink-muted",
						input.length > 0 && "mt-3",
					)}
					data-detail-section="note"
				>
					{note}
				</div>
			)}
			{output && (
				// The section SEPARATOR is its label plus air, which is the TUI's own
				// idiom and the reason the label survives at all: without it the
				// result's first line reads as one more argument ("exit code: 0" under
				// "command: …"), which is the one ambiguity two boxes did solve. It is
				// also the fact design round 1 measured as missing: the label is the
				// thing a capped input block used to push off the pane.
				<div
					className={cn(input.length > 0 && "mt-3")}
					data-detail-section="output"
				>
					<span
						className={cn(
							"mb-1 block text-meta",
							isError && !interrupted ? "text-danger" : "text-ink-dim",
						)}
					>
						{interrupted
							? t("ui.chat.canonical.tool_row.detail_section.interrupted")
							: isError
								? t("ui.chat.canonical.tool_row.detail_section.error")
								: t("ui.chat.canonical.tool_row.detail_section.output")}
					</span>
					{/* The result body is user content: shell output, file text
					    (review round 1, Q2). The section label above stays countable. */}
					<div
						ref={outputRef}
						className={cn(SECTION_MAX, "overflow-auto", USER_CONTENT_CLASS)}
					>
						{structured ? (
							<DetailLines lines={structured} section="result-json" />
						) : (
							// Verbatim, and deliberately NOT wrapped: `whitespace-pre` keeps a
							// shell result's own columns intact, which is the TUI's rule for an
							// output body too ("one output line is one row … never reflows").
							// The section scrolls sideways instead of reflowing a table.
							<pre
								className={cn(
									"whitespace-pre font-mono",
									isError && !interrupted ? "text-danger" : "text-ink",
								)}
							>
								{output}
							</pre>
						)}
					</div>
					<Remainder
						lines={outputBelow.lines}
						overflowing={outputBelow.overflowing}
					/>
				</div>
			)}
		</div>
	);
};

/**
 * A Team Bridge (`bridge`) call's expansion, in the reader's order.
 *
 * WHY NOT `ToolDetail`. The generic pane prints the arguments as `key: value`
 * lines and then the result, which for a post is `op: channel_post`,
 * `channel_id: bcv_…`, `body: …` and a one-line machine receipt. What the
 * reader opened the row to learn is WHERE it went, WHAT was said and WHETHER
 * it landed - so those lead, in that order:
 *
 * 1. the target headline (`Direct message to Ada`, `#release`);
 * 2. the body, rendered as the Team Bridge page renders it
 *    (`TeamBridgeMarkdown`: a teammate's markdown, with images inert as text);
 * 3. the outcome sentence (`Posted at seq 42`; a refusal's code and error; or
 *    the delivery note - inbox-only, awaiting acceptance, unconfirmed);
 * 4. the machine fields and the raw result, behind a quiet `Details`
 *    disclosure (the `TurnSummary` form: trailing chevron), so the ids a
 *    developer needs are one click away and never the first thing a person
 *    reads.
 *
 * Same ground and face rules as `ToolDetail` (§E5: `sunken`, no border; the
 * reader's sentences in sans, the machine payload in mono).
 */
export const BridgeDetail: FC<{
	view: Pick<
		BridgeRowView,
		"headline" | "body" | "outcome" | "internals" | "raw"
	>;
	isError: boolean;
	/** Admitted incoming media uses the same pane without fabricating tool tokens. */
	children?: ReactNode;
	/** The delivery note, which outranks the plain outcome sentence. */
	note?: ReactNode;
}> = ({ view, isError, note = null, children }) => {
	const outcome = note ?? view.outcome;
	const hasInternals = view.internals.length > 0 || Boolean(view.raw);
	return (
		<div
			className={cn(
				"flex w-full flex-col gap-2 rounded-md bg-sunken p-3 font-sans text-body-sm",
			)}
			data-bridge-detail=""
		>
			{view.headline ? (
				<div
					className={cn("font-medium text-ink")}
					data-detail-section="bridge-target"
				>
					{view.headline}
				</div>
			) : null}
			{view.body ? (
				<div
					className={cn(SECTION_MAX, "overflow-auto text-ink")}
					data-detail-section="bridge-body"
				>
					<TeamBridgeMarkdown>{view.body}</TeamBridgeMarkdown>
				</div>
			) : null}
			{outcome ? (
				<div
					className={cn(
						"whitespace-normal",
						isError ? "text-danger" : "text-ink-muted",
					)}
					data-detail-section="bridge-outcome"
				>
					{outcome}
				</div>
			) : null}
			{children}
			{hasInternals ? (
				<Disclosure
					chevron="trailing"
					/*
					 * `Details` is the ONLY route to the ids, so its chevron is a
					 * control's indicator, not trace chrome: the default `ink-disabled`
					 * measured 2.43:1 light / 2.49:1 dark on `sunken`, under the 3:1
					 * non-text floor (design round 1, D3). `ink-dim` is the label's own
					 * ink (5.03:1 / 6.58:1) - the `chevronClassName` precedent the
					 * settings and mesh disclosures already use.
					 */
					chevronClassName="text-ink-dim"
					summary={
						<span className={cn("text-ink-dim text-meta")}>
							{t("ui.chat.canonical.tool_row.bridge.detail.details")}
						</span>
					}
					triggerData={{ "data-detail-section": "bridge-details" }}
				>
					<div
						className={cn(
							SECTION_MAX,
							"overflow-auto pt-1 font-mono text-mono-sm",
						)}
					>
						{view.internals.map((line) => (
							<DetailLineRow
								key={line.key}
								line={{ key: line.key, value: line.value, depth: 1 }}
							/>
						))}
						{view.raw ? (
							<pre
								className={cn(
									"mt-2 whitespace-pre-wrap break-words font-mono text-ink-dim",
									USER_CONTENT_CLASS,
								)}
							>
								{view.raw}
							</pre>
						) : null}
					</div>
				</Disclosure>
			) : null}
		</div>
	);
};
