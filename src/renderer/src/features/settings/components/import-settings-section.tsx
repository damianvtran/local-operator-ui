/**
 * Settings → Import conversations: coordinate read-only discovery and review,
 * then start exactly the explicit selection the user approved.
 */

import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import type { FC } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ImportSettingsView } from "./import-settings-view";
import type { ImportIssue, ImportJobIssue } from "./import-settings-view";
import {
	cancelImport,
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
	selectAllWithinCap,
} from "./imports-model";
import type { ImportSelection } from "./imports-model";

type SessionRead = {
	sessions: ImportSession[];
	issue: ImportIssue | null;
	// Previous picks are for display and removal only, never approval.
	retained?: ImportSession[];
};
type PickSnapshot = { source: ImportSource; sessions: ImportSession[] };
type SourceScan = {
	locale: string;
	revision: number;
	sources: ImportSource[];
	supportsSourceScopedBatches: boolean;
	issue: ImportIssue | null;
	checked: ReadonlyMap<ImportSourceName, SessionRead>;
};
type Review = {
	revision: number;
	signature: string;
	preview: ImportPreview | null;
	issue: ImportIssue | null;
};

const NO_SOURCES: ImportSource[] = [];
const NO_SESSIONS: ImportSession[] = [];

const reason = (error: unknown): string =>
	error instanceof Error ? error.message : String(error);

