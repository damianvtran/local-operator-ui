#!/usr/bin/env node
/**
 * Real Electron loopback proof for 1Password inline autofill in agent tabs,
 * keyboard-autofill quarantine, focus-acquiring click promotion, Take Over /
 * Resume interplay, background addTab active-tab preservation, and OAuth
 * BrowserWindow popup registration/recovery.
 *
 * Run: node scripts/extension-inline-autofill-proof.mjs
 *
 * Uses an isolated scratch profile under gitignored `out/`, a local 127.0.0.1
 * HTTP fixture server, and an unpacked MV3 mock extension mimicking 1Password's
 * closed-shadow `<com-1password-menu>` (`/inline/menu/menu.html`) and
 * `<com-1password-modal>` (`/inline/modal/modal.html`). Zero live external
 * requests, zero visible windows, exact process-group teardown.
 */
import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { lstat, mkdir, mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import electronPath from "electron";
import { build } from "esbuild";
import {
	alreadyGone,
	onInterrupted,
	reapOnExit,
	stopAppTree,
} from "./app-tree-teardown.mjs";
import { withMockKeychain } from "./chrome-keychain.mjs";
import { withNotificationsOff } from "./notifications-off.mjs";
import { withTelemetryOff } from "./telemetry-off.mjs";

const require = createRequire(import.meta.url);
const outputDirectory = join(process.cwd(), "out");
await mkdir(outputDirectory, { recursive: true });
if ((await lstat(outputDirectory)).isSymbolicLink())
	throw new Error("Proof output directory must not be a symlink");
const root = await mkdtemp(
	join(outputDirectory, "extension-inline-autofill-proof-"),
);
let launched = false;
process.once("exit", () => {
	if (!launched) rmSync(root, { recursive: true, force: true });
});

const profile = join(root, "user-data");
const bundle = join(root, "browser-modules.cjs");
const externalAdapter = {
	name: "actual-pinned-adapter",
	setup(builder) {
		builder.onResolve({ filter: /^electron-chrome-extensions$/ }, () => ({
			path: require.resolve("electron-chrome-extensions"),
			external: true,
		}));
	},
};

await build({
	stdin: {
		contents: [
			'export * from "./src/main/browser/extensions/auth-request";',
			'export * from "./src/main/browser/extensions/tab-engagement";',
			'export * from "./src/main/browser/extensions/subframe-policy";',
			'export * from "./src/main/browser/extensions/adapter";',
			'export { TabRegistry, surfaceToken } from "./src/main/browser/registry";',
			'export { CdpPool } from "./src/main/browser/cdp";',
			'export { HumanArbiter } from "./src/main/browser/presence/arbiter";',
			'export { PresenceController } from "./src/main/browser/presence/controller";',
			'export { createActionPresence } from "./src/main/browser/presence/action-presence";',
			'export { click, hover, press, type } from "./src/main/browser/actions/input";',
			'export { read, screenshot, snapshot, ISOLATED_WORLD_ID } from "./src/main/browser/actions/page";',
			'export { close as closeTab, goto } from "./src/main/browser/actions/tabs";',
		].join("\n"),
		resolveDir: process.cwd(),
	},
	bundle: true,
	platform: "node",
	format: "cjs",
	external: ["electron"],
	plugins: [externalAdapter],
	outfile: bundle,
});

await mkdir(join(root, "home"), { recursive: true });
const env = withNotificationsOff({
	...process.env,
	HOME: join(root, "home"),
	LOCAL_OPERATOR_CONFIG_DIR: join(root, "config"),
	LOCAL_OPERATOR_LOG_DIR: join(root, "logs"),
	LOCAL_OPERATOR_NO_NOTIFICATIONS: "1",
	LOCAL_OPERATOR_UI_TELEMETRY: "off",
	LOCAL_OPERATOR_UI_WINDOW_MODE: "headless",
	INLINE_AUTOFILL_PROOF_ROOT: root,
	INLINE_AUTOFILL_PROOF_BUNDLE: bundle,
});
withTelemetryOff(env);
for (const key of Object.keys(env)) {
	if (
		key.startsWith("CMUX_") ||
		key.startsWith("LOP_") ||
		[
			"XPC_FLAGS",
			"NODE_TEST_CONTEXT",
			"ELECTRON_RUN_AS_NODE",
			"DEBUG",
			"NODE_OPTIONS",
		].includes(key)
	) {
		delete env[key];
	}
}

const electronArgs = withMockKeychain([
	resolve(import.meta.dirname, "extension-inline-autofill-proof-main.cjs"),
	"--window-mode=headless",
	`--user-data-dir=${profile}`,
]);

const child = spawn(electronPath, electronArgs, {
	env,
	detached: true,
	stdio: ["ignore", "pipe", "pipe"],
});
launched = true;
reapOnExit({ pid: child.pid, userData: profile, groupOutlivesLeader: true });

const groupGone = () => {
	try {
		process.kill(-child.pid, 0);
		return false;
	} catch {
		return true;
	}
};
let cleaned;
const cleanup = () => {
	cleaned =
		cleaned ??
		stopAppTree({ pid: child.pid, userData: profile, isExited: groupGone });
	return cleaned;
};
onInterrupted(async () => {
	await cleanup();
	return 1;
});

let transcript = "";
for (const stream of [child.stdout, child.stderr]) {
	stream.on("data", (chunk) => {
		transcript += chunk.toString();
		process.stdout.write(chunk);
	});
}

let timer;
let code = 1;
const budgetMs = 90_000;
try {
	const result = await Promise.race([
		new Promise((yes, no) => {
			child.once("error", no);
			child.once("close", (exitCode, signal) => yes({ exitCode, signal }));
		}),
		new Promise((_yes, no) => {
			timer = setTimeout(
				() => no(new Error("Inline autofill Electron proof timed out")),
				budgetMs,
			);
		}),
	]);
	code =
		result.exitCode === 0 && transcript.includes('"result":"PASS"') ? 0 : 1;
	console.log(
		JSON.stringify({
			nativeExit: result,
			result: code === 0 ? "PASS" : "FAIL",
		}),
	);
} finally {
	clearTimeout(timer);
	const teardown = await cleanup();
	console.log(JSON.stringify({ teardown, parentGone: alreadyGone(child.pid) }));
	if (!teardown.clean || !teardown.groupExited) code = 1;
	else await rm(root, { recursive: true, force: true });
}
process.exitCode = code;
