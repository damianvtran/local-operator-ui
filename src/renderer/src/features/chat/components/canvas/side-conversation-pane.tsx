import { USER_CONTENT_CLASS } from "@shared/analytics/autocapture-privacy";
import {
	desktopResult,
	userFacingMessage,
} from "@shared/api/local-operator/desktop-api";
import {
	desktopFeatureEnabled,
	desktopInlineUiProviderLoginEnabled,
	desktopKeys,
	streamCapabilityFlags,
	useDesktopCapabilities,
} from "@shared/api/local-operator/desktop-hooks";
import {
	profileProposalKeys,
	removeProposalsFromCache,
} from "@shared/api/local-operator/profile-proposal-hooks";
import {
	MessageInput,
	type MessageInputHandle,
	type MessageInputProps,
} from "@shared/components/composer";
import { Button, Tooltip } from "@shared/components/ui";
import { useCanonicalSessionStream } from "@shared/hooks/use-canonical-session";
import { useRadientCredentialProbe } from "@shared/hooks/use-credentials";
import { useScrollToBottom } from "@shared/hooks/use-scroll-to-bottom";
import { isDictationActive } from "@shared/hooks/use-speech-to-text-manager";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import {
	remoteOwnedId,
	useCanonicalSessionsStore,
} from "@shared/store/canonical-sessions-store";
import {
	type DraftSideCanvasTab,
	type LiveSideCanvasTab,
	type SideCanvasTab,
	isDraftSideCanvasTab,
	useCanvasStore,
} from "@shared/store/canvas-store";
import { useConversationInputStore } from "@shared/store/conversation-input-store";
import {
	type AskBarFocusIntent,
	useUiPreferencesStore,
} from "@shared/store/ui-preferences-store";
import { useQueryClient } from "@tanstack/react-query";
import { GitBranch, Maximize2, MessageSquarePlus } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import type { PendingDesktopGate } from "../../../../../../shared/desktop-session-contract";
import {
	type ApprovalCursor,
	resolveApprovalIndex,
} from "../../approval-card-model";
import {
	APPROVAL_OPTIONS,
	type AnswerOutcome,
	type ApprovalGateAnswerState,
	answerForGateKey,
	answerGateOption,
	answerGateSecret,
	answerQueuedAsk,
	answerValue,
	approvalAnswerValue,
	createSendLock,
	declineQueuedAsk,
	gateIsSecret,
	gateKeyOf,
	runApprovalBatchAnswer,
} from "../../ask-answer";
import {
	type AskDraft,
	askComposerHoldsSecret,
	askQueueView,
	askSecretField,
	effectiveGate,
	fillSecretField,
	pendingApprovalGates,
} from "../../ask-queue";
import { CanonicalTranscript } from "../../canonical/canonical-transcript";
import { activityFingerprint } from "../../canonical/new-activity";
import { canonicalTranscriptTerminal } from "../../canonical/transcript-pane";
import { useCrossSessionVisibility } from "../../canonical/use-cross-session-hidden";
import {
	CHAT_COLUMN_CONTAINER,
	CHAT_COLUMN_INSET,
	CHAT_MEASURE,
} from "../../chat-measure";
import { composerField } from "../../composer-field";
import { intentReceipts } from "../../intent-receipt";
import { interruptTurn, sessionInterruptEnabled } from "../../interrupt-turn";
import { openConversation } from "../../open-conversation";
import { PickerOutlet } from "../../pickers/picker-registry";
import {
	draftSideTitleHint,
	promoteSideConversation,
	sideRootIsCurrent,
	startSideConversation,
	submitDraftSideMessage,
	takeSideFocus,
	useSideSendRecovery,
} from "../../side-conversations";
import { parseTranscriptDisplayMode } from "../../transcript-display-mode";
import { encodeAttachments } from "../../utils/attachment-encode";
import {
	fileOverflowRefusal,
	imageOverflowRefusal,
	unreadableAttachmentRefusal,
} from "../../utils/attachment-read";
import {
	budgetCheckedSeam,
	messageBudgetRefusal,
} from "../../utils/message-budget";
import { AskBar } from "../asks/ask-bar";
import { ScrollToBottomButton } from "../scroll-to-bottom-button";
import { QuestionDock } from "../trace/question-dock";
import { useSideComposer } from "./use-side-composer";

