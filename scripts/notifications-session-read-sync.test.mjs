import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { build } from "esbuild";

/*
 * SESSION NOTIFICATION READ SYNC — PURE RULES + MOUNTED `FlagLinesProvider`.
 *
 * Cross-device convergence contract: viewing a conversation on desktop in a
 * visible, focused window for a continuous 1 s dwell marks that session's
 * already-observed unread, non-dismissed, non-ask `notifications.db` rows read
 * via exact `{id, revision}` tokens on `op: "notifications.read"` (`verb: "read"`),
 * so the shared react-query caches move and the host's push worker can fan the
 * change out to mobile's Inbox badge / sidebar / tray.
 *
 * The decision/dwell/dedupe/cooldown logic is driven on an injected clock and
 * manual timer queue (zero real sleeps). The wiring half mounts the shipped
 * `FlagLinesProvider` on real React + QueryClient over the shipped stateful
 * notification fixture, driving `visibilitychange` / `focus` / `blur` and Node
 * mock timers so no test waits on wall-clock seconds.
 */

const bundle = await build({
	stdin: {
		contents: [
			'export { FlagLinesProvider } from "./src/renderer/src/features/notifications/components/flag-line";',
			'export { createNotificationFixture } from "./src/renderer/src/features/notifications/notifications-fixture";',
			'export { selectSessionUnreadTokens, createSessionReadSync, SESSION_READ_SYNC_DWELL_MS, SESSION_READ_SYNC_FAILURE_COOLDOWN_MS, SESSION_READ_SYNC_BATCH_MAX } from "./src/renderer/src/features/notifications/session-read-sync";',
			'export { desktopRequestSchema, desktopEndpoint } from "./src/shared/desktop-contract";',
		].join("\n"),
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	mainFields: ["module", "main"],
	conditions: ["import"],
	jsx: "automatic",
	define: { "import.meta.env": "{}" },
	banner: {
		js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
	},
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
	external: [
		"react",
		"react-dom",
		"react-dom/client",
		"react/jsx-runtime",
		"react-router-dom",
		"@tanstack/react-query",
	],
	tsconfig: "tsconfig.web.json",
});

// Kept under `node_modules` so ESM resolves external `react` from the worktree
// and git never sees it; removed immediately once imported into memory.
const bundlePath = join(
	process.cwd(),
	"node_modules",
	`.notifications-session-read-sync-${process.pid}.mjs`,
);
writeFileSync(bundlePath, bundle.outputFiles[0].text);
let M;
try {
	M = await import(bundlePath);
} finally {
	rmSync(bundlePath, { force: true });
}

const {
	FlagLinesProvider,
	createNotificationFixture,
	selectSessionUnreadTokens,
	createSessionReadSync,
	SESSION_READ_SYNC_DWELL_MS,
	SESSION_READ_SYNC_FAILURE_COOLDOWN_MS,
	SESSION_READ_SYNC_BATCH_MAX,
	desktopRequestSchema,
	desktopEndpoint,
} = M;

/* ── DOM bootstrap for the mounted half (before react-dom loads) ── */
const { JSDOM } = await import("jsdom");
const dom = new JSDOM("<!doctype html><div id='host'></div>", {
	url: "http://localhost/",
	pretendToBeVisual: true,
});
const { window } = dom;
let focused = false;
let visibility = "visible";
Object.defineProperty(window.document, "hasFocus", {
	configurable: true,
	value: () => focused,
});
Object.defineProperty(window.document, "visibilityState", {
	configurable: true,
	get: () => visibility,
});
const NoopObserver = class {
	observe() {}
	unobserve() {}
	disconnect() {}
	takeRecords() {
		return [];
	}
};
const shims = {
	window,
	document: window.document,
	navigator: window.navigator,
	localStorage: window.localStorage,
	HTMLElement: window.HTMLElement,
	Element: window.Element,
	Node: window.Node,
	Event: window.Event,
	CustomEvent: window.CustomEvent,
	MutationObserver: window.MutationObserver,
	getComputedStyle: window.getComputedStyle.bind(window),
	requestAnimationFrame: (cb) => setTimeout(cb, 0),
	cancelAnimationFrame: (id) => clearTimeout(id),
	IS_REACT_ACT_ENVIRONMENT: true,
	IntersectionObserver: NoopObserver,
	ResizeObserver: NoopObserver,
	CSS: { escape: (value) => value },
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
const originals = new Map();
for (const [key, value] of Object.entries(shims)) {
	originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
	Object.defineProperty(globalThis, key, {
		configurable: true,
		writable: true,
		value,
	});
}
window.matchMedia ??= shims.matchMedia;

const { createRoot } = await import("react-dom/client");
const { act, createElement: h } = await import("react");
const { MemoryRouter } = await import("react-router-dom");
const { QueryClient, QueryClientProvider } = await import(
	"@tanstack/react-query"
);

after(() => {
	for (const [key, descriptor] of originals) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else Reflect.deleteProperty(globalThis, key);
	}
	window.close();
});

const SESSION = "aaaaaaaaaaa1";
const OTHER_SESSION = "bbbbbbbbbbb2";
const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";
const b32id = (index) => {
	let n = index + 1;
	let out = "";
	while (n > 0) {
		out = BASE32[n % 32] + out;
		n = Math.floor(n / 32);
	}
	return `n_${out.padStart(6, "a")}`;
};

let itemSeq = 0;
const makeItem = (overrides = {}) => {
	itemSeq += 1;
	return {
		id: overrides.id ?? b32id(itemSeq * 7 + 3),
		source: "notify",
		priority: "normal",
		title: `Notice ${itemSeq}`,
		excerpt: "",
		created_at: 1_700_000_000_000 - itemSeq * 1000,
		updated_at: 1_700_000_000_000 - itemSeq * 1000,
		seq: itemSeq,
		revision: 1,
		read: false,
		read_via: null,
		dismissed: false,
		repeat_count: 1,
		session: { id: SESSION, title: "session" },
		...overrides,
	};
};

const okReceipt = (tokens) => ({
	changed: tokens.map((token) => token.id),
	skipped: [],
	unread_count: 0,
	low_unread_count: 0,
	waiting_count: 0,
	waiting_unread_count: 0,
	high_water: 500,
});

/* Deterministic timer + clock harness for the pure coordinator. */
function createHost(options = {}) {
	let nowMs = 1_700_000_000_000;
	let handleSeq = 0;
	const timers = new Map();
	const calls = [];
	const host = {
		calls,
		now: () => nowMs,
		pendingTimers: () => timers.size,
		pump: async (turns = 30) => {
			for (let turn = 0; turn < turns; turn += 1) await Promise.resolve();
		},
		sync: createSessionReadSync({
			now: () => nowMs,
			setTimer: (callback, delayMs) => {
				const handle = ++handleSeq;
				timers.set(handle, {
					at: nowMs + Math.max(0, delayMs),
					callback,
				});
				return handle;
			},
			clearTimer: (handle) => {
				timers.delete(handle);
			},
			dwellMs: options.dwellMs,
			failureCooldownMs: options.failureCooldownMs,
			batchMax: options.batchMax,
			post: (tokens) =>
				new Promise((resolve, reject) => {
					calls.push({ tokens, resolve, reject });
					if (!options.onPost) return;
					Promise.resolve().then(() => {
						try {
							const outcome = options.onPost(tokens, calls.length);
							if (outcome === undefined && options.manual) return;
							if (outcome instanceof Error) reject(outcome);
							else resolve(outcome ?? okReceipt(tokens));
						} catch (error) {
							reject(error);
						}
					});
				}),
		}),
	};
	host.advance = async (ms) => {
		const target = nowMs + ms;
		for (;;) {
			let nextHandle = null;
			let nextTimer = null;
			for (const [handle, timer] of timers) {
				if (
					timer.at <= target &&
					(!nextTimer ||
						timer.at < nextTimer.at ||
						(timer.at === nextTimer.at && handle < nextHandle))
				) {
					nextHandle = handle;
					nextTimer = timer;
				}
			}
			if (!nextTimer) break;
			timers.delete(nextHandle);
			nowMs = Math.max(nowMs, nextTimer.at);
			nextTimer.callback();
			await host.pump();
		}
		nowMs = target;
		await host.pump();
	};
	/* Simulate a host timer waking `earlyMs` before its deadline. */
	host.fireNextEarly = async (earlyMs) => {
		let nextHandle = null;
		let nextTimer = null;
		for (const [handle, timer] of timers) {
			if (!nextTimer || timer.at < nextTimer.at) {
				nextHandle = handle;
				nextTimer = timer;
			}
		}
		assert.ok(nextTimer, "a dwell timer is pending");
		timers.delete(nextHandle);
		nowMs = Math.max(nowMs, nextTimer.at - earlyMs);
		nextTimer.callback();
		await host.pump();
	};
	host.dispose = () => host.sync.dispose();
	return host;
}

const viewInput = (items, overrides = {}) => ({
	sessionId: SESSION,
	enabled: true,
	loaded: true,
	items,
	...overrides,
});

test("selection keeps only observed unread, non-dismissed, non-ask notify tokens owned by the session", () => {
	const keepA = makeItem({ id: b32id(1001), revision: 4 }); // no anchor_id on purpose
	const keepB = makeItem({ id: b32id(1002), revision: 2 });
	const items = [
		keepB,
		keepA,
		makeItem({ read: true, read_via: "explicit" }),
		makeItem({ dismissed: true }),
		makeItem({
			id: "ask:aaaaaaaaaaa1:ask001",
			source: "ask",
			ask: { status: "pending" },
		}),
		makeItem({ id: "ask:aaaaaaaaaaa1:fake" }), // source spoof guard: ask: prefix
		makeItem({
			session: { id: OTHER_SESSION, title: "other" },
		}),
		makeItem({ id: "not_a_canonical_id" }),
		makeItem({ revision: 0 }),
	];
	const tokens = selectSessionUnreadTokens(items, SESSION);
	assert.deepEqual(tokens, [
		{ id: keepA.id, revision: 4 },
		{ id: keepB.id, revision: 2 },
	]);
	assert.deepEqual(selectSessionUnreadTokens(items, null), []);
	assert.deepEqual(selectSessionUnreadTokens(undefined, SESSION), []);

	// Exact schema + wire mapping: `ids` only, no sweep/receipt/through_seq/all.
	const request = {
		op: "notifications.read",
		verb: "read",
		target: { items: tokens },
	};
	const parsed = desktopRequestSchema.parse(request);
	const endpoint = desktopEndpoint(parsed);
	assert.equal(endpoint.method, "PATCH");
	assert.equal(endpoint.path, "/v1/desktop/notifications");
	assert.deepEqual(endpoint.body, {
		op: "read",
		ids: tokens,
	});
});

test("dwell fires after 1 s continuous foreground only, once, and never loops on rerenders or skipped:'already'", async () => {
	const item = makeItem({ id: b32id(2001), revision: 5 });
	const items = [item]; // static array stays `read: false` on purpose
	const host = createHost({
		onPost: (tokens) => ({
			...okReceipt([]),
			changed: [],
			skipped: tokens.map((t) => ({ id: t.id, reason: "already" })),
		}),
	});
	try {
		assert.equal(SESSION_READ_SYNC_DWELL_MS, 1000);
		// Background / unfocused window never starts or completes a dwell.
		host.sync.update(viewInput(items));
		await host.advance(60_000);
		assert.equal(host.calls.length, 0);

		host.sync.setForeground(true);
		await host.advance(999);
		assert.equal(host.calls.length, 0, "nothing before 1000 ms");

		// Rerender with a fresh array identity mid-dwell must not restart it.
		host.sync.update(viewInput([item]));
		host.sync.setForeground(true); // duplicate focus/visibility event
		await host.advance(1);
		assert.equal(host.calls.length, 1, "fires once at the 1 s mark");
		assert.deepEqual(host.calls[0].tokens, [
			{ id: item.id, revision: item.revision },
		]);

		// Skipped `already` leaves items unread in props; identical rerenders must not loop.
		for (let round = 0; round < 10; round += 1) {
			host.sync.update(viewInput([item]));
			await host.advance(30_000);
		}
		assert.equal(host.calls.length, 1);
	} finally {
		host.dispose();
	}
});

test("blur or hidden visibility cancels partial dwell and re-entry earns a fresh continuous 1 s", async () => {
	const item = makeItem({ id: b32id(3001) });
	const host = createHost({ onPost: () => okReceipt([{ id: item.id }]) });
	try {
		host.sync.setForeground(true);
		host.sync.update(viewInput([item]));
		await host.advance(600);
		host.sync.setForeground(false);
		await host.advance(5_000);
		assert.equal(host.calls.length, 0);

		host.sync.setForeground(true);
		await host.advance(999);
		assert.equal(host.calls.length, 0);
		// Losing foreground 1 ms before the mark still cancels the whole dwell.
		host.sync.setForeground(false);
		await host.advance(2_000);
		assert.equal(host.calls.length, 0);

		host.sync.setForeground(true);
		await host.advance(1_000);
		assert.equal(host.calls.length, 1);

		// Disabled feature or still-loading items never send.
		host.sync.update(viewInput([], { enabled: false }));
		const later = makeItem({ id: b32id(3002) });
		host.sync.update(viewInput([later], { loaded: false }));
		host.sync.update(viewInput([later], { enabled: false, loaded: true }));
		await host.advance(10_000);
		assert.equal(host.calls.length, 1);
	} finally {
		host.dispose();
	}
});

test("early timer wake sleeps the remainder and never shortens the 1 s dwell", async () => {
	const item = makeItem({ id: b32id(3100) });
	const host = createHost({ onPost: () => okReceipt([{ id: item.id }]) });
	try {
		host.sync.setForeground(true);
		host.sync.update(viewInput([item]));
		await host.fireNextEarly(1); // wakes at 999 ms
		assert.equal(host.calls.length, 0);
		assert.equal(host.pendingTimers(), 1, "remainder timer re-armed");
		await host.advance(1); // reaches 1000 ms (999 + remainder 1)
		assert.equal(host.calls.length, 1);
	} finally {
		host.dispose();
	}
});

test("stale_revision and unchanged refetches never loop; fresh higher revision gets ONE follow-up after a dwell", async () => {
	const item = makeItem({ id: b32id(4001), revision: 1 });
	let current = item;
	const host = createHost({
		onPost: (tokens) => ({
			...okReceipt([]),
			changed: [],
			skipped: tokens.map((t) => ({ id: t.id, reason: "stale_revision" })),
		}),
	});
	try {
		host.sync.setForeground(true);
		host.sync.update(viewInput([current]));
		await host.advance(1_000);
		assert.equal(host.calls.length, 1);

		// Server said stale_revision and item still shows revision 1: never re-send it.
		await host.advance(120_000);
		host.sync.update(viewInput([item]));
		await host.advance(120_000);
		assert.equal(host.calls.length, 1);

		// Fresh items carry revision 2: one follow-up after a full dwell.
		current = { ...item, revision: 2 };
		host.sync.update(viewInput([current]));
		await host.advance(999);
		assert.equal(host.calls.length, 1);
		await host.advance(1);
		assert.equal(host.calls.length, 2);
		assert.deepEqual(host.calls[1].tokens, [{ id: item.id, revision: 2 }]);

		// Second stale_revision refusal does not start a retry loop either.
		await host.advance(120_000);
		host.sync.update(viewInput([current]));
		await host.advance(120_000);
		assert.equal(host.calls.length, 2);
	} finally {
		host.dispose();
	}
});

test("batches >500 tokens into ≤500-token chunks and chunks obey the route schema", async () => {
	const items = Array.from({ length: 1_230 }, (_, index) =>
		makeItem({ id: b32id(10_000 + index), revision: 1 + (index % 3) }),
	);
	const host = createHost({
		onPost: (tokens) => {
			// In-flight batches must never overlap: previous calls are already settled
			// because this runs inside the resolved post handler.
			return okReceipt(tokens);
		},
	});
	try {
		host.sync.setForeground(true);
		host.sync.update(viewInput(items));
		await host.advance(1_000);
		assert.equal(SESSION_READ_SYNC_BATCH_MAX, 500);
		assert.deepEqual(
			host.calls.map((call) => call.tokens.length),
			[500, 500, 230],
		);
		const seenIds = new Set();
		for (const call of host.calls) {
			desktopRequestSchema.parse({
				op: "notifications.read",
				verb: "read",
				target: { items: call.tokens },
			});
			for (const token of call.tokens) {
				assert.ok(!seenIds.has(token.id), "no token sent twice");
				seenIds.add(token.id);
			}
		}
		assert.equal(seenIds.size, 1_230);
		// Settled items stay quiet even though the caller's array is unchanged.
		await host.advance(120_000);
		assert.equal(host.calls.length, 3);
	} finally {
		host.dispose();
	}
});

test("network failure never tight-loops: cooldown then focus re-entry or fresh tokens only", async () => {
	const a = makeItem({ id: b32id(5001), revision: 1 });
	const b = makeItem({ id: b32id(5002), revision: 1 });
	let failNext = true;
	const host = createHost({
		onPost: (tokens) => {
			if (failNext) return new Error("network down");
			return okReceipt(tokens);
		},
	});
	try {
		assert.ok(SESSION_READ_SYNC_FAILURE_COOLDOWN_MS >= 30_000);
		host.sync.setForeground(true);
		host.sync.update(viewInput([a]));
		await host.advance(1_000);
		assert.equal(host.calls.length, 1, "first attempt failed");

		// Staying focused and rerendering through and past the cooldown never auto-retries.
		for (let t = 0; t < 45_000; t += 5_000) {
			await host.advance(5_000);
			host.sync.update(viewInput([a]));
		}
		assert.equal(host.calls.length, 1, "no timer-driven retry after failure");

		// Focus re-entry AFTER the cooldown earns a fresh 1 s dwell and ONE retry.
		host.sync.setForeground(false);
		await host.advance(10);
		host.sync.setForeground(true);
		failNext = false;
		await host.advance(999);
		assert.equal(host.calls.length, 1);
		await host.advance(1);
		assert.equal(host.calls.length, 2);
		assert.deepEqual(host.calls[1].tokens, [{ id: a.id, revision: 1 }]);
	} finally {
		host.dispose();
	}

	// Second failure variant: re-entry DURING cooldown stays parked; a genuinely
	// new item after cooldown can go without re-sending the failed token.
	const second = createHost({
		onPost: (tokens) =>
			tokens.some((t) => t.id === a.id)
				? new Error("network down")
				: okReceipt(tokens),
	});
	try {
		second.sync.setForeground(true);
		second.sync.update(viewInput([a]));
		await second.advance(1_000);
		assert.equal(second.calls.length, 1);

		// Re-entry inside the 30 s cooldown window must not retry before 30 s.
		second.sync.setForeground(false);
		await second.advance(5_000);
		second.sync.setForeground(true);
		await second.advance(1_000);
		assert.equal(second.calls.length, 1);

		// After cooldown, a NEW id is eligible on its next dwell while failed A@1 stays quiet.
		await second.advance(25_000); // now past cooldown
		second.sync.update(viewInput([a, b]));
		await second.advance(1_000);
		assert.equal(second.calls.length, 2);
		assert.deepEqual(second.calls[1].tokens, [{ id: b.id, revision: 1 }]);
		await second.advance(120_000);
		assert.equal(second.calls.length, 2);
	} finally {
		second.dispose();
	}
});

test("switching session stops the previous session's remaining batches and gives the new session its own dwell", async () => {
	const aItems = Array.from({ length: 600 }, (_, index) =>
		makeItem({ id: b32id(30_000 + index), revision: 1 }),
	);
	const bSession = "ccccccccccc3";
	const bItem = makeItem({
		id: b32id(31_000),
		session: { id: bSession, title: "b" },
	});
	const host = createHost({ manual: true });
	try {
		host.sync.setForeground(true);
		host.sync.update(viewInput(aItems));
		await host.advance(1_000);
		assert.equal(host.calls.length, 1, "session A chunk 1 in flight");
		assert.equal(host.calls[0].tokens.length, 500);

		// Switch to session B before A's chunk 1 settles: A's remaining 100 must never send.
		host.sync.update(viewInput([bItem], { sessionId: bSession }));
		await host.advance(1_000);
		assert.equal(
			host.calls.length,
			2,
			"session B is not blocked by A's in-flight write",
		);
		assert.deepEqual(host.calls[1].tokens, [{ id: bItem.id, revision: 1 }]);

		// Late settle of A's old write must not clobber B's accounting.
		host.calls[0].resolve(okReceipt(host.calls[0].tokens));
		await host.pump();
		host.calls[1].resolve(okReceipt(host.calls[1].tokens));
		await host.pump();
		await host.advance(30_000);
		assert.equal(host.calls.length, 2, "no A chunk 2 and no repeat on B");
	} finally {
		host.dispose();
	}
});

/* ── Mounted wiring tests against the shipped `FlagLinesProvider` ── */

async function mountProvider(t, { items, sessionId = SESSION }) {
	focused = false;
	visibility = "visible";
	const fixture = createNotificationFixture(items, []);
	const readRequests = [];
	let failReadsWithStatus = null;
	window.api = {
		desktop: {
			request: async (request) => {
				if (request.op === "capabilities") {
					return {
						status: 200,
						body: {
							result: {
								desktop_contract: 1,
								desktop_available: true,
								desktop_auth: "bearer",
								features: { notifications: 1 },
							},
						},
					};
				}
				if (request.op === "notifications.read") {
					readRequests.push(request);
					if (failReadsWithStatus !== null) {
						return {
							status: failReadsWithStatus,
							body: { detail: "refused by test transport" },
						};
					}
				}
				return (
					fixture.request(request) ?? {
						status: 404,
						body: { detail: `no route ${request.op}` },
					}
				);
			},
		},
	};
	const queryClient = new QueryClient({
		defaultOptions: {
			queries: { retry: false, gcTime: 0 },
			mutations: { retry: false, gcTime: 0 },
		},
	});
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	const renderTree = () =>
		h(
			QueryClientProvider,
			{ client: queryClient },
			h(
				MemoryRouter,
				null,
				h(
					FlagLinesProvider,
					{ sessionId },
					h("div", { "data-test-transcript-body": "" }, "content"),
				),
			),
		);
	await act(async () => {
		root.render(renderTree());
	});
	// Real-timer settle while unfocused so capabilities + list reads land without
	// arming a dwell on a real clock.
	const deadline = Date.now() + 3_000;
	for (;;) {
		const loaded = queryClient.getQueryData([
			"desktop",
			"notifications",
			"session",
			sessionId,
		]);
		if (loaded) break;
		if (Date.now() > deadline)
			throw new Error("session notifications query did not load in test");
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 10));
		});
	}
	// Let the provider's `enabled` capability gate and post-load effect commit.
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 20));
	});

	t.after(async () => {
		await act(async () => {
			root.unmount();
		});
		queryClient.clear();
		container.remove();
	});
	return {
		queryClient,
		readRequests,
		fixture,
		rerender: async () => {
			await act(async () => {
				root.render(renderTree());
			});
		},
		setFailStatus: (status) => {
			failReadsWithStatus = status;
		},
	};
}

