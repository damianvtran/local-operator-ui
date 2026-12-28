import type { CloudFileEntry } from "@shared/cloud-types";
/**
 * Cloud workspace chip menu, repository clone setup and files download dialog.
 *
 * No local filesystem path picker ever appears on a cloud pane: the chip shows
 * `Cloud workspace` (or `<repo>` from the cloned repo) and its menu offers cloud
 * workspace actions only. File download works while hibernated (server serves
 * from the verified snapshot manifest without booting a VM - RFC §5).
 */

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
import { t } from "@shared/i18n";
import { useCanonicalSessionsStore } from "@shared/store/canonical-sessions-store";
import { openConsolePage } from "@shared/utils/radient-account-copy";
import { Check, FolderOpen } from "lucide-react";
import { type FC, useRef, useState } from "react";
import {
	normalizePublicRepoUrl,
	repoShortLabelFromUrl,
} from "./cloud-compute-model";
import {
	cloudUploadRelativePath,
	queueCloudDraftUploads,
} from "./cloud-upload-queue";
import {
	requestCloudDownloadUrl,
	useCloudSessionFiles,
	useCloudSessionUpload,
} from "./remote-compute-store";

export type CloudWorkspaceMenuProps = {
	draftKey?: string;
	/** Canonical session id (`cloud:<upstream>`), or undefined on a draft. */
	sessionId?: string;
	upstreamSessionId?: string | null;
	repoLabel?: string | null;
	disabled?: boolean;
};

