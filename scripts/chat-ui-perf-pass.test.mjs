import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const require = createRequire(import.meta.url);
const { JSDOM } = require("jsdom");

const ROOT = process.cwd();
const CSS_FILE_RE = /\.css(\?.*)?$/;
const ELECTRON_RE = /^electron$/;
const ANY_RE = /.*/;
const DESKTOP_API_RE = /@shared\/api\/local-operator\/desktop-api/;
const DESKTOP_HOOKS_RE = /@shared\/api\/local-operator\/desktop-hooks/;
const CANONICAL_SESSION_HOOK_RE = /@shared\/hooks\/use-canonical-session/;
const I18N_MESSAGES_RE = /\/i18n\/messages(\.ts)?$/;

const utf8Encoder = new TextEncoder();

const dom = new JSDOM("<!doctype html>", {
	url: "http://localhost/",
	pretendToBeVisual: true,
});
const { window: jsdomWindow } = dom;

const savedGlobals = new Map();
function installGlobal(key, value) {
	if (!savedGlobals.has(key)) {
		savedGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
	}
	Object.defineProperty(globalThis, key, {
		configurable: true,
		writable: true,
		value,
	});
}

const storageMap = new Map();
let setItemCalls = [];
const spyStorage = {
	getItem: (key) => storageMap.get(key) ?? null,
	setItem: (key, value) => {
		setItemCalls.push({ key, value });
		storageMap.set(key, String(value));
	},
	removeItem: (key) => {
		storageMap.delete(key);
	},
	clear: () => {
		storageMap.clear();
	},
	key: (index) => Array.from(storageMap.keys())[index] ?? null,
	get length() {
		return storageMap.size;
	},
};

installGlobal("window", jsdomWindow);
installGlobal("document", jsdomWindow.document);
installGlobal("HTMLElement", jsdomWindow.HTMLElement);
installGlobal("SVGElement", jsdomWindow.SVGElement);
installGlobal("HTMLInputElement", jsdomWindow.HTMLInputElement);
installGlobal("Node", jsdomWindow.Node);
installGlobal("NodeFilter", jsdomWindow.NodeFilter);
installGlobal("Element", jsdomWindow.Element);
installGlobal("Event", jsdomWindow.Event);
installGlobal("CustomEvent", jsdomWindow.CustomEvent);
installGlobal("MouseEvent", jsdomWindow.MouseEvent);
installGlobal("KeyboardEvent", jsdomWindow.KeyboardEvent);
installGlobal("FocusEvent", jsdomWindow.FocusEvent);
installGlobal("MutationObserver", jsdomWindow.MutationObserver);
installGlobal("navigator", jsdomWindow.navigator);
installGlobal(
	"getComputedStyle",
	jsdomWindow.getComputedStyle.bind(jsdomWindow),
);
installGlobal(
	"CSS",
	globalThis.CSS?.escape ? globalThis.CSS : { escape: (v) => String(v) },
);
installGlobal("requestAnimationFrame", (cb) => jsdomWindow.setTimeout(cb, 0));
installGlobal("cancelAnimationFrame", (id) => jsdomWindow.clearTimeout(id));
installGlobal(
	"ResizeObserver",
	class {
		observe() {}
		unobserve() {}
		disconnect() {}
	},
);
installGlobal(
	"IntersectionObserver",
	class {
		observe() {}
		unobserve() {}
		disconnect() {
			return undefined;
		}
		takeRecords() {
			return [];
		}
	},
);
const defaultMatchMedia = (query) => ({
	matches: false,
	media: query,
	onchange: null,
	addEventListener() {},
	removeEventListener() {},
	addListener() {},
	removeListener() {},
	dispatchEvent: () => false,
});
installGlobal("matchMedia", defaultMatchMedia);
jsdomWindow.requestAnimationFrame = globalThis.requestAnimationFrame;
jsdomWindow.cancelAnimationFrame = globalThis.cancelAnimationFrame;
jsdomWindow.matchMedia = defaultMatchMedia;
jsdomWindow.Element.prototype.scrollIntoView = () => {};
installGlobal("localStorage", spyStorage);
installGlobal("IS_REACT_ACT_ENVIRONMENT", true);
Object.defineProperty(jsdomWindow, "localStorage", {
	configurable: true,
	value: spyStorage,
});

const React = await import("react");
const { act, createElement: h } = React;
const { createRoot } = await import("react-dom/client");
const BUNDLE_DIR = join(
	ROOT,
	"node_modules",
	".cache",
	`chat-ui-perf-pass-${process.pid}`,
);
let nextBundleSeq = 0;

after(() => {
	dom.window.close();
	rmSync(BUNDLE_DIR, { recursive: true, force: true });
	for (const [key, desc] of savedGlobals) {
		if (desc) Object.defineProperty(globalThis, key, desc);
		else delete globalThis[key];
	}
});

const emptyCssPlugin = {
	name: "empty-css",
	setup(api) {
		api.onResolve({ filter: CSS_FILE_RE }, (args) => ({
			path: args.path,
			namespace: "empty-css",
		}));
		api.onLoad({ filter: ANY_RE, namespace: "empty-css" }, () => ({
			contents: "export default {};",
			loader: "js",
		}));
	},
};

async function bundleModule(
	contents,
	{ plugins = [], tsconfig, external = [] } = {},
) {
	const result = await build({
		stdin: { contents, resolveDir: ROOT },
		alias: {
			"@features": `${ROOT}/src/renderer/src/features`,
			"@shared": `${ROOT}/src/renderer/src/shared`,
		},
		bundle: true,
		format: "esm",
		platform: "node",
		tsconfig,
		external,
		banner:
			external.length > 0
				? {
						js: 'import { createRequire as __perfCreateRequire } from "node:module"; const require = __perfCreateRequire(import.meta.url);',
					}
				: undefined,
		write: false,
		plugins: [emptyCssPlugin, ...plugins],
		define: {
			"import.meta.env": "{}",
			"import.meta.env.DEV": "false",
		},
	});
	mkdirSync(BUNDLE_DIR, { recursive: true });
	const outPath = join(BUNDLE_DIR, `mod-${++nextBundleSeq}.mjs`);
	writeFileSync(outPath, result.outputFiles[0].text);
	return import(pathToFileURL(outPath).href);
}

const REACT_EXTERNALS = [
	"react",
	"react-dom",
	"react-dom/client",
	"react/jsx-runtime",
	"react/jsx-dev-runtime",
	"@tanstack/react-query",
];

const lightweightI18nPlugin = {
	name: "stub-i18n-messages",
	setup(api) {
		api.onResolve({ filter: I18N_MESSAGES_RE }, () => ({
			path: "i18n-messages",
			namespace: "stub-i18n",
		}));
		api.onLoad({ filter: ANY_RE, namespace: "stub-i18n" }, () => ({
			contents: `export const t = (key) => String(key);
export const translateRaw = (key) => String(key);`,
			loader: "js",
		}));
	},
};

function makeElectronStubPlugin() {
	return {
		name: "stub-electron",
		setup(api) {
			api.onResolve({ filter: ELECTRON_RE }, () => ({
				path: "electron",
				namespace: "stub-electron",
			}));
			api.onLoad({ filter: ANY_RE, namespace: "stub-electron" }, () => ({
				contents: `
const handlers = new Map();
const listeners = new Map();
export const ipcMain = {
	handle(channel, fn) { handlers.set(channel, fn); },
	removeHandler(channel) { handlers.delete(channel); },
	on(channel, fn) { listeners.set(channel, fn); },
	removeListener(channel) { listeners.delete(channel); },
	__handlers: handlers,
	__listeners: listeners,
};
export class Notification {
	static isSupported() { return true; }
	constructor(opts) { this.opts = opts; this._handlers = new Map(); }
	on(event, fn) { this._handlers.set(event, fn); }
	once(event, fn) { this._handlers.set(event, fn); }
	show() { globalThis.__perfPassNotifications?.push(this.opts); }
}
export const app = {
	isPackaged: false,
	getName: () => "Local Operator",
	getPath: () => "/tmp",
	focus() {},
};
export const BrowserWindow = class {};
export const dialog = {};
export const nativeImage = { createFromDataURL: () => ({}) };
export const shell = { openExternal: async () => {}, openPath: async () => "" };
`,
				loader: "js",
			}));
		},
	};
}

