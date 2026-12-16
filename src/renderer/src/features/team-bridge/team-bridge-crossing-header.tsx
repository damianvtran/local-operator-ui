/**
 * External shared channel UI chrome:
 *   - Header external-orgs chip + governance status pill + admin policy popover
 *   - Start shared channel dialog (`POST /v1/desktop/team-bridge/crossing/requests`)
 *   - Strict Lock `Inactive` banner & centered lock state for lapsed orgs
 */
import { NOTICE_BAND } from "@shared/components/common/notice-band";
import { Alert } from "@shared/components/ui/alert";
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
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@shared/components/ui/popover";
import { Textarea } from "@shared/components/ui/textarea";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { openConsolePage } from "@shared/utils/radient-account-copy";
import {
	Building2,
	ChevronDown,
	ExternalLink,
	Lock,
	Pencil,
	ShieldCheck,
} from "lucide-react";
import { type FC, useId, useState } from "react";
import type {
	TeamBridgeConversation,
	TeamBridgeCrossingInboundPolicy,
	TeamBridgeCrossingOutboundPolicy,
} from "../../../../shared/team-bridge-contract";
import { channelSlug } from "./team-bridge-create-dialog";
import {
	crossingChannelConsoleUrl,
	crossingInboundPolicy,
	crossingOutboundPolicy,
	crossingSubscribeUrl,
	externalPartnerTenants,
	isExternalChannelInactive,
} from "./team-bridge-crossing-model";

