import {
	DesktopVaultApi,
	RADIENT_VAULT_CONSOLE_URL,
	vaultConsoleUrl,
	vaultErrorStatus,
} from "@shared/api/local-operator/vault-api";
import { Spinner } from "@shared/components/common/spinner";
import { Button } from "@shared/components/ui/button";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@shared/components/ui/popover";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { openConsolePage } from "@shared/utils/radient-account-copy";
import {
	ArrowLeft,
	Check,
	ChevronRight,
	CreditCard,
	ExternalLink,
	FileText,
	KeyRound,
	Lock,
} from "lucide-react";
import {
	type FC,
	useCallback,
	useEffect,
	useId,
	useRef,
	useState,
} from "react";
import {
	type DesktopVaultItemList,
	type DesktopVaultItemSummary,
	type DesktopVaultList,
	type DesktopVaultStatus,
	type DesktopVaultSummary,
	TEAM_BRIDGE_MAX_VAULT_ITEMS,
	type VaultItemKind,
} from "../../../../../shared/team-bridge-contract";
import {
	type VaultPickerErrorKind,
	classifyVaultOrgStatus,
	classifyVaultPickerError,
	cleanOptionalVaultName,
	formatPaymentCardDisplayName,
	formatPaymentCardMaskedLast4,
	formatVaultExpiry,
	formatVaultItemDisplayName,
	normalizeVaultItemKind,
} from "./vault-pill-model";

export type VaultShareContext = {
	tenantId?: string;
	accountId?: string;
	/** Injectable metadata readers for tests/stories; default to `DesktopVaultApi`. */
	getStatus?: (tenantId: string) => Promise<DesktopVaultStatus>;
	listVaults?: (tenantId: string) => Promise<DesktopVaultList>;
	listItems?: (vaultId: string) => Promise<DesktopVaultItemList>;
	openExternal?: (url: string) => void;
};

type VaultsLoadState =
	| { status: "idle" }
	| { status: "loading" }
	| { status: "ready"; vaults: DesktopVaultSummary[] }
	| { status: "error"; kind: VaultPickerErrorKind };

type ItemsLoadState =
	| { status: "idle" }
	| { status: "loading" }
	| { status: "ready"; items: DesktopVaultItemSummary[] }
	| { status: "error"; kind: VaultPickerErrorKind };

function RowKindIcon({
	kind,
	className,
}: {
	kind: VaultItemKind;
	className?: string;
}) {
	const iconClass = cn("shrink-0 text-ink-muted", className);
	if (kind === "payment_card") {
		return <CreditCard size={14} aria-hidden="true" className={iconClass} />;
	}
	if (kind === "api_key" || kind === "token") {
		return <KeyRound size={14} aria-hidden="true" className={iconClass} />;
	}
	if (kind === "note") {
		return <FileText size={14} aria-hidden="true" className={iconClass} />;
	}
	return <Lock size={14} aria-hidden="true" className={iconClass} />;
}

/**
 * Composer "Share from Vault" toolbar action and popover (C4 Spec §5.2).
 *
 * Strictly metadata-only:
 * - Reads org Vault status (`GET /v1/desktop/vault/status?tenant_id=...`,
 *   degrading gracefully on older backends that return 404/405/501), lists
 *   authorized manual vaults (`GET /v1/desktop/vault/vaults?tenant_id=...`),
 *   and lists item metadata (`GET /v1/desktop/vault/vaults/{id}/items`),
 *   staging only `{vault_id, item_id, name, kind}` on selection.
 * - Provides an external "Add new item in Console" link only when the active
 *   step is ready so plaintext secrets never enter Electron. Deep-links into
 *   the open vault (`/dashboard/vaults/{vaultId}`) when a vault is selected,
 *   falling back to `/dashboard/vaults` on the vault list or invalid IDs.
 * - Renders distinct, honest pre-capture notices for signed-out, missing
 *   organization selection, ineligible plan (Team plan required, including
 *   free trials), disabled/unanchored org, frozen org, and transient errors.
 */
