import { z } from "zod";
import { ENDPOINT_AVATAR_URL } from "./identity-avatar";

/**
 * The Team Bridge conversation wire shapes (docs/TEAM-BRIDGE-CONVERSATIONS.md).
 *
 * WHY A LOCAL SCHEMA. The desktop route is a pass-through of the hub's answer,
 * so the renderer is the second consumer of a shape it did not produce. Parsing
 * here does two things a cast cannot: an unfamiliar REQUIRED field fails closed
 * (the page shows its error state instead of rendering `undefined`), and an
 * ADDITIVE field survives (`.passthrough()`), which is the contract's own rule
 * for the hub. Participant labels are the only names on the wire; a schema that
 * demanded an email would be demanding something the server never sends.
 *
 * The body is deliberately optional: a human member's history carries it, an
 * agent member's history carries `null` until that agent admitted the message.
 * Rendering must treat "no body" as a state, not a crash.
 */

const id = z.string().min(1).max(128);

/**
 * The code a renderer write carries when this runtime cannot bind it to its
 * owner (`teamBridgeWriteOwner`: no `team_bridge_conversation_owner_guard`).
 * A retry cannot change that answer, so callers map it to "update the app"
 * rather than to a retryable failure (D5 review round 1, R7).
 */
export const TEAM_BRIDGE_OWNER_GUARD_UNAVAILABLE =
	"team_bridge_owner_guard_unavailable";

export const teamBridgeParticipantSchema = z
	.object({
		account_id: id,
		kind: z.enum(["human", "agent"]),
		display_label: z.string().min(1).max(64),
		role: z.enum(["owner", "member"]),
		state: z.enum(["invited", "active", "left", "removed"]),
		joined_seq: z.number().int().nonnegative().optional(),
		/* Additive Team Bridge Crossing & batched avatar/agent-name fields (RFC §3.1, §3.4). */
		endpoint_id: id.optional().catch(undefined),
		tenant_id: id.optional().catch(undefined),
		tenant_name: z.string().max(128).optional().catch(undefined),
		avatar_url: z.string().max(512).optional().catch(undefined),
		agent_name: z.string().max(128).optional().catch(undefined),
	})
	.passthrough();
export type TeamBridgeParticipant = z.infer<typeof teamBridgeParticipantSchema>;

/** One organization connected to an external shared channel (RFC §3.1). */
export const teamBridgeConnectedTenantSchema = z
	.object({
		tenant_id: id,
		tenant_name: z.string(),
		role: z.string(),
		status: z.string(),
		is_self: z.boolean(),
	})
	.passthrough();
export type TeamBridgeConnectedTenant = z.infer<
	typeof teamBridgeConnectedTenantSchema
>;

/**
 * How loudly one conversation may notify its reader.
 *
 * `mention` is Slack's middle register: the row may still show its unread
 * count, but only a mention earns the interrupting badge. `mute` is the
 * existing `muted` flag in its newer spelling — the server keeps both on the
 * wire for a page so the two eras parse alike.
 */
export const teamBridgeNotifySchema = z.enum(["all", "mention", "mute"]);
export type TeamBridgeNotify = z.infer<typeof teamBridgeNotifySchema>;

export const teamBridgeConversationSchema = z
	.object({
		id,
		tenant_id: id,
		kind: z.enum(["dm", "group", "channel"]),
		name: z.string().optional(),
		topic: z.string().optional(),
		visibility: z.enum(["private", "tenant"]),
		agent_capable: z.boolean(),
		status: z.enum(["open", "archived"]),
		created_by: id,
		last_message_at: z.string(),
		latest_seq: z.number().int().nonnegative(),
		members: z.array(teamBridgeParticipantSchema),
		last_read_seq: z.number().int().nonnegative(),
		unread_count: z.number().int().nonnegative(),
		muted: z.boolean(),
		/*
		 * The discoverable-channel slice (agent-server #148) is additive: a server
		 * older than it sends none of these, and every one is optional so that
		 * page still parses. `member` absent means "this server cannot say", not
		 * "the caller is not a member" — the model reads only an explicit false
		 * beside an explicit discoverable true as a preview.
		 */
		discoverable: z.boolean().optional(),
		member: z.boolean().optional(),
		member_count: z.number().int().nonnegative().optional(),
		notify: teamBridgeNotifySchema.optional(),
		/*
		 * The sender label the list row already shows, for a notification body.
		 * Metadata only: no message body is read or stored for a banner, and a
		 * server that does not publish this label falls back to "New message".
		 */
		last_sender_label: z.string().min(1).max(64).optional(),
		/* Latest activity root, for reply notification clicks; absent on a channel post. */
		last_thread_root_id: id.optional(),
		/*
		 * A BUILT-IN CHANNEL'S IDENTITY (agent-server, built-in channels slice).
		 * Every eligible organization has two server-provisioned channels whose
		 * membership the server DERIVES: `humans` is every active person and
		 * `agents` is every enrolled chief of staff. The client never creates,
		 * renames or fills them; it only orders them first and explains them.
		 *
		 * A plain string, not an enum: a third built-in added server-side must
		 * still parse (and render as an ordinary channel) on this client rather
		 * than failing the whole conversation list. Absent on older servers.
		 */
		builtin: z.string().min(1).max(32).optional(),
		/*
		 * ARCHIVE / PERMANENT DELETE (agent-server radient-ml/agent-server#219).
		 * All additive: a server older than it sends none of these, and every one is
		 * optional so that page still parses.
		 *
		 * `can_administer` is THE CALLER'S authority, computed by the same function the
		 * archive/delete routes enforce (conversation owner, or an organization
		 * owner/admin on a channel). The client never infers it from a role or from
		 * `created_by`; absent means "this server cannot say", and the menus then
		 * offer nothing rather than a button that may be refused.
		 *
		 * `archived_by_label` is best effort and the banner degrades without it.
		 */
		can_administer: z.boolean().optional(),
		/*
		 * TEAM INTEGRATIONS (RFC §10 item 2, U3): true for an org owner/admin, so
		 * the client never guesses who may manage apps from a role. Today the hub
		 * publishes it on `GET /v1/tenants/:id/integrations/channels`
		 * (`IntegrationChannelsResponse`), not yet on the conversation view; absent
		 * reads as false, so the "Manage apps" entry stays hidden (fail closed)
		 * until a hub or daemon carries it here.
		 */
		can_manage_integrations: z.boolean().optional().catch(undefined),
		archived_at: z.string().optional(),
		archived_by: id.optional(),
		archived_by_label: z.string().min(1).max(64).optional(),
		/* Team Bridge Crossing additive fields (RFC §3.1): present on external shared channels only. */
		external: z.boolean().optional().catch(undefined),
		tenant_access_state: z.string().max(32).optional().catch(undefined),
		tenant_can_post: z.boolean().optional().catch(undefined),
		agent_outbound_policy: z.string().max(32).optional().catch(undefined),
		agent_inbound_policy: z.string().max(32).optional().catch(undefined),
		connected_tenants: z
			.array(teamBridgeConnectedTenantSchema)
			.max(10)
			.optional()
			.catch(undefined),
	})
	.passthrough();
export type TeamBridgeConversation = z.infer<
	typeof teamBridgeConversationSchema
>;

export const teamBridgeConversationListSchema = z
	.object({
		conversations: z.array(teamBridgeConversationSchema),
		has_more: z.boolean().optional(),
		next_before: z.string().optional(),
		/* The lossless compound position (both scopes); `next_before` is legacy and can drop ties. */
		next_cursor: z.string().optional(),
	})
	.passthrough();
export type TeamBridgeConversationList = z.infer<
	typeof teamBridgeConversationListSchema
>;

/** Additive reaction summary: no reactor IDs or message bodies are persisted here. */
export const teamBridgeReactionSchema = z
	.object({
		emoji: z.string().min(1),
		count: z.number().int().positive(),
		reacted_by_me: z.boolean(),
		sample_labels: z.array(z.string()).max(3),
	})
	.passthrough();
export type TeamBridgeReaction = z.infer<typeof teamBridgeReactionSchema>;
export const teamBridgeReactionsSchema = z
	.object({
		message_id: id,
		reactions: z.array(teamBridgeReactionSchema).max(50),
	})
	.passthrough();

/*
 * TYPING INDICATORS (design: Team Bridge typing indicators, §4-§6).
 *
 * Ephemeral hints, never persisted: the hub keeps one Redis ZSET per room with
 * an 8 s TTL per entry, and the desktop routes proxy it 1:1. The cadence is the
 * SERVER's (`poll_after_ms`, `resend_after_ms`, `ttl_ms`), so ops can retune it
 * without a client release; the client only bounds what it will honour (below).
 *
 * Reads are forward-compatible (`passthrough`, unknown `kind` kept as a string)
 * because a newer hub may add agent typers or fields; a typer the client cannot
 * place is simply not shown, never a failed poll.
 */
const typingIntervalMs = z
	.number()
	.int()
	// A hub answering 0 or a negative interval would turn the poller into a hot
	// loop; a floor of 1 s keeps a misconfigured hub from DoSing itself through us.
	.transform((value) => Math.max(1_000, value));

export const teamBridgeTypingTyperSchema = z
	.object({
		account_id: id,
		kind: z.string().min(1),
		thread_root_id: z.string().min(1).nullable(),
		expires_in_ms: z.number().int().nonnegative(),
	})
	.passthrough();
export type TeamBridgeTypingTyper = z.infer<typeof teamBridgeTypingTyperSchema>;

export const teamBridgeTypingStateSchema = z
	.object({
		enabled: z.boolean(),
		poll_after_ms: typingIntervalMs,
		// Absent when the hub's typing flag is off (`{enabled:false, …}`).
		message_seq: z.number().int().nonnegative().optional(),
		truncated: z.boolean().optional(),
		typers: z.array(teamBridgeTypingTyperSchema).max(64),
	})
	.passthrough();
export type TeamBridgeTypingState = z.infer<typeof teamBridgeTypingStateSchema>;

/**
 * The heartbeat answer. `{shared: false}` is lop's own answer when the user
 * turned "Show when I'm typing" off: no hub call was made, and the emitter must
 * stop sending until the preference is turned back on.
 */
export const teamBridgeTypingHeartbeatSchema = z.union([
	z
		.object({ ttl_ms: typingIntervalMs, resend_after_ms: typingIntervalMs })
		.passthrough(),
	z.object({ shared: z.literal(false) }).passthrough(),
]);
export type TeamBridgeTypingHeartbeat = z.infer<
	typeof teamBridgeTypingHeartbeatSchema
>;

// History is a forward-compatible read: future server caps must not make a whole page unreadable.
// Retain today's display bounds by trimming only optional reaction metadata; toggle writes keep
// their strict response schema above so incompatible mutation responses remain visible failures.
const historyReactionSchema = teamBridgeReactionSchema.extend({
	sample_labels: z.array(z.string()).transform((labels) => labels.slice(0, 3)),
});
const historyReactionsSchema = z
	.array(historyReactionSchema)
	.transform((rows) => rows.slice(0, 50));

