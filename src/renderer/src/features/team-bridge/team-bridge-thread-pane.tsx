import { TeamBridgeApi } from "@shared/api/local-operator/team-bridge-api";
import { Spinner } from "@shared/components/common/spinner";
import { Button } from "@shared/components/ui/button";
import { ScrollArea } from "@shared/components/ui/scroll-area";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { composeRefs } from "@shared/lib/compose-refs";
import { joinTranscript } from "@shared/lib/join-transcript";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ArrowUp, Clock } from "lucide-react";
import {
	memo,
	useCallback,
	useEffect,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import type { MutableRefObject, RefObject } from "react";
import type {
	TeamBridgeAttachmentCapability,
	TeamBridgeFilesCapability,
	TeamBridgeMessage,
	TeamBridgeVaultItemRef,
} from "../../../../shared/team-bridge-contract";
import { MentionField, MentionNotice, useComposerMentions } from "./mentions";
import { clearStagedMentions, stagedMentions } from "./mentions/mention-outbox";
import { teamBridgeArrivalStreamKey } from "./team-bridge-arrival-model";
import {
	TeamBridgeAttachButton,
	TeamBridgeAttachmentStrip,
	attachmentPasteHandlers,
} from "./team-bridge-attachments";
import {
	type DraftAttachment,
	isAttachmentNotFound,
} from "./team-bridge-attachments-model";
import {
	TeamBridgeDictationFailure,
	TeamBridgeMicrophone,
	type TeamBridgeRecordingProbe,
	TeamBridgeRecordingStrip,
} from "./team-bridge-dictation-controls";
import { TeamBridgeFilesStrip } from "./team-bridge-files-strip";
import { TeamBridgeHeldAttempt } from "./team-bridge-held-attempt";
import {
	type TeamBridgeMessageEditContext,
	TeamBridgeMessageList,
} from "./team-bridge-message-list";
import { useBridgeOwner } from "./team-bridge-owner";
import { TeamBridgeScheduleDialog } from "./team-bridge-scheduled";
import { canResetScheduleAttempt } from "./team-bridge-scheduling";
import { TEAM_BRIDGE_THREADS_SHIPPED_IN_THIS_BUILD } from "./team-bridge-thread-gate";
import {
	type ThreadTarget,
	loadThreadPage,
	observeDisplayedThreadReplies,
} from "./team-bridge-thread-read";
import { TeamBridgeThreadReader } from "./team-bridge-thread-reader";
import { TeamBridgeTypingLine } from "./team-bridge-typing-line";
import { useStickToBottom } from "./use-stick-to-bottom";
import { teamBridgeKeys, useMarkTeamBridgeThreadRead } from "./use-team-bridge";
import { useTeamBridgeAttachments } from "./use-team-bridge-attachments";
import { useTeamBridgeDictation } from "./use-team-bridge-dictation";
import { useTeamBridgeFiles } from "./use-team-bridge-files";
import {
	type TypingTarget,
	useTeamBridgeTypingEmitter,
} from "./use-team-bridge-typing-emitter";
import {
	type ReplyWindowMode,
	THREAD_WINDOW_PAGES,
	replyPageOutsideViewport,
	showOlderPageFailure,
	threadReadRetry,
	threadReadRetryDelay,
	useThreadReplyWindow,
} from "./use-thread-reply-window";
import {
	TeamBridgeVaultSharePicker,
	TeamBridgeVaultStrip,
	useTeamBridgeVaultItems,
} from "./vault";

type ReplySchedule = {
	draft: string;
	clientRef: string;
	sendAt: string;
	attachmentIds: string[];
};

// The page owns only unresolved creates, never ordinary reply drafts or
// image bytes. A reopened pane joins the original request without posting.
type ScheduleRecovery = {
	attempt: ReplySchedule;
	attachments: DraftAttachment[];
	pending?: Promise<unknown>;
	retry: boolean;
};
export type ThreadScheduleAttempts = Map<string, ScheduleRecovery>;

function scheduleMayReset(entry: ScheduleRecovery, error: unknown) {
	return canResetScheduleAttempt(
		entry.retry ? entry.attempt.sendAt : undefined,
		(error as { status?: number | null })?.status,
	);
}

export type ThreadPaneProps = {
	root: TeamBridgeMessage | null;
	replies: readonly TeamBridgeMessage[];
	state: "loading" | "error" | "ready";
	/* Null = nobody names this sender (directory loading/failed, a member who
	   left, the legacy "Member" label); the list renders it as unknown. */
	labelFor: (sender: TeamBridgeMessage["sender"]) => string | null;
	profileFor?: React.ComponentProps<typeof TeamBridgeMessageList>["profileFor"];
	canMessagePerson?: React.ComponentProps<
		typeof TeamBridgeMessageList
	>["canMessagePerson"];
	onMessagePerson?: React.ComponentProps<
		typeof TeamBridgeMessageList
	>["onMessagePerson"];
	onClose: () => void;
	onRetry: () => void;
	onSend: (
		body: string,
		clientRef: string,
		attachmentIds?: readonly string[],
		files?: readonly string[],
		vaultItems?: readonly TeamBridgeVaultItemRef[],
	) => Promise<unknown>;
	onSchedule?: (attempt: ReplySchedule) => Promise<unknown>;
	scheduleCurrent?: () => boolean;
	scheduleScope?: {
		attempts: ThreadScheduleAttempts;
		key: string;
		current: () => boolean;
	};
	recordingProbe?: TeamBridgeRecordingProbe;
	readOnly?: boolean;
	/** External channels accept ordinary replies, but the hub refuses Vault refs. */
	external?: boolean;
	/*
	 * Images in a reply: the SAME staging hook and chips as the channel
	 * composer (one lifecycle, not two). The thread always has a conversation,
	 * so uploads go straight to it; the reply draft is in-memory like its text.
	 */
	tenantId?: string;
	conversationId?: string;
	accountId?: string;
	attachmentCapability?: TeamBridgeAttachmentCapability | null;
	filesCapability?: TeamBridgeFilesCapability | null;
	focusId?: string;
	canSeek?: boolean;
	hasMore?: boolean;
	loadingMore?: boolean;
	onMore?: () => void;
	onRead?: (seq: number) => Promise<unknown>;
	/*
	 * Lets the pane's rows carry the message toolbar's react and more. There is
	 * deliberately no `onReply`: threads are one level deep, so a reply (and
	 * the root, which this pane already is the thread of) never offers
	 * reply-in-thread.
	 */
	reactionContext?: { accountId: string; tenantId: string; disabled?: boolean };
	/** The author's inline edit, under the timeline's rule (root and replies). */
	editContext?: TeamBridgeMessageEditContext;
	/** Story/capture seed only: show the rows' toolbars without hover. */
	forceToolbar?: boolean;
	olderError?: boolean;
	windowMode?: ReplyWindowMode;
	latestPageAvailable?: boolean;
	onLatest?: () => void;
	scrollHostRef?: RefObject<HTMLDivElement>;
	pinnedGetterRef?: MutableRefObject<(() => boolean) | null>;
	/**
	 * Where this pane's typing is reported (`team_bridge_typing`); `null` or
	 * absent sends nothing. Built by the mount from its own target, so the hint
	 * is scoped to this thread exactly like the reply it precedes.
	 */
	typingTarget?: TypingTarget | null;
	/**
	 * This thread's root id when the typing capability is on: mounts the
	 * indicator line under the composer, scoped to this thread. Absent, no line
	 * and no reserved space, as before the feature.
	 */
	typingLineRootId?: string | null;
};

/**
 * May the forward-pagination hold lift?
 *
 * A forward page is history the reader asked for, so the replies list must not
 * animate it - but the hold may only last as long as the read does. It lifts as
 * soon as the read's own in-flight state has come back (`sawInFlight`), or when
 * the page arrived without one (`grew`), which is what a cached or instantly
 * resolved page looks like. What it must NOT do is wait for a page that never
 * comes: a failed or empty read clears it exactly like a full one.
 */
export function pagingSettled({
	loadingMore,
	sawInFlight,
	grew,
}: {
	loadingMore: boolean;
	sawInFlight: boolean;
	grew: boolean;
}): boolean {
	if (loadingMore) return false;
	return sawInFlight || grew;
}

/**
 * THE HOLD, AT THE VIEW'S FRONT DOOR (a hook-safe wrapper: no hook runs on the
 * closed path, so no story or rig can mount the unsafe body by importing this
 * component directly). The full rationale is in `team-bridge-thread-gate.ts`.
 */
export function TeamBridgeThreadPaneView(props: ThreadPaneProps) {
	if (!TEAM_BRIDGE_THREADS_SHIPPED_IN_THIS_BUILD) return null;
	return <TeamBridgeThreadPaneBody {...props} />;
}

/** A sibling surface, not a dialog: the channel stays visible beside its thread.
 * The ground step is the separator (no panel border). Its own composer retains
 * a refused draft and reuses the idempotency key when that same draft is retried.
 */
function TeamBridgeThreadPaneBody({
	root,
	replies,
	state,
	labelFor,
	profileFor,
	canMessagePerson,
	onMessagePerson,
	onClose,
	onRetry,
	onSend,
	onSchedule,
	scheduleCurrent,
	scheduleScope,
	recordingProbe,
	readOnly = false,
	external = false,
	focusId,
	canSeek,
	hasMore = false,
	loadingMore = false,
	onMore,
	onRead,
	reactionContext,
	editContext,
	forceToolbar,
	tenantId,
	conversationId,
	accountId,
	attachmentCapability = null,
	filesCapability = null,
	windowMode,
	olderError = false,
	latestPageAvailable = true,
	onLatest,
	scrollHostRef,
	pinnedGetterRef,
	typingTarget = null,
	typingLineRootId = null,
}: ThreadPaneProps) {
	useI18nLocale();
	/*
	 * A FORWARD PAGE IS RESTORED HISTORY, NOT LIVE TRAFFIC, and the hold that
	 * says so must release on EVERY outcome (review round 1, M2). It used to
	 * clear only when `replies.length` changed, so a failed or empty next page
	 * left it stuck on and every later live reply in that thread stayed still -
	 * silently. The rule is `pagingSettled`, which releases when the read's own
	 * in-flight state has come back, or when the page arrived without one; it is
	 * safe to lift because the list OBSERVES a page even while it may not animate
	 * it, so those ids are already known by then and cannot animate after all.
	 */
	const [paging, setPaging] = useState(false);
	const sawInFlight = useRef(false);
	const pageStart = useRef(replies.length);
	if (loadingMore) sawInFlight.current = true;
	useLayoutEffect(() => {
		if (!paging) return;
		if (
			!pagingSettled({
				loadingMore,
				sawInFlight: sawInFlight.current,
				grew: replies.length !== pageStart.current,
			})
		)
			return;
		sawInFlight.current = false;
		setPaging(false);
	}, [paging, loadingMore, replies.length]);
	// Backstop: a request whose read never reports at all must not hold forever.
	useEffect(() => {
		if (!paging) return;
		const timer = setTimeout(() => setPaging(false), 10_000);
		return () => clearTimeout(timer);
	}, [paging]);
	const pane = useRef<HTMLElement>(null);
	useEffect(() => {
		if (!pane.current || state !== "ready" || !onRead) return;
		return observeDisplayedThreadReplies(pane.current, replies, onRead);
	}, [replies, state, onRead]);
	const replyIds = useMemo(() => replies.map((row) => row.id), [replies]);
	const rootMessages = useMemo(() => (root ? [root] : null), [root]);
	const threadRootForReplies = useMemo(
		() =>
			conversationId && root?.conversation_id !== conversationId ? null : root,
		[conversationId, root],
	);
	// Same stick-to-bottom as the channel timeline (F9): opens at the newest
	// reply and follows new ones only while the reader is at the bottom.
	const scroll = useStickToBottom({
		resetKey: `${tenantId ?? ""}:${conversationId ?? ""}:${root?.id ?? ""}:${state}`,
		contentKey: `${replies.length}:${replies.at(-1)?.id ?? ""}`,
		preserveAnchor: windowMode !== undefined,
		rowIds: replyIds,
		rowSelector: windowMode
			? "[data-thread-replies] [data-message-id]"
			: "[data-message-id]",
		liveEdgeAvailable: windowMode ? latestPageAvailable : true,
	});
	useLayoutEffect(() => {
		if (!pinnedGetterRef) return;
		pinnedGetterRef.current = scroll.isPinned;
		return () => {
			if (pinnedGetterRef.current === scroll.isPinned)
				pinnedGetterRef.current = null;
		};
	}, [pinnedGetterRef, scroll.isPinned]);
	// The same message highlight as the timeline. A link to an older reply
	// may spend one bounded reader window, never an unbounded history walk.
	// Once landed, polls and later arrivals must not take the reader back.
	const landed = useRef<string>();
	const missingTarget =
		focusId && root?.id !== focusId && !replyIds.includes(focusId);
	useLayoutEffect(() => {
		if (!focusId || state !== "ready" || landed.current === focusId) return;
		const row = Array.from(
			scroll.rootRef.current?.querySelectorAll<HTMLElement>(
				"[data-message-id]",
			) ?? [],
		).find((item) => item.dataset.messageId === focusId);
		if (row) {
			landed.current = focusId;
			scroll.hold();
			row.scrollIntoView?.({ block: "center" });
		} else if (
			missingTarget &&
			canSeek &&
			hasMore &&
			!loadingMore &&
			!olderError
		) {
			scroll.hold();
			onMore?.();
		}
	}, [
		focusId,
		missingTarget,
		state,
		scroll.rootRef,
		scroll.hold,
		canSeek,
		hasMore,
		loadingMore,
		olderError,
		onMore,
	]);
	const combinedScrollRef = useMemo(
		() => composeRefs(scroll.rootRef, scrollHostRef),
		[scroll.rootRef, scrollHostRef],
	);
	/* CAN THIS PANE ACTUALLY SEND? An empty state must not INVITE a reply that has
	 * nowhere to go (design round 1, D3). Only `readOnly` can answer no here: the
	 * render below dispatches `loading` and `error` before it ever reaches the
	 * empty branch, so `state` is already `ready` at this use site, and carrying
	 * it as a term would advertise a case the branch order owns (code round 2,
	 * F2). With no invitation to make, the empty state renders nothing: the
	 * read-only note in the composer slot is the sentence that explains the pane,
	 * and minting a second "No replies yet." variant would owe a translation
	 * round in seven locales to say what that note already says. */
	const canStartThread = !readOnly;
	return (
		<TeamBridgeThreadReader onClose={onClose} paneRef={pane}>
			{missingTarget &&
				state === "ready" &&
				!loadingMore &&
				!olderError &&
				(!hasMore || !canSeek) && (
					<output
						data-thread-target-missing=""
						className="px-5 py-2 text-meta text-ink-muted"
					>
						{t("ui.teamBridge.schedule.edit_body")} ·{" "}
						{t("ui.common.forms.searchable_select.no_matches")}
					</output>
				)}
			{windowMode === "legacy" && (
				<p className="px-5 py-2 text-meta text-ink-dim">
					{t("ui.teamBridge.replies.legacy_window")}
				</p>
			)}
			{windowMode === "desc" && !latestPageAvailable && (
				<Button variant="ghost" size="sm" onClick={onLatest}>
					{t("ui.ownerAudit.refresh")}
				</Button>
			)}
			{windowMode === "desc" &&
				latestPageAvailable &&
				scroll.newMessages > 0 && (
					<Button variant="ghost" size="sm" onClick={scroll.pin}>
						{t("ui.teamBridge.notify.count", { count: scroll.newMessages })}
					</Button>
				)}
			{/* Radix wraps the content in `display: table; min-width: 100%`, which
			    grows to the widest row's min-content: one wide table or code line
			    and every reply's hover ground and toolbar would run past the pane.
			    A block wrapper is the viewport's width, as the page timeline's is. */}
			<ScrollArea
				ref={combinedScrollRef}
				className="min-h-0 flex-1 [&_[data-radix-scroll-area-viewport]>div]:block!"
			>
				{root && rootMessages && (
					<TeamBridgeMessageList
						messages={rootMessages}
						highlightId={focusId}
						external={external}
						/* Give the root its own stream so closing the thread can't
						   suspend timeline arrivals. The single root never animates. */
						arrivalKey={`${teamBridgeArrivalStreamKey(tenantId, root.conversation_id)}/root`}
						arrivalsEnabled={false}
						labelFor={labelFor}
						profileFor={profileFor}
						canMessagePerson={canMessagePerson}
						onMessagePerson={onMessagePerson}
						tenantId={tenantId}
						accountId={accountId}
						density="compact"
						reactionContext={reactionContext}
						editContext={editContext}
						forceToolbar={forceToolbar}
					/>
				)}
				{/* Pending/error pages cannot assert an empty count from an empty array.
				    A ZERO IS NOT A COUNT: printing "0 replies" directly above "No
				    replies yet" states one fact twice (design round 1, D2), so the
				    line appears only when there is something to count. */}
				{(state === "ready" || root?.reply_count !== undefined) &&
					(root?.reply_count ?? replies.length) > 0 && (
						<div className="px-5 py-3 text-meta text-ink-dim">
							{t("ui.teamBridge.replies.count", {
								count: root?.reply_count ?? replies.length,
							})}
						</div>
					)}
				{olderError && (
					<div role="alert" className="px-5 py-2 text-meta text-ink-muted">
						<p>{t("ui.teamBridge.thread.error")}</p>
						<Button
							variant="ghost"
							size="sm"
							onClick={() => {
								scroll.hold();
								onMore?.();
							}}
						>
							{t("ui.teamBridge.list.retry")}
						</Button>
					</div>
				)}
				{windowMode === "desc" && state === "ready" && hasMore && (
					<Button
						variant="ghost"
						size="sm"
						disabled={loadingMore}
						onClick={() => {
							scroll.hold();
							onMore?.();
						}}
						className="mx-5 my-2"
					>
						{t("ui.teamBridge.replies.more")}
					</Button>
				)}
				<div data-thread-replies>
					{state === "loading" ? (
						<div className="flex justify-center py-8">
							<Spinner size="sm" label={t("ui.teamBridge.thread.loading")} />
						</div>
					) : state === "error" ? (
						<div role="alert" className="px-5 py-6 text-body-sm text-ink-muted">
							<p>{t("ui.teamBridge.thread.error")}</p>
							<Button variant="ghost" size="sm" onClick={onRetry}>
								{t("ui.teamBridge.list.retry")}
							</Button>
						</div>
					) : replies.length === 0 ? (
						canStartThread ? (
							<p className="px-5 py-6 text-body-sm text-ink-muted">
								{t("ui.teamBridge.replies.empty")}
							</p>
						) : null
					) : (
						<TeamBridgeMessageList
							messages={replies}
							highlightId={focusId}
							external={external}
							threadRoot={threadRootForReplies}
							arrivalKey={teamBridgeArrivalStreamKey(
								tenantId,
								conversationId,
								root?.id,
							)}
							arrivalsEnabled={!paging}
							accountId={accountId}
							labelFor={labelFor}
							profileFor={profileFor}
							canMessagePerson={canMessagePerson}
							onMessagePerson={onMessagePerson}
							tenantId={tenantId}
							density="compact"
							reactionContext={reactionContext}
							editContext={editContext}
							forceToolbar={forceToolbar}
						/>
					)}
				</div>
				{windowMode !== "desc" && hasMore && (
					<Button
						variant="ghost"
						size="sm"
						disabled={loadingMore}
						onClick={() => {
							// Read the loaded page from here, not from its end (r8 m2).
							setPaging(true);
							pageStart.current = replies.length;
							scroll.hold();
							onMore?.();
						}}
						className="mx-5 my-2"
					>
						{t("ui.teamBridge.replies.more")}
					</Button>
				)}
			</ScrollArea>
			<TeamBridgeThreadComposer
				paneRef={pane}
				onSendPin={scroll.pin}
				state={state}
				readOnly={readOnly}
				external={external}
				rootId={root?.id}
				tenantId={tenantId}
				conversationId={conversationId}
				accountId={accountId}
				attachmentCapability={attachmentCapability}
				filesCapability={filesCapability}
				recordingProbe={recordingProbe}
				onSend={onSend}
				onSchedule={onSchedule}
				scheduleCurrent={scheduleCurrent}
				scheduleScope={scheduleScope}
				typingTarget={typingTarget}
				typingLineRootId={typingLineRootId}
			/>
		</TeamBridgeThreadReader>
	);
}

type ThreadComposerProps = {
	paneRef: RefObject<HTMLElement | null>;
	onSendPin: () => void;
	state: ThreadPaneProps["state"];
	readOnly: boolean;
	external: boolean;
	rootId: string | undefined;
	tenantId?: string;
	conversationId?: string;
	accountId?: string;
	attachmentCapability: TeamBridgeAttachmentCapability | null;
	filesCapability: TeamBridgeFilesCapability | null;
	recordingProbe?: TeamBridgeRecordingProbe;
	onSend: ThreadPaneProps["onSend"];
	onSchedule?: ThreadPaneProps["onSchedule"];
	scheduleCurrent?: ThreadPaneProps["scheduleCurrent"];
	scheduleScope?: ThreadPaneProps["scheduleScope"];
	typingTarget: TypingTarget | null;
	typingLineRootId: string | null;
};

/**
 * Isolated thread reply composer: owns all draft, mention, attachment,
 * dictation, and schedule-dialog state so typing, recording, or opening the
 * Schedule dialog never re-renders the thread's root or reply message lists.
 */
const TeamBridgeThreadComposer = memo(function TeamBridgeThreadComposer({
	paneRef,
	onSendPin,
	state,
	readOnly,
	external,
	rootId,
	tenantId,
	conversationId,
	accountId,
	attachmentCapability,
	filesCapability,
	recordingProbe,
	onSend,
	onSchedule,
	scheduleCurrent,
	scheduleScope,
	typingTarget,
	typingLineRootId,
}: ThreadComposerProps) {
	useI18nLocale();
	// The pane is keyed by the entire destination, including the author. Look
	// up recovery once per mount even if the root row is still loading.
	const [restored] = useState(() =>
		scheduleScope?.attempts.get(scheduleScope.key),
	);
	const [draft, setDraft] = useState(restored?.attempt.draft ?? "");
	/* Typing indicators: fed only by the field's own change events; `draft` is
	   read to stop when a send or a clear empties the box. */
	const typing = useTeamBridgeTypingEmitter(typingTarget, draft);
	// @-mentions (mentions/): inert unless the page provides a mention source.
	const replyField = useRef<HTMLTextAreaElement>(null);
	const mentions = useComposerMentions({
		draftKey: `thread|${conversationId ?? ""}|${rootId ?? ""}`,
		text: draft,
		setText: setDraft,
		fieldRef: replyField,
	});
	const [sending, setSending] = useState(false);
	const [scheduling, setScheduling] = useState(Boolean(restored?.pending));
	const [scheduleOpen, setScheduleOpen] = useState(false);
	const [scheduleResult, setScheduleResult] = useState<
		"success" | "failed" | null
	>(null);
	const [held, setHeld] = useState<ReplySchedule | null>(
		restored?.attempt ?? null,
	);
	const clock = useRef<HTMLButtonElement>(null);
	const reasonId = useId();
	const hintId = useId();
	const retryOwnedFocus = useRef(false);
	// A successful Retry retires its own button without closing a dialog.
	// Don't reclaim the keyboard after a deliberate focus handoff or remount.
	useLayoutEffect(() => {
		if (scheduling || !retryOwnedFocus.current) return;
		retryOwnedFocus.current = false;
		if (!held && document.activeElement === document.body)
			replyField.current?.focus({ preventScroll: true });
	}, [held, scheduling]);
	const writable = !readOnly && state === "ready";
	const blocked = !writable || sending || scheduling || held !== null;
	const dictation = useTeamBridgeDictation({
		id: useId(),
		thread: true,
		fieldRef: replyField,
		canRecord:
			!blocked && !scheduleOpen && Boolean(recordingProbe?.canUseRadientSpeech),
		onTranscript: (text) => {
			setDraft((current) => joinTranscript(current, text));
			setScheduleResult(null);
		},
	});
	useEffect(() => {
		if (!writable || !onSchedule) setScheduleOpen(false);
	}, [writable, onSchedule]);
	const [failed, setFailed] = useState(false);
	const [imagesBlocked, setImagesBlocked] = useState(false);
	const files = useTeamBridgeFiles({
		scopeKey: `${rootId ?? ""}`,
		accountId,
		tenantId,
		conversationId,
		capability: filesCapability,
	});
	const vaultItems = useTeamBridgeVaultItems({
		enabled: !external,
		scopeKey: `${rootId ?? ""}`,
		accountId,
		tenantId,
		conversationId,
	});
	const images = useTeamBridgeAttachments({
		scopeKey:
			scheduleScope?.key ??
			`${tenantId ?? ""}|${conversationId ?? ""}|${rootId ?? ""}`,
		accountId,
		tenantId,
		conversationId: conversationId ?? null,
		capability: conversationId && tenantId ? attachmentCapability : null,
		persisted: restored?.attempt === held ? restored.attachments : undefined,
	});
	const pending = useRef<{
		body: string;
		images: string;
		clientRef: string;
	} | null>(null);
	const lock = useRef(false);
	const hasContent =
		Boolean(draft.trim()) ||
		images.count > 0 ||
		files.chips.length > 0 ||
		vaultItems.count > 0;
	// Files and Vault have no representation on scheduled rows. Images do,
	// but only after *every* chip is uploaded into this conversation.
	const refusal =
		files.chips.length > 0
			? t("ui.teamBridge.files.no_schedule")
			: vaultItems.count > 0
				? t("ui.teamBridge.vault.staged.no_schedule")
				: undefined;
	const canSchedule =
		!blocked &&
		!dictation.busy &&
		!refusal &&
		hasContent &&
		!images.busy &&
		!images.blocked &&
		!images.held &&
		!files.busy &&
		!files.blocked;
	// The creating pane settles the page entry even after unmount. A pane
	// reopened mid-flight observes the same promise and only updates its own UI.
	const settleSchedule = (
		entry: ScheduleRecovery,
		result: { ok: true } | { ok: false; error: unknown },
	) => {
		const { attempt } = entry;
		setScheduling(false);
		if (result.ok) {
			pending.current = null;
			images.clearSent(attempt.attachmentIds);
			setDraft((current) => (current === attempt.draft ? "" : current));
			setHeld(null);
			setScheduleResult("success");
			return;
		}
		if (scheduleMayReset(entry, result.error)) {
			setHeld(null);
			if (attempt.attachmentIds.length && isAttachmentNotFound(result.error)) {
				images.markExpired(attempt.attachmentIds);
				setScheduleOpen(false);
			}
		} else {
			setHeld(attempt);
			setScheduleOpen(false);
		}
		setScheduleResult("failed");
	};
	const settleRef = useRef(settleSchedule);
	settleRef.current = settleSchedule;
	useEffect(() => {
		if (!restored?.pending) return;
		let active = true;
		void restored.pending.then(
			() => {
				if (active) settleRef.current(restored, { ok: true });
			},
			(error) => {
				if (active) settleRef.current(restored, { ok: false, error });
			},
		);
		return () => {
			active = false;
		};
	}, [restored]);

	const schedule = async (sendAt: string) => {
		if (
			!onSchedule ||
			(scheduleCurrent && !scheduleCurrent()) ||
			(scheduleScope &&
				(!scheduleScope.current() ||
					(scheduleScope.attempts.get(scheduleScope.key)?.attempt ?? null) !==
						held)) ||
			!writable ||
			lock.current ||
			dictation.busy ||
			sending ||
			scheduling ||
			(held ? held.sendAt !== sendAt : !canSchedule)
		)
			throw new Error("schedule unavailable");
		const attempt = held ?? {
			draft,
			sendAt,
			clientRef: crypto.randomUUID(),
			attachmentIds: images.readyIds(),
		};
		if (!held && attempt.attachmentIds.length !== images.count)
			throw new Error("images not ready");
		// Share the immediate send's press-time lock. A lost response must never
		// fall back to sending now, or silently mint a second delivery intent.
		lock.current = true;
		retryOwnedFocus.current = Boolean(
			held && paneRef.current?.contains(document.activeElement),
		);
		setScheduling(true);
		setScheduleResult(null);
		setFailed(false);
		typing.onSendStart();
		const entry: ScheduleRecovery = {
			attempt,
			retry: Boolean(held),
			attachments: images.chips.flatMap((chip) =>
				chip.attachment ? [chip.attachment] : [],
			),
		};
		try {
			scheduleScope?.attempts.set(scheduleScope.key, entry);
			entry.pending = onSchedule(attempt);
			await entry.pending;
			if (scheduleScope?.attempts.get(scheduleScope.key) === entry)
				scheduleScope.attempts.delete(scheduleScope.key);
			settleSchedule(entry, { ok: true });
		} catch (error) {
			// A later refusal says nothing about an earlier ambiguous write.
			// Never resurrect revoked work or overwrite a newer attempt.
			if (scheduleScope?.attempts.get(scheduleScope.key) === entry) {
				if (scheduleMayReset(entry, error))
					scheduleScope.attempts.delete(scheduleScope.key);
				else
					scheduleScope.attempts.set(scheduleScope.key, {
						...entry,
						pending: undefined,
					});
			}
			settleSchedule(entry, { ok: false, error });
			throw error;
		} finally {
			typing.onSendEnd();
			lock.current = false;
		}
	};
	const submit = async () => {
		const body = draft.trim();
		if (images.blocked || files.blocked) {
			setImagesBlocked(true);
			return;
		}
		if (
			!hasContent ||
			images.busy ||
			files.busy ||
			lock.current ||
			blocked ||
			scheduleOpen ||
			dictation.busy
		)
			return;
		const ids = images.readyIds();
		// A drop while this send awaits its response belongs to the NEXT draft.
		// Retire the press-time keys only, like the channel composer; clearing
		// the live queue would discard files that this request never bound.
		const fileKeys = files.chips.map((chip) => chip.key);
		const vaultReceipt = vaultItems.captureSend();
		// The idempotency key is reused only for the SAME text, attachment, file,
		// and vault_items set: the hub's replay check compares all of them, so a
		// changed set needs a fresh client_ref.
		const signature = JSON.stringify([
			ids,
			files.chips.map((chip) => chip.id ?? chip.key),
			vaultReceipt.refs,
		]);
		const entry =
			pending.current?.body === body && pending.current.images === signature
				? pending.current
				: { body, images: signature, clientRef: crypto.randomUUID() };
		pending.current = entry;
		lock.current = true;
		setSending(true);
		setScheduleResult(null);
		setFailed(false);
		setImagesBlocked(false);
		onSendPin();
		mentions.stage(body);
		// Typing stops BEFORE the reply leaves and stays held until it settles:
		// a heartbeat after the message would re-show the typer (review R4).
		typing.onSendStart();
		try {
			const fileIds = files.chips.length
				? await files.stageInto(conversationId ?? "", tenantId)
				: [];
			// File staging can outlive the room, viewer or sharing eligibility.
			// Never dispatch its captured Vault refs after that boundary changes.
			if (vaultReceipt.refs.length && !vaultItems.isCurrent()) return;
			if (ids.length + fileIds.length > 10)
				throw new Error("Too many attachments");
			await onSend(
				body,
				entry.clientRef,
				ids,
				fileIds,
				vaultReceipt.refs.length > 0 ? vaultReceipt.refs : undefined,
			);
			for (const key of fileKeys) files.remove(key);
			vaultReceipt.retire();
			pending.current = null;
			images.clearSent(ids);
			setDraft((current) => (current.trim() === body ? "" : current));
		} catch (error) {
			setFailed(true);
			if (ids.length > 0 && isAttachmentNotFound(error)) images.markExpired();
		} finally {
			typing.onSendEnd();
			lock.current = false;
			setSending(false);
		}
	};
	if (readOnly) {
		return (
			<p className="px-5 pb-4 text-meta text-ink-dim">
				{t("ui.teamBridge.read_only.composer")}
			</p>
		);
	}
	return (
		<div className="shrink-0 px-4 pb-4">
			<TeamBridgeDictationFailure dictation={dictation} />
			{scheduleResult === "success" && (
				<output className="block pb-1 text-meta text-ink-muted">
					{t("ui.teamBridge.schedule.success")}
				</output>
			)}
			{scheduleResult === "failed" && !scheduleOpen && !held && (
				<p role="alert" className="pb-1 text-meta text-danger">
					{t("ui.teamBridge.schedule.failed")}
				</p>
			)}
			{held && (
				<TeamBridgeHeldAttempt
					reasonId={reasonId}
					busy={scheduling || !writable}
					onRetry={
						onSchedule
							? () =>
									void schedule(held.sendAt).catch(() =>
										setScheduleResult("failed"),
									)
							: undefined
					}
					onDiscard={() => {
						if (lock.current) return;
						if (
							scheduleScope &&
							scheduleScope.attempts.get(scheduleScope.key)?.attempt !== held
						)
							return;
						setHeld(null);
						scheduleScope?.attempts.delete(scheduleScope.key);
						setScheduleResult(null);
					}}
				/>
			)}
			{onSchedule && refusal && !held && (
				<p id={reasonId} className="pb-1 text-meta text-ink-muted">
					{refusal}
				</p>
			)}
			{failed && (
				<p role="alert" className="pb-1 text-meta text-danger">
					{t("ui.teamBridge.composer.error")}
				</p>
			)}
			{/* A hub that cannot take images is already explained by the strip's
			   unsupported note; this alert is only for error-marked chips (R2-02). */}
			<MentionNotice mentions={mentions} />
			{imagesBlocked && images.blocked && !images.unsupported && (
				<p role="alert" className="pb-1 text-meta text-danger">
					{t("ui.teamBridge.attachments.send_blocked")}
				</p>
			)}
			<div
				data-glass-region="composer"
				data-bridge-composer="thread"
				className="@container/reply rounded-md bg-elevated has-[textarea:focus-visible]:outline-2 has-[textarea:focus-visible]:outline-accent has-[textarea:focus-visible]:outline-offset-2 has-[textarea:focus-visible]:outline-solid"
				{...(writable && !held && !scheduling
					? attachmentPasteHandlers(images, files)
					: {})}
			>
				<fieldset disabled={Boolean(held) || scheduling} className="min-w-0">
					<TeamBridgeAttachmentStrip state={images} />
				</fieldset>
				<TeamBridgeFilesStrip state={files} />
				<TeamBridgeVaultStrip
					items={vaultItems.items}
					onRemove={vaultItems.remove}
					disabled={blocked}
				/>
				<MentionField mentions={mentions} fieldRef={replyField} text={draft}>
					<textarea
						ref={replyField}
						rows={2}
						aria-label={t("ui.teamBridge.replies.placeholder")}
						placeholder={t("ui.teamBridge.replies.placeholder")}
						value={draft}
						disabled={!writable || scheduling || Boolean(held)}
						aria-describedby={
							held ? reasonId : dictation.busy ? undefined : hintId
						}
						onChange={(e) => {
							setScheduleResult(null);
							setDraft(e.target.value);
							typing.onInput(e.target.value);
						}}
						/* Capture-phase: never collides with the mention binding's onBlur. */
						onBlurCapture={typing.onBlur}
						{...(dictation.busy
							? {}
							: mentions.bindField({
									onKeyDown: (e) => {
										if (
											e.key === "Enter" &&
											!e.shiftKey &&
											!e.nativeEvent.isComposing &&
											e.nativeEvent.keyCode !== 229
										) {
											e.preventDefault();
											void submit();
										}
									},
								}))}
						className="relative block max-h-40 min-h-10 w-full resize-none bg-transparent px-3.5 pt-3 pb-1 text-body-sm leading-[1.6] text-ink outline-none placeholder:text-ink-dim"
					/>
				</MentionField>
				<div
					data-composer-controls=""
					className="flex min-h-9 min-w-0 flex-wrap items-center justify-end gap-1 px-1.5 pb-1.5"
				>
					{dictation.busy ? (
						<TeamBridgeRecordingStrip dictation={dictation} />
					) : (
						<>
							<span
								id={hintId}
								className="sr-only min-w-0 flex-1 text-meta-sm text-ink-dim [overflow-wrap:anywhere] @min-[20rem]/reply:not-sr-only @min-[20rem]/reply:ps-1.5"
								title={t("ui.teamBridge.composer.hint")}
							>
								{t("ui.teamBridge.composer.hint")}
							</span>
							<TeamBridgeMicrophone
								dictation={dictation}
								recordingProbe={recordingProbe}
								blocked={blocked}
							/>
							<TeamBridgeAttachButton
								state={images}
								files={files}
								disabled={blocked}
							/>
							{!external && (
								<TeamBridgeVaultSharePicker
									key={vaultItems.pickerKey}
									context={{ tenantId, accountId }}
									disabled={blocked}
									atLimit={vaultItems.atLimit}
									isStaged={vaultItems.has}
									onSelectItem={(item) => {
										vaultItems.add(item);
									}}
								/>
							)}
							{onSchedule && (
								<Button
									ref={clock}
									variant="ghost"
									size="icon-sm"
									className="shrink-0"
									aria-label={t("ui.teamBridge.schedule.title")}
									title={refusal ?? t("ui.teamBridge.schedule.title")}
									aria-describedby={held || refusal ? reasonId : undefined}
									disabled={!canSchedule}
									onClick={() => setScheduleOpen(true)}
								>
									{scheduling ? (
										<Spinner size="sm" />
									) : (
										<Clock aria-hidden="true" />
									)}
								</Button>
							)}
							<Button
								size="icon-sm"
								/* Ghost at rest, accent while sendable: the composer's rule
								   (design round 1, D3; `team-bridge-composer.tsx`). */
								variant={hasContent || sending ? "primary" : "ghost"}
								className="shrink-0 rounded-sm"
								disabled={!hasContent || images.busy || files.busy || blocked}
								aria-label={t("ui.teamBridge.composer.send")}
								onClick={() => void submit()}
							>
								{sending ? <Spinner size="sm" /> : <ArrowUp size={16} />}
							</Button>
						</>
					)}
				</div>
			</div>
			{onSchedule && writable && (
				<TeamBridgeScheduleDialog
					open={scheduleOpen}
					onOpenChange={setScheduleOpen}
					busy={scheduling}
					returnFocus={canSchedule ? clock : replyField}
					onSchedule={schedule}
				/>
			)}
			{/* Who else is typing in THIS thread. Inside the pane's own bottom
			    padding block, after the bar; it reserves one fixed line so a
			    typer arriving or leaving never moves the composer. */}
			{typingLineRootId !== null && (
				<TeamBridgeTypingLine
					rootId={typingLineRootId}
					/* `ps-3.5`: this field's text inset, so the line starts under the caret. */
					className="mt-1 ps-3.5"
				/>
			)}
		</div>
	);
});

/** Query identity includes tenant, conversation AND root; a scope change cannot
 * reuse another thread's body. Infinite pages keep long threads readable; send
 * invalidates both the pane and timeline rollup, never inserts replies there.
 *
 * THE HOLD IS CHECKED BEFORE ANY HOOK MOUNTS. The exported name is a wrapper
 * that renders nothing while the thread surface is held; the mount below is the
 * only place its hooks run. An early return inside the body after its queries
 * would make the hook count conditional, which is why the guard is a separate
 * component rather than a first line.
 */
export type ThreadPaneMountProps = {
	target: ThreadTarget;
	external: boolean;
	initialRoot?: TeamBridgeMessage;
	readOnly: boolean;
	labelFor: ThreadPaneProps["labelFor"];
	profileFor?: ThreadPaneProps["profileFor"];
	canMessagePerson?: ThreadPaneProps["canMessagePerson"];
	onMessagePerson?: ThreadPaneProps["onMessagePerson"];
	onClose: () => void;
	reactionContext?: ThreadPaneProps["reactionContext"];
	editContext?: ThreadPaneProps["editContext"];
	/* The account captured with this pane binds both its reads and its replies
	   to the same signed-in owner. A missing owner cannot dispatch either. */
	accountId: string;
	attachmentCapability?: TeamBridgeAttachmentCapability | null;
	filesCapability?: TeamBridgeFilesCapability | null;
	recordingProbe?: TeamBridgeRecordingProbe;
	schedulingEnabled?: boolean;
	scheduleScope?: ThreadPaneProps["scheduleScope"];
	/** `team_bridge_typing` is enabled: report this pane's typing and show others'. */
	typingEnabled?: boolean;
};

export function TeamBridgeThreadPane(props: ThreadPaneMountProps) {
	if (!TEAM_BRIDGE_THREADS_SHIPPED_IN_THIS_BUILD) return null;
	return <TeamBridgeThreadPaneMount {...props} />;
}

function TeamBridgeThreadPaneMount({
	target,
	initialRoot,
	external,
	readOnly,
	labelFor,
	profileFor,
	canMessagePerson,
	onMessagePerson,
	onClose,
	reactionContext,
	editContext,
	accountId,
	attachmentCapability,
	filesCapability,
	recordingProbe,
	schedulingEnabled = false,
	scheduleScope,
	typingEnabled = false,
}: ThreadPaneMountProps) {
	const client = useQueryClient();
	const owner = useBridgeOwner(accountId);
	const { tenantId, conversationId, rootId } = target;
	const typingTarget = useMemo(
		() =>
			typingEnabled && !readOnly
				? { conversationId, tenantId, accountId, threadRootId: rootId }
				: null,
		[typingEnabled, readOnly, conversationId, tenantId, accountId, rootId],
	);
	/* The newest reply this pane can know of: the root's rollup `last` seq is not
	   on the wire, so it is the newest admitted reply row - but only when the
	   window holds the live edge: a backward window paged into the middle, or
	   an oldest-first window with pages left, has newer replies it has not
	   loaded. `undefined` keeps the
	   badge (see `threadUnreadAfterRead`). Read at settlement through a ref
	   because the query below is declared after this hook. */
	const newestReplyRef = useRef<number | undefined>(undefined);
	const read = useMarkTeamBridgeThreadRead(
		conversationId,
		tenantId,
		rootId,
		() => newestReplyRef.current,
	);
	// Observer recreation (paging/refetch) must not turn a successful read into a
	// second mutation loop. This ref belongs to the keyed tenant/conversation/root.
	const acknowledged = useRef(-1);
	const acknowledge = useCallback(
		async (seq: number) => {
			if (seq <= acknowledged.current) return;
			acknowledged.current = seq;
			try {
				await read.mutateAsync({ seq });
			} catch (error) {
				if (acknowledged.current === seq) acknowledged.current = -1;
				throw error;
			}
		},
		[read.mutateAsync],
	);
	const scrollHostRef = useRef<HTMLDivElement>(null);
	const pinnedGetterRef = useRef<(() => boolean) | null>(null);
	const key = useMemo(
		() =>
			[
				...teamBridgeKeys.all,
				"replies",
				accountId,
				tenantId,
				conversationId,
				rootId,
			] as const,
		[accountId, tenantId, conversationId, rootId],
	);
	const query = useThreadReplyWindow({
		queryKey: key,
		identity: { conversationId, rootId },
		read: (mode, cursor, limit = 50) =>
			loadThreadPage(
				target,
				accountId,
				mode === "desc" ? undefined : (cursor ?? 0),
				mode === "desc"
					? { beforeSeq: cursor, order: "desc", limit }
					: undefined,
			),
		canEvict: (page) =>
			replyPageOutsideViewport(
				page,
				scrollHostRef.current?.querySelector<HTMLElement>(
					"[data-radix-scroll-area-viewport]",
				) ?? null,
			),
		isAtLiveEdge: () => pinnedGetterRef.current?.() ?? true,
		poll: true,
		// Bound transient retries so an 8s poll under hub rate limiting recovers
		// on its own without hammering the shared `conversation-reads` budget.
		retry: threadReadRetry,
		retryDelay: threadReadRetryDelay,
	});
	const replies = query.replies;
	newestReplyRef.current =
		(query.mode === "desc" && query.latestPageAvailable) ||
		(query.mode !== "desc" && !query.hasNextPage)
			? replies.reduce<number | undefined>(
					(max, reply) =>
						max === undefined || reply.seq > max ? reply.seq : max,
					undefined,
				)
			: undefined;

	const send = useMutation({
		mutationFn: ({
			body,
			clientRef,
			attachmentIds,
			files,
			vaultItems,
		}: {
			body: string;
			clientRef: string;
			attachmentIds?: readonly string[];
			files?: readonly string[];
			vaultItems?: readonly TeamBridgeVaultItemRef[];
		}) =>
			TeamBridgeApi.send(conversationId, {
				body,
				clientRef,
				tenantId,
				expectedAccountId: accountId,
				threadRootId: rootId,
				attachmentIds,
				files,
				vaultItems,
				// The reply composer's @-mentions for exactly this text.
				mentions: stagedMentions(conversationId, body),
			}),
		onSuccess: async (_data, { body }) => {
			clearStagedMentions(conversationId, body);
			await Promise.all([
				client.invalidateQueries({ queryKey: key }),
				client.invalidateQueries({
					queryKey: teamBridgeKeys.messages(conversationId, tenantId),
				}),
				client.invalidateQueries({
					queryKey: teamBridgeKeys.conversationsPrefix,
				}),
			]);
		},
	});
	const queryRef = useRef(query);
	queryRef.current = query;
	const onRetry = useCallback(() => {
		void queryRef.current.refetch();
	}, []);
	const onMore = useCallback(() => {
		void queryRef.current.fetchNextPage();
	}, []);
	const onLatest = useCallback(() => {
		void queryRef.current.resetLatest();
	}, []);
	const sendMutate = send.mutateAsync;
	const onSend = useCallback(
		(
			body: string,
			clientRef: string,
			attachmentIds?: readonly string[],
			files?: readonly string[],
			vaultItems?: readonly TeamBridgeVaultItemRef[],
		) => sendMutate({ body, clientRef, attachmentIds, files, vaultItems }),
		[sendMutate],
	);
	const onSchedule = useMemo<ThreadPaneProps["onSchedule"]>(
		() =>
			schedulingEnabled && accountId && tenantId && conversationId && rootId
				? async ({ draft, sendAt, clientRef, attachmentIds }) => {
						// Use the pane's captured target, never the channel draft or the
						// currently selected conversation after an async boundary.
						const receipt = await TeamBridgeApi.scheduledCreate({
							expected_account_id: accountId,
							tenant_id: tenantId,
							conversation_id: conversationId,
							thread_root_id: rootId,
							client_ref: clientRef,
							body: draft.trim(),
							send_at: sendAt,
							...(attachmentIds.length
								? { attachment_ids: attachmentIds }
								: {}),
						});
						if (
							receipt.thread_root_id !== rootId ||
							receipt.conversation_id !== conversationId ||
							receipt.tenant_id !== tenantId
						)
							throw new Error("unconfirmed thread destination");
						void client.invalidateQueries({
							queryKey: ["team-bridge", "scheduled", accountId],
						});
					}
				: undefined,
		[schedulingEnabled, accountId, tenantId, conversationId, rootId, client],
	);
	// A permanent peek/page refusal must not keep painting the old root above its
	// error panel; transient older-page and background refetch failures keep it.
	const rootForPane =
		query.isError && !query.keepWindowOnError
			? null
			: (query.data?.pages[0]?.root ?? initialRoot ?? null);
	return (
		<TeamBridgeThreadPaneView
			root={rootForPane}
			focusId={target.focusId}
			canSeek={(query.data?.pages.length ?? 0) < THREAD_WINDOW_PAGES}
			replies={replies}
			state={
				query.isPending
					? "loading"
					: query.isError && (!query.data || !query.keepWindowOnError)
						? "error"
						: "ready"
			}
			labelFor={labelFor}
			profileFor={profileFor}
			canMessagePerson={canMessagePerson}
			onMessagePerson={onMessagePerson}
			onClose={onClose}
			onRead={acknowledge}
			onRetry={onRetry}
			recordingProbe={recordingProbe}
			scheduleScope={scheduleScope}
			scheduleCurrent={owner.isCurrent}
			onSchedule={onSchedule}
			onSend={onSend}
			tenantId={tenantId}
			conversationId={conversationId}
			accountId={accountId}
			attachmentCapability={attachmentCapability}
			filesCapability={filesCapability}
			readOnly={readOnly}
			external={external}
			typingTarget={typingTarget}
			typingLineRootId={typingEnabled ? rootId : null}
			hasMore={query.hasNextPage}
			loadingMore={query.isFetchingNextPage}
			onMore={onMore}
			olderError={showOlderPageFailure(query)}
			windowMode={query.mode}
			latestPageAvailable={query.latestPageAvailable}
			onLatest={onLatest}
			scrollHostRef={scrollHostRef}
			pinnedGetterRef={pinnedGetterRef}
			reactionContext={reactionContext}
			editContext={editContext}
		/>
	);
}
