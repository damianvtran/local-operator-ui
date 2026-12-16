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
	TeamBridgeCrossingCandidateTenant,
	TeamBridgeCrossingEscalatedOrg,
	TeamBridgeCrossingInboundPolicy,
	TeamBridgeCrossingOutboundPolicy,
	TeamBridgeCrossingRequest,
	TeamBridgeCrossingSummary,
	TeamBridgeDirectoryMember,
	TeamBridgeParticipant,
	TeamBridgeSenderKind,
	TeamBridgeUnread,
} from "../../../../shared/team-bridge-contract";

export const RADIENT_CONSOLE_ORIGIN = "https://console.radienthq.com";
const TRAILING_OWNER_PAREN_RE = /^.+\(([^()]+)\)$/;

/** Whether the connected daemon/server advertises Team Bridge Crossing enabled. */
export function isCrossingEnabled(
	status:
		| {
				crossing_enabled?: boolean | null;
				status?: { crossing_enabled?: boolean | null } | null;
		  }
		| null
		| undefined,
): boolean {
	return (
		status?.crossing_enabled === true ||
		status?.status?.crossing_enabled === true
	);
}

/**
 * Console deep-link for Team Bridge Crossing overview or a specific request.
 * Produces `/dashboard/team-bridge` or `/dashboard/team-bridge?tab=requests&crossing=<id>`.
 */
