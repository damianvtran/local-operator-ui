/**
 * Settings → Import conversations: coordinate read-only discovery and review,
 * then start exactly the explicit selection the user approved.
 */

import { DesktopControlError } from "@shared/api/local-operator/desktop-api";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import type { FC } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ImportSettingsView } from "./import-settings-view";
import type { ImportIssue, ImportJobIssue } from "./import-settings-view";
import {
	IMPORT_SESSIONS_PAGE_SIZE,
	cancelImport,
	checkImportSessions,
	fetchImportJob,
	fetchImportSessions,
	fetchImportSources,
	previewImport,
	startImport,
} from "./imports-api";
import type {
	ImportPreview,
	ImportProgress,
	ImportResult,
	ImportSession,
	ImportSource,
	ImportSourceName,
} from "./imports-api";
import {
	EMPTY_IMPORT_IDS,
	MAX_IMPORT_SESSIONS,
	filterSessions,
	importSelectionScope,
	isImportableSession,
	mergeSessionPages,
	reviewedScope,
	selectAllWithinCap,
} from "./imports-model";
import type { ImportSelection } from "./imports-model";

type SessionRead = {
	sessions: ImportSession[];
	// Only an entire inventory from one consistent response can stand in for
	// a server search. Appended pages can straddle a change in the store.
	completeInventory?: boolean;
	issue: ImportIssue | null;
	// Previous picks are for display and removal only, never approval.
	retained?: ImportSession[];
	// Selected IDs confirmed importable in this scan revision (including older
	// pages reconciled via `imports.check` or selected from server search).
	verifiedIds?: ReadonlySet<string>;
	hasMore: boolean;
	nextCursor: string | null;
	totalCount: number | null;
	paginated: boolean;
	loadingMore: boolean;
	loadMoreIssue: ImportIssue | null;
};
type PickSnapshot = {
	source: ImportSource;
	byId: Map<string, ImportSession>;
};
type SourceScan = {
	locale: string;
	revision: number;
	sources: ImportSource[];
	supportsSourceScopedBatches: boolean;
	supportsSessionPagination: boolean;
	issue: ImportIssue | null;
	checked: ReadonlyMap<ImportSourceName, SessionRead>;
};
type SearchView = {
	revision: number;
	source: ImportSourceName;
	query: string;
	read: SessionRead;
};
type Review = {
	revision: number;
	signature: string;
	preview: ImportPreview | null;
	issue: ImportIssue | null;
};

const NO_SOURCES: ImportSource[] = [];
const NO_SESSIONS: ImportSession[] = [];
const SEARCH_DEBOUNCE_MS = 200;

const reason = (error: unknown): string =>
	error instanceof Error ? error.message : String(error);

const emptyRead = (overrides: Partial<SessionRead> = {}): SessionRead => ({
	sessions: [],
	issue: null,
	hasMore: false,
	nextCursor: null,
	totalCount: null,
	paginated: false,
	loadingMore: false,
	loadMoreIssue: null,
	...overrides,
});

const sessionError = (sourceLabel: string, detail?: string): ImportIssue => ({
	message: t("ui.settings.imports.error_sessions", {
		source: sourceLabel,
		reason: "",
	}).trim(),
	detail,
});

const retainedPicks = (
	previous: PickSnapshot | undefined,
	verified: ReadonlySet<string>,
	ids?: ReadonlySet<string>,
): ImportSession[] | undefined => {
	if (!previous) return undefined;
	const rows = [...previous.byId.values()].filter(
		(row) => (!ids || ids.has(row.sourceId)) && !verified.has(row.sourceId),
	);
	return rows.length ? rows : undefined;
};

const readSessions = async (
	source: ImportSource | undefined,
	previous?: PickSnapshot,
	options?: { limit?: number; query?: string },
): Promise<SessionRead> => {
	let sessions: ImportSession[] = [];
	let detail: string | undefined;
	let hasMore = false;
	let nextCursor: string | null = null;
	let totalCount: number | null = null;
	let paginated = false;
	if (source) {
		if (!source.detected) return emptyRead();
		try {
			const read = options
				? await fetchImportSessions(source.source, options)
				: await fetchImportSessions(source.source);
			sessions = read.sessions;
			hasMore = read.hasMore ?? false;
			nextCursor = read.nextCursor ?? null;
			totalCount = read.totalCount ?? null;
			paginated = read.paginated ?? false;
			if (read.complete) {
				return emptyRead({
					sessions,
					completeInventory:
						!options?.query &&
						paginated &&
						!hasMore &&
						!nextCursor &&
						totalCount === sessions.length,
					hasMore,
					nextCursor,
					totalCount,
					paginated,
				});
			}
		} catch (cause) {
			detail = reason(cause);
		}
	}
	// A short list can still prove the presence of readable siblings. Keep
	// only the missing picks from the last read, not its unselected rows.
	const fresh = new Set(
		sessions.filter(isImportableSession).map((row) => row.sourceId),
	);
	return emptyRead({
		sessions,
		retained: retainedPicks(previous, fresh),
		hasMore,
		nextCursor,
		totalCount,
		paginated,
		issue: sessionError(source?.label ?? previous?.source.label ?? "", detail),
	});
};

type ReconciledSource = {
	name: ImportSourceName;
	ids: ReadonlySet<string>;
	source: ImportSource | undefined;
	read: SessionRead | null;
	storeInChecked: boolean;
	verifiedIds: ReadonlySet<string>;
	freshRows: ImportSession[];
	complete: boolean;
	omitted: ImportSource | undefined;
};

