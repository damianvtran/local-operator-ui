/**
 * The renderer's Team Bridge conversation client.
 *
 * Every call goes through `desktopResult` and therefore through the desktop
 * bearer, the same-origin guard and the shared refusal mapping — never a bare
 * `fetch`. The schemas are parsed at this boundary so the page can rely on the
 * shape it renders; a failure here is the page's error state, not a render
 * crash three components down.
 *
 * Mutations are named for what the user does, not for the HTTP verb: `send`,
 * `startConversation`, `markRead`. The `unread` read is separate and cheap on
 * purpose — it is the one call the sidebar badge makes, and it must never pull
 * a message body.
 */
import {
	type AgentMessagesBoundary,
	type AgentMessagesStatus,
	agentMessagesStatusSchema,
} from "../../../../../shared/agent-messages-contract";
import {
	type TeamBridgeFile,
	teamBridgeFileSchema,
} from "../../../../../shared/team-bridge-contract";
import {
	TEAM_BRIDGE_OWNER_GUARD_UNAVAILABLE,
	type TeamBridgeAttachment,
	type TeamBridgeConversation,
	type TeamBridgeConversationList,
	type TeamBridgeDirectory,
	type TeamBridgeMemberInput,
	type TeamBridgeMessageLookup,
	type TeamBridgeMessagePage,
	type TeamBridgeNotify,
	type TeamBridgeReadScope,
	type TeamBridgeReadState,
	type TeamBridgeThreadPage,
	type TeamBridgeThreadReadState,
	type TeamBridgeUnread,
	type TeamBridgeVaultItemRef,
	teamBridgeAttachmentUploadSchema,
	teamBridgeConversationListSchema,
	teamBridgeConversationSchema,
	teamBridgeDirectorySchema,
	teamBridgeIdentitySchema,
	teamBridgeMessageLookupSchema,
	teamBridgeMessagePageSchema,
	teamBridgeReactionsSchema,
	teamBridgeReadStateSchema,
	teamBridgeScheduledListSchema,
	teamBridgeScheduledMessageSchema,
	teamBridgeThreadPageSchema,
	teamBridgeThreadReadStateSchema,
	teamBridgeTypingHeartbeatSchema,
	teamBridgeTypingStateSchema,
	teamBridgeUnreadSchema,
} from "../../../../../shared/team-bridge-contract";
import {
	browserDraftStorage,
	reconcileDraftAccount,
} from "../../store/team-bridge-draft-account";
import { desktopMedia, desktopResult } from "./desktop-api";

/*
 * A refused attachment upload or fetch, carrying only the HTTP status and the
 * hub's declared code - never the bytes, the id or a filename (D9). The chip
 * maps the status onto its own sentence (`attachmentFailureCopy`), so a
 * machine detail string never reaches the screen.
 */
export class TeamBridgeAttachmentError extends Error {
	readonly status: number | null;
	readonly code?: string;
	constructor(status: number | null, code?: string) {
		super("team bridge attachment request failed");
		this.name = "TeamBridgeAttachmentError";
		this.status = status;
		this.code = code;
	}
}

/** An old runtime cannot atomically bind a private write to its captured author.
 * Fail closed, rather than claiming a renderer status check closes that race.
 * Target tenant is explicit and may differ from the OAuth token's default org. */
export async function teamBridgeWriteOwner(
	accountId: string | undefined,
	tenantId: string | undefined,
) {
	if (!accountId || !tenantId)
		throw new Error("Team Bridge write owner and tenant required");
	const capabilities = await desktopResult<{
		features?: Record<string, number>;
	}>({ op: "capabilities" });
	if ((capabilities.features?.team_bridge_conversation_owner_guard ?? 0) < 1)
		// A plain Error, as before, so existing callers read it unchanged; the
		// code lets a caller say "update the app" instead of offering a retry.
		throw Object.assign(
			new Error("Team Bridge runtime owner guard unavailable"),
			{
				code: TEAM_BRIDGE_OWNER_GUARD_UNAVAILABLE,
			},
		);
	return { expected_account_id: accountId, tenant_id: tenantId };
}

/**
 * The captured account a send must carry, or a loud refusal.
 *
 * `send` requires `expectedAccountId` because every send is owner-guarded: a
 * top-level one is checked by `teamBridgeWriteOwner` and a threaded reply is
 * refused by `desktopRequestSchema` without it. A caller holding a possibly
 * unresolved account therefore fails here, before any request exists, instead
 * of posting as whoever signs in next. Renderer call sites reach this through
 * `useBridgeOwner`/`accountId`, both of which are optional until the account
 * read answers.
 */
export function requireBridgeWriteAccount(
	accountId: string | undefined,
): string {
	if (!accountId) throw new Error("Team Bridge write account required");
	return accountId;
}

