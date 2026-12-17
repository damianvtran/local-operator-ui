/**
 * React Query bindings and live SSE invalidation for Team Bridge Crossing:
 * summary counts, incoming/outgoing requests, outbound/inbound agent approvals,
 * and external shared channel management.
 */
import { DesktopControlError } from "@shared/api/local-operator/desktop-api";
import { TeamBridgeCrossingApi } from "@shared/api/local-operator/team-bridge-crossing-api";
import {
	type QueryClient,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useEffect } from "react";
import type {
	TeamBridgeCrossingInboundPolicy,
	TeamBridgeCrossingOutboundPolicy,
	TeamBridgeMemberInput,
} from "../../../../shared/team-bridge-contract";
import { subscribeCrossingFeedEvents } from "./team-bridge-crossing-model";
import { teamBridgeKeys } from "./team-bridge-keys";
import { readForBridgeOwner, useTeamBridgeAccount } from "./team-bridge-owner";
import {
	TEAM_BRIDGE_BADGE_POLL_HIDDEN_MS,
	TEAM_BRIDGE_BADGE_POLL_VISIBLE_MS,
} from "./use-team-bridge";

const CROSSING_ROOT = [...teamBridgeKeys.all, "crossing"] as const;

export const crossingKeys = {
	all: CROSSING_ROOT,
	summary: (accountId?: string) =>
		[...CROSSING_ROOT, "summary", accountId ?? "unresolved-owner"] as const,
	requests: (
		accountId?: string,
		direction?: "incoming" | "outgoing",
		status?: string,
		tenantId?: string,
	) =>
		[
			...CROSSING_ROOT,
			"requests",
			accountId ?? "unresolved-owner",
			direction ?? "all",
			status ?? "all",
			tenantId ?? "all",
		] as const,
	outboundApprovals: (accountId?: string, status?: string, tenantId?: string) =>
		[
			...CROSSING_ROOT,
			"outbound-approvals",
			accountId ?? "unresolved-owner",
			status ?? "pending",
			tenantId ?? "all",
		] as const,
	inboundApprovals: (accountId?: string, status?: string, tenantId?: string) =>
		[
			...CROSSING_ROOT,
			"inbound-approvals",
			accountId ?? "unresolved-owner",
			status ?? "pending",
			tenantId ?? "all",
		] as const,
	channel: (conversationId: string, tenantId?: string, accountId?: string) =>
		[
			...CROSSING_ROOT,
			"channel",
			tenantId ?? "all",
			conversationId,
			accountId ?? "unresolved-owner",
		] as const,
};

/**
 * Older daemons or deployments with `BRIDGE_CROSSING_ENABLED=false` answer
 * 404, 501, or 503 (`bridge_crossing_unavailable`). Treat all of those as
 * unsupported — never retry or poll in a loop.
 */
export function crossingUnsupported(error: unknown): boolean {
	if (!(error instanceof DesktopControlError)) return false;
	return (
		error.status === 404 ||
		error.status === 501 ||
		(error.status === 503 && error.code === "bridge_crossing_unavailable")
	);
}

function pollInterval(): number {
	if (typeof document === "undefined") return TEAM_BRIDGE_BADGE_POLL_HIDDEN_MS;
	return document.visibilityState === "visible"
		? TEAM_BRIDGE_BADGE_POLL_VISIBLE_MS
		: TEAM_BRIDGE_BADGE_POLL_HIDDEN_MS;
}

export function invalidateCrossingQueries(
	client: QueryClient,
	{ includeConversations = false }: { includeConversations?: boolean } = {},
) {
	const jobs: Promise<unknown>[] = [
		client.invalidateQueries({ queryKey: CROSSING_ROOT }),
		client.invalidateQueries({ queryKey: teamBridgeKeys.unreadPrefix }),
	];
	if (includeConversations) {
		jobs.push(
			client.invalidateQueries({
				queryKey: teamBridgeKeys.conversationsPrefix,
			}),
		);
	}
	return Promise.all(jobs);
}

/**
 * Subscribe to live `"crossing_request_changed"` and
 * `"crossing_approval_changed"` desktop feed frames and immediately refresh
 * unread counts, Approvals sections, and channel views.
 */
export function useCrossingFeedInvalidation(enabled: boolean) {
	const client = useQueryClient();
	useEffect(() => {
		if (!enabled) return;
		return subscribeCrossingFeedEvents((type) => {
			void invalidateCrossingQueries(client, {
				includeConversations: type === "crossing_request_changed",
			});
		});
	}, [client, enabled]);
}

