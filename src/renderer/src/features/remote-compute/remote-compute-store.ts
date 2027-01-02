/**
 * Remote compute's reads and writes: react-query hooks, and the one place this
 * family's refusal envelope is turned into something a surface can act on.
 *
 * WHY REACT QUERY AND NOT A STORE, although the plan named the file `*-store.ts`:
 * every catalogue read in this app is a `useQuery` (`peers.list`, `networks.list`,
 * `profiles.list`), and a second caching idiom beside the established one is a
 * defect. The name is kept so the reader who looks for the store finds the file.
 *
 * THE REFUSAL ENVELOPE IS THIS FAMILY'S OWN, which is why `desktopResult` is not
 * used here. The desktop plane's generic refusal body is `{detail: …}`; remote
 * compute answers `{error: {code, message, retry_after?}}`, where `message` is ALREADY
 * the sentence a user should read (the server that refused translates it). Reading it
 * through the generic helper would have replaced that sentence with the placeholder
 * and thrown away the code the affordances are chosen by. So the family posts its own
 * calls through `desktopRequest` and raises `RemoteRefusal`, which carries the
 * server's sentence verbatim plus the two fields a remedy needs.
 *
 * THE POLLING, WITH ITS NUMBERS AND THEIR REASONS.
 *
 * - THE CAPABILITY READ AND THE RUN LIST: 30 s, the app's own catalogue cadence, and
 *   `refetchIntervalInBackground: false` so a window behind another one costs nothing.
 *   This read is a provider call on the daemon's side, so it is not free - the same
 *   argument the mesh store records for its own catalogue. It is also the cadence the
 *   picker's aggregate is allowed to be stale by: a run that finishes while the
 *   dropdown is open decrements on the next read, and the dropdown is not a
 *   notification surface (the card is).
 * - ONE LIVE RUN: 5 s, while it can still change. A run spends money per metered
 *   second and its hold and status are the facts a user watches, so a card is the one
 *   surface in this app that polls faster than the catalogue cadence - but only while
 *   it has something to say. The interval stops on the first settled status, and it
 *   stops anyway once the run's own `deadline_at` is more than `REMOTE_RUN_POLL_GRACE_MS`
 *   in the past: a run whose record stops moving is not worth an unbounded poll, and
 *   the card says it is no longer updating rather than spinning forever.
 * - NOTHING POLLS WHILE THE FAMILY IS OFF: every hook takes an `enabled` flag derived
 *   from the read's own answer, and the picker passes the answer rather than the
 *   literal `true` - an answered `{enabled: false}` is a group that does not exist,
 *   so it costs no further read while the popover stays open (agent review m2).
 * - A READ THAT KEEPS FAILING BACKS OFF, AND A 429'S OWN PACE WINS (agent review m1).
 *   `retry: false` stops react-query's immediate retries but says nothing about the
 *   INTERVAL, and a constant interval against a route answering 500 is an unbounded
 *   poll of a broken surface. So each polling read delays by its last `retry_after`
 *   when the refusal carried one, and otherwise doubles up to
 *   `REMOTE_POLL_MAX_DELAY_MS`, stopping after `REMOTE_POLL_MAX_FAILURES` consecutive
 *   failures - the run's own deadline cannot bound it, because that deadline arrives
 *   in the body that failed.
 */

import { retryDesktopMutation } from "@shared/api/local-operator/backend-error";
import {
	DesktopControlError,
	desktopRequest,
	userFacingMessage,
} from "@shared/api/local-operator/desktop-api";
import {
	type CloudComputeMode,
	type CloudFileEntry,
	CloudRefusal,
	type CloudSessionSummary,
	normalizeCloudCapacity,
	normalizeCloudDownloadUrl,
	normalizeCloudFiles,
	normalizeCloudSession,
	normalizeCloudSessionList,
	unwrapCloudBody,
} from "@shared/cloud-types";
import {
	observedRadientAuthority,
	radientAuthorityPending,
	radientAuthoritySnapshot,
	readForRadientAccount,
	subscribeRadientAuthority,
	useObservedRadientAuthority,
} from "@shared/hooks/radient-account-authority";
import { t } from "@shared/i18n";
import {
	resetCloudAccess,
	useCanonicalSessionsStore,
} from "@shared/store/canonical-sessions-store";
import {
	type MutateOptions,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useLayoutEffect } from "react";
import type { DesktopRequest } from "../../../../shared/desktop-contract";
import { runSwitchComputeModeAndWake } from "./cloud-compute-model";
import {
	type RemoteComputeRead,
	type RemoteRun,
	type RemoteRunList,
	remoteComputeRead,
	remoteRunEnvelope,
	remoteRunList,
	remoteRunPhase,
} from "./remote-compute-types";

export const remoteComputeKeys = {
	read: ["desktop", "remote_compute", "read"] as const,
	runs: ["desktop", "remote_compute", "runs"] as const,
	run: (runId: string) => ["desktop", "remote_compute", "runs", runId] as const,
};

/** The catalogue cadence this family's two listing reads ride. */
export const REMOTE_COMPUTE_POLL_MS = 30_000;

/**
 * The cadence an OPEN picker re-reads at.
 *
 * TEN SECONDS, THE READ'S OWN `staleTime`, not the catalogue's thirty. The picker is
 * the surface whose row decides whether a money action is offered at all, and UX round
 * 1 measured it offering `sign in to use` for 29.7 s while the daemon had already
 * answered `signed-in` (U2). A closed picker still costs the catalogue cadence, and
 * the read is shared by query key, so a card beside it rides whichever cadence is
 * already running.
 */
