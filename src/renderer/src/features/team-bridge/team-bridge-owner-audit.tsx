import type { OwnerAuditScope } from "@shared/api/local-operator/team-bridge-owner-audit-api";
import { NOTICE_BAND } from "@shared/components/common/notice-band";
import { SIDEBAR_INSET } from "@shared/components/navigation/sidebar-inset";
import { Alert } from "@shared/components/ui/alert";
import { Badge } from "@shared/components/ui/badge";
import { Button } from "@shared/components/ui/button";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { composeRefs } from "@shared/lib/compose-refs";
import { JUMP_HIGHLIGHT_MS } from "@shared/lib/jump-highlight";
import { cn } from "@shared/lib/utils";
import { Eye, RefreshCw } from "lucide-react";
import {
	type ReactNode,
	type Ref,
	useCallback,
	useEffect,
	useImperativeHandle,
	useMemo,
	useRef,
	useState,
} from "react";
import type { TeamBridgeDirectoryMember } from "../../../../shared/team-bridge-contract";
import type {
	OwnerAuditConversation,
	OwnerAuditMessage,
} from "../../../../shared/team-bridge-owner-audit-contract";
import { SettingsAwareLink } from "../settings/components/settings-aware-link";
import { toBridgeFileDescriptor } from "./attachments/attachment-model";
import { AuditAttachmentGroup } from "./attachments/audit-attachment-group";
import { auditMessageScope } from "./attachments/audit-attachment-scope";
import type { TeamBridgeAuditTarget } from "./team-bridge-deep-link";
import { TeamBridgeMessageList } from "./team-bridge-message-list";
import type { ChiefLabels } from "./team-bridge-model";
import {
	ownerAuditChronology,
	ownerAuditDelivery,
	ownerAuditSenderLabel,
	ownerAuditSenderProfile,
	ownerAuditTitle,
	ownerAuditToBridgeMessage,
} from "./team-bridge-owner-audit-model";
import {
	ConversationKindIcon,
	RAIL_ROW,
	RailGroupHeader,
} from "./team-bridge-rail";
import {
	TeamBridgeThreadDock,
	TeamBridgeThreadReader,
} from "./team-bridge-thread-reader";
import { TeamBridgeThreadRow } from "./team-bridge-thread-row";
import { useStickToBottom } from "./use-stick-to-bottom";
import { useTeamBridgeDirectory } from "./use-team-bridge";
import {
	type AuditFailureState,
	auditFailureState,
	useOwnerAuditConversations,
	useOwnerAuditMessages,
	useOwnerAuditReplies,
} from "./use-team-bridge-owner-audit";
import {
	THREAD_WINDOW_PAGES,
	replyPageOutsideViewport,
	showOlderPageFailure,
} from "./use-thread-reply-window";

export type ReadState = "loading" | "ready" | AuditFailureState;
const failedState = (state: ReadState): state is AuditFailureState =>
	state !== "loading" && state !== "ready";

/**
 * A FAILED LATER PAGE MUST NOT ERASE WHAT IS ALREADY SHOWN.
 *
 * `fetchNextPage` (and a background refetch) that rejects puts the whole query
 * into `status: "error"` even though its earlier pages are still in `data`, so
 * deriving the view from `isError` alone replaced a loaded transcript — or the
 * whole rail — with the failure block when "Load older messages" hit a 503
 * (agent review round 1, M1: reproduced against these components). `data` is
 * the fact that a read succeeded; the error state belongs to the reader that
 * has nothing to show. A failed later page keeps the rows and offers the retry
 * that failed-page affordance already carries.
 */
export function readState(query: {
	isPending: boolean;
	isError: boolean;
	data: unknown;
	error?: unknown;
	auditAuthRequired?: boolean;
}): ReadState {
	if (query.auditAuthRequired) return "auth";
	if (query.isPending) return "loading";
	if (query.isError) {
		const failure = auditFailureState(query.error);
		// Retaining earlier pages is useful for a server failure, not for a
		// refusal. A 403 must not leave Refresh/Load more offering a retry loop.
		if (
			!query.data ||
			failure === "auth" ||
			failure === "permission" ||
			failure === "not-found"
		)
			return failure;
	}
	return "ready";
}
const title = (conversation: OwnerAuditConversation) =>
	ownerAuditTitle(conversation, t("ui.ownerAudit.unnamed"));

/**
 * A refusal is NOT an empty list, and it must not LOOK like one either.
 *
 * The words already differed; the treatment did not, so an empty section and a
 * failed one were the same grey paragraph (design review round 1, D6). The
 * failure now wears the semantic danger ink the contrast contract verifies, sits
 * on its section's own inset instead of outdenting itself, and is the ONLY retry
 * in its scope — the panel header drops its Refresh while this is what the
 * reader is looking at, so one refetch does not appear twice (D7).
 */
export function AuditFailure({
	state = "error",
	retry,
	inset = "px-3",
}: {
	state?: AuditFailureState;
	retry: () => void;
	/*
	 * The section's own inline inset. The rail passes `px-2` (inside the rail
	 * section's SIDEBAR_INSET, so the text starts on the 16px line); the panel's
	 * transcript rows carry a 20px gutter (`px-5`) now that the scroll container
	 * has none, so the panel passes that and its failure lines up with the
	 * column instead of hanging 8px left of it (design review round 1, D2).
	 */
	inset?: "px-2" | "px-3" | "px-5";
}) {
	return (
		<div
			role="alert"
			className={cn("space-y-2 text-body-sm text-danger", inset)}
		>
			<p>
				{t(
					state === "auth"
						? "ui.ownerAudit.auth_required"
						: state === "permission"
							? "ui.ownerAudit.permission_refused"
							: state === "not-found"
								? "ui.ownerAudit.not_found"
								: state === "unavailable"
									? "ui.ownerAudit.unavailable"
									: "ui.ownerAudit.error",
				)}
			</p>
			{state === "auth" && (
				<Button variant="ghost" asChild>
					<SettingsAwareLink to="/settings?section=radient">
						{t("ui.ownerAudit.sign_in")}
					</SettingsAwareLink>
				</Button>
			)}
			{(state === "error" || state === "unavailable") && (
				<Button variant="ghost" onClick={retry}>
					{t("ui.ownerAudit.retry")}
				</Button>
			)}
		</div>
	);
}

