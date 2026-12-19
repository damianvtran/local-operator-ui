#!/usr/bin/env node
/**
 * TEAM BRIDGE THREAD COMPOSER PERFORMANCE BENCH & INVARIANT PIN.
 *
 * Exercises the real `TeamBridgeThreadPaneView` (40 replies + root), real
 * `MentionField` / `MentionHighlightOverlay` / `useMentionDraftStore`, real
 * `TeamBridgeRecordingStrip` / `AudioRecordingWaveform`, and real
 * `TeamBridgeScheduleDialog` in jsdom.
 *
 * Asserts host-independent structural invariants (zero list/row/markdown
 * re-renders during typing/dictation/dialog toggles, 1 commit per keystroke,
 * zero plain-text localStorage writes, zero per-keystroke overlay metric/observer
 * churn, zero per-frame waveform layout/style reads under ResizeObserver
 * delivery, plus D3 mid-take resize and D7 mid-take theme swap fidelity) and
 * prints a structured `PERF_BENCH_REPORT <json>` line to stderr.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import Module from "node:module";
import { performance } from "node:perf_hooks";
import { after, test } from "node:test";

const req = Module.createRequire(`${process.cwd()}/package.json`);
const { build } = req("esbuild");
const { JSDOM } = req("jsdom");

const dom = new JSDOM("<!doctype html><div id='root'></div>", {
	url: "http://localhost/",
	pretendToBeVisual: true,
	storageQuota: 200_000_000,
});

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

installGlobal("window", dom.window);
dom.window.electron = {
	ipcRenderer: {
		on: () => () => {},
		removeListener: () => {},
		send: () => {},
		invoke: async () => ({}),
	},
};
dom.window.api = { desktop: {} };
installGlobal("document", dom.window.document);
for (const name of [
	"HTMLElement",
	"Element",
	"Node",
	"NodeFilter",
	"DocumentFragment",
	"CustomEvent",
	"HTMLInputElement",
	"HTMLButtonElement",
	"HTMLTextAreaElement",
	"MouseEvent",
	"KeyboardEvent",
	"FocusEvent",
	"FileReader",
	"Blob",
	"Event",
	"DOMRect",
]) {
	if (dom.window[name]) installGlobal(name, dom.window[name]);
}

let tracing = false;
const counts = {
	paneCommits: 0,
	paneActualMs: 0,
	paneBody: 0,
	composer: 0,
	elapsedReadout: 0,
	list: 0,
	row: 0,
	md: 0,
	scheduleDlg: 0,
	overlaySync: 0,
	setItemCalls: 0,
	setItemBytes: 0,
	stringifyCalls: 0,
	gcsCalls: 0,
	bcrCalls: 0,
	moCalls: 0,
	dtfCalls: 0,
};
globalThis.__tbThreadPerf = { active: () => tracing, counts };

function resetCounts() {
	for (const key of Object.keys(counts)) counts[key] = 0;
}

const realStringify = JSON.stringify;
JSON.stringify = function countedStringify(...args) {
	const out = realStringify.apply(this, args);
	if (tracing) counts.stringifyCalls += 1;
	return out;
};

const realStorage = dom.window.localStorage;
const countedStorage = {
	get length() {
		return realStorage.length;
	},
	key: (index) => realStorage.key(index),
	getItem: (key) => realStorage.getItem(key),
	setItem: (key, value) => {
		if (tracing) {
			counts.setItemCalls += 1;
			counts.setItemBytes += String(value).length;
		}
		return realStorage.setItem(key, value);
	},
	removeItem: (key) => realStorage.removeItem(key),
	clear: () => realStorage.clear(),
};
installGlobal("localStorage", countedStorage);
Object.defineProperty(dom.window, "localStorage", {
	configurable: true,
	value: countedStorage,
});

let canvasThemeColor = "rgb(14, 165, 233)";
const realGCS = dom.window.getComputedStyle.bind(dom.window);
const wrappedGCS = (el, pseudo) => {
	if (tracing) counts.gcsCalls += 1;
	const style = realGCS(el, pseudo);
	if (el?.tagName === "CANVAS") {
		return new Proxy(style, {
			get(target, prop, receiver) {
				if (prop === "color") return canvasThemeColor;
				const value = Reflect.get(target, prop, receiver);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
	}
	return style;
};
installGlobal("getComputedStyle", wrappedGCS);
dom.window.getComputedStyle = wrappedGCS;

let canvasBox = { width: 220, height: 24 };
const realBCR = dom.window.Element.prototype.getBoundingClientRect;
dom.window.Element.prototype.getBoundingClientRect = function countedBCR() {
	if (tracing) counts.bcrCalls += 1;
	if (this.tagName === "CANVAS") {
		return {
			left: 0,
			top: 0,
			right: canvasBox.width,
			bottom: canvasBox.height,
			width: canvasBox.width,
			height: canvasBox.height,
			x: 0,
			y: 0,
			toJSON() {},
		};
	}
	return realBCR.call(this);
};

const RealMO = dom.window.MutationObserver;
class CountedMO extends RealMO {
	constructor(callback) {
		if (tracing) counts.moCalls += 1;
		super(callback);
	}
}
installGlobal("MutationObserver", CountedMO);
dom.window.MutationObserver = CountedMO;

const RealDTF = Intl.DateTimeFormat;
Intl.DateTimeFormat = new Proxy(RealDTF, {
	construct(target, args, newTarget) {
		if (tracing) counts.dtfCalls += 1;
		return Reflect.construct(target, args, newTarget);
	},
	apply(target, thisArg, args) {
		if (tracing) counts.dtfCalls += 1;
		return Reflect.apply(target, thisArg, args);
	},
});

// Real-style ResizeObserver, in Chromium/Electron's ORDER: the initial
// observation is never delivered inside observe(); it arrives in the next
// rendering update, AFTER that frame's requestAnimationFrame callbacks (HTML
// "update the rendering": rAF callbacks, then layout, then resize observations).
// `pumpFrame` reproduces that order, so the waveform's first paint and first
// frame genuinely run before any entry exists and the bound below is proven
// rather than stub-guaranteed. Manual resize delivery is exposed for the D3
// check. Only the canvas gets an initial entry: the stub's scope is the
// waveform, and other observers keep their no-op behaviour.
const activeResizeObservers = new Set();
const pendingResizeDeliveries = [];
class RealStyleResizeObserver {
	constructor(callback) {
		this.callback = callback;
		this.targets = new Set();
	}
	observe(node) {
		this.targets.add(node);
		activeResizeObservers.add(this);
		if (node?.tagName === "CANVAS") {
			pendingResizeDeliveries.push(() => {
				if (!this.targets.has(node)) return;
				this.callback([
					{
						target: node,
						contentRect: {
							width: canvasBox.width,
							height: canvasBox.height,
						},
					},
				]);
			});
		}
	}
	unobserve(node) {
		this.targets.delete(node);
	}
	disconnect() {
		this.targets.clear();
		activeResizeObservers.delete(this);
	}
}
function triggerCanvasResize(width, height) {
	canvasBox = { width, height };
	const canvas = document.querySelector("canvas");
	for (const observer of activeResizeObservers) {
		if (canvas && observer.targets.has(canvas)) {
			observer.callback([{ target: canvas, contentRect: { width, height } }]);
		}
	}
}
installGlobal("ResizeObserver", RealStyleResizeObserver);

/*
 * AN INJECTED CLOCK FOR THE RECORDING PHASE, so the elapsed-readout count is
 * exact rather than a function of how fast the host sleeps: `performance.now()`
 * reads a virtual time, and `window.setInterval` (what the readout schedules on)
 * fires only when the test advances that time. Handles start far above jsdom's
 * own so a late `clearInterval` can never cancel an unrelated real timer.
 */
