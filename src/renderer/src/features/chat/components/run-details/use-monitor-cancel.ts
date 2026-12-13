import { useLayoutEffect, useState } from "react";
import type { MonitorRow } from "./run-detail-model";
import type { MonitorControls } from "./use-monitor-controls";
import {
	type ScheduleCancelState,
	useScheduleCancel,
} from "./use-schedule-cancel";

export type MonitorCancelSection = {
	request: (row: MonitorRow) => void;
	stateFor: (row: MonitorRow) => ScheduleCancelState | undefined;
	busy: boolean;
};

const monitorKey = (row: MonitorRow) => `${row.id}:${row.createdAt ?? "?"}`;

const cancelControl = (id: string): HTMLElement | null =>
	document.querySelector<HTMLElement>(`[data-monitor-cancel="${id}"]`);

/**
 * The focus chain after `id`'s control (U1): every later Cancel in the same
 * section, in document order, and that section's fallback heading. Scoped to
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
			scope.querySelector<HTMLElement>("[data-monitor-focus-fallback]") ??
			document.querySelector<HTMLElement>('[data-overview-card="expanded"]') ??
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
	controls,
}: {
	sessionId: string | null;
	controls: MonitorControls;
}) => {
	const { busy, stateFor, write } = useScheduleCancel(
		sessionId,
		controls,
		monitorKey,
	);
	const [landing, setLanding] = useState<{
		sessionId: string | null;
		ids: string[];
		fallback: HTMLElement | null;
	} | null>(null);

	// Wait for the committed receipt: the pressed control may now be disabled
	// or gone. Never take focus back from a user who moved during the write.
	useLayoutEffect(() => {
		if (!landing || landing.sessionId !== sessionId) return;
		setLanding(null);
		const active = document.activeElement;
		if (
			!active ||
			active === document.body ||
			active.hasAttribute("disabled")
		) {
			focusFirstAvailable(landing.ids, landing.fallback);
		}
	}, [landing, sessionId]);

	const request = (rows: readonly MonitorRow[]) => {
		const first = rows[0];
		if (!first) return;
		// Capture successors before the canonical re-read removes the target.
		const { ids, fallback } = focusSuccessors(first.id);
		void write(rows, () =>
			setLanding({ sessionId, ids: [first.id, ...ids], fallback }),
		);
	};
	return {
		section: { request: (row: MonitorRow) => request([row]), stateFor, busy },
		clearAll: request,
	};
};
