/**
 * Contract & DOM tests for website favicons across:
 * - `TabMark` (`/browser` tab strip, overflow list, `RightCanvasTabStrip`)
 * - `BrowserHandOverDialog`
 * - `selectActiveBrowsingFavicon`, `ActiveBrowserFavicon`, and `TurnSummary`
 *
 * Uses esbuild + JSDOM + React 19 `createRoot` — zero Electron launch required.
 */

import assert from "node:assert/strict";
import { unlink, writeFile } from "node:fs/promises";
import { after, beforeEach, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><body></body>", {
	url: "http://localhost/#/chat",
});
globalThis.window = dom.window;
globalThis.document = dom.window.document;
for (const key of Object.getOwnPropertyNames(dom.window)) {
	if (!(key in globalThis)) {
		try {
			globalThis[key] = dom.window[key];
		} catch {
			// Skip non-configurable/getter-only properties.
		}
	}
}
globalThis.Event = dom.window.Event;
globalThis.CustomEvent = dom.window.CustomEvent;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.ResizeObserver = class {
	observe() {}
	unobserve() {}
	disconnect() {}
};

const storageMap = new Map();
globalThis.localStorage = {
	getItem: (key) => storageMap.get(key) ?? null,
	setItem: (key, value) => storageMap.set(key, value),
	removeItem: (key) => storageMap.delete(key),
};
Object.defineProperty(dom.window, "localStorage", {
	configurable: true,
	value: globalThis.localStorage,
});

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");

const bundle = await build({
	stdin: {
		contents: [
			'export { TabMark } from "./src/renderer/src/features/browser/components/browser-tab-strip";',
			'export { BrowserHandOverDialog } from "./src/renderer/src/features/browser/components/browser-hand-over-dialog";',
			'export { ActiveBrowserFavicon, selectActiveBrowsingFavicon } from "./src/renderer/src/features/chat/components/trace/active-browser-favicon";',
			'export { TurnSummary } from "./src/renderer/src/features/chat/components/trace/turn-summary";',
			'export { publishStagedProjection, refreshBrowserProjection } from "./src/renderer/src/features/browser/model/browser-projection-store";',
			'export { buildFaviconUrl } from "./src/shared/favicon-url";',
			'export { setSiteFaviconBridgeForTests, resetSiteFaviconCacheForTests } from "./src/renderer/src/features/chat/components/trace/site-favicon-cache";',
		].join("\n"),
		resolveDir: process.cwd(),
		loader: "tsx",
	},
	bundle: true,
	format: "esm",
	platform: "browser",
	jsx: "automatic",
	tsconfig: "tsconfig.web.json",
	external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime"],
	write: false,
});

const tmpFile = `${process.cwd()}/.tmp-browser-favicons-ui-${process.pid}.mjs`;
await writeFile(tmpFile, bundle.outputFiles[0].text, "utf8");
const mod = await import(`${tmpFile}?t=${Date.now()}`);
after(async () => {
	await unlink(tmpFile).catch(() => {});
	dom.window.close();
});

const {
	ActiveBrowserFavicon,
	BrowserHandOverDialog,
	TabMark,
	TurnSummary,
	buildFaviconUrl,
	publishStagedProjection,
	selectActiveBrowsingFavicon,
	setSiteFaviconBridgeForTests,
	resetSiteFaviconCacheForTests,
} = mod;

