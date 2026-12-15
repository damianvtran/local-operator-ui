/**
 * Renderer document-binding layer for the global UI/reading font family.
 *
 * Writes both `--font-sans` (consumed by `body`, MUI `typography.fontFamily`,
 * Tailwind `font-sans`, inline charts, diagrams, and supplements) and
 * `data-font-family` on `document.documentElement` so MutationObserver
 * subscribers can react to font changes without observing noisy `style` writes.
 */

import {
	DEFAULT_FONT_FAMILY,
	FONT_FAMILIES,
	FONT_FAMILY_IDS,
	type FontFamilyDescriptionKey,
	type FontFamilyId,
	type FontFamilyOption,
	SYSTEM_FONT_STACK,
	fontFamilyOption,
	fontFamilyStack,
	isFontFamilyId,
	sanitizeFontFamily,
} from "../../../../shared/font-family";

export {
	DEFAULT_FONT_FAMILY,
	FONT_FAMILIES,
	FONT_FAMILY_IDS,
	SYSTEM_FONT_STACK,
	fontFamilyOption,
	fontFamilyStack,
	isFontFamilyId,
	sanitizeFontFamily,
};
export type { FontFamilyDescriptionKey, FontFamilyId, FontFamilyOption };

/**
 * Publish the active UI/reading font family onto the root document element.
 *
 * Sets `--font-sans` to the allowlisted CSS stack and records the canonical id
 * on `data-font-family` for targeted MutationObserver subscribers.
 */
export function applyFontFamilyToDocument(
	fontFamily: FontFamilyId,
	root: HTMLElement | null = typeof document !== "undefined"
		? document.documentElement
		: null,
): FontFamilyId {
	const safe = sanitizeFontFamily(fontFamily);
	if (root) {
		root.style.setProperty("--font-sans", fontFamilyStack(safe));
		root.dataset.fontFamily = safe;
	}
	return safe;
}

/**
 * Read the active font-family id published on the document element, falling
 * back to `DEFAULT_FONT_FAMILY` (`"system"`) when unset or invalid.
 */
export function readFontFamilyFromDocument(
	root: HTMLElement | null = typeof document !== "undefined"
		? document.documentElement
		: null,
): FontFamilyId {
	if (!root) return DEFAULT_FONT_FAMILY;
	return sanitizeFontFamily(root.dataset?.fontFamily?.trim());
}

const MAX_FONT_SAMPLE_CODE_POINTS = 2048;

/**
 * Deduplicate `sampleText` into a compact set of unique code points for
 * `FontFaceSet.load(font, text)`.
 *
 * Returns `undefined` when absent or whitespace-only so callers omit the second
 * argument (letting the browser apply its spec default `" "`) rather than
 * passing `""`, which matches zero `@font-face` unicode ranges.
 */
function compactFontSampleText(sampleText?: string): string | undefined {
	if (!sampleText) return undefined;
	const trimmed = sampleText.trim();
	if (trimmed.length === 0) return undefined;
	const seen = new Set<string>();
	let compact = "";
	for (const char of trimmed) {
		if (seen.has(char)) continue;
		seen.add(char);
		compact += char;
		if (seen.size >= MAX_FONT_SAMPLE_CODE_POINTS) break;
	}
	return compact;
}

/**
 * Wait for a bundled variable font face to finish loading before async SVG
 * renderers (Mermaid, Pele) measure glyph boxes on first switch.
 *
 * When `sampleText` is supplied, its deduplicated code points are forwarded to
 * `document.fonts.load(font, text)` so non-Latin subsets (Cyrillic, Vietnamese,
 * Latin-Ext, etc.) present in a diagram preload before SVG measurement instead
 * of loading only the default `latin` (`U+0020`) range.
 *
 * No-op for `"system"` (OS stack) and in headless/jsdom environments where
 * `document.fonts` is unavailable.
 */
export async function ensureFontFamilyLoaded(
	fontFamily: FontFamilyId,
	sampleText?: string,
): Promise<void> {
	const safe = sanitizeFontFamily(fontFamily);
	const familyName = fontFamilyOption(safe).familyName;
	if (!familyName || typeof document === "undefined" || !document.fonts) {
		return;
	}
	const fontSpec = `400 1em "${familyName}"`; // i18n: ignore CSS FontFaceSet.load shorthand spec
	const sample = compactFontSampleText(sampleText);
	const loadPromise = sample
		? document.fonts.load?.(fontSpec, sample)
		: document.fonts.load?.(fontSpec);
	await loadPromise?.catch(() => undefined);
	await document.fonts.ready?.catch(() => undefined);
}