function installVirtualClock() {
	const savedSet = dom.window.setInterval;
	const savedClear = dom.window.clearInterval;
	let now = performance.now();
	let seq = 1_000_000;
	const intervals = new Map();
	Object.defineProperty(performance, "now", {
		configurable: true,
		writable: true,
		value: () => now,
	});
	dom.window.setInterval = (fn, ms = 0, ...args) => {
		seq += 1;
		const period = Math.max(1, Number(ms) || 0);
		intervals.set(seq, { fn, period, due: now + period, args });
		return seq;
	};
	dom.window.clearInterval = (id) => {
		if (intervals.has(id)) intervals.delete(id);
		else savedClear.call(dom.window, id);
	};
	return {
		advance(ms) {
			const target = now + ms;
			for (;;) {
				let next = null;
				for (const timer of intervals.values())
					if (timer.due <= target && (!next || timer.due < next.due))
						next = timer;
				if (!next) break;
				now = next.due;
				next.due += next.period;
				next.fn(...next.args);
			}
			now = target;
		},
		activeIntervals: () => intervals.size,
		restoreNow() {
			Reflect.deleteProperty(performance, "now");
		},
		restoreTimers() {
			dom.window.setInterval = savedSet;
			dom.window.clearInterval = savedClear;
		},
	};
}
installGlobal(
	"IntersectionObserver",
	class {
		observe() {}
		unobserve() {}
		disconnect() {}
	},
);
dom.window.matchMedia = () => ({
	matches: false,
	addEventListener() {},
	removeEventListener() {},
	addListener() {},
	removeListener() {},
});
dom.window.AudioContext = class {
	state = "running";
	createAnalyser() {
		return {
			fftSize: 1024,
			getFloatTimeDomainData(arr) {
				for (let i = 0; i < arr.length; i += 1) {
					arr[i] = Math.sin(i * 0.1) * 0.3;
				}
			},
			getByteTimeDomainData(arr) {
				for (let i = 0; i < arr.length; i += 1) {
					arr[i] = 128 + Math.round(Math.sin(i * 0.1) * 40);
				}
			},
		};
	}
	createMediaStreamSource() {
		return { connect() {} };
	}
	async close() {
		this.state = "closed";
	}
};
installGlobal("AudioContext", dom.window.AudioContext);

