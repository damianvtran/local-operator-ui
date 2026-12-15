/**
 * The one disclosure idiom for agent work.
 *
 * docs/branding.md § 7: "Prefer one disclosure idiom app-wide. Two competing
 * expand/collapse patterns is a bug, not a style choice." This replaces both
 * former idioms — `ExpandableActionElement` (tinted card with a collapse bar)
 * and `CollapsibleMessage` ("Show technical details" in accent text) — and is
 * the only expander the trace hierarchy uses: tool detail, reasoning, and
 * security-check payload all sit behind it, closed by default.
 *
 * Deliberately minimal:
 * - The chevron swaps instantly rather than rotating: § 5 permits transform
 *   transitions only for entrances, and a rotate-on-toggle is not one.
 * - Content normally mounts only while open. Opt-in animated disclosures
 *   (individual tool rows and text-only aggregate folds/turn bars) mount their
 *   180ms intrinsic-grid wrapper lazily on open, retain children only during
 *   the closing transition, and unmount wrapper and payload afterward — so
 *   closed rows carry zero extra DOM and zero media-query listeners.
 * - Focus comes from the global `:focus-visible` outline in styles/index.css;
 *   nothing is redeclared here.
 * - The trigger's geometry and the expanded content's are the component's,
 *   not the caller's. There is no `contentClassName`: four call sites had it
 *   and invented three different treatments of the same idiom in one vertical
 *   column — two rule weights and no rule — which is the composition half of
 *   the "one disclosure idiom" rule above. A fifth call site inherits instead
 *   of choosing.
 * - Disclosed content is indented by one chevron column and carries **no left
 *   rule**. The indent already says the content belongs to the row above, so
 *   by § 2's boundary test the rule loses no information and § 5's "remove a
 *   border before you tighten the spacing" applies. It also keeps the trace
 *   column from growing another vertical edge.
 */

