/**
 * Pure view model for the `places` tool's `PlacesCard` (Core Services Phase 1).
 *
 * ONE module owns the wire keys of `places_card` v1 (`IMPLEMENTATION-ADDENDUM-P3`
 * §8 + §14), so the card never regex-parses model prose and never learns a
 * transcript field name beyond `details`, `images`, `phase` and `output`.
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
 */

import { t } from "@shared/i18n";
import type { TranscriptImage, TranscriptRecord } from "./transcript-reducer";

export const PLACES_TOOL_NAME = "places"; // i18n: ignore tool name, never UI copy
export const GOOGLE_MAPS_BRAND = "Google Maps";
export const WALK_WARNING =
	"Walking routes are in beta and might sometimes be missing clear sidewalks or pedestrian paths."; // i18n: ignore server-canonical Google warning, rendered verbatim

/** Exact P3 §8 phases of `location_progress` on `AgentToolUpdate`. */
export const LOCATION_PROGRESS_PHASES = [
	"waiting_consent",
	"awaiting_os_permission",
	"capturing_gps",
	"querying_places",
] as const;

export type PlacesCardState = "ready" | "pending" | "empty" | "error" | "stub";

export type PlaceCardVM = {
	id: string;
	placeId: string;
	name: string | null;
	shortAddress: string | null;
	address: string | null;
	rating: number | null;
	ratingText: string | null;
	reviewCountText: string | null;
	priceLevel: string | null;
	/** Non-null ONLY when the wire's `open_now` is a boolean. */
	openNow: boolean | null;
	/** `travel.duration_human` verbatim when a travel chip is shown. */
	travelText: string | null;
	/** Straight-line label; never populated on `network_approx` origins. */
	straightLineText: string | null;
	/** Distance/travel label with the `straight-line` qualifier when applicable. */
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

export type PlacesCardView = {
	kind: "places_card";
	state: PlacesCardState;
	action: string;
	status: string | null;
	/** Server's verbatim `details.message` when non-empty. */
	message: string | null;
	isError: boolean;
	places: PlaceCardVM[];
	routes: RouteVM[];
	warnings: string[];
	costText: string | null;
	costBreakdownText: string | null;
	costAmountUsd: number | null;
	costBasis: string | null;
	targetLabel: string | null;
	progress: LocationProgressVM | null;
	progressLabel: string | null;
	progressElapsedLabel: string | null;
	requestId: string | null;
	accuracyNote: string | null;
	locationOrigin: string | null;
	originKind: string | null;
	networkApprox: boolean;
	dataProviders: { name: string; uri: string }[];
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

/** Plain https check for merchant website URLs (not Google-owned hosts). */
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
	if (!placeId || !/^[A-Za-z0-9_:-]{1,128}$/.test(placeId)) return null;
	const url = new URL("https://www.google.com/maps/dir/");
	url.searchParams.set("api", "1");
	url.searchParams.set("destination_place_id", placeId);
	url.searchParams.set("travelmode", travelModeQueryParam(mode));
	return url.toString();
}

/** Keyless Google Maps URLs API place link fallback when `maps_uri` omitted. */
export function keylessPlaceMapsUrl(placeId: string): string | null {
	if (!placeId || !/^[A-Za-z0-9_:-]{1,128}$/.test(placeId)) return null;
	const url = new URL("https://www.google.com/maps/search/");
	url.searchParams.set("api", "1");
	url.searchParams.set("query_place_id", placeId);
	return url.toString();
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
	return typeof value === "string" && value.trim() ? value : null;
}

function finiteNumber(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Formats a billed USD amount without binary float tails (`0.037` → `"$0.037"`). */
export function formatUsdAmount(amount: number): string {
	if (!Number.isFinite(amount)) return "$0.00";
	const rounded = Math.round(amount * 1_000_000) / 1_000_000;
	const sign = rounded < 0 ? "-" : "";
	return `${sign}$${Math.abs(rounded)}`;
}

function formatCount(value: number): string {
	try {
		return new Intl.NumberFormat(undefined, {
			useGrouping: true,
			maximumFractionDigits: 0,
		}).format(value);
	} catch {
		return String(Math.round(value));
	}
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

function formatShortDuration(seconds: number): string {
	const total = Math.max(0, Math.round(seconds));
	if (total < 60) return `${total} s`; // i18n: ignore SI second symbol abbreviation
	const minutes = Math.floor(total / 60);
	const rem = total % 60;
	return rem === 0 ? `${minutes} min` : `${minutes} min ${rem} s`; // i18n: ignore minute and second unit abbreviations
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
		(address ? address.split(",").slice(0, 2).join(", ").trim() || null : null);

	const rating = finiteNumber(raw.rating);
	// Rating + review_count ONLY when rating != null (P3 omission rule).
	const reviewCount =
		rating !== null
			? finiteNumber(raw.review_count ?? raw.userRatingCount)
			: null;
	const priceRaw = nonEmptyString(raw.price_level ?? raw.priceLevel);
	const priceLevel =
		priceRaw && priceRaw !== "PRICE_LEVEL_UNSPECIFIED" ? priceRaw : null;
	const openRaw =
		raw.open_now ??
		(isRecord(raw.currentOpeningHours)
			? raw.currentOpeningHours.openNow
			: undefined);
	const openNow = typeof openRaw === "boolean" ? openRaw : null;

	const travel = isRecord(raw.travel) ? raw.travel : null;
	const travelText = travel ? nonEmptyString(travel.duration_human) : null;
	// Never compute or show straight-line distance from an IP centroid, even if
	// an upstream payload accidentally carried one.
	const distanceLabelRaw = networkApprox
		? null
		: nonEmptyString(raw.distance_label);
	let straightLineText: string | null = null;
	if (!travelText && distanceLabelRaw) {
		straightLineText = distanceLabelRaw.toLowerCase().includes("straight-line")
			? distanceLabelRaw
			: `${distanceLabelRaw} · ${t("ui.places.straight_line")}`;
	}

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
		shortAddress: shortAddress ?? address,
		address,
		rating,
		ratingText: rating !== null ? String(Math.round(rating * 10) / 10) : null,
		reviewCountText: reviewCount !== null ? formatCount(reviewCount) : null,
		priceLevel,
		openNow,
		travelText,
		straightLineText,
		distanceChipText: travelText ?? straightLineText,
		phone: isDetailsAction
			? nonEmptyString(raw.phone ?? raw.nationalPhoneNumber)
			: null,
		websiteUrl: isDetailsAction
			? isSafeHttpsUrl(raw.website ?? raw.websiteUri)
				? String(raw.website ?? raw.websiteUri)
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
	if (km !== null) {
		distanceLabel = t("ui.places.distance_km", {
			value: String(Math.round(km * 10) / 10),
		});
	} else if (mi !== null) {
		distanceLabel = t("ui.places.distance_mi", {
			value: String(Math.round(mi * 10) / 10),
		});
	} else if (meters !== null) {
		distanceLabel = t("ui.places.distance_km", {
			value: String(Math.round(meters / 10) / 100),
		});
	}
	const staticSeconds = finiteNumber(raw.duration_seconds_static);
	const trafficTrue = raw.traffic === true;
	const mode = nonEmptyString(raw.mode) ?? "";
	const mapsUrl = raw.maps_directions_url;
	return {
		mode,
		modeLabel: modeLabelFor(mode),
		durationHuman: nonEmptyString(raw.duration_human),
		distanceLabel,
		// Live traffic label and non-traffic static duration stay DISTINCT facts.
		trafficLabel: trafficTrue ? t("ui.places.live_traffic") : null,
		staticDurationLabel:
			staticSeconds !== null
				? t("ui.places.non_traffic_duration", {
						duration: formatShortDuration(staticSeconds),
					})
				: null,
		mapsDirectionsUrl: isAllowedGoogleMapsUrl(mapsUrl) ? mapsUrl : null,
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
		case "capturing_gps":
			return t("ui.places.pending_capturing_gps", { target });
		case "querying_places":
			return t("ui.places.pending_querying_places", { target });
		default:
			return t("ui.places.pending_awaiting_os", { target });
	}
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
	const action = nonEmptyString(details.action) ?? "nearby";
	const status = nonEmptyString(details.status);
	const message = nonEmptyString(details.message);
	const isError = options?.isError === true || status === "error";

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
	const rawRoutes = Array.isArray(details.routes) ? details.routes : [];
	const routes = rawRoutes
		.map(normalizeRoute)
		.filter((row): row is RouteVM => row !== null);

	const warnings = Array.isArray(details.warnings)
		? details.warnings.filter(
				(w): w is string => typeof w === "string" && w.trim().length > 0,
			)
		: [];

	const placeIds = Array.isArray(details.place_ids)
		? details.place_ids.filter(
				(p): p is string => typeof p === "string" && p.length > 0,
			)
		: [];
	const cardStub = details.card_stub === true || details.state === "stub";

	const stateRaw = details.state;
	let state: PlacesCardState;
	if (cardStub) state = "stub";
	else if (
		stateRaw === "ready" ||
		stateRaw === "pending" ||
		stateRaw === "empty" ||
		stateRaw === "error"
	) {
		state = stateRaw;
	} else if (options?.isRunning) {
		state = "pending";
	} else if (places.length > 0 || routes.length > 0) {
		state = "ready";
	} else if (isError) {
		state = "error";
	} else {
		state = "empty";
	}

	const costObj = isRecord(details.cost) ? details.cost : null;
	const costAmountUsd =
		state === "error"
			? null
			: (finiteNumber(costObj?.amount_usd) ?? finiteNumber(details.cost_usd));
	const costBasis =
		state === "error" ? null : costObj ? nonEmptyString(costObj.basis) : null;
	const costText =
		costAmountUsd !== null
			? t("ui.places.cost_line", { amount: formatUsdAmount(costAmountUsd) })
			: null;
	const items = costObj && Array.isArray(costObj.items) ? costObj.items : [];
	const itemAmounts = items
		.map((item) => (isRecord(item) ? finiteNumber(item.amount_usd) : null))
		.filter((v): v is number => v !== null);
	const costBreakdownText =
		state !== "error" && itemAmounts.length > 1
			? t("ui.places.cost_breakdown_label", {
					items: itemAmounts.map(formatUsdAmount).join(" + "),
				})
			: null;

	const rawProviders = Array.isArray(details.data_providers)
		? details.data_providers
		: [];
	const dataProviders: { name: string; uri: string }[] = [];
	for (const entry of rawProviders) {
		if (!isRecord(entry)) continue;
		const name = nonEmptyString(entry.name) ?? nonEmptyString(entry.provider);
		const uri = entry.uri;
		if (
			name &&
			isAllowedGoogleMapsUrl(uri) &&
			!dataProviders.some((p) => p.uri === uri)
		) {
			dataProviders.push({ name, uri });
		}
	}

	const mapImage = isRecord(details.map_image) ? details.map_image : null;
	const mapImageDigest = mapImage ? nonEmptyString(mapImage.digest) : null;
	const mapImageAttachmentId = mapImage
		? nonEmptyString(mapImage.attachment_id)
		: null;
	const mapImageAspectW = mapImage ? finiteNumber(mapImage.aspect_w) : null;
	const mapImageAspectH = mapImage ? finiteNumber(mapImage.aspect_h) : null;
	const hasMapImage = Boolean(mapImage || options?.hasAttachedImages);

	const accuracyNote =
		nonEmptyString(details.accuracy_note) ??
		(networkApprox
			? t("ui.places.network_approx_note") // optional catalogue key added below
			: null);

	const resolvedMessage =
		state === "error"
			? (message ?? nonEmptyString(options?.outputText) ?? null)
			: message;

	return {
		kind: "places_card",
		state,
		action,
		status,
		message: resolvedMessage,
		isError,
		places,
		routes,
		warnings,
		costText,
		costBreakdownText,
		costAmountUsd,
		costBasis,
		targetLabel,
		progress,
		progressLabel:
			state === "pending" ? progressLabelFor(progress, targetLabel) : null,
		progressElapsedLabel:
			state === "pending" &&
			progress?.elapsedS !== null &&
			progress?.elapsedS !== undefined
				? t("ui.places.elapsed_seconds", {
						seconds: String(Math.max(0, Math.round(progress.elapsedS))),
					})
				: null,
		requestId: state === "pending" ? requestId : null,
		accuracyNote:
			state === "pending" || state === "error" || state === "stub"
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
	dataProviders: { name: string; uri: string }[];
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
		const providers = Array.isArray(source.data_providers)
			? source.data_providers
			: [];
		return {
			place: isRecord(first) ? first : {},
			costAmountUsd,
			dataProviders: providers
				.map((p) =>
					isRecord(p)
						? {
								name:
									nonEmptyString(p.name) ?? nonEmptyString(p.provider) ?? "",
								uri: typeof p.uri === "string" ? p.uri : "",
							}
						: null,
				)
				.filter((p): p is { name: string; uri: string } =>
					Boolean(p?.name && isAllowedGoogleMapsUrl(p.uri)),
				),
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
	const providers = Array.isArray(source.data_providers)
		? source.data_providers
		: [];
	const dataProviders = providers
		.map((p) =>
			isRecord(p)
				? {
						name: nonEmptyString(p.name) ?? nonEmptyString(p.provider) ?? "",
						uri: typeof p.uri === "string" ? p.uri : "",
					}
				: null,
		)
		.filter((p): p is { name: string; uri: string } =>
			Boolean(p?.name && isAllowedGoogleMapsUrl(p.uri)),
		);

	return { place: placeRaw, costAmountUsd, dataProviders };
}

/** Builds closed `POST /v1/desktop/maps/staticmap` body only when geometry is known. */
export function buildStaticMapBody(
	details: unknown,
): Record<string, unknown> | null {
	if (!isRecord(details) || !isRecord(details.map_image)) return null;
	const mi = details.map_image;
	const center =
		isRecord(mi.center) &&
		finiteNumber(mi.center.lat) !== null &&
		finiteNumber(mi.center.lng) !== null
			? { lat: mi.center.lat as number, lng: mi.center.lng as number }
			: null;
	const markers = Array.isArray(mi.markers)
		? mi.markers.filter(
				(m): m is Record<string, unknown> =>
					isRecord(m) &&
					finiteNumber(m.lat) !== null &&
					finiteNumber(m.lng) !== null,
			)
		: [];
	if (!center && markers.length === 0) return null;
	return {
		size: "card",
		...(center ? { center } : {}),
		...(markers.length > 0 ? { markers: markers.slice(0, 8) } : {}),
		...(isRecord(mi.route) ? { route: mi.route } : {}),
		...(finiteNumber(mi.zoom) !== null ? { zoom: mi.zoom as number } : {}),
	};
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