export const REMOTE_COMPUTE_OPEN_POLL_MS = 10_000;

/** One live run's cadence. See this file's header for why it is the only fast one. */
export const REMOTE_RUN_POLL_MS = 5_000;

/** Consecutive failed reads after which a polling read stops rather than spins. */
export const REMOTE_POLL_MAX_FAILURES = 5;

/** The ceiling a backing-off poll reaches before it stops. */
export const REMOTE_POLL_MAX_DELAY_MS = 5 * 60_000;

/**
 * How long after its own deadline a run is still polled.
 *
 * Not a liveness fence: a run that is still going past its deadline is a fact the
 * server owns, and this number exists only to bound a card's polling. Five minutes is
 * long enough to catch a settle that lands after the deadline refuses new work, and
 * short enough that a record nobody will ever update stops costing requests.
 */
export const REMOTE_RUN_POLL_GRACE_MS = 5 * 60_000;

/**
 * A refusal from this family, with the server's own sentence.
 *
 * `code` selects the AFFORDANCE and never the wording (see `remoteRemedy`), and
 * `retryAfterMs` is the route's own `Retry-After` in milliseconds - the countdown a
 * retry remedy shows comes from here or from nowhere.
 */
export class RemoteRefusal extends Error {
	readonly code: string;
	readonly retryAfterMs: number | null;

	constructor(code: string, message: string, retryAfterMs: number | null) {
		super(message);
		this.name = "RemoteRefusal";
		this.code = code;
		this.retryAfterMs = retryAfterMs;
	}
}

/**
 * `Retry-After`, in the body this family's route restates it in.
 *
 * THE BODY, NOT A HEADER, and that is the transport's shape rather than a choice:
 * `DesktopResponse` is `{status, body}` with no headers, and main's relay does not
 * forward them - it has to restate `Retry-After` in the body for any renderer to see
 * it (`src/main/desktop-transport.ts`). An earlier version took a header argument
 * that no caller could ever supply and documented a precedence the transport cannot
 * deliver; a branch that is unreachable is a claim, and this one was false (agent
 * review n1).
 *
 * The spelling is standardised in SECONDS; the body field is read in seconds and
 * returned in milliseconds, because every countdown here is milliseconds.
 */
function retryAfterMs(body: unknown): number | null {
	const raw =
		typeof body === "object" && body !== null && "retry_after" in body
			? (body as { retry_after?: unknown }).retry_after
			: undefined;
	if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
		return Math.round(raw * 1000);
	}
	return null;
}

/**
 * One call, in this family's envelope.
 *
 * A NON-2XX ANSWER THAT CARRIES `error` IS THE SERVER'S OWN SENTENCE and is raised as
 * `RemoteRefusal`; a non-2xx answer that does NOT is a transport or version problem and
 * keeps the generic helper's wording, because inventing a remedy for a body this
 * family does not recognise is how a user gets sent to a sign-in for a 404.
 */
export async function remoteCall<T>(request: DesktopRequest): Promise<T> {
	let response: { status: number; body: unknown };
	try {
		response = await desktopRequest(request);
	} catch (error) {
		if (error instanceof DesktopControlError) {
			throw new RemoteRefusal(
				"transport",
				userFacingMessage(error, t("ui.chat.remote_compute.store.transport")),
				error.retryAfterMs ?? null,
			);
		}
		throw error;
	}
	const body = response.body;
	if (response.status >= 200 && response.status < 300) {
		const result =
			typeof body === "object" && body !== null && "result" in body
				? (body as { result: unknown }).result
				: body;
		return result as T;
	}
	const envelope =
		typeof body === "object" && body !== null && "error" in body
			? (body as { error?: unknown }).error
			: null;
	if (typeof envelope === "object" && envelope !== null) {
		const shape = envelope as {
			code?: unknown;
			message?: unknown;
			retry_after?: unknown;
		};
		const code = typeof shape.code === "string" ? shape.code : "unknown";
		const message =
			typeof shape.message === "string" && shape.message.trim()
				? shape.message
				: t("ui.chat.remote_compute.store.refused");
		throw new RemoteRefusal(code, message, retryAfterMs(shape));
	}
	/*
	 * A 404 WITH NO BODY IS THE RUN, NOT THE ROUTE. The route set is fixed and the app
	 * reached it (the family's read answered), so a bodiless not-found names a record
	 * that is gone - which is the `not_found` code, and its remedy is a re-read rather
	 * than a retry.
	 */
	throw new RemoteRefusal(
		response.status === 404 ? "not_found" : "unrecognised",
		response.status === 404
			? t("ui.chat.remote_compute.card.not_found")
			: t("ui.chat.remote_compute.store.refused"),
		null,
	);
}

/**
 * How long a polling read waits before its next attempt.
 *
 * PURE AND EXPORTED so the numbers are testable without a timer. The order is the
 * one the route asked for: a refusal that stated `retry_after` wins over anything
 * this file would invent, because the server is the only party that knows when it
 * will be ready (a 429 measured at 7 s must not be re-asked at 5 s). Otherwise the
 * delay doubles from the caller's own cadence, and after
 * `REMOTE_POLL_MAX_FAILURES` consecutive failures the answer is `false` - a surface
 * that has failed five times is a surface whose next read will fail too, and the
 * user's own re-read (the retry affordance, a reopened picker) is what restarts it.
 */
