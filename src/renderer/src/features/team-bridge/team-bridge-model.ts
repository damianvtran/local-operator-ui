import type { AgentMessagesStatus } from "../../../../shared/agent-messages-contract";
import { isOrgMfaRefusalCode } from "../../../../shared/radient-org-mfa";
import { teamBridgeAgentSessionSchema } from "../../../../shared/team-bridge-contract";
import type {
	TeamBridgeConversation,
	TeamBridgeConversationList,
	TeamBridgeDirectoryMember,
	TeamBridgeMemberInput,
	TeamBridgeMessage,
	TeamBridgeNotify,
	TeamBridgeSenderKind,
	TeamBridgeTenantId,
} from "../../../../shared/team-bridge-contract";
import {
	type ChiefLabels,
	composeChiefLabel,
	nameKey,
} from "../../../../shared/team-bridge-labels";

/*
 * Re-exported so every renderer caller keeps one import site; the definitions
 * live in `src/shared` because the main-process banner composes the same label
 * (`team-bridge-notifier.ts`) and main cannot import renderer modules.
 */
export { type ChiefLabels, composeChiefLabel, nameKey };

/**
 * The Team Bridge list's scope: one organization's tenant id, or every
 * organization the signed-in account belongs to.
 *
 * "all" is a sentinel, never a tenant id: the server's account read is the
 * only place the merged view comes from, and no write ever accepts it.
 */
export const TEAM_BRIDGE_ALL_SCOPE = "all";
export type TeamBridgeScope = typeof TEAM_BRIDGE_ALL_SCOPE | TeamBridgeTenantId;

/**
 * Brand a tenant id read from a membership row.
 *
 * The one caller that needs this at an untyped boundary is the menu: Radix
 * hands `onValueChange` a plain string built from our own radio values.
 */
export function asTeamBridgeTenantId(value: string): TeamBridgeTenantId {
	return value as TeamBridgeTenantId;
}

/** A menu/radio value back into the scope union, sentinel first. */
export function teamBridgeScopeFromValue(value: string): TeamBridgeScope {
	return value === TEAM_BRIDGE_ALL_SCOPE
		? TEAM_BRIDGE_ALL_SCOPE
		: asTeamBridgeTenantId(value);
}

/**
 * What a switcher row is (RFC v2.4 Amendment A): one of the reader's PRIVATE
 * Team organizations, or a public COMMUNITY they joined.
 *
 * WHY A TYPED KIND AND NOT A FLAG ON ONE SHAPE. "All organizations" merges
 * private organizations only - a community never enters the merged view, its
 * unread total or its channel list (the operator: merged would be "too
 * crowded", and a public room must never read as part of a private org). The
 * guarantee is a type error, not a filter someone can forget: every merged-scope
 * input (`organizationOptions`, `visibleConversationRows`, the scope union) is
 * typed `TeamBridgeOrganization`, whose `kind` can only be `"private"`, so a
 * `TeamBridgeCommunity` (`kind: "community"`, its own branded id) does not
 * type-check there.
 */
export type TeamBridgeOrganizationKind = "private" | "community";

/** One row of the organization switcher, after memberships and counts are joined. */
export type TeamBridgeOrganization = {
	/**
	 * Always private. Optional only because every row built before Amendment A
	 * (and every fixture) omits it, and an absent kind has always meant a private
	 * Team org; `"community"` is unassignable by construction.
	 */
	kind?: "private";
	tenantId: TeamBridgeTenantId;
	name: string;
	role: string;
	unread: number;
	/** Cold-open hint only: unknown is not evidence that other orgs are ineligible. */
	openingEligible?: boolean;
	/**
	 * A pending invitation to this private org rather than a membership (D22).
	 * No client read supplies one yet - the invitation surface ships with the
	 * community client - so today this is only ever set by stories and tests;
	 * the switcher marks the row "Invited" and the opening rule prefers it.
	 */
	invited?: boolean;
};

/**
 * A community id: a different namespace from tenant ids (the community
 * registry's `community_id`, Amendment A §1), branded so neither can be passed
 * where the other is expected.
 */
export type TeamBridgeCommunityId = string & {
	readonly __teamBridgeCommunityId: unique symbol;
};

/** Brand a community id read from the community client's list. */
export function asTeamBridgeCommunityId(value: string): TeamBridgeCommunityId {
	return value as TeamBridgeCommunityId;
}

/**
 * One joined community in the switcher's Communities group. Each is its own
 * scope with its own unread count; there is no merged community view.
 */
export type TeamBridgeCommunity = {
	kind: "community";
	communityId: TeamBridgeCommunityId;
	name: string;
	unread: number;
};

/**
 * Past this many joined communities the Communities group gains a search field
 * and scrolls (frame D21's inset: 8 joined, 6 rows visible). The number is the
 * RFC's ("scrolling past 6, with search"), not a measured fit.
 */
export const TEAM_BRIDGE_COMMUNITY_SEARCH_THRESHOLD = 6;

/** What the switcher renders, already split into its two groups. */
export type TeamBridgeSwitcherGroups = {
	/** Private orgs only; the "All organizations" row merges exactly these. */
	organizations: TeamBridgeOrganization[];
	/** Sum of `organizations`' counts; a community's count never adds in. */
	organizationsUnread: number;
	/** Joined communities matching `query`, in the provider's order. */
	communities: TeamBridgeCommunity[];
	/** Whether the Communities group (with Browse) is drawn at all. */
	showCommunities: boolean;
	/** More than six joined: draw the search field and cap the group's height. */
	searchCommunities: boolean;
};

/**
 * Split the switcher's rows into Organizations and Communities (Amendment A §2).
 *
 * The Communities group is hidden only when the account has joined none AND the
 * community feature is off: a member of a community whose flag was later turned
 * off still sees (and can leave) what they joined, and with the flag on an
 * account with none still gets "Browse communities…". Search is decided on the
 * JOINED count, not the filtered one, so typing never removes the field the
 * reader is typing into.
 *
 * `organizationsUnread` exists for callers without the account aggregate; the
 * page keeps passing the aggregate's own total, which is read from the private
 * bridge and so cannot contain a community either.
 */
export function teamBridgeSwitcherGroups({
	organizations,
	communities,
	communitiesEnabled,
	query = "",
}: {
	organizations: readonly TeamBridgeOrganization[];
	communities: readonly TeamBridgeCommunity[];
	communitiesEnabled: boolean;
	query?: string;
}): TeamBridgeSwitcherGroups {
	/*
	 * Defence in depth for untyped boundaries (a cast IPC payload, a `.mjs`
	 * fixture): a row claiming to be a community is dropped from the private
	 * group even if it reached a `TeamBridgeOrganization[]` by a cast.
	 */
	const privateOrganizations = organizations.filter(
		(organization) =>
			(organization.kind as TeamBridgeOrganizationKind | undefined) !==
			"community",
	);
	const needle = query.trim().toLocaleLowerCase();
	return {
		organizations: privateOrganizations,
		organizationsUnread: privateOrganizations.reduce(
			(sum, organization) => sum + organization.unread,
			0,
		),
		communities: needle
			? communities.filter((community) =>
					community.name.toLocaleLowerCase().includes(needle),
				)
			: [...communities],
		showCommunities: communitiesEnabled || communities.length > 0,
		searchCommunities:
			communities.length > TEAM_BRIDGE_COMMUNITY_SEARCH_THRESHOLD,
	};
}

/**
 * Pure render decisions for the Team Bridge page.
 *
 * Kept out of the components for the same reason the chat transcript's helpers
 * are: a title rule, a member sort or an unread total is testable without a
 * DOM, and a component that re-derives one is how the list row and the thread
 * header come to disagree about what a conversation is called.
 */

/**
 * A member's stored name; an agent's never repeats its owner ("X (X)").
 *
 * For surfaces holding a conversation's member rows but no directory (the
 * owner-audit title, the mention fallback for unlisted members): with no owner
 * to compare against, a self-composed "X (X)" is no name and the legacy
 * "Member" placeholder is nobody, exactly as `conversationTitle` reads them.
 */
export function memberStoredName(member: {
	kind: "human" | "agent";
	display_label: string;
}): string | null {
	return member.kind === "agent"
		? storedAgentName(member.display_label, null)
		: storedLabel(member.display_label);
}

/**
 * The name to render for a conversation.
 *
 * - a named group/channel uses its name;
 * - a DM is named for the OTHER person (and, when that person is an agent, the
 *   agent's own label), because "Direct message" as a title tells the reader
 *   nothing about who they are talking to;
 * - an unnamed group/channel lists its members, capped so a 40-person channel
 *   does not turn the row into a paragraph.
 *
 * Returns `null` when nothing can be named; the caller renders its untitled
 * copy rather than an empty string.
 */
export function conversationTitle(
	conversation: TeamBridgeConversation,
	selfAccountId?: string,
): string | null {
	const name = conversation.name?.trim();
	if (name) return name;
	const others = conversation.members.filter(
		(member) =>
			member.state !== "removed" &&
			!(member.kind === "human" && member.account_id === selfAccountId),
	);
	if (conversation.kind === "dm") {
		const other =
			others.find((member) => member.state === "active") ?? others[0];
		return other ? memberStoredName(other) : null;
	}
	const labels = others
		.filter((member) => member.state === "active")
		.map(memberStoredName)
		.filter((label): label is string => label !== null);
	if (labels.length === 0) return null;
	if (labels.length <= 3) return labels.join(", ");
	return `${labels.slice(0, 2).join(", ")} +${labels.length - 2}`;
}

/**
 * Whether the caller is looking at a discoverable channel they have not joined.
 *
 * An EXPLICIT pair is required: `discoverable: true` beside `member: false`.
 * A server older than the discoverable slice omits both, and a page that read
 * an absent `member` as false would turn every row into a preview and stop
 * fetching its history. Absence therefore means "cannot say", never "not a
 * member".
 *
 * A preview row is readable metadata only: the rail may show its name and
 * count, but the thread must not request or render bodies — the server answers
 * `not_a_member` for exactly that read.
 */
export function isPreviewConversation(
	conversation: Pick<TeamBridgeConversation, "discoverable" | "member">,
): boolean {
	return conversation.discoverable === true && conversation.member === false;
}

function viewerIsInvited(
	conversation: TeamBridgeConversation,
	accountId: string | undefined,
): boolean {
	return (
		Boolean(accountId) &&
		conversation.members.some(
			(member) =>
				member.kind === "human" &&
				member.account_id === accountId &&
				member.state === "invited",
		)
	);
}

/** `member: true` means a row exists, not that the human has joined. */
export function isPendingHumanInvitation(
	conversation: TeamBridgeConversation,
	accountId: string | undefined,
): boolean {
	return (
		conversation.status === "open" &&
		(conversation.kind === "channel" || conversation.kind === "group") &&
		!isPreviewConversation(conversation) &&
		viewerIsInvited(conversation, accountId)
	);
}

/** Metadata may be listed before history is readable, even if a room is archived. */
export function isTeamBridgeMetadataOnly(
	conversation: TeamBridgeConversation,
	accountId: string | undefined,
): boolean {
	return (
		isPreviewConversation(conversation) ||
		viewerIsInvited(conversation, accountId)
	);
}

/** Account-scoped receipt projection. Never infer an invite from a new active row. */
export function pendingHumanInvitations(
	conversations: readonly TeamBridgeConversation[],
	accountId: string | undefined,
): TeamBridgeConversation[] {
	return conversations.filter((row) =>
		isPendingHumanInvitation(row, accountId),
	);
}

/**
 * The notification register a conversation row carries.
 *
 * `notify` is the newer field; `muted` predates it and every page still carries
 * it. Reading the pair here — one place — is what keeps the row's bell glyph,
 * the menu's checked row and the optimistic write from disagreeing about what
 * "muted" means while servers roll forward at different speeds.
 */
export function notificationPreference(
	conversation: Pick<TeamBridgeConversation, "notify" | "muted">,
): TeamBridgeNotify {
	return conversation.notify ?? (conversation.muted ? "mute" : "all");
}

/** True exactly when the row's quiet bell should be drawn. */
export function showsMutedGlyph(
	conversation: Pick<TeamBridgeConversation, "notify" | "muted">,
): boolean {
	return notificationPreference(conversation) === "mute";
}

/**
 * The register a conversation's unread count wears on its rail row.
 *
 * ONE SOURCE FOR A CLASSIFICATION, NOT A PROP (design review round 1, D1). The
 * badge splits counts in two: an ACCENT mark for attention, the quiet numeral
 * for a total. A muted conversation's count is a total - it stays on its row so
 * the reader can see it, and it is deliberately kept out of the sidebar badge,
 * because a mute is the reader saying "do not interrupt me" - so drawing it in
 * the accent pill made the loudest mark on the rail the one the badge had been
 * told not to count (two accent "1"s beside a nav 0). Muted therefore wears the
 * quiet register; the mute glyph beside it says why.
 *
 * It lives here, beside the predicate the badge itself excludes muted rows
 * with, so the row's mark and the badge's arithmetic cannot drift apart again.
 */
export function unreadRegister(
	conversation: Pick<TeamBridgeConversation, "notify" | "muted">,
): "attention" | "quiet" {
	return showsMutedGlyph(conversation) ? "quiet" : "attention";
}

/**
 * The immediate Mute/Unmute item's next value.
 *
 * Unmute returns to `all`, Slack's behaviour: the item is a toggle, not a
 * restore of whatever level preceded the mute. A reader who wants `mention`
 * back picks it from the radio rows, which are the explicit statement of the
 * preference.
 */
export function toggledMuteNotify(notify: TeamBridgeNotify): TeamBridgeNotify {
	return notify === "mute" ? "all" : "mute";
}

/*
 * THE READER'S OWN AGENT'S WAKE LEVEL (wake-on-every-message).
 *
 * The hub now wakes an active agent member on every message by default
 * (`notify: all`) and lets the agent judge relevance; an @-mention still means
 * a reply is expected. `mention` narrows it to @-mentions of the agent plus
 * replies in threads it follows, and `mute` stops every wake, @-mentions
 * included (agent-server wake contract, decided in review round 1). That is
 * the AGENT member's row, not the reader's own banner register, so it has its
 * own helpers: the two must never be read through each other.
 */

