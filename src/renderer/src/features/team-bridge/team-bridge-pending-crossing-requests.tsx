/**
 * Account-scoped pending Team Bridge Crossing requests rendered above ALL 3
 * `noOrgPanel` arms (personal/free, lapsed/ended trial, and unentitled/community)
 * so invited users without an active Team plan immediately see who invited them
 * and can take the appropriate Console action (30-day cardless Team trial when
 * eligible, or Manage Team / Subscribe when trial ended or ineligible).
 */
import { Badge } from "@shared/components/ui/badge";
import { Button } from "@shared/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogTitle,
} from "@shared/components/ui/dialog";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@shared/components/ui/select";
import { formatDateTime, isolateLtr, t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { openConsolePage } from "@shared/utils/radient-account-copy";
import { Building2, Clock, ExternalLink } from "lucide-react";
import { type FC, type ReactNode, useId, useState } from "react";
import type {
	TeamBridgeCrossingCandidateTenant,
	TeamBridgeCrossingRequest,
} from "../../../../shared/team-bridge-contract";
import {
	crossingConsoleUrl,
	crossingRequestRowKey,
	crossingSubscribeUrl,
	crossingTrialUrl,
	resolveCrossingRequestReviewState,
	splitEscalatedRequestIds,
} from "./team-bridge-crossing-model";
import {
	useCrossingRequests,
	useDeclineCrossingRequest,
} from "./use-team-bridge-crossing";

const WRAP_SAFE_CTA_CLASS =
	"h-auto min-h-7 max-w-full whitespace-normal py-1 text-start";

function formatStamp(value: string | null | undefined): string | null {
	if (!value) return null;
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) return null;
	return formatDateTime(date, { dateStyle: "medium", timeStyle: "short" });
}

