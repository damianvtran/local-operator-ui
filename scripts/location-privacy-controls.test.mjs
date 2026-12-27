import assert from "node:assert/strict";
import { unlink, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { build } from "esbuild";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const bundle = await build({
	stdin: {
		contents: [
			'export { LocationPrivacyControlsView } from "./src/renderer/src/features/settings/components/location-privacy-controls";',
			'export { normalizeLocationConsent } from "./src/renderer/src/features/settings/components/location-privacy-model";',
			'export { SECTION_TIER, KEY_TIER, tierFor, opensOnArrival } from "./src/renderer/src/features/settings/backend-settings-tiers";',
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
				b.onResolve({ filter: /location-api$/ }, () => ({
					path: "location-api",
					namespace: "privacy-stub",
				}));
				b.onLoad({ filter: /.*/, namespace: "privacy-stub" }, () => ({
					contents:
						"export const getLocationConsent = async () => ({ status: 200, body: {} }); export const setLocationAccessSetting = async (v) => ({ status: 200, body: {} }); export const setLocationPrecisionSetting = async (v) => ({ status: 200, body: {} }); export const postLocationConsentUpdate = async () => ({ status: 200, body: {} }); export const postLocationConsentRevoke = async () => ({ status: 200, body: {} });",
					loader: "js",
				}));
			},
		},
	],
	loader: { ".css": "empty", ".svg": "text", ".png": "dataurl" },
	define: { "import.meta.env": "{}" },
	external: ["react", "react-dom", "react-dom/server", "react/jsx-runtime"],
});

const path = new URL("./_location-privacy.bundle.mjs", import.meta.url);
await writeFile(path, bundle.outputFiles[0].text);
let LocationPrivacyControlsView;
let normalizeLocationConsent;
let tierFor;
let opensOnArrival;
let SECTION_TIER;
try {
	({
		LocationPrivacyControlsView,
		normalizeLocationConsent,
		tierFor,
		opensOnArrival,
		SECTION_TIER,
	} = await import(path.href));
} finally {
	await unlink(path);
}

test("normalizeLocationConsent reads Phase A exact serve shape ({privacy, receipts})", () => {
	const vm = normalizeLocationConsent({
		this_device_id: "dev-desktop",
		privacy: {
			location_access: "allow",
			location_precision: "precise",
			location_ip_fallback: true,
		},
		receipts: {
			"dev-1": {
				device_label: "Studio Mac",
				scopes: ["device_gps"],
				granted_at: 100,
				revoked: false,
			},
			"dev-2": {
				device_label: "Old phone",
				scopes: ["device_gps"],
				revoked_at: 200,
			},
		},
		consent_epoch: 12,
	});
	assert.equal(vm.setting, "allow");
	assert.equal(vm.precision, "precise");
	assert.equal(vm.networkApprox, true);
	assert.equal(vm.ipFallback, true);
	assert.equal(vm.epoch, 12);
	assert.equal(vm.devices.length, 2);
	assert.equal(vm.devices[0].label, "Studio Mac");
	assert.equal(vm.devices[0].revoked, false);
	assert.equal(vm.devices[1].revoked, true);
});

test("normalizeLocationConsent tolerates P2/P4 shapes and missing fields without crashing", () => {
	const empty = normalizeLocationConsent(null);
	assert.equal(empty.setting, "ask");
	assert.equal(empty.precision, "balanced");
	assert.equal(empty.networkApprox, false);

	const p2 = normalizeLocationConsent({
		setting: "deny",
		precision: "coarse",
		ip_fallback: false,
		devices: [
			{ device_id: "d1", device_label: "Phone", revoked: true, scopes: [] },
		],
		epoch: 3,
	});
	assert.equal(p2.setting, "deny");
	assert.equal(p2.precision, "coarse");
	assert.equal(p2.devices[0].revoked, true);
});

test("privacy section and its 3 keys are all advanced and never open on arrival", () => {
	assert.equal(SECTION_TIER.privacy, "advanced");
	const rows = [
		{ key: "privacy.location_access", section: "privacy" },
		{ key: "privacy.location_precision", section: "privacy" },
		{ key: "privacy.location_ip_fallback", section: "privacy" },
	];
	for (const row of rows) assert.equal(tierFor(row), "advanced");
	assert.equal(opensOnArrival(rows), false);
});

