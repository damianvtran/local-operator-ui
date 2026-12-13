import { useLayoutEffect, useRef, useState } from "react";

type Outcome = { ok: true } | { ok: false; detail: string };
export type ScheduleCancelState =
	| { kind: "writing" }
	| { kind: "cancelled" }
	| { kind: "refused"; detail: string };

/**
 * One writer per section. Keep receipts above the list's mount gate: every
 * attempt re-reads the canonical snapshot and can briefly empty the list.
 * Row controls and Clear all share both the lock and the settling marks.
 */
export function useScheduleCancel<Row extends { id: string }>(
	sessionId: string | null,
	controls: { cancel: (id: string) => Promise<Outcome> },
	keyFor: (row: Row) => string,
) {
	const [states, setStates] = useState(new Map<string, ScheduleCancelState>());
	const [busy, setBusy] = useState(false);
	// Acquire synchronously (before React paints disabled), and compare by
	// identity, not handle: an old m1/w1 can finish during another m1/w1.
	const active = useRef<symbol | null>(null);
	// biome-ignore lint/correctness/useExhaustiveDependencies: session change is the reset boundary, not a value read by the reset.
	useLayoutEffect(() => {
		setStates(new Map());
		setBusy(false);
		return () => {
			active.current = null;
		};
	}, [sessionId]);

	const stateFor = (row: Row) => states.get(keyFor(row));
	const clearRefusal = (row: Row) => {
		setStates((previous) => {
			if (previous.get(keyFor(row))?.kind !== "refused") return previous;
			const next = new Map(previous);
			next.delete(keyFor(row));
			return next;
		});
	};

	const write = async (
		rows: readonly Row[],
		onSettled: (refusal: string | null) => void,
	) => {
		if (active.current !== null || busy) return;
		const targets = new Map<string, string>();
		for (const row of rows) {
			if (stateFor(row)?.kind !== "cancelled") targets.set(row.id, keyFor(row));
		}
		if (!targets.size) return;
		const attempt = Symbol();
		active.current = attempt;
		setBusy(true);
		setStates((previous) => {
			const next = new Map(previous);
			for (const key of targets.values()) next.set(key, { kind: "writing" });
			return next;
		});
		// The stores serialize writes per conversation. Do not contend with
		// ourselves or stop at a refusal. The controls capture the session at
		// the press; navigation detaches the UI, not the rest of the snapshot.
		let refusal = null;
		for (const [id, key] of targets) {
			const outcome = await controls.cancel(id);
			if (active.current !== attempt) continue;
			if (!outcome.ok) refusal ??= outcome.detail;
			setStates((previous) =>
				new Map(previous).set(
					key,
					outcome.ok
						? { kind: "cancelled" }
						: { kind: "refused", detail: outcome.detail },
				),
			);
		}
		if (active.current !== attempt) return;
		active.current = null;
		setBusy(false);
		onSettled(refusal);
	};
	return { busy, stateFor, clearRefusal, write };
}
