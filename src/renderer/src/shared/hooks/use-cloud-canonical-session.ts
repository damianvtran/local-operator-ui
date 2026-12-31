/**
 * Canonical cloud session stream hook (cross-lane v1 §3.2, §4.2).
 *
 * Owns an open cloud pane's transcript: initial/tail `cloud_sessions.history`
 * reads adapted into canonical `DesktopHistoryEntry` records, real-time SSE from
 * `/v1/desktop/sessions/cloud:<bare>/events` (P4 dispatches the `cloud:` prefix
 * to its `cloud_session_stream` handler — there is no
 * `/v1/desktop/cloud-sessions/{bare}/stream` route on P4, and this is not an
 * 8 s `/events` reconnect loop). P3 attaches the runner projection only when
 * the session is already `running` at connect time, so a stream opened while
 * provisioning carries status frames only and is re-opened once the status
 * flips to `running` (see `cloudStreamNeedsRunnerReattach`). Tolerant
 * epoch/version decoding with gap refetch and clean backoff reconnect when a
 * stream ends (P3 closes streams at 20 min).
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { LoadOlderOutcome } from "../../features/chat/canonical/load-older";
import {
	type CloudTranscriptState,
	applyCloudHistoryPageToState,
	applyCloudSseFrameToState,
	cloudStreamNeedsRunnerReattach,
	createCloudTranscriptState,
} from "../../features/remote-compute/cloud-transcript-stream";
import {
	desktopRequest,
	subscribeCloudDesktopStream,
} from "../api/local-operator/desktop-api";
import {
	cloudRefusalFacts,
	cloudUpstreamSessionId,
	normalizeCloudSession,
	unwrapCloudBody,
} from "../cloud-types";
import {
	cancelCloudUploadAdmission,
	cloudTitleFromPrompt,
	useCanonicalSessionsStore,
} from "../store/canonical-sessions-store";
import {
	type CanonicalSessionHandle,
	type CanonicalSessionStatus,
	pendingSendForView,
	resolvePendingSend,
	seedPendingSends,
} from "./use-canonical-session";

const isStarting = (status: string | null | undefined) =>
	status === "provisioning" || status === "reclaiming";

function isStopped(status: string | null) {
	return !!status && status !== "running" && !isStarting(status);
}

export function useCloudCanonicalSession(
	sessionId: string | undefined,
	enabled: boolean,
	fallbackHandle: CanonicalSessionHandle,
): {
	handle: CanonicalSessionHandle;
	turnRunning: boolean;
	starting: boolean;
	stopPending: boolean;
	stopUnconfirmed: boolean;
	projection: CloudTranscriptState["projection"];
	onStop: () => void;
} {
	const bareId =
		enabled && sessionId ? cloudUpstreamSessionId(sessionId) : null;
	const [current, setState] = useState(createCloudTranscriptState);
	const stateRef = useRef(current);
	const owner = useRef(bareId);
	// A pane can be reused for another session before passive cleanup runs.
	// Never expose the previous transcript or usage in its first render.
	const state =
		owner.current === bareId ? current : createCloudTranscriptState();
	const catalogue = useCanonicalSessionsStore((s) =>
		bareId && sessionId ? s.cloudSummaries[sessionId] : undefined,
	);
	const [stop, setStop] = useState<"pending" | "unconfirmed" | null>(null);
	const clearStop = useRef<(() => void) | null>(null);
	const stopRef = useRef<(() => void) | null>(null);
	const pending = bareId ? pendingSendForView(sessionId) : null;
	const lifecycle = state.status ?? catalogue?.status;
	const starting = isStarting(lifecycle);
	const turnRunning =
		!!bareId &&
		(starting ||
			state.turnRunning ||
			(!state.status && catalogue?.busy === true) ||
			!!pending);
	const watch = useRef<(() => void) | null>(null);
	const [status, setStatus] = useState<CanonicalSessionStatus>(
		bareId ? "connecting" : "live",
	);
	const [loadingOlder, setLoadingOlder] = useState(false);
	const loadingOlderRef = useRef(false);
	loadingOlderRef.current = loadingOlder;
	const [reloadSeq, setReloadSeq] = useState(0);
	const historyLoaderRef = useRef<
		(cursor: string | null, older: boolean) => Promise<boolean>
	>(async () => false);

	useEffect(() => {
		// Read `reloadSeq` inside the effect so a manual retry bump re-bootstraps and re-subscribes.
		void reloadSeq;
		if (!enabled || !bareId || !sessionId) return;
		let disposed = false;
		let unsubscribe: (() => void) | null = null;
		let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
		let refetchTimer: ReturnType<typeof setTimeout> | null = null;
		let reconnectAttempt = 0;
		let generation = 0;
		let runnerSeen = false;
		let watchTimer: ReturnType<typeof setTimeout> | null = null;
		// The status THIS connection has last observed; reset with every open so
		// a fresh connection opened at `running` never reads as a transition.
		let streamStatus: string | null = null;

		if (owner.current !== bareId) {
			owner.current = bareId;
			stateRef.current = createCloudTranscriptState();
			setState(stateRef.current);
		}
		setStatus("connecting");
		setStop(null);
		const catalogueRow = () =>
			useCanonicalSessionsStore.getState().cloudSummaries[sessionId];

		const commit = (next: CloudTranscriptState) => {
			if (disposed) return;
			const prev = stateRef.current;
			stateRef.current = next;
			// The runner generates its own message IDs. Retire a desktop
			// optimistic echo only on the new owner row, never on an old equal
			// prompt replayed as part of a full projection.
			const waiting = pendingSendForView(sessionId);
			if (
				waiting &&
				(isStopped(next.status) ||
					(prev.turnRunning &&
						!next.turnRunning &&
						next.projection !== prev.projection &&
						next.projection?.streaming === false &&
						!next.projection.queued_count) ||
					next.messages.some(
						(m) =>
							m.role === "user" &&
							(m.id === waiting.id ||
								(m.text.trim() === waiting.text.trim() &&
									!prev.transcript.index.has(m.id))),
					))
			)
				resolvePendingSend(sessionId, waiting.id);
			setState(next);
			// Avoid republishing the entire sidebar on every token. A relay
			// projection is a turn update, not a new title/pin snapshot.
			const metadataChanged =
				next.sessionSummary !== prev.sessionSummary ||
				next.status !== prev.status;
			const old = catalogueRow();
			const unnamed = !old?.title && !next.sessionSummary?.title;
			const seed = unnamed
				? next.messages.find((m) => m.role === "user")
				: null;
			if (!metadataChanged && !seed && next.turnRunning === prev.turnRunning)
				return;
			const summary = metadataChanged
				? normalizeCloudSession({
						...next.sessionSummary,
						session_id: bareId,
						...(next.status ? { status: next.status } : {}),
					})
				: old;
			if (summary) {
				useCanonicalSessionsStore.getState().settleCloudCatalogue([
					{
						...summary,
						busy: next.turnRunning,
						title:
							summary.title ||
							old?.title ||
							(seed ? cloudTitleFromPrompt(seed.text) : ""),
					},
				]);
			}
		};

		const loadHistory = async (
			cursor: string | null,
			older: boolean,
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
				commit(
					applyCloudHistoryPageToState(stateRef.current, response.body, {
						older,
					}),
				);
				if (!reconnectTimer) setStatus("live");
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
				void loadHistory(null, false);
			}, 250);
		};

		const scheduleReconnect = () => {
			if (disposed || reconnectTimer) return;
			setStatus("reconnecting");
			generation += 1;
			unsubscribe?.();
			unsubscribe = null;
			if (watchTimer) clearTimeout(watchTimer);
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
				void loadHistory(null, false);
				openStream();
			}, delayMs);
		};

		const reattach = () => {
			if (disposed || reconnectTimer) return;
			generation += 1;
			unsubscribe?.();
			unsubscribe = null;
			void loadHistory(null, false);
			openStream();
		};

		// A healthy HTTP connection can outlive its runner upstream. Expect
		// an initial projection on a running VM, then watch only during work.
		// Ordinary idle conversations and slow cold starts stay connected.
		const armWatch = () => {
			if (watchTimer) clearTimeout(watchTimer);
			if (disposed || reconnectTimer) return;
			const active =
				stateRef.current.turnRunning || pendingSendForView(sessionId);
			const delay =
				streamStatus === null
					? 12_000
					: streamStatus !== "running"
						? 0
						: !runnerSeen
							? 5_000
							: active
								? 20_000
								: 0;
			if (delay) watchTimer = setTimeout(scheduleReconnect, delay);
		};
		watch.current = armWatch;

		const openStream = () => {
			if (disposed || unsubscribe) return;
			streamStatus = null;
			runnerSeen = false;
			const ticket = ++generation;
			armWatch();
			unsubscribe = subscribeCloudDesktopStream(
				bareId,
				(frame) => {
					if (disposed || ticket !== generation) return;
					const result = applyCloudSseFrameToState(stateRef.current, frame);
					if (result.action === "ignored") return;
					if (result.state.projection !== stateRef.current.projection) {
						runnerSeen = true;
						reconnectAttempt = 0;
					}
					const previousStatus = streamStatus;
					streamStatus = result.state.status ?? previousStatus;
					commit(result.state);
					setStatus("live");
					armWatch();
					if (cloudStreamNeedsRunnerReattach(previousStatus, streamStatus)) {
						reattach();
						return;
					}
					if (result.action === "gap-resync" || result.action === "refetch") {
						scheduleHistoryRefetch();
					} else if (result.action === "reconnect") {
						unsubscribe?.();
						unsubscribe = null;
						scheduleReconnect();
					}
				},
				(ev) => {
					if (disposed || ticket !== generation) return;
					if (ev === "error" || ev === "end") scheduleReconnect();
				},
			);
		};

		void loadHistory(null, false);
		openStream();

		// A 2xx is acceptance, not proof of a turn ending. Keep the pressed
		// state until the runner confirms idle (or the VM starts sleeping).
		// A command claimed during boot may need one retry once the relay is
		// available. Never interrupt a newer turn on a late response.
		let stopTimer: ReturnType<typeof setTimeout> | null = null;
		let retry: ReturnType<typeof setTimeout> | null = null;
		let stopTicket = 0;
		const finishStop = (confirmed: boolean) => {
			stopTicket++;
			if (retry) clearTimeout(retry);
			if (stopTimer) clearTimeout(stopTimer);
			stopTimer = null;
			setStop(confirmed ? null : "unconfirmed");
		};
		stopRef.current = () => {
			if (disposed || stopTimer) return;
			const ticket = ++stopTicket;
			const currentStop = () => !disposed && ticket === stopTicket;
			const cold = isStarting(
				stateRef.current.status ?? catalogueRow()?.status,
			);
			const waiting = pendingSendForView(sessionId);
			setStop("pending");
			cancelCloudUploadAdmission(bareId);
			stopTimer = setTimeout(() => finishStop(false), cold ? 60_000 : 15_000);
			const send = async (mode: "interrupt" | "hibernate") => {
				try {
					const response = await desktopRequest({
						op: "cloud_sessions.stop",
						sessionId: bareId,
						mode,
					});
					if (!currentStop()) return;
					if (
						response.status === 409 &&
						mode === "interrupt" &&
						cloudRefusalFacts(response).code === "relay_not_ready"
					) {
						retry = setTimeout(() => void send(mode), 1_000);
						return;
					}
					const body = unwrapCloudBody(response.body) as {
						status?: string;
						silent?: boolean;
						error?: unknown;
					} | null;
					if (
						response.status < 200 ||
						response.status >= 300 ||
						body?.error ||
						body?.silent
					) {
						finishStop(false);
						return;
					}
					if (waiting) resolvePendingSend(sessionId, waiting.id);
					// Hibernate alone preserves queued prompts. Interrupt first,
					// then release capacity only if this is still a cold start.
					if (
						mode === "interrupt" &&
						cold &&
						isStarting(body?.status) &&
						isStarting(stateRef.current.status ?? catalogueRow()?.status)
					) {
						void send("hibernate");
						return;
					}
					if (body?.status && isStopped(body.status)) {
						commit({
							...stateRef.current,
							status: body.status,
							turnRunning: false,
						});
						finishStop(true);
					} else if (
						!stateRef.current.turnRunning &&
						!isStarting(stateRef.current.status)
					) {
						finishStop(true);
					} else {
						// Recover if the relay silently missed the final idle frame.
						retry = setTimeout(reattach, 2_000);
					}
				} catch {
					if (currentStop()) finishStop(false);
				}
			};
			void send("interrupt");
		};
		clearStop.current = () => finishStop(true);
		return () => {
			disposed = true;
			stopRef.current = null;
			watch.current = null;
			clearStop.current = null;
			if (stopTimer) clearTimeout(stopTimer);
			if (retry) clearTimeout(retry);
			if (watchTimer) clearTimeout(watchTimer);
			unsubscribe?.();
			unsubscribe = null;
			if (reconnectTimer) clearTimeout(reconnectTimer);
			if (refetchTimer) clearTimeout(refetchTimer);
		};
	}, [enabled, bareId, sessionId, reloadSeq]);

	const pendingId = pending?.id;
	useEffect(() => {
		if (pendingId) watch.current?.();
	}, [pendingId]);

	useEffect(() => {
		if (!turnRunning && stop) clearStop.current?.();
	}, [turnRunning, stop]);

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
			return await historyLoaderRef.current(cursor, true);
		} finally {
			setLoadingOlder(false);
		}
	}, [bareId]);

	const manualReload = useCallback(() => {
		setReloadSeq((n) => n + 1);
	}, []);

	const onStop = useCallback(() => stopRef.current?.(), []);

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
			transcript:
				sessionId && pending
					? seedPendingSends(sessionId, state.transcript)
					: state.transcript,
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
			sessionId,
			pending,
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

	return {
		handle,
		turnRunning,
		starting,
		projection: state.projection,
		onStop,
		stopPending: stop === "pending",
		stopUnconfirmed: stop === "unconfirmed",
	};
}
