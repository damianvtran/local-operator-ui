/**
 * React bindings for Team Bridge held messages: the hold list (shared by the
 * nav badge, the Approvals slot and the section), the owner-audit join that
 * names each hold's sender, and the signed Deliver / Discard.
 *
 * The rules live in `team-bridge-holds-model.ts`; this file only owns the
 * query keys, the capability gate, the account fence and the join.
 */
import { DesktopControlError } from "@shared/api/local-operator/desktop-api";
import { useDesktopCapabilities } from "@shared/api/local-operator/desktop-hooks";
import { TeamBridgeHoldsApi } from "@shared/api/local-operator/team-bridge-holds-api";
import { TeamBridgeOwnerAuditApi } from "@shared/api/local-operator/team-bridge-owner-audit-api";
import { observedRadientAuthority } from "@shared/hooks/radient-account-authority";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import type { OwnerAuditMessage } from "../../../../shared/team-bridge-owner-audit-contract";
import {
	type HoldBatchResult,
	deliverSnapshot,
	deliverSnapshotBatched,
	discardSnapshot,
	discardSnapshotBatched,
} from "./team-bridge-discard-batch";
import { heldHidePreference } from "./team-bridge-held-hide-preference";
import {
	holdBindingKey,
	holdDetailKey,
	holdsKey,
	invalidateAfterDecision,
} from "./team-bridge-holds-keys";
import {
	type HoldItem,
	type HoldProof,
	type HoldReceipt,
	type HoldWord,
	type JoinedDetail,
	addLocalHoldRevisions,
	bindShownBody,
	holdFromReceipt,
	holdRefusalLabel,
	resolveHoldDetail,
} from "./team-bridge-holds-model";
import type { HoldSnapshotEntry } from "./team-bridge-holds-model";
import { readForBridgeOwner, useTeamBridgeAccount } from "./team-bridge-owner";
import {
	boundedReadRetryDelayMs,
	createLookupLimiter,
	isTransientReadFailure,
} from "./team-bridge-retry";
import {
	TEAM_BRIDGE_BADGE_POLL_HIDDEN_MS,
	TEAM_BRIDGE_BADGE_POLL_VISIBLE_MS,
	useTeamBridgeStatus,
} from "./use-team-bridge";

/**
 * THE SECTION EXISTS ONLY WHEN CORE ADVERTISES THE ROUTES. `features
 * .team_bridge_hold_release` (local-operator server/features.py) says the
 * routes exist, not that release is on; a daemon without it would answer every
 * call 404, so the section, its badge share and its poll are all off.
 */
export function useHoldsSupported(): boolean {
	const capabilities = useDesktopCapabilities();
	return (capabilities.data?.features?.team_bridge_hold_release ?? 0) >= 1;
}

/**
 * Whether core serves `POST /v1/desktop/team-bridge/holds/batch`.
 *
 * Core advertises `team_bridge_hold_batch_release: 1` from its live feature
 * flags only while its batch writer is ready; `team_bridge_hold_release >= 2`
 * is also accepted for cores that negotiate it as a version bump. When false
 * (older cores, or a core whose batch writer is not ready) `runBatch` keeps the
 * legacy sequential per-item path and never calls a route that would 404.
 */
export function supportsHoldBatchRelease(
	features: Record<string, unknown> | undefined | null,
): boolean {
	return (
		(typeof features?.team_bridge_hold_batch_release === "number" &&
			features.team_bridge_hold_batch_release >= 1) ||
		(typeof features?.team_bridge_hold_release === "number" &&
			features.team_bridge_hold_release >= 2)
	);
}

function pollInterval(): number {
	if (typeof document === "undefined") return TEAM_BRIDGE_BADGE_POLL_HIDDEN_MS;
	return document.visibilityState === "visible"
		? TEAM_BRIDGE_BADGE_POLL_VISIBLE_MS
		: TEAM_BRIDGE_BADGE_POLL_HIDDEN_MS;
}

/*
 * `panel`: same rule as the approvals read (QA Q2 on #1954): a panel observer
 * never refetches a query whose read failed with no data on mount, so a
 * failing read cannot loop; its Retry is the only read it starts.
 */
