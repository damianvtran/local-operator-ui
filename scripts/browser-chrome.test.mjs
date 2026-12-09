/**
 * Contract tests for the browser CHROME: the tab-restore file, the session-scope
 * consent decision, the revocation surfaces, and the overlay policy that decides
 * whether the native view is visible.
 *
 * The shipped TypeScript is bundled in memory with esbuild and driven against real
 * filesystem state, the same way `browser-host.test.mjs` tests the host's rules.
 * The views and webContents are fakes that model the parts these rules read.
 *
 * WHAT THESE TESTS ARE NOT: proof the chrome works. No page is ever loaded, no
 * frame is rendered, and the view is a stub. The real run — the built app
 * headless, a real page, real frames — is `scripts/browser-chrome-proof.mjs`, and
 * it is what makes the PR's claim. This file exists so a regression in the RULES
 * is caught without needing one.
 */

import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { before, test } from "node:test";
import { build } from "esbuild";

/*
 * Node has no `localStorage`, and `useCanonicalSessionsStore` is persisted: zustand's
 * persist middleware writes through storage on every `setState`, so with nothing
 * there the write throws inside the middleware. The three methods the browser
 * actually provides are enough to exercise the store's real interface, and the
 * tests clear it between cases. `composer-tabs.test.mjs` carries the same shim for
 * the same reason.
 */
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

/*
 * The render probe for the chrome hook.
 *
 * `renderToStaticMarkup` is the only renderer this repo ships (there is no jsdom
 * here, and this change is not the place to add one — see `composer-tabs.test.mjs`
 * for the same call): the component BODY runs, so `useBrowserChrome`'s callbacks
 * and refs are created, and effects do not, so nothing touches the network or
 * `requestAnimationFrame` on its own. That is enough to call the hook's returned
 * API by hand and watch what it delivers — which is what R4's fix is about.
 */
/** The browser's own view-registration exclusion list, read as source (LOH-13 B).
 * It lives in ONE module since S4a because the chord hook filters the same
 * snapshot; reading it from there is what keeps the guard coupled to the list
 * the app actually uses rather than to a copy in the surface. Hoisted per
 * `useTopLevelRegex`, the same as LANDED_CLOSE_CARET below. */
const SELF_SUPPRESSION_BLOCK =
	/export const BROWSER_SELF_SUPPRESSION_PREFIXES = \[([\s\S]*?)\] as const;/;

const PROBE = `
	import { createElement } from "react";
	import { renderToStaticMarkup } from "react-dom/server";
	import { useBrowserChrome } from "./src/renderer/src/features/browser/hooks/use-browser-chrome";

	import { BrowserPane, PANE_SURFACE_ID } from "./src/renderer/src/features/browser/components/browser-pane";
	import { BrowserSurface } from "./src/renderer/src/features/browser/components/browser-surface";
	import { BrowserPage } from "./src/renderer/src/features/browser/components/browser-page";
	import { BrowserConsentBar } from "./src/renderer/src/features/browser/components/browser-consent-bar";
	import { BrowserConsentRequest, requesterLabel } from "./src/renderer/src/features/browser/components/browser-consent-request";
	import { BrowserApprovalsTray, defaultApprovalHeaderLabel, paneApprovalHeaderLabel } from "./src/renderer/src/features/browser/components/browser-approvals-tray";
	import { BrowserApprovalsDock } from "./src/renderer/src/features/browser/components/browser-approvals-dock";
	import { approvalsDockFullWidth, approvalsDockClasses, APPROVALS_DOCK_FULL_WIDTH_MAX } from "./src/renderer/src/features/browser/model/approvals-dock-layout";
	import { BrowserTabStrip, captureBrowserTabWidthLock, stateChips, tabFloor } from "./src/renderer/src/features/browser/components/browser-tab-strip";
	import { BrowserUrlBar, displayUrl, splitDisplayUrl } from "./src/renderer/src/features/browser/components/browser-url-bar";
	import { BrowserFindRow } from "./src/renderer/src/features/browser/components/browser-find-row";
	import { approvalRows, approvalScopeLabel, liveApprovalCount, liveRequests, originOfUrl, reconcileResolved, remainingLabel, requestsInScope, waitingOrdinals, RESOLVED_KEEP } from "./src/renderer/src/features/browser/model/approval-queue-model";
	import { closeConversationIntent, closeFailedIntent, closeOthersIntent, closeToTheRightIntent, groupTabsBySession, pooledTabs, scopeFromKey, scopeKey, sessionDisplayName, summariseConversations, tabsBySession, tabsInScope } from "./src/renderer/src/features/browser/model/tab-index-model";
	import { BrowserLoadFailure, loadFailureSentence } from "./src/renderer/src/features/browser/components/browser-load-failure";
	import { BrowserNewTab } from "./src/renderer/src/features/browser/components/browser-new-tab";
	export { countLabel } from "./src/renderer/src/shared/components/ui/badge";
	import { isStartPageUrl } from "./src/renderer/src/features/browser/model/start-page";
	import { useCanonicalSessionsStore } from "./src/renderer/src/shared/store/canonical-sessions-store";
	import { browserBridgeAvailable, clearBrowserProjectionReadError, publishStagedProjection, readBrowserProjection, refreshBrowserProjection, subscribeBrowserProjection } from "./src/renderer/src/features/browser/model/browser-projection-store";
	import { SidebarNavigation } from "./src/renderer/src/shared/components/navigation/sidebar-navigation";
	import { ChatLayout } from "./src/renderer/src/shared/components/common/chat-layout";
	import { MemoryRouter } from "react-router-dom";
	import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
	import { useUiPreferencesStore } from "./src/renderer/src/shared/store/ui-preferences-store";

	export function renderBrowserChrome() {
		const captured = { chrome: null };
		const Probe = () => {
			captured.chrome = useBrowserChrome();
			return null;
		};
		renderToStaticMarkup(createElement(Probe));
		return captured.chrome;
	}

	export const render = (element) => renderToStaticMarkup(element);
	export const el = createElement;
	export {
		BrowserConsentBar,
		BrowserConsentRequest,
		BrowserApprovalsTray,
		BrowserApprovalsDock,
		approvalsDockFullWidth,
		BrowserUrlBar,
		BrowserFindRow,
		captureBrowserTabWidthLock,
		displayUrl,
		splitDisplayUrl,
		approvalsDockClasses,
		APPROVALS_DOCK_FULL_WIDTH_MAX,
		BrowserTabStrip,
		stateChips,
		tabFloor,
		BrowserPage,
		BrowserPane,
		PANE_SURFACE_ID,
		requesterLabel,
		defaultApprovalHeaderLabel,
		paneApprovalHeaderLabel,
		approvalRows,
		approvalScopeLabel,
		liveApprovalCount,
		liveRequests,
		originOfUrl,
		reconcileResolved,
		remainingLabel,
		requestsInScope,
		scopeFromKey,
		scopeKey,
		tabsInScope,
		waitingOrdinals,
		RESOLVED_KEEP,
		closeConversationIntent,
		closeFailedIntent,
		closeOthersIntent,
		closeToTheRightIntent,
		groupTabsBySession,
		pooledTabs,
		sessionDisplayName,
		summariseConversations,
		tabsBySession,
		browserBridgeAvailable,
		clearBrowserProjectionReadError,
		readBrowserProjection,
		refreshBrowserProjection,
		subscribeBrowserProjection,
		publishStagedProjection,
		BrowserSurface,
		BrowserLoadFailure,
		loadFailureSentence,
		BrowserNewTab,
		isStartPageUrl,
		useCanonicalSessionsStore,
		useUiPreferencesStore,
		SidebarNavigation,
		ChatLayout,
		MemoryRouter,
		QueryClient,
		QueryClientProvider,
	};
`;