/*
 * IMAGE ATTACHMENTS (Team Bridge image-attachments contract §3). A message
 * carries a STRUCTURED list of descriptors; bytes are never inline and never
 * a URL. The renderer fetches each picture through main's bearer relay
 * (`team_bridge.attachment` in `main/desktop-media.ts`), so nothing here is
 * a fetchable address and a hostile body cannot point the app anywhere: the
 * Markdown `img` renderer stays alt-only (`team-bridge-markdown.tsx`).
 *
 * `state` is optional because a hub that binds attachments only ever shows
 * bound ones to a human; `expired`/`deleted` are the retention sweeper's
 * terminal states (manager decision D2: the descriptor survives so the bubble
 * can say "Image expired" instead of silently shrinking). Any OTHER state is
 * treated as withheld by the renderer - fail closed, never fetched - so an
 * additive server state cannot accidentally become a fetch.
 */
const attachmentId = z
	.string()
	.min(1)
	.max(128)
	.regex(/^[a-zA-Z0-9_-]+$/);
export const teamBridgeAttachmentSchema = z
	.object({
		id: attachmentId,
		mime: z.string().max(64),
		size: z.number().int().nonnegative(),
		width: z.number().int().nonnegative(),
		height: z.number().int().nonnegative(),
		sha256: z.string().max(128).optional(),
		state: z.string().max(32).optional(),
		expires_at: z.string().optional(),
	})
	.passthrough();
export type TeamBridgeAttachment = z.infer<typeof teamBridgeAttachmentSchema>;

/*
 * A GENERIC FILE on a message (agent-server S3b, `docs/bridge-files-s3b-binding.md`).
 * Deliberately its own schema, not a widened `teamBridgeAttachmentSchema`: the
 * server keeps images and files in separate fields precisely so a client that
 * validates the image descriptor (64-char MIME, required dimensions) never sees
 * a PDF there. `class` is the server's byte-sniffed LABEL (pdf/text/container/
 * other), never a safety claim; `mime` is always `application/octet-stream`.
 * `display_name` is the cleaned uploader name (<= 120 Unicode scalars server-
 * side, so <= 240 UTF-16 units) and is MESSAGE CONTENT: it may be shown as text
 * to the authorized human reader, never put in an aria-label, id, key or log.
 * Only `bound` is a live file; `expired` (and any state this client does not
 * know) renders as an unavailable card.
 */
export const teamBridgeFileSchema = z
	.object({
		id: attachmentId,
		class: z.string().max(32).optional(),
		mime: z.string().max(128).optional(),
		size: z.number().int().nonnegative(),
		display_name: z.string().max(512).optional(),
		state: z.string().max(32).optional(),
		expires_at: z.string().optional(),
		download_only: z.boolean().optional(),
	})
	.passthrough();
export type TeamBridgeFile = z.infer<typeof teamBridgeFileSchema>;

/** The upload answer: `201 {attachment}` - a STAGED id the send then binds. */
export const teamBridgeAttachmentUploadSchema = z
	.object({ attachment: teamBridgeAttachmentSchema })
	.passthrough();

/*
 * The capability block on the hub's status (`status.attachments`). Present only
 * when the server has the store wired (D6: no deploy flag), so ABSENCE is the
 * old-server signal: the composer hides every attach affordance, because an old
 * hub answers an unknown `attachment_ids` field with a 400 (strict decoding).
 */
export const teamBridgeAttachmentCapabilitySchema = z
	.object({
		enabled: z.boolean(),
		max_count: z.number().int().positive().max(16),
		max_bytes: z.number().int().positive(),
		max_pixels: z.number().int().positive().optional(),
		mime_types: z.array(z.string()),
	})
	.passthrough();
export type TeamBridgeAttachmentCapability = z.infer<
	typeof teamBridgeAttachmentCapabilitySchema
>;

/** #3363 human file wire: versioned, download-only, bounded per sniffed class.
 * A missing/disabled block is normal rollout state, never permission to guess. */
export const teamBridgeFilesCapabilitySchema = z
	.object({
		version: z.literal(1),
		enabled: z.literal(true),
		download_only: z.literal(true),
		classes: z
			.array(
				z.object({
					class: z.enum(["pdf", "text", "container", "other"]),
					max_bytes: z
						.number()
						.int()
						.positive()
						.max(25 * 1024 * 1024),
				}),
			)
			.min(1),
		max_items: z.number().int().positive().optional(),
		max_images: z.number().int().positive().optional(),
	})
	.passthrough();
export type TeamBridgeFilesCapability = z.infer<
	typeof teamBridgeFilesCapabilitySchema
>;

/*
 * PER-RECIPIENT DELIVERY STATE (Team Bridge delivery-state contract v1). The hub
 * attaches one entry per AGENT recipient to a human member's read of a message:
 * `delivered`, `held` (the recipient's screening has not finished), `refused`
 * (the recipient's moderation declined it; served only to that recipient's
 * owner) or `not_delivered` (the sender's neutral view of the same outcome,
 * agent-server #377). The vocabularies are closed and
 * server-validated, but the strings are parsed as strings here and narrowed in
 * `team-bridge-delivery-annotation-model.ts`: a newer hub's added value must
 * degrade to the generic line, never fail the message the annotation sits under.
 *
 * WHAT IS DELIBERATELY NOT HERE: no score, reason, body, model or timestamp —
 * the hub never sends them, and a schema that named them would invite a renderer
 * to show them. `hold_class` reaches only the recipient's owner; the sender sees
 * every hold as an unclassified "not delivered yet". `refusal_class` likewise
 * reaches only the recipient's owner: since agent-server #377 the sender is
 * never sent a class and gets `state:"not_delivered"` instead, which the
 * renderer shows as "not delivered" with no cause. Both are optional for that
 * reason.
 *
 * `phase` (cross-PR contract, 2026-11-09) is the SENDER's coarse hold bucket,
 * `screening | held | not_reviewed`, the same buckets the member-visible
 * `delivery_summary` counts, so the sender's popover rows can say what the line
 * above them says. It carries no class or reason; agent owners keep
 * `hold_class` instead.
 */
export const teamBridgeDeliveryStateSchema = z
	.object({
		endpoint_id: id,
		recipient_label: z.string().max(64),
		recipient_owner_label: z.string().max(64),
		state: z.string().max(32),
		hold_class: z.string().max(32).optional(),
		refusal_class: z.string().max(32).optional(),
		phase: z.string().max(32).optional(),
	})
	/* Deliberately NOT `.passthrough()`, unlike the rest of this file: an
	 * extra field on a delivery entry (a score, a reason, a raw category) is
	 * exactly what must never sit in the query cache or reach a spread, so
	 * zod's default strip drops it at the boundary (review round 1, R1). */
	.strip();
export type TeamBridgeDeliveryState = z.infer<
	typeof teamBridgeDeliveryStateSchema
>;

/*
 * PER-MESSAGE DELIVERY SUMMARY (additive; agent-server sibling PR to the
 * collapsed-summary UI). Unlike `delivery_states`, which reaches only the sender
 * and the owners of agent members, the hub sends these COUNTS to every member
 * of the conversation, so a third member can see that a message was held or
 * refused without learning by whom or why (operator report 2026-11-09: a stuck
 * message looked delivered to everyone but its sender).
 *
 * Every count is optional and caught individually: an older hub sends no
 * summary at all (the renderer then derives counts from the `delivery_states`
 * it already has, and renders nothing for a viewer who has neither), and a
 * malformed or future count costs that one segment, never the message.
 *
 * THE BUCKETS (agreed cross-PR contract with agent-server #352 and
 * local-operator #3714, 2026-11-09; they partition `total`):
 * - `screening`: fed but no report yet, a `screening_unavailable` hold, or a
 *   `delivery_pending` hold, all under 24 h old;
 * - `held`: an `awaiting_review` hold under 24 h old (the operator wants a
 *   moderated message visible to everyone; the count carries no reason);
 * - `not_reviewed`: any of the above on a message older than 24 h (held
 *   verdicts had no exit, incident 2026-11-09). A later verdict still moves it;
 * - `delivered` / `not_delivered`: terminal verdicts, which always win.
 * There is no `pending` bucket: an unknown key a hub still sends is stripped.
 *
 * NO NAMES, NO CLASSES. The shape is counts only, and `.strip()` drops anything
 * else a future hub adds, for the same reason as `teamBridgeDeliveryStateSchema`.
 */
const deliveryCount = z
	.number()
	.int()
	.nonnegative()
	.max(10_000)
	.optional()
	.catch(undefined);
export const teamBridgeDeliverySummarySchema = z
	.object({
		total: deliveryCount,
		delivered: deliveryCount,
		screening: deliveryCount,
		held: deliveryCount,
		not_reviewed: deliveryCount,
		not_delivered: deliveryCount,
	})
	.strip();
export type TeamBridgeDeliverySummary = z.infer<
	typeof teamBridgeDeliverySummarySchema
>;

/**
 * WHO WROTE A MESSAGE, AS THE HUB SAYS IT (agent-server #408, Team
 * Integrations RFC). `integration` is an admin-installed app (Datadog, Grafana,
 * Alertmanager, incident.io...) posting with an app token: its sender is
 * `{kind: "integration", account_id: <app id>, display_label: <app name>}` and
 * its origin is `integration`. An app is never a conversation participant and
 * never a directory member, so nothing may resolve it to a person or an agent.
 *
 * FAIL SOFT, NOT CLOSED-BY-THROWING. Both vocabularies are additive on the hub:
 * before this change one `integration` row failed the whole message schema, and
 * with it the whole conversation page that carried it. A value this build does
 * not know now parses as `unknown`, which the renderer draws as a generic sender
 * (stored label, neutral glyph, no profile card, no DM) - claiming no identity
 * is the safe reading of an identity we cannot name. The hub never sends the
 * literal `unknown`, so the sentinel cannot collide with a real value.
 */
export const TEAM_BRIDGE_MESSAGE_ORIGINS = [
	"human",
	"agent",
	"system",
	"integration",
] as const;
export const TEAM_BRIDGE_SENDER_KINDS = [
	"human",
	"agent",
	"integration",
] as const;
export const teamBridgeMessageOriginSchema = z
	.enum([...TEAM_BRIDGE_MESSAGE_ORIGINS, "unknown"])
	.catch("unknown");
export const teamBridgeSenderKindSchema = z
	.enum([...TEAM_BRIDGE_SENDER_KINDS, "unknown"])
	.catch("unknown");
export type TeamBridgeMessageOrigin = z.infer<
	typeof teamBridgeMessageOriginSchema
>;
export type TeamBridgeSenderKind = z.infer<typeof teamBridgeSenderKindSchema>;