const EMPTY_MESSAGES: never[] = [];

export function SideConversationPane({
	rootId,
	tab,
	isSmallView = false,
}: { rootId: string; tab: SideCanvasTab; isSmallView?: boolean }) {
	useI18nLocale();
	const capabilities = useDesktopCapabilities();
	if (!desktopFeatureEnabled(capabilities.data, "side_conversations")) {
		// Persisted tabs can outlive a backend downgrade. Never send their
		// contents through an older owner that lacks the delegation ceiling.
		return capabilities.data ? (
			<p role="alert" className="p-4 text-ink-muted text-body-sm">
				{t("ui.canvas.side.open_failed")}
			</p>
		) : null;
	}
	if (isDraftSideCanvasTab(tab)) {
		return (
			<SideDraftSession
				key={tab.id}
				rootId={rootId}
				tab={tab}
				isSmallView={isSmallView}
			/>
		);
	}
	return (
		<SideSession
			key={tab.sessionId}
			rootId={rootId}
			tab={tab}
			isSmallView={isSmallView}
		/>
	);
}

function useSideParentLabel(rootId: string, parentId: string): string {
	const parentTitle = useCanonicalSessionsStore(
		(s) => s.sessionsById[parentId]?.title,
	);
	const parentTab = useCanvasStore((s) =>
		s.conversations[rootId]?.tabs.find(
			(item) => item.kind === "side" && item.sessionId === parentId,
		),
	);
	return (
		parentTitle || (parentTab?.kind === "side" && parentTab.title) || parentId
	);
}

function SideEmptyState({ isSmallView }: { isSmallView: boolean }) {
	return (
		<div
			data-side-empty-state=""
			className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 overflow-auto px-6 py-4 text-center"
		>
			<MessageSquarePlus aria-hidden="true" className="size-5 text-ink-dim" />
			<h3
				className={cn(
					"font-medium text-ink",
					isSmallView ? "text-body-sm" : "text-body",
				)}
			>
				{t("ui.canvas.side.title")}
			</h3>
			<p
				className={cn(
					"max-w-xs text-ink-muted",
					isSmallView ? "text-meta" : "text-body-sm",
				)}
			>
				{t("ui.canvas.side.hint")}
			</p>
		</div>
	);
}

/**
 * Unstarted local side-conversation draft (no backend fork yet): holds staged
 * inline quotes and user context in its isolated composer key until the first
 * send forks the parent and upgrades this tab in place.
 */