export function useHeldMessages(
	enabled: boolean,
	{ panel = false }: { panel?: boolean } = {},
) {
	const client = useQueryClient();
	const supported = useHoldsSupported();
	const { accountId } = useTeamBridgeAccount();
	return useQuery({
		queryKey: holdsKey(accountId),
		queryFn: async () => {
			const page = await readForBridgeOwner(client, accountId, async () =>
				addLocalHoldRevisions(
					accountId as string,
					await TeamBridgeHoldsApi.list(accountId as string),
				),
			);
			// Reuse the ordinary list poll even when Approvals is closed; a render
			// or a refused read must not spin on an unavailable preference store.
			heldHidePreference.flushRecovery();
			return page;
		},
		enabled: enabled && supported && Boolean(accountId),
		staleTime: 30_000,
		refetchInterval: pollInterval,
		refetchOnWindowFocus: true,
		...(panel
			? {
					retryOnMount: false,
					refetchOnMount: (query: { state: { status: string } }) =>
						query.state.status !== "error",
				}
			: {}),
		retry: (count, error) =>
			!(error instanceof DesktopControlError && error.status === 404) &&
			count < 1,
	});
}

/** What the owner-audit read says about one held message. */
export type HeldMessageDetail = JoinedDetail<OwnerAuditMessage>;

/*
 * Owner-audit refusals that mean "not in THIS organization" for one lookup:
 * the conversation is absent there (404), the hub refuses this org's read
 * (403), or core says the read named another org (`invalid_tenant`). The walk
 * moves on to the next org instead of stranding the hold (security S-5).
 *
 * NOT a 409 (security r2 S-8): core's 409 read family is authority and state
 * (`account_mismatch`, `owner_changed`, `credential_changed`,
 * `consent_revoked`, `stale_generation`, `state_unreadable`, ...), so it must
 * surface, not be skipped and cached as "not here".
 */
function notInThisOrg(error: unknown): boolean {
	return (
		error instanceof DesktopControlError &&
		(error.status === 403 ||
			error.status === 404 ||
			error.code === "invalid_tenant")
	);
}

export const HOLD_DETAIL_GC_MS = 5 * 60_000;
export const HOLD_DETAIL_STALE_MS = 60_000;
export const HOLD_LOOKUP_MAX_RETRIES = 2;
export const HOLD_LOOKUP_CONCURRENCY = 4;
/**
 * Once transient retries are exhausted, an actionable hold is hidden from
 * Waiting (`unavailable` detail) and must still heal on its own while the user
 * stays on Approvals — core's window-focus event only listens to
 * `visibilitychange` on macOS, and `refetchOnReconnect` is off for the list.
 * Errored detail queries therefore re-check every 25s (and on reconnect),
 * funnelling through the same 4-slot limiter so recovery never storms the hub.
 */
export const HOLD_DETAIL_ERROR_REFETCH_MS = 25_000;

/** Only transient 429 / 5xx / transport errors retry a held-detail lookup. */
export function isRetryableHoldLookupError(error: unknown): boolean {
	return isTransientReadFailure(error);
}

/** TanStack `retry` predicate: at most 2 retries (3 attempts), never 4xx. */
export function heldLookupRetry(failureCount: number, error: unknown): boolean {
	return (
		failureCount < HOLD_LOOKUP_MAX_RETRIES && isRetryableHoldLookupError(error)
	);
}

/** TanStack `retryDelay`: honours server retry-after (1s..30s) else 1s/2s backoff. */
export function heldLookupRetryDelay(
	failureCount: number,
	error: unknown,
): number {
	return boundedReadRetryDelayMs(failureCount, error);
}

/*
 * Module-shared limiter: one Approvals mount's detail queries share this
 * budget so 30 holds never fire 30 simultaneous hub reads into the shared
 * 120/min `conversation-reads` bucket (the storm behind 429s on threads,
 * replies and the channel list on 2026-12-26).
 */
const sharedHoldLookupLimiter = createLookupLimiter(HOLD_LOOKUP_CONCURRENCY);

export type HeldMessageDetailOptions = {
	retry?: false | ((failureCount: number, error: unknown) => boolean);
	retryDelay?: number | ((failureCount: number, error: unknown) => number);
	limiter?: typeof sharedHoldLookupLimiter;
};

