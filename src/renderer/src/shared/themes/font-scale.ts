/**
 * Centralized global font-scale contract.
 *
 * Every semantic `--text-*` token in `styles/index.css` multiplies its rem base
 * by `var(--lo-font-scale, 1)`, while spacing (`--spacing`) and layout geometry
 * stay fixed. Writing both the custom property (`--lo-font-scale`) and the
 * attribute (`data-font-scale`) lets CSS cascade proportionally while non-CSS
 * surfaces (xterm.js, transcript DOM windowing, supplements) observe
 * `data-font-scale` via targeted MutationObserver attribute filters without
 * observing noisy `style` mutations.
 */

export const DEFAULT_FONT_SCALE = 1;
export const MIN_FONT_SCALE = 0.85;
export const MAX_FONT_SCALE = 1.35;
export const FONT_SCALE_STEP = 0.05;

/**
 * Clamp and snap an arbitrary persisted or user-supplied scale factor to the
 * supported `[0.85, 1.35]` range in `0.05` steps. Non-finite or non-numeric
 * inputs return `DEFAULT_FONT_SCALE` (`1`).
 */
export function sanitizeFontScale(value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value)) {
		return DEFAULT_FONT_SCALE;
	}
	const clamped = Math.min(MAX_FONT_SCALE, Math.max(MIN_FONT_SCALE, value));
	return Number((Math.round(clamped * 20) / 20).toFixed(2));
}

/**
 * Publish the active font scale onto the root document element.
 *
 * Writes `--lo-font-scale` for CSS `calc()` tokens and `data-font-scale` for
 * MutationObserver subscribers that intentionally avoid observing `style`.
 */
export function applyFontScaleToDocument(
	scale: number,
	root: HTMLElement | null = typeof document !== "undefined"
		? document.documentElement
		: null,
): number {
	const safe = sanitizeFontScale(scale);
	if (root) {
		const serialized = String(safe);
		root.style.setProperty("--lo-font-scale", serialized);
		root.dataset.fontScale = serialized;
	}
	return safe;
}

/**
 * Read the active font scale published on the document element, falling back
 * to `DEFAULT_FONT_SCALE` when unset or unparseable.
 */
export function readFontScaleFromDocument(
	root: HTMLElement | null = typeof document !== "undefined"
		? document.documentElement
		: null,
): number {
	if (!root) return DEFAULT_FONT_SCALE;
	const attr = root.dataset?.fontScale?.trim();
	if (attr) {
		return sanitizeFontScale(Number(attr));
	}
	const inlineVal = root.style?.getPropertyValue?.("--lo-font-scale")?.trim();
	if (inlineVal) {
		return sanitizeFontScale(Number(inlineVal));
	}
	if (typeof getComputedStyle === "function") {
		const computed = getComputedStyle(root)
			.getPropertyValue("--lo-font-scale")
			.trim();
		if (computed) {
			return sanitizeFontScale(Number(computed));
		}
	}
	return DEFAULT_FONT_SCALE;
}
