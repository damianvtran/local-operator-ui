import {
	resolveActiveRightCanvasTab,
	useCanvasStore,
} from "@shared/store/canvas-store";
import {
	CONSOLE_BLIP_PULSE_MS,
	type ConsoleUnseenMark,
	consoleBlipPulsing,
	useUiPreferencesStore,
} from "@shared/store/ui-preferences-store";
import {
	type KeyboardEvent,
	type PointerEvent,
	useEffect,
	useRef,
	useState,
} from "react";
import {
	type ConsoleSurface,
	readConsoleSnapshot,
} from "../model/console-surfaces";

/**
 * The blip: a surface finished something while the user was not looking at it.
 *
 * Design: `docs/design/ui-console-tab.md` 12.1 (the ladder: a process exit, and an
 * OSC 133 command mark), 12.2 (what the mark is and when it clears),
 * 12.4 ("`console-state` exposes the attention
 * mark as data, so an e2e cell asserts the blip while notifications are off").
 *
 * WHY THIS IS AT THE APP'S ROOT AND NOT IN THE PANE. A completion that arrives
 * while the pane is closed is the whole point of R14, and the pane is unmounted
 * then. So the watcher lives where the window lives, reads the projection main
 * publishes, and writes ONE thing: the marks the header and the pane's rows paint.
 *
 * WHY IT READS A LISTING RATHER THAN SUBSCRIBING TO EVENTS. Main's push says "the
 * state changed"; the state IS the projection, and the two facts a completion is
 * made of are both in it — `running`/`exit_code` for a process exit, and
 * `last_mark` for a command the shell marked. A second event channel carrying the
 * same facts in a different shape is the drift this avoids; the push carries no
 * payload for exactly that reason.
 *
 * THE DIFF IS WHAT MAKES IT A COMPLETION, and the fields chosen for the
 * comparison matter. `last_activity` moves on every byte the program prints, so it
 * cannot be the signal — treating it as one would light the blip on every line of
 * a build log. What counts is a transition to not-running, or a NEW `D` mark (the
 * shell's "a command finished, with this status"): the two rungs of the design's
 * ladder, and nothing else.
 *
 * THE FIRST SIGHTING IS NOT A COMPLETION. The watcher seeds its table from the
 * first read, so a surface this app has just learned about — including every
 * surface restored from history at launch, which ended before this process
 * existed — starts unmarked. A blip is news, and the app has no claim on news it
 * was not there for.
 */
export const useConsoleAttention = (): void => {
	useEffect(() => {
		const api = window.api?.console;
		if (!api) return;
		let alive = true;
		const seen = new Map<string, Reading>();
		const read = async () => {
			// Sample visibility with the request. Closing a focused console before
			// its reply comes back must not make the exit just seen unread again.
			const preferences = useUiPreferencesStore.getState();
			const conversations = useCanvasStore.getState().conversations;
			const focused = preferences.isRightCanvasOpen && document.hasFocus();
			let state: unknown;
			try {
				state = await api.state();
			} catch {
				// No console in this run (the kill switch, or node-pty missing): there is
				// nothing to watch, and the pane is where that is said.
				return;
			}
			if (!alive) return;
			const snapshot = readConsoleSnapshot(state);
			// Only the unfiltered, available registry is authoritative for removal.
			// A missing/malformed listing or a transient outage isn't an empty one.
			if (
				!snapshot.available ||
				!state ||
				typeof state !== "object" ||
				!("surfaces" in state) ||
				!Array.isArray(state.surfaces) ||
				state.surfaces.length !== snapshot.surfaces.length ||
				snapshot.surfaces.some((row) => !row.sessionId)
			)
				return;
			const present = new Map(
				snapshot.surfaces.map((row) => [row.surface, row.sessionId]),
			);
			const { consoleUnseen, clearConsoleUnseen, markConsoleUnseen } =
				useUiPreferencesStore.getState();
			const stale = consoleUnseen.filter(
				(mark) => present.get(mark.surface) !== mark.sessionId,
			);
			if (stale.length) clearConsoleUnseen(stale.map((mark) => mark.surface));
			for (const [id, reading] of seen) {
				if (present.get(id) !== reading.owner) seen.delete(id);
			}
			// A coalesced read can include both command marks and exits. Register
			// the newest last, even if an older shell has since printed its prompt.
			for (const surface of snapshot.surfaces.sort(
				(a, b) => a.completionOrder - b.completionOrder,
			)) {
				const previous = seen.get(surface.surface);
				const next: Reading = {
					running: surface.running,
					owner: surface.sessionId,
					mark: markKey(surface),
				};
				seen.set(surface.surface, next);
				if (!previous) continue;
				if (!completed(previous, next)) continue;
				// The clearing rule, applied at the moment of the completion rather than
				// later: if the pane is displayed on THIS surface and the window is
				// focused, the user is looking at it and there is nothing to mark (§12.2).
				//
				// "DISPLAYED" IS MAIN'S OWN RECORD, not the stored lens: the lens may be
				// null while the pane is showing the fallback surface, and comparing
				// against null marked a completion the user was staring at — the mark the
				// operator then found on a dead console. `displayed_surface` is written by
				// the same `showSurface` call that puts the mirror on screen.
				const boundConversation = preferences.rightSlotKey ?? surface.sessionId;
				const looking =
					focused &&
					snapshot.displayedSurface === surface.surface &&
					resolveActiveRightCanvasTab(conversations[boundConversation])
						?.kind === "console";
				if (!looking) markConsoleUnseen(surface.sessionId, surface.surface);
			}
		};

		// Read on the leading edge, not after a debounce during which the user
		// may already have switched away. Serialize replies and coalesce pushes
		// while one is in flight, so an older listing cannot resurrect a mark.
		let reading = false;
		let dirty = false;
		const schedule = async () => {
			if (reading) {
				dirty = true;
				return;
			}
			reading = true;
			do {
				dirty = false;
				await read();
			} while (alive && dirty);
			reading = false;
		};
		const offState = api.onStateChanged?.(schedule);
		const offExit = api.onExit?.(schedule);
		void schedule();

		return () => {
			alive = false;
			offState?.();
			offExit?.();
		};
	}, []);
};

