import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { after, test } from "node:test";
import { build } from "esbuild";

/*
 * THE VOLUME CHANNEL'S EDGE (`voice.qwen.volume`): the renderer's value is
 * untrusted, so main drops anything that is not a finite number and clamps the
 * rest to a whole percent BEFORE it reaches the page. A refused sender never
 * reaches the page at all. `electron` is a recording stub; nothing else of the
 * module is exercised.
 */
const bundle = await build({
	stdin: {
		contents: 'export { registerQwenVoiceIPC } from "./src/main/desktop-ipc";',
		resolveDir: process.cwd(),
		loader: "ts",
	},
	bundle: true,
	format: "esm",
	platform: "node",
	packages: "external",
	write: false,
	plugins: [
		{
			name: "electron-stub",
			setup(b) {
				b.onResolve({ filter: /^electron$/ }, () => ({
					path: "electron",
					namespace: "stub",
				}));
				b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
					contents: `
						const handlers = (globalThis.__ipcHandlers ??= new Map());
						export const ipcMain = {
							handle: (channel, fn) => handlers.set(channel, fn),
							on: () => {}, removeHandler: () => {},
						};
						export const app = {}; export const BrowserWindow = class {};
						export const shell = {}; export const dialog = {};
						export const session = {}; export const clipboard = {};
						export const nativeImage = {}; export const screen = {};
						export const Menu = {}; export const webContents = {};
						export const protocol = {}; export const net = {};
						export const systemPreferences = {};
						export default { ipcMain, app };
					`,
					loader: "js",
				}));
			},
		},
	],
});
const path = new URL(`./_voice-volume-ipc-${process.pid}.mjs`, import.meta.url);
writeFileSync(path, bundle.outputFiles[0].text);
after(() => rmSync(path, { force: true }));
const { registerQwenVoiceIPC } = await import(path.href);

const URL_OK = "http://localhost:5173/";
function rig() {
	const applied = [];
	const keep = [];
	const frame = { url: URL_OK };
	const webContents = { mainFrame: frame };
	const window = { isDestroyed: () => false, webContents };
	globalThis.__ipcHandlers.clear();
	registerQwenVoiceIPC(() => window, URL_OK, {
		getEnabled: () => true,
		setEnabled: async () => true,
		result: () => true,
		speak: () => ({ spoken: true }),
		start: async () => ({}),
		getStatus: () => ({}),
		openMicSettings: () => {},
		pause: () => ({}),
		resume: () => ({}),
		setMuted: () => ({}),
		setVolume: (percent) => applied.push(percent),
		setKeepReading: (on) => keep.push(on),
	});
	const send = (value, event = { sender: webContents, senderFrame: frame }) =>
		globalThis.__ipcHandlers.get("voice.qwen.volume")(event, value);
	const sendKeep = (
		value,
		event = { sender: webContents, senderFrame: frame },
	) => globalThis.__ipcHandlers.get("voice.qwen.keep-reading")(event, value);
	return { applied, keep, send, sendKeep, webContents };
}

test("VOLUME IPC: a number is rounded and clamped to a whole percent before it reaches the page", async () => {
	const r = rig();
	for (const v of [0, 35, 49.6, 100, 180, -20]) await r.send(v);
	assert.deepEqual(r.applied, [0, 35, 50, 100, 100, 0]);
});

test("VOLUME IPC: anything that is not a finite number is dropped (the level stays, never silence)", async () => {
	const r = rig();
	for (const v of [
		Number.NaN,
		Number.POSITIVE_INFINITY,
		"70",
		null,
		undefined,
		{},
		[50],
	])
		await r.send(v);
	assert.deepEqual(r.applied, []);
});

test("VOLUME IPC: a sender that is not the main window's own frame is refused and nothing is applied", async () => {
	const r = rig();
	await assert.rejects(
		async () =>
			r.send(50, { sender: {}, senderFrame: { url: "https://evil.example/" } }),
		/cannot use desktop controls/,
	);
	assert.deepEqual(r.applied, []);
});

test("KEEP-READING IPC: only a real boolean true switches it on; anything else is off", async () => {
	const r = rig();
	for (const v of [true, false, "true", 1, null, undefined, {}])
		await r.sendKeep(v);
	assert.deepEqual(r.keep, [true, false, false, false, false, false, false]);
});

test("KEEP-READING IPC: a sender that is not the main window's own frame is refused", async () => {
	const r = rig();
	await assert.rejects(
		async () =>
			r.sendKeep(true, {
				sender: {},
				senderFrame: { url: "https://evil.example/" },
			}),
		/cannot use desktop controls/,
	);
	assert.deepEqual(r.keep, []);
});
