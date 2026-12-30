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
const ANY_RE = /.*/;
const I18N_MESSAGES_RE = /\/i18n\/messages(\.ts)?$/;
const SPEAK_CONTROL_RE = /speak-control/;
const USE_CREDENTIALS_RE = /use-credentials/;
const USE_VOICE_STATUS_RE = /use-voice-status/;
const STUB_CREDS_RE = /stub-creds/;
const STUB_VOICE_RE = /stub-voice/;

const dom = new JSDOM("<!doctype html><body></body>", {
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

installGlobal("window", jsdomWindow);
installGlobal("document", jsdomWindow.document);
installGlobal("HTMLElement", jsdomWindow.HTMLElement);
installGlobal("SVGElement", jsdomWindow.SVGElement);
installGlobal("Node", jsdomWindow.Node);
installGlobal("Element", jsdomWindow.Element);
installGlobal("Event", jsdomWindow.Event);
installGlobal("CustomEvent", jsdomWindow.CustomEvent);
installGlobal("MouseEvent", jsdomWindow.MouseEvent);
installGlobal("KeyboardEvent", jsdomWindow.KeyboardEvent);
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
installGlobal(
	"ResizeObserver",
	class {
		observe() {}
		unobserve() {}
		disconnect() {}
	},
);
installGlobal("IS_REACT_ACT_ENVIRONMENT", true);

const React = await import("react");
const { act, createElement: h, memo, useRef } = React;
const { createRoot } = await import("react-dom/client");

const BUNDLE_DIR = join(
	ROOT,
	"node_modules",
	".cache",
	`chat-scroll-hotpaths-${process.pid}`,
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

const REACT_EXTERNALS = [
	"react",
	"react-dom",
	"react-dom/client",
	"react/jsx-runtime",
	"react/jsx-dev-runtime",
	"@tanstack/react-query",
];

async function bundleModule(contents, { plugins = [] } = {}) {
	const result = await build({
		stdin: { contents, resolveDir: ROOT },
		alias: {
			"@features": `${ROOT}/src/renderer/src/features`,
			"@shared": `${ROOT}/src/renderer/src/shared`,
		},
		bundle: true,
		format: "esm",
		platform: "node",
		tsconfig: "tsconfig.app.json",
		external: REACT_EXTERNALS,
		banner: {
			js: 'import { createRequire as __cReq } from "node:module"; const require = __cReq(import.meta.url);',
		},
		write: false,
		plugins: [emptyCssPlugin, lightweightI18nPlugin, ...plugins],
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

test("useScrollToBottomController isolates tail-boundary flips from host re-renders", async () => {
	const { useScrollToBottomController, useScrollToBottomSnapshot } =
		await bundleModule(
			`export {
				useScrollToBottomController,
				useScrollToBottomSnapshot,
			} from "./src/renderer/src/shared/hooks/use-scroll-to-bottom";`,
		);

	const frames = new Map();
	let nextFrameId = 0;
	const origRaf = globalThis.requestAnimationFrame;
	const origCancelRaf = globalThis.cancelAnimationFrame;
	const origWinRaf = jsdomWindow.requestAnimationFrame;
	const origWinCancelRaf = jsdomWindow.cancelAnimationFrame;
	const raf = (cb) => {
		const id = ++nextFrameId;
		frames.set(id, cb);
		return id;
	};
	const cancelRaf = (id) => {
		frames.delete(id);
	};
	globalThis.requestAnimationFrame = raf;
	globalThis.cancelAnimationFrame = cancelRaf;
	jsdomWindow.requestAnimationFrame = raf;
	jsdomWindow.cancelAnimationFrame = cancelRaf;

	const flushFrames = async () => {
		await act(async () => {
			for (const [id, cb] of [...frames]) {
				frames.delete(id);
				cb(performance.now());
			}
		});
	};

	let hostRenders = 0;
	let buttonRenders = 0;
	let latestSnapshot = null;
	let scrollerNode = null;

	const ChildButton = memo(function ChildButton({ store }) {
		buttonRenders += 1;
		latestSnapshot = useScrollToBottomSnapshot(store);
		return h("button", {
			type: "button",
			"data-far": String(latestSnapshot.isFarFromBottom),
			"data-activity": String(latestSnapshot.hasNewActivity),
		});
	});

	function Host({ activity }) {
		hostRenders += 1;
		const ref = useRef(null);
		const { store } = useScrollToBottomController(ref, {
			contentKey: "conv-1",
			activity,
		});
		return h(
			"div",
			null,
			h("div", {
				ref: (el) => {
					ref.current = el;
					scrollerNode = el;
				},
			}),
			h(ChildButton, { store }),
		);
	}

	const host = document.createElement("div");
	document.body.appendChild(host);
	const root = createRoot(host);
	try {
		await act(async () => {
			root.render(
				h(Host, { activity: { count: 1, lastId: "m1", tailLen: 5 } }),
			);
		});
		Object.defineProperty(scrollerNode, "scrollHeight", {
			configurable: true,
			value: 1000,
		});
		Object.defineProperty(scrollerNode, "clientHeight", {
			configurable: true,
			value: 400,
		});
		let currentTop = 600; // at tail (range = 600)
		Object.defineProperty(scrollerNode, "scrollTop", {
			configurable: true,
			get: () => currentTop,
			set: (v) => {
				currentTop = v;
			},
		});
		await flushFrames();
		assert.equal(latestSnapshot.isFarFromBottom, false);
		const settledHostRenders = hostRenders;
		const settledButtonRenders = buttonRenders;

		// Scroll up past the 24px tail boundary -> only ChildButton should re-render.
		currentTop = 500;
		scrollerNode.dispatchEvent(new Event("scroll"));
		await flushFrames();
		assert.equal(latestSnapshot.isFarFromBottom, true);
		assert.equal(
			hostRenders,
			settledHostRenders,
			"host must not re-render on crossing tail boundary upward",
		);
		assert.equal(buttonRenders, settledButtonRenders + 1);

		// Scroll back to tail -> only ChildButton re-renders.
		currentTop = 600;
		scrollerNode.dispatchEvent(new Event("scroll"));
		await flushFrames();
		assert.equal(latestSnapshot.isFarFromBottom, false);
		assert.equal(
			hostRenders,
			settledHostRenders,
			"host must not re-render on returning to tail",
		);
		assert.equal(buttonRenders, settledButtonRenders + 2);
	} finally {
		await act(async () => root.unmount());
		host.remove();
		globalThis.requestAnimationFrame = origRaf;
		globalThis.cancelAnimationFrame = origCancelRaf;
		jsdomWindow.requestAnimationFrame = origWinRaf;
		jsdomWindow.cancelAnimationFrame = origWinCancelRaf;
	}
});

test("useTranscriptDomWindow hysteresis deadband avoids per-slot-boundary re-renders during real overscan scroll", async () => {
	const { useTranscriptDomWindow } = await bundleModule(
		`export { useTranscriptDomWindow } from "./src/renderer/src/features/chat/canonical/use-transcript-dom-window";`,
	);

	const frames = new Map();
	let nextFrameId = 0;
	const origRaf = globalThis.requestAnimationFrame;
	const origCancelRaf = globalThis.cancelAnimationFrame;
	const origRect = jsdomWindow.HTMLElement.prototype.getBoundingClientRect;
	const raf = (cb) => {
		const id = ++nextFrameId;
		frames.set(id, cb);
		return id;
	};
	const cancelRaf = (id) => {
		frames.delete(id);
	};
	globalThis.requestAnimationFrame = raf;
	globalThis.cancelAnimationFrame = cancelRaf;
	jsdomWindow.requestAnimationFrame = raf;
	jsdomWindow.cancelAnimationFrame = cancelRaf;

	const SLOT_H = 60;
	const COUNT = 80;
	const VIEW_H = 600;
	const TOTAL_H = COUNT * SLOT_H;
	let scrollTop = 2400;

	const entries = Array.from({ length: COUNT }, (_, i) => ({
		key: `e${i}`,
		recordIds: [`r${i}`],
		signature: "s1",
		estimate: SLOT_H,
		gapPx: 0,
	}));

	jsdomWindow.HTMLElement.prototype.getBoundingClientRect = function () {
		if (this.dataset?.testRegion === "1") {
			return {
				top: 0,
				bottom: VIEW_H,
				left: 0,
				right: 700,
				width: 700,
				height: VIEW_H,
				x: 0,
				y: 0,
			};
		}
		if (this.dataset?.testArea === "1") {
			return {
				top: -scrollTop,
				bottom: TOTAL_H - scrollTop,
				left: 0,
				right: 700,
				width: 700,
				height: TOTAL_H,
				x: 0,
				y: -scrollTop,
			};
		}
		if (this.dataset?.loEntryKey) {
			const idx = Number(this.dataset.loEntryKey.slice(1));
			const top = idx * SLOT_H - scrollTop;
			return {
				top,
				bottom: top + SLOT_H,
				left: 0,
				right: 700,
				width: 700,
				height: SLOT_H,
				x: 0,
				y: top,
			};
		}
		return origRect.call(this);
	};

	let renders = 0;
	let layoutEvents = 0;
	let regionNode = null;
	let latest = null;
	const layout = {
		begin() {},
		commit: () => true,
		following: () => false,
		heldId: () => null,
		cancel() {},
		retainNavigation: () => () => {},
	};

	function Harness() {
		renders += 1;
		const regionRef = useRef(null);
		const entriesRef = useRef(null);
		const win = useTranscriptDomWindow({
			entries,
			regionRef,
			entriesRef,
			layout,
			sessionKey: "hyst-1",
			requested: true,
			modelReady: true,
		});
		latest = win;
		return h(
			"div",
			{
				ref: (el) => {
					regionRef.current = el;
					regionNode = el;
					if (el) {
						Object.defineProperty(el, "clientHeight", {
							configurable: true,
							value: VIEW_H,
						});
						Object.defineProperty(el, "clientTop", {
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
				win.pieces.map((p) =>
					p.kind === "entry"
						? h("div", {
								key: entries[p.index].key,
								"data-lo-entry-key": entries[p.index].key,
								"data-lo-entry-signature": entries[p.index].signature,
							})
						: h("div", {
								key: `spacer-${p.start}`,
								style: { height: p.height },
							}),
				),
			),
		);
	}

	const host = document.createElement("div");
	document.body.appendChild(host);
	const root = createRoot(host);
	const scrollTo = async (y) => {
		scrollTop = y;
		regionNode.dispatchEvent(new Event("scroll"));
		await act(async () => {
			for (const [id, cb] of [...frames]) {
				frames.delete(id);
				cb(performance.now());
			}
		});
	};
	try {
		await act(async () => {
			root.render(h(Harness));
		});
		assert.equal(latest.enabled, true);
		regionNode.addEventListener("lo:transcript-layout", () => {
			layoutEvents += 1;
		});
		const baselineRenders = renders;
		// Mounted slice covers [2400 - 600, 3000 + 600] = [1800, 3600] (e30..e59).
		// With recutMargin = floor(600 * 0.35) = 210, scrolling across multiple
		// 60px slot boundaries down to 2040 keeps [2040 - 210, 2640 + 210] = [1830, 2850]
		// strictly inside [1800, 3600] -> zero React re-renders!
		for (const y of [2340, 2280, 2220, 2160, 2100, 2040]) {
			await scrollTo(y);
		}
		assert.equal(
			renders,
			baselineRenders,
			"scrolling across 6 slot boundaries inside hysteresis deadband causes 0 re-renders",
		);
		assert.equal(
			layoutEvents,
			0,
			"no lo:transcript-layout events fired inside deadband",
		);

		// Crossing the deadband (1980 - 210 = 1770 < 1800) triggers exactly 1 recut.
		await scrollTo(1980);
		assert.ok(
			renders > baselineRenders,
			"crossing hysteresis deadband recuts the mounted slice",
		);
		assert.ok(
			regionNode.querySelector('[data-lo-entry-key="e23"]'),
			"fresh overscan above the viewport is mounted after recut",
		);
	} finally {
		await act(async () => root.unmount());
		host.remove();
		globalThis.requestAnimationFrame = origRaf;
		globalThis.cancelAnimationFrame = origCancelRaf;
		jsdomWindow.requestAnimationFrame = origRaf;
		jsdomWindow.cancelAnimationFrame = origCancelRaf;
		jsdomWindow.HTMLElement.prototype.getBoundingClientRect = origRect;
	}
});

test("TextSelectionControls bails out on empty selections and attaches passive rAF scroll listener only while selected", async () => {
	const { TextSelectionControls } = await bundleModule(
		`export { TextSelectionControls } from "./src/renderer/src/shared/components/common/text-selection-controls";`,
		{
			plugins: [
				{
					name: "stub-selection-deps",
					setup(api) {
						api.onResolve({ filter: SPEAK_CONTROL_RE }, () => ({
							path: "stub-speak-control",
							namespace: "stub-sel",
						}));
						api.onLoad({ filter: ANY_RE, namespace: "stub-sel" }, () => ({
							contents: `export const SpeakButton = () => null;
export const useSpeakBinding = () => null;
export const useSpeakControl = () => ({ label: "", tooltip: "", isPlaying: false, isLoading: false, disabled: false, active: false, reason: null, press: () => {} });`,
							loader: "js",
						}));
					},
				},
			],
		},
	);

	const frames = new Map();
	let nextFrameId = 0;
	const origRaf = globalThis.requestAnimationFrame;
	const origCancelRaf = globalThis.cancelAnimationFrame;
	const raf = (cb) => {
		const id = ++nextFrameId;
		frames.set(id, cb);
		return id;
	};
	const cancelRaf = (id) => {
		frames.delete(id);
	};
	globalThis.requestAnimationFrame = raf;
	globalThis.cancelAnimationFrame = cancelRaf;
	jsdomWindow.requestAnimationFrame = raf;
	jsdomWindow.cancelAnimationFrame = cancelRaf;

	let activeScrollListeners = 0;
	let lastScrollOptions = null;
	const scroller = document.createElement("div");
	const origAdd = scroller.addEventListener.bind(scroller);
	const origRemove = scroller.removeEventListener.bind(scroller);
	scroller.addEventListener = (type, listener, options) => {
		if (type === "scroll") {
			activeScrollListeners += 1;
			lastScrollOptions = options;
		}
		return origAdd(type, listener, options);
	};
	scroller.removeEventListener = (type, listener, options) => {
		if (type === "scroll") activeScrollListeners -= 1;
		return origRemove(type, listener, options);
	};

	const target = document.createElement("div");
	target.innerHTML =
		'<p>Visit <a href="https://example.com">Example</a> now</p>';
	scroller.appendChild(target);
	document.body.appendChild(scroller);

	const origGetSelection = jsdomWindow.getSelection;
	let mockSel = null;
	jsdomWindow.getSelection = () => mockSel;

	const host = document.createElement("div");
	document.body.appendChild(host);
	const root = createRoot(host);
	const targetRef = { current: target };
	const scrollerRef = { current: scroller };
	let renderCount = 0;
	const origCreateElement = React.createElement;
	// Track renders via Profiler.
	const onRender = () => {
		renderCount += 1;
	};

	try {
		await act(async () => {
			root.render(
				h(
					React.Profiler,
					{ id: "sel", onRender },
					h(TextSelectionControls, {
						targetRef,
						scrollableContainerRef: scrollerRef,
						showCopy: true,
					}),
				),
			);
		});
		const afterMountRenders = renderCount;
		assert.equal(
			activeScrollListeners,
			0,
			"no scroll listener attached while selection is empty",
		);

		// Empty keyup / mouseup / selectionchange events must not re-render.
		await act(async () => {
			document.dispatchEvent(new KeyboardEvent("keyup", { key: "a" }));
			document.dispatchEvent(new MouseEvent("mouseup"));
			document.dispatchEvent(new Event("selectionchange"));
		});
		assert.equal(
			renderCount,
			afterMountRenders,
			"empty selection events bail out without re-rendering",
		);

		// Create an active selection and verify passive+capture scroll listener + memoized cloneContents.
		let cloneCalls = 0;
		let rectTop = 100;
		const anchorNode = target.querySelector("a").firstChild;
		const fakeRange = {
			startContainer: anchorNode,
			getBoundingClientRect: () => ({
				top: rectTop,
				bottom: rectTop + 16,
				left: 20,
				right: 100,
				width: 80,
				height: 16,
			}),
			cloneContents: () => {
				cloneCalls += 1;
				const frag = document.createDocumentFragment();
				const a = document.createElement("a");
				a.href = "https://example.com";
				a.textContent = "Example";
				frag.appendChild(a);
				return frag;
			},
		};
		mockSel = {
			rangeCount: 1,
			isCollapsed: false,
			anchorNode,
			getRangeAt: () => fakeRange,
			toString: () => "Example",
		};
		await act(async () => {
			document.dispatchEvent(new Event("selectionchange"));
		});
		assert.equal(
			activeScrollListeners,
			1,
			"scroll listener attaches once selection is active",
		);
		assert.deepEqual(lastScrollOptions, { capture: true, passive: true });
		const clonesAfterSelect = cloneCalls;

		// Dispatch 5 scroll events in one frame -> coalesced into 1 rAF update and 0 extra cloneContents calls!
		rectTop = 80;
		for (let i = 0; i < 5; i += 1) {
			scroller.dispatchEvent(new Event("scroll"));
		}
		assert.equal(frames.size, 1, "multiple scroll events coalesce to 1 rAF");
		await act(async () => {
			for (const [id, cb] of [...frames]) {
				frames.delete(id);
				cb(performance.now());
			}
		});
		assert.equal(
			cloneCalls,
			clonesAfterSelect,
			"rect-only scroll update does not re-call range.cloneContents()",
		);

		// Clearing the selection detaches the scroll listener.
		mockSel = null;
		await act(async () => {
			document.dispatchEvent(new Event("selectionchange"));
		});
		assert.equal(
			activeScrollListeners,
			0,
			"scroll listener detaches when selection clears",
		);
	} finally {
		void origCreateElement;
		await act(async () => root.unmount());
		host.remove();
		scroller.remove();
		jsdomWindow.getSelection = origGetSelection;
		globalThis.requestAnimationFrame = origRaf;
		globalThis.cancelAnimationFrame = origCancelRaf;
		jsdomWindow.requestAnimationFrame = origRaf;
		jsdomWindow.cancelAnimationFrame = origCancelRaf;
	}
});

test("SpeechGateScope hoists speech binding lookup and QuoteToolkit stays unsubscribed at rest", async () => {
	const mod = await bundleModule(
		`export { SpeechGateScope, useSpeakBinding } from "./src/renderer/src/shared/components/common/speak-control";
export { QuoteToolkit } from "./src/renderer/src/features/chat/canonical/quote-toolkit";
export { useCanonicalSessionsStore } from "./src/renderer/src/shared/store/canonical-sessions-store";
export { useSpeechStore } from "./src/renderer/src/shared/store/speech-store";`,
		{
			plugins: [
				{
					name: "stub-speech-probe",
					setup(api) {
						api.onResolve({ filter: USE_CREDENTIALS_RE }, () => ({
							path: "stub-creds",
							namespace: "stub-sp",
						}));
						api.onResolve({ filter: USE_VOICE_STATUS_RE }, () => ({
							path: "stub-voice",
							namespace: "stub-sp",
						}));
						api.onLoad({ filter: STUB_CREDS_RE, namespace: "stub-sp" }, () => ({
							contents: `const PROBE = { canUseRadientSpeech: true, speechBlock: null };
export const useRadientCredentialProbe = () => PROBE;`,
							loader: "js",
						}));
						api.onLoad({ filter: STUB_VOICE_RE, namespace: "stub-sp" }, () => ({
							contents: `export const useElevenLabsSpeakReady = () => false;
export const useElevenLabsSpeakPinned = () => false;`,
							loader: "js",
						}));
					},
				},
			],
		},
	);

	const {
		SpeechGateScope,
		useSpeakBinding,
		QuoteToolkit,
		useCanonicalSessionsStore,
		useSpeechStore,
	} = mod;

	let findCalls = 0;
	const makeSessions = (agent) => {
		const list = [{ session_id: "conv-1", binding: { agent, team: null } }];
		const origFind = list.find.bind(list);
		list.find = (...args) => {
			findCalls += 1;
			return origFind(...args);
		};
		return list;
	};
	useCanonicalSessionsStore.setState({ sessions: makeSessions("aida") });

	const observed = [];
	const RowConsumer = memo(function RowConsumer({ idx }) {
		const binding = useSpeakBinding("conv-1");
		observed[idx] = binding;
		return h("span", null, binding ?? "");
	});

	let quoteRenders = 0;
	const turnRef = { current: document.createElement("div") };

	const host = document.createElement("div");
	document.body.appendChild(host);
	const root = createRoot(host);
	const renderTree = (count) =>
		h(
			SpeechGateScope,
			{ conversationId: "conv-1" },
			Array.from({ length: count }, (_, idx) =>
				h(RowConsumer, { key: idx, idx }),
			),
			h(
				React.Profiler,
				{
					id: "qt",
					onRender: () => {
						quoteRenders += 1;
					},
				},
				h(QuoteToolkit, { conversationId: "conv-1", turnRef }),
			),
		);

	try {
		// Measure scan count for 1 consumer vs 20 consumers inside SpeechGateScope:
		// hoisting makes the sessions.find count O(1) instead of scaling 20x.
		await act(async () => {
			root.render(renderTree(1));
		});
		findCalls = 0;
		await act(async () => {
			useCanonicalSessionsStore.setState({ sessions: makeSessions("scout") });
		});
		const scansForOne = findCalls;
		assert.ok(scansForOne > 0 && scansForOne <= 4);

		observed.length = 0;
		await act(async () => {
			root.render(renderTree(20));
		});
		assert.equal(observed.length, 20);
		assert.ok(observed.every((v) => v === "scout"));

		findCalls = 0;
		await act(async () => {
			useCanonicalSessionsStore.setState({ sessions: makeSessions("coder") });
		});
		assert.equal(
			findCalls,
			scansForOne,
			"20 rows inside SpeechGateScope perform the exact same O(1) scan count as 1 row",
		);
		assert.ok(observed.every((v) => v === "coder"));

		// Idle QuoteToolkit is NOT subscribed to useSpeechStore.
		const quoteRendersBeforeSpeech = quoteRenders;
		await act(async () => {
			useSpeechStore.setState({ playingKey: "msg:other" });
		});
		assert.equal(
			quoteRenders,
			quoteRendersBeforeSpeech,
			"idle QuoteToolkit does not re-render on speech store updates",
		);
	} finally {
		await act(async () => root.unmount());
		host.remove();
	}
});

test("startSlotTall excludes the synthetic send floor from the tall test (form 1; round 1 D2/L5)", async () => {
	const { startSlotTall } = await bundleModule(
		`export { startSlotTall } from "./src/renderer/src/features/chat/canonical/use-scroll-paging";`,
	);
	// jsdom has no layout: the boxes are the measured geometry designer D2
	// recorded on the fixed build (scrollHeight 730 vs clientHeight 711 with the
	// floor at calc(75% + 186.734px) while the rows end inside one screen).
	const rect = (top, bottom) => ({
		top,
		bottom,
		left: 0,
		right: 0,
		width: 0,
		height: bottom - top,
		x: 0,
		y: top,
		toJSON: () => ({}),
	});
	const content = document.createElement("div");
	content.setAttribute("data-lo-transcript-content", "");
	content.style.minHeight = "calc(75% + 186.734px)";
	const row = document.createElement("div");
	content.appendChild(row);
	content.getBoundingClientRect = () => rect(0, 720);
	row.getBoundingClientRect = () => rect(0, 390);
	const el = {
		scrollHeight: 730,
		clientHeight: 711,
		querySelector: (selector) =>
			selector === "[data-lo-transcript-content]" ? content : null,
	};
	const slot = { offsetHeight: 0 };
	assert.equal(
		startSlotTall(el, slot, { top: 186.734 }),
		false,
		"an overflow the synthetic send floor created is not 'tall'",
	);
	assert.equal(
		startSlotTall(el, slot, null),
		true,
		"without a floor the same overflow un-hides the slot as before",
	);
	row.getBoundingClientRect = () => rect(0, 2000);
	assert.equal(
		startSlotTall(el, slot, { top: 186.734 }),
		true,
		"rows that really pass one screen are tall even with the floor",
	);
	content.style.minHeight = "";
	assert.equal(
		startSlotTall(el, slot, { top: 186.734 }),
		true,
		"a column without a min-height is judged by the plain test",
	);
});
