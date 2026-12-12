import type { CompletionAttention } from "./desktop-session-contract";

/** Shared by the sidebar receipt set and the native app projection. A stored
 * unseen watermark alone is not an ackable completion: a running/gated status
 * takes precedence and a missing token cannot name a read. App-icon counts
 * equal the rail pills: the whole-feed isUnreadAckableCompletion set
 * deliberately does NOT reach the badge. Only the visible Aida rail subset
 * contributes a completion number; ordinary session marks are not rail pills.
 */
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

/** Narrow only the sidebar. The rail and native badge keep their shipped
 * level and counts. Older owners do not separate the two heads. */
export function sidebarUnreadKind(row: {
	attention?: CompletionAttention;
	status?: { code: string } | null;
}): UnreadCompletionKind | null {
	const attention = row.attention;
	if (attention?.human_unread === undefined) return unreadCompletionKind(row);
	return attention.unseen ? (attention.human_unread?.kind ?? null) : null;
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

export function sidebarReadToken(attention?: CompletionAttention) {
	return attention?.human_unread === undefined
		? attention?.completion_token
		: attention.human_unread?.completion_token;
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