export function remotePollDelayMs(input: {
	baseMs: number;
	failures: number;
	retryAfterMs: number | null;
}): number | false {
	const { baseMs, failures, retryAfterMs } = input;
	if (failures <= 0) return baseMs;
	if (failures >= REMOTE_POLL_MAX_FAILURES) return false;
	if (retryAfterMs !== null && retryAfterMs > 0) {
		return Math.min(retryAfterMs, REMOTE_POLL_MAX_DELAY_MS);
	}
	return Math.min(baseMs * 2 ** failures, REMOTE_POLL_MAX_DELAY_MS);
}

/** The delay for one query state, from the refusal it is carrying (if any). */
function pollDelay(
	state: { error: unknown; fetchFailureCount: number },
	baseMs: number,
): number | false {
	const error = state.error;
	return remotePollDelayMs({
		baseMs,
		failures: state.fetchFailureCount,
		retryAfterMs:
			error instanceof RemoteRefusal || error instanceof CloudRefusal
				? error.retryAfterMs
				: null,
	});
}

/**
 * `GET /v1/desktop/remote-compute`.
 *
 * `enabled` is the family's switch and the caller's own gate: a read that answers
 * `{enabled: false}` is a family this backend does not serve, and the picker's group
 * does not exist for it.
 *
 * `pollMs` is the caller's own cadence, because two callers want two: a control that
 * is OPEN is answered at `REMOTE_COMPUTE_OPEN_POLL_MS`, one that is only present at
 * the catalogue's thirty seconds.
 */
export function useRemoteComputeRead(
	enabled: boolean,
	{ pollMs = REMOTE_COMPUTE_POLL_MS } = {},
) {
	return useQuery({
		queryKey: remoteComputeKeys.read,
		enabled,
		queryFn: async () =>
			remoteComputeRead(
				await remoteCall<unknown>({ op: "remote_compute.read" }),
			),
		retry: false,
		staleTime: 10_000,
		refetchInterval: (query) =>
			enabled ? pollDelay(query.state, pollMs) : false,
		refetchIntervalInBackground: false,
		refetchOnWindowFocus: true,
	});
}

/**
 * `GET …/runs`: every row the server holds, tagged by source.
 *
 * `server` is the answer's own verdict and one of its values is not a failure:
 * `signed-out` means these rows came from this device's record rather than the
 * provider, which is the state the list draws as "last known" instead of "empty".
 */
export function useRemoteRuns(enabled: boolean, { poll = true } = {}) {
	return useQuery({
		queryKey: remoteComputeKeys.runs,
		enabled,
		queryFn: async () =>
			remoteRunList(await remoteCall<unknown>({ op: "remote_compute.runs" })),
		retry: false,
		staleTime: 10_000,
		refetchInterval: (query) =>
			enabled && poll ? pollDelay(query.state, REMOTE_COMPUTE_POLL_MS) : false,
		refetchIntervalInBackground: false,
	});
}

/**
 * How long until this run should be read again, or `false` to stop.
 *
 * A PURE FUNCTION SO THE BOUND IS TESTABLE without a timer: settled statuses stop
 * immediately, and an in-flight run past its deadline stops `REMOTE_RUN_POLL_GRACE_MS`
 * after it. A run with no `deadline_at` keeps the live cadence - it has not told us
 * when it ends, and guessing an end would stop watching a run that is still spending.
 */
export function remoteRunPollMs(
	run: Pick<RemoteRun, "status" | "deadline_at">,
	now: number,
): number | false {
	if (remoteRunPhase(run.status) !== "in-flight") return false;
	if (
		run.deadline_at !== null &&
		now - run.deadline_at > REMOTE_RUN_POLL_GRACE_MS
	) {
		return false;
	}
	return REMOTE_RUN_POLL_MS;
}

/**
 * `GET …/runs/{id}`, on the card's own cadence.
 *
 * `now` IS AN INPUT rather than read inside the query, so the caller's ticking clock
 * (one interval per card) is what decides when the poll stops - a query function that
 * called `Date.now()` would answer a different interval on every render and React
 * Query would restart the timer with it.
 */
export function useRemoteRun(runId: string | null, now: number) {
	const queryClient = useQueryClient();
	return useQuery({
		queryKey: runId
			? remoteComputeKeys.run(runId)
			: ["desktop", "remote_compute", "run", "none"],
		enabled: Boolean(runId),
		queryFn: async () => {
			const run = remoteRunEnvelope(
				await remoteCall<unknown>({
					op: "remote_compute.run",
					runId: runId ?? "",
				}),
			);
			/*
			 * THE ROW THAT CAME BACK IS THE TRUTH, so it is also written where the LIST
			 * read keeps its rows: a card and the runs list showing two different
			 * statuses for one run is the class of disagreement this app avoids by
			 * settling the shared entry rather than keeping a private copy.
			 */
			if (run) {
				queryClient.setQueryData<RemoteRunList>(
					remoteComputeKeys.runs,
					(previous) =>
						previous
							? {
									...previous,
									runs: previous.runs.map((row) =>
										row.id === run.id ? run : row,
									),
								}
							: previous,
				);
			}
			return run;
		},
		retry: false,
		refetchInterval: (query) => {
			const data = query.state.data;
			const cadence = data ? remoteRunPollMs(data, now) : REMOTE_RUN_POLL_MS;
			/*
			 * A FAILED READ IS PACED BY ITS FAILURES, not by a cadence it cannot reach: a
			 * 404 on a run record used to be re-asked every five seconds for as long as
			 * the card was on screen (agent review m1). `false` here stops the loop.
			 */
			return cadence === false ? false : pollDelay(query.state, cadence);
		},
		refetchIntervalInBackground: false,
	});
}

