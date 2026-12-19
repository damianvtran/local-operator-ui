/**
 * The pending `ask` gate's options, as controls the user can actually press.
 *
 * ## Why this exists
 *
 * The options used to render as an inert `<ul>` of muted text under the
 * question callout, numbered `1.`, `2.`, `3.`. Nothing was clickable, so the
 * only way to answer was to retype a label into the composer — and the
 * numerals invited the one answer the agent could not use, because typing `1`
 * sent the literal string "1" rather than the first option. A list that
 * enumerates choices and then refuses to accept one is a dead affordance
 * wearing a live one's clothes.
 *
 * The parity target is the terminal's ask picker
 * (`local_operator/tui/widgets/ask_picker.py`), which is the backend repo's
 * own answer to this: one question, options selectable by keyboard and mouse,
 * and — the part that matters for the wire — **it answers with TEXT, not an
 * index**. Its module docstring states the rule directly: "It answers with
 * TEXT, not an index", because the free-text row hands back a string that was
 * never in `options` and an index cannot express that. So these buttons submit
 * `option.label`, and the composer remains a first-class way to answer.
 *
 * ## Why the options are NOT inside the accent wash
 *
 * The obvious layout puts the buttons inside the `AgentQuestion` callout, so
 * the gate is literally one bordered card. Measured against the twelve
 * palettes, that layout cannot be built out of the roles we have:
 *
 * - A control's edge must clear 3:1 against the ground behind it (branding
 *   § 3, enforced by `CONTROLS` in `scripts/contrast-contract.mjs`). On
 *   `accent-wash`, `border-control` measures **2.89:1 on iceberg** — under the
 *   floor, so a standard control border inside the wash is not legal.
 * - The one border role that does clear it there is `accent` (4.73:1 at worst,
 *   sage). Spending it here is what the TUI deliberately refused: its
 *   `RECOMMENDED_TAG` comment records that the accent is already spent on this
 *   card for "what ENTER will take", and a second accent meaning on the same
 *   frame makes the accent say two things at once. Eight accent-bordered
 *   buttons would also blow § 2's budget of about three accent spends a screen.
 *
 * So the callout keeps the accent and owns the question, and the options sit
 * directly beneath it on the transcript's own ground with the standard control
 * triple (`surface` fill, `border-control` edge, `ink` label) — the same
 * triple the `secondary` button variant uses. They are one unit with the
 * callout by proximity and a shared left rail, which is what "one card" buys
 * the reader; they are not one element, because the contrast contract says
 * that element cannot exist in any theme.
 *
 * ## The docked form (chat redesign §F1)
 *
 * The card no longer sits in the transcript: `QuestionDock` draws it above the
 * composer, on the pane's own ground, with the accent spent on the dock's border
 * alone. So the options drop their own `border-control` edge and become full-width
 * ROWS - a keycap in `ink-dim`, the label in `ink`, a ground step under the
 * pointer and on the roving selection - which is the list-row idiom this app
 * already has, stepped to `sunken` because the card is `elevated` (the browser tab
 * strip's measured hover step), not a fourth way to draw a control. The row's
 * boundary is its focus outline and its hover ground; it is inside a bordered
 * card, so it needs no edge of its own to read as one of a set.
 *
 * KEYS, and why they live on the fieldset rather than on each button. `Up`/`Down`
 * move a ROVING selection (focus moves with it, so the browser's own outline is the
 * selection mark and a screen reader follows it), `1`-`9` answer directly, and
 * `Enter` answers the focused row by the button's native activation. The mapping is
 * `askOptionKeyIntent` - a pure function, so the suite can assert every key without
 * a DOM - and the component only applies what it returns. `Escape` is NOT handled
 * here: it belongs to the dock, which collapses the card to a pill.
 *
 * ## Why this is not the shared `Button`
 *
 * `Button` is `inline-flex`, `whitespace-nowrap` and fixed-height by size. An
 * option carries a label AND its consequence line, both of which wrap, so it
 * needs a left-aligned block that grows. The colour rules are copied from the
 * `secondary` variant rather than re-invented, so the two stay in step:
 * `hover:bg-elevated` (hover is a colour step; nothing lifts or scales),
 * `disabled:` changes colour and never opacity, and focus is the global
 * `:focus-visible` outline from `styles/index.css` rather than a local ring.
 */

