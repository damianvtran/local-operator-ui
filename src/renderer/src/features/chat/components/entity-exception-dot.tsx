import { hubAutoPushUnavailableText } from "@features/agents/components/hub-link-policy-controls";
import { hubLinkView } from "@features/agents/hub-link-adapter";
import {
	hubDirectionStateText,
	hubFailureReasonText,
	hubMarkFailureDetail,
	hubReasonText,
	hubUnresolvedDetailText,
} from "@features/agents/hub-link-copy";
import { hubLinkSourceLabel } from "@features/agents/hub-link-source";
import {
	type HubLinkMarkView,
	hubLinkMark,
} from "@features/agents/hub-link-view";
import { hubLinksKey } from "@shared/api/local-operator/hub-link-hooks";
import type {
	HubLink,
	HubUnresolvedLink,
} from "@shared/api/local-operator/hub-links";
import {
	type HubMark,
	type HubUpdateItem,
	hubMarkDetail,
} from "@shared/api/local-operator/hub-updates";
import { Button } from "@shared/components/ui/button";
import {
	Popover,
	PopoverAnchor,
	PopoverContent,
} from "@shared/components/ui/popover";
import { Tooltip } from "@shared/components/ui/tooltip";
import {
	type WithoutParams,
	formatDateTime,
	listSeparator,
	t,
} from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { useQueryClient } from "@tanstack/react-query";
import { useId, useRef, useState } from "react";

const POPOVER_COLLISION_PADDING = 8;

const MARK_STATE_KEY: Record<string, WithoutParams> = {
	healthy: "ui.hub.links.mark_healthy",
	review: "ui.hub.links.mark_review",
	failed: "ui.hub.links.mark_failed",
	available: "ui.hub.links.mark_available",
	busy: "ui.hub.links.mark_busy",
	applied: "ui.hub.links.mark_applied",
};

const EXCEPTION_PRIORITY: Record<string, number> = {
	failed: 3,
	review: 2,
	available: 1,
};

export type AuthorizedHubMembership = {
	tenant_id: string;
	tenant_name: string;
	status: string;
};

export type EntityExceptionDotProps = {
	entityKey: string;
	kind: "agent" | "team";
	name: string;
	displayName: string;
	restException: "failed" | "warning" | "available";
	linkedOrigins: readonly HubLink[];
	unresolvedOrigins: readonly HubUnresolvedLink[];
	fullHubLinks: boolean;
	hubMark: HubMark | null;
	hubItem: HubUpdateItem | undefined;
	proposal: { count: number; open: () => void } | null;
	authorizedMemberships: readonly AuthorizedHubMembership[];
	mayReadMemberships: boolean;
	membershipsFetching: boolean;
	onRefetchMemberships: () => void;
	hubItemsById: boolean;
	legacyNameAmbiguous: boolean;
	hubCanWrite: boolean;
	hubPending: boolean;
	hubNote?: { message: string; tone: "info" | "error" };
	onRetryOrigin: (link: HubLink) => Promise<void>;
	onApplyOrigin: (link: HubLink) => Promise<void>;
	onPressLegacyMark: () => Promise<void>;
	onResolveUnresolved: () => void;
	onOpenDetail: () => void;
	className?: string;
};

function formatCheckedAt(timestamp: string | null | undefined): string | null {
	if (!timestamp || !Number.isFinite(Date.parse(timestamp))) return null;
	const time = formatDateTime(new Date(timestamp), {
		dateStyle: "medium",
		timeStyle: "short",
	});
	return t("ui.hub.status.last_checked", { time });
}

function originIssueReason(link: HubLink, mark: HubLinkMarkView): string {
	const dirStatus = link[mark.direction];
	if (dirStatus.error_class || dirStatus.safe_message?.trim()) {
		return hubFailureReasonText(dirStatus);
	}
	if (
		mark.direction === "push" &&
		link.policy.auto_push &&
		!link.eligibility.can_auto_push &&
		link.eligibility.reason
	) {
		return hubAutoPushUnavailableText(link.eligibility.reason);
	}
	if (dirStatus.classification) {
		return hubReasonText(dirStatus.classification);
	}
	return hubDirectionStateText(dirStatus);
}