/**
 * THE JOIN. The hold list carries no tenant, sender or body, by contract; the
 * owner-audit single-message read carries all three. A held message lives in
 * ONE of the account's organizations, so each lookup walks `status.tenants` in
 * order and the first organization that has it answers.
 *
 * O(1) BY ID, NEVER PAGE CRAWLS (2026-12-26 storm). `TeamBridgeOwnerAuditApi
 * .message` reads one message (plus its root context) instead of a 50-row
 * timeline/replies page per hold, and finds thread REPLIES whose hold omitted
 * `thread_root_id` (invisible on the hub timeline). Non-`notInThisOrg` errors
 * (429/5xx/network/409 authority) throw so bounded query retry applies rather
 * than walking every tenant under load.
 *
 * Private data: finite 5-minute memory-only `gcTime` (account-scoped key,
 * invalidated per message on decision via `invalidateAfterDecision`) avoids
 * the `gcTime: 0` evict-and-refetch churn on every observer remount.
 * Callers pass only `heldLookupCandidates` so non-actionable holds do no work.
 */
export function useHeldMessageDetails(
	items: readonly HoldItem[],
	{
		retry = heldLookupRetry,
		retryDelay = heldLookupRetryDelay,
		limiter = sharedHoldLookupLimiter,
	}: HeldMessageDetailOptions = {},
): (item: HoldItem) => HeldMessageDetail {
	const client = useQueryClient();
	const { accountId } = useTeamBridgeAccount();
	const status = useTeamBridgeStatus();
	const capabilities = useDesktopCapabilities();
	const auditSupported =
		(capabilities.data?.features?.team_bridge_owner_audit ?? 0) >= 1;
	const tenantIds = (status.data?.status?.tenants ?? []).map(
		(tenant) => tenant.tenant_id,
	);
	// QA Q1: a hold with no conversation id gets no lookup at all.
	const joinable = items.filter((item) => Boolean(item.conversation_id));
	const lookups = useQueries({
		queries: joinable.map((item) => ({
			queryKey: holdDetailKey(accountId, item, tenantIds),
			enabled: auditSupported && Boolean(accountId) && tenantIds.length > 0,
			gcTime: HOLD_DETAIL_GC_MS,
			staleTime: HOLD_DETAIL_STALE_MS,
			retry,
			retryDelay,
			refetchOnReconnect: true,
			refetchInterval: (query: { state: { status: string } }) =>
				query.state.status === "error" ? HOLD_DETAIL_ERROR_REFETCH_MS : false,
			queryFn: async () => {
				for (const tenantId of tenantIds) {
					try {
						const scope = { accountId: accountId as string, tenantId };
						const result = await limiter(() =>
							readForBridgeOwner(client, accountId, () =>
								TeamBridgeOwnerAuditApi.message(
									scope,
									item.conversation_id,
									item.message_id,
								),
							),
						);
						const message = result.message;
						// Never paint another message: a wrong-id answer is a miss.
						if (!message || message.id !== item.message_id) return null;
						return { message, tenantId };
					} catch (error) {
						if (notInThisOrg(error)) continue;
						throw error;
					}
				}
				return null;
			},
		})),
	});
	const lookupById = new Map(
		joinable.map((item, index) => [item.message_id, lookups[index]]),
	);
	const bindings = useQueries({
		queries: joinable.map((item) => {
			const found = lookupById.get(item.message_id)?.data?.message;
			return {
				queryKey: holdBindingKey(
					accountId,
					item.message_id,
					found?.body_hash ?? null,
					found?.body ?? null,
				),
				enabled: Boolean(found),
				// Content-addressed by body + hash in the key; finite gc avoids
				// eviction churn without holding unused hashes indefinitely.
				gcTime: HOLD_DETAIL_GC_MS,
				staleTime: HOLD_DETAIL_GC_MS,
				retry: false,
				queryFn: () => bindShownBody(found?.body, found?.body_hash),
			};
		}),
	});
	const bindingById = new Map(
		joinable.map((item, index) => [item.message_id, bindings[index]]),
	);
	return (item) => {
		const lookup = lookupById.get(item.message_id);
		const binding = bindingById.get(item.message_id);
		if (item.conversation_id && capabilities.isPending)
			return { state: "loading" };
		return resolveHoldDetail(item, {
			auditSupported,
			lookup: lookup && {
				/* Pending until it settles, unless it can never run: the status
				   answered with no organizations, so there is nowhere to look. */
				pending:
					lookup.isPending && !(status.isFetched && tenantIds.length === 0),
				/* A failed REFRESH keeps what already loaded (review r2 M2): a
				   429 on one row must not blank every other row's sender and body.
				   Only a lookup that never loaded reads as unavailable. */
				found: lookup.data ?? null,
			},
			binding: binding && {
				pending: binding.isPending,
				value: binding.data,
			},
		});
	};
}

