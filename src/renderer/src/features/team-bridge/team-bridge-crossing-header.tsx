/**
 * External shared channel UI chrome:
 *   - Compact header external-orgs popover trigger + admin governance controls
 *   - Calm counterparty-inactive notice band (zero partner billing disclosure)
 *   - Start shared channel dialog (`POST /v1/desktop/team-bridge/crossing/requests`)
 *   - Strict Lock `Inactive` / `Disconnected` banner & centered lock state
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
import { isolateLtr, t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { openConsolePage } from "@shared/utils/radient-account-copy";
import {
	Building2,
	ChevronDown,
	ExternalLink,
	Lock,
	Pencil,
} from "lucide-react";
import { type FC, useId, useRef, useState } from "react";
import type {
	TeamBridgeConversation,
	TeamBridgeCrossingInboundPolicy,
	TeamBridgeCrossingOutboundPolicy,
} from "../../../../shared/team-bridge-contract";
import { channelSlug } from "./team-bridge-create-dialog";
import {
	areAllExternalPartnersInactive,
	crossingChannelConsoleUrl,
	crossingConsoleUrl,
	crossingInboundPolicy,
	crossingOutboundPolicy,
	crossingSubscribeUrl,
	externalPartnerTenants,
	isExternalChannelInactive,
} from "./team-bridge-crossing-model";
import { TEAM_BRIDGE_RENAME_MAX } from "./team-bridge-rename-dialog";

const EMAIL_BASIC_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const WRAP_SAFE_CTA_CLASS =
	"h-auto min-h-7 max-w-full whitespace-normal py-1 text-start";

export type ExternalLockMode = "inactive_plan_required" | "disconnected";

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
	const [popoverOpen, setPopoverOpen] = useState(false);
	const partners = externalPartnerTenants(conversation);
	const inactive = isExternalChannelInactive(conversation);
	const allPartnersInactive =
		!inactive && areAllExternalPartnersInactive(conversation);
	const outbound = crossingOutboundPolicy(conversation);
	const inbound = crossingInboundPolicy(conversation);

	const baseChipLabel =
		partners.length === 1
			? t("ui.teamBridgeCrossing.header.external_single", {
					org: partners[0].tenant_name.trim() || partners[0].tenant_id,
				})
			: partners.length > 1
				? t("ui.teamBridgeCrossing.header.external_multi", {
						count: partners.length,
					})
				: t("ui.teamBridgeCrossing.badge.external");

	const chipLabel = allPartnersInactive
		? t("ui.teamBridgeCrossing.header.external_inactive_suffix", {
				label: baseChipLabel,
			})
		: baseChipLabel;

	const outboundLabel =
		outbound === "auto_send"
			? t("ui.teamBridgeCrossing.policy.outbound_auto")
			: t("ui.teamBridgeCrossing.policy.outbound_approval");
	const inboundLabel =
		inbound === "approval_required"
			? t("ui.teamBridgeCrossing.policy.inbound_approval")
			: t("ui.teamBridgeCrossing.policy.inbound_auto");

	const triggerAriaLabel = t("ui.teamBridgeCrossing.header.trigger_aria", {
		label: chipLabel,
		outbound: t("ui.teamBridgeCrossing.policy.pill_outbound", {
			policy: outboundLabel,
		}),
		inbound: t("ui.teamBridgeCrossing.policy.pill_inbound", {
			policy: inboundLabel,
		}),
	});

	const canEditPolicy = Boolean(onUpdatePolicy) && canAdminister && !inactive;

	return (
		<div
			className="flex shrink-0 items-center gap-1.5"
			data-crossing-header-controls=""
		>
			<Popover open={popoverOpen} onOpenChange={setPopoverOpen}>
				<PopoverTrigger asChild>
					<button
						type="button"
						data-crossing-external-chip=""
						aria-label={triggerAriaLabel}
						className="inline-flex min-h-7 shrink-0 items-center gap-1 rounded-xs border border-hairline bg-elevated px-2 py-1 text-meta-sm text-ink-muted transition-colors duration-fast hover:bg-surface hover:text-ink"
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

					<div className="flex flex-col gap-2.5 border-t border-hairline pt-2.5">
						<h3 className="font-semibold text-meta text-ink-dim">
							{t("ui.teamBridgeCrossing.header.governance_heading")}
						</h3>
						{/* Stacked label + wrapping radio options so w-80 never clips across
						    locales or font scales, and borderless tonal buttons obey Rule O-9. */}
						<div className="flex flex-col gap-1">
							<span className="text-meta text-ink-muted">
								{t("ui.teamBridgeCrossing.header.outbound_label")}
							</span>
							{canEditPolicy ? (
								<fieldset
									aria-label={t("ui.teamBridgeCrossing.header.outbound_label")}
									className="m-0 flex flex-wrap items-center gap-1 border-0 p-0"
								>
									<Button
										type="button"
										size="sm"
										aria-pressed={outbound === "approval_required"}
										variant={
											outbound === "approval_required" ? "tonal" : "ghost"
										}
										disabled={policyPending}
										data-crossing-policy-outbound="approval_required"
										onClick={() => {
											if (outbound === "approval_required") return;
											onUpdatePolicy?.({
												agentOutboundPolicy: "approval_required",
											});
										}}
									>
										{t("ui.teamBridgeCrossing.policy.outbound_approval")}
									</Button>
									<Button
										type="button"
										size="sm"
										aria-pressed={outbound === "auto_send"}
										variant={outbound === "auto_send" ? "tonal" : "ghost"}
										disabled={policyPending}
										data-crossing-policy-outbound="auto_send"
										onClick={() => {
											if (outbound === "auto_send") return;
											onUpdatePolicy?.({ agentOutboundPolicy: "auto_send" });
										}}
									>
										{t("ui.teamBridgeCrossing.policy.outbound_auto")}
									</Button>
								</fieldset>
							) : (
								<span className="text-meta font-medium text-ink">
									{outboundLabel}
								</span>
							)}
						</div>
						<div className="flex flex-col gap-1">
							<span className="text-meta text-ink-muted">
								{t("ui.teamBridgeCrossing.header.inbound_label")}
							</span>
							{canEditPolicy ? (
								<fieldset
									aria-label={t("ui.teamBridgeCrossing.header.inbound_label")}
									className="m-0 flex flex-wrap items-center gap-1 border-0 p-0"
								>
									<Button
										type="button"
										size="sm"
										aria-pressed={inbound === "auto_engage"}
										variant={inbound === "auto_engage" ? "tonal" : "ghost"}
										disabled={policyPending}
										data-crossing-policy-inbound="auto_engage"
										onClick={() => {
											if (inbound === "auto_engage") return;
											onUpdatePolicy?.({ agentInboundPolicy: "auto_engage" });
										}}
									>
										{t("ui.teamBridgeCrossing.policy.inbound_auto")}
									</Button>
									<Button
										type="button"
										size="sm"
										aria-pressed={inbound === "approval_required"}
										variant={
											inbound === "approval_required" ? "tonal" : "ghost"
										}
										disabled={policyPending}
										data-crossing-policy-inbound="approval_required"
										onClick={() => {
											if (inbound === "approval_required") return;
											onUpdatePolicy?.({
												agentInboundPolicy: "approval_required",
											});
										}}
									>
										{t("ui.teamBridgeCrossing.policy.inbound_approval")}
									</Button>
								</fieldset>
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
									onClick={() => {
										setPopoverOpen(false);
										onRename();
									}}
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
								onClick={() => {
									setPopoverOpen(false);
									openConsolePage(
										crossingChannelConsoleUrl(
											conversation.id,
											conversation.tenant_id,
										),
									);
								}}
							>
								<ExternalLink size={13} aria-hidden="true" />
								{t("ui.teamBridgeCrossing.console.manage")}
							</Button>
						</div>
					)}
				</PopoverContent>
			</Popover>

			{inactive && (
				<Badge variant="neutral" data-crossing-inactive-badge="">
					{t("ui.teamBridgeCrossing.badge.inactive")}
				</Badge>
			)}
		</div>
	);
};

