/**
 * The transcript's message controls, using the same model and press handlers
 * whether a response has an actual metadata line or needs a gutter popover.
 * User turns and tool narration keep their own existing action placements.
 * Bare controls reveal without moving prose; only an open popover has chrome.
 *
 * WHAT IT IS GIVEN, AND WHY THAT IS THE WHOLE CONTRACT. `bodyText` is the
 * answer's VISIBLE text - `parseReplies(record.text).remainingContent`, exactly
 * the string the prose above renders - so a reply-quoted send copies the reply
 * rather than the `<reply-to>` markup that prefixed it (memo (e)). The row
 * never reads `record.text` itself: one derivation, one answer, and the payload
 * cannot drift from what the reader is looking at.
 *
 * `agentId` is the CONVERSATION this row is drawn in - the pane identity, which
 * is what the speech scope and the quote key are built from. It is deliberately
 * NOT what the Speak press is aimed at: the daemon resolves speech targets in its
 * agent registry and a conversation is not in it, so the press reads the
 * catalogue's BINDING off this conversation instead and resolves it to a
 * registry id (`@shared/lib/speech-target`). `speechId` keys this
 * row in the speech store (`msg:<id>`), so the button's busy and playing states
 * belong to this answer and cannot be claimed by another. The Speak CONTROL
 * itself - gate, tooltip, labels, press - is `useSpeakControl`, shared with the
 * selection toolbars and the legacy strip so the surfaces cannot drift; its
 * disabled sentence comes from the one copy table (`@shared/lib/speech-gate`) -
 * the reading UX round 2's U6 moved this row onto, alongside the surfaces
 * converted before it.
 */

import {
	SpeakButton,
	useSpeakControl,
} from "@shared/components/common/speak-control";
import {
	Button,
	Popover,
	PopoverContent,
	PopoverTrigger,
	Tooltip,
} from "@shared/components/ui";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { useSpeechBindingFor } from "@shared/lib/speech-target";
import { cn } from "@shared/lib/utils";
import { usePanelPresentationStore } from "@shared/store/panel-presentation-store";
import { messageSpeechKey, useSpeechStore } from "@shared/store/speech-store";
import { Check, Copy, Ellipsis, GitFork } from "lucide-react";
import {
	Fragment,
	type ReactNode,
	memo,
	useEffect,
	useRef,
	useState,
} from "react";
import { AbsoluteAnswerTime } from "../components/message-item/turn-timestamp";
import { copyTarget } from "../utils/link-open";
import {
	type ActionRowRole,
	type AnswerActionId,
	COPY_FEEDBACK_MS,
	actionRowVisibility,
	answerActionsFor,
	answerActionsLabel,
	forkExcerpt,
	userActionsLabel,
} from "./message-actions";

export type AnswerActionRowProps = {
	/** The turn's visible text, as the prose above renders it (memo (e)). */
	bodyText: string;
	/**
	 * Which turn the row belongs to, in the transcript's own word
	 * (`TranscriptRecord.kind`). Named `kind` rather than `role` because `role`
	 * on a component element reads as an ARIA role to the a11y lint (and
	 * `role="user"` is not one); the model's choice is the same one, under its
	 * own name (`answerActionsFor({ role })`).
	 */
	kind?: ActionRowRole;
	/**
	 * The conversation this row is drawn in (the pane identity), when there is
	 * one. The Speak press reads its target from the catalogue binding keyed on
	 * this value; see the header.
	 */
	agentId?: string;
	/** This row's key in the speech store. */
	speechId?: string;
	/**
	 * The reply carries a spoken-summary card whose own Play reads the summary
	 * only, so this speaker is named for what it reads: the whole reply.
	 */
	hasSpokenSummary?: boolean;
	/**
	 * The record id this row belongs to, for the one-time arrival reveal. A row
	 * mounted without it (tests, a story surface) simply never arrives.
	 */
	revealId?: string;
	/** The record's own timestamp; the arrival reveal's recency window reads it. */
	revealAt?: number;
	/**
	 * The conversation this row's message belongs to, when there is one.
	 *
	 * REQUIRED FOR FORK AND ABSENT ELSEWHERE, which is why it is its own prop
	 * rather than a second name for `agentId`: a user row offers no Speak, so it
	 * is handed no agent, and reusing that prop would state something false about
	 * the row to reach a fact about the fork. A row mounted without it (the
	 * run-details child reader, the story surfaces, tests) simply offers no Fork.
	 */
	conversationId?: string;
	/**
	 * The transcript entry this row's message IS, when the record carries one.
	 *
	 * WHAT IT ADDRESSES: the point a fork is cut at - `forkEntryId` in
	 * `message-actions.ts` is the rule, and the transcript calls it for the
	 * record it is drawing. Absent means this row is not a cut point (or is a
	 * surface with no transcript behind it), and the row offers no Fork for it.
	 */
	entryId?: string;
	/** Overlay the narration Copy control in its reserved logical gutter. */
	overlay?: boolean;
	/** Logical trailing inset for either gutter placement. */
	overlayClassName?: string;
	/** A caption sets the line height; an uncaptioned final uses a gutter menu. */
	compact?: "line" | "menu";
	/** A suppressed response's clock, read only in its open menu. */
	answerTimestamp?: number;
};