const advanceMock = async (t, ms) => {
	await act(async () => {
		t.mock.timers.tick(ms);
		for (let turn = 0; turn < 25; turn += 1)
			await new Promise((resolve) => setImmediate(resolve));
	});
};

test("mounted FlagLinesProvider marks observed unread non-ask rows read once after 1 s of foreground dwell", async (t) => {
	const unreadA = makeItem({
		id: b32id(40_001),
		revision: 3,
		// No anchor_id: proves conversation viewing is not tied to a FlagLine row.
	});
	const unreadB = makeItem({ id: b32id(40_002), revision: 1 });
	const alreadyRead = makeItem({
		id: b32id(40_003),
		read: true,
		read_via: "explicit",
	});
	const dismissed = makeItem({ id: b32id(40_004), dismissed: true });
	const askRow = makeItem({
		id: `ask:${SESSION}:ask01`,
		source: "ask",
		ask: { status: "pending" },
	});
	const foreign = makeItem({
		id: b32id(40_005),
		session: { id: OTHER_SESSION, title: "other" },
	});
	const mounted = await mountProvider(t, {
		items: [unreadA, unreadB, alreadyRead, dismissed, askRow, foreign],
	});
	// Dwell while focused=false must have produced nothing during mount/settle.
	assert.equal(mounted.readRequests.length, 0);

	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
	try {
		// Hidden window (visibilityState !== "visible") with hasFocus=true never fires.
		focused = true;
		visibility = "hidden";
		await act(async () => {
			document.dispatchEvent(new window.Event("visibilitychange"));
		});
		await advanceMock(t, 10_000);
		assert.equal(mounted.readRequests.length, 0, "hidden window never sends");

		// Visible but unfocused (hasFocus=false) also never fires.
		visibility = "visible";
		focused = false;
		await act(async () => {
			document.dispatchEvent(new window.Event("visibilitychange"));
		});
		await advanceMock(t, 10_000);
		assert.equal(
			mounted.readRequests.length,
			0,
			"unfocused window never sends",
		);

		// Foreground return starts the 1 s continuous dwell.
		focused = true;
		await act(async () => {
			window.dispatchEvent(new window.Event("focus"));
		});
		await advanceMock(t, 500);
		// Mid-dwell blur cancels it.
		focused = false;
		await act(async () => {
			window.dispatchEvent(new window.Event("blur"));
		});
		await advanceMock(t, 2_000);
		assert.equal(mounted.readRequests.length, 0, "blur before 1 s cancels");

		focused = true;
		await act(async () => {
			window.dispatchEvent(new window.Event("focus"));
		});
		await advanceMock(t, 999);
		assert.equal(mounted.readRequests.length, 0, "999 ms is not enough");
		await advanceMock(t, 1);
		assert.equal(
			mounted.readRequests.length,
			1,
			"exactly one read write at 1 s",
		);

		const write = mounted.readRequests[0];
		assert.equal(write.op, "notifications.read");
		assert.equal(write.verb, "read");
		assert.deepEqual(
			[...write.target.items].sort((a, b) => a.id.localeCompare(b.id)),
			[
				{ id: unreadA.id, revision: 3 },
				{ id: unreadB.id, revision: 1 },
			],
		);
		desktopRequestSchema.parse(write);

		// The shipped fixture applied the write to notifications.db rows.
		assert.equal(unreadA.read, true);
		assert.equal(unreadB.read, true);
		assert.equal(askRow.read, false, "asks are never marked read");
		assert.equal(dismissed.read, false, "dismissed rows untouched");
		assert.equal(foreign.read, false, "other session's rows untouched");

		// Identical rerenders and further time never send a second write.
		await mounted.rerender();
		await advanceMock(t, 60_000);
		assert.equal(mounted.readRequests.length, 1);
	} finally {
		t.mock.timers.reset();
	}
});

test("mounted FlagLinesProvider failure stays bounded and never tight-loops", async (t) => {
	const unread = makeItem({ id: b32id(40_100), revision: 2 });
	const mounted = await mountProvider(t, { items: [unread] });
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
	try {
		// 400 is not retried by `retryDesktopMutation`, so each flush is exactly 1 POST.
		mounted.setFailStatus(400);
		focused = true;
		await act(async () => {
			window.dispatchEvent(new window.Event("focus"));
		});
		await advanceMock(t, 1_000);
		assert.equal(mounted.readRequests.length, 1, "one failed attempt");

		await advanceMock(t, 60_000);
		await mounted.rerender();
		await advanceMock(t, 60_000);
		assert.equal(
			mounted.readRequests.length,
			1,
			"failure never loops on rerenders or clock ticks",
		);
	} finally {
		t.mock.timers.reset();
	}
});