export const TeamBridgePartnerInactiveNotice: FC = () => {
	useI18nLocale();
	return (
		<output
			className="block px-4 pt-2"
			data-crossing-partner-inactive-notice=""
		>
			<Alert variant="info" className={cn(NOTICE_BAND, "border-transparent")}>
				<p className="min-w-0 max-w-prose text-body-sm text-ink-muted">
					{t("ui.teamBridgeCrossing.header.partner_inactive_notice")}
				</p>
			</Alert>
		</output>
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
	const emailErrorId = useId();
	const channelId = useId();
	const channelErrorId = useId();
	const noteId = useId();
	const emailInputRef = useRef<HTMLInputElement>(null);
	const channelInputRef = useRef<HTMLInputElement>(null);
	const [email, setEmail] = useState("");
	const [channelName, setChannelName] = useState("");
	const [note, setNote] = useState("");
	const [emailError, setEmailError] = useState<string | null>(null);
	const [channelError, setChannelError] = useState<string | null>(null);
	const [wasOpen, setWasOpen] = useState(open);
	if (open !== wasOpen) {
		setWasOpen(open);
		if (open) {
			setEmail("");
			setChannelName("");
			setNote("");
			setEmailError(null);
			setChannelError(null);
		}
	}

	const previewSlug = channelSlug(channelName);

	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (!next && !pending) onClose();
			}}
		>
			<DialogContent className="gap-4" closeDisabled={pending}>
				<DialogTitle>
					{t("ui.teamBridgeCrossing.start_dialog.title")}
				</DialogTitle>
				<DialogDescription className="text-body-sm text-ink-muted">
					{t("ui.teamBridgeCrossing.start_dialog.description")}
				</DialogDescription>
				<form
					noValidate
					className="flex flex-col gap-3"
					onSubmit={(event) => {
						event.preventDefault();
						const trimmedEmail = email.trim();
						const slug = channelSlug(channelName);
						let nextEmailError: string | null = null;
						let nextChannelError: string | null = null;
						if (!EMAIL_BASIC_RE.test(trimmedEmail)) {
							nextEmailError = t(
								"ui.teamBridgeCrossing.start_dialog.error_email",
							);
						}
						if (!slug) {
							nextChannelError = t(
								"ui.teamBridgeCrossing.start_dialog.error_channel",
							);
						} else if ([...slug].length > TEAM_BRIDGE_RENAME_MAX) {
							nextChannelError = t(
								"ui.teamBridgeCrossing.accept_dialog.error_name_too_long",
								{ max: TEAM_BRIDGE_RENAME_MAX },
							);
						}
						setEmailError(nextEmailError);
						setChannelError(nextChannelError);
						if (nextEmailError) {
							emailInputRef.current?.focus();
							return;
						}
						if (nextChannelError) {
							channelInputRef.current?.focus();
							return;
						}
						onSubmit({
							targetEmail: trimmedEmail,
							proposedChannelName: slug,
							...(note.trim() ? { note: note.trim() } : {}),
						});
					}}
				>
					<div className="flex flex-col gap-1">
						<label htmlFor={emailId} className="text-body-sm text-ink-muted">
							{t("ui.teamBridgeCrossing.start_dialog.email_label")}
						</label>
						<Input
							ref={emailInputRef}
							id={emailId}
							type="email"
							value={email}
							disabled={pending}
							aria-invalid={emailError ? true : undefined}
							aria-describedby={emailError ? emailErrorId : undefined}
							placeholder={t(
								"ui.teamBridgeCrossing.start_dialog.email_placeholder",
							)}
							onChange={(event) => {
								setEmail(event.target.value);
								if (emailError) setEmailError(null);
							}}
						/>
						{emailError && (
							<p
								id={emailErrorId}
								role="alert"
								className="text-meta text-danger"
							>
								{emailError}
							</p>
						)}
					</div>
					<div className="flex flex-col gap-1">
						<label htmlFor={channelId} className="text-body-sm text-ink-muted">
							{t("ui.teamBridgeCrossing.start_dialog.channel_label")}
						</label>
						<Input
							ref={channelInputRef}
							id={channelId}
							value={channelName}
							disabled={pending}
							aria-invalid={channelError ? true : undefined}
							aria-describedby={channelError ? channelErrorId : undefined}
							placeholder={t(
								"ui.teamBridgeCrossing.start_dialog.channel_placeholder",
							)}
							onChange={(event) => {
								setChannelName(event.target.value);
								if (channelError) setChannelError(null);
							}}
						/>
						{channelError && (
							<p
								id={channelErrorId}
								role="alert"
								className="text-meta text-danger"
							>
								{channelError}
							</p>
						)}
						{previewSlug && (
							<span className="text-meta text-ink-muted">
								{t("ui.teamBridgeCrossing.start_dialog.channel_preview", {
									channel: isolateLtr(`#${previewSlug}`),
								})}
							</span>
						)}
						<span className="text-meta text-ink-dim">
							{t("ui.teamBridgeCrossing.start_dialog.channel_helper")}
						</span>
					</div>
					<label
						htmlFor={noteId}
						className="flex flex-col gap-1 text-body-sm text-ink-muted"
					>
						{t("ui.teamBridgeCrossing.start_dialog.note_label")}
						<Textarea
							id={noteId}
							rows={2}
							maxLength={500}
							value={note}
							disabled={pending}
							placeholder={t(
								"ui.teamBridgeCrossing.start_dialog.note_placeholder",
							)}
							onChange={(event) => setNote(event.target.value)}
						/>
					</label>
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
	mode?: ExternalLockMode;
	canSubscribe?: boolean;
}> = ({ tenantId, mode = "inactive_plan_required", canSubscribe = true }) => {
	useI18nLocale();
	const disconnected = mode === "disconnected";
	const message = disconnected
		? t("ui.teamBridgeCrossing.disconnected.banner")
		: canSubscribe
			? t("ui.teamBridgeCrossing.inactive.banner")
			: t("ui.teamBridgeCrossing.inactive.banner_member");

	return (
		<output className="block px-4 pt-2" data-crossing-inactive-banner={mode}>
			<Alert variant="info" className={cn(NOTICE_BAND, "border-transparent")}>
				<div className="flex w-full min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
					<Lock
						size={14}
						aria-hidden="true"
						className="shrink-0 text-ink-dim"
					/>
					<p className="min-w-0 max-w-prose text-body-sm text-ink">{message}</p>
					{disconnected
						? canSubscribe && (
								<Button
									type="button"
									variant="secondary"
									size="sm"
									className={cn("shrink-0", WRAP_SAFE_CTA_CLASS)}
									data-crossing-disconnected-console=""
									onClick={() => openConsolePage(crossingConsoleUrl(tenantId))}
								>
									{t("ui.teamBridgeCrossing.console.manage")}
									<ExternalLink size={12} aria-hidden="true" />
								</Button>
							)
						: canSubscribe && (
								<Button
									type="button"
									variant="secondary"
									size="sm"
									className={cn("shrink-0", WRAP_SAFE_CTA_CLASS)}
									data-crossing-inactive-subscribe=""
									onClick={() =>
										openConsolePage(crossingSubscribeUrl(tenantId))
									}
								>
									{t("ui.teamBridgeCrossing.console.subscribe")}
									<ExternalLink size={12} aria-hidden="true" />
								</Button>
							)}
				</div>
			</Alert>
		</output>
	);
};

