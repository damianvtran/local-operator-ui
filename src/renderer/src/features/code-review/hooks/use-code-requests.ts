/**
 * The Code review pane's data layer: one query, one refresh mutation, and the
 * desktop-feed invalidation that keeps the row list honest.
 *
 * ONE SESSION PREFIX. The pane and mounted inline pills share the full ledger;
 * closed-drawer badges read the compact summary sub-key. The refresh mutation
 * and feed invalidate both together, without making a badge load the full list.
 *
 * FRESHNESS (design record §D.5). Three writers, and none of them is a timer
 * the app forgot about:
 *
 * - the desktop-feed frame `code_requests` - published when the session's
 *   ledger index or fetch cache moves - arrives through `useDesktopFeed` and
 *   invalidates this key for the session the frame names;
 * - the app's global `refetchOnWindowFocus` re-reads the pane the moment the
 *   operator looks back at the window;
 * - a 60 s interval runs ONLY while the PANE is on screen AND (a turn is
 *   RUNNING on the session OR a row has CI pending), and
 *   `refetchIntervalInBackground` stays false. A settled, idle session costs
 *   nothing; a running one keeps its CI figures moving at a cadence the design
 *   measured against GitHub's own `max-age=60`. The chip and the rail item are
 *   DOORS whose counts ride the frame and the window-focus refetch, never this
 *   timer (the amended rule QA round 1's Q-2 forced: `sessionLive` used to
 *   mean transport-attached, which is true for every open window).
 *
 * CAPABILITY-GATED, FAIL-CLOSED: `features.code_requests` absent means the
 * query is disabled entirely, exactly as `projects.list` states for its own
 * gate - a read fired before the capability answer arrives would 404 against an
 * older backend and paint an error the user cannot act on.
 */

import {
	backendErrorKind,
	retryDesktopQuery,
} from "@shared/api/local-operator/backend-error";
import {
	DesktopControlError,
	desktopResult,
} from "@shared/api/local-operator/desktop-api";
import {
	desktopFeatureEnabled,
	useDesktopCapabilities,
} from "@shared/api/local-operator/desktop-hooks";
import { useDesktopFeed } from "@shared/hooks/use-desktop-feed";
import { useOptionalQueryClient } from "@shared/hooks/use-optional-query-client";
import { useUiPreferencesStore } from "@shared/store/ui-preferences-store";
import { hashKey, useMutation, useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef } from "react";
import type {
	DesktopCodeRequestRefreshReceipt,
	DesktopCodeRequestRow,
	DesktopCodeRequestsList,
} from "../../../../../shared/desktop-contract";
import {
	attentionCause,
	chipLabel,
	groupRows,
	localizeAttentionCause,
	rowHasPendingCi,
} from "../code-review-model";

export const codeRequestsKeys = {
	/** One session's ledger. The prefix the refresh and the feed drop. */
	session: (sessionId: string) =>
		["desktop", "code-requests", sessionId] as const,
	/** Compact summary query sub-key used while the code-review pane is closed. */
	sessionSummary: (sessionId: string) =>
		["desktop", "code-requests", sessionId, "summary"] as const,
};

// Follow the lifetime of this client's session query, including remounts, but
// never carry a watermark or a refusal across cache eviction or client changes.
type LedgerFrame = {
	revision: number;
	resetFrom?: number;
} & ({ resetPending: true; resetCeiling: number } | { resetPending?: false });
const feedRevisions = new WeakMap<object, LedgerFrame>();
const refusedReads = new WeakSet<object>();
const LEDGER_STALE_MS = 10_000;

// A deleted session invalidates both cached listings just like lost access.
// A bare 404 can instead mean an older backend without the route.
function readRefused(error: unknown): boolean {
	return (
		backendErrorKind(error) === "unauthorized" ||
		(error instanceof DesktopControlError &&
			error.status === 404 &&
			error.code === "session_not_found")
	);
}

