/**
 * Centralized UI / reading font-family contract.
 *
 * Pure data and sanitizers with zero DOM or React imports so Node/esbuild
 * bundles (including mini-view contract tests and settings tooling) can import
 * the allowlist directly.
 *
 * `--font-sans` defaults to the OS UI stack (`"system"`) so cold startup
 * decodes zero bundled sans webfonts. The five curated faces ship locally as
 * SIL OFL 1.1 variable WOFF2 subsets in `src/renderer/src/assets/fonts/`.
 * `--font-mono` (`"Geist Mono"`) remains machine voice and is unaffected.
 */

export const FONT_FAMILY_IDS = [
	"system",
	"inter",
	"geist",
	"ibm-plex-sans",
	"atkinson-hyperlegible-next",
	"literata",
] as const;

export type FontFamilyId = (typeof FONT_FAMILY_IDS)[number];

export const DEFAULT_FONT_FAMILY: FontFamilyId = "system";

/** Default OS sans stack kept literal inside `@theme` in `styles/index.css`. */
export const SYSTEM_FONT_STACK =
	'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';

export type FontFamilyDescriptionKey =
	| "ui.settings.appearance.font_family.system_description"
	| "ui.settings.appearance.font_family.inter_description"
	| "ui.settings.appearance.font_family.geist_description"
	| "ui.settings.appearance.font_family.ibm_plex_sans_description"
	| "ui.settings.appearance.font_family.atkinson_hyperlegible_next_description"
	| "ui.settings.appearance.font_family.literata_description";

export type FontFamilyOption = {
	readonly id: FontFamilyId;
	/** Registered `@font-face` family name, or `null` for the OS default stack. */
	readonly familyName: string | null;
	/** Proper typeface name (untranslated), or `null` when localized (`system`). */
	readonly label: string | null;
	/** i18n key for the short descriptor line under the font name. */
	readonly descriptionKey: FontFamilyDescriptionKey;
	/** Full CSS `font-family` stack (bounded <= 120 chars for supplement IPC). */
	readonly stack: string;
	readonly category: "sans" | "serif";
};

/**
 * Ordered picker options. Presentation order is intentional:
 * System (default) first, then four ergonomic screen sans faces, then the
 * dedicated reading serif.
 */
export const FONT_FAMILIES: readonly FontFamilyOption[] = [
	{
		id: "system",
		familyName: null,
		label: null,
		descriptionKey: "ui.settings.appearance.font_family.system_description",
		stack: SYSTEM_FONT_STACK,
		category: "sans",
	},
	{
		id: "inter",
		familyName: "Inter Variable",
		label: "Inter", // i18n: ignore proper typeface name
		descriptionKey: "ui.settings.appearance.font_family.inter_description",
		stack: `"Inter Variable", ${SYSTEM_FONT_STACK}`,
		category: "sans",
	},
	{
		id: "geist",
		familyName: "Geist Variable",
		label: "Geist", // i18n: ignore proper typeface name
		descriptionKey: "ui.settings.appearance.font_family.geist_description",
		stack: `"Geist Variable", ${SYSTEM_FONT_STACK}`,
		category: "sans",
	},
	{
		id: "ibm-plex-sans",
		familyName: "IBM Plex Sans Variable",
		label: "IBM Plex Sans", // i18n: ignore proper typeface name
		descriptionKey:
			"ui.settings.appearance.font_family.ibm_plex_sans_description",
		stack: `"IBM Plex Sans Variable", ${SYSTEM_FONT_STACK}`,
		category: "sans",
	},
	{
		id: "atkinson-hyperlegible-next",
		familyName: "Atkinson Hyperlegible Next Variable",
		label: "Atkinson Hyperlegible Next", // i18n: ignore proper typeface name
		descriptionKey:
			"ui.settings.appearance.font_family.atkinson_hyperlegible_next_description",
		stack: `"Atkinson Hyperlegible Next Variable", ${SYSTEM_FONT_STACK}`,
		category: "sans",
	},
	{
		id: "literata",
		familyName: "Literata Variable",
		label: "Literata", // i18n: ignore proper typeface name
		descriptionKey: "ui.settings.appearance.font_family.literata_description",
		stack:
			'"Literata Variable", Georgia, "Times New Roman", system-ui, -apple-system, "Segoe UI", Roboto, serif',
		category: "serif",
	},
] as const;

const FONT_FAMILY_ID_SET: ReadonlySet<string> = new Set(FONT_FAMILY_IDS);

const FONT_FAMILY_BY_ID: ReadonlyMap<FontFamilyId, FontFamilyOption> = new Map(
	FONT_FAMILIES.map((option) => [option.id, option]),
);

/**
 * Type guard against the closed allowlist of font-family ids.
 * Uses a `Set` so prototype keys such as `__proto__` and `constructor` return false.
 */
export function isFontFamilyId(value: unknown): value is FontFamilyId {
	return typeof value === "string" && FONT_FAMILY_ID_SET.has(value);
}

/**
 * Validate an arbitrary persisted or user-supplied font-family id, falling back
 * to `DEFAULT_FONT_FAMILY` (`"system"`) for unknown or malformed inputs.
 */
export function sanitizeFontFamily(value: unknown): FontFamilyId {
	return isFontFamilyId(value) ? value : DEFAULT_FONT_FAMILY;
}

/** Look up the metadata record for a validated font-family id. */
export function fontFamilyOption(id: FontFamilyId): FontFamilyOption {
	return (
		FONT_FAMILY_BY_ID.get(sanitizeFontFamily(id)) ??
		(FONT_FAMILY_BY_ID.get(DEFAULT_FONT_FAMILY) as FontFamilyOption)
	);
}

/** Resolve the full CSS `font-family` stack for a font-family id. */
export function fontFamilyStack(id: FontFamilyId): string {
	return fontFamilyOption(id).stack;
}
