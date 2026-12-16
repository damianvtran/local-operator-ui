#!/usr/bin/env node
import assert from "node:assert/strict";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	COMPUTER_BUNDLE_ID,
	COMPUTER_COMPANION_CHECK_ID,
	computerCompanionCheck,
	detectBinaryArch,
	parseProbeOutput,
	verifyUnpackedComputerCompanion,
} from "./verify-computer-companion.mjs";
import { verifyArtifactsParallel } from "./verify-macos-artifacts.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");

function withTempDir(fn) {
	const dir = mkdtempSync(join(tmpdir(), "lo-computer-verify-"));
	try {
		return fn(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** Write a minimal valid 64-bit Mach-O header for arm64 or x86_64. */
function writeMachOHeader(filePath, arch = "arm64") {
	const buf = Buffer.alloc(32, 0);
	buf.writeUInt32LE(0xfeedfacf, 0); // MH_MAGIC_64
	buf.writeUInt32LE(arch === "arm64" ? 0x0100000c : 0x01000007, 4); // cputype
	buf.writeUInt32LE(0, 8);
	buf.writeUInt32LE(2, 12); // MH_EXECUTE
	writeFileSync(filePath, buf);
	chmodSync(filePath, 0o755);
}

/** Write a minimal PE header with specified machine type (x64 or arm64). */
function writePeHeader(filePath, arch = "x64") {
	const buf = Buffer.alloc(128, 0);
	buf[0] = 0x4d; // 'M'
	buf[1] = 0x5a; // 'Z'
	buf.writeUInt32LE(0x40, 0x3c); // e_lfanew
	buf.write("PE\0\0", 0x40, "ascii");
	buf.writeUInt16LE(arch === "arm64" ? 0xaa64 : 0x8664, 0x44);
	writeFileSync(filePath, buf);
}

/** Write a minimal ELF64 little-endian header with specified e_machine. */
function writeElfHeader(filePath, arch = "x64") {
	const buf = Buffer.alloc(64, 0);
	buf[0] = 0x7f;
	buf[1] = 0x45;
	buf[2] = 0x4c;
	buf[3] = 0x46;
	buf[4] = 2; // 64-bit
	buf[5] = 1; // little-endian
	buf.writeUInt16LE(arch === "arm64" ? 183 : 62, 18);
	writeFileSync(filePath, buf);
	chmodSync(filePath, 0o755);
}

function createFakeMacOuterApp(
	dir,
	{
		arch = "arm64",
		withCompanion = true,
		companionArch = arch,
		companionBundleId = COMPUTER_BUNDLE_ID,
	} = {},
) {
	const app = join(dir, "Local Operator.app");
	mkdirSync(join(app, "Contents", "MacOS"), { recursive: true });
	writeMachOHeader(join(app, "Contents", "MacOS", "Local Operator"), arch);
	if (withCompanion) {
		const comp = join(
			app,
			"Contents",
			"Helpers",
			"Local Operator Computer.app",
		);
		mkdirSync(join(comp, "Contents", "MacOS"), { recursive: true });
		writeFileSync(
			join(comp, "Contents", "Info.plist"),
			`<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>${companionBundleId}</string>
<key>CFBundleExecutable</key><string>LocalOperatorComputer</string>
</dict></plist>`,
		);
		writeMachOHeader(
			join(comp, "Contents", "MacOS", "LocalOperatorComputer"),
			companionArch,
		);
	}
	return app;
}

const VALID_ENTITLEMENTS_XML = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>com.apple.security.device.audio-input</key><true/>
</dict></plist>`;

const PROBE_OK_DARWIN =
	'LOCAL_OPERATOR_COMPUTER_PROBE {"ok":true,"proto":1,"platform":"darwin","arch":"arm64","bundle_id":"com.local-operator.computer","version":"0.76.14"}\n';

test("computerCompanionCheck passes on compliant macOS app bundle", () => {
	withTempDir((dir) => {
		const app = createFakeMacOuterApp(dir, { arch: "arm64" });
		const row = computerCompanionCheck(app, {
			expectArch: "arm64",
			hostPlatform: "darwin",
			hostArch: "arm64",
			run: (cmd, args) => {
				if (cmd === "/usr/bin/codesign" && args.includes("--verify")) {
					return { status: 0, stdout: "", stderr: "" };
				}
				if (cmd === "/usr/bin/codesign" && args.includes("--entitlements")) {
					return { status: 0, stdout: VALID_ENTITLEMENTS_XML, stderr: "" };
				}
				if (args.includes("--lo-computer-probe")) {
					return { status: 0, stdout: PROBE_OK_DARWIN, stderr: "" };
				}
				return { status: 0, stdout: "", stderr: "" };
			},
		});
		assert.equal(row.id, COMPUTER_COMPANION_CHECK_ID);
		assert.equal(row.passed, true, row.output);
	});
});

test("macOS workers preserve passing and failing companion checks in the release report", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "lo-companion-worker-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const app = createFakeMacOuterApp(dir);
	const options = {
		hostPlatform: "darwin",
		hostArch: "arm64",
		requireSigned: true,
		run: (cmd) =>
			cmd === "/usr/bin/codesign"
				? { status: 0, stdout: "", stderr: VALID_ENTITLEMENTS_XML }
				: { status: 0, stdout: PROBE_OK_DARWIN, stderr: "" },
	};
	const good = computerCompanionCheck(app, { ...options, expectArch: "arm64" });
	const bad = computerCompanionCheck(app, { ...options, expectArch: "x64" });
	assert.equal(good.passed, true, good.output);
	assert.ok(good.output.includes("entitlements=minimal, probe=ok"));
	assert.equal(bad.passed, false);
	assert.ok(bad.output.includes("expected x86_64"), bad.output);

	// Replay real rows through the release parent's JSON validator, without
	// needing a signed application or mounting a disk image on the test host.
	const scriptPath = join(dir, "worker.mjs");
	writeFileSync(
		scriptPath,
		`import { writeFileSync } from "node:fs";
const rows = ${JSON.stringify({ app: good, dmg: bad })};
const kind = process.argv[process.argv.indexOf("--worker-kind") + 1];
const out = process.argv[process.argv.indexOf("--json-out") + 1];
writeFileSync(out, JSON.stringify({ missing: false, logs: [], results: [rows[kind]] }));`,
	);
	const report = await verifyArtifactsParallel({
		dist: dir,
		app,
		dmg: join(dir, "app-x64.dmg"),
		jobs: 2,
		scriptPath,
		log: () => {},
	});
	assert.deepEqual(report.results, [good, bad]);
	assert.ok(good.description.includes("Local Operator Computer.app"));
	assert.equal(bad.description, good.description);
	assert.equal(report.ok, false);
});

test("computerCompanionCheck rejects missing, symlinked, wrong-arch, and over-entitled companions", () => {
	withTempDir((dir) => {
		// Missing companion
		const noComp = createFakeMacOuterApp(join(dir, "missing"), {
			withCompanion: false,
		});
		assert.equal(
			computerCompanionCheck(noComp, { expectArch: "arm64" }).passed,
			false,
		);

		// Symlinked companion
		const symApp = createFakeMacOuterApp(join(dir, "symlink"), {
			withCompanion: false,
		});
		mkdirSync(join(symApp, "Contents", "Helpers"), { recursive: true });
		symlinkSync(
			"/tmp",
			join(symApp, "Contents", "Helpers", "Local Operator Computer.app"),
		);
		const symRow = computerCompanionCheck(symApp, { expectArch: "arm64" });
		assert.equal(symRow.passed, false);
		assert.match(symRow.output, /symlink/i);

		// Wrong arch (x64 companion inside arm64 outer app)
		const wrongArch = createFakeMacOuterApp(join(dir, "wrong-arch"), {
			arch: "arm64",
			companionArch: "x64",
		});
		const archRow = computerCompanionCheck(wrongArch, {
			expectArch: "arm64",
			run: () => ({ status: 0, stdout: VALID_ENTITLEMENTS_XML, stderr: "" }),
		});
		assert.equal(archRow.passed, false);
		assert.match(archRow.output, /arm64/);

		// Forbidden entitlement (allow-jit + keychain-access-groups)
		const badEnt = createFakeMacOuterApp(join(dir, "bad-ent"), {
			arch: "arm64",
		});
		const badEntXml = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>com.apple.security.device.audio-input</key><true/>
  <key>com.apple.security.cs.allow-jit</key><true/>
  <key>keychain-access-groups</key><array><string>TEAM.com.local-operator.webauthn</string></array>
</dict></plist>`;
		const entRow = computerCompanionCheck(badEnt, {
			expectArch: "arm64",
			hostPlatform: "darwin",
			hostArch: "arm64",
			run: (cmd, args) => {
				if (cmd === "/usr/bin/codesign" && args.includes("--entitlements")) {
					return { status: 0, stdout: badEntXml, stderr: "" };
				}
				return { status: 0, stdout: PROBE_OK_DARWIN, stderr: "" };
			},
		});
		assert.equal(entRow.passed, false);
		assert.match(entRow.output, /allow-jit/);
		assert.match(entRow.output, /keychain-access-groups/);
	});
});

