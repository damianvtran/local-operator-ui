/**
 * `PlacesCard` stories — Core Services Phase 1 (P3 §8 / P5 §14).
 *
 * Most stories render the REAL `CanonicalTranscript` from `TranscriptRecord`s
 * (the convention `image-gen-card.stories.tsx` sets) so `isPlacesTool` mount,
 * reducer state and `PlacesCard` all run together.
 *
 * Map fixture note: `places-map-preview-fixture.png` is the real `960×520`
 * (`size=480x260&scale=2`) Static Maps preview embedded in the project's
 * design mockup (`01-web-places-card-light.svg`), with Google's own bottom-left
 * logo and bottom-right `Map data` attribution strip intact. Rendered via
 * inline `TranscriptImage.data` (the live attachment path through
 * `useAttachmentUrl`) — no network, no paid map fetch on mount.
 */

import type { Meta, StoryObj } from "@storybook/react";
import { useRef } from "react";
import mapFixtureUrl from "../../../assets/places-map-preview-fixture.png?inline";
import "../../../styles/index.css";
import { MessageContainer } from "../components/message-item/message-container";
import { CanonicalTranscript } from "./canonical-transcript";
import { PlacesCard } from "./places-card";
import { WALK_WARNING } from "./places-card-model";
import type { TranscriptRecord, TranscriptState } from "./transcript-reducer";

const MAP_B64 = mapFixtureUrl.slice(mapFixtureUrl.indexOf(",") + 1);
const TS = 1_790_000_000_000;

type ToolRecord = Extract<TranscriptRecord, { kind: "tool" }>;

function placesRecord(
	details: Record<string, unknown> | null,
	over: Partial<ToolRecord> = {},
): ToolRecord {
	return {
		kind: "tool",
		id: over.id ?? "tool:places-1",
		ts: TS,
		toolCallId: over.toolCallId ?? "places-1",
		toolName: "places",
		intent: null,
		args: { action: "nearby" },
		phase: "done",
		argumentBytes: 0,
		output: null,
		isError: false,
		notRunReason: null,
		notRunKind: null,
		neverSent: false,
		durationS: null,
		startedAt: TS,
		endedAt: TS + 1200,
		images: over.images ?? [
			{
				id: "tool:places-1:0",
				data: MAP_B64,
				attachment: null,
				mimeType: "image/png",
			},
		],
		added: 0,
		removed: 0,
		diff: null,
		stopped: false,
		details,
		...over,
	};
}

function transcriptOf(records: TranscriptRecord[]): TranscriptState {
	return {
		records,
		index: new Map(records.map((record, position) => [record.id, position])),
		generation: 1,
		compacting: false,
		compactingSince: 0,
		viewEpoch: 0,
		oldestId: null,
		oldestTs: 0,
		hasMore: false,
		argsByCall: new Map(),
	};
}

function TranscriptFrame({
	records,
	height = 1120,
	sessionId = null,
}: {
	records: TranscriptRecord[];
	height?: number;
	sessionId?: string | null;
}) {
	const containerRef = useRef<HTMLDivElement>(null);
	return (
		<div
			ref={containerRef}
			className="w-full overflow-y-auto bg-canvas p-3 sm:p-6"
			style={{ maxWidth: 780, height }}
		>
			<CanonicalTranscript
				transcript={transcriptOf(records)}
				frontend={null}
				attachmentScope={sessionId ? { sessionId, childId: null } : null}
				gate={null}
				waiting={false}
				starting={false}
				startingAfterId={null}
				loadingOlder={false}
				onLoadOlder={async () => true}
				containerRef={containerRef}
				isSmallView={false}
				status="live"
				failure={null}
				awaitingHydration={false}
				onReconnect={() => {}}
				stopping={false}
			/>
		</div>
	);
}

