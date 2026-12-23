import { windowAttention } from "@shared/lib/window-attention";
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
 */
export function useWindowAttention(): void {
	useEffect(() => {
		const root = document.documentElement;
		const apply = (attended: boolean) => {
			if (attended) delete root.dataset.ambientMotion;
			else root.dataset.ambientMotion = "rest";
		};
		apply(windowAttention.attended());
		const offAttention = windowAttention.subscribe(apply);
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
