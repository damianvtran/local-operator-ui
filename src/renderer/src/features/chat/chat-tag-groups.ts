import type { TagCategory, TagRef } from "../../../../shared/desktop-contract";
import { chatTagBucket } from "./chat-tag-drag";

export type TagGroup<T> = { id: string; name: string; rows: T[] };

/** Subdivide a section, never the catalogue: pin/running membership stays authoritative.
 * Returning null preserves the exact existing flat render path (including ordering).
 * Unknown/deleted primaries are untagged until the authoritative catalogue settles.
 */
export function groupChatsByTag<
	T extends { tags?: TagRef[]; primary?: string | null },
>(
	rows: readonly T[],
	categories: readonly TagCategory[],
	enabled: boolean,
): TagGroup<T>[] | null {
	if (!enabled || categories.length === 0) return null;
	const ordered = [...categories].sort((a, b) => a.order - b.order);
	const buckets = new Map<string, T[]>();
	for (const row of rows) {
		const id = chatTagBucket(row, categories);
		const bucket = buckets.get(id) ?? [];
		bucket.push(row);
		buckets.set(id, bucket);
	}
	// Even an all-Untagged section needs its bucket wrapper: row drag arming
	// reads it, and the v3 footer's unused-tag slots must accept the FIRST tag
	// assignment, not only assignments after some occupied group exists.
	return [
		...ordered.map(({ id, name }) => ({ id, name })),
		{ id: "untagged", name: "Untagged" },
	].flatMap(({ id, name }) => {
		const bucket = buckets.get(id);
		return bucket?.length ? [{ id, name, rows: bucket }] : [];
	});
}

/**
 * Tags no conversation carries: they have no group header (only occupied buckets
 * render), so without the sidebar footer's "Unused tags" list they would be
 * reachable only through a dialog - the v3 spec's P7, and the reason the footer
 * exists. Registry order, so the footer reads in the same order headers do.
 */
export function unusedTags(categories: readonly TagCategory[]): TagCategory[] {
	return [...categories]
		.filter((tag) => tag.conversations === 0)
		.sort((a, b) => a.order - b.order);
}

/**
 * The desired registry after moving `id` one place relative to a VISIBLE
 * neighbour (v3 spec D2), or null when there is nothing to do.
 *
 * WHY THE NEIGHBOUR AND NOT THE REGISTRY INDEX: headers render per time section
 * and only for occupied buckets, so the tag drawn above a header is often not
 * its registry predecessor. A plain swap with the registry neighbour can move a
 * tag past tags that are not on screen, and the header the user pressed "Move
 * up" on would not move at all. Repositioning just before (up) or after (down)
 * the neighbour the user can SEE always moves the header past it.
 */
export function moveTagPast(
	categories: readonly TagCategory[],
	id: string,
	neighbour: string,
	direction: "up" | "down",
): { id: string; name: string }[] | null {
	const ordered = [...categories].sort((a, b) => a.order - b.order);
	const moving = ordered.find((tag) => tag.id === id);
	if (!moving || id === neighbour) return null;
	const rest = ordered.filter((tag) => tag.id !== id);
	const at = rest.findIndex((tag) => tag.id === neighbour);
	if (at < 0) return null;
	rest.splice(direction === "up" ? at : at + 1, 0, moving);
	return rest.map((tag) => ({ id: tag.id, name: tag.name }));
}

/** Draft order is assignment age order, not registry display order. Removing the
 * primary therefore previews the same oldest-surviving fallback as the backend.
 */
export function draftPrimary(
	ids: readonly string[],
	primary: string | null,
): string | null {
	return primary !== null && ids.includes(primary) ? primary : (ids[0] ?? null);
}

/** The group a row is drawn in, as the ids a reorder of that row may cross. */
export type TagBucket = { id: string; name: string; ids: readonly string[] };

/**
 * Every grouped row's own bucket, keyed by session id, from the groups the section
 * DRAWS (never regrouped per row). A row with no entry is in no group: tags
 * disabled, no registry and search all keep the shipped flat order, so the caller
 * falls back to the whole list there.
 */
export function tagBucketsByRow<T extends { session_id: string }>(
	groups: readonly TagGroup<T>[] | null,
): ReadonlyMap<string, TagBucket> {
	const buckets = new Map<string, TagBucket>();
	for (const { id, name, rows } of groups ?? []) {
		const bucket = { id, name, ids: rows.map((row) => row.session_id) };
		for (const rowId of bucket.ids) buckets.set(rowId, bucket);
	}
	return buckets;
}

/** A Tag-mode group: a loaded bucket, or a tag whose chats are all unloaded. */
export type TagModeGroup<T> = TagGroup<T> & { unloaded?: true };

/**
 * The Tag-mode groups: the loaded buckets PLUS a header for every registry tag
 * that carries conversations none of which is in the loaded page (PR #1747
 * round 1, U2).
 *
 * WHY: `groupChatsByTag` draws only occupied buckets of the rows the client
 * holds, and the footer lists only `conversations === 0` tags. A tag whose chats
 * are all older than the 50-row head was therefore in neither place - no header,
 * not "unused", nothing to press or drop onto - which breaks #1733's "keep older
 * retained conversations discoverable within the selected tag-based view".
 *
 * HONEST, NOT INVENTED: the registry's `conversations` counts archived/hidden
 * sessions and non-primary assignments (`sidebar-tags-api.md`), so it cannot be a
 * group's count. An unloaded group therefore has NO count and no rows; the caller
 * draws it only while more chats can be loaded (`more`), because once the whole
 * catalogue is held a still-empty tag is genuinely not in this list.
 * Registry order is kept, Untagged stays last. Per-tag server paging is deferred.
 */
export function withUnloadedTags<T>(
	groups: readonly TagGroup<T>[],
	categories: readonly TagCategory[],
	more: boolean,
): TagModeGroup<T>[] {
	if (!more) return [...groups];
	const drawn = new Map(groups.map((group) => [group.id, group]));
	const ordered = [...categories].sort((a, b) => a.order - b.order);
	const out: TagModeGroup<T>[] = ordered.flatMap((tag) => {
		const group = drawn.get(tag.id);
		if (group) return [group];
		return tag.conversations > 0
			? [{ id: tag.id, name: tag.name, rows: [], unloaded: true as const }]
			: [];
	});
	const untagged = drawn.get("untagged");
	return untagged ? [...out, untagged] : out;
}
