#!/usr/bin/env node
/**
 * Unit + loopback integration tests for `src/shared/computer-use.ts` and
 * `src/main/computer-host.ts` (macOS staging + cdhash verification, untrusted
 * host.json refusal, private control-key isolation, shortcut conflict rules,
 * and V7/V13 direct HUD voice utterance relay).
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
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

async function loadShortcutGroupModule() {
	const cacheBase = join(REPO_ROOT, "node_modules", ".cache");
	mkdirSync(cacheBase, { recursive: true });
	const outDir = mkdtempSync(join(cacheBase, "lo-computer-shortcut-group-"));
	const outFile = join(outDir, "shortcut-group.mjs");
	const uiStub = join(outDir, "ui-stub.mjs");
	const useLocaleStub = join(outDir, "use-locale-stub.mjs");
	writeFileSync(
		uiStub,
		"export const Badge = () => null; export const Button = () => null; export const Input = () => null; export const Label = () => null; export const Switch = () => null;\n",
	);
	writeFileSync(useLocaleStub, 'export const useI18nLocale = () => "en";\n');

	await esbuild.build({
		stdin: {
			contents: [
				'export * from "./src/renderer/src/features/settings/components/computer-shortcut-group.tsx";',
				'export { setLocale, t } from "@shared/i18n";',
			].join("\n"),
			resolveDir: REPO_ROOT,
			loader: "ts",
		},
		outfile: outFile,
		bundle: true,
		format: "esm",
		platform: "node",
		jsx: "automatic",
		packages: "external",
		alias: {
			"@shared/components/ui": uiStub,
			"@shared/i18n/use-locale": useLocaleStub,
			"@shared": join(REPO_ROOT, "src/renderer/src/shared"),
		},
	});

	const mod = await import(pathToFileURL(outFile).href);
	return {
		mod,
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

/**
 * Poll `predicate` every `intervalMs` until it returns a truthy value or
 * `timeoutMs` elapses. Avoids fragile fixed sleeps on loaded CI runners.
 */
async function waitUntil(
	predicate,
	timeoutMs = 5_000,
	label = "condition",
	intervalMs = 20,
) {
	const deadline = Date.now() + timeoutMs;
	let lastError = null;
	while (true) {
		try {
			const value = await predicate();
			if (value) return value;
			lastError = null;
		} catch (error) {
			lastError = error;
		}
		if (Date.now() >= deadline) {
			const detail = lastError
				? ` (last error: ${lastError instanceof Error ? lastError.message : String(lastError)})`
				: "";
			throw new Error(
				`Timed out after ${timeoutMs} ms waiting for ${label}${detail}`,
			);
		}
		await new Promise((r) => setTimeout(r, intervalMs));
	}
}

/**
 * Bound a one-shot promise with a clear timeout error so a missed event can
 * never hang the test runner indefinitely.
 */
async function withTimeout(promise, timeoutMs = 5_000, label = "operation") {
	let timer = null;
	try {
		return await Promise.race([
			promise,
			new Promise((_, reject) => {
				timer = setTimeout(() => {
					reject(
						new Error(`Timed out after ${timeoutMs} ms waiting for ${label}`),
					);
				}, timeoutMs);
				timer.unref?.();
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

/**
 * Close a Node HTTP server without hanging on Node 22 HTTP/1.1 keep-alive
 * sockets left open by `fetch()` or SSE streams.
 */
async function closeServer(server) {
	if (!server) return;
	server.closeIdleConnections?.();
	server.closeAllConnections?.();
	await new Promise((ok) => server.close(ok));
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
		await closeServer(companionServer);
		await closeServer(backendServer);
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
      if (env.params?.request_id === "33333333-3333-4333-8333-333333333333") {
        pushEvent({
          kind: "voice_utterance",
          request_id: "44444444-4444-4444-8444-444444444444",
          binding_id: "sess-direct",
          audio_b64: Buffer.from([0, 0, 1, 0, 2, 0, 3, 0]).toString("base64"),
          sample_rate: 16000,
        });
      } else if (
        env.params?.request_id === "44444444-4444-4444-8444-444444444444"
      ) {
        pushEvent({
          kind: "direct_cancel",
          request_id: "55555555-5555-4555-8555-555555555555",
          binding_id: "sess-direct",
          reason: "user_escape",
        });
      }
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
        server.closeAllConnections?.();
        server.close(() => process.exit(0));
        setTimeout(() => process.exit(0), 100).unref();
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
					backendHits.push({ method: req.method, url: req.url, raw });
					if (
						req.method === "GET" &&
						req.url === "/v1/desktop/sessions/sess-direct"
					) {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								status: 200,
								message: "ok",
								result: {
									payload: {
										history: { entries: [] },
										frontend: { streaming: false },
									},
								},
							}),
						);
						return;
					}
					if (
						req.method === "GET" &&
						req.url?.startsWith("/v1/desktop/sessions/sess-direct/history")
					) {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								status: 200,
								message: "ok",
								result: {
									entries: [
										{
											id: "asst-voice-1",
											type: "message",
											payload: {
												id: "asst-voice-1",
												role: "assistant",
												content: [
													{
														type: "text",
														text: "Voice answer from assistant.",
													},
												],
											},
										},
									],
								},
							}),
						);
						return;
					}
					if (
						req.method === "GET" &&
						req.url === "/v1/desktop/sessions/sess-direct/events"
					) {
						res.writeHead(404, { "content-type": "application/json" });
						res.end(JSON.stringify({ detail: "no_sse_in_legacy_mock" }));
						return;
					}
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
					if (req.url === "/v1/desktop/sessions/sess-direct/interrupt") {
						res.end(
							JSON.stringify({
								status: 200,
								message: "ok",
								result: { status: "interrupted", receipt: "ok" },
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

			const cancelPlaybackCalls = [];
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
				onCancelPlayback: (sid) => cancelPlaybackCalls.push(sid),
				log: { info: () => {}, warn: () => {}, error: () => {} },
			});

			// U1: Fresh install MUST default to enabled=false (explicit opt-in).
			assert.equal(manager.getShortcutState().enabled, false);
			assert.equal(manager.getShortcutState().value, "");

			const started = await manager.start();
			assert.equal(started, true);

			// Wait for sequential /direct/events polls to submit direct_submit -> voice_utterance -> direct_cancel
			await waitUntil(
				() =>
					existsSync(logFile) &&
					readFileSync(logFile, "utf8").includes(
						"55555555-5555-4555-8555-555555555555",
					),
				5_000,
				"sequential direct_submit -> voice_utterance -> direct_cancel ack",
			);

			// U1: Fresh startup MUST NOT have called /shortcut/configure automatically!
			const preSaveEntries = readFileSync(logFile, "utf8")
				.trim()
				.split("\n")
				.map((l) => JSON.parse(l));
			assert.equal(
				preSaveEntries.some(
					(e) => e.kind === "rpc" && e.url === "/shortcut/configure",
				),
				false,
				"Fresh startup must NEVER call /shortcut/configure without explicit user opt-in",
			);

			// Verify M5 toggleVoice snake_case -> camelCase normalization
			const voice = await manager.toggleVoice({
				enabled: true,
				bindingId: "sess-direct",
			});
			assert.equal(voice.enabled, true);
			assert.equal(voice.sessionId, "sess-direct");

			// Verify M5 + U1 saveShortcut persists 0600 {enabled: true, value} & calls /shortcut/configure
			const saved = await manager.saveShortcut("alt+k");
			assert.equal(saved.enabled, true);
			assert.equal(saved.status, "registered");
			assert.equal(saved.value, "alt+k");
			const shortcutFile = join(runDir, "computer-shortcut.json");
			assert.equal(existsSync(shortcutFile), true);
			assert.equal(statSync(shortcutFile).mode & 0o777, 0o600);
			const savedJson = JSON.parse(readFileSync(shortcutFile, "utf8"));
			assert.equal(savedJson.enabled, true);
			assert.equal(savedJson.value, "alt+k");

			// Verify M5 rollback when OS rejects hotkey registration
			const taken = await manager.saveShortcut("ctrl+shift+f12");
			assert.equal(taken.status, "taken");
			assert.equal(manager.getShortcutState().enabled, true);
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
						a.params.request_id === "55555555-5555-4555-8555-555555555555" &&
						a.params.accepted === true,
				),
			);

			// U2: /hud/display MUST NEVER show the user's dictated voice transcript as the final answer!
			const displays = entries.filter(
				(e) => e.kind === "rpc" && e.url === "/hud/display",
			);
			assert.equal(
				displays.some((d) =>
					String(d.params.text).includes("transcribed voice hello"),
				),
				false,
				"Voice transcript must NEVER be displayed as the assistant's final answer",
			);

			// U2: onCancelPlayback hook invoked on direct_cancel
			assert.ok(cancelPlaybackCalls.length >= 1);

			// Verify backend received direct_cancel interrupt on bound session (not a list guess)
			assert.ok(
				backendHits.some(
					(h) => h.url === "/v1/desktop/sessions/sess-direct/interrupt",
				),
			);
		});
	} finally {
		if (manager) await manager.stop({ force: true });
		await closeServer(backendServer);
		cleanup();
	}
});

