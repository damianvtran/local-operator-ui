import {
	DesktopVaultApi,
	type RADIENT_VAULT_CONSOLE_URL,
} from "@shared/api/local-operator/vault-api";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { openConsolePage } from "@shared/utils/radient-account-copy";
import {
	Ban,
	CirclePause,
	ClockAlert,
	ExternalLink,
	FileText,
	KeyRound,
	Lock,
	ShieldAlert,
	Snowflake,
} from "lucide-react";
import { type FC, useCallback, useEffect, useRef, useState } from "react";
import type {
	TeamBridgeVaultItem,
	VaultItemKind,
	VaultItemStatus,
} from "../../../../../shared/team-bridge-contract";
import {
	type VaultPillView,
	formatVaultExpiry,
	formatVaultItemDisplayName,
	resolveVaultPillError,
	resolveVaultPillStatus,
} from "./vault-pill-model";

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
	/** Injectable external opener for tests/stories; defaults to `openConsolePage`. */
	openExternal?: (url: string) => void;
	/** Injectable clock for deterministic expiry rendering in tests/stories. */
	now?: () => number;
};

function KindIcon({ kind }: { kind: VaultItemKind }) {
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
	openExternal = openConsolePage,
	now = Date.now,
}) => {
	useI18nLocale();
	const [view, setView] = useState<VaultPillView>({
		state: "loading",
		interactive: false,
		href: null,
	});
	const inFlightRef = useRef(false);
	const mountedRef = useRef(true);
	const generationRef = useRef(0);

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
		setView({ state: "loading", interactive: false, href: null });
		void loadStatus();
		return () => {
			mountedRef.current = false;
			generationRef.current += 1;
			inFlightRef.current = false;
		};
	}, [accountId, loadStatus]);

	// Refresh on window focus only (VAULT.md §10.2 — explicitly no polling timer).
	useEffect(() => {
		if (typeof window === "undefined") return;
		const onFocus = () => {
			void loadStatus();
		};
		window.addEventListener("focus", onFocus);
		return () => window.removeEventListener("focus", onFocus);
	}, [loadStatus]);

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
	openExternal?: VaultCredentialPillProps["openExternal"];
}> = ({ items, accountId, fetchStatus, openExternal }) => {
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
						openExternal={openExternal}
					/>
				</li>
			))}
		</ul>
	);
};

export type VaultConsoleUrl = typeof RADIENT_VAULT_CONSOLE_URL;