/** What a start sends. `networkId` is only ever the sheet's own choice. */
export type RemoteRunStartInput = {
	directory: string;
	prompt: string;
	networkId: string;
	/** The caller's once-per-intent key: the SAME value is resent on a retry. */
	idempotencyKey?: string;
};

/**
 * A REFUSAL IS NOT RE-SENT (UX round 2, U8; every write in the family since agent
 * review round 3, MINOR-1).
 *
 * The app's default is one retry per failed write (`shared/api/query-client.ts`),
 * which is right for a transport hiccup and wrong for an answer: the daemon logged
 * every refused write twice, ~1.08 s apart, and the sentence reached the surface only
 * after the second refusal's backoff - so a `run_limit` read as an unresponsive
 * button for over a second, and a 429 spent a second unit of the server's own rate
 * limit to learn what the first answer already said. A refusal to CANCEL is the
 * ordinary race where a run settled between the render and the press, and re-sending
 * it makes the daemon log the same `not_running` twice.
 *
 * Everything this family raises is a `RemoteRefusal`, including the case where
 * nothing answered at all (`code: "transport"`), which is the one shape worth one
 * more send; `retryDesktopMutation` still owns the policy for a `DesktopControlError`
 * that escapes `remoteCall`. The predicate is one function rather than a closure per
 * hook because the three writes are the same rule, and the start's copy of it had
 * already stopped being the only one that needed it.
 */
export function remoteRefusalRetry(
	failureCount: number,
	error: Error,
): boolean {
	if (error instanceof RemoteRefusal && error.code !== "transport")
		return false;
	return retryDesktopMutation(failureCount, error);
}

/**
 * `POST …/runs`.
 *
 * THE START IS NOT A POLL and never retries itself: an `idempotency_conflict` or a
 * `run_limit` is a sentence for the user, and a mutation that retried would spend
 * twice for one press. The `requestId` is the caller's, so a press that was refused
 * and re-pressed replays instead of starting a second run.
 */
export function useRemoteRunStart() {
	const queryClient = useQueryClient();
	return useMutation({
		/* A refusal is not re-sent: see `remoteRefusalRetry`. */
		retry: remoteRefusalRetry,
		mutationFn: async (input: RemoteRunStartInput) => {
			const answer = await remoteCall<{ run?: unknown }>({
				op: "remote_compute.start",
				directory: input.directory,
				prompt: input.prompt,
				tier: "cloud_run",
				networkId: input.networkId,
				...(input.idempotencyKey
					? { idempotencyKey: input.idempotencyKey }
					: {}),
			});
			const run = remoteRunEnvelope(answer);
			if (!run) {
				throw new RemoteRefusal(
					"unrecognised",
					t("ui.chat.remote_compute.store.accepted_without_run"),
					null,
				);
			}
			return run;
		},
		onSuccess: (run) => {
			queryClient.setQueryData(remoteComputeKeys.run(run.id), run);
			void queryClient.invalidateQueries({ queryKey: remoteComputeKeys.runs });
			void queryClient.invalidateQueries({ queryKey: remoteComputeKeys.read });
		},
	});
}

/** `POST …/runs/{id}/cancel`: stops a run that can still spend. */
export function useRemoteRunCancel() {
	const queryClient = useQueryClient();
	return useMutation({
		/* A refusal is not re-sent: see `remoteRefusalRetry`. */
		retry: remoteRefusalRetry,
		mutationFn: async (runId: string) => {
			const answer = await remoteCall<{ run?: unknown } | null>({
				op: "remote_compute.cancel",
				runId,
			});
			// `{run: null}` is a real answer: the route stopped the run and the record
			// was already gone. The surfaces re-read rather than holding a stale row.
			return remoteRunEnvelope(answer);
		},
		onSettled: (_data, _error, runId) => {
			void queryClient.invalidateQueries({
				queryKey: remoteComputeKeys.run(runId),
			});
			void queryClient.invalidateQueries({ queryKey: remoteComputeKeys.runs });
			void queryClient.invalidateQueries({ queryKey: remoteComputeKeys.read });
		},
	});
}

/**
 * `DELETE …/runs/{id}`: forgets a run that can no longer spend.
 *
 * Offered only once a run has settled, because deleting a live one would leave a
 * process spending with no row on any surface to cancel it from.
 */
export function useRemoteRunDelete() {
	const queryClient = useQueryClient();
	return useMutation({
		/* A refusal is not re-sent: see `remoteRefusalRetry`. */
		retry: remoteRefusalRetry,
		mutationFn: async (runId: string) => {
			await remoteCall<unknown>({ op: "remote_compute.delete", runId });
			return runId;
		},
		onSuccess: (runId) => {
			queryClient.removeQueries({ queryKey: remoteComputeKeys.run(runId) });
			void queryClient.invalidateQueries({ queryKey: remoteComputeKeys.runs });
			void queryClient.invalidateQueries({ queryKey: remoteComputeKeys.read });
		},
	});
}

/** Whether a read answered the family at all, for a caller's own gate. */
export function remoteComputeServed(
	read: RemoteComputeRead | undefined,
): boolean {
	return read?.enabled === true;
}

/* ------------------------------------------------------------------ *
 * Radient Cloud session family (`/v1/desktop/cloud-sessions...` BFF)   *
 * ------------------------------------------------------------------ */

export const CLOUD_CAPACITY_POLL_MS = 15_000;
export const CLOUD_SESSIONS_POLL_MS = 8_000;