test("U2 + U3: SSE assistant answer streaming, immutable binding across A->B session reorder, concurrent cancel + playback abort, and fail-closed direct-local", async () => {
	const { host, cleanup } = await loadModules();
	let backendServer = null;
	let manager = null;
	let slowSseRes = null;
	try {
		await withTempDir(async (dir) => {
			const configDir = join(dir, "config");
			const runDir = join(configDir, "run", "computer-use");
			mkdirSync(runDir, { recursive: true });
			const logFile = join(dir, "u2-u3-events.ndjson");
			const controlFile = join(dir, "control-events.ndjson");
			writeFileSync(controlFile, "", "utf8");

			const fakeCompPath = join(dir, "fake-u2-u3-companion.mjs");
			writeFileSync(
				fakeCompPath,
				`#!${process.execPath}
import { appendFileSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

const configDir = process.env.LOCAL_OPERATOR_CONFIG_DIR;
const runDir = join(configDir, "run", "computer-use");
mkdirSync(runDir, { recursive: true });
const controlKey = process.env.LOCAL_OPERATOR_COMPUTER_CONTROL_KEY || "";
const instanceId = randomUUID();
const sessionKey = "c".repeat(64);
const logFile = ${JSON.stringify(logFile)};
const controlFile = ${JSON.stringify(controlFile)};
const log = (obj) => appendFileSync(logFile, JSON.stringify(obj) + "\\n");

let loadedLines = 0;
let nextSeq = 1;
const events = [];
const syncControlEvents = () => {
  const lines = readFileSync(controlFile, "utf8").split("\\n").filter(Boolean);
  while (loadedLines < lines.length) {
    events.push({ seq: nextSeq++, timestamp: Date.now() / 1000, ...JSON.parse(lines[loadedLines++]) });
  }
};

const server = createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const raw = Buffer.concat(chunks).toString("utf8");
    const env = raw ? JSON.parse(raw) : {};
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
        platform: process.platform, arch: process.arch, app_version: "0.76.14",
        capabilities: ["ax", "hud", "voice"],
        permissions: { accessibility: "granted", screen_recording: "granted", microphone: "granted", input: "granted" },
        frontmost_app_id: "com.example.app", displays: [], active_lease: null, listening: false, capture_tier: 0,
      });
      return;
    }
    if ((req.headers["x-local-operator-computer-control-key"] || "") !== controlKey) {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false }));
      return;
    }
    log({ kind: "rpc", url: req.url, params: env.params });
    if (req.url === "/direct/events") {
      syncControlEvents();
      const afterSeq = Number(env.params.after_seq || 0);
      okWrap({ events: events.filter((e) => e.seq > afterSeq), latest_seq: nextSeq - 1 });
      return;
    }
    if (req.url === "/direct/ack") { okWrap({ ok: true, request_id: env.params.request_id }); return; }
    if (req.url === "/hud/display") { okWrap({ displayed: true }); return; }
    okWrap({ ok: true });
  });
});

server.listen(0, "127.0.0.1", () => {
  writeFileSync(join(runDir, "host.json"), JSON.stringify({
    host: "computer", proto: 1, instance_id: instanceId, pid: process.pid,
    port: server.address().port, session_key: sessionKey,
    platform: process.platform, arch: process.arch, app_version: "0.76.14",
    bundle_id: "com.local-operator.computer", started_at: Date.now() / 1000,
    heartbeat_at: Date.now() / 1000, capabilities: ["ax", "hud", "voice"],
  }));
});
`,
				"utf8",
			);
			chmodSync(fakeCompPath, 0o755);

			const pushCompanionEvent = (ev) => {
				writeFileSync(
					controlFile,
					`${readFileSync(controlFile, "utf8")}${JSON.stringify(ev)}\n`,
					"utf8",
				);
			};

			// Mutable active session + session list that REORDERS A -> B mid-flight!
			let activeSessionId = "session-A";
			let sessionsOrder = ["session-A", "session-B"];
			let holdSlowTurnA = false;
			let slowSseOpened = false;
			const backendRequests = [];
			const playbackCancelledFor = [];

			backendServer = createServer((req, res) => {
				const chunks = [];
				req.on("data", (c) => chunks.push(c));
				req.on("end", () => {
					const raw = Buffer.concat(chunks).toString("utf8");
					backendRequests.push({ method: req.method, url: req.url, raw });

					if (
						req.method === "GET" &&
						req.url?.startsWith("/v1/desktop/sessions?")
					) {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								status: 200,
								result: { sessions: sessionsOrder.map((id) => ({ id })) },
							}),
						);
						return;
					}

					if (
						req.method === "GET" &&
						(req.url === "/v1/desktop/sessions/session-A" ||
							req.url === "/v1/desktop/sessions/session-B")
					) {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								status: 200,
								result: {
									payload: {
										history: { entries: [] },
										frontend: { streaming: false },
									},
								},
							}),
						);
						return;
					}

					if (
						req.method === "POST" &&
						req.url === "/v1/desktop/sessions/session-A/messages"
					) {
						// Real backend shape: MessageAdmission only (NO inline answer!).
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								status: 200,
								message: "ok",
								result: {
									status: "admitted",
									command_id: JSON.parse(raw).request_id,
									duplicate: false,
									detail: "",
								},
							}),
						);
						return;
					}

					if (
						req.method === "POST" &&
						req.url === "/v1/desktop/voice/utterance"
					) {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								status: 200,
								message: "ok",
								result: {
									text: "check my calendar for Friday",
									path: "stt",
									admission: { status: "admitted" },
								},
							}),
						);
						return;
					}

					if (
						req.method === "GET" &&
						req.url === "/v1/desktop/sessions/session-A/events"
					) {
						res.writeHead(200, {
							"content-type": "text/event-stream",
							"cache-control": "no-cache",
							connection: "keep-alive",
						});
						res.write(
							`data: ${JSON.stringify({
								type: "snapshot",
								payload: {
									history: { entries: [] },
									frontend: { streaming: true },
								},
							})}\n\n`,
						);
						if (holdSlowTurnA) {
							// Keep SSE stream open until direct_cancel aborts it!
							// Use `res.on("close")` (not `req.on("close")`): in Node 22,
							// `req` emits "close" as soon as the empty GET body ends while
							// the SSE response socket is still open.
							slowSseOpened = true;
							slowSseRes = res;
							res.on("close", () => {
								if (slowSseRes === res) slowSseRes = null;
							});
							return;
						}
						setTimeout(() => {
							if (res.writableEnded || res.destroyed) return;
							res.write(
								`data: ${JSON.stringify({
									type: "event",
									payload: {
										type: "message_end",
										message: {
											id: "asst-sse-1",
											role: "assistant",
											content: [
												{
													type: "text",
													text: "Your Friday calendar has a 10:00 AM sync with Alex.",
												},
											],
											tool_calls: [],
										},
									},
								})}\n\n`,
							);
							res.write(
								`data: ${JSON.stringify({
									type: "event",
									payload: { type: "turn_end" },
								})}\n\n`,
							);
							res.end();
						}, 40).unref?.();
						return;
					}

					if (
						req.method === "POST" &&
						req.url === "/v1/desktop/sessions/session-A/interrupt"
					) {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								status: 200,
								result: { status: "interrupted", receipt: "ok" },
							}),
						);
						return;
					}

					if (
						req.method === "POST" &&
						req.url === "/v1/desktop/sessions/session-B/interrupt"
					) {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								status: 200,
								result: { status: "interrupted", receipt: "wrong-session" },
							}),
						);
						return;
					}

					res.writeHead(404, { "content-type": "application/json" });
					res.end(JSON.stringify({ detail: "not_found" }));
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
				getActiveSessionId: () => activeSessionId,
				onCancelPlayback: (sid) => playbackCancelledFor.push(sid),
				log: { info: () => {}, warn: () => {}, error: () => {} },
			});

			assert.equal(await manager.start(), true);

			const readLogEntries = () => {
				if (!existsSync(logFile)) return [];
				return readFileSync(logFile, "utf8")
					.trim()
					.split("\n")
					.filter(Boolean)
					.map((l) => JSON.parse(l));
			};

			// 1. Typed direct_submit with placeholder binding_id "direct-binding-1" while active = session-A.
			//    Immediately flip activeSessionId & sessionsOrder to session-B -> immutable binding stays on A!
			pushCompanionEvent({
				kind: "direct_submit",
				request_id: "66666666-6666-4666-8666-666666666666",
				binding_id: "direct-binding-1",
				text: "What is on my Friday calendar?",
			});
			await manager.pollDirectEventsOnce();
			const displays1 = await waitUntil(
				() => {
					const found = readLogEntries().filter(
						(e) => e.kind === "rpc" && e.url === "/hud/display",
					);
					return found.length >= 1 ? found : null;
				},
				5_000,
				"U2+U3 typed submit /hud/display",
			);

			// Verify typed submit went to session-A and displayed ACTUAL assistant SSE answer (not user prompt).
			assert.equal(displays1.length, 1);
			assert.equal(displays1[0].params.binding_id, "direct-binding-1");
			assert.equal(
				displays1[0].params.text,
				"Your Friday calendar has a 10:00 AM sync with Alex.",
			);
			assert.equal(
				displays1[0].params.text.includes("What is on my Friday calendar?"),
				false,
			);

			// 2. Voice utterance on same binding -> partial_transcript in ACK, assistant reply in /hud/display!
			//    Reorder sessions A -> B AND switch activeSessionId to session-B BEFORE voice_utterance:
			//    because "direct-binding-1" is already immutably bound to session-A, voice MUST still target A!
			sessionsOrder = ["session-B", "session-A"];
			activeSessionId = "session-B";
			pushCompanionEvent({
				kind: "voice_utterance",
				request_id: "77777777-7777-4777-8777-777777777777",
				binding_id: "direct-binding-1",
				text: "check my calendar for Friday",
			});
			await manager.pollDirectEventsOnce();
			const { voiceAck, displays2 } = await waitUntil(
				() => {
					const entries = readLogEntries();
					const ack = entries.find(
						(e) =>
							e.kind === "rpc" &&
							e.url === "/direct/ack" &&
							e.params.request_id === "77777777-7777-4777-8777-777777777777",
					);
					const displays = entries.filter(
						(e) => e.kind === "rpc" && e.url === "/hud/display",
					);
					return ack && displays.length >= 2
						? { voiceAck: ack, displays2: displays }
						: null;
				},
				5_000,
				"U2+U3 voice_utterance ack and /hud/display",
			);
			assert.ok(voiceAck);
			assert.equal(voiceAck.params.accepted, true);
			assert.equal(
				voiceAck.params.partial_transcript,
				"check my calendar for Friday",
			);
			assert.equal(displays2.length, 2);
			assert.equal(
				displays2[1].params.text,
				"Your Friday calendar has a 10:00 AM sync with Alex.",
			);
			assert.equal(
				displays2[1].params.text.includes("check my calendar for Friday"),
				false,
				"Voice /hud/display MUST show assistant answer, NEVER dictated user transcript",
			);

			// 3. Wave 2 U2+U3 repro: start a slow turn on "direct-binding-1" (bound to session-A)
			//    while activeSessionId & sessionsOrder point to session-B, then send direct_cancel
			//    in the next poll tick while the slow turn is STILL in flight!
			holdSlowTurnA = true;
			pushCompanionEvent({
				kind: "direct_submit",
				request_id: "88888888-8888-4888-8888-888888888888",
				binding_id: "direct-binding-1",
				text: "Run a long audit",
			});
			await manager.pollDirectEventsOnce();
			await waitUntil(
				() => slowSseOpened,
				5_000,
				"U2+U3 slow turn SSE stream open",
			);

			pushCompanionEvent({
				kind: "direct_cancel",
				request_id: "99999999-9999-4999-8999-999999999999",
				binding_id: "direct-binding-1",
				reason: "user_escape",
			});
			await manager.pollDirectEventsOnce();
			await waitUntil(
				() =>
					backendRequests.some(
						(r) =>
							r.method === "POST" &&
							r.url === "/v1/desktop/sessions/session-A/interrupt",
					) && playbackCancelledFor.length >= 1,
				5_000,
				"U2+U3 direct_cancel interrupt on session-A and playback abort",
			);

			// Assert: interrupt went STRICTLY to session-A, NEVER session-B, and NEVER queried session list!
			assert.ok(
				backendRequests.some(
					(r) =>
						r.method === "POST" &&
						r.url === "/v1/desktop/sessions/session-A/interrupt",
				),
				"direct_cancel MUST interrupt immutably bound session-A",
			);
			assert.equal(
				backendRequests.some((r) => r.url?.includes("session-B")),
				false,
				"direct_submit / direct_cancel MUST NEVER leak to reordered session-B",
			);
			assert.equal(
				backendRequests.some((r) => r.url?.startsWith("/v1/desktop/sessions?")),
				false,
				"Must NEVER re-resolve binding from mutable /v1/desktop/sessions list",
			);
			assert.deepEqual(playbackCancelledFor, ["session-A"]);
			if (slowSseRes && !slowSseRes.writableEnded) slowSseRes.end();

			// 4. U3 fail-closed: placeholder "direct-local" when getActiveSessionId() returns null
			//    MUST fail closed with no_active_session and NEVER hit /sessions/direct-local/messages!
			activeSessionId = null;
			pushCompanionEvent({
				kind: "direct_submit",
				request_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
				binding_id: "direct-local",
				text: "Keep my draft safe",
			});
			await manager.pollDirectEventsOnce();
			const rejectedAck = await waitUntil(
				() =>
					readLogEntries().find(
						(e) =>
							e.kind === "rpc" &&
							e.url === "/direct/ack" &&
							e.params.request_id === "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
					),
				5_000,
				"U3 fail-closed direct-local rejected /direct/ack",
			);
			assert.ok(rejectedAck);
			assert.equal(rejectedAck.params.accepted, false);
			assert.equal(rejectedAck.params.error, "no_active_session");
			assert.equal(
				backendRequests.some((r) => r.url?.includes("direct-local")),
				false,
				"Placeholder 'direct-local' MUST NEVER be sent as a literal backend session_id",
			);
		});
	} finally {
		if (slowSseRes && !slowSseRes.writableEnded) {
			try {
				slowSseRes.end();
			} catch {}
		}
		if (manager) await manager.stop({ force: true });
		await closeServer(backendServer);
		cleanup();
	}
});