export type CodeRequestsPoll = {
	/**
	 * Whether a surface that WANTS the refresh timer is on screen: the PANE
	 * passes `true`, and nothing else does (§D.5, as amended by QA round 1's
	 * Q-2/F5). The chip and the rail item are DOORS whose counts ride the
	 * desktop-feed frame and the window-focus refetch - a closed pane's chip
	 * polling every 60 s was the defect: an idle session with a chip and no
	 * open pane cost a local GET forever, and each GET could trigger a forge
	 * refetch through the backend's own TTL pass.
	 */
	visible: boolean;
	/**
	 * True while the session is ACTIVELY RUNNING A TURN (`canonical.turnAlive`,
	 * the same reading the Stop control takes), not merely transport-attached.
	 * An open window on an idle conversation is not a reason to poll; a turn in
	 * flight is, because the ledger is being written under it.
	 */
	sessionLive: boolean;
	/** The caller's own gate, beyond the session and the capability. */
	enabled?: boolean;
	/**
	 * Ask the backend for `summary_only=1` (counts + attention cause + top rows).
	 * Defaults to `!visible` so closed-drawer badge readers avoid pulling 1,000+
	 * rows; older backends ignore `summary_only=1` and return full rows seamlessly.
	 */
	summaryOnly?: boolean;
};

/**
 * How long a scan that has not settled waits before the next read: the
 * backend's own `scan_state: "refreshing"` is the signal, and the cadence is
 * short because the scan is local and settles in seconds (UX round 1, U2's
 * "poll slowly while scanning" - no frame, no 75 s stuck on a stale empty).
 */
export const SCAN_POLL_MS = 5_000;

/**
 * Whether the owner should poll right now, from the freshest data.
 *
 * THE RULE (manager decision 4 as amended by QA Q-2 / review F5): 60 s ONLY
 * while the PANE is visible AND (a turn is running OR a row has CI pending);
 * `false` otherwise. A scan the backend has not settled polls at
 * `SCAN_POLL_MS` regardless of rows, because the index under the pane is
 * about to be replaced.
 */
export function intervalFor(
	data: DesktopCodeRequestsList | undefined,
	poll: CodeRequestsPoll,
): number | false {
	if (!poll.visible) return false;
	if (data?.scan_state === "refreshing") return SCAN_POLL_MS;
	const rows = data?.rows ?? [];
	if (poll.sessionLive || rows.some(rowHasPendingCi)) return 60_000;
	return false;
}

/**
 * Whether the ledger read may run at all. Pure so the enablement rules are
 * pinned by a test rather than by a render: a read fires only with a session,
 * the capability, the caller's own gate and a real query client (the mini
 * view's document supplies none - `useOptionalQueryClient`).
 */
export function codeRequestsEnabled(input: {
	sessionId: string | null;
	capable: boolean;
	pollEnabled: boolean;
	provided: boolean;
}): boolean {
	return (
		Boolean(input.sessionId) &&
		input.capable &&
		input.pollEnabled &&
		input.provided
	);
}

/**
 * The applied-frame ledger's next value: the frame when it names THIS session
 * and is not the one already spent, the previous value otherwise. Pure so the
 * invalidation rule (including "a frame for another session is ignored") is
 * pinned directly; the effect below spends it.
 *
 * A duplicate delivery is free because the pair matches what is already applied
 * - and the ref is initialised to `null` rather than to the frame (agent review
 * round 1, N2: `useDesktopFeed`'s state is per-call and starts null, so the old
 * `useRef(codeRequestsRevision)` initialiser was vacuous, and a hook that
 * mounts while a frame is current simply treats that frame as new, which is the
 * correct answer for a query that has not read yet anyway).
 */
export function appliedAfterFrame(
	applied: { sessionId: string; revision: number } | null,
	frame: { sessionId: string; revision: number } | null,
	sessionId: string | null,
): { sessionId: string; revision: number } | null {
	if (!frame || !sessionId) return applied;
	if (frame.sessionId !== sessionId) return applied;
	if (
		applied &&
		applied.sessionId === frame.sessionId &&
		applied.revision === frame.revision
	)
		return applied;
	return frame;
}

