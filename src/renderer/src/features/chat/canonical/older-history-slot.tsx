import { Button } from "@shared/components/ui/button";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import {
	type FC,
	type RefObject,
	useCallback,
	useEffect,
	useLayoutEffect,
	useRef,
} from "react";
import {
	ConversationLoadingIndicator,
	conversationLoadingLabel,
} from "./conversation-loading-indicator";

/**
 * The one row above the transcript that says what is happening to its history.
 *
 * Six states share it — an affordance, a load in progress, a failure with its
 * retry, a local window still opening, an unproven end with its own retry, and
 * the start of the conversation — and they share it at ONE HEIGHT. That is the
 * whole reason this is a component rather than a conditional inline in
 * `canonical-transcript`. The row sits directly above the oldest rendered row,
 * so every pixel it changes height by is a pixel the entire conversation below
 * it moves. With paging driven by a click that was a shrug; with paging driven
 * by scrolling it would be a jump, landing at the exact moment the reader is
 * looking at the top of the screen and the transcript is already growing under
 * them.
 *
 * ## Why the height is a floor with a clamp, not a bare fixed height
 *
 * `h-7` alone fixes the BOX and says nothing about its content. The failure
 * line's copy has an intrinsic width of ~258px, and the transcript's content box
 * is 252px at the app's own minimum window (800px floor, minus the 220px rail,
 * minus the 280px chat list, minus `p-4` and the reserved scrollbar gutter). So
 * at a width the app explicitly supports the copy wrapped to two lines and
 * measured 34.78px inside a 28px box, crossing the row's own bottom rule — the
 * component's one invariant, broken by the one state that most needs to be read.
 *
 * The fix is a single row that cannot wrap (`min-w-0` + `truncate` on the text,
 * `shrink-0` on the control) plus `title` for the full sentence. Truncation is
 * the right trade here and not a dodge: the retry control stays fully visible at
 * every width, which is the part the reader must be able to act on, and the
 * sentence degrades from its middle rather than the layout degrading. The
 * stories render the failure state at the app-minimum width precisely so the
 * next reviewer sees this rather than deriving it.
 *
 * ## Why the button stays enabled while loading
 *
 * A `disabled` button cannot hold focus: Chrome blurs it to `<body>` the moment
 * the attribute lands, so a keyboard reader who activated the affordance lost
 * their place mid-load and the next Tab started from the top of the document.
 * That defeated the stated reason for keeping a Button here at all. It is
 * `aria-disabled` instead, with the click ignored while a page is in flight —
 * focus survives, and the label is free to paint at a readable ink role rather
 * than at the disabled-control exemption.
 *
 * ## Which arms are a control and which are a statement
 *
 * An idle or windowed row offers the same “Load earlier messages” Button. A
 * condensed transcript can leave the windowed row in view with little or no
 * room to scroll; the reader need not know which gesture or source reveals
 * more. The pump still spends a deliberate press on local rows first.
 * The page action keeps its node while loading or retrying a live failure;
 * unproven history has its own retry. When the windowed transport is down,
 * its statement makes no promise of a fetch; the exhausted row has nothing
 * left to operate. All arms keep the same box.
 */

export type OlderHistoryState =
	/** More durable history exists and nothing is in flight. */
	| "idle"
	/** A durable page is being fetched. */
	| "loading"
	/** The last durable page failed; the action is still operable. */
	| "failed"
	/** Rows are held back by the render window only; no round trip is needed. */
	| "windowed"
	/** Every row this conversation has is mounted. */
	| "exhausted"
	/**
	 * The end claim is UNPROVEN (remote-load-hydration): `has_more` says the
	 * conversation stops here, but no read has proven it — a stored remote
	 * session's cold open answers from a facade with no owner, and the session
	 * hook refuses to count that answer as proof. Neither arm around this one may
	 * paint: "Start of conversation" is a claim nobody established, "Could not
	 * load" a failure nobody observed. The row states the fact and offers the one
	 * act that can change it: the read again.
	 */
	| "unproven";

