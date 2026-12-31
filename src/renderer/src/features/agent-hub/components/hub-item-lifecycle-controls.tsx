import type {
	HubFamily,
	HubLifecycleScope,
} from "@shared/api/radient/hub-lifecycle-api";
import { ConfirmationModal } from "@shared/components/common/confirmation-modal";
import { Button } from "@shared/components/ui";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { Archive, ArchiveRestore, History, Trash2 } from "lucide-react";
import { type FC, useEffect, useState } from "react";
import {
	useArchiveHubItem,
	usePermanentDeleteHubItem,
	useRestoreHubItem,
} from "../hooks/use-hub-lifecycle-mutations";
import { hubLifecycleAuthority } from "../hub-lifecycle";
import { hubLifecycleErrorMessage } from "../hub-lifecycle-copy";
import { HubRevisionHistoryDialog } from "./hub-revision-history-dialog";

/**
 * The archive / restore / permanent-delete / history action cluster shared by
 * team rows and the skill detail strip. The authority helper decides what is
 * offered; a refusal stays in the dialog (or beside the control for restore)
 * and hands the keyboard back to Cancel.
 *
 * Permanent delete is only rendered for an ARCHIVED row, and archive is
 * recoverable (never danger-styled). Only the permanent delete confirms with
 * danger styling.
 */
type HubItemLifecycleControlsProps = {
	family: HubFamily;
	scope: HubLifecycleScope;
	itemId: string;
	itemName: string;
	archived: boolean;
	isOwner?: boolean;
	role?: string | null;
	labeled?: boolean;
	onDeleted?: () => void;
	/** Pre-computed authority for callers that already evaluated it. */
	authority?: ReturnType<typeof hubLifecycleAuthority>;
};

export const HubItemLifecycleControls: FC<HubItemLifecycleControlsProps> = (
	props,
) => {
	const authority =
		props.authority ??
		hubLifecycleAuthority({
			family: props.family,
			visibility: props.scope.visibility,
			role: props.role,
			isOwner: props.isOwner,
			archived: props.archived,
		});
	// Unauthorized rows (and tests mounting a surface without a Query client)
	// render nothing and never touch the mutation hooks.
	if (
		!authority.canArchive &&
		!authority.canRestore &&
		!authority.canDeletePermanently &&
		!authority.canViewHistory
	)
		return null;
	return <HubItemLifecycleControlsInner {...props} authority={authority} />;
};

const HubItemLifecycleControlsInner: FC<
	HubItemLifecycleControlsProps & {
		authority: ReturnType<typeof hubLifecycleAuthority>;
	}
