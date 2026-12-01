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

/*
 * THE CONSUMERS OF EVERY ROUTE BUILDER, FOUND RATHER THAN LISTED.
 *
 * The explicit assertions above pin the sites that were migrated by hand; they
 * cannot notice a site nobody wrote down. Review round 1 found two such sites
 * (`run-detail-mcp.tsx` rendering `<Link to={mcpServerSettingsRoute(...)}>`
 * and the backend `native_action` branch of `slash-dispatch.ts` calling
 * `navigate(target.route(...))`) that the hand list missed. So this test
 * derives the set: every exported value of a builder module whose declaration
 * carries a `/settings` literal is a ROUTE BUILDER, and every file that
 * imports one may not hand its result (or any destination table's `.route()`)
 * to `navigate(` or to a router `<Link to={...}>`. `navigateOrOpenSettings(`
 * and `<SettingsAwareLink>` are the two doors.
 */

const SRC = "src/renderer/src/";

/** Exported value names whose declaration mentions a `/settings` path. */
function routeBuilderExports(file) {
	const source = readFileSync(file, "utf8");
	const names = [];
	const re =
		/^export\s+(?:const|let|function|async function)\s+([A-Za-z_$][\w$]*)/gm;
	let match = re.exec(source);
	while (match) {
		const start = match.index;
		const nextExport = source.indexOf("\nexport ", start + 1);
		const declaration = source.slice(
			start,
			nextExport === -1 ? source.length : nextExport,
		);
		if (SETTINGS_LITERAL.test(declaration)) names.push(match[1]);
		match = re.exec(source);
	}
	return names;
}

/** Resolve an import specifier from `file` to a repo-relative `.ts(x)` path, or null. */
function resolveImport(file, specifier) {
	let base;
	if (specifier.startsWith("@features/"))
		base = `${SRC}features/${specifier.slice("@features/".length)}`;
	else if (specifier.startsWith("@shared/"))
		base = `${SRC}shared/${specifier.slice("@shared/".length)}`;
	else if (specifier.startsWith(".")) {
		const dir = file.split("/").slice(0, -1);
		for (const part of specifier.split("/")) {
			if (part === "..") dir.pop();
			else if (part !== ".") dir.push(part);
		}
		base = dir.join("/");
	} else return null;
	for (const candidate of [base, `${base}.ts`, `${base}.tsx`])
		if (BUILDERS.has(candidate)) return candidate;
	return null;
}

/** The text between the `(` at `open` and its balanced `)`. */
function balancedArgs(source, open) {
	let depth = 0;
	for (let i = open; i < source.length; i += 1) {
		const ch = source[i];
		if (ch === "(" || ch === "{" || ch === "[") depth += 1;
		else if (ch === ")" || ch === "}" || ch === "]") {
			depth -= 1;
			if (depth === 0) return source.slice(open + 1, i);
		}
	}
	return source.slice(open + 1);
}

const lineOf = (source, index) => source.slice(0, index).split("\n").length;

/** Offenders in one file: router pushes whose target comes from a route builder. */
function routerPushesOfBuilders(file, builderNames) {
	const source = readFileSync(file, "utf8");
	const imported = new Set();
	const importRe = /import\s*\{([^}]*)\}\s*from\s*["']([^"']+)["']/g;
	let match = importRe.exec(source);
	while (match) {
		const builder = resolveImport(file, match[2]);
		if (builder) {
			for (const raw of match[1].split(",")) {
				const name = raw
					.trim()
					.replace(/^type\s+/, "")
					.split(/\s+as\s+/)
					.pop();
				if (name && (builderNames.get(builder) ?? []).includes(name))
					imported.add(name);
			}
		}
		match = importRe.exec(source);
	}
	if (imported.size === 0) return [];
	// A destination table (`DESTINATIONS[...]`) is consumed through `.route(...)`.
	const tainted = (text) =>
		/\.route\(/.test(text) ||
		[...imported].some((name) => new RegExp(`\\b${name}\\b`).test(text));
	const offenders = [];
	const navRe = /\bnavigate\(/g;
	match = navRe.exec(source);
	while (match) {
		const args = balancedArgs(source, match.index + match[0].length - 1);
		if (tainted(args))
			offenders.push(
				`${file}:${lineOf(source, match.index)} navigate(${args.trim().slice(0, 60)})`,
			);
		match = navRe.exec(source);
	}
	const linkRe = /<Link\b[^>]*?\bto=\{/g;
	match = linkRe.exec(source);
	while (match) {
		const expr = balancedArgs(source, match.index + match[0].length - 1);
		if (tainted(expr))
			offenders.push(
				`${file}:${lineOf(source, match.index)} <Link to={${expr.trim().slice(0, 60)}}>`,
			);
		match = linkRe.exec(source);
	}
	return offenders;
}

test("no importer of a route builder hands its result to navigate() or <Link>", () => {
	const builderNames = new Map(
		[...BUILDERS].map((file) => [file, routeBuilderExports(file)]),
	);
	// The derivation itself must see the builders the hand-written checks name.
	assert.ok(
		builderNames
			.get(
				"src/renderer/src/features/chat/components/run-details/mcp-failure.ts",
			)
			.includes("mcpServerSettingsRoute"),
	);
	assert.ok(
		builderNames
			.get("src/renderer/src/shared/utils/radient-account-copy.ts")
			.includes("RADIENT_ACCOUNT_SETTINGS_ROUTE"),
	);
	assert.ok(
		builderNames
			.get("src/renderer/src/features/guard/guard-prompt-model.ts")
			.includes("guardSettingsRoute"),
	);
	assert.ok(
		builderNames
			.get("src/renderer/src/features/chat/pickers/picker-registry.tsx")
			.includes("DESTINATIONS"),
	);
	const offenders = [];
	for (const file of sourceFiles()) {
		if (BUILDERS.has(file)) continue;
		offenders.push(...routerPushesOfBuilders(file, builderNames));
	}
	assert.deepEqual(
		offenders,
		[],
		"route a builder's /settings path through navigateOrOpenSettings(navigate, …) or <SettingsAwareLink to={…}>",
	);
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
