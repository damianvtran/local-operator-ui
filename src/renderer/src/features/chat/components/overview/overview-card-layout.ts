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
} from "@shared/store/overview-sections";

export { defaultOverviewSectionEnabled };

export type OverviewCardTier = "gutter" | "balanced" | "overlay";

/** Expanded Overview card fixed width inside gutter and balanced tiers. */
export const OVERVIEW_CARD_WIDTH_PX = 264;
/**
 * Inline-end inset (`end-3.5` = `14px`) for the floating Overview card & pill,
 * clearing the `8px` far-right classic scrollbar (`0..8px`) by a `6px` gap.
 */
export const OVERVIEW_CARD_END_INSET_PX = 14;
/** Minimum horizontal breathing room between centered chat content and the Overview card. */
export const OVERVIEW_CARD_CONTENT_GAP_PX = 12;
/**
 * Trailing gutter reservation on one side (`14px` inset + `264px` card + `12px`
 * gap = `290px`). Because the transcript and composer stay dead-center in the
 * full inset, BOTH sides need `OVERVIEW_GUTTER_RESERVE_PX` to clear the card
 * symmetrically without ever displacing the column left.
 */
export const OVERVIEW_GUTTER_RESERVE_PX =
	OVERVIEW_CARD_END_INSET_PX +
	OVERVIEW_CARD_WIDTH_PX +
	OVERVIEW_CARD_CONTENT_GAP_PX;
/** Matches `--lo-chat-measure: 810px` in `src/renderer/src/styles/index.css`. */
export const OVERVIEW_DEFAULT_MEASURE_PX = 810;
/** Minimum symmetrically-narrowed content measure in `balanced` tier (`1180px` inset). */
export const OVERVIEW_BALANCED_MIN_MEASURE_PX = 600;

/**
 * Three-tier breakpoints with 12px hysteresis on `chatColumnRef`:
 * - `gutter`   (`>= 1390px`, exit `< 1378px`): full `810px` centered measure
 *   clears the `264px` floating card by `>= 12px` naturally (`810 + 2 * 290`).
 * - `balanced` (`1180..1389px`, exit `< 1168px`, re-enter from overlay `>= 1192px`):
 *   `<OverviewCard>` still floats at `end-3.5` (never an in-flow sibling!), and
 *   `ChatContent` narrows `--lo-chat-measure` symmetrically (`600..809px`) so
 *   transcript & composer remain dead-center with a `12px` gap before the card.
 * - `overlay`  (`< 1180px`, exit `>= 1192px`): yields cleanly until explicitly
 *   peeked as a floating `bg-elevated shadow-overlay` sheet.
 */
export const OVERVIEW_GUTTER_ENTER_PX =
	OVERVIEW_DEFAULT_MEASURE_PX + 2 * OVERVIEW_GUTTER_RESERVE_PX;
export const OVERVIEW_GUTTER_EXIT_PX = OVERVIEW_GUTTER_ENTER_PX - 12;
export const OVERVIEW_BALANCED_ENTER_PX =
	OVERVIEW_BALANCED_MIN_MEASURE_PX + 2 * OVERVIEW_GUTTER_RESERVE_PX;
export const OVERVIEW_BALANCED_EXIT_PX = OVERVIEW_BALANCED_ENTER_PX - 12;
export const OVERVIEW_OVERLAY_EXIT_PX = OVERVIEW_BALANCED_ENTER_PX + 12;

/**
 * Quantize `chatColWidth` to `"gutter" | "balanced" | "overlay"` with 12px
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
		if (chatColWidth >= OVERVIEW_BALANCED_ENTER_PX) return "balanced";
		return "overlay";
	}
	switch (current) {
		case "gutter":
			if (chatColWidth >= OVERVIEW_GUTTER_EXIT_PX) return "gutter";
			return chatColWidth < OVERVIEW_BALANCED_EXIT_PX ? "overlay" : "balanced";
		case "balanced":
			if (chatColWidth >= OVERVIEW_GUTTER_ENTER_PX) return "gutter";
			if (chatColWidth < OVERVIEW_BALANCED_EXIT_PX) return "overlay";
			return "balanced";
		case "overlay":
			if (chatColWidth >= OVERVIEW_GUTTER_ENTER_PX) return "gutter";
			if (chatColWidth >= OVERVIEW_OVERLAY_EXIT_PX) return "balanced";
			return "overlay";
	}
}

/**
 * Symmetric content measure (`--lo-chat-measure`) for an expanded Overview card
 * in `balanced` tier: keeps the transcript and composer dead-center inside
 * `insetWidth` while maintaining `OVERVIEW_CARD_CONTENT_GAP_PX` (`12px`) before
 * the `264px` floating card (`end-3.5`).
 */
export function resolveOverviewBalancedMeasure(insetWidth: number): number {
	if (!Number.isFinite(insetWidth) || insetWidth <= 0) {
		return OVERVIEW_DEFAULT_MEASURE_PX;
	}
	return Math.max(
		OVERVIEW_BALANCED_MIN_MEASURE_PX,
		Math.min(
			OVERVIEW_DEFAULT_MEASURE_PX,
			Math.floor(insetWidth - 2 * OVERVIEW_GUTTER_RESERVE_PX),
		),
	);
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
 * 1. Narrow windows (`tier === "overlay"`, `< 1180px` with hysteresis): never
 *    auto-expand over the Ask Bar `Next` or Composer `Send` controls, even when
 *    Right Canvas is closed.
 * 2. Right Canvas open in narrow overlay mode (`canvasOverlay === true`): yield
 *    cleanly so the canvas sheet owns the trailing edge.
 * 3. Empty New Chat draft splash (`emptyNewChatDraft === true`): keep the
 *    greeting, Team/Agent selector, and Recents chips at the full `810px`
 *    dead-center measure unless the user explicitly peeks Overview.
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
 * - Once `yieldedToCanvas` clears (Right Canvas closed or window widened until
 *   `tier` returns to `"balanced"` / `"gutter"`), immediately restores the
 *   persisted `overviewCardOpen` / `overviewCardMinimized` presentation.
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
