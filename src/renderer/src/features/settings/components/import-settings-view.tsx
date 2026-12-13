/**
 * The presentational half of Settings -> Import conversations.
 *
 * It owns no data access and no selection policy: every state arrives as a prop,
 * every transition leaves through a callback. That is what lets Storybook paint
 * the loading/empty/error/populated/preview/progress/result frames from the same
 * component the shipped Settings page mounts, rather than a second mock of it.
 *
 * The preview is read-only. The adjacent Import button is the single write
 * approval and the coordinator owns its gate.
 */

import {
	Button,
	Checkbox,
	Input,
	Progress,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@shared/components/ui";
import {
	formatDate,
	formatList,
	formatNumber,
	t,
	textDirectionFor,
	userTextDir,
} from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { Check, Copy, RefreshCw, Search, TriangleAlert } from "lucide-react";
import type { FC, ReactNode } from "react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type {
	ImportOutcome,
	ImportPreview,
	ImportProgress,
	ImportResult,
	ImportSession,
	ImportSessionResult,
	ImportSource,
	ImportSourceName,
	ImportWarning,
} from "./imports-api";
import type { ImportSelection } from "./imports-model";
import {
	EMPTY_IMPORT_IDS,
	filterSessions,
	isImportableSession,
	sessionLabel,
} from "./imports-model";
import { SettingsSection } from "./settings-section";

const CANCEL_WARNING = /cancel/i;

export type ImportIssue = { message: string; detail?: string };
export type ImportJobIssue = ImportIssue & {
	stage: "start" | "poll" | "cancel";
};

export type ImportSettingsViewProps = {
	sources: ImportSource[];
	activeSource: ImportSourceName | null;
	sessions: ImportSession[];
	query: string;
	selection: ImportSelection;
	scopeSources: readonly ImportSourceName[];
	selectedCount: number;
	preview: ImportPreview | null;
	previewChanged: boolean;
	previewIssue: ImportIssue | null;
	canImport: boolean;
	discovering: boolean;
	loadingSessions: boolean;
	starting: boolean;
	sourceIssue: ImportIssue | null;
	sessionIssue: ImportIssue | null;
	jobIssue: ImportJobIssue | null;
	progress: ImportProgress | null;
	result: ImportResult | null;
	cancelling: boolean;
	onSelectSource: (source: ImportSourceName) => void;
	onQueryChange: (value: string) => void;
	onToggleSession: (sourceId: string) => void;
	onSelectAll: () => void;
	onClearSelection: () => void;
	onImport: () => void;
	onCancel: () => void;
	onRetryPreview: () => void;
	onRetryPoll: () => void;
	onImportAnother: () => void;
	onRetryImport: () => void;
	onRefresh: () => void;
	selectionNotice: string | null;
	onCopyPath: (path: string) => Promise<boolean>;
	hasMore?: boolean;
	loadingMore?: boolean;
	loadMoreIssue?: ImportIssue | null;
	totalCount?: number | null;
	searching?: boolean;
	serverFiltered?: boolean;
	onLoadMore?: () => void;
};

const stateKey = (value: ImportProgress["state"]) => {
	switch (value) {
		case "queued":
			return "ui.settings.imports.state_queued";
		case "done":
			return "ui.settings.imports.state_done";
		case "failed":
			return "ui.settings.imports.state_failed";
		case "cancelled":
			return "ui.settings.imports.state_cancelled";
		default:
			return "ui.settings.imports.state_running";
	}
};

const phaseKey = (value: string) => {
	switch (value) {
		case "selecting":
			return "ui.settings.imports.phase_selecting";
		case "memory":
			return "ui.settings.imports.phase_memory";
		case "done":
			return "ui.settings.imports.phase_done";
		case "cancelled":
			return "ui.settings.imports.phase_cancelled";
		case "queued":
			return "ui.settings.imports.phase_queued";
		default:
			return "ui.settings.imports.phase_importing";
	}
};

const outcomeKey = (value: ImportOutcome) => {
	switch (value) {
		case "resumed":
			return "ui.settings.imports.outcome_resumed";
		case "skipped_already_imported":
			return "ui.settings.imports.outcome_skipped";
		case "metadata_only":
			return "ui.settings.imports.outcome_metadata";
		case "failed":
			return "ui.settings.imports.outcome_failed";
		case "cancelled":
			return "ui.settings.imports.outcome_cancelled";
		default:
			return "ui.settings.imports.outcome_imported";
	}
};

