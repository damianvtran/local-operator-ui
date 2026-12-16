#!/usr/bin/env node
/**
 * Pack the native Local Operator Computer companion into the unsigned Electron
 * application tree during `afterPack`, BEFORE code signing runs.
 *
 * Destination layout:
 *   - macOS (`darwin` / `mas`):
 *       `<appOutDir>/<productFilename>.app/Contents/Helpers/Local Operator Computer.app`
 *   - Windows (`win32`):
 *       `<appOutDir>/resources/computer/local-operator-computer.exe`
 *   - Linux (`linux`):
 *       `<appOutDir>/resources/computer/local-operator-computer`
 *
 * Prebuilt resolution (used by CI/release workflows so Swift/Rust build steps
 * run once with full logs and caching before `electron-builder`):
 *   `LOCAL_OPERATOR_COMPUTER_PREBUILT_DIR` may hold the companion at:
 *     1. `<dir>/<platform>-<arch>/<artifact>`
 *     2. `<dir>/<arch>/<artifact>`
 *     3. `<dir>/<artifact>`
 *
 * Fail-closed contract:
 *   - When `LOCAL_OPERATOR_COMPUTER_PREBUILT_DIR` is explicitly set, a missing
 *     architecture-matched artifact ALWAYS throws.
 *   - In CI/release builds (`CI=true`, `NOTARIZE=true`, or
 *     `LOCAL_OPERATOR_COMPUTER_REQUIRED=1`, unless
 *     `LOCAL_OPERATOR_COMPUTER_ALLOW_MISSING=1`), a missing companion ALWAYS
 *     throws so a release artifact can never ship silently without its native
 *     companion.
 *   - In local unpackaged/test fixtures (e.g. `prune-bundled-resources.test.mjs`),
 *     when neither a prebuilt dir nor a local build is requested, this step
 *     reports `{ found: false, skipped: true }` instead of failing unrelated
 *     fixture tests.
 */

import { execFileSync } from "node:child_process";
import {
	chmodSync,
	copyFileSync,
	cpSync,
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	statSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isEntryPoint } from "./entry-point.mjs";
import { archName } from "./prune-bundled-resources.mjs";

export const COMPUTER_BUNDLE_ID = "com.local-operator.computer";
export const COMPUTER_MACOS_APP_NAME = "Local Operator Computer.app";
export const COMPUTER_MACOS_EXECUTABLE = "LocalOperatorComputer";
export const COMPUTER_MACOS_HOTKEY_HELPER = "LocalOperatorHotkeyHelper";
export const COMPUTER_RUST_BINARY_WIN = "local-operator-computer.exe";
export const COMPUTER_RUST_BINARY_UNIX = "local-operator-computer";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");

export function normalizePlatform(platform) {
	if (platform === "darwin" || platform === "mas") return "darwin";
	if (platform === "win32" || platform === "win") return "win32";
	if (platform === "linux") return "linux";
	return String(platform ?? process.platform);
}

export function rustTargetTriple(platform, arch) {
	const p = normalizePlatform(platform);
	const a = archName(arch);
	if (p === "win32") {
		if (a === "x64") return "x86_64-pc-windows-msvc";
		if (a === "arm64") return "aarch64-pc-windows-msvc";
	}
	if (p === "linux") {
		if (a === "x64") return "x86_64-unknown-linux-gnu";
		if (a === "arm64") return "aarch64-unknown-linux-gnu";
	}
	return null;
}

export function companionArtifactName(platform) {
	const p = normalizePlatform(platform);
	if (p === "darwin") return COMPUTER_MACOS_APP_NAME;
	if (p === "win32") return COMPUTER_RUST_BINARY_WIN;
	return COMPUTER_RUST_BINARY_UNIX;
}

/**
 * Resolve the destination path inside the unpacked Electron app directory.
 */
export function resolveCompanionDestination({
	appOutDir,
	productFilename,
	platform,
}) {
	const p = normalizePlatform(platform);
	if (p === "darwin") {
		return join(
			appOutDir,
			`${productFilename}.app`,
			"Contents",
			"Helpers",
			COMPUTER_MACOS_APP_NAME,
		);
	}
	return join(appOutDir, "resources", "computer", companionArtifactName(p));
}