export function OwnerAuditRailView({
	conversations,
	state,
	selectedId,
	onSelect,
	retry,
	hasMore = false,
	loadingMore = false,
	loadMore,
}: {
	conversations: OwnerAuditConversation[];
	state: ReadState;
	selectedId?: string;
	onSelect: (conversation: OwnerAuditConversation) => void;
	retry: () => void;
	hasMore?: boolean;
	loadingMore?: boolean;
	loadMore?: () => void;
}) {
	useI18nLocale();
	if (state === "loading")
		return (
			<output className="px-2 py-2 text-body-sm text-ink-muted">
				{t("ui.ownerAudit.loading")}
			</output>
		);
	if (failedState(state))
		return <AuditFailure state={state} retry={retry} inset="px-2" />;
	return (
		<>
			{conversations.length === 0 && (
				<p className="px-2 py-2 text-body-sm text-ink-muted">
					{t("ui.ownerAudit.empty_list")}
				</p>
			)}
			<ul>
				{conversations.map((conversation) => (
					<li key={conversation.id}>
						<button
							type="button"
							aria-current={selectedId === conversation.id ? "page" : undefined}
							/* One 30px rail anatomy: the audit is already scoped to this
							   chief of staff, so repeating her name added a second line
							   instead of information (design round 2, D1). */
							className={cn(
								RAIL_ROW,
								"text-ink-muted hover:bg-row-hover hover:text-ink",
								selectedId === conversation.id && "bg-row-selected text-ink",
							)}
							onClick={() => onSelect(conversation)}
						>
							<ConversationKindIcon kind={conversation.kind} />
							<span className="min-w-0 flex-1 truncate">
								{title(conversation)}
							</span>
						</button>
					</li>
				))}
			</ul>
			{hasMore && (
				<Button variant="ghost" disabled={loadingMore} onClick={loadMore}>
					{t("ui.ownerAudit.more")}
				</Button>
			)}
		</>
	);
}

function OwnerAuditRail({
	scope,
	selectedId,
	onSelect,
}: {
	scope: OwnerAuditScope;
	selectedId?: string;
	onSelect: (conversation: OwnerAuditConversation) => void;
}) {
	const query = useOwnerAuditConversations(scope);
	const conversations = [
		...new Map(
			query.data?.pages
				.flatMap((page) => page.conversations)
				.map((row) => [row.id, row]) ?? [],
		).values(),
	];
	return (
		<OwnerAuditRailView
			conversations={conversations}
			selectedId={selectedId}
			onSelect={onSelect}
			state={readState(query)}
			retry={() => void query.refetch()}
			hasMore={query.hasNextPage}
			loadingMore={query.isFetchingNextPage}
			loadMore={() => void query.fetchNextPage()}
		/>
	);
}

/**
 * The chief-of-staff label composition, from the same two catalogue strings
 * every Team Bridge surface uses ("Aida (Ben Tran)" / "Ben Tran's chief of
 * staff"). Defined here (and only here for the audit), not imported from the page,
 * because the page module is the composition root (importing it would pull the whole page into this view's
 * bundle and couple two lanes that ship separately).
 */
function ownerAuditChiefLabels(): ChiefLabels {
	return {
		named: (agent, person) => t("ui.teamBridge.chief.label", { agent, person }),
		unnamed: (person) => t("ui.teamBridge.chief.unnamed", { person }),
	};
}

/*
 * THE VERDICT NEEDS ITS OWN CHANNEL. It used to be a third grey field beside the
 * sender and the timestamp — same size, same ink, no mark — so the one question
 * this surface exists to answer ("what did my chief of staff let through?")
 * could not be answered by scanning (design review round 1, D1). These are the
 * shipped `Badge` variants and their contrast-audited wash/ink pairs, so the
 * mark carries meaning in every palette without a new token: admitted is
 * quiet-positive, rejected is the refusal, not screened is informational, and
 * an unknown verdict stays neutral rather than borrowing a judgement it does
 * not have.
 *
 * "OWN" CARRIES NO CHIP. In a chief of staff's own DM most rows are her own
 * messages, and a "Sent by your chief of staff" chip on every one of them was
 * noise that drowned the verdicts that matter. The row's name and Bot avatar
 * already say who sent it, so the absence of a chip is the quiet state.
 */
const VERDICT = {
	admitted: { variant: "success", copy: "ui.ownerAudit.admitted" },
	rejected: { variant: "danger", copy: "ui.ownerAudit.rejected" },
	not_screened: { variant: "info", copy: "ui.ownerAudit.not_screened" },
	/* Holds: the hub's `held` status with its `hold_class`, or an older hub's
	 * `not_screened` refined by a delivery entry (see `ownerAuditDelivery`).
	 * Review and retry are `warning`: the owner is the one who can act or should
	 * know; screening in progress and screened-not-yet-delivered are `info`.
	 * `held_review` names WHERE to decide (UX U4, design D6): this read-only
	 * audit has no Deliver/Discard. The decision lives in Team Bridge Approvals'
	 * "Held messages" section (`team-bridge-held-messages.tsx`), the client for
	 * local-operator's `/v1/desktop/team-bridge/holds`; core no longer raises the
	 * chief-of-staff session notice this chip used to point at. */
	held_review: { variant: "warning", copy: "ui.ownerAudit.held_review" },
	screening: { variant: "info", copy: "ui.ownerAudit.screening" },
	screening_retry: {
		variant: "warning",
		copy: "ui.ownerAudit.screening_retry",
	},
	delivery_pending: { variant: "info", copy: "ui.ownerAudit.delivery_pending" },
	unknown: { variant: "neutral", copy: "ui.ownerAudit.unknown_status" },
} as const;

/**
 * The audit transcript: the SHARED message list, plus what only an audit adds.
 *
 * ONE RENDERER. Channels and DMs render through `TeamBridgeMessageList`; the
 * audit used to hand-roll its rows (wip slice c766a8c2daa), so markdown, the
 * avatar, day dividers, clock times, runs and the "Aida (Person)" names all
 * differed between the two doors to the same conversation. The rows now come
 * from the list, and the audit's additions travel through its read-only
 * `decorate` hook: the verdict chip, the audit's own null-body sentence, the
 * attachment notes and thread replies.
 *
 * THE OLD "NEVER INVOKE MARKDOWN" RULE is still met in substance: the list's
 * body renderer (`TeamBridgeMarkdown`) emits no raw HTML, draws images as text
 * and links only http(s)/mailto, which is the same guarantee a member's channel
 * relies on for the same bodies. The member adapter still drops attachments:
 * audit bytes require their own captured HUMAN owner/tenant query receipt and
 * dedicated relay, never the member renderer's authority. Reaction/reply/write
 * actions stay absent: none of `reactionContext` / `onReply` / `onMessagePerson`
 * is passed, so the toolbar and profile card's Message button do not exist here.
 * Without a query receipt this presentation remains metadata-only.
 */
