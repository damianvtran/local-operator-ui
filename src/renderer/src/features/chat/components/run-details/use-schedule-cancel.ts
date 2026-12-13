import { useLayoutEffect, useRef, useState } from "react";
import { wakeRowKey as scheduleKey } from "./wake-controls-model";

type Outcome = { ok: true } | { ok: false; detail: string };
export type ScheduleCancelState =
	| { kind: "writing" }
	| { kind: "cancelled" }
	| { kind: "refused"; detail: string };

type Row = { id: string; createdAt: number | null };
type Batch = {
	states: Map<string, ScheduleCancelState>;
	queued: Map<string, string>;
};

/**
 * One owner per kind on the card, above the minimized/hidden branches. A
 * session we leave retains only its running batch, until its last receipt.
 * Returning before then rejoins the same lock, even with a fresh section.
 */
export function useScheduleWriter(
	sessionId: string | null,
	rows: readonly Row[],
	controls: { cancel: (id: string) => Promise<Outcome> },
) {
	const running = useRef(new Map<string | null, Batch>());
	const current = useRef(sessionId);
	const [states, setStates] = useState(new Map<string, ScheduleCancelState>());
	const [busy, setBusy] = useState(false);
	useLayoutEffect(() => {
		current.current = sessionId;
		const batch = running.current.get(sessionId);
		setStates(batch?.states ?? new Map());
		setBusy(!!batch);
	}, [sessionId]);

	// A canonical read can transiently show no rows. Absence isn't evidence
	// of a replacement, but once a committed frame shows a different creation
	// time, permanently disarm that queued handle, even across another gap.
	useLayoutEffect(() => {
		const batch = running.current.get(sessionId);
		if (!batch) return;
		for (const row of rows) {
			const key = batch.queued.get(row.id);
			if (key && key !== scheduleKey(row)) batch.queued.delete(row.id);
		}
	}, [rows, sessionId]);

	const stateFor = (row: Row) => states.get(scheduleKey(row));
	const clearRefusal = (row: Row) => {
		setStates((previous) => {
			if (previous.get(scheduleKey(row))?.kind !== "refused") return previous;
			const next = new Map(previous);
			next.delete(scheduleKey(row));
			return next;
		});
	};

	const write = async (
		requested: readonly Row[],
		onSettled: (refusal: string | null) => void,
	) => {
		if (running.current.has(sessionId) || busy || current.current !== sessionId)
			return;
		const targets = new Map<string, string>();
		for (const row of requested) {
			if (stateFor(row)?.kind !== "cancelled")
				targets.set(row.id, scheduleKey(row));
		}
		if (!targets.size) return;
		// Keep receipts through refresh gaps, but don't accumulate the whole
		// conversation's history. Each new press starts from the visible roster.
		const retained = new Map<string, ScheduleCancelState>();
		for (const row of rows) {
			const state = stateFor(row);
			if (state) retained.set(scheduleKey(row), state);
		}
		const batch: Batch = { states: retained, queued: new Map(targets) };
		running.current.set(sessionId, batch);
		for (const key of targets.values())
			batch.states.set(key, { kind: "writing" });
		setStates(batch.states);
		setBusy(true);
		// The stores serialize writes per conversation. Do not contend with
		// ourselves or stop at a refusal. The controls capture the session at
		// the press; navigation detaches the UI, not the rest of the snapshot.
		let refusal = null;
		for (const [id, key] of targets) {
			if (batch.queued.get(id) !== key) {
				batch.states = new Map(batch.states);
				batch.states.delete(key);
				continue;
			}
			batch.queued.delete(id);
			const outcome = await controls.cancel(id);
			if (!outcome.ok) refusal ??= outcome.detail;
			batch.states = new Map(batch.states).set(
				key,
				outcome.ok
					? { kind: "cancelled" }
					: { kind: "refused", detail: outcome.detail },
			);
			if (current.current === sessionId) setStates(batch.states);
		}
		running.current.delete(sessionId);
		if (current.current !== sessionId) return;
		setStates(batch.states);
		setBusy(false);
		onSettled(refusal);
	};
	return { busy, stateFor, clearRefusal, write };
}

export type ScheduleWriter = ReturnType<typeof useScheduleWriter>;

// Receipts belong to the card, but a detached question must not clear a
// refusal or move the keyboard on a remount (including A → B → A).
export function useScheduleCancel(
	sessionId: string | null,
	writer: ScheduleWriter,
) {
	const owner = useRef<{ sessionId: string | null } | null>(null);
	useLayoutEffect(() => {
		owner.current = { sessionId };
		return () => {
			owner.current = null;
		};
	}, [sessionId]);
	const write: ScheduleWriter["write"] = (rows, settle) => {
		const attempt = owner.current;
		return writer.write(rows, (refusal) => {
			if (owner.current === attempt) settle(refusal);
		});
	};
	return { ...writer, write };
}
