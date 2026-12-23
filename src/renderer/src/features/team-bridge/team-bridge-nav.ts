import { t } from "@shared/i18n";
import { MessagesSquare } from "lucide-react";
import { requestsWaitingLabel } from "./team-bridge-approvals-model";
import {
	crossingAttentionBreakdown,
	isCrossingEnabled,
} from "./team-bridge-crossing-model";
import { useVisibleHeldCount } from "./team-bridge-held-hide-preference";
import {
	TEAM_BRIDGE_ALL_SCOPE,
	pendingHumanInvitations,
} from "./team-bridge-model";
import { useTeamBridgeAccount } from "./team-bridge-owner";
import { useTeamBridgeUnreadView } from "./team-bridge-unread-sync";
import {
	useTeamBridgeConversations,
	useTeamBridgeStatus,
	useTeamBridgeUnread,
} from "./use-team-bridge";
import { useApprovalRequests } from "./use-team-bridge-approvals";
import {
	useCrossingFeedInvalidation,
	useCrossingSummary,
} from "./use-team-bridge-crossing";
import { useHeldMessages } from "./use-team-bridge-holds";

/**
 * The sidebar descriptor for the Team Bridge row.
 *
 * WHY IT LIVES HERE, NOT IN `sidebar-navigation.tsx`. The Library lane is
 * adding the sidebar's overflow group in that file, and two lanes editing one
 * 1000-line destination list is how a row is lost in a rebase. This module
 * exposes exactly the fields that list already knows how to render
 * (`label`, `path`, `attention`, `attentionName`, `attentionTag`), so the
 * overflow group can spread it in one line and the badge keeps its single
 * source.
 *
 * THE BADGE IS THE OVERFLOW ROW'S, NOT A NEW ROW'S. `attention` is the unmuted
 * unread total (the shared view's `total`); the sidebar's own renderer draws it with the
 * `attention` badge primitive at the row's trailing edge, inside the 30px row,
 * so the More group's collapsed state shows the count without expanding the
 * group and without spending another row. The mark is deliberately the quiet
 * register: a person scanning the rail should see that something is waiting,
 * not a second accent competing with approvals.
 *
 * `enabled` is the capability gate. A backend that does not publish
 * `team_bridge_conversations` is not polled and gets no row at all: a
 * destination whose every call 404s is worse than no destination.
 */
export const TEAM_BRIDGE_PATH = "/team-bridge";

/** The query parameter for the view the single Team Bridge badge counts. */
export const TEAM_BRIDGE_REQUESTS_VIEW_PARAM = "view";
export const TEAM_BRIDGE_REQUESTS_PATH = `${TEAM_BRIDGE_PATH}?${new URLSearchParams({ [TEAM_BRIDGE_REQUESTS_VIEW_PARAM]: "requests" })}`;
export const TEAM_BRIDGE_INVITATIONS_PATH = `${TEAM_BRIDGE_PATH}?${new URLSearchParams({ [TEAM_BRIDGE_REQUESTS_VIEW_PARAM]: "invitations" })}`;
export type TeamBridgeBadgeView = "requests" | "invitations";
export const TEAM_BRIDGE_TOUR_TAG = "nav-team-bridge";
export const TEAM_BRIDGE_BADGE_TAG = "nav-team-bridge-badge";

export type TeamBridgeNavItem = {
	icon: typeof MessagesSquare;
	label: string;
	path: string;
	tourTag: string;
	attention: number;
	/** A request, hold or invitation waits on the user; unread messages alone do not. */
	needsYou: boolean;
	attentionTag: string;
	attentionName: (count: number) => string;
};

