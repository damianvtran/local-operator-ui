/**
 * Pure presentation & error-classification model for Radient Vault pills and
 * the Team Bridge composer Vault share picker (VAULT.md §10.2, C4 Spec §5.2).
 *
 * Kept DOM-free so unit tests can pin every state transition, expiry bucket,
 * refusal code, and deep-link target deterministically.
 */
import {
	RADIENT_VAULT_CONSOLE_URL,
	vaultCardConsoleUrl,
	vaultErrorCode,
	vaultErrorStatus,
	vaultItemConsoleUrl,
} from "@shared/api/local-operator/vault-api";
import { t } from "@shared/i18n";
import {
	type DesktopVaultStatus,
	VAULT_ITEM_ID_RE,
	VAULT_ITEM_KINDS,
	VAULT_PAYMENT_CARD_LAST4_RE,
	type VaultItemKind,
	type VaultItemStatus,
	type VaultPaymentCardMetadata,
} from "../../../../../shared/team-bridge-contract";

export type VaultPillView =
	| {
			state: "loading";
			interactive: false;
			href: null;
	  }
	| {
			state: "available";
			interactive: true;
			href: string;
			name: string | null;
			kind: VaultItemKind;
			expiresAt: string | null;
	  }
	| {
			state: "card_active";
			interactive: true;
			href: string;
			name: string | null;
			expiresAt: string | null;
			card: VaultPaymentCardMetadata;
	  }
	| {
			state: "card_frozen";
			interactive: true;
			href: string;
			name: string | null;
			expiresAt: string | null;
			card: VaultPaymentCardMetadata;
	  }
	| {
			state: "card_canceled";
			interactive: true;
			href: string;
			name: string | null;
			expiresAt: string | null;
			card: VaultPaymentCardMetadata;
	  }
	| {
			state: "no_access";
			interactive: true;
			href: string;
	  }
	| {
			state: "expired";
			interactive: true;
			href: string;
			name: string | null;
	  }
	| {
			state: "paused";
			interactive: true;
			href: string;
	  }
	| {
			state: "frozen";
			interactive: true;
			href: string;
	  }
	| {
			state: "not_found";
			interactive: false;
			href: null;
	  }
	| {
			state: "conversation_vaults_disabled";
			interactive: false;
			href: null;
	  };

export type VaultPickerErrorKind =
	| "signed_out"
	| "no_workspace"
	| "plan_required"
	| "disabled"
	| "frozen"
	| "unavailable";

const KNOWN_KINDS: ReadonlySet<string> = new Set(VAULT_ITEM_KINDS);

/** Normalize an open wire kind string onto the closed 6-kind vocabulary. */
export function normalizeVaultItemKind(
	kind: string | null | undefined,
): VaultItemKind {
	return typeof kind === "string" && KNOWN_KINDS.has(kind)
		? (kind as VaultItemKind)
		: "other";
}

/**
 * Format masked last-4 card digits (`•••• 4242`) for pills, picker rows, and
 * staged chips. Fails closed to `null` if `last4` is not 4 ASCII digits.
 */
export function formatPaymentCardMaskedLast4(
	last4: string | null | undefined,
): string | null {
	if (typeof last4 !== "string" || !VAULT_PAYMENT_CARD_LAST4_RE.test(last4)) {
		return null;
	}
	// i18n: ignore masked PAN last-four display (dots + 4 digits, not prose)
	return `•••• ${last4}`;
}

const CARD_BRAND_DISPLAY: Record<string, string> = {
	// i18n: ignore proper card network brand names
	visa: "Visa",
	// i18n: ignore proper card network brand names
	mastercard: "Mastercard",
	// i18n: ignore proper card network brand names
	amex: "American Express",
	// i18n: ignore proper card network brand names
	discover: "Discover",
};