test("U4: durable OS-quit restart-intent.json triggers single-owner respawn consuming intent once with zero double-spawn", async () => {
	const { host, cleanup } = await loadModules();
	let manager = null;
	try {
		await withTempDir(async (dir) => {
			const configDir = join(dir, "config");
			const runDir = join(configDir, "run", "computer-use");
			mkdirSync(runDir, { recursive: true });
			const logFile = join(dir, "u4-boots.ndjson");

			const fakeCompPath = join(dir, "fake-u4-companion.mjs");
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
const instanceId = randomUUID();
const sessionKey = "d".repeat(64);
const logFile = ${JSON.stringify(logFile)};
appendFileSync(logFile, JSON.stringify({
  kind: "boot",
  instanceId,
  controlKey,
  argv: process.argv.slice(2),
}) + "\\n");

const server = createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const raw = Buffer.concat(chunks).toString("utf8");
    const env = raw ? JSON.parse(raw) : {};
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, ready: true, proto: 1, instance_id: instanceId, platform: process.platform, arch: process.arch, app_version: "0.76.14", capabilities: ["ax", "hud", "voice"] }));
      return;
    }
    if (req.url === "/status") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        proto: 1, instance_id: instanceId, request_id: env.request_id || "r", ok: true,
        result: {
          platform: process.platform, arch: process.arch, app_version: "0.76.14",
          capabilities: ["ax", "hud", "voice"],
          permissions: { accessibility: "granted", screen_recording: "granted", microphone: "granted", input: "granted" },
          frontmost_app_id: "com.example.app", displays: [], active_lease: null, listening: false, capture_tier: 0,
        },
      }));
      return;
    }
    if (req.url === "/direct/events") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ proto: 1, instance_id: instanceId, request_id: env.request_id || "r", ok: true, result: { events: [], latest_seq: 0 } }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ proto: 1, instance_id: instanceId, request_id: env.request_id || "r", ok: true, result: { ok: true } }));
  });
});

