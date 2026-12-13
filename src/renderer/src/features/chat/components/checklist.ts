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
export function createChecklist(
	request: (change?: ChecklistChange) => Promise<ChecklistState>,
	visible = () => typeof document === "undefined" || !document.hidden,
) {
	let state: ChecklistState = { revision: 0, items: {} };
	let timer: ReturnType<typeof setInterval> | undefined;
	let reading = false;
	let status: "loading" | "ready" | "failed" | "unsupported" = "loading";
	const listeners = new Set<() => void>();
	const mounted = new Set<string>();
	const pending = new Map<string, boolean>();
	const failed = new Set<string>();
	const key = (m: ChecklistMarker) => `${m.message_id}:${m.index}:${m.source}`;
	const current = (m: ChecklistMarker) => {
		const item = state.items[m.message_id]?.[m.index];
		return item?.source === m.source ? item : undefined;
	};
	const checked = (m: ChecklistMarker) =>
		pending.get(key(m)) ?? current(m)?.checked ?? m.initial;
	const notify = () => {
		for (const listener of listeners) listener();
	};
	async function refresh() {
		if (reading || !visible() || status === "unsupported") return;
		reading = true;
		try {
			const next = await request();
			if (next.revision > state.revision || status !== "ready") {
				if (next.revision >= state.revision) state = next;
				status = "ready";
				notify();
			}
		} catch (error) {
			// An older host is read-only; don't send it a 404 every tick.
			const code = (error as { status?: number } | null)?.status;
			if (code === 404 || code === 405 || code === 409) {
				status = "unsupported";
				clearInterval(timer);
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
	function subscribe(listener: () => void, id?: string) {
		if (id) mounted.add(id);
		listeners.add(listener);
		if (listeners.size === 1 && status !== "unsupported") {
			void refresh();
			timer = setInterval(refresh, 1500);
		}
		return () => {
			listeners.delete(listener);
			if (id && mounted.delete(id) && status === "failed") notify();
			if (!listeners.size) clearInterval(timer);
		};
	}
	async function toggle(m: ChecklistMarker) {
		if (status !== "ready") return;
		const id = key(m);
		const busy = pending.has(id);
		pending.set(id, !checked(m));
		failed.delete(id);
		notify();
		if (busy) return;
		// Serialize one item's writes and coalesce repeated presses to the last
		// desired state. Never rebase a stale press onto another device's edit.
		let revision = current(m)?.revision ?? 0;
		try {
			for (;;) {
				const desired = pending.get(id) ?? m.initial;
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
		// Only the first mounted item reports an unavailable initial read.
		// It need not be occurrence zero (code, quotes or a virtualized page).
		status: (id?: string) =>
			status === "failed" && id && mounted.values().next().value !== id
				? "loading"
				: status,
		failed: (m: ChecklistMarker) => failed.has(key(m)),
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
		toggle:
			store && status === "ready" ? () => void store.toggle(task) : undefined,
	};
}
