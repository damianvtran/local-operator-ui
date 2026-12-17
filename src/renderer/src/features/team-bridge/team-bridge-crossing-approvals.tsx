/**
 * Team Bridge Crossing sections inside Team Bridge -> Approvals:
 *   1. Shared channel requests (incoming cross-org invites)
 *   2. Outbound shared channel approvals (staged agent & MCP messages)
 *   3. Inbound held messages (external messages held under manual release)
 *
 * SAFETY INVARIANT: None of these three sections participate in the Agent
 * Approvals `Select all` / batch `Approve` toolbar. Every cross-tenant channel
 * acceptance, outbound message send, and inbound agent release is decided
 * individually by the human owner.
 */
import { DesktopControlError } from "@shared/api/local-operator/desktop-api";
import { Spinner } from "@shared/components/common/spinner";
import { Badge } from "@shared/components/ui/badge";
import { Button } from "@shared/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogTitle,
} from "@shared/components/ui/dialog";
import { Input } from "@shared/components/ui/input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@shared/components/ui/select";
import { Textarea } from "@shared/components/ui/textarea";
import { formatDateTime, isolateLtr, t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { openConsolePage } from "@shared/utils/radient-account-copy";
import {
	Building2,
	Clock,
	ExternalLink,
	Pencil,
	ShieldAlert,
} from "lucide-react";
import { type FC, useId, useRef, useState } from "react";
import type {
	TeamBridgeCrossingCandidateTenant,
	TeamBridgeCrossingInboundApproval,
	TeamBridgeCrossingOutboundApproval,
	TeamBridgeCrossingRequest,
	TeamBridgeDirectoryMember,
} from "../../../../shared/team-bridge-contract";
import { channelSlug } from "./team-bridge-create-dialog";
import {
	crossingConsoleUrl,
	crossingRequestRowKey,
	crossingSubscribeUrl,
	crossingTrialUrl,
	resolveCrossTenantMember,
	resolveCrossingRequestReviewState,
	splitEscalatedRequestIds,
} from "./team-bridge-crossing-model";
import { TeamBridgeAvatar } from "./team-bridge-profile-card";
import { TEAM_BRIDGE_RENAME_MAX } from "./team-bridge-rename-dialog";
import {
	crossingUnsupported,
	useAcceptCrossingRequest,
	useApproveCrossingOutbound,
	useCrossingInboundApprovals,
	useCrossingOutboundApprovals,
	useCrossingRequests,
	useDeclineCrossingRequest,
	useDiscardCrossingInbound,
	useRejectCrossingOutbound,
	useReleaseCrossingInbound,
} from "./use-team-bridge-crossing";

const WRAP_SAFE_CTA_CLASS =
	"h-auto min-h-7 max-w-full whitespace-normal py-1 text-start";

function formatStamp(value: string | null | undefined): string | null {
	if (!value) return null;
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) return null;
	return formatDateTime(date, { dateStyle: "medium", timeStyle: "short" });
}

/** Map known Crossing request refusal codes to calm, actionable user copy. */
export function crossingRequestErrorMessage(error: unknown): string {
	if (error instanceof DesktopControlError) {
		if (error.code === "conversation_name_taken") {
			return t("ui.teamBridgeCrossing.requests.error_name_taken");
		}
		if (
			error.code === "team_plan_required" ||
			error.code === "team_trial_ended"
		) {
			return t("ui.teamBridgeCrossing.requests.error_plan_required");
		}
	}
	return t("ui.teamBridgeCrossing.requests.action_error");
}

export type TeamBridgeCrossingApprovalsViewProps = {
	requests: readonly TeamBridgeCrossingRequest[];
	candidateTenants?: readonly TeamBridgeCrossingCandidateTenant[];
	outboundApprovals: readonly TeamBridgeCrossingOutboundApproval[];
	inboundApprovals: readonly TeamBridgeCrossingInboundApproval[];
	people?: readonly TeamBridgeDirectoryMember[];
	defaultTenantId?: string | null;
	loading?: boolean;
	loadError?: boolean;
	onRetry?: () => void;
	busyId?: string | null;
	acceptError?: string | null;
	declineError?: string | null;
	requestError?: string | null;
	outboundError?: string | null;
	inboundError?: string | null;
	onClearAcceptError?: () => void;
	onClearDeclineError?: () => void;
	onAcceptRequest: (input: {
		requestId: string;
		tenantId: string;
		channelName: string;
	}) => unknown;
	onDeclineRequest: (
		requestId: string,
		options?: { tenantId?: string },
	) => unknown;
	onApproveOutbound: (input: { approvalId: string; body?: string }) => unknown;
	onRejectOutbound: (approvalId: string) => unknown;
	onReleaseInbound: (approvalId: string) => unknown;
	onDiscardInbound: (approvalId: string) => unknown;
};

