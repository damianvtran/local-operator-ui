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
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { ChevronUp, MessageCircleQuestion, Shield } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { PendingDesktopGate } from "../../../../../../shared/desktop-session-contract";
import { approvalOptionDisplay } from "../../approval-words";
import { APPROVAL_OPTIONS, gateIsSecret } from "../../ask-answer";
import { composerField, focusComposer } from "../../composer-field";
import { parseProfileProposalCard } from "../../profile-proposal-ask";
import {
	ASK_CARD_MAX_H,
	AskScrollBody,
	AskSecondary,
	ProposalReviewButton,
	ProposalReviewNotice,
} from "../asks/ask-bounds";
import { MarkdownRenderer } from "../markdown-renderer";
import {
	ApprovalEscape,
	ApprovalLatchedNote,
	approvalGateIsBridgeLatched,
} from "./approval-escape";
import { AskOptions } from "./ask-options";

export type QuestionDockProps = {
	gate: PendingDesktopGate;
	/** Submit an option's label; absent where the surface cannot answer. */
	onAnswer?: (label: string) => void;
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
): string => {
	if (gate.kind === "approval")
		/*
		 * THE THREE EXITS, IN THE ORDER A READER MEETS THEM (main's approval-options
		 * copy, carried into this carrier by the fold): the pair this card now draws
		 * above the sentence, the composer's typed path - yes/no kept from when it
		 * was the only path, plus the `1`/`2` the rows print, which resolve through
		 * `approvalAnswerValue` because digits that work but are unnameable are the
		 * trap the ask hint records (UX round 1, U6) - and Escape, which aborts the
		 * WHOLE turn. On a paired backend that predates the control Escape does
		 * nothing, and the composer says so while the turn runs; the card stays
		 * unconditional rather than reading the capability a second time.
		 *
		 * AND THE HELD SENTENCE IS THE COMPOSER'S (agent review round 1, finding 7;
		 * UX round 1, U2/U3): while a refused or unconfirmed answer holds the card,
		 * its options are disabled for the rest of the card's life, so the
		 * buttons-first sentence would instruct the two controls that cannot send.
		 *
		 * THE ESCAPE CLAUSE KEEPS THIS DOCK'S SCOPE (design round 2, D26): Escape
		 * means two things while a card is docked - inside the card it hides the
		 * card; in the message box it is the turn's interrupt - and this sentence is
		 * where both scopes are named (§F1). Main's card could say "press Escape to
		 * stop the turn" bare because collapsing does not exist there; here the
		 * scopes are the point, so the clause is the dock's own.
		 */
		return held
			? t("ui.chat.question_dock.hint.approval_held")
			: t("ui.chat.question_dock.hint.approval");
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
	gate,
	onAnswer,
	onAnswerSecret,
	answering = false,
	answer = null,
	sessionId,
	className,
}: QuestionDockProps) => {
	useI18nLocale();
	const key = questionKeyOf(gate);
	const isApproval = gate.kind === "approval";
	// This existing tool ID suppresses unrelated mode switches: this action is
	// person-only even in auto mode. Only the runtime can enforce that policy.
	const credentialDelete = isApproval && gate.title === "credential delete";
	const GateIcon = isApproval ? Shield : MessageCircleQuestion;
	const [collapsedKey, setCollapsedKey] = useState<string | null>(null);
	const collapsed = collapsedKey === key;
	const cardRef = useRef<HTMLElement>(null);
	/*
	 * Re-expanding hands focus to the card's first live answer control: an option
	 * when the card draws a live one, else THE SECRET FIELD, because the press
	 * that expanded the pill was a request to see and answer the question and a
	 * secret card has no option to take it. Without the second selector the
	 * focus fell to `document.body` on every secret Show — the pill button that
	 * was pressed had just unmounted (UX round 1, U4; the restore effect in
	 * `chat-page.tsx` reads the same pair). Collapsing hands focus to the
	 * composer (below), which is where the reader goes next. A HELD card has no
	 * live control for this query to find at all; its landing is the held
	 * hand-off below, which owns every focus move that state needs.
	 */
	const [expandedByPress, setExpandedByPress] = useState(false);
	useEffect(() => {
		if (!expandedByPress || collapsed) return;
		setExpandedByPress(false);
		const first = cardRef.current?.querySelector<HTMLElement>(
			"button[data-ask-option]:not([disabled]), [data-ask-secret] input:not([disabled])",
		);
		// A held approval without mode switches still needs a focus landing.
		(first ?? (isApproval ? cardRef.current : null))?.focus();
	}, [expandedByPress, collapsed, isApproval]);

	const busy = answering || answer !== null;
	const sending = answering || Boolean(answer?.sending);
	/*
	 * Whether THIS panel's answer for this question was SENT — the signature the
	 * secret field clears on (`SecretAnswer`), and only that: a non-null answer
	 * with neither a send in flight nor a refusal is what the answer machinery
	 * leaves behind once the owner took the answer. The other two states are the
	 * send still out (`answer.sending`, or the shared `answering` flag) and a
	 * refusal (`answer.refused`).
	 */
	const sent = answer !== null && !answer.sending && answer.refused === null;
	/*
	 * THE SECRET DRAFT, OWNED BY THE DOCK (UX round 1, U3).
	 *
	 * It used to live in `SecretAnswer`'s own state; collapsing the card unmounts
	 * that component (the pill is an early return), so Esc silently dropped a
	 * typed or pasted secret and Show returned an empty field. Owning it here
	 * fixes the cycle and keeps every other property:
	 *
	 * - a collapse/Show pair remounts `SecretAnswer` but only reads this record;
	 * - the next question starts empty BY CONSTRUCTION rather than by an effect —
	 *   the record is keyed, and a different key reads as "" (the shape
	 *   `chat-page.tsx`'s `answerState` uses for its own hold);
	 * - the clear below stays tied to the SENT outcome (the contract's "field
	 *   cleared after submit"), never to the press.
	 */
	const [secretDraft, setSecretDraft] = useState<{
		key: string;
		value: string;
	} | null>(null);
	const secretValue = secretDraft?.key === key ? secretDraft.value : "";
	useEffect(() => {
		if (sent) setSecretDraft((draft) => (draft?.key === key ? null : draft));
	}, [sent, key]);
	/*
	 * HELD OR RELEASED (design round 1, D1; UX round 1, U1; QA round 1, Q-1).
	 *
	 * A refusal renders a sentence and holds the card disabled. For an OPTION
	 * press that hold is for the card's whole life — the composer is the retry
	 * path there, and the approval hint names it. The SECRET arm has no composer
	 * (it refuses input while this question waits), so an unconditional hold
	 * would strand the kept value with nothing able to send it — the reviewer's
	 * repro was exactly that dead end. The split is driven by the outcome's own
	 * classification, `answerReport`'s `retryable`: a DEFINITE not-sent refusal
	 * releases the field (a retry carries the live epoch and cannot
	 * double-settle), and an UNKNOWABLE outcome keeps the hold (a retry could
	 * send the answer twice). `secretReleased` is gated on `gateIsSecret` so a
	 * definite refusal of an OPTION press — whose report now also carries
	 * `retryable` — cannot release anything, and the held hint below is false for
	 * exactly the states whose controls work.
	 */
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
	const held = Boolean(answer?.refused) && !secretReleased;
	const secretHeld = held && gateIsSecret(gate);
	/*
	 * A HELD SECRET CARD TAKES FOCUS WHEN ITS OUTCOME LANDS, AND WHEN IT IS
	 * RE-SHOWN, from the place the press parked it (UX round 2, U5).
	 *
	 * Submitting parks focus in the composer, and a held outcome arrives later
	 * with every control on the card disabled - so the card contributes no Tab
	 * stop, the reader's focus sits where the hint's "Esc" did not reach
	 * (measured: Escape did nothing until a click landed inside the card), and a
	 * keyboard-only reader had no path to the card at all. The card IS the one
	 * control that state offers, so it is handed the focus the same way a gate's
	 * advance hands focus to its question (`chat-page.tsx`'s restore effect), and
	 * "Esc in the card hides it" is then true from where the reader stands. The
	 * collapse flip is why this effect, and not the expand query above, also
	 * lands the focus after Show: a held card has no live control for that query
	 * to find, and the pill that was pressed unmounts under the pointer.
	 *
	 * Scoped to the parked case on purpose: only nothing/`document.body` (a
	 * story, a rig) and the composer the press parked it in are moved. A reader
	 * who has deliberately focused anything else - the sidebar, a transcript
	 * control - keeps it; this hand-off never steals a taken focus.
	 */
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
	/*
	 * The rows this card draws: an ask's model-authored set, or the client's own
	 * approval pair (main's arm, carried into this carrier by the fold). ONE
	 * expression for both, because the eyebrow below, the option band and the
	 * hint's digit clause all have to count the same set.
	 */
	const options = isApproval ? APPROVAL_OPTIONS : gate.options;
	/*
	 * A profile/team/skill proposal (the core's `account profile save` approval)
	 * gets its review link and its compact summary: the contract's lines are
	 * read from the detail (an approval's text) or the title (an ask's question).
	 * Its question then prints only what the summary does not draw (line 1, plus
	 * anything an older runtime appended), at body size - the 3-line text set as
	 * one heading-weight paragraph was design D2.
	 */
	const fromDetail = credentialDelete
		? null
		: parseProfileProposalCard(gate.detail);
	const proposal =
		fromDetail ??
		(credentialDelete ? null : parseProfileProposalCard(gate.title));
	// A proposal keeps its own full-width headline and separate review link.
	const actionInHeader = isApproval && !proposal;
	/*
	 * THE PINNED HEADLINE (design round 2, D6/S3): what is being approved, kept
	 * outside every scroller so no squeeze can take it.
	 * - A proposal: line 1 of the contract VERBATIM ("Apply proposal pp_... to
	 *   team 'x'?") - spoken approval matches its `pp_` id, so it is never
	 *   reworded. The gate title (`account profile save`, the tool's generic
	 *   name) is NOT drawn: at 1024x600 it was the one line the body kept, and
	 *   it says nothing the header and this line do not.
	 * - Any other approval: the gate title; its detail is the body.
	 * - A plain ask: none - the question is the body, as before.
	 */
	const proposalRest = proposal
		? proposal.body.split("\n").slice(1).join("\n").trim()
		: "";
	const headline = proposal
		? (proposal.body.split("\n")[0] ?? "")
		: gate.kind === "approval"
			? gate.title
			: null;
	/*
	 * THE BODY: everything the headline does not draw. For a proposal that is
	 * what an older runtime appended after the contract (and, on an ask whose
	 * question did not carry the proposal, that question), then the
	 * Changes/Origin notice below; for an approval, its detail.
	 */
	// An ask title can itself contain Markdown blocks. Keep it separate from
	// the detail instead of wrapping the source in `**`, which breaks fences.
	const askTitle =
		gate.kind === "ask" && !proposal && gate.detail ? gate.title : null;
	const content = proposal
		? [
				fromDetail && gate.kind === "ask" ? gate.title : "",
				proposalRest,
				fromDetail ? "" : gate.detail,
			]
				.filter(Boolean)
				.join("\n\n")
		: gate.kind === "approval" || gate.detail
			? gate.detail
			: gate.title;
	const hasNotice = Boolean(proposal?.changes || proposal?.origin);
	const keyHint = options.length > 0 && (
		<p aria-hidden="true" className="ml-auto shrink-0 text-ink-dim text-meta">
			{options.length === 1
				? t("ui.chat.ask_panel.dock.keys_one")
				: t("ui.chat.ask_panel.dock.keys_range", {
						max: Math.min(options.length, 9),
					})}
		</p>
	);

	if (collapsed) {
		return (
			<div
				className={cn(
					isApproval ? "rounded-md bg-surface" : "flex pb-2",
					className,
				)}
				data-lo-question-dock="collapsed"
				data-glass-panel={isApproval ? "subtle" : undefined}
			>
				<button
					type="button"
					aria-label={
						isApproval
							? undefined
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
					{/* The minimized approval previews the action at the same measure as AskBar. */}
					{isApproval ? (
						<>
							<span className="min-w-0 flex-1 truncate font-medium">
								{headline || t("ui.chat.question_dock.asking")}
							</span>
							<span className="sr-only">{t("ui.chat.question_dock.show")}</span>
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
			className={cn("flex min-h-0 flex-col", !isApproval && "pb-2", className)}
			data-lo-question-dock="expanded"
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
				 * the card makes it the focus scope, so Escape reaches the handler
				 * below even when the answer controls are held.
				 */
				tabIndex={-1}
				onKeyDown={(event) => {
					if (event.key !== "Escape" || event.defaultPrevented) return;
					if (event.nativeEvent.isComposing) return;
					event.preventDefault();
					setCollapsedKey(key);
					focusComposer(sessionId);
				}}
				/*
				 * BOUNDED (see `ask-bounds.tsx`) BY THE CHAT COLUMN, not the window
				 * (design D1): the dock's wrapper is a shrinkable flex item of the column
				 * beside a `shrink-0` composer, and this card (`min-h-0`) shrinks with it,
				 * so the composer and its send row stay fully on screen at 1024x600. The
				 * vh/rem cap is only the upper bound on a tall window. Inside, the
				 * secondary rows give way first, then (after the transcript reaches
				 * its floor) the question body, down to two lines; the header, the
				 * headline and the answer controls never do. Only when those alone
				 * outgrow the card does its own scroll take over (QA round 2, Q1;
				 * design round 2, S1).
				 */
				className={cn(
					"flex min-h-0 flex-col gap-2 overflow-y-auto overscroll-contain",
					ASK_CARD_MAX_H,
					// Match AskBar's in-flow ground step and inset, not its answer flow.
					isApproval
						? cn(
								"rounded-md bg-surface px-3 pb-2 text-ink focus:outline-none",
								USER_CONTENT_CLASS,
							)
						: "rounded-lg border border-accent bg-elevated p-4 outline-none",
				)}
			>
				{/*
				 * The header keeps a proposal's review link outside the detail scroller.
				 * Ordinary approvals put the action in this row, so it wraps rather
				 * than clips. The other headers clip only the secondary key hint,
				 * with room for the review link's focus outline.
				 */}
				<div
					className={cn(
						"flex shrink-0 flex-wrap items-center gap-x-2",
						actionInHeader
							? "min-h-9 py-1"
							: "max-h-[26px] gap-y-2 overflow-clip [overflow-clip-margin:4px]",
					)}
				>
					<div className="flex min-w-0 flex-1 items-center gap-2">
						<GateIcon
							aria-hidden="true"
							className={cn(
								"shrink-0 text-accent",
								isApproval ? "size-3.5" : "size-4",
							)}
						/>
						{actionInHeader ? (
							<p
								data-lo-ask-headline=""
								className="min-w-0 font-medium text-body-sm text-ink [overflow-wrap:anywhere]"
							>
								{headline || t("ui.chat.question_dock.asking")}
							</p>
						) : (
							<p className="min-w-0 truncate font-medium text-ink-muted text-meta">
								{sending
									? t("ui.chat.ask_panel.dock.sending")
									: t("ui.chat.ask_panel.dock.asking")}
							</p>
						)}
						{proposal ? (
							<ProposalReviewButton proposal={proposal} className="ml-auto" />
						) : null}
					</div>
					{actionInHeader && sending ? (
						<output className="text-ink-muted text-meta">
							{t("ui.chat.ask_panel.dock.sending")}
						</output>
					) : (
						keyHint
					)}
				</div>
				{/*
				 * THE HEADLINE (pinned, see above), then THE ONLY REGION THAT GIVES WAY
				 * FOR THE ANSWER (design round 2, S4): the question and, on a proposal,
				 * its Changes/Origin lines. Its floor on the dock is min(two lines,
				 * content), which holds a proposal's two summary lines whole, and it
				 * shrinks only after the secondary rows and the transcript have given
				 * theirs. The review link is in the header row, never down here.
				 */}
				{!actionInHeader && headline ? (
					<p
						data-lo-ask-headline=""
						title={headline}
						className="line-clamp-2 shrink-0 font-medium text-body text-ink [overflow-wrap:anywhere]"
					>
						{headline}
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
						{credentialDelete ? (
							// The owner describes the action, exact name and store as plain
							// text. Markdown could reinterpret part of the identifier.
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
				 * PINNED: the answer controls are `shrink-0` and outside every scroll
				 * region, so whatever else gives way, they stay on the card.
				 */}
				<div data-lo-ask-pinned="" className="flex shrink-0 flex-col gap-2">
					{gate.kind === "ask" &&
						(gateIsSecret(gate) ? (
							/*
							 * THE SECRET FIELD IS THIS CARD'S, not the composer's: the answer is
							 * a credential, and this field is the only surface allowed to hold it
							 * (see `SecretAnswer`). Keyed on the question as well as keyed at the
							 * draft, so not even DOM state (focus, selection) survives into the
							 * next question. `busy` is `secretBusy` rather than the options'
							 * `busy`: a definite refusal RELEASES this field while it holds the
							 * options band (see the split above).
							 */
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
								onAnswer={(label) => onAnswer?.(label)}
							/>
						))}
					{/*
					 * An approval gets the same affordance as an ask, and the SAME component
					 * (main's approval-options arm, carried into this carrier by the fold):
					 * `AskOptions` holds the contrast triple, the focus handling, the aria and
					 * the busy semantics as one unit, so a forked copy would be a second
					 * implementation of a control the design contract tests by the triple it
					 * is built from. The options are the client's own pair - the wire carries
					 * none for an approval - and the label a press submits is what
					 * `approvalVerdict` turns into the boolean the request carries. `busy` is
					 * the ask arm's own expression, so the two option bands hold identically
					 * across the whole window between a press and the gate moving.
					 */}
					{gate.kind === "approval" && (
						<AskOptions
							options={APPROVAL_OPTIONS}
							display={approvalOptionDisplay}
							inlineDescriptions={true}
							requestId={gate.request_id}
							busy={busy}
							onAnswer={(label) => onAnswer?.(label)}
						/>
					)}
				</div>
				{/*
				 * SECONDARY, and the first thing to give way (see `AskSecondary`): the
				 * policy handles and the key hint never push the pair out of the card.
				 */}
				<AskSecondary>
					{/*
					 * THE POLICY HANDLES, kept BELOW the pair the card exists for. They
					 * own their own busy state, so a policy call in flight disables only
					 * these two links; a policy failure never disables Approve or Deny.
					 * They are absent where there is no session to address.
					 */}
					{isApproval && !credentialDelete && sessionId ? (
						approvalGateIsBridgeLatched(gate) ? (
							/*
							 * A conversation holding a teammate agent's message cannot be
							 * set to auto from here: the backend refuses it, and the "all
							 * sessions" press would still have written the machine default
							 * before the session half failed. So neither handle is mounted
							 * and one line says why. Approve and Deny above are unchanged.
							 */
							<ApprovalLatchedNote />
						) : (
							<ApprovalEscape
								// The idle status slot's 2lh reserve was blank card height
								// the bounded dock could not spare (design D1(c)).
								compactIdle={true}
								sessionId={sessionId}
								approvalMode={gate.approval_mode}
								approvalProvenance={gate.approval_provenance}
								approvalGlobalMode={gate.approval_global_mode}
							/>
						)
					) : null}
					<p className="text-ink-dim text-meta">
						{questionDockHint(gate, held)}
					</p>
				</AskSecondary>
				{/*
				 * A refused answer lands on the card it was pressed on, outcome first,
				 * and the card stays held so it cannot be pressed twice (QA round 1, Q3;
				 * UX round 1, U4). `output` carries the status role implicitly.
				 *
				 * THE INK IS THE ARM'S, not this surface's: a retryable-busy refusal is a
				 * moment the app is waiting out, so it takes the register the composer
				 * band already uses for the send lock and a late delivery, and every other
				 * arm keeps the danger band (design round 1, D4).
				 */}
				{answer?.refused && (
					<output
						className={cn(
							"block shrink-0 text-body-sm",
							answer.muted ? "text-ink-muted" : "text-danger",
						)}
					>
						{answer.refused}
					</output>
				)}
			</section>
		</div>
	);
};
