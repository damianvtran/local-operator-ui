import {
	createContext,
	useCallback,
	useContext,
	useId,
	useSyncExternalStore,
} from "react";

export type ChecklistMarker = {
	message_id: string;
	index: number;
	source: string;
	initial: boolean;
	/** True while the row is still generating; `source` is not final yet. */
	streaming?: boolean;
};
export type ChecklistChange = Omit<ChecklistMarker, "initial"> & {
	checked: boolean;
	expected_revision: number;
};
export type ChecklistState = {
	revision: number;
	items: Record<
		string,
		Record<
			string,
			{ source: string; checked: boolean | null; revision: number }
		>
	>;
};

// Wire contract: local_operator/session/checklist.py. Count physical marker
// lines across the whole answer, including examples. Only a parsed GFM
// list item with a real checkbox can consume one (MarkdownListItem).
const newline = /\r\n?|\n/;
const trimPadding = /^[ \t]+|[ \t]+$/g;
const marker = /^[ \t]*(?:[-*+]|[0-9]{1,9}[.)])[ \t]+\[([ xX])\](?:[ \t]+|$)/;
/** Shared physical candidate-line test (non-global, so `.exec` is stateless). */
export const checklistMarkerLine = (line: string) => marker.exec(line);

/**
 * Global candidate `index` base for a block starting at line `visibleLine` of
 * `visible` (a slice/subset of `text` starting near `start`). Matches the line
 * alignment `checklistMarkers` uses for prefix/spoken-summary/suffix splits so a
 * block-parsed streaming renderer numbers candidates identically to the whole
 * answer and to the backend's physical `_MARKER` count.
 */
export function checklistBlockBase(
	text: string,
	start: number,
	visible: string,
	visibleLine: number,
): number {
	if (!text.includes("[")) return 0;
	const lines = text.split(newline);
	const body = visible.split(newline);
	const first = text.slice(0, start).split(newline).length - 1;
	let end = lines.length;
	while (end > first && !lines[end - 1].trim()) end--;
	let shared = 0;
	while (
		shared < body.length &&
		lines[first + shared]?.trimEnd() === body[shared].trimEnd()
	)
		shared++;
	const globalLine =
		visibleLine < shared
			? first + visibleLine
			: Math.max(first, end - (body.length - visibleLine));
	let count = 0;
	for (let i = 0; i < globalLine && i < lines.length; i++) {
		if (marker.test(lines[i])) count++;
	}
	return count;
}

export function checklistMarkers(
	message_id: string,
	text: string,
	start: number,
	visible: string,
) {
	const tasks = new Map<number, ChecklistMarker>();
	if (!visible.includes("[")) return tasks;
	const lines = text.split(newline);
	const first = text.slice(0, start).split(newline).length - 1;
	const body = visible.split(newline);
	let end = lines.length;
	while (end > first && !lines[end - 1].trim()) end--;
	// A spoken summary can also be drawn separately in the middle. Map
	// the unchanged prefix and suffix, never a first match by task label.
	let shared = 0;
	while (
		shared < body.length &&
		lines[first + shared]?.trimEnd() === body[shared].trimEnd()
	)
		shared++;
	let stamp = 2166136261;
	let index = 0;
	for (const [line, raw] of lines.entries()) {
		const match = marker.exec(raw);
		if (!match) continue;
		const prefix = line - first < shared;
		const position = prefix ? line - first : line - end + body.length;
		if (
			position >= (prefix ? 0 : shared) &&
			raw.trimEnd() === body[position]?.trimEnd()
		) {
			tasks.set(position, {
				message_id,
				index,
				initial: match[1] !== " ",
				source: "",
			});
		}
		index++;
		// FNV-1a on UTF-16LE bytes. No labels are persisted or sent back.
		const value = `${raw.replace(trimPadding, "")}\n`;
		for (let i = 0; i < value.length; i++) {
			const code = value.charCodeAt(i);
			stamp = Math.imul(stamp ^ (code & 255), 16777619);
			stamp = Math.imul(stamp ^ (code >>> 8), 16777619);
		}
	}
	const source = (stamp >>> 0).toString(16).padStart(8, "0");
	for (const task of tasks.values()) task.source = source;
	return tasks;
}