export const CloudFilesDialog: FC<{
	open: boolean;
	onOpenChange: (open: boolean) => void;
	upstreamSessionId: string | null;
}> = ({ open, onOpenChange, upstreamSessionId }) => {
	const filesQuery = useCloudSessionFiles(
		upstreamSessionId,
		open && Boolean(upstreamSessionId),
	);
	const [downloading, setDownloading] = useState<string | null>(null);
	const [failed, setFailed] = useState(false);

	const download = async (path: string) => {
		if (!upstreamSessionId) return;
		setDownloading(path);
		setFailed(false);
		try {
			const url = await requestCloudDownloadUrl(upstreamSessionId, path);
			if (!url) {
				setFailed(true);
				return;
			}
			openConsolePage(url);
		} catch {
			setFailed(true);
		} finally {
			setDownloading(null);
		}
	};

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>
						{t("ui.chat.cloud_session.workspace.download")}
					</DialogTitle>
					<DialogDescription>
						{t("ui.chat.cloud_session.workspace.label")}
					</DialogDescription>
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
					{(filesQuery.data ?? []).map((entry: CloudFileEntry) => (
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
					{failed ? (
						<p role="alert" className="text-meta text-warning">
							{t("ui.chat.cloud_session.refusal.generic")}
						</p>
					) : null}
				</div>
				<DialogFooter>
					<Button variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
						{t("ui.chat.dialogs.cancel")}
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
	const [cloneOpen, setCloneOpen] = useState(false);
	const [repoInput, setRepoInput] = useState("");
	const [branchInput, setBranchInput] = useState("");
	const [invalidRepo, setInvalidRepo] = useState(false);
	const [filesOpen, setFilesOpen] = useState(false);
	const [uploading, setUploading] = useState(false);
	const fileInputRef = useRef<HTMLInputElement | null>(null);
	const upload = useCloudSessionUpload();

	const draft = useCanonicalSessionsStore((s) =>
		draftKey ? s.drafts[draftKey] : undefined,
	);
	const row = useCanonicalSessionsStore((s) =>
		sessionId
			? s.sessions.find((candidate) => candidate.session_id === sessionId)
			: undefined,
	);

	const effectiveRepoLabel =
		repoLabel ??
		row?.repo_label ??
		repoShortLabelFromUrl(draft?.cloudRepoUrl) ??
		null;
	const chipText = effectiveRepoLabel
		? draft?.cloudRepoBranch
			? [effectiveRepoLabel, draft.cloudRepoBranch].join(" · ")
			: effectiveRepoLabel
		: t("ui.chat.cloud_session.workspace.label");

	const onFilesPicked = async (files: File[]) => {
		const okFiles = files.filter((f) => f.size > 0);
		if (okFiles.length === 0) return;
		if (!upstreamSessionId) {
			if (draftKey) queueCloudDraftUploads(draftKey, okFiles);
			return;
		}
		setUploading(true);
		try {
			for (const file of okFiles) {
				const buf = await file.arrayBuffer();
				const bytes = new Uint8Array(buf);
				let bin = "";
				for (let i = 0; i < bytes.length; i += 0x8000)
					bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
				await upload.mutateAsync({
					sessionId: upstreamSessionId,
					path: cloudUploadRelativePath(file.name),
					contentBase64: btoa(bin),
				});
			}
		} catch {
			// Upload mutation error surfaces on next action refusal; never block composer.
		} finally {
			setUploading(false);
		}
	};

	const submitClone = () => {
		const url = normalizePublicRepoUrl(repoInput);
		if (!url) {
			setInvalidRepo(true);
			return;
		}
		if (draftKey) {
			const branch = branchInput.trim();
			useCanonicalSessionsStore.getState().updateDraft(draftKey, {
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

	return (
		<>
			<DropdownMenu>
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
					{!effectiveRepoLabel ? (
						<DropdownMenuItem
							data-cloud-workspace-empty=""
							className="text-body-sm text-ink"
							onSelect={(event) => event.preventDefault()}
						>
							<Check
								aria-hidden="true"
								className="me-2 size-3.5 text-ink-dim"
							/>
							<span>{t("ui.chat.cloud_session.workspace.empty")}</span>
						</DropdownMenuItem>
					) : null}
					{draftKey && !sessionId ? (
						<DropdownMenuItem
							data-cloud-workspace-clone=""
							className="text-body-sm text-ink"
							onSelect={(event) => {
								event.preventDefault();
								setCloneOpen(true);
							}}
						>
							{t("ui.chat.cloud_session.workspace.clone")}
						</DropdownMenuItem>
					) : null}
					<DropdownMenuItem
						data-cloud-workspace-upload=""
						className="text-body-sm text-ink"
						onSelect={(event) => {
							event.preventDefault();
							fileInputRef.current?.click();
						}}
					>
						{t("ui.chat.cloud_session.workspace.upload")}
					</DropdownMenuItem>
					<DropdownMenuItem
						data-cloud-workspace-download=""
						disabled={!upstreamSessionId}
						className="text-body-sm text-ink"
						onSelect={(event) => {
							if (!upstreamSessionId) {
								event.preventDefault();
								return;
							}
							setFilesOpen(true);
						}}
					>
						{t("ui.chat.cloud_session.workspace.download")}
					</DropdownMenuItem>
				</DropdownMenuContent>
			</DropdownMenu>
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
				upstreamSessionId={upstreamSessionId ?? ""}
			/>
			<Dialog open={cloneOpen} onOpenChange={setCloneOpen}>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>
							{t("ui.chat.cloud_session.workspace.clone")}
						</DialogTitle>
						<DialogDescription>
							{t("ui.chat.cloud_session.workspace.label")}
						</DialogDescription>
					</DialogHeader>
					<div className="flex flex-col gap-3">
						<Input
							value={repoInput}
							aria-label={t("ui.chat.cloud_session.workspace.clone")}
							aria-invalid={invalidRepo || undefined}
							onChange={(e) => {
								setRepoInput(e.target.value);
								setInvalidRepo(false);
							}}
						/>
						<Input
							value={branchInput}
							aria-label={t("ui.code_review.pill.branch")}
							onChange={(e) => setBranchInput(e.target.value)}
						/>
						{invalidRepo ? (
							<p role="alert" className="text-meta text-warning">
								{t("ui.chat.cloud_session.workspace.clone")}
							</p>
						) : null}
					</div>
					<DialogFooter>
						<Button
							variant="ghost"
							size="sm"
							onClick={() => setCloneOpen(false)}
						>
							{t("ui.chat.dialogs.cancel")}
						</Button>
						<Button size="sm" onClick={submitClone}>
							{t("ui.chat.cloud_session.workspace.clone")}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</>
	);
};