function makeFakeSender(url) {
	const mainFrame = { url };
	const onceListeners = new Map();
	const onListeners = new Map();
	const sent = [];
	let destroyed = false;
	const sender = {
		id: 7,
		mainFrame,
		isDestroyed: () => destroyed,
		send: (channel, payload) => {
			sent.push({ channel, payload });
		},
		once: (event, fn) => {
			const list = onceListeners.get(event) ?? [];
			list.push(fn);
			onceListeners.set(event, list);
		},
		on: (event, fn) => {
			const list = onListeners.get(event) ?? [];
			list.push(fn);
			onListeners.set(event, list);
		},
		emit: (event, ...args) => {
			if (event === "destroyed") destroyed = true;
			const onceList = onceListeners.get(event) ?? [];
			onceListeners.delete(event);
			for (const fn of onceList) fn(...args);
			for (const fn of onListeners.get(event) ?? []) fn(...args);
		},
	};
	const win = {
		isDestroyed: () => destroyed,
		webContents: sender,
	};
	return { sender, win, event: { sender, senderFrame: mainFrame }, sent };
}

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// (a) paint-cache: jsonQuotedStringUtf8Bytes & writePaint UTF-8 byte parity
// ---------------------------------------------------------------------------
test("jsonQuotedStringUtf8Bytes and writePaint match TextEncoder(JSON.stringify) byte counts", async () => {
	const mod = await bundleModule(
		`
export {
	jsonQuotedStringUtf8Bytes,
	writePaint,
	__paintCacheStats,
	__resetPaintCache,
} from "./src/renderer/src/shared/store/paint-cache";
`,
		{ tsconfig: "tsconfig.app.json" },
	);

	const cases = [
		"",
		"plain printable ASCII 0123456789 ~!@#$%^&*()_+",
		"del-char-\u007f-stays-single-byte",
		'quote"and\\backslash',
		"escapes:\nline\ttab\rcarriage\bback\fform",
		"controls:\u0000null\u0001soh\u000bvt\u001fus",
		"two-byte-latin: \u00e9 \u00f1 \u07ff",
		"three-byte-cjk: \u4e2d\u6587\u0800\uffff",
		"valid-astral: \uD83D\uDE00",
		"lone-high: \uD83D",
		"lone-high-at-mid: \uD83Dabc",
		"lone-low: \uDE00",
		"adjacent-pairs: \uD83D\uDE00\uD83D\uDE80",
		"high-then-pair: \uD83D\uD83D\uDE00",
		"reversed-surrogates: \uDE00\uD83D",
		// Exceeds the 16-match regex fallback threshold to verify both paths agree.
		'dense:"\\\n\t\u0000\u00e9\u4e2d\uD83D\uDE00\uD83D\uDE00'.repeat(12),
	];

	for (const sample of cases) {
		const expected = utf8Encoder.encode(JSON.stringify(sample)).length;
		const actual = mod.jsonQuotedStringUtf8Bytes(sample);
		assert.equal(actual, expected, `mismatch for ${JSON.stringify(sample)}`);
	}

	mod.__resetPaintCache();
	const records = cases.map((text, index) => ({
		id: `rec-${index}`,
		kind: "assistant",
		text,
		streaming: false,
		ts: 1_700_000_000 + index,
		seq: index + 1,
	}));
	mod.writePaint("sess-bytes-1", {
		transcript: {
			records,
			index: new Map(records.map((r, i) => [r.id, i])),
			hasMore: false,
			oldestId: records[0].id,
		},
	});
	const expectedArrayBytes = utf8Encoder.encode(JSON.stringify(records)).length;
	assert.equal(mod.__paintCacheStats().bytes, expectedArrayBytes);
	mod.__resetPaintCache();
});

// ---------------------------------------------------------------------------
// (b) transcript-dom-window: estimateEntryHeight parity with text.split("\n")
// ---------------------------------------------------------------------------
test("estimateEntryHeight matches legacy text.split newline wrap arithmetic", async () => {
	const { estimateEntryHeight } = await bundleModule(
		'export { estimateEntryHeight } from "./src/renderer/src/features/chat/canonical/transcript-dom-window";',
		{ tsconfig: "tsconfig.app.json" },
	);

	const legacyEstimate = (kind, text, gap, width) => {
		const columns = Math.max(24, Math.floor((width || 810) / 7.2));
		const lines = text
			.split("\n")
			.reduce(
				(acc, line) => acc + Math.max(1, Math.ceil(line.length / columns)),
				0,
			);
		if (kind === "fold" || kind === "turn")
			return gap + Math.max(20, lines * 20);
		if (kind === "tool" || kind === "custom")
			return gap + Math.max(20, lines * 20);
		return gap + lines * 22.4 + (kind === "user" ? 48 : 32);
	};

	const width = 810;
	const exactCols = Math.max(24, Math.floor(width / 7.2));
	const texts = [
		"",
		"\n",
		"\n\n",
		"trailing\n",
		"a\nb\n\nc",
		"x".repeat(exactCols),
		"x".repeat(exactCols + 1),
		`${"y".repeat(exactCols)}\n${"z".repeat(exactCols * 2 + 3)}\n`,
		Array.from(
			{ length: 48 },
			(_, i) => `row-${i}: ${"word ".repeat(16)}`,
		).join("\n"),
	];

	for (const kind of ["assistant", "user", "tool", "fold"]) {
		for (const w of [0, 120, 480, width]) {
			for (const text of texts) {
				assert.equal(
					estimateEntryHeight(kind, text, 12, w),
					legacyEstimate(kind, text, 12, w),
					`mismatch for kind=${kind} width=${w} len=${text.length}`,
				);
			}
		}
	}
});