/**
 * Predicate matching ONLY errored owner-audit detail queries for one account.
 * Refetching these recovers rate-limited holds hidden from Waiting without
 * re-reading settled `ready` bodies (every read still runs inside the query's
 * own `readForBridgeOwner` authority fence).
 */
export function isErroredHoldDetailQuery(accountId: string | undefined) {
	const base = [...holdsKey(accountId)];
	return (query: {
		queryKey: readonly unknown[];
		state: { status: string };
	}) => {
		const key = query.queryKey;
		if (key.length <= base.length) return false;
		if (!base.every((part, index) => key[index] === part)) return false;
		return key[base.length] === "detail" && query.state.status === "error";
	};
}

/** Re-read only errored held-detail joins, never settled `ready` bodies. */
export function useRetryHeldDetails() {
	const client = useQueryClient();
	const { accountId } = useTeamBridgeAccount();
	return useCallback(
		() =>
			client.invalidateQueries({
				predicate: isErroredHoldDetailQuery(accountId),
			}),
		[client, accountId],
	);
}

type DecisionAuthority = { accountId: string | undefined; epoch: number };
type DecisionState = {
	authority: DecisionAuthority;
	busy: { id: string; word: HoldWord } | null;
	refusals: Record<string, string>;
	recorded: readonly HoldItem[];
};

function emptyDecisions(authority: DecisionAuthority): DecisionState {
	return { authority, busy: null, refusals: {}, recorded: [] };
}

