/**
 * Shared question-control building blocks for both Session `<AskBar>` and Fleet
 * `<AskPanel>` / `<AskDrawer>` (`redesign-spec.md` §5.3).
 *
 * Extracted from `ask-panel.tsx` so both surfaces keep one source of truth for:
 * - `AskQuestionMarkdown` + `ProposalReviewNotice`
 * - `AskCommandRow` placement
 * - `AskMark` (radio circle vs checkbox square) + `AskRecommendedBadge`
 * - Single-select, multi-select, non-Console `Other` + `AskAnswerField`
 * - Free-text-only `AskAnswerField`
 * - Secret masked `<input type="password" data-ask-secret={question.id}>`
 * - Dismiss reason vocabulary & approval placement contract
 */

import { KeyboardShortcut } from "@shared/components/common/keyboard-shortcut";
import { cn } from "@shared/lib/utils";
import { Check } from "lucide-react";
import {
	type MutableRefObject,
	useImperativeHandle,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { t } from "../../../../../../i18n/messages";
import type {
	PendingAsk,
	PendingAskQuestion,
} from "../../../../../../shared/desktop-session-contract";
import type { AskAgentPlacement, AskCommandHint } from "../../ask-command";
import {
	type AskDismissReason,
	type AskOther,
	askCellWith,
	askOtherSeed,
	askTicks,
} from "../../ask-queue";
import { parseProfileProposalCard } from "../../profile-proposal-ask";
import { AskRecommendedBadge, recommendedIndexes } from "../ask-recommended";
import { AskAnswerField, commitOnEnter } from "./ask-answer-field";
import {
	ASK_OPTIONS_MAX_H,
	AskScrollBody,
	ProposalReviewNotice,
} from "./ask-bounds";
import { AskCommandRow } from "./ask-command";
import type { AskDictationScope } from "./ask-dictation";
import { AskQuestionMarkdown } from "./ask-question-markdown";

/**
 * The reason chooser's copy, and the receipt each reason earns: ONE table, so
 * the label a reader chooses and the label the receipt reports cannot drift.
 */
export const DISMISS_REASONS: readonly AskDismissReason[] = [
	"moot",
	"answered_in_chat",
];

export const dismissReasonTitle = (reason: AskDismissReason): string =>
	reason === "moot"
		? t("ui.chat.asks.dismiss.moot.title")
		: t("ui.chat.asks.dismiss.answered_in_chat.title");

export const dismissReasonNote = (reason: AskDismissReason): string =>
	reason === "moot"
		? t("ui.chat.asks.dismiss.moot.note")
		: t("ui.chat.asks.dismiss.answered_in_chat.note");

export const dismissReceipt = (reason: AskDismissReason): string =>
	reason === "moot"
		? t("ui.chat.asks.dismiss.receipt.moot")
		: t("ui.chat.asks.dismiss.receipt.answered_in_chat");

/**
 * The mount owns the backend and catalogue. Standalone drawers/bars have
 * neither; no source means unknown, not a reason to withhold Confirm.
 */
export type AskApprovalPlacementSource = {
	isRemote: (sessionId: string | null | undefined) => boolean;
	subscribe: (onChange: () => void) => () => void;
};

export const UNKNOWN_APPROVAL_PLACEMENT: AskApprovalPlacementSource = {
	isRemote: () => false,
	subscribe: () => () => {},
};

/** One press of a suggested command's Insert or confirmed Run. */
export type AskCommandRequest = {
	ask: PendingAsk;
	questionId: string;
	command: string;
	submit: boolean;
};

/** The placement a mount that supplies none gets: not provably here. */
export const UNKNOWN_PLACEMENT: AskAgentPlacement = { kind: "unknown" };

/**
 * Radio / checkbox cardinality mark shared by option rows and the `Other` row.
 */
export const AskMark = ({
	chosen,
	multi,
}: {
	chosen: boolean;
	multi: boolean;
}) => (
	<span
		aria-hidden="true"
		className={cn(
			"mt-[3px] h-3.5 w-3.5 shrink-0 border",
			multi ? "rounded-[2px]" : "rounded-full",
			chosen ? "border-accent bg-accent" : "border-control",
		)}
	/>
);

/**
 * The first live control a question offers, in document order: an option row,
 * the masked secret field, or an answer textarea.
 */
export const LIVE_CONTROL =
	"button[data-ask-option]:not([disabled]), input[data-ask-secret]:not([disabled]), textarea[data-ask-other]:not([disabled])";

/** The shared free-form prompt across `Other` hint, `Other` field, and free-text field. */
export const otherPrompt = (): string => t("ui.chat.ask_panel.other_prompt");

/**
 * Focus a control the user's own press asked for, placing the caret at the end
 * of existing text when the target is a textarea.
 */
export const focusAtEnd = (control: HTMLElement | null | undefined) => {
	if (control === null || control === undefined) return;
	control.focus();
	if (control.tagName !== "TEXTAREA") return;
	const field = control as HTMLTextAreaElement;
	const end = field.value.length;
	field.setSelectionRange(end, end);
};

function ChoiceKeycap({ shortcut }: { shortcut?: string }) {
	return shortcut ? (
		<span aria-hidden="true" className="inline-flex shrink-0">
			<KeyboardShortcut shortcut={shortcut} />
		</span>
	) : null;
}

export type AskQuestionFieldProps = {
	question: PendingAskQuestion;
	/** A Console confirmation never accepts prompt contents as an answer. */
	choicesOnly?: boolean;
	/** This question's draft cell: the ticked labels and, last, the `Other` text. */
	selected: string[];
	secret: string;
	/** The masked field's copy; the host reads `askSecretPlaceholder`, the submit's own rules. */
	secretPlaceholder: string;
	disabled: boolean;
	dictation: AskDictationScope;
	/** Writes the question's complete next draft cell. */
	onCell: (cell: string[]) => void;
	onSecret: (value: string) => void;
	/** Enter in an answer/secret field advances to next unanswered or submits when complete. */
	onAdvance: (questionId: string) => void;
	/**
	 * Optional callback fired ONLY when a predefined single-select option is
	 * clicked (`!multi`, never on `Other` or multi-select). Used by `<AskBar>`
	 * to schedule its 200ms auto-advance without touching `<AskPanel>`.
	 */
	onSingleOptionPick?: (optionLabel: string) => void;
	/**
	 * Armed by the user's own press on the `Other` row and spent by the field's
	 * layout effect so focus lands on THAT press and on no mount/re-render.
	 */
	focusOtherRef: MutableRefObject<string | null>;
	/** Only the active composer bar handles choice shortcuts, never Fleet. */
	focusOtherShortcut?: MutableRefObject<(() => void) | null>;
	/**
	 * Suggested-command row inputs. Omit when the host renders `<AskCommandRow>`
	 * outside its own scroll container (as `<AskBar>` does so `Insert`/`Run`
	 * never clip inside the bounded question body).
	 */
	command?: {
		hint: AskCommandHint;
		placement: AskAgentPlacement;
		onInsert?: () => void;
		onRun?: () => void;
	};
	/**
	 * When true, skip nested viewport-capped scrollers (`AskScrollBody` and
	 * `ASK_OPTIONS_MAX_H`) because the host (`<AskBar>`) already owns one
	 * bounded scroll body (28vh, or 40vh beside an Ask's browser tab).
	 */
	compactScrollBody?: boolean;
};

/**
 * One question's full control set: prose + optional proposal notice, optional
 * command row, secret masked input, single/multi option list + optional
 * `Other`, or always-open free-text field.
 */
export const AskQuestionField = ({
	question,
	choicesOnly = false,
	selected,
	secret,
	secretPlaceholder,
	disabled,
	dictation,
	onCell,
	onSecret,
	onAdvance,
	onSingleOptionPick,
	focusOtherRef,
	focusOtherShortcut,
	command,
	compactScrollBody = false,
}: AskQuestionFieldProps) => {
	const options = question.options ?? [];
	const multi = question.multi === true;
	const marked = recommendedIndexes(
		question.recommended,
		question.recommended_all,
		options.length,
	);
	const labels = options.map((option) => option.label);
	const [other, setOther] = useState<AskOther>(() =>
		askOtherSeed(selected, labels),
	);
	const ticks = askTicks(selected, labels, other);
	const otherField = useRef<HTMLTextAreaElement>(null);
	// Revealing the editor isn't a selection. In particular, askTicks must read
	// the Other that wrote the cell, not a remembered text equal to a radio label.
	const [previewOther, setPreviewOther] = useState(false);
	const showOther = !choicesOnly && (other.open || previewOther);
	const keys = focusOtherShortcut && !disabled ? "1234567890" : "";
	const otherKey = keys ? (keys[options.length] ?? "O") : undefined;
	useImperativeHandle(focusOtherShortcut, () => () => {
		if (choicesOnly) return;
		if (showOther) return focusAtEnd(otherField.current);
		focusOtherRef.current = question.id;
		setPreviewOther(true);
	});
	// biome-ignore lint/correctness/useExhaustiveDependencies: visibility is the trigger, not a value read in the body
	useLayoutEffect(() => {
		if (focusOtherRef.current !== question.id) return;
		focusOtherRef.current = null;
		focusAtEnd(otherField.current);
	}, [showOther]);
	const proposal = parseProfileProposalCard(question.question);
	const writeOther = (next: AskOther) => {
		setPreviewOther(false);
		setOther(next);
		onCell(askCellWith(ticks, multi, next));
	};

	const questionContent = (
		<>
			<AskQuestionMarkdown
				content={proposal ? proposal.body : question.question}
			/>
			{proposal ? (
				<ProposalReviewNotice proposal={proposal} className="mt-1.5" />
			) : null}
		</>
	);

	const optionRows = options.map((option, index) => {
		const chosen = ticks.includes(option.label);
		const recommended = marked.has(index);
		return (
			<button
				key={option.label}
				type="button"
				data-ask-option={option.label}
				aria-keyshortcuts={keys[index]}
				disabled={disabled}
				aria-pressed={multi ? chosen : undefined}
				aria-checked={multi ? undefined : chosen}
				role={multi ? "checkbox" : "radio"}
				onClick={() => {
					if (!multi) {
						setPreviewOther(false);
						if (other.open) setOther({ ...other, open: false });
						onCell([option.label]);
						onSingleOptionPick?.(option.label);
						return;
					}
					onCell(
						askCellWith(
							chosen
								? ticks.filter((label) => label !== option.label)
								: [...ticks, option.label],
							true,
							other,
						),
					);
				}}
				className={cn(
					"flex w-full items-start gap-2 rounded-sm pe-2 ps-2.5 py-1.5 text-start text-body-sm",
					chosen ? "bg-row-selected" : "hover:bg-row-hover",
					disabled ? "text-ink-dim" : "text-ink",
				)}
			>
				<AskMark chosen={chosen} multi={multi} />
				<span className="min-w-0 flex-1">
					<span className="flex items-baseline gap-x-2">
						<span className="min-w-0">{option.label}</span>
						{recommended ? <AskRecommendedBadge variant="badge" /> : null}
					</span>
					{option.description ? (
						<span className="block text-ink-muted text-meta">
							{option.description}
						</span>
					) : null}
				</span>
				{chosen ? (
					<Check
						aria-hidden="true"
						className="mt-[3px] size-3.5 shrink-0 text-accent"
					/>
				) : null}
				<ChoiceKeycap shortcut={keys[index]} />
			</button>
		);
	});

	return (
		<div className="flex flex-col gap-1.5" data-lo-ask-question={question.id}>
			{compactScrollBody ? (
				<div>{questionContent}</div>
			) : (
				<AskScrollBody containOverscroll={false}>
					{questionContent}
				</AskScrollBody>
			)}
			{command && !choicesOnly ? (
				<AskCommandRow
					hint={command.hint}
					placement={command.placement}
					onInsert={command.onInsert}
					onRun={command.onRun}
					enabled={!disabled}
				/>
			) : null}
			{question.secret && !choicesOnly ? (
				<input
					data-ask-secret={question.id}
					type="password"
					autoComplete="off"
					autoCorrect="off"
					spellCheck={false}
					disabled={disabled}
					value={secret}
					onChange={(event) => onSecret(event.target.value)}
					onKeyDown={commitOnEnter(() => onAdvance(question.id))}
					placeholder={secretPlaceholder}
					aria-label={t("ui.chat.asks.answer_aria", {
						question: question.question,
					})}
					className="w-full rounded-md border border-control bg-surface px-2 py-1.5 text-body text-ink placeholder:text-ink-dim disabled:placeholder:text-ink-disabled"
				/>
			) : options.length > 0 ? (
				<div className="flex flex-col" role={multi ? "group" : "radiogroup"}>
					{compactScrollBody ? (
						<div className="flex flex-col">{optionRows}</div>
					) : (
						<div
							data-lo-ask-options-scroll=""
							className={cn(
								"flex min-h-0 flex-col overflow-y-auto",
								ASK_OPTIONS_MAX_H,
							)}
						>
							{optionRows}
						</div>
					)}
					{!choicesOnly && (
						<button
							type="button"
							data-ask-option-other=""
							aria-keyshortcuts={otherKey}
							disabled={disabled}
							aria-pressed={multi ? other.open : undefined}
							aria-checked={multi ? undefined : other.open}
							role={multi ? "checkbox" : "radio"}
							onClick={() => {
								if (multi && other.open) {
									writeOther({ ...other, open: false });
									return;
								}
								if (showOther) focusAtEnd(otherField.current);
								else focusOtherRef.current = question.id;
								if (!other.open) writeOther({ ...other, open: true });
							}}
							className={cn(
								"flex w-full items-start gap-2 rounded-sm pe-2 ps-2.5 py-1.5 text-start text-body-sm",
								other.open ? "bg-row-selected" : "hover:bg-row-hover",
								disabled ? "text-ink-dim" : "text-ink",
							)}
						>
							<AskMark chosen={other.open} multi={multi} />
							<span className="min-w-0 flex-1">
								<span className="block">{t("ui.chat.asks.other_label")}</span>{" "}
								{showOther ? null : (
									<span className="block text-ink-muted text-meta">
										{otherPrompt()}
									</span>
								)}
							</span>
							{other.open ? (
								<Check
									aria-hidden="true"
									className="mt-[3px] size-3.5 shrink-0 text-accent"
								/>
							) : null}
							<ChoiceKeycap shortcut={otherKey} />
						</button>
					)}
					{showOther ? (
						<div className="pt-1 pe-1 pb-1 ps-8">
							<AskAnswerField
								questionId={question.id}
								fieldRef={otherField}
								dictation={dictation}
								value={other.text}
								disabled={disabled}
								ariaLabel={t("ui.chat.asks.answer_aria", {
									question: question.question,
								})}
								placeholder={otherPrompt()}
								onChange={(text) => writeOther({ open: true, text })}
								onEnter={() => onAdvance(question.id)}
							/>
						</div>
					) : null}
				</div>
			) : choicesOnly ? null : (
				<AskAnswerField
					questionId={question.id}
					fieldRef={otherField}
					dictation={dictation}
					value={other.text}
					disabled={disabled}
					ariaLabel={t("ui.chat.asks.answer_aria", {
						question: question.question,
					})}
					placeholder={otherPrompt()}
					onChange={(text) => writeOther({ open: true, text })}
					onEnter={() => onAdvance(question.id)}
				/>
			)}
		</div>
	);
};
