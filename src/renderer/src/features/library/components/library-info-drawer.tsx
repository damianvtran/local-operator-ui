/**
 * Collapsible asset details inspector for LibraryPreview.
 *
 * Replaces the old 180px stacked metadata wall that sat above every previewed
 * document. Houses editable Description, InlineTagEditor, clean key-value file
 * facts, Librarian attribution, Lock toggle, and clickable source
 * conversations.
 *
 * Renders as a trailing 288px side panel in wide/expanded views and as a
 * compact collapsible top panel in narrow docked split panes so the document
 * viewer always keeps a usable reading measure.
 */

import { RemoteFileMark } from "@features/chat/components/remote-file-mark";
import {
	InlineEditText,
	InlineTagEditor,
} from "@shared/components/common/inline-edit";
import { Badge, Button, Tooltip } from "@shared/components/ui";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { showErrorToast, showSuccessToast } from "@shared/utils/toast-manager";
import {
	ClipboardCopy,
	Filter,
	Lock,
	LockOpen,
	MessagesSquare,
	X,
} from "lucide-react";
import type { FC, RefObject } from "react";
import { memo } from "react";
import type { DesktopLibraryAsset } from "../../../../../shared/desktop-control-contract";
import {
	absoluteDate,
	formatBytes,
	formatDuration,
	libraryKindLabel,
	localPathOf,
	organizedByLabel,
	originGroupLabelKey,
	relativeTime,
	remoteDevice,
} from "../library-model";

export type LibraryInfoDrawerProps = {
	asset: DesktopLibraryAsset;
	nowMs: number;
	/** Effective size (prefers live file size when path-backed file moved). */
	effectiveSizeBytes: number;
	tagNames: string[];
	tagsSaving: boolean;
	tagEditSignal: number;
	tagsRef: RefObject<HTMLDivElement>;
	onSaveDescription: (description: string) => Promise<void>;
	onCommitTags: (names: string[]) => void;
	onToggleLocked: () => void;
	onOpenConversation: (sessionId: string) => void;
	onFilterSession: (sessionId: string) => void;
	onClose: () => void;
	/**
	 * Side inspector on wide standalone views (`>= 760px`); full-height inset
	 * overlay sheet inside narrow / split-dock panes so the viewer is never
	 * crushed and Conversations never clip silently.
	 */
	placement: "side" | "overlay";
};

const FactRow: FC<{ label: string; children: React.ReactNode }> = ({
	label,
	children,
}) => (
	<div className="flex items-baseline justify-between gap-3 text-meta">
		<span className="shrink-0 text-ink-dim">{label}</span>
		<span className="min-w-0 truncate text-end text-ink-muted">{children}</span>
	</div>
);