/**
 * The ledger read. See the module header for the freshness model.
 *
 * `retryDesktopQuery` and `staleTime: 10_000` are the desktop hooks' house
 * pattern (`use-projects-queries.ts` states the division): retries only where
 * the failure carries a status to retry AGAINST, and a ten-second window so a
 * remount does not re-read what the last surface just read.
 *
 * THE PROVIDER GATE, through `useOptionalQueryClient` (`useDesktopCapabilities`'
 * own pattern): the shared composer mounts in the mini view's document, which
 * carries no `QueryClientProvider`, and `useQuery` cannot be called without a
 * client at all - it throws before any option is read. A document with no
 * provider gets the inert fallback client and `provided: false`, the query is
 * DISABLED (never fetched from a client nobody reads, and `enabled` reads
 * absence as "this surface is not offered here"), and no state whatsoever is
 * written: the mini window, and any bare test harness, mount the composer
 * exactly as they did before this feature.
 */
export function useCodeRequests(
	sessionId: string | null,
	poll: CodeRequestsPoll,
) {
	useCodeRequestsFeedInvalidation(sessionId);
	const { query, refused, enabled } = useCodeRequestsQuery(sessionId, poll);
	// Keep the tracked result intact on ordinary transcript renders. Only
	// the enabled session reader may offer a retry after a sticky refusal.
	const result: typeof query & { retryRefused?: typeof query.refetch } =
		refused && enabled ? { ...query, retryRefused: query.refetch } : query;
	return result;
}

/**
 * A conversation already watches the feed through useCodeRequests above. A
 * conversation with inline chips can observe the full ledger without a second
 * invalidator replaying the last frame.
 */
export function useCodeRequestsQuery(
	sessionId: string | null,
	poll: CodeRequestsPoll,
) {
	const { client, provided } = useOptionalQueryClient();
	const capabilities = useDesktopCapabilities();
	const capable = desktopFeatureEnabled(capabilities.data, "code_requests");
	const summaryOnly = poll.summaryOnly ?? !poll.visible;
	const enabled = codeRequestsEnabled({
		sessionId,
		capable,
		pollEnabled: poll.enabled ?? true,
		provided,
	});
	const queryKey = summaryOnly
		? codeRequestsKeys.sessionSummary(sessionId ?? "")
		: codeRequestsKeys.session(sessionId ?? "");
	// This also runs on transcript renders. Address the exact key rather than
	// scanning the client's entire cache for every streamed delta.
	const ledger = () => client.getQueryCache().get(hashKey(queryKey));
	const query = useQuery(
		{
			queryKey,
			enabled,
			subscribed: enabled,
			queryFn: async ({ signal }) => {
				const entry = ledger();
				const frame = entry && feedRevisions.get(entry);
				try {
					const data = await desktopResult<DesktopCodeRequestsList>(
						{
							op: "code_requests.list",
							sessionId: sessionId ?? "",
							...(summaryOnly ? { summaryOnly: true } : {}),
						},
						{ signal },
					);
					if (
						entry &&
						!signal.aborted &&
						(data.session_id == null || data.session_id === sessionId)
					) {
						refusedReads.delete(entry);
						// Removing the last row unlinks the index. Only an empty full
						// read started after that zero frame can retire the watermark:
						// not a joined first GET or an answer overtaken by a new frame.
						// A refreshing scan still holds the chip until it settles.
						if (
							frame?.resetPending &&
							feedRevisions.get(entry) === frame &&
							!data.summary_only
						) {
							feedRevisions.set(
								entry,
								data.revision === 0 && data.rows?.length === 0
									? { revision: 0, resetFrom: frame.resetCeiling }
									: { revision: frame.revision },
							);
						}
					}
					return data;
				} catch (error) {
					// A retry clears failureReason; don't resurrect the preceding
					// successful read until the desktop accepts a new one.
					if (entry && !signal.aborted && readRefused(error)) {
						refusedReads.add(entry);
						if (summaryOnly && sessionId) {
							// The session is unavailable. A later compact success
							// cannot vouch for cached detail omitted from that sample.
							// Expire it without starting a read until there is demand.
							const full = client
								.getQueryCache()
								.get(hashKey(codeRequestsKeys.session(sessionId)));
							if (full?.state.data) {
								refusedReads.add(full);
								full.invalidate();
							}
						}
					}
					throw error;
				}
			},
			// Keep rail/chip counts and attention dot steady across the
			// `sessionSummary` -> `session` key transition when opening the drawer.
			placeholderData:
				!summaryOnly && sessionId
					? () => {
							const key = codeRequestsKeys.sessionSummary(sessionId);
							const sample = client.getQueryCache().get(hashKey(key));
							if (sample && !refusedReads.has(sample)) {
								return client.getQueryData<DesktopCodeRequestsList>(key);
							}
						}
					: undefined,
			retry: retryDesktopQuery,
			staleTime: LEDGER_STALE_MS,
			refetchInterval: (query) =>
				intervalFor(
					query.state.data as DesktopCodeRequestsList | undefined,
					poll,
				),
			refetchIntervalInBackground: false,
		},
		client,
	);
	const entry = ledger();
	return {
		enabled,
		query,
		available: capable && provided,
		// A display snapshot must expire with this session's cache entry too.
		ledgerIdentity: entry,
		feed: entry && feedRevisions.get(entry),
		refused:
			readRefused(query.failureReason) || (entry && refusedReads.has(entry)),
		stale: useCallback(() => entry?.isStaleByTime(LEDGER_STALE_MS), [entry]),
	};
}