/** The three agent wake levels, in the menu's order (loudest first). */
export const TEAM_BRIDGE_AGENT_NOTIFY_OPTIONS: ReadonlyArray<{
	value: TeamBridgeNotify;
	labelKey:
		| "ui.teamBridge.agentNotify.all"
		| "ui.teamBridge.agentNotify.mention"
		| "ui.teamBridge.agentNotify.mute";
}> = [
	{ value: "all", labelKey: "ui.teamBridge.agentNotify.all" },
	{ value: "mention", labelKey: "ui.teamBridge.agentNotify.mention" },
	{ value: "mute", labelKey: "ui.teamBridge.agentNotify.mute" },
];

/**
 * The reader's own agent's ACTIVE member row in this conversation, or null.
 *
 * Only an active agent is woken at all: an invited one is answered on the
 * Invitations screen, and a left/removed one is not there to wake, so neither
 * gets the control.
 */
export function ownActiveAgent(
	conversation: Pick<TeamBridgeConversation, "members">,
	selfAccountId: string | undefined,
): TeamBridgeConversation["members"][number] | null {
	if (!selfAccountId) return null;
	return (
		conversation.members.find(
			(member) =>
				member.kind === "agent" &&
				member.account_id === selfAccountId &&
				member.state === "active",
		) ?? null
	);
}

/**
 * The level the server reports for that agent row, or null when it reports none.
 *
 * Null, not a guessed `all`: a hub from before this change STORED `mute` for
 * agents and may not serialize the field, so guessing would check a row that
 * is false. The menu then checks nothing.
 *
 * Where the value comes from: the hub projects the effective level onto the
 * caller's OWN agent rows in every conversation view (list and get), and the
 * agent-notify write's answer carries it too (`withServedOwnAgentNotify`).
 */
export function agentNotifyLevel(
	agent: TeamBridgeConversation["members"][number],
): TeamBridgeNotify | null {
	const served = (agent as { notify?: unknown }).notify;
	return served === "all" || served === "mention" || served === "mute"
		? served
		: null;
}

/**
 * What the conversation menu needs to draw the "Wake your agent for" group: present
 * only for an active own agent, carrying its served level (or null).
 */
export function ownAgentMenuState(
	conversation: Pick<TeamBridgeConversation, "members">,
	selfAccountId: string | undefined,
): { notify: TeamBridgeNotify | null } | undefined {
	const agent = ownActiveAgent(conversation, selfAccountId);
	return agent ? { notify: agentNotifyLevel(agent) } : undefined;
}

/**
 * Fold the agent-notify route's answer into a cached page.
 *
 * WHY: the hub's answer to the endpoint-addressed notify write is the
 * conversation as seen by the AGENT's member key, which is the one view sure
 * to carry the level just stored. A list refetch alone is only as good as the
 * hub's list projection: if it ever omits the field again (an older hub, a
 * rollback), the checked row would vanish the moment the write settles
 * (review round 1, R1-1). So the served level from the answer is written into
 * the cache, and the later refetch can only replace it with another served
 * value, never with the optimistic guess.
 *
 * Only the agent's `notify` is taken from the answer. The rest of that view is
 * rendered from the agent's perspective (its own `notify`/`muted`/unread are
 * not the reader's), so replacing the whole row would overwrite the reader's
 * banner register with the agent's. An answer without a recognised level
 * changes nothing.
 */
export function withServedOwnAgentNotify(
	page: TeamBridgeConversationList,
	answer: Pick<TeamBridgeConversation, "id" | "tenant_id" | "members">,
	selfAccountId: string,
): TeamBridgeConversationList {
	const agent = ownActiveAgent(answer, selfAccountId);
	const served = agent ? agentNotifyLevel(agent) : null;
	if (served === null) return page;
	return withOwnAgentNotify(
		page,
		{ conversationId: answer.id, tenantId: answer.tenant_id },
		selfAccountId,
		served,
	);
}

/**
 * The optimistic patch for the reader's own agent's level: only that agent's
 * active row in that one conversation moves; the reader's own `notify` and
 * every other row are untouched.
 */
export function withOwnAgentNotify(
	page: TeamBridgeConversationList,
	target: { conversationId: string; tenantId: string },
	selfAccountId: string,
	notify: TeamBridgeNotify,
): TeamBridgeConversationList {
	return {
		...page,
		conversations: page.conversations.map((row) =>
			row.id === target.conversationId && row.tenant_id === target.tenantId
				? {
						...row,
						members: row.members.map((member) =>
							member.kind === "agent" &&
							member.account_id === selfAccountId &&
							member.state === "active"
								? { ...member, notify }
								: member,
						),
					}
				: row,
		),
	};
}

/**
 * Undo ONE agent-level write without undoing a later one (review round 2, R2-1).
 *
 * WHY NOT A PAGE SNAPSHOT: TanStack's mutation scope orders `mutationFn` on the
 * wire but runs every `onMutate` immediately, so a second pick B patches the
 * cache while an earlier pick A is still in flight. Restoring A's whole-page
 * snapshot on A's failure would put the pre-A level back over B's optimistic
 * one. So the rollback is per row and conditional: the agent row returns to
 * `previous` only while it still holds the value this write applied. A later
 * pick, or a served value folded in since, has moved it, and that is left alone.
 *
 * `previous` null means the row carried no served level; the field is removed
 * rather than replaced with a guess. Two picks of the SAME value are
 * indistinguishable here; then the rollback applies and the later pick's own
 * answer, or the settle-time refetch, restores the served level.
 */
export function withOwnAgentNotifyRolledBack(
	page: TeamBridgeConversationList,
	target: { conversationId: string; tenantId: string },
	selfAccountId: string,
	applied: TeamBridgeNotify,
	previous: TeamBridgeNotify | null,
): TeamBridgeConversationList {
	return {
		...page,
		conversations: page.conversations.map((row) =>
			row.id === target.conversationId && row.tenant_id === target.tenantId
				? {
						...row,
						members: row.members.map((member) => {
							if (
								member.kind !== "agent" ||
								member.account_id !== selfAccountId ||
								member.state !== "active" ||
								agentNotifyLevel(member) !== applied
							)
								return member;
							if (previous !== null) return { ...member, notify: previous };
							const { notify: _dropped, ...rest } = member as typeof member & {
								notify?: unknown;
							};
							return rest;
						}),
					}
				: row,
		),
	};
}

/** The three notification values, in the menu's order (loudest first). */
export const TEAM_BRIDGE_NOTIFY_OPTIONS: ReadonlyArray<{
	value: TeamBridgeNotify;
	labelKey:
		| "ui.teamBridge.notify.all"
		| "ui.teamBridge.notify.mention"
		| "ui.teamBridge.notify.mute";
}> = [
	{ value: "all", labelKey: "ui.teamBridge.notify.all" },
	{ value: "mention", labelKey: "ui.teamBridge.notify.mention" },
	{ value: "mute", labelKey: "ui.teamBridge.notify.mute" },
];

/**
 * A radio value back into the notify union.
 *
 * Radix hands `onValueChange` a plain string built from our own radio values;
 * this is the one boundary that needs the narrowing, and an unknown value
 * falls back to the loudest register rather than muting by accident.
 */
export function asTeamBridgeNotify(value: string): TeamBridgeNotify {
	return value === "mention" || value === "mute" ? value : "all";
}

/**
 * The optimistic patch for one conversation's notification preference.
 *
 * A conversation list page is scope-keyed, and the same row can live in the
 * merged page and its organization's page; the caller patches every cached
 * page with this function. The pair moves together (`notify` and the legacy
 * `muted`) so no render can read one without the other, and every other row
 * and the page's own paging fields are preserved — an optimistic write must
 * not drop `has_more`/`next_before` and strand the rail's paging.
 */
export function withNotificationPreference(
	page: TeamBridgeConversationList,
	conversationId: string,
	notify: TeamBridgeNotify,
	tenantId?: string,
): TeamBridgeConversationList {
	return {
		...page,
		conversations: page.conversations.map((row) =>
			row.id === conversationId && (!tenantId || row.tenant_id === tenantId)
				? { ...row, notify, muted: notify === "mute" }
				: row,
		),
	};
}

/*
 * ARCHIVE / PERMANENT DELETE (agent-server radient-ml/agent-server#219).
 *
 * WHY THESE ARE GATED ON THE SERVER'S `can_administer` AND NOT ON A ROLE. The
 * rule for who may archive is the server's (conversation owner, or an
 * organization owner/admin on a channel) and it is enforced again on every
 * request. Re-deriving it here from `created_by` or a membership role would be a
 * second copy that drifts, and a button the server then refuses. A server that
 * predates the field sends none, and the menus then offer nothing.
 *
 * ONLY CHANNELS. The server lets a DM or group owner archive their own, but the
 * product surface is channels ("Archive channel"); a DM has no sidebar section
 * to leave and no name to type, so the UI does not offer it. Built-ins can never
 * be archived or deleted (the server refuses both), so the button is not drawn.
 */
export function canArchiveConversation(
	conversation: Pick<
		TeamBridgeConversation,
		"kind" | "status" | "builtin" | "can_administer"
	>,
): boolean {
	return (
		conversation.kind === "channel" &&
		conversation.status === "open" &&
		!conversation.builtin &&
		conversation.can_administer === true
	);
}

/**
 * Rename: the same authority as archive (the hub's rename handler applies the
 * archive rule: conversation owner, or an org owner/admin on a channel; served
 * as `can_administer`), widened to GROUPS because a group has a name too and
 * the hub accepts its rename. Still never a DM (the hub refuses, `rule=dm`,
 * and a DM's title is the other person), never a built-in (`rule=builtin`),
 * never an archived conversation (409 `conversation_archived`).
 */
export function canRenameConversation(
	conversation: Pick<
		TeamBridgeConversation,
		"kind" | "status" | "builtin" | "can_administer"
	>,
): boolean {
	return (
		(conversation.kind === "channel" || conversation.kind === "group") &&
		conversation.status === "open" &&
		!conversation.builtin &&
		conversation.can_administer === true
	);
}

/** Reconcile ONLY canonical editable metadata, not membership or read position.
 * Empty topics are omitted by the hub: a missing response topic is a clear,
 * not permission to retain the old topic. Match both tenant and id.
 */
export function withConversationMetadata(
	page: TeamBridgeConversationList,
	conversationId: string,
	tenantId: string,
	served: { name?: string; topic?: string },
): TeamBridgeConversationList {
	return {
		...page,
		conversations: page.conversations.map((row) =>
			sameRow(row, conversationId, tenantId)
				? { ...row, name: served.name ?? "", topic: served.topic ?? "" }
				: row,
		),
	};
}

/** One row renamed in place on a cached page (the optimistic rename). */
export function withConversationName(
	page: TeamBridgeConversationList,
	conversationId: string,
	name: string,
	tenantId?: string,
): TeamBridgeConversationList {
	return {
		...page,
		conversations: page.conversations.map((row) =>
			sameRow(row, conversationId, tenantId) ? { ...row, name } : row,
		),
	};
}

/** Unarchive and permanent delete: the archived-side counterpart of the above. */
export function canManageArchivedConversation(
	conversation: Pick<
		TeamBridgeConversation,
		"kind" | "status" | "builtin" | "can_administer"
	>,
): boolean {
	return (
		conversation.kind === "channel" &&
		conversation.status === "archived" &&
		!conversation.builtin &&
		conversation.can_administer === true
	);
}

const sameRow = (
	row: TeamBridgeConversation,
	conversationId: string,
	tenantId?: string,
) => row.id === conversationId && (!tenantId || row.tenant_id === tenantId);

/**
 * The page without one conversation: the optimistic half of an archive.
 *
 * The row leaves the sidebar the moment the person confirms; a refusal restores
 * the exact snapshot the mutation took, so this never has to know how to put a
 * row back. Paging fields are preserved for the same reason
 * `withNotificationPreference` preserves them.
 */
export function withoutConversation(
	page: TeamBridgeConversationList,
	conversationId: string,
	tenantId?: string,
): TeamBridgeConversationList {
	return {
		...page,
		conversations: page.conversations.filter(
			(row) => !sameRow(row, conversationId, tenantId),
		),
	};
}

/** The page with one conversation's lifecycle flipped (an unarchive keeps the row on screen). */
export function withConversationStatus(
	page: TeamBridgeConversationList,
	conversationId: string,
	status: TeamBridgeConversation["status"],
	tenantId?: string,
): TeamBridgeConversationList {
	return {
		...page,
		conversations: page.conversations.map((row) =>
			sameRow(row, conversationId, tenantId) ? { ...row, status } : row,
		),
	};
}

/**
 * Everything a selection may resolve against: the live list, then the archived
 * rows that are not already in it.
 *
 * ONE RULE FOR THE VIEW AND THE CONTAINER (review round 1, U1/D1). The view
 * resolved a selected id against live + archived while the container resolved
 * the SAME id against live only, so an archived channel opened from the Archived
 * channels view had no `selected` in the container, its history read stayed
 * disabled, and the banner sat over "No messages yet. Say hello." Both now call
 * this, so the two cannot drift apart again.
 */
export function selectableConversations(
	live: readonly TeamBridgeConversation[],
	archived: readonly TeamBridgeConversation[],
): TeamBridgeConversation[] {
	const known = new Set(live.map((row) => row.id));
	return [...live, ...archived.filter((row) => !known.has(row.id))];
}

/**
 * The rows the Archived channels view lists: archived CHANNELS only (review round 1, U3).
 *
 * The server's archived page holds every archived conversation the caller is a member of
 * (an owner-archived group, a DM archived when its last human left) plus an
 * administrator's archived tenant channels. The view is named "Archived channels", draws a
 * `#` and offers Unarchive and Delete, none of which exist for a DM or a group in this UI
 * (`canManageArchivedConversation` is channels only), so listing them would show a
 * "#"-iconed "Untitled conversation" the reader can open but do nothing with. They are
 * filtered here rather than rendered with another icon: there is no action to put beside
 * them. A row whose status has since flipped to open (an unarchive the cache already
 * applied, before the refetch) is dropped for the same reason.
 */
export function archivedChannelRows(
	rows: readonly TeamBridgeConversation[],
): TeamBridgeConversation[] {
	return rows.filter(
		(row) => row.kind === "channel" && row.status === "archived",
	);
}

/**
 * Whether a history read was refused because the caller is not a member.
 *
 * agent-server answers `not_a_member` for an organization owner/admin reading an archived
 * tenant channel they never joined (agent-server#219, S4): they may archive, unarchive and
 * delete it from the Archived view but are not given its messages. That is a state to state
 * ("you can manage this but not read it"), not a load failure to retry.
 */