server.listen(0, "127.0.0.1", () => {
  writeFileSync(join(runDir, "host.json"), JSON.stringify({
    host: "computer", proto: 1, instance_id: instanceId, pid: process.pid,
    port: server.address().port, session_key: sessionKey,
    platform: process.platform, arch: process.arch, app_version: "0.76.14",
    bundle_id: "com.local-operator.computer", started_at: Date.now() / 1000,
    heartbeat_at: Date.now() / 1000, capabilities: ["ax", "hud", "voice"],
  }));

  // Simulate OS-triggered TCC quit on the first boot: atomically write 0600 restart-intent.json
  // and exit cleanly WITHOUT receiving /restart RPC!
  if (!process.argv.includes("--after-tcc-restart")) {
    setTimeout(() => {
      writeFileSync(
        join(runDir, "restart-intent.json"),
        JSON.stringify({
          reason: "after_tcc_restart",
          old_instance_id: instanceId,
          requested_at: Date.now() / 1000,
        }),
        { mode: 0o600 },
      );
      try { rmSync(join(runDir, "host.json"), { force: true }); } catch {}
      server.closeAllConnections?.();
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 100).unref();
    }, 150);
  }
});
`,
				"utf8",
			);
			chmodSync(fakeCompPath, 0o755);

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
				log: { info: () => {}, warn: () => {}, error: () => {} },
			});

			assert.equal(await manager.start(), true);
			const firstInstanceId = manager.getStatusSnapshot().instanceId;

			// Wait for simulated OS TCC quit + durable intent consumption + single respawn.
			await waitUntil(
				() => {
					const snap = manager.getStatusSnapshot();
					return Boolean(
						snap.instanceId &&
							snap.instanceId !== firstInstanceId &&
							snap.running,
					);
				},
				5_000,
				"U4 durable restart-intent single respawn",
			);
			// Give a brief grace period to prove zero double-spawn occurs.
			await new Promise((r) => setTimeout(r, 250));

			const boots = readFileSync(logFile, "utf8")
				.trim()
				.split("\n")
				.map((l) => JSON.parse(l));
			assert.equal(
				boots.length,
				2,
				"Must spawn EXACTLY ONE replacement companion (zero double-spawn)",
			);
			assert.equal(
				boots[0].controlKey,
				boots[1].controlKey,
				"Replacement must preserve private controlKey",
			);
			assert.equal(
				boots[1].argv.includes("--after-tcc-restart"),
				true,
				"Replacement must carry --after-tcc-restart",
			);
			assert.equal(
				existsSync(join(runDir, "restart-intent.json")),
				false,
				"restart-intent.json must be atomically consumed and removed",
			);
			assert.equal(manager.getStatusSnapshot().running, true);
			assert.equal(manager.getStatusSnapshot().instanceId, boots[1].instanceId);
		});
	} finally {
		if (manager) await manager.stop({ force: true });
		cleanup();
	}
});

test("R3-1 + R3-2: durable exclude_defaults text blocks, real SSE nested streaming flags, and raw delta spacing", async () => {
	const { host, cleanup } = await loadModules();
	let manager = null;
	let backendServer = null;
	let releaseStreamingDeltas = null;
	try {
		// Unit checks on extractTextFromContent for durable `exclude_defaults=True` blocks (no `type` field).
		assert.equal(
			host.extractTextFromContent([{ text: "Final reply" }]),
			"Final reply",
		);
		assert.equal(
			host.extractTextFromContent([
				{ attachment: "sha256-img", mime_type: "image/png" },
				{ text: "Durable text beside attachment" },
			]),
			"Durable text beside attachment",
		);
		assert.equal(
			host.extractTextFromContent([
				{ type: "text", text: "Live typed block" },
				{ type: "image", text: "must-ignore-non-text" },
			]),
			"Live typed block",
		);

		await withTempDir(async (dir) => {
			const configDir = join(dir, "config");
			const runDir = join(configDir, "run", "computer-use");
			mkdirSync(runDir, { recursive: true });
			const eventQueueFile = join(dir, "r3-events.json");
			const logFile = join(dir, "r3-log.ndjson");
			writeFileSync(eventQueueFile, "[]");
			let nextSeq = 1;
			const pushCompanionEvent = (ev) => {
				const queue = JSON.parse(readFileSync(eventQueueFile, "utf8"));
				queue.push({ seq: nextSeq++, timestamp: Date.now() / 1000, ...ev });
				writeFileSync(eventQueueFile, JSON.stringify(queue));
			};

			const fakeCompPath = join(dir, "fake-r3-companion.mjs");
			writeFileSync(
				fakeCompPath,
				`#!${process.execPath}
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

const configDir = process.env.LOCAL_OPERATOR_CONFIG_DIR;
const runDir = join(configDir, "run", "computer-use");
mkdirSync(runDir, { recursive: true });
const instanceId = "33333333-3333-4333-8333-333333333333";
const sessionKey = "e".repeat(64);
const eventQueueFile = ${JSON.stringify(eventQueueFile)};
const logFile = ${JSON.stringify(logFile)};

const server = createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const raw = Buffer.concat(chunks).toString("utf8");
    const env = raw ? JSON.parse(raw) : {};
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, ready: true, proto: 1, instance_id: instanceId, platform: process.platform, arch: process.arch, app_version: "0.76.14", capabilities: ["ax", "hud", "voice"] }));
      return;
    }
    if (req.url === "/status") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        proto: 1, instance_id: instanceId, request_id: env.request_id || "r", ok: true,
        result: {
          platform: process.platform, arch: process.arch, app_version: "0.76.14",
          capabilities: ["ax", "hud", "voice"],
          permissions: { accessibility: "granted", screen_recording: "granted", microphone: "granted", input: "granted" },
          frontmost_app_id: "com.example.app", displays: [], active_lease: null, listening: false, capture_tier: 0,
        },
      }));
      return;
    }
    if (req.url === "/direct/events") {
      const afterSeq = env.params?.after_seq ?? 0;
      const queue = JSON.parse(readFileSync(eventQueueFile, "utf8"));
      const pending = queue.filter((e) => e.seq > afterSeq);
      const latestSeq = queue.reduce((m, e) => Math.max(m, e.seq), 0);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ proto: 1, instance_id: instanceId, request_id: env.request_id || "r", ok: true, result: { events: pending, latest_seq: latestSeq } }));
      return;
    }
    appendFileSync(logFile, JSON.stringify({ url: req.url, params: env.params }) + "\\n");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ proto: 1, instance_id: instanceId, request_id: env.request_id || "r", ok: true, result: { ok: true } }));
  });
});

