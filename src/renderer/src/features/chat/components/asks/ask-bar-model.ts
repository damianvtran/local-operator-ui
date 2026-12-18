/**
 * Pure multi-ask stepper model for the above-composer `<AskBar>` (`redesign-spec.md` §5).
 *
 * DOM-free by construction so unit suites (`scripts/ask-bar-stepper.test.mjs`)
 * can drive queue flattening, step progression, completion, partial-batch CTA
 * selection, and ask-set minimization keys without mounting React or a browser.
 */

import type {
	PendingAsk,
	PendingAskQuestion,
} from "../../../../../../shared/desktop-session-contract";
import { COMPOSER_ASK_DIGIT_HOLD_ATTR } from "../../ask-digit-hold";
import {
	type AskDraft,
	type AskPresentation,
	type AskSecrets,
	EMPTY_DRAFT,
	askDraftIsComplete,
	askQuestionIsAnswered,
} from "../../ask-queue";
import { modalIsOpen } from "../../canonical/transcript-focus";
import { pressLandsOnOverlay } from "../../keyboard-scopes";

export { COMPOSER_ASK_DIGIT_HOLD_ATTR };

/**
 * Delay before a single-select predefined option click advances to the next
 * unanswered step. Short enough to feel responsive while giving the user time
 * to see their selection register or cancel via Back/Next/re-pick.
 */
export const ASK_BAR_AUTO_ADVANCE_MS = 200;

/** One flattened question step inside the sequential Ask Bar queue. */
export type AskStep = {
	/** Stable identity for React keying and step-pinning across queue refreshes. */
	stepKey: string;
	askId: string;
	ask: PendingAsk;
	presentation: AskPresentation;
	questionIndex: number;
	questionCountInAsk: number;
	question: PendingAskQuestion;
};

/**
 * Flatten all answerable open asks (`row.canAnswer === true`), preserving wire
 * FIFO order, into one sequential list of question steps.
 *
 * Lapsed (`timed_out`), settled, and delivering asks are excluded: the Ask Bar
 * only collects live answers the user can still submit.
 */
export function buildAskSteps(openRows: readonly AskPresentation[]): AskStep[] {
	const steps: AskStep[] = [];
	for (const presentation of openRows) {
		if (!presentation.canAnswer) continue;
		const { ask } = presentation;
		const questions = ask.questions ?? [];
		const questionCountInAsk = questions.length;
		for (
			let questionIndex = 0;
			questionIndex < questionCountInAsk;
			questionIndex += 1
		) {
			const question = questions[questionIndex];
			steps.push({
				stepKey: `${ask.ask_id}:${question.id}`,
				askId: ask.ask_id,
				ask,
				presentation,
				questionIndex,
				questionCountInAsk,
				question,
			});
		}
	}
	return steps;
}

/**
 * Whether one flattened step has an explicit answer from the user.
 *
 * Secret questions check for a non-blank typed value rather than skippability
 * so multi-question asks containing an optional secret still step onto the
 * secret field (letting the user paste or consciously skip it) instead of
 * silently jumping past it. Whole-ask readiness still delegates to
 * `askDraftIsComplete`, so skipping an optional secret keeps Submit enabled.
 */
export function stepIsAnswered(
	step: AskStep,
	drafts: Readonly<Record<string, AskDraft | undefined>>,
	secretsByAskId: Readonly<Record<string, AskSecrets | undefined>> = {},
): boolean {
	const secrets = secretsByAskId[step.askId] ?? {};
	if (step.question.secret) {
		return (secrets[step.question.id] ?? "").trim().length > 0;
	}
	const draft = drafts[step.askId] ?? EMPTY_DRAFT;
	return askQuestionIsAnswered(step.question, draft, secrets);
}

/**
 * Index of the next unanswered step after `currentIndex` (searching forward
 * first, then wrapping around from `0` to `currentIndex - 1`), or `null` when
 * every step already has an answer.
 */