/** Format a card network brand token (e.g. `visa` -> `Visa`). */
export function formatPaymentCardBrand(
	brand: string | null | undefined,
): string {
	const cleaned = typeof brand === "string" ? brand.trim().toLowerCase() : "";
	if (!cleaned) return "";
	const known = CARD_BRAND_DISPLAY[cleaned];
	if (known) return known;
	return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

/**
 * Format a minor-unit currency amount with explicit ISO-4217 currency code
 * (e.g. `34200, "usd"` -> `"$342.00 USD"`, RFC v2 D2/D9).
 */
export function formatMinorCurrency(
	amountMinor: number,
	currency: string,
	options?: { includeCode?: boolean; locale?: string },
): string {
	const code = currency.trim().toUpperCase();
	const includeCode = options?.includeCode ?? true;
	const locale = options?.locale ?? "en-US";
	try {
		const probe = new Intl.NumberFormat(locale, {
			style: "currency",
			currency: code,
			currencyDisplay: "narrowSymbol",
		});
		const fractionDigits = probe.resolvedOptions().maximumFractionDigits ?? 2;
		const major = amountMinor / 10 ** fractionDigits;
		const formatted = probe.format(major);
		if (!includeCode || formatted.toUpperCase().includes(code)) {
			return formatted;
		}
		// Non-breaking space keeps the formatted currency figure and explicit ISO
		// code together on narrow pills (RFC v2 D5).
		// i18n: ignore formatted currency figure + ISO-4217 code suffix
		return `${formatted}\u00a0${code}`;
	} catch {
		const major = (amountMinor / 100).toFixed(2);
		// i18n: ignore numeric fallback currency figure + ISO-4217 code
		return includeCode ? `${major}\u00a0${code}` : major;
	}
}

export type PaymentCardSpendDisplay = {
	text: string;
	isEstimatedRemaining: boolean;
};

/**
 * Format a virtual card's spend summary with explicit ISO-4217 currency
 * (RFC v2 §3.2.6, §3.4, D9, CP5).
 *
 * Examples (English):
 * - Cumulative with remaining: `$342.00 USD left of $500.00/mo`
 * - Single-use with cap: `Single-use · Up to $49.00 USD`
 * - Per-authorization: `Up to $100.00 USD per transaction`
 */
export function formatPaymentCardSpend(
	card: VaultPaymentCardMetadata,
	locale?: string,
): PaymentCardSpendDisplay | null {
	const limitMinor =
		typeof card.spending_limit_minor === "number" &&
		Number.isFinite(card.spending_limit_minor)
			? card.spending_limit_minor
			: null;
	const remainingMinor =
		typeof card.spending_remaining_minor === "number" &&
		Number.isFinite(card.spending_remaining_minor)
			? card.spending_remaining_minor
			: null;
	const interval =
		typeof card.spending_interval === "string" &&
		card.spending_interval.trim().length > 0
			? card.spending_interval.trim().toLowerCase()
			: null;

	if (card.single_use) {
		if (limitMinor !== null) {
			return {
				text: t("ui.teamBridge.vault.card.spend_single_use_cap", {
					limit: formatMinorCurrency(limitMinor, card.currency, {
						includeCode: true,
						locale,
					}),
				}),
				isEstimatedRemaining: false,
			};
		}
		return {
			text: t("ui.teamBridge.vault.card.spend_single_use"),
			isEstimatedRemaining: false,
		};
	}

	if (interval === "per_authorization") {
		if (limitMinor === null) return null;
		return {
			text: t("ui.teamBridge.vault.card.spend_per_authorization", {
				limit: formatMinorCurrency(limitMinor, card.currency, {
					includeCode: true,
					locale,
				}),
			}),
			isEstimatedRemaining: false,
		};
	}

	const selectInterval =
		interval === "daily" ||
		interval === "weekly" ||
		interval === "monthly" ||
		interval === "all_time"
			? interval
			: "other";

	if (remainingMinor !== null && limitMinor !== null) {
		return {
			text: t("ui.teamBridge.vault.card.spend_remaining", {
				interval: selectInterval,
				remaining: formatMinorCurrency(remainingMinor, card.currency, {
					includeCode: true,
					locale,
				}),
				limit: formatMinorCurrency(limitMinor, card.currency, {
					includeCode: false,
					locale,
				}),
			}),
			isEstimatedRemaining: true,
		};
	}

	if (limitMinor !== null) {
		return {
			text: t("ui.teamBridge.vault.card.spend_limit_only", {
				interval: selectInterval,
				limit: formatMinorCurrency(limitMinor, card.currency, {
					includeCode: true,
					locale,
				}),
			}),
			isEstimatedRemaining: false,
		};
	}

	return null;
}

/** Resolve display name for a virtual payment card, falling back to "Virtual card". */
export function formatPaymentCardDisplayName(args: {
	name?: string | null;
	itemId?: string | null;
	disambiguateUnnamed?: boolean;
	/** When true, `•••• {last4}` is already shown beside the name so `vit_…xxxx` is redundant (D9). */
	hasLast4?: boolean;
}): string {
	const clean = cleanOptionalVaultName(args.name);
	if (clean !== null) return clean;
	const fallback = t("ui.teamBridge.vault.card.fallback_name");
	if (args.disambiguateUnnamed && !args.hasLast4) {
		const shortId = formatVaultShortItemId(args.itemId);
		if (shortId !== null) {
			return `${fallback} · ${shortId}`;
		}
	}
	return fallback;
}

/**
 * Normalize an optional wire item/vault name: trims whitespace and collapses
 * `null`, `undefined`, and blank strings to `null` so unnamed (agent-shared)
 * items consistently route to the localized fallback.
 */
export function cleanOptionalVaultName(
	name: string | null | undefined,
): string | null {
	if (typeof name !== "string") return null;
	const trimmed = name.trim();
	return trimmed.length > 0 ? trimmed : null;
}

/**
 * Format a short non-secret item ID suffix (`vit_…<last4>`) used to
 * disambiguate multiple unnamed vault items without exposing plaintext.
 * Fails closed to `null` if `itemId` does not match the closed `vit_` grammar.
 */
export function formatVaultShortItemId(
	itemId: string | null | undefined,
): string | null {
	if (typeof itemId !== "string" || !VAULT_ITEM_ID_RE.test(itemId)) {
		return null;
	}
	// i18n: ignore opaque non-secret vault item ID prefix and suffix, not prose
	return `vit_…${itemId.slice(-4)}`;
}

/**
 * Resolve the user-facing display name for a vault item across pills, share
 * picker rows, and staged chips.
 *
 * Under Agent Delegate v2.1 §A4.2, agent-shared items seal their name inside
 * the Authority so metadata responses carry `name: null` or omit it. Unnamed
 * items fall back to `ui.teamBridge.vault.pill.fallback_name` and append a
 * short non-secret ID suffix (`vit_…<last4>`) when `disambiguateUnnamed` is
 * set so multiple unnamed items in the same vault remain distinguishable.
 */
export function formatVaultItemDisplayName(args: {
	name?: string | null;
	itemId?: string | null;
	disambiguateUnnamed?: boolean;
}): string {
	const clean = cleanOptionalVaultName(args.name);
	if (clean !== null) return clean;
	const fallback = t("ui.teamBridge.vault.pill.fallback_name");
	if (args.disambiguateUnnamed) {
		const shortId = formatVaultShortItemId(args.itemId);
		if (shortId !== null) {
			return `${fallback} · ${shortId}`;
		}
	}
	return fallback;
}

/**
 * Map a parsed status response onto the closed pill view model (VAULT.md §10.2).
 * Any unfamiliar state maps visibly to `not_found` without retrying.
 */
export function resolveVaultPillStatus(
	vaultId: string,
	itemId: string,
	status: VaultItemStatus,
	nowMs: number = Date.now(),
): VaultPillView {
	const href = vaultItemConsoleUrl(vaultId, itemId);
	const cardHref = vaultCardConsoleUrl(vaultId, itemId);
	switch (status.state) {
		case "available": {
			const name = cleanOptionalVaultName(status.name);
			const kind = normalizeVaultItemKind(status.kind);
			const expiresAt =
				typeof status.expires_at === "string" && status.expires_at.length > 0
					? status.expires_at
					: null;
			const expiredByClock =
				expiresAt !== null &&
				Number.isFinite(Date.parse(expiresAt)) &&
				Date.parse(expiresAt) <= nowMs;
			if (kind === "payment_card") {
				const card = status.payment_card ?? null;
				if (card !== null) {
					const cardStatus = card.card_status.trim().toLowerCase();
					if (cardStatus === "aborted") {
						return { state: "not_found", interactive: false, href: null };
					}
					if (cardStatus === "canceled") {
						return {
							state: "card_canceled",
							interactive: true,
							href: cardHref,
							name,
							expiresAt,
							card,
						};
					}
					if (cardStatus === "frozen") {
						return {
							state: "card_frozen",
							interactive: true,
							href: cardHref,
							name,
							expiresAt,
							card,
						};
					}
					if (expiredByClock) {
						return {
							state: "expired",
							interactive: true,
							href: cardHref,
							name,
						};
					}
					if (cardStatus === "active") {
						return {
							state: "card_active",
							interactive: true,
							href: cardHref,
							name,
							expiresAt,
							card,
						};
					}
					return {
						state: "available",
						interactive: true,
						href: cardHref,
						name,
						kind,
						expiresAt,
					};
				}
				if (expiredByClock) {
					return {
						state: "expired",
						interactive: true,
						href: cardHref,
						name,
					};
				}
				return {
					state: "available",
					interactive: true,
					href: cardHref,
					name,
					kind,
					expiresAt,
				};
			}
			if (expiredByClock) {
				return {
					state: "expired",
					interactive: true,
					href,
					name,
				};
			}
			return {
				state: "available",
				interactive: true,
				href,
				name,
				kind,
				expiresAt,
			};
		}
		case "no_access":
			// Strictly links to `/dashboard/vaults/{vaultId}/items/{itemId}` so
			// card kind remains undisclosed for unauthorized viewers (RFC v2 §3.2.6).
			return { state: "no_access", interactive: true, href };
		case "expired": {
			const name = cleanOptionalVaultName(status.name);
			const kind = normalizeVaultItemKind(status.kind);
			if (kind === "payment_card" && status.payment_card != null) {
				const cardStatus = status.payment_card.card_status.trim().toLowerCase();
				if (cardStatus === "canceled") {
					return {
						state: "card_canceled",
						interactive: true,
						href: cardHref,
						name,
						expiresAt: status.expires_at ?? null,
						card: status.payment_card,
					};
				}
				if (cardStatus === "frozen") {
					return {
						state: "card_frozen",
						interactive: true,
						href: cardHref,
						name,
						expiresAt: status.expires_at ?? null,
						card: status.payment_card,
					};
				}
			}
			return {
				state: "expired",
				interactive: true,
				href: kind === "payment_card" ? cardHref : href,
				name,
			};
		}
		case "paused":
			// Ended trials land on Console's Vaults index (`VaultPausedCard` with
			// "Subscribe to Team"); the item route has no paused verdict and would
			// render "unreachable".
			return {
				state: "paused",
				interactive: true,
				href: RADIENT_VAULT_CONSOLE_URL,
			};
		case "vault_frozen":
		case "frozen":
			// Vault-level frozen state: strictly non-disclosing (never inspects
			// `payment_card`, distinct from per-card `card_frozen`, CP3).
			return { state: "frozen", interactive: true, href };
		case "not_found":
			return { state: "not_found", interactive: false, href: null };
		default:
			/* Unknown states render visibly as `not_found` (VAULT.md §10.2). */
			return { state: "not_found", interactive: false, href: null };
	}
}

/**
 * Map a failed status fetch onto a pill view.
 *
 * `403 conversation_vaults_disabled` gets its own distinct non-interactive
 * state (VAULT.md §10.2); `team_trial_ended` maps to interactive `paused`
 * (trial ended; items are kept until the owner subscribes); `vault_frozen`
 * maps to `frozen`; `vault_no_access` maps to `no_access`; everything else
 * fails closed to `not_found` so no existence signal or raw transport
 * exception leaks into a message row.
 */
export function resolveVaultPillError(
	vaultId: string,
	itemId: string,
	error: unknown,
): VaultPillView {
	const code = vaultErrorCode(error);
	const status = vaultErrorStatus(error);
	if (
		code === "conversation_vaults_disabled" &&
		(status === null || status === 403)
	) {
		return {
			state: "conversation_vaults_disabled",
			interactive: false,
			href: null,
		};
	}
	if (code === "team_trial_ended") {
		return {
			state: "paused",
			interactive: true,
			href: RADIENT_VAULT_CONSOLE_URL,
		};
	}
	if (code === "vault_frozen") {
		return {
			state: "frozen",
			interactive: true,
			href: vaultItemConsoleUrl(vaultId, itemId),
		};
	}
	if (code === "vault_no_access") {
		return {
			state: "no_access",
			interactive: true,
			href: vaultItemConsoleUrl(vaultId, itemId),
		};
	}
	return { state: "not_found", interactive: false, href: null };
}

/**
 * Format an item's expiry label in the active i18n locale.
 * Returns "Does not expire" when `expiresAt` is absent/null.
 */
export function formatVaultExpiry(
	expiresAt: string | null | undefined,
	nowMs: number = Date.now(),
): string {
	if (!expiresAt) return t("ui.teamBridge.vault.pill.does_not_expire");
	const targetMs = Date.parse(expiresAt);
	if (!Number.isFinite(targetMs)) {
		return t("ui.teamBridge.vault.pill.does_not_expire");
	}
	const diffSeconds = Math.max(0, Math.floor((targetMs - nowMs) / 1000));
	if (diffSeconds < 60) {
		return t("ui.teamBridge.vault.pill.expires_under_minute");
	}
	if (diffSeconds < 3600) {
		return t("ui.teamBridge.vault.pill.expires_minutes", {
			count: Math.max(1, Math.round(diffSeconds / 60)),
		});
	}
	if (diffSeconds < 86400) {
		return t("ui.teamBridge.vault.pill.expires_hours", {
			count: Math.max(1, Math.round(diffSeconds / 3600)),
		});
	}
	return t("ui.teamBridge.vault.pill.expires_days", {
		count: Math.max(1, Math.round(diffSeconds / 86400)),
	});
}

const SIGNED_OUT_REFUSAL_CODES: ReadonlySet<string> = new Set([
	"signin_required",
	"bridge_signin_required",
	"not_signed_in",
	"identity_required",
	"not_oauth",
]);

const PLAN_REFUSAL_CODES: ReadonlySet<string> = new Set([
	"plan_required",
	"team_trial_ended",
]);

const DISABLED_REFUSAL_CODES: ReadonlySet<string> = new Set([
	"vault_disabled",
	"vault_not_available",
	"conversation_vaults_disabled",
	"vault_not_anchored",
]);

/**
 * Inspect a `GET /v1/desktop/vault/status?tenant_id=...` payload for `tenantId`
 * and return a distinct refusal notice kind if the organization is frozen,
 * disabled/unanchored, or ineligible for Radient Vault. Returns `null` when
 * manual vault listing should proceed (or when the status array omits the org,
 * letting `listVaults` return the server's authoritative coded refusal).
 */
export function classifyVaultOrgStatus(
	status: DesktopVaultStatus,
	tenantId: string,
): VaultPickerErrorKind | null {
	const org = Array.isArray(status.organizations)
		? (status.organizations.find((row) => row.tenant_id === tenantId) ??
			(status.organizations.length === 1 ? status.organizations[0] : undefined))
		: undefined;
	if (Array.isArray(status.organizations) && !org) {
		return null;
	}
	const tenantState = org?.tenant_state ?? status.tenant_state ?? status.state;
	const eligible = org?.eligible ?? status.eligible;
	const conversationScope =
		org?.conversation_scope ?? status.conversation_scope;
	if (tenantState === "frozen" || status.frozen === true) {
		return "frozen";
	}
	if (tenantState === "disabled" || tenantState === "not_anchored") {
		return "disabled";
	}
	if (
		tenantState === "not_available" ||
		tenantState === "paused" ||
		status.plan_required === true
	) {
		return "plan_required";
	}
	if (tenantState === "enabled" || eligible === true) {
		return null;
	}
	if (eligible === false) {
		return conversationScope === "disabled_not_available_yet"
			? "disabled"
			: "plan_required";
	}
	return null;
}

/**
 * Classify a Vault listing/status error in the composer share picker into
 * distinct, honest refusal reasons (signed-out, plan-ineligible, feature
 * disabled, frozen, or transient error) without collapsing distinct causes.
 */
export function classifyVaultPickerError(error: unknown): VaultPickerErrorKind {
	const code = vaultErrorCode(error);
	const status = vaultErrorStatus(error);
	if (code === "vault_frozen") return "frozen";
	if (
		status === 401 ||
		(code !== undefined && SIGNED_OUT_REFUSAL_CODES.has(code))
	) {
		return "signed_out";
	}
	if (code !== undefined && PLAN_REFUSAL_CODES.has(code)) {
		return "plan_required";
	}
	if (code !== undefined && DISABLED_REFUSAL_CODES.has(code)) {
		return "disabled";
	}
	return "unavailable";
}
