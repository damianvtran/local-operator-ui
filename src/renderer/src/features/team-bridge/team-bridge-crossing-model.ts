/**
 * Pure Team Bridge Crossing model: Console deep-link URLs, attention counts,
 * external-org summaries, governance policy narrowing, cross-tenant avatar/name
 * fallback, and live feed event fan-out.
 *
 * Kept React-free so Node contract tests can exercise every rule directly.
 */
import {
	ACCOUNT_AVATAR_URL,
	ENDPOINT_AVATAR_URL,
} from "../../../../shared/identity-avatar";
import type {
	TeamBridgeConnectedTenant,
	TeamBridgeConversation,
	TeamBridgeCrossingInboundPolicy,
	TeamBridgeCrossingOutboundPolicy,
	TeamBridgeCrossingSummary,
	TeamBridgeDirectoryMember,
	TeamBridgeParticipant,
	TeamBridgeSenderKind,
	TeamBridgeUnread,
} from "../../../../shared/team-bridge-contract";

export const RADIENT_CONSOLE_ORIGIN = "https://console.radienthq.com";

/**
 * Console deep-link for Team Bridge Crossing overview or a specific request.
 * Produces `/dashboard/team-bridge` or `/dashboard/team-bridge?tab=requests&crossing=<id>`.
 */
export function crossingConsoleUrl(
	tenantId?: string | null,
	options?: {
		tab?: "requests" | "channels";
		crossing?: string;
		action?: "connect";
	},
): string {
	const url = new URL("/dashboard/team-bridge", RADIENT_CONSOLE_ORIGIN);
	if (options?.tab) url.searchParams.set("tab", options.tab);
	if (options?.crossing) url.searchParams.set("crossing", options.crossing);
	if (options?.action) url.searchParams.set("action", options.action);
	if (tenantId) url.searchParams.set("tenant", tenantId);
	return url.toString();
}

/**
 * Console deep-link for managing one shared channel (`/dashboard/team-bridge/<channelId>`).
 */
export function crossingChannelConsoleUrl(
	channelId: string,
	tenantId?: string | null,
): string {
	const url = new URL(
		`/dashboard/team-bridge/${encodeURIComponent(channelId)}`,
		RADIENT_CONSOLE_ORIGIN,
	);
	if (tenantId) url.searchParams.set("tenant", tenantId);
	return url.toString();
}

/**
 * Console deep-link for subscribing an organization and returning to Team Bridge
 * (`/dashboard/team?tenant=<id>&return=bridge`).
 */
export function crossingSubscribeUrl(tenantId?: string | null): string {
	const url = new URL("/dashboard/team", RADIENT_CONSOLE_ORIGIN);
	if (tenantId) url.searchParams.set("tenant", tenantId);
	url.searchParams.set("return", "bridge");
	return url.toString();
}

/**
 * Console deep-link for starting the cardless 30-day Radient Team trial and
 * returning to Team Bridge.
 */
export function crossingTrialUrl(): string {
	const url = new URL("/teams/trial", RADIENT_CONSOLE_ORIGIN);
	url.searchParams.set("intent", "team_trial");
	url.searchParams.set("src", "lop");
	url.searchParams.set("return", "bridge");
	return url.toString();
}

/** Whether `conversation` is an external cross-tenant shared channel. */
export function isExternalConversation(
	conversation: Pick<TeamBridgeConversation, "external"> | null | undefined,
): boolean {
	return conversation?.external === true;
}

/**
 * Whether the viewer's organization is under Strict Lock on an external channel
 * (trial ended or Team plan lapsed).
 */
export function isExternalChannelInactive(
	conversation:
		| Pick<
				TeamBridgeConversation,
				"external" | "tenant_access_state" | "tenant_can_post"
		  >
		| null
		| undefined,
): boolean {
	if (!conversation || conversation.external !== true) return false;
	return (
		conversation.tenant_access_state === "inactive" ||
		conversation.tenant_can_post === false
	);
}

/** Connected partner organizations excluding the viewer's own tenant. */
export function externalPartnerTenants(
	conversation:
		| Pick<TeamBridgeConversation, "tenant_id" | "connected_tenants">
		| null
		| undefined,
): TeamBridgeConnectedTenant[] {
	if (!conversation?.connected_tenants?.length) return [];
	return conversation.connected_tenants.filter(
		(tenant) => !tenant.is_self && tenant.tenant_id !== conversation.tenant_id,
	);
}

/** Compact partner org summary (e.g., "Acme Corp" or "Acme Corp +2"). */
export function externalPartnerSummary(
	conversation:
		| Pick<TeamBridgeConversation, "tenant_id" | "connected_tenants">
		| null
		| undefined,
	formatMore?: (org: string, more: number) => string,
): string | null {
	const partners = externalPartnerTenants(conversation);
	if (partners.length === 0) return null;
	const first = partners[0].tenant_name.trim() || partners[0].tenant_id;
	if (partners.length === 1) return first;
	const more = partners.length - 1;
	return formatMore ? formatMore(first, more) : `${first} +${more}`;
}