server.listen(0, "127.0.0.1", () => {
  writeFileSync(join(runDir, "host.json"), JSON.stringify({
    host: "computer", proto: 1, instance_id: instanceId, pid: process.pid,
    port: server.address().port, session_key: sessionKey,
    platform: process.platform, arch: process.arch, app_version: "0.76.14",
    bundle_id: "com.local-operator.computer", started_at: Date.now() / 1000,
    heartbeat_at: Date.now() / 1000, capabilities: ["ax", "hud", "voice"],
  }));
});
`,
				"utf8",
			);
			chmodSync(fakeCompPath, 0o755);

			let sseMode = "durable-snapshot";
			const sseSnapshotSent = () =>
				new Promise((resolveWait) => {
					releaseStreamingDeltas = resolveWait;
				});
			let onStreamingSnapshotSent = null;
			const waitForStreamingSnapshot = new Promise((resolveWait) => {
				onStreamingSnapshotSent = resolveWait;
			});

			backendServer = createServer((req, res) => {
				const chunks = [];
				req.on("data", (c) => chunks.push(c));
				req.on("end", () => {
					const raw = Buffer.concat(chunks).toString("utf8");
					if (
						req.method === "GET" &&
						req.url === "/v1/desktop/sessions/session-r3"
					) {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								status: 200,
								result: {
									id: "session-r3",
									entries: [
										{
											id: "asst-old",
											payload: {
												role: "assistant",
												content: [{ text: "Old baseline reply" }],
											},
										},
									],
								},
							}),
						);
						return;
					}
					if (
						req.method === "POST" &&
						req.url === "/v1/desktop/sessions/session-r3/messages"
					) {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								status: 200,
								result: {
									status: "admitted",
									command_id: JSON.parse(raw).request_id,
								},
							}),
						);
						return;
					}
					if (
						req.method === "GET" &&
						req.url?.startsWith("/v1/desktop/sessions/session-r3/history")
					) {
						res.writeHead(200, { "content-type": "application/json" });
						const entries =
							sseMode === "durable-history"
								? [
										{
											id: "asst-old",
											payload: {
												role: "assistant",
												content: [{ text: "Old baseline reply" }],
											},
										},
										{
											id: "asst-durable-hist",
											payload: {
												role: "assistant",
												content: [{ text: "Final reply" }],
											},
										},
									]
								: [
										{
											id: "asst-old",
											payload: {
												role: "assistant",
												content: [{ text: "Old baseline reply" }],
											},
										},
									];
						res.end(JSON.stringify({ status: 200, result: { entries } }));
						return;
					}
					if (
						req.method === "GET" &&
						req.url === "/v1/desktop/sessions/session-r3/events"
					) {
						if (sseMode === "durable-history") {
							res.writeHead(404, { "content-type": "application/json" });
							res.end(JSON.stringify({ detail: "no_sse" }));
							return;
						}
						res.writeHead(200, {
							"content-type": "text/event-stream",
							"cache-control": "no-cache",
							connection: "keep-alive",
						});
						if (sseMode === "durable-snapshot") {
							res.write(
								`data: ${JSON.stringify({
									type: "snapshot",
									payload: {
										history: {
											entries: [
												{
													id: "asst-old",
													payload: {
														role: "assistant",
														content: [{ text: "Old baseline reply" }],
													},
												},
												{
													id: "asst-durable-snap",
													payload: {
														role: "assistant",
														// Real exclude_defaults=True durable block: no `type` key!
														content: [{ text: "Final reply" }],
													},
												},
											],
										},
										frontend: { snapshot: { streaming: false } },
									},
								})}\n\n`,
							);
							res.end();
							return;
						}
						if (sseMode === "streaming-deltas") {
							// 1. Real backend schema: `frontend.snapshot.streaming: true` with an interim narration entry.
							//    Must NOT prematurely return "Checking now...".
							res.write(
								`data: ${JSON.stringify({
									type: "snapshot",
									payload: {
										history: {
											entries: [
												{
													id: "asst-interim-narration",
													payload: {
														role: "assistant",
														content: [{ text: "Checking now..." }],
													},
												},
											],
										},
										frontend: { snapshot: { streaming: true } },
									},
								})}\n\n`,
							);
							const waitForRelease = sseSnapshotSent();
							onStreamingSnapshotSent?.();
							void waitForRelease.then(() => {
								if (res.writableEnded || res.destroyed) return;
								res.write(
									`data: ${JSON.stringify({
										type: "event",
										payload: {
											type: "message_start",
											message: {
												id: "asst-stream-1",
												role: "assistant",
												content: [],
											},
										},
									})}\n\n`,
								);
								for (const chunk of ["Hello ", "world ", "from ", "SSE."]) {
									res.write(
										`data: ${JSON.stringify({
											type: "event",
											payload: {
												type: "message_update",
												message: {
													id: "asst-stream-1",
													role: "assistant",
													content: [],
												},
												delta: chunk,
											},
										})}\n\n`,
									);
								}
								// Real backend schema: `frontend.update` carries `payload.changes.streaming: false`.
								res.write(
									`data: ${JSON.stringify({
										type: "frontend.update",
										payload: {
											epoch: "epoch-1",
											sequence: 42,
											changes: { streaming: false },
										},
									})}\n\n`,
								);
								res.end();
							});
							return;
						}
					}
					res.writeHead(404, { "content-type": "application/json" });
					res.end(JSON.stringify({ detail: "not_found" }));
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
				getActiveSessionId: () => "session-r3",
				log: { info: () => {}, warn: () => {}, error: () => {} },
			});
			assert.equal(await manager.start(), true);

			const readDisplays = () => {
				if (!existsSync(logFile)) return [];
				return readFileSync(logFile, "utf8")
					.trim()
					.split("\n")
					.filter(Boolean)
					.map((l) => JSON.parse(l))
					.filter((e) => e.url === "/hud/display");
			};

			// Case 1 (R3-1 SSE snapshot): durable block `{ text: "Final reply" }` with no `type`.
			sseMode = "durable-snapshot";
			pushCompanionEvent({
				kind: "direct_submit",
				request_id: "11111111-1111-4111-8111-111111111101",
				binding_id: "direct-r3-1",
				text: "Check durable snapshot",
			});
			await manager.pollDirectEventsOnce();
			let displays = await waitUntil(
				() => {
					const found = readDisplays();
					return found.length >= 1 ? found : null;
				},
				5_000,
				"R3-1 durable SSE snapshot /hud/display",
			);
			assert.equal(displays.length, 1);
			assert.equal(displays[0].params.text, "Final reply");

			// Case 2 (R3-1 /history fallback): durable block `{ text: "Final reply" }` with no `type`.
			sseMode = "durable-history";
			pushCompanionEvent({
				kind: "direct_submit",
				request_id: "11111111-1111-4111-8111-111111111102",
				binding_id: "direct-r3-2",
				text: "Check durable history",
			});
			await manager.pollDirectEventsOnce();
			displays = await waitUntil(
				() => {
					const found = readDisplays();
					return found.length >= 2 ? found : null;
				},
				5_000,
				"R3-1 durable /history fallback /hud/display",
			);
			assert.equal(displays.length, 2);
			assert.equal(displays[1].params.text, "Final reply");

			// Case 3 (R3-2): `frontend.snapshot.streaming: true` holds off narration,
			// raw deltas preserve spaces, and `changes.streaming: false` resolves final text.
			sseMode = "streaming-deltas";
			pushCompanionEvent({
				kind: "direct_submit",
				request_id: "11111111-1111-4111-8111-111111111103",
				binding_id: "direct-r3-3",
				text: "Stream chunks with spaces",
			});
			await manager.pollDirectEventsOnce();
			await withTimeout(
				waitForStreamingSnapshot,
				5_000,
				"R3-2 streaming-deltas SSE snapshot",
			);
			await new Promise((r) => setTimeout(r, 60));
			assert.equal(
				readDisplays().length,
				2,
				"snapshot with frontend.snapshot.streaming=true MUST NOT prematurely display interim narration",
			);
			releaseStreamingDeltas();
			displays = await waitUntil(
				() => {
					const found = readDisplays();
					return found.length >= 3 ? found : null;
				},
				5_000,
				"R3-2 streaming-deltas final /hud/display",
			);
			assert.equal(displays.length, 3);
			assert.equal(
				displays[2].params.text,
				"Hello world from SSE.",
				"message_update chunks must preserve inter-word spaces and resolve on changes.streaming=false",
			);
		});
	} finally {
		if (releaseStreamingDeltas) releaseStreamingDeltas();
		if (manager) await manager.stop({ force: true });
		await closeServer(backendServer);
		cleanup();
	}
});

test("U2: direct_cancel during stalled initial session GET aborts in <50 ms, cancels playback immediately, and never POSTs /interrupt", async () => {
	const { host, cleanup } = await loadModules();
	let manager = null;
	let backendServer = null;
	const openStalledResponses = [];
	try {
		await withTempDir(async (dir) => {
			const configDir = join(dir, "config");
			const runDir = join(configDir, "run", "computer-use");
			mkdirSync(runDir, { recursive: true });
			const eventQueueFile = join(dir, "u2-events.json");
			writeFileSync(eventQueueFile, "[]");
			let nextSeq = 1;
			const pushCompanionEvent = (ev) => {
				const queue = JSON.parse(readFileSync(eventQueueFile, "utf8"));
				queue.push({ seq: nextSeq++, timestamp: Date.now() / 1000, ...ev });
				writeFileSync(eventQueueFile, JSON.stringify(queue));
			};

			const fakeCompPath = join(dir, "fake-u2-companion.mjs");
			writeFileSync(
				fakeCompPath,
				`#!${process.execPath}
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

const configDir = process.env.LOCAL_OPERATOR_CONFIG_DIR;
const runDir = join(configDir, "run", "computer-use");
mkdirSync(runDir, { recursive: true });
const instanceId = "44444444-4444-4444-8444-444444444444";
const sessionKey = "f".repeat(64);
const eventQueueFile = ${JSON.stringify(eventQueueFile)};

const server = createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const raw = Buffer.concat(chunks).toString("utf8");
    const env = raw ? JSON.parse(raw) : {};
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, ready: true, proto: 1, instance_id: instanceId, platform: process.platform, arch: process.arch, app_version: "0.76.14", capabilities: ["ax", "hud", "voice"] }));
      return;
    }
    if (req.url === "/status") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        proto: 1, instance_id: instanceId, request_id: env.request_id || "r", ok: true,
        result: {
          platform: process.platform, arch: process.arch, app_version: "0.76.14",
          capabilities: ["ax", "hud", "voice"],
          permissions: { accessibility: "granted", screen_recording: "granted", microphone: "granted", input: "granted" },
          frontmost_app_id: "com.example.app", displays: [], active_lease: null, listening: false, capture_tier: 0,
        },
      }));
      return;
    }
    if (req.url === "/direct/events") {
      const afterSeq = env.params?.after_seq ?? 0;
      const queue = JSON.parse(readFileSync(eventQueueFile, "utf8"));
      const pending = queue.filter((e) => e.seq > afterSeq);
      const latestSeq = queue.reduce((m, e) => Math.max(m, e.seq), 0);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ proto: 1, instance_id: instanceId, request_id: env.request_id || "r", ok: true, result: { events: pending, latest_seq: latestSeq } }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ proto: 1, instance_id: instanceId, request_id: env.request_id || "r", ok: true, result: { ok: true } }));
  });
});

