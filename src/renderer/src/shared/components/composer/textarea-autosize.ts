/**
 * Pure DOM helpers for composer textarea height measurement and async webfont
 * decode re-measurement (`MessageInput`).
 *
 * Extracted so `scripts/font-family.test.mjs` can exercise the real autosize
 * and gated-placeholder refit logic directly in jsdom without bootstrapping
 * the full 13k-line composer tree.
 */

export type DocumentFontsEventSource = {
	addEventListener?: (type: string, listener: () => void) => void;
	removeEventListener?: (type: string, listener: () => void) => void;
};

/**
 * Collapse and re-measure an editable composer textarea to its exact laid-out
 * content height.
 */
export function measureTextareaAutosize(el: HTMLTextAreaElement): void {
	el.style.height = "auto";
	el.style.height = `${el.scrollHeight}px`;
}

/**
 * Fit a host-gated read-only empty composer box to its wrapped placeholder.
 *
 * `scrollHeight` is an integer while laid-out content may carry a fractional
 * pixel; hiding overflow when within 1px of `clientHeight` prevents a spurious
 * scrollbar thumb while still letting a box at `max-h` scroll.
 */
export function fitGatedBox(el: HTMLTextAreaElement): void {
	el.style.height = "auto";
	el.style.height = `${Math.ceil(el.scrollHeight)}px`;
	el.style.overflowY = el.scrollHeight <= el.clientHeight + 1 ? "hidden" : "";
}

/**
 * Cache key for the host-gated empty placeholder fit.
 *
 * Includes `fontFamily` and `fontScale` alongside the placeholder copy so
 * switching typefaces or scaling typography re-fits wrapped gate sentences
 * even when the placeholder string itself is unchanged.
 */
export function gatedPlaceholderFitKey(
	placeholder: string,
	fontFamily: string,
	fontScale: number,
): string {
	return `${fontFamily}\0${fontScale}\0${placeholder}`;
}

/**
 * Synchronize a host-gated empty composer textarea's height with its current
 * placeholder, font family, and font scale. Returns `true` when `fitGatedBox`
 * ran.
 */
export function syncGatedPlaceholderFit(
	el: HTMLTextAreaElement | null,
	gatedEmpty: boolean,
	fontFamily: string,
	fontScale: number,
	fittedKeyRef: { current: string | null },
): boolean {
	if (!el || !gatedEmpty) {
		if (el && fittedKeyRef.current !== null) el.style.overflowY = "";
		fittedKeyRef.current = null;
		return false;
	}
	const fitKey = gatedPlaceholderFitKey(el.placeholder, fontFamily, fontScale);
	if (fittedKeyRef.current === fitKey) return false;
	fittedKeyRef.current = fitKey;
	fitGatedBox(el);
	return true;
}

/**
 * Subscribe to `document.fonts` `loadingdone` so async WOFF2 decodes re-measure
 * a textarea whose initial pass ran under fallback OS glyph metrics.
 *
 * Returns an idempotent cleanup function that removes the listener.
 */
export function attachTextareaFontLoadRefit(options: {
	getTextarea: () => HTMLTextAreaElement | null;
	shouldMeasure: () => boolean;
	measure: (el: HTMLTextAreaElement) => void;
	fonts?: DocumentFontsEventSource | null;
}): () => void {
	const fonts =
		options.fonts !== undefined
			? options.fonts
			: typeof document !== "undefined"
				? document.fonts
				: null;
	if (!fonts?.addEventListener) return () => {};

	let detached = false;
	const handleFontsLoaded = () => {
		if (detached || !options.shouldMeasure()) return;
		const el = options.getTextarea();
		if (!el) return;
		options.measure(el);
	};

	fonts.addEventListener("loadingdone", handleFontsLoaded);
	return () => {
		if (detached) return;
		detached = true;
		fonts.removeEventListener?.("loadingdone", handleFontsLoaded);
	};
}