// Deliberately NOT distance-sorted: row 2 is farther than row 1 so rank-order
// preservation (ToS §3.2.3(g)) is visible in every screenshot.
const RICH_RESULTS = [
	{
		id: "ChIJcafe001",
		place_id: "ChIJcafe001",
		name: "Pilot Coffee Roasters",
		short_address: "650 King St W",
		address: "650 King St W, Toronto, ON, Canada",
		primary_type: "cafe",
		maps_uri: "https://maps.google.com/?cid=10101",
		maps_directions_url:
			"https://www.google.com/maps/dir/?api=1&destination_place_id=ChIJcafe001&travelmode=driving",
		rating: 4.6,
		review_count: 812,
		price_level: "$$",
		open_now: true,
		travel: {
			mode: "WALK",
			duration_seconds: 600,
			duration_human: "10 min",
			distance_meters: 720,
		},
	},
	{
		id: "ChIJcafe002",
		place_id: "ChIJcafe002",
		name: "Boxcar Social",
		short_address: "3 Temperance St",
		address: "3 Temperance St, Toronto, ON, Canada",
		rating: 4.5,
		review_count: 1420,
		price_level: "$$",
		open_now: false,
		distance_meters: 1350,
		distance_label: "1.35 km straight-line",
	},
	{
		id: "ChIJcafe003",
		place_id: "ChIJcafe003",
		name: "Dineen Coffee",
		short_address: "140 Yonge St",
		maps_uri: "https://www.google.com/maps?cid=303",
		distance_meters: 950,
		distance_label: "0.95 km straight-line",
		// rating / price_level / open_now omitted -> pills must not render.
	},
];

const BASE_DETAILS: Record<string, unknown> = {
	kind: "places_card",
	version: 1,
	action: "nearby",
	state: "ready",
	status: "ok",
	location_origin: "device_gps",
	origin_kind: "device_gps",
	warnings: [],
	tts_safe: false,
	voice_hint:
		"Show visually with Google Maps attribution. Do not read place details or travel times aloud.",
	cost: {
		amount_usd: 0.037,
		basis: "billed",
		price_version: "maps-rates@2026-12-26",
		items: [
			{ sku_id: "places-nearby", amount_usd: 0.035 },
			{ sku_id: "3C2D-B525-2E5F", amount_usd: 0.002 },
		],
	},
	attribution: "Google Maps",
	data_providers: [
		{
			name: "TripAdvisor",
			uri: "https://www.google.com/maps/about/attribution",
		},
	],
	map_image: { digest: "a".repeat(64), aspect_w: 960, aspect_h: 520 },
	card_stub: false,
	place_ids: RICH_RESULTS.map((r) => r.place_id),
};

const meta: Meta = {
	title: "Chat/Canonical/PlacesCard",
	parameters: { layout: "padded" },
};
export default meta;

type Story = StoryObj;

export const NearbyRich: Story = {
	render: () => (
		<TranscriptFrame
			records={[
				placesRecord({
					...BASE_DETAILS,
					results: RICH_RESULTS,
				}),
			]}
		/>
	),
};

export const WalkWarningAndRoutes: Story = {
	render: () => (
		<TranscriptFrame
			height={880}
			records={[
				placesRecord({
					...BASE_DETAILS,
					action: "route",
					results: [],
					warnings: [WALK_WARNING],
					routes: [
						{
							mode: "WALK",
							distance_meters: 1466,
							distance_km: 1.5,
							distance_mi: 0.9,
							duration_seconds: 402,
							duration_human: "7 min",
							maps_directions_url:
								"https://www.google.com/maps/dir/?api=1&destination_place_id=ChIJcafe001&travelmode=walking",
							traffic: false,
						},
						{
							mode: "DRIVE",
							distance_meters: 1820,
							distance_km: 1.8,
							distance_mi: 1.1,
							duration_seconds: 240,
							duration_human: "4 min",
							duration_seconds_static: 195,
							maps_directions_url:
								"https://www.google.com/maps/dir/?api=1&destination_place_id=ChIJcafe001&travelmode=driving",
							traffic: true,
						},
						{
							mode: "TRANSIT",
							distance_km: 2.1,
							duration_human: "18 min",
						},
					],
					cost: { amount_usd: 0.01, basis: "billed" },
				}),
			]}
		/>
	),
};