const reportedOutcome = (
	row: ImportSessionResult,
	jobCancelled: boolean,
): ImportOutcome =>
	jobCancelled &&
	row.outcome === "failed" &&
	row.warnings.some((warning) => CANCEL_WARNING.test(warning))
		? "cancelled"
		: row.outcome;

const outcomeOrder: readonly ImportOutcome[] = [
	"imported",
	"resumed",
	"skipped_already_imported",
	"metadata_only",
	"failed",
	"cancelled",
];

const sourceLabel = (sources: ImportSource[], name: string): string =>
	sources.find((source) => source.source === name)?.label ?? name;

const rowKey = (source: string, id: string) => JSON.stringify([source, id]);

/** Nearest vertically scrollable ancestor for the lazy-pagination sentinel. */
const findScrollRoot = (node: HTMLElement | null): HTMLElement | null => {
	const view = node?.ownerDocument.defaultView;
	if (!view) return null;
	let parent = node.parentElement;
	while (
		parent &&
		parent !== node.ownerDocument.body &&
		parent !== node.ownerDocument.documentElement
	) {
		const overflowY = view.getComputedStyle(parent).overflowY;
		if (overflowY === "auto" || overflowY === "scroll") return parent;
		parent = parent.parentElement;
	}
	return null;
};

// Stay below the host scroller's 24px top cue rather than masking the action.
const actionBand =
	"sticky top-6 z-10 flex min-w-0 flex-col gap-2 bg-canvas py-2";
const actionLine =
	"flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-2";
const actionButton = "h-auto min-h-8 max-w-full whitespace-normal py-1.5";

const Details: FC<{ children: ReactNode; label?: string }> = ({
	children,
	label,
}) => (
	<details className="min-w-0">
		<summary className="w-fit max-w-full cursor-pointer rounded-sm py-1 text-body-sm text-ink-muted hover:text-ink">
			{label ?? t("ui.settings.imports.details")}
		</summary>
		<div className="flex min-w-0 flex-col gap-2 pt-1 pb-2 text-body-sm text-ink-muted">
			{children}
		</div>
	</details>
);

const IssueLine: FC<{
	issue: ImportIssue;
	onRetry?: () => void;
	retryDisabled?: boolean;
}> = ({ issue, onRetry, retryDisabled }) => (
	<div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
		<p
			role="alert"
			className="min-w-0 text-body-sm text-warning [overflow-wrap:anywhere]"
		>
			{issue.message}
		</p>
		{onRetry && (
			<Button
				variant="ghost"
				size="sm"
				className={actionButton}
				onClick={onRetry}
				disabled={retryDisabled}
			>
				{t("ui.settings.imports.retry")}
			</Button>
		)}
	</div>
);

const IssueDetails: FC<{ issue: ImportIssue | null }> = ({ issue }) =>
	issue?.detail ? (
		<Details>
			<p className="[overflow-wrap:anywhere]" dir="auto">
				{issue.detail}
			</p>
		</Details>
	) : null;