import { TEXT_SURFACE_ATTR } from "@shared/components/ui/text-surface";
import { useMediaQuery } from "@shared/hooks/use-media-query";
import { cn } from "@shared/lib/utils";
import { ChevronDown, ChevronRight } from "lucide-react";
import {
	type KeyboardEvent as ReactKeyboardEvent,
	type MouseEvent as ReactMouseEvent,
	type ReactNode,
	useEffect,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { Tooltip } from "./tooltip";

export type DisclosureProps = {
	/**
	 * The always-visible trigger content. For a trace line this is the line
	 * itself; for a quiet disclosure it is a short text label. An inline
	 * summary can compose the mark into its paint box without taking over
	 * the trigger's behavior. A static row passes no mark.
	 */
	summary: ReactNode | ((inlineMark: ReactNode) => ReactNode);
	/**
	 * Content revealed when open (retained briefly during an opted-in exit),
	 * and optional only because the `disabled` branch cannot render it — a caller
	 * with nothing to disclose would otherwise have to pass `children={null}`,
	 * which is the type describing a shape the component does not have. Omit
	 * it only together with `disabled`.
	 */
	children?: ReactNode;
	/**
	 * Initial open state. Default closed, per § 7 — detail is one click away.
	 *
	 * IGNORED when `open` is supplied: the caller owns the state then.
	 */
	defaultOpen?: boolean;
	/**
	 * Opt-in 180ms intrinsic-grid height/opacity disclosure motion. The animated
	 * wrapper mounts lazily on open and unmounts once the closing transition
	 * settles, so closed rows keep zero hidden payloads and zero media-query
	 * listeners.
	 */
	animate?: boolean;
	/**
	 * CONTROLLED open state, for the one caller whose state the APP has to change
	 * as well as the reader: the trace fold condenses its finished sections, and a
	 * second open-state owner is exactly how a disclosure and its caller end up
	 * disagreeing about whether it is open.
	 *
	 * Uncontrolled by default — a caller that passes nothing keeps the state
	 * inside this component exactly as before — and when supplied the component
	 * becomes controlled in the React sense: `open` is the state, and every
	 * requested change is reported through `onOpenChange` rather than applied
	 * here. The chevron follows `open` either way, so the two cannot render a
	 * state the caller did not ask for.
	 */
	open?: boolean;
	/**
	 * Chevron placement. `leading` (default) is the app idiom; `trailing` is
	 * for full-width rows whose leading slot already carries an icon; `inline`
	 * keeps the trigger full-width for a generous full-row hover/click target
	 * while placing the chevron directly beside the summary text rather than
	 * pinned to the far trailing edge.
	 */
	chevron?: "leading" | "trailing" | "inline";
	/** Extra classes on the outer wrapper. */
	className?: string;
	/**
	 * Extra classes on the trigger button: layout, ink and hover ground.
	 *
	 * Ink counts as well as layout, and that is worth stating rather than leaving to
	 * be discovered: a caller whose chip must sit among controls of one species
	 * legitimately overrides the row's resting ink to match theirs, and `cn`'s
	 * last-wins makes that deterministic. The composer's status row is that caller
	 * (`text-ink-muted hover:text-ink`), argued in `docs/composer-status-tabs.md`
	 * § 4.1: a second ink prop for one call site would be a bigger change than the
	 * override it replaces. What this prop is NOT for is the trigger's SIZE - a
	 * different row height belongs on `rowClassName`, which reaches both branches.
	 */
	triggerClassName?: string;
	/**
	 * Extra classes on the CHEVRON SLOT, for a caller whose mark is not a trace chip.
	 *
	 * The slot is painted `ink-disabled` below, which is right for the trace
	 * hierarchy this primitive was built for: a chevron beside a message is chrome.
	 * It is wrong for a caller whose chevron is the surface's ONLY affordance, and
	 * measurably so rather than by taste — `ink-disabled` is the one role exempt
	 * from every contrast floor (a disabled control that meets 4.5:1 does not read
	 * as disabled), so a section header's chevron measured 2.70:1 dark / 2.80:1
	 * light against this repo's 3:1 non-text floor for a mark that carries state
	 * (design round 1, D1). The prop exists so that caller can fix its own mark
	 * WITHOUT repainting the trace hierarchy's, which is what a change to the line
	 * below would have done.
	 */
	chevronClassName?: string;
	/**
	 * Where the trigger's marks sit against a wrapping summary. Default
	 * `center`; `firstLine` pins them to the summary's first line (see
	 * `FIRST_LINE_MARK`).
	 */
	summaryAlign?: SummaryAlign;
	/**
	 * DATA HOOKS FOR THE ELEMENT THAT PAINTS THE ROW'S GROUND, in both branches.
	 *
	 * One caller needs this: the transcript's tool row marks a running row
	 * `data-glass-state="running"` so window glass can paint its state ground as a
	 * relative ink overlay instead of an opaque slab (`styles/index.css`). The
	 * marker has to sit on the element the GROUND class sits on, and which element
	 * that is differs between the branches, so a prop on the caller's wrapper would
	 * paint the wrong box (or tint the expanded detail).
	 */
	triggerData?: Record<`data-${string}`, string>;
	/**
	 * Extra classes on the ROW BOX, applied in both the interactive and the
	 * `disabled` branch.
	 *
	 * This exists for one reason: a caller that needs a different row HEIGHT
	 * needs it on both branches, and `triggerClassName` structurally cannot
	 * reach the `disabled` one. A dense list (the transcript's tool ledger) mixes
	 * rows that have output to disclose with rows that have none, and if only the
	 * first kind tightened, the column would alternate between two heights — the
	 * exact defect the shared `ROW` constant below exists to prevent.
	 *
	 * Scoped override, NOT a new default: `ROW`'s `min-h-6` is the app-wide
	 * disclosure idiom and other surfaces depend on it. Pass this only when the
	 * row type genuinely has its own density, and pass the same value from every
	 * call site that paints that row type.
	 */
	rowClassName?: string;
	/**
	 * Renders the summary as a static row when there is nothing to reveal —
	 * same height, same chevron gutter, no button and no hover. A list that
	 * mixes expandable and complete rows uses this rather than hand-building
	 * the second kind.
	 */
	disabled?: boolean;
	/**
	 * The trigger's ACCESSIBLE NAME, when the visible summary is abbreviated.
	 *
	 * A summary is a preview: `Goal: <a truncated snippet>` is the whole visible
	 * text, and the value behind the ellipsis has to be readable without
	 * operating the control. The name is where that goes, because it is the one
	 * string a screen reader reads before the press and the pointer reads on
	 * hover beside `triggerTooltip`.
	 *
	 * Not a `title` and not a second visible line: the trigger is a 24px chip and
	 * a `title` answers neither keyboard focus nor the app's own tooltip idiom.
	 */
	triggerLabel?: string;
	/**
	 * The app's tooltip over the TRIGGER, for the same class of caller.
	 *
	 * The primitive owns the button, so a caller whose summary truncates cannot
	 * attach `Tooltip` to it from outside — the wrapper this component renders is
	 * the caller's flex ITEM, and a tooltip anchored there would answer for the
	 * empty space beside the chip as well as for the chip. Passing the content
	 * here is the only way to put the app's tooltip on the control without
	 * reimplementing the trigger, which `docs/branding.md` § Disclosure forbids
	 * outside the two named button-in-button cases.
	 */
	triggerTooltip?: ReactNode;
	/**
	 * Applied to the `triggerTooltip` panel, not to the trigger.
	 *
	 * THE CONTENT IS THE CALLER'S, SO ITS MEASURE IS TOO (design review round 2,
	 * D4). `triggerTooltip` here carries the value the summary had to truncate — the
	 * goal, a to-do's text — which is unbounded by construction, exactly the defect
	 * the composer row's own `TOOLTIP_CLAMP` (`line-clamp-4`) exists for on the
	 * dismiss beside it: a 1956px goal at `TooltipContent`'s `max-w-64` is ~8 lines
	 * drawn over the composer in a 172px column. It stays a per-call prop rather than
	 * a default on this primitive because the measure is a claim about the CONTENT,
	 * which only the caller knows — the app's other disclosures pass strings that
	 * cannot reach four lines, and a primitive-wide clamp would be a claim they never
	 * made.
	 */
	tooltipClassName?: string;
	/**
	 * A control that belongs to the TRIGGER'S OWN LINE, rendered after it inside
	 * this component's ROOT — so the disclosed body stays below both.
	 *
	 * WHY THE ROOT AND NOT THE TRIGGER. A second control on the trigger's line cannot
	 * be a child of the trigger (a `<button>` inside a `<button>` is invalid markup
	 * and unreachable in some engines), and it cannot be the caller's own sibling of
	 * this component either: the body is rendered HERE, so any box that wrapped the
	 * trigger and the control would wrap the body too, and the caller then has a
	 * choice between a line that wraps (which tears the control off the words the
	 * moment the trigger is clamped — measured: the ✕ landed beside the body) and one
	 * that does not (which cannot give the body its own line at all).
	 *
	 * So the pair shares a row INSIDE the root, the row is the smallest common
	 * ancestor of the trigger and its control, and the row — not the caller's flex
	 * item — is therefore what a hover/focus reveal is keyed to: `group` is applied
	 * here, which is what keeps a revealed control appearing beside the words it acts
	 * on instead of at the item's far edge (design review round 1's D1, UX's U4/U5).
	 *
	 * Opt-in, so every call site that passes nothing renders exactly the DOM it
	 * rendered before. The caller owns the control's own reveal classes, its tooltip
	 * and its label; this prop only decides WHERE it sits.
	 *
	 * IT IS DROPPED BY THE `disabled` BRANCH, and that is stated here rather than left
	 * to be discovered (agent review round 2, NIT 3): that branch returns early with
	 * no trigger to sit beside, and a caller passing both would lose its control with
	 * no type error and no warn. No call site does today and the composer never sets
	 * `disabled` — the branch exists for rows with nothing to disclose, which have no
	 * trailing control either — so the pair is documented rather than made exclusive:
	 * a type-level refusal would have to name a shape this prop genuinely does not
	 * care about, and the honest statement is that `trailing` belongs to the
	 * interactive branch only.
	 *
	 * THE NO-OVERLAP CLAIM IS CHECKED, and the check is two greps rather than a trust
	 * in this comment (agent review round 3, NIT 3): `grep -rn 'trailing=' src/renderer/src`
	 * returns exactly one call site — this row's goal chip, which passes no `disabled` —
	 * and `disabled=` on a `<Disclosure>` appears only in the trace rows and the
	 * run-detail rows, none of which has a `trailing` control. Re-run those two before
	 * relying on the pair, and if a third caller ever genuinely needs both, this is
	 * where the guard belongs rather than a third paragraph of prose.
	 */
	/** Optional native `title` tooltip placed directly on the full-width trigger button. */
	triggerTitle?: string;
	/** Optional element pinned to the trailing edge outside the button. */
	trailing?: ReactNode;
	/** Let an independent action follow a natural-width trigger and wrap on narrow rows. */
	wrapTrailing?: boolean;
	/** With an inline chevron, place a second action between the summary
	 * and the mark. The main button's hit area still spans the whole row;
	 * a positioned sibling control owns only its own box. */
	inlineAction?: ReactNode;
	/**
	 * Reports every requested open state, for copy that has to state its VERB and
	 * for the controlled caller above.
	 *
	 * A caller whose `triggerLabel`/`triggerTooltip` names the action needs the
	 * state — `Expand the session goal` collapsed, `Collapse the session goal`
	 * open — and there is no way to derive it from outside without duplicating
	 * the state. Uncontrolled, the report is one-way: it never controls the
	 * component, so the two cannot disagree. Controlled (`open` supplied), the
	 * caller applies the report itself and the two cannot disagree either — the
	 * component renders only what `open` says.
	 */
	onOpenChange?: (open: boolean) => void;
};

const useIsomorphicLayoutEffect =
	typeof window === "undefined" ? useEffect : useLayoutEffect;

// One chevron column: the 14px glyph plus the trigger's 6px gap. Content hangs
// off the chevron the way a tree view indents children by one twisty, not off
// whatever the summary happens to start with — a summary that also carries an
// identity glyph (the trace rows do) pushes its text further right, and a
// shared primitive cannot depend on a feature's rail width to stay aligned.
// A trailing chevron leaves no leading gutter, so the content is flush.
const CONTENT_INDENT = "ms-5";

/**
 * Where a 14px mark sits when a summary WRAPS, so it stays on the first line.
 *
 * A wrapping row's marks used to be centred over the whole block, which put the
 * glyph and the chevron in the middle of their own message: measured at 420px, a
 * three-line incident row carried no mark on its first line at all (both sat on
 * line 2), and in a run of them the gutter zig-zagged line-1, line-2, line-3. In
 * the ledger that reads as the row having no kind.
 *
 * `self-start` puts the mark's top on the line box's top; the half-step lifts it
 * onto that line's optical centre, because a 14px glyph in a 20px line box sits
 * high without it. Exported rather than written twice: the row's own identity
 * glyph and this trigger's chevron share one rail, so they have to share the
 * one number that keeps them on it.
 *
 * THE PAIR THIS NUMBER IS FOR: a `size-3.5` (14px) mark in the ledger's 20px
 * first line box. The mark's size is written in two places — the chevron below
 * and `TraceGlyph` in `trace-rail.tsx` — so a change to either size has to come
 * back here, or both marks sit off the line they were pinned to.
 */
export const FIRST_LINE_MARK = "self-start mt-0.5";

/**
 * How a trigger's own marks sit against its summary.
 *
 * `center` is the default and is right for a one-line summary. `firstLine`
 * exists for the rows whose summary IS a message and therefore wraps: there the
 * mark belongs on the line carrying the label, not adrift in the middle of the
 * paragraph.
 */
export type SummaryAlign = "center" | "firstLine";

// The row box, shared by the trigger and the `disabled` branch. A trace line
// that has finished sits directly above one still running, so a row with
// nothing to reveal has to be the same height and start on the same rail as
// one that does; keeping both branches on this constant is what stops that
// from being two numbers maintained by hand in two files.
//
// `min-h-6` + `py-0.5` is the COMFORTABLE default, for disclosures that sit
// alone or in short lists. A caller painting a dense run overrides it through
// `rowClassName` rather than editing this line — see that prop's docs.
const ROW = "flex min-h-6 w-full items-center gap-1.5 py-0.5 text-start";

export const Disclosure = ({
	summary,
	children,
	defaultOpen = false,
	animate = false,
	open,
	chevron = "leading",
	className,
	triggerClassName,
	triggerData,
	chevronClassName,
	summaryAlign = "center",
	rowClassName,
	disabled = false,
	triggerLabel,
	triggerTitle,
	triggerTooltip,
	tooltipClassName,
	trailing,
	wrapTrailing,
	inlineAction,
	onOpenChange,
}: DisclosureProps) => {
	const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen);
	/*
	 * One open state, two owners. Uncontrolled, `open` is undefined and the state
	 * lives here; controlled, the caller's prop is the state and this component
	 * only ever REPORTS a requested change. Every toggle path routes through
	 * `requestOpen` so the two modes cannot diverge by one of the branches
	 * forgetting which one it is in.
	 */
	const isControlled = open !== undefined;
	const isOpen = isControlled ? open : uncontrolledOpen;
	const requestOpen = (next: boolean) => {
		if (!isControlled) setUncontrolledOpen(next);
		onOpenChange?.(next);
	};
	/*
	 * Lazy-mount gate for `AnimatedDisclosureBody`. Closed rows at rest mount
	 * neither the grid wrapper nor its `matchMedia` listener; when an animated
	 * disclosure closes, `exiting` keeps the wrapper alive across that commit
	 * until `grid-template-rows` `transitionend` (or the 240ms fallback /
	 * reduced-motion fast path) calls `handleExitComplete`.
	 *
	 * `entering` is true only when opening from a closed animated state so
	 * initially open rows (`defaultOpen` / restored open) and media-bearing
	 * folds whose `animate` flips `false -> true` on open still mount expanded
	 * atomically.
	 */
	const [bodyMotion, setBodyMotion] = useState<{
		prevOpen: boolean;
		prevAnimate: boolean;
		exiting: boolean;
		entering: boolean;
	}>({
		prevOpen: isOpen,
		prevAnimate: animate,
		exiting: false,
		entering: false,
	});
	const canAnimateBody = animate && !disabled && children != null;
	if (
		bodyMotion.prevOpen !== isOpen ||
		bodyMotion.prevAnimate !== animate ||
		(!canAnimateBody && bodyMotion.exiting)
	) {
		const opening = !bodyMotion.prevOpen && isOpen;
		const closing = bodyMotion.prevOpen && !isOpen;
		setBodyMotion({
			prevOpen: isOpen,
			prevAnimate: animate,
			exiting: Boolean(
				canAnimateBody && (closing || (!isOpen && bodyMotion.exiting)),
			),
			entering: Boolean(canAnimateBody && bodyMotion.prevAnimate && opening),
		});
	}
	const handleExitComplete = () => {
		setBodyMotion((prev) =>
			prev.prevOpen || !prev.exiting ? prev : { ...prev, exiting: false },
		);
	};
	/*
	 * Fade the chevron in when a static row (`disabled: true`, e.g. a composing
	 * tool call before args/output arrive) becomes expandable after mount.
	 * Derived during render so the chevron paints its fade in the same commit
	 * with zero extra layout-effect re-render, and never plays on initial mount.
	 */
	const [chevronMotion, setChevronMotion] = useState<{
		prevDisabled: boolean;
		revealed: boolean;
	}>({ prevDisabled: disabled, revealed: false });
	if (chevronMotion.prevDisabled !== disabled) {
		setChevronMotion({
			prevDisabled: disabled,
			revealed: chevronMotion.prevDisabled && !disabled,
		});
	}
	const chevronRevealed = chevronMotion.revealed;
	const contentId = useId();
	const buttonRef = useRef<HTMLButtonElement>(null);
	// The chevron slot, and the mark inside it, take the first line's height when
	// the summary wraps — see `FIRST_LINE_MARK`.
	const mark = cn("shrink-0", summaryAlign === "firstLine" && FIRST_LINE_MARK);
	/*
	 * Only ever OVERRIDES `ROW`'s own `items-center`, and only when the summary
	 * wraps. A `cn` that restated the default emitted a different class string on
	 * every tool row — tailwind-merge normalised it, so the pixels were the same,
	 * but a markup diff then looked like a change nothing had caused (round 2's
	 * Q4).
	 */
	const rowAlign = summaryAlign === "firstLine" ? "items-start" : null;

	/*
	 * A text gesture must not toggle the row; a click on the row's chrome must.
	 *
	 * The gesture decides, not the selection:
	 *
	 * - A press on a TEXT SURFACE the summary marked that ends with a selection
	 *   live was the user dragging across the message or pressing inside a
	 *   selection they had already made. The row is not what they clicked, so that
	 *   click does not toggle it. Every part of a summary that reads as text is
	 *   marked — the narration, the `object` slot and the verb label — so a drag
	 *   across a row is suppressed throughout it (round 3's U17).
	 * - A click on the chrome around that text — chevron, gutter — IS a row action
	 *   and toggles with the selection live: a reader who has just copied a message
	 *   has to be able to collapse the row under it. The LABEL is text now, not
	 *   chrome, so it behaves like the narration: a press on it with a selection
	 *   live is suppressed. That is the trade U17 took to make the row copy whole.
	 * - The FIRST click of a double-click cannot be told from a single click at the
	 *   moment it fires, so it toggles, and the SECOND PRESS takes that back
	 *   (`onMouseDown`, where `detail > 1`) — which leaves the row exactly as it
	 *   was, and the word the gesture selected selected, because the narration node
	 *   does not move. It is the press and not the `dblclick` because Chrome
	 *   dispatches the press even when the release lands outside this trigger,
	 *   which `dblclick` never does (round 4's R12). A double-click that is NOT on
	 *   a text surface is two ordinary toggles that cancel out on their own, so it
	 *   is left alone.
	 * - The keyboard path is not gated at all (below): a reader with a selection
	 *   had a row that ignored the mouse AND Enter, with no way out.
	 *
	 * The first version of this guard asked `window.getSelection()` on a plain
	 * `onClick`, which has neither of those properties: `select-none` chrome never
	 * clears a selection, so the state that suppressed the click was preserved by
	 * the suppression itself and the row swallowed every click and every keypress
	 * until something else cleared it.
	 */
	const pressOnText = useRef(false);
	/*
	 * Whether a selection was live when the press landed, which is NOT the same
	 * question as whether one is live when the click fires: a mousedown inside a
	 * selection collapses it, so the click that ends that gesture is exactly the
	 * one with no selection left to test. Reading it here is what stops that
	 * click from toggling the row as well as collapsing the selection — one
	 * action per click (round 2's requirement 6).
	 */
	const heldSelection = useRef(false);
	const undo = useRef<boolean | null>(null);

	/**
	 * Whether a press landed on a text surface the summary marked as such.
	 *
	 * `[data-text-surface]` rather than a `user-select` query, deliberately: the
	 * question is "is this part of the summary something a reader can select and
	 * copy?", and a computed style answers a different one — it said `text` for
	 * the narration and `none` for the label beside it, which is how a drag
	 * across a row came to copy everything except the label that says what the
	 * row IS (round 3's U17). The marker is the summary's own statement of which
	 * parts are text, so making the label selectable does not re-open U7.
	 */
	const isTextSurface = (target: EventTarget | null): boolean => {
		for (
			let node = target instanceof Element ? target : null;
			node && node !== buttonRef.current;
			node = node.parentElement
		) {
			if (node.hasAttribute(TEXT_SURFACE_ATTR)) return true;
		}
		return false;
	};

	const onMouseDown = (event: ReactMouseEvent<HTMLButtonElement>) => {
		pressOnText.current = isTextSurface(event.target);
		heldSelection.current = Boolean(window.getSelection()?.toString());
		/*
		 * Where the toggle a multi-click has to take back is undone, and why it is
		 * here rather than on `dblclick`:
		 *
		 * - a press that STARTS a gesture (`detail <= 1`) invalidates any toggle an
		 *   earlier one left pending, so nothing stale is taken back later;
		 * - a SECOND press on the same text (`detail > 1`) is that gesture's
		 *   continuation, and Chrome dispatches this `mousedown` even when the
		 *   release lands outside the trigger — the residual a `dblclick` handler
		 *   cannot reach, because that event fires only when the whole gesture
		 *   stays inside the trigger. Measured: the second press arrives with
		 *   `detail` 2, and without this the row is left toggled.
		 */
		if (event.detail <= 1) {
			undo.current = null;
			return;
		}
		if (pressOnText.current && undo.current !== null) {
			requestOpen(undo.current);
			undo.current = null;
		}
	};

	const onClick = (event: ReactMouseEvent<HTMLButtonElement>) => {
		/*
		 * `detail === 0` is the click the browser synthesises from Enter or Space
		 * on a focused button. The keyboard must never be gated on what happens to
		 * be selected — that was round 2's U8, where a live selection left the row
		 * unreachable by mouse and by key alike.
		 */
		const fromKeyboard = event.detail === 0;
		const selecting =
			heldSelection.current || Boolean(window.getSelection()?.toString());
		/*
		 * `detail > 1` is the second or later click of a MULTI-click, and on text
		 * that gesture is always a selection (a word, then a paragraph). The first
		 * click of it cannot be told from a single click when it fires, so the row
		 * may have toggled — `onMouseDown` has already taken that back — and this
		 * click must not toggle again, or a double-click ends with one net toggle,
		 * which is what the earlier round's guard did (measured: closed ->
		 * double-click -> open).
		 */
		if (
			!fromKeyboard &&
			pressOnText.current &&
			(selecting || event.detail > 1)
		) {
			return;
		}
		undo.current = isOpen;
		// Preserve the upstream composer's state report after the selection guard
		// accepts a toggle. Keep callbacks outside React's replayable updater.
		requestOpen(!isOpen);
	};

	/**
	 * The only keyboard exit a reader with a selection has.
	 *
	 * `select-none` chrome never clears a selection by itself and a focused
	 * button gets no native cancel from Escape, so without this the reader's
	 * selection is stuck until they click somewhere: round 2's U8 measured
	 * Escape leaving an 82-character selection intact. Scoped to a selection this
	 * trigger OWNS, so Escape is not taken from the rest of the app.
	 */
	const onKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
		if (event.key !== "Escape") return;
		const selection = window.getSelection();
		if (!selection || selection.isCollapsed) return;
		if (!buttonRef.current?.contains(selection.anchorNode)) return;
		// Claimed: this press is the selection's. Without it the same Escape also
		// closed the route that owns this trigger (round 1: R4).
		event.preventDefault();
		selection.removeAllRanges();
	};

	// The chevron slot is reserved rather than dropped: losing 20px of gutter
	// is exactly the jog this shares a constant to avoid. Interactive
	// affordances come off, and `triggerClassName` is not applied — a hover
	// ground on a row that does not respond to a click is a lie. `triggerLabel`
	// and `triggerTooltip` come off with it and for the same reason: there is no
	// control here for a name to name or a tooltip to describe.
	if (disabled) {
		return (
			<div
				{...triggerData}
				className={cn(
					"transition-colors duration-fast ease-out-quart",
					className,
				)}
			>
				<div className={cn(ROW, rowAlign, "text-ink-dim", rowClassName)}>
					{chevron === "leading" && (
						<span className={cn("size-3.5", mark)} aria-hidden={true} />
					)}
					<span
						className={cn("min-w-0", chevron === "inline" ? "flex" : "flex-1")}
					>
						{typeof summary === "function" ? summary(null) : summary}
					</span>
				</div>
			</div>
		);
	}

	const split = chevron === "inline" && !!inlineAction;
	const composeInline = chevron === "inline" && typeof summary === "function";
	const glyph = isOpen ? (
		<ChevronDown className="size-3.5" aria-hidden={true} />
	) : (
		/*
		 * The closed chevron points along the inline axis; the open one is vertical
		 * and direction-neutral. Mirrored so the collapsed row's glyph points into
		 * the text in both directions (design round 1, D3).
		 */
		<ChevronRight className="size-3.5 rtl:-scale-x-100" aria-hidden={true} />
	);
	const trailingMark = (
		<span
			className={cn(
				"flex text-ink-disabled",
				split && "pointer-events-none",
				mark,
				chevronRevealed && "lo-tool-state-fade",
				chevronClassName,
			)}
		>
			{glyph}
		</span>
	);

	/*
	 * The trigger, built ONCE and placed by `trailing` below rather than written in
	 * both branches: two copies of a control this dense is how one of them stops
	 * receiving a fix.
	 */
	const trigger = (
		<Tooltip content={triggerTooltip} side="top" className={tooltipClassName}>
			<button
				type="button"
				{...triggerData}
				// Marks uncontrolled disclosures so transcript virtualization can lease
				// only rows the user actually toggled off their default open state.
				data-lo-uncontrolled-disclosure={
					isControlled
						? undefined
						: uncontrolledOpen !== defaultOpen
							? "toggled"
							: ""
				}
				aria-expanded={isOpen}
				// Non-animated bodies unmount closed; never reference an absent
				// target. Animated bodies likewise expose the relationship only open.
				aria-controls={isOpen && children != null ? contentId : undefined}
				aria-label={triggerLabel}
				aria-describedby={split ? `${contentId}-action` : undefined}
				title={triggerTitle}
				ref={buttonRef}
				onMouseDown={onMouseDown}
				onClick={onClick}
				onKeyDown={onKeyDown}
				className={cn(
					"cursor-pointer select-none",
					"text-ink-dim transition-colors duration-fast ease-out-quart hover:text-ink-muted",
					split
						? "flex min-w-0 text-start before:absolute before:inset-0 focus-visible:outline-none"
						: cn(
								ROW,
								chevron === "inline" && "min-w-0",
								rowAlign,
								rowClassName,
								triggerClassName,
							),
				)}
			>
				{chevron === "leading" && (
					<span
						className={cn(
							"flex text-ink-disabled",
							mark,
							chevronRevealed && "lo-tool-state-fade",
							chevronClassName,
						)}
					>
						{glyph}
					</span>
				)}
				<span
					className={cn("min-w-0", chevron === "inline" ? "flex" : "flex-1")}
				>
					{typeof summary === "function"
						? summary(composeInline && !split ? trailingMark : null)
						: summary}
				</span>
				{!split &&
					!composeInline &&
					(chevron === "trailing" || chevron === "inline") &&
					trailingMark}
			</button>
		</Tooltip>
	);

	return (
		<div
			className={cn(
				"transition-colors duration-fast ease-out-quart",
				className,
			)}
		>
			{/*
			 * ONE ROW WHEN THERE IS A TRAILING CONTROL, the trigger alone otherwise — and
			 * the branch is on `trailing` rather than always wrapping so that every other
			 * call site's markup is byte-identical to what it was.
			 *
			 * `group` is here, on the trigger's own line, and not on the caller's wrapper: the
			 * pair is what a hover or a focus reveals together, and this row is the smallest
			 * box that holds both. Read it for what it is (design review round 2, D8, which
			 * corrected the claim this comment first made): the row is a BLOCK-level box
			 * inside the caller's root, so its box IS the caller's item content box when that
			 * root fills the item — which is the composer's case — and the reveal still
			 * reaches the item's blank stretch. What the placement guarantees is that the
			 * SCOPE is the primitive's own markup rather than whatever wrapper a caller
			 * happens to draw: no call site can widen it without changing this component.
			 */}
			{split ? (
				<div
					className={cn(
						ROW,
						rowAlign,
						rowClassName,
						triggerClassName,
						"relative has-[>button:focus-visible]:outline-solid has-[>button:focus-visible]:outline-2 has-[>button:focus-visible]:outline-accent has-[>button:focus-visible]:-outline-offset-2",
					)}
				>
					{trigger}
					{/* Give a short target its natural width before truncating the
					    activity; leave room for the primary control on long names. */}
					<span
						id={`${contentId}-action`}
						className="pointer-events-none inline-flex min-w-0 max-w-3/5 shrink-0 items-center gap-1.5"
					>
						{inlineAction}
					</span>
					{trailingMark}
				</div>
			) : trailing ? (
				<div
					className={cn(
						"group flex items-center",
						wrapTrailing && "flex-wrap gap-x-4",
					)}
				>
					{trigger}
					{trailing}
				</div>
			) : (
				trigger
			)}
			{/*
			 * NO CONTENT BOX WITHOUT CONTENT, and that is a fix rather than a
			 * tidiness pass. `isOpen` alone used to render the box: a caller with
			 * nothing to disclose (a section header — its rows are the SECTION's, one
			 * level out) then announced `aria-controls` at a `display: none` element
			 * that holds nothing, so all 18 headers told assistive tech they
			 * controlled a region that does not exist (design round 1, D8). The
			 * empty `mt-1 pb-1` box also cost every open header 8px, which the one
			 * such caller patched at its own call site with `[&>div:empty]:hidden`.
			 * Gating both the box and the attribute on `children` removes the false
			 * relationship, the 8px, and the workaround. */}
			{animate && children != null ? (
				isOpen || bodyMotion.exiting ? (
					<AnimatedDisclosureBody
						id={contentId}
						open={isOpen}
						initialExpanded={!bodyMotion.entering}
						indent={chevron === "leading"}
						onExitComplete={handleExitComplete}
					>
						{children}
					</AnimatedDisclosureBody>
				) : null
			) : isOpen && children != null ? (
				<div
					id={contentId}
					className={cn(
						"mt-1 flex flex-col gap-2 pb-1",
						chevron === "leading" && CONTENT_INDENT,
					)}
				>
					{children}
				</div>
			) : null}
		</div>
	);
};