export function isNotAMemberRefusal(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		(error as { code?: unknown }).code === "not_a_member"
	);
}

/**
 * Where the reader lands after a channel leaves their rail (review round 1, D2).
 *
 * Archiving or deleting removes the row the page was showing; leaving the target
 * on it painted "Untitled conversation" with a dead composer. The landing is the
 * NEXT channel in the order the rail draws (the one now under the cursor), else
 * the one before it, else the default the page lands on at first load
 * (`defaultLandingConversation`), else nothing (the empty state).
 *
 * `rows` are the sidebar rows (open conversations only) and may still contain the
 * removed one: the optimistic cache write and this call are not ordered, so the
 * function never lands on `removedId` itself.
 */
export function landingAfterRemoval(
	rows: readonly TeamBridgeConversation[],
	removedId: string,
	organizationOrder: readonly string[] = [],
): TeamBridgeTarget | null {
	const { channels, externalChannels } = railSections(rows, organizationOrder);
	const inExternal = externalChannels.findIndex((row) => row.id === removedId);
	const group = inExternal >= 0 ? externalChannels : channels;
	const at =
		inExternal >= 0
			? inExternal
			: channels.findIndex((row) => row.id === removedId);
	const neighbour =
		at >= 0
			? (group[at + 1] ?? group[at - 1])
			: defaultLandingConversation(channels, organizationOrder);
	const remaining = rows.filter((row) => row.id !== removedId);
	const next =
		neighbour && neighbour.id !== removedId
			? neighbour
			: defaultLandingConversation(remaining, organizationOrder);
	return next ? { type: "conversation", id: next.id } : null;
}

/**
 * The cached archived page with the next page appended (U4, "Load more").
 *
 * The result keeps the single-page shape on purpose: the archive, unarchive and
 * delete writes patch every owned page with `withoutConversation` and
 * `withConversationStatus`, and an infinite-query shape would crash them. Rows
 * already present are skipped (a refetch between pages can repeat a boundary
 * row) and the paging fields come from the NEW page, so `has_more` ends the walk.
 */
export function withAppendedPage(
	current: TeamBridgeConversationList,
	next: TeamBridgeConversationList,
): TeamBridgeConversationList {
	const known = new Set(current.conversations.map((row) => row.id));
	return {
		...next,
		conversations: [
			...current.conversations,
			...next.conversations.filter((row) => !known.has(row.id)),
		],
	};
}

/**
 * Whether a refused notification write belongs to the visible conversation.
 *
 * A write settles against the hook instance that started it, and the reader may
 * have selected another conversation while it was in flight. The mutation's
 * variables name the conversation the write belonged to, so comparing them
 * with the current selection keeps A's late refusal from appearing under B.
 */
export function notifyFailureIsVisible(
	failure: {
		isError: boolean;
		variables?: { conversationId: string };
	},
	selectedId: string | null,
): boolean {
	return failure.isError && failure.variables?.conversationId === selectedId;
}

/**
 * The count the thread header states.
 *
 * Insiders keep the live member array and count its ACTIVE rows: the server's
 * `member_count` also includes invitees (agent-server counts active + invited),
 * so preferring it for an insider would make the header disagree with both the
 * avatars beside it and the previous UI's number. A discoverable non-member has
 * no `members` rows at all — membership is the fact the preview withholds — so
 * `member_count` is the only metadata there, and its invited-inclusive total is
 * the honest number the preview can state.
 *
 * Invitees are still VISIBLE: `conversationMembershipCounts` states them
 * separately for the header badge, so counting them here would state the same
 * fact twice in two different totals.
 */
export function conversationMemberCount(
	conversation: Pick<TeamBridgeConversation, "member_count" | "members">,
): number {
	if (conversation.members.length > 0) {
		return conversation.members.filter((member) => member.state === "active")
			.length;
	}
	return conversation.member_count ?? 0;
}

/**
 * The known membership states, kept separate so the header never presents
 * invited agents as active. A preview has no participant rows, so it cannot
 * claim either breakdown from its aggregate count alone.
 */
export function conversationMembershipCounts(
	conversation: Pick<TeamBridgeConversation, "members">,
): { active: number; invited: number } {
	let active = 0;
	let invited = 0;
	for (const member of conversation.members) {
		if (member.state === "active") active += 1;
		if (member.state === "invited") invited += 1;
	}
	return { active, invited };
}

/**
 * TEST-ONLY LEGACY: the pre-one-source badge number. DO NOT FEED A BADGE.
 *
 * This is the arithmetic the nav badge used before the shared unread view
 * existed: the raw aggregate `total`, else a sum of whichever reads happened to
 * answer. It is exactly the split that let a badge and a conversation row
 * disagree about the same unread message (see `team-bridge-unread-sync.ts`), so
 * every production caller moved to the merged view and the live badge reads
 * that.
 *
 * It survives only because two suites still pin the OLD arithmetic against
 * their fixtures (`team-bridge-model.test.mjs`, `team-bridge-scope.test.mjs`).
 * `scripts/team-bridge-scope.test.mjs` also fails if ANY other production
 * module mentions it, which is what stops this formula from sneaking back into
 * a badge; deleting it is a follow-up once those fixtures move to the view.
 *
 * A muted conversation still shows its count on its own row (the user may want
 * to look), but it does not raise the sidebar badge — that is the one place a
 * mute has to be honoured, because the badge is what interrupts.
 */
export function badgeTotal(unread: {
	total: number;
	conversations?: Array<{ muted: boolean; unread_count: number }>;
	organizations?: Array<{ unread: number }>;
}): number {
	const summedConversations = (unread.conversations ?? [])
		.filter((row) => !row.muted)
		.reduce((sum, row) => sum + row.unread_count, 0);
	const summedOrganizations = (unread.organizations ?? []).reduce(
		(sum, row) => sum + row.unread,
		0,
	);
	const summed = Math.max(summedConversations, summedOrganizations);
	// The server's total is authoritative when it says something is waiting. A
	// zero total beside non-zero rows means the two reads raced (a message
	// arrived between them), and falling back to the rows is the answer that
	// cannot undercount.
	if (Number.isFinite(unread.total) && unread.total > 0) {
		return Math.max(0, unread.total);
	}
	return summed;
}

/**
 * Whether the page should claim the attention it is showing.
 *
 * A visible window is already showing the conversation list; a notification on
 * top of it would be noise. The caller passes `document.visibilityState` so a
 * test does not need a DOM.
 */
export function shouldNotify(
	visibility: "visible" | "hidden" | "prerender",
): boolean {
	return visibility === "hidden";
}

/** The messages in display order: oldest first, gaps allowed (purged history). */
export function chronological(
	messages: readonly TeamBridgeMessage[],
): TeamBridgeMessage[] {
	return [...messages].sort((a, b) => a.seq - b.seq);
}

/**
 * The organizations the page may scope to and label rows with, joined with the
 * account aggregate's per-org counts.
 *
 * THE HUB'S TENANT LIST IS AUTHORITATIVE when the status payload carries one
 * (`hubTenants`, the bridge status `status.tenants[]`). It is the bridge's own
 * answer to "which tenants does this account's Team Bridge span", and the
 * conversations page is drawn from that same server. Radient memberships are a
 * separate read with its own lag and its own failures; filtering by them
 * silently dropped every row of a tenant the hub listed but the memberships
 * read lacked, emptying the merged rail (F6 on #1314). So with a hub list:
 * every hub tenant is an organization, in hub order; memberships contribute a
 * name or role only; a membership the hub does not list is not an organization
 * (the bridge has no conversations there to show). Names prefer the hub's
 * `tenant_name`, then the membership's, then the tenant id — a neutral,
 * distinct label, never "Unknown organization" for a tenant the hub vouches for.
 *
 * Without a hub list (status not answered yet, or a backend that predates it)
 * the ACTIVE memberships stay the source, as before.
 *
 * Counts are keyed by tenant id. An organization the aggregate did not mention
 * (a read that raced a membership change, or an ineligible org) renders with a
 * zero rather than disappearing: the switcher is a place to choose a scope, and
 * hiding an org because its count is unknown would make the menu disagree with
 * the list it is built from.
 */
export function organizationOptions(
	memberships: ReadonlyArray<{
		tenant_id: string;
		tenant_name: string;
		role: string;
		status: "active" | "pending" | "disabled";
		plan?: { status: string };
	}>,
	unreadOrganizations: ReadonlyArray<{
		tenant_id: string;
		unread: number;
	}> = [],
	hubTenants?: ReadonlyArray<{
		tenant_id: string;
		tenant_name?: string;
		eligible?: boolean;
	}> | null,
): TeamBridgeOrganization[] {
	const counts = new Map(
		unreadOrganizations.map((row) => [row.tenant_id, row.unread]),
	);
	const active = memberships.filter(
		(membership) => membership.status === "active",
	);
	if (!hubTenants) {
		return active.map((membership) => {
			// Legacy status has no tenant list. Only recognized plan statuses
			// say whether another active membership could be a Team org.
			const plan = membership.plan?.status;
			const openingEligible =
				plan === "active" || plan === "past_due"
					? true
					: plan === "none" || plan === "canceled"
						? false
						: undefined;
			return {
				tenantId: asTeamBridgeTenantId(membership.tenant_id),
				name: membership.tenant_name,
				role: membership.role,
				unread: counts.get(membership.tenant_id) ?? 0,
				...(openingEligible === undefined ? {} : { openingEligible }),
			};
		});
	}
	const byTenant = new Map(
		active.map((membership) => [membership.tenant_id, membership]),
	);
	const seen = new Set<string>();
	const organizations: TeamBridgeOrganization[] = [];
	for (const tenant of hubTenants) {
		// One switcher row per tenant even if a payload repeats one.
		if (seen.has(tenant.tenant_id)) continue;
		seen.add(tenant.tenant_id);
		const membership = byTenant.get(tenant.tenant_id);
		organizations.push({
			tenantId: asTeamBridgeTenantId(tenant.tenant_id),
			name:
				tenant.tenant_name?.trim() ||
				// The memberships read is cast, not parsed: tolerate a missing name.
				membership?.tenant_name?.trim() ||
				tenant.tenant_id,
			role: membership?.role ?? "",
			unread: counts.get(tenant.tenant_id) ?? 0,
			// The hub owns both the tenant set and eligibility when it sends its
			// list. Memberships may label rows, not promote or add a target.
			...(typeof tenant.eligible === "boolean"
				? { openingEligible: tenant.eligible }
				: {}),
		});
	}
	return organizations;
}

/**
 * The scope a fresh page should use once memberships are known.
 *
 * A single-membership account starts in its only organization: All
 * organizations is a multi-org affordance, and starting there would disable
 * create until the reader picked the one org they belong to. `chosen` is true
 * once the reader has used the switcher, so their explicit All is never
 * overridden by a later refresh.
 *
 * `snapshotRows` is the one statement available BEFORE the organization list: the
 * rows the shell's notification watcher already holds for this account
 * (tb-instant-open). When they name exactly one organization, that is the
 * organization this page opens in, which is what lets the rail paint before the
 * eligibility gate answers instead of holding a full-screen spinner. It is a
 * weaker statement than the list and never outranks it: as soon as the list
 * answers - one organization, or several - it decides, and a multi-organization
 * account goes to the merged view the snapshot could not have known about. A
 * scope the reader chose still wins over everything.
 */
export function preferredScope(
	organizations: readonly TeamBridgeOrganization[],
	current: TeamBridgeScope,
	chosen: boolean,
	snapshotRows?: readonly TeamBridgeConversation[],
): TeamBridgeScope {
	if (chosen) return current;
	if (organizations.length === 1) return organizations[0].tenantId;
	if (organizations.length > 1) return TEAM_BRIDGE_ALL_SCOPE;
	const tenants = new Set((snapshotRows ?? []).map((row) => row.tenant_id));
	return current === TEAM_BRIDGE_ALL_SCOPE && tenants.size === 1
		? asTeamBridgeTenantId([...tenants][0])
		: current;
}

/** The organization a scope names, or null for the account-wide scope. */
export function organizationForScope(
	organizations: readonly TeamBridgeOrganization[],
	scope: TeamBridgeScope,
): TeamBridgeOrganization | null {
	return (
		organizations.find((organization) => organization.tenantId === scope) ??
		null
	);
}

/**
 * The merged view's order: newest activity across organizations first.
 *
 * The server already orders an account-scoped page this way; sorting again in
 * the renderer is the cheap guarantee that a per-org page cached beside it can
 * never leak its own grouping into the merged list. An unparseable timestamp
 * sorts after every real one, and the id breaks ties so two conversations with
 * the same instant do not swap between renders.
 */
export function mergedConversationOrder(
	conversations: readonly TeamBridgeConversation[],
): TeamBridgeConversation[] {
	const instant = (value: string): number => {
		const parsed = Date.parse(value);
		return Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed;
	};
	return [...conversations].sort((a, b) => {
		const delta = instant(b.last_message_at) - instant(a.last_message_at);
		if (delta !== 0) return delta;
		return a.id.localeCompare(b.id);
	});
}

/**
 * The hub's tenant list from the bridge status payload, or null when the
 * status has not answered or carries none (an older backend, a signed-out
 * account). Null is what makes `organizationOptions` fall back to memberships,
 * so an absent list must never be coerced to `[]`.
 */
export function hubTenantList(
	status: Pick<AgentMessagesStatus, "status"> | null | undefined,
): NonNullable<AgentMessagesStatus["status"]>["tenants"] | null {
	return status?.status?.tenants ?? null;
}

/**
 * Whether the organization list the merged rail filters by is still loading or
 * has failed.
 *
 * With a hub tenant list the list is complete without memberships, so their
 * loading or failure must not hold or fail the rail; that is what left F6's
 * rail stuck or erroring on a read it no longer depends on. Without one the
 * memberships ARE the list, so their state is the list's state.
 */
export function organizationsReadState(
	hubTenants: readonly unknown[] | null,
	memberships: { isLoading: boolean; isError: boolean },
): { pending: boolean; failed: boolean } {
	if (hubTenants !== null) return { pending: false, failed: false };
	return { pending: memberships.isLoading, failed: memberships.isError };
}

