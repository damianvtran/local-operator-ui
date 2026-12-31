import type {
	HubFamily,
	HubLifecycleScope,
	HubRevisionSummary,
} from "@shared/api/radient/hub-lifecycle-api";
import {
	BaseDialog,
	DangerButton,
	PrimaryButton,
	SecondaryButton,
} from "@shared/components/common/base-dialog";
import { Spinner } from "@shared/components/common/spinner";
import {
	Alert,
	AlertDescription,
	AlertTitle,
	Badge,
} from "@shared/components/ui";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { formatCalendarDateTime } from "@shared/utils/date-utils";
import { TriangleAlert } from "lucide-react";
import { type FC, useEffect, useRef, useState } from "react";
import { useRollbackHubItem } from "../hooks/use-hub-lifecycle-mutations";
import { useHubRevisionsQuery } from "../hooks/use-hub-revisions-query";
import {
	hubLifecycleErrorMessage,
	isHubLifecycleUnsupported,
} from "../hub-lifecycle-copy";

/**
 * Version history and rollback for one hub item (agent, team or skill).
 *
 * Lists retained revisions newest first; selecting a non-current revision
 * offers a rollback through an explicit danger-styled confirm naming the target
 * revision. The write carries the current ETag as `if_match`, so a concurrent
 * edit is refused inline (412) rather than overwriting it.
 */
export const HubRevisionHistoryDialog: FC<{
	family: HubFamily;
	scope: HubLifecycleScope;
	itemId: string;
	itemName: string;
	open: boolean;
	onClose: () => void;
}> = ({ family, scope, itemId, itemName, open, onClose }) => {
	useI18nLocale();
	const [selected, setSelected] = useState<number | null>(null);
	const [confirming, setConfirming] = useState(false);
	const [refusalSeq, setRefusalSeq] = useState(0);
	const [refusal, setRefusal] = useState<string | null>(null);
	const cancelRef = useRef<HTMLButtonElement | null>(null);
	const query = useHubRevisionsQuery({ family, scope, itemId, enabled: open });
	const rollback = useRollbackHubItem();

	const revisions = [...(query.data?.revisions ?? [])].sort(
		(a, b) => b.content_revision - a.content_revision,
	);
	const target =
		selected === null
			? undefined
			: revisions.find(
					(revision) =>
						revision.content_revision === selected && !revision.current,
				);
	const unsupported = query.isError && isHubLifecycleUnsupported(query.error);

	// Reset transient state whenever the dialog closes or another item opens.
	// biome-ignore lint/correctness/useExhaustiveDependencies: itemId resets the per-item selection; rollback.reset is stable.
	useEffect(() => {
		if (!open) {
			setSelected(null);
			setConfirming(false);
			setRefusal(null);
			rollback.reset();
		}
	}, [open, itemId]);

	useEffect(() => {
		if (confirming && refusalSeq > 0) cancelRef.current?.focus();
	}, [confirming, refusalSeq]);

	const handleClose = () => {
		if (rollback.isPending) return;
		onClose();
	};

	const handleConfirmRollback = () => {
		if (!target || !query.data?.revision || rollback.isPending) return;
		setRefusal(null);
		rollback.mutate(
			{
				family,
				scope,
				itemId,
				contentRevision: target.content_revision,
				ifMatch: query.data.revision,
			},
			{
				onSuccess: () => {
					setConfirming(false);
					setSelected(null);
					onClose();
				},
				onError: (error) => {
					setRefusal(hubLifecycleErrorMessage(error));
					setRefusalSeq((seq) => seq + 1);
				},
			},
		);
	};

	const actions =
		confirming && target ? (
			<>
				<SecondaryButton
					ref={cancelRef}
					onClick={() => {
						setConfirming(false);
						setRefusal(null);
					}}
					disabled={rollback.isPending}
				>
					{t("ui.common.actions.cancel")}
				</SecondaryButton>
				<DangerButton
					onClick={handleConfirmRollback}
					disabled={rollback.isPending || !query.data?.revision}
				>
					{rollback.isPending ? (
						<Spinner
							size="sm"
							label={t("ui.hub.lifecycle.history.rollback_busy")}
						/>
					) : (
						t("ui.hub.lifecycle.history.rollback_confirm")
					)}
				</DangerButton>
			</>
		) : (
			<>
				<SecondaryButton onClick={handleClose}>
					{t("ui.hub.lifecycle.history.close")}
				</SecondaryButton>
				{target && !unsupported && query.data?.revision && (
					<PrimaryButton
						onClick={() => {
							setRefusal(null);
							setConfirming(true);
						}}
						disabled={rollback.isPending}
						data-testid="hub-history-rollback-offer"
					>
						{t("ui.hub.lifecycle.history.rollback_action")}
					</PrimaryButton>
				)}
			</>
		);

	return (
		<BaseDialog
			open={open}
			onClose={handleClose}
			title={
				<span className="min-w-0 truncate">
					{t("ui.hub.lifecycle.history.title_named", { name: itemName })}
				</span>
			}
			maxWidth="md"
			actions={actions}
			dialogProps={{
				"aria-describedby": "hub-history-dialog-description",
				"data-testid": "hub-history-dialog",
			}}
		>
			<div
				id="hub-history-dialog-description"
				className="flex min-w-0 flex-col gap-3 text-body"
			>
				{confirming && target ? (
					<div
						className="flex flex-col gap-3"
						data-testid="hub-history-rollback-confirm"
					>
						<div className="flex items-start gap-2">
							<TriangleAlert
								size={19}
								className="mt-0.5 shrink-0 text-danger"
								aria-hidden="true"
							/>
							<div className="flex min-w-0 flex-col gap-1">
								<p className="text-danger text-title">
									{t("ui.hub.lifecycle.history.rollback_title", {
										revision: String(target.content_revision),
									})}
								</p>
								<p className="text-body text-ink-muted">
									{t("ui.hub.lifecycle.history.rollback_body", {
										revision: String(target.content_revision),
									})}
								</p>
							</div>
						</div>
						{refusal && (
							<Alert variant="danger" data-testid="hub-history-rollback-error">
								<AlertTitle>
									{t("ui.hub.lifecycle.history.rollback_failed")}
								</AlertTitle>
								<AlertDescription>{refusal}</AlertDescription>
							</Alert>
						)}
					</div>
				) : (
					<>
						{query.isLoading && (
							<p
								className="text-body-sm text-ink-muted"
								data-testid="hub-history-loading"
							>
								{t("ui.hub.lifecycle.history.loading")}
							</p>
						)}
						{query.isError && unsupported && (
							<p
								className="text-body-sm text-warning"
								data-testid="hub-history-unsupported"
							>
								{t("ui.hub.lifecycle.unsupported")}
							</p>
						)}
						{query.isError && !unsupported && (
							<Alert variant="danger" data-testid="hub-history-error">
								<AlertTitle>{t("ui.hub.lifecycle.history.failed")}</AlertTitle>
								<AlertDescription>
									{hubLifecycleErrorMessage(query.error)}
								</AlertDescription>
								<div className="mt-2">
									<SecondaryButton
										size="sm"
										onClick={() => void query.refetch()}
										disabled={query.isFetching}
									>
										{t("ui.common.actions.retry_again")}
									</SecondaryButton>
								</div>
							</Alert>
						)}
						{query.isSuccess && revisions.length === 0 && (
							<p
								className="text-body-sm text-ink-muted"
								data-testid="hub-history-empty"
							>
								{t("ui.hub.lifecycle.history.empty")}
							</p>
						)}
						{query.isSuccess && revisions.length > 0 && (
							<>
								<p className="text-body-sm text-ink-muted">
									{t("ui.hub.lifecycle.history.select")}
								</p>
								<ul className="flex flex-col gap-1.5">
									{revisions.map((revision) => (
										<RevisionRow
											key={revision.content_revision}
											revision={revision}
											selected={
												!revision.current &&
												selected === revision.content_revision
											}
											onSelect={() => {
												setRefusal(null);
												setSelected(
													revision.current ? null : revision.content_revision,
												);
											}}
										/>
									))}
								</ul>
							</>
						)}
					</>
				)}
			</div>
		</BaseDialog>
	);
};

