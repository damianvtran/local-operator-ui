import { windowAttention } from "@shared/lib/window-attention";
import { focusManager } from "@tanstack/react-query";
import { useEffect } from "react";

const INPUT_EVENTS = [
	"pointermove",
	"pointerdown",
	"wheel",
	"keydown",
] as const;

/**
 * Feed `windowAttention` and publish it to CSS as `data-ambient-motion="rest"` on
 * `<html>`, which pauses every infinite animation through one token
 * (`--lo-ambient-play` in `styles/index.css`). Mounted once, by the app shell. An
 * attribute rather than state, so gaining or losing focus renders nothing.
 *
 * A RETURN TO THE WINDOW IS A FOCUS FOR REACT QUERY. TanStack's `focusManager`
 * listens only to `visibilitychange`, and Electron keeps `visibilityState` at
 * `"visible"` for a window that is unfocused, hidden or minimised (see
 * `window-attention.ts`) - so `refetchOnWindowFocus`, which the app's defaults and
 * dozens of queries rely on, never fired when the operator switched back. A
 * window left in the background came back showing whatever it held when it lost
 * focus. `focusManager.onFocus()` runs the pass a browser focus event would:
 * every active query that is stale, or that opted into `"always"` (such as a
 * capabilities read whose last poll failed), refetches, while the interval polls
 * that keep statuses, unread counts and approvals live are left alone. We never
 * set the manager unfocused on the way out, for that same reason: pausing those
 * polls while the window is away is the staleness this is here to prevent.
 */
export function useWindowAttention(): void {
	useEffect(() => {
		const root = document.documentElement;
		const apply = (attended: boolean) => {
			if (attended) delete root.dataset.ambientMotion;
			else root.dataset.ambientMotion = "rest";
		};
		apply(windowAttention.attended());
		const offAttention = windowAttention.subscribe((attended) => {
			apply(attended);
			if (!attended) return;
			// Usually `isFocused()` already reads true because Electron reports the
			// page visible; the `setFocused` arm covers a platform that does hide
			// the page while the window is away, so the pass is not dropped there.
			if (focusManager.isFocused()) focusManager.onFocus();
			else focusManager.setFocused(true);
		});
		const offState = window.api?.windowChrome?.onState((state) =>
			windowAttention.setWindowAttended(state.attended),
		);
		const options = { capture: true, passive: true } as const;
		for (const type of INPUT_EVENTS)
			window.addEventListener(type, windowAttention.noteInput, options);
		const stopWatch = windowAttention.watch();
		return () => {
			stopWatch();
			offAttention();
			offState?.();
			for (const type of INPUT_EVENTS)
				window.removeEventListener(type, windowAttention.noteInput, options);
			delete root.dataset.ambientMotion;
		};
	}, []);
}