/**
 * Candidate source paths under a prebuilt directory for a given platform + arch.
 */
export function prebuiltCandidatePaths(prebuiltDir, platform, arch) {
	const p = normalizePlatform(platform);
	const a = archName(arch);
	const artifact = companionArtifactName(p);
	const root = resolve(prebuiltDir);
	const candidates = [
		join(root, `${p}-${a}`, artifact),
		join(root, a, artifact),
		join(root, artifact),
	];
	const triple = rustTargetTriple(p, a);
	if (triple) {
		candidates.splice(1, 0, join(root, triple, artifact));
	}
	return candidates;
}

function defaultExec(command, args, opts = {}) {
	execFileSync(command, args, {
		stdio: "inherit",
		...opts,
	});
}

function validateMacCompanionBundle(bundlePath) {
	const plistPath = join(bundlePath, "Contents", "Info.plist");
	const execPath = join(
		bundlePath,
		"Contents",
		"MacOS",
		COMPUTER_MACOS_EXECUTABLE,
	);
	if (!existsSync(plistPath)) {
		throw new Error(
			`Staged macOS computer companion is missing Info.plist at ${plistPath}`,
		);
	}
	const plist = readFileSync(plistPath, "utf8");
	if (!plist.includes(COMPUTER_BUNDLE_ID)) {
		throw new Error(
			`Staged macOS computer companion Info.plist (${plistPath}) does not declare ${COMPUTER_BUNDLE_ID}`,
		);
	}
	if (!existsSync(execPath) || !statSync(execPath).isFile()) {
		throw new Error(
			`Staged macOS computer companion is missing executable at ${execPath}`,
		);
	}
	chmodSync(execPath, 0o755);

	// Preserve execute bit on bundled LaunchAgent hotkey helper if present
	// (`build-app.sh` places it under `Contents/SharedSupport/`).
	const helperExec = join(
		bundlePath,
		"Contents",
		"SharedSupport",
		`${COMPUTER_MACOS_HOTKEY_HELPER}.app`,
		"Contents",
		"MacOS",
		COMPUTER_MACOS_HOTKEY_HELPER,
	);
	if (existsSync(helperExec) && statSync(helperExec).isFile()) {
		chmodSync(helperExec, 0o755);
	}
}

/**
 * Stage the architecture-matched Local Operator Computer native companion into
 * the packed Electron app before signing.
 */