export function nextUnansweredStepIndex(
	steps: readonly AskStep[],
	currentIndex: number,
	drafts: Readonly<Record<string, AskDraft | undefined>>,
	secretsByAskId: Readonly<Record<string, AskSecrets | undefined>> = {},
): number | null {
	const count = steps.length;
	if (count <= 1) return null;
	const start = Math.max(0, Math.min(currentIndex, count - 1));
	for (let offset = 1; offset < count; offset += 1) {
		const candidateIndex = (start + offset) % count;
		if (!stepIsAnswered(steps[candidateIndex], drafts, secretsByAskId)) {
			return candidateIndex;
		}
	}
	return null;
}

/** Number of steps in `steps` that currently have an explicit answer. */
export function answeredStepCount(
	steps: readonly AskStep[],
	drafts: Readonly<Record<string, AskDraft | undefined>>,
	secretsByAskId: Readonly<Record<string, AskSecrets | undefined>> = {},
): number {
	let answered = 0;
	for (const step of steps) {
		if (stepIsAnswered(step, drafts, secretsByAskId)) answered += 1;
	}
	return answered;
}

/**
 * Answerable open asks whose entire draft + ephemeral secrets satisfy
 * `askDraftIsComplete`, preserving wire FIFO order for atomic per-ask submit.
 */
export function completeAsksInQueue(
	openRows: readonly AskPresentation[],
	drafts: Readonly<Record<string, AskDraft | undefined>>,
	secretsByAskId: Readonly<Record<string, AskSecrets | undefined>> = {},
): AskPresentation[] {
	return openRows.filter(
		(row) =>
			row.canAnswer &&
			askDraftIsComplete(
				row.ask,
				drafts[row.ask.ask_id] ?? EMPTY_DRAFT,
				secretsByAskId[row.ask.ask_id] ?? {},
			),
	);
}

/** Ordered unique ask IDs for answerable open asks in `openRows`. */
export function openAskIds(openRows: readonly AskPresentation[]): string[] {
	const ids: string[] = [];
	const seen = new Set<string>();
	for (const row of openRows) {
		if (!row.canAnswer) continue;
		if (seen.has(row.ask.ask_id)) continue;
		seen.add(row.ask.ask_id);
		ids.push(row.ask.ask_id);
	}
	return ids;
}

/**
 * Canonical key for the current set of answerable open ask IDs.
 *
 * Sorted so wire reordering of identical asks never triggers a spurious
 * auto-expand when the user explicitly minimized this exact set.
 */
export function openAskSetKey(openRows: readonly AskPresentation[]): string {
	return openAskIds(openRows).sort().join(",");
}

/**
 * Find the first unanswered step belonging to `askId`, falling back to its
 * first step, or `-1` if `askId` is not present in `steps`.
 */
export function findStepIndexForAsk(
	steps: readonly AskStep[],
	askId: string,
	drafts: Readonly<Record<string, AskDraft | undefined>>,
	secretsByAskId: Readonly<Record<string, AskSecrets | undefined>> = {},
): number {
	let firstForAsk = -1;
	for (let index = 0; index < steps.length; index += 1) {
		const step = steps[index];
		if (step.askId !== askId) continue;
		if (firstForAsk === -1) firstForAsk = index;
		if (!stepIsAnswered(step, drafts, secretsByAskId)) return index;
	}
	return firstForAsk;
}

/**
 * Find the first secret step (optionally scoped to `askId`), falling back to
 * any secret step in the queue, or `-1` if none exists.
 */
export function findFirstSecretStepIndex(
	steps: readonly AskStep[],
	askId?: string,
): number {
	if (askId) {
		const exact = steps.findIndex(
			(step) => step.askId === askId && step.question.secret === true,
		);
		if (exact >= 0) return exact;
	}
	return steps.findIndex((step) => step.question.secret === true);
}

/**
 * Pin the reader's current step by `stepKey` across queue refreshes so an
 * earlier ask settling does not jump the question under the user's cursor; if
 * the pinned step disappeared, clamp cleanly into `[0, steps.length - 1]`.
 */
export function clampStepIndex(
	currentIndex: number,
	currentStepKey: string | null,
	steps: readonly AskStep[],
): number {
	if (steps.length === 0) return 0;
	if (currentStepKey !== null) {
		const pinned = steps.findIndex((step) => step.stepKey === currentStepKey);
		if (pinned >= 0) return pinned;
	}
	return Math.max(0, Math.min(currentIndex, steps.length - 1));
}

