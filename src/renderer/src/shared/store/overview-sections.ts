/**
 * Pure Overview card section identifiers, defaults, and persistence sanitizer.
 *
 * Kept zero-dependency (no store, theme, or React imports) so layout helpers
 * like `overview-card-layout.ts` and lightweight Node test harnesses can import
 * section constants without pulling `ui-preferences-store.ts` -> `@shared/themes`
 * -> `@mui/material/styles`.
 */

/**
 * Configurable sections inside the top-right Overview card.
 *
 * Sparse user overrides are persisted in `overviewCardSections`: absent keys
 * fall back to `defaultOverviewSectionEnabled(id)` (all sections enabled by
 * default except `"todos"`, which stays hidden until opted in). Only values
 * that differ from the section's default are stored.
 */
export type OverviewSectionId =
	| "quickLinks"
	| "projects"
	| "asks"
	| "goals"
	| "loop"
	| "todos"
	| "subagents"
	| "prs"
	| "jobs"
	| "monitors"
	| "wakes"
	| "files"
	| "mcp";

/**
 * Default visibility for each Overview section when no user override exists.
 * `"todos"` is opt-in (hidden by default) to keep the card compact; every
 * other section defaults to enabled and auto-hides when empty.
 */
export function defaultOverviewSectionEnabled(id: OverviewSectionId): boolean {
	return id !== "todos";
}

export const OVERVIEW_SECTION_IDS: readonly OverviewSectionId[] = [
	"quickLinks",
	"projects",
	"asks",
	"goals",
	"loop",
	"todos",
	"subagents",
	"prs",
	"jobs",
	"monitors",
	"wakes",
	"files",
	"mcp",
] as const;

const OVERVIEW_SECTION_SET: ReadonlySet<string> = new Set(OVERVIEW_SECTION_IDS);

/**
 * Re-validate persisted sparse Overview section visibility overrides so unknown
 * keys or non-boolean values from hand-edited or older blobs are dropped.
 */
export function sanitizeOverviewCardSections(
	value: unknown,
): Partial<Record<OverviewSectionId, boolean>> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return {};
	const next: Partial<Record<OverviewSectionId, boolean>> = {};
	for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
		if (OVERVIEW_SECTION_SET.has(key) && typeof entry === "boolean") {
			next[key as OverviewSectionId] = entry;
		}
	}
	return next;
}
