import {
	TEAM_BRIDGE_MEMBER_ENDPOINT_ID,
	type TeamBridgeConversation,
	type TeamBridgeDirectoryMember,
	type TeamBridgeMemberRemovalMode,
	type TeamBridgeMemberRemovalTarget,
	type TeamBridgeParticipant,
} from "../../../../shared/team-bridge-contract";
import {
	type TeamBridgeRecipient,
	participantLabel,
	personDisplayLabel,
	personRowState,
} from "./team-bridge-model";

/*
 * MEMBER AUTHORITY COMES FROM THE HUB'S OWN RULES, NOT `can_administer`.
 *
 * Inviting needs an active human row. Before endpoint removals were negotiated,
 * DELETE was human-only with `requireOwner`; that is the legacy fallback only.
 * Version 1 advertises the hub's member-write authority at both the room and
 * target. Neither archive authority nor the legacy owner role substitutes for
 * a missing/false answer on version 1 (e.g. a last owner is not removable).
 */

function selfHumanMember(
	conversation: TeamBridgeConversation,
	selfAccountId: string | undefined,
): TeamBridgeParticipant | null {
	if (!selfAccountId) return null;
	return (
		conversation.members.find(
			(member) =>
				member.kind === "human" &&
				member.account_id === selfAccountId &&
				member.state === "active",
		) ?? null
	);
}

/** The invite route's prerequisites, as the hub enforces them. */
export function canInviteMembers(
	conversation: TeamBridgeConversation,
	selfAccountId: string | undefined,
): boolean {
	return (
		conversation.kind !== "dm" &&
		conversation.status === "open" &&
		!conversation.builtin &&
		selfHumanMember(conversation, selfAccountId) !== null
	);
}

/** Room-level prerequisite only; v1 still requires the exact row's permission. */
export function canRemoveMembers(
	conversation: TeamBridgeConversation,
	selfAccountId: string | undefined,
	mode: TeamBridgeMemberRemovalMode = "legacy",
): boolean {
	if (
		!selfAccountId ||
		conversation.kind === "dm" ||
		conversation.status !== "open" ||
		conversation.builtin
	)
		return false;
	if (mode === "endpoint") return conversation.can_manage_members === true;
	return (
		mode === "legacy" &&
		selfHumanMember(conversation, selfAccountId)?.role === "owner"
	);
}

export type TeamBridgeMemberCandidate = {
	recipient: TeamBridgeRecipient;
	/**
	 * An ineligible row is visible with this reason instead of silently absent.
	 * There is no "already a member" reason: current members are FILTERED out of
	 * the invite list (design spec, 2026-10-30) because the left column already
	 * lists them, and a disabled duplicate row was half the noise in the
	 * operator's screenshot.
	 */
	disabledReason:
		| "bridge_unavailable"
		| "agent_unavailable"
		| "agent_not_permitted"
		| null;
};

/*
 * ONE COMPARATOR FOR BOTH COLUMNS. Rows read A-Z in the reader's locale
 * (`localeCompare` with the UI tag, base sensitivity so "ada" and "Ada" do not
 * split), never by account id: the id is opaque and the name is what the eye
 * scans for. `locale` is optional so the pure model stays callable without the
 * i18n runtime; undefined is the host default.
 */
function compareLabels(a: string, b: string, locale?: string): number {
	return a.localeCompare(b, locale, { sensitivity: "base" });
}

/**
 * The search both lists share: a case-insensitive substring of the row's label.
 * Whitespace-only is "no query", so a stray space does not empty the lists.
 */
export function matchesMemberQuery(label: string, query: string): boolean {
	const needle = query.trim().toLocaleLowerCase();
	return needle === "" || label.toLocaleLowerCase().includes(needle);
}

/**
 * Split rows into the People and Agents groups both columns render, in that
 * order. Each group keeps the order it was handed, so the sort stays the
 * caller's (owner-first for members, eligible-first for candidates).
 */
export function groupByKind<T>(
	rows: readonly T[],
	kindOf: (row: T) => "human" | "agent",
): { people: T[]; agents: T[] } {
	return {
		people: rows.filter((row) => kindOf(row) === "human"),
		agents: rows.filter((row) => kindOf(row) === "agent"),
	};
}

function memberKey(kind: "human" | "agent", accountId: string): string {
	return `${kind}:${accountId}`;
}

/** Kept distinct from invite deduplication, which is by directory account. */
export function memberRowKey(member: TeamBridgeParticipant): string {
	return member.kind === "agent" && member.endpoint_id
		? JSON.stringify([member.kind, member.account_id, member.endpoint_id])
		: memberKey(member.kind, member.account_id);
}