// ---------------------------------------------------------------------------
// (c) DesktopNotifier.observeRaw zero-parse fast skips and spoof rejection
// ---------------------------------------------------------------------------
test("DesktopNotifier.observeRaw skips JSON.parse on ignored frames, parses agent_end/notification, and resists spoofed nested types", async () => {
	const { DesktopNotifier } = await bundleModule(
		'export { DesktopNotifier } from "./src/main/desktop-notifier";',
		{ tsconfig: "tsconfig.node.json", plugins: [makeElectronStubPlugin()] },
	);

	globalThis.__perfPassNotifications = [];
	const notifier = new DesktopNotifier(
		() => null,
		async () => ({ status: 200, body: {} }),
		"focus",
	);
	assert.equal(notifier.shouldObserve(), true);

	const ignoredFrames = [
		JSON.stringify({
			type: "event",
			session_id: "s1",
			epoch: "e1",
			seq: 1,
			payload: { type: "message_update", text: "delta" },
		}),
		JSON.stringify({
			type: "event",
			session_id: "s1",
			epoch: "e1",
			seq: 2,
			payload: { type: "text_delta", delta: "hi" },
		}),
		JSON.stringify({ type: "heartbeat" }),
		JSON.stringify({ type: "open", session_id: "s1", epoch: "e1" }),
		JSON.stringify({ type: "gap", session_id: "s1", epoch: "e1", seq: 3 }),
		JSON.stringify({
			type: "aside_delta",
			session_id: "s1",
			epoch: "e1",
			payload: { text: "note" },
		}),
		JSON.stringify({
			type: "attention",
			session_id: "s1",
			epoch: "e1",
			payload: { unseen: true },
		}),
		JSON.stringify({
			type: "admission.accepted",
			session_id: "s1",
			request_id: "r1",
		}),
		JSON.stringify({
			type: "admission.failed",
			session_id: "s1",
			request_id: "r2",
		}),
		// Spoofed nested `"type":"notification"` and `"type":"agent_end"` inside ignored delta prose.
		JSON.stringify({
			type: "event",
			session_id: "s1",
			epoch: "e1",
			seq: 4,
			payload: {
				meta: { type: "agent_end", inner: '{"type":"notification"}' },
				type: "text_delta",
				delta: '{"type":"agent_end"}',
			},
		}),
	];

	const originalParse = JSON.parse;
	let parseCalls = 0;
	JSON.parse = (...args) => {
		parseCalls += 1;
		return originalParse(...args);
	};
	try {
		for (const raw of ignoredFrames) {
			notifier.observeRaw("s1", raw);
		}
		assert.equal(
			parseCalls,
			0,
			`expected 0 JSON.parse calls for ignored frames, got ${parseCalls}`,
		);

		// Spoofed earlier nested `"type":"text_delta"` must not hide a real `agent_end`.
		notifier.observeRaw(
			"s1",
			JSON.stringify({
				meta: { type: "heartbeat" },
				type: "event",
				session_id: "s1",
				epoch: "e1",
				seq: 5,
				payload: {
					nested: { type: "text_delta" },
					type: "agent_end",
				},
			}),
		);
		assert.equal(parseCalls, 1, "agent_end event must be parsed");

		// Spoofed earlier nested `"type":"heartbeat"` must not hide a real `notification`.
		notifier.observeRaw(
			"s1",
			JSON.stringify({
				meta: { type: "heartbeat" },
				type: "notification",
				session_id: "s1",
				epoch: "e1",
				seq: 6,
				payload: {
					dedupe_key: "perf-pass-notif-1",
					kind: "completed",
					title: "Done",
					body: "Turn finished",
				},
			}),
		);
		assert.equal(parseCalls, 2, "notification frame must be parsed");
		assert.equal(globalThis.__perfPassNotifications.length, 1);
		assert.equal(globalThis.__perfPassNotifications[0].title, "Done");
	} finally {
		JSON.parse = originalParse;
		globalThis.__perfPassNotifications = undefined;
	}
});

// ---------------------------------------------------------------------------
// (d) desktop-ipc: stream frame coalescing, FIFO flush, and sender cleanup
// ---------------------------------------------------------------------------
test("desktop-ipc coalesces burst deltas into desktop-stream-batch, keeps single/control frames FIFO, and cleans up on reload/destroy", async () => {
	const mod = await bundleModule(
		`
export { registerDesktopIPC } from "./src/main/desktop-ipc";
export { ipcMain } from "electron";
`,
		{ tsconfig: "tsconfig.node.json", plugins: [makeElectronStubPlugin()] },
	);

	const expectedUrl = "http://localhost:5173/index.html";
	let nextStreamId = 1;
	const emitByStream = new Map();
	const unsubscribed = [];
	const fakeRelay = {
		subscribe(_opts, onEvent) {
			const streamId = `st-${nextStreamId++}`;
			emitByStream.set(streamId, onEvent);
			return { streamId };
		},
		unsubscribe(streamId) {
			unsubscribed.push(streamId);
			emitByStream.delete(streamId);
		},
	};

	const host1 = makeFakeSender(expectedUrl);
	let currentWin = host1.win;
	mod.registerDesktopIPC(
		() => currentWin,
		expectedUrl,
		async () => ({ status: 200, body: {} }),
		() => fakeRelay,
	);

	const subscribeHandler = mod.ipcMain.__handlers.get(
		"desktop-stream-subscribe",
	);
	assert.ok(subscribeHandler, "desktop-stream-subscribe handler registered");

	const { streamId: s1 } = await subscribeHandler(host1.event, {
		sessionId: "abcdef012345",
	});
	const emit1 = emitByStream.get(s1);

	const delta = (streamId, n) => ({
		kind: "data",
		streamId,
		data: JSON.stringify({
			type: "event",
			seq: n,
			payload: { type: "text_delta", delta: `t${n}` },
		}),
	});

	// 1. Burst of >=2 non-control frames coalesces into desktop-stream-batch.
	emit1(delta(s1, 1));
	emit1(delta(s1, 2));
	emit1(delta(s1, 3));
	assert.equal(host1.sent.length, 0, "burst waits for 4ms coalesce window");
	await sleep(25);
	assert.equal(host1.sent.length, 1);
	assert.equal(host1.sent[0].channel, "desktop-stream-batch");
	assert.deepEqual(
		host1.sent[0].payload.map((f) => JSON.parse(f.data).seq),
		[1, 2, 3],
	);

	// 2. Single non-control frame uses desktop-stream-event.
	host1.sent.length = 0;
	emit1(delta(s1, 4));
	await sleep(25);
	assert.equal(host1.sent.length, 1);
	assert.equal(host1.sent[0].channel, "desktop-stream-event");
	assert.equal(JSON.parse(host1.sent[0].payload.data).seq, 4);

	// 3. Control frames flush pending frames first in strict FIFO order.
	for (const controlFrame of [
		{ kind: "data", streamId: s1, data: JSON.stringify({ type: "snapshot" }) },
		{ kind: "data", streamId: s1, data: JSON.stringify({ type: "open" }) },
		{
			kind: "data",
			streamId: s1,
			data: JSON.stringify({ type: "admission.accepted" }),
		},
	]) {
		host1.sent.length = 0;
		emit1(delta(s1, 10));
		emit1(delta(s1, 11));
		emit1(controlFrame);
		assert.equal(host1.sent.length, 2);
		assert.equal(host1.sent[0].channel, "desktop-stream-batch");
		assert.deepEqual(
			host1.sent[0].payload.map((f) => JSON.parse(f.data).seq),
			[10, 11],
		);
		assert.equal(host1.sent[1].channel, "desktop-stream-event");
		assert.deepEqual(host1.sent[1].payload, controlFrame);
	}

	// `end` flushes a single pending frame before forwarding `end`.
	host1.sent.length = 0;
	emit1(delta(s1, 20));
	emit1({ kind: "end", streamId: s1 });
	assert.equal(host1.sent.length, 2);
	assert.equal(host1.sent[0].channel, "desktop-stream-event");
	assert.equal(JSON.parse(host1.sent[0].payload.data).seq, 20);
	assert.equal(host1.sent[1].channel, "desktop-stream-event");
	assert.equal(host1.sent[1].payload.kind, "end");

	// 4. Reload (`did-start-navigation` on main frame) cleans up active stream + cancels pending batch.
	const { streamId: s2 } = await subscribeHandler(host1.event, {
		sessionId: "abcdef012345",
	});
	const emit2 = emitByStream.get(s2);
	host1.sent.length = 0;
	emit2(delta(s2, 30));
	// In-place navigation must NOT tear down the stream.
	host1.sender.emit("did-start-navigation", {}, expectedUrl, true, true);
	assert.equal(unsubscribed.includes(s2), false);
	// Full main-frame reload tears down immediately and drops pending deltas.
	host1.sender.emit("did-start-navigation", {}, expectedUrl, false, true);
	assert.ok(unsubscribed.includes(s2), "reload unsubscribes active stream");
	await sleep(25);
	assert.equal(host1.sent.length, 0, "no stale batch flushed after reload");

	// 5. `destroyed` cleans up active streams on a second sender.
	const host2 = makeFakeSender(expectedUrl);
	currentWin = host2.win;
	const { streamId: s3 } = await subscribeHandler(host2.event, {
		sessionId: "abcdef012345",
	});
	const emit3 = emitByStream.get(s3);
	emit3(delta(s3, 40));
	host2.sender.emit("destroyed");
	assert.ok(unsubscribed.includes(s3), "destroyed unsubscribes active stream");
	await sleep(25);
	assert.equal(host2.sent.length, 0, "no stale batch flushed after destroy");

	// 6. m4: synchronous `end` inside `relay.subscribe` sets `closed = true` so
	// the stream is never retained in `activeStreams` or double-unsubscribed.
	const host3 = makeFakeSender(expectedUrl);
	currentWin = host3.win;
	const origSubscribe = fakeRelay.subscribe;
	let syncEndedId = "";
	fakeRelay.subscribe = (_opts, onEvent) => {
		const streamId = `st-${nextStreamId++}`;
		syncEndedId = streamId;
		onEvent({ kind: "end", streamId });
		return { streamId };
	};
	try {
		await subscribeHandler(host3.event, { sessionId: "abcdef012345" });
	} finally {
		fakeRelay.subscribe = origSubscribe;
	}
	assert.equal(host3.sent.length, 1);
	assert.equal(host3.sent[0].payload.kind, "end");
	host3.sender.emit("destroyed");
	assert.equal(
		unsubscribed.includes(syncEndedId),
		false,
		"synchronously ended stream must not remain in activeStreams",
	);
});

