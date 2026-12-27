/**
 * Pure model over `GET /v1/desktop/location-consent` (`require_desktop`).
 *
 * Tolerates both published response shapes so UI never breaks across Phase A
 * revisions and never renders coordinates or `notice_sha256` (neither is read):
 * - P2 `serve` shape: `{setting, precision, ip_fallback, devices: [...], epoch}`
 * - P4 receipt shape: `{privacy_location_access, privacy_location_precision,
 *   network_approx, consent_epoch, devices: { [device_id]: {...} }}`
 */

const NUMERIC_STAMP_RE = /^\d+(\.\d+)?$/;

export type LocationAccessValue = "ask" | "allow" | "deny";
export type LocationPrecisionValue = "coarse" | "balanced" | "precise";

export type LocationDeviceVM = {
	deviceId: string;
	label: string;
	scopes: string[];
	grantedSurface: string | null;
	grantedAt: string | number | null;
	lastDeniedAt: string | number | null;
	revoked: boolean;
};

export type LocationConsentVM = {
	setting: LocationAccessValue;
	precision: LocationPrecisionValue;
	networkApprox: boolean;
	ipFallback: boolean;
	epoch: number;
	devices: LocationDeviceVM[];
	/** Server-reported `this_device_id` when present, for `This device` badge. */
	thisDeviceId?: string | null;
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function str(value: unknown): string | null {
	return typeof value === "string" && value.trim() ? value : null;
}

function isAccess(value: unknown): value is LocationAccessValue {
	return value === "ask" || value === "allow" || value === "deny";
}

function isPrecision(value: unknown): value is LocationPrecisionValue {
	return value === "coarse" || value === "balanced" || value === "precise";
}

function toStamp(value: unknown): string | number | null {
	if (typeof value === "number" && Number.isFinite(value) && value > 0) {
		// LOP `consent.py` writes `granted_at`/`revoked_at`/`last_denied_at` with
		// `time.time()` (epoch SECONDS). JS `Date` expects ms; `< 1e11` (~5138 in ms)
		// separates epoch seconds (~1.79e9) from epoch ms (~1.79e12).
		return value < 1e11 ? Math.round(value * 1000) : Math.round(value);
	}
	if (typeof value === "string" && value.trim()) {
		const trimmed = value.trim();
		if (NUMERIC_STAMP_RE.test(trimmed)) {
			const num = Number(trimmed);
			if (num > 0) return num < 1e11 ? Math.round(num * 1000) : Math.round(num);
		}
		return trimmed;
	}
	return null;
}

function isRevoked(raw: Record<string, unknown>): boolean {
	if (raw.revoked === true) return true;
	if (raw.revoked === false) return false;
	return toStamp(raw.revoked_at) !== null;
}

function deviceFromRaw(
	fallbackId: string,
	raw: Record<string, unknown>,
): LocationDeviceVM | null {
	const deviceId = str(raw.device_id) ?? str(raw.id) ?? str(fallbackId);
	if (!deviceId) return null;
	const scopes = Array.isArray(raw.scopes)
		? raw.scopes.filter(
				(s): s is string => typeof s === "string" && s.length > 0,
			)
		: [];
	return {
		deviceId,
		label: str(raw.device_label) ?? str(raw.label) ?? deviceId,
		scopes,
		grantedSurface: str(raw.granted_surface),
		grantedAt: toStamp(raw.granted_at),
		lastDeniedAt: toStamp(raw.last_denied_at),
		revoked: isRevoked(raw),
	};
}

export function normalizeLocationConsent(
	rawInput: unknown,
	settingsFallback?: { access?: unknown; precision?: unknown },
): LocationConsentVM {
	const unwrapped =
		isRecord(rawInput) && isRecord(rawInput.result)
			? rawInput.result
			: rawInput;
	const raw = isRecord(unwrapped) ? unwrapped : {};

	const privacyBlock = isRecord(raw.privacy) ? raw.privacy : null;
	const setting: LocationAccessValue =
		privacyBlock && isAccess(privacyBlock.location_access)
			? privacyBlock.location_access
			: isAccess(raw.setting)
				? raw.setting
				: isAccess(raw.privacy_location_access)
					? raw.privacy_location_access
					: isAccess(settingsFallback?.access)
						? settingsFallback.access
						: "ask";
	const precision: LocationPrecisionValue =
		privacyBlock && isPrecision(privacyBlock.location_precision)
			? privacyBlock.location_precision
			: isPrecision(raw.precision)
				? raw.precision
				: isPrecision(raw.privacy_location_precision)
					? raw.privacy_location_precision
					: isPrecision(settingsFallback?.precision)
						? settingsFallback.precision
						: "balanced";

	const devices: LocationDeviceVM[] = [];
	if (Array.isArray(raw.devices)) {
		for (const entry of raw.devices) {
			if (!isRecord(entry)) continue;
			const vm = deviceFromRaw("", entry);
			if (vm) devices.push(vm);
		}
	} else if (isRecord(raw.devices)) {
		for (const [id, entry] of Object.entries(raw.devices)) {
			if (!isRecord(entry)) continue;
			const vm = deviceFromRaw(id, entry);
			if (vm) devices.push(vm);
		}
	} else if (Array.isArray(raw.receipts)) {
		for (const entry of raw.receipts) {
			if (!isRecord(entry)) continue;
			const vm = deviceFromRaw("", entry);
			if (vm) devices.push(vm);
		}
	} else if (isRecord(raw.receipts)) {
		for (const [id, entry] of Object.entries(raw.receipts)) {
			if (!isRecord(entry)) continue;
			const vm = deviceFromRaw(id, entry);
			if (vm) devices.push(vm);
		}
	}

	const privacyFallback =
		privacyBlock && typeof privacyBlock.location_ip_fallback === "boolean"
			? privacyBlock.location_ip_fallback
			: null;
	const networkApprox =
		typeof raw.network_approx === "boolean"
			? raw.network_approx
			: privacyFallback !== null
				? privacyFallback
				: typeof raw.ip_fallback === "boolean"
					? raw.ip_fallback
					: devices.some(
							(d) => !d.revoked && d.scopes.includes("network_approx"),
						);
	const ipFallback =
		typeof raw.ip_fallback === "boolean"
			? raw.ip_fallback
			: privacyFallback !== null
				? privacyFallback
				: networkApprox;
	const epochRaw = raw.consent_epoch ?? raw.epoch;
	const epoch =
		typeof epochRaw === "number" && Number.isFinite(epochRaw) ? epochRaw : 0;

	return {
		setting,
		precision,
		networkApprox,
		ipFallback,
		epoch,
		devices,
		thisDeviceId: str(raw.this_device_id),
	};
}

/** Extracts `privacy.location_*` values from a `GET /v1/settings` listing. */
export function locationSettingsFromList(raw: unknown): {
	access: string | null;
	precision: string | null;
} {
	const body =
		isRecord(raw) && Array.isArray(raw.settings)
			? raw.settings
			: isRecord(raw) &&
					isRecord(raw.result) &&
					Array.isArray(raw.result.settings)
				? raw.result.settings
				: [];
	let access: string | null = null;
	let precision: string | null = null;
	for (const row of body) {
		if (!isRecord(row)) continue;
		const key = str(row.key);
		const val = str(row.value);
		if (key === "privacy.location_access" && val) access = val;
		if (key === "privacy.location_precision" && val) precision = val;
	}
	return { access, precision };
}
