/**
 * `PlacesCard` — the `places` tool's visual card for Core Services Phase 1.
 *
 * Structure and non-negotiables (P3 §8 + P5 §14 + surface-design §4/§6):
 * - ONE dedicated Google Maps sub-container (surface ground, hairline border)
 *   holding the uncropped Static Maps preview (`object-fit: contain` — never
 *   `object-cover`, which would cut off the Google logo or Map data attribution),
 *   the place rows in exact Google return order, and the `Google Maps` brand
 *   attribution bar (`translate="no"`, `nowrap`, 13px, `#5E5E5E` on light /
 *   `#FFFFFF` on dark, ≥4.5:1) plus `data_providers` links at its bottom.
 * - Cost (`Cost $0.037` + `cost.items` breakdown when >1 item), `accuracy_note`
 *   (network approximation caveat) and `WALK` warnings live OUTSIDE/below the
 *   Google attribution container — cost is Radient billing, not Google content.
 * - Never auto-fetches paid Static Maps on mount/scroll. Existing attachment
 *   bytes (`entry.images` / `map_image.digest` via `useAttachmentUrl`) render
 *   immediately; Refresh-map runs only on an explicit click and only when a
 *   valid closed `staticmap` body can be formed (or `onRefreshMap` override).
 * - Stub Refresh updates LOCAL component state ONLY (keyed to this entry, guarded
 *   by `refreshSeqRef` so an older click's response never overwrites a newer
 *   one), never writes into the transcript, and shows real summed billed cost.
 * - `tts_safe` is always false: nothing in this component speaks place facts.
 */

import { Alert, Button } from "@shared/components/ui";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { ExternalLink, MapPin } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
	GOOGLE_MAPS_BRAND,
	PRO_REFRESH_ESTIMATE_USD,
	type PlaceCardVM,
	type PlacesEntryLike,
	type RouteVM,
	buildStaticMapBody,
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
	staticMapBody: Record<string, unknown> | null,
) => Promise<string>;

export type PlacesCardProps = {
	entry: PlacesEntryLike | Extract<TranscriptRecord, { kind: "tool" }>;
	scope: AttachmentScope | null;
	onFetchDetails?: FetchPlaceDetailsFn;
	onRefreshMap?: FetchRefreshMapFn;
	onCancelPending?: (requestId: string) => void;
};

