import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

/**
 * Mounted jsdom tests for Settings → Privacy → Location access (M4, D2, D4, D7, D10,
 * D11, S-6) and pure-web `PrivacyPanelContent` gating (D3 / Phase-1 Electron-only).
 */

const outDir = join(process.cwd(), "node_modules/.cache");
mkdirSync(outDir, { recursive: true });
const bundlePath = join(
	outDir,
	`location-privacy-dom-${process.pid}-${Math.random().toString(36).slice(2)}.mjs`,
);

await build({
	stdin: {
		contents: `
export { LocationPrivacyControls, LocationPrivacyControlsView } from "./src/renderer/src/features/settings/components/location-privacy-controls";
export { normalizeLocationConsent } from "./src/renderer/src/features/settings/components/location-privacy-model";
export { PrivacyPanelContent } from "./src/renderer/src/features/settings/components/settings-page";
export { SettingsPanel } from "./src/renderer/src/features/settings/components/settings-panel";
export { setLocale, t } from "./src/i18n";
export { createElement, StrictMode } from "react";
export { createRoot } from "react-dom/client";
export { act } from "react";
export { QueryClient, QueryClientProvider } from "@tanstack/react-query";
export { MemoryRouter } from "react-router-dom";
`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	jsx: "automatic",
	mainFields: ["module", "main"],
	conditions: ["import"],
	alias: {
		"@assets": "./src/renderer/src/assets",
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
	},
	outfile: bundlePath,
	logLevel: "silent",
	external: [
		"react",
		"react-dom",
		"react-dom/server",
		"react-dom/client",
		"react/jsx-runtime",
		"react-router-dom",
		"@tanstack/react-query",
	],
	loader: {
		".css": "empty",
		".png": "empty",
		".svg": "empty",
		".jpg": "empty",
		".webp": "empty",
		".woff": "empty",
		".woff2": "empty",
	},
	define: { "import.meta.env": "globalThis.__LPC_DOM_ENV__" },
	banner: {
		js: 'import { createRequire as __cr } from "node:module"; const require = __cr(process.cwd() + "/package.json"); import * as __R from "react"; globalThis.React = globalThis.React ?? __R;',
	},
});

const { JSDOM } = await import("jsdom");
const dom = new JSDOM("<!doctype html><html><body></body></html>", {
	url: "http://localhost/settings",
	pretendToBeVisual: true,
});
const { window } = dom;
globalThis.__LPC_DOM_ENV__ = {
	VITE_LOCAL_OPERATOR_API_URL: "http://127.0.0.1:1",
	VITE_RADIENT_SERVER_BASE_URL: "https://api.example.invalid/v1",
	VITE_RADIENT_CLIENT_ID: "rig",
	VITE_GOOGLE_CLIENT_ID: "rig.apps.googleusercontent.com",
	VITE_MICROSOFT_CLIENT_ID: "00000000-0000-0000-0000-000000000000",
	VITE_MICROSOFT_TENANT_ID: "common",
	VITE_PUBLIC_POSTHOG_KEY: "",
	VITE_PUBLIC_POSTHOG_HOST: "https://us.i.posthog.com",
	VITE_LOG_LEVEL: "info",
};

for (const k of [
	"window",
	"document",
	"navigator",
	"Element",
	"HTMLElement",
	"HTMLButtonElement",
	"HTMLFormElement",
	"HTMLInputElement",
	"HTMLSelectElement",
	"HTMLOptionElement",
	"HTMLDivElement",
	"HTMLSpanElement",
	"HTMLParagraphElement",
	"HTMLLabelElement",
	"HTMLImageElement",
	"HTMLAnchorElement",
	"HTMLHeadingElement",
	"HTMLTextAreaElement",
	"HTMLUListElement",
	"HTMLOListElement",
	"HTMLLIElement",
	"HTMLFieldSetElement",
	"HTMLDetailsElement",
	"Node",
	"NodeList",
	"DocumentFragment",
	"ShadowRoot",
	"SVGElement",
	"Event",
	"MouseEvent",
	"CustomEvent",
	"KeyboardEvent",
	"FocusEvent",
	"PointerEvent",
	"InputEvent",
	"MutationObserver",
	"DOMRect",
	"getComputedStyle",
	"localStorage",
	"sessionStorage",
]) {
	if (k in window) {
		Object.defineProperty(globalThis, k, {
			configurable: true,
			writable: true,
			value:
				k === "getComputedStyle"
					? window.getComputedStyle.bind(window)
					: window[k],
		});
	}
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
window.requestAnimationFrame = globalThis.requestAnimationFrame;
window.cancelAnimationFrame = globalThis.cancelAnimationFrame;
window.matchMedia ??= () => ({
	matches: false,
	addEventListener() {},
	removeEventListener() {},
	addListener() {},
	removeListener() {},
});
globalThis.ResizeObserver ??= class {
	observe() {}
	unobserve() {}
	disconnect() {}
};
window.ResizeObserver = globalThis.ResizeObserver;
window.scrollTo = () => {};
Element.prototype.scrollIntoView = () => {};
const unloadTarget = window;
const origAdd = unloadTarget.addEventListener.bind(unloadTarget);
unloadTarget.addEventListener = (type, listener, opts) => {
	if (type === "beforeunload") return;
	return origAdd(type, listener, opts);
};

const mod = await import(pathToFileURL(bundlePath).href);
rmSync(bundlePath, { force: true });
const {
	LocationPrivacyControls,
	normalizeLocationConsent,
	PrivacyPanelContent,
	SettingsPanel,
	setLocale,
	t,
	createElement: h,
	StrictMode,
	createRoot,
	act,
	QueryClient,
	QueryClientProvider,
	MemoryRouter,
} = mod;
setLocale("en");

const cleanups = [];
const origFetch = globalThis.fetch;
globalThis.fetch = async () =>
	new Response("{}", {
		status: 200,
		headers: { "content-type": "application/json" },
	});
window.fetch = globalThis.fetch;
after(() => {
	for (const fn of cleanups.splice(0).reverse()) {
		try {
			fn();
		} catch {}
	}
	globalThis.fetch = origFetch;
	window.fetch = origFetch;
	try {
		window.close();
	} catch {}
});

async function flush(ms = 30) {
	await act(async () => {
		await new Promise((r) => setTimeout(r, ms));
	});
}

function mount(node) {
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	const unmount = () => {
		act(() => root.unmount());
		container.remove();
	};
	cleanups.push(unmount);
	act(() => root.render(node));
	return { container, root, unmount };
}

function click(el) {
	el.dispatchEvent(
		new window.MouseEvent("click", { bubbles: true, cancelable: true }),
	);
}

function lopSummary(overrides = {}) {
	return {
		privacy: {
			location_access: "ask",
			location_precision: "balanced",
			location_ip_fallback: false,
		},
		network_approx: false,
		this_device_id: "dev-this-mac",
		devices: [
			{
				device_id: "dev-this-mac",
				device_label: "Damian’s MacBook Pro",
				scopes: ["device_gps"],
				granted_surface: "local_mac",
				granted_at: 1798326807.708857, // epoch SECONDS -> Dec 2026
				revoked: false,
			},
			{
				device_id: "dev-iphone",
				device_label: "Damian’s iPhone",
				scopes: ["network_approx"],
				granted_surface: "mobile",
				granted_at: 1798326807.708857,
				revoked: false,
			},
			{
				device_id: "dev-old",
				device_label: "Retired iPad",
				scopes: [],
				granted_surface: "mobile",
				granted_at: 1798326807.708857,
				revoked: true,
			},
		],
		consent_epoch: 2,
		...overrides,
	};
}

function makeClient(initial, overrides = {}) {
	const state = {
		summary: initial,
		loadCalls: 0,
		revokeCalls: [],
		updateCalls: [],
	};
	return {
		state,
		client: {
			load: async () => {
				state.loadCalls++;
				return normalizeLocationConsent(state.summary);
			},
			updateConsent: async (params) => {
				state.updateCalls.push(params);
				return state.summary;
			},
			revoke: async (params) => {
				state.revokeCalls.push(params);
				return state.summary;
			},
			setAccess: async (value) => {
				state.summary = {
					...state.summary,
					privacy: { ...state.summary.privacy, location_access: value },
				};
				return state.summary;
			},
			setPrecision: async (value) => {
				state.summary = {
					...state.summary,
					privacy: { ...state.summary.privacy, location_precision: value },
				};
				return state.summary;
			},
			...overrides,
		},
	};
}

test("M4 / D11: epoch seconds grant date renders 2026 (not 1970); row Revoke keeps focus, aria-busy on only that row, other buttons stay enabled, no double submit, NO follow-up GET", async () => {
	const summary = lopSummary();
	let resolveRevoke = null;
	let revokeStarted = 0;
	const { client, state } = makeClient(summary, {
		revoke: (params) => {
			revokeStarted++;
			state.revokeCalls.push(params);
			return new Promise((resolve) => {
				resolveRevoke = () => {
					const updated = structuredClone(state.summary);
					const d = updated.devices.find(
						(x) => x.device_id === params.device_id,
					);
					if (d) {
						d.revoked = true;
						d.scopes = [];
					}
					state.summary = updated;
					resolve(updated);
				};
			});
		},
	});

	const { container } = mount(h(LocationPrivacyControls, { client }));
	await flush(60);

	assert.equal(
		container
			.querySelector("[data-location-privacy-controls]")
			?.getAttribute("data-location-privacy-controls"),
		"ready",
	);
	assert.ok(container.textContent.includes("2026"), "grant year 2026 rendered");
	assert.ok(!container.textContent.includes("1970"), "1970 never rendered");
	assert.ok(
		container.textContent.includes("This device"),
		"this_device_id badge rendered",
	);

	const row1 = container.querySelector('[data-location-device="dev-this-mac"]');
	const btn1 = row1.querySelector("[data-location-revoke]");
	act(() => btn1.focus());
	assert.equal(
		document.activeElement,
		btn1,
		"revoke button focused before click",
	);

	click(btn1);
	await flush(15);

	// Focus must NOT be lost while request is in flight (no unmount/disabled trap)
	assert.equal(
		document.activeElement,
		btn1,
		"focused Revoke button retains DOM focus during request",
	);
	assert.equal(row1.getAttribute("aria-busy"), "true", "row 1 has aria-busy");
	assert.equal(
		btn1.getAttribute("aria-busy"),
		"true",
		"row 1 button has aria-busy",
	);

	// Unrelated controls are NOT disabled and NOT aria-busy
	const otherRowBtn = container.querySelector(
		'[data-location-revoke="dev-iphone"]',
	);
	assert.equal(
		otherRowBtn.disabled,
		false,
		"other device Revoke stays enabled",
	);
	assert.equal(otherRowBtn.getAttribute("aria-busy"), null);
	const accessBtns = container.querySelectorAll("[data-location-access]");
	for (const b of accessBtns)
		assert.equal(b.disabled, false, "access button not disabled by row revoke");

	// Second click on same Revoke while in flight must NOT submit a duplicate
	click(btn1);
	await flush(10);
	assert.equal(
		revokeStarted,
		1,
		"double click suppressed by in-flight ref guard",
	);

	await act(async () => {
		resolveRevoke();
		await new Promise((r) => setTimeout(r, 40));
	});
	assert.equal(
		state.loadCalls,
		1,
		"ONE revoke write = ONE network round trip (initial GET only, zero follow-up GETs)",
	);
	assert.equal(
		container.querySelector('[data-location-device="dev-this-mac"]'),
		null,
		"revoked row left active list",
	);
	assert.ok(
		container.querySelector('[data-location-revoked-device="dev-this-mac"]'),
		"moved to revoked disclosure",
	);
});

test("D4: tri-state labels stable across Ask -> Deny, Block all requires inline confirm (Cancel or Confirm), selected Deny is danger weight, blocked hint shown", async () => {
	const { client, state } = makeClient(lopSummary());
	const { container } = mount(h(LocationPrivacyControls, { client }));
	await flush(50);

	const labels = () =>
		Array.from(container.querySelectorAll("[data-location-access]")).map((b) =>
			b.textContent.trim(),
		);
	const initialLabels = labels();
	assert.deepEqual(initialLabels, [
		t("ui.places.settings.access_ask"),
		t("ui.places.settings.access_allow"),
		t("ui.places.settings.access_deny"),
	]);

	// Block all opens inline confirmation, NOT immediate write
	click(container.querySelector("[data-location-block-all]"));
	await flush(10);
	assert.equal(
		state.revokeCalls.length,
		0,
		"no revoke sent before confirmation",
	);
	assert.ok(container.querySelector("[data-location-block-all-confirm]"));

	// Cancel closes confirm without writing
	click(container.querySelector("[data-location-block-all-confirm-no]"));
	await flush(10);
	assert.equal(
		container.querySelector("[data-location-block-all-confirm]"),
		null,
	);
	assert.equal(state.revokeCalls.length, 0);

	// Re-open and Confirm -> exactly one block_all revoke
	click(container.querySelector("[data-location-block-all]"));
	await flush(5);
	click(container.querySelector("[data-location-block-all-confirm-yes]"));
	await flush(40);
	assert.equal(state.revokeCalls.length, 1);
	assert.deepEqual(state.revokeCalls[0], { block_all: true });

	// Simulate server now reporting setting = deny (revoke_all sets privacy.location_access = deny)
	assert.deepEqual(
		labels(),
		initialLabels,
		"tri-state labels NEVER morph to 'Allow asking again'",
	);
	const denyBtn = container.querySelector('[data-location-access="deny"]');
	// Access write not yet made; click Block location requests tri-state button:
	click(denyBtn);
	await flush(40);
	const denySelected = container.querySelector('[data-location-access="deny"]');
	assert.equal(denySelected.getAttribute("aria-pressed"), "true");
	assert.ok(
		denySelected.textContent.includes(t("ui.places.settings.access_deny")),
	);
	// Danger weight class (bg-danger / text-on-danger / variant danger) present, not neutral primary
	assert.ok(
		/danger|destructive/.test(denySelected.className),
		`deny selected button uses danger variant class: ${denySelected.className}`,
	);
	assert.ok(
		container.textContent.includes(t("ui.places.settings.access_blocked_hint")),
	);
});

test("D4: initial deny state renders Block location requests pressed with danger variant and blocked hint without click", async () => {
	const initialDeny = lopSummary({
		privacy: {
			location_access: "deny",
			location_precision: "balanced",
			location_ip_fallback: false,
		},
	});
	const { client } = makeClient(initialDeny);
	const { container } = mount(h(LocationPrivacyControls, { client }));
	await flush(40);
	const denyBtn = container.querySelector('[data-location-access="deny"]');
	assert.equal(denyBtn.getAttribute("aria-pressed"), "true");
	assert.match(denyBtn.className, /danger/);
	assert.ok(
		container.textContent.includes(t("ui.places.settings.access_blocked_hint")),
	);
});

test("D11: network_approx switch writes serialize per key and aria-checked follows persisted server state", async () => {
	let inFlight = 0;
	let maxInFlight = 0;
	const seenEnabled = [];
	const resolvers = [];
	const { client } = makeClient(lopSummary(), {
		updateConsent: (params) => {
			seenEnabled.push(params.enabled);
			inFlight++;
			maxInFlight = Math.max(maxInFlight, inFlight);
			return new Promise((resolve) => {
				resolvers.push(() => {
					inFlight--;
					resolve(
						lopSummary({
							network_approx: params.enabled,
							privacy: {
								location_access: "ask",
								location_precision: "balanced",
								location_ip_fallback: params.enabled,
							},
						}),
					);
				});
			});
		},
	});
	const { container } = mount(h(LocationPrivacyControls, { client }));
	await flush(40);

	const sw =
		container.querySelector(
			'[data-search-row="privacy.location_network_approx"] [role="switch"]',
		) ??
		container.querySelector(
			'[data-search-row="privacy.location_network_approx"] button[aria-checked]',
		);
	assert.ok(sw, "network_approx switch found with role=switch / aria-checked");
	assert.equal(sw.getAttribute("aria-checked"), "false");

	// Two rapid toggles while first write is still in flight
	click(sw);
	await flush(10);
	click(sw);
	await flush(15);
	assert.equal(
		maxInFlight,
		1,
		"per-key serialization keeps at most 1 concurrent network_approx write",
	);
	assert.deepEqual(
		seenEnabled,
		[true],
		"second write not dispatched until first settles",
	);

	await act(async () => {
		resolvers[0]();
		await new Promise((r) => setTimeout(r, 30));
	});
	assert.deepEqual(
		seenEnabled,
		[true, false],
		"second queued write dispatches after first with latest intent",
	);
	await act(async () => {
		resolvers[1]();
		await new Promise((r) => setTimeout(r, 30));
	});
	const swAfter =
		container.querySelector(
			'[data-search-row="privacy.location_network_approx"] [role="switch"]',
		) ??
		container.querySelector(
			'[data-search-row="privacy.location_network_approx"] button[aria-checked]',
		);
	assert.equal(
		swAfter.getAttribute("aria-checked"),
		"false",
		"aria-checked matches final persisted state",
	);
});

test("D7: unavailable renders role=alert + Retry that re-runs load() and recovers", async () => {
	let attempts = 0;
	const client = {
		load: async () => {
			attempts++;
			if (attempts === 1) throw new Error("serve restarting");
			return lopSummary();
		},
		updateConsent: async () => lopSummary(),
		revoke: async () => lopSummary(),
	};
	const { container } = mount(h(LocationPrivacyControls, { client }));
	await flush(40);
	assert.ok(
		container.querySelector('[data-location-unavailable][role="alert"]'),
	);
	const retry = container.querySelector("[data-location-retry]");
	assert.ok(retry?.textContent.includes(t("ui.common.actions.retry")));
	click(retry);
	await flush(50);
	assert.equal(attempts, 2, "Retry re-invokes load()");
	assert.equal(container.querySelector("[data-location-unavailable]"), null);
	assert.ok(
		container.querySelector('[data-location-privacy-controls="ready"]'),
	);
});

test("Phase-1 gating & D3 hierarchy: PrivacyPanelContent omits LocationPrivacyControls on pure web, mounts on Electron inside SettingsPanel gap-8 with H2 panel title and H3 section title", async () => {
	const originalApi = window.api;
	const hadApi = "api" in window;
	cleanups.push(() => {
		if (hadApi) window.api = originalApi;
		else window.api = undefined;
	});

	const renderPanel = () => {
		const qc = new QueryClient({
			defaultOptions: {
				queries: { retry: false, gcTime: 0 },
				mutations: { retry: false },
			},
		});
		return h(
			QueryClientProvider,
			{ client: qc },
			h(
				MemoryRouter,
				{ initialEntries: ["/settings"] },
				h(
					SettingsPanel,
					{
						id: "privacy",
						active: true,
						title: t("ui.settings.privacy.title"),
					},
					h(PrivacyPanelContent, {}),
				),
			),
		);
	};

	// 1. Pure web: window.api undefined -> NO LocationPrivacyControls, NO dead Retry box
	window.api = undefined;
	const web = mount(renderPanel());
	await flush(50);
	assert.equal(
		web.container.querySelector("[data-location-privacy-controls]"),
		null,
		"pure web never mounts LocationPrivacyControls",
	);
	web.unmount();

	// 2. Electron: window.api.desktop.request present -> mounts with real client; mock request returns summary
	window.api = {
		desktop: {
			request: async (req) => {
				if (req.op === "location.consent.get") {
					return { status: 200, body: lopSummary() };
				}
				return { status: 200, body: {} };
			},
		},
	};
	const el = mount(h(StrictMode, null, renderPanel()));
	await flush(70);
	const panel = el.container.querySelector('[data-settings-panel="privacy"]');
	assert.ok(panel);
	const controls = panel.querySelector("[data-location-privacy-controls]");
	assert.ok(
		controls,
		"Electron mounts LocationPrivacyControls inside Privacy panel",
	);
	assert.equal(
		controls.getAttribute("data-location-privacy-controls"),
		"ready",
		"controls loaded via Electron bridge",
	);

	// D3: panel has ONE h2 (`Privacy`); Location privacy heading is H3; wrapper uses gap-8 (32px)
	const h2s = panel.querySelectorAll("h2");
	assert.equal(h2s.length, 1, `exactly one h2 in panel, got ${h2s.length}`);
	assert.equal(h2s[0].textContent.trim(), t("ui.settings.privacy.title"));
	const h3s = Array.from(panel.querySelectorAll("h3")).map((x) =>
		x.textContent.trim(),
	);
	assert.ok(
		h3s.includes(t("ui.places.settings.section_title")),
		`Location privacy is an H3 block title: ${JSON.stringify(h3s)}`,
	);
	const gapDiv = panel.querySelector(".gap-8");
	assert.ok(
		gapDiv,
		"SettingsPanel multi-block wrapper uses gap-8 (32px) between PrivacySection and LocationPrivacyControls",
	);
	// Verify LocationPrivacyControls' SettingsSection and PrivacySection (if present) are direct block children of gap-8 container
	assert.ok(gapDiv.contains(controls));
});