/**
 * The organization name a conversation row wears in the merged view.
 *
 * `null` means the conversation's tenant is not among `organizations` (the
 * hub's tenant list, or the active memberships when the hub sent none — see
 * `organizationOptions`). The page treats that as "unknown org" and refuses to
 * render its thread: a message shown under the wrong organization would be
 * worse than a row that waits for the organization list to name it.
 */
export function conversationOrganizationName(
	conversation: Pick<TeamBridgeConversation, "tenant_id">,
	organizations: readonly TeamBridgeOrganization[],
): string | null {
	return (
		organizations.find(
			(organization) => organization.tenantId === conversation.tenant_id,
		)?.name ?? null
	);
}

/**
 * The rows a scope actually renders.
 *
 * A single-org scope keeps the server's order as-is. The merged scope orders
 * newest-first and DROPS rows whose organization is not in `organizations`:
 * every merged row is labelled with its org, and a row that cannot be labelled
 * is a row whose thread must not open. The container and the view both call
 * this, so the selection can never land on a row the rail is hiding.
 *
 * `organizations` must come from the hub's tenant list whenever the status
 * payload has one (`organizationOptions(..., hubTenants)`), NOT from Radient
 * memberships alone: the memberships read can lack a tenant the hub serves,
 * and filtering by it emptied the merged rail silently (F6 on #1314). A tenant
 * the hub does not list still stays hidden here.
 */
export function visibleConversationRows(
	conversations: readonly TeamBridgeConversation[],
	scope: TeamBridgeScope,
	organizations: readonly TeamBridgeOrganization[],
): TeamBridgeConversation[] {
	if (scope !== TEAM_BRIDGE_ALL_SCOPE) return [...conversations];
	return mergedConversationOrder(conversations).filter(
		(conversation) =>
			conversationOrganizationName(conversation, organizations) !== null,
	);
}

/**
 * Why the page cannot be used, or null when it can.
 *
 * The order is the server's own ladder, read from ONE status payload: a signed
 * out account is told to sign in even if the platform is also old, because
 * signing in is the step that can be taken now; an outdated app is told to
 * update before anything else is attempted; an unavailable service is named as
 * such; and a READY account whose surface state is A is the plan gate — the
 * caller is signed in and current, the organization simply has no Team Bridge.
 * An explicitly disabled endpoint is the `off` gate; the per-machine switch
 * turned off under an enrolled endpoint is `off_local`. They gate the same
 * way but are told apart because their way back differs: E re-enrols with
 * fresh consent, while the machine switch collects none (review R2-2).
 * Every other shape (including a null payload, which is "no answer yet") is
 * eligible: this function may only withhold the page when the server says so.
 */
export type TeamBridgeEligibility =
	| "signed_out"
	| "mfa_required"
	| "update_required"
	| "rate_limited"
	| "unavailable"
	| "plan_required"
	| "off"
	| "off_local";

export function teamBridgeEligibility(
	status:
		| (Pick<
				AgentMessagesStatus,
				"state" | "surface_state" | "update_required"
		  > & {
				local?: Pick<AgentMessagesStatus["local"], "enabled">;
				error?: { code?: unknown } | null;
		  })
		| null
		| undefined,
): TeamBridgeEligibility | null {
	if (!status) return null;
	if (status.state === "signed_out") return "signed_out";
	if (status.state === "update_required" || status.update_required) {
		return "update_required";
	}
	/*
	 * A THROTTLE IS NOT AN OUTAGE (incident 2026-11-17). The edge's per-address
	 * rate rule answered 429 to every client on one network for 300 s, and this
	 * page told the reader the service was down. The runtime keeps the state
	 * `unavailable` (no READY answer to show yet) and names the cause in
	 * `error.code`; the page shows a "slowing down, retrying" panel that retries
	 * on its own instead of the hard unavailable screen.
	 */
	if (status.state === "unavailable" && isRateLimitedCode(status.error?.code))
		return "rate_limited";
	if (status.state === "unavailable" && isOrgMfaRefusalCode(status.error?.code))
		return "mfa_required";
	if (status.state === "unavailable") return "unavailable";
	if (status.surface_state === "A") return "plan_required";
	/*
	 * Opt-out is NOT the runtime's read_only flag: that flag describes F
	 * (organization-disabled retained history), while a member's disabled
	 * endpoint is E with read_only=false. D1's full-container reproduction
	 * returned E/local.enabled=false after the real query invalidation yet
	 * left a live composer. Gate the page on those explicit off facts instead
	 * of inventing a different read_only response or waiting for navigation.
	 *
	 * F stays readable and D stays usable while the local switch is on. An
	 * older partial status without `local` does not imply a local opt-out.
	 */
	if (status.state !== "ready") return null;
	// E outranks a stale local switch: the endpoint itself is off.
	if (status.surface_state === "E") return "off";
	if (
		(status.surface_state === "C" || status.surface_state === "D") &&
		status.local?.enabled === false
	)
		return "off_local";
	return null;
}

/**
 * How one directory row behaves.
 *
 * `self` is the signed-in account: shown as "You" and never a control (mailing
 * yourself is not a thing the rail offers). `unavailable` is a person whose
 * bridge is off or gone — the row is visible so the reader can see who is
 * potentially reachable, but it is inert. `paused` is still OPENABLE: a paused
 * bridge keeps its history, so the reader can read and message. Only an
 * explicitly enabled bridge with an active or paused state is openable; an
 * enabled bit beside `none`/`disabled` is an inconsistent pair and fails closed.
 */
export type TeamBridgePersonRowState =
	| "self"
	| "openable"
	| "paused"
	| "unavailable";

/**
 * The label a People row paints.
 *
 * The directory may carry an empty label for an account that was deleted between
 * the membership and account reads (the hub keeps the membership row on purpose).
 * An empty row is still a member the reader can recognize by the stable account
 * id, so fall back to that rather than painting a blank row or rejecting the
 * whole directory in the schema.
 */
export function personDisplayLabel(
	member: Pick<TeamBridgeDirectoryMember, "account_id" | "display_label">,
): string {
	return member.display_label.trim() || member.account_id;
}

/**
 * Classify a failed directory read so the People section can name the cause.
 *
 * The desktop transport reports the HTTP status separately from the backend's
 * code. The four cases people actually hit are: signed out (401), not entitled
 * or not a member of this organization (403 / bridge_not_available), the backend
 * never answered (status null), and a server that answered with an error. The
 * old single string made all four look like a retryable load failure, which is
 * how a signed-out user ends up pressing Try again forever.
 */
export type DirectoryFailureKind =
	| "sign_in"
	| "mfa_required"
	| "plan"
	| "invalid"
	| "outdated"
	| "refused"
	| "unreachable"
	| "server";

export function directoryFailureKind(error: unknown): DirectoryFailureKind {
	const candidate = error as { status?: unknown; code?: unknown } | null;
	const status =
		typeof candidate?.status === "number" ? candidate.status : null;
	const code = typeof candidate?.code === "string" ? candidate.code : null;
	if (status === 401) return "sign_in";
	if (status === 403 && isOrgMfaRefusalCode(code)) return "mfa_required";
	if (status === 403 && code === "bridge_not_available") return "plan";
	if (status === 403) return "refused";
	// A 422 from the LOCAL route is a client-side grammar refusal, not an old
	// server. Before this branch it was classified as `outdated`, so a current
	// client told the user to update Radient to fix its own rejected value.
	if (status === 422 || code === "invalid_request") return "invalid";
	// A route this daemon predates (404), a request it rejects (400), or a
	// payload this client cannot parse (ZodError) are not transient. Retrying
	// them is deterministic and reads as a broken button. A 422 is handled above
	// as a local validation refusal.
	if (
		status === 400 ||
		status === 404 ||
		(candidate as { name?: unknown } | null)?.name === "ZodError"
	)
		return "outdated";
	if (status === null) return "unreachable";
	return "server";
}

export function personRowState(
	member: Pick<
		TeamBridgeDirectoryMember,
		"account_id" | "bridge_enabled" | "bridge_state"
	>,
	selfAccountId?: string,
): TeamBridgePersonRowState {
	if (selfAccountId && member.account_id === selfAccountId) return "self";
	const reachable =
		member.bridge_enabled &&
		(member.bridge_state === "active" || member.bridge_state === "paused");
	if (!reachable) return "unavailable";
	return member.bridge_state === "paused" ? "paused" : "openable";
}

/**
 * The one conversation a person row opens, if it already exists.
 *
 * A DM is a two-party conversation: the target must be a non-removed human
 * member and — when the signed-in account is known — the reader must be one
 * too, so a conversation that merely mentions the same account id in another
 * organization can never be opened from this row. Archived DMs are skipped:
 * they are history the reader has put away, not the live thread a click
 * promises. Several matches are possible if a previous DM was left and a new
 * one started; the most recently active wins, matching the rail's own order.
 */
export function dmWithPerson(
	conversations: readonly TeamBridgeConversation[],
	accountId: string,
	selfAccountId?: string,
): TeamBridgeConversation | null {
	const candidates = conversations.filter((conversation) => {
		if (conversation.kind !== "dm" || conversation.status === "archived") {
			return false;
		}
		// HUMAN members only: an agent member carries its OWNER's account id, so
		// without the kind check a DM with Ben's chief of staff would be opened
		// by Ben's own person row.
		const hasTarget = conversation.members.some(
			(member) =>
				member.kind === "human" &&
				member.account_id === accountId &&
				member.state !== "removed",
		);
		if (!hasTarget) return false;
		if (!selfAccountId) return true;
		return conversation.members.some(
			(member) =>
				member.kind === "human" &&
				member.account_id === selfAccountId &&
				member.state !== "removed",
		);
	});
	if (candidates.length === 0) return null;
	return mergedConversationOrder(candidates)[0] ?? null;
}

/** The avatar initial for a person row (first character, uppercased). */
export function personInitial(displayLabel: string): string {
	return displayLabel.trim().charAt(0).toUpperCase() || "?";
}

/**
 * A chief of staff the rail can open: a person's primary agent in this org.
 *
 * WHERE THE IDENTITY COMES FROM. The directory publishes each person's agent
 * (`agent.endpoint_id`, `agent.name`) beside the person, so the row needs no
 * second identity source and never hardcodes "Aida": `name` is whatever the
 * owner currently calls their chief of staff. The label is composed by the
 * caller through the `chief.label` catalogue key ("{agent} ({person})"), so a
 * locale may reorder or re-punctuate it.
 *
 * WHO IS LISTED. Every OTHER person whose agent is enrolled and not disabled.
 * Endpoint presence/state is the gate, never a display name.
 *
 * WHY THE READER'S OWN AGENT IS WITHHELD (review R1-2 on #1441). A bridge DM
 * with your own chief of staff never reaches it today:
 * - the hub's create-time admission skips a creator's own agent
 *   (`admitDirectAgent`: `agent.AccountID == creatorID`), so it stays
 *   `invited`;
 * - the owner's consent route activates it, and since the wake-on-every-message
 *   change the hub defaults an agent member to `notify: all`, so an active
 *   agent is woken on every message (an @-mention means a reply is expected);
 *   the owner can narrow that per conversation through the runtime's
 *   `agent-notify` route (`team_bridge.conversations.agent_notify`);
 * - but nothing on this create path consents for the creator, so the DM
 *   would still open with the agent `invited` and its messages undelivered.
 * Offering the row would therefore create a conversation whose messages post
 * and are silently never delivered. Restore it once the hub admits the
 * creator's own agent active at create time (or this path consents for it).
 */
export type TeamBridgeChiefOfStaff = {
	person: TeamBridgeDirectoryMember;
	endpointId: string;
	agentName: string;
	paused: boolean;
};

export function chiefsOfStaff(
	people: readonly TeamBridgeDirectoryMember[],
	selfAccountId?: string,
): TeamBridgeChiefOfStaff[] {
	const chiefs: TeamBridgeChiefOfStaff[] = [];
	for (const person of people) {
		if (selfAccountId && person.account_id === selfAccountId) continue;
		const agent = person.agent;
		if (!agent || agent.state === "disabled") continue;
		chiefs.push({
			person,
			endpointId: agent.endpoint_id,
			agentName: agent.name.trim(),
			paused: agent.state === "paused",
		});
	}
	return chiefs;
}

/**
 * The open DM between the reader and one person's AGENT, if it exists.
 *
 * The participant view deliberately withholds other members' endpoint ids, so
 * the match is on the agent member's `account_id` (its owner). That is exact
 * because an organization member has exactly one chief-of-staff endpoint, and
 * it keeps a person DM and that person's agent DM distinct: the person row
 * matches only a HUMAN member (`dmWithPerson`), this only an AGENT member.
 */
export function dmWithAgent(
	conversations: readonly TeamBridgeConversation[],
	ownerAccountId: string,
	selfAccountId?: string,
): TeamBridgeConversation | null {
	const candidates = conversations.filter(
		(conversation) =>
			conversation.kind === "dm" &&
			conversation.status !== "archived" &&
			conversation.members.some(
				(member) =>
					member.kind === "agent" &&
					member.account_id === ownerAccountId &&
					member.state !== "removed",
			) &&
			/*
			 * THE READER MUST BE THE OTHER END (review round 1, R1-5). An
			 * agent-to-agent DM (the reader's own chief of staff talking to Ben's)
			 * also carries Ben's agent; without this check Ben's chief row would
			 * claim it, and the reader's "DM with Aida (Ben)" would open a
			 * conversation between two agents.
			 */
			(!selfAccountId ||
				conversation.members.some(
					(member) =>
						member.kind === "human" &&
						member.account_id === selfAccountId &&
						member.state !== "removed",
				)),
	);
	if (candidates.length === 0) return null;
	return mergedConversationOrder(candidates)[0] ?? null;
}

/**
 * Built-in channels first, in this order; everything else after.
 *
 * #general LEADS (agent-server feat/bridge-builtin-general). It is the whole
 * organization - every person with Team Bridge enabled plus every consent-bound
 * chief of staff - so it is the broadest room and the natural landing. An older
 * server never returns a `general` row, and the order of the other two is then
 * exactly what it was.
 *
 * Kept as a list of known names, not a type: the contract's `builtin` is a plain
 * string on purpose (a built-in this client does not know yet must still parse),
 * and such a row sorts with the ordinary channels.
 */
const BUILTIN_ORDER: readonly string[] = ["general", "humans", "agents"];