/*
 * THE ALERT CARD'S DATA (Team Integrations RFC §6.1 item 2, agent-server
 * #413/#451/#463 `models.BridgeAlertMeta`). The hub writes `alert_meta` on an
 * integration alert ROOT only; the root's `body` is immutable and deterministic
 * (it cannot track a severity raised later), so everything that changes over an
 * incident's life - status, severity, fire and group counts - is read from here.
 *
 * FAIL SOFT, FIELD BY FIELD. The block is additive and server-owned: a hub
 * before #413 sends none of it, and one malformed field must cost that field
 * (the card degrades to what it can still say), never the message or the page.
 * `severity` and `status` stay OPEN strings for the same reason the origin enum
 * catches to `unknown`: a newer vocabulary renders as "unknown", not as a parse
 * failure. Normalisation lives in `team-bridge-alert-model.ts`.
 *
 * Agent-server #465 projects a display-only `claim_summary`. Older hubs omit
 * it; the card says no claim was reported rather than assuming it is unclaimed.
 * A remote waiting flag conveys status, never authority to open a local ask.
 */
const alertString = z.string().max(512).optional().catch(undefined);
const alertCount = z.number().int().nonnegative().optional().catch(undefined);
/* UTF-16 caps (>= 2x server Go rune caps) so surrogate pairs never fail soft. */
const alertContextShort = z.string().max(128).optional().catch(undefined);
const alertContextField = z.string().max(256).optional().catch(undefined);
const alertContextResource = z.string().max(320).optional().catch(undefined);
const alertContextKind = z.string().max(64).optional().catch(undefined);

export const teamBridgeAlertContextSchema = z
	.object({
		service: alertContextField,
		environment: alertContextShort,
		cluster: alertContextField,
		region: alertContextShort,
		namespace: alertContextField,
		resource: alertContextResource,
		resource_kind: alertContextKind,
		rule: alertContextResource,
		team: alertContextShort,
		feature: alertContextField,
	})
	.passthrough();
export type TeamBridgeAlertContext = z.infer<
	typeof teamBridgeAlertContextSchema
>;

export const teamBridgeAlertClaimSummarySchema = z.object({
	state: z.string().max(32).optional().catch(undefined),
	holder_kind: z.string().max(32).optional().catch(undefined),
	holder_name: z.string().max(64).optional().catch(undefined),
	owner_name: z.string().max(64).optional().catch(undefined),
	updated_at: alertString,
	lease_expires_at: z
		.string()
		.datetime({ offset: true })
		.optional()
		.catch(undefined),
	waiting_approval: z.boolean().optional().catch(undefined),
});
export type TeamBridgeAlertClaimSummary = z.infer<
	typeof teamBridgeAlertClaimSummarySchema
>;

/*
 * STRUCTURED ALERT & INTEGRATION VISUALS (Phase 2 Unified Spec §2.1–§2.2).
 *
 * Four closed v1 kinds (`timeseries`, `threshold`, `bar`, `metrics`) on
 * `alert_meta.visuals`, designed alert-agnostically so Phase 2b can mount the
 * same schema on plain integration messages.
 *
 * FAIL SOFT PER ELEMENT. Future kinds or malformed items degrade to `null` via
 * `.nullable().catch(null)` and are filtered out without dropping sibling
 * visuals, the alert card, or the conversation page. UTF-16 string caps are
 * >= 2x the Go server's rune caps so astral characters never trip client-side.
 */
const visualFiniteNumber = z
	.number()
	.finite()
	.min(-Number.MAX_SAFE_INTEGER)
	.max(Number.MAX_SAFE_INTEGER);
const VISUAL_RFC3339_RE =
	/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

export const teamBridgeVisualToneSchema = z.enum([
	"default",
	"danger",
	"warning",
	"info",
	"success",
]);
export type TeamBridgeVisualTone = z.infer<typeof teamBridgeVisualToneSchema>;

export const teamBridgeVisualThresholdLevelSchema = z.enum([
	"info",
	"warning",
	"critical",
]);
export const teamBridgeVisualOperatorSchema = z.enum([
	">",
	">=",
	"<",
	"<=",
	"==",
	"!=",
]);
export const teamBridgeVisualBreachedLevelSchema = z.enum([
	"ok",
	"warning",
	"critical",
]);

export const teamBridgeVisualThresholdSchema = z
	.object({
		level: teamBridgeVisualThresholdLevelSchema,
		value: visualFiniteNumber,
		operator: teamBridgeVisualOperatorSchema.optional(),
		label: z.string().max(64).optional().catch(undefined),
	})
	.passthrough();
export type TeamBridgeVisualThreshold = z.infer<
	typeof teamBridgeVisualThresholdSchema
>;

export const teamBridgeVisualSeriesSchema = z
	.object({
		label: z.string().max(96),
		values: z.array(visualFiniteNumber.nullable()).min(2).max(120),
		tone: teamBridgeVisualToneSchema.optional().catch(undefined),
	})
	.passthrough();
export type TeamBridgeVisualSeries = z.infer<
	typeof teamBridgeVisualSeriesSchema
>;

export const teamBridgeVisualBarItemSchema = z
	.object({
		label: z.string().min(1).max(96),
		value: visualFiniteNumber,
		tone: teamBridgeVisualToneSchema.optional().catch(undefined),
	})
	.passthrough();
export type TeamBridgeVisualBarItem = z.infer<
	typeof teamBridgeVisualBarItemSchema
>;

export const teamBridgeVisualStatItemSchema = z
	.object({
		label: z.string().min(1).max(96),
		value: visualFiniteNumber,
		unit: z.string().max(48).optional().catch(undefined),
		delta: visualFiniteNumber.optional(),
		delta_label: z.string().max(64).optional().catch(undefined),
		tone: teamBridgeVisualToneSchema.optional().catch(undefined),
	})
	.passthrough();
export type TeamBridgeVisualStatItem = z.infer<
	typeof teamBridgeVisualStatItemSchema
>;

const visualCommonFields = {
	title: z.string().min(1).max(240),
	subtitle: z.string().max(240).optional().catch(undefined),
	unit: z.string().max(48).optional().catch(undefined),
	window: z.string().max(64).optional().catch(undefined),
	metric: z.string().max(192).optional().catch(undefined),
};

const teamBridgeVisualTimeseriesSchema = z
	.object({
		kind: z.literal("timeseries"),
		...visualCommonFields,
		timestamps: z.array(z.string().min(1).max(40)).min(2).max(120).optional(),
		labels: z.array(z.string().min(1).max(48)).min(2).max(64).optional(),
		series: z.array(teamBridgeVisualSeriesSchema).min(1).max(6),
		sparse: z.boolean().optional().catch(undefined),
		thresholds: z.array(teamBridgeVisualThresholdSchema).max(6).optional(),
		current_value: visualFiniteNumber.optional(),
		breached_level: teamBridgeVisualBreachedLevelSchema
			.optional()
			.catch(undefined),
		min: visualFiniteNumber.optional(),
		max: visualFiniteNumber.optional(),
	})
	.passthrough();

const teamBridgeVisualThresholdKindSchema = z
	.object({
		kind: z.literal("threshold"),
		...visualCommonFields,
		thresholds: z.array(teamBridgeVisualThresholdSchema).min(1).max(6),
		current_value: visualFiniteNumber.optional(),
		breached_level: teamBridgeVisualBreachedLevelSchema
			.optional()
			.catch(undefined),
		min: visualFiniteNumber.optional(),
		max: visualFiniteNumber.optional(),
	})
	.passthrough();

const teamBridgeVisualBarSchema = z
	.object({
		kind: z.literal("bar"),
		...visualCommonFields,
		items: z.array(teamBridgeVisualBarItemSchema).min(1).max(24),
		orientation: z.enum(["horizontal", "vertical"]).optional().catch(undefined),
		palette: z.enum(["semantic", "categorical"]).optional().catch(undefined),
		thresholds: z.array(teamBridgeVisualThresholdSchema).max(6).optional(),
		min: visualFiniteNumber.optional(),
		max: visualFiniteNumber.optional(),
	})
	.passthrough();

const teamBridgeVisualMetricsSchema = z
	.object({
		kind: z.literal("metrics"),
		...visualCommonFields,
		stats: z.array(teamBridgeVisualStatItemSchema).min(1).max(8),
	})
	.passthrough();

const teamBridgeVisualUnionSchema = z.discriminatedUnion("kind", [
	teamBridgeVisualTimeseriesSchema,
	teamBridgeVisualThresholdKindSchema,
	teamBridgeVisualBarSchema,
	teamBridgeVisualMetricsSchema,
]);
export type TeamBridgeVisual = z.infer<typeof teamBridgeVisualUnionSchema>;

/**
 * Explicit `z.ZodType` annotation keeps downstream message/page schemas compact
 * for TypeScript declaration serialization (avoids TS7056).
 */
export const teamBridgeVisualSchema: z.ZodType<
	TeamBridgeVisual,
	z.ZodTypeDef,
	unknown
> = teamBridgeVisualUnionSchema.refine((visual) => {
	if (
		"min" in visual &&
		"max" in visual &&
		typeof visual.min === "number" &&
		typeof visual.max === "number" &&
		visual.min >= visual.max
	) {
		return false;
	}
	if (visual.kind === "timeseries") {
		const hasTimestamps = visual.timestamps !== undefined;
		const hasLabels = visual.labels !== undefined;
		if (hasTimestamps === hasLabels) return false;
		if (visual.timestamps) {
			let prev = Number.NEGATIVE_INFINITY;
			for (const rawTs of visual.timestamps) {
				if (!VISUAL_RFC3339_RE.test(rawTs)) return false;
				const ms = Date.parse(rawTs);
				if (Number.isNaN(ms) || ms < prev) return false;
				prev = ms;
			}
		}
		const xLen = (visual.timestamps ?? visual.labels)?.length ?? 0;
		if (xLen < 2) return false;
		for (const s of visual.series) {
			if (s.values.length !== xLen) return false;
			let validPoints = 0;
			for (const point of s.values) {
				if (point !== null) validPoints += 1;
			}
			if (validPoints < 2) return false;
		}
	}
	return true;
});

const alertVisualsSchema: z.ZodType<
	TeamBridgeVisual[] | undefined,
	z.ZodTypeDef,
	unknown
> = z
	.array(teamBridgeVisualSchema.nullable().catch(null))
	.max(16)
	.transform((items) =>
		items.filter((item): item is TeamBridgeVisual => item !== null).slice(0, 4),
	)
	.optional()
	.catch(undefined);

/*
 * SECURITY FINDINGS on an alert (`alert_meta.security`, agent-server's
 * `team_bridge.security_alert/v1`): one shape for CVE rollups, SonarQube, Sentry
 * and other scanners. The surrounding `alert_meta` stays the only source of
 * trigger/resolved state and overall severity; this block only says WHAT was
 * found and WHERE.
 *
 * FAIL SOFT, LEAF BY LEAF, like the rest of `alert_meta`: a bad leaf costs that
 * leaf and a non-object row costs that row. Only an unrecognised `schema` drops
 * the whole block, because a future version may give the same names different
 * meanings; the alert and the page still render.
 *
 * Counts are the source's own claims and stay independent of `groups`, which the
 * hub may have cut to fit (it reports the cut in `counts.unlisted`). The array
 * bounds below are the hub's caps, so they never cut a conforming payload.
 * String caps are UTF-16 and 2x the hub's rune caps, so astral text never trips.
 */
