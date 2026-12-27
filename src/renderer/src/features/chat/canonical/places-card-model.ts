/**
 * Pure view model for the `places` tool's `PlacesCard` (Core Services Phase 1).
 *
 * ONE module owns the wire keys of `places_card` v1 (`IMPLEMENTATION-ADDENDUM-P3`
 * §8 + §14 + pinned LOP #5964 wire contract), so the card never regex-parses model
 * prose and never learns a transcript field name beyond `details`, `images` and
 * `phase`.
 *
 * INVARIANTS ENFORCED HERE, NOT LEFT TO JSX:
 * - Result and route arrays stay in exact Google/wrapper return order (ToS
 *   §3.2.3(g) rank integrity): no sorting, no local re-ranking, no filtering of
 *   low ratings or prices.
 * - `ttsSafe` is ALWAYS `false` (Phase 1 voice rule: never read Google facts or
 *   travel times aloud); no TTS path consumes this model.
 * - `network_approx` origins never display straight-line distance from an IP
 *   centroid; `accuracy_note` renders outside the Google attribution block.
 * - `maps_directions_url` / `maps_uri` pass the Google host allowlist over
 *   `https:` only; fallback URLs are keyless `https://www.google.com/maps/...`.
 * - Cost is server truth (`cost.amount_usd` / `cost_usd`); error cards omit cost
 *   and refreshed stub cards never show a fake `$0`.
 * - Only `options.isRunning === true` yields the live `"pending"` view state.
 *   A settled tool result carrying `state: "pending"` / `status: "location_pending"`
 *   is a terminal `"awaiting_location"` info state (no ticking clock, no Cancel).
 * - Known `details.status` codes map to localized human copy first; model-only
 *   `details.instruction` and imperative model-directed `message` strings are
 *   NEVER rendered to the user.
 */

import { formatNumber, t } from "@shared/i18n";
import {
	type MapsStaticMapRequest,
	mapsStaticMapRequestSchema,
} from "../../../../../shared/desktop-contract";
import type { TranscriptImage, TranscriptRecord } from "./transcript-reducer";

const HTTP_URL_SCHEME_RE = /^https?:\/\//i;
const MARKER_LABEL_RE = /^[A-Z0-9]$/;
const MODEL_DIRECTIVE_RE =
	/\b(Ask the user|Offer to|Tell the user|mention they can)\b/i;
const PRICE_SYMBOL_RE = /^\${1,4}$/;
const DISTANCE_UNIT_PREFIX_RE = /^\s*([0-9]+(?:[.,][0-9]+)?)\s*(km|mi|m)\b/i;

export type { MapsStaticMapRequest };

export const PLACES_TOOL_NAME = "places"; // i18n: ignore tool name, never UI copy
export const GOOGLE_MAPS_BRAND = "Google Maps";
export const WALK_WARNING =
	"Walking routes are in beta and may miss clear sidewalks or pedestrian paths."; // i18n: ignore matches LOP present.py WALK_WARNING verbatim for story/test fixtures

export const PLACE_ID_RE = /^[A-Za-z0-9_:-]{1,128}$/;
export const MAX_REFRESH_PLACE_IDS = 10;

/** Exact P3 §8 phases of `location_progress` plus LOP broker's `capturing` alias. */
export const LOCATION_PROGRESS_PHASES = [
	"waiting_consent",
	"awaiting_os_permission",
	"capturing_gps",
	"capturing",
	"querying_places",
] as const;

export type PlacesCardState =
	| "ready"
	| "pending"
	| "awaiting_location"
	| "empty"
	| "error"
	| "stub";

export type PlaceCardVM = {
	id: string;
	placeId: string;
	name: string | null;
	/** Display title (never a bare `https://` URL when address/hostname is available). */
	displayTitle: string | null;
	shortAddress: string | null;
	address: string | null;
	rating: number | null;
	ratingText: string | null;
	reviewCountText: string | null;
	priceLevel: string | null;
	/** Non-null ONLY when the wire's `open_now` is a boolean. */
	openNow: boolean | null;
	/** Localized duration text (e.g. `10 min`) when travel chip is shown. */
	travelText: string | null;
	/** Localized mode word (e.g. `Walk`) paired with `travelText`. */
	travelModeLabel: string | null;
	/** Unambiguous `"{mode} · {duration}"` travel chip label. */
	travelChipText: string | null;
	/** Pure numeric+unit distance label (`1.35 km`), isolated in JSX for RTL. */
	distanceQuantityText: string | null;
	/** Whether `straight-line` qualifier applies to `distanceQuantityText`. */
	distanceIsStraightLine: boolean;
	/** Straight-line label; never populated on `network_approx` origins. */
	straightLineText: string | null;
	/** Distance/travel summary string (kept for callers/tests reading one string). */
	distanceChipText: string | null;
	phone: string | null;
	websiteUrl: string | null;
	mapsUri: string | null;
	directionsUrl: string | null;
};

export type RouteVM = {
	mode: string;
	modeLabel: string;
	durationHuman: string | null;
	distanceLabel: string | null;
	trafficLabel: string | null;
	staticDurationLabel: string | null;
	mapsDirectionsUrl: string | null;
};

export type LocationProgressVM = {
	phase: string;
	elapsedS: number | null;
	targetLabel: string | null;
	requestId: string | null;
	coalesced: boolean;
};