/**
 * Orders two built-in rows: by built-in name, then by organization.
 *
 * WHY AN ORGANIZATION KEY (design review round 1, D1). In All organizations each
 * org has its own #general, #humans and #agents. Sorting by name alone left the
 * org order inside each group to the incoming activity order, so "general ·
 * Minerva" and "general · Northwind" swapped places whenever the other org got
 * newer traffic, and the rail's top row moved under the reader. The org key is
 * its position in the switcher (`organizationOrder`, the same list the scope
 * menu draws), so the rail reads in the order the reader already sees there. An
 * org the switcher does not list yet (its memberships still loading) falls back
 * to tenant id, so the order is still total and never depends on activity.
 */
function compareBuiltins(
	a: Pick<TeamBridgeConversation, "builtin" | "tenant_id">,
	b: Pick<TeamBridgeConversation, "builtin" | "tenant_id">,
	organizationOrder: readonly string[],
): number {
	const byName =
		BUILTIN_ORDER.indexOf(a.builtin as string) -
		BUILTIN_ORDER.indexOf(b.builtin as string);
	if (byName !== 0) return byName;
	const rank = (tenant: string) => {
		const at = organizationOrder.indexOf(tenant);
		return at < 0 ? Number.POSITIVE_INFINITY : at;
	};
	const byOrg = rank(a.tenant_id) - rank(b.tenant_id);
	// Infinity - Infinity is NaN: two unlisted orgs fall through to tenant id.
	if (byOrg !== 0 && !Number.isNaN(byOrg)) return byOrg;
	return a.tenant_id.localeCompare(b.tenant_id);
}

/**
 * The conversation the page lands on when nothing is selected: #general, else
 * #humans (a server that predates #general), else the first row, else nothing.
 *
 * One function for the first load and for the landing after a channel leaves the
 * rail, so the two can never disagree about what "the default" is. In All
 * organizations there is one #general per org; the landing takes the one the
 * rail draws on top (`compareBuiltins`, the switcher order), so the selected row
 * is the first row rather than whichever org happened to be busiest.
 */
export function defaultLandingConversation<
	Row extends Pick<TeamBridgeConversation, "builtin" | "tenant_id">,
>(
	rows: readonly Row[],
	organizationOrder: readonly string[] = [],
): Row | undefined {
	const first = (builtin: string) =>
		rows
			.filter((row) => row.builtin === builtin)
			.sort((a, b) => compareBuiltins(a, b, organizationOrder))[0];
	return first("general") ?? first("humans") ?? rows[0];
}

/**
 * The header line that explains a built-in channel, or null for a row that is
 * not one this client knows. An unknown built-in renders as an ordinary channel
 * (see the contract), so it gets no explanation rather than a borrowed one.
 */
export function builtinTopicKey(
	builtin: string | undefined,
):
	| "ui.teamBridge.builtin.general_topic"
	| "ui.teamBridge.builtin.humans_topic"
	| "ui.teamBridge.builtin.agents_topic"
	| null {
	switch (builtin) {
		case "general":
			return "ui.teamBridge.builtin.general_topic";
		case "humans":
			return "ui.teamBridge.builtin.humans_topic";
		case "agents":
			return "ui.teamBridge.builtin.agents_topic";
		default:
			return null;
	}
}

/**
 * The rail's sections, Slack-style: internal channels, external channels,
 * groups and direct messages.
 *
 * BUILT-INS LEAD THE CHANNELS. #general, #humans and #agents exist in every
 * organization and are the rail's fixed landmarks, so they sit above user
 * channels in a stable order rather than moving with activity. Every other row
 * keeps the order the caller passed in (the server's / merged activity order).
 *
 * EXTERNAL CHANNELS PARTITION CLEANLY. Cross-organization channels
 * (`external === true`) sit in `externalChannels` so the rail renders a
 * dedicated "External channels" section right below Channels whenever at least
 * one external channel exists — making the cross-organization trust boundary
 * explicit while keeping orgs with zero external channels clutter-free.
 *
 * IN THE MERGED (all organizations) VIEW each organization has its own three
 * built-ins. They sort by built-in name, then by the org's position in
 * `organizationOrder` (the switcher's order), then by tenant id: every org's
 * #general, then every #humans, then every #agents, each group in the same org
 * order whatever the activity (`compareBuiltins`). Each row keeps its own
 * `tenant_id`, which is what the rail's per-row organization caption is drawn
 * from. A single-org rail has one row per built-in, so the org key never acts.
 *
 * DMs are returned separately: a single-org rail folds them into the People
 * and Chiefs of staff rows (the person IS the DM), while the merged view, which
 * has no directory, lists them under their own header.
 */
export function railSections(
	rows: readonly TeamBridgeConversation[],
	organizationOrder: readonly string[] = [],
): {
	channels: TeamBridgeConversation[];
	externalChannels: TeamBridgeConversation[];
	groups: TeamBridgeConversation[];
	directs: TeamBridgeConversation[];
} {
	const builtins: TeamBridgeConversation[] = [];
	const channels: TeamBridgeConversation[] = [];
	const externalChannels: TeamBridgeConversation[] = [];
	const groups: TeamBridgeConversation[] = [];
	const directs: TeamBridgeConversation[] = [];
	for (const row of rows) {
		if (row.kind === "channel") {
			if (row.external === true) externalChannels.push(row);
			else if (row.builtin && BUILTIN_ORDER.includes(row.builtin))
				builtins.push(row);
			else channels.push(row);
		} else if (row.kind === "group") groups.push(row);
		else directs.push(row);
	}
	builtins.sort((a, b) => compareBuiltins(a, b, organizationOrder));
	return {
		channels: [...builtins, ...channels],
		externalChannels,
		groups,
		directs,
	};
}

/**
 * DMs no directory row will paint, so the single-org rail lists them as plain
 * conversation rows instead of dropping them: a person who left the org, or an
 * agent DM whose owner unenrolled, still has a history the reader may open.
 */
export function unmatchedDirects(
	directs: readonly TeamBridgeConversation[],
	people: readonly TeamBridgeDirectoryMember[],
	chiefs: readonly TeamBridgeChiefOfStaff[],
	selfAccountId?: string,
): TeamBridgeConversation[] {
	const painted = new Set<string>();
	for (const person of people) {
		/*
		 * THE READER'S OWN ROW PAINTS NOTHING (review round 1, R1-1). It is not a
		 * control, and `dmWithPerson(self, self)` matches EVERY DM the reader is
		 * in, so counting it marked the newest DM as shown while no row showed
		 * it: a DM with someone who had left the org vanished from the rail.
		 */
		if (selfAccountId !== undefined && person.account_id === selfAccountId)
			continue;
		const dm = dmWithPerson(directs, person.account_id, selfAccountId);
		if (dm) painted.add(dm.id);
	}
	for (const chief of chiefs) {
		const dm = dmWithAgent(directs, chief.person.account_id, selfAccountId);
		if (dm) painted.add(dm.id);
	}
	return directs.filter((conversation) => !painted.has(conversation.id));
}

/**
 * What the reader has chosen in the rail, before or after a conversation exists.
 *
 * WHY A TARGET AND NOT A CONVERSATION ID (operator review, 2026-10-21). Slack's
 * model: clicking a person selects THAT PERSON'S ROW and shows the thread with
 * them; when no thread exists yet the pane is an empty draft addressed to
 * them, and the conversation is created by the first send. Creating on click
 * made a stray conversation per curious click and painted a second "@ Ben"
 * row beside Ben's People row. The target keeps the person as the selection,
 * so there is exactly one row per person and nothing is written until the
 * reader actually says something.
 *
 * - `conversation`: a channel/group (or a DM no directory row paints).
 * - `person` / `chief`: a People or Chiefs-of-staff row; the DM is resolved
 *   from the list each render, so it appears in place once created.
 * - `compose`: the "To:" draft for a new group, seeded from a row's menu.
 */
export type TeamBridgeTarget =
	| { type: "conversation"; id: string }
	| { type: "person"; accountId: string }
	| { type: "chief"; accountId: string }
	| { type: "compose"; recipients: TeamBridgeRecipient[] };

/** One addressee of a draft: a person, or a person's chief of staff. */
export type TeamBridgeRecipient =
	| { kind: "human"; accountId: string; label: string }
	| {
			kind: "agent";
			accountId: string;
			endpointId: string;
			/** What the picker and rail show (composed; never stored). */
			label: string;
			/**
			 * The agent's own name (empty when it has none) and its owner's name,
			 * so the create payload stores a NAME, not the composed display label
			 * (`recipientMemberInput`). Absent on a hand-built recipient.
			 */
			agentName?: string;
			ownerLabel?: string;
	  };

export function recipientKey(recipient: TeamBridgeRecipient): string {
	return `${recipient.kind}:${recipient.accountId}`;
}

/** The conversation a target currently shows, if one exists yet. */
export function targetConversation(
	target: TeamBridgeTarget | null,
	conversations: readonly TeamBridgeConversation[],
	selfAccountId?: string,
): TeamBridgeConversation | null {
	if (target === null) return null;
	switch (target.type) {
		case "conversation":
			return conversations.find((row) => row.id === target.id) ?? null;
		case "person":
			return dmWithPerson(conversations, target.accountId, selfAccountId);
		case "chief":
			return dmWithAgent(conversations, target.accountId, selfAccountId);
		case "compose": {
			/*
			 * A draft to exactly ONE recipient who already has a thread with the
			 * reader IS that thread (Slack shows it under the To: bar), so the
			 * history loads and the first send goes to it rather than through a
			 * create. Two or more recipients are always a new group: groups are
			 * not find-or-create, so there is nothing to resolve.
			 */
			if (target.recipients.length !== 1) return null;
			const [only] = target.recipients;
			return only.kind === "agent"
				? dmWithAgent(conversations, only.accountId, selfAccountId)
				: dmWithPerson(conversations, only.accountId, selfAccountId);
		}
	}
}

/** "X (X)" collapses to "X"; any other label is returned unchanged. */
function dedupedAgentLabel(label: string): string {
	return selfComposedName(label.trim()) ?? label;
}

/**
 * What an agent member's `display_label` is stored as.
 *
 * THE SERVER STORES THIS VERBATIM and every client reads it back, so it must be
 * a NAME, never the composed display label: storing "Ben Tran's chief of
 * staff" made the read path compose it AGAIN ("Ben Tran's chief of staff (Ben
 * Tran)", review R1-1 on #1334). So: the agent's own name when it has one;
 * otherwise the OWNER's name, which every reader already treats as "no agent
 * name" (`storedAgentName`) and resolves from the directory, in the reader's
 * own language. A recipient without those fields (hand-built) falls back to
 * its label with a doubled "X (X)" collapsed.
 */
function storedAgentLabel(
	recipient: Extract<TeamBridgeRecipient, { kind: "agent" }>,
): string {
	const owner = recipient.ownerLabel?.trim();
	if (recipient.agentName !== undefined && owner) {
		const agent = recipient.agentName.trim();
		return agent !== "" && nameKey(agent) !== nameKey(owner) ? agent : owner;
	}
	return dedupedAgentLabel(recipient.label);
}

/**
 * One addressed recipient as the create op's STRICT member shape: exactly the
 * wire keys, never a UI field (the `rowId` that refused every dialog create is
 * why this is one function both create paths share). The label is capped at
 * the schema's 64.
 */
export function recipientMemberInput(
	recipient: TeamBridgeRecipient,
): TeamBridgeMemberInput {
	return recipient.kind === "agent"
		? {
				account_id: recipient.accountId,
				kind: "agent",
				endpoint_id: recipient.endpointId,
				display_label: storedAgentLabel(recipient).slice(0, 64),
			}
		: {
				account_id: recipient.accountId,
				kind: "human",
				display_label: recipient.label.slice(0, 64),
			};
}

/**
 * Who a To: picker (the compose bar, the channel form) may address: every
 * reachable person except the reader, then every chief of staff, labelled the
 * way the rail labels them. A bridge-off person is not offered, because a
 * conversation with them would hold messages they cannot receive; they stay
 * visible on the rail with the reason. `chiefLabel` is injected because the
 * "{agent} ({person})" composition is a catalogue string.
 */
export function recipientCandidates(
	people: readonly TeamBridgeDirectoryMember[],
	selfAccountId: string | undefined,
	chiefLabels: ChiefLabels,
): TeamBridgeRecipient[] {
	const humans: TeamBridgeRecipient[] = people
		.filter((member) => {
			const state = personRowState(member, selfAccountId);
			return state === "openable" || state === "paused";
		})
		.map((member) => ({
			kind: "human",
			accountId: member.account_id,
			label: personDisplayLabel(member),
		}));
	const agents: TeamBridgeRecipient[] = chiefsOfStaff(
		people,
		selfAccountId,
	).map((chief) => ({
		kind: "agent",
		accountId: chief.person.account_id,
		endpointId: chief.endpointId,
		agentName: chief.agentName,
		ownerLabel: personDisplayLabel(chief.person),
		label: composeChiefLabel(
			chief.agentName,
			personDisplayLabel(chief.person),
			chiefLabels,
		),
	}));
	return [...humans, ...agents];
}

/**
 * The create request a draft's first send makes.
 *
 * One recipient is a DM (find-or-create on the server, so a retry or a race
 * with another window lands on the same row); two or more is a private group,
 * agent-capable exactly when a chief of staff is among them. Returns null for
 * an empty draft: there is no one to send to.
 */
export function draftCreateInput(recipients: readonly TeamBridgeRecipient[]): {
	kind: "dm" | "group";
	visibility: "private";
	agentCapable: boolean;
	members: TeamBridgeMemberInput[];
} | null {
	if (recipients.length === 0) return null;
	const members = recipients.map(recipientMemberInput);
	return {
		kind: recipients.length === 1 ? "dm" : "group",
		visibility: "private",
		agentCapable: recipients.some((recipient) => recipient.kind === "agent"),
		members,
	};
}

/**
 * The placeholder the hub stored as a member's label before it knew a name.
 *
 * WHY IT IS TREATED AS NO LABEL. agent-server's bridge membership writer used
 * the literal "Member" as its fallback `display_label` for a conversation's
 * creator and for self-joins (fixed for NEW rows by agent-server #166). Rows
 * written before that fix are still in production, and rendered as-is they put
 * "Member" — and an "M" avatar — on every message whose sender the directory
 * does not resolve, the reader's own messages included (operator report,
 * 2026-10-22). It reads as a real name, so it is worse than no name.
 *
 * Exact and case-sensitive on purpose: it matches the server's one fallback
 * string, never a label somebody chose ("member", "Members' rep").
 */
