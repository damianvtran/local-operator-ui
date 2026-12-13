/// <reference lib="es2022.intl" />
// Electron 44 and the renderer both provide Intl.Segmenter; import only its
// standard declarations rather than widening the main project's ES target.
/**
 * The narrow contract between the renderer's Team Bridge watcher and main.
 *
 * WHY A SECOND CONTRACT. `team-bridge-contract.ts` describes the HUB's wire
 * shapes, parsed at the renderer boundary. This module describes the LOCAL IPC
 * payload and its limits: the renderer composes a banner's title and body from
 * conversation metadata it already holds, and main must not trust either
 * string just because a preload sent it.
 *
 * A MESSAGE PREVIEW MAY CROSS THIS CHANNEL, AND NOTHING KEEPS IT. The payload
 * carries a conversation id, a tenant id used to open the right organization,
 * the display strings (sender, place, and a short single-line preview of the
 * newest message the signed-in HUMAN member was entitled to read through the
 * history route), and the sequence number the banner is about. Main hands the
 * strings to the native Notification (retained for its click lifetime); our
 * routing closures keep only IDs, not this preview-bearing request. Nothing
 * here is persisted except that sequence number (`team-bridge-notify-store.ts`),
 * and no field is ever logged. The bridge's no-body-cache rule is about the server and the logs;
 * Notification Center holding the banner the person asked for is the feature.
 *
 * WHY VALIDATE IN A SHARED MODULE. Main is the security boundary, but the
 * renderer and the tests must agree about what a "valid" payload is and what
 * its size limits are. One implementation, imported by both, is what keeps a
 * limit from being enforced on one side only.
 */

/**
 * Longest banner title, in code units.
 *
 * A conversation name is up to 128 characters on the wire and the organization
 * is appended, so this is generous for the composed line while still refusing
 * a payload that would be clipped by the OS anyway.
 */
export const TEAM_BRIDGE_NOTIFY_MAX_TITLE = 320;

/**
 * Longest banner body, in code units.
 *
 * The preview is bounded at 140 CODE POINTS (`team-bridge-banner-format.ts`),
 * and an emoji or CJK-supplementary preview is two code units per point, so
 * this has to cover 280 plus the "N new messages: " lead rather than the 140
 * a Latin preview would need.
 */
export const TEAM_BRIDGE_NOTIFY_MAX_BODY = 360;

/** Longest subtitle: a channel or group name (128) and an organization. */
export const TEAM_BRIDGE_NOTIFY_MAX_SUBTITLE = 320;

/**
 * Sequence numbers are non-negative integers. `Number.isSafeInteger` is what
 * keeps a fractional or `Infinity` seq from becoming a dedupe key that can
 * never match a real sequence.
 */
const MAX_SEQ = Number.MAX_SAFE_INTEGER;

/** An id safe to put on the channel, in a URL query, and in a file key. */
const SAFE_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const AVATAR_HASH = /^[0-9a-f]{16}$/;
/** Core's endpoint-relay id grammar (`_ENDPOINT_ID`); the hub mints `bep_<hex>`. */
const ENDPOINT_ID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * One unsafe-character policy for every banner line, at BOTH ends of IPC.
 * C1 and bidi marks matter as much as newlines: a sender name can otherwise
 * reorder its own title or impersonate the place line. Angle brackets are not
 * markup on the native surface, but refusing them keeps future HTML consumers
 * from inheriting markup-shaped text. ZWJ/variation selectors stay: they are
 * necessary parts of emoji, not directional controls.
 */
function unsafeBannerCharacter(character: string): boolean {
	const code = character.codePointAt(0) ?? 0;
	return (
		character === "<" ||
		character === ">" ||
		code < 0x20 ||
		(code >= 0x7f && code <= 0x9f) ||
		code === 0x061c ||
		code === 0x200e ||
		code === 0x200f ||
		(code >= 0x202a && code <= 0x202e) ||
		(code >= 0x2066 && code <= 0x2069) ||
		code === 0x2028 ||
		code === 0x2029
	);
}

function hasUnsafeText(value: string): boolean {
	return Array.from(value).some(unsafeBannerCharacter);
}

const BANNER_WHITESPACE = /\s+/g;
const bannerSegments = new Intl.Segmenter(undefined, {
	granularity: "grapheme",
});

/**
 * Keep whole graphemes within a payload budget. The preview's budget counts
 * code points; IPC limits count UTF-16 code units. Neither may split a flag,
 * ZWJ family or combining accent, even if that leaves a little unused space.
 * The ellipsis is in addition to the content budget, as on the original preview.
 */