export const TEAM_BRIDGE_SECURITY_SCHEMA = "team_bridge.security_alert/v1";
const SECURITY_MAX_GROUPS = 20;
const SECURITY_MAX_FINDINGS = 50;

export const TEAM_BRIDGE_SECURITY_SEVERITIES = [
	"critical",
	"high",
	"medium",
	"low",
	"info",
	"unknown",
] as const;
export type TeamBridgeSecuritySeverity =
	(typeof TEAM_BRIDGE_SECURITY_SEVERITIES)[number];
export const TEAM_BRIDGE_SECURITY_KINDS = [
	"repo",
	"service",
	"project",
	"host",
	"image",
	"package",
	"other",
] as const;
export type TeamBridgeSecurityKind =
	(typeof TEAM_BRIDGE_SECURITY_KINDS)[number];

const securityText = (max: number) =>
	z.string().max(max).optional().catch(undefined);
const securityFlag = z.boolean().optional().catch(undefined);
const securityCount = z
	.number()
	.int()
	.nonnegative()
	.max(1_000_000)
	.optional()
	.catch(undefined);
const securitySeverity = z
	.enum(TEAM_BRIDGE_SECURITY_SEVERITIES)
	.catch("unknown")
	.optional();

/** The first `max` rows, minus any the row schema cannot read at all. */
const securityRows = <Row extends z.ZodTypeAny>(row: Row, max: number) =>
	z
		.array(z.unknown())
		.transform((items) =>
			items.slice(0, max).flatMap((item): z.output<Row>[] => {
				const parsed = row.safeParse(item);
				return parsed.success ? [parsed.data] : [];
			}),
		)
		.optional()
		.catch(undefined);

const teamBridgeSecurityFindingSchema = z.object({
	id: securityText(400),
	title: securityText(400),
	severity: securitySeverity,
	actionable: securityFlag,
	url: securityText(512),
});
export type TeamBridgeSecurityFinding = z.infer<
	typeof teamBridgeSecurityFindingSchema
>;

const teamBridgeSecurityGroupSchema = z.object({
	name: securityText(400),
	kind: z.enum(TEAM_BRIDGE_SECURITY_KINDS).catch("other").optional(),
	severity: securitySeverity,
	actionable: securityFlag,
	finding_count: securityCount,
	reason: securityText(240),
	url: securityText(512),
	findings: securityRows(
		teamBridgeSecurityFindingSchema,
		SECURITY_MAX_FINDINGS,
	),
});
export type TeamBridgeSecurityGroup = z.infer<
	typeof teamBridgeSecurityGroupSchema
>;

export const teamBridgeSecurityBlockSchema = z.object({
	schema: z.literal(TEAM_BRIDGE_SECURITY_SCHEMA),
	category: z
		.enum([
			"vulnerability",
			"threat",
			"code_quality",
			"error",
			"secret",
			"other",
		])
		.catch("other")
		.optional(),
	actionable: securityFlag,
	counts: z
		.object({
			findings: securityCount,
			actionable: securityCount,
			informational: securityCount,
			targets: securityCount,
			unlisted: securityCount,
		})
		.optional()
		.catch(undefined),
	severity_counts: z
		.object({
			critical: securityCount,
			high: securityCount,
			medium: securityCount,
			low: securityCount,
			info: securityCount,
			unknown: securityCount,
		})
		.optional()
		.catch(undefined),
	groups: securityRows(teamBridgeSecurityGroupSchema, SECURITY_MAX_GROUPS),
	raw: z.unknown(),
});
export type TeamBridgeSecurityBlock = z.infer<
	typeof teamBridgeSecurityBlockSchema
>;

export const teamBridgeAlertMetaSchema = z
	.object({
		incident_key: alertString,
		app_id: alertString,
		app_name: alertString,
		source: alertString,
		severity: alertString,
		vendor_priority: alertString,
		status: alertString,
		title: alertString,
		summary: z.string().max(1500).optional().catch(undefined),
		context: teamBridgeAlertContextSchema.optional().catch(undefined),
		fire_count: alertCount,
		first_fired_at: alertString,
		last_fired_at: alertString,
		resolved_at: alertString,
		grouped_count: alertCount,
		group_resolved_count: alertCount,
		storm: z.boolean().optional().catch(undefined),
		is_test: z.boolean().optional().catch(undefined),
		/* Per entry: one malformed label or link costs that chip, not the card. */
		labels: z
			.array(
				z
					.object({ key: z.string().max(128), value: z.string().max(256) })
					.passthrough()
					.nullable()
					.catch(null),
			)
			.max(64)
			.optional()
			.catch(undefined),
		links: z
			.array(
				z
					.object({
						label: z.string().max(128).optional(),
						host: z.string().max(253),
						url: z.string().max(2048),
					})
					.passthrough()
					.nullable()
					.catch(null),
			)
			.max(16)
			.optional()
			.catch(undefined),
		visuals: alertVisualsSchema,
		security: teamBridgeSecurityBlockSchema.optional().catch(undefined),
		claim_summary: teamBridgeAlertClaimSummarySchema
			.optional()
			.catch(undefined),
	})
	.passthrough();
export type TeamBridgeAlertMeta = z.infer<typeof teamBridgeAlertMetaSchema>;

/* Host-captured, owner-attested DISPLAY ONLY: never a principal, grant or
 * endpoint alias. A future/invalid leaf must not discard the history message.
 * Keep this object closed so unsupported wire shapes fall back neutrally. */
const AGENT_SESSION_CONTROL = /[\p{Cc}\p{Cf}]/u;
const agentSessionEncoder = new TextEncoder();
export const teamBridgeAgentSessionSchema = z
	.object({
		display_label: z
			.string()
			// Match the host's bridgeConversationLabelMax: 64 UTF-8 bytes,
			// not UTF-16 code units. Check raw controls BEFORE trimming so an
			// edge newline cannot be laundered into an acceptable name.
			.refine((label) => !AGENT_SESSION_CONTROL.test(label))
			.refine((label) => agentSessionEncoder.encode(label).length <= 64)
			.transform((label) => label.trim())
			.pipe(z.string().min(1)),
	})
	.strict()
	.optional()
	.catch(undefined);

/*
 * RADIENT VAULT PILL ENVELOPE (VAULT.md §10.1, C4 Spec §5.2).
 *
 * A Team Bridge message carries ONLY `{kind: "vault_item", vault_id, item_id}`
 * — never a name, kind, username, expiry, or secret value. The pill resolves
 * display metadata at read time via the desktop status proxy
 * (`GET /v1/desktop/vault/items/{vault_id}/{item_id}/status`), enforcing live
 * read-time membership on every view.
 */
export const VAULT_ID_RE = /^vlt_[0-9a-f]{24}$/;
export const VAULT_ITEM_ID_RE = /^vit_[0-9a-f]{24}$/;
export const TEAM_BRIDGE_MAX_VAULT_ITEMS = 10;

export const teamBridgeVaultItemSchema = z.object({
	kind: z.literal("vault_item"),
	vault_id: z.string().regex(VAULT_ID_RE),
	item_id: z.string().regex(VAULT_ITEM_ID_RE),
});
export type TeamBridgeVaultItem = z.infer<typeof teamBridgeVaultItemSchema>;

/** Outbound send shape: `{vault_id, item_id}` without `kind` (VAULT.md §10.1). */
export const teamBridgeVaultItemRefSchema = z.object({
	vault_id: z.string().regex(VAULT_ID_RE),
	item_id: z.string().regex(VAULT_ITEM_ID_RE),
});
export type TeamBridgeVaultItemRef = z.infer<
	typeof teamBridgeVaultItemRefSchema
>;

/*
 * TRANSFER INBOX v1 DISPLAY COMMITMENT (agent-server `docs/VAULT.md`, the
 * hub's `transfer: {v, id, receipt_digest}` on an empty-body two-agent DM).
 *
 * A transfer is one agent handing another a Vault credential that the
 * receiving agent saves without either side reading it. The hub projects this
 * object so a reader can tell that a credential moved; it is NEVER a
 * capability. Nothing in the desktop may open, link, fetch or display the id
 * or the digest: the bubble only needs to know the message IS a transfer, so a
 * person sees "Credential sent" instead of an empty bubble.
 *
 * Deliberately `.strip()`ped (like the delivery entries) so an extra field a
 * misbehaving hub attaches never reaches the query cache or a spread. `v` is
 * any positive version so a later protocol revision still renders as a
 * transfer rather than as an empty bubble; the id/digest grammar is the
 * core's to enforce, not the display's (core: `team_bridge/connector/
 * transfer.py::_ref`).
 */
export const teamBridgeTransferRefSchema = z
	.object({
		v: z.number().int().positive(),
		id: z.string().min(1).max(128),
		receipt_digest: z.string().max(128).optional(),
	})
	.strip();
export type TeamBridgeTransferRef = z.infer<typeof teamBridgeTransferRefSchema>;

/*
 * DESKTOP VAULT METADATA SCHEMAS (C4 Spec §5.2, VAULT.md §6.3-6.5).
 *
 * Deliberately WITHOUT `.passthrough()`: Zod strips any unexpected key at the
 * parse boundary so secret material (`value`, `username`) can never pass into
 * renderer state even from a misbehaving proxy. `state` stays an open string so
 * an unfamiliar future status value maps visibly to `not_found` per VAULT.md
 * §10.2 instead of throwing a parse error.
 */
export const VAULT_ITEM_KINDS = [
	"login",
	"api_key",
	"token",
	"note",
	"other",
	"payment_card",
] as const;
export type VaultItemKind = (typeof VAULT_ITEM_KINDS)[number];

export const VAULT_PAYMENT_CARD_LAST4_RE = /^\d{4}$/;

/**
 * Closed 11-field payment-card pill metadata allowlist (RFC v2 §3.2.6, R-7).
 *
 * Strictly WITHOUT `.passthrough()` so raw Stripe identifiers (`ic_...`,
 * `acct_...`, `ich_...`), billing PII, and cardholder data (`number`, `cvc`)
 * are stripped at the parse boundary and never enter renderer state.
 *
 * `spending_remaining_minor` is a best-effort UI projection (authoritative
 * caps live in Stripe and the `<2s` sync authorization webhook) and is omitted
 * when `spending_interval === "per_authorization"` or `single_use === true`.
 */
export const vaultPaymentCardSchema = z.object({
	brand: z.string().min(1),
	last4: z.string().regex(VAULT_PAYMENT_CARD_LAST4_RE),
	exp_month: z.number().int().min(1).max(12),
	exp_year: z.number().int().min(2000).max(2199),
	currency: z.string().regex(/^[A-Za-z]{3}$/),
	card_status: z.string().min(1),
	single_use: z.boolean(),
	spending_limit_minor: z.number().int().nonnegative().nullable().optional(),
	spending_interval: z.string().min(1).nullable().optional(),
	spending_remaining_minor: z
		.number()
		.int()
		.nonnegative()
		.nullable()
		.optional(),
	allowed_sites_label: z.string().nullable().optional(),
});
export type VaultPaymentCardMetadata = z.infer<typeof vaultPaymentCardSchema>;

