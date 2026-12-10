/**
 * The renderer's metadata-only Radient Vault client (C4 Spec §5.2, RFC v2 §3.5).
 *
 * SECURITY BOUNDARY. Every call goes through `desktopResult` and maps ONLY to
 * the read-only discovery/metadata/status desktop proxy endpoints plus ONE
 * monotone-reducing emergency virtual-card freeze endpoint:
 *   - `GET /v1/desktop/vault/onboarding?expected_account_id={account_id}[&tenant_id={tenant_id}]`
 *   - `GET /v1/desktop/vault/status?tenant_id={tenant_id}`
 *   - `GET /v1/desktop/vault/items/{vault_id}/{item_id}/status`
 *   - `GET /v1/desktop/vault/vaults?tenant_id={tenant_id}`
 *   - `GET /v1/desktop/vault/vaults/{vault_id}/items`
 *   - `POST /v1/desktop/vault/items/{vault_id}/{item_id}/freeze-card`
 *
 * Secret reveal (`POST .../reveal`), card unfreeze/cancel, ephemeral keys, and
 * secret creation (`POST .../items`) are deliberately absent: plaintext
 * credential values and raw PAN/CVC NEVER enter the Electron renderer or main
 * process. Closed Zod schemas strip unknown metadata fields; the discovery
 * receipt instead refuses any unknown field or scope mismatch.
 */
import {
	type DesktopVaultItemList,
	type DesktopVaultList,
	type DesktopVaultStatus,
	VAULT_ID_RE,
	VAULT_ITEM_ID_RE,
	type VaultFreezeCardResult,
	type VaultItemStatus,
	desktopVaultItemListSchema,
	desktopVaultListSchema,
	desktopVaultStatusSchema,
	vaultFreezeCardResultSchema,
	vaultItemStatusSchema,
} from "../../../../../shared/team-bridge-contract";
import {
	type VaultOnboardingResult,
	parseVaultOnboardingResult,
} from "../../../../../shared/vault-onboarding-contract";
import {
	DesktopControlError,
	type DesktopRequestOptions,
	desktopResult,
} from "./desktop-api";

/** Console entry point for managing or adding Radient Vault items externally. */
export const RADIENT_VAULT_CONSOLE_URL =
	"https://console.radienthq.com/dashboard/vaults";

/**
 * Document-isolated Console entry point for virtual payment cards
 * (RFC v2 §2.3, §3.4 — hard navigation boundary from `/dashboard/vaults/**`).
 */
export const RADIENT_VAULT_CARDS_CONSOLE_URL =
	"https://console.radienthq.com/dashboard/vault-cards";

/**
 * Build the Console deep link for one vault, pinned to the Console origin
 * and closed ID grammar so an untrusted string can never craft another URL.
 * Falls back to the top-level vaults index when `vaultId` is absent or invalid.
 */
export function vaultConsoleUrl(vaultId?: string | null): string {
	if (typeof vaultId !== "string" || !VAULT_ID_RE.test(vaultId)) {
		return RADIENT_VAULT_CONSOLE_URL;
	}
	// i18n: ignore Console deep-link URL path, not user-facing prose
	return `${RADIENT_VAULT_CONSOLE_URL}/${vaultId}`;
}

/**
 * Build the Console deep link for one vault item, pinned to the Console origin
 * and closed ID grammars so an untrusted string can never craft another URL.
 */
export function vaultItemConsoleUrl(vaultId: string, itemId: string): string {
	if (!VAULT_ID_RE.test(vaultId) || !VAULT_ITEM_ID_RE.test(itemId)) {
		return RADIENT_VAULT_CONSOLE_URL;
	}
	// i18n: ignore Console deep-link URL path, not user-facing prose
	return `${RADIENT_VAULT_CONSOLE_URL}/${vaultId}/items/${itemId}`;
}