/**
 * The feed invalidation: a `code_requests` frame for THIS session re-reads the
 * list. The transport (revisions) lives in `use-desktop-feed`; the KEY belongs
 * to this module, so the effect that spends it lives beside the key, exactly as
 * `useAuthoringRefresh` states the split for the authoring lists.
 *
 * A FRAME FOR ANOTHER SESSION IS IGNORED (`appliedAfterFrame`): the ledger is
 * per conversation, and invalidating this session's key because a DIFFERENT
 * conversation's index moved would refetch a list nothing changed. The pane
 * mounts for one session at a time, so last-frame-wins is the whole state this
 * needs; a switch remounts the query and fetches fresh regardless.
 */
const CODE_REQUESTS_FEED_PICK = ["codeRequestsRevision"] as const;

function useCodeRequestsFeedInvalidation(sessionId: string | null) {
	// Only re-render when code_requests frames arrive, not on every feed tick.
	const { codeRequestsRevision } = useDesktopFeed({
		pick: CODE_REQUESTS_FEED_PICK,
	});
	/*
	 * The invalidation's own provider gate, same reason as `useCodeRequests`':
	 * a document with no `QueryClientProvider` (the mini view) must not run an
	 * invalidation against a client nobody reads - `provided` false
	 * short-circuits the client read and the effect.
	 */
	const { client: queryClient, provided } = useOptionalQueryClient();
	const applied = useRef<{ sessionId: string; revision: number } | null>(null);
	useEffect(() => {
		if (!provided) return;
		const next = appliedAfterFrame(
			applied.current,
			codeRequestsRevision,
			sessionId,
		);
		if (next === applied.current) return;
		applied.current = next;
		if (!sessionId || !next) return;
		// Invalidation joins a first GET that has no cached data. Its eventual
		// success clears isInvalidated even when it predates this frame.
		const full = queryClient
			.getQueryCache()
			.get(hashKey(codeRequestsKeys.session(sessionId)));
		if (full) {
			const revision = Math.max(
				feedRevisions.get(full)?.revision ?? 0,
				next.revision,
			);
			if (next.revision === 0) {
				// Zero can be the first frame after both GETs. Snapshot their
				// revisions before invalidation: a failed compact read keeps its
				// old sample, but a later reply must not raise the reset ceiling.
				const cachedRevision = (key: readonly string[]) => {
					const data = queryClient.getQueryData<DesktopCodeRequestsList>(key);
					if (data?.session_id != null && data.session_id !== sessionId)
						return 0;
					return data?.revision ?? 0;
				};
				feedRevisions.set(full, {
					revision,
					resetPending: true,
					resetCeiling: Math.max(
						revision,
						cachedRevision(codeRequestsKeys.session(sessionId)),
						cachedRevision(codeRequestsKeys.sessionSummary(sessionId)),
					),
				});
			} else {
				feedRevisions.set(full, { revision });
			}
		}
		void queryClient.invalidateQueries({
			queryKey: codeRequestsKeys.session(sessionId),
		});
	}, [codeRequestsRevision, sessionId, queryClient, provided]);
}