export const LEGACY_PLACEHOLDER_LABEL = "Member";

/**
 * How a message row presents its author: a person, an agent, an integration
 * APP, or an `unknown` sender this build cannot name.
 *
 * WHY BOTH FIELDS. The hub pins an app post as origin `integration` AND sender
 * kind `integration` (agent-server #408), but the renderer must never draw a
 * person for a row that EITHER field marks as an app - a contradictory row is
 * read as the less trusted identity, not the more familiar one. Likewise a
 * value the schema degraded to `unknown` in either field wins over a known
 * kind in the other: the row then claims no identity at all (stored label,
 * neutral glyph, no profile card, no DM). `system` keeps today's reading by
 * sender kind, so nothing that rendered before changes.
 */
export type TeamBridgeSenderPresentation =
	| "human"
	| "agent"
	| "app"
	| "unknown";
export function teamBridgeSenderPresentation(message: {
	origin: TeamBridgeMessage["origin"];
	sender: { kind: TeamBridgeSenderKind };
}): TeamBridgeSenderPresentation {
	if (message.origin === "integration" || message.sender.kind === "integration")
		return "app";
	if (message.origin === "unknown" || message.sender.kind === "unknown")
		return "unknown";
	return message.sender.kind;
}

/* Only the human-history sender leaf names the sending session. Endpoint
 * names, body text and top-level exact-body metadata cannot establish it.
 * Validate here too: local/synthetic typed rows need the same fallback as wire
 * rows, and grouping must use exactly the display the header will paint. */
export function teamBridgeAgentSessionLabel(
	message: TeamBridgeMessage,
): string | null {
	if (teamBridgeSenderPresentation(message) !== "agent") return null;
	return (
		teamBridgeAgentSessionSchema.parse(message.sender.agent_session)
			?.display_label ?? null
	);
}

/**
 * Curated display names for domain-verified CIMD MCP hosts (`metadata_document`
 * ONLY). Applied exclusively to exact verified hostnames; tooltips still show
 * the verified host so provenance remains transparent and spoof-resistant.
 */
const VERIFIED_MCP_CIMD_HOST_LABELS = new Map<string, string>([
	["antigravity.google", "Antigravity"],
	["claude.ai", "Claude"],
	["cursor.com", "Cursor"],
	["chatgpt.com", "ChatGPT"],
	["openai.com", "OpenAI"],
	["code.visualstudio.com", "VS Code"],
]);

const VIA_MCP_CONTROL_CHARS = /[\p{Cc}\p{Cf}]/gu;

function cleanViaMcpText(
	raw: string | undefined,
	maxChars: number,
): string | null {
	if (!raw) return null;
	const cleaned = raw
		.replace(VIA_MCP_CONTROL_CHARS, "")
		.replace(/\s+/g, " ")
		.trim();
	if (!cleaned) return null;
	return [...cleaned].slice(0, maxChars).join("").trim() || null;
}

export type TeamBridgeViaMcpAttribution =
	| {
			kind: "verified";
			clientKind: "registered" | "metadata_document";
			/** Human-friendly display name (curated alias for known CIMD hosts, else sanitized name/host). */
			client: string;
			/** Verified CIMD host when `client` was mapped to a curated alias, for tooltip transparency. */
			verifiedHost: string | null;
			/** Optional short agent/role label (e.g. "manager"), verified clients only. */
			agentLabel: string | null;
	  }
	| {
			kind: "unverified";
			clientKind: "dynamic_registration";
			client: null;
			verifiedHost: null;
			agentLabel: null;
	  };

/**
 * Resolve spoof-resistant hosted-MCP attribution for a Team Bridge message
 * (agent-server RFC §3 F3).
 *
 * - Non-MCP messages (neither `via_mcp_client` nor `via_mcp_client_kind` set)
 *   return `null`, keeping human/agent/app rows byte-for-byte unchanged.
 * - `registered`: sanitized curated client name + optional sanitized agent role.
 * - `metadata_document`: exact verified host mapped through the closed curated
 *   CIMD alias table (with raw host kept for the tooltip) + optional role.
 * - `dynamic_registration` or any unrecognized non-empty kind: fails closed to
 *   `{ kind: "unverified" }` and NEVER exposes a self-declared name or role.
 */
export function teamBridgeViaMcpAttribution(
	message: Pick<
		TeamBridgeMessage,
		"via_mcp_client" | "via_mcp_client_kind" | "via_mcp_agent_label"
	>,
): TeamBridgeViaMcpAttribution | null {
	const rawKind = cleanViaMcpText(message.via_mcp_client_kind, 64);
	const rawClient = cleanViaMcpText(message.via_mcp_client, 64);
	if (!rawKind && !rawClient) return null;

	const agentLabel = cleanViaMcpText(message.via_mcp_agent_label, 32);

	if (rawKind === "registered") {
		return {
			kind: "verified",
			clientKind: "registered",
			client: rawClient ?? "MCP",
			verifiedHost: null,
			agentLabel,
		};
	}

	if (rawKind === "metadata_document") {
		const host = rawClient;
		if (!host) {
			return {
				kind: "verified",
				clientKind: "metadata_document",
				client: "MCP",
				verifiedHost: null,
				agentLabel,
			};
		}
		const curated = VERIFIED_MCP_CIMD_HOST_LABELS.get(host.toLowerCase());
		return {
			kind: "verified",
			clientKind: "metadata_document",
			client: curated ?? host,
			verifiedHost: curated ? host : null,
			agentLabel,
		};
	}

	return {
		kind: "unverified",
		clientKind: "dynamic_registration",
		client: null,
		verifiedHost: null,
		agentLabel: null,
	};
}

/**
 * Canonical run-grouping key for MCP attribution. A direct human message and an
 * MCP message from the same account (or two different MCP harnesses/roles) must
 * never merge into one continuation run and hide who sent the message.
 */
export function teamBridgeViaMcpRunKey(
	message: Pick<
		TeamBridgeMessage,
		"via_mcp_client" | "via_mcp_client_kind" | "via_mcp_agent_label"
	>,
): string {
	const attr = teamBridgeViaMcpAttribution(message);
	if (!attr) return "";
	if (attr.kind === "unverified") return "unverified";
	return JSON.stringify([attr.clientKind, attr.client, attr.agentLabel ?? ""]);
}

/**
 * The session line under an agent's author line, or null when it would add
 * nothing.
 *
 * WHY (operator report, 2026-11-23). PR #2035 (cd00b6f) moved the agent's
 * name off the author line onto this second line and fell back to "Unknown
 * agent" when the leaf was absent. The core attaches `agent_session` only once
 * the agent-server capability `team_bridge_agent_session_display` is live
 * (agent-server #472, not live), so EVERY agent message read
 * "Ben Tran / Unknown agent". The author line is the agent again (the rail's
 * "Santa Claus (Ben Tran)"), so this line exists only to name a DIFFERENT
 * session of that agent: absent, or the same name already shown (by
 * `nameKey`), it renders nothing - never a placeholder.
 *
 * `shownNames` are the names the header already paints: the composed author
 * label and the agent's own directory name (the label "Santa Claus (Ben Tran)"
 * does not `nameKey`-match a session called "Santa Claus").
 */
export function teamBridgeSessionProvenanceLabel(
	message: TeamBridgeMessage,
	shownNames: readonly (string | null | undefined)[],
): string | null {
	const session = teamBridgeAgentSessionLabel(message);
	if (session === null) return null;
	const key = nameKey(session);
	return shownNames.some(
		(name) => typeof name === "string" && nameKey(name) === key,
	)
		? null
		: session;
}

/**
 * Whether a sender can own a profile at all - a photo, a profile card, a DM.
 * Only a person or an agent is a directory member; an integration app or a
 * sender kind this build does not know never is, so the page refuses to look
 * one up by id (an app id colliding with a member's must not open that
 * member's card or DM). One predicate so the page's three lookups
 * (`profileFor`, `messageTarget`, `profileMessageTarget`) cannot drift apart
 * and so the rule is testable without mounting the page (review R2).
 */
export function teamBridgeSenderHasProfile(sender: {
	kind: TeamBridgeSenderKind;
}): boolean {
	return sender.kind === "human" || sender.kind === "agent";
}

/** A stored label, or null when it is blank or the legacy placeholder. */
export function storedLabel(label: string): string | null {
	const trimmed = label.trim();
	return trimmed === "" || trimmed === LEGACY_PLACEHOLDER_LABEL
		? null
		: trimmed;
}

/**
 * "Agent (Owner)": the composed display form. Older clients stored it as the
 * agent member's `display_label`, so the read path must recognise it (and "X
 * (X)") in existing rows; this client now stores a bare name (`storedAgentLabel`).
 *
 * WHY NOT A REGEX (review M1-r3 on #1643, the second regression on this
 * function). A single pattern has to guess where the owner's bracket opens,
 * and any guess is wrong for some real label: a lazy head mis-split "Aida (v2)
 * (Ben Tran)", and a bracket-free tail refused an owner "Ana (she/her)" or
 * "Damian Tran (Minerva)", so the owner was composed a second time. The two
 * questions the read path asks are answered directly instead:
 * - owner KNOWN (`stripOwnerSuffix`): does the label END with that owner in
 *   brackets? A comparison, so whatever the owner's name contains is matched;
 * - owner UNKNOWN (`selfComposedName`): is the label "X (X)"? Every split
 *   whose trailing group is one balanced bracket pair is tried, so a bracket
 *   inside a name ("(she/her)") never splits it.
 * Both bracket forms are recognised because the zh-CN `chief.label` is
 * "{agent}（{person}）".
 */
const BRACKET_PAIRS: Readonly<Record<string, string>> = {
	"(": ")",
	"（": "）",
};

/**
 * The longest label either scanner below will split (review m1-r4 on #1643).
 *
 * Both scans try every opening bracket and normalise a slice per try, so they
 * are quadratic in the label: about 1 ms at the hub's 64-byte member label,
 * but about 0.6 s per rendered row at 10,000 characters. Delivery labels and
 * conversation member labels are schema-capped at 64, yet owner-audit member
 * labels and directory names are not, so the bound is the scanners' own
 * rather than the caller's. 256 is four times anything the hub stores; a
 * longer label cannot be a composition this client or an older one wrote, so
 * it is read verbatim (no split) instead of scanned.
 */
const OWNER_SCAN_MAX_LENGTH = 256;

/**
 * The head of `label` when it ends with `(owner)` / `（owner）` (optional
 * whitespace before the bracket), or null. The owner is compared by `nameKey`,
 * so case, spacing and NFKC width do not matter.
 *
 * UNBALANCED BRACKETS (QA O1 on #1643). The owner is KNOWN here, so the tail
 * is recognised by comparison alone, whatever brackets the owner's own name
 * holds: an owner "Ben (Sales" strips from "Aida (Ben (Sales)" exactly as a
 * balanced owner does. A label whose trailing group is not that owner in one
 * closing bracket ("Aida (Ben", "Aida (Ben) (x", "Aida (Ben Tran))") is never
 * split: malformed text is not guessed at, it is the agent's name verbatim and
 * the caller composes the owner after it. When the label DOES end with the
 * owner's group, whatever precedes it is the head verbatim, unbalanced or not
 * ("Aida ((Ben Tran)" -> "Aida ("). The owner is never dropped, because it is
 * the only part of the line that says whose agent this is.
 */
function stripOwnerSuffix(label: string, owner: string): string | null {
	if (label.length > OWNER_SCAN_MAX_LENGTH) return null;
	const ownerKey = nameKey(owner);
	if (ownerKey === "") return null;
	for (let open = 0; open < label.length; open += 1) {
		const close = BRACKET_PAIRS[label[open]];
		if (close === undefined || !label.endsWith(close)) continue;
		const inner = label.slice(open + 1, label.length - close.length);
		const head = label.slice(0, open).trim();
		if (head !== "" && nameKey(inner) === ownerKey) return head;
	}
	return null;
}

/** True when `text` opens and closes its brackets (either form) in order. */
function bracketsBalance(text: string): boolean {
	const closers = new Set(Object.values(BRACKET_PAIRS));
	const stack: string[] = [];
	for (const char of text) {
		const close = BRACKET_PAIRS[char];
		if (close !== undefined) stack.push(close);
		else if (closers.has(char) && stack.pop() !== char) return false;
	}
	return stack.length === 0;
}

/**
 * X when `label` is "X (X)" / "X（X）" (the self-composition older clients
 * stored for an unnamed agent), else null. Only a trailing group that is ONE
 * balanced pair counts as the tail, so "Ana (she/her) (Ana (she/her))" is
 * "Ana (she/her)" twice and "Ana (she/her)" alone is not a composition.
 *
 * With no owner to compare against, an unbalanced group is never a tail
 * (QA O1 on #1643): "Ben (Ben" and "Ben ((Ben)" are not "X (X)" and read
 * verbatim, rather than being guessed into somebody's chief of staff.
 */
function selfComposedName(label: string): string | null {
	if (label.length > OWNER_SCAN_MAX_LENGTH) return null;
	for (let open = 0; open < label.length; open += 1) {
		const close = BRACKET_PAIRS[label[open]];
		if (close === undefined || !label.endsWith(close)) continue;
		const inner = label.slice(open + 1, label.length - close.length);
		const head = label.slice(0, open).trim();
		if (
			head !== "" &&
			bracketsBalance(inner) &&
			nameKey(head) === nameKey(inner)
		) {
			return head;
		}
	}
	return null;
}

/**
 * The stored tails of an unnamed agent's label. The ASCII form is the only
 * one the hub writes (`chiefOfStaffSuffix`). The typographic form is the
 * English catalogue's; no released client stored it, and it is matched
 * defensively so a client that ever stores the catalogue string verbatim is
 * not composed twice. Wire shapes, never rendered; see `storedAgentName`.
 */
const CHIEF_OF_STAFF_SUFFIXES = ["'s chief of staff", "’s chief of staff"];

/**
 * The hub's byte bound on a stored member label
 * (`bridgeConversationLabelMax`).
 */
const HUB_LABEL_MAX_BYTES = 64;