function originTooltipDetail(link: HubLink, mark: HubLinkMarkView): string {
	const dirStatus = link[mark.direction];
	if (dirStatus.error_class) return hubMarkFailureDetail(dirStatus);
	if (dirStatus.safe_message?.trim()) return hubFailureReasonText(dirStatus);
	if (
		mark.direction === "push" &&
		link.policy.auto_push &&
		!link.eligibility.can_auto_push &&
		link.eligibility.reason
	) {
		return hubAutoPushUnavailableText(link.eligibility.reason);
	}
	if (dirStatus.classification) return hubReasonText(dirStatus.classification);
	return "";
}

/**
 * Interactive trailing exception dot for sidebar Agent/Team rows.
 *
 * WHY a sibling trailing control rather than an aria-hidden span inside the
 * launcher button: the old span vanished on row hover (under `[>] [⋮]`),
 * erased the team's chat count, and staged a blank draft on click with no way
 * to see what failed. Placing this dot in the row's second grid column keeps
 * the chat count visible in column 1, keeps the dot hoverable/clickable even
 * while the row hover rail is active, and opens a calm issue popover with the
 * exact cause and direct Retry / Pull / Confirm source actions.
 *
 * The button deliberately carries no `hover:bg-row-hover`: the row wrapper owns
 * the hover fill across both grid columns so staged rows keep their selection
 * ground intact under the pointer.
 */