export const cloudKeys = {
	capacity: ["desktop", "cloud_capacity", "read"] as const,
	sessions: ["desktop", "cloud_sessions"] as const,
	session: (id: string) => ["desktop", "cloud_sessions", "detail", id] as const,
	files: (id: string) => ["desktop", "cloud_sessions", "files", id] as const,
};

/**
 * Calls the local daemon's Radient Cloud BFF (`Depends(require_desktop)`; the
 * daemon holds the Radient OAuth token - the renderer never sees one). Raises
 * `CloudRefusal` whose `message` is only a machine code; callers render
 * `cloudRefusalView` so server prose never reaches the screen.
 */
export async function cloudCall<T = unknown>(
	request: DesktopRequest,
	signal?: AbortSignal,
): Promise<T> {
	let response: { status: number; body: unknown };
	try {
		response = await desktopRequest(request, { signal });
	} catch (error) {
		if (error instanceof CloudRefusal) throw error;
		const e = error as {
			status?: unknown;
			code?: unknown;
			retryAfterMs?: unknown;
			detail?: unknown;
		} | null;
		const status = typeof e?.status === "number" ? e.status : 0;
		const d =
			e?.detail && typeof e.detail === "object"
				? (e.detail as Record<string, unknown>)
				: undefined;
		const body =
			d &&
			(d.error ||
				d.code ||
				d.retry_after ||
				d.retry_after_ms ||
				d.limit ||
				d.silent)
				? d
				: {
						error: {
							code: typeof e?.code === "string" ? e.code : "transport",
							...(typeof e?.retryAfterMs === "number"
								? { retry_after_ms: e.retryAfterMs }
								: {}),
						},
					};
		throw CloudRefusal.fromResponse(status, body);
	}
	if (response.status >= 200 && response.status < 300) {
		const inner = unwrapCloudBody(response.body);
		// P4 BFF maps `session_running`/`session_deleting` to HTTP 200 `{silent:true, code}`:
		// surface as a typed 409 machine refusal so callers refetch quietly (never paint a card).
		if (
			inner &&
			typeof inner === "object" &&
			(inner as { silent?: unknown }).silent === true
		) {
			const sc = (inner as { code?: unknown }).code;
			throw new CloudRefusal({
				status: 409,
				code: typeof sc === "string" ? sc : "conflict",
			});
		}
		return inner as T;
	}
	throw CloudRefusal.fromResponse(response.status, response.body);
}

function invalidateCloudData(queryClient: ReturnType<typeof useQueryClient>) {
	void queryClient.invalidateQueries({ queryKey: cloudKeys.sessions });
	void queryClient.invalidateQueries({ queryKey: cloudKeys.capacity });
}

export function useCloudCapacity(
	enabled: boolean,
	{ pollMs = CLOUD_CAPACITY_POLL_MS }: { pollMs?: number } = {},
) {
	const { accountId, token } = useObservedRadientAuthority();
	const query = useQuery({
		queryKey: [...cloudKeys.capacity, token],
		enabled: enabled && !!accountId,
		queryFn: async () =>
			normalizeCloudCapacity(await cloudCall({ op: "cloud_capacity.read" })),
		staleTime: 5_000,
		retry: false,
		// Off-switch (`enabled:false` / `offered:false`) is a group that does not
		// exist: stop polling immediately once answered (reviewer m3), and honor
		// retry-after backoff on repeated failures via `pollDelay`.
		refetchInterval: (query) => {
			if (!enabled || !accountId) return false;
			const d = query.state.data;
			if (d && (d.enabled === false || d.offered === false)) return false;
			return pollDelay(query.state, pollMs);
		},
		refetchIntervalInBackground: false,
	});
	// Cached data may survive an in-flight refresh or a 503. It can still drive
	// catalogue visibility, but must not advertise or authorize an hourly rate.
	return {
		...query,
		quote: query.isSuccess && query.fetchStatus === "idle" ? query.data : null,
	};
}

// The API orders by creation, not activity. Always refresh the head; spend at
// most Core's five 100-row pages per poll, carrying a deeper cursor forward.
// Only an uninterrupted, well-formed walk from the head can disprove a row.
type CloudWalk = {
	items: CloudSessionSummary[];
	complete: boolean;
	resume: string | null;
};

function cloudAccessDenied(error: unknown) {
	return (
		error instanceof CloudRefusal &&
		(error.status === 401 || error.status === 403)
	);
}