export type OlderHistorySlotProps = {
	state: OlderHistoryState;
	/** The reader deliberately reached the proven start of a scrollable transcript. */
	showConversationStart?: boolean;
	/** This short view has never used the reserve and has no scrollable start. */
	compactStartSlot?: boolean;
	/** Lets the pager exclude the reserve from the transcript's scroll extent. */
	slotRef?: RefObject<HTMLDivElement>;
	/**
	 * Which words the `loading` arm says: an ordinary earlier page (`older`, the
	 * default) or, for a peer's conversation whose history is not proven yet, the
	 * sync from that device (`remote`). Only the label changes; the arm is the
	 * same shared `ConversationLoadingIndicator` either way.
	 */
	loadingVariant?: "older" | "remote";
	/**
	 * The session is not live, so a retry cannot succeed and the transcript's
	 * own notice below is already explaining why. The slot goes quiet rather
	 * than stacking a second, louder, contradicting line on top of it.
	 */
	transportDown?: boolean;
	/** The surviving transcript stop, not another stop in the history row. */
	focusReturnRef?: RefObject<HTMLElement>;
	onLoadOlder: () => void;
	/**
	 * Re-ask the conversation's authoritative history read (the `unproven` arm's
	 * control — `CanonicalSessionHandle.rehydrate`). Optional so fixtures that
	 * build these props keep type-checking; without it the arm states the fact
	 * and drops the control, which is the same degradation `transportDown` asks
	 * for on the arms that have a gesture to drop.
	 */
	onRetryHydration?: () => void;
};

/**
 * The fixed 44px border box leaves 28px for `Button size="sm"` and 16px
 * clearance to the first row. The renderer reset uses border-box, so a 28px
 * declared height would steal the gap from the control instead of adding it.
 * The pager subtracts this whole box when deciding if the messages overflow.
 *
 * Left-aligned, not centred: every other in-flow notice in this column
 * (`status` errors, "Reconnecting") is left-aligned, and two notice idioms 16px
 * apart in one column is the inconsistency branding § 7 asks us not to ship.
 */
const BOX =
	"@container/olderhistory box-border flex h-11 min-w-0 items-center gap-2 pb-4 [overflow-anchor:none]";

/*
 * Two spellings of each sentence, chosen by the width of THIS row.
 *
 * The fixed height (clause F) is not negotiable: the slot sits directly above
 * the oldest row, so any height it gains is height the whole conversation moves
 * by, at the moment the reader is looking at the top of the screen. That makes
 * truncation the only way a too-long sentence can degrade — and truncation was
 * eating the part that carries the meaning. Measured at the app's own floors:
 * the fault line clipped 6px at 252px and 38px at 220px.
 *
 * A shorter sentence at a narrower column is the fix that keeps F. The
 * container is this row rather than the chat column because the row is what
 * has to fit: the same narrow column yields a different budget here depending on
 * whether an action sits beside the text, and `@container` asks the question
 * that determines the answer.
 *
 * 260px is where the long spellings stop fitting, not a round number: the fault
 * line's own intrinsic width is ~258px.
 */
/** The short spelling: shown only BELOW 260px, hidden at or above it. */
const SHORT_COPY = "@min-[260px]/olderhistory:hidden";
/** The full spelling: shown at or above 260px, hidden below it. */
const FULL_COPY = "@max-[260px]/olderhistory:hidden";

/** Stable id so the scroller can point `aria-describedby` at the hint. */
export const OLDER_HISTORY_HINT_ID = "lo-older-history-hint";

// Only a mounted DOM has a focus owner; static markup needs no layout effect.
const useFocusLayoutEffect =
	typeof window === "undefined" ? useEffect : useLayoutEffect;

