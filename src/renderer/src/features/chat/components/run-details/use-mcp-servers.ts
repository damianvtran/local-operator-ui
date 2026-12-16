/**
 * The MCP server list the run panel renders, and the cadence it is read at
 * (`docs/run-sidebar.md` § 7.4).
 *
 * ## Why this is its own query
 *
 * The run panel's other two sections are derived from the session's canonical
 * stream: `frontend.jobs` and `frontend.todos` arrive as frames, so a reader's own
 * state keeps them current and they cost nothing. MCP status does not work that
 * way. It changes with NO frontend frame — a grant expires, a server process
 * dies, a reconnect lands — so a section wired to the canonical stream would show
 * whatever was true when the session last published a delta, which is exactly the
 * "I could not see that my Notion sign-in had expired" failure the operator
 * reported.
 *
 * So `mcp.list` (`desktop-contract.ts:527` → `GET /v1/desktop/sessions/{id}/mcp`)
 * is the one RENDERING source. It is a session-scoped read op and route that
 * already ship: no backend change, no new route, no capability bump. The
 * canonical projection (`frontend.mcp_servers`) is used as a CHANGE SIGNAL only —
 * it can be minutes stale on an idle session, and it cannot render this section's
 * row at all (no `tool_count`, no `owned_scope`, and no `error` for a server that
 * dropped after boot). It is never painted, so it can never disagree on screen
 * with what the rows say.
 *
 * ## The cadence, and what it costs
 *
 * The dot has to be right while the panel is CLOSED — that IS the operator's ask,
 * and a section that only refreshed while it was open would report a problem only
 * to someone already looking at MCP servers. So this polls:
 *
 * - **15s while the panel is closed, 5s while it is open.** The closed cadence is
 *   what pays for the indication to exist at all, and it is four times finer than
 *   the backend's own recover-a-grant clock
 *   (`AUTH_REVALIDATE_INTERVAL_S = 60.0`), so a drop is visible long before the
 *   runtime would have retried it. The open cadence is faster because the reader
 *   is looking at the rows.
 * - **At most ONE tick in flight per app, and never a queue behind a slow
 *   backend.** A module-level counter is what makes that true by construction
 *   rather than by trusting a timer: the interval callback returns a short retry
 *   while a tick is outstanding and `false` while the window is unwatched, so a
 *   backend that takes 30s to answer costs one request per 30s instead of one
 *   every 5s stacking up behind it. It is per APP rather than per query because
 *   the cost being bounded is the backend's, and several open sessions would
 *   otherwise multiply it.
 * - **It stops on two facts.** The document is hidden, or the window is not
 *   focused — `document.visibilityState` and `document.hasFocus()` are different
 *   questions (a backgrounded window, a visible but inactive one), and there is
 *   nobody to inform when nobody is at the machine. Coming back refetches
 *   immediately through React Query's own focus behaviour, so the first frame
 *   after the user returns is current rather than 15s stale.
 * - **It is disabled entirely without a session id, without the `mcp` capability
 *   (or with the pairing unavailable), or without a canonical frontend.** The
 *   last one matters: a legacy chat grows no trigger and therefore no dot, so a
 *   poll there would be pure waste for an indication no surface could show.
 *   Nothing is issued at all in those states, which is what `§ 10.5` requires of
 *   a backend that does not advertise `mcp`.
 *
 * ## The cost, stated
 *
 * One tick is an IPC hop, an HTTP GET with the desktop bearer, a bridge
 * acquisition from the session pool (the bridge is usually already held by the
 * open chat's own stream; when nothing else holds it, a cold facade is built and
 * torn down), and on the runtime's loop `MCPDesktop.snapshot()`: up to eight
 * config files plus one `get_server_tools` per server. There is no MCP protocol
 * traffic in it and it never wakes a runtime. That is four requests a minute per
 * watched session with the panel closed, twelve with it open — deliberately the
 * slower instrument beside § 5.3's 1 Hz child pulse, and bounded for the opposite
 * reason: the pulse is driven by work the user started, while this runs when
 * nothing else is happening, which is why this is the one that needs an interval
 * and a window gate rather than a signal.
 */

