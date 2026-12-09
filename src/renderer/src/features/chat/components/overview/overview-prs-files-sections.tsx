/**
 * Pull Requests (`prs`) and Session Files (`files`) sections inside
 * `<OverviewCard>` (`redesign-spec.md` §3.4, §6.1).
 *
 * Perf gating invariants:
 * - `OverviewPrsSection` NEVER starts the 60s Code Review poll (`visible: false`,
 *   `sessionLive: false`) and only upgrades from `summaryOnly` when `total > 0`
 *   and summary omitted row details.
 * - `OverviewFilesSection` reads `indexedFiles` (already gated in `ChatContent`
 *   on `isRightCanvasOpen || (overviewVisible && filesEnabled)`) and renders
 *   strictly highlighted session files (`row.highlighted === true`), NEVER
 *   backfilling unhighlighted mentions or user attachments.
 */

import { forgeSigil } from "@features/code-review/code-review-model";
import { CodeRequestRowHoverCard } from "@features/code-review/components/code-request-pill";
import { useCodeRequests } from "@features/code-review/hooks/use-code-requests";
import { USER_CONTENT_CLASS } from "@shared/analytics/autocapture-privacy";
import { t, textDirectionFor } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import {
	CheckCircle2,
	CircleDot,
	FileText,
	GitMerge,
	GitPullRequest,
	GitPullRequestClosed,
	GitPullRequestDraft,
	XCircle,
} from "lucide-react";
import { type FC, memo, useMemo } from "react";
import type { DesktopCodeRequestRow } from "../../../../../../shared/desktop-contract";
import type { SessionFile } from "../../canonical/session-files";
import type { FileIndexState } from "../../canonical/use-session-files";
import { OVERVIEW_SECTION_ROW_CAP } from "./overview-card-layout";
import {
	OVERVIEW_ROW_CLASS,
	OverviewDisclosureButton,
	OverviewSectionHeader,
	OverviewSectionShell,
	useSectionAutoExpand,
} from "./overview-section-shell";

const PR_CI_TONE: Record<string, string> = {
	passing: "text-ink-dim",
	success: "text-ink-dim",
	failing: "text-danger",
	failure: "text-danger",
	error: "text-danger",
	pending: "text-warning",
	running: "text-warning",
};

function PrStateIcon({ row }: { row: DesktopCodeRequestRow }) {
	const state = row.summary?.state?.toLowerCase();
	if (state === "merged") {
		return (
			<GitMerge aria-hidden="true" className="size-3.5 shrink-0 text-ink-dim" />
		);
	}
	if (state === "closed") {
		return (
			<GitPullRequestClosed
				aria-hidden="true"
				className="size-3.5 shrink-0 text-ink-dim"
			/>
		);
	}
	if (row.summary?.draft) {
		return (
			<GitPullRequestDraft
				aria-hidden="true"
				className="size-3.5 shrink-0 text-ink-dim"
			/>
		);
	}
	return (
		<GitPullRequest
			aria-hidden="true"
			className="size-3.5 shrink-0 text-ink-dim transition-colors group-hover:text-ink-muted"
		/>
	);
}

function PrCiMark({ row }: { row: DesktopCodeRequestRow }) {
	const status = row.summary?.ci?.status?.toLowerCase();
	if (!status) return null;
	const tone = PR_CI_TONE[status] ?? "text-ink-dim";
	if (status === "passing" || status === "success") {
		return (
			<CheckCircle2
				aria-hidden="true"
				className={cn("size-3 shrink-0", tone)}
			/>
		);
	}
	if (status === "failing" || status === "failure" || status === "error") {
		return (
			<XCircle aria-hidden="true" className={cn("size-3 shrink-0", tone)} />
		);
	}
	return (
		<CircleDot aria-hidden="true" className={cn("size-3 shrink-0", tone)} />
	);
}

export type OverviewPrsSectionProps = {
	sessionId?: string;
	enabled: boolean;
	codeRows: readonly DesktopCodeRequestRow[];
	codeTotal: number;
	codeNeedsAttention: boolean;
	onOpenCodeReview: () => void;
};

