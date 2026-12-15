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

/**
 * Wait for a bundled variable font face to finish loading before async SVG
 * renderers (Mermaid, Pele) measure glyph boxes on first switch.
 *
 * No-op for `"system"` (OS stack) and in headless/jsdom environments where
 * `document.fonts` is unavailable.
 */
export async function ensureFontFamilyLoaded(
	fontFamily: FontFamilyId,
): Promise<void> {
	const safe = sanitizeFontFamily(fontFamily);
	const familyName = fontFamilyOption(safe).familyName;
	if (!familyName || typeof document === "undefined" || !document.fonts) {
		return;
	}
	await document.fonts
		.load?.(`400 1em "${familyName}"`)
		?.catch(() => undefined);
	await document.fonts.ready?.catch(() => undefined);
}
