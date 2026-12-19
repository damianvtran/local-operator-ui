/**
 * The chat sidebar's row appearance preferences (Settings > Appearance > Sidebar).
 *
 * THE RULE THIS MODULE EXISTS TO KEEP: with every field at its default the
 * sidebar renders BYTE-IDENTICAL to what shipped before the settings did. So a
 * default emits nothing - no class, no attribute, no element - and each helper
 * here answers `""` or `false` for it. `scripts/chat-sidebar-today-identity.test.mjs`
 * holds the markup to that.
 *
 * What the fields are NOT: `SidebarView` (`chat-sidebar-view.ts`) owns grouping,
 * order and the clock a row's time reads; this object holds only how a row LOOKS.
 * Group by is written through `chatSidebarView.groupBy` by the Settings row, not
 * stored here.
 *
 * SHAPED PER FIELD, because later settings add keys beside these: each field is
 * judged on its own, so a hand-edited value for one never resets the others, and
 * a key this build does not know is dropped rather than carried.
 */

export type SidebarDensity = "comfortable" | "compact";

export const SIDEBAR_DENSITIES: readonly SidebarDensity[] = [
	"comfortable",
	"compact",
];

/**
 * What a chat row's leading dot says. `unread` is today's single accent dot for an
 * unread answer; `unread-tag` ALSO draws the chat's primary tag colour.
 */
export type SidebarRowDots = "unread" | "unread-tag";

/** `standard` is today's tag group header; `clear` marks it apart from the time headings. */
export type SidebarTagHeadings = "standard" | "clear";

/**
 * How the destinations are drawn in the EXPANDED sidebar. `list` is today's column
 * of labelled rows; `icons` is one line of icon buttons. The collapsed 56px strip
 * is an icon column already and ignores this.
 */
export type SidebarNavStyle = "list" | "icons";

/**
 * How a destination's waiting count is drawn, in the list and in the icon row.
 * `count` is today's numbered pill; `dot` is a small dot; `off` hides the
 * informational counts but keeps a dot for whatever needs the user's action
 * (`sidebarBadgeMark`). The collapsed strip keeps its corner badge.
 */
export type SidebarBadgeStyle = "count" | "dot" | "off";

/**
 * How the Pinned section is arranged in Time sections. `today` is today's rule: it
 * splits by tag exactly when the time sections do. `list` is one flat list in the
 * user's own pin order, never split. `tag` is always split by tag. Tag, Agent and
 * the flat arrangements have no Pinned section and ignore it.
 */
export type SidebarPinnedChats = "today" | "list" | "tag";

export type SidebarAppearance = {
	/** Row height. `comfortable` is today's `min-h-8` (32px). */
	density: SidebarDensity;
	/** The visible relative time at the end of a chat row. */
	timeOnRows: boolean;
	/**
	 * A picture on every agent chat. Off keeps today's rule: only an agent that has
	 * its own picture draws one.
	 */
	agentPictures: boolean;
	/**
	 * Colour on the headings, tag names and the picture plate. Warnings and errors
	 * never take it: those keep the colour that says "look here".
	 */
	colourful: boolean;
	rowDots: SidebarRowDots;
	tagHeadings: SidebarTagHeadings;
	/**
	 * Needs you, Pinned, Running and the time headings fold, like a tag group does.
	 * Off keeps today's static headings.
	 */
	foldHeadings: boolean;
	/** `list` is today's labelled rows. */
	navStyle: SidebarNavStyle;
	/** `count` is today's numbered pill. */
	badgeStyle: SidebarBadgeStyle;
	/** `today` is today's Pinned section. */
	pinnedChats: SidebarPinnedChats;
};

export const DEFAULT_SIDEBAR_APPEARANCE: SidebarAppearance = {
	density: "comfortable",
	timeOnRows: true,
	agentPictures: false,
	colourful: false,
	rowDots: "unread",
	tagHeadings: "standard",
	foldHeadings: false,
	navStyle: "list",
	badgeStyle: "count",
	pinnedChats: "today",
};

const isDensity = (value: unknown): value is SidebarDensity =>
	value === "comfortable" || value === "compact";

const flag = (value: unknown, fallback: boolean): boolean =>
	typeof value === "boolean" ? value : fallback;

/**
 * Judge a stored (or about-to-be-written) value, field by field.
 *
 * `fallback` is what an unusable field becomes: the defaults when reading a blob
 * (an absent key is today's sidebar), and the CURRENT value when applying a patch
 * (so a bad write cannot undo a good setting).
 */