const EMAIL_BASIC_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const TeamBridgeCrossingHeaderControls: FC<{
	conversation: TeamBridgeConversation;
	canAdminister: boolean;
	policyPending?: boolean;
	policyError?: boolean;
	onUpdatePolicy?: (patch: {
		agentOutboundPolicy?: TeamBridgeCrossingOutboundPolicy;
		agentInboundPolicy?: TeamBridgeCrossingInboundPolicy;
	}) => void;
	onRename?: () => void;
}> = ({
	conversation,
	canAdminister,
	policyPending = false,
	policyError = false,
	onUpdatePolicy,
	onRename,
}) => {
	useI18nLocale();
	const partners = externalPartnerTenants(conversation);
	const inactive = isExternalChannelInactive(conversation);
	const outbound = crossingOutboundPolicy(conversation);
	const inbound = crossingInboundPolicy(conversation);

	const chipLabel =
		partners.length === 1
			? t("ui.teamBridgeCrossing.header.external_single", {
					org: partners[0].tenant_name.trim() || partners[0].tenant_id,
				})
			: partners.length > 1
				? t("ui.teamBridgeCrossing.header.external_multi", {
						count: partners.length,
					})
				: t("ui.teamBridgeCrossing.badge.external");

	const outboundLabel =
		outbound === "auto_send"
			? t("ui.teamBridgeCrossing.policy.outbound_auto")
			: t("ui.teamBridgeCrossing.policy.outbound_approval");
	const inboundLabel =
		inbound === "approval_required"
			? t("ui.teamBridgeCrossing.policy.inbound_approval")
			: t("ui.teamBridgeCrossing.policy.inbound_auto");

	const canEditPolicy = Boolean(onUpdatePolicy) && canAdminister && !inactive;

	return (
		<div
			className="flex shrink-0 items-center gap-1.5"
			data-crossing-header-controls=""
		>
			<Popover>
				<PopoverTrigger asChild>
					<button
						type="button"
						data-crossing-external-chip=""
						className="inline-flex h-6 shrink-0 items-center gap-1 rounded-xs border border-hairline bg-elevated px-2 text-meta-sm text-ink-muted transition-colors duration-fast hover:bg-surface hover:text-ink"
					>
						<Building2 size={12} aria-hidden="true" className="shrink-0" />
						<span className="max-w-44 truncate">{chipLabel}</span>
						<ChevronDown size={11} aria-hidden="true" className="shrink-0" />
					</button>
				</PopoverTrigger>
				<PopoverContent
					align="start"
					className="flex w-80 flex-col gap-3 p-3 text-body-sm"
				>
					<div className="flex flex-col gap-1.5">
						<h3 className="font-semibold text-meta text-ink-dim">
							{t("ui.teamBridgeCrossing.header.connected_heading")}
						</h3>
						<ul className="flex flex-col gap-1">
							{(conversation.connected_tenants ?? []).map((tenant) => {
								const isSelf =
									tenant.is_self || tenant.tenant_id === conversation.tenant_id;
								const tenantInactive = tenant.status !== "active";
								return (
									<li
										key={tenant.tenant_id}
										className="flex items-center justify-between gap-2 text-body-sm text-ink"
									>
										<span className="flex min-w-0 items-center gap-1.5">
											<span className="truncate">
												{tenant.tenant_name || tenant.tenant_id}
											</span>
											{isSelf && (
												<Badge variant="neutral">
													{t("ui.teamBridgeCrossing.badge.you")}
												</Badge>
											)}
										</span>
										<span
											className={cn(
												"shrink-0 text-meta-sm",
												tenantInactive ? "text-ink-dim" : "text-ink-muted",
											)}
										>
											{tenantInactive
												? t("ui.teamBridgeCrossing.badge.inactive")
												: t("ui.teamBridgeCrossing.badge.active")}
										</span>
									</li>
								);
							})}
						</ul>
					</div>

					<div className="flex flex-col gap-2 border-t border-hairline pt-2.5">
						<h3 className="font-semibold text-meta text-ink-dim">
							{t("ui.teamBridgeCrossing.header.governance_heading")}
						</h3>
						<div className="flex items-center justify-between gap-2">
							<span className="text-meta text-ink-muted">
								{t("ui.teamBridgeCrossing.header.outbound_label")}
							</span>
							{canEditPolicy ? (
								<div className="flex items-center gap-1">
									<Button
										type="button"
										size="sm"
										variant={
											outbound === "approval_required" ? "secondary" : "ghost"
										}
										disabled={policyPending}
										data-crossing-policy-outbound="approval_required"
										onClick={() =>
											onUpdatePolicy?.({
												agentOutboundPolicy: "approval_required",
											})
										}
									>
										{t("ui.teamBridgeCrossing.policy.outbound_approval")}
									</Button>
									<Button
										type="button"
										size="sm"
										variant={outbound === "auto_send" ? "secondary" : "ghost"}
										disabled={policyPending}
										data-crossing-policy-outbound="auto_send"
										onClick={() =>
											onUpdatePolicy?.({ agentOutboundPolicy: "auto_send" })
										}
									>
										{t("ui.teamBridgeCrossing.policy.outbound_auto")}
									</Button>
								</div>
							) : (
								<span className="text-meta font-medium text-ink">
									{outboundLabel}
								</span>
							)}
						</div>
						<div className="flex items-center justify-between gap-2">
							<span className="text-meta text-ink-muted">
								{t("ui.teamBridgeCrossing.header.inbound_label")}
							</span>
							{canEditPolicy ? (
								<div className="flex items-center gap-1">
									<Button
										type="button"
										size="sm"
										variant={inbound === "auto_engage" ? "secondary" : "ghost"}
										disabled={policyPending}
										data-crossing-policy-inbound="auto_engage"
										onClick={() =>
											onUpdatePolicy?.({ agentInboundPolicy: "auto_engage" })
										}
									>
										{t("ui.teamBridgeCrossing.policy.inbound_auto")}
									</Button>
									<Button
										type="button"
										size="sm"
										variant={
											inbound === "approval_required" ? "secondary" : "ghost"
										}
										disabled={policyPending}
										data-crossing-policy-inbound="approval_required"
										onClick={() =>
											onUpdatePolicy?.({
												agentInboundPolicy: "approval_required",
											})
										}
									>
										{t("ui.teamBridgeCrossing.policy.inbound_approval")}
									</Button>
								</div>
							) : (
								<span className="text-meta font-medium text-ink">
									{inboundLabel}
								</span>
							)}
						</div>
						{policyError && (
							<p role="alert" className="text-meta text-danger">
								{t("ui.teamBridgeCrossing.policy.error")}
							</p>
						)}
					</div>

					{canAdminister && (
						<div className="flex flex-col gap-1 border-t border-hairline pt-2">
							{onRename && !inactive && (
								<Button
									type="button"
									size="sm"
									variant="ghost"
									className="justify-start"
									onClick={onRename}
								>
									<Pencil size={13} aria-hidden="true" />
									{t("ui.teamBridgeCrossing.header.rename_local")}
								</Button>
							)}
							<Button
								type="button"
								size="sm"
								variant="ghost"
								className="justify-start"
								data-crossing-manage-console=""
								onClick={() =>
									openConsolePage(
										crossingChannelConsoleUrl(
											conversation.id,
											conversation.tenant_id,
										),
									)
								}
							>
								<ExternalLink size={13} aria-hidden="true" />
								{t("ui.teamBridgeCrossing.console.manage")}
							</Button>
						</div>
					)}
				</PopoverContent>
			</Popover>

			<Badge
				variant="neutral"
				data-crossing-governance-pill=""
				className="hidden shrink-0 items-center gap-1 @min-[700px]/bridge:inline-flex"
			>
				<ShieldCheck size={11} aria-hidden="true" />
				{t("ui.teamBridgeCrossing.policy.pill_outbound", {
					policy: outboundLabel,
				})}
			</Badge>
			{inbound === "approval_required" && (
				<Badge
					variant="neutral"
					data-crossing-inbound-pill=""
					className="hidden shrink-0 @min-[900px]/bridge:inline-flex"
				>
					{t("ui.teamBridgeCrossing.policy.pill_inbound", {
						policy: inboundLabel,
					})}
				</Badge>
			)}
			{inactive && (
				<Badge variant="neutral" data-crossing-inactive-badge="">
					{t("ui.teamBridgeCrossing.badge.inactive")}
				</Badge>
			)}
		</div>
	);
};

