/**
 * The window rests when nobody is working in it (`window-attention.ts`).
 *
 * The defect was measured, not guessed: infinite animations held the renderer at
 * half a core and the GPU process at 15% while the app sat unfocused all night. So
 * the first test is the one that keeps it fixed - an infinite animation added
 * without the play-state token would bring the whole cost back for one spinner.
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

const load = async (contents, plugins = []) => {
	const { outputFiles } = await build({
		stdin: { contents, resolveDir: process.cwd() },
		bundle: true,
		format: "esm",
		platform: "node",
		write: false,
		plugins,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString("base64")}`
	);
};

const css = readFileSync("src/renderer/src/styles/index.css", "utf8").replace(
	/\/\*[\s\S]*?\*\//g,
	"",
);

test("every infinite animation in the stylesheet rests with the window", () => {
	const infinite = [
		...css.matchAll(
			/(?:animation|--animate-[\w-]+):([^;]*\binfinite\b[^;]*);/g,
		),
	].map((match) => match[1].replace(/\s+/g, " ").trim());
	assert.ok(infinite.length >= 8, "the sweep must find the animations");
	// The activity sweep is removed at rest rather than paused; its rule is below.
	assert.deepEqual(
		infinite.filter((value) => !value.includes("var(--lo-ambient-play)")),
		["lo-intent-shimmer-sweep 1.5s steps(90) infinite"],
	);
	assert.match(
		css,
		/:root\[data-ambient-motion="rest"\] \{\s*--lo-ambient-play: paused;/,
	);
	assert.match(
		css,
		/& \.lo-intent-shimmer-wave\[data-run="true"\] \{\s*display: none;/,
	);
});

const { createWindowAttention, activityRefreshDelay } = await load(
	`export * from "./src/renderer/src/shared/lib/window-attention";
	 export * from "./src/renderer/src/features/chat/activity-refresh";`,
);

test("attention follows the window, and an idle spell ends it", () => {
	mock.timers.enable({ apis: ["setTimeout", "Date"] });
	try {
		const attention = createWindowAttention(1_000);
		attention.noteInput();
		mock.timers.tick(5_000);
		assert.equal(attention.attended(), true, "nothing is timed before watch()");
		const stop = attention.watch();
		const seen = [];
		attention.subscribe((value) => seen.push(value));
		assert.equal(attention.attended(), true);

		attention.setWindowAttended(false);
		attention.setWindowAttended(false);
		attention.noteInput();
		assert.deepEqual(seen, [false], "input cannot attend an unfocused window");
		attention.setWindowAttended(true);
		assert.deepEqual(seen, [false, true]);

		mock.timers.tick(900);
		attention.noteInput();
		mock.timers.tick(900);
		assert.equal(attention.attended(), true, "input postpones idleness");
		mock.timers.tick(200);
		assert.equal(attention.attended(), false);
		attention.noteInput();
		assert.equal(attention.attended(), true, "and one input ends it");
		mock.timers.tick(1_100);
		assert.equal(attention.attended(), false, "idleness is watched for again");

		stop();
		assert.equal(attention.attended(), true, "an ended watch claims nothing");
		attention.watch();
		mock.timers.tick(1_000);
		assert.equal(
			attention.attended(),
			false,
			"a window that never gets an input goes idle too",
		);
	} finally {
		mock.timers.reset();
	}
});

/*
 * The module is imported by the sidebar and the transcript, so by most of the
 * renderer's suites. A five-minute timer armed on import kept every one of those
 * processes alive after its tests had passed, and the six CI shards ran out their
 * 40-minute deadline.
 */
const activeTimeouts = () =>
	process.getActiveResourcesInfo().filter((name) => name === "Timeout").length;

