/**
 * Renderer client for Team Bridge Crossing (`/v1/desktop/team-bridge/crossing/*`).
 *
 * Every call flows through `desktopResult` (Electron IPC -> bearer-authenticated
 * daemon HTTP) and parses its answer with the Zod wire schemas in
 * `src/shared/team-bridge-contract.ts` so older daemons or malformed responses
 * degrade cleanly instead of crashing the UI.
 */
import {
	type TeamBridgeCrossingAcceptResponse,
	type TeamBridgeCrossingChannel,
	type TeamBridgeCrossingChannelsResponse,
	type TeamBridgeCrossingDisconnectResponse,
	type TeamBridgeCrossingInboundApproval,
	type TeamBridgeCrossingInboundApprovalsResponse,
	type TeamBridgeCrossingInboundPolicy,
	type TeamBridgeCrossingOutboundApproval,
	type TeamBridgeCrossingOutboundApprovalsResponse,
	type TeamBridgeCrossingOutboundApproveResponse,
	type TeamBridgeCrossingOutboundPolicy,
	type TeamBridgeCrossingRequest,
	type TeamBridgeCrossingRequestsResponse,
	type TeamBridgeCrossingSummary,
	type TeamBridgeMemberInput,
	teamBridgeCrossingAcceptResponseSchema,
	teamBridgeCrossingChannelSchema,
	teamBridgeCrossingChannelsResponseSchema,
	teamBridgeCrossingDisconnectResponseSchema,
	teamBridgeCrossingInboundApprovalSchema,
	teamBridgeCrossingInboundApprovalsResponseSchema,
	teamBridgeCrossingOutboundApprovalSchema,
	teamBridgeCrossingOutboundApprovalsResponseSchema,
	teamBridgeCrossingOutboundApproveResponseSchema,
	teamBridgeCrossingRequestSchema,
	teamBridgeCrossingRequestsResponseSchema,
	teamBridgeCrossingSummarySchema,
} from "../../../../../shared/team-bridge-contract";
import { desktopResult } from "./desktop-api";