const reconcilePaginatedSource = async (
	name: ImportSourceName,
	ids: ReadonlySet<string>,
	source: ImportSource | undefined,
	previous: PickSnapshot | undefined,
	isActive: boolean,
): Promise<ReconciledSource> => {
	if (!source) {
		return {
			name,
			ids,
			source,
			read: emptyRead({
				retained: retainedPicks(previous, EMPTY_IMPORT_IDS, ids),
				verifiedIds: EMPTY_IMPORT_IDS,
				issue: sessionError(previous?.source.label ?? name),
			}),
			storeInChecked: true,
			verifiedIds: EMPTY_IMPORT_IDS,
			freshRows: [],
			complete: false,
			omitted: previous?.source,
		};
	}
	if (!source.detected) {
		return {
			name,
			ids,
			source,
			read: emptyRead(),
			storeInChecked: isActive,
			verifiedIds: EMPTY_IMPORT_IDS,
			freshRows: [],
			complete: true,
			omitted: undefined,
		};
	}
	if (!isActive) {
		// Inactive selected sources reconcile in O(K) without fetching a browse
		// page until the user actually switches to that harness.
		try {
			const check = await checkImportSessions(name, [...ids]);
			const verifiedIds = new Set(
				check.sessions.filter(isImportableSession).map((row) => row.sourceId),
			);
			if (check.complete) {
				return {
					name,
					ids,
					source,
					read: null,
					storeInChecked: false,
					verifiedIds,
					freshRows: check.sessions,
					complete: true,
					omitted: undefined,
				};
			}
			const hasUnverified = [...ids].some((id) => !verifiedIds.has(id));
			return {
				name,
				ids,
				source,
				read: hasUnverified
					? emptyRead({
							// Keep verified sessions from the partial check visible and
							// clearable alongside unverified retained picks on switch.
							sessions: check.sessions,
							retained: retainedPicks(previous, verifiedIds, ids),
							verifiedIds,
							issue: sessionError(source.label),
						})
					: null,
				storeInChecked: hasUnverified,
				verifiedIds,
				freshRows: check.sessions,
				complete: false,
				omitted: undefined,
			};
		} catch (cause) {
			return {
				name,
				ids,
				source,
				read: emptyRead({
					retained: retainedPicks(previous, EMPTY_IMPORT_IDS, ids),
					verifiedIds: EMPTY_IMPORT_IDS,
					issue: sessionError(source.label, reason(cause)),
				}),
				storeInChecked: true,
				verifiedIds: EMPTY_IMPORT_IDS,
				freshRows: [],
				complete: false,
				omitted: undefined,
			};
		}
	}
	// Active source: fetch page 1 and check only selected IDs absent from page 1.
	let page1: Awaited<ReturnType<typeof fetchImportSessions>>;
	try {
		page1 = await fetchImportSessions(name, {
			limit: IMPORT_SESSIONS_PAGE_SIZE,
		});
	} catch (cause) {
		return {
			name,
			ids,
			source,
			read: emptyRead({
				retained: retainedPicks(previous, EMPTY_IMPORT_IDS, ids),
				verifiedIds: EMPTY_IMPORT_IDS,
				issue: sessionError(source.label, reason(cause)),
			}),
			storeInChecked: true,
			verifiedIds: EMPTY_IMPORT_IDS,
			freshRows: [],
			complete: false,
			omitted: undefined,
		};
	}
	const page1Ids = new Set(page1.sessions.map((row) => row.sourceId));
	const page1Importable = new Set(
		page1.sessions.filter(isImportableSession).map((row) => row.sourceId),
	);
	const unresolved = [...ids].filter((id) => !page1Ids.has(id));
	let checkedSessions: ImportSession[] = [];
	let checkComplete = true;
	let checkDetail: string | undefined;
	if (unresolved.length > 0) {
		try {
			const check = await checkImportSessions(name, unresolved);
			checkedSessions = check.sessions;
			checkComplete = check.complete;
		} catch (cause) {
			checkComplete = false;
			checkDetail = reason(cause);
		}
	}
	const verifiedIds = new Set<string>(page1Importable);
	for (const row of checkedSessions) {
		if (isImportableSession(row)) verifiedIds.add(row.sourceId);
	}
	const allComplete = page1.complete && checkComplete;
	const freshRows = [...page1.sessions, ...checkedSessions];
	return {
		name,
		ids,
		source,
		read: emptyRead({
			sessions: page1.sessions,
			completeInventory:
				allComplete &&
				page1.paginated &&
				!page1.hasMore &&
				!page1.nextCursor &&
				page1.totalCount === page1.sessions.length &&
				!checkedSessions.length,
			retained: allComplete
				? undefined
				: retainedPicks(previous, verifiedIds, ids),
			verifiedIds,
			hasMore: page1.hasMore ?? false,
			nextCursor: page1.nextCursor ?? null,
			totalCount: page1.totalCount ?? null,
			paginated: page1.paginated ?? false,
			issue: allComplete ? null : sessionError(source.label, checkDetail),
		}),
		storeInChecked: true,
		verifiedIds,
		freshRows,
		complete: allComplete,
		omitted: undefined,
	};
};

const withSourceSelection = (
	selection: ImportSelection,
	source: ImportSourceName,
	ids: ReadonlySet<string>,
): ImportSelection => {
	const next = new Map(selection);
	if (ids.size) next.set(source, ids);
	else next.delete(source);
	return next;
};