// ---------------------------------------------------------------------------
// (e) useDesktopFeed: singleton, { pick } render skip, configChange reset
// ---------------------------------------------------------------------------
test("useDesktopFeed shares one native subscription, skips unpicked re-renders, and resets configChange at 0 subscribers", async () => {
	const { useDesktopFeed } = await bundleModule(
		'export { useDesktopFeed } from "./src/renderer/src/shared/hooks/use-desktop-feed";',
		{
			tsconfig: "tsconfig.app.json",
			external: REACT_EXTERNALS,
			plugins: [
				lightweightI18nPlugin,
				{
					name: "stub-desktop-feed-deps",
					setup(api) {
						api.onResolve({ filter: DESKTOP_HOOKS_RE }, () => ({
							path: "desktop-hooks",
							namespace: "stub-dh",
						}));
						api.onLoad({ filter: ANY_RE, namespace: "stub-dh" }, () => ({
							contents: `
export const desktopKeys = { all: ["desktop"], capabilities: ["desktop", "capabilities"] };
export const desktopFeatureEnabled = (data, name) => Boolean(data?.features?.[name]);
export const useDesktopCapabilities = () => ({ data: { features: { desktop_feed: true } } });
`,
							loader: "js",
						}));
						api.onResolve({ filter: DESKTOP_API_RE }, () => ({
							path: "desktop-api",
							namespace: "stub-da",
						}));
						api.onLoad({ filter: ANY_RE, namespace: "stub-da" }, () => ({
							contents: `
export class DesktopControlError extends Error {}
export class UserFacingError extends Error {}
export const desktopResult = async () => ({});
export const desktopControlResponse = async () => ({ status: 200, body: {} });
export const desktopMedia = async () => ({ status: 200, bytes: null });
export const mediaError = (err) => String(err);
export const userFacingMessage = (err) => String(err);
`,
							loader: "js",
						}));
						api.onResolve({ filter: CANONICAL_SESSION_HOOK_RE }, () => ({
							path: "canonical-session",
							namespace: "stub-cs",
						}));
						api.onLoad({ filter: ANY_RE, namespace: "stub-cs" }, () => ({
							contents: `
export const discardPendingSends = () => undefined;
export const hasPendingSend = () => false;
export const movePendingSendIdentity = () => undefined;
export const paintPendingSend = () => undefined;
export const peekLocalEcho = () => "unseen";
export const replacePendingSendText = () => undefined;
export const retractLocalEcho = () => "retracted";
export const settlePendingSend = () => undefined;
`,
							loader: "js",
						}));
					},
				},
			],
		},
	);

	let subscribeCalls = 0;
	let watchStateCalls = 0;
	let unsubCalls = 0;
	let unwatchCalls = 0;
	let frameListener = null;
	let stateListener = null;
	const nativeFeed = {
		subscribe(fn) {
			subscribeCalls += 1;
			frameListener = fn;
			return () => {
				unsubCalls += 1;
				frameListener = null;
			};
		},
		watchState(fn) {
			watchStateCalls += 1;
			stateListener = fn;
			return () => {
				unwatchCalls += 1;
				stateListener = null;
			};
		},
	};
	jsdomWindow.api = { desktop: { feed: nativeFeed } };

	const renders = { conn: 0, cat: 0, cfg: 0 };
	let latestCat = null;
	let latestCfg = null;
	const PICK_CONNECTED = ["connected"];
	const PICK_CATALOGUE = ["catalogueRevision"];
	const PICK_CONFIG = ["configChange"];

	function ConnConsumer() {
		renders.conn += 1;
		useDesktopFeed({ pick: PICK_CONNECTED });
		return null;
	}
	function CatConsumer() {
		renders.cat += 1;
		latestCat = useDesktopFeed({ pick: PICK_CATALOGUE }).catalogueRevision;
		return null;
	}
	function CfgConsumer() {
		renders.cfg += 1;
		latestCfg = useDesktopFeed({ pick: PICK_CONFIG }).configChange;
		return null;
	}

	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	try {
		await act(async () => {
			root.render(
				h("div", null, h(ConnConsumer), h(CatConsumer), h(CfgConsumer)),
			);
		});
		assert.equal(subscribeCalls, 1, "one native.subscribe across 3 hooks");
		assert.equal(watchStateCalls, 1, "one native.watchState across 3 hooks");

		await act(async () => {
			stateListener({ connected: true });
		});
		const afterConnect = { ...renders };

		// Catalogue frame must re-render ONLY CatConsumer.
		await act(async () => {
			frameListener({
				type: "catalogue",
				epoch: "ep-1",
				seq: 1,
				payload: { revision: 42 },
			});
		});
		assert.equal(latestCat, 42);
		assert.equal(renders.cat, afterConnect.cat + 1);
		assert.equal(renders.conn, afterConnect.conn);
		assert.equal(renders.cfg, afterConnect.cfg);

		// Config frame must re-render ONLY CfgConsumer.
		const afterCat = { ...renders };
		await act(async () => {
			frameListener({
				type: "config",
				epoch: "ep-1",
				seq: 2,
				payload: { changed_keys: ["theme"], language: "en" },
			});
		});
		assert.deepEqual(latestCfg?.changedKeys, ["theme"]);
		assert.equal(renders.cfg, afterCat.cfg + 1);
		assert.equal(renders.conn, afterCat.conn);
		assert.equal(renders.cat, afterCat.cat);

		// Unmount all subscribers -> refcount hits 0, detaches native feed and clears configChange.
		await act(async () => {
			root.render(null);
		});
		assert.equal(unsubCalls, 1);
		assert.equal(unwatchCalls, 1);

		// Remount on the SAME native feed object: stale configChange must not replay.
		latestCfg = "sentinel";
		await act(async () => {
			root.render(h(CfgConsumer));
		});
		assert.equal(subscribeCalls, 2);
		assert.equal(latestCfg, null, "configChange reset after last unmount");

		// M4 (a): `enabled: true -> false -> true` across a disconnect syncs `connected` back to `false`
		// (both with a keeper subscriber holding the singleton attached and as sole subscriber).
		let toggleConnected = null;
		function ToggleConn({ enabled }) {
			toggleConnected = useDesktopFeed({
				pick: PICK_CONNECTED,
				enabled,
			}).connected;
			return null;
		}
		await act(async () => {
			root.render(
				h("div", null, h(ConnConsumer), h(ToggleConn, { enabled: true })),
			);
		});
		await act(async () => {
			stateListener({ connected: true });
		});
		assert.equal(toggleConnected, true);
		await act(async () => {
			root.render(
				h("div", null, h(ConnConsumer), h(ToggleConn, { enabled: false })),
			);
		});
		await act(async () => {
			stateListener({ connected: false });
		});
		await act(async () => {
			root.render(
				h("div", null, h(ConnConsumer), h(ToggleConn, { enabled: true })),
			);
		});
		assert.equal(
			toggleConnected,
			false,
			"re-enabled subscriber must sync false after disconnect while keeper attached",
		);

		// Sole subscriber `enabled: true -> false -> true` where `watchState` does not fire synchronously.
		await act(async () => {
			root.render(h(ToggleConn, { enabled: true }));
		});
		await act(async () => {
			stateListener({ connected: true });
		});
		assert.equal(toggleConnected, true);
		await act(async () => {
			root.render(h(ToggleConn, { enabled: false }));
		});
		await act(async () => {
			root.render(h(ToggleConn, { enabled: true }));
		});
		assert.equal(
			toggleConnected,
			false,
			"sole re-enabled subscriber must sync baseline false before watchState emits",
		);

		// M4 (b): render-to-commit disconnect between initial render and useEffect syncs `connected` to `false`.
		await act(async () => {
			root.render(h(ConnConsumer));
		});
		await act(async () => {
			stateListener({ connected: true });
		});
		let lateConnected = null;
		let droppedMidRender = false;
		function LateConn() {
			const conn = useDesktopFeed({ pick: PICK_CONNECTED });
			lateConnected = conn.connected;
			React.useLayoutEffect(() => {
				if (!droppedMidRender) {
					droppedMidRender = true;
					stateListener({ connected: false });
				}
			}, []);
			return null;
		}
		await act(async () => {
			root.render(h("div", null, h(ConnConsumer), h(LateConn)));
		});
		assert.equal(
			lateConnected,
			false,
			"late subscriber must sync false when disconnect happens between render and commit",
		);
	} finally {
		await act(async () => {
			root.unmount();
		});
		container.remove();
		jsdomWindow.api = undefined;
	}
});

