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
import { useEffect } from "react";
import type { DesktopFeedFrame } from "../../../../../shared/desktop-session-contract";
import { retryDesktopQuery } from "./backend-error";
import { desktopResult } from "./desktop-api";
import {
	PROFILE_PROPOSAL_POLL_MS,
	type ProfileProposalList,
	type ProfileProposalSummary,
	profileProposalAcceptSchema,
	profileProposalBatchDecideSchema,
	profileProposalDetailSchema,
	profileProposalListSchema,
	profileProposalRejectSchema,
	removeProposalsFromList,
} from "./profile-proposals";
import { skillDetailKey } from "./skills-library-keys";

export const profileProposalKeys = {
	all: ["desktop", "profile-proposals"] as const,
	list: ["desktop", "profile-proposals", "list"] as const,
	detail: (id: string) =>
		["desktop", "profile-proposals", "detail", id] as const,
};

/*
 * ONE machine-wide feed listener shared by every mounted `useProfileProposals`
 * observer (sidebar badges, Agents page, panel, other surfaces). Core publishes
 * `profile_proposals` whenever the proposal store changes in ANY process - a
 * chat card answered in a conversation, another window, or a CLI write - so an
 * open Agents page converges at feed latency instead of the 15 s poll.
 * Ref-counted per QueryClient and torn down on the last unmount; optional-chained
 * for browser dev / storybook bridges that expose no `feed` object.
 */
const proposalFeedClients = new Map<QueryClient, number>();
let unsubscribeProposalFeed: (() => void) | null = null;
let subscribedProposalFeed: unknown;

function retainProposalFeed(client: QueryClient): () => void {
	proposalFeedClients.set(client, (proposalFeedClients.get(client) ?? 0) + 1);
	const feed = globalThis.window?.api?.desktop?.feed;
	if (subscribedProposalFeed !== feed) {
		unsubscribeProposalFeed?.();
		unsubscribeProposalFeed = null;
		subscribedProposalFeed = feed;
		if (feed && typeof feed.subscribe === "function") {
			const unsubscribe = feed.subscribe((frame: DesktopFeedFrame) => {
				if (frame?.type !== "profile_proposals") return;
				for (const target of proposalFeedClients.keys())
					void target.invalidateQueries({
						queryKey: profileProposalKeys.all,
					});
			});
			unsubscribeProposalFeed =
				typeof unsubscribe === "function" ? unsubscribe : () => {};
		}
	}
	return () => {
		const remaining = (proposalFeedClients.get(client) ?? 1) - 1;
		if (remaining <= 0) proposalFeedClients.delete(client);
		else proposalFeedClients.set(client, remaining);
		if (proposalFeedClients.size === 0) {
			unsubscribeProposalFeed?.();
			unsubscribeProposalFeed = null;
			subscribedProposalFeed = undefined;
		}
	};
}

/** Optimistically drop proposal ids from the cached list (and its `counts`). */
export function removeProposalsFromCache(
	client: QueryClient,
	ids: readonly string[],
): void {
	if (!ids.length) return;
	client.setQueryData<ProfileProposalList | undefined>(
		profileProposalKeys.list,
		(current) => removeProposalsFromList(current, ids),
	);
}