export const TeamBridgePendingCrossingRequestsView: FC<{
	requests: readonly TeamBridgeCrossingRequest[];
	candidateTenants?: readonly TeamBridgeCrossingCandidateTenant[];
	/** Explicitly disables the 30-day trial pitch on ended-trial / ineligible arms. */
	trialEligible?: boolean;
	fallbackTenantId?: string | null;
	busyId?: string | null;
	declineError?: string | null;
	onClearDeclineError?: () => void;
	onDecline?: (requestId: string, options?: { tenantId?: string }) => unknown;
}> = ({
	requests,
	candidateTenants,
	trialEligible = true,
	fallbackTenantId = null,
	busyId = null,
	declineError = null,
	onClearDeclineError,
	onDecline,
}) => {
	useI18nLocale();
	const declineOrgFieldId = useId();
	const [decliningRequest, setDecliningRequest] =
		useState<TeamBridgeCrossingRequest | null>(null);
	const [declineTenantId, setDeclineTenantId] = useState("");
	if (requests.length === 0) return null;

	const candidateList = candidateTenants ?? [];
	const candidatesAllowTrial =
		candidateList.length === 0 ||
		candidateList.some((tenant) => tenant.trial_eligible);
	const canPitchTrial = trialEligible && candidatesAllowTrial;
	const subscribeTenantId =
		fallbackTenantId ?? candidateList[0]?.tenant_id ?? null;
	const declineBusy =
		decliningRequest !== null && busyId === decliningRequest.id;
	const splitRequestIds = splitEscalatedRequestIds(requests);
	const rowStates = requests.map((request) => {
		const review = resolveCrossingRequestReviewState(request, {
			candidateTenants,
			defaultTenantId: fallbackTenantId,
			splitPerEscalatedOrg: splitRequestIds.has(request.id),
		});
		const rowCanPitchTrial =
			review.reviewRole === "org_admin"
				? trialEligible && review.billingCta === "trial"
				: canPitchTrial;
		const rowSubscribeTenantId =
			review.reviewRole === "org_admin"
				? (review.unentitledTenantId ?? subscribeTenantId)
				: subscribeTenantId;
		return { request, review, rowCanPitchTrial, rowSubscribeTenantId };
	});
	const actionableRows = rowStates.filter(
		({ review }) => !review.waitingForAdminApproval,
	);
	const headerCanPitchTrial = actionableRows.some(
		({ rowCanPitchTrial }) => rowCanPitchTrial,
	);
	const decliningReview = decliningRequest
		? resolveCrossingRequestReviewState(decliningRequest, {
				candidateTenants,
				defaultTenantId: fallbackTenantId,
				splitPerEscalatedOrg: splitRequestIds.has(decliningRequest.id),
			})
		: null;
	const effectiveDeclineTenantId =
		decliningReview?.reviewRole === "org_admin"
			? decliningReview.declineOrgs.some(
					(org) => org.tenant_id === declineTenantId,
				)
				? declineTenantId
				: decliningReview.declineTenantId
			: undefined;

	return (
		<div className="px-6 pt-6">
			<section
				aria-label={t("ui.teamBridgeCrossing.pending_banner.title", {
					count: requests.length,
				})}
				data-crossing-pending-requests=""
				className="mx-auto w-full max-w-lg rounded-md border border-hairline bg-surface p-4 text-start"
			>
				<div className="flex flex-col gap-1">
					<h2 className="font-semibold text-body text-ink">
						{t("ui.teamBridgeCrossing.pending_banner.title", {
							count: requests.length,
						})}
					</h2>
					{actionableRows.length > 0 && (
						<p
							data-crossing-pending-banner-subtitle=""
							className="text-body-sm text-ink-muted"
						>
							{headerCanPitchTrial
								? t("ui.teamBridgeCrossing.pending_banner.body")
								: t("ui.teamBridgeCrossing.pending_banner.body_subscribe")}
						</p>
					)}
				</div>
				<ul className="mt-3 flex flex-col divide-y divide-hairline">
					{rowStates.map(
						({ request, review, rowCanPitchTrial, rowSubscribeTenantId }) => {
							const orgName =
								request.source_tenant_name?.trim() || request.source_tenant_id;
							const channelPlain = `#${request.proposed_channel_name}`;
							const channelDisplay = isolateLtr(channelPlain);
							const expires = formatStamp(request.expires_at);
							const rowBusy = busyId === request.id;
							return (
								<li
									key={crossingRequestRowKey(request)}
									data-pending-crossing-id={request.id}
									data-crossing-review-role={request.review_role}
									data-crossing-escalated-tenant-id={
										request.escalated_tenant_id
									}
									className="flex flex-col gap-2 py-3 first:pt-1 last:pb-1"
								>
									<div className="flex items-start gap-2.5">
										<span
											aria-hidden="true"
											className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-sm bg-elevated text-accent"
										>
											<Building2 size={15} />
										</span>
										<div className="flex min-w-0 flex-1 flex-col gap-0.5">
											<div className="flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1">
												<div className="flex min-w-0 flex-wrap items-center gap-2">
													<span
														title={channelPlain}
														className="truncate font-medium text-body-sm text-ink"
													>
														{channelDisplay}
													</span>
													<Badge variant="neutral">
														{t("ui.teamBridgeCrossing.badge.external_private")}
													</Badge>
													{review.reviewRole === "org_admin" && (
														<Badge
															variant="info"
															data-crossing-admin-review-badge=""
														>
															{t("ui.teamBridgeCrossing.badge.admin_review")}
														</Badge>
													)}
												</div>
												{expires && (
													<span className="shrink-0 text-meta text-ink-dim">
														{t("ui.teamBridgeCrossing.requests.expires", {
															time: expires,
														})}
													</span>
												)}
											</div>
											<p className="text-body-sm text-ink-muted">
												{request.initiator_label?.trim()
													? t("ui.teamBridgeCrossing.requests.from", {
															org: orgName,
															initiator: request.initiator_label.trim(),
														})
													: t("ui.teamBridgeCrossing.requests.from_org", {
															org: orgName,
														})}
											</p>
											{review.reviewRole === "org_admin" &&
												review.escalatedOrgDisplay && (
													<p
														data-crossing-escalated-subtitle=""
														className="min-w-0 break-words text-meta text-ink-muted"
													>
														{review.escalatedRecipientDisplay
															? t(
																	"ui.teamBridgeCrossing.requests.escalated_for",
																	{
																		recipient: review.escalatedRecipientDisplay,
																		org: review.escalatedOrgDisplay,
																	},
																)
															: t(
																	"ui.teamBridgeCrossing.requests.escalated_for_org",
																	{
																		org: review.escalatedOrgDisplay,
																	},
																)}
													</p>
												)}
											{review.waitingForAdminApproval && (
												<p
													data-crossing-waiting-admin=""
													className="flex min-w-0 items-start gap-1.5 text-meta text-ink-muted"
												>
													<Clock
														size={13}
														aria-hidden="true"
														className="mt-0.5 shrink-0 text-ink-dim"
													/>
													<span className="min-w-0 break-words">
														{t(
															"ui.teamBridgeCrossing.requests.waiting_admin_approval",
															{
																orgs: review.pendingEscalatedOrgNames,
															},
														)}
													</span>
												</p>
											)}
											{request.existing_external_orgs &&
												request.existing_external_orgs.length > 0 && (
													<p className="text-meta text-ink-muted">
														{t(
															"ui.teamBridgeCrossing.requests.already_connected",
															{
																orgs: request.existing_external_orgs.join(", "),
															},
														)}
													</p>
												)}
											{request.note?.trim() && (
												<p
													dir="auto"
													className="line-clamp-2 text-meta text-ink-muted"
												>
													{request.note.trim()}
												</p>
											)}
										</div>
									</div>
									<div className="flex flex-wrap items-center gap-2">
										{!review.waitingForAdminApproval &&
											(rowCanPitchTrial ? (
												<Button
													type="button"
													size="sm"
													variant="primary"
													className={WRAP_SAFE_CTA_CLASS}
													data-crossing-no-org-trial=""
													onClick={() => openConsolePage(crossingTrialUrl())}
												>
													{t("ui.teamBridgeCrossing.console.start_trial")}
													<ExternalLink size={12} aria-hidden="true" />
												</Button>
											) : (
												<Button
													type="button"
													size="sm"
													variant="primary"
													className={WRAP_SAFE_CTA_CLASS}
													data-crossing-no-org-subscribe=""
													onClick={() =>
														openConsolePage(
															crossingSubscribeUrl(rowSubscribeTenantId),
														)
													}
												>
													{t("ui.teamBridgeCrossing.console.manage_team")}
													<ExternalLink size={12} aria-hidden="true" />
												</Button>
											))}
										<Button
											type="button"
											size="sm"
											variant="secondary"
											className={WRAP_SAFE_CTA_CLASS}
											data-crossing-no-org-review=""
											onClick={() =>
												openConsolePage(
													crossingConsoleUrl(
														review.reviewRole === "org_admin"
															? (review.declineTenantId ?? null)
															: null,
														{
															tab: "requests",
															crossing: request.id,
														},
													),
												)
											}
										>
											{t("ui.teamBridgeCrossing.pending_banner.review_console")}
											<ExternalLink size={12} aria-hidden="true" />
										</Button>
										{onDecline && (
											<Button
												type="button"
												size="sm"
												variant="ghost"
												disabled={rowBusy}
												data-crossing-no-org-decline={request.id}
												onClick={() => {
													onClearDeclineError?.();
													setDecliningRequest(request);
													setDeclineTenantId(review.declineTenantId ?? "");
												}}
											>
												{t("ui.teamBridgeCrossing.requests.decline")}
											</Button>
										)}
									</div>
								</li>
							);
						},
					)}
				</ul>
			</section>

			<Dialog
				open={decliningRequest !== null}
				onOpenChange={(next) => {
					if (!next && !declineBusy) {
						onClearDeclineError?.();
						setDecliningRequest(null);
					}
				}}
			>
				<DialogContent className="gap-4" closeDisabled={declineBusy}>
					<DialogTitle>
						{t("ui.teamBridgeCrossing.requests.decline_title")}
					</DialogTitle>
					<DialogDescription className="text-body-sm text-ink-muted">
						{decliningRequest &&
							t("ui.teamBridgeCrossing.requests.decline_body", {
								org:
									decliningRequest.source_tenant_name?.trim() ||
									decliningRequest.source_tenant_id,
								channel: isolateLtr(
									`#${decliningRequest.proposed_channel_name}`,
								),
							})}
					</DialogDescription>
					{decliningReview?.reviewRole === "org_admin" &&
						decliningReview.declineOrgs.length > 1 && (
							<div className="flex flex-col gap-1">
								<label
									htmlFor={declineOrgFieldId}
									className="text-body-sm text-ink-muted"
								>
									{t("ui.teamBridgeCrossing.accept_dialog.org_label")}
								</label>
								<Select
									value={effectiveDeclineTenantId ?? ""}
									onValueChange={setDeclineTenantId}
									disabled={declineBusy}
								>
									<SelectTrigger
										id={declineOrgFieldId}
										data-crossing-no-org-decline-org=""
									>
										<SelectValue />
									</SelectTrigger>
									<SelectContent>
										{decliningReview.declineOrgs.map((org) => (
											<SelectItem key={org.tenant_id} value={org.tenant_id}>
												{org.tenant_name || org.tenant_id}
											</SelectItem>
										))}
									</SelectContent>
								</Select>
							</div>
						)}
					{decliningReview?.reviewRole === "org_admin" &&
						decliningReview.declineOrgs.length === 1 && (
							<div className="flex flex-col gap-0.5 text-body-sm">
								<span className="text-ink-muted">
									{t("ui.teamBridgeCrossing.accept_dialog.org_label")}
								</span>
								<span
									className="font-medium text-ink"
									data-crossing-no-org-decline-single-org=""
								>
									{decliningReview.declineOrgs[0].tenant_name ||
										decliningReview.declineOrgs[0].tenant_id}
								</span>
							</div>
						)}
					{declineError && (
						<p role="alert" className="text-body-sm text-danger">
							{declineError}
						</p>
					)}
					<DialogFooter>
						<Button
							type="button"
							variant="ghost"
							disabled={declineBusy}
							onClick={() => {
								onClearDeclineError?.();
								setDecliningRequest(null);
							}}
						>
							{t("ui.teamBridgeCrossing.requests.keep")}
						</Button>
						<Button
							type="button"
							variant="danger"
							disabled={declineBusy}
							data-crossing-no-org-decline-confirm=""
							onClick={async () => {
								if (!decliningRequest || !onDecline) return;
								try {
									const ok = effectiveDeclineTenantId
										? await onDecline(decliningRequest.id, {
												tenantId: effectiveDeclineTenantId,
											})
										: await onDecline(decliningRequest.id);
									if (ok !== false) setDecliningRequest(null);
								} catch {
									// Error state is rendered inline inside this dialog.
								}
							}}
						>
							{t("ui.teamBridgeCrossing.requests.confirm_decline")}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</div>
	);
};

