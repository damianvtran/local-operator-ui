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
import {
	type FC,
	type KeyboardEvent,
	useEffect,
	useRef,
	useState,
} from "react";
import { useRollbackHubItem } from "../hooks/use-hub-lifecycle-mutations";
import { useHubRevisionsQuery } from "../hooks/use-hub-revisions-query";
import {
	hubLifecycleErrorMessage,
	isHubLifecycleUnsupported,
} from "../hub-lifecycle-copy";

const OPERATION_KEYS = {
	publish: "ui.hub.lifecycle.operation.publish",
	republish: "ui.hub.lifecycle.operation.republish",
	rollback: "ui.hub.lifecycle.operation.rollback",
	update: "ui.hub.lifecycle.operation.update",
	create: "ui.hub.lifecycle.operation.create",
	upload: "ui.hub.lifecycle.operation.upload",
	preexisting: "ui.hub.lifecycle.operation.preexisting",
} as const;

/** Friendly label for a wire operation token; unknown tokens stay raw. */
const operationLabel = (operation: string): string => {
	const key = OPERATION_KEYS[operation as keyof typeof OPERATION_KEYS];
	return key ? t(key) : operation;
};

/**
 * Version history and rollback for one hub item (agent, team or skill).
 *
 * Lists retained revisions newest first as a radio group (the current revision
 * is readable and selectable, never disabled); selecting a non-current revision
 * offers a rollback through an explicit danger-styled confirm naming the target
 * revision. The write carries the current ETag as `if_match`, so a concurrent
 * edit is refused inline (412) rather than overwriting it, and a refusal
 * refetches the history so the next retry uses the refreshed ETag.
 */
export const HubRevisionHistoryDialog: FC<{
	family: HubFamily;
	scope: HubLifecycleScope;
	itemId: string;
	itemName: string;
	/** Signed-in viewer id, so an actor id matching it reads "By you". */
	viewerAccountId?: string;
	open: boolean;
	onClose: () => void;
}> = ({ family, scope, itemId, itemName, viewerAccountId, open, onClose }) => {
	useI18nLocale();
	const [selected, setSelected] = useState<number | null>(null);
	const [confirming, setConfirming] = useState(false);
	const [refusalSeq, setRefusalSeq] = useState(0);
	const [refusal, setRefusal] = useState<string | null>(null);
	const [rolledBackTo, setRolledBackTo] = useState<number | null>(null);
	const cancelRef = useRef<HTMLButtonElement | null>(null);
	const radioRefs = useRef(new Map<number, HTMLButtonElement>());
	const query = useHubRevisionsQuery({ family, scope, itemId, enabled: open });
	const rollback = useRollbackHubItem();

	const revisions = [...(query.data?.revisions ?? [])].sort(
		(a, b) => b.content_revision - a.content_revision,
	);
	// The current revision is the default checked radio, so it is readable and
	// keyboard-focusable; picking it clears any rollback target.
	const activeRevision =
		selected ??
		query.data?.content_revision ??
		revisions[0]?.content_revision ??
		null;
	const target =
		activeRevision === null
			? undefined
			: revisions.find(
					(revision) =>
						revision.content_revision === activeRevision && !revision.current,
				);
	const unsupported = query.isError && isHubLifecycleUnsupported(query.error);

	// Reset transient state whenever the dialog closes or another item opens.
	// biome-ignore lint/correctness/useExhaustiveDependencies: itemId resets the per-item selection; rollback.reset is stable.
	useEffect(() => {
		if (!open) {
			setSelected(null);
			setConfirming(false);
			setRefusal(null);
			setRolledBackTo(null);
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
		setRolledBackTo(null);
		rollback.mutate(
			{
				family,
				scope,
				itemId,
				contentRevision: target.content_revision,
				ifMatch: query.data.revision,
			},
			{
				onSuccess: (_data, variables) => {
					setConfirming(false);
					setSelected(null);
					setRolledBackTo(variables.contentRevision);
				},
				onError: (error) => {
					setRefusal(hubLifecycleErrorMessage(error));
					setRefusalSeq((seq) => seq + 1);
					// The ETag we sent may be stale (412/precondition/404). Re-read
					// history immediately so the next retry carries the fresh one.
					void query.refetch();
				},
			},
		);
	};

	const handleRadioKeyDown = (
		event: KeyboardEvent<HTMLButtonElement>,
		index: number,
	) => {
		if (revisions.length === 0) return;
		let nextIndex: number | null = null;
		if (event.key === "ArrowDown" || event.key === "ArrowRight") {
			nextIndex = (index + 1) % revisions.length;
		} else if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
			nextIndex = (index - 1 + revisions.length) % revisions.length;
		} else if (event.key === "Home") {
			nextIndex = 0;
		} else if (event.key === "End") {
			nextIndex = revisions.length - 1;
		}
		if (nextIndex === null) return;
		event.preventDefault();
		const next = revisions[nextIndex];
		setSelected(next.content_revision);
		radioRefs.current.get(next.content_revision)?.focus();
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
						<span className="inline-flex items-center gap-1.5">
							<Spinner size="xs" />
							<span>{t("ui.hub.lifecycle.history.rollback_busy")}</span>
						</span>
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
						{rolledBackTo !== null && (
							<output
								className="text-body-sm text-ink"
								data-testid="hub-history-rollback-succeeded"
							>
								{t("ui.hub.lifecycle.history.rollback_succeeded", {
									revision: String(rolledBackTo),
								})}
							</output>
						)}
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
								<ul
									aria-label={t("ui.hub.lifecycle.history.select")}
									className="flex flex-col gap-1.5"
								>
									{revisions.map((revision, index) => (
										<RevisionRow
											key={revision.content_revision}
											revision={revision}
											checked={activeRevision === revision.content_revision}
											viewerAccountId={viewerAccountId}
											buttonRef={(node) => {
												if (node)
													radioRefs.current.set(
														revision.content_revision,
														node,
													);
												else
													radioRefs.current.delete(revision.content_revision);
											}}
											onSelect={() => setSelected(revision.content_revision)}
											onKeyDown={(event) => handleRadioKeyDown(event, index)}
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
	checked: boolean;
	viewerAccountId?: string;
	buttonRef: (node: HTMLButtonElement | null) => void;
	onSelect: () => void;
	onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
}> = ({
	revision,
	checked,
	viewerAccountId,
	buttonRef,
	onSelect,
	onKeyDown,
}) => {
	const saved = formatCalendarDateTime(revision.created_at);
	const actor =
		viewerAccountId && revision.actor_account_id === viewerAccountId
			? t("ui.hub.lifecycle.history.by_you")
			: null;
	const meta = [
		saved,
		t("ui.hub.lifecycle.history.operation", {
			operation: operationLabel(revision.operation),
		}),
		actor,
		revision.version
			? t("ui.hub.lifecycle.history.version", { version: revision.version })
			: null,
	].filter((part): part is string => Boolean(part));
	return (
		<li>
			<button
				ref={buttonRef}
				type="button"
				aria-current={checked ? "true" : undefined}
				tabIndex={checked ? 0 : -1}
				onClick={onSelect}
				onKeyDown={onKeyDown}
				data-testid="hub-history-revision"
				data-revision={revision.content_revision}
				className={cn(
					"flex w-full min-w-0 flex-col gap-1 rounded-md border border-hairline px-3 py-2 text-start",
					"focus-visible:outline-2 focus-visible:outline-focus",
					checked
						? "border-control bg-surface"
						: "bg-transparent hover:bg-sunken",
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
						{t("ui.hub.lifecycle.history.saved", { date: saved })}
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