let lastStrokeStyles = [];
dom.window.HTMLCanvasElement.prototype.getContext = () => ({
	clearRect() {},
	scale() {},
	beginPath() {},
	moveTo() {},
	lineTo() {},
	stroke() {},
	fillRect() {},
	set lineCap(_) {},
	set lineWidth(_) {},
	set strokeStyle(value) {
		lastStrokeStyles.push(value);
	},
});

const rafQueue = [];
let rafSeq = 1;
installGlobal("requestAnimationFrame", (cb) => {
	const id = rafSeq++;
	rafQueue.push({ id, cb, cancelled: false });
	return id;
});
installGlobal("cancelAnimationFrame", (id) => {
	const item = rafQueue.find((entry) => entry.id === id);
	if (item) item.cancelled = true;
});
class FileShim {
	constructor(_parts, name, options = {}) {
		this.name = name;
		this.type = options.type ?? "";
		this.size = 16;
	}
	async arrayBuffer() {
		return new ArrayBuffer(0);
	}
}
installGlobal("File", FileShim);
installGlobal("CSS", { escape: (value) => String(value) });
installGlobal("IS_REACT_ACT_ENVIRONMENT", true);

const React = req("react");
const { Profiler, act } = React;
const { createRoot } = req("react-dom/client");

const MESSAGE_LIST_RE = /team-bridge-message-list\.tsx$/;
const MARKDOWN_RE = /team-bridge-markdown\.tsx$/;
const SCHEDULED_RE = /team-bridge-scheduled\.tsx$/;
const THREAD_PANE_RE = /team-bridge-thread-pane\.tsx$/;
const DICTATION_CONTROLS_RE = /team-bridge-dictation-controls\.tsx$/;
const ELAPSED_READOUT_FN_RE =
	/(function RecordingElapsedReadout\([^)]*\)\s*\{)/;
const OVERLAY_RE = /mention-highlight-overlay\.tsx$/;

