import type {
	TeamBridgeMessage,
	TeamBridgeParticipant,
} from "../../../../../shared/team-bridge-contract";

/**
 * CREDENTIAL TRANSFER BUBBLES (Transfer Inbox v1).
 *
 * One agent hands another a Vault credential; the receiving agent saves it as
 * a local secret without either agent, or the hub, showing its value. On the
 * wire that is an EMPTY-body DM carrying `transfer: {v, id, receipt_digest}`.
 * Before this model the message list drew that as an empty bubble.
 *
 * The marker is a display commitment, never a capability: nothing here reads
 * the id or digest beyond "is a marker present", so no pill can be turned
 * into a link, a lookup or a reveal.
 */

export type TransferPillDirection = "sent" | "received" | "unknown";

/**
 * Is this row a credential transfer the list should draw as a pill?
 *
 * Only a BLANK body qualifies. `null` is the hub's "not admitted for you yet"
 * (the row's withheld line says so); a pill claiming "delivered" over it would
 * overclaim. A transfer never carries prose (the core refuses a non-empty
 * body), so text beside a marker is drawn as text, exactly as before.
 */
export function isTeamBridgeTransfer(
	message: Pick<TeamBridgeMessage, "body" | "transfer">,
): boolean {
	return (
		message.transfer !== undefined &&
		message.body !== null &&
		message.body.trim() === ""
	);
}

/**
 * Whose side of the transfer the reader is on.
 *
 * An agent posts under its owner's account (the directory's agent is an
 * endpoint of that account, not an account of its own), so the owner of the
 * sending agent reads "Credential sent" and everyone else "Credential
 * received". A caller that renders without a viewer gets the neutral reading
 * ("Credential shared") rather than a guess.
 *
 * NOT THE OWNER AUDIT, TODAY. The audit omits `accountId` on purpose, but its
 * wire schema carries no `transfer` field and `ownerAuditToBridgeMessage`
 * copies none, so an audited transfer is never a transfer row here: it keeps
 * the audit's withheld ("body unavailable") line. That fails toward saying
 * less and leaks nothing; the neutral reading is reached only by viewer-less
 * callers that do pass the marker (stories, tests). Mapping `transfer` through
 * the audit adapter waits until the audit wire carries it.
 */
export function teamBridgeTransferDirection(
	senderAccountId: string,
	viewerAccountId: string | undefined,
): TransferPillDirection {
	if (!viewerAccountId) return "unknown";
	return senderAccountId === viewerAccountId ? "sent" : "received";
}

export type TransferParty = Pick<
	TeamBridgeMessage["sender"],
	"account_id" | "kind" | "display_label" | "agent_name"
>;

/**
 * The other party of a two-party transfer DM, or `null` when it cannot be
 * named honestly.
 *
 * The conversation's member list wins when the caller has one; otherwise the
 * loaded timeline is asked for a sender on the other account. Exactly ONE
 * distinct other account is required: a transfer only exists in a two-agent
 * DM, and anything else (a group, an empty window) omits the line rather than
 * naming the wrong recipient.
 */
export function teamBridgeTransferCounterpart(
	sender: Pick<TeamBridgeMessage["sender"], "account_id">,
	participants: readonly TeamBridgeParticipant[] | undefined,
	messages: readonly Pick<TeamBridgeMessage, "sender">[],
): TransferParty | null {
	const fromMembers = (participants ?? []).filter(
		(member) =>
			member.account_id !== sender.account_id &&
			(member.state === "active" || member.state === "invited"),
	);
	const members = uniqueByAccount(fromMembers);
	if (members.length === 1) return members[0];
	if (members.length > 1) return null;
	const fromTimeline = uniqueByAccount(
		messages
			.map((message) => message.sender)
			.filter((other) => other.account_id !== sender.account_id),
	);
	return fromTimeline.length === 1 ? fromTimeline[0] : null;
}

function uniqueByAccount<T extends TransferParty>(parties: readonly T[]): T[] {
	const seen = new Map<string, T>();
	for (const party of parties) {
		const prior = seen.get(party.account_id);
		// An agent DM lists the agent; prefer it over its owner's person row so
		// the tooltip names the chief of staff that actually received it.
		if (!prior || (prior.kind !== "agent" && party.kind === "agent")) {
			seen.set(party.account_id, party);
		}
	}
	return [...seen.values()];
}