const settledResult = (
	progress: ImportProgress | null,
): ImportResult | null => {
	if (
		!progress ||
		progress.state === "queued" ||
		progress.state === "running"
	) {
		return null;
	}
	// The poll ID is authoritative. If a job ended without a nested report,
	// keep its partial rows and recovery actions instead of stranding Cancel.
	if (progress.result) return { ...progress.result, jobId: progress.jobId };
	return {
		jobId: progress.jobId,
		state: progress.state,
		sessions: progress.results,
		messages: progress.results.reduce((sum, row) => sum + row.messages, 0),
		compactions: progress.results.reduce(
			(sum, row) => sum + row.compactions,
			0,
		),
		redactions: progress.results.reduce((sum, row) => sum + row.redactions, 0),
		memoryImported: 0,
		memorySkipped: 0,
		memoryReviewPath: "",
		instructionReviewPath: "",
		warnings: progress.warnings,
		error: progress.error,
	};
};

export const ImportSettingsSection: FC = () => {
	const locale = useI18nLocale();
	const [scan, setScan] = useState<SourceScan | null>(null);
	const [sourceRevision, setSourceRevision] = useState(0);
	const [pickedSource, setPickedSource] = useState<ImportSourceName | null>(
		null,
	);
	const pickedSourceRef = useRef<ImportSourceName | null>(null);
	pickedSourceRef.current = pickedSource;
	// One draft and one settled query per source, never an unbounded history of
	// foreign titles. Refresh and locale changes invalidate every settled read.
	// Before discovery, queue typing under null. Once picked, the source owns
	// its draft even while a Refresh is deciding which sources still exist.
	const [drafts, setDrafts] = useState(
		() => new Map<ImportSourceName | null, string>(),
	);
	const query = drafts.get(pickedSource) ?? "";
	const [searchViews, setSearchViews] = useState(
		new Map<ImportSourceName, SearchView>(),
	);
	const immediateSearch = useRef(false);
	const submitSearch = useRef<(() => void) | null>(null);
	const firstPages = useRef(new Map<ImportSourceName, Promise<SessionRead>>());
	const [includeSubagents, setIncludeSubagents] = useState(false);
	const [selection, setSelection] = useState<ImportSelection>(() => new Map());
	const selectionRef = useRef(selection);
	const reviewGeneration = useRef(0);
	const [reviewRevision, setReviewRevision] = useState(0);
	const [review, setReview] = useState<Review | null>(null);
	const [starting, setStarting] = useState(false);
	const [progress, setProgress] = useState<ImportProgress | null>(null);
	const [approvedScope, setApprovedScope] = useState<{
		sources: ImportSourceName[];
		count: number;
	} | null>(null);
	const [jobIssue, setJobIssue] = useState<ImportJobIssue | null>(null);
	const [cancelling, setCancelling] = useState(false);
	const [selectionNotice, setSelectionNotice] = useState<string | null>(null);
	const [pollAttempt, setPollAttempt] = useState(0);
	// React's disabled state only applies after rendering. The refs close the
	// same-frame double click window before either write has been acknowledged.
	const jobLocked = useRef(false);
	const cancelRequested = useRef<string | null>(null);
	const loadingMoreKeysRef = useRef(new Set<string>());
	// Per-scan-revision set of session IDs verified importable via server search,
	// so picking a search hit while browse page 1 is still in flight preserves
	// verification once page 1 settles.
	const searchVerifiedBySourceRef = useRef(
		new Map<ImportSourceName, Set<string>>(),
	);
	const mountedRef = useRef(true);
	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);
	const picks = useRef(new Map<ImportSourceName, PickSnapshot>());

	const sources = scan?.sources ?? NO_SOURCES;
	const active = sources.find((source) => source.source === pickedSource);
	const activeSource = active?.source ?? null;
	const activeLabel = active?.label ?? "";
	const activeDetected = active?.detected === true;
	const discovering =
		scan?.revision !== sourceRevision || scan.locale !== locale;
	const supportsSourceScopedBatches =
		scan?.supportsSourceScopedBatches === true;
	const supportsSessionPagination = scan?.supportsSessionPagination === true;
	const searchView = activeSource ? searchViews.get(activeSource) : null;
	const trimmedQuery = query.trim();
	const browseRead = activeSource ? scan?.checked.get(activeSource) : null;
	const serverFiltered = Boolean(
		supportsSessionPagination && trimmedQuery && !browseRead?.completeInventory,
	);
	const serverSearchActive = Boolean(
		serverFiltered && activeDetected && !discovering && !scan?.issue,
	);
	const matchingSearchView =
		serverSearchActive &&
		searchView &&
		searchView.revision === scan?.revision &&
		searchView.source === activeSource &&
		searchView.query === trimmedQuery
			? searchView
			: null;
	const searching = Boolean(serverSearchActive && !matchingSearchView);
	const activeRead = matchingSearchView?.read ?? browseRead;
	// Provisional hits are display-only until the server confirms the query.
	// Do not attribute old, unrelated titles to a new search.
	const displayRead =
		searching && searchView && trimmedQuery.startsWith(searchView.query)
			? searchView.read
			: activeRead;
	const loadingSessions = Boolean(
		!discovering &&
			activeDetected &&
			!scan?.issue &&
			!displayRead &&
			!searching,
	);
	const sessions = useMemo(() => {
		if (discovering || !displayRead || !activeSource) return NO_SESSIONS;
		if (!displayRead.retained?.length) return displayRead.sessions;
		const ids = selection.get(activeSource);
		const retained = displayRead.retained.filter((row) =>
			ids?.has(row.sourceId),
		);
		const stale = new Set(retained.map((row) => row.sourceId));
		return [
			...retained,
			...displayRead.sessions.filter((row) => !stale.has(row.sourceId)),
		];
	}, [activeSource, discovering, displayRead, selection]);
	const upsertPickRows = useCallback(
		(source: ImportSource, rows: readonly ImportSession[]) => {
			const snapshot = picks.current.get(source.source) ?? {
				source,
				byId: new Map<string, ImportSession>(),
			};
			snapshot.source = source;
			for (const row of rows) {
				// Never overwrite a previously importable pick with a downgraded
				// metadata_only/unsupported row during an incomplete refresh.
				if (isImportableSession(row)) snapshot.byId.set(row.sourceId, row);
			}
			picks.current.set(source.source, snapshot);
		},
		[],
	);
	useEffect(() => {
		for (const [name, snapshot] of picks.current) {
			const ids = selection.get(name);
			if (!ids?.size) {
				picks.current.delete(name);
				continue;
			}
			for (const id of snapshot.byId.keys()) {
				if (!ids.has(id)) snapshot.byId.delete(id);
			}
		}
		if (!active || discovering || searching || !activeRead) return;
		const ids = selection.get(active.source);
		if (!ids?.size) return;
		upsertPickRows(
			active,
			sessions.filter((row) => ids.has(row.sourceId)),
		);
	}, [
		selection,
		active,
		discovering,
		searching,
		activeRead,
		sessions,
		upsertPickRows,
	]);
	// Browsing is independent of approval on a modern core. On a legacy core,
	// dormant selections stay checked without ever joining the active request.
	const scopedSource = supportsSourceScopedBatches ? null : activeSource;
	const expandable = useMemo(
		() =>
			new Set(
				sources
					.filter(
						(source) => source.detected && source.supportsSubagentExpansion,
					)
					.map((source) => source.source),
			),
		[sources],
	);
	const effectiveScope = useCallback(
		(picks: ImportSelection) =>
			importSelectionScope(
				picks,
				scopedSource,
				supportsSourceScopedBatches,
				includeSubagents,
			),
		[scopedSource, supportsSourceScopedBatches, includeSubagents],
	);
	const scope = useMemo(
		() => effectiveScope(selection),
		[effectiveScope, selection],
	);
	// The switch controls this batch, not the currently visible rows. Don't
	// silently carry an old opt-in into a new selection or an older runtime.
	const canExpand = scope.count
		? scope.request.sources.some((source) => expandable.has(source))
		: Boolean(activeSource && expandable.has(activeSource));
	useEffect(() => {
		if (!canExpand) setIncludeSubagents(false);
	}, [canExpand]);
	// A source can be inactive while its picks still belong to a mixed job.
	const blocked = useMemo(() => {
		for (const name of scope.request.sources) {
			const read = scan?.checked.get(name);
			if (!read?.issue) continue;
			const available = new Set(
				read.sessions.filter(isImportableSession).map((row) => row.sourceId),
			);
			if (
				scope.request.sessionIds[name]?.some(
					(id) => !available.has(id) && !read.verifiedIds?.has(id),
				)
			) {
				return read.issue;
			}
		}
		return null;
	}, [scope, scan]);
	const currentReview =
		review?.revision === reviewRevision && review.signature === scope.signature
			? review
			: null;
	const preview = currentReview?.preview ?? null;
	const reviewed = useMemo(
		() => preview && reviewedScope(scope, preview, expandable),
		[scope, preview, expandable],
	);
	const previewChanged = preview !== null && !reviewed;
	const overCap = (reviewed ?? scope).count > MAX_IMPORT_SESSIONS;
	const result = useMemo(() => settledResult(progress), [progress]);

	const invalidateReview = useCallback(() => {
		setReviewRevision(++reviewGeneration.current);
		setReview(null);
	}, []);

	const replaceSelection = useCallback(
		(next: ImportSelection) => {
			// Build every mutation from the latest map even before a new render. This
			// also invalidates an approval before an ensuing click can use it.
			selectionRef.current = next;
			if (!next.size) setIncludeSubagents(false);
			setSelection(next);
			invalidateReview();
			setSelectionNotice(null);
			setJobIssue(null);
		},
		[invalidateReview],
	);

	useEffect(() => {
		let live = true;
		searchVerifiedBySourceRef.current.clear();
		firstPages.current.clear();
		setSearchViews(new Map());
		const load = async () => {
			try {
				const {
					sources: discovered,
					supportsSourceScopedBatches,
					supportsSessionPagination = false,
				} = await fetchImportSources();
				if (!live) return;
				const found = [...discovered];
				const checked = new Map<ImportSourceName, SessionRead>();
				if (selectionRef.current.size) {
					// Refresh, unlike switching sources, reconciles missing IDs on
					// every selected source. Short reads from an unavailable service
					// must not silently discard a selection: only successful lists
					// (or a source now reported absent) can prune it.
					const before = selectionRef.current;
					if (supportsSessionPagination) {
						const effectiveFound = [...found];
						for (const name of before.keys()) {
							if (!effectiveFound.some((row) => row.source === name)) {
								const prevSource = picks.current.get(name)?.source;
								if (prevSource) effectiveFound.push(prevSource);
							}
						}
						const currentPicked = pickedSourceRef.current;
						const nextActiveSource = effectiveFound.some(
							(row) => row.source === currentPicked,
						)
							? currentPicked
							: ((
									effectiveFound.find((row) => row.detected) ??
									effectiveFound[0]
								)?.source ?? null);
						const reconciled = await Promise.all(
							[...before].map(([name, ids]) =>
								reconcilePaginatedSource(
									name,
									ids,
									found.find((row) => row.source === name),
									picks.current.get(name),
									name === nextActiveSource,
								),
							),
						);
						if (!live) return;
						let next = before;
						for (const item of reconciled) {
							if (item.omitted) found.push(item.omitted);
							if (item.storeInChecked && item.read)
								checked.set(item.name, item.read);
							let surviving = item.ids;
							if (item.complete) {
								const remaining = new Set(
									[...item.ids].filter((id) => item.verifiedIds.has(id)),
								);
								if (remaining.size !== item.ids.size) {
									next = withSourceSelection(next, item.name, remaining);
								}
								surviving = remaining;
							}
							if (item.source && surviving.size > 0 && item.freshRows.length) {
								upsertPickRows(
									item.source,
									item.freshRows.filter((row) => surviving.has(row.sourceId)),
								);
							}
						}
						if (next !== before) replaceSelection(next);
					} else {
						const reads = await Promise.all(
							[...before].map(async ([name, ids]) => {
								const source = found.find((row) => row.source === name);
								const previous = picks.current.get(name);
								const read = await readSessions(source, previous);
								return {
									name,
									ids,
									read,
									omitted: source ? undefined : previous?.source,
								};
							}),
						);
						if (!live) return;
						let next = before;
						for (const { name, ids, read, omitted } of reads) {
							if (omitted) found.push(omitted);
							checked.set(name, read);
							if (read.issue) continue;
							const available = new Set(
								read.sessions
									.filter(isImportableSession)
									.map((row) => row.sourceId),
							);
							const remaining = new Set(
								[...ids].filter((id) => available.has(id)),
							);
							if (remaining.size !== ids.size)
								next = withSourceSelection(next, name, remaining);
						}
						if (next !== before) replaceSelection(next);
					}
				}
				const current = pickedSourceRef.current;
				const nextPicked = found.some((row) => row.source === current)
					? current
					: ((found.find((row) => row.detected) ?? found[0])?.source ?? null);
				if (current === null && nextPicked !== null) {
					setDrafts((previous) => {
						const queued = previous.get(null);
						if (queued === undefined) return previous;
						const next = new Map(previous);
						next.delete(null);
						return next.set(nextPicked, queued);
					});
				} else if (current !== nextPicked) {
					immediateSearch.current = true;
				}
				pickedSourceRef.current = nextPicked;
				setPickedSource(nextPicked);
				setScan({
					locale,
					revision: sourceRevision,
					sources: found,
					supportsSourceScopedBatches,
					supportsSessionPagination,
					issue: null,
					checked,
				});
			} catch (cause) {
				if (!live) return;
				const checked = new Map<ImportSourceName, SessionRead>();
				for (const [name, snapshot] of picks.current) {
					checked.set(
						name,
						emptyRead({
							retained: [...snapshot.byId.values()],
						}),
					);
				}
				setScan((previous) => ({
					locale,
					revision: sourceRevision,
					sources: previous?.sources ?? NO_SOURCES,
					supportsSourceScopedBatches: false,
					supportsSessionPagination: false,
					issue: {
						message: t("ui.settings.imports.error_sources", {
							reason: "",
						}).trim(),
						detail: reason(cause),
					},
					checked,
				}));
			}
		};
		void load();
		return () => {
			live = false;
		};
	}, [locale, sourceRevision, replaceSelection, upsertPickRows]);

	const scanRevision = scan?.revision ?? null;
	const hasScanIssue = Boolean(scan?.issue);
	const activeChecked = Boolean(
		activeSource && scan?.checked.has(activeSource),
	);
	useEffect(() => {
		if (
			scanRevision === null ||
			discovering ||
			hasScanIssue ||
			!activeDetected ||
			!activeSource ||
			activeChecked
		)
			return;
		let live = true;
		const source: ImportSource = {
			source: activeSource,
			label: activeLabel,
			root: "",
			detected: true,
			sessionCount: null,
			availability: null,
			detail: "",
		};
		const options = supportsSessionPagination
			? { limit: IMPORT_SESSIONS_PAGE_SIZE }
			: undefined;
		// A quick A → B → A switch must not pay twice for the same scan. Keep
		// even an in-flight first page; the subscriber still owns its live check.
		const first =
			firstPages.current.get(activeSource) ??
			readSessions(source, undefined, options);
		firstPages.current.set(activeSource, first);
		void first.then((read) => {
			// Keep the result (including uncertainty) across source switches.
			// Update functionally against the matching revision so rapid source
			// switches never clobber another source's completed fetch, and merge
			// any search-verified picks selected while page 1 was in flight.
			if (!live) return;
			setScan((current) => {
				if (!current || current.revision !== scanRevision) return current;
				if (current.checked.has(source.source)) return current;
				const searchVerified = searchVerifiedBySourceRef.current.get(
					source.source,
				);
				const mergedVerified = searchVerified?.size
					? new Set([...(read.verifiedIds ?? []), ...searchVerified])
					: read.verifiedIds;
				let finalized = read;
				if (read.issue) {
					const fresh = new Set(
						read.sessions
							.filter(isImportableSession)
							.map((row) => row.sourceId),
					);
					finalized = {
						...read,
						retained: retainedPicks(
							picks.current.get(source.source),
							fresh,
							selectionRef.current.get(source.source),
						),
						verifiedIds: mergedVerified,
					};
				} else if (mergedVerified) {
					finalized = { ...read, verifiedIds: mergedVerified };
				}
				return {
					...current,
					checked: new Map(current.checked).set(source.source, finalized),
				};
			});
		});
		return () => {
			live = false;
		};
	}, [
		scanRevision,
		discovering,
		hasScanIssue,
		activeDetected,
		activeSource,
		activeLabel,
		activeChecked,
		supportsSessionPagination,
	]);

	useEffect(() => {
		if (
			!serverSearchActive ||
			!active ||
			scanRevision === null ||
			matchingSearchView
		)
			return;
		let live = true;
		const run = () => {
			if (!live) return;
			submitSearch.current = null;
			clearTimeout(timer);
			void readSessions(active, undefined, {
				limit: IMPORT_SESSIONS_PAGE_SIZE,
				query: trimmedQuery,
			}).then((read) => {
				// A slow response must not resurrect a cleared query, or displace a
				// newer query, source or scan. Navigation cancels only our subscription.
				if (!live) return;
				setSearchViews((current) =>
					new Map(current).set(active.source, {
						revision: scanRevision,
						source: active.source,
						query: trimmedQuery,
						read,
					}),
				);
			});
		};
		// Debounce consecutive keystrokes, not pastes or an explicit Enter.
		const timer = setTimeout(run, SEARCH_DEBOUNCE_MS);
		submitSearch.current = run;
		if (immediateSearch.current) run();
		return () => {
			live = false;
			submitSearch.current = null;
			clearTimeout(timer);
		};
	}, [
		serverSearchActive,
		active,
		scanRevision,
		trimmedQuery,
		matchingSearchView,
	]);

	const recordVerifiedInBrowse = useCallback(
		(source: ImportSourceName, ids: Iterable<string>) => {
			let bag = searchVerifiedBySourceRef.current.get(source);
			if (!bag) {
				bag = new Set<string>();
				searchVerifiedBySourceRef.current.set(source, bag);
			}
			for (const id of ids) bag.add(id);
			setScan((current) => {
				if (!current) return current;
				const existing = current.checked.get(source);
				if (!existing) return current;
				const nextVerified = new Set(existing.verifiedIds);
				let changed = false;
				for (const id of ids) {
					if (!nextVerified.has(id)) {
						nextVerified.add(id);
						changed = true;
					}
				}
				if (!changed) return current;
				const nextChecked = new Map(current.checked);
				nextChecked.set(source, { ...existing, verifiedIds: nextVerified });
				return { ...current, checked: nextChecked };
			});
		},
		[],
	);

	const onLoadMore = useCallback(() => {
		if (
			!scan ||
			discovering ||
			!activeDetected ||
			!activeSource ||
			jobLocked.current ||
			starting
		)
			return;
		const isSearch = Boolean(matchingSearchView);
		const currentRead = isSearch ? matchingSearchView?.read : browseRead;
		if (
			!currentRead ||
			!currentRead.hasMore ||
			!currentRead.nextCursor ||
			currentRead.loadingMore
		)
			return;
		const targetRevision = scan.revision;
		const targetSource = activeSource;
		const targetLabel = activeLabel;
		const targetQuery = matchingSearchView ? matchingSearchView.query : "";
		const targetCursor = currentRead.nextCursor;
		const key = `${targetRevision}:${targetSource}:${targetQuery}:${targetCursor}`;
		if (loadingMoreKeysRef.current.has(key)) return;
		loadingMoreKeysRef.current.add(key);

		const updateTarget = (updater: (existing: SessionRead) => SessionRead) => {
			if (isSearch) {
				setSearchViews((current) => {
					const view = current.get(targetSource);
					if (
						!view ||
						view.revision !== targetRevision ||
						view.query !== targetQuery
					)
						return current;
					return new Map(current).set(targetSource, {
						...view,
						read: updater(view.read),
					});
				});
			} else {
				setScan((current) => {
					if (!current || current.revision !== targetRevision) return current;
					const existing = current.checked.get(targetSource);
					if (!existing) return current;
					const nextChecked = new Map(current.checked);
					nextChecked.set(targetSource, updater(existing));
					return { ...current, checked: nextChecked };
				});
			}
		};

		updateTarget((existing) => ({
			...existing,
			loadingMore: true,
			loadMoreIssue: null,
		}));

		void fetchImportSessions(targetSource, {
			limit: IMPORT_SESSIONS_PAGE_SIZE,
			cursor: targetCursor,
			...(targetQuery ? { query: targetQuery } : {}),
		})
			.then((page) => {
				if (!mountedRef.current) return;
				const cursorStuck =
					page.hasMore &&
					(page.nextCursor === null || page.nextCursor === targetCursor);
				updateTarget((existing) => {
					if (existing.nextCursor !== targetCursor) return existing;
					const complete = !existing.issue && page.complete;
					return {
						...existing,
						sessions: mergeSessionPages(existing.sessions, page.sessions),
						hasMore: cursorStuck ? false : (page.hasMore ?? false),
						nextCursor: cursorStuck ? null : (page.nextCursor ?? null),
						totalCount: page.totalCount ?? existing.totalCount,
						paginated: existing.paginated || (page.paginated ?? false),
						issue: complete
							? null
							: (existing.issue ?? sessionError(targetLabel)),
						loadingMore: false,
						loadMoreIssue: null,
					};
				});
			})
			.catch((cause) => {
				if (!mountedRef.current) return;
				const loadMoreIssue = sessionError(targetLabel, reason(cause));
				updateTarget((existing) =>
					existing.nextCursor !== targetCursor
						? existing
						: {
								...existing,
								loadingMore: false,
								loadMoreIssue,
							},
				);
			})
			.finally(() => {
				loadingMoreKeysRef.current.delete(key);
			});
	}, [
		scan,
		discovering,
		activeDetected,
		activeSource,
		activeLabel,
		starting,
		matchingSearchView,
		browseRead,
	]);

	const onSelectSource = (source: ImportSourceName) => {
		if (jobLocked.current || discovering || source === activeSource) return;
		// Block a same-frame click from approving the old single-source scope.
		if (!supportsSourceScopedBatches) invalidateReview();
		pickedSourceRef.current = source;
		setPickedSource(source);
		immediateSearch.current = true;
		setSelectionNotice(null);
	};

	const capNotice = () =>
		t("ui.settings.imports.selection_limit", { max: MAX_IMPORT_SESSIONS });

	const onToggleSession = (sourceId: string) => {
		const chosen = sessions.find(
			(row) => row.sourceId === sourceId && isImportableSession(row),
		);
		if (
			!active ||
			!activeSource ||
			jobLocked.current ||
			discovering ||
			searching ||
			!chosen
		)
			return;
		const current = selectionRef.current;
		const ids = new Set(current.get(activeSource));
		const adding = !ids.has(sourceId);
		if (adding) {
			if (effectiveScope(current).count >= MAX_IMPORT_SESSIONS) {
				setSelectionNotice(capNotice());
				return;
			}
			ids.add(sourceId);
			upsertPickRows(active, [chosen]);
			if (matchingSearchView) recordVerifiedInBrowse(activeSource, [sourceId]);
		} else {
			ids.delete(sourceId);
		}
		replaceSelection(withSourceSelection(current, activeSource, ids));
	};

	const onSelectAll = () => {
		if (
			!active ||
			!activeSource ||
			jobLocked.current ||
			discovering ||
			searching
		)
			return;
		const current = selectionRef.current;
		const ids = current.get(activeSource) ?? EMPTY_IMPORT_IDS;
		const elsewhere = effectiveScope(current).count - ids.size;
		const next = selectAllWithinCap(
			sessions,
			serverFiltered ? "" : query,
			ids,
			MAX_IMPORT_SESSIONS - elsewhere,
		);
		if (next.selected.size !== ids.size) {
			const added = [...next.selected].filter((id) => !ids.has(id));
			if (added.length) {
				const addedSet = new Set(added);
				upsertPickRows(
					active,
					sessions.filter((row) => addedSet.has(row.sourceId)),
				);
				if (matchingSearchView) recordVerifiedInBrowse(activeSource, added);
			}
			replaceSelection(
				withSourceSelection(current, activeSource, next.selected),
			);
		}
		if (next.capped) setSelectionNotice(capNotice());
	};

	const onClearSelection = () => {
		if (!activeSource || jobLocked.current || discovering || searching) return;
		const current = selectionRef.current;
		const ids = current.get(activeSource);
		if (!ids) return;
		const next = new Set(ids);
		for (const row of filterSessions(sessions, serverFiltered ? "" : query))
			next.delete(row.sourceId);
		if (next.size !== ids.size)
			replaceSelection(withSourceSelection(current, activeSource, next));
	};

	useEffect(() => {
		if (
			!scope.count ||
			(scope.request.includeSubagents && !canExpand) ||
			overCap ||
			blocked ||
			currentReview ||
			discovering ||
			scan?.issue ||
			progress ||
			starting
		)
			return;
		let live = true;
		const isCurrent = () => live && reviewGeneration.current === reviewRevision;
		// Debounce edits to the effective collection. Browsing doesn't restart a
		// modern core's preview; a legacy switch must replace it. Cleanup and
		// the generation check also reject older in-flight reads.
		const timer = setTimeout(async () => {
			if (!isCurrent()) return;
			const identity = { revision: reviewRevision, signature: scope.signature };
			try {
				const value = await previewImport(scope.request);
				if (isCurrent())
					setReview({ ...identity, preview: value, issue: null });
			} catch (cause) {
				if (isCurrent())
					setReview({
						...identity,
						preview: null,
						issue: {
							message: t("ui.settings.imports.error_preview", {
								reason: "",
							}).trim(),
							detail: reason(cause),
						},
					});
			}
		}, 250);
		return () => {
			live = false;
			clearTimeout(timer);
		};
	}, [
		scope,
		canExpand,
		overCap,
		blocked,
		currentReview,
		reviewRevision,
		discovering,
		scan?.issue,
		progress,
		starting,
	]);

	const canImport = Boolean(
		scope.count &&
			!overCap &&
			!blocked &&
			preview &&
			!previewChanged &&
			!discovering &&
			!scan?.issue &&
			!starting &&
			!progress,
	);
	const onImport = async () => {
		if (
			!canImport ||
			!reviewed ||
			jobLocked.current ||
			reviewGeneration.current !== reviewRevision
		)
			return;
		jobLocked.current = true;
		setStarting(true);
		setJobIssue(null);
		setPollAttempt(0);
		try {
			const jobId = await startImport(reviewed.request);
			// Only the approved count and sources survive admission. Polling and
			// retries must never reuse the consumed snapshot handle.
			setApprovedScope({
				sources: reviewed.request.sources,
				count: reviewed.count,
			});
			if (reviewed.request.includeSubagents) setReview(null);
			const now = Date.now() / 1000;
			setProgress({
				jobId,
				state: "queued",
				phase: "queued",
				source: "",
				sessionId: "",
				completed: 0,
				total: reviewed.count,
				results: [],
				warnings: [],
				error: "",
				startedAt: now,
				updatedAt: now,
			});
		} catch (cause) {
			jobLocked.current = false;
			// A 422 invalidates this snapshot; rebuild only the read-only preview.
			// A busy (409) writer leaves the review intact. Both need another click.
			if (
				reviewed.request.includeSubagents &&
				cause instanceof DesktopControlError &&
				cause.status === 422
			) {
				invalidateReview();
			}
			setJobIssue({
				stage: "start",
				message: t("ui.settings.imports.error_start", { reason: "" }).trim(),
				detail: reason(cause),
			});
		} finally {
			setStarting(false);
		}
	};

	const jobId = progress?.jobId ?? null;
	useEffect(() => {
		if (!jobId) return;
		let live = true;
		let timer: ReturnType<typeof setTimeout>;
		const tick = async () => {
			try {
				const next = await fetchImportJob(jobId);
				if (!live) return;
				setJobIssue((current) => (current?.stage === "poll" ? null : current));
				setProgress(next);
				if (next.state === "running" || next.state === "queued")
					timer = setTimeout(tick, 900);
				else setCancelling(false);
			} catch (cause) {
				if (!live) return;
				setJobIssue({
					stage: "poll",
					message: t("ui.settings.imports.error_job", { reason: "" }).trim(),
					detail: reason(cause),
				});
				// A failed read doesn't stop a running backend job.
				timer = setTimeout(tick, 2000);
			}
		};
		timer = setTimeout(tick, pollAttempt > 0 ? 0 : 700);
		return () => {
			live = false;
			clearTimeout(timer);
		};
	}, [jobId, pollAttempt]);

	const onRetryPoll = () => {
		if (!progress || result) return;
		setJobIssue(null);
		setPollAttempt((value) => value + 1);
	};

	const onCancel = async () => {
		if (!progress || result || cancelRequested.current) return;
		cancelRequested.current = progress.jobId;
		setCancelling(true);
		setJobIssue(null);
		try {
			await cancelImport(progress.jobId);
		} catch (cause) {
			if (cancelRequested.current !== progress.jobId) return;
			cancelRequested.current = null;
			setCancelling(false);
			setJobIssue({
				stage: "cancel",
				message: t("ui.settings.imports.error_cancel", { reason: "" }).trim(),
				detail: reason(cause),
			});
		}
	};

	const refresh = () => {
		invalidateReview();
		setSelectionNotice(null);
		setJobIssue(null);
		setSourceRevision((revision) => revision + 1);
	};

	const onRefresh = () => {
		if (!jobLocked.current && !discovering) refresh();
	};

	const onLeaveResult = (retry: boolean) => {
		if (!result || !jobLocked.current) return;
		jobLocked.current = false;
		cancelRequested.current = null;
		setCancelling(false);
		setProgress(null);
		setApprovedScope(null);
		if (!retry) {
			const next = new Map(selectionRef.current);
			// Legacy jobs leave other sources untouched, including their picks.
			for (const source of approvedScope?.sources ?? []) next.delete(source);
			replaceSelection(next);
		}
		// Retry means review the retained IDs again, not write without approval.
		refresh();
	};

	const onCopyPath = useCallback(async (path: string) => {
		try {
			await navigator.clipboard.writeText(path);
			return true;
		} catch {
			return false;
		}
	}, []);

	return (
		<ImportSettingsView
			sources={sources}
			activeSource={activeSource}
			sessions={sessions}
			query={query}
			selection={selection}
			scopeSources={approvedScope?.sources ?? scope.request.sources}
			selectedCount={(approvedScope ?? reviewed ?? scope).count}
			includeSubagents={includeSubagents}
			onIncludeSubagents={
				canExpand
					? (checked) => {
							if (jobLocked.current || discovering) return;
							invalidateReview();
							setJobIssue(null);
							setIncludeSubagents(checked);
						}
					: undefined
			}
			preview={previewChanged ? null : preview}
			previewChanged={previewChanged}
			previewIssue={currentReview?.issue ?? null}
			canImport={canImport}
			discovering={discovering}
			loadingSessions={loadingSessions}
			starting={starting}
			sourceIssue={
				discovering || sessions.length ? null : (scan?.issue ?? null)
			}
			sessionIssue={
				discovering || searching || sessions.length
					? null
					: (activeRead?.issue ?? null)
			}
			jobIssue={jobIssue}
			progress={progress}
			result={result}
			cancelling={cancelling}
			hasMore={Boolean(
				!discovering &&
					!searching &&
					activeRead?.hasMore &&
					activeRead.nextCursor,
			)}
			loadingMore={Boolean(
				!discovering && !searching && activeRead?.loadingMore,
			)}
			loadMoreIssue={
				!discovering && !searching ? (activeRead?.loadMoreIssue ?? null) : null
			}
			totalCount={
				!discovering && !searching ? (activeRead?.totalCount ?? null) : null
			}
			searching={searching}
			serverFiltered={serverFiltered}
			onLoadMore={onLoadMore}
			onSelectSource={onSelectSource}
			onQueryChange={(value) => {
				immediateSearch.current = value.length > query.length + 1;
				setDrafts((previous) => new Map(previous).set(pickedSource, value));
			}}
			onSubmitQuery={() => submitSearch.current?.()}
			onToggleSession={onToggleSession}
			onSelectAll={onSelectAll}
			onClearSelection={onClearSelection}
			onImport={() => void onImport()}
			onCancel={() => void onCancel()}
			onRetryPreview={invalidateReview}
			onRetryPoll={onRetryPoll}
			onImportAnother={() => onLeaveResult(false)}
			onRetryImport={() => onLeaveResult(true)}
			onRefresh={onRefresh}
			selectionNotice={
				overCap
					? capNotice()
					: ((sessions.length ? scan?.issue?.message : null) ??
						blocked?.message ??
						selectionNotice ??
						(!searching && sessions.length
							? activeRead?.issue?.message
							: null) ??
						null)
			}
			onCopyPath={onCopyPath}
		/>
	);
};