/**
 * The refresh mutation: the pane bar's Refresh, and the only press in this
 * feature that reaches the network on its own (`POST …/refresh {force: true}`
 * bypasses the TTL but not a host's rate-limit window - the cooling line says
 * when one is open, and the route's own 202 says the fetch is in flight).
 *
 * THE INVALIDATION AFTER THE POST IS DELIBERATE: the GET answers from the
 * cache without blocking, so a bare re-read would paint the same rows; the
 * write marks the key dirty, and the re-read then finds the fresh set the
 * background fetch landed (or the frame that says it landed). The mutation's
 * success is not a claim that data arrived - the feed is what says that.
 */
export function useRefreshCodeRequests(sessionId: string | null) {
	const { client: queryClient, provided } = useOptionalQueryClient();
	return useMutation(
		{
			/*
			 * The 202 receipt is RETURNED rather than discarded: its `accepted` and
			 * `note` are the backend's own sentence about the two halves, and the
			 * pane's quiet cue after a press reads them (UX round 1, U3).
			 */
			mutationFn: async () =>
				desktopResult<DesktopCodeRequestRefreshReceipt>({
					op: "code_requests.refresh",
					sessionId: sessionId ?? "",
					force: true,
				}),
			onSuccess: () => {
				if (!provided) return;
				if (!sessionId) return;
				void queryClient.invalidateQueries({
					queryKey: codeRequestsKeys.session(sessionId),
				});
			},
		},
		queryClient,
	);
}

/**
 * The composer chip's state: whether the chip shows at all, the counts that
 * name it, and the one label its tooltip and its announced name share.
 *
 * THE HOST GATE IS THE FIRST TERM. A chip is a DOOR; it may only be drawn in a
 * document that has somewhere to open (the right slot), and the honest signal
 * for that is the store's route fact - the same fact every pane's drawability
 * reads. The mini quick-send window mounts a composer and no chat surface, so
 * `mounted` is false there and the chip cannot appear; a control whose press
 * opens nothing is the dead affordance this codebase refuses elsewhere.
 *
 * THE CHIP NEVER POLLS (QA round 1, Q-2 / review F5). It passes
 * `visible: false`: its count rides the desktop-feed frame and the
 * window-focus refetch, and a closed pane's chip running a 60 s timer was the
 * defect - an idle conversation paid a local GET forever. `sessionLive` is not
 * a parameter at all any more: with no timer it decided nothing, and the one
 * caller passed a transport reading that was always true.
 */
export function useCodeRequestsChip(sessionId: string | null, open = false) {
	const hosted = useUiPreferencesStore((s) => s.rightSlotRoute.mounted);
	const query = useCodeRequests(sessionId, {
		visible: false,
		summaryOnly: !open,
		sessionLive: false,
		/*
		 * A WINDOW WITH NO SLOT READS NOTHING: with `hosted` false the query is
		 * DISABLED rather than merely hidden, so the mini quick-send window does not
		 * fire a local GET per session for a chip it cannot draw (the fail-closed
		 * direction this plane states everywhere else).
		 */
		enabled: hosted,
	});
	const data = query.data;
	return useMemo(
		() => chipState(hosted, data?.rows ?? [], open, data),
		[hosted, data, open],
	);
}