/** One Deliver / Discard per currently observed authority. */
export function useHoldDecide() {
	const client = useQueryClient();
	const capabilities = useDesktopCapabilities();
	const batchSupported = supportsHoldBatchRelease(capabilities.data?.features);
	const { accountId, epoch } = useTeamBridgeAccount();
	const owner = useRef<DecisionAuthority>({ accountId, epoch });
	if (owner.current.accountId !== accountId || owner.current.epoch !== epoch)
		owner.current = { accountId, epoch };
	const authority = owner.current;
	const mounted = useRef(true);
	const locked = useRef<DecisionAuthority | null>(null);
	const [state, setState] = useState(() => emptyDecisions(authority));
	const isCurrent = useCallback(
		(captured: DecisionAuthority) => {
			const observed = observedRadientAuthority(client);
			// An OAuth refetch can replace the account without advancing the epoch.
			// Compare both with the captured owner, not a current-render account ref.
			return (
				mounted.current &&
				owner.current === captured &&
				observed.accountId === captured.accountId &&
				observed.epoch === captured.epoch
			);
		},
		[client],
	);
	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
		};
	}, []);
	const update = useCallback(
		(
			captured: DecisionAuthority,
			change: (previous: DecisionState) => DecisionState,
		) => {
			if (isCurrent(captured))
				setState((previous) =>
					change(
						previous.authority === captured
							? previous
							: emptyDecisions(captured),
					),
				);
		},
		[isCurrent],
	);
	const record = useCallback(
		(
			captured: DecisionAuthority,
			item: HoldItem,
			word: HoldWord,
			receipt: HoldReceipt,
		) => {
			const decided = holdFromReceipt(item, word, receipt);
			if (!decided) return;
			update(captured, (previous) => ({
				...previous,
				recorded: [
					decided,
					...previous.recorded.filter(
						(row) => row.message_id !== decided.message_id,
					),
				],
			}));
		},
		[update],
	);
	const run = useCallback(
		async (item: HoldItem, word: HoldWord, proof: HoldProof) => {
			const captured = authority;
			if (!accountId || locked.current === captured || !isCurrent(captured))
				return;
			// Take the authority's lock synchronously; two clicks in one render
			// must not send two signatures. A stale request cannot release a new lock.
			locked.current = captured;
			update(
				captured,
				({ refusals: { [item.message_id]: _, ...rest }, ...previous }) => ({
					...previous,
					busy: { id: item.message_id, word },
					refusals: rest,
				}),
			);
			try {
				const receipt = await TeamBridgeHoldsApi.decide(
					accountId,
					word,
					item,
					proof,
				);
				record(captured, item, word, receipt);
			} catch (error) {
				const code =
					error instanceof DesktopControlError ? (error.code ?? null) : null;
				update(captured, (previous) => ({
					...previous,
					refusals: {
						...previous.refusals,
						[item.message_id]: holdRefusalLabel(code, "hold_receipt" in proof),
					},
				}));
			} finally {
				if (locked.current === captured) locked.current = null;
				if (isCurrent(captured)) {
					update(captured, (previous) => ({ ...previous, busy: null }));
					void invalidateAfterDecision(client, accountId, item.message_id);
				}
			}
		},
		[accountId, authority, client, isCurrent, record, update],
	);
	const runBatchFor = useCallback(
		async (
			word: HoldWord,
			entries: readonly HoldSnapshotEntry[],
			onResult: (result: HoldBatchResult) => void,
		) => {
			const captured = authority;
			const isCurrentOwner = () => isCurrent(captured);
			if (!accountId || !isCurrentOwner() || entries.length === 0) return;
			if (locked.current === captured) {
				for (const entry of entries)
					onResult({ entry, recorded: false, error: holdRefusalLabel(null) });
				return;
			}
			locked.current = captured;
			update(captured, (previous) => ({
				...previous,
				busy: { id: `__batch_${word}__`, word },
			}));
			const refusal = (error: unknown, entry: HoldSnapshotEntry) =>
				holdRefusalLabel(
					error instanceof DesktopControlError ? (error.code ?? null) : null,
					"hold_receipt" in entry.proof,
				);
			const reportResult = (result: HoldBatchResult) => {
				if (!isCurrentOwner()) return;
				onResult(result);
				update(captured, (previous) => ({
					...previous,
					refusals: {
						...previous.refusals,
						[result.entry.item.message_id]: result.error ?? "",
					},
				}));
			};
			try {
				if (batchSupported) {
					const batched =
						word === "deliver"
							? deliverSnapshotBatched
							: discardSnapshotBatched;
					await batched(
						entries,
						(items) => TeamBridgeHoldsApi.decideBatch(accountId, word, items),
						isCurrentOwner,
						refusal,
						reportResult,
						(entry, receipt) => {
							// Updates local History from the batch receipt itself; list
							// refetch below happens ONCE, never per message.
							record(captured, entry.item, word, receipt);
						},
					);
					if (isCurrentOwner() && entries.length > 0)
						void invalidateAfterDecision(
							client,
							accountId,
							entries[0].item.message_id,
						);
				} else {
					const sequential =
						word === "deliver" ? deliverSnapshot : discardSnapshot;
					await sequential(
						entries,
						async (entry) => {
							const receipt = await TeamBridgeHoldsApi.decide(
								accountId,
								word,
								entry.item,
								entry.proof,
							);
							record(captured, entry.item, word, receipt);
							return receipt;
						},
						isCurrentOwner,
						refusal,
						(result) => {
							reportResult(result);
							void invalidateAfterDecision(
								client,
								accountId,
								result.entry.item.message_id,
							);
						},
					);
				}
			} finally {
				if (locked.current === captured) locked.current = null;
				update(captured, (previous) => ({ ...previous, busy: null }));
			}
		},
		[accountId, authority, batchSupported, client, isCurrent, record, update],
	);
	const runBatch = useCallback(
		(
			entries: readonly HoldSnapshotEntry[],
			onResult: (result: HoldBatchResult) => void,
		) => runBatchFor("discard", entries, onResult),
		[runBatchFor],
	);
	const runApproveBatch = useCallback(
		(
			entries: readonly HoldSnapshotEntry[],
			onResult: (result: HoldBatchResult) => void,
		) => runBatchFor("deliver", entries, onResult),
		[runBatchFor],
	);
	const { busy, refusals, recorded } =
		state.authority === authority ? state : emptyDecisions(authority);
	return {
		busy,
		refusals,
		run,
		runBatch,
		runApproveBatch,
		recorded,
		batchSupported,
	};
}