export function sanitizeSidebarAppearance(
	value: unknown,
	fallback: SidebarAppearance = DEFAULT_SIDEBAR_APPEARANCE,
): SidebarAppearance {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return { ...fallback };
	}
	const raw = value as Partial<Record<keyof SidebarAppearance, unknown>>;
	return {
		density: isDensity(raw.density) ? raw.density : fallback.density,
		timeOnRows: flag(raw.timeOnRows, fallback.timeOnRows),
		agentPictures: flag(raw.agentPictures, fallback.agentPictures),
		colourful: flag(raw.colourful, fallback.colourful),
		rowDots:
			raw.rowDots === "unread" || raw.rowDots === "unread-tag"
				? raw.rowDots
				: fallback.rowDots,
		tagHeadings:
			raw.tagHeadings === "standard" || raw.tagHeadings === "clear"
				? raw.tagHeadings
				: fallback.tagHeadings,
		foldHeadings: flag(raw.foldHeadings, fallback.foldHeadings),
		navStyle:
			raw.navStyle === "list" || raw.navStyle === "icons"
				? raw.navStyle
				: fallback.navStyle,
		badgeStyle:
			raw.badgeStyle === "count" ||
			raw.badgeStyle === "dot" ||
			raw.badgeStyle === "off"
				? raw.badgeStyle
				: fallback.badgeStyle,
		pinnedChats:
			raw.pinnedChats === "today" ||
			raw.pinnedChats === "list" ||
			raw.pinnedChats === "tag"
				? raw.pinnedChats
				: fallback.pinnedChats,
	};
}

/*
 * The row classes, shared by the real sidebar and the Settings preview so only the
 * sample data can drift between them. They are the strings `chat-sidebar.tsx`
 * always carried, moved here unchanged.
 *
 * `group/row` and `relative` are the agent picture's pencil (agent profile
 * pictures, 2026-10-30): the edit link is a SIBLING of the row button, laid over
 * the picture, and only reachable while the box is hovered or the link holds focus.
 */
export const SIDEBAR_ROW_STYLE =
	"flex min-h-8 min-w-0 items-center gap-1.5 rounded-md px-2 py-1 text-body-sm text-ink-muted hover:bg-row-hover hover:text-ink group-hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2";
export const SIDEBAR_ROW_BOX_STYLE =
	"group/row relative flex min-h-8 items-center gap-1 rounded-md";
/** The drawn relative time at the end of a chat row. */
export const SIDEBAR_ROW_TIME_STYLE =
	"shrink-0 font-mono text-ink-dim text-mono-sm tabular-nums";

/**
 * The extra class a density asks for: nothing for `comfortable`, so the default
 * row's `className` is the one it always was. Compact lowers the row's floor from
 * `min-h-8` (32px) to `min-h-7` (28px); the caller merges it after the row style
 * (`cn`), which is what makes the later `min-h` win.
 *
 * Applied to a chat row's BUTTON and its BOX together: the box is the element that
 * owns the height, and a button taller than its box would overflow it.
 */
export function sidebarRowDensityClass(
	density: SidebarDensity | undefined,
): string {
	return density === "compact" ? "min-h-7" : "";
}

/** What a destination's waiting count draws: the numbered pill, a bare dot, or nothing. */
export type SidebarBadgeMark = "count" | "dot" | null;

/**
 * WHAT A DESTINATION'S COUNT DRAWS UNDER A BADGE STYLE.
 *
 * THE RULE THAT THE `off` STYLE CANNOT BREAK: something waiting on the user's own
 * decision never disappears from the sidebar. `needsYou` is the caller's answer to
 * "does any part of this count wait on the user to act" (an approval, a missed
 * message from the chief of staff, an agent proposal, a Team Bridge request or
 * invitation, a notification ask that is still waiting), as against a figure that
 * only informs (an unread update, an unread message). `off` hides the second kind
 * and keeps a dot for the first; `dot` shows a dot for both; `count` is today.
 *
 * Zero draws nothing in every style, as `AttentionBadge` has always done.
 */
export function sidebarBadgeMark(
	style: SidebarBadgeStyle,
	count: number,
	needsYou: boolean,
): SidebarBadgeMark {
	if (!(count > 0)) return null;
	if (style === "dot") return "dot";
	if (style === "off") return needsYou ? "dot" : null;
	return "count";
}