// ---------------------------------------------------------------------------
// (f) atTokenSpans stable ref & useMediaQuery shared cache + unmount eviction
// ---------------------------------------------------------------------------
test("atTokenSpans keeps stable array reference on plain text and useMediaQuery shares/evicts cache cleanly", async () => {
	const { atTokenSpans, useMediaQuery } = await bundleModule(
		`
export { atTokenSpans } from "./src/renderer/src/features/chat/components/at-token";
export { useMediaQuery } from "./src/renderer/src/shared/hooks/use-media-query";
`,
		{ tsconfig: "tsconfig.app.json", external: REACT_EXTERNALS },
	);

	const emptyA = atTokenSpans("hello world");
	const emptyB = atTokenSpans("typing without any mentions at all");
	const emptyEmail = atTokenSpans("contact user@example.com for info");
	assert.equal(emptyA.length, 0);
	assert.equal(emptyA, emptyB, "identical array ref for plain text");
	assert.equal(emptyA, emptyEmail, "identical array ref for non-token @");
	assert.ok(Object.isFrozen(emptyA));

	const prevMatchMedia = jsdomWindow.matchMedia;
	let mockMatches = false;
	let matchMediaCalls = 0;
	let addCalls = 0;
	let removeCalls = 0;
	const activeLists = [];

	const sharedMatchMedia = (query) => {
		matchMediaCalls += 1;
		const listeners = new Set();
		const mql = {
			media: query,
			matches: mockMatches,
			addEventListener(type, fn) {
				if (type === "change") {
					addCalls += 1;
					listeners.add(fn);
				}
			},
			removeEventListener(type, fn) {
				if (type === "change") {
					removeCalls += 1;
					listeners.delete(fn);
				}
			},
			fire(next) {
				mql.matches = next;
				for (const fn of listeners) fn({ matches: next, media: query });
			},
		};
		activeLists.push(mql);
		return mql;
	};
	jsdomWindow.matchMedia = sharedMatchMedia;

	const readings = new Map();
	function Probe({ id, query }) {
		readings.set(id, useMediaQuery(query));
		return null;
	}

	const QUERY = "(prefers-reduced-motion: reduce)";
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	try {
		await act(async () => {
			root.render(
				h(
					"div",
					null,
					h(Probe, { id: "a", query: QUERY }),
					h(Probe, { id: "b", query: QUERY }),
					h(Probe, { id: "c", query: QUERY }),
				),
			);
		});
		assert.equal(matchMediaCalls, 1, "3 concurrent mounts share 1 matchMedia");
		assert.equal(addCalls, 1, "3 concurrent mounts share 1 change listener");
		assert.equal(readings.get("a"), false);
		assert.equal(readings.get("b"), false);
		assert.equal(readings.get("c"), false);

		await act(async () => {
			activeLists[0].fire(true);
		});
		assert.equal(readings.get("a"), true);
		assert.equal(readings.get("b"), true);
		assert.equal(readings.get("c"), true);

		// Unmount 2 of 3: shared listener remains attached.
		await act(async () => {
			root.render(h("div", null, h(Probe, { id: "a", query: QUERY })));
		});
		assert.equal(removeCalls, 0);

		// Unmount last subscriber: listener removed and cache evicted.
		await act(async () => {
			root.render(null);
		});
		assert.equal(removeCalls, 1);

		// Mutate flag behind the SAME matchMedia function identity and remount.
		mockMatches = false;
		readings.clear();
		await act(async () => {
			root.render(h(Probe, { id: "fresh", query: QUERY }));
		});
		assert.equal(
			matchMediaCalls,
			2,
			"evicted cache re-queries window.matchMedia on fresh mount",
		);
		assert.equal(readings.get("fresh"), false);
	} finally {
		await act(async () => {
			root.unmount();
		});
		container.remove();
		jsdomWindow.matchMedia = prevMatchMedia;
	}
});

// ---------------------------------------------------------------------------
// (g) Store persistence: no-op skip, drag debounce, non-persisted status skip
// ---------------------------------------------------------------------------
test("ui-preferences-store skips no-op setOverviewCardOpen/setOverviewCardMinimized and debounces burst setChatSidebarWidth drags", async () => {
	storageMap.clear();
	setItemCalls = [];
	const { useUiPreferencesStore, flushUiPreferencesPersist } =
		await bundleModule(
			`
export {
	useUiPreferencesStore,
	flushUiPreferencesPersist,
} from "./src/renderer/src/shared/store/ui-preferences-store";
`,
			{ tsconfig: "tsconfig.app.json", plugins: [lightweightI18nPlugin] },
		);

	try {
		// Prime once so initial state is known, then verify no-ops skip setItem.
		useUiPreferencesStore.getState().setOverviewCardOpen(false);
		useUiPreferencesStore.getState().setOverviewCardMinimized(false);
		setItemCalls = [];
		useUiPreferencesStore.getState().setOverviewCardOpen(false);
		useUiPreferencesStore.getState().setOverviewCardMinimized(false);
		assert.equal(
			setItemCalls.length,
			0,
			"no-op setOverviewCardOpen/setOverviewCardMinimized skips setItem",
		);

		// Burst 15 sidebar width drag updates: expect leading write only until flush.
		setItemCalls = [];
		const baseWidth = useUiPreferencesStore.getState().chatSidebarWidth;
		const start = baseWidth >= 300 ? 220 : 240;
		for (let i = 0; i < 15; i += 1) {
			useUiPreferencesStore.getState().setChatSidebarWidth(start + i * 4);
		}
		assert.equal(
			setItemCalls.length,
			1,
			`expected 1 leading write during burst, got ${setItemCalls.length}`,
		);
		flushUiPreferencesPersist();
		assert.equal(
			setItemCalls.length,
			2,
			`expected 1 trailing write after flush, got ${setItemCalls.length}`,
		);
		const persisted = JSON.parse(setItemCalls[1].value);
		assert.equal(persisted.state.chatSidebarWidth, start + 14 * 4);
	} finally {
		flushUiPreferencesPersist();
	}
});