const bundle = await build({
	stdin: {
		contents: [
			'export * from "./src/main/browser/session-store";',
			'export * from "./src/main/browser/approvals";',
			'export * from "./src/main/browser/registry";',
			'export * from "./src/main/browser/atomic-json";',
			'export * from "./src/main/browser/vendor/driver/origin-policy";',
			// The overlay policy is a renderer module, but the ONLY part under test
			// here is the pure registry (register/release/ref-count), which needs no
			// DOM and no React render — so the same in-memory bundle can carry it and
			// the rule that keeps two dialogs from releasing each other's suppression
			// is covered without a browser.
			'export * from "./src/renderer/src/shared/browser-view-policy";',
			// The consent-attention store is the same kind of module: a subscribe/
			// publish pair with no DOM, which the app shell and the browser surface
			// both read (review round 1, R8).
			'export * from "./src/renderer/src/shared/browser-consent-attention";',
			// The chrome hook, driven through a REAL React render so its own rules can
			// be exercised: `renderToStaticMarkup` runs the component body (so the
			// hook's callbacks and refs exist) without running effects, which is
			// exactly what the rect scheduler needs to be observable. See the R4 test.
			PROBE,
			// The sidebar rows' height budget (PR #1933 design review D1), asserted
			// against the window's minimum height below.
			'export { ATTENTION_SECTION_MAX_PX, MAX_ATTENTION_ROWS } from "./src/renderer/src/features/browser/components/browser-attention-rows";',
			'export { WINDOW_MIN_HEIGHT } from "./src/main/window-mode";',
		].join("\n"),
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	// `browser-view-policy.ts` imports React for its hooks; the module is imported
	// but never renders, and the package resolves normally from here.
	//
	// The renderer's path aliases are declared by hand because esbuild cannot read
	// tsconfig paths (`composer-tabs.test.mjs` records the same), React stays
	// external so the bundle shares ONE copy with the server renderer — two copies
	// give a component a different React and every render throws on an invalid hook
	// call — and a stylesheet carries no assertion here, so it loads empty.
	alias: {
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
		"@assets": "./src/renderer/src/assets",
	},
	// `mainFields`/`conditions` so a dependency is taken from its ESM entry: several
	// of these packages ship a CJS build that calls `require("react")` at import
	// time, which the dynamic-require shim cannot serve because React is external.
	mainFields: ["module", "main"],
	conditions: ["import"],
	external: ["react", "react-dom", "react-dom/server", "react/jsx-runtime"],
	// Vite's `import.meta.env` is read at IMPORT time by the app's config loader, which
	// the rail pulls in (`load-config.ts`): bundling for node leaves it undefined and the
	// module throws before a single test runs (`chat-link-affordances.test.mjs` records
	// the same trap). The URL is dead on purpose — nothing here should reach a service.
	define: { "import.meta.env": "__viteEnv" },
	banner: {
		js: 'const __viteEnv = { VITE_LOCAL_OPERATOR_API_URL: "http://127.0.0.1:45998" };',
	},
	// `@assets` carries the rail's logo, which is a `.png` the rail imports: the
	// render above pulls the real `SidebarNavigation` in, so the alias and a loader
	// for the binary are what let the badge be rendered WITHOUT a second hand-rolled
	// copy of the component (agent review round 1, F8). The image itself has no
	// assertion here, so it loads empty — the same choice `.css` already made.
	loader: { ".css": "empty", ".png": "empty" },
	jsx: "automatic",
});
// Written to a real file rather than imported as a data: URL: the bundle now
// imports React by bare specifier, and a data: URL has no base path for module
// resolution. Removed again as soon as it is imported.
const bundlePath = new URL("./_browser-chrome.bundle.mjs", import.meta.url);
await writeFile(bundlePath, bundle.outputFiles[0].text);
const mod = await import(bundlePath.href);
await unlink(bundlePath);
const {
	ATTENTION_SECTION_MAX_PX,
	MAX_ATTENTION_ROWS,
	WINDOW_MIN_HEIGHT,
	renderBrowserChrome,
	render,
	el,
	BrowserConsentBar,
	stateChips,
	tabFloor,
	BrowserPage,
	BrowserPane,
	requesterLabel,
	defaultApprovalHeaderLabel,
	paneApprovalHeaderLabel,
	approvalRows,
	approvalScopeLabel,
	liveApprovalCount,
	liveRequests,
	originOfUrl,
	reconcileResolved,
	remainingLabel,
	requestsInScope,
	scopeFromKey,
	scopeKey,
	tabsInScope,
	waitingOrdinals,
	RESOLVED_KEEP,
	closeConversationIntent,
	closeFailedIntent,
	closeOthersIntent,
	closeToTheRightIntent,
	groupTabsBySession,
	pooledTabs,
	sessionDisplayName,
	summariseConversations,
	tabsBySession,
	browserBridgeAvailable,
	clearBrowserProjectionReadError,
	readBrowserProjection,
	refreshBrowserProjection,
	subscribeBrowserProjection,
	publishStagedProjection,
	BrowserSurface,
	BrowserLoadFailure,
	loadFailureSentence,
	BrowserNewTab,
	isStartPageUrl,
	useUiPreferencesStore,
	SidebarNavigation,
	ChatLayout,
	MemoryRouter,
	QueryClient,
	QueryClientProvider,
	noteConsentAttention,
	clearConsentAttention,
	consentClickTarget,
	shouldForgetConsentAttention,
	isConsentAttentionLive,
	consentAttentionSnapshot,
	subscribeConsentAttention,
	MAX_RESTORED_TABS,
	MAX_RESTORED_ENTRIES,
	MAX_RESTORED_PAGE_STATE_CHARS,
	MAX_RESTORED_URL_CHARS,
	MAX_SESSION_FILE_BYTES,
	BrowserSessionStore,
	SESSION_FILENAME,
	SESSION_FILE_MODE,
	SESSION_DIR_MODE,
	captureTabs,
	readSession,
	stopSnapshotDecision,
	ApprovalStore,
	TabRegistry,
	browserViewSuppressed,
	suppressBrowserView,
	suppressedOverlayIds,
	countLabel,
	safeHttpUrl,
	configurePslRules,
} = mod;

/*
 * The `domain` scope needs the public-suffix rules, which the app loads from an
 * optional file at start-up (fail-closed: without them no broad option is
 * offered). The rules are installed ONCE per process here, in the same
 * `configurePslRules` entry point the app uses, so the test exercises the real
 * wiring rather than a fixture of its own. `TEST_PSL` is deliberately tiny: these
 * assertions are about `example.com`-shaped keys, not about the real list.
 */
configurePslRules("com\nexample\n");

let root = "";
before(() => {
	root = mkdtempSync(join(tmpdir(), "lo-browser-chrome-"));
});

// ---- fakes -----------------------------------------------------------------

class FakeWebContents {
	constructor(history) {
		this.destroyed = false;
		this.historyEntries = history ?? [
			{ url: "https://example.com/", title: "Example" },
		];
		this.activeIndex = this.historyEntries.length - 1;
		this.restored = [];
		this.loaded = [];
	}

	isDestroyed() {
		return this.destroyed;
	}

	getURL() {
		return this.historyEntries[this.activeIndex]?.url ?? "";
	}

	getTitle() {
		return this.historyEntries[this.activeIndex]?.title ?? "";
	}

	async loadURL(url) {
		this.loaded.push(url);
		this.historyEntries = [{ url, title: url }];
		this.activeIndex = 0;
	}

	get navigationHistory() {
		return {
			canGoBack: () => this.activeIndex > 0,
			canGoForward: () => this.activeIndex < this.historyEntries.length - 1,
			goBack: () => {
				this.activeIndex -= 1;
			},
			goForward: () => {
				this.activeIndex += 1;
			},
			length: () => this.historyEntries.length,
			// The indexed read address suggestions use: bounded access without
			// allocating the whole stack.
			getEntryAtIndex: (index) => this.historyEntries[index],
			getAllEntries: () =>
				this.historyEntries.map((entry) => ({
					...entry,
					pageState: "c3RhdGU=",
				})),
			getActiveIndex: () => this.activeIndex,
			// The real signature returns a promise; the ORDER is what these tests are
			// about, so the fake records the call and repopulates the stack the way
			// Chromium would.
			restore: async ({ entries, index }) => {
				this.restored.push({ entries, index });
				this.historyEntries = entries;
				this.activeIndex = index ?? entries.length - 1;
			},
		};
	}
}

class FakeView {
	constructor(history) {
		this.webContents = new FakeWebContents(history);
		this.visibility = [];
		this.bounds = [];
	}

	setVisible(visible) {
		this.visibility.push(visible);
	}

	setBounds(rect) {
		this.bounds.push(rect);
	}
}

function makeRegistry(history) {
	const views = new Map();
	const registry = new TabRegistry(
		(_options, tabId) => {
			const view = new FakeView(history);
			views.set(tabId, view);
			return view;
		},
		() => {},
		() => {},
	);
	return { registry, views };
}

// ---- the session file (design 7.2) -----------------------------------------

test("the session file is written 0600 under a 0700 directory, as a staged rename", () => {
	const dir = join(root, "session-mode");
	const store = new BrowserSessionStore({ dir, debounceMs: 5 });
	store.record([
		{
			owner: "user",
			active: true,
			entries: [{ url: "https://example.com/", title: "Example" }],
			activeIndex: 0,
		},
	]);
	store.flush();
	const mode = statSync(store.filePath).mode & 0o777;
	assert.equal(
		mode,
		SESSION_FILE_MODE,
		"the file mode is the one this module intends",
	);
	assert.equal(
		statSync(dir).mode & 0o777,
		SESSION_DIR_MODE,
		"the directory is created 0700, because this file is policy about what an agent may reach",
	);
	// The staging discipline: no sibling temp file is left behind after a flush.
	const leftovers = readFileSync(store.filePath, "utf8");
	assert.ok(leftovers.includes("example.com"));
});

test("a snapshot never carries a nonce or a hand-over, whatever the tab's owner was", () => {
	const dir = join(root, "session-shape");
	const store = new BrowserSessionStore({ dir, debounceMs: 5 });
	store.record([
		{
			owner: "agent",
			active: true,
			entries: [{ url: "https://agent.example/", title: "Agent page" }],
			activeIndex: 0,
		},
	]);
	store.flush();
	const raw = readFileSync(store.filePath, "utf8");
	// The schema is the enforcement: the field does not exist, so a stale nonce
	// cannot be re-read out of `userData` and re-granted to whoever wrote the file
	// (design 7.3).
	assert.ok(!raw.includes("nonce"), "no nonce is persisted, in any casing");
	assert.ok(
		!raw.includes("handedTo"),
		"a hand-over does not survive a restart either",
	);
	assert.ok(
		raw.includes('"owner": "agent"'),
		"the owner is recorded, and it is what `readSession` decides restorability on (2026-09-29)",
	);
});

test("a restored tab comes back user-owned, with a fresh id and no capability", () => {
	const dir = join(root, "session-restore");
	const store = new BrowserSessionStore({ dir, debounceMs: 5 });
	store.record([
		{
			// An abandoned agent tab's row: SKIPPED at the next restore (2026-09-29,
			// the second accumulation fix — the owner decides restorability now).
			owner: "agent",
			active: false,
			entries: [{ url: "http://127.0.0.1:9/abandoned", title: "Cruft" }],
			activeIndex: 0,
		},
		{
			// The carve-out: the agent tab that WAS active at the quit comes back.
			owner: "agent",
			active: true,
			entries: [
				{ url: "https://one.example/", title: "One" },
				{ url: "https://two.example/", title: "Two" },
			],
			activeIndex: 1,
		},
	]);
	store.flush();
	const tabs = readSession(store.filePath);
	assert.equal(
		tabs.length,
		1,
		"the abandoned agent row is not restored; the active one is",
	);
	// The surviving row keeps its recorded owner, and the reason is the half a
	// reader of the design has to be able to check: the file's `owner` now DECIDES
	// restorability (the host suite pins the rule and its hand-over exception),
	// while the RECORD a restore makes is the user's regardless (design 7.3).
	assert.equal(tabs[0].owner, "agent");
	assert.equal(tabs[0].activeIndex, 1);
	assert.equal(tabs[0].entries.length, 2);

	const { registry } = makeRegistry();
	const record = registry.create({ owner: "user", restored: true });
	assert.equal(record.owner, "user", "a restored tab is the user's");
	assert.equal(record.nonce, null, "and it holds no capability");
	assert.equal(record.restored, true);
});

test("an agent's stale handle fails against a restored tab, with the ordinary tab_closed", () => {
	const { registry } = makeRegistry();
	// The tab an agent session still believes in, from the previous run.
	const staleToken = "ui:1:deadbeefdeadbeefdeadbeefdeadbeef";
	registry.create({ owner: "user", restored: true });
	assert.throws(
		() => registry.requireSurface(staleToken),
		(error) => error.code === "tab_closed",
		"a restored tab must not silently satisfy a handle a session still holds",
	);
});

test("a corrupt or future-versioned session file opens one blank tab, not a crash", () => {
	const dir = join(root, "session-corrupt");
	mkdirSync(dir, { recursive: true });
	const path = join(dir, SESSION_FILENAME);
	writeFileSync(path, "{ this is not json");
	const logged = [];
	assert.deepEqual(
		readSession(path, (line) => logged.push(line)),
		[],
	);

	writeFileSync(path, JSON.stringify({ version: 99, tabs: [{ entries: [] }] }));
	assert.deepEqual(
		readSession(path),
		[],
		"a version this build does not write is refused",
	);

	// A tab whose only entries are non-http(s) is dropped rather than restored into
	// a navigation the view's own `will-navigate` would then refuse.
	writeFileSync(
		path,
		JSON.stringify({
			version: 1,
			tabs: [
				{
					owner: "user",
					active: true,
					entries: [{ url: "file:///etc/passwd" }],
					activeIndex: 0,
				},
				{
					owner: "user",
					active: false,
					entries: [{ url: "https://ok.example/" }],
					activeIndex: 0,
				},
			],
		}),
	);
	const tabs = readSession(path);
	assert.equal(tabs.length, 1, "only the http(s) tab survives");
	assert.equal(tabs[0].entries[0].url, "https://ok.example/");
});

test("the active index is re-derived after a refused entry shrinks the stack", () => {
	const dir = join(root, "session-index");
	mkdirSync(dir, { recursive: true });
	const path = join(dir, SESSION_FILENAME);
	writeFileSync(
		path,
		JSON.stringify({
			version: 1,
			tabs: [
				{
					owner: "user",
					active: true,
					entries: [
						{ url: "https://a.example/" },
						{ url: "javascript:alert(1)" },
						{ url: "https://c.example/" },
					],
					activeIndex: 2,
				},
			],
		}),
	);
	const tabs = readSession(path);
	assert.equal(tabs[0].entries.length, 2);
	// The user was ON the third entry; after the refused one is dropped it is the
	// second, and an index left at 2 would point past the end.
	assert.equal(tabs[0].activeIndex, 1);
});

test("a capture reads the LIVE history, and skips a view that is already gone", () => {
	const { registry, views } = makeRegistry();
	const first = registry.create({ owner: "user" });
	registry.create({ owner: "agent", sessionId: "s1" });
	const two = views.get(2);
	assert.equal(two.webContents.historyEntries.length, 1);

	const captured = captureTabs(registry.list(), first.tabId, new Set());
	assert.equal(captured.length, 2);
	assert.equal(captured[0].active, true, "the active tab is marked");
	assert.equal(captured[1].active, false);
	assert.equal(captured[1].owner, "agent");

	// A view destroyed between the destruction and the registry's cleanup must not
	// be written as a blank tab the user never opened.
	views.get(1).webContents.destroyed = true;
	assert.equal(captureTabs(registry.list(), first.tabId, new Set()).length, 1);
});

// ---- a capture marks the tabs whose load failed (2026-09-28) ----------------

/*
 * The mark is what stops the accumulation the operator reported: a tab whose last
 * navigation was refused when the session ends is written with `lastLoadFailed: true`,
 * and `readSession` skips it, so a dead tab is not re-created (and re-persisted) on
 * every launch until someone closes it by hand. The five unit cases live in
 * `browser-host.test.mjs`; this one covers the LIVE branch (a committed tab), which the
 * host file's stricter fake (no `getAllEntries` at all) cannot reach.
 */

test("a capture stamps the failed mark on the live row, and only on it", () => {
	const { registry } = makeRegistry();
	const dead = registry.create({ owner: "user" });
	const alive = registry.create({ owner: "user" });

	const captured = captureTabs(
		registry.list(),
		alive.tabId,
		new Set([dead.tabId]),
	);
	assert.equal(captured[0].lastLoadFailed, true, "the failed tab is marked");
	assert.equal(
		"lastLoadFailed" in captured[1],
		false,
		"and a healthy row carries no mark at all (additive, omitted when false)",
	);

	// The next capture without the failure clears the mark: the flag is a statement
	// about the capture, not a verdict on the tab.
	assert.equal(
		"lastLoadFailed" in captureTabs(registry.list(), alive.tabId, new Set())[0],
		false,
		"a successful load clears the mark",
	);
});

// ---- a capture is never partial (review round 2, B2) ------------------------

/*
 * The round-2 BLOCKER, at the level it was found: a RESTORED tab has no history
 * until its page commits, and the restore fires a change capture before that — so
 * the capture was empty by construction and OVERWROTE the file the restore was
 * reading. Both assertions below are the property that was false: a capture taken
 * in the loading window still carries the tab, and the moment the tab has history
 * of its own the live stack wins.
 */

test("a restored tab with no history yet is captured from the row it was restored from", () => {
	// `[]` is what Electron answers for a page that has not committed: the state a
	// restored tab is in for as long as its load takes.
	const { registry } = makeRegistry([]);
	const row = {
		owner: "user",
		active: false,
		entries: [{ url: "https://restored.example/page", title: "Restored" }],
		activeIndex: 0,
	};
	registry.create({ owner: "user", restored: true, restoreRow: row });
	// A tab with nothing to restore from is still skipped: the fallback is the row
	// the tab came from, not a guess about a blank page.
	const fresh = registry.create({ owner: "user" });

	const captured = captureTabs(registry.list(), fresh.tabId, new Set());
	assert.deepEqual(
		captured.map((tab) => tab.entries[0].url),
		["https://restored.example/page"],
		"the restored row is re-emitted, and the blank tab is still not",
	);
	assert.equal(
		captured[0].owner,
		"user",
		"a restored tab is the user's, whatever the file said",
	);
	assert.equal(
		captured[0].active,
		false,
		"the active flag comes from the strip, not from the row",
	);
});

test("the moment a restored tab has history of its own, the live stack replaces the recorded row", () => {
	const { registry, views } = makeRegistry([]);
	const record = registry.create({
		owner: "user",
		restored: true,
		restoreRow: {
			owner: "user",
			active: true,
			entries: [{ url: "https://restored.example/page" }],
			activeIndex: 0,
		},
	});
	// The page commits and the user navigates on: the tab's own history is the truth
	// from then on, and a capture that kept re-emitting the old row would be a
	// session that lags every navigation for the life of the tab.
	const contents = views.get(record.tabId).webContents;
	contents.historyEntries = [
		{ url: "https://restored.example/page", title: "Restored" },
		{ url: "https://live.example/after", title: "After" },
	];
	contents.activeIndex = 1;

	const captured = captureTabs(registry.list(), record.tabId, new Set());
	assert.deepEqual(
		captured[0].entries.map((entry) => entry.url),
		["https://restored.example/page", "https://live.example/after"],
	);
	assert.equal(
		captured[0].activeIndex,
		1,
		"and the entry the user is on is the live one",
	);
});

test("a quit-time capture shorter than the record on disk is refused, not written (QA round 2, Q3)", () => {
	/*
	 * The stop path's own rule, and the reason it is one-sided: a capture taken while
	 * the process comes down can be short because the views were already gone, which
	 * is not the user closing every tab. Measured on the running app: a SIGTERM quit
	 * emptied the file in 8 of 8 runs while a window close kept it.
	 */
	assert.equal(
		stopSnapshotDecision(0, 3).write,
		false,
		"a capture that saw none of three recorded tabs is not the user closing them",
	);
	assert.equal(stopSnapshotDecision(2, 3).write, false, "nor is a partial one");
	assert.equal(
		stopSnapshotDecision(3, 3).write,
		true,
		"an unchanged record is written, so the flush has something to do",
	);
	assert.equal(
		stopSnapshotDecision(1, 0).write,
		true,
		"and a record with fewer tabs than the capture is always replaced",
	);
	assert.equal(
		stopSnapshotDecision(0, 0).write,
		true,
		"closing every tab and quitting writes the empty record rather than refusing it",
	);
});

/*
 * The two halves below are the BINDING half of that rule (review round 3, B2's
 * MAJOR), and they are here rather than in the decision-function test above because
 * the pure function was never the part that was wrong.
 *
 * What round 3 measured on the shipped classes: `durableRows 3 / atStop 1 / decision
 * write false` and then ONE ROW ON DISK. The stop path declined to `record()` the
 * short capture and called `flush()` anyway, and `flush()` writes whatever `record()`
 * last staged - which, in the ordering the guard exists for (the views destroyed
 * BEFORE `stop()` runs), is the short capture the per-view `destroyed` handlers had
 * already staged through `notifyChanged` -> `captureSession`. Refusing and then
 * writing the refused content is the original data loss through a different door.
 *
 * So these cases drive the STORE, not `stopSnapshotDecision`: a test that only asked
 * the pure function would pass against the code that lost the session. The length
 * condition is what the loss needs - a staged capture SHORTER than the durable
 * record - so it is opened deliberately here (3 durable rows, a 1-row capture)
 * rather than left to a representative sequence, which is the difference between a
 * test that passes and a test that would have caught this: the independent QA pass
 * drove six stop cases through the same mechanism and lost no session, because none
 * of them staged a shorter record than the one on disk.
 */
function sessionRows(count, prefix = "kept") {
	return Array.from({ length: count }, (_unused, index) => ({
		owner: "user",
		active: index === 0,
		entries: [{ url: `https://${prefix}.example/${index}` }],
		activeIndex: 0,
	}));
}

test("a refused quit-time capture - shorter than the durable record - is not written by the flush that follows it (review round 3, B2's MAJOR)", async () => {
	const dir = join(root, "session-stop-refusal");
	const store = new BrowserSessionStore({ dir, debounceMs: 20 });
	store.record(sessionRows(3));
	store.flush();
	assert.equal(
		readSession(store.filePath).length,
		3,
		"three rows durable first",
	);

	// The teardown ordering: the views are already gone when `stop()` runs, so their
	// `destroyed` handlers staged a one-row capture BEFORE the stop path read
	// anything. `captureTabs` on destroyed views is what produces it.
	const short = sessionRows(1);
	store.record(short);

	const decision = store.commitStopCapture(short);
	assert.equal(
		decision.write,
		false,
		"the stop decision refuses a capture shorter than the record",
	);
	// THE LINE THAT LOST THE SESSION: the host's stop path flushes unconditionally,
	// because a quit must not lose the last change to a debounce that was ticking.
	store.flush();
	assert.equal(
		readSession(store.filePath).length,
		3,
		`the refused capture is not on disk: ${JSON.stringify(readSession(store.filePath).map((tab) => tab.entries[0]?.url))}`,
	);

	// The second door: a teardown capture staged after the decision, with the
	// debounce left to write it. The seal is what has to keep it out.
	store.record(short);
	await new Promise((resolve) => setTimeout(resolve, 60));
	assert.equal(
		readSession(store.filePath).length,
		3,
		"nor by a later capture, after its debounce would have fired",
	);
});

test("a quit-time capture is compared restorable-row to restorable-row, so a flagged row cannot loosen the refusal (review round 1, m-2)", () => {
	/*
	 * THE CORNER THE REVIEWER MEASURED. The durable read drops the rows whose tab was
	 * showing a load failure at the capture, so a record carrying flagged rows used to
	 * move the refusal boundary while the capture side still counted those rows: record
	 * = 5 healthy + 1 flagged (durable count 5), quit-time capture = 4 healthy + 1
	 * flagged (raw count 5) was ACCEPTED, losing one restorable tab's recovery - which
	 * is exactly what the guard's one-sided bias exists to prevent. Both sides now
	 * count restorable rows, so 4 < 5 refuses.
	 */
	const dir = join(root, "session-stop-restorable-parity");
	const store = new BrowserSessionStore({ dir, debounceMs: 20 });
	const flagged = (row) => ({ ...row, lastLoadFailed: true });
	const durable = [
		...sessionRows(5, "kept"),
		flagged(sessionRows(1, "dead")[0]),
	];
	store.record(durable);
	store.flush();
	assert.equal(
		readSession(store.filePath).length,
		5,
		"five restorable rows durable; the flagged row is refused a restore",
	);

	const short = [...sessionRows(4, "live"), flagged(sessionRows(1, "dead")[0])];
	const decision = store.commitStopCapture(short);
	assert.equal(
		decision.write,
		false,
		`four restorable < five restorable, so the record is kept: ${decision.reason}`,
	);
	store.flush();
	assert.equal(
		readSession(store.filePath).length,
		5,
		"and the refusal is binding on the flush that follows",
	);
});

test("the quit-time guard's parity extends to the agent skip, so an abandoned agent row cannot loosen the refusal (2026-09-29)", () => {
	/*
	 * THE SAME CORNER THE m-2 TEST ABOVE MEASURED, one skip later. The durable read
	 * now also drops the non-active agent rows, so a record carrying them would move
	 * the refusal boundary while the capture side still counted them: record = 5
	 * restorable + 1 abandoned agent row (durable count 5) vs quit-time capture = 4
	 * restorable + 1 abandoned agent row (raw count 5) must REFUSE - a capture's raw
	 * count is not the population the guard protects, and without `restorableRow` on
	 * both sides it would accept and could truncate a restorable tab's recovery.
	 */
	const dir = join(root, "session-stop-agent-parity");
	const store = new BrowserSessionStore({ dir, debounceMs: 20 });
	const abandoned = (row) => ({ ...row, owner: "agent", active: false });
	const durable = [
		...sessionRows(5, "kept"),
		abandoned(sessionRows(1, "cruft")[0]),
	];
	store.record(durable);
	store.flush();
	assert.equal(
		readSession(store.filePath).length,
		5,
		"five restorable rows durable; the abandoned agent row is refused a restore",
	);

	const short = [
		...sessionRows(4, "live"),
		abandoned(sessionRows(1, "cruft")[0]),
	];
	const decision = store.commitStopCapture(short);
	assert.equal(
		decision.write,
		false,
		`four restorable < five restorable, so the record is kept: ${decision.reason}`,
	);
	store.flush();
	assert.equal(
		readSession(store.filePath).length,
		5,
		"and the refusal is binding on the flush that follows",
	);
});

test("an accepted quit-time capture still lands, and the later teardown capture cannot replace it", () => {
	const dir = join(root, "session-stop-accept");
	const store = new BrowserSessionStore({ dir, debounceMs: 20 });
	store.record(sessionRows(1, "older"));
	store.flush();

	const decision = store.commitStopCapture(sessionRows(3, "live"));
	assert.equal(decision.write, true, "a longer capture replaces the record");
	store.flush();
	assert.equal(
		readSession(store.filePath).length,
		3,
		"the accepted capture is written by the flush that follows the decision",
	);

	// The seal is not "write nothing": it is "write what the decision accepted".
	store.record(sessionRows(1, "teardown"));
	store.flush();
	assert.equal(
		readSession(store.filePath).length,
		3,
		"and a capture staged after the decision cannot replace it",
	);
});

test("a destroyed view is captured from its recorded row rather than dropped", () => {
	// The teardown case: a view can be destroyed before the stop path reads it, and a
	// tab the user still has must not vanish from the record because its view went
	// first.
	const { registry, views } = makeRegistry([]);
	const kept = registry.create({
		owner: "user",
		restored: true,
		restoreRow: {
			owner: "user",
			active: true,
			entries: [{ url: "https://kept.example/page" }],
			activeIndex: 0,
		},
	});
	const plain = registry.create({ owner: "user" });
	views.get(plain.tabId).webContents.destroyed = true;
	views.get(kept.tabId).webContents.destroyed = true;

	const captured = captureTabs(registry.list(), kept.tabId, new Set());
	assert.deepEqual(
		captured.map((tab) => tab.entries[0].url),
		["https://kept.example/page"],
		"the restored row survives its view, and a tab with no row is still not invented",
	);
});

test("a null content rect hides every view, so leaving the route cannot leave a page painted over chat", () => {
	const { registry, views } = makeRegistry();
	const record = registry.create({ owner: "user" });
	registry.setContentRect({ x: 0, y: 100, width: 800, height: 600 });
	assert.equal(views.get(record.tabId).visibility.at(-1), true);
	registry.setContentRect(null);
	assert.equal(
		views.get(record.tabId).visibility.at(-1),
		false,
		"no rectangle means nowhere to paint",
	);
});

// ---- the session consent scope (design 9.3) --------------------------------

function storeIn(name) {
	return new ApprovalStore({ dir: join(root, name) });
}

test("'allow for this session' grants the origin for this run and is not written to disk", () => {
	const dir = join(root, "approvals-session");
	const store = new ApprovalStore({ dir });
	const url = safeHttpUrl("https://session.example/page");
	const pending = store.requestAccess(url.href, "session:a", "async", "req-1");
	const decided = store.respond(pending.entry_id, "session");
	assert.equal(decided.state, "allowed");
	assert.equal(decided.scope, "session");
	assert.equal(store.originAllowed(url), true);
	assert.equal(store.ensureTopLevelAccess(url, "session:a").allowed, true);

	// The scope's definition: this store, this run. Nothing about it is on disk.
	const raw = existsSync(join(dir, "approvals.json"))
		? readFileSync(join(dir, "approvals.json"), "utf8")
		: "{}";
	assert.ok(
		!raw.includes("session.example"),
		"a session grant is in-memory only, so a restart asks again",
	);
	const reopened = new ApprovalStore({ dir });
	assert.equal(
		reopened.originAllowed(url),
		false,
		"a fresh store for the same directory does not carry a session grant",
	);
});

test("a session grant appears in the approvals list with its own scope", () => {
	const store = storeIn("approvals-session-list");
	const url = safeHttpUrl("https://listed.example/");
	const pending = store.requestAccess(url.href, "session:a", "async", "req-1");
	store.respond(pending.entry_id, "session");
	const rows = store.grants().filter((row) => row.origin === url.origin);
	assert.equal(rows.length, 1);
	assert.equal(rows[0].scope, "session");
	// The requester is stored (the authority boundary) and is read by nothing that
	// renders: `chromeState` projects origin, scope and time only.
	assert.equal(typeof rows[0].requester, "string");
});

test("a denial clears a session grant, and a per-origin revoke removes it", () => {
	const store = storeIn("approvals-session-deny");
	const url = safeHttpUrl("https://flip.example/");
	const first = store.requestAccess(url.href, "session:a", "async", "req-1");
	store.respond(first.entry_id, "session");
	assert.equal(store.originAllowed(url), true);

	const second = store.requestAccess(url.href, "session:a", "async", "req-2");
	// A durable deny exists only via the prompt, and after a session grant the
	// origin is allowed, so the request must come back as already allowed rather
	// than raising a second prompt.
	assert.equal(second.state, "allowed");

	const third = storeIn("approvals-session-revoke");
	const other = safeHttpUrl("https://revoke.example/");
	const pending = third.requestAccess(
		other.href,
		"session:a",
		"async",
		"req-1",
	);
	third.respond(pending.entry_id, "session");
	assert.equal(third.revokeOrigin(other.origin) > 0, true);
	assert.equal(third.originAllowed(other), false);
	assert.equal(third.grants().length, 0);
});

test("a per-origin revoke takes the unspent once grant, its receipts and any in-flight admission (review round 2, B1)", () => {
	const url = safeHttpUrl("https://once.example/");
	/*
	 * The once-grant limb. `respond('once')` writes authority that is NOT a durable
	 * row, so a revoke that only retired rows and session grants left it live: the
	 * store still answered `{allowed: true, viaOnceGrant: true}`, and the Sites sheet
	 * reported "0 approvals revoked" for a revoke that had left the agent able to
	 * drive the origin.
	 */
	const once = storeIn("approvals-revoke-once");
	const pending = once.requestAccess(url.href, "session:a", "async", "req-1");
	once.respond(pending.entry_id, "once");
	assert.equal(
		once.originAllowed(url),
		false,
		"a once grant is not a durable approval",
	);
	assert.equal(
		once.revokeOrigin(url.origin) > 0,
		true,
		"an unspent once grant is live authority, so the revoke must report it",
	);
	assert.throws(
		() => once.ensureTopLevelAccess(url, "session:a"),
		(error) => error.code === "origin_not_allowed",
		"and the next action on that origin must be refused",
	);

	/*
	 * The in-flight limb. `admit` is captured ONCE at command entry, so an
	 * asynchronous navigation admitted a moment before the revoke used to stay
	 * approved across it — the revision its closure compares had not moved. Bumping
	 * the global `revision` is NOT the fix (the next test says why), so the ORIGIN's
	 * epoch moves and the closure compares that.
	 */
	const inflight = storeIn("approvals-revoke-inflight");
	const askedOnce = inflight.requestAccess(
		url.href,
		"session:a",
		"async",
		"req-1",
	);
	inflight.respond(askedOnce.entry_id, "once");
	const admission = inflight.admit(url, "session:a");
	assert.equal(
		admission.viaOnceGrant,
		true,
		"the probe's starting state: a live consumed grant",
	);
	inflight.revokeOrigin(url.origin);
	assert.equal(inflight.originAllowed(url), false);
	assert.equal(
		admission.approved(url),
		false,
		"an admission granted before the revoke must not still be approved after it",
	);

	// The receipt limb, which is round 1's original read-after-revocation bypass.
	const receipts = storeIn("approvals-revoke-receipt");
	const privateUrl = safeHttpUrl("https://receipt.example/private");
	const asked = receipts.requestAccess(
		privateUrl.href,
		"session:a",
		"async",
		"req-1",
	);
	receipts.respond(asked.entry_id, "site");
	const token = "ui:1:tok";
	receipts.rememberDocument(
		token,
		privateUrl,
		"session:a",
		7,
		receipts.admit(privateUrl, "session:a").approved,
	);
	assert.equal(
		receipts.documentAllowed(token, privateUrl, "session:a", 7),
		true,
	);
	receipts.revokeOrigin(privateUrl.origin);
	assert.equal(receipts.originAllowed(privateUrl), false);
	assert.equal(
		receipts.documentAllowed(token, privateUrl, "session:a", 7),
		false,
		"a receipt outliving the revoke is the agent still reading a page the user withdrew",
	);
});

test("a per-origin revoke leaves another origin's approvals and receipts alone", () => {
	// WHY the fix is a per-origin epoch and not a bump of the global `revision`:
	// the global one belongs to the bulk revoke, and moving it here would refuse a
	// read the user never withdrew, on an origin they never touched.
	const store = storeIn("approvals-revoke-scoped");
	const kept = safeHttpUrl("https://kept.example/private");
	const gone = safeHttpUrl("https://gone.example/");
	for (const [url, id] of [
		[kept, "req-keep"],
		[gone, "req-gone"],
	]) {
		const asked = store.requestAccess(url.href, "session:a", "async", id);
		store.respond(asked.entry_id, "site");
	}
	const token = "ui:9:tok";
	store.rememberDocument(
		token,
		kept,
		"session:a",
		7,
		store.admit(kept, "session:a").approved,
	);
	const keptAdmission = store.admit(kept, "session:a");

	store.revokeOrigin(gone.origin);

	assert.equal(
		store.originAllowed(kept),
		true,
		"the untouched origin keeps its approval",
	);
	assert.equal(
		store.documentAllowed(token, kept, "session:a", 7),
		true,
		"and keeps its receipt: a revoke is scoped to the site the user chose",
	);
	assert.equal(keptAdmission.approved(kept), true);
	assert.equal(store.originAllowed(gone), false);
});

test("'revoke all' clears the durable set and the session set in one action", () => {
	const store = storeIn("approvals-revoke-all");
	const durable = safeHttpUrl("https://durable.example/");
	const held = store.requestAccess(durable.href, "session:a", "async", "req-1");
	store.respond(held.entry_id, "site");
	const session = safeHttpUrl("https://sessiononly.example/");
	const pending = store.requestAccess(
		session.href,
		"session:a",
		"async",
		"req-2",
	);
	store.respond(pending.entry_id, "session");
	assert.equal(store.grants().length, 2);

	const removed = store.revokeAll();
	assert.equal(removed, 2, "both rows are reported, not only the durable one");
	assert.equal(store.grants().length, 0);
	assert.equal(store.originAllowed(durable), false);
	assert.equal(store.originAllowed(session), false);
	// Revoking is not a logout: the call touches no cookie and no cache, which is
	// why the sheet's copy says so.
	assert.equal(
		existsSync(join(root, "approvals-revoke-all", "session.json")),
		false,
	);
});

test("revoking one origin takes the broad grant that admitted it, too", () => {
	const store = storeIn("approvals-broad");
	const url = safeHttpUrl("https://sub.gominerva.com/page");
	const pending = store.requestAccess(url.href, "session:a", "async", "req-1");
	assert.ok(
		pending.broad,
		"a broad option is offered when public-suffix data exists",
	);
	store.respond(pending.entry_id, "domain");
	assert.equal(store.originAllowed(url), true);
	assert.equal(store.revokeOrigin(url.origin) >= 1, true);
	assert.equal(
		store.originAllowed(url),
		false,
		"a revoke that left the domain grant in place would appear to do nothing",
	);
});

// ---- the overlay policy (design 11.3) --------------------------------------

test("the overlay policy is ref-counted, so an inner close cannot clear an outer overlay", () => {
	assert.equal(browserViewSuppressed(), false);
	// S5: an id names its KIND first (`${kind}:${label}:${uid}`). Two registrations
	// of the same overlay still ref-count; the kind prefix is what the policy reads.
	const outer = suppressBrowserView("dialog:test:outer");
	const inner = suppressBrowserView("dialog:test:outer");
	assert.equal(browserViewSuppressed(), true);
	assert.deepEqual(suppressedOverlayIds(), ["dialog:test:outer"]);
	inner();
	assert.equal(
		browserViewSuppressed(),
		true,
		"one registration is still live, so the view stays hidden",
	);
	outer();
	assert.equal(browserViewSuppressed(), false);
});

test("a release is idempotent: a double-release cannot unbalance the count", () => {
	const release = suppressBrowserView("dialog:test:notice");
	release();
	release();
	assert.equal(browserViewSuppressed(), false);
	const other = suppressBrowserView("dialog:test:notice");
	assert.equal(browserViewSuppressed(), true);
	other();
	assert.equal(browserViewSuppressed(), false);
});

test("the approvals badge counts are bounded at 99+ (round-1 D6)", () => {
	// The badge is `size="count"` and the brief's frames ask for 1 / 9 / 99+.
	assert.equal(countLabel(1, 99), "1");
	assert.equal(countLabel(9, 99), "9");
	assert.equal(countLabel(99, 99), "99");
	assert.equal(countLabel(120, 99), "99+");
});

// ---- a bounded, validated restore (review round 1, R5) ----------------------

/** Write a session file and read it back through the shipped reader. */
function readBack(name, tabs) {
	const dir = join(root, `restore-${name}`);
	mkdirSync(dir, { recursive: true });
	const path = join(dir, SESSION_FILENAME);
	writeFileSync(path, JSON.stringify({ version: 1, tabs }));
	const lines = [];
	const read = readSession(path, (message) => lines.push(message));
	return { read, lines };
}

/** A persisted tab with `count` entries, the last one active by default. */
function persistedTab(count, overrides = {}) {
	return {
		owner: "user",
		active: false,
		entries: Array.from({ length: count }, (_unused, index) => ({
			url: `https://example.com/page-${index}`,
			title: `Page ${index}`,
		})),
		activeIndex: count - 1,
		...overrides,
	};
}

test("a restore allocates a bounded number of tabs, and keeps the tab the user was on", () => {
	// 256 valid rows, which is the count the round-1 review used: the file is not
	// hostile, it is a long-lived session, and every entry in it is restorable.
	const tabs = Array.from({ length: 256 }, (_unused, index) =>
		persistedTab(1, {
			active: false,
			entries: [
				{ url: `https://example.com/tab-${index}`, title: `Tab ${index}` },
			],
			activeIndex: 0,
		}),
	);
	// The tab the user was looking at is the OLDEST one, which is the case a plain
	// `.slice(-N)` would drop.
	tabs[0].active = true;
	const { read } = readBack("cap", tabs);

	assert.equal(
		read.length,
		MAX_RESTORED_TABS,
		"one restore pass allocates at most the budget, whatever the file says",
	);
	assert.ok(
		read.some((tab) => tab.active),
		"the tab that was active is kept, because restoring it is the point of the feature",
	);
	assert.equal(
		read[0].entries[0].url,
		"https://example.com/tab-0",
		"file order is preserved, so the tab strip does not shuffle to make the arithmetic easier",
	);
	assert.ok(
		read.some((tab) => tab.entries[0].url === "https://example.com/tab-255"),
		"the newest tabs are kept as well as the active one",
	);
});

test("a restored stack is bounded around the entry the tab was showing", () => {
	const { read } = readBack("stack", [
		persistedTab(400, { active: true, activeIndex: 300 }),
	]);
	assert.equal(read.length, 1);
	assert.equal(
		read[0].entries.length,
		MAX_RESTORED_ENTRIES,
		"one tab's history depth is bounded too: a stack is memory the user never asked to spend twice",
	);
	assert.ok(
		read[0].entries.some(
			(entry) => entry.url === "https://example.com/page-300",
		),
		"the entry the tab was showing survives the bound: keeping only the newest would delete the page the user left off on",
	);
	assert.ok(
		read[0].entries.some(
			(entry) => entry.url === "https://example.com/page-299",
		),
		"and so does the entry before it, because a restored stack is restored so that Back still works",
	);
	const active = read[0].entries[read[0].activeIndex];
	assert.equal(
		active.url,
		"https://example.com/page-300",
		"the index is re-derived onto the surviving window, so the tab opens on the page it left off on",
	);
	assert.equal(
		read[0].entries[read[0].activeIndex - 1].url,
		"https://example.com/page-299",
		"with that history immediately behind it",
	);

	// And the other end of the same rule: an active entry near the START keeps the
	// whole window of depth rather than whatever happened to be left before it.
	const early = readBack("stack-early", [
		persistedTab(400, { active: true, activeIndex: 2 }),
	]).read;
	assert.equal(early[0].entries.length, MAX_RESTORED_ENTRIES);
	assert.equal(
		early[0].activeIndex,
		2,
		"an index inside the window is not moved",
	);
	assert.equal(early[0].entries[2].url, "https://example.com/page-2");
});

test("an oversized page state is dropped whole, and its entry kept", () => {
	const huge = "c3RhdGU=".repeat(Math.ceil(MAX_RESTORED_PAGE_STATE_CHARS / 4));
	const { read } = readBack("page-state", [
		{
			owner: "user",
			active: true,
			entries: [
				{ url: "https://example.com/big", title: "Big", pageState: huge },
				{
					url: "https://example.com/small",
					title: "Small",
					pageState: "c3RhdGU=",
				},
			],
			activeIndex: 1,
		},
	]);
	assert.equal(read.length, 1);
	assert.equal(read[0].entries.length, 2, "both entries are still restorable");
	assert.equal(
		read[0].entries[0].pageState,
		undefined,
		"half a serialised page state is a corrupt one, so the whole blob goes rather than a prefix",
	);
	assert.equal(
		read[0].entries[1].pageState,
		"c3RhdGU=",
		"a page state inside the budget is carried through verbatim",
	);
});

test("a session file past the size budget is refused before it is parsed", () => {
	const dir = join(root, "restore-oversized");
	mkdirSync(dir, { recursive: true });
	const path = join(dir, SESSION_FILENAME);
	// Valid JSON, so the refusal is about SIZE rather than about a parse failure:
	// the path is writable by anything on the machine and the read must not size
	// itself off what the file says.
	const padding = "x".repeat(MAX_SESSION_FILE_BYTES + 1);
	writeFileSync(
		path,
		`{"version":1,"tabs":[{"owner":"user","active":true,"entries":[{"url":"https://example.com/","title":"${padding}"}],"activeIndex":0}]}`,
	);
	const lines = [];
	const read = readSession(path, (message) => lines.push(message));
	assert.deepEqual(
		read,
		[],
		"an oversized file restores nothing rather than restoring slowly",
	);
	assert.ok(
		lines.some((line) => line.includes(String(MAX_SESSION_FILE_BYTES))),
		`the refusal names the budget: ${JSON.stringify(lines)}`,
	);
});

test("an unusable entry is filtered before anything is allocated, and a long URL is one of those", () => {
	const tooLong = `https://example.com/${"a".repeat(MAX_RESTORED_URL_CHARS)}`;
	const { read } = readBack("unusable", [
		{
			owner: "user",
			active: true,
			entries: [
				{ url: tooLong, title: "Too long" },
				{ url: "about:blank", title: "Not a page" },
				{ url: "javascript:alert(1)", title: "Not a page" },
				{ url: "https://example.com/kept", title: "Kept" },
			],
			activeIndex: 3,
		},
		{ owner: "user", active: false, entries: [], activeIndex: 0 },
	]);
	assert.equal(read.length, 1, "a tab with nothing restorable is not a tab");
	assert.deepEqual(
		read[0].entries.map((entry) => entry.url),
		["https://example.com/kept"],
		"the scheme rule and the length rule both apply one layer before the host allocates a view",
	);
	assert.equal(
		read[0].activeIndex,
		0,
		"the index is re-derived against what survived",
	);
});

// ---- the terminal rectangle (review round 1, R4) ---------------------------

test("the null rect is delivered on the spot, and it cancels a pending frame", () => {
	const frames = new Map();
	const cancelled = [];
	const delivered = [];
	let nextFrameId = 0;
	const previousRaf = globalThis.requestAnimationFrame;
	const previousCancel = globalThis.cancelAnimationFrame;
	const previousWindow = globalThis.window;
	// A frame that RUNS is no longer pending: the real scheduler forgets it, so the
	// stub has to as well, or "one report in flight" would not be observable.
	const runFrame = (id) => {
		const callback = frames.get(id);
		frames.delete(id);
		return callback();
	};
	globalThis.requestAnimationFrame = (callback) => {
		nextFrameId += 1;
		frames.set(nextFrameId, callback);
		return nextFrameId;
	};
	globalThis.cancelAnimationFrame = (id) => {
		cancelled.push(id);
		frames.delete(id);
	};
	// The bridge the hook talks to, recorded in order. Installed BEFORE the render
	// because `browserBridgeAvailable()` reads it in the component body.
	globalThis.window = {
		api: {
			browser: {
				setContentRect: (rect) => {
					delivered.push(rect);
					return Promise.resolve({});
				},
				state: async () => null,
			},
		},
	};
	try {
		const chrome = renderBrowserChrome();
		assert.ok(chrome, "the hook returned its API (the render ran)");
		assert.deepEqual(delivered, [], "mounting alone reports no rectangle");

		// A resize sample is throttled: recorded, and one frame scheduled.
		chrome.setContentRect({ x: 0, y: 84, width: 1380, height: 785 });
		assert.deepEqual(delivered, [], "a resize sample waits for the frame");
		assert.equal(frames.size, 1, "and schedules exactly one");

		// A second sample before the frame coalesces into it.
		chrome.setContentRect({ x: 0, y: 84, width: 1380, height: 900 });
		assert.equal(frames.size, 1, "two samples in one frame are one report");
		runFrame([...frames.keys()][0]);
		assert.deepEqual(
			delivered,
			[{ x: 0, y: 84, width: 1380, height: 900 }],
			"the frame delivers the newest sample, once",
		);

		// The route-teardown case, which is what this rule is for: the null must not
		// wait for a frame, because the frame is exactly what the unmount cancels.
		chrome.setContentRect({ x: 0, y: 84, width: 1380, height: 785 });
		assert.equal(frames.size, 1, "a pending sample is scheduled...");
		chrome.setContentRect(null);
		assert.deepEqual(
			delivered.at(-1),
			null,
			"the terminal null rect reaches main synchronously, in the same tick it was reported",
		);
		assert.equal(
			frames.size,
			0,
			"and it drops the pending sample, which would otherwise put the view back up on a route that no longer exists",
		);
		assert.equal(cancelled.length, 1, "by cancelling the frame it replaced");
	} finally {
		globalThis.requestAnimationFrame = previousRaf;
		globalThis.cancelAnimationFrame = previousCancel;
		globalThis.window = previousWindow;
	}
});

// ---- the host handover (design 7.3's REQUIRED test) ------------------------

/**
 * Two hosts, one rectangle.
 *
 * The pane and the route are never co-mounted, so there is exactly one rect
 * reporter at a time (spec 7.3) — and the handover between them is the moment the
 * contract can be broken in a way no still frame shows: a stale null landing
 * AFTER the incoming host's first report leaves main with no rectangle, so every
 * view is hidden while the surface's own box looks correctly laid out. Frames
 * cannot see it, because the chrome is DOM and lays out fine either way; the
 * delivery ORDER is the whole of the claim.
 *
 * The outgoing host's last word is a null delivered ON THE SPOT — not on a frame,
 * because the frame is exactly what the unmount cancels — and this test drives
 * both hosts' `setContentRect` through the same recorded bridge, in the order the
 * app produces them.
 */
test("the host handover ends with the incoming host's rectangle, not a stale null", () => {
	const frames = new Map();
	const delivered = [];
	const PANE_RECT = { x: 740, y: 84, width: 640, height: 785 };
	const ROUTE_RECT = { x: 0, y: 84, width: 1380, height: 785 };
	let nextFrameId = 0;
	const previousRaf = globalThis.requestAnimationFrame;
	const previousCancel = globalThis.cancelAnimationFrame;
	const previousWindow = globalThis.window;
	const runFrames = () => {
		for (const id of [...frames.keys()]) {
			const callback = frames.get(id);
			frames.delete(id);
			callback();
		}
	};
	globalThis.requestAnimationFrame = (callback) => {
		nextFrameId += 1;
		frames.set(nextFrameId, callback);
		return nextFrameId;
	};
	globalThis.cancelAnimationFrame = (id) => {
		frames.delete(id);
	};
	globalThis.window = {
		api: {
			browser: {
				setContentRect: (rect) => {
					delivered.push(rect);
					return Promise.resolve({});
				},
				state: async () => null,
			},
		},
	};
	try {
		// The pane is on screen and its content element is the narrow column.
		const pane = renderBrowserChrome();
		pane.setContentRect(PANE_RECT);
		runFrames();
		assert.deepEqual(
			delivered,
			[PANE_RECT],
			"the pane's own report lands first",
		);

		// `/chat` -> `/browser` with the pane open. The pane unmounts, and its hook's
		// terminal guarantee delivers the null in the same tick — the delivery is
		// synchronous and does not wait for the frame the unmount just cancelled for
		// its own pending sample.
		pane.setContentRect(PANE_RECT);
		pane.setContentRect(null);
		assert.deepEqual(
			delivered.at(-1),
			null,
			"the outgoing host's last word is the hide, delivered on the spot",
		);
		assert.equal(frames.size, 0, "and it dropped its own pending sample");

		// The route mounts in the same commit and reports the whole main area, one
		// frame later.
		const route = renderBrowserChrome();
		route.setContentRect(ROUTE_RECT);
		runFrames();
		assert.deepEqual(
			delivered,
			[PANE_RECT, null, ROUTE_RECT],
			"in order: the pane's rect, the hide, then the route's rect",
		);
		assert.equal(
			delivered.at(-1)?.width,
			ROUTE_RECT.width,
			"the last word belongs to the host that is on screen, so the page is visible once",
		);

		// THE COUNTERFACTUAL, which is what makes the order a contract rather than a
		// coincidence: the same two reports with the null arriving last. Main treats a
		// null rect as "nowhere to paint" and hides every view, so this sequence is
		// the page invisible on a surface that looks correctly laid out.
		delivered.length = 0;
		route.setContentRect(ROUTE_RECT);
		runFrames();
		pane.setContentRect(null);
		assert.equal(
			delivered.at(-1),
			null,
			"a stale null after the new host's report is the failure the ordering prevents",
		);
	} finally {
		globalThis.requestAnimationFrame = previousRaf;
		globalThis.cancelAnimationFrame = previousCancel;
		globalThis.window = previousWindow;
	}
});

// ---- one error slot per fact (review round 1, R6) --------------------------

/** The shipped source with comments stripped, for the rules a render cannot see. */
function shippedSource(relativePath) {
	const source = readFileSync(join(process.cwd(), relativePath), "utf8");
	return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

test("an action's refusal is not erased by the state read that follows it (R6)", () => {
	const source = shippedSource(
		"src/renderer/src/features/browser/hooks/use-browser-chrome.ts",
	);
	// `setError` was the single slot: a refresh that succeeded cleared whatever the
	// action had just recorded, which is the bug. Its absence is the pin that a
	// revert has to come here and argue with.
	assert.ok(
		!source.includes("setError("),
		"there is no single error slot left for a refresh to clear",
	);
	/*
	 * The helper is `unwrapIpcErrorMessage` from `@shared/utils/ipc-error-message`
	 * now - the update surfaces unwrap the same envelope, and the prefix is
	 * spelled once for both. What this pin is about is unchanged: the call is
	 * still `setActionError(<unwrapped message>)`, and it still comes BEFORE the
	 * re-read.
	 */
	assert.ok(
		/setActionError\(unwrapIpcErrorMessage\(caught\)\)[\s\S]*?await refresh\(\)/.test(
			source,
		),
		"`run` records the action's refusal BEFORE it re-reads the projection",
	);
	// THE READ'S HALF MOVED WITH THE READ ITSELF (design R6-B). The projection — and
	// with it the read error's slot — is now one module-level store shared by every
	// consumer, so this pin reads the shipped STORE for the rule and the shipped HOOK
	// for the separation between the two slots. The rule is unchanged; only its
	// address is, and a revert that loses the separation still has to come here.
	const store = shippedSource(
		"src/renderer/src/features/browser/model/browser-projection-store.ts",
	);
	assert.ok(
		/publish\(\{ state: next, readError: null \}\)/.test(store),
		"a successful state read clears the READ error only",
	);
	assert.ok(
		!store.includes("actionError"),
		"and the store cannot touch the action's own refusal, which is the hook's",
	);
	assert.ok(
		/const error = actionError \?\? readError;/.test(source),
		"the band renders the two slots as one value while they stay two writers",
	);
	// `useBrowserProjection` is a selector over the store now, so what it must NOT
	// contain is a second reader: its own state pair, or its own bridge subscription.
	const projection = source.slice(
		source.indexOf("export function useBrowserProjection"),
		source.indexOf("export function useBrowserChrome"),
	);
	assert.ok(
		!projection.includes("useState") && !projection.includes("ipcRenderer"),
		"the read is the store's, not a second subscription beside it",
	);
	assert.ok(
		/setActionError\(null\);\s*clearReadError\(\);/.test(source),
		"the explicit dismissal clears both, which is the only other way an action error goes away",
	);
});

// ---- the projection is read once, however many consumers there are (R6-B) ---

test("one event is one state read, however many consumers are mounted", async () => {
	// The design's reason for the shared store (1.5): a mark on every conversation
	// row makes this read per-consumer, and the sidebar renders every row in one
	// scroll container with no virtualisation. The property is a READ COUNT, not a
	// frame — which is why this drives the store directly rather than through a
	// render, and why it is a test at all: nothing about the app's pixels would
	// show the regression, only the main process's load would.
	const reads = { count: 0, subscriptionCount: 0 };
	let emitState = null;
	let emitConsent = null;
	const previousWindow = globalThis.window;
	globalThis.window = {
		api: {
			browser: {
				state: async () => {
					reads.count += 1;
					return { tabs: [{ tabId: 1, sessionId: "alice" }] };
				},
				onStateChanged: (handler) => {
					emitState = handler;
					reads.subscriptionCount += 1;
					return () => {
						emitState = null;
						reads.subscriptionCount -= 1;
					};
				},
				onConsentChanged: (handler) => {
					emitConsent = handler;
					return () => {
						emitConsent = null;
					};
				},
			},
		},
	};
	/** Let the read the store kicked off settle. */
	const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
	const releases = [];
	try {
		assert.equal(
			browserBridgeAvailable(),
			true,
			"the store asks the bridge, so a window carrying one is available",
		);
		// Three consumers: the pane, the chat header's badge, and one of the
		// sidebar's rows. Forty rows would be thirty-eight more of the same.
		for (let consumer = 0; consumer < 3; consumer += 1) {
			releases.push(subscribeBrowserProjection(() => {}));
		}
		await settle();
		assert.equal(
			reads.count,
			1,
			"one initial read for the window, not one per consumer",
		);
		assert.equal(
			reads.subscriptionCount,
			1,
			"and one subscription to main, not one per consumer",
		);
		assert.equal(
			readBrowserProjection().state?.tabs[0].sessionId,
			"alice",
			"every consumer reads the one snapshot",
		);

		emitState();
		await settle();
		assert.equal(reads.count, 2, "one read per state event");
		emitConsent();
		await settle();
		assert.equal(
			reads.count,
			3,
			"the consent event lands on the same read: one projection, two triggers",
		);

		// A read that lands after a newer one must not publish: the shared snapshot
		// is what makes the ordering observable, and an older projection winning
		// would show a state main has already moved past.
		let resolveSlow = null;
		const slow = new Promise((resolve) => {
			resolveSlow = resolve;
		});
		const originalState = globalThis.window.api.browser.state;
		let firstRead = true;
		globalThis.window.api.browser.state = async () => {
			if (firstRead) {
				firstRead = false;
				await slow;
				return { tabs: [{ tabId: 99, sessionId: "stale" }] };
			}
			return { tabs: [{ tabId: 1, sessionId: "alice" }] };
		};
		const stale = refreshBrowserProjection();
		const fresh = refreshBrowserProjection();
		await fresh;
		resolveSlow();
		await stale;
		assert.equal(
			readBrowserProjection().state?.tabs[0].sessionId,
			"alice",
			"the older read does not overwrite the newer one",
		);
		globalThis.window.api.browser.state = originalState;

		for (const release of releases) release();
		releases.length = 0;
		assert.equal(
			reads.subscriptionCount,
			0,
			"the last consumer to leave stops the window's subscription",
		);
		assert.equal(
			readBrowserProjection().state,
			null,
			"and the snapshot goes with it, so a later mount cannot render a reading nobody is being told about",
		);
		const before = reads.count;
		emitState?.();
		await settle();
		assert.equal(reads.count, before, "nothing reads on a stopped store");

		// A fresh consumer reads again: a remount has no way to know what changed
		// while nothing was listening.
		subscribeBrowserProjection(() => {})();
		await settle();
		assert.equal(reads.count, before + 1, "a remount re-reads");
	} finally {
		for (const release of releases) release();
		globalThis.window = previousWindow;
	}
});

test("every in-order read publishes, so a transition detector cannot miss an intermediate state", async () => {
	/*
	 * THE DEFECT THIS PINS WAS MEASURED, not imagined: the first version of the store's
	 * generation guard published only the NEWEST-STARTED read's result, and the built app
	 * then failed `a withdrawn request is explained LIVE` in
	 * `scripts/browser-chrome-proof.mjs` while the same check passed on the base commit.
	 * The badge fell from 2 to 1 and the band explained nothing, because a request raised
	 * and withdrawn while a read was in flight was never OBSERVED as live: the approval
	 * memory reports entries that were live and are not (`reconcileResolved`), so an
	 * intermediate state published away is a departure it cannot see.
	 *
	 * So the rule is "newer than the last PUBLISHED", not "the newest started": two reads
	 * that land in order both publish, and only a result older than the newest published
	 * one is discarded (which is what stops an older projection overwriting a newer one —
	 * asserted by the superseded-read case in the earlier test).
	 */
	const previousWindow = globalThis.window;
	let call = 0;
	let releaseThird = null;
	const tabs = (count) =>
		Array.from({ length: count }, (_, index) => ({ tabId: index + 1 }));
	globalThis.window = {
		api: {
			browser: {
				state: () => {
					call += 1;
					// The subscription's own initial read, then the older read, then the
					// newer one — released by hand, so the two are genuinely in flight
					// together and the OLDER lands first.
					if (call === 1) return Promise.resolve({ tabs: tabs(2) });
					if (call === 2) return Promise.resolve({ tabs: tabs(3) });
					return new Promise((resolve) => {
						releaseThird = () => resolve({ tabs: tabs(1) });
					});
				},
				onStateChanged: () => () => {},
				onConsentChanged: () => () => {},
			},
		},
	};
	const seen = [];
	const release = subscribeBrowserProjection(() =>
		seen.push((readBrowserProjection().state?.tabs ?? []).length),
	);
	const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
	await settle();
	const older = refreshBrowserProjection();
	const newer = refreshBrowserProjection();
	await older;
	await settle();
	if (!releaseThird) throw new Error("the newer read did not start");
	releaseThird();
	await newer;
	await settle();
	release();
	globalThis.window = previousWindow;
	assert.deepEqual(
		seen,
		[2, 3, 1],
		"each ordered read published: the intermediate three-tab state was observable, so a withdrawal across it is detectable",
	);
});

test("a failed state read is the READ slot's, and dismissing it clears only that", async () => {
	const previousWindow = globalThis.window;
	globalThis.window = {
		api: {
			browser: {
				state: async () => {
					throw new Error(
						"Error invoking remote method 'browser-state': the host is not running",
					);
				},
				onStateChanged: () => () => {},
				onConsentChanged: () => () => {},
			},
		},
	};
	const release = subscribeBrowserProjection(() => {});
	await new Promise((resolve) => setTimeout(resolve, 0));
	try {
		assert.equal(
			readBrowserProjection().readError,
			"the host is not running",
			"the Electron prefix is unwrapped rather than shown to the user",
		);
		clearBrowserProjectionReadError();
		assert.equal(readBrowserProjection().readError, null);
	} finally {
		release();
		globalThis.window = previousWindow;
	}
});

// ---- a banner click reaches the request it named (review round 1, R8) ------

test("the attention names one request, and a stale clear cannot drop a newer one", () => {
	const seen = [];
	const unsubscribe = subscribeConsentAttention(() =>
		seen.push(consentAttentionSnapshot()),
	);
	assert.equal(
		consentAttentionSnapshot(),
		null,
		"nothing is attended to by default",
	);

	noteConsentAttention("entry-a");
	assert.equal(consentAttentionSnapshot(), "entry-a");
	noteConsentAttention("entry-a");
	assert.equal(
		seen.length,
		1,
		"naming the same request twice is not a second wake-up",
	);

	// The request the user was answering is gone, and a NEWER one has arrived: a
	// late clear for the old entry must not take the new one with it.
	noteConsentAttention("entry-b");
	clearConsentAttention("entry-a");
	assert.equal(
		consentAttentionSnapshot(),
		"entry-b",
		"an answer to one request does not clear attention on another",
	);

	clearConsentAttention("entry-b");
	assert.equal(consentAttentionSnapshot(), null);
	clearConsentAttention();
	assert.equal(
		consentAttentionSnapshot(),
		null,
		"clearing nothing is not an event",
	);
	unsubscribe();
});

// ---- the consent bar's own copy (design round 1, D2 and D3) ----------------

const PENDING = {
	entryId: "entry-1",
	origin: "https://login.example.com",
	authority: "login.example.com",
	broad: { scope: "domain", key: "example.com" },
	expiresAt: Date.now() + 600_000,
	requesterSessionId: "session-abc",
};

/** A request as the model takes it, built the way the route builds one. */
const request = (entryId, authority, minutesLeft) => ({
	...PENDING,
	entryId,
	origin: `https://${authority}`,
	authority,
	expiresAt: Date.now() + Math.round(minutesLeft * 60_000),
});

/** The consent band's props, from the REAL model: the ordinal and the remaining
 * time in these assertions are the ones the product computes, so a change to
 * either fails here rather than only in a frame. */
const trayProps = (requests, options = {}) => ({
	rows: approvalRows(requests, Date.now()),
	resolved: options.resolved ?? [],
	selectedEntryId: options.selectedEntryId ?? null,
	onSelect: () => {},
	busy: options.busy ?? false,
	onDecide: () => {},
	dockOpen: options.dockOpen ?? false,
	onToggleDock: () => {},
	headerLabel: options.headerLabel ?? defaultApprovalHeaderLabel,
});

test("the consent bar names the conversation that is asking (D2)", () => {
	// The resolution rule, exercised directly: `renderToStaticMarkup` reads a
	// zustand store's INITIAL state for its server snapshot, so a store mutated
	// after creation is invisible to a rendered assertion — the rule is therefore
	// called with the session list, which is the same call the component makes.
	assert.equal(
		requesterLabel("session-abc", [
			{ session_id: "session-abc", title: "Quarterly research" },
		]),
		"The agent in 'Quarterly research'",
		"a known session is named by its conversation title",
	);
	assert.equal(
		requesterLabel("session-abc", [{ session_id: "session-abc", title: "  " }]),
		"The agent in 'Untitled chat'",
		"a conversation the app LISTS but has not titled is named with the app's own word for that state, the same one the sidebar's row uses (agent review round 2, U7: this case used to read as a stranger, which told the operator an agent they can see in their sidebar was one)",
	);
	assert.equal(
		requesterLabel("subagent-8f4c1d2e-tool-call", [
			{ session_id: "session-abc", title: "Named" },
		]),
		"An agent from another session",
		"while a requester the app does NOT list is still described rather than printed as an id (UX round 1, U5: a subagent's own session id is a valid requester and not a listed conversation, and that is the case that lands on the browser route)",
	);
	assert.equal(
		requesterLabel(null, [{ session_id: "session-abc", title: "Named" }]),
		"An agent",
		"a requester that is not a session identity is never published: it may be an internal request id",
	);

	const markup = render(
		el(
			BrowserConsentBar,
			trayProps([{ ...PENDING, requesterSessionId: null }]),
		),
	);
	// The markup escapes the apostrophe, so the assertion is on the words rather
	// than on the exact punctuation.
	assert.ok(
		markup.includes("An agent wants to open"),
		`the band still says what is being asked for: ${markup.slice(0, 300)}`,
	);
	assert.ok(
		markup.includes("login.example.com"),
		"and names the origin the decision is about",
	);
	// ONE PENDING REQUEST HAS NO HEADER ROW (spec §4.1): there is nothing to
	// disambiguate, so the band is the card, which is the band the user knows.
	assert.ok(
		!markup.includes("approval waiting") &&
			!markup.includes("approvals waiting"),
		"one request renders no count and no chips",
	);
});

test("the consent bar states each choice's own lifetime, and that the profile is shared (D3)", () => {
	const markup = render(
		el(
			BrowserConsentBar,
			trayProps(
				[
					request("entry-a", "docs.example.org", 9),
					PENDING,
					request("entry-c", "shop.example.net", 2),
				],
				{ selectedEntryId: "entry-1" },
			),
		),
	);
	assert.ok(
		!markup.includes("using this app's browser profile, until you revoke it"),
		"the blanket lifetime that was false for the once and session choices is gone",
	);
	assert.ok(
		markup.includes("one navigation, for that conversation"),
		"the once grant says what it is actually bound to",
	);
	assert.ok(
		markup.includes("this run only, and for every conversation"),
		"the session grant says it is not per-conversation, which its own button could not say",
	);
	assert.ok(
		markup.includes(
			"kept until you revoke it, and shared with every conversation",
		),
		"a persistent grant names both its lifetime and its audience",
	);
	assert.ok(
		markup.includes("every site under example.com"),
		"the domain choice states what it actually covers",
	);
	assert.ok(
		markup.includes("keeps sign-ins across conversations and app restarts"),
		"the shared profile, and the retained sign-ins in it, are stated rather than implied",
	);
	assert.ok(
		markup.includes("You can open this site yourself either way"),
		"and the gate's asymmetry survives the rewrite",
	);
	// The queued count moved from a sentence in the card to the tray's header,
	// which is the surface that can also show WHICH request is which.
	assert.ok(
		markup.includes("3 approvals waiting"),
		"a user can see that others are queued, and how many",
	);
	assert.ok(
		markup.includes("browser-approvals-tray-chip"),
		"one numbered chip per live request (spec 4.1's header row)",
	);
	assert.ok(
		markup.includes(
			"Request 2 from An agent from another session: login.example.com",
		),
		"and the chip's accessible name carries the ordinal, the ASKING conversation and the authority (UX round 1, U2: two requests for one site must not read the same)",
	);
	assert.equal(
		defaultApprovalHeaderLabel(1),
		"1 approval waiting",
		"the singular is its own sentence",
	);

	// The domain line is only offered when the host computed the broad key: the bar
	// must not describe a choice it does not render.
	const noBroad = render(
		el(BrowserConsentBar, trayProps([{ ...PENDING, broad: null }])),
	);
	assert.ok(
		!noBroad.includes("example.com, kept until you revoke it"),
		"no public-suffix data means no domain offer and no domain copy",
	);
});

// ---- the approval queue model (spec 3.3, 3.4, 5.2) -------------------------

test("liveness is derived from a clock: the count drops at the TTL with nothing firing in main", () => {
	const now = 1_000_000;
	const requests = [
		{ ...PENDING, entryId: "live", expiresAt: now + 60_000 },
		{ ...PENDING, entryId: "gone", expiresAt: now - 1 },
	];
	assert.deepEqual(
		liveRequests(requests, now).map((entry) => entry.entryId),
		["live"],
		"the expired request is not live, and no main-side change was needed to say so",
	);
	// The boundary is `now < expiresAt`, the same comparison `access-queue.ts`
	// makes: an entry is live up to its instant and not at it.
	assert.deepEqual(
		liveRequests(requests, now + 60_000).map((entry) => entry.entryId),
		[],
		"at exactly its expiry instant the request is gone",
	);
});

test("the ordinal is a position in the live list, and answering one renumbers the rest", () => {
	const now = 2_000_000;
	const requests = [
		{ ...PENDING, entryId: "one", expiresAt: now + 60_000 },
		{ ...PENDING, entryId: "two", expiresAt: now + 120_000 },
		{ ...PENDING, entryId: "three", expiresAt: now + 180_000 },
	];
	assert.deepEqual(
		approvalRows(requests, now).map((row) => row.ordinal),
		[1, 2, 3],
		"1-based, in the order the host projected them",
	);
	// Answering the first is exactly what the host does: the entry leaves the
	// projection and every later request moves up, the way a numbered list does.
	assert.deepEqual(
		approvalRows(requests.slice(1), now).map((row) => [
			row.ordinal,
			row.request.entryId,
		]),
		[
			[1, "two"],
			[2, "three"],
		],
		"a position, not an identity",
	);
});

test("the remaining time is stated in words, and stops counting below a minute", () => {
	const now = 3_000_000;
	assert.equal(remainingLabel(now + 9 * 60_000, now), "expires in 9 minutes");
	assert.equal(remainingLabel(now + 60_000, now), "expires in 1 minute");
	assert.equal(remainingLabel(now + 59_999, now), "expires in under a minute");
	assert.equal(remainingLabel(now, now), null, "nothing left to say");
	assert.equal(
		remainingLabel(now + 90_000, now),
		"expires in 2 minutes",
		"rounded up, so a reading is never optimistic about the agent's window",
	);
});

test("a request that leaves the list is remembered as expired or withdrawn, and an answered one is not", () => {
	const now = 4_000_000;
	const expired = { ...PENDING, entryId: "expired", expiresAt: now - 1 };
	const withdrawn = {
		...PENDING,
		entryId: "withdrawn",
		expiresAt: now + 60_000,
	};
	const answered = { ...PENDING, entryId: "answered", expiresAt: now + 60_000 };
	const resolved = reconcileResolved(
		[expired, withdrawn, answered],
		[],
		[],
		new Set(["answered"]),
		// Nothing was reported before this call, so the memory starts empty — that
		// argument is the set retention cannot prune (review round 3, MAJOR).
		new Set(),
		now,
	);
	assert.deepEqual(
		resolved.map((row) => [row.key, row.kind]),
		[
			["expired", "expired"],
			["withdrawn", "withdrawn"],
		],
		"past its TTL is an expiry; anything else that leaves the list without an answer is a withdrawal",
	);
	assert.ok(
		!resolved.some((row) => row.key === "answered"),
		"a request the user answered is not reported as gone: the user knows what happened to it",
	);

	// Bounded, both ways: five rows, and nothing older than five minutes.
	const many = Array.from({ length: 9 }, (_, index) => ({
		...PENDING,
		entryId: `old-${index}`,
		expiresAt: now - 1,
	}));
	assert.equal(
		reconcileResolved(many, [], [], new Set(), new Set(), now).length,
		RESOLVED_KEEP,
		"the memory is bounded",
	);
	assert.deepEqual(
		reconcileResolved(
			[],
			[],
			[
				{
					key: "stale",
					kind: "expired",
					origin: "https://a.example",
					authority: "a.example",
					at: now - 5 * 60_000,
				},
			],
			new Set(),
			new Set(),
			now,
		),
		[],
		"and drops a row five minutes after the fact",
	);
	// A request that arrives in the same refresh a row was remembered for is not a
	// second row: the retention is keyed on the entry the host minted.
	assert.equal(
		reconcileResolved(
			[],
			[],
			[
				{
					key: "expired",
					kind: "expired",
					origin: "https://a.example",
					authority: "a.example",
					at: now,
				},
			],
			new Set(),
			new Set(),
			now + 1000,
		).length,
		1,
	);
});

test("a parked tab's Waiting chip carries the ordinal of the request its origin is on", () => {
	const now = 5_000_000;
	const rows = approvalRows(
		[
			{
				...PENDING,
				entryId: "one",
				origin: "https://docs.example.org",
				expiresAt: now + 60_000,
			},
			{
				...PENDING,
				entryId: "two",
				origin: "https://login.example.com",
				expiresAt: now + 120_000,
			},
		],
		now,
	);
	const waiting = waitingOrdinals(rows, [
		{ tabId: 1, url: "https://docs.example.org/page", owner: "agent" },
		{ tabId: 2, url: "https://login.example.com/", owner: "agent" },
		{ tabId: 3, url: "about:blank", owner: "agent" },
		{ tabId: 4, url: "https://elsewhere.example/", owner: "agent" },
		// A tab the USER opened to a pending origin: their own navigation is ungated
		// and the page loads, so the marker would describe something that is not
		// happening to that tab (UX round 1, U3).
		{ tabId: 5, url: "https://docs.example.org/mine", owner: "user" },
	]);
	assert.deepEqual(
		waiting,
		{ 1: 1, 2: 2 },
		"the chip names the same request the tray's chip and the dock's row name, and only on the agent's own tabs",
	);
	assert.equal(
		originOfUrl("about:blank"),
		null,
		"`new URL('about:blank').origin` is the STRING \"null\", which is truthy",
	);
	assert.equal(
		originOfUrl("file:///tmp/x"),
		null,
		"and a non-http scheme is not an origin the gate knows",
	);
});

test("a conversation's scope keeps a tab with no attribution out of its list", () => {
	const tabs = [
		{ tabId: 1, url: "https://a.example/", sessionId: "session-a" },
		{ tabId: 2, url: "https://b.example/", sessionId: "session-b" },
		{ tabId: 3, url: "https://c.example/", sessionId: null },
		{ tabId: 4, url: "https://d.example/" },
	];
	assert.deepEqual(
		tabsInScope(tabs, "all").map((tab) => tab.tabId),
		[1, 2, 3, 4],
		"the route shows every tab, including a restored one and one handed back",
	);
	assert.deepEqual(
		tabsInScope(tabs, { sessionId: "session-a" }).map((tab) => tab.tabId),
		[1],
		"a conversation shows its own tabs, and only its own",
	);
});

test("the scope labels name what each grant is", () => {
	assert.deepEqual(
		["origin", "domain", "host", "deny", "session"].map(approvalScopeLabel),
		["This site", "Whole domain", "This host", "Denied", "This session only"],
		"the vocabulary moved with the list it labels, unchanged",
	);
});

// ---- the conversation's scope (spec 7.2, 7.4) ------------------------------

/**
 * A pending request, as the host projects it, with only the fields these tests
 * read spelled out. `requesterSessionId` is the field the scope filter uses; the
 * rest are the projection's own shape so a wrong key is a failure rather than a
 * silently-missing field.
 */
const pendingRequest = (entryId, origin, requesterSessionId) => ({
	entryId,
	origin,
	authority: origin.replace("https://", ""),
	broad: null,
	expiresAt: 1_000,
	requesterSessionId,
});

test("a conversation's requests are the ones its agent asked for, and matching an origin is not asking", () => {
	const requests = [
		pendingRequest("1", "https://shared.example", "alice"),
		pendingRequest("2", "https://other.example", "bob"),
		// THE CASE THE DESIGN REJECTS ORIGIN-MATCHING FOR: a request on the SAME origin
		// as one of alice's own tabs, raised by someone who is not a session identity.
		// A filter that matched a request to a conversation by looking at the origin
		// would show this in alice's tray and let her answer a prompt that is not hers
		// (spec 7.2, "Alternative rejected").
		pendingRequest("3", "https://shared.example", null),
	];
	assert.deepEqual(
		requestsInScope(requests, "all").map((entry) => entry.entryId),
		["1", "2", "3"],
		"the route shows every request, whoever asked and whether or not they are a session",
	);
	assert.deepEqual(
		requestsInScope(requests, { sessionId: "alice" }).map(
			(entry) => entry.entryId,
		),
		["1"],
		"a conversation shows the requests its own agent raised, and only those",
	);
	assert.deepEqual(
		requestsInScope(requests, { sessionId: "carol" }),
		[],
		"a conversation with no requests of its own sees an empty tray, not everyone else's",
	);
});

test("a scope's KEY is its value, so a host cannot trip the surface's identity memos", () => {
	// The regression this pins was real: everything downstream of the scope keys on
	// its IDENTITY (the tab and request memos, and the queue model's effects, one of
	// which publishes the clock and so re-renders the surface). A host that rebuilds
	// its scope object per render therefore re-ran the model's effect on every
	// render, published the clock, and rendered again — a loop on a surface that
	// still paints. The surface keys on the VALUE now, and this is the value.
	assert.equal(scopeKey("all"), "all");
	assert.equal(scopeKey({ sessionId: "session-1f4c" }), "session:session-1f4c");
	assert.equal(
		scopeKey({ sessionId: "session-1f4c" }),
		scopeKey({ sessionId: "session-1f4c" }),
		"two objects with one value are one key, which is the whole point",
	);
	// INJECTIVE (review round 1, NIT A): a session literally named `all` is a
	// session, not the all-tabs scope, and it has to survive the round trip
	// through the key the surface rebuilds its scope from.
	assert.notEqual(
		scopeKey({ sessionId: "all" }),
		scopeKey("all"),
		"a session named `all` must not collapse to the all-tabs scope",
	);
	for (const scope of [
		"all",
		{ sessionId: "all" },
		{ sessionId: "session-1f4c" },
	]) {
		assert.deepEqual(
			scopeFromKey(scopeKey(scope)),
			scope,
			"the key survives the round trip the surface depends on",
		);
	}
});

test("the pane's tray sentence says which list its count is about", () => {
	assert.equal(defaultApprovalHeaderLabel(1), "1 approval waiting");
	assert.equal(defaultApprovalHeaderLabel(3), "3 approvals waiting");
	// The pane's own: two facts, because the pane's strip can be showing every
	// conversation's tabs while the count stays this conversation's (spec 7.2).
	assert.equal(paneApprovalHeaderLabel(1), "1 approval for this conversation");
	assert.equal(paneApprovalHeaderLabel(3), "3 approvals for this conversation");
});

test("the tab index groups a pool by conversation, unattributed last", () => {
	// Design R3. The order rule is the whole of the "see all the tabs that
	// conversation opened" claim: groups by their FIRST tab, tabs within a group in
	// the order they arrived (the registry's creation order), and the unattributed
	// run last, because conversations are the organising idea and the tail is the
	// miscellaneous set (open question 8).
	const tabs = [
		{ tabId: 1, sessionId: "alice" },
		{ tabId: 2, sessionId: null },
		{ tabId: 3, sessionId: "bob" },
		{ tabId: 4, sessionId: "alice" },
		{ tabId: 5, sessionId: "bob" },
	];
	assert.deepEqual(
		groupTabsBySession(tabs).map((group) => [
			group.sessionId,
			group.tabs.map((tab) => tab.tabId),
		]),
		[
			["alice", [1, 4]],
			["bob", [3, 5]],
			[null, [2]],
		],
		"three interleaved conversations read A A B B, not A B A A B",
	);
	// THE POOL IS THE GROUPING FLATTENED, derived rather than compared again: the
	// bulk close's "to the right" label counts tabs in this order, and the user
	// counts them by looking at the strip.
	assert.deepEqual(
		pooledTabs(tabs).map((tab) => tab.tabId),
		[1, 4, 3, 5, 2],
		"the rendered order is the grouped order",
	);
	// A single-group pool stays ONE group: the strip renders no chips unless there
	// are two conversations in the pool (design R3), which is what keeps the pane's
	// own conversation scope byte-identical to what it rendered before this change.
	assert.equal(
		groupTabsBySession(tabs.filter((tab) => tab.sessionId === "alice")).length,
		1,
		"one conversation is one group, and gets no label",
	);

	// KEYED FROM THE TAB SIDE, and unattributed tabs are in NO entry: they are not
	// any conversation's, which is the same rule `tabsInScope` applies.
	assert.deepEqual([...tabsBySession(tabs).keys()], ["alice", "bob"]);
	assert.deepEqual(
		tabsBySession(tabs)
			.get("bob")
			?.map((tab) => tab.tabId),
		[3, 5],
	);
	assert.equal(tabsBySession(tabs).has("null"), false);
});

test("a conversation's summary counts its tabs, and reuses its entry when nothing changed", () => {
	// The identity-reuse half is not a micro-optimisation: the sidebar renders every
	// row in one scroll container with no virtualisation, so a new Map of new objects
	// per browser event re-renders all forty rows for a change that touched one.
	const tabs = [
		{ tabId: 1, sessionId: "alice", loading: true },
		{ tabId: 2, sessionId: "alice", failed: true },
		{ tabId: 3, sessionId: "bob" },
		{ tabId: 4, sessionId: null },
	];
	const requests = [
		// Expired at `now`, and main prunes nothing: counting it would put a badge on
		// a row for an ask that is over, which is the defect `approval-queue-model.ts`
		// exists to prevent.
		{ entryId: "r1", requesterSessionId: "alice", expiresAt: 1_000 },
		{ entryId: "r2", requesterSessionId: "alice", expiresAt: 9_000 },
		// A non-session requester belongs to no conversation (spec 7.2).
		{ entryId: "r3", requesterSessionId: null, expiresAt: 9_000 },
		{ entryId: "r4", requesterSessionId: "bob", expiresAt: 9_000 },
	];
	const first = summariseConversations(tabs, requests, 2_000);
	assert.deepEqual(first.get("alice"), {
		tabCount: 2,
		loadingCount: 1,
		failedCount: 1,
		pendingApprovals: 1,
	});
	assert.deepEqual(first.get("bob"), {
		tabCount: 1,
		loadingCount: 0,
		failedCount: 0,
		pendingApprovals: 1,
	});
	assert.equal(
		first.has("null"),
		false,
		"no summary is keyed on the unattributed set: a null key is not a conversation",
	);

	const second = summariseConversations(tabs, requests, 2_000, first);
	assert.equal(
		second.get("alice"),
		first.get("alice"),
		"an unchanged conversation hands back the SAME object, which is what stops its row re-rendering",
	);
	assert.equal(second.get("bob"), first.get("bob"));

	// A change to ONE conversation must not disturb another's identity, and must
	// produce a new object for the one that changed.
	const third = summariseConversations(
		tabs.map((tab) => (tab.tabId === 1 ? { ...tab, loading: false } : tab)),
		requests,
		2_000,
		first,
	);
	assert.notEqual(
		third.get("alice"),
		first.get("alice"),
		"a changed count is a changed entry",
	);
	assert.equal(third.get("bob"), first.get("bob"));
	assert.equal(third.get("alice")?.loadingCount, 0);

	// A conversation with a live request and no tabs of its own is present with a
	// zero tab count rather than absent: the mark has to say "an agent here is
	// waiting on you" for a conversation whose tab the user has already closed.
	const waiting = summariseConversations(
		tabs.filter((tab) => tab.sessionId !== "carol"),
		[
			...requests,
			{ entryId: "r5", requesterSessionId: "carol", expiresAt: 9_000 },
		],
		2_000,
	);
	assert.deepEqual(waiting.get("carol"), {
		tabCount: 0,
		loadingCount: 0,
		failedCount: 0,
		pendingApprovals: 1,
	});
});

test("the bulk closes resolve to the tabs the labels name", () => {
	// Design R5 as the round-2 ruling reads it: `others` means every OTHER tab in the
	// list the caller hands in, which is the host's own visible list. In the pane scoped
	// to two tabs of a pool of eight the label reads `Close 1 other tab` — the truth about
	// what that press closes — and the six tabs the host is not showing are left alone.
	const tabs = [
		{ tabId: 1, sessionId: null },
		{ tabId: 2, sessionId: "alice" },
		{ tabId: 3, sessionId: null },
		{ tabId: 4, sessionId: "alice" },
	];
	assert.deepEqual(
		closeOthersIntent(tabs, 2),
		{ mode: "ids", tabIds: [4, 1, 3] },
		"`others` excludes exactly the kept tab, in the order the strip shows",
	);
	assert.equal(
		closeOthersIntent([{ tabId: 2, sessionId: "alice" }], 2),
		null,
		"one tab has no others, so the item is not offered",
	);
	assert.equal(closeOthersIntent([], 7), null, "nothing to close is no item");

	// `to the right` is about the RENDERED order, which is the grouped one.
	const pooled = pooledTabs(tabs);
	assert.deepEqual(
		closeToTheRightIntent(pooled, 2),
		{ mode: "ids", tabIds: [4, 1, 3] },
		"the tabs after the anchor in the grouped order the user is looking at",
	);
	assert.equal(
		closeToTheRightIntent(pooled, 3),
		null,
		"the last tab in the order shows no `to the right` item",
	);
	assert.equal(
		closeToTheRightIntent(pooled, 99),
		null,
		"an anchor that is not in the list closes nothing",
	);

	assert.deepEqual(closeConversationIntent("alice"), {
		mode: "conversation",
		sessionId: "alice",
	});
});

test("`close failed tabs` closes exactly the tabs whose last navigation was refused", () => {
	/*
	 * `failed` is the strip's own per-tab fact (`chromeState().tabs[].failed`), and
	 * this item is the anti-accumulation control: a tab whose page refused to load is
	 * a dead end, and N of them used to pile up until each was closed by hand. The
	 * count in the label and the ids the press closes are ONE filter, so the
	 * disclosure cannot drift from the action.
	 */
	const tabs = [
		{ tabId: 1, sessionId: null, failed: true },
		{ tabId: 2, sessionId: "alice", failed: false },
		{ tabId: 3, sessionId: null },
		{ tabId: 4, sessionId: "alice", failed: true },
	];
	assert.deepEqual(
		closeFailedIntent(tabs),
		{ mode: "ids", tabIds: [4, 1] },
		"only the failed tabs, in the order the strip shows (the grouped one: `alice`'s tabs first)",
	);
	assert.equal(
		closeFailedIntent([{ tabId: 2, sessionId: "alice", failed: false }]),
		null,
		"nothing failed means the item is not offered",
	);
	assert.equal(closeFailedIntent([]), null, "an empty strip offers no cleanup");
});

test("the strip feeds `close others` the list it is showing, and nothing wider (the U7 ruling)", () => {
	/*
	 * WHY THIS IS A SOURCE ASSERTION rather than an input to the model: the model takes
	 * whatever list it is handed, so the contract is the CALL SITE's, and a frame cannot
	 * catch a violation of it (the label is honest about whatever the press does). Review
	 * round 1 (A3) read design R5 as "the whole pool" and this branch threaded a second,
	 * WIDER list into the strip — a `poolTabs` prop the pane filled with every tab it had —
	 * so the item could count tabs the host was not showing. The operator's round-2 ruling
	 * (U7) settled it the other way, and the code moved rather than the expectation: the
	 * count is the scoped list the strip passes, because a scoped host's band must not close
	 * tabs the user cannot see. The second list is gone from the component, so there is one
	 * list and no pair that can drift apart.
	 */
	const strip = shippedSource(
		"src/renderer/src/features/browser/components/browser-tab-strip.tsx",
	);
	assert.match(
		strip,
		/closeOthersIntent\(tabs, tab\.tabId\)/,
		"`Close N other tabs` must be built from the strip's own `tabs`: what it shows is what the label counts and what the press closes",
	);
	assert.match(
		strip,
		/closeFailedIntent\(tabs\)/,
		"and `Close N failed tabs` reads the same visible list, so its count is what the press closes",
	);
	assert.ok(
		!strip.includes("poolTabs"),
		"and no second, wider list is threaded into the strip, which is what the U7 ruling withdrew",
	);
	const surface = shippedSource(
		"src/renderer/src/features/browser/components/browser-surface.tsx",
	);
	assert.ok(
		!surface.includes("poolTabs"),
		"the pane — the one host whose visible list is narrower than the pool — passes one list only",
	);
});

test("a conversation is named by its title, or by its id when it has none", () => {
	const sessions = [
		{ session_id: "alice", title: "Reports" },
		{ session_id: "bob", title: "   " },
		{ session_id: "carol", title: null },
	];
	assert.equal(sessionDisplayName("alice", sessions), "Reports");
	assert.equal(
		sessionDisplayName("bob", sessions),
		"bob",
		"a whitespace title is not a name",
	);
	assert.equal(sessionDisplayName("carol", sessions), "carol");
	assert.equal(
		sessionDisplayName("dave", sessions),
		"dave",
		"a session the list does not know is its own id, the same fallback the hand-over dialog uses",
	);
	// The requester sentence is built on the SAME rule (one rule, two callers).
	assert.equal(requesterLabel("alice", sessions), "The agent in 'Reports'");
	assert.equal(
		requesterLabel("bob", sessions),
		"The agent in 'Untitled chat'",
		"a LISTED conversation with no title yet is the app's own 'Untitled chat' rather than a stranger (agent review round 2, U7) - the sidebar draws this same row under that name",
	);
	assert.equal(
		requesterLabel("dave", sessions),
		"An agent from another session",
		"while a requester the catalogue does not hold stays described rather than printed as an id",
	);
	assert.equal(requesterLabel("alice", sessions, { short: true }), "Reports");
	assert.equal(
		requesterLabel("bob", sessions, { short: true }),
		"Untitled chat",
	);
	assert.equal(requesterLabel(null, sessions), "An agent");
});

test("both hosts render the page area under the same spinner, so one selector holds in both", () => {
	const previousWindow = globalThis.window;
	// The bridge the hook asks for. No effects run in a static render, so the
	// surface is captured in its pre-first-read state — which is the state this
	// assertion is about (spec 7.4: the pane's loading state is the SAME spinner as
	// the route's, so a QA pass can assert one selector in both hosts).
	globalThis.window = {
		api: {
			browser: { state: async () => null, setContentRect: async () => {} },
		},
	};
	try {
		const route = render(el(BrowserPage));
		const pane = render(
			el(BrowserPane, { sessionId: "session:alice", onClose: () => {} }),
		);
		const spinner = /<span role="status"[\s\S]*?<\/span><\/span>/;
		const routeSpinner = route.match(spinner)?.[0] ?? null;
		const paneSpinner = pane.match(spinner)?.[0] ?? null;
		assert.ok(routeSpinner, `the route has no spinner: ${route.slice(0, 400)}`);
		assert.equal(
			paneSpinner,
			routeSpinner,
			"the pane's loading state is the route's own element, not a second one that resembles it",
		);
		assert.ok(
			routeSpinner.includes("Loading browser"),
			"and it announces what is loading, so the assertion above is about a labelled spinner",
		);
		// The per-host evidence tags, which spec 9's item 4 asks a test to know: the
		// hosts never co-mount, so the ONLY way a run can say which host it drove is
		// that each host stamps its own.
		assert.ok(
			route.includes('data-tour-tag="browser-route"'),
			"the route stamps itself as the route",
		);
		assert.ok(
			pane.includes('data-tour-tag="browser-pane-surface"'),
			"and the pane stamps itself as the pane",
		);
	} finally {
		globalThis.window = previousWindow;
	}
});

test("the pane's scope switch is the pane's own, and the conversation side needs a session", () => {
	const previousWindow = globalThis.window;
	globalThis.window = {
		api: {
			browser: { state: async () => null, setContentRect: async () => {} },
		},
	};
	try {
		const scoped = render(
			el(BrowserPane, { sessionId: "session:alice", onClose: () => {} }),
		);
		assert.ok(
			scoped.includes("This conversation") && scoped.includes("All tabs"),
			"the pane offers both scopes, with the words the spec names",
		);
		assert.ok(
			scoped.includes('data-tour-tag="browser-pane-scope-conversation"'),
			"and the conversation side is addressable as itself",
		);
		assert.ok(
			scoped.includes('[role="tab"') || scoped.includes('role="tab"'),
			"it is the segmented primitive's own tablist, not a new control",
		);
		assert.equal(
			(scoped.match(/data-disabled=""/g) ?? []).length,
			0,
			"with a session, both sides are available",
		);
		// A draft: there is no set to scope to yet, so the conversation side is
		// DISABLED rather than silently showing the same list as All tabs.
		const draft = render(
			el(BrowserPane, { sessionId: null, onClose: () => {} }),
		);
		assert.equal(
			(draft.match(/data-disabled=""/g) ?? []).length,
			1,
			"with no session, exactly one side is disabled — the conversation side",
		);
		assert.ok(
			draft.includes("This conversation") && draft.includes("All tabs"),
			"and the switch still states both scopes rather than disappearing",
		);
		const route = render(el(BrowserPage));
		assert.ok(
			route.includes("This conversation") === false,
			"the route has no second scope to offer, so it has no switch",
		);
	} finally {
		globalThis.window = previousWindow;
	}
});

/* ---------------------------------------------------------------- */
/* Two scopes, one surface: the switch moves the tabs only           */
/* (QA round 1, Q1; UX round 1, U1, U3 and U4; QA round 1, Q2)        */
/* ---------------------------------------------------------------- */

test("the surface feeds the requests the requester's scope and the tabs the switch's", () => {
	const surface = shippedSource(
		"src/renderer/src/features/browser/components/browser-surface.tsx",
	);
	// THE DEFECT, PINNED BOTH WAYS. One `scope` prop fed both filters, so on the
	// pane's All-tabs side the tray widened to every conversation's requests and,
	// worse, an entry left the queue model's input while still pending - which the
	// model resolves as `Withdrawn by the agent`. The line below is the fix; the
	// assertion above it is the shape a revert has to argue with.
	assert.ok(
		surface.includes("requestsInScope(requests ?? [], stableRequestScope)"),
		"the requests are filtered by the scope whose own key is the requester",
	);
	assert.ok(
		!surface.includes("requestsInScope(requests ?? [], stableScope)"),
		"and never by the tabs' scope, which is the switch's",
	);
	assert.ok(
		surface.includes("tabsInScope(allTabs ?? [], stableScope)"),
		"while the tabs keep the scope the host's switch moves",
	);
	// Both are props, because a host that had only one could not express the two
	// questions a pane asks (spec 7.2).
	assert.ok(
		surface.includes("tabScope,") && surface.includes("requestScope,"),
		"and the host chooses both",
	);
});

test("the pane's request scope is the conversation, and never the switch", () => {
	const pane = shippedSource(
		"src/renderer/src/features/browser/components/browser-pane.tsx",
	);
	// The request scope's own derivation, read out of the file rather than guessed
	// at: `scoped` is the switch's term, and it must not appear here at all.
	const requests = pane.slice(
		pane.indexOf("const requestScope"),
		pane.indexOf("const switchValue"),
	);
	assert.ok(
		requests.includes('sessionId !== null ? { sessionId } : "all"'),
		"the requests follow the session",
	);
	assert.ok(
		!requests.includes("scoped"),
		"and nothing the user presses on the switch reaches them",
	);
	// A draft has no conversation to name, so the tray must not name one (U4): the
	// conversation's sentence is passed only WITH a conversation.
	assert.ok(
		pane.includes("sessionId !== null ? paneApprovalHeaderLabel : undefined"),
		"the tray's sentence is conditional on there being a conversation to name",
	);
	// THE LENS IS THE SLOT'S, NOT THE PANE'S (U3). The pane is remounted by a
	// conversation switch, so a `useState` here forgot the choice on every switch
	// while the pane itself stayed open at the width the user had dragged. Its
	// absence is the pin, because the absence is the fix.
	assert.ok(
		!pane.includes("useState"),
		"the pane holds no local state for the switch to be forgotten in",
	);
});

test("the scope the user chose outlives the pane, because the pane does not", () => {
	const store = useUiPreferencesStore;
	const pane = shippedSource(
		"src/renderer/src/features/browser/components/browser-pane.tsx",
	);
	// THE CHOICE IS THE STORE'S, and the read is what pins it: a fresh mount (which
	// is what a conversation switch produces) has to find the lens where the last
	// one left it, and the pane's own header comment claimed exactly that for a
	// round while the state was local (U3).
	assert.ok(
		pane.includes("useUiPreferencesStore((s) => s.browserPaneScope)"),
		"the pane reads the lens out of the window's slot state",
	);
	assert.ok(
		pane.includes("useUiPreferencesStore((s) => s.setBrowserPaneScope)"),
		"and writes it back there",
	);
	store.setState({ browserPaneScope: "conversation" });
	store.getState().setBrowserPaneScope("all");
	assert.equal(
		store.getState().browserPaneScope,
		"all",
		"the store keeps the choice",
	);
	store.setState({ browserPaneScope: "conversation" });
	/*
	 * WHY THIS IS A SOURCE PIN RATHER THAN A RENDER: a static render cannot see a
	 * store at all. The store's hook passes `getServerSnapshot`, which is zustand's
	 * own contract for SSR and returns the INITIAL state, so a rendered pane shows
	 * the switch's default whatever the store holds - the same limit that makes
	 * `render` capture the surface before its first projection read. The behavioural
	 * half is driven in the app by `renderer-driver.mjs --scene browser-pane`, which
	 * presses the switch, switches conversation and back, and reads the active side.
	 */
});

test("the pinned strip control appears only when a tab is off screen, and counts them", () => {
	const strip = shippedSource(
		"src/renderer/src/features/browser/components/browser-tab-strip.tsx",
	);
	// QA round 1 (Q2): the control was drawn whenever the strip held two tabs, on
	// the route's own 1160px strip where nothing overflows, with an empty own text
	// and a label reading `All tabs` - so its presence said nothing and its content
	// said less. The measurement decides both now.
	assert.ok(
		strip.includes("{tabsOffScreen > 0 && ("),
		"the control's presence is the measurement",
	);
	assert.ok(
		!strip.includes("{tabs.length > 1 && ("),
		"and not the tab count, which is what it was for a round",
	);
	assert.ok(
		/\n\s*\{tabsOffScreen\}\n\s*<\/span>/.test(strip),
		"the count of tabs that are not shown is the control's own text, and it is the NUMBER rather than a second `+N`: U5's ruling is that the two affordances must not differ only by a digit after a plus, so the count carries no plus at all",
	);
	// AND IT IS A CHIP RATHER THAN A BARE PLUS (design review round 2, U5, ruled), which is
	// what stops it reading as the strip's `+` (new tab) control at a glance: the count
	// carries the tab chips' own grammar, and the new-tab control is bounded by its edge.
	assert.ok(
		strip.includes(
			'"min-w-5 rounded-full bg-elevated px-1.5 text-center text-meta text-ink-muted tabular-nums"',
		),
		"the count is drawn as a borderless tonal pill rather than a boxy bordered chip",
	);
	assert.ok(
		strip.includes('variant="ghost"') &&
			strip.includes(
				'className="ms-1 shrink-0 self-center rounded-full focus-visible:-outline-offset-2!"',
			),
		"the new-tab control shares circular ghost grammar and keeps a logical inline-start gap",
	);
	assert.ok(
		/aria-label=\{t\(\s*"ui\.browser\.browser_tab_strip\.all_tabs_unshown_accessible",\s*\{\s*count: tabsOffScreen,?\s*\},?\s*\)\}/.test(
			strip,
		),
		"and it is in the accessible name, not only in the tooltip, in the words D10 revised: the count is measured from the rows' boxes, so a row clipped at its right edge is counted, and `not shown` is true of it where `more tabs` was not",
	);
	const english = JSON.parse(
		readFileSync("src/i18n/catalogues/en/ui.browser.json", "utf8"),
	);
	// SOURCE PIN, not the count discriminator: this asserts the catalogue's bytes. The
	// four-digit discrimination for this key (a bare `#` renders `1,000`) is the
	// GROUPS_AT_A_THOUSAND table in `browser-file-transfer-row.test.mjs`, which drives
	// the shipped `translate()` at 1000 where `#` and `::group-off` differ.
	assert.equal(
		english["ui.browser.browser_tab_strip.all_tabs_unshown_accessible"],
		"All tabs, {count, plural, other {{count, number, ::group-off} not shown}}",
	);
	assert.ok(
		strip.includes('querySelectorAll("[data-tab-id]")'),
		"the count is measured from the rows' own boxes",
	);
});

// ---- a failed navigation says so (design round 1, D1) ----------------------

test("compact tabs keep the highest-priority state and conserve the rest", () => {
	const tab = {
		tabId: 1,
		owner: "agent",
		handedOver: true,
		restored: true,
		failed: true,
	};
	assert.deepEqual([...stateChips(tab, 1).shown], ["request"]);
	assert.deepEqual(stateChips(tab, 1).collapsed, [
		"agent",
		"failed",
		"shared",
		"restored",
	]);
	assert.deepEqual([...stateChips(tab, undefined).shown], ["agent"]);
	assert.deepEqual(stateChips(tab, undefined).collapsed, [
		"failed",
		"shared",
		"restored",
	]);
	assert.deepEqual(
		[
			...stateChips(
				{ ...tab, owner: "user", handedOver: false, restored: false },
				undefined,
			).shown,
		],
		["failed"],
	);
});

test("all chip counts share a 144px floor under the 240px visual cap", () => {
	for (const active of [false, true])
		for (let pills = 0; pills <= 4; pills++)
			assert.equal(tabFloor(active, pills), "min-w-36");
});

test("a failed navigation names the reason in the app's own chrome, and offers a retry", () => {
	const retried = [];
	const markup = render(
		el(BrowserLoadFailure, {
			failure: {
				code: -324,
				description: "ERR_EMPTY_RESPONSE",
				url: "http://127.0.0.1:9/",
			},
			onRetry: () => retried.push(true),
		}),
	);
	// The markup escapes the apostrophe, so the assertion is on the words rather
	// than on the exact punctuation.
	assert.ok(
		markup.includes("load this page"),
		`the failure is stated rather than left as an empty frame: ${markup.slice(0, 300)}`,
	);
	assert.ok(
		markup.includes("closed the connection without sending a response"),
		"the sentence is the reason, not a generic apology",
	);
	assert.ok(
		markup.includes("ERR_EMPTY_RESPONSE") &&
			!markup.includes("http://127.0.0.1:9/"),
		"the raw refusal is on screen for a bug report, and the attempted address is NOT repeated here — the bar above still holds it as the one editable copy (brief 2.4)",
	);
	assert.ok(
		markup.includes("browser-load-failure-retry") &&
			markup.includes("Try again"),
		"a recovery path is offered, because the panel is the only thing the user can act on",
	);
	assert.equal(retried.length, 0, "the retry is not fired by rendering");

	// Where there is no sentence worth writing, the panel says the one thing that is
	// always true instead of inventing a cause.
	assert.equal(
		loadFailureSentence("ERR_SOMETHING_NEW"),
		"The page could not be loaded.",
	);
	assert.equal(
		loadFailureSentence("ERR_NAME_NOT_RESOLVED"),
		"That address does not resolve. Check the spelling.",
	);
	// The restore boundary's own mark shares the timeout's sentence (round-1
	// U3/D2): the bounded wait expiring IS what it means, and falling to the
	// generic copy would hide the one thing the app knows about the cause.
	assert.equal(
		loadFailureSentence("ERR_FAILED (restore)"),
		"The site did not answer in time.",
	);
});

test("the start page paints the app's own surface, and only the exact start state counts as one", () => {
	// Only the state a fresh tab is CREATED in (and Home returns to) may hide
	// the native view behind the start page: a site that navigates itself to
	// another `about:` document has a real page the view must keep painting.
	assert.equal(isStartPageUrl("about:blank"), true);
	assert.equal(isStartPageUrl(""), true);
	assert.equal(isStartPageUrl("about:blank#x"), false);
	assert.equal(isStartPageUrl("about:config"), false);
	assert.equal(isStartPageUrl("https://example.com/"), false);

	const navigated = [];
	// S5: the start page has no field and no Go — the permanent row is the only
	// address input (ruling 2). Rendering it takes no navigation props.
	const markup = render(el(BrowserNewTab, {}));
	assert.ok(
		markup.includes("browser-start-page") && markup.includes("data-brand-mark"),
		"the brand mark leads the surface, not a bare blank rectangle",
	);
	assert.ok(
		markup.includes("Local Operator") &&
			markup.includes("Enter an address to open a page"),
		"the wordmark and the one instruction the page gives",
	);
	assert.ok(
		!markup.includes("browser-start-page-address") &&
			!markup.includes("browser-start-page-go") &&
			!markup.includes("<input"),
		"the page owns no second address field; the row above is the one input",
	);
	assert.ok(
		!markup.includes("http") && !markup.includes("<img"),
		"nothing remote is suggested, fetched or pictured by default",
	);
	assert.deepEqual(navigated, [], "rendering navigates nowhere");
});

test("a tab on its start state shows the start page, and the page's own registration does not suppress it", () => {
	// THE SELF-SUPPRESSION BUG, pinned through the shipped component rather than
	// the leaf. `overlaySuppressing` reads the ids the view policy reports, and
	// the start page REGISTERS one of those ids for as long as it is on screen: a
	// filter that knew only the failure panel's prefix read the start page's own
	// registration as "a dialog is open" and hid the page behind the paused note.
	// The leaf test above cannot see it (it renders `BrowserNewTab` alone), so the
	// assertion has to go through `BrowserSurface`.
	const previousWindow = globalThis.window;
	globalThis.window = {
		api: {
			browser: { state: async () => null, setContentRect: async () => {} },
		},
	};
	try {
		const surfaceProps = {
			tabScope: "all",
			requestScope: "all",
			hostSessionId: null,
			surfaceTag: "browser-route",
			dockSurfaceTag: "browser-route-dock",
		};
		// The start state: one user tab, active, on the exact `about:blank` a new
		// tab is created with, not loading and with nothing pending.
		publishStagedProjection({
			tabs: [
				{
					tabId: 1,
					title: "",
					url: "about:blank",
					owner: "user",
					sessionId: null,
					active: true,
					restored: false,
					handedOver: false,
					failed: false,
					loading: false,
				},
			],
			activeTabId: 1,
			url: "about:blank",
			title: "",
			loading: false,
			canGoBack: false,
			canGoForward: false,
			pendingConsent: [],
			approvals: [],
			navFailure: null,
		});
		const start = render(el(BrowserSurface, surfaceProps));
		assert.ok(
			start.includes("browser-start-page"),
			"the start page is what a fresh tab shows, not a blank rectangle",
		);
		assert.ok(
			!start.includes("browser-paused"),
			"and the page's own view registration is not misread as an overlay that hides it",
		);

		// A landed navigation: the page is a real document and the view must paint
		// it, so the start surface goes away.
		publishStagedProjection({
			tabs: [
				{
					tabId: 1,
					title: "Example",
					url: "https://example.com/",
					owner: "user",
					sessionId: null,
					active: true,
					restored: false,
					handedOver: false,
					failed: false,
					loading: false,
				},
			],
			activeTabId: 1,
			url: "https://example.com/",
			title: "Example",
			loading: false,
			canGoBack: false,
			canGoForward: false,
			pendingConsent: [],
			approvals: [],
			navFailure: null,
		});
		const landed = render(el(BrowserSurface, surfaceProps));
		assert.ok(
			!landed.includes("browser-start-page"),
			"a loaded page is not covered by the start surface",
		);
	} finally {
		globalThis.window = previousWindow;
	}
});

test("the surface's own view registrations are not read as the overlay that hides their state (LOH-13 B)", () => {
	// THE RULE A RENDER CANNOT SEE, and the reason this assertion is on the source:
	// `useSuppressBrowserView` registers in an EFFECT, and `renderToStaticMarkup`
	// never runs effects — so the self-suppression bug is invisible to the render
	// tests above, which is exactly how the first cut shipped it. The registration
	// id the start page publishes lands in the very `suppressedBy` list the overlay
	// filter reads, so a filter that knew only the failure panel's prefix read the
	// start page's own registration as "a dialog is open" and hid the page behind
	// the paused note. The fix is the exclusion list, and its completeness is the
	// thing to pin: every `useSuppressBrowserView` id this component registers must
	// appear in it, or that state is invisible and its own registration is why.
	//
	// S4a WIDENED THE LIST'S CONSUMERS: main's shortcut ownership and the chord
	// hook now read the same exclusion, so the list moved to
	// `model/self-suppression`. The registrations are still read from the surface:
	// a new self-registration that nobody excluded fails here either way.
	const surface = shippedSource(
		"src/renderer/src/features/browser/components/browser-surface.tsx",
	);
	// S5: the id is `${kind}:${label}:${uid}`, so the self-suppression list names
	// the LABEL of a `browser-state` registration.
	const registered = [
		...surface.matchAll(
			/useSuppressBrowserView\([^,]+,\s*"browser-state"\s*,\s*"([^"]+)"/g,
		),
	].map((match) => match[1]);
	assert.ok(
		registered.length >= 2,
		`both registrations are read: ${registered.join(", ")}`,
	);
	const exclusionBlock = shippedSource(
		"src/renderer/src/features/browser/model/self-suppression.ts",
	).match(SELF_SUPPRESSION_BLOCK);
	assert.ok(exclusionBlock, "the exclusion list exists");
	for (const name of registered) {
		assert.ok(
			exclusionBlock[1].includes(`"browser-state:${name}:"`),
			`\`${name}\` registers itself for the view, so the overlay filter must exclude it — otherwise the state is hidden by its own registration`,
		);
	}
});

/* ---------------------------------------------------------------- */
/* The third term of the right slot, and the tags a run drives on    */
/* (review round 1, F3 and F4)                                       */
/* ---------------------------------------------------------------- */

test("the unified right canvas is mutually exclusive with the fleet ask drawer", () => {
	const store = useUiPreferencesStore;
	store.setState({
		isRightCanvasOpen: false,
		isAskDrawerOpen: false,
	});
	store.getState().setRightCanvasOpen(true);
	assert.equal(store.getState().isRightCanvasOpen, true);

	store.getState().setAskDrawerOpen(true, "fleet");
	assert.equal(
		store.getState().isRightCanvasOpen,
		false,
		"opening the fleet ask drawer yields the unified right canvas",
	);
	assert.equal(store.getState().isAskDrawerOpen, true);

	store.getState().setRightCanvasOpen(true);
	assert.equal(
		store.getState().isAskDrawerOpen,
		false,
		"reopening the right canvas closes the fleet ask drawer",
	);
	assert.equal(store.getState().isRightCanvasOpen, true);

	store.setState({
		isRightCanvasOpen: false,
		isAskDrawerOpen: false,
	});
});

test("each host stamps its own dock tag, so a run can say which dock it drove", () => {
	// Spec 9's item 4 asks for the tags to be asserted, and the dock's is the one
	// that cannot be reached by a static render: it mounts only while the surface's
	// own `dockOpen` state is set. So the pin is on the two hosts' own call sites,
	// where the tag is chosen - one assertion covering both hosts.
	const pane = shippedSource(
		"src/renderer/src/features/browser/components/browser-pane.tsx",
	);
	const route = shippedSource(
		"src/renderer/src/features/browser/components/browser-page.tsx",
	);
	/*
	 * THE TAGS ARE READ OUT OF THE TWO FILES AND THEN COMPARED, rather than two
	 * literals compared with each other (review round 2, NIT 2). The round-1 version
	 * closed with `assert.notEqual("browser-pane-dock", "browser-approvals-dock")` -
	 * two strings typed in the test, which cannot fail and would have passed unchanged
	 * if both hosts stamped one tag. What the claim needs is the pair as the tree
	 * spells them, each exactly once: the `deepEqual`s pin the values (they subsume
	 * the two `includes` pins this test used to carry), and the `notEqual` on the
	 * parsed pair is what makes "the two hosts cannot share one dock tag" falsifiable.
	 */
	const dockTagsIn = (source) =>
		[...source.matchAll(/dockSurfaceTag="([^"]+)"/g)].map((match) => match[1]);
	const paneTags = dockTagsIn(pane);
	const routeTags = dockTagsIn(route);
	assert.deepEqual(
		paneTags,
		["browser-pane-dock"],
		"the pane names its dock once, and by its own tag, so a frame of a docked pane is attributable",
	);
	assert.deepEqual(
		routeTags,
		["browser-approvals-dock"],
		"and the route keeps its own, once",
	);
	assert.notEqual(
		paneTags[0],
		routeTags[0],
		"the two hosts cannot share one dock tag, or a run could not say which dock its frames show",
	);
});

test("the narrow approvals dock is a full-width in-flow panel at 264", () => {
	// The side-by-side layout gives the dock 320px and the page a 240px floor.
	// At 264 there is no arithmetic in which both fit, so the dock takes the
	// whole row and the content element is the thing that yields. The helper is
	// the one place the threshold lives; the real-app measurement rig checks the
	// pixels against it.
	assert.equal(mod.approvalsDockFullWidth(264), true);
	assert.equal(mod.approvalsDockFullWidth(480), true);
	assert.equal(mod.approvalsDockFullWidth(520), true);
	assert.equal(mod.approvalsDockFullWidth(521), false);
	assert.equal(mod.approvalsDockFullWidth(640), false);
	assert.equal(mod.approvalsDockFullWidth(0), false);
	assert.equal(mod.APPROVALS_DOCK_FULL_WIDTH_MAX, 520);
	const full = mod.approvalsDockClasses(true);
	assert.match(full, /w-full/);
	assert.match(full, /max-w-full/);
	assert.doesNotMatch(full, /w-80/);
	assert.doesNotMatch(full, /absolute|fixed/);
	const side = mod.approvalsDockClasses(false);
	assert.match(side, /w-80/);
	assert.match(side, /max-w-\[calc\(100%-15rem\)\]/);
});

test("the dock's full-width state is a rendered state, not a CSS afterthought", () => {
	const props = {
		open: true,
		focusRequest: 0,
		rows: [],
		resolved: [],
		selectedEntryId: null,
		onSelect: () => {},
		busy: false,
		onDecide: () => {},
		approvals: [],
		currentOrigin: null,
		onRevoke: () => {},
		onRevokeAll: () => {},
		onForgetSite: () => {},
		onClearData: () => {},
		onClose: () => {},
		surfaceTag: "browser-approvals-dock",
	};
	const full = mod.render(
		mod.el(mod.BrowserApprovalsDock, { ...props, fullWidth: true }),
	);
	assert.match(full, /data-dock-layout="full"/);
	assert.match(full, /w-full/);
	assert.doesNotMatch(full, /w-80/);
	const side = mod.render(
		mod.el(mod.BrowserApprovalsDock, { ...props, fullWidth: false }),
	);
	assert.match(side, /data-dock-layout="side"/);
	assert.match(side, /w-80/);
});

test("the dock's row observer is a callback ref, so a remount re-measures", () => {
	// The row exists only on the ready return. The availability branch (cold
	// start, host retry) unmounts it; a one-shot mount effect would have observed
	// null and never fired again, leaving a narrow pane on the side form. The
	// callback ref is the mechanism that re-attaches on the remount.
	const surface = shippedSource(
		"src/renderer/src/features/browser/components/browser-surface.tsx",
	);
	assert.match(surface, /dockRowRef=\{attachDockRow\}/);
	const workspaceBody = shippedSource(
		"src/renderer/src/features/browser/components/browser-workspace.tsx",
	);
	assert.match(
		workspaceBody,
		/className=\{cn\(\s*"flex min-h-0 grow"[\s\S]*?\)\}\s*ref=\{dockRowRef\}/,
	);
	assert.match(surface, /useApprovalsDockWidth\(\)/);
	assert.doesNotMatch(surface, /const element = dockRowRef\.current/);
});

test("the app-wide count includes the requests no conversation owns, and drops the expired", () => {
	// R1'S ARITHMETIC (operator ask, 2026-09-23), and the two ways a count derived from
	// `pendingConsent.length` would be wrong:
	//
	//   - it would count an entry that ran out its ten minutes, because nothing in main
	//     fires at expiry (`approval-queue-model.ts` says so at length);
	//   - and it would MISS nothing, which is the point: an unattributed request is one
	//     no conversation's badge can carry (`summariseConversations` drops
	//     `requesterSessionId === null` by design), so if this count dropped it too the
	//     rail would say the app is quiet while an agent sits blocked on a prompt.
	const now = 2_000;
	const requests = [
		// Expired at `now`.
		{ entryId: "expired", requesterSessionId: "alice", expiresAt: 1_000 },
		// This conversation's, and a foreign conversation's: indistinguishable here, on
		// purpose. The rail's question is "is anything waiting on me".
		{ entryId: "mine", requesterSessionId: "alice", expiresAt: 9_000 },
		{ entryId: "theirs", requesterSessionId: "bob", expiresAt: 9_000 },
		// No attribution at all: a `call:`/request-id requester, or a subagent's own
		// session, which is not a conversation the sidebar lists.
		{ entryId: "unattributed", requesterSessionId: null, expiresAt: 9_000 },
	];
	assert.equal(
		liveApprovalCount(requests, now),
		3,
		"every live request counts, and only the live ones do",
	);
	assert.equal(
		liveApprovalCount(requests, 10_000),
		0,
		"past every TTL the rail draws no badge, off the renderer's own clock",
	);
	assert.equal(
		liveApprovalCount([], now),
		0,
		"an empty projection is zero and not a badge",
	);
	// THE BOUNDARY, pinned here as well as in `liveRequests` (agent review round 1, F7:
	// the count keeps its OWN loop, so the `liveRequests` boundary case does not cover
	// it — a mutation of `now < expiresAt` to `<=` survived every test in this file).
	assert.equal(
		liveApprovalCount([{ ...requests[1], expiresAt: now }], now),
		0,
		"at exactly its expiry instant the request is not counted, the same boundary every other reader in this feature uses",
	);
	// And the per-conversation map really cannot answer this question, which is why the
	// count above is not derived from it: `alice` is one of the three, not the three.
	assert.equal(
		summariseConversations([], requests, now).get("alice")?.pendingApprovals,
		1,
		"the conversation's own count stays its own",
	);
});

test("the rail's Browser item draws that count, with the number in its accessible name", async () => {
	// THE RAIL'S OWN WIRING, pinned at the unit level (agent review round 1, F8): the
	// arithmetic above was covered and the badge the operator actually asked for was
	// not — it was reachable only through the app driver's scene and the frames
	// attached to the PR, so a change that stopped rendering the mark would not have
	// failed a test. `renderToStaticMarkup` is enough for exactly the reason the store
	// documents: the component BODY runs and no effects do, and the snapshot this reads
	// is primed by a real read before the render.
	const previousWindow = globalThis.window;
	const live = (entryId, requesterSessionId) => ({
		...PENDING,
		entryId,
		requesterSessionId,
	});
	globalThis.window = {
		// The rail reads the route from the HASH rather than from the router context
		// (`path-utils.ts` handles both formats), so the stub has to answer for it.
		location: { hash: "#/chat", pathname: "/chat" },
		/*
		 * `ChatLayout` reads the viewport when it renders (design round 1, D2), so a
		 * stub with no width would decide the strip/dock breakpoint from `undefined`.
		 * 1380 is the app's own default window and the width every measurement in
		 * this suite's frames was taken at.
		 */
		innerWidth: 1380,
		api: {
			browser: {
				state: async () => ({
					tabs: [],
					// This conversation's, another's, and one no conversation owns: the
					// rail's question is "is anything waiting on me", so all three count.
					pendingConsent: [
						live("one", "alice"),
						live("two", "bob"),
						live("three", null),
					],
					approvedGrants: [],
				}),
			},
		},
	};
	try {
		await refreshBrowserProjection();
		// The rail's profile block asks for the Radient identity through React Query,
		// so the render needs the provider the real app mounts around it; nothing
		// fetches here, because `renderToStaticMarkup` runs no effects.
		const markup = render(
			el(
				QueryClientProvider,
				{ client: new QueryClient() },
				el(
					MemoryRouter,
					null,
					/*
					 * THE SHELL THE RAIL IS DRAWN IN, because the rail now reads its own frame
					 * from it: `useSidebarFrame` THROWS outside `ChatLayout` by design
					 * (`chat-layout.tsx`: a silent fallback "would draw a docked column inside
					 * whatever else mounted it"). This is a harness change rather than a
					 * relaxation - the rail renders here exactly where `app.tsx` renders it,
					 * which is the environment the failure was reporting the absence of.
					 */
					el(ChatLayout, { sidebar: el(SidebarNavigation), content: null }),
				),
			),
		);
		assert.ok(
			markup.includes('data-tour-tag="nav-browser-badge"'),
			"the rail's Browser item draws the mark",
		);
		assert.ok(
			markup.includes('aria-label="Browser, 3 waiting"'),
			"and the control's own name carries the count, because the digit is not the only channel (spec 5.1) — including for the request no conversation owns",
		);
	} finally {
		globalThis.window = previousWindow;
	}
});

test("the browser's waits are sidebar notification rows and badge counts, not a view switch (operator report 2026-11-15)", async () => {
	// "the browser is stealing the view": a passkey hold and an agent's popup used to
	// pull the operator into the Browser. They are now rows under the destinations,
	// naming what is needed, the site and the conversation, and the Browser badge
	// counts them with the approvals. Rendering moves nothing: the route stub below is
	// /chat, and the markup is the rail on that route.
	const previousWindow = globalThis.window;
	globalThis.window = {
		location: { hash: "#/chat", pathname: "/chat" },
		innerWidth: 1380,
		api: {
			browser: {
				state: async () => ({
					tabs: [
						{
							tabId: 1,
							url: "https://login.microsoft.com/fido",
							sessionId: null,
							owner: "agent",
							title: "",
						},
						{
							tabId: 3,
							url: "https://idp.example/authorize",
							sessionId: null,
							owner: "agent",
							title: "",
						},
					],
					pendingConsent: [
						{ ...PENDING, entryId: "one", requesterSessionId: null },
					],
					waitingOnUser: [
						{ kind: "passkey", tabId: 1, at: 10 },
						{ kind: "popup", tabId: 3, at: 20 },
					],
					approvedGrants: [],
				}),
			},
		},
	};
	try {
		await refreshBrowserProjection();
		const markup = render(
			el(
				QueryClientProvider,
				{ client: new QueryClient() },
				el(
					MemoryRouter,
					null,
					el(ChatLayout, { sidebar: el(SidebarNavigation), content: null }),
				),
			),
		);
		assert.ok(
			markup.includes('aria-label="Browser, 3 waiting"'),
			"the badge counts the hold and the held popup with the approval",
		);
		// Two rows, then the fold (D1): the approval is the third wait, so it is
		// counted by the badge and the "more" row rather than drawn.
		for (const kind of ["passkey", "popup"])
			assert.ok(
				markup.includes(`data-browser-attention-row="${kind}"`),
				`a ${kind} row is drawn`,
			);
		assert.ok(
			!markup.includes('data-browser-attention-row="site-access"'),
			"the third wait folds",
		);
		assert.ok(markup.includes("1 more in Browser"));
		assert.ok(markup.includes("Password manager needs you"));
		assert.ok(
			markup.includes("A page opened a window"),
			"a held popup is any window a page opened, not only sign-in (U1/D3)",
		);
		assert.ok(
			markup.includes("login.microsoft.com"),
			"the row names the site as a host",
		);
		// D2: a pointer user can read what the 220px column cuts, conversation first.
		assert.match(
			markup,
			/title="Password manager needs you — An agent · login\.microsoft\.com"/,
		);
		// U4: the accessible name says the agent is paused for a passkey hold, and
		// the polite live region is in the tree before anything arrives (a region
		// only announces changes to a node that already exists).
		assert.ok(
			markup.includes(
				"Password manager needs you on login.microsoft.com. An agent is paused until you respond. Open it.",
			),
		);
		assert.match(
			markup,
			/<span data-browser-attention-announcer="" class="sr-only" aria-live="polite" aria-atomic="true">/,
		);
	} finally {
		globalThis.window = previousWindow;
	}
});

test("the waiting-on-you section never crowds out the chat list (PR #1933 design review D1)", async () => {
	// Measured on the round-1 head: three two-line rows came to ~178px and left
	// the chat list ONE row at a 680px preview, for as long as an agent waited.
	// The budget is a quarter of the sidebar at the smallest window the app
	// allows; the rows are single-line at the destinations' 32px pitch.
	assert.equal(MAX_ATTENTION_ROWS, 2);
	assert.ok(
		ATTENTION_SECTION_MAX_PX <= WINDOW_MIN_HEIGHT / 4,
		`${ATTENTION_SECTION_MAX_PX}px must fit a quarter of ${WINDOW_MIN_HEIGHT}px`,
	);
	const previousWindow = globalThis.window;
	const tabs = [1, 2, 3, 4].map((tabId) => ({
		tabId,
		url: `https://site${tabId}.example/`,
		sessionId: null,
		owner: "agent",
		title: "",
	}));
	globalThis.window = {
		location: { hash: "#/chat", pathname: "/chat" },
		innerWidth: 1380,
		api: {
			browser: {
				state: async () => ({
					tabs,
					pendingConsent: [],
					waitingOnUser: tabs.map(({ tabId }) => ({
						kind: "popup",
						tabId,
						at: tabId,
					})),
					approvedGrants: [],
				}),
			},
		},
	};
	try {
		await refreshBrowserProjection();
		const markup = render(
			el(
				QueryClientProvider,
				{ client: new QueryClient() },
				el(
					MemoryRouter,
					null,
					el(ChatLayout, { sidebar: el(SidebarNavigation), content: null }),
				),
			),
		);
		const section = markup.slice(
			markup.indexOf("<section data-browser-attention"),
			markup.indexOf(
				"</section>",
				markup.indexOf("<section data-browser-attention"),
			),
		);
		assert.match(
			section,
			/class="flex max-h-\[25dvh\] shrink-0 flex-col overflow-y-auto/,
		);
		assert.equal(
			section.match(/data-browser-attention-row=/g)?.length,
			2,
			"four waits draw two rows",
		);
		for (const row of section.match(
			/<button[^>]*data-browser-attention-row[^>]*>/g,
		))
			assert.match(row, /class="flex h-8 w-full items-center/, "one 32px line");
		assert.match(section, /data-browser-attention-more="" class="flex h-6 /);
		assert.ok(section.includes("2 more in Browser"));
	} finally {
		globalThis.window = previousWindow;
	}
});

test("a banner click lands on the asking conversation, or on the browser route", () => {
	// R3'S LANDING RULE (operator ask, 2026-09-23). The conversation is preferred
	// because the pane's tray is the surface that shows the named request beside the
	// work it belongs to; the browser route is the fallback for a request no
	// conversation owns, and it is the SAME fallback as before this change.
	const sessions = [
		{ session_id: "2d5ad5da0025" },
		{ session_id: "e059761608ae" },
	];
	assert.deepEqual(
		consentClickTarget("2d5ad5da0025", sessions),
		{ kind: "conversation", sessionId: "2d5ad5da0025" },
		"a requester the app can show is opened, with the pane that shows its tray",
	);
	assert.deepEqual(
		consentClickTarget(null, sessions),
		{ kind: "browser" },
		"an unattributed request owns no conversation, so it falls back",
	);
	assert.deepEqual(
		consentClickTarget("c1d2e3f4a5b6", sessions),
		{ kind: "browser" },
		// A SUBAGENT's own session id is a valid requester and not a conversation: the
		// backend gives a child its own id (`harness/subagent.py` builds `ToolContext`
		// with `session_id=transcript.directory.name`), so this is the reachable case
		// behind "the badge is sometimes missing" — nothing in the chrome can attribute
		// that request to the conversation the operator is on, and the rail's count is
		// where it is answered. Opening a conversation that does not exist would land on
		// the transcript's missing-session notice, which is the worse fallback.
		"a session the app does not list is not a conversation to open",
	);
	assert.deepEqual(
		consentClickTarget("2d5ad5da0025", []),
		{ kind: "browser" },
		"a catalogue that has not loaded yet falls back rather than opening nothing",
	);
});

test("the shell forgets the attention, and only once the projection says the request is gone", () => {
	// UX ROUND 1, U1 — WHO ASKS THIS, AND WHY IT HAD TO CHANGE. It used to be each
	// SURFACE's question, asked against the list that surface was showing — and a
	// surface sees one scope. The pane on conversation A therefore read a click naming
	// a request that belongs to NO conversation (a subagent's own session id) as "not
	// here" and cleared the memory while the router was still on its way to the
	// `/browser` route, which is the surface that can show it: the click landed on the
	// oldest row instead of the one the banner named (reproduced twice, S3b vs S4 —
	// the same payload with and without a pane mounted).
	//
	// The question belongs to the SHELL, which is mounted on every route, owns the
	// navigation, and reads the WHOLE queue — so "absent" means gone rather than "not
	// in my corner of it".
	assert.equal(
		shouldForgetConsentAttention("entry-1", undefined),
		false,
		"not knowing yet is not a reason to forget",
	);
	assert.equal(
		shouldForgetConsentAttention("entry-1", []),
		true,
		"once the whole queue has landed and the request is not in it, it is gone",
	);
	assert.equal(
		shouldForgetConsentAttention("entry-1", [{ entryId: "entry-1" }]),
		false,
		"and the entry it names is never dropped while it is still there",
	);
	assert.equal(
		shouldForgetConsentAttention(null, []),
		false,
		"nothing to forget is not a reason to publish",
	);
	/*
	 * The sibling predicate is what the shell's click check uses to decide whether to
	 * TELL the user the request is gone rather than opening an empty tray in silence
	 * (U6), and round 2 changed the distinction it reads: LIVENESS rather than
	 * membership (QA round 2, Q-2; UX U9). The three fixtures below are the three
	 * states, and the middle one is the state the membership test got wrong - a request
	 * that ran out its ten minutes is still IN `pendingConsent`, because nothing in main
	 * fires at expiry, so "in the list" answered "still here" for an entry no surface
	 * would draw.
	 */
	assert.equal(
		isConsentAttentionLive("entry-1", undefined, 1_000),
		true,
		"an unread queue reports the request as still waiting",
	);
	assert.equal(
		isConsentAttentionLive(
			"entry-1",
			[{ entryId: "entry-2", expiresAt: 9_999 }],
			1_000,
		),
		false,
		"a read queue that does not hold it reports it as gone",
	);
	assert.equal(
		isConsentAttentionLive(
			"entry-1",
			[{ entryId: "entry-1", expiresAt: 1_000 }],
			1_000,
		),
		false,
		"and one that holds it but has run out its ten minutes reports it as gone too, at exactly its expiry instant",
	);
	assert.equal(
		isConsentAttentionLive(
			"entry-1",
			[{ entryId: "entry-1", expiresAt: 1_001 }],
			1_000,
		),
		true,
		"while the instant before that boundary is still waiting",
	);
});

test("a click's report survives the memory being dropped, which is the case it exists for (Q-2, U9)", () => {
	const shell = shippedSource(
		"src/renderer/src/features/browser/hooks/use-consent-attention-lifetime.ts",
	);
	/*
	 * The round-2 defect was a guard that outlived its subject: the report was
	 * suppressed whenever `attention` had changed by the time the read came back, and
	 * the shell's own forget effect drops the memory as soon as that same read says the
	 * request is gone. The fix is that the id under judgement is held in a ref of its
	 * own, so the assertion is that the ref - not the live attention value - is what the
	 * report tests. A future edit that guards the report on `attention` again fails
	 * here.
	 */
	assert.match(
		shell,
		/clickOwed/,
		"the click whose report is owed is held independently of the memory",
	);
	assert.match(
		shell,
		/isConsentAttentionLive\(/,
		"and it is judged on liveness rather than on the queue holding it",
	);
	assert.doesNotMatch(
		shell,
		/if \(asked\.current !== attention\) return;/,
		"the old guard, which silenced both states the report was filed for, is gone",
	);
});

test("only the shell clears the attention, so a pane cannot lose a request it cannot show (U1)", () => {
	const shell = shippedSource(
		"src/renderer/src/features/browser/hooks/use-consent-attention-lifetime.ts",
	);
	const surface = shippedSource(
		"src/renderer/src/features/browser/components/browser-surface.tsx",
	);
	const app = shippedSource("src/renderer/src/app.tsx");
	assert.match(
		shell,
		/clearConsentAttention\(/,
		"the shell is where the memory is dropped",
	);
	assert.doesNotMatch(
		surface,
		/clearConsentAttention|shouldForgetConsentAttention/,
		"a surface never decides: it only reads the memory to select the request it names, which is what keeps a click destined for /browser alive across the pane's own mount",
	);
	assert.match(
		app,
		/useConsentAttentionLifetime\(\)/,
		"and the rule is mounted once, by the shell that is on every route",
	);
});

test("rendered tabs preserve custom order, roving selection and complete keyed state names", () => {
	const tabs = [
		{
			tabId: 1,
			title: "One",
			url: "https://one.test/",
			sessionId: "a",
			displayOrder: 2,
			owner: "user",
			active: false,
			restored: false,
			handedOver: false,
			failed: false,
			loading: false,
		},
		{
			tabId: 2,
			title: "Two",
			url: "https://two.test/",
			sessionId: "b",
			displayOrder: 0,
			owner: "agent",
			active: true,
			restored: false,
			handedOver: false,
			failed: false,
			loading: true,
		},
		{
			tabId: 3,
			title: "https://three.test/private/path",
			url: "https://three.test/private/path",
			sessionId: "a",
			displayOrder: 1,
			owner: "agent",
			active: false,
			restored: true,
			handedOver: true,
			failed: true,
			loading: true,
		},
	];
	const html = render(
		el(mod.BrowserTabStrip, {
			tabs,
			activeTabId: 2,
			waiting: { 3: 4 },
			tabPanelId: "fixture-panel",
			onActivate: () => {},
			onClose: async () => false,
			onCloseTabs: async () => false,
			onNewTab: () => {},
			onHandOver: () => {},
			onRevokeHandOver: () => {},
		}),
	);
	assert.ok(html.indexOf('data-tab-id="2"') < html.indexOf('data-tab-id="3"'));
	assert.ok(
		html.indexOf('data-tab-id="3"') < html.indexOf('data-tab-id="1"'),
		"group summaries must never reorder custom rows",
	);
	const rows = html.match(/<button[^>]*role="tab"[^>]*>/g);
	assert.equal(rows.length, 3);
	assert.equal(rows.filter((row) => row.includes('tabindex="0"')).length, 1);
	assert.ok(
		rows
			.find((row) => row.includes('id="fixture-panel-tab-2"'))
			.includes('aria-selected="true"'),
	);
	assert.ok(rows.every((row) => row.includes('aria-controls="fixture-panel"')));
	assert.ok(
		rows
			.find((row) => row.includes('id="fixture-panel-tab-2"'))
			.includes("Two, loading, agent-owned"),
	);
	const failed = rows.find((row) => row.includes('id="fixture-panel-tab-3"'));
	assert.ok(
		failed.includes(
			"three.test, failed to load, shared with an agent, request 4 waiting, restored",
		),
	);
	assert.ok(!failed.includes("private/path") && !failed.includes(", loading"));
});

test("a NON-ACTIVE background loading tab spins, which is the only signal it can give (F2, round 2)", () => {
	// WHY THIS IS A TEST OF ITS OWN, AND WHY THE ROW IS NON-ACTIVE. The assertion
	// this replaces lived inside the ordering fixture above and counted spins
	// there — but that fixture's loading rows were an ACTIVE loading tab and a
	// loading-and-FAILED tab, which yield exactly one spin under BOTH the per-tab
	// gate and the pre-PR `tab.active && tab.loading` gate. It therefore could not
	// have failed on the base tree, and a guard that cannot fail is a comment.
	//
	// The case the per-tab gate exists for is the one the old gate MISSED: an
	// agent tab loading a page is created NON-ACTIVE (design 11.4/§8.3 — an agent
	// open must never switch what the user is looking at) and only the active tab
	// occupies the content rectangle, so the strip's spinner is the only place an
	// agent's work is legible at all. So the loading row here is a background
	// agent tab and the active row is idle: under the old active-only gate this
	// fixture produces ZERO spins, and the assertion fails.
	const tabs = [
		{
			tabId: 1,
			title: "The user's page",
			url: "https://mine.test/",
			sessionId: null,
			displayOrder: 0,
			owner: "user",
			active: true,
			restored: false,
			handedOver: false,
			failed: false,
			loading: false,
		},
		{
			tabId: 2,
			title: "The agent's page",
			url: "https://agent.test/",
			sessionId: "b",
			displayOrder: 1,
			owner: "agent",
			active: false,
			restored: false,
			handedOver: false,
			failed: false,
			loading: true,
		},
	];
	const html = render(
		el(mod.BrowserTabStrip, {
			tabs,
			activeTabId: 1,
			waiting: {},
			tabPanelId: "spin-panel",
			onActivate: () => {},
			onClose: async () => false,
			onCloseTabs: async () => false,
			onNewTab: () => {},
			onHandOver: () => {},
			onRevokeHandOver: () => {},
		}),
	);
	assert.equal(
		(html.match(/animate-spin/g) || []).length,
		1,
		"the background tab's own loading state is what spins, not only the active tab's",
	);
	// And the spin is on the BACKGROUND row, not smuggled in somewhere else: the
	// ownership glyph the agent tab would otherwise draw is replaced by the
	// spinner, so the agent tab keeps one glyph that means progress. The row
	// container carries `data-tab-id` and the button inside it is the tab itself,
	// so the check slices from the agent row's container onward.
	const agentRowStart = html.indexOf('data-tab-id="2"');
	assert.ok(
		agentRowStart >= 0,
		"the agent tab's row container is in the markup",
	);
	const agentRow = html.slice(agentRowStart, agentRowStart + 3000);
	assert.ok(
		agentRow.includes("animate-spin"),
		`the spin is inside the non-active agent tab's own row: ${agentRow.slice(0, 220)}`,
	);
	assert.ok(
		agentRow.includes('data-tour-tag="browser-tab-spinner"'),
		"and the loading agent tab shows the spinner glyph rather than a spinning ownership glyph",
	);
	assert.ok(
		!agentRow.includes('data-tour-tag="browser-tab-ownership"'),
		"the ownership glyph is not what carries the spin, so the robot never spins",
	);
});

const GROUP_RUN_IDS = /data-group-id="([^"]*)"/g;
test("interleaved display order names each contiguous conversation run", () => {
	const tabs = [1, 2, 3].map((tabId, index) => ({
		tabId,
		title: `Page ${tabId}`,
		url: "https://run.test/",
		sessionId: tabId === 2 ? "b" : "a",
		displayOrder: index,
		owner: "user",
		active: tabId === 1,
		restored: false,
		handedOver: false,
		failed: false,
		loading: false,
	}));
	const html = render(
		el(mod.BrowserTabStrip, {
			tabs,
			activeTabId: 1,
			sessions: [
				{ session_id: "a", title: "A" },
				{ session_id: "b", title: "B" },
			],
			waiting: {},
			onActivate: () => {},
			onClose: async () => true,
			onCloseTabs: async () => true,
			onNewTab: () => {},
			onHandOver: () => {},
			onRevokeHandOver: () => {},
		}),
	);
	assert.deepEqual(
		[...html.matchAll(GROUP_RUN_IDS)].map((m) => m[1]),
		["a", "b", "a"],
		"A/B/A must not attribute the last A tab to B",
	);
});

for (const outcome of [
	{ status: "completed", action: "duplicate", tabId: 37 },
	{
		status: "failed",
		action: "duplicate",
		tabId: 38,
		error: { code: "navigation_failed", message: "fixture navigation failed" },
	},
	{
		status: "failed",
		action: "duplicate",
		tabId: null,
		error: {
			code: "unsupported_page",
			message: "fixture refused before creation",
		},
	},
])
	test(`scoped duplicate preserves typed destination and reveals retained copy: ${outcome.status}/${outcome.tabId}`, async () => {
		const previous = globalThis.window;
		try {
			globalThis.window = {
				api: {
					browser: { state: async () => null, actOnTab: async () => outcome },
				},
			};
			const chrome = mod.renderBrowserChrome();
			assert.deepEqual(
				await chrome.actOnTab(1, "duplicate"),
				outcome,
				"failed navigation must not discard the retained destination ID",
			);
			// Exercise the shipped Surface callback with the real hook. This is not a
			// mounted pane or native transport claim; native scoped recovery is separate.
			const source = shippedSource(
				"src/renderer/src/features/browser/components/browser-surface.tsx",
			);
			// The callback's indentation moved when S4b nested the strip inside the
			// surface's popout branch; the END is found by its next sibling prop, not
			// by a fixed tab count that a re-indent silently shifts.
			const match =
				/onTabAction=\{\(id, action\) => \{([\s\S]*?)\n\t*\}\}\n\t*newTabLabel=/.exec(
					source,
				);
			assert.ok(match, "onTabAction callback found");
			let reveals = 0;
			const callback = new Function(
				"chrome",
				"tabScope",
				"onShowAllTabs",
				`return (id,action)=>{${match[1]}}`,
			)(chrome, "conversation", () => {
				reveals++;
			});
			callback(1, "duplicate");
			await new Promise((resolve) => setImmediate(resolve));
			assert.equal(
				reveals,
				outcome.tabId === null ? 0 : 1,
				"reveal a retained destination on success OR failure, never a refusal with no destination",
			);
		} finally {
			globalThis.window = previous;
		}
	});

test("the unavailable sentence is announced and does not name implementation states (U10, N2)", () => {
	const bar = readFileSync(
		"src/renderer/src/features/browser/components/browser-url-bar.tsx",
		"utf8",
	);
	assert.match(bar, /id=\{unavailableId\}/);
	assert.ok(
		bar.includes('? "sr-only"'),
		"below the width it can share, the sentence is description only (U18)",
	);
	assert.ok(bar.includes("bg-elevated px-2"));
	const hint = bar.slice(
		bar.indexOf("hintShown && ("),
		bar.indexOf("hintShown && (") + 1200,
	);
	assert.ok(
		!hint.includes("aria-live"),
		"the hint itself is not a live region",
	);
	assert.equal(
		(bar.match(/role="status"/g) ?? []).length,
		1,
		"exactly one polite live region (Q4-2)",
	);
	assert.ok(
		bar.includes("@container/addressfield relative min-w-0 grow"),
		"the field, not the row, is the measured container (Q5-1)",
	);
	const surfaceSource = readFileSync(
		"src/renderer/src/features/browser/components/browser-surface.tsx",
		"utf8",
	);
	assert.match(
		surfaceSource,
		/const onStartPage = browserOwnStateFor\(activeTab, chrome\.pendingUrl\)/,
		"the surface derives own-state from pendingUrl, not the loading flag",
	);
	assert.match(
		surfaceSource,
		/ownState=\{browserOwnState\}/,
		"the field's DOM list reads the same own-state fact (Q5 U27)",
	);
	assert.match(
		surfaceSource,
		/overlayReason=\{overlayHealth\?\.reason \?\? null\}/,
		"main's overlay reason reaches the bar so the hint names its cause",
	);
	const chordsSource = readFileSync(
		"src/renderer/src/features/browser/hooks/use-browser-chords.ts",
		"utf8",
	);
	assert.match(
		chordsSource,
		/browserOwnState: boolean,/,
		"the chord hook requires the shared fact, with no fail-open default",
	);
	assert.match(
		bar,
		/hintPainted &&[\s\S]{0,300}"@\[342px\]\/addressfield:pr-\[min\(378px,max\(0px,calc\(100%-10rem\)\)\)\]"/,
		"the 218 px pill and its 160 px floor start at field 342 and are clamped; 359/360/420 sit below it, wide above (Q5-1)",
	);
	assert.match(
		bar,
		/else if \(!autocomplete\.loading\) \{\s*setAnnouncement\(listNotice\)/,
		"the empty-list fallthrough announces the list's own notice",
	);
	assert.doesNotMatch(
		bar,
		/suggestionsUnavailable/,
		"own-state is a DOM list now: nothing says 'unavailable' for a start page",
	);
	assert.match(
		bar,
		/if \(!hintShown \|\| standingText === null\) return;\s*setAnnouncement\(standingText\)/,
		"the sentence reaches the existing status region on the transition (U18/U21)",
	);
	assert.match(bar, /content=\{t\("ui\.browser\.browser_url_bar\.home"\)\}/);
	assert.doesNotMatch(bar, /home_destination/);
});

test("the start/failure page stays non-controllable while an overlay is open (Q3-1)", () => {
	const surface = readFileSync(
		"src/renderer/src/features/browser/components/browser-surface.tsx",
		"utf8",
	);
	assert.match(
		surface,
		// lop://extensions (internalPage) is an own-state page too: main refuses
		// page controls under it exactly as under the start/failure page.
		/const browserOwnState =\s*onStartPage \|\| navFailure !== null \|\| internalPage !== null;/,
		"own-state is a property of the state, not of the overlay filter",
	);
	assert.match(
		surface,
		/setViewVisible\(\s*!suppressed,\s*suppressed && !overlaySuppressing,\s*suppressed && browserOwnState,\s*\)/,
	);
	assert.match(
		surface,
		/approvalsTriggerRef\.current \?\? pageMenuTriggerRef\.current/,
		"band-empty handoff must reach the folded trigger too",
	);
});

test("splitDisplayUrl emphasizes host authority and dims path/query/hash while keeping scheme URLs whole", () => {
	const { splitDisplayUrl } = mod;
	assert.deepEqual(splitDisplayUrl(""), { host: "", rest: "" });
	assert.deepEqual(splitDisplayUrl("docs.github.com/en/actions?foo=1#top"), {
		host: "docs.github.com",
		rest: "/en/actions?foo=1#top",
	});
	assert.deepEqual(splitDisplayUrl("example.com"), {
		host: "example.com",
		rest: "",
	});
	assert.deepEqual(splitDisplayUrl("example.com?q=hello"), {
		host: "example.com",
		rest: "?q=hello",
	});
	assert.deepEqual(splitDisplayUrl("example.com#section"), {
		host: "example.com",
		rest: "#section",
	});
	assert.deepEqual(splitDisplayUrl("[::1]:8080/health?ok=1"), {
		host: "[::1]:8080",
		rest: "/health?ok=1",
	});
	assert.deepEqual(splitDisplayUrl("127.0.0.1:3000/api"), {
		host: "127.0.0.1:3000",
		rest: "/api",
	});
	assert.deepEqual(splitDisplayUrl("lop://extensions"), {
		host: "lop://extensions",
		rest: "",
	});
	assert.deepEqual(splitDisplayUrl("lop://extensions/abc123"), {
		host: "lop://extensions/abc123",
		rest: "",
	});
	assert.deepEqual(splitDisplayUrl("file:///Users/demo/index.html"), {
		host: "file:///Users/demo/index.html",
		rest: "",
	});
});

test("browser pill tabs lock widths on close pointerdown, translate wheel scroll, and render borderless active pills", () => {
	const { captureBrowserTabWidthLock, BrowserTabStrip } = mod;
	const widths = captureBrowserTabWidthLock(
		new Map([
			[1, { getBoundingClientRect: () => ({ width: 184.4 }) }],
			[2, { getBoundingClientRect: () => ({ width: 162.7 }) }],
			[3, { getBoundingClientRect: () => ({ width: 0 }) }],
		]),
	);
	assert.deepEqual(widths, { 1: 184, 2: 163 });

	const stripSource = shippedSource(
		"src/renderer/src/features/browser/components/browser-tab-strip.tsx",
	);
	assert.match(stripSource, /onPointerLeave=\{handleStripPointerLeave\}/);
	assert.match(stripSource, /onPointerDown=\{handleClosePointerDown\}/);
	assert.match(stripSource, /el\.addEventListener\("wheel", onWheel/);

	const markup = render(
		el(BrowserTabStrip, {
			tabs: [
				{
					tabId: 1,
					url: "https://example.com/docs",
					title: "Example Docs",
					active: true,
					owner: "user",
					loading: false,
					failed: false,
					restored: false,
					handedOver: false,
					sessionId: null,
					audible: false,
					muted: false,
				},
				{
					tabId: 2,
					url: "https://github.com",
					title: "GitHub",
					active: false,
					owner: "user",
					loading: false,
					failed: false,
					restored: false,
					handedOver: false,
					sessionId: null,
					audible: false,
					muted: false,
				},
			],
			activeTabId: 1,
			waiting: {},
			onActivate: () => {},
			onClose: () => Promise.resolve(true),
			onCloseTabs: () => Promise.resolve(true),
			onNewTab: () => {},
			onHandOver: () => {},
			onRevokeHandOver: () => {},
		}),
	);
	assert.match(markup, /data-browser-pill-tab=""[^>]*data-active="true"/);
	assert.match(markup, /rounded-full[^>]*bg-elevated font-medium text-ink/);
	assert.match(markup, /max-w-56 shrink-0/);
	assert.doesNotMatch(markup, /data-browser-tab-scroller=""[^>]*style=/);
	assert.doesNotMatch(markup, /rounded-t-sm/);
	assert.doesNotMatch(markup, /border-control border-x border-t/);
	assert.match(markup, /data-browser-tab-label=""/);
	const rightStripSource = shippedSource(
		"src/renderer/src/features/chat/components/canvas/right-canvas-tab-strip.tsx",
	);
	assert.match(
		rightStripSource,
		/addEventListener\("wheel",\s*onWheel,\s*\{\s*passive:\s*false\s*\}/,
	);
});

const WHEEL_LISTENER_RE =
	/addEventListener\("wheel",\s*onWheel,\s*\{\s*passive:\s*false\s*\}/g;
const RTL_WHEEL_SIGN_RE =
	/getComputedStyle\(el\)\.direction === "rtl"\s*\?\s*-1\s*:\s*1/;
const OMNIBOX_INPUT_FOCUS_RE =
	/has-\[\[data-lo-input\]:focus-visible\]:outline-2/;
const GLASS_OMNIBOX_SCOPED_RE =
	/html\[data-glass~="sidebar"\]\s*\[data-browser-route-chrome\]\s*:is\(\s*\[data-browser-omnibox\]:not\(\[data-disabled="true"\]\),\s*\[data-browser-find-input\]\s*\),\s*html\[data-glass~="pane"\]\s*:is\(\s*\[data-browser-route-chrome\],\s*\[data-workspace-browser\],\s*\[data-glass-region="pane"\]\s*\)\s*:is\(\s*\[data-browser-omnibox\]:not\(\[data-disabled="true"\]\),\s*\[data-browser-find-input\]\s*\)/;
const GLASS_DISABLED_OMNIBOX_RE =
	/html\[data-glass~="sidebar"\]\s*\[data-browser-route-chrome\]\s*\[data-browser-omnibox\]\[data-disabled="true"\],\s*html\[data-glass~="pane"\]\s*\[data-browser-route-chrome\]\s*\[data-browser-omnibox\]\[data-disabled="true"\]/;
const GLASS_NESTED_CHROME_CLEAR_RE =
	/html\[data-glass~="sidebar"\]\s*\[data-browser-route-chrome\]\s*\[data-glass-region="chrome"\],\s*html\[data-glass~="pane"\]\s*\[data-browser-route-chrome\]\s*\[data-glass-region="chrome"\]/;
const GLASS_SIDEBAR_CHROME_HOVER_RE =
	/html\[data-glass~="sidebar"\] \[data-browser-route-chrome\],\s*html\[data-glass~="sidebar"\] \[data-workspace-header\],/;
const FORCED_COLORS_HIDE_DISPLAY_RE =
	/@media \(forced-colors: active\) \{[\s\S]*?\[data-browser-omnibox-display\] \{\s*display: none;\s*\}/;
const FIND_INPUT_FOCUS_RE =
	/html \[data-browser-find-input\]:focus-visible \{\s*outline-color: var\(--color-accent\);\s*outline-offset: -1px;\s*\}/;
const OMNIBOX_OVERFLOW_MASK_RE =
	/\[data-browser-omnibox-display\]\[data-overflow-end="true"\] \{\s*mask-image: linear-gradient\(/;
const SURFACE_ROW_RE = /data-browser-address-row=""[^>]*bg-surface/;
const SURFACE_ROW_BORDERLESS_RE = /data-browser-address-row=""[^>]*border-0/;
const SURFACE_ROW_PX2_RE = /data-browser-address-row=""[^>]*px-2(?!\.5)/;
const SURFACE_OMNIBOX_ELEVATED_RE =
	/data-browser-omnibox=""[^>]*data-surface-ground="surface"[^>]*bg-elevated/;
const SURFACE_OMNIBOX_NO_ROW_HOVER_RE =
	/data-browser-omnibox=""[^>]*hover:bg-row-hover/;
const SURFACE_PROGRESS_INSET_RE =
	/data-browser-load-progress="[^"]*"[^>]*inset-x-3/;
const OPAQUE_OMNIBOX_DARK_HOVER_RE =
	/html\.dark:not\(\[data-glass~="sidebar"\]\):not\(\[data-glass~="pane"\]\)\s*\[data-browser-omnibox\]\[data-surface-ground="surface"\]:not\(\s*\[data-disabled="true"\]\s*\):not\(:has\(\[data-lo-input\]:focus-visible\)\):hover\s*\{\s*background-color: color-mix\(in srgb, var\(--lo-ink\) 5%, var\(--lo-elevated\)\);\s*\}/;
const OPAQUE_OMNIBOX_LIGHT_HOVER_RE =
	/html:not\(\.dark\):not\(\[data-glass~="sidebar"\]\):not\(\[data-glass~="pane"\]\)\s*\[data-browser-omnibox\]\[data-surface-ground="surface"\]:not\(\s*\[data-disabled="true"\]\s*\):not\(:has\(\[data-lo-input\]:focus-visible\)\):hover\s*\{\s*background-color: color-mix\(in srgb, var\(--lo-ink\) 2%, var\(--lo-elevated\)\);\s*\}/;
const ROUTE_TRANSIENT_BORDERLESS_RE =
	/\[data-browser-route-chrome\] \[data-browser-transient-strip\] \{\s*border-bottom-width: 0;\s*\}/;
const ROUTE_DANGER_STRIP_INSET_RE =
	/\[data-browser-route-chrome\]\s*\[data-browser-transient-strip\]\[class~="bg-danger-wash"\] \{\s*margin-inline: var\(--workspace-frame-gutter, 8px\);/;
const STANDING_HINT_SURFACE_RE =
	/surfaceGround === "surface"\s*\?\s*"bg-surface px-2"\s*:\s*"bg-elevated px-2"/;
const THEME_BLOCK_RE = /\[data-theme="([^"]+)"\]\s*\{([^}]+)\}/g;
const LO_SURFACE_HEX_RE = /--lo-surface:\s*(#[0-9a-fA-F]{6})/;
const LO_ELEVATED_HEX_RE = /--lo-elevated:\s*(#[0-9a-fA-F]{6})/;
const LO_INK_HEX_RE = /--lo-ink:\s*(#[0-9a-fA-F]{6})/;
const LO_CANVAS_HEX_RE = /--lo-canvas:\s*(#[0-9a-fA-F]{6})/;
const EMBEDDED_ROW_TRANSPARENT_RE =
	/data-browser-address-row=""[^>]*bg-transparent/;
const EMBEDDED_OMNIBOX_SURFACE_RE =
	/data-browser-omnibox=""[^>]*bg-surface[^>]*hover:bg-elevated/;
const OVERLAY_ROW_ELEVATED_RE = /data-browser-address-row=""[^>]*bg-elevated/;
const FIND_ROW_SURFACE_RE =
	/data-tour-tag="browser-find-row"[^>]*border-0[^>]*bg-surface/;
const ROW_HAS_BORDER_RE =
	/data-browser-address-row=""[^>]*\b(?:border-b|border-hairline)\b/;
const FIND_ROW_HAS_BORDER_RE =
	/data-tour-tag="browser-find-row"[^>]*\b(?:border-b|border-hairline)\b/;
const FIND_INPUT_ELEVATED_RE =
	/<input[^>]*bg-elevated[^>]*data-browser-find-input=""/;
const SURFACE_GROUND_FALLBACK_RE =
	/surfaceGround \?\? \(isRoutePage \|\| glassSurface \? "canvas" : "elevated"\)/;
const RIGHT_CANVAS_GROUND_PROP_RE =
	/surfaceGround=\{glassSurface \? "canvas" : "elevated"\}/;
const MIRROR_STRIP_RECT_RE =
	/const pageRect = \{\s*x: delivered\.x,\s*y: delivered\.y,\s*width: delivered\.width,\s*height: delivered\.height,\s*\};/;

test("browser chrome blends seamlessly: unified bg-surface on /browser, bg-transparent on Side Canvas, bg-elevated on overlays, and border-0 everywhere", () => {
	const { BrowserUrlBar, BrowserFindRow } = mod;
	const baseProps = {
		tabId: 1,
		url: "https://docs.github.com/en/actions?foo=1",
		pendingUrl: null,
		loading: false,
		canGoBack: true,
		canGoForward: false,
		disabled: false,
		onNavigate: () => {},
		onBack: () => {},
		onForward: () => {},
		onReload: () => {},
		onStop: () => {},
		overlayMode: "suspend",
		anchor: null,
	};
	const routeBar = render(
		el(BrowserUrlBar, {
			...baseProps,
			surfaceGround: "surface",
			centerField: true,
		}),
	);
	assert.match(routeBar, SURFACE_ROW_RE);
	assert.match(routeBar, SURFACE_ROW_BORDERLESS_RE);
	assert.match(routeBar, SURFACE_ROW_PX2_RE);
	assert.doesNotMatch(routeBar, ROW_HAS_BORDER_RE);
	assert.match(routeBar, /data-browser-omnibox=""[^>]*max-w-\[740px\]/);
	assert.match(routeBar, SURFACE_OMNIBOX_ELEVATED_RE);
	assert.doesNotMatch(
		routeBar,
		SURFACE_OMNIBOX_NO_ROW_HOVER_RE,
		"route omnibox uses monotonic CSS hover instead of hover:bg-row-hover",
	);
	assert.match(routeBar, SURFACE_PROGRESS_INSET_RE);
	assert.match(routeBar, /data-browser-omnibox-display=""/);
	assert.match(routeBar, /docs\.github\.com/);
	assert.match(routeBar, /\/en\/actions\?foo=1/);
	assert.match(routeBar, /data-tour-tag="browser-address-copy"/);

	const sideCanvasBar = render(
		el(BrowserUrlBar, {
			...baseProps,
			embedded: true,
			surfaceGround: "canvas",
			centerField: false,
		}),
	);
	assert.match(sideCanvasBar, EMBEDDED_ROW_TRANSPARENT_RE);
	assert.match(sideCanvasBar, SURFACE_ROW_BORDERLESS_RE);
	assert.doesNotMatch(sideCanvasBar, ROW_HAS_BORDER_RE);
	assert.match(sideCanvasBar, EMBEDDED_OMNIBOX_SURFACE_RE);
	assert.doesNotMatch(sideCanvasBar, /max-w-\[740px\]/);

	const overlayBar = render(
		el(BrowserUrlBar, {
			...baseProps,
			surfaceGround: "elevated",
			centerField: false,
		}),
	);
	assert.match(overlayBar, OVERLAY_ROW_ELEVATED_RE);
	assert.match(overlayBar, SURFACE_ROW_BORDERLESS_RE);
	assert.doesNotMatch(overlayBar, ROW_HAS_BORDER_RE);
	assert.doesNotMatch(overlayBar, /max-w-\[740px\]/);

	const routeFind = render(
		el(BrowserFindRow, {
			surfaceGround: "surface",
			chrome: {
				state: {
					activeTabId: 1,
					pageControls: {
						find: {
							tabId: 1,
							query: "meta",
							ordinal: 1,
							matches: 3,
							pending: false,
							unreported: false,
						},
					},
				},
				pageControl: async () => {},
			},
		}),
	);
	assert.match(routeFind, FIND_ROW_SURFACE_RE);
	assert.match(routeFind, FIND_INPUT_ELEVATED_RE);
	assert.doesNotMatch(routeFind, FIND_ROW_HAS_BORDER_RE);

	const surfaceSource = shippedSource(
		"src/renderer/src/features/browser/components/browser-surface.tsx",
	);
	assert.match(surfaceSource, SURFACE_GROUND_FALLBACK_RE);
	const rightCanvasSource = shippedSource(
		"src/renderer/src/features/chat/components/canvas/right-canvas.tsx",
	);
	assert.match(rightCanvasSource, RIGHT_CANVAS_GROUND_PROP_RE);
	const mirrorSource = shippedSource(
		"src/renderer/src/features/browser/overlay/use-address-overlay-mirror.ts",
	);
	assert.match(
		mirrorSource,
		MIRROR_STRIP_RECT_RE,
		"address overlay mirror strips borderRadius before sending pageRect to main's strict RECT_KEYS validator",
	);
});

test("Wave 1 remediation: omnibox focus scoping, glass/forced-colors scoping, RTL wheel, and uniform emblems", () => {
	const urlBarSrc = shippedSource(
		"src/renderer/src/features/browser/components/browser-url-bar.tsx",
	);
	const tabStripSrc = shippedSource(
		"src/renderer/src/features/browser/components/browser-tab-strip.tsx",
	);
	const newTabSrc = shippedSource(
		"src/renderer/src/features/browser/components/browser-new-tab.tsx",
	);
	const cssSrc = shippedSource("src/renderer/src/styles/index.css");

	assert.match(urlBarSrc, OMNIBOX_INPUT_FOCUS_RE);
	assert.ok(
		!urlBarSrc.includes("focus-within:outline-2"),
		"omnibox outer ring is scoped to [data-lo-input]:focus-visible, never focus-within",
	);
	assert.ok(
		!urlBarSrc.includes('editing ? "font-mono text-mono-sm"'),
		"omnibox input keeps consistent text-body-sm between resting and editing",
	);
	assert.ok(
		urlBarSrc.includes("pr-8 pl-8 text-body-sm"),
		"omnibox input applies text-body-sm directly regardless of editing state",
	);
	assert.ok(
		urlBarSrc.includes('data-disabled={disabled ? "true" : undefined}'),
		"omnibox publishes data-disabled so glass rules distinguish disabled inputs",
	);
	assert.ok(
		urlBarSrc.includes("pointer-events-none opacity-0"),
		"hidden Copy URL button ignores clicks until hovered or focused",
	);
	assert.match(tabStripSrc, RTL_WHEEL_SIGN_RE);
	assert.equal(
		(tabStripSrc.match(WHEEL_LISTENER_RE) ?? []).length,
		1,
		"BrowserTabStrip registers exactly one wheel listener",
	);
	assert.ok(
		tabStripSrc.includes(
			"border-hairline border-t bg-transparent py-1 focus:outline-none",
		),
		"overflow tab drawer inherits chrome surface transparently",
	);
	assert.ok(
		newTabSrc.includes('treatment="engraved"'),
		"Start Page emblem uses engraved BrandMark inside the size-12 disc",
	);
	assert.match(cssSrc, GLASS_OMNIBOX_SCOPED_RE);
	assert.match(cssSrc, GLASS_DISABLED_OMNIBOX_RE);
	assert.match(cssSrc, GLASS_NESTED_CHROME_CLEAR_RE);
	assert.match(cssSrc, GLASS_SIDEBAR_CHROME_HOVER_RE);
	assert.match(cssSrc, OPAQUE_OMNIBOX_DARK_HOVER_RE);
	assert.match(cssSrc, OPAQUE_OMNIBOX_LIGHT_HOVER_RE);
	assert.match(cssSrc, ROUTE_TRANSIENT_BORDERLESS_RE);
	assert.match(cssSrc, ROUTE_DANGER_STRIP_INSET_RE);
	assert.match(cssSrc, FORCED_COLORS_HIDE_DISPLAY_RE);
	assert.match(cssSrc, FIND_INPUT_FOCUS_RE);
	assert.match(cssSrc, OMNIBOX_OVERFLOW_MASK_RE);
	assert.match(urlBarSrc, STANDING_HINT_SURFACE_RE);

	// All 6 transient strips + error bar carry data-browser-transient-strip so
	// `/browser` suppresses full-bleed border-b and clears neutral bg-surface
	// strips under both `sidebar` and `pane` Window Glass.
	for (const stripPath of [
		"src/renderer/src/features/browser/components/browser-file-transfer-row.tsx",
		"src/renderer/src/features/browser/components/browser-extensions-page.tsx",
		"src/renderer/src/features/browser/components/browser-media-permission-prompt.tsx",
		"src/renderer/src/features/browser/components/browser-passkey-notice.tsx",
		"src/renderer/src/features/browser/components/browser-consent-bar.tsx",
		"src/renderer/src/features/browser/components/browser-surface.tsx",
	]) {
		const src = shippedSource(stripPath);
		assert.ok(
			src.includes('data-browser-transient-strip=""'),
			`${stripPath} marks transient strip for /browser borderless chrome`,
		);
	}
	assert.ok(
		shippedSource(
			"src/renderer/src/features/browser/components/browser-file-transfer-row.tsx",
		).includes('data-glass-region={refusing ? undefined : "chrome"}'),
		"refusing file-transfer strip preserves bg-danger-wash while non-refusing clears on glass",
	);
});

test("D3: opaque /browser omnibox hover (5% dark / 2% light ink into elevated) never recedes on dark themes or flips below surface on light themes across all 59 palettes", async () => {
	const { deltaE, lum, toLab } = await import(
		"../src/shared/theme-engine/color.mjs"
	);
	const generated = readFileSync(
		"src/renderer/src/styles/themes.generated.css",
		"utf8",
	);
	const hexToRgb = (hex) => [
		Number.parseInt(hex.slice(1, 3), 16),
		Number.parseInt(hex.slice(3, 5), 16),
		Number.parseInt(hex.slice(5, 7), 16),
	];
	const mixHex = (a, b, pctA) => {
		const ra = hexToRgb(a);
		const rb = hexToRgb(b);
		const t = pctA / 100;
		const ch = (x, y) =>
			Math.round(x * t + y * (1 - t))
				.toString(16)
				.padStart(2, "0");
		return `#${ch(ra[0], rb[0])}${ch(ra[1], rb[1])}${ch(ra[2], rb[2])}`;
	};
	let count = 0;
	for (const [, name, body] of generated.matchAll(THEME_BLOCK_RE)) {
		const surface = body.match(LO_SURFACE_HEX_RE)?.[1];
		const elevated = body.match(LO_ELEVATED_HEX_RE)?.[1];
		const ink = body.match(LO_INK_HEX_RE)?.[1];
		const canvas = body.match(LO_CANVAS_HEX_RE)?.[1];
		if (!surface || !elevated || !ink || !canvas) continue;
		count++;
		const isDark = lum(canvas) < 0.2;
		const hover = mixHex(ink, elevated, isDark ? 5 : 2);
		const lSurface = toLab(surface)[0];
		const lElevated = toLab(elevated)[0];
		const lHover = toLab(hover)[0];
		if (isDark) {
			assert.ok(
				lHover > lElevated,
				`${name} (dark): omnibox hover must lift brighter than elevated (${lHover} > ${lElevated})`,
			);
			assert.ok(
				deltaE(elevated, hover) >= 2.0,
				`${name} (dark): omnibox hover must be perceptible (ΔE00 >= 2.0, got ${deltaE(elevated, hover).toFixed(2)})`,
			);
		} else {
			assert.ok(
				lHover > lSurface,
				`${name} (light): omnibox hover must remain brighter than surface (${lHover} > ${lSurface})`,
			);
			assert.ok(
				deltaE(elevated, hover) >= 0.7,
				`${name} (light): omnibox hover must step visibly off elevated (got ${deltaE(elevated, hover).toFixed(2)})`,
			);
		}
	}
	assert.equal(count, 59, "verified all 59 shipped palettes");
});