export function useCloudSessions(
	enabled: boolean,
	{ pollMs = CLOUD_SESSIONS_POLL_MS }: { pollMs?: number } = {},
) {
	const client = useQueryClient();
	const { accountId, token } = useObservedRadientAuthority();
	const queryKey = [
		...cloudKeys.sessions,
		"list",
		enabled ? token : null,
	] as const;
	return useQuery({
		queryKey,
		enabled: enabled && !!accountId,
		queryFn: async ({ signal }): Promise<CloudWalk> => {
			const start = useCanonicalSessionsStore.getState();
			const resume = start.cloudCatalogueEnabled
				? client.getQueryData<CloudWalk>(queryKey)?.resume
				: null;
			const rows = new Map<string, CloudSessionSummary>();
			const visited = new Set<string>();
			let cursor: string | undefined;
			let partial = false;
			for (let page = 0; page < 5; page++) {
				signal.throwIfAborted();
				if (
					radientAuthoritySnapshot(client) !== token ||
					start.cloudAccessGeneration !==
						useCanonicalSessionsStore.getState().cloudAccessGeneration
				)
					throw new Error("Account authority changed");
				let answer: ReturnType<typeof normalizeCloudSessionList>;
				try {
					answer = normalizeCloudSessionList(
						await readForRadientAccount(client, accountId, () =>
							cloudCall(
								{ op: "cloud_sessions.list", limit: 100, cursor },
								signal,
							),
						),
					);
				} catch (error) {
					// Never turn a denial into a partial success. A failed tail, on
					// the other hand, says nothing about the fresh head or missing rows.
					if (
						cloudAccessDenied(error) &&
						!signal.aborted &&
						start.cloudAccessGeneration ===
							useCanonicalSessionsStore.getState().cloudAccessGeneration &&
						radientAuthoritySnapshot(client) === token
					)
						resetCloudAccess(token, false);
					if (
						!page ||
						cloudAccessDenied(error) ||
						signal.aborted ||
						radientAuthoritySnapshot(client) !== token
					)
						throw error;
					partial = true;
					cursor = undefined;
					break;
				}
				for (const row of answer.sessions) {
					if (rows.has(row.canonicalId)) partial = true;
					else rows.set(row.canonicalId, row);
				}
				if (answer.partial) {
					if (!rows.size) throw new CloudRefusal({ status: 502 });
					partial = true;
					cursor = undefined;
					break;
				}
				cursor = answer.nextCursor ?? undefined;
				if (!cursor) break;
				if (page === 0 && resume) {
					cursor = resume;
					partial = true;
				}
				if (visited.has(cursor)) {
					partial = true;
					cursor = undefined;
					break;
				}
				visited.add(cursor);
			}
			// Settle a network observation once, NOT the query cache on every mount.
			// A later create or pin write wins over a slower in-flight walk. The
			// next actual refresh is authoritative even if React Query shares data.
			signal.throwIfAborted();
			const live = useCanonicalSessionsStore.getState();
			if (
				live.cloudCatalogueOwner !== token ||
				live.cloudAccessGeneration !== start.cloudAccessGeneration
			)
				throw new Error("Cloud access changed");
			// A mixed-only row can receive a press or a correction before its
			// first dedicated response. Its summary is still absent on both sides.
			const changed = (id: string) => {
				const was = start.sessionsById[id];
				const now = live.sessionsById[id];
				return (
					start.cloudSummaries[id] !== live.cloudSummaries[id] ||
					was?.pinned !== now?.pinned ||
					was?.created_at !== now?.created_at ||
					was?.updated_at !== now?.updated_at ||
					was?.cloud_activity_fallback !== now?.cloud_activity_fallback
				);
			};
			for (const id of rows.keys())
				if (changed(id)) {
					rows.delete(id);
					partial = true;
				}
			const complete =
				!partial &&
				!cursor &&
				start.cloudSummaries === live.cloudSummaries &&
				!live.sessions.some(
					(row) => row.locality === "cloud" && changed(row.session_id),
				);
			const items = [...rows.values()];
			live.settleCloudCatalogue(items, {
				capacityEnabled: true,
				complete,
				dedicated: true,
			});
			return { items, complete, resume: cursor ?? null };
		},
		staleTime: 3_000,
		retry: false,
		refetchInterval: (query) =>
			enabled && accountId ? pollDelay(query.state, pollMs) : false,
		refetchIntervalInBackground: false,
	});
}

