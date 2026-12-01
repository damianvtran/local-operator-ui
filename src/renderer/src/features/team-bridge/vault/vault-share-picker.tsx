import {
	DesktopVaultApi,
	RADIENT_VAULT_CONSOLE_URL,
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
	ExternalLink,
	FileText,
	KeyRound,
	Lock,
} from "lucide-react";
import { type FC, useCallback, useEffect, useRef, useState } from "react";
import {
	type DesktopVaultItemList,
	type DesktopVaultItemSummary,
	type DesktopVaultList,
	type DesktopVaultSummary,
	TEAM_BRIDGE_MAX_VAULT_ITEMS,
	type VaultItemKind,
} from "../../../../../shared/team-bridge-contract";
import {
	type VaultPickerErrorKind,
	classifyVaultPickerError,
	formatVaultExpiry,
	normalizeVaultItemKind,
} from "./vault-pill-model";

export type VaultShareContext = {
	tenantId?: string;
	accountId?: string;
	/** Injectable metadata readers for tests/stories; default to `DesktopVaultApi`. */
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

function RowKindIcon({ kind }: { kind: VaultItemKind }) {
	if (kind === "api_key" || kind === "token") {
		return (
			<KeyRound
				size={14}
				aria-hidden="true"
				className="shrink-0 text-ink-muted"
			/>
		);
	}
	if (kind === "note") {
		return (
			<FileText
				size={14}
				aria-hidden="true"
				className="shrink-0 text-ink-muted"
			/>
		);
	}
	return (
		<Lock size={14} aria-hidden="true" className="shrink-0 text-ink-muted" />
	);
}

/**
 * Composer "Share from Vault" toolbar action and popover (C4 Spec §5.2).
 *
 * Strictly metadata-only:
 * - Lists authorized manual vaults (`GET /v1/desktop/vault/vaults?tenant_id=...`)
 *   and their items (`GET /v1/desktop/vault/vaults/{id}/items`), staging only
 *   `{vault_id, item_id, name, kind}` on selection.
 * - Provides an external "Add new item in Console" link so plaintext secrets
 *   never enter the Electron renderer or main process.
 * - For signed-out or ineligible organizations (non-paid-Team / trial), renders
 *   the RFC-compliant pre-capture notice explaining paid Team eligibility and
 *   pointing to the local `secret` tool for device-only credentials.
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
	}) => void;
}> = ({
	context,
	disabled = false,
	atLimit = false,
	isStaged,
	onSelectItem,
}) => {
	useI18nLocale();
	const {
		tenantId,
		accountId,
		listVaults = DesktopVaultApi.listVaults,
		listItems = DesktopVaultApi.listItems,
		openExternal = openConsolePage,
	} = context;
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

	const loadVaults = useCallback(async () => {
		const generation = ++generationRef.current;
		if (!tenantId || !accountId) {
			setVaultsState({ status: "error", kind: "plan_required" });
			return;
		}
		setVaultsState({ status: "loading" });
		try {
			const response = await listVaults(tenantId);
			if (generationRef.current !== generation) return;
			// Authorized manual active vaults only (C4 Spec §5.2).
			const manualVaults = response.vaults.filter(
				(vault) => vault.scope === "manual" && vault.state === "active",
			);
			setVaultsState({ status: "ready", vaults: manualVaults });
		} catch (error) {
			if (generationRef.current !== generation) return;
			setVaultsState({
				status: "error",
				kind: classifyVaultPickerError(error),
			});
		}
	}, [tenantId, accountId, listVaults]);

	const loadItems = useCallback(
		async (vault: DesktopVaultSummary) => {
			const generation = ++generationRef.current;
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
		setSelectedVault(null);
		setVaultsState({ status: "idle" });
		setItemsState({ status: "idle" });
		setOpen(false);
	}, [tenantId, accountId]);

	const handleOpenChange = (nextOpen: boolean) => {
		setOpen(nextOpen);
		if (nextOpen) {
			setSelectedVault(null);
			setItemsState({ status: "idle" });
			void loadVaults();
		} else {
			generationRef.current += 1;
		}
	};

	const renderNotice = (kind: VaultPickerErrorKind) => {
		if (kind === "plan_required") {
			return (
				<div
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
						variant="outline"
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
					data-vault-picker-notice="frozen"
					className="flex flex-col gap-2 py-1"
				>
					<p className="text-meta text-ink-muted leading-snug">
						{t("ui.teamBridge.vault.picker.frozen_body")}
					</p>
					<Button
						type="button"
						variant="outline"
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
					variant="outline"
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
				align="end"
				side="top"
				data-vault-share-popover=""
				className="w-80 p-3"
			>
				<div className="flex flex-col gap-2">
					<div className="flex items-center gap-1.5">
						{selectedVault && (
							<Button
								type="button"
								variant="ghost"
								size="icon-sm"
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
						<span className="min-w-0 flex-1 truncate font-semibold text-body-sm text-ink">
							{selectedVault ? (
								<bdi>
									{selectedVault.name?.trim() ||
										t("ui.teamBridge.vault.picker.unnamed_vault")}
								</bdi>
							) : (
								t("ui.teamBridge.vault.picker.title")
							)}
						</span>
					</div>

					{selectedVault ? (
						itemsState.status === "loading" ? (
							<div className="flex items-center gap-2 py-4 text-meta text-ink-muted">
								<Spinner size="sm" />
								<span>{t("ui.teamBridge.vault.picker.loading_items")}</span>
							</div>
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
									<ul className="flex max-h-56 flex-col gap-0.5 overflow-y-auto">
										{itemsState.items.map((item) => {
											const kind = normalizeVaultItemKind(item.kind);
											const staged = isStaged(item.vault_id, item.id);
											const expiredByClock =
												typeof item.expires_at === "string" &&
												Number.isFinite(Date.parse(item.expires_at)) &&
												Date.parse(item.expires_at) <= nowMs;
											const isExpired =
												item.availability === "expired" || expiredByClock;
											const isFrozen = item.availability === "frozen";
											const rowDisabled =
												staged || isExpired || isFrozen || atLimit;
											const statusText = isExpired
												? t("ui.teamBridge.vault.picker.item_expired")
												: isFrozen
													? t("ui.teamBridge.vault.picker.item_frozen")
													: formatVaultExpiry(item.expires_at, nowMs);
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
																name: item.name,
																kind,
															});
															setOpen(false);
														}}
														className={cn(
															"flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-start transition-colors duration-fast focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-1",
															rowDisabled
																? "cursor-not-allowed text-ink-disabled"
																: "cursor-pointer text-ink hover:bg-row-hover",
														)}
													>
														<RowKindIcon kind={kind} />
														<span className="flex min-w-0 flex-1 flex-col">
															<bdi className="truncate text-body-sm font-medium leading-tight">
																{item.name}
															</bdi>
															<span className="truncate text-meta-sm text-ink-muted leading-tight">
																{t("ui.teamBridge.vault.pill.kind", { kind })}
																{" · "}
																{statusText}
															</span>
														</span>
														{staged && (
															<span className="flex shrink-0 items-center gap-1 text-meta-sm text-accent">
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
						<div className="flex items-center gap-2 py-4 text-meta text-ink-muted">
							<Spinner size="sm" />
							<span>{t("ui.teamBridge.vault.picker.loading")}</span>
						</div>
					) : vaultsState.status === "error" ? (
						renderNotice(vaultsState.kind)
					) : vaultsState.status === "ready" ? (
						vaultsState.vaults.length === 0 ? (
							<p className="py-3 text-meta text-ink-muted">
								{t("ui.teamBridge.vault.picker.empty_vaults")}
							</p>
						) : (
							<ul className="flex max-h-56 flex-col gap-0.5 overflow-y-auto">
								{vaultsState.vaults.map((vault) => (
									<li key={vault.id}>
										<button
											type="button"
											data-vault-picker-vault={vault.id}
											onClick={() => void loadItems(vault)}
											className="flex w-full cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-start text-ink transition-colors duration-fast hover:bg-row-hover focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-1"
										>
											<Lock
												size={14}
												aria-hidden="true"
												className="shrink-0 text-ink-muted"
											/>
											<span className="flex min-w-0 flex-1 flex-col">
												<bdi className="truncate text-body-sm font-medium leading-tight">
													{vault.name?.trim() ||
														t("ui.teamBridge.vault.picker.unnamed_vault")}
												</bdi>
												{typeof vault.item_count === "number" && (
													<span className="truncate text-meta-sm text-ink-muted leading-tight">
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

					{(vaultsState.status === "ready" || selectedVault !== null) && (
						<div className="border-t border-hairline pt-2">
							<button
								type="button"
								data-vault-picker-add-console=""
								onClick={() => openExternal(RADIENT_VAULT_CONSOLE_URL)}
								className="flex w-full cursor-pointer items-center justify-between rounded-sm px-2 py-1.5 text-body-sm text-accent transition-colors duration-fast hover:bg-row-hover focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-1"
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
