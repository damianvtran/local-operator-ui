/**
 * Is anybody working in this window?
 *
 * WHY IT EXISTS. With ~27 busy sessions the window burned about half a core and
 * the GPU process 15% of another, all day, with nobody at the machine: infinite
 * CSS animations produce a frame per display refresh for as long as the window is
 * on screen, and Chromium's own throttling never engages because a window left
 * open behind another app (or on an idle desk) is still "visible". The page
 * cannot tell either - `visibilityState` stays `"visible"` when the window is
 * hidden or minimised - so the window half of the answer comes from main
 * (`WindowChromeState.attended`).
 *
 * WHAT MAY DEPEND ON IT. Decorative motion, and the cadence of refreshes that only
 * polish what an event already delivered. Never a notification, an unread mark, an
 * approval or a session's status: those have to land while nobody is looking,
 * which is when they matter most.
 *
 * A focused window with no input for `INPUT_IDLE_MS` counts as unattended too: a
 * machine kept awake overnight with this app in front is the same empty chair.
 */

/** Long enough that someone reading a long answer is not mistaken for absent. */
export const INPUT_IDLE_MS = 5 * 60_000;

export type WindowAttention = {
	/** The current answer. Starts `true`: a window is attended until told otherwise. */
	attended: () => boolean;
	/** Called on every change of the answer, never on input alone. */
	subscribe: (listener: (attended: boolean) => void) => () => void;
	setWindowAttended: (attended: boolean) => void;
	noteInput: () => void;
	/**
	 * Start the idle watch; the returned function ends it. A window that never gets
	 * an input goes idle `idleMs` after this call.
	 *
	 * Explicit rather than part of construction because the instance below is made
	 * on import, by every module that only asks `attended()`: a timer armed there
	 * belongs to nobody, and it held each test process that imported one open for
	 * the full five minutes.
	 */
	watch: () => () => void;
};

export function createWindowAttention(
	idleMs: number = INPUT_IDLE_MS,
): WindowAttention {
	let windowAttended = true;
	let watching = false;
	let idle = false;
	let published = true;
	let lastInput = Date.now();
	let timer: ReturnType<typeof setTimeout> | null = null;
	const listeners = new Set<(attended: boolean) => void>();

	const publish = () => {
		const next = windowAttended && !idle;
		if (next === published) return;
		published = next;
		for (const listener of listeners) listener(next);
	};
	/* One timer re-armed for the remainder, not one per input event: pointer moves
	 * arrive at the display's rate and only have to write a timestamp. */
	const watchIdle = (delay: number) => {
		timer = setTimeout(() => {
			timer = null;
			const remaining = lastInput + idleMs - Date.now();
			if (remaining > 0) return watchIdle(remaining);
			idle = true;
			publish();
		}, delay);
	};
	const stopTimer = () => {
		if (timer !== null) clearTimeout(timer);
		timer = null;
	};
	const noteInput = () => {
		lastInput = Date.now();
		idle = false;
		if (timer === null && watching && windowAttended) watchIdle(idleMs);
		publish();
	};

	return {
		attended: () => published,
		subscribe(listener) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		setWindowAttended(next) {
			if (next === windowAttended) return;
			windowAttended = next;
			if (next) return noteInput();
			stopTimer();
			publish();
		},
		noteInput,
		watch() {
			watching = true;
			noteInput();
			return () => {
				watching = false;
				stopTimer();
				// Nobody reports the window from here on, so the last report must not
				// outlive its reporter: back to "attended until told otherwise".
				windowAttended = true;
				idle = false;
				publish();
			};
		},
	};
}

/** This window's answer. `useWindowAttention` feeds it. */
export const windowAttention = createWindowAttention();
