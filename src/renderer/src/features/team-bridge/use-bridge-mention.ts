import {
	desktopFeatureEnabled,
	desktopFeatureState,
	useDesktopCapabilities,
} from "@shared/api/local-operator/desktop-hooks";
import {
	radientAuthoritySnapshot,
	useObservedRadientAuthority,
} from "@shared/hooks/radient-account-authority";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { TeamBridgeMessage } from "../../../../shared/team-bridge-contract";
import { teamBridgeOpenPath } from "../../../../shared/team-bridge-notify";
import type { BridgeMention } from "./bridge-mention";
import { teamBridgeAlertCard } from "./team-bridge-alert-model";
import { sanitizeAlertInline } from "./team-bridge-alert-parser";
import { teamBridgePreviewText } from "./team-bridge-banner-format";
import {
	TEAM_BRIDGE_ALL_SCOPE,
	conversationTitle,
	hubTenantList,
	teamBridgeEligibility,
} from "./team-bridge-model";
import { isTeamBridgeMember } from "./team-bridge-notify-model";
import { readForBridgeOwner } from "./team-bridge-owner";
import { teamBridgeThreadsAvailable } from "./team-bridge-thread-gate";
import { loadThreadPage } from "./team-bridge-thread-read";
import {
	teamBridgeKeys,
	useTeamBridgeConversations,
	useTeamBridgeStatus,
} from "./use-team-bridge";
import { THREAD_POLL_MS } from "./use-thread-reply-window";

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

/** Mounted only in view. Share the shell's single account list, not the
 * currently selected tenant or an owner-audit list. No timeline/read cursor. */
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
	const tenants = hubTenantList(status.data);
	const row =
		ready && list.isSuccess
			? list.data.conversations.find(
					(item) =>
						item.id === conversationId &&
						item.status === "open" &&
						isTeamBridgeMember(item, accountId) &&
						(tenants
							? tenants.some(
									(tenant) =>
										tenant.tenant_id === item.tenant_id && tenant.eligible,
								)
							: item.tenant_id === status.data.tenant_id),
				)
			: undefined;
	const tenantId = row?.tenant_id;
	const current = () =>
		Boolean(
			row &&
				radientAuthoritySnapshot(client) === token &&
				client.getQueryState(teamBridgeKeys.statusFor(accountId))?.status ===
					"success" &&
				client.getQueryData(teamBridgeKeys.statusFor(accountId)) ===
					status.data &&
				client.getQueryState(
					teamBridgeKeys.conversations(TEAM_BRIDGE_ALL_SCOPE, accountId),
				)?.status === "success" &&
				client.getQueryData(
					teamBridgeKeys.conversations(TEAM_BRIDGE_ALL_SCOPE, accountId),
				) === list.data,
		);
	// Inline reads deduplicate by root and never keep message text. An
	// explicit preview owns the only excerpt, discarded when the card closes.
	const scope = [
		...teamBridgeKeys.all,
		"mention",
		token,
		tenantId,
		conversationId,
		rootId,
	] as const;
	const summary = useQuery<ReturnType<typeof bridgeRootSummary>>({
		queryKey: [...scope, open ? (replyId ?? rootId) : null],
		placeholderData: (previous, query) => {
			// Keep the chip in place while revalidating, but never carry an
			// excerpt (or anything from a different authority or address).
			if (
				!previous ||
				query?.state.status !== "success" ||
				!scope.every((part, i) => query.queryKey[i] === part)
			)
				return undefined;
			return { ...previous, sender: "", excerpt: null };
		},
		enabled: Boolean(tenantId && rootId),
		gcTime: 0,
		retry: false,
		refetchInterval: (query) =>
			query.state.status === "success" && (open || query.state.data?.alert)
				? THREAD_POLL_MS
				: false,
		queryFn: async () => {
			if (!accountId || !tenantId || !rootId || !current())
				throw new Error("Inactive Bridge mention");
			return readForBridgeOwner(client, accountId, async () => {
				const page = await loadThreadPage(
					{ tenantId, conversationId, rootId },
					accountId,
					undefined,
					open && replyId ? { order: "desc", limit: 50 } : { limit: 1 },
				);
				// No id lookup endpoint. If the reply isn't in the reader's
				// newest page, leave it to the click's bounded history walk.
				const selected = !open
					? undefined
					: replyId
						? page.replies.find((reply) => reply.id === replyId)
						: page.root;
				return bridgeRootSummary(page.root, selected);
			});
		},
	});
	if (!row || !tenantId || !accountId) return null;
	return {
		kind: row.kind,
		title: conversationTitle(row, accountId),
		path: teamBridgeOpenPath({
			owner: { accountId, epoch },
			tenantId,
			conversationId,
			threadId: rootId,
			messageId: replyId ?? rootId,
		}),
		current,
		refresh: () => {
			if (!rootId && current()) void list.refetch({ cancelRefetch: false });
		},
		pending:
			!!rootId &&
			(summary.isPending || summary.isPaused || summary.isPlaceholderData),
		error: !!rootId && summary.isError,
		summary:
			rootId && summary.isSuccess && !summary.isPaused
				? summary.data
				: undefined,
	};
}