const RevisionRow: FC<{
	revision: HubRevisionSummary;
	selected: boolean;
	onSelect: () => void;
}> = ({ revision, selected, onSelect }) => {
	const meta = [
		formatCalendarDateTime(revision.created_at),
		t("ui.hub.lifecycle.history.operation", {
			operation: revision.operation,
		}),
		revision.actor_account_id
			? t("ui.hub.lifecycle.history.actor", {
					actor: revision.actor_account_id,
				})
			: null,
		revision.version
			? t("ui.hub.lifecycle.history.version", { version: revision.version })
			: null,
	].filter((part): part is string => Boolean(part));
	return (
		<li>
			<button
				type="button"
				disabled={revision.current}
				aria-pressed={selected}
				onClick={onSelect}
				data-testid="hub-history-revision"
				data-revision={revision.content_revision}
				className={cn(
					"flex w-full min-w-0 flex-col gap-1 rounded-md border border-hairline px-3 py-2 text-start",
					"focus-visible:outline-2 focus-visible:outline-focus",
					selected
						? "border-control bg-surface"
						: "bg-transparent hover:bg-sunken",
					revision.current && "cursor-default opacity-100",
				)}
			>
				<span className="flex flex-wrap items-center gap-2">
					<span className="font-medium text-body text-ink">
						{t("ui.hub.lifecycle.history.revision", {
							revision: String(revision.content_revision),
						})}
					</span>
					{revision.current && (
						<Badge variant="neutral">
							{t("ui.hub.lifecycle.history.current")}
						</Badge>
					)}
					<span className="text-body-sm text-ink">
						{t("ui.hub.lifecycle.history.saved", {
							date: formatCalendarDateTime(revision.created_at),
						})}
					</span>
				</span>
				<span className="flex flex-wrap gap-x-3 gap-y-0.5 text-meta text-ink-dim">
					{meta.slice(1).map((part) => (
						<span key={part}>{part}</span>
					))}
				</span>
			</button>
		</li>
	);
};
