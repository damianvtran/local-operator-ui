import assert from "node:assert/strict";
import { unlink, writeFile } from "node:fs/promises";
import { after, test } from "node:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { createElement as h } from "react";

const queryClient = new QueryClient({
	defaultOptions: { queries: { retry: false, gcTime: 0 } },
});

/*
 * THE MOUNT AT THE END OF THIS FILE IS `transcript-foot-slot.test.mjs`'s BOOT,
 * verbatim in shape: the production `CanonicalTranscript` in jsdom with the
 * shims the renderer's imports expect (React DOM feature-detects `document` at
 * import time, the preference readers want `matchMedia` on the global and on
 * the jsdom window, and the tool rows observe their own mutations). It is
 * installed BEFORE the bundle is imported for that reason.
 */
const bootstrapDOM = new JSDOM("<!doctype html>", {
	url: "http://localhost/",
	pretendToBeVisual: true,
});
const { window } = bootstrapDOM;
const originals = new Map();
const shims = {
	window,
	document: window.document,
	HTMLElement: window.HTMLElement,
	Node: window.Node,
	Element: window.Element,
	SVGElement: window.SVGElement,
	MouseEvent: window.MouseEvent,
	KeyboardEvent: window.KeyboardEvent,
	FocusEvent: window.FocusEvent,
	Event: window.Event,
	CustomEvent: window.CustomEvent,
	localStorage: window.localStorage,
	navigator: window.navigator,
	getComputedStyle: window.getComputedStyle.bind(window),
	requestAnimationFrame: () => 0,
	cancelAnimationFrame: () => {},
	IS_REACT_ACT_ENVIRONMENT: true,
	ResizeObserver: class {
		observe() {}
		unobserve() {}
		disconnect() {}
	},
	matchMedia: (query) => ({
		matches: false,
		media: query,
		onchange: null,
		addEventListener() {},
		removeEventListener() {},
		addListener() {},
		removeListener() {},
		dispatchEvent: () => false,
	}),
};
for (const [key, value] of Object.entries(shims)) {
	originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
	Object.defineProperty(globalThis, key, {
		configurable: true,
		writable: true,
		value,
	});
}
/* `useMediaQuery` inside the rows reads the jsdom window's, not the global. */
window.matchMedia ??= shims.matchMedia;
const { createRoot } = await import("react-dom/client");
const { act } = await import("react");
after(() => {
	queryClient.clear();
	bootstrapDOM.window.close();
	for (const [key, descriptor] of originals) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else delete globalThis[key];
	}
});