const ReviewPath: FC<{
	path: string;
	label: string;
	sourceLabel?: string;
	onCopyPath: (path: string) => Promise<boolean>;
}> = ({ path, label, sourceLabel, onCopyPath }) => {
	const [copied, setCopied] = useState(false);
	const labelId = useId();
	return (
		<div className="flex min-w-0 flex-col gap-1">
			<div className="flex flex-wrap items-center gap-x-3 gap-y-1">
				<span id={labelId} className="text-ink">
					{label}
					{sourceLabel && (
						<>
							{" · "}
							<bdi>{sourceLabel}</bdi>
						</>
					)}
				</span>
				<Button
					variant="ghost"
					size="sm"
					aria-describedby={labelId}
					onClick={() => {
						void onCopyPath(path).then(setCopied);
					}}
				>
					{copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
					{t(
						copied
							? "ui.settings.imports.copied"
							: "ui.settings.imports.copy_path",
					)}
				</Button>
			</div>
			<p className="font-mono text-meta [overflow-wrap:anywhere]" dir="ltr">
				{path}
			</p>
		</div>
	);
};

const WarningRows: FC<{
	warnings: ImportWarning[];
	sources: ImportSource[];
}> = ({ warnings, sources }) => (
	<ul className="flex min-w-0 flex-col gap-1">
		{warnings.map((warning, index) => (
			<li
				key={JSON.stringify([
					warning.source,
					warning.sessionId,
					warning.code,
					index,
				])}
				className="text-warning [overflow-wrap:anywhere]"
			>
				{warning.source && (
					<>
						<bdi>{sourceLabel(sources, warning.source)}</bdi>
						{": "}
					</>
				)}
				<bdi>{warning.message}</bdi>
			</li>
		))}
	</ul>
);

const SessionChoice: FC<{
	session: ImportSession;
	checked: boolean;
	locked: boolean;
	onToggle: () => void;
}> = ({ session, checked, locked, onToggle }) => {
	const titleId = useId();
	const noteId = useId();
	const available = isImportableSession(session);
	const stamp = session.updatedTs || session.createdTs;
	const note = !available
		? t(
				session.availability === "metadata_only"
					? "ui.settings.imports.session_index_only"
					: "ui.settings.imports.availability_unsupported",
			)
		: stamp > 0
			? formatDate(new Date(stamp * 1000), { dateStyle: "medium" })
			: null;
	return (
		<li
			className={cn(
				"relative rounded-sm",
				checked && "bg-row-selected",
				!checked && available && !locked && "hover:bg-row-hover",
			)}
		>
			{/* Move the shared check paint inside one full-width checkbox. The
			    overlaid text leaves its entire pointer area (including padding)
			    active and introduces no second focus stop. */}
			<Checkbox
				hitArea="comfortable"
				className="absolute inset-0 size-full justify-start rounded-sm ps-2 pointer-coarse:size-full focus-visible:outline-offset-[-2px]!"
				checked={checked}
				disabled={locked || !available}
				aria-labelledby={titleId}
				aria-describedby={note ? noteId : undefined}
				onCheckedChange={onToggle}
			/>
			<div className="pointer-events-none relative flex min-h-9 min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1 py-2 ps-9 pe-2 pointer-coarse:min-h-11">
				<span
					id={titleId}
					className="min-w-0 flex-1 basis-48 text-start text-body text-ink [overflow-wrap:anywhere]"
				>
					<bdi>{sessionLabel(session)}</bdi>
				</span>
				{note && (
					<span
						id={noteId}
						className={cn(
							"min-w-0 text-meta [overflow-wrap:anywhere]",
							available ? "text-ink-muted tabular-nums" : "text-warning",
						)}
					>
						{note}
					</span>
				)}
			</div>
		</li>
	);
};

export const SessionResultRow: FC<{
	row: ImportSessionResult;
	label?: string;
	/** A cancelled job reports the interrupted session as failed at the core. */
	jobCancelled?: boolean;
}> = ({ row, label = row.source, jobCancelled = false }) => {
	const outcome = reportedOutcome(row, jobCancelled);
	return (
		<li className="flex min-w-0 flex-col gap-1 py-1 text-body-sm [overflow-wrap:anywhere]">
			<div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
				<span className="min-w-0 text-ink">
					<bdi>{label}</bdi>
					{": "}
					<bdi>{row.sourceId}</bdi>
				</span>
				<span
					className={cn(
						"text-meta",
						outcome === "failed"
							? "text-danger"
							: outcome === "cancelled"
								? "text-warning"
								: "text-ink-muted",
					)}
				>
					{t(outcomeKey(outcome))}
				</span>
			</div>
			{/* A skipped row can still identify its existing target; an empty
			    cancelled or failed target is not useful evidence. */}
			{row.targetSessionId &&
				(row.messages > 0 || row.outcome === "skipped_already_imported") && (
					<p className="text-meta text-ink-muted">
						{t("ui.settings.imports.result_target", {
							target: row.targetSessionId,
						})}
					</p>
				)}
			{row.warnings.map((warning) => (
				<p key={warning} className="text-meta text-warning">
					<bdi>{warning}</bdi>
				</p>
			))}
		</li>
	);
};

const ResultRows: FC<{
	rows: ImportSessionResult[];
	sources: ImportSource[];
	cancelled?: boolean;
}> = ({ rows, sources, cancelled }) =>
	rows.length ? (
		<ul className="flex min-w-0 flex-col gap-1">
			{rows.map((row) => (
				<SessionResultRow
					key={rowKey(row.source, row.sourceId)}
					row={row}
					label={sourceLabel(sources, row.source)}
					jobCancelled={cancelled}
				/>
			))}
		</ul>
	) : null;

const PreviewDetails: FC<{
	preview: ImportPreview;
	sources: ImportSource[];
	onCopyPath: (path: string) => Promise<boolean>;
}> = ({ preview, sources, onCopyPath }) => (
	<Details>
		<p>
			{t("ui.settings.imports.session_meta", {
				messages: preview.totalMessages,
				compactions: preview.totalCompactions,
			})}
		</p>
		{preview.warnings.length > 0 && (
			<WarningRows warnings={preview.warnings} sources={sources} />
		)}
		{preview.instructionReviewPaths.map((path) => (
			<ReviewPath
				key={path}
				path={path}
				label={t("ui.settings.imports.review_instructions")}
				onCopyPath={onCopyPath}
			/>
		))}
	</Details>
);

export const ImportSettingsView: FC<ImportSettingsViewProps> = (props) => {
	const {
		sources,
		activeSource,
		sessions,
		query,
		selection,
		scopeSources,
		selectedCount,
		preview,
		previewChanged,
		previewIssue,
		canImport,
		discovering,
		loadingSessions,
		starting,
		sourceIssue,
		sessionIssue,
		jobIssue,
		progress,
		result,
		cancelling,
		onSelectSource,
		onQueryChange,
		onToggleSession,
		onSelectAll,
		onClearSelection,
		onImport,
		onCancel,
		onRetryPreview,
		onRetryPoll,
		onImportAnother,
		onRetryImport,
		onRefresh,
		selectionNotice,
		onCopyPath,
		hasMore = false,
		loadingMore = false,
		loadMoreIssue = null,
		totalCount = null,
		searching = false,
		serverFiltered = false,
		onLoadMore,
	} = props;
	const reviewPaths = result
		? (
				[
					[
						"ui.settings.imports.review_instructions",
						result.instructionReviewPaths,
						result.instructionReviewPath,
					],
					[
						"ui.settings.imports.review_memory",
						result.memoryReviewPaths,
						result.memoryReviewPath,
					],
				] as const
			).flatMap(([label, paths, legacy]) => {
				const entries = Object.entries(paths ?? {});
				// On newer cores the singular path aliases one of the source entries.
				if (!entries.length && legacy) entries.push(["", legacy]);
				return entries.map(([source, path]) => ({ label, source, path }));
			})
		: [];
	const locale = useI18nLocale();
	const direction = textDirectionFor(locale);
	const active = sources.find((source) => source.source === activeSource);
	const selected =
		(activeSource && selection.get(activeSource)) || EMPTY_IMPORT_IDS;
	const visibleSessions = useMemo(
		() => (serverFiltered ? sessions : filterSessions(sessions, query)),
		[query, serverFiltered, sessions],
	);
	const sentinelRef = useRef<HTMLDivElement | null>(null);
	const listRef = useRef<HTMLUListElement | null>(null);
	const paginationRef = useRef<HTMLDivElement | null>(null);
	const pendingFocusRef = useRef<{ prevCount: number } | null>(null);
	const prevLoadingMoreRef = useRef(loadingMore);
	const paginationContextRef = useRef({ activeSource, query });
	if (
		paginationContextRef.current.activeSource !== activeSource ||
		paginationContextRef.current.query !== query
	) {
		paginationContextRef.current = { activeSource, query };
		pendingFocusRef.current = null;
	}
	const onLoadMoreRef = useRef(onLoadMore);
	onLoadMoreRef.current = onLoadMore;
	const handleManualLoadMore = () => {
		if (!onLoadMore) return;
		pendingFocusRef.current = { prevCount: visibleSessions.length };
		// Anchor focus on the footer container before the trigger button unmounts
		// into the loading status, so keyboard focus never drops to document.body.
		paginationRef.current?.focus({ preventScroll: true });
		onLoadMore();
	};
	useEffect(() => {
		const wasLoading = prevLoadingMoreRef.current;
		prevLoadingMoreRef.current = loadingMore;
		const pending = pendingFocusRef.current;
		if (!pending || loadingMore) return;
		if (visibleSessions.length > pending.prevCount) {
			pendingFocusRef.current = null;
			const boxes =
				listRef.current?.querySelectorAll<HTMLElement>('[role="checkbox"]');
			boxes?.[pending.prevCount]?.focus();
			return;
		}
		if (loadMoreIssue) {
			pendingFocusRef.current = null;
			paginationRef.current?.querySelector<HTMLElement>("button")?.focus();
			return;
		}
		if (wasLoading) {
			pendingFocusRef.current = null;
			const boxes =
				listRef.current?.querySelectorAll<HTMLElement>('[role="checkbox"]');
			boxes?.[boxes.length - 1]?.focus();
		}
	}, [loadingMore, visibleSessions.length, loadMoreIssue]);
	const canSelectShown = visibleSessions.some(
		(row) => isImportableSession(row) && !selected.has(row.sourceId),
	);
	const canClearShown = visibleSessions.some((row) =>
		selected.has(row.sourceId),
	);
	const selectedSources = formatList(
		scopeSources.map((name) => sourceLabel(sources, name)),
		locale,
	);
	const browseLocked = starting || discovering;
	const canAutoLoad = Boolean(
		!progress &&
			!result &&
			!discovering &&
			!sourceIssue &&
			!sessionIssue &&
			!loadingSessions &&
			!searching &&
			!starting &&
			visibleSessions.length > 0 &&
			hasMore &&
			!loadingMore &&
			!loadMoreIssue &&
			onLoadMore,
	);
	useEffect(() => {
		if (!canAutoLoad || typeof IntersectionObserver === "undefined") return;
		const target = sentinelRef.current;
		if (!target) return;
		const observer = new IntersectionObserver(
			(entries) => {
				if (entries.some((entry) => entry.isIntersecting)) {
					onLoadMoreRef.current?.();
				}
			},
			{ root: findScrollRoot(target), rootMargin: "240px 0px" },
		);
		observer.observe(target);
		return () => observer.disconnect();
	}, [canAutoLoad]);
	const consequences: string[] = [];
	if (preview && preview.totalMemoryRecords > 0) {
		consequences.push(
			t("ui.settings.imports.preview_memory", {
				records: preview.totalMemoryRecords,
				tokens: formatNumber(preview.projectedMemoryTokens),
			}),
		);
	}
	if (preview?.instructionReviewPaths.length) {
		consequences.push(t("ui.settings.imports.review_instructions"));
	}
	const warningCount =
		preview?.warnings.filter(
			(warning) => warning.code !== "preview_counts_estimated",
		).length ?? 0;
	const hasSources = sources.some((source) => source.detected);
	const browseIssue = sourceIssue ?? sessionIssue;
	const reviewIssue =
		previewIssue ?? (jobIssue?.stage === "start" ? jobIssue : null);
	const progressTotal = progress?.total || selectedCount;
	const progressSource = progress?.source
		? sourceLabel(sources, progress.source)
		: selectedSources;
	const progressCurrent =
		progress?.sessionId &&
		!progress.results.some(
			(row) =>
				row.source === progress.source && row.sourceId === progress.sessionId,
		);
	// A terminal job can be "done" even when nothing was copied. The row
	// outcomes, not the job state or aggregate message count, say what changed.
	const outcomes = new Map<ImportOutcome, number>();
	for (const row of result?.sessions ?? []) {
		const outcome = reportedOutcome(row, result?.state === "cancelled");
		outcomes.set(outcome, (outcomes.get(outcome) ?? 0) + 1);
	}
	const outcomeSummary = outcomeOrder.flatMap((outcome) => {
		const count = outcomes.get(outcome) ?? 0;
		if (count === 0 && (outcomes.size > 0 || outcome !== "imported")) return [];
		// Status first, as a label: several translations are singular per-row
		// adjectives, not a plural phrase that can follow the count.
		return [`${t(outcomeKey(outcome))}: ${formatNumber(count)}`];
	});
	const resultTotal = Math.max(
		selectedCount,
		progressTotal,
		result?.sessions.length ?? 0,
	);
	const unreported = Boolean(result && result.sessions.length < resultTotal);

	return (
		<SettingsSection
			title={t("ui.settings.imports.title")}
			dataTourTag="settings-import-section"
		>
			{!progress && !result && (
				<div className="min-w-0">
					<div className="flex min-w-0 flex-col gap-1 pb-3">
						<div className="flex min-w-0 flex-wrap items-center gap-2">
							{sources.length > 0 && (
								<Select
									dir={direction}
									value={active?.source ?? ""}
									disabled={browseLocked}
									onValueChange={(name) => {
										const source = sources.find((row) => row.source === name);
										if (source) onSelectSource(source.source);
									}}
								>
									<SelectTrigger
										aria-label={t("ui.settings.imports.source_heading")}
										className="w-auto min-w-36 max-w-full"
									>
										<SelectValue>
											{active?.label && <bdi>{active.label}</bdi>}
										</SelectValue>
									</SelectTrigger>
									<SelectContent>
										{sources.map((source) => (
											<SelectItem
												key={source.source}
												value={source.source}
												textValue={source.label}
											>
												<bdi>{source.label}</bdi>
												{!source.detected && (
													<span className="ms-2 text-meta text-ink-muted">
														{t("ui.settings.imports.source_not_found")}
													</span>
												)}
											</SelectItem>
										))}
									</SelectContent>
								</Select>
							)}
							{active?.detected && (
								<div className="relative min-w-0 flex-1 basis-44">
									<Search
										aria-hidden="true"
										size={16}
										className="pointer-events-none absolute top-1/2 start-2.5 -translate-y-1/2 text-ink-dim"
									/>
									<Input
										type="search"
										aria-label={t("ui.settings.imports.search_placeholder")}
										placeholder={t("ui.settings.imports.search_placeholder")}
										value={query}
										maxLength={256}
										dir={userTextDir(query)}
										disabled={
											browseLocked ||
											Boolean(sourceIssue) ||
											(!serverFiltered && Boolean(sessionIssue))
										}
										onChange={(event) => onQueryChange(event.target.value)}
										className="ps-8"
									/>
								</div>
							)}
							<Button
								variant="ghost"
								className={actionButton}
								onClick={onRefresh}
								disabled={browseLocked}
							>
								<RefreshCw aria-hidden="true" />
								{t("ui.settings.imports.refresh")}
							</Button>
						</div>
						{active?.detected && !browseIssue && (
							<div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
								<div className="flex flex-wrap items-center gap-1">
									<Button
										variant="ghost"
										size="sm"
										className={actionButton}
										onClick={onSelectAll}
										disabled={browseLocked || searching || !canSelectShown}
									>
										{t("ui.settings.imports.select_all")}
									</Button>
									<Button
										variant="ghost"
										size="sm"
										className={actionButton}
										onClick={onClearSelection}
										disabled={browseLocked || searching || !canClearShown}
									>
										{t("ui.settings.imports.clear_all")}
									</Button>
								</div>
								{totalCount !== null &&
									hasMore &&
									totalCount > visibleSessions.length &&
									!searching &&
									!loadingSessions &&
									visibleSessions.length > 0 && (
										<span className="px-2 text-meta text-ink-muted tabular-nums">
											{t("ui.settings.imports.shown_count", {
												shown: visibleSessions.length,
												total: Math.max(totalCount, visibleSessions.length),
											})}
										</span>
									)}
							</div>
						)}
					</div>

					<div data-import-actions className={actionBand}>
						<div className={actionLine}>
							<output className="flex min-w-0 flex-1 basis-44 flex-col gap-1 text-body-sm text-ink-muted [overflow-wrap:anywhere]">
								{starting ? (
									t("ui.settings.imports.importing")
								) : discovering ? (
									t("ui.settings.imports.loading_sources")
								) : selectedCount > 0 ? (
									<>
										<span className="text-ink">
											{t("ui.settings.imports.review_scope", {
												sessions: selectedCount,
												sources: selectedSources,
											})}
										</span>
										{!sourceIssue && consequences.length > 0 && (
											<span>
												{t("ui.settings.imports.preview_heading")}
												{": "}
												{formatList(consequences, locale)}
											</span>
										)}
										{!sourceIssue &&
											!reviewIssue &&
											(previewChanged ? (
												<span className="text-warning">
													{t("ui.settings.imports.preview_changed")}
												</span>
											) : !preview && !selectionNotice ? (
												<span>{t("ui.settings.imports.loading_preview")}</span>
											) : warningCount > 0 ? (
												<span className="flex items-center gap-1 text-warning">
													<TriangleAlert
														size={14}
														className="shrink-0"
														aria-hidden="true"
													/>
													{t("ui.settings.imports.warnings_heading", {
														count: warningCount,
													})}
												</span>
											) : null)}
									</>
								) : hasSources && !browseIssue ? (
									t("ui.settings.imports.preview_required")
								) : null}
							</output>
							{selectedCount > 0 && (
								<Button
									data-import-start
									variant="primary"
									className={actionButton}
									onClick={onImport}
									disabled={!canImport}
								>
									{t("ui.settings.imports.import_button", {
										count: selectedCount,
									})}
								</Button>
							)}
						</div>
						{sourceIssue ? (
							<IssueLine issue={sourceIssue} />
						) : (
							reviewIssue && (
								<IssueLine
									issue={reviewIssue}
									onRetry={previewIssue ? onRetryPreview : undefined}
								/>
							)
						)}
						{selectionNotice && (
							<output className="text-body-sm text-warning">
								{selectionNotice}
							</output>
						)}
					</div>

					<div className="flex min-w-0 flex-col gap-2 pt-1">
						<IssueDetails issue={sourceIssue ?? reviewIssue} />
						{preview && !starting && !discovering && !sourceIssue && (
							<PreviewDetails
								preview={preview}
								sources={sources}
								onCopyPath={onCopyPath}
							/>
						)}
						{!discovering &&
							!sourceIssue &&
							(sessionIssue ? (
								<>
									<IssueLine issue={sessionIssue} />
									<IssueDetails issue={sessionIssue} />
								</>
							) : !hasSources ? (
								<p className="text-body-sm text-ink-muted">
									{t("ui.settings.imports.empty_sources")}
								</p>
							) : active && !active.detected ? (
								<p className="text-body-sm text-warning">
									{t("ui.settings.imports.source_not_found")}
								</p>
							) : active &&
								(loadingSessions ||
									(searching && visibleSessions.length === 0)) ? (
								<output className="block text-body-sm text-ink-muted">
									{t("ui.settings.imports.loading_sessions", {
										source: active.label,
									})}
								</output>
							) : active && sessions.length === 0 && !serverFiltered ? (
								<p className="text-body-sm text-ink-muted">
									{t("ui.settings.imports.empty_sessions", {
										source: active.label,
									})}
								</p>
							) : visibleSessions.length === 0 ? (
								<p className="text-body-sm text-ink-muted">
									{t("ui.settings.imports.empty_filter")}
								</p>
							) : (
								<>
									{active && searching && (
										<output className="block text-body-sm text-ink-muted">
											{t("ui.settings.imports.loading_sessions", {
												source: active.label,
											})}
										</output>
									)}
									<div className="min-w-0">
										<ul ref={listRef} className="min-w-0" data-import-sessions>
											{visibleSessions.map((session) => (
												<SessionChoice
													key={rowKey(session.source, session.sourceId)}
													session={session}
													checked={selected.has(session.sourceId)}
													locked={starting || searching}
													onToggle={() => onToggleSession(session.sourceId)}
												/>
											))}
										</ul>
										<div
											ref={sentinelRef}
											aria-hidden="true"
											className="h-px"
										/>
									</div>
									{!searching && (hasMore || loadingMore || loadMoreIssue) && (
										<div
											ref={paginationRef}
											data-import-pagination
											tabIndex={-1}
											className="flex min-h-9 min-w-0 flex-col justify-center gap-1 focus:outline-none"
										>
											{loadMoreIssue ? (
												<>
													<IssueLine
														issue={loadMoreIssue}
														onRetry={handleManualLoadMore}
														retryDisabled={browseLocked}
													/>
													<IssueDetails issue={loadMoreIssue} />
												</>
											) : loadingMore ? (
												<output className="block text-body-sm text-ink-muted">
													{t("ui.settings.imports.loading_more")}
												</output>
											) : hasMore && onLoadMore ? (
												<div className="flex items-center">
													<Button
														variant="ghost"
														size="sm"
														className={actionButton}
														onClick={handleManualLoadMore}
														disabled={browseLocked}
													>
														{t("ui.settings.imports.load_more")}
													</Button>
												</div>
											) : null}
										</div>
									)}
								</>
							))}
					</div>
				</div>
			)}

			{progress && !result && (
				<div className="min-w-0">
					<div data-import-actions className={actionBand}>
						<div className={actionLine}>
							<div className="min-w-0 flex-1 basis-44 [overflow-wrap:anywhere]">
								<h3 className="text-heading text-ink">
									{t("ui.settings.imports.progress_heading")}
								</h3>
								<output className="block text-body-sm text-ink-muted">
									{t("ui.settings.imports.progress_count", {
										completed: progress.completed,
										total: progressTotal,
									})}
									{progressSource && (
										<>
											{" · "}
											<bdi>{progressSource}</bdi>
										</>
									)}
								</output>
							</div>
							<Button
								variant="tonal"
								className={actionButton}
								onClick={onCancel}
								disabled={cancelling}
							>
								{t(
									cancelling
										? "ui.settings.imports.cancelling"
										: "ui.settings.imports.cancel",
								)}
							</Button>
						</div>
						<Progress
							aria-label={t("ui.settings.imports.progress_heading")}
							value={
								progressTotal ? (progress.completed / progressTotal) * 100 : 0
							}
							className="h-1"
						/>
						{jobIssue && (
							<IssueLine
								issue={jobIssue}
								onRetry={jobIssue.stage === "poll" ? onRetryPoll : undefined}
							/>
						)}
					</div>
					<div className="flex flex-col gap-2 pt-1">
						<IssueDetails issue={jobIssue} />
						<Details>
							<p>
								{t("ui.settings.imports.progress_job", {
									job: progress.jobId,
									state: t(stateKey(progress.state)),
								})}
								{" · "}
								{t(phaseKey(progress.phase))}
							</p>
							{progressCurrent && (
								<p className="[overflow-wrap:anywhere]">
									{t("ui.settings.imports.session_importing")}
									{": "}
									<bdi>{progressSource}</bdi>
									{": "}
									<bdi>{progress.sessionId}</bdi>
								</p>
							)}
							<ResultRows rows={progress.results} sources={sources} />
							{progress.warnings.length > 0 && (
								<WarningRows warnings={progress.warnings} sources={sources} />
							)}
						</Details>
					</div>
				</div>
			)}

			{result && (
				<div className="min-w-0">
					<div data-import-actions className={actionBand}>
						<div className={actionLine}>
							<div className="min-w-0 flex-1 basis-44 [overflow-wrap:anywhere]">
								<h3 className="text-heading text-ink">
									{t("ui.settings.imports.result_heading")}
								</h3>
								<output className="flex min-w-0 flex-col gap-1 text-body-sm text-ink-muted">
									<span>{formatList(outcomeSummary, locale)}</span>
									{(result.state !== "done" ||
										unreported ||
										selectedSources) && (
										<span>
											{result.state !== "done"
												? t("ui.settings.imports.result_summary_cancelled", {
														state: t(stateKey(result.state)),
														sessions: result.sessions.length,
														total: resultTotal,
														messages: result.messages,
													})
												: unreported
													? t("ui.settings.imports.progress_count", {
															completed: result.sessions.length,
															total: resultTotal,
														})
													: null}
											{selectedSources && (
												<>
													{(result.state !== "done" || unreported) && " · "}
													<bdi>{selectedSources}</bdi>
												</>
											)}
										</span>
									)}
								</output>
							</div>
							<div className="flex min-w-0 flex-wrap items-center gap-2">
								{(result.state !== "done" ||
									outcomes.has("failed") ||
									unreported) && (
									<Button
										variant="tonal"
										className={actionButton}
										onClick={onRetryImport}
									>
										{t("ui.settings.imports.retry")}
									</Button>
								)}
								<Button
									variant="ghost"
									className={actionButton}
									onClick={onImportAnother}
								>
									{t("ui.settings.imports.import_another")}
								</Button>
							</div>
						</div>
					</div>
					{(result.sessions.length > 0 ||
						result.warnings.length > 0 ||
						result.error ||
						reviewPaths.length > 0) && (
						<Details
							label={
								result.warnings.length
									? t("ui.settings.imports.warnings_heading", {
											count: result.warnings.length,
										})
									: undefined
							}
						>
							{result.error && (
								<p className="text-warning [overflow-wrap:anywhere]">
									<bdi>{result.error}</bdi>
								</p>
							)}
							{result.warnings.length > 0 && (
								<WarningRows warnings={result.warnings} sources={sources} />
							)}
							<ResultRows
								rows={result.sessions}
								sources={sources}
								cancelled={result.state === "cancelled"}
							/>
							{reviewPaths.map(({ label, source, path }) => (
								<ReviewPath
									key={JSON.stringify([label, source, path])}
									path={path}
									label={t(label)}
									sourceLabel={
										source ? sourceLabel(sources, source) : undefined
									}
									onCopyPath={onCopyPath}
								/>
							))}
						</Details>
					)}
				</div>
			)}
		</SettingsSection>
	);
};
