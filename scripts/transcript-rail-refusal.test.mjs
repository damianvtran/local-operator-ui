import assert from "node:assert/strict";
import { unlink, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

/*
 * THE REFUSED JUMP, PINNED (QA round 1, Q-1): the sentence a reader gets when
 * a checkpoint's row is further back than the near path can walk, and the fact
 * that it is said ONCE, as an INFO toast, through the real component.
 *
 * Why a mount and not a source pin: the sentence and its toast wiring are the
 * claim, and both are execution — the constant is private to
 * `canonical-transcript.tsx`, the toast goes through the toast channel
 * (sonner), and a refactor that renamed either while leaving the other behind
 * would keep any text pin green. So this file mounts the shipped
 * `CanonicalTranscript` with a scripted transport that serves a manifest whose
 * only checkpoint is NOT in the transcript and whose page fetches refuse; it
 * presses the tick and reads the sonner history back.
 *
 * Only the network is faked (the `desktop-api$` seam `use-checkpoints.test.mjs`
 * established): the component, the hook, the rail, the jump loop and the toast
 * channel are all the shipped ones.
 */

const bundle = await build({
	stdin: {
		contents: `export { CanonicalTranscript } from "./src/renderer/src/features/chat/canonical/canonical-transcript";
export { dbgRailRenders } from "./src/renderer/src/features/chat/canonical/checkpoint-rail";
export { __resetCheckpointManifestCache, loadCheckpointManifest } from "./src/renderer/src/features/chat/canonical/checkpoint-manifest-cache";
export { EMPTY_TRANSCRIPT, appendPendingUser, removeLocalRecord, applyEvent, applyHistoryPage } from "./src/renderer/src/features/chat/canonical/transcript-reducer";
export { MemoryRouter } from "react-router-dom";
export { toast } from "sonner";`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	jsx: "automatic",
	alias: {
		"@renderer": "./src/renderer/src",
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
		"@assets": "./src/renderer/src/assets",
	},
	mainFields: ["module", "main"],
	conditions: ["import"],
	// The app's config loader reads `import.meta.env` at import time; an empty
	// object is the established stand-in (`backend-error-surfaces.test.mjs`).
	define: { "import.meta.env": "{}" },
	loader: {
		".css": "empty",
		".svg": "text",
		".png": "dataurl",
		".webp": "dataurl",
	},
	external: [
		"react",
		"react-dom",
		"react-dom/server",
		"react/jsx-runtime",
		/* One copy with the provider below; the hook inside the bundle must find
		 * the client. */
		"@tanstack/react-query",
	],
	plugins: [
		{
			name: "checkpoints-transport-fixture",
			setup(builder) {
				builder.onResolve({ filter: /desktop-api$/ }, () => ({
					path: "transport",
					namespace: "checkpoints-fixture",
				}));
				builder.onLoad(
					{ filter: /.*/, namespace: "checkpoints-fixture" },
					() => ({
						contents: `export * from ${JSON.stringify(
							`${process.cwd()}/src/renderer/src/shared/api/local-operator/desktop-api.ts`,
						)}
export const desktopResult = (request) => globalThis.__railRequest(request);`,
						loader: "js",
						resolveDir: process.cwd(),
					}),
				);
			},
		},
	],
	write: false,
});

/*
 * The bootstrap DOM before the import, as `checkpoint-rail.test.mjs` documents:
 * module-scope environment probes (`canUseDOM`-style constants) capture a
 * browserless answer for the whole process otherwise.
 */
const bootstrap = new JSDOM("<!doctype html><div></div>", {
	url: "http://localhost/",
});
globalThis.window = bootstrap.window;
globalThis.document = bootstrap.window.document;
const bundlePath = new URL(
	"./_transcript-rail-refusal.bundle.mjs",
	import.meta.url,
);
await writeFile(bundlePath, bundle.outputFiles[0].text);
const {
	CanonicalTranscript,
	EMPTY_TRANSCRIPT,
	appendPendingUser,
	removeLocalRecord,
	applyEvent,
	applyHistoryPage,
	dbgRailRenders,
	__resetCheckpointManifestCache,
	loadCheckpointManifest,
	MemoryRouter,
	toast,
} = await import(bundlePath.href);
await unlink(bundlePath);
const { createRoot } = await import("react-dom/client");

/** The sentence, verbatim from `canonical-transcript.tsx`. */
const REFUSAL =
	"Could not reach that turn. It is further back than the loaded history — scroll up in the transcript to load more.";

/** The manifest's one checkpoint, absent from the empty transcript below. */
const checkpoint = {
	id: "u-old",
	kind: "user",
	turn: 1,
	ts: 1780000000,
	seq: 1,
	text: "an old message",
};

async function withTranscript(checkpoints, exercise) {
	__resetCheckpointManifestCache();
	const dom = new JSDOM("<!doctype html><div id='root'></div>", {
		url: "http://localhost/",
		pretendToBeVisual: true,
	});
	const { window } = dom;
	const originals = new Map();
	const shims = {
		CSS: { escape: (id) => id },
		window,
		document: window.document,
		HTMLElement: window.HTMLElement,
		HTMLButtonElement: window.HTMLButtonElement,
		HTMLInputElement: window.HTMLInputElement,
		Element: window.Element,
		Node: window.Node,
		Event: window.Event,
		CustomEvent: window.CustomEvent,
		MouseEvent: window.MouseEvent,
		KeyboardEvent: window.KeyboardEvent,
		MutationObserver: window.MutationObserver,
		NodeFilter: window.NodeFilter,
		getComputedStyle: window.getComputedStyle.bind(window),
		requestAnimationFrame: window.requestAnimationFrame.bind(window),
		cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
		ResizeObserver: class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
		IntersectionObserver: class {
			observe() {}
			unobserve() {}
			disconnect() {}
			takeRecords() {
				return [];
			}
		},
		localStorage: window.localStorage,
		sessionStorage: window.sessionStorage,
		matchMedia: (query) => ({
			matches: false,
			media: query,
			onchange: null,
			addListener() {},
			removeListener() {},
			addEventListener() {},
			removeEventListener() {},
			dispatchEvent() {
				return false;
			},
		}),
		IS_REACT_ACT_ENVIRONMENT: true,
	};
	for (const [name, value] of Object.entries(shims)) {
		originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
		Object.defineProperty(globalThis, name, {
			configurable: true,
			writable: true,
			value,
		});
	}

	/*
	 * The scripted transport. The manifest answers once; the jump's page fetch
	 * (`sessions.history`) refuses, which is the near path's budget dying at
	 * its first page. Every request is recorded so the assertions can name
	 * what was asked.
	 */
	const requests = [];
	globalThis.__railRequest = async (request) => {
		requests.push(request);
		if (request.op === "sessions.checkpoints") {
			if (typeof checkpoints === "function") return checkpoints(request);
			return {
				session_id: request.sessionId,
				index: { state: "ready" },
				checkpoints,
			};
		}
		throw new Error(`unscripted op ${request.op}`);
	};

	/*
	 * The transcript reads its cross-session visibility through react-query
	 * (`useCrossSessionHidden`), so this mount needs a provider. Nothing is
	 * seeded: no capabilities answer, so nothing is hidden - the fail-closed
	 * path - and `retry: false` keeps a failed negotiation from asking again
	 * behind the assertions.
	 */
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const containerRef = { current: null };
	const root = createRoot(window.document.getElementById("root"));
	const onLoadOlder = async () => false;
	const render = async (transcript, { session_id = "s1", ...options } = {}) => {
		await act(async () => {
			root.render(
				React.createElement(
					QueryClientProvider,
					{ client: queryClient },
					React.createElement(
						MemoryRouter,
						null,
						React.createElement(CanonicalTranscript, {
							frontend: { session_id },
							transcript,
							gate: null,
							waiting: false,
							starting: false,
							loadingOlder: false,
							// The near path's refuse-from-the-first-page arm: no page
							// ever applies, so the target can never be reached.
							onLoadOlder,
							containerRef,
							isSmallView: false,
							status: "live",
							failure: null,
							awaitingHydration: false,
							onReconnect: () => {},
							...options,
						}),
					),
				),
			);
		});
		await act(async () => {});
	};
	try {
		const ticks = () =>
			[...window.document.querySelectorAll("[data-checkpoint-id]")].map(
				(tick) => tick.dataset.checkpointId,
			);
		await exercise({ render, window, requests, ticks });
	} finally {
		await act(async () => {
			root.unmount();
		});
		queryClient.clear();
		for (const [name, descriptor] of originals) {
			if (descriptor) Object.defineProperty(globalThis, name, descriptor);
			else Reflect.deleteProperty(globalThis, name);
		}
		dom.window.close();
	}
}

test("a refused tick jump says the shipped sentence once, as info", async () => {
	await withTranscript([checkpoint], async ({ render, window, requests }) => {
		await render(EMPTY_TRANSCRIPT);
		const tick = window.document.querySelector(
			`[data-lo-checkpoint-rail] [data-checkpoint-id="${checkpoint.id}"]`,
		);
		assert.ok(tick, "the manifest's tick renders on the rail");
		await act(async () => {
			tick.dispatchEvent(
				new window.MouseEvent("click", { bubbles: true, cancelable: true }),
			);
		});
		await act(async () => {});
		const refusals = toast
			.getHistory()
			.filter((entry) => entry.title === REFUSAL);
		assert.equal(refusals.length, 1, "one sentence, not one per attempt");
		assert.equal(refusals[0].type, "info", "an INFO toast, not an error");
		/*
		 * The transcript negotiates capabilities at mount (its cross-session
		 * visibility reads react-query), so the jump's own read is the SECOND
		 * request; the jump itself asked the page source once and refused
		 * before any further read.
		 */
		assert.deepEqual(
			requests.map((request) => request.op),
			["capabilities", "sessions.checkpoints"],
			"the jump asked the page source once and refused before any further read",
		);
	});
});

test("a send in an open empty chat gets a loaded tick and removing the echo retracts it", async () => {
	await withTranscript([], async ({ render, window }) => {
		await render(EMPTY_TRANSCRIPT);
		const sent = appendPendingUser(
			EMPTY_TRANSCRIPT,
			"u-live",
			"first send",
			[],
		);
		await render(sent);
		const tick = () =>
			window.document.querySelector('[data-checkpoint-id="u-live"]');
		assert.ok(window.document.querySelector('[data-record-id="u-live"]'));
		assert.ok(tick(), "the visible send must have a tick without reopening");
		assert.equal(tick().dataset.markState, "active");
		await act(async () => tick().click());
		assert.ok(
			window.document.querySelector(
				'[data-record-id="u-live"][data-jump-highlight]',
			),
			"the live tick lands on its own row",
		);
		await render(removeLocalRecord(sent, "u-live"));
		assert.equal(tick(), null);
	});
});

const message = (role, id, text) => ({
	role,
	id,
	content: [{ type: "text", text }],
	tool_calls: [],
});
const confirm = (state, id, text) =>
	applyEvent(state, {
		type: "message_start",
		message: message("user", id, text),
	});
const page = (id) => ({
	entries: [
		{
			id,
			ts: 11,
			type: "message",
			payload: { kind: "message", ...message("user", id, "history") },
		},
	],
	has_more: false,
	cursor_missing: false,
});

test("a retained refusal hides only its local tick until retry or owner confirmation", async () => {
	await withTranscript([], async ({ render, window, requests, ticks }) => {
		const sent = appendPendingUser(
			appendPendingUser(EMPTY_TRANSCRIPT, "first", "still pending", []),
			"second",
			"retry me",
			[],
		);
		let retried = false;
		const undelivered = {
			recordId: "second",
			onSendAgain: () => {
				retried = true;
			},
			onEdit: () => {},
		};
		await render(sent);
		assert.deepEqual(ticks(), ["first", "second"]);
		// Refusal and retry change the line, NOT the transcript or its rows.
		await render(sent, { undelivered });
		const line = window.document.querySelector(
			'[data-record-id="second"] [data-undelivered]',
		);
		assert.ok(line, "the refused echo stays in the transcript");
		assert.deepEqual(ticks(), ["first"]);
		const retry = [...line.querySelectorAll("button")].find(
			(button) => button.textContent === "Send again",
		);
		await act(async () => retry.click());
		assert.ok(retried);
		await render(sent);
		assert.deepEqual(ticks(), ["first", "second"]);
		await render(sent, { undelivered });
		assert.deepEqual(ticks(), ["first"]);
		await render(confirm(sent, "second", "retry me"), { undelivered });
		assert.deepEqual(ticks(), ["first", "second"], "owner proof wins");
		assert.equal(
			requests.filter(({ op }) => op === "sessions.checkpoints").length,
			1,
		);
	});
});

test("first Send is navigable before create and stays one tick through snapshot and ack", async () => {
	await withTranscript([], async ({ render, window, requests, ticks }) => {
		const draft = { frontend: null, pagingSessionId: null, status: "idle" };
		const reads = () =>
			requests.filter(({ op }) => op === "sessions.checkpoints");
		await render(EMPTY_TRANSCRIPT, draft);
		const sent = appendPendingUser(EMPTY_TRANSCRIPT, "u-new", "first", []);
		await render(sent, draft);
		assert.deepEqual(ticks(), ["u-new"]);
		const tick = window.document.querySelector('[data-checkpoint-id="u-new"]');
		assert.equal(tick.dataset.markState, "active");
		await act(async () => tick.click());
		assert.ok(
			window.document.querySelector(
				'[data-record-id="u-new"][data-jump-highlight]',
			),
		);
		const created = { pagingSessionId: "s1", pagingNewSession: true };
		await render(sent, { ...created, frontend: null, status: "connecting" });
		assert.deepEqual(ticks(), ["u-new"]);
		assert.deepEqual(reads(), [], "neither draft nor selection is a snapshot");
		await render(sent, created);
		assert.deepEqual(ticks(), ["u-new"]);
		await render(confirm(sent, "u-new", "first"), created);
		assert.deepEqual(ticks(), ["u-new"]);
		assert.deepEqual(
			reads().map(({ sessionId }) => sessionId),
			["s1"],
		);
	});
});

test("pending turns survive a late manifest, acknowledgements and a stale refresh without duplicating the index", async () => {
	const first = Promise.withResolvers();
	let answer = first.promise;
	await withTranscript(
		() => answer,
		async ({ render, window, ticks }) => {
			let state = applyHistoryPage(EMPTY_TRANSCRIPT, page(checkpoint.id));
			await render(state);
			assert.deepEqual(ticks(), [], "not every cold resident row is a send");
			state = appendPendingUser(state, "u1", "first", []);
			await render(state);
			assert.deepEqual(ticks(), ["u1"], "no need to wait for the initial read");
			state = appendPendingUser(state, "u2", "steer", []);
			await render(state);
			assert.deepEqual(ticks(), ["u1", "u2"]);
			// A batched rollback and send can replace an interior ID without
			// moving either endpoint of the resident window.
			const alternate = appendPendingUser(
				appendPendingUser(
					applyHistoryPage(EMPTY_TRANSCRIPT, page(checkpoint.id)),
					"retry",
					"retry",
					[],
				),
				"u2",
				"steer",
				[],
			);
			await render(alternate);
			assert.equal(
				window.document.querySelector('[data-checkpoint-id="retry"]').dataset
					.markState,
				"rest",
			);
			state = confirm(state, "u1", "first");
			await render(state);
			const manifest = (checkpoints) => ({
				session_id: "s1",
				index: { state: "ready" },
				checkpoints,
			});
			await act(async () => first.resolve(manifest([checkpoint])));
			assert.deepEqual(ticks(), [checkpoint.id, "u1", "u2"]);
			assert.equal(
				window.document.querySelector("[data-checkpoint-count]").dataset
					.checkpointCount,
				"3",
			);
			state = confirm(state, "u2", "steer");
			await render(state);
			answer = manifest([
				checkpoint,
				{ ...checkpoint, id: "u1", turn: 2, seq: 2 },
			]);
			await act(async () => {
				await loadCheckpointManifest("s1");
			});
			assert.deepEqual(ticks(), [checkpoint.id, "u1", "u2"]);
			await render(confirm(state, "u3", "from another client"));
			assert.deepEqual(ticks(), [checkpoint.id, "u1", "u2", "u3"]);
			await render(EMPTY_TRANSCRIPT, { session_id: "s2" });
			assert.deepEqual(
				ticks(),
				[],
				"neither the old tail nor a mismatched manifest belongs to s2",
			);
		},
	);
});

test("the focused live reply gets only its own final answer, never a token-driven rail render or read", async () => {
	await withTranscript([], async ({ render, window, requests }) => {
		await render(EMPTY_TRANSCRIPT);
		const quote = "<reply-to>prior</reply-to> next";
		let state = confirm(EMPTY_TRANSCRIPT, "u1", "first");
		await render(state);
		state = appendPendingUser(state, "u2", quote, []);
		await render(state);
		const find = (selector) => window.document.querySelector(selector);
		await act(async () => find('[data-checkpoint-id="u2"]').focus());
		assert.equal(find("[data-checkpoint-card-text]").textContent, "next");
		assert.equal(
			find("[data-checkpoint-card] [data-lo-quote-chip] [dir=auto]")
				.textContent,
			"prior",
		);
		state = confirm(state, "u2", quote);
		const assistant = message("assistant", "a2", "");
		state = applyEvent(state, { type: "message_start", message: assistant });
		const stream = async (delta) => {
			state = applyEvent(state, {
				type: "message_update",
				message: assistant,
				delta,
			});
			await render(state);
		};
		await stream("A");
		const renders = dbgRailRenders.count;
		await stream("B");
		await stream("C");
		assert.equal(state.records.at(-1).text, "ABC");
		assert.equal(dbgRailRenders.count, renders);
		assert.equal(find("[data-checkpoint-card-answer]"), null);
		state = applyEvent(state, {
			type: "message_end",
			message: message("assistant", "a2", "Settled"),
		});
		await render(state);
		assert.equal(find("[data-checkpoint-card-answer]")?.textContent, "Settled");
		await act(async () => find('[data-checkpoint-id="u1"]').focus());
		assert.equal(
			find("[data-checkpoint-card-answer]"),
			null,
			"the earlier turn cannot borrow the steer's answer",
		);
		assert.equal(
			requests.filter(({ op }) => op === "sessions.checkpoints").length,
			1,
		);
	});
});

test("cold history, unsupported and peer conversations never invent ticks", async () => {
	await withTranscript(
		({ sessionId }) => ({
			session_id: sessionId,
			index: { state: sessionId === "s1" ? "ready" : "unsupported" },
			checkpoints: [],
		}),
		async ({ render, ticks }) => {
			await render(EMPTY_TRANSCRIPT);
			const cold = applyHistoryPage(EMPTY_TRANSCRIPT, page("cold"));
			await render(cold);
			assert.deepEqual(ticks(), []);
			const injected = applyEvent(cold, {
				type: "message_start",
				message: {
					...message("user", "injection", "harness"),
					provider_payload: { harness_injected: true },
				},
			});
			await render(injected);
			assert.deepEqual(ticks(), []);
			const sent = appendPendingUser(EMPTY_TRANSCRIPT, "pending", "hello", []);
			await render(sent, { session_id: "s2" });
			assert.deepEqual(ticks(), []);
			await render(sent, { session_id: "s1", remote: true });
			assert.deepEqual(ticks(), []);
			await render(sent, { session_id: "s1", pagingSessionId: "other" });
			assert.deepEqual(ticks(), []);
			await render(sent, { session_id: "s1", pagingSessionId: null });
			assert.deepEqual(ticks(), [], "stale snapshot on a new draft");
			const pending = { frontend: null, pagingSessionId: "other" };
			await render(sent, { ...pending, remote: true });
			assert.deepEqual(ticks(), []);
			await render({ ...sent, journalPeerSource: true }, pending);
			assert.deepEqual(ticks(), []);
			await render(EMPTY_TRANSCRIPT, pending);
			await render(
				confirm(EMPTY_TRANSCRIPT, "foreign", "not an echo"),
				pending,
			);
			assert.deepEqual(ticks(), [], "no append inference without a snapshot");
		},
	);
});