/**
 * The person half of the hub's unnamed-agent label, as the hub writes it
 * (review R2-1 on #1441). `agentMemberLabel` does three things, in order:
 * - normalises the name (`NormalizeAgentName`: whitespace runs to one
 *   space, ends trimmed);
 * - cuts it to 64 − len("'s chief of staff") = 47 UTF-8 bytes, backing off
 *   to a rune boundary (`truncateConversationLabelTo`);
 * - trims again, then appends the suffix.
 * A Cyrillic or Devanagari full name passes 47 bytes well before 47
 * characters, so without this mirror the read path saw a name that is not
 * the owner's and composed "Пет's chief of staff (… Петров)". Must stay
 * byte-for-byte with the hub's rule; it is matched, never rendered.
 */
function hubTruncatedPerson(personName: string): string {
	// `\s` plus NEL (U+0085): Go's `unicode.IsSpace` set, which JS `\s` lacks.
	const person = personName.replace(/[\s\u0085]+/gu, " ").trim();
	const bytes = new TextEncoder().encode(person);
	let cut = HUB_LABEL_MAX_BYTES - CHIEF_OF_STAFF_SUFFIXES[0].length;
	if (bytes.length <= cut) return person;
	while (cut > 0 && (bytes[cut] & 0xc0) === 0x80) cut -= 1;
	return new TextDecoder().decode(bytes.subarray(0, cut)).trim();
}

/**
 * The agent half of a STORED agent `display_label`, or null when the row holds
 * no agent name.
 *
 * Rows written before the composition fix hold "X (X)", the person's own name,
 * or an already composed "Aida (Ben Tran)". The first two are no name; the
 * third is stripped back to "Aida" so it is not composed a second time.
 *
 * "X's chief of staff" is ALSO no name (review R1-1 on #1441). The hub
 * rewrites a degenerate agent label (empty, the owner's bare name, "X (X)")
 * to exactly that English string on write (`agentMemberLabel`) and returns
 * it as stored, so a client that stores the owner's bare name reads back
 * this form. Taking it as an agent name composed "Ben Tran's chief of staff
 * (Ben Tran)", and left non-English readers with the hub's English. The
 * typographic apostrophe is accepted too: it is the English catalogue's shape,
 * which older clients stored verbatim.
 * `personName` must match by `nameKey`, mirroring the hub's
 * `agentLabelDegenerate`; an unlisted owner keeps the stored string.
 * The hub's suffix and the catalogue's English copy are matched literally
 * because they are the wire shapes, not display copy.
 * `personName` is null when the directory does not list the owner; a label of
 * the form "X (X)" is still recognised then.
 */
export function storedAgentName(
	label: string,
	personName: string | null,
): string | null {
	const stored = storedLabel(label);
	if (stored === null) return null;
	if (personName !== null && nameKey(stored) === nameKey(personName)) {
		return null;
	}
	if (
		personName !== null &&
		[personName, hubTruncatedPerson(personName)].some((person) =>
			CHIEF_OF_STAFF_SUFFIXES.some(
				(suffix) => nameKey(stored) === nameKey(`${person}${suffix}`),
			),
		)
	) {
		return null;
	}
	if (personName !== null) {
		const agent = stripOwnerSuffix(stored, personName);
		if (agent !== null) {
			return nameKey(agent) === nameKey(personName) ? null : agent;
		}
	}
	if (selfComposedName(stored) !== null) return null;
	return stored;
}

/**
 * The label for a conversation member the directory does not list (a guest, or
 * a roster that has not answered yet), or null when the stored label names
 * nobody.
 *
 * Like `memberStoredName`, except that a self-composed agent "X (X)" is NOT
 * nobody here (review m2-r2 on #1643): with no directory row it is still X's
 * unnamed agent, a real mention target, so it reads "X's chief of staff"
 * through the same `chiefLabels.unnamed` form every other surface uses.
 */
export function unlistedMemberLabel(
	member: { kind: "human" | "agent"; display_label: string },
	chiefLabels: ChiefLabels,
): string | null {
	const stored = memberStoredName(member);
	if (stored !== null || member.kind !== "agent") return stored;
	const label = storedLabel(member.display_label);
	const owner = label === null ? null : selfComposedName(label);
	return owner === null ? null : chiefLabels.unnamed(owner);
}

/**
 * The display label for a recipient known only by its wire labels (no account
 * id to look up in the directory), or null when the labels name nobody.
 *
 * WHY (operator report, 2026-11-03: "Not delivered to Aida (Ben Tran) (Ben
 * Tran). Refused by moderation."). The hub's delivery-state entries carry the
 * agent MEMBER's stored label and its owner's name as two strings, and the
 * annotation used to splice them into "{agent} ({owner})". A member row written
 * by an older client already holds the composed "Aida (Ben Tran)", so the owner
 * appeared twice. Routing the pair through `storedAgentName` and
 * `composeChiefLabel` gives these lines exactly the label the message rows and
 * the rail paint: "Aida (Ben Tran)", or "Ben Tran's chief of staff" for an
 * agent with no name of its own, and the owner never twice.
 *
 * - A human is named by their own label alone; no owner applies.
 * - An agent whose owner label is blank is read as an unlisted member
 *   (`unlistedMemberLabel`): its stored label as-is (which may already carry
 *   its owner), or "X's chief of staff" for a self-composed "X (X)", whose X is
 *   the owner (review M1-r3 matrix on #1643). A parenthetical with nothing in
 *   it would say less.
 *
 * NULL IS THE CALLER'S TO PAINT, as with `participantLabel`: the shared
 * "Chief of staff" / "Unknown person" copy, never an invented name.
 */
export function recipientLabel(
	recipient: {
		kind: "human" | "agent";
		label: string;
		ownerLabel: string;
	},
	chiefLabels: ChiefLabels,
): string | null {
	if (recipient.kind === "human") return storedLabel(recipient.label);
	const owner = recipient.ownerLabel.trim();
	if (owner === "")
		return unlistedMemberLabel(
			{ kind: "agent", display_label: recipient.label },
			chiefLabels,
		);
	return composeChiefLabel(
		storedAgentName(recipient.label, owner) ?? "",
		owner,
		chiefLabels,
	);
}

/** The signed-in reader, when the account read has answered with a name. */
export type TeamBridgeSelf = { accountId: string; name: string };

/**
 * The name to paint for a participant or message sender, or null when none is
 * known.
 *
 * ORDER. The directory first: it is the live account name, and a conversation
 * stores each member's label only at add time. Then, for the reader's own human
 * messages, the signed-in identity (`self`): the directory may not list the
 * reader, and the merged view may have no directory for the thread's
 * organization yet, but the reader's own name is always known locally. The
 * stored label last, for someone no longer in the directory, unless it is the
 * legacy placeholder (`storedLabel`). An agent is named "{agent} ({person})"
 * with its CURRENT name when the directory publishes one; the reader's own
 * agent is not the reader, so `self` never names an agent.
 *
 * NULL IS THE CALLER'S TO PAINT. The caller renders an "Unknown person" /
 * "Chief of staff" placeholder that is visibly not a name: inventing one here
 * is how "Member" reached the screen. `chiefLabel` is injected because the
 * composition is a catalogue string.
 *
 * APPS AND UNKNOWN KINDS NEVER TOUCH THE DIRECTORY. An integration app's
 * account id is an app id, not a person's: it is named only by the label the
 * hub stored from the app's admin-set name, so an app called "Damian" can
 * never borrow Damian's directory name (or, downstream, his photo). A kind
 * this build does not know claims nothing beyond its stored label either.
 */
const TRAILING_PAREN_RE = /^.+\(([^()]+)\)$/;

export function participantLabel(
	participant: {
		account_id: string;
		kind: TeamBridgeSenderKind;
		display_label: string;
		agent_name?: string;
	},
	people: readonly TeamBridgeDirectoryMember[],
	chiefLabels: ChiefLabels,
	self?: TeamBridgeSelf | null,
): string | null {
	if (participant.kind !== "human" && participant.kind !== "agent")
		return storedLabel(participant.display_label);
	const person = people.find(
		(row) => row.account_id === participant.account_id,
	);
	const personName = person ? personDisplayLabel(person) : null;
	if (participant.kind === "human") {
		const stored = storedLabel(participant.display_label);
		const selfName =
			self && self.accountId === participant.account_id
				? self.name.trim() || null
				: null;
		return personName ?? selfName ?? stored;
	}
	// An agent name equal to the owner's is the server defaulting the label to
	// the person (see `composeChiefLabel`): it is no name, so fall through to
	// the live projected `agent_name`, then stored label, then "{person}'s chief of staff".
	const directoryName = person?.agent?.name.trim() ?? "";
	const projectedAgentName = participant.agent_name?.trim() ?? "";
	const preferredName = directoryName || projectedAgentName;
	const agentName =
		preferredName !== "" &&
		(personName === null || nameKey(preferredName) !== nameKey(personName))
			? preferredName
			: storedAgentName(participant.display_label, personName);
	if (personName)
		return composeChiefLabel(agentName ?? "", personName, chiefLabels);
	// An owner outside the single-org directory (such as a cross-tenant partner
	// agent): prefer live `agent_name` (composed with the owner suffix if present
	// in `display_label`), falling back to unlisted-member label rules.
	if (projectedAgentName !== "") {
		const parenMatch = TRAILING_PAREN_RE.exec(participant.display_label.trim());
		const ownerFromLabel = parenMatch?.[1]?.trim() ?? "";
		if (
			ownerFromLabel !== "" &&
			nameKey(ownerFromLabel) !== nameKey(projectedAgentName)
		) {
			return composeChiefLabel(projectedAgentName, ownerFromLabel, chiefLabels);
		}
		return projectedAgentName;
	}
	// An owner the directory does not list: read as an unlisted member, so a
	// self-composed "X (X)" is X's chief of staff on the rows exactly as on the
	// delivery line and in mentions (review M1-r3 matrix on #1643).
	return (
		agentName ??
		unlistedMemberLabel(
			{ kind: "agent", display_label: participant.display_label },
			chiefLabels,
		)
	);
}

export type ThreadItem =
	| {
			type: "day";
			key: string;
			date: Date;
			relative: "today" | "yesterday" | null;
	  }
	| { type: "message"; message: TeamBridgeMessage; continuation: boolean };

/** Slack's run window: a same-sender follow-up within it skips the header. */
const RUN_WINDOW_MS = 5 * 60_000;

function dayKey(date: Date): string {
	return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

/**
 * The thread as rows: a divider per calendar day, and same-sender runs.
 *
 * Input is any order; output is oldest first. A message is a CONTINUATION when
 * the previous row is the same sender (same account AND kind: a person and
 * their own agent are different speakers), on the same day, within five
 * minutes. A message with an unparseable time never continues a run and gets
 * no divider, so a bad timestamp cannot glue two speakers together.
 */
export function threadItems(
	messages: readonly TeamBridgeMessage[],
	now: Date,
): ThreadItem[] {
	const today = dayKey(now);
	const yesterday = dayKey(
		new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1),
	);
	const items: ThreadItem[] = [];
	let previous: TeamBridgeMessage | null = null;
	let previousDay: string | null = null;
	for (const message of chronological(messages)) {
		const at = new Date(message.created_at);
		const valid = !Number.isNaN(at.getTime());
		const day = valid ? dayKey(at) : null;
		if (day !== null && day !== previousDay) {
			items.push({
				type: "day",
				key: day,
				date: at,
				relative:
					day === today ? "today" : day === yesterday ? "yesterday" : null,
			});
		}
		const continuation =
			previous !== null &&
			valid &&
			day === previousDay &&
			previous.sender.account_id === message.sender.account_id &&
			previous.sender.kind === message.sender.kind &&
			// A different session under one owner must not lose its own header.
			teamBridgeAgentSessionLabel(previous) ===
				teamBridgeAgentSessionLabel(message) &&
			// Direct human typing vs MCP harness (or distinct MCP roles) must
			// break the run so attribution is never silently swallowed.
			teamBridgeViaMcpRunKey(previous) === teamBridgeViaMcpRunKey(message) &&
			at.getTime() - Date.parse(previous.created_at) < RUN_WINDOW_MS;
		items.push({ type: "message", message, continuation });
		previous = message;
		if (day !== null) previousDay = day;
	}
	return items;
}

const FOREIGN_TENANT_REFUSAL = "Team Bridge create answered for another tenant";
/*
 * Drafts whose create was answered for another organization, keyed by the
 * caller's `remembered` map so the marker shares its owner scope (the page keeps
 * one map per account) and is collected with it. A WeakMap keeps the function's
 * signature unchanged for every caller.
 */
const refusedForeignDrafts = new WeakMap<object, Set<string>>();

/**
 * A draft's FIRST SEND: create the conversation, then post into it.
 *
 * WHY A PURE FUNCTION (review round 1, R1-8). The two writes, and what a
 * retry does after one of them fails, are the riskiest path on the page and
 * the one R1-2 found broken. Kept here, with its effects injected, it is
 * tested directly rather than through a rendered container.
 *
 * THE RULES IT ENFORCES:
 * - A retry after "create landed, post failed" REUSES the created id (the
 *   `remembered` map, keyed by the draft): a group is not find-or-create, so a
 *   second create would be a second group with the message in both.
 * - The post carries the caller's `clientRef` every time, so the hub dedupes
 *   a post that landed but whose response was lost.
 * - The memory is cleared only after a successful post, so a later, different
 *   message from the same recipients after success is a fresh draft only if
 *   the target is still a draft (in practice it is the conversation by then).
 */
