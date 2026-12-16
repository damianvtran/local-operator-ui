#!/usr/bin/env node
import assert from "node:assert/strict";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	COMPUTER_BUNDLE_ID,
	COMPUTER_MACOS_APP_NAME,
	COMPUTER_MACOS_EXECUTABLE,
	COMPUTER_RUST_BINARY_UNIX,
	COMPUTER_RUST_BINARY_WIN,
	prepareComputerNative,
	resolveCompanionDestination,
	rustTargetTriple,
} from "./computer-pack.mjs";

function withTempDir(fn) {
	const dir = mkdtempSync(join(tmpdir(), "lo-computer-pack-"));
	try {
		return fn(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function createFakeMacCompanion(
	appPath,
	{ bundleId = COMPUTER_BUNDLE_ID } = {},
) {
	mkdirSync(join(appPath, "Contents", "MacOS"), { recursive: true });
	writeFileSync(
		join(appPath, "Contents", "Info.plist"),
		`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key>
  <string>${bundleId}</string>
  <key>CFBundleExecutable</key>
  <string>${COMPUTER_MACOS_EXECUTABLE}</string>
</dict>
</plist>
`,
		"utf8",
	);
	const bin = join(appPath, "Contents", "MacOS", COMPUTER_MACOS_EXECUTABLE);
	writeFileSync(bin, "#!/bin/sh\necho ok\n", "utf8");
	chmodSync(bin, 0o644);
	// Also place bundled LaunchAgent hotkey helper at Contents/SharedSupport/ (N1).
	const helperDir = join(
		appPath,
		"Contents",
		"SharedSupport",
		"LocalOperatorHotkeyHelper.app",
		"Contents",
		"MacOS",
	);
	mkdirSync(helperDir, { recursive: true });
	const helperBin = join(helperDir, "LocalOperatorHotkeyHelper");
	writeFileSync(helperBin, "#!/bin/sh\necho helper\n", "utf8");
	chmodSync(helperBin, 0o644);
}

test("resolveCompanionDestination matches platform packaging layout", () => {
	assert.equal(
		resolveCompanionDestination({
			appOutDir: "/tmp/out",
			productFilename: "Local Operator",
			platform: "darwin",
		}),
		`/tmp/out/Local Operator.app/Contents/Helpers/${COMPUTER_MACOS_APP_NAME}`,
	);
	assert.equal(
		resolveCompanionDestination({
			appOutDir: "/tmp/out",
			productFilename: "Local Operator",
			platform: "win32",
		}),
		`/tmp/out/resources/computer/${COMPUTER_RUST_BINARY_WIN}`,
	);
	assert.equal(
		resolveCompanionDestination({
			appOutDir: "/tmp/out",
			productFilename: "Local Operator",
			platform: "linux",
		}),
		`/tmp/out/resources/computer/${COMPUTER_RUST_BINARY_UNIX}`,
	);
});

test("rustTargetTriple resolves supported Windows and Linux triples", () => {
	assert.equal(rustTargetTriple("win32", "x64"), "x86_64-pc-windows-msvc");
	assert.equal(rustTargetTriple("win32", "arm64"), "aarch64-pc-windows-msvc");
	assert.equal(rustTargetTriple("linux", "x64"), "x86_64-unknown-linux-gnu");
	assert.equal(rustTargetTriple("darwin", "arm64"), null);
});

test("prepareComputerNative stages macOS companion from prebuilt dir and restores exec bit", () => {
	withTempDir((dir) => {
		const prebuilt = join(dir, "prebuilt");
		const srcApp = join(prebuilt, "darwin-arm64", COMPUTER_MACOS_APP_NAME);
		createFakeMacCompanion(srcApp);

		const appOutDir = join(dir, "dist", "mac-arm64");
		mkdirSync(join(appOutDir, "Local Operator.app", "Contents"), {
			recursive: true,
		});

		const res = prepareComputerNative({
			appOutDir,
			productFilename: "Local Operator",
			platform: "darwin",
			arch: 3, // electron-builder Arch.arm64
			prebuiltDir: prebuilt,
			env: {},
			log: () => {},
		});

		assert.equal(res.found, true);
		assert.equal(res.skipped, false);
		assert.equal(res.arch, "arm64");
		const dstExec = join(
			res.destination,
			"Contents",
			"MacOS",
			COMPUTER_MACOS_EXECUTABLE,
		);
		assert.ok(existsSync(dstExec));
		assert.equal((statSync(dstExec).mode & 0o111) !== 0, true);
		const dstHelperExec = join(
			res.destination,
			"Contents",
			"SharedSupport",
			"LocalOperatorHotkeyHelper.app",
			"Contents",
			"MacOS",
			"LocalOperatorHotkeyHelper",
		);
		assert.ok(existsSync(dstHelperExec));
		assert.equal((statSync(dstHelperExec).mode & 0o111) !== 0, true);
	});
});

test("prepareComputerNative stages Windows and Linux binaries for architecture-matched prebuilts", () => {
	withTempDir((dir) => {
		const prebuilt = join(dir, "prebuilt");
		mkdirSync(join(prebuilt, "win32-arm64"), { recursive: true });
		mkdirSync(join(prebuilt, "linux-x64"), { recursive: true });
		writeFileSync(
			join(prebuilt, "win32-arm64", COMPUTER_RUST_BINARY_WIN),
			"MZ-win-arm64",
		);
		writeFileSync(
			join(prebuilt, "linux-x64", COMPUTER_RUST_BINARY_UNIX),
			"\x7fELF-linux-x64",
		);

		const winOut = join(dir, "dist", "win-arm64-unpacked");
		const winRes = prepareComputerNative({
			appOutDir: winOut,
			productFilename: "Local Operator",
			platform: "win32",
			arch: 3,
			prebuiltDir: prebuilt,
			env: {},
			log: () => {},
		});
		assert.equal(winRes.found, true);
		assert.ok(
			existsSync(
				join(winOut, "resources", "computer", COMPUTER_RUST_BINARY_WIN),
			),
		);

		const linuxOut = join(dir, "dist", "linux-unpacked");
		const linuxRes = prepareComputerNative({
			appOutDir: linuxOut,
			productFilename: "Local Operator",
			platform: "linux",
			arch: 1, // Arch.x64
			prebuiltDir: prebuilt,
			env: {},
			log: () => {},
		});
		assert.equal(linuxRes.found, true);
		const linuxBin = join(
			linuxOut,
			"resources",
			"computer",
			COMPUTER_RUST_BINARY_UNIX,
		);
		assert.ok(existsSync(linuxBin));
		assert.equal((statSync(linuxBin).mode & 0o111) !== 0, true);
	});
});

test("prepareComputerNative fails closed when CI=true or explicit prebuilt dir misses companion", () => {
	withTempDir((dir) => {
		const appOutDir = join(dir, "dist", "linux-unpacked");
		mkdirSync(appOutDir, { recursive: true });

		// Explicit prebuiltDir set but empty -> MUST throw even outside CI
		assert.throws(
			() =>
				prepareComputerNative({
					appOutDir,
					productFilename: "Local Operator",
					platform: "linux",
					arch: "x64",
					prebuiltDir: join(dir, "empty-prebuilt"),
					env: {},
					log: () => {},
				}),
			/LOCAL_OPERATOR_COMPUTER_PREBUILT_DIR/,
		);

		// CI=true without prebuilt -> MUST throw
		assert.throws(
			() =>
				prepareComputerNative({
					appOutDir,
					productFilename: "Local Operator",
					platform: "linux",
					arch: "x64",
					prebuiltDir: "",
					repoRoot: dir,
					env: { CI: "true" },
					log: () => {},
				}),
			/Missing Local Operator Computer native companion/,
		);

		// Local non-CI fixture -> skips cleanly with honest report
		const skipped = prepareComputerNative({
			appOutDir,
			productFilename: "Local Operator",
			platform: "linux",
			arch: "x64",
			prebuiltDir: "",
			repoRoot: dir,
			env: {},
			log: () => {},
		});
		assert.equal(skipped.found, false);
		assert.equal(skipped.skipped, true);
	});
});

test("prepareComputerNative rejects macOS companion bundle with wrong bundle identifier", () => {
	withTempDir((dir) => {
		const prebuilt = join(dir, "prebuilt");
		createFakeMacCompanion(
			join(prebuilt, "darwin-x64", COMPUTER_MACOS_APP_NAME),
			{ bundleId: "com.wrong.bundle" },
		);
		const appOutDir = join(dir, "dist", "mac");
		mkdirSync(join(appOutDir, "Local Operator.app", "Contents"), {
			recursive: true,
		});

		assert.throws(
			() =>
				prepareComputerNative({
					appOutDir,
					productFilename: "Local Operator",
					platform: "darwin",
					arch: "x64",
					prebuiltDir: prebuilt,
					env: {},
					log: () => {},
				}),
			/com\.local-operator\.computer/,
		);
	});
});