/** Mounted by the sidebar or its collapsed replacement, never a row gesture. */
export function useCloudCatalogueSync(): void {
	const client = useQueryClient();
	const { accountId, token } = useObservedRadientAuthority();
	const capacity = useCloudCapacity(true, { pollMs: 30_000 });
	const capacityAllows =
		!!accountId &&
		!cloudAccessDenied(capacity.error) &&
		!(
			capacity.error instanceof CloudRefusal && capacity.error.status === 404
		) &&
		capacity.data?.enabled !== false &&
		capacity.data?.offered !== false;
	const list = useCloudSessions(capacityAllows);

	// A credential write retains the profile query until its replacement lands.
	// Fence the independent Zustand cache synchronously, including A -> B -> A.
	useLayoutEffect(() => {
		// Recheck settled absence on mount too: the profile may have settled
		// while a collapsed sidebar replaced the original subscriber.
		let wasPending = true;
		const sync = () => {
			const { accountId } = observedRadientAuthority(client);
			const owner = accountId ? radientAuthoritySnapshot(client) : null;
			const st = useCanonicalSessionsStore.getState();
			const profilePending = !owner && radientAuthorityPending(client);
			// Pending and signed out are both ownerless, but only settled
			// absence revokes the last cold-launch hints.
			const settledAbsent = wasPending && !profilePending && !owner;
			wasPending = profilePending;
			if (
				!settledAbsent &&
				st.cloudCatalogueOwner === owner &&
				(owner || !st.cloudCatalogueEnabled) &&
				(!st.cloudDraftRecovery || profilePending)
			)
				return;
			resetCloudAccess(owner, !!owner, accountId, { profilePending });
			if (st.cloudCatalogueOwner) {
				client.removeQueries({
					queryKey: ["desktop", "sessions", "search"],
					predicate: (q) =>
						q.queryKey.at(-1) ===
						JSON.stringify([st.cloudAccessGeneration, st.cloudCatalogueOwner]),
				});
				for (const queryKey of [cloudKeys.sessions, cloudKeys.capacity]) {
					client.removeQueries({
						queryKey,
						predicate: (query) =>
							query.queryKey.at(-1) === st.cloudCatalogueOwner,
					});
				}
			}
		};
		sync();
		const unsubscribe = subscribeRadientAuthority(client, sync);
		// A refetch keeps the previous data until the next React commit. Revoke
		// admission synchronously so a same-tick Send cannot use a stale price.
		const releaseQuote = client.getQueryCache().subscribe(({ type, query }) => {
			if (type !== "updated" && type !== "removed") return;
			const st = useCanonicalSessionsStore.getState();
			if (
				st.cloudCreateCapacity &&
				query.queryKey[1] === cloudKeys.capacity[1] &&
				query.queryKey.at(-1) === st.cloudCatalogueOwner &&
				(type === "removed" ||
					query.state.status !== "success" ||
					query.state.fetchStatus !== "idle" ||
					query.state.data !== st.cloudCreateCapacity)
			)
				useCanonicalSessionsStore.setState({ cloudCreateCapacity: null });
		});
		return () => {
			unsubscribe();
			releaseQuote();
			useCanonicalSessionsStore.setState({
				cloudCatalogueDedicated: false,
				cloudCreateCapacity: null,
			});
		};
	}, [client]);

	useLayoutEffect(() => {
		const st = useCanonicalSessionsStore.getState();
		if (!accountId || st.cloudCatalogueOwner !== token) return;
		// Even when a refetch returns structurally identical rates, its new
		// dataUpdatedAt needs to restore admission after synchronous revocation.
		const quote =
			capacityAllows &&
			capacity.dataUpdatedAt > 0 &&
			capacity.quote?.eligible &&
			!cloudAccessDenied(list.error)
				? capacity.quote
				: null;
		if (st.cloudCreateCapacity !== quote)
			useCanonicalSessionsStore.setState({ cloudCreateCapacity: quote });
		if (!capacityAllows || cloudAccessDenied(list.error)) {
			resetCloudAccess(token, false);
			// Do not revive a cached page when capacity is restored.
			if (!capacityAllows)
				client.removeQueries({
					queryKey: [...cloudKeys.sessions, "list", token],
				});
		} else if (list.isSuccess) {
			// Remounting the sidebar can resume the opt-out, but never replay a
			// cached complete page over a newer create, deletion or metadata change.
			if (st.cloudCatalogueEnabled && !st.cloudCatalogueDedicated)
				useCanonicalSessionsStore.setState({ cloudCatalogueDedicated: true });
		} else if (
			list.error instanceof CloudRefusal &&
			list.error.status === 404
		) {
			// An older daemon can still serve the merged catalogue.
			if (st.cloudCatalogueEnabled)
				st.settleCloudCatalogue([], {
					capacityEnabled: true,
					dedicated: false,
				});
		}
	}, [
		client,
		accountId,
		token,
		capacityAllows,
		capacity.quote,
		capacity.dataUpdatedAt,
		list.error,
		list.isSuccess,
	]);
}

// A Query keeps its last good value on a refetch error. A denial revokes that
// value: even a later transport error or remount must not make it visible.
function usePrivateCloudRead<T>(
	key: readonly string[],
	enabled: boolean,
	staleTime: number,
	empty: T,
	read: (signal: AbortSignal) => Promise<T>,
	settle?: (
		value: T,
		start: ReturnType<typeof useCanonicalSessionsStore.getState>,
	) => void,
) {
	const client = useQueryClient();
	const { accountId, token } = useObservedRadientAuthority();
	const generation = useCanonicalSessionsStore((s) => s.cloudAccessGeneration);
	const allowed = useCanonicalSessionsStore((s) => s.cloudCatalogueEnabled);
	const queryKey = [...key, generation, token];
	return useQuery({
		queryKey,
		enabled: allowed && enabled && !!accountId,
		queryFn: async ({ signal }) => {
			const current = () =>
				!signal.aborted &&
				useCanonicalSessionsStore.getState().cloudAccessGeneration ===
					generation &&
				radientAuthoritySnapshot(client) === token;
			if (!allowed || !current()) throw new CloudRefusal({ status: 403 });
			try {
				const start = useCanonicalSessionsStore.getState();
				const result = await readForRadientAccount(client, accountId, () =>
					read(signal),
				);
				if (!current()) throw new CloudRefusal({ status: 403 });
				settle?.(result, start);
				return result;
			} catch (error) {
				if (current() && cloudAccessDenied(error))
					client.setQueryData(queryKey, empty);
				throw error;
			}
		},
		staleTime,
		retry: false,
		refetchInterval: false,
	});
}

export function useCloudSessionDetail(
	sessionId: string | null,
	enabled: boolean,
) {
	return usePrivateCloudRead<CloudSessionSummary | null>(
		cloudKeys.session(sessionId ?? ""),
		enabled && !!sessionId,
		2000,
		null,
		async (signal) => {
			const body = await cloudCall(
				{ op: "cloud_sessions.get", sessionId: sessionId as string },
				signal,
			);
			return normalizeCloudSession(
				body && typeof body === "object" && "session" in body
					? body.session
					: body,
			);
		},
		// Settle an actual read once. Reopening a pane must not replay cached
		// proof over a newer list observation, local ACK or row removal.
		(detail, start) => {
			if (!detail || detail.sessionId !== sessionId) return;
			const live = useCanonicalSessionsStore.getState();
			const id = detail.canonicalId;
			if (
				start.sessionsById[id] === live.sessionsById[id] &&
				live.cloudCatalogueEnabled &&
				live.cloudCatalogueOwner
			)
				live.settleCloudCatalogue([detail]);
		},
	);
}