/** The completion-relevant reading of one surface. */
interface Reading {
	running: boolean;
	owner: string;
	/** The shell's own last completion mark, as an identity rather than as a value:
	 * two commands with the same exit status are two marks, distinguished by the
	 * byte offset the host records them at. */
	mark: string;
}

const markKey = (surface: ConsoleSurface): string => {
	const last = surface.lastMark;
	if (last?.kind !== "command-finished") return "";
	return `${last.kind}:${last.offset ?? ""}`;
};

/**
 * Whether a set of blip marks is still fresh enough to pulse.
 *
 * A HOOK RATHER THAN A CALL TO `consoleBlipPulsing`, because the answer changes
 * with the clock and nothing else re-renders when it does: a mark is painted as a
 * pulse in the accent and has to SETTLE into the resting dot on its own (§12.2's
 * two states), or a user who leaves the window open watches a completion pulse
 * until the next unrelated commit. The timeout is armed for the moment the newest
 * mark ages out, which is the only instant the answer can change.
 */
export const useConsoleBlipPulse = (
	marks: readonly ConsoleUnseenMark[],
): boolean => {
	const [pulsing, setPulsing] = useState(() => consoleBlipPulsing(marks));
	useEffect(() => {
		const now = Date.now();
		setPulsing(consoleBlipPulsing(marks, now));
		const newest = marks.reduce((latest, mark) => Math.max(latest, mark.at), 0);
		if (newest === 0) return;
		const remaining = newest + CONSOLE_BLIP_PULSE_MS - now;
		if (remaining <= 0) return;
		const timer = setTimeout(() => setPulsing(false), remaining);
		return () => clearTimeout(timer);
	}, [marks]);
	return pulsing;
};

/** A result can expire while the button is held. Keep only the intent, not
 * the rows: the store resolves surviving results at activation. Keyboard and
 * assistive clicks (detail 0) must not inherit an abandoned pointer press. */
export const useConsoleResultPress = (owner: string, unread: boolean) => {
	const press = useRef<{
		owner: string;
		unread: boolean;
		pointer: boolean;
	} | null>(null);
	const cancel = () => {
		press.current = null;
	};
	return {
		handlers: {
			onPointerDown: (event: PointerEvent<HTMLButtonElement>) => {
				if (event.button === 0)
					press.current = { owner, unread, pointer: true };
			},
			onPointerCancel: cancel,
			onKeyDownCapture: (event: KeyboardEvent<HTMLButtonElement>) => {
				if (!event.repeat && (event.key === " " || event.key === "Enter"))
					press.current = { owner, unread, pointer: false };
			},
			onBlur: () => {
				if (!press.current?.pointer) cancel();
			},
		},
		activate: (detail: number, open: (result: boolean) => void) => {
			const pointer = detail > 0;
			const held = press.current?.pointer === pointer ? press.current : null;
			cancel();
			// A reused button must not dispatch the old gesture into a new owner.
			if (held && held.owner !== owner) return;
			open(unread || !!held?.unread);
		},
	};
};

/** Whether the step from one reading to the next is a completion. */
const completed = (previous: Reading, next: Reading): boolean => {
	if (previous.running && !next.running) return true;
	return next.mark !== "" && next.mark !== previous.mark;
};