server.listen(0, "127.0.0.1", () => {
  writeFileSync(join(runDir, "host.json"), JSON.stringify({
    host: "computer", proto: 1, instance_id: instanceId, pid: process.pid,
    port: server.address().port, session_key: sessionKey,
    platform: process.platform, arch: process.arch, app_version: "0.76.14",
    bundle_id: "com.local-operator.computer", started_at: Date.now() / 1000,
    heartbeat_at: Date.now() / 1000, capabilities: ["ax", "hud", "voice"],
  }));
});
`,
				"utf8",
			);
			chmodSync(fakeCompPath, 0o755);

			const seenRequests = [];
			let resolveStalledHit = null;
			const stalledGetHit = new Promise((r) => {
				resolveStalledHit = r;
			});
			let stalledGetAbortedAt = null;
			let playbackCancelAt = null;

			backendServer = createServer((req, res) => {
				seenRequests.push({ method: req.method, url: req.url });
				if (
					req.method === "GET" &&
					req.url === "/v1/desktop/sessions/session-stalled"
				) {
					openStalledResponses.push(res);
					req.on("close", () => {
						if (stalledGetAbortedAt === null) {
							stalledGetAbortedAt = performance.now();
						}
					});
					resolveStalledHit?.();
					// Intentionally stall beyond the 5s verification timeout.
					return;
				}
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ status: 200, result: { ok: true } }));
			});
			await new Promise((ok) => backendServer.listen(0, "127.0.0.1", ok));
			const backendPort = backendServer.address().port;

			let fetchSignalAbortedAt = null;
			const spyFetch = (input, init) => {
				const urlStr = typeof input === "string" ? input : String(input);
				if (
					urlStr.endsWith("/v1/desktop/sessions/session-stalled") &&
					init?.signal
				) {
					init.signal.addEventListener(
						"abort",
						() => {
							fetchSignalAbortedAt = performance.now();
						},
						{ once: true },
					);
				}
				return fetch(input, init);
			};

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
				getActiveSessionId: () => "session-stalled",
				onCancelPlayback: () => {
					playbackCancelAt = performance.now();
				},
				fetchImpl: spyFetch,
				log: { info: () => {}, warn: () => {}, error: () => {} },
			});
			assert.equal(await manager.start(), true);

			// 1. Launch a direct_submit that stalls inside initial session verification GET.
			pushCompanionEvent({
				kind: "direct_submit",
				request_id: "22222222-2222-4222-8222-222222222201",
				binding_id: "direct-stalled-binding",
				text: "Will be cancelled before submit",
			});
			await manager.pollDirectEventsOnce();
			await withTimeout(stalledGetHit, 5_000, "U2 stalled initial session GET");

			// 2. Emit direct_cancel while initial GET is stalled and measure exact latency.
			// Guard against a concurrent background poll tick causing pollDirectEventsOnce()
			// to return early on its re-entrancy lock before dispatching direct_cancel.
			pushCompanionEvent({
				kind: "direct_cancel",
				request_id: "22222222-2222-4222-8222-222222222202",
				binding_id: "direct-stalled-binding",
				reason: "user_escape",
			});
			let cancelStart = performance.now();
			const cancelDispatched = await manager.pollDirectEventsOnce();
			if (!cancelDispatched && playbackCancelAt === null) {
				await waitUntil(
					async () => {
						if (playbackCancelAt !== null) return true;
						cancelStart = performance.now();
						return await manager.pollDirectEventsOnce();
					},
					5_000,
					"U2 direct_cancel poll dispatch",
				);
			}
			const cancelElapsedMs = performance.now() - cancelStart;

			assert.notEqual(
				playbackCancelAt,
				null,
				"onCancelPlayback MUST be invoked synchronously on direct_cancel",
			);
			assert.notEqual(
				fetchSignalAbortedAt,
				null,
				"Initial session GET AbortSignal MUST abort immediately on direct_cancel",
			);
			const playbackLatencyMs = playbackCancelAt - cancelStart;
			const abortLatencyMs = fetchSignalAbortedAt - cancelStart;
			assert.ok(
				cancelElapsedMs < 50,
				`direct_cancel must finish in <50 ms (got ${cancelElapsedMs.toFixed(1)} ms)`,
			);
			assert.ok(
				playbackLatencyMs < 50,
				`onCancelPlayback must fire in <50 ms (got ${playbackLatencyMs.toFixed(1)} ms)`,
			);
			assert.ok(
				abortLatencyMs < 50,
				`stalled session GET must abort in <50 ms (got ${abortLatencyMs.toFixed(1)} ms)`,
			);
			assert.equal(
				seenRequests.some((r) => r.url?.includes("/interrupt")),
				false,
				"Must NOT POST /interrupt when cancelled before turn submission",
			);
			assert.equal(
				seenRequests.some((r) => r.url?.includes("/messages")),
				false,
				"Must NOT POST /messages after pre-submission cancel",
			);
		});
	} finally {
		for (const res of openStalledResponses) {
			try {
				res.end();
			} catch {}
		}
		if (manager) await manager.stop({ force: true });
		await closeServer(backendServer);
		cleanup();
	}
});

test("U1 + R3-4: physical Ctrl vs Cmd preservation on macOS, dirty draft isolation, and localized rejections", async () => {
	const [{ shared, cleanup: cleanupShared }, { mod, cleanup: cleanupGroup }] =
		await Promise.all([loadModules(), loadShortcutGroupModule()]);
	try {
		// 1. Platform translation from rendererPlatform() ("mac"|"win"|"linux") to Node platform.
		assert.equal(mod.toComputerPlatform("mac"), "darwin");
		assert.equal(mod.toComputerPlatform("win"), "win32");
		assert.equal(mod.toComputerPlatform("linux"), "linux");

		// 2. Physical Ctrl vs Cmd preservation (NO primary -> meta collapse on macOS!).
		const ctrlSpace = mod.captureComputerShortcutFromEvent({
			key: " ",
			code: "Space",
			ctrlKey: true,
			altKey: false,
			shiftKey: false,
			metaKey: false,
		});
		assert.equal(ctrlSpace, "ctrl+space");
		const ctrlSpaceVerdict = shared.validateComputerShortcut(ctrlSpace, {
			platform: "darwin",
		});
		assert.equal(
			ctrlSpaceVerdict.ok,
			true,
			"⌃Space MUST be valid on macOS (not collapsed to Spotlight ⌘Space)",
		);
		assert.equal(ctrlSpaceVerdict.display, "⌃Space");

		const ctrlK = mod.captureComputerShortcutFromEvent({
			key: "k",
			code: "KeyK",
			ctrlKey: true,
			altKey: false,
			shiftKey: false,
			metaKey: false,
		});
		assert.equal(ctrlK, "ctrl+k");
		assert.equal(
			shared.formatComputerShortcutDisplay(ctrlK, "darwin"),
			"⌃K",
			"⌃K MUST stay ⌃K, never ⌘K",
		);

		const cmdK = mod.captureComputerShortcutFromEvent({
			key: "k",
			code: "KeyK",
			ctrlKey: false,
			altKey: false,
			shiftKey: false,
			metaKey: true,
		});
		assert.equal(cmdK, "meta+k");
		assert.equal(shared.formatComputerShortcutDisplay(cmdK, "darwin"), "⌘K");

		// macOS Option+Space produces non-breaking space (\u00a0) with code "Space".
		const optSpace = mod.captureComputerShortcutFromEvent({
			key: "\u00a0",
			code: "Space",
			ctrlKey: false,
			altKey: true,
			shiftKey: false,
			metaKey: false,
		});
		assert.equal(optSpace, "alt+space");

		// Function key capture.
		assert.equal(
			mod.captureComputerShortcutFromEvent({
				key: "F8",
				code: "F8",
				ctrlKey: false,
				altKey: false,
				shiftKey: false,
				metaKey: false,
			}),
			"f8",
		);

		// 3. Dirty draft isolation against 15s onStatusChanged health refreshes.
		const initialRemote = {
			enabled: false,
			value: "",
			display: "",
			status: "unavailable",
			deliveryVerified: false,
		};
		const healthRefresh = {
			enabled: false,
			value: "",
			display: "",
			status: "unavailable",
			deliveryVerified: true,
		};
		const dirtyMerged = mod.mergeRemoteComputerShortcutState(
			{
				state: initialRemote,
				optInEnabled: true,
				draftChord: "ctrl+k",
			},
			healthRefresh,
			true,
		);
		assert.equal(dirtyMerged.optInEnabled, true);
		assert.equal(dirtyMerged.draftChord, "ctrl+k");
		assert.equal(
			dirtyMerged.state.deliveryVerified,
			true,
			"Remote registration/delivery metadata still updates while dirty",
		);

		const cleanMerged = mod.mergeRemoteComputerShortcutState(
			{
				state: initialRemote,
				optInEnabled: true,
				draftChord: "ctrl+k",
			},
			{
				enabled: true,
				value: "ctrl+space",
				display: "⌃Space",
				status: "registered",
				deliveryVerified: true,
			},
			false,
		);
		assert.equal(cleanMerged.optInEnabled, true);
		assert.equal(cleanMerged.draftChord, "ctrl+space");

		// 4. Localized validation rejections (zero raw English verdict.reason strings).
		assert.equal(
			mod.classifyComputerShortcutRejection("taken", "alt+c", "darwin"),
			"taken",
		);
		assert.equal(
			mod.classifyComputerShortcutRejection("invalid", "space", "darwin"),
			"needs_modifier",
		);
		assert.equal(
			mod.classifyComputerShortcutRejection("invalid", "meta+space", "darwin"),
			"reserved",
		);
		assert.equal(
			mod.classifyComputerShortcutRejection("invalid", "ctrl+/", "darwin"),
			"unbindable",
		);
		assert.equal(
			mod.classifyComputerShortcutRejection("unavailable", "", "darwin"),
			"unavailable",
		);

		try {
			await mod.setLocale("en");
			const enTaken = mod.localizedComputerShortcutRejection(
				"taken",
				"alt+c",
				"⌥C",
				"darwin",
			);
			const enNeedsMod = mod.localizedComputerShortcutRejection(
				"invalid",
				"space",
				"",
				"darwin",
			);
			const enReserved = mod.localizedComputerShortcutRejection(
				"invalid",
				"meta+space",
				"⌘Space",
				"darwin",
			);
			const enUnbindable = mod.localizedComputerShortcutRejection(
				"invalid",
				"ctrl+/",
				"",
				"darwin",
			);
			const enUnavailable = mod.localizedComputerShortcutRejection(
				"unavailable",
				"",
				"",
				"darwin",
			);
			assert.ok(enTaken && !enTaken.includes("Mini View"));
			assert.ok(enReserved && !enReserved.includes("Spotlight"));

			await mod.setLocale("fr");
			const frTaken = mod.localizedComputerShortcutRejection(
				"taken",
				"alt+c",
				"⌥C",
				"darwin",
			);
			const frNeedsMod = mod.localizedComputerShortcutRejection(
				"invalid",
				"space",
				"",
				"darwin",
			);
			const frReserved = mod.localizedComputerShortcutRejection(
				"invalid",
				"meta+space",
				"⌘Space",
				"darwin",
			);
			const frUnbindable = mod.localizedComputerShortcutRejection(
				"invalid",
				"ctrl+/",
				"",
				"darwin",
			);
			const frUnavailable = mod.localizedComputerShortcutRejection(
				"unavailable",
				"",
				"",
				"darwin",
			);
			assert.notEqual(frTaken, enTaken);
			assert.notEqual(frNeedsMod, enNeedsMod);
			assert.notEqual(frReserved, enReserved);
			assert.notEqual(frUnbindable, enUnbindable);
			assert.notEqual(frUnavailable, enUnavailable);
		} finally {
			await mod.setLocale("en");
		}
	} finally {
		cleanupShared();
		cleanupGroup();
	}
});

test("macOS .app launches via /usr/bin/open -g -n -a with 0600 --control-key-file, tracks real ownedPid, recovers restart-intent, and keeps standalone scripts on direct spawn", async () => {
	const { host, cleanup } = await loadModules();
	let macManager = null;
	let standaloneManager = null;
	const launchedRealChildren = [];
	try {
		await withTempDir(async (dir) => {
			const configDir = join(dir, "config");
			const runDir = join(configDir, "run", "computer-use");
			mkdirSync(runDir, { recursive: true });
			const homeDir = join(dir, "home");
			const logFile = join(dir, "macos-ls-events.ndjson");
			const triggerQuitFile = join(dir, "trigger-tcc-quit");

			// Packaged outer Electron .app carrying bundled Local Operator Computer.app
			const outerApp = join(dir, "Local Operator.app");
			const resourcesPath = join(outerApp, "Contents", "Resources");
			mkdirSync(resourcesPath, { recursive: true });
			const bundledCompanionApp = join(
				outerApp,
				"Contents",
				"Helpers",
				"Local Operator Computer.app",
			);
			const bundledExecDir = join(bundledCompanionApp, "Contents", "MacOS");
			mkdirSync(bundledExecDir, { recursive: true });
			const bundledExec = join(bundledExecDir, "LocalOperatorComputer");
			writeFileSync(
				bundledExec,
				`#!${process.execPath}
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

