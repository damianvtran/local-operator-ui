import {
	type CloudFileEntry,
	cloudUpstreamSessionId,
} from "@shared/cloud-types";
import {
	Button,
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuTrigger,
	Input,
} from "@shared/components/ui";
import { formatBytes, t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { useCanonicalSessionsStore } from "@shared/store/canonical-sessions-store";
import { openConsolePage } from "@shared/utils/radient-account-copy";
import { Check, FolderOpen, X } from "lucide-react";
import { type FC, useRef, useState, useSyncExternalStore } from "react";
import {
	cloudRefusalView,
	normalizePublicRepoUrl,
	repoShortLabelFromUrl,
	uploadFailureBody,
	uploadItemStatusLabel,
} from "./cloud-compute-model";
import {
	type CloudUploadItem,
	cloudUploadItems,
	cloudUploadQueueVersion,
	fileToBase64,
	markCloudUploadItem,
	removeCloudUploadItem,
	stageCloudUploadFiles,
	subscribeCloudUploadQueue,
} from "./cloud-upload-queue";
import {
	cloudCall,
	requestCloudDownloadUrl,
	useCloudSessionFiles,
} from "./remote-compute-store";

/**
 * Cloud workspace chip menu, repository clone setup, staged-upload queue and
 * files download dialog.
 *
 * Rendered ONCE per cloud pane in the composer's `DirectoryIndicator` cloud slot
 * (never duplicated on `CloudSessionShelf`). No local filesystem path picker ever
 * appears on a cloud pane. File download works while hibernated (RFC §5).
 */

export type CloudWorkspaceMenuProps = {
	draftKey?: string;
	/** Canonical session id (`cloud:<upstream>`), or undefined on a draft. */
	sessionId?: string;
	upstreamSessionId?: string;
	repoLabel?: string | null;
	disabled?: boolean;
};

// Non-prose format tokens (URL / branch examples), explicitly pragma-exempt for
// i18n literal gates; all prose labels/errors/buttons come from `t(...)`.
export const repoPlaceholderText = "https://github.com/owner/repo"; // i18n: ignore public repository URL format example, not prose
export const ownerRepoFormatText = "owner/repo"; // i18n: ignore owner/repo format token, not prose
const branchPlaceholderText = "main"; // i18n: ignore default branch name example, not prose

/** Open a dialog strictly AFTER the dropdown has closed and Radix restored focus. */
function openDialogAfterMenu(
	closeMenu: () => void,
	openDialog: () => void,
): void {
	closeMenu();
	if (typeof requestAnimationFrame === "function") {
		requestAnimationFrame(() => {
			setTimeout(openDialog, 0);
		});
	} else {
		setTimeout(openDialog, 0);
	}
}

export {
	uploadFailureBody,
	uploadItemStatusLabel,
} from "./cloud-compute-model";
function refusalCodeOf(err: unknown): string | undefined {
	const code = (err as { code?: unknown } | null)?.code;
	return typeof code === "string" ? code : undefined;
}

export const CloudFilesDialog: FC<{
	open: boolean;
	onOpenChange: (open: boolean) => void;
	upstreamSessionId: string;
}> = ({ open, onOpenChange, upstreamSessionId }) => {
	const filesQuery = useCloudSessionFiles(
		upstreamSessionId,
		open && Boolean(upstreamSessionId),
	);
	const [downloading, setDownloading] = useState<string | null>(null);
	const [downloadFailed, setDownloadFailed] = useState(false);

	const download = async (path: string) => {
		if (!upstreamSessionId) return;
		setDownloading(path);
		setDownloadFailed(false);
		try {
			const generation =
				useCanonicalSessionsStore.getState().cloudAccessGeneration;
			const url = await requestCloudDownloadUrl(upstreamSessionId, path);
			if (
				generation !==
				useCanonicalSessionsStore.getState().cloudAccessGeneration
			)
				return;
			if (!url) {
				setDownloadFailed(true);
				return;
			}
			openConsolePage(url);
		} catch {
			setDownloadFailed(true);
		} finally {
			setDownloading(null);
		}
	};

	const files = filesQuery.data ?? [];
	const hasFiles = files.length > 0;

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent aria-describedby={undefined}>
				<DialogHeader>
					<DialogTitle>
						{t("ui.chat.cloud_session.workspace.download")}
					</DialogTitle>
				</DialogHeader>
				<div
					data-cloud-files-list=""
					className="flex max-h-80 flex-col gap-1 overflow-y-auto"
				>
					{filesQuery.isPending ? (
						<p className="text-meta text-ink-muted">
							{t("ui.chat.cloud_session.row.checking")}
						</p>
					) : null}
					{filesQuery.isError ? (
						<div role="alert" className="flex flex-col gap-2 py-1">
							<p className="text-meta text-warning">
								{t("ui.canvas.files.error")}
							</p>
							<div>
								<Button
									size="sm"
									variant="ghost"
									onClick={() => void filesQuery.refetch()}
								>
									{t("ui.chat.cloud_session.remedy.try_again")}
								</Button>
							</div>
						</div>
					) : null}
					{!filesQuery.isPending && !filesQuery.isError && !hasFiles ? (
						<p data-cloud-files-empty="" className="text-meta text-ink-muted">
							{t("ui.canvas.files.empty")}
						</p>
					) : null}
					{files.map((entry: CloudFileEntry) => (
						<div
							key={entry.path}
							className="flex items-center justify-between gap-2 rounded-sm px-2 py-1.5 hover:bg-row-hover"
						>
							<span
								className="min-w-0 flex-1 truncate font-mono text-mono-sm text-ink"
								title={entry.path}
							>
								{entry.path}
							</span>
							<Button
								size="sm"
								variant="ghost"
								disabled={downloading === entry.path}
								onClick={() => void download(entry.path)}
							>
								{t("ui.chat.cloud_session.workspace.download")}
							</Button>
						</div>
					))}
					{downloadFailed ? (
						<p role="alert" className="text-meta text-warning">
							{t("ui.canvas.files.saveError")}
						</p>
					) : null}
				</div>
				<DialogFooter>
					<Button variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
						{t("ui.common.actions.close")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
};

export const CloudWorkspaceMenu: FC<CloudWorkspaceMenuProps> = ({
	draftKey,
	sessionId,
	upstreamSessionId,
	repoLabel,
	disabled = false,
}) => {
	const locale = useI18nLocale();
	const [menuOpen, setMenuOpen] = useState(false);
	const [cloneOpen, setCloneOpen] = useState(false);
	const [repoInput, setRepoInput] = useState("");
	const [branchInput, setBranchInput] = useState("");
	const [invalidRepo, setInvalidRepo] = useState(false);
	const [filesOpen, setFilesOpen] = useState(false);
	const [uploading, setUploading] = useState(false);
	const [uploadError, setUploadError] = useState<string | null>(null);
	const fileInputRef = useRef<HTMLInputElement | null>(null);

	// Subscribe to the external upload queue without re-rendering on unrelated ticks.
	useSyncExternalStore(
		subscribeCloudUploadQueue,
		cloudUploadQueueVersion,
		cloudUploadQueueVersion,
	);

	const resolvedDraftKey = useCanonicalSessionsStore((s) => {
		if (draftKey) return draftKey;
		if (!upstreamSessionId && sessionId) {
			if (s.drafts[sessionId]) return sessionId;
			for (const key of Object.keys(s.drafts)) {
				if (s.drafts[key]?.sessionId === sessionId) return key;
			}
		}
		return undefined;
	});
	const draft = useCanonicalSessionsStore((s) =>
		resolvedDraftKey ? s.drafts[resolvedDraftKey] : undefined,
	);
	const row = useCanonicalSessionsStore((s) =>
		sessionId
			? s.sessions.find((candidate) => candidate.session_id === sessionId)
			: undefined,
	);

	let effectiveUpstreamId: string | undefined = upstreamSessionId;
	if (!effectiveUpstreamId && sessionId?.startsWith("cloud:")) {
		effectiveUpstreamId = cloudUpstreamSessionId(sessionId) ?? undefined;
	}
	if (!effectiveUpstreamId && draft?.sessionId?.startsWith("cloud:")) {
		effectiveUpstreamId = cloudUpstreamSessionId(draft.sessionId) ?? undefined;
	}

	// Draft identity comes from `resolvedDraftKey`, never a truthy `sessionId` prop
	// (fixes `Clone a repository…` disappearing on drafts where `sessionId` was the
	// draft key, and `Download files` rendering disabled on unborn drafts).
	const queueKey = resolvedDraftKey ?? sessionId ?? effectiveUpstreamId ?? "";
	const visibleItems: readonly CloudUploadItem[] = (
		queueKey ? cloudUploadItems(queueKey) : []
	).filter((item) => item.status !== "done");

	const effectiveRepoLabel =
		draft?.cloudRepoUrl != null
			? (repoShortLabelFromUrl(draft.cloudRepoUrl) ??
				row?.repo_label ??
				repoLabel)
			: (row?.repo_label ?? repoLabel ?? null);
	const chipText = effectiveRepoLabel
		? draft?.cloudRepoBranch
			? [effectiveRepoLabel, draft.cloudRepoBranch].join(" · ")
			: effectiveRepoLabel
		: t("ui.chat.cloud_session.workspace.label");

	const generation = useCanonicalSessionsStore((s) => s.cloudAccessGeneration);
	const stillCurrent = () => {
		const state = useCanonicalSessionsStore.getState();
		return (
			state.cloudCatalogueEnabled && state.cloudAccessGeneration === generation
		);
	};
	const uploadItemsToSession = async (
		items: readonly CloudUploadItem[],
		targetUpstream: string,
	): Promise<void> => {
		setUploadError(null);
		setUploading(true);
		try {
			for (const item of items) {
				if (!stillCurrent()) return;
				markCloudUploadItem(queueKey, item.id, "uploading");
				try {
					const contentBase64 = await fileToBase64(item.file);
					if (!stillCurrent()) return;
					const res = await cloudCall({
						op: "cloud_sessions.upload",
						sessionId: targetUpstream,
						path: item.path,
						contentBase64,
					});
					if (!stillCurrent()) return;
					if (
						res &&
						typeof res === "object" &&
						(res as { ok?: unknown }).ok === false
					) {
						throw new Error("upload refused");
					}
					// Remove ONLY on confirmed 2xx ok (cross-lane v1 §5.4).
					removeCloudUploadItem(queueKey, item.id);
				} catch (err) {
					if (!stillCurrent()) return;
					markCloudUploadItem(queueKey, item.id, "failed", refusalCodeOf(err));
					const msg = uploadFailureBody(err);
					if (msg !== null) setUploadError(msg);
					const view = cloudRefusalView(err, { phase: "upload" });
					// Session is deleting (or quiet-refetching): remaining files in the
					// batch would hit the same silent refusal — stop without alerts.
					if (view.silent || view.silentRefetch) break;
					// Continue uploading the rest rather than aborting remaining files.
				}
			}
		} finally {
			setUploading(false);
		}
	};

	const onFilesPicked = async (files: File[]) => {
		if (!stillCurrent() || files.length === 0 || !queueKey) return;
		const { items: newItems } = stageCloudUploadFiles(queueKey, files);
		if (!effectiveUpstreamId) return; // Unborn draft: staged until Send (§5.4).
		await uploadItemsToSession(newItems, effectiveUpstreamId);
	};

	const retryFailedItem = async (item: CloudUploadItem) => {
		if (item.status !== "failed" || item.intake) return;
		if (effectiveUpstreamId) {
			await uploadItemsToSession([item], effectiveUpstreamId);
		} else {
			// Unborn draft: re-arm for the next Send drain.
			markCloudUploadItem(queueKey, item.id, "queued");
			setUploadError(null);
		}
	};

	const submitClone = () => {
		const url = normalizePublicRepoUrl(repoInput);
		if (!url) {
			setInvalidRepo(true);
			return;
		}
		if (resolvedDraftKey) {
			const branch = branchInput.trim();
			useCanonicalSessionsStore.getState().updateDraft(resolvedDraftKey, {
				cloudRepoUrl: url,
				cloudRepoBranch: branch || undefined,
				computeTarget: draft?.computeTarget ?? {
					kind: "cloud",
					mode: useCanonicalSessionsStore.getState().preferredCloudMode,
				},
			});
		}
		setCloneOpen(false);
		setInvalidRepo(false);
	};

	const clearRepoChoice = () => {
		if (resolvedDraftKey) {
			useCanonicalSessionsStore.getState().updateDraft(resolvedDraftKey, {
				cloudRepoUrl: undefined,
				cloudRepoBranch: undefined,
			});
		}
		setMenuOpen(false);
	};

	const showCloneItem = Boolean(resolvedDraftKey && !effectiveUpstreamId);
	const emptySelected =
		!draft?.cloudRepoUrl && !row?.repo_label && !effectiveRepoLabel;

	return (
		<div
			data-cloud-workspace-menu=""
			className="flex min-w-0 flex-wrap items-center gap-1.5"
		>
			<DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
				<DropdownMenuTrigger asChild>
					<Button
						type="button"
						variant="ghost"
						size="sm"
						disabled={disabled}
						data-cloud-workspace-chip=""
						aria-busy={uploading || undefined}
						aria-label={chipText}
						className="h-7 max-w-[16rem] gap-1.5 rounded-sm px-2 text-meta text-ink-muted"
					>
						<FolderOpen
							aria-hidden="true"
							className="size-3.5 shrink-0 text-ink-dim"
						/>
						<span className="truncate">{chipText}</span>
					</Button>
				</DropdownMenuTrigger>
				<DropdownMenuContent align="start" side="top" className="w-72 p-1">
					<DropdownMenuLabel className="text-meta text-ink-dim">
						{t("ui.chat.cloud_session.workspace.label")}
					</DropdownMenuLabel>
					<DropdownMenuItem
						data-cloud-workspace-empty=""
						data-checked={emptySelected || undefined}
						className="text-body-sm text-ink"
						onSelect={() => clearRepoChoice()}
					>
						<span className="me-2 inline-flex size-3.5 shrink-0 items-center justify-center">
							{emptySelected ? (
								<Check aria-hidden="true" className="size-3.5 text-ink-dim" />
							) : null}
						</span>
						<span>{t("ui.chat.cloud_session.workspace.empty")}</span>
					</DropdownMenuItem>
					{showCloneItem ? (
						<DropdownMenuItem
							data-cloud-workspace-clone=""
							className="text-body-sm text-ink"
							onSelect={(event) => {
								event.preventDefault();
								openDialogAfterMenu(
									() => setMenuOpen(false),
									() => {
										setInvalidRepo(false);
										setCloneOpen(true);
									},
								);
							}}
						>
							{t("ui.chat.cloud_session.workspace.clone")}
						</DropdownMenuItem>
					) : null}
					<DropdownMenuItem
						data-cloud-workspace-upload=""
						className="text-body-sm text-ink"
						onSelect={() => {
							// Let DropdownMenu close normally (no preventDefault); the hidden
							// file input lives outside the menu portal.
							fileInputRef.current?.click();
						}}
					>
						{t("ui.chat.cloud_session.workspace.upload")}
					</DropdownMenuItem>
					{effectiveUpstreamId ? (
						<DropdownMenuItem
							data-cloud-workspace-download=""
							className="text-body-sm text-ink"
							onSelect={(event) => {
								if (!effectiveUpstreamId) {
									event.preventDefault();
									return;
								}
								event.preventDefault();
								openDialogAfterMenu(
									() => setMenuOpen(false),
									() => setFilesOpen(true),
								);
							}}
						>
							{t("ui.chat.cloud_session.workspace.download")}
						</DropdownMenuItem>
					) : null}
				</DropdownMenuContent>
			</DropdownMenu>

			{visibleItems.length > 0 ? (
				<div
					data-cloud-upload-queue=""
					className="flex basis-full flex-col gap-1 pt-0.5"
				>
					{visibleItems.map((item) => (
						<div
							key={item.id}
							data-cloud-upload-item={item.status}
							className="flex items-center justify-between gap-2 rounded-sm bg-sunken px-2 py-1 text-meta"
						>
							<span
								className="min-w-0 flex-1 truncate font-mono text-mono-sm text-ink"
								title={item.name}
							>
								{item.name}
							</span>
							<span className="shrink-0 text-meta text-ink-muted">
								{uploadItemStatusLabel(item)}
							</span>
							{item.intake ? (
								<span className="shrink-0 text-meta text-ink-muted">
									{t("ui.chat.attachments.file_meta", {
										type: t("ui.canvas.files.size"),
										size: formatBytes(item.size, locale),
									})}
								</span>
							) : null}
							{item.status === "failed" && !item.intake ? (
								<Button
									size="sm"
									variant="ghost"
									className="h-6 px-1.5 text-meta"
									disabled={uploading}
									data-cloud-upload-retry=""
									onClick={() => void retryFailedItem(item)}
								>
									{t("ui.chat.cloud_session.remedy.try_again")}
								</Button>
							) : null}
							<Button
								size="sm"
								variant="ghost"
								className="h-6 w-6 p-0"
								aria-label={t("ui.chat.composer_media.remove_attachment")}
								title={t("ui.chat.composer_media.remove_attachment")}
								data-cloud-upload-remove=""
								onClick={() => removeCloudUploadItem(queueKey, item.id)}
							>
								<X aria-hidden="true" className="size-3.5" />
							</Button>
						</div>
					))}
				</div>
			) : null}

			{uploadError ? (
				<p role="alert" className="basis-full px-1 text-meta text-warning">
					{uploadError}
				</p>
			) : null}

			<input
				ref={fileInputRef}
				type="file"
				multiple
				className="hidden"
				aria-hidden="true"
				tabIndex={-1}
				onChange={(event) => {
					const files = Array.from(event.target.files ?? []);
					event.target.value = "";
					void onFilesPicked(files);
				}}
			/>
			<CloudFilesDialog
				open={filesOpen}
				onOpenChange={setFilesOpen}
				upstreamSessionId={effectiveUpstreamId ?? ""}
			/>
			<Dialog
				open={cloneOpen}
				onOpenChange={(next) => {
					setCloneOpen(next);
					if (!next) setInvalidRepo(false);
				}}
			>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>
							{t("ui.chat.cloud_session.workspace.clone")}
						</DialogTitle>
						<DialogDescription>
							<span className="font-mono text-mono-sm">
								{ownerRepoFormatText /* i18n: ignore token */}
							</span>
							{" · "}
							<span className="font-mono text-mono-sm">
								{repoPlaceholderText /* i18n: ignore URL token */}
							</span>
						</DialogDescription>
					</DialogHeader>
					<div className="flex flex-col gap-3">
						<div className="flex flex-col gap-1.5">
							<div className="flex items-baseline justify-between gap-2">
								<label
									htmlFor="cloud-clone-repo-input"
									className="text-body-sm text-ink"
								>
									{t("ui.canvas.insert_link_dialog.url")}
								</label>
								<span className="font-mono text-mono-sm text-ink-muted">
									{
										ownerRepoFormatText /* i18n: ignore owner/repo format token, not prose */
									}
								</span>
							</div>
							<Input
								id="cloud-clone-repo-input"
								value={repoInput}
								placeholder={repoPlaceholderText /* i18n: ignore URL token */}
								aria-label={t("ui.canvas.insert_link_dialog.url")}
								aria-invalid={invalidRepo || undefined}
								onChange={(e) => {
									setRepoInput(e.target.value);
									setInvalidRepo(false);
								}}
							/>
						</div>
						<div className="flex flex-col gap-1.5">
							<label
								htmlFor="cloud-clone-branch-input"
								className="text-body-sm text-ink"
							>
								{t("ui.code_review.pill.branch")}
							</label>
							<Input
								id="cloud-clone-branch-input"
								value={branchInput}
								placeholder={
									branchPlaceholderText /* i18n: ignore default branch name example, not prose */
								}
								aria-label={t("ui.code_review.pill.branch")}
								onChange={(e) => setBranchInput(e.target.value)}
							/>
						</div>
						{invalidRepo ? (
							<p role="alert" className="text-meta text-warning">
								{t("ui.canvas.insert_link_dialog.url")}
								{" · "}
								<span className="font-mono text-mono-sm">
									{
										ownerRepoFormatText /* i18n: ignore owner/repo format token, not prose */
									}
								</span>
								{" · "}
								<span className="font-mono text-mono-sm">
									{repoPlaceholderText /* i18n: ignore URL token */}
								</span>
							</p>
						) : null}
					</div>
					<DialogFooter>
						<Button
							variant="ghost"
							size="sm"
							onClick={() => {
								setCloneOpen(false);
								setInvalidRepo(false);
							}}
						>
							{t("ui.chat.dialogs.cancel")}
						</Button>
						<Button size="sm" onClick={submitClone}>
							{t("ui.chat.cloud_session.workspace.clone")}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</div>
	);
};
