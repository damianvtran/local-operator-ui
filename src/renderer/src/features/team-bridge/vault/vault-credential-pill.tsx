import {
	DesktopVaultApi,
	type RADIENT_VAULT_CONSOLE_URL,
	vaultErrorCode,
} from "@shared/api/local-operator/vault-api";
import { Badge } from "@shared/components/ui/badge";
import { Button } from "@shared/components/ui/button";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { openConsolePage } from "@shared/utils/radient-account-copy";
import {
	Ban,
	CirclePause,
	ClockAlert,
	CreditCard,
	ExternalLink,
	FileText,
	KeyRound,
	Lock,
	ShieldAlert,
	Snowflake,
} from "lucide-react";
import {
	type FC,
	type FocusEvent,
	type KeyboardEvent,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import type {
	TeamBridgeVaultItem,
	VaultFreezeCardResult,
	VaultItemKind,
	VaultItemStatus,
} from "../../../../../shared/team-bridge-contract";
import {
	type VaultPillView,
	cleanOptionalVaultName,
	formatPaymentCardBrand,
	formatPaymentCardDisplayName,
	formatPaymentCardMaskedLast4,
	formatPaymentCardSpend,
	formatVaultExpiry,
	formatVaultItemDisplayName,
	resolveVaultPillError,
	resolveVaultPillStatus,
} from "./vault-pill-model";

const DEFAULT_FREEZE_CONFIRM_TIMEOUT_MS = 5_000;

type FreezePhase = "idle" | "confirming" | "freezing" | "error";

export type VaultCredentialPillProps = {
	vaultId: string;
	itemId: string;
	/**
	 * Optional account/viewer scope key: changing the signed-in account resets
	 * the pill and re-fetches authorization for the new viewer immediately.
	 */
	accountId?: string;
	/**
	 * When true and the item has no unsealed name (Agent Delegate v2.1 §A4.2),
	 * appends a short non-secret ID suffix (`vit_…<last4>`) so multiple unnamed
	 * items in the same vault stay distinguishable without leaking plaintext.
	 */
	disambiguateUnnamed?: boolean;
	/** Injectable status reader for tests/stories; defaults to `DesktopVaultApi.itemStatus`. */
	fetchStatus?: (vaultId: string, itemId: string) => Promise<VaultItemStatus>;
	/** Injectable emergency card-freeze mutator; defaults to `DesktopVaultApi.freezeCard`. */
	freezeCard?: (
		vaultId: string,
		itemId: string,
	) => Promise<VaultFreezeCardResult>;
	/** Injectable inline confirm auto-reset timeout (ms); defaults to 5000ms (D3). */
	freezeConfirmTimeoutMs?: number;
	/** Injectable external opener for tests/stories; defaults to `openConsolePage`. */
	openExternal?: (url: string) => void;
	/** Injectable clock for deterministic expiry rendering in tests/stories. */
	now?: () => number;
};

function KindIcon({ kind }: { kind: VaultItemKind }) {
	if (kind === "payment_card") {
		return (
			<CreditCard
				size={15}
				aria-hidden="true"
				className="shrink-0 text-accent"
			/>
		);
	}
	if (kind === "api_key" || kind === "token") {
		return (
			<KeyRound size={15} aria-hidden="true" className="shrink-0 text-accent" />
		);
	}
	if (kind === "note") {
		return (
			<FileText size={15} aria-hidden="true" className="shrink-0 text-accent" />
		);
	}
	return <Lock size={15} aria-hidden="true" className="shrink-0 text-accent" />;
}

/**
 * Renders one Radient Vault credential pill inside a Team Bridge message
 * (VAULT.md §10.2, C4 Spec §5.2).
 *
 * SECURITY & TRANSPORT INVARIANTS:
 * - Fetches metadata status ONLY (`GET /v1/desktop/vault/items/{vaultId}/{itemId}/status`).
 *   Never fetches, stores, or renders plaintext secret values or usernames.
 * - Refreshes on render (mount / id or viewer change) and on `window` focus.
 *   Deliberately has NO polling timer (`setInterval`/`setTimeout`), per VAULT.md §10.2,
 *   and never retries in a loop on errors or unknown states.
 */
export const VaultCredentialPill: FC<VaultCredentialPillProps> = ({
	vaultId,
	itemId,
	accountId,
	disambiguateUnnamed = false,
	fetchStatus = DesktopVaultApi.itemStatus,
	freezeCard = DesktopVaultApi.freezeCard,
	freezeConfirmTimeoutMs = DEFAULT_FREEZE_CONFIRM_TIMEOUT_MS,
	openExternal = openConsolePage,
	now = Date.now,
}) => {
	const locale = useI18nLocale();
	const [view, setView] = useState<VaultPillView>({
		state: "loading",
		interactive: false,
		href: null,
	});
	const [freezePhase, setFreezePhase] = useState<FreezePhase>("idle");
	const [liveAnnouncement, setLiveAnnouncement] = useState("");
	const inFlightRef = useRef(false);
	const mountedRef = useRef(true);
	const generationRef = useRef(0);
	const confirmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const freezeTriggerRef = useRef<HTMLButtonElement | null>(null);
	const keepActiveRef = useRef<HTMLButtonElement | null>(null);
	const freezeConfirmRef = useRef<HTMLSpanElement | null>(null);
	const pointerInConfirmRef = useRef(false);

	const clearConfirmTimer = useCallback(() => {
		if (confirmTimerRef.current !== null) {
			clearTimeout(confirmTimerRef.current);
			confirmTimerRef.current = null;
		}
	}, []);

	const loadStatus = useCallback(async () => {
		if (inFlightRef.current) return;
		inFlightRef.current = true;
		const generation = generationRef.current;
		try {
			const status = await fetchStatus(vaultId, itemId);
			if (!mountedRef.current || generationRef.current !== generation) return;
			setView(resolveVaultPillStatus(vaultId, itemId, status, now()));
		} catch (error) {
			if (!mountedRef.current || generationRef.current !== generation) return;
			setView(resolveVaultPillError(vaultId, itemId, error));
		} finally {
			if (generationRef.current === generation) {
				inFlightRef.current = false;
			}
		}
	}, [vaultId, itemId, fetchStatus, now]);

	// Fetch on render (mount and whenever vaultId, itemId, or signed-in account changes).
	// biome-ignore lint/correctness/useExhaustiveDependencies: `accountId` is a viewer-switch trigger that resets and re-fetches authorization for the newly signed-in account.
	useEffect(() => {
		mountedRef.current = true;
		generationRef.current += 1;
		inFlightRef.current = false;
		clearConfirmTimer();
		pointerInConfirmRef.current = false;
		setFreezePhase("idle");
		setLiveAnnouncement("");
		setView({ state: "loading", interactive: false, href: null });
		void loadStatus();
		return () => {
			mountedRef.current = false;
			generationRef.current += 1;
			inFlightRef.current = false;
			clearConfirmTimer();
		};
	}, [accountId, loadStatus, clearConfirmTimer]);

	// Refresh on window focus only (VAULT.md §10.2 — explicitly no polling timer).
	useEffect(() => {
		if (typeof window === "undefined") return;
		const onFocus = () => {
			void loadStatus();
		};
		window.addEventListener("focus", onFocus);
		return () => window.removeEventListener("focus", onFocus);
	}, [loadStatus]);

	// Move focus into the inline confirm group on Tap 1 so unmounting the
	// `Freeze card` button never drops focus to <body>, landing on safe
	// `Keep active` to prevent accidental double-Enter freezes (D3).
	useEffect(() => {
		if (freezePhase === "confirming") {
			keepActiveRef.current?.focus();
		}
	}, [freezePhase]);

	const cancelFreezeConfirm = useCallback(
		(restoreFocus: boolean) => {
			clearConfirmTimer();
			pointerInConfirmRef.current = false;
			setFreezePhase("idle");
			if (restoreFocus) {
				requestAnimationFrame(() => {
					freezeTriggerRef.current?.focus();
				});
			}
		},
		[clearConfirmTimer],
	);

	const startFreezeConfirm = useCallback(
		(last4: string) => {
			clearConfirmTimer();
			pointerInConfirmRef.current = false;
			setFreezePhase("confirming");
			setLiveAnnouncement(
				t("ui.teamBridge.vault.card.confirm_prompt_announced", { last4 }),
			);
			confirmTimerRef.current = setTimeout(() => {
				confirmTimerRef.current = null;
				if (!mountedRef.current) return;
				setFreezePhase((current) =>
					current === "confirming" ? "idle" : current,
				);
			}, freezeConfirmTimeoutMs);
		},
		[clearConfirmTimer, freezeConfirmTimeoutMs],
	);

	const handleConfirmBlur = useCallback(
		(event: FocusEvent<HTMLSpanElement>) => {
			if (pointerInConfirmRef.current) return;
			const next = event.relatedTarget as Node | null;
			if (!next || !freezeConfirmRef.current?.contains(next)) {
				cancelFreezeConfirm(false);
			}
		},
		[cancelFreezeConfirm],
	);

	const handleConfirmKeyDown = useCallback(
		(event: KeyboardEvent<HTMLSpanElement>) => {
			if (event.key === "Escape") {
				event.preventDefault();
				event.stopPropagation();
				cancelFreezeConfirm(true);
			}
		},
		[cancelFreezeConfirm],
	);

	const executeFreeze = useCallback(
		async (last4: string) => {
			clearConfirmTimer();
			pointerInConfirmRef.current = false;
			const generation = generationRef.current;
			setFreezePhase("freezing");
			setLiveAnnouncement(
				t("ui.teamBridge.vault.card.freezing_announced", { last4 }),
			);
			try {
				const result = await freezeCard(vaultId, itemId);
				if (!mountedRef.current || generationRef.current !== generation) return;
				setView((current) => {
					if (current.state !== "card_active") return current;
					const mergedCard = {
						...current.card,
						...(result.payment_card ?? {}),
						card_status: "frozen",
					};
					return {
						state: "card_frozen",
						interactive: true,
						href: current.href,
						name: current.name,
						expiresAt: current.expiresAt,
						card: mergedCard,
					};
				});
				setFreezePhase("idle");
				setLiveAnnouncement(
					t("ui.teamBridge.vault.card.frozen_announced", { last4 }),
				);
			} catch (error) {
				if (!mountedRef.current || generationRef.current !== generation) return;
				const code = vaultErrorCode(error);
				if (code === "card_frozen" || code === "card_already_frozen") {
					setView((current) =>
						current.state === "card_active"
							? {
									...current,
									state: "card_frozen",
									card: { ...current.card, card_status: "frozen" },
								}
							: current,
					);
					setFreezePhase("idle");
					setLiveAnnouncement(
						t("ui.teamBridge.vault.card.frozen_announced", { last4 }),
					);
					return;
				}
				if (code === "card_canceled") {
					setView((current) =>
						current.state === "card_active"
							? {
									...current,
									state: "card_canceled",
									card: { ...current.card, card_status: "canceled" },
								}
							: current,
					);
					setFreezePhase("idle");
					return;
				}
				setFreezePhase("error");
				setLiveAnnouncement(t("ui.teamBridge.vault.card.freeze_failed"));
			}
		},
		[clearConfirmTimer, freezeCard, vaultId, itemId],
	);

	const baseClass =
		"inline-flex max-w-full min-w-0 items-center gap-2 rounded-md border border-control bg-sunken px-2.5 py-1.5 text-start text-body-sm transition-colors duration-fast";
	const interactiveClass =
		"cursor-pointer hover:bg-surface focus-visible:outline-offset-1!";

	if (view.state === "loading") {
		return (
			<output
				aria-live="polite"
				aria-busy="true"
				data-vault-pill="loading"
				data-vault-id={vaultId}
				data-vault-item-id={itemId}
				className={cn(baseClass, "text-ink-muted")}
			>
				<Lock size={15} aria-hidden="true" className="shrink-0 text-ink-dim" />
				<span className="whitespace-normal break-words text-meta text-ink-muted leading-snug">
					{t("ui.teamBridge.vault.pill.loading")}
				</span>
			</output>
		);
	}

	if (
		view.state === "card_active" ||
		view.state === "card_frozen" ||
		view.state === "card_canceled"
	) {
		const { card } = view;
		const cardName = formatPaymentCardDisplayName({
			name: view.name,
			itemId,
			disambiguateUnnamed,
		});
		const maskedLast4 = formatPaymentCardMaskedLast4(card.last4);
		const brandLabel = formatPaymentCardBrand(card.brand);
		const spend = formatPaymentCardSpend(card, locale);
		const allowedSites = cleanOptionalVaultName(card.allowed_sites_label);
		const statusBadgeVariant =
			view.state === "card_active"
				? "accent"
				: view.state === "card_frozen"
					? "warning"
					: "neutral";
		const statusLabel =
			view.state === "card_active"
				? t("ui.teamBridge.vault.card.status_active")
				: view.state === "card_frozen"
					? t("ui.teamBridge.vault.card.status_frozen")
					: t("ui.teamBridge.vault.card.status_canceled");
		const iconToneClass =
			view.state === "card_active"
				? "text-accent"
				: view.state === "card_frozen"
					? "text-ink-muted"
					: "text-ink-dim";

		return (
			// Semantic `role="group"` container with independent sibling `<button>`
			// controls (ZERO nested buttons, D3) and 2-row compact layout preserving
			// `•••• {last4}` (`shrink-0 font-mono`) at narrow widths 280-340px (D9).
			// biome-ignore lint/a11y/useSemanticElements: a Team Bridge virtual-card pill is not a form fieldset; role="group" scopes the card summary and sibling buttons per RFC v2 D3 without form-fieldset semantics.
			<div
				role="group"
				aria-label={t("ui.teamBridge.vault.card.pill_group_label", {
					last4: card.last4,
				})}
				data-vault-pill={view.state}
				data-vault-card-status={card.card_status}
				data-vault-id={vaultId}
				data-vault-item-id={itemId}
				className="inline-flex max-w-full min-w-0 flex-col gap-1.5 rounded-md border border-control bg-sunken px-2.5 py-2 text-start text-body-sm text-ink"
			>
				{/* Row 1: Identity (`name` truncates; `•••• last4` and status never clip) + spend/state readout */}
				<div className="flex min-w-0 flex-col gap-0.5">
					<div className="flex min-w-0 items-center gap-1.5">
						<CreditCard
							size={15}
							aria-hidden="true"
							className={cn("shrink-0", iconToneClass)}
						/>
						<bdi
							title={cardName}
							className={cn(
								"min-w-0 flex-1 truncate font-medium text-body-sm leading-snug",
								view.state === "card_canceled" ? "text-ink-muted" : "text-ink",
							)}
						>
							{cardName}
						</bdi>
						{maskedLast4 && (
							<span
								dir="ltr"
								data-vault-card-last4={card.last4}
								className="shrink-0 font-mono text-meta text-ink tabular-nums"
							>
								{maskedLast4}
							</span>
						)}
						<Badge variant={statusBadgeVariant} data-vault-card-badge="">
							{statusLabel}
						</Badge>
					</div>
					<div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 ps-5 text-meta-sm text-ink-muted leading-snug">
						{brandLabel && <span className="shrink-0">{brandLabel}</span>}
						{view.state === "card_canceled" ? (
							<>
								{brandLabel && <span aria-hidden="true">{"·"}</span>}
								<span className="whitespace-normal break-words">
									{t("ui.teamBridge.vault.card.canceled_hint")}
								</span>
							</>
						) : (
							spend && (
								<>
									{brandLabel && <span aria-hidden="true">{"·"}</span>}
									<span
										data-vault-card-spend=""
										title={
											spend.isEstimatedRemaining
												? t("ui.teamBridge.vault.card.spend_remaining_tooltip")
												: undefined
										}
										className="whitespace-normal break-words font-mono tabular-nums"
									>
										{spend.text}
									</span>
								</>
							)
						)}
					</div>
					{allowedSites && view.state !== "card_canceled" && (
						<span
							title={allowedSites}
							className="block truncate ps-5 text-meta-sm text-ink-dim leading-snug"
						>
							{allowedSites}
						</span>
					)}
				</div>

				{/* Row 2: Sibling controls in safe Tab order (`Open in Console` first, `Freeze card` second, gap >= 8px) */}
				<div className="flex flex-wrap items-center gap-2 pt-0.5">
					<Button
						type="button"
						size="sm"
						variant="secondary"
						data-vault-card-open=""
						aria-label={t(
							view.state === "card_canceled"
								? "ui.teamBridge.vault.card.open_history_aria"
								: "ui.teamBridge.vault.card.open_console_aria",
							{ last4: card.last4 },
						)}
						onClick={() => openExternal(view.href)}
					>
						<span>
							{view.state === "card_canceled"
								? t("ui.teamBridge.vault.card.view_history")
								: t("ui.teamBridge.vault.pill.open_console")}
						</span>
						<ExternalLink
							size={12}
							aria-hidden="true"
							className="text-ink-dim"
						/>
					</Button>

					{view.state === "card_active" &&
						(freezePhase === "confirming" ? (
							<span
								ref={freezeConfirmRef}
								data-vault-card-freeze-confirm-group=""
								onMouseDown={() => {
									pointerInConfirmRef.current = true;
								}}
								onMouseUp={() => {
									pointerInConfirmRef.current = false;
								}}
								onBlur={handleConfirmBlur}
								onKeyDown={handleConfirmKeyDown}
								className="inline-flex flex-wrap items-center gap-2"
							>
								<Button
									type="button"
									size="sm"
									variant="danger"
									data-vault-card-freeze-confirm=""
									aria-label={t(
										"ui.teamBridge.vault.card.confirm_freeze_aria",
										{ last4: card.last4 },
									)}
									onClick={() => void executeFreeze(card.last4)}
								>
									{t("ui.teamBridge.vault.card.confirm_freeze")}
								</Button>
								<Button
									ref={keepActiveRef}
									type="button"
									size="sm"
									variant="secondary"
									data-vault-card-freeze-cancel=""
									aria-label={t("ui.teamBridge.vault.card.keep_active_aria", {
										last4: card.last4,
									})}
									onClick={() => cancelFreezeConfirm(true)}
								>
									{t("ui.teamBridge.vault.card.keep_active")}
								</Button>
							</span>
						) : freezePhase === "freezing" ? (
							<Button
								type="button"
								size="sm"
								variant="danger"
								disabled
								aria-busy="true"
								data-vault-card-freeze="freezing"
								aria-label={t("ui.teamBridge.vault.card.freeze_aria", {
									last4: card.last4,
								})}
							>
								{t("ui.teamBridge.vault.card.freezing")}
							</Button>
						) : (
							<Button
								ref={freezeTriggerRef}
								type="button"
								size="sm"
								variant="secondary"
								data-vault-card-freeze="idle"
								aria-label={t("ui.teamBridge.vault.card.freeze_aria", {
									last4: card.last4,
								})}
								onClick={() => startFreezeConfirm(card.last4)}
							>
								{t("ui.teamBridge.vault.card.freeze")}
							</Button>
						))}
				</div>

				{/* Polite live region for confirm/busy/frozen transitions and inline error recovery */}
				<output
					aria-live="polite"
					data-vault-card-live=""
					className={
						freezePhase === "error"
							? "whitespace-normal break-words text-meta-sm text-danger leading-snug"
							: "sr-only"
					}
				>
					{liveAnnouncement}
				</output>
			</div>
		);
	}

	if (view.state === "available") {
		const itemName = formatVaultItemDisplayName({
			name: view.name,
			itemId,
			disambiguateUnnamed,
		});
		const kindLabel = t("ui.teamBridge.vault.pill.kind", { kind: view.kind });
		const expiryLabel = formatVaultExpiry(view.expiresAt, now());
		return (
			<button
				type="button"
				data-vault-pill="available"
				data-vault-id={vaultId}
				data-vault-item-id={itemId}
				title={t("ui.teamBridge.vault.pill.available_title", {
					name: itemName,
				})}
				onClick={() => openExternal(view.href)}
				className={cn(baseClass, interactiveClass, "text-ink")}
			>
				<KindIcon kind={view.kind} />
				<span className="flex min-w-0 flex-col">
					<bdi className="truncate font-medium text-body-sm text-ink leading-snug">
						{itemName}
					</bdi>
					<span className="whitespace-normal break-words text-meta-sm text-ink-muted leading-snug">
						{kindLabel}
						{" · "}
						{expiryLabel}
					</span>
				</span>
				<ExternalLink
					size={13}
					aria-hidden="true"
					className="ms-1 shrink-0 text-ink-dim"
				/>
			</button>
		);
	}

	if (view.state === "no_access") {
		return (
			<button
				type="button"
				data-vault-pill="no_access"
				data-vault-id={vaultId}
				data-vault-item-id={itemId}
				title={t("ui.teamBridge.vault.pill.open_console")}
				onClick={() => openExternal(view.href)}
				className={cn(baseClass, interactiveClass, "text-ink")}
			>
				<ShieldAlert
					size={15}
					aria-hidden="true"
					className="shrink-0 text-ink-muted"
				/>
				<span className="flex min-w-0 flex-col">
					<span className="whitespace-normal break-words font-medium text-body-sm text-ink leading-snug">
						{t("ui.teamBridge.vault.pill.no_access")}
					</span>
					<span className="whitespace-normal break-words text-meta-sm text-ink-muted leading-snug">
						{t("ui.teamBridge.vault.pill.no_access_hint")}
					</span>
				</span>
				<ExternalLink
					size={13}
					aria-hidden="true"
					className="ms-1 shrink-0 text-ink-dim"
				/>
			</button>
		);
	}

	if (view.state === "expired") {
		const primaryLabel = view.name
			? t("ui.teamBridge.vault.pill.expired", { name: view.name })
			: t("ui.teamBridge.vault.pill.expired_unnamed");
		return (
			<button
				type="button"
				data-vault-pill="expired"
				data-vault-id={vaultId}
				data-vault-item-id={itemId}
				title={t("ui.teamBridge.vault.pill.open_console")}
				onClick={() => openExternal(view.href)}
				className={cn(baseClass, interactiveClass, "text-ink-muted")}
			>
				<ClockAlert
					size={15}
					aria-hidden="true"
					className="shrink-0 text-ink-dim"
				/>
				<span className="flex min-w-0 flex-col">
					<bdi className="whitespace-normal break-words font-medium text-body-sm text-ink-muted leading-snug">
						{primaryLabel}
					</bdi>
					<span className="whitespace-normal break-words text-meta-sm text-ink-dim leading-snug">
						{t("ui.teamBridge.vault.pill.open_console")}
					</span>
				</span>
				<ExternalLink
					size={13}
					aria-hidden="true"
					className="ms-1 shrink-0 text-ink-dim"
				/>
			</button>
		);
	}

	if (view.state === "paused") {
		return (
			<button
				type="button"
				data-vault-pill="paused"
				data-vault-id={vaultId}
				data-vault-item-id={itemId}
				title={t("ui.teamBridge.vault.pill.open_console")}
				onClick={() => openExternal(view.href)}
				className={cn(baseClass, interactiveClass, "text-ink-muted")}
			>
				<CirclePause
					size={15}
					aria-hidden="true"
					className="shrink-0 text-ink-muted"
				/>
				<span className="flex min-w-0 flex-col">
					<span className="whitespace-normal break-words font-medium text-body-sm text-ink leading-snug">
						{t("ui.teamBridge.vault.pill.paused")}
					</span>
					<span className="whitespace-normal break-words text-meta-sm text-ink-muted leading-snug">
						{t("ui.teamBridge.vault.pill.open_console")}
					</span>
				</span>
				<ExternalLink
					size={13}
					aria-hidden="true"
					className="ms-1 shrink-0 text-ink-dim"
				/>
			</button>
		);
	}

	if (view.state === "frozen") {
		return (
			<button
				type="button"
				data-vault-pill="frozen"
				data-vault-id={vaultId}
				data-vault-item-id={itemId}
				title={t("ui.teamBridge.vault.pill.open_console")}
				onClick={() => openExternal(view.href)}
				className={cn(baseClass, interactiveClass, "text-ink-muted")}
			>
				<Snowflake
					size={15}
					aria-hidden="true"
					className="shrink-0 text-ink-muted"
				/>
				<span className="flex min-w-0 flex-col">
					<span className="whitespace-normal break-words font-medium text-body-sm text-ink leading-snug">
						{t("ui.teamBridge.vault.pill.frozen")}
					</span>
					<span className="whitespace-normal break-words text-meta-sm text-ink-muted leading-snug">
						{t("ui.teamBridge.vault.pill.open_console")}
					</span>
				</span>
				<ExternalLink
					size={13}
					aria-hidden="true"
					className="ms-1 shrink-0 text-ink-dim"
				/>
			</button>
		);
	}

	if (view.state === "conversation_vaults_disabled") {
		return (
			<div
				data-vault-pill="conversation_vaults_disabled"
				data-vault-id={vaultId}
				data-vault-item-id={itemId}
				className={cn(baseClass, "text-ink-muted")}
			>
				<Ban size={15} aria-hidden="true" className="shrink-0 text-ink-dim" />
				<span className="whitespace-normal break-words text-meta text-ink-muted leading-snug">
					{t("ui.teamBridge.vault.pill.conversation_disabled")}
				</span>
			</div>
		);
	}

	/* `not_found` (and unknown fallback): non-interactive per VAULT.md §10.2. */
	return (
		<div
			data-vault-pill="not_found"
			data-vault-id={vaultId}
			data-vault-item-id={itemId}
			className={cn(baseClass, "text-ink-muted")}
		>
			<Lock size={15} aria-hidden="true" className="shrink-0 text-ink-dim" />
			<span className="whitespace-normal break-words text-meta text-ink-muted leading-snug">
				{t("ui.teamBridge.vault.pill.not_found")}
			</span>
		</div>
	);
};

/**
 * List of Vault credential pills rendered under a Team Bridge message row.
 * Renders nothing when a message has no `vault_items`, preserving byte-exact
 * markup for ordinary messages. Defensively deduplicates `(vault_id, item_id)`
 * pairs so React keys never collide even if a caller bypasses schema parsing.
 */
export const TeamBridgeVaultPills: FC<{
	items: readonly TeamBridgeVaultItem[];
	accountId?: string;
	fetchStatus?: VaultCredentialPillProps["fetchStatus"];
	freezeCard?: VaultCredentialPillProps["freezeCard"];
	openExternal?: VaultCredentialPillProps["openExternal"];
}> = ({ items, accountId, fetchStatus, freezeCard, openExternal }) => {
	useI18nLocale();
	if (items.length === 0) return null;
	const uniqueItems: TeamBridgeVaultItem[] = [];
	const seen = new Set<string>();
	for (const item of items) {
		const key = `${item.vault_id}:${item.item_id}`;
		if (seen.has(key)) continue;
		seen.add(key);
		uniqueItems.push(item);
	}
	const disambiguateUnnamed = uniqueItems.length > 1;
	return (
		<ul
			aria-label={t("ui.teamBridge.vault.pill.list_label")}
			data-vault-pills=""
			className="mt-1.5 flex flex-wrap gap-2"
		>
			{uniqueItems.map((item) => (
				<li
					key={`${item.vault_id}:${item.item_id}`}
					className="min-w-0 max-w-full"
				>
					<VaultCredentialPill
						vaultId={item.vault_id}
						itemId={item.item_id}
						accountId={accountId}
						disambiguateUnnamed={disambiguateUnnamed}
						fetchStatus={fetchStatus}
						freezeCard={freezeCard}
						openExternal={openExternal}
					/>
				</li>
			))}
		</ul>
	);
};

export type VaultConsoleUrl = typeof RADIENT_VAULT_CONSOLE_URL;
