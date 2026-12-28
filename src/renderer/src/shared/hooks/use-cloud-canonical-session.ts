/**
 * Canonical cloud session stream hook (cross-lane v1 §3.2, §4.2).
 *
 * Owns an open cloud pane's transcript: initial/tail `cloud_sessions.history`
 * reads adapted into canonical `DesktopHistoryEntry` records, real-time SSE from
 * `/v1/desktop/cloud-sessions/{bare}/stream` (via main's authenticated relay —
 * never `/v1/desktop/sessions/cloud:.../events` and never an 8 s `/events`
 * reconnect loop), tolerant epoch/version decoding with gap refetch and clean
 * backoff reconnect when a stream ends (P3 closes streams at 20 min).
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { LoadOlderOutcome } from "../../features/chat/canonical/load-older";
import {
	type CloudTranscriptState,
	applyCloudHistoryPageToState,
	applyCloudSseFrameToState,
	createCloudTranscriptState,
} from "../../features/remote-compute/cloud-transcript-stream";
import {
	desktopRequest,
	subscribeCloudDesktopStream,
} from "../api/local-operator/desktop-api";
import { cloudUpstreamSessionId, normalizeCloudSession } from "../cloud-types";
import { useCanonicalSessionsStore } from "../store/canonical-sessions-store";
import type {
	CanonicalSessionHandle,
	CanonicalSessionStatus,
} from "./use-canonical-session";

export function useCloudCanonicalSession(
	sessionId: string | undefined,
	enabled: boolean,
	fallbackHandle: CanonicalSessionHandle,
): {
	handle: CanonicalSessionHandle;
	turnRunning: boolean;
	onStop: () => void;
} {
	const bareId =
		enabled && sessionId ? cloudUpstreamSessionId(sessionId) : null;
	const [state, setState] = useState(createCloudTranscriptState);
	const stateRef = useRef(state);
	stateRef.current = state;
	const [status, setStatus] = useState<CanonicalSessionStatus>(
		bareId ? "connecting" : "live",
	);
	const [loadingOlder, setLoadingOlder] = useState(false);
	const loadingOlderRef = useRef(false);
	loadingOlderRef.current = loadingOlder;
	const [reloadSeq, setReloadSeq] = useState(0);
	const historyLoaderRef = useRef<
		(cursor: string | null, older: boolean, force?: boolean) => Promise<boolean>
	>(async () => false);

	useEffect(() => {
		// Read `reloadSeq` inside the effect so a manual retry bump re-bootstraps and re-subscribes.
		void reloadSeq;
		if (!enabled || !bareId) return;
		let disposed = false;
		let unsubscribe: (() => void) | null = null;
		let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
		let refetchTimer: ReturnType<typeof setTimeout> | null = null;
		let reconnectAttempt = 0;
		let snapshotSeen = false;

		const initial = createCloudTranscriptState();
		stateRef.current = initial;
		setState(initial);
		setStatus("connecting");

		const commit = (next: CloudTranscriptState) => {
			if (disposed) return;
			stateRef.current = next;
			setState(next);
			if (next.sessionSummary || next.status) {
				const wire = {
					session_id: bareId,
					...(next.sessionSummary ?? {}),
					...(next.status ? { status: next.status } : {}),
					turn_running: next.turnRunning,
					busy: next.turnRunning,
				};
				const summary = normalizeCloudSession(wire);
				if (summary) {
					useCanonicalSessionsStore.getState().settleCloudCatalogue([summary]);
				}
			}
		};

		const loadHistory = async (
			cursor: string | null,
			older: boolean,
			forceReconcile = false,
		): Promise<boolean> => {
			if (disposed || !bareId) return false;
			// Never pass `cursor=""`: only ask with a non-empty cursor.
			const safeCursor = cursor && cursor.trim() !== "" ? cursor : null;
			try {
				const response = await desktopRequest({
					op: "cloud_sessions.history",
					sessionId: bareId,
					...(safeCursor ? { cursor: safeCursor } : {}),
					limit: 100,
				});
				if (disposed || response.status < 200 || response.status >= 300) {
					return false;
				}
				if (!older && snapshotSeen && !forceReconcile) {
					// Stream snapshot already seeded a newer tail; keep live rows.
					return true;
				}
				commit(
					applyCloudHistoryPageToState(stateRef.current, response.body, {
						older,
					}),
				);
				setStatus("live");
				return true;
			} catch {
				return false;
			}
		};
		historyLoaderRef.current = loadHistory;

		const scheduleHistoryRefetch = () => {
			if (disposed || refetchTimer) return;
			refetchTimer = setTimeout(() => {
				refetchTimer = null;
				void loadHistory(null, false, true);
			}, 250);
		};

		const scheduleReconnect = () => {
			if (disposed || reconnectTimer) return;
			setStatus("reconnecting");
			const delayMs = Math.min(
				15_000,
				2_000 * 2 ** Math.min(reconnectAttempt, 3),
			);
			reconnectAttempt += 1;
			reconnectTimer = setTimeout(() => {
				reconnectTimer = null;
				if (disposed) return;
				unsubscribe?.();
				unsubscribe = null;
				void loadHistory(null, false, true);
				openStream();
			}, delayMs);
		};

		const openStream = () => {
			if (disposed || unsubscribe) return;
			unsubscribe = subscribeCloudDesktopStream(
				bareId,
				(frame) => {
					if (disposed) return;
					const result = applyCloudSseFrameToState(stateRef.current, frame);
					if (result.action === "ignored") return;
					reconnectAttempt = 0;
					if (result.state.hydrated) snapshotSeen = true;
					commit(result.state);
					setStatus("live");
					if (result.action === "gap-resync" || result.action === "refetch") {
						scheduleHistoryRefetch();
					} else if (result.action === "reconnect") {
						unsubscribe?.();
						unsubscribe = null;
						scheduleReconnect();
					}
				},
				(ev) => {
					if (disposed) return;
					if (ev === "error" || ev === "end") scheduleReconnect();
				},
			);
		};

		void loadHistory(null, false);
		openStream();

		return () => {
			disposed = true;
			unsubscribe?.();
			unsubscribe = null;
			if (reconnectTimer) clearTimeout(reconnectTimer);
			if (refetchTimer) clearTimeout(refetchTimer);
		};
	}, [enabled, bareId, reloadSeq]);

	const loadOlder = useCallback(async (): Promise<boolean> => {
		const cursor = stateRef.current.nextCursor;
		if (
			!stateRef.current.hasMore ||
			!cursor ||
			loadingOlderRef.current ||
			!bareId
		) {
			return false;
		}
		setLoadingOlder(true);
		try {
			return await historyLoaderRef.current(cursor, true, true);
		} finally {
			setLoadingOlder(false);
		}
	}, [bareId]);

	const manualReload = useCallback(() => {
		setReloadSeq((n) => n + 1);
	}, []);

	const onStop = useCallback(() => {
		if (!bareId) return;
		void desktopRequest({
			op: "cloud_sessions.stop",
			sessionId: bareId,
			mode: "interrupt",
		})
			.then(() => manualReload())
			.catch(() => undefined);
	}, [bareId, manualReload]);

	const loadOlderDetailed = useCallback(async (): Promise<LoadOlderOutcome> => {
		const had = stateRef.current.transcript.records.length;
		const ok = await loadOlder();
		if (!ok) {
			return stateRef.current.hasMore
				? { kind: "failed", reason: "request" }
				: { kind: "nothing-to-load" };
		}
		return {
			kind: "applied",
			newRecords: Math.max(0, stateRef.current.transcript.records.length - had),
			exhausted: !stateRef.current.hasMore,
		};
	}, [loadOlder]);

	const handle = useMemo<CanonicalSessionHandle>(
		() => ({
			...fallbackHandle,
			status: bareId ? status : "live",
			transcript: state.transcript,
			frontend: null,
			heldFrontend: null,
			cachedFrontend: null,
			hydrated: state.hydrated,
			historyReadPending: false,
			loadingOlder,
			olderFailed: false,
			missing: false,
			accessEnded: false,
			stale: false,
			syncingLatest: false,
			failure: null,
			turnsCompleted: 0,
			runsEnded: 0,
			loadOlder,
			loadOlderDetailed,
			loadAround: async () => false,
			expandSpan: async () => null,
			reloadFromHistory: () => {
				void manualReload();
			},
			refreshTail: async () => {
				await manualReload();
				return true;
			},
			retry: manualReload,
			rehydrate: manualReload,
			clearView: () => undefined,
		}),
		[
			fallbackHandle,
			bareId,
			status,
			state.transcript,
			state.hydrated,
			loadingOlder,
			loadOlder,
			loadOlderDetailed,
			manualReload,
		],
	);

	return { handle, turnRunning: state.turnRunning, onStop };
}
