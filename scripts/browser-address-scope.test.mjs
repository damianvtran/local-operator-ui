import assert from "node:assert/strict";
import { unlink, writeFile } from "node:fs/promises";
import { after, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { act } from "react";

/*
 * THE ADDRESS BAR ON AN EMPTY SCOPE (operator report, 2026-12-17): a Browser can
 * show a disabled, ghosted address field over another conversation's page.
 *
 * TWO DEFECTS ARE PINNED HERE, both through the shipped components mounted
 * under jsdom:
 *
 * 1. GHOST TEXT. The bar paints the URL as a DOM overlay span and hides the
 *    input's own text with `text-transparent`. The shared Input's
 *    `disabled:text-ink-disabled` outranks that the moment the field is
 *    disabled, so grey input text paints under the overlay. The overlay path
 *    must keep the input transparent whether or not the field is disabled.
 *
 * 2. OUT-OF-SCOPE LEAK. The single native page view follows the GLOBAL active
 *    tab, which can belong to another conversation (a hand-over moves a tab's
 *    session). A conversation-scoped surface whose in-scope `tabs` have no
 *    active tab used to leave the other conversation's view painting, and hand
 *    the bar that other tab's id and URL. The surface must suppress its own
 *    view (as it does for the start page, WITHOUT reading as an overlay that
 *    shows the paused note) and disable an empty bar.
 *
 * WHAT THIS IS NOT: proof of native paint. jsdom has no WebContentsView; the
 * native half belongs to the built-app run. The wire contract
 * (`setViewVisible`) and the DOM state are what this reads.
 */

const dom = new JSDOM(
	'<!doctype html><html><body><div id="root"></div></body></html>',
	{ pretendToBeVisual: true, url: "http://localhost/" },
);
globalThis.window = dom.window;
globalThis.document = dom.window.document;
const memory = new Map();
globalThis.localStorage = {
	getItem: (key) => (memory.has(key) ? memory.get(key) : null),
	setItem: (key, value) => void memory.set(key, String(value)),
	removeItem: (key) => void memory.delete(key),
	clear: () => memory.clear(),
	key: (index) => [...memory.keys()][index] ?? null,
	get length() {
		return memory.size;
	},
};
for (const key of Object.getOwnPropertyNames(dom.window)) {
	if (key in globalThis) continue;
	try {
		globalThis[key] = dom.window[key];
	} catch {
		// Accessors jsdom defines on the window take no new value.
	}
}
globalThis.ResizeObserver = class {
	observe() {}
	unobserve() {}
	disconnect() {}
};
globalThis.IntersectionObserver = class {
	observe() {}
	unobserve() {}
	disconnect() {}
};
dom.window.Element.prototype.scrollIntoView = () => {};
const nativeMatches = dom.window.Element.prototype.matches;
dom.window.Element.prototype.matches = function matches(selector) {
	if (String(selector).includes(":modal")) {
		throw new dom.window.DOMException(
			":modal is not supported here",
			"SyntaxError",
		);
	}
	return nativeMatches.call(this, selector);
};
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
after(() => {
	dom.window.close();
	globalThis.window = undefined;
	globalThis.document = undefined;
});

const ENTRY = `
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { BrowserSurface } from "./src/renderer/src/features/browser/components/browser-surface";
import { BrowserUrlBar } from "./src/renderer/src/features/browser/components/browser-url-bar";
import { browserOverlaySuppressing } from "./src/renderer/src/features/browser/model/self-suppression";
import { suppressedOverlayIdsSnapshot } from "./src/renderer/src/shared/browser-view-policy";
import { cn } from "./src/renderer/src/shared/lib/utils";
import { inputVariants } from "./src/renderer/src/shared/components/ui/input";
export { cn, inputVariants, browserOverlaySuppressing, suppressedOverlayIdsSnapshot, BrowserUrlBar };

/**
 * Mount the surface over a fake bridge that records the visibility wire and
 * every navigate call. The projection is whatever "state" holds when a push is
 * published.
 */
export function mountSurface(container, options = {}) {
	const state = options.state;
	const visibility = [];
	const navigated = [];
	let notify = () => {};
	const explicit = {
		state: async () => structuredClone(state),
		setViewVisible: async (visible, ownPage, ownStatePage) => {
			visibility.push([
				visible,
				ownPage === true,
				(ownStatePage ?? ownPage) === true,
			]);
		},
		onStateChanged: (callback) => {
			notify = callback;
			return () => {
				notify = () => {};
			};
		},
		onChord: () => () => {},
		onConsentChanged: () => () => {},
		onConsentAttention: () => () => {},
		navigate: async (url, tabId) => {
			navigated.push([url, tabId]);
		},
	};
	window.api = {
		browser: new Proxy(explicit, {
			get: (target, key) =>
				key in target ? target[key] : () => Promise.resolve(undefined),
		}),
	};
	const root = createRoot(container);
	root.render(
		createElement(BrowserSurface, {
			tabScope: options.tabScope ?? "all",
			requestScope: "all",
			hostSessionId: options.hostSessionId ?? null,
			surfaceTag: "browser-pane",
			dockSurfaceTag: "browser-pane-dock",
			onShowAllTabs: options.onShowAllTabs,
		}),
	);
	return {
		visibility: () => visibility,
		navigated: () => navigated,
		publish: (next) => {
			Object.assign(state, next);
			notify();
		},
		unmount: () => root.unmount(),
	};
}

/** Mount the address bar alone (used for the disabled rich-display styling). */
export function mountBar(container, props) {
	const root = createRoot(container);
	root.render(createElement(BrowserUrlBar, props));
	return { unmount: () => root.unmount() };
}
`;

const bundle = await build({
	stdin: {
		contents: ENTRY,
		resolveDir: process.cwd(),
		sourcefile: "out-of-scope.mjs",
	},
	bundle: true,
	format: "esm",
	platform: "node",
	packages: "external",
	jsx: "automatic",
	alias: {
		"@shared": `${process.cwd()}/src/renderer/src/shared`,
		"@features": `${process.cwd()}/src/renderer/src/features`,
		"@assets": `${process.cwd()}/src/renderer/src/assets`,
		"@mui/material/styles": "@mui/material/node/styles/index.js",
	},
	loader: { ".css": "empty", ".png": "empty" },
	write: false,
});
const bundlePath = new URL(
	`./_out-of-scope-${process.pid}.mjs`,
	import.meta.url,
);
let mod;
try {
	await writeFile(bundlePath, bundle.outputFiles[0].text);
	mod = await import(bundlePath.href);
} finally {
	await unlink(bundlePath).catch(() => {});
}

function freshContainer() {
	const host = document.createElement("div");
	document.body.appendChild(host);
	return host;
}

async function flush() {
	for (let i = 0; i < 6; i++) {
		await act(async () => {
			await new Promise((resolve) => setImmediate(resolve));
		});
	}
}

const tab = (overrides) => ({
	tabId: 1,
	title: "",
	url: "https://example.test/",
	owner: "user",
	sessionId: null,
	active: false,
	restored: false,
	handedOver: false,
	failed: false,
	loading: false,
	...overrides,
});

test("disabled rich-display keeps the input text transparent, and twMerge keeps the caller's override", async () => {
	// The class ordering contract: the shared Input carries
	// `disabled:text-ink-disabled`; the bar's own `disabled:text-transparent`
	// must survive twMerge and come AFTER it, or the disabled grey wins.
	const merged = mod.cn(
		mod.inputVariants({ inputSize: "sm" }),
		"h-full w-full rounded-full border-0 bg-transparent pr-8 pl-8 text-body-sm shadow-none focus-visible:outline-none! disabled:border-0 disabled:bg-transparent",
		"text-transparent caret-transparent selection:bg-transparent disabled:text-transparent",
	);
	assert.ok(
		merged.includes("disabled:text-transparent"),
		`the bar's disabled override survives the merge: ${merged}`,
	);
	assert.ok(
		!merged.includes("disabled:text-ink-disabled"),
		`and the shared Input's disabled ink is merged away: ${merged}`,
	);

	// The shipped component: a disabled bar showing a URL keeps the overlay AND
	// the transparent disabled text.
	const container = freshContainer();
	const handle = mod.mountBar(container, {
		tabId: 1,
		url: "https://example.test/account",
		pendingUrl: null,
		loading: false,
		canGoBack: false,
		canGoForward: false,
		disabled: true,
		onNavigate: () => {},
		onBack: () => {},
		onForward: () => {},
		onReload: () => {},
		onStop: () => {},
		overlayMode: "suspend",
		anchor: null,
	});
	await flush();
	const input = container.querySelector('[data-tour-tag="browser-address"]');
	assert.ok(input, "the address input mounted");
	assert.equal(input.disabled, true, "the field is disabled as asked");
	assert.ok(
		container.querySelector('[data-browser-omnibox-display=""]'),
		"the rich-display overlay is painting over the field",
	);
	assert.ok(
		input.className.includes("text-transparent") &&
			input.className.includes("disabled:text-transparent"),
		`the input text stays transparent while disabled under the overlay: ${input.className}`,
	);
	await act(async () => handle.unmount());
});

test("conversation scope with no in-scope active tab suppresses the view, disables an empty bar, and shows the empty state", async () => {
	// Case 1: tabs.length === 0 in scope, while the GLOBAL active tab is another
	// conversation's landed page (a hand-over moved its session away).
	const state = {
		tabs: [tab({ tabId: 7, sessionId: "bob", active: true })],
		activeTabId: 7,
		url: "https://example.test/account",
		title: "Account",
		loading: false,
		canGoBack: true,
		canGoForward: false,
		pendingConsent: [],
		approvals: [],
		navFailure: null,
	};
	const container = freshContainer();
	const handle = mod.mountSurface(container, {
		state,
		tabScope: { sessionId: "alice" },
		hostSessionId: "alice",
		onShowAllTabs: () => {},
	});
	await flush();

	const input = container.querySelector('[data-tour-tag="browser-address"]');
	assert.ok(input, "the address input is rendered");
	assert.equal(
		input.disabled,
		true,
		"the bar is disabled with no in-scope tab",
	);
	assert.equal(
		input.value,
		"",
		`the bar never shows another conversation's URL (got ${JSON.stringify(input.value)})`,
	);
	assert.equal(
		container.querySelector('[data-browser-omnibox-display=""]'),
		null,
		"no rich-display overlay paints another conversation's address",
	);
	assert.ok(
		container.textContent.includes("No browser tabs in this conversation yet"),
		"the existing conversation-scope empty state explains the surface",
	);
	assert.ok(
		container.innerHTML.includes('data-tour-tag="browser-scope-show-all"'),
		"and offers the existing Show all tabs action",
	);
	// The view is suppressed for the browser's OWN state, and the registration
	// never reads as an overlay: no paused note.
	assert.deepEqual(
		handle.visibility().at(-1),
		[false, true, true],
		`the native view is suppressed as an own-state page (got ${JSON.stringify(handle.visibility())})`,
	);
	assert.equal(
		mod.browserOverlaySuppressing(mod.suppressedOverlayIdsSnapshot()),
		false,
		"the surface's own registration is excluded from the overlay filter",
	);
	assert.equal(
		container.querySelector('[data-tour-tag="browser-paused"]'),
		null,
		"no paused-while-a-dialog note is shown over the empty state",
	);
	assert.deepEqual(
		handle.navigated(),
		[],
		"nothing navigated an out-of-scope tab",
	);

	// Case 2: tabs.length > 0 but the GLOBAL active tab is still another
	// conversation's: the bar stays disabled and empty, and the no-selection
	// card explains the surface.
	await act(async () => {
		handle.publish({
			tabs: [
				tab({ tabId: 7, sessionId: "bob", active: true }),
				tab({ tabId: 8, sessionId: "alice", url: "" }),
			],
			activeTabId: 7,
			url: "https://example.test/account",
		});
	});
	await flush();
	const input2 = container.querySelector('[data-tour-tag="browser-address"]');
	assert.equal(
		input2.disabled,
		true,
		"the bar stays disabled when no in-scope tab is selected",
	);
	assert.equal(input2.value, "", "and still shows no out-of-scope address");
	assert.ok(
		container.textContent.includes("No tab is selected"),
		"the existing no-selection card is shown",
	);
	assert.deepEqual(handle.visibility().at(-1), [false, true, true]);
	await act(async () => handle.unmount());
	await flush();
});

test("the all-tabs scope is unchanged: the global active tab is in scope and presented", async () => {
	const state = {
		tabs: [tab({ tabId: 7, sessionId: "bob", active: true })],
		activeTabId: 7,
		url: "https://example.test/account",
		title: "Account",
		loading: false,
		canGoBack: false,
		canGoForward: false,
		pendingConsent: [],
		approvals: [],
		navFailure: null,
	};
	const container = freshContainer();
	const handle = mod.mountSurface(container, { state, tabScope: "all" });
	await flush();
	const input = container.querySelector('[data-tour-tag="browser-address"]');
	assert.equal(input.disabled, false, "the all-tabs bar is enabled");
	assert.equal(
		input.value,
		"example.test/account",
		"and shows the active tab's URL (scheme stripped by displayUrl)",
	);
	assert.deepEqual(
		handle.visibility().at(-1),
		[true, false, false],
		"the view is presented, not suppressed",
	);
	await act(async () => handle.unmount());
	await flush();
});