export function useProfileProposals(enabled: boolean) {
	const client = useQueryClient();
	useEffect(() => {
		if (!enabled) return;
		return retainProposalFeed(client);
	}, [enabled, client]);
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

type OptimisticListContext = {
	previous?: ProfileProposalList;
};

async function beginOptimisticRemoval(
	client: QueryClient,
	ids: readonly string[],
): Promise<OptimisticListContext> {
	await client.cancelQueries({ queryKey: profileProposalKeys.list });
	const previous = client.getQueryData<ProfileProposalList>(
		profileProposalKeys.list,
	);
	removeProposalsFromCache(client, ids);
	return { previous };
}

function rollbackOptimisticRemoval(
	client: QueryClient,
	context?: OptimisticListContext,
): void {
	if (context?.previous !== undefined)
		client.setQueryData(profileProposalKeys.list, context.previous);
}

export function useAcceptProposal() {
	const client = useQueryClient();
	return useMutation({
		...decision,
		retry: false,
		mutationFn: (input: AcceptInput) => acceptProposal(client, input),
		onMutate: ({ id }: AcceptInput) => beginOptimisticRemoval(client, [id]),
		onError: (_error, _input, context) =>
			rollbackOptimisticRemoval(client, context),
		onSettled: (answer) =>
			refreshAfterAccept(client, answer ? [answer.proposal] : []),
	});
}

async function rejectProposal(
	client: QueryClient,
	{ id, note }: { id: string; note?: string },
) {
	const answer = profileProposalRejectSchema.parse(
		await desktopResult<unknown>({
			op: "profileProposals.reject",
			proposalId: id,
			requestId: crypto.randomUUID(),
			...(note ? { note } : {}),
		}),
	);
	if (answer.proposal.id === id)
		client.setQueryData(profileProposalKeys.detail(id), answer.proposal);
	return answer;
}

export type BatchDecideProposalsInput = {
	/** The eligible items snapshotted at click time (never re-read mid-flight). */
	proposals: readonly ProfileProposalSummary[];
	action: "accept" | "reject";
};

export type BatchDecideProposalsResult = {
	succeeded: number;
	total: number;
	action: "accept" | "reject";
};

/** Core bounds `decisions` at 100; ordinary queues fit in ONE call. */
const PROPOSAL_BATCH_MAX = 100;

async function decideProposals(
	client: QueryClient,
	batchSupported: boolean,
	{ proposals, action }: BatchDecideProposalsInput,
): Promise<BatchDecideProposalsResult> {
	const total = proposals.length;
	if (batchSupported) {
		const confirmed = new Set<string>();
		for (let start = 0; start < proposals.length; start += PROPOSAL_BATCH_MAX) {
			const chunk = proposals.slice(start, start + PROPOSAL_BATCH_MAX);
			const chunkIds = new Set(chunk.map((p) => p.id));
			const answer = profileProposalBatchDecideSchema.parse(
				await desktopResult<unknown>({
					op: "profileProposals.batchDecide",
					requestId: crypto.randomUUID(),
					decisions: chunk.map((p) => ({ proposalId: p.id, action })),
				}),
			);
			// Count per-item `ok` receipts rather than trusting the header totals;
			// core verifies per proposal and reports stale/conflict refusals inline.
			for (const row of answer.results)
				if (row.ok && chunkIds.has(row.proposal_id))
					confirmed.add(row.proposal_id);
		}
		return { succeeded: confirmed.size, total, action };
	}

	// Older core without `profile_proposal_batch`: sequential fallback over the
	// same click-time snapshot, still counting only confirmed terminal states.
	let succeeded = 0;
	for (const { id, kind, name } of proposals) {
		try {
			if (action === "accept") {
				const { proposal } = await acceptProposal(client, { id });
				if (
					proposal.id === id &&
					proposal.kind === kind &&
					proposal.name === name &&
					proposal.state === "accepted"
				)
					succeeded += 1;
			} else {
				const { proposal } = await rejectProposal(client, { id });
				if (
					proposal.id === id &&
					proposal.kind === kind &&
					proposal.name === name &&
					proposal.state === "rejected"
				)
					succeeded += 1;
			}
		} catch {
			// One refusal (stale / conflict / bad reply) never aborts the rest of
			// the batch; `onSettled` refreshes server truth once for all of them.
		}
	}
	return { succeeded, total, action };
}

export function useBatchDecideProposals(batchSupported = false) {
	const client = useQueryClient();
	return useMutation({
		...decision,
		retry: false,
		mutationFn: (input: BatchDecideProposalsInput) =>
			decideProposals(client, batchSupported, input),
		onMutate: ({ proposals }: BatchDecideProposalsInput) =>
			beginOptimisticRemoval(
				client,
				proposals.map((p) => p.id),
			),
		onError: (_error, _input, context) =>
			rollbackOptimisticRemoval(client, context),
		onSettled: (_result, _error, input) =>
			refreshAfterAccept(client, input?.proposals ?? []),
	});
}

/**
 * Kept for existing imports: bulk accept via `useBatchDecideProposals`'s core
 * path, resolving to the confirmed count like the legacy hook.
 */
export function useAcceptAllProposals(batchSupported = false) {
	const client = useQueryClient();
	return useMutation({
		...decision,
		retry: false,
		mutationFn: async (snapshot: readonly ProfileProposalSummary[]) =>
			(
				await decideProposals(client, batchSupported, {
					proposals: snapshot,
					action: "accept",
				})
			).succeeded,
		onMutate: (snapshot: readonly ProfileProposalSummary[]) =>
			beginOptimisticRemoval(
				client,
				snapshot.map((p) => p.id),
			),
		onError: (_error, _snapshot, context) =>
			rollbackOptimisticRemoval(client, context),
		onSettled: (_accepted, _error, snapshot) =>
			refreshAfterAccept(client, snapshot ?? []),
	});
}

export function useRejectProposal() {
	const client = useQueryClient();
	return useMutation({
		retry: false,
		...decision,
		mutationFn: ({ id, note }: { id: string; note?: string }) =>
			rejectProposal(client, { id, note }),
		onMutate: ({ id }: { id: string; note?: string }) =>
			beginOptimisticRemoval(client, [id]),
		onError: (_error, _input, context) =>
			rollbackOptimisticRemoval(client, context),
		onSettled: () =>
			client.invalidateQueries({ queryKey: profileProposalKeys.all }),
	});
}
