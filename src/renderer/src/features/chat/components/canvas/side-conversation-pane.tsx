import { USER_CONTENT_CLASS } from "@shared/analytics/autocapture-privacy";
import {
	desktopResult,
	userFacingMessage,
} from "@shared/api/local-operator/desktop-api";
import {
	desktopFeatureEnabled,
	streamCapabilityFlags,
	useDesktopCapabilities,
} from "@shared/api/local-operator/desktop-hooks";
import {
	MessageInput,
	type MessageInputProps,
} from "@shared/components/composer";
import { Button, Tooltip } from "@shared/components/ui";
import { useCanonicalSessionStream } from "@shared/hooks/use-canonical-session";
import { useScrollToBottom } from "@shared/hooks/use-scroll-to-bottom";
import { isDictationActive } from "@shared/hooks/use-speech-to-text-manager";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { useCanonicalSessionsStore } from "@shared/store/canonical-sessions-store";
import { type SideCanvasTab, useCanvasStore } from "@shared/store/canvas-store";
import { useConversationInputStore } from "@shared/store/conversation-input-store";
import {
	type AskBarFocusIntent,
	useUiPreferencesStore,
} from "@shared/store/ui-preferences-store";
import { GitBranch, Maximize2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
	APPROVAL_OPTIONS,
	type AnswerOutcome,
	answerGateOption,
	answerGateSecret,
	answerQueuedAsk,
	answerValue,
	approvalAnswerValue,
	confirmQueuedAsk,
	createSendLock,
	declineQueuedAsk,
	gateIsSecret,
} from "../../ask-answer";
import {
	type AskDraft,
	askComposerHoldsSecret,
	askQueueView,
	askSecretField,
	effectiveGate,
	fillSecretField,
} from "../../ask-queue";
import {
	CanonicalTranscript,
	type UndeliveredTurn,
} from "../../canonical/canonical-transcript";
import { activityFingerprint } from "../../canonical/new-activity";
import { canonicalTranscriptTerminal } from "../../canonical/transcript-pane";
import { useCrossSessionVisibility } from "../../canonical/use-cross-session-hidden";
import {
	CHAT_COLUMN_CONTAINER,
	CHAT_COLUMN_INSET,
	CHAT_MEASURE,
} from "../../chat-measure";
import { interruptTurn, sessionInterruptEnabled } from "../../interrupt-turn";
import { openConversation } from "../../open-conversation";
import { PickerOutlet } from "../../pickers/picker-registry";
import {
	forgetFailedSideSend,
	forgetSideAdmission,
	promoteSideConversation,
	retrySideMessage,
	sideRootIsCurrent,
	sideTranscript,
	startSideConversation,
	takeSideFocus,
	useFailedSideSends,
	useSideAdmissions,
} from "../../side-conversations";
import { parseTranscriptDisplayMode } from "../../transcript-display-mode";
import { AskBar } from "../asks/ask-bar";
import { ScrollToBottomButton } from "../scroll-to-bottom-button";
import { QuestionDock } from "../trace/question-dock";
import { useSideComposer } from "./use-side-composer";

const EMPTY_MESSAGES: never[] = [];

export function SideConversationPane({
	rootId,
	tab,
}: { rootId: string; tab: SideCanvasTab }) {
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
	return <SideSession key={tab.sessionId} rootId={rootId} tab={tab} />;
}

function SideSession({ rootId, tab }: { rootId: string; tab: SideCanvasTab }) {
	const { sessionId } = tab;
	const navigate = useNavigate();
	const capabilities = useDesktopCapabilities();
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
	const pending = useSideAdmissions((s) => s[sessionId]);
	const failures = useFailedSideSends((s) => s[sessionId]);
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
	const parentTitle = useCanonicalSessionsStore(
		(s) => s.sessionsById[tab.parentId]?.title,
	);
	const rootTitle = useCanonicalSessionsStore(
		(s) => s.sessionsById[rootId]?.title,
	);
	const parentTab = useCanvasStore((s) =>
		s.conversations[rootId]?.tabs.find(
			(item) => item.kind === "side" && item.sessionId === tab.parentId,
		),
	);
	const parent =
		parentTitle ||
		(parentTab?.kind === "side" && parentTab.title) ||
		tab.parentId;
	const [action, setAction] = useState<
		"branch" | "promote" | "stop" | "answer" | null
	>(null);
	const [error, setError] = useState<string | null>(null);
	const { transcript, atCut, starting, confirmed, delivered } = useMemo(
		() => sideTranscript(view.transcript, tab, pending, failures),
		[view.transcript, tab, pending, failures],
	);
	useEffect(() => {
		if (confirmed && pending?.accepted)
			forgetSideAdmission(sessionId, pending.requestId);
		for (const id of delivered) {
			forgetFailedSideSend(sessionId, id);
			forgetSideAdmission(sessionId, id);
		}
	}, [sessionId, pending, confirmed, delivered]);
	const busy = Boolean(
		action || starting || (pending && !pending.accepted && !pending.error),
	);
	const gate = effectiveGate(view.frontend);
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
	const { isFarFromBottom, hasNewActivity, scrollToBottom } = useScrollToBottom(
		container,
		{ contentKey: sessionId, activity },
	);
	const [lock] = useState(createSendLock);
	// Gate replies carry their own receipt and may be due before the POST
	// returns. Only serialize another message behind attachment admission.
	const [outbound] = useState(createSendLock);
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
	function answerOption(label: string) {
		if (!gate) return;
		return answer(() =>
			answerGateOption(
				{ sessionId, gate, epoch: view.ownerEpoch, label, lock },
				(request) => desktopResult(request),
			),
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
	const undelivered = new Map<string, UndeliveredTurn>();
	for (const failed of failures ?? []) {
		const { requestId } = failed;
		if (delivered.includes(requestId)) continue;
		undelivered.set(requestId, {
			recordId: requestId,
			message: failed.error,
			retryDisabled: Boolean(busy || gate || view.awaitingHydration),
			onSendAgain: () => {
				if (busy || gate || view.awaitingHydration || !outbound.tryAcquire())
					return;
				setError(null);
				void retrySideMessage(sessionId, requestId).finally(outbound.release);
			},
		});
	}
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
				<div className="flex min-h-0 flex-1 flex-col items-start justify-center gap-2 overflow-auto px-6 py-4">
					<h3 className="text-body font-medium text-ink">
						{t("ui.canvas.side.title")}
					</h3>
					<p className="text-body-sm text-ink-muted">
						{t("ui.canvas.side.hint")}
					</p>
				</div>
			) : (
				<div className="flex min-h-0 flex-1 flex-col overflow-hidden">
					<CanonicalTranscript
						frontend={view.frontend}
						conversationId={sessionId}
						transcript={transcript}
						undeliveredById={undelivered}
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
						containerRef={container}
						isSmallView
						status={view.status}
						failure={view.failure}
						awaitingHydration={view.awaitingHydration}
						onReconnect={view.retry}
						attachmentScope={{ sessionId, childId: null }}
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
						key={gate.request_id}
						gate={gate}
						sessionId={sessionId}
						answering={Boolean(action)}
						onAnswer={async (label) => {
							const row = () =>
								useConversationInputStore.getState().inputByConversation[
									sessionId
								];
							const before = row();
							const result = await answerOption(label);
							if (
								gate.kind === "approval" &&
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
						onConfirm={(taskId, answers, revise) =>
							void answer(() =>
								confirmQueuedAsk(
									{ taskId, answers, revise, sessionId, lock },
									(request) => desktopResult(request),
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
