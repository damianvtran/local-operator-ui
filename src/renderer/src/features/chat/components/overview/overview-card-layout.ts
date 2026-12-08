/**
 * Pure responsive tier layout, sparse visibility, and auto-minimize rules for
 * the top-right Overview card (`redesign-spec.md` §3.1, §3.4).
 *
 * Kept React-free so layout breakpoints, hysteresis bands, and sparse section
 * defaults can be verified directly in unit tests without mounting a DOM.
 */

import type { OverviewSectionId } from "@shared/store/ui-preferences-store";

export type OverviewCardTier = "gutter" | "sibling" | "overlay";

/** Expanded Overview card fixed width inside gutter and sibling tiers. */
export const OVERVIEW_CARD_WIDTH_PX = 296;
/** Sibling slot width (`296px` card + `8px` inline-end inset). */
export const OVERVIEW_SIBLING_SLOT_WIDTH_PX = 304;

/**
 * Three-tier breakpoints with 12px hysteresis on `chatColumnRef` (the OUTER
 * chat column container — never the inner transcript subcolumn, so entering
 * `sibling` never shrinks the observed box and cannot oscillate with `overlay`).
 */
export const OVERVIEW_GUTTER_ENTER_PX = 1456;
export const OVERVIEW_GUTTER_EXIT_PX = 1444;
export const OVERVIEW_SIBLING_ENTER_PX = 820;
export const OVERVIEW_SIBLING_EXIT_PX = 808;
export const OVERVIEW_OVERLAY_EXIT_PX = 832;

/**
 * Quantize `chatColWidth` to `"gutter" | "sibling" | "overlay"` with 12px
 * hysteresis relative to `current` (null on initial measurement).
 */
export function resolveOverviewCardTier(
	chatColWidth: number,
	current: OverviewCardTier | null,
): OverviewCardTier {
	if (!Number.isFinite(chatColWidth) || chatColWidth <= 0) {
		return current ?? "overlay";
	}
	if (current === null) {
		if (chatColWidth >= OVERVIEW_GUTTER_ENTER_PX) return "gutter";
		if (chatColWidth >= OVERVIEW_SIBLING_ENTER_PX) return "sibling";
		return "overlay";
	}
	switch (current) {
		case "gutter":
			if (chatColWidth >= OVERVIEW_GUTTER_EXIT_PX) return "gutter";
			return chatColWidth < OVERVIEW_SIBLING_EXIT_PX ? "overlay" : "sibling";
		case "sibling":
			if (chatColWidth >= OVERVIEW_GUTTER_ENTER_PX) return "gutter";
			if (chatColWidth < OVERVIEW_SIBLING_EXIT_PX) return "overlay";
			return "sibling";
		case "overlay":
			if (chatColWidth >= OVERVIEW_GUTTER_ENTER_PX) return "gutter";
			if (chatColWidth >= OVERVIEW_OVERLAY_EXIT_PX) return "sibling";
			return "overlay";
	}
}

/**
 * Whether an Overview section is enabled given sparse user overrides.
 * Absent keys default to enabled (`true`); only explicit `false` hides a section.
 */
export function isOverviewSectionEnabled(
	overrides: Partial<Record<OverviewSectionId, boolean>>,
	id: OverviewSectionId,
): boolean {
	return overrides[id] !== false;
}

/**
 * Whether any sparse override differs from the all-enabled default.
 */
export function hasOverviewSectionOverrides(
	overrides: Partial<Record<OverviewSectionId, boolean>>,
): boolean {
	return Object.values(overrides).some((value) => value === false);
}

/**
 * Auto-minimize rule when a right-slot pane transitions closed → open while
 * the Overview card sits in `overlay` territory, preventing the floating card
 * from obscuring the newly narrowed transcript.
 */
export function shouldAutoMinimizeOverview(input: {
	prevRightPaneOpen: boolean;
	nextRightPaneOpen: boolean;
	nextTier: OverviewCardTier;
	overviewCardOpen: boolean;
	overviewCardMinimized: boolean;
}): boolean {
	return (
		!input.prevRightPaneOpen &&
		input.nextRightPaneOpen &&
		input.nextTier === "overlay" &&
		input.overviewCardOpen &&
		!input.overviewCardMinimized
	);
}

export type OverviewCustomizeGroup = {
	id: "workspace" | "activity" | "system";
	sections: readonly OverviewSectionId[];
};

/**
 * Grouped section list for the `"Customize sections"` popover.
 */
export const OVERVIEW_CUSTOMIZE_GROUPS: readonly OverviewCustomizeGroup[] = [
	{
		id: "workspace",
		sections: ["quickLinks", "projects", "prs", "files"],
	},
	{
		id: "activity",
		sections: ["asks", "goals", "loop", "todos", "subagents", "jobs"],
	},
	{
		id: "system",
		sections: ["monitors", "wakes", "mcp"],
	},
] as const;

/** Default maximum visible active rows before a section offers `"See all"`. */
export const OVERVIEW_SECTION_ROW_CAP = 5;