export function useTeamBridgeNavItem(
	enabled: boolean,
	{ allowInvitationFallback = false } = {},
): TeamBridgeNavItem | null {
	// The badge is the ACCOUNT aggregate, never one org's count: the sidebar
	// asks for "is anything waiting anywhere", which is exactly the single
	// `scope=account` read. The page reads the same cache for its per-org
	// counts, so mounting both costs one request.
	const { accountId } = useTeamBridgeAccount();
	const status = useTeamBridgeStatus(enabled);
	const ready =
		enabled && Boolean(accountId) && status.data?.account_id === accountId;
	const unread = useTeamBridgeUnread(ready, TEAM_BRIDGE_ALL_SCOPE, {
		accountId,
	});
	/*
	 * THE SAME NUMBER THE RAIL SHOWS. The aggregate read above keeps the badge
	 * polled; the count itself is the shared unread view, which merges that
	 * aggregate with the per-conversation rows the rail renders, so the badge
	 * cannot claim unread that no row shows (see `team-bridge-unread-sync.ts`).
	 */
	const view = useTeamBridgeUnreadView(ready ? accountId : undefined);
	// Normally the shell watcher owns account-wide discovery, even with no
	// unread. Only the visible app sidebar opts into discovery when it has no
	// live watcher; a passive consumer must not start an account list on mount.
	const invitationReady =
		ready && status.data?.state === "ready" && status.data.local.enabled;
	const conversations = useTeamBridgeConversations(
		TEAM_BRIDGE_ALL_SCOPE,
		invitationReady &&
			allowInvitationFallback &&
			(!globalThis.window?.api?.desktop?.teamBridge ||
				status.data?.read_only === true),
		accountId,
	);
	const invitations = invitationReady
		? pendingHumanInvitations(
				conversations.data?.conversations ?? [],
				accountId,
			).length
		: 0;
	/*
	 * APPROVAL REQUESTS OUTRANK INVITATIONS, THEN UNREAD IN THE ONE BADGE SLOT. A request is a
	 * teammate's agent blocked on this person's answer; an unread message is
	 * not blocked on anything. The row has one trailing badge (the sidebar's
	 * one-fact-per-slot rule), so while any request waits the badge counts
	 * requests and the row's name says "N requests waiting" (spec
	 * request.badge). Otherwise count actionable invitations, then unread.
	 * `pending_count` is the DECIDABLE rows only, the ones a person can act on.
	 */
	const requests = useApprovalRequests(ready);
	/* Held messages the owner can act on count toward the same badge: they are
	   decided on the same Approvals panel the badge opens (B4b). */
	const holds = useHeldMessages(ready);
	const visibleHeld = useVisibleHeldCount(holds.data);
	/* Gate Crossing live feed & summary strictly on `status.data.crossing_enabled`
	   so `BRIDGE_CROSSING_ENABLED=false` causes zero polling or retries (B3).
	   When `unread` already succeeded, Go `omitempty` omitted keys are authoritative
	   0s, so `/crossing/summary` only runs as a fallback when `unread` is unavailable
	   (e.g. a signed-in account with no Team org yet). */
	const crossingEnabled =
		enabled && Boolean(accountId) && isCrossingEnabled(status.data);
	useCrossingFeedInvalidation(crossingEnabled);
	const crossingSummary = useCrossingSummary(
		crossingEnabled && !(ready && unread.data),
	);
	if (!enabled) return null;
	const requestCount = ready ? (requests.data?.pending_count ?? 0) : 0;
	const heldCount = ready ? visibleHeld : 0;
	const crossing = crossingEnabled
		? crossingAttentionBreakdown(
				crossingSummary.data,
				ready ? unread.data : undefined,
				{
					summaryUpdatedAt: crossingSummary.dataUpdatedAt,
					unreadUpdatedAt: unread.dataUpdatedAt,
				},
			)
		: { requests: 0, outbound: 0, inbound: 0, total: 0 };
	const waiting = requestCount + heldCount + crossing.total;
	const hasEligibleTeamOrg =
		ready &&
		status.data?.state === "ready" &&
		status.data?.surface_state !== "A";
	// Disabled observers can still expose cached data: unresolved auth is zero.
	const unreadTotal = ready && unread.data ? view.total : 0;
	return {
		icon: MessagesSquare,
		label: t("ui.teamBridge.nav.label"),
		/*
		 * The badge and the landing agree (UX review U1): while the badge counts
		 * requests, the row opens Requests -> Waiting (or Team Bridge root when
		 * no Team org is active yet so pending Crossing requests render above the
		 * noOrgPanel). The page consumes `view` once and clears it.
		 */
		path:
			waiting > 0
				? hasEligibleTeamOrg
					? TEAM_BRIDGE_REQUESTS_PATH
					: TEAM_BRIDGE_PATH
				: invitations > 0
					? TEAM_BRIDGE_INVITATIONS_PATH
					: TEAM_BRIDGE_PATH,
		tourTag: TEAM_BRIDGE_TOUR_TAG,
		attention: waiting || invitations || unreadTotal,
		needsYou: waiting > 0 || invitations > 0,
		attentionTag: TEAM_BRIDGE_BADGE_TAG,
		attentionName: (count: number) => {
			/* Requests alone keep their own wording; once holds or outbound/inbound
			   approvals are in the count, the label names "items". */
			const onlyCrossingRequests =
				requestCount === 0 &&
				heldCount === 0 &&
				crossing.requests > 0 &&
				crossing.outbound === 0 &&
				crossing.inbound === 0;
			const label =
				waiting <= 0
					? null
					: onlyCrossingRequests
						? t("ui.teamBridgeCrossing.nav.waiting_requests", { count })
						: heldCount > 0 ||
								crossing.outbound > 0 ||
								crossing.inbound > 0 ||
								crossing.requests > 0
							? t("ui.teamBridge.holds.waiting_total", { count })
							: requestsWaitingLabel(count);
			return label
				? t("ui.teamBridge.approvals.nav_name", { label })
				: invitations > 0
					? t("ui.teamBridge.nav.invitations", { count })
					: t("ui.teamBridge.nav.unread", { count });
		},
	};
}
