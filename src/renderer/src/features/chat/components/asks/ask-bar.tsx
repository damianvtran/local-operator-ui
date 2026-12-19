/**
 * Above-composer Sequential Ask Bar (`redesign-spec.md` §5).
 *
 * Replaces the retired session-scoped right-slot `AskDrawer` with a calm,
 * non-blocking in-flow card mounted directly above `<MessageInput>` inside the
 * shared `CHAT_MEASURE` (`max-w-[810px]`) column. Users can keep typing and
 * sending normal chat messages while questions wait, step across flattened
 * multi-ask queues (`← 1 / N →`), and submit complete asks atomically in FIFO
 * order via `"Submit"` / `"Submit all (K)"` / `"Submit N answered"`.
 *
 * Performance & safety invariants:
 * - Wrapped in `React.memo`; 1-second deadline countdown lives strictly inside
 *   the memoized `<AskDeadlineLabel>` leaf so `<AskBar>` never re-renders at 1Hz.
 * - Secret values live strictly in ephemeral `secretsByAskId` React state (never
 *   in `askDrafts` or `localStorage`) and are wiped as soon as each ask settles.
 * - Bar-local keyboard shortcuts (`O`, arrows, `Enter`, `Escape`) bind strictly
 *   on `[data-lo-ask-bar]` and stand down for editable inputs and portalled
 *   overlays. Advertised choice digits (`0`–`9`) also listen on `window` in
 *   bubble phase while expanded and answerable, claiming a key only when
 *   `askBarClaimsExternalDigitKey` verifies the user is not actively typing in
 *   an editable control (empty paired composer with no hold/popup, or non-
 *   editable focus in this pane) and focusing the picked row so `Enter` submits.
 * - Borderless `bg-surface` ground-step card (`data-glass-panel="subtle"`, `rounded-md`,
 *   zero `border`, zero `shadow-overlay`) using only `primary`, `tonal`, `ghost`
 *   buttons (`docs/branding.md` §2).
 */

