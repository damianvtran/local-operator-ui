/**
 * The agent's question, DOCKED above the composer (chat redesign §F1).
 *
 * ## Why it is docked rather than inline
 *
 * The question used to render as the transcript's last item. A long turn put it
 * off-screen - the scroll-hunt failure the UX baseline recorded (U14) - and it is
 * the one thing on screen the agent is blocked on, so § 7's first tier says it must
 * be unmissable. Docking it at the composer's top edge also makes the focus order
 * deterministic (card -> composer) and keeps the scroll-to-bottom control from ever
 * covering it. The spec takes this against the inline reading deliberately.
 *
 * ## What the card is
 *
 * A legacy ask keeps its elevated, accent-bordered card. Session approvals use
 * AskBar's quiet surface and spacing below, but still answer the blocking gate,
 * not the Ask queue.
 *
 * On the legacy card, the 1px `accent` border is the accent's one spend
 * on this card (branding § 2); the options inside are rows (`AskOptions`), not
 * controls with edges of their own. The header line names what is happening
 * (`The agent is asking` / `Sending your answer…`), the question is at
 * `text-heading` in `ink`, and a hint line under the options names the keys that
 * actually work.
 *
 * ## Esc collapses it, and only that
 *
 * `Esc` inside the card collapses it to a Show control at the same docked
 * position (a legacy ask pill or a compact approval row) and hands focus back
 * to the composer - visible and
 * reversible, so the reader who wanted the transcript back has it without losing
 * the question. It never stops the turn: nothing is running while a question is
 * pending, and this is the one place Esc's meaning is not "stop". The press is
 * claimed with `preventDefault`, which is the claim the app-wide interrupt
 * listener already defers to (`use-interrupt-on-escape.ts`'s ladder).
 *
 * The collapsed state is keyed on the QUESTION (`request_id` + `question_index`),
 * not a boolean: collapsing one question does not hide the next one the agent
 * asks, which is a new claim on the reader's attention.
 *
 * ## An approval gate
 *
 * `kind: "approval"` carries the client's own pair (`APPROVAL_OPTIONS` — the wire
 * sends no options for this kind) and docks the same way with its own hint,
 * because it is the same blocked-on-you state. The pair arrived with main's
 * approval-options change and was CARRIED INTO THIS CARRIER BY THE FOLD ONTO
 * `601a9d5032`: the transcript no longer draws the gate at all (§F1), so a
 * resolution that dropped main's arm would have silently removed buttons the
 * shipped app offers. The hint's sentence names the three exits the arm creates
 * — the pair, the composer's typed path (yes/no and the ordininals the rows
 * print), and Escape with its message-box scope.
 *
 * ## A secret ask
 *
 * `secret: true` arrives with EMPTY options: the answer is a credential, and
 * the one surface allowed to hold it is the masked field THIS CARD draws
 * (`SecretAnswer`) — the composer refuses input while a secret question waits
 * (`message-input.tsx`'s `secretAnswer` term), so the field is the whole of the
 * answer path and the hint names it. The field sends through the same
 * one-answer machinery as an option press (`answerGateSecret`), clears once the
 * answer was SENT, and is keyed per question (`questionKeyOf`) so its state
 * cannot survive into the next one. Its DRAFT is owned by this dock rather than
 * by the field, so collapsing the card (which unmounts the field) cannot drop a
 * typed secret (UX round 1, U3). A refusal holds the field only as long as the
 * outcome entitles it to: a DEFINITE not-sent refusal releases the field so the
 * kept value can be sent again, while an UNKNOWABLE outcome holds it (a retry
 * could send it twice) and swaps the hint to a sentence that names no dead
 * control. This is the desktop arm of a rule the phone card and the terminal
 * picker already keep: a credential is never typed into a surface that cannot
 * mask it.
 */

