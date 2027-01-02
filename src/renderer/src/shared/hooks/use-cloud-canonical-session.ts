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
import { createStore, useStore } from "zustand";
import type { LoadOlderOutcome } from "../../features/chat/canonical/load-older";
import {
	type CloudRequests,
	cloudRequestChannel,
} from "../../features/remote-compute/cloud-request-channel";
import {
	type CloudTranscriptState,
	applyCloudHistoryPageToState,
	applyCloudSseFrameToState,
	cloudStreamNeedsRunnerReattach,
	cloudVisibleTranscript,
	createCloudTranscriptState,
	parkCloudPreflights,
} from "../../features/remote-compute/cloud-transcript-stream";
import {
	desktopRequest,
	subscribeCloudDesktopStream,
} from "../api/local-operator/desktop-api";
import {
	cloudUpstreamSessionId,
	normalizeCloudSession,
	unwrapCloudBody,
} from "../cloud-types";
import {
	cancelCloudUploadAdmission,
	cloudTitleFromPrompt,
	confirmCloudEcho,
	recordCloudPrompt,
	resetCloudAccess,
	useCanonicalSessionsStore,
} from "../store/canonical-sessions-store";
import {
	type CanonicalSessionHandle,
	type CanonicalSessionStatus,
	pendingSendForView,
	pendingSendsForView,
	resolvePendingSend,
	retainCloudPrompt,
	retainsPendingSend,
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
	requests: CloudRequests;
	onStop: () => void;
} {
	const catalogueOwner = useCanonicalSessionsStore(
		(s) => s.cloudCatalogueOwner,
	);
	const accessGeneration = useCanonicalSessionsStore(
		(s) => s.cloudAccessGeneration,
	);
	const catalogueEnabled = useCanonicalSessionsStore(
		(s) => s.cloudCatalogueEnabled,
	);
	const bareId =
		enabled && catalogueEnabled && sessionId
			? cloudUpstreamSessionId(sessionId)
			: null;
	// Acknowledgements retire an echo in the same tick as catalogue updates.
	// Publish the replacement on the same synchronous store boundary so a
	// catalogue render cannot briefly see neither user row.
	const [stream] = useState(() => createStore(createCloudTranscriptState));
	const current = useStore(stream);
	// Keep ephemeral request authority out of the cached local frontend and its
	// epoch/keyboard handlers. A login or pane switch drops it before paint.
	const channel = useMemo(
		() =>
			cloudRequestChannel(
				bareId ?? "",
				() => {
					const store = useCanonicalSessionsStore.getState();
					return Boolean(
						bareId &&
							catalogueOwner &&
							store.cloudCatalogueEnabled &&
							store.cloudCatalogueOwner === catalogueOwner &&
							store.cloudAccessGeneration === accessGeneration,
					);
				},
				() => resetCloudAccess(catalogueOwner, false),
				() => {
					const row =
						sessionId &&
						useCanonicalSessionsStore.getState().cloudSummaries[sessionId];
					return (
						(!row || row.status === "running") &&
						!isStopped(stream.getState().status)
					);
				},
			),
		[bareId, sessionId, catalogueOwner, accessGeneration, stream],
	);
	const requestState = useStore(channel.store);
	const catalogue = useCanonicalSessionsStore((s) =>
		bareId && sessionId ? s.cloudSummaries[sessionId] : undefined,
	);
	const requests = useMemo(
		() => ({
			...requestState,
			workspaceRunning: (catalogue?.status ?? current.status) === "running",
			send: channel.send,
			refresh: channel.refresh,
			clearResult: channel.clearResult,
		}),
		[requestState, channel, catalogue?.status, current.status],
	);
	const owner = useRef({ bareId, catalogueOwner, accessGeneration });
	// A pane can be reused for another session before passive cleanup runs.
	// Never expose the previous transcript or usage in its first render.
	const state =
		owner.current.bareId === bareId &&
		owner.current.catalogueOwner === catalogueOwner &&
		owner.current.accessGeneration === accessGeneration
			? current
			: createCloudTranscriptState();
	// A catalogue hibernation can arrive before the corresponding SSE frame.
	// Invalidate on that edge as well, and never restore controls from cache.
	useEffect(() => {
		if (catalogue?.status && catalogue.status !== "running")
			channel.disconnect();
	}, [catalogue?.status, channel]);
	// Project only attention, never prompts or proof material, onto the existing
	// sidebar row. The catalogue is independently refreshed by VM status polls.
	const attention = catalogue?.requestAttention;
	const question = requestState.blocking?.kind === "ask";
	useEffect(() => {
		if (
			!sessionId ||
			!catalogue ||
			catalogue.status !== "running" ||
			(requestState.availability === "unavailable" && !requestState.partial)
		)
			return;
		const { open } = requestState;
		const pending =
			requestState.pending ||
			Number(requestState.cards.some((c) => c.state === "pending"));
		if (
			(attention?.pending ?? 0) === pending &&
			(attention?.open ?? 0) === open &&
			!!attention?.question === question
		)
			return;
		const store = useCanonicalSessionsStore.getState();
		const row = store.cloudSummaries[sessionId];
		if (
			row &&
			row.status === "running" &&
			store.cloudAccessGeneration === accessGeneration &&
			store.cloudCatalogueOwner === catalogueOwner
		)
			store.settleCloudCatalogue([
				{ ...row, requestAttention: { pending, open, question } },
			]);
	}, [
		sessionId,
		catalogue,
		attention,
		requestState,
		question,
		catalogueOwner,
		accessGeneration,
	]);
	const [stop, setStop] = useState<"pending" | "unconfirmed" | null>(null);
	const clearStop = useRef<(() => void) | null>(null);
	const stopRef = useRef<(() => void) | null>(null);
	const pending = bareId ? pendingSendForView(sessionId) : null;
	const settledOnly = !!bareId && !pending && retainsPendingSend(sessionId);
	const lifecycle = state.status ?? catalogue?.status;
	// A queue-only interrupt can leave a warm-up in progress with no
	// remaining work for this pane. A subsequent send starts its own wait.
	const [cancelledBoot, setCancelledBoot] = useState<string | null>(null);
	const starting =
		isStarting(lifecycle) &&
		!settledOnly &&
		(cancelledBoot !== bareId || !!pending);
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
		// A late frame must not reinsert the departing account's catalogue row.
		const stillOwned = () => {
			const store = useCanonicalSessionsStore.getState();
			return (
				store.cloudCatalogueEnabled &&
				store.cloudCatalogueOwner === catalogueOwner &&
				store.cloudAccessGeneration === accessGeneration
			);
		};
		if (!enabled || !bareId || !sessionId || !stillOwned()) return;
		let disposed = false;
		let unsubscribe: (() => void) | null = null;
		let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
		let refetchTimer: ReturnType<typeof setTimeout> | null = null;
		let reconnectAttempt = 0;
		let generation = 0;
		let runnerSeen = false;
		let interrupting = false;
		let watchTimer: ReturnType<typeof setTimeout> | null = null;
		// The status THIS connection has last observed; reset with every open so
		// a fresh connection opened at `running` never reads as a transition.
		let streamStatus: string | null = null;

		if (
			owner.current.bareId !== bareId ||
			owner.current.catalogueOwner !== catalogueOwner ||
			owner.current.accessGeneration !== accessGeneration
		) {
			owner.current = { bareId, catalogueOwner, accessGeneration };
			stream.setState(createCloudTranscriptState(), true);
			setCancelledBoot(null);
		}
		setStatus("connecting");
		setStop(null);
		const catalogueRow = () =>
			useCanonicalSessionsStore.getState().cloudSummaries[sessionId];

		// An owner GET may be the first evidence of a wait, between frames.
		const park = channel.store.subscribe((view) => {
			if (view.pending || view.blocking) stream.setState(parkCloudPreflights);
		});
		const commit = (incoming: CloudTranscriptState, older = false) => {
			if (disposed || !stillOwned()) return;
			const prev = stream.getState();
			const view = channel.store.getState();
			const next =
				view.pending || view.blocking
					? parkCloudPreflights(incoming)
					: incoming;
			if (next.status !== prev.status && !isStarting(next.status))
				setCancelledBoot(null);
			// The runner assigns its own message IDs and can deliver several
			// turns together on reconnect. Match each NEW owner row once, in
			// order, so repeated prompts neither disappear nor leave ghosts.
			const terminal = next.status === "failed" || next.status === "deleting";
			const waiting = pendingSendsForView(sessionId, {
				includeUnconfirmedCloud: !terminal,
			});
			let matched: typeof next.transcript.records | undefined;
			if (terminal) {
				for (const entry of waiting) resolvePendingSend(sessionId, entry.id);
			} else if (!older && waiting.length && next.messages !== prev.messages) {
				for (const row of next.messages) {
					if (row.role !== "user" || prev.transcript.index.has(row.id))
						continue;
					let at = waiting.findIndex((entry) => entry.id === row.id);
					// A text fallback must not take another prompt's exact receipt
					// or turn an earlier copy on a late history page into an ack.
					if (at < 0)
						at = waiting.findIndex(
							(entry) =>
								entry.text.trim() === row.text.trim() &&
								!next.transcript.index.has(entry.id) &&
								entry.cloudSteer?.phase !== "preparing" &&
								!entry.cloudSteer?.candidate &&
								(!entry.submittedAt ||
									row.createdAtSec >= Math.floor(entry.submittedAt / 1000)),
						);
					if (at < 0) continue;
					// Only a newly matched prompt needs a view key. Rebuilds
					// retain it on the row itself, leaving runner ids authoritative.
					const entry = waiting[at];
					const mountKey = entry.id;
					const receipt = entry.cloudSteer;
					if (mountKey !== row.id && receipt?.phase === "sending") {
						// The row may be delayed history with no timestamp. Use a
						// temporary view key until the command result is known.
						receipt.candidate = {
							id: row.id,
							accept: () => {
								if (!stillOwned()) return;
								resolvePendingSend(sessionId, mountKey);
								if (disposed) return;
								const { transcript } = stream.getState();
								stream.setState({
									transcript: retainCloudPrompt(transcript, row.id, mountKey),
								});
							},
						};
						waiting.splice(at, 1);
						continue;
					}
					if (receipt) receipt.candidate = undefined;
					const index = next.transcript.index.get(row.id);
					if (mountKey !== row.id && index !== undefined) {
						const record = next.transcript.records[index];
						if (record.kind === "user") {
							matched ??= next.transcript.records.slice();
							matched[index] = { ...record, mountKey };
						}
					}
					resolvePendingSend(sessionId, waiting[at].id);
					// An exact pending id proves an admission after a lost reply;
					// matching transcript text alone is not clock evidence.
					if (
						mountKey === row.id &&
						entry.submittedAt &&
						receipt?.phase === "sending"
					)
						recordCloudPrompt(sessionId, entry.submittedAt, accessGeneration);
					confirmCloudEcho(
						sessionId,
						mountKey,
						waiting[at].unconfirmedCloudDraft,
						mountKey === row.id ? accessGeneration : undefined,
					);
					waiting.splice(at, 1);
					if (!waiting.length) break;
				}
			}
			stream.setState(
				matched
					? { ...next, transcript: { ...next.transcript, records: matched } }
					: next,
				true,
			);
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
						...(next.sessionSummary === prev.sessionSummary && {
							conversation_activity_at: undefined,
						}),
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
			if (disposed || !stillOwned() || !bareId) return false;
			// Never pass `cursor=""`: only ask with a non-empty cursor.
			const safeCursor = cursor && cursor.trim() !== "" ? cursor : null;
			try {
				const response = await desktopRequest({
					op: "cloud_sessions.history",
					sessionId: bareId,
					...(safeCursor ? { cursor: safeCursor } : {}),
					limit: 100,
				});
				if (disposed || !stillOwned()) return false;
				if (response.status === 401 || response.status === 403)
					resetCloudAccess(catalogueOwner, false);
				if (response.status < 200 || response.status >= 300) {
					return false;
				}
				commit(
					applyCloudHistoryPageToState(stream.getState(), response.body, {
						older,
					}),
					older,
				);
				if (!reconnectTimer) setStatus("live");
				return true;
			} catch {
				return false;
			}
		};
		historyLoaderRef.current = loadHistory;

		const scheduleHistoryRefetch = () => {
			if (disposed || !stillOwned() || refetchTimer) return;
			refetchTimer = setTimeout(() => {
				refetchTimer = null;
				void loadHistory(null, false);
			}, 250);
		};

		const scheduleReconnect = () => {
			if (disposed || !stillOwned() || reconnectTimer) return;
			channel.disconnect();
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
				if (disposed || !stillOwned()) return;
				unsubscribe?.();
				unsubscribe = null;
				void loadHistory(null, false);
				openStream();
			}, delayMs);
		};

		const reattach = () => {
			if (disposed || !stillOwned() || reconnectTimer) return;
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
			if (disposed || !stillOwned() || reconnectTimer) return;
			const active =
				stream.getState().turnRunning || pendingSendForView(sessionId);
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
			if (disposed || !stillOwned() || unsubscribe) return;
			streamStatus = null;
			runnerSeen = false;
			const ticket = ++generation;
			if (!interrupting && !isStopped(catalogueRow()?.status ?? null))
				channel.open();
			armWatch();
			unsubscribe = subscribeCloudDesktopStream(
				bareId,
				(frame) => {
					if (disposed || !stillOwned() || ticket !== generation) return;
					const before = stream.getState();
					const result = applyCloudSseFrameToState(before, frame, bareId);
					if (
						result.cloudSessionId != null &&
						result.cloudSessionId !== bareId &&
						result.cloudSessionId !== sessionId
					)
						return;
					if (result.action === "ignored") {
						if (result.state !== before) stream.setState(result.state, true);
						return;
					}
					const isProjection =
						result.state.projection !== stream.getState().projection;
					if (isProjection) {
						runnerSeen = true;
						reconnectAttempt = 0;
					}
					const previousStatus = streamStatus;
					streamStatus = result.state.status ?? previousStatus;
					if (interrupting || (streamStatus && streamStatus !== "running")) {
						channel.disconnect();
					} else {
						if (
							!channel.store.getState().connected &&
							streamStatus === "running"
						)
							channel.open();
						channel.frame(
							result.requests,
							isProjection ? result.state.projection : null,
							result.action === "gap-resync" ||
								result.action === "refetch" ||
								(!!before.epoch &&
									before.epoch !== result.state.epoch &&
									result.requests === undefined),
						);
					}
					commit(result.state);
					setStatus("live");
					armWatch();
					// A projection carrying the transition is itself proof of an
					// attached runner. Reopening here can replace its terminal frame
					// with the older busy snapshot from the control plane.
					if (
						!isProjection &&
						cloudStreamNeedsRunnerReattach(previousStatus, streamStatus)
					) {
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
					if (disposed || !stillOwned() || ticket !== generation) return;
					if (ev === "error" || ev === "end") scheduleReconnect();
				},
			);
		};

		void loadHistory(null, false);
		openStream();

		// The server fences interrupt against the claimed command and manages
		// handoff/hibernation. A fresh POST after a conflict could cancel a
		// peer's newer turn. Only a new user gesture can issue another Stop.
		let stopTimer: ReturnType<typeof setTimeout> | null = null;
		let idleCheck: ReturnType<typeof setTimeout> | null = null;
		let stopTicket = 0;
		// The interrupt response settles the write fence, not necessarily the
		// turn. Resume reads for a surviving workspace without waiting for idle.
		const resumeRequests = () => {
			if (!interrupting) return;
			interrupting = false;
			if (!reconnectTimer && stream.getState().status === "running") {
				const view = channel.store.getState();
				channel.open(Boolean(view.cards.length || view.partial || view.result));
			}
		};
		const finishStop = (confirmed: boolean) => {
			stopTicket++;
			if (idleCheck) clearTimeout(idleCheck);
			if (stopTimer) clearTimeout(stopTimer);
			stopTimer = null;
			resumeRequests();
			setStop(confirmed ? null : "unconfirmed");
		};
		stopRef.current = () => {
			if (disposed || !stillOwned() || stopTimer) return;
			const ticket = ++stopTicket;
			const currentStop = () =>
				!disposed && stillOwned() && ticket === stopTicket;
			const atPress = pendingSendsForView(sessionId);
			// An interrupt retires the reviewed turn immediately, even if its
			// terminal status beats (or replaces) the last runner projection.
			interrupting = true;
			channel.interrupt();
			setStop("pending");
			cancelCloudUploadAdmission(bareId);
			stopTimer = setTimeout(() => finishStop(false), 30_000);
			const send = async () => {
				try {
					const response = await desktopRequest({
						op: "cloud_sessions.stop",
						sessionId: bareId,
						mode: "interrupt",
					});
					if (!currentStop()) return;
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
					// Retire the entire interrupted queue, but never drafts submitted
					// during the round trip. A reply can arrive after an idle frame.
					for (const entry of atPress) resolvePendingSend(sessionId, entry.id);
					const live = stream.getState();
					const status = live.status ?? catalogueRow()?.status;
					if (body?.status && isStopped(body.status)) {
						commit({ ...live, status: body.status, turnRunning: false });
						finishStop(true);
					} else if (isStarting(body?.status) && isStarting(status)) {
						setCancelledBoot(bareId);
						commit({ ...live, turnRunning: false });
						finishStop(true);
					} else {
						// An interrupt acknowledged by a ready runner can race both
						// the first status transition and the first streaming frame.
						if (body?.status === "running" && (!status || isStarting(status))) {
							commit({ ...live, status: "running" });
						}
						resumeRequests();
						if (!live.turnRunning || pendingSendForView(sessionId)) {
							finishStop(true);
						} else {
							// Recover a missed final projection with a read-only
							// reconnect. Never replay a mutating command.
							idleCheck = setTimeout(reattach, 2_000);
						}
					}
				} catch {
					if (currentStop()) finishStop(false);
				}
			};
			void send();
		};
		clearStop.current = () => finishStop(true);
		return () => {
			disposed = true;
			park();
			channel.dispose();
			stopRef.current = null;
			watch.current = null;
			clearStop.current = null;
			if (stopTimer) clearTimeout(stopTimer);
			if (idleCheck) clearTimeout(idleCheck);
			if (watchTimer) clearTimeout(watchTimer);
			unsubscribe?.();
			unsubscribe = null;
			if (reconnectTimer) clearTimeout(reconnectTimer);
			if (refetchTimer) clearTimeout(refetchTimer);
		};
	}, [
		enabled,
		bareId,
		sessionId,
		reloadSeq,
		stream,
		channel,
		catalogueOwner,
		accessGeneration,
	]);

	const pendingId = pending?.id;
	useEffect(() => {
		if (pendingId) watch.current?.();
	}, [pendingId]);

	useEffect(() => {
		if (!turnRunning && stop) clearStop.current?.();
	}, [turnRunning, stop]);

	const loadOlder = useCallback(async (): Promise<boolean> => {
		const cursor = stream.getState().nextCursor;
		if (
			!stream.getState().hasMore ||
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
	}, [bareId, stream]);

	const manualReload = useCallback(() => {
		setReloadSeq((n) => n + 1);
	}, []);

	const onStop = useCallback(() => stopRef.current?.(), []);

	const loadOlderDetailed = useCallback(async (): Promise<LoadOlderOutcome> => {
		const had = stream.getState().transcript.records.length;
		const ok = await loadOlder();
		if (!ok) {
			return stream.getState().hasMore
				? { kind: "failed", reason: "request" }
				: { kind: "nothing-to-load" };
		}
		return {
			kind: "applied",
			newRecords: Math.max(
				0,
				stream.getState().transcript.records.length - had,
			),
			exhausted: !stream.getState().hasMore,
		};
	}, [loadOlder, stream]);

	const transcript = useMemo(
		() => cloudVisibleTranscript(state, requestState.pending > 0),
		[state, requestState.pending],
	);
	const handle = useMemo<CanonicalSessionHandle>(
		() => ({
			...fallbackHandle,
			status: bareId ? status : "live",
			transcript:
				sessionId && (pending || settledOnly)
					? seedPendingSends(sessionId, transcript)
					: transcript,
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
			settledOnly,
			bareId,
			status,
			transcript,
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
		requests,
		onStop,
		stopPending: stop === "pending",
		stopUnconfirmed: stop === "unconfirmed",
	};
}
