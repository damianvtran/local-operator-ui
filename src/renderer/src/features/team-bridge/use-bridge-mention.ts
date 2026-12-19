import { DesktopControlError } from "@shared/api/local-operator/desktop-api";
import {
	desktopFeatureEnabled,
	desktopFeatureState,
	useDesktopCapabilities,
} from "@shared/api/local-operator/desktop-hooks";
import { TeamBridgeApi } from "@shared/api/local-operator/team-bridge-api";
import { TeamBridgeOwnerAuditApi } from "@shared/api/local-operator/team-bridge-owner-audit-api";
import {
	observedRadientAuthority,
	radientAuthoritySnapshot,
	useObservedRadientAuthority,
} from "@shared/hooks/radient-account-authority";
import { t } from "@shared/i18n";
import {
	isCancelledError,
	useInfiniteQuery,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import type { AgentMessagesStatus } from "../../../../shared/agent-messages-contract";
import type { TeamBridgeMessage } from "../../../../shared/team-bridge-contract";
import { teamBridgeOpenPath } from "../../../../shared/team-bridge-notify";
import type {
	OwnerAuditConversation,
	OwnerAuditMessage,
} from "../../../../shared/team-bridge-owner-audit-contract";
import type { BridgeMention } from "./bridge-mention";
import { teamBridgeAlertCard } from "./team-bridge-alert-model";
import { sanitizeAlertInline } from "./team-bridge-alert-parser";
import { teamBridgePreviewText } from "./team-bridge-banner-format";
import { teamBridgeAuditOpenPath } from "./team-bridge-deep-link";
import {
	TEAM_BRIDGE_ALL_SCOPE,
	conversationTitle,
	hubTenantList,
	teamBridgeEligibility,
} from "./team-bridge-model";
import {
	assertBridgeReadOwner,
	bridgeStatusAuthority,
	captureBridgeStatusAuthority,
	readForBridgeOwner,
} from "./team-bridge-owner";
import {
	ownerAuditMessageAdmittedForPreview,
	ownerAuditTitle,
	ownerAuditToBridgeMessage,
} from "./team-bridge-owner-audit-model";
import { teamBridgeThreadsAvailable } from "./team-bridge-thread-gate";
import { loadThreadPage } from "./team-bridge-thread-read";
import {
	syncHubConversationCapabilities,
	teamBridgeKeys,
	useBridgeConversationLookup,
	useTeamBridgeConversations,
	useTeamBridgeStatus,
} from "./use-team-bridge";
import {
	THREAD_POLL_MS,
	THREAD_WINDOW_PAGES,
	unsupportedReplyWindow,
} from "./use-thread-reply-window";

// Never keep a second thread history in the transcript. Only the integration
// root can supply a status, never the authored label, a reply or a cached body.
export function bridgeRootSummary(
	root: TeamBridgeMessage,
	selected?: TeamBridgeMessage,
) {
	// The full reader can recover a missing title by parsing vendor prose.
	// A preview must not promote a withheld body or a diagnostic line to a title.
	const card = teamBridgeAlertCard({
		...root,
		body: root.body === null ? null : "",
	});
	return {
		sender: sanitizeAlertInline(selected?.sender.display_label),
		excerpt:
			selected && canPreview(selected)
				? teamBridgePreviewText(selected.body)
				: null,
		replies: root.reply_count,
		alert: card && {
			status: card.status,
			severity: card.severity,
			group: !!card.group,
			test: card.isTest,
			headline: card.headline,
			service: card.context.service,
			environment: card.context.environment,
		},
	};
}

// The notification formatter already strips Markdown, controls and bidi
// overrides and bounds the snippet by grapheme. Do not use it for vendor
// diagnostics, pending screening, held deliveries or an unadmitted body.
function canPreview(message: TeamBridgeMessage) {
	const counts = message.delivery_summary;
	return (
		(message.origin === "human" || message.origin === "agent") &&
		message.body !== null &&
		!message.alert_meta &&
		!counts?.held &&
		!counts?.screening &&
		!counts?.not_reviewed &&
		!message.delivery_states?.some(
			(delivery) => delivery.state === "held" || delivery.hold_class,
		)
	);
}

type RootSummary = ReturnType<typeof bridgeRootSummary>;
type Preview = Pick<RootSummary, "sender" | "excerpt">;
type CardResult =
	| { preview: Preview; error?: false }
	| { error: true; preview?: undefined };
type MentionSummaryData = Omit<RootSummary, keyof Preview> & {
	resolvedRootId: string;
	/** True only when the mention's own `rootId` segment resolved to a reply
	 * (a 2-segment `bridge://<cid>/<reply_id>` link). Never set for a 3-segment
	 * hover on a shared root cache, so sibling root pills keep their root icon
	 * and click target. */
	isReply: boolean;
};

// Any duplicate's observer can win the next poll. Route only the excerpt (or
// a reply-scoped lookup error) to the open card, by the actual Query instance
// (client + owner epoch + root). Neither a second status nor a message body
// lives in the shared cache.
const previews = new WeakMap<
	object,
	{
		replyId?: string;
		publish: (result: CardResult) => void;
	}
>();

type AuditCursorMap = Record<string, string | null | undefined>;
type AuditLookupPage = {
	conversations: OwnerAuditConversation[];
	nextCursors: Record<string, string | null>;
};

const AUTHORITY_ERRORS = new Set([
	"Account authority changed",
	"Account authority unresolved",
	"Team Bridge read owner changed",
	"Team Bridge read authority changed",
	"Owner audit authority changed",
	"Inactive Owner Audit mention lookup",
]);

function isAuthorityFailure(error: unknown): boolean {
	return (
		isCancelledError(error) ||
		(error instanceof Error && AUTHORITY_ERRORS.has(error.message))
	);
}

/** Validate an audited thread response before admitting it into a mention chip:
 * mirrors `assertThreadPage`, rejecting mismatched conversation/root rows. */
function assertOwnerAuditThreadPage(
	page: { root: OwnerAuditMessage; replies: OwnerAuditMessage[] },
	target: { conversationId: string; rootId: string },
) {
	if (
		page.root.id !== target.rootId ||
		page.root.conversation_id !== target.conversationId ||
		page.root.thread_root_id ||
		page.replies.some(
			(reply) =>
				reply.conversation_id !== target.conversationId ||
				reply.thread_root_id !== target.rootId,
		)
	) {
		throw new Error("Thread response identity mismatch");
	}
	return page;
}

class MessageLookupMismatchError extends Error {}

function isReplyScopedLookupFailure(error: unknown): boolean {
	return (
		error instanceof MessageLookupMismatchError ||
		(error instanceof DesktopControlError && error.status === 404)
	);
}

/** Validate a single-message `{ root, message }` lookup before admitting it
 * into a mention chip: rejects cross-conversation rows, reply-shaped roots,
 * root/message mismatches, and 3-segment links whose reply belongs to another
 * thread root. */
function assertMessageLookup<
	M extends {
		id: string;
		conversation_id: string;
		thread_root_id?: string | null;
	},
>(
	lookup: { root: M; message: M },
	target: {
		conversationId: string;
		targetId: string;
		expectedRootId?: string;
	},
) {
	const { root, message } = lookup;
	const rootMatches = message.thread_root_id
		? message.thread_root_id !== message.id &&
			root.id === message.thread_root_id
		: root.id === message.id;
	if (
		message.id !== target.targetId ||
		message.conversation_id !== target.conversationId ||
		root.conversation_id !== target.conversationId ||
		root.thread_root_id ||
		!rootMatches ||
		(target.expectedRootId !== undefined &&
			(root.id !== target.expectedRootId ||
				message.thread_root_id !== target.expectedRootId))
	) {
		throw new MessageLookupMismatchError("Message lookup identity mismatch");
	}
	return lookup;
}

/** Fallback thread reader when the backend predates `team_bridge_message_lookup`:
 * reads the root (`limit: 1`) when closed/root-targeted, or walks up to
 * `THREAD_WINDOW_PAGES` 50-reply pages (retrying legacy ascending on 422
 * `invalid_request` and stopping on invalid/non-monotonic/cyclic cursors) to
 * locate a 3-segment reply target. */
async function readThreadPageForMention<M extends { id: string }>(
	fetchPage: (
		afterSeq: number | undefined,
		window: { beforeSeq?: number; order?: "asc" | "desc"; limit: 1 | 50 },
	) => Promise<{
		root: M;
		replies: M[];
		has_more?: boolean;
		next_before_seq?: number | null;
		next_after_seq?: number | null;
		order?: "asc" | "desc";
	}>,
	replyId: string | undefined,
	signal: AbortSignal,
	checkCurrent?: () => void,
): Promise<{ root: M; selected?: M }> {
	if (!replyId) {
		const page = await fetchPage(undefined, { limit: 1 });
		signal.throwIfAborted();
		checkCurrent?.();
		return { root: page.root, selected: page.root };
	}
	let descending = true;
	let page: {
		root: M;
		replies: M[];
		has_more?: boolean;
		next_before_seq?: number | null;
		next_after_seq?: number | null;
		order?: "asc" | "desc";
	};
	try {
		page = await fetchPage(undefined, { order: "desc", limit: 50 });
	} catch (error) {
		// Older runtimes predate `order=desc` on replies routes and refuse it with
		// 422 invalid_request; retry without `order` in legacy ascending mode.
		if (!unsupportedReplyWindow(error)) throw error;
		signal.throwIfAborted();
		checkCurrent?.();
		descending = false;
		page = await fetchPage(undefined, { limit: 50 });
	}
	signal.throwIfAborted();
	checkCurrent?.();
	if (
		descending &&
		(page.order === "asc" ||
			(page.order !== "desc" &&
				page.next_before_seq == null &&
				page.next_after_seq != null))
	) {
		descending = false;
	}
	let selected = page.replies.find((reply) => reply.id === replyId);
	const seenCursors = new Set<number>();
	let prevCursor: number | undefined;
	for (
		let pagesRead = 1;
		!selected && pagesRead < THREAD_WINDOW_PAGES && page.has_more;
		pagesRead += 1
	) {
		const cursor = descending ? page.next_before_seq : page.next_after_seq;
		const validCursor =
			typeof cursor === "number" &&
			Number.isSafeInteger(cursor) &&
			(descending ? cursor > 0 : cursor >= 0) &&
			(prevCursor === undefined ||
				(descending ? cursor < prevCursor : cursor > prevCursor));
		if (!validCursor || seenCursors.has(cursor)) break;
		seenCursors.add(cursor);
		prevCursor = cursor;
		signal.throwIfAborted();
		checkCurrent?.();
		page = descending
			? await fetchPage(undefined, {
					order: "desc",
					beforeSeq: cursor,
					limit: 50,
				})
			: await fetchPage(cursor, { limit: 50 });
		signal.throwIfAborted();
		checkCurrent?.();
		selected = page.replies.find((reply) => reply.id === replyId);
	}
	return { root: page.root, selected };
}

/**
 * Shared, bounded Owner Audit lookup across visible mentions under one signed-in
 * authority. Runs ONLY after the human member list + continuation have settled
 * without a match, searches ONLY the signed-in account's eligible organizations
 * (never a tenant from the link), caps paging at `THREAD_WINDOW_PAGES` per org,
 * and keeps all cache entries isolated under `["team-bridge", "owner-audit", …]`
 * with `gcTime: 0`.
 */
function useOwnerAuditConversationLookup({
	enabled,
	accountId,
	token,
	bridgeToken,
	tenantIds,
	conversationId,
	statusCurrent,
}: {
	enabled: boolean;
	accountId: string | undefined;
	token: string;
	bridgeToken: string;
	tenantIds: readonly string[];
	conversationId: string;
	statusCurrent: () => boolean;
}) {
	const client = useQueryClient();
	const tenantKey = tenantIds.join("\u0000");
	const queryKey = useMemo(
		() =>
			[
				"team-bridge",
				"owner-audit",
				"mention-lookup",
				accountId,
				token,
				bridgeToken,
				tenantKey,
			] as const,
		[accountId, token, bridgeToken, tenantKey],
	);
	const initialPageParam = useMemo(
		() =>
			Object.fromEntries(
				tenantIds.map((tenantId) => [tenantId, undefined]),
			) as AuditCursorMap,
		[tenantIds],
	);
	const query = useInfiniteQuery<
		AuditLookupPage,
		Error,
		{ pages: AuditLookupPage[]; pageParams: AuditCursorMap[] },
		typeof queryKey,
		AuditCursorMap
	>({
		queryKey,
		enabled: enabled && Boolean(accountId) && tenantIds.length > 0,
		gcTime: 0,
		staleTime: Number.POSITIVE_INFINITY,
		retry: false,
		refetchOnWindowFocus: false,
		refetchOnReconnect: false,
		initialPageParam,
		queryFn: async ({ pageParam, signal }) => {
			signal.throwIfAborted();
			if (!accountId || !statusCurrent())
				throw new Error("Inactive Owner Audit mention lookup");
			const entries = tenantIds
				.map((tenantId) => [tenantId, pageParam[tenantId]] as const)
				.filter(
					(entry): entry is readonly [string, string | undefined] =>
						entry[1] !== null,
				);
			const nextCursors: Record<string, string | null> = Object.fromEntries(
				tenantIds.map((tenantId) => [tenantId, null]),
			);
			const conversations: OwnerAuditConversation[] = [];
			const settled = await Promise.allSettled(
				entries.map(([tenantId, cursor]) =>
					readForBridgeOwner(client, accountId, () =>
						TeamBridgeOwnerAuditApi.conversations(
							{ accountId, tenantId },
							cursor,
						),
					).then((page) => ({ tenantId, page })),
				),
			);
			signal.throwIfAborted();
			if (!statusCurrent())
				throw new Error("Inactive Owner Audit mention lookup");
			let succeeded = 0;
			let firstError: unknown;
			for (const outcome of settled) {
				if (outcome.status === "rejected") {
					if (isAuthorityFailure(outcome.reason)) throw outcome.reason;
					firstError ??= outcome.reason;
					continue;
				}
				succeeded += 1;
				const { tenantId, page } = outcome.value;
				// Reject cross-tenant rows even if a malformed upstream mixes orgs.
				for (const item of page.conversations) {
					if (item.tenant_id === tenantId) conversations.push(item);
				}
				nextCursors[tenantId] =
					page.has_more && page.next_cursor ? page.next_cursor : null;
			}
			if (entries.length > 0 && succeeded === 0) throw firstError;
			return { conversations, nextCursors };
		},
		getNextPageParam: (last, pages, _previous, allParams) => {
			if (pages.length >= THREAD_WINDOW_PAGES) return undefined;
			const next: AuditCursorMap = {};
			let remaining = false;
			for (const tenantId of tenantIds) {
				const cursor = last.nextCursors[tenantId];
				if (cursor && !allParams.some((param) => param[tenantId] === cursor)) {
					next[tenantId] = cursor;
					remaining = true;
				} else {
					next[tenantId] = null;
				}
			}
			return remaining ? next : undefined;
		},
	});
	const row =
		enabled && query.isSuccess
			? query.data.pages
					.flatMap((page) => page.conversations)
					.find(
						(item) =>
							item.id === conversationId && tenantIds.includes(item.tenant_id),
					)
			: undefined;
	const pending =
		enabled && !row && !query.isError && (query.isPending || query.hasNextPage);
	const { fetchNextPage, isFetching } = query;
	const loaded = query.data?.pages.length;
	useEffect(() => {
		if (pending && loaded && !isFetching)
			void fetchNextPage({ cancelRefetch: false });
	}, [pending, loaded, isFetching, fetchNextPage]);
	return {
		row,
		pending,
		refresh: () => query.refetch({ cancelRefetch: false }),
		current: () =>
			Boolean(row) &&
			!pending &&
			statusCurrent() &&
			client.getQueryState(queryKey)?.status === "success" &&
			client.getQueryData(queryKey) === query.data,
	};
}

/** Mounted only in view. Member lookup always runs first using the shell's
 * account list; Owner Audit is a strictly gated fallback for agent-to-agent DMs
 * and agent-only channels. Neither path mutates timelines or read cursors. */
export function useBridgeMention(mention: BridgeMention, open: boolean) {
	const { conversationId, rootId, replyId } = mention;
	const client = useQueryClient();
	const { accountId, epoch, token } = useObservedRadientAuthority();
	const capabilities = useDesktopCapabilities();
	const capable =
		capabilities.isSuccess &&
		desktopFeatureEnabled(capabilities.data, "team_bridge_conversations") &&
		(capabilities.data?.features?.team_bridge_conversation_owner_guard ?? 0) >=
			1 &&
		(!rootId ||
			teamBridgeThreadsAvailable(
				desktopFeatureState(capabilities.data, "team_bridge_threads"),
			));
	const auditCapable =
		capable && (capabilities.data?.features?.team_bridge_owner_audit ?? 0) >= 1;
	const messageLookupCapable =
		capable &&
		(capabilities.data?.features?.team_bridge_message_lookup ?? 0) >= 1;
	const status = useTeamBridgeStatus(capable);
	// Cover the reversed cold-start race where another surface resolved status
	// while an earlier cold `/v1/capabilities` read was still in flight.
	useEffect(() => {
		if (!capabilities.isSuccess || capabilities.fetchStatus === "fetching")
			return;
		syncHubConversationCapabilities(
			client,
			accountId,
			status.data,
			status.dataUpdatedAt,
			capabilities.data,
		);
	}, [
		client,
		accountId,
		status.data,
		status.dataUpdatedAt,
		capabilities.isSuccess,
		capabilities.fetchStatus,
		capabilities.data,
	]);
	const ready =
		capable &&
		!!accountId &&
		status.isSuccess &&
		status.data.account_id === accountId &&
		status.data.state === "ready" &&
		status.data.local.enabled &&
		!teamBridgeEligibility(status.data);
	const list = useTeamBridgeConversations(
		TEAM_BRIDGE_ALL_SCOPE,
		ready,
		accountId,
	);
	const lookup = useBridgeConversationLookup(
		TEAM_BRIDGE_ALL_SCOPE,
		list,
		status.data,
		accountId,
		ready ? conversationId : undefined,
		"mention",
	);
	const { row } = lookup;
	const bridgeToken = JSON.stringify(bridgeStatusAuthority(status.data));
	const tenants = hubTenantList(status.data);
	// Never trust a tenant from the link itself: search ONLY the signed-in
	// account's eligible organizations from the hub status snapshot.
	const auditTenantIds = useMemo(() => {
		if (!ready || !auditCapable) return [];
		if (tenants) {
			return [
				...new Set(
					tenants
						.filter((tenant) => tenant.eligible)
						.map((tenant) => tenant.tenant_id),
				),
			].sort();
		}
		return status.data?.tenant_id ? [status.data.tenant_id] : [];
	}, [ready, auditCapable, tenants, status.data?.tenant_id]);
	const auditStatusCurrent = () =>
		Boolean(accountId) &&
		radientAuthoritySnapshot(client) === token &&
		observedRadientAuthority(client).accountId === accountId &&
		client.getQueryState(teamBridgeKeys.statusFor(accountId))?.status ===
			"success" &&
		JSON.stringify(
			bridgeStatusAuthority(
				client.getQueryData<AgentMessagesStatus>(
					teamBridgeKeys.statusFor(accountId),
				),
			),
		) === bridgeToken;
	// Member lookup ALWAYS settles first; Owner Audit never runs while the
	// member list or its continuation pages are pending, or after a member match.
	const auditEnabled =
		ready &&
		auditCapable &&
		list.isSuccess &&
		!row &&
		!lookup.pending &&
		!lookup.failed &&
		auditTenantIds.length > 0;
	const auditLookup = useOwnerAuditConversationLookup({
		enabled: auditEnabled,
		accountId,
		token,
		bridgeToken,
		tenantIds: auditTenantIds,
		conversationId,
		statusCurrent: auditStatusCurrent,
	});
	const auditRow = !row ? auditLookup.row : undefined;
	const isAudit = Boolean(auditRow);
	const tenantId = row?.tenant_id ?? auditRow?.tenant_id;
	const memberCurrent = () =>
		lookup.current() &&
		client.getQueryState(teamBridgeKeys.statusFor(accountId))?.status ===
			"success" &&
		client.getQueryData(teamBridgeKeys.statusFor(accountId)) === status.data;
	const current = () => (isAudit ? auditLookup.current() : memberCurrent());
	// Include lookup mode in the query key so cold-start promotion of
	// `team_bridge_message_lookup` (`false -> true`) switches immediately from a
	// failed `/replies` entry to O(1) lookup and recovers 2-segment reply pills.
	const lookupMode = messageLookupCapable ? "lookup" : "replies";
	const scope = useMemo(
		() =>
			isAudit
				? ([
						"team-bridge",
						"owner-audit",
						"mention",
						accountId,
						token,
						bridgeToken,
						tenantId,
						conversationId,
						rootId,
						lookupMode,
					] as const)
				: ([
						...teamBridgeKeys.all,
						"mention",
						token,
						tenantId,
						conversationId,
						rootId,
						lookupMode,
					] as const),
		[
			isAudit,
			accountId,
			token,
			bridgeToken,
			tenantId,
			conversationId,
			rootId,
			lookupMode,
		],
	);
	const [detail, setDetail] = useState<
		({ scope: typeof scope; replyId?: string } & CardResult) | undefined
	>();
	const activeDetail =
		open && detail?.scope === scope && detail.replyId === replyId
			? detail
			: undefined;
	const preview =
		activeDetail && !activeDetail.error ? activeDetail.preview : undefined;
	const previewError = Boolean(activeDetail?.error);
	const auditAgentAccountId = auditRow?.agent.account_id;
	const summary = useQuery<MentionSummaryData>({
		queryKey: scope,
		enabled: Boolean(tenantId && rootId),
		gcTime: 0,
		retry: false,
		refetchInterval: (query) =>
			query.state.status === "success" && (open || query.state.data?.alert)
				? THREAD_POLL_MS
				: false,
		queryFn: async ({ signal }) => {
			const query = client.getQueryCache().find({ queryKey: scope });
			if (!accountId || !tenantId || !rootId || !query || !current())
				throw new Error("Inactive Bridge mention");
			const card = previews.get(query);
			const buildAuditSelected = (raw: OwnerAuditMessage | undefined) =>
				raw
					? {
							...ownerAuditToBridgeMessage(raw),
							// Never promote held, rejected, unscreened, or withheld audit
							// text into a hover-card excerpt.
							...(!auditAgentAccountId ||
							!ownerAuditMessageAdmittedForPreview(raw, auditAgentAccountId)
								? { body: null }
								: {}),
						}
					: undefined;
			const readMessageLookup = async <
				M extends {
					id: string;
					conversation_id: string;
					thread_root_id?: string | null;
				},
			>(
				fetchMessage: (targetId: string) => Promise<{ root: M; message: M }>,
				toBridgeRoot: (raw: M) => TeamBridgeMessage,
				toBridgeSelected: (raw: M | undefined) => TeamBridgeMessage | undefined,
			): Promise<MentionSummaryData> => {
				const targetId = card?.replyId ?? rootId;
				const authorityHolds = captureBridgeStatusAuthority(client, accountId);
				try {
					const result = await readForBridgeOwner(client, accountId, async () =>
						assertMessageLookup(await fetchMessage(targetId), {
							conversationId,
							targetId,
							expectedRootId: card?.replyId ? rootId : undefined,
						}),
					);
					// A canceled IPC response can still arrive. Only the same open card
					// may take an excerpt, and only after the post-read owner fence.
					signal.throwIfAborted();
					if (isAudit && !current()) throw new Error("Inactive Bridge mention");
					const { sender, excerpt, ...root } = bridgeRootSummary(
						toBridgeRoot(result.root),
						toBridgeSelected(card ? result.message : undefined),
					);
					if (card && previews.get(query) === card)
						card.publish({ preview: { sender, excerpt } });
					return {
						...root,
						resolvedRootId: result.root.id,
						isReply: result.root.id !== rootId,
					};
				} catch (error) {
					// Keep 401/403/5xx/authority failures throwing on the shared root
					// query so revocations propagate across duplicates. Isolate only
					// 3-segment reply-specific 404s and root mismatches to the hovered
					// card so sibling root pills keep live alert status and polling.
					if (!card?.replyId || !isReplyScopedLookupFailure(error)) throw error;
					signal.throwIfAborted();
					assertBridgeReadOwner(client, accountId);
					if (!authorityHolds() || (isAudit && !current()))
						throw new Error("Team Bridge read authority changed");
					if (query.state.data !== undefined) {
						if (previews.get(query) === card) card.publish({ error: true });
						return query.state.data as MentionSummaryData;
					}
					const rootResult = await readForBridgeOwner(
						client,
						accountId,
						async () =>
							assertMessageLookup(await fetchMessage(rootId), {
								conversationId,
								targetId: rootId,
							}),
					);
					signal.throwIfAborted();
					if (isAudit && !current()) throw new Error("Inactive Bridge mention");
					if (previews.get(query) === card) card.publish({ error: true });
					const {
						sender: _sender,
						excerpt: _excerpt,
						...root
					} = bridgeRootSummary(toBridgeRoot(rootResult.root), undefined);
					return {
						...root,
						resolvedRootId: rootResult.root.id,
						isReply: rootResult.root.id !== rootId,
					};
				}
			};
			if (isAudit) {
				if (messageLookupCapable) {
					return readMessageLookup(
						(targetId) =>
							TeamBridgeOwnerAuditApi.message(
								{ accountId, tenantId },
								conversationId,
								targetId,
							),
						ownerAuditToBridgeMessage,
						buildAuditSelected,
					);
				}
				const auditTarget = { conversationId, rootId };
				const { root: rawRoot, selected: rawSelected } =
					await readThreadPageForMention(
						(afterSeq, window) =>
							readForBridgeOwner(client, accountId, async () =>
								assertOwnerAuditThreadPage(
									await TeamBridgeOwnerAuditApi.replies(
										{ accountId, tenantId },
										conversationId,
										rootId,
										afterSeq,
										window,
									),
									auditTarget,
								),
							),
						card?.replyId,
						signal,
						() => {
							if (!current()) throw new Error("Inactive Bridge mention");
						},
					);
				const rootMsg = ownerAuditToBridgeMessage(rawRoot);
				const selectedMsg = buildAuditSelected(card ? rawSelected : undefined);
				const { sender, excerpt, ...root } = bridgeRootSummary(
					rootMsg,
					selectedMsg,
				);
				if (card && previews.get(query) === card)
					card.publish({ preview: { sender, excerpt } });
				return {
					...root,
					resolvedRootId: rawRoot.id,
					isReply: false,
				};
			}
			if (messageLookupCapable) {
				return readMessageLookup(
					(targetId) =>
						TeamBridgeApi.getMessage(conversationId, targetId, {
							tenantId,
							accountId,
						}),
					(raw) => raw,
					(raw) => raw,
				);
			}
			const { root: pageRoot, selected: foundSelected } =
				await readThreadPageForMention(
					(afterSeq, window) =>
						readForBridgeOwner(client, accountId, () =>
							loadThreadPage(
								{ tenantId, conversationId, rootId },
								accountId,
								afterSeq,
								window,
							),
						),
					card?.replyId,
					signal,
				);
			// A canceled IPC response can still arrive. Only the same open card
			// may take an excerpt, and only after the post-read owner fence.
			const selected = card ? foundSelected : undefined;
			const { sender, excerpt, ...root } = bridgeRootSummary(
				pageRoot,
				selected,
			);
			if (card && previews.get(query) === card)
				card.publish({ preview: { sender, excerpt } });
			return {
				...root,
				resolvedRootId: pageRoot.id,
				isReply: false,
			};
		},
	});
	const { refetch } = summary;
	useEffect(() => {
		if (!open || !tenantId || !rootId) return;
		const query = client.getQueryCache().find({ queryKey: scope });
		if (!query) return;
		let cancelled = false;
		const card = {
			replyId,
			publish: (result: CardResult) => {
				if (!cancelled) setDetail({ scope, replyId, ...result });
			},
		};
		previews.set(query, card);
		if (query.state.fetchStatus === "fetching") {
			// Supersede even an unfinished initial read: a refetch alone can join
			// that promise, which knows nothing about the newly requested reply.
			// Wait for cancellation to settle before refetching so an in-flight
			// promise is never rejoined. If the card already closed before any
			// initial data arrived, resume the root read cleanly so the query is
			// never stranded idle in `pending`.
			void client.cancelQueries({ queryKey: scope, exact: true }).then(() => {
				if (!cancelled && previews.get(query) === card) {
					void refetch();
					return;
				}
				if (
					cancelled &&
					!previews.has(query) &&
					query.state.data === undefined &&
					query.state.status === "pending" &&
					query.state.fetchStatus === "idle" &&
					query.getObserversCount() > 0
				) {
					void refetch();
				}
			});
		} else {
			void refetch();
		}
		return () => {
			cancelled = true;
			if (previews.get(query) === card) previews.delete(query);
			setDetail(undefined);
		};
	}, [client, scope, open, replyId, rootId, tenantId, refetch]);
	if ((!row && !auditRow) || !tenantId || !accountId) return null;
	const resolvedKind = row
		? row.kind
		: auditRow?.kind === "channel" ||
				auditRow?.kind === "dm" ||
				auditRow?.kind === "group"
			? auditRow.kind
			: "group";
	// `resolvedRootId` comes from the shared summary cache so a 2-segment reply
	// link (`bridge://<cid>/<reply_id>`) lands on its true thread root while
	// keeping `messageId` per-pill (`replyId ?? rootId`) so hovering a 3-segment
	// reply pill never rewrites a sibling root pill's click target.
	const resolvedThreadId =
		rootId && summary.isSuccess && !summary.isPaused
			? summary.data.resolvedRootId
			: rootId;
	const resolvedMessageId = replyId ?? rootId;
	return {
		kind: resolvedKind,
		title: row
			? conversationTitle(row, accountId)
			: ownerAuditTitle(
					auditRow as OwnerAuditConversation,
					t("ui.ownerAudit.unnamed"),
				),
		path: row
			? teamBridgeOpenPath({
					owner: { accountId, epoch },
					tenantId,
					conversationId,
					threadId: resolvedThreadId,
					messageId: resolvedMessageId,
				})
			: teamBridgeAuditOpenPath({
					tenantId,
					conversationId,
					threadId: resolvedThreadId,
					messageId: resolvedMessageId,
				}),
		current,
		refresh: () => {
			if (!rootId && current())
				void (isAudit ? auditLookup.refresh() : lookup.refresh());
		},
		pending:
			!!rootId &&
			(summary.isPending ||
				summary.isPaused ||
				(open && !preview && !previewError && !summary.isError)),
		error: !!rootId && (summary.isError || previewError),
		summary:
			rootId && summary.isSuccess && !summary.isPaused
				? { ...summary.data, ...preview }
				: undefined,
	};
}