/**
 * Whether the pointer or the keyboard is already on the row's TURN - the
 * record's own container, the element carrying the reveal's `group` class and
 * the nearest `.group` above the row.
 *
 * WHY THE WALK STOPS AT THE TURN (UX review round 2, U-r2-1). It used to climb
 * every ancestor, and the transcript's scroll pane is an ancestor of every
 * row - so a pointer parked anywhere inside the pane answered "the reader is
 * already here" and the nudge never fired, which is the ordinary state of a
 * mouse reader watching a live turn. The focus arm never walked (it reads
 * `activeElement` containment), so the two arms disagreed about what "on the
 * turn" meant; both now read the same boundary, scoped the way the comment
 * always claimed.
 *
 * Not `element.closest(":hover, :focus-within")`, which reads the same in a
 * browser but lies in jsdom: with nothing focused, `activeElement` is the
 * body, and jsdom's matcher then reports `:focus-within` on every ancestor,
 * so the guard would answer "the reader is here" in every mounted test.
 */
const readerIsOn = (element: Element, turn: Element): boolean => {
	let node: Element | null = element;
	while (node !== null) {
		if (node.matches(":hover")) return true;
		if (node === turn) break;
		node = node.parentElement;
	}
	const active = element.ownerDocument.activeElement;
	return active !== null && turn.contains(active);
};

/**
 * How recently a record must have arrived for its row to reveal itself.
 * Wide on purpose: the desktop's normal configuration has the owner's clock
 * and this renderer's on the same host, and a remote session that cannot prove
 * recency simply gets no flash rather than a stale one.
 */
export const ROW_ARRIVAL_RECENT_MS = 90_000;

/** Records that have had their one arrival reveal, per session. */
const ARRIVED = new Set<string>();

/** Slack over the keyframe's 1.8s, after which the attribute is dropped anyway. */
const ROW_ARRIVAL_FALLBACK_MS = 2600;