const readSessions = async (
	source: ImportSource | undefined,
	previous?: PickSnapshot,
): Promise<SessionRead> => {
	let sessions: ImportSession[] = [];
	let detail: string | undefined;
	if (source) {
		if (!source.detected) return { sessions, issue: null };
		try {
			const read = await fetchImportSessions(source.source);
			sessions = read.sessions;
			if (read.complete) return { sessions, issue: null };
		} catch (cause) {
			detail = reason(cause);
		}
	}
	// A short list can still prove the presence of readable siblings. Keep
	// only the missing picks from the last read, not its unselected rows.
	const fresh = new Set(
		sessions.filter(isImportableSession).map((row) => row.sourceId),
	);
	const retained = previous?.sessions.filter((row) => !fresh.has(row.sourceId));
	return {
		sessions,
		retained,
		issue: {
			message: t("ui.settings.imports.error_sessions", {
				source: source?.label ?? previous?.source.label ?? "",
				reason: "",
			}).trim(),
			detail,
		},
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
	const [search, setSearch] = useState<{
		source: ImportSourceName | null;
		value: string;
	} | null>(null);
	const [selection, setSelection] = useState<ImportSelection>(() => new Map());
	const selectionRef = useRef(selection);
	const reviewGeneration = useRef(0);
	const [reviewRevision, setReviewRevision] = useState(0);
	const [review, setReview] = useState<Review | null>(null);
	const [starting, setStarting] = useState(false);
	const [progress, setProgress] = useState<ImportProgress | null>(null);
	const [approvedScope, setApprovedScope] = useState<ReturnType<
		typeof importSelectionScope
	> | null>(null);
	const [jobIssue, setJobIssue] = useState<ImportJobIssue | null>(null);
	const [cancelling, setCancelling] = useState(false);
	const [selectionNotice, setSelectionNotice] = useState<string | null>(null);
	const [pollAttempt, setPollAttempt] = useState(0);
	// React's disabled state only applies after rendering. The refs close the
	// same-frame double click window before either write has been acknowledged.
	const jobLocked = useRef(false);
	const cancelRequested = useRef<string | null>(null);
	const picks = useRef(new Map<ImportSourceName, PickSnapshot>());

	const sources = scan?.sources ?? NO_SOURCES;
	const active = sources.find((source) => source.source === pickedSource);
	const activeSource = active?.source ?? null;
	const discovering =
		scan?.revision !== sourceRevision || scan.locale !== locale;
	const inquiry = activeSource ? scan?.checked.get(activeSource) : null;
	const loadingSessions = Boolean(
		!discovering && active?.detected && !scan?.issue && !inquiry,
	);
	const sessions = useMemo(() => {
		if (discovering || !inquiry || !activeSource) return NO_SESSIONS;
		if (!inquiry.retained?.length) return inquiry.sessions;
		const ids = selection.get(activeSource);
		const retained = inquiry.retained.filter((row) => ids?.has(row.sourceId));
		const stale = new Set(retained.map((row) => row.sourceId));
		return [
			...retained,
			...inquiry.sessions.filter((row) => !stale.has(row.sourceId)),
		];
	}, [activeSource, discovering, inquiry, selection]);
	useEffect(() => {
		for (const name of picks.current.keys()) {
			if (!selection.has(name)) picks.current.delete(name);
		}
		if (!active || discovering || !inquiry) return;
		const ids = selection.get(active.source);
		if (ids)
			picks.current.set(active.source, {
				source: active,
				sessions: sessions.filter((row) => ids.has(row.sourceId)),
			});
	}, [selection, active, discovering, inquiry, sessions]);
	const query = search?.source === activeSource ? search.value : "";
	const supportsSourceScopedBatches =
		scan?.supportsSourceScopedBatches === true;
	// Browsing is independent of approval on a modern core. On a legacy core,
	// dormant selections stay checked without ever joining the active request.
	const scopedSource = supportsSourceScopedBatches ? null : activeSource;
	const effectiveScope = useCallback(
		(picks: ImportSelection) =>
			importSelectionScope(picks, scopedSource, supportsSourceScopedBatches),
		[scopedSource, supportsSourceScopedBatches],
	);
	const scope = useMemo(
		() => effectiveScope(selection),
		[effectiveScope, selection],
	);
	const overCap = scope.count > MAX_IMPORT_SESSIONS;
	// A source can be inactive while its picks still belong to a mixed job.
	const blocked = useMemo(() => {
		for (const name of scope.request.sources) {
			const read = scan?.checked.get(name);
			if (!read?.issue) continue;
			const available = new Set(
				read.sessions.filter(isImportableSession).map((row) => row.sourceId),
			);
			if (scope.request.sessionIds[name]?.some((id) => !available.has(id)))
				return read.issue;
		}
		return null;
	}, [scope, scan]);
	const currentReview =
		review?.revision === reviewRevision && review.signature === scope.signature
			? review
			: null;
	const preview = currentReview?.preview ?? null;
	const previewChanged =
		preview !== null && preview.totalSessions !== scope.count;
	const result = useMemo(() => settledResult(progress), [progress]);

	const invalidateReview = useCallback(() => {
		setReviewRevision(++reviewGeneration.current);
	}, []);

	const replaceSelection = useCallback(
		(next: ImportSelection) => {
			// Build every mutation from the latest map even before a new render. This
			// also invalidates an approval before an ensuing click can use it.
			selectionRef.current = next;
			setSelection(next);
			invalidateReview();
			setSelectionNotice(null);
			setJobIssue(null);
		},
		[invalidateReview],
	);

	useEffect(() => {
		let live = true;
		const load = async () => {
			try {
				const { sources: discovered, supportsSourceScopedBatches } =
					await fetchImportSources();
				if (!live) return;
				const found = [...discovered];
				const checked = new Map<ImportSourceName, SessionRead>();
				if (selectionRef.current.size) {
					// Refresh, unlike switching sources, reconciles missing IDs on
					// every selected source. Short reads from an unavailable service
					// must not silently discard a selection: only successful lists
					// (or a source now reported absent) can prune it.
					const before = selectionRef.current;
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
				setPickedSource((current) =>
					found.some((row) => row.source === current)
						? current
						: ((found.find((row) => row.detected) ?? found[0])?.source ?? null),
				);
				setScan({
					locale,
					revision: sourceRevision,
					sources: found,
					supportsSourceScopedBatches,
					issue: null,
					checked,
				});
			} catch (cause) {
				if (!live) return;
				const checked = new Map<ImportSourceName, SessionRead>();
				for (const [name, snapshot] of picks.current) {
					checked.set(name, {
						sessions: [],
						retained: snapshot.sessions,
						issue: null,
					});
				}
				setScan((previous) => ({
					locale,
					revision: sourceRevision,
					sources: previous?.sources ?? NO_SOURCES,
					supportsSourceScopedBatches: false,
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
	}, [locale, sourceRevision, replaceSelection]);

	useEffect(() => {
		if (
			!scan ||
			discovering ||
			scan.issue ||
			!active?.detected ||
			scan.checked.has(active.source)
		)
			return;
		let live = true;
		void readSessions(active, picks.current.get(active.source)).then((read) => {
			// Keep the result (including uncertainty) across source switches.
			// Refresh replaces the entire scan and rechecks every selected ID.
			if (live)
				setScan({
					...scan,
					checked: new Map(scan.checked).set(active.source, read),
				});
		});
		return () => {
			live = false;
		};
	}, [scan, discovering, active]);

	const onSelectSource = (source: ImportSourceName) => {
		if (jobLocked.current || discovering || source === activeSource) return;
		// Block a same-frame click from approving the old single-source scope.
		if (!supportsSourceScopedBatches) invalidateReview();
		setPickedSource(source);
		setSearch(null);
		setSelectionNotice(null);
	};

	const capNotice = () =>
		t("ui.settings.imports.selection_limit", { max: MAX_IMPORT_SESSIONS });

	const onToggleSession = (sourceId: string) => {
		if (
			!activeSource ||
			jobLocked.current ||
			discovering ||
			!sessions.some(
				(row) => row.sourceId === sourceId && isImportableSession(row),
			)
		)
			return;
		const current = selectionRef.current;
		const ids = new Set(current.get(activeSource));
		if (ids.has(sourceId)) ids.delete(sourceId);
		else {
			if (effectiveScope(current).count >= MAX_IMPORT_SESSIONS) {
				setSelectionNotice(capNotice());
				return;
			}
			ids.add(sourceId);
		}
		replaceSelection(withSourceSelection(current, activeSource, ids));
	};

	const onSelectAll = () => {
		if (!activeSource || jobLocked.current || discovering) return;
		const current = selectionRef.current;
		const ids = current.get(activeSource) ?? EMPTY_IMPORT_IDS;
		const elsewhere = effectiveScope(current).count - ids.size;
		const next = selectAllWithinCap(
			sessions,
			query,
			ids,
			MAX_IMPORT_SESSIONS - elsewhere,
		);
		if (next.selected.size !== ids.size) {
			replaceSelection(
				withSourceSelection(current, activeSource, next.selected),
			);
		}
		if (next.capped) setSelectionNotice(capNotice());
	};

	const onClearSelection = () => {
		if (!activeSource || jobLocked.current || discovering) return;
		const current = selectionRef.current;
		const ids = current.get(activeSource);
		if (!ids) return;
		const next = new Set(ids);
		for (const row of filterSessions(sessions, query))
			next.delete(row.sourceId);
		if (next.size !== ids.size)
			replaceSelection(withSourceSelection(current, activeSource, next));
	};

	useEffect(() => {
		if (
			!scope.count ||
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
			jobLocked.current ||
			reviewGeneration.current !== reviewRevision
		)
			return;
		jobLocked.current = true;
		setStarting(true);
		setJobIssue(null);
		setPollAttempt(0);
		try {
			const jobId = await startImport(scope.request);
			// Keep the approved scope while polling, even if a locale rescan
			// discovers different sources or capabilities behind the result.
			setApprovedScope(scope);
			const now = Date.now() / 1000;
			setProgress({
				jobId,
				state: "queued",
				phase: "queued",
				source: "",
				sessionId: "",
				completed: 0,
				total: scope.count,
				results: [],
				warnings: [],
				error: "",
				startedAt: now,
				updatedAt: now,
			});
		} catch (cause) {
			jobLocked.current = false;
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
			for (const source of approvedScope?.request.sources ?? [])
				next.delete(source);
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
			scopeSources={(approvedScope ?? scope).request.sources}
			selectedCount={(approvedScope ?? scope).count}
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
				discovering || sessions.length ? null : (inquiry?.issue ?? null)
			}
			jobIssue={jobIssue}
			progress={progress}
			result={result}
			cancelling={cancelling}
			onSelectSource={onSelectSource}
			onQueryChange={(value) => setSearch({ source: activeSource, value })}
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
						(sessions.length ? inquiry?.issue?.message : null) ??
						null)
			}
			onCopyPath={onCopyPath}
		/>
	);
};
