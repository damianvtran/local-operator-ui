/** Pure selection/search policy for the import screen, kept out of the view. */

import type {
	ImportRequest,
	ImportSession,
	ImportSourceName,
} from "./imports-api";

export type ImportSelection = ReadonlyMap<
	ImportSourceName,
	ReadonlySet<string>
>;
export const EMPTY_IMPORT_IDS: ReadonlySet<string> = new Set();

export const isImportableSession = (session: ImportSession): boolean =>
	session.availability === "full";

/**
 * Source titles are foreign text, and at least one real omp title starts with a
 * private-use glyph (U+F0016) that renders as tofu in this app's fonts. Strip
 * private-use and control characters at the display boundary; the source id
 * remains the fallback and the stored title is untouched.
 */
export const cleanSessionTitle = (title: string): string =>
	title
		.replace(/[\p{Co}\p{Cc}]/gu, " ")
		.replace(/\s+/g, " ")
		.trim();

export const sessionLabel = (session: ImportSession): string =>
	cleanSessionTitle(session.title) || session.sourceId;

export const filterSessions = (
	sessions: ImportSession[],
	query: string,
): ImportSession[] => {
	const needle = query.trim().toLocaleLowerCase();
	if (!needle) return sessions;
	// A match must be explainable from the row: foreign paths and internal IDs
	// aren't searchable unless the ID is itself the row's fallback title.
	return sessions.filter((session) =>
		sessionLabel(session).toLocaleLowerCase().includes(needle),
	);
};

/** Canonical scope shared by preview and start, independent of browse order. */
export const importSelectionScope = (selection: ImportSelection) => {
	const sources = [...selection.keys()]
		.filter((source) => selection.get(source)?.size)
		.sort();
	const entries = sources.map(
		(source) => [source, [...(selection.get(source) ?? [])].sort()] as const,
	);
	const request: ImportRequest = {
		sources,
		sessionIds: Object.fromEntries(entries),
	};
	return {
		request,
		count: entries.reduce((count, [, ids]) => count + ids.length, 0),
		// Each ID belongs to its own source; JSON also separates literal
		// characters in foreign IDs from the separators of the signature.
		signature: JSON.stringify(entries),
	};
};

/**
 * The core refuses a single import job above this many selected sessions. Keep
 * the same ceiling in Select all so the refusal arrives before a preview is
 * built, rather than as a start failure after the user has waited.
 */
export const MAX_IMPORT_SESSIONS = 5000;

export const selectAllWithinCap = (
	sessions: ImportSession[],
	query: string,
	selected: ReadonlySet<string>,
	limit = MAX_IMPORT_SESSIONS,
): { selected: Set<string>; capped: boolean } => {
	const next = new Set(selected);
	let capped = false;
	for (const session of filterSessions(sessions, query)) {
		if (!isImportableSession(session) || next.has(session.sourceId)) continue;
		if (next.size >= limit) {
			capped = true;
			break;
		}
		next.add(session.sourceId);
	}
	return { selected: next, capped };
};