export type AskBarPrimaryCta =
	| { kind: "next"; emphasis: "primary" | "tonal"; disabled: false }
	| { kind: "submit"; count: 1; disabled: boolean }
	| { kind: "submit_all"; count: number; disabled: boolean }
	| { kind: "submit_partial"; count: number; disabled: false };

/**
 * Resolve the truthful footer primary CTA (`Next`, `Submit`, `Submit all (K)`,
 * or `Submit N answered`) for the current stepper position and completion state.
 */
export function resolveAskBarPrimaryCta(input: {
	stepsCount: number;
	stepIndex: number;
	openAskCount: number;
	completeAskCount: number;
	currentStepAnswered: boolean;
}): AskBarPrimaryCta {
	const {
		stepsCount,
		stepIndex,
		openAskCount,
		completeAskCount,
		currentStepAnswered,
	} = input;
	const allAsksReady = openAskCount > 0 && completeAskCount === openAskCount;
	if (allAsksReady) {
		return openAskCount === 1
			? { kind: "submit", count: 1, disabled: false }
			: { kind: "submit_all", count: openAskCount, disabled: false };
	}
	const isLastStep = stepIndex >= Math.max(0, stepsCount - 1);
	if (!isLastStep) {
		return {
			kind: "next",
			emphasis: currentStepAnswered ? "primary" : "tonal",
			disabled: false,
		};
	}
	if (completeAskCount > 0) {
		return {
			kind: "submit_partial",
			count: completeAskCount,
			disabled: false,
		};
	}
	return openAskCount > 1
		? { kind: "submit_all", count: openAskCount, disabled: true }
		: { kind: "submit", count: 1, disabled: true };
}

const EXTERNAL_DIGIT_KEY = /^[0-9]$/;
const EDITABLE_ROLE_SELECTOR =
	'[role="textbox"], [role="searchbox"], [role="combobox"], [role="spinbutton"]';
const EDITABLE_ROLES = new Set([
	"textbox",
	"searchbox",
	"combobox",
	"spinbutton",
]);
const OTHER_ASK_SURFACE_SELECTOR =
	"[data-lo-ask-bar], [data-lo-question-dock], [data-ask-drawer]";
const RIGHT_SLOT_PANE_SELECTOR =
	'[data-side-session], [data-canvas-shortcuts], [data-ask-drawer], [data-tour-tag="canvas-dock"]';

/**
 * Whether a keyboard event's target is an editable form control, rich editor,
 * ARIA editable widget, or embedded frame where Ask Bar navigation shortcuts
 * (`1-9`, arrows, `Enter`) must stand down so typing is never hijacked.
 */
export function isEditableEventTarget(target: EventTarget | null): boolean {
	if (!target || typeof target !== "object") return false;
	const el = target as {
		tagName?: string;
		isContentEditable?: boolean;
		getAttribute?: (name: string) => string | null;
		closest?: (selector: string) => Element | null;
	};
	const tag = typeof el.tagName === "string" ? el.tagName.toUpperCase() : "";
	if (
		tag === "INPUT" ||
		tag === "TEXTAREA" ||
		tag === "SELECT" ||
		tag === "IFRAME" ||
		tag === "WEBVIEW"
	) {
		return true;
	}
	if (el.isContentEditable === true) return true;
	const ce = el.getAttribute?.("contenteditable")?.toLowerCase();
	if (ce === "" || ce === "true" || ce === "plaintext-only") return true;
	const role = el.getAttribute?.("role")?.toLowerCase();
	if (role && EDITABLE_ROLES.has(role)) return true;
	if (typeof el.closest === "function") {
		// Check the nearest `[contenteditable]` ancestor rather than skipping over
		// an inner `contenteditable="false"` island inside an editable host.
		const nearestEditable = el.closest("[contenteditable]");
		if (nearestEditable) {
			const hostCe = nearestEditable
				.getAttribute("contenteditable")
				?.toLowerCase();
			if (hostCe !== "false") return true;
		}
		if (el.closest(EDITABLE_ROLE_SELECTOR) !== null) return true;
	}
	return false;
}