export const TeamBridgeVaultSharePicker: FC<{
	context: VaultShareContext;
	disabled?: boolean;
	atLimit?: boolean;
	isStaged: (vaultId: string, itemId: string) => boolean;
	onSelectItem: (item: {
		vault_id: string;
		item_id: string;
		name?: string;
		kind?: VaultItemKind;
		last4?: string;
	}) => void;
}> = ({
	context,
	disabled = false,
	atLimit = false,
	isStaged,
	onSelectItem,
}) => {
	useI18nLocale();
	const titleId = useId();
	const {
		tenantId,
		accountId,
		listVaults = DesktopVaultApi.listVaults,
		listItems = DesktopVaultApi.listItems,
		openExternal = openConsolePage,
	} = context;
	// Default to the real status endpoint whenever the caller uses the real
	// listVaults transport; if a test injects only `listVaults` without
	// `getStatus`, degrade cleanly without issuing a stray real IPC call.
	const getStatus =
		context.getStatus ??
		(context.listVaults ? undefined : DesktopVaultApi.status);
	const [open, setOpen] = useState(false);
	const [selectedVault, setSelectedVault] =
		useState<DesktopVaultSummary | null>(null);
	const [vaultsState, setVaultsState] = useState<VaultsLoadState>({
		status: "idle",
	});
	const [itemsState, setItemsState] = useState<ItemsLoadState>({
		status: "idle",
	});
	const generationRef = useRef(0);
	const popoverRef = useRef<HTMLDivElement | null>(null);
	const backButtonRef = useRef<HTMLButtonElement | null>(null);
	const vaultButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
	const prevSelectedVaultIdRef = useRef<string | null>(null);
	const lastSelectedVaultIdRef = useRef<string | null>(null);

	const loadVaults = useCallback(async () => {
		const generation = ++generationRef.current;
		if (!accountId) {
			setVaultsState({ status: "error", kind: "signed_out" });
			return;
		}
		if (!tenantId) {
			setVaultsState({ status: "error", kind: "no_workspace" });
			return;
		}
		setVaultsState({ status: "loading" });
		if (getStatus) {
			try {
				const statusPayload = await getStatus(tenantId);
				if (generationRef.current !== generation) return;
				const statusIssue = classifyVaultOrgStatus(statusPayload, tenantId);
				if (statusIssue !== null) {
					setVaultsState({ status: "error", kind: statusIssue });
					return;
				}
			} catch (error) {
				if (generationRef.current !== generation) return;
				const httpStatus = vaultErrorStatus(error);
				const isUnsupportedEndpoint =
					httpStatus === 404 || httpStatus === 405 || httpStatus === 501;
				if (!isUnsupportedEndpoint) {
					const classified = classifyVaultPickerError(error);
					if (classified !== "unavailable") {
						setVaultsState({ status: "error", kind: classified });
						return;
					}
				}
			}
		}
		try {
			const response = await listVaults(tenantId);
			if (generationRef.current !== generation) return;
			// Authorized manual active vaults only (C4 Spec §5.2).
			const manualVaults = response.vaults.filter(
				(vault) => vault.scope === "manual" && vault.state === "active",
			);
			// Fallback when `/status` is unavailable on an older daemon: org owners
			// receive 200 with `state: "frozen"` vaults rather than 403 `vault_frozen`.
			if (
				manualVaults.length === 0 &&
				response.vaults.some(
					(vault) => vault.scope === "manual" && vault.state === "frozen",
				)
			) {
				setVaultsState({ status: "error", kind: "frozen" });
				return;
			}
			setVaultsState({ status: "ready", vaults: manualVaults });
		} catch (error) {
			if (generationRef.current !== generation) return;
			setVaultsState({
				status: "error",
				kind: classifyVaultPickerError(error),
			});
		}
	}, [tenantId, accountId, getStatus, listVaults]);

	const loadItems = useCallback(
		async (vault: DesktopVaultSummary) => {
			const generation = ++generationRef.current;
			lastSelectedVaultIdRef.current = vault.id;
			setSelectedVault(vault);
			setItemsState({ status: "loading" });
			try {
				const response = await listItems(vault.id);
				if (generationRef.current !== generation) return;
				setItemsState({ status: "ready", items: response.items });
			} catch (error) {
				if (generationRef.current !== generation) return;
				setItemsState({
					status: "error",
					kind: classifyVaultPickerError(error),
				});
			}
		},
		[listItems],
	);

	// Reset popover navigation whenever org/account context changes.
	// biome-ignore lint/correctness/useExhaustiveDependencies: `tenantId` and `accountId` are scope-change triggers that close the popover and clear stale vault/item lists across org or account switches.
	useEffect(() => {
		generationRef.current += 1;
		prevSelectedVaultIdRef.current = null;
		lastSelectedVaultIdRef.current = null;
		setSelectedVault(null);
		setVaultsState({ status: "idle" });
		setItemsState({ status: "idle" });
		setOpen(false);
	}, [tenantId, accountId]);

	// Keep keyboard focus inside the popover across vault <-> item step
	// transitions so unmounting the clicked button never drops focus to BODY.
	useEffect(() => {
		const currentId = selectedVault?.id ?? null;
		const previousId = prevSelectedVaultIdRef.current;
		prevSelectedVaultIdRef.current = currentId;
		if (!open || previousId === currentId) return;
		if (currentId !== null) {
			backButtonRef.current?.focus();
		} else {
			const returnId = lastSelectedVaultIdRef.current;
			const target =
				(returnId ? vaultButtonRefs.current.get(returnId) : undefined) ??
				vaultButtonRefs.current.values().next().value;
			if (target) {
				target.focus();
			} else {
				popoverRef.current?.focus();
			}
		}
	}, [open, selectedVault?.id]);

	const handleOpenChange = (nextOpen: boolean) => {
		setOpen(nextOpen);
		if (nextOpen) {
			prevSelectedVaultIdRef.current = null;
			setSelectedVault(null);
			setItemsState({ status: "idle" });
			void loadVaults();
		} else {
			generationRef.current += 1;
			prevSelectedVaultIdRef.current = null;
			setSelectedVault(null);
		}
	};

	const renderNotice = (kind: VaultPickerErrorKind) => {
		if (kind === "signed_out") {
			return (
				<div
					role="alert"
					data-vault-picker-notice="signed_out"
					className="flex flex-col gap-2 py-1"
				>
					<p className="font-medium text-body-sm text-ink">
						{t("ui.teamBridge.vault.picker.signed_out_title")}
					</p>
					<p className="text-meta text-ink-muted leading-snug">
						{t("ui.teamBridge.vault.picker.signed_out_body")}
					</p>
				</div>
			);
		}
		if (kind === "no_workspace") {
			return (
				<div
					role="alert"
					data-vault-picker-notice="no_workspace"
					className="flex flex-col gap-2 py-1"
				>
					<p className="font-medium text-body-sm text-ink">
						{t("ui.teamBridge.vault.picker.no_workspace_title")}
					</p>
					<p className="text-meta text-ink-muted leading-snug">
						{t("ui.teamBridge.vault.picker.no_workspace_body")}
					</p>
				</div>
			);
		}
		if (kind === "plan_required") {
			return (
				<div
					role="alert"
					data-vault-picker-notice="plan_required"
					className="flex flex-col gap-2 py-1"
				>
					<p className="font-medium text-body-sm text-ink">
						{t("ui.teamBridge.vault.picker.plan_required_title")}
					</p>
					<p className="text-meta text-ink-muted leading-snug">
						{t("ui.teamBridge.vault.picker.plan_required_body")}
					</p>
					<Button
						type="button"
						variant="tonal"
						size="sm"
						className="mt-1 w-full justify-between"
						onClick={() => openExternal(RADIENT_VAULT_CONSOLE_URL)}
					>
						<span>{t("ui.teamBridge.vault.picker.open_console")}</span>
						<ExternalLink size={13} aria-hidden="true" />
					</Button>
				</div>
			);
		}
		if (kind === "disabled") {
			return (
				<div
					role="alert"
					data-vault-picker-notice="disabled"
					className="flex flex-col gap-2 py-1"
				>
					<p className="font-medium text-body-sm text-ink">
						{t("ui.teamBridge.vault.picker.disabled_title")}
					</p>
					<p className="text-meta text-ink-muted leading-snug">
						{t("ui.teamBridge.vault.picker.disabled_body")}
					</p>
					<Button
						type="button"
						variant="tonal"
						size="sm"
						className="mt-1 w-full justify-between"
						onClick={() => openExternal(RADIENT_VAULT_CONSOLE_URL)}
					>
						<span>{t("ui.teamBridge.vault.picker.open_console")}</span>
						<ExternalLink size={13} aria-hidden="true" />
					</Button>
				</div>
			);
		}
		if (kind === "frozen") {
			return (
				<div
					role="alert"
					data-vault-picker-notice="frozen"
					className="flex flex-col gap-2 py-1"
				>
					<p className="text-meta text-ink-muted leading-snug">
						{t("ui.teamBridge.vault.picker.frozen_body")}
					</p>
					<Button
						type="button"
						variant="tonal"
						size="sm"
						className="mt-1 w-full justify-between"
						onClick={() => openExternal(RADIENT_VAULT_CONSOLE_URL)}
					>
						<span>{t("ui.teamBridge.vault.picker.open_console")}</span>
						<ExternalLink size={13} aria-hidden="true" />
					</Button>
				</div>
			);
		}
		return (
			<div
				role="alert"
				data-vault-picker-notice="unavailable"
				className="flex flex-col items-start gap-2 py-1"
			>
				<p className="text-meta text-ink-muted">
					{selectedVault
						? t("ui.teamBridge.vault.picker.items_error")
						: t("ui.teamBridge.vault.picker.error")}
				</p>
				<Button
					type="button"
					variant="tonal"
					size="sm"
					onClick={() => {
						if (selectedVault) void loadItems(selectedVault);
						else void loadVaults();
					}}
				>
					{t("ui.common.actions.retry")}
				</Button>
			</div>
		);
	};

	const activeStepReady =
		selectedVault === null
			? vaultsState.status === "ready"
			: itemsState.status === "ready";
	const disambiguateUnnamedItems =
		itemsState.status === "ready" &&
		itemsState.items.filter((row) => cleanOptionalVaultName(row.name) === null)
			.length > 1;
	const nowMs = Date.now();

	return (
		<Popover open={open} onOpenChange={handleOpenChange}>
			<PopoverTrigger asChild>
				<Button
					type="button"
					variant="ghost"
					size="icon-sm"
					data-vault-share-trigger=""
					aria-label={t("ui.teamBridge.vault.picker.trigger")}
					title={t("ui.teamBridge.vault.picker.trigger")}
					disabled={disabled}
				>
					<KeyRound size={16} aria-hidden="true" />
				</Button>
			</PopoverTrigger>
			<PopoverContent
				ref={popoverRef}
				align="end"
				side="top"
				collisionPadding={8}
				aria-labelledby={titleId}
				data-vault-share-popover=""
				className="w-80 max-w-[calc(100vw-1rem)] p-3"
			>
				<div className="flex flex-col gap-2">
					<div className="flex items-center gap-1.5">
						{selectedVault && (
							<Button
								ref={backButtonRef}
								type="button"
								variant="ghost"
								size="icon-sm"
								data-vault-picker-back=""
								aria-label={t("ui.teamBridge.vault.picker.back")}
								onClick={() => {
									generationRef.current += 1;
									setSelectedVault(null);
									setItemsState({ status: "idle" });
								}}
							>
								<ArrowLeft size={14} aria-hidden="true" />
							</Button>
						)}
						<span
							id={titleId}
							className="min-w-0 flex-1 truncate font-semibold text-body-sm text-ink"
						>
							{selectedVault ? (
								<bdi>
									{cleanOptionalVaultName(selectedVault.name) ??
										t("ui.teamBridge.vault.picker.unnamed_vault")}
								</bdi>
							) : (
								t("ui.teamBridge.vault.picker.title")
							)}
						</span>
					</div>

					{selectedVault ? (
						itemsState.status === "loading" ? (
							<output
								aria-live="polite"
								className="flex items-center gap-2 py-4 text-meta text-ink-muted"
							>
								<Spinner size="sm" />
								<span>{t("ui.teamBridge.vault.picker.loading_items")}</span>
							</output>
						) : itemsState.status === "error" ? (
							renderNotice(itemsState.kind)
						) : itemsState.status === "ready" ? (
							itemsState.items.length === 0 ? (
								<p className="py-3 text-meta text-ink-muted">
									{t("ui.teamBridge.vault.picker.empty_items")}
								</p>
							) : (
								<div className="flex flex-col gap-1">
									{atLimit && (
										<p className="text-meta-sm text-ink-muted">
											{t("ui.teamBridge.vault.picker.limit_reached", {
												max: TEAM_BRIDGE_MAX_VAULT_ITEMS,
											})}
										</p>
									)}
									<ul className="-m-1 flex max-h-56 flex-col gap-0.5 overflow-y-auto p-1">
										{itemsState.items.map((item) => {
											const cleanName = cleanOptionalVaultName(item.name);
											const kind = normalizeVaultItemKind(item.kind);
											const isPaymentCard = kind === "payment_card";
											const card = isPaymentCard
												? (item.payment_card ?? null)
												: null;
											const maskedLast4 = card
												? formatPaymentCardMaskedLast4(card.last4)
												: null;
											const displayName = isPaymentCard
												? formatPaymentCardDisplayName({
														name: cleanName,
														itemId: item.id,
														disambiguateUnnamed: disambiguateUnnamedItems,
														hasLast4: maskedLast4 !== null,
													})
												: formatVaultItemDisplayName({
														name: cleanName,
														itemId: item.id,
														disambiguateUnnamed: disambiguateUnnamedItems,
													});
											const cardStatus = card
												? card.card_status.trim().toLowerCase()
												: null;
											const staged = isStaged(item.vault_id, item.id);
											const expiredByClock =
												typeof item.expires_at === "string" &&
												Number.isFinite(Date.parse(item.expires_at)) &&
												Date.parse(item.expires_at) <= nowMs;
											const isCardCanceled =
												isPaymentCard &&
												(cardStatus === "canceled" ||
													item.availability === "canceled");
											const isCardFrozen =
												isPaymentCard && cardStatus === "frozen";
											const isExpired =
												!isCardCanceled &&
												(item.availability === "expired" || expiredByClock);
											const isVaultFrozen = item.availability === "frozen";
											const unavailableDisabled =
												isCardCanceled ||
												isExpired ||
												isVaultFrozen ||
												(atLimit && !staged);
											const rowDisabled = staged || unavailableDisabled;
											const statusText = isCardCanceled
												? t("ui.teamBridge.vault.picker.item_card_canceled")
												: isExpired
													? t("ui.teamBridge.vault.picker.item_expired")
													: isVaultFrozen
														? t("ui.teamBridge.vault.picker.item_frozen")
														: isCardFrozen
															? t("ui.teamBridge.vault.picker.item_card_frozen")
															: isPaymentCard && cardStatus === "active"
																? t("ui.teamBridge.vault.card.status_active")
																: formatVaultExpiry(item.expires_at, nowMs);
											const iconToneClass = unavailableDisabled
												? "text-ink-disabled"
												: "text-ink-muted";
											const metaToneClass = unavailableDisabled
												? "text-ink-disabled"
												: staged
													? "text-ink-dim"
													: "text-ink-muted";
											return (
												<li key={item.id}>
													<button
														type="button"
														data-vault-picker-item={item.id}
														disabled={rowDisabled}
														onClick={() => {
															onSelectItem({
																vault_id: item.vault_id,
																item_id: item.id,
																name: cleanName ?? undefined,
																kind,
																...(card ? { last4: card.last4 } : {}),
															});
															setOpen(false);
														}}
														className={cn(
															"flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-start transition-colors duration-fast focus-visible:-outline-offset-2!",
															unavailableDisabled
																? "cursor-not-allowed text-ink-disabled"
																: staged
																	? "cursor-default text-ink-muted"
																	: "cursor-pointer text-ink hover:bg-sunken",
														)}
													>
														<RowKindIcon
															kind={kind}
															className={iconToneClass}
														/>
														<span className="flex min-w-0 flex-1 flex-col">
															{maskedLast4 ? (
																<span className="flex min-w-0 items-center gap-1.5">
																	<bdi
																		title={displayName}
																		className="min-w-0 flex-1 truncate font-medium text-body-sm leading-snug"
																	>
																		{displayName}
																	</bdi>
																	<span
																		dir="ltr"
																		data-vault-picker-last4={card?.last4}
																		className={cn(
																			"shrink-0 font-mono text-meta-sm tabular-nums",
																			metaToneClass,
																		)}
																	>
																		{maskedLast4}
																	</span>
																</span>
															) : (
																<bdi
																	title={displayName}
																	className="truncate font-medium text-body-sm leading-snug"
																>
																	{displayName}
																</bdi>
															)}
															<span
																title={`${t("ui.teamBridge.vault.pill.kind", { kind })} · ${statusText}`}
																className={cn(
																	"text-meta-sm leading-snug",
																	unavailableDisabled
																		? "whitespace-normal break-words"
																		: "truncate",
																	metaToneClass,
																)}
															>
																{t("ui.teamBridge.vault.pill.kind", { kind })}
																{" · "}
																{statusText}
															</span>
														</span>
														{staged && (
															<span className="flex shrink-0 items-center gap-1 text-meta-sm text-ink-muted">
																<Check size={13} aria-hidden="true" />
																{t("ui.teamBridge.vault.picker.item_staged")}
															</span>
														)}
													</button>
												</li>
											);
										})}
									</ul>
								</div>
							)
						) : null
					) : vaultsState.status === "loading" ? (
						<output
							aria-live="polite"
							className="flex items-center gap-2 py-4 text-meta text-ink-muted"
						>
							<Spinner size="sm" />
							<span>{t("ui.teamBridge.vault.picker.loading")}</span>
						</output>
					) : vaultsState.status === "error" ? (
						renderNotice(vaultsState.kind)
					) : vaultsState.status === "ready" ? (
						vaultsState.vaults.length === 0 ? (
							<p className="py-3 text-meta text-ink-muted">
								{t("ui.teamBridge.vault.picker.empty_vaults")}
							</p>
						) : (
							<ul className="-m-1 flex max-h-56 flex-col gap-0.5 overflow-y-auto p-1">
								{vaultsState.vaults.map((vault) => (
									<li key={vault.id}>
										<button
											ref={(node) => {
												if (node) {
													vaultButtonRefs.current.set(vault.id, node);
												} else {
													vaultButtonRefs.current.delete(vault.id);
												}
											}}
											type="button"
											data-vault-picker-vault={vault.id}
											onClick={() => void loadItems(vault)}
											className="flex w-full cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-start text-ink transition-colors duration-fast hover:bg-sunken focus-visible:-outline-offset-2!"
										>
											<Lock
												size={14}
												aria-hidden="true"
												className="shrink-0 text-ink-muted"
											/>
											<span className="flex min-w-0 flex-1 flex-col">
												<bdi className="truncate font-medium text-body-sm leading-snug">
													{cleanOptionalVaultName(vault.name) ??
														t("ui.teamBridge.vault.picker.unnamed_vault")}
												</bdi>
												{typeof vault.item_count === "number" && (
													<span className="truncate text-meta-sm text-ink-muted leading-snug">
														{t("ui.teamBridge.vault.picker.vault_item_count", {
															count: vault.item_count,
														})}
													</span>
												)}
											</span>
											<ChevronRight
												size={14}
												aria-hidden="true"
												className="shrink-0 text-ink-dim"
											/>
										</button>
									</li>
								))}
							</ul>
						)
					) : null}

					{activeStepReady && (
						<div className="flex flex-col gap-1">
							<div aria-hidden="true" className="my-1 h-px divider-inset" />
							<button
								type="button"
								data-vault-picker-add-console=""
								onClick={() => openExternal(vaultConsoleUrl(selectedVault?.id))}
								className="flex w-full cursor-pointer items-center justify-between rounded-sm px-2 py-1.5 text-body-sm text-accent transition-colors duration-fast hover:bg-sunken focus-visible:outline-offset-1!"
							>
								<span>{t("ui.teamBridge.vault.picker.add_in_console")}</span>
								<ExternalLink size={13} aria-hidden="true" />
							</button>
						</div>
					)}
				</div>
			</PopoverContent>
		</Popover>
	);
};
