import {
	DesktopVaultApi,
	type RADIENT_VAULT_CONSOLE_URL,
	vaultErrorCode,
	vaultErrorStatus,
} from "@shared/api/local-operator/vault-api";
import { Badge } from "@shared/components/ui/badge";
import { Button, type ButtonProps } from "@shared/components/ui/button";
import { Tooltip } from "@shared/components/ui/tooltip";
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
	forwardRef,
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
export const VaultCredentialPill: FC<VaultCredentialPillProps> = (props) => (
	// Effects run after paint. Remount the status and its portalled tooltip as
	// one unit so a new viewer never paints a previous viewer's metadata.
	<ScopedVaultCredentialPill
		key={JSON.stringify([props.accountId, props.vaultId, props.itemId])}
		{...props}
	/>
);

// Radix injects its focus handler into the trigger. Tab can scroll a clipped
// pill into view *after* focus; mounting the tooltip immediately makes Radix
// mistake that scroll for a dismissal. Hand off keyboard focus after the
// browser's scroll step, leaving hover and later scrolls entirely to Radix.
const PillTrigger = forwardRef<HTMLButtonElement, ButtonProps>((props, ref) => {
	const pending = useRef<number | null>(null);
	const cancel = useCallback(() => {
		if (pending.current !== null) cancelAnimationFrame(pending.current);
		pending.current = null;
	}, []);
	useEffect(() => cancel, [cancel]);
	return (
		<Button
			{...props}
			ref={ref}
			onFocus={(event) => {
				cancel();
				const button = event.currentTarget;
				if (!button.matches(":focus-visible")) {
					props.onFocus?.(event);
					return;
				}
				pending.current = requestAnimationFrame(() => {
					pending.current = null;
					if (button.ownerDocument.activeElement === button) {
						props.onFocus?.(event);
					}
				});
			}}
			onBlur={(event) => {
				cancel();
				props.onBlur?.(event);
			}}
			onKeyDown={(event) => {
				if (event.key === "Escape") cancel();
				props.onKeyDown?.(event);
			}}
			onClick={(event) => {
				cancel();
				props.onClick?.(event);
			}}
		/>
	);
});
PillTrigger.displayName = "PillTrigger";