function AuditTranscript({
	attachmentScope,
	conversation,
	messages,
	people,
	renderReplies,
	density,
	highlightId,
}: {
	attachmentScope: OwnerAuditScope | null;
	conversation: OwnerAuditConversation;
	messages: OwnerAuditMessage[];
	people: readonly TeamBridgeDirectoryMember[];
	renderReplies?: (
		message: ReturnType<typeof ownerAuditToBridgeMessage>,
	) => ReactNode;
	density?: "regular" | "compact";
	highlightId?: string | null;
}) {
	const wire = new Map(messages.map((message) => [message.id, message]));
	const chiefLabels = ownerAuditChiefLabels();
	return (
		/* NO `accountId`, ON PURPOSE: an audit row mounts the link-preview list and
		 * refuses it. Preview cards exist to resolve a link on the reader's behalf,
		 * and an audit is a read of someone else's conversation, so a card there
		 * would make an outbound request per audited link for a reader who is
		 * reconstructing what happened rather than reading mail addressed to them.
		 * Attachments are different (they come from the wire, and the byte route
		 * carries `attachmentScope.accountId`), so do not "fix" this by passing it
		 * (#1734 review round 1, R1-m2). */
		<TeamBridgeMessageList
			messages={messages.map(ownerAuditToBridgeMessage)}
			labelFor={(sender) =>
				ownerAuditSenderLabel(sender, people, conversation.members, chiefLabels)
			}
			profileFor={(sender) => ownerAuditSenderProfile(sender, people)}
			tenantId={conversation.tenant_id}
			density={density}
			highlightId={highlightId}
			/* A distinct stream, and no arrival motion: an audit is a paged read of
			   history, and sharing the member stream's key would let this read write
			   that conversation's arrival journal. */
			arrivalKey={`owner-audit:${conversation.tenant_id}:${conversation.id}`}
			arrivalsEnabled={false}
			decorate={(row) => {
				const message = wire.get(row.id);
				if (!message) return undefined;
				const delivery = ownerAuditDelivery(
					message,
					conversation.agent.account_id,
				);
				const verdict = delivery === "own" ? null : VERDICT[delivery];
				const attachmentCount =
					message.attachments?.length || message.attachment_count || 0;
				const files = (message.files ?? []).map(toBridgeFileDescriptor);
				const fileCount = Math.max(files.length, message.file_count ?? 0);
				return {
					badge: verdict && (
						<Badge variant={verdict.variant}>{t(verdict.copy)}</Badge>
					),
					/* Every body reads inline, unadmitted ones included: the chip above
					   is what says the agent refused or never saw the text. The hub
					   contract's "collapsed by default" (v2 m4) was a presentation
					   choice, not the isolation guard. The human-only boundary is the
					   runtime's (local-operator scopes audit reads and refuses unscoped
					   ones in team_bridge/client.py, and the agent tool has no audit
					   op), and here the audit reads sit under their own
					   ["team-bridge", "owner-audit", ...] query keys and write nothing:
					   no read markers, drafts or agent feed. */
					withheldCopy: t("ui.ownerAudit.body_unavailable"),
					attachments:
						attachmentCount > 0 || fileCount > 0 ? (
							<AuditAttachmentGroup
								key={JSON.stringify([
									attachmentScope?.accountId,
									attachmentScope?.tenantId,
									conversation.id,
									message.id,
								])}
								scope={auditMessageScope(
									attachmentScope,
									conversation,
									message,
								)}
								attachments={message.attachments ?? []}
								count={attachmentCount}
								compact={density === "compact"}
								files={files}
								fileCount={fileCount}
							/>
						) : undefined,
					after: !row.thread_root_id ? renderReplies?.(row) : undefined,
				};
			}}
		/>
	);
}

/**
 * THE AUDIT WINDOW'S END, where a reader checks whether there is more.
 *
 * A TRUNCATED HISTORY THAT READS AS A COMPLETE ONE is the failure this surface
 * exists to prevent, and it was the shape of design review round 1, D3: the
 * membership sentence was the third of four identical 12px `ink-muted` lines in
 * the header, the same size and grey as the standing disclosure, so the one line
 * saying "this list is incomplete" was indistinguishable from boilerplate. It
 * closes the message list now, at the point where a reader looks for the next
 * message and finds none, and the cut-off cases carry a `hairline` rule and the
 * reading ink (`text-sm text-ink`) so they cannot be skimmed as metadata. The
 * open-window case stays quiet (`text-meta text-ink-dim`): there is nothing cut
 * off to notice, and a complete history needs no alarm.
 *
 * The unknown case takes the CUT-OFF treatment, not the quiet one: the hub's
 * vocabulary is additive, so an unrecognised membership state means this client
 * cannot say whether the list ends where the conversation does, and the safe
 * error is to look uncertain rather than complete.
 */
function OwnerAuditWindowEnd({
	conversation,
}: { conversation: OwnerAuditConversation }) {
	useI18nLocale();
	const membership = conversation.agent.state;
	if (membership === "active") {
		return (
			<p className="mx-5 mt-4 text-meta text-ink-dim">
				{t("ui.ownerAudit.active")}
			</p>
		);
	}
	return (
		<p className="mx-5 mt-4 border-hairline border-t pt-3 text-ink text-body-sm">
			{membership === "left"
				? t("ui.ownerAudit.left")
				: membership === "removed"
					? t("ui.ownerAudit.removed")
					: t("ui.ownerAudit.window_unconfirmed")}
		</p>
	);
}

/**
 * The other agent owners, as the reader's language joins a list.
 *
 * `Intl.ListFormat` rather than a hand-written ", ": list punctuation is a
 * property of the locale (Chinese joins with "、", Urdu with "،"), and the
 * platform already knows it, so no locale needs a new string. Each name stays
 * its own list item (data straight from the server, never inflected); only the
 * locale's literals sit between them, hidden from assistive tech because the
 * list semantics already separate the items. The `unit` type joins without an
 * "and", which is right for a set of names rather than a sentence. The cast is
 * the ES2021 type this project's ES2020 `lib` does not declare; Chromium has
 * shipped the API since 72.
 */