export const OlderHistorySlot: FC<OlderHistorySlotProps> = ({
	state,
	showConversationStart = false,
	compactStartSlot = false,
	slotRef,
	loadingVariant = "older",
	transportDown = false,
	focusReturnRef,
	onLoadOlder,
	onRetryHydration,
}) => {
	// Subscribes this row to language changes: `t()` reads the current locale at
	// call time, and without this subscription a language switch would leave the
	// mounted row in the previous language until something else re-rendered it.
	useI18nLocale();

	// What assistive technology is told, and ONLY what the visible row does not
	// already say. The visible button and text are in the accessibility tree
	// already, so mirroring their sentence into a live region made a screen
	// reader announce the same line twice. What is worth announcing is the
	// transition a reader did not initiate and cannot see if they are reading
	// further down: a load starting, a load failing.
	//
	// The transport case is announced in the same quiet terms it is painted in:
	// telling a screen-reader user that something "could not" load, when the
	// transcript is simultaneously announcing that it is reconnecting, is the
	// same contradiction D4 removes from the visual row.
	const announcement =
		state === "loading"
			? conversationLoadingLabel(loadingVariant)
			: state === "failed"
				? transportDown
					? t("ui.chat.canonical.older_history.transport.long")
					: t("ui.chat.canonical.older_history.failed.long")
				: state === "unproven"
					? t("ui.chat.canonical.older_history.unproven.long")
					: null;

	const busy = state === "loading";
	const canRetryPage = state === "failed" && !transportDown;
	const showPageAction =
		busy ||
		canRetryPage ||
		state === "idle" ||
		(state === "windowed" && !transportDown);
	const actionRef = useRef<HTMLButtonElement | null>(null);
	const handoff = useRef(false);
	const trackAction = useCallback((node: HTMLButtonElement | null) => {
		// The ref detaches before React removes the button, while its real
		// focus owner can still be read. An automatic fill isn't a focus claim.
		const action = actionRef.current;
		if (!node && action) {
			handoff.current = action.ownerDocument.activeElement === action;
		}
		actionRef.current = node;
	}, []);
	useFocusLayoutEffect(() => {
		const ownedFocus = handoff.current;
		handoff.current = false;
		const target = focusReturnRef?.current;
		if (
			ownedFocus &&
			!showPageAction &&
			(state === "exhausted" || transportDown) &&
			target?.isConnected &&
			target.ownerDocument.activeElement === target.ownerDocument.body
		) {
			// Only a surviving slot may hand off. Don't disturb another control
			// that took focus or undo the pager's scroll anchor.
			target.focus({ preventScroll: true });
		}
	}, [focusReturnRef, showPageAction, state, transportDown]);

	return (
		<div
			ref={slotRef}
			className={compactStartSlot ? "hidden" : BOX}
			data-lo-older-history-slot=""
		>
			<output className="sr-only" aria-live="polite">
				{announcement}
			</output>
			{state === "failed" && transportDown ? (
				/*
				 * The transport is down, so this is not a fault the reader can answer.
				 *
				 * Painting a red fault with a `Try again` here put a retry that cannot
				 * succeed directly above the transcript's own dim "Reconnecting" line,
				 * and in the session-error case stacked two red lines 16px apart — two
				 * claims about one event, with the action attached to the symptom
				 * rather than the cause. The rule that already fixes the `windowed`
				 * case is the rule this case needs: when the transport is down, the
				 * transcript's notice carries the sentence and the slot goes quiet.
				 *
				 * Quiet, not silent. The row keeps its height (clause F) and still
				 * states that the fetch did not happen, at `ink-dim` rather than
				 * `danger` — which is the terminal UI's own reasoning for keeping the
				 * transport case non-red: the condition resolves itself, so it is not
				 * an error for the user to answer. The recoverable `Try again` below
				 * is untouched and still covers the case this branch does not: the
				 * transport is up and the fetch genuinely failed.
				 *
				 * This branch is DEFENSIVE, and a reader should not mistake it for
				 * the product's offline experience. In the flows a UX pass could
				 * actually produce, a real transport loss tears the session view down
				 * — rows go to 0 and the empty state takes the surface — before this
				 * branch ever renders; and on the browser-development surface a
				 * killed backend never flips `status` at all, because the
				 * `EventSource` stays in CONNECTING rather than erroring. Both are
				 * pre-existing behaviours of the session stream and the shell, not of
				 * this slot, and neither is addressed here. What this branch
				 * guarantees is that IF the state is reachable, it does not stack a
				 * second red claim on the transcript's own notice.
				 */
				<span className="min-w-0 truncate text-ink-dim text-meta">
					<span className={SHORT_COPY}>
						{t("ui.chat.canonical.older_history.transport.short")}
					</span>
					<span className={FULL_COPY}>
						{t("ui.chat.canonical.older_history.transport.long")}
					</span>
				</span>
			) : canRetryPage ? (
				// Red, and not the terminal UI's quiet note. The TUI can afford a
				// calm phrasing because it classifies the failure first and only
				// stays quiet for the transport case that heals itself; the desktop
				// transport collapses every remaining cause into one rejected
				// request, so this layer cannot honestly claim THIS failure is the
				// harmless kind — the harmless kind is handled one branch above.
				// Branding § 8: say what happened, and give the next step beside it.
				//
				// `min-w-0` + `truncate` on the sentence and `shrink-0` on the action
				// is what keeps this one line; the short spelling is what keeps the
				// words when truncation would eat them. See the head comment.
				<span
					className="min-w-0 truncate text-danger text-meta"
					title={t("ui.chat.canonical.older_history.failed.long")}
				>
					<span className={SHORT_COPY}>
						{t("ui.chat.canonical.older_history.failed.short")}
					</span>
					<span className={FULL_COPY}>
						{t("ui.chat.canonical.older_history.failed.long")}
					</span>
				</span>
			) : showPageAction ? null : state === "windowed" ? (
				<span
					id={OLDER_HISTORY_HINT_ID}
					className="min-w-0 truncate text-ink-dim text-meta"
					title={t("ui.chat.canonical.older_history.windowed.title")}
				>
					{t("ui.chat.canonical.older_history.windowed.title")}
				</span>
			) : state === "unproven" ? (
				/*
				 * NOT THE END, AND NOT AN ERROR EITHER (remote-load-hydration). The
				 * transcript holds rows and `has_more` says the end, but no read has
				 * proven what lies behind them (see `OlderHistoryState.unproven`), so
				 * the row may state neither "Start of conversation" — a claim nobody
				 * has established — nor "Could not load" — a failure nobody has
				 * observed. What it can say is the fact itself, with the one act that
				 * can change it: retry the read. The control is dropped while the
				 * transport is down, on the same rule the failed arm's quiet branch
				 * follows: a retry that cannot succeed must not be painted beside the
				 * transcript's own notice.
				 */
				<>
					<span
						className="min-w-0 truncate text-ink-dim text-meta"
						title={t("ui.chat.canonical.older_history.unproven.long")}
					>
						{/* The short spelling keeps its SUBJECT (design review round 1, D3):
						    four characters away the transport-down fault line renders "Not
						    loaded", and the two rows' remedies differ — wait for the connection
						    versus press the retry — so the dim pair must not read as one
						    sentence. "Earlier not loaded" is 18 characters and fits the
						    252px box with room to spare (measured in the narrow renders beside
						    the arm's own spelling). */}
						<span className={SHORT_COPY}>
							{t("ui.chat.canonical.older_history.unproven.short")}
						</span>
						<span className={FULL_COPY}>
							{t("ui.chat.canonical.older_history.unproven.long")}
						</span>
					</span>
					{!transportDown && onRetryHydration && (
						<Button
							variant="ghost"
							size="sm"
							className="shrink-0"
							onClick={onRetryHydration}
						>
							{t("ui.chat.canonical.older_history.try_again")}
						</Button>
					)}
				</>
			) : showConversationStart ? (
				// Only the ink changes when the reader arrives or leaves: the fixed
				// box is also the box for paging, so the oldest row holds its place.
				<span className="min-w-0 truncate text-ink-dim text-meta">
					{t("ui.chat.canonical.older_history.conversation_start")}
				</span>
			) : null}
			{/* Keep the action in one sibling slot: inserting or clearing the fault
			    sentence must not remount the focused button on failure or retry. */}
			{showPageAction && (
				<Button
					ref={trackAction}
					variant="ghost"
					size="sm"
					// Native `disabled` would blur the button while a page is in flight.
					aria-disabled={busy || undefined}
					onClick={busy ? (event) => event.preventDefault() : onLoadOlder}
					className={
						busy
							? "min-w-0 text-ink-muted"
							: canRetryPage
								? "shrink-0"
								: undefined
					}
				>
					{busy ? (
						// The shared indicator fits the same h-7 box; the output above
						// already announces it, so don't announce it again in the button.
						<ConversationLoadingIndicator
							variant={loadingVariant}
							announce={false}
						/>
					) : canRetryPage ? (
						t("ui.chat.canonical.older_history.try_again")
					) : (
						t("ui.chat.canonical.older_history.load")
					)}
				</Button>
			)}
		</div>
	);
};

/**
 * The slot's BOX with nothing in it, for a pane painting its window's cached
 * rows (`stale`).
 *
 * A cached paint carries no paging cursor (its rows are trimmed), so the real
 * slot would read `exhausted` and say "Start of conversation" over a transcript
 * that may be a thousand messages in - which is why it is withheld there. But
 * withholding the BOX moved the whole conversation by its height when the page
 * landed and the slot mounted (the 44px `h-11` box), which a pane that now
 * paints before the page can no longer hide. The same box, empty, is mounted in
 * its place, so the slot's arrival changes what is IN it and never where
 * anything else is. Hidden from assistive technology: it states nothing.
 */
export const OlderHistorySlotReserve: FC = () => (
	<div aria-hidden="true" className={BOX} />
);
