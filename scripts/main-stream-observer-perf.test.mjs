import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { build } from "esbuild";

const ROOT = resolve(import.meta.dirname, "..");
const CACHE = join(ROOT, "node_modules", ".cache", "main-stream-observer-perf");
const ELECTRON_FILTER_RE = /^electron$/;
const ALL_FILES_RE = /.*/;

const shownNotifications = [];

const bundle = await build({
	stdin: {
		contents: `
export {
	DesktopNotifier,
	FAST_SNAPSHOT_PARSE_BYTES,
	detectSnapshotFrameEnvelope,
	extractSnapshotFrontendFast,
} from "./src/main/desktop-notifier";
`,
		resolveDir: ROOT,
	},
	bundle: true,
	format: "esm",
	platform: "node",
	plugins: [
		{
			name: "stub-electron",
			setup(buildApi) {
				buildApi.onResolve({ filter: ELECTRON_FILTER_RE }, () => ({
					path: "electron",
					namespace: "stub-electron",
				}));
				buildApi.onLoad(
					{ filter: ALL_FILES_RE, namespace: "stub-electron" },
					() => ({
						contents: `
export class Notification {
	static isSupported() { return true; }
	constructor(opts) { this.opts = opts; this._handlers = new Map(); }
	on(event, fn) { this._handlers.set(event, fn); }
	once(event, fn) { this._handlers.set(event, fn); }
	show() { globalThis.__testNotifications?.push(this.opts); }
}
export const app = { isPackaged: false, getName: () => "Local Operator" };
export const BrowserWindow = class {};
`,
						loader: "js",
					}),
				);
			},
		},
	],
	write: false,
});

mkdirSync(CACHE, { recursive: true });
const bundlePath = join(CACHE, "desktop-notifier.mjs");
writeFileSync(bundlePath, bundle.outputFiles[0].text);

const {
	DesktopNotifier,
	FAST_SNAPSHOT_PARSE_BYTES,
	detectSnapshotFrameEnvelope,
	extractSnapshotFrontendFast,
} = await import(new URL(`file://${bundlePath}`).href);

function makeLargeSnapshotJson({
	pendingGate = null,
	historyFirst = false,
	frontendPaddingChars = 0,
	epoch = "ep-42",
} = {}) {
	const fillerEntry = {
		id: "e1",
		ts: 1700000000,
		type: "message",
		payload: {
			role: "tool",
			tool_call_id: "c1",
			tool_name: "bash",
			content: [{ type: "text", text: "x".repeat(128 * 1024) }],
		},
	};
	const frontend = {
		epoch,
		sequence: 10,
		snapshot: {
			pending_gate: pendingGate,
			...(frontendPaddingChars > 0
				? { padding: "p".repeat(frontendPaddingChars) }
				: {}),
		},
	};
	const history = {
		entries: [fillerEntry],
		has_more: false,
		cursor_missing: false,
	};
	const payload = historyFirst
		? { history, frontend, cold: false }
		: { frontend, history, cold: false };
	const raw = JSON.stringify({
		session_id: "abcdef012345",
		epoch,
		seq: 10,
		type: "snapshot",
		payload,
	});
	assert.ok(
		raw.length > FAST_SNAPSHOT_PARSE_BYTES,
		`fixture (${raw.length} B) must exceed ${FAST_SNAPSHOT_PARSE_BYTES} B threshold`,
	);
	return raw;
}

function makeNotifier({ windowRaise = "focus" } = {}) {
	return new DesktopNotifier(
		() => null,
		async () => ({ status: 200, body: {} }),
		windowRaise,
	);
}

test("observeRaw skips JSON.parse completely when !shouldObserve() while still identifying snapshots", () => {
	const notifier = makeNotifier({ windowRaise: "never" });
	assert.equal(notifier.shouldObserve(), false);
	const rawSnapshot = makeLargeSnapshotJson({ pendingGate: null });
	const rawHeartbeat = JSON.stringify({ type: "heartbeat" });

	const originalParse = JSON.parse;
	let parseCalls = 0;
	JSON.parse = (...args) => {
		parseCalls += 1;
		return originalParse(...args);
	};
	try {
		assert.equal(notifier.observeRaw("abcdef012345", rawSnapshot), true);
		assert.equal(notifier.observeRaw("abcdef012345", rawHeartbeat), undefined);
		assert.equal(
			parseCalls,
			0,
			"zero JSON.parse calls when notifications are inactive",
		);
	} finally {
		JSON.parse = originalParse;
	}
});

test("observeRaw avoids parsing history.entries on >32 KiB snapshots with pending_gate: null", () => {
	const notifier = makeNotifier({ windowRaise: "focus" });
	assert.equal(notifier.shouldObserve(), true);
	const rawSnapshot = makeLargeSnapshotJson({
		pendingGate: null,
		epoch: "ep-fast-99",
	});

	const originalParse = JSON.parse;
	const parsedSizes = [];
	JSON.parse = (text, ...rest) => {
		parsedSizes.push(String(text).length);
		return originalParse(text, ...rest);
	};
	try {
		assert.equal(notifier.observeRaw("abcdef012345", rawSnapshot), true);
		assert.equal(parsedSizes.length, 1, "parses only the tiny frontend slice");
		assert.ok(
			parsedSizes[0] < 4096,
			`parsed only ${parsedSizes[0]} B instead of ${rawSnapshot.length} B full snapshot`,
		);
	} finally {
		JSON.parse = originalParse;
	}
});

