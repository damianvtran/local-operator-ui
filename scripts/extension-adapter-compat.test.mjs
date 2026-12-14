// MV3 compatibility fixes carried in patches/electron-chrome-extensions@4.10.0.patch
// (the installed, patched dist is what runs here — not a copy):
// 1. Service workers: clients.matchAll defaults includeUncontrolled:true, because
//    Electron never puts extension pages under the worker's control. Without it
//    1Password's worker found no window clients and its popup stayed "Loading…"
//    (popup-hang lane, session 0808ecf0563b, op7-shim proof).
// 2. windows.getCurrent / getLastFocused never resolve null (MV3 workers threw
//    "Cannot read properties of null (reading 'id')" with no focused window).
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { test } from "node:test";
import vm from "node:vm";

const require = createRequire(import.meta.url);
const root = dirname(
	dirname(dirname(require.resolve("electron-chrome-extensions"))),
);
const preload = readFileSync(
	join(root, "dist/chrome-extension-api.preload.js"),
	"utf8",
);

function runPreload(type, href) {
	const seen = [];
	const clients = {
		matchAll(options) {
			seen.push(options);
			return Promise.resolve([]);
		},
	};
	const context = vm.createContext({
		require: () => electron,
		process: { type, contextIsolated: true },
		location: { href },
		clients,
		chrome: {
			i18n: { getMessage: () => "" },
			runtime: {
				id: "a".repeat(32),
				getManifest: () => ({ manifest_version: 3 }),
				onMessage: { addListener() {} },
			},
		},
		crypto: { randomUUID: () => "synthetic" },
		console: { log() {}, debug() {}, warn() {}, error() {} },
	});
	const ipcRenderer = Object.assign(new EventEmitter(), {
		send() {},
		invoke: async () => undefined,
	});
	const electron = {
		ipcRenderer,
		contextBridge: {
			exposeInMainWorld(name, value) {
				context[name] = value;
			},
			executeInMainWorld({ func }) {
				return vm.runInContext(`(${func.toString()})()`, context);
			},
		},
	};
	vm.runInContext(preload, context);
	return { context, seen };
}

test("extension worker: window-client queries include uncontrolled extension pages", async () => {
	const { context, seen } = runPreload(
		"service-worker",
		`chrome-extension://${"a".repeat(32)}/background.js`,
	);
	await context.clients.matchAll({ type: "window" });
	await context.clients.matchAll();
	// An explicit caller choice is respected.
	await context.clients.matchAll({
		type: "window",
		includeUncontrolled: false,
	});
	assert.deepEqual(JSON.parse(JSON.stringify(seen)), [
		{ type: "window", includeUncontrolled: true },
		{ includeUncontrolled: true },
		{ type: "window", includeUncontrolled: false },
	]);
});

test("extension pages (renderer) are left untouched", async () => {
	const { context, seen } = runPreload(
		"renderer",
		`chrome-extension://${"a".repeat(32)}/popup.html`,
	);
	await context.clients.matchAll({ type: "window" });
	assert.deepEqual(JSON.parse(JSON.stringify(seen)), [{ type: "window" }]);
});

test("ordinary web service workers never run injectExtensionAPIs or expose globalThis.electron", async () => {
	for (const href of [
		"https://example.com/sw.js",
		"http://127.0.0.1:8080/sw.js",
		"",
	]) {
		const { context, seen } = runPreload("service-worker", href);
		assert.equal(
			"electron" in context,
			false,
			`no globalThis.electron exposed for ${href || "(empty)"}`,
		);
		await context.clients.matchAll({ type: "window" });
		assert.deepEqual(
			JSON.parse(JSON.stringify(seen)),
			[{ type: "window" }],
			`clients.matchAll untouched for ${href || "(empty)"}`,
		);
	}
});