test("rendered view shows Block location requests vs Allow asking again, devices and network toggle", () => {
	const consent = {
		setting: "ask",
		precision: "balanced",
		networkApprox: false,
		ipFallback: false,
		epoch: 1,
		devices: [
			{
				deviceId: "d1",
				label: "Remembered Laptop",
				scopes: ["device_gps"],
				grantedSurface: "desktop",
				grantedAt: null,
				lastDeniedAt: null,
				revoked: false,
			},
			{
				deviceId: "d2",
				label: "Revoked Tablet",
				scopes: [],
				grantedSurface: null,
				grantedAt: null,
				lastDeniedAt: null,
				revoked: true,
			},
		],
	};
	const askHtml = renderToStaticMarkup(
		h(LocationPrivacyControlsView, {
			onNetworkApproxChange: async () => {},
			onSetAccess: () => {},
			onSetPrecision: () => {},
			state: { kind: "ready", consent },
		}),
	);
	assert.ok(askHtml.includes("Block location requests"));
	assert.ok(askHtml.includes("Location access"));
	assert.ok(askHtml.includes("Remembered Laptop"));
	assert.ok(askHtml.includes("Revoked Tablet"));
	assert.ok(askHtml.includes("Revoked"));
	assert.ok(askHtml.includes("Revoke"));
	assert.ok(askHtml.includes("Approximate network location"));
	assert.ok(
		askHtml.includes(
			"Revoking on one device lets it ask for location again later",
		),
	);
	assert.ok(askHtml.includes("Desktop"));

	const denyHtml = renderToStaticMarkup(
		h(LocationPrivacyControlsView, {
			state: { kind: "ready", consent: { ...consent, setting: "deny" } },
		}),
	);
	assert.ok(denyHtml.includes("Block location requests"));
	assert.ok(!denyHtml.includes("Allow asking again"));
	assert.ok(denyHtml.includes("Location requests are currently blocked."));

	const unavail = renderToStaticMarkup(
		h(LocationPrivacyControlsView, {
			onNetworkApproxChange: async () => {},
			onSetAccess: () => {},
			onSetPrecision: () => {},
			state: { kind: "unavailable" },
		}),
	);
	assert.ok(
		unavail.includes("Location settings are unavailable on this server."),
	);
	assert.ok(unavail.includes('role="alert"'));
	assert.ok(unavail.includes("Retry"));
});

test("M4 / D2 / S-6 / D4: epoch seconds granted_at renders 2026, stable access labels and block-all danger weight", () => {
	const fullSummary = {
		this_device_id: "dev-mac-1",
		privacy: {
			location_access: "ask",
			location_precision: "balanced",
			location_ip_fallback: false,
		},
		network_approx: false,
		devices: [
			{
				device_id: "dev-mac-1",
				device_label: "MacBook Pro",
				scopes: ["device_gps"],
				granted_surface: "local_mac",
				granted_at: 1798326807.708857,
				revoked: false,
			},
			{
				device_id: "dev-old-2",
				device_label: "Old iPhone",
				scopes: [],
				granted_surface: "mobile",
				granted_at: 1798326807.708857,
				revoked: true,
			},
		],
		consent_epoch: 3,
	};
	const vm = normalizeLocationConsent(fullSummary);
	assert.equal(vm.devices[0].grantedAt, Math.round(1798326807.708857 * 1000));
	const html = renderToStaticMarkup(
		h(LocationPrivacyControlsView, {
			state: { kind: "ready", consent: vm },
			onSetAccess: () => {},
			onSetPrecision: () => {},
			onNetworkApproxChange: async () => {},
			onRevokeDevice: () => {},
			onRevokeAll: () => {},
		}),
	);
	assert.ok(html.includes("2026"), "grant date includes 2026");
	assert.ok(!html.includes("1970"), "grant date never renders 1970");
	// S-6: accurate ask label; D4: stable labels, no morphing Allow asking again.
	assert.ok(html.includes("Ask before sharing"));
	assert.ok(!html.includes("Ask each time"));
	assert.ok(!html.includes("Allow asking again"));
	// D10: human surface label (Desktop, not raw lowercase local_mac in mono), This device badge.
	assert.ok(html.includes("This device"));
	assert.ok(!html.includes(">local_mac<"));
	// D10: revoked receipt placed inside <details> progressive disclosure, without scope chips.
	const detailsIdx = html.indexOf("<details");
	const revokedIdx = html.indexOf("Old iPhone");
	assert.ok(
		detailsIdx > -1 && revokedIdx > detailsIdx,
		"revoked receipt inside disclosure",
	);
});