export const TeamBridgeCrossingAcceptDialog: FC<{
	open: boolean;
	request: TeamBridgeCrossingRequest | null;
	entitledTenants: readonly TeamBridgeCrossingCandidateTenant[];
	fallbackTenantId?: string | null;
	pending?: boolean;
	error?: string | null;
	onClose: () => void;
	onConfirm: (input: {
		requestId: string;
		tenantId: string;
		channelName: string;
	}) => void;
}> = ({
	open,
	request,
	entitledTenants,
	fallbackTenantId,
	pending = false,
	error = null,
	onClose,
	onConfirm,
}) => {
	useI18nLocale();
	const orgFieldId = useId();
	const channelFieldId = useId();
	const channelErrorId = useId();
	const channelInputRef = useRef<HTMLInputElement>(null);
	const initialOrg = entitledTenants[0]?.tenant_id ?? fallbackTenantId ?? "";
	const initialChannel = request
		? channelSlug(request.proposed_channel_name)
		: "";
	const [tenantId, setTenantId] = useState(initialOrg);
	const [channelName, setChannelName] = useState(initialChannel);
	const [validationError, setValidationError] = useState<string | null>(null);
	const [seededKey, setSeededKey] = useState<string | null>(null);
	const currentKey =
		open && request
			? `${request.id}:${request.escalated_tenant_id ?? ""}:${initialOrg}`
			: null;
	if (currentKey !== seededKey) {
		setSeededKey(currentKey);
		if (open && request) {
			setTenantId(initialOrg);
			setChannelName(channelSlug(request.proposed_channel_name));
			setValidationError(null);
		}
	}

	if (!request) return null;
	const singleTenant = entitledTenants.length === 1 ? entitledTenants[0] : null;
	const shownChannelError = validationError ?? error;
	const isOrgAdmin = request.review_role === "org_admin";
	// Derive the live target tenant against `entitledTenants` so a background
	// refetch that shrinks the allowed org list never leaves a stale selection.
	const effectiveTenantId =
		entitledTenants.length > 0
			? entitledTenants.some((tenant) => tenant.tenant_id === tenantId)
				? tenantId
				: entitledTenants[0].tenant_id
			: tenantId || fallbackTenantId || "";

	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (!next && !pending) onClose();
			}}
		>
			<DialogContent className="gap-4" closeDisabled={pending}>
				<DialogTitle>
					{t("ui.teamBridgeCrossing.accept_dialog.title")}
				</DialogTitle>
				<DialogDescription className="text-body-sm text-ink-muted">
					{singleTenant
						? t("ui.teamBridgeCrossing.accept_dialog.description_single", {
								org: singleTenant.tenant_name || singleTenant.tenant_id,
							})
						: t("ui.teamBridgeCrossing.accept_dialog.description")}
				</DialogDescription>
				<form
					noValidate
					className="flex flex-col gap-3"
					onSubmit={(event) => {
						event.preventDefault();
						if (pending || !effectiveTenantId) return;
						// Defense in depth: never allow accepting into an org outside the allowed list.
						if (
							entitledTenants.length > 0 &&
							!entitledTenants.some(
								(tenant) => tenant.tenant_id === effectiveTenantId,
							)
						) {
							return;
						}
						const slug = channelSlug(channelName);
						if (!slug) {
							setValidationError(
								t("ui.teamBridgeCrossing.accept_dialog.error_name_required"),
							);
							channelInputRef.current?.focus();
							return;
						}
						if ([...slug].length > TEAM_BRIDGE_RENAME_MAX) {
							setValidationError(
								t("ui.teamBridgeCrossing.accept_dialog.error_name_too_long", {
									max: TEAM_BRIDGE_RENAME_MAX,
								}),
							);
							channelInputRef.current?.focus();
							return;
						}
						setValidationError(null);
						onConfirm({
							requestId: request.id,
							tenantId: effectiveTenantId,
							channelName: slug,
						});
					}}
				>
					{entitledTenants.length > 1 ? (
						<div className="flex flex-col gap-1">
							<label
								htmlFor={orgFieldId}
								className="text-body-sm text-ink-muted"
							>
								{t("ui.teamBridgeCrossing.accept_dialog.org_label")}
							</label>
							<Select
								value={effectiveTenantId}
								onValueChange={setTenantId}
								disabled={pending}
							>
								<SelectTrigger id={orgFieldId} data-crossing-accept-org="">
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									{entitledTenants.map((tenant) => (
										<SelectItem key={tenant.tenant_id} value={tenant.tenant_id}>
											{tenant.tenant_name}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						</div>
					) : singleTenant ? (
						<div className="flex flex-col gap-0.5 text-body-sm">
							<span className="text-ink-muted">
								{t("ui.teamBridgeCrossing.accept_dialog.org_label")}
							</span>
							<span
								className="font-medium text-ink"
								data-crossing-accept-single-org=""
							>
								{singleTenant.tenant_name || singleTenant.tenant_id}
							</span>
						</div>
					) : null}
					<div className="flex flex-col gap-1">
						<label
							htmlFor={channelFieldId}
							className="text-body-sm text-ink-muted"
						>
							{t("ui.teamBridgeCrossing.accept_dialog.channel_label")}
						</label>
						<Input
							ref={channelInputRef}
							id={channelFieldId}
							value={channelName}
							disabled={pending}
							aria-invalid={shownChannelError ? true : undefined}
							aria-describedby={shownChannelError ? channelErrorId : undefined}
							onChange={(event) => {
								setChannelName(event.target.value);
								if (validationError) setValidationError(null);
							}}
							data-crossing-accept-channel=""
						/>
						{shownChannelError && (
							<p
								id={channelErrorId}
								role="alert"
								className="text-body-sm text-danger"
							>
								{shownChannelError}
							</p>
						)}
					</div>
					<p className="text-meta text-ink-dim">
						{t("ui.teamBridgeCrossing.accept_dialog.helper")}
					</p>
					<DialogFooter>
						<Button
							type="button"
							variant="ghost"
							disabled={pending}
							onClick={onClose}
						>
							{t("ui.teamBridge.rename.cancel")}
						</Button>
						<Button
							type="submit"
							variant="primary"
							disabled={pending || !effectiveTenantId}
							data-crossing-accept-confirm=""
						>
							{pending
								? t("ui.teamBridgeCrossing.accept_dialog.accepting")
								: isOrgAdmin
									? t("ui.teamBridgeCrossing.requests.approve")
									: t("ui.teamBridgeCrossing.accept_dialog.confirm")}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
};

export const TeamBridgeCrossingApprovalsSectionsView: FC<
	TeamBridgeCrossingApprovalsViewProps
> = ({
	requests,
	candidateTenants,
	outboundApprovals,
	inboundApprovals,
	people = [],
	defaultTenantId = null,
	loading = false,
	loadError = false,
	onRetry,
	busyId = null,
	acceptError = null,
	declineError = null,
	requestError = null,
	outboundError = null,
	inboundError = null,
	onClearAcceptError,
	onClearDeclineError,
	onAcceptRequest,
	onDeclineRequest,
	onApproveOutbound,
	onRejectOutbound,
	onReleaseInbound,
	onDiscardInbound,
}) => {
	useI18nLocale();
	const outboundEditErrorId = useId();
	const declineOrgFieldId = useId();
	const outboundEditorRef = useRef<HTMLTextAreaElement>(null);
	const [acceptingRequest, setAcceptingRequest] =
		useState<TeamBridgeCrossingRequest | null>(null);
	const [decliningRequest, setDecliningRequest] =
		useState<TeamBridgeCrossingRequest | null>(null);
	const [declineTenantId, setDeclineTenantId] = useState("");
	const [editingOutboundId, setEditingOutboundId] = useState<string | null>(
		null,
	);
	const [editedBody, setEditedBody] = useState("");
	const [outboundEditError, setOutboundEditError] = useState<string | null>(
		null,
	);

	const splitRequestIds = splitEscalatedRequestIds(requests);
	const acceptingReview = acceptingRequest
		? resolveCrossingRequestReviewState(acceptingRequest, {
				candidateTenants,
				defaultTenantId,
				splitPerEscalatedOrg: splitRequestIds.has(acceptingRequest.id),
			})
		: null;
	const decliningReview = decliningRequest
		? resolveCrossingRequestReviewState(decliningRequest, {
				candidateTenants,
				defaultTenantId,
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

	const totalRows =
		requests.length + outboundApprovals.length + inboundApprovals.length;

	if (totalRows === 0) {
		if (loading) {
			return (
				<div data-crossing-approvals-loading="">
					<Spinner
						size="sm"
						label={t("ui.teamBridgeCrossing.requests.loading")}
					/>
				</div>
			);
		}
		if (loadError) {
			return (
				<div
					role="alert"
					data-crossing-approvals-error=""
					className="flex flex-col items-start gap-2"
				>
					<p className="text-body-sm text-ink-muted">
						{t("ui.teamBridgeCrossing.requests.load_error")}
					</p>
					{onRetry && (
						<Button type="button" size="sm" variant="ghost" onClick={onRetry}>
							{t("ui.teamBridgeCrossing.requests.retry")}
						</Button>
					)}
				</div>
			);
		}
		return null;
	}

	const declinePending =
		decliningRequest !== null && busyId === decliningRequest.id;
	const acceptPending =
		acceptingRequest !== null && busyId === acceptingRequest.id;
	const dialogAcceptError = acceptError ?? requestError;
	const dialogDeclineError = declineError ?? requestError;

	return (
		<div className="flex flex-col gap-5" data-crossing-approvals-root="">
			{requests.length > 0 && (
				<section
					aria-label={t("ui.teamBridgeCrossing.requests.heading", {
						count: requests.length,
					})}
					data-crossing-section="requests"
					className="flex flex-col gap-2"
				>
					<div className="flex flex-wrap items-center justify-between gap-2">
						<h3 className="text-meta font-semibold tracking-wide text-ink-dim">
							{t("ui.teamBridgeCrossing.requests.heading", {
								count: requests.length,
							})}
						</h3>
						<Button
							type="button"
							size="sm"
							variant="ghost"
							onClick={() =>
								openConsolePage(
									crossingConsoleUrl(defaultTenantId, { tab: "requests" }),
								)
							}
						>
							{t("ui.teamBridgeCrossing.console.manage")}
							<ExternalLink size={12} aria-hidden="true" />
						</Button>
					</div>
					{requestError && !acceptingRequest && !decliningRequest && (
						<p role="alert" className="text-body-sm text-danger">
							{requestError}
						</p>
					)}
					<ul className="flex flex-col divide-y divide-hairline">
						{requests.map((request) => {
							const orgName =
								request.source_tenant_name?.trim() || request.source_tenant_id;
							const channelPlain = `#${request.proposed_channel_name}`;
							const channelDisplay = isolateLtr(channelPlain);
							const expires = formatStamp(request.expires_at);
							const rowBusy = busyId === request.id;
							const review = resolveCrossingRequestReviewState(request, {
								candidateTenants,
								defaultTenantId,
								splitPerEscalatedOrg: splitRequestIds.has(request.id),
							});
							return (
								<li
									key={crossingRequestRowKey(request)}
									data-crossing-request-id={request.id}
									data-crossing-review-role={request.review_role}
									data-crossing-escalated-tenant-id={
										request.escalated_tenant_id
									}
									className="flex gap-3 py-3 text-ink"
								>
									<span
										aria-hidden="true"
										className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-sm bg-elevated text-accent"
									>
										<Building2 size={15} />
									</span>
									<div className="flex min-w-0 flex-1 flex-col gap-1">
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
												className="line-clamp-2 text-body-sm text-ink-muted"
											>
												{request.note.trim()}
											</p>
										)}
										{!review.canAccept && review.billingCta !== null && (
											<p className="text-meta text-ink-muted">
												{review.billingCta === "trial"
													? t("ui.teamBridgeCrossing.requests.trial_hint")
													: t("ui.teamBridgeCrossing.requests.subscribe_hint")}
											</p>
										)}
										<div className="mt-1 flex flex-wrap items-center gap-2">
											{review.canAccept ? (
												<Button
													type="button"
													size="sm"
													variant="primary"
													disabled={rowBusy}
													data-crossing-request-accept=""
													onClick={() => {
														onClearAcceptError?.();
														setAcceptingRequest(request);
													}}
												>
													{review.reviewRole === "org_admin"
														? t("ui.teamBridgeCrossing.requests.approve")
														: t("ui.teamBridgeCrossing.requests.accept")}
												</Button>
											) : review.billingCta === "trial" ? (
												<Button
													type="button"
													size="sm"
													variant="primary"
													className={WRAP_SAFE_CTA_CLASS}
													data-crossing-request-trial=""
													onClick={() => openConsolePage(crossingTrialUrl())}
												>
													{t("ui.teamBridgeCrossing.console.start_trial")}
													<ExternalLink size={12} aria-hidden="true" />
												</Button>
											) : review.billingCta === "subscribe" ? (
												<Button
													type="button"
													size="sm"
													variant="secondary"
													className={WRAP_SAFE_CTA_CLASS}
													data-crossing-request-subscribe=""
													onClick={() =>
														openConsolePage(
															crossingSubscribeUrl(
																review.unentitledTenantId ?? defaultTenantId,
															),
														)
													}
												>
													{t("ui.teamBridgeCrossing.console.subscribe")}
													<ExternalLink size={12} aria-hidden="true" />
												</Button>
											) : null}
											<Button
												type="button"
												size="sm"
												variant={
													!review.canAccept && review.billingCta === null
														? "secondary"
														: "ghost"
												}
												disabled={rowBusy}
												data-crossing-request-decline=""
												onClick={() => {
													onClearDeclineError?.();
													setDecliningRequest(request);
													setDeclineTenantId(review.declineTenantId ?? "");
												}}
											>
												{t("ui.teamBridgeCrossing.requests.decline")}
											</Button>
										</div>
									</div>
								</li>
							);
						})}
					</ul>
				</section>
			)}

			{outboundApprovals.length > 0 && (
				<section
					aria-label={t("ui.teamBridgeCrossing.outbound.heading", {
						count: outboundApprovals.length,
					})}
					data-crossing-section="outbound"
					className="flex flex-col gap-2"
				>
					<h3 className="text-meta font-semibold tracking-wide text-ink-dim">
						{t("ui.teamBridgeCrossing.outbound.heading", {
							count: outboundApprovals.length,
						})}
					</h3>
					{outboundError && (
						<p role="alert" className="text-body-sm text-danger">
							{outboundError}
						</p>
					)}
					<ul className="flex flex-col divide-y divide-hairline">
						{outboundApprovals.map((approval) => {
							const editing = editingOutboundId === approval.id;
							const rowBusy = busyId === approval.id;
							const expires = formatStamp(approval.expires_at);
							const channelLabel = approval.channel_name
								? isolateLtr(`#${approval.channel_name}`)
								: approval.conversation_id;
							const agentLabel =
								approval.agent_name?.trim() ||
								t("ui.teamBridge.chief.fallback");
							const resolvedAgent = resolveCrossTenantMember(
								{
									account_id: approval.owner_account_id,
									kind: "agent",
									display_label: agentLabel,
									tenant_id: approval.tenant_id,
									endpoint_id: approval.actor_endpoint_id,
									agent_name: approval.agent_name,
								},
								people,
								approval.tenant_id,
							);
							const hasEmptyEditError = editing && outboundEditError !== null;
							return (
								<li
									key={approval.id}
									data-crossing-outbound-id={approval.id}
									className="flex gap-3 py-3 text-ink"
								>
									<TeamBridgeAvatar
										member={resolvedAgent}
										kind="agent"
										endpointId={approval.actor_endpoint_id}
										label={agentLabel}
										size={28}
										className="mt-0.5 size-7 text-meta"
									/>
									<div className="flex min-w-0 flex-1 flex-col gap-1.5">
										<div className="flex min-w-0 flex-wrap items-center gap-2 text-body-sm">
											<span className="truncate font-medium text-ink">
												{channelLabel}
											</span>
											<span className="truncate text-ink-muted">
												{agentLabel}
											</span>
											{approval.via_mcp_client?.trim() && (
												<Badge variant="neutral">
													{t("ui.teamBridgeCrossing.outbound.via_mcp", {
														client: approval.via_mcp_client.trim(),
													})}
												</Badge>
											)}
											{expires && (
												<span className="ms-auto shrink-0 text-meta text-ink-dim">
													{t("ui.teamBridgeCrossing.requests.expires", {
														time: expires,
													})}
												</span>
											)}
										</div>
										{editing ? (
											<div className="flex flex-col gap-1">
												<Textarea
													ref={outboundEditorRef}
													value={editedBody}
													disabled={rowBusy}
													aria-invalid={hasEmptyEditError ? true : undefined}
													aria-describedby={
														hasEmptyEditError ? outboundEditErrorId : undefined
													}
													onChange={(event) => {
														setEditedBody(event.target.value);
														if (
															outboundEditError &&
															event.target.value.trim().length > 0
														) {
															setOutboundEditError(null);
														}
													}}
													aria-label={t(
														"ui.teamBridgeCrossing.outbound.edit_label",
													)}
													rows={3}
													className="text-body-sm"
													data-crossing-outbound-editor=""
												/>
												{hasEmptyEditError && (
													<p
														id={outboundEditErrorId}
														role="alert"
														className="text-meta text-danger"
													>
														{outboundEditError}
													</p>
												)}
											</div>
										) : (
											<p
												dir="auto"
												className="whitespace-pre-wrap break-words text-body-sm text-ink"
											>
												{approval.body}
											</p>
										)}
										<div className="flex flex-wrap items-center gap-2">
											<Button
												type="button"
												size="sm"
												variant="primary"
												disabled={rowBusy}
												onClick={async () => {
													if (editing && editedBody.trim().length === 0) {
														setOutboundEditError(
															t("ui.teamBridgeCrossing.outbound.error_empty"),
														);
														outboundEditorRef.current?.focus();
														return;
													}
													setOutboundEditError(null);
													const nextBody = editing ? editedBody : undefined;
													try {
														const ok = await onApproveOutbound({
															approvalId: approval.id,
															body: nextBody,
														});
														if (ok !== false && editing) {
															setEditingOutboundId(null);
														}
													} catch {
														// Handled by caller error banner; never emit unhandled rejection.
													}
												}}
											>
												{rowBusy
													? t("ui.teamBridgeCrossing.outbound.sending")
													: t("ui.teamBridgeCrossing.outbound.approve_send")}
											</Button>
											<Button
												type="button"
												size="sm"
												variant="ghost"
												disabled={rowBusy}
												onClick={() => {
													setOutboundEditError(null);
													if (editing) {
														setEditingOutboundId(null);
													} else {
														setEditingOutboundId(approval.id);
														setEditedBody(approval.body);
													}
												}}
											>
												<Pencil size={13} aria-hidden="true" />
												{editing
													? t("ui.teamBridgeCrossing.outbound.cancel_edit")
													: t("ui.teamBridgeCrossing.outbound.edit")}
											</Button>
											<Button
												type="button"
												size="sm"
												variant="secondary"
												disabled={rowBusy}
												onClick={async () => {
													try {
														await onRejectOutbound(approval.id);
													} catch {
														// Handled by caller error banner.
													}
												}}
											>
												{t("ui.teamBridgeCrossing.outbound.reject")}
											</Button>
										</div>
									</div>
								</li>
							);
						})}
					</ul>
				</section>
			)}

			{inboundApprovals.length > 0 && (
				<section
					aria-label={t("ui.teamBridgeCrossing.inbound.heading", {
						count: inboundApprovals.length,
					})}
					data-crossing-section="inbound"
					className="flex flex-col gap-2"
				>
					<h3 className="text-meta font-semibold tracking-wide text-ink-dim">
						{t("ui.teamBridgeCrossing.inbound.heading", {
							count: inboundApprovals.length,
						})}
					</h3>
					{inboundError && (
						<p role="alert" className="text-body-sm text-danger">
							{inboundError}
						</p>
					)}
					<ul className="flex flex-col divide-y divide-hairline">
						{inboundApprovals.map((approval) => {
							const rowBusy = busyId === approval.id;
							const channelLabel = approval.channel_name
								? isolateLtr(`#${approval.channel_name}`)
								: approval.conversation_id;
							const sender = approval.sender;
							const senderKind =
								sender?.kind === "agent" ? "agent" : ("human" as const);
							const senderName =
								(senderKind === "agent"
									? sender?.agent_name?.trim() || sender?.display_label?.trim()
									: sender?.display_label?.trim()) ||
								t("ui.teamBridge.sender.unknown_person");
							const senderOrg = sender?.tenant_name?.trim();
							const resolvedMember = sender
								? resolveCrossTenantMember(sender, people, approval.tenant_id)
								: undefined;
							const previewText =
								approval.body?.trim() || approval.body_preview?.trim() || "";
							return (
								<li
									key={approval.id}
									data-crossing-inbound-id={approval.id}
									className="flex gap-3 py-3 text-ink"
								>
									{sender ? (
										<TeamBridgeAvatar
											member={resolvedMember}
											kind={senderKind}
											endpointId={sender.endpoint_id}
											label={senderName}
											size={28}
											className="mt-0.5 size-7 text-meta"
										/>
									) : (
										<span
											aria-hidden="true"
											className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-sm bg-elevated text-ink-dim"
										>
											<ShieldAlert size={15} />
										</span>
									)}
									<div className="flex min-w-0 flex-1 flex-col gap-1">
										<div className="flex min-w-0 flex-wrap items-center gap-2 text-body-sm">
											<span className="truncate font-medium text-ink">
												{channelLabel}
											</span>
											<span className="truncate text-ink-muted">
												{senderName}
											</span>
											{senderOrg && (
												<Badge
													variant="neutral"
													data-sender-badge="external-org"
												>
													{senderOrg}
												</Badge>
											)}
										</div>
										{previewText && (
											<p
												dir="auto"
												className="whitespace-pre-wrap break-words text-body-sm text-ink"
											>
												{previewText}
											</p>
										)}
										<div className="mt-1 flex flex-wrap items-center gap-2">
											<Button
												type="button"
												size="sm"
												variant="primary"
												disabled={rowBusy}
												onClick={async () => {
													try {
														await onReleaseInbound(approval.id);
													} catch {
														// Handled by caller error banner.
													}
												}}
											>
												{rowBusy
													? t("ui.teamBridgeCrossing.inbound.releasing")
													: t("ui.teamBridgeCrossing.inbound.release")}
											</Button>
											<Button
												type="button"
												size="sm"
												variant="secondary"
												disabled={rowBusy}
												onClick={async () => {
													try {
														await onDiscardInbound(approval.id);
													} catch {
														// Handled by caller error banner.
													}
												}}
											>
												{t("ui.teamBridgeCrossing.inbound.discard")}
											</Button>
										</div>
									</div>
								</li>
							);
						})}
					</ul>
				</section>
			)}

			<TeamBridgeCrossingAcceptDialog
				open={acceptingRequest !== null}
				request={acceptingRequest}
				entitledTenants={acceptingReview?.acceptTenants ?? []}
				fallbackTenantId={acceptingReview?.acceptFallbackTenantId ?? null}
				pending={acceptPending}
				error={dialogAcceptError}
				onClose={() => {
					if (acceptPending) return;
					onClearAcceptError?.();
					setAcceptingRequest(null);
				}}
				onConfirm={async (input) => {
					try {
						const ok = await onAcceptRequest(input);
						if (ok !== false) setAcceptingRequest(null);
					} catch {
						// Error copy renders inside the Accept dialog; never emit unhandled rejection.
					}
				}}
			/>

			<Dialog
				open={decliningRequest !== null}
				onOpenChange={(next) => {
					if (!next && !declinePending) {
						onClearDeclineError?.();
						setDecliningRequest(null);
					}
				}}
			>
				<DialogContent className="gap-4" closeDisabled={declinePending}>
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
									disabled={declinePending}
								>
									<SelectTrigger
										id={declineOrgFieldId}
										data-crossing-decline-org=""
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
									data-crossing-decline-single-org=""
								>
									{decliningReview.declineOrgs[0].tenant_name ||
										decliningReview.declineOrgs[0].tenant_id}
								</span>
							</div>
						)}
					{dialogDeclineError && (
						<p
							role="alert"
							data-crossing-decline-error=""
							className="text-body-sm text-danger"
						>
							{dialogDeclineError}
						</p>
					)}
					<DialogFooter>
						<Button
							type="button"
							variant="ghost"
							disabled={declinePending}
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
							disabled={declinePending}
							data-crossing-decline-confirm=""
							onClick={async () => {
								if (!decliningRequest) return;
								try {
									const ok = effectiveDeclineTenantId
										? await onDeclineRequest(decliningRequest.id, {
												tenantId: effectiveDeclineTenantId,
											})
										: await onDeclineRequest(decliningRequest.id);
									if (ok !== false) setDecliningRequest(null);
								} catch {
									// Error copy renders inside the Decline dialog.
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

export const TeamBridgeCrossingApprovalsSections: FC<{
	enabled?: boolean;
	people?: readonly TeamBridgeDirectoryMember[];
	defaultTenantId?: string | null;
	expectedCount?: number;
}> = ({
	enabled = true,
	people = [],
	defaultTenantId = null,
	expectedCount = 0,
}) => {
	const incomingRequests = useCrossingRequests(enabled, {
		direction: "incoming",
		status: "pending",
	});
	const outboundApprovals = useCrossingOutboundApprovals(enabled, {
		status: "pending",
	});
	const inboundApprovals = useCrossingInboundApprovals(enabled, {
		status: "pending",
	});

	const accept = useAcceptCrossingRequest();
	const decline = useDeclineCrossingRequest();
	const approveOutbound = useApproveCrossingOutbound();
	const rejectOutbound = useRejectCrossingOutbound();
	const releaseInbound = useReleaseCrossingInbound();
	const discardInbound = useDiscardCrossingInbound();

	const [busyId, setBusyId] = useState<string | null>(null);
	const [acceptError, setAcceptError] = useState<string | null>(null);
	const [declineError, setDeclineError] = useState<string | null>(null);
	const [outboundError, setOutboundError] = useState<string | null>(null);
	const [inboundError, setInboundError] = useState<string | null>(null);

	if (!enabled) return null;

	const queries = [incomingRequests, outboundApprovals, inboundApprovals];
	const anyLoading =
		expectedCount > 0 && queries.some((query) => query.isPending);
	const anyFatalError = queries.some(
		(query) => query.isError && !crossingUnsupported(query.error),
	);

	return (
		<TeamBridgeCrossingApprovalsSectionsView
			requests={incomingRequests.data?.requests ?? []}
			candidateTenants={incomingRequests.data?.candidate_tenants}
			outboundApprovals={outboundApprovals.data?.approvals ?? []}
			inboundApprovals={inboundApprovals.data?.approvals ?? []}
			people={people}
			defaultTenantId={defaultTenantId}
			loading={anyLoading}
			loadError={anyFatalError}
			onRetry={() => {
				void incomingRequests.refetch();
				void outboundApprovals.refetch();
				void inboundApprovals.refetch();
			}}
			busyId={busyId}
			acceptError={acceptError}
			declineError={declineError}
			outboundError={outboundError}
			inboundError={inboundError}
			onClearAcceptError={() => setAcceptError(null)}
			onClearDeclineError={() => setDeclineError(null)}
			onAcceptRequest={async (input) => {
				setAcceptError(null);
				setBusyId(input.requestId);
				try {
					await accept.mutateAsync(input);
					return true;
				} catch (error) {
					setAcceptError(crossingRequestErrorMessage(error));
					return false;
				} finally {
					setBusyId(null);
				}
			}}
			onDeclineRequest={async (requestId, options) => {
				setDeclineError(null);
				setBusyId(requestId);
				try {
					await decline.mutateAsync({
						requestId,
						...(options?.tenantId ? { tenantId: options.tenantId } : {}),
					});
					return true;
				} catch (error) {
					setDeclineError(crossingRequestErrorMessage(error));
					return false;
				} finally {
					setBusyId(null);
				}
			}}
			onApproveOutbound={async (input) => {
				setOutboundError(null);
				setBusyId(input.approvalId);
				try {
					await approveOutbound.mutateAsync(input);
					return true;
				} catch {
					setOutboundError(t("ui.teamBridgeCrossing.outbound.action_error"));
					return false;
				} finally {
					setBusyId(null);
				}
			}}
			onRejectOutbound={async (approvalId) => {
				setOutboundError(null);
				setBusyId(approvalId);
				try {
					await rejectOutbound.mutateAsync(approvalId);
					return true;
				} catch {
					setOutboundError(t("ui.teamBridgeCrossing.outbound.action_error"));
					return false;
				} finally {
					setBusyId(null);
				}
			}}
			onReleaseInbound={async (approvalId) => {
				setInboundError(null);
				setBusyId(approvalId);
				try {
					await releaseInbound.mutateAsync(approvalId);
					return true;
				} catch {
					setInboundError(t("ui.teamBridgeCrossing.inbound.action_error"));
					return false;
				} finally {
					setBusyId(null);
				}
			}}
			onDiscardInbound={async (approvalId) => {
				setInboundError(null);
				setBusyId(approvalId);
				try {
					await discardInbound.mutateAsync(approvalId);
					return true;
				} catch {
					setInboundError(t("ui.teamBridgeCrossing.inbound.action_error"));
					return false;
				} finally {
					setBusyId(null);
				}
			}}
		/>
	);
};