const argv = process.argv.slice(2);
const flagValue = (name) => {
  const idx = argv.indexOf(name);
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : null;
};
const configDir = flagValue("--config-dir") || process.env.LOCAL_OPERATOR_CONFIG_DIR;
const runDir = join(configDir, "run", "computer-use");
mkdirSync(runDir, { recursive: true });

const tokenFile = flagValue("--control-key-file");
let controlKey = "";
if (tokenFile && existsSync(tokenFile)) {
  controlKey = readFileSync(tokenFile, "utf8").trim();
  rmSync(tokenFile, { force: true });
} else {
  controlKey = process.env.LOCAL_OPERATOR_COMPUTER_CONTROL_KEY || "";
}

const instanceId = randomUUID();
const sessionKey = "9".repeat(64);
const logFile = ${JSON.stringify(logFile)};
const triggerQuitFile = ${JSON.stringify(triggerQuitFile)};
const log = (obj) => appendFileSync(logFile, JSON.stringify(obj) + "\\n");

log({
  kind: "boot",
  pid: process.pid,
  instanceId,
  controlKey,
  managedFlag: argv.includes("--managed"),
  managedEnv: process.env.LOCAL_OPERATOR_COMPUTER_MANAGED || "",
  envHadControlKey: Boolean(process.env.LOCAL_OPERATOR_COMPUTER_CONTROL_KEY),
  argv,
});

const server = createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const raw = Buffer.concat(chunks).toString("utf8");
    const env = raw ? JSON.parse(raw) : {};
    const okWrap = (result) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ proto: 1, instance_id: instanceId, request_id: env.request_id || "r", ok: true, result }));
    };
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, ready: true, proto: 1, instance_id: instanceId, platform: "darwin", arch: process.arch, app_version: "0.76.14", capabilities: ["ax", "hud", "voice"] }));
      return;
    }
    if (req.url === "/status") {
      okWrap({
        platform: "darwin", arch: process.arch, app_version: "0.76.14",
        capabilities: ["ax", "hud", "voice"],
        permissions: { accessibility: "granted", screen_recording: "granted", microphone: "granted", input: "granted" },
        frontmost_app_id: "com.example.app", displays: [], active_lease: null, listening: false, capture_tier: 0,
      });
      return;
    }
    if ((req.headers["x-local-operator-computer-control-key"] || "") !== controlKey) {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ proto: 1, instance_id: instanceId, request_id: env.request_id || "r", ok: false, error: { code: "source_forbidden", message: "forbidden", retryable: false } }));
      return;
    }
    if (req.url === "/direct/events") {
      okWrap({ events: [], latest_seq: 0 });
      return;
    }
    if (req.url === "/voice/toggle") {
      okWrap({ enabled: Boolean(env.params?.enabled), session_id: env.params?.binding_id || "hud-ls" });
      return;
    }
    okWrap({ ok: true });
  });
});

process.on("SIGTERM", () => {
  log({ kind: "sigterm", pid: process.pid, instanceId });
  try { rmSync(join(runDir, "host.json"), { force: true }); } catch {}
  server.closeAllConnections?.();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 100).unref();
});