import { USER_CONTENT_CLASS } from "@shared/analytics/autocapture-privacy";
import { Button, Input } from "@shared/components/ui";
import { t } from "@shared/i18n";
import { useTextDirection } from "@shared/i18n/use-document-direction";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import {
	ChevronDown,
	ChevronLeft,
	ChevronRight,
	ChevronUp,
	FileDiff,
	Loader2,
	MessageCircleQuestion,
	Shield,
} from "lucide-react";
import {
	type ReactNode,
	useCallback,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { Link } from "react-router-dom";
import type { PendingDesktopGate } from "../../../../../../shared/desktop-session-contract";
import {
	type ApprovalCursor,
	approvalCardClaimsExternalKey,
	approvalCardView,
	isEditableEventTarget,
	resolveApprovalIndex,
} from "../../approval-card-model";
import { approvalOptionDisplay } from "../../approval-words";
import { APPROVAL_OPTIONS, gateIsSecret } from "../../ask-answer";
import { composerField, focusComposer } from "../../composer-field";
import { profileProposalReviewPath } from "../../profile-proposal-ask";
import {
	ASK_CARD_MAX_H,
	AskScrollBody,
	AskSecondary,
	ProposalReviewButton,
	ProposalReviewNotice,
} from "../asks/ask-bounds";
import { MarkdownRenderer } from "../markdown-renderer";
import { ApprovalEscape, ApprovalLatchedNote } from "./approval-escape";
import { AskOptions } from "./ask-options";

const DIRECT_OPTION_DIGIT = /^[1-9]$/;

type PagingFocusIntent =
	| { targetRequestId: string; kind: "option"; optionIndex: number }
	| { targetRequestId: string; kind: "chevron"; direction: "prev" | "next" }
	| { targetRequestId: string; kind: "card" };

export type QuestionDockBatchStatus = {
	verdict: boolean;
	done: number;
	total: number;
};

export type QuestionDockProps = {
	/** A remote owner supplies only the controls its live binding offers. No
	 * local policy switch, proposal link, default pair or global shortcut. */
	remoteControls?: ReactNode;
	gate: PendingDesktopGate;
	/**
	 * Ordered FIFO queue of blocking gates. When provided and non-empty, drives
	 * queue paging (`← 1 / N →`) and bulk actions (`Approve all` / `Deny all`);
	 * defaults to `[gate]` for single-gate callers and stories.
	 */
	gates?: readonly PendingDesktopGate[];
	/**
	 * Controlled active approval `request_id` when the parent owns the cursor so
	 * composer typed answers and the card always target the same queued item.
	 */
	selectedRequestId?: string | null;
	/** Notify parent when the user steps to another queued approval. */
	onSelectRequestId?: (requestId: string) => void;
	/** Wire-reported total count when `pending_gates` may be truncated. */
	totalCount?: number | null;
	/** True when a wire bound dropped queued approvals; disables bulk buttons. */
	truncated?: boolean;
	/** Submit an option's label (with the displayed `gate`); absent where read-only. */
	onAnswer?: (label: string, gate?: PendingDesktopGate) => void;
	/**
	 * Sequentially approve (`verdict = true`) or deny (`verdict = false`) the
	 * snapshotted visible FIFO approval queue. Rendered only when `gates.length > 1`.
	 */
	onBatchAnswer?: (
		verdict: boolean,
		gates: readonly PendingDesktopGate[],
	) => void;
	/** Live progress while a bulk approve/deny batch is in flight. */
	batchStatus?: QuestionDockBatchStatus | null;
	/** Start rendered in the collapsed strip (for stories and deterministic visual checks). */
	defaultCollapsed?: boolean;
	/**
	 * Submit the secret field's typed value; absent where the surface cannot
	 * answer (the field then renders disabled rather than accepting a value
	 * nothing can hand over).
	 *
	 * A callback of its own rather than a reuse of `onAnswer`: an option press
	 * submits a LABEL whose resolution is the client's own vocabulary rules
	 * (`approvalVerdict`), while a secret is a typed value with its own empty
	 * rule and its own refusal semantics (`answerGateSecret`). Folding the two
	 * into one prop would leave this component deciding which machinery a
	 * string belongs to from the gate it happens to render, which is exactly
	 * the read the two answer paths moved out of the view and into
	 * `ask-answer.ts` for.
	 */
	onAnswerSecret?: (value: string) => void;
	/** An answer is in flight from any surface: every option is disabled. */
	answering?: boolean;
	/**
	 * This panel's own record of the gate it answered: the card holds itself
	 * disabled after a press until the gate moves, and `refused` carries the
	 * sentence when the owner would not take the answer. `retryable` is
	 * `answerReport`'s classification of a refusal — `true` only for the arms
	 * that DEFINITELY did not send (so the secret field may offer the kept value
	 * again), absent/false for the unknowable arm whose hold must stay. Optional
	 * with the hold as the default, because a caller that did not classify a
	 * refusal is not entitled to reopen a send.
	 */
	answer?: {
		sending: boolean;
		refused: string | null;
		retryable?: boolean;
		/**
		 * The arm's register, straight from `answerReport` (design round 1, D4): the
		 * retryable-busy refusal is a failure the app is absorbing, not one the user
		 * must repair, so it paints in muted ink rather than the danger band it
		 * shares with the dead-owner arm. Optional with `danger` as the default,
		 * because a caller that did not classify a refusal is not entitled to
		 * downgrade its ink either.
		 */
		muted?: boolean;
		/**
		 * Keep Approve/Deny interactive alongside a definite 422 `still_pending`
		 * batch refusal so the user can review details and answer the stopped gate.
		 */
		keepInteractive?: boolean;
	} | null;
	/**
	 * The session this gate belongs to. `PendingDesktopGate` carries the request,
	 * not the session, and the approval card's policy handles address the LIVE
	 * gate by session id (`/approvals auto`), so the panel passes it here. Absent
	 * on a surface with no session (a draft, a story): the handles are then not
	 * rendered at all, because there is no gate to address.
	 */
	sessionId?: string;
	/** Extra classes on the dock's outer box (the caller owns the measure). */
	className?: string;
};

/** The identity of one question: a new question is a new claim on the reader. */
export const questionKeyOf = (gate: {
	request_id: string;
	question_index: number;
}) => `${gate.request_id}:${String(gate.question_index)}`;

/**
 * The hint line's copy, as a function so the suite asserts it without a DOM.
 *
 * It names only keys that WORK: `Up/Down` and `Enter` inside the options, `1-9`
 * because the card answers a digit directly, `Esc` because it collapses the card,
 * and the composer below because the options are never guaranteed exhaustive. A
 * `secret` ask carries no options and the composer is NOT its answer path
 * (see `SecretAnswer`), so its hint names the field the card itself draws.
 */
export const questionDockHint = (
	gate: PendingDesktopGate,
	held = false,
	queueCount = 1,
): string => {
	if (gate.kind === "approval") {
		if (held) return t("ui.chat.question_dock.hint.approval_held");
		return queueCount > 1
			? t("ui.chat.question_dock.hint.approval_queued")
			: t("ui.chat.question_dock.hint.approval");
	}
	/*
	 * The prefix is its own message so the numbering follows the locale’s
	 * own `1 of N` idiom instead of being assembled here; every sentence below
	 * takes it as `{prefix}` and receives "" when there is one question.
	 */
	const prefix =
		gate.question_total > 1
			? t("ui.chat.question_dock.hint.prefix", {
					index: String(gate.question_index + 1),
					total: String(gate.question_total),
				})
			: "";
	/*
	 * THE SECRET SENTENCE, and what it may name: the field the card draws (type
	 * or paste), `Enter` (the field's form submits, and the button is the same
	 * door), `Esc` (the dock's own collapse - NOT the turn's interrupt, which
	 * this sentence does not claim). It deliberately does NOT repeat the
	 * field's own reassurance line or invite the composer, which refuses input
	 * while this question waits.
	 *
	 * AND THE HELD SENTENCE NAMES NO DEAD CONTROL (design round 1, D1; UX round
	 * 1, U1; QA round 1, Q-1). While an UNKNOWABLE outcome holds the card the
	 * field and Send are disabled, so the idle sentence's "Enter sends" would
	 * instruct a key that cannot send - the same class the approval arm's held
	 * sentence exists for, and `ask-options.test.mjs` pins the pair beside each
	 * other. What remains true in the held state is the reason (the answer may
	 * have landed, so nothing can send again) and the one working key, `Esc`,
	 * now SCOPED to where it works: a held outcome hands the card focus when the
	 * press had parked it in the composer (the held hand-off below), but a reader
	 * who has moved on would meet a bare "Esc hides" that does nothing from where
	 * they are - so the clause is "Esc in the card hides it", the same scoping the
	 * approval arm gives its message-box clause (UX round 2, U5). The composer
	 * still cannot be named as an exit: it refuses input while this question
	 * waits.
	 */
	if (gate.kind === "ask" && gateIsSecret(gate))
		return held
			? t("ui.chat.question_dock.hint.secret_held", { prefix })
			: t("ui.chat.question_dock.hint.secret", { prefix });
	if (gate.options.length === 0)
		return t("ui.chat.question_dock.hint.type", { prefix });
	const digits =
		gate.options.length === 1 ? "1" : `1-${Math.min(gate.options.length, 9)}`;
	return t("ui.chat.question_dock.hint.options", { prefix, digits });
};

/**
 * The masked field a `secret` ask is answered from.
 *
 * ## Why the answer moved OFF the composer
 *
 * A `secret` ask used to render like any free-text ask: the hint said "Type
 * your answer below" and the credential was typed into the composer, in
 * clear, through a route that also persisted composer drafts and the
 * recalled-message log. The phone card and the terminal picker never did that
 * — both draw a masked field on the card itself
 * (`mobile/web/src/components/pending-card.tsx`; `tui/widgets/ask_picker.py`'s
 * "Paste the value (hidden)") — and the desktop's own masked capture for
 * `/credential` was the only credential input in this app that suppressed its
 * draft writes. Here the field is on the card, the composer refuses input
 * while a secret question waits (`message-input.tsx`'s `secretAnswer` term),
 * and the value can only travel through `answerGateSecret`.
 *
 * ## The rules, and where each comes from
 *
 * - `type="password"`, `autoComplete` off, `autoCapitalize` none,
 *   `autoCorrect` off, `spellCheck` false: the phone card's exact suppression
 *   (its D1/U2), so the value is not shoulder-surfable on screen and the
 *   keyboard's learn/suggest machinery never sees it.
 * - **Send disabled while empty**, `Enter` submits: the same pair the phone
 *   card enforces (`disabled={inert || !freeText.trim()}` over a form submit),
 *   and the reason the empty half is ALSO a precondition of `answerGateSecret`
 *   rather than only an attribute on a button.
 * - **The value clears when it was SENT** — not at the press. A DEFINITE
 *   refusal (a held lock, a lost owner epoch, a not-sent failure the owner
 *   established) leaves the value masked and RELEASED: the field can send it
 *   again, because clearing or holding would strand a token on exactly the
 *   failures the user has to repeat, and this card's composer is closed so no
 *   other surface can carry it. An UNKNOWABLE outcome (the answer may have
 *   landed) HOLDS the field instead, because a retry could send it twice — the
 *   split `answerReport`'s `retryable` exists for, and the hint swaps with it.
 * - **Per-question state**: the dock renders this keyed on `questionKeyOf`
 *   (`request_id:question_index`), so the next question gets a fresh field.
 *   The phone card keys its whole card the same way, for the same reason. The
 *   DRAFT itself is owned by the dock (keyed the same way) rather than by this
 *   component, so collapsing the card — which unmounts this component, the pill
 *   being an early return — cannot drop it (UX round 1, U3).
 *
 * Read-only is a real state here, not a degradation: with no `onAnswerSecret`
 * (a surface that cannot address an owner) the field renders DISABLED rather
 * than accepting a value nothing can hand over.
 */
const SecretAnswer = ({
	busy,
	value,
	onChange,
	onAnswer,
}: {
	/**
	 * An answer is in flight from any surface, or the hold is on (an unknowable
	 * outcome): the field refuses input. A DEFINITE refusal does not set this —
	 * see the release the dock computes.
	 */
	busy: boolean;
	/**
	 * The draft, owned by the dock so a collapse/Show cycle cannot drop it (the
	 * rules above). A controlled field, not an internal `useState`.
	 */
	value: string;
	onChange: (value: string) => void;
	/** Submit the typed value; absent where the surface cannot answer. */
	onAnswer?: (value: string) => void;
}) => {
	useI18nLocale();
	const ready = value.trim().length > 0 && !busy && Boolean(onAnswer);
	return (
		<form
			data-ask-secret=""
			aria-label={t("ui.chat.question_dock.secret_answer_label")}
			className="flex flex-col gap-2"
			onSubmit={(event) => {
				event.preventDefault();
				if (!ready) return;
				// The RAW value: `answerGateSecret` owns the trim that reaches the
				// wire, so the rule lives on the answer path rather than on the
				// button that happens to be painted on it.
				onAnswer?.(value);
			}}
		>
			{/*
			 * The reassurance line sits ABOVE the field, which is the phone card's
			 * own placement decision (its D5): a claim about a credential is read
			 * BEFORE pasting it, not after. What it claims is checkable — the field
			 * masks what is typed, the answer goes to the asking agent, and this app
			 * paints no record of it in the transcript.
			 */}
			<p className="text-ink-dim text-meta">
				{t("ui.chat.question_dock.secret_note")}
			</p>
			<div className="flex items-center gap-2">
				<Input
					type="password"
					aria-label={t("ui.chat.question_dock.secret_value_label")}
					placeholder={t("ui.chat.question_dock.secret_placeholder")}
					autoComplete="off"
					autoCapitalize="none"
					autoCorrect="off"
					spellCheck={false}
					value={value}
					onChange={(event) => onChange(event.target.value)}
					disabled={busy || !onAnswer}
					// `min-w-0` so the field can shrink inside the flex row; the
					// shared Input is `w-full` and the Send control keeps its width.
					className="min-w-0 flex-1"
				/>
				<Button type="submit" variant="primary" disabled={!ready}>
					{t("ui.chat.question_dock.send")}
				</Button>
			</div>
		</form>
	);
};

export const QuestionDock = ({
	gate: propGate,
	remoteControls,
	gates,
	selectedRequestId,
	onSelectRequestId,
	totalCount,
	truncated = false,
	onAnswer,
	onBatchAnswer,
	batchStatus = null,
	defaultCollapsed = false,
	onAnswerSecret,
	answering = false,
	answer = null,
	sessionId,
	className,
}: QuestionDockProps) => {
	useI18nLocale();
	const textDirection = useTextDirection();
	const queue = gates && gates.length > 0 ? gates : [propGate];
	const [internalCursor, setInternalCursor] = useState<ApprovalCursor>({
		index: 0,
		requestId: propGate.request_id,
	});
	const activeIndex =
		selectedRequestId !== undefined
			? resolveApprovalIndex(queue, {
					index: internalCursor.index,
					requestId: selectedRequestId,
				})
			: resolveApprovalIndex(queue, internalCursor);
	const gate = queue[activeIndex] ?? propGate;
	const key = questionKeyOf(gate);
	const view = approvalCardView(gate);
	const isApproval = view.isApproval;
	const GateIcon = isApproval ? Shield : MessageCircleQuestion;
	// For approval queues, key collapse on the sorted set of queued request IDs
	// so minimizing stays minimized while paging or idle, and auto-expands when
	// any new approval arrives. Legacy asks keep per-question keying.
	const collapseKey = isApproval
		? queue
				.map((item) => item.request_id)
				.sort()
				.join(",")
		: key;
	const [collapsedKey, setCollapsedKey] = useState<string | null>(() =>
		defaultCollapsed ? collapseKey : null,
	);
	const collapsed = collapsedKey === collapseKey;
	const dockRef = useRef<HTMLDivElement>(null);
	const cardRef = useRef<HTMLElement>(null);
	const expandButtonRef = useRef<HTMLButtonElement>(null);
	const focusExpandAfterCollapseRef = useRef(false);
	const pagingFocusIntentRef = useRef<PagingFocusIntent | null>(null);
	const [expandedByPress, setExpandedByPress] = useState(false);

	useEffect(() => {
		if (!collapsed || !focusExpandAfterCollapseRef.current) return;
		focusExpandAfterCollapseRef.current = false;
		expandButtonRef.current?.focus();
	}, [collapsed]);

	useEffect(() => {
		if (!expandedByPress || collapsed) return;
		setExpandedByPress(false);
		const first = cardRef.current?.querySelector<HTMLElement>(
			"button[data-ask-option]:not([disabled]), [data-ask-secret] input:not([disabled])",
		);
		// A held approval without mode switches still needs a focus landing.
		(first ?? (isApproval ? cardRef.current : null))?.focus();
	}, [expandedByPress, collapsed, isApproval]);

	const batchActive = batchStatus !== null;
	const busy =
		answering || batchActive || (answer !== null && !answer.keepInteractive);
	const sending = answering || batchActive || Boolean(answer?.sending);
	const sent = answer !== null && !answer.sending && answer.refused === null;
	const [secretDraft, setSecretDraft] = useState<{
		key: string;
		value: string;
	} | null>(null);
	const secretValue = secretDraft?.key === key ? secretDraft.value : "";
	useEffect(() => {
		if (sent) setSecretDraft((draft) => (draft?.key === key ? null : draft));
	}, [sent, key]);

	const secretReleased =
		gateIsSecret(gate) &&
		answer !== null &&
		!answer.sending &&
		answer.refused !== null &&
		answer.retryable === true;
	const secretBusy =
		answering ||
		Boolean(answer?.sending) ||
		(answer !== null && !secretReleased);
	const held =
		Boolean(answer?.refused) && !secretReleased && !answer?.keepInteractive;
	const secretHeld = held && gateIsSecret(gate);

	useEffect(() => {
		if (!secretHeld || collapsed) return;
		const active = document.activeElement;
		const parked =
			active === null ||
			active === document.body ||
			(composerField(sessionId) !== null &&
				active === composerField(sessionId));
		if (!parked) return;
		cardRef.current?.focus();
	}, [secretHeld, collapsed, sessionId]);

	const options =
		remoteControls !== undefined
			? []
			: isApproval
				? APPROVAL_OPTIONS
				: gate.options;
	const displayTotal =
		typeof totalCount === "number" &&
		Number.isFinite(totalCount) &&
		totalCount >= queue.length
			? totalCount
			: queue.length;
	const isPaging = isApproval && queue.length > 1 && !sending;

	const goToGate = useCallback(
		(nextIndex: number) => {
			if (queue.length <= 1) return;
			const clamped = Math.max(0, Math.min(nextIndex, queue.length - 1));
			const target = queue[clamped];
			if (!target || target.request_id === gate.request_id) return;
			/*
			 * Retain focus inside `cardRef` whenever paging starts from inside the
			 * card: option buttons unmount across key changes (`${requestId}-${i}`)
			 * and boundary chevrons become `disabled`, both of which otherwise drop
			 * `document.activeElement` to `document.body` and break keyboard paging,
			 * `1`/`2`, and `Escape` (especially in `[data-side-session]` panes).
			 * Never steal focus when paging started from the composer or outside.
			 */
			const card = cardRef.current;
			const active = document.activeElement;
			if (card && active instanceof HTMLElement && card.contains(active)) {
				const optionBtn = active.closest<HTMLButtonElement>(
					"button[data-ask-option]",
				);
				if (optionBtn) {
					const optionButtons = Array.from(
						card.querySelectorAll<HTMLButtonElement>("button[data-ask-option]"),
					);
					const optionIndex = optionButtons.indexOf(optionBtn);
					pagingFocusIntentRef.current = {
						targetRequestId: target.request_id,
						kind: "option",
						optionIndex: optionIndex >= 0 ? optionIndex : 0,
					};
				} else if (active.closest("[data-lo-approval-prev]") !== null) {
					pagingFocusIntentRef.current = {
						targetRequestId: target.request_id,
						kind: "chevron",
						direction: "prev",
					};
				} else if (active.closest("[data-lo-approval-next]") !== null) {
					pagingFocusIntentRef.current = {
						targetRequestId: target.request_id,
						kind: "chevron",
						direction: "next",
					};
				} else {
					pagingFocusIntentRef.current = {
						targetRequestId: target.request_id,
						kind: "card",
					};
				}
			} else {
				pagingFocusIntentRef.current = null;
			}
			setInternalCursor({ index: clamped, requestId: target.request_id });
			onSelectRequestId?.(target.request_id);
		},
		[queue, gate.request_id, onSelectRequestId],
	);

	useLayoutEffect(() => {
		const intent = pagingFocusIntentRef.current;
		if (!intent || collapsed) return;
		if (gate.request_id !== intent.targetRequestId) return;
		pagingFocusIntentRef.current = null;
		const card = cardRef.current;
		if (!card) return;
		if (intent.kind === "option") {
			const optionButtons = Array.from(
				card.querySelectorAll<HTMLButtonElement>("button[data-ask-option]"),
			);
			const sameIndex = optionButtons[intent.optionIndex];
			const landing =
				(sameIndex && !sameIndex.disabled ? sameIndex : null) ??
				optionButtons.find((btn) => !btn.disabled) ??
				card;
			landing.focus();
			return;
		}
		if (intent.kind === "chevron") {
			const prevBtn = card.querySelector<HTMLButtonElement>(
				"[data-lo-approval-prev]",
			);
			const nextBtn = card.querySelector<HTMLButtonElement>(
				"[data-lo-approval-next]",
			);
			const preferred = intent.direction === "prev" ? prevBtn : nextBtn;
			const sibling = intent.direction === "prev" ? nextBtn : prevBtn;
			if (preferred && !preferred.disabled) {
				if (document.activeElement !== preferred) preferred.focus();
			} else if (sibling && !sibling.disabled) {
				sibling.focus();
			} else {
				card.focus();
			}
			return;
		}
		if (
			!(document.activeElement instanceof HTMLElement) ||
			!card.contains(document.activeElement)
		) {
			card.focus();
		}
	}, [gate.request_id, collapsed]);

	const stepDirection = useCallback(
		(keyName: "ArrowLeft" | "ArrowRight") => {
			const rtl =
				textDirection === "rtl" || document.documentElement.dir === "rtl";
			const forward = rtl ? keyName === "ArrowLeft" : keyName === "ArrowRight";
			if (forward) {
				if (activeIndex < queue.length - 1) goToGate(activeIndex + 1);
			} else if (activeIndex > 0) {
				goToGate(activeIndex - 1);
			}
		},
		[textDirection, activeIndex, queue.length, goToGate],
	);

	// External direct `1`/`2` selection and `←`/`→` queue paging (bubble phase
	// on `window`, mirroring AskBar's listener so overlays, editable inputs, and
	// card-local handlers always run first). Keeps caret in the composer when
	// invoked from an empty composer so repeated `1`/`2` walks the queue smoothly.
	// Digit claiming gates on `!busy && !held`, while arrow paging stays available
	// whenever `isPaging` (`!sending`) so a single held/refused gate never traps
	// the user away from other queued approvals.
	const canAnswerExternally =
		options.length > 0 &&
		!busy &&
		!held &&
		!gateIsSecret(gate) &&
		Boolean(onAnswer);
	const externalKeyActive = !collapsed && (canAnswerExternally || isPaging);

	useEffect(() => {
		if (!externalKeyActive) return;
		const onWindowKeyDown = (event: globalThis.KeyboardEvent) => {
			if (
				!approvalCardClaimsExternalKey({
					event,
					root: dockRef.current,
					pairedComposer: composerField(sessionId),
					optionCount: canAnswerExternally ? options.length : 0,
					isPaging,
				})
			) {
				return;
			}
			if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
				event.preventDefault();
				stepDirection(event.key);
				return;
			}
			if (!canAnswerExternally) return;
			const index = Number(event.key) - 1;
			const option = options[index];
			if (!option) return;
			event.preventDefault();
			onAnswer?.(option.label, gate);
		};
		window.addEventListener("keydown", onWindowKeyDown);
		return () => window.removeEventListener("keydown", onWindowKeyDown);
	}, [
		externalKeyActive,
		canAnswerExternally,
		sessionId,
		options,
		isPaging,
		stepDirection,
		onAnswer,
		gate,
	]);

	const proposal = remoteControls !== undefined ? null : view.proposal;
	const headline = view.headline;
	const askTitle = view.askTitle;
	const content = view.body;
	const hasNotice = Boolean(proposal?.changes || proposal?.origin);
	const keyHintText =
		options.length === 1
			? t("ui.chat.ask_panel.dock.keys_one")
			: t("ui.chat.ask_panel.dock.keys_range", {
					max: Math.min(options.length, 9),
				});
	const legacyKeyHint = options.length > 0 && (
		<p aria-hidden="true" className="ml-auto shrink-0 text-ink-dim text-meta">
			{keyHintText}
		</p>
	);

	if (collapsed) {
		const collapsedApprovalLabel =
			displayTotal > 1
				? t("ui.chat.approval.queue.minimized_count", { count: displayTotal })
				: view.minimizedPreview.length > 0
					? t("ui.chat.approval.queue.minimized_one_preview", {
							preview: view.minimizedPreview,
						})
					: t("ui.chat.approval.queue.minimized_count", { count: 1 });
		return (
			<div
				ref={dockRef}
				className={cn(
					isApproval ? "rounded-md bg-surface" : "flex pb-2",
					className,
				)}
				data-lo-question-dock="collapsed"
				data-lo-approval-card={isApproval ? "collapsed" : undefined}
				data-glass-panel={isApproval ? "subtle" : undefined}
			>
				<button
					ref={expandButtonRef}
					type="button"
					data-lo-approval-expand={isApproval ? "" : undefined}
					aria-label={
						isApproval
							? t("ui.chat.approval.queue.expand")
							: t("ui.chat.question_dock.show_question_label")
					}
					aria-expanded={isApproval ? false : undefined}
					onClick={() => {
						setCollapsedKey(null);
						setExpandedByPress(true);
					}}
					className={cn(
						"items-center gap-2 px-3 text-body-sm text-ink transition-colors duration-fast ease-out-quart",
						isApproval
							? "flex h-9 w-full cursor-pointer rounded-md text-start hover:bg-row-hover"
							: "inline-flex h-7 rounded-full border border-accent bg-elevated hover:bg-sunken",
						isApproval && USER_CONTENT_CLASS,
					)}
				>
					<GateIcon
						aria-hidden="true"
						className={cn("size-3.5 text-accent", isApproval && "shrink-0")}
					/>
					{isApproval ? (
						<>
							<span className="min-w-0 flex-1 truncate font-medium">
								{collapsedApprovalLabel}
							</span>
							<ChevronUp
								aria-hidden="true"
								className="size-3.5 shrink-0 text-ink-muted"
							/>
						</>
					) : (
						<>
							<span>{t("ui.chat.question_dock.asking")}</span>
							<span aria-hidden="true" className="text-ink-dim">
								·
							</span>
							<span className="text-ink-muted">
								{t("ui.chat.question_dock.show")}
							</span>
						</>
					)}
				</button>
			</div>
		);
	}

	return (
		/*
		 * A flex column with `min-h-0` so the card can shrink to what its wrapper in
		 * `chat-content.tsx` is given (see the BOUNDED note on the card below).
		 */
		<div
			ref={dockRef}
			className={cn("flex min-h-0 flex-col", !isApproval && "pb-2", className)}
			data-lo-question-dock="expanded"
			data-lo-approval-card={isApproval ? "expanded" : undefined}
		>
			<section
				ref={cardRef}
				aria-label={
					(isApproval && headline) ||
					t("ui.chat.question_dock.from_agent_label")
				}
				data-glass-panel={isApproval ? "subtle" : undefined}
				/*
				 * Focusable by pointer (`-1`, not in the Tab order): a press anywhere on
				 * the card makes it the focus scope, so Escape, 1/2, and ←/→ reach the
				 * handler below even when the answer controls are held or unfocused.
				 */
				tabIndex={-1}
				onKeyDown={(event) => {
					if (
						event.defaultPrevented ||
						event.nativeEvent.isComposing ||
						event.nativeEvent.keyCode === 229
					)
						return;
					if (event.key === "Escape") {
						event.preventDefault();
						setCollapsedKey(collapseKey);
						focusComposer(sessionId);
						return;
					}
					if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey)
						return;
					if (isEditableEventTarget(event.target)) return;
					if (
						!busy &&
						!held &&
						!gateIsSecret(gate) &&
						!event.repeat &&
						options.length > 0 &&
						DIRECT_OPTION_DIGIT.test(event.key)
					) {
						const index = Number(event.key) - 1;
						const option = options[index];
						if (index < Math.min(options.length, 9) && option) {
							event.preventDefault();
							onAnswer?.(option.label, gate);
						}
						return;
					}
					if (
						isPaging &&
						(event.key === "ArrowLeft" || event.key === "ArrowRight")
					) {
						event.preventDefault();
						stepDirection(event.key);
					}
				}}
				className={cn(
					"flex min-h-0 flex-col gap-2 overflow-y-auto overscroll-contain",
					ASK_CARD_MAX_H,
					// Approval cards use AskBar's borderless `bg-surface` ground step
					// (`rounded-md`, zero border, zero shadow). Legacy blocking
					// asks keep their elevated accent-bordered card.
					isApproval
						? cn(
								"rounded-md bg-surface px-3 pb-2 text-ink focus:outline-none",
								USER_CONTENT_CLASS,
							)
						: "rounded-lg border border-accent bg-elevated p-4 outline-none",
				)}
			>
				{isApproval ? (
					<div className="flex h-9 shrink-0 items-center gap-2 [@media(max-height:760px)]:h-8">
						<div className="flex min-w-0 flex-1 items-center gap-2">
							<Shield
								aria-hidden="true"
								className="size-3.5 shrink-0 text-accent"
							/>
							{proposal ? (
								<p
									title={gate.title}
									className="min-w-0 truncate text-ink-muted text-meta"
								>
									{gate.title}
								</p>
							) : (
								<p
									data-lo-ask-headline=""
									title={headline || undefined}
									className="min-w-0 truncate font-medium text-body-sm text-ink"
								>
									{headline || t("ui.chat.question_dock.asking")}
								</p>
							)}
						</div>
						<div className="flex shrink-0 items-center gap-1">
							{proposal ? (
								<Button variant="ghost" size="sm" asChild>
									<Link
										to={profileProposalReviewPath(proposal)}
										data-lo-ask-proposal-review=""
									>
										<FileDiff aria-hidden="true" className="size-3.5" />
										<span className="@max-[560px]/chatcol:sr-only">
											{t("ui.chat.asks.proposal.review")}
										</span>
									</Link>
								</Button>
							) : null}
							{queue.length > 1 ? (
								<div className="flex shrink-0 items-center gap-0.5">
									<Button
										type="button"
										variant="ghost"
										size="icon-sm"
										data-lo-approval-prev=""
										aria-label={t("ui.chat.approval.queue.prev")}
										title={t("ui.chat.approval.queue.prev")}
										disabled={activeIndex <= 0 || sending}
										onClick={() => goToGate(activeIndex - 1)}
									>
										<ChevronLeft
											aria-hidden="true"
											className="size-3.5 rtl:-scale-x-100"
										/>
									</Button>
									<span
										dir="ltr"
										data-lo-approval-counter=""
										className="min-w-[2.5rem] text-center font-medium text-ink-muted text-meta tabular-nums"
									>
										{t("ui.chat.ask_bar.step_counter", {
											current: activeIndex + 1,
											total: displayTotal,
										})}
									</span>
									<Button
										type="button"
										variant="ghost"
										size="icon-sm"
										data-lo-approval-next=""
										aria-label={t("ui.chat.approval.queue.next")}
										title={t("ui.chat.approval.queue.next")}
										disabled={activeIndex >= queue.length - 1 || sending}
										onClick={() => goToGate(activeIndex + 1)}
									>
										<ChevronRight
											aria-hidden="true"
											className="size-3.5 rtl:-scale-x-100"
										/>
									</Button>
								</div>
							) : null}
							{options.length > 0 && !sending ? (
								<span
									aria-hidden="true"
									className="hidden shrink-0 text-ink-dim text-meta @min-[600px]/chatcol:inline"
								>
									{keyHintText}
								</span>
							) : null}
							<Button
								type="button"
								variant="ghost"
								size="icon-sm"
								data-lo-approval-minimize=""
								aria-label={t("ui.chat.approval.queue.minimize")}
								title={t("ui.chat.approval.queue.minimize")}
								onClick={() => {
									focusExpandAfterCollapseRef.current = true;
									setCollapsedKey(collapseKey);
								}}
							>
								<ChevronDown aria-hidden="true" className="size-3.5" />
							</Button>
						</div>
					</div>
				) : (
					<div className="flex max-h-[26px] shrink-0 flex-wrap items-center gap-x-2 gap-y-2 overflow-clip [overflow-clip-margin:4px]">
						<div className="flex min-w-0 flex-1 items-center gap-2">
							<GateIcon
								aria-hidden="true"
								className="size-4 shrink-0 text-accent"
							/>
							<p className="min-w-0 truncate font-medium text-ink-muted text-meta">
								{sending
									? t("ui.chat.ask_panel.dock.sending")
									: t("ui.chat.ask_panel.dock.asking")}
							</p>
							{proposal ? (
								<ProposalReviewButton proposal={proposal} className="ml-auto" />
							) : null}
						</div>
						{legacyKeyHint}
					</div>
				)}
				{proposal && headline ? (
					<p
						data-lo-ask-headline=""
						title={headline}
						className="line-clamp-2 shrink-0 font-medium text-body text-ink [overflow-wrap:anywhere]"
					>
						{headline}
					</p>
				) : null}
				{view.bridgeNotice ? (
					<p
						data-lo-ask-bridge-notice=""
						className="shrink-0 text-meta text-warning [overflow-wrap:anywhere]"
					>
						{view.bridgeNotice}
					</p>
				) : null}
				{askTitle || content || hasNotice ? (
					<AskScrollBody
						shrinkable={true}
						className={cn(
							gate.kind === "ask" && !proposal ? "text-heading" : "text-body",
							"text-ink",
						)}
					>
						{askTitle ? (
							<MarkdownRenderer content={askTitle} className="mb-2 font-bold" />
						) : null}
						{view.plainText ? (
							// Literal plain text so identifiers and payloads cannot be
							// reinterpreted as Markdown.
							<p className="whitespace-pre-wrap [overflow-wrap:anywhere]">
								{content}
							</p>
						) : content ? (
							<MarkdownRenderer content={content} />
						) : null}
						{proposal && hasNotice ? (
							<ProposalReviewNotice
								proposal={proposal}
								review={false}
								className={content ? "mt-2" : undefined}
							/>
						) : null}
					</AskScrollBody>
				) : null}
				{/*
				 * PINNED: the answer controls, live status, bulk actions, and refusals
				 * stay `shrink-0` outside every scroll region so short viewports never
				 * clip them.
				 */}
				<div data-lo-ask-pinned="" className="flex shrink-0 flex-col gap-2">
					{remoteControls}
					{remoteControls === undefined &&
						gate.kind === "ask" &&
						(gateIsSecret(gate) ? (
							<SecretAnswer
								key={key}
								busy={secretBusy}
								value={secretValue}
								onChange={(value) => setSecretDraft({ key, value })}
								onAnswer={onAnswerSecret}
							/>
						) : (
							<AskOptions
								options={gate.options}
								recommended={gate.recommended}
								recommendedAll={gate.recommended_all}
								requestId={gate.request_id}
								busy={busy}
								onAnswer={(label) => onAnswer?.(label, gate)}
							/>
						))}
					{remoteControls === undefined && gate.kind === "approval" && (
						<AskOptions
							options={APPROVAL_OPTIONS}
							display={approvalOptionDisplay}
							inlineDescriptions={true}
							tone="surface"
							requestId={gate.request_id}
							busy={busy}
							onAnswer={(label) => onAnswer?.(label, gate)}
						/>
					)}
					{isApproval && sending ? (
						<output
							data-lo-approval-status=""
							className="flex items-center gap-1.5 text-ink-muted text-meta tabular-nums"
						>
							<Loader2
								aria-hidden="true"
								className="size-3.5 shrink-0 animate-spin"
							/>
							<span>
								{batchStatus
									? batchStatus.verdict
										? t("ui.chat.approval.bulk.approving_progress", {
												done: batchStatus.done,
												total: batchStatus.total,
											})
										: t("ui.chat.approval.bulk.denying_progress", {
												done: batchStatus.done,
												total: batchStatus.total,
											})
									: t("ui.chat.ask_panel.dock.sending")}
							</span>
						</output>
					) : null}
					{isApproval && queue.length > 1 && onBatchAnswer ? (
						<div
							data-lo-approval-bulk=""
							className="flex shrink-0 items-center justify-end gap-1"
						>
							<Button
								type="button"
								variant="ghost"
								size="sm"
								data-lo-approval-deny-all=""
								disabled={busy || truncated}
								title={
									truncated
										? t("ui.chat.approval.bulk.truncated_title")
										: undefined
								}
								onClick={() => onBatchAnswer(false, queue)}
							>
								{batchStatus && !batchStatus.verdict ? (
									<>
										<Loader2
											aria-hidden="true"
											className="size-3.5 animate-spin"
										/>
										<span>{t("ui.chat.approval.bulk.denying")}</span>
									</>
								) : (
									t("ui.chat.approval.bulk.deny_all", { count: queue.length })
								)}
							</Button>
							<Button
								type="button"
								variant="ghost"
								size="sm"
								data-lo-approval-approve-all=""
								disabled={busy || truncated}
								title={
									truncated
										? t("ui.chat.approval.bulk.truncated_title")
										: undefined
								}
								onClick={() => onBatchAnswer(true, queue)}
							>
								{batchStatus?.verdict ? (
									<>
										<Loader2
											aria-hidden="true"
											className="size-3.5 animate-spin"
										/>
										<span>{t("ui.chat.approval.bulk.approving")}</span>
									</>
								) : (
									t("ui.chat.approval.bulk.approve_all", {
										count: queue.length,
									})
								)}
							</Button>
						</div>
					) : null}
					{answer?.refused && (
						<output
							data-lo-approval-refusal=""
							className={cn(
								"block shrink-0 text-body-sm",
								answer.muted ? "text-ink-muted" : "text-danger",
							)}
						>
							{answer.refused}
						</output>
					)}
				</div>
				{remoteControls === undefined && (
					<AskSecondary>
						{view.showPolicyEscape && sessionId ? (
							view.showBridgeLatchedNote ? (
								<ApprovalLatchedNote />
							) : (
								<ApprovalEscape
									compactIdle={true}
									sessionId={sessionId}
									approvalMode={gate.approval_mode}
									approvalProvenance={gate.approval_provenance}
									approvalGlobalMode={gate.approval_global_mode}
								/>
							)
						) : null}
						<p className="text-ink-dim text-meta">
							{questionDockHint(gate, held, queue.length)}
						</p>
					</AskSecondary>
				)}
				{isApproval && queue.length > 1 ? (
					<div
						aria-live="polite"
						aria-atomic="true"
						data-lo-approval-live=""
						className="sr-only"
					>
						{t("ui.chat.approval.queue.live_announcement", {
							current: activeIndex + 1,
							total: displayTotal,
							headline: headline || gate.title,
						})}
					</div>
				) : null}
			</section>
		</div>
	);
};
