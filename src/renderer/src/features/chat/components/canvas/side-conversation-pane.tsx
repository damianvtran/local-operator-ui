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
import { Button, Tooltip } from "@shared/components/ui";
import { useCanonicalSessionStream } from "@shared/hooks/use-canonical-session";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { useCanonicalSessionsStore } from "@shared/store/canonical-sessions-store";
import { type SideCanvasTab, useCanvasStore } from "@shared/store/canvas-store";
import { useConversationInputStore } from "@shared/store/conversation-input-store";
import { useUiPreferencesStore } from "@shared/store/ui-preferences-store";
import { ArrowUp, GitBranch, Maximize2, Square } from "lucide-react";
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
import { type AskDraft, askQueueView, effectiveGate } from "../../ask-queue";
import { CanonicalTranscript } from "../../canonical/canonical-transcript";
import { useCrossSessionVisibility } from "../../canonical/use-cross-session-hidden";
import { interruptTurn } from "../../interrupt-turn";
import { openConversation } from "../../open-conversation";
import {
	forgetSideAdmission,
	promoteSideConversation,
	sendSideMessage,
	sideRootIsCurrent,
	sideTranscript,
	startSideConversation,
	useSideAdmissions,
} from "../../side-conversations";
import { parseTranscriptDisplayMode } from "../../transcript-display-mode";
import { AskBar } from "../asks/ask-bar";
import { QuestionDock } from "../trace/question-dock";