const bundle = await build({
	stdin: {
		contents: `
export { TeamBridgeThreadPaneView } from "./src/renderer/src/features/team-bridge/team-bridge-thread-pane";
export { MentionSourceContext } from "./src/renderer/src/features/team-bridge/mentions/mention-context";
export { useMentionDraftStore } from "./src/renderer/src/features/team-bridge/mentions/mention-draft-store";
export { installDictationFixture } from "./src/renderer/src/features/team-bridge/team-bridge-dictation.fixtures";
export { QueryClient, QueryClientProvider } from "@tanstack/react-query";
export { setLocale } from "./src/i18n";
`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	write: false,
	format: "cjs",
	jsx: "automatic",
	tsconfig: "tsconfig.web.json",
	platform: "node",
	external: ["@tanstack/react-query", "react", "react-dom"],
	define: { "import.meta.env": "__viteEnv" },
	banner: { js: "const __viteEnv = {};" },
	loader: {
		".css": "empty",
		".png": "dataurl",
		".svg": "dataurl",
		".woff2": "empty",
	},
	plugins: [
		{
			name: "thread-perf-counters",
			setup(pluginBuild) {
				pluginBuild.onLoad({ filter: MESSAGE_LIST_RE }, (args) => {
					let src = readFileSync(args.path, "utf8");
					src = src.replace(
						"const locale = useI18nLocale();",
						"if (globalThis.__tbThreadPerf?.active()) globalThis.__tbThreadPerf.counts.list++; const locale = useI18nLocale();",
					);
					src = src.replace(
						"const MessageRowView: FC<MessageRowProps> = ({",
						"const MessageRowView: FC<MessageRowProps> = (props) => { if (globalThis.__tbThreadPerf?.active()) globalThis.__tbThreadPerf.counts.row++; return MessageRowViewInner(props); }; const MessageRowViewInner: FC<MessageRowProps> = ({",
					);
					return { contents: src, loader: "tsx" };
				});
				pluginBuild.onLoad({ filter: MARKDOWN_RE }, (args) => {
					let src = readFileSync(args.path, "utf8");
					src = src.replace(
						"const plugins = useMemo(",
						"if (globalThis.__tbThreadPerf?.active()) globalThis.__tbThreadPerf.counts.md++; const plugins = useMemo(",
					);
					return { contents: src, loader: "tsx" };
				});
				pluginBuild.onLoad({ filter: SCHEDULED_RE }, (args) => {
					let src = readFileSync(args.path, "utf8");
					src = src.replace(
						"const locale = useI18nLocale();\n\tconst id = useId();",
						"if (globalThis.__tbThreadPerf?.active()) globalThis.__tbThreadPerf.counts.scheduleDlg++; const locale = useI18nLocale();\n\tconst id = useId();",
					);
					return { contents: src, loader: "tsx" };
				});
				pluginBuild.onLoad({ filter: THREAD_PANE_RE }, (args) => {
					let src = readFileSync(args.path, "utf8");
					src = src.replace(
						"const [paging, setPaging] = useState(false);",
						"if (globalThis.__tbThreadPerf?.active()) globalThis.__tbThreadPerf.counts.paneBody++; const [paging, setPaging] = useState(false);",
					);
					src = src.replace(
						"const [draft, setDraft] = useState(",
						"if (globalThis.__tbThreadPerf?.active()) globalThis.__tbThreadPerf.counts.composer++; const [draft, setDraft] = useState(",
					);
					return { contents: src, loader: "tsx" };
				});
				pluginBuild.onLoad({ filter: DICTATION_CONTROLS_RE }, (args) => {
					const src = readFileSync(args.path, "utf8");
					const instrumented = src.replace(
						ELAPSED_READOUT_FN_RE,
						"$1 if (globalThis.__tbThreadPerf?.active()) globalThis.__tbThreadPerf.counts.elapsedReadout++;",
					);
					if (instrumented === src) {
						throw new Error(
							"team-bridge-thread-perf: failed to instrument RecordingElapsedReadout",
						);
					}
					return { contents: instrumented, loader: "tsx" };
				});
				pluginBuild.onLoad({ filter: OVERLAY_RE }, (args) => {
					let src = readFileSync(args.path, "utf8");
					src = src.replace(
						"copyTextMetrics(field, node);",
						"if (globalThis.__tbThreadPerf?.active()) globalThis.__tbThreadPerf.counts.overlaySync++; copyTextMetrics(field, node);",
					);
					return { contents: src, loader: "tsx" };
				});
			},
		},
	],
});

const mod = new Module("team-bridge-thread-perf");
mod.paths = Module._nodeModulePaths(process.cwd());
mod._compile(bundle.outputFiles[0].text, "team-bridge-thread-perf.cjs");
const {
	TeamBridgeThreadPaneView,
	MentionSourceContext,
	useMentionDraftStore,
	installDictationFixture,
	QueryClient,
	QueryClientProvider,
	setLocale,
} = mod.exports;

setLocale("en");
const fixture = installDictationFixture();

after(() => {
	JSON.stringify = realStringify;
	Intl.DateTimeFormat = RealDTF;
	fixture.dispose?.();
	dom.window.close();
	for (const [key, descriptor] of savedGlobals.entries()) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else Reflect.deleteProperty(globalThis, key);
	}
});

const setNativeValue = Object.getOwnPropertyDescriptor(
	dom.window.HTMLTextAreaElement.prototype,
	"value",
).set;

function reactType(el, next) {
	el.focus();
	const prev = el.value;
	setNativeValue.call(el, next);
	const tracker = el._valueTracker;
	if (tracker) tracker.setValue(prev);
	el.selectionStart = next.length;
	el.selectionEnd = next.length;
	el.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
}

function stats(arr) {
	const sorted = [...arr].sort((a, b) => a - b);
	return {
		mean: +(arr.reduce((a, b) => a + b, 0) / arr.length).toFixed(2),
		p50: +sorted[Math.floor(sorted.length * 0.5)].toFixed(2),
		p95:
			+sorted[
				Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))
			].toFixed(2),
		max: +sorted[sorted.length - 1].toFixed(2),
	};
}

