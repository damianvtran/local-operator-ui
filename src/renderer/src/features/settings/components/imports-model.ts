/** Pure selection/search policy for the import screen, kept out of the view. */

import type {
	ImportPreview,
	ImportRequest,
	ImportSession,
	ImportSourceName,
	ImportStartRequest,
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
	const needle = query.trim().toLowerCase();
	if (!needle) return sessions;
	// A match must be explainable from the row: foreign paths and internal IDs
	// aren't searchable unless the ID is itself the row's fallback title.
	return sessions.filter((session) =>
		sessionLabel(session).toLowerCase().includes(needle),
	);
};

/** Canonical scope shared by preview and start; a legacy core gets one source. */
export const importSelectionScope = (
	selection: ImportSelection,
	activeSource: ImportSourceName | null,
	supportsSourceScopedBatches: boolean,
	includeSubagents = false,
) => {
	const candidates = supportsSourceScopedBatches
		? [...selection.keys()]
		: activeSource === null
			? []
			: [activeSource];
	const sources = candidates
		.filter((source) => selection.get(source)?.size)
		.sort();
	const entries = sources.map(
		(source) => [source, [...(selection.get(source) ?? [])].sort()] as const,
	);
	const request: ImportRequest = {
		sources,
		sessionIds: Object.fromEntries(entries),
		...(includeSubagents ? { includeSubagents: true } : {}),
	};
	return {
		request,
		count: entries.reduce((count, [, ids]) => count + ids.length, 0),
		// Even identical IDs need fresh review after a capability change. JSON
		// keeps scope and foreign identifiers separate without custom delimiters.
		signature: JSON.stringify([
			supportsSourceScopedBatches,
			includeSubagents,
			entries,
		]),
	};
};

/**
 * The core refuses a single import job above this many selected sessions. Keep
 * the same ceiling in Select all so the refusal arrives before a preview is
 * built, rather than as a start failure after the user has waited.
 */
export const MAX_IMPORT_SESSIONS = 5000;

/**
 * A preview can add descendants, never replace a pick. Walk from the picked
 * roots per source, not by bare ID or response order: a disconnected cycle,
 * a sibling from a different project, or a count-only legacy response cannot
 * authorize a wider write. Start sends the resulting IDs, not a fresh expansion.
 */
export function reviewedScope(
	scope: ReturnType<typeof importSelectionScope>,
	preview: ImportPreview,
	expandable: ReadonlySet<string>,
): (typeof scope & { request: ImportStartRequest }) | null {
	const { request } = scope;
	// Even an unchanged ID list can now resolve to a different transcript. Only
	// the serving core can pin the snapshot reviewed with expansion enabled.
	if (request.includeSubagents && !preview.previewToken?.trim()) return null;
	// A legacy count-only preview can approve only the unchanged parent IDs.
	if (!request.includeSubagents && !preview.sessions)
		return preview.totalSessions === scope.count ? scope : null;
	if (!preview.sessions || preview.sessions.length !== preview.totalSessions)
		return null;
	const groups = new Map(
		request.sources.map((name) => [
			name,
			{
				ids: new Set<string>(),
				children: new Map<string, string[]>(),
			},
		]),
	);
	for (const row of preview.sessions) {
		const group = groups.get(row.source);
		if (
			!group ||
			typeof row.sourceId !== "string" ||
			!row.sourceId.trim() ||
			group.ids.has(row.sourceId)
		)
			return null;
		group.ids.add(row.sourceId);
		if (
			request.includeSubagents &&
			expandable.has(row.source) &&
			row.kind === "subagent" &&
			row.parentSourceId
		) {
			const children = group.children.get(row.parentSourceId) ?? [];
			children.push(row.sourceId);
			group.children.set(row.parentSourceId, children);
		}
	}
	const sessionIds = { ...request.sessionIds };
	for (const [name, { ids, children }] of groups) {
		const reachable = new Set(request.sessionIds[name]);
		// Set iteration visits newly added children and terminates on repeats.
		for (const id of reachable) {
			if (!ids.has(id)) return null;
			for (const child of children.get(id) ?? []) reachable.add(child);
		}
		if (reachable.size !== ids.size) return null;
		sessionIds[name] = [...reachable];
	}
	return {
		...scope,
		count: preview.totalSessions,
		request: {
			...request,
			sessionIds,
			...(request.includeSubagents
				? { previewToken: preview.previewToken }
				: {}),
		},
	};
}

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

/**
 * Append an older page while preserving existing row order and identity.
 * Skipping duplicate `sourceId`s keeps the visible DOM stable if a file's
 * mtime shifted across the cursor boundary between page fetches.
 */
export const mergeSessionPages = (
	existing: ImportSession[],
	incoming: ImportSession[],
): ImportSession[] => {
	if (!incoming.length) return existing;
	if (!existing.length) {
		const seen = new Set<string>();
		return incoming.filter((row) => {
			if (seen.has(row.sourceId)) return false;
			seen.add(row.sourceId);
			return true;
		});
	}
	const seen = new Set(existing.map((row) => row.sourceId));
	const appended: ImportSession[] = [];
	for (const row of incoming) {
		if (seen.has(row.sourceId)) continue;
		seen.add(row.sourceId);
		appended.push(row);
	}
	return appended.length ? [...existing, ...appended] : existing;
};
