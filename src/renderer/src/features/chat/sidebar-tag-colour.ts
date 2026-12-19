/**
 * A tag's colour, DERIVED from its id: nothing is stored and a tag has no colour
 * field (`TagCategory` is id, name, order, conversations).
 *
 * The id is hashed (FNV-1a) into one of eight fixed slots, and each slot is a pair
 * of CSS custom properties that `styles/index.css` declares in OKLCH with its own
 * light and dark lightness and chroma:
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
 * NO RANDOMNESS AND NO CLOCK: the same id lands on the same slot on every run and
 * every machine, which is what lets a tag keep its colour between visits and lets
 * `scripts/sidebar-tag-colour.test.mjs` freeze the mapping. A DOT IS NEVER THE ONLY
 * CARRIER: the tag's name is always drawn beside it.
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

/**
 * The slot (0..7) a tag id lands on. The high half is folded into the low bits
 * first: the low bits of FNV-1a alone are the weakest, and a slot is only three of
 * them.
 */
export function tagColourSlot(tagId: string): number {
	const hash = fnv1a(tagId);
	return ((hash ^ (hash >>> 16)) >>> 0) % TAG_COLOUR_SLOTS;
}

/** The dot's colour: a `var()` into the stylesheet's slot token. */
export function tagDotColour(tagId: string): string {
	return `var(--lo-tag-${tagColourSlot(tagId)})`; // i18n: ignore a CSS variable name, never shown
}

/** The name's colour: the slot mixed toward ink, so it reads as text. */
export function tagNameColour(tagId: string): string {
	return `var(--lo-tag-ink-${tagColourSlot(tagId)})`; // i18n: ignore a CSS variable name, never shown
}

/** The fallback picture plate for an id (an agent's): its fill and its glyph. */
export function tagPlateColours(id: string): {
	backgroundColor: string;
	color: string;
} {
	const slot = tagColourSlot(id);
	return {
		backgroundColor: `var(--lo-tag-plate-${slot})`,
		color: `var(--lo-tag-ink-${slot})`,
	};
}

/**
 * The accent a section HEADING takes when the sidebar is colourful, by section
 * key. A heading with no entry keeps its ink: `needs_you` is deliberately absent
 * (the one section that is a warning is never recoloured), and so are the Agents
 * and Teams headings, which are not chat groups. Fixed slots, not hashes, so two
 * neighbouring headings never land on the same colour by accident and the time
 * headings read as one family.
 */
const SECTION_SLOT: Record<string, number> = {
	pinned: 6,
	unread: 1,
	running: 4,
	today: 5,
	yesterday: 5,
	week: 5,
	older: 5,
};

export function sectionHeadingColour(sectionKey: string): string | undefined {
	const slot = SECTION_SLOT[sectionKey];
	return slot === undefined ? undefined : `var(--lo-tag-ink-${slot})`;
}
