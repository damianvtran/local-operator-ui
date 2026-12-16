#!/usr/bin/env node
/**
 * Release verification gate for the bundled Local Operator Computer native
 * companion across macOS, Windows, and Linux.
 *
 * macOS (`computerCompanionCheck(appPath, options)`):
 *   1. `Contents/Helpers/Local Operator Computer.app` exists as a real bundle
 *      directory (not a symlink).
 *   2. `Contents/Info.plist` is XML and declares `com.local-operator.computer`
 *      and `LocalOperatorComputer`.
 *   3. `Contents/MacOS/LocalOperatorComputer` exists with execute bits and its
 *      Mach-O header matches the target architecture (`arm64` / `x86_64`).
 *   4. When signed (codesign returns XML entitlements), asserts hardened
 *      least-privilege entitlements:
 *        - MUST carry `com.apple.security.device.audio-input`
 *        - MUST NOT carry JIT, unsigned-executable-memory,
 *          disable-library-validation, allow-dyld-environment-variables,
 *          get-task-allow, or keychain-access-groups.
 *   5. When host-runnable, executes `--lo-computer-probe` and asserts the
 *      exact `LOCAL_OPERATOR_COMPUTER_PROBE {...}` JSON contract (`ok: true`,
 *      `proto: 1`, `bundle_id: "com.local-operator.computer"`, `platform: "darwin"`).
 *
 * Windows / Linux (`verifyUnpackedComputerCompanion` / CLI):
 *   1. Locates unpacked app dirs (`win*-unpacked`, `linux*-unpacked`) under `--dist`.
 *   2. Verifies `resources/computer/local-operator-computer[.exe]` exists as a
 *      non-empty regular file (executable bit on Linux).
 *   3. Parses the PE (Windows) or ELF (Linux) machine header to verify the
 *      binary architecture matches the unpacked directory's target arch.
 *   4. When host-runnable, executes `--lo-computer-probe` and validates the
 *      probe JSON payload.
 */