test("canonical-sessions-store skips localStorage.setItem on non-persisted applySessionStatus", async () => {
	storageMap.clear();
	setItemCalls = [];
	const { useCanonicalSessionsStore } = await bundleModule(
		'export { useCanonicalSessionsStore } from "./src/renderer/src/shared/store/canonical-sessions-store";',
		{
			tsconfig: "tsconfig.app.json",
			plugins: [
				lightweightI18nPlugin,
				{
					name: "stub-session-store-deps",
					setup(api) {
						api.onResolve({ filter: DESKTOP_API_RE }, () => ({
							path: "desktop-api",
							namespace: "stub-da",
						}));
						api.onLoad({ filter: ANY_RE, namespace: "stub-da" }, () => ({
							contents: `
export class DesktopControlError extends Error {}
export class UserFacingError extends Error {}
export const desktopResult = async () => ({});
export const userFacingMessage = (err) => String(err);
`,
							loader: "js",
						}));
						api.onResolve({ filter: CANONICAL_SESSION_HOOK_RE }, () => ({
							path: "canonical-session",
							namespace: "stub-cs",
						}));
						api.onLoad({ filter: ANY_RE, namespace: "stub-cs" }, () => ({
							contents: `
export const discardPendingSends = () => undefined;
export const hasPendingSend = () => false;
export const movePendingSendIdentity = () => undefined;
export const paintPendingSend = () => undefined;
export const peekLocalEcho = () => "unseen";
export const replacePendingSendText = () => undefined;
export const retractLocalEcho = () => "retracted";
export const settlePendingSend = () => undefined;
`,
							loader: "js",
						}));
					},
				},
			],
		},
	);

	const sid = "sess-status-1";
	useCanonicalSessionsStore.setState({
		sessions: [
			{
				session_id: sid,
				name: "Demo",
				status: { code: "idle", label: "Idle" },
				created_at: 1_700_000_000,
				updated_at: 1_700_000_000,
			},
		],
	});
	// Reset after initial seed so we measure only `applySessionStatus`.
	setItemCalls = [];
	useCanonicalSessionsStore
		.getState()
		.applySessionStatus(sid, { code: "running", label: "Running" }, 1, "ep-1");
	assert.equal(
		useCanonicalSessionsStore.getState().sessionsById[sid]?.status?.code,
		"running",
	);
	assert.equal(
		Object.getPrototypeOf(useCanonicalSessionsStore.getState().sessionsById),
		null,
		"m5: applySessionStatus preserves null-prototype sessionsById",
	);
	// Also confirm a duplicate frame with the same status/revision stays silent.
	useCanonicalSessionsStore
		.getState()
		.applySessionStatus(sid, { code: "running", label: "Running" }, 1, "ep-1");
	assert.equal(
		setItemCalls.length,
		0,
		`expected 0 localStorage.setItem calls for applySessionStatus, got ${setItemCalls.length}`,
	);
});

// ---------------------------------------------------------------------------
// (h) D-B1: settled TranscriptEntrySlot omits `contain: layout` stacking context
// ---------------------------------------------------------------------------
test("TranscriptEntrySlot uses contain: style (not layout) on settled slots and none on active slots", async () => {
	const { TranscriptEntrySlot } = await bundleModule(
		'export { TranscriptEntrySlot } from "./src/renderer/src/features/chat/canonical/transcript-entry-slot";',
		{ tsconfig: "tsconfig.app.json", external: REACT_EXTERNALS },
	);

	const noopLayout = {
		begin() {},
		commit() {
			return true;
		},
		following() {
			return false;
		},
		heldId() {
			return null;
		},
		retarget() {},
		cancel() {},
		noteSwap() {},
		transition() {
			return () => {};
		},
	};
	const extents = new Map();
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	try {
		await act(async () => {
			root.render(
				h(
					"div",
					null,
					h(
						TranscriptEntrySlot,
						{
							entryKey: "settled-1",
							signature: "sig-1",
							sessionKey: "s1:0",
							expanded: false,
							anchorHeader: false,
							recordIds: ["r1"],
							representation: "inline",
							gap: 12,
							media: false,
							live: false,
							active: false,
							arrival: false,
							fromHeight: null,
							fromFirstHeight: null,
							layout: noopLayout,
							extents,
						},
						h("div", null, "settled"),
					),
					h(
						TranscriptEntrySlot,
						{
							entryKey: "active-1",
							signature: "sig-2",
							sessionKey: "s1:0",
							expanded: false,
							anchorHeader: false,
							recordIds: ["r2"],
							representation: "inline",
							gap: 12,
							media: false,
							live: true,
							active: true,
							arrival: false,
							fromHeight: null,
							fromFirstHeight: null,
							layout: noopLayout,
							extents,
						},
						h("div", null, "active"),
					),
				),
			);
		});
		const settledEl = container.querySelector(
			'[data-lo-entry-key="settled-1"]',
		);
		const activeEl = container.querySelector('[data-lo-entry-key="active-1"]');
		assert.equal(settledEl?.style.contain, "style");
		assert.equal(settledEl?.style.contain.includes("layout"), false);
		assert.equal(activeEl?.style.contain, "");
	} finally {
		await act(async () => {
			root.unmount();
		});
		container.remove();
	}
});