/** Active and invited both block a duplicate invitation. */
function currentMemberKeys(
	members: readonly TeamBridgeParticipant[],
): ReadonlySet<string> {
	return new Set(
		members
			.filter(
				(member) => member.state === "active" || member.state === "invited",
			)
			.map((member) => memberKey(member.kind, member.account_id)),
	);
}

/**
 * The add-member roster is derived from the whole organization directory, not
 * the direct-message candidate list. In particular `chiefsOfStaff` deliberately
 * excludes the reader's own agent for DMs; inviting it into a group is a valid,
 * distinct action, so this function includes it. The label is the directory's
 * CURRENT agent name ("Aida (Ben)"), never a stored add-time label.
 *
 * Active and invited members are left out entirely (see `disabledReason`); a
 * departed or declined one stays, which is how they are re-invited. Order is
 * eligible rows A-Z, then ineligible rows A-Z: what can be ticked comes first,
 * and an unreachable peer is still findable at the bottom of its group.
 */
export function memberCandidates(
	conversation: TeamBridgeConversation,
	people: readonly TeamBridgeDirectoryMember[],
	selfAccountId: string | undefined,
	chiefLabel: (agentName: string, ownerLabel: string) => string,
	locale?: string,
): TeamBridgeMemberCandidate[] {
	const current = currentMemberKeys(conversation.members);
	const candidates: TeamBridgeMemberCandidate[] = [];
	for (const person of people) {
		const personLabel = personDisplayLabel(person);
		const humanState = personRowState(person, selfAccountId);
		if (!current.has(memberKey("human", person.account_id))) {
			candidates.push({
				recipient: {
					kind: "human",
					accountId: person.account_id,
					label: personLabel,
				},
				disabledReason:
					humanState === "openable" ||
					humanState === "paused" ||
					humanState === "self"
						? null
						: "bridge_unavailable",
			});
		}

		// The reader's own chief is intentionally NOT skipped. Adding it creates
		// an invitation only; owner consent remains a separate human action.
		const agent = person.agent;
		if (!agent || current.has(memberKey("agent", person.account_id))) continue;
		candidates.push({
			recipient: {
				kind: "agent",
				accountId: person.account_id,
				endpointId: agent.endpoint_id,
				agentName: agent.name.trim(),
				ownerLabel: personLabel,
				label: chiefLabel(agent.name.trim(), personLabel),
			},
			disabledReason: !conversation.agent_capable
				? "agent_not_permitted"
				: agent.state === "active" || agent.state === "paused"
					? null
					: "agent_unavailable",
		});
	}
	return candidates.sort(
		(a, b) =>
			Number(a.disabledReason !== null) - Number(b.disabledReason !== null) ||
			compareLabels(a.recipient.label, b.recipient.label, locale),
	);
}

/*
 * Current membership only: active and invited.
 *
 * The conversation also carries `left` and `removed` participants: the server
 * keeps them so history reads correctly and so a person who left can be
 * invited back. Neither is a member of the room now, and listing them under a
 * "Current members" heading puts departed people beside a room they are not
 * in - the opposite of what the heading promises. `removed` is the invitation
 * outcome after a decline (see team-bridge-invitations-model), so the same
 * argument applies: a declined invitation is not an occupied seat.
 *
 * Both states stay ADDIABLE as candidates (`currentMemberKeys` blocks only
 * active and invited), which is how a declined or departed person is
 * re-invited from this same dialog.
 */

/** One row of the current-members list. */
export type TeamBridgeCurrentMember = {
	member: TeamBridgeParticipant;
	label: string;
	state: "active" | "invited";
	/** The reader's own row, which reads "(you)" and is never removable. */
	self: boolean;
	/** The invite dialog's existing inline action stays human-only. */
	removable: boolean;
};

/**
 * The member list is server state, not the directory's roster. Invitation state
 * is rendered explicitly so an invited person/agent never appears active.
 * `canRemove` enables the invite dialog's inline human removal surface;
 * the row still has to pass the same authority as the members panel.
 *
 * Order: the owner first (the one person whose role changes what the room can
 * do), then A-Z. The view splits People from Agents with `groupByKind`, which
 * keeps this order inside each group.
 */