type ListPart = { type: "element" | "literal"; value: string };
const listFormat = (
	Intl as unknown as {
		ListFormat?: new (
			locale: string,
			options: { style: "short"; type: "unit" },
		) => { formatToParts: (items: string[]) => ListPart[] };
	}
).ListFormat;
function OwnerAuditViewers({
	names,
	locale,
}: { names: { key: string; name: string }[]; locale: string }) {
	const parts: ListPart[] = listFormat
		? new listFormat(locale, { style: "short", type: "unit" }).formatToParts(
				names.map((entry) => entry.name),
			)
		: names.map((entry) => ({ type: "element", value: entry.name }));
	/* The literal text that precedes each name, keyed by the name's own entry so
	   no React key depends on a position. */
	const before: string[] = [];
	let pending = "";
	for (const part of parts) {
		if (part.type === "literal") pending += part.value;
		else {
			before.push(pending);
			pending = "";
		}
	}
	return (
		<ul className="inline">
			{names.map((entry, index) => (
				<li key={entry.key} className="inline">
					{index > 0 && <span aria-hidden="true">{before[index]}</span>}
					<span className="text-ink">{entry.name}</span>
				</li>
			))}
		</ul>
	);
}

export function OwnerAuditPanelView({
	attachmentScope = null,
	conversation,
	messages,
	state,
	retry,
	hasMore = false,
	loadingMore = false,
	loadMore,
	readerAccountId,
	people = EMPTY_PEOPLE,
	latestPageAvailable = true,
	scrollHostRef,
	initialThreadId,
	initialMessageId,
	deepLinkKey,
}: {
	/** The same captured human account/tenant used by the owning query. No
	 * receipt means metadata-only; never infer byte authority from a sender. */
	attachmentScope?: OwnerAuditScope | null;
	conversation: OwnerAuditConversation;
	messages: OwnerAuditMessage[];
	state: ReadState;
	retry: () => void;
	hasMore?: boolean;
	loadingMore?: boolean;
	loadMore?: () => void;
	/**
	 * The signed-in account reading this panel, so the viewer list can name OTHER
	 * agent owners without listing the reader as an additional reader of their own
	 * audit (design review round 1, D2). Required rather than optional: with no
	 * reader the list is unanswerable, and an optional prop would let the
	 * contradiction back in silently at the next call site.
	 */
	readerAccountId: string;
	/** False after older paging evicts the bounded newest page; Refresh returns
	 * to an uncursored latest read instead of pretending this window is live. */
	latestPageAvailable?: boolean;
	/** Read-only visibility guard for bounded cache eviction; no scroll writer. */
	scrollHostRef?: Ref<HTMLDivElement>;
	/**
	 * The tenant directory, so senders are named and pictured by the same rule a
	 * channel uses ("Aida (Ben Tran)", a photo or initial, the Bot glyph).
	 * Optional because the directory is a SEPARATE read that may still be
	 * loading or may have failed: the transcript must render either way, and
	 * then falls back to the stored labels rather than leaving names blank.
	 */
	people?: readonly TeamBridgeDirectoryMember[];
	/** One-shot deep-link targets from `?tenant=…&audit=…[&thread=…][&message=…]`. */
	initialThreadId?: string;
	initialMessageId?: string;
	deepLinkKey?: string;
}) {
	const locale = useI18nLocale();
	const [selectedRootId, setSelectedRootId] = useState<string | null>(null);
	const [threadFocusId, setThreadFocusId] = useState<string | undefined>(
		undefined,
	);
	const [highlightMessageId, setHighlightMessageId] = useState<string | null>(
		null,
	);
	const appliedDeepLink = useRef<string | null>(null);
	const refreshThread = useRef<(() => void) | null>(null);
	const auditViewport = useRef<HTMLDivElement>(null);
	const refreshButton = useRef<HTMLButtonElement>(null);
	const readScope =
		attachmentScope?.accountId === readerAccountId &&
		attachmentScope.tenantId === conversation.tenant_id
			? attachmentScope
			: null;
	const blocked = failedState(state) || !readScope;
	const rootId = blocked ? null : selectedRootId;
	useEffect(() => {
		if (blocked) {
			setSelectedRootId(null);
			setThreadFocusId(undefined);
		}
	}, [blocked]);
	useEffect(() => {
		if (!highlightMessageId) return;
		const timer = setTimeout(
			() => setHighlightMessageId(null),
			JUMP_HIGHLIGHT_MS,
		);
		return () => clearTimeout(timer);
	}, [highlightMessageId]);
	const restoreThreadFocus = useCallback(() => {
		// Refresh can remount the transcript or evict this old root. Prefer a
		// current opener for that ID, then the surviving conversation control.
		const row = [
			...(auditViewport.current?.querySelectorAll<HTMLElement>(
				"[data-message-id]",
			) ?? []),
		].find((element) => element.dataset.messageId === rootId);
		return (
			row?.querySelector<HTMLElement>("[data-thread-row]") ??
			refreshButton.current
		);
	}, [rootId]);
	const refresh = () => {
		refreshThread.current?.();
		retry();
	};
	/* The server already returns a bounded NEWEST page. Its chronological rows
	 * must open at the end using the same anchor policy as member DM/channel and
	 * thread panes, not at scrollTop zero (the oldest row of that latest page). */
	const timeline = useStickToBottom({
		resetKey: `${conversation.tenant_id}:${conversation.id}:${state}`,
		contentKey: `${messages.length}:${messages[0]?.id ?? ""}:${messages.at(-1)?.id ?? ""}`,
		scrollElement: "root",
		preserveAnchor: true,
		rowIds: messages.map((message) => message.id),
		liveEdgeAvailable: latestPageAvailable,
	});
	const viewportRef = useMemo(
		() => composeRefs(timeline.rootRef, scrollHostRef, auditViewport),
		[timeline.rootRef, scrollHostRef],
	);
	/*
	 * Apply a deep-link thread/message focus once per link key:
	 * - A reply (`message !== thread`) opens the audited thread pane immediately
	 *   and focuses that reply inside it.
	 * - A top-level message in the loaded timeline scrolls to and highlights the
	 *   row, opening the thread pane only when it actually has replies (a
	 *   standalone DM message with 0 replies stays focused in the timeline).
	 * - A linked thread root that aged out of the newest timeline page opens the
	 *   thread pane directly so `AuditReplies` can load `page.root`.
	 */
	const timelineHold = timeline.hold;
	useEffect(() => {
		if (!deepLinkKey || appliedDeepLink.current === deepLinkKey) return;
		if (!initialThreadId && !initialMessageId) {
			appliedDeepLink.current = deepLinkKey;
			return;
		}
		if (
			initialThreadId &&
			initialMessageId &&
			initialMessageId !== initialThreadId
		) {
			if (blocked) return;
			appliedDeepLink.current = deepLinkKey;
			setSelectedRootId(initialThreadId);
			setThreadFocusId(initialMessageId);
			return;
		}
		if (state !== "ready") return;
		appliedDeepLink.current = deepLinkKey;
		const targetId = initialMessageId ?? initialThreadId;
		const found = targetId
			? messages.find((row) => row.id === targetId)
			: undefined;
		if (found) {
			timelineHold();
			setHighlightMessageId(found.id);
			const element = [
				...(auditViewport.current?.querySelectorAll<HTMLElement>(
					"[data-message-id]",
				) ?? []),
			].find((node) => node.dataset.messageId === found.id);
			element?.scrollIntoView?.({ block: "center" });
			if (initialThreadId && (found.reply_count ?? 0) > 0 && !blocked) {
				setSelectedRootId(initialThreadId);
				setThreadFocusId(initialMessageId);
			}
			return;
		}
		if (initialThreadId && !blocked) {
			setSelectedRootId(initialThreadId);
			setThreadFocusId(initialMessageId);
		}
	}, [
		deepLinkKey,
		initialThreadId,
		initialMessageId,
		state,
		blocked,
		messages,
		timelineHold,
	]);
	/*
	 * WHO ELSE CAN READ THIS. `viewers` is the server's own answer, one entry per
	 * agent owner whose agent is (or was) in the conversation. It includes the
	 * caller, so rendering it verbatim listed the reader as a second reader:
	 * "Visible only to you" followed by "Also visible to Damian Tran" (design
	 * review round 1, D2). The reader is filtered out; the label above the names
	 * carries no placeholder, so no locale has to inflect a person's name.
	 */
	const otherViewers = (conversation.viewers ?? []).filter(
		(viewer) => viewer.account_id !== readerAccountId,
	);
	const transcript = (
		<section
			data-glass-region="canvas-content"
			className={cn(
				"relative flex min-h-0 min-w-0 flex-1 flex-col bg-canvas",
				rootId && "@max-[1024px]/bridge:invisible",
			)}
			aria-label={t("ui.ownerAudit.title")}
		>
			{/*
			 * THE HEADER IS THE THREAD HEADER, then one quiet band. The title row
			 * is the member view's own anatomy (h-11, 15px semibold, the kind
			 * glyph), so opening a conversation through the audit does not change
			 * what a conversation looks like. Everything the audit must disclose
			 * sits in ONE band below it: the shipped `Alert` in the notice-band
			 * grammar with its border made transparent (the default-on banner's
			 * treatment), so the panel gains a tone step, never a rule. It used to
			 * be four stacked grey paragraphs and a full-size button, which read as
			 * page content rather than as the frame around it.
			 */}
			<header className="shrink-0 px-5 pb-2">
				<div className="flex h-11 items-center gap-2">
					<span className="text-ink-dim">
						<ConversationKindIcon kind={conversation.kind} />
					</span>
					<h2 className="min-w-0 flex-1 truncate font-semibold text-heading text-ink">
						{title(conversation)}
					</h2>
					{/* One retry per scope: while the body shows AuditFailure, the
					 * header's Refresh would be a second control for the same refetch. */}
					{!failedState(state) && (
						<Button
							ref={refreshButton}
							variant="ghost"
							size="sm"
							onClick={refresh}
						>
							<RefreshCw aria-hidden="true" />
							{t("ui.ownerAudit.refresh")}
						</Button>
					)}
				</div>
				<Alert
					variant="neutral"
					icon={<Eye aria-hidden="true" />}
					className={cn(NOTICE_BAND, "items-start border-transparent")}
				>
					{/* Two sentences, one paragraph. The gap is a margin, not a typed
					 * space, so scripts that set sentences without one keep their own
					 * rhythm. */}
					<p className="text-body-sm text-ink-muted">
						<span>{t("ui.ownerAudit.read_only")}</span>
						<span className="ms-1">{t("ui.ownerAudit.disclosure")}</span>
					</p>
					{otherViewers.length > 0 && (
						/* A div, not a p: the names are a real list, and a list may
					   not sit inside a paragraph. */
						<div className="text-body-sm text-ink-muted">
							<span className="me-1">{t("ui.ownerAudit.viewers_label")}</span>
							<OwnerAuditViewers
								locale={locale}
								names={otherViewers.map((viewer, index) => ({
									key: `${viewer.account_id}:${viewer.agent_member_key}:${index}`,
									name:
										viewer.display_label || t("ui.ownerAudit.unknown_sender"),
								}))}
							/>
						</div>
					)}
				</Alert>
			</header>
			{/* Window scope belongs outside the scrolling transcript: the reader
			 * opens at the newest row, but must see the cutoff at every position.
			 * A reserved flex row cannot cover messages or membership notices. */}
			{state === "ready" && hasMore && (
				<aside className="flex shrink-0 flex-wrap items-center gap-x-2 border-b border-hairline px-5 py-2">
					<p className="text-meta text-ink-dim">
						{t("ui.ownerAudit.page_cutoff")}
					</p>
					<Button
						variant="ghost"
						size="sm"
						onClick={loadMore}
						disabled={loadingMore}
					>
						{t("ui.ownerAudit.older")}
					</Button>
				</aside>
			)}
			{/* No horizontal padding here: the shared list's rows carry the column's
			 * own 20px gutter (and their hover band runs edge to edge), so every
			 * other child takes the same `px-5` itself. */}
			<div
				ref={viewportRef}
				data-audit-timeline
				/* Bottom-only fade: `<TeamBridgeMessageList>` renders `sticky top-2`
				 * day pills that would otherwise dim inside the top fade band. */
				data-lo-pane-edge-cues="bottom"
				className="min-h-0 flex-1 overflow-auto pb-5"
				style={{ overflowAnchor: "none" }}
			>
				<div className="min-h-full">
					{state === "loading" ? (
						<output className="block px-5 py-8 text-body-sm text-ink-muted">
							{t("ui.ownerAudit.loading")}
						</output>
					) : failedState(state) ? (
						<div className="py-4">
							<AuditFailure state={state} retry={retry} inset="px-5" />
						</div>
					) : (
						<>
							{messages.length === 0 ? (
								<p className="px-5 py-8 text-body-sm text-ink-muted">
									{t("ui.ownerAudit.empty_history")}
								</p>
							) : (
								<AuditTranscript
									attachmentScope={readScope}
									conversation={conversation}
									messages={messages}
									people={people}
									highlightId={highlightMessageId}
									renderReplies={
										readScope
											? (message) => (
													<TeamBridgeThreadRow
														message={message}
														locale={locale}
														expanded={rootId === message.id}
														onOpen={() => {
															timeline.hold();
															setThreadFocusId(undefined);
															setSelectedRootId(message.id);
														}}
													/>
												)
											: undefined
									}
								/>
							)}
							<OwnerAuditWindowEnd conversation={conversation} />
						</>
					)}
				</div>
			</div>
			{/* History controls belong to the ready transcript, not a retained
			 * window behind a refusal or the failure UI's single retry. */}
			{state === "ready" &&
				(!latestPageAvailable ? (
					<Button className="absolute bottom-4 right-4" onClick={refresh}>
						{t("ui.ownerAudit.refresh")}
					</Button>
				) : timeline.newMessages > 0 ? (
					<Button className="absolute bottom-4 right-4" onClick={timeline.pin}>
						{t("ui.teamBridge.notify.count", { count: timeline.newMessages })}
					</Button>
				) : null)}
		</section>
	);
	return (
		// The host reading column already spent the macOS window clearance.
		<div className="@container/bridge relative flex min-h-0 min-w-0 flex-1 [--panel-top-pad:0px]">
			{transcript}
			{readScope && rootId && (
				<TeamBridgeThreadDock>
					<TeamBridgeThreadReader
						key={rootId}
						onClose={() => {
							setSelectedRootId(null);
							setThreadFocusId(undefined);
						}}
						restoreFocusTo={restoreThreadFocus}
					>
						<AuditReplies
							scope={readScope}
							conversation={conversation}
							rootId={rootId}
							people={people}
							refreshRef={refreshThread}
							focusId={threadFocusId}
						/>
					</TeamBridgeThreadReader>
				</TeamBridgeThreadDock>
			)}
		</div>
	);
}

