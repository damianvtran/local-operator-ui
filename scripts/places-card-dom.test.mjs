const PLACE_ID_RE_TEST = /^[A-Za-z0-9_:-]{1,128}$/;
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

/**
 * Mounted jsdom interaction tests for `PlacesCard` (M1, M2, M3, D1, S-5, D5) driving
 * the SHIPPED default transport path (`location-api.ts` -> `desktop-api.ts` ->
 * `window.api.desktop.request` / `.media`) and the shipped `CanonicalTranscript`
 * tool-row branch (`BridgeDetail` / `ToolRow`), not just prop overrides.
 */

// Bundles must live on the same filesystem root where Node resolves `react` from
// node_modules: write inside `node_modules/.cache` (gitignored) and delete on exit.
const outDir = join(process.cwd(), "node_modules/.cache");
import { mkdirSync } from "node:fs";
mkdirSync(outDir, { recursive: true });
const bundlePath = join(
	outDir,
	`places-card-dom-${process.pid}-${Math.random().toString(36).slice(2)}.mjs`,
);

const built = await build({
	stdin: {
		contents: `
export { PlacesCard } from "./src/renderer/src/features/chat/canonical/places-card";
export { useSettingsDialogStore } from "./src/renderer/src/features/settings/settings-dialog-store";
export { CanonicalTranscript } from "./src/renderer/src/features/chat/canonical/canonical-transcript";
export { EMPTY_TRANSCRIPT, applyEvent } from "./src/renderer/src/features/chat/canonical/transcript-reducer";
export { setLocale, t } from "./src/i18n";
export { createElement, useRef } from "react";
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
		".png": "dataurl",
		".svg": "dataurl",
		".jpg": "dataurl",
		".webp": "dataurl",
		".woff": "empty",
		".woff2": "empty",
	},
	define: { "import.meta.env": "globalThis.__PLACES_DOM_ENV__" },
	banner: {
		js: 'import { createRequire as __cr } from "node:module"; const require = __cr(process.cwd() + "/package.json"); import * as __R from "react"; globalThis.React = globalThis.React ?? __R;',
	},
});
void built;

// JSDOM environment before dynamic import of component graph.
const { JSDOM } = await import("jsdom");
const dom = new JSDOM("<!doctype html><html><body></body></html>", {
	url: "http://localhost/chat",
	pretendToBeVisual: true,
});
const { window } = dom;
globalThis.__PLACES_DOM_ENV__ = {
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

const keys = [
	"window",
	"document",
	"navigator",
	"Element",
	"HTMLElement",
	"HTMLButtonElement",
	"HTMLImageElement",
	"Node",
	"NodeList",
	"SVGElement",
	"Event",
	"MouseEvent",
	"CustomEvent",
	"KeyboardEvent",
	"MutationObserver",
	"getComputedStyle",
	"localStorage",
];
for (const k of keys) {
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

// In-memory object URL registry so map URL identity and revokes are observable.
const blobRegistry = new Map();
let blobSeq = 0;
const revokedUrls = [];
globalThis.URL.createObjectURL = (blob) => {
	const url = `blob:places-test-${++blobSeq}`;
	blobRegistry.set(url, blob);
	return url;
};
globalThis.URL.revokeObjectURL = (url) => {
	revokedUrls.push(url);
	blobRegistry.delete(url);
};
window.URL.createObjectURL = globalThis.URL.createObjectURL;
window.URL.revokeObjectURL = globalThis.URL.revokeObjectURL;

function makePng(seedByte = 1, extra = 64) {
	return new Uint8Array([
		0x89,
		0x50,
		0x4e,
		0x47,
		0x0d,
		0x0a,
		0x1a,
		0x0a,
		...new Array(extra).fill(seedByte),
	]);
}

const mod = await import(pathToFileURL(bundlePath).href);
rmSync(bundlePath, { force: true });
const {
	PlacesCard,
	useSettingsDialogStore,
	CanonicalTranscript,
	setLocale,
	t,
	useRef,
	createElement: h,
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

function click(el) {
	if (!el) throw new Error("click target missing");
	act(() => {
		el.dispatchEvent(
			new window.MouseEvent("click", {
				bubbles: true,
				cancelable: true,
				button: 0,
			}),
		);
	});
}

async function flush(ms = 30) {
	await act(async () => {
		await new Promise((r) => setTimeout(r, ms));
	});
}

function mount(node) {
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	cleanups.push(() => {
		act(() => root.unmount());
		container.remove();
	});
	act(() => root.render(node));
	const unmount = () => {
		act(() => {
			root.unmount();
			container.remove();
		});
	};
	return {
		container,
		root,
		unmount,
		rerender: (n) => act(() => root.render(n)),
	};
}

function baseDetails(overrides = {}) {
	return {
		action: "search",
		state: "ready",
		status: "ok",
		is_error: false,
		results: [
			{
				place_id: "ChIJabc",
				name: "Pilot Coffee Roasters",
				short_address: "245 Queen St W",
				rating: 4.6,
				user_ratings_total: 1234,
				maps_uri: "https://www.google.com/maps/place/?q=place_id:ChIJabc",
			},
		],
		map_image: {
			digest: "a".repeat(32),
			attachment_id: "b".repeat(32),
			mime_type: "image/png",
			center: { lat: 43.649, lng: -79.398 },
			zoom: 15,
			aspect_w: 960,
			aspect_h: 520,
		},
		...overrides,
	};
}

const scope = { sessionId: "abcdef123456", childId: null };

test("M1 / D1 / N2 (S-4): initial attachment map renders via sessions.attachment with attachment_id; Refresh map failure keeps prior image & localized note; success swaps URL", async () => {
	const originalApi = window.api;
	const mediaCalls = [];
	let staticMapShouldFail = true;
	window.api = {
		desktop: {
			request: async () => ({ status: 200, body: {} }),
			media: async (req) => {
				mediaCalls.push(req);
				if (req.op === "sessions.attachment") {
					return {
						status: 200,
						kind: "bytes",
						mimeType: "image/png",
						data: makePng(1, 40),
					};
				}
				if (req.op === "maps.staticmap") {
					if (staticMapShouldFail) {
						return { status: 502, kind: "error", message: "upstream 500" };
					}
					return {
						status: 200,
						kind: "bytes",
						mimeType: "image/png",
						data: makePng(9, 120),
					};
				}
				return { status: 404, kind: "error", message: "unexpected" };
			},
		},
	};
	cleanups.push(() => {
		window.api = originalApi;
	});

	const entry = {
		id: "row-m1",
		tool: "places",
		phase: "done",
		details: baseDetails(),
		images: [],
	};
	const { container, unmountLater } = (() => {
		const m = mount(h(PlacesCard, { entry, scope }));
		cleanups.push(m.unmount);
		return { container: m.container };
	})();
	void unmountLater;
	await flush(80);

	const imgBefore = container.querySelector("img[data-places-map]");
	assert.ok(imgBefore, "initial map <img> rendered from attachment bytes");
	const initialSrc = imgBefore.getAttribute("src");
	assert.ok(initialSrc?.startsWith("blob:"), `blob src: ${initialSrc}`);
	// attachment_id ("b"*32) preferred over digest ("a"*32)
	const attCalls = mediaCalls.filter((c) => c.op === "sessions.attachment");
	assert.ok(attCalls.length >= 1);
	assert.equal(attCalls[0].digest, "b".repeat(32));
	assert.equal(attCalls[0].sessionId, "abcdef123456");

	// Click Refresh map (default fetcher -> fetchStaticMapObjectUrl -> desktopMedia)
	const refreshBtn = container.querySelector("[data-places-refresh-map]");
	assert.ok(
		refreshBtn,
		"Refresh map button shown on Electron with valid geometry",
	);
	assert.ok(refreshBtn.textContent.includes("Refresh map"));
	await act(async () => {
		refreshBtn.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
		await new Promise((r) => setTimeout(r, 60));
	});

	const imgAfterFail = container.querySelector("img[data-places-map]");
	assert.ok(
		imgAfterFail,
		"prior map image STILL mounted after refresh failure",
	);
	assert.equal(
		imgAfterFail.getAttribute("src"),
		initialSrc,
		"prior map src unchanged on refresh failure (never blank/hidden)",
	);
	const errNote = container.querySelector("[data-places-map-refresh-error]");
	assert.ok(errNote, "localized map refresh failure note shown");
	assert.ok(
		errNote.textContent.includes("Couldn't refresh the map. Try again."),
	);
	// Staticmap request used closed inner body (no lat/lng/strip_metadata/scale)
	const staticCalls = mediaCalls.filter((c) => c.op === "maps.staticmap");
	assert.equal(staticCalls.length, 1);
	assert.ok(!("lat" in staticCalls[0].request));
	assert.ok(!("strip_metadata" in staticCalls[0].request));
	assert.deepEqual(staticCalls[0].request.center, {
		lat: 43.649,
		lng: -79.398,
	});
	assert.equal(staticCalls[0].request.size, "card");

	// Now succeed and assert the image src CHANGES to a new map render
	staticMapShouldFail = false;
	await act(async () => {
		container
			.querySelector("[data-places-refresh-map]")
			.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
		await new Promise((r) => setTimeout(r, 80));
	});
	const imgAfterOk = container.querySelector("img[data-places-map]");
	assert.ok(imgAfterOk, "map <img> still present after successful refresh");
	const newSrc = imgAfterOk.getAttribute("src");
	assert.ok(
		newSrc && newSrc !== initialSrc,
		`src changed after refresh: ${initialSrc} -> ${newSrc}`,
	);
	assert.equal(
		container.querySelector("[data-places-map-refresh-error]"),
		null,
		"error note cleared after success",
	);
});

test("S-5: stub Refresh details filters malformed place_ids, caps at 10 per-place maps.details requests, never calls maps.staticmap, replaces estimate", async () => {
	const validIds = Array.from({ length: 15 }, (_, i) => `ChIJabc${i}`);
	const invalidIds = ["bad id!", "", "x".repeat(129)];
	const requests = [];
	const mediaRequests = [];
	window.api = {
		desktop: {
			request: async (req) => {
				requests.push(req);
				if (req.op === "maps.details") {
					return {
						status: 200,
						body: {
							place_id: req.place_id,
							name: `Refreshed ${req.place_id}`,
							rating: 4.5,
							user_ratings_total: 12,
							cost_usd: 0.017,
							maps_uri: `https://www.google.com/maps/place/?q=place_id:${req.place_id}`,
						},
					};
				}
				return { status: 200, body: {} };
			},
			media: async (req) => {
				mediaRequests.push(req);
				return { status: 404, kind: "error" };
			},
		},
	};
	const details = baseDetails({
		state: "stub",
		card_stub: true,
		place_ids: [...invalidIds, ...validIds],
		results: [],
		cost_usd: undefined,
		cost: undefined,
	});
	const entry = {
		id: "row-stub-s5",
		tool: "places",
		phase: "done",
		details,
		images: [],
	};
	const { container } = mount(
		h(PlacesCard, { entry, scope: null, isRunning: false }),
	);
	await flush(40);
	assert.ok(
		container.textContent.includes("per place"),
		`stub estimate shown initially: ${container.textContent}`,
	);
	const btn = container.querySelector("[data-places-refresh]");
	assert.ok(btn, "Refresh details button present");
	click(btn);
	await flush(80);
	const detailCalls = requests.filter((r) => r.op === "maps.details");
	assert.equal(
		detailCalls.length,
		10,
		`expected 10 capped maps.details calls, got ${detailCalls.length}`,
	);
	const seen = new Set();
	for (const r of detailCalls) {
		assert.match(
			r.place_id,
			PLACE_ID_RE_TEST,
			`every place_id valid: ${String(r.place_id)}`,
		);
		assert.ok(
			validIds.includes(r.place_id),
			`never fetch invalid id: ${r.place_id}`,
		);
		seen.add(r.place_id);
	}
	assert.equal(seen.size, 10, "no duplicate ids fetched");
	assert.equal(
		mediaRequests.filter((r) => r.op === "maps.staticmap").length,
		0,
		"S-5: zero paid maps.staticmap calls during Refresh details",
	);
	assert.ok(
		container.textContent.includes("Refreshed ChIJabc0"),
		"refreshed place names rendered",
	);
	assert.ok(
		!container.textContent.includes("per place"),
		"stub estimate replaced after refresh",
	);
});