const ScopedVaultCredentialPill: FC<VaultCredentialPillProps> = ({
	vaultId,
	itemId,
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
	const freezeInFlightRef = useRef(false);
	const mountedRef = useRef(true);
	const generationRef = useRef(0);
	const confirmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const focusRafRef = useRef<number | null>(null);
	const pointerReleaseCleanupRef = useRef<(() => void) | null>(null);
	const cardOpenButtonRef = useRef<HTMLButtonElement | null>(null);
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

	const clearFocusRaf = useCallback(() => {
		if (focusRafRef.current !== null) {
			cancelAnimationFrame(focusRafRef.current);
			focusRafRef.current = null;
		}
	}, []);

	const clearPointerReleaseListener = useCallback(() => {
		if (pointerReleaseCleanupRef.current !== null) {
			pointerReleaseCleanupRef.current();
			pointerReleaseCleanupRef.current = null;
		}
	}, []);

	const scheduleFocus = useCallback(
		(targetFn: () => HTMLButtonElement | null | undefined) => {
			clearFocusRaf();
			focusRafRef.current = requestAnimationFrame(() => {
				focusRafRef.current = null;
				if (!mountedRef.current) return;
				targetFn()?.focus();
			});
		},
		[clearFocusRaf],
	);

	const armPointerInsideConfirm = useCallback(() => {
		pointerInConfirmRef.current = true;
		clearPointerReleaseListener();
		if (typeof window === "undefined") return;
		const release = () => {
			pointerInConfirmRef.current = false;
			clearPointerReleaseListener();
		};
		window.addEventListener("pointerup", release, { once: true });
		window.addEventListener("mouseup", release, { once: true });
		window.addEventListener("pointercancel", release, { once: true });
		pointerReleaseCleanupRef.current = () => {
			window.removeEventListener("pointerup", release);
			window.removeEventListener("mouseup", release);
			window.removeEventListener("pointercancel", release);
		};
	}, [clearPointerReleaseListener]);

	const loadStatus = useCallback(async () => {
		if (inFlightRef.current || freezeInFlightRef.current) return;
		inFlightRef.current = true;
		const generation = generationRef.current;
		try {
			const status = await fetchStatus(vaultId, itemId);
			if (!mountedRef.current || generationRef.current !== generation) return;
			const nextView = resolveVaultPillStatus(vaultId, itemId, status, now());
			setView(nextView);
			if (nextView.state !== "card_active") {
				// MAJOR-3 / D2: clear stale freeze errors, confirm timer, and pointer
				// latches whenever a focus refresh moves the pill out of card_active.
				clearConfirmTimer();
				clearPointerReleaseListener();
				pointerInConfirmRef.current = false;
				setFreezePhase("idle");
				setLiveAnnouncement("");
			}
		} catch (error) {
			if (!mountedRef.current || generationRef.current !== generation) return;
			const nextView = resolveVaultPillError(vaultId, itemId, error);
			setView(nextView);
			clearConfirmTimer();
			clearPointerReleaseListener();
			pointerInConfirmRef.current = false;
			setFreezePhase("idle");
			setLiveAnnouncement("");
		} finally {
			if (generationRef.current === generation) {
				inFlightRef.current = false;
			}
		}
	}, [
		vaultId,
		itemId,
		fetchStatus,
		now,
		clearConfirmTimer,
		clearPointerReleaseListener,
	]);

	useEffect(() => {
		mountedRef.current = true;
		generationRef.current += 1;
		inFlightRef.current = false;
		freezeInFlightRef.current = false;
		clearConfirmTimer();
		clearFocusRaf();
		clearPointerReleaseListener();
		pointerInConfirmRef.current = false;
		setFreezePhase("idle");
		setLiveAnnouncement("");
		setView({ state: "loading", interactive: false, href: null });
		void loadStatus();
		return () => {
			mountedRef.current = false;
			generationRef.current += 1;
			inFlightRef.current = false;
			freezeInFlightRef.current = false;
			clearConfirmTimer();
			clearFocusRaf();
			clearPointerReleaseListener();
		};
	}, [
		loadStatus,
		clearConfirmTimer,
		clearFocusRaf,
		clearPointerReleaseListener,
	]);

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
	// `Keep active` (first in DOM order) so forward Tab reaches `Confirm freeze` (D1).
	useEffect(() => {
		if (freezePhase === "confirming") {
			keepActiveRef.current?.focus();
		}
	}, [freezePhase]);

	const cancelFreezeConfirm = useCallback(
		(restoreFocus: boolean) => {
			clearConfirmTimer();
			clearPointerReleaseListener();
			pointerInConfirmRef.current = false;
			setFreezePhase("idle");
			if (restoreFocus) {
				scheduleFocus(() => freezeTriggerRef.current);
			}
		},
		[clearConfirmTimer, clearPointerReleaseListener, scheduleFocus],
	);

	const startFreezeConfirm = useCallback(
		(last4: string) => {
			clearConfirmTimer();
			clearPointerReleaseListener();
			pointerInConfirmRef.current = false;
			setFreezePhase("confirming");
			setLiveAnnouncement(
				t("ui.teamBridge.vault.card.confirm_prompt_announced", { last4 }),
			);
			confirmTimerRef.current = setTimeout(() => {
				confirmTimerRef.current = null;
				if (!mountedRef.current) return;
				const hadFocusInside =
					typeof document !== "undefined" &&
					Boolean(freezeConfirmRef.current?.contains(document.activeElement));
				clearPointerReleaseListener();
				pointerInConfirmRef.current = false;
				setFreezePhase((current) =>
					current === "confirming" ? "idle" : current,
				);
				if (hadFocusInside) {
					scheduleFocus(() => freezeTriggerRef.current);
				}
			}, freezeConfirmTimeoutMs);
		},
		[
			clearConfirmTimer,
			clearPointerReleaseListener,
			freezeConfirmTimeoutMs,
			scheduleFocus,
		],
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
			// MAJOR-1: synchronous double-click guard + fence any in-flight loadStatus.
			if (freezeInFlightRef.current) return;
			freezeInFlightRef.current = true;
			inFlightRef.current = false;
			const generation = ++generationRef.current;
			clearConfirmTimer();
			clearPointerReleaseListener();
			pointerInConfirmRef.current = false;
			setFreezePhase("freezing");
			setLiveAnnouncement(
				t("ui.teamBridge.vault.card.freezing_announced", { last4 }),
			);
			let revalidateAfterRelease = false;
			const focusIsStranded = () =>
				typeof document !== "undefined" &&
				(document.activeElement === null ||
					document.activeElement === document.body);
			try {
				const result = await freezeCard(vaultId, itemId);
				if (!mountedRef.current || generationRef.current !== generation) return;
				// MAJOR-2: respect server-reported card_status (including "canceled").
				const nextCardStatus = (
					result.payment_card?.card_status ??
					result.card_status ??
					"frozen"
				)
					.trim()
					.toLowerCase();
				if (nextCardStatus === "canceled") {
					setView((current) => {
						if (current.state !== "card_active") return current;
						return {
							state: "card_canceled",
							interactive: true,
							href: current.href,
							name: current.name,
							expiresAt: current.expiresAt,
							card: {
								...current.card,
								...(result.payment_card ?? {}),
								card_status: "canceled",
							},
						};
					});
					setFreezePhase("idle");
					setLiveAnnouncement("");
					if (focusIsStranded()) {
						scheduleFocus(() => cardOpenButtonRef.current);
					}
					return;
				}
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
				if (focusIsStranded()) {
					scheduleFocus(() => cardOpenButtonRef.current);
				}
			} catch (error) {
				if (!mountedRef.current || generationRef.current !== generation) return;
				const code = vaultErrorCode(error);
				const httpStatus = vaultErrorStatus(error);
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
					if (focusIsStranded()) {
						scheduleFocus(() => cardOpenButtonRef.current);
					}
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
					setLiveAnnouncement("");
					if (focusIsStranded()) {
						scheduleFocus(() => cardOpenButtonRef.current);
					}
					return;
				}
				// MAJOR-2: non-disclosing/terminal org or access refusals stop
				// disclosing card metadata immediately via resolveVaultPillError.
				if (
					code === "vault_frozen" ||
					code === "vault_no_access" ||
					code === "team_trial_ended" ||
					code === "vault_not_found" ||
					code === "card_not_found" ||
					code === "conversation_vaults_disabled" ||
					httpStatus === 404
				) {
					setView(resolveVaultPillError(vaultId, itemId, error));
					setFreezePhase("idle");
					setLiveAnnouncement("");
					return;
				}
				setFreezePhase("error");
				setLiveAnnouncement(t("ui.teamBridge.vault.card.freeze_failed"));
				if (focusIsStranded()) {
					scheduleFocus(() => freezeTriggerRef.current);
				}
				if (httpStatus === 409) {
					revalidateAfterRelease = true;
				}
			} finally {
				if (generationRef.current === generation) {
					freezeInFlightRef.current = false;
				}
				if (revalidateAfterRelease && mountedRef.current) {
					void loadStatus();
				}
			}
		},
		[
			clearConfirmTimer,
			clearPointerReleaseListener,
			freezeCard,
			vaultId,
			itemId,
			loadStatus,
			scheduleFocus,
		],
	);

	const baseClass =
		"inline-flex min-h-7 max-w-full min-w-0 items-center gap-1.5 py-1 align-middle text-meta text-ink-muted";

	if (view.state === "loading") {
		return (
			<output
				aria-live="polite"
				aria-busy="true"
				data-vault-pill="loading"
				data-vault-id={vaultId}
				data-vault-item-id={itemId}
				className={baseClass}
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
		const maskedLast4 = formatPaymentCardMaskedLast4(card.last4);
		const cardName = formatPaymentCardDisplayName({
			name: view.name,
			itemId,
			disambiguateUnnamed,
			hasLast4: maskedLast4 !== null,
		});
		const brandLabel = formatPaymentCardBrand(card.brand);
		const spend = formatPaymentCardSpend(card, locale);
		const allowedSites = cleanOptionalVaultName(card.allowed_sites_label);
		const statusBadgeVariant =
			view.state === "card_active"
				? "accent"
				: view.state === "card_frozen"
					? "warning"
					: "outline";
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
		const showVisibleFreezeError =
			view.state === "card_active" && freezePhase === "error";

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
						<Badge
							variant={statusBadgeVariant}
							data-vault-card-badge=""
							className={
								view.state === "card_canceled"
									? "bg-surface text-ink-muted"
									: undefined
							}
						>
							{statusLabel}
						</Badge>
					</div>
					{/* Inline text flow prevents orphaned `Visa ·` wraps at 280-320px (D5). */}
					<div className="min-w-0 ps-5 text-meta-sm text-ink-muted leading-snug whitespace-normal break-words">
						{brandLabel && <span>{brandLabel}</span>}
						{view.state === "card_canceled" ? (
							<>
								{brandLabel && <span aria-hidden="true">{" · "}</span>}
								<span>{t("ui.teamBridge.vault.card.canceled_hint")}</span>
							</>
						) : (
							spend && (
								<>
									{brandLabel && <span aria-hidden="true">{" · "}</span>}
									<span
										data-vault-card-spend=""
										title={
											spend.isEstimatedRemaining
												? t("ui.teamBridge.vault.card.spend_remaining_tooltip")
												: undefined
										}
										className="font-mono tabular-nums"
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
							data-vault-card-sites=""
							className="block truncate ps-5 text-meta-sm text-ink-dim leading-snug"
						>
							<bdi dir="ltr">{allowedSites}</bdi>
						</span>
					)}
				</div>

				{/* Row 2: Sibling controls in safe Tab order (`Open in Console` first, `Freeze card` second, gap >= 8px) */}
				<div className="flex flex-wrap items-center gap-2 pt-0.5">
					<Button
						ref={cardOpenButtonRef}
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
								onPointerDown={armPointerInsideConfirm}
								onMouseDown={armPointerInsideConfirm}
								onBlur={handleConfirmBlur}
								onKeyDown={handleConfirmKeyDown}
								className="inline-flex flex-wrap items-center gap-2"
							>
								{/* D1: Safe `Keep active` first (initial focus), destructive `Confirm freeze`
								    second so one forward Tab advances in reading order to confirm. */}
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
						showVisibleFreezeError
							? "whitespace-normal break-words text-meta-sm text-danger leading-snug"
							: "sr-only"
					}
				>
					{liveAnnouncement}
				</output>
			</div>
		);
	}

	if (!view.interactive) {
		const disabled = view.state === "conversation_vaults_disabled";
		const Icon = disabled ? Ban : Lock;
		return (
			<output
				aria-live="polite"
				data-vault-pill={view.state}
				data-vault-id={vaultId}
				data-vault-item-id={itemId}
				className={baseClass}
			>
				<Icon size={14} aria-hidden="true" className="shrink-0" />
				<span className="min-w-0 wrap-anywhere">
					{disabled
						? t("ui.teamBridge.vault.pill.conversation_disabled")
						: t("ui.teamBridge.vault.pill.not_found")}
				</span>
			</output>
		);
	}

	// Only the resolved status supplies display metadata and a pinned Console
	// destination. Neither the message body nor a URL from a response is a link.
	const available = view.state === "available";
	const { label, icon } = (() => {
		switch (view.state) {
			case "available":
				return {
					label: formatVaultItemDisplayName({
						name: view.name,
						itemId,
						disambiguateUnnamed,
					}),
					icon: <KindIcon kind={view.kind} />,
				};
			case "expired":
				return {
					label: view.name
						? t("ui.teamBridge.vault.pill.expired", { name: view.name })
						: t("ui.teamBridge.vault.pill.expired_unnamed"),
					icon: <ClockAlert aria-hidden="true" />,
				};
			case "no_access":
				return {
					label: t("ui.teamBridge.vault.pill.no_access"),
					icon: <ShieldAlert aria-hidden="true" />,
				};
			case "paused":
				return {
					label: t("ui.teamBridge.vault.pill.paused"),
					icon: <CirclePause aria-hidden="true" />,
				};
			case "frozen":
				return {
					label: t("ui.teamBridge.vault.pill.frozen"),
					icon: <Snowflake aria-hidden="true" />,
				};
		}
	})();
	const action =
		view.state === "no_access"
			? t("ui.teamBridge.vault.pill.no_access_hint")
			: t("ui.teamBridge.vault.pill.open_console");
	return (
		<Tooltip
			disableHoverableContent
			align="start"
			collisionPadding={8}
			onOpenChange={(open) => {
				// Re-evaluate elapsed time at disclosure without a timer or another
				// Vault request. A concurrent status refresh always wins.
				if (!open || !available || !view.expiresAt) return;
				const next = resolveVaultPillStatus(
					vaultId,
					itemId,
					{
						state: view.state,
						name: view.name,
						kind: view.kind,
						expires_at: view.expiresAt,
					},
					now(),
				);
				setView((current) => (current === view ? next : current));
			}}
			className="max-w-72 whitespace-normal wrap-anywhere px-3 py-2"
			content={
				<span className="flex flex-col gap-1">
					{available && (
						<>
							<span dir="auto" aria-hidden="true" className="font-medium">
								{label}
							</span>
							<span className="text-ink-muted">
								{t("ui.teamBridge.vault.pill.kind", { kind: view.kind })}
								{" · "}
								{formatVaultExpiry(view.expiresAt, now())}
							</span>
						</>
					)}
					<span aria-hidden={available || undefined}>{action}</span>
				</span>
			}
		>
			<PillTrigger
				type="button"
				size="sm"
				variant="tonal"
				data-vault-pill={view.state}
				data-vault-id={vaultId}
				data-vault-item-id={itemId}
				aria-label={
					available
						? t("ui.teamBridge.vault.pill.available_title", { name: label })
						: undefined
				}
				onClick={() => openExternal(view.href)}
				className="max-w-full min-w-0 cursor-pointer gap-1.5 text-start align-middle"
			>
				{icon}
				{/* Names can elide; a status sentence (especially an expiry) must not. */}
				<bdi
					className={cn(
						"min-w-0",
						available ? "max-w-64 truncate" : "whitespace-normal wrap-anywhere",
					)}
				>
					{label}
				</bdi>
				<ExternalLink aria-hidden="true" className="text-ink-muted" />
			</PillTrigger>
		</Tooltip>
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
			className="mt-1.5 flex min-w-0 flex-wrap items-start gap-1.5"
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