const EMPTY_PEOPLE: readonly TeamBridgeDirectoryMember[] = [];

function AuditReplies({
	scope,
	conversation,
	rootId,
	people,
	refreshRef,
	focusId,
}: {
	scope: OwnerAuditScope;
	conversation: OwnerAuditConversation;
	rootId: string;
	people: readonly TeamBridgeDirectoryMember[];
	refreshRef: Ref<() => void>;
	focusId?: string;
}) {
	const viewport = useRef<HTMLDivElement>(null);
	const pinnedGetter = useRef<() => boolean>(() => true);
	const landedFocus = useRef<string | undefined>(undefined);
	const [highlightId, setHighlightId] = useState<string | null>(null);
	const query = useOwnerAuditReplies(
		scope,
		conversation.id,
		rootId,
		(page) => replyPageOutsideViewport(page, viewport.current),
		() => pinnedGetter.current(),
	);
	const state = query.auditAuthRequired
		? "auth"
		: query.isPending
			? "loading"
			: query.isError && !query.keepWindowOnError
				? auditFailureState(query.error)
				: "ready";
	// The audited reply read establishes the authority for BOTH root and replies.
	// An error must not fall back to a member root or a retained audit snapshot.
	const root = state === "ready" ? query.data?.pages[0]?.root : undefined;
	const timeline = useStickToBottom({
		resetKey: `${scope.accountId}:${scope.tenantId}:${conversation.id}:${rootId}:${query.mode}:${state}`,
		contentKey: `${query.replies.length}:${query.replies.at(-1)?.id ?? ""}`,
		scrollElement: "root",
		preserveAnchor: true,
		rowIds: query.replies.map((row) => row.id),
		rowSelector: "[data-thread-replies] [data-message-id]",
		liveEdgeAvailable: query.latestPageAvailable,
	});
	pinnedGetter.current = timeline.isPinned;
	const combinedRef = useMemo(
		() => composeRefs(timeline.rootRef, viewport),
		[timeline.rootRef],
	);
	const refresh = () => void query.resetLatest();
	useImperativeHandle(refreshRef, () => refresh);
	const count = root?.reply_count ?? query.replies.length;
	const more = useCallback(() => {
		timeline.hold();
		void query.fetchNextPage();
	}, [timeline.hold, query.fetchNextPage]);
	useEffect(() => {
		if (!highlightId) return;
		const timer = setTimeout(() => setHighlightId(null), JUMP_HIGHLIGHT_MS);
		return () => clearTimeout(timer);
	}, [highlightId]);
	const replyMissingFocus = Boolean(
		focusId &&
			root?.id !== focusId &&
			!query.replies.some((row) => row.id === focusId),
	);
	const pageCount = query.data?.pages.length ?? 0;
	// Mirror `TeamBridgeThreadPane`: cap auto-seeking at the 6-page window so a
	// missing or older target neither evicts the newest replies nor loops on
	// `CancelledError({ revert: true })` when `canEvict` protects visible rows.
	const canSeek = pageCount < THREAD_WINDOW_PAGES;
	const replyHold = timeline.hold;
	useEffect(() => {
		if (!focusId || state !== "ready" || landedFocus.current === focusId)
			return;
		const element = [
			...(viewport.current?.querySelectorAll<HTMLElement>(
				"[data-message-id]",
			) ?? []),
		].find((node) => node.dataset.messageId === focusId);
		if (element) {
			landedFocus.current = focusId;
			replyHold();
			element.scrollIntoView?.({ block: "center" });
			setHighlightId(focusId);
		} else if (
			replyMissingFocus &&
			pageCount < THREAD_WINDOW_PAGES &&
			query.hasNextPage &&
			!query.isFetchingNextPage &&
			!query.isError
		) {
			more();
		}
	}, [
		focusId,
		state,
		replyMissingFocus,
		pageCount,
		query.hasNextPage,
		query.isFetchingNextPage,
		query.isError,
		replyHold,
		more,
	]);
	return (
		<>
			{replyMissingFocus &&
				state === "ready" &&
				!query.isFetchingNextPage &&
				!query.keepWindowOnError &&
				!query.isError &&
				(!query.hasNextPage || !canSeek) && (
					<output
						data-thread-target-missing=""
						className="px-5 py-2 text-meta text-ink-muted"
					>
						{t("ui.teamBridge.schedule.edit_body")} ·{" "}
						{t("ui.common.forms.searchable_select.no_matches")}
					</output>
				)}
			{query.mode === "legacy" && state === "ready" && (
				<p className="px-5 py-2 text-meta text-ink-dim">
					{t("ui.teamBridge.replies.legacy_window")}
				</p>
			)}
			<div
				ref={combinedRef}
				className="min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto"
				data-audit-reply-window
			>
				{root && (
					<>
						<AuditTranscript
							attachmentScope={scope}
							conversation={conversation}
							messages={[root]}
							people={people}
							density="compact"
							highlightId={highlightId}
						/>
						{count > 0 && (
							<p className="px-5 py-3 text-meta text-ink-dim">
								{t("ui.teamBridge.replies.count", { count })}
							</p>
						)}
					</>
				)}
				{query.mode === "desc" && state === "ready" && query.hasNextPage && (
					<Button
						variant="ghost"
						size="sm"
						disabled={query.isFetchingNextPage}
						onClick={more}
						className="mx-5 my-2"
					>
						{t("ui.ownerAudit.older_replies")}
					</Button>
				)}
				<div data-thread-replies>
					{state === "loading" ? (
						<output className="block px-5 py-6 text-meta text-ink-muted">
							{t("ui.ownerAudit.loading")}
						</output>
					) : failedState(state) ? (
						<div className="py-4">
							<AuditFailure state={state} retry={refresh} inset="px-5" />
						</div>
					) : query.replies.length === 0 ? (
						<p className="px-5 py-6 text-body-sm text-ink-muted">
							{t("ui.ownerAudit.empty_replies")}
						</p>
					) : (
						<AuditTranscript
							attachmentScope={scope}
							conversation={conversation}
							messages={query.replies}
							people={people}
							density="compact"
							highlightId={highlightId}
						/>
					)}
				</div>
				{query.mode === "legacy" && state === "ready" && query.hasNextPage && (
					<Button
						variant="ghost"
						size="sm"
						disabled={query.isFetchingNextPage}
						onClick={more}
						className="mx-5 my-2"
					>
						{t("ui.ownerAudit.more")}
					</Button>
				)}
			</div>
			{/* A takeover hides conversation Refresh, so the thread has its own.
			 * Reserve the footer while loading; never insert it above a held anchor. */}
			{!failedState(state) && (
				<div className="flex shrink-0 flex-wrap items-center gap-x-2 px-4 py-2">
					<Button
						variant="ghost"
						size="sm"
						aria-disabled={state === "loading"}
						onClick={() => {
							if (state !== "loading") refresh();
						}}
					>
						<RefreshCw aria-hidden="true" />
						{t("ui.ownerAudit.refresh")}
					</Button>
					{query.latestPageAvailable && timeline.newMessages > 0 && (
						<Button variant="ghost" size="sm" onClick={timeline.pin}>
							{t("ui.teamBridge.notify.count", { count: timeline.newMessages })}
						</Button>
					)}
				</div>
			)}
			{showOlderPageFailure(query) && (
				<div className="py-2">
					<AuditFailure
						state={auditFailureState(query.error)}
						retry={more}
						inset="px-5"
					/>
				</div>
			)}
		</>
	);
}

