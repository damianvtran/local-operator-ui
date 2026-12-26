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
	height = 980,
}: {
	records: TranscriptRecord[];
	height?: number;
}) {
	const containerRef = useRef<HTMLDivElement>(null);
	return (
		<div
			ref={containerRef}
			className="overflow-y-auto bg-canvas p-6"
			style={{ width: 780, height }}
		>
			<CanonicalTranscript
				transcript={transcriptOf(records)}
				frontend={null}
				attachmentScope={null}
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
					{ phase: "running", images: [], endedAt: null },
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
				placesRecord({
					...BASE_DETAILS,
					state: "empty",
					results: [],
					map_image: null,
					cost: { amount_usd: 0.032, basis: "billed" },
				}),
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
