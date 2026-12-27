/**
 * `PlacesCard` — the `places` tool's visual card for Core Services Phase 1.
 *
 * Structure and non-negotiables (P3 §8 + P5 §14 + surface-design §4/§6):
 * - ONE dedicated Google Maps sub-container holding the uncropped Static Maps
 *   preview (`object-fit: contain` — never `object-cover`, which would cut off
 *   the Google logo or Map data attribution), the place rows in exact Google
 *   return order, and the `Google Maps` brand attribution bar (`translate="no"`,
 *   `nowrap`, 12px, `#5E5E5E` on `#FFFFFF` light / `#FFFFFF` on `#1F1F1F` dark,
 *   >=4.5:1) plus `data_providers` links/plain labels at its bottom on one
 *   continuous ground. Google attribution renders ONLY when Google-derived
 *   on settled `ready` / `empty` Google search states per P3 §8 & D5 (never on
 *   pending, awaiting-location, error, or stub states).
 * - Cost (`Cost $0.037` + breakdown), `accuracy_note` and `WALK` warnings live
 *   OUTSIDE/below the Google attribution container.
 * - Never auto-fetches paid Static Maps on mount, scroll, or Refresh details.
 *   Existing attachment bytes (`map_image.attachment_id ?? map_image.digest` via
 *   `useAttachmentUrl`, or inline `entry.images`) render on Electron when the
 *   media bridge is present. Refresh-map runs only on an explicit click, only
 *   when a valid closed staticmap body (or `onRefreshMap` override) and map
 *   transport exist, and NEVER wipes an already-displayed map on failure.
 * - Live `pending` (only while `isRunning`) anchors its elapsed clock on server
 *   `location_progress.elapsed_s` (never `entry.startedAt`) and offers wired
 *   Cancel (`onCancelPending` or `postLocationCancel(scope.sessionId, …)`) with
 *   `Cancelling…` busy feedback and idempotent 200/404/409 handling. Settled
 *   `location_pending` renders a calm non-ticking `awaiting_location` notice.
 * - Stub Refresh updates LOCAL component state ONLY (keyed to this entry, guarded
 *   by `refreshSeqRef`), never writes into the transcript, caps paid details to
 *   10 validated `place_ids`, and shows real summed billed cost.
 * - `tts_safe` is always false: nothing in this component speaks place facts.
 */