function SideDraftSession({
	rootId,
	tab,
	isSmallView,
}: { rootId: string; tab: DraftSideCanvasTab; isSmallView: boolean }) {
	const capabilities = useDesktopCapabilities();
	const client = useQueryClient();
	const recordingProbe = useRadientCredentialProbe();
	const inputRef = useRef<MessageInputHandle>(null);
	const [starting, setStarting] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [outbound] = useState(createSendLock);
	const parent = useSideParentLabel(rootId, tab.parentId);

	useEffect(() => {
		if (!takeSideFocus(rootId, tab)) return;
		inputRef.current?.focusInput({ preventScroll: true });
		// Move the caret after any pre-staged inline quote token so the user can
		// immediately type additional context and press Enter.
		const field = composerField(tab.id);
		if (field) {
			const end = field.value.length;
			field.setSelectionRange(end, end);
		}
	}, [rootId, tab]);

	const submit: MessageInputProps["onSendMessage"] = async (
		content,
		attachments,
		onEchoPainted,
		typed,
		beforeAdmission,
		inputMode,
	) => {
		if (starting || (!content.trim() && !attachments.length)) return false;
		if (!outbound.tryAcquire()) return false;
		setStarting(true);
		setError(null);
		try {
			const { sessions, placementFacts } = useCanonicalSessionsStore.getState();
			const { images, files, failures, overflow, fileOverflow } =
				await encodeAttachments(attachments, content, {
					remoteOwned: remoteOwnedId(sessions, placementFacts, tab.parentId),
					imageRefs: desktopFeatureEnabled(capabilities.data, "image_refs"),
				});
			const refusal =
				unreadableAttachmentRefusal(failures) ??
				imageOverflowRefusal(overflow) ??
				fileOverflowRefusal(fileOverflow) ??
				messageBudgetRefusal(content, images);
			if (refusal) {
				setError(refusal);
				return false;
			}
			const trimmed = content.trim();
			const titleHint = draftSideTitleHint(trimmed, typed);
			return await submitDraftSideMessage(
				rootId,
				tab,
				trimmed,
				{
					attachments,
					images,
					files,
					mode: "prompt",
					inputMode: desktopFeatureEnabled(capabilities.data, "input_mode")
						? inputMode
						: undefined,
					onEchoPainted,
					beforeAdmission: budgetCheckedSeam(beforeAdmission, images),
				},
				titleHint,
			);
		} catch (caught) {
			setError(userFacingMessage(caught, t("ui.canvas.side.open_failed")));
			return false;
		} finally {
			outbound.release();
			setStarting(false);
		}
	};

	return (
		<div
			data-side-session={tab.id}
			data-side-draft=""
			onKeyDown={(event) => {
				// Escape belongs to this pane even before the first send. Never let an
				// unclaimed press bubble to RightCanvas (which would collapse the whole
				// canvas) or window's useInterruptOnEscape (which would stop the parent).
				if (
					event.key !== "Escape" ||
					event.defaultPrevented ||
					event.nativeEvent.isComposing ||
					isDictationActive()
				)
					return;
				event.preventDefault();
			}}
			className="flex min-h-0 min-w-0 flex-1 flex-col"
		>
			<div className="flex min-w-0 shrink-0 items-center gap-1 px-3 py-2">
				<span
					className={cn(
						"min-w-0 flex-1 truncate text-ink-muted text-meta",
						USER_CONTENT_CLASS,
					)}
					title={parent}
				>
					{t("ui.canvas.side.parent", { name: parent })}
				</span>
			</div>
			<SideEmptyState isSmallView={isSmallView} />
			<div className="shrink-0 min-w-0">
				<MessageInput
					ref={inputRef}
					conversationId={tab.id}
					speechRegistrationId={tab.id}
					focusScope={tab.id}
					autoFocus={false}
					recordingProbe={recordingProbe}
					onCredentialsStored={() =>
						client.invalidateQueries({
							queryKey: desktopKeys.credentials(tab.parentId),
						})
					}
					admissionSeamHonoured
					messages={EMPTY_MESSAGES}
					onComposerInput={() => setError(null)}
					sendError={error ? { message: error, retry: false } : undefined}
					transcriptless
					paneHasSession={false}
					isSmallView={isSmallView}
					placeholderOverride={t("ui.canvas.side.placeholder")}
					isHydrating={false}
					isLoading={starting}
					awaitingReply={false}
					awaitingAnswer={false}
					secretAnswer={false}
					onSendMessage={submit}
				/>
			</div>
		</div>
	);
}