export const TeamBridgeStartCrossingDialog: FC<{
	open: boolean;
	pending?: boolean;
	error?: string | null;
	onClose: () => void;
	onSubmit: (input: {
		targetEmail: string;
		proposedChannelName: string;
		note?: string;
	}) => void;
}> = ({ open, pending = false, error = null, onClose, onSubmit }) => {
	useI18nLocale();
	const emailId = useId();
	const channelId = useId();
	const noteId = useId();
	const [email, setEmail] = useState("");
	const [channelName, setChannelName] = useState("");
	const [note, setNote] = useState("");
	const [validationError, setValidationError] = useState<string | null>(null);
	const [wasOpen, setWasOpen] = useState(open);
	if (open !== wasOpen) {
		setWasOpen(open);
		if (open) {
			setEmail("");
			setChannelName("");
			setNote("");
			setValidationError(null);
		}
	}

	const shownError = validationError ?? error;

	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (!next && !pending) onClose();
			}}
		>
			<DialogContent className="gap-4">
				<DialogTitle>
					{t("ui.teamBridgeCrossing.start_dialog.title")}
				</DialogTitle>
				<DialogDescription className="text-body-sm text-ink-muted">
					{t("ui.teamBridgeCrossing.start_dialog.description")}
				</DialogDescription>
				<form
					className="flex flex-col gap-3"
					onSubmit={(event) => {
						event.preventDefault();
						const trimmedEmail = email.trim();
						const slug = channelSlug(channelName);
						if (!EMAIL_BASIC_RE.test(trimmedEmail)) {
							setValidationError(
								t("ui.teamBridgeCrossing.start_dialog.error_email"),
							);
							return;
						}
						if (!slug) {
							setValidationError(
								t("ui.teamBridgeCrossing.start_dialog.error_channel"),
							);
							return;
						}
						setValidationError(null);
						onSubmit({
							targetEmail: trimmedEmail,
							proposedChannelName: slug,
							...(note.trim() ? { note: note.trim() } : {}),
						});
					}}
				>
					<label
						htmlFor={emailId}
						className="flex flex-col gap-1 text-body-sm text-ink-muted"
					>
						{t("ui.teamBridgeCrossing.start_dialog.email_label")}
						<Input
							id={emailId}
							type="email"
							value={email}
							disabled={pending}
							placeholder={t(
								"ui.teamBridgeCrossing.start_dialog.email_placeholder",
							)}
							onChange={(event) => {
								setEmail(event.target.value);
								if (validationError) setValidationError(null);
							}}
						/>
					</label>
					<label
						htmlFor={channelId}
						className="flex flex-col gap-1 text-body-sm text-ink-muted"
					>
						{t("ui.teamBridgeCrossing.start_dialog.channel_label")}
						<Input
							id={channelId}
							value={channelName}
							disabled={pending}
							placeholder={t(
								"ui.teamBridgeCrossing.start_dialog.channel_placeholder",
							)}
							onChange={(event) => {
								setChannelName(event.target.value);
								if (validationError) setValidationError(null);
							}}
						/>
						<span className="text-meta text-ink-dim">
							{t("ui.teamBridgeCrossing.start_dialog.channel_helper")}
						</span>
					</label>
					<label
						htmlFor={noteId}
						className="flex flex-col gap-1 text-body-sm text-ink-muted"
					>
						{t("ui.teamBridgeCrossing.start_dialog.note_label")}
						<Textarea
							id={noteId}
							rows={2}
							maxLength={200}
							value={note}
							disabled={pending}
							placeholder={t(
								"ui.teamBridgeCrossing.start_dialog.note_placeholder",
							)}
							onChange={(event) => setNote(event.target.value)}
						/>
					</label>
					{shownError && (
						<p role="alert" className="text-body-sm text-danger">
							{shownError}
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
						<Button type="submit" variant="primary" disabled={pending}>
							{pending
								? t("ui.teamBridgeCrossing.start_dialog.sending")
								: t("ui.teamBridgeCrossing.start_dialog.submit")}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
};

export const TeamBridgeExternalInactiveBanner: FC<{
	tenantId?: string | null;
}> = ({ tenantId }) => {
	useI18nLocale();
	return (
		<output className="block px-4 pt-2" data-crossing-inactive-banner="">
			<Alert variant="info" className={cn(NOTICE_BAND, "border-transparent")}>
				<div className="flex w-full min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
					<Lock
						size={14}
						aria-hidden="true"
						className="shrink-0 text-ink-dim"
					/>
					<p className="min-w-0 max-w-prose text-body-sm text-ink">
						{t("ui.teamBridgeCrossing.inactive.banner")}
					</p>
					<Button
						type="button"
						variant="secondary"
						size="sm"
						className="shrink-0"
						data-crossing-inactive-subscribe=""
						onClick={() => openConsolePage(crossingSubscribeUrl(tenantId))}
					>
						{t("ui.teamBridgeCrossing.console.subscribe")}
						<ExternalLink size={12} aria-hidden="true" />
					</Button>
				</div>
			</Alert>
		</output>
	);
};

export const TeamBridgeExternalInactivePane: FC<{
	tenantId?: string | null;
}> = ({ tenantId }) => {
	useI18nLocale();
	return (
		<div
			data-crossing-inactive-lock=""
			className="m-auto flex max-w-md flex-col items-center gap-2 px-6 py-10 text-center"
		>
			<Lock size={20} aria-hidden="true" className="text-ink-dim" />
			<h3 className="font-medium text-heading text-ink">
				{t("ui.teamBridgeCrossing.inactive.title")}
			</h3>
			<p className="text-body-sm text-ink-muted">
				{t("ui.teamBridgeCrossing.inactive.body")}
			</p>
			<Button
				type="button"
				variant="primary"
				size="sm"
				className="mt-2"
				onClick={() => openConsolePage(crossingSubscribeUrl(tenantId))}
			>
				{t("ui.teamBridgeCrossing.console.subscribe")}
				<ExternalLink size={12} aria-hidden="true" />
			</Button>
		</div>
	);
};