export type ExternalDigitKeyEvent = Pick<
	KeyboardEvent,
	| "key"
	| "defaultPrevented"
	| "isComposing"
	| "keyCode"
	| "metaKey"
	| "ctrlKey"
	| "altKey"
	| "shiftKey"
	| "repeat"
	| "target"
>;

export type AskBarExternalDigitClaimInput = {
	event: ExternalDigitKeyEvent;
	root: HTMLElement | null;
	pairedComposer: HTMLTextAreaElement | null;
	doc?: Document;
};

/**
 * Pure predicate deciding whether a window-level bubble-phase `keydown` digit
 * press should be claimed by an expanded `<AskBar>` (`root`).
 *
 * Guarantees active typing is never stolen:
 * - Only bare digits `0`–`9` are eligible externally (never alphabetic `o`/`O`).
 * - Stands down for IME composition, modifiers, repeat, already-handled events,
 *   hidden/inert/minimized bars, open modals/command palette/menus/poppers,
 *   presses inside this AskBar (handled by React `onKeyDown`) or another ask
 *   surface, and presses belonging to another pane.
 * - On an editable target, claims ONLY when the target IS this bar's paired
 *   composer `<textarea>` with a strictly empty value (`value.length === 0`),
 *   no active composition-mode hold (`COMPOSER_ASK_DIGIT_HOLD_ATTR`), and no
 *   expanded completion popup (`aria-expanded="true"`).
 * - On a non-editable target (body, transcript, header, non-editable control),
 *   claims even if the unfocused paired composer holds a draft.
 */
export function askBarClaimsExternalDigitKey({
	event,
	root,
	pairedComposer,
	doc,
}: AskBarExternalDigitClaimInput): boolean {
	if (
		event.defaultPrevented ||
		event.isComposing ||
		event.keyCode === 229 ||
		event.metaKey ||
		event.ctrlKey ||
		event.altKey ||
		event.shiftKey ||
		event.repeat ||
		!EXTERNAL_DIGIT_KEY.test(event.key)
	) {
		return false;
	}

	if (
		!root ||
		!root.isConnected ||
		root.getAttribute("data-lo-ask-bar") === "minimized" ||
		root.closest('[hidden], [inert], [aria-hidden="true"]') !== null
	) {
		return false;
	}

	const ownerDoc = doc ?? root.ownerDocument;
	if (!ownerDoc) return false;

	const rawTarget = event.target;
	const target: Element | null =
		rawTarget !== null &&
		typeof rawTarget === "object" &&
		typeof (rawTarget as { closest?: unknown }).closest === "function"
			? (rawTarget as Element)
			: ownerDoc.activeElement;

	if (
		modalIsOpen(ownerDoc) ||
		ownerDoc.querySelector("[data-command-palette]") !== null ||
		ownerDoc.querySelector('[role="menu"][data-state="open"]') !== null ||
		pressLandsOnOverlay(target) ||
		target?.closest("[data-radix-popper-content-wrapper]")
	) {
		return false;
	}

	// Presses inside this AskBar are owned exclusively by its React `onKeyDown`.
	if (target?.closest("[data-lo-ask-bar]") === root) return false;
	if (target?.closest(OTHER_ASK_SURFACE_SELECTOR)) return false;

	// Multi-pane isolation: side-conversation AskBars respond only to their own
	// pane or paired composer; primary chat AskBars stay out of right-slot panes.
	const barSidePane = root.closest("[data-side-session]");
	if (barSidePane !== null) {
		if (
			target === null ||
			(!barSidePane.contains(target) &&
				(pairedComposer === null || target !== pairedComposer))
		) {
			return false;
		}
	} else if (target?.closest(RIGHT_SLOT_PANE_SELECTOR)) {
		return false;
	}

	if (isEditableEventTarget(target)) {
		if (pairedComposer === null || target !== pairedComposer) return false;
		if (pairedComposer.value.length > 0) return false;
		if (pairedComposer.hasAttribute(COMPOSER_ASK_DIGIT_HOLD_ATTR)) return false;
		if (pairedComposer.getAttribute("aria-expanded") === "true") return false;
		return true;
	}

	return true;
}
