/**
 * Team Bridge human message edit: the rules, with no React.
 *
 * WHO MAY EDIT IS THE HUB'S CALL (hub contract §3: the bearer is the stored
 * human sender, no endpoint actor). Everything here only decides whether this
 * client OFFERS the action, so a refusal is the exception rather than the
 * first thing a person meets. Both gates are required and both fail closed:
 * the daemon must advertise `team_bridge_message_edit` (the route exists) and
 * the hub's `status.message_edit` block must read as on (the hub will take it).
 * Agents never reach any of this: the Team Bridge tool has no edit op and the
 * route needs the desktop bearer.
 */
import { t } from "@shared/i18n";
import type { TeamBridgeMessage } from "../../../../shared/team-bridge-contract";
import { teamBridgeSenderPresentation } from "./team-bridge-model";

export type TeamBridgeMessageEditCapability = {
	version: 1;
	enabled: true;
	window_seconds: number;
};

/**
 * The hub's `message_edit` block, or `null` when this hub cannot edit.
 *
 * READ STRICTLY, as core reads it (hub §9): `version` must be the integer 1
 * (a boolean `true` is not 1), `enabled` the literal `true` (not `"true"`),
 * and `window_seconds` a positive integer. Anything else, including absence,
 * is off. A looser read would draw an Edit action every save of which the hub
 * refuses, which is the dead end the fail-closed rule forbids.
 */
export function messageEditCapability(
	status: unknown,
): TeamBridgeMessageEditCapability | null {
	const block =
		status && typeof status === "object"
			? (status as { status?: { message_edit?: unknown } | null }).status
					?.message_edit
			: undefined;
	if (!block || typeof block !== "object" || Array.isArray(block)) return null;
	const { version, enabled, window_seconds } = block as Record<string, unknown>;
	if (version !== 1 || enabled !== true) return null;
	if (
		typeof window_seconds !== "number" ||
		!Number.isSafeInteger(window_seconds) ||
		window_seconds <= 0
	)
		return null;
	return { version: 1, enabled: true, window_seconds };
}

/**
 * Whether THIS reader may be offered Edit on `message` right now.
 *
 * Own (`sender.account_id === accountId`), a person's message (an agent's,
 * an app's or an unknown sender's never is: agent messages stay immutable),
 * a server row (an optimistic or failed send has no hub id to edit, and has
 * its own "edit" that puts the words back in the box), a readable body, and
 * still inside the advertised window. The window is the hub's, never a
 * client constant; the hub enforces it again (`edit_window_closed`).
 */
export function canEditTeamBridgeMessage(
	message: TeamBridgeMessage,
	gate: {
		accountId: string | undefined;
		windowSeconds: number;
		nowMs: number;
		local: boolean;
	},
): boolean {
	if (gate.local || !gate.accountId) return false;
	if (message.sender.account_id !== gate.accountId) return false;
	if (teamBridgeSenderPresentation(message) !== "human") return false;
	// Origin too, not only sender kind: an agent post under its owner's account
	// (`origin: "agent"`) or a system line is not something the person typed.
	if (message.origin !== "human") return false;
	if (message.body === null) return false;
	const created = Date.parse(message.created_at);
	if (Number.isNaN(created)) return false;
	return gate.nowMs - created < gate.windowSeconds * 1000;
}

/**
 * The revision an edit must name as `expected_revision`: the one the shown
 * body is from. A message the hub never edited carries no marker and is
 * revision 1 by the contract.
 */
export function teamBridgeEditExpectedRevision(
	message: TeamBridgeMessage,
): number {
	return message.revision ?? message.latest_revision ?? 1;
}

/** Whether the row draws the "(edited)" label. */
export function teamBridgeMessageEdited(message: TeamBridgeMessage): boolean {
	return (
		message.edited === true ||
		(message.revision !== undefined && message.revision > 1)
	);
}

/**
 * What one save names besides the text: the revision the editor opened (or
 * adopted after a conflict it drew) and the attempt's idempotency key. Owned
 * by the editor, never re-derived from the row at save time, because the row
 * may have moved to a revision the person never saw.
 */
export type TeamBridgeMessageEditReceipt = {
	expectedRevision: number;
	clientRef: string;
};

export type TeamBridgeMessageEditFailure =
	| "window_closed"
	| "conflict"
	| "not_permitted"
	| "failed";

/**
 * A refusal a retry of the same text cannot overcome: the window has passed,
 * or the hub says this reader may not edit the message. Save stays disarmed
 * after one until the text changes (design D4, UX U6).
 */
export function teamBridgeEditTerminalFailure(
	failure: TeamBridgeMessageEditFailure,
): boolean {
	return failure === "window_closed" || failure === "not_permitted";
}

/**
 * When Edit must disappear: the instant the hub's window closes for this
 * message, or `null` when the timestamp does not parse (the gate already
 * refuses such a row).
 */
export function teamBridgeEditDeadline(
	message: TeamBridgeMessage,
	windowSeconds: number,
): number | null {
	const created = Date.parse(message.created_at);
	return Number.isNaN(created) ? null : created + windowSeconds * 1000;
}

/**
 * Map a refusal (core relays the hub's code as `DesktopControlError.code`,
 * status as `.status`) to one of the editor's sentences. Codes, never the
 * server's prose; an unknown code reads as the generic line.
 */
export function messageEditFailure(
	error: unknown,
): TeamBridgeMessageEditFailure {
	const candidate = error as { status?: unknown; code?: unknown } | null;
	const code = typeof candidate?.code === "string" ? candidate.code : null;
	if (code === "edit_window_closed") return "window_closed";
	if (code === "edit_conflict") return "conflict";
	if (code === "edit_not_permitted") return "not_permitted";
	return "failed";
}

export function messageEditFailureCopy(
	failure: TeamBridgeMessageEditFailure,
): string {
	switch (failure) {
		case "window_closed":
			return t("ui.teamBridge.messageEdit.error.window_closed");
		case "conflict":
			return t("ui.teamBridge.messageEdit.error.conflict");
		case "not_permitted":
			return t("ui.teamBridge.messageEdit.error.not_permitted");
		default:
			return t("ui.teamBridge.messageEdit.error.failed");
	}
}

/**
 * Whether Save is armed. Unchanged text is never a save (the hub would answer
 * a no-op). Blank text is refused by the hub unless something else carries the
 * message (attachments, files, vault items), so it is only armed then.
 */
export function teamBridgeEditSaveable(
	message: TeamBridgeMessage,
	draft: string,
): boolean {
	if (draft === (message.body ?? "")) return false;
	if (draft.trim() !== "") return true;
	return (
		(message.attachments?.length ?? 0) > 0 ||
		(message.files?.length ?? 0) > 0 ||
		(message.file_count ?? 0) > 0 ||
		(message.vault_items?.length ?? 0) > 0
	);
}