test("only a mounted app shell arms the idle timer, and unmounting clears it", async () => {
	const dom = new JSDOM("<main id='root'></main>", {
		url: "http://localhost/",
	});
	const saved = new Map();
	for (const [name, value] of Object.entries({
		window: dom.window,
		document: dom.window.document,
		IS_REACT_ACT_ENVIRONMENT: true,
	})) {
		saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
		Object.defineProperty(globalThis, name, {
			value,
			configurable: true,
			writable: true,
		});
	}
	try {
		const require = createRequire(import.meta.url);
		const React = require("react");
		const { createRoot } = require("react-dom/client");
		const { outputFiles } = await build({
			stdin: {
				contents:
					'export { useWindowAttention } from "./src/renderer/src/shared/hooks/use-window-attention"; export { windowAttention } from "./src/renderer/src/shared/lib/window-attention";',
				resolveDir: process.cwd(),
			},
			bundle: true,
			format: "cjs",
			platform: "node",
			packages: "external",
			write: false,
			alias: { "@shared": `${process.cwd()}/src/renderer/src/shared` },
		});
		const before = activeTimeouts();
		const mod = { exports: {} };
		new Function("require", "module", "exports", outputFiles[0].text)(
			require,
			mod,
			mod.exports,
		);
		const { useWindowAttention, windowAttention } = mod.exports;
		windowAttention.attended();
		windowAttention.noteInput();
		assert.equal(
			activeTimeouts(),
			before,
			"importing the module times nothing",
		);

		const Shell = () => {
			useWindowAttention();
			return null;
		};
		const root = createRoot(dom.window.document.getElementById("root"));
		await React.act(async () => root.render(React.createElement(Shell)));
		assert.equal(activeTimeouts(), before + 1, "mounting arms one timer");
		await React.act(async () => root.unmount());
		assert.equal(activeTimeouts(), before, "unmounting clears it");
		dom.window.dispatchEvent(new dom.window.Event("pointermove"));
		assert.equal(
			activeTimeouts(),
			before,
			"and no listener is left to re-arm it",
		);
	} finally {
		dom.window.close();
		for (const [name, descriptor] of saved) {
			if (descriptor) Object.defineProperty(globalThis, name, descriptor);
			else delete globalThis[name];
		}
	}
});

test("a window coming back runs React Query's focus pass; leaving does not", async () => {
	const dom = new JSDOM("<main id='root'></main>", {
		url: "http://localhost/",
	});
	const saved = new Map();
	for (const [name, value] of Object.entries({
		window: dom.window,
		document: dom.window.document,
		IS_REACT_ACT_ENVIRONMENT: true,
	})) {
		saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
		Object.defineProperty(globalThis, name, {
			value,
			configurable: true,
			writable: true,
		});
	}
	let React;
	let root;
	let unsubscribe;
	let client;
	try {
		const require = createRequire(import.meta.url);
		React = require("react");
		const { createRoot } = require("react-dom/client");
		const {
			QueryClient,
			QueryObserver,
			focusManager,
		} = require("@tanstack/react-query");
		const { outputFiles } = await build({
			stdin: {
				contents:
					'export { useWindowAttention } from "./src/renderer/src/shared/hooks/use-window-attention"; export { windowAttention } from "./src/renderer/src/shared/lib/window-attention";',
				resolveDir: process.cwd(),
			},
			bundle: true,
			format: "cjs",
			platform: "node",
			packages: "external",
			write: false,
			alias: { "@shared": `${process.cwd()}/src/renderer/src/shared` },
		});
		const mod = { exports: {} };
		new Function("require", "module", "exports", outputFiles[0].text)(
			require,
			mod,
			mod.exports,
		);
		const { useWindowAttention, windowAttention } = mod.exports;

		let reads = 0;
		client = new QueryClient({
			defaultOptions: {
				queries: {
					staleTime: 0,
					retry: false,
					gcTime: Number.POSITIVE_INFINITY,
				},
			},
		});
		client.mount();
		const observer = new QueryObserver(client, {
			queryKey: ["return-refresh"],
			queryFn: async () => ++reads,
			staleTime: 0,
			refetchOnWindowFocus: true,
		});
		unsubscribe = observer.subscribe(() => {});
		await new Promise((resolve) => setTimeout(resolve, 0));
		assert.equal(reads, 1, "mounting the observer reads once");

		const Shell = () => {
			useWindowAttention();
			return null;
		};
		root = createRoot(dom.window.document.getElementById("root"));
		await React.act(async () => root.render(React.createElement(Shell)));
		assert.equal(reads, 1, "rendering the shell does not read");

		await React.act(async () => windowAttention.setWindowAttended(false));
		assert.equal(reads, 1, "leaving the window does not read");
		assert.equal(
			focusManager.isFocused(),
			true,
			"and does not pause the interval polls that keep statuses live",
		);

		await React.act(async () => windowAttention.setWindowAttended(true));
		await new Promise((resolve) => setTimeout(resolve, 0));
		assert.equal(reads, 2, "coming back refreshes the stale query");

		await React.act(async () => root.unmount());
		root = undefined;
	} finally {
		unsubscribe?.();
		client?.clear();
		client?.unmount();
		if (root) await React.act(async () => root.unmount());
		dom.window.close();
		for (const [name, descriptor] of saved) {
			if (descriptor) Object.defineProperty(globalThis, name, descriptor);
			else delete globalThis[name];
		}
	}
});