// ---------------------------------------------------------------------------
// (i) M1: UnifiedTranscriptSlot preserves [data-lo-entry-key] across swaps
// ---------------------------------------------------------------------------
test("CanonicalTranscript keeps the same [data-lo-entry-key] DOM node across 1->2 candidate growth and group->bar collapse", async () => {
	const { CanonicalTranscript, QueryClient, QueryClientProvider } =
		await bundleModule(
			`
export { CanonicalTranscript } from "./src/renderer/src/features/chat/canonical/canonical-transcript";
export { QueryClient, QueryClientProvider } from "@tanstack/react-query";
`,
			{
				tsconfig: "tsconfig.app.json",
				external: REACT_EXTERNALS,
				plugins: [lightweightI18nPlugin],
			},
		);

	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, gcTime: 0 } },
	});
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);

	const user = {
		id: "u1",
		kind: "user",
		text: "run checks",
		images: [],
		ts: 1_700_000_000,
		seq: 1,
	};
	const tool = (id, seq, name) => ({
		id,
		kind: "tool",
		toolCallId: `tc-${id}`,
		toolName: name,
		args: { command: `echo ${id}` },
		result: "ok",
		images: [],
		phase: "done",
		isError: false,
		ts: 1_700_000_000 + seq,
		seq,
	});
	const answer = {
		id: "a1",
		kind: "assistant",
		text: "All done.",
		images: [],
		streaming: false,
		ts: 1_700_000_010,
		seq: 10,
	};
	const renderTranscript = (records, displayMode) =>
		act(async () => {
			root.render(
				h(
					QueryClientProvider,
					{ client },
					h(CanonicalTranscript, {
						frontend: null,
						transcript: {
							records,
							index: new Map(records.map((r, i) => [r.id, i])),
							hasMore: false,
							oldestId: records[0]?.id ?? null,
							viewEpoch: 1,
						},
						gate: null,
						waiting: false,
						loadingOlder: false,
						onLoadOlder: async () => true,
						containerRef: { current: container },
						isSmallView: false,
						status: "live",
						failure: null,
						awaitingHydration: false,
						onReconnect: () => {},
						displayMode,
					}),
				),
			);
		});

	try {
		// 1-row inline group candidate -> 2-row inline candidate span (`group` -> `multi`).
		const t1 = tool("t1", 2, "bash");
		const t2 = tool("t2", 3, "bash");
		await renderTranscript([user, t1], "by-response");
		const slotSingle = container.querySelector('[data-lo-entry-key="t1"]');
		assert.ok(slotSingle, "initial single tool slot mounted");
		const rowBefore = slotSingle.querySelector('[data-record-id="t1"]');

		await renderTranscript([user, t1, t2], "by-response");
		const slotMulti = container.querySelector('[data-lo-entry-key="t1"]');
		assert.equal(
			slotMulti,
			slotSingle,
			"1 -> 2 candidate growth must keep the exact same TranscriptEntrySlot DOM node",
		);
		if (rowBefore) {
			assert.equal(
				slotMulti.querySelector('[data-record-id="t1"]'),
				rowBefore,
				"1 -> 2 candidate growth must keep the first TranscriptRow DOM node",
			);
		}

		// Multi-row inline span -> collapsed TurnSummary bar (`multi` -> `bar`).
		await renderTranscript([user, t1, t2, answer], "by-turn");
		const slotBar = container.querySelector('[data-lo-entry-key="t1"]');
		assert.equal(
			slotBar,
			slotSingle,
			"multi -> bar representation swap must keep the exact same TranscriptEntrySlot DOM node",
		);
		assert.ok(
			slotBar.querySelector("button[aria-expanded]"),
			"collapsed bar trigger rendered inside retained slot",
		);

		// Direct 1-row `group` -> `bar` swap.
		const t3 = tool("t3", 20, "bash");
		const u2 = { ...user, id: "u2", seq: 19, ts: 1_700_000_019 };
		const a2 = { ...answer, id: "a2", seq: 21, ts: 1_700_000_021 };
		await renderTranscript([u2, t3], "by-response");
		const directGroup = container.querySelector('[data-lo-entry-key="t3"]');
		assert.ok(directGroup, "direct group slot mounted");
		await renderTranscript([u2, t3, a2], "by-turn");
		const directBar = container.querySelector('[data-lo-entry-key="t3"]');
		assert.equal(
			directBar,
			directGroup,
			"group -> bar representation swap must keep the exact same TranscriptEntrySlot DOM node",
		);
	} finally {
		await act(async () => {
			root.unmount();
		});
		client.clear();
		container.remove();
	}
});

// ---------------------------------------------------------------------------
// (j) M2 / D-m1: LiveDurationText updates idle duration immediately on locale switch
// ---------------------------------------------------------------------------
test("SessionStatusStrip idle duration updates immediately on locale change when startedAt is null", async () => {
	const { SessionStatusStrip, setLocale, formatCompactDuration } =
		await bundleModule(
			`
export { SessionStatusStrip } from "./src/renderer/src/features/chat/session-status/session-status-strip";
export { setLocale } from "./src/i18n/locale";
export { formatCompactDuration } from "./src/i18n/format";
`,
			{
				tsconfig: "tsconfig.app.json",
				external: REACT_EXTERNALS,
				plugins: [lightweightI18nPlugin],
			},
		);

	const expectedEn = formatCompactDuration(95, "en");
	const expectedZh = formatCompactDuration(95, "zh-CN");
	assert.notEqual(
		expectedEn,
		expectedZh,
		"en and zh-CN format 95s differently",
	);

	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	try {
		setLocale("en");
		await act(async () => {
			root.render(
				h(SessionStatusStrip, {
					frontend: {
						epoch: "ep-1",
						sequence: 1,
						jobs: [],
						todos: [],
						selected_model: {
							hosting: "openai",
							model_id: "gpt-4o",
							display_name: "GPT-4o",
						},
						active_duration_s: 95,
					},
					jobDuration: { banked: 95, startedAt: null },
				}),
			);
		});
		const durationNode = container.querySelector("[data-lo-duration]");
		assert.ok(durationNode, "duration reading rendered");
		assert.ok(
			durationNode.textContent?.includes(expectedEn),
			`expected en duration "${expectedEn}", got "${durationNode.textContent}"`,
		);

		await act(async () => {
			setLocale("zh-CN");
		});
		assert.ok(
			durationNode.textContent?.includes(expectedZh),
			`expected zh-CN duration "${expectedZh}", got "${durationNode.textContent}"`,
		);
	} finally {
		await act(async () => {
			root.unmount();
		});
		setLocale("en");
		container.remove();
	}
});

// ---------------------------------------------------------------------------
// (k) M3: useProjectReadsTurnRefresh refreshes active list/detail, skips inactive
// ---------------------------------------------------------------------------
test("useProjectReadsTurnRefresh refetches active session/list/detail queries and leaves inactive/other-session caches unfetched", async () => {
	const fetchCounts = new Map();
	const bump = (key) => fetchCounts.set(key, (fetchCounts.get(key) ?? 0) + 1);
	globalThis.__perfPassProjectFetch = async (request) => {
		if (request.op === "projects.for_session") {
			bump(`session:${request.sessionId}`);
			return { session_id: request.sessionId, projects: [] };
		}
		if (request.op === "projects.list") {
			bump("list");
			return { projects: [] };
		}
		return {};
	};

	const mod = await bundleModule(
		`
export { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
export {
	projectKeys,
	useProjectReadsTurnRefresh,
	useProjectsList,
	useSessionProjects,
} from "./src/renderer/src/features/projects/hooks/use-projects-queries";
`,
		{
			tsconfig: "tsconfig.app.json",
			external: REACT_EXTERNALS,
			plugins: [
				lightweightI18nPlugin,
				{
					name: "stub-project-api",
					setup(api) {
						api.onResolve({ filter: DESKTOP_API_RE }, () => ({
							path: "desktop-api",
							namespace: "stub-proj-da",
						}));
						api.onLoad({ filter: ANY_RE, namespace: "stub-proj-da" }, () => ({
							contents: `
export class DesktopControlError extends Error {}
export class UserFacingError extends Error {}
export const desktopResult = (req) => globalThis.__perfPassProjectFetch(req);
export const userFacingMessage = (err) => String(err);
`,
							loader: "js",
						}));
					},
				},
			],
		},
	);

	const { QueryClient, QueryClientProvider, useQuery } = mod;
	// Use non-zero gcTime so seeded inactive entries survive until assertion;
	// `client.clear()` in `finally` tears down all GC timers deterministically.
	const client = new QueryClient({
		defaultOptions: {
			queries: { retry: false, gcTime: 60_000, staleTime: 60_000 },
		},
	});
	// Seed inactive detail query and inactive unrelated session query.
	client.setQueryData(mod.projectKeys.detail("proj-closed"), {
		key: "proj-closed",
	});
	client.setQueryData(mod.projectKeys.forSession("sess-other"), []);

	function Harness({ turnTerminal }) {
		mod.useSessionProjects("sess-a", true);
		mod.useProjectsList(true);
		useQuery({
			queryKey: mod.projectKeys.detail("proj-open"),
			queryFn: async () => {
				bump("detail:proj-open");
				return { key: "proj-open" };
			},
			staleTime: 60_000,
		});
		mod.useProjectReadsTurnRefresh(turnTerminal, true, "sess-a");
		return null;
	}

	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	try {
		await act(async () => {
			root.render(
				h(QueryClientProvider, { client }, h(Harness, { turnTerminal: 0 })),
			);
		});
		assert.equal(fetchCounts.get("session:sess-a"), 1);
		assert.equal(fetchCounts.get("list"), 1);
		assert.equal(fetchCounts.get("detail:proj-open"), 1);

		// Rise in turnTerminal triggers active refetches only.
		await act(async () => {
			root.render(
				h(QueryClientProvider, { client }, h(Harness, { turnTerminal: 1 })),
			);
		});
		assert.equal(fetchCounts.get("session:sess-a"), 2);
		assert.equal(fetchCounts.get("list"), 2);
		assert.equal(fetchCounts.get("detail:proj-open"), 2);
		assert.equal(fetchCounts.get("session:sess-other") ?? 0, 0);
		assert.equal(
			client.getQueryState(mod.projectKeys.detail("proj-closed"))
				?.isInvalidated,
			true,
			"closed project detail is marked stale without background refetch",
		);
		assert.equal(
			client.getQueryState(mod.projectKeys.forSession("sess-other"))
				?.isInvalidated,
			false,
			"other session linked-project cache stays warm",
		);
	} finally {
		globalThis.__perfPassProjectFetch = undefined;
		await act(async () => {
			root.unmount();
		});
		client.clear();
		container.remove();
	}
});

