/**
 * Spacious blended-inset Library detail preview, collapsible Info drawer,
 * linked trajectory, and asset composer.
 *
 * SLIM 44px BORDERLESS HEADER:
 * - Start: Back/Close + kind glyph + inline-editable single-line title.
 * - Center/inline: quiet live-file change badge or missing-file indicator ONLY
 *   when relevant (zero stacked 180px metadata wall above the document!).
 * - End: compact icon actions (Open externally, Reveal, Download, Favorite,
 *   Info drawer toggle, Expand, Overflow menu, Close).
 *
 * Secondary details (Description, InlineTagEditor, file facts, Librarian
 * attribution, Lock toggle, source conversations) live cleanly inside the
 * collapsible `LibraryInfoDrawer`, which auto-opens on "Edit details" /
 * "Edit tags" requests.
 */

import { RemoteFileMark } from "@features/chat/components/remote-file-mark";
import { InlineEditText } from "@shared/components/common/inline-edit";
import { Badge, Button, Tooltip } from "@shared/components/ui";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { showErrorToast, showSuccessToast } from "@shared/utils/toast-manager";
import {
	ChevronLeft,
	Download,
	ExternalLink,
	FolderOpen,
	Heart,
	Info,
	Maximize2,
	X,
} from "lucide-react";
import type { FC } from "react";
import {
	memo,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import type { DesktopLibraryAsset } from "../../../../../shared/desktop-control-contract";
import {
	isPathBacked,
	useLibraryFileWatch,
} from "../hooks/use-library-file-watch";
import {
	useAssignLibraryTags,
	useLibraryTagMutations,
	useLibraryTags,
	useUnlinkAssetChat,
	useUpdateLibraryAsset,
} from "../hooks/use-library-queries";
import { assetCopyFailure, saveAssetCopy } from "../library-download";
import {
	assetDisplayName,
	formatBytes,
	localPathOf,
	remoteDevice,
} from "../library-model";
import { LibraryAssetMenu } from "./library-asset-menu";
import { LibraryComposer } from "./library-composer";
import { KindGlyph } from "./library-glyph";
import { LibraryInfoDrawer } from "./library-info-drawer";
import { LibraryTrajectory } from "./library-trajectory";
import { LibraryViewer } from "./library-viewers";

export type LibraryPreviewFocus = "metadata" | "tags";

type LibraryPreviewProps = {
	asset: DesktopLibraryAsset;
	nowMs: number;
	onClose: () => void;
	onOpenConversation: (sessionId: string) => void;
	onFilterSession: (sessionId: string) => void;
	onAsk: () => void;
	onToggleFavorite: () => void;
	/** Bumped by the card menu's "Ask about this asset". */
	composerFocusSignal: number;
	/** A requested field focus, with the counter that makes a repeat fire. */
	focusRequest: { field: LibraryPreviewFocus; signal: number } | null;
	/** Standalone selected-route mode: a Back control replaces the dock's X. */
	standalone?: boolean;
	/** Open the same preview as a full-workspace document view. */
	onExpand?: () => void;
	/**
	 * The listing's image and video rows, in display order, so the media viewer's
	 * full-screen lightbox can offer its siblings.
	 */
	mediaSiblings?: readonly DesktopLibraryAsset[];
};

/** The ordered tags an asset's names map to, creating unknown names first. */
function useCommitTags(asset: DesktopLibraryAsset) {
	const vocabulary = useLibraryTags(true);
	const create = useLibraryTagMutations().create;
	const assign = useAssignLibraryTags();
	const [saving, setSaving] = useState(false);

	const commit = useCallback(
		async (names: string[]) => {
			setSaving(true);
			try {
				const known = new Map(
					[...(vocabulary.data ?? []), ...asset.tags].map((tag) => [
						tag.name.toLowerCase(),
						tag.id,
					]),
				);
				const ids: string[] = [];
				for (const raw of names) {
					const name = raw.trim().toLowerCase();
					if (!name) continue;
					let id = known.get(name);
					if (!id) {
						const created = await create.mutateAsync({ name });
						id = created.id;
						known.set(name, id);
					}
					if (!ids.includes(id)) ids.push(id);
				}
				await assign.mutateAsync({ id: asset.id, tags: ids });
			} catch (error) {
				showErrorToast(
					error instanceof Error && error.message
						? error.message
						: t("ui.library.preview.tags_not_saved"),
				);
			} finally {
				setSaving(false);
			}
		},
		[asset.id, asset.tags, assign, create, vocabulary.data],
	);

	return { commit, saving };
}

export const LibraryPreview: FC<LibraryPreviewProps> = memo(
	({
		asset,
		nowMs,
		onClose,
		onOpenConversation,
		onFilterSession,
		onAsk,
		onToggleFavorite,
		composerFocusSignal,
		focusRequest,
		standalone = false,
		onExpand,
		mediaSiblings,
	}) => {
		useI18nLocale();
		const update = useUpdateLibraryAsset();
		const { commit, saving: tagsSaving } = useCommitTags(asset);
		const rootRef = useRef<HTMLDivElement>(null);
		const nameRef = useRef<HTMLDivElement>(null);
		const tagsRef = useRef<HTMLDivElement>(null);
		const infoToggleRef = useRef<HTMLButtonElement>(null);
		const [nameEditSignal, setNameEditSignal] = useState(0);
		const [tagEditSignal, setTagEditSignal] = useState(0);
		const [pendingTagEdit, setPendingTagEdit] = useState(false);

		/*
		 * Reset pending edit command signals during render when switching assets
		 * so an edit signal meant for asset A never fires on asset B.
		 */
		const [signalAssetId, setSignalAssetId] = useState(asset.id);
		if (signalAssetId !== asset.id) {
			setSignalAssetId(asset.id);
			setNameEditSignal(0);
			setTagEditSignal(0);
			setPendingTagEdit(false);
		}

		const [compact, setCompact] = useState(false);
		const [wide, setWide] = useState(false);
		const [infoOpen, setInfoOpen] = useState(false);
		const closeInfoDrawer = useCallback((returnFocus = false) => {
			setInfoOpen(false);
			if (returnFocus) {
				window.requestAnimationFrame(() => infoToggleRef.current?.focus());
			}
		}, []);

		/*
		 * Pressing Escape while the Info drawer is open dismisses the drawer first
		 * (returning keyboard focus to the Info toggle) instead of bubbling to
		 * LibraryPage and closing the whole preview.
		 */
		useEffect(() => {
			if (!infoOpen) return;
			const onKeyDown = (event: KeyboardEvent) => {
				if (event.key !== "Escape") return;
				const target =
					event.target instanceof HTMLElement ? event.target : null;
				if (target?.closest('[role="dialog"], [role="menu"]')) return;
				const typing =
					target?.tagName === "INPUT" ||
					target?.tagName === "TEXTAREA" ||
					target?.isContentEditable;
				if (typing) return;
				event.preventDefault();
				event.stopImmediatePropagation();
				closeInfoDrawer(true);
			};
			document.addEventListener("keydown", onKeyDown, true);
			return () => document.removeEventListener("keydown", onKeyDown, true);
		}, [closeInfoDrawer, infoOpen]);
		const [liveSessions, setLiveSessions] = useState<Record<string, string>>(
			{},
		);
		const [collapsedTrajectories, setCollapsedTrajectories] = useState<
			Record<string, boolean>
		>({});
		const [refreshTick, setRefreshTick] = useState(0);
		const [streamingBySession, setStreamingBySession] = useState<
			Record<string, boolean>
		>({});
		const file = useLibraryFileWatch(asset, refreshTick);
		const unlink = useUnlinkAssetChat();
		const chatSessionId =
			asset.chat?.session_id ?? liveSessions[asset.id] ?? null;
		const trajectoryCollapsed = collapsedTrajectories[asset.id] ?? compact;

		useLayoutEffect(() => {
			const node = rootRef.current;
			if (!node) return;
			const measure = () => {
				const rect = node.getBoundingClientRect();
				setCompact(rect.height < 700);
				setWide(rect.width >= 760);
			};
			measure();
			const observer = new ResizeObserver(measure);
			observer.observe(node);
			return () => observer.disconnect();
		}, []);

		const names = useMemo(
			() => asset.tags.map((tag) => tag.name),
			[asset.tags],
		);

		const requestTagEdit = useCallback(() => {
			setPendingTagEdit(true);
			setInfoOpen(true);
		}, []);

		useEffect(() => {
			if (!pendingTagEdit || !infoOpen) return;
			const row = tagsRef.current;
			if (!row) return;
			setPendingTagEdit(false);
			row.scrollIntoView({ block: "center" });
			setTagEditSignal((signal) => signal + 1);
		}, [pendingTagEdit, infoOpen]);

		// biome-ignore lint/correctness/useExhaustiveDependencies: the signal is a trigger, not a read.
		useEffect(() => {
			if (!focusRequest) return;
			if (focusRequest.field === "tags") {
				requestTagEdit();
			} else {
				setInfoOpen(true);
				nameRef.current?.scrollIntoView({ block: "center" });
				setNameEditSignal((signal) => signal + 1);
			}
		}, [focusRequest?.signal]);

		const saveField = useCallback(
			async (fields: { name?: string; description?: string }) => {
				try {
					await update.mutateAsync({ id: asset.id, fields });
				} catch (error) {
					showErrorToast(
						error instanceof Error && error.message
							? error.message
							: t("ui.library.preview.not_saved"),
					);
					throw error;
				}
			},
			[asset.id, update],
		);

		const toggleLocked = useCallback(async () => {
			try {
				await update.mutateAsync({
					id: asset.id,
					fields: { locked: !asset.locked },
				});
			} catch (error) {
				showErrorToast(
					error instanceof Error && error.message
						? error.message
						: t("ui.library.preview.not_saved"),
				);
			}
		}, [asset.id, asset.locked, update]);

		const openExternal = useCallback(() => {
			const local = localPathOf(asset);
			if (local) {
				window.api.openFile(local);
				return;
			}
			void saveAssetCopy(asset).catch((error: unknown) =>
				showErrorToast(
					assetCopyFailure(error, t("ui.library.menu.save_failed")),
				),
			);
		}, [asset]);

		const localPath = localPathOf(asset);
		const fileMoved = Boolean(
			isPathBacked(asset) &&
				file.mtimeMs !== null &&
				Math.floor(file.mtimeMs / 1000) !== Math.floor(asset.modified_at),
		);
		const effectiveSizeBytes = fileMoved
			? (file.sizeBytes ?? asset.size_bytes)
			: asset.size_bytes;
		const infoPlacement: "side" | "overlay" =
			standalone && wide ? "side" : "overlay";

		return (
			<div
				ref={rootRef}
				className={cn(
					"flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden",
					standalone ? "bg-canvas" : "bg-surface",
				)}
				data-library-preview={asset.id}
				data-library-compact={compact ? "" : undefined}
				data-glass-region="pane"
			>
				{/* Slim 44px borderless header — zero stacked metadata wall */}
				<header className="flex h-11 shrink-0 items-center gap-2 px-3">
					{standalone && (
						<Tooltip content={t("ui.library.page.back")}>
							<Button
								variant="ghost"
								size="icon-sm"
								aria-label={t("ui.library.page.back")}
								onClick={onClose}
								className="shrink-0 text-ink-muted hover:text-ink"
							>
								<ChevronLeft aria-hidden="true" />
							</Button>
						</Tooltip>
					)}

					<KindGlyph
						kind={asset.kind}
						size={16}
						className="shrink-0 text-ink-dim"
					/>

					<div ref={nameRef} className="min-w-0 flex-1">
						<InlineEditText
							key={`${asset.id}:name`}
							value={assetDisplayName(asset)}
							onSave={(value) => saveField({ name: value })}
							label={t("ui.library.preview.name")}
							textClassName="text-body font-medium"
							field="name"
							startSignal={nameEditSignal}
							className="min-w-0"
						/>
					</div>

					{/* Subtle contextual status badges ONLY when moved / missing / remote */}
					{fileMoved && (
						<span
							data-library-file-live=""
							className="shrink-0 rounded-sm bg-accent-wash px-1.5 py-0.5 text-meta tabular-nums text-accent"
						>
							<bdi>{formatBytes(effectiveSizeBytes)}</bdi>
						</span>
					)}
					{asset.remote && <RemoteFileMark device={remoteDevice(asset)} />}
					{!asset.exists && (
						<Badge variant="warning">
							{t("ui.library.preview.missing_file")}
						</Badge>
					)}

					{/* Compact borderless trailing actions */}
					<div className="flex shrink-0 items-center gap-0.5">
						<Tooltip content={t("ui.library.preview.open_externally")}>
							<Button
								variant="ghost"
								size="icon-sm"
								aria-label={t("ui.library.preview.open")}
								onClick={openExternal}
							>
								<ExternalLink aria-hidden="true" />
							</Button>
						</Tooltip>
						{localPath && (
							<Tooltip content={t("ui.library.preview.reveal")}>
								<Button
									variant="ghost"
									size="icon-sm"
									aria-label={t("ui.library.preview.reveal")}
									onClick={() => window.api.showItemInFolder(localPath)}
								>
									<FolderOpen aria-hidden="true" />
								</Button>
							</Tooltip>
						)}
						<Tooltip
							content={
								asset.remote
									? t("ui.canvas.files.remoteDownload")
									: t("ui.library.preview.download")
							}
						>
							<Button
								variant="ghost"
								size="icon-sm"
								aria-label={
									asset.remote
										? t("ui.canvas.files.remoteDownload")
										: t("ui.library.preview.download")
								}
								onClick={() =>
									void saveAssetCopy(asset)
										.then(() =>
											showSuccessToast(t("ui.library.menu.saved_a_copy")),
										)
										.catch((error: unknown) =>
											showErrorToast(
												assetCopyFailure(
													error,
													t("ui.library.menu.save_failed"),
												),
											),
										)
								}
							>
								<Download aria-hidden="true" />
							</Button>
						</Tooltip>
						<Tooltip
							content={
								asset.favorite
									? t("ui.library.menu.unfavorite")
									: t("ui.library.menu.favorite")
							}
						>
							<Button
								variant="ghost"
								size="icon-sm"
								aria-pressed={asset.favorite}
								aria-label={
									asset.favorite
										? t("ui.library.menu.unfavorite")
										: t("ui.library.menu.favorite")
								}
								onClick={onToggleFavorite}
							>
								<Heart
									aria-hidden="true"
									className={
										asset.favorite ? "fill-current text-accent" : undefined
									}
								/>
							</Button>
						</Tooltip>
						<span
							aria-hidden="true"
							className="mx-1 h-4 w-px shrink-0 bg-hairline/60"
						/>
						<Tooltip content={t("ui.library.preview.info")}>
							<Button
								ref={infoToggleRef}
								variant="ghost"
								size="icon-sm"
								data-library-info-toggle=""
								aria-pressed={infoOpen}
								aria-expanded={infoOpen}
								aria-label={t("ui.library.preview.info")}
								onClick={() => setInfoOpen((open) => !open)}
								className={cn(infoOpen && "bg-accent-wash text-accent")}
							>
								<Info aria-hidden="true" />
							</Button>
						</Tooltip>
						{onExpand && (
							<Tooltip content={t("ui.library.preview.expand")}>
								<Button
									variant="ghost"
									size="icon-sm"
									aria-label={t("ui.library.preview.expand")}
									onClick={onExpand}
								>
									<Maximize2 aria-hidden="true" />
								</Button>
							</Tooltip>
						)}
						<LibraryAssetMenu
							asset={asset}
							onAsk={onAsk}
							onEditMetadata={() => {
								setInfoOpen(true);
								setNameEditSignal((signal) => signal + 1);
							}}
							onEditTags={requestTagEdit}
							onToggleFavorite={onToggleFavorite}
							onOpenConversation={onOpenConversation}
							onFilterSession={onFilterSession}
						/>
						{!standalone && (
							<Tooltip content={t("ui.library.preview.close")}>
								<Button
									variant="ghost"
									size="icon-sm"
									aria-label={t("ui.library.preview.close")}
									onClick={onClose}
								>
									<X aria-hidden="true" />
								</Button>
							</Tooltip>
						)}
					</div>
				</header>

				{/* Main body: seamlessly blended viewer + collapsible Info drawer */}
				<div
					className={cn(
						"relative flex min-h-0 min-w-0 flex-1 overflow-hidden",
						infoPlacement === "side" ? "flex-row" : "flex-col",
					)}
				>
					{infoOpen && infoPlacement === "overlay" && (
						<LibraryInfoDrawer
							asset={asset}
							nowMs={nowMs}
							effectiveSizeBytes={effectiveSizeBytes}
							tagNames={names}
							tagsSaving={tagsSaving}
							tagEditSignal={tagEditSignal}
							tagsRef={tagsRef}
							onSaveDescription={(value) => saveField({ description: value })}
							onCommitTags={(next) => void commit(next)}
							onToggleLocked={() => void toggleLocked()}
							onOpenConversation={onOpenConversation}
							onFilterSession={onFilterSession}
							onClose={() => closeInfoDrawer(true)}
							placement="overlay"
						/>
					)}

					<div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
						<div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
							<LibraryViewer
								asset={asset}
								dense={compact}
								expanded={standalone}
								revision={file.revision}
								mtimeMs={file.mtimeMs}
								mediaSiblings={mediaSiblings}
							/>
						</div>

						{/* Linked conversation trajectory & asset composer */}
						{chatSessionId && (
							<LibraryTrajectory
								sessionId={chatSessionId}
								title={asset.chat?.title ?? chatSessionId}
								collapsed={trajectoryCollapsed}
								onToggleCollapsed={() =>
									setCollapsedTrajectories((previous) => ({
										...previous,
										[asset.id]: !trajectoryCollapsed,
									}))
								}
								onOpenChat={() => onOpenConversation(chatSessionId)}
								onUnlink={() => {
									setLiveSessions((previous) => {
										const next = { ...previous };
										delete next[asset.id];
										return next;
									});
									unlink.mutate({ id: asset.id });
								}}
								onTurnSettled={() => setRefreshTick((value) => value + 1)}
								onStreamingChange={(streaming) =>
									setStreamingBySession((previous) => ({
										...previous,
										[chatSessionId]: streaming,
									}))
								}
							/>
						)}
						<div className="shrink-0">
							<LibraryComposer
								asset={asset}
								focusSignal={composerFocusSignal}
								showLinkedRow={!chatSessionId}
								onOpenChat={onOpenConversation}
								refreshSignal={refreshTick}
								streaming={
									chatSessionId ? streamingBySession[chatSessionId] : false
								}
								onSessionChange={(assetId, sessionId) =>
									setLiveSessions((previous) => ({
										...previous,
										[assetId]: sessionId,
									}))
								}
							/>
						</div>
					</div>

					{infoOpen && infoPlacement === "side" && (
						<LibraryInfoDrawer
							asset={asset}
							nowMs={nowMs}
							effectiveSizeBytes={effectiveSizeBytes}
							tagNames={names}
							tagsSaving={tagsSaving}
							tagEditSignal={tagEditSignal}
							tagsRef={tagsRef}
							onSaveDescription={(value) => saveField({ description: value })}
							onCommitTags={(next) => void commit(next)}
							onToggleLocked={() => void toggleLocked()}
							onOpenConversation={onOpenConversation}
							onFilterSession={onFilterSession}
							onClose={() => closeInfoDrawer(true)}
							placement="side"
						/>
					)}
				</div>
			</div>
		);
	},
);
LibraryPreview.displayName = "LibraryPreview";