// One lazy subscription per conversation, never a timer per item. Reuse the
// existing 1.5s relay transcript cadence (SUBAGENT_TRANSCRIPT_POLL_MS) on
// visible idle turns. The SSE feed does not change for sidecar-only writes.
// Transient (404 journal lag / network / 5xx) backoff, capped at 5s repeating.
const TRANSIENT_RETRY_DELAYS_MS = [250, 500, 1000, 2000, 5000];
const LEGACY_404_RETRY_DELAYS_MS = [250, 500, 1000, 2000];
const PROBE_SOURCE = "00000000";
const PERSIST_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const PERSIST_MAX_ITEMS = 500;

export function createChecklist(
	request: (change?: ChecklistChange) => Promise<ChecklistState>,
	visible = () => typeof document === "undefined" || !document.hidden,
	persistKey?: string,
) {
	let state: ChecklistState = { revision: 0, items: {} };
	let timer: ReturnType<typeof setInterval> | undefined;
	let reading = false;
	let status: "loading" | "ready" | "failed" | "unsupported" = "loading";
	const listeners = new Set<() => void>();
	const mounted = new Set<string>();
	const pending = new Map<string, boolean>();
	const failed = new Set<string>();
	// Unflushed live toggles keyed by (message_id, index), never `source`: the
	// backend arbitrates against immutable journal rows via 409 reasons, so local
	// streaming state and marker registries are never required for a flush.
	type LiveOverride = {
		messageId: string;
		index: number;
		desired: boolean;
		nextRetryAt: number;
		updatedAt: number;
		attempt: number;
		busy: boolean;
		timer?: ReturnType<typeof setTimeout>;
	};
	const overrides = new Map<string, LiveOverride>();
	const liveFailed = new Set<string>();
	// Non-authoritative `source`/`initial` hints merged by index; never proof of
	// absence and never required before sending a probe write.
	const sourceHints = new Map<string, Map<number, ChecklistMarker>>();
	const liveKeyOf = (messageId: string, index: number) =>
		`${messageId}:${index}`;
	const liveKey = (m: ChecklistMarker) => liveKeyOf(m.message_id, m.index);
	const key = (m: ChecklistMarker) => `${m.message_id}:${m.index}:${m.source}`;

	const recordHint = (m: ChecklistMarker) => {
		if (!m.source) return;
		let map = sourceHints.get(m.message_id);
		if (!map) {
			map = new Map();
			sourceHints.set(m.message_id, map);
		}
		map.delete(m.index); // re-insert so Map order is FIFO/LRU by last touch
		map.set(m.index, m);
		if (sourceHints.size > 200) pruneHints(m.message_id);
		if (map.size > 512) pruneHintMap(m.message_id, map);
	};

	// Bound sourceHints across opened conversations. Never evict a hint backing
	// a pending override; otherwise oldest-touched entries go first.
	function pruneHintMap(messageId: string, map: Map<number, ChecklistMarker>) {
		for (const idx of map.keys()) {
			if (map.size <= 512) break;
			if (!overrides.has(liveKeyOf(messageId, idx))) map.delete(idx);
		}
	}
	function pruneHints(protectMessageId?: string) {
		for (const [msgId, map] of sourceHints) {
			if (map.size > 512) pruneHintMap(msgId, map);
		}
		for (const msgId of sourceHints.keys()) {
			if (sourceHints.size <= 200) break;
			if (msgId === protectMessageId) continue;
			let hasPending = false;
			for (const ov of overrides.values()) {
				if (ov.messageId === msgId) {
					hasPending = true;
					break;
				}
			}
			if (!hasPending) sourceHints.delete(msgId);
		}
	}

	function saveOverrides() {
		if (!persistKey || typeof localStorage === "undefined") return;
		try {
			if (overrides.size === 0) {
				localStorage.removeItem(persistKey);
				return;
			}
			const newest = [...overrides.values()]
				.sort((a, b) => b.updatedAt - a.updatedAt)
				.slice(0, PERSIST_MAX_ITEMS);
			const out: Record<string, { checked: boolean; at: number }> = {};
			for (const ov of newest) {
				out[liveKeyOf(ov.messageId, ov.index)] = {
					checked: ov.desired,
					at: ov.updatedAt,
				};
			}
			localStorage.setItem(persistKey, JSON.stringify(out));
		} catch {
			// Storage unavailable/full: in-memory overrides still work.
		}
	}

	if (persistKey && typeof localStorage !== "undefined") {
		try {
			const raw = localStorage.getItem(persistKey);
			if (raw) {
				const parsed = JSON.parse(raw) as Record<string, unknown>;
				const now = Date.now();
				const entries = Object.entries(parsed)
					.filter(([, value]) => {
						if (!value || typeof value !== "object") return false;
						const rec = value as { checked?: unknown; at?: unknown };
						return (
							typeof rec.checked === "boolean" &&
							typeof rec.at === "number" &&
							now - rec.at < PERSIST_MAX_AGE_MS
						);
					})
					.sort(
						(a, b) => (b[1] as { at: number }).at - (a[1] as { at: number }).at,
					)
					.slice(0, PERSIST_MAX_ITEMS);
				for (const [k, value] of entries) {
					const sep = k.lastIndexOf(":");
					const index = Number(k.slice(sep + 1));
					if (sep <= 0 || !Number.isInteger(index) || index < 0) continue;
					const rec = value as { checked: boolean; at: number };
					overrides.set(k, {
						messageId: k.slice(0, sep),
						index,
						desired: rec.checked,
						nextRetryAt: 0,
						updatedAt: rec.at,
						attempt: 0,
						busy: false,
					});
				}
			}
		} catch {
			// Corrupt or unreadable storage must never block checklist startup.
		}
	}

	const current = (m: ChecklistMarker) => {
		const item = state.items[m.message_id]?.[m.index];
		return item?.source === m.source ? item : undefined;
	};
	const checked = (m: ChecklistMarker) => {
		const live = overrides.get(liveKey(m));
		if (live) return live.desired;
		if (m.streaming)
			return state.items[m.message_id]?.[m.index]?.checked ?? m.initial;
		return pending.get(key(m)) ?? current(m)?.checked ?? m.initial;
	};
	const notify = () => {
		for (const listener of listeners) listener();
	};
	const clearOverrideTimer = (ov: LiveOverride) => {
		if (ov.timer) clearTimeout(ov.timer);
		ov.timer = undefined;
	};
	function clearLiveTimers() {
		for (const ov of overrides.values()) clearOverrideTimer(ov);
	}
	function scheduleOverrideTimer(
		lk: string,
		ov: LiveOverride,
		delayMs: number,
	) {
		clearOverrideTimer(ov);
		if (!listeners.size) return;
		ov.timer = setTimeout(
			() => {
				ov.timer = undefined;
				kickLive(lk, true);
			},
			Math.max(0, delayMs),
		);
	}
	function kickLive(lk: string, force = false) {
		const ov = overrides.get(lk);
		if (!ov || ov.busy || !listeners.size) return;
		if (!force && (ov.timer || Date.now() < ov.nextRetryAt)) return;
		clearOverrideTimer(ov);
		void runLiveFlush(lk);
	}
	function kickAllDue() {
		for (const [lk, ov] of overrides) {
			if (!ov.busy && !ov.timer && Date.now() >= ov.nextRetryAt) kickLive(lk);
		}
	}
	function dropOverride(lk: string, failedItem: boolean) {
		const ov = overrides.get(lk);
		if (ov) clearOverrideTimer(ov);
		overrides.delete(lk);
		if (failedItem) liveFailed.add(lk);
		else liveFailed.delete(lk);
		saveOverrides();
	}

	async function refresh() {
		if (reading || !visible() || status === "unsupported") return;
		reading = true;
		try {
			const next = await request();
			if (next.revision > state.revision || status !== "ready") {
				if (next.revision >= state.revision) state = next;
				status = "ready";
				// Release local overlays a poll already confirms on the server.
				let released = false;
				for (const [lk, ov] of overrides) {
					if (ov.busy) continue;
					const hint = sourceHints.get(ov.messageId)?.get(ov.index);
					const item = state.items[ov.messageId]?.[ov.index];
					const matches =
						item &&
						hint &&
						item.source === hint.source &&
						(item.checked ?? hint.initial) === ov.desired;
					if (matches) {
						clearOverrideTimer(ov);
						overrides.delete(lk);
						released = true;
					}
				}
				if (released) saveOverrides();
				notify();
			}
			// Poll tick kicks only overrides whose nextRetryAt has arrived.
			kickAllDue();
		} catch (error) {
			// An older host is read-only; don't send it a 404 every tick.
			const code = (error as { status?: number } | null)?.status;
			if (code === 404 || code === 405 || code === 409) {
				status = "unsupported";
				clearInterval(timer);
				clearLiveTimers();
			} else if (status === "loading") {
				status = "failed";
			} else {
				// Background read failures must not revoke a good snapshot or
				// masquerade as write failures. The next poll still retries.
				return;
			}
			notify();
		} finally {
			reading = false;
		}
	}

	async function runLiveFlush(lk: string): Promise<void> {
		const first = overrides.get(lk);
		if (!first || first.busy) return;
		first.busy = true;
		let effectiveSource =
			sourceHints.get(first.messageId)?.get(first.index)?.source ||
			PROBE_SOURCE;
		let expectedRevision =
			state.items[first.messageId]?.[first.index]?.source === effectiveSource
				? (state.items[first.messageId]?.[first.index]?.revision ?? 0)
				: 0;
		let sourceRetries = 0;
		try {
			for (;;) {
				const ov = overrides.get(lk);
				if (!ov || !listeners.size) break;
				const desired = ov.desired;
				const sentSource = effectiveSource;
				const sentRevision = expectedRevision;
				try {
					const next = await request({
						message_id: ov.messageId,
						index: ov.index,
						source: sentSource,
						checked: desired,
						expected_revision: sentRevision,
					});
					if (next.revision >= state.revision) state = next;
					const after = overrides.get(lk);
					if (!after) break;
					if (after.desired !== desired) {
						expectedRevision =
							next.items[after.messageId]?.[after.index]?.revision ??
							expectedRevision;
						continue;
					}
					after.attempt = 0;
					after.nextRetryAt = 0;
					clearOverrideTimer(after);
					const item = state.items[after.messageId]?.[after.index];
					const hint = sourceHints.get(after.messageId)?.get(after.index);
					if (
						item &&
						item.source === sentSource &&
						(item.checked === desired ||
							(item.checked === null &&
								(hint ? hint.initial === desired : true)))
					) {
						overrides.delete(lk);
						liveFailed.delete(lk);
						saveOverrides();
					}
					notify();
					break;
				} catch (error) {
					const err = error as {
						status?: number | null;
						detail?: unknown;
					} | null;
					const code = err?.status;
					const rawDetail = err?.detail;
					const detail =
						rawDetail &&
						typeof rawDetail === "object" &&
						!Array.isArray(rawDetail)
							? (rawDetail as {
									reason?: unknown;
									source?: unknown;
									revision?: unknown;
								})
							: undefined;
					const after = overrides.get(lk);
					if (!after) break;

					// 404 (journal row not persisted yet), transport drop (null), 408,
					// 5xx: transient — keep override and desired visible, no error UI,
					// capped gentle backoff via nextRetryAt + one timer.
					const transient =
						code === 404 ||
						code === null ||
						code === 408 ||
						(typeof code === "number" && code >= 500);
					if (transient) {
						const delay =
							TRANSIENT_RETRY_DELAYS_MS[
								Math.min(after.attempt, TRANSIENT_RETRY_DELAYS_MS.length - 1)
							];
						after.attempt += 1;
						after.nextRetryAt = Date.now() + delay;
						scheduleOverrideTimer(lk, after, delay);
						break;
					}

					if (code === 409 && detail?.reason === "source") {
						const nextSource =
							typeof detail.source === "string" && detail.source
								? detail.source
								: undefined;
						const detailRev =
							typeof detail.revision === "number" ? detail.revision : undefined;
						if (
							nextSource &&
							sourceRetries < 3 &&
							(detailRev === undefined || detailRev === sentRevision)
						) {
							sourceRetries += 1;
							effectiveSource = nextSource;
							recordHint({
								message_id: after.messageId,
								index: after.index,
								source: nextSource,
								initial:
									sourceHints.get(after.messageId)?.get(after.index)?.initial ??
									after.desired,
							});
							after.nextRetryAt = 0;
							// Immediate retry with UNCHANGED expected_revision.
							continue;
						}
						const delay = 2000;
						after.nextRetryAt = Date.now() + delay;
						scheduleOverrideTimer(lk, after, delay);
						void refresh();
						break;
					}

					if (code === 409 && detail?.reason === "index") {
						// Not a task in the immutable persisted message: drop quietly.
						dropOverride(lk, false);
						notify();
						void refresh();
						break;
					}

					if (!listeners.size) break; // keep queued across unmount
					// reason:"revision", legacy 409 without reason, or non-transient
					// 4xx: never rebase — drop override, refresh confirmed state, and
					// surface the existing failure UI.
					dropOverride(lk, true);
					notify();
					void refresh();
					break;
				}
			}
		} finally {
			const ov = overrides.get(lk);
			if (ov) ov.busy = false;
		}
	}

	function setLiveTasks(
		messageId: string,
		markers: ReadonlyMap<number, ChecklistMarker> | null | undefined,
		streaming: boolean,
	) {
		if (markers) {
			let map = sourceHints.get(messageId);
			if (!map || (!streaming && markers.size === 0)) {
				map = new Map();
				sourceHints.set(messageId, map);
			}
			for (const m of markers.values()) {
				if (m.source) map.set(m.index, m);
			}
		}
		// Streaming renders only refresh source hints; settled renders kick
		// pending overrides for this message immediately.
		if (!streaming) {
			for (const [lk, ov] of overrides) {
				if (ov.messageId !== messageId) continue;
				ov.nextRetryAt = 0;
				clearOverrideTimer(ov);
				kickLive(lk);
			}
		}
		if (sourceHints.size > 200) pruneHints(messageId);
	}

	function subscribe(listener: () => void, id?: string) {
		if (id) mounted.add(id);
		listeners.add(listener);
		if (listeners.size === 1 && status !== "unsupported") {
			void refresh();
			timer = setInterval(refresh, 1500);
			// Resume every pending override after an unsubscribe pause: overdue
			// items flush now, future-dated ones get their timer back.
			for (const [lk, ov] of overrides) {
				if (ov.busy || ov.timer) continue;
				const delay = Math.max(0, ov.nextRetryAt - Date.now());
				if (delay === 0) kickLive(lk);
				else scheduleOverrideTimer(lk, ov, delay);
			}
		}
		return () => {
			listeners.delete(listener);
			if (id && mounted.delete(id) && status === "failed") notify();
			if (!listeners.size) {
				clearInterval(timer);
				clearLiveTimers();
			}
		};
	}

	async function toggle(m: ChecklistMarker) {
		if (status !== "ready") return;
		const lk = liveKey(m);
		if (m.streaming || overrides.has(lk)) {
			recordHint(m);
			const desired = !checked(m);
			const now = Date.now();
			const existing = overrides.get(lk);
			if (existing) {
				existing.desired = desired;
				existing.attempt = 0;
				existing.updatedAt = now;
				existing.nextRetryAt = m.streaming ? now + 1000 : 0;
				clearOverrideTimer(existing);
			} else {
				overrides.set(lk, {
					messageId: m.message_id,
					index: m.index,
					desired,
					nextRetryAt: m.streaming ? now + 1000 : 0,
					updatedAt: now,
					attempt: 0,
					busy: false,
				});
			}
			liveFailed.delete(lk);
			saveOverrides();
			notify();
			if (m.streaming) {
				const ov = overrides.get(lk);
				if (ov) scheduleOverrideTimer(lk, ov, 1000);
			} else {
				kickLive(lk, true);
			}
			return;
		}
		const id = key(m);
		const busy = pending.has(id);
		pending.set(id, !checked(m));
		failed.delete(id);
		liveFailed.delete(lk);
		notify();
		if (busy) return;
		// Serialize one item's writes and coalesce repeated presses to the last
		// desired state. Never rebase a stale press onto another device's edit.
		let revision = current(m)?.revision ?? 0;
		let lagAttempts = 0;
		try {
			for (;;) {
				const desired = pending.get(id) ?? m.initial;
				try {
					const next = await request({
						message_id: m.message_id,
						index: m.index,
						source: m.source,
						checked: desired,
						expected_revision: revision,
					});
					if (next.revision >= state.revision) state = next;
					if (pending.get(id) === desired) break;
					revision = next.items[m.message_id]?.[m.index]?.revision ?? 0;
					lagAttempts = 0;
				} catch (error) {
					const code = (error as { status?: number | null } | null)?.status;
					if (code === 404 && lagAttempts < LEGACY_404_RETRY_DELAYS_MS.length) {
						const delay = LEGACY_404_RETRY_DELAYS_MS[lagAttempts++];
						// Keep `pending` (and thus local desired state) while the journal
						// row lands right after message_end; non-404 errors fail at once.
						await new Promise((resolve) => setTimeout(resolve, delay));
						if (!pending.has(id)) return;
						continue;
					}
					throw error;
				}
			}
		} catch {
			failed.add(id);
			void refresh();
		} finally {
			pending.delete(id);
			notify();
		}
	}
	return {
		subscribe,
		toggle,
		checked,
		setLiveTasks,
		// Only the first mounted item reports an unavailable initial read.
		// It need not be occurrence zero (code, quotes or a virtualized page).
		status: (id?: string) =>
			status === "failed" && id && mounted.values().next().value !== id
				? "loading"
				: status,
		failed: (m: ChecklistMarker) =>
			failed.has(key(m)) || liveFailed.has(liveKey(m)),
	};
}

export const ChecklistContext = createContext<ReturnType<
	typeof createChecklist
> | null>(null);
const noop = () => () => {};
export function useChecklistItem(task: ChecklistMarker) {
	const store = useContext(ChecklistContext);
	const snapshot = () => store?.checked(task) ?? task.initial;
	const id = useId();
	const subscribe = useCallback(
		(listener: () => void) => store?.subscribe(listener, id) ?? noop(),
		[store, id],
	);
	const readStatus = () => store?.status(id) ?? "unsupported";
	const status = useSyncExternalStore(subscribe, readStatus, readStatus);
	const error = () => store?.failed(task) ?? false;
	const checked = useSyncExternalStore(
		store?.subscribe ?? noop,
		snapshot,
		snapshot,
	);
	const failed = useSyncExternalStore(store?.subscribe ?? noop, error, error);
	return {
		checked,
		failed,
		retrying: status === "failed",
		unsupported: status === "unsupported",
		toggle:
			store && status === "ready" ? () => void store.toggle(task) : undefined,
	};
}
