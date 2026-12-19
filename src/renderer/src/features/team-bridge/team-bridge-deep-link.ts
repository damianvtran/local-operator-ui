import { TEAM_BRIDGE_THREADS_SHIPPED_IN_THIS_BUILD } from "../../../../shared/team-bridge-notify";
import type { TeamBridgeTarget } from "./team-bridge-model";
import { TEAM_BRIDGE_PATH } from "./team-bridge-nav";

/**
 * The Team Bridge page's deep-link address: which organization, and which rail
 * row, a `/team-bridge?...` URL opens on.
 *
 * WHY THIS MODULE EXISTS. A notification click already opens a conversation
 * through `?tenant=&conversation=` (`teamBridgeOpenPath`, `src/shared`, built
 * there because main composes it too). The command palette (operator,
 * 2026-11-04: "hop into team bridge by searching for the channel, team member,
 * agent, DM, group") needs the same door for the two rail rows a conversation
 * id cannot name: a PERSON and a CHIEF OF STAFF. Those rows are targets, not
 * conversations - the rail selects the person and the pane shows their DM if one
 * exists, or an empty draft addressed to them if not (`TeamBridgeTarget`), and a
 * conversation is created only by the first send. Encoding them as a
 * conversation id would force a create on click, which is exactly what the rail
 * stopped doing (operator review, 2026-10-21).
 *
 * ONE PARSER, ONE BUILDER. The page reads the address only through
 * `teamBridgeTargetFromSearch`, and the palette writes it only through
 * `teamBridgeTargetPath`, so the two cannot drift into two spellings. The
 * conversation form is byte-compatible with `teamBridgeOpenPath` (same keys,
 * same order), so a notification link and a palette link to one conversation
 * are the same URL.
 *
 * EXACTLY ONE ROW PARAMETER. A URL carrying two (`conversation` and `person`)
 * names no single row; it parses to null rather than guessing which one wins,
 * and so does any row parameter without its `tenant` - a person or conversation
 * belongs to exactly one organization, and the page composes against that
 * organization.
 */
export const TEAM_BRIDGE_ROW_PARAMS = [
	"conversation",
	"person",
	"chief",
] as const;

export type TeamBridgeLinkTarget = Extract<
	TeamBridgeTarget,
	{ type: "conversation" | "person" | "chief" }
>;

export type TeamBridgeLink = {
	tenantId: string;
	target: TeamBridgeLinkTarget;
};

export type TeamBridgeAuditTarget = {
	tenantId: string;
	conversationId: string;
	threadId?: string;
	messageId?: string;
};

export function teamBridgeTargetFromSearch(
	params: URLSearchParams,
): TeamBridgeLink | null {
	const tenantId = params.get("tenant");
	if (!tenantId) return null;
	// Owner Audit links are mutually exclusive with human member targets so an
	// ambiguous URL never opens a member pane on top of an audit address.
	if (params.get("audit")) return null;
	const present = TEAM_BRIDGE_ROW_PARAMS.filter((key) => params.get(key));
	if (present.length !== 1) return null;
	const [key] = present;
	const value = params.get(key) as string;
	return {
		tenantId,
		target:
			key === "conversation"
				? { type: "conversation", id: value }
				: { type: key, accountId: value },
	};
}

/**
 * Owner Audit deep-link parser (`?tenant=<tenantId>&audit=<conversationId>[&thread=…][&message=…]`).
 * Kept separate from `TeamBridgeTarget` so an audited conversation never enters
 * member selection state or advances human read cursors.
 */
export function teamBridgeAuditTargetFromSearch(
	params: URLSearchParams,
): TeamBridgeAuditTarget | null {
	const tenantId = params.get("tenant");
	const conversationId = params.get("audit");
	if (!tenantId || !conversationId) return null;
	if (TEAM_BRIDGE_ROW_PARAMS.some((key) => params.get(key))) return null;
	const threadId = TEAM_BRIDGE_THREADS_SHIPPED_IN_THIS_BUILD
		? params.get("thread") || undefined
		: undefined;
	const messageId = params.get("message") || undefined;
	return {
		tenantId,
		conversationId,
		...(threadId ? { threadId } : {}),
		...(messageId ? { messageId } : {}),
	};
}

export function teamBridgeAuditOpenPath(target: TeamBridgeAuditTarget): string {
	const query = new URLSearchParams({
		tenant: target.tenantId,
		audit: target.conversationId,
		...(TEAM_BRIDGE_THREADS_SHIPPED_IN_THIS_BUILD && target.threadId
			? { thread: target.threadId }
			: {}),
		...(target.messageId ? { message: target.messageId } : {}),
	});
	return `${TEAM_BRIDGE_PATH}?${query.toString()}`;
}

export function teamBridgeTargetPath(link: TeamBridgeLink): string {
	const { target } = link;
	const query = new URLSearchParams({ tenant: link.tenantId });
	if (target.type === "conversation") query.set("conversation", target.id);
	else query.set(target.type, target.accountId);
	return `${TEAM_BRIDGE_PATH}?${query.toString()}`;
}

/**
 * The history shape of opening a Team Bridge address from wherever the window
 * is: PUSH from another route, so Back returns there; REPLACE when already on
 * Team Bridge, so the column's Back still leaves in one press (one entry per
 * visit, #1660's invariant `team-bridge-leave.ts` relies on). The same rule
 * `use-team-bridge-notification-open.ts` applies to a notification click; a
 * function of its own so the palette's pick is testable without a router
 * (agent review round 1, m2 on #1673). `onBridge` is read by the caller from
 * the live hash at the moment of the pick (`onTeamBridgeRoute`).
 */
export function teamBridgeNavigation(
	path: string,
	onBridge: boolean,
): [path: string, options: { replace: true } | undefined] {
	return [path, onBridge ? { replace: true } : undefined];
}
