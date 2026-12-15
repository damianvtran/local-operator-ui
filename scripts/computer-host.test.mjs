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
	statSync,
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
							status: 200,
							message: "ok",
							result: {
								text: "summarize this window (unwrapped)",
								admission: { status: "admitted" },
							},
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

			// M6: Unowned host.json MUST NOT receive our private controlKey!
			await assert.rejects(
				() => manager.toggleVoice({ enabled: true, bindingId: "hud-1" }),
				/host_unowned/,
			);
			const leakedCtrl = seenCompanionHeaders.some(
				(c) =>
					c.url === "/voice/toggle" ||
					typeof c.headers["x-local-operator-computer-control-key"] ===
						"string",
			);
			assert.equal(leakedCtrl, false);

			// Voice utterance relay preserves V7 (allow_approval: false) + V13 (dashed UUID request_id) + CRUDResponse unwrap (M5)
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
			assert.equal(goodRelay.text, "summarize this window (unwrapped)");
			assert.deepEqual(goodRelay.admission, { status: "admitted" });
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

test("ComputerHostManager owned companion lifecycle: shortcut persistence+rollback (M5), /direct/events loop (U1/U2), single-owner restart (U4)", async () => {
	const { host, cleanup } = await loadModules();
	let backendServer = null;
	let manager = null;
	try {
		await withTempDir(async (dir) => {
			const configDir = join(dir, "config");
			const runDir = join(configDir, "run", "computer-use");
			mkdirSync(runDir, { recursive: true });
			const logFile = join(dir, "companion-events.ndjson");

			// Fake companion executable (Node script launched by ComputerHostManager.start)
			const fakeCompPath = join(dir, "fake-companion.mjs");
			writeFileSync(
				fakeCompPath,
				`#!${process.execPath}
import { appendFileSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

const configDir = process.env.LOCAL_OPERATOR_CONFIG_DIR;
const runDir = join(configDir, "run", "computer-use");
mkdirSync(runDir, { recursive: true });
const controlKey = process.env.LOCAL_OPERATOR_COMPUTER_CONTROL_KEY || "";
const managed = process.env.LOCAL_OPERATOR_COMPUTER_MANAGED || "";
const instanceId = randomUUID();
const sessionKey = "b".repeat(64);
const logFile = ${JSON.stringify(logFile)};

const log = (obj) => appendFileSync(logFile, JSON.stringify(obj) + "\\n");
log({ kind: "boot", instanceId, controlKey, managed, argv: process.argv.slice(2) });

let nextSeq = 1;
const events = [];
const pushEvent = (ev) => {
  events.push({ seq: nextSeq++, timestamp: Date.now() / 1000, ...ev });
};

// On first boot, enqueue direct_submit, voice_utterance (raw PCM), and direct_cancel
if (!process.argv.includes("--after-tcc-restart")) {
  pushEvent({
    kind: "direct_submit",
    request_id: "33333333-3333-4333-8333-333333333333",
    binding_id: "sess-direct",
    text: "open notes",
  });
  pushEvent({
    kind: "voice_utterance",
    request_id: "44444444-4444-4444-8444-444444444444",
    binding_id: "sess-direct",
    audio_b64: Buffer.from([0, 0, 1, 0, 2, 0, 3, 0]).toString("base64"),
    sample_rate: 16000,
  });
  pushEvent({
    kind: "direct_cancel",
    request_id: "55555555-5555-4555-8555-555555555555",
    binding_id: "sess-direct",
    reason: "user_escape",
  });
}

let shortcut = "alt+space";
let shortcutArmed = false;

const server = createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const raw = Buffer.concat(chunks).toString("utf8");
    const env = raw ? JSON.parse(raw) : {};
    const hdrCtrl = req.headers["x-local-operator-computer-control-key"] || "";
    const okWrap = (result) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ proto: 1, instance_id: instanceId, request_id: env.request_id || "r", ok: true, result }));
    };
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, ready: true, proto: 1, instance_id: instanceId, platform: process.platform, arch: process.arch, app_version: "0.76.14", capabilities: ["ax", "hud", "voice"] }));
      return;
    }
    if (req.url === "/status") {
      okWrap({
        platform: process.platform,
        arch: process.arch,
        app_version: "0.76.14",
        capabilities: ["ax", "hud", "voice"],
        permissions: { accessibility: "granted", screen_recording: "granted", microphone: "granted", input: "granted" },
        frontmost_app_id: "com.example.app",
        displays: [],
        active_lease: null,
        listening: false,
        capture_tier: 0,
      });
      return;
    }
    if (hdrCtrl !== controlKey || env.invocation_source !== "direct_ui") {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ proto: 1, instance_id: instanceId, request_id: env.request_id || "r", ok: false, error: { code: "source_forbidden", message: "forbidden", retryable: false } }));
      return;
    }
    log({ kind: "rpc", url: req.url, params: env.params });
    if (req.url === "/shortcut/configure") {
      if (env.params.shortcut === "ctrl+shift+f12") {
        okWrap({ ok: true, registered: false, shortcut: env.params.shortcut, enabled: env.params.enabled, error: "taken_by_os" });
        return;
      }
      shortcut = env.params.shortcut;
      okWrap({ ok: true, registered: Boolean(env.params.enabled), shortcut, enabled: Boolean(env.params.enabled), error: null });
      return;
    }
    if (req.url === "/shortcut/test") {
      if (env.params.mode === "arm") {
        shortcutArmed = true;
        pushEvent({ kind: "shortcut_delivered", shortcut, delivery_count: 1 });
      } else if (env.params.mode === "cancel") {
        shortcutArmed = false;
      }
      okWrap({ ok: true, armed: shortcutArmed, registered: true, shortcut, delivery_count: 1, last_delivered_at: Date.now() / 1000 });
      return;
    }
    if (req.url === "/direct/events") {
      const afterSeq = Number(env.params.after_seq || 0);
      const pending = events.filter((e) => e.seq > afterSeq);
      okWrap({ events: pending, latest_seq: nextSeq - 1 });
      return;
    }
    if (req.url === "/direct/ack") {
      okWrap({ ok: true, request_id: env.params.request_id });
      return;
    }
    if (req.url === "/hud/display") {
      okWrap({ displayed: true });
      return;
    }
    if (req.url === "/voice/toggle") {
      okWrap({ enabled: Boolean(env.params.enabled), session_id: env.params.binding_id || "sess-direct" });
      return;
    }
    if (req.url === "/restart") {
      okWrap({ accepted: true, old_instance_id: instanceId });
      res.on("finish", () => {
        try { rmSync(join(runDir, "host.json"), { force: true }); } catch {}
        server.close(() => process.exit(0));
      });
      return;
    }
    okWrap({ ok: true });
  });
});

server.listen(0, "127.0.0.1", () => {
  const port = server.address().port;
  writeFileSync(
    join(runDir, "host.json"),
    JSON.stringify({
      host: "computer",
      proto: 1,
      instance_id: instanceId,
      pid: process.pid,
      port,
      session_key: sessionKey,
      platform: process.platform,
      arch: process.arch,
      app_version: "0.76.14",
      bundle_id: "com.local-operator.computer",
      started_at: Date.now() / 1000,
      heartbeat_at: Date.now() / 1000,
      capabilities: ["ax", "hud", "voice"],
    }),
  );
});
`,
				"utf8",
			);
			chmodSync(fakeCompPath, 0o755);

			const backendHits = [];
			backendServer = createServer((req, res) => {
				const chunks = [];
				req.on("data", (c) => chunks.push(c));
				req.on("end", () => {
					const raw = Buffer.concat(chunks).toString("utf8");
					backendHits.push({ url: req.url, raw });
					res.writeHead(200, { "content-type": "application/json" });
					if (req.url === "/v1/desktop/voice/utterance") {
						res.end(
							JSON.stringify({
								status: 200,
								message: "ok",
								result: {
									text: "transcribed voice hello",
									admission: { status: "admitted" },
								},
							}),
						);
						return;
					}
					if (req.url === "/v1/desktop/stop") {
						res.end(
							JSON.stringify({
								status: 200,
								message: "ok",
								result: { stopped: true },
							}),
						);
						return;
					}
					res.end(
						JSON.stringify({
							status: 200,
							message: "ok",
							result: { response: "Opened Notes for you." },
						}),
					);
				});
			});
			await new Promise((ok) => backendServer.listen(0, "127.0.0.1", ok));
			const backendPort = backendServer.address().port;

			manager = new host.ComputerHostManager({
				isPackaged: false,
				platform: "linux",
				arch: process.arch,
				appRoot: REPO_ROOT,
				resourcesPath: join(REPO_ROOT, "resources"),
				appVersion: "0.76.14",
				home: dir,
				env: {
					LOCAL_OPERATOR_CONFIG_DIR: configDir,
					LOCAL_OPERATOR_COMPUTER_BIN: fakeCompPath,
				},
				getBackendRelay: () => ({
					url: `http://127.0.0.1:${backendPort}`,
					token: "unit-test-bearer-value",
				}),
				getActiveSessionId: () => "sess-direct",
				log: { info: () => {}, warn: () => {}, error: () => {} },
			});

			const started = await manager.start();
			assert.equal(started, true);

			// Wait briefly for initial /direct/events poll to process direct_submit, voice_utterance, direct_cancel
			await new Promise((r) => setTimeout(r, 450));

			// Verify M5 toggleVoice snake_case -> camelCase normalization
			const voice = await manager.toggleVoice({
				enabled: true,
				bindingId: "sess-direct",
			});
			assert.equal(voice.enabled, true);
			assert.equal(voice.sessionId, "sess-direct");

			// Verify M5 saveShortcut persists 0600 & calls /shortcut/configure
			const saved = await manager.saveShortcut("alt+k");
			assert.equal(saved.status, "registered");
			assert.equal(saved.value, "alt+k");
			const shortcutFile = join(runDir, "computer-shortcut.json");
			assert.equal(existsSync(shortcutFile), true);
			assert.equal(statSync(shortcutFile).mode & 0o777, 0o600);
			assert.equal(
				JSON.parse(readFileSync(shortcutFile, "utf8")).value,
				"alt+k",
			);

			// Verify M5 rollback when OS rejects hotkey registration
			const taken = await manager.saveShortcut("ctrl+shift+f12");
			assert.equal(taken.status, "taken");
			assert.equal(manager.getShortcutState().value, "alt+k");
			assert.equal(
				JSON.parse(readFileSync(shortcutFile, "utf8")).value,
				"alt+k",
			);

			// Verify U2 testShortcutDelivery arms /shortcut/test and resolves on /direct/events shortcut_delivered
			const testRes = await manager.testShortcutDelivery(2_000);
			assert.equal(testRes.delivered, true);
			assert.equal(testRes.state.deliveryVerified, true);

			// Verify U4 single-owner restart: respawn_self=false, clean exit, preserved controlKey, --after-tcc-restart
			const oldId = manager.getStatusSnapshot().instanceId;
			const restartRes = await manager.restartCompanion("after_tcc_restart");
			assert.equal(restartRes.accepted, true);
			assert.equal(restartRes.old_instance_id, oldId);
			assert.notEqual(manager.getStatusSnapshot().instanceId, oldId);

			// Inspect fake companion RPC + boot log
			const entries = readFileSync(logFile, "utf8")
				.trim()
				.split("\n")
				.map((l) => JSON.parse(l));
			const boots = entries.filter((e) => e.kind === "boot");
			assert.equal(boots.length, 2);
			assert.equal(boots[0].managed, "1");
			assert.equal(boots[1].managed, "1");
			assert.equal(boots[0].controlKey, boots[1].controlKey);
			assert.equal(boots[1].argv.includes("--after-tcc-restart"), true);

			const restartRpc = entries.find(
				(e) => e.kind === "rpc" && e.url === "/restart",
			);
			assert.ok(restartRpc);
			assert.equal(restartRpc.params.respawn_self, false);

			const acks = entries.filter(
				(e) => e.kind === "rpc" && e.url === "/direct/ack",
			);
			assert.ok(
				acks.some(
					(a) =>
						a.params.request_id === "33333333-3333-4333-8333-333333333333" &&
						a.params.accepted === true,
				),
			);
			assert.ok(
				acks.some(
					(a) =>
						a.params.request_id === "44444444-4444-4444-8444-444444444444" &&
						a.params.accepted === true &&
						a.params.partial_transcript === "transcribed voice hello",
				),
			);
			assert.ok(
				acks.some(
					(a) =>
						a.params.request_id === "55555555-5555-4555-8555-555555555555" &&
						a.params.accepted === true,
				),
			);

			const displays = entries.filter(
				(e) => e.kind === "rpc" && e.url === "/hud/display",
			);
			assert.ok(
				displays.some((d) =>
					String(d.params.text).includes("Opened Notes for you."),
				),
			);

			// Verify backend received direct_submit, WAV voice_utterance, and direct_cancel (/v1/desktop/stop)
			assert.ok(
				backendHits.some(
					(h) => h.url === "/v1/desktop/sessions/sess-direct/messages",
				),
			);
			assert.ok(
				backendHits.some(
					(h) =>
						h.url === "/v1/desktop/voice/utterance" &&
						h.raw.includes("RIFF") &&
						h.raw.includes("WAVE"),
				),
			);
			assert.ok(backendHits.some((h) => h.url === "/v1/desktop/stop"));
		});
	} finally {
		if (manager) await manager.stop({ force: true });
		if (backendServer) await new Promise((ok) => backendServer.close(ok));
		cleanup();
	}
});