/**
 * Derive total/opened/mentioned counts and attention cause from either a
 * `summary_only=1` backend response or a full-row legacy response.
 */
export function summarizeCodeRequests(
	data: DesktopCodeRequestsList | null | undefined,
): {
	total: number;
	opened: number;
	mentioned: number;
	cause: string | null;
} {
	const rows = data?.rows ?? [];
	const hasSummaryCounts =
		data?.summary_only === true ||
		typeof data?.opened_count === "number" ||
		typeof data?.mentioned_count === "number" ||
		typeof data?.total_count === "number";
	if (hasSummaryCounts && data) {
		const hasExplicitOpened = typeof data.opened_count === "number";
		const hasExplicitMentioned = typeof data.mentioned_count === "number";
		const hasExplicitSplit = hasExplicitOpened || hasExplicitMentioned;
		const total =
			typeof data.total_count === "number"
				? data.total_count
				: typeof data.counts?.total === "number"
					? data.counts.total
					: hasExplicitSplit
						? (data.opened_count ?? 0) + (data.mentioned_count ?? 0)
						: rows.length;
		let opened = 0;
		let mentioned = 0;
		if (hasExplicitSplit) {
			opened = hasExplicitOpened
				? (data.opened_count as number)
				: Math.max(0, total - (data.mentioned_count as number));
			mentioned = hasExplicitMentioned
				? (data.mentioned_count as number)
				: Math.max(0, total - opened);
		} else if (data.summary_only !== true) {
			// Full non-summary payload with an optional total_count: derive relation split.
			const groups = groupRows(rows);
			opened = groups.opened.length;
			mentioned = groups.mentioned.length;
		}
		// When `summary_only === true` lacks `opened_count`/`mentioned_count`, leave
		// both `0` so callers present `total` honestly rather than misreporting the
		// capped <= 5 attention sample as the full opened/mentioned split.
		const cause =
			data.attention_cause !== undefined
				? localizeAttentionCause(data.attention_cause)
				: attentionCause(rows);
		return { total, opened, mentioned, cause };
	}
	const groups = groupRows(rows);
	return {
		total: rows.length,
		opened: groups.opened.length,
		mentioned: groups.mentioned.length,
		cause: attentionCause(rows),
	};
}

/**
 * The chip's whole derived state, pure (`useCodeRequestsChip` is the wrapper):
 * whether the chip shows, the counts that name it, and the one label its
 * tooltip and announced name share.
 */
export function chipState(
	hosted: boolean,
	rows: DesktopCodeRequestRow[],
	open = false,
	summary?: DesktopCodeRequestsList | null,
) {
	const derived =
		summary &&
		(summary.summary_only === true ||
			typeof summary.opened_count === "number" ||
			typeof summary.mentioned_count === "number" ||
			typeof summary.total_count === "number")
			? summarizeCodeRequests({ ...summary, rows })
			: null;
	const groups = derived ? null : groupRows(rows);
	const total = derived ? derived.total : rows.length;
	const opened = derived ? derived.opened : (groups?.opened.length ?? 0);
	const mentioned = derived
		? derived.mentioned
		: (groups?.mentioned.length ?? 0);
	/*
	 * THE CAUSE, not a boolean (D5/U6): "findings open" was stated when the only
	 * cause was a red pipeline.
	 */
	const cause = derived ? derived.cause : attentionCause(rows);
	return {
		show: hosted && total > 0,
		count: total,
		opened,
		mentioned,
		attention: cause !== null,
		cause,
		label: chipLabel(total, opened, mentioned, cause, open),
	};
}