/**
 * Build the Console deep link for one accessible virtual payment card, pinned
 * to the isolated `/dashboard/vault-cards/{vaultId}/{itemId}` origin/path.
 * Never used for `no_access` or `vault_frozen` states so card kind stays undisclosed.
 */
export function vaultCardConsoleUrl(vaultId: string, itemId: string): string {
	if (!VAULT_ID_RE.test(vaultId) || !VAULT_ITEM_ID_RE.test(itemId)) {
		return RADIENT_VAULT_CONSOLE_URL;
	}
	// i18n: ignore Console virtual-card deep-link URL path, not user-facing prose
	return `${RADIENT_VAULT_CARDS_CONSOLE_URL}/${vaultId}/${itemId}`;
}

/**
 * Extract the server's closed refusal code from a `DesktopControlError` (or
 * duck-typed error in tests). Reads `error.code` first, then nested
 * `detail.code` / `detail.error.code` so any hub refusal shape stays typed.
 */
export function vaultErrorCode(error: unknown): string | undefined {
	if (error instanceof DesktopControlError) {
		if (typeof error.code === "string" && error.code.length > 0) {
			return error.code;
		}
		const detail = error.detail as
			| { code?: unknown; error?: { code?: unknown } }
			| undefined;
		if (typeof detail?.code === "string" && detail.code.length > 0) {
			return detail.code;
		}
		if (
			typeof detail?.error?.code === "string" &&
			detail.error.code.length > 0
		) {
			return detail.error.code;
		}
		return undefined;
	}
	if (error && typeof error === "object") {
		const candidate = error as { code?: unknown };
		if (typeof candidate.code === "string" && candidate.code.length > 0) {
			return candidate.code;
		}
	}
	return undefined;
}

/** Extract HTTP status from a `DesktopControlError` (or duck-typed error). */
export function vaultErrorStatus(error: unknown): number | null {
	if (error instanceof DesktopControlError) return error.status;
	if (error && typeof error === "object") {
		const status = (error as { status?: unknown }).status;
		if (typeof status === "number") return status;
	}
	return null;
}

export const DesktopVaultApi = {
	async onboarding(
		accountId: string,
		tenantId?: string,
		options?: DesktopRequestOptions,
	): Promise<VaultOnboardingResult> {
		const answer = await desktopResult<unknown>(
			{
				op: "vault.onboarding.read",
				expected_account_id: accountId,
				...(tenantId === undefined ? {} : { tenant_id: tenantId }),
			},
			options,
		);
		const result = parseVaultOnboardingResult(answer, accountId, tenantId);
		if (!result) throw new Error("vault_onboarding_invalid_receipt");
		return result;
	},

	async status(tenantId: string): Promise<DesktopVaultStatus> {
		const answer = await desktopResult<unknown>({
			op: "vault.status",
			tenant_id: tenantId,
		});
		return desktopVaultStatusSchema.parse(answer);
	},

	async itemStatus(vaultId: string, itemId: string): Promise<VaultItemStatus> {
		const answer = await desktopResult<unknown>({
			op: "vault.item.status",
			vault_id: vaultId,
			item_id: itemId,
		});
		return vaultItemStatusSchema.parse(answer);
	},

	async listVaults(tenantId: string): Promise<DesktopVaultList> {
		const answer = await desktopResult<unknown>({
			op: "vault.vaults.list",
			tenant_id: tenantId,
		});
		return desktopVaultListSchema.parse(answer);
	},

	async listItems(vaultId: string): Promise<DesktopVaultItemList> {
		const answer = await desktopResult<unknown>({
			op: "vault.vault.items",
			vault_id: vaultId,
		});
		return desktopVaultItemListSchema.parse(answer);
	},

	async freezeCard(
		vaultId: string,
		itemId: string,
	): Promise<VaultFreezeCardResult> {
		const answer = await desktopResult<unknown>({
			op: "vault.item.freeze_card",
			vault_id: vaultId,
			item_id: itemId,
		});
		return vaultFreezeCardResultSchema.parse(answer);
	},
};