const FAVICON_A = buildFaviconUrl("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
const FAVICON_B = buildFaviconUrl("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
const FAVICON_PNG =
	"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function makeTab(overrides = {}) {
	return {
		tabId: 1,
		title: "Example Page",
		url: "https://example.test/home",
		owner: "user",
		sessionId: null,
		active: false,
		restored: false,
		handedOver: false,
		failed: false,
		loading: false,
		audible: false,
		muted: false,
		...overrides,
	};
}

let container;
let root;

beforeEach(() => {
	storageMap.clear();
	document.body.innerHTML = "";
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
});

async function unmount() {
	if (root) {
		await act(async () => {
			root.unmount();
		});
		root = null;
	}
}

/* ---- TabMark tests ------------------------------------------------------- */

test("TabMark displays favicons on ordinary, agent, handed-over, and restored tabs with priority corner badges", async () => {
	// Ordinary tab with lo-favicon://
	await act(async () => {
		root.render(
			createElement(TabMark, { tab: makeTab({ favicon: FAVICON_A }) }),
		);
	});
	const img = container.querySelector('[data-tour-tag="browser-tab-favicon"]');
	assert.equal(img?.tagName, "IMG");
	assert.equal(img.getAttribute("src"), FAVICON_A);
	assert.equal(
		container.querySelector('[data-tour-tag="browser-tab-ownership"]'),
		null,
	);

	// Agent tab with favicon: favicon in primary slot, ownership in corner badge
	await act(async () => {
		root.render(
			createElement(TabMark, {
				tab: makeTab({ owner: "agent", sessionId: "s1", favicon: FAVICON_A }),
			}),
		);
	});
	assert.ok(container.querySelector('[data-tour-tag="browser-tab-favicon"]'));
	const ownershipBadgeIcon = container.querySelector(
		'[data-tour-tag="browser-tab-ownership"]',
	);
	assert.ok(ownershipBadgeIcon);
	const badgePlate = ownershipBadgeIcon.parentElement;
	assert.ok(
		badgePlate?.className.includes("[&_svg]:size-2.5!"),
		"corner badge plate must pin inner SVG to 10x10 inside Button size='icon-sm' (D1)",
	);
	assert.ok(
		badgePlate?.className.includes("ring-1") &&
			badgePlate?.className.includes("ring-surface"),
		"corner badge plate must carry ring-1 ring-surface separation (D2)",
	);
	assert.ok(
		ownershipBadgeIcon.getAttribute("class")?.includes("size-2.5"),
		"corner badge icon must carry size-2.5",
	);

	// Handed-over tab with favicon: favicon + ownership corner badge
	await act(async () => {
		root.render(
			createElement(TabMark, {
				tab: makeTab({
					owner: "user",
					handedOver: true,
					sessionId: "s1",
					favicon: FAVICON_B,
				}),
			}),
		);
	});
	assert.equal(
		container
			.querySelector('[data-tour-tag="browser-tab-favicon"]')
			?.getAttribute("src"),
		FAVICON_B,
	);
	assert.ok(container.querySelector('[data-tour-tag="browser-tab-ownership"]'));

	// Restored tab with cached favicon: favicon + restored corner badge
	await act(async () => {
		root.render(
			createElement(TabMark, {
				tab: makeTab({ restored: true, favicon: FAVICON_A }),
			}),
		);
	});
	assert.ok(container.querySelector('[data-tour-tag="browser-tab-favicon"]'));
	assert.ok(container.querySelector('[data-tour-tag="browser-tab-restored"]'));

	// Priority: request > failed > restored > ownership
	await act(async () => {
		root.render(
			createElement(TabMark, {
				tab: makeTab({
					owner: "agent",
					restored: true,
					favicon: FAVICON_A,
				}),
				waitingOrdinal: 1,
			}),
		);
	});
	assert.ok(container.querySelector('[data-tour-tag="browser-tab-favicon"]'));
	assert.ok(container.querySelector('[data-tour-tag="browser-tab-request"]'));
	assert.equal(
		container.querySelector('[data-tour-tag="browser-tab-ownership"]'),
		null,
		"request badge must take priority over ownership corner badge",
	);
	assert.equal(
		container.querySelector('[data-tour-tag="browser-tab-restored"]'),
		null,
		"request badge must take priority over restored corner badge",
	);

	// Restored beats ownership on an agent/handed-over restored tab
	await act(async () => {
		root.render(
			createElement(TabMark, {
				tab: makeTab({
					owner: "agent",
					restored: true,
					favicon: FAVICON_A,
				}),
			}),
		);
	});
	assert.ok(container.querySelector('[data-tour-tag="browser-tab-favicon"]'));
	assert.ok(container.querySelector('[data-tour-tag="browser-tab-restored"]'));
	assert.equal(
		container.querySelector('[data-tour-tag="browser-tab-ownership"]'),
		null,
	);

	await unmount();
});

test("TabMark shows spinner while loading (never ownership), hides favicon on failed, rejects unsafe URLs, and falls back on img error", async () => {
	// Loading agent tab: spinner only, no favicon and no ownership badge
	await act(async () => {
		root.render(
			createElement(TabMark, {
				tab: makeTab({ owner: "agent", loading: true, favicon: FAVICON_A }),
			}),
		);
	});
	const spinner = container.querySelector(
		'[data-tour-tag="browser-tab-spinner"]',
	);
	assert.ok(spinner, "loading tab must render spinner");
	assert.ok(spinner.getAttribute("class")?.includes("animate-spin"));
	assert.equal(
		container.querySelector('[data-tour-tag="browser-tab-favicon"]'),
		null,
	);
	assert.equal(
		container.querySelector('[data-tour-tag="browser-tab-ownership"]'),
		null,
	);

	// Failed tab: never renders favicon, shows ownership + failed corner badge
	await act(async () => {
		root.render(
			createElement(TabMark, {
				tab: makeTab({ owner: "agent", failed: true, favicon: FAVICON_A }),
			}),
		);
	});
	assert.equal(
		container.querySelector('[data-tour-tag="browser-tab-favicon"]'),
		null,
	);
	assert.ok(container.querySelector('[data-tour-tag="browser-tab-ownership"]'));
	assert.ok(container.querySelector('[data-tour-tag="browser-tab-failed"]'));

	// Unsafe favicon URLs rejected cleanly
	for (const bad of [
		"https://evil.example/favicon.ico",
		"data:image/svg+xml;base64,PHN2Zy8+",
		"lo-favicon://not-hex/",
	]) {
		await act(async () => {
			root.render(createElement(TabMark, { tab: makeTab({ favicon: bad }) }));
		});
		assert.equal(
			container.querySelector('[data-tour-tag="browser-tab-favicon"]'),
			null,
			`TabMark must reject unsafe favicon ${bad}`,
		);
	}

	// onError falls back to Globe/ownership; changing to new favicon URL recovers
	await act(async () => {
		root.render(
			createElement(TabMark, { tab: makeTab({ favicon: FAVICON_A }) }),
		);
	});
	const img = container.querySelector('[data-tour-tag="browser-tab-favicon"]');
	assert.ok(img);
	await act(async () => {
		img.dispatchEvent(new window.Event("error"));
	});
	assert.equal(
		container.querySelector('[data-tour-tag="browser-tab-favicon"]'),
		null,
		"broken favicon must fall back cleanly",
	);
	await act(async () => {
		root.render(
			createElement(TabMark, { tab: makeTab({ favicon: FAVICON_B }) }),
		);
	});
	assert.equal(
		container
			.querySelector('[data-tour-tag="browser-tab-favicon"]')
			?.getAttribute("src"),
		FAVICON_B,
	);

	await unmount();
});

/* ---- BrowserHandOverDialog ----------------------------------------------- */

test("BrowserHandOverDialog renders the tab favicon beside the tab title", async () => {
	await act(async () => {
		root.render(
			createElement(BrowserHandOverDialog, {
				open: true,
				tab: makeTab({ title: "Billing Portal", favicon: FAVICON_PNG }),
				busy: false,
				onClose: () => {},
				onConfirm: () => {},
			}),
		);
	});
	const dialogImg = document.body.querySelector(
		'[data-tour-tag="browser-tab-favicon"]',
	);
	assert.equal(dialogImg?.getAttribute("src"), FAVICON_PNG);
	assert.ok(document.body.textContent?.includes("Billing Portal"));
	await unmount();
});

/* ---- selectActiveBrowsingFavicon & ActiveBrowserFavicon ------------------ */

test("selectActiveBrowsingFavicon resolves by tabId, exact/origin URL, and session active/busy fallback", () => {
	const tabs = [
		makeTab({
			tabId: 1,
			url: "https://github.com/org/repo",
			sessionId: "sess-1",
			owner: "agent",
			active: false,
			favicon: FAVICON_A,
			presence: { control: "agent", activity: "navigating" },
		}),
		makeTab({
			tabId: 2,
			url: "https://docs.example/guide",
			sessionId: "sess-1",
			owner: "agent",
			active: true,
			favicon: FAVICON_B,
		}),
		makeTab({
			tabId: 3,
			url: "https://github.com/other",
			sessionId: "sess-2",
			owner: "user",
			active: false,
			favicon: FAVICON_PNG,
		}),
		makeTab({
			tabId: 4,
			url: "https://broken.example/",
			sessionId: "sess-1",
			owner: "agent",
			failed: true,
			favicon: FAVICON_A,
		}),
	];

	// Priority 1: explicit browsingTabId
	assert.equal(
		selectActiveBrowsingFavicon(tabs, {
			browsingTabId: 2,
			sessionId: "sess-1",
		}),
		FAVICON_B,
	);
	assert.equal(
		selectActiveBrowsingFavicon(tabs, {
			browsingTabId: 4,
			sessionId: "sess-1",
		}),
		null,
		"failed tab must never supply an active favicon",
	);

	// Priority 2: explicit browsingUrl (session+exact > session+origin > any+exact > any+origin)
	assert.equal(
		selectActiveBrowsingFavicon(tabs, {
			sessionId: "sess-1",
			browsingUrl: "https://github.com/org/repo",
		}),
		FAVICON_A,
	);
	assert.equal(
		selectActiveBrowsingFavicon(tabs, {
			sessionId: "sess-1",
			browsingUrl: "https://github.com/another-path",
		}),
		FAVICON_A,
	);
	assert.equal(
		selectActiveBrowsingFavicon(tabs, {
			sessionId: "sess-99",
			browsingUrl: "https://github.com/other",
		}),
		FAVICON_PNG,
	);

	// Priority 3: URL-less action (click/snapshot/read) prefers busy agent tab in session
	assert.equal(
		selectActiveBrowsingFavicon(tabs, { sessionId: "sess-1" }),
		FAVICON_A,
	);

	// Without busy presence, prefers active tab in session
	const nonBusyTabs = tabs.map((t) => ({ ...t, presence: undefined }));
	assert.equal(
		selectActiveBrowsingFavicon(nonBusyTabs, { sessionId: "sess-1" }),
		FAVICON_B,
	);

	// Unsafe favicon URLs are ignored
	assert.equal(
		selectActiveBrowsingFavicon(
			[makeTab({ tabId: 9, sessionId: "s", favicon: "https://evil/x.png" })],
			{ sessionId: "s" },
		),
		null,
	);
});

test("ActiveBrowserFavicon handles zero-cost idle, enter, site-to-site swap, anchored recent-browsing continuity, and 200ms settle exit", async () => {
	let subscribeCalls = 0;
	let unsubscribeCalls = 0;
	window.api = {
		browser: {
			state: async () => ({
				tabs: [
					makeTab({
						tabId: 10,
						url: "https://site-a.example/",
						sessionId: "sess-live",
						owner: "agent",
						active: true,
						favicon: FAVICON_A,
					}),
					makeTab({
						tabId: 11,
						url: "https://site-b.example/",
						sessionId: "sess-live",
						owner: "agent",
						active: false,
						favicon: FAVICON_B,
					}),
				],
				pendingConsent: [],
				approvedOrigins: [],
			}),
			onStateChanged: () => {
				subscribeCalls += 1;
				return () => {
					unsubscribeCalls += 1;
				};
			},
			onConsentChanged: () => () => {},
		},
	};

	// Settled / idle: zero DOM nodes and zero bridge subscriptions
	await act(async () => {
		root.render(
			createElement(ActiveBrowserFavicon, {
				active: false,
				isBrowsing: false,
				sessionId: "sess-live",
			}),
		);
	});
	assert.equal(container.innerHTML, "");
	assert.equal(subscribeCalls, 0);

	// Active non-browsing without a recent-browsing anchor: zero favicon and zero subscription
	await act(async () => {
		root.render(
			createElement(ActiveBrowserFavicon, {
				active: true,
				isBrowsing: false,
				anchored: false,
				sessionId: "sess-live",
			}),
		);
	});
	assert.equal(
		container.querySelector('[data-tour-tag="activity-site-favicon"]'),
		null,
	);
	assert.equal(subscribeCalls, 0);

	// Seed projection & enter active browsing on site A
	publishStagedProjection({
		tabs: [
			makeTab({
				tabId: 10,
				url: "https://site-a.example/",
				sessionId: "sess-live",
				owner: "agent",
				active: true,
				favicon: FAVICON_A,
			}),
			makeTab({
				tabId: 11,
				url: "https://site-b.example/",
				sessionId: "sess-live",
				owner: "agent",
				active: false,
				favicon: FAVICON_B,
			}),
		],
		pendingConsent: [],
		approvedOrigins: [],
	});

	await act(async () => {
		root.render(
			createElement(ActiveBrowserFavicon, {
				active: true,
				isBrowsing: true,
				sessionId: "sess-live",
				browsingUrl: "https://site-a.example/",
			}),
		);
	});
	assert.ok(subscribeCalls >= 1, "active browsing subscribes to projection");
	const slot = container.querySelector(".lo-activity-site-icon");
	assert.equal(slot?.getAttribute("data-shown"), "true");
	assert.equal(
		container
			.querySelector('[data-tour-tag="activity-site-favicon"]')
			?.getAttribute("src"),
		FAVICON_A,
	);

	// Site-to-site swap keeps outgoing image mounted briefly for crossfade
	await act(async () => {
		root.render(
			createElement(ActiveBrowserFavicon, {
				active: true,
				isBrowsing: true,
				sessionId: "sess-live",
				browsingUrl: "https://site-b.example/",
			}),
		);
	});
	assert.equal(container.querySelectorAll("img").length, 2);
	assert.equal(
		container
			.querySelector('[data-tour-tag="activity-site-favicon"]')
			?.getAttribute("src"),
		FAVICON_B,
	);
	await act(async () => {
		await new Promise((r) => setTimeout(r, 220));
	});

	// A non-browser tool step inside the same active group: the recent-browsing
	// anchor keeps the last site icon steady (no collapse/re-enter flicker).
	await act(async () => {
		root.render(
			createElement(ActiveBrowserFavicon, {
				active: true,
				isBrowsing: false,
				anchored: true,
				sessionId: "sess-live",
				browsingUrl: "https://site-b.example/",
			}),
		);
	});
	assert.equal(
		container
			.querySelector(".lo-activity-site-icon")
			?.getAttribute("data-shown"),
		"true",
		"anchored non-browser step keeps the site icon shown",
	);
	await act(async () => {
		await new Promise((r) => setTimeout(r, 240));
	});
	assert.equal(
		container
			.querySelector(".lo-activity-site-icon")
			?.getAttribute("data-shown"),
		"true",
		"anchored non-browser step must not collapse after the exit fade delay",
	);
	assert.equal(
		container
			.querySelector('[data-tour-tag="activity-site-favicon"]')
			?.getAttribute("src"),
		FAVICON_B,
	);

	// Returning to a browser call keeps the same slot and crossfades sites
	await act(async () => {
		root.render(
			createElement(ActiveBrowserFavicon, {
				active: true,
				isBrowsing: true,
				sessionId: "sess-live",
				browsingUrl: "https://site-a.example/",
			}),
		);
	});
	assert.equal(
		container
			.querySelector(".lo-activity-site-icon")
			?.getAttribute("data-shown"),
		"true",
	);
	assert.equal(
		container
			.querySelector('[data-tour-tag="activity-site-favicon"]')
			?.getAttribute("src"),
		FAVICON_A,
	);
	await act(async () => {
		await new Promise((r) => setTimeout(r, 220));
	});

	// Anchor expires once browsing is no longer recent: hide immediately,
	// unsubscribe, and drop the image after the 200ms exit fade.
	const subscribedBeforeExpire = subscribeCalls;
	const unsubscribedBeforeExpire = unsubscribeCalls;
	await act(async () => {
		root.render(
			createElement(ActiveBrowserFavicon, {
				active: true,
				isBrowsing: false,
				anchored: false,
				sessionId: "sess-live",
			}),
		);
	});
	assert.equal(
		container
			.querySelector(".lo-activity-site-icon")
			?.getAttribute("data-shown"),
		null,
		"expired anchor collapses the icon",
	);
	assert.equal(
		subscribeCalls,
		subscribedBeforeExpire,
		"expired anchor must not re-subscribe to the projection",
	);
	assert.ok(
		unsubscribeCalls > unsubscribedBeforeExpire,
		"expired anchor releases the projection subscription",
	);
	await act(async () => {
		await new Promise((r) => setTimeout(r, 240));
	});
	assert.equal(container.querySelector("img"), null);

	// Regression m4: entering an active browsing call with no valid favicon
	// (tabId with no matching tab) clears the prior site, and a following
	// anchored step for that same target must NOT flash the prior site back.
	await act(async () => {
		root.render(
			createElement(ActiveBrowserFavicon, {
				active: true,
				isBrowsing: true,
				sessionId: "sess-live",
				browsingUrl: "https://site-a.example/",
			}),
		);
	});
	await act(async () => {
		await new Promise((r) => setTimeout(r, 20));
	});
	assert.equal(
		container
			.querySelector(".lo-activity-site-icon")
			?.getAttribute("data-shown"),
		"true",
	);
	await act(async () => {
		root.render(
			createElement(ActiveBrowserFavicon, {
				active: true,
				isBrowsing: true,
				sessionId: "sess-live",
				browsingUrl: null,
				browsingTabId: 999,
			}),
		);
	});
	assert.equal(
		container
			.querySelector(".lo-activity-site-icon")
			?.getAttribute("data-shown"),
		null,
		"browsing a tab without a favicon must hide the icon",
	);
	await act(async () => {
		root.render(
			createElement(ActiveBrowserFavicon, {
				active: true,
				isBrowsing: false,
				anchored: true,
				sessionId: "sess-live",
				browsingUrl: null,
				browsingTabId: 999,
			}),
		);
	});
	assert.equal(
		container
			.querySelector(".lo-activity-site-icon")
			?.getAttribute("data-shown"),
		null,
		"anchored step for the same unstyled target must NOT flash back the prior site favicon (m4)",
	);
	await act(async () => {
		await new Promise((r) => setTimeout(r, 240));
	});

	// Enter again, then settle (active=false): collapses immediately and unmounts after 200ms
	await act(async () => {
		root.render(
			createElement(ActiveBrowserFavicon, {
				active: true,
				isBrowsing: true,
				sessionId: "sess-live",
				browsingUrl: "https://site-a.example/",
			}),
		);
	});
	await act(async () => {
		await new Promise((r) => setTimeout(r, 20));
	});
	assert.equal(
		container
			.querySelector(".lo-activity-site-icon")
			?.getAttribute("data-shown"),
		"true",
	);
	await act(async () => {
		root.render(
			createElement(ActiveBrowserFavicon, {
				active: false,
				isBrowsing: false,
				sessionId: "sess-live",
			}),
		);
	});
	assert.equal(
		container
			.querySelector(".lo-activity-site-icon")
			?.getAttribute("data-shown"),
		null,
	);
	await act(async () => {
		await new Promise((r) => setTimeout(r, 240));
	});
	assert.equal(
		container.innerHTML,
		"",
		"settled bar must carry zero leading icon DOM",
	);

	await unmount();
	window.api = undefined;
});

test("TurnSummary mounts ActiveBrowserFavicon as a sibling before IntentShimmer and omits it when settled", async () => {
	publishStagedProjection({
		tabs: [
			makeTab({
				tabId: 15,
				url: "https://docs.example/api",
				sessionId: "sess-turn",
				owner: "agent",
				active: true,
				favicon: FAVICON_A,
			}),
		],
		pendingConsent: [],
		approvedOrigins: [],
	});

	await act(async () => {
		root.render(
			createElement(TurnSummary, {
				recordIds: ["r1"],
				anchorRecordId: "r1",
				durationS: null,
				actionCount: 1,
				title: null,
				active: true,
				turnActive: true,
				sessionId: "sess-turn",
				intents: ["Reading API docs"],
				latestIntent: "Reading API docs",
				activeTool: {
					toolName: "browser",
					intent: "Reading API docs",
					phase: "running",
					summary: "docs.example/api",
					op: "open",
					browsingUrl: "https://docs.example/api",
				},
				open: false,
				onOpenChange: () => {},
			}),
		);
	});

	const iconWrapper = container.querySelector(".lo-activity-site-icon");
	const shimmer = container.querySelector(".lo-intent-shimmer");
	assert.ok(
		iconWrapper,
		"active browser TurnSummary must render site icon slot",
	);
	assert.ok(shimmer, "active browser TurnSummary must render IntentShimmer");
	assert.equal(
		iconWrapper.nextElementSibling,
		shimmer,
		"ActiveBrowserFavicon must be mounted immediately before IntentShimmer, outside the clipped shimmer wave",
	);
	assert.equal(
		shimmer.querySelector('[data-tour-tag="activity-site-favicon"]'),
		null,
		"favicon must never live inside .lo-intent-shimmer",
	);
	assert.equal(
		iconWrapper
			.querySelector('[data-tour-tag="activity-site-favicon"]')
			?.getAttribute("src"),
		FAVICON_A,
	);

	// Settled TurnSummary has zero leading icon
	await act(async () => {
		root.render(
			createElement(TurnSummary, {
				recordIds: ["r1"],
				anchorRecordId: "r1",
				durationS: 5,
				actionCount: 1,
				title: "Browsed 1 page",
				active: false,
				turnActive: false,
				sessionId: "sess-turn",
				intents: ["Reading API docs"],
				open: false,
				onOpenChange: () => {},
			}),
		);
	});
	await act(async () => {
		await new Promise((r) => setTimeout(r, 240));
	});
	assert.equal(container.querySelector(".lo-activity-site-icon"), null);

	await unmount();
});

test("TurnSummary anchors the site favicon across a non-browser active tool while recentBrowsing is set", async () => {
	publishStagedProjection({
		tabs: [
			makeTab({
				tabId: 16,
				url: "https://docs.example/api",
				sessionId: "sess-anchor",
				owner: "agent",
				active: true,
				favicon: FAVICON_A,
			}),
		],
		pendingConsent: [],
		approvedOrigins: [],
	});

	const nonBrowserTool = {
		toolName: "read",
		intent: "Reading API docs",
		phase: "running",
		summary: "docs.example/api",
		op: "read",
	};

	await act(async () => {
		root.render(
			createElement(TurnSummary, {
				recordIds: ["r1"],
				anchorRecordId: "r1",
				durationS: null,
				actionCount: 2,
				title: null,
				active: true,
				turnActive: true,
				sessionId: "sess-anchor",
				intents: ["Reading API docs"],
				latestIntent: "Reading API docs",
				activeTool: nonBrowserTool,
				recentBrowsing: { browsingUrl: "https://docs.example/api" },
				open: false,
				onOpenChange: () => {},
			}),
		);
	});

	const slot = container.querySelector(".lo-activity-site-icon");
	assert.equal(
		slot?.getAttribute("data-shown"),
		"true",
		"recentBrowsing anchors the favicon during a non-browser active tool",
	);
	assert.equal(
		container
			.querySelector('[data-tour-tag="activity-site-favicon"]')
			?.getAttribute("src"),
		FAVICON_A,
	);

	// Without recentBrowsing the same non-browser active tool carries no icon.
	await act(async () => {
		root.render(
			createElement(TurnSummary, {
				recordIds: ["r1"],
				anchorRecordId: "r1",
				durationS: null,
				actionCount: 2,
				title: null,
				active: true,
				turnActive: true,
				sessionId: "sess-anchor",
				intents: ["Reading API docs"],
				latestIntent: "Reading API docs",
				activeTool: nonBrowserTool,
				recentBrowsing: null,
				open: false,
				onOpenChange: () => {},
			}),
		);
	});
	assert.equal(
		container
			.querySelector(".lo-activity-site-icon")
			?.getAttribute("data-shown"),
		null,
	);

	await unmount();
});

test("TurnSummary renders web_fetch target favicon without borrowing an unrelated browser tab icon", async () => {
	resetSiteFaviconCacheForTests();
	// An unrelated open browser tab with its own favicon: web_fetch must NEVER
	// pass through selectActiveBrowsingFavicon's session/held-tab fallback.
	publishStagedProjection({
		tabs: [
			makeTab({
				tabId: 99,
				url: "https://unrelated-browser.example/home",
				owner: "user",
				active: true,
				favicon: FAVICON_B,
			}),
		],
		pendingConsent: [],
		approvedOrigins: [],
	});
	const calls = [];
	setSiteFaviconBridgeForTests(async ({ urls }) => {
		calls.push(urls);
		return {
			icons: { "https://www.cdic.ca": FAVICON_A },
		};
	});

	try {
		await act(async () => {
			root.render(
				createElement(TurnSummary, {
					recordIds: ["r1"],
					anchorRecordId: "r1",
					durationS: null,
					actionCount: 1,
					title: null,
					active: true,
					turnActive: true,
					intents: ["Reading CDIC failure FAQ"],
					latestIntent: "Reading CDIC failure FAQ",
					activeTool: {
						toolName: "web_fetch",
						intent: "Reading CDIC failure FAQ",
						phase: "running",
						summary: "cdic.ca",
						op: "fetch",
						webTargetUrls: ["https://www.cdic.ca/en/faq"],
					},
					recentWebTarget: {
						webTargetUrls: ["https://www.cdic.ca/en/faq"],
						webActivityAtMs: Date.now(),
					},
					webActivityAtMs: Date.now(),
					open: false,
					onOpenChange: () => {},
				}),
			);
		});
		// Let microtask IPC + effect promise settle.
		await act(async () => {
			await new Promise((r) => setTimeout(r, 30));
		});

		const slot = container.querySelector(".lo-activity-site-icon");
		assert.equal(slot?.getAttribute("data-shown"), "true");
		const img = container.querySelector(
			'[data-tour-tag="activity-site-favicon"]',
		);
		assert.equal(img?.getAttribute("src"), FAVICON_A);
		assert.notEqual(img?.getAttribute("src"), FAVICON_B);
		assert.deepEqual(calls, [["https://www.cdic.ca"]]);

		// Interleaved non-web bash row with recentWebTarget inside cooldown: holds.
		const recentTs = Date.now() - 1_000;
		await act(async () => {
			root.render(
				createElement(TurnSummary, {
					recordIds: ["r2"],
					anchorRecordId: "r2",
					durationS: null,
					actionCount: 2,
					title: null,
					active: true,
					turnActive: true,
					intents: ["Running checks"],
					latestIntent: "Running checks",
					activeTool: {
						toolName: "bash",
						intent: "Running checks",
						phase: "running",
						summary: "",
						op: "exec",
					},
					recentWebTarget: {
						webTargetUrls: ["https://www.cdic.ca/en/faq"],
						webActivityAtMs: recentTs,
					},
					webActivityAtMs: recentTs,
					open: false,
					onOpenChange: () => {},
				}),
			);
		});
		assert.equal(
			container
				.querySelector(".lo-activity-site-icon")
				?.getAttribute("data-shown"),
			"true",
			"web favicon held across interleaved non-web tool within cooldown",
		);
		assert.equal(
			container
				.querySelector('[data-tour-tag="activity-site-favicon"]')
				?.getAttribute("src"),
			FAVICON_A,
		);
	} finally {
		resetSiteFaviconCacheForTests();
	}
});

test("ActiveBrowserFavicon web path ignores non-http URLs, never resolves browser fallback, and unmounts cleanly on settle", async () => {
	resetSiteFaviconCacheForTests();
	publishStagedProjection({
		tabs: [
			makeTab({
				tabId: 100,
				url: "https://unrelated-browser.example/home",
				owner: "agent",
				sessionId: "sess-web-test",
				active: true,
				favicon: FAVICON_B,
			}),
		],
		pendingConsent: [],
		approvedOrigins: [],
	});
	const calls = [];
	setSiteFaviconBridgeForTests(async ({ urls }) => {
		calls.push(urls);
		return { icons: { "https://example.test": FAVICON_A } };
	});

	try {
		await act(async () => {
			root.render(
				createElement(ActiveBrowserFavicon, {
					active: true,
					isBrowsing: false,
					sessionId: "sess-web-test",
					webActive: true,
					webTargetUrls: ["spill://abc123", "file:///etc/passwd"],
					webActivityAtMs: Date.now(),
				}),
			);
		});
		await act(async () => {
			await new Promise((r) => setTimeout(r, 30));
		});
		assert.equal(calls.length, 0, "non-http URLs never hit favicon bridge");
		assert.equal(
			container.querySelector('[data-tour-tag="activity-site-favicon"]'),
			null,
			"non-http web targets never render an icon",
		);

		// Now a valid http target resolves and renders, then settles cleanly.
		await act(async () => {
			root.render(
				createElement(ActiveBrowserFavicon, {
					active: true,
					isBrowsing: false,
					sessionId: "sess-web-test",
					webActive: true,
					webTargetUrls: ["https://example.test/page"],
					webActivityAtMs: Date.now(),
				}),
			);
		});
		await act(async () => {
			await new Promise((r) => setTimeout(r, 30));
		});
		assert.equal(
			container
				.querySelector('[data-tour-tag="activity-site-favicon"]')
				?.getAttribute("src"),
			FAVICON_A,
		);

		await act(async () => {
			root.render(
				createElement(ActiveBrowserFavicon, {
					active: false,
					isBrowsing: false,
					sessionId: "sess-web-test",
					webActive: false,
					webTargetUrls: ["https://example.test/page"],
				}),
			);
		});
		await act(async () => {
			await new Promise((r) => setTimeout(r, 240));
		});
		assert.equal(
			container.querySelector(".lo-activity-site-icon"),
			null,
			"settled group unmounts icon slot completely",
		);
	} finally {
		resetSiteFaviconCacheForTests();
		await unmount();
	}
});
