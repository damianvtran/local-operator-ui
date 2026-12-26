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
						"export const postMapsDetails = async () => ({}); export const postMapsStaticMap = async () => ({ blob: new Blob([]), contentType: 'image/png' }); export const postLocationCancel = async () => ({ status: 200 });",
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