import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import type { KeyboardEvent } from "react";
import type { PendingDesktopGate } from "../../../../../../shared/desktop-session-contract";
import { AskRecommendedBadge, recommendedIndexes } from "../ask-recommended";

export type AskOptionsProps = {
	/** The gate's options, in the order the wire carried them. */
	options: PendingDesktopGate["options"];
	/**
	 * Index of the recommended option, into `options` as carried.
	 *
	 * Marked, never pre-selected: this card is a set of actions, not a form
	 * with a default, and a pre-selected control implies an Enter that submits
	 * something the user never chose. The harness has already rotated the
	 * recommended option to index 0, so this is normally 0 when present.
	 *
	 * THE ADVICE AND THE ROVING SELECTION ARE TWO STATES, and the split is the
	 * point of the mark: the cursor (focus, which is this card's selection - see
	 * the keys note above) moves with the arrow keys while this stays where it
	 * is. A mark that were only "this row is selected" would be ERASED the moment
	 * the user pressed Down to weigh the alternative he is choosing against.
	 */
	recommended?: number | null;
	/**
	 * Every recommended row when two or more are (`PendingDesktopGate.recommended_all`);
	 * absent for one, where `recommended` alone marks the row.
	 */
	recommendedAll?: number[] | null;
	/**
	 * An answer is in flight, or this gate's answer has already been sent.
	 * Disables every option so a second click — or a click racing a typed send —
	 * cannot post a second answer for one question.
	 *
	 * "Already been sent" is the second half of that, and it is not the same
	 * moment: `pending_gate` is only cleared by the next stream frame, so between
	 * the owner accepting an answer and that frame arriving the card would come
	 * back live against a gate that is already answered, and a second press would
	 * post a second answer for a one-shot question (code review round 1, R-MINOR).
	 */
	busy?: boolean;
	/** Submit this option's label as the answer. */
	onAnswer: (label: string) => void;
	/**
	 * What to DRAW for an option when it differs from what is SUBMITTED. The
	 * submitted `label` is the wire/protocol token; the client's own approval pair
	 * uses this to show localized words while still submitting `label` verbatim.
	 */
	display?: (option: PendingDesktopGate["options"][number]) => {
		label: string;
		description?: string;
	};
	/** Stable prefix for option keys, so two gates never share a key. */
	requestId: string;
	/**
	 * On a SHORT WINDOW (viewport height <= 760 px) draw each description on
	 * the label's line, muted, single-line and truncated (full text in `title`),
	 * in a 36 px row instead of a two-line one. The inline dock's approval pair
	 * asks for it (design round 2, S5): at 1024x600 the two-line pair took 124 of
	 * the card's 274 px, leaving the question - what is being approved - one
	 * faded line. A media query rather than a measured switch because the
	 * budget it buys is the window's, and CSS flips it with no layout pass.
	 * Rows stay full width and >= 36 px tall; above 760 px nothing changes.
	 */
	inlineDescriptions?: boolean;
	/**
	 * Ground tone of the card hosting these options:
	 * - `"elevated"` (default, legacy ask card): rows step to `sunken` on hover/focus.
	 * - `"surface"` (borderless approval card, matching AskBar): rows step to `row-hover`.
	 */
	tone?: "elevated" | "surface";
};

/**
 * What one key press on the options means, or `null` when it is not the card's.
 *
 * Pure so every key is assertable without a DOM (`scripts/ask-options.test.mjs`).
 * `focused` is the index of the option holding focus, or -1 when focus is on the
 * fieldset itself. Modified chords are never the card's: `Cmd+1` and friends
 * belong to the app. Digits past the option count, and every key while an answer
 * is in flight, fall through so the browser keeps their native meaning.
 */
export type AskOptionKeyIntent =
	| { kind: "move"; index: number }
	| { kind: "answer"; index: number };

const OPTION_DIGIT_KEY = /^[1-9]$/;

