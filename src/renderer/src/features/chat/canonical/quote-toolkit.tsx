/**
 * The selection strip on a canonical transcript turn: Quote, Copy and Speak,
 * raised by a highlight and floating over the highlighted frame.
 *
 * WHAT IT IS, AND WHAT IT DELIBERATELY IS NOT. One strip, the same visual object
 * as `message-controls.tsx`'s strip on the legacy transcript, because two
 * floating toolbars that look different is a defect rather than a style choice.
 *
 * SPEAK NOW RIDES ALONG (the speak-aloud round), and the reason the old ruling
 * fell is the thing that changed rather than the ruling: the selection is the
 * second surface the operator asked to hear, and when the shared
 * `useSpeakControl`/`SpeakButton` (`@shared/components/common/speak-control.tsx`)
 * landed, reusing it here stopped being the second implementation § 9 of
 * `docs/branding.md` refuses. The press reads
 * `quoteSelectionIn(turnRef.current)?.text` AT PRESS TIME - the same clipped
 * range Quote stages and nothing else, never a timestamp or the turn's body -
 * and the store keys it `sel:<conversationId>:<fnv1a(text)>`, so two different
 * highlights cannot claim each other's busy or playing state.
 *
 * COPY RIDES ALONG NOW. The selection round needed Copy beside Quote and one
 * Speak, and splitting it into a second strip is the duplication this component
 * exists to prevent. The press re-reads the same Range as Quote (`copyTarget`
 * on the highlighted text), so the strip's subject stays the highlight rather
 * than the row; the message's own Copy is still the per-record control in
 * `AnswerActionRow`, and `Copy as Markdown` remains the record menu's job.
 *
 * THE TRIGGER IS THE HIGHLIGHT, AND NOTHING ELSE (the operator's first ask:
 * "The quote button should only show up when highlighting a section, not just
 * on hover, as it can look a bit out of place and confusing"). There is no
 * hover twin anywhere in this file - no `group-hover`, no `group-focus-within`,
 * no `opacity-0` strip kept in the tab order. A turn under the pointer with
 * nothing highlighted shows nothing at all, and the control is genuinely absent
 * from the DOM when no highlight begins in this turn, which is also what
 * settles the orphaned-tab-stop half of that ask: an `opacity-0` control keeps
 * its place in the tab order by design, so it could not have been left in.
 *
 * WHICH TURN OWNS A HIGHLIGHT, AND WHY THAT IS THE WHOLE OF "ONE AT A TIME". A
 * drag can touch two turns; the control belongs to the turn where the highlight
 * BEGINS, which `quoteSelectionIn` decides and which is unique because a range
 * has exactly one start endpoint. So this component's gate is a single boolean
 * about its own turn, and a highlight spanning two rows raises exactly one
 * control - not by coordinating the rows, but by one of them being able to
 * answer the question and the other not.
 *
 * A HIGHLIGHT THAT LIES WHOLLY INSIDE A LINK IS THE LINK TOOLBAR'S, and that is
 * the one addition the link affordance made here. The rule is unchanged - one
 * control per highlight, and the row that owns it decides which - but the ROW
 * now declines to mount this control when the link toolbar is the one offering
 * the press, so the reader gets one strip with Quote on it rather than two strips
 * on top of each other. The decision lives in the row (`canonical-transcript.tsx`
 * mounts this only when `useLinkSubject` says no link owns the highlight), which
 * is what keeps this component's own gate about its own turn alone.
 *
 * `pointer-events` and focus. The shell cancels `mousedown` so a press cannot
 * collapse the very highlight it is about to quote, and so the press does not
 * move focus off the reader's highlight before the click lands; a `mousedown`
 * that defaulted would clear the selection in some engines before `click` runs,
 * which is a press that stages nothing.
 *
 * WHAT IT IS PLACED AGAINST, AND WHERE THAT LIVES NOW. The geometry - the
 * reader's own highlight's lines, the coalesced re-measure, the ignores-a-reflow
 * observer, the row-relative position - is `use-floating-control.ts`, shared with
 * the link toolbar so that the round-1 placement defects (code review M1, UX U9,
 * QA Q27) cannot be re-derived in a second copy. The PRESS is
 * `use-quote-press.ts`, for the same reason: it carries the recorded history of
 * what a press that leaves focus behind costs.
 */