export function truncateTeamBridgeText(
	text: string,
	max: number,
	measure: "points" | "units" = "points",
): string {
	let used = 0;
	let result = "";
	for (const { segment } of bannerSegments.segment(text)) {
		const size =
			measure === "points" ? Array.from(segment).length : segment.length;
		if (used + size > max) return `${result.trimEnd()}…`;
		result += segment;
		used += size;
	}
	return result;
}

/**
 * Sanitise, rather than lose, an otherwise useful banner for a hostile label.
 * All title/place/body inputs use this before IPC; main still refuses the same
 * unsafe set as a strict backstop. Comparisons retain their meaning using
 * guillemets, and controls become spaces so adjacent words cannot run together.
 * `maxUnits` INCLUDES the ellipsis and matches the shared parser's wire limit.
 */
export function safeTeamBridgeBannerText(
	value: string,
	maxUnits: number,
): string {
	let safe = "";
	for (const character of value) {
		if (character === "<") safe += "‹";
		else if (character === ">") safe += "›";
		else safe += unsafeBannerCharacter(character) ? " " : character;
	}
	const line = safe.replace(BANNER_WHITESPACE, " ").trim();
	return line.length <= maxUnits
		? line
		: truncateTeamBridgeText(line, Math.max(0, maxUnits - 1), "units");
}

/** Captured from the credential-write journal, never inferred from a banner.
 * Epochs are document-local; main revokes the document on navigation/destruction. */
export type TeamBridgeNotifyAuthority = {
	accountId?: string;
	epoch: number;
	/** Credential refresh is unresolved, not a completed sign-out. */
	settling?: boolean;
};
export type TeamBridgeNotifyOwner = TeamBridgeNotifyAuthority & {
	accountId: string;
};

export function parseTeamBridgeNotifyAuthority(
	value: unknown,
): TeamBridgeNotifyAuthority | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const input = value as Record<string, unknown>;
	if (
		typeof input.epoch !== "number" ||
		!Number.isSafeInteger(input.epoch) ||
		input.epoch < 0
	)
		return null;
	if (input.accountId !== undefined && cleanId(input.accountId) === null)
		return null;
	if (input.settling !== undefined && typeof input.settling !== "boolean")
		return null;
	return {
		epoch: input.epoch,
		...(input.settling === undefined ? {} : { settling: input.settling }),
		...(input.accountId === undefined
			? {}
			: { accountId: input.accountId as string }),
	};
}

/** Missing/legacy owners fail closed, including at the renderer's last route boundary. */
export function teamBridgeNotifyOwnerMatches(
	owner: unknown,
	current: TeamBridgeNotifyAuthority | null,
): boolean {
	const parsed = parseTeamBridgeNotifyAuthority(owner);
	return Boolean(
		parsed?.accountId &&
			current?.accountId === parsed.accountId &&
			current.epoch === parsed.epoch,
	);
}

/** Identity is directory-derived, never an LLM notify argument. For an agent,
 * account_id/display_name name its HUMAN OWNER, not the recipient in owner.
 * Unknown versions/kinds degrade to today's title/icon without losing delivery.
 * `avatar` is a PERSON's photo only: a `person_agent` never carries one, because
 * the owner's face on an agent banner was the 2026-10-30 production defect
 * (core draws the agent glyph instead; see `src/shared/identity-avatar.ts`).
 * `endpoint_avatar` is the reverse: an AGENT's own published picture, keyed by
 * its endpoint, accepted only on a `person_agent` and never on a person. Two
 * fields rather than one tagged union so no older parser can read an
 * endpoint picture as an account one. */
export type TeamBridgeNotificationSender = {
	v: 1;
	kind: "person" | "person_agent";
	account_id: string;
	display_name: string;
	agent_name?: string;
	avatar?: { account_id: string; hash: string };
	endpoint_avatar?: { endpoint_id: string; hash: string };
};