/**
 * Intrinsic grid sizing avoids measuring a tool payload on every streaming
 * update. The inner min-height/overflow pair lets 0fr really collapse, including
 * its padding; the outer clip prevents a scrollbar during interpolation.
 *
 * Both clips are `overflow-clip`, NOT `overflow-hidden` (PR #1829, design
 * round 3 D1): `hidden` makes each box a SCROLL CONTAINER, so a `sticky`
 * descendant — the full-diff pager's bar inside an open trace fold — pinned
 * against a box that never scrolls and scrolled off with the rows (measured
 * in the child reader: bar at y −2595 while the page's last row was on
 * screen). `clip` paints the same and is not a scroll container, so sticky
 * resolves against the transcript scroller (the `chat-content.tsx` pane-row
 * and `diff-block.tsx` well rule).
 *
 * Mounted lazily by `Disclosure` only while open or exiting, so closed rows
 * subscribe to no media query and carry zero wrapper DOM. Only the exit retains
 * children, and both accessibility gates close immediately, not 180ms later.
 */
const AnimatedDisclosureBody = ({
	id,
	open,
	initialExpanded,
	indent,
	onExitComplete,
	children,
}: {
	id: string;
	open: boolean;
	initialExpanded: boolean;
	indent: boolean;
	onExitComplete: () => void;
	children: ReactNode;
}) => {
	const reduceMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
	const [expanded, setExpanded] = useState(
		open && (initialExpanded || reduceMotion),
	);
	const skipInitialOpenFrames = useRef(open && initialExpanded);
	const exitCompleteRef = useRef(onExitComplete);
	exitCompleteRef.current = onExitComplete;

	useIsomorphicLayoutEffect(() => {
		if (!open) {
			skipInitialOpenFrames.current = false;
			setExpanded(false);
			if (reduceMotion) exitCompleteRef.current();
			return;
		}
		if (reduceMotion || skipInitialOpenFrames.current) {
			skipInitialOpenFrames.current = false;
			setExpanded(true);
			return;
		}
		// A freshly mounted body needs a painted 0fr start before its 1fr target.
		// Two frames avoid a forced layout and cancel cleanly on a rapid reversal.
		let frame = requestAnimationFrame(() => {
			frame = requestAnimationFrame(() => setExpanded(true));
		});
		return () => cancelAnimationFrame(frame);
	}, [open, reduceMotion]);

	useEffect(() => {
		if (open) return;
		if (reduceMotion) {
			exitCompleteRef.current();
			return;
		}
		// transitionend normally releases at 180ms. Hidden tabs/cancelled CSS
		// transitions may never emit it, so bound retention to the motion ceiling.
		const timer = setTimeout(() => exitCompleteRef.current(), 240);
		return () => clearTimeout(timer);
	}, [open, reduceMotion]);

	return (
		<div
			id={id}
			data-disclosure-body="animated"
			aria-hidden={!open}
			// React 18 forwards inert as a string attribute, not a boolean prop.
			{...(!open ? { inert: "" } : {})}
			className={cn(
				"grid overflow-clip transition-[grid-template-rows,opacity] duration-base ease-out-quart motion-reduce:transition-none",
				expanded ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0",
			)}
			onTransitionEnd={(event) => {
				// Nested tool transitions and opacity ending must not truncate height.
				if (
					!open &&
					event.target === event.currentTarget &&
					event.propertyName === "grid-template-rows"
				) {
					exitCompleteRef.current();
				}
			}}
		>
			<div className={cn("min-h-0 overflow-clip")}>
				{(open || !reduceMotion) && (
					<div
						className={cn(
							"flex flex-col gap-2 pt-1 pb-1",
							indent && CONTENT_INDENT,
						)}
					>
						{children}
					</div>
				)}
			</div>
		</div>
	);
};