export type DataProviderVM = { name: string; uri: string | null };

export type PlacesCardView = {
	kind: "places_card";
	state: PlacesCardState;
	action: string;
	status: string | null;
	/** User-facing resolved message (status-keyed localized copy preferred). */
	message: string | null;
	/** True for known refusal/soft statuses rendered as calm notices rather than hard errors. */
	isRefusal: boolean;
	isError: boolean;
	places: PlaceCardVM[];
	routes: RouteVM[];
	failedModes: { mode: string; modeLabel: string }[];
	warnings: string[];
	costText: string | null;
	costBreakdownText: string | null;
	costAmountUsd: number | null;
	costBasis: string | null;
	targetLabel: string | null;
	progress: LocationProgressVM | null;
	progressLabel: string | null;
	progressGuidance: string | null;
	progressElapsedLabel: string | null;
	requestId: string | null;
	accuracyNote: string | null;
	locationOrigin: string | null;
	originKind: string | null;
	networkApprox: boolean;
	dataProviders: DataProviderVM[];
	mapImageDigest: string | null;
	mapImageAttachmentId: string | null;
	mapImageAspectW: number | null;
	mapImageAspectH: number | null;
	hasMapImage: boolean;
	cardStub: boolean;
	placeCount: number;
	placeIds: string[];
	ttsSafe: false;
};

/** Structural subset of a canonical tool row (or snake_case story entry). */
export type PlacesEntryLike = {
	id?: string;
	toolCallId?: string | null;
	toolName?: string;
	tool_name?: string;
	details?: unknown;
	phase?: string;
	output?: unknown;
	isError?: boolean;
	images?: readonly TranscriptImage[];
};

export function isPlacesTool(toolName: unknown): boolean {
	return toolName === PLACES_TOOL_NAME;
}

/**
 * P3 URL allowlist: `https:` scheme only and hostname `google.com` or a true
 * `.google.com` subdomain (`endsWith(".google.com")` refuses `evilgoogle.com`).
 */
export function isAllowedGoogleMapsUrl(value: unknown): value is string {
	if (typeof value !== "string" || !value.trim()) return false;
	try {
		const parsed = new URL(value.trim());
		if (parsed.protocol !== "https:") return false;
		if (parsed.username || parsed.password) return false;
		const host = parsed.hostname.toLowerCase();
		return host === "google.com" || host.endsWith(".google.com");
	} catch {
		return false;
	}
}

/** Plain https check for merchant/provider links (no credentials, dotted host). */
export function isSafeHttpsUrl(value: unknown): value is string {
	if (typeof value !== "string" || !value.trim()) return false;
	try {
		const parsed = new URL(value.trim());
		return (
			parsed.protocol === "https:" &&
			!parsed.username &&
			!parsed.password &&
			parsed.hostname.includes(".")
		);
	} catch {
		return false;
	}
}

/** Explicit travel mode mapping — NEVER `mode.toLowerCase()` (BICYCLE ≠ bicycling). */
export function travelModeQueryParam(mode: unknown): string {
	switch (mode) {
		case "DRIVE":
			return "driving";
		case "WALK":
			return "walking";
		case "BICYCLE":
			return "bicycling";
		case "TRANSIT":
			return "transit";
		default:
			return "driving";
	}
}

/** Keyless Google Maps URLs API Directions fallback (no `key=` parameter ever). */
export function keylessDirectionsUrl(
	placeId: string,
	mode: unknown = "DRIVE",
): string | null {
	if (!placeId || !PLACE_ID_RE.test(placeId)) return null;
	const url = new URL("https://www.google.com/maps/dir/");
	url.searchParams.set("api", "1");
	url.searchParams.set("destination_place_id", placeId);
	url.searchParams.set("travelmode", travelModeQueryParam(mode));
	return url.toString();
}

/** Keyless Google Maps URLs Directions picker fallback when no place id is known. */
export function keylessRouteModeDirectionsUrl(mode: unknown): string {
	const url = new URL("https://www.google.com/maps/dir/");
	url.searchParams.set("api", "1");
	url.searchParams.set("travelmode", travelModeQueryParam(mode));
	return url.toString();
}

/** Keyless Google Maps URLs API place link fallback when `maps_uri` omitted. */
export function keylessPlaceMapsUrl(placeId: string): string | null {
	if (!placeId || !PLACE_ID_RE.test(placeId)) return null;
	const url = new URL("https://www.google.com/maps/search/");
	url.searchParams.set("api", "1");
	url.searchParams.set("query_place_id", placeId);
	return url.toString();
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
	return typeof value === "string" && value.trim() ? value.trim() : null;
}