/** One wire mention row: `{kind, account_id, endpoint_id?}` (local-operator #3204). */
export type TeamBridgeMentionRow = {
	kind: "human" | "agent";
	account_id: string;
	endpoint_id?: string;
};

export const TeamBridgeApi = {
	async scheduledList(tenantId: string) {
		return teamBridgeScheduledListSchema.parse(
			await desktopResult<unknown>({
				op: "team_bridge.scheduled.list",
				tenant_id: tenantId,
			}),
		);
	},
	async scheduledCreate(input: {
		tenant_id: string;
		conversation_id: string;
		client_ref: string;
		body: string;
		send_at: string;
		/* Staged ids the schedule RESERVES until delivery (D2: send_at + 7 d). */
		attachment_ids?: string[];
		thread_root_id?: string;
		expected_account_id?: string;
	}) {
		if (input.thread_root_id !== undefined)
			requireBridgeWriteAccount(input.expected_account_id);
		return teamBridgeScheduledMessageSchema.parse(
			await desktopResult<unknown>({
				op: "team_bridge.scheduled.create",
				...input,
			}),
		);
	},
	async scheduledUpdate(
		tenantId: string,
		scheduledId: string,
		patch: {
			body?: string;
			send_at?: string;
			attachment_ids?: string[];
			expected_version?: number;
		},
	) {
		return teamBridgeScheduledMessageSchema.parse(
			await desktopResult<unknown>({
				op: "team_bridge.scheduled.update",
				tenant_id: tenantId,
				scheduled_id: scheduledId,
				...patch,
			}),
		);
	},
	async scheduledCancel(tenantId: string, scheduledId: string) {
		return desktopResult<unknown>({
			op: "team_bridge.scheduled.cancel",
			tenant_id: tenantId,
			scheduled_id: scheduledId,
		});
	},
	/**
	 * Who is typing in one conversation (`team_bridge_typing`). One read serves
	 * both panes: each typer carries its `thread_root_id` and the panes filter.
	 */
	async typing(conversationId: string, tenantId: string) {
		return teamBridgeTypingStateSchema.parse(
			await desktopResult<unknown>({
				op: "team_bridge.typing.get",
				conversation_id: conversationId,
				tenant_id: tenantId,
			}),
		);
	},
	/** The typing heartbeat. Owner-guarded: the captured account rides along. */
	async typingSet(target: {
		conversationId: string;
		tenantId: string;
		accountId: string;
		threadRootId?: string | null;
	}) {
		return teamBridgeTypingHeartbeatSchema.parse(
			await desktopResult<unknown>({
				op: "team_bridge.typing.set",
				conversation_id: target.conversationId,
				tenant_id: target.tenantId,
				expected_account_id: target.accountId,
				...(target.threadRootId ? { thread_root_id: target.threadRootId } : {}),
			}),
		);
	},
	/** The explicit stop. Idempotent upstream; the answer is a bodiless 204. */
	async typingClear(target: {
		conversationId: string;
		tenantId: string;
		accountId: string;
		threadRootId?: string | null;
	}) {
		await desktopResult<unknown>({
			op: "team_bridge.typing.clear",
			conversation_id: target.conversationId,
			tenant_id: target.tenantId,
			expected_account_id: target.accountId,
			...(target.threadRootId ? { thread_root_id: target.threadRootId } : {}),
		});
	},
	async react(
		conversationId: string,
		messageId: string,
		emoji: string,
		active: boolean,
		tenantId: string,
		accountId: string,
	) {
		const answer = await desktopResult<unknown>({
			op: "team_bridge.reactions.toggle",
			conversation_id: conversationId,
			message_id: messageId,
			emoji,
			active,
			tenant_id: tenantId,
			expected_account_id: accountId,
		});
		return teamBridgeReactionsSchema.parse(answer);
	},

	/**
	 * The conversation page for one read scope.
	 *
	 * `"account"` is the server's merged read (`scope=account`): active
	 * memberships are derived server-side and every row carries its own
	 * `tenant_id`. A tenant scope names exactly one organization and never sends
	 * a tenant list — no route accepts one.
	 */
	async listConversations(
		scope: TeamBridgeReadScope,
		status?: "archived",
		/** The previous page's `next_cursor`: how the archived view pages ("Load more"). */
		cursor?: string,
	): Promise<TeamBridgeConversationList> {
		const answer = await desktopResult<unknown>({
			op: "team_bridge.conversations.list",
			...(scope === "account"
				? { scope: "account" }
				: { tenant_id: scope.tenantId }),
			// Sent only when asked: the live list's request stays byte-identical.
			...(status ? { status } : {}),
			...(cursor ? { cursor } : {}),
		});
		const page = teamBridgeConversationListSchema.parse(answer);
		/*
		 * A server older than the `status` parameter ignores it and answers the LIVE
		 * list. Filter here so such a server shows an empty archive instead of every
		 * open channel under the "Archived channels" heading.
		 */
		return status
			? {
					...page,
					conversations: page.conversations.filter(
						(row) => row.status === status,
					),
				}
			: page;
	},

	async getConversation(
		conversationId: string,
		tenantId?: string,
	): Promise<TeamBridgeConversation> {
		const answer = await desktopResult<unknown>({
			op: "team_bridge.conversations.get",
			conversation_id: conversationId,
			...(tenantId ? { tenant_id: tenantId } : {}),
		});
		return teamBridgeConversationSchema.parse(answer);
	},

	async startConversation(input: {
		kind: "dm" | "group" | "channel";
		name?: string;
		topic?: string;
		visibility?: "private" | "tenant";
		agentCapable?: boolean;
		members: TeamBridgeMemberInput[];
		tenantId?: string;
		expectedAccountId?: string;
	}): Promise<TeamBridgeConversation> {
		const answer = await desktopResult<unknown>({
			op: "team_bridge.conversations.create",
			...(await teamBridgeWriteOwner(input.expectedAccountId, input.tenantId)),
			kind: input.kind,
			...(input.tenantId ? { tenant_id: input.tenantId } : {}),
			...(input.name ? { name: input.name } : {}),
			...(input.topic ? { topic: input.topic } : {}),
			...(input.visibility ? { visibility: input.visibility } : {}),
			...(input.agentCapable === undefined
				? {}
				: { agent_capable: input.agentCapable }),
			members: input.members,
		});
		return teamBridgeConversationSchema.parse(answer);
	},

	/**
	 * Invite people and agents into an existing group or channel.
	 *
	 * This route creates INVITATIONS, not active access. Humans join themselves;
	 * an agent stays `invited` and muted until its owner accepts through the
	 * separate consent route. The returned conversation is therefore authoritative
	 * about who is active, and this action never follows with a consent write.
	 */
	async addMembers(input: {
		conversationId: string;
		tenantId: string;
		expectedAccountId?: string;
		members: TeamBridgeMemberInput[];
	}): Promise<TeamBridgeConversation> {
		const answer = await desktopResult<unknown>({
			op: "team_bridge.conversations.members.add",
			...(await teamBridgeWriteOwner(input.expectedAccountId, input.tenantId)),
			conversation_id: input.conversationId,
			members: input.members,
		});
		return teamBridgeConversationSchema.parse(answer);
	},

	/** Remove one member; the hub owns administrator and owner-succession rules. */
	async removeMember(input: {
		conversationId: string;
		tenantId: string;
		expectedAccountId?: string;
		accountId: string;
	}): Promise<TeamBridgeConversation> {
		const answer = await desktopResult<unknown>({
			op: "team_bridge.conversations.members.remove",
			...(await teamBridgeWriteOwner(input.expectedAccountId, input.tenantId)),
			conversation_id: input.conversationId,
			account_id: input.accountId,
		});
		return teamBridgeConversationSchema.parse(answer);
	},

	async listMessages(
		conversationId: string,
		options: { tenantId?: string; limit?: number; beforeSeq?: number } = {},
	): Promise<TeamBridgeMessagePage> {
		const answer = await desktopResult<unknown>({
			op: "team_bridge.messages.list",
			conversation_id: conversationId,
			...(options.tenantId ? { tenant_id: options.tenantId } : {}),
			...(options.limit === undefined ? {} : { limit: options.limit }),
			...(options.beforeSeq === undefined
				? {}
				: { before_seq: options.beforeSeq }),
		});
		return teamBridgeMessagePageSchema.parse(answer);
	},

	/** One thread: the root with its rollup and its replies, oldest-first. */
	async listReplies(
		conversationId: string,
		rootId: string,
		options: {
			tenantId: string;
			accountId: string;
			limit?: number;
			afterSeq?: number;
			beforeSeq?: number;
			order?: "asc" | "desc";
		},
	): Promise<TeamBridgeThreadPage> {
		const answer = await desktopResult<unknown>({
			op: "team_bridge.messages.replies",
			conversation_id: conversationId,
			message_id: rootId,
			tenant_id: options.tenantId,
			expected_account_id: options.accountId,
			...(options.limit === undefined ? {} : { limit: options.limit }),
			...(options.afterSeq === undefined
				? {}
				: { after_seq: options.afterSeq }),
			...(options.beforeSeq === undefined
				? {}
				: { before_seq: options.beforeSeq }),
			...(options.order === undefined ? {} : { order: options.order }),
		});
		return teamBridgeThreadPageSchema.parse(answer);
	},

	/** Single-message O(1) lookup: returns `{ root, message }` under the same
	 * captured-account + target-tenant guard as `listReplies`. */
	async getMessage(
		conversationId: string,
		messageId: string,
		options: {
			tenantId: string;
			accountId: string;
		},
	): Promise<TeamBridgeMessageLookup> {
		const answer = await desktopResult<unknown>({
			op: "team_bridge.messages.get",
			conversation_id: conversationId,
			message_id: messageId,
			tenant_id: options.tenantId,
			expected_account_id: options.accountId,
		});
		return teamBridgeMessageLookupSchema.parse(answer);
	},

	async send(
		conversationId: string,
		input: {
			clientRef: string;
			body: string;
			/* REQUIRED, not optional. Every send is owner-guarded now, and a
			 * threaded reply is refused by the request schema without it, so a
			 * caller that dropped the receipt would ship a path that 422s. Making
			 * it required at this boundary means deleting it fails `check-types`
			 * instead of failing at runtime on the reply the user just typed. */
			expectedAccountId: string;
			tenantId?: string;
			/* Set to reply in that root's thread; omitted for a channel-level post. */
			threadRootId?: string;
			/* Staged uploads this message binds. Omitted (never `[]`) when text-only,
			   so a text-only send stays byte-identical for an older hub. */
			attachmentIds?: readonly string[];
			files?: readonly string[];
			/* Vault credential pill refs (`{vault_id, item_id}` only, max 10). Omitted
			   when empty so non-Vault sends remain byte-identical for older hubs. */
			vaultItems?: readonly TeamBridgeVaultItemRef[];
			/* Structured @-mentions (`team_bridge_send_mentions`). The caller
			   gates on the capability; omitted when empty, like the images. */
			mentions?: readonly TeamBridgeMentionRow[];
		},
	): Promise<unknown> {
		return desktopResult<unknown>({
			op: "team_bridge.messages.send",
			// Threads retain the renderer fence, but are not advertised by the
			// conversation-owner capability until their runtime feature adopts it.
			...(!input.threadRootId
				? await teamBridgeWriteOwner(input.expectedAccountId, input.tenantId)
				: {}),
			conversation_id: conversationId,
			client_ref: input.clientRef,
			body: input.body,
			/* A threaded reply REQUIRES the captured owner: `desktopRequestSchema`
			 * refuses `thread_root_id` without `expected_account_id`, so a caller
			 * that forgets it fails before main opens a socket rather than posting
			 * the reply as whoever signs in next. A top-level send reaches the same
			 * field through `teamBridgeWriteOwner` above. */
			...(input.expectedAccountId
				? { expected_account_id: input.expectedAccountId }
				: {}),
			...(input.tenantId ? { tenant_id: input.tenantId } : {}),
			...(input.threadRootId ? { thread_root_id: input.threadRootId } : {}),
			...(input.attachmentIds?.length
				? { attachment_ids: [...input.attachmentIds] }
				: {}),
			...(input.files?.length ? { files: [...input.files] } : {}),
			...(input.vaultItems?.length
				? {
						vault_items: input.vaultItems.map(({ vault_id, item_id }) => ({
							vault_id,
							item_id,
						})),
					}
				: {}),
			...(input.mentions?.length ? { mentions: [...input.mentions] } : {}),
		});
	},

	/**
	 * Stage one already-bounded image in a conversation. The bytes go through
	 * main's bearer relay as a raw body; the answer is a STAGED descriptor that
	 * a send or schedule binds. The hub dedupes identical bytes to the same id,
	 * so retrying a chip after a lost answer cannot stage twice.
	 */
	async uploadAttachment(
		tenantId: string,
		conversationId: string,
		bytes: Uint8Array,
		expectedAccountId: string,
	): Promise<TeamBridgeAttachment> {
		const answer = await desktopMedia(
			{
				op: "team_bridge.attachment.upload",
				tenantId,
				conversationId,
				expectedAccountId,
			},
			bytes,
		);
		if (answer.kind !== "json")
			throw new TeamBridgeAttachmentError(
				answer.kind === "error" ? answer.status : null,
				answer.kind === "error" ? answer.code : undefined,
			);
		// The runtime wraps the hub's `{attachment}` in its house CRUD envelope
		// (`{status, message, result}`), like every other relay JSON answer.
		const body = answer.body as { result?: unknown } | null;
		return teamBridgeAttachmentUploadSchema.parse(
			body && typeof body === "object" && "result" in body ? body.result : body,
		).attachment;
	},

	/** Human generic-file upload, deliberately separate from image preparation.
	 * The runtime negotiates S3a headers; bytes remain opaque and never use the
	 * unregistered download scaffold. Only a subsequent `files` send binds it. */
	async uploadFile(
		tenantId: string,
		conversationId: string,
		bytes: Uint8Array,
		expectedAccountId: string,
		fileName: string,
	): Promise<TeamBridgeFile> {
		const answer = await desktopMedia(
			{
				op: "team_bridge.attachment.upload",
				tenantId,
				conversationId,
				expectedAccountId,
				mode: "file",
				fileName,
			},
			bytes,
		);
		if (answer.kind !== "json")
			throw new TeamBridgeAttachmentError(
				answer.kind === "error" ? answer.status : null,
				answer.kind === "error" ? answer.code : undefined,
			);
		const body = answer.body as { result?: unknown } | null;
		const payload =
			body && typeof body === "object" && "result" in body ? body.result : body;
		return teamBridgeFileSchema.parse((payload as { file?: unknown })?.file);
	},

	/** Discard a staged upload the author removed. Idempotent on the hub. */
	async deleteAttachment(
		tenantId: string,
		conversationId: string,
		attachmentId: string,
		expectedAccountId: string,
	): Promise<unknown> {
		return desktopResult<unknown>({
			op: "team_bridge.attachments.delete",
			tenant_id: tenantId,
			expected_account_id: expectedAccountId,
			conversation_id: conversationId,
			attachment_id: attachmentId,
		});
	},

	/**
	 * One bound attachment's bytes, member-gated on the hub. Main refuses any
	 * answer that is not png/jpeg, so the blob built from this is a picture.
	 */
	async attachmentBytes(input: {
		tenantId: string;
		conversationId: string;
		messageId: string;
		attachmentId: string;
		expectedAccountId: string;
	}): Promise<{ data: Uint8Array; mimeType: string }> {
		const answer = await desktopMedia(
			{ op: "team_bridge.attachment", ...input },
			null,
		);
		if (answer.kind !== "bytes")
			throw new TeamBridgeAttachmentError(
				answer.kind === "error" ? answer.status : null,
				answer.kind === "error" ? answer.code : undefined,
			);
		return { data: answer.data, mimeType: answer.mimeType };
	},

	/**
	 * One bound GENERIC FILE's opaque bytes (core #3521's `?mode=file`). Same
	 * route and gates as the picture read: tenant, membership, binding and the
	 * captured-owner receipt. Main accepts exactly `application/octet-stream`
	 * up to 25 MiB (413 above that ceiling). Save uses the opaque bytes; a
	 * member preview must explicitly validate them before local rendering.
	 */
	async fileBytes(input: {
		tenantId: string;
		conversationId: string;
		messageId: string;
		attachmentId: string;
		expectedAccountId: string;
	}): Promise<Uint8Array> {
		const answer = await desktopMedia(
			{ op: "team_bridge.attachment", mode: "file", ...input },
			null,
		);
		if (
			answer.kind !== "bytes" ||
			answer.mimeType !== "application/octet-stream"
		)
			throw new TeamBridgeAttachmentError(
				answer.kind === "error" ? answer.status : 422,
				answer.kind === "error" ? answer.code : undefined,
			);
		return answer.data;
	},

	/**
	 * Typed seam for private avatar derivatives through core's binary hub relay;
	 * never use the local desktop bearer on the directory's hub URL. The receipt
	 * captures the commissioning viewer. Old-runtime 404s remain safe fallbacks.
	 */
	async avatarBytes(input: {
		expectedAccountId: string;
		accountId: string;
		hash: string;
		size: 64 | 256;
	}): Promise<{ data: Uint8Array; mimeType: string }> {
		const answer = await desktopMedia(
			{ op: "team_bridge.avatar", ...input },
			null,
		);
		if (answer.kind !== "bytes")
			throw new TeamBridgeAttachmentError(
				answer.kind === "error" ? answer.status : null,
				answer.kind === "error" ? answer.code : undefined,
			);
		return { data: answer.data, mimeType: answer.mimeType };
	},

	/**
	 * An agent's own picture through core's closed ENDPOINT relay. A separate
	 * method (not an `accountId` that happens to be an endpoint) so an agent
	 * picture and an account picture can never be requested through one shape.
	 */
	async endpointAvatarBytes(input: {
		expectedAccountId: string;
		endpointId: string;
		hash: string;
		size: 64 | 256;
	}): Promise<{ data: Uint8Array; mimeType: string }> {
		const answer = await desktopMedia(
			{ op: "team_bridge.endpoint_avatar", ...input },
			null,
		);
		if (answer.kind !== "bytes")
			throw new TeamBridgeAttachmentError(
				answer.kind === "error" ? answer.status : null,
				answer.kind === "error" ? answer.code : undefined,
			);
		return { data: answer.data, mimeType: answer.mimeType };
	},

	async markRead(
		conversationId: string,
		input: {
			seq?: number;
			muted?: boolean;
			tenantId?: string;
			expectedAccountId?: string;
		},
	): Promise<TeamBridgeReadState> {
		const answer = await desktopResult<unknown>({
			op: "team_bridge.read",
			...(await teamBridgeWriteOwner(input.expectedAccountId, input.tenantId)),
			conversation_id: conversationId,
			...(input.tenantId ? { tenant_id: input.tenantId } : {}),
			...(input.seq === undefined ? {} : { seq: input.seq }),
			...(input.muted === undefined ? {} : { muted: input.muted }),
		});
		return teamBridgeReadStateSchema.parse(answer);
	},

	/**
	 * Acknowledge a THREAD's replies up to `seq` (hub slice TR1). Owner-guarded
	 * like every write: the receipt is required, so the hub refuses a read
	 * replayed under another signed-in account. The answer is the viewer's new
	 * thread state, parsed leniently (see `teamBridgeThreadReadStateSchema`):
	 * its count is what the thread row shows the moment the read lands.
	 */
	async markThreadRead(
		conversationId: string,
		rootId: string,
		input: { seq: number; tenantId: string; expectedAccountId: string },
	): Promise<TeamBridgeThreadReadState> {
		const answer = await desktopResult<unknown>({
			op: "team_bridge.thread_read",
			conversation_id: conversationId,
			message_id: rootId,
			tenant_id: input.tenantId,
			expected_account_id: input.expectedAccountId,
			seq: input.seq,
		});
		const parsed = teamBridgeThreadReadStateSchema.safeParse(answer ?? {});
		return parsed.success ? parsed.data : {};
	},

	/**
	 * The signed-in hub account id, from the existing status read. The page
	 * needs it to tell "mine" from "theirs" (own-message alignment and a DM's
	 * title); it is the one identity the bridge surface already publishes, and
	 * this reads it rather than inventing a second notion of self.
	 */
	async identity(): Promise<string | null> {
		const answer = await desktopResult<unknown>({
			op: "agent_messages.status",
			boundary: "surface_open",
		});
		const parsed = teamBridgeIdentitySchema.parse(answer);
		// Nullable: a denied or absent storage must not fail the identity read.
		reconcileDraftAccount(browserDraftStorage(), parsed);
		return parsed.account_id ?? null;
	},

	/**
	 * The unread read. `"account"` returns the one aggregate the badge spends
	 * (total plus per-org rows); a tenant scope returns that org's rows. The
	 * desktop route forwards `scope=account` and never invents a client list.
	 */
	async unread(scope: TeamBridgeReadScope): Promise<TeamBridgeUnread> {
		const answer = await desktopResult<unknown>({
			op: "team_bridge.unread",
			...(scope === "account"
				? { scope: "account" }
				: { tenant_id: scope.tenantId }),
		});
		return teamBridgeUnreadSchema.parse(answer);
	},

	/**
	 * One organization's active people, with their bridge eligibility.
	 *
	 * The tenant is REQUIRED, not optional: the rail's People section only
	 * exists under a selected organization, and an absent tenant would make the
	 * server resolve its own default — the one way this read could show the
	 * wrong organization's roster. Parsing the answer here means a malformed
	 * directory is the section's own error state, never a crash in a row.
	 */
	async directory(tenantId: string): Promise<TeamBridgeDirectory> {
		const answer = await desktopResult<unknown>({
			op: "team_bridge.directory",
			tenant_id: tenantId,
		});
		return teamBridgeDirectorySchema.parse(answer);
	},

	/**
	 * The bridge's platform state, parsed with the SAME schema the settings
	 * surface uses: one status payload, two op spellings. The page reads this
	 * for the plan/sign-in cue; `identity()` still reads the account id through
	 * the settings op because the notification watcher depends on that exact
	 * cache entry.
	 */
	async status(boundary?: AgentMessagesBoundary): Promise<AgentMessagesStatus> {
		const answer = await desktopResult<unknown>({
			op: "team_bridge.status",
			...(boundary ? { boundary } : {}),
		});
		const parsed = agentMessagesStatusSchema.parse(answer);
		// Nullable: a denied or absent storage must not fail the status read.
		reconcileDraftAccount(browserDraftStorage(), parsed);
		return parsed;
	},

	async setArchived(
		conversationId: string,
		archive: boolean,
		tenantId?: string,
		expectedAccountId?: string,
	): Promise<unknown> {
		return desktopResult<unknown>({
			op: "team_bridge.conversations.lifecycle",
			conversation_id: conversationId,
			action: archive ? "archive" : "unarchive",
			...(await teamBridgeWriteOwner(expectedAccountId, tenantId)),
		});
	},

	/**
	 * Rename a channel or group. Answers the updated conversation (the hub's
	 * GET-conversation shape); the same name is a 200 no-op. The refusals the
	 * rename dialog names come back as `DesktopControlError` codes:
	 * `conversation_name_taken` (409, `details.name`), `conversation_archived`
	 * (409), 403, and 400 `field=name`. Carries the captured-owner receipt like
	 * every conversation write; the contract route puts it in the request BODY
	 * beside `name` (the daemon refuses a query receipt on rename).
	 */
	/** One atomic metadata edit; never route a topic through legacy rename. */
	async update(
		conversationId: string,
		patch: { name?: string; topic?: string },
		tenantId: string,
		expectedAccountId: string,
	): Promise<TeamBridgeConversation> {
		const answer = await desktopResult<unknown>({
			op: "team_bridge.conversations.update",
			conversation_id: conversationId,
			...patch,
			...(await teamBridgeWriteOwner(expectedAccountId, tenantId)),
			tenant_id: tenantId,
			expected_account_id: expectedAccountId,
		});
		const served = teamBridgeConversationSchema.parse(answer);
		if (served.id !== conversationId || served.tenant_id !== tenantId)
			throw new Error("Team Bridge metadata response target mismatch");
		return served;
	},

	/**
	 * Edit one of the signed-in person's own messages. Answers the hub's edit
	 * response (`{message, revision}`), passed through unparsed: the caller only
	 * needs to know it landed and then re-reads history, which is parsed there.
	 * Refusals arrive as `DesktopControlError` codes the editor words:
	 * `edit_not_permitted` (403), `edit_window_closed` / `edit_conflict` (409).
	 * An unchanged body is the hub's 200 no-op.
	 */
	async editMessage(input: {
		conversationId: string;
		messageId: string;
		body: string;
		expectedRevision: number;
		clientRef: string;
		tenantId: string;
		expectedAccountId: string;
	}): Promise<unknown> {
		return desktopResult<unknown>({
			op: "team_bridge.messages.edit",
			conversation_id: input.conversationId,
			message_id: input.messageId,
			body: input.body,
			expected_revision: input.expectedRevision,
			client_ref: input.clientRef,
			...(await teamBridgeWriteOwner(input.expectedAccountId, input.tenantId)),
		});
	},

	async rename(
		conversationId: string,
		name: string,
		tenantId?: string,
		expectedAccountId?: string,
	): Promise<unknown> {
		return desktopResult<unknown>({
			op: "team_bridge.conversations.rename",
			conversation_id: conversationId,
			name,
			...(await teamBridgeWriteOwner(expectedAccountId, tenantId)),
		});
	},

	/**
	 * PERMANENTLY delete an ARCHIVED conversation. Irreversible.
	 *
	 * Carries the captured-owner receipt like every conversation write, so the call
	 * is refused before dispatch if the signed-in account changed since the person
	 * confirmed. The server decides who may delete and refuses an open or built-in
	 * conversation; a repeat after completion answers `conversation_not_found`.
	 */
	async deleteConversation(
		conversationId: string,
		tenantId?: string,
		expectedAccountId?: string,
	): Promise<unknown> {
		return desktopResult<unknown>({
			op: "team_bridge.conversations.delete",
			conversation_id: conversationId,
			...(await teamBridgeWriteOwner(expectedAccountId, tenantId)),
		});
	},

	async leave(
		conversationId: string,
		tenantId?: string,
		expectedAccountId?: string,
	): Promise<unknown> {
		return desktopResult<unknown>({
			op: "team_bridge.conversations.lifecycle",
			conversation_id: conversationId,
			action: "leave",
			...(await teamBridgeWriteOwner(expectedAccountId, tenantId)),
		});
	},

	/**
	 * Join a discoverable channel, or accept an invitation.
	 *
	 * `tenantId` is the selected row's own organization, not the rail scope: in
	 * the merged view the scope is "all", and a join without a tenant would be
	 * resolved by whatever the server treats as default — the one way a row
	 * could be joined in the wrong organization. The server answer is the
	 * joined conversation, so the caller can parse it rather than guess.
	 */
	async join(
		conversationId: string,
		tenantId?: string,
		expectedAccountId?: string,
	): Promise<TeamBridgeConversation> {
		const answer = await desktopResult<unknown>({
			op: "team_bridge.conversations.join",
			...(await teamBridgeWriteOwner(expectedAccountId, tenantId)),
			conversation_id: conversationId,
			...(tenantId ? { tenant_id: tenantId } : {}),
		});
		return teamBridgeConversationSchema.parse(answer);
	},

	/**
	 * Leave one conversation as the signed-in person (members panel "Leave").
	 *
	 * Its own op rather than `leave()` above (the lifecycle action), so the
	 * panel's answer and refusal have one shape. `tenantId` feeds core's owner
	 * receipt only: the hub's leave handler ignores a tenant and resolves the
	 * caller's first active membership, so leaving a conversation in another
	 * organization comes back as a not-found refusal, not a routed leave
	 * (review round 1, R2).
	 * Re-entry after leaving needs a fresh invitation (core's route docstring).
	 */
	async leaveConversation(input: {
		conversationId: string;
		tenantId: string;
		expectedAccountId?: string;
	}): Promise<unknown> {
		return desktopResult<unknown>({
			op: "team_bridge.conversations.leave",
			...(await teamBridgeWriteOwner(input.expectedAccountId, input.tenantId)),
			conversation_id: input.conversationId,
		});
	},

	/**
	 * Take the caller's OWN ACTIVE agent out of a conversation (consent
	 * `withdraw`, agent-server #227). Withdraw is not consent, so it sends no
	 * `consent_version`. `endpointId` pins which of the owner's agents leaves
	 * when the participant row carries one; without it the hub resolves the
	 * owner's single agent row, and refuses `rule=ambiguous` if there are two.
	 */
	async withdrawAgent(input: {
		conversationId: string;
		accountId: string;
		tenantId: string;
		endpointId?: string;
	}): Promise<TeamBridgeConversation> {
		const answer = await desktopResult<unknown>({
			op: "team_bridge.conversations.consent",
			...(await teamBridgeWriteOwner(input.accountId, input.tenantId)),
			conversation_id: input.conversationId,
			account_id: input.accountId,
			decision: "withdraw",
			...(input.endpointId ? { endpoint_id: input.endpointId } : {}),
		});
		return teamBridgeConversationSchema.parse(answer);
	},

	/**
	 * Answer an invitation for the caller's OWN agent (agent-server `Consent`).
	 *
	 * An agent added to a channel or group stays `invited` until its owner
	 * answers; this is the only transition that makes it `active`, and the agent
	 * can never take it for itself. `accountId` is the owner's account (the hub
	 * refuses any other with `agent_not_permitted`), and the owner guard rides
	 * along so a request started under one account cannot land under another.
	 * The answer is the conversation's post-state; this request names only the
	 * decision, never a notification level: the hub activates the agent at its
	 * own default (`all` since wake-on-every-message), and the owner narrows it
	 * afterwards through `setAgentNotify`.
	 */
	async answerAgentInvitation(input: {
		conversationId: string;
		accountId: string;
		tenantId: string;
		decision: "accept" | "decline";
		consentVersion: string;
		/** Pins one of the owner's agent rows (members panel); optional. */
		endpointId?: string;
	}): Promise<TeamBridgeConversation> {
		const answer = await desktopResult<unknown>({
			op: "team_bridge.conversations.consent",
			...(await teamBridgeWriteOwner(input.accountId, input.tenantId)),
			conversation_id: input.conversationId,
			account_id: input.accountId,
			decision: input.decision,
			consent_version: input.consentVersion,
			...(input.endpointId ? { endpoint_id: input.endpointId } : {}),
		});
		return teamBridgeConversationSchema.parse(answer);
	},

	/**
	 * Set one conversation's notification register.
	 *
	 * The desktop op rides the read route's `notify` field (agent-server #148)
	 * and deliberately sends no `seq`: choosing a level must not move the read
	 * cursor. The server's answer is the read post-state, which carries the
	 * canonical `muted` flag this client derives from the same value.
	 */
	async setNotify(
		conversationId: string,
		notify: TeamBridgeNotify,
		tenantId?: string,
		expectedAccountId?: string,
	): Promise<TeamBridgeReadState> {
		const answer = await desktopResult<unknown>({
			op: "team_bridge.conversations.notify",
			...(await teamBridgeWriteOwner(expectedAccountId, tenantId)),
			conversation_id: conversationId,
			...(tenantId ? { tenant_id: tenantId } : {}),
			notify,
		});
		return teamBridgeReadStateSchema.parse(answer);
	},

	/**
	 * Set how often the OWNER'S OWN AGENT is woken in one conversation.
	 *
	 * Distinct from `setNotify`, which is the reader's own banner register: this
	 * writes the agent member's level, which the hub reads to decide whether a
	 * non-mention message wakes the agent at all (`all`), only an @-mention or a
	 * reply in a thread it follows does (`mention`), or nothing does, not even
	 * an @-mention (`mute`). The runtime resolves the owner's
	 * agent endpoint, so the renderer never names one. The answer is the
	 * conversation's post-state, whose agent row carries the effective level.
	 */
	async setAgentNotify(input: {
		conversationId: string;
		tenantId: string;
		accountId: string;
		notify: TeamBridgeNotify;
	}): Promise<TeamBridgeConversation> {
		const answer = await desktopResult<unknown>({
			op: "team_bridge.conversations.agent_notify",
			...(await teamBridgeWriteOwner(input.accountId, input.tenantId)),
			conversation_id: input.conversationId,
			notify: input.notify,
		});
		return teamBridgeConversationSchema.parse(answer);
	},
};
