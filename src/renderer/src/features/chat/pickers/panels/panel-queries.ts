import { retryDesktopQuery } from "@shared/api/local-operator/backend-error";
import {
	desktopResult,
	isDeadlineExceeded,
} from "@shared/api/local-operator/desktop-api";
import { SNAPSHOT_READ_OPTIONS } from "@shared/api/query-client";
import { keepPreviousData } from "@tanstack/react-query";
import type {
	DesktopAnalyticsData,
	DesktopAnalyticsModelsData,
	DesktopInfoData,
	DesktopSessionReport,
} from "../../../../../../shared/desktop-contract";

/**
 * The panel reads, as react-query options.
 *
 * Exported as options rather than inlined into each panel for the reason
 * `usageQueryOptions` is: the wiring is what a test can drive, and the two
 * things that go wrong here are both about time rather than about shape — a key
 * that blanks the content it is replacing, and a `staleTime` that re-reads a
 * snapshot the user asked to see once.
 *
 * Freshness is per panel and deliberate:
 *
 * | panel | staleTime | why |
 * |---|---|---|
 * | `/info` | 15 s | a second open shows the skeleton, not a stale install block — no `keepPreviousData` |
 * | `/session` | 0 | a diagnostics panel is re-read on every open |
 * | `/session` model rates | 0 | re-read on open beside the report; its own query so a slow ledger scan never blanks `/session` |
 * | `/analytics` | 15 s | with `keepPreviousData`, so toggling the window does not blank the chart it is changing |
 * | `/failovers` | 15 s | |
 *
 * No polling anywhere. Every panel is a snapshot the user opened, refreshed by
 * reopening — the same contract `/usage` uses. `/context` has no entry: it is a
 * routed command, not a catalogue read, and holds the owner's answer in
 * component state.
 *
 * That sentence is not decoration; it is the reason for
 * {@link PANEL_READ_POLICY} below. A row here says what re-reads the panel, and
 * a focus refetch is not on any of them.
 */

export const PANEL_STALE_MS = 15_000;

/**
 * What every panel read shares beyond its own `staleTime`: how a failure is
 * answered, and what a focus change means.
 *
 * NOT a tidiness refactor — both entries are fixes for the same measured
 * behaviour, and both are about a read whose cost is the ledger rather than the
 * request (see `desktopRequestDeadlineMs`):
 *
 * - `retry` accepts one retry for an ordinary failure and none for a read that
 *   ran out of its own deadline, which is the shared `retryDesktopQuery`
 *   narrowed rather than a second policy: on top of its rule (a failure that
 *   produced no answer at all has already cost the whole budget and cannot
 *   learn more from a second identical wait) these reads refuse the retry that
 *   matters most here. The retry is not a second chance at a cheap call: the
 *   daemon is still executing the first scan, and the two scans contend for the
 *   same ledger — measured with three concurrent `analytics.get` reads against
 *   one isolated backend, each answered in 16-17.4 s where the same read alone
 *   answered in ~7 s. So a retry after a deadline makes the answer slower than
 *   waiting would have been, on top of reporting the wait as a failure.
 * - `refetchOnWindowFocus: false` from `SNAPSHOT_READ_OPTIONS`, whose own
 *   comment carries the argument. The table above is the contract this would
 *   break: every panel is a snapshot the user opened; none of these rows
 *   promises a re-read on focus, and `refetchOnMount` — left on deliberately —
 *   is what reopening the panel does.
 */
const PANEL_READ_POLICY = {
	retry: (failureCount: number, error: Error) =>
		!isDeadlineExceeded(error) && retryDesktopQuery(failureCount, error),
	...SNAPSHOT_READ_OPTIONS,
} as const;

/** `info.get` — one answer per host, and never a stale one shown as fresh. */
export const infoQueryOptions = () => ({
	queryKey: ["desktop", "info"] as const,
	queryFn: () => desktopResult<{ data: DesktopInfoData }>({ op: "info.get" }),
	staleTime: PANEL_STALE_MS,
	...PANEL_READ_POLICY,
});

/**
 * `sessions.report` — one pinned read of the ledger for this session.
 *
 * `staleTime: 0` because the panel's whole claim is that every number on it
 * came from ONE transaction at the moment it opened; a cached answer from a
 * previous open would be a second snapshot wearing the first one's authority.
 */
export const sessionReportQueryOptions = (
	sessionId: string,
	recentLimit = 12,
) => ({
	queryKey: [
		"desktop",
		"session-report",
		sessionId,
		/*
		 * The limit is part of the request, so it is part of the identity: two
		 * callers asking for different tails of the same session are two answers,
		 * and a key without it would serve one to the other (review round 1, N4).
		 */
		recentLimit,
	] as const,
	queryFn: () =>
		desktopResult<{ data: DesktopSessionReport }>({
			op: "sessions.report",
			sessionId,
			recentLimit,
		}),
	staleTime: 0,
	...PANEL_READ_POLICY,
});

