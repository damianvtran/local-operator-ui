/**
 * THE DEFERRED TRANSCRIPT MOUNT (architect job 2c7355d0a83d).
 *
 * WHY. After a conversation click the renderer's main thread was busy 87-141 ms
 * (open-trace live receipts on 0.85.6), so the snapshot IPC arriving 33-79 ms
 * after the click waited ~104 ms for the preload dispatcher to run. #2870 moved
 * the paint write and the fill measure off the click task; what was left in the
 * click's own commit was the transcript DOM swap: tearing down the departing
 * transcript and mounting the new conversation's cached rows (up to 200 rows in
 * one commit), plus the browser's style/layout/paint of that frame.
 *
 * THE RULE. When the pane mounts for a conversation a click-switch is opening
 * (an open trace names it, and no snapshot has folded yet), the click commit
 * paints a lightweight placeholder frame instead of the transcript. The real
 * transcript then mounts in ONE commit when the first snapshot folds, or at a
 * bounded deadline (`TRANSCRIPT_DEFER_DEADLINE_MS`) when the snapshot is slow or
 * never comes (a cold switch, a session the server answers `missing` for). When
 * the snapshot is already in hand at mount - a prewarmed snapshot seed made the
 * view's first frame the owner's own - the transcript mounts immediately in that
 * single commit and no placeholder is painted.
 *
 * WHY THE TRACE TARGET IS THE GATE. The trace is started by the click handler
 * itself, before the store write that re-keys the panel, and stays open for
 * exactly the switch it measures (`open-trace.ts`). "This mount is the click's
 * own commit for the traced conversation" is therefore the one moment there is
 * a click task to keep light; a restored window, a side conversation pane or a
 * test rig mounts with no trace open and keeps painting its rows immediately,
 * unchanged.
 */
import { useLayoutEffect, useRef, useState } from "react";
import { openTrace } from "../open-trace";

/**
 * The longest the placeholder may stand in for the real transcript when the
 * first snapshot has not folded. Kept under one frame budget so a cold switch
 * never waits on a snapshot to paint rows or the pane's own loading placeholder.
 */
export const TRANSCRIPT_DEFER_DEADLINE_MS = 80;

/**
 * Whether `target`'s pane is being mounted by a traced conversation switch
 * (the click that opened this trace named this conversation and the trace is
 * still open). The placeholder decision reads it once at the mount's own
 * render; the pane's first-mount forced-geometry work reads it too, to run in
 * the next frame instead of inside the switch commit's task.
 */
export function isTracedSwitchMount(target: string | null): boolean {
	return target !== null && openTrace.activeSessionId() === target;
}

export interface DeferredTranscriptMountInput {
	/** The conversation this pane is for (route id, or the snapshot's own id). */
	target: string | null;
	/** True when the first snapshot for this conversation has folded into the view. */
	snapshotInHand: boolean;
}

export interface DeferredTranscriptMount {
	/** Whether the real transcript should commit in THIS render. */
	mount: boolean;
	/** True when this mount began behind the placeholder frame. */
	deferred: boolean;
}

/**
 * Decides, once per mount, whether this pane's first commit is the deferred
 * placeholder, and opens the gate on the snapshot or the deadline.
 */
export function useDeferredTranscriptMount({
	target,
	snapshotInHand,
}: DeferredTranscriptMountInput): DeferredTranscriptMount {
	const decision = useRef<boolean | null>(null);
	if (decision.current === null) {
		/*
		 * DECIDED ONCE, IN THE MOUNT'S OWN RENDER. `openTrace.activeSessionId()`
		 * is the click's target for the lifetime of its trace; reading it only here
		 * keeps a later trace for the same id (a return visit) from turning an
		 * already-mounted transcript back into a placeholder.
		 */
		const traced = isTracedSwitchMount(target);
		decision.current = traced && !snapshotInHand;
	}
	const deferred = decision.current === true;
	const [deadlinePassed, setDeadlinePassed] = useState(!deferred);
	/*
	 * LATCHED OPEN ON THE SNAPSHOT. The snapshot's commit must mount the real
	 * transcript in THAT commit (no extra tick), and once open the gate never
	 * closes again: a reconnect gap clears `frontend` deliberately, and that must
	 * not send an already-mounted transcript back to the placeholder. Writing the
	 * latch during render is idempotent and lets the same render mount the pane.
	 */
	const opened = useRef(!deferred);
	if (!opened.current && snapshotInHand) opened.current = true;
	const mount = opened.current || deadlinePassed;
	useLayoutEffect(() => {
		if (mount) return;
		/*
		 * A LAYOUT effect: the deadline is armed in the mount's own commit task, so
		 * the clock starts at the click rather than whenever a passive flush lands.
		 * One timer, cleared as soon as the snapshot opens the gate.
		 */
		const timer = setTimeout(
			() => setDeadlinePassed(true),
			TRANSCRIPT_DEFER_DEADLINE_MS,
		);
		return () => clearTimeout(timer);
	}, [mount]);
	return { mount, deferred };
}