function OwnerAuditPanel({
	scope,
	conversation,
	initialThreadId,
	initialMessageId,
	deepLinkKey,
}: {
	scope: OwnerAuditScope;
	conversation: OwnerAuditConversation;
	initialThreadId?: string;
	initialMessageId?: string;
	deepLinkKey?: string;
}) {
	const scrollHostRef = useRef<HTMLDivElement>(null);
	const query = useOwnerAuditMessages(scope, conversation.id, (page) => {
		const host = scrollHostRef.current;
		if (!host) return false;
		const box = host.getBoundingClientRect();
		const dropping = new Set(page.messages.map((message) => message.id));
		return ![...host.querySelectorAll<HTMLElement>("[data-message-id]")].some(
			(row) => {
				const rect = row.getBoundingClientRect();
				return (
					dropping.has(row.dataset.messageId ?? "") &&
					rect.bottom > box.top &&
					rect.top < box.bottom
				);
			},
		);
	});
	/* The same directory read (and cache entry) the member view uses for this
	   organization, so names usually arrive with no extra request. Its failure
	   is not this panel's failure: the transcript falls back to stored labels. */
	const directory = useTeamBridgeDirectory(
		conversation.tenant_id,
		true,
		scope.accountId,
	);
	const people = directory.data?.members ?? EMPTY_PEOPLE;
	return (
		<OwnerAuditPanelView
			attachmentScope={scope}
			conversation={conversation}
			messages={ownerAuditChronology(
				query.data?.pages.map((page) => page.messages) ?? [],
			)}
			state={readState(query)}
			retry={() => void query.refetchLatest()}
			latestPageAvailable={query.data?.pageParams[0] === undefined}
			scrollHostRef={scrollHostRef}
			hasMore={query.hasNextPage}
			loadingMore={query.isFetchingNextPage}
			loadMore={() => void query.fetchNextPage()}
			readerAccountId={scope.accountId}
			people={people}
			initialThreadId={initialThreadId}
			initialMessageId={initialMessageId}
			deepLinkKey={deepLinkKey}
		/>
	);
}

