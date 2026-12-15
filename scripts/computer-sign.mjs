#!/usr/bin/env node
/**
 * Narrow `build.mac.sign` wrapper for `electron-builder`.
 *
 * WHY THIS WRAPPER EXISTS:
 * `electron-builder` applies `build/entitlements.mac.plist` (which carries
 * Electron/V8 JIT, unsigned-executable-memory, disable-library-validation, and
 * WebAuthn keychain-access-groups) to nested helpers by default unless
 * `optionsForFile` differentiates them.
 *
 * `Contents/Helpers/Local Operator Computer.app` is a pure native Swift binary
 * with zero V8/Chromium runtime. Granting it Electron's JIT or WebAuthn
 * entitlements would both violate least-privilege hardening AND risk macOS
 * LaunchServices/AMFI rejection when the companion is staged outside the
 * provisioning-profiled main bundle.
 *
 * This wrapper delegates 100% of signing mechanics to `electron-builder`'s own
 * `app-builder-lib/out/codeSign/macCodeSign` `sign()`, overriding ONLY
 * `optionsForFile` for files inside `Contents/Helpers/Local Operator Computer.app`
 * so they receive `build/entitlements.computer.plist` (`audio-input` ONLY) with
 * Hardened Runtime enabled. Every other file in the outer app receives
 * electron-builder's exact untouched options.
 */

import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isEntryPoint } from "./entry-point.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");

export const COMPUTER_HELPER_REL_PATH = join(
	"Contents",
	"Helpers",
	"Local Operator Computer.app",
);
export const COMPUTER_ENTITLEMENTS_PLIST = join(
	REPO_ROOT,
	"build",
	"entitlements.computer.plist",
);

/**
 * Exact subtree boundary check: returns true iff `filePath` is the companion
 * bundle itself or any descendant inside it (never a sibling prefix like
 * `Local Operator Computer.app.bak`).
 */
export function isInsideComputerCompanion(appPath, filePath) {
	if (!appPath || !filePath) return false;
	const companionRoot = resolve(appPath, COMPUTER_HELPER_REL_PATH);
	const candidate = resolve(filePath);
	return (
		candidate === companionRoot ||
		candidate.startsWith(`${companionRoot}/`) ||
		candidate.startsWith(`${companionRoot}\\`)
	);
}

/**
 * Wrap `electron-builder`'s `SignOptions`, overriding ONLY `optionsForFile` for
 * the `Local Operator Computer.app` subtree to use `entitlements.computer.plist`.
 */
export function wrapSignOptions(
	opts,
	{ entitlementsPath = COMPUTER_ENTITLEMENTS_PLIST } = {},
) {
	if (!opts || typeof opts !== "object" || !opts.app) {
		throw new Error("computer-sign: opts.app is required");
	}
	const resolvedEntitlements = resolve(entitlementsPath);
	if (!existsSync(resolvedEntitlements)) {
		throw new Error(
			`computer-sign: minimal companion entitlements plist not found at ${resolvedEntitlements}`,
		);
	}

	const baseOptionsForFile =
		typeof opts.optionsForFile === "function" ? opts.optionsForFile : null;

	return {
		...opts,
		optionsForFile: (filePath) => {
			const base = baseOptionsForFile
				? (baseOptionsForFile(filePath) ?? {})
				: {};
			if (isInsideComputerCompanion(opts.app, filePath)) {
				return {
					...base,
					entitlements: resolvedEntitlements,
					hardenedRuntime: true,
				};
			}
			return base;
		},
	};
}

function loadElectronBuilderMacSign() {
	const require = createRequire(import.meta.url);
	const builderRequire = createRequire(
		require.resolve("electron-builder/package.json"),
	);
	const ablDir = dirname(builderRequire.resolve("app-builder-lib"));
	const macCodeSign = builderRequire(
		join(ablDir, "codeSign", "macCodeSign.js"),
	);
	if (typeof macCodeSign?.sign !== "function") {
		throw new Error(
			"computer-sign: could not resolve app-builder-lib/out/codeSign/macCodeSign.sign",
		);
	}
	return macCodeSign.sign;
}

/**
 * Custom macOS signing hook invoked by `electron-builder` (`build.mac.sign`).
 */
export async function sign(
	opts,
	_packager,
	{
		delegateSign = loadElectronBuilderMacSign(),
		entitlementsPath = COMPUTER_ENTITLEMENTS_PLIST,
	} = {},
) {
	const wrapped = wrapSignOptions(opts, { entitlementsPath });
	return await delegateSign(wrapped);
}

export default sign;

if (isEntryPoint(import.meta.url)) {
	if (process.argv.includes("--help") || process.argv.includes("-h")) {
		console.log(
			`computer-sign: electron-builder build.mac.sign hook (entitlements=${COMPUTER_ENTITLEMENTS_PLIST})`,
		);
		process.exit(0);
	}
	console.error(
		"computer-sign: invoked directly without --help; configure via package.json build.mac.sign",
	);
	process.exit(1);
}
