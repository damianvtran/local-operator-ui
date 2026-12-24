/**
 * The model picker's Recents memory: a frecency ring over model selectors.
 *
 * WHY FRECENCY AND NOT A PLAIN "LAST USED" RING. The catalogue lists hundreds of
 * models, and the ones a user reaches for are the ones they use often as well as
 * recently. A last-used-only ring ranks a one-off experiment above a model
 * switched to every morning; a plain use count keeps a model the user abandoned
 * months ago at the top. Frecency weighs both: each use adds one to `count`
 * (weight), and the weight decays with a 14-day half-life, so a rarely used
 * model fades without a hard eviction rule deciding when a habit stops mattering.
 *
 * The functions are pure and take `now`, so ordering and decay are testable
 * without a clock. Persistence and the picker wiring live in the preferences
 * store and `destination-pickers.tsx`; this module only owns the rule.
 */

export type ModelRecent = {
	selector: string;
	count: number;
	lastUsedAt: number;
};

/** How many selectors the picker's Recents group at the top may hold. */
export const MODEL_RECENTS_SHOWN = 5;

/** How many entries the persistent ring keeps, so old habits can resurface. */
export const MODEL_RECENTS_STORED = 24;

/** Weight halves every two weeks: a month-old habit counts a quarter as much. */
export const MODEL_RECENTS_HALF_LIFE_MS = 14 * 24 * 60 * 60 * 1000;

/** The entry's decayed weight at `now`: frequency times recency. */
export function modelRecentScore(entry: ModelRecent, now: number): number {
	return (
		entry.count *
		0.5 ** (Math.max(0, now - entry.lastUsedAt) / MODEL_RECENTS_HALF_LIFE_MS)
	);
}

/** Score desc, then most recent, then selector asc — one tie-break rule. */
function compareRecents(a: ModelRecent, b: ModelRecent, now: number): number {
	const byScore = modelRecentScore(b, now) - modelRecentScore(a, now);
	if (byScore !== 0) return byScore;
	if (b.lastUsedAt !== a.lastUsedAt) return b.lastUsedAt - a.lastUsedAt;
	return a.selector < b.selector ? -1 : a.selector > b.selector ? 1 : 0;
}

/**
 * Record one accepted use: an existing selector bumps its count and timestamp in
 * place (dedupe, never a second entry), a new one enters at count 1. The result
 * is re-ranked by `compareRecents` and trimmed to `MODEL_RECENTS_STORED`; the
 * input is never mutated.
 */
export function recordModelUse(
	entries: readonly ModelRecent[],
	selector: string,
	now: number,
): ModelRecent[] {
	if (selector.trim() === "") return [...entries];
	const next: ModelRecent[] = [];
	let recorded = false;
	for (const entry of entries) {
		if (entry.selector !== selector) {
			next.push(entry);
			continue;
		}
		if (recorded) continue;
		recorded = true;
		next.push({ ...entry, count: entry.count + 1, lastUsedAt: now });
	}
	if (!recorded) {
		next.push({ selector, count: 1, lastUsedAt: now });
	}
	return next
		.sort((a, b) => compareRecents(a, b, now))
		.slice(0, MODEL_RECENTS_STORED);
}

/** The selectors the Recents group should show, in score order, capped. */
export function rankRecentModels(
	entries: readonly ModelRecent[],
	now: number,
	limit = MODEL_RECENTS_SHOWN,
): string[] {
	if (limit <= 0) return [];
	const seen = new Set<string>();
	const unique: ModelRecent[] = [];
	for (const entry of entries) {
		if (seen.has(entry.selector)) continue;
		seen.add(entry.selector);
		unique.push(entry);
	}
	return unique
		.sort((a, b) => compareRecents(a, b, now))
		.slice(0, limit)
		.map((entry) => entry.selector);
}

/**
 * Sanitise persisted recents: `localStorage` can be hand-edited, truncated or
 * written by another build, so every field is checked before the picker reads
 * it. Anything that is not an array, and any entry that is not an object with a
 * non-empty selector, a finite count >= 1 and a finite positive timestamp, is
 * dropped. Duplicate selectors collapse to the stronger entry, and the list is
 * capped at `MODEL_RECENTS_STORED`.
 */
export function parseModelRecents(raw: unknown): ModelRecent[] {
	if (!Array.isArray(raw)) return [];
	const bySelector = new Map<string, ModelRecent>();
	for (const candidate of raw) {
		if (typeof candidate !== "object" || candidate === null) continue;
		const entry = candidate as Record<string, unknown>;
		const selector = entry.selector;
		if (typeof selector !== "string" || selector.trim() === "") continue;
		const count = entry.count;
		if (typeof count !== "number" || !Number.isFinite(count) || count < 1)
			continue;
		const lastUsedAt = entry.lastUsedAt;
		if (
			typeof lastUsedAt !== "number" ||
			!Number.isFinite(lastUsedAt) ||
			lastUsedAt <= 0
		)
			continue;
		const existing = bySelector.get(selector);
		if (
			!existing ||
			count > existing.count ||
			(count === existing.count && lastUsedAt > existing.lastUsedAt)
		) {
			bySelector.set(selector, { selector, count, lastUsedAt });
		}
	}
	return (
		[...bySelector.values()]
			/* Strength order before the cap, so a corrupted array whose best entries
			 * happen to sit at the end cannot lose them to the slice (review nit). */
			.sort(
				(a, b) =>
					b.count - a.count ||
					b.lastUsedAt - a.lastUsedAt ||
					(a.selector < b.selector ? -1 : a.selector > b.selector ? 1 : 0),
			)
			.slice(0, MODEL_RECENTS_STORED)
	);
}