/**
 * The section's own header: what this list IS, in the rail.
 *
 * Extracted so the slot and the Storybook story render the SAME chrome. The
 * story used to compose its own heading, which meant the frames showed a
 * heading the app does not ship — invisible to every other check, and exactly
 * the kind of drift a design review catches in one glance.
 */
export function OwnerAuditSectionHeader() {
	useI18nLocale();
	return (
		<>
			<h2 className="px-2 py-2 font-medium text-meta text-ink-dim tracking-wide">
				{t("ui.ownerAudit.title")}
			</h2>
			<p className="px-2 pb-2 text-meta text-ink-dim">
				{t("ui.ownerAudit.read_only")}
			</p>
		</>
	);
}

export type OwnerAuditSlot = {
	active: boolean;
	clear: () => void;
	panel: ReactNode;
	rail: (beforeSelect: () => void) => ReactNode;
};

/** The selected audit row never enters TeamBridgeTarget or the member list.
 * Account remount + scope identity remove stale selection before a new tenant
 * can render. The caller clears human selection to suppress its read marker. */
export function useOwnerAuditSurface({
	accountId,
	enabled,
	scopeKey,
	organizations,
	organizationsPending = false,
	onSelect,
	deepLink = null,
	onClearDeepLink,
}: {
	accountId?: string;
	enabled: boolean;
	scopeKey: string;
	organizations: { tenantId: string; name: string }[];
	organizationsPending?: boolean;
	onSelect: () => void;
	deepLink?: TeamBridgeAuditTarget | null;
	onClearDeepLink?: () => void;
}): OwnerAuditSlot | undefined {
	const [selection, setSelection] = useState<{
		scopeKey: string;
		conversation: OwnerAuditConversation;
	} | null>(null);
	const deepLinkOrg =
		enabled && accountId && deepLink
			? organizations.find((org) => org.tenantId === deepLink.tenantId)
			: undefined;
	// Share the rail's exact Owner Audit conversations cache key for this org so
	// resolving an audit deep link never doubles requests or touches member state.
	const deepLinkQuery = useOwnerAuditConversations(
		{
			accountId: accountId ?? "",
			tenantId: deepLinkOrg?.tenantId ?? "",
		},
		Boolean(enabled && accountId && deepLinkOrg),
	);
	const matchedDeepLink =
		deepLink && deepLinkOrg
			? deepLinkQuery.data?.pages
					.flatMap((page) => page.conversations)
					.find(
						(row) =>
							row.id === deepLink.conversationId &&
							row.tenant_id === deepLinkOrg.tenantId,
					)
			: undefined;
	const deepLinkPages = deepLinkQuery.data?.pages.length ?? 0;
	const deepLinkCanPage =
		Boolean(deepLinkOrg) &&
		!matchedDeepLink &&
		!deepLinkQuery.auditAuthRequired &&
		!deepLinkQuery.isError &&
		deepLinkQuery.hasNextPage &&
		deepLinkPages < THREAD_WINDOW_PAGES;
	const {
		fetchNextPage: fetchDeepLinkNext,
		isFetchingNextPage: fetchingDeepLinkNext,
	} = deepLinkQuery;
	useEffect(() => {
		if (deepLinkCanPage && !fetchingDeepLinkNext) {
			void fetchDeepLinkNext();
		}
	}, [deepLinkCanPage, fetchingDeepLinkNext, fetchDeepLinkNext]);
	const selected =
		selection?.scopeKey === scopeKey &&
		organizations.some(
			(org) => org.tenantId === selection.conversation.tenant_id,
		)
			? selection.conversation
			: null;
	if (!enabled || !accountId) return undefined;
	const activeConversation = deepLink ? (matchedDeepLink ?? null) : selected;
	// Only stay in loading for an unresolved org while memberships are still
	// pending: foreign/unknown `?tenant=` links and settled 0-org accounts must
	// resolve to `not-found`. Likewise, `auditAuthRequired` disables the query
	// (`isPending: true`), so it must not shadow the `auth` failure state.
	const deepLinkPending = Boolean(
		deepLink &&
			!matchedDeepLink &&
			(deepLinkOrg
				? !deepLinkQuery.auditAuthRequired &&
					!deepLinkQuery.isError &&
					(deepLinkQuery.isPending || deepLinkCanPage)
				: organizationsPending),
	);
	const deepLinkFailure: AuditFailureState = deepLinkQuery.auditAuthRequired
		? "auth"
		: deepLinkOrg && deepLinkQuery.isError
			? auditFailureState(deepLinkQuery.error)
			: "not-found";
	const deepLinkKey = deepLink
		? JSON.stringify([
				deepLink.tenantId,
				deepLink.conversationId,
				deepLink.threadId ?? null,
				deepLink.messageId ?? null,
			])
		: undefined;
	return {
		active: activeConversation !== null || Boolean(deepLink),
		clear: () => {
			setSelection(null);
			onClearDeepLink?.();
		},
		panel: activeConversation ? (
			<OwnerAuditPanel
				key={`${accountId}:${activeConversation.tenant_id}:${activeConversation.id}`}
				scope={{ accountId, tenantId: activeConversation.tenant_id }}
				conversation={activeConversation}
				initialThreadId={deepLink?.threadId}
				initialMessageId={deepLink?.messageId}
				deepLinkKey={deepLinkKey}
			/>
		) : deepLink ? (
			<section
				className="relative flex min-h-0 min-w-0 flex-1 flex-col bg-canvas"
				aria-label={t("ui.ownerAudit.title")}
			>
				{deepLinkPending ? (
					<output className="block px-5 py-8 text-body-sm text-ink-muted">
						{t("ui.ownerAudit.loading")}
					</output>
				) : (
					<div className="py-4">
						<AuditFailure
							state={deepLinkFailure}
							retry={() => {
								// TanStack Query v5 `.refetch()` runs `queryFn` even when
								// `enabled: false`, which would issue `tenant_id: ""`.
								if (deepLinkOrg && !deepLinkQuery.auditAuthRequired)
									void deepLinkQuery.refetch();
							}}
							inset="px-5"
						/>
					</div>
				)}
			</section>
		) : null,
		rail: (beforeSelect) => (
			/*
			 * THE SHARED SIDEBAR INSET (operator, 2026-11-04): this section used to
			 * carry none, so its rows' marks sat at 8px and its header at 12px while
			 * every other band of the rail put them at 16px.
			 */
			<section
				className={cn("mt-4", SIDEBAR_INSET)}
				aria-label={t("ui.ownerAudit.title")}
			>
				<OwnerAuditSectionHeader />
				{organizations.map((organization, index) => (
					<div key={`${accountId}:${organization.tenantId}`}>
						{/*
						 * THE SHARED GROUP HEADER, not a hand-written `h3` (design round 1,
						 * D5). This section is one of the three places the organization is
						 * stated, so it must move with the other two when the treatment
						 * changes - it just did, gaining D2's spacing above a non-first
						 * group and D3's `title` for a truncated name.
						 */}
						{organizations.length > 1 && (
							<RailGroupHeader
								id={`team-bridge-audit-org-${organization.tenantId}`}
								name={organization.name}
								first={index === 0}
							/>
						)}
						<OwnerAuditRail
							scope={{ accountId, tenantId: organization.tenantId }}
							selectedId={
								activeConversation?.tenant_id === organization.tenantId
									? activeConversation.id
									: undefined
							}
							onSelect={(conversation) => {
								beforeSelect();
								onSelect();
								onClearDeepLink?.();
								setSelection({ scopeKey, conversation });
							}}
						/>
					</div>
				))}
			</section>
		),
	};
}