function CanonicalTranscriptWithScope({ transcript, sessionId }) {
	const containerRef = useRef(null);
	return h(CanonicalTranscript, {
		transcript,
		frontend: null,
		attachmentScope: sessionId ? { sessionId, childId: null } : null,
		gate: null,
		waiting: false,
		starting: false,
		startingAfterId: null,
		loadingOlder: false,
		onLoadOlder: async () => true,
		containerRef,
		isSmallView: false,
		status: "live",
		failure: null,
		awaitingHydration: false,
		onReconnect: () => {},
		stopping: false,
	});
}

function makeToolRecord(idFields, detailsPatch = {}) {
	return {
		kind: "tool",
		id: idFields.id,
		ts: 1790000000000,
		toolCallId: idFields.toolCallId,
		toolName: "places",
		intent: null,
		args: { action: "nearby" },
		phase: "running",
		argumentBytes: 0,
		output: null,
		isError: false,
		notRunReason: null,
		notRunKind: null,
		neverSent: false,
		durationS: null,
		startedAt: 1790000000000,
		endedAt: null,
		images: [],
		added: 0,
		removed: 0,
		diff: null,
		stopped: false,
		details: {
			action: "nearby",
			state: "pending",
			status: "location_pending",
			request_id: "req-live-1",
			target_label: "Damian’s iPhone",
			results: [],
			...detailsPatch,
			location_progress: {
				phase: "awaiting_os_permission",
				elapsed_s: 4,
				target_label: "Damian’s iPhone",
				request_id: detailsPatch.request_id ?? "req-live-1",
			},
		},
	};
}