export const TeamBridgeExternalInactivePane: FC<{
	tenantId?: string | null;
	mode?: ExternalLockMode;
	canSubscribe?: boolean;
}> = ({ tenantId, mode = "inactive_plan_required", canSubscribe = true }) => {
	useI18nLocale();
	const disconnected = mode === "disconnected";
	const title = disconnected
		? t("ui.teamBridgeCrossing.disconnected.title")
		: t("ui.teamBridgeCrossing.inactive.title");
	const body = disconnected
		? t("ui.teamBridgeCrossing.disconnected.body")
		: canSubscribe
			? t("ui.teamBridgeCrossing.inactive.body")
			: t("ui.teamBridgeCrossing.inactive.body_member");

	return (
		<div
			data-crossing-inactive-lock={mode}
			className="m-auto flex max-w-md flex-col items-center gap-2 px-6 py-10 text-center"
		>
			<Lock size={20} aria-hidden="true" className="text-ink-dim" />
			<h3 className="font-medium text-heading text-ink">{title}</h3>
			<p className="text-body-sm text-ink-muted">{body}</p>
			{disconnected
				? canSubscribe && (
						<Button
							type="button"
							variant="secondary"
							size="sm"
							className={cn("mt-2", WRAP_SAFE_CTA_CLASS)}
							data-crossing-disconnected-console=""
							onClick={() => openConsolePage(crossingConsoleUrl(tenantId))}
						>
							{t("ui.teamBridgeCrossing.console.manage")}
							<ExternalLink size={12} aria-hidden="true" />
						</Button>
					)
				: canSubscribe && (
						<Button
							type="button"
							variant="primary"
							size="sm"
							className={cn("mt-2", WRAP_SAFE_CTA_CLASS)}
							data-crossing-inactive-subscribe=""
							onClick={() => openConsolePage(crossingSubscribeUrl(tenantId))}
						>
							{t("ui.teamBridgeCrossing.console.subscribe")}
							<ExternalLink size={12} aria-hidden="true" />
						</Button>
					)}
		</div>
	);
};
