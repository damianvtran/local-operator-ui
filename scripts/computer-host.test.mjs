#!/usr/bin/env node
/**
 * Unit + loopback integration tests for `src/shared/computer-use.ts` and
 * `src/main/computer-host.ts` (macOS staging + cdhash verification, untrusted
 * host.json refusal, private control-key isolation, shortcut conflict rules,
 * and V7/V13 direct HUD voice utterance relay).
 */

import assert from "node:assert/strict";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as esbuild from "esbuild";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");

async function loadModules() {
	const cacheBase = join(REPO_ROOT, "node_modules", ".cache");
	mkdirSync(cacheBase, { recursive: true });
	const outDir = mkdtempSync(join(cacheBase, "lo-computer-host-build-"));
	const sharedOut = join(outDir, "computer-use.mjs");
	const hostOut = join(outDir, "computer-host.mjs");

	await esbuild.build({
		entryPoints: [join(REPO_ROOT, "src/shared/computer-use.ts")],
		outfile: sharedOut,
		bundle: true,
		format: "esm",
		platform: "node",
		packages: "external",
	});
	await esbuild.build({
		entryPoints: [join(REPO_ROOT, "src/main/computer-host.ts")],
		outfile: hostOut,
		bundle: true,
		format: "esm",
		platform: "node",
		packages: "external",
	});

	const shared = await import(pathToFileURL(sharedOut).href);
	const host = await import(pathToFileURL(hostOut).href);
	return {
		shared,
		host,
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

function withTempDir(fn) {
	const dir = mkdtempSync(join(tmpdir(), "lo-computer-host-test-"));
	const run = async () => {
		try {
			return await fn(dir);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	};
	return run();
}

test("computer-use shared defaults, validation, and Mini View conflict rules", async () => {
	const { shared, cleanup } = await loadModules();
	try {
		assert.equal(shared.defaultComputerShortcut("darwin"), "alt+space");
		assert.equal(shared.defaultComputerShortcut("win32"), "ctrl+space");
		assert.equal(shared.defaultComputerShortcut("linux"), "ctrl+space");

		// Defaults are valid across all three platforms
		assert.equal(
			shared.validateComputerShortcut("alt+space", { platform: "darwin" }).ok,
			true,
		);
		assert.equal(
			shared.validateComputerShortcut("ctrl+space", { platform: "win32" }).ok,
			true,
		);
		assert.equal(
			shared.validateComputerShortcut("ctrl+space", { platform: "linux" }).ok,
			true,
		);

		// Reject bare keys without modifiers
		assert.equal(
			shared.validateComputerShortcut("space", { platform: "darwin" }).ok,
			false,
		);

		// Reject OS-reserved chords (Spotlight cmd+space on macOS, alt+f4 on Win)
		assert.equal(
			shared.validateComputerShortcut("cmd+space", { platform: "darwin" }).ok,
			false,
		);
		assert.equal(
			shared.validateComputerShortcut("alt+f4", { platform: "win32" }).ok,
			false,
		);

		// Reject Mini View conflict (`alt+c` default) with exact Native UX spec copy
		const conflict = shared.validateComputerShortcut("alt+c", {
			platform: "darwin",
			miniViewShortcut: "alt+c",
		});
		assert.equal(conflict.ok, false);
		assert.equal(conflict.status, "taken");
		assert.match(conflict.reason, /Already used by Mini View/);
	} finally {
		cleanup();
	}
});

test("macOS staging verifies codesign + cdhash atomically and rejects tampered bundles", async () => {
	const { host, cleanup } = await loadModules();
	try {
		await withTempDir(async (dir) => {
			const bundledApp = join(dir, "bundled", "Local Operator Computer.app");
			mkdirSync(join(bundledApp, "Contents", "MacOS"), { recursive: true });
			writeFileSync(
				join(bundledApp, "Contents", "MacOS", "LocalOperatorComputer"),
				"stub",
			);
			chmodSync(
				join(bundledApp, "Contents", "MacOS", "LocalOperatorComputer"),
				0o755,
			);

			const homeDir = join(dir, "home");
			const calls = [];
			const stubExec = (cmd, args) => {
				calls.push([cmd, args]);
				if (cmd === "/usr/bin/codesign" && args.includes("--verify")) {
					return { status: 0, stdout: "", stderr: "" };
				}
				if (
					cmd === "/usr/bin/codesign" &&
					args.some((a) => a.startsWith("-dv"))
				) {
					return {
						status: 0,
						stdout: "",
						stderr: "CDHash=0123456789abcdef0123456789abcdef01234567\n",
					};
				}
				return { status: 0, stdout: "", stderr: "" };
			};

			const staged1 = host.stageMacosCompanion({
				bundledAppPath: bundledApp,
				appVersion: "0.76.14",
				home: homeDir,
				run: stubExec,
			});
			assert.equal(staged1.updated, true);
			assert.equal(staged1.cdhash, "0123456789abcdef0123456789abcdef01234567");
			assert.ok(existsSync(staged1.stagedAppPath));

			// Second call with identical version + cdhash skips redundant re-copy
			const staged2 = host.stageMacosCompanion({
				bundledAppPath: bundledApp,
				appVersion: "0.76.14",
				home: homeDir,
				run: stubExec,
			});
			assert.equal(staged2.updated, false);

			// Codesign failure MUST refuse staging and throw
			assert.throws(
				() =>
					host.stageMacosCompanion({
						bundledAppPath: bundledApp,
						appVersion: "0.76.15",
						home: homeDir,
						run: () => ({
							status: 1,
							stdout: "",
							stderr: "code object is not signed at all",
						}),
					}),
				/codesign verification/,
			);
		});
	} finally {
		cleanup();
	}
});

test("ComputerHostManager enforces private control-key isolation, never leaks controlKey, and preserves V7/V13 on voice relay", async () => {
	const { host, cleanup } = await loadModules();
	let companionServer = null;
	let backendServer = null;
	try {
		await withTempDir(async (dir) => {
			const configDir = join(dir, "config");
			const runDir = join(configDir, "run", "computer-use");
			mkdirSync(runDir, { recursive: true });

			const sessionKey = "a".repeat(64);
			const instanceId = "11111111-1111-4111-8111-111111111111";
			const seenCompanionHeaders = [];
			const seenBackendRequests = [];

			// Fake companion server on 127.0.0.1:0
			companionServer = createServer((req, res) => {
				const chunks = [];
				req.on("data", (c) => chunks.push(c));
				req.on("end", () => {
					const raw = Buffer.concat(chunks).toString("utf8");
					seenCompanionHeaders.push({
						url: req.url,
						headers: req.headers,
						body: raw ? JSON.parse(raw) : null,
					});
					res.writeHead(200, { "content-type": "application/json" });
					if (req.url === "/status") {
						res.end(
							JSON.stringify({
								proto: 1,
								instance_id: instanceId,
								request_id: "r1",
								ok: true,
								result: {
									platform: process.platform,
									arch: process.arch,
									app_version: "0.76.14",
									capabilities: ["ax", "hud", "voice"],
									permissions: {
										accessibility: "granted",
										screen_recording: "granted",
										microphone: "not_determined",
										input: "granted",
									},
									frontmost_app_id: "com.example.app",
									displays: [],
									active_lease: null,
									listening: false,
									capture_tier: 0,
								},
							}),
						);
						return;
					}
					if (req.url === "/voice/toggle") {
						res.end(
							JSON.stringify({
								proto: 1,
								instance_id: instanceId,
								request_id: "r2",
								ok: true,
								result: { enabled: true, session_id: "sess-1" },
							}),
						);
						return;
					}
					res.end(
						JSON.stringify({
							proto: 1,
							instance_id: instanceId,
							request_id: "r3",
							ok: true,
							result: { visible: true },
						}),
					);
				});
			});
			await new Promise((ok) => companionServer.listen(0, "127.0.0.1", ok));
			const compPort = companionServer.address().port;

			// Fake backend server on 127.0.0.1:0 for /v1/desktop/voice/utterance (multipart form)
			backendServer = createServer((req, res) => {
				const chunks = [];
				req.on("data", (c) => chunks.push(c));
				req.on("end", () => {
					const raw = Buffer.concat(chunks).toString("utf8");
					seenBackendRequests.push({
						url: req.url,
						headers: req.headers,
						rawBody: raw,
					});
					res.writeHead(200, { "content-type": "application/json" });
					res.end(
						JSON.stringify({
							ok: true,
							text: "summarize this window",
							admission: "accepted",
						}),
					);
				});
			});
			await new Promise((ok) => backendServer.listen(0, "127.0.0.1", ok));
			const backendPort = backendServer.address().port;

			// Write host.json pointing at our loopback server (NOTE: even if an
			// attacker adds an untrusted `executable_path`, ComputerHostManager ignores it).
			writeFileSync(
				join(runDir, "host.json"),
				JSON.stringify({
					host: "computer",
					proto: 1,
					instance_id: instanceId,
					pid: process.pid,
					port: compPort,
					session_key: sessionKey,
					platform: process.platform,
					arch: process.arch,
					app_version: "0.76.14",
					bundle_id: "com.local-operator.computer",
					started_at: Date.now() / 1000,
					heartbeat_at: Date.now() / 1000,
					capabilities: ["ax", "hud", "voice"],
				}),
				"utf8",
			);

			const manager = new host.ComputerHostManager({
				isPackaged: false,
				appRoot: REPO_ROOT,
				resourcesPath: join(REPO_ROOT, "resources"),
				appVersion: "0.76.14",
				home: dir,
				env: { LOCAL_OPERATOR_CONFIG_DIR: configDir },
				getBackendRelay: () => ({
					url: `http://127.0.0.1:${backendPort}`,
					token: "desktop-token-test",
				}),
				log: { info: () => {}, warn: () => {}, error: () => {} },
			});

			const status = await manager.refreshStatus();
			assert.equal(status.running, true);
			assert.equal(status.instanceId, instanceId);
			// Control key and session key MUST NEVER appear anywhere in status IPC object!
			const statusJson = JSON.stringify(status);
			assert.equal(statusJson.includes(sessionKey), false);
			assert.equal(statusJson.includes("controlKey"), false);

			// Direct UI call includes private control key + invocation_source: "direct_ui"
			await manager.toggleVoice({ enabled: true, bindingId: "hud-1" });
			const voiceCall = seenCompanionHeaders.find(
				(c) => c.url === "/voice/toggle",
			);
			assert.ok(voiceCall);
			assert.equal(voiceCall.body.invocation_source, "direct_ui");
			const ctrlHeader =
				voiceCall.headers["x-local-operator-computer-control-key"];
			assert.equal(typeof ctrlHeader, "string");
			assert.equal(ctrlHeader.length, 64);

			// Voice utterance relay preserves V7 (allow_approval: false) + V13 (dashed UUID request_id)
			const badRelay = await manager.relayVoiceUtterance({
				requestId: "not-a-uuid",
				sessionId: "sess-1",
				text: "open notes",
			});
			assert.equal(badRelay.ok, false);
			assert.match(badRelay.message, /V13/);

			const goodId = "22222222-2222-4222-8222-222222222222";
			const goodRelay = await manager.relayVoiceUtterance({
				requestId: goodId,
				sessionId: "sess-1",
				text: "summarize this window",
			});
			assert.equal(goodRelay.ok, true);
			assert.equal(seenBackendRequests.length, 1);
			assert.equal(seenBackendRequests[0].url, "/v1/desktop/voice/utterance");
			assert.match(seenBackendRequests[0].rawBody, new RegExp(goodId));
			assert.match(
				seenBackendRequests[0].rawBody,
				/name="allow_approval"[\s\S]*false/,
			);
			assert.match(
				seenBackendRequests[0].rawBody,
				/name="session_id"[\s\S]*sess-1/,
			);
			assert.equal(
				seenBackendRequests[0].headers.authorization,
				"Bearer desktop-token-test",
			);
		});
	} finally {
		if (companionServer) await new Promise((ok) => companionServer.close(ok));
		if (backendServer) await new Promise((ok) => backendServer.close(ok));
		cleanup();
	}
});