export function currentMembers(
	conversation: TeamBridgeConversation,
	people: readonly TeamBridgeDirectoryMember[],
	selfAccountId: string | undefined,
	chiefLabel: (agentName: string, ownerLabel: string) => string,
	canRemove: boolean,
	locale?: string,
	mode: TeamBridgeMemberRemovalMode = "legacy",
): TeamBridgeCurrentMember[] {
	return conversation.members
		.flatMap((member) =>
			member.state === "active" || member.state === "invited"
				? [{ member, state: member.state }]
				: [],
		)
		.map(({ member, state }) => {
			const person = people.find(
				(entry) => entry.account_id === member.account_id,
			);
			// A directory chief may be a sibling, not this endpoint. Keep the
			// owner name but let the member projection name the exact agent.
			const directory =
				person &&
				member.kind === "agent" &&
				member.endpoint_id &&
				person.agent?.endpoint_id !== member.endpoint_id
					? [{ ...person, agent: undefined }]
					: person
						? [person]
						: [];
			return {
				member,
				label:
					participantLabel(
						member,
						directory,
						{
							named: chiefLabel,
							unnamed: (ownerLabel) => chiefLabel("", ownerLabel),
						},
						null,
					) ?? member.account_id,
				state,
				self: member.kind === "human" && member.account_id === selfAccountId,
				removable:
					canRemove &&
					member.kind === "human" &&
					memberRowAction(conversation, member, selfAccountId, mode) ===
						"remove",
			};
		})
		.sort(
			(a, b) =>
				Number(b.member.role === "owner") - Number(a.member.role === "owner") ||
				compareLabels(a.label, b.label, locale),
		);
}

/*
 * THE MEMBERS PANEL (header count -> right drawer, operator 2026-11-04).
 *
 * The add-members dialog above is an INVITE surface that happens to list the
 * room; the panel is the room itself: who is here, in which state, and the one
 * action the reader may take on each row. Everything below is pure so the
 * authority table is asserted by name (scripts/team-bridge-members-panel.test.mjs)
 * rather than by clicking.
 *
 * AUTHORITY, AS THE HUB ENFORCES IT (agreed with the Team Bridge hub owner,
 * 2026-11-04). Each row resolves to at most ONE action:
 *
 *   row                          action          route
 *   ---------------------------  --------------  -------------------------------
 *   another human                "remove"        DELETE .../members/{account}
 *   the reader's own human row   "leave"         POST .../leave
 *   the reader's own agent       "withdraw"      POST .../members/{self}/consent
 *     (active)                                   decision=withdraw
 *   the reader's own agent       "decline"       same route, decision=decline
 *     (invited, awaiting consent)
 *   someone else's agent         "remove"        same DELETE, exact endpoint query
 *
 * Refusals that hold for every row: a DM (membership is the pair, there is
 * nothing to change), an archived conversation (the hub refuses member writes
 * on it), a preview (no rows). Built-in channels are DERIVED membership, so
 * nobody is removed from them and nobody leaves #general/#humans; agent-server
 * `builtinDerives` lets a human who joined #agents by their own act leave it,
 * so leave is mirrored there and nowhere else among the built-ins. An own
 * agent in a built-in is derived the same way and gets no control (fail
 * closed: the hub has not said withdraw is valid there).
 *
 * None of this is a second opinion: the server re-checks every write, and a
 * refusal is shown inline in the panel. The table only keeps the UI from
 * offering a control the server is certain to refuse.
 */

/** What the panel offers on one row. */
export type TeamBridgeMemberRowAction =
	| "remove"
	| "leave"
	| "withdraw"
	| "decline";

/**
 * Where a row stands. `pending_approval` is an INVITED AGENT: agent
 * invitations are answered only by the agent owner's consent (the agent can
 * never accept for itself, see `TeamBridgeApi.answerAgentInvitation`), so an
 * invited agent row is by construction waiting on its owner. The wire carries
 * no separate field for it; the kind is the distinguishing fact.
 */
export type TeamBridgeMemberRowState =
	| "active"
	| "invited"
	| "pending_approval";

/** One row of the members panel. */
export type TeamBridgeMemberPanelRow = {
	member: TeamBridgeParticipant;
	label: string;
	state: TeamBridgeMemberRowState;
	/** The reader's own human row ("(you)"). */
	self: boolean;
	/** An agent whose owner is the reader. */
	ownAgent: boolean;
	action: TeamBridgeMemberRowAction | null;
	/** React key, also the pending-mutation key's suffix. */
	key: string;
};

/** A directory/owner association is not an endpoint selector. */
export function otherAgentRemovable(
	conversation: TeamBridgeConversation,
	member: TeamBridgeParticipant,
	selfAccountId?: string,
	mode: TeamBridgeMemberRemovalMode = "legacy",
): boolean {
	return (
		mode === "endpoint" &&
		member.kind === "agent" &&
		member.account_id !== selfAccountId &&
		(member.state === "active" || member.state === "invited") &&
		canRemoveMembers(conversation, selfAccountId, mode) &&
		member.can_remove === true &&
		TEAM_BRIDGE_MEMBER_ENDPOINT_ID.test(member.endpoint_id ?? "")
	);
}

