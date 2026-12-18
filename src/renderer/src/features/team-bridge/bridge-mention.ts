export type BridgeMention = {
	conversationId: string;
	rootId?: string;
	replyId?: string;
};

// Match core's opaque ids, not URL.host: URL normalization could turn a
// different spelling (case, escapes, dot segments) into a real destination.
// The account and organization are deliberately NOT link parameters.
const MENTION =
	/^bridge:\/\/(bcv_[0-9a-z]{8,64})(?:\/(bcmsg_[0-9a-z]{1,64})(?:\/(bcmsg_[0-9a-z]{1,64}))?)?$/;

const SCHEME = /^\s*bridge:/i;
export function isBridgeScheme(href: string): boolean {
	return SCHEME.test(href);
}

export function parseBridgeHref(href: string): BridgeMention | null {
	const match = MENTION.exec(href);
	if (!match) return null;
	const [, conversationId, rootId, replyId] = match;
	if (replyId && replyId === rootId) return null;
	return { conversationId, rootId, replyId };
}