const SIDE_COMMAND = /^\/(?:btw|bytheway)(?:\s+([\s\S]*))?$/i;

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
	return <SideSession rootId={rootId} tab={tab} />;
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
		displayMode: parseTranscriptDisplayMode(displayMode),
		hideCrossSession: visibility !== "visible",
	});
	// The primary chat owns the window's single presence lease. The child
	// needs its own stream and gates, never a second heartbeat or release.
	const container = useRef<HTMLDivElement>(null);
	const input = useRef<HTMLTextAreaElement>(null);
	const title = view.frontend?.conversation_title;
	const pending = useSideAdmissions((s) => s[sessionId]);
	const draft = useConversationInputStore(
		(s) => s.inputByConversation[sessionId]?.currentInput ?? "",
	);
	const setDraft = (value: string) =>
		useConversationInputStore.getState().setComposerText(sessionId, value);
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
	const { transcript, atCut, starting, confirmed } = useMemo(
		() => sideTranscript(view.transcript, tab, pending),
		[view.transcript, tab, pending],
	);
	useEffect(() => {
		if (confirmed && pending?.accepted)
			forgetSideAdmission(sessionId, pending.requestId);
	}, [sessionId, pending, confirmed]);
	const busy = Boolean(
		action || starting || (pending && !pending.accepted && !pending.error),
	);
	const gate = effectiveGate(view.frontend);
	// A gate has its own owner receipt and can precede the user echo.
	const inputBusy = gate ? Boolean(action) : busy;
	const running = Boolean(
		view.frontend?.streaming || view.heldFrontend?.streaming,
	);
	const [lock] = useState(createSendLock);
	const [askDrafts, setAskDrafts] = useState<Record<string, AskDraft>>({});
	const [expanded, setExpanded] = useState(true);
	const openAsks = useMemo(
		() => askQueueView(view.frontend).rows.filter((row) => row.canAnswer),
		[view.frontend],
	);
	useEffect(() => {
		// The initial fork title can still be the parent's. Keep the question
		// (or the side fallback) until this branch has its own name.
		if (title && title !== parent && title !== rootTitle)
			useCanvasStore.getState().updateCanvasTabTitle(rootId, tab.id, title);
	}, [rootId, tab.id, title, parent, rootTitle]);
	useEffect(() => {
		input.current?.focus({ preventScroll: true });
	}, []);

	async function act(kind: "branch" | "promote" | "stop", question = "") {
		if (busy) return;
		setAction(kind);
		setError(null);
		try {
			if (kind === "branch") {
				await startSideConversation(rootId, sessionId, question);
			} else if (kind === "promote") {
				await promoteSideConversation(rootId, tab);
				if (sideRootIsCurrent(rootId))
					await openConversation(navigate, sessionId);
			} else {
				await interruptTurn(sessionId, crypto.randomUUID());
			}
			return true;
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
			return false;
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
	async function submit() {
		if (inputBusy || !draft.trim()) return;
		setError(null);
		if (gate) {
			if (gateIsSecret(gate)) return;
			let label = answerValue(gate, draft, draft);
			if (gate.kind === "approval") {
				const verdict = approvalAnswerValue(draft);
				if (verdict === null) {
					setError(t("ui.chat.approval.reply_required"));
					return;
				}
				label = APPROVAL_OPTIONS[verdict ? 0 : 1].label;
			}
			const outcome = await answerOption(label);
			if (outcome?.status === "sent") setDraft("");
			return;
		}
		const branch = SIDE_COMMAND.exec(draft.trim());
		if (branch) {
			if (await act("branch", branch[1] ?? "")) setDraft("");
			return;
		}
		if (!running) await sendSideMessage(sessionId, draft);
	}

	const notice = error || (pending?.text === draft && pending.error);
	return (
		<div
			data-side-session={sessionId}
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
						transcript={transcript}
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
				<div className="flex min-h-0 max-h-[50%] flex-col px-3">
					<QuestionDock
						key={gate.request_id}
						gate={gate}
						sessionId={sessionId}
						answering={Boolean(action)}
						onAnswer={(label) => void answerOption(label)}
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
				<div className="flex min-h-0 max-h-[50%] flex-col px-3">
					<AskBar
						sessionId={sessionId}
						openRows={openAsks}
						expanded={expanded}
						onSetExpanded={setExpanded}
						drafts={askDrafts}
						onDraftChange={(id, next) =>
							setAskDrafts((rows) => ({ ...rows, [id]: next }))
						}
						answering={Boolean(action)}
						onAnswer={(taskId, answers) =>
							answer(() =>
								answerQueuedAsk(
									{ taskId, answers, sessionId, lock },
									(request) => desktopResult(request),
								),
							)
						}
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
			{notice && (
				<p role="alert" className="px-4 py-1 text-body-sm text-danger">
					{notice}
				</p>
			)}
			<div className="mx-3 mb-3 mt-2 flex shrink-0 items-end gap-2 rounded-xl bg-sunken p-2">
				<textarea
					ref={input}
					value={draft}
					rows={2}
					dir="auto"
					aria-label={t("ui.canvas.side.placeholder")}
					placeholder={t("ui.canvas.side.placeholder")}
					readOnly={Boolean(action) || gateIsSecret(gate)}
					className={cn(
						"field-sizing-content max-h-36 min-h-12 min-w-0 flex-1 resize-none bg-transparent px-2 py-1 text-body text-ink placeholder:text-ink-dim focus:outline-none forced-colors:focus:outline",
						USER_CONTENT_CLASS,
					)}
					onChange={(event) => {
						setDraft(event.currentTarget.value);
						setError(null);
					}}
					onKeyDown={(event) => {
						if (event.nativeEvent.isComposing) return;
						if (event.key === "Enter" && !event.shiftKey) {
							event.preventDefault();
							void submit();
						}
						if (event.key === "Escape" && running) {
							event.preventDefault();
							void act("stop");
						}
					}}
				/>
				{running && !gate ? (
					<Button
						variant="tonal"
						size="icon"
						disabled={busy}
						aria-label={t("ui.chat.composer.stop")}
						onClick={() => void act("stop")}
					>
						<Square aria-hidden="true" />
					</Button>
				) : (
					<Button
						variant="primary"
						size="icon"
						disabled={inputBusy || !draft.trim() || gateIsSecret(gate)}
						aria-label={t("ui.canvas.side.send")}
						onClick={() => void submit()}
					>
						<ArrowUp aria-hidden="true" />
					</Button>
				)}
			</div>
		</div>
	);
}