import {
	desktopFeatureEnabled,
	useDesktopCapabilities,
} from "@shared/api/local-operator/desktop-hooks";
import { fetchMcpList, mcpKeys } from "@shared/api/local-operator/mcp-list";
import { useUiPreferencesStore } from "@shared/store/ui-preferences-store";
import { reportMcpConnections } from "@shared/utils/mcp-connection-warning";
import { hashKey, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import type { DesktopMcpState } from "../../../../../../shared/desktop-control-contract";
import {
	type McpServerRow,
	deriveMcpServers,
	mcpGrantInFlight,
} from "./run-detail-model";

/** The closed-panel cadence: the dot's own freshness while nobody is looking. */
const CLOSED_INTERVAL_MS = 15_000;
/** The open-panel cadence: a reader watching the rows deserves a current list. */
const OPEN_INTERVAL_MS = 5_000;
/** How soon to re-ask while a tick is still outstanding, and while unwatched. */
const BUSY_RETRY_MS = 1_000;

/**
 * Ticks currently in flight, across every run-panel MCP query in this app.
 *
 * Module-level rather than per hook because the resource being protected is the
 * BACKEND's: several open sessions each with their own interval would multiply
 * exactly the cost § 7.4 quantifies, and a per-query guard could not see its
 * neighbours.
 */
let ticksInFlight = 0;

/**
 * Bounded per-session cache of the last observed MCP accelerator string
 * (round 4, m1).
 *
 * Why module-level rather than a per-mount ref: switching away and returning
 * within React Query's 5 s `staleTime` remounts this hook with `accelerator`
 * moving `null -> string`. A per-mount ref treated every revisit as a first
 * visit, so a genuine MCP server change that happened while away waited out
 * `staleTime` instead of invalidating immediately. Remembering the last string
 * per `sessionId` (LRU-capped at 64 sessions) lets revisits with an UNCHANGED
 * accelerator keep the cache hit while revisits with a CHANGED accelerator
 * invalidate right away.
 */
const MCP_ACCELERATOR_CACHE_MAX = 64;
const lastAcceleratorBySession = new Map<string, string>();

function rememberSessionAccelerator(
	sessionId: string,
	accelerator: string,
): string | undefined {
	const prev = lastAcceleratorBySession.get(sessionId);
	// Delete-and-reinsert maintains LRU order in Map iteration order.
	lastAcceleratorBySession.delete(sessionId);
	lastAcceleratorBySession.set(sessionId, accelerator);
	if (lastAcceleratorBySession.size > MCP_ACCELERATOR_CACHE_MAX) {
		const oldest = lastAcceleratorBySession.keys().next().value;
		if (oldest !== undefined) lastAcceleratorBySession.delete(oldest);
	}
	return prev;
}

/** Test-only reset for the per-session accelerator cache. */
export function __resetMcpAcceleratorCacheForTest(): void {
	lastAcceleratorBySession.clear();
}

/**
 * Whether the machine is being watched at all.
 *
 * Both halves are required and they answer different questions: `visibilityState`
 * is false for a backgrounded window, `hasFocus` for a visible-but-inactive one.
 * Neither is a permission check — this is a polling cadence, and the cost of
 * guessing wrong in the strict direction is one refetch on the next focus.
 */
const isWatched = (): boolean =>
	document.visibilityState === "visible" && document.hasFocus();

export function useRunPanelMcpServers({
	sessionId,
	/**
	 * A value that changes when the canonical `frontend.mcp_servers` changes.
	 *
	 * The ACCELERATOR (§ 7.4): a published transition — a startup settle, a
	 * reconnect, an auth block discovered at boot — should reach the panel in about
	 * a frame rather than within the next 15 s tick. The canonical value is never
	 * rendered; it is only a signal, and a signal has no paint, so it cannot
	 * disagree on screen with what the rows say. `null` means "no canonical
	 * frontend", which disables the query outright.
	 */
	accelerator,
	/**
	 * The canonical projection's failure text per server (`mcpErrorTexts`).
	 *
	 * The ONE exception to "the projection is never painted", and it is a
	 * deliberate one: `mcp.list` reports no reason for a server being down, so a
	 * row broken by its own command got a reconnect hint that cannot work and no
	 * diagnosis at all (round 1, U1-8). The projection is the only place the
	 * runtime states why. This is threaded through the DERIVATION rather than
	 * merged at the row, so a name the rendered read does not carry is not
	 * invented and a name it calls healthy keeps no error line — see
	 * `McpServerRow.errorText`.
	 */
	errors,
}: {
	sessionId: string | null | undefined;
	accelerator: string | null;
	errors?: Readonly<Record<string, string>>;
}): {
	servers: McpServerRow[];
	/**
	 * Whether the read carries an operation that is still running.
	 *
	 * Named for what it locks rather than for what it is: one grant per session
	 * (`mcp/desktop.py`), so any running operation disables every other row's
	 * control. See the return below for why it comes off the document.
	 */
	grantRunning: boolean;
} {
	const capabilities = useDesktopCapabilities();
	const enabled =
		Boolean(sessionId) &&
		accelerator !== null &&
		desktopFeatureEnabled(capabilities.data, "mcp");
	const overviewVisible = useUiPreferencesStore(
		(state) => state.overviewCardOpen && !state.overviewCardMinimized,
	);
	const queryClient = useQueryClient();
	const key = useMemo(() => mcpKeys.list(sessionId ?? ""), [sessionId]);

	const query = useQuery({
		// The SETTINGS page's own key, deliberately: the two surfaces read one
		// document, and a second key would be a second cache entry, two polls and
		// two answers to "is this server connected" on one screen. The KEY and the
		// fetched SHAPE both come from `shared/api/local-operator/mcp-list.ts`,
		// which is what stops the two surfaces disagreeing about the second half
		// of that sentence — they cached an envelope and an unwrapped document
		// under this one key until it did (see that module's header).
		queryKey: key,
		queryFn: async ({ signal }) => {
			ticksInFlight += 1;
			try {
				return await fetchMcpList(sessionId as string, { signal });
			} finally {
				ticksInFlight -= 1;
			}
		},
		enabled,
		staleTime: 5_000,
		/*
		 * A FAILING list keeps its cadence rather than being retried on React
		 * Query's default retry: an unreachable backend is a state this surface
		 * shows, not a transient to hammer, and the poll below already re-asks on a
		 * fixed clock. `§ 10.5` is explicit that a read that fails is a STALE state
		 * and never an empty one, so the last good rows stay and the dot keeps its
		 * last known answer.
		 */
		retry: false,
		refetchInterval: () => {
			if (!isWatched()) return false;
			if (ticksInFlight > 0) return BUSY_RETRY_MS;
			return overviewVisible ? OPEN_INTERVAL_MS : CLOSED_INTERVAL_MS;
		},
		refetchIntervalInBackground: false,
	});

	/*
	 * The accelerator. First-ever visit for a `sessionId` records the signal
	 * without a redundant invalidation beside the initial fetch; a revisit within
	 * `staleTime` skips invalidation when the accelerator is unchanged and
	 * invalidates immediately when the backend's projection changed while away.
	 * A burst of canonical changes within one refetch still costs one request,
	 * because React Query coalesces concurrent refetches of one key.
	 */
	useEffect(() => {
		if (!enabled || !sessionId || accelerator === null) return;
		const prev = rememberSessionAccelerator(sessionId, accelerator);
		if (prev === undefined || prev === accelerator) return;
		void queryClient.invalidateQueries({ queryKey: key });
	}, [sessionId, accelerator, enabled, key, queryClient]);

	// A failed read is the LAST KNOWN rows rather than an empty list: the section
	// must not render "no servers configured" for a read it could not complete.
	//
	// The document's own `operations` ride along into the derivation (`§ 3.2`): the
	// row's in-flight grant is read from THIS poll rather than from a second query,
	// so the two facts cannot disagree on screen and the pane adds no timer.
	//
	// The session's grant LOCK is read off the same document rather than off the
	// folded rows, and they are not the same question: a row exists only where the
	// read carries a server, so an operation for a server that was removed or
	// renamed still holds the backend's one-grant lock while no row would show it
	// (code review round 1, finding 5). Returned as a second value so the section
	// takes one prop instead of re-deriving the read.
	const rawServers = query.data?.servers;
	const rawOperations = query.data?.operations;
	// React Query shares the same data object across identical polls. Observe
	// successful fetches instead: even an unchanged outage can merit a reminder,
	// but revisiting cached rows, failed reads and manual cache writes cannot.
	useEffect(() => {
		if (!enabled || !sessionId) return;
		const inventoryHash = hashKey(key);
		return queryClient.getQueryCache().subscribe((event) => {
			if (
				event.type === "updated" &&
				event.query.queryHash === inventoryHash &&
				event.action.type === "success" &&
				!event.action.manual
			)
				reportMcpConnections(
					queryClient,
					sessionId,
					event.action.data as DesktopMcpState,
				);
		});
	}, [enabled, sessionId, key, queryClient]);
	const servers = useMemo(
		() => deriveMcpServers(rawServers, errors, rawOperations),
		[rawServers, errors, rawOperations],
	);
	const grantRunning = useMemo(
		() => mcpGrantInFlight(rawOperations),
		[rawOperations],
	);
	return {
		servers,
		grantRunning,
	};
}
