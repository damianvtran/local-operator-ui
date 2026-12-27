import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

/**
 * Pure model + reducer + collapse + `desktopEndpoint` tests for the `places`
 * card and its transport ops. Runs via `scripts/run-desktop-tests.mjs` (and CI's
 * derived `scripts/**\/\*.test.mjs` inventory — house `.test.mjs` convention).
 */
const bundle = await build({
	stdin: {
		contents: [
			'export * from "./src/renderer/src/features/chat/canonical/places-card-model";',
			'export { preferPlacesToolDetails, preferToolResultDetails } from "./src/renderer/src/features/chat/components/trace/tool-result-details";',
			'export { EMPTY_TRANSCRIPT, applyEvent } from "./src/renderer/src/features/chat/canonical/transcript-reducer";',
			'export { ownsMaterialArtifact, ownsPlacesCard, isTraceFoldable, collapsePlan } from "./src/renderer/src/features/chat/canonical/turn-collapse-model";',
			'export { desktopEndpoint, desktopRequestSchema, mapsStaticMapRequestSchema } from "./src/shared/desktop-contract";',
		].join("\n"),
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	alias: {
		"@renderer": "./src/renderer/src",
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
		"@assets": "./src/renderer/src/assets",
	},
	define: { "import.meta.env": "{}" },
});

const m = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

const {
	GOOGLE_MAPS_BRAND,
	MAX_REFRESH_PLACE_IDS,
	PLACE_ID_RE,
	WALK_WARNING,
	buildStaticMapBody,
	desktopEndpoint,
	desktopRequestSchema,
	mapsStaticMapRequestSchema,
	progressPhaseLabelForTest,
	placesCardViewFromDetails,
	isAllowedGoogleMapsUrl,
	isPlacesTool,
	isTraceFoldable,
	keylessDirectionsUrl,
	locationProgressFrom,
	normalizeDetailsRefreshItem,
	ownsMaterialArtifact,
	ownsPlacesCard,
	collapsePlan,
	placesCardModel,
	preferToolResultDetails,
	travelModeQueryParam,
	EMPTY_TRANSCRIPT,
	applyEvent,
} = m;

const baseDetails = (over = {}) => ({
	kind: "places_card",
	version: 1,
	action: "nearby",
	state: "ready",
	status: "ok",
	origin_kind: "device_gps",
	location_origin: "device_gps",
	results: [],
	routes: [],
	warnings: [],
	tts_safe: false,
	...over,
});

const entryOf = (details, over = {}) => ({
	id: "tool:p1",
	toolName: "places",
	phase: "done",
	images: [],
	details,
	...over,
});

test("isPlacesTool and brand/WALK constants are exact", () => {
	assert.equal(isPlacesTool("places"), true);
	assert.equal(isPlacesTool("Places"), false);
	assert.equal(isPlacesTool("maps_nearby"), false);
	assert.equal(isPlacesTool(undefined), false);
	assert.equal(GOOGLE_MAPS_BRAND, "Google Maps");
	assert.equal(
		WALK_WARNING,
		"Walking routes are in beta and may miss clear sidewalks or pedestrian paths.",
	);
});

test("URL allowlist enforces https + google.com / *.google.com only", () => {
	for (const bad of [
		"https://evilgoogle.com/maps",
		"https://javascript:alert(1)",
		"javascript:alert(1)",
		"data:text/html,<b>x</b>",
		"http://www.google.com/maps",
		"http://maps.google.com/",
		"https://notgoogle.com/maps",
		"https://google.com.evil.test/maps",
		"https://maps.app.goo.gl/abc", // P3 rule is *.google.com only (goo.gl excluded)
		"https://user:pass@www.google.com/maps",
		"",
		null,
		undefined,
	]) {
		assert.equal(isAllowedGoogleMapsUrl(bad), false, String(bad));
	}
	for (const good of [
		"https://www.google.com/maps/dir/?api=1",
		"https://maps.google.com/?cid=123",
		"https://google.com/maps",
	]) {
		assert.equal(isAllowedGoogleMapsUrl(good), true, good);
	}
});

test("keyless directions fallback maps travelmode explicitly, never mode.toLowerCase()", () => {
	assert.equal(travelModeQueryParam("DRIVE"), "driving");
	assert.equal(travelModeQueryParam("WALK"), "walking");
	assert.equal(travelModeQueryParam("BICYCLE"), "bicycling");
	assert.equal(travelModeQueryParam("TRANSIT"), "transit");
	const url = keylessDirectionsUrl("ChIJabc", "BICYCLE");
	assert.ok(url.startsWith("https://www.google.com/maps/dir/?api=1"));
	assert.ok(url.includes("destination_place_id=ChIJabc"));
	assert.ok(url.includes("travelmode=bicycling"));
	assert.ok(!url.includes("key="));
});

test("rank order is preserved verbatim and never re-sorted", () => {
	const view = placesCardModel(
		entryOf(
			baseDetails({
				results: [
					{ place_id: "P3", name: "Third popularity", rating: 4.1 },
					{ place_id: "P1", name: "Highest rated", rating: 4.9 },
					{ place_id: "P2", name: "Middle", rating: 4.4 },
				],
			}),
		),
	);
	assert.deepEqual(
		view.places.map((p) => p.placeId),
		["P3", "P1", "P2"],
	);
});

test("omission rules: rating, review_count, price_level, open_now", () => {
	const view = placesCardModel(
		entryOf(
			baseDetails({
				results: [
					{ place_id: "A", name: "A", review_count: 500 }, // no rating -> no review_count
					{
						place_id: "B",
						name: "B",
						rating: 4.5,
						review_count: 1234,
						price_level: "",
						open_now: "true",
					},
					{
						place_id: "C",
						name: "C",
						rating: 4.7,
						price_level: "PRICE_LEVEL_UNSPECIFIED",
						open_now: false,
					},
					{ place_id: "D", name: "D", price_level: "$$", open_now: true },
				],
			}),
		),
	);
	const [a, b, c, d] = view.places;
	assert.equal(a.ratingText, null);
	assert.equal(a.reviewCountText, null);
	assert.equal(b.ratingText, "4.5");
	assert.equal(b.reviewCountText, "1,234");
	assert.equal(b.priceLevel, null);
	assert.equal(b.openNow, null);
	assert.equal(c.priceLevel, null);
	assert.equal(c.openNow, false);
	assert.equal(d.priceLevel, "$$");
	assert.equal(d.openNow, true);
});

test("travel chip wins; otherwise straight-line labelled; network_approx suppresses straight-line distance", () => {
	const v = placesCardModel(
		entryOf(
			baseDetails({
				results: [
					{
						place_id: "A",
						name: "A",
						travel: { mode: "WALK", duration_human: "12 min" },
						distance_label: "0.9 km straight-line",
					},
					{ place_id: "B", name: "B", distance_label: "0.9 km straight-line" },
					{ place_id: "C", name: "C", distance_label: "1.4 km" },
				],
			}),
		),
	);
	assert.equal(v.places[0].distanceChipText, "Walk · 12 min");
	assert.equal(v.places[0].travelChipText, "Walk · 12 min");
	assert.equal(v.places[0].travelText, "12 min");
	assert.equal(v.places[1].travelText, null);
	assert.ok(v.places[1].distanceChipText.includes("straight-line"));
	assert.ok(v.places[2].distanceChipText.includes("straight-line"));

	const approx = placesCardModel(
		entryOf(
			baseDetails({
				origin_kind: "network_approx",
				location_origin: "approximate_network",
				results: [
					{
						place_id: "X",
						name: "X",
						distance_meters: 500,
						distance_label: "0.5 km straight-line",
					},
				],
			}),
		),
	);
	assert.equal(approx.networkApprox, true);
	assert.equal(approx.places[0].straightLineText, null);
	assert.equal(approx.places[0].distanceChipText, null);
	assert.ok(approx.accuracyNote && approx.accuracyNote.length > 10);
});

test("cost footer: exact billed cost, multi-item breakdown, error omits cost, empty $0.032 never $0", () => {
	const ready = placesCardModel(
		entryOf(
			baseDetails({
				results: [{ place_id: "A", name: "A" }],
				cost: {
					amount_usd: 0.037,
					basis: "billed",
					items: [
						{ sku_id: "a", amount_usd: 0.035 },
						{ sku_id: "b", amount_usd: 0.002 },
					],
				},
			}),
		),
	);
	assert.equal(ready.costText, "Cost $0.037");
	assert.ok(ready.costBreakdownText?.includes("$0.035 + $0.002"));

	const empty = placesCardModel(
		entryOf(baseDetails({ state: "empty", results: [], cost_usd: 0.032 })),
	);
	assert.equal(empty.state, "empty");
	assert.equal(empty.costText, "Cost $0.032");

	const err = placesCardModel(
		entryOf(
			baseDetails({
				state: "error",
				message: "Location sharing wasn't enabled. Try a named neighborhood.",
				cost_usd: 0.05,
			}),
			{ isError: true },
		),
	);
	assert.equal(err.state, "error");
	assert.equal(
		err.message,
		"Location sharing wasn't enabled. Try a named neighborhood.",
	);
	assert.equal(err.costText, null);
	assert.equal(err.costAmountUsd, null);
});

test("WALK warnings verbatim, non-WALK never invented, ttsSafe always false, data_providers safe-only", () => {
	const withWalk = placesCardModel(
		entryOf(
			baseDetails({
				warnings: [WALK_WARNING],
				tts_safe: true,
				data_providers: [
					{ name: "Provider A", uri: "https://www.google.com/maps/p/a" },
					{ provider: "Provider B", uri: "https://maps.google.com/p/b" },
					{ name: "Evil", uri: "https://evilgoogle.com/x" },
					{ name: "NoUri" },
				],
			}),
		),
	);
	assert.deepEqual(withWalk.warnings, [WALK_WARNING]);
	assert.equal(withWalk.ttsSafe, false);
	// N3: mandatory attribution providers are NEVER dropped — missing/non-https uri
	// renders as plain text (`uri: null`), valid https uri links.
	assert.deepEqual(withWalk.dataProviders, [
		{ name: "Provider A", uri: "https://www.google.com/maps/p/a" },
		{ name: "Provider B", uri: "https://maps.google.com/p/b" },
		{ name: "Evil", uri: "https://evilgoogle.com/x" },
		{ name: "NoUri", uri: null },
	]);

	const noWalk = placesCardModel(entryOf(baseDetails({ warnings: [] })));
	assert.deepEqual(noWalk.warnings, []);
});

test("pending state reads canonical location_progress AND partial.location_progress defensively", () => {
	for (const key of ["canonical", "partial"]) {
		const lp = {
			phase: "awaiting_os_permission",
			elapsed_s: 3.2,
			target_label: "Damian's iPhone",
			request_id: "r".repeat(32),
		};
		const details =
			key === "canonical"
				? baseDetails({
						state: "pending",
						location_progress: lp,
						request_id: lp.request_id,
						target_label: lp.target_label,
					})
				: baseDetails({
						state: "pending",
						partial: { location_progress: lp },
						target_label: lp.target_label,
					});
		const view = placesCardModel(entryOf(details, { phase: "running" }));
		assert.equal(view.state, "pending");
		assert.ok(view.progress);
		assert.ok(view.progressLabel.includes("Damian's iPhone"));
		assert.equal(view.requestId, lp.request_id);
		assert.ok(locationProgressFrom(details));
	}
});

test("stub state exposes placeCount and placeIds; directions URL keyless fallback uses placeId", () => {
	const view = placesCardModel(
		entryOf(
			baseDetails({
				state: "stub",
				card_stub: true,
				results: [],
				place_ids: ["ChIJ1", "ChIJ2", "ChIJ3"],
			}),
		),
	);
	assert.equal(view.state, "stub");
	assert.equal(view.cardStub, true);
	assert.equal(view.placeCount, 3);
	assert.deepEqual(view.placeIds, ["ChIJ1", "ChIJ2", "ChIJ3"]);

	const rich = placesCardModel(
		entryOf(
			baseDetails({
				action: "details",
				results: [
					{
						place_id: "ChIJx",
						name: "X",
						maps_directions_url: "https://evilgoogle.com/maps",
						maps_uri: "https://evilgoogle.com/maps",
						phone: "+1 416-555-0100",
						website: "https://cafe.example.com/",
					},
				],
			}),
		),
	);
	assert.ok(
		rich.places[0].directionsUrl.startsWith("https://www.google.com/maps/dir/"),
	);
	assert.ok(
		rich.places[0].mapsUri.startsWith("https://www.google.com/maps/search/"),
	);
	assert.equal(rich.places[0].phone, "+1 416-555-0100");
	assert.equal(rich.places[0].websiteUrl, "https://cafe.example.com/");

	const nearbyPhone = placesCardModel(
		entryOf(
			baseDetails({
				action: "nearby",
				results: [{ place_id: "P", phone: "+1 416" }],
			}),
		),
	);
	assert.equal(nearbyPhone.places[0].phone, null);
});

test("turn collapse and action folds never hide places cards (ownsMaterialArtifact, isTraceFoldable, collapsePlan)", () => {
	for (const phase of ["running", "done"]) {
		const rec = (id, toolName, details) => ({
			kind: "tool",
			id,
			ts: 1,
			toolCallId: id,
			toolName,
			intent: null,
			args: null,
			phase,
			argumentBytes: 0,
			output: null,
			isError: false,
			notRunReason: null,
			notRunKind: null,
			neverSent: false,
			durationS: null,
			startedAt: 1,
			endedAt: null,
			images: [],
			added: 0,
			removed: 0,
			diff: null,
			stopped: false,
			details,
		});
		const pRec = rec("p1", "places", baseDetails());
		assert.equal(ownsPlacesCard(pRec), true);
		assert.equal(ownsMaterialArtifact(pRec), true);
		assert.equal(isTraceFoldable(pRec), false);

		// Real collapsePlan over a turn that WOULD fold surrounding bash rows.
		const rows = [
			{
				record: { kind: "user", id: "u1", ts: 1, text: "find coffee" },
				gap: "turn",
				closesTurn: false,
			},
			...[0, 1, 2, 3, 4, 5].map((i) => ({
				record: rec(`b${i}`, "bash", null),
				gap: i === 0 ? "turn" : "trace",
				closesTurn: false,
			})),
			{ record: pRec, gap: "trace", closesTurn: false },
			{
				record: {
					kind: "assistant",
					id: "a1",
					ts: 2,
					text: "Here are cafes",
					streaming: false,
				},
				gap: "item",
				closesTurn: true,
			},
		];
		for (const live of [false, true]) {
			const plan = collapsePlan(rows, { live });
			const hiddenIds = plan.runs
				.flatMap((r) => r.segments)
				.flatMap((s) => s.segmentIds ?? []);
			assert.equal(
				hiddenIds.includes("p1"),
				false,
				`places hidden in collapsePlan (live=${live})`,
			);
		}
	}
});

test("preferToolResultDetails admits places only for the places tool", () => {
	const d = baseDetails({ results: [{ place_id: "A", name: "A" }] });
	assert.equal(preferToolResultDetails("read", d, null), null);
	const admitted = preferToolResultDetails("places", d, null);
	assert.ok(admitted);
	assert.equal(admitted.kind, "places_card");
	// Arbitrary non-places keys are not carried into transcript details.
	const dirty = preferToolResultDetails(
		"places",
		{ ...d, raw_lat: 43.65 },
		null,
	);
	assert.equal("raw_lat" in dirty, false);
});

test("live reducer: start -> location_progress update -> settled places_card result", () => {
	let state = EMPTY_TRANSCRIPT;
	state = applyEvent(state, {
		type: "tool_execution_start",
		tool_call_id: "call_places_1",
		tool_name: "places",
		args: { action: "nearby" },
	});
	state = applyEvent(state, {
		type: "tool_execution_update",
		tool_call_id: "call_places_1",
		tool_name: "places",
		partial_result: {
			content: [],
			details: {
				location_progress: {
					phase: "capturing_gps",
					elapsed_s: 2,
					target_label: "Damian's iPhone",
				},
			},
		},
	});
	let rec = state.records.find(
		(r) => r.kind === "tool" && r.toolCallId === "call_places_1",
	);
	assert.ok(rec, "tool row exists after start + update");
	const midView = placesCardModel(rec);
	assert.equal(midView.state, "pending");
	assert.equal(rec.details.location_progress.phase, "capturing_gps");

	state = applyEvent(state, {
		type: "tool_execution_end",
		tool_call_id: "call_places_1",
		tool_name: "places",
		is_error: false,
		result: {
			content: [{ type: "text", text: '{"results":[]}' }],
			details: baseDetails({
				results: [
					{ place_id: "P1", name: "Cafe One", rating: 4.6 },
					{ place_id: "P2", name: "Cafe Two", rating: 4.2 },
				],
				warnings: [WALK_WARNING],
				cost: { amount_usd: 0.035, basis: "billed" },
			}),
		},
	});
	rec = state.records.find(
		(r) => r.kind === "tool" && r.toolCallId === "call_places_1",
	);
	assert.ok(rec);
	assert.equal(rec.details.kind, "places_card");
	const settled = placesCardModel(rec);
	assert.equal(settled.state, "ready");
	assert.deepEqual(
		settled.places.map((p) => p.placeId),
		["P1", "P2"],
	);
	assert.deepEqual(settled.warnings, [WALK_WARNING]);
	assert.equal(settled.costText, "Cost $0.035");
});

test("stub refresh normalizer handles wrapper envelopes and preserves place_ids order", () => {
	const itemA = normalizeDetailsRefreshItem(
		{
			result: {
				results: [{ place_id: "B", name: "Second" }],
				cost: { amount_usd: 0.017 },
			},
		},
		"B",
	);
	assert.ok(itemA);
	assert.equal(itemA.place.name, "Second");
	assert.equal(itemA.costAmountUsd, 0.017);

	const single = normalizeDetailsRefreshItem(
		{
			place_id: "A",
			displayName: { text: "First" },
			formattedAddress: "1 King St",
			googleMapsUri: "https://maps.google.com/?cid=1",
		},
		"A",
	);
	assert.ok(single);
	assert.equal(single.place.place_id, "A");
});

test("buildStaticMapBody returns closed body only when geometry is known", () => {
	assert.equal(buildStaticMapBody(baseDetails()), null);
	assert.equal(
		buildStaticMapBody(baseDetails({ map_image: { digest: "d".repeat(64) } })),
		null,
	);
	const body = buildStaticMapBody(
		baseDetails({
			map_image: {
				center: { lat: 43.65, lng: -79.38 },
				zoom: 14,
				markers: [{ lat: 43.65, lng: -79.38, color: "red" }],
			},
		}),
	);
	assert.ok(body);
	assert.equal(body.size, "card");
	assert.deepEqual(body.center, { lat: 43.65, lng: -79.38 });
});

test("desktopEndpoint maps location and maps ops to exact serve routes and bodies", () => {
	const fix = desktopRequestSchema.parse({
		op: "location.sessionFix",
		sessionId: "sess123",
		request_id: "a".repeat(32),
		nonce: "b".repeat(64),
		lat: 43.6532,
		lng: -79.3832,
		accuracy_m: 12.5,
		recorded_at_ms: 1798000000123,
		source: "browser_geolocation",
	});
	const target = desktopEndpoint(fix);
	assert.equal(target.method, "POST");
	assert.equal(target.path, "/v1/desktop/sessions/sess123/location");
	assert.deepEqual(target.body, {
		request_id: "a".repeat(32),
		nonce: "b".repeat(64),
		lat: 43.6532,
		lng: -79.3832,
		accuracy_m: 12.5,
		recorded_at_ms: 1798000000123,
		source: "browser_geolocation",
	});

	// S-6: cancel_reason is removed from location.sessionFix; missing fix fields refused.
	assert.equal(
		desktopRequestSchema.safeParse({
			op: "location.sessionFix",
			sessionId: "sess123",
			request_id: "a".repeat(32),
			cancel_reason: "os_denied",
		}).success,
		false,
	);
	assert.equal(
		desktopRequestSchema.safeParse({
			op: "location.sessionFix",
			sessionId: "sess123",
			request_id: "a".repeat(32),
			nonce: "b".repeat(64),
			lat: 43.65,
			lng: -79.38,
			accuracy_m: 10,
			recorded_at_ms: 1798000000123,
			source: "browser_geolocation",
			cancel_reason: "declined",
		}).success,
		false,
	);
	// Orphan location.provide wrapper removed (S-6 / N4).
	assert.equal(
		desktopRequestSchema.safeParse({
			op: "location.provide",
			session_id: "sess123",
			request_id: "r1",
			nonce: "b".repeat(64),
			lat: 1,
			lng: 2,
			accuracy_m: 10,
			recorded_at_ms: 1798000000123,
			source: "browser_geolocation",
		}).success,
		false,
	);
	// S-2: location.consent.update is network_approx-only, no device_id, no device_gps.
	assert.equal(
		desktopRequestSchema.safeParse({
			op: "location.consent.update",
			scope: "device_gps",
			enabled: true,
		}).success,
		false,
	);
	assert.equal(
		desktopRequestSchema.safeParse({
			op: "location.consent.update",
			scope: "network_approx",
			enabled: true,
			device_id: "arbitrary-device-xyz",
		}).success,
		false,
	);

	assert.deepEqual(desktopEndpoint({ op: "location.consent.get" }), {
		path: "/v1/desktop/location-consent",
		method: "GET",
	});
	assert.deepEqual(
		desktopEndpoint(
			desktopRequestSchema.parse({
				op: "location.consent.update",
				scope: "network_approx",
				enabled: true,
			}),
		),
		{
			path: "/v1/desktop/location-consent",
			method: "POST",
			body: { scope: "network_approx", enabled: true },
		},
	);
	assert.deepEqual(
		desktopEndpoint(
			desktopRequestSchema.parse({
				op: "location.consent.revoke",
				device_id: "dev-1",
				block_all: false,
			}),
		).body,
		{ device_id: "dev-1", block_all: false },
	);
	assert.deepEqual(
		desktopEndpoint(
			desktopRequestSchema.parse({
				op: "location.consent.revoke",
				block_all: true,
			}),
		).body,
		{ block_all: true },
	);
	assert.deepEqual(
		desktopEndpoint(
			desktopRequestSchema.parse({
				op: "location.cancel",
				session_id: "s1",
				request_id: "req-1",
			}),
		),
		{
			path: "/v1/desktop/location-cancel",
			method: "POST",
			body: { session_id: "s1", request_id: "req-1" },
		},
	);
	assert.deepEqual(
		desktopEndpoint(
			desktopRequestSchema.parse({
				op: "maps.details",
				place_id: "ChIJ1",
				detail: "pro",
			}),
		),
		{
			path: "/v1/desktop/maps/details",
			method: "POST",
			body: { place_id: "ChIJ1", detail: "pro" },
		},
	);

	// Invalid inputs refused at the schema boundary before any socket opens.
	assert.equal(
		desktopRequestSchema.safeParse({
			op: "location.sessionFix",
			sessionId: "s",
			request_id: "r",
			lat: 95,
		}).success,
		false,
	);
});

test("M3: settled location_pending is calm awaiting_location, never live pending; clock from elapsed_s", () => {
	// Real LOP terminal ToolResult.details from _status_result for location_pending:
	const lopPending = {
		kind: "places_card",
		version: 1,
		action: "nearby",
		state: "pending",
		status: "location_pending",
		message: "Location is still pending.",
		instruction: "Offer to ask again later.",
		request_id: "req-pend-1",
		target_label: "your phone",
		handle: "handle:abc",
		tts_safe: false,
	};
	const settled = placesCardModel(
		entryOf(lopPending, { phase: "done", startedAt: 1, ts: 1 }),
	);
	assert.equal(settled.state, "awaiting_location");
	assert.equal(settled.progress, null);
	assert.equal(settled.progressLabel, null);
	assert.equal(settled.progressElapsedLabel, null);
	assert.ok(settled.message.includes("ended before permission"));
	assert.ok(!settled.message.includes("Offer to"));

	// Live running pending uses location_progress.elapsed_s for label, never startedAt/ts.
	const live = placesCardModel(
		entryOf(
			{
				...lopPending,
				location_progress: {
					phase: "capturing",
					elapsed_s: 4,
					target_label: "your phone",
					request_id: "req-pend-1",
				},
			},
			{ phase: "running", startedAt: 1, ts: 1 },
		),
	);
	assert.equal(live.state, "pending");
	assert.equal(live.requestId, "req-pend-1");
	assert.ok(live.progressElapsedLabel.includes("4"));
	// N2: broker's "capturing" alias maps to Capturing GPS copy, not awaiting OS.
	assert.ok(
		progressPhaseLabelForTest("capturing", "this Mac").includes(
			"Capturing GPS",
		),
	);
	assert.ok(
		progressPhaseLabelForTest("capturing_gps", "this Mac").includes(
			"Capturing GPS",
		),
	);
});

test("S-5: placeIds filtered by PLACE_ID_RE and capped at 10 on view and handleRefreshDetails", () => {
	const ids = [
		"bad id!",
		"",
		"x".repeat(129),
		123,
		null,
		...Array.from({ length: 15 }, (_, i) => `ChIJ_${i}`),
	];
	const v = placesCardViewFromDetails({
		action: "nearby",
		state: "stub",
		card_stub: true,
		place_ids: ids,
		results: [],
	});
	assert.ok(v.placeIds.every((id) => PLACE_ID_RE.test(id)));
	assert.ok(v.placeIds.length <= MAX_REFRESH_PLACE_IDS);
	assert.deepEqual(
		v.placeIds,
		Array.from({ length: 10 }, (_, i) => `ChIJ_${i}`),
	);
});

test("N1, N5, D12 model guards: price_level enum, positive aspect only, URL name fallback, double-space trim", () => {
	const view = placesCardModel(
		entryOf(
			baseDetails({
				map_image: { aspect_w: 0, aspect_h: -100 },
				results: [
					{ place_id: "A", name: "A", price_level: "PRICE_LEVEL_MODERATE" },
					{ place_id: "B", name: "B", price_level: "PRICE_LEVEL_FREE" },
					{
						place_id: "C",
						name: "C",
						price_level: "PRICE_LEVEL_VERY_EXPENSIVE",
					},
					{
						place_id: "D",
						name: "https://www.superlongunbrokendomainexamplefortest.com/abc",
						short_address: "101 King St W, Toronto",
						formatted_address: "101 King St W, Toronto, ON, Canada",
					},
					{
						place_id: "E",
						formatted_address: "101 King St W, Toronto, ON, Canada",
					},
				],
			}),
		),
	);
	assert.equal(view.places[0].priceLevel, "$$");
	assert.equal(view.places[1].priceLevel, "Free");
	assert.equal(view.places[2].priceLevel, "$$$$");
	assert.equal(view.mapImageAspectW, null);
	assert.equal(view.mapImageAspectH, null);
	assert.equal(view.places[3].displayTitle, "101 King St W, Toronto");
	assert.ok(!view.places[3].displayTitle.startsWith("http"));
	// NIT 2: shortAddress fallback trims comma parts (no double space).
	assert.equal(view.places[4].shortAddress, "101 King St W, Toronto");
});

test("D6: status-keyed localized copy never shows model Offer to / Ask the user / instruction", () => {
	const declined = placesCardModel(
		entryOf(
			baseDetails({
				state: "error",
				status: "location_declined",
				is_error: false,
				message:
					"Location sharing wasn't enabled. Offer to search around a named neighborhood or address, or mention they can tap Allow next time.",
				instruction: "Ask the user to allow location.",
			}),
		),
	);
	assert.equal(declined.state, "error");
	assert.equal(declined.isRefusal, true);
	assert.ok(declined.message.includes("wasn't allowed"));
	assert.ok(!declined.message.includes("Offer to"));
	assert.ok(!declined.message.includes("Ask the user"));
	assert.ok(!declined.message.includes("mention they can"));

	const statuses = [
		"permission_denied",
		"device_capability_unavailable",
		"location_unavailable",
		"network_area_unavailable",
		"insufficient_credit",
		"rate_limited",
		"location_expired",
		"maps_oauth_scope_required",
	];
	for (const status of statuses) {
		const v = placesCardModel(
			entryOf(
				baseDetails({
					state: "error",
					status,
					message: "Offer to ask the user",
				}),
			),
		);
		assert.ok(v.message && v.message.length > 15, status);
		assert.ok(!v.message.includes("Offer to"), status);
	}
	// Unknown status with model imperative in message falls back to error_fallback.
	const unknownImperative = placesCardModel(
		entryOf(
			baseDetails({
				state: "error",
				status: "unknown_code",
				message: "Ask the user to try something.",
			}),
		),
	);
	assert.equal(unknownImperative.message, "Location is unavailable right now.");
});

test("buildStaticMapBody + mapsStaticMapRequestSchema round-trip (fallback zoom 14, route, closed keys)", () => {
	// LOP new map_image with attachment_id + center without zoom -> fallback zoom 14.
	const b1 = buildStaticMapBody({
		map_image: {
			digest: "a".repeat(32),
			attachment_id: "b".repeat(32),
			center: { lat: 43.65, lng: -79.38, extra: "drop me" },
			markers: Array.from({ length: 12 }, (_, i) => ({
				lat: 43.65 + i * 0.01,
				lng: -79.38,
				color: "red",
				label: "A",
				bogus: 1,
			})),
		},
	});
	assert.ok(b1);
	assert.equal(b1.zoom, 14);
	assert.equal(b1.markers.length, 8);
	assert.equal(mapsStaticMapRequestSchema.safeParse(b1).success, true);
	// center without zoom in raw bridge request rejected before IPC; zoom without center rejected.
	assert.equal(
		mapsStaticMapRequestSchema.safeParse({
			size: "card",
			center: { lat: 43.65, lng: -79.38 },
		}).success,
		false,
	);
	assert.equal(
		mapsStaticMapRequestSchema.safeParse({ size: "card", zoom: 12 }).success,
		false,
	);
	assert.equal(
		mapsStaticMapRequestSchema.safeParse({
			markers: [{ lat: 43.65, lng: -79.38, label: "ab" }],
		}).success,
		false,
	);
	assert.equal(
		mapsStaticMapRequestSchema.safeParse({
			scale: 2,
			markers: [{ lat: 43.65, lng: -79.38 }],
		}).success,
		false,
	);
	// Route alone is accepted; marker-only without center has no zoom.
	const b2 = buildStaticMapBody({
		map_image: {
			route: {
				origin: { lat: 43.65, lng: -79.38 },
				destination: { place_id: "ChIJdest" },
				travel_mode: "WALK",
			},
		},
	});
	assert.ok(b2);
	assert.equal(b2.zoom, undefined);
	assert.equal(mapsStaticMapRequestSchema.safeParse(b2).success, true);
	// Only attachment_id/digest without geometry -> null (button hidden per D1/M1).
	assert.equal(
		buildStaticMapBody({
			map_image: {
				digest: "a".repeat(32),
				attachment_id: "b".repeat(32),
				aspect_w: 960,
				aspect_h: 520,
			},
		}),
		null,
	);
});