test("a lone edge refreshes promptly and a stream of them at a bounded rate", () => {
	assert.equal(activityRefreshDelay(60_000, true), 400);
	assert.equal(activityRefreshDelay(60_000, false), 400);
	assert.equal(activityRefreshDelay(0, true), 2_000);
	assert.equal(activityRefreshDelay(0, false), 10_000);
});

test("main reports a window as attended only while someone can be in it", async () => {
	const { attachWindowChrome } = await load(
		'export { attachWindowChrome } from "./src/main/window-chrome";',
		[
			{
				name: "electron-stub",
				setup(b) {
					b.onResolve({ filter: /^electron$/ }, () => ({
						path: "electron",
						namespace: "stub",
					}));
					b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
						contents:
							"export const ipcMain = { handle() {}, removeHandler() {} }; export const Menu = {}; export const app = {}; export const nativeTheme = {}; export const BrowserWindow = {};",
					}));
				},
			},
		],
	);
	const facts = {
		focusable: true,
		focused: true,
		visible: true,
		minimized: false,
	};
	const sent = [];
	const window = Object.assign(new EventEmitter(), {
		isDestroyed: () => false,
		isFullScreen: () => false,
		isMaximized: () => false,
		isFocusable: () => facts.focusable,
		isFocused: () => facts.focused,
		isVisible: () => facts.visible,
		isMinimized: () => facts.minimized,
		setBackgroundColor() {},
		setTitleBarOverlay() {},
		webContents: { send: (_channel, state) => sent.push(state.attended) },
	});
	const userDataDir = mkdtempSync(join(tmpdir(), "lo-attended-"));
	try {
		const controller = attachWindowChrome({
			window,
			mode: "integrated",
			userDataDir,
			headless: true,
			log() {},
			colors: { ground: "#000", symbol: "#fff", symbolInactive: "#999" },
		});
		const after = (event, change) => {
			Object.assign(facts, change);
			window.emit(event);
			return sent.at(-1);
		};
		assert.equal(after("focus", {}), true);
		assert.equal(after("blur", { focused: false }), false);
		assert.equal(after("focus", { focused: true }), true);
		assert.equal(after("minimize", { minimized: true }), false);
		assert.equal(after("restore", { minimized: false }), true);
		assert.equal(after("hide", { visible: false }), false);
		// A harness window can never take focus, so it is never handed the resting app.
		assert.equal(after("show", { focusable: false, focused: false }), true);

		const count = sent.length;
		controller.dispose();
		for (const event of [
			"show",
			"hide",
			"minimize",
			"restore",
			"focus",
			"blur",
		])
			window.emit(event);
		assert.equal(sent.length, count, "dispose drops every listener");
	} finally {
		rmSync(userDataDir, { recursive: true, force: true });
	}
});