const NO_IMAGE = {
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

/** Tracks light/dark from the document root so brand color is exact in both. */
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

function pickAttachmentRef(
	images: readonly TranscriptImage[],
	digest: string | null,
	attachmentId: string | null,
) {
	const picture = images.find((img) => img?.mimeType?.startsWith("image/"));
	const matched = digest
		? images.find(
				(img) => img && (img.attachment === digest || img.id === digest),
			)
		: null;
	if (matched) return matched;
	if (attachmentId) {
		return {
			id: `places-map:${attachmentId}`,
			data: null,
			attachment: attachmentId,
			mimeType: "image/png",
		};
	}
	if (picture) return picture;
	if (digest) {
		return {
			id: `places-map:${digest}`,
			data: null,
			attachment: digest,
			mimeType: "image/png",
		};
	}
	return NO_IMAGE;
}

function formatUsd(amount: number): string {
	const rounded = Math.round(amount * 1_000_000) / 1_000_000;
	return `$${rounded}`;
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
	const providers: { name: string; uri: string }[] = [];

	const absorbProviders = (list: { name: string; uri: string }[]) => {
		for (const p of list) {
			if (!providers.some((existing) => existing.uri === p.uri))
				providers.push(p);
		}
	};
	if (Array.isArray(base.data_providers)) {
		for (const p of base.data_providers) {
			if (
				p &&
				typeof p === "object" &&
				typeof (p as { name?: unknown }).name === "string" &&
				typeof (p as { uri?: unknown }).uri === "string"
			) {
				absorbProviders([
					{
						name: (p as { name: string }).name,
						uri: (p as { uri: string }).uri,
					},
				]);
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

function PlaceRow({ place }: { place: PlaceCardVM }) {
	return (
		<li
			data-places-row={place.placeId || place.id}
			className="flex flex-col gap-1 border-t border-hairline py-2.5 first:border-t-0 first:pt-2"
		>
			<div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
				<span className="text-body font-medium text-ink">
					{place.name ?? place.shortAddress ?? place.address}
				</span>
				{place.ratingText ? (
					<span className="text-meta text-ink-muted" data-places-rating>
						★ {place.ratingText}
						{place.reviewCountText ? ` (${place.reviewCountText})` : ""}
					</span>
				) : null}
			</div>
			{place.name && place.shortAddress ? (
				<span className="text-meta text-ink-muted">{place.shortAddress}</span>
			) : null}
			<div className="flex flex-wrap items-center gap-1.5">
				{place.priceLevel ? (
					<span className="rounded-sm bg-sunken px-1.5 py-0.5 text-meta text-ink-muted">
						{place.priceLevel}
					</span>
				) : null}
				{place.openNow !== null ? (
					<span
						data-places-open-now={place.openNow ? "open" : "closed"}
						className={cn(
							"rounded-sm px-1.5 py-0.5 text-meta",
							place.openNow
								? "bg-success-wash text-success"
								: "bg-sunken text-ink-muted",
						)}
					>
						{place.openNow ? t("ui.places.open_now") : t("ui.places.closed")}
					</span>
				) : null}
				{place.distanceChipText ? (
					<span
						data-places-distance={place.travelText ? "travel" : "straight-line"}
						className="rounded-sm bg-sunken px-1.5 py-0.5 text-meta text-ink-muted"
					>
						{place.distanceChipText}
					</span>
				) : null}
			</div>
			{place.phone ? (
				<span className="text-meta text-ink-muted">{place.phone}</span>
			) : null}
			{place.mapsUri || place.directionsUrl || place.websiteUrl ? (
				<div className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-0.5 text-meta">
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
							className="text-accent underline-offset-2 hover:underline"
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
			className="flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-hairline py-2 text-body-sm"
		>
			<span className="rounded-sm bg-sunken px-1.5 py-0.5 text-meta font-medium text-ink">
				{route.modeLabel}
			</span>
			{route.durationHuman ? (
				<span className="font-medium text-ink">{route.durationHuman}</span>
			) : null}
			{route.distanceLabel ? (
				<span className="text-meta text-ink-muted">{route.distanceLabel}</span>
			) : null}
			{route.trafficLabel ? (
				<span className="text-meta text-ink-muted">{route.trafficLabel}</span>
			) : null}
			{route.staticDurationLabel ? (
				<span className="text-meta text-ink-muted">
					{route.staticDurationLabel}
				</span>
			) : null}
			{route.mapsDirectionsUrl ? (
				<a
					href={route.mapsDirectionsUrl}
					target="_blank"
					rel="noopener noreferrer"
					className="ml-auto inline-flex items-center gap-1 text-meta text-accent underline-offset-2 hover:underline"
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
	onFetchDetails,
	onRefreshMap,
	onCancelPending,
}: PlacesCardProps) {
	useI18nLocale();
	const dark = useDocumentDark();
	const key = entryKeyOf(entry);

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
		url: string;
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

	// Injected props (stories/tests) win; otherwise use authenticated `serve`.
	const [defaults, setDefaults] = useState<{
		fetchDetails: FetchPlaceDetailsFn;
		fetchMap: FetchRefreshMapFn;
	} | null>(null);
	useEffect(() => {
		let live = true;
		void import("@shared/api/local-operator/location-api").then((mod) => {
			if (!live) return;
			setDefaults({
				fetchDetails: (placeId, detail) => mod.postMapsDetails(placeId, detail),
				fetchMap: async (staticMapBody) => {
					if (!staticMapBody) throw new Error("no staticmap geometry");
					return mod.fetchStaticMapObjectUrl(staticMapBody);
				},
			});
		});
		return () => {
			live = false;
		};
	}, []);

	const entryDetails =
		entry.details &&
		typeof entry.details === "object" &&
		!Array.isArray(entry.details)
			? (entry.details as Record<string, unknown>)
			: null;
	const detailsForView = currentRefresh.details ?? entryDetails;
	const baseModel = useMemo(() => placesCardModel(entry), [entry]);
	const view = currentRefresh.details
		? placesCardViewFromDetails(currentRefresh.details, {
				isRunning: false,
				hasAttachedImages:
					Array.isArray(entry.images) && entry.images.length > 0,
			})
		: baseModel;

	const images = Array.isArray(entry.images) ? entry.images : [];
	const attachmentRef = useMemo(
		() =>
			pickAttachmentRef(images, view.mapImageDigest, view.mapImageAttachmentId),
		[images, view.mapImageDigest, view.mapImageAttachmentId],
	);
	const attachmentSource = useAttachmentUrl(attachmentRef, scope);
	const mapSrc =
		mapState?.url ??
		(attachmentSource.state === "ready" ? attachmentSource.url : null);
	const staticMapBody = useMemo(
		() => buildStaticMapBody(detailsForView),
		[detailsForView],
	);
	const showMapRefresh =
		(Boolean(mapSrc || view.hasMapImage || mapState) ||
			staticMapBody !== null) &&
		(Boolean(onRefreshMap) || staticMapBody !== null || mapSrc !== null);

	// Live pending elapsed clock — one 1s interval ONLY while state is pending.
	const [nowMs, setNowMs] = useState(() => Date.now());
	useEffect(() => {
		if (view.state !== "pending") return;
		const timer = setInterval(() => setNowMs(Date.now()), 1000);
		return () => clearInterval(timer);
	}, [view.state]);
	const mountRef = useRef(Date.now());
	const startedAtMs =
		typeof (entry as { startedAt?: unknown }).startedAt === "number"
			? (entry as { startedAt: number }).startedAt
			: mountRef.current;
	const elapsedFromStart = Math.max(
		0,
		Math.floor((nowMs - startedAtMs) / 1000),
	);
	const shownElapsedS =
		view.progress?.elapsedS != null
			? Math.max(view.progress.elapsedS, elapsedFromStart)
			: elapsedFromStart;

	const handleRefreshDetails = useCallback(async () => {
		if (currentRefresh.refreshing || view.placeIds.length === 0) return;
		const fetcher =
			onFetchDetails ??
			defaults?.fetchDetails ??
			(async (pid: string, detail: "pro" | "rich" | "address") => {
				const mod = await import("@shared/api/local-operator/location-api");
				return mod.postMapsDetails(pid, detail);
			});
		const seq = ++refreshSeqRef.current;
		const ids = [...view.placeIds];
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
		// Stale click guard: a newer Refresh press superseded this batch.
		if (seq !== refreshSeqRef.current) return;
		const merged = mergeRefreshedDetails(detailsForView, ids, responses);
		if (!merged) {
			setRefreshState({
				entryKey: key,
				details: null,
				refreshing: false,
				failed: true,
			});
			return;
		}
		setRefreshState({
			entryKey: key,
			details: merged,
			refreshing: false,
			failed: false,
		});
		// One Refresh brings the card to a complete state: fetch its static map
		// once from refreshed geometry so the card never sticks on "no map".
		const body = buildStaticMapBody(merged);
		if (body) {
			const runMap =
				onRefreshMap ??
				defaults?.fetchMap ??
				(async (b: Record<string, unknown> | null) => {
					const mod = await import("@shared/api/local-operator/location-api");
					if (!b) throw new Error("no staticmap geometry");
					return mod.fetchStaticMapObjectUrl(b);
				});
			try {
				const url = await runMap(body);
				if (seq === refreshSeqRef.current && url) {
					setMapOverride({ entryKey: key, url, loading: false, failed: false });
				}
			} catch {
				// Details refresh already landed locally; map placeholder stays retryable.
			}
		}
	}, [
		currentRefresh,
		defaults,
		detailsForView,
		key,
		onFetchDetails,
		onRefreshMap,
		view.placeIds,
	]);

	const handleRefreshMap = useCallback(async () => {
		if (mapState?.loading) return;
		const run =
			onRefreshMap ??
			defaults?.fetchMap ??
			(async (body: Record<string, unknown> | null) => {
				const mod = await import("@shared/api/local-operator/location-api");
				if (!body) throw new Error("no staticmap geometry");
				return mod.fetchStaticMapObjectUrl(body);
			});
		const prevUrl = mapState?.url ?? null;
		setMapOverride({
			entryKey: key,
			url: prevUrl ?? "",
			loading: true,
			failed: false,
		});
		try {
			const url = await run(staticMapBody);
			const prevOwned = prevUrl && ownedBlobUrlsRef.current.has(prevUrl);
			if (prevOwned) {
				URL.revokeObjectURL(prevUrl);
				ownedBlobUrlsRef.current.delete(prevUrl);
			}
			if (url.startsWith("blob:")) ownedBlobUrlsRef.current.add(url);
			setMapOverride({ entryKey: key, url, loading: false, failed: false });
		} catch {
			setMapOverride({
				entryKey: key,
				url: prevUrl ?? "",
				loading: false,
				failed: true,
			});
		}
	}, [defaults, key, mapState, onRefreshMap, staticMapBody]);

	const brandColor = dark ? "#FFFFFF" : "#5E5E5E";
	const showAttribution = view.state !== "stub";
	const aspectW = view.mapImageAspectW ?? 960;
	const aspectH = view.mapImageAspectH ?? 520;
	const showMapRegion = view.state === "ready" || view.state === "empty";

	return (
		<div
			data-places-card={view.state}
			data-tts-safe="false"
			className="flex w-full flex-col gap-2"
		>
			{view.state === "pending" ? (
				<div
					data-places-pending
					className="flex flex-wrap items-center gap-2 rounded-lg border border-hairline bg-surface px-3 py-2.5"
				>
					<MapPin
						aria-hidden="true"
						className="size-4 shrink-0 text-ink-muted"
					/>
					<span className="text-body-sm text-ink">
						{view.progressLabel ??
							view.targetLabel ??
							t("ui.places.pending_waiting_consent")}
					</span>
					{view.targetLabel &&
					!(view.progressLabel ?? "").includes(view.targetLabel) ? (
						<span className="text-meta text-ink-muted">
							({view.targetLabel})
						</span>
					) : null}
					<span
						data-places-elapsed
						className="ml-auto rounded-sm bg-sunken px-1.5 py-0.5 text-meta tabular-nums text-ink-muted"
					>
						{t("ui.places.elapsed_seconds", {
							seconds: String(Math.round(shownElapsedS)),
						})}
					</span>
					{view.progress?.phase && view.progress.phase !== "waiting_consent" ? (
						<span className="sr-only">{view.progress.phase}</span>
					) : null}
					{onCancelPending && view.requestId ? (
						<Button
							type="button"
							size="sm"
							variant="ghost"
							onClick={() => onCancelPending(view.requestId as string)}
						>
							{t("ui.places.cancel_pending")}
						</Button>
					) : null}
				</div>
			) : null}

			{view.state === "error" ? (
				<div data-places-error className="py-0.5 text-body text-ink">
					{view.message ?? t("ui.places.error_fallback")}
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
					<p className="text-meta text-ink-muted">{t("ui.places.stub_hint")}</p>
					<div className="flex flex-wrap items-center gap-3">
						<Button
							type="button"
							size="sm"
							variant="secondary"
							disabled={currentRefresh.refreshing}
							data-places-refresh
							onClick={() => void handleRefreshDetails()}
						>
							{currentRefresh.refreshing
								? t("ui.places.refreshing")
								: t("ui.places.refresh_details", { brand: GOOGLE_MAPS_BRAND })}
						</Button>
						<span className="text-meta text-ink-muted" data-places-estimate>
							{t("ui.places.price_per_place_estimate", {
								amount: `~${formatUsd(PRO_REFRESH_ESTIMATE_USD)}`,
							})}
						</span>
					</div>
					{currentRefresh.failed ? (
						<p data-places-refresh-error className="text-meta text-danger">
							{t("ui.places.refresh_error")}
						</p>
					) : null}
				</div>
			) : null}

			{showAttribution ? (
				<div
					data-places-google-container
					className="flex flex-col overflow-hidden rounded-lg border border-hairline bg-surface"
				>
					{showMapRegion &&
					(mapSrc || view.hasMapImage || staticMapBody || onRefreshMap) ? (
						<div data-places-map-frame className="relative w-full bg-sunken">
							{mapSrc ? (
								<img
									src={mapSrc}
									alt={t("ui.places.map_alt")}
									data-places-map
									style={{
										objectFit: "contain",
										aspectRatio: `${aspectW} / ${aspectH}`,
										maxHeight: 320,
									}}
									className="block w-full"
								/>
							) : (
								<div
									style={{
										aspectRatio: `${aspectW} / ${aspectH}`,
										maxHeight: 320,
									}}
									className="flex w-full items-center justify-center text-meta text-ink-muted"
								>
									{mapState?.loading
										? t("ui.places.refreshing_map")
										: t("ui.places.map_unavailable")}
								</div>
							)}
							{showMapRefresh ? (
								<div className="flex justify-end px-2 pt-1 pb-1">
									<Button
										type="button"
										size="sm"
										variant="ghost"
										disabled={Boolean(mapState?.loading)}
										onClick={() => void handleRefreshMap()}
									>
										{mapState?.loading
											? t("ui.places.refreshing_map")
											: t("ui.places.refresh_map")}
									</Button>
								</div>
							) : null}
							{mapState?.failed ? (
								<p className="px-2 pb-1 text-meta text-danger">
									{t("ui.places.refresh_error")}
								</p>
							) : null}
						</div>
					) : null}

					{view.state === "empty" ? (
						<p className="px-3 pt-2.5 text-body-sm text-ink-muted">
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

					<div
						data-places-attribution
						className="mt-auto flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-hairline px-3 py-1.5"
						style={{ backgroundColor: dark ? "#1F1F1F" : "#FFFFFF" }}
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
							<a
								key={provider.uri}
								href={provider.uri}
								target="_blank"
								rel="noopener noreferrer"
								className="text-xs text-ink-muted underline-offset-2 hover:underline"
							>
								{provider.name}
							</a>
						))}
					</div>
				</div>
			) : null}

			{view.accuracyNote ? (
				<p data-places-accuracy-note className="text-meta text-ink-muted">
					{view.accuracyNote}
				</p>
			) : null}

			{view.warnings.length > 0 ? (
				<div data-places-warnings className="flex flex-col gap-1.5">
					{Array.from(new Set(view.warnings)).map((warning) => (
						<Alert
							key={warning}
							variant="warning"
							icon={null}
							className="py-2 text-meta"
						>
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
						<span className="text-ink-dim">({view.costBreakdownText})</span>
					) : null}
				</div>
			) : null}
		</div>
	);
}