function transcriptOfRecords(records) {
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

test("M2 / D5: live pending in real CanonicalTranscript shows Cancel via onCancelPending -> location.cancel; cancelling aria-busy; 409 idempotent no error; 500 error note", async () => {
	const requests = [];
	let pendingResponder = null;
	window.api = {
		desktop: {
			request: async (req) => {
				requests.push(req);
				if (req.op === "location.cancel") {
					return new Promise((resolve) => {
						pendingResponder = resolve;
					});
				}
				return { status: 200, body: {} };
			},
			media: async () => ({ status: 404, kind: "error" }),
		},
	};
	const qc = new QueryClient({
		defaultOptions: {
			queries: { retry: false, gcTime: 0 },
			mutations: { retry: false },
		},
	});
	const record = makeToolRecord({
		id: "tool:places-live-1",
		toolCallId: "places-live-1",
	});
	const mnt = mount(
		h(
			QueryClientProvider,
			{ client: qc },
			h(
				MemoryRouter,
				{ initialEntries: ["/chat"] },
				h(CanonicalTranscriptWithScope, {
					transcript: transcriptOfRecords([record]),
					sessionId: "abcdef123456",
				}),
			),
		),
	);
	cleanups.push(mnt.unmount);
	await flush(60);

	// CanonicalTranscript collapses or renders rows depending on trace fold: find PlacesCard anywhere in DOM.
	const card = mnt.container.querySelector('[data-places-card="pending"]');
	assert.ok(
		card,
		`CanonicalTranscript mounted live pending PlacesCard: html head ${mnt.container.innerHTML.slice(0, 600)}`,
	);
	const btn = card.querySelector("[data-places-cancel]");
	assert.ok(
		btn,
		"Cancel button rendered in CanonicalTranscript live pending card",
	);
	const elapsed = card.querySelector("[data-places-elapsed]");
	assert.ok(elapsed, "live elapsed clock badge rendered");
	assert.ok(
		elapsed.textContent.includes("4"),
		`elapsed anchored on server elapsed_s=4, got ${elapsed.textContent}`,
	);

	click(btn);
	await flush(20);
	const btnBusy = card.querySelector("[data-places-cancel]");
	assert.ok(btnBusy);
	assert.equal(btnBusy.getAttribute("aria-busy"), "true");
	assert.ok(btnBusy.disabled, "Cancel disabled while cancelling");
	assert.ok(
		btnBusy.textContent.includes(t("ui.places.cancelling")),
		`button shows Cancelling…: ${btnBusy.textContent}`,
	);
	const cancelReqs = requests.filter((r) => r.op === "location.cancel");
	assert.equal(
		cancelReqs.length,
		1,
		"exactly one location.cancel request sent",
	);
	assert.deepEqual(cancelReqs[0], {
		op: "location.cancel",
		session_id: "abcdef123456",
		request_id: "req-live-1",
	});
	click(btnBusy);
	await flush(5);
	assert.equal(
		requests.filter((r) => r.op === "location.cancel").length,
		1,
		"no double submit while cancelling",
	);

	assert.ok(pendingResponder, "deferred cancel captured");
	pendingResponder({ status: 409, body: { detail: "already_closed" } });
	await flush(30);
	assert.equal(
		card.querySelector("[data-places-cancel-error]"),
		null,
		"409 idempotent cancel shows no error",
	);
	assert.ok(
		card.querySelector("[data-places-cancel-done]"),
		"409 idempotent cancel shows settled confirmation",
	);
	mnt.unmount();

	// 3. Fresh card where cancel returns 500 -> inline error note + Cancel re-enabled.
	window.api.desktop.request = async (req) => {
		requests.push(req);
		if (req.op === "location.cancel")
			return { status: 500, body: { error: "boom" } };
		return { status: 200, body: {} };
	};
	const record2 = makeToolRecord(
		{ id: "tool:places-live-500", toolCallId: "places-live-500" },
		{ request_id: "req-live-500" },
	);
	const m2 = mount(
		h(
			QueryClientProvider,
			{ client: qc },
			h(
				MemoryRouter,
				{ initialEntries: ["/chat"] },
				h(CanonicalTranscriptWithScope, {
					transcript: transcriptOfRecords([record2]),
					sessionId: "abcdef123456",
				}),
			),
		),
	);
	await flush(60);
	const btn2 = m2.container.querySelector("[data-places-cancel]");
	assert.ok(btn2, "second live card has Cancel");
	click(btn2);
	await flush(40);
	const errNote = m2.container.querySelector("[data-places-cancel-error]");
	assert.ok(errNote, "500 cancel failure shows inline error note");
	assert.ok(
		errNote.textContent.includes("Try again"),
		`error note copy: ${errNote.textContent}`,
	);
	const btnAfterFail = m2.container.querySelector("[data-places-cancel]");
	assert.ok(!btnAfterFail.disabled, "Cancel re-enabled after failure");
	m2.unmount();
});

test("M3: settled location_pending creates NO setInterval, shows calm info copy, no Google brand strip, no model imperative", async () => {
	let intervalCount = 0;
	const origSI = globalThis.setInterval;
	const origWinSI = window.setInterval;
	globalThis.setInterval = (...args) => {
		intervalCount++;
		return origSI(...args);
	};
	window.setInterval = (...args) => {
		intervalCount++;
		return origWinSI(...args);
	};
	cleanups.push(() => {
		globalThis.setInterval = origSI;
		window.setInterval = origWinSI;
	});

	const entry = {
		id: "row-settled",
		tool: "places",
		phase: "done",
		details: {
			action: "nearby",
			state: "pending",
			status: "location_pending",
			instruction: "Offer to search around a named neighborhood.",
			message:
				"Location sharing wasn't enabled. Offer to search around a named neighborhood.",
			results: [],
			target_label: "Damian’s iPhone",
			request_id: "req-settled-1",
		},
		images: [],
	};
	const { container } = mount(
		h(PlacesCard, { entry, scope: null, isRunning: false }),
	);
	await flush(40);
	assert.equal(
		intervalCount,
		0,
		"no 1 Hz setInterval on settled non-running card",
	);
	assert.ok(container.querySelector('[data-places-card="awaiting_location"]'));
	assert.equal(container.querySelector("[data-places-cancel]"), null);
	assert.equal(container.querySelector("[data-places-brand]"), null);
	assert.ok(!container.textContent.includes("Offer to"));
	assert.ok(container.textContent.includes("Location not shared yet"));
});

test("Pure web (no window.api): zero /__desktop/media requests, no Refresh map dead button, no broken map text, Open in Google Maps links intact", async () => {
	const hadApi = "api" in window;
	const prevApi = window.api;
	window.api = undefined;
	let fetchCalls = 0;
	const origFetch = globalThis.fetch;
	const origWinFetch = window.fetch;
	const countingFetch = (...args) => {
		fetchCalls++;
		return Promise.resolve(new Response("no", { status: 404 }));
	};
	globalThis.fetch = countingFetch;
	window.fetch = countingFetch;
	cleanups.push(() => {
		globalThis.fetch = origFetch;
		window.fetch = origWinFetch;
		if (hadApi) window.api = prevApi;
	});

	const entry = {
		id: "row-web",
		tool: "places",
		phase: "done",
		details: baseDetails(),
		images: [],
	};
	const { container } = mount(
		h(PlacesCard, { entry, scope: null, isRunning: false }),
	);
	await flush(60);
	assert.equal(
		fetchCalls,
		0,
		"pure web made zero fetch calls (no /__desktop/media)",
	);
	assert.equal(
		container.querySelector("[data-places-refresh-map]"),
		null,
		"no dead Refresh map button without transport",
	);
	assert.ok(
		!container.textContent.includes("Map preview unavailable"),
		"no broken Map preview unavailable text",
	);
	assert.ok(
		container.querySelectorAll("[data-places-row]").length === 1,
		"place rows still render",
	);
	const links = Array.from(container.querySelectorAll("a[href]")).map((a) =>
		a.getAttribute("href"),
	);
	assert.ok(
		links.some((h) => h.startsWith("https://www.google.com/maps/")),
		"Open in Google Maps link present",
	);
	assert.ok(
		container
			.querySelector("[data-places-brand]")
			?.textContent.includes("Google Maps"),
		"brand attribution retained",
	);
});

test("D6: Open Settings recovery action on location_declined opens Settings Privacy panel on Electron and is absent on pure web", async () => {
	const hadApi = window.api;
	cleanups.push(() => {
		window.api = hadApi;
		try {
			useSettingsDialogStore.getState().closeSettings();
		} catch {}
	});
	window.api = {
		desktop: { request: async () => ({ status: 200, body: {} }) },
	};
	const entry = {
		id: "row-declined-settings",
		tool: "places",
		phase: "done",
		details: {
			action: "nearby",
			state: "error",
			status: "location_declined",
			is_error: false,
			instruction: "Offer to search around a named neighborhood.",
			message:
				"Location sharing wasn't enabled. Offer to search around a named neighborhood.",
			results: [],
		},
		images: [],
	};
	const m1 = mount(h(PlacesCard, { entry, scope: null, isRunning: false }));
	await flush(40);
	const openBtn = m1.container.querySelector("[data-places-open-settings]");
	assert.ok(
		openBtn,
		"Open Settings recovery button rendered on Electron refusal card",
	);
	assert.ok(
		openBtn.textContent.includes("Open Settings"),
		`button label: ${openBtn.textContent}`,
	);
	useSettingsDialogStore.getState().closeSettings();
	click(openBtn);
	await flush(20);
	const st = useSettingsDialogStore.getState();
	assert.equal(
		st.open,
		true,
		"clicking Open Settings opens settings dialog store",
	);
	assert.equal(st.panel, "privacy", "opens Privacy panel target");
	m1.unmount();

	// Pure web: no Electron privacy panel -> never render a dead Open Settings button.
	window.api = undefined;
	const m2 = mount(h(PlacesCard, { entry, scope: null, isRunning: false }));
	await flush(40);
	assert.equal(
		m2.container.querySelector("[data-places-open-settings]"),
		null,
		"pure web never shows dead Open Settings button",
	);
	m2.unmount();
});