export function useCrossingSummary(enabled: boolean) {
	const client = useQueryClient();
	const { accountId } = useTeamBridgeAccount();
	return useQuery({
		queryKey: crossingKeys.summary(accountId),
		queryFn: () =>
			readForBridgeOwner(client, accountId, () =>
				TeamBridgeCrossingApi.summary(accountId),
			),
		enabled: enabled && Boolean(accountId),
		staleTime: 30_000,
		refetchInterval: (query) =>
			crossingUnsupported(query.state.error) ? false : pollInterval(),
		refetchOnWindowFocus: true,
		retry: (count, error) => !crossingUnsupported(error) && count < 1,
	});
}

export function useCrossingRequests(
	enabled: boolean,
	params: {
		direction?: "incoming" | "outgoing";
		status?:
			| "pending"
			| "accepted"
			| "declined"
			| "withdrawn"
			| "expired"
			| "canceled";
		tenantId?: string;
	} = {},
) {
	const client = useQueryClient();
	const { accountId } = useTeamBridgeAccount();
	return useQuery({
		queryKey: crossingKeys.requests(
			accountId,
			params.direction,
			params.status,
			params.tenantId,
		),
		queryFn: () =>
			readForBridgeOwner(client, accountId, () =>
				TeamBridgeCrossingApi.listRequests({
					accountId,
					...params,
				}),
			),
		enabled: enabled && Boolean(accountId),
		staleTime: 30_000,
		refetchInterval: (query) =>
			crossingUnsupported(query.state.error) ? false : pollInterval(),
		refetchOnWindowFocus: true,
		retry: (count, error) => !crossingUnsupported(error) && count < 1,
	});
}

export function useCrossingOutboundApprovals(
	enabled: boolean,
	params: {
		status?: "pending" | "approved" | "rejected" | "expired" | "canceled";
		tenantId?: string;
	} = { status: "pending" },
) {
	const client = useQueryClient();
	const { accountId } = useTeamBridgeAccount();
	const status = params.status ?? "pending";
	return useQuery({
		queryKey: crossingKeys.outboundApprovals(
			accountId,
			status,
			params.tenantId,
		),
		queryFn: () =>
			readForBridgeOwner(client, accountId, () =>
				TeamBridgeCrossingApi.listOutboundApprovals({
					accountId,
					status,
					tenantId: params.tenantId,
				}),
			),
		enabled: enabled && Boolean(accountId),
		staleTime: 30_000,
		refetchInterval: (query) =>
			crossingUnsupported(query.state.error) ? false : pollInterval(),
		refetchOnWindowFocus: true,
		retry: (count, error) => !crossingUnsupported(error) && count < 1,
	});
}

export function useCrossingInboundApprovals(
	enabled: boolean,
	params: {
		status?: "pending" | "released" | "discarded" | "expired";
		tenantId?: string;
	} = { status: "pending" },
) {
	const client = useQueryClient();
	const { accountId } = useTeamBridgeAccount();
	const status = params.status ?? "pending";
	return useQuery({
		queryKey: crossingKeys.inboundApprovals(accountId, status, params.tenantId),
		queryFn: () =>
			readForBridgeOwner(client, accountId, () =>
				TeamBridgeCrossingApi.listInboundApprovals({
					accountId,
					status,
					tenantId: params.tenantId,
				}),
			),
		enabled: enabled && Boolean(accountId),
		staleTime: 30_000,
		refetchInterval: (query) =>
			crossingUnsupported(query.state.error) ? false : pollInterval(),
		refetchOnWindowFocus: true,
		retry: (count, error) => !crossingUnsupported(error) && count < 1,
	});
}

export function useCreateCrossingRequest() {
	const client = useQueryClient();
	const { accountId } = useTeamBridgeAccount();
	return useMutation({
		mutationFn: (input: {
			tenantId?: string;
			mode: "new_channel" | "existing_channel";
			conversationId?: string;
			targetEmail: string;
			proposedChannelName?: string;
			proposedTopic?: string;
			note?: string;
		}) =>
			TeamBridgeCrossingApi.createRequest({
				accountId,
				...input,
			}),
		onSuccess: () => {
			void invalidateCrossingQueries(client, { includeConversations: true });
		},
	});
}