function SideSession({
	rootId,
	tab,
	isSmallView,
}: { rootId: string; tab: LiveSideCanvasTab; isSmallView: boolean }) {
	const { sessionId } = tab;
	const navigate = useNavigate();
	const capabilities = useDesktopCapabilities();
	const queryClient = useQueryClient();
	const onProposalsAnswered = useCallback(
		(ids: string[]) => {
			removeProposalsFromCache(queryClient, ids);
			void queryClient.invalidateQueries({
				queryKey: profileProposalKeys.all,
			});
		},
		[queryClient],
	);
	const providerLoginEnabled = desktopInlineUiProviderLoginEnabled(
		capabilities.data,
	);
	const displayMode = useUiPreferencesStore((s) => s.transcriptDisplayMode);
	const visibility = useCrossSessionVisibility();
	// A canvas is a reader of the child, never another ChatPage. In
	// particular it must not select a session, change the main composer,
	// or subscribe to the parent's events to obtain a child turn.
	const view = useCanonicalSessionStream(sessionId, true, true, sessionId, {
		...streamCapabilityFlags(capabilities.data),
		sideConversation: true,
		displayMode: parseTranscriptDisplayMode(displayMode),
		hideCrossSession: visibility !== "visible",
	});
	// The primary chat owns the window's single presence lease. The child
	// needs its own stream and gates, never a second heartbeat or release.
	const container = useRef<HTMLDivElement>(null);
	const title = view.frontend?.conversation_title;
	const [action, setAction] = useState<
		"branch" | "promote" | "stop" | "answer" | null
	>(null);
	const [error, setError] = useState<string | null>(null);
	const [approvalCursor, setApprovalCursor] = useState<ApprovalCursor>({
		index: 0,
		requestId: null,
	});
	const [batchStatus, setBatchStatus] = useState<{
		verdict: boolean;
		done: number;
		total: number;
	} | null>(null);
	const [gateAnswer, setGateAnswer] = useState<ApprovalGateAnswerState | null>(
		null,
	);
	const gateQueue = useMemo(
		() => pendingApprovalGates(view.frontend),
		[view.frontend],
	);
	const activeGateIndex = resolveApprovalIndex(gateQueue.gates, approvalCursor);
	const gate = gateQueue.gates[activeGateIndex] ?? effectiveGate(view.frontend);
	const selectApprovalRequest = useCallback(
		(requestId: string) => {
			const idx = gateQueue.gates.findIndex(
				(item) => item.request_id === requestId,
			);
			setApprovalCursor({ index: idx >= 0 ? idx : 0, requestId });
		},
		[gateQueue.gates],
	);
	const liveOwnerEpochRef = useRef<string | null>(view.ownerEpoch);
	liveOwnerEpochRef.current = view.ownerEpoch;
	// Gate replies carry their own receipt and may be due before the POST
	// returns. Only serialize another message behind attachment admission.
	const [outbound] = useState(createSendLock);
	const {
		transcript,
		atCut,
		starting,
		pending,
		busy: sending,
		undeliveredById,
	} = useSideSendRecovery({
		sessionId,
		source: view.transcript,
		tab,
		blocked: Boolean(action || gate || view.awaitingHydration),
		lock: outbound,
		onRetry: () => setError(null),
	});
	const busy = Boolean(action || sending);
	// Subscribe only to whether a refusal still describes this draft. Editing
	// the box must not make each keystroke render the whole transcript.
	const sendFailure = useConversationInputStore((s) => {
		if (!pending?.error || pending.displaced) return null;
		const row = s.inputByConversation[sessionId];
		// A returned draft can contain a quote chip rather than its wire prefix.
		// Report that refusal without retaining a second copy of the raw input.
		const original = row?.returned?.text ?? pending.text;
		const chips = row?.attachments ?? [];
		return (row?.currentInput ?? "").trim() === original.trim() &&
			chips.length === pending.input.attachments.length &&
			chips.every((chip, i) => chip.path === pending.input.attachments[i])
			? pending.error
			: null;
	});
	const rootTitle = useCanonicalSessionsStore(
		(s) => s.sessionsById[rootId]?.title,
	);
	const parent = useSideParentLabel(rootId, tab.parentId);
	const sideConversationTarget = useMemo(
		() => (!view.missing ? { rootId, parentId: sessionId } : undefined),
		[rootId, sessionId, view.missing],
	);
	// A gate has its own owner receipt and can precede the user echo.
	const inputBusy = gate ? Boolean(action) : busy;
	const running = (view.frontend ?? view.heldFrontend)?.streaming === true;
	const canStop =
		sessionInterruptEnabled(capabilities.data) &&
		!canonicalTranscriptTerminal(view);
	const host = useSideComposer({
		rootId,
		sessionId,
		view,
		capabilities: capabilities.data,
		running,
		setError,
	});
	useEffect(() => {
		if (takeSideFocus(rootId, tab))
			host.input.current?.focusInput({ preventScroll: true });
	}, [rootId, tab, host.input]);
	const activity = useMemo(
		() => activityFingerprint(transcript.records),
		[transcript.records],
	);
	const {
		containerRef: scrollContainerRef,
		isFarFromBottom,
		hasNewActivity,
		scrollToBottom,
	} = useScrollToBottom(container, { contentKey: sessionId, activity });
	const [lock] = useState(createSendLock);
	const [askDrafts, setAskDrafts] = useState<Record<string, AskDraft>>({});
	const [expanded, setExpanded] = useState(true);
	const [focusIntent, setFocusIntent] = useState<AskBarFocusIntent | null>(
		null,
	);
	const asks = useMemo(
		() => askQueueView(view.frontend, undefined, sessionId),
		[view.frontend, sessionId],
	);
	const openAsks = asks.rows.filter((row) => row.canAnswer);
	const secret =
		!gate && asks.head && askComposerHoldsSecret(asks)
			? askSecretField(asks.head.ask)
			: null;
	useEffect(() => {
		// The initial fork title can still be the parent's. Keep the question
		// (or the side fallback) until this branch has its own name.
		if (title && title !== parent && title !== rootTitle)
			useCanvasStore.getState().updateCanvasTabTitle(rootId, tab.id, title);
	}, [rootId, tab.id, title, parent, rootTitle]);

	async function act(kind: "branch" | "promote" | "stop") {
		if (
			kind === "stop" ? action || !running || !canStop : busy || outbound.held
		)
			return;
		setAction(kind);
		setError(null);
		try {
			if (kind === "branch") {
				await startSideConversation(rootId, sessionId);
			} else if (kind === "promote") {
				await promoteSideConversation(rootId, tab);
				if (sideRootIsCurrent(rootId))
					await openConversation(navigate, sessionId);
			} else {
				await interruptTurn(sessionId, crypto.randomUUID());
			}
		} catch (error) {
			setError(
				userFacingMessage(
					error,
					kind === "promote"
						? t("ui.canvas.side.promote_failed")
						: kind === "stop"
							? t("ui.chat.page_chrome.stop_unconfirmed")
							: t("ui.canvas.side.open_failed"),
				),
			);
		} finally {
			setAction(null);
		}
	}

	async function answer(send: () => Promise<AnswerOutcome>) {
		if (action || lock.held) return;
		setAction("answer");
		setError(null);
		try {
			const result = await send();
			if (result.status === "failed")
				setError(
					userFacingMessage(
						result.error,
						t("ui.chat.canonical.send_failure.generic"),
					),
				);
			if (result.status === "refused")
				setError(t("ui.chat.canonical.send_failure.gate_lock"));
			return result;
		} finally {
			setAction(null);
		}
	}
	async function answerOption(label: string, targetGate?: PendingDesktopGate) {
		const active = targetGate ?? gate;
		if (!active) return;
		setGateAnswer(null);
		// The press is the click: tracked like chat-page's answerWithOption and
		// reported once the answer's applied state is observed.
		const receiptToken = intentReceipts.beginAnswerPress(sessionId, active);
		const result = await answer(() =>
			answerGateOption(
				{
					sessionId,
					gate: active,
					epoch: view.ownerEpoch,
					label,
					lock,
					onProposalsAnswered,
				},
				(request) => {
					const reply = desktopResult(request);
					if (receiptToken !== null) {
						reply.then(
							(value) => intentReceipts.noteAnswerReply(receiptToken, value),
							() => {},
						);
					}
					return reply;
				},
			),
		);
		if (receiptToken !== null && result?.status !== "sent") {
			intentReceipts.abandon(receiptToken);
		}
		if (result?.status === "sent") {
			setGateAnswer({
				key: gateKeyOf(active),
				sending: false,
				refused: null,
				retryable: false,
				muted: false,
				keepInteractive: false,
			});
		}
		return result;
	}
	async function answerBatch(
		verdict: boolean,
		gates: readonly PendingDesktopGate[],
	) {
		if (action) return;
		const batchCapable = desktopFeatureEnabled(
			capabilities.data,
			"session_answer_batch",
		);
		await runApprovalBatchAnswer(
			{
				onProposalsAnswered,
				...(batchCapable
					? {
							sendBatch: (input: {
								sessionId: string;
								epoch: string;
								requestIds: string[];
								verdict: boolean;
							}) =>
								desktopResult({
									op: "sessions.answerBatch",
									sessionId: input.sessionId,
									epoch: input.epoch,
									requestIds: input.requestIds,
									approved: input.verdict,
								}),
						}
					: {}),
				gates,
				activeGateKey: gate ? gateKeyOf(gate) : null,
				sessionId,
				epoch: view.ownerEpoch,
				verdict,
				lock,
				fallbackErrorMessage: t("ui.chat.canonical.send_failure.generic"),
				getLiveEpoch: () => liveOwnerEpochRef.current,
				onStart: () => {
					setAction("answer");
					setError(null);
				},
				onFinish: () => setAction(null),
				setAnswerState: setGateAnswer,
				setBatchStatus,
				onSelectFailedGate: setApprovalCursor,
				onFallbackError: (refused) => setError(refused),
				onSent: () => host.input.current?.consumeApprovalAnswerDraft(),
			},
			(request) => desktopResult(request),
		);
	}
	function replyToAsk(taskId: string, answers: Record<string, string[]>) {
		return answer(() =>
			answerQueuedAsk({ taskId, answers, sessionId, lock }, (request) =>
				desktopResult(request),
			),
		);
	}
	const submit: MessageInputProps["onSendMessage"] = async (...args) => {
		const [content, attachments, , typed] = args;
		if (inputBusy || (!content.trim() && !attachments.length)) return false;
		setError(null);
		if (!gate) {
			if (!outbound.tryAcquire()) return false;
			try {
				return await host.send(...args);
			} finally {
				outbound.release();
			}
		}
		if (gateIsSecret(gate)) return false;
		let label = answerValue(gate, typed, content);
		if (gate.kind === "approval") {
			const verdict = approvalAnswerValue(typed ?? content);
			if (verdict === null) {
				setError(t("ui.chat.approval.reply_required"));
				return false;
			}
			label = APPROVAL_OPTIONS[verdict ? 0 : 1].label;
		}
		return (await answerOption(label))?.status === "sent";
	};
	const notice = error || sendFailure;
	return (
		<div
			data-side-session={sessionId}
			onKeyDown={(event) => {
				// Escape belongs to this pane even when idle. Never let an unclaimed
				// press fall through to the parent window's interrupt handler.
				if (
					event.key !== "Escape" ||
					event.defaultPrevented ||
					event.nativeEvent.isComposing ||
					isDictationActive()
				)
					return;
				event.preventDefault();
				if (expanded && openAsks.length) setExpanded(false);
				else if (event.target instanceof HTMLTextAreaElement && !gate)
					void act("stop");
			}}
			className="flex min-h-0 min-w-0 flex-1 flex-col"
		>
			<div className="flex min-w-0 shrink-0 items-center gap-1 px-3 py-2">
				<span
					className={cn(
						"min-w-0 flex-1 truncate text-ink-muted text-meta",
						USER_CONTENT_CLASS,
					)}
					title={parent}
				>
					{t("ui.canvas.side.parent", { name: parent })}
				</span>
				<Tooltip content={t("ui.canvas.side.branch")}>
					<Button
						variant="ghost"
						size="icon-sm"
						disabled={busy}
						aria-label={t("ui.canvas.side.branch")}
						onClick={() => void act("branch")}
					>
						<GitBranch aria-hidden="true" />
					</Button>
				</Tooltip>
				<Button
					variant="tonal"
					size="sm"
					className="max-w-[75%]"
					title={t("ui.canvas.side.promote")}
					disabled={busy}
					onClick={() => void act("promote")}
				>
					<Maximize2 aria-hidden="true" />
					<span className="truncate">{t("ui.canvas.side.promote")}</span>
				</Button>
			</div>
			{transcript.records.length === 0 &&
			!running &&
			!pending &&
			view.status === "live" ? (
				<SideEmptyState isSmallView={isSmallView} />
			) : (
				<div className="flex min-h-0 flex-1 flex-col overflow-hidden">
					<CanonicalTranscript
						providerLoginEnabled={providerLoginEnabled}
						frontend={view.frontend}
						conversationId={sessionId}
						transcript={transcript}
						undeliveredById={undeliveredById}
						gate={gate}
						waiting={running}
						starting={starting}
						startingAfterId={pending?.requestId}
						startingSince={pending?.submittedAt}
						stopping={action === "stop"}
						loadingOlder={view.loadingOlder}
						olderFailed={view.olderFailed}
						onLoadOlder={atCut ? async () => false : view.loadOlder}
						onLoadOlderOutcome={atCut ? undefined : view.loadOlderDetailed}
						onExpandSpan={view.expandSpan}
						onLoadAround={view.loadAround}
						containerRef={scrollContainerRef}
						onJumpToLatest={scrollToBottom}
						isSmallView={isSmallView}
						status={view.status}
						failure={view.failure}
						awaitingHydration={view.awaitingHydration}
						onReconnect={view.retry}
						attachmentScope={{ sessionId, childId: null }}
						sideConversation={sideConversationTarget}
					/>
				</div>
			)}
			{gate && (
				<div
					className={cn(
						CHAT_COLUMN_CONTAINER,
						CHAT_COLUMN_INSET,
						"flex min-h-0 max-h-[70%] w-full flex-col pt-2",
					)}
				>
					<QuestionDock
						className={CHAT_MEASURE}
						key={gate.kind === "approval" ? sessionId : gate.request_id}
						gate={gate}
						gates={gateQueue.gates}
						selectedRequestId={gate.request_id}
						onSelectRequestId={selectApprovalRequest}
						totalCount={gateQueue.total}
						truncated={gateQueue.truncated}
						sessionId={sessionId}
						answering={Boolean(action)}
						batchStatus={batchStatus}
						answer={answerForGateKey(gateAnswer, gateKeyOf(gate))}
						onBatchAnswer={(verdict, gates) => void answerBatch(verdict, gates)}
						onAnswer={async (label, targetGate) => {
							const active = targetGate ?? gate;
							const row = () =>
								useConversationInputStore.getState().inputByConversation[
									sessionId
								];
							const before = row();
							const result = await answerOption(label, active);
							if (
								active.kind === "approval" &&
								result?.status === "sent" &&
								row() === before
							)
								host.input.current?.consumeApprovalAnswerDraft();
						}}
						onAnswerSecret={(value) =>
							void answer(() =>
								answerGateSecret(
									{ sessionId, gate, epoch: view.ownerEpoch, value, lock },
									(request) => desktopResult(request),
								),
							)
						}
					/>
				</div>
			)}
			{!gate && openAsks.length > 0 && (
				<div
					className={cn(
						CHAT_COLUMN_CONTAINER,
						CHAT_COLUMN_INSET,
						"flex min-h-0 max-h-[50%] w-full flex-col pt-2",
					)}
				>
					<AskBar
						className={CHAT_MEASURE}
						focusIntent={focusIntent}
						sessionId={sessionId}
						openRows={openAsks}
						expanded={expanded}
						onSetExpanded={setExpanded}
						drafts={askDrafts}
						onDraftChange={(id, next) =>
							setAskDrafts((rows) => ({ ...rows, [id]: next }))
						}
						answering={Boolean(action)}
						onAnswer={replyToAsk}
						onDecline={(taskId) =>
							void answer(() =>
								declineQueuedAsk({ taskId, sessionId, lock }, (request) =>
									desktopResult(request),
								),
							)
						}
					/>
				</div>
			)}

			{/* Use the same dock and inset as the adjoining chat. This is a real
			    session, not a job in the root's subagent roster. */}
			<div className="shrink-0 min-w-0">
				<MessageInput
					ref={host.input}
					{...host.props}
					admissionSeamHonoured
					messages={EMPTY_MESSAGES}
					onComposerInput={() => setError(null)}
					sendError={notice ? { message: notice, retry: false } : undefined}
					scrollToBottom={scrollToBottom}
					shelfStart={
						isFarFromBottom && (
							<ScrollToBottomButton
								docked
								visible
								hasNewActivity={hasNewActivity}
								onClick={() => {
									container.current?.focus({ preventScroll: true });
									scrollToBottom();
								}}
							/>
						)
					}
					transcriptless
					paneHasSession
					isSmallView={isSmallView}
					placeholderOverride={t("ui.canvas.side.placeholder")}
					isHydrating={view.awaitingHydration}
					isLoading={inputBusy}
					awaitingReply={!gate && (starting || running)}
					awaitingAnswer={gate !== null}
					secretAnswer={gateIsSecret(gate)}
					secretAsk={
						secret
							? {
									key: secret.key,
									fillable: secret.questionId !== null,
									onOpen: (options) => {
										const focus = options?.focus !== false;
										setExpanded(true);
										setFocusIntent((last) => ({
											sessionId,
											askId: asks.head?.ask.ask_id,
											secret: true,
											focus,
											nonce: (last?.nonce ?? 0) + 1,
										}));
										return focus;
									},
									onFill: (value, key) =>
										fillSecretField(asks.head, key, value, replyToAsk),
								}
							: null
					}
					unavailable={view.missing}
					canonicalStop={
						canStop
							? {
									active: running,
									stopping: action === "stop",
									onStop: () => void act("stop"),
								}
							: undefined
					}
					onSendMessage={submit}
				/>
				{host.picker && <PickerOutlet context={host.picker} />}
			</div>
		</div>
	);
}