function finiteNumber(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function positiveDimension(value: unknown): number | null {
	const n = finiteNumber(value);
	return n !== null && n > 0 && n <= 100_000 ? n : null;
}

/** Formats a billed USD amount without binary float tails (`0.037` → `"$0.037"`). */
export function formatUsdAmount(amount: number): string {
	if (!Number.isFinite(amount)) return "$0.00";
	const rounded = Math.round(amount * 1_000_000) / 1_000_000;
	const sign = rounded < 0 ? "-" : "";
	return `${sign}$${Math.abs(rounded)}`;
}

function formatCount(value: number): string {
	return formatNumber(value, { useGrouping: true, maximumFractionDigits: 0 });
}

function formatDecimal(value: number, maxFractionDigits: number): string {
	return formatNumber(
		Math.round(value * 10 ** maxFractionDigits) / 10 ** maxFractionDigits,
		{
			maximumFractionDigits: maxFractionDigits,
		},
	);
}

function modeLabelFor(mode: unknown): string {
	switch (mode) {
		case "DRIVE":
			return t("ui.places.mode.drive");
		case "WALK":
			return t("ui.places.mode.walk");
		case "BICYCLE":
			return t("ui.places.mode.bike");
		case "TRANSIT":
			return t("ui.places.mode.transit");
		default:
			return t("ui.places.mode.unknown");
	}
}

/** Localized short duration from seconds (`45 s`, `10 min`, `1 h 5 min`). */
export function formatDurationSecondsLocalized(seconds: number): string {
	const total = Math.max(0, Math.round(seconds));
	if (total < 60) return t("ui.places.duration_s", { s: String(total) });
	// Round to nearest minute like Google/LOP human durations (402s -> 7 min, not 6).
	const totalMinutes = Math.max(1, Math.round(total / 60));
	const hours = Math.floor(totalMinutes / 60);
	const minutes = totalMinutes % 60;
	if (hours === 0) {
		return t("ui.places.duration_min", { min: String(totalMinutes) });
	}
	if (minutes === 0)
		return t("ui.places.duration_hour", { hours: String(hours) });
	return t("ui.places.duration_hour_min", {
		hours: String(hours),
		min: String(minutes),
	});
}

function shortDurationLabel(seconds: number): string {
	return formatDurationSecondsLocalized(seconds);
}

function normalizePriceLevel(raw: unknown): string | null {
	const value = nonEmptyString(raw);
	if (!value || value === "PRICE_LEVEL_UNSPECIFIED") return null;
	switch (value) {
		case "PRICE_LEVEL_FREE":
			return t("ui.places.price_free");
		case "PRICE_LEVEL_INEXPENSIVE":
			return "$";
		case "PRICE_LEVEL_MODERATE":
			return "$$";
		case "PRICE_LEVEL_EXPENSIVE":
			return "$$$";
		case "PRICE_LEVEL_VERY_EXPENSIVE":
			return "$$$$";
		default:
			break;
	}
	// Pass through already-symbolic `$`..`$$$$` values gracefully; never print a raw
	// `PRICE_LEVEL_*` or other machine enum to the user.
	if (PRICE_SYMBOL_RE.test(value)) return value;
	if (value.startsWith("PRICE_LEVEL_")) return null;
	return value.length <= 16 ? value : null;
}

function distanceQuantityFromRaw(
	raw: Record<string, unknown>,
	distanceLabel: string | null,
): string | null {
	// Prefer the label's own numeric+unit prefix (`0.8 km`) so we don't flip units
	// arbitrarily, then derive from `distance_meters` when only meters exist.
	if (distanceLabel) {
		const match = DISTANCE_UNIT_PREFIX_RE.exec(distanceLabel);
		if (match) {
			const numeric = match[1].replace(",", ".");
			const unit = match[2].toLowerCase();
			if (unit === "km") return t("ui.places.distance_km", { value: numeric });
			if (unit === "mi") return t("ui.places.distance_mi", { value: numeric });
			return t("ui.places.distance_m", { value: numeric });
		}
	}
	const meters = finiteNumber(raw.distance_meters);
	if (meters !== null && meters > 0) {
		if (meters >= 1000) {
			return t("ui.places.distance_km", {
				value: formatDecimal(meters / 1000, 2),
			});
		}
		return t("ui.places.distance_m", {
			value: formatCount(Math.round(meters)),
		});
	}
	return distanceLabel;
}

function normalizePlace(
	raw: unknown,
	index: number,
	networkApprox: boolean,
	isDetailsAction: boolean,
): PlaceCardVM | null {
	if (!isRecord(raw)) return null;
	// Wrapper `places/details` or LOP `place_id`; support both naming styles so
	// stub-refresh wrapper payloads map without a second adapter.
	const placeIdRaw =
		nonEmptyString(raw.place_id) ??
		nonEmptyString(raw.placeId) ??
		nonEmptyString(raw.id);
	const rawPid = placeIdRaw ?? String(index);
	const pid = placeIdRaw ?? "";

	let name = nonEmptyString(raw.name);
	if (!name && isRecord(raw.displayName))
		name = nonEmptyString(raw.displayName.text);
	else if (!name) name = nonEmptyString(raw.displayName);
	const address =
		nonEmptyString(raw.address) ??
		nonEmptyString(raw.formatted_address) ??
		nonEmptyString(raw.formattedAddress);
	const shortAddress =
		nonEmptyString(raw.short_address) ??
		nonEmptyString(raw.shortFormattedAddress) ??
		(address
			? address
					.split(",")
					.map((part) => part.trim())
					.filter(Boolean)
					.slice(0, 2)
					.join(", ") || null
			: null);

	// A listing whose upstream `name` is a bare URL is unreadable as a title and
	// overflows narrow cards: prefer address or hostname instead (D12).
	let displayTitle = name;
	if (displayTitle && HTTP_URL_SCHEME_RE.test(displayTitle)) {
		let host: string | null = null;
		try {
			host = new URL(displayTitle).hostname || null;
		} catch {
			host = null;
		}
		displayTitle = shortAddress ?? address ?? host ?? null;
	}
	if (!displayTitle) displayTitle = shortAddress ?? address ?? null;

	const rating = finiteNumber(raw.rating);
	// Rating + review_count ONLY when rating != null (P3 omission rule).
	const reviewCount =
		rating !== null
			? finiteNumber(
					raw.review_count ?? raw.user_rating_count ?? raw.userRatingCount,
				)
			: null;
	const priceLevel = normalizePriceLevel(raw.price_level ?? raw.priceLevel);
	const openRaw =
		raw.open_now ??
		(isRecord(raw.currentOpeningHours)
			? raw.currentOpeningHours.openNow
			: undefined);
	const openNow = typeof openRaw === "boolean" ? openRaw : null;

	const travel = isRecord(raw.travel) ? raw.travel : null;
	const condition = travel ? nonEmptyString(travel.condition) : null;
	const travelUsable =
		travel !== null &&
		(condition === null || condition === "" || condition === "ROUTE_EXISTS");
	const travelDurationS = travel ? finiteNumber(travel.duration_seconds) : null;
	const travelText =
		travelUsable && travel !== null
			? travelDurationS !== null && travelDurationS >= 0
				? formatDurationSecondsLocalized(travelDurationS)
				: nonEmptyString(travel.duration_human)
			: null;
	const travelModeLabel =
		travelText && travel && nonEmptyString(travel.mode)
			? modeLabelFor(travel.mode)
			: null;
	const travelChipText =
		travelText && travelModeLabel
			? t("ui.places.travel_chip", {
					mode: travelModeLabel,
					duration: travelText,
				})
			: travelText;

	// Never compute or show straight-line distance from an IP centroid, even if
	// an upstream payload accidentally carried one.
	const distanceLabelRaw = networkApprox
		? null
		: nonEmptyString(raw.distance_label);
	const quantity =
		networkApprox || travelText
			? null
			: distanceQuantityFromRaw(raw, distanceLabelRaw);
	const isStraightLine =
		!networkApprox &&
		!travelText &&
		quantity !== null &&
		(Boolean(distanceLabelRaw) || finiteNumber(raw.distance_meters) !== null);
	const straightLineQualifier = t("ui.places.straight_line");
	const straightLineText =
		quantity !== null && isStraightLine
			? `${quantity} · ${straightLineQualifier}`
			: quantity;

	const directionsFromWire = raw.maps_directions_url;
	const directionsUrl = isAllowedGoogleMapsUrl(directionsFromWire)
		? directionsFromWire
		: pid
			? keylessDirectionsUrl(pid, travel?.mode ?? "DRIVE")
			: null;
	const mapsFromWire = raw.maps_uri ?? raw.googleMapsUri;
	const mapsUri = isAllowedGoogleMapsUrl(mapsFromWire)
		? mapsFromWire
		: pid
			? keylessPlaceMapsUrl(pid)
			: null;

	return {
		id: pid || rawPid,
		placeId: pid,
		name,
		displayTitle,
		shortAddress,
		address,
		rating,
		ratingText: rating !== null ? formatDecimal(rating, 1) : null,
		reviewCountText: reviewCount !== null ? formatCount(reviewCount) : null,
		priceLevel,
		openNow,
		travelText,
		travelModeLabel,
		travelChipText,
		distanceQuantityText: quantity,
		distanceIsStraightLine: isStraightLine,
		straightLineText,
		distanceChipText: travelChipText ?? straightLineText,
		phone: isDetailsAction
			? nonEmptyString(raw.phone ?? raw.nationalPhoneNumber)
			: null,
		websiteUrl: isDetailsAction
			? isSafeHttpsUrl(raw.website ?? raw.websiteUri)
				? String(raw.website ?? raw.websiteUri).trim()
				: null
			: null,
		mapsUri,
		directionsUrl,
	};
}

function normalizeRoute(raw: unknown): RouteVM | null {
	if (!isRecord(raw)) return null;
	const km = finiteNumber(raw.distance_km);
	const mi = finiteNumber(raw.distance_mi);
	const meters = finiteNumber(raw.distance_meters);
	let distanceLabel: string | null = null;
	if (km !== null && km > 0) {
		distanceLabel = t("ui.places.distance_km", {
			value: formatDecimal(km, 1),
		});
	} else if (mi !== null && mi > 0) {
		distanceLabel = t("ui.places.distance_mi", {
			value: formatDecimal(mi, 1),
		});
	} else if (meters !== null && meters > 0) {
		distanceLabel = t("ui.places.distance_km", {
			value: formatDecimal(meters / 1000, 2),
		});
	}
	const seconds = finiteNumber(raw.duration_seconds);
	const staticSeconds = finiteNumber(raw.duration_seconds_static);
	const trafficTrue = raw.traffic === true;
	const mode = nonEmptyString(raw.mode) ?? "";
	const mapsUrl = raw.maps_directions_url;
	const destPid = nonEmptyString(raw.destination_place_id);
	return {
		mode,
		modeLabel: modeLabelFor(mode),
		durationHuman:
			seconds !== null && seconds >= 0
				? formatDurationSecondsLocalized(seconds)
				: nonEmptyString(raw.duration_human),
		distanceLabel,
		// Live traffic label and non-traffic static duration stay DISTINCT facts.
		trafficLabel: trafficTrue ? t("ui.places.live_traffic") : null,
		staticDurationLabel:
			staticSeconds !== null && staticSeconds >= 0
				? t("ui.places.non_traffic_duration", {
						duration: shortDurationLabel(staticSeconds),
					})
				: null,
		mapsDirectionsUrl: isAllowedGoogleMapsUrl(mapsUrl)
			? mapsUrl
			: destPid && PLACE_ID_RE.test(destPid)
				? keylessDirectionsUrl(destPid, mode || "DRIVE")
				: keylessRouteModeDirectionsUrl(mode || "DRIVE"),
	};
}

/** Canonical `location_progress` first, `partial.location_progress` defensive fallback. */
export function locationProgressFrom(
	details: Record<string, unknown> | null | undefined,
	entryPartial?: unknown,
): LocationProgressVM | null {
	const fromDetails = isRecord(details?.location_progress)
		? details.location_progress
		: null;
	const nestedPartial =
		isRecord(details?.partial) && isRecord(details.partial.location_progress)
			? details.partial.location_progress
			: null;
	const entryPartialRecord = isRecord(entryPartial) ? entryPartial : null;
	const fromEntry =
		entryPartialRecord && isRecord(entryPartialRecord.location_progress)
			? entryPartialRecord.location_progress
			: entryPartialRecord &&
					isRecord(entryPartialRecord.details) &&
					isRecord(entryPartialRecord.details.location_progress)
				? entryPartialRecord.details.location_progress
				: null;
	const raw = fromDetails ?? nestedPartial ?? fromEntry;
	if (!raw) return null;
	return {
		phase: nonEmptyString(raw.phase) ?? "capturing_gps",
		elapsedS: finiteNumber(raw.elapsed_s),
		targetLabel: nonEmptyString(raw.target_label),
		requestId: nonEmptyString(raw.request_id),
		coalesced: raw.coalesced === true,
	};
}

function progressLabelFor(
	progress: LocationProgressVM | null,
	fallbackTarget: string | null,
): string | null {
	if (!progress && !fallbackTarget) return null;
	const target =
		progress?.targetLabel ||
		fallbackTarget ||
		t("ui.places.pending_default_target");
	switch (progress?.phase) {
		case "waiting_consent":
			return t("ui.places.pending_waiting_consent");
		case "awaiting_os_permission":
			return t("ui.places.pending_awaiting_os", { target });
		case "capturing":
		case "capturing_gps":
			return t("ui.places.pending_capturing_gps", { target });
		case "querying_places":
			return t("ui.places.pending_querying_places", { target });
		default:
			return t("ui.places.pending_awaiting_os", { target });
	}
}

function progressGuidanceFor(
	progress: LocationProgressVM | null,
	fallbackTarget: string | null,
): string | null {
	const phase = progress?.phase ?? (fallbackTarget ? null : "waiting_consent");
	const target =
		progress?.targetLabel ||
		fallbackTarget ||
		t("ui.places.pending_default_target");
	switch (phase) {
		case "waiting_consent":
			return t("ui.places.pending_guidance_consent");
		case "awaiting_os_permission":
			return t("ui.places.pending_guidance_os", { target });
		default:
			return null;
	}
}

const STATUS_COPY_KEYS = {
	location_declined: "ui.places.status.location_declined",
	permission_denied: "ui.places.status.permission_denied",
	os_permission_denied: "ui.places.status.permission_denied",
	device_capability_unavailable:
		"ui.places.status.device_capability_unavailable",
	location_unavailable: "ui.places.status.location_unavailable",
	network_area_unavailable: "ui.places.status.network_area_unavailable",
	insufficient_credit: "ui.places.status.insufficient_credit",
	rate_limited: "ui.places.status.rate_limited",
	invalid_input: "ui.places.status.invalid_input",
	maps_oauth_scope_required: "ui.places.status.maps_oauth_scope_required",
	location_expired: "ui.places.status.location_expired",
	upstream_error: "ui.places.status.upstream_error",
} as const;

type KnownStatus = keyof typeof STATUS_COPY_KEYS;

function knownStatusKey(status: string | null): string | null {
	if (!status) return null;
	return STATUS_COPY_KEYS[status as KnownStatus] ?? null;
}

function isRefusalStatus(status: string | null): boolean {
	return (
		status === "location_declined" ||
		status === "permission_denied" ||
		status === "os_permission_denied" ||
		status === "device_capability_unavailable" ||
		status === "location_unavailable" ||
		status === "network_area_unavailable" ||
		status === "rate_limited" ||
		status === "maps_oauth_scope_required" ||
		status === "location_expired"
	);
}

/** True when a string contains model-facing directives rather than user copy. */
export function looksLikeModelInstruction(text: string): boolean {
	return MODEL_DIRECTIVE_RE.test(text);
}

function safeFallbackMessage(
	message: string | null,
	outputText?: string | null,
): string {
	for (const candidate of [message, outputText ?? null]) {
		if (
			candidate &&
			candidate.length < 200 &&
			!looksLikeModelInstruction(candidate) &&
			!HTTP_URL_SCHEME_RE.test(candidate)
		) {
			return candidate;
		}
	}
	return t("ui.places.error_fallback");
}

/** Normalizes `data_providers` without dropping mandatory providers lacking `uri`. */
export function normalizeDataProviders(raw: unknown): DataProviderVM[] {
	const list = Array.isArray(raw) ? raw : [];
	const out: DataProviderVM[] = [];
	const seen = new Set<string>();
	for (const entry of list) {
		if (!isRecord(entry)) continue;
		const name = nonEmptyString(entry.name) ?? nonEmptyString(entry.provider);
		if (!name) continue;
		const rawUri = entry.uri;
		const uri =
			typeof rawUri === "string" &&
			(isAllowedGoogleMapsUrl(rawUri) || isSafeHttpsUrl(rawUri))
				? rawUri.trim()
				: null;
		const key = `${name}|${uri ?? ""}`;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push({ name, uri });
	}
	return out;
}

/**
 * Builds the card view from a `places` `details` object (pure; called on each
 * render so `t()` tracks the active locale). `refreshed` merges local stub
 * refresh results without mutating the transcript's `details`.
 */
export function placesCardViewFromDetails(
	detailsInput: unknown,
	options?: {
		isRunning?: boolean;
		isError?: boolean;
		outputText?: string | null;
		entryPartial?: unknown;
		hasAttachedImages?: boolean;
	},
): PlacesCardView {
	const details: Record<string, unknown> = isRecord(detailsInput)
		? detailsInput
		: {};
	const isRunning = options?.isRunning === true;
	const action = nonEmptyString(details.action) ?? "nearby";
	const status = nonEmptyString(details.status);
	const rawMessage = nonEmptyString(details.message);
	const isErrorFlag =
		options?.isError === true ||
		details.is_error === true ||
		details.state === "error";

	const originKindRaw = nonEmptyString(details.origin_kind);
	const locationOrigin = nonEmptyString(details.location_origin);
	const originKind =
		originKindRaw ??
		(locationOrigin === "approximate_network"
			? "network_approx"
			: originKindRaw);
	const networkApprox =
		originKind === "network_approx" || locationOrigin === "approximate_network";

	const progress = locationProgressFrom(details, options?.entryPartial);
	const targetLabel =
		nonEmptyString(details.target_label) ?? progress?.targetLabel ?? null;
	const requestId =
		nonEmptyString(details.request_id) ?? progress?.requestId ?? null;

	const rawPlaces = Array.isArray(details.results) ? details.results : [];
	const places = rawPlaces
		.map((row, index) =>
			normalizePlace(row, index, networkApprox, action === "details"),
		)
		.filter((row): row is PlaceCardVM => row !== null);
	const rawRoutes = Array.isArray(details.routes)
		? details.routes
		: Array.isArray(details.results) && action === "route"
			? details.results
			: [];
	const routes = rawRoutes
		.map(normalizeRoute)
		.filter((row): row is RouteVM => row !== null);
	const failedModes: { mode: string; modeLabel: string }[] = [];
	if (Array.isArray(details.modes_failed)) {
		for (const item of details.modes_failed) {
			if (!isRecord(item)) continue;
			const mode = nonEmptyString(item.mode);
			if (mode && !failedModes.some((m) => m.mode === mode)) {
				failedModes.push({ mode, modeLabel: modeLabelFor(mode) });
			}
		}
	}

	const warnings = Array.isArray(details.warnings)
		? details.warnings.filter(
				(w): w is string => typeof w === "string" && w.trim().length > 0,
			)
		: [];

	// Bound paid Details fan-out at LOP's own ceiling of 10 syntactically valid ids.
	const placeIds = Array.isArray(details.place_ids)
		? details.place_ids
				.filter(
					(p): p is string => typeof p === "string" && PLACE_ID_RE.test(p),
				)
				.slice(0, MAX_REFRESH_PLACE_IDS)
		: [];
	const cardStub = details.card_stub === true || details.state === "stub";

	const stateRaw = details.state;
	const statusKey = knownStatusKey(status);
	let state: PlacesCardState;
	if (cardStub) state = "stub";
	else if (isRunning) {
		if (
			(stateRaw === "error" || isErrorFlag) &&
			status !== "location_pending"
		) {
			state = "error";
		} else {
			state = "pending";
		}
	} else if (status === "location_pending" || stateRaw === "pending") {
		// A finished tool result's `details.state === "pending"` is terminal, never
		// a live ticking capture — broker inline wait timed out or permission pending.
		state = "awaiting_location";
	} else if (stateRaw === "ready") {
		state = "ready";
	} else if (
		stateRaw === "error" ||
		stateRaw === "declined" ||
		isErrorFlag ||
		(statusKey !== null && status !== "ok")
	) {
		state = "error";
	} else if (stateRaw === "empty") {
		state = "empty";
	} else if (places.length > 0 || routes.length > 0) {
		state = "ready";
	} else {
		state = "empty";
	}

	const isRefusal = isRefusalStatus(status) && options?.isError !== true;
	const costObj = isRecord(details.cost) ? details.cost : null;
	const hideCost =
		state === "error" ||
		state === "pending" ||
		state === "awaiting_location" ||
		isRefusal;
	const costAmountUsd = hideCost
		? null
		: (finiteNumber(costObj?.amount_usd) ?? finiteNumber(details.cost_usd));
	const costBasis = hideCost
		? null
		: costObj
			? nonEmptyString(costObj.basis)
			: null;
	const costText =
		costAmountUsd !== null
			? t("ui.places.cost_line", { amount: formatUsdAmount(costAmountUsd) })
			: null;
	const items = costObj && Array.isArray(costObj.items) ? costObj.items : [];
	const itemAmounts = items
		.map((item) => (isRecord(item) ? finiteNumber(item.amount_usd) : null))
		.filter((v): v is number => v !== null);
	const costBreakdownText =
		!hideCost && itemAmounts.length > 1
			? t("ui.places.cost_breakdown_label", {
					items: itemAmounts.map(formatUsdAmount).join(" + "),
				})
			: null;

	const dataProviders = normalizeDataProviders(details.data_providers);

	const mapImage = isRecord(details.map_image) ? details.map_image : null;
	const mapImageDigest = mapImage ? nonEmptyString(mapImage.digest) : null;
	const mapImageAttachmentId = mapImage
		? nonEmptyString(mapImage.attachment_id)
		: null;
	const mapImageAspectW = mapImage
		? positiveDimension(mapImage.aspect_w)
		: null;
	const mapImageAspectH = mapImage
		? positiveDimension(mapImage.aspect_h)
		: null;
	const hasMapImage = Boolean(mapImage || options?.hasAttachedImages);

	// LOP `present.py` emits `accuracy_note` as a fixed server-authored network
	// approximation constant; fall back to localized copy if omitted on wire.
	const accuracyNote =
		nonEmptyString(details.accuracy_note) ??
		(networkApprox ? t("ui.places.network_approx_note") : null);

	let resolvedMessage: string | null = rawMessage;
	if (state === "awaiting_location") {
		resolvedMessage = t("ui.places.location_pending_settled_body");
	} else if (state === "error") {
		resolvedMessage = statusKey
			? t(statusKey as Parameters<typeof t>[0])
			: safeFallbackMessage(rawMessage, options?.outputText);
	}

	return {
		kind: "places_card",
		state,
		action,
		status,
		message: resolvedMessage,
		isRefusal,
		isError:
			state === "error" &&
			!isRefusal &&
			(isErrorFlag || statusKey !== null || stateRaw === "error"),
		places,
		routes,
		failedModes,
		warnings,
		costText,
		costBreakdownText,
		costAmountUsd,
		costBasis,
		targetLabel,
		progress: state === "pending" ? progress : null,
		progressLabel:
			state === "pending" ? progressLabelFor(progress, targetLabel) : null,
		progressGuidance:
			state === "pending" ? progressGuidanceFor(progress, targetLabel) : null,
		progressElapsedLabel:
			state === "pending" &&
			progress?.elapsedS !== null &&
			progress?.elapsedS !== undefined
				? t("ui.places.elapsed_duration", {
						duration: formatDurationSecondsLocalized(progress.elapsedS),
					})
				: null,
		requestId,
		accuracyNote:
			state === "pending" ||
			state === "awaiting_location" ||
			state === "error" ||
			state === "stub"
				? null
				: accuracyNote,
		locationOrigin,
		originKind,
		networkApprox,
		dataProviders,
		mapImageDigest,
		mapImageAttachmentId,
		mapImageAspectW,
		mapImageAspectH,
		hasMapImage,
		cardStub,
		placeCount:
			placeIds.length > 0 && state === "stub" ? placeIds.length : places.length,
		placeIds,
		ttsSafe: false,
	};
}

export function placesCardModel(
	entry: PlacesEntryLike | Extract<TranscriptRecord, { kind: "tool" }>,
): PlacesCardView {
	const isRunning = entry.phase !== undefined && entry.phase !== "done";
	const outputText =
		typeof entry.output === "string"
			? entry.output
			: Array.isArray(entry.output)
				? entry.output
						.map((part) =>
							isRecord(part) && typeof part.text === "string" ? part.text : "",
						)
						.filter(Boolean)
						.join("\n") || null
				: null;
	return placesCardViewFromDetails(entry.details, {
		isRunning,
		isError: entry.isError === true,
		outputText,
		entryPartial: (entry as { partial?: unknown }).partial,
		hasAttachedImages:
			Array.isArray(entry.images) &&
			entry.images.some((img) => img?.mimeType?.startsWith("image/")),
	});
}

/** Estimate for refreshing one `pro` place via wrapper Details Pro SKU ($0.017). */
export const PRO_REFRESH_ESTIMATE_USD = 0.017;

/**
 * Normalizes one wrapper/serve `places/details` response into partial
 * `places_card` fields so refreshed stub results merge in `place_ids` order
 * and carry real billed `cost.amount_usd` (never a fake `$0`).
 */
export function normalizeDetailsRefreshItem(
	raw: unknown,
	expectedPlaceId: string,
): {
	place: Record<string, unknown>;
	costAmountUsd: number | null;
	dataProviders: DataProviderVM[];
} | null {
	if (!isRecord(raw)) return null;
	const body = isRecord(raw.result) && raw.result !== null ? raw.result : raw;
	const nestedDetails =
		isRecord(body.details) && body.details.kind === "places_card"
			? body.details
			: null;
	const source: Record<string, unknown> = nestedDetails ?? body;
	if (source.kind === "places_card" && Array.isArray(source.results)) {
		const costObj = isRecord(source.cost) ? source.cost : null;
		const costAmountUsd =
			finiteNumber(costObj?.amount_usd) ?? finiteNumber(source.cost_usd);
		const first = (source.results as unknown[]).find(isRecord);
		return {
			place: isRecord(first) ? first : {},
			costAmountUsd,
			dataProviders: normalizeDataProviders(source.data_providers),
		};
	}

	const resultsArr = Array.isArray(source.results)
		? source.results
		: Array.isArray(source.places)
			? source.places
			: isRecord(source.place)
				? [source.place]
				: null;
	let placeRaw: unknown = null;
	if (resultsArr && resultsArr.length > 0) {
		placeRaw =
			resultsArr.find(
				(r) =>
					isRecord(r) &&
					(r.place_id === expectedPlaceId || r.id === expectedPlaceId),
			) ?? resultsArr[0];
	} else if (nonEmptyString(source.place_id) || nonEmptyString(source.id)) {
		placeRaw = source;
	}
	if (!placeRaw || !isRecord(placeRaw)) return null;

	const costObj = isRecord(source.cost) ? source.cost : null;
	// If `placeRaw === source`, cost lives on source and must not be treated as a place key.
	const costAmountUsd =
		finiteNumber(costObj?.amount_usd) ?? finiteNumber(source.cost_usd);

	return {
		place: placeRaw,
		costAmountUsd,
		dataProviders: normalizeDataProviders(source.data_providers),
	};
}

function inLatRange(n: number | null): n is number {
	return n !== null && n >= -90 && n <= 90;
}

function inLngRange(n: number | null): n is number {
	return n !== null && n >= -180 && n <= 180;
}

function normalizeStaticWaypoint(
	raw: unknown,
): NonNullable<MapsStaticMapRequest["route"]>["origin"] | null {
	if (!isRecord(raw)) return null;
	const lat = finiteNumber(raw.lat);
	const lng = finiteNumber(raw.lng);
	if (inLatRange(lat) && inLngRange(lng)) return { lat, lng };
	const placeId = nonEmptyString(raw.place_id);
	if (placeId && PLACE_ID_RE.test(placeId)) return { place_id: placeId };
	const address = nonEmptyString(raw.address);
	if (address && address.length <= 256) return { address };
	return null;
}

function normalizeStaticRoute(
	raw: unknown,
): MapsStaticMapRequest["route"] | null {
	if (!isRecord(raw)) return null;
	const origin = normalizeStaticWaypoint(raw.origin);
	const destination = normalizeStaticWaypoint(raw.destination);
	if (!origin || !destination) return null;
	const mode = raw.travel_mode;
	const travelMode =
		mode === "DRIVE" ||
		mode === "WALK" ||
		mode === "BICYCLE" ||
		mode === "TRANSIT"
			? mode
			: undefined;
	return {
		origin,
		destination,
		...(travelMode ? { travel_mode: travelMode } : {}),
	};
}

/**
 * Builds closed `POST /v1/desktop/maps/staticmap` body only when geometry is
 * known. Supplies fallback `zoom: 14` when `center` is present without a valid
 * zoom (Go rejects `center` without `zoom` with HTTP 400), caps markers at 8,
 * picks only closed schema keys, and returns `null` when no marker/route/center
 * geometry exists so the card never offers a Refresh-map button that must fail.
 */
export function buildStaticMapBody(
	details: unknown,
): MapsStaticMapRequest | null {
	if (!isRecord(details) || !isRecord(details.map_image)) return null;
	const mi = details.map_image;
	const cLat = isRecord(mi.center) ? finiteNumber(mi.center.lat) : null;
	const cLng = isRecord(mi.center) ? finiteNumber(mi.center.lng) : null;
	const center =
		inLatRange(cLat) && inLngRange(cLng) ? { lat: cLat, lng: cLng } : null;
	const markers: NonNullable<MapsStaticMapRequest["markers"]> = [];
	if (Array.isArray(mi.markers)) {
		for (const m of mi.markers) {
			if (markers.length >= 8) break;
			if (!isRecord(m)) continue;
			const lat = finiteNumber(m.lat);
			const lng = finiteNumber(m.lng);
			if (!inLatRange(lat) || !inLngRange(lng)) continue;
			const color = nonEmptyString(m.color);
			const label = nonEmptyString(m.label);
			markers.push({
				lat,
				lng,
				...(color ? { color: color.slice(0, 16) } : {}),
				...(label && MARKER_LABEL_RE.test(label) ? { label } : {}),
			});
		}
	}
	const route = normalizeStaticRoute(mi.route);
	if (!center && markers.length === 0 && !route) return null;

	const rawZoom = center ? finiteNumber(mi.zoom) : null;
	const zoom =
		center && rawZoom !== null
			? Math.min(20, Math.max(1, Math.round(rawZoom)))
			: center
				? 14
				: undefined;

	const body: MapsStaticMapRequest = {
		size: "card",
		...(center ? { center } : {}),
		...(markers.length > 0 ? { markers } : {}),
		...(route ? { route } : {}),
		...(zoom !== undefined ? { zoom } : {}),
	};
	// Defense-in-depth: a body that cannot pass our own bridge schema is never emitted.
	return mapsStaticMapRequestSchema.safeParse(body).success ? body : null;
}

/** Exported for pure helper tests and component previews. */
export function progressPhaseLabelForTest(
	phase: string,
	targetLabel: string,
): string {
	return (
		progressLabelFor(
			{ phase, elapsedS: null, targetLabel, requestId: null, coalesced: false },
			targetLabel,
		) ?? ""
	);
}