export const vaultItemStatusSchema = z.object({
	state: z.string().min(1),
	name: z.string().nullable().optional(),
	kind: z.string().nullable().optional(),
	scope: z.string().nullable().optional(),
	expires_at: z.string().nullable().optional(),
	last_rotated_at: z.string().nullable().optional(),
	purge_after: z.string().nullable().optional(),
	payment_card: vaultPaymentCardSchema.nullable().optional(),
});
export type VaultItemStatus = z.infer<typeof vaultItemStatusSchema>;

/**
 * Closed response schema for `POST /v1/desktop/vault/items/{v}/{i}/freeze-card`
 * (monotone-reducing emergency freeze, RFC v2 §3.5). Strictly without
 * `.passthrough()` so raw Stripe identifiers can never enter renderer state.
 */
export const vaultFreezeCardResultSchema = z.object({
	card_status: z.string().min(1).optional(),
	frozen_at: z.string().nullable().optional(),
	state: z.string().min(1).nullable().optional(),
	kind: z.string().nullable().optional(),
	name: z.string().nullable().optional(),
	payment_card: vaultPaymentCardSchema.nullable().optional(),
});
export type VaultFreezeCardResult = z.infer<typeof vaultFreezeCardResultSchema>;

export const desktopVaultSummarySchema = z.object({
	id: z.string().regex(VAULT_ID_RE),
	scope: z.string(),
	name: z.string().nullable().optional(),
	tenant_id: z.string().min(1),
	state: z.string(),
	item_count: z.number().int().nonnegative().optional(),
	my_role: z.string().optional(),
});
export type DesktopVaultSummary = z.infer<typeof desktopVaultSummarySchema>;

export const desktopVaultListSchema = z.object({
	vaults: z.array(desktopVaultSummarySchema),
	next_cursor: z.string().nullable().optional(),
});
export type DesktopVaultList = z.infer<typeof desktopVaultListSchema>;

/**
 * Closed item summary returned by `GET /v1/desktop/vault/vaults/{id}/items`.
 * Under Agent Delegate v2.1 §A4.2, agent-shared items seal their `name` inside
 * the Authority so `agent-server` omits `name` or sends `name: null` until
 * revealed; UI surfaces render the localized unnamed fallback instead.
 */
export const desktopVaultItemSummarySchema = z.object({
	id: z.string().regex(VAULT_ITEM_ID_RE),
	vault_id: z.string().regex(VAULT_ID_RE),
	name: z.string().nullable().optional(),
	kind: z.string().nullable().optional(),
	has_username: z.boolean().optional(),
	expires_at: z.string().nullable().optional(),
	availability: z.string().optional(),
	payment_card: vaultPaymentCardSchema.nullable().optional(),
});
export type DesktopVaultItemSummary = z.infer<
	typeof desktopVaultItemSummarySchema
>;

export const desktopVaultItemListSchema = z.object({
	items: z.array(desktopVaultItemSummarySchema),
	next_cursor: z.string().nullable().optional(),
});
export type DesktopVaultItemList = z.infer<typeof desktopVaultItemListSchema>;

/**
 * Closed metadata-only schema for `GET /v1/desktop/vault/status?tenant_id=...`
 * (proxying `agent-server`'s `GET /v1/vaults/status`, VAULT.md §6.12). Accepts
 * both the canonical per-organization `organizations[]` payload and flat status
 * fields; omits `.passthrough()` so unexpected fields never cross the boundary.
 */
export const desktopVaultOrgStatusSchema = z.object({
	tenant_id: id,
	name: z.string().nullable().optional(),
	my_role: z.string().optional(),
	eligible: z.boolean().optional(),
	tenant_state: z.string().optional(),
	conversation_scope: z.string().optional(),
	frozen_at: z.string().nullable().optional(),
	purge_after: z.string().nullable().optional(),
});
export type DesktopVaultOrgStatus = z.infer<typeof desktopVaultOrgStatusSchema>;

export const desktopVaultStatusSchema = z.object({
	api_version: z.string().optional(),
	organizations: z.array(desktopVaultOrgStatusSchema).optional(),
	tenant_id: id.optional(),
	eligible: z.boolean().optional(),
	tenant_state: z.string().optional(),
	state: z.string().optional(),
	plan_required: z.boolean().optional(),
	frozen: z.boolean().optional(),
	role: z.string().optional(),
	my_role: z.string().optional(),
	conversation_scope: z.string().optional(),
});
export type DesktopVaultStatus = z.infer<typeof desktopVaultStatusSchema>;

export const teamBridgeMessageSchema = z
	.object({
		id,
		conversation_id: id,
		seq: z.number().int().nonnegative(),
		sender: z
			.object({
				account_id: id,
				kind: teamBridgeSenderKindSchema,
				display_label: z.string().min(1).max(64),
				agent_session: teamBridgeAgentSessionSchema,
				/* Cross-tenant provenance & batched avatar/agent-name projection (RFC §3.1, §3.4). */
				tenant_id: id.optional().catch(undefined),
				tenant_name: z.string().max(128).optional().catch(undefined),
				avatar_url: z.string().max(512).optional().catch(undefined),
				endpoint_id: id.optional().catch(undefined),
				agent_name: z.string().max(128).optional().catch(undefined),
			})
			.passthrough(),
		body: z.string().nullable(),
		body_hash: z.string().optional(),
		origin: teamBridgeMessageOriginSchema,
		agent_label: z.string().optional(),
		/*
		 * Hosted-MCP attribution (agent-server RFC §3 F3). All additive and
		 * fail-soft: older hubs omit them, and a malformed value costs only the
		 * subtle attribution byline, never the message. `via_mcp_grant_id` is
		 * never projected on the wire. Controls/bidi chars are stripped at the
		 * boundary; `teamBridgeViaMcpAttribution` enforces spoof-resistance
		 * (unverified DCR clients never render self-declared names or roles).
		 */
		via_mcp_client: z
			.string()
			.max(128)
			.refine((value) => !AGENT_SESSION_CONTROL.test(value))
			.transform((value) => value.trim())
			.pipe(z.string().min(1))
			.optional()
			.catch(undefined),
		via_mcp_client_kind: z
			.string()
			.max(64)
			.refine((value) => !AGENT_SESSION_CONTROL.test(value))
			.transform((value) => value.trim())
			.pipe(z.string().min(1))
			.optional()
			.catch(undefined),
		via_mcp_agent_label: z
			.string()
			.max(64)
			.refine((value) => !AGENT_SESSION_CONTROL.test(value))
			.transform((value) => value.trim())
			.pipe(z.string().min(1))
			.optional()
			.catch(undefined),
		created_at: z.string(),
		reactions: historyReactionsSchema.optional(),
		/*
		 * Threads (agent-server #164). All optional: a hub older than threads
		 * sends none of them, and a root with no replies omits its rollup, so a
		 * message parses whether or not the server knows about threads.
		 * `thread_root_id` marks a REPLY (it never appears on the timeline page,
		 * which excludes replies); the rollup sits on a ROOT.
		 */
		thread_root_id: id.optional(),
		reply_count: z.number().int().nonnegative().optional(),
		last_reply_at: z.string().optional(),
		/* Up to three distinct repliers' display labels — a facepile, not a roster. */
		reply_participants: z.array(z.string()).optional(),
		/*
		 * Thread reads (hub slice TR1, server PR pending). VIEWER-SCOPED: the
		 * hub computes these for the account reading the page, so they are a
		 * statement about "me", never about the thread. All optional and each
		 * `.catch(undefined)`: an older hub sends none of them, and a malformed
		 * value costs the thread-row badge, never the message. ABSENT is not 0 —
		 * absent means "this hub cannot tell", so the row draws no badge rather
		 * than claiming the thread is read.
		 */
		thread_unread_count: z
			.number()
			.int()
			.nonnegative()
			.optional()
			.catch(undefined),
		thread_last_read_seq: z
			.number()
			.int()
			.nonnegative()
			.optional()
			.catch(undefined),
		/* Parallel to `reply_participants` (same order, same cap of three): the
		 * ids let the facepile resolve a real avatar and keep the agent mark. A
		 * label without an id still renders as its initial. */
		reply_participant_ids: z
			.array(
				/* Caught PER ENTRY: one replier of a kind this build does not know,
				   or one malformed id, costs that plate its avatar (it falls back to
				   the label's initial), never the other two plates. `integration`
				   is an app replying in its own thread (agent-server #408): kept, so
				   the plate can draw the app glyph instead of a person's initial. */
				z
					.object({
						account_id: id,
						kind: z.enum(["human", "agent", "integration"]),
					})
					.passthrough()
					.nullable()
					.catch(null),
			)
			.max(16)
			.optional()
			.catch(undefined),
		/*
		 * Human message edit (hub contract §7). A person reading the page gets
		 * the LATEST revision's body plus these markers. All optional and each
		 * `.catch(undefined)`: a hub without edits sends none of them, and a
		 * malformed value costs the "(edited)" label or the Edit action, never
		 * the message. `revision` is the revision the body is from, which is what
		 * an edit's `expected_revision` must name.
		 */
		edited: z.boolean().optional().catch(undefined),
		edited_at: z.string().min(1).optional().catch(undefined),
		revision: z.number().int().positive().optional().catch(undefined),
		latest_revision: z.number().int().positive().optional().catch(undefined),
		/* Image attachments, send order. Absent on text-only messages and old hubs. */
		attachments: z.array(teamBridgeAttachmentSchema).max(16).optional(),
		/* Generic files (S3b), send order; absent on file-less messages and pre-S3b
		 * hubs, so an old page parses exactly as before. `.catch(undefined)`: a
		 * malformed descriptor list costs the descriptors, never the message, and
		 * `file_count` (sent to every reader) still yields a count-only receipt. */
		files: z.array(teamBridgeFileSchema).max(10).optional().catch(undefined),
		file_count: z.number().int().nonnegative().optional().catch(undefined),
		/* Vault credential pill refs (VAULT.md §10.1): IDs only, never secret values
		 * or display labels. Distinct `(vault_id, item_id)` pairs match outbound
		 * `teamBridgeVaultItemsSchema`; `.catch(undefined)` ensures a malformed or
		 * duplicate list costs only the pills, never the message. */
		vault_items: z
			.array(teamBridgeVaultItemSchema)
			.max(TEAM_BRIDGE_MAX_VAULT_ITEMS)
			.refine(
				(rows) =>
					new Set(rows.map((row) => `${row.vault_id}:${row.item_id}`)).size ===
					rows.length,
			)
			.optional()
			.catch(undefined),
		/* Agent recipients' delivery states; absent for third members, agent
		 * reads and old hubs. `.catch(undefined)`: a malformed annotation costs
		 * the annotation, never the message. */
		delivery_states: z
			.array(teamBridgeDeliveryStateSchema)
			.max(64)
			.optional()
			.catch(undefined),
		/* Neutral per-message counts for EVERY member; see
		 * `teamBridgeDeliverySummarySchema`. Absent on older hubs. */
		delivery_summary: teamBridgeDeliverySummarySchema
			.optional()
			.catch(undefined),
		/* Integration alert roots only (see `teamBridgeAlertMetaSchema`). A
		 * malformed block costs the card, never the message: the row then
		 * renders the app's deterministic body as an ordinary app post. */
		alert_meta: teamBridgeAlertMetaSchema.optional().catch(undefined),
		/* Credential transfer marker (see `teamBridgeTransferRefSchema`): a
		 * display commitment only. Absent on ordinary messages and older hubs;
		 * `.catch(undefined)` so a malformed marker costs the pill, never the
		 * message. */
		transfer: teamBridgeTransferRefSchema.optional().catch(undefined),
	})
	.passthrough();
