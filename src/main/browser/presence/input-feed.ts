import type { HumanArbiter, HumanMouseEvent } from "./arbiter";

/**
 * The arbiter's feed from a tab's native input events, as a pure mapping so the
 * rules below are tested without a window (`browser-presence-arbiter.test.mjs`).
 *
 * TWO ELECTRON EVENTS, because neither sees everything. Measured on Electron
 * 45.1.0 with a bare hidden window (agent review round 1, M3 and m3):
 *
 * - `before-mouse-event` reports button edges, moves and the pointer leaving,
 *   and NEVER the wheel. It is where a person's press and release are read.
 * - `input-event` reports every input the view receives, the wheel and the
 *   scroll gestures included. It is read for those alone; the buttons stay on
 *   the first event so nothing is counted twice.
 *
 * Both also fire for the host's own CDP input, so the caller passes `synthetic`
 * (`CdpPool.isDispatchingInput`) exactly as the engagement gesture does. The
 * agent's `scroll` verb is not input at all (it runs a fixed page expression),
 * so it reaches neither event and is never reported as a person's scrolling.
 *
 * WHICH EVENTS SAY WHETHER THE LEFT BUTTON IS HELD, measured the same way,
 * because the answer is narrower than Electron's types suggest:
 *
 * - A MOUSE event (down, up, move) carries NO `modifiers` at all - its keys
 *   are type, clickCount, movementX/Y, button, globalX/Y, x, y, and a move
 *   injected with `leftButtonDown` set still reports none. So a move cannot
 *   show that a button has been released, and is never read as if it did.
 * - A `mouseWheel` carries the list, with the flag spelled `leftbuttondown`
 *   (lower case; the DOM `wheel` event's `buttons` agrees with it). It is the
 *   one event that can clear a hold whose release was lost.
 * - A scroll GESTURE carries an EMPTY list even when the wheel that produced
 *   it had the flag set, so its list means nothing and is not read.
 *
 * WHAT IS READ FROM AN EVENT: its type, which button, and whether the left
 * button is held. Never a coordinate, a delta or a key.
 */

/** The slice of Electron's `MouseInputEvent` / `InputEvent` read here. */
export interface NativeInput {
	type: string;
	button?: string;
	modifiers?: readonly string[];
}

const LEFT_HELD = "leftbuttondown";

/**
 * Whether the event's own modifiers report the left button down.
 *
 * An event with NO modifier list says nothing either way and is read as "still
 * held": clearing a real drag on missing data would let the agent act under a
 * person's hand, which is the wrong direction to be wrong in. Compared without
 * regard to case because Electron's types spell the flag `leftButtonDown` and
 * its events spell it `leftbuttondown`.
 */
function primaryHeld(input: NativeInput): boolean {
	if (!Array.isArray(input.modifiers)) return true;
	return input.modifiers.some(
		(modifier) => String(modifier).toLowerCase() === LEFT_HELD,
	);
}

function mouseEventOf(input: NativeInput): HumanMouseEvent | null {
	switch (input.type) {
		case "mouseDown":
			return input.button === "left" || input.button === undefined
				? "primaryDown"
				: "otherDown";
		case "mouseUp":
			return input.button === "left" || input.button === undefined
				? "primaryUp"
				: "move";
		case "mouseLeave":
			return "mouseLeave";
		case "mouseMove":
		case "mouseEnter":
		case "contextMenu":
			return "move";
		default:
			return null;
	}
}

/** One `before-mouse-event` on a tab's page. */
export function feedMouseEvent(
	arbiter: HumanArbiter,
	tabId: number,
	input: NativeInput,
	synthetic: boolean,
): void {
	const type = mouseEventOf(input);
	if (type) arbiter.mouse(tabId, type, synthetic, primaryHeld(input));
}

/** A trackpad's or a wheel's scroll gesture. `gestureScrollEnd` is left out -
 * it ends a scroll, it is not one. */
const SCROLL_GESTURES: ReadonlySet<string> = new Set([
	"gestureScrollBegin",
	"gestureScrollUpdate",
]);

/** One `input-event` on a tab's page. Only scrolling is read from it. */
export function feedInputEvent(
	arbiter: HumanArbiter,
	tabId: number,
	input: NativeInput,
	synthetic: boolean,
): void {
	if (input.type === "mouseWheel")
		arbiter.mouse(tabId, "mouseWheel", synthetic, primaryHeld(input));
	// A gesture's modifier list is always empty (see above): it says THAT the
	// person scrolled, and nothing about the button.
	else if (SCROLL_GESTURES.has(input.type))
		arbiter.mouse(tabId, "mouseWheel", synthetic, true);
}