/**
 * `analytics.models` scoped to ONE session, for `/session`'s Model speed section.
 *
 * Carries NO `days`, `sinceMs` or `untilMs`: the desktop URL builder omits
 * `days` when the caller does not pass it, and the backend's default is `None`
 * (`WHERE session_id = ?` on `idx_calls_session` alone). `/session` has no
 * time-window control, so this keeps the same raw-ledger scope as
 * `sessions.report` and `store.model_rates(session_id=...)` rather than adding
 * a client-side time filter on top of the operator's configured ledger
 * retention (`retention_days`, pruned on maintenance). It matches `sessionId`
 * only — subagent sessions carry their own session ids and are not folded in.
 *
 * A SEPARATE key from `sessionReportQueryOptions` and `analyticsModelsQueryOptions`,
 * and `staleTime: 0` like the report: the panel re-reads on open, and a slow
 * ledger scan here never holds up or blanks the report's own sections.
 */
export const sessionModelRatesQueryOptions = (sessionId: string) => ({
	queryKey: ["desktop", "session-model-rates", sessionId] as const,
	queryFn: () =>
		desktopResult<{ data: DesktopAnalyticsModelsData }>({
			op: "analytics.models",
			sessionId,
		}),
	staleTime: 0,
	...PANEL_READ_POLICY,
});

export type AnalyticsWindowArgs = {
	days: number;
	/** The scope session, or `undefined` for every session on this machine. */
	sessionId?: string;
	sinceMs: number;
	untilMs: number;
};

/**
 * `analytics.get` — the windowed aggregate and the day series.
 *
 * The window is part of the key because the panel derives it from one computed
 * local day, so two windows are two different answers rather than two views of
 * one. `keepPreviousData` keeps the chart on screen while the new window loads:
 * without it, toggling Today / 7 days / 30 days replaced a chart with a
 * skeleton and back, which reads as the data being refetched from nothing.
 */
export const analyticsQueryOptions = ({
	days,
	sessionId,
	sinceMs,
	untilMs,
}: AnalyticsWindowArgs) => ({
	queryKey: [
		"desktop",
		"analytics",
		days,
		sessionId ?? "",
		sinceMs,
		untilMs,
	] as const,
	queryFn: () =>
		desktopResult<{ data: DesktopAnalyticsData }>({
			op: "analytics.get",
			days,
			sinceMs,
			untilMs,
			sessionId,
		}),
	staleTime: PANEL_STALE_MS,
	placeholderData: keepPreviousData,
	...PANEL_READ_POLICY,
});

/**
 * `analytics.models` — the per-model rate table, read from the raw ledger.
 *
 * A SECOND READ OF THE SAME WINDOW, and it is deliberately not folded into
 * `analyticsQueryOptions`. The two are different in the one way that decides a
 * query's shape here: this one is a grouped scan of the ledger rather than a
 * read of the rollup, so it costs seconds on a large ledger while the headline
 * answers in the same order of magnitude less. Riding the panel's own query
 * would put that scan in front of the stat cards, the chart and both tables —
 * everything the user opened the panel for — so it is its own query, fetched
 * beside them, and its wait is shown on its own section.
 *
 * Everything else mirrors `analyticsQueryOptions`, and the mirroring is the
 * point rather than an accident:
 *
 * - **The key carries the whole request**, including `sessionId` as `""` for
 *   the unscoped case. Two windows are two answers; a scoped table is not the
 *   unscoped one; and a key missing any of the four would serve one read's rows
 *   under another read's title. It is a DIFFERENT key prefix from
 *   `analytics.get`'s, because the same four arguments produce two different
 *   payloads and a shared key would show one as the other.
 * - **`staleTime: PANEL_STALE_MS`**, so the two reads of one open agree about
 *   how long ago they ran rather than disagreeing by a refetch.
 * - **`placeholderData: keepPreviousData`**, so toggling Today / 7 days /
 *   30 days does not blank a table that is about to be replaced — which matters
 *   more here than there, because the blank would last seconds.
 * - **`PANEL_READ_POLICY`**, so a read that ran out of its own (long) deadline
 *   is not retried on top of the scan the daemon is still running.
 */
export const analyticsModelsQueryOptions = ({
	days,
	sessionId,
	sinceMs,
	untilMs,
}: AnalyticsWindowArgs) => ({
	queryKey: [
		"desktop",
		"analytics-models",
		days,
		sessionId ?? "",
		sinceMs,
		untilMs,
	] as const,
	queryFn: () =>
		desktopResult<{ data: DesktopAnalyticsModelsData }>({
			op: "analytics.models",
			days,
			sinceMs,
			untilMs,
			sessionId,
		}),
	staleTime: PANEL_STALE_MS,
	placeholderData: keepPreviousData,
	...PANEL_READ_POLICY,
});

/** `sessions.failovers` — the selected/effective pair and the configured chains. */
export const failoversQueryOptions = (sessionId: string) => ({
	queryKey: ["desktop", "failovers", sessionId] as const,
	queryFn: () =>
		desktopResult<{
			data: {
				selected: { provider: string; model_id: string } | null;
				effective: { provider: string; model_id: string } | null;
				chains: Record<string, string[]>;
				scope: string;
				live_model_source: string;
			};
		}>({ op: "sessions.failovers", sessionId }),
	staleTime: PANEL_STALE_MS,
	...PANEL_READ_POLICY,
});
