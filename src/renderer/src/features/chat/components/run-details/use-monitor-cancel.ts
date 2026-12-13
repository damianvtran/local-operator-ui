import { useLayoutEffect, useRef, useState } from "react";
import type { MonitorRow } from "./run-detail-model";
import {
	type ScheduleCancelState,
	type ScheduleWriter,
	useScheduleCancel,
} from "./use-schedule-cancel";

export type MonitorCancelSection = {
	request: (row: MonitorRow) => void;
	stateFor: (row: MonitorRow) => ScheduleCancelState | undefined;
	busy: boolean;
};

const cancelControl = (id: string): HTMLElement | null =>
	document.querySelector<HTMLElement>(`[data-monitor-cancel="${id}"]`);

/**
 * The focus chain after `id`'s control (U1): every later Cancel in the same
 * section, in document order, then the stable card outside that section. Scoped to
 * the pressed control's `<section>` so a second list elsewhere in the document
 * is never a target; the document is the scope only when there is no section.
 */
const focusSuccessors = (
	id: string,
): { ids: string[]; fallback: HTMLElement | null } => {
	const pressed = cancelControl(id);
	const scope: ParentNode = pressed?.closest("section") ?? document;
	const controls = Array.from(
		scope.querySelectorAll<HTMLElement>("[data-monitor-cancel]"),
	);
	const at = controls.findIndex(
		(control) => control.getAttribute("data-monitor-cancel") === id,
	);
	return {
		ids:
			at < 0
				? []
				: controls
						.slice(at + 1)
						.map((control) => control.getAttribute("data-monitor-cancel") ?? "")
						.filter((successor) => successor !== ""),
		fallback:
			pressed?.closest<HTMLElement>('[data-overview-card="expanded"]') ??
			scope.querySelector<HTMLElement>("[data-monitor-focus-fallback]") ??
			document.querySelector<HTMLElement>("[data-run-panel-pane]") ??
			document.querySelector<HTMLElement>("[data-run-panel-trigger]"),
	};
};

/** Focus the first candidate control that is still there and enabled, else the fallback. */
const focusFirstAvailable = (
	candidates: string[],
	fallback: HTMLElement | null,
): void => {
	for (const id of candidates) {
		const control = cancelControl(id);
		if (!control || control.hasAttribute("disabled")) continue;
		control.focus();
		if (document.activeElement === control) return;
	}
	if (fallback?.isConnected) {
		fallback.focus();
		if (document.activeElement === fallback) return;
	}
	// When cancelling the last monitor unmounts its section and detaches the
	// section heading fallback, land focus on the expanded Overview card or
	// header trigger rather than dropping it to `<body>`.
	const container =
		document.querySelector<HTMLElement>('[data-overview-card="expanded"]') ??
		document.querySelector<HTMLElement>("[data-run-panel-pane]") ??
		document.querySelector<HTMLElement>("[data-run-panel-trigger]");
	container?.focus();
};

export const useMonitorCancel = ({
	sessionId,
	writer,
}: {
	sessionId: string | null;
	writer: ScheduleWriter;
}) => {
	const { busy, stateFor, write } = useScheduleCancel(sessionId, writer);
	const [landing, setLanding] = useState<{
		sessionId: string | null;
		ids: string[];
		fallback: HTMLElement | null;
	} | null>(null);

	// A refused row (or the successor of a successful row) is the best retry
	// stop, but the next canonical read can still detach it. This hook lives
	// above that gate: check on each commit, and relinquish on any real move.
	const held = useRef<{
		node: Element;
		sessionId: string | null;
		fallback: HTMLElement | null;
	} | null>(null);
	useLayoutEffect(() => {
		const active = document.activeElement;
		const previous = held.current;
		if (
			previous &&
			(previous.sessionId !== sessionId || previous.node !== active)
		) {
			held.current = null;
			if (
				previous.sessionId === sessionId &&
				!previous.node.isConnected &&
				active === document.body
			) {
				focusFirstAvailable([], previous.fallback);
			}
		}
		if (!landing || landing.sessionId !== sessionId) return;
		setLanding(null);
		if (
			!active ||
			active === document.body ||
			active.hasAttribute("disabled")
		) {
			focusFirstAvailable(landing.ids, landing.fallback);
		}
		const node = document.activeElement;
		if (
			node &&
			landing.ids.includes(node.getAttribute("data-monitor-cancel") ?? "")
		) {
			held.current = { node, sessionId, fallback: landing.fallback };
		}
	});

	const request = (rows: readonly MonitorRow[]) => {
		const first = rows[0];
		if (!first) return;
		// Capture successors before the canonical re-read removes the target.
		const { ids, fallback } = focusSuccessors(first.id);
		void write(rows, (refusal) =>
			setLanding({
				sessionId,
				// A completed batch has no successor. A newly recycled handle
				// is not the retry control for the watch that was just cleared.
				ids: rows.length > 1 && refusal === null ? [] : [first.id, ...ids],
				fallback,
			}),
		);
	};
	return {
		section: { request: (row: MonitorRow) => request([row]), stateFor, busy },
		clearAll: request,
	};
};