export function prepareComputerNative({
	appOutDir,
	productFilename,
	arch,
	platform = process.platform,
	appVersion = "0.1.0",
	repoRoot = REPO_ROOT,
	env = process.env,
	prebuiltDir = env.LOCAL_OPERATOR_COMPUTER_PREBUILT_DIR ?? "",
	buildIfMissing = env.LOCAL_OPERATOR_COMPUTER_BUILD === "1",
	required = undefined,
	exec = defaultExec,
	log = (line) => console.log(line),
}) {
	const normPlatform = normalizePlatform(platform);
	const normArch = archName(arch);
	const destination = resolveCompanionDestination({
		appOutDir,
		productFilename,
		platform: normPlatform,
	});

	const explicitPrebuilt = String(prebuiltDir || "").trim();
	const allowMissing = env.LOCAL_OPERATOR_COMPUTER_ALLOW_MISSING === "1";
	const isRequired =
		required ??
		(!allowMissing &&
			(Boolean(explicitPrebuilt) ||
				env.CI === "true" ||
				env.NOTARIZE === "true" ||
				env.LOCAL_OPERATOR_COMPUTER_REQUIRED === "1"));

	// 1. Check explicit prebuilt directory first.
	if (explicitPrebuilt) {
		const candidates = prebuiltCandidatePaths(
			explicitPrebuilt,
			normPlatform,
			normArch,
		);
		const source = candidates.find((candidate) => existsSync(candidate));
		if (!source) {
			throw new Error(
				`LOCAL_OPERATOR_COMPUTER_PREBUILT_DIR=${explicitPrebuilt} has no companion for ${normPlatform}-${normArch}; looked in:\n  - ${candidates.join("\n  - ")}`,
			);
		}
		copyCompanionToDestination(source, destination, normPlatform);
		log(
			`computer-pack: staged prebuilt ${normPlatform}-${normArch} companion from ${source} -> ${destination}`,
		);
		return {
			found: true,
			skipped: false,
			source,
			destination,
			platform: normPlatform,
			arch: normArch,
		};
	}

	// 2. Check repository default prebuilt locations (`native/computer/prebuilt/...` or cargo target).
	const defaultPrebuiltCandidates = [
		...prebuiltCandidatePaths(
			join(repoRoot, "native", "computer", "prebuilt"),
			normPlatform,
			normArch,
		),
	];
	if (normPlatform === "darwin") {
		defaultPrebuiltCandidates.push(
			join(
				repoRoot,
				"native",
				"computer",
				"macos",
				".build",
				normArch,
				COMPUTER_MACOS_APP_NAME,
			),
			join(
				repoRoot,
				"native",
				"computer",
				"macos",
				"build",
				COMPUTER_MACOS_APP_NAME,
			),
		);
	} else {
		const triple = rustTargetTriple(normPlatform, normArch);
		const binName = companionArtifactName(normPlatform);
		if (triple) {
			defaultPrebuiltCandidates.push(
				join(
					repoRoot,
					"native",
					"computer",
					"rust",
					"target",
					triple,
					"release",
					binName,
				),
			);
		}
		if (
			normPlatform === process.platform &&
			normArch === archName(process.arch)
		) {
			defaultPrebuiltCandidates.push(
				join(
					repoRoot,
					"native",
					"computer",
					"rust",
					"target",
					"release",
					binName,
				),
			);
		}
	}

	const existingSource = defaultPrebuiltCandidates.find((candidate) =>
		existsSync(candidate),
	);
	if (existingSource) {
		copyCompanionToDestination(existingSource, destination, normPlatform);
		log(
			`computer-pack: staged ${normPlatform}-${normArch} companion from ${existingSource} -> ${destination}`,
		);
		return {
			found: true,
			skipped: false,
			source: existingSource,
			destination,
			platform: normPlatform,
			arch: normArch,
		};
	}

	// 3. Already placed directly into destination (e.g. custom builder step).
	if (existsSync(destination)) {
		finalizeDestination(destination, normPlatform);
		log(
			`computer-pack: verified existing ${normPlatform}-${normArch} companion at ${destination}`,
		);
		return {
			found: true,
			skipped: false,
			source: destination,
			destination,
			platform: normPlatform,
			arch: normArch,
		};
	}

	// 4. Optional on-demand local build when explicitly requested.
	if (buildIfMissing) {
		if (normPlatform === "darwin") {
			const buildScript = join(
				repoRoot,
				"native",
				"computer",
				"macos",
				"build-app.sh",
			);
			if (!existsSync(buildScript)) {
				throw new Error(
					`Cannot build macOS computer companion: missing ${buildScript}`,
				);
			}
			mkdirSync(dirname(destination), { recursive: true });
			exec("bash", [
				buildScript,
				"--arch",
				normArch,
				"--out",
				destination,
				"--version",
				String(appVersion || "0.1.0"),
				"--no-sign",
			]);
			validateMacCompanionBundle(destination);
			log(
				`computer-pack: built ${normPlatform}-${normArch} companion directly to ${destination}`,
			);
			return {
				found: true,
				skipped: false,
				source: buildScript,
				destination,
				platform: normPlatform,
				arch: normArch,
			};
		}

		const manifestPath = join(
			repoRoot,
			"native",
			"computer",
			"rust",
			"Cargo.toml",
		);
		const triple = rustTargetTriple(normPlatform, normArch);
		if (!existsSync(manifestPath) || !triple) {
			throw new Error(
				`Cannot build Rust computer companion for ${normPlatform}-${normArch}: manifest=${manifestPath} triple=${triple}`,
			);
		}
		exec("cargo", [
			"build",
			"--release",
			"--locked",
			"--manifest-path",
			manifestPath,
			"--target",
			triple,
		]);
		const built = join(
			repoRoot,
			"native",
			"computer",
			"rust",
			"target",
			triple,
			"release",
			companionArtifactName(normPlatform),
		);
		if (!existsSync(built)) {
			throw new Error(
				`Cargo build succeeded but expected binary was not found at ${built}`,
			);
		}
		copyCompanionToDestination(built, destination, normPlatform);
		log(
			`computer-pack: built & staged ${normPlatform}-${normArch} companion -> ${destination}`,
		);
		return {
			found: true,
			skipped: false,
			source: built,
			destination,
			platform: normPlatform,
			arch: normArch,
		};
	}

	if (isRequired) {
		throw new Error(
			`Missing Local Operator Computer native companion for ${normPlatform}-${normArch}. Set LOCAL_OPERATOR_COMPUTER_PREBUILT_DIR or LOCAL_OPERATOR_COMPUTER_BUILD=1 (checked: ${defaultPrebuiltCandidates.join(", ")}).`,
		);
	}

	const reason = `no prebuilt Local Operator Computer companion found for ${normPlatform}-${normArch} (non-CI local pack; set LOCAL_OPERATOR_COMPUTER_BUILD=1 or LOCAL_OPERATOR_COMPUTER_PREBUILT_DIR to bundle)`;
	log(`computer-pack: skipped (${reason})`);
	return {
		found: false,
		skipped: true,
		reason,
		source: null,
		destination,
		platform: normPlatform,
		arch: normArch,
	};
}

