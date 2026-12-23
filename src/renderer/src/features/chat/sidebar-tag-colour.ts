/**
 * A tag's colour, DERIVED from its place in the reader's tag list: nothing is
 * stored and a tag has no colour field (`TagCategory` is id, name, order,
 * conversations).
 *
 * The tag's RANK (its index in the registry, by `order`) picks one of eight fixed
 * slots, modulo eight, so the first eight tags never share a colour. (Hashing the
 * id did not give that: two of three tags could land on one slot.) Each slot is a
 * set of CSS custom properties that `styles/index.css` declares in OKLCH with its
 * own light and dark lightness and chroma:
 *
 *   `--lo-tag-<n>`      the DOT, used as is (a shape, held to 3:1)
 *   `--lo-tag-ink-<n>`  the NAME, the dot mixed halfway toward the theme's ink
 *                       (text, held to 4.5:1)
 *   `--lo-tag-plate-<n>` a picture's fallback PLATE: a quarter of the dot over the
 *                       theme's `sunken`, with the name's colour as its glyph (3:1)
 *
 * `scripts/check-sidebar-tag-contrast.mjs` measures both against the sidebar's
 * ground on every shipped theme, so the numbers live in the stylesheet and the proof
 * reads them from there.
 *
 * NO RANDOMNESS AND NO CLOCK: the same rank lands on the same slot on every run
 * and every machine, and `scripts/sidebar-tag-colour.test.mjs` freezes the
 * mapping. A tag keeps its colour until the reader reorders or deletes tags above
 * it, which is the price of never colliding. A DOT IS NEVER THE ONLY CARRIER: the
 * tag's name is always drawn beside it. An agent's fallback picture plate has no
 * rank, so it still takes its slot from the id (`tagPlateColours`).
 */

export const TAG_COLOUR_SLOTS = 8;

const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

/** FNV-1a over the id's UTF-8 bytes, as an unsigned 32-bit number. */
export function fnv1a(text: string): number {
	let hash = FNV_OFFSET;
	for (const byte of new TextEncoder().encode(text)) {
		hash ^= byte;
		hash = Math.imul(hash, FNV_PRIME);
	}
	return hash >>> 0;
}

/** A tag's rank: its index in the registry by `order`, or -1 when it is not in it. */
export function tagRank(
	categories: readonly { id: string; order: number }[],
	tagId: string,
): number {
	const own = categories.find((tag) => tag.id === tagId);
	if (!own) return -1;
	return categories.filter(
		(tag) =>
			tag.order < own.order || (tag.order === own.order && tag.id < tagId),
	).length;
}

/** The slot (0..7) a rank lands on. */
export function tagColourSlot(rank: number): number {
	return ((rank % TAG_COLOUR_SLOTS) + TAG_COLOUR_SLOTS) % TAG_COLOUR_SLOTS;
}

/** The dot's colour: a `var()` into the stylesheet's slot token. */
export function tagDotColour(rank: number): string {
	return `var(--lo-tag-${tagColourSlot(rank)})`; // i18n: ignore a CSS variable name, never shown
}

/** The name's colour: the slot mixed toward ink, so it reads as text. */
export function tagNameColour(rank: number): string {
	return `var(--lo-tag-ink-${tagColourSlot(rank)})`; // i18n: ignore a CSS variable name, never shown
}

/**
 * The fallback picture plate for an id (an agent's): its fill and its glyph. An
 * agent has no place in the tag list, so its slot is the id's hash; the high half
 * is folded into the low bits first, as the low bits of FNV-1a alone are the
 * weakest and a slot is only three of them.
 */
export function tagPlateColours(id: string): {
	backgroundColor: string;
	color: string;
} {
	const hash = fnv1a(id);
	const slot = tagColourSlot((hash ^ (hash >>> 16)) >>> 0);
	return {
		backgroundColor: `var(--lo-tag-plate-${slot})`,
		color: `var(--lo-tag-ink-${slot})`,
	};
}

/**
 * The accent a section HEADING takes when the sidebar is colourful, by section
 * key. A heading with no entry keeps its ink: `needs_you` is deliberately absent
 * (the one section that is a warning is never recoloured), and so are the Agents
 * and Teams headings, which are not chat groups. The hues are the stylesheet's
 * `--lo-section-*` tokens, NOT tag slots: a heading must never read as a tag, and
 * Unread must not read as the warning's amber. The time headings share one hue so
 * they read as one family.
 */
const SECTION_TOKEN: Record<string, string> = {
	pinned: "pinned",
	unread: "unread",
	running: "running",
	today: "time",
	yesterday: "time",
	week: "time",
	older: "time",
};

export function sectionHeadingColour(sectionKey: string): string | undefined {
	const token = SECTION_TOKEN[sectionKey];
	return token === undefined ? undefined : `var(--lo-section-ink-${token})`; // i18n: ignore a CSS variable name, never shown
}