export const askOptionKeyIntent = (
	event: Pick<
		KeyboardEvent,
		"key" | "altKey" | "ctrlKey" | "metaKey" | "shiftKey"
	> & { repeat?: boolean },
	focused: number,
	count: number,
	busy: boolean,
): AskOptionKeyIntent | null => {
	if (busy || count === 0) return null;
	if (event.altKey || event.ctrlKey || event.metaKey) return null;
	if (event.key === "ArrowDown" && !event.shiftKey)
		return { kind: "move", index: focused < 0 ? 0 : (focused + 1) % count };
	if (event.key === "ArrowUp" && !event.shiftKey)
		return {
			kind: "move",
			index: focused <= 0 ? count - 1 : focused - 1,
		};
	if (!event.shiftKey && !event.repeat && OPTION_DIGIT_KEY.test(event.key)) {
		const index = Number(event.key) - 1;
		return index < count ? { kind: "answer", index } : null;
	}
	return null;
};

export const AskOptions = ({
	options,
	recommended,
	recommendedAll,
	busy = false,
	onAnswer,
	requestId,
	display,
	inlineDescriptions = false,
	tone = "elevated",
}: AskOptionsProps) => {
	useI18nLocale();
	if (options.length === 0) return null;

	// A `secret` ask arrives with EMPTY options and is answered from the dock's
	// own masked field (`question-dock.tsx`'s `SecretAnswer`), so the guard
	// above is also what keeps this component out of the credential path
	// entirely — there is no option list to render and nothing here reads the
	// typed value.
	// THE ONE VALIDATED READ of the recommendation, shared with the drawer card
	// (`ask-recommended.tsx`'s `recommendedIndexes`) so the two cannot disagree about
	// which rows are marked: an index that is absent, null, out of range or not an
	// integer badges NOTHING rather than the wrong row.
	const marked = recommendedIndexes(
		recommended,
		recommendedAll,
		options.length,
	);
	/*
	 * Resolved ONCE per option, not once per field. `display` is a catalogue
	 * lookup and the row reads both the label and the description, so calling it
	 * at each site ran it twice per option per render for one value (review
	 * round 1, N3). One array keeps the two readings identical as well - a
	 * translator whose label and description are resolved separately cannot
	 * disagree with itself.
	 */
	const shown = options.map((option) => display?.(option) ?? option);

	return (
		/*
		 * A `fieldset`, not a `div role="group"`: it IS the semantic element for a
		 * labelled group of controls, so the grouping survives without an ARIA
		 * role restating what the markup already says.
		 *
		 * The browser's default `fieldset` box is reset (`min-w-0` in particular,
		 * which a fieldset sets to `min-content` and which would stop the long
		 * labels below from wrapping inside a flex column).
		 *
		 * ## Why the band has a ceiling, and why it scrolls inside itself
		 *
		 * Eight options put the question out of the pane. Measured at the app's own
		 * default window (1380x900, a ~617px pane): the gate's ink ran 664.6px from
		 * the callout's top to the last row, so with the transcript pinned to its
		 * newest content the callout, the eyebrow and the whole first row sat above
		 * the top edge — the question the options are answers to, gone, which is the
		 * one thing § 7's first tier cannot do (design round 1, D1). The parity
		 * target caps its own option list and keeps the question pinned for exactly
		 * this reason.
		 *
		 * 380px is six two-line rows: past that the band stops growing and scrolls
		 * itself, so the callout above it and the hint below it stay on screen at the
		 * app's default window and at every size above it (measured on the live surface
		 * and on the eight-option story: panes 620 and 617 put the callout at 79.4 and
		 * 76.4 with the hint at 541.2 and 538.2, both fully visible). The scope is
		 * stated rather than implied because an earlier version of this comment claimed
		 * "every window size the app allows", and at the 800x600 floor it does not: the
		 * pane is 317px there and the callout still sits at -223.56, above the pane
		 * entirely (design round 2, D11). No band cap can fix that — at 317 the scroller
		 * is 269px against a gate of roughly 475 — the fix is pinning the pane to a
		 * pending gate, which is a transcript-scroller change and is tracked as a
		 * follow-up rather than smuggled into this one. The padding is not decorative
		 * either —
		 * a `2px` focus ring at `offset 2px` is clipped by an overflow container, so
		 * the top and bottom rows need 4px of room inside it. The `mt-1` above
		 * compensates so the callout→first-row distance the design round approved
		 * stays 8px (`mt-1` 4px + `py-1` 4px).
		 */
		<fieldset
			/*
			 * MACHINE IDENTITY, NOT THE ACCESSIBLE NAME. The band's name is translated
			 * (`ui.chat.asks.answer_options`), so the keyboard paths that find this card -
			 * the press probe, the card-on-screen check and the focus restore in
			 * `chat-page.tsx`, and the first-live-option reader in `message-input.tsx` -
			 * cannot query the English label they used to spell. The marker is emitted
			 * here and read there; the label below stays catalogue-backed and unchanged,
			 * because a reader still has to HEAR what this band is.
			 */
			data-ask-options
			aria-label={t("ui.chat.asks.answer_options")}
			className="flex min-w-0 max-h-[380px] flex-col gap-0.5 overflow-y-auto border-0 p-1"
			onKeyDown={(event) => {
				const buttons = Array.from(
					event.currentTarget.querySelectorAll<HTMLButtonElement>(
						"button[data-ask-option]",
					),
				);
				const intent = askOptionKeyIntent(
					event,
					buttons.indexOf(event.target as HTMLButtonElement),
					options.length,
					busy,
				);
				if (intent === null) return;
				event.preventDefault();
				if (intent.kind === "move") buttons[intent.index]?.focus();
				else onAnswer(options[intent.index].label);
			}}
		>
			{options.map((option, index) => (
				<button
					key={`${requestId}-${String(index)}`}
					type="button"
					data-ask-option=""
					disabled={busy}
					onClick={() => onAnswer(option.label)}
					className={cn(
						// A full-width 34px row at radius 6 (§F1). TWO couplings keep its box
						// around a wrapped description (issue #762), and the first is the
						// defect the reporter's screenshot shows:
						//
						// 1. `shrink-0`: the band is a capped flex column (`max-h-[380px]`),
						//    so without this a tall list is COMPRESSED to fit the cap
						//    instead of scrolling — nine wrapped rows measure 372px of
						//    content and each row's box ends ~37px short of its own column,
						//    which is what puts the next row's ordinal and label on top of
						//    the description above it. The band's `overflow-y-auto` is the
						//    intended behaviour; the shrink was starving it.
						// 2. `items-start`, NOT `items-baseline`: the keycap is aligned to
						//    the column's first line by the ordinal's own line box (its
						//    `leading` below), not by a baseline coupling across a column
						//    that can be multi-line.
						"flex min-h-[34px] w-full shrink-0 items-start gap-3 rounded-sm px-2 py-2 text-left",
						inlineDescriptions && "[@media(max-height:760px)]:min-h-9",
						// Colour-only transition: hover is a colour step, and nothing on
						// this card lifts, scales or translates.
						"transition-colors duration-fast ease-out-quart",
						// The roving selection IS focus, so the selected row takes the same
						// ground as the hovered one: the eye reads one "this row" state.
						// `sunken` on the legacy `elevated` card (`elevated` -> `sunken` is
						// the measured step in scripts/contrast-contract.mjs), and
						// `row-hover` on the borderless `surface` approval card to match AskBar.
						tone === "surface"
							? "hover:bg-row-hover focus-visible:bg-row-hover"
							: "hover:bg-sunken focus-visible:bg-sunken",
						// Disabled changes colour, never opacity.
						"disabled:bg-transparent disabled:text-ink-disabled",
					)}
				>
					{/*
					 * The ordinal is decoration, and `aria-hidden` is what keeps it
					 * that way: without it the accessible name reads "1. Popup is
					 * open" and a reader has to parse a number that means nothing to
					 * the agent. It is kept visible because it is the shortcut the
					 * terminal card teaches (digits 1-9 jump to an option) and
					 * because a numbered list is how the model wrote the question —
					 * and typing that numeral now resolves to this label rather than
					 * sending "1", so the numeral is no longer a lie.
					 *
					 * Which is exactly why it stops at nine. `resolveNumericAnswer`
					 * accepts 1-9, and the terminal's shortcut has no tenth rung
					 * either, so a `10.` here would be a key that cannot be pressed —
					 * the same class of lie as the numeral that used to reach the
					 * wire verbatim. Rows past nine lose the ordinal column and stay
					 * pressable, which is the honest drawing of what they are (UX
					 * round 2, U11).
					 */}
					{index >= 9 && <span aria-hidden={true} className="w-4 shrink-0" />}
					{index < 9 && (
						<span
							aria-hidden={true}
							className={cn(
								// The keycap column: a fixed width so every label starts on one
								// edge, `ink-dim` because it is a hint rather than content.
								"w-4 shrink-0 text-center font-mono text-mono-sm",
								// The numeral rides the label column's FIRST line through its
								// line box, now that the row no longer baseline-aligns it
								// (issue #762): `text-body-sm` at its own leading is that first
								// line box, and `leading` utilities are em-relative, so the
								// label's own tokens are what has to be named. A later change
								// to the label step carries the keycap with it.
								"leading-[calc(var(--text-body-sm)*var(--text-body-sm--line-height))]",
								busy ? "text-ink-disabled" : "text-ink-dim",
							)}
						>
							{index + 1}
						</span>
					)}
					<span
						className={cn(
							"flex min-w-0 flex-1 flex-col gap-0.5",
							inlineDescriptions &&
								"[@media(max-height:760px)]:flex-row [@media(max-height:760px)]:items-baseline [@media(max-height:760px)]:gap-2",
						)}
					>
						<span
							className={cn(
								"flex flex-wrap items-baseline gap-x-2 gap-y-0.5",
								inlineDescriptions && "[@media(max-height:760px)]:shrink-0",
							)}
						>
							<span
								className={cn(
									"min-w-0 text-body-sm",
									busy ? "text-ink-disabled" : "text-ink",
									/*
									 * THE LABEL IS BOLDED WHERE IT IS RECOMMENDED (operator ask,
									 * 2026-10-04). It was reported in the same size, weight and ink
									 * as every other label, so the only signal was the word beside
									 * it - and the word read as part of the description. The weight
									 * step is the half that survives when the badge is skimmed past,
									 * and `semibold` rather than a colour: a hue here would fail AA
									 * on the light theme (see `ask-recommended.tsx`), and the accent
									 * is already spent on the callout above.
									 */
									marked.has(index) && "font-semibold",
								)}
							>
								{shown[index].label}
							</span>
							{marked.has(index) && (
								/*
								 * The glyph + word mark, and the reason it is a shared module
								 * rather than a span here: the drawer card carries the same fact
								 * through a different wire shape, and the two must not be able to
								 * drift into two treatments (see `ask-recommended.tsx`).
								 *
								 * NOT the accent and NOT uppercase. The caps were borrowed from
								 * a surface that has no hue to work with (`ask_picker.py` draws
								 * its badge at `fg` + bold); here the accent is already spent on
								 * the callout above, so a second accent spend makes it say two
								 * things on one frame and takes the screen past § 2's budget of
								 * three (design round 1, D2, measured: the badge and the callout
								 * border were the same `rgb` in every palette).
								 *
								 * Two elements, not one, and that is what keeps it visible while
								 * the roving selection moves: this is keyed on `marked`, the
								 * cursor rides `focus-visible:bg-sunken` on whichever row the
								 * user arrows onto, and neither reads the other.
								 */
								<AskRecommendedBadge
									className={busy ? "text-ink-disabled" : undefined}
								/>
							)}
						</span>
						{/*
						 * The consequence line stays. Both the phone card and the
						 * terminal picker show it, and it is frequently the only thing
						 * that distinguishes two options whose labels are near
						 * synonyms — dropping it makes the user answer a thinner
						 * question than the model asked.
						 */}
						{shown[index].description && (
							<span
								data-ask-option-description=""
								title={
									inlineDescriptions ? shown[index].description : undefined
								}
								className={cn(
									"text-body-sm",
									inlineDescriptions &&
										"[@media(max-height:760px)]:min-w-0 [@media(max-height:760px)]:truncate",
									busy ? "text-ink-disabled" : "text-ink-muted",
								)}
							>
								{shown[index].description}
							</span>
						)}
					</span>
				</button>
			))}
		</fieldset>
	);
};
