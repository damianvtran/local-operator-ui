/** Drive the real provider, preload and main surface with Electron replaced at
 * the IPC boundary. Only the fixture config root may receive a Computer file. */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { loadPalettes } from "./palette-source.mjs";

const css = readFileSync(
	"src/renderer/src/styles/themes.generated.css",
	"utf8",
);
const { window } = new JSDOM(`<style>${css}</style><div id="root"></div>`, {
	url: "http://localhost/",
});
after(() => window.close());
Object.assign(globalThis, {
	window,
	document: window.document,
	localStorage: window.localStorage,
	getComputedStyle: window.getComputedStyle.bind(window),
	IS_REACT_ACT_ENVIRONMENT: true,
});

const handlers = new Map();
const webContents = { mainFrame: {}, send() {} };
const owner = { sender: webContents, senderFrame: webContents.mainFrame };
const electron = {
	app: new EventEmitter(),
	nativeTheme: new EventEmitter(),
	ipcMain: {
		handle: (channel, fn) => handlers.set(channel, fn),
		removeHandler: (channel) => handlers.delete(channel),
	},
	ipcRenderer: {
		invoke: async (channel, report) => handlers.get(channel)(owner, report),
	},
	contextBridge: {
		exposeInMainWorld: (key, api) => {
			window[key] = api;
		},
	},
};
const bundle = await build({
	stdin: {
		contents: `
			import './src/preload/index';
			export { act, createElement } from 'react';
			export { createRoot } from 'react-dom/client';
			export { ThemeProvider } from './src/renderer/src/shared/themes/theme-provider';
			export { saveCustomTheme } from './src/renderer/src/shared/themes/custom-theme-store';
			export { useUiPreferencesStore as store } from './src/renderer/src/shared/store/ui-preferences-store';
			export { reportWindowChromeColors } from './src/renderer/src/shared/hooks/use-window-chrome';
			export { attachWindowSurface } from './src/main/window-surface';
			export { resolveLaunchWindowGlass } from './src/main/window-glass';
			export { readPersistedWindowChrome } from './src/main/window-chrome';
			export { quickSendConfigDir } from './src/main/local-config';
			export { DEFAULT_WINDOW_CHROME_COLORS, WINDOW_CHROME_REPORT_CHANNEL } from './src/shared/window-chrome';`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "cjs",
	packages: "external",
	platform: "node",
	write: false,
	define: { "import.meta.env": "{}", "process.contextIsolated": "true" },
	alias: {
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
		"@renderer": "./src/renderer/src",
	},
	tsconfig: "tsconfig.app.json",
});
const require = createRequire(import.meta.url);
const module = { exports: {} };
new Function("require", "module", "exports", bundle.outputFiles[0].text)(
	(name) => {
		if (name === "electron") return electron;
		if (name === "@electron-toolkit/preload") return { electronAPI: {} };
		return require(name);
	},
	module,
	module.exports,
);
const mod = module.exports;
const { act, store } = mod;

function attach(t, ownsComputer = true) {
	const dir = mkdtempSync(join(tmpdir(), "computer-accent-"));
	const userDataDir = join(dir, "profile");
	// A regression to an ambient fallback must fail here, not write live state.
	const previous = process.env.LOCAL_OPERATOR_CONFIG_DIR;
	const foreign = join(dir, "unrelated-profile");
	process.env.LOCAL_OPERATOR_CONFIG_DIR = foreign;
	t.after(() => {
		if (previous === undefined)
			Reflect.deleteProperty(process.env, "LOCAL_OPERATOR_CONFIG_DIR");
		else process.env.LOCAL_OPERATOR_CONFIG_DIR = previous;
		const wroteElsewhere = existsSync(foreign);
		rmSync(dir, { recursive: true, force: true });
		assert.equal(wroteElsewhere, false);
	});
	const configDir = mod.quickSendConfigDir({
		LOCAL_OPERATOR_CONFIG_DIR: join(dir, "config"),
	});
	const path = join(configDir, "run", "computer-use", "accent.hex");
	const log = () => {};
	const surface = mod.attachWindowSurface({
		window: Object.assign(new EventEmitter(), {
			webContents,
			isDestroyed: () => false,
			isFocused: () => false,
			setBackgroundColor() {},
			setTitleBarOverlay() {},
		}),
		userDataDir,
		glass: mod.resolveLaunchWindowGlass({
			userDataDir,
			osVersion: "27",
			environment: {},
		}),
		chrome: {
			mode: "integrated",
			colors: mod.DEFAULT_WINDOW_CHROME_COLORS,
			headless: !ownsComputer,
			computerConfigDir: ownsComputer ? configDir : undefined,
			log,
		},
		log,
	});
	t.after(() => {
		surface.chrome.dispose();
		surface.glass.dispose();
	});
	assert.equal(existsSync(configDir), false, "launch colours are not a report");
	return {
		path,
		userDataDir,
		report: handlers.get(mod.WINDOW_CHROME_REPORT_CHANNEL),
	};
}

test("Computer follows the painted role across all palettes, compositions and same-id edits", async (t) => {
	const { path } = attach(t);
	const accent = () => readFileSync(path, "utf8");
	const root = mod.createRoot(document.getElementById("root"));
	t.after(() => act(() => root.unmount()));
	await act(() => root.render(mod.createElement(mod.ThemeProvider)));
	assert.equal(accent(), "#38c96a");
	if (process.platform !== "win32")
		assert.equal(statSync(path).mode & 0o777, 0o600);
	const palettes = loadPalettes();
	assert.equal(palettes.length, 59);
	for (const { id, palette } of palettes) {
		await act(() => store.getState().setTheme(id));
		assert.equal(accent(), palette.accent, id);
	}
	await act(() => store.getState().setTheme("localOperatorLight"));
	assert.equal(accent(), "#137742");
	await act(() => store.getState().setTheme("localOperatorDark"));
	await act(() => store.getState().addCustomAccent("#2563EB", "dark"));
	const html = document.documentElement;
	const painted = () =>
		getComputedStyle(html).getPropertyValue("--lo-accent").trim();
	assert.notEqual(accent(), "#38c96a");
	assert.equal(accent(), painted());
	const saved = {
		format: "local-operator-theme",
		version: 1,
		name: "Fixture",
		id: "custom-fixture",
		base: "localOperatorDark",
		seeds: {},
		overrides: {},
		updatedAt: 1,
	};
	await act(() => {
		store.getState().setAccent("dark", { kind: "theme" });
		mod.saveCustomTheme(saved);
		store.setState({ customThemeId: saved.id });
	});
	assert.equal(accent(), "#38c96a");
	await act(() =>
		mod.saveCustomTheme({
			...saved,
			overrides: { accent: "#FFBE21" },
			updatedAt: 2,
		}),
	);
	assert.equal(accent(), "#FFBE21");
	const preferences = localStorage.getItem("ui-preferences-storage");
	await act(() => store.getState().setTheme("localOperatorLight"));
	assert.equal(accent(), "#137742");
	localStorage.setItem("ui-preferences-storage", preferences);
	await act(async () => store.persist.rehydrate());
	assert.equal(accent(), "#FFBE21", "restored saved theme");
	const before = openSync(path, "r");
	t.after(() => closeSync(before));
	for (const value of ["#AABBCC", "#0099aa", "#ff8811"]) {
		html.style.setProperty("--lo-accent", value);
		mod.reportWindowChromeColors(html.dataset.theme);
	}
	assert.equal(accent(), "#ff8811");
	assert.equal(readFileSync(before, "utf8"), "#FFBE21", "atomic replacement");
	html.style.removeProperty("--lo-accent");
});

const palette = {
	themeId: "fixture",
	colors: mod.DEFAULT_WINDOW_CHROME_COLORS,
	accent: "#aBC012",
};
test("only complete owner palette reports publish seven ASCII bytes", async (t) => {
	const { path, report } = attach(t);
	assert.equal(report({ ...owner, sender: {} }, palette), false);
	assert.equal(report({ ...owner, senderFrame: {} }, palette), false);
	assert.equal(report({ ...owner, senderFrame: null }, palette), false);
	assert.equal(
		report(owner, { ...palette, colors: { ground: "not a colour" } }),
		false,
	);
	report(owner, { ...palette, colors: { ground: "#abcdef" } });
	report(owner, { ...palette, themeId: undefined });
	report(owner, { cornerGround: "#ffffff", accent: palette.accent });
	assert.equal(existsSync(path), false);
	assert.equal(await window.api.windowChrome.report(palette), true);
	await window.api.windowChrome.report({ cornerGround: "#123456" });
	for (const accent of [
		null,
		0,
		{},
		["#111111"],
		"#abc",
		"#11223344",
		"#112233\n",
		"#ffffff ",
		"#１23456",
		"#ffffff".repeat(10000),
		"rgb(1,2,3)",
	]) {
		report(owner, { ...palette, accent });
		assert.equal(readFileSync(path, "utf8"), palette.accent);
	}
});

test("a profile without Computer never writes, even for a valid report", (t) => {
	const { path, report } = attach(t, false);
	assert.equal(report(owner, palette), true);
	assert.equal(existsSync(path), false);
});

test("a failed accent replacement leaves chrome intact, cleans staging and can retry", (t) => {
	const { path, report, userDataDir } = attach(t);
	mkdirSync(path, { recursive: true });
	assert.equal(report(owner, palette), true);
	assert.equal(
		mod.readPersistedWindowChrome(userDataDir).themeId,
		palette.themeId,
	);
	assert.deepEqual(readdirSync(dirname(path)), ["accent.hex"]);
	rmSync(path, { recursive: true });
	assert.equal(report(owner, palette), true);
	assert.equal(readFileSync(path, "utf8"), palette.accent);
});