export function useCloudSessionFiles(
	sessionId: string | null,
	enabled: boolean,
) {
	return usePrivateCloudRead<CloudFileEntry[]>(
		cloudKeys.files(sessionId ?? ""),
		enabled && !!sessionId,
		5000,
		[],
		async (signal) =>
			normalizeCloudFiles(
				await cloudCall(
					{ op: "cloud_sessions.files", sessionId: sessionId as string },
					signal,
				),
			),
	);
}

/** React Query can replace a pending mutation's options on render. Carry the
 * invoking generation in its immutable variables, not the observer's latest
 * closure. A write (especially PATCH followed by wake) is never auto-replayed. */
function useCloudAction<Input, Result>(
	run: (
		input: Input,
		request: (request: DesktopRequest) => Promise<unknown>,
		current: () => boolean,
	) => Promise<Result>,
	invalidateOnFailure = false,
) {
	const client = useQueryClient();
	const { accountId, token } = useObservedRadientAuthority();
	const generation = useCanonicalSessionsStore((s) => s.cloudAccessGeneration);
	const current = (issued: number | null) => {
		const state = useCanonicalSessionsStore.getState();
		return (
			!!accountId &&
			state.cloudCatalogueEnabled &&
			state.cloudAccessGeneration === issued &&
			state.cloudCatalogueOwner === token &&
			radientAuthoritySnapshot(client) === token
		);
	};
	const bind = (input: Input) => ({
		input,
		issued: current(generation) ? generation : null,
	});
	type Call = ReturnType<typeof bind>;
	const mutation = useMutation({
		mutationKey: [...cloudKeys.sessions, "write", generation, token],
		retry: false,
		mutationFn: async ({ input, issued }: Call) => {
			const check = () => {
				if (!current(issued)) throw new CloudRefusal({ status: 403 });
			};
			const request = async (step: DesktopRequest) => {
				check();
				const result = await cloudCall(step);
				check();
				return result;
			};
			const result = await run(input, request, () => current(issued));
			check();
			return result;
		},
		onSettled: (_result, error, call) => {
			if (current(call.issued) && (!error || invalidateOnFailure))
				invalidateCloudData(client);
		},
	});
	type Callbacks = MutateOptions<Result, Error, Input>;
	const callbacks = (
		options?: Callbacks,
	): MutateOptions<Result, Error, Call> | undefined =>
		options && {
			onSuccess: (data, call, context) => {
				if (current(call.issued))
					options.onSuccess?.(data, call.input, context);
			},
			onError: (error, call, context) => {
				if (current(call.issued)) options.onError?.(error, call.input, context);
			},
			onSettled: (data, error, call, context) => {
				if (current(call.issued))
					options.onSettled?.(data, error, call.input, context);
			},
		};
	return {
		...mutation,
		variables: mutation.variables?.input,
		mutate: (input: Input, options?: Callbacks) =>
			mutation.mutate(bind(input), callbacks(options)),
		mutateAsync: (input: Input, options?: Callbacks) =>
			mutation.mutateAsync(bind(input), callbacks(options)),
	};
}

export function useCloudSessionPatch() {
	return useCloudAction(
		(
			vars: {
				sessionId: string;
				pinned?: boolean;
				title?: string;
				computeMode?: CloudComputeMode;
				idleTimeoutSeconds?: number;
			},
			request,
		) =>
			request({
				op: "cloud_sessions.patch",
				sessionId: vars.sessionId,
				...(vars.pinned !== undefined ? { pinned: vars.pinned } : {}),
				...(vars.title !== undefined ? { title: vars.title } : {}),
				...(vars.computeMode ? { computeMode: vars.computeMode } : {}),
				...(vars.idleTimeoutSeconds !== undefined
					? { idleTimeoutSeconds: vars.idleTimeoutSeconds }
					: {}),
			}),
	);
}

export function useCloudSessionWake() {
	return useCloudAction((sessionId: string, request) =>
		request({ op: "cloud_sessions.wake", sessionId }),
	);
}

export function useCloudSessionStop() {
	return useCloudAction(
		(vars: { sessionId: string; mode: "interrupt" | "hibernate" }, request) =>
			request({
				op: "cloud_sessions.stop",
				sessionId: vars.sessionId,
				mode: vars.mode,
			}),
	);
}

/** Switch to Faster: PATCH first, then wake only when still sleeping. */
export function useCloudSwitchComputeMode() {
	const client = useQueryClient();
	return useCloudAction(
		(
			vars: {
				sessionId: string;
				targetMode: CloudComputeMode;
				currentStatus?: string | null;
				wakeNow?: boolean;
			},
			request,
			current,
		) =>
			runSwitchComputeModeAndWake({
				wakeNow: vars.wakeNow,
				sessionId: vars.sessionId,
				targetMode: vars.targetMode,
				currentStatus: vars.currentStatus ?? null,
				patch: (a) => request({ op: "cloud_sessions.patch", ...a }),
				wake: (a) => request({ op: "cloud_sessions.wake", ...a }),
				refetch: () =>
					current() && client.refetchQueries({ queryKey: cloudKeys.sessions }),
			}),
		true,
	);
}

export function useCloudSessionUpload() {
	return useCloudAction(
		(
			vars: { sessionId: string; path: string; contentBase64: string },
			request,
		) =>
			request({
				op: "cloud_sessions.upload",
				sessionId: vars.sessionId,
				path: vars.path,
				contentBase64: vars.contentBase64,
			}),
	);
}

export async function requestCloudDownloadUrl(
	sessionId: string,
	path: string,
): Promise<string | null> {
	const body = await cloudCall({
		op: "cloud_sessions.download",
		sessionId,
		path,
	});
	return normalizeCloudDownloadUrl(body);
}