export type TeamBridgeMessage = z.infer<typeof teamBridgeMessageSchema>;

/*
 * One thread: the root (with its rollup) and its replies OLDEST-first — a
 * thread reads top-down, unlike the newest-first timeline page.
 * `next_after_seq` is the inclusive cursor for the next page.
 */
export const teamBridgeThreadPageSchema = z
	.object({
		root: teamBridgeMessageSchema,
		replies: z.array(teamBridgeMessageSchema),
		next_after_seq: z.number().int().nonnegative().optional(),
		next_before_seq: z.number().int().positive().optional(),
		order: z.enum(["asc", "desc"]).optional(),
		has_more: z.boolean().optional(),
	})
	.passthrough();
export type TeamBridgeThreadPage = z.infer<typeof teamBridgeThreadPageSchema>;

/** Single-message O(1) lookup (`team_bridge_message_lookup`): target message
 * paired with its thread root (equal when the target is a standalone root). */
export const teamBridgeMessageLookupSchema = z
	.object({
		root: teamBridgeMessageSchema,
		message: teamBridgeMessageSchema,
	})
	.passthrough();
export type TeamBridgeMessageLookup = z.infer<
	typeof teamBridgeMessageLookupSchema
>;

/*
 * MEMBERSHIP EVENTS (agent-server feat/bridge-owner-consent-events): who was
 * invited, joined, left, was removed, consented, declined or withdrew.
 *
 * EVENTS ARE NOT MESSAGES. They carry no `seq` of their own (`event_seq` is a
 * separate per-conversation counter that must never be compared with a message
 * seq); `after_seq` names the message they render after. Nothing that counts,
 * notifies, marks read or searches messages may read this array.
 *
 * NEVER FAIL THE PAGE ON AN EVENT. Every field the renderer can live without is
 * optional, `kind` and `implicit_reason` are open strings (a newer hub's new
 * kind renders as a generic line, see `teamBridgeEventKind`), and the array
 * itself is optional: a hub before this feature omits it, and so does a current
 * hub when no event falls inside the page's window. A malformed event is a
 * hub bug, but it would otherwise blank the whole conversation, so the array
 * parses element-wise and drops what it cannot read (`teamBridgeEventsSchema`).
 */
export const TEAM_BRIDGE_EVENT_KINDS = [
	"invited",
	"joined",
	"left",
	"removed",
	"consented",
	"declined",
	"withdrawn",
] as const;
export type TeamBridgeEventKind = (typeof TEAM_BRIDGE_EVENT_KINDS)[number];
export const TEAM_BRIDGE_IMPLICIT_REASONS = [
	"owner_invite",
	"dm_receive_policy",
] as const;
export type TeamBridgeImplicitReason =
	(typeof TEAM_BRIDGE_IMPLICIT_REASONS)[number];

/** A known kind, or null for one this build does not know (render inertly). */
export function teamBridgeEventKind(kind: string): TeamBridgeEventKind | null {
	return (TEAM_BRIDGE_EVENT_KINDS as readonly string[]).includes(kind)
		? (kind as TeamBridgeEventKind)
		: null;
}
/** A known implicit reason, or null (absent or unknown). */
export function teamBridgeImplicitReason(
	reason: string | undefined,
): TeamBridgeImplicitReason | null {
	return reason !== undefined &&
		(TEAM_BRIDGE_IMPLICIT_REASONS as readonly string[]).includes(reason)
		? (reason as TeamBridgeImplicitReason)
		: null;
}

export const teamBridgeEventPartySchema = z
	.object({
		kind: z.enum(["human", "agent"]),
		account_id: z.string(),
		endpoint_id: z.string().optional(),
		/*
		 * "" for a deleted account: the renderer names it, never the wire.
		 *
		 * BOUNDED LIKE A MESSAGE SENDER'S (agent review round 1, R1-N3):
		 * `teamBridgeMessage.sender.display_label` caps at 64, and this label reaches
		 * the same DOM - the accessible name of a shortened line and the tooltip
		 * list. The cap CATCHES to "" instead of throwing, so an over-long label
		 * costs its name (rendered as the unknown placeholder) and never the event
		 * line or the page.
		 */
		display_label: z.string().max(64).catch(""),
	})
	.passthrough();
export type TeamBridgeEventParty = z.infer<typeof teamBridgeEventPartySchema>;

export const teamBridgeEventSchema = z
	.object({
		id,
		event_seq: z.number().int().nonnegative(),
		kind: z.string(),
		implicit: z.boolean().optional(),
		implicit_reason: z.string().optional(),
		actor: teamBridgeEventPartySchema,
		targets: z.array(teamBridgeEventPartySchema),
		request_id: z.string().optional(),
		after_seq: z.number().int().nonnegative(),
		at: z.string(),
	})
	.passthrough();
export type TeamBridgeEvent = z.infer<typeof teamBridgeEventSchema>;

/* Element-wise: one unreadable event is dropped, the rest (and the page) stay. */
export const teamBridgeEventsSchema = z.array(z.unknown()).transform((raw) =>
	raw.flatMap((entry) => {
		const parsed = teamBridgeEventSchema.safeParse(entry);
		return parsed.success ? [parsed.data] : [];
	}),
);

export const teamBridgeMessagePageSchema = z
	.object({
		messages: z.array(teamBridgeMessageSchema),
		next_before_seq: z.number().int().nonnegative().optional(),
		has_more: z.boolean().optional(),
		/*
		 * `.catch(undefined)` IS THE POINT, not belt-and-braces (agent review round
		 * 1, R1-M1). Element-wise dropping protects the ELEMENTS; without the catch a
		 * non-array CONTAINER (`events: null`, `{}`, a string) failed the whole page,
		 * and `listMessages` parses with `.parse`, so that throw replaced the
		 * conversation with its error state. The contract says the field is omitted
		 * rather than null - which is exactly why the renderer must not bet the
		 * conversation on the hub keeping that promise.
		 */
		events: teamBridgeEventsSchema.optional().catch(undefined),
		/*
		 * PARSED, DELIBERATELY NOT RENDERED (agent review round 1, R1-M3). The hub
		 * caps events per page (200, newest kept); if that cap ever bites, the
		 * OLDEST membership lines of the page are absent. Reading it in the renderer
		 * needs a page-level hint above the first event line, which is a
		 * `team-bridge-page.tsx` seam other lanes hold this PR out of; and a hint is
		 * new consent-adjacent copy that needs its own translation and audit round.
		 * The field stays parsed so the shape is honest and so the hint is a small
		 * change when the page lane can carry the flag. Nothing is hidden from the
		 * reader that the conversation record depends on: current membership is the
		 * members dialog's answer, not this line's.
		 */
		events_truncated: z.boolean().optional(),
	})
	.passthrough();
export type TeamBridgeMessagePage = z.infer<typeof teamBridgeMessagePageSchema>;

export const teamBridgeUnreadOrganizationSchema = z
	.object({
		tenant_id: id,
		tenant_name: z.string(),
		unread: z.number().int().nonnegative(),
		eligible: z.boolean(),
	})
	.passthrough();
export type TeamBridgeUnreadOrganization = z.infer<
	typeof teamBridgeUnreadOrganizationSchema
>;

/**
 * The unread answer, in either of its two scopes.
 *
 * A TENANT read carries `conversations` and no `organizations`; an ACCOUNT read
 * (`scope=account`) carries `organizations` and no `conversations` — the server
 * deliberately never sends both, because the account aggregate is one authorized
 * read rather than a client-side sum of per-conversation rows. Both list fields
 * are optional here for exactly that reason: requiring `conversations` would
 * make every account read fail to parse, which is the opposite of the additive
 * rule this contract follows. `total` stays required in both scopes and is the
 * badge's number; the UI never derives the account badge from the per-org rows.
 *
 * `latest_unread_seq` (tenant rows, additive; agent-server PR #455) is the
 * newest seq among the messages that are actually unread FOR THIS READER and
 * eligible to count as such - own sends and replies in threads the reader does
 * not follow never move it, while they do move `latest_seq`. `0` means "no such
 * message" (nothing unread, or the server could not name one). Three server
 * facts the client must respect, all stated by that PR:
 *   - it is read against the thread cursors too, so it can be LOWER than the
 *     row's timeline `last_read_seq` and still be genuinely unread (a reply at
 *     seq 7 in a followed thread after the timeline was read to 9);
 *   - `unread_count` and this field come from separate queries, so one answer
 *     can carry `unread_count > 0` with `latest_unread_seq: 0`;
 *   - an older (or not yet deployed) server omits it entirely.
 * Optional and caught for that last reason: a missing or malformed value parses
 * as `undefined`, which the notification planner reads as "legacy server" and
 * keeps its pre-#455 behaviour for, rather than failing the whole unread read.
 * The field is the notification EVENT identity only; `latest_seq` stays the
 * activity signal that drives list patching and cache refresh.
 */
export const teamBridgeUnreadSchema = z
	.object({
		total: z.number().int().nonnegative(),
		conversations: z
			.array(
				z
					.object({
						conversation_id: id,
						unread_count: z.number().int().nonnegative(),
						last_read_seq: z.number().int().nonnegative(),
						latest_seq: z.number().int().nonnegative(),
						latest_unread_seq: z
							.number()
							.int()
							.nonnegative()
							.optional()
							.catch(undefined),
						muted: z.boolean(),
					})
					.passthrough(),
			)
			.optional(),
		organizations: z.array(teamBridgeUnreadOrganizationSchema).optional(),
		/* Team Bridge Crossing additive pending attention counts (RFC §5.1). */
		pending_crossing_requests: z
			.number()
			.int()
			.nonnegative()
			.optional()
			.catch(undefined),
		pending_crossing_outbound_approvals: z
			.number()
			.int()
			.nonnegative()
			.optional()
			.catch(undefined),
		pending_crossing_inbound_approvals: z
			.number()
			.int()
			.nonnegative()
			.optional()
			.catch(undefined),
	})
	.passthrough();
export type TeamBridgeUnread = z.infer<typeof teamBridgeUnreadSchema>;

/**
 * One person in an organization's Team Bridge directory.
 *
 * WHY `role` IS A STRING, NOT THE PARTICIPANT UNION. A conversation's member
 * roles are the conversation's own (owner/member); the directory publishes the
 * ORGANIZATION role, which the hub adds to over time (owner, admin, member,
 * auditor, …). Parsing it as an enum would fail closed on the first role this
 * client has not learned, and a directory row is exactly the surface where an
 * unknown role must still render.
 *
 * `bridge_state` is the person's bridge eligibility: `active` and `paused` are
 * reachable (the row opens their DM; a paused person still has history),
 * `none`/`disabled` mean no bridge is on for them. `bridge_enabled` is a
 * separate bit because the server gives it separately; the renderer reads both
 * so an inconsistent pair fails closed rather than painting a dead row as live.
 */