test("Team Bridge thread composer isolates typing, mention pills, dictation, waveform, and schedule dialog", async () => {
	// Seed 25 sibling drafts to model realistic localStorage serialization cost.
	for (let i = 0; i < 25; i += 1) {
		useMentionDraftStore
			.getState()
			.write(
				JSON.stringify([
					"mention-draft-v2",
					"acct-self",
					"tenant-1",
					`bridge:conv-${i}`,
				]),
				`Hey @Ada Lovelace please check item ${i}`,
				[
					{
						start: 4,
						end: 17,
						kind: "person",
						accountId: "acct-ada",
						label: "Ada Lovelace",
						notify: true,
					},
				],
			);
	}

	const now = Date.now();
	const makeMsg = (index, rootId = "root-1") => ({
		id: index === 0 ? rootId : `reply-${index}`,
		seq: index + 1,
		conversation_id: "conv-1",
		tenant_id: "tenant-1",
		thread_root_id: index === 0 ? null : rootId,
		sender: {
			kind: index % 3 === 0 ? "agent" : "human",
			account_id: index % 2 === 0 ? "acct-ada" : "acct-ben",
			endpoint_id: index % 3 === 0 ? "ep-1" : undefined,
			display_name: index % 2 === 0 ? "Ada Lovelace" : "Ben Tran",
		},
		body: `Reply #${index}: Checked **deploy status** and \`k8s/agent-server\` logs. See https://example.com/run/${index} and @Ada Lovelace.`,
		created_at: new Date(now - (50 - index) * 180_000).toISOString(),
		reply_count: index === 0 ? 40 : 0,
		reactions:
			index % 4 === 0
				? [{ emoji: "👍", count: 1, me: true, sample_labels: ["Ada Lovelace"] }]
				: [],
	});
	const rootMsg = makeMsg(0);
	const replies = Array.from({ length: 40 }, (_, i) => makeMsg(i + 1));
	const mentionSource = {
		conversationId: "conv-1",
		draftOwner: { accountId: "acct-self", tenantId: "tenant-1" },
		candidates: [
			{
				kind: "human",
				accountId: "acct-ada",
				label: "Ada Lovelace",
				detail: "ada@example.com",
				member: true,
				bridgeOff: false,
			},
			{
				kind: "human",
				accountId: "acct-ben",
				label: "Ben Tran",
				detail: "ben@example.com",
				member: true,
				bridgeOff: false,
			},
		],
		conversationKind: "channel",
		sendMentions: true,
		self: { accountId: "acct-self", label: "Damian" },
	};

	const qc = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const root = createRoot(document.getElementById("root"));
	try {
		await act(async () => {
			root.render(
				React.createElement(
					QueryClientProvider,
					{ client: qc },
					React.createElement(
						MentionSourceContext.Provider,
						{ value: mentionSource },
						React.createElement(
							Profiler,
							{
								id: "thread-pane",
								onRender: (_id, _phase, actualDuration) => {
									if (tracing) {
										counts.paneCommits += 1;
										counts.paneActualMs += actualDuration;
									}
								},
							},
							React.createElement(TeamBridgeThreadPaneView, {
								root: rootMsg,
								replies,
								state: "ready",
								labelFor: (sender) => sender.display_name || "Member",
								onClose: () => {},
								onRetry: () => {},
								onSend: async () => {},
								onSchedule: async () => {},
								recordingProbe: {
									canUseRadientSpeech: true,
									speechBlock: "could-not-check",
								},
								tenantId: "tenant-1",
								conversationId: "conv-1",
								accountId: "acct-self",
								reactionContext: {
									accountId: "acct-self",
									tenantId: "tenant-1",
								},
							}),
						),
					),
				),
			);
		});

		const textarea = document.querySelector("textarea");
		assert.ok(textarea, "thread reply textarea must mount");

		// Warmup
		await act(async () => {
			reactType(textarea, "a");
		});
		await act(async () => {
			reactType(textarea, "");
		});

		// B1: Plain typing (20 keystrokes)
		resetCounts();
		const b1Times = [];
		let plainText = "";
		const phrase = "Checking render lag ";
		tracing = true;
		for (const ch of phrase) {
			plainText += ch;
			const t0 = performance.now();
			await act(async () => {
				reactType(textarea, plainText);
			});
			b1Times.push(performance.now() - t0);
		}
		tracing = false;
		const b1 = {
			keystrokes: phrase.length,
			msPerKeystroke: stats(b1Times),
			commitsPerKeystroke: +(counts.paneCommits / phrase.length).toFixed(2),
			paneCommits: counts.paneCommits,
			paneBodyRenders: counts.paneBody,
			composerRenders: counts.composer,
			listRenders: counts.list,
			rowRenders: counts.row,
			mdRenders: counts.md,
			scheduleDlgRenders: counts.scheduleDlg,
			setItemCalls: counts.setItemCalls,
			setItemBytes: counts.setItemBytes,
			dtfCalls: counts.dtfCalls,
		};

		assert.equal(b1.paneBodyRenders, 0, "B1: pane body must not re-render");
		assert.equal(b1.listRenders, 0, "B1: message lists must not re-render");
		assert.equal(b1.rowRenders, 0, "B1: message rows must not re-render");
		assert.equal(b1.mdRenders, 0, "B1: markdown must not re-parse");
		assert.equal(
			b1.scheduleDlgRenders,
			0,
			"B1: closed schedule dialog must not render",
		);
		assert.equal(b1.dtfCalls, 0, "B1: no Intl.DateTimeFormat while closed");
		assert.equal(
			b1.setItemCalls,
			0,
			"B1: plain text must not write mention localStorage",
		);
		assert.equal(
			b1.commitsPerKeystroke,
			1,
			"B1: plain typing must take exactly 1 commit per keystroke",
		);

		// B2: Mention-pill active typing (15 keystrokes after picking @Ada Lovelace)
		await act(async () => {
			reactType(textarea, "@Ada");
		});
		await act(async () => {
			textarea.setSelectionRange(4, 4);
			textarea.dispatchEvent(new dom.window.Event("select", { bubbles: true }));
		});
		const option = document.querySelector('[role="option"]');
		assert.ok(option, "B2: mention popover option must open for @Ada");
		await act(async () => {
			option.click();
		});
		const overlayMounted = Boolean(
			document.querySelector("[data-mention-overlay]"),
		);
		assert.equal(
			overlayMounted,
			true,
			"B2: mention highlight overlay must mount after pick",
		);

		resetCounts();
		const b2Times = [];
		let mentionText = textarea.value;
		const suffix = "shipping this!!";
		tracing = true;
		for (const ch of suffix) {
			mentionText += ch;
			const t0 = performance.now();
			await act(async () => {
				reactType(textarea, mentionText);
			});
			b2Times.push(performance.now() - t0);
		}
		tracing = false;
		const b2 = {
			overlayMounted,
			draftSample: textarea.value,
			keystrokes: suffix.length,
			msPerKeystroke: stats(b2Times),
			paneCommits: counts.paneCommits,
			paneBodyRenders: counts.paneBody,
			listRenders: counts.list,
			rowRenders: counts.row,
			mdRenders: counts.md,
			overlaySyncs: counts.overlaySync,
			gcsCalls: counts.gcsCalls,
			moCreations: counts.moCalls,
			setItemCalls: counts.setItemCalls,
			setItemBytes: counts.setItemBytes,
		};

		assert.equal(b2.paneBodyRenders, 0, "B2: pane body must not re-render");
		assert.equal(b2.listRenders, 0, "B2: message lists must not re-render");
		assert.equal(b2.rowRenders, 0, "B2: message rows must not re-render");
		assert.equal(b2.mdRenders, 0, "B2: markdown must not re-parse");
		assert.equal(
			b2.overlaySyncs,
			0,
			"B2: MentionHighlightOverlay must not re-sync metrics per keystroke",
		);
		assert.equal(
			b2.gcsCalls,
			0,
			"B2: MentionHighlightOverlay must not call getComputedStyle per keystroke",
		);
		assert.equal(
			b2.moCreations,
			0,
			"B2: MentionHighlightOverlay must not recreate MutationObserver per keystroke",
		);
		assert.equal(
			b2.paneCommits,
			suffix.length,
			"B2: post-pill typing must stay 1 commit per keystroke",
		);
		assert.equal(
			b2.setItemCalls,
			suffix.length,
			"B2: mention sidecar must deduplicate to 1 localStorage write per keystroke",
		);

		// B3: Live dictation recording (2.2s elapsed ticks; verify 1 Hz isolated readout)
		const micBtn =
			document.querySelector('button[aria-label*="recording" i]') ||
			Array.from(document.querySelectorAll("button")).find((button) =>
				button.querySelector("svg.lucide-mic"),
			);
		assert.ok(micBtn, "B3: microphone button must render");

		// Measure mount + 60 RAF frames on the waveform canvas too.
		const clock = installVirtualClock();
		resetCounts();
		tracing = true;
		await act(async () => {
			micBtn.click();
		});
		// Settle the take's async start (permission, recorder, meter session)
		// with bounded macrotask turns, never a wall-clock sleep.
		for (
			let turn = 0;
			turn < 50 &&
			!(
				document.querySelector("[data-dictation-elapsed]") &&
				rafQueue.length > 0
			);
			turn += 1
		) {
			await act(async () => {
				await new Promise((resolve) => setImmediate(resolve));
			});
		}
		const mountGcs = counts.gcsCalls;
		const mountBcr = counts.bcrCalls;
		tracing = false;

		const elapsedNode = document.querySelector("[data-dictation-elapsed]");
		assert.ok(elapsedNode, "B3: recording elapsed readout must mount");
		assert.ok(rafQueue.length > 0, "B3: waveform draw loop must start");
		assert.equal(elapsedNode.textContent, "0:00");

		// 11 x 200 ms of VIRTUAL time: whole seconds turn over at 1000 and 2000.
		resetCounts();
		tracing = true;
		const recWallStart = Date.now();
		for (let step = 0; step < 11; step += 1) {
			await act(async () => {
				clock.advance(200);
			});
		}
		const recWallMs = Date.now() - recWallStart;
		tracing = false;
		clock.restoreNow();
		const elapsedAfter = elapsedNode.textContent;
		const b3 = {
			isRec: Boolean(elapsedNode),
			elapsedText: elapsedAfter,
			virtualMs: 2200,
			wallMs: recWallMs,
			paneCommits: counts.paneCommits,
			paneActualMs: +counts.paneActualMs.toFixed(2),
			paneBodyRenders: counts.paneBody,
			composerRenders: counts.composer,
			elapsedReadoutRenders: counts.elapsedReadout,
			listRenders: counts.list,
			rowRenders: counts.row,
			mdRenders: counts.md,
			scheduleDlgRenders: counts.scheduleDlg,
			dtfCalls: counts.dtfCalls,
		};

		assert.equal(
			elapsedAfter,
			"0:02",
			"B3: elapsed readout must read 0:02 after 2.2 s of recording",
		);
		assert.equal(b3.paneBodyRenders, 0, "B3: pane body must not re-render");
		assert.equal(b3.composerRenders, 0, "B3: composer must not re-render");
		assert.equal(b3.listRenders, 0, "B3: message lists must not re-render");
		assert.equal(b3.rowRenders, 0, "B3: message rows must not re-render");
		assert.equal(b3.mdRenders, 0, "B3: markdown must not re-parse");
		assert.equal(
			b3.scheduleDlgRenders,
			0,
			"B3: closed schedule dialog must not render",
		);
		assert.equal(b3.dtfCalls, 0, "B3: no Intl.DateTimeFormat during recording");
		assert.equal(
			b3.elapsedReadoutRenders,
			2,
			"B3: the leaf readout commits once per whole second (1 Hz), not per 200 ms poll",
		);

		// B4: 60 RAF frames of AudioRecordingWaveform under real-style ResizeObserver.
		// One rendering update: this frame's rAF callbacks, then any resize
		// observations queued since the last update (Chromium's order).
		const pumpFrame = (time) => {
			for (const item of rafQueue.splice(0)) if (!item.cancelled) item.cb(time);
			for (const deliver of pendingResizeDeliveries.splice(0)) deliver();
		};
		assert.equal(
			pendingResizeDeliveries.length,
			1,
			"B4: the canvas observation is still pending before the first frame",
		);
		resetCounts();
		tracing = true;
		const wfStart = performance.now();
		let frameTime = 1000;
		frameTime += 16.67;
		pumpFrame(frameTime);
		const firstFrameBcr = counts.bcrCalls;
		const firstFrameGcs = counts.gcsCalls;
		resetCounts();
		for (let frame = 1; frame < 60; frame += 1) {
			frameTime += 16.67;
			pumpFrame(frameTime);
		}
		const wfMs = performance.now() - wfStart;
		tracing = false;
		const b4 = {
			frames: 60,
			totalMs: +wfMs.toFixed(2),
			mountBcr,
			mountGcs,
			firstFrameBcr,
			firstFrameGcs,
			steadyFramesBcr: counts.bcrCalls,
			steadyFramesGcs: counts.gcsCalls,
		};

		// Before the first observation the waveform reads its box directly: at
		// mount (the effect's initial read and the take's first paint, both in the
		// same task, before any entry can exist) and for the one frame that
		// precedes delivery. Bounded, and never again once an entry has arrived.
		assert.ok(
			b4.mountBcr <= 2,
			`B4: mount reads the canvas rect at most twice (initial read + first paint), got ${b4.mountBcr}`,
		);
		assert.ok(
			b4.firstFrameBcr <= 1,
			`B4: the frame before the first observation reads the rect at most once, got ${b4.firstFrameBcr}`,
		);
		assert.equal(
			b4.steadyFramesBcr,
			0,
			"B4: after the first observation no frame calls getBoundingClientRect",
		);
		assert.ok(
			b4.mountGcs <= 1,
			`B4: theme color is read once at mount, got ${b4.mountGcs}`,
		);
		assert.equal(
			b4.firstFrameGcs + b4.steadyFramesGcs,
			0,
			"B4: no frame calls getComputedStyle",
		);

		// Verify D3 mid-take resize via ResizeObserver updates bitmap with 0 BCR calls
		resetCounts();
		tracing = true;
		triggerCanvasResize(160, 24);
		frameTime += 100;
		pumpFrame(frameTime);
		tracing = false;
		const canvas = document.querySelector("canvas");
		assert.equal(
			canvas.width,
			160,
			"B4/D3: ResizeObserver delivery must resize waveform bitmap",
		);
		assert.equal(
			counts.bcrCalls,
			0,
			"B4/D3: ResizeObserver resize must not call getBoundingClientRect",
		);

		// Verify D7 mid-take theme swap refreshes accent color immediately via MutationObserver
		resetCounts();
		lastStrokeStyles = [];
		canvasThemeColor = "rgb(255, 0, 128)";
		tracing = true;
		document.documentElement.setAttribute("data-theme", "solar");
		await Promise.resolve();
		frameTime += 100;
		pumpFrame(frameTime);
		tracing = false;
		assert.ok(
			lastStrokeStyles.some((style) => String(style).includes("255, 0, 128")),
			"B4/D7: mid-take theme swap must repaint bars in new theme accent",
		);
		assert.equal(
			counts.gcsCalls,
			1,
			"B4/D7: theme swap refreshes computed color once",
		);

		// Cancel recording cleanly before B5
		const cancelBtn = document.querySelector('button[aria-label*="Cancel" i]');
		assert.ok(cancelBtn, "cancel recording button must render");
		await act(async () => {
			cancelBtn.click();
		});
		assert.equal(
			clock.activeIntervals(),
			0,
			"the elapsed readout clears its interval when the take ends",
		);
		clock.restoreTimers();

		// B5: Open & close Schedule send dialog
		if (!textarea.value.trim()) {
			await act(async () => {
				reactType(textarea, "Scheduled reply");
			});
		}
		const clockBtn = document.querySelector('button[aria-label*="Schedule" i]');
		assert.ok(clockBtn, "B5: schedule clock button must render");
		resetCounts();
		tracing = true;
		const openStart = performance.now();
		await act(async () => {
			clockBtn.click();
		});
		const openMs = performance.now() - openStart;
		const dialogOpen = Boolean(document.querySelector('[role="dialog"]'));
		const closeStart = performance.now();
		await act(async () => {
			document.dispatchEvent(
				new dom.window.KeyboardEvent("keydown", {
					key: "Escape",
					bubbles: true,
				}),
			);
		});
		const closeMs = performance.now() - closeStart;
		tracing = false;
		const b5 = {
			dialogOpen,
			focusRestoredToClock: document.activeElement === clockBtn,
			openMs: +openMs.toFixed(2),
			closeMs: +closeMs.toFixed(2),
			paneCommits: counts.paneCommits,
			paneBodyRenders: counts.paneBody,
			listRenders: counts.list,
			rowRenders: counts.row,
			mdRenders: counts.md,
			dtfCalls: counts.dtfCalls,
		};

		assert.equal(b5.dialogOpen, true, "B5: schedule dialog must open");
		assert.equal(
			b5.focusRestoredToClock,
			true,
			"B5: closing schedule dialog must restore focus to opener clock",
		);
		assert.equal(
			b5.paneBodyRenders,
			0,
			"B5: schedule toggle must not re-render pane body",
		);
		assert.equal(
			b5.listRenders,
			0,
			"B5: schedule toggle must not re-render message lists",
		);
		assert.equal(
			b5.rowRenders,
			0,
			"B5: schedule toggle must not re-render message rows",
		);
		assert.equal(
			b5.mdRenders,
			0,
			"B5: schedule toggle must not re-parse markdown",
		);
		assert.equal(
			b5.dtfCalls,
			1,
			"B5: timezone Intl.DateTimeFormat runs once on open",
		);

		process.stderr.write(
			`PERF_BENCH_REPORT ${JSON.stringify({ b1, b2, b3, b4, b5 })}\n`,
		);
	} finally {
		await act(async () => {
			root.unmount();
		});
	}
});