export async function sendFirstMessage(args: {
	draftKey: string;
	input: NonNullable<ReturnType<typeof draftCreateInput>>;
	body: string;
	clientRef: string;
	tenantId: string | undefined;
	remembered: Map<string, { id: string; tenantId: string | undefined }>;
	create: (
		input: NonNullable<ReturnType<typeof draftCreateInput>>,
	) => Promise<{ id?: string; tenant_id?: string }>;
	post: (
		conversationId: string,
		message: { clientRef: string; body: string; tenantId: string | undefined },
	) => Promise<unknown>;
	/*
	 * The conversation exists, before the post goes out. An optimistic first
	 * message moves its view onto the real conversation HERE rather than after the
	 * post, so the rail row and the thread do not wait on a second round trip.
	 */
	onCreated?: (created: { id: string; tenantId: string | undefined }) => void;
}): Promise<{ id: string; tenantId: string | undefined }> {
	if (refusedForeignDrafts.get(args.remembered)?.has(args.draftKey))
		throw new Error(FOREIGN_TENANT_REFUSAL);
	let created = args.remembered.get(args.draftKey);
	if (created === undefined) {
		const response = await args.create(args.input);
		if (!response.id) throw new Error("create returned no conversation id");
		/*
		 * A RECEIPT FROM ANOTHER ORGANIZATION IS REFUSED (#1511, review round 7
		 * M1). The draft was written in `tenantId` and the create asked for that
		 * one; a receipt naming a different tenant would otherwise move the view
		 * into that organization's conversation and post - or SCHEDULE, which runs
		 * through here too - the author's words there. Refused before `onCreated`
		 * and `post`, so nothing moves and nothing is written. All organizations
		 * passes no `tenantId`, so it has nothing to compare against.
		 *
		 * The refusal is remembered per draft (m2) so Retry fails again without
		 * creating another group. The foreign id is deliberately NOT put in
		 * `remembered`: a remembered id skips `create`, so Retry would never reach
		 * this check and would post into the other organization.
		 */
		if (
			args.tenantId !== undefined &&
			typeof response.tenant_id === "string" &&
			response.tenant_id !== args.tenantId
		) {
			const refused = refusedForeignDrafts.get(args.remembered) ?? new Set();
			refused.add(args.draftKey);
			refusedForeignDrafts.set(args.remembered, refused);
			throw new Error(FOREIGN_TENANT_REFUSAL);
		}
		created = {
			id: response.id,
			tenantId: response.tenant_id ?? args.tenantId,
		};
		args.remembered.set(args.draftKey, created);
	}
	args.onCreated?.(created);
	await args.post(created.id, {
		clientRef: args.clientRef,
		body: args.body,
		tenantId: created.tenantId,
	});
	args.remembered.delete(args.draftKey);
	return created;
}

/*
 * ---------------------------------------------------------------------------
 * Rate limits (incident 2026-11-17)
 *
 * WHY THIS EXISTS. AWS WAF in front of api.radienthq.com blocks a whole client
 * ADDRESS for up to 300 s once it passes 2000 requests per 5 minutes, and the
 * hub's own buckets answer 429 `rate_limited` too. Desktop, phone and agents on
 * one network share that address, so one runaway client blocked everyone, and
 * this page answered every throttle with "Team Bridge is unavailable". The
 * helpers below let the page tell a throttle from an outage, keep what it had
 * already loaded, and come back on its own after the named wait — with jitter,
 * so every client released together does not return in the same second and
 * trip the rule again.
 * ---------------------------------------------------------------------------
 */

/** The wait used when a throttle names none (no header, no body field). */
export const TEAM_BRIDGE_RATE_LIMIT_DEFAULT_MS = 60_000;
/**
 * The longest wait honoured. The edge's longest block is 300 s; a broken or
 * hostile value must not park the page for longer than that.
 */
export const TEAM_BRIDGE_RATE_LIMIT_MAX_MS = 300_000;
/** The upper bound on the jitter added on top of the named wait. */
export const TEAM_BRIDGE_RATE_LIMIT_JITTER_MAX_MS = 30_000;

function isRateLimitedCode(code: unknown): boolean {
	return code === "rate_limited";
}

/**
 * The shortest wait honoured. A stated wait of 0 (or anything under a second)
 * must still schedule a read: query-core treats a `refetchInterval` of 0 as "no
 * interval", so an unfloored 0 would leave the page saying "Retrying
 * automatically" and never retry (agent review round 1, M3).
 */
export const TEAM_BRIDGE_RATE_LIMIT_MIN_MS = 1_000;

function boundedWaitMs(ms: unknown): number | null {
	if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return null;
	return Math.min(
		Math.max(ms, TEAM_BRIDGE_RATE_LIMIT_MIN_MS),
		TEAM_BRIDGE_RATE_LIMIT_MAX_MS,
	);
}

/**
 * The throttle the status answer (or its failed read) reports, as the wait it
 * named in ms, or null when the answer is not a throttle.
 *
 * Two sources, because a throttle reaches the renderer two ways: the runtime's
 * status payload carries the hub/edge refusal in `error` (`code`,
 * `retry_after_seconds`), and a read the runtime itself refused arrives as a
 * failed query whose error carries `status: 429` / `code: "rate_limited"` and,
 * from `desktopResult`, `retryAfterMs` or `detail.retry_after_seconds`.
 */
export function teamBridgeRateLimit(
	status:
		| {
				error?: {
					code?: unknown;
					retry_after_seconds?: unknown;
				} | null;
		  }
		| null
		| undefined,
	queryError?: unknown,
): { retryAfterMs: number } | null {
	const refusal = status?.error;
	if (refusal && isRateLimitedCode(refusal.code)) {
		const seconds = refusal.retry_after_seconds;
		return {
			retryAfterMs:
				boundedWaitMs(typeof seconds === "number" ? seconds * 1_000 : null) ??
				TEAM_BRIDGE_RATE_LIMIT_DEFAULT_MS,
		};
	}
	const failure = queryError as {
		status?: unknown;
		code?: unknown;
		retryAfterMs?: unknown;
		detail?: { retry_after_seconds?: unknown } | null;
	} | null;
	if (
		!failure ||
		typeof failure !== "object" ||
		!(failure.status === 429 || isRateLimitedCode(failure.code))
	)
		return null;
	const detailSeconds = failure.detail?.retry_after_seconds;
	return {
		retryAfterMs:
			boundedWaitMs(failure.retryAfterMs) ??
			boundedWaitMs(
				typeof detailSeconds === "number" ? detailSeconds * 1_000 : null,
			) ??
			TEAM_BRIDGE_RATE_LIMIT_DEFAULT_MS,
	};
}

/**
 * When to read again after a throttle: never sooner than the named wait, plus
 * full jitter over up to `TEAM_BRIDGE_RATE_LIMIT_JITTER_MAX_MS` (at most the
 * wait itself, so a short wait is not tripled). `rand` is injectable for tests.
 */
export function teamBridgeRateLimitRetryMs(
	retryAfterMs: number,
	rand: () => number = Math.random,
): number {
	const wait = boundedWaitMs(retryAfterMs) ?? TEAM_BRIDGE_RATE_LIMIT_DEFAULT_MS;
	const spread = Math.min(wait, TEAM_BRIDGE_RATE_LIMIT_JITTER_MAX_MS);
	return Math.round(wait + rand() * spread);
}

/**
 * A jitter source that answers the SAME value for the same query answer.
 *
 * WHY: `refetchInterval` is a function query-core calls on every render
 * (`useBaseQuery` -> `setOptions`), and it clears and restarts the timer
 * whenever the returned value differs from the last (`queryObserver`
 * `#updateRefetchInterval`). A fresh `Math.random()` per call therefore pushed
 * the retry back on every re-render, indefinitely for a busy observer (agent
 * review round 1, M1). Seeding from the answer's own timestamp keeps the value
 * fixed until a new read lands, still differs between clients (each records
 * its own millisecond), and gives every observer of one query the same
 * deadline, so they coalesce into one read instead of one each.
 *
 * `updatedAt` is the latest of the query's `dataUpdatedAt`/`errorUpdatedAt`.
 * The mix is a 32-bit integer hash (splitmix-style avalanche), not crypto:
 * it only has to spread nearby timestamps across [0, 1).
 */
export function teamBridgeRateLimitJitter(updatedAt: number): () => number {
	const at = Number.isFinite(updatedAt) ? Math.trunc(updatedAt) : 0;
	// Epoch milliseconds exceed 32 bits: fold the high word into the low one.
	let h = (at >>> 0) ^ Math.trunc(at / 2 ** 32);
	h = Math.imul(h ^ (h >>> 16), 0x7feb352d);
	h = Math.imul(h ^ (h >>> 15), 0x846ca68b);
	h ^= h >>> 16;
	const value = (h >>> 0) / 2 ** 32;
	return () => value;
}

/*
 * TRANSIENT STATUS RECOVERY. A status read that fails without a throttle, or
 * an answer that says `unavailable` without naming a throttle or an org MFA
 * refusal, is an outage the page can wait out: the terminal unavailable gate
 * offers no control, so the query re-reads on its own — 3 s, 6 s, 12 s, 24 s,
 * then the 30 s cap — and stops the moment a healthy answer lands. A throttle
 * keeps its own, longer wait (incident 2026-11-17) and is always classified
 * first, so a throttled client is never retried at this cadence.
 */

/** The first wait after a transient (non-throttle) status failure. */
export const TEAM_BRIDGE_STATUS_RETRY_BASE_MS = 3_000;
/** The longest wait between automatic reads of a transient status failure. */
export const TEAM_BRIDGE_STATUS_RETRY_MAX_MS = 30_000;
/** The upper bound on the per-answer spread added to that wait. */
export const TEAM_BRIDGE_STATUS_RETRY_JITTER_MAX_MS = 1_000;

/** The status answer's own outage facts: `state` and its `error.code`. */
type TeamBridgeStatusRetryAnswer = {
	state?: unknown;
	error?: { code?: unknown } | null;
};

/**
 * Whether a status answer is the transient outage gate: `state: "unavailable"`
 * with no more specific verdict. A throttle has its own wait and an org MFA
 * refusal is a gate the reader must clear, so neither auto-retries here.
 */
function isTransientUnavailableAnswer(
	data: TeamBridgeStatusRetryAnswer | null | undefined,
): boolean {
	return (
		data?.state === "unavailable" &&
		!isRateLimitedCode(data.error?.code) &&
		!isOrgMfaRefusalCode(data.error?.code)
	);
}

/**
 * The wait before the next automatic status read after a transient failure,
 * `step` being how many transient answers/failures the query state has
 * recorded: 3 s, 6 s, 12 s, 24 s, then the 30 s cap, plus up to
 * `TEAM_BRIDGE_STATUS_RETRY_JITTER_MAX_MS` of spread from the injected `rand`
 * (seeded per answer by the caller, so re-renders keep one deadline).
 */
export function teamBridgeStatusRetryMs(
	step: number,
	rand: () => number = Math.random,
): number {
	const exponent = Math.min(
		Math.max(Number.isFinite(step) ? Math.trunc(step) : 0, 0),
		5,
	);
	const scheduled = Math.min(
		TEAM_BRIDGE_STATUS_RETRY_BASE_MS * 2 ** exponent,
		TEAM_BRIDGE_STATUS_RETRY_MAX_MS,
	);
	const spread = Math.min(Math.max(rand(), 0), 1);
	return Math.min(
		TEAM_BRIDGE_STATUS_RETRY_MAX_MS,
		scheduled + Math.round(spread * TEAM_BRIDGE_STATUS_RETRY_JITTER_MAX_MS),
	);
}

/**
 * How many transient status answers/failures the query state has recorded, or
 * null when the state is not a transient failure.
 *
 * A failed read is transient (a throttle was already handled by the caller):
 * query-core's `errorUpdateCount` grows with every failed read, so the wait
 * doubles per failure. An `unavailable` answer is the outage gate unless it
 * names a throttle or an org MFA refusal; the entry's `dataUpdateCount` is how
 * many answers it has taken (a fresh entry starts at one), so the same
 * doubling applies there. Both counters live on the query's own state — never
 * a fresh random per call — so `refetchInterval` names one deadline for one
 * state and a busy observer cannot push the retry back (review round 1, M1).
 * They do not reset on a healthy answer (query-core keeps them per entry), so
 * a long-lived entry starts nearer the cap; the cap keeps the worst case at
 * 30 s and a healthy answer clears the interval outright.
 */
function transientStatusRetryStep(state: {
	data?: TeamBridgeStatusRetryAnswer | null;
	error?: unknown;
	dataUpdateCount?: number;
	errorUpdateCount?: number;
}): number | null {
	if (state.error != null) {
		const failures = state.errorUpdateCount ?? 1;
		return Math.max(failures - 1, 0);
	}
	if (isTransientUnavailableAnswer(state.data)) {
		const answers = state.dataUpdateCount ?? 1;
		return Math.max(answers - 1, 0);
	}
	return null;
}

/**
 * The status query's `refetchInterval`, given the query's state:
 * - a throttle (in the answer or as the read's own 429) keeps the named wait
 *   plus per-answer stable jitter, exactly as before (incident 2026-11-17);
 * - a non-throttle read failure, or an `unavailable` answer with no throttle
 *   or org MFA refusal, retries on a bounded deterministic backoff (3 s
 *   doubling to the 30 s cap), stable for one query state;
 * - a healthy answer, or any explicit gate that no retry can clear, returns
 *   false — no polling loop is added to the working page.
 * Lives here, not inline in the hook, so the "same answer, same deadline"
 * property is testable against the real query-core observer.
 */
export function teamBridgeStatusRefetchInterval(state: {
	data?: Parameters<typeof teamBridgeRateLimit>[0];
	error?: unknown;
	dataUpdatedAt: number;
	errorUpdatedAt: number;
	dataUpdateCount?: number;
	errorUpdateCount?: number;
}): number | false {
	const jitter = teamBridgeRateLimitJitter(
		Math.max(state.dataUpdatedAt, state.errorUpdatedAt),
	);
	const limit = teamBridgeRateLimit(state.data, state.error);
	if (limit) return teamBridgeRateLimitRetryMs(limit.retryAfterMs, jitter);
	const step = transientStatusRetryStep({
		data: state.data as TeamBridgeStatusRetryAnswer | null | undefined,
		error: state.error,
		dataUpdateCount: state.dataUpdateCount,
		errorUpdateCount: state.errorUpdateCount,
	});
	if (step === null) return false;
	return teamBridgeStatusRetryMs(step, jitter);
}

/**
 * The status answer to keep when a fresh read is throttled.
 *
 * A READY answer the page already rendered stays the page's answer for the
 * same account, with the throttle attached as `error`, so the conversations
 * stay on screen and a quiet "retrying" note explains the pause. A newer
 * runtime already does this itself; this covers a runtime restarted mid-block
 * (no last-good answer of its own) while the renderer still holds one. Any
 * other answer, or a different account, is taken as it came.
 */
export function holdReadyThroughThrottle<
	T extends {
		state: string;
		account_id?: string | null;
		error?: { code?: unknown } | null;
	},
>(previous: T | null | undefined, next: T): T {
	if (
		previous &&
		previous.state === "ready" &&
		next.state === "unavailable" &&
		isRateLimitedCode(next.error?.code) &&
		previous.account_id != null &&
		previous.account_id === next.account_id
	)
		return { ...previous, error: next.error };
	return next;
}
