import assert from "node:assert/strict";
import { unlink, writeFile } from "node:fs/promises";
import { after, test } from "node:test";
import { build } from "esbuild";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";

/**
 * Server-rendered markup tests for `PlacesCard` (brand attribution geometry,
 * omission rules, rank order, WALK verbatim banner, cost outside Google block,
 * straight-line label, error verbatim, stub summary + estimate) and the local
 * `mergeRefreshedDetails` reducer used by the stub Refresh click handler.
 */
const componentBundle = await build({
	stdin: {
		contents: [
			'export { PlacesCard, mergeRefreshedDetails } from "./src/renderer/src/features/chat/canonical/places-card";',
			'export * from "./src/renderer/src/features/chat/canonical/places-card-model";',
		].join("\n"),
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	banner: {
		js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
	},
	mainFields: ["module", "main"],
	conditions: ["import"],
	jsx: "automatic",
	alias: {
		"@renderer": "./src/renderer/src",
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
		"@assets": "./src/renderer/src/assets",
	},
	plugins: [
		{
			name: "stub-location-transport",
			setup(b) {
				// Keep SSR component tests pure: never import the desktop transport
				// singleton (which opens sockets/timers that keep node alive).
				b.onResolve({ filter: /location-api$/ }, () => ({
					path: "location-api",
					namespace: "places-stub",
				}));
				b.onLoad({ filter: /.*/, namespace: "places-stub" }, () => ({
					contents:
						"export const postMapsDetails = async () => ({}); export const fetchStaticMapObjectUrl = async () => { throw new Error('unconfigured'); }; export const hasElectronMediaTransport = () => false; export const hasElectronLocationTransport = () => true; export const postLocationCancel = async () => ({ status: 200 });",
					loader: "js",
				}));
			},
		},
	],
	loader: {
		".css": "empty",
		".svg": "text",
		".png": "dataurl",
		".webp": "dataurl",
	},
	define: { "import.meta.env": "{}" },
	external: ["react", "react-dom", "react-dom/server", "react/jsx-runtime"],
});

const bundlePath = new URL("./_places-card.bundle.mjs", import.meta.url);
await writeFile(bundlePath, componentBundle.outputFiles[0].text);
let PlacesCard;
let WALK_WARNING;
let mergeRefreshedDetails;
try {
	({ PlacesCard, WALK_WARNING, mergeRefreshedDetails } = await import(
		bundlePath.href
	));
} finally {
	await unlink(bundlePath);
}

const B64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const base = (over = {}) => ({
	kind: "places_card",
	version: 1,
	action: "nearby",
	state: "ready",
	status: "ok",
	location_origin: "device_gps",
	origin_kind: "device_gps",
	results: [
		{
			place_id: "ChIJb",
			name: "Second-ranked Cafe",
			short_address: "20 King St",
			rating: 4.2,
			review_count: 50,
			price_level: "$",
			open_now: false,
			distance_meters: 800,
			distance_label: "0.8 km straight-line",
		},
		{
			place_id: "ChIJa",
			name: "First-ranked Bistro",
			short_address: "10 Queen St",
			distance_meters: 200,
			travel: { mode: "WALK", duration_human: "3 min", distance_meters: 210 },
		},
	],
	routes: [],
	warnings: [],
	tts_safe: false,
	cost: {
		amount_usd: 0.037,
		basis: "billed",
		items: [
			{ sku_id: "p", amount_usd: 0.035 },
			{ sku_id: "s", amount_usd: 0.002 },
		],
	},
	attribution: "Google Maps",
	data_providers: [
		{ name: "DataPartner", uri: "https://www.google.com/maps/about" },
	],
	map_image: { digest: "a".repeat(64), aspect_w: 960, aspect_h: 520 },
	card_stub: false,
	place_ids: ["ChIJb", "ChIJa"],
	...over,
});

const render = (details, over = {}, props = {}) =>
	renderToStaticMarkup(
		h(PlacesCard, {
			entry: {
				id: "tool:p",
				toolName: "places",
				phase: over.phase ?? "done",
				images: over.images ?? [
					{ id: "img0", data: B64, attachment: null, mimeType: "image/png" },
				],
				details,
			},
			scope: null,
			...props,
		}),
	);

test("map renders uncropped (object-fit: contain) with no key or bearer in src", () => {
	const html = render(base());
	assert.ok(html.includes('data-places-map="true"'));
	assert.ok(
		html.includes("object-fit:contain") || html.includes("object-fit: contain"),
	);
	assert.ok(!html.includes("object-fit:cover"));
	assert.ok(html.includes(`data:image/png;base64,${B64}`));
	assert.ok(!html.includes("key="));
});

test("Google Maps literal brand rules + attribution INSIDE Google container; cost and accuracy OUTSIDE", () => {
	const html = render(base());
	assert.ok(html.includes('data-places-brand="true"'));
	// React emits translate="no" and inline brand color/font-size.
	assert.ok(html.includes('translate="no"'));
	assert.ok(html.includes("#5E5E5E"));
	assert.ok(
		html.includes("font-size:12px") || html.includes("font-size: 12px"),
	);
	assert.ok(
		html.includes("white-space:nowrap") || html.includes("white-space: nowrap"),
	);
	assert.ok(html.includes("Google Maps"));
	assert.ok(html.includes("DataPartner"));

	// Ordering in DOM: brand attribution inside Google container, THEN accuracy/cost outside.
	const brandIdx = html.indexOf("data-places-brand");
	const googleClose = html.indexOf("data-places-cost");
	assert.ok(
		brandIdx > -1 && googleClose > brandIdx,
		"cost renders below Google attribution",
	);

	const netHtml = render(
		base({
			origin_kind: "network_approx",
			location_origin: "approximate_network",
			accuracy_note:
				"Estimated from network location and may not reflect where you are.",
		}),
	);
	const netBrand = netHtml.indexOf("data-places-brand");
	const netAcc = netHtml.indexOf("data-places-accuracy-note");
	assert.ok(
		netBrand > -1 && netAcc > netBrand,
		"accuracy_note is outside/below Google block",
	);
	assert.ok(netHtml.includes("Estimated from network location"));
	// Never compute/display IP-centroid straight-line distances on network_approx.
	assert.ok(!netHtml.includes('data-places-distance="straight-line"'));
});

test("rank order preserved (never re-sorted) and omission pills only when data present", () => {
	const html = render(base());
	const idxB = html.indexOf("Second-ranked Cafe");
	const idxA = html.indexOf("First-ranked Bistro");
	assert.ok(
		idxB > -1 && idxA > idxB,
		"ChIJb rendered before ChIJa as returned",
	);

	// Row 2 has travel chip (no straight-line label on it); row 1 has straight-line + Closed pill.
	assert.ok(html.includes('data-places-distance="travel"'));
	assert.ok(html.includes("3 min"));
	assert.ok(html.includes('data-places-distance="straight-line"'));
	assert.ok(html.includes("0.8 km"));
	// Closed pill rendered once (only row 1 has boolean open_now); Open now absent.
	assert.equal((html.match(/data-places-open-now=/g) || []).length, 1);
	assert.ok(html.includes('data-places-open-now="closed"'));
	assert.ok(!html.includes('data-places-open-now="open"'));
	// Price pill only on row with `price_level` ($ on row 1; row 2 absent).
	assert.ok(html.includes(">$<") || html.includes(">$</span>"));
	// Rating only when rating != null: 1 rating block.
	assert.equal((html.match(/data-places-rating="true"/g) || []).length, 1);
});

test("WALK warnings verbatim in amber warning banner; absent when no warnings", () => {
	const html = render(base({ warnings: [WALK_WARNING] }));
	assert.ok(html.includes("data-places-warnings"));
	assert.ok(html.includes(WALK_WARNING));
	assert.ok(html.includes("bg-warning-wash"));

	const nonWalk = render(base({ warnings: [] }));
	assert.ok(!nonWalk.includes("data-places-warnings"));
	assert.ok(!nonWalk.includes(WALK_WARNING));
});

test("route mode labels and live traffic vs non-traffic labels never conflated", () => {
	const html = render(
		base({
			results: [],
			state: "ready",
			routes: [
				{
					mode: "DRIVE",
					distance_km: 1.5,
					duration_human: "7 min",
					duration_seconds_static: 473,
					traffic: true,
					maps_directions_url: "https://www.google.com/maps/dir/?api=1",
				},
				{ mode: "BICYCLE", distance_mi: 2.2, duration_human: "9 min" },
			],
		}),
	);
	assert.ok(html.includes("Drive"));
	assert.ok(html.includes("Bike"));
	assert.ok(!html.includes(">BICYCLE<"));
	assert.ok(html.includes("7 min"));
	assert.ok(html.includes("live traffic"));
	assert.ok(html.includes("without live traffic"));
	assert.ok(html.includes("1.5 km"));
	assert.ok(html.includes("2.2 mi"));
});

test("error message verbatim and no cost line on error state", () => {
	const msg = "Location sharing wasn't enabled. Offer a neighborhood instead.";
	const html = render(base({ state: "error", message: msg }), { images: [] });
	assert.ok(
		html.includes(
			"Location sharing wasn&#x27;t enabled. Offer a neighborhood instead.",
		) || html.includes(msg),
	);
	assert.ok(!html.includes("data-places-cost"));
	assert.ok(!html.includes("Cost $"));
});

test("empty billed card still shows real billed $0.032 and Google attribution", () => {
	const html = render(
		base({ state: "empty", results: [], cost: { amount_usd: 0.032 } }),
		{
			images: [],
		},
	);
	assert.ok(html.includes("No matching places found"));
	assert.ok(html.includes("data-places-brand"));
	assert.ok(html.includes("Cost $0.032"));
});

test("pending card shows target/progress label + elapsed seconds; stub card shows count, Refresh and estimate", () => {
	const pendingHtml = render(
		base({
			state: "pending",
			results: [],
			target_label: "Damian's iPhone",
			request_id: "r".repeat(32),
			location_progress: {
				phase: "awaiting_os_permission",
				elapsed_s: 3,
				target_label: "Damian's iPhone",
			},
		}),
		{ phase: "running", images: [] },
	);
	assert.ok(pendingHtml.includes('data-places-card="pending"'));
	assert.ok(pendingHtml.includes("Damian"));
	assert.ok(pendingHtml.includes("data-places-pending"));

	const stubHtml = render(
		base({
			state: "stub",
			card_stub: true,
			results: [],
			place_ids: ["A", "B", "C"],
		}),
		{ images: [] },
	);
	assert.ok(stubHtml.includes('data-places-card="stub"'));
	assert.ok(stubHtml.includes("data-places-refresh"));
	assert.ok(stubHtml.includes("Refresh details (Google Maps)"));
	assert.ok(stubHtml.includes("data-places-estimate"));
	assert.ok(stubHtml.includes("3"));
});

test("mergeRefreshedDetails keeps place_ids order, sums real billed cost, never fake $0, returns null on all-failed", () => {
	const ids = ["B", "A", "C"];
	const responses = [
		{
			results: [{ place_id: "B", name: "Refreshed B" }],
			cost: { amount_usd: 0.017 },
		},
		{
			results: [{ place_id: "A", name: "Refreshed A" }],
			cost: { amount_usd: 0.017 },
		},
		null, // C failed -> skipped, order of successful A/B preserved by original ids
	];
	const merged = mergeRefreshedDetails(
		base({ card_stub: true, state: "stub", results: [] }),
		ids,
		responses,
	);
	assert.ok(merged);
	assert.equal(merged.state, "ready");
	assert.equal(merged.card_stub, false);
	assert.deepEqual(
		merged.results.map((r) => r.place_id),
		["B", "A"],
	);
	assert.equal(merged.cost.amount_usd, 0.034); // 2 * $0.017 real billed sum
	assert.deepEqual(merged.place_ids, ["B", "A", "C"]);

	assert.equal(mergeRefreshedDetails({}, ["A"], [null]), null);
});

test("D6: real LOP location_declined renders localized human copy, never Offer to / model instruction / Google strip", () => {
	const realLopDeclined = {
		...base(),
		state: "error",
		status: "location_declined",
		is_error: false,
		instruction:
			"Offer to search around a named neighborhood. Ask the user to allow location.",
		message:
			"Location sharing wasn't enabled. Offer to search around a named neighborhood or address, or mention they can tap Allow next time.",
		results: [],
	};
	const html = render(realLopDeclined, { images: [] });
	assert.ok(html.includes('data-places-card="error"'));
	assert.ok(!html.includes("Offer to"), "model imperative never rendered");
	assert.ok(!html.includes("Ask the user"), "model directive never rendered");
	assert.ok(!html.includes("mention they can"));
	assert.ok(
		html.includes("Location sharing wasn&#x27;t allowed for this request.") ||
			html.includes("Location sharing wasn't allowed for this request."),
		"localized status copy rendered",
	);
	assert.ok(
		!html.includes("data-places-brand"),
		"no empty Google Maps strip on error",
	);
	assert.ok(!html.includes("data-places-google-container"));
	assert.ok(!html.includes("data-places-cost"));
});

test("M3: settled location_pending tool result renders calm awaiting_location with no Cancel and no Google strip", () => {
	const html = render(
		{
			...base(),
			state: "pending",
			status: "location_pending",
			request_id: "req-pend-1",
			target_label: "Damian’s iPhone",
			results: [],
		},
		{ phase: "done", images: [] },
	);
	assert.ok(html.includes('data-places-card="awaiting_location"'));
	assert.ok(html.includes("data-places-awaiting-location"));
	assert.ok(html.includes("Location not shared yet"));
	assert.ok(!html.includes("data-places-cancel"));
	assert.ok(!html.includes("data-places-elapsed"));
	assert.ok(!html.includes("data-places-brand"));
});

test("N1 / N3 / N5 / D9 / D13: price enum mapped, provider without uri plain text, aspect guarded, estimate clean, WALK icon", () => {
	const html = render(
		base({
			data_providers: [
				{ provider: "NoUriPartner" },
				{ provider: "HttpsPartner", uri: "https://partner.example.com/data" },
				{ provider: "BadScheme", uri: "javascript:alert(1)" },
			],
			results: [
				{
					place_id: "P1",
					name: "Pricey Cafe",
					price_level: "PRICE_LEVEL_MODERATE",
				},
				{ place_id: "P2", name: "Free Park", price_level: "PRICE_LEVEL_FREE" },
				{
					place_id: "P3",
					name: "Unknown Price",
					price_level: "PRICE_LEVEL_UNSPECIFIED",
				},
			],
			map_image: { digest: "a".repeat(32), aspect_w: 0, aspect_h: -10 },
			warnings: [WALK_WARNING],
		}),
	);
	assert.ok(html.includes(">$$</span>"), "PRICE_LEVEL_MODERATE maps to $$");
	assert.ok(!html.includes("PRICE_LEVEL_MODERATE"));
	assert.ok(
		html.includes(">Free</span>"),
		"PRICE_LEVEL_FREE maps to localized Free",
	);
	assert.ok(!html.includes("PRICE_LEVEL_FREE"));
	// N5: non-positive aspect dimensions never reach CSS aspect-ratio
	assert.ok(!html.includes("aspect-ratio:0"), "no 0 aspect-ratio");
	assert.ok(!html.includes("aspect-ratio:-"), "no negative aspect-ratio");
	// N3: NoUriPartner renders as text without href, HttpsPartner renders as underlined link
	const noUriIdx = html.indexOf("NoUriPartner");
	assert.ok(noUriIdx > -1);
	assert.ok(!html.includes('href="javascript:'));
	assert.ok(html.includes('href="https://partner.example.com/data"'));
	assert.ok(html.includes("underline"), "provider link styled as link");
	// D9: WALK Alert renders default TriangleAlert svg icon
	assert.ok(html.includes("data-places-warnings"));
	assert.ok(html.includes("<svg"), "warning Alert includes icon svg");

	// D13: stub estimate has single approximation cue (no ~ and no double About ~)
	const stubHtml = render(
		base({
			state: "stub",
			card_stub: true,
			results: [],
			place_ids: ["A", "B"],
		}),
		{ images: [] },
	);
	assert.ok(
		stubHtml.includes("About $0.017 per place, billed to your balance"),
	);
	assert.ok(!stubHtml.includes("~"));
});

test("D12 / D9: URL name replaced by readable title, travel chip includes mode word, long strings have wrap", () => {
	const html = render(
		base({
			results: [
				{
					place_id: "P1",
					name: "https://verylongunbrokendomainnameexampleforsubdomainsthatoverflow.example-coffee-shop.com/",
					short_address: "717 Bay St, Toronto",
					website:
						"https://www.subdomain-averylongunbrokendomainnameforexamplewithoutanyhyphensatall.example.com/",
					travel: {
						mode: "WALK",
						duration_seconds: 600,
						duration_human: "10 min",
					},
				},
			],
		}),
	);
	assert.ok(!html.includes(">https://verylongunbrokendomainname"));
	assert.ok(html.includes("717 Bay St"));
	assert.ok(html.includes("Walk"));
	assert.ok(html.includes("10 min"));
	assert.ok(html.includes("overflow-wrap:anywhere"));
	assert.ok(html.includes("min-w-0"));
});

test("D14: empty card renders No matching places found with py-2.5, Cost $0.032, brand, and NO map image even with stale images", () => {
	const html = render(
		base({
			state: "empty",
			results: [],
			map_image: null,
			cost: { amount_usd: 0.032 },
		}),
		{
			images: [
				{
					id: "stale",
					data: "aGVsbG8=",
					attachment: null,
					mimeType: "image/png",
				},
			],
		},
	);
	assert.ok(html.includes("No matching places found"));
	assert.ok(
		html.includes("px-3 py-2.5"),
		"empty caption has symmetric vertical padding py-2.5",
	);
	assert.ok(html.includes("Cost $0.032"));
	assert.ok(html.includes("data-places-brand"));
	assert.ok(
		!html.includes("data-places-map"),
		"no map image rendered on empty card",
	);
});