// ---------------------------------------------------------------------------
// (l) D-M1 / m1: uncontrolled Disclosure toggled by user is dynamically leased
// ---------------------------------------------------------------------------
test("useTranscriptDomWindow leases toggled uncontrolled Disclosure across overscan scroll while untouched rows unmount", async () => {
	const { useTranscriptDomWindow, Disclosure, createScrollLayoutCoordinator } =
		await bundleModule(
			`
export { useTranscriptDomWindow } from "./src/renderer/src/features/chat/canonical/use-transcript-dom-window";
export { Disclosure } from "./src/renderer/src/shared/components/ui/disclosure";
export { createScrollLayoutCoordinator } from "./src/renderer/src/features/chat/canonical/transcript-scroll-layout";
`,
			{
				tsconfig: "tsconfig.app.json",
				external: REACT_EXTERNALS,
				plugins: [lightweightI18nPlugin],
			},
		);

	const ROW_H = 100;
	const VIEW_H = 400;
	const COUNT = 50;
	const entries = Array.from({ length: COUNT }, (_, i) => ({
		key: `tool-${i}`,
		signature: `sig-${i}`,
		recordIds: [`tool-${i}`],
		gapPx: 0,
		estimate: ROW_H,
		estimateKind: "tool",
		estimateType: "tool",
		estimateText: `tool ${i}\nline2\nline3\nline4\nline5`,
		omitted: false,
		unsafe: false,
		active: false,
		collapsed: false,
	}));

	let scrollTop = 0;
	const origRect = jsdomWindow.HTMLElement.prototype.getBoundingClientRect;
	jsdomWindow.HTMLElement.prototype.getBoundingClientRect = function () {
		if (this.dataset.testRegion === "1") {
			return {
				top: 0,
				bottom: VIEW_H,
				left: 0,
				right: 800,
				width: 800,
				height: VIEW_H,
				x: 0,
				y: 0,
				toJSON() {},
			};
		}
		if (this.dataset.testArea === "1") {
			return {
				top: -scrollTop,
				bottom: COUNT * ROW_H - scrollTop,
				left: 0,
				right: 800,
				width: 800,
				height: COUNT * ROW_H,
				x: 0,
				y: -scrollTop,
				toJSON() {},
			};
		}
		if (this.dataset.loEntryKey) {
			return {
				top: 0,
				bottom: ROW_H,
				left: 0,
				right: 800,
				width: 800,
				height: ROW_H,
				x: 0,
				y: 0,
				toJSON() {},
			};
		}
		return origRect.call(this);
	};

	let latestState = null;
	let regionNode = null;
	function WindowHarness() {
		const regionRef = React.useRef(null);
		const entriesRef = React.useRef(null);
		const layoutRef = React.useRef(null);
		if (!layoutRef.current) {
			layoutRef.current = createScrollLayoutCoordinator({
				held: () => null,
				sample: () => null,
				measure: () => null,
				inputRevision: () => 0,
				following: () => false,
				write: () => {},
			});
		}
		const state = useTranscriptDomWindow({
			entries,
			regionRef,
			entriesRef,
			layout: layoutRef.current,
			sessionKey: "s-disc",
			requested: true,
		});
		latestState = state;
		return h(
			"div",
			{
				ref: (node) => {
					regionRef.current = node;
					regionNode = node;
					if (node) {
						Object.defineProperty(node, "clientHeight", {
							configurable: true,
							value: VIEW_H,
						});
						Object.defineProperty(node, "clientTop", {
							configurable: true,
							value: 0,
						});
					}
				},
				"data-test-region": "1",
			},
			h(
				"div",
				{ ref: entriesRef, "data-test-area": "1" },
				state.pieces.map((piece) => {
					if (piece.kind === "spacer") {
						return h("div", {
							key: `spacer-${piece.start}`,
							style: { height: piece.height },
						});
					}
					const item = entries[piece.index];
					return h(
						"div",
						{
							key: item.key,
							"data-lo-entry-key": item.key,
							"data-lo-entry-signature": item.signature,
						},
						h(
							Disclosure,
							{ summary: `Tool ${piece.index}` },
							h("div", { "data-body": item.key }, `Body ${piece.index}`),
						),
					);
				}),
			),
		);
	}

	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	try {
		await act(async () => {
			root.render(h(WindowHarness));
		});
		assert.equal(
			latestState.enabled,
			true,
			`50-slot transcript is windowed (reason=${latestState.reason}, total=${latestState.prefix.at(-1)})`,
		);
		assert.equal(latestState.reason, "windowed");
		assert.ok(container.querySelector('[data-lo-entry-key="tool-0"]'));
		assert.ok(container.querySelector('[data-lo-entry-key="tool-1"]'));
		assert.equal(
			container.querySelector('[data-lo-entry-key="tool-48"]'),
			null,
			"far-off untouched row is unmounted",
		);

		// Open uncontrolled Disclosure in tool-0.
		const trigger0 = container.querySelector(
			'[data-lo-entry-key="tool-0"] button[data-lo-uncontrolled-disclosure]',
		);
		assert.ok(trigger0, "uncontrolled disclosure trigger carries marker attr");
		assert.equal(trigger0.getAttribute("data-lo-uncontrolled-disclosure"), "");
		await act(async () => {
			trigger0.click();
		});
		assert.equal(trigger0.getAttribute("aria-expanded"), "true");
		assert.equal(
			trigger0.getAttribute("data-lo-uncontrolled-disclosure"),
			"toggled",
		);

		// Scroll far past overscan (top = 4000..4400).
		scrollTop = 4000;
		await act(async () => {
			regionNode.dispatchEvent(new Event("scroll"));
			await sleep(20);
		});
		assert.equal(
			latestState.reason,
			"windowed",
			"leasing one toggled disclosure stays windowed (no densePins)",
		);
		const kept0 = container.querySelector('[data-lo-entry-key="tool-0"]');
		assert.ok(kept0, "toggled uncontrolled disclosure stays leased/mounted");
		assert.equal(
			kept0
				.querySelector("button[data-lo-uncontrolled-disclosure]")
				?.getAttribute("aria-expanded"),
			"true",
		);
		assert.equal(
			container.querySelector('[data-lo-entry-key="tool-1"]'),
			null,
			"untouched closed disclosure unmounts past overscan",
		);

		// Closing tool-0 back to default releases its lease so it unmounts.
		await act(async () => {
			kept0.querySelector("button[data-lo-uncontrolled-disclosure]")?.click();
		});
		assert.equal(
			container.querySelector('[data-lo-entry-key="tool-0"]'),
			null,
			"closing disclosure back to default state releases its lease",
		);
	} finally {
		jsdomWindow.HTMLElement.prototype.getBoundingClientRect = origRect;
		await act(async () => {
			root.unmount();
		});
		container.remove();
	}
});