const bundle = await build({
	stdin: {
		contents: `export { CanonicalTranscript } from "./src/renderer/src/features/chat/canonical/canonical-transcript";
 export { EMPTY_TRANSCRIPT } from "./src/renderer/src/features/chat/canonical/transcript-reducer";
 export { MemoryRouter } from "react-router-dom";`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	mainFields: ["module", "main"],
	conditions: ["import"],
	jsx: "automatic",
	alias: {
		"@renderer": "./src/renderer/src",
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
		"@assets": "./src/renderer/src/assets",
	},
	loader: {
		".css": "empty",
		".svg": "text",
		".png": "dataurl",
		".webp": "dataurl",
	},
	// The renderer's `import.meta.env`, which `@shared/config` reads at module
	// scope; nothing here reads a VITE_ variable (the recipe every transcript
	// DOM suite in this directory uses).
	define: { "import.meta.env": "{}" },
	external: [
		"react",
		"react-dom",
		"react-dom/client",
		"react-dom/server",
		"react/jsx-runtime",
		"@tanstack/react-query",
	],
});
const bundlePath = new URL("./_busy-wait.bundle.mjs", import.meta.url);
await writeFile(bundlePath, bundle.outputFiles[0].text);
let CanonicalTranscript;
let EMPTY_TRANSCRIPT;
let MemoryRouter;
try {
	({ CanonicalTranscript, EMPTY_TRANSCRIPT, MemoryRouter } = await import(
		bundlePath.href
	));
} finally {
	await unlink(bundlePath);
}

const queue = (...ids) =>
	ids.map((id) => ({ id, text: "x", status: "queued" }));
const TS = 1_760_000_000_000;

/** The shape `appendPendingUser` paints and the durable row keeps: id = request id. */
const userRow = (id, text = "Ship the busy-send receipts.") => ({
	kind: "user",
	id,
	ts: TS,
	text,
	images: [],
});

/** The queue can outlive the streaming bit without indicating failure. */
const frame = (queued, streaming = true) => ({
	// No checkpoint fetch: this is an isolated draft pane.
	session_id: "",
	streaming,
	queued_steering: queued,
});

const mountPane = (records) => {
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	const pane = {
		container,
		render: async (nextFrontend, undelivered = null) => {
			await act(async () => {
				root.render(
					h(
						MemoryRouter,
						{},
						h(
							QueryClientProvider,
							{ client: queryClient },
							h(CanonicalTranscript, {
								transcript: { ...EMPTY_TRANSCRIPT, records },
								frontend: nextFrontend,
								undelivered,
								gate: null,
								waiting: false,
								awaitingHydration: false,
								loadingOlder: false,
								onLoadOlder: async () => true,
								containerRef: { current: container },
								isSmallView: false,
								status: "live",
								failure: null,
								onReconnect: () => {},
							}),
						),
					),
				);
			});
		},
		labels: () =>
			[...container.querySelectorAll("[data-busy-wait]")].map(
				(node) => node.textContent,
			),
		unmount: async () => {
			await act(async () => root.unmount());
			container.remove();
		},
	};
	return pane;
};

test("queued, joined and post-turn echoes need no status row; errors still belong to their message", async (t) => {
	const records = [
		userRow("req-s", "<reply-to>Testing</reply-to>\nCheck the results."),
		userRow("req-q"),
		userRow("req-b"),
	];
	const pane = mountPane(records);
	t.after(pane.unmount);
	for (const streaming of [true, false]) {
		const frontend = frame(queue("req-s", "req-q", "req-b"), streaming);
		await pane.render(frontend);
		const text = pane.container.textContent;
		assert.ok(text.includes("Testing") && text.includes("Check the results."));
		assert.equal(
			pane.container.querySelectorAll('[data-stamp="turn"]').length,
			3,
		);
		assert.deepEqual(pane.labels(), []);
		assert.ok(!text.includes("Not delivered"));
		await pane.render(frontend, { recordId: "req-q", message: null });
		const rows = [...pane.container.querySelectorAll("[data-lo-message-row]")];
		assert.deepEqual(
			rows.map((row) => row.textContent.includes("Not delivered")),
			[false, true, false],
		);
		assert.deepEqual(pane.labels(), []);
	}
});

test("changing queue membership leaves mounted messages and the following answer untouched", async (t) => {
	const records = [
		userRow("one", "Check the build."),
		userRow("two", "And the tests."),
		{
			kind: "assistant",
			id: "answer",
			text: "Tests passed.",
			ts: TS + 3000,
			streaming: false,
		},
	];
	const pane = mountPane(records);
	t.after(pane.unmount);
	await pane.render(frame([]));
	const messages = () => [
		...pane.container.querySelectorAll("[data-lo-message-row]"),
	];
	const initial = messages();
	assert.equal(initial.length, 3);
	// Answer actions (e.g. speech capability) hydrate independently of delivery.
	const content = (node) =>
		(node.querySelector("[data-turn-answer]") ?? node).innerHTML;
	const html = initial.map(content);
	let reads = 0;
	for (const ids of [["one"], ["one", "two"], ["two"], []]) {
		await pane.render({
			...frame([]),
			get queued_steering() {
				reads++;
				return queue(...ids);
			},
		});
		const current = messages();
		assert.deepEqual(current.map(content), html);
		current.forEach((node, index) => assert.equal(node, initial[index]));
		assert.deepEqual(pane.labels(), []);
	}
	assert.equal(
		reads,
		0,
		"no per-frame queue signature or label fold in the transcript",
	);
});