/** Form a DELETE target only from a row already authorized for that operation. */
export function memberRemovalTarget(
	member: TeamBridgeParticipant,
): TeamBridgeMemberRemovalTarget | null {
	return member.kind === "human"
		? { kind: "human", accountId: member.account_id }
		: member.endpoint_id &&
				TEAM_BRIDGE_MEMBER_ENDPOINT_ID.test(member.endpoint_id)
			? {
					kind: "agent",
					accountId: member.account_id,
					endpointId: member.endpoint_id,
				}
			: null;
}

/** Re-check the exact selected target against the current projection, not a sibling. */
export function memberRemovalAllowed(
	conversation: TeamBridgeConversation,
	target: TeamBridgeMemberRemovalTarget,
	selfAccountId: string | undefined,
	mode: TeamBridgeMemberRemovalMode,
): boolean {
	return conversation.members.some(
		(member) =>
			member.account_id === target.accountId &&
			member.kind === target.kind &&
			(target.kind === "human" || member.endpoint_id === target.endpointId) &&
			memberRowAction(conversation, member, selfAccountId, mode) === "remove",
	);
}

/** The built-in a reader may leave: membership there can be their own act. */
const LEAVABLE_BUILTIN = "agents";

/**
 * The one action the reader may take on `member`, or null. See the authority
 * table above; `conversation` is the cached view the panel renders.
 */
export function memberRowAction(
	conversation: TeamBridgeConversation,
	member: TeamBridgeParticipant,
	selfAccountId: string | undefined,
	mode: TeamBridgeMemberRemovalMode = "legacy",
): TeamBridgeMemberRowAction | null {
	if (!selfAccountId) return null;
	if (conversation.kind === "dm" || conversation.status !== "open") return null;
	if (member.state !== "active" && member.state !== "invited") return null;
	const mine = member.account_id === selfAccountId;
	if (member.kind === "human") {
		if (mine) {
			if (member.state !== "active") return null;
			return !conversation.builtin || conversation.builtin === LEAVABLE_BUILTIN
				? "leave"
				: null;
		}
		return canRemoveMembers(conversation, selfAccountId, mode) &&
			(mode === "legacy" || member.can_remove === true)
			? "remove"
			: null;
	}
	if (mine) {
		if (conversation.builtin) return null;
		return member.state === "active" ? "withdraw" : "decline";
	}
	return otherAgentRemovable(conversation, member, selfAccountId, mode)
		? "remove"
		: null;
}

/** The quiet line the panel shows instead of controls, when one applies. */
export function memberPanelNote(
	conversation: Pick<TeamBridgeConversation, "kind" | "builtin">,
): "general" | "humans" | "agents" | "dm" | null {
	if (conversation.kind === "dm") return "dm";
	switch (conversation.builtin) {
		case "general":
		case "humans":
		case "agents":
			return conversation.builtin;
		default:
			return null;
	}
}

/** The search box earns its space only past one screenful of rows. */
export const MEMBER_PANEL_SEARCH_THRESHOLD = 8;

/**
 * The panel's rows: current membership (active + invited, the same rule and
 * the same owner-first, A-Z order as `currentMembers`), each with its state
 * and its one permitted action. Derived from `conversation.members` alone, so
 * the panel re-renders whenever the conversation query or a join/leave
 * membership event refreshes the cached conversation - there is no second
 * copy of the room to go stale.
 */
export function memberPanelRows(
	conversation: TeamBridgeConversation,
	people: readonly TeamBridgeDirectoryMember[],
	selfAccountId: string | undefined,
	chiefLabel: (agentName: string, ownerLabel: string) => string,
	locale?: string,
	mode: TeamBridgeMemberRemovalMode = "legacy",
): TeamBridgeMemberPanelRow[] {
	return currentMembers(
		conversation,
		people,
		selfAccountId,
		chiefLabel,
		false,
		locale,
	).map(({ member, label, state, self }) => ({
		member,
		label,
		state:
			state === "invited" && member.kind === "agent"
				? "pending_approval"
				: state,
		self,
		ownAgent: member.kind === "agent" && member.account_id === selfAccountId,
		action: memberRowAction(conversation, member, selfAccountId, mode),
		key: memberRowKey(member),
	}));
}
