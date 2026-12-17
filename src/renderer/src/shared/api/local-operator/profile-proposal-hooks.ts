/**
 * The Agents proposal read/write hooks. One list cache drives the nav badge,
 * tree-row dots and detail panel; the detail read is only mounted for a card
 * the person is viewing. The list is a cheap local store read and polls every
 * 15 s while visible, so a proposal filed by a conversation reaches Agents
 * without the person having to visit/reload the page.
 *
 * `enabled` is the caller's `ready && profile_proposals` capability test. No
 * call may reach an older backend, where these routes do not exist.
 *
 * Mutations never auto-retry: a request has its own idempotency id, but a
 * failure can mean "applied and answer lost". Instead the lists and detail are
 * re-read on settle, and the panel leaves the answer sentence next to the
 * control. Accept also invalidates the profile/team lists AND detail keys so
 * the editor beneath the panel immediately shows what was written (the same
 * cache keys `profile-hooks.ts` / the hub actions invalidate).
 */
import {
	type QueryClient,
	useIsMutating,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { retryDesktopQuery } from "./backend-error";
import { desktopResult } from "./desktop-api";
import {
	PROFILE_PROPOSAL_POLL_MS,
	type ProfileProposalDetail,
	type ProfileProposalList,
	type ProfileProposalSummary,
	canBulkAccept,
	profileProposalAcceptSchema,
	profileProposalDetailSchema,
	profileProposalListSchema,
	profileProposalRejectSchema,
} from "./profile-proposals";
import { skillDetailKey } from "./skills-library-keys";

export const profileProposalKeys = {
	all: ["desktop", "profile-proposals"] as const,
	list: ["desktop", "profile-proposals", "list"] as const,
	detail: (id: string) =>
		["desktop", "profile-proposals", "detail", id] as const,
};

export function useProfileProposals(enabled: boolean) {
	return useQuery({
		queryKey: profileProposalKeys.list,
		enabled,
		queryFn: async () =>
			profileProposalListSchema.parse(
				await desktopResult<unknown>({
					op: "profileProposals.list",
					state: "pending",
				}),
			),
		staleTime: 10_000,
		retry: retryDesktopQuery,
		refetchInterval: enabled ? PROFILE_PROPOSAL_POLL_MS : false,
		refetchIntervalInBackground: false,
	});
}

/**
 * The card's full diff, not the badge's summary. `enabled` is explicit rather
 * than inferred from `id`: a stale deep link against an old backend must not
 * send a read the old backend cannot serve.
 */
export function useProfileProposal(id: string, enabled = true) {
	return useQuery({
		queryKey: profileProposalKeys.detail(id),
		enabled: enabled && Boolean(id),
		queryFn: async () =>
			profileProposalDetailSchema.parse(
				await desktopResult<unknown>({
					op: "profileProposals.get",
					proposalId: id,
				}),
			),
		staleTime: 10_000,
		retry: retryDesktopQuery,
	});
}

type AcceptInput = {
	id: string;
	after?: Record<string, unknown>;
};

// One decision can affect another proposal's base. Use the query client's
// synchronous count as well as the rendered state: two presses can arrive
// before React has painted disabled controls, or across a card remount.
const decision = { mutationKey: [...profileProposalKeys.all, "decision"] };

export function useProposalDecisionGuard() {
	const client = useQueryClient();
	return {
		busy: useIsMutating(decision) > 0,
		isBusy: () => client.isMutating(decision) > 0,
	};
}

async function acceptProposal(client: QueryClient, { id, after }: AcceptInput) {
	const answer = profileProposalAcceptSchema.parse(
		await desktopResult<unknown>({
			op: "profileProposals.accept",
			proposalId: id,
			requestId: crypto.randomUUID(),
			...(after ? { after } : {}),
		}),
	);
	if (answer.proposal.id === id)
		client.setQueryData(profileProposalKeys.detail(id), answer.proposal);
	return answer;
}

async function refreshAfterAccept(
	client: QueryClient,
	proposals: readonly ProfileProposalSummary[],
) {
	for (const proposal of proposals) {
		if (proposal.kind === "skill" && proposal.operation === "create") {
			// Invalidation joins an in-flight first read with no cached data.
			// That read can still carry a pre-Accept 404, so discard just this
			// skill's read before the shared prefix refreshes roster and detail.
			await client.cancelQueries({
				queryKey: skillDetailKey(proposal.name),
				exact: true,
			});
		}
	}
	for (const key of ["profiles", "teams", "profile", "team", "skills"])
		void client.invalidateQueries({ queryKey: ["desktop", key] });
	// Keep competing decisions disabled until the waiting list catches up.
	await client.invalidateQueries({ queryKey: profileProposalKeys.all });
}

export function useAcceptProposal() {
	const client = useQueryClient();
	return useMutation({
		...decision,
		retry: false,
		mutationFn: (input: AcceptInput) => acceptProposal(client, input),
		onSettled: (answer) =>
			refreshAfterAccept(client, answer ? [answer.proposal] : []),
	});
}

export function useAcceptAllProposals() {
	const client = useQueryClient();
	return useMutation({
		...decision,
		retry: false,
		mutationFn: async (snapshot: readonly ProfileProposalSummary[]) => {
			let accepted = 0;
			// Serialize in displayed order, newest first. A poll can remove or
			// disqualify an ID mid-batch, but never extend the operator's consent.
			for (const { id, kind, name } of snapshot) {
				const list = client.getQueryData<ProfileProposalList>(
					profileProposalKeys.list,
				);
				const current = list?.proposals.find((p) => p.id === id);
				const detail = client.getQueryState<ProfileProposalDetail>(
					profileProposalKeys.detail(id),
				);
				if (
					(list && (!current || !canBulkAccept(current))) ||
					detail?.status === "error" ||
					(detail?.data && !canBulkAccept(detail.data))
				)
					continue;
				try {
					const { proposal } = await acceptProposal(client, { id });
					// A preview or an unrelated terminal answer isn't a receipt.
					if (
						proposal.id === id &&
						proposal.kind === kind &&
						proposal.name === name &&
						proposal.state === "accepted"
					)
						accepted++;
				} catch {
					// A refusal (including stale), bad reply or lost reply affects only
					// this ID. Never retry or rebase it; refresh once for the batch.
				}
			}
			return accepted;
		},
		onSettled: (_accepted, _error, snapshot) =>
			refreshAfterAccept(client, snapshot),
	});
}

export function useRejectProposal() {
	const client = useQueryClient();
	return useMutation({
		retry: false,
		...decision,
		mutationFn: async ({ id, note }: { id: string; note?: string }) =>
			profileProposalRejectSchema.parse(
				await desktopResult<unknown>({
					op: "profileProposals.reject",
					proposalId: id,
					requestId: crypto.randomUUID(),
					...(note ? { note } : {}),
				}),
			),
		onSuccess: (answer) => {
			client.setQueryData(
				profileProposalKeys.detail(answer.proposal.id),
				answer.proposal,
			);
		},
		onSettled: () =>
			client.invalidateQueries({ queryKey: profileProposalKeys.all }),
	});
}