test("detectBinaryArch and verifyUnpackedComputerCompanion verify PE (Windows) and ELF (Linux) layouts", () => {
	withTempDir((dir) => {
		const winX64 = join(dir, "win-unpacked");
		mkdirSync(join(winX64, "resources", "computer"), { recursive: true });
		const exePath = join(
			winX64,
			"resources",
			"computer",
			"local-operator-computer.exe",
		);
		writePeHeader(exePath, "x64");
		assert.equal(detectBinaryArch(exePath, "win32"), "x64");

		const winOk = verifyUnpackedComputerCompanion(winX64, {
			platform: "win32",
			expectedArch: "x64",
			hostPlatform: "win32",
			hostArch: "x64",
			run: () => ({
				status: 0,
				stdout:
					'LOCAL_OPERATOR_COMPUTER_PROBE {"ok":true,"proto":1,"platform":"win32","arch":"x64","bundle_id":"com.local-operator.computer","version":"0.1.0"}\n',
				stderr: "",
			}),
		});
		assert.equal(winOk.passed, true, winOk.output);

		// Arch mismatch caught on Windows
		const winMismatch = verifyUnpackedComputerCompanion(winX64, {
			platform: "win32",
			expectedArch: "arm64",
			hostPlatform: "linux",
			hostArch: "x64",
		});
		assert.equal(winMismatch.passed, false);
		assert.match(winMismatch.output, /expected arm64/);

		// Linux ELF x64
		const linuxDir = join(dir, "linux-unpacked");
		mkdirSync(join(linuxDir, "resources", "computer"), { recursive: true });
		const elfPath = join(
			linuxDir,
			"resources",
			"computer",
			"local-operator-computer",
		);
		writeElfHeader(elfPath, "x64");
		assert.equal(detectBinaryArch(elfPath, "linux"), "x64");
		const linuxOk = verifyUnpackedComputerCompanion(linuxDir, {
			platform: "linux",
			expectedArch: "x64",
			hostPlatform: "darwin",
			hostArch: "arm64",
		});
		assert.equal(linuxOk.passed, true, linuxOk.output);
	});
});

