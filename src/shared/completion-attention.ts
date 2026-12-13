import type { CompletionAttention } from "./desktop-session-contract";

/** The rail and native badge keep their broader completion level. Neither
 * ordinary sidebar marks nor their count contribute to the app icon. */
export type UnreadCompletionKind = "complete" | "error" | "interrupted";

export interface CompletionAttentionRow {
	attention?: { unseen: boolean; completion_token: string | null } | null;
	status?: { code: string } | null;
}

export function unreadCompletionKind(
	row: CompletionAttentionRow,
): UnreadCompletionKind | null {
	if (row.attention?.unseen !== true) return null;
	const code = row.status?.code;
	return code === "complete" || code === "error" || code === "interrupted"
		? code
		: null;
}

/** A sidebar read needs a named reply to the person. Legacy completion
 * watermarks cannot distinguish a reply from a background wake. */
export function sidebarReadToken(
	attention?: CompletionAttention,
): string | undefined {
	const reply = attention?.human_unread;
	if (attention?.unseen !== true || !reply) return;
	const token = reply.completion_token;
	return typeof token === "string" && token.length > 0 ? token : undefined;
}

export function sidebarUnreadKind(row: {
	attention?: CompletionAttention;
}): UnreadCompletionKind | null {
	return sidebarReadToken(row.attention)
		? (row.attention?.human_unread?.kind ?? null)
		: null;
}

/** Keep legacy and latest-head receipts byte-for-byte unchanged. Only
 * the reader of a retained reply can opt into the older-token exception. */
export function retainedReceipt(attention?: CompletionAttention): {
	human?: true;
} {
	return attention?.human_unread &&
		attention.human_unread.completion_token !== attention.completion_token
		? { human: true }
		: {};
}

/** The Aida rail pill, shared with app-main: ordinary session unread marks
 * are not rail pills and must not silently inflate the app-icon number. */
export function aidaMissedMessages(
	rows: (CompletionAttentionRow & { session_id: string })[],
	sessionId: string | null | undefined,
): number {
	return sessionId
		? rows.filter(
				(row) => row.session_id === sessionId && isUnreadAckableCompletion(row),
			).length
		: 0;
}

export function isUnreadAckableCompletion(
	row: CompletionAttentionRow,
): boolean {
	if (unreadCompletionKind(row) === null) return false;
	const token = row.attention?.completion_token;
	return typeof token === "string" && token.length > 0;
}
