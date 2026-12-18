import {
	desktopFeatureEnabled,
	desktopFeatureState,
	useDesktopCapabilities,
} from "@shared/api/local-operator/desktop-hooks";
import { useObservedRadientAuthority } from "@shared/hooks/radient-account-authority";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import type { TeamBridgeMessage } from "../../../../shared/team-bridge-contract";
import { teamBridgeOpenPath } from "../../../../shared/team-bridge-notify";
import type { BridgeMention } from "./bridge-mention";
import { teamBridgeAlertCard } from "./team-bridge-alert-model";
import { sanitizeAlertInline } from "./team-bridge-alert-parser";
import { teamBridgePreviewText } from "./team-bridge-banner-format";
import {
	TEAM_BRIDGE_ALL_SCOPE,
	conversationTitle,
	teamBridgeEligibility,
} from "./team-bridge-model";
import { readForBridgeOwner } from "./team-bridge-owner";
import { teamBridgeThreadsAvailable } from "./team-bridge-thread-gate";
import { loadThreadPage } from "./team-bridge-thread-read";
import {
	teamBridgeKeys,
	useBridgeConversationLookup,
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
	const lookup = useBridgeConversationLookup(
		TEAM_BRIDGE_ALL_SCOPE,
		list,
		status.data,
		accountId,
		ready ? conversationId : undefined,
		"mention",
	);
	const { row } = lookup;
	const tenantId = row?.tenant_id;
	const current = () =>
		lookup.current() &&
		client.getQueryState(teamBridgeKeys.statusFor(accountId))?.status ===
			"success" &&
		client.getQueryData(teamBridgeKeys.statusFor(accountId)) === status.data;
	const scope = useMemo(
		() =>
			[
				...teamBridgeKeys.all,
				"mention",
				token,
				tenantId,
				conversationId,
				rootId,
			] as const,
		[token, tenantId, conversationId, rootId],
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
			if (!rootId && current()) void lookup.refresh();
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