test("Electron 45 service-worker preload (location absent in isolated world, present in main world) injects ONLY for chrome-extension://", async () => {
	const runSplitWorlds = (mainHref) => {
		const seen = [];
		const mainWorld = vm.createContext({
			location: { href: mainHref },
			clients: {
				matchAll(options) {
					seen.push(options);
					return Promise.resolve([]);
				},
			},
			chrome: {
				i18n: { getMessage: () => "" },
				runtime: {
					id: "a".repeat(32),
					getManifest: () => ({ manifest_version: 3 }),
					onMessage: { addListener() {} },
				},
			},
			crypto: { randomUUID: () => "synthetic" },
			console: { log() {}, debug() {}, warn() {}, error() {} },
		});
		const ipcRenderer = Object.assign(new EventEmitter(), {
			send() {},
			invoke: async () => undefined,
		});
		const electron = {
			ipcRenderer,
			contextBridge: {
				exposeInMainWorld(name, value) {
					mainWorld[name] = value;
				},
				executeInMainWorld({ func }) {
					return vm.runInContext(`(${func.toString()})()`, mainWorld);
				},
			},
		};
		// Isolated preload world intentionally has NO `location` global, matching Electron 45 service workers.
		const preloadWorld = vm.createContext({
			require: () => electron,
			process: { type: "service-worker", contextIsolated: true },
			console: { log() {}, debug() {}, warn() {}, error() {} },
		});
		vm.runInContext(preload, preloadWorld);
		return { mainWorld, seen };
	};

	const ext = runSplitWorlds(
		`chrome-extension://${"a".repeat(32)}/background.js`,
	);
	await ext.mainWorld.clients.matchAll({ type: "window" });
	assert.deepEqual(JSON.parse(JSON.stringify(ext.seen)), [
		{ type: "window", includeUncontrolled: true },
	]);

	const web = runSplitWorlds("https://example.com/sw.js");
	assert.equal("electron" in web.mainWorld, false);
	await web.mainWorld.clients.matchAll({ type: "window" });
	assert.deepEqual(JSON.parse(JSON.stringify(web.seen)), [{ type: "window" }]);
});

test("S1-6: chrome-extension-api preload strips query and hash from warn/error console logs", () => {
	const preload = readFileSync(
		join(root, "dist/chrome-extension-api.preload.js"),
		"utf8",
	);
	assert.doesNotMatch(
		preload,
		/console\.(?:warn|error)\([^)]*location\.href/,
		"console warn/error must never log raw location.href with query/hash tokens",
	);
	const secretQuery = "?code=oauth_secret_123&token=vault_xyz";
	const secretHash = "#state=frag_secret_456";
	const origin = `chrome-extension://${"a".repeat(32)}`;
	const pathname = "/popup/index.html";
	const fullHref = `${origin}${pathname}${secretQuery}${secretHash}`;

	const captured = [];
	const makeElectron = (throwOnExpose) => ({
		ipcRenderer: {
			invoke: async () => undefined,
			addListener() {},
			removeListener() {},
			on() {},
			once() {},
			off() {},
			send() {},
		},
		contextBridge: {
			exposeInMainWorld() {
				if (throwOnExpose) throw new Error("bridge failed");
			},
			executeInMainWorld() {},
		},
		webFrame: { executeJavaScript() {} },
	});

	// Non-isolated warn path: logs origin + pathname only.
	vm.runInNewContext(preload, {
		require: () => makeElectron(false),
		process: { type: "renderer", contextIsolated: false },
		location: { href: fullHref, origin, pathname },
		console: {
			log() {},
			debug() {},
			warn: (...args) => captured.push(args.join(" ")),
			error: (...args) => captured.push(args.join(" ")),
		},
		globalThis: { chrome: { runtime: { id: "a".repeat(32) } } },
	});
	// Context-isolated error path: logs origin + pathname only.
	vm.runInNewContext(preload, {
		require: () => makeElectron(true),
		process: { type: "renderer", contextIsolated: true },
		location: { href: fullHref, origin, pathname },
		console: {
			log() {},
			debug() {},
			warn: (...args) => captured.push(args.join(" ")),
			error: (...args) => captured.push(args.join(" ")),
		},
	});

	const joined = captured.join("\n");
	assert.match(joined, new RegExp(`${origin}${pathname}`));
	assert.ok(!joined.includes("oauth_secret_123"), "query secret omitted");
	assert.ok(!joined.includes("frag_secret_456"), "hash secret omitted");
});