export const TeamBridgeCrossingApi = {
	async summary(accountId?: string): Promise<TeamBridgeCrossingSummary> {
		return teamBridgeCrossingSummarySchema.parse(
			await desktopResult<unknown>({
				op: "team_bridge.crossing.summary",
				...(accountId ? { expected_account_id: accountId } : {}),
			}),
		);
	},

	async listRequests(
		params: {
			accountId?: string;
			direction?: "incoming" | "outgoing";
			status?:
				| "pending"
				| "accepted"
				| "declined"
				| "withdrawn"
				| "expired"
				| "canceled";
			tenantId?: string;
			limit?: number;
		} = {},
	): Promise<TeamBridgeCrossingRequestsResponse> {
		return teamBridgeCrossingRequestsResponseSchema.parse(
			await desktopResult<unknown>({
				op: "team_bridge.crossing.requests.list",
				...(params.accountId ? { expected_account_id: params.accountId } : {}),
				...(params.direction ? { direction: params.direction } : {}),
				...(params.status ? { status: params.status } : {}),
				...(params.tenantId ? { tenant_id: params.tenantId } : {}),
				...(params.limit !== undefined ? { limit: params.limit } : {}),
			}),
		);
	},

	async createRequest(input: {
		accountId?: string;
		tenantId?: string;
		mode: "new_channel" | "existing_channel";
		conversationId?: string;
		targetEmail: string;
		proposedChannelName?: string;
		proposedTopic?: string;
		note?: string;
	}): Promise<TeamBridgeCrossingRequest> {
		return teamBridgeCrossingRequestSchema.parse(
			await desktopResult<unknown>({
				op: "team_bridge.crossing.requests.create",
				...(input.accountId ? { expected_account_id: input.accountId } : {}),
				...(input.tenantId ? { tenant_id: input.tenantId } : {}),
				mode: input.mode,
				...(input.conversationId
					? { conversation_id: input.conversationId }
					: {}),
				target_email: input.targetEmail,
				...(input.proposedChannelName !== undefined
					? { proposed_channel_name: input.proposedChannelName }
					: {}),
				...(input.proposedTopic !== undefined
					? { proposed_topic: input.proposedTopic }
					: {}),
				...(input.note !== undefined ? { note: input.note } : {}),
			}),
		);
	},

	async acceptRequest(input: {
		accountId?: string;
		requestId: string;
		tenantId: string;
		channelName?: string;
	}): Promise<TeamBridgeCrossingAcceptResponse> {
		return teamBridgeCrossingAcceptResponseSchema.parse(
			await desktopResult<unknown>({
				op: "team_bridge.crossing.requests.accept",
				...(input.accountId ? { expected_account_id: input.accountId } : {}),
				request_id: input.requestId,
				tenant_id: input.tenantId,
				...(input.channelName !== undefined
					? { channel_name: input.channelName }
					: {}),
			}),
		);
	},

	async declineRequest(input: {
		accountId?: string;
		requestId: string;
		tenantId?: string;
	}): Promise<TeamBridgeCrossingRequest> {
		return teamBridgeCrossingRequestSchema.parse(
			await desktopResult<unknown>({
				op: "team_bridge.crossing.requests.decline",
				...(input.accountId ? { expected_account_id: input.accountId } : {}),
				...(input.tenantId ? { tenant_id: input.tenantId } : {}),
				request_id: input.requestId,
			}),
		);
	},

	async withdrawRequest(input: {
		accountId?: string;
		tenantId?: string;
		requestId: string;
	}): Promise<unknown> {
		return desktopResult<unknown>({
			op: "team_bridge.crossing.requests.withdraw",
			...(input.accountId ? { expected_account_id: input.accountId } : {}),
			...(input.tenantId ? { tenant_id: input.tenantId } : {}),
			request_id: input.requestId,
		});
	},

	async resendRequest(input: {
		accountId?: string;
		tenantId?: string;
		requestId: string;
	}): Promise<TeamBridgeCrossingRequest> {
		return teamBridgeCrossingRequestSchema.parse(
			await desktopResult<unknown>({
				op: "team_bridge.crossing.requests.resend",
				...(input.accountId ? { expected_account_id: input.accountId } : {}),
				...(input.tenantId ? { tenant_id: input.tenantId } : {}),
				request_id: input.requestId,
			}),
		);
	},

	async listChannels(
		params: {
			accountId?: string;
			tenantId?: string;
			status?: "open" | "archived";
			limit?: number;
		} = {},
	): Promise<TeamBridgeCrossingChannelsResponse> {
		return teamBridgeCrossingChannelsResponseSchema.parse(
			await desktopResult<unknown>({
				op: "team_bridge.crossing.channels.list",
				...(params.accountId ? { expected_account_id: params.accountId } : {}),
				...(params.tenantId ? { tenant_id: params.tenantId } : {}),
				...(params.status ? { status: params.status } : {}),
				...(params.limit !== undefined ? { limit: params.limit } : {}),
			}),
		);
	},

	async getChannel(
		conversationId: string,
		params: { accountId?: string; tenantId?: string } = {},
	): Promise<TeamBridgeCrossingChannel> {
		return teamBridgeCrossingChannelSchema.parse(
			await desktopResult<unknown>({
				op: "team_bridge.crossing.channels.get",
				conversation_id: conversationId,
				...(params.accountId ? { expected_account_id: params.accountId } : {}),
				...(params.tenantId ? { tenant_id: params.tenantId } : {}),
			}),
		);
	},

	async updateChannel(input: {
		accountId?: string;
		tenantId?: string;
		conversationId: string;
		localName?: string;
		topic?: string | null;
	}): Promise<TeamBridgeCrossingChannel> {
		return teamBridgeCrossingChannelSchema.parse(
			await desktopResult<unknown>({
				op: "team_bridge.crossing.channels.update",
				conversation_id: input.conversationId,
				...(input.accountId ? { expected_account_id: input.accountId } : {}),
				...(input.tenantId ? { tenant_id: input.tenantId } : {}),
				...(input.localName !== undefined
					? { local_name: input.localName }
					: {}),
				...(input.topic !== undefined ? { topic: input.topic } : {}),
			}),
		);
	},

	async updatePolicy(input: {
		accountId?: string;
		tenantId?: string;
		conversationId: string;
		agentOutboundPolicy?: TeamBridgeCrossingOutboundPolicy;
		agentInboundPolicy?: TeamBridgeCrossingInboundPolicy;
	}): Promise<TeamBridgeCrossingChannel> {
		return teamBridgeCrossingChannelSchema.parse(
			await desktopResult<unknown>({
				op: "team_bridge.crossing.channels.policy",
				conversation_id: input.conversationId,
				...(input.accountId ? { expected_account_id: input.accountId } : {}),
				...(input.tenantId ? { tenant_id: input.tenantId } : {}),
				...(input.agentOutboundPolicy !== undefined
					? { agent_outbound_policy: input.agentOutboundPolicy }
					: {}),
				...(input.agentInboundPolicy !== undefined
					? { agent_inbound_policy: input.agentInboundPolicy }
					: {}),
			}),
		);
	},

	async addMembers(input: {
		accountId?: string;
		tenantId?: string;
		conversationId: string;
		members: TeamBridgeMemberInput[];
	}): Promise<TeamBridgeCrossingChannel> {
		return teamBridgeCrossingChannelSchema.parse(
			await desktopResult<unknown>({
				op: "team_bridge.crossing.channels.members.add",
				conversation_id: input.conversationId,
				...(input.accountId ? { expected_account_id: input.accountId } : {}),
				...(input.tenantId ? { tenant_id: input.tenantId } : {}),
				members: input.members,
			}),
		);
	},

	async removeMember(input: {
		accountId?: string;
		tenantId?: string;
		conversationId: string;
		memberAccountId: string;
		endpointId?: string;
	}): Promise<TeamBridgeCrossingChannel> {
		return teamBridgeCrossingChannelSchema.parse(
			await desktopResult<unknown>({
				op: "team_bridge.crossing.channels.members.remove",
				conversation_id: input.conversationId,
				account_id: input.memberAccountId,
				...(input.accountId ? { expected_account_id: input.accountId } : {}),
				...(input.tenantId ? { tenant_id: input.tenantId } : {}),
				...(input.endpointId ? { endpoint_id: input.endpointId } : {}),
			}),
		);
	},

	async disconnectChannel(input: {
		accountId?: string;
		tenantId?: string;
		conversationId: string;
		targetTenantId?: string;
	}): Promise<TeamBridgeCrossingDisconnectResponse> {
		return teamBridgeCrossingDisconnectResponseSchema.parse(
			await desktopResult<unknown>({
				op: "team_bridge.crossing.channels.disconnect",
				conversation_id: input.conversationId,
				...(input.accountId ? { expected_account_id: input.accountId } : {}),
				...(input.tenantId ? { tenant_id: input.tenantId } : {}),
				...(input.targetTenantId
					? { target_tenant_id: input.targetTenantId }
					: {}),
			}),
		);
	},

	async listOutboundApprovals(
		params: {
			accountId?: string;
			status?: "pending" | "approved" | "rejected" | "expired" | "canceled";
			tenantId?: string;
			conversationId?: string;
			limit?: number;
		} = {},
	): Promise<TeamBridgeCrossingOutboundApprovalsResponse> {
		return teamBridgeCrossingOutboundApprovalsResponseSchema.parse(
			await desktopResult<unknown>({
				op: "team_bridge.crossing.outbound_approvals.list",
				...(params.accountId ? { expected_account_id: params.accountId } : {}),
				...(params.status ? { status: params.status } : {}),
				...(params.tenantId ? { tenant_id: params.tenantId } : {}),
				...(params.conversationId
					? { conversation_id: params.conversationId }
					: {}),
				...(params.limit !== undefined ? { limit: params.limit } : {}),
			}),
		);
	},

	async approveOutbound(input: {
		accountId?: string;
		approvalId: string;
		body?: string;
	}): Promise<TeamBridgeCrossingOutboundApproveResponse> {
		return teamBridgeCrossingOutboundApproveResponseSchema.parse(
			await desktopResult<unknown>({
				op: "team_bridge.crossing.outbound_approvals.approve",
				approval_id: input.approvalId,
				...(input.accountId ? { expected_account_id: input.accountId } : {}),
				...(input.body !== undefined ? { body: input.body } : {}),
			}),
		);
	},

	async rejectOutbound(input: {
		accountId?: string;
		approvalId: string;
	}): Promise<TeamBridgeCrossingOutboundApproval> {
		return teamBridgeCrossingOutboundApprovalSchema.parse(
			await desktopResult<unknown>({
				op: "team_bridge.crossing.outbound_approvals.reject",
				approval_id: input.approvalId,
				...(input.accountId ? { expected_account_id: input.accountId } : {}),
			}),
		);
	},

	async listInboundApprovals(
		params: {
			accountId?: string;
			status?: "pending" | "released" | "discarded" | "expired";
			tenantId?: string;
			conversationId?: string;
			limit?: number;
		} = {},
	): Promise<TeamBridgeCrossingInboundApprovalsResponse> {
		return teamBridgeCrossingInboundApprovalsResponseSchema.parse(
			await desktopResult<unknown>({
				op: "team_bridge.crossing.inbound_approvals.list",
				...(params.accountId ? { expected_account_id: params.accountId } : {}),
				...(params.status ? { status: params.status } : {}),
				...(params.tenantId ? { tenant_id: params.tenantId } : {}),
				...(params.conversationId
					? { conversation_id: params.conversationId }
					: {}),
				...(params.limit !== undefined ? { limit: params.limit } : {}),
			}),
		);
	},

	async releaseInbound(input: {
		accountId?: string;
		approvalId: string;
	}): Promise<TeamBridgeCrossingInboundApproval> {
		return teamBridgeCrossingInboundApprovalSchema.parse(
			await desktopResult<unknown>({
				op: "team_bridge.crossing.inbound_approvals.release",
				approval_id: input.approvalId,
				...(input.accountId ? { expected_account_id: input.accountId } : {}),
			}),
		);
	},

	async discardInbound(input: {
		accountId?: string;
		approvalId: string;
	}): Promise<TeamBridgeCrossingInboundApproval> {
		return teamBridgeCrossingInboundApprovalSchema.parse(
			await desktopResult<unknown>({
				op: "team_bridge.crossing.inbound_approvals.discard",
				approval_id: input.approvalId,
				...(input.accountId ? { expected_account_id: input.accountId } : {}),
			}),
		);
	},
};

/**
 * Decline a pending shared channel request. Org admins declining an escalated
 * request pass `{ tenantId }` to scope the decline to that organization.
 */
export function declineCrossingRequest(
	requestId: string,
	options?: { tenantId?: string; accountId?: string },
): Promise<TeamBridgeCrossingRequest> {
	return TeamBridgeCrossingApi.declineRequest({
		requestId,
		...(options?.tenantId ? { tenantId: options.tenantId } : {}),
		...(options?.accountId ? { accountId: options.accountId } : {}),
	});
}
