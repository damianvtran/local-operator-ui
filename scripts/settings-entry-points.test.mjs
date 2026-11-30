import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";

/*
 * EVERY WAY INTO SETTINGS GOES THROUGH THE DIALOG STORE.
 *
 * Settings is a dialog over the current view. A call site that pushes
 * `/settings` through the router still "works" (the URL shim opens the dialog
 * and replaces the URL), but it costs the operator a dead Back press and a
 * one-commit flash of shell state, and it hides that the site was never
 * migrated. So:
 *
 *  - no `navigate("/settings…")` / `` navigate(`/settings…`) `` and no
 *    `<Link to="/settings…">` anywhere in `src/` (stories excepted);
 *  - a `/settings…` STRING may only be built in the allow-listed builder
 *    modules, whose consumers route it through `navigateOrOpenSettings` or
 *    `SettingsAwareLink`;
 *  - the Settings page component is never mounted as a route element.
 */

const RE_EXT = /\.(ts|tsx)$/;
const RE_STORY = /\.stories\.tsx$/;

function sourceFiles() {
	return execFileSync("git", ["ls-files", "-z", "src"], {
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
	})
		.split("\0")
		.filter((file) => RE_EXT.test(file) && !RE_STORY.test(file));
}

/** Modules that BUILD settings hrefs; their consumers are checked below. */
const BUILDERS = new Set([
	"src/renderer/src/features/command-palette/palette-search.ts",
	"src/renderer/src/features/command-palette/use-palette-sources.ts",
	"src/renderer/src/features/chat/pickers/picker-registry.tsx",
	"src/renderer/src/features/chat/components/run-details/mcp-failure.ts",
	"src/renderer/src/shared/utils/radient-account-copy.ts",
	"src/renderer/src/features/chat/canonical/provider-error-guidance.ts",
	"src/renderer/src/features/guard/guard-prompt-model.ts",
	"src/renderer/src/features/voice/qwen-voice-controller.tsx",
	"src/renderer/src/features/settings/components/delegated-cleanup-notice.tsx",
	"src/renderer/src/features/chat/components/chat-sidebar.tsx",
	"src/renderer/src/features/team-bridge/team-bridge-owner-audit.tsx",
	"src/renderer/src/features/team-bridge/team-bridge-page.tsx",
	"src/renderer/src/features/chat/components/message-item/error-block.tsx",
	// The target model and the shim themselves.
	"src/renderer/src/features/settings/settings-target.ts",
	"src/renderer/src/shared/hooks/use-settings-route.ts",
]);

const SETTINGS_LITERAL = /["'`]\/settings(?:["'`?])/;

test("no router navigation or Link points at /settings", () => {
	const offenders = [];
	for (const file of sourceFiles()) {
		const source = readFileSync(file, "utf8");
		const lines = source.split("\n");
		lines.forEach((line, index) => {
			if (/\bnavigate\(\s*["'`]\/settings/.test(line))
				offenders.push(`${file}:${index + 1} navigate("/settings…")`);
			if (/<Link\b[^>]*\bto=\{?["'`]\/settings/.test(line))
				offenders.push(`${file}:${index + 1} <Link to="/settings…">`);
		});
	}
	assert.deepEqual(offenders, []);
});

test("a /settings string is only built in an allow-listed builder", () => {
	const offenders = [];
	for (const file of sourceFiles()) {
		if (BUILDERS.has(file)) continue;
		const lines = readFileSync(file, "utf8").split("\n");
		lines.forEach((line, index) => {
			const trimmed = line.trim();
			if (trimmed.startsWith("*") || trimmed.startsWith("//")) return;
			if (SETTINGS_LITERAL.test(line)) offenders.push(`${file}:${index + 1}`);
		});
	}
	assert.deepEqual(
		offenders,
		[],
		"open Settings with openSettings({...}) instead of a /settings path, or add a builder whose consumers use navigateOrOpenSettings/SettingsAwareLink",
	);
});

test("every builder's consumer opens the dialog rather than navigating", () => {
	const read = (path) => readFileSync(`src/renderer/src/${path}`, "utf8");
	// The generic path executors.
	assert.match(
		read("features/command-palette/components/command-palette.tsx"),
		/navigateOrOpenSettings\(navigate, item\.target\.path\)/,
	);
	assert.match(
		read("features/chat/components/slash-dispatch.ts"),
		/navigateOrOpenSettings\(navigate, entry\.route\(args, sessionId \?\? ""\)\)/,
	);
	assert.match(
		read("features/voice/qwen-voice-controller.tsx"),
		/registerVoiceRouteOpener\(\(route\) =>\s*navigateOrOpenSettings\(navigate, route\)/,
	);
	assert.match(
		read("features/chat/components/run-details/mcp-auth-dialog.tsx"),
		/navigateOrOpenSettings\(navigate, mcpServerSettingsRoute\(row\.name\)\)/,
	);
	// The Link renderers of builder hrefs use the settings-aware Link.
	for (const file of [
		"features/chat/components/message-item/error-block.tsx",
		"features/chat/canonical/canonical-transcript.tsx",
		"features/chat/canonical/radient-credits-guidance.tsx",
		"features/chat/components/hub-update-mark.tsx",
		"features/team-bridge/team-bridge-owner-audit.tsx",
		"features/team-bridge/team-bridge-page.tsx",
	]) {
		const source = read(file);
		assert.match(source, /import \{ SettingsAwareLink \} from/, file);
		assert.doesNotMatch(
			source,
			/import \{[^}]*\bLink\b[^}]*\} from "react-router-dom"/,
			file,
		);
	}
});

test("the settings page is never a route element", () => {
	const offenders = [];
	for (const file of sourceFiles()) {
		const source = readFileSync(file, "utf8");
		if (/<Route\b[^>]*path="\/settings"/.test(source)) offenders.push(file);
		if (/element=\{<SettingsPage\b/.test(source)) offenders.push(file);
	}
	assert.deepEqual(offenders, []);
	// The one mount is the dialog's lazy body.
	const dialog = readFileSync(
		"src/renderer/src/features/settings/components/settings-dialog.tsx",
		"utf8",
	);
	assert.match(dialog, /import\("\.\/settings-page"\)/);
});