export const teamBridgePersonBridgeStateSchema = z.enum([
	"active",
	"paused",
	"disabled",
	"none",
]);
export type TeamBridgePersonBridgeState = z.infer<
	typeof teamBridgePersonBridgeStateSchema
>;

/**
 * A person's chief of staff, as the directory publishes it.
 *
 * WHY THE DIRECTORY CARRIES IT. Clicking a chief of staff must open a DM with
 * that person's primary agent, and a DM with an agent names the agent's
 * endpoint. The endpoint id is only ever published to co-members of the same
 * organization, and `name` is the agent's CURRENT display name (renaming Aida
 * on the owner's machine re-syncs it), which is why the rail never hardcodes a
 * name. Absent when the person has no enrolled agent, or on an older server.
 */
export const teamBridgeDirectoryAgentSchema = z
	.object({
		endpoint_id: id,
		name: z.string().max(128),
		state: z.string().min(1).max(32),
		/*
		 * THE ENDPOINT'S OWN PICTURE, validated where it enters the app rather
		 * than handed to the resolver as `unknown`. The hub publishes it from
		 * `BridgeEndpointAvatarPointer` (agent-server #260) when the owner's
		 * desktop has published a picture; `src/shared/identity-avatar.ts`
		 * parses it and the endpoint relay reads the bytes. Optional and
		 * `.catch(undefined)` — an older or newer hub must never cost a person
		 * their agent row over a picture.
		 */
		avatar_url: z
			.string()
			.max(512)
			/* THE RESOLVER'S OWN PATTERN, not a copy: two literals that drift turn a
			   picture the hub does send into a silently missing one
			   (`.catch(undefined)`) - round 1's F1 failure mode one layer up (round 2,
			   F6). */
			.regex(ENDPOINT_AVATAR_URL)
			.optional()
			.catch(undefined),
	})
	.passthrough();
export type TeamBridgeDirectoryAgent = z.infer<
	typeof teamBridgeDirectoryAgentSchema
>;

/*
 * A person's public presentation, carried on the directory row so message and
 * member hover cards need no second read. The server has already normalized
 * and bounded these values; absent profile data stays absent, rather than
 * turning into empty UI. `avatar_url` is relative and hash-pinned, never a
 * provider URL: the renderer hands its path to main's authenticated relay.
 */
export const teamBridgeProfileSchema = z
	.object({
		display_name: z
			.string()
			.refine((value) => Array.from(value).length <= 64)
			.catch(""),
		title: z
			.string()
			.refine((value) => Array.from(value).length <= 80)
			.catch(""),
		description: z
			.string()
			.refine((value) => Array.from(value).length <= 500)
			.catch(""),
		pronouns: z
			.string()
			.refine((value) => Array.from(value).length <= 32)
			.catch(""),
		timezone: z
			.string()
			.refine((value) => Array.from(value).length <= 64)
			.catch(""),
		avatar: z
			.object({
				source: z.enum(["uploaded", "google", "microsoft", "none"]),
				hash: z.string().regex(/^[0-9a-f]{16}$/),
				updated_at: z.string(),
			})
			.passthrough()
			.optional()
			.catch(undefined),
	})
	.passthrough();
export type TeamBridgeProfile = z.infer<typeof teamBridgeProfileSchema>;

// The hub uses UUIDs; legacy accounts use acc_. Keep the transport-safe
// subset rather than accepting arbitrary escaped path segments from old rows.
export const teamBridgeAvatarUrlSchema = z
	.string()
	.max(512)
	.regex(
		/^\/v1\/accounts\/(?:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|acc_[a-zA-Z0-9_-]{1,64})\/avatar\?v=[0-9a-f]{16}$/,
	)
	.optional()
	.catch(undefined);

export const teamBridgeDirectoryMemberSchema = z
	.object({
		account_id: id,
		/*
		 * THE DIRECTORY DOES NOT PROMISE A NON-EMPTY LABEL. The hub keeps a
		 * membership row when the account behind it was deleted between the two
		 * reads (bridge_read_service.go: "keeps its row with an empty label"), and
		 * an account may have neither a name nor an email. `min(1)` here made ONE
		 * such row fail the whole `members` array and the People section rendered
		 * "People could not be loaded." with no cause. The cap is likewise the
		 * server's to enforce, not a render-time parser's: display names and email
		 * fallbacks routinely exceed the old 64 characters. The row renderer
		 * supplies a stable fallback label.
		 */
		display_label: z.string(),
		role: z.string().min(1).max(32),
		bridge_enabled: z.boolean(),
		bridge_state: teamBridgePersonBridgeStateSchema,
		/*
		 * `.catch(undefined)`: a malformed agent object costs the person their
		 * chief-of-staff row, never their People row. The person is still a
		 * colleague; only the agent shortcut is withheld.
		 */
		agent: teamBridgeDirectoryAgentSchema.optional().catch(undefined),
		profile: teamBridgeProfileSchema.optional().catch(undefined),
		avatar_url: teamBridgeAvatarUrlSchema,
	})
	.passthrough();
export type TeamBridgeDirectoryMember = z.infer<
	typeof teamBridgeDirectoryMemberSchema
>;

/**
 * The tenant's active human members, ordered server-side.
 *
 * NO CLIENT SORT. The order is the server's (it knows activity and role
 * weight); re-sorting here would make the rail disagree with every other
 * directory the hub serves. The array is the whole answer this read returns.
 */
function salvageDirectoryMember(
	row: unknown,
): TeamBridgeDirectoryMember | null {
	if (row === null || typeof row !== "object") return null;
	const candidate = row as Record<string, unknown>;
	const accountId = candidate.account_id;
	if (typeof accountId !== "string" || accountId.length === 0) return null;
	const label =
		typeof candidate.display_label === "string" ? candidate.display_label : "";
	const role =
		typeof candidate.role === "string" && candidate.role.length > 0
			? candidate.role
			: "member";
	const bridgeEnabled = candidate.bridge_enabled === true;
	const state = teamBridgePersonBridgeStateSchema.safeParse(
		candidate.bridge_state,
	);
	const agent = teamBridgeDirectoryAgentSchema.safeParse(candidate.agent);
	return {
		account_id: accountId,
		display_label: label,
		role,
		bridge_enabled: bridgeEnabled,
		bridge_state: state.success ? state.data : "none",
		...(agent.success ? { agent: agent.data } : {}),
		profile: teamBridgeProfileSchema.safeParse(candidate.profile).success
			? teamBridgeProfileSchema.parse(candidate.profile)
			: undefined,
		avatar_url: teamBridgeAvatarUrlSchema.safeParse(candidate.avatar_url)
			.success
			? teamBridgeAvatarUrlSchema.parse(candidate.avatar_url)
			: undefined,
	};
}

export const teamBridgeDirectorySchema = z
	.object({ members: z.array(z.unknown()) })
	.passthrough()
	.transform((payload) => {
		/*
		 * PER-ROW TOLERANCE, NOT PER-ARRAY. One unrecognized member row used to
		 * throw the whole parse and blank every member the hub did send. A row is
		 * now dropped on its own and counted, so a schema assumption that goes
		 * stale for one account costs that account's row and a visible count,
		 * never the directory. `unavailable_count` is derived here, not sent by
		 * the hub.
		 */
		const members: TeamBridgeDirectoryMember[] = [];
		let unavailableCount = 0;
		for (const row of payload.members) {
			const parsed = teamBridgeDirectoryMemberSchema.safeParse(row);
			if (parsed.success) {
				members.push(parsed.data);
				continue;
			}
			/*
			 * A row WITH a stable account id is salvaged into the inert state
			 * rather than hidden: one future role/state value must not remove a
			 * person from the directory. Only a row with no usable account id is
			 * genuinely unrenderable, and only that increments the count.
			 */
			const salvaged = salvageDirectoryMember(row);
			if (salvaged) members.push(salvaged);
			else unavailableCount += 1;
		}
		return { ...payload, members, unavailable_count: unavailableCount };
	});
export type TeamBridgeDirectory = z.infer<typeof teamBridgeDirectorySchema>;

/** The status read's identity slice: the signed-in hub account, or null. */
export const teamBridgeIdentitySchema = z
	.object({ account_id: z.string().min(1).nullable().optional() })
	.passthrough();
export type TeamBridgeIdentity = z.infer<typeof teamBridgeIdentitySchema>;

/*
 * The answer to a THREAD read (hub slice TR1): the viewer's new thread state.
 * Every field optional and caught, because the server PR is not merged yet and
 * the client must not fail a successful write over its echo: an answer it
 * cannot read costs only the immediate badge update, and the timeline refetch
 * that follows every read supplies the hub's count instead. `unread_count` is
 * accepted as a spelling of the same number so either TR1 draft parses.
 */
export const teamBridgeThreadReadStateSchema = z
	.object({
		thread_unread_count: z
			.number()
			.int()
			.nonnegative()
			.optional()
			.catch(undefined),
		unread_count: z.number().int().nonnegative().optional().catch(undefined),
		thread_last_read_seq: z
			.number()
			.int()
			.nonnegative()
			.optional()
			.catch(undefined),
	})
	.passthrough();
export type TeamBridgeThreadReadState = z.infer<
	typeof teamBridgeThreadReadStateSchema
>;

export const teamBridgeReadStateSchema = z
	.object({
		conversation_id: id,
		last_read_seq: z.number().int().nonnegative(),
		unread_count: z.number().int().nonnegative(),
		muted: z.boolean(),
		notify: teamBridgeNotifySchema.optional(),
	})
	.passthrough();
export type TeamBridgeReadState = z.infer<typeof teamBridgeReadStateSchema>;

declare const teamBridgeTenantIdBrand: unique symbol;

/**
 * A tenant id that came from a membership row.
 *
 * The brand is what keeps `"all"` out of a tenant slot: `TeamBridgeScope` is
 * `"all" | TeamBridgeTenantId`, so a branch that checks the sentinel narrows to
 * a real tenant id, and `{ tenantId: "all" }` no longer type-checks. It is a
 * compile-time distinction only; the wire still carries the string.
 */
export type TeamBridgeTenantId = string & {
	readonly [teamBridgeTenantIdBrand]: true;
};

/** The two read scopes the desktop route forwards. Writes never accept this. */
export type TeamBridgeReadScope = { tenantId: TeamBridgeTenantId } | "account";

/** One member as the create/add request states it (the wire is snake_case). */
export type TeamBridgeMemberInput = {
	account_id: string;
	kind: "human" | "agent";
	endpoint_id?: string;
	display_label: string;
};

/** Server-owned delivery intent; bodies here are explicit user-authored work,
 * never a desktop inbound-body cache. Terminal rows are absent from list. */