export const TeamBridgePendingCrossingRequests: FC<{
	enabled?: boolean;
	trialEligible?: boolean;
	fallbackTenantId?: string | null;
}> = ({ enabled = true, trialEligible = true, fallbackTenantId = null }) => {
	const requests = useCrossingRequests(enabled, {
		direction: "incoming",
		status: "pending",
	});
	const decline = useDeclineCrossingRequest();
	const [busyId, setBusyId] = useState<string | null>(null);
	const [declineError, setDeclineError] = useState<string | null>(null);

	const rows = requests.data?.requests ?? [];
	if (rows.length === 0) return null;

	return (
		<TeamBridgePendingCrossingRequestsView
			requests={rows}
			candidateTenants={requests.data?.candidate_tenants}
			trialEligible={trialEligible}
			fallbackTenantId={fallbackTenantId}
			busyId={busyId}
			declineError={declineError}
			onClearDeclineError={() => setDeclineError(null)}
			onDecline={async (requestId, options) => {
				setDeclineError(null);
				setBusyId(requestId);
				try {
					await decline.mutateAsync({
						requestId,
						...(options?.tenantId ? { tenantId: options.tenantId } : {}),
					});
					return true;
				} catch {
					setDeclineError(t("ui.teamBridgeCrossing.requests.action_error"));
					return false;
				} finally {
					setBusyId(null);
				}
			}}
		/>
	);
};

/**
 * Wraps any of the 3 `noOrgPanel` arms so pending Crossing requests always
 * surface directly above the arm inside one vertical scroll container without
 * clipping Arms 1 or 3 when 2+ pending requests stack on 720–800px viewports.
 */
export const TeamBridgeNoOrgWithCrossing: FC<{
	banner?: ReactNode;
	children: ReactNode;
}> = ({ banner, children }) => {
	if (!banner) return <>{children}</>;
	return (
		<div
			data-glass-region="canvas"
			data-crossing-no-org-shell=""
			className="flex h-full min-h-0 w-full flex-col overflow-y-auto bg-canvas"
		>
			<div className="shrink-0">{banner}</div>
			<div className="flex flex-1 flex-col [&>*]:h-auto [&>*]:min-h-full [&>*]:overflow-visible [&>*]:py-8">
				{children}
			</div>
		</div>
	);
};