export const DarkVariant: Story = {
	args: { theme: "localOperatorDark" },
	render: () => (
		<TranscriptFrame
			records={[
				placesRecord({
					...BASE_DETAILS,
					results: RICH_RESULTS,
					action: "details",
				}),
			]}
		/>
	),
	decorators: [
		(StoryFn) => {
			// Ensure root `.dark` + `data-theme` applied synchronously for brand ink.
			if (typeof document !== "undefined") {
				document.documentElement.classList.add("dark");
				document.documentElement.dataset.theme = "localOperatorDark";
			}
			return <StoryFn />;
		},
	],
};

export const PendingLocation: Story = {
	render: () => (
		<TranscriptFrame
			height={360}
			sessionId="abcdef123456"
			records={[
				placesRecord(
					{
						kind: "places_card",
						version: 1,
						action: "nearby",
						state: "pending",
						target_label: "Damian’s iPhone",
						request_id: "b".repeat(32),
						tts_safe: false,
						location_progress: {
							phase: "awaiting_os_permission",
							elapsed_s: 4,
							target_label: "Damian’s iPhone",
							request_id: "b".repeat(32),
						},
					},
					{
						phase: "running",
						images: [],
						endedAt: null,
						startedAt: Date.now() - 4000,
					},
				),
			]}
		/>
	),
};

const STUB_PLACE_IDS = ["ChIJstub01", "ChIJstub02", "ChIJstub03"];

const stubDetails: Record<string, unknown> = {
	kind: "places_card",
	version: 1,
	action: "nearby",
	state: "stub",
	card_stub: true,
	place_ids: STUB_PLACE_IDS,
	count: STUB_PLACE_IDS.length,
	results: [],
	routes: [],
	warnings: [],
	tts_safe: false,
	cost: { amount_usd: 0.035, basis: "billed" },
};

export const StubCard: Story = {
	render: () => (
		<TranscriptFrame
			height={320}
			records={[
				placesRecord(stubDetails, {
					images: [],
				}),
			]}
		/>
	),
};

/** Interactive refresh mounted with a mocked `serve` details callback so a
 * reviewer (or geometry rig) can click `Refresh` and observe local state only. */
export const StubCardInteractiveRefresh: Story = {
	render: () => {
		const entry = placesRecord(stubDetails, { images: [] });
		const onFetchDetails = async (placeId: string) => {
			await new Promise((resolve) => setTimeout(resolve, 250));
			return {
				results: [
					{
						place_id: placeId,
						name: `Live place ${placeId.slice(-2)}`,
						short_address: "123 King St W",
						maps_uri: "https://www.google.com/maps?cid=9001",
					},
				],
				cost: { amount_usd: 0.017, basis: "billed" },
			};
		};
		return (
			<div className="bg-canvas p-6" style={{ width: 780 }}>
				<MessageContainer isUser={false} isSmallView={false}>
					<PlacesCard
						entry={entry}
						scope={null}
						onFetchDetails={onFetchDetails}
					/>
				</MessageContainer>
			</div>
		);
	},
};

export const NetworkApproxAccuracyNote: Story = {
	render: () => (
		<TranscriptFrame
			height={720}
			records={[
				placesRecord({
					...BASE_DETAILS,
					origin_kind: "network_approx",
					location_origin: "approximate_network",
					accuracy_note:
						"Estimated from network location and may not reflect where you are. Tell me a neighborhood or city for exact results.",
					results: [
						{
							place_id: "ChIJapprox1",
							name: "Harbourfront Bakery",
							short_address: "200 Queens Quay W",
							distance_meters: 1200,
							distance_label: "1.2 km straight-line",
						},
					],
					map_image: null,
				}),
			]}
		/>
	),
};