test("parseProbeOutput validates exact probe marker and rejects malformed payloads", () => {
	assert.equal(parseProbeOutput(PROBE_OK_DARWIN, "darwin").ok, true);
	assert.equal(parseProbeOutput(PROBE_OK_DARWIN, "linux").ok, false);
	assert.equal(parseProbeOutput("no marker here").ok, false);
	assert.equal(
		parseProbeOutput(
			'LOCAL_OPERATOR_COMPUTER_PROBE {"ok":false,"proto":1,"bundle_id":"com.local-operator.computer"}',
		).ok,
		false,
	);
});

test("compiled Rust companion binary passes real --lo-computer-probe execution when built", (t) => {
	const rustBin = join(
		REPO_ROOT,
		"native",
		"computer",
		"rust",
		"target",
		"debug",
		process.platform === "win32"
			? "local-operator-computer.exe"
			: "local-operator-computer",
	);
	if (!existsSync(rustBin)) {
		t.skip(`Rust debug binary not built at ${rustBin}`);
		return;
	}
	const { spawnSync } = process.getBuiltinModule("node:child_process");
	const res = spawnSync(rustBin, ["--lo-computer-probe"], {
		encoding: "utf8",
		timeout: 10_000,
	});
	assert.equal(res.status, 0, res.stderr);
	const parsed = parseProbeOutput(res.stdout, process.platform);
	assert.equal(parsed.ok, true, res.stdout);
	assert.equal(parsed.payload.proto, 1);
	assert.equal(parsed.payload.bundle_id, COMPUTER_BUNDLE_ID);
});

test("computerCompanionCheck requireSigned fails closed on missing or failed codesign entitlements (N2)", () => {
	withTempDir((dir) => {
		const app = createFakeMacOuterApp(dir, { arch: "arm64" });

		// Unsigned / codesign returns non-zero -> fails when requireSigned=true
		const failedCodesign = computerCompanionCheck(app, {
			expectArch: "arm64",
			hostPlatform: "darwin",
			hostArch: "arm64",
			requireSigned: true,
			run: (cmd) => {
				if (cmd === "/usr/bin/codesign") {
					return {
						status: 1,
						stdout: "",
						stderr: "code object is not signed at all",
					};
				}
				return { status: 0, stdout: PROBE_OK_DARWIN, stderr: "" };
			},
		});
		assert.equal(failedCodesign.passed, false);
		assert.match(failedCodesign.output, /failed signed entitlements/);

		// codesign returns exit 0 with empty stdout/stderr (no XML plist) -> fails when requireSigned=true
		const emptyXml = computerCompanionCheck(app, {
			expectArch: "arm64",
			hostPlatform: "darwin",
			hostArch: "arm64",
			requireSigned: true,
			run: (cmd) => {
				if (cmd === "/usr/bin/codesign") {
					return { status: 0, stdout: "", stderr: "" };
				}
				return { status: 0, stdout: PROBE_OK_DARWIN, stderr: "" };
			},
		});
		assert.equal(emptyXml.passed, false);
		assert.match(emptyXml.output, /empty entitlements XML/);

		// Valid minimal hardened entitlements XML -> passes when requireSigned=true
		const validSigned = computerCompanionCheck(app, {
			expectArch: "arm64",
			hostPlatform: "darwin",
			hostArch: "arm64",
			requireSigned: true,
			run: (cmd) => {
				if (cmd === "/usr/bin/codesign") {
					return {
						status: 0,
						stdout: `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>com.apple.security.device.audio-input</key><true/>
</dict></plist>`,
						stderr: "",
					};
				}
				return { status: 0, stdout: PROBE_OK_DARWIN, stderr: "" };
			},
		});
		assert.equal(validSigned.passed, true, validSigned.output);
	});
});