export function parseTeamBridgeNotificationSender(
	value: unknown,
): TeamBridgeNotificationSender | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return;
	const input = value as Record<string, unknown>;
	if (
		input.v !== 1 ||
		(input.kind !== "person" && input.kind !== "person_agent")
	)
		return;
	const accountId = cleanId(input.account_id);
	const displayName = cleanText(
		input.display_name,
		TEAM_BRIDGE_NOTIFY_MAX_TITLE,
	);
	const agentName = cleanText(input.agent_name, TEAM_BRIDGE_NOTIFY_MAX_TITLE);
	if (
		!accountId ||
		!displayName ||
		(input.kind === "person_agent" && !agentName)
	)
		return;
	const ref = input.avatar as Record<string, unknown> | undefined;
	// Bad OPTIONAL photo metadata must not suppress the valid message or name.
	const avatar =
		// Dropped, not trusted, for an agent: the parser is the shared gate both
		// the renderer and main pass through, so no producer can reintroduce it.
		input.kind === "person" &&
		ref &&
		typeof ref === "object" &&
		ref.account_id === accountId &&
		typeof ref.hash === "string" &&
		AVATAR_HASH.test(ref.hash)
			? { account_id: accountId, hash: ref.hash }
			: undefined;
	const own = input.endpoint_avatar as Record<string, unknown> | undefined;
	// The agent's OWN picture: endpoint shape only, person_agent only. Bad
	// optional metadata drops the picture, never the banner.
	const endpointAvatar =
		input.kind === "person_agent" &&
		own &&
		typeof own === "object" &&
		typeof own.endpoint_id === "string" &&
		ENDPOINT_ID.test(own.endpoint_id) &&
		typeof own.hash === "string" &&
		AVATAR_HASH.test(own.hash)
			? { endpoint_id: own.endpoint_id, hash: own.hash }
			: undefined;
	return {
		v: 1,
		kind: input.kind,
		account_id: accountId,
		display_name: displayName,
		...(input.kind === "person_agent"
			? { agent_name: agentName as string }
			: {}),
		...(avatar ? { avatar } : {}),
		...(endpointAvatar ? { endpoint_avatar: endpointAvatar } : {}),
	};
}

/** The only banner state needed to reconcile reads. Never include preview,
 * sender, or click data in the renderer's inventory of native items. */
export type TeamBridgeReadTarget = {
	tenantId: string;
	conversationId: string;
	seq: number;
	threadId?: string;
	/** An exact older seq absent from history could be a reply in any thread. */
	unknownThread?: true;
};

export type TeamBridgeReadReceipt = TeamBridgeReadTarget & {
	owner: TeamBridgeNotifyOwner;
};

export type TeamBridgeNotifyRequest = {
	owner: TeamBridgeNotifyOwner;
	conversationId: string;
	tenantId: string;
	unknownThread?: true;
	/** Additive sender v1; absence keeps the legacy app icon. */
	sender?: TeamBridgeNotificationSender;
	title: string;
	body: string;
	seq: number;
	/**
	 * Where the message was posted ("#general · Minerva"). ADDITIVE and optional:
	 * a renderer that predates it sends none and the banner keeps two lines.
	 * macOS renders it as the native subtitle; elsewhere main folds it into the
	 * body, because Electron documents `subtitle` as macOS-only.
	 */
	subtitle?: string;
	/**
	 * THE THREAD HOOK. A banner about a reply names its thread root so the click
	 * can open the thread lane. Carried through to the click target untouched;
	 * nothing sends it until the thread lane lands.
	 */
	threadId?: string;
	/**
	 * THE MESSAGE THE BANNER IS ABOUT. Sent only once the renderer has written
	 * that message into the timeline's (or thread's) query cache, so a click can
	 * land on it in the first frame instead of on a stale page that fills in
	 * seconds later. Optional and additive: a banner that degraded to metadata
	 * (the history read failed) carries none, and the click still opens the
	 * conversation. Validated with the same id vocabulary as every other id.
	 */
	messageId?: string;
	/**
	 * The renderer is showing THIS conversation right now. Main still owns
	 * quiet (only it knows real focus); this tells it that a focused window is
	 * on this conversation, so quiet applies. A banner for a DIFFERENT
	 * conversation is allowed through even while the window is focused, which
	 * is Slack's rule: a person reading #general still hears about a DM.
	 */
	viewing?: boolean;
};

/** Stale-click feedback carries no departing account or conversation IDs. */
export type TeamBridgeOpenResult = TeamBridgeOpenTarget | { unavailable: true };

/** What a click names: the organization and the conversation to open. */
export type TeamBridgeOpenTarget = {
	owner: TeamBridgeNotifyOwner;
	conversationId: string;
	tenantId: string;
	/** See `TeamBridgeNotifyRequest.threadId`. Absent unless one was sent. */
	threadId?: string;
	/** See `TeamBridgeNotifyRequest.messageId`. Absent unless one was sent. */
	messageId?: string;
};

function cleanId(value: unknown): string | null {
	return typeof value === "string" && SAFE_ID.test(value) ? value : null;
}

/** The same id vocabulary the notify payload accepts, for IPC envelopes that
 * carry an id outside a full request (the roster sync's `tenantId`). */
export function isTeamBridgeNotifyId(value: unknown): value is string {
	return cleanId(value) !== null;
}

function cleanText(value: unknown, max: number): string | null {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	if (trimmed.length === 0 || trimmed.length > max) return null;
	if (hasUnsafeText(value)) return null;
	return trimmed;
}

/**
 * Parse a `team-bridge:notify` payload, or `null` when it must be refused.
 *
 * Deliberately total and silent: a malformed payload is a bad request, not a
 * state to repair, and the caller's answer is the same for every reason.
 */