server.listen(0, "127.0.0.1", () => {
  writeFileSync(join(runDir, "host.json"), JSON.stringify({
    host: "computer", proto: 1, instance_id: instanceId, pid: process.pid,
    port: server.address().port, session_key: sessionKey,
    platform: "darwin", arch: process.arch, app_version: "0.76.14",
    bundle_id: "com.local-operator.computer", started_at: Date.now() / 1000,
    heartbeat_at: Date.now() / 1000, capabilities: ["ax", "hud", "voice"],
  }));

  // On first boot, watch for the simulated OS TCC quit trigger file.
  if (!argv.includes("--after-tcc-restart")) {
    const quitPoll = setInterval(() => {
      if (!existsSync(triggerQuitFile)) return;
      clearInterval(quitPoll);
      writeFileSync(
        join(runDir, "restart-intent.json"),
        JSON.stringify({
          reason: "after_tcc_restart",
          old_instance_id: instanceId,
          requested_at: Date.now() / 1000,
        }),
        { mode: 0o600 },
      );
      try { rmSync(join(runDir, "host.json"), { force: true }); } catch {}
      server.closeAllConnections?.();
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 100).unref();
    }, 30);
    quitPoll.unref();
  }
});
`,
				"utf8",
			);
			chmodSync(bundledExec, 0o755);

			const stubCodesign = (cmd, args) => {
				if (cmd === "/usr/bin/codesign" && args.includes("--verify")) {
					return { status: 0, stdout: "", stderr: "" };
				}
				if (cmd === "/usr/bin/codesign" && args.includes("-dvv")) {
					return {
						status: 0,
						stdout: "",
						stderr: "CDHash=fedcba9876543210fedcba9876543210fedcba98\n",
					};
				}
				return { status: 0, stdout: "", stderr: "" };
			};

			const spawnCalls = [];
			const observedTokens = [];
			const spySpawn = (command, args, opts) => {
				spawnCalls.push({ command, args: [...args], opts });
				if (command === "/usr/bin/open") {
					const appIdx = args.indexOf("-a");
					const bundlePath = appIdx >= 0 ? args[appIdx + 1] : "";
					const argsIdx = args.indexOf("--args");
					const appArgs = argsIdx >= 0 ? args.slice(argsIdx + 1) : [];
					const tokenIdx = appArgs.indexOf("--control-key-file");
					const tokenPath = tokenIdx >= 0 ? appArgs[tokenIdx + 1] : "";
					assert.ok(
						tokenPath,
						"macOS .app launch must pass --control-key-file",
					);
					assert.equal(
						existsSync(tokenPath),
						true,
						"one-shot control token file must exist before /usr/bin/open runs",
					);
					const mode = statSync(tokenPath).mode & 0o777;
					const token = readFileSync(tokenPath, "utf8").trim();
					observedTokens.push({ tokenPath, mode, token });

					// Propagate ONLY explicit `--env` pairs to mimic LaunchServices isolation
					// (never inheriting parent LOCAL_OPERATOR_COMPUTER_CONTROL_KEY!).
					const lsEnv = { PATH: process.env.PATH };
					for (let i = 0; i < args.length; i += 1) {
						if (args[i] === "--env" && i + 1 < args.length) {
							const kv = args[i + 1];
							const eq = kv.indexOf("=");
							if (eq > 0) {
								lsEnv[kv.slice(0, eq)] = kv.slice(eq + 1);
							}
						}
					}
					const realExec = join(
						bundlePath,
						"Contents",
						"MacOS",
						"LocalOperatorComputer",
					);
					const realChild = spawn(process.execPath, [realExec, ...appArgs], {
						env: lsEnv,
						stdio: ["ignore", "ignore", "ignore"],
					});
					launchedRealChildren.push(realChild);

					// Return a short-lived process that exits 0 immediately, exactly like `/usr/bin/open`.
					return spawn(process.execPath, ["-e", "process.exit(0)"], {
						stdio: ["ignore", "pipe", "pipe"],
					});
				}
				return spawn(command, args, opts);
			};

			macManager = new host.ComputerHostManager({
				isPackaged: true,
				platform: "darwin",
				arch: process.arch,
				resourcesPath,
				appVersion: "0.76.14",
				home: homeDir,
				env: { LOCAL_OPERATOR_CONFIG_DIR: configDir },
				execRunner: stubCodesign,
				spawnImpl: spySpawn,
				log: { info: () => {}, warn: () => {}, error: () => {} },
			});

			const started = await macManager.start();
			assert.equal(started, true);
			assert.equal(spawnCalls.length, 1);

			const stagedAppPath = host.macosStagedAppPath(homeDir);
			assert.equal(spawnCalls[0].command, "/usr/bin/open");
			assert.deepEqual(spawnCalls[0].args.slice(0, 4), [
				"-g",
				"-n",
				"-a",
				stagedAppPath,
			]);
			assert.equal(
				spawnCalls[0].args.includes("LOCAL_OPERATOR_COMPUTER_MANAGED=1"),
				true,
			);
			assert.equal(spawnCalls[0].args.includes("--args"), true);
			assert.equal(spawnCalls[0].args.includes("--config-dir"), true);
			assert.equal(spawnCalls[0].args.includes("--control-key-file"), true);
			assert.equal(spawnCalls[0].args.includes("--managed"), true);

			// Token file MUST be 0600, contain a 64-hex controlKey, NEVER appear in argv, and be consumed.
			assert.equal(observedTokens.length, 1);
			assert.equal(observedTokens[0].mode, 0o600);
			assert.match(observedTokens[0].token, /^[0-9a-f]{64}$/);
			assert.equal(
				spawnCalls[0].args.join(" ").includes(observedTokens[0].token),
				false,
				"private controlKey MUST NEVER appear anywhere in /usr/bin/open argv",
			);
			assert.equal(
				existsSync(observedTokens[0].tokenPath),
				false,
				"one-shot control token file must be unlinked after consumption",
			);

			// Authenticated direct_ui RPC must succeed using the controlKey delivered via 0600 file!
			const voiceRes = await macManager.toggleVoice({
				enabled: true,
				bindingId: "hud-ls",
			});
			assert.equal(voiceRes.enabled, true);
			assert.equal(voiceRes.sessionId, "hud-ls");

			const firstInstanceId = macManager.getStatusSnapshot().instanceId;
			assert.ok(firstInstanceId);

			// Simulate macOS TCC quit: trigger restart-intent.json + exit on real ownedPid.
			// Health/PID monitor MUST detect dead ownedPid and respawn ONCE via /usr/bin/open!
			writeFileSync(triggerQuitFile, "quit", "utf8");
			await waitUntil(
				() => {
					const snap = macManager.getStatusSnapshot();
					return Boolean(
						snap.instanceId &&
							snap.instanceId !== firstInstanceId &&
							snap.running,
					);
				},
				5_000,
				"macOS LaunchServices TCC restart-intent respawn",
			);
			assert.equal(macManager.getStatusSnapshot().running, true);
			assert.notEqual(
				macManager.getStatusSnapshot().instanceId,
				firstInstanceId,
			);
			assert.equal(spawnCalls.length, 2);
			assert.equal(spawnCalls[1].command, "/usr/bin/open");
			assert.equal(spawnCalls[1].args.includes("--after-tcc-restart"), true);
			assert.equal(observedTokens.length, 2);
			assert.equal(observedTokens[1].mode, 0o600);
			assert.equal(
				observedTokens[1].token,
				observedTokens[0].token,
				"Respawned macOS companion must preserve private controlKey via fresh 0600 file",
			);
			assert.equal(
				spawnCalls[1].args.join(" ").includes(observedTokens[1].token),
				false,
				"Respawn argv MUST NEVER leak private controlKey",
			);

			const bootsBeforeStop = readFileSync(logFile, "utf8")
				.trim()
				.split("\n")
				.map((l) => JSON.parse(l))
				.filter((e) => e.kind === "boot");
			assert.equal(bootsBeforeStop.length, 2);
			assert.equal(bootsBeforeStop[0].envHadControlKey, false);
			assert.equal(bootsBeforeStop[0].managedFlag, true);
			assert.equal(bootsBeforeStop[0].managedEnv, "1");
			assert.equal(
				bootsBeforeStop[1].controlKey,
				bootsBeforeStop[0].controlKey,
			);
			const secondPid = bootsBeforeStop[1].pid;

			// Clean stop({ force: true }) MUST SIGTERM the real ownedPid and wait for exit.
			await macManager.stop({ force: true });
			let aliveAfterStop = true;
			try {
				process.kill(secondPid, 0);
			} catch (err) {
				aliveAfterStop = err?.code !== "ESRCH";
			}
			assert.equal(
				aliveAfterStop,
				false,
				"stop({ force: true }) must terminate the real LaunchServices-launched ownedPid",
			);
			const entriesAfterStop = readFileSync(logFile, "utf8")
				.trim()
				.split("\n")
				.map((l) => JSON.parse(l));
			assert.equal(
				entriesAfterStop.some(
					(e) => e.kind === "sigterm" && e.pid === secondPid,
				),
				true,
				"stop() must deliver SIGTERM to the real ownedPid",
			);

			// Standalone mock script (non-.app path) even on platform="darwin" MUST still spawn directly!
			const standaloneConfigDir = join(dir, "standalone-config");
			mkdirSync(join(standaloneConfigDir, "run", "computer-use"), {
				recursive: true,
			});
			const standaloneScript = join(dir, "fake-standalone-darwin.mjs");
			writeFileSync(
				standaloneScript,
				`#!${process.execPath}
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
const runDir = join(process.env.LOCAL_OPERATOR_CONFIG_DIR, "run", "computer-use");
mkdirSync(runDir, { recursive: true });
const instanceId = "55555555-5555-4555-8555-555555555555";
const server = createServer((req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  if (req.url === "/health") {
    res.end(JSON.stringify({ ok: true, ready: true, proto: 1, instance_id: instanceId, platform: "darwin", arch: process.arch, app_version: "0.76.14", capabilities: ["ax"] }));
    return;
  }
  if (req.url === "/status") {
    res.end(JSON.stringify({ proto: 1, instance_id: instanceId, request_id: "r", ok: true, result: { platform: "darwin", arch: process.arch, app_version: "0.76.14", capabilities: ["ax"], permissions: { accessibility: "granted", screen_recording: "granted", microphone: "granted", input: "granted" }, frontmost_app_id: "com.example.app", displays: [], active_lease: null, listening: false, capture_tier: 0 } }));
    return;
  }
  res.end(JSON.stringify({ proto: 1, instance_id: instanceId, request_id: "r", ok: true, result: { events: [], latest_seq: 0 } }));
});
server.listen(0, "127.0.0.1", () => {
  writeFileSync(join(runDir, "host.json"), JSON.stringify({
    host: "computer", proto: 1, instance_id: instanceId, pid: process.pid,
    port: server.address().port, session_key: "8".repeat(64),
    platform: "darwin", arch: process.arch, app_version: "0.76.14",
    bundle_id: "com.local-operator.computer", started_at: Date.now() / 1000,
    heartbeat_at: Date.now() / 1000, capabilities: ["ax"],
  }));
});
`,
				"utf8",
			);
			chmodSync(standaloneScript, 0o755);

			const standaloneSpawns = [];
			standaloneManager = new host.ComputerHostManager({
				isPackaged: false,
				platform: "darwin",
				arch: process.arch,
				appRoot: REPO_ROOT,
				resourcesPath,
				appVersion: "0.76.14",
				home: homeDir,
				env: {
					LOCAL_OPERATOR_CONFIG_DIR: standaloneConfigDir,
					LOCAL_OPERATOR_COMPUTER_BIN: standaloneScript,
				},
				spawnImpl: (cmd, args, opts) => {
					standaloneSpawns.push({ cmd, args: [...args], opts });
					return spawn(cmd, args, opts);
				},
				log: { info: () => {}, warn: () => {}, error: () => {} },
			});
			assert.equal(await standaloneManager.start(), true);
			assert.equal(standaloneSpawns.length, 1);
			assert.equal(
				standaloneSpawns[0].cmd,
				standaloneScript,
				"Standalone mock script must spawn directly without /usr/bin/open",
			);
			assert.match(
				String(
					standaloneSpawns[0].opts?.env?.LOCAL_OPERATOR_COMPUTER_CONTROL_KEY ??
						"",
				),
				/^[0-9a-f]{64}$/,
			);
		});
	} finally {
		if (standaloneManager) {
			try {
				await standaloneManager.stop({ force: true });
			} catch {}
		}
		if (macManager) {
			try {
				await macManager.stop({ force: true });
			} catch {}
		}
		for (const child of launchedRealChildren) {
			try {
				child.kill("SIGKILL");
			} catch {
				// Already exited.
			}
		}
		cleanup();
	}
});
