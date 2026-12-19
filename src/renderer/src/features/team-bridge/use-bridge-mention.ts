import {
	desktopFeatureEnabled,
	desktopFeatureState,
	useDesktopCapabilities,
} from "@shared/api/local-operator/desktop-hooks";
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
import { bridgeStatusAuthority, readForBridgeOwner } from "./team-bridge-owner";
import {
	ownerAuditMessageAdmittedForPreview,
	ownerAuditTitle,
	ownerAuditToBridgeMessage,
} from "./team-bridge-owner-audit-model";
import { teamBridgeThreadsAvailable } from "./team-bridge-thread-gate";
import { loadThreadPage } from "./team-bridge-thread-read";
import {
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

// Any duplicate's observer can win the next poll. Route only the excerpt to
// the open card, by the actual Query instance (client + owner epoch + root).
// Neither a second status nor a message body lives in the shared cache.
const previews = new WeakMap<
	object,
	{
		replyId?: string;
		publish: (preview: Preview) => void;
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
	const status = useTeamBridgeStatus(capable);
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
					] as const)
				: ([
						...teamBridgeKeys.all,
						"mention",
						token,
						tenantId,
						conversationId,
						rootId,
					] as const),
		[isAudit, accountId, token, bridgeToken, tenantId, conversationId, rootId],
	);
	const [detail, setDetail] = useState<{
		scope: typeof scope;
		replyId?: string;
		preview: Preview;
	}>();
	const preview =
		open && detail?.scope === scope && detail.replyId === replyId
			? detail.preview
			: undefined;
	const auditAgentAccountId = auditRow?.agent.account_id;
	const summary = useQuery<Omit<RootSummary, keyof Preview>>({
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
			if (isAudit) {
				const auditPage = await readForBridgeOwner(
					client,
					accountId,
					async () => {
						const target = { conversationId, rootId };
						try {
							return assertOwnerAuditThreadPage(
								await TeamBridgeOwnerAuditApi.replies(
									{ accountId, tenantId },
									conversationId,
									rootId,
									undefined,
									card?.replyId ? { order: "desc", limit: 50 } : { limit: 1 },
								),
								target,
							);
						} catch (error) {
							// Older runtimes predate `order=desc` on owner_audit.replies and
							// refuse it with 422 invalid_request; retry without `order`.
							if (card?.replyId && unsupportedReplyWindow(error)) {
								return assertOwnerAuditThreadPage(
									await TeamBridgeOwnerAuditApi.replies(
										{ accountId, tenantId },
										conversationId,
										rootId,
										undefined,
										{ limit: 50 },
									),
									target,
								);
							}
							throw error;
						}
					},
				);
				signal.throwIfAborted();
				if (!current()) throw new Error("Inactive Bridge mention");
				const rawSelected = !card
					? undefined
					: card.replyId
						? auditPage.replies.find((reply) => reply.id === card.replyId)
						: auditPage.root;
				const rootMsg = ownerAuditToBridgeMessage(auditPage.root);
				const selectedMsg = rawSelected
					? {
							...ownerAuditToBridgeMessage(rawSelected),
							// Never promote held, rejected, unscreened, or withheld audit
							// text into a hover-card excerpt.
							...(!auditAgentAccountId ||
							!ownerAuditMessageAdmittedForPreview(
								rawSelected,
								auditAgentAccountId,
							)
								? { body: null }
								: {}),
						}
					: undefined;
				const { sender, excerpt, ...root } = bridgeRootSummary(
					rootMsg,
					selectedMsg,
				);
				if (card && previews.get(query) === card)
					card.publish({ sender, excerpt });
				return root;
			}
			const page = await readForBridgeOwner(client, accountId, () =>
				loadThreadPage(
					{ tenantId, conversationId, rootId },
					accountId,
					undefined,
					card?.replyId ? { order: "desc", limit: 50 } : { limit: 1 },
				),
			);
			// A canceled IPC response can still arrive. Only the same open card
			// may take an excerpt, and only after the post-read owner fence.
			signal.throwIfAborted();
			const selected = !card
				? undefined
				: card.replyId
					? page.replies.find((reply) => reply.id === card.replyId)
					: page.root;
			const { sender, excerpt, ...root } = bridgeRootSummary(
				page.root,
				selected,
			);
			if (card && previews.get(query) === card)
				card.publish({ sender, excerpt });
			return root;
		},
	});
	const { refetch } = summary;
	useEffect(() => {
		if (!open || !tenantId || !rootId) return;
		const query = client.getQueryCache().find({ queryKey: scope });
		if (!query) return;
		const card = {
			replyId,
			publish: (preview: Preview) => setDetail({ scope, replyId, preview }),
		};
		previews.set(query, card);
		// Supersede even an unfinished initial read: a refetch alone can join
		// that promise, which knows nothing about the newly requested reply.
		void client.cancelQueries({ queryKey: scope, exact: true });
		void refetch();
		return () => {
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
					threadId: rootId,
					messageId: replyId ?? rootId,
				})
			: teamBridgeAuditOpenPath({
					tenantId,
					conversationId,
					threadId: rootId,
					messageId: replyId ?? rootId,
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
				(open && !preview && !summary.isError)),
		error: !!rootId && summary.isError,
		summary:
			rootId && summary.isSuccess && !summary.isPaused
				? { ...summary.data, ...preview }
				: undefined,
	};
}
