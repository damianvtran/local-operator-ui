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
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import { build } from "esbuild";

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
	} finally {
		mock.timers.reset();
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