/** Narrow served outbound agent policy, defaulting fail-closed to approval_required. */
export function crossingOutboundPolicy(
	conversation:
		| Pick<TeamBridgeConversation, "agent_outbound_policy">
		| null
		| undefined,
): TeamBridgeCrossingOutboundPolicy {
	return conversation?.agent_outbound_policy === "auto_send"
		? "auto_send"
		: "approval_required";
}

/** Narrow served inbound agent policy, defaulting to auto_engage per RFC §1. */
export function crossingInboundPolicy(
	conversation:
		| Pick<TeamBridgeConversation, "agent_inbound_policy">
		| null
		| undefined,
): TeamBridgeCrossingInboundPolicy {
	return conversation?.agent_inbound_policy === "approval_required"
		? "approval_required"
		: "auto_engage";
}

export type CrossingAttentionBreakdown = {
	requests: number;
	outbound: number;
	inbound: number;
	total: number;
};

/**
 * Combine account-scoped Crossing summary and unread aggregate without
 * double-counting, taking the maximum of each bucket so live updates from
 * either read surface immediately.
 */
export function crossingAttentionBreakdown(
	summary: TeamBridgeCrossingSummary | null | undefined,
	unread: TeamBridgeUnread | null | undefined,
): CrossingAttentionBreakdown {
	const requests = Math.max(
		summary?.pending_incoming_count ?? 0,
		unread?.pending_crossing_requests ?? 0,
	);
	const outbound = Math.max(
		summary?.pending_outbound_approvals ?? 0,
		unread?.pending_crossing_outbound_approvals ?? 0,
	);
	const inbound = Math.max(
		summary?.pending_inbound_approvals ?? 0,
		unread?.pending_crossing_inbound_approvals ?? 0,
	);
	return {
		requests,
		outbound,
		inbound,
		total: requests + outbound + inbound,
	};
}

/**
 * Participant or message sender shape carrying optional cross-tenant avatar
 * and live agent metadata (RFC §3.4).
 */
export type CrossTenantParty = {
	account_id: string;
	kind: TeamBridgeSenderKind;
	display_label: string;
	tenant_id?: string;
	tenant_name?: string;
	avatar_url?: string;
	endpoint_id?: string;
	agent_name?: string;
};

/**
 * Resolve a participant or sender to a `TeamBridgeDirectoryMember` compatible
 * with `TeamBridgeAvatar` / `useIdentityAvatar` without N+1 fetches:
 *   1. For same-organization parties present in the single-org directory, reuse
 *      the directory row (and enrich its agent metadata if the directory lacks
 *      an endpoint avatar that the wire already projected).
 *   2. For external-organization or unlisted parties carrying additive
 *      `avatar_url`, `endpoint_id`, or `agent_name`, synthesize a read-only
 *      non-DMable member row whose picture feeds straight into the shared LRU
 *      avatar cache.
 *   3. STRICT INVARIANT: an agent row NEVER receives a human account
 *      `avatar_url` — only endpoint-scoped URLs matching `ENDPOINT_AVATAR_URL`
 *      attach to `member.agent.avatar_url`.
 */