export function EntityExceptionDot({
	entityKey,
	kind,
	name,
	displayName,
	restException,
	linkedOrigins,
	unresolvedOrigins,
	fullHubLinks,
	hubMark,
	hubItem,
	proposal,
	authorizedMemberships,
	mayReadMemberships,
	membershipsFetching,
	onRefetchMemberships,
	hubItemsById,
	legacyNameAmbiguous,
	hubCanWrite,
	hubPending,
	hubNote,
	onRetryOrigin,
	onApplyOrigin,
	onPressLegacyMark,
	onResolveUnresolved,
	onOpenDetail,
	className,
}: EntityExceptionDotProps) {
	useI18nLocale();
	const queryClient = useQueryClient();
	const [open, setOpen] = useState(false);
	const [actionError, setActionError] = useState<string | null>(null);
	const buttonRef = useRef<HTMLButtonElement>(null);
	const titleId = useId();
	const sourceUnresolvedId = useId();
	const sourceSignInId = useId();
	const issueIdPrefix = useId();

	const proposalCount = kind === "agent" ? (proposal?.count ?? 0) : 0;
	const originEntries = linkedOrigins.map((link) => ({
		link,
		mark: hubLinkMark(hubLinkView(link)),
	}));
	const actionableOrigins = originEntries
		.filter((entry) => entry.mark.kind in EXCEPTION_PRIORITY)
		.sort(
			(a, b) =>
				(EXCEPTION_PRIORITY[b.mark.kind] ?? 0) -
				(EXCEPTION_PRIORITY[a.mark.kind] ?? 0),
		);
	const hasLegacyHubException =
		!fullHubLinks &&
		Boolean(hubItem) &&
		Boolean(hubMark && hubMark.kind in EXCEPTION_PRIORITY);
	const hasHubException =
		actionableOrigins.length > 0 ||
		unresolvedOrigins.length > 0 ||
		hasLegacyHubException;

	const dotTone =
		restException === "failed"
			? "bg-danger"
			: restException === "warning"
				? "bg-warning"
				: "bg-ink-muted";

	const buttonBaseClass = cn(
		className,
		"flex size-6 shrink-0 items-center justify-center rounded-md focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent",
	);

	// Agent pending proposals ONLY: open proposal review directly on click,
	// preserving the existing proposal testid and data attributes.
	if (kind === "agent" && proposal && proposalCount > 0 && !hasHubException) {
		const proposalLabel = [
			displayName,
			t("ui.agents.proposals.waiting", { count: proposalCount }),
		].join(listSeparator());
		return (
			<Tooltip content={proposalLabel} side="top" disableHoverableContent>
				<button
					type="button"
					data-entity-exception={restException}
					data-testid="profile-proposal-row-badge"
					data-proposal-badge={name}
					aria-label={proposalLabel}
					className={buttonBaseClass}
					onClick={(event) => {
						event.stopPropagation();
						proposal.open();
					}}
				>
					<span
						aria-hidden="true"
						className={cn(
							"size-1.5 rounded-full forced-colors:bg-[CanvasText]",
							dotTone,
						)}
					/>
				</button>
			</Tooltip>
		);
	}

	const displayedOrigins =
		actionableOrigins.length > 0 ? actionableOrigins : originEntries;
	const unresolvedDetails = [
		...new Set(
			unresolvedOrigins
				.map((row) => hubUnresolvedDetailText(row.detail))
				.filter((text): text is string => text !== null),
		),
	];

	// Build concise plain-language aria-label and tooltip without ever
	// interpolating the literal "Source unavailable" placeholder.
	let ariaLabel: string;
	let tooltipText: string;
	if (displayedOrigins.length > 0) {
		const primary = displayedOrigins[0];
		const primarySource = hubLinkSourceLabel(
			primary.link,
			authorizedMemberships,
		);
		const primaryState = t(
			MARK_STATE_KEY[primary.mark.kind] ?? "ui.hub.links.mark_healthy",
		);
		ariaLabel = [displayName, primarySource, primaryState]
			.filter((part): part is string => Boolean(part))
			.join(listSeparator());
		const detail = originTooltipDetail(primary.link, primary.mark);
		tooltipText = detail
			? `${ariaLabel}${listSeparator()}${detail}`
			: ariaLabel;
	} else if (unresolvedOrigins.length > 0) {
		ariaLabel = t("ui.hub.links.unresolved_mark", { item: displayName });
		const why = unresolvedDetails.join(" ");
		tooltipText = why ? `${ariaLabel} ${why}` : ariaLabel;
	} else if (!fullHubLinks && hubMark && hubItem) {
		const legacySource = t("ui.hub.links.source_label_public");
		const legacyState = t(
			MARK_STATE_KEY[hubMark.kind] ?? "ui.hub.links.mark_healthy",
		);
		ariaLabel = [displayName, legacySource, legacyState].join(listSeparator());
		const detail = hubItem.last_error?.trim()
			? t("ui.hub.links.incoming_failed_reason", {
					reason: hubItem.last_error.trim(),
				})
			: hubItem.error_class
				? hubReasonText(hubItem.error_class)
				: hubMarkDetail(hubItem, hubMark);
		tooltipText = detail
			? `${ariaLabel}${listSeparator()}${detail}`
			: ariaLabel;
	} else {
		ariaLabel = displayName;
		tooltipText = displayName;
	}

	const legacyWriteBlocked =
		!hubItemsById && (legacyNameAmbiguous || !name.trim());
	const showsWriteAction = displayedOrigins.some(
		({ mark }) => mark.action === "retry" || mark.action === "apply",
	);
	const inlineError =
		actionError ?? (hubNote?.tone === "error" ? hubNote.message : null);

	const refetchSource = () => {
		if (mayReadMemberships) onRefetchMemberships();
		void queryClient.invalidateQueries({ queryKey: hubLinksKey });
	};

	const runAction = async (work: () => Promise<void>) => {
		setActionError(null);
		try {
			await work();
		} catch {
			setActionError(t("ui.hub.links.retry_failed"));
		}
	};

	return (
		<Popover
			open={open}
			onOpenChange={(next) => {
				setOpen(next);
				if (!next) setActionError(null);
			}}
		>
			<Tooltip content={tooltipText} side="top" disableHoverableContent>
				<PopoverAnchor asChild>
					<button
						ref={buttonRef}
						type="button"
						data-entity-exception={restException}
						data-testid={
							proposalCount > 0 ? "profile-proposal-row-badge" : undefined
						}
						data-proposal-badge={proposalCount > 0 ? name : undefined}
						aria-label={ariaLabel}
						aria-haspopup="dialog"
						aria-expanded={open}
						className={buttonBaseClass}
						onClick={(event) => {
							event.stopPropagation();
							setOpen((current) => !current);
						}}
					>
						<span
							aria-hidden="true"
							className={cn(
								"size-1.5 rounded-full forced-colors:bg-[CanvasText]",
								dotTone,
							)}
						/>
					</button>
				</PopoverAnchor>
			</Tooltip>
			<PopoverContent
				side="right"
				align="start"
				avoidCollisions
				collisionPadding={POPOVER_COLLISION_PADDING}
				aria-labelledby={titleId}
				data-entity-exception-popover={entityKey}
				className="max-h-[var(--radix-popover-content-available-height)] max-w-[min(20rem,var(--radix-popover-content-available-width))] overflow-y-auto"
				onCloseAutoFocus={(event) => {
					event.preventDefault();
					buttonRef.current?.focus();
				}}
			>
				<h4 id={titleId} className="mb-2 break-words text-heading text-ink">
					{displayName}
				</h4>

				{displayedOrigins.length > 0 && (
					<div className="flex flex-col gap-3">
						{displayedOrigins.map(({ link, mark }, index) => {
							const source = hubLinkSourceLabel(link, authorizedMemberships);
							const dirStatus = link[mark.direction];
							const directionLabel = t(
								mark.direction === "pull"
									? "ui.hub.links.direction_pull"
									: "ui.hub.links.direction_push",
							);
							const stateLabel = t(
								MARK_STATE_KEY[mark.kind] ?? "ui.hub.links.mark_healthy",
							);
							const headline =
								mark.kind === "failed" && mark.direction === "pull"
									? t("ui.hub.links.incoming_update_failed")
									: t("ui.chat.sidebar.entity.hub_status", {
											source: directionLabel,
											state: stateLabel,
										});
							const headlineTone =
								mark.kind === "failed"
									? "text-danger"
									: mark.kind === "review"
										? "text-warning"
										: "text-ink";
							const reason = originIssueReason(link, mark);
							const checkedLine = formatCheckedAt(dirStatus.last_checked_at);
							const issueId = `${issueIdPrefix}-${index}`;
							const unresolvedId = `${sourceUnresolvedId}-${index}`;
							const signInId = `${sourceSignInId}-${index}`;

							return (
								<div key={link.link_id} className="flex flex-col gap-2">
									{source ? (
										<p
											className="break-words text-meta text-ink-muted"
											data-hub-link-source=""
										>
											{source}
										</p>
									) : (
										<div
											className="flex items-start justify-between gap-3"
											data-hub-link-source-unresolved=""
										>
											<div className="flex min-w-0 flex-col gap-1">
												<p
													id={unresolvedId}
													className="text-meta text-ink-muted"
												>
													{t("ui.hub.links.source_unresolved")}
												</p>
												{!mayReadMemberships && (
													<p id={signInId} className="text-meta text-ink-muted">
														{t("ui.hub.links.sign_in_required")}
													</p>
												)}
											</div>
											<Button
												variant="outline"
												size="sm"
												disabled={membershipsFetching || !mayReadMemberships}
												aria-describedby={
													mayReadMemberships
														? unresolvedId
														: `${unresolvedId} ${signInId}`
												}
												onClick={refetchSource}
											>
												{t(
													membershipsFetching
														? "ui.hub.links.retrying"
														: "ui.hub.links.retry",
												)}
											</Button>
										</div>
									)}

									<div className="flex flex-col gap-2 rounded-md border border-hairline bg-sunken p-3">
										<p
											id={issueId}
											className={cn("text-body-sm", headlineTone)}
										>
											{headline}
										</p>
										<p className="text-meta text-ink-muted">{reason}</p>
										{checkedLine && (
											<p className="text-meta text-ink-dim">{checkedLine}</p>
										)}
										{mark.action === "retry" && (
											<div>
												<Button
													variant="outline"
													size="sm"
													disabled={
														hubPending || !hubCanWrite || legacyWriteBlocked
													}
													aria-describedby={issueId}
													onClick={() =>
														void runAction(() => onRetryOrigin(link))
													}
												>
													{t(
														hubPending
															? "ui.hub.links.retrying"
															: "ui.hub.links.retry_update",
													)}
												</Button>
											</div>
										)}
										{mark.action === "apply" && (
											<div>
												<Button
													variant="outline"
													size="sm"
													disabled={
														hubPending || !hubCanWrite || legacyWriteBlocked
													}
													aria-describedby={issueId}
													onClick={() =>
														void runAction(() => onApplyOrigin(link))
													}
												>
													{t("ui.hub.subscriptions.pull")}
												</Button>
											</div>
										)}
									</div>
								</div>
							);
						})}

						{legacyWriteBlocked && showsWriteAction && (
							<output
								data-hub-legacy-blocked=""
								className="block text-meta text-warning"
							>
								{legacyNameAmbiguous && (
									<span className="block">
										{t("ui.hub.links.name_ambiguous")}
									</span>
								)}
								{(!name.trim() || legacyNameAmbiguous) &&
									t("ui.hub.links.legacy_retry_unverified")}
							</output>
						)}

						{inlineError && (
							<p role="alert" className="text-meta text-danger">
								{inlineError}
							</p>
						)}
					</div>
				)}

				{displayedOrigins.length === 0 && unresolvedOrigins.length > 0 && (
					<div className="flex flex-col gap-2">
						<p className="text-meta text-ink-muted">
							{t("ui.hub.links.source_not_confirmed")}
						</p>
						<div className="flex flex-col gap-2 rounded-md border border-hairline bg-sunken p-3">
							<p className="text-body-sm text-warning">
								{t("ui.hub.links.unresolved_what", { item: displayName })}
							</p>
							{unresolvedDetails.length > 0 ? (
								unresolvedDetails.map((detailText) => (
									<p key={detailText} className="text-meta text-ink-muted">
										{detailText}
									</p>
								))
							) : (
								<p className="text-meta text-ink-muted">
									{t("ui.hub.links.unresolved_why", { item: displayName })}
								</p>
							)}
							<div>
								<Button
									variant="outline"
									size="sm"
									onClick={() => {
										setOpen(false);
										onResolveUnresolved();
									}}
								>
									{t("ui.hub.links.resolve_action")}
								</Button>
							</div>
						</div>
					</div>
				)}

				{displayedOrigins.length === 0 &&
					unresolvedOrigins.length === 0 &&
					!fullHubLinks &&
					hubMark &&
					hubItem && (
						<div className="flex flex-col gap-2">
							<p className="text-meta text-ink-muted" data-hub-link-source="">
								{t("ui.hub.links.source_label_public")}
							</p>
							<div className="flex flex-col gap-2 rounded-md border border-hairline bg-sunken p-3">
								<p
									id={issueIdPrefix}
									className={cn(
										"text-body-sm",
										hubMark.kind === "failed"
											? "text-danger"
											: hubMark.kind === "review"
												? "text-warning"
												: "text-ink",
									)}
								>
									{t("ui.chat.sidebar.entity.hub_status", {
										source: t("ui.hub.links.direction_pull"),
										state: t(
											MARK_STATE_KEY[hubMark.kind] ??
												"ui.hub.links.mark_healthy",
										),
									})}
								</p>
								{hubItem.last_error?.trim() ? (
									<p className="text-meta text-ink-muted">
										{t("ui.hub.links.incoming_failed_reason", {
											reason: hubItem.last_error.trim(),
										})}
									</p>
								) : hubItem.error_class ? (
									<p className="text-meta text-ink-muted">
										{hubReasonText(hubItem.error_class)}
									</p>
								) : (
									<p className="text-meta text-ink-muted">
										{hubMarkDetail(hubItem, hubMark)}
									</p>
								)}
								{formatCheckedAt(hubItem.last_checked_at) && (
									<p className="text-meta text-ink-dim">
										{formatCheckedAt(hubItem.last_checked_at)}
									</p>
								)}
								{hubMark.kind === "failed" && hubMark.retryable && (
									<div>
										<Button
											variant="outline"
											size="sm"
											disabled={hubPending || !hubCanWrite}
											aria-describedby={issueIdPrefix}
											onClick={() => void runAction(onPressLegacyMark)}
										>
											{t(
												hubPending
													? "ui.hub.links.retrying"
													: "ui.hub.links.retry_update",
											)}
										</Button>
									</div>
								)}
								{hubMark.kind === "available" && (
									<div>
										<Button
											variant="outline"
											size="sm"
											disabled={hubPending || !hubCanWrite}
											aria-describedby={issueIdPrefix}
											onClick={() => void runAction(onPressLegacyMark)}
										>
											{t("ui.hub.subscriptions.pull")}
										</Button>
									</div>
								)}
							</div>
							{inlineError && (
								<p role="alert" className="text-meta text-danger">
									{inlineError}
								</p>
							)}
						</div>
					)}

				{kind === "agent" && proposal && proposalCount > 0 && (
					<div className="mt-3 flex items-center justify-between gap-2 rounded-md border border-hairline bg-sunken px-3 py-2">
						<p className="text-meta text-ink-muted">
							{t("ui.agents.proposals.waiting", { count: proposalCount })}
						</p>
						<Button
							variant="outline"
							size="sm"
							onClick={() => {
								setOpen(false);
								proposal.open();
							}}
						>
							{t("ui.agents.proposals.review")}
						</Button>
					</div>
				)}

				{(displayedOrigins.length > 0 ||
					(!fullHubLinks && Boolean(hubMark && hubItem))) && (
					<div className="mt-3 flex justify-end border-t border-hairline pt-2">
						<Button
							variant="ghost"
							size="sm"
							onClick={() => {
								setOpen(false);
								onOpenDetail();
							}}
						>
							{t(
								kind === "team"
									? "ui.chat.sidebar.entity.manage_team"
									: "ui.chat.sidebar.entity.manage_agent",
							)}
						</Button>
					</div>
				)}
			</PopoverContent>
		</Popover>
	);
}
