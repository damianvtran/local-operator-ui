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
import { Textarea } from "@shared/components/ui/textarea";
import { formatDateTime, isolateLtr, t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { openConsolePage } from "@shared/utils/radient-account-copy";
import {
	Bot,
	Building2,
	ExternalLink,
	Pencil,
	ShieldAlert,
} from "lucide-react";
import { type FC, useId, useState } from "react";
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
	crossingSubscribeUrl,
	crossingTrialUrl,
	resolveCrossTenantMember,
} from "./team-bridge-crossing-model";
import { TeamBridgeAvatar } from "./team-bridge-profile-card";
import {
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

function formatStamp(value: string | null | undefined): string | null {
	if (!value) return null;
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) return null;
	return formatDateTime(date, { dateStyle: "medium", timeStyle: "short" });
}

export type TeamBridgeCrossingApprovalsViewProps = {
	requests: readonly TeamBridgeCrossingRequest[];
	candidateTenants?: readonly TeamBridgeCrossingCandidateTenant[];
	outboundApprovals: readonly TeamBridgeCrossingOutboundApproval[];
	inboundApprovals: readonly TeamBridgeCrossingInboundApproval[];
	people?: readonly TeamBridgeDirectoryMember[];
	defaultTenantId?: string | null;
	busyId?: string | null;
	requestError?: string | null;
	outboundError?: string | null;
	inboundError?: string | null;
	onAcceptRequest: (input: {
		requestId: string;
		tenantId: string;
		channelName: string;
	}) => unknown;
	onDeclineRequest: (requestId: string) => unknown;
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
	const initialOrg = entitledTenants[0]?.tenant_id ?? fallbackTenantId ?? "";
	const initialChannel = request
		? channelSlug(request.proposed_channel_name)
		: "";
	const [tenantId, setTenantId] = useState(initialOrg);
	const [channelName, setChannelName] = useState(initialChannel);
	const [seededKey, setSeededKey] = useState<string | null>(null);
	const currentKey = open && request ? `${request.id}:${initialOrg}` : null;
	if (currentKey !== seededKey) {
		setSeededKey(currentKey);
		if (open && request) {
			setTenantId(initialOrg);
			setChannelName(channelSlug(request.proposed_channel_name));
		}
	}

	if (!request) return null;
	const slug = channelSlug(channelName);
	const canSubmit = Boolean(tenantId) && slug.length > 0 && !pending;

	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (!next && !pending) onClose();
			}}
		>
			<DialogContent className="gap-4">
				<DialogTitle>
					{t("ui.teamBridgeCrossing.accept_dialog.title")}
				</DialogTitle>
				<DialogDescription className="text-body-sm text-ink-muted">
					{t("ui.teamBridgeCrossing.accept_dialog.description")}
				</DialogDescription>
				<form
					className="flex flex-col gap-3"
					onSubmit={(event) => {
						event.preventDefault();
						if (!canSubmit) return;
						onConfirm({
							requestId: request.id,
							tenantId,
							channelName: slug,
						});
					}}
				>
					{entitledTenants.length > 1 && (
						<label
							htmlFor={orgFieldId}
							className="flex flex-col gap-1 text-body-sm text-ink-muted"
						>
							{t("ui.teamBridgeCrossing.accept_dialog.org_label")}
							<select
								id={orgFieldId}
								value={tenantId}
								disabled={pending}
								onChange={(event) => setTenantId(event.target.value)}
								className="h-9 rounded-md border border-control bg-surface px-2.5 text-body-sm text-ink"
							>
								{entitledTenants.map((tenant) => (
									<option key={tenant.tenant_id} value={tenant.tenant_id}>
										{tenant.tenant_name}
									</option>
								))}
							</select>
						</label>
					)}
					<label
						htmlFor={channelFieldId}
						className="flex flex-col gap-1 text-body-sm text-ink-muted"
					>
						{t("ui.teamBridgeCrossing.accept_dialog.channel_label")}
						<Input
							id={channelFieldId}
							value={channelName}
							disabled={pending}
							onChange={(event) => setChannelName(event.target.value)}
							data-crossing-accept-channel
						/>
					</label>
					<p className="text-meta text-ink-dim">
						{t("ui.teamBridgeCrossing.accept_dialog.helper")}
					</p>
					{error && (
						<p role="alert" className="text-body-sm text-danger">
							{error}
						</p>
					)}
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
							disabled={!canSubmit}
							data-crossing-accept-confirm
						>
							{pending
								? t("ui.teamBridgeCrossing.accept_dialog.accepting")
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
	candidateTenants = [],
	outboundApprovals,
	inboundApprovals,
	people = [],
	defaultTenantId = null,
	busyId = null,
	requestError = null,
	outboundError = null,
	inboundError = null,
	onAcceptRequest,
	onDeclineRequest,
	onApproveOutbound,
	onRejectOutbound,
	onReleaseInbound,
	onDiscardInbound,
}) => {
	useI18nLocale();
	const [acceptingRequest, setAcceptingRequest] =
		useState<TeamBridgeCrossingRequest | null>(null);
	const [decliningRequest, setDecliningRequest] =
		useState<TeamBridgeCrossingRequest | null>(null);
	const [editingOutboundId, setEditingOutboundId] = useState<string | null>(
		null,
	);
	const [editedBody, setEditedBody] = useState("");

	const entitledTenants = candidateTenants.filter((tenant) => tenant.entitled);
	const trialEligibleTenant = candidateTenants.find(
		(tenant) => tenant.trial_eligible,
	);
	const hasEntitledTarget =
		entitledTenants.length > 0 ||
		(candidateTenants.length === 0 && Boolean(defaultTenantId));

	if (
		requests.length === 0 &&
		outboundApprovals.length === 0 &&
		inboundApprovals.length === 0
	) {
		return null;
	}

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
					{requestError && (
						<p role="alert" className="text-body-sm text-danger">
							{requestError}
						</p>
					)}
					<ul className="flex flex-col divide-y divide-hairline">
						{requests.map((request) => {
							const orgName =
								request.source_tenant_name?.trim() || request.source_tenant_id;
							const channelDisplay = isolateLtr(
								`#${request.proposed_channel_name}`,
							);
							const expires = formatStamp(request.expires_at);
							const rowBusy = busyId === request.id;
							return (
								<li
									key={request.id}
									data-crossing-request-id={request.id}
									className="flex gap-3 py-3 text-ink"
								>
									<span
										aria-hidden="true"
										className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-sm bg-elevated text-accent"
									>
										<Building2 size={15} />
									</span>
									<div className="flex min-w-0 flex-1 flex-col gap-1">
										<div className="flex min-w-0 flex-wrap items-center gap-2">
											<span className="truncate font-medium text-body-sm text-ink">
												{channelDisplay}
											</span>
											<Badge variant="neutral">
												{t("ui.teamBridgeCrossing.badge.external_private")}
											</Badge>
											{expires && (
												<span className="ms-auto shrink-0 text-meta text-ink-dim">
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
										{!hasEntitledTarget && (
											<p className="text-meta text-ink-muted">
												{trialEligibleTenant || candidateTenants.length === 0
													? t("ui.teamBridgeCrossing.requests.trial_hint")
													: t("ui.teamBridgeCrossing.requests.subscribe_hint")}
											</p>
										)}
										<div className="mt-1 flex flex-wrap items-center gap-2">
											{hasEntitledTarget ? (
												<Button
													type="button"
													size="sm"
													variant="primary"
													disabled={rowBusy}
													onClick={() => setAcceptingRequest(request)}
												>
													{t("ui.teamBridgeCrossing.requests.accept")}
												</Button>
											) : trialEligibleTenant ||
												candidateTenants.length === 0 ? (
												<Button
													type="button"
													size="sm"
													variant="primary"
													onClick={() => openConsolePage(crossingTrialUrl())}
												>
													{t("ui.teamBridgeCrossing.console.start_trial")}
													<ExternalLink size={12} aria-hidden="true" />
												</Button>
											) : (
												<Button
													type="button"
													size="sm"
													variant="secondary"
													onClick={() =>
														openConsolePage(
															crossingSubscribeUrl(
																candidateTenants[0]?.tenant_id ??
																	defaultTenantId,
															),
														)
													}
												>
													{t("ui.teamBridgeCrossing.console.subscribe")}
													<ExternalLink size={12} aria-hidden="true" />
												</Button>
											)}
											<Button
												type="button"
												size="sm"
												variant="ghost"
												disabled={rowBusy}
												onClick={() => setDecliningRequest(request)}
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
							return (
								<li
									key={approval.id}
									data-crossing-outbound-id={approval.id}
									className="flex gap-3 py-3 text-ink"
								>
									<span
										aria-hidden="true"
										className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full bg-accent-alt-wash text-accent"
									>
										<Bot size={15} />
									</span>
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
											<Textarea
												value={editedBody}
												disabled={rowBusy}
												onChange={(event) => setEditedBody(event.target.value)}
												aria-label={t(
													"ui.teamBridgeCrossing.outbound.edit_label",
												)}
												rows={3}
												className="text-body-sm"
												data-crossing-outbound-editor
											/>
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
												disabled={
													rowBusy || (editing && editedBody.trim().length === 0)
												}
												onClick={() => {
													const nextBody = editing ? editedBody : undefined;
													void Promise.resolve(
														onApproveOutbound({
															approvalId: approval.id,
															body: nextBody,
														}),
													).then(() => {
														if (editing) setEditingOutboundId(null);
													});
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
												onClick={() => void onRejectOutbound(approval.id)}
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
												onClick={() => void onReleaseInbound(approval.id)}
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
												onClick={() => void onDiscardInbound(approval.id)}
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
				entitledTenants={entitledTenants}
				fallbackTenantId={defaultTenantId}
				pending={acceptingRequest !== null && busyId === acceptingRequest.id}
				error={requestError}
				onClose={() => setAcceptingRequest(null)}
				onConfirm={(input) => {
					void Promise.resolve(onAcceptRequest(input)).then(() => {
						setAcceptingRequest(null);
					});
				}}
			/>

			<Dialog
				open={decliningRequest !== null}
				onOpenChange={(next) => {
					if (!next) setDecliningRequest(null);
				}}
			>
				<DialogContent className="gap-4">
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
					<DialogFooter>
						<Button
							type="button"
							variant="ghost"
							onClick={() => setDecliningRequest(null)}
						>
							{t("ui.teamBridgeCrossing.requests.keep")}
						</Button>
						<Button
							type="button"
							variant="danger"
							disabled={
								decliningRequest !== null && busyId === decliningRequest.id
							}
							onClick={() => {
								if (!decliningRequest) return;
								void Promise.resolve(
									onDeclineRequest(decliningRequest.id),
								).then(() => {
									setDecliningRequest(null);
								});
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
	people?: readonly TeamBridgeDirectoryMember[];
	defaultTenantId?: string | null;
}> = ({ people = [], defaultTenantId = null }) => {
	const incomingRequests = useCrossingRequests(true, {
		direction: "incoming",
		status: "pending",
	});
	const outboundApprovals = useCrossingOutboundApprovals(true, {
		status: "pending",
	});
	const inboundApprovals = useCrossingInboundApprovals(true, {
		status: "pending",
	});

	const accept = useAcceptCrossingRequest();
	const decline = useDeclineCrossingRequest();
	const approveOutbound = useApproveCrossingOutbound();
	const rejectOutbound = useRejectCrossingOutbound();
	const releaseInbound = useReleaseCrossingInbound();
	const discardInbound = useDiscardCrossingInbound();

	const [busyId, setBusyId] = useState<string | null>(null);
	const [requestError, setRequestError] = useState<string | null>(null);
	const [outboundError, setOutboundError] = useState<string | null>(null);
	const [inboundError, setInboundError] = useState<string | null>(null);

	return (
		<TeamBridgeCrossingApprovalsSectionsView
			requests={incomingRequests.data?.requests ?? []}
			candidateTenants={incomingRequests.data?.candidate_tenants}
			outboundApprovals={outboundApprovals.data?.approvals ?? []}
			inboundApprovals={inboundApprovals.data?.approvals ?? []}
			people={people}
			defaultTenantId={defaultTenantId}
			busyId={busyId}
			requestError={requestError}
			outboundError={outboundError}
			inboundError={inboundError}
			onAcceptRequest={async (input) => {
				setRequestError(null);
				setBusyId(input.requestId);
				try {
					await accept.mutateAsync(input);
				} catch {
					setRequestError(t("ui.teamBridgeCrossing.requests.action_error"));
					throw new Error("accept failed");
				} finally {
					setBusyId(null);
				}
			}}
			onDeclineRequest={async (requestId) => {
				setRequestError(null);
				setBusyId(requestId);
				try {
					await decline.mutateAsync(requestId);
				} catch {
					setRequestError(t("ui.teamBridgeCrossing.requests.action_error"));
					throw new Error("decline failed");
				} finally {
					setBusyId(null);
				}
			}}
			onApproveOutbound={async (input) => {
				setOutboundError(null);
				setBusyId(input.approvalId);
				try {
					await approveOutbound.mutateAsync(input);
				} catch {
					setOutboundError(t("ui.teamBridgeCrossing.outbound.action_error"));
					throw new Error("approve outbound failed");
				} finally {
					setBusyId(null);
				}
			}}
			onRejectOutbound={async (approvalId) => {
				setOutboundError(null);
				setBusyId(approvalId);
				try {
					await rejectOutbound.mutateAsync(approvalId);
				} catch {
					setOutboundError(t("ui.teamBridgeCrossing.outbound.action_error"));
				} finally {
					setBusyId(null);
				}
			}}
			onReleaseInbound={async (approvalId) => {
				setInboundError(null);
				setBusyId(approvalId);
				try {
					await releaseInbound.mutateAsync(approvalId);
				} catch {
					setInboundError(t("ui.teamBridgeCrossing.inbound.action_error"));
				} finally {
					setBusyId(null);
				}
			}}
			onDiscardInbound={async (approvalId) => {
				setInboundError(null);
				setBusyId(approvalId);
				try {
					await discardInbound.mutateAsync(approvalId);
				} catch {
					setInboundError(t("ui.teamBridgeCrossing.inbound.action_error"));
				} finally {
					setBusyId(null);
				}
			}}
		/>
	);
};