test("observeRaw extracts frontend cleanly even when history precedes frontend", () => {
	const rawSnapshot = makeLargeSnapshotJson({
		pendingGate: null,
		historyFirst: true,
		epoch: "ep-tail-frontend",
	});
	assert.equal(detectSnapshotFrameEnvelope(rawSnapshot), true);
	const fast = extractSnapshotFrontendFast(rawSnapshot);
	assert.deepEqual(fast, {
		epoch: "ep-tail-frontend",
		hasPendingGate: false,
	});
});

test("observeRaw falls back to full JSON.parse and notifies when pending_gate is non-null", () => {
	shownNotifications.length = 0;
	globalThis.__testNotifications = shownNotifications;
	const notifier = makeNotifier({ windowRaise: "focus" });
	const gate = {
		request_id: "req-1",
		kind: "approval",
		title: "Run shell command",
		detail: "rm -rf build",
		options: [{ label: "Approve" }, { label: "Deny" }],
		secret: false,
		question_index: 0,
		question_total: 1,
	};
	const rawSnapshot = makeLargeSnapshotJson({
		pendingGate: gate,
		epoch: "ep-gate-1",
	});

	const originalParse = JSON.parse;
	const parsedSizes = [];
	JSON.parse = (text, ...rest) => {
		parsedSizes.push(String(text).length);
		return originalParse(text, ...rest);
	};
	try {
		assert.equal(notifier.observeRaw("abcdef012345", rawSnapshot), true);
		assert.ok(
			parsedSizes.includes(rawSnapshot.length),
			"falls back to full JSON.parse when pending_gate is non-null",
		);
		assert.equal(
			shownNotifications.length,
			1,
			"fires desktop notification for pending approval gate",
		);
	} finally {
		JSON.parse = originalParse;
		globalThis.__testNotifications = undefined;
	}
});

test("observeRaw falls back safely when frontend exceeds fast-scan cap", () => {
	shownNotifications.length = 0;
	globalThis.__testNotifications = shownNotifications;
	const notifier = makeNotifier({ windowRaise: "focus" });
	const gate = {
		request_id: "req-huge-frontend",
		kind: "ask",
		title: "Confirm deployment",
		detail: "Deploy now?",
		options: [{ label: "Yes" }],
		secret: false,
		question_index: 0,
		question_total: 1,
	};
	const rawSnapshot = makeLargeSnapshotJson({
		pendingGate: gate,
		frontendPaddingChars: 70 * 1024,
		epoch: "ep-huge-fe",
	});
	assert.equal(
		extractSnapshotFrontendFast(rawSnapshot),
		null,
		"fast extractor declines oversized frontend cleanly",
	);
	try {
		assert.equal(notifier.observeRaw("abcdef012345", rawSnapshot), true);
		assert.equal(
			shownNotifications.length,
			1,
			"fallback full JSON.parse still fires gate notification",
		);
	} finally {
		globalThis.__testNotifications = undefined;
	}
});

test("R1-11: nested 'frontend' inside pending_gate.arguments or history never shadows top-level payload.frontend", () => {
	shownNotifications.length = 0;
	globalThis.__testNotifications = shownNotifications;
	const notifier = makeNotifier({ windowRaise: "focus" });
	const gate = {
		request_id: "req-nested-fe",
		kind: "approval",
		title: "Apply config",
		detail: "Update frontend payload",
		arguments: {
			// Adversarial nested `"frontend"` object that previously shadowed the
			// real top-level `payload.frontend` via `lastIndexOf('"frontend"')`.
			frontend: {
				epoch: "spoof-epoch",
				snapshot: { pending_gate: null },
			},
		},
		options: [{ label: "Approve" }],
		secret: false,
		question_index: 0,
		question_total: 1,
	};
	const rawSnapshot = makeLargeSnapshotJson({
		pendingGate: gate,
		historyFirst: true,
		epoch: "ep-real-gate",
	});
	assert.equal(detectSnapshotFrameEnvelope(rawSnapshot), true);
	const fast = extractSnapshotFrontendFast(rawSnapshot);
	assert.deepEqual(fast, {
		epoch: "ep-real-gate",
		hasPendingGate: true,
	});
	try {
		assert.equal(notifier.observeRaw("abcdef012345", rawSnapshot), true);
		assert.equal(
			shownNotifications.length,
			1,
			"real pending_gate notification fires even when arguments contain nested frontend",
		);
	} finally {
		globalThis.__testNotifications = undefined;
	}
});

test("R1-11: detectSnapshotFrameEnvelope ignores nested 'type':'snapshot' inside non-snapshot payloads and handles tail type", () => {
	const nonSnapshotWithNestedText = JSON.stringify({
		session_id: "abcdef012345",
		meta: { note: '{"type":"snapshot"}' },
		payload: { type: "snapshot", text: '"type":"snapshot"' },
		type: "event",
	});
	assert.equal(
		detectSnapshotFrameEnvelope(nonSnapshotWithNestedText),
		false,
		"non-snapshot frame with nested 'type':'snapshot' must not match snapshot envelope",
	);

	const tailTypedSnapshot = JSON.stringify({
		session_id: "abcdef012345",
		payload: {
			history: {
				entries: [
					{
						id: "e1",
						ts: 1700000000,
						type: "message",
						payload: {
							role: "assistant",
							content: [
								{ type: "text", text: 'escaped \\"type\\":\\"event\\"' },
							],
						},
					},
				],
				has_more: false,
				cursor_missing: false,
			},
			frontend: { epoch: "ep-tail-type", snapshot: { pending_gate: null } },
		},
		type: "snapshot",
	});
	assert.equal(detectSnapshotFrameEnvelope(tailTypedSnapshot), true);
	assert.deepEqual(extractSnapshotFrontendFast(tailTypedSnapshot), {
		epoch: "ep-tail-type",
		hasPendingGate: false,
	});
});