export function useAcceptCrossingRequest() {
	const client = useQueryClient();
	const { accountId } = useTeamBridgeAccount();
	return useMutation({
		mutationFn: (input: {
			requestId: string;
			tenantId: string;
			channelName?: string;
		}) =>
			TeamBridgeCrossingApi.acceptRequest({
				accountId,
				...input,
			}),
		onSuccess: () => {
			void invalidateCrossingQueries(client, { includeConversations: true });
		},
	});
}

export function useDeclineCrossingRequest() {
	const client = useQueryClient();
	const { accountId } = useTeamBridgeAccount();
	return useMutation({
		mutationFn: (input: string | { requestId: string; tenantId?: string }) => {
			const { requestId, tenantId } =
				typeof input === "string" ? { requestId: input } : input;
			return TeamBridgeCrossingApi.declineRequest({
				accountId,
				requestId,
				...(tenantId ? { tenantId } : {}),
			});
		},
		onSuccess: () => {
			void invalidateCrossingQueries(client);
		},
	});
}

export function useApproveCrossingOutbound() {
	const client = useQueryClient();
	const { accountId } = useTeamBridgeAccount();
	return useMutation({
		mutationFn: (input: { approvalId: string; body?: string }) =>
			TeamBridgeCrossingApi.approveOutbound({ accountId, ...input }),
		onSuccess: () => {
			void invalidateCrossingQueries(client, { includeConversations: true });
		},
	});
}

export function useRejectCrossingOutbound() {
	const client = useQueryClient();
	const { accountId } = useTeamBridgeAccount();
	return useMutation({
		mutationFn: (approvalId: string) =>
			TeamBridgeCrossingApi.rejectOutbound({ accountId, approvalId }),
		onSuccess: () => {
			void invalidateCrossingQueries(client);
		},
	});
}

export function useReleaseCrossingInbound() {
	const client = useQueryClient();
	const { accountId } = useTeamBridgeAccount();
	return useMutation({
		mutationFn: (approvalId: string) =>
			TeamBridgeCrossingApi.releaseInbound({ accountId, approvalId }),
		onSuccess: () => {
			void invalidateCrossingQueries(client);
		},
	});
}

export function useDiscardCrossingInbound() {
	const client = useQueryClient();
	const { accountId } = useTeamBridgeAccount();
	return useMutation({
		mutationFn: (approvalId: string) =>
			TeamBridgeCrossingApi.discardInbound({ accountId, approvalId }),
		onSuccess: () => {
			void invalidateCrossingQueries(client);
		},
	});
}

export function useUpdateCrossingChannel() {
	const client = useQueryClient();
	const { accountId } = useTeamBridgeAccount();
	return useMutation({
		mutationFn: (input: {
			conversationId: string;
			tenantId?: string;
			localName?: string;
			topic?: string | null;
		}) =>
			TeamBridgeCrossingApi.updateChannel({
				accountId,
				...input,
			}),
		onSuccess: () => {
			void invalidateCrossingQueries(client, { includeConversations: true });
		},
	});
}

export function useUpdateCrossingPolicy() {
	const client = useQueryClient();
	const { accountId } = useTeamBridgeAccount();
	return useMutation({
		mutationFn: (input: {
			conversationId: string;
			tenantId?: string;
			agentOutboundPolicy?: TeamBridgeCrossingOutboundPolicy;
			agentInboundPolicy?: TeamBridgeCrossingInboundPolicy;
		}) =>
			TeamBridgeCrossingApi.updatePolicy({
				accountId,
				...input,
			}),
		onSuccess: () => {
			void invalidateCrossingQueries(client, { includeConversations: true });
		},
	});
}

export function useAddCrossingMembers() {
	const client = useQueryClient();
	const { accountId } = useTeamBridgeAccount();
	return useMutation({
		mutationFn: (input: {
			conversationId: string;
			tenantId?: string;
			members: TeamBridgeMemberInput[];
		}) =>
			TeamBridgeCrossingApi.addMembers({
				accountId,
				...input,
			}),
		onSuccess: () => {
			void invalidateCrossingQueries(client, { includeConversations: true });
		},
	});
}

export function useRemoveCrossingMember() {
	const client = useQueryClient();
	const { accountId } = useTeamBridgeAccount();
	return useMutation({
		mutationFn: (input: {
			conversationId: string;
			tenantId?: string;
			memberAccountId: string;
			endpointId?: string;
		}) =>
			TeamBridgeCrossingApi.removeMember({
				accountId,
				...input,
			}),
		onSuccess: () => {
			void invalidateCrossingQueries(client, { includeConversations: true });
		},
	});
}