export const OverviewPrsSection: FC<OverviewPrsSectionProps> = memo(
	({
		sessionId,
		enabled,
		codeRows,
		codeTotal,
		codeNeedsAttention,
		onOpenCodeReview,
	}) => {
		const locale = useI18nLocale();
		const isRtl = textDirectionFor(locale) === "rtl";
		// Only fetch full rows when overview PRs section is visible, total > 0, and
		// the lightweight summary response omitted rows. Never starts a 60s poll.
		const needsFullRows =
			enabled && Boolean(sessionId) && codeTotal > 0 && codeRows.length === 0;
		const fullQuery = useCodeRequests(sessionId ?? null, {
			visible: false,
			sessionLive: false,
			summaryOnly: false,
			enabled: needsFullRows,
		});

		const rows = codeRows.length > 0 ? codeRows : (fullQuery.data?.rows ?? []);
		const { activeOpenRows, settledRows } = useMemo(() => {
			const active: DesktopCodeRequestRow[] = [];
			const settled: DesktopCodeRequestRow[] = [];
			for (const row of rows) {
				const state = row.summary?.state?.toLowerCase();
				if (state === "merged" || state === "closed") {
					settled.push(row);
				} else {
					active.push(row);
				}
			}
			return { activeOpenRows: active, settledRows: settled };
		}, [rows]);

		// Auto-expand only while open PRs exist; when all PRs are merged/closed,
		// collapse to one compact row and reveal settled PRs immediately on expand.
		const { expanded, toggle } = useSectionAutoExpand(
			activeOpenRows.length,
			sessionId ?? null,
		);

		if (!enabled || (codeTotal === 0 && rows.length === 0)) return null;

		const displayTotal = Math.max(codeTotal, rows.length);
		const displayedRows =
			activeOpenRows.length > 0 ? activeOpenRows : settledRows;
		const visible = displayedRows.slice(0, OVERVIEW_SECTION_ROW_CAP);

		// `codeNeedsAttention` is reflected via the CI status indicator on each PR
		// row while the Overview section header keeps a calm neutral count pill.
		void codeNeedsAttention;

		return (
			<OverviewSectionShell sectionId="prs">
				<OverviewSectionHeader
					title={t("ui.chat.overview.section.prs")}
					count={displayTotal}
					collapsible
					expanded={expanded}
					resetKey={sessionId ?? null}
					onToggle={toggle}
				/>
				{expanded && (
					<>
						{visible.length > 0 && (
							<ul className="flex flex-col gap-0.5">
								{visible.map((row) => {
									const sigil = forgeSigil(row);
									const label =
										row.summary?.title?.trim() || `${sigil}${row.number}`;
									return (
										<li key={row.key}>
											<CodeRequestRowHoverCard
												row={row}
												side={isRtl ? "right" : "left"}
												align="start"
												sideOffset={10}
											>
												<button
													type="button"
													data-overview-pr-row={row.key}
													aria-label={t("ui.chat.overview.open_pr", {
														title: label,
													})}
													onClick={onOpenCodeReview}
													className={cn(OVERVIEW_ROW_CLASS, USER_CONTENT_CLASS)}
												>
													<PrStateIcon row={row} />
													<span dir="auto" className="min-w-0 flex-1 truncate">
														{label}
													</span>
													<span className="shrink-0 text-ink-dim text-meta tabular-nums">
														{`${sigil}${row.number}`}
													</span>
													<PrCiMark row={row} />
												</button>
											</CodeRequestRowHoverCard>
										</li>
									);
								})}
							</ul>
						)}
						{(displayTotal > visible.length || visible.length === 0) && (
							<OverviewDisclosureButton
								label={t("ui.chat.overview.see_all")}
								onClick={onOpenCodeReview}
							/>
						)}
					</>
				)}
			</OverviewSectionShell>
		);
	},
);
OverviewPrsSection.displayName = "OverviewPrsSection";

function parentDirectoryLabel(path: string): string | null {
	const normalized = path.replace(/\\/g, "/");
	const lastSlash = normalized.lastIndexOf("/");
	if (lastSlash <= 0) return null;
	const dir = normalized.slice(0, lastSlash);
	const prevSlash = dir.lastIndexOf("/");
	return prevSlash >= 0 ? dir.slice(prevSlash + 1) : dir;
}

export type OverviewFilesSectionProps = {
	sessionId?: string;
	indexedFiles: FileIndexState;
	onOpenIndexedFile: (row: SessionFile) => void;
	onOpenFilesView: () => void;
};

export const OverviewFilesSection: FC<OverviewFilesSectionProps> = memo(
	({ sessionId, indexedFiles, onOpenIndexedFile, onOpenFilesView }) => {
		useI18nLocale();

		// Highlights only: unhighlighted mentioned files and user attachments stay
		// in the Files canvas tab (reachable from the top Files quick link).
		const highlightedRows = useMemo(
			() =>
				indexedFiles.rows
					.filter((row) => row.highlighted === true)
					.sort((a, b) => b.last_ts - a.last_ts),
			[indexedFiles.rows],
		);
		const { expanded, toggle } = useSectionAutoExpand(
			highlightedRows.length,
			sessionId ?? null,
		);

		if (highlightedRows.length === 0) return null;

		const visibleRows = highlightedRows.slice(0, OVERVIEW_SECTION_ROW_CAP);

		return (
			<OverviewSectionShell sectionId="files">
				<OverviewSectionHeader
					title={t("ui.chat.overview.section.files")}
					count={highlightedRows.length}
					collapsible
					expanded={expanded}
					resetKey={sessionId ?? null}
					onToggle={toggle}
				/>
				{expanded && (
					<>
						<ul className="flex flex-col gap-0.5">
							{visibleRows.map((row) => {
								const subtitle =
									row.ref.type === "path"
										? parentDirectoryLabel(row.ref.path)
										: null;
								return (
									<li key={row.id}>
										<button
											type="button"
											data-overview-file-row={`file:${row.id}`}
											aria-label={t("ui.chat.overview.open_file", {
												name: row.name,
											})}
											title={row.name}
											onClick={() => onOpenIndexedFile(row)}
											className={cn(OVERVIEW_ROW_CLASS, USER_CONTENT_CLASS)}
										>
											<FileText
												aria-hidden="true"
												className="size-3.5 shrink-0 text-ink-dim transition-colors group-hover:text-ink-muted"
											/>
											<span dir="auto" className="min-w-0 flex-1 truncate">
												{row.name}
											</span>
											{subtitle && (
												<span className="max-w-20 shrink-0 truncate text-ink-dim text-meta">
													{subtitle}
												</span>
											)}
										</button>
									</li>
								);
							})}
						</ul>
						{highlightedRows.length > OVERVIEW_SECTION_ROW_CAP && (
							<OverviewDisclosureButton
								label={t("ui.chat.overview.see_all")}
								onClick={onOpenFilesView}
							/>
						)}
					</>
				)}
			</OverviewSectionShell>
		);
	},
);
OverviewFilesSection.displayName = "OverviewFilesSection";