export const AnswerActionRow = memo(function AnswerActionRow({
	bodyText,
	kind = "answer",
	agentId,
	speechId,
	hasSpokenSummary = false,
	revealId,
	revealAt,
	conversationId,
	entryId,
	overlay = false,
	overlayClassName,
	compact,
	answerTimestamp,
}: AnswerActionRowProps) {
	const [copied, setCopied] = useState(false);
	const [arriving, setArriving] = useState(false);
	const [menuOpen, setMenuOpen] = useState(false);
	const menuTriggerRef = useRef<HTMLButtonElement | null>(null);
	const suppressMenuFocusRestore = useRef(false);
	/*
	 * The reset timer is held in a ref rather than in state: the button is
	 * re-rendered per delta on a live row, and a timer id in state would re-render
	 * it a second time for a fact nothing paints.
	 */
	const resetTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const revealRef = useRef<HTMLDivElement | null>(null);
	/* The control Escape must return focus to; see `handleFork`. */
	const forkButtonRef = useRef<HTMLButtonElement | null>(null);
	const arrivalTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

	const playSpeech = useSpeechStore((state) => state.playSpeech);
	/*
	 * THE TARGET IS THE CONVERSATION'S ROLE AGENT, not the id this row is handed
	 * (`@shared/lib/speech-target` carries the whole argument): `agentId` here is
	 * the pane identity, which the daemon's speech route cannot resolve. What is
	 * read here is the catalogue's BINDING - the agent's display name - and the
	 * press resolves it to the registry id the route takes. Read live, so a
	 * binding that arrives or moves under the mounted row is picked up by the
	 * next press.
	 */
	const speechBinding = useSpeechBindingFor(agentId ?? null);
	const speechControl = useSpeakControl({
		key: speechId ? messageSpeechKey(speechId) : null,
		speechSessionId: conversationId,
		idleLabel: hasSpokenSummary
			? t("ui.chat.voice.speak_whole_reply")
			: undefined,
		getText: () => bodyText,
		play: ({ text }) => {
			if (speechId) playSpeech(speechId, speechBinding, text);
		},
	});

	const requestPanel = usePanelPresentationStore((state) => state.requestPanel);

	useEffect(() => {
		if (!menuOpen) return;
		const trigger = menuTriggerRef.current;
		const column = trigger?.closest("[data-lo-transcript-content]");
		if (!column) return;
		const doc = column.ownerDocument;
		const closeOnSelection = () => {
			const selection = doc.defaultView?.getSelection();
			if (!selection?.rangeCount || !selection.toString().trim()) return;
			if (!selection.getRangeAt(0).intersectsNode(column)) return;
			// The popover is portalled beyond the existing selection sweep.
			// Stand down without stealing focus from the reader's new highlight.
			suppressMenuFocusRestore.current = true;
			setMenuOpen(false);
		};
		doc.addEventListener("selectionchange", closeOnSelection);
		return () => doc.removeEventListener("selectionchange", closeOnSelection);
	}, [menuOpen]);

	/*
	 * A fork needs BOTH halves to be offered at all: the conversation it would
	 * copy (the picker's subject) and the entry it would cut at. One without the
	 * other is not a weaker fork, it is a request that can only be refused - so
	 * the action is WITHDRAWN rather than disabled, the convention every
	 * inapplicable action in these toolbars follows (`linkToolbarModel` omits the
	 * actions a target cannot carry, and an answer's row always offers Speak,
	 * bound to an agent or not).
	 */
	const forkable = Boolean(conversationId && entryId);
	/* `t()` reads the locale at call time; subscribing repaints the row's name on a switch. */
	useI18nLocale();
	const actions = answerActionsFor({ role: kind, forkable });

	/*
	 * The row is kept up while anything it owns is mid-state: a `Copied` tick
	 * or a Speak that is loading or playing is the reader's own press talking
	 * back, and it must not fade out from under them when the pointer leaves.
	 */
	const pinned = copied || speechControl.active;

	useEffect(() => {
		return () => {
			if (resetTimer.current !== null) clearTimeout(resetTimer.current);
		};
	}, []);

	/*
	 * The arrival reveal's decision, once per record (see the header). The
	 * one-time set is consulted FIRST and written before any of the bail-outs,
	 * so a row that arrived while the pointer was already on its turn cannot
	 * flash later when the pointer leaves.
	 */
	useEffect(() => {
		if (!revealId || revealAt === undefined) return;
		if (ARRIVED.has(revealId)) return;
		ARRIVED.add(revealId);
		if (Date.now() - revealAt > ROW_ARRIVAL_RECENT_MS) return;
		const element = revealRef.current;
		if (element === null) return;
		/*
		 * The turn boundary both arms read: nearest `.group`, the record's own
		 * container (MessageContainer for an answer, the user column for a
		 * message). A row mounted bare (tests, stories) falls back to itself.
		 */
		const turn = element.closest(".group") ?? element;
		/*
		 * Pointer or keyboard already on the turn: the hover/focus reveal is on
		 * display already, and a flash would fight it.
		 */
		if (readerIsOn(element, turn)) return;
		setArriving(true);
		/*
		 * And if the reader arrives WHILE the flash runs, the flash YIELDS
		 * (agent review round 2, MINOR-2): the keyframe animates `opacity`, an
		 * animated value outranks every normal declaration, so for its 1.8s it
		 * would override `group-hover:opacity-100`, `group-focus-within:opacity-100`
		 * and the pinned state alike. Dropping the attribute on the reader's own
		 * arrival hands the row back to those classes for the rest of its life -
		 * the flash does not resume when they leave, on purpose: the reader has
		 * seen the row, and a second fade would be noise. Listener scope matches
		 * the guard's: the record's own turn, via `pointerenter` (which fires for
		 * descendants too) and `focusin`.
		 */
		const yieldToReader = () => {
			setArriving(false);
			turn.removeEventListener("pointerenter", yieldToReader);
			turn.removeEventListener("focusin", yieldToReader);
		};
		turn.addEventListener("pointerenter", yieldToReader);
		turn.addEventListener("focusin", yieldToReader);
		return () => {
			turn.removeEventListener("pointerenter", yieldToReader);
			turn.removeEventListener("focusin", yieldToReader);
		};
	}, [revealId, revealAt]);

	/*
	 * The attribute's deadline. `animationend` normally drops it (the render
	 * below); this is the belt for the gates that mean no animation ran at all
	 * (reduced motion, a touch context), where no `animationend` will ever
	 * arrive.
	 */
	useEffect(() => {
		if (!arriving) return;
		arrivalTimer.current = setTimeout(() => {
			arrivalTimer.current = null;
			setArriving(false);
		}, ROW_ARRIVAL_FALLBACK_MS);
		return () => {
			if (arrivalTimer.current !== null) clearTimeout(arrivalTimer.current);
		};
	}, [arriving]);

	const handleCopy = async () => {
		/*
		 * `Copied` is set ONLY on a true answer. `copyTarget` is the canonical
		 * path's single clipboard call site - it writes the text, logs and raises
		 * the existing `Failed to copy` toast when the write is refused - so a
		 * press that failed leaves the label alone instead of claiming an outcome
		 * the app did not get.
		 */
		if (!(await copyTarget(bodyText))) return;
		setCopied(true);
		if (resetTimer.current !== null) clearTimeout(resetTimer.current);
		resetTimer.current = setTimeout(() => {
			resetTimer.current = null;
			setCopied(false);
		}, COPY_FEEDBACK_MS);
	};

	/**
	 * Present the fork picker for THIS row's message - "fork from this message
	 * on", without the reader having to type `/fork` or re-find the message in
	 * the picker.
	 *
	 * THE ROW ASKS, IT DOES NOT OPEN. A destination's adapter needs the pane's
	 * canonical handle, command catalogue and rebind path, so the pane owns the
	 * presentation slot (`slash-dispatch.ts`); a control writing picker state
	 * directly would be a second presenter. The request carries the conversation
	 * AND the entry id: the entry is what makes this a cut rather than a whole-
	 * conversation fork, and it travels because this row is the only layer that
	 * knows which message it belongs to.
	 */
	const handleFork = () => {
		if (!conversationId || !entryId) return;
		/*
		 * THE INVOKER IS A BUTTON, not the row's toolbar box, and the difference
		 * is measured rather than stylistic (UX round 1, U2): the pane restores
		 * focus by calling `origin.focus()` (`slash-dispatch.ts`'s `closePicker`),
		 * and a `role="toolbar"` div with no `tabindex` is not focusable, so the
		 * call was a silent no-op and Escape dropped the reader on `document.body`.
		 * A `<button>` is focusable by construction, which is what makes the row's
		 * "Escape comes back to the control that opened it" true.
		 */
		requestPanel(
			"session.fork",
			menuTriggerRef.current ?? forkButtonRef.current,
			conversationId,
			{
				id: entryId,
				/*
				 * The reader's own words, so the picker can name the cut point back to
				 * them (UX round 1, U1): the row is a hover-revealed surface and the
				 * picker covers the transcript, so an excerpt is the only thing that can
				 * answer "did I point at the right message?" before the fork is taken.
				 */
				excerpt: forkExcerpt(bodyText),
			},
		);
		if (compact === "menu") {
			// The picker now owns focus. Its Escape returns to the surviving
			// trigger, not the Fork button the popover just unmounted.
			suppressMenuFocusRestore.current = true;
			setMenuOpen(false);
		}
	};

	/*
	 * One control per action id, chosen by the id the MODEL published rather than
	 * by a second list of buttons here. It is `link-toolkit.tsx`'s shape (`icons`
	 * / `presses` keyed by `LinkActionId`) for that file's reason: the model
	 * decides what is OFFERED - including that a row with no fork point offers no
	 * Fork - and this file decides only what each offer looks like. A hard-coded
	 * button list here would be a second place that has to agree with the model,
	 * which is the defect that convention exists to prevent.
	 *
	 * The `Record` is exhaustive over `AnswerActionId` on purpose: a fifth action
	 * added to the union fails the typecheck here rather than rendering nothing,
	 * which is how a withdrawn action stays a decision rather than an omission.
	 */
	const buttonClass = cn(
		"text-ink-dim hover:bg-transparent hover:text-ink",
		compact === "line" && "size-6",
	);
	// A deliberately opened tip below the action would obscure the time in
	// the popover. Its Escape also belongs to that popover, not a second layer.
	const tooltipSide = compact === "menu" ? "top" : "bottom";
	const closeFromTooltip =
		compact === "menu" ? () => setMenuOpen(false) : undefined;
	const controls: Record<AnswerActionId, ReactNode> = {
		copy: (
			/*
			 * `side="bottom"` is design round 1's D5: the tooltip at `top`
			 * opened over the turn's own last prose line (measured against the
			 * frame pair); below is the stamp band, quieter ground to cover.
			 * The design delta verifies it against frames and reverts if the
			 * stamp band reads worse.
			 */
			<Tooltip
				content={
					copied
						? t("ui.chat.response_actions.copied")
						: t("ui.chat.response_actions.copy")
				}
				side={tooltipSide}
				onEscapeKeyDown={closeFromTooltip}
			>
				<Button
					variant="ghost"
					size="icon-sm"
					aria-label={
						copied
							? t("ui.chat.response_actions.copied")
							: t("ui.chat.response_actions.copy")
					}
					className={buttonClass}
					onClick={handleCopy}
				>
					{copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
				</Button>
			</Tooltip>
		),
		speak: (
			<SpeakButton
				control={speechControl}
				side={tooltipSide}
				onTooltipEscape={closeFromTooltip}
				className={buttonClass}
			/>
		),
		fork: (
			/*
			 * THE GLYPH IS THE SIDEBAR'S. `chat-sidebar.tsx`'s row menu offers the
			 * same verb (`Fork conversation`) with `GitFork`, and two marks for one
			 * action would read as two different actions; this one names the
			 * DIRECTION the sidebar's cannot (the cut is at this message, not at
			 * the end), so the label carries the rest.
			 */
			<Tooltip
				content={t(
					"ui.chat.pickers.destination_pickers.fork_from_this_message",
				)}
				side={tooltipSide}
				onEscapeKeyDown={closeFromTooltip}
			>
				<Button
					variant="ghost"
					size="icon-sm"
					aria-label={t(
						"ui.chat.pickers.destination_pickers.fork_from_this_message",
					)}
					ref={forkButtonRef}
					className={buttonClass}
					onClick={handleFork}
				>
					<GitFork aria-hidden="true" />
				</Button>
			</Tooltip>
		),
	};

	const label =
		kind === "user"
			? userActionsLabel()
			: kind === "commentary"
				? t("ui.chat.commentary_actions.label")
				: kind === "response"
					? t("ui.chat.response_actions.label")
					: answerActionsLabel();
	// The selection sweeps target these roles independent of their placement.
	const marker =
		kind === "user"
			? { "data-lo-user-actions": "" }
			: kind === "commentary"
				? { "data-lo-gutter-actions": "" }
				: kind === "response"
					? { "data-lo-response-actions": "" }
					: { "data-lo-answer-actions": "" };
	const buttons = actions.map((action) => (
		<Fragment key={action}>{controls[action]}</Fragment>
	));
	if (compact === "menu") {
		return (
			<Popover
				open={menuOpen}
				onOpenChange={(open) => {
					if (open) suppressMenuFocusRestore.current = false;
					setMenuOpen(open);
				}}
			>
				<div
					ref={revealRef}
					{...marker}
					className={cn(
						"absolute end-0 top-0 z-10",
						actionRowVisibility(pinned || menuOpen),
						overlayClassName,
					)}
				>
					<PopoverTrigger asChild>
						<Button
							ref={menuTriggerRef}
							aria-label={label}
							variant="ghost"
							size="icon-sm"
							className={cn(buttonClass, "size-6")}
						>
							<Ellipsis aria-hidden="true" />
						</Button>
					</PopoverTrigger>
				</div>
				<PopoverContent
					aria-label={label}
					align="end"
					className="flex w-auto max-w-[min(18rem,calc(100vw-2rem))] flex-col gap-1 p-2"
					data-lo-response-action-menu=""
					onOpenAutoFocus={(event) => {
						// Focus the panel, not Copy's tooltip. Tab enters the
						// controls; the exact time is readable immediately.
						const panel = event.currentTarget;
						if (!(panel instanceof HTMLElement)) return;
						event.preventDefault();
						panel.focus({ preventScroll: true });
					}}
					onCloseAutoFocus={(event) => {
						if (!suppressMenuFocusRestore.current) return;
						suppressMenuFocusRestore.current = false;
						event.preventDefault();
					}}
				>
					<div
						role="toolbar"
						aria-label={label}
						className="flex items-center gap-1"
					>
						{buttons}
					</div>
					{answerTimestamp !== undefined && (
						<AbsoluteAnswerTime timestamp={answerTimestamp} />
					)}
				</PopoverContent>
			</Popover>
		);
	}
	return (
		<div
			role="toolbar"
			aria-label={label}
			ref={revealRef}
			onAnimationEnd={(event) => {
				/*
				 * `animationend` BUBBLES (agent review round 2, NIT-1): without this
				 * guard a descendant's animation ending would drop this row's
				 * attribute and truncate the flash. Latent today - the only animated
				 * descendant is the infinite spinner, which never ends - but the guard
				 * is what keeps it latent.
				 */
				if (event.target !== event.currentTarget) return;
				setArriving(false);
			}}
			{...(arriving ? { "data-lo-arrive": "" } : {})}
			{...marker}
			/*
			 * `shrink-0` and one line at every width (memo (c)): the buttons are the
			 * row's fixed part and the caption beside them is the part that truncates,
			 * so the toolbar must never be the thing a narrow column squeezes.
			 */
			className={cn(
				/*
				 * NO CONTAINER (operator report, 2026-10-20, second wording: "small bare
				 * icons - no boxes, no borders, no container, no background surface, no
				 * divider"). This used to wear `FLOATING_TOOLBAR_CHROME` - the selection
				 * strip's ground, hairline, radius and padding - and that pill is the
				 * exact regression the operator screenshotted beside the timestamp. The
				 * strip is a DIFFERENT surface (it floats over a selection and needs a
				 * readable edge); this row is one of the transcript's own lines and takes
				 * none of it. What is left is the buttons' own ink and the reveal, so
				 * there is nothing to style away for the overlay arm either.
				 */
				overlay
					? cn(
							/*
							 * `flex h-8 items-center` is the row's own geometry, not the removed
							 * chrome's: `absolute` needs a box to position against, the 32px
							 * height is the reserved line the foot line also takes, and
							 * without `flex` the `gap-1` between the icons would not apply.
							 */
							"absolute z-10 flex h-8 items-center gap-1",
							"-top-2 end-0",
							actionRowVisibility(pinned),
							overlayClassName,
						)
					: cn(
							/*
							 * `gap-1` is the only spacing these bare icons get: each keeps its
							 * own hit target (`icon-sm`'s box) and 4px separates them, which is
							 * the gap the old floating row's padding implied without its pill.
							 * `flex items-center` is load-bearing now that the chrome is gone -
							 * a bare `shrink-0 gap-1` is a block box with no flex context, so
							 * `gap` would do nothing and the icons would sit on the baseline.
							 */
							"flex shrink-0 items-center gap-1",
							// The foot line is as tall as its actual text. Center the
							// compact buttons without setting an invisible height.
							compact === "line" ? "h-0" : "h-8",
							actionRowVisibility(pinned),
						),
			)}
		>
			{buttons}
		</div>
	);
});