export const LibraryInfoDrawer: FC<LibraryInfoDrawerProps> = memo(
	({
		asset,
		nowMs,
		effectiveSizeBytes,
		tagNames,
		tagsSaving,
		tagEditSignal,
		tagsRef,
		onSaveDescription,
		onCommitTags,
		onToggleLocked,
		onOpenConversation,
		onFilterSession,
		onClose,
		placement,
	}) => {
		useI18nLocale();
		const localPath = localPathOf(asset);
		const copyPath = async () => {
			if (!localPath) return;
			try {
				await navigator.clipboard.writeText(localPath);
				showSuccessToast(t("ui.library.menu.path_copied"));
			} catch {
				showErrorToast(t("ui.library.menu.copy_failed"));
			}
		};

		return (
			<aside
				data-library-info-drawer=""
				data-lo-pane-edge-cues=""
				aria-label={t("ui.library.preview.info_panel")}
				className={cn(
					"flex shrink-0 flex-col gap-4 overflow-y-auto overscroll-contain",
					placement === "side"
						? "h-full w-72 border-s border-hairline/50 bg-surface/60 p-4"
						: "absolute inset-0 z-20 border-t border-hairline/40 bg-surface p-4",
				)}
			>
				<div className="flex items-center justify-between gap-2">
					<h2 className="text-body-sm font-medium text-ink">
						{t("ui.library.preview.details")}
					</h2>
					<Button
						variant="ghost"
						size="icon-sm"
						aria-label={t("ui.library.preview.close")}
						onClick={onClose}
						className="size-6 text-ink-dim hover:text-ink"
					>
						<X aria-hidden="true" />
					</Button>
				</div>

				{/* Editable description */}
				<div className="flex flex-col gap-1">
					<span className="text-meta font-medium text-ink-dim">
						{t("ui.library.preview.description")}
					</span>
					<InlineEditText
						key={`${asset.id}:description`}
						value={asset.description}
						onSave={onSaveDescription}
						label={t("ui.library.preview.description")}
						placeholder={t("ui.library.preview.add_description")}
						multiline
						rows={3}
						allowEmpty
						textClassName="text-body-sm"
						field="description"
					/>
				</div>

				{/* Inline tag editor */}
				<div ref={tagsRef} className="flex min-w-0 flex-col gap-1">
					<span className="text-meta font-medium text-ink-dim">
						{t("ui.library.preview.tags")}
					</span>
					<InlineTagEditor
						key={`${asset.id}:tags`}
						value={tagNames}
						onChange={onCommitTags}
						label={t("ui.library.preview.tags")}
						addLabel={t("ui.library.preview.add_tag")}
						saving={tagsSaving}
						startSignal={tagEditSignal}
					/>
				</div>

				{/* Structured file facts — plain text, zero pill sprawl */}
				<div className="flex flex-col gap-2 border-t border-hairline/40 pt-3">
					<FactRow label={t("ui.library.sort.kind")}>
						{libraryKindLabel(asset.kind)}
					</FactRow>
					<FactRow label={t("ui.library.filter.source")}>
						{t(originGroupLabelKey(asset.origin_group))}
					</FactRow>
					<FactRow label={t("ui.library.sort.size")}>
						<bdi>{formatBytes(effectiveSizeBytes)}</bdi>
					</FactRow>
					{asset.width && asset.height ? (
						<FactRow label={t("ui.library.preview.dimensions")}>
							<bdi>
								{asset.width}×{asset.height}
							</bdi>
						</FactRow>
					) : null}
					{asset.duration_s ? (
						<FactRow label={t("ui.chat.pickers.session_panel.duration")}>
							<bdi>{formatDuration(asset.duration_s)}</bdi>
						</FactRow>
					) : null}
					{asset.modified_at ? (
						<FactRow label={t("ui.library.sort.modified")}>
							{absoluteDate(asset.modified_at)}
						</FactRow>
					) : null}
					{asset.ref.display_path ? (
						<div className="flex items-start justify-between gap-2 text-meta">
							<span className="shrink-0 text-ink-dim">
								{t("ui.library.preview.location")}
							</span>
							<div className="flex min-w-0 items-center gap-1">
								<span
									title={asset.ref.display_path}
									className="min-w-0 truncate text-end font-mono text-ink-muted"
								>
									{asset.ref.display_path}
								</span>
								{localPath && (
									<Tooltip content={t("ui.library.menu.copy_path")}>
										<Button
											variant="ghost"
											size="icon-sm"
											aria-label={t("ui.library.menu.copy_path")}
											onClick={() => void copyPath()}
											className="size-6 shrink-0 text-ink-dim hover:text-ink"
										>
											<ClipboardCopy size={12} aria-hidden="true" />
										</Button>
									</Tooltip>
								)}
							</div>
						</div>
					) : null}
					{asset.remote ? (
						<div className="pt-0.5">
							<RemoteFileMark device={remoteDevice(asset)} withLabel={true} />
						</div>
					) : null}
					{!asset.exists ? (
						<div className="pt-0.5">
							<Badge variant="warning">
								{t("ui.library.preview.missing_file")}
							</Badge>
						</div>
					) : null}
				</div>

				{/* Librarian attribution + lock toggle */}
				<div className="flex items-center justify-between gap-2 border-t border-hairline/40 pt-3 text-meta text-ink-muted">
					{asset.organized ? (
						<span className="min-w-0 flex-1">
							{organizedByLabel(
								asset.organized.by,
								relativeTime(asset.organized.at, nowMs),
							)}
						</span>
					) : (
						<span className="min-w-0 flex-1">
							{t("ui.library.preview.unorganized")}
						</span>
					)}
					<Tooltip
						content={
							asset.locked
								? t("ui.library.preview.unlock")
								: t("ui.library.preview.lock")
						}
					>
						<Button
							variant="ghost"
							size="icon-sm"
							aria-pressed={asset.locked}
							aria-label={
								asset.locked
									? t("ui.library.preview.unlock")
									: t("ui.library.preview.lock")
							}
							onClick={onToggleLocked}
							className="size-7 shrink-0"
						>
							{asset.locked ? (
								<Lock aria-hidden="true" className="text-accent" />
							) : (
								<LockOpen aria-hidden="true" />
							)}
						</Button>
					</Tooltip>
				</div>

				{/* Source conversations */}
				{asset.occurrences.length > 0 && (
					<div className="flex flex-col gap-1.5 border-t border-hairline/40 pt-3">
						<span className="text-meta font-medium text-ink-dim">
							{t("ui.library.preview.conversations")}
						</span>
						<div className="flex flex-col gap-1">
							{asset.occurrences.map((occurrence) => {
								const label = occurrence.session_title || occurrence.session_id;
								return (
									<div
										key={`${occurrence.session_id}:${occurrence.first_seq}`}
										className="flex min-w-0 items-center gap-1"
									>
										<button
											type="button"
											onClick={() => onOpenConversation(occurrence.session_id)}
											className="flex min-w-0 flex-1 items-center gap-1.5 rounded-sm px-1.5 py-1 text-start text-body-sm text-ink-muted hover:bg-row-hover hover:text-ink"
										>
											<MessagesSquare
												size={14}
												aria-hidden="true"
												className="shrink-0 text-ink-dim"
											/>
											<span className="min-w-0 flex-1 truncate">{label}</span>
										</button>
										<Tooltip
											content={t("ui.library.menu.show_from_conversation")}
										>
											<Button
												variant="ghost"
												size="icon-sm"
												aria-label={t("ui.library.menu.show_from_conversation")}
												onClick={() => onFilterSession(occurrence.session_id)}
												className="size-6 shrink-0 text-ink-dim hover:text-ink"
											>
												<Filter size={12} aria-hidden="true" />
											</Button>
										</Tooltip>
									</div>
								);
							})}
						</div>
					</div>
				)}
			</aside>
		);
	},
);
LibraryInfoDrawer.displayName = "LibraryInfoDrawer";