function copyCompanionToDestination(source, destination, normPlatform) {
	mkdirSync(dirname(destination), { recursive: true });
	if (existsSync(destination)) {
		rmSync(destination, { recursive: true, force: true });
	}
	if (normPlatform === "darwin") {
		cpSync(source, destination, { recursive: true, verbatimSymlinks: true });
	} else {
		copyFileSync(source, destination);
	}
	finalizeDestination(destination, normPlatform);
}

function finalizeDestination(destination, normPlatform) {
	if (normPlatform === "darwin") {
		validateMacCompanionBundle(destination);
	} else if (normPlatform === "linux") {
		chmodSync(destination, 0o755);
	}
}

function parseCliArgs(argv) {
	const args = {
		help: false,
		appOutDir: "",
		productFilename: "Local Operator",
		platform: process.platform,
		arch: process.arch,
		version: "0.1.0",
		prebuiltDir: process.env.LOCAL_OPERATOR_COMPUTER_PREBUILT_DIR ?? "",
		buildIfMissing: process.env.LOCAL_OPERATOR_COMPUTER_BUILD === "1",
	};
	for (let i = 0; i < argv.length; i += 1) {
		const a = argv[i];
		if (a === "--help" || a === "-h") args.help = true;
		else if (a === "--app-out-dir") args.appOutDir = argv[++i] ?? "";
		else if (a === "--product-filename") args.productFilename = argv[++i] ?? "";
		else if (a === "--platform") args.platform = argv[++i] ?? "";
		else if (a === "--arch") args.arch = argv[++i] ?? "";
		else if (a === "--version") args.version = argv[++i] ?? "";
		else if (a === "--prebuilt-dir") args.prebuiltDir = argv[++i] ?? "";
		else if (a === "--build") args.buildIfMissing = true;
		else {
			throw new Error(`Unknown argument: ${a}`);
		}
	}
	return args;
}

function main(argv) {
	const args = parseCliArgs(argv);
	if (args.help) {
		console.log(
			"computer-pack: --app-out-dir <dir> [--product-filename <name>] [--platform darwin|win32|linux] [--arch arm64|x64] [--prebuilt-dir <dir>] [--build]",
		);
		return;
	}
	if (!args.appOutDir) {
		throw new Error("--app-out-dir is required");
	}
	prepareComputerNative({
		appOutDir: resolve(args.appOutDir),
		productFilename: args.productFilename,
		platform: args.platform,
		arch: args.arch,
		appVersion: args.version,
		prebuiltDir: args.prebuiltDir,
		buildIfMissing: args.buildIfMissing,
	});
}

if (isEntryPoint(import.meta.url)) {
	try {
		main(process.argv.slice(2));
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	}
}