import { FloatingToolbar } from "@shared/components/common/floating-toolbar";
import {
	SpeakButton,
	useSpeakBinding,
	useSpeakControl,
	useSpeakDismissal,
} from "@shared/components/common/speak-control";
import { Button, Tooltip } from "@shared/components/ui";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { clipForSpeech } from "@shared/lib/speech-clip";
import { cn } from "@shared/lib/utils";
import {
	fetchSpeechFor,
	selectionSpeechKey,
	useSpeechStore,
} from "@shared/store/speech-store";
import { Check, Copy, MessageSquarePlus, Quote } from "lucide-react";
import type { FC } from "react";
import {
	memo,
	useCallback,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { v4 as uuidv4 } from "uuid";
import { openDraftSideConversation } from "../side-conversations";
import { copyTarget } from "../utils/link-open";
import { COPY_FEEDBACK_MS } from "./message-actions";
import { QUOTE_TOOLKIT_ATTR, quoteSelectionIn } from "./quote-model";
import { useFloatingControl } from "./use-floating-control";
import { useHighlightText } from "./use-highlight-text";
import { useQuotePress } from "./use-quote-press";

const quoteLiveCounts = new WeakMap<Element, number>();

export type SideConversationSelectionTarget = {
	rootId: string;
	parentId: string;
};

type QuoteToolkitProps = {
	/**
	 * The conversation the staged quote is filed under.
	 *
	 * This MUST be the same identity the composer reads its replies by, or the
	 * quote is staged into a key nobody paints - which is why it is threaded from
	 * `chat-content.tsx` as that component's own local `conversationId` const, the
	 * same value it hands `MessageInput`, rather than derived here.
	 */
	conversationId: string;
	/**
	 * The turn element a highlight has to BEGIN inside to be a quote of it.
	 *
	 * Read-only rather than `RefObject<HTMLElement>`: the rows hold a
	 * `RefObject<HTMLDivElement>`, and `{ current: T }` is mutable, so a
	 * `RefObject` parameter would be invariant in `T` and no row's ref would be
	 * assignable to it. This type only ever reads `current`.
	 *
	 * The turn's own words are NOT handed in any more. They used to be, as
	 * `bodyText`, because a press with no selection staged them; no press
	 * happens without a highlight now, so the only text this control can stage
	 * is read back out of the DOM at the moment of the press. The row keeps
	 * using its body text for its own gate (`isQuotable`), which is where
	 * "this row has words to offer" belongs.
	 */
	turnRef: { readonly current: HTMLElement | null };
	/**
	 * Whether Quote may be offered for this turn's highlight. Assistant prose is
	 * the only quotable surface in the transcript; the user's own bubble gets the
	 * same strip for Copy and Speak but no Quote (design round 2, D1).
	 */
	allowQuote?: boolean;
	/**
	 * Side-conversation launch target when side conversations are supported for
	 * this session (local, non-temporary, real session with capability enabled).
	 * Absent on drafts, peer/remote sessions, temporary chats, and read-only views.
	 */
	sideConversation?: SideConversationSelectionTarget;
};

/**
 * Outer highlight gate for every turn.
 *
 * Runs only `useHighlightText(turnRef)` at rest and returns `null` when no
 * highlight begins in this turn, so idle transcript rows mount zero
 * `useSpeechStore` selectors, floating-control observers, or locale listeners.
 */
export const QuoteToolkit: FC<QuoteToolkitProps> = memo(
	function QuoteToolkit(props) {
		/*
		 * The reader's highlight of this turn, through the shared gate
		 * (`use-highlight-text.ts`): TEXT rather than the boolean this used to store,
		 * because the Speak control's store key is built from the words - and the
		 * equality that protected the re-render still holds, since an unchanged
		 * highlight maps to an unchanged string. The highlight is re-read at press
		 * time by BOTH presses (Quote stages it, Speak speaks it), which is what
		 * keeps either honest if the reader drags a second time before pressing.
		 */
		const { text: highlight, clear: clearHighlight } = useHighlightText(
			props.turnRef,
		);
		if (highlight === null) return null;
		return (
			<QuoteToolkitActive
				{...props}
				highlight={highlight}
				clearHighlight={clearHighlight}
			/>
		);
	},
);

const QuoteToolkitActive: FC<
	QuoteToolkitProps & { highlight: string; clearHighlight: () => void }
> = ({
	conversationId,
	turnRef,
	allowQuote = true,
	sideConversation,
	highlight,
	clearHighlight,
}) => {
	useI18nLocale();
	const handleQuote = useQuotePress(conversationId, turnRef);
	/*
	 * THE TURN'S OWN CONTROLS STAND DOWN WHILE THIS STRIP OWNS THE HIGHLIGHT.
	 * The response and user gutter overlays sit in the same seat the strip now
	 * uses (the outer gutter / the trailing edge), and they are later in the
	 * DOM with pointer-events-auto on hover - so a Quote press could land on the
	 * response Copy instead. The marker is on the row, and the stylesheet keys
	 * the same suppression off the COLUMN's `data-lo-selection-live` as well (a
	 * selection the quote toolkit does not own still owns the seat); visibility
	 * (not display) preserves zero layout and pointer-events:none takes the
	 * controls out of the hit test.
	 */
	// Publish a direct attribute on `[data-lo-transcript-content]` before paint
	// so `styles/index.css` hides fallback/row toolbars without ancestor `:has()`
	// subtree invalidation on every streaming token mutation.
	useLayoutEffect(() => {
		const content = turnRef.current?.closest("[data-lo-transcript-content]");
		if (!content) return;
		const next = (quoteLiveCounts.get(content) ?? 0) + 1;
		quoteLiveCounts.set(content, next);
		if (next === 1) content.setAttribute("data-lo-quote-toolkit-live", "");
		return () => {
			const remaining = (quoteLiveCounts.get(content) ?? 1) - 1;
			if (remaining <= 0) {
				quoteLiveCounts.delete(content);
				content.removeAttribute("data-lo-quote-toolkit-live");
			} else {
				quoteLiveCounts.set(content, remaining);
			}
		};
	}, [turnRef]);

	useEffect(() => {
		const turn = turnRef.current;
		if (!turn) return;
		const row = turn.closest("[data-record-id]") ?? turn;
		const controls = [
			...row.querySelectorAll(
				/*
				 * EVERY ROW TOOLBAR IN THE TURN IS A SEAT, and leaving one out is this
				 * defect: in the original case a response row's overlay and a user row's
				 * overlay stood down while the answer's Copy/Speak/Fork row kept painting
				 * at the far right, so a drag showed the selection strip AND a row toolbar
				 * at once (measured: 84 of 87 drag frames on the base tree). The row's OWN toolbar
				 * is a fallback for "no selection"; a selection strip is the toolbar for
				 * "selection", and only one of the two may be on screen.
				 *
				 * `[data-lo-response-actions]` is the FOURTH seat (the non-closing final
				 * response's in-flow row, restored by the operator's 2026-10-20 rule) and
				 * `[data-lo-gutter-actions]` is the in-between commentary overlay: all
				 * four markers are listed because all four paint in a turn.
				 */
				"[data-lo-gutter-actions], [data-lo-user-actions], [data-lo-answer-actions], [data-lo-response-actions]",
			),
		];
		row.setAttribute("data-lo-selection-active", "");
		for (const control of controls) {
			control.setAttribute("inert", "");
			control.setAttribute("aria-hidden", "true");
		}
		return () => {
			row.removeAttribute("data-lo-selection-active");
			for (const control of controls) {
				control.removeAttribute("inert");
				control.removeAttribute("aria-hidden");
			}
		};
	}, [turnRef]);
	/*
	 * Copy is the third press that acts on the same highlight. It is deliberately
	 * here rather than in the shared selection toolbar: one highlight gets one
	 * strip (design round 2, D1), and the strip that already owns Quote and Speak
	 * is this one. The press re-reads the range at press time for the same reason
	 * Quote does - the strip can outlive the drag that raised it.
	 */
	const [copied, setCopied] = useState(false);
	const resetTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	useEffect(
		() => () => {
			if (resetTimer.current !== null) clearTimeout(resetTimer.current);
		},
		[],
	);
	const handleCopy = useCallback(async () => {
		const text = quoteSelectionIn(turnRef.current)?.text ?? highlight;
		if (!text) return;
		if (!(await copyTarget(text))) return;
		setCopied(true);
		if (resetTimer.current !== null) clearTimeout(resetTimer.current);
		resetTimer.current = setTimeout(() => {
			resetTimer.current = null;
			setCopied(false);
		}, COPY_FEEDBACK_MS);
	}, [highlight, turnRef]);
	// Opens an unstarted local draft side conversation in the Right Canvas with
	// the live highlight pre-quoted (no backend fork until the user sends).
	const handleStartSideConversation = useCallback(() => {
		if (!sideConversation) return;
		const selection = quoteSelectionIn(turnRef.current);
		const text = selection?.text ?? null;
		if (!text) return;
		const sourceRecordId =
			turnRef.current
				?.closest("[data-record-id]")
				?.getAttribute("data-record-id") ?? undefined;
		openDraftSideConversation(
			sideConversation.rootId,
			sideConversation.parentId,
			{
				id: uuidv4(),
				text,
				sourceRecordId,
			},
		);
		window.getSelection()?.removeAllRanges();
		clearHighlight();
	}, [sideConversation, turnRef, clearHighlight]);
	const { controlRef, placement } = useFloatingControl({
		turnRef,
		visible: true,
		// The WHOLE highlight's boxes, with no mounted control's own box among
		// them - `quoteSelectionIn` promises both, and `quote-anchor.ts` says why
		// the first line anchors the control and the last one decides the flip.
		lines: () => quoteSelectionIn(turnRef.current)?.lines ?? null,
	});
	/*
	 * The selection's Speak, through the ONE control every speech surface renders
	 * (`speak-control.tsx`). The key is this highlight's own words, clipped first
	 * so the key, the cache entry and the request all describe the same
	 * characters; the press re-reads the highlight (`getText`) for the same
	 * reason Quote does - the strip can outlive the drag that raised it.
	 */
	const speak = useSpeechStore((state) => state.speak);
	/*
	 * THE SCOPE IS NOT THE TARGET. `conversationId` keys the cache; the daemon
	 * synthesises against the conversation's ROLE AGENT, and it reaches that
	 * agent as a REGISTRY ID (`@shared/lib/speech-target` carries the argument) -
	 * so the press resolves the catalogue's BINDING, the agent's display name, to
	 * that id. `null` is a conversation with no binding, which speaks through the
	 * agent-less route.
	 */
	const speechBinding = useSpeakBinding(conversationId);
	const speakKey = selectionSpeechKey(
		conversationId,
		clipForSpeech(highlight).text,
	);
	/*
	 * The dismissal contract (UX round 1, U1): when this highlight goes away -
	 * cleared, superseded by a re-drag, or this row windowed out - the audio its
	 * key owns goes with it, because this toolbar is that audio's only Stop.
	 */
	useSpeakDismissal(speakKey);
	const speakControl = useSpeakControl({
		key: speakKey,
		speechSessionId: conversationId,
		getText: () => quoteSelectionIn(turnRef.current)?.text ?? null,
		play: ({ text }) =>
			speak(
				selectionSpeechKey(conversationId, text),
				fetchSpeechFor(speechBinding, text),
			),
	});

	/*
	 * ESCAPE DISMISSES, and it CLEARS the highlight rather than hiding the control
	 * over one: a hidden control above a lit selection is a state the reader cannot
	 * get out of, since the next scroll or selection event would raise it again -
	 * and the operator's third ask is exactly that it goes away "instead of
	 * sticking around". It does not `preventDefault()` and it does not stop
	 * propagating: this app has its own Escape (it stops a running turn), and one
	 * key answering the gesture the product documents it for is the key working,
	 * not a conflict to arbitrate here.
	 *
	 * An Escape something else has already answered - a popup closing, the
	 * composer's own - is not this control's to answer as well, so the guard is
	 * `defaultPrevented` rather than relying on listener order.
	 */
	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || event.defaultPrevented) return;
			window.getSelection()?.removeAllRanges();
			/*
			 * Belt and braces beside `removeAllRanges()`, which fires
			 * `selectionchange` and would take the gate down on its own: clearing
			 * the gate here means Escape cannot leave a control in the DOM over a
			 * highlight it has just dropped, whatever the engine does with the
			 * event.
			 */
			clearHighlight();
		};
		document.addEventListener("keydown", onKeyDown);
		return () => document.removeEventListener("keydown", onKeyDown);
	}, [clearHighlight]);

	return (
		<FloatingToolbar
			{...{ [QUOTE_TOOLKIT_ATTR]: "" }}
			ref={controlRef}
			label={t("ui.chat.transcript_copy.selection.toolbar")}
			/*
			 * `invisible` rather than an unmount, for the frames before the first
			 * measurement and while the highlight's own first line is off screen:
			 * the position is computed from this element's measured box, and a
			 * `display: none` control measures as zero. `visibility: hidden` keeps
			 * the layout and still takes the control out of the tab order, so
			 * there is no orphaned stop in that window either.
			 */
			className={cn("absolute z-20", !placement && "invisible")}
			style={
				placement ? { top: placement.top, left: placement.left } : undefined
			}
		>
			{allowQuote && (
				<Tooltip
					content={t("ui.chat.transcript_copy.selection.quote")}
					/*
					 * The tooltip takes the opposite side to the control, because the
					 * control sits BELOW the highlight when there was no room above it -
					 * and a tooltip that always opened upwards would cover the very text
					 * the reader just highlighted.
					 */
					side={placement?.placement === "below" ? "bottom" : "top"}
				>
					<Button
						variant="ghost"
						size="icon-sm"
						aria-label={t("ui.chat.transcript_copy.selection.quote")}
						className="text-ink-dim hover:bg-accent-wash hover:text-accent"
						onClick={handleQuote}
					>
						<Quote />
					</Button>
				</Tooltip>
			)}
			{sideConversation && (
				<Tooltip
					content={t(
						"ui.chat.transcript_copy.selection.start_side_conversation",
					)}
					side={placement?.placement === "below" ? "bottom" : "top"}
				>
					<Button
						variant="ghost"
						size="icon-sm"
						aria-label={t(
							"ui.chat.transcript_copy.selection.start_side_conversation",
						)}
						className="text-ink-dim hover:bg-accent-wash hover:text-accent"
						onClick={handleStartSideConversation}
					>
						<MessageSquarePlus aria-hidden="true" />
					</Button>
				</Tooltip>
			)}
			<Tooltip
				content={
					copied
						? t("ui.chat.transcript_copy.toast.copied_selection")
						: t("ui.chat.transcript_copy.selection.copy")
				}
				side={placement?.placement === "below" ? "bottom" : "top"}
			>
				<Button
					variant="ghost"
					size="icon-sm"
					aria-label={
						copied
							? t("ui.chat.transcript_copy.toast.copied_selection")
							: t("ui.chat.transcript_copy.selection.copy")
					}
					className="text-ink-dim hover:bg-accent-wash hover:text-accent"
					onClick={() => {
						void handleCopy();
					}}
				>
					{copied ? <Check /> : <Copy />}
				</Button>
			</Tooltip>
			{/*
			 * Speak rides BESIDE Quote rather than after the strip's other content:
			 * the two act on the same subject (the highlight), and the pair reads as
			 * one group of "do something with the selection" controls - the same
			 * pairing the link toolbar uses.
			 */}
			<SpeakButton
				control={speakControl}
				side={placement?.placement === "below" ? "bottom" : "top"}
			/>
		</FloatingToolbar>
	);
};