> = ({
	family,
	scope,
	itemId,
	itemName,
	labeled = false,
	onDeleted,
	authority,
}) => {
	useI18nLocale();
	const archive = useArchiveHubItem();
	const restore = useRestoreHubItem();
	const remove = usePermanentDeleteHubItem();
	const [dialog, setDialog] = useState<"archive" | "delete" | "history" | null>(
		null,
	);
	const [archiveRefusalSeq, setArchiveRefusalSeq] = useState(0);
	const [deleteRefusalSeq, setDeleteRefusalSeq] = useState(0);

	// A different row in the same mounted slot must not inherit dialog state.
	// biome-ignore lint/correctness/useExhaustiveDependencies: itemId identifies the row; mutation resets are stable.
	useEffect(() => {
		setDialog(null);
		setArchiveRefusalSeq(0);
		setDeleteRefusalSeq(0);
		archive.reset();
		restore.reset();
		remove.reset();
	}, [itemId, family, scope.visibility]);

	const buttonClass = labeled ? "gap-1.5" : undefined;
	const size = labeled ? "sm" : "icon";

	const handleArchive = () => {
		if (archive.isPending) return;
		archive.reset();
		archive.mutate(
			{ family, scope, itemId },
			{
				onSuccess: () => setDialog(null),
				onError: () => setArchiveRefusalSeq((seq) => seq + 1),
			},
		);
	};

	const handleRestore = () => {
		if (restore.isPending) return;
		restore.reset();
		restore.mutate({ family, scope, itemId });
	};

	const handleDelete = () => {
		if (remove.isPending) return;
		remove.reset();
		remove.mutate(
			{ family, scope, itemId },
			{
				onSuccess: () => {
					setDialog(null);
					onDeleted?.();
				},
				onError: () => setDeleteRefusalSeq((seq) => seq + 1),
			},
		);
	};

	return (
		<span className="inline-flex flex-wrap items-center gap-1">
			{authority.canViewHistory && (
				<Button
					variant="ghost"
					size={size}
					className={buttonClass}
					aria-label={t("ui.hub.lifecycle.action.history_aria", {
						name: itemName,
					})}
					title={t("ui.hub.lifecycle.action.history")}
					data-testid={`hub-${family}-history`}
					onClick={() => setDialog("history")}
				>
					<History aria-hidden="true" />
					{labeled && t("ui.hub.lifecycle.action.history")}
				</Button>
			)}
			{authority.canArchive && (
				<Button
					variant="ghost"
					size={size}
					className={buttonClass}
					aria-label={t("ui.hub.lifecycle.action.archive_aria", {
						name: itemName,
					})}
					title={t("ui.hub.lifecycle.action.archive")}
					data-testid={`hub-${family}-archive`}
					disabled={archive.isPending}
					onClick={() => {
						archive.reset();
						setDialog("archive");
					}}
				>
					<Archive aria-hidden="true" />
					{labeled && t("ui.hub.lifecycle.action.archive")}
				</Button>
			)}
			{authority.canRestore && (
				<Button
					variant="ghost"
					size={size}
					className={buttonClass}
					aria-label={t("ui.hub.lifecycle.action.restore_aria", {
						name: itemName,
					})}
					title={t("ui.hub.lifecycle.action.restore")}
					data-testid={`hub-${family}-restore`}
					disabled={restore.isPending}
					aria-busy={restore.isPending}
					onClick={handleRestore}
				>
					<ArchiveRestore aria-hidden="true" />
					{labeled &&
						(restore.isPending
							? t("ui.hub.lifecycle.action.restoring")
							: t("ui.hub.lifecycle.action.restore"))}
				</Button>
			)}
			{authority.canDeletePermanently && (
				<Button
					variant="ghost"
					size={size}
					className={`${labeled ? "gap-1.5" : ""} text-danger hover:bg-danger-wash hover:text-danger`}
					aria-label={t("ui.hub.lifecycle.action.delete_aria", {
						name: itemName,
					})}
					title={t("ui.hub.lifecycle.action.delete")}
					data-testid={`hub-${family}-delete`}
					disabled={remove.isPending}
					onClick={() => {
						remove.reset();
						setDialog("delete");
					}}
				>
					<Trash2 aria-hidden="true" />
					{labeled && t("ui.hub.lifecycle.action.delete")}
				</Button>
			)}
			{restore.error && (
				<output
					role="alert"
					className="text-meta text-danger"
					data-testid={`hub-${family}-restore-error`}
				>
					{hubLifecycleErrorMessage(restore.error)}
				</output>
			)}
			<ConfirmationModal
				open={dialog === "archive"}
				title={t("ui.hub.lifecycle.archive.title", { name: itemName })}
				message={
					<>
						<p>{t("ui.hub.lifecycle.archive.body", { name: itemName })}</p>
						{archive.error && (
							<p role="alert" className="pt-2 text-danger">
								{hubLifecycleErrorMessage(archive.error)}
							</p>
						)}
					</>
				}
				confirmText={t("ui.hub.lifecycle.archive.confirm")}
				busyText={t("ui.hub.lifecycle.archive.busy")}
				busy={archive.isPending}
				focusCancelSignal={archiveRefusalSeq}
				onConfirm={handleArchive}
				onCancel={() => {
					if (archive.isPending) return;
					archive.reset();
					setDialog(null);
				}}
			/>
			<ConfirmationModal
				open={dialog === "delete"}
				title={t("ui.hub.lifecycle.delete.title", { name: itemName })}
				message={
					<>
						<p>{t("ui.hub.lifecycle.delete.body", { name: itemName })}</p>
						{remove.error && (
							<p role="alert" className="pt-2 text-danger">
								{hubLifecycleErrorMessage(remove.error)}
							</p>
						)}
					</>
				}
				confirmText={t("ui.hub.lifecycle.delete.confirm")}
				busyText={t("ui.hub.lifecycle.delete.busy")}
				busy={remove.isPending}
				focusCancelSignal={deleteRefusalSeq}
				isDangerous
				onConfirm={handleDelete}
				onCancel={() => {
					if (remove.isPending) return;
					remove.reset();
					setDialog(null);
				}}
			/>
			<HubRevisionHistoryDialog
				family={family}
				scope={scope}
				itemId={itemId}
				itemName={itemName}
				open={dialog === "history"}
				onClose={() => setDialog(null)}
			/>
		</span>
	);
};