import { USER_CONTENT_CLASS } from "@shared/analytics/autocapture-privacy";
import { Button } from "@shared/components/ui/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@shared/components/ui/dropdown-menu";
import { t } from "@shared/i18n";
import { useTextDirection } from "@shared/i18n/use-document-direction";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import type { AskBarFocusIntent } from "@shared/store/ui-preferences-store";
import {
	ChevronDown,
	ChevronLeft,
	ChevronRight,
	ChevronUp,
	CircleHelp,
	Clock,
	Loader2,
	MoreHorizontal,
} from "lucide-react";
import {
	type FC,
	type KeyboardEvent,
	memo,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import type { PendingAsk } from "../../../../../../shared/desktop-session-contract";
import {
	type AskBrowserHandoffAction,
	askBrowserHandoffOf,
	askWindowForeground,
	selectAskInChat,
} from "../../ask-browser-handoff";
import { type AskAgentPlacement, askCommandOf } from "../../ask-command";
import {
	type AskAnswerAttempt,
	type AskDismissReason,
	type AskDraft,
	type AskOutcome,
	type AskPresentation,
	type AskSecrets,
	EMPTY_DRAFT,
	askAnswerMap,
	askDeadlineShortText,
	askExpiryText,
	askSecretPlaceholder,
	askWithLocalSettle,
	draftFor,
} from "../../ask-queue";
import { handCaretToComposer } from "../../composer-caret";
import { composerField } from "../../composer-field";
import { pressLandsOnOverlay } from "../../keyboard-scopes";
import { useAskClock } from "../../use-ask-clock";
import { markdownToText } from "../../utils/markdown-to-text";
import {
	ASK_BAR_AUTO_ADVANCE_MS,
	type AskStep,
	answeredStepCount,
	askBarClaimsExternalDigitKey,
	buildAskSteps,
	clampStepIndex,
	completeAsksInQueue,
	findFirstSecretStepIndex,
	findStepIndexForAsk,
	isEditableEventTarget,
	nextUnansweredStepIndex,
	resolveAskBarPrimaryCta,
	stepIsAnswered,
} from "./ask-bar-model";
import { AskBrowserHandoffButton } from "./ask-browser-handoff-button";
import { AskCommandRow, AskCommandRunDialog } from "./ask-command";
import { useAskDictationScope } from "./ask-dictation";
import {
	type AskApprovalPlacementSource,
	type AskCommandRequest,
	AskQuestionField,
	DISMISS_REASONS,
	LIVE_CONTROL,
	UNKNOWN_APPROVAL_PLACEMENT,
	UNKNOWN_PLACEMENT,
	dismissReasonNote,
	dismissReasonTitle,
	focusAtEnd,
} from "./ask-question-field";

/**
 * Isolated leaf owning the 1-second ask deadline timer so `<AskBar>` never
 * re-renders at 1Hz while a question with `expires_at` waits.
 */
const AskDeadlineLabel = memo(
	({
		ask,
		urgent,
		compact = false,
	}: {
		ask: PendingAsk;
		urgent: boolean;
		compact?: boolean;
	}) => {
		useI18nLocale();
		const expiresAt = Number(ask.expires_at ?? 0);
		const hasDeadline = Number.isFinite(expiresAt) && expiresAt > 0;
		const nowMs = useAskClock(hasDeadline);
		if (!hasDeadline) return null;
		const text = compact
			? askDeadlineShortText(expiresAt, nowMs)
			: askExpiryText(ask, nowMs);
		if (!text) return null;
		return (
			<span
				data-lo-ask-bar-deadline=""
				className={cn(
					"inline-flex shrink-0 items-center gap-1 text-meta tabular-nums",
					urgent ? "font-medium text-warning" : "text-ink-dim",
				)}
			>
				<Clock aria-hidden="true" className="size-3 shrink-0" />
				<span>{text}</span>
				{urgent ? (
					<span className="sr-only"> {t("ui.chat.asks.urgent_label")}</span>
				) : null}
			</span>
		);
	},
);
AskDeadlineLabel.displayName = "AskDeadlineLabel";

export type AskBarProps = {
	sessionId?: string;
	/** Answerable open ask rows from `sessionAsksView.rows`, preserving wire FIFO order. */
	openRows: readonly AskPresentation[];
	/** Whether the Ask Bar is expanded or collapsed into its 1-line strip. */
	expanded: boolean;
	onSetExpanded: (next: boolean) => void;
	/** Caller-owned per-ask draft answers (secrets are NEVER stored here). */
	drafts: Readonly<Record<string, AskDraft | undefined>>;
	onDraftChange: (askId: string, next: AskDraft) => void;
	/**
	 * Atomic per-ask answer handler. Returning `Promise<AskAnswerAttempt>` lets
	 * multi-ask `"Submit all"` sequence calls cleanly behind the session's send
	 * lock and detect partial failures; sync `void` mocks are also supported.
	 */
	onAnswer?:
		| ((
				askId: string,
				answers: Record<string, string[]>,
		  ) => Promise<AskAnswerAttempt | undefined>)
		| ((askId: string, answers: Record<string, string[]>) => void);
	onDecline?: (askId: string) => void;
	/**
	 * Present ONLY when the backend advertises `features.ask_dismiss`. Leaving
	 * this undefined suppresses all dismiss UI so older cores never receive a
	 * 422 `extra="forbid"` body.
	 */
	onDismiss?: (askId: string, reason: AskDismissReason) => void;
	onConfirm?: (
		askId: string,
		answers: Record<string, string[]>,
		revise: boolean,
	) => void;
	answering?: boolean;
	outcomes?: Readonly<Record<string, AskOutcome | undefined>>;
	onCommand?: (request: AskCommandRequest) => boolean;
	browserHandoff?: AskBrowserHandoffAction;
	commandPlacementOf?: (ask: PendingAsk) => AskAgentPlacement;
	approvalSessionIdOf?: (ask: PendingAsk) => string | null | undefined;
	approvalPlacement?: AskApprovalPlacementSource;
	/** Optional one-shot jump/focus request from Overview, inline transcript, secretAsk, or `panel.ask`. */
	focusIntent?: AskBarFocusIntent | null;
	onConsumeFocusIntent?: (nonce: number) => void;
	className?: string;
};

/** Compact single-line preview for the 1-question minimized strip. */
function singleLinePreview(questionText: string): string {
	const plain = markdownToText(questionText).replace(/\s+/g, " ").trim();
	return plain.length > 96 ? `${plain.slice(0, 95)}…` : plain;
}

const CHOICE_KEY = /^[0-9o]$/i;
const CHOICE_ROW = "button:is([data-ask-option],[data-ask-option-other])";

export const AskBar: FC<AskBarProps> = memo(
	({
		sessionId,
		openRows,
		expanded,
		onSetExpanded,
		drafts,
		onDraftChange,
		onAnswer,
		onDecline,
		onDismiss,
		onConfirm,
		answering = false,
		outcomes,
		onCommand,
		browserHandoff,
		commandPlacementOf,
		approvalSessionIdOf,
		approvalPlacement = UNKNOWN_APPROVAL_PLACEMENT,
		focusIntent,
		onConsumeFocusIntent,
		className,
	}) => {
		const locale = useI18nLocale();
		const textDirection = useTextDirection();
		const dictation = useAskDictationScope();

		const steps = useMemo(() => buildAskSteps(openRows), [openRows]);
		const answerableRows = useMemo(
			() => openRows.filter((row) => row.canAnswer),
			[openRows],
		);

		/*
		 * Ephemeral secret values keyed strictly by `askId -> questionId` inside
		 * local React state — never placed in `askDrafts` or persisted storage.
		 */
		const [secretsByAskId, setSecretsByAskId] = useState<
			Record<string, AskSecrets>
		>({});

		/*
		 * Wipe ephemeral secrets the moment an ask settles or leaves the live open
		 * queue so answered credentials never linger in component memory.
		 */
		useEffect(() => {
			const liveAskIds = new Set(answerableRows.map((row) => row.ask.ask_id));
			setSecretsByAskId((current) => {
				const keys = Object.keys(current);
				if (keys.length === 0) return current;
				let changed = false;
				const next: Record<string, AskSecrets> = {};
				for (const askId of keys) {
					const settled = outcomes?.[askId]?.settled !== undefined;
					if (!liveAskIds.has(askId) || settled) {
						changed = true;
						continue;
					}
					next[askId] = current[askId];
				}
				return changed ? next : current;
			});
		}, [answerableRows, outcomes]);

		/*
		 * Current flattened step cursor, pinned by `stepKey` across queue refreshes
		 * so an earlier ask settling does not silently shift the question in view.
		 * Stored as a single React state pair (never a render-mutated ref) so async
		 * jumps after batch submission or StrictMode double-renders can never tear.
		 */
		const stepsRef = useRef(steps);
		stepsRef.current = steps;
		const [stepCursor, setStepCursor] = useState<{
			index: number;
			stepKey: string | null;
		}>({ index: 0, stepKey: null });
		const safeStepIndex = useMemo(
			() => clampStepIndex(stepCursor.index, stepCursor.stepKey, steps),
			[stepCursor.index, stepCursor.stepKey, steps],
		);
		const currentStep = steps[safeStepIndex] ?? null;
		const currentStepKey = currentStep?.stepKey ?? null;

		useEffect(() => {
			if (
				safeStepIndex !== stepCursor.index ||
				currentStepKey !== stepCursor.stepKey
			) {
				setStepCursor({ index: safeStepIndex, stepKey: currentStepKey });
			}
		}, [safeStepIndex, currentStepKey, stepCursor.index, stepCursor.stepKey]);

		const rootRef = useRef<HTMLElement | null>(null);
		const collapseRef = useRef<HTMLDivElement | null>(null);
		const focusOtherRef = useRef<string | null>(null);
		const focusOtherShortcut = useRef<(() => void) | null>(null);
		const [pendingFocus, setPendingFocus] = useState<{
			mode: "control" | "secret";
			stepKey: string;
		} | null>(null);
		const autoAdvanceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
			null,
		);
		const [submittingBatch, setSubmittingBatch] = useState(false);
		const [confirming, setConfirming] = useState(false);
		const [runCommandDialog, setRunCommandDialog] = useState<{
			ask: PendingAsk;
			questionId: string;
			command: string;
			refused?: boolean;
		} | null>(null);

		const cancelAutoAdvance = useCallback(() => {
			if (autoAdvanceTimerRef.current !== null) {
				clearTimeout(autoAdvanceTimerRef.current);
				autoAdvanceTimerRef.current = null;
			}
		}, []);

		useEffect(() => cancelAutoAdvance, [cancelAutoAdvance]);

		/*
		 * Set `inert` imperatively on the 0fr collapsed wrapper (React 18 warns on
		 * JSX boolean `inert`) so hidden controls inside a minimized Ask Bar never
		 * accept Tab focus while keeping the 180ms CSS Grid collapse intact.
		 */
		useLayoutEffect(() => {
			const node = collapseRef.current;
			if (!node) return;
			node.inert = !expanded;
		}, [expanded]);

		// A visit, queue refresh, validation retry or auto-advance is not a press.
		// Only the gesture handlers below can start an attempt. Layout can revoke
		// it or supply late metadata for that exact step, never arm another one.
		const selection = useRef<{ stepKey: string; check?: () => void } | null>(
			null,
		);
		const cancelSelection = useCallback(() => {
			const previous = selection.current;
			selection.current = null;
			previous?.check?.();
		}, []);
		useLayoutEffect(() => cancelSelection, [cancelSelection]);
		useLayoutEffect(() => {
			const active = selection.current;
			if (!active) return;
			if (
				!expanded ||
				!currentStep ||
				currentStep.stepKey !== active.stepKey ||
				outcomes?.[currentStep.askId]?.sending ||
				askWithLocalSettle(
					currentStep.ask,
					outcomes?.[currentStep.askId],
					sessionId,
				).status !== "open"
			) {
				cancelSelection();
			} else active.check?.();
		}, [currentStep, expanded, outcomes, sessionId, cancelSelection]);
		const activateStep = useCallback(
			(step?: AskStep) => {
				cancelSelection();
				if (!sessionId || !browserHandoff || !askWindowForeground()) return;
				selectAskInChat(sessionId);
				if (
					!step ||
					browserHandoff.sessionIdOf(step.ask) !== sessionId ||
					outcomes?.[step.askId]?.sending ||
					!step.presentation.canAnswer
				)
					return;
				const ask = askWithLocalSettle(
					step.ask,
					outcomes?.[step.askId],
					sessionId,
				);
				if (ask.status !== "open") return;
				const active: NonNullable<typeof selection.current> = {
					stepKey: step.stepKey,
				};
				selection.current = active;
				void browserHandoff.open(ask, {
					selection: true,
					isCurrent: () =>
						selection.current === active &&
						Boolean(rootRef.current?.isConnected) &&
						!rootRef.current?.closest("[inert], [hidden]"),
					subscribe: (check) => {
						active.check = check;
						return () => {
							if (selection.current === active) selection.current = null;
						};
					},
				});
			},
			[browserHandoff, cancelSelection, outcomes, sessionId],
		);

		/*
		 * Consume one-shot focus/jump requests from Overview, inline transcript
		 * `"Answer"`, composer `secretAsk`, and `panel.ask` keyboard chord.
		 */
		const lastConsumedNonceRef = useRef<number | null>(null);
		// Bind a jump to the row that was on screen when the request was made,
		// not a replacement which happens to reuse its ID in the same commit.
		const painted = useRef({ steps, currentStep, nonce: focusIntent?.nonce });
		useLayoutEffect(() => {
			const before = painted.current;
			painted.current = { steps, currentStep, nonce: focusIntent?.nonce };
			if (!focusIntent) return;
			if (sessionId && focusIntent.sessionId !== sessionId) return;
			if (lastConsumedNonceRef.current === focusIntent.nonce) return;
			lastConsumedNonceRef.current = focusIntent.nonce;
			// A persisted focus request seen on a new mount is not a fresh key or
			// row press. Drop it instead of moving focus on a later visit.
			if (browserHandoff && before.nonce === focusIntent.nonce) {
				onConsumeFocusIntent?.(focusIntent.nonce);
				return;
			}
			cancelAutoAdvance();

			let targetIndex = -1;
			if (focusIntent.secret) {
				targetIndex = findFirstSecretStepIndex(steps, focusIntent.askId);
				if (
					focusIntent.focus &&
					focusIntent.askId !== undefined &&
					steps[targetIndex]?.askId !== focusIntent.askId
				)
					targetIndex = -1;
			}
			if (targetIndex < 0 && focusIntent.askId) {
				targetIndex = findStepIndexForAsk(
					steps,
					focusIntent.askId,
					drafts,
					secretsByAskId,
				);
			}
			const addressed = focusIntent.askId !== undefined;
			const target =
				targetIndex >= 0
					? steps[targetIndex]
					: addressed
						? undefined
						: currentStep;
			if (focusIntent.focus && expanded) {
				const prior =
					addressed || focusIntent.secret
						? before.steps.find((step) => step.stepKey === target?.stepKey)
						: before.currentStep;
				activateStep(
					prior &&
						prior.stepKey === target?.stepKey &&
						(!addressed || prior.askId === focusIntent.askId)
						? prior
						: undefined,
				);
			}
			if (targetIndex >= 0 && targetIndex < steps.length) {
				setStepCursor({
					index: targetIndex,
					stepKey: steps[targetIndex].stepKey,
				});
			}
			if (focusIntent.focus && target) {
				setPendingFocus({
					mode: focusIntent.secret ? "secret" : "control",
					stepKey: target.stepKey,
				});
			}
			onConsumeFocusIntent?.(focusIntent.nonce);
		}, [
			focusIntent,
			sessionId,
			steps,
			currentStep,
			expanded,
			activateStep,
			browserHandoff,
			drafts,
			secretsByAskId,
			cancelAutoAdvance,
			onConsumeFocusIntent,
		]);

		/*
		 * Land focus only for the addressed step or when carrying keyboard focus
		 * from a choice. Auto-expansion on arrival must not take the composer’s
		 * caret, and focus carry alone never selects a browser tab.
		 */
		useLayoutEffect(() => {
			if (!pendingFocus || !expanded || !currentStep) return;
			const root = rootRef.current;
			if (!root) return;
			setPendingFocus(null);
			if (currentStep.stepKey !== pendingFocus.stepKey) return;
			// A second selection of the current row must not reset an in-progress
			// Other edit or move the caret back to the first option.
			if (
				pendingFocus.mode === "control" &&
				root.contains(document.activeElement) &&
				document.activeElement?.matches(LIVE_CONTROL)
			)
				return;
			const target =
				pendingFocus.mode === "secret"
					? (root.querySelector<HTMLElement>(
							"input[data-ask-secret]:not([disabled])",
						) ?? root.querySelector<HTMLElement>(LIVE_CONTROL))
					: root.querySelector<HTMLElement>(LIVE_CONTROL);
			if (target) focusAtEnd(target);
			else root.focus({ preventScroll: true });
		}, [expanded, currentStep, pendingFocus]);

		const approvalSessionId = currentStep
			? (approvalSessionIdOf?.(currentStep.ask) ?? sessionId)
			: sessionId;
		const readRemoteApproval = useCallback(
			() => approvalPlacement.isRemote(approvalSessionId),
			[approvalPlacement, approvalSessionId],
		);
		const remoteApproval = useSyncExternalStore(
			approvalPlacement.subscribe,
			readRemoteApproval,
			() => false,
		);

		const busy =
			answering ||
			submittingBatch ||
			(currentStep ? Boolean(outcomes?.[currentStep.askId]?.sending) : false);

		useEffect(() => {
			if (!busy) setConfirming(false);
		}, [busy]);

		const answeredCount = useMemo(
			() => answeredStepCount(steps, drafts, secretsByAskId),
			[steps, drafts, secretsByAskId],
		);
		const completeAsks = useMemo(
			() => completeAsksInQueue(answerableRows, drafts, secretsByAskId),
			[answerableRows, drafts, secretsByAskId],
		);
		const currentDraft = currentStep
			? (drafts[currentStep.askId] ?? EMPTY_DRAFT)
			: EMPTY_DRAFT;
		const currentSecrets = currentStep
			? (secretsByAskId[currentStep.askId] ?? {})
			: {};
		const currentStepAnswered = currentStep
			? stepIsAnswered(currentStep, drafts, secretsByAskId)
			: false;
		const currentAskAnswers = useMemo(
			() =>
				currentStep
					? askAnswerMap(currentStep.ask, currentDraft, currentSecrets)
					: null,
			[currentStep, currentDraft, currentSecrets],
		);
		const currentAskComplete = currentAskAnswers !== null;

		const primaryCta = useMemo(
			() =>
				resolveAskBarPrimaryCta({
					stepsCount: steps.length,
					stepIndex: safeStepIndex,
					openAskCount: answerableRows.length,
					completeAskCount: completeAsks.length,
					currentStepAnswered,
				}),
			[
				steps.length,
				safeStepIndex,
				answerableRows.length,
				completeAsks.length,
				currentStepAnswered,
			],
		);

		// Replacing a focused option otherwise strands the next digit on <body>.
		// Recheck at transition time: focus may have left during the pick delay.
		const moveToStep = useCallback((index: number, stepKey: string) => {
			const active = document.activeElement;
			if (
				rootRef.current?.contains(active) &&
				active?.matches(`${CHOICE_ROW}:focus-visible`)
			)
				setPendingFocus({ mode: "control", stepKey });
			setStepCursor({ index, stepKey });
		}, []);

		// Only explicit navigation (including Enter) uses this path. A timed
		// advance or retry moves the cursor without selecting a browser target.
		const goToStep = useCallback(
			(nextIndex: number) => {
				cancelAutoAdvance();
				if (steps.length === 0) return;
				const clamped = Math.max(0, Math.min(nextIndex, steps.length - 1));
				activateStep(steps[clamped]);
				moveToStep(clamped, steps[clamped].stepKey);
			},
			[activateStep, cancelAutoAdvance, steps, moveToStep],
		);

		const handlePrev = useCallback(() => {
			goToStep(safeStepIndex - 1);
		}, [goToStep, safeStepIndex]);

		const handleNext = useCallback(() => {
			goToStep(safeStepIndex + 1);
		}, [goToStep, safeStepIndex]);

		/*
		 * Atomic per-ask submission in wire FIFO order. Each complete ask is sent
		 * sequentially through the existing single-ask `onAnswer` API so the
		 * session's send lock serializes cleanly; succeeded asks clear ephemeral
		 * secrets immediately, while any failed ask keeps its draft + ephemeral
		 * secrets + error, keeps AskBar expanded, and jumps `stepIndex` directly
		 * to the first failed ask for retry.
		 */
		const handleSubmitBatch = useCallback(async () => {
			if (!onAnswer || busy) return;
			cancelAutoAdvance();
			const readyBatch = completeAsks
				.map((row) => {
					const askId = row.ask.ask_id;
					const answers = askAnswerMap(
						row.ask,
						drafts[askId] ?? EMPTY_DRAFT,
						secretsByAskId[askId] ?? {},
					);
					return answers ? { askId, answers } : null;
				})
				.filter(
					(
						entry,
					): entry is { askId: string; answers: Record<string, string[]> } =>
						entry !== null,
				);
			if (readyBatch.length === 0) return;

			const startedInBar = Boolean(
				rootRef.current?.contains(document.activeElement),
			);
			const submittedIds = new Set(readyBatch.map((item) => item.askId));
			const hadRemainingOutsideBatch = answerableRows.some(
				(row) => !submittedIds.has(row.ask.ask_id),
			);

			cancelSelection();
			setSubmittingBatch(true);
			let firstFailedAskId: string | null = null;
			const succeededAskIds: string[] = [];
			try {
				for (const item of readyBatch) {
					try {
						const attempt = await onAnswer(item.askId, item.answers);
						if (attempt && typeof attempt === "object" && "status" in attempt) {
							if (attempt.status !== "sent") {
								if (firstFailedAskId === null) firstFailedAskId = item.askId;
							} else {
								succeededAskIds.push(item.askId);
							}
						}
					} catch {
						if (firstFailedAskId === null) firstFailedAskId = item.askId;
					}
				}
			} finally {
				setSubmittingBatch(false);
			}

			if (succeededAskIds.length > 0) {
				const succeededSet = new Set(succeededAskIds);
				setSecretsByAskId((current) => {
					let changed = false;
					const next: Record<string, AskSecrets> = {};
					for (const [askId, value] of Object.entries(current)) {
						if (succeededSet.has(askId)) {
							changed = true;
							continue;
						}
						next[askId] = value;
					}
					return changed ? next : current;
				});
			}

			if (firstFailedAskId !== null) {
				onSetExpanded(true);
				const liveSteps = stepsRef.current;
				const failedIndex = liveSteps.findIndex(
					(step) => step.askId === firstFailedAskId,
				);
				if (failedIndex >= 0) {
					setStepCursor({
						index: failedIndex,
						stepKey: liveSteps[failedIndex].stepKey,
					});
				}
				return;
			}

			const hasRemainingOutsideBatch =
				hadRemainingOutsideBatch ||
				stepsRef.current.some((step) => !submittedIds.has(step.askId));
			if (startedInBar && !hasRemainingOutsideBatch) {
				const active = document.activeElement;
				// Return focus to the composer after a keyboard `1` -> `Enter` submit
				// finishes the queue instead of stranding it on `<body>`, without
				// stealing focus if the user moved elsewhere while the send ran.
				if (
					active === null ||
					active === document.body ||
					active === document.documentElement ||
					rootRef.current?.contains(active)
				) {
					handCaretToComposer(sessionId);
				}
			}
		}, [
			sessionId,
			onAnswer,
			busy,
			cancelAutoAdvance,
			cancelSelection,
			answerableRows,
			completeAsks,
			drafts,
			secretsByAskId,
			onSetExpanded,
		]);

		const handleConfirmCurrent = useCallback(() => {
			if (
				!onConfirm ||
				!currentStep ||
				!currentAskAnswers ||
				remoteApproval ||
				readRemoteApproval() ||
				busy
			) {
				return;
			}
			cancelAutoAdvance();
			cancelSelection();
			setConfirming(true);
			onConfirm(currentStep.askId, currentAskAnswers, false);
		}, [
			onConfirm,
			currentStep,
			currentAskAnswers,
			remoteApproval,
			readRemoteApproval,
			busy,
			cancelAutoAdvance,
			cancelSelection,
		]);

		const handleCellChange = useCallback(
			(cell: string[]) => {
				if (!currentStep) return;
				cancelAutoAdvance();
				onDraftChange(currentStep.askId, {
					...currentDraft,
					[currentStep.question.id]: cell,
				});
			},
			[currentStep, currentDraft, onDraftChange, cancelAutoAdvance],
		);

		const handleSecretChange = useCallback(
			(value: string) => {
				if (!currentStep) return;
				cancelAutoAdvance();
				const askId = currentStep.askId;
				const questionId = currentStep.question.id;
				setSecretsByAskId((current) => ({
					...current,
					[askId]: {
						...(current[askId] ?? {}),
						[questionId]: value,
					},
				}));
			},
			[currentStep, cancelAutoAdvance],
		);

		/*
		 * Single-select predefined option click: schedules a 200ms auto-advance to
		 * the next unanswered step (cancelled immediately on Back/Next/re-pick or
		 * `Other`), and NEVER auto-submits on the last step so the user explicitly
		 * reviews and confirms.
		 */
		const handleSingleOptionPick = useCallback(
			(optionLabel: string) => {
				if (!currentStep || steps.length <= 1) return;
				cancelAutoAdvance();
				const nextDrafts = {
					...drafts,
					[currentStep.askId]: {
						...currentDraft,
						[currentStep.question.id]: [optionLabel],
					},
				};
				const nextIndex = nextUnansweredStepIndex(
					steps,
					safeStepIndex,
					nextDrafts,
					secretsByAskId,
				);
				if (nextIndex === null || nextIndex === safeStepIndex) return;
				const targetStepKey = steps[nextIndex]?.stepKey;
				if (!targetStepKey) return;
				autoAdvanceTimerRef.current = setTimeout(() => {
					autoAdvanceTimerRef.current = null;
					const liveSteps = stepsRef.current;
					const liveIndex = liveSteps.findIndex(
						(step) => step.stepKey === targetStepKey,
					);
					if (liveIndex < 0) return;
					moveToStep(liveIndex, targetStepKey);
				}, ASK_BAR_AUTO_ADVANCE_MS);
			},
			[
				currentStep,
				steps,
				cancelAutoAdvance,
				moveToStep,
				drafts,
				currentDraft,
				safeStepIndex,
				secretsByAskId,
			],
		);

		/*
		 * Enter inside a free-text / `Other` / secret field: advances to the next
		 * unanswered step, or submits when the queue/current ask is complete.
		 */
		const handleAdvanceFromField = useCallback(
			(questionId: string) => {
				if (!currentStep || currentStep.question.id !== questionId || busy)
					return;
				cancelAutoAdvance();
				const nextIndex = nextUnansweredStepIndex(
					steps,
					safeStepIndex,
					drafts,
					secretsByAskId,
				);
				if (nextIndex !== null) {
					goToStep(nextIndex);
					return;
				}
				if (completeAsks.length > 0) {
					void handleSubmitBatch();
				}
			},
			[
				currentStep,
				busy,
				cancelAutoAdvance,
				steps,
				safeStepIndex,
				drafts,
				secretsByAskId,
				goToStep,
				completeAsks.length,
				handleSubmitBatch,
			],
		);

		const activateChoiceRow = useCallback(
			(
				root: HTMLElement,
				keyUpper: string,
				moveFocusToOption: boolean,
			): boolean => {
				// Use the advertised key, not a second index calculation: Other
				// owns the next digit or O, and disabled rows advertise nothing.
				const row = root.querySelector<HTMLButtonElement>(
					`${CHOICE_ROW}[aria-keyshortcuts="${keyUpper}"]:enabled`,
				);
				if (!row) return false;
				if (row.hasAttribute("data-ask-option-other")) {
					cancelAutoAdvance();
					focusOtherShortcut.current?.();
					return true;
				}
				if (moveFocusToOption) row.focus();
				row.click();
				return true;
			},
			[cancelAutoAdvance],
		);

		/*
		 * Bar-local keyboard shortcuts on `[data-lo-ask-bar]` (digits, `O`, arrows,
		 * `Enter`, `Escape`). Stands down inside editable controls and portalled
		 * overlays; external `0`–`9` picks are routed separately by the bubble-phase
		 * `window` listener below through `askBarClaimsExternalDigitKey`.
		 */
		const handleKeyDown = useCallback(
			(event: KeyboardEvent<HTMLElement>) => {
				if (!expanded || !currentStep) return;
				if (
					event.defaultPrevented ||
					event.nativeEvent.isComposing ||
					event.nativeEvent.keyCode === 229 ||
					!(event.target instanceof Element) ||
					event.target.closest("[data-lo-ask-bar]") !== event.currentTarget ||
					pressLandsOnOverlay(event.target)
				)
					return;

				if (event.key === "Escape") {
					event.preventDefault();
					cancelAutoAdvance();
					onSetExpanded(false);
					handCaretToComposer(sessionId);
					return;
				}

				if (event.metaKey || event.ctrlKey || event.altKey) return;
				if (isEditableEventTarget(event.target)) return;

				if (CHOICE_KEY.test(event.key)) {
					if (event.shiftKey || event.repeat) return;
					// Follow a pick within the list, but don't move a header or
					// region anchor: Down from there still enters at the first row.
					if (
						activateChoiceRow(
							event.currentTarget,
							event.key.toUpperCase(),
							event.target.matches(CHOICE_ROW),
						)
					) {
						event.preventDefault();
					}
					return;
				}

				if (event.key === "ArrowUp" || event.key === "ArrowDown") {
					const optionButtons = [
						...(rootRef.current?.querySelectorAll<HTMLButtonElement>(
							`${CHOICE_ROW}:enabled`,
						) ?? []),
					];
					if (optionButtons.length === 0) return;
					event.preventDefault();
					const activeIndex = optionButtons.findIndex(
						(button) => button === document.activeElement,
					);
					const delta = event.key === "ArrowDown" ? 1 : -1;
					const nextIndex =
						activeIndex < 0
							? delta > 0
								? 0
								: optionButtons.length - 1
							: (activeIndex + delta + optionButtons.length) %
								optionButtons.length;
					optionButtons[nextIndex]?.focus();
					return;
				}

				if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
					event.preventDefault();
					const rtl =
						textDirection === "rtl" || document.documentElement.dir === "rtl";
					const forward = rtl
						? event.key === "ArrowLeft"
						: event.key === "ArrowRight";
					if (forward) {
						if (safeStepIndex < steps.length - 1) goToStep(safeStepIndex + 1);
					} else if (safeStepIndex > 0) {
						goToStep(safeStepIndex - 1);
					}
					return;
				}

				if (event.key === "Enter") {
					const targetEl = event.target as HTMLElement | null;
					const tag = targetEl?.tagName?.toUpperCase() ?? "";
					if (tag === "A") return;
					if (tag === "BUTTON") {
						const isOption = targetEl?.hasAttribute("data-ask-option");
						const alreadyChosenOption =
							isOption &&
							((targetEl?.getAttribute("role") === "radio" &&
								targetEl?.getAttribute("aria-checked") === "true") ||
								(targetEl?.getAttribute("role") === "checkbox" &&
									targetEl?.getAttribute("aria-pressed") === "true"));
						// Preserve native Enter click on buttons (Back, Decline, Minimize,
						// Submit, Other, unchecked options); allow Enter on an already-chosen
						// radio or multi-select option to advance or submit smoothly instead
						// of toggling a checked checkbox back off.
						if (!alreadyChosenOption) return;
					}
					event.preventDefault();
					if (primaryCta.kind === "next") {
						const nextUnanswered = nextUnansweredStepIndex(
							steps,
							safeStepIndex,
							drafts,
							secretsByAskId,
						);
						goToStep(nextUnanswered ?? safeStepIndex + 1);
					} else if (!primaryCta.disabled) {
						void handleSubmitBatch();
					}
				}
			},
			[
				sessionId,
				expanded,
				currentStep,
				cancelAutoAdvance,
				activateChoiceRow,
				onSetExpanded,
				textDirection,
				safeStepIndex,
				steps,
				goToStep,
				primaryCta,
				drafts,
				secretsByAskId,
				handleSubmitBatch,
			],
		);

		/*
		 * External choice digit shortcuts (`0`–`9`), strictly in BUBBLE phase on
		 * `window` so React `onKeyDown` handlers (`AskBar`, `MessageInput`) and
		 * `CanonicalTranscript`'s `inline-reply-focus` run first and can claim the
		 * key via `preventDefault()`. Moves focus onto the chosen option so the
		 * user can press `Enter` immediately to submit or advance.
		 */
		const externalDigitActive =
			expanded &&
			currentStep !== null &&
			!busy &&
			!dictation.busy &&
			currentStep.presentation.canAnswer &&
			runCommandDialog === null;

		useEffect(() => {
			if (!externalDigitActive) return;
			const onWindowKeyDown = (event: globalThis.KeyboardEvent) => {
				const root = rootRef.current;
				if (
					!askBarClaimsExternalDigitKey({
						event,
						root,
						pairedComposer: composerField(sessionId),
					})
				) {
					return;
				}
				if (root && activateChoiceRow(root, event.key, true)) {
					event.preventDefault();
				}
			};
			window.addEventListener("keydown", onWindowKeyDown);
			return () => window.removeEventListener("keydown", onWindowKeyDown);
		}, [externalDigitActive, sessionId, activateChoiceRow]);

		if (steps.length === 0 || currentStep === null) return null;

		const currentOutcome = outcomes?.[currentStep.askId];
		const currentUrgent =
			currentStep.ask.urgent === true && currentStep.presentation.waiting;
		const urgentRow =
			answerableRows.find((row) => row.ask.urgent === true && row.waiting) ??
			null;
		const messagesSince =
			typeof currentStep.ask.user_messages_since === "number" &&
			Number.isFinite(currentStep.ask.user_messages_since) &&
			currentStep.ask.user_messages_since > 0
				? currentStep.ask.user_messages_since
				: 0;
		const lastUserMessageAt =
			typeof currentStep.ask.last_user_message_at === "number" &&
			Number.isFinite(currentStep.ask.last_user_message_at) &&
			currentStep.ask.last_user_message_at > 0
				? currentStep.ask.last_user_message_at
				: null;
		const lastUserMessageTime =
			lastUserMessageAt === null
				? null
				: new Intl.DateTimeFormat(locale, { timeStyle: "short" }).format(
						new Date(lastUserMessageAt),
					);
		const messagesSinceTitle =
			messagesSince > 0 && lastUserMessageTime !== null
				? t("ui.chat.asks.context.messages_since", {
						count: messagesSince,
						time: lastUserMessageTime,
					})
				: undefined;

		const currentCommandHint = currentStep.presentation.canAnswer
			? askCommandOf(currentStep.question)
			: null;
		const currentPlacement =
			commandPlacementOf?.(currentStep.ask) ?? UNKNOWN_PLACEMENT;
		const currentCommand =
			currentCommandHint !== null
				? {
						hint: currentCommandHint,
						placement: currentPlacement,
						onInsert: onCommand
							? () => {
									onCommand({
										ask: currentStep.ask,
										questionId: currentStep.question.id,
										command: currentCommandHint.command,
										submit: false,
									});
								}
							: undefined,
						onRun: onCommand
							? () => {
									setRunCommandDialog({
										ask: currentStep.ask,
										questionId: currentStep.question.id,
										command: currentCommandHint.command,
									});
								}
							: undefined,
					}
				: null;

		const confirmOffered =
			onConfirm !== undefined && !remoteApproval && currentAskComplete;

		const minimizedText =
			steps.length === 1
				? (() => {
						const preview = singleLinePreview(steps[0].question.question);
						return preview.length > 0
							? t("ui.chat.ask_bar.minimized_one_preview", { preview })
							: t("ui.chat.ask_bar.minimized_count", { count: 1 });
					})()
				: t("ui.chat.ask_bar.minimized_count", { count: steps.length });

		const primaryLabel = busy
			? t("ui.chat.ask_bar.submitting")
			: primaryCta.kind === "next"
				? t("ui.chat.ask_bar.next")
				: primaryCta.kind === "submit_all"
					? t("ui.chat.ask_bar.submit_all", { count: primaryCta.count })
					: primaryCta.kind === "submit_partial"
						? t("ui.chat.ask_bar.submit_partial", { count: primaryCta.count })
						: t("ui.chat.ask_bar.submit");

		return (
			<section
				ref={rootRef}
				tabIndex={-1}
				data-lo-ask-bar={expanded ? "expanded" : "minimized"}
				data-lo-ask-surfaces={expanded ? "" : undefined}
				data-glass-panel="subtle"
				aria-label={t("ui.chat.ask_bar.region_label")}
				onKeyDownCapture={expanded ? dictation.onKeyDownCapture : undefined}
				onKeyDown={handleKeyDown}
				className={cn(
					"rounded-md bg-surface text-ink focus:outline-none",
					className,
				)}
			>
				{!expanded ? (
					<button
						type="button"
						data-lo-ask-bar-expand=""
						aria-expanded={false}
						aria-label={t("ui.chat.ask_bar.expand")}
						onClick={() => {
							onSetExpanded(true);
							activateStep(currentStep);
						}}
						className="flex h-9 w-full cursor-pointer items-center justify-between gap-2 rounded-md px-3 text-start transition-colors duration-fast ease-out-quart hover:bg-row-hover"
					>
						<span className="flex min-w-0 flex-1 items-center gap-2">
							<CircleHelp
								aria-hidden="true"
								className={cn(
									"size-3.5 shrink-0",
									urgentRow ? "text-warning" : "text-accent",
								)}
							/>
							<span
								className={cn(
									"min-w-0 truncate font-medium text-body-sm text-ink",
									USER_CONTENT_CLASS,
								)}
							>
								{minimizedText}
							</span>
						</span>
						<span className="flex shrink-0 items-center gap-2">
							{urgentRow ? (
								<AskDeadlineLabel ask={urgentRow.ask} urgent compact />
							) : null}
							<ChevronUp
								aria-hidden="true"
								className="size-3.5 shrink-0 text-ink-muted"
							/>
						</span>
					</button>
				) : null}

				<div
					ref={collapseRef}
					data-lo-ask-bar-collapse=""
					aria-hidden={!expanded || undefined}
					className={cn(
						"grid transition-[grid-template-rows,opacity] duration-base ease-out-quart motion-reduce:transition-none",
						expanded
							? "grid-rows-[1fr] opacity-100"
							: "pointer-events-none grid-rows-[0fr] opacity-0",
					)}
				>
					<div className="min-h-0 overflow-hidden">
						{/* Header Row — compact <= 760px budget mirrors AskPanel's sticky action band so AskBar stays inside short viewports */}
						<div className="flex h-9 [@media(max-height:760px)]:h-8 items-center justify-between gap-2 px-3">
							<div className="flex shrink-0 items-center gap-0.5">
								<Button
									type="button"
									variant="ghost"
									size="icon-sm"
									data-lo-ask-bar-prev=""
									disabled={safeStepIndex === 0}
									aria-label={t("ui.chat.ask_bar.prev_question")}
									title={t("ui.chat.ask_bar.prev_question")}
									onClick={handlePrev}
								>
									<ChevronLeft
										aria-hidden="true"
										className="size-3.5 rtl:-scale-x-100"
									/>
								</Button>
								<span
									dir="ltr"
									data-lo-ask-bar-counter=""
									className="min-w-[2.5rem] text-center font-medium text-ink-muted text-meta tabular-nums"
								>
									{t("ui.chat.ask_bar.step_counter", {
										current: safeStepIndex + 1,
										total: steps.length,
									})}
									<span className="sr-only">
										{" "}
										{t("ui.chat.asks.progress", {
											answered: answeredCount,
											total: steps.length,
										})}
									</span>
								</span>
								<Button
									type="button"
									variant="ghost"
									size="icon-sm"
									data-lo-ask-bar-next=""
									disabled={safeStepIndex >= steps.length - 1}
									aria-label={t("ui.chat.ask_bar.next_question")}
									title={t("ui.chat.ask_bar.next_question")}
									onClick={handleNext}
								>
									<ChevronRight
										aria-hidden="true"
										className="size-3.5 rtl:-scale-x-100"
									/>
								</Button>
							</div>

							<div className="flex min-w-0 flex-1 items-center justify-center gap-2 overflow-hidden">
								<AskDeadlineLabel
									ask={currentStep.ask}
									urgent={currentUrgent}
								/>
								{messagesSince > 0 ? (
									<span
										data-lo-ask-bar-context=""
										title={messagesSinceTitle}
										className="truncate rounded-xs bg-canvas/70 px-1.5 py-0.5 text-ink-muted text-meta tabular-nums"
									>
										{t("ui.chat.ask_bar.messages_since", {
											count: messagesSince,
										})}
									</span>
								) : null}
							</div>

							<div className="flex shrink-0 items-center gap-1">
								{onDecline && currentStep.presentation.canDecline ? (
									<Button
										type="button"
										variant="ghost"
										size="sm"
										data-lo-ask-bar-decline=""
										disabled={busy}
										onClick={() => {
											cancelAutoAdvance();
											cancelSelection();
											onDecline(currentStep.askId);
										}}
									>
										{t("ui.chat.asks.decline")}
									</Button>
								) : null}
								{onDismiss && currentStep.presentation.canAnswer ? (
									<DropdownMenu>
										<DropdownMenuTrigger asChild>
											<Button
												type="button"
												variant="ghost"
												size="icon-sm"
												data-lo-ask-bar-dismiss=""
												disabled={busy}
												aria-label={t("ui.chat.ask_bar.dismiss_menu_label")}
												title={t("ui.chat.asks.dismiss.trigger")}
											>
												<MoreHorizontal
													aria-hidden="true"
													className="size-3.5"
												/>
											</Button>
										</DropdownMenuTrigger>
										<DropdownMenuContent align="end">
											{DISMISS_REASONS.map((reason) => (
												<DropdownMenuItem
													key={reason}
													data-lo-ask-bar-dismiss-reason={reason}
													onSelect={() => {
														cancelAutoAdvance();
														cancelSelection();
														onDismiss(currentStep.askId, reason);
													}}
												>
													<div className="flex flex-col">
														<span className="text-body-sm text-ink">
															{dismissReasonTitle(reason)}
														</span>
														<span className="text-ink-muted text-meta">
															{dismissReasonNote(reason)}
														</span>
													</div>
												</DropdownMenuItem>
											))}
										</DropdownMenuContent>
									</DropdownMenu>
								) : null}
								<Button
									type="button"
									variant="ghost"
									size="icon-sm"
									data-lo-ask-bar-minimize=""
									aria-label={t("ui.chat.ask_bar.minimize")}
									title={t("ui.chat.ask_bar.minimize")}
									onClick={() => {
										cancelAutoAdvance();
										onSetExpanded(false);
									}}
								>
									<ChevronDown aria-hidden="true" className="size-3.5" />
								</Button>
							</div>
						</div>

						{/* Bounded Question Body */}
						<div
							data-lo-ask-bar-body=""
							className={cn(
								"overflow-y-auto overscroll-contain px-3 pt-0.5 pb-2 [@media(max-height:760px)]:pb-1",
								// The adjacent page narrows the question. Borrow the trace detail
								// viewport allowance for its extra lines; keep Submit outside.
								browserHandoff &&
									sessionId &&
									askBrowserHandoffOf(currentStep.ask, sessionId)
									? "max-h-[40vh]"
									: "max-h-[28vh]",
								USER_CONTENT_CLASS,
							)}
						>
							<AskQuestionField
								key={currentStep.stepKey}
								dictation={dictation}
								question={currentStep.question}
								selected={draftFor(currentDraft, currentStep.question.id)}
								secret={currentSecrets[currentStep.question.id] ?? ""}
								secretPlaceholder={askSecretPlaceholder(
									currentStep.ask,
									currentStep.question,
								)}
								// Collapse keeps the body mounted for the grid transition. Stop
								// dictation even when the parent, not Minimize, closed it.
								disabled={
									!expanded || busy || !currentStep.presentation.canAnswer
								}
								onCell={handleCellChange}
								onSecret={handleSecretChange}
								onAdvance={handleAdvanceFromField}
								onSingleOptionPick={handleSingleOptionPick}
								focusOtherRef={focusOtherRef}
								focusOtherShortcut={
									dictation.busy ? undefined : focusOtherShortcut
								}
								compactScrollBody
							/>
						</div>

						{/* Suggested Command Row rendered OUTSIDE the scroll body so Insert/Run never clip */}
						{currentCommand ? (
							<div
								data-lo-ask-bar-command=""
								className={cn("px-3 pb-2", USER_CONTENT_CLASS)}
							>
								<AskCommandRow
									hint={currentCommand.hint}
									placement={currentCommand.placement}
									onInsert={currentCommand.onInsert}
									onRun={currentCommand.onRun}
									enabled={!busy && currentStep.presentation.canAnswer}
								/>
							</div>
						) : null}

						{currentStep.presentation.canAnswer ? (
							<div className="min-w-0 px-3">
								<AskBrowserHandoffButton
									ask={askWithLocalSettle(
										currentStep.ask,
										currentOutcome,
										sessionId,
									)}
									action={browserHandoff}
									disabled={busy}
								/>
							</div>
						) : null}

						{/* Footer */}
						<div className="flex items-center justify-between gap-2 px-3 py-2 [@media(max-height:760px)]:py-1">
							<div className="min-w-0 flex-1">
								{currentOutcome?.refused ? (
									<p
										role="alert"
										data-lo-ask-bar-error=""
										className={cn(
											"line-clamp-2 break-words text-meta",
											currentOutcome.busy ? "text-ink-muted" : "text-danger",
										)}
										title={currentOutcome.refused}
									>
										{currentOutcome.refused}
									</p>
								) : (
									<span
										data-lo-ask-bar-status=""
										className="text-ink-dim text-meta tabular-nums"
									>
										{t("ui.chat.asks.progress", {
											answered: answeredCount,
											total: steps.length,
										})}
									</span>
								)}
							</div>

							<div className="flex min-w-0 max-w-full flex-wrap items-center justify-end gap-1.5">
								{safeStepIndex > 0 ? (
									<Button
										type="button"
										variant="tonal"
										size="sm"
										data-lo-ask-bar-back=""
										disabled={busy}
										onClick={handlePrev}
									>
										{t("ui.chat.ask_bar.back")}
									</Button>
								) : null}

								{confirmOffered ? (
									<Button
										type="button"
										variant="tonal"
										size="sm"
										data-lo-ask-bar-confirm=""
										disabled={busy || dictation.busy}
										onClick={handleConfirmCurrent}
									>
										{confirming
											? t("ui.chat.ask_attest.action.confirming")
											: t("ui.chat.ask_attest.action.confirm")}
									</Button>
								) : null}

								<Button
									type="button"
									variant={
										primaryCta.kind === "next" ? primaryCta.emphasis : "primary"
									}
									size="sm"
									data-lo-ask-bar-primary=""
									className="max-w-full whitespace-normal [overflow-wrap:anywhere]"
									disabled={busy || dictation.busy || primaryCta.disabled}
									onClick={() => {
										if (primaryCta.kind === "next") {
											handleNext();
											return;
										}
										void handleSubmitBatch();
									}}
								>
									{busy ? (
										<Loader2
											aria-hidden="true"
											className="size-3.5 animate-spin"
										/>
									) : null}
									<span>{primaryLabel}</span>
								</Button>
							</div>
						</div>
					</div>
				</div>

				{runCommandDialog && onCommand ? (
					<AskCommandRunDialog
						open
						command={runCommandDialog.command}
						placement={
							commandPlacementOf?.(runCommandDialog.ask) ?? UNKNOWN_PLACEMENT
						}
						askOpen={answerableRows.some(
							(row) => row.ask.ask_id === runCommandDialog.ask.ask_id,
						)}
						refused={runCommandDialog.refused === true}
						onCancel={() => setRunCommandDialog(null)}
						onConfirm={() => {
							const ok = onCommand({
								ask: runCommandDialog.ask,
								questionId: runCommandDialog.questionId,
								command: runCommandDialog.command,
								submit: true,
							});
							if (ok) {
								setRunCommandDialog(null);
								return;
							}
							setRunCommandDialog((current) =>
								current ? { ...current, refused: true } : null,
							);
						}}
					/>
				) : null}
			</section>
		);
	},
);
AskBar.displayName = "AskBar";