export const EmptyBilledAndErrorVerbatim: Story = {
	render: () => (
		<TranscriptFrame
			height={560}
			records={[
				placesRecord(
					{
						...BASE_DETAILS,
						state: "empty",
						results: [],
						map_image: null,
						cost: { amount_usd: 0.032, basis: "billed" },
					},
					{ images: [] },
				),
				placesRecord(
					{
						kind: "places_card",
						version: 1,
						action: "nearby",
						state: "error",
						status: "location_declined",
						message:
							"Location sharing wasn’t enabled. Offer to search around a named neighborhood or address.",
						results: [],
						warnings: [],
						tts_safe: false,
					},
					{ id: "tool:places-err", toolCallId: "places-err", images: [] },
				),
			]}
		/>
	),
};

function fixturePngBlobUrl(): string {
	const binary = atob(MAP_B64);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return URL.createObjectURL(new Blob([bytes], { type: "image/png" }));
}

/** Live pending with a deterministic Cancel responder so story clicks exercise
 * real `aria-busy` / `"Cancelling…"` / settled feedback without a daemon. */
export const PendingLocationCancelFeedback: Story = {
	render: () => {
		const entry = placesRecord(
			{
				kind: "places_card",
				version: 1,
				action: "nearby",
				state: "pending",
				target_label: "Damian’s iPhone",
				request_id: "b".repeat(32),
				tts_safe: false,
				location_progress: {
					phase: "awaiting_os_permission",
					elapsed_s: 4,
					target_label: "Damian’s iPhone",
					request_id: "b".repeat(32),
				},
			},
			{ phase: "running", images: [], endedAt: null },
		);
		const onCancelPending = async () => {
			await new Promise((resolve) => setTimeout(resolve, 900));
			return { status: 200, body: { ok: true } };
		};
		return (
			<div className="bg-canvas p-6" style={{ width: 680 }}>
				<MessageContainer isUser={false} isSmallView={false}>
					<PlacesCard
						entry={entry}
						scope={{ sessionId: "abcdef123456", childId: null }}
						isRunning={true}
						onCancelPending={onCancelPending}
					/>
				</MessageContainer>
			</div>
		);
	},
};

/** Terminal `location_pending` tool result (tool row settled, `isRunning` false):
 * calm awaiting-location copy, no Cancel, no live clock, no empty Google bar. */
export const SettledAwaitingLocation: Story = {
	render: () => (
		<TranscriptFrame
			height={360}
			records={[
				placesRecord(
					{
						kind: "places_card",
						version: 1,
						action: "nearby",
						state: "pending",
						status: "location_pending",
						target_label: "Damian’s iPhone",
						request_id: "b".repeat(32),
						message: "Location request is still pending and did not complete.",
						instruction: "Offer to search around a named neighborhood.",
						results: [],
						warnings: [],
						tts_safe: false,
					},
					{ phase: "done", images: [], endedAt: TS + 30_000 },
				),
			]}
		/>
	),
};

/** Real LOP `location_declined` details carrying model imperative text in
 * `message`/`instruction`: card renders status-keyed human copy only. */
export const LocationDeclinedLop: Story = {
	render: () => (
		<TranscriptFrame
			height={420}
			records={[
				placesRecord(
					{
						kind: "places_card",
						version: 1,
						action: "nearby",
						state: "error",
						status: "location_declined",
						is_error: false,
						instruction:
							"Offer to search around a named neighborhood. Ask the user to allow location.",
						message:
							"Location sharing wasn’t enabled. Offer to search around a named neighborhood or address, or mention they can tap Allow next time.",
						results: [],
						warnings: [],
						tts_safe: false,
					},
					{
						id: "tool:places-declined-lop",
						toolCallId: "places-declined-lop",
						images: [],
					},
				),
			]}
		/>
	),
};