export function resolveCrossTenantMember(
	party: CrossTenantParty,
	roster: readonly TeamBridgeDirectoryMember[],
	conversationTenantId?: string,
): TeamBridgeDirectoryMember | undefined {
	if (party.kind !== "human" && party.kind !== "agent") return undefined;
	const isExternal =
		Boolean(party.tenant_id) &&
		Boolean(conversationTenantId) &&
		party.tenant_id !== conversationTenantId;

	if (!isExternal) {
		const directoryRow = roster.find(
			(member) => member.account_id === party.account_id,
		);
		if (directoryRow) {
			if (
				party.kind === "agent" &&
				party.endpoint_id &&
				(!directoryRow.agent || !directoryRow.agent.avatar_url)
			) {
				const validEndpointAvatar =
					party.avatar_url && ENDPOINT_AVATAR_URL.test(party.avatar_url)
						? party.avatar_url
						: directoryRow.agent?.avatar_url;
				return {
					...directoryRow,
					agent: {
						endpoint_id: directoryRow.agent?.endpoint_id ?? party.endpoint_id,
						name:
							directoryRow.agent?.name?.trim() ||
							party.agent_name?.trim() ||
							"",
						state: directoryRow.agent?.state ?? "active",
						...(validEndpointAvatar ? { avatar_url: validEndpointAvatar } : {}),
					},
				};
			}
			if (
				party.kind === "human" &&
				!directoryRow.avatar_url &&
				party.avatar_url &&
				ACCOUNT_AVATAR_URL.test(party.avatar_url)
			) {
				return { ...directoryRow, avatar_url: party.avatar_url };
			}
			return directoryRow;
		}
	}

	if (party.kind === "human") {
		const validAccountAvatar =
			party.avatar_url && ACCOUNT_AVATAR_URL.test(party.avatar_url)
				? party.avatar_url
				: undefined;
		if (!validAccountAvatar && !isExternal) return undefined;
		return {
			account_id: party.account_id,
			display_label: party.display_label,
			role: "member",
			bridge_enabled: false,
			bridge_state: "none",
			...(validAccountAvatar ? { avatar_url: validAccountAvatar } : {}),
		};
	}

	// Agent party outside the single-org directory: NEVER populate top-level
	// `avatar_url` (that belongs to human accounts); only set `agent.avatar_url`
	// when it matches `ENDPOINT_AVATAR_URL`.
	const endpointId = party.endpoint_id?.trim() || undefined;
	const agentName = party.agent_name?.trim() || "";
	const validEndpointAvatar =
		party.avatar_url && ENDPOINT_AVATAR_URL.test(party.avatar_url)
			? party.avatar_url
			: undefined;
	if (!endpointId && !agentName && !isExternal) return undefined;
	return {
		account_id: party.account_id,
		display_label: party.display_label,
		role: "member",
		bridge_enabled: false,
		bridge_state: "none",
		...(endpointId
			? {
					agent: {
						endpoint_id: endpointId,
						name: agentName,
						state: "active",
						...(validEndpointAvatar ? { avatar_url: validEndpointAvatar } : {}),
					},
				}
			: {}),
	};
}

/** Whether a participant belongs to an external organization on this channel. */
export function isExternalParticipant(
	member: Pick<TeamBridgeParticipant, "tenant_id">,
	conversation: Pick<TeamBridgeConversation, "external" | "tenant_id">,
): boolean {
	return (
		conversation.external === true &&
		Boolean(member.tenant_id) &&
		member.tenant_id !== conversation.tenant_id
	);
}

export type ExternalMemberGroup<T> = {
	tenantId: string;
	tenantName: string;
	rows: T[];
};

/**
 * Partition members of an external channel into own-org members and read-only
 * external participant groups keyed by connected external organization.
 */
export function partitionMembersByOrganization<
	T extends {
		member: Pick<TeamBridgeParticipant, "tenant_id" | "tenant_name">;
	},
>(
	rows: readonly T[],
	conversation: Pick<
		TeamBridgeConversation,
		"external" | "tenant_id" | "connected_tenants"
	>,
): { own: T[]; externalGroups: ExternalMemberGroup<T>[] } {
	if (conversation.external !== true) {
		return { own: [...rows], externalGroups: [] };
	}
	const tenantNames = new Map<string, string>();
	for (const tenant of conversation.connected_tenants ?? []) {
		tenantNames.set(tenant.tenant_id, tenant.tenant_name);
	}
	const own: T[] = [];
	const externalByTenant = new Map<string, ExternalMemberGroup<T>>();
	for (const row of rows) {
		const memberTenantId = row.member.tenant_id;
		if (!memberTenantId || memberTenantId === conversation.tenant_id) {
			own.push(row);
			continue;
		}
		let group = externalByTenant.get(memberTenantId);
		if (!group) {
			const name =
				row.member.tenant_name?.trim() ||
				tenantNames.get(memberTenantId)?.trim() ||
				memberTenantId;
			group = { tenantId: memberTenantId, tenantName: name, rows: [] };
			externalByTenant.set(memberTenantId, group);
		}
		group.rows.push(row);
	}
	return { own, externalGroups: [...externalByTenant.values()] };
}

// -- Live Crossing desktop feed fan-out --------------------------------------

export type CrossingFeedEventType =
	| "crossing_request_changed"
	| "crossing_approval_changed";

export type CrossingFeedEventPayload = {
	request_id?: string;
	approval_id?: string;
	conversation_id?: string;
	tenant_id?: string;
	kind?: string;
};

type CrossingFeedListener = (
	type: CrossingFeedEventType,
	payload: CrossingFeedEventPayload | undefined,
) => void;

const crossingFeedListeners = new Set<CrossingFeedListener>();

export function emitCrossingFeedEvent(
	type: CrossingFeedEventType,
	payload?: CrossingFeedEventPayload,
): void {
	for (const listener of crossingFeedListeners) {
		listener(type, payload);
	}
}

export function subscribeCrossingFeedEvents(
	listener: CrossingFeedListener,
): () => void {
	crossingFeedListeners.add(listener);
	return () => {
		crossingFeedListeners.delete(listener);
	};
}