function getLastFocusedFrom(file) {
	const source = readFileSync(join(root, file), "utf8");
	const match = /\n {2}getLastFocused\(event\) \{\n([\s\S]*?)\n {2}\}\n/.exec(
		source,
	);
	assert.ok(match, `getLastFocused not found in ${file}`);
	return new Function(
		"_WindowsAPI",
		`return function getLastFocused(event) {\n${match[1]}\n};`,
	)({
		WINDOW_ID_NONE: -1,
	});
}

for (const file of ["dist/cjs/index.js", "dist/esm/index.mjs"])
	test(`${file}: windows.getCurrent never resolves null`, () => {
		const getLastFocused = getLastFocusedFrom(file);
		const live = { id: 7, isDestroyed: () => false };
		const dead = { id: 6, isDestroyed: () => true };
		const api = (lastFocused, windows) => ({
			ctx: {
				store: {
					getLastFocusedWindow: () => lastFocused,
					windows: new Set(windows),
				},
			},
			getWindowDetails: (win) => ({ id: win.id }),
		});
		assert.deepEqual(getLastFocused.call(api(live, [live]), {}), { id: 7 });
		// Never focused (headless/background launch): fall back to a live window.
		assert.deepEqual(getLastFocused.call(api(null, [dead, live]), {}), {
			id: 7,
		});
		// No window at all: a WINDOW_ID_NONE stub, not null.
		const none = getLastFocused.call(api(null, [dead]), {});
		assert.equal(none.id, -1);
		assert.deepEqual(none.tabs, []);
	});

test("the pnpm patch ships policy-option declarations, not only locally edited installed types", () => {
	// A local .d.ts edit made the main typecheck pass while clean CI failed
	// TS2353 on allowNativeMessaging (since replaced by the per-call
	// authorizeNativeMessaging predicate). The declarations must travel WITH the
	// runtime patch. Negative control: omitting the declaration diff fails even
	// when this developer's installed .d.ts already contains the fields.
	const patch = readFileSync(
		join(process.cwd(), "patches/electron-chrome-extensions@4.10.0.patch"),
		"utf8",
	);
	const declaration = patch.split(
		"diff --git a/dist/types/browser/index.d.ts b/dist/types/browser/index.d.ts",
	)[1];
	assert.ok(declaration, "clean-install declaration delta is present");
	for (const option of ["authorizeNativeMessaging", "openActionPopup"])
		assert.ok(declaration.includes(`+    ${option}?:`), option);
	// The revoke entry point main calls (manager.ts revokeNativeHost).
	assert.ok(
		declaration.includes("+    disconnectNativeHosts(extensionId: string"),
		"disconnectNativeHosts",
	);
	// The removed global switches must not linger as dead options.
	for (const removed of ["allowNativeMessaging", "allowNotifications"])
		assert.ok(!declaration.includes(`+    ${removed}?:`), removed);
});

for (const file of ["dist/cjs/index.js", "dist/esm/index.mjs"])
	test(`${file}: TabsAPI.onActivated guards re-entrant rollback and scopes active flags per window, and ExtensionStore recovers lastFocusedWindowId`, () => {
		const source = readFileSync(join(root, file), "utf8");
		assert.match(
			source,
			/if \(this\.ctx\.store\.getActiveTabFromWindow\(win\)\?\.id !== tabId\) return;/,
			`${file}: onActivated checks actual active tab after setActiveTab`,
		);
		assert.match(
			source,
			/if \(tabInfo\.windowId === win\?\.id\) \{\s*tabInfo\.active = tabId === cacheTabId;\s*\}/,
			`${file}: onActivated scopes tabDetailsCache update to the tab's window`,
		);
		assert.match(
			source,
			/removeWindow\(window\) \{[\s\S]{0,400}this\.lastFocusedWindowId = Array\.from\(this\.windows\)\.find\(\(w\) => !w\.isDestroyed\(\)\)\?\.id;/,
			`${file}: removeWindow recovers lastFocusedWindowId`,
		);
		assert.match(
			source,
			/if \(!windowHasTabs\) \{\s*this\.windows\.delete\(win\);[\s\S]{0,260}this\.lastFocusedWindowId = Array\.from\(this\.windows\)\.find\(\(w\) => !w\.isDestroyed\(\)\)\?\.id;/,
			`${file}: removeTab recovers lastFocusedWindowId when last tab of popup window closes`,
		);
	});
