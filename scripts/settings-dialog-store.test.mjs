import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

/*
 * THE SETTINGS DIALOG STORE (`settings-dialog-store.ts`): the one door every
 * entry point opens Settings through. Pure zustand, so its transitions are
 * driven directly here rather than through a rendered dialog.
 */

const bundle = await build({
	stdin: {
		contents: `export * from "./src/renderer/src/features/settings/settings-dialog-store"; export { sectionForSettingKey } from "./src/renderer/src/features/settings/promoted-setting-sections";`,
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
	jsx: "automatic",
	write: false,
});
const {
	useSettingsDialogStore,
	openSettings,
	showSettingsPanel,
	closeSettingsDialog,
	navigateOrOpenSettings,
	provideSettingKeySections,
	sectionForSettingKey,
} = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

// What `settings-dialog.tsx` installs at module load in the app.
provideSettingKeySections((key) => sectionForSettingKey(key, "backend"));

const state = () => useSettingsDialogStore.getState();
const reset = () =>
	useSettingsDialogStore.setState({
		open: false,
		panel: "general",
		request: null,
		isPanelVisible: () => true,
	});

test("open with no target opens on the last panel and carries no request", () => {
	reset();
	openSettings();
	assert.equal(state().open, true);
	assert.equal(state().panel, "general");
	assert.equal(state().request, null);
	showSettingsPanel("appearance");
	closeSettingsDialog();
	assert.equal(state().open, false);
	openSettings();
	assert.equal(state().panel, "appearance", "last panel is remembered");
	assert.equal(state().request, null);
});

test("a target resolves its panel and records the intent with a nonce", () => {
	reset();
	openSettings({ panel: "providers", provider: "openai" });
	assert.equal(state().panel, "models");
	assert.equal(state().request.provider, "openai");
	const first = state().request.nonce;
	openSettings({ panel: "providers", provider: "openai" });
	assert.ok(state().request.nonce > first, "a repeat open lands again");
});

test("opening while open retargets without closing", () => {
	reset();
	openSettings({ panel: "appearance" });
	openSettings({ setting: "model_effort" });
	assert.equal(state().open, true);
	assert.equal(state().panel, "models");
	assert.equal(state().request.setting, "model_effort");
});

test("a rail click switches the panel and drops the pending intent", () => {
	reset();
	openSettings({ filter: "web" });
	assert.equal(state().panel, "advanced");
	showSettingsPanel("voice");
	assert.equal(state().panel, "voice");
	assert.equal(state().request, null);
});

test("close clears the intent", () => {
	reset();
	openSettings({ mcp: "hubspot" });
	closeSettingsDialog();
	assert.equal(state().open, false);
	assert.equal(state().request, null);
	assert.equal(state().panel, "integrations");
});

test("a hidden panel falls back to General, on open and when it disappears", () => {
	reset();
	state().setPanelVisibility((id) => id !== "agent-messages");
	openSettings({ panel: "agent-messages" });
	assert.equal(state().panel, "general");
	state().setPanelVisibility(() => true);
	openSettings({ panel: "agent-messages" });
	assert.equal(state().panel, "agent-messages");
	state().setPanelVisibility((id) => id !== "agent-messages");
	assert.equal(state().panel, "general", "withdrawn while showing");
});

test("navigateOrOpenSettings opens /settings paths and navigates the rest", () => {
	reset();
	const calls = [];
	const navigate = (...args) => calls.push(args);
	navigateOrOpenSettings(navigate, "/settings?section=updates");
	assert.equal(state().open, true);
	assert.equal(state().panel, "about");
	assert.deepEqual(calls, [], "the router is never asked for /settings");
	navigateOrOpenSettings(navigate, "/chat/abc", { replace: true });
	assert.deepEqual(calls, [["/chat/abc", { replace: true }]]);
});
