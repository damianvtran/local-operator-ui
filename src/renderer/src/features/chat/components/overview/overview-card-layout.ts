/**
 * Pure responsive tier layout, sparse visibility, and canvas space-yield rules
 * for the top-right Overview card (`redesign-spec.md` §3.1, §3.4).
 *
 * Kept React-free so layout breakpoints, hysteresis bands, space-yield
 * auto-hide/restore, and sparse section defaults can be verified directly in
 * unit tests without mounting a DOM.
 */

import {
	OVERVIEW_SECTION_IDS,
	type OverviewSectionId,
	defaultOverviewSectionEnabled,
} from "@shared/store/ui-preferences-store";

export { defaultOverviewSectionEnabled };

export type OverviewCardTier = "gutter" | "sibling" | "overlay";

/** Expanded Overview card fixed width inside gutter and sibling tiers. */
export const OVERVIEW_CARD_WIDTH_PX = 296;
/** Sibling slot width (`296px` card + `8px` inline-end inset). */
export const OVERVIEW_SIBLING_SLOT_WIDTH_PX = 304;
/**
 * Inline-end clearance for `<CheckpointRail>` when `<OverviewCard>` is expanded
 * in `gutter` tier: `304px` (`end-2` + `296px` card) + `4px` buffer (`308px`).
 */
export const CHECKPOINT_RAIL_GUTTER_END_PX = OVERVIEW_SIBLING_SLOT_WIDTH_PX + 4;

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
 * Explicit boolean overrides win; absent keys fall back to
 * `defaultOverviewSectionEnabled(id)` (all enabled except `"todos"`).
 */
export function isOverviewSectionEnabled(
	overrides: Partial<Record<OverviewSectionId, boolean>>,
	id: OverviewSectionId,
): boolean {
	const explicit = overrides[id];
	if (typeof explicit === "boolean") return explicit;
	return defaultOverviewSectionEnabled(id);
}

/**
 * Whether any sparse override differs from each section's default visibility.
 */
export function hasOverviewSectionOverrides(
	overrides: Partial<Record<OverviewSectionId, boolean>>,
): boolean {
	return OVERVIEW_SECTION_IDS.some((id) => {
		const value = overrides[id];
		return (
			typeof value === "boolean" && value !== defaultOverviewSectionEnabled(id)
		);
	});
}

/**
 * Whether the Overview card should ephemerally yield (stay hidden until the
 * user explicitly peeks via the top-right Overview toggle) WITHOUT mutating
 * persisted `overviewCardOpen` / `overviewCardMinimized` preferences:
 *
 * 1. Narrow windows (`tier === "overlay"`, `< 820px` with hysteresis): never
 *    auto-expand over the Ask Bar `Next` or Composer `Send` controls, even when
 *    Right Canvas is closed.
 * 2. Right Canvas open in narrow overlay mode (`canvasOverlay === true`, e.g.
 *    `paneRowWidth ∈ [820, 879]` where the chat column is still wide enough for
 *    `"sibling"` while Right Canvas overlays on top): yield cleanly.
 * 3. Empty New Chat draft splash (`emptyNewChatDraft === true`): do not reserve
 *    304px `sibling` width so the greeting, Team/Agent selector, and Recents
 *    chips stay 100% dead-center in the inset unless the user peeks Overview.
 *
 * Pure predicate over live layout state — once the condition clears (window
 * widened, Right Canvas closed/docked, or first message sent), the persisted
 * `overviewCardOpen` / `overviewCardMinimized` state restores automatically.
 */
export function isOverviewYieldedToCanvas(input: {
	rightCanvasOpen: boolean;
	tier: OverviewCardTier;
	canvasOverlay?: boolean;
	emptyNewChatDraft?: boolean;
}): boolean {
	if (input.tier === "overlay") return true;
	if (input.rightCanvasOpen && input.canvasOverlay === true) return true;
	if (input.emptyNewChatDraft === true) return true;
	return false;
}

export type OverviewDisplayMode = "hidden" | "minimized" | "expanded";

/**
 * Resolve what `<OverviewCard>` actually renders on screen, combining persisted
 * preferences (`overviewCardOpen`, `overviewCardMinimized`) with ephemeral
 * canvas space-yield (`yieldedToCanvas`) and deliberate narrow-peek state
 * (`overlayPeek`).
 *
 * - While `yieldedToCanvas` is true and `overlayPeek` is false: returns
 *   `"hidden"` (no card and no floating pill obscuring narrowed chat text),
 *   leaving persisted preferences untouched.
 * - While `yieldedToCanvas` is true and `overlayPeek` is true: returns
 *   `"expanded"` (floating overlay sheet) so the user can inspect Overview via
 *   the top-right header toggle and dismiss it without clobbering preferences.
 * - Once `yieldedToCanvas` clears (Right Canvas closed or narrowed until `tier`
 *   returns to `"sibling"` / `"gutter"`), immediately restores the persisted
 *   `overviewCardOpen` / `overviewCardMinimized` presentation.
 */
export function resolveOverviewDisplayMode(input: {
	overviewCardOpen: boolean;
	overviewCardMinimized: boolean;
	yieldedToCanvas: boolean;
	overlayPeek: boolean;
}): OverviewDisplayMode {
	if (input.yieldedToCanvas) {
		return input.overlayPeek ? "expanded" : "hidden";
	}
	if (!input.overviewCardOpen) return "hidden";
	return input.overviewCardMinimized ? "minimized" : "expanded";
}

/**
 * Whether `<CheckpointRail>` must shift inline-start (`end-[308px]`) to stay
 * clear of an expanded `<OverviewCard>`:
 *
 * - `gutter` + `expanded`: `<OverviewCard>` sits `absolute top-2 end-2 w-[296px]`
 *   (`8..304px` from inline-end) over the same container as `<CheckpointRail>`,
 *   so shifting the rail to `end-[308px]` keeps its `24px` hit box `4px` clear
 *   of the card (visible dashes `8px` clear) with zero overlap.
 * - `sibling`: expanded `<OverviewCard>` occupies its own `304px` flex sibling
 *   outside the transcript subcolumn, so default `end-3` is already clear.
 * - `overlay`: chat column is `< 820px < 900px`, where the rail is hidden.
 * - `minimized` / `hidden`: the minimized pill is `32px` tall at `top-2`, clear
 *   of the vertically centred rail.
 */
export function shouldCheckpointRailClearOverview(input: {
	tier: OverviewCardTier;
	displayMode: OverviewDisplayMode;
}): boolean {
	return input.tier === "gutter" && input.displayMode === "expanded";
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