export function crossingConsoleUrl(
	tenantId?: string | null,
	options?: {
		tab?: "requests" | "channels";
		crossing?: string;
	},
): string {
	const url = new URL("/dashboard/team-bridge", RADIENT_CONSOLE_ORIGIN);
	if (options?.tab) url.searchParams.set("tab", options.tab);
	if (options?.crossing) url.searchParams.set("crossing", options.crossing);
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
 * Whether the viewer's organization is under plan-required Strict Lock on an
 * external shared channel (`tenant_access_state === "inactive_plan_required"`
 * or legacy `"inactive"`). Never returns true for `"active"` (including
 * archived paid channels where `tenant_can_post === false`) or `"disconnected"`.
 */
export function isExternalChannelPlanInactive(
	conversation:
		| Pick<
				TeamBridgeConversation,
				"external" | "status" | "tenant_access_state" | "tenant_can_post"
		  >
		| null
		| undefined,
): boolean {
	if (!conversation || conversation.external !== true) return false;
	const state = conversation.tenant_access_state;
	if (state === "inactive_plan_required" || state === "inactive") return true;
	if (state === "active" || state === "disconnected") return false;
	return (
		conversation.status !== "archived" && conversation.tenant_can_post === false
	);
}

/**
 * Whether the viewer's organization has disconnected from this external channel
 * (`tenant_access_state === "disconnected"`).
 */
export function isExternalChannelDisconnected(
	conversation:
		| Pick<TeamBridgeConversation, "external" | "tenant_access_state">
		| null
		| undefined,
): boolean {
	if (!conversation || conversation.external !== true) return false;
	return conversation.tenant_access_state === "disconnected";
}

/**
 * Whether the viewer's organization is blocked from posting/mutating on an
 * external channel due to Strict Lock (plan inactive or disconnected).
 * Archived paid channels (`status === "archived"`, `tenant_access_state === "active"`)
 * return `false` so they render normal archived read-only UI rather than a
 * `"Subscribe to Team"` lock screen.
 */
export function isExternalChannelInactive(
	conversation:
		| Pick<
				TeamBridgeConversation,
				"external" | "status" | "tenant_access_state" | "tenant_can_post"
		  >
		| null
		| undefined,
): boolean {
	return (
		isExternalChannelPlanInactive(conversation) ||
		isExternalChannelDisconnected(conversation)
	);
}

/**
 * Whether all external partner organizations connected to this channel are
 * currently inactive (`status !== "active"`). Used to show a calm counterparty
 * cue to an active org without disclosing partner billing details.
 */
export function areAllExternalPartnersInactive(
	conversation:
		| Pick<
				TeamBridgeConversation,
				"external" | "tenant_id" | "connected_tenants"
		  >
		| null
		| undefined,
): boolean {
	if (!conversation || conversation.external !== true) return false;
	const partners = externalPartnerTenants(conversation);
	return (
		partners.length > 0 &&
		partners.every((tenant) => tenant.status !== "active")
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
 * Resolve account-scoped Crossing waiting counts without `Math.max` stickiness
 * across Go `omitempty` zero fields:
 *   - When only `unread` is available, omitted `pending_crossing_*` keys read
 *     as authoritative `0`.
 *   - When only `summary` is available (e.g. account with no Team org yet),
 *     `summary` counts are used.
 *   - When both caches are present, prefer whichever snapshot is newer
 *     (`summaryUpdatedAt > unreadUpdatedAt` -> `summary`, otherwise `unread`),
 *     so a fresh `unread` clearing `1 -> 0` with omitted keys clears badges
 *     immediately even if `summary` still holds stale cached data.
 */
export function crossingAttentionBreakdown(
	summary: TeamBridgeCrossingSummary | null | undefined,
	unread: TeamBridgeUnread | null | undefined,
	timestamps?: {
		summaryUpdatedAt?: number;
		unreadUpdatedAt?: number;
	},
): CrossingAttentionBreakdown {
	const useSummary =
		summary != null &&
		(unread == null ||
			(timestamps?.summaryUpdatedAt ?? 0) > (timestamps?.unreadUpdatedAt ?? 0));
	const requests = useSummary
		? (summary.pending_incoming_count ?? 0)
		: (unread?.pending_crossing_requests ?? 0);
	const outbound = useSummary
		? (summary.pending_outbound_approvals ?? 0)
		: (unread?.pending_crossing_outbound_approvals ?? 0);
	const inbound = useSummary
		? (summary.pending_inbound_approvals ?? 0)
		: (unread?.pending_crossing_inbound_approvals ?? 0);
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
	const rawLabel = party.display_label.trim();
	const ownerMatch = TRAILING_OWNER_PAREN_RE.exec(rawLabel);
	const ownerLabel = ownerMatch?.[1]?.trim() || rawLabel;
	return {
		account_id: party.account_id,
		display_label: ownerLabel,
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

// -- Crossing request admin escalation resolution ----------------------------

function isAdminCandidateTenant(
	tenant: Pick<TeamBridgeCrossingCandidateTenant, "role">,
): boolean {
	const role = tenant.role.trim().toLowerCase();
	return role === "owner" || role === "admin" || role === "org_admin";
}

function formatEscalatedRecipient(
	request: Pick<
		TeamBridgeCrossingRequest,
		"escalated_for_recipient_label" | "escalated_for_recipient_email"
	>,
): string | null {
	const label = request.escalated_for_recipient_label?.trim() || "";
	const email = request.escalated_for_recipient_email?.trim() || "";
	if (label && email && label.toLowerCase() !== email.toLowerCase()) {
		return `${label} (${email})`;
	}
	return label || email || null;
}

/**
 * Identify request IDs that appear more than once as distinct per-organization
 * `org_admin` rows so each row stays strictly scoped to its own
 * `escalated_tenant_id`.
 */
export function splitEscalatedRequestIds(
	requests: readonly Pick<
		TeamBridgeCrossingRequest,
		"id" | "review_role" | "escalated_tenant_id"
	>[],
): ReadonlySet<string> {
	const tenantsByRequest = new Map<string, Set<string>>();
	for (const req of requests) {
		if (req.review_role !== "org_admin" || !req.escalated_tenant_id) continue;
		let tenants = tenantsByRequest.get(req.id);
		if (!tenants) {
			tenants = new Set();
			tenantsByRequest.set(req.id, tenants);
		}
		tenants.add(req.escalated_tenant_id);
	}
	const split = new Set<string>();
	for (const [reqId, tenants] of tenantsByRequest) {
		if (tenants.size > 1) split.add(reqId);
	}
	return split;
}

/** Stable React key distinguishing multiple escalated org rows for the same request ID. */
export function crossingRequestRowKey(
	request: Pick<TeamBridgeCrossingRequest, "id" | "escalated_tenant_id">,
): string {
	return request.escalated_tenant_id
		? `${request.id}:${request.escalated_tenant_id}`
		: request.id;
}

export type CrossingRequestReviewState = {
	reviewRole: "org_admin" | "recipient";
	pendingEscalatedOrgs: TeamBridgeCrossingEscalatedOrg[];
	pendingEscalatedOrgNames: string;
	escalatedRecipientDisplay: string | null;
	escalatedOrgDisplay: string | null;
	/** Entitled target orgs allowed when accepting/approving this request. */
	acceptTenants: TeamBridgeCrossingCandidateTenant[];
	/**
	 * Legacy fallback tenant ID when `candidate_tenants` was omitted on a plain
	 * non-escalated recipient request. Always `null` for `org_admin` and
	 * escalated `recipient` rows so an unrelated or member-only org can never be
	 * submitted.
	 */
	acceptFallbackTenantId: string | null;
	canAccept: boolean;
	/** When `!canAccept`, whether to route to Console trial/subscribe or show no accept CTA. */
	billingCta: "trial" | "subscribe" | null;
	/** Specific unentitled org ID for the Console subscribe CTA when known. */
	unentitledTenantId: string | null;
	/** Escalated orgs an org admin can target when declining (empty for recipients). */
	declineOrgs: TeamBridgeCrossingEscalatedOrg[];
	/** Default `tenant_id` forwarded on org-admin Decline (`undefined` for recipients). */
	declineTenantId: string | undefined;
	waitingForAdminApproval: boolean;
};

/**
 * Resolve review role, locked target organizations, entitlement CTA, and
 * decline scoping for one incoming Team Bridge Crossing request.
 *
 * Security invariants:
 *   1. An `org_admin` row NEVER allows accepting into an organization outside
 *      its locked `escalated_tenant_id` (or pending `escalated_orgs` when a
 *      single row aggregates multiple pending escalations).
 *   2. If the locked organization is unentitled, the row routes to Radient
 *      Console for trial/subscription even if the admin owns a separate
 *      entitled organization.
 *   3. A non-admin `recipient` row waiting on pending `escalated_orgs` NEVER
 *      falls back to `defaultTenantId` (which may be an org where they are a
 *      plain member); direct Accept is shown only if they own/admin a separate
 *      entitled organization in `candidateTenants`.
 */
export function resolveCrossingRequestReviewState(
	request: TeamBridgeCrossingRequest,
	options: {
		candidateTenants?: readonly TeamBridgeCrossingCandidateTenant[];
		defaultTenantId?: string | null;
		splitPerEscalatedOrg?: boolean;
	} = {},
): CrossingRequestReviewState {
	const hasExplicitCandidates = options.candidateTenants !== undefined;
	const candidateTenants = options.candidateTenants ?? [];
	const defaultTenantId = options.defaultTenantId ?? null;
	const splitPerEscalatedOrg = options.splitPerEscalatedOrg ?? false;

	const seenPending = new Set<string>();
	const pendingEscalatedOrgs: TeamBridgeCrossingEscalatedOrg[] = [];
	for (const org of request.escalated_orgs ?? []) {
		if (org.status !== "pending") continue;
		if (seenPending.has(org.tenant_id)) continue;
		seenPending.add(org.tenant_id);
		pendingEscalatedOrgs.push(org);
	}
	const pendingEscalatedOrgNames = pendingEscalatedOrgs
		.map((org) => org.tenant_name.trim() || org.tenant_id)
		.join(", ");

	const candidateById = new Map<string, TeamBridgeCrossingCandidateTenant>();
	for (const tenant of candidateTenants) {
		candidateById.set(tenant.tenant_id, tenant);
	}

	if (request.review_role === "org_admin") {
		const explicitId = request.escalated_tenant_id?.trim() || "";
		let lockedOrgs: TeamBridgeCrossingEscalatedOrg[] = [];

		if (
			explicitId &&
			(splitPerEscalatedOrg || pendingEscalatedOrgs.length <= 1)
		) {
			const matchedPending = pendingEscalatedOrgs.find(
				(org) => org.tenant_id === explicitId,
			);
			const orgName =
				request.escalated_tenant_name?.trim() ||
				candidateById.get(explicitId)?.tenant_name?.trim() ||
				matchedPending?.tenant_name?.trim() ||
				explicitId;
			lockedOrgs = [
				{
					tenant_id: explicitId,
					tenant_name: orgName,
					status: "pending",
				},
			];
		} else if (pendingEscalatedOrgs.length > 0) {
			const filtered =
				candidateTenants.length > 0
					? pendingEscalatedOrgs.filter((org) => {
							const cand = candidateById.get(org.tenant_id);
							return cand !== undefined && isAdminCandidateTenant(cand);
						})
					: [...pendingEscalatedOrgs];
			lockedOrgs = filtered.map((org) => ({
				...org,
				tenant_name:
					org.tenant_name.trim() ||
					candidateById.get(org.tenant_id)?.tenant_name?.trim() ||
					org.tenant_id,
			}));
			if (explicitId) {
				const idx = lockedOrgs.findIndex((org) => org.tenant_id === explicitId);
				if (idx > 0) {
					const [primary] = lockedOrgs.splice(idx, 1);
					lockedOrgs.unshift(primary);
				} else if (idx === -1 && lockedOrgs.length === 0) {
					const orgName =
						request.escalated_tenant_name?.trim() ||
						candidateById.get(explicitId)?.tenant_name?.trim() ||
						explicitId;
					lockedOrgs = [
						{
							tenant_id: explicitId,
							tenant_name: orgName,
							status: "pending",
						},
					];
				}
			}
		}

		const lockedCandidates: TeamBridgeCrossingCandidateTenant[] = [];
		for (const org of lockedOrgs) {
			const cand = candidateById.get(org.tenant_id);
			if (cand && isAdminCandidateTenant(cand)) {
				lockedCandidates.push(cand);
			}
		}

		const acceptTenants = lockedCandidates.filter((tenant) => tenant.entitled);

		const canAccept = acceptTenants.length > 0;
		let billingCta: "trial" | "subscribe" | null = null;
		let unentitledTenantId: string | null = null;
		if (!canAccept) {
			if (lockedCandidates.length > 0) {
				const trialCandidate = lockedCandidates.find(
					(tenant) => tenant.trial_eligible,
				);
				if (trialCandidate) {
					billingCta = "trial";
					unentitledTenantId = trialCandidate.tenant_id;
				} else {
					billingCta = "subscribe";
					unentitledTenantId = lockedCandidates[0].tenant_id;
				}
			} else if (lockedOrgs.length > 0) {
				billingCta = !hasExplicitCandidates ? "trial" : "subscribe";
				unentitledTenantId = lockedOrgs[0].tenant_id;
			}
		}

		const escalatedOrgDisplay =
			lockedOrgs.length === 1
				? lockedOrgs[0].tenant_name.trim() || lockedOrgs[0].tenant_id
				: lockedOrgs.length > 1
					? lockedOrgs
							.map((org) => org.tenant_name.trim() || org.tenant_id)
							.join(", ")
					: request.escalated_tenant_name?.trim() || null;

		return {
			reviewRole: "org_admin",
			pendingEscalatedOrgs,
			pendingEscalatedOrgNames,
			escalatedRecipientDisplay: formatEscalatedRecipient(request),
			escalatedOrgDisplay,
			acceptTenants,
			acceptFallbackTenantId: null,
			canAccept,
			billingCta,
			unentitledTenantId,
			declineOrgs: lockedOrgs,
			declineTenantId: lockedOrgs[0]?.tenant_id ?? (explicitId || undefined),
			waitingForAdminApproval: false,
		};
	}

	const adminCandidates = candidateTenants.filter(isAdminCandidateTenant);
	const entitledAdminTenants = adminCandidates.filter(
		(tenant) => tenant.entitled,
	);

	if (pendingEscalatedOrgs.length > 0) {
		return {
			reviewRole: "recipient",
			pendingEscalatedOrgs,
			pendingEscalatedOrgNames,
			escalatedRecipientDisplay: null,
			escalatedOrgDisplay: null,
			acceptTenants: entitledAdminTenants,
			acceptFallbackTenantId: null,
			canAccept: entitledAdminTenants.length > 0,
			billingCta: null,
			unentitledTenantId: null,
			declineOrgs: [],
			declineTenantId: undefined,
			waitingForAdminApproval: true,
		};
	}

	// Legacy defaultTenantId fallback applies strictly when an older server
	// omitted both `candidate_tenants` and `review_role`. An explicit empty
	// `candidateTenants: []` must never re-enable a dead-end Accept button.
	const legacyDefaultFallback =
		!hasExplicitCandidates &&
		request.review_role === undefined &&
		Boolean(defaultTenantId);
	const canAccept = entitledAdminTenants.length > 0 || legacyDefaultFallback;
	const trialEligibleTenant = candidateTenants.find(
		(tenant) => tenant.trial_eligible,
	);
	let billingCta: "trial" | "subscribe" | null = null;
	let unentitledTenantId: string | null = null;
	if (!canAccept) {
		if (trialEligibleTenant || candidateTenants.length === 0) {
			billingCta = "trial";
			unentitledTenantId =
				trialEligibleTenant?.tenant_id ?? defaultTenantId ?? null;
		} else {
			billingCta = "subscribe";
			unentitledTenantId =
				candidateTenants[0]?.tenant_id ?? defaultTenantId ?? null;
		}
	}

	return {
		reviewRole: "recipient",
		pendingEscalatedOrgs,
		pendingEscalatedOrgNames,
		escalatedRecipientDisplay: null,
		escalatedOrgDisplay: null,
		acceptTenants: entitledAdminTenants,
		acceptFallbackTenantId:
			entitledAdminTenants.length === 0 && legacyDefaultFallback
				? defaultTenantId
				: null,
		canAccept,
		billingCta,
		unentitledTenantId,
		declineOrgs: [],
		declineTenantId: undefined,
		waitingForAdminApproval: false,
	};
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