export function parseTeamBridgeNotifyRequest(
	value: unknown,
): TeamBridgeNotifyRequest | null {
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		return null;
	}
	const input = value as Record<string, unknown>;
	const owner = parseTeamBridgeNotifyAuthority(input.owner);
	const conversationId = cleanId(input.conversationId);
	const tenantId = cleanId(input.tenantId);
	const title = cleanText(input.title, TEAM_BRIDGE_NOTIFY_MAX_TITLE);
	const body = cleanText(input.body, TEAM_BRIDGE_NOTIFY_MAX_BODY);
	const seq = input.seq;
	const sender = parseTeamBridgeNotificationSender(input.sender);
	/*
	 * The additive fields are refused WHOLE when present and malformed, the
	 * same rule as the required ones: a subtitle that failed the text check is
	 * a caller bug, and silently dropping it would hide that bug behind a
	 * banner that looks almost right.
	 */
	const subtitle =
		input.subtitle === undefined
			? undefined
			: cleanText(input.subtitle, TEAM_BRIDGE_NOTIFY_MAX_SUBTITLE);
	const threadId =
		input.threadId === undefined ? undefined : cleanId(input.threadId);
	const messageId =
		input.messageId === undefined ? undefined : cleanId(input.messageId);
	const viewing = input.viewing;
	if (
		subtitle === null ||
		threadId === null ||
		(input.unknownThread !== undefined && input.unknownThread !== true) ||
		messageId === null ||
		(viewing !== undefined && typeof viewing !== "boolean")
	) {
		return null;
	}
	if (
		!owner?.accountId ||
		conversationId === null ||
		tenantId === null ||
		title === null ||
		body === null ||
		typeof seq !== "number" ||
		!Number.isSafeInteger(seq) ||
		seq < 0 ||
		seq > MAX_SEQ
	) {
		return null;
	}
	return {
		owner: { accountId: owner.accountId, epoch: owner.epoch },
		conversationId,
		tenantId,
		title,
		body,
		seq,
		...(sender ? { sender } : {}),
		...(subtitle === undefined ? {} : { subtitle }),
		...(threadId === undefined ? {} : { threadId }),
		...(input.unknownThread === true ? { unknownThread: true as const } : {}),
		...(messageId === undefined ? {} : { messageId }),
		...(viewing === undefined ? {} : { viewing }),
	};
}

/**
 * Threads ship only with the owner-guarded runtime contract. local-operator
 * PR #3149 publishes `team_bridge_threads` and requires the captured account
 * and target tenant on every thread read and reply; the desktop contract now
 * satisfies those guards, including the schema-level threaded-send refusal.
 *
 * THE CONSTANT STILL LIVES HERE because it guards BOTH sides of the
 * notification path: main parks a banner's click target (including a thread
 * root) and the renderer turns it back into a route. The capability must still
 * answer exactly `enabled`; unknown, below-version and unpaired states fail
 * closed. The old receipt-less paths must not be reintroduced when this build
 * constant is changed again.
 */
export const TEAM_BRIDGE_THREADS_SHIPPED_IN_THIS_BUILD = true;

/**
 * Reactions ship with the same deliberate build-and-capability gate.
 * local-operator PR #3149 publishes `team_bridge_reactions` and requires the
 * captured account and target tenant in the PUT body or DELETE query; the
 * desktop contract now supplies both before dispatch.
 *
 * The capability appearing alone is not clearance: `teamBridgeReactionsAvailable`
 * still returns the surface only for an exact `enabled` answer, and every other
 * capability state remains hidden.
 */
export const TEAM_BRIDGE_REACTIONS_SHIPPED_IN_THIS_BUILD = true;

/**
 * The in-app path a click lands on.
 *
 * A query parameter rather than a new global store: the page already owns its
 * selected conversation as local state, and the router is the app's existing
 * way of naming a destination. The parameters are consumed once and cleared,
 * so a later refetch cannot yank the reader back to a conversation they moved
 * away from.
 *
 * NO THREAD PARAMETER WHILE THE HOLD IS ON. The click still lands on the
 * conversation, which is the notification's other half; the thread lane is not
 * routable in this build, and a parameter the page would have to ignore is a
 * navigable target one refactor away from mounting the held pane.
 */
export function teamBridgeOpenPath(target: TeamBridgeOpenTarget): string {
	const query = new URLSearchParams({
		tenant: target.tenantId,
		conversation: target.conversationId,
		...(TEAM_BRIDGE_THREADS_SHIPPED_IN_THIS_BUILD && target.threadId
			? { thread: target.threadId }
			: {}),
		// The page scrolls to and briefly marks this row, then clears the param.
		...(target.messageId ? { message: target.messageId } : {}),
	});
	return `/team-bridge?${query.toString()}`;
}