import {
	fetchStaticMapObjectUrl,
	hasElectronLocationTransport,
	hasElectronMediaTransport,
	postLocationCancel,
	postMapsDetails,
} from "@shared/api/local-operator/location-api";
import { Alert, Button } from "@shared/components/ui";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { ExternalLink, MapPin } from "lucide-react";
import {
	type ReactNode,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import type { MapsStaticMapRequest } from "../../../../../shared/desktop-contract";
import { openSettings } from "../../settings/settings-dialog-store";
import {
	GOOGLE_MAPS_BRAND,
	MAX_REFRESH_PLACE_IDS,
	PLACE_ID_RE,
	PRO_REFRESH_ESTIMATE_USD,
	type PlaceCardVM,
	type PlacesEntryLike,
	type RouteVM,
	buildStaticMapBody,
	formatUsdAmount,
	isSafeHttpsUrl,
	normalizeDetailsRefreshItem,
	placesCardModel,
	placesCardViewFromDetails,
} from "./places-card-model";
import type { TranscriptImage, TranscriptRecord } from "./transcript-reducer";
import { type AttachmentScope, useAttachmentUrl } from "./use-attachment-url";

export type FetchPlaceDetailsFn = (
	placeId: string,
	detail: "pro" | "rich" | "address",
) => Promise<unknown>;

export type FetchRefreshMapFn = (
	staticMapBody: MapsStaticMapRequest | Record<string, unknown> | null,
) => Promise<string>;

export type PlacesCardProps = {
	entry: PlacesEntryLike | Extract<TranscriptRecord, { kind: "tool" }>;
	scope: AttachmentScope | null;
	/** Explicit running flag from the transcript row; defaults from `entry.phase`. */
	isRunning?: boolean;
	onFetchDetails?: FetchPlaceDetailsFn;
	onRefreshMap?: FetchRefreshMapFn;
	onCancelPending?: (requestId: string) => Promise<unknown> | undefined;
};

const ATTACHMENT_DIGEST_RE = /^[a-f0-9]{32}$/;
const LOCATION_SETTINGS_STATUSES = new Set([
	"location_declined",
	"permission_denied",
	"os_permission_denied",
	"device_capability_unavailable",
	"location_unavailable",
]);

const NO_IMAGE: TranscriptImage = {
	id: "places-empty",
	data: null,
	attachment: null,
	mimeType: "image/png",
};

/** Tracks light/dark from the document root so brand color is exact in both. */
function readDocumentDark(): boolean {
	return (
		typeof document !== "undefined" &&
		(document.documentElement.classList.contains("dark") ||
			window.getComputedStyle(document.documentElement).colorScheme === "dark")
	);
}

function useDocumentDark(): boolean {
	const [dark, setDark] = useState(readDocumentDark);
	useEffect(() => {
		if (typeof document === "undefined") return;
		setDark(readDocumentDark());
		const root = document.documentElement;
		const observer = new MutationObserver(() => setDark(readDocumentDark()));
		observer.observe(root, {
			attributes: true,
			attributeFilter: ["class", "data-theme", "style"],
		});
		return () => observer.disconnect();
	}, []);
	return dark;
}

function entryKeyOf(entry: PlacesEntryLike): string {
	return String(entry.id ?? entry.toolCallId ?? "places");
}

/**
 * Resolve the map image reference for `useAttachmentUrl`.
 * - Inline base64 bytes on `entry.images` always win (zero network).
 * - Otherwise on Electron (`hasMediaBridge` + `scope`) use the content-addressed
 *   `map_image.attachment_id ?? map_image.digest` key (32-hex AttachmentStore key)
 *   resolved through `sessions.attachment`.
 * - Without media transport or scope (pure web, pre-snapshot), return `NO_IMAGE`
 *   so the hook makes ZERO requests to Vite-dev-only `/__desktop/media` and the
 *   card simply renders place/route links without a broken placeholder box.
 */
function pickAttachmentRef(
	images: readonly TranscriptImage[],
	digest: string | null,
	attachmentId: string | null,
	canFetchAttachment: boolean,
): TranscriptImage {
	const picture = images.find((img) => img?.mimeType?.startsWith("image/"));
	const keys = [attachmentId, digest].filter(
		(k): k is string => typeof k === "string" && ATTACHMENT_DIGEST_RE.test(k),
	);
	const primaryKey = attachmentId ?? digest;
	const matched = primaryKey
		? images.find(
				(img) =>
					img && (img.attachment === primaryKey || img.id === primaryKey),
			)
		: undefined;
	if (matched?.data) return matched;
	if (!matched && picture?.data) return picture;
	const fetchKey =
		keys[0] ??
		(canFetchAttachment &&
		picture?.attachment &&
		ATTACHMENT_DIGEST_RE.test(picture.attachment)
			? picture.attachment
			: null);
	if (canFetchAttachment && fetchKey) {
		return {
			id: `places-map:${fetchKey}`,
			data: null,
			attachment: fetchKey,
			mimeType: "image/png",
		};
	}
	if (picture?.attachment && canFetchAttachment) return picture;
	return NO_IMAGE;
}

/** Merges per-place wrapper refresh responses in original `place_ids` order. */
export function mergeRefreshedDetails(
	baseDetails: unknown,
	placeIds: readonly string[],
	responses: readonly (unknown | null)[],
): Record<string, unknown> | null {
	const base =
		baseDetails &&
		typeof baseDetails === "object" &&
		!Array.isArray(baseDetails)
			? (baseDetails as Record<string, unknown>)
			: {};
	const mergedPlaces: Record<string, unknown>[] = [];
	let totalCost = 0;
	let anyCost = false;
	const providers: { name: string; uri: string | null }[] = [];

	const absorbProviders = (list: { name: string; uri: string | null }[]) => {
		for (const p of list) {
			if (!p.name) continue;
			if (
				!providers.some(
					(existing) => existing.name === p.name && existing.uri === p.uri,
				)
			) {
				providers.push(p);
			}
		}
	};
	if (Array.isArray(base.data_providers)) {
		for (const p of base.data_providers) {
			if (p && typeof p === "object") {
				const row = p as { name?: unknown; provider?: unknown; uri?: unknown };
				const name =
					typeof row.name === "string" && row.name.trim()
						? row.name
						: typeof row.provider === "string" && row.provider.trim()
							? row.provider
							: null;
				if (name) {
					absorbProviders([
						{
							name,
							uri:
								typeof row.uri === "string" && isSafeHttpsUrl(row.uri)
									? row.uri
									: null,
						},
					]);
				}
			}
		}
	}

	placeIds.forEach((_pid, index) => {
		const response = responses[index];
		if (!response) return;
		const normalized = normalizeDetailsRefreshItem(
			response,
			placeIds[index] ?? "",
		);
		if (!normalized) return;
		mergedPlaces.push(normalized.place);
		if (normalized.costAmountUsd !== null) {
			totalCost += normalized.costAmountUsd;
			anyCost = true;
		}
		absorbProviders(normalized.dataProviders);
	});

	if (mergedPlaces.length === 0) return null;
	const roundedCost = Math.round(totalCost * 1_000_000) / 1_000_000;
	let next: Record<string, unknown> = {
		...base,
		kind: "places_card",
		version: 1,
		state: mergedPlaces.length > 0 ? "ready" : "empty",
		card_stub: false,
		results: mergedPlaces,
		place_ids: [...placeIds],
		tts_safe: false,
	};
	if (anyCost) {
		const prevCost =
			base.cost && typeof base.cost === "object" && !Array.isArray(base.cost)
				? (base.cost as Record<string, unknown>)
				: {};
		next.cost = {
			...prevCost,
			amount_usd: roundedCost,
			basis: typeof prevCost.basis === "string" ? prevCost.basis : "billed",
		};
		next.cost_usd = roundedCost;
	} else {
		next = Object.fromEntries(
			Object.entries(next).filter(([k]) => k !== "cost" && k !== "cost_usd"),
		);
	}
	if (providers.length > 0) next.data_providers = providers;
	return next;
}

function DotSeparator() {
	return (
		<span aria-hidden="true" className="text-ink-dim">
			{" · "}
		</span>
	);
}

function PlaceRow({ place }: { place: PlaceCardVM }) {
	const metaItems: { key: string; node: ReactNode }[] = [];
	if (place.ratingText) {
		metaItems.push({
			key: "rating",
			node: (
				<span data-places-rating className="text-meta text-ink-muted">
					<bdi dir="ltr" className="inline-block tabular-nums">
						★ {place.ratingText}
						{place.reviewCountText ? ` (${place.reviewCountText})` : ""}
					</bdi>
				</span>
			),
		});
	}
	if (place.priceLevel) {
		metaItems.push({
			key: "price",
			node: (
				<span data-places-price className="text-meta text-ink-muted">
					{place.priceLevel}
				</span>
			),
		});
	}
	if (place.openNow !== null) {
		metaItems.push({
			key: "open",
			node: (
				<span
					data-places-open-now={place.openNow ? "open" : "closed"}
					className={cn(
						"text-meta",
						place.openNow ? "text-success" : "text-ink-muted",
					)}
				>
					{place.openNow ? t("ui.places.open_now") : t("ui.places.closed")}
				</span>
			),
		});
	}
	if (place.travelText) {
		metaItems.push({
			key: "distance",
			node: (
				<span
					data-places-distance="travel"
					className="text-meta text-ink-muted"
				>
					<bdi>{place.travelChipText ?? place.travelText}</bdi>
				</span>
			),
		});
	} else if (place.distanceQuantityText) {
		metaItems.push({
			key: "distance",
			node: (
				<span
					data-places-distance="straight-line"
					className="text-meta text-ink-muted"
				>
					<bdi>{place.distanceQuantityText}</bdi>
					{place.distanceIsStraightLine
						? ` · ${t("ui.places.straight_line")}`
						: null}
				</span>
			),
		});
	}

	const hasLinks = Boolean(
		place.mapsUri || place.directionsUrl || place.websiteUrl,
	);

	return (
		<li
			data-places-row={place.placeId || place.id}
			className="flex max-w-full min-w-0 flex-col gap-1 border-t border-hairline py-2.5 first:border-t-0 first:pt-2"
		>
			<div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
				<span
					title={place.displayTitle ?? undefined}
					className="max-w-full min-w-0 text-body font-medium text-ink [overflow-wrap:anywhere]"
				>
					{place.displayTitle}
				</span>
			</div>
			{metaItems.length > 0 ? (
				<div className="flex max-w-full min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
					{metaItems.map((item, i) => (
						<span key={item.key} className="inline-flex items-center">
							{i > 0 ? <DotSeparator /> : null}
							{item.node}
						</span>
					))}
				</div>
			) : null}
			{place.shortAddress && place.shortAddress !== place.displayTitle ? (
				<span className="max-w-full min-w-0 text-meta text-ink-muted [overflow-wrap:anywhere]">
					{place.shortAddress}
				</span>
			) : null}
			{place.phone ? (
				<span className="text-meta text-ink-muted">
					<bdi dir="ltr">{place.phone}</bdi>
				</span>
			) : null}
			{hasLinks ? (
				<div className="flex max-w-full min-w-0 flex-wrap items-center gap-x-3 gap-y-1 pt-0.5 text-meta">
					{place.directionsUrl ? (
						<a
							href={place.directionsUrl}
							target="_blank"
							rel="noopener noreferrer"
							className="inline-flex items-center gap-1 text-accent underline-offset-2 hover:underline"
						>
							{t("ui.places.directions")}
							<ExternalLink aria-hidden="true" className="size-3" />
						</a>
					) : null}
					{place.mapsUri ? (
						<a
							href={place.mapsUri}
							target="_blank"
							rel="noopener noreferrer"
							className="inline-flex items-center gap-1 text-accent underline-offset-2 hover:underline"
						>
							{t("ui.places.open_in_brand", { brand: GOOGLE_MAPS_BRAND })}
						</a>
					) : null}
					{place.websiteUrl ? (
						<a
							href={place.websiteUrl}
							target="_blank"
							rel="noopener noreferrer"
							title={new URL(place.websiteUrl).hostname}
							className="max-w-full min-w-0 text-accent underline-offset-2 hover:underline [overflow-wrap:anywhere]"
						>
							{new URL(place.websiteUrl).hostname}
						</a>
					) : null}
				</div>
			) : null}
		</li>
	);
}

function RouteRow({ route, index }: { route: RouteVM; index: number }) {
	return (
		<div
			data-places-route={route.mode || index}
			className="flex min-w-0 max-w-full flex-wrap items-center gap-x-1.5 gap-y-1 border-t border-hairline py-2 text-body-sm first:border-t-0"
		>
			<span className="font-medium text-ink">{route.modeLabel}</span>
			{route.durationHuman ? (
				<>
					<DotSeparator />
					<bdi className="font-medium text-ink">{route.durationHuman}</bdi>
				</>
			) : null}
			{route.distanceLabel ? (
				<>
					<DotSeparator />
					<bdi className="text-meta text-ink-muted">{route.distanceLabel}</bdi>
				</>
			) : null}
			{route.trafficLabel ? (
				<>
					<DotSeparator />
					<span className="text-meta text-ink-muted">{route.trafficLabel}</span>
				</>
			) : null}
			{route.staticDurationLabel ? (
				<>
					<DotSeparator />
					<span className="text-meta text-ink-muted">
						{route.staticDurationLabel}
					</span>
				</>
			) : null}
			{route.mapsDirectionsUrl ? (
				<a
					href={route.mapsDirectionsUrl}
					target="_blank"
					rel="noopener noreferrer"
					className="ms-auto inline-flex items-center gap-1 text-meta text-accent underline-offset-2 hover:underline"
				>
					{t("ui.places.directions")}
				</a>
			) : null}
		</div>
	);
}

export function PlacesCard({
	entry,
	scope,
	isRunning: isRunningProp,
	onFetchDetails,
	onRefreshMap,
	onCancelPending,
}: PlacesCardProps) {
	useI18nLocale();
	const dark = useDocumentDark();
	const key = entryKeyOf(entry);
	const isRunning =
		typeof isRunningProp === "boolean"
			? isRunningProp
			: entry.phase !== undefined && entry.phase !== "done";

	const [refreshState, setRefreshState] = useState<{
		entryKey: string;
		details: Record<string, unknown> | null;
		refreshing: boolean;
		failed: boolean;
	}>({ entryKey: key, details: null, refreshing: false, failed: false });
	const currentRefresh =
		refreshState.entryKey === key
			? refreshState
			: { entryKey: key, details: null, refreshing: false, failed: false };
	const refreshSeqRef = useRef(0);

	const [mapOverride, setMapOverride] = useState<{
		entryKey: string;
		url: string | null;
		loading: boolean;
		failed: boolean;
	} | null>(null);
	const mapState =
		mapOverride && mapOverride.entryKey === key ? mapOverride : null;
	const ownedBlobUrlsRef = useRef<Set<string>>(new Set());
	useEffect(() => {
		const owned = ownedBlobUrlsRef.current;
		return () => {
			for (const url of owned) URL.revokeObjectURL(url);
			owned.clear();
		};
	}, []);

	const hasMediaBridge = hasElectronMediaTransport();

	const entryDetails =
		entry.details &&
		typeof entry.details === "object" &&
		!Array.isArray(entry.details)
			? (entry.details as Record<string, unknown>)
			: null;
	const detailsForView = currentRefresh.details ?? entryDetails;
	const baseModel = useMemo(
		() =>
			placesCardModel({
				...entry,
				phase: isRunning ? "running" : "done",
			}),
		[entry, isRunning],
	);
	const view = currentRefresh.details
		? placesCardViewFromDetails(currentRefresh.details, {
				isRunning: false,
				hasAttachedImages:
					Array.isArray(entry.images) && entry.images.length > 0,
			})
		: baseModel;

	const images = useMemo(
		() => (Array.isArray(entry.images) ? entry.images : []),
		[entry.images],
	);
	const attachmentRef = useMemo(
		() =>
			pickAttachmentRef(
				images,
				view.mapImageDigest,
				view.mapImageAttachmentId,
				hasMediaBridge && Boolean(scope?.sessionId),
			),
		[
			images,
			view.mapImageDigest,
			view.mapImageAttachmentId,
			hasMediaBridge,
			scope?.sessionId,
		],
	);
	// Only pass a scope to the attachment resolver when Electron media IPC exists:
	// on pure web the hook makes zero `/__desktop/media` requests and settles cleanly.
	const attachmentScope = hasMediaBridge && scope?.sessionId ? scope : null;
	const attachmentSource = useAttachmentUrl(attachmentRef, attachmentScope);
	const mapSrc = mapState
		? mapState.url
		: attachmentSource.state === "ready"
			? attachmentSource.url
			: null;

	// Keep latest displayed URL in a ref so async refresh failure restores the exact
	// image that was visible at click time (never "" or null on attachment-backed maps).
	const currentMapUrlRef = useRef<string | null>(mapSrc);
	useEffect(() => {
		currentMapUrlRef.current = mapSrc;
	}, [mapSrc]);

	// Revoke replaced staticmap blob URLs only AFTER React has committed the new
	// <img src> (never revoke `useAttachmentUrl`'s cache-owned URLs).
	useEffect(() => {
		for (const url of Array.from(ownedBlobUrlsRef.current)) {
			if (url !== mapSrc) {
				URL.revokeObjectURL(url);
				ownedBlobUrlsRef.current.delete(url);
			}
		}
	}, [mapSrc]);

	const staticMapBody = useMemo(
		() => buildStaticMapBody(detailsForView),
		[detailsForView],
	);
	const showMapRegion = view.state === "ready";
	const showMapRefresh =
		showMapRegion &&
		(Boolean(onRefreshMap) || (staticMapBody !== null && hasMediaBridge));

	// Live pending elapsed clock — runs ONLY for live in-flight `pending` state,
	// anchored on server `location_progress.elapsed_s` deltas (never `startedAt`).
	const progressElapsedS =
		view.state === "pending" ? (view.progress?.elapsedS ?? null) : null;
	const [elapsedAnchor, setElapsedAnchor] = useState<{
		baseS: number;
		receivedAtMs: number;
	}>(() => ({ baseS: progressElapsedS ?? 0, receivedAtMs: performance.now() }));
	const [tickNowMs, setTickNowMs] = useState<number>(() => performance.now());
	const lastServerElapsedRef = useRef<number | null>(progressElapsedS);
	useEffect(() => {
		if (view.state !== "pending") return;
		// Anchor on mount or when the server's reported elapsed_s changes; local
		// ticks between server samples advance from receipt time monotonically.
		lastServerElapsedRef.current = progressElapsedS;
		setElapsedAnchor({
			baseS: progressElapsedS ?? 0,
			receivedAtMs: performance.now(),
		});
		setTickNowMs(performance.now());
		const timer = setInterval(() => {
			setTickNowMs(performance.now());
		}, 1000);
		return () => clearInterval(timer);
	}, [progressElapsedS, view.state]);
	useEffect(() => {
		if (view.state !== "pending") return;
		if (progressElapsedS === null) return;
		if (lastServerElapsedRef.current !== progressElapsedS) {
			lastServerElapsedRef.current = progressElapsedS;
			setElapsedAnchor({
				baseS: progressElapsedS,
				receivedAtMs: performance.now(),
			});
			setTickNowMs(performance.now());
		}
	}, [progressElapsedS, view.state]);
	const shownElapsedS =
		view.state === "pending"
			? elapsedAnchor.baseS +
				Math.max(0, (tickNowMs - elapsedAnchor.receivedAtMs) / 1000)
			: 0;

	// Cancel state — only meaningful on a live pending card.
	const [cancelState, setCancelState] = useState<{
		entryKey: string;
		kind: "idle" | "cancelling" | "done" | "error";
	}>({ entryKey: key, kind: "idle" });
	const cancelInFlightRef = useRef(false);
	const cancelKind =
		cancelState.entryKey === key && view.state === "pending"
			? cancelState.kind
			: "idle";
	const canCancel =
		isRunning &&
		view.state === "pending" &&
		Boolean(view.requestId) &&
		(Boolean(onCancelPending) || Boolean(scope?.sessionId));

	const handleCancelPending = useCallback(async () => {
		const requestId = view.requestId;
		if (!requestId || !isRunning || cancelInFlightRef.current) return;
		const sessionId = scope?.sessionId ?? null;
		if (!onCancelPending && !sessionId) return;
		cancelInFlightRef.current = true;
		setCancelState({ entryKey: key, kind: "cancelling" });
		try {
			const result = await (onCancelPending
				? onCancelPending(requestId)
				: postLocationCancel(sessionId as string, requestId));
			const status =
				result && typeof result === "object" && "status" in result
					? Number((result as { status: unknown }).status)
					: null;
			const settled =
				status === null ||
				(status >= 200 && status < 300) ||
				status === 404 ||
				status === 409;
			if (settled) {
				setCancelState({ entryKey: key, kind: "done" });
			} else {
				setCancelState({ entryKey: key, kind: "error" });
			}
		} catch (error) {
			const status =
				error && typeof error === "object" && "status" in error
					? Number((error as { status: unknown }).status)
					: null;
			if (status === 404 || status === 409) {
				setCancelState({ entryKey: key, kind: "done" });
			} else {
				setCancelState({ entryKey: key, kind: "error" });
			}
		} finally {
			cancelInFlightRef.current = false;
		}
	}, [isRunning, key, onCancelPending, scope?.sessionId, view.requestId]);

	const handleRefreshDetails = useCallback(async () => {
		if (currentRefresh.refreshing || view.placeIds.length === 0) return;
		const fetcher = onFetchDetails ?? postMapsDetails;
		const seq = ++refreshSeqRef.current;
		// S-5: bound paid details fan-out to 10 syntactically valid place_ids before IPC.
		const ids = view.placeIds
			.filter((id) => PLACE_ID_RE.test(id))
			.slice(0, MAX_REFRESH_PLACE_IDS);
		if (ids.length === 0) return;
		setRefreshState({
			entryKey: key,
			details: currentRefresh.details,
			refreshing: true,
			failed: false,
		});

		const responses: (unknown | null)[] = new Array(ids.length).fill(null);
		let cursor = 0;
		const worker = async () => {
			while (cursor < ids.length) {
				const index = cursor++;
				try {
					responses[index] = await fetcher(ids[index] ?? "", "pro");
				} catch {
					responses[index] = null;
				}
			}
		};
		await Promise.all(Array.from({ length: Math.min(3, ids.length) }, worker));
		if (seq !== refreshSeqRef.current) return;
		const merged = mergeRefreshedDetails(detailsForView, ids, responses);
		if (!merged) {
			setRefreshState({
				entryKey: key,
				details: currentRefresh.details,
				refreshing: false,
				failed: true,
			});
			return;
		}
		// S-5: Refresh details never silently spends a paid Static Maps call.
		// When `map_image` attachment bytes are present, `mapSrc` updates from the
		// free attachment path automatically (mapOverride stays null unless the
		// user explicitly refreshed the map).
		setRefreshState({
			entryKey: key,
			details: merged,
			refreshing: false,
			failed: false,
		});
	}, [
		currentRefresh.details,
		currentRefresh.refreshing,
		detailsForView,
		key,
		onFetchDetails,
		view.placeIds,
	]);

	const handleRefreshMap = useCallback(async () => {
		if (mapState?.loading) return;
		if (!onRefreshMap && (!staticMapBody || !hasMediaBridge)) return;
		const run: FetchRefreshMapFn = onRefreshMap
			? onRefreshMap
			: async (body) => {
					if (!body) throw new Error("no staticmap geometry");
					return fetchStaticMapObjectUrl(body as MapsStaticMapRequest);
				};
		const prevUrl = currentMapUrlRef.current;
		setMapOverride({
			entryKey: key,
			url: prevUrl,
			loading: true,
			failed: false,
		});
		try {
			const url = await run(staticMapBody);
			if (typeof url !== "string" || !url) throw new Error("empty map url");
			if (url.startsWith("blob:")) ownedBlobUrlsRef.current.add(url);
			setMapOverride({ entryKey: key, url, loading: false, failed: false });
		} catch {
			// D1: never wipe a working map — restore the exact previously visible URL.
			setMapOverride({
				entryKey: key,
				url: prevUrl,
				loading: false,
				failed: true,
			});
		}
	}, [hasMediaBridge, key, mapState?.loading, onRefreshMap, staticMapBody]);

	const brandColor = dark ? "#FFFFFF" : "#5E5E5E";
	const googleGround = dark ? "#1F1F1F" : "#FFFFFF";
	// D5 concrete fix + P3 §8: Google brand attribution on settled Google search
	// results (ready / empty), NEVER on pending, awaiting, error, or stub cards.
	const showAttribution = view.state === "ready" || view.state === "empty";
	const aspectW = view.mapImageAspectW ?? 960;
	const aspectH = view.mapImageAspectH ?? 520;
	const hasValidAspect =
		Number.isFinite(aspectW) &&
		aspectW > 0 &&
		Number.isFinite(aspectH) &&
		aspectH > 0;
	const mapWidthCss = hasValidAspect
		? `min(100%, ${(Math.round(320 * (aspectW / aspectH) * 100) / 100).toFixed(2)}px)`
		: "100%";

	return (
		<div
			data-places-card={view.state}
			data-tts-safe="false"
			className="flex w-full min-w-0 flex-col gap-2"
		>
			{view.state === "pending" ? (
				<div
					data-places-pending
					className="flex flex-col gap-2 rounded-lg border border-hairline bg-surface px-3 py-2.5"
				>
					<div className="flex flex-wrap items-center gap-2">
						<MapPin
							aria-hidden="true"
							className="size-4 shrink-0 text-ink-muted"
						/>
						<span className="text-body-sm text-ink">
							{view.progressLabel ??
								view.targetLabel ??
								t("ui.places.pending_waiting_consent")}
						</span>
						<span
							data-places-elapsed
							className="ms-auto rounded-sm bg-sunken px-1.5 py-0.5 text-meta tabular-nums text-ink-muted"
						>
							{t("ui.places.elapsed_duration", {
								duration: formatElapsedOnly(shownElapsedS),
							})}
						</span>
						{canCancel && cancelKind !== "done" ? (
							<Button
								type="button"
								size="sm"
								variant="outline"
								aria-busy={cancelKind === "cancelling"}
								disabled={cancelKind === "cancelling"}
								onClick={() => void handleCancelPending()}
								data-places-cancel
							>
								{cancelKind === "cancelling"
									? t("ui.places.cancelling")
									: t("ui.places.cancel_pending")}
							</Button>
						) : null}
					</div>
					{view.progressGuidance && cancelKind !== "done" ? (
						<p className="m-0 text-meta text-ink-muted">
							{view.progressGuidance}
						</p>
					) : null}
					{cancelKind === "done" ? (
						<output
							data-places-cancel-done
							className="block text-meta text-ink-muted"
						>
							{t("ui.places.cancel_done")}
						</output>
					) : null}
					{cancelKind === "error" ? (
						<p
							data-places-cancel-error
							role="alert"
							className="m-0 text-meta text-danger"
						>
							{t("ui.places.cancel_failed")}
						</p>
					) : null}
				</div>
			) : null}

			{view.state === "awaiting_location" ? (
				<div
					data-places-awaiting-location
					className="flex flex-col gap-1 rounded-lg border border-hairline bg-surface px-3 py-2.5"
				>
					<span className="text-body-sm font-medium text-ink">
						{t("ui.places.location_pending_settled_title")}
					</span>
					<p className="m-0 text-meta text-ink-muted">
						{t("ui.places.location_pending_settled_body")}
					</p>
				</div>
			) : null}

			{view.state === "error" ? (
				<div
					data-places-error
					data-places-status={view.status ?? undefined}
					className="flex flex-col gap-2.5 rounded-lg border border-hairline bg-surface px-3 py-2.5"
				>
					<div className="flex items-start gap-2">
						<MapPin
							aria-hidden="true"
							className="mt-0.5 size-4 shrink-0 text-ink-muted"
						/>
						<p className="m-0 text-body-sm text-ink">
							{view.message ?? t("ui.places.error_fallback")}
						</p>
					</div>
					{hasElectronLocationTransport() &&
					LOCATION_SETTINGS_STATUSES.has(view.status ?? "") ? (
						<div className="ps-6">
							<Button
								type="button"
								size="sm"
								variant="outline"
								onClick={() => openSettings({ panel: "privacy" })}
								data-places-open-settings
							>
								{t("ui.chat.voice.open_settings")}
							</Button>
						</div>
					) : null}
				</div>
			) : null}

			{view.state === "stub" ? (
				<div
					data-places-stub
					className="flex flex-col gap-2 rounded-lg border border-hairline bg-surface p-3"
				>
					<div className="flex items-center gap-2">
						<MapPin
							aria-hidden="true"
							className="size-4 shrink-0 text-ink-muted"
						/>
						<span className="text-body font-medium text-ink">
							{t("ui.places.stub_summary", { count: view.placeCount })}
						</span>
						<span
							translate="no"
							style={{ fontSize: 12, whiteSpace: "nowrap", color: brandColor }}
						>
							{GOOGLE_MAPS_BRAND}
						</span>
					</div>
					<p className="m-0 text-meta text-ink-muted">
						{t("ui.places.stub_hint")}
					</p>
					<div className="flex flex-wrap items-center gap-3">
						<Button
							type="button"
							size="sm"
							variant="secondary"
							disabled={currentRefresh.refreshing || view.placeIds.length === 0}
							data-places-refresh
							onClick={() => void handleRefreshDetails()}
						>
							{currentRefresh.refreshing
								? t("ui.places.refreshing")
								: t("ui.places.refresh_details", { brand: GOOGLE_MAPS_BRAND })}
						</Button>
						<span className="text-meta text-ink-muted" data-places-estimate>
							{t("ui.places.price_per_place_estimate", {
								amount: formatUsd(PRO_REFRESH_ESTIMATE_USD),
							})}
						</span>
					</div>
					{currentRefresh.failed ? (
						<p
							data-places-refresh-error
							role="alert"
							className="m-0 text-meta text-danger"
						>
							{t("ui.places.refresh_error")}
						</p>
					) : null}
				</div>
			) : null}

			{showAttribution ? (
				<div
					data-places-google-container
					style={{ backgroundColor: googleGround }}
					className="flex flex-col overflow-hidden rounded-lg border border-hairline"
				>
					{showMapRegion && mapSrc ? (
						<div data-places-map-frame className="w-full">
							<img
								src={mapSrc}
								alt={t("ui.places.map_alt")}
								data-places-map
								style={{
									objectFit: "contain",
									...(hasValidAspect
										? { aspectRatio: `${aspectW} / ${aspectH}` }
										: {}),
									width: mapWidthCss,
									maxHeight: 320,
									margin: "0 auto",
									display: "block",
								}}
								className="block"
							/>
						</div>
					) : null}

					{view.state === "empty" ? (
						<p className="px-3 py-2.5 text-body-sm text-ink-muted">
							{t("ui.places.no_matching_places")}
						</p>
					) : null}

					{view.places.length > 0 ? (
						<ol className="m-0 list-none px-3 py-1.5" data-places-results>
							{view.places.map((place, index) => (
								<PlaceRow key={`${place.id}:${index}`} place={place} />
							))}
						</ol>
					) : null}

					{view.routes.length > 0 ? (
						<div className="px-3 py-1.5" data-places-routes>
							{view.routes.map((route, index) => (
								<RouteRow
									key={`${route.mode}:${index}`}
									route={route}
									index={index}
								/>
							))}
						</div>
					) : null}

					{view.failedModes.length > 0 ? (
						<div className="px-3 py-1.5" data-places-modes-failed>
							{view.failedModes.map((fm, index) => (
								<div
									key={`${fm.mode}:${index}`}
									className="border-t border-hairline py-2 text-meta text-ink-muted first:border-t-0"
									data-places-mode-unavailable
								>
									{t("ui.places.modes_unavailable", { mode: fm.modeLabel })}
								</div>
							))}
						</div>
					) : null}

					<div
						data-places-attribution
						style={{ backgroundColor: googleGround }}
						className="mt-auto flex flex-wrap items-center gap-x-1.5 gap-y-1 border-t border-hairline px-3 py-1.5"
					>
						<span
							translate="no"
							data-places-brand
							style={{
								fontSize: "12px",
								lineHeight: "16px",
								fontWeight: 400,
								whiteSpace: "nowrap",
								color: brandColor,
							}}
							className="inline-block shrink-0"
						>
							{GOOGLE_MAPS_BRAND}
						</span>
						{view.dataProviders.map((provider) => (
							<span
								key={`${provider.name}|${provider.uri ?? ""}`}
								className="inline-flex min-w-0 max-w-full items-center gap-1.5"
							>
								<span aria-hidden="true" style={{ color: brandColor }}>
									{"·"}
								</span>
								{provider.uri ? (
									<a
										href={provider.uri}
										target="_blank"
										rel="noopener noreferrer"
										className="text-meta text-accent underline underline-offset-2 [overflow-wrap:anywhere]"
									>
										{provider.name}
									</a>
								) : (
									<span className="text-meta text-ink-muted [overflow-wrap:anywhere]">
										{provider.name}
									</span>
								)}
							</span>
						))}
					</div>
				</div>
			) : null}

			{showMapRefresh || mapState?.failed ? (
				<div
					data-places-map-actions
					className="flex flex-wrap items-center gap-x-3 gap-y-1"
				>
					{showMapRefresh ? (
						<Button
							type="button"
							size="sm"
							variant="ghost"
							aria-busy={Boolean(mapState?.loading)}
							disabled={Boolean(mapState?.loading)}
							onClick={() => void handleRefreshMap()}
							data-places-refresh-map
						>
							{mapState?.loading
								? t("ui.places.refreshing_map")
								: t("ui.places.refresh_map")}
						</Button>
					) : null}
					{mapState?.failed ? (
						<output
							data-places-map-refresh-error
							className="block text-meta text-ink-muted"
						>
							{t("ui.places.map_refresh_error")}
						</output>
					) : null}
				</div>
			) : null}

			{view.accuracyNote ? (
				<p data-places-accuracy-note className="m-0 text-meta text-ink-muted">
					{view.accuracyNote}
				</p>
			) : null}

			{view.warnings.length > 0 ? (
				<div data-places-warnings className="flex flex-col gap-1.5">
					{Array.from(new Set(view.warnings)).map((warning) => (
						<Alert key={warning} variant="warning" className="py-2">
							{warning}
						</Alert>
					))}
				</div>
			) : null}

			{view.costText ? (
				<div
					data-places-cost
					className="flex flex-wrap items-baseline gap-x-2 text-meta text-ink-muted"
				>
					<span>{view.costText}</span>
					{view.costBreakdownText ? (
						<bdi className="text-ink-dim">({view.costBreakdownText})</bdi>
					) : null}
				</div>
			) : null}
		</div>
	);
}

function formatUsd(amount: number): string {
	return formatUsdAmount(amount);
}

function formatElapsedOnly(seconds: number): string {
	const total = Math.max(0, Math.floor(seconds));
	const hours = Math.floor(total / 3600);
	const minutes = Math.floor((total % 3600) / 60);
	const secs = total % 60;
	if (hours > 0) {
		return minutes > 0
			? t("ui.places.duration_hour_min", {
					hours: String(hours),
					min: String(minutes),
				})
			: t("ui.places.duration_hour", { hours: String(hours) });
	}
	if (minutes > 0) return t("ui.places.duration_min", { min: String(minutes) });
	return t("ui.places.duration_s", { s: String(secs) });
}
