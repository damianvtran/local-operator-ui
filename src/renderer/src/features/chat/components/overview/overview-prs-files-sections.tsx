/**
 * Pull Requests (`prs`) and Session Files (`files`) sections inside
 * `<OverviewCard>` (`redesign-spec.md` §3.4, §6.1).
 *
 * Perf gating invariants:
 * - `OverviewPrsSection` NEVER starts the 60s Code Review poll (`visible: false`,
 *   `sessionLive: false`) and only upgrades from `summaryOnly` when `total > 0`
 *   and summary omitted row details.
 * - `OverviewFilesSection` reads `indexedFiles` (already gated in `ChatContent`
 *   on `isRightCanvasOpen || (overviewVisible && filesEnabled)`) and
 *   `userAttachments`, NEVER triggering `useMentionedFiles` transcript paging.
 */

import { useCodeRequests } from "@features/code-review/hooks/use-code-requests";
import { USER_CONTENT_CLASS } from "@shared/analytics/autocapture-privacy";
import { t } from "@shared/i18n";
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
	Paperclip,
	XCircle,
} from "lucide-react";
import { type FC, memo, useMemo } from "react";
import type { DesktopCodeRequestRow } from "../../../../../../shared/desktop-contract";
import type { SessionFile } from "../../canonical/session-files";
import type { FileIndexState } from "../../canonical/use-session-files";
import type { UserAttachmentsState } from "../../canonical/use-user-attachments";
import type { UserAttachment } from "../../canonical/user-attachments";
import { OVERVIEW_SECTION_ROW_CAP } from "./overview-card-layout";
import {
	OVERVIEW_ROW_CLASS,
	OverviewDisclosureButton,
	OverviewSectionHeader,
	OverviewSectionShell,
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
		useI18nLocale();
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
		const openRows = useMemo(() => {
			const active = rows.filter((row) => {
				const state = row.summary?.state?.toLowerCase();
				return state !== "merged" && state !== "closed";
			});
			return active.length > 0 ? active : rows;
		}, [rows]);

		if (!enabled || (codeTotal === 0 && rows.length === 0)) return null;

		const displayTotal = Math.max(codeTotal, rows.length);
		const visible = openRows.slice(0, OVERVIEW_SECTION_ROW_CAP);

		// `codeNeedsAttention` is reflected via the CI status indicator on each PR
		// row while the Overview section header keeps a calm neutral count pill.
		void codeNeedsAttention;

		return (
			<OverviewSectionShell sectionId="prs">
				<OverviewSectionHeader
					title={t("ui.chat.overview.section.prs")}
					count={displayTotal}
				/>
				{visible.length > 0 && (
					<ul className="flex flex-col gap-0.5">
						{visible.map((row) => {
							const label = row.summary?.title?.trim() || `#${row.number}`;
							return (
								<li key={row.key}>
									<button
										type="button"
										data-overview-pr-row={row.key}
										aria-label={t("ui.chat.overview.open_pr", { title: label })}
										title={label}
										onClick={onOpenCodeReview}
										className={cn(OVERVIEW_ROW_CLASS, USER_CONTENT_CLASS)}
									>
										<PrStateIcon row={row} />
										<span className="min-w-0 flex-1 truncate">{label}</span>
										<span className="shrink-0 text-ink-dim text-meta tabular-nums">
											{`#${row.number}`}
										</span>
										<PrCiMark row={row} />
									</button>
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
			</OverviewSectionShell>
		);
	},
);
OverviewPrsSection.displayName = "OverviewPrsSection";

type OverviewFileEntry =
	| {
			key: string;
			name: string;
			subtitle: string | null;
			source: "indexed";
			row: SessionFile;
	  }
	| {
			key: string;
			name: string;
			subtitle: string | null;
			source: "attachment";
			attachment: UserAttachment;
	  };

function parentDirectoryLabel(path: string): string | null {
	const normalized = path.replace(/\\/g, "/");
	const lastSlash = normalized.lastIndexOf("/");
	if (lastSlash <= 0) return null;
	const dir = normalized.slice(0, lastSlash);
	const prevSlash = dir.lastIndexOf("/");
	return prevSlash >= 0 ? dir.slice(prevSlash + 1) : dir;
}

export type OverviewFilesSectionProps = {
	indexedFiles: FileIndexState;
	userAttachments: UserAttachmentsState;
	totalCount: number | null;
	onOpenIndexedFile: (row: SessionFile) => void;
	onOpenFilesView: () => void;
};

export const OverviewFilesSection: FC<OverviewFilesSectionProps> = memo(
	({
		indexedFiles,
		userAttachments,
		totalCount,
		onOpenIndexedFile,
		onOpenFilesView,
	}) => {
		useI18nLocale();

		const recentEntries = useMemo<OverviewFileEntry[]>(() => {
			const entries: OverviewFileEntry[] = [];
			const seenDigests = new Set<string>();

			// Highlighted & most recently touched indexed session files first.
			const sortedRows = [...indexedFiles.rows].sort((a, b) => {
				if (a.highlighted !== b.highlighted) return a.highlighted ? -1 : 1;
				return b.last_ts - a.last_ts;
			});

			for (const row of sortedRows) {
				if (entries.length >= OVERVIEW_SECTION_ROW_CAP) break;
				if (row.ref.type === "artifact") seenDigests.add(row.ref.digest);
				entries.push({
					key: `file:${row.id}`,
					name: row.name,
					subtitle:
						row.ref.type === "path" ? parentDirectoryLabel(row.ref.path) : null,
					source: "indexed",
					row,
				});
			}

			// Backfill remaining slots with recent user attachments.
			if (entries.length < OVERVIEW_SECTION_ROW_CAP) {
				const sortedAttachments = [...userAttachments.items].sort(
					(a, b) => (b.ts ?? 0) - (a.ts ?? 0),
				);
				for (const item of sortedAttachments) {
					if (entries.length >= OVERVIEW_SECTION_ROW_CAP) break;
					if (item.digest && seenDigests.has(item.digest)) continue;
					const name =
						item.filename ||
						(item.kind === "image"
							? t("ui.canvas.files.attachmentImage")
							: t("ui.chat.attachments.file_unnamed"));
					entries.push({
						key: `att:${item.key}`,
						name,
						subtitle: item.path ? parentDirectoryLabel(item.path) : null,
						source: "attachment",
						attachment: item,
					});
				}
			}

			return entries;
		}, [indexedFiles.rows, userAttachments.items]);

		const count = totalCount ?? recentEntries.length;
		if (count === 0 && recentEntries.length === 0) return null;

		return (
			<OverviewSectionShell sectionId="files">
				<OverviewSectionHeader
					title={t("ui.chat.overview.section.files")}
					count={count > 0 ? count : undefined}
				/>
				{recentEntries.length > 0 && (
					<ul className="flex flex-col gap-0.5">
						{recentEntries.map((entry) => (
							<li key={entry.key}>
								<button
									type="button"
									data-overview-file-row={entry.key}
									aria-label={t("ui.chat.overview.open_file", {
										name: entry.name,
									})}
									title={entry.name}
									onClick={() => {
										if (entry.source === "indexed") {
											onOpenIndexedFile(entry.row);
										} else {
											onOpenFilesView();
										}
									}}
									className={cn(OVERVIEW_ROW_CLASS, USER_CONTENT_CLASS)}
								>
									{entry.source === "attachment" ? (
										<Paperclip
											aria-hidden="true"
											className="size-3.5 shrink-0 text-ink-dim transition-colors group-hover:text-ink-muted"
										/>
									) : (
										<FileText
											aria-hidden="true"
											className="size-3.5 shrink-0 text-ink-dim transition-colors group-hover:text-ink-muted"
										/>
									)}
									<span className="min-w-0 flex-1 truncate">{entry.name}</span>
									{entry.subtitle && (
										<span className="max-w-20 shrink-0 truncate text-ink-dim text-meta">
											{entry.subtitle}
										</span>
									)}
								</button>
							</li>
						))}
					</ul>
				)}
				{count > 0 && (
					<OverviewDisclosureButton
						label={t("ui.chat.overview.all_files", { count })}
						onClick={onOpenFilesView}
					/>
				)}
			</OverviewSectionShell>
		);
	},
);
OverviewFilesSection.displayName = "OverviewFilesSection";