import { spawnSync } from "node:child_process";
import {
	closeSync,
	existsSync,
	lstatSync,
	openSync,
	readFileSync,
	readSync,
	readdirSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { isEntryPoint } from "./entry-point.mjs";
import { machOArchitectures } from "./prune-python-seed.mjs";
import { unpackedDirArch } from "./verify-bundled-uv.mjs";

export const COMPUTER_COMPANION_CHECK_ID = "app-computer-companion";
export const COMPUTER_BUNDLE_ID = "com.local-operator.computer";
export const COMPUTER_PROBE_FLAG = "--lo-computer-probe";
export const COMPUTER_PROBE_PREFIX = "LOCAL_OPERATOR_COMPUTER_PROBE ";

export const FORBIDDEN_COMPANION_ENTITLEMENTS = Object.freeze([
	"com.apple.security.cs.allow-jit",
	"com.apple.security.cs.allow-unsigned-executable-memory",
	"com.apple.security.cs.disable-library-validation",
	"com.apple.security.cs.allow-dyld-environment-variables",
	"com.apple.security.get-task-allow",
	"keychain-access-groups",
]);

export const REQUIRED_COMPANION_ENTITLEMENT =
	"com.apple.security.device.audio-input";

const PROBE_TIMEOUT_MS = 15_000;

function defaultRun(command, args) {
	const res = spawnSync(command, args, {
		encoding: "utf8",
		timeout: PROBE_TIMEOUT_MS,
	});
	return {
		status: res.status ?? null,
		signal: res.signal ?? null,
		stdout: res.stdout ?? "",
		stderr: res.stderr ?? res.error?.message ?? "",
	};
}

function readXmlPlistString(xml, key) {
	const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const re = new RegExp(`<key>${escaped}</key>\\s*<string>([^<]*)</string>`);
	const m = re.exec(xml);
	return m ? m[1] : null;
}

/**
 * Parse boolean/key claims from an XML entitlements plist returned by `codesign`.
 */
export function parseEntitlementKeys(xml) {
	const keys = new Set();
	const trueKeys = new Set();
	const keyRe = /<key>([^<]+)<\/key>\s*(<[^>]+>)/g;
	let match = keyRe.exec(xml);
	while (match) {
		const k = match[1].trim();
		const nextTag = match[2].trim();
		keys.add(k);
		if (nextTag === "<true/>" || nextTag === "<true />") {
			trueKeys.add(k);
		}
		match = keyRe.exec(xml);
	}
	return { keys, trueKeys };
}

/**
 * Validate a `LOCAL_OPERATOR_COMPUTER_PROBE {...}` line emitted by `--lo-computer-probe`.
 */
export function parseProbeOutput(stdout, expectedPlatform = null) {
	const lines = String(stdout ?? "")
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter(Boolean);
	const markerLine = lines.find((line) =>
		line.startsWith(COMPUTER_PROBE_PREFIX),
	);
	if (!markerLine) {
		return {
			ok: false,
			reason: `missing ${COMPUTER_PROBE_PREFIX.trim()} marker in stdout`,
		};
	}
	let payload;
	try {
		payload = JSON.parse(markerLine.slice(COMPUTER_PROBE_PREFIX.length));
	} catch (error) {
		return {
			ok: false,
			reason: `probe JSON is invalid: ${String(error)}`,
		};
	}
	if (!payload || typeof payload !== "object") {
		return { ok: false, reason: "probe payload must be a JSON object" };
	}
	if (payload.ok !== true) {
		return {
			ok: false,
			reason: `probe ok=${String(payload.ok)}, expected true`,
		};
	}
	if (payload.proto !== 1) {
		return {
			ok: false,
			reason: `probe proto=${String(payload.proto)}, expected 1`,
		};
	}
	if (payload.bundle_id !== COMPUTER_BUNDLE_ID) {
		return {
			ok: false,
			reason: `probe bundle_id=${String(payload.bundle_id)}, expected ${COMPUTER_BUNDLE_ID}`,
		};
	}
	if (expectedPlatform && payload.platform !== expectedPlatform) {
		return {
			ok: false,
			reason: `probe platform=${String(payload.platform)}, expected ${expectedPlatform}`,
		};
	}
	return { ok: true, payload };
}

function mapExpectedMachOArch(arch) {
	if (!arch) return null;
	if (arch === "x64" || arch === "x86_64") return "x86_64";
	if (arch === "arm64" || arch === "aarch64") return "arm64";
	return arch;
}

const CPU_TYPE_ARM64 = 0x0100000c;
const CPU_TYPE_X86_64 = 0x01000007;

function machOArchNames(filePath) {
	const raw = machOArchitectures(filePath);
	if (!raw) return null;
	return [...raw].map((cpu) => {
		if (cpu === CPU_TYPE_ARM64) return "arm64";
		if (cpu === CPU_TYPE_X86_64) return "x86_64";
		return `cpu-0x${Number(cpu).toString(16)}`;
	});
}

/**
 * Detect Windows PE binary architecture (`"x64"`, `"arm64"`, or `null`).
 */
export function readPeArchitecture(filePath) {
	const fd = openSync(filePath, "r");
	try {
		const dos = Buffer.alloc(64);
		if (readSync(fd, dos, 0, 64, 0) < 64) return null;
		if (dos[0] !== 0x4d || dos[1] !== 0x5a) return null; // "MZ"
		const peOffset = dos.readUInt32LE(0x3c);
		const pe = Buffer.alloc(6);
		if (readSync(fd, pe, 0, 6, peOffset) < 6) return null;
		if (pe[0] !== 0x50 || pe[1] !== 0x45 || pe[2] !== 0 || pe[3] !== 0) {
			return null;
		}
		const machine = pe.readUInt16LE(4);
		if (machine === 0x8664) return "x64";
		if (machine === 0xaa64) return "arm64";
		return `pe-0x${machine.toString(16)}`;
	} finally {
		closeSync(fd);
	}
}

/**
 * Detect Linux ELF binary architecture (`"x64"`, `"arm64"`, or `null`).
 */
export function readElfArchitecture(filePath) {
	const fd = openSync(filePath, "r");
	try {
		const hdr = Buffer.alloc(20);
		if (readSync(fd, hdr, 0, 20, 0) < 20) return null;
		if (
			hdr[0] !== 0x7f ||
			hdr[1] !== 0x45 ||
			hdr[2] !== 0x4c ||
			hdr[3] !== 0x46
		) {
			return null;
		}
		const littleEndian = hdr[5] === 1;
		const machine = littleEndian ? hdr.readUInt16LE(18) : hdr.readUInt16BE(18);
		if (machine === 62) return "x64"; // EM_X86_64
		if (machine === 183) return "arm64"; // EM_AARCH64
		return `elf-${machine}`;
	} finally {
		closeSync(fd);
	}
}

/**
 * Platform-dispatched binary architecture detector (`"x64"`, `"arm64"`, or `null`).
 */
export function detectBinaryArch(filePath, platform) {
	if (platform === "win32") return readPeArchitecture(filePath);
	if (platform === "linux") return readElfArchitecture(filePath);
	if (platform === "darwin") {
		const arches = machOArchNames(filePath);
		if (!arches || arches.length === 0) return null;
		return arches.includes("arm64")
			? "arm64"
			: arches[0] === "x86_64"
				? "x64"
				: arches[0];
	}
	return null;
}

function canExecuteArchOnHost(
	platform,
	binaryArch,
	hostPlatform = process.platform,
	hostArch = process.arch,
) {
	if (platform !== hostPlatform) return false;
	const normHost = hostArch === "x86_64" ? "x64" : hostArch;
	const normBin = binaryArch === "x86_64" ? "x64" : binaryArch;
	return normHost === normBin;
}

/**
 * Verify `Contents/Helpers/Local Operator Computer.app` inside a macOS `.app`
 * bundle. Returns a verification row matching `verify-macos-artifacts.mjs`.
 */
export function computerCompanionCheck(
	appPath,
	{
		expectArch = null,
		run = defaultRun,
		hostPlatform = process.platform,
		hostArch = process.arch,
		probe = true,
		requireSigned = false,
	} = {},
) {
	const helperPath = join(
		appPath,
		"Contents",
		"Helpers",
		"Local Operator Computer.app",
	);
	// A missing description on either verdict invalidates the entire worker report.
	const check = {
		id: COMPUTER_COMPANION_CHECK_ID,
		target: appPath,
		description:
			"bundled Local Operator Computer.app architecture, entitlements and probe",
	};
	const fail = (output) => ({ ...check, passed: false, output });

	if (!existsSync(helperPath)) {
		return fail(`Missing bundled companion at ${helperPath}`);
	}
	const helperStat = lstatSync(helperPath);
	if (helperStat.isSymbolicLink() || !helperStat.isDirectory()) {
		return fail(
			`Bundled companion at ${helperPath} must be a real .app directory, not a symlink or file`,
		);
	}

	const plistPath = join(helperPath, "Contents", "Info.plist");
	if (!existsSync(plistPath)) {
		return fail(`Companion Info.plist missing at ${plistPath}`);
	}
	const plistText = readFileSync(plistPath, "utf8");
	if (plistText.startsWith("bplist") || !plistText.includes("<plist")) {
		return fail(`Companion Info.plist at ${plistPath} is not an XML plist`);
	}
	const bundleId = readXmlPlistString(plistText, "CFBundleIdentifier");
	if (bundleId !== COMPUTER_BUNDLE_ID) {
		return fail(
			`Companion CFBundleIdentifier is ${JSON.stringify(bundleId)}, expected ${JSON.stringify(COMPUTER_BUNDLE_ID)}`,
		);
	}
	const execName = readXmlPlistString(plistText, "CFBundleExecutable");
	if (!execName) {
		return fail(
			`Companion Info.plist at ${plistPath} is missing CFBundleExecutable`,
		);
	}

	const execPath = join(helperPath, "Contents", "MacOS", execName);
	if (!existsSync(execPath)) {
		return fail(`Companion executable missing at ${execPath}`);
	}
	const execStat = lstatSync(execPath);
	if (execStat.isSymbolicLink() || !execStat.isFile()) {
		return fail(`Companion executable at ${execPath} must be a regular file`);
	}
	if ((execStat.mode & 0o111) === 0) {
		return fail(
			`Companion executable at ${execPath} is not executable (mode=${(execStat.mode & 0o777).toString(8)})`,
		);
	}

	// Mach-O slice verification.
	let archs = [];
	try {
		archs = machOArchNames(execPath) ?? [];
	} catch {
		archs = [];
	}
	if (archs.length === 0) {
		return fail(
			`Companion executable at ${execPath} is not a valid Mach-O binary`,
		);
	}

	let requiredMachO = mapExpectedMachOArch(expectArch);
	if (!requiredMachO) {
		// Derive expected arch from outer app's main executable if available.
		const outerPlist = join(appPath, "Contents", "Info.plist");
		if (existsSync(outerPlist)) {
			const outerText = readFileSync(outerPlist, "utf8");
			const outerExecName = readXmlPlistString(outerText, "CFBundleExecutable");
			const outerExec = outerExecName
				? join(appPath, "Contents", "MacOS", outerExecName)
				: null;
			if (outerExec && existsSync(outerExec)) {
				const outerArchs = machOArchNames(outerExec) ?? [];
				if (outerArchs.length === 1) {
					requiredMachO = outerArchs[0];
				}
			}
		}
	}
	if (requiredMachO && !archs.includes(requiredMachO)) {
		return fail(
			`Companion executable at ${execPath} has arch(s) [${archs.join(", ")}], expected ${requiredMachO}`,
		);
	}

	const notes = [`arch=${archs.join(",")}`];

	// Hardened minimal entitlements verification (fail-closed when `requireSigned: true`).
	if (run) {
		const entRes = run("/usr/bin/codesign", [
			"-d",
			"--entitlements",
			"-",
			"--xml",
			helperPath,
		]);
		const combinedXml = `${entRes?.stdout ?? ""}\n${entRes?.stderr ?? ""}`;
		if (entRes?.status === 0 && combinedXml.includes("<plist")) {
			const { keys, trueKeys } = parseEntitlementKeys(combinedXml);
			const forbiddenPresent = FORBIDDEN_COMPANION_ENTITLEMENTS.filter((k) =>
				keys.has(k),
			);
			if (forbiddenPresent.length > 0) {
				return fail(
					`Companion bundle ${helperPath} carries forbidden entitlement(s): ${forbiddenPresent.join(", ")}. Only ${REQUIRED_COMPANION_ENTITLEMENT} is allowed (scripts/computer-sign.mjs).`,
				);
			}
			if (!trueKeys.has(REQUIRED_COMPANION_ENTITLEMENT)) {
				return fail(
					`Companion bundle ${helperPath} is missing required entitlement ${REQUIRED_COMPANION_ENTITLEMENT}`,
				);
			}
			notes.push("entitlements=minimal");
		} else if (requireSigned) {
			return fail(
				`Companion bundle ${helperPath} failed signed entitlements verification (codesign exit=${String(entRes?.status ?? "null")}): ${combinedXml.trim() || "empty entitlements XML"}`,
			);
		}
	} else if (requireSigned) {
		return fail(
			`Companion bundle ${helperPath} requires signed entitlements verification, but no codesign runner was provided`,
		);
	}

	// Probe check when executable matches this host.
	const runnableArch = archs.find((a) =>
		canExecuteArchOnHost("darwin", a, hostPlatform, hostArch),
	);
	if (probe && run && runnableArch) {
		const probeRes = run(execPath, [COMPUTER_PROBE_FLAG]);
		if (probeRes?.status !== 0) {
			return fail(
				`Companion probe ${execPath} ${COMPUTER_PROBE_FLAG} failed (exit=${String(probeRes?.status)}): ${(probeRes?.stderr || probeRes?.stdout || "").trim()}`,
			);
		}
		const parsed = parseProbeOutput(probeRes.stdout, "darwin");
		if (!parsed.ok) {
			return fail(`Companion probe invalid: ${parsed.reason}`);
		}
		notes.push(`probe=ok(v${parsed.payload.version ?? "?"})`);
	} else {
		notes.push("probe=skipped-cross-arch");
	}

	return {
		...check,
		passed: true,
		output: `Local Operator Computer.app verified (${notes.join(", ")})`,
	};
}

/**
 * Verify a Windows or Linux unpacked app directory carries the Rust companion
 * at `resources/computer/local-operator-computer[.exe]`.
 */
export function verifyUnpackedComputerCompanion(
	appDir,
	{
		platform = process.platform,
		expectedArch = null,
		run = defaultRun,
		hostPlatform = process.platform,
		hostArch = process.arch,
		probe = true,
	} = {},
) {
	const binName =
		platform === "win32"
			? "local-operator-computer.exe"
			: "local-operator-computer";
	const binPath = join(appDir, "resources", "computer", binName);
	const fail = (output) => ({
		id: COMPUTER_COMPANION_CHECK_ID,
		target: appDir,
		passed: false,
		output,
	});

	if (!existsSync(binPath)) {
		return fail(`Missing bundled computer companion at ${binPath}`);
	}
	const st = lstatSync(binPath);
	if (st.isSymbolicLink() || !st.isFile() || st.size === 0) {
		return fail(
			`Companion at ${binPath} must be a non-empty regular file (size=${st.size})`,
		);
	}
	if (platform === "linux" && (st.mode & 0o111) === 0) {
		return fail(
			`Linux companion at ${binPath} is not executable (mode=${(st.mode & 0o777).toString(8)})`,
		);
	}

	const detectedArch =
		platform === "win32"
			? readPeArchitecture(binPath)
			: readElfArchitecture(binPath);
	if (!detectedArch) {
		return fail(
			`Companion at ${binPath} does not have a valid ${platform === "win32" ? "PE" : "ELF"} header`,
		);
	}
	if (expectedArch && detectedArch !== expectedArch) {
		return fail(
			`Companion at ${binPath} has arch ${detectedArch}, expected ${expectedArch}`,
		);
	}

	const notes = [`arch=${detectedArch}`];
	if (
		probe &&
		run &&
		canExecuteArchOnHost(platform, detectedArch, hostPlatform, hostArch)
	) {
		const probeRes = run(binPath, [COMPUTER_PROBE_FLAG]);
		if (probeRes?.status !== 0) {
			return fail(
				`Companion probe ${binPath} ${COMPUTER_PROBE_FLAG} failed (exit=${String(probeRes?.status)}): ${(probeRes?.stderr || probeRes?.stdout || "").trim()}`,
			);
		}
		const parsed = parseProbeOutput(probeRes.stdout, platform);
		if (!parsed.ok) {
			return fail(`Companion probe invalid: ${parsed.reason}`);
		}
		notes.push(`probe=ok(v${parsed.payload.version ?? "?"})`);
	} else {
		notes.push("probe=skipped-cross-arch");
	}

	return {
		id: COMPUTER_COMPANION_CHECK_ID,
		target: appDir,
		passed: true,
		output: `${binName} verified (${notes.join(", ")})`,
	};
}

export function verifyDistCompanions({
	distDir = "dist",
	platform = process.platform,
	expectedArch = null,
	run = defaultRun,
	hostPlatform = process.platform,
	hostArch = process.arch,
	probe = true,
	requireSigned = false,
} = {}) {
	const root = resolve(distDir);
	if (!existsSync(root)) {
		return {
			ok: false,
			results: [
				{
					id: COMPUTER_COMPANION_CHECK_ID,
					target: root,
					passed: false,
					output: `dist directory not found: ${root}`,
				},
			],
		};
	}

	const entries = readdirSync(root, { withFileTypes: true }).filter((e) =>
		e.isDirectory(),
	);
	const results = [];

	if (platform === "darwin") {
		for (const entry of entries) {
			if (!entry.name.startsWith("mac")) continue;
			const dirPath = join(root, entry.name);
			const apps = readdirSync(dirPath).filter((f) => f.endsWith(".app"));
			const inferredArch =
				expectedArch ?? (entry.name.includes("arm64") ? "arm64" : "x64");
			for (const appName of apps) {
				results.push(
					computerCompanionCheck(join(dirPath, appName), {
						expectArch: inferredArch,
						run,
						hostPlatform,
						hostArch,
						probe,
						requireSigned,
					}),
				);
			}
		}
	} else {
		const prefix = platform === "win32" ? "win" : "linux";
		for (const entry of entries) {
			if (!entry.name.startsWith(prefix) || !entry.name.endsWith("-unpacked")) {
				continue;
			}
			const inferredArch = expectedArch ?? unpackedDirArch(entry.name);
			results.push(
				verifyUnpackedComputerCompanion(join(root, entry.name), {
					platform,
					expectedArch: inferredArch,
					run,
					hostPlatform,
					hostArch,
					probe,
				}),
			);
		}
	}

	if (results.length === 0) {
		return {
			ok: false,
			results: [
				{
					id: COMPUTER_COMPANION_CHECK_ID,
					target: root,
					passed: false,
					output: `No unpacked ${platform} app directories found under ${root}`,
				},
			],
		};
	}

	return {
		ok: results.every((r) => r.passed),
		results,
	};
}

function parseCliArgs(argv) {
	const args = {
		help: false,
		dist: "dist",
		platform: process.platform,
		arch: null,
		noProbe: false,
		requireSigned: false,
	};
	for (let i = 0; i < argv.length; i += 1) {
		const a = argv[i];
		if (a === "--help" || a === "-h") args.help = true;
		else if (a === "--dist") args.dist = argv[++i] ?? "dist";
		else if (a === "--platform") args.platform = argv[++i] ?? process.platform;
		else if (a === "--arch") args.arch = argv[++i] ?? null;
		else if (a === "--no-probe") args.noProbe = true;
		else if (a === "--require-signed") args.requireSigned = true;
		else throw new Error(`Unknown option: ${a}`);
	}
	return args;
}

function main(argv) {
	const args = parseCliArgs(argv);
	if (args.help) {
		console.log(
			"verify-computer-companion: --dist <dir> [--platform darwin|win32|linux] [--arch arm64|x64] [--no-probe] [--require-signed]",
		);
		return;
	}
	const report = verifyDistCompanions({
		distDir: args.dist,
		platform: args.platform,
		expectedArch: args.arch,
		probe: !args.noProbe,
		requireSigned: args.requireSigned,
	});
	for (const row of report.results) {
		console.log(
			`${row.passed ? "PASS" : "FAIL"} ${row.id} (${row.target}): ${row.output}`,
		);
	}
	if (!report.ok) {
		process.exit(1);
	}
}

if (isEntryPoint(import.meta.url)) {
	try {
		main(process.argv.slice(2));
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	}
}