export const teamBridgeScheduledMessageSchema = z
	.object({
		id: id,
		tenant_id: id,
		conversation_id: id,
		// A reply keeps its destination through create, list and reschedule.
		thread_root_id: id.nullish(),
		body: z.string(),
		send_at: z.string().datetime({ offset: true }),
		status: z.enum(["scheduled", "sending"]),
		created_at: z.string().datetime({ offset: true }),
		/*
		 * The hub's edit counter (agent-server #223); absent from an older hub.
		 * `null` is accepted and means "unknown", like absence: a legacy row can
		 * carry an explicit null, and refusing the whole list over it would hide
		 * every schedule.
		 */
		version: z.number().int().nonnegative().nullish(),
		/* Reserved images; descriptors only (not bound to a message, so no bytes). */
		attachments: z.array(teamBridgeAttachmentSchema).max(16).optional(),
		/*
		 * The S2 hub's first shape: reserved ids only. A newer hub sends
		 * `attachments` descriptors beside them (manager decision, round 1); the
		 * descriptors win when present, otherwise each id becomes an id-only
		 * descriptor (no size/geometry), which the scheduled tile draws as
		 * "Preview unavailable" or as this session's in-memory preview. Edits keep
		 * and remove by id either way, so both hub versions behave the same.
		 */
		attachment_ids: z.array(attachmentId).max(16).optional(),
	})
	.transform(({ attachment_ids, ...row }) =>
		row.attachments !== undefined || !attachment_ids?.length
			? row
			: {
					...row,
					attachments: attachment_ids.map((attachmentRef) => ({
						id: attachmentRef,
						mime: "",
						size: 0,
						width: 0,
						height: 0,
						state: "reserved",
					})),
				},
	);
export type TeamBridgeScheduledMessage = z.output<
	typeof teamBridgeScheduledMessageSchema
>;
export const teamBridgeScheduledListSchema = z.object({
	scheduled: z.array(teamBridgeScheduledMessageSchema),
});

/*
 * TEAM BRIDGE CROSSING WIRE SCHEMAS (RFC §3.1-§5.1, agent-server PR #745).
 *
 * Every schema is additive (`.passthrough()`) so forward hub fields survive
 * without breaking older desktop builds. Outbound/inbound policy strings remain
 * open strings at parse time and narrow in the Crossing UI model so a future
 * policy mode degrades cleanly instead of blanking Approvals.
 */

export const teamBridgeCrossingOutboundPolicySchema = z.enum([
	"approval_required",
	"auto_send",
]);
export type TeamBridgeCrossingOutboundPolicy = z.infer<
	typeof teamBridgeCrossingOutboundPolicySchema
>;

export const teamBridgeCrossingInboundPolicySchema = z.enum([
	"auto_engage",
	"approval_required",
]);
export type TeamBridgeCrossingInboundPolicy = z.infer<
	typeof teamBridgeCrossingInboundPolicySchema
>;

export const teamBridgeCrossingSummarySchema = z
	.object({
		pending_incoming_count: z.number().int().nonnegative(),
		pending_outbound_approvals: z.number().int().nonnegative(),
		pending_inbound_approvals: z.number().int().nonnegative(),
	})
	.passthrough();
export type TeamBridgeCrossingSummary = z.infer<
	typeof teamBridgeCrossingSummarySchema
>;

export const teamBridgeCrossingCandidateTenantSchema = z
	.object({
		tenant_id: id,
		tenant_name: z.string(),
		role: z.string(),
		entitled: z.boolean(),
		entitlement_source: z.string().optional(),
		trial_eligible: z.boolean(),
		trial_reason: z.string().optional(),
		trial_days: z.number().int().nonnegative().optional(),
	})
	.passthrough();
export type TeamBridgeCrossingCandidateTenant = z.infer<
	typeof teamBridgeCrossingCandidateTenantSchema
>;

export const teamBridgeCrossingReviewRoleSchema = z.enum([
	"recipient",
	"org_admin",
]);
export type TeamBridgeCrossingReviewRole = z.infer<
	typeof teamBridgeCrossingReviewRoleSchema
>;

export const teamBridgeCrossingEscalatedOrgSchema = z
	.object({
		tenant_id: id,
		tenant_name: z.string().catch(""),
		status: z.string(),
	})
	.passthrough();
export type TeamBridgeCrossingEscalatedOrg = z.infer<
	typeof teamBridgeCrossingEscalatedOrgSchema
>;

export const teamBridgeCrossingRequestSchema = z
	.object({
		id,
		direction: z.string().optional(),
		mode: z.string(),
		source_tenant_id: id,
		source_tenant_name: z.string().optional(),
		source_account_id: id,
		initiator_label: z.string().optional(),
		conversation_id: id.optional(),
		proposed_channel_name: z.string(),
		note: z.string().optional(),
		target_email: z.string().optional(),
		target_tenant_id: id.optional(),
		result_conversation_id: id.optional(),
		status: z.string(),
		existing_external_orgs: z.array(z.string()).optional(),
		/* Additive admin-escalation fields for incoming requests. */
		review_role: teamBridgeCrossingReviewRoleSchema.optional().catch(undefined),
		escalated_tenant_id: id.optional().catch(undefined),
		escalated_tenant_name: z.string().optional().catch(undefined),
		escalated_for_recipient_label: z.string().optional().catch(undefined),
		escalated_for_recipient_email: z.string().optional().catch(undefined),
		escalated_orgs: z
			.array(z.unknown())
			.transform((items) => {
				const valid: TeamBridgeCrossingEscalatedOrg[] = [];
				for (const item of items) {
					const parsed = teamBridgeCrossingEscalatedOrgSchema.safeParse(item);
					if (parsed.success) valid.push(parsed.data);
				}
				return valid;
			})
			.optional()
			.catch(undefined),
		last_sent_at: z.string(),
		resend_count: z.number().int().nonnegative().optional(),
		created_at: z.string(),
		updated_at: z.string(),
		expires_at: z.string(),
		decided_at: z.string().nullable().optional(),
	})
	.passthrough();
export type TeamBridgeCrossingRequest = z.infer<
	typeof teamBridgeCrossingRequestSchema
>;

export const teamBridgeCrossingRequestsResponseSchema = z
	.object({
		requests: z.array(teamBridgeCrossingRequestSchema),
		candidate_tenants: z
			.array(teamBridgeCrossingCandidateTenantSchema)
			.optional(),
	})
	.passthrough();
export type TeamBridgeCrossingRequestsResponse = z.infer<
	typeof teamBridgeCrossingRequestsResponseSchema
>;

export const teamBridgeCrossingAcceptResponseSchema = z
	.object({
		request: teamBridgeCrossingRequestSchema,
		conversation: teamBridgeConversationSchema,
	})
	.passthrough();
export type TeamBridgeCrossingAcceptResponse = z.infer<
	typeof teamBridgeCrossingAcceptResponseSchema
>;

export const teamBridgeCrossingChannelSchema = z
	.object({
		id,
		tenant_id: id,
		local_name: z.string(),
		topic: z.string().optional(),
		status: z.string(),
		tenant_access_state: z.string(),
		tenant_can_post: z.boolean(),
		role: z.string(),
		agent_outbound_policy: z.string(),
		agent_inbound_policy: z.string(),
		connected_tenants: z.array(teamBridgeConnectedTenantSchema),
		own_members: z.array(teamBridgeParticipantSchema),
		external_members: z.array(teamBridgeParticipantSchema),
		created_at: z.string(),
		last_message_at: z.string(),
	})
	.passthrough();
export type TeamBridgeCrossingChannel = z.infer<
	typeof teamBridgeCrossingChannelSchema
>;

export const teamBridgeCrossingChannelsResponseSchema = z
	.object({
		channels: z.array(teamBridgeCrossingChannelSchema),
	})
	.passthrough();
export type TeamBridgeCrossingChannelsResponse = z.infer<
	typeof teamBridgeCrossingChannelsResponseSchema
>;

export const teamBridgeCrossingDisconnectResponseSchema = z
	.object({
		conversation_id: id,
		disconnected_tenant_id: id,
		promoted_host_tenant_id: id.optional(),
	})
	.passthrough();
export type TeamBridgeCrossingDisconnectResponse = z.infer<
	typeof teamBridgeCrossingDisconnectResponseSchema
>;

export const teamBridgeCrossingMentionSchema = z
	.object({
		kind: z.string(),
		account_id: id.optional(),
		endpoint_id: id.optional(),
	})
	.passthrough();

export const teamBridgeCrossingOutboundApprovalSchema = z
	.object({
		id,
		tenant_id: id,
		conversation_id: id,
		channel_name: z.string().optional(),
		owner_account_id: id,
		sender_kind: z.string(),
		actor_endpoint_id: id.optional(),
		agent_name: z.string().optional(),
		via_mcp_client: z.string().optional(),
		via_mcp_client_kind: z.string().optional(),
		body: z.string(),
		body_hash: z.string(),
		thread_root_id: id.optional(),
		mentions: z.array(teamBridgeCrossingMentionSchema).optional(),
		attachment_ids: z.array(z.string()).optional(),
		file_ids: z.array(z.string()).optional(),
		status: z.string(),
		committed_message_id: id.optional(),
		created_at: z.string(),
		expires_at: z.string(),
		decided_at: z.string().nullable().optional(),
	})
	.passthrough();
export type TeamBridgeCrossingOutboundApproval = z.infer<
	typeof teamBridgeCrossingOutboundApprovalSchema
>;

export const teamBridgeCrossingOutboundApprovalsResponseSchema = z
	.object({
		approvals: z.array(teamBridgeCrossingOutboundApprovalSchema),
	})
	.passthrough();
export type TeamBridgeCrossingOutboundApprovalsResponse = z.infer<
	typeof teamBridgeCrossingOutboundApprovalsResponseSchema
>;

export const teamBridgeCrossingOutboundApproveResponseSchema = z
	.object({
		approval: teamBridgeCrossingOutboundApprovalSchema,
		message: teamBridgeMessageSchema,
	})
	.passthrough();
export type TeamBridgeCrossingOutboundApproveResponse = z.infer<
	typeof teamBridgeCrossingOutboundApproveResponseSchema
>;

export const teamBridgeCrossingInboundApprovalSchema = z
	.object({
		id,
		tenant_id: id,
		conversation_id: id,
		channel_name: z.string().optional(),
		message_id: id,
		seq: z.number().int().nonnegative(),
		owner_account_id: id,
		endpoint_ids: z.array(id).optional(),
		sender: teamBridgeMessageSchema.shape.sender.nullable().optional(),
		body_preview: z.string().optional(),
		body: z.string().optional(),
		status: z.string(),
		created_at: z.string(),
		expires_at: z.string(),
		decided_at: z.string().nullable().optional(),
	})
	.passthrough();
export type TeamBridgeCrossingInboundApproval = z.infer<
	typeof teamBridgeCrossingInboundApprovalSchema
>;

export const teamBridgeCrossingInboundApprovalsResponseSchema = z
	.object({
		approvals: z.array(teamBridgeCrossingInboundApprovalSchema),
	})
	.passthrough();
export type TeamBridgeCrossingInboundApprovalsResponse = z.infer<
	typeof teamBridgeCrossingInboundApprovalsResponseSchema
>;