export const NearbyRichRefreshSuccess: Story = {
	render: () => {
		const entry = placesRecord(
			{
				...BASE_DETAILS,
				results: RICH_RESULTS,
				map_image: {
					digest: "c".repeat(32),
					center: { lat: 43.6532, lng: -79.3832 },
					zoom: 14,
					aspect_w: 960,
					aspect_h: 520,
				},
			},
			{
				images: [
					{
						id: "tool:places-1:0",
						data: MAP_B64,
						attachment: null,
						mimeType: "image/png",
					},
				],
			},
		);
		const onRefreshMap = async () => {
			await new Promise((resolve) => setTimeout(resolve, 350));
			return fixturePngBlobUrl();
		};
		return (
			<div className="bg-canvas p-6" style={{ width: 780 }}>
				<MessageContainer isUser={false} isSmallView={false}>
					<PlacesCard
						entry={entry}
						scope={{ sessionId: "abcdef123456", childId: null }}
						isRunning={false}
						onRefreshMap={onRefreshMap}
					/>
				</MessageContainer>
			</div>
		);
	},
};

export const NearbyRichRefreshFailure: Story = {
	render: () => {
		const entry = placesRecord(
			{
				...BASE_DETAILS,
				results: RICH_RESULTS,
				map_image: {
					digest: "c".repeat(32),
					center: { lat: 43.6532, lng: -79.3832 },
					zoom: 14,
					aspect_w: 960,
					aspect_h: 520,
				},
			},
			{
				images: [
					{
						id: "tool:places-1:0",
						data: MAP_B64,
						attachment: null,
						mimeType: "image/png",
					},
				],
			},
		);
		const onRefreshMap = async (): Promise<string> => {
			await new Promise((resolve) => setTimeout(resolve, 350));
			throw new Error("Simulated Static Maps relay failure");
		};
		return (
			<div className="bg-canvas p-6" style={{ width: 780 }}>
				<MessageContainer isUser={false} isSmallView={false}>
					<PlacesCard
						entry={entry}
						scope={{ sessionId: "abcdef123456", childId: null }}
						isRunning={false}
						onRefreshMap={onRefreshMap}
					/>
				</MessageContainer>
			</div>
		);
	},
};

export const NarrowLongStrings390: Story = {
	render: () => (
		<div className="w-full bg-canvas p-3">
			<MessageContainer isUser={false} isSmallView={false}>
				<PlacesCard
					entry={placesRecord(
						{
							...BASE_DETAILS,
							action: "details",
							results: [
								{
									place_id: "ChIJlong01",
									name: "https://verylongunbrokendomainnameexampleforsubdomainsthatoverflow.example-coffee-shop.com/",
									short_address:
										"717 Bay Street North Unit 1402, Longdistrict-Neighbourhood-Without-Spaces Toronto, ON M5H 2A1 Canada",
									address:
										"717 Bay Street North Unit 1402, Longdistrict-Neighbourhood-Without-Spaces Toronto, ON M5H 2A1 Canada",
									website:
										"https://www.subdomain-averylongunbrokendomainnameforexamplewithoutanyhyphensatall.example.com/path/with/verylongsegments1234567890",
									rating: 4.6,
									review_count: 812,
									price_level: "PRICE_LEVEL_MODERATE",
									open_now: true,
									travel: { mode: "WALK", duration_seconds: 600 },
								},
							],
							warnings: [WALK_WARNING],
						},
						{ images: [] },
					)}
					scope={null}
					isRunning={false}
				/>
			</MessageContainer>
		</div>
	),
};

export const ArabicNearby: Story = {
	render: () => (
		<TranscriptFrame
			height={1250}
			records={[
				placesRecord({
					...BASE_DETAILS,
					results: [
						{
							place_id: "ChIJcafe001",
							name: "Pilot Coffee Roasters",
							short_address: "245 Queen St W",
							rating: 4.6,
							review_count: 812,
							price_level: "$$",
							open_now: true,
							distance_meters: 1350,
							distance_label: "1.35 km straight-line",
						},
						...RICH_RESULTS.slice(1),
					],
				}),
			]}
		/>
	),
};
