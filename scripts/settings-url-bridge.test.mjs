import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { build } from "esbuild";

/*
 * THE `/settings` URL SHIM (`use-settings-route.ts`).
 *
 * Settings is a dialog; the router never shows it. A stale `/settings…` URL
 * (persisted hash, a capture rig, a story) is rendered over a BACKGROUND
 * location - the last location that was not Settings, `/chat` on a cold
 * launch - while an effect opens the dialog and replaces the URL with that
 * background. The pure step is pinned here, plus the one source rule that
 * keeps the view underneath MOUNTED: `useRoutes` always receives a location.
 */

const bundle = await build({
	stdin: {
		contents: `export { nextSettingsBackground, isSettingsPath, COLD_BACKGROUND } from "./src/renderer/src/shared/hooks/use-settings-route";`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	alias: {
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
	},
	define: { "import.meta.env": "{}" },
	write: false,
});
const { nextSettingsBackground, isSettingsPath, COLD_BACKGROUND } =
	await import(
		`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
	);

const at = (pathname, search = "", key = pathname) => ({
	pathname,
	search,
	hash: "",
	state: null,
	key,
});

test("off /settings the background is the real location, and is remembered", () => {
	const chat = at("/chat/abc", "?q=1");
	const step = nextSettingsBackground(null, chat);
	assert.equal(step.background, chat, "the SAME object, so nothing re-renders");
	assert.equal(step.lastOutside, chat);
});

test("on /settings the background is the last outside location", () => {
	const chat = at("/chat/abc");
	const step = nextSettingsBackground(
		chat,
		at("/settings", "?section=updates"),
	);
	assert.equal(step.background, chat);
	assert.equal(step.lastOutside, chat, "a hit does not overwrite the memory");
});

test("a cold launch on /settings renders /chat underneath", () => {
	const step = nextSettingsBackground(null, at("/settings"));
	assert.equal(step.background, COLD_BACKGROUND);
	assert.equal(step.background.pathname, "/chat");
	assert.equal(step.lastOutside, null);
});

test("only exact Settings and legacy Plugins paths are hits", () => {
	assert.equal(isSettingsPath("/settings"), true);
	assert.equal(isSettingsPath("/plugins"), true);
	assert.equal(isSettingsPath("/plugins-old"), false);
	assert.equal(isSettingsPath("/settings-old"), false);
	assert.equal(isSettingsPath("/settings/x"), false);
	assert.equal(isSettingsPath("/chat"), false);
});

test("legacy Plugins preserves the outside route or cold chat, just like Settings", () => {
	const hit = at("/plugins", "?mcp=linear");
	const before = at("/chat/other", "?fixture=1");
	assert.deepEqual(nextSettingsBackground(before, hit), {
		background: before,
		lastOutside: before,
	});
	assert.deepEqual(nextSettingsBackground(null, hit), {
		background: COLD_BACKGROUND,
		lastOutside: null,
	});
});

test("the shell always passes a location to useRoutes and routes no dialog URL", () => {
	const app = readFileSync("src/renderer/src/app.tsx", "utf8");
	/*
	 * React Router adds its LocationContext wrapper only when `useRoutes` gets
	 * a location argument; toggling between "none" and "one" would remount the
	 * view under the dialog. So there is exactly one call and it always passes
	 * the bridge's background.
	 */
	const calls = [...app.matchAll(/useRoutes\(([^)]*)\)/g)].map((m) => m[1]);
	assert.deepEqual(calls, ["routes, backgroundLocation"]);
	assert.match(app, /const backgroundLocation = useSettingsUrlBridge\(\);/);
	assert.match(app, /const \{ pathname, search \} = backgroundLocation;/);
	// The shell also observes real visits before the Settings shim replaces
	// the URL. That location is for cancellation only, never a render input.
	const visitReads = app
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => /\b(?:useLocation\(|actualLocation\b)/.test(line));
	assert.deepEqual(
		visitReads,
		[
			"const actualLocation = useLocation();",
			"observeBrowserHandoffRoute(actualLocation.pathname, actualLocation.state);",
			"}, [actualLocation]);",
		],
		"only the handoff dismissal effect can read the real location",
	);
	assert.doesNotMatch(
		app,
		/path="\/(?:settings|plugins)"/,
		"no route element for a settings dialog URL",
	);
	assert.doesNotMatch(app, /SettingsPage/);
	assert.match(app, /<SettingsDialog \/>/);
	const hook = readFileSync(
		"src/renderer/src/shared/hooks/use-settings-route.ts",
		"utf8",
	);
	assert.match(
		hook,
		/openSettings\(parseSettingsHref\(`\$\{location\.pathname\}\$\{location\.search\}`\)\)/,
	);
	assert.match(hook, /\{ replace: true, state: background\.state \}/);
	assert.doesNotMatch(hook, /^\s*navigate\(-1\)/m);
});
