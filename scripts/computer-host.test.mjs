#!/usr/bin/env node
/**
 * Unit + loopback integration tests for `src/shared/computer-use.ts` and
 * `src/main/computer-host.ts` (macOS staging + cdhash verification, untrusted
 * host.json refusal, private control-key isolation, shortcut conflict rules,
 * and V7/V13 direct HUD voice utterance relay).
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as esbuild from "esbuild";
import { enOnlyCataloguesPlugin } from "./test-bundle-plugins.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");
const RE_VOICE_LOCK_LABEL = /Voice Lock/i;
const RE_NOT_AUTHORIZED = /not authorized/i;
const RE_APPROVE_OR_DENY = /Approve or deny/i;
/** Words the fail-closed copy must not use (design review D4), plus the em dash. */
const RE_NOTICE_JARGON =
	/protocol|live session|stream limit|isolation|upstream|heartbeat|ticket|\u2014/i;
const RE_NOTHING_SENT_CLAIM = /nothing (you said )?was sent/i;
const RE_UUID_V4_LOOSE =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TEST_ROOT_KEY = "a".repeat(64);
const TEST_REVISION = "1".repeat(32);
const RE_STALE_SESSION_GENERATION = /stale_session_generation/;
const RE_BACKEND_TIMEOUT = /backend_timeout/;
const RE_INVALID_RESPONSE = /invalid_response/;
const RE_HOST_UNOWNED = /host_unowned/;
const RE_BEARER_PREFIX = /^Bearer /;
const RE_COMPUTER_CONFIG_DIR_GATE =
	/computerConfigDir:\s*resolveComputerHostAutoStart\(\{\s*hotkeysEnabled:\s*hotkeysAllowed\(windowLaunch\.mode\),\s*argv:\s*process\.argv,\s*env:\s*launchEnv,\s*\}\)/;
const RE_COMPUTER_HOST_START_GATE =
	/const computerAutoStart = resolveComputerHostAutoStart\(\{\s*hotkeysEnabled:\s*hotkeysAllowed\(windowLaunch\.mode\),\s*argv:\s*process\.argv,\s*env:\s*launchEnv,\s*\}\);[\s\S]*?if \(computerAutoStart\.allow\) \{\s*void computerHost\.start\(\)/;
const RE_COMPUTER_AUTOSTART_CALL =
	/resolveComputerHostAutoStart\(\{[\s\S]*?\}\)/g;
const RE_ENV_LAUNCH_ENV = /\benv:\s*launchEnv\b/;

let cachedHostModulesPromise = null;
let cachedHostOutDir = null;
let cachedShortcutModulePromise = null;
let cachedShortcutOutDir = null;
let cachedBridgeModulePromise = null;
let cachedBridgeOutDir = null;

process.once("exit", () => {
	if (cachedHostOutDir) {
		rmSync(cachedHostOutDir, { recursive: true, force: true });
		cachedHostOutDir = null;
	}
	if (cachedShortcutOutDir) {
		rmSync(cachedShortcutOutDir, { recursive: true, force: true });
		cachedShortcutOutDir = null;
	}
	if (cachedBridgeOutDir) {
		rmSync(cachedBridgeOutDir, { recursive: true, force: true });
		cachedBridgeOutDir = null;
	}
});

async function loadModules() {
	if (!cachedHostModulesPromise) {
		cachedHostModulesPromise = (async () => {
			const cacheBase = join(REPO_ROOT, "node_modules", ".cache");
			mkdirSync(cacheBase, { recursive: true });
			const outDir = mkdtempSync(join(cacheBase, "lo-computer-host-build-"));
			cachedHostOutDir = outDir;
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
				plugins: [enOnlyCataloguesPlugin()],
			});

			const shared = await import(pathToFileURL(sharedOut).href);
			const host = await import(pathToFileURL(hostOut).href);
			return { shared, host };
		})();
	}
	const { shared, host } = await cachedHostModulesPromise;
	return {
		shared,
		host,
		// Shared build dir is cleaned once on process exit so V8 never accumulates
		// 55+ duplicate ESM module graphs (eliminates 512 MB OOM across the suite).
		cleanup: () => {},
	};
}

async function loadShortcutGroupModule() {
	if (!cachedShortcutModulePromise) {
		cachedShortcutModulePromise = (async () => {
			const cacheBase = join(REPO_ROOT, "node_modules", ".cache");
			mkdirSync(cacheBase, { recursive: true });
			const outDir = mkdtempSync(
				join(cacheBase, "lo-computer-shortcut-group-"),
			);
			cachedShortcutOutDir = outDir;
			const outFile = join(outDir, "shortcut-group.mjs");
			const uiStub = join(outDir, "ui-stub.mjs");
			const useLocaleStub = join(outDir, "use-locale-stub.mjs");
			writeFileSync(
				uiStub,
				"export const Badge = () => null; export const Button = () => null; export const Input = () => null; export const Label = () => null; export const Switch = () => null;\n",
			);
			writeFileSync(
				useLocaleStub,
				'export const useI18nLocale = () => "en";\n',
			);

			await esbuild.build({
				stdin: {
					contents: [
						'export * from "./src/renderer/src/features/settings/components/computer-shortcut-group.tsx";',
						'export * from "./src/renderer/src/features/computer/components/computer-permission-handoff-card.tsx";',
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

			return await import(pathToFileURL(outFile).href);
		})();
	}
	const mod = await cachedShortcutModulePromise;
	return {
		mod,
		cleanup: () => {},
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

/** Reply to the dedicated ensure contract without involving the active-session list. */
function replyComputerSessionEnsure(req, res, sessionId, created = true) {
	if (req.method !== "POST" || req.url !== "/v1/desktop/computer/session") {
		return false;
	}
	res.writeHead(200, { "content-type": "application/json" });
	res.end(
		JSON.stringify({
			status: 200,
			message: "ok",
			result: {
				session_id: sessionId,
				binding: "default",
				root_key: TEST_ROOT_KEY,
				revision: TEST_REVISION,
				created,
				replayed: !created,
			},
		}),
	);
	return true;
}

/** Small loopback-only rig for generation, concurrency, and failure contracts. */
async function startDedicatedSessionRig(host, dir) {
	const state = {
		requests: [],
		sessionId: "a1b2c3d4e501",
		rootKey: TEST_ROOT_KEY,
		revision: TEST_REVISION,
		activeId: null,
		created: false,
		token: "synthetic-token",
		relayReads: 0,
		ensureHandler: null,
		sessionHandler: null,
	};
	const server = createServer((req, res) => {
		const chunks = [];
		req.on("data", (chunk) => chunks.push(chunk));
		req.on("end", () => {
			const record = {
				method: req.method,
				url: req.url,
				raw: Buffer.concat(chunks).toString("utf8"),
				authorization: req.headers.authorization,
			};
			state.requests.push(record);
			const reply = (status, payload) => {
				if (res.writableEnded) return;
				res.writeHead(status, { "content-type": "application/json" });
				res.end(JSON.stringify(payload));
			};
			const handle = async () => {
				if (
					req.method === "POST" &&
					req.url === "/v1/desktop/computer/session"
				) {
					if (state.ensureHandler) {
						await state.ensureHandler(record, res, reply);
						return;
					}
					const created = Boolean(state.sessionId) && !state.created;
					if (state.sessionId) state.created = true;
					reply(200, {
						result: {
							session_id: state.sessionId,
							binding: "default",
							root_key: state.rootKey,
							revision: state.revision,
							created,
							replayed: false,
						},
					});
					return;
				}
				if (
					req.method === "GET" &&
					req.url?.startsWith("/v1/desktop/sessions/")
				) {
					if (state.sessionHandler) {
						await state.sessionHandler(record, res, reply);
						return;
					}
					const id = decodeURIComponent(req.url.split("/").at(-1));
					reply(200, {
						result: {
							payload: {
								history: { entries: [] },
								frontend: {
									snapshot: {
										cwd: `/work/${id}`,
										selected_model:
											id === state.activeId
												? {
														provider: "synthetic-provider",
														model_id: "synthetic-model",
														reasoning_effort: "high",
														fast_mode: false,
													}
												: null,
									},
								},
							},
						},
					});
					return;
				}
				reply(404, { detail: "not_found" });
			};
			handle().catch(() => reply(500, { detail: "mock_failure" }));
		});
	});
	await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
	const relayUrl = `http://127.0.0.1:${server.address().port}`;
	const makeManager = () =>
		new host.ComputerHostManager({
			isPackaged: false,
			platform: "linux",
			arch: process.arch,
			appRoot: REPO_ROOT,
			resourcesPath: join(REPO_ROOT, "resources"),
			appVersion: "0.76.14",
			home: dir,
			env: { LOCAL_OPERATOR_CONFIG_DIR: join(dir, "config") },
			getBackendRelay: () => {
				state.relayReads += 1;
				return { url: relayUrl, token: state.token };
			},
			getActiveSessionId: () => state.activeId,
			log: { info: () => {}, warn: () => {}, error: () => {} },
		});
	return { state, makeManager, close: () => closeServer(server) };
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

test("Linux staging copies the bundled binary to the per-user path and restages on version or digest change", async () => {
	const { host, cleanup } = await loadModules();
	try {
		await withTempDir(async (dir) => {
			const bundled = join(
				dir,
				"resources",
				"computer",
				"local-operator-computer",
			);
			mkdirSync(dirname(bundled), { recursive: true });
			writeFileSync(bundled, "#!/bin/sh\necho v1\n");
			chmodSync(bundled, 0o755);
			const homeDir = join(dir, "home");
			const expectedStaged = join(
				homeDir,
				".local",
				"share",
				"lop",
				"computer",
				"local-operator-computer",
			);

			const staged1 = host.stageLinuxCompanion({
				bundledPath: bundled,
				appVersion: "0.83.12",
				home: homeDir,
			});
			assert.equal(staged1.updated, true);
			assert.equal(staged1.stagedPath, expectedStaged);
			assert.equal(
				readFileSync(staged1.stagedPath, "utf8"),
				"#!/bin/sh\necho v1\n",
			);
			assert.ok(
				(statSync(staged1.stagedPath).mode & 0o111) !== 0,
				"staged binary must be executable",
			);

			// Same binary and app version: no redundant re-copy.
			const staged2 = host.stageLinuxCompanion({
				bundledPath: bundled,
				appVersion: "0.83.12",
				home: homeDir,
			});
			assert.equal(staged2.updated, false);

			// A new app version restages even when the bytes are identical.
			const staged3 = host.stageLinuxCompanion({
				bundledPath: bundled,
				appVersion: "0.83.13",
				home: homeDir,
			});
			assert.equal(staged3.updated, true);

			// Changed bundled bytes restage under the same app version.
			writeFileSync(bundled, "#!/bin/sh\necho v2\n");
			const staged4 = host.stageLinuxCompanion({
				bundledPath: bundled,
				appVersion: "0.83.13",
				home: homeDir,
			});
			assert.equal(staged4.updated, true);
			assert.equal(
				readFileSync(staged4.stagedPath, "utf8"),
				"#!/bin/sh\necho v2\n",
			);

			// Missing bundled binary refuses instead of leaving a stale copy behind.
			assert.throws(
				() =>
					host.stageLinuxCompanion({
						bundledPath: join(dir, "missing"),
						appVersion: "0.83.13",
						home: homeDir,
					}),
				/not found/,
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
    binding_id: "b1b2c3d4e501",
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
          binding_id: "b1b2c3d4e501",
          audio_b64: Buffer.from([0, 0, 1, 0, 2, 0, 3, 0]).toString("base64"),
          sample_rate: 16000,
        });
      } else if (
        env.params?.request_id === "44444444-4444-4444-8444-444444444444"
      ) {
        pushEvent({
          kind: "direct_cancel",
          request_id: "55555555-5555-4555-8555-555555555555",
          binding_id: "b1b2c3d4e501",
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
      okWrap({ enabled: Boolean(env.params.enabled), session_id: env.params.binding_id || "b1b2c3d4e501" });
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
					if (replyComputerSessionEnsure(req, res, "b1b2c3d4e501")) return;
					if (
						req.method === "GET" &&
						req.url === "/v1/desktop/sessions/b1b2c3d4e501"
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
						req.url?.startsWith("/v1/desktop/sessions/b1b2c3d4e501/history")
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
						req.url === "/v1/desktop/sessions/b1b2c3d4e501/events"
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
					if (req.url === "/v1/desktop/sessions/b1b2c3d4e501/interrupt") {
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
				getActiveSessionId: () => "b1b2c3d4e501",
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
				bindingId: "b1b2c3d4e501",
			});
			assert.equal(voice.enabled, true);
			assert.equal(voice.sessionId, "b1b2c3d4e501");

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
					(h) => h.url === "/v1/desktop/sessions/b1b2c3d4e501/interrupt",
				),
			);
		});
	} finally {
		if (manager) await manager.stop({ force: true });
		await closeServer(backendServer);
		cleanup();
	}
});

test("U2 + U3: SSE assistant answer streaming, dedicated binding across A->B reorder, concurrent cancel + playback abort, and fail-closed direct-local", async () => {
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

			// Mutable active sessions may reorder A -> B, but the backend-owned
			// Computer record remains a separate, stable identity.
			let activeSessionId = "session-A";
			let sessionsOrder = ["session-A", "session-B"];
			let dedicatedSessionId = "b1b2c3d4e502";
			let holdSlowTurnA = false;
			const backendRequests = [];
			const playbackCancelledFor = [];

			backendServer = createServer((req, res) => {
				const chunks = [];
				req.on("data", (c) => chunks.push(c));
				req.on("end", () => {
					const raw = Buffer.concat(chunks).toString("utf8");
					backendRequests.push({ method: req.method, url: req.url, raw });
					if (replyComputerSessionEnsure(req, res, dedicatedSessionId)) return;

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
							req.url === "/v1/desktop/sessions/session-B" ||
							req.url === "/v1/desktop/sessions/b1b2c3d4e502")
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
						req.url === "/v1/desktop/sessions/b1b2c3d4e502/messages"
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
						req.url === "/v1/desktop/sessions/b1b2c3d4e502/events"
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
						req.url === "/v1/desktop/sessions/b1b2c3d4e502/interrupt"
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
			//    The ensure endpoint returns the dedicated record, not active session A.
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

			// Verify typed submit went to the dedicated session and displayed the ACTUAL assistant SSE answer.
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
			//    the existing dedicated binding must still target the Computer record, never B!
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

			// 3. Wave 2 U2+U3 repro: start a slow turn on "direct-binding-1" (bound to the dedicated record)
			//    while activeSessionId & sessionsOrder point to session-B, then send direct_cancel
			//    in the next poll tick while the slow turn is STILL in flight!
			holdSlowTurnA = true;
			const slowRequestId = "88888888-8888-4888-8888-888888888888";
			pushCompanionEvent({
				kind: "direct_submit",
				request_id: slowRequestId,
				binding_id: "direct-binding-1",
				text: "Run a long audit",
			});
			await manager.pollDirectEventsOnce();
			// A shared SSE reconnect can beat this submission. Cancelling an
			// unsubmitted task correctly skips the backend interrupt. Wait for
			// a still-open stream and the ACK for this particular turn.
			await waitUntil(
				() =>
					slowSseRes &&
					readLogEntries().some(
						(entry) =>
							entry.kind === "rpc" &&
							entry.url === "/direct/ack" &&
							entry.params.request_id === slowRequestId &&
							entry.params.accepted === true,
					),
				5_000,
				"U2+U3 admitted slow turn with SSE stream open",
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
							r.url === "/v1/desktop/sessions/b1b2c3d4e502/interrupt",
					) && playbackCancelledFor.length >= 1,
				5_000,
				"U2+U3 direct_cancel interrupt on dedicated session and playback abort",
			);

			// Assert: interrupt went STRICTLY to the dedicated session, NEVER session-B, and NEVER queried the list!
			assert.ok(
				backendRequests.some(
					(r) =>
						r.method === "POST" &&
						r.url === "/v1/desktop/sessions/b1b2c3d4e502/interrupt",
				),
				"direct_cancel MUST interrupt the immutably bound dedicated session",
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
			assert.deepEqual(playbackCancelledFor, ["b1b2c3d4e502"]);
			if (slowSseRes && !slowSseRes.writableEnded) slowSseRes.end();

			// 4. U3 fail-closed: an honest null ensure result remains no_active_session,
			//    and the raw placeholder is never used as a backend identity.
			activeSessionId = null;
			dedicatedSessionId = null;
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
			// Never send raw snake_case "no_active_session" to Swift /direct/ack error text:
			// null lets Swift render its own 8-locale localized card.error.send_failed copy.
			assert.equal(rejectedAck.params.error, null);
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
				// The companion is a separate process already polling this file.
				// Reading between truncate and write would crash its JSON parser.
				writeFileSync(`${eventQueueFile}.new`, JSON.stringify(queue));
				renameSync(`${eventQueueFile}.new`, eventQueueFile);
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
			let snapshotStream;
			let deliverSnapshot;
			let historyReads = 0;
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
					if (replyComputerSessionEnsure(req, res, "b1b2c3d4e503")) return;
					if (
						req.method === "GET" &&
						req.url === "/v1/desktop/sessions/b1b2c3d4e503"
					) {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								status: 200,
								result: {
									id: "b1b2c3d4e503",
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
						req.url === "/v1/desktop/sessions/b1b2c3d4e503/messages"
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
						req.url?.startsWith("/v1/desktop/sessions/b1b2c3d4e503/history")
					) {
						res.writeHead(200, { "content-type": "application/json" });
						historyReads += 1;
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
						req.url === "/v1/desktop/sessions/b1b2c3d4e503/events"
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
							// The resident attach can precede /messages. Do not publish the
							// answer or force a reconnect until this turn is observing it.
							res.flushHeaders();
							snapshotStream = res;
							deliverSnapshot = () =>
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
				getActiveSessionId: () => "b1b2c3d4e503",
				log: { info: () => {}, warn: () => {}, error: () => {} },
			});
			assert.equal(await manager.start(), true);
			// This fixture doesn't implement /resident. Let the startup read-only
			// bind finish before switching between the three transport cases.
			await waitUntil(
				() => manager.sessionLease?.verified,
				5_000,
				"R3 startup lease",
			);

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
			await waitUntil(
				() => deliverSnapshot && manager.sessionStream.activeTurn,
				5_000,
				"R3 durable snapshot observer",
			);
			deliverSnapshot();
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
			assert.equal(historyReads, 0);
			sseMode = "durable-history";
			// /hud/display is logged before the companion response and SSE EOF.
			// Drain both before submitting to the deliberately non-SSE server.
			snapshotStream.end();
			await waitUntil(
				() =>
					!manager.activeDirectTasks.size && !manager.sessionStream.isConnected,
			);
			pushCompanionEvent({
				kind: "direct_submit",
				request_id: "11111111-1111-4111-8111-111111111102",
				binding_id: "direct-r3-2",
				text: "Check durable history",
			});
			await manager.pollDirectEventsOnce();
			const readFinalDisplays = () =>
				readDisplays().filter((e) => e.params?.state !== "streaming");
			displays = await waitUntil(
				() => {
					const found = readFinalDisplays();
					return found.length >= 2 ? found : null;
				},
				5_000,
				"R3-1 durable /history fallback /hud/display",
			);
			assert.equal(displays.length, 2);
			assert.equal(displays[1].params.text, "Final reply");
			assert.equal(historyReads, 1);
			await waitUntil(() => !manager.activeDirectTasks.size);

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
				readFinalDisplays().length,
				2,
				"snapshot with frontend.snapshot.streaming=true MUST NOT prematurely display interim narration",
			);
			assert.equal(
				readDisplays().some((d) =>
					String(d.params?.text ?? "").includes("checking"),
				),
				false,
				"interim narration must not appear in any HUD display",
			);
			releaseStreamingDeltas();
			displays = await waitUntil(
				() => {
					const found = readFinalDisplays();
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
				// A background /direct/events poll can read mid-write in the other
				// process. Publish whole snapshots or JSON.parse kills the companion.
				writeFileSync(`${eventQueueFile}.new`, JSON.stringify(queue));
				renameSync(`${eventQueueFile}.new`, eventQueueFile);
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

test("Phase 2: long-poll /direct/events (wait_ms: 15000) wakes in <25 ms on voice_onset/voice_utterance, falls back cleanly on legacy immediate companions, and aborts stop() in <50 ms", async () => {
	const { host, cleanup } = await loadModules();
	let longPollManager = null;
	let legacyManager = null;
	let backendServer = null;
	let companionServer = null;
	let legacyServer = null;
	const pendingLongPollWaiters = [];
	try {
		await withTempDir(async (dir) => {
			// --- Part A: True long-poll companion + voice_onset barge-in + debounced STT pre-warm + voice_utterance metrics ---
			const configDir = join(dir, "longpoll-config");
			const runDir = join(configDir, "run", "computer-use");
			mkdirSync(runDir, { recursive: true });
			const instanceId = "66666666-6666-4666-8666-666666666601";
			const sessionKey = "a".repeat(64);

			const eventQueue = [];
			let nextSeq = 1;
			const observedWaitMs = [];
			let firstParkedWaiter = null;
			const waitForParkedLongPoll = () =>
				new Promise((resolveWait) => {
					if (pendingLongPollWaiters.length > 0) {
						resolveWait();
						return;
					}
					firstParkedWaiter = resolveWait;
				});

			const pushLiveEvent = (ev) => {
				const record = {
					seq: nextSeq++,
					timestamp: Date.now() / 1000,
					...ev,
				};
				eventQueue.push(record);
				while (pendingLongPollWaiters.length > 0) {
					const wake = pendingLongPollWaiters.shift();
					wake();
				}
				return record;
			};

			let abortedLongPollCount = 0;
			companionServer = createServer((req, res) => {
				const chunks = [];
				req.on("data", (c) => chunks.push(c));
				req.on("end", () => {
					const raw = Buffer.concat(chunks).toString("utf8");
					const env = raw ? JSON.parse(raw) : {};
					if (req.url === "/health") {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								ok: true,
								ready: true,
								proto: 1,
								instance_id: instanceId,
								platform: process.platform,
								arch: process.arch,
								app_version: "0.76.18",
								capabilities: ["ax", "hud", "voice"],
							}),
						);
						return;
					}
					if (req.url === "/status") {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								proto: 1,
								instance_id: instanceId,
								request_id: env.request_id || "r",
								ok: true,
								result: {
									platform: process.platform,
									arch: process.arch,
									app_version: "0.76.18",
									capabilities: ["ax", "hud", "voice"],
									permissions: {
										accessibility: "granted",
										screen_recording: "granted",
										microphone: "granted",
										input: "granted",
									},
									frontmost_app_id: "com.example.app",
									displays: [],
									active_lease: null,
									listening: true,
									capture_tier: 0,
								},
							}),
						);
						return;
					}
					if (req.url === "/direct/events") {
						const afterSeq = env.params?.after_seq ?? 0;
						const waitMs = env.params?.wait_ms ?? 0;
						observedWaitMs.push(waitMs);
						const sendNow = () => {
							if (res.writableEnded || res.destroyed) return;
							const pending = eventQueue.filter((e) => e.seq > afterSeq);
							const latestSeq = eventQueue.reduce(
								(m, e) => Math.max(m, e.seq),
								0,
							);
							res.writeHead(200, { "content-type": "application/json" });
							res.end(
								JSON.stringify({
									proto: 1,
									instance_id: instanceId,
									request_id: env.request_id || "r",
									ok: true,
									result: { events: pending, latest_seq: latestSeq },
								}),
							);
						};
						const existing = eventQueue.filter((e) => e.seq > afterSeq);
						if (existing.length > 0 || waitMs <= 0) {
							sendNow();
							return;
						}
						let settled = false;
						const finish = () => {
							if (settled) return;
							settled = true;
							clearTimeout(timer);
							sendNow();
						};
						const timer = setTimeout(finish, waitMs);
						timer.unref?.();
						pendingLongPollWaiters.push(finish);
						res.on("close", () => {
							if (!res.writableEnded && !settled) {
								settled = true;
								clearTimeout(timer);
								abortedLongPollCount += 1;
							}
						});
						const notifyParked = firstParkedWaiter;
						firstParkedWaiter = null;
						notifyParked?.();
						return;
					}
					res.writeHead(200, { "content-type": "application/json" });
					res.end(
						JSON.stringify({
							proto: 1,
							instance_id: instanceId,
							request_id: env.request_id || "r",
							ok: true,
							result: { ok: true, displayed: true },
						}),
					);
				});
			});
			await new Promise((ok) => companionServer.listen(0, "127.0.0.1", ok));
			const compPort = companionServer.address().port;

			// Helper stub executable that points host.json at our in-process long-poll server and stays alive until SIGTERM.
			const fakeCompPath = join(dir, "fake-longpoll-holder.mjs");
			writeFileSync(
				fakeCompPath,
				`#!${process.execPath}
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const runDir = join(process.env.LOCAL_OPERATOR_CONFIG_DIR, "run", "computer-use");
mkdirSync(runDir, { recursive: true });
writeFileSync(join(runDir, "host.json"), JSON.stringify({
  host: "computer", proto: 1, instance_id: ${JSON.stringify(instanceId)}, pid: process.pid,
  port: ${compPort}, session_key: ${JSON.stringify(sessionKey)},
  platform: process.platform, arch: process.arch, app_version: "0.76.18",
  bundle_id: "com.local-operator.computer", started_at: Date.now() / 1000,
  heartbeat_at: Date.now() / 1000, capabilities: ["ax", "hud", "voice"],
}));
const keepalive = setInterval(() => {}, 60_000);
process.on("SIGTERM", () => { clearInterval(keepalive); process.exit(0); });
`,
				"utf8",
			);
			chmodSync(fakeCompPath, 0o755);

			const prewarmRequests = [];
			const invalidPrewarmRequests = [];
			const utteranceRequests = [];
			backendServer = createServer((req, res) => {
				const chunks = [];
				req.on("data", (c) => chunks.push(c));
				req.on("end", () => {
					if (replyComputerSessionEnsure(req, res, "b1b2c3d4e504")) return;
					if (req.method === "GET" && req.url === "/v1/desktop/voice") {
						prewarmRequests.push({
							at: performance.now(),
							auth: req.headers.authorization,
						});
						res.writeHead(200, { "content-type": "application/json" });
						res.end(JSON.stringify({ status: 200, result: { ready: true } }));
						return;
					}
					if (req.method === "GET" && req.url === "/v1/desktop/voice/status") {
						invalidPrewarmRequests.push(req.url);
						res.writeHead(404, { "content-type": "application/json" });
						res.end(JSON.stringify({ detail: "Not Found" }));
						return;
					}
					if (
						req.method === "GET" &&
						req.url === "/v1/desktop/sessions/b1b2c3d4e504"
					) {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								status: 200,
								result: { id: "b1b2c3d4e504", history: [] },
							}),
						);
						return;
					}
					if (
						req.method === "POST" &&
						req.url === "/v1/desktop/voice/utterance"
					) {
						utteranceRequests.push({ at: performance.now() });
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								status: 200,
								result: {
									text: "SENSITIVE_SECRET_UTTERANCE_12345",
									admission: { response: "Done." },
								},
							}),
						);
						return;
					}
					res.writeHead(200, { "content-type": "application/json" });
					res.end(JSON.stringify({ status: 200, result: { ok: true } }));
				});
			});
			await new Promise((ok) => backendServer.listen(0, "127.0.0.1", ok));
			const backendPort = backendServer.address().port;

			const cancelTimestamps = [];
			const receivedMetrics = [];
			const infoLogs = [];
			longPollManager = new host.ComputerHostManager({
				isPackaged: false,
				platform: "linux",
				arch: process.arch,
				appRoot: REPO_ROOT,
				resourcesPath: join(REPO_ROOT, "resources"),
				appVersion: "0.76.18",
				home: dir,
				env: {
					LOCAL_OPERATOR_CONFIG_DIR: configDir,
					LOCAL_OPERATOR_COMPUTER_BIN: fakeCompPath,
				},
				getBackendRelay: () => ({
					url: `http://127.0.0.1:${backendPort}`,
					token: "p2-voice-bearer",
				}),
				getActiveSessionId: () => "b1b2c3d4e504",
				onCancelPlayback: (sessionId) => {
					cancelTimestamps.push({ at: performance.now(), sessionId });
				},
				onVoiceMetrics: (metrics) => {
					receivedMetrics.push(metrics);
				},
				log: {
					info: (msg) => infoLogs.push(msg),
					warn: () => {},
					error: () => {},
				},
			});

			assert.equal(await longPollManager.start(), true);
			await withTimeout(
				waitForParkedLongPoll(),
				5_000,
				"first parked wait_ms:15000 long-poll",
			);
			assert.equal(
				observedWaitMs[0],
				15_000,
				"long-poll must send wait_ms: 15000",
			);

			// 1. Push voice_onset while parked (including non-allowlisted wire fields
			//    to prove R8 finite-numeric-only projection) and measure wakeup latency.
			const onsetPushAt = performance.now();
			pushLiveEvent({
				kind: "voice_onset",
				request_id: "66666666-6666-4666-8666-666666666611",
				binding_id: "hud-voice-p2",
				voice_metrics: {
					onset_detect_ms: 12.4,
					queue_wait_ms: 0.2,
					secret_leak: "DO_NOT_LOG",
					eos_detect_ms: "DO_NOT_LOG_STR",
					nested: { raw: "DO_NOT_LOG_OBJ" },
				},
			});
			await waitUntil(
				() => cancelTimestamps.length >= 1,
				2_000,
				"voice_onset barge-in onCancelPlayback",
			);
			const onsetWakeMs = cancelTimestamps[0].at - onsetPushAt;
			assert.ok(
				onsetWakeMs < 25,
				`long-poll voice_onset wakeup must be <25 ms (old poll: 300 ms), measured ${onsetWakeMs.toFixed(2)} ms`,
			);
			// An onset before any dedicated bind must not interrupt the active work session.
			assert.equal(cancelTimestamps[0].sessionId, null);

			await waitUntil(
				() => prewarmRequests.length === 1,
				2_000,
				"voice_onset loopback pre-warm GET /v1/desktop/voice",
			);
			assert.equal(prewarmRequests[0].auth, "Bearer p2-voice-bearer");
			assert.equal(
				invalidPrewarmRequests.length,
				0,
				"pre-warm MUST hit real GET /v1/desktop/voice, never nonexistent /v1/desktop/voice/status",
			);
			const onsetMetric = receivedMetrics.find((m) => m.kind === "voice_onset");
			assert.deepEqual(onsetMetric?.voiceMetrics, {
				onset_detect_ms: 12.4,
				queue_wait_ms: 0.2,
			});
			assert.equal(
				JSON.stringify(onsetMetric).includes("DO_NOT_LOG"),
				false,
				"R8: onVoiceMetrics MUST drop unknown/non-numeric voice_metrics fields",
			);
			assert.equal(
				JSON.stringify(longPollManager.getLastVoiceMetrics()).includes(
					"DO_NOT_LOG",
				),
				false,
				"R8: getLastVoiceMetrics() MUST drop unknown/non-numeric voice_metrics fields",
			);
			assert.equal(
				infoLogs.some((l) => l.includes("DO_NOT_LOG")),
				false,
				"R8: structured latency logs MUST NEVER contain unknown/string voice_metrics fields",
			);

			// Wait for the poller to re-arm cleanly (after 10 ms yield) and park again.
			await withTimeout(
				waitForParkedLongPoll(),
				2_000,
				"re-armed parked long-poll after voice_onset",
			);

			// 2. Second voice_onset within 10 s must STILL cut playback immediately, while debouncing pre-warm!
			const secondOnsetAt = performance.now();
			pushLiveEvent({
				kind: "voice_onset",
				request_id: "66666666-6666-4666-8666-666666666612",
				binding_id: "hud-voice-p2",
			});
			await waitUntil(
				() => cancelTimestamps.length >= 2,
				2_000,
				"second voice_onset barge-in",
			);
			const secondWakeMs = cancelTimestamps[1].at - secondOnsetAt;
			assert.ok(
				secondWakeMs < 25,
				`second voice_onset wakeup must be <25 ms, measured ${secondWakeMs.toFixed(2)} ms`,
			);
			await new Promise((r) => setTimeout(r, 40));
			assert.equal(
				prewarmRequests.length,
				1,
				"STT pre-warm must be debounced (at most once per 10 s)",
			);

			// 3. Push voice_utterance with companion voice_metrics + sensitive text -> verify metrics & zero secret logging.
			await withTimeout(
				waitForParkedLongPoll(),
				2_000,
				"re-armed parked long-poll before voice_utterance",
			);
			const uttPushAt = performance.now();
			pushLiveEvent({
				kind: "voice_utterance",
				request_id: "66666666-6666-4666-8666-666666666613",
				binding_id: "hud-voice-p2",
				text: "SENSITIVE_SECRET_UTTERANCE_12345",
				voice_metrics: {
					onset_detect_ms: 16.5,
					eos_detect_ms: 140.0,
					trim_saved_ms: 210.0,
					queue_wait_ms: 0.4,
					audio_duration_ms: 920.0,
					secret_leak: "DO_NOT_LOG",
				},
			});
			await waitUntil(
				() => utteranceRequests.length >= 1,
				2_000,
				"voice_utterance dispatch",
			);
			const uttDispatchWakeMs = utteranceRequests[0].at - uttPushAt;
			assert.ok(
				uttDispatchWakeMs < 50,
				`voice_utterance long-poll dispatch must stay low-latency, measured ${uttDispatchWakeMs.toFixed(2)} ms`,
			);
			const uttMetric = receivedMetrics.find(
				(m) => m.kind === "voice_utterance",
			);
			assert.ok(uttMetric, "must emit structured voice_utterance metrics");
			assert.equal(typeof uttMetric.queueToHostMs, "number");
			assert.equal(typeof uttMetric.hostToDispatchMs, "number");
			assert.deepEqual(uttMetric.voiceMetrics, {
				onset_detect_ms: 16.5,
				eos_detect_ms: 140.0,
				trim_saved_ms: 210.0,
				queue_wait_ms: 0.4,
				audio_duration_ms: 920.0,
			});
			assert.deepEqual(longPollManager.getLastVoiceMetrics(), uttMetric);
			assert.equal(
				infoLogs.some(
					(l) =>
						l.includes("SENSITIVE_SECRET_UTTERANCE_12345") ||
						l.includes("DO_NOT_LOG"),
				),
				false,
				"Structured latency logs MUST NEVER contain transcript, audio, or non-allowlisted voice_metrics strings",
			);
			assert.deepEqual(
				host.sanitizeVoiceMetrics({
					onset_detect_ms: 12.4,
					eos_detect_ms: Number.POSITIVE_INFINITY,
					trim_saved_ms: Number.NaN,
					secret_leak: "DO_NOT_LOG",
				}),
				{ onset_detect_ms: 12.4 },
			);
			assert.equal(
				host.sanitizeVoiceMetrics({ secret_leak: "DO_NOT_LOG" }),
				null,
			);

			// 4. Clean <50 ms stop() abort while a 15 s long-poll is parked.
			await withTimeout(
				waitForParkedLongPoll(),
				2_000,
				"parked long-poll before stop()",
			);
			const stopStart = performance.now();
			await longPollManager.stop({ force: true });
			const stopElapsedMs = performance.now() - stopStart;
			longPollManager = null;
			assert.ok(
				stopElapsedMs < 50,
				`stop() must abort parked 15 s long-poll in <50 ms, measured ${stopElapsedMs.toFixed(2)} ms`,
			);
			await waitUntil(
				() => abortedLongPollCount >= 1,
				1_000,
				"server sees aborted long-poll socket",
			);

			// --- Part B: Graceful fallback against legacy companion ignoring wait_ms (NO CPU hot-spin) ---
			const legacyConfigDir = join(dir, "legacy-config");
			mkdirSync(join(legacyConfigDir, "run", "computer-use"), {
				recursive: true,
			});
			const legacyInstanceId = "66666666-6666-4666-8666-666666666602";
			let legacyPollCount = 0;
			legacyServer = createServer((req, res) => {
				const chunks = [];
				req.on("data", (c) => chunks.push(c));
				req.on("end", () => {
					const raw = Buffer.concat(chunks).toString("utf8");
					const env = raw ? JSON.parse(raw) : {};
					if (req.url === "/health") {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								ok: true,
								ready: true,
								proto: 1,
								instance_id: legacyInstanceId,
								platform: process.platform,
								arch: process.arch,
								app_version: "0.76.14",
								capabilities: ["ax"],
							}),
						);
						return;
					}
					if (req.url === "/status") {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								proto: 1,
								instance_id: legacyInstanceId,
								request_id: env.request_id || "r",
								ok: true,
								result: {
									platform: process.platform,
									arch: process.arch,
									app_version: "0.76.14",
									capabilities: ["ax"],
									permissions: {
										accessibility: "granted",
										screen_recording: "granted",
										microphone: "granted",
										input: "granted",
									},
									frontmost_app_id: null,
									displays: [],
									active_lease: null,
									listening: false,
									capture_tier: 0,
								},
							}),
						);
						return;
					}
					if (req.url === "/direct/events") {
						// Legacy companion ignores wait_ms and returns empty immediately (< 2 ms).
						legacyPollCount += 1;
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								proto: 1,
								instance_id: legacyInstanceId,
								request_id: env.request_id || "r",
								ok: true,
								result: { events: [], latest_seq: 0 },
							}),
						);
						return;
					}
					res.writeHead(200, { "content-type": "application/json" });
					res.end(
						JSON.stringify({
							proto: 1,
							instance_id: legacyInstanceId,
							request_id: env.request_id || "r",
							ok: true,
							result: { ok: true },
						}),
					);
				});
			});
			await new Promise((ok) => legacyServer.listen(0, "127.0.0.1", ok));
			const legacyPort = legacyServer.address().port;

			const fakeLegacyPath = join(dir, "fake-legacy-holder.mjs");
			writeFileSync(
				fakeLegacyPath,
				`#!${process.execPath}
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const runDir = join(process.env.LOCAL_OPERATOR_CONFIG_DIR, "run", "computer-use");
mkdirSync(runDir, { recursive: true });
writeFileSync(join(runDir, "host.json"), JSON.stringify({
  host: "computer", proto: 1, instance_id: ${JSON.stringify(legacyInstanceId)}, pid: process.pid,
  port: ${legacyPort}, session_key: ${JSON.stringify("b".repeat(64))},
  platform: process.platform, arch: process.arch, app_version: "0.76.14",
  bundle_id: "com.local-operator.computer", started_at: Date.now() / 1000,
  heartbeat_at: Date.now() / 1000, capabilities: ["ax"],
}));
const keepalive = setInterval(() => {}, 60_000);
process.on("SIGTERM", () => { clearInterval(keepalive); process.exit(0); });
`,
				"utf8",
			);
			chmodSync(fakeLegacyPath, 0o755);

			legacyManager = new host.ComputerHostManager({
				isPackaged: false,
				platform: "linux",
				arch: process.arch,
				appRoot: REPO_ROOT,
				resourcesPath: join(REPO_ROOT, "resources"),
				appVersion: "0.76.18",
				home: dir,
				env: {
					LOCAL_OPERATOR_CONFIG_DIR: legacyConfigDir,
					LOCAL_OPERATOR_COMPUTER_BIN: fakeLegacyPath,
				},
				log: { info: () => {}, warn: () => {}, error: () => {} },
			});
			assert.equal(await legacyManager.start(), true);
			await new Promise((r) => setTimeout(r, 550));
			await legacyManager.stop({ force: true });
			legacyManager = null;
			assert.ok(
				legacyPollCount >= 2 && legacyPollCount <= 7,
				`Legacy immediate-return companion must throttle to 200 ms fallback (no hot-spin), got ${legacyPollCount} polls in 550 ms`,
			);
		});
	} finally {
		while (pendingLongPollWaiters.length > 0) {
			pendingLongPollWaiters.shift()?.();
		}
		if (longPollManager) await longPollManager.stop({ force: true });
		if (legacyManager) await legacyManager.stop({ force: true });
		await closeServer(companionServer);
		await closeServer(legacyServer);
		await closeServer(backendServer);
		cleanup();
	}
});

test("R3: strict legacy companion rejecting wait_ms (HTTP 400 invalid_params) downgrades immediately, delivers pending event with zero loss, and omits wait_ms thereafter", async () => {
	const { host, cleanup } = await loadModules();
	let strictManager = null;
	let strictServer = null;
	try {
		await withTempDir(async (dir) => {
			const configDir = join(dir, "strict-legacy-config");
			mkdirSync(join(configDir, "run", "computer-use"), { recursive: true });
			const instanceId = "66666666-6666-4666-8666-666666666603";
			const observedParamObjects = [];
			const pendingEvents = [
				{
					seq: 1,
					kind: "voice_onset",
					request_id: "66666666-6666-4666-8666-666666666621",
					binding_id: "hud-strict-legacy",
					timestamp: Date.now() / 1000,
				},
			];

			strictServer = createServer((req, res) => {
				const chunks = [];
				req.on("data", (c) => chunks.push(c));
				req.on("end", () => {
					const raw = Buffer.concat(chunks).toString("utf8");
					const env = raw ? JSON.parse(raw) : {};
					if (req.url === "/health") {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								ok: true,
								ready: true,
								proto: 1,
								instance_id: instanceId,
								platform: process.platform,
								arch: process.arch,
								app_version: "0.76.12",
								capabilities: ["ax", "voice"],
							}),
						);
						return;
					}
					if (req.url === "/status") {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								proto: 1,
								instance_id: instanceId,
								request_id: env.request_id || "r",
								ok: true,
								result: {
									platform: process.platform,
									arch: process.arch,
									app_version: "0.76.12",
									capabilities: ["ax", "voice"],
									permissions: {
										accessibility: "granted",
										screen_recording: "granted",
										microphone: "granted",
										input: "granted",
									},
									frontmost_app_id: null,
									displays: [],
									active_lease: null,
									listening: false,
									capture_tier: 0,
								},
							}),
						);
						return;
					}
					if (req.url === "/direct/events") {
						const params = env.params ?? {};
						observedParamObjects.push(params);
						// Strict proto-1 decoder rejects unknown `wait_ms` with HTTP 400 invalid_params.
						if ("wait_ms" in params) {
							res.writeHead(400, { "content-type": "application/json" });
							res.end(
								JSON.stringify({
									proto: 1,
									instance_id: instanceId,
									request_id: env.request_id || "r",
									ok: false,
									error: {
										code: "invalid_params",
										message: "unknown field `wait_ms`",
									},
								}),
							);
							return;
						}
						const afterSeq = params.after_seq ?? 0;
						const undelivered = pendingEvents.filter((e) => e.seq > afterSeq);
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								proto: 1,
								instance_id: instanceId,
								request_id: env.request_id || "r",
								ok: true,
								result: { events: undelivered, latest_seq: 1 },
							}),
						);
						return;
					}
					res.writeHead(200, { "content-type": "application/json" });
					res.end(
						JSON.stringify({
							proto: 1,
							instance_id: instanceId,
							request_id: env.request_id || "r",
							ok: true,
							result: { ok: true },
						}),
					);
				});
			});
			await new Promise((ok) => strictServer.listen(0, "127.0.0.1", ok));
			const strictPort = strictServer.address().port;

			const fakeStrictPath = join(dir, "fake-strict-legacy-holder.mjs");
			writeFileSync(
				fakeStrictPath,
				`#!${process.execPath}
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const runDir = join(process.env.LOCAL_OPERATOR_CONFIG_DIR, "run", "computer-use");
mkdirSync(runDir, { recursive: true });
writeFileSync(join(runDir, "host.json"), JSON.stringify({
  host: "computer", proto: 1, instance_id: ${JSON.stringify(instanceId)}, pid: process.pid,
  port: ${strictPort}, session_key: ${JSON.stringify("d".repeat(64))},
  platform: process.platform, arch: process.arch, app_version: "0.76.12",
  bundle_id: "com.local-operator.computer", started_at: Date.now() / 1000,
  heartbeat_at: Date.now() / 1000, capabilities: ["ax", "voice"],
}));
const keepalive = setInterval(() => {}, 60_000);
process.on("SIGTERM", () => { clearInterval(keepalive); process.exit(0); });
`,
				"utf8",
			);
			chmodSync(fakeStrictPath, 0o755);

			const cancelled = [];
			strictManager = new host.ComputerHostManager({
				isPackaged: false,
				platform: "linux",
				arch: process.arch,
				appRoot: REPO_ROOT,
				resourcesPath: join(REPO_ROOT, "resources"),
				appVersion: "0.76.18",
				home: dir,
				env: {
					LOCAL_OPERATOR_CONFIG_DIR: configDir,
					LOCAL_OPERATOR_COMPUTER_BIN: fakeStrictPath,
				},
				getActiveSessionId: () => "sess-strict-1",
				onCancelPlayback: (sid) => cancelled.push(sid),
				log: { info: () => {}, warn: () => {}, error: () => {} },
			});
			assert.equal(await strictManager.start(), true);
			await waitUntil(
				() => cancelled.length === 1,
				2_000,
				"pending event delivered immediately via single retry without wait_ms",
			);
			// No dedicated session is bound in this standalone onset path.
			assert.equal(cancelled[0], null);

			// Let ~500 ms pass to verify subsequent polls omit wait_ms and run at ~200 ms cadence.
			await new Promise((r) => setTimeout(r, 500));
			await strictManager.stop({ force: true });
			strictManager = null;

			assert.ok(
				observedParamObjects.length >= 3,
				`expected initial probe + immediate retry + >=1 subsequent poll, got ${observedParamObjects.length}`,
			);
			assert.equal(
				"wait_ms" in observedParamObjects[0],
				true,
				"first poll probes with wait_ms",
			);
			const subsequentWithWaitMs = observedParamObjects
				.slice(1)
				.filter((p) => "wait_ms" in p);
			assert.equal(
				subsequentWithWaitMs.length,
				0,
				"ZERO subsequent /direct/events requests may carry wait_ms after downgrade",
			);
			assert.ok(
				observedParamObjects.length <= 8,
				`downgraded strict legacy companion must keep 200 ms idle cadence (no hot-spin), got ${observedParamObjects.length} requests`,
			);
		});
	} finally {
		if (strictManager) await strictManager.stop({ force: true });
		await closeServer(strictServer);
		cleanup();
	}
});

test("Phase 2: approveAndGuidePermissions IPC & manager method (backend route, companion fallback, hard deny-list 403 passthrough, and renderer handoff helpers)", async () => {
	const [
		{ shared, host, cleanup: cleanupHost },
		{ mod: rendererMod, cleanup: cleanupRenderer },
	] = await Promise.all([loadModules(), loadShortcutGroupModule()]);
	let manager = null;
	let companionServer = null;
	let backendServer = null;
	try {
		await withTempDir(async (dir) => {
			const configDir = join(dir, "approve-config");
			const runDir = join(configDir, "run", "computer-use");
			mkdirSync(runDir, { recursive: true });
			const instanceId = "77777777-7777-4777-8777-777777777701";
			const sessionKey = "c".repeat(64);

			let companionPermissions = {
				accessibility: "denied",
				screen_recording: "not_determined",
				microphone: "granted",
				input: "granted",
			};
			const companionGuideCalls = [];

			let companionGuideOpened = true;
			let grantDuringGuide = false;
			companionServer = createServer((req, res) => {
				const chunks = [];
				req.on("data", (c) => chunks.push(c));
				req.on("end", () => {
					const raw = Buffer.concat(chunks).toString("utf8");
					const env = raw ? JSON.parse(raw) : {};
					if (req.url === "/health") {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								ok: true,
								ready: true,
								proto: 1,
								instance_id: instanceId,
								platform: process.platform,
								arch: process.arch,
								app_version: "0.76.18",
								capabilities: ["ax", "permissions_guide"],
							}),
						);
						return;
					}
					if (req.url === "/status") {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								proto: 1,
								instance_id: instanceId,
								request_id: env.request_id || "r",
								ok: true,
								result: {
									platform: process.platform,
									arch: process.arch,
									app_version: "0.76.18",
									// The helper advertises native recovery to direct UI status reads only.
									capabilities: [
										"ax",
										"permissions_guide",
										...(env.invocation_source === "direct_ui"
											? ["accessibility_repair"]
											: []),
									],
									permissions: companionPermissions,
									frontmost_app_id: null,
									displays: [],
									active_lease: null,
									listening: false,
									capture_tier: 0,
								},
							}),
						);
						return;
					}
					if (req.url === "/permissions/guide") {
						companionGuideCalls.push(env.params);
						if (grantDuringGuide)
							companionPermissions.accessibility = "granted";
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								proto: 1,
								instance_id: instanceId,
								request_id: env.request_id || "r",
								ok: true,
								result: {
									permission: env.params.permission,
									state:
										companionPermissions[env.params.permission] ?? "denied",
									opened: companionGuideOpened && Boolean(env.params.open),
									restart_required:
										env.params.permission === "screen_recording",
									instructions: "Drag Local Operator Computer into Settings.",
								},
							}),
						);
						return;
					}
					res.writeHead(200, { "content-type": "application/json" });
					res.end(
						JSON.stringify({
							proto: 1,
							instance_id: instanceId,
							request_id: env.request_id || "r",
							ok: true,
							result: { events: [], latest_seq: 0 },
						}),
					);
				});
			});
			await new Promise((ok) => companionServer.listen(0, "127.0.0.1", ok));
			const compPort = companionServer.address().port;

			const fakeCompPath = join(dir, "fake-approve-holder.mjs");
			writeFileSync(
				fakeCompPath,
				`#!${process.execPath}
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const runDir = join(process.env.LOCAL_OPERATOR_CONFIG_DIR, "run", "computer-use");
mkdirSync(runDir, { recursive: true });
writeFileSync(join(runDir, "host.json"), JSON.stringify({
  host: "computer", proto: 1, instance_id: ${JSON.stringify(instanceId)}, pid: process.pid,
  port: ${compPort}, session_key: ${JSON.stringify(sessionKey)},
  platform: process.platform, arch: process.arch, app_version: "0.76.18",
  bundle_id: "com.local-operator.computer", started_at: Date.now() / 1000,
  heartbeat_at: Date.now() / 1000, capabilities: ["ax", "permissions_guide"],
}));
const keepalive = setInterval(() => {}, 60_000);
process.on("SIGTERM", () => { clearInterval(keepalive); process.exit(0); });
`,
				"utf8",
			);
			chmodSync(fakeCompPath, 0o755);

			let backendMode = "guide-opened";
			let relayEnabled = true;
			const backendBodies = [];
			backendServer = createServer((req, res) => {
				const chunks = [];
				req.on("data", (c) => chunks.push(c));
				req.on("end", () => {
					const raw = Buffer.concat(chunks).toString("utf8");
					const body = raw ? JSON.parse(raw) : {};
					if (
						req.method === "POST" &&
						req.url === "/v1/desktop/computer/permissions/guide"
					) {
						backendBodies.push(body);
						if (backendMode === "hard-deny-403") {
							res.writeHead(403, { "content-type": "application/json" });
							res.end(
								JSON.stringify({
									detail: {
										code: "hard_denied_surface",
										message:
											"com.apple.systempreferences is on the non-overridable hard deny-list.",
									},
								}),
							);
							return;
						}
						if (backendMode === "server-500") {
							res.writeHead(500, { "content-type": "application/json" });
							res.end(
								JSON.stringify({
									detail: {
										code: "policy_store_write_failed",
										message: "Disk full while saving permissions guide",
									},
								}),
							);
							return;
						}
						if (backendMode === "malformed-2xx-text") {
							res.writeHead(200, { "content-type": "text/plain" });
							res.end("not-valid-json");
							return;
						}
						if (backendMode === "malformed-2xx-schema") {
							res.writeHead(200, { "content-type": "application/json" });
							res.end(JSON.stringify({ status: 200, result: {} }));
							return;
						}
						if (backendMode === "guide-not-opened") {
							res.writeHead(200, { "content-type": "application/json" });
							res.end(
								JSON.stringify({
									status: 200,
									message: "Permissions checked; guide not opened by backend",
									result: {
										missing_permissions: ["screen_recording"],
										permissions: companionPermissions,
										guide_opened: false,
										guide_permission: null,
										ready: false,
									},
								}),
							);
							return;
						}
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								status: 200,
								message: "Permissions guide opened",
								result: {
									missing_permissions: ["accessibility"],
									permissions: companionPermissions,
									guide_opened: true,
									guide_permission: "accessibility",
									ready: false,
								},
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

			const statusBroadcasts = [];
			const warnLogs = [];
			let failBackendFetchWithSecret = false;
			manager = new host.ComputerHostManager({
				isPackaged: false,
				platform: "linux",
				arch: process.arch,
				appRoot: REPO_ROOT,
				resourcesPath: join(REPO_ROOT, "resources"),
				appVersion: "0.76.18",
				home: dir,
				env: {
					LOCAL_OPERATOR_CONFIG_DIR: configDir,
					LOCAL_OPERATOR_COMPUTER_BIN: fakeCompPath,
				},
				getBackendRelay: () =>
					relayEnabled
						? {
								url: `http://127.0.0.1:${backendPort}`,
								token: "approve-test-token",
							}
						: null,
				getActiveSessionId: () => "sess-approve-1",
				onStatusChange: (st) => statusBroadcasts.push(st),
				fetchImpl: async (input, init) => {
					const url = String(input);
					if (
						failBackendFetchWithSecret &&
						url.includes("/v1/desktop/computer/permissions/guide")
					) {
						const err = new Error(
							"ECONNREFUSED with Authorization: Bearer SUPER_SECRET_APPROVE_TOKEN",
						);
						err.code = "ECONNREFUSED";
						throw err;
					}
					return await globalThis.fetch(input, init);
				},
				log: {
					info: () => {},
					warn: (msg) => warnLogs.push(msg),
					error: () => {},
				},
			});
			assert.equal(await manager.start(), true);

			// Wire IPC handler and test trusted-sender gating + computer:approveAndGuide channel.
			const ipcHandlers = new Map();
			const fakeIpcMain = {
				handle: (ch, fn) => ipcHandlers.set(ch, fn),
				removeHandler: (ch) => ipcHandlers.delete(ch),
			};
			const unregister = host.registerComputerHostIPC({
				ipcMain: fakeIpcMain,
				manager,
				isAuthorizedSender: (ev) => ev?.trusted === true,
			});
			const approveHandler = ipcHandlers.get(
				shared.COMPUTER_IPC_CHANNELS.approveAndGuide,
			);
			assert.equal(
				shared.COMPUTER_IPC_CHANNELS.approveAndGuide,
				"computer:approveAndGuide",
			);
			assert.ok(
				approveHandler,
				"computer:approveAndGuide IPC must be registered",
			);

			// Untrusted sender MUST be rejected.
			await assert.rejects(
				() =>
					approveHandler(
						{ trusted: false },
						{ requiredPermissions: ["accessibility"] },
					),
				RE_NOT_AUTHORIZED,
			);

			// 1. Backend /v1/desktop/computer/permissions/guide succeeds (guide_opened: true) and refreshes status (zero per-app fields).
			const statusCountBefore = statusBroadcasts.length;
			const res1 = await approveHandler(
				{ trusted: true },
				{
					requiredPermissions: ["accessibility"],
				},
			);
			assert.equal(res1.guideOpened, true);
			assert.equal(res1.guidePermission, "accessibility");
			assert.deepEqual(res1.missingPermissions, ["accessibility"]);
			assert.equal(res1.ready, false);
			assert.equal(companionGuideCalls.length, 0);
			assert.deepEqual(backendBodies[0], {
				required_permissions: ["accessibility"],
			});
			assert.ok(statusBroadcasts.length > statusCountBefore);

			// 2. Backend returns guide_opened: false with missing_permissions -> falls back directly to companion /permissions/guide!
			backendMode = "guide-not-opened";
			const res2 = await approveHandler(
				{ trusted: true },
				{
					requiredPermissions: ["screen_recording"],
				},
			);
			assert.equal(res2.guideOpened, true);
			assert.equal(res2.guidePermission, "screen_recording");
			assert.equal(companionGuideCalls.length, 1);
			assert.deepEqual(companionGuideCalls[0], {
				permission: "screen_recording",
				open: true,
			});

			// 3. Backend 403 / 500 / fetch failure / malformed 2xx payloads -> explicit errorCode/errorMessage, NEVER opens companion guide or leaks raw tokens.
			backendMode = "hard-deny-403";
			const res3 = await approveHandler(
				{ trusted: true },
				{
					requiredPermissions: ["accessibility"],
				},
			);
			assert.equal(res3.status, 403);
			assert.equal(res3.errorCode, "hard_denied_surface");
			assert.equal(res3.guideOpened, false);
			assert.equal(res3.ready, false);
			assert.equal(
				companionGuideCalls.length,
				1,
				"403 refusal MUST NOT fall back to opening companion guide",
			);

			const guideCallsBeforeErrors = companionGuideCalls.length;
			backendMode = "server-500";
			const res500Missing = await approveHandler(
				{ trusted: true },
				{ requiredPermissions: ["accessibility"] },
			);
			assert.equal(res500Missing.ready, false);
			assert.equal(res500Missing.guideOpened, false);
			assert.equal(res500Missing.status, 500);
			assert.equal(res500Missing.errorCode, "policy_store_write_failed");
			assert.ok(res500Missing.errorMessage);
			assert.equal(companionGuideCalls.length, guideCallsBeforeErrors);

			failBackendFetchWithSecret = true;
			const resOffline = await approveHandler(
				{ trusted: true },
				{ requiredPermissions: ["accessibility"] },
			);
			failBackendFetchWithSecret = false;
			assert.equal(resOffline.ready, false);
			assert.equal(resOffline.guideOpened, false);
			assert.equal(resOffline.errorCode, "backend_unreachable");
			assert.ok(resOffline.errorMessage);
			assert.equal(companionGuideCalls.length, guideCallsBeforeErrors);
			assert.equal(
				warnLogs.some((line) => line.includes("SUPER_SECRET_APPROVE_TOKEN")),
				false,
				"R2: warning logs MUST NEVER include raw thrown Error messages/tokens",
			);

			backendMode = "malformed-2xx-text";
			const resMalformedText = await approveHandler(
				{ trusted: true },
				{ requiredPermissions: ["accessibility"] },
			);
			assert.equal(resMalformedText.ready, false);
			assert.equal(resMalformedText.guideOpened, false);
			assert.equal(resMalformedText.errorCode, "invalid_backend_response");
			assert.ok(resMalformedText.errorMessage);
			assert.equal(companionGuideCalls.length, guideCallsBeforeErrors);

			backendMode = "malformed-2xx-schema";
			const resMalformedSchema = await approveHandler(
				{ trusted: true },
				{ requiredPermissions: ["accessibility"] },
			);
			assert.equal(resMalformedSchema.ready, false);
			assert.equal(resMalformedSchema.guideOpened, false);
			assert.equal(resMalformedSchema.errorCode, "invalid_backend_response");
			assert.equal(companionGuideCalls.length, guideCallsBeforeErrors);

			// 4. Standalone fallback when backend relay is unavailable -> opens companion guide directly!
			relayEnabled = false;
			const res4 = await approveHandler(
				{ trusted: true },
				{ requiredPermissions: ["accessibility", "screen_recording"] },
			);
			assert.equal(res4.guideOpened, true);
			assert.equal(res4.guidePermission, "accessibility");
			assert.deepEqual(res4.missingPermissions, [
				"accessibility",
				"screen_recording",
			]);
			assert.equal(companionGuideCalls.length, 2);
			assert.deepEqual(companionGuideCalls[1], {
				permission: "accessibility",
				open: true,
			});

			// 4b. OS-only standalone guide failure -> explicit guide_failed with guideOpened: false!
			companionGuideOpened = false;
			const res4GuideFail = await approveHandler(
				{ trusted: true },
				{ requiredPermissions: ["accessibility"] },
			);
			companionGuideOpened = true;
			assert.equal(res4GuideFail.guideOpened, false);
			assert.equal(res4GuideFail.ready, false);
			assert.equal(res4GuideFail.errorCode, "guide_failed");
			assert.ok(res4GuideFail.errorMessage);

			// A live grant during guide setup must not be overwritten by the older
			// pre-guide denial when the IPC call returns to Settings.
			grantDuringGuide = true;
			const granted = await approveHandler(
				{ trusted: true },
				{ requiredPermissions: ["accessibility"] },
			);
			assert.ok(
				statusBroadcasts.at(-1).capabilities.includes("accessibility_repair"),
			);
			assert.equal(
				statusBroadcasts.at(-1).permissions.accessibility,
				"granted",
			);
			assert.equal(granted.permissions.accessibility, "granted");
			assert.deepEqual(granted.missingPermissions, []);
			assert.equal(granted.ready, true);

			// 5. Once OS permissions flip to granted, standalone check reports ready: true!
			companionPermissions = {
				accessibility: "granted",
				screen_recording: "granted",
				microphone: "granted",
				input: "granted",
			};
			const res5 = await approveHandler(
				{ trusted: true },
				{ requiredPermissions: ["accessibility", "screen_recording"] },
			);
			assert.equal(res5.missingPermissions.length, 0);
			assert.equal(res5.ready, true);

			// 5b. OS-only standalone setup when companion is stopped/offline -> explicit companion_unavailable!
			await manager.stop({ force: true });
			await new Promise((ok) => companionServer.close(ok));
			companionServer = null;
			rmSync(join(configDir, "run", "computer-use", "host.json"), {
				force: true,
			});
			const res5OfflineComp = await approveHandler(
				{ trusted: true },
				{ requiredPermissions: ["accessibility"] },
			);
			assert.equal(res5OfflineComp.guideOpened, false);
			assert.equal(res5OfflineComp.ready, false);
			assert.equal(res5OfflineComp.errorCode, "companion_unavailable");

			unregister();

			// 6. Renderer ComputerPermissionHandoffCard helper checks.
			const parsed = rendererMod.extractComputerPermissionHandoff({
				permission_handoff: {
					kind: "computer_permission_required",
					reason: "os_permission_missing",
					app_id: "com.apple.Notes",
					session_id: "sess-1",
					missing_permissions: ["accessibility", "screen_recording"],
				},
			});
			assert.equal(parsed?.reason, "os_permission_missing");
			assert.deepEqual(parsed?.requiredPermissions, [
				"accessibility",
				"screen_recording",
			]);
			assert.deepEqual(parsed?.missingPermissions, [
				"accessibility",
				"screen_recording",
			]);
			assert.equal(
				rendererMod.extractComputerPermissionHandoff({
					code: "policy_denied",
					permission_handoff: {
						kind: "computer_permission_required",
						reason: "app_approval_required",
						app_id: "com.apple.Notes",
						missing_permissions: [],
					},
				}),
				null,
				"legacy per-app approval handoff must be rejected",
			);
			assert.equal(
				rendererMod.extractComputerPermissionHandoff({ ok: true }),
				null,
			);
			await rendererMod.setLocale("en");
			assert.equal(
				(rendererMod.resolvePermissionCardError(res3) ?? "")
					.toLowerCase()
					.includes("protected for your safety"),
				true,
			);
		});
	} finally {
		if (manager) await manager.stop({ force: true });
		await closeServer(companionServer);
		await closeServer(backendServer);
		cleanupHost();
		cleanupRenderer();
	}
});

test("Skydive Voice Lock: silent bystander drop, quiet short-clip ack, fail-closed notice, and computer:voice-sample IPC", async () => {
	const { shared, host, cleanup: cleanupHost } = await loadModules();
	let manager = null;
	let companionServer = null;
	let backendServer = null;
	try {
		await withTempDir(async (dir) => {
			const configDir = join(dir, "vl-config");
			const runDir = join(configDir, "run", "computer-use");
			mkdirSync(runDir, { recursive: true });
			const instanceId = "88888888-8888-4888-8888-888888888801";
			const sessionKey = "d".repeat(64);

			let companionCapabilities = ["ax", "hud", "voice", "voice_sample"];
			const hudDisplayCalls = [];
			const directAckCalls = [];
			const voiceSampleCalls = [];
			const directEventsQueue = [];
			let nextSeq = 1;
			let parkedWaiter = null;

			const pushDirectEvent = (event) => {
				directEventsQueue.push({
					seq: nextSeq++,
					timestamp: Date.now() / 1000,
					request_id: null,
					binding_id: null,
					text: null,
					audio_b64: null,
					sample_rate: null,
					reason: null,
					shortcut: null,
					delivery_count: null,
					...event,
				});
				if (parkedWaiter) {
					const wake = parkedWaiter;
					parkedWaiter = null;
					wake();
				}
			};

			const sampleWavB64 = Buffer.from(
				"RIFF$\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00\x80>\x00\x00\x00}\x00\x00\x02\x00\x10\x00data\x00\x00\x00\x00",
				"latin1",
			).toString("base64");

			companionServer = createServer((req, res) => {
				const chunks = [];
				req.on("data", (c) => chunks.push(c));
				req.on("end", () => {
					const raw = Buffer.concat(chunks).toString("utf8");
					const env = raw ? JSON.parse(raw) : {};
					if (req.url === "/health") {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								ok: true,
								ready: true,
								proto: 1,
								instance_id: instanceId,
								platform: "darwin",
								arch: "arm64",
								app_version: "0.76.18",
								capabilities: companionCapabilities,
							}),
						);
						return;
					}
					if (req.url === "/status") {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								proto: 1,
								instance_id: instanceId,
								request_id: env.request_id || "r",
								ok: true,
								result: {
									platform: "darwin",
									arch: "arm64",
									app_version: "0.76.18",
									capabilities: companionCapabilities,
									permissions: {
										accessibility: "granted",
										screen_recording: "granted",
										microphone: "granted",
										input: "granted",
									},
									frontmost_app_id: null,
									displays: [],
									active_lease: null,
									listening: true,
									capture_tier: 0,
								},
							}),
						);
						return;
					}
					if (req.url === "/direct/events") {
						const afterSeq = Number(env.params?.after_seq ?? 0);
						const sendReady = () => {
							const pending = directEventsQueue.filter((e) => e.seq > afterSeq);
							res.writeHead(200, { "content-type": "application/json" });
							res.end(
								JSON.stringify({
									proto: 1,
									instance_id: instanceId,
									request_id: env.request_id || "r",
									ok: true,
									result: {
										events: pending,
										latest_seq: nextSeq - 1,
									},
								}),
							);
						};
						if (directEventsQueue.some((e) => e.seq > afterSeq)) {
							sendReady();
							return;
						}
						let settled = false;
						const finish = () => {
							if (settled) return;
							settled = true;
							clearTimeout(timer);
							if (parkedWaiter === finish) {
								parkedWaiter = null;
							}
							if (!res.writableEnded) {
								sendReady();
							}
						};
						const timer = setTimeout(finish, 400);
						parkedWaiter = finish;
						res.on("close", () => {
							settled = true;
							clearTimeout(timer);
							if (parkedWaiter === finish) {
								parkedWaiter = null;
							}
						});
						return;
					}
					if (req.url === "/direct/ack") {
						directAckCalls.push(env.params);
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								proto: 1,
								instance_id: instanceId,
								request_id: env.request_id || "r",
								ok: true,
								result: { ok: true, request_id: env.params?.request_id ?? "" },
							}),
						);
						return;
					}
					if (req.url === "/hud/display") {
						hudDisplayCalls.push(env.params);
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								proto: 1,
								instance_id: instanceId,
								request_id: env.request_id || "r",
								ok: true,
								result: { displayed: true },
							}),
						);
						return;
					}
					if (req.url === "/voice/sample") {
						voiceSampleCalls.push(env.params);
						const action = env.params?.action;
						const result =
							action === "start"
								? { recording: true, sample_id: "sample-coreaudio-1" }
								: action === "stop"
									? {
											recording: false,
											sample_id: env.params?.sample_id ?? "sample-coreaudio-1",
											cancelled: false,
											audio_b64: sampleWavB64,
											sample_rate: 16000,
											duration_ms: 5400,
											peak_rms: 0.145,
										}
									: {
											recording: false,
											sample_id: env.params?.sample_id ?? "sample-coreaudio-1",
											cancelled: true,
										};
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								proto: 1,
								instance_id: instanceId,
								request_id: env.request_id || "r",
								ok: true,
								result,
							}),
						);
						return;
					}
					res.writeHead(200, { "content-type": "application/json" });
					res.end(
						JSON.stringify({
							proto: 1,
							instance_id: instanceId,
							request_id: env.request_id || "r",
							ok: true,
							result: {},
						}),
					);
				});
			});
			await new Promise((ok) => companionServer.listen(0, "127.0.0.1", ok));
			const companionPort = companionServer.address().port;

			let utteranceMode = "filtered";
			backendServer = createServer((req, res) => {
				const chunks = [];
				req.on("data", (c) => chunks.push(c));
				req.on("end", () => {
					if (replyComputerSessionEnsure(req, res, "b1b2c3d4e505")) return;
					if (req.url?.includes("/v1/desktop/sessions/")) {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(JSON.stringify({ result: { messages: [] } }));
						return;
					}
					if (req.url === "/v1/desktop/voice/utterance") {
						if (utteranceMode === "filtered") {
							res.writeHead(422, { "content-type": "application/json" });
							res.end(
								JSON.stringify({
									detail: {
										code: "voice_lock_filtered",
										message: "Only background speech detected.",
										speaker_isolation: {
											mode: "voiceprint",
											applied: true,
											degraded: false,
											outcome: "no_target_speech",
											background_words_filtered: 4,
										},
									},
								}),
							);
							return;
						}
						if (utteranceMode === "insufficient") {
							res.writeHead(422, { "content-type": "application/json" });
							res.end(
								JSON.stringify({
									detail: {
										code: "voice_lock_insufficient_audio",
										message: "Speech too short to verify voice.",
										speaker_isolation: {
											mode: "voiceprint",
											applied: true,
											degraded: false,
											outcome: "insufficient_audio",
										},
									},
								}),
							);
							return;
						}
						if (utteranceMode === "profile_missing") {
							res.writeHead(422, { "content-type": "application/json" });
							res.end(
								JSON.stringify({
									detail: {
										code: "voice_profile_not_found",
										message: '{"raw":"json"}',
									},
								}),
							);
							return;
						}
						if (utteranceMode === "ok_with_isolation") {
							res.writeHead(200, { "content-type": "application/json" });
							res.end(
								JSON.stringify({
									status: 200,
									message: "ok",
									result: {
										text: "Click save",
										admission: { admitted: true },
										speaker_isolation: {
											mode: "voiceprint",
											applied: true,
											degraded: false,
											outcome: "matched",
											background_words_filtered: 2,
										},
									},
								}),
							);
							return;
						}
					}
					res.writeHead(200, { "content-type": "application/json" });
					res.end(JSON.stringify({ result: {} }));
				});
			});
			await new Promise((ok) => backendServer.listen(0, "127.0.0.1", ok));
			const backendPort = backendServer.address().port;

			const fakeCompPath = join(dir, "fake-vl-holder.mjs");
			writeFileSync(
				fakeCompPath,
				`#!${process.execPath}
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const runDir = join(process.env.LOCAL_OPERATOR_CONFIG_DIR, "run", "computer-use");
mkdirSync(runDir, { recursive: true });
writeFileSync(join(runDir, "host.json"), JSON.stringify({
  host: "computer", proto: 1, instance_id: ${JSON.stringify(instanceId)}, pid: process.pid,
  port: ${companionPort}, session_key: ${JSON.stringify(sessionKey)},
  platform: "darwin", arch: "arm64", app_version: "0.76.18",
  bundle_id: "com.local-operator.computer", started_at: Date.now() / 1000,
  heartbeat_at: Date.now() / 1000, capabilities: ${JSON.stringify(companionCapabilities)},
}));
const keepalive = setInterval(() => {}, 60_000);
process.on("SIGTERM", () => { clearInterval(keepalive); process.exit(0); });
`,
				"utf8",
			);
			chmodSync(fakeCompPath, 0o755);

			const voiceLockNotices = [];
			manager = new host.ComputerHostManager({
				platform: "linux",
				arch: process.arch,
				isPackaged: false,
				appRoot: REPO_ROOT,
				resourcesPath: join(REPO_ROOT, "resources"),
				appVersion: "0.76.18",
				home: dir,
				env: {
					LOCAL_OPERATOR_CONFIG_DIR: configDir,
					LOCAL_OPERATOR_COMPUTER_BIN: fakeCompPath,
				},
				getBackendRelay: () => ({
					url: `http://127.0.0.1:${backendPort}`,
					token: "tok-vl-1",
				}),
				getActiveSessionId: () => "b1b2c3d4e505",
				onVoiceLockNotice: (notice) => voiceLockNotices.push(notice),
			});
			assert.equal(await manager.start(), true);

			// 1. relayVoiceUtterance parses speaker_isolation on 200 OK.
			utteranceMode = "ok_with_isolation";
			const okRes = await manager.relayVoiceUtterance({
				sessionId: "b1b2c3d4e505",
				requestId: "11111111-1111-4111-8111-111111111101",
				text: "",
				audioBase64: sampleWavB64,
				sampleRate: 16000,
			});
			assert.equal(okRes.ok, true);
			assert.equal(okRes.speakerIsolation?.outcome, "matched");
			assert.equal(okRes.speakerIsolation?.background_words_filtered, 2);

			// 2. voice_utterance -> 422 voice_lock_filtered: clean ack, ZERO /hud/display, ZERO notice!
			utteranceMode = "filtered";
			pushDirectEvent({
				kind: "voice_utterance",
				request_id: "11111111-1111-4111-8111-111111111102",
				binding_id: "direct-vl-1",
				audio_b64: sampleWavB64,
				sample_rate: 16000,
			});
			await waitUntil(
				() => directAckCalls.length >= 1,
				2000,
				"voice_lock_filtered ack",
			);
			assert.equal(directAckCalls[0].accepted, true);
			assert.equal(directAckCalls[0].error, null);
			assert.equal(directAckCalls[0].partial_transcript, null);
			assert.equal(
				hudDisplayCalls.length,
				0,
				"voice_lock_filtered MUST NEVER call /hud/display",
			);
			assert.equal(voiceLockNotices.length, 0);
			assert.equal(manager.getVoiceLockStats().filteredCount, 1);

			// 3. voice_utterance -> 422 voice_lock_insufficient_audio: clean ack, ZERO /hud/display!
			utteranceMode = "insufficient";
			pushDirectEvent({
				kind: "voice_utterance",
				request_id: "11111111-1111-4111-8111-111111111103",
				binding_id: "direct-vl-1",
				audio_b64: sampleWavB64,
				sample_rate: 16000,
			});
			await waitUntil(
				() => directAckCalls.length >= 2,
				2000,
				"voice_lock_insufficient_audio ack",
			);
			assert.equal(directAckCalls[1].accepted, true);
			assert.equal(directAckCalls[1].error, null);
			assert.equal(
				hudDisplayCalls.length,
				0,
				"voice_lock_insufficient_audio MUST NEVER pop up /hud/display error card",
			);
			assert.equal(voiceLockNotices.length, 0);
			assert.equal(manager.getVoiceLockStats().insufficientAudioCount, 1);

			// 4. voice_utterance -> voice_profile_not_found fails open silently: clean ack, ZERO notice, ZERO /hud/display!
			utteranceMode = "profile_missing";
			pushDirectEvent({
				kind: "voice_utterance",
				request_id: "11111111-1111-4111-8111-111111111104",
				binding_id: "direct-vl-1",
				audio_b64: sampleWavB64,
				sample_rate: 16000,
			});
			await waitUntil(
				() => directAckCalls.length >= 3,
				2000,
				"voice_profile_not_found clean ack",
			);
			assert.equal(directAckCalls[2].accepted, true);
			assert.equal(directAckCalls[2].error, null);
			assert.equal(
				voiceLockNotices.length,
				0,
				"Voice Lock errors MUST NEVER emit a toast notice",
			);
			assert.equal(
				hudDisplayCalls.length,
				0,
				"Voice Lock errors MUST NEVER pop up /hud/display error card",
			);

			// 5. computer:voice-sample IPC handler: trusted sender gate + start/stop/cancel + missing capability rejection.
			const ipcHandlers = new Map();
			const unregister = host.registerComputerHostIPC({
				ipcMain: {
					handle: (ch, fn) => ipcHandlers.set(ch, fn),
					removeHandler: (ch) => ipcHandlers.delete(ch),
				},
				manager,
				isAuthorizedSender: (ev) => ev?.trusted === true,
			});
			const sampleHandler = ipcHandlers.get(
				shared.COMPUTER_IPC_CHANNELS.voiceSample,
			);
			assert.equal(
				shared.COMPUTER_IPC_CHANNELS.voiceSample,
				"computer:voice-sample",
			);
			assert.ok(sampleHandler, "computer:voice-sample IPC must be registered");

			// Untrusted sender MUST be rejected.
			await assert.rejects(
				() => sampleHandler({ trusted: false }, { action: "start" }),
				RE_NOT_AUTHORIZED,
			);

			// Start (clamps excessive maxDurationMs to 15000) -> Stop -> Cancel.
			const started = await sampleHandler(
				{ trusted: true },
				{ action: "start", maxDurationMs: 99_999 },
			);
			assert.equal(started.ok, true);
			assert.equal(started.recording, true);
			assert.equal(started.sampleId, "sample-coreaudio-1");
			assert.equal(voiceSampleCalls[0].max_duration_ms, 15_000);

			const stopped = await sampleHandler(
				{ trusted: true },
				{ action: "stop", sampleId: started.sampleId },
			);
			assert.equal(stopped.ok, true);
			assert.equal(stopped.recording, false);
			assert.equal(stopped.audioB64, sampleWavB64);
			assert.equal(stopped.sampleRate, 16000);
			assert.equal(stopped.durationMs, 5400);
			assert.equal(stopped.peakRms, 0.145);

			const cancelled = await sampleHandler(
				{ trusted: true },
				{ action: "cancel", sampleId: started.sampleId },
			);
			assert.equal(cancelled.ok, true);
			assert.equal(cancelled.cancelled, true);
			assert.equal(voiceSampleCalls.length, 3);

			// Missing "voice_sample" capability -> rejects cleanly with unsupported WITHOUT calling companion /voice/sample!
			companionCapabilities = ["ax", "hud", "voice"];
			await manager.refreshStatus();
			const unsupported = await sampleHandler(
				{ trusted: true },
				{ action: "start" },
			);
			assert.equal(unsupported.ok, false);
			assert.equal(unsupported.errorCode, "unsupported");
			assert.equal(voiceSampleCalls.length, 3);

			unregister();
		});
	} finally {
		if (manager) await manager.stop({ force: true });
		await closeServer(companionServer);
		await closeServer(backendServer);
		cleanupHost();
	}
});

// Minimal RFC 6455 loopback WebSocket test server helper (zero external deps) so
// `computer-host.test.mjs` exercises Electron main's real native WebSocket transport
// end-to-end against `WS /v1/desktop/voice/live`.
function buildWsFrame(opcode, payloadBuf) {
	const len = payloadBuf.length;
	let header;
	if (len < 126) {
		header = Buffer.from([0x80 | opcode, len]);
	} else if (len < 65536) {
		header = Buffer.alloc(4);
		header[0] = 0x80 | opcode;
		header[1] = 126;
		header.writeUInt16BE(len, 2);
	} else {
		header = Buffer.alloc(10);
		header[0] = 0x80 | opcode;
		header[1] = 127;
		header.writeBigUInt64BE(BigInt(len), 2);
	}
	return Buffer.concat([header, payloadBuf]);
}

function encodeVoiceStreamFrame(frameType, payloadBuf) {
	const hdr = Buffer.alloc(5);
	hdr[0] = frameType;
	hdr.writeUInt32BE(payloadBuf.length, 1);
	return Buffer.concat([hdr, payloadBuf]);
}

function attachFakeVoiceLiveWsServer(
	httpServer,
	expectedAuthHeader,
	onConnection,
	options = {},
) {
	const openSockets = new Set();
	httpServer.on("upgrade", async (req, socket) => {
		socket.on("error", () => {});
		const url = new URL(req.url || "/", "http://127.0.0.1");
		if (url.pathname !== "/v1/desktop/voice/live") {
			socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
			socket.destroy();
			return;
		}
		if (req.headers.authorization !== expectedAuthHeader) {
			socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
			socket.destroy();
			return;
		}
		if (options.onBeforeUpgrade) {
			await options.onBeforeUpgrade(req, socket);
			if (socket.destroyed) return;
		}
		const key = req.headers["sec-websocket-key"];
		const accept = createHash("sha1")
			.update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
			.digest("base64");
		socket.write(
			[
				"HTTP/1.1 101 Switching Protocols",
				"Upgrade: websocket",
				"Connection: Upgrade",
				`Sec-WebSocket-Accept: ${accept}`,
				"",
				"",
			].join("\r\n"),
		);
		openSockets.add(socket);
		socket.on("close", () => openSockets.delete(socket));

		let recvBuf = Buffer.alloc(0);
		const conn = {
			url,
			headers: req.headers,
			receivedBinary: [],
			receivedText: [],
			closedByClient: false,
			sendJson(obj) {
				if (socket.destroyed || socket.writableEnded) return;
				socket.write(
					buildWsFrame(0x1, Buffer.from(JSON.stringify(obj), "utf8")),
				);
			},
			closeWithCode(code, reason = "") {
				if (socket.destroyed || socket.writableEnded) return;
				const reasonBuf = Buffer.from(reason, "utf8");
				const payload = Buffer.alloc(2 + reasonBuf.length);
				payload.writeUInt16BE(code, 0);
				reasonBuf.copy(payload, 2);
				socket.write(buildWsFrame(0x8, payload));
				socket.end();
			},
		};

		socket.on("data", (chunk) => {
			recvBuf = Buffer.concat([recvBuf, chunk]);
			while (recvBuf.length >= 2) {
				const b0 = recvBuf[0];
				const b1 = recvBuf[1];
				const opcode = b0 & 0x0f;
				const masked = (b1 & 0x80) !== 0;
				let payloadLen = b1 & 0x7f;
				let offset = 2;
				if (payloadLen === 126) {
					if (recvBuf.length < 4) return;
					payloadLen = recvBuf.readUInt16BE(2);
					offset = 4;
				} else if (payloadLen === 127) {
					if (recvBuf.length < 10) return;
					payloadLen = Number(recvBuf.readBigUInt64BE(2));
					offset = 10;
				}
				const maskLen = masked ? 4 : 0;
				if (recvBuf.length < offset + maskLen + payloadLen) return;
				const maskKey = masked ? recvBuf.subarray(offset, offset + 4) : null;
				const rawPayload = Buffer.from(
					recvBuf.subarray(offset + maskLen, offset + maskLen + payloadLen),
				);
				recvBuf = recvBuf.subarray(offset + maskLen + payloadLen);
				if (maskKey) {
					for (let i = 0; i < rawPayload.length; i += 1) {
						rawPayload[i] ^= maskKey[i & 3];
					}
				}
				if (opcode === 0x2) {
					conn.receivedBinary.push(rawPayload);
					conn.onBinary?.(rawPayload);
				} else if (opcode === 0x1) {
					const text = rawPayload.toString("utf8");
					conn.receivedText.push(text);
					conn.onText?.(text);
				} else if (opcode === 0x8) {
					conn.closedByClient = true;
					conn.closeCode =
						rawPayload.length >= 2 ? rawPayload.readUInt16BE(0) : null;
					conn.onClientClose?.();
					if (!socket.destroyed && !socket.writableEnded) {
						socket.write(buildWsFrame(0x8, rawPayload.subarray(0, 2)));
						socket.end();
					}
				} else if (opcode === 0x9) {
					if (!socket.destroyed && !socket.writableEnded) {
						socket.write(buildWsFrame(0xa, rawPayload));
					}
				}
			}
		});

		onConnection(conn);
	});
	return () => {
		for (const s of openSockets) {
			try {
				s.destroy();
			} catch {}
		}
		openSockets.clear();
	};
}

test("Stage B Voice Lock live bridge: /voice/stream <-> WS /v1/desktop/voice/live, 4501 Stage A fallback, fail-closed error codes, session.flush, and transcript.refused", async () => {
	const { host, cleanup: cleanupHost } = await loadModules();
	const instanceId = "77777777-7777-4777-8777-777777777702";
	const sessionKey = "d".repeat(64);
	const testBearerValue = "unit-test-live-bearer";
	let companionServer = null;
	let backendServer = null;
	let closeAllWs = null;
	let manager = null;

	const voiceToggleCalls = [];
	const voiceStreamCalls = [];
	const hudDisplayCalls = [];
	const utteranceCalls = [];
	const activeStreamResponses = new Set();
	let activeStreamRes = null;
	const wsConnections = [];
	let voiceLockLiveSupported = true;
	let immediateClose4501OnConnect = false;

	try {
		await withTempDir(async (dir) => {
			const configDir = join(dir, "config");
			mkdirSync(configDir, { recursive: true });

			companionServer = createServer((req, res) => {
				const chunks = [];
				req.on("data", (c) => chunks.push(c));
				req.on("end", () => {
					const raw = Buffer.concat(chunks).toString("utf8");
					const env = raw ? JSON.parse(raw) : {};
					if (req.url === "/health") {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								ok: true,
								ready: true,
								proto: 1,
								instance_id: instanceId,
								platform: "darwin",
								arch: "arm64",
								app_version: "0.79.0",
								capabilities: [
									"ax",
									"hud",
									"voice",
									"voice_sample",
									"voice_stream",
								],
							}),
						);
						return;
					}
					if (req.url === "/status") {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								proto: 1,
								instance_id: instanceId,
								request_id: env.request_id || "r",
								ok: true,
								result: {
									platform: "darwin",
									arch: "arm64",
									app_version: "0.79.0",
									capabilities: [
										"ax",
										"hud",
										"voice",
										"voice_sample",
										"voice_stream",
									],
									permissions: {
										accessibility: "granted",
										screen_recording: "granted",
										microphone: "granted",
										input: "granted",
									},
									frontmost_app_id: null,
									displays: [],
									active_lease: null,
									listening: true,
									capture_tier: 0,
								},
							}),
						);
						return;
					}
					if (req.url === "/direct/events") {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								proto: 1,
								instance_id: instanceId,
								request_id: env.request_id || "r",
								ok: true,
								result: { events: [], latest_seq: 0 },
							}),
						);
						return;
					}
					if (req.url === "/voice/toggle") {
						voiceToggleCalls.push({
							params: env.params,
							hasControlKey: Boolean(
								req.headers["x-local-operator-computer-control-key"],
							),
						});
						if (
							env.params?.enabled === false &&
							activeStreamRes &&
							!activeStreamRes.writableEnded
						) {
							// Mimic Swift VoiceCaptureCoordinator.disable() flushing final PCM tail and closing /voice/stream cleanly.
							const tailPayload = Buffer.alloc(8 + 640);
							tailPayload.writeBigUInt64LE(160000n, 0);
							activeStreamRes.write(encodeVoiceStreamFrame(0x01, tailPayload));
							activeStreamRes.end();
							activeStreamRes = null;
						}
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								proto: 1,
								instance_id: instanceId,
								request_id: env.request_id || "r",
								ok: true,
								result: {
									enabled: Boolean(env.params?.enabled),
									session_id: env.session_id || "desktop-ui",
								},
							}),
						);
						return;
					}
					if (req.url === "/voice/stream") {
						voiceStreamCalls.push({
							params: env.params,
							hasControlKey: Boolean(
								req.headers["x-local-operator-computer-control-key"],
							),
							invocationSource: env.invocation_source,
						});
						res.writeHead(200, {
							"content-type": "application/octet-stream",
							"cache-control": "no-store",
						});
						res.flushHeaders();
						activeStreamRes = res;
						activeStreamResponses.add(res);
						res.on("close", () => {
							activeStreamResponses.delete(res);
							if (activeStreamRes === res) activeStreamRes = null;
						});
						return;
					}
					if (req.url === "/hud/display") {
						hudDisplayCalls.push(env.params);
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								proto: 1,
								instance_id: instanceId,
								request_id: env.request_id || "r",
								ok: true,
								result: { displayed: true },
							}),
						);
						return;
					}
					res.writeHead(200, { "content-type": "application/json" });
					res.end(
						JSON.stringify({
							proto: 1,
							instance_id: instanceId,
							request_id: env.request_id || "r",
							ok: true,
							result: {},
						}),
					);
				});
			});
			await new Promise((ok) => companionServer.listen(0, "127.0.0.1", ok));
			const companionPort = companionServer.address().port;

			backendServer = createServer((req, res) => {
				const chunks = [];
				req.on("data", (c) => chunks.push(c));
				req.on("end", () => {
					if (replyComputerSessionEnsure(req, res, "b1b2c3d4e506")) return;
					if (req.url === "/v1/desktop/voice") {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								status: 200,
								message: "ok",
								result: {
									active: {
										session_id: "b1b2c3d4e506",
										enabled_at: Date.now(),
									},
									settings: { max_spoken_chars: 1200 },
									voice_lock_live_supported: voiceLockLiveSupported,
								},
							}),
						);
						return;
					}
					if (req.url?.includes("/v1/desktop/sessions/")) {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(JSON.stringify({ result: { messages: [] } }));
						return;
					}
					if (req.url === "/v1/desktop/voice/utterance") {
						utteranceCalls.push({ url: req.url });
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								status: 200,
								result: { text: "stage a", admission: { admitted: true } },
							}),
						);
						return;
					}
					res.writeHead(200, { "content-type": "application/json" });
					res.end(JSON.stringify({ result: {} }));
				});
			});
			closeAllWs = attachFakeVoiceLiveWsServer(
				backendServer,
				`Bearer ${testBearerValue}`,
				(conn) => {
					wsConnections.push(conn);
					if (immediateClose4501OnConnect) {
						conn.sendJson({
							type: "session.closed",
							reason: "live_transcription_disabled",
							close_code: 4501,
							fallback: "stage_a",
						});
						conn.closeWithCode(4501, "live_transcription_disabled");
						return;
					}
					conn.sendJson({
						type: "session.ready",
						session_id: conn.url.searchParams.get("session_id"),
						live_session_id: `vls_test_${wsConnections.length}`,
						sensitivity: "standard",
						heartbeat_interval_ms: 25000,
						max_duration_secs: 3600,
						resumed: false,
					});
				},
			);
			await new Promise((ok) => backendServer.listen(0, "127.0.0.1", ok));
			const backendPort = backendServer.address().port;

			const fakeCompPath = join(dir, "fake-vl-live-holder.mjs");
			writeFileSync(
				fakeCompPath,
				`#!${process.execPath}
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const runDir = join(process.env.LOCAL_OPERATOR_CONFIG_DIR, "run", "computer-use");
mkdirSync(runDir, { recursive: true });
writeFileSync(join(runDir, "host.json"), JSON.stringify({
  host: "computer", proto: 1, instance_id: ${JSON.stringify(instanceId)}, pid: process.pid,
  port: ${companionPort}, session_key: ${JSON.stringify(sessionKey)},
  platform: "darwin", arch: "arm64", app_version: "0.79.0",
  bundle_id: "com.local-operator.computer", started_at: Date.now() / 1000,
  heartbeat_at: Date.now() / 1000, capabilities: ["ax", "hud", "voice", "voice_sample", "voice_stream"],
}));
const keepalive = setInterval(() => {}, 60_000);
process.on("SIGTERM", () => { clearInterval(keepalive); process.exit(0); });
`,
				"utf8",
			);
			chmodSync(fakeCompPath, 0o755);

			const notices = [];
			const cancelledPlaybackSessions = [];
			manager = new host.ComputerHostManager({
				platform: "linux",
				arch: process.arch,
				isPackaged: false,
				appRoot: REPO_ROOT,
				resourcesPath: join(REPO_ROOT, "resources"),
				appVersion: "0.79.0",
				home: dir,
				env: {
					LOCAL_OPERATOR_CONFIG_DIR: configDir,
					LOCAL_OPERATOR_COMPUTER_BIN: fakeCompPath,
				},
				getBackendRelay: () => ({
					url: `http://127.0.0.1:${backendPort}`,
					token: testBearerValue,
				}),
				getActiveSessionId: () => "b1b2c3d4e506",
				onCancelPlayback: (sid) => cancelledPlaybackSessions.push(sid),
				onVoiceLockNotice: (notice) => notices.push(notice),
				liveFlushDrainMs: 120,
			});
			assert.equal(await manager.start(), true);

			// --- Scenario 1: Happy-path live bridge (/voice/stream <-> WS /v1/desktop/voice/live) ---
			const startLiveRes = await manager.toggleVoice({
				enabled: true,
				bindingId: "direct-live-1",
			});
			assert.equal(startLiveRes.enabled, true);
			assert.equal(startLiveRes.sessionId, "b1b2c3d4e506");
			assert.equal(wsConnections.length, 1);
			assert.equal(voiceStreamCalls.length, 1);
			assert.equal(voiceStreamCalls[0].hasControlKey, true);
			assert.equal(voiceStreamCalls[0].invocationSource, "direct_ui");
			assert.equal(voiceStreamCalls[0].params.stream_mode, true);

			const ws1 = wsConnections[0];
			assert.equal(ws1.url.searchParams.get("session_id"), "b1b2c3d4e506");
			await waitUntil(
				() => manager.getVoiceLockLiveState().liveSessionId === "vls_test_1",
				2000,
				"session.ready handled",
			);

			// Forward 0x02 silence_gap + 0x03 keepalive (loopback only) + 0x01 PCM16 (split across TCP writes).
			const gapFrame = encodeVoiceStreamFrame(
				0x02,
				Buffer.from(
					JSON.stringify({
						type: "audio.silence_gap",
						duration_ms: 5000,
						pcm_offset_samples: 80000,
					}),
					"utf8",
				),
			);
			const keepaliveFrame = encodeVoiceStreamFrame(
				0x03,
				Buffer.from(
					JSON.stringify({ type: "keepalive", ts_ms: Date.now() }),
					"utf8",
				),
			);
			const pcmPayload = Buffer.alloc(8 + 1280);
			pcmPayload.writeBigUInt64LE(80000n, 0);
			pcmPayload.writeInt16LE(1234, 8);
			pcmPayload.writeInt16LE(-2345, 10);
			const pcmFrame = encodeVoiceStreamFrame(0x01, pcmPayload);
			const combined = Buffer.concat([gapFrame, keepaliveFrame, pcmFrame]);
			// Split mid-frame to prove incremental VoiceStreamFrameDecoder reassembly.
			activeStreamRes.write(combined.subarray(0, 17));
			activeStreamRes.write(combined.subarray(17));

			await waitUntil(
				() => ws1.receivedBinary.length === 1 && ws1.receivedText.length === 1,
				2000,
				"PCM binary & silence_gap JSON forwarded to daemon WS",
			);
			const forwardedGap = JSON.parse(ws1.receivedText[0]);
			assert.equal(forwardedGap.type, "audio.silence_gap");
			assert.equal(forwardedGap.duration_ms, 5000);
			assert.equal(forwardedGap.pcm_offset_samples, 80000);
			assert.equal(ws1.receivedBinary[0].length, 8 + 1280);
			assert.equal(ws1.receivedBinary[0].readBigUInt64LE(0), 80000n);
			assert.equal(ws1.receivedBinary[0].readInt16LE(8), 1234);
			assert.equal(ws1.receivedBinary[0].readInt16LE(10), -2345);
			assert.equal(
				ws1.receivedText.some((t) => t.includes("keepalive")),
				false,
				"0x03 keepalive must remain loopback-only and NEVER be forwarded to daemon WS",
			);

			// Status cues: speech_detected cuts playback; filtered_bystander & insufficient_audio stay silent (0 HUD popups!).
			ws1.sendJson({ type: "status", state: "speech_detected", episode_id: 1 });
			ws1.sendJson({ type: "status", state: "verifying", episode_id: 1 });
			ws1.sendJson({
				type: "status",
				state: "filtered_bystander",
				episode_id: 1,
			});
			ws1.sendJson({
				type: "status",
				state: "insufficient_audio",
				episode_id: 2,
			});
			ws1.sendJson({
				type: "session.reconnecting",
				reason: "server_shutdown",
				close_code: 1012,
				attempt: 1,
			});
			await waitUntil(
				() =>
					cancelledPlaybackSessions.length === 1 &&
					manager.getVoiceLockStats().filteredCount === 1 &&
					manager.getVoiceLockStats().insufficientAudioCount === 1,
				2000,
				"status cues updated",
			);
			assert.equal(hudDisplayCalls.length, 0);
			assert.equal(notices.length, 0);

			// transcript.admitted displays assistant answer (NEVER user's own transcript!).
			ws1.sendJson({
				type: "transcript.admitted",
				segment_seq: 1,
				episode_id: 1,
				text: "Check my calendar",
				path: "radient_voice_lock_live",
				admission: { response: "You have two meetings this afternoon." },
				speaker_isolation: { mode: "voiceprint", outcome: "matched" },
			});
			await waitUntil(
				() => hudDisplayCalls.length >= 1,
				2000,
				"assistant reply shown on HUD",
			);
			assert.equal(
				hudDisplayCalls[0].text,
				"You have two meetings this afternoon.",
			);

			// transcript.refused (V7/V13 approval_pending) shows refusal sentence with state=paused, keeps listening!
			ws1.sendJson({
				type: "transcript.refused",
				segment_seq: 2,
				episode_id: 1,
				status: 409,
				code: "approval_pending",
				text: "Approve or deny the pending action card directly before speaking.",
			});
			await waitUntil(
				() => hudDisplayCalls.length >= 2,
				2000,
				"transcript.refused approval_pending shown on HUD",
			);
			assert.equal(hudDisplayCalls[1].state, "paused");
			assert.match(hudDisplayCalls[1].text, RE_APPROVE_OR_DENY);
			assert.equal(manager.getVoiceLockLiveState().mode, "live");

			// Stopping continuous listening disables companion first, flushes tail PCM, sends session.flush, and closes WS 1000!
			const stopLiveRes = await manager.toggleVoice({
				enabled: false,
				bindingId: "direct-live-1",
			});
			assert.equal(stopLiveRes.enabled, false);
			await waitUntil(
				() =>
					ws1.receivedText.some(
						(t) => JSON.parse(t).type === "session.flush",
					) && ws1.closedByClient,
				2000,
				"session.flush sent and WS closed cleanly",
			);
			assert.equal(
				ws1.receivedBinary.length,
				2,
				"Final flushed tail PCM chunk must reach daemon WS BEFORE session.flush",
			);
			assert.equal(ws1.receivedBinary[1].readBigUInt64LE(0), 160000n);
			assert.equal(notices.length, 0);

			// --- Scenario 2a: Mid-session 4501 (live_transcription_disabled) seamlessly falls back to Stage A ---
			voiceToggleCalls.length = 0;
			hudDisplayCalls.length = 0;
			const startFallbackRes = await manager.toggleVoice({
				enabled: true,
				bindingId: "direct-live-4501",
			});
			assert.equal(startFallbackRes.enabled, true);
			const ws2 = wsConnections[wsConnections.length - 1];
			ws2.sendJson({
				type: "session.closed",
				reason: "live_transcription_disabled",
				close_code: 4501,
				fallback: "stage_a",
			});
			ws2.closeWithCode(4501, "live_transcription_disabled");

			await waitUntil(
				() =>
					manager.getVoiceLockLiveState().mode === "stage_a_fallback" &&
					voiceToggleCalls.some(
						(c) => c.params.enabled === true && c.params.stream_mode === false,
					),
				2000,
				"4501 triggers seamless Stage A fallback",
			);
			assert.equal(
				notices.length,
				0,
				"4501 Stage A fallback MUST NOT emit a fail-closed error notice",
			);
			assert.equal(
				hudDisplayCalls.length,
				0,
				"4501 Stage A fallback MUST NOT display an error card on HUD",
			);

			// --- Scenario 2b: Startup 4501 right on WS accept immediately falls back to Stage A ---
			voiceToggleCalls.length = 0;
			immediateClose4501OnConnect = true;
			const startImmediate4501 = await manager.toggleVoice({
				enabled: true,
				bindingId: "direct-live-startup-4501",
			});
			immediateClose4501OnConnect = false;
			assert.equal(startImmediate4501.enabled, true);
			await waitUntil(
				() =>
					manager.getVoiceLockLiveState().mode === "stage_a_fallback" &&
					voiceToggleCalls.some(
						(c) => c.params.enabled === true && c.params.stream_mode === false,
					),
				2000,
				"startup 4501 falls back to Stage A",
			);
			assert.equal(notices.length, 0);

			// --- Scenario 3: Fail-open Stage A fallback on EVERY Voice Lock / live-service error close code ---
			const failOpenCases = [
				{ closeCode: 4402, reason: "insufficient_credits" },
				{ closeCode: 4403, reason: "personal_auth_required" },
				{ closeCode: 4403, reason: "profile_deleted" },
				{ closeCode: 4404, reason: "voice_profile_not_found" },
				{ closeCode: 4409, reason: "voice_profile_recalibration_required" },
				{ closeCode: 4429, reason: "stream_limit_reached" },
				{ closeCode: 4503, reason: "isolation_unavailable" },
				{ closeCode: 4503, reason: "isolation_unacknowledged" },
				{ closeCode: 4400, reason: "protocol_error" },
			];

			for (const fc of failOpenCases) {
				voiceToggleCalls.length = 0;
				notices.length = 0;
				hudDisplayCalls.length = 0;
				const wsCountBefore = wsConnections.length;

				const resLive = await manager.toggleVoice({
					enabled: true,
					bindingId: `direct-fo-${fc.closeCode}-${fc.reason}`,
				});
				assert.equal(resLive.enabled, true);
				assert.equal(wsConnections.length, wsCountBefore + 1);
				const conn = wsConnections[wsConnections.length - 1];

				conn.sendJson({
					type: "session.closed",
					reason: fc.reason,
					close_code: fc.closeCode,
					fallback: null,
				});
				conn.closeWithCode(fc.closeCode, fc.reason);

				await waitUntil(
					() =>
						manager.getVoiceLockLiveState().mode === "stage_a_fallback" &&
						voiceToggleCalls.some(
							(c) =>
								c.params.enabled === true && c.params.stream_mode === false,
						),
					2000,
					`fail-open Stage A fallback for ${fc.closeCode} (${fc.reason})`,
				);
				assert.equal(
					notices.length,
					0,
					`Close code ${fc.closeCode} (${fc.reason}) MUST NEVER emit a Voice Lock toast notice`,
				);
				assert.equal(
					hudDisplayCalls.length,
					0,
					`Close code ${fc.closeCode} (${fc.reason}) MUST NEVER show a HUD error card`,
				);
				assert.equal(
					voiceToggleCalls.some((c) => c.params.enabled === false),
					false,
					`Close code ${fc.closeCode} (${fc.reason}) MUST NOT turn off the microphone`,
				);
				assert.equal(
					wsConnections.length,
					wsCountBefore + 1,
					`Close code ${fc.closeCode} (${fc.reason}) MUST NOT silently retry live WS forever`,
				);
			}

			// --- Scenario 4: voice_lock_live_supported === false stays on Stage A without dialing WS ---
			voiceLockLiveSupported = false;
			voiceToggleCalls.length = 0;
			const wsCountBeforeStageA = wsConnections.length;
			const streamCountBeforeStageA = voiceStreamCalls.length;
			const stageAOnlyRes = await manager.toggleVoice({
				enabled: true,
				bindingId: "direct-stage-a-only",
			});
			assert.equal(stageAOnlyRes.enabled, true);
			assert.equal(wsConnections.length, wsCountBeforeStageA);
			assert.equal(voiceStreamCalls.length, streamCountBeforeStageA);
			assert.equal(voiceToggleCalls.length, 1);
			assert.equal(voiceToggleCalls[0].params.enabled, true);
		});
	} finally {
		if (manager) await manager.stop({ force: true });
		for (const r of activeStreamResponses) {
			try {
				r.end();
			} catch {}
		}
		closeAllWs?.();
		await closeServer(companionServer);
		await closeServer(backendServer);
		cleanupHost();
	}
});

const RE_CALIBRATION_IN_PROGRESS = /^calibration_in_progress:/;

test("Stage B Wave 1 regressions: stream errors fail-closed (BLOCKER-2), flushed transcripts delivered (MAJOR-1), stop-during-start clean (MAJOR-2), 409 code preserved (MAJOR-3), 4501 fallback:null (MINOR-3), fast hideHud (MINOR-2)", async () => {
	const { host, cleanup: cleanupHost } = await loadModules();
	const instanceId = "77777777-7777-4777-8777-777777777703";
	const sessionKey = "e".repeat(64);
	const testBearerValue = "unit-test-live-w1-bearer";
	let companionServer = null;
	let backendServer = null;
	let closeAllWs = null;
	let manager = null;

	const voiceToggleCalls = [];
	const hudDisplayCalls = [];
	const hudHideCalls = [];
	const activeStreamResponses = new Set();
	let activeStreamRes = null;
	let streamHandlerOverride = null;
	let upgradeHoldGate = null;
	const wsConnections = [];

	try {
		await withTempDir(async (dir) => {
			const configDir = join(dir, "config");
			mkdirSync(configDir, { recursive: true });

			companionServer = createServer((req, res) => {
				const chunks = [];
				req.on("data", (c) => chunks.push(c));
				req.on("end", () => {
					const raw = Buffer.concat(chunks).toString("utf8");
					const env = raw ? JSON.parse(raw) : {};
					if (req.url === "/health") {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								ok: true,
								ready: true,
								proto: 1,
								instance_id: instanceId,
								platform: "darwin",
								arch: "arm64",
								app_version: "0.79.0",
								capabilities: [
									"ax",
									"hud",
									"voice",
									"voice_sample",
									"voice_stream",
								],
							}),
						);
						return;
					}
					if (req.url === "/status") {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								proto: 1,
								instance_id: instanceId,
								request_id: env.request_id || "r",
								ok: true,
								result: {
									platform: "darwin",
									arch: "arm64",
									app_version: "0.79.0",
									capabilities: [
										"ax",
										"hud",
										"voice",
										"voice_sample",
										"voice_stream",
									],
									permissions: {
										accessibility: "granted",
										screen_recording: "granted",
										microphone: "granted",
										input: "granted",
									},
									frontmost_app_id: null,
									displays: [],
									active_lease: null,
									listening: true,
									capture_tier: 0,
								},
							}),
						);
						return;
					}
					if (req.url === "/direct/events") {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								proto: 1,
								instance_id: instanceId,
								request_id: env.request_id || "r",
								ok: true,
								result: { events: [], latest_seq: 0 },
							}),
						);
						return;
					}
					if (req.url === "/voice/toggle") {
						voiceToggleCalls.push({ params: env.params });
						if (
							env.params?.enabled === false &&
							activeStreamRes &&
							!activeStreamRes.writableEnded
						) {
							activeStreamRes.end();
							activeStreamRes = null;
						}
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								proto: 1,
								instance_id: instanceId,
								request_id: env.request_id || "r",
								ok: true,
								result: {
									enabled: Boolean(env.params?.enabled),
									session_id: env.session_id || "desktop-ui",
								},
							}),
						);
						return;
					}
					if (req.url === "/voice/stream") {
						if (streamHandlerOverride) {
							const handler = streamHandlerOverride;
							streamHandlerOverride = null;
							handler(req, res, env);
							return;
						}
						res.writeHead(200, {
							"content-type": "application/octet-stream",
							"cache-control": "no-store",
						});
						res.flushHeaders();
						activeStreamRes = res;
						activeStreamResponses.add(res);
						res.on("close", () => {
							activeStreamResponses.delete(res);
							if (activeStreamRes === res) activeStreamRes = null;
						});
						return;
					}
					if (req.url === "/hud/display") {
						hudDisplayCalls.push(env.params);
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								proto: 1,
								instance_id: instanceId,
								request_id: env.request_id || "r",
								ok: true,
								result: { displayed: true },
							}),
						);
						return;
					}
					if (req.url === "/hud/hide") {
						hudHideCalls.push(env.params);
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								proto: 1,
								instance_id: instanceId,
								request_id: env.request_id || "r",
								ok: true,
								result: { visible: false },
							}),
						);
						return;
					}
					res.writeHead(200, { "content-type": "application/json" });
					res.end(
						JSON.stringify({
							proto: 1,
							instance_id: instanceId,
							request_id: env.request_id || "r",
							ok: true,
							result: {},
						}),
					);
				});
			});
			await new Promise((ok) => companionServer.listen(0, "127.0.0.1", ok));
			const companionPort = companionServer.address().port;

			backendServer = createServer((req, res) => {
				const chunks = [];
				req.on("data", (c) => chunks.push(c));
				req.on("end", () => {
					if (replyComputerSessionEnsure(req, res, "b1b2c3d4e507")) return;
					if (req.url === "/v1/desktop/voice") {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								status: 200,
								message: "ok",
								result: {
									active: {
										session_id: "b1b2c3d4e507",
										enabled_at: Date.now(),
									},
									settings: { max_spoken_chars: 1200 },
									voice_lock_live_supported: true,
								},
							}),
						);
						return;
					}
					if (req.url?.includes("/v1/desktop/sessions/")) {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(JSON.stringify({ result: { messages: [] } }));
						return;
					}
					res.writeHead(200, { "content-type": "application/json" });
					res.end(JSON.stringify({ result: {} }));
				});
			});
			closeAllWs = attachFakeVoiceLiveWsServer(
				backendServer,
				`Bearer ${testBearerValue}`,
				(conn) => {
					wsConnections.push(conn);
					conn.sendJson({
						type: "session.ready",
						session_id: conn.url.searchParams.get("session_id"),
						live_session_id: `vls_w1_${wsConnections.length}`,
						sensitivity: "standard",
						heartbeat_interval_ms: 25000,
						max_duration_secs: 3600,
						resumed: false,
					});
				},
				{
					onBeforeUpgrade: async () => {
						if (upgradeHoldGate) {
							const gate = upgradeHoldGate;
							upgradeHoldGate = null;
							gate.onArrived();
							await gate.releasePromise;
						}
					},
				},
			);
			await new Promise((ok) => backendServer.listen(0, "127.0.0.1", ok));
			const backendPort = backendServer.address().port;

			const fakeCompPath = join(dir, "fake-vl-w1-holder.mjs");
			writeFileSync(
				fakeCompPath,
				`#!${process.execPath}
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const runDir = join(process.env.LOCAL_OPERATOR_CONFIG_DIR, "run", "computer-use");
mkdirSync(runDir, { recursive: true });
writeFileSync(join(runDir, "host.json"), JSON.stringify({
  host: "computer", proto: 1, instance_id: ${JSON.stringify(instanceId)}, pid: process.pid,
  port: ${companionPort}, session_key: ${JSON.stringify(sessionKey)},
  platform: "darwin", arch: "arm64", app_version: "0.79.0",
  bundle_id: "com.local-operator.computer", started_at: Date.now() / 1000,
  heartbeat_at: Date.now() / 1000, capabilities: ["ax", "hud", "voice", "voice_sample", "voice_stream"],
}));
const keepalive = setInterval(() => {}, 60_000);
process.on("SIGTERM", () => { clearInterval(keepalive); process.exit(0); });
`,
				"utf8",
			);
			chmodSync(fakeCompPath, 0o755);

			const notices = [];
			manager = new host.ComputerHostManager({
				platform: "linux",
				arch: process.arch,
				isPackaged: false,
				appRoot: REPO_ROOT,
				resourcesPath: join(REPO_ROOT, "resources"),
				appVersion: "0.79.0",
				home: dir,
				env: {
					LOCAL_OPERATOR_CONFIG_DIR: configDir,
					LOCAL_OPERATOR_COMPUTER_BIN: fakeCompPath,
				},
				getBackendRelay: () => ({
					url: `http://127.0.0.1:${backendPort}`,
					token: testBearerValue,
				}),
				getActiveSessionId: () => "b1b2c3d4e507",
				onVoiceLockNotice: (notice) => notices.push(notice),
				liveFlushDrainMs: 600,
			});
			assert.equal(await manager.start(), true);

			// --- BLOCKER-2a: Corrupt /voice/stream frame (0xff) closes daemon WS & fails open to Stage A silently ---
			voiceToggleCalls.length = 0;
			notices.length = 0;
			hudDisplayCalls.length = 0;
			const corruptStart = await manager.toggleVoice({
				enabled: true,
				bindingId: "w1-corrupt-frame",
			});
			assert.equal(corruptStart.enabled, true);
			const corruptConn = wsConnections[wsConnections.length - 1];
			assert.ok(activeStreamRes);
			// Write invalid frame type 0xff (len 4) onto /voice/stream.
			activeStreamRes.write(
				Buffer.from([0xff, 0x00, 0x00, 0x00, 0x04, 1, 2, 3, 4]),
			);
			await waitUntil(
				() =>
					corruptConn.closedByClient &&
					manager.getVoiceLockLiveState().mode === "stage_a_fallback" &&
					voiceToggleCalls.some(
						(c) => c.params.enabled === true && c.params.stream_mode === false,
					),
				2000,
				"corrupt /voice/stream frame closes daemon WS and falls open to Stage A",
			);
			assert.equal(notices.length, 0);
			assert.equal(hudDisplayCalls.length, 0);

			// --- BLOCKER-2b: Abrupt companion TCP drop closes daemon WS & fails open to Stage A silently ---
			voiceToggleCalls.length = 0;
			notices.length = 0;
			hudDisplayCalls.length = 0;
			const tcpDropStart = await manager.toggleVoice({
				enabled: true,
				bindingId: "w1-tcp-drop",
			});
			assert.equal(tcpDropStart.enabled, true);
			const tcpDropConn = wsConnections[wsConnections.length - 1];
			assert.ok(activeStreamRes);
			// Write one valid keepalive frame first so body stream is active, then drop TCP abruptly.
			activeStreamRes.write(
				encodeVoiceStreamFrame(
					0x03,
					Buffer.from(
						JSON.stringify({ type: "keepalive", ts_ms: Date.now() }),
						"utf8",
					),
				),
			);
			await new Promise((r) => setTimeout(r, 20));
			activeStreamRes.socket.destroy();
			await waitUntil(
				() =>
					tcpDropConn.closedByClient &&
					manager.getVoiceLockLiveState().mode === "stage_a_fallback" &&
					voiceToggleCalls.some(
						(c) => c.params.enabled === true && c.params.stream_mode === false,
					),
				2000,
				"abrupt /voice/stream TCP drop closes daemon WS and falls open to Stage A",
			);
			assert.equal(notices.length, 0);
			assert.equal(hudDisplayCalls.length, 0);

			// --- MAJOR-1: Final flushed transcript.admitted arriving during session.flush drain is delivered ---
			hudDisplayCalls.length = 0;
			notices.length = 0;
			const flushStart = await manager.toggleVoice({
				enabled: true,
				bindingId: "w1-flush-admit",
			});
			assert.equal(flushStart.enabled, true);
			const flushConn = wsConnections[wsConnections.length - 1];
			flushConn.onText = (text) => {
				const msg = JSON.parse(text);
				if (msg.type === "session.flush") {
					flushConn.sendJson({
						type: "transcript.admitted",
						segment_seq: 9,
						episode_id: 9,
						text: "what is the build status",
						path: "radient_voice_lock_live",
						admission: {
							admitted: true,
							assistant_reply: "Flushed final answer from live stop.",
						},
						speaker_isolation: { isolated: true },
					});
					flushConn.sendJson({
						type: "session.closed",
						reason: "normal",
						close_code: 1000,
						fallback: null,
					});
					flushConn.closeWithCode(1000, "normal");
				}
			};
			const flushStop = await manager.toggleVoice({
				enabled: false,
				bindingId: "w1-flush-admit",
			});
			assert.equal(flushStop.enabled, false);
			await waitUntil(
				() =>
					hudDisplayCalls.some(
						(h) => h.text === "Flushed final answer from live stop.",
					),
				2000,
				"flushed transcript.admitted during session.flush must render on HUD",
			);
			assert.equal(manager.getVoiceLockLiveState().mode, "idle");

			// --- MAJOR-2a: Concurrent stop during WS handshake exits cleanly (no false fail-closed) ---
			notices.length = 0;
			hudDisplayCalls.length = 0;
			const failClosedBeforeWindowA =
				manager.getVoiceLockStats().failClosedCount;
			let markUpgradeArrived = null;
			let releaseUpgrade = null;
			const upgradeArrivedPromise = new Promise((r) => {
				markUpgradeArrived = r;
			});
			upgradeHoldGate = {
				onArrived: () => markUpgradeArrived?.(),
				releasePromise: new Promise((r) => {
					releaseUpgrade = r;
				}),
			};
			const startWindowAPromise = manager.toggleVoice({
				enabled: true,
				bindingId: "w1-stop-during-ws",
			});
			await upgradeArrivedPromise;
			const stopWindowARes = await manager.toggleVoice({
				enabled: false,
				bindingId: "w1-stop-during-ws",
			});
			releaseUpgrade?.();
			const startWindowARes = await startWindowAPromise;
			assert.equal(stopWindowARes.enabled, false);
			assert.equal(startWindowARes.enabled, false);
			assert.equal(manager.getVoiceLockLiveState().mode, "idle");
			assert.equal(
				manager.getVoiceLockStats().failClosedCount,
				failClosedBeforeWindowA,
				"stopping during WS handshake must never increment failClosedCount",
			);
			assert.equal(
				notices.length,
				0,
				"no false error toast on normal stop during handshake",
			);
			assert.equal(
				hudDisplayCalls.length,
				0,
				"no false HUD error card on normal stop during handshake",
			);

			// --- MAJOR-2b: Concurrent stop during POST /voice/stream fetch exits cleanly (no AbortError throw) ---
			notices.length = 0;
			hudDisplayCalls.length = 0;
			const failClosedBeforeWindowB =
				manager.getVoiceLockStats().failClosedCount;
			let markStreamArrived = null;
			let heldStreamRes = null;
			const streamArrivedPromise = new Promise((r) => {
				markStreamArrived = r;
			});
			streamHandlerOverride = (_req, res) => {
				heldStreamRes = res;
				markStreamArrived?.();
				// Deliberately hold headers until client aborts on concurrent stop.
			};
			const startWindowBPromise = manager.toggleVoice({
				enabled: true,
				bindingId: "w1-stop-during-fetch",
			});
			await streamArrivedPromise;
			const stopWindowBRes = await manager.toggleVoice({
				enabled: false,
				bindingId: "w1-stop-during-fetch",
			});
			const startWindowBRes = await startWindowBPromise;
			try {
				heldStreamRes?.destroy();
			} catch {}
			assert.equal(stopWindowBRes.enabled, false);
			assert.equal(startWindowBRes.enabled, false);
			assert.equal(manager.getVoiceLockLiveState().mode, "idle");
			assert.equal(
				manager.getVoiceLockStats().failClosedCount,
				failClosedBeforeWindowB,
			);
			assert.equal(notices.length, 0);

			// --- MAJOR-3: Companion HTTP 409 calibration_in_progress preserves exact error code & closes WS ---
			const wsCountBefore409 = wsConnections.length;
			streamHandlerOverride = (_req, res, env) => {
				res.writeHead(409, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						proto: 1,
						instance_id: instanceId,
						request_id: env.request_id || "r",
						ok: false,
						error: {
							code: "calibration_in_progress",
							message: "Calibration sample active.",
							retryable: false,
						},
					}),
				);
			};
			await assert.rejects(
				() =>
					manager.toggleVoice({
						enabled: true,
						bindingId: "w1-409-calibration",
					}),
				(err) => {
					assert.match(err.message, RE_CALIBRATION_IN_PROGRESS);
					assert.equal(
						err.message.includes("host_unavailable"),
						false,
						`409 error code must not be mangled into host_unavailable: ${err.message}`,
					);
					return true;
				},
			);
			assert.equal(wsConnections.length, wsCountBefore409 + 1);
			await waitUntil(
				() => wsConnections[wsConnections.length - 1].closedByClient,
				2000,
				"companion 409 must close opened daemon WS cleanly",
			);
			assert.equal(manager.getVoiceLockLiveState().mode, "idle");

			// --- MINOR-3: session.closed 4501 even with fallback:null fails open cleanly to Stage A ---
			voiceToggleCalls.length = 0;
			notices.length = 0;
			hudDisplayCalls.length = 0;
			const start4501Null = await manager.toggleVoice({
				enabled: true,
				bindingId: "w1-4501-null-fallback",
			});
			assert.equal(start4501Null.enabled, true);
			const conn4501Null = wsConnections[wsConnections.length - 1];
			conn4501Null.sendJson({
				type: "session.closed",
				reason: "live_transcription_disabled",
				close_code: 4501,
				fallback: null,
			});
			conn4501Null.closeWithCode(4501, "live_transcription_disabled");
			await waitUntil(
				() =>
					manager.getVoiceLockLiveState().mode === "stage_a_fallback" &&
					voiceToggleCalls.some(
						(c) => c.params.enabled === true && c.params.stream_mode === false,
					),
				2000,
				"4501 with fallback:null fails open to Stage A silently",
			);
			assert.equal(notices.length, 0);
			assert.equal(hudDisplayCalls.length, 0);

			// --- MINOR-2: hideHud tears down live bridge immediately without 600 ms flush stall ---
			hudHideCalls.length = 0;
			const startHide = await manager.toggleVoice({
				enabled: true,
				bindingId: "w1-fast-hide",
			});
			assert.equal(startHide.enabled, true);
			const hideConn = wsConnections[wsConnections.length - 1];
			const hideStartMs = Date.now();
			const hideRes = await manager.hideHud("w1-fast-hide");
			const hideElapsedMs = Date.now() - hideStartMs;
			assert.equal(hideRes.visible, false);
			assert.equal(hudHideCalls.length, 1);
			assert.ok(
				hideElapsedMs < 400,
				`hideHud should not block on 600 ms flush drain (took ${hideElapsedMs} ms)`,
			);
			await waitUntil(
				() => hideConn.closedByClient,
				2000,
				"hideHud must close daemon WS promptly",
			);
			assert.equal(manager.getVoiceLockLiveState().mode, "idle");
		});
	} finally {
		if (manager) await manager.stop({ force: true });
		for (const r of activeStreamResponses) {
			try {
				r.end();
			} catch {}
		}
		closeAllWs?.();
		await closeServer(companionServer);
		await closeServer(backendServer);
		cleanupHost();
	}
});

/**
 * Round 2 harness: a companion that advertises `voice_host_routing`, so main routes
 * Pill mic presses, relays live cues over `/voice/cue`, and sends endings as codes.
 * `/direct/events` is a real long-poll here (held until an event is pushed), because
 * the routing declaration and the `voice_toggle` request both travel on it.
 */
async function startLiveRound2Harness(host, dir, bearer, options = {}) {
	const instanceId = "77777777-7777-4777-8777-777777777704";
	const sessionKey = "f".repeat(64);
	const capabilities = options.capabilities ?? [
		"ax",
		"hud",
		"voice",
		"voice_sample",
		"voice_stream",
		"voice_host_routing",
		...(options.legacyFallback ? [] : ["voice_discard_live_prefix"]),
		...(options.reviewDraft ? ["voice_review_draft"] : []),
	];
	const h = {
		liveSupported: options.liveSupported ?? true,
		noRelay: options.noRelay ?? false,
		upgradeHoldGate: null,
		warns: [],
		info: [],
		interrupts: 0,
		workerStops: [],
		steers: [],
		ackOk: true,
		eventPolls: [],
		ackCalls: [],
		voiceToggleCalls: [],
		streamRequests: [],
		cueCalls: [],
		hudDisplayCalls: [],
		hudHideCalls: [],
		voiceProbeCount: 0,
		activeVoiceSlotSessionId: null,
		voiceSlotCalls: [],
		voiceSlotHandler: null,
		ensureCalls: [],
		order: [],
		hudShowCalls: [],
		wsConnections: [],
		notices: [],
		cancelPlaybackCalls: 0,
		activeStreamRes: null,
		streamHandlerOverride: null,
		onWsConnection: null,
	};
	let nextSeq = 1;
	const pendingEvents = [];
	const parkedPolls = new Set();
	h.delivery = [];
	const reply = (res, env, result) => {
		res.writeHead(200, { "content-type": "application/json" });
		res.end(
			JSON.stringify({
				proto: 1,
				instance_id: instanceId,
				request_id: env.request_id || "r",
				ok: true,
				result,
			}),
		);
	};
	const flushPolls = () => {
		for (const parked of [...parkedPolls]) parked();
	};
	h.pushEvent = (fields) => {
		const event = {
			seq: nextSeq++,
			request_id: null,
			binding_id: null,
			text: null,
			audio_b64: null,
			sample_rate: null,
			reason: null,
			shortcut: null,
			delivery_count: null,
			timestamp: Date.now() / 1000,
			...fields,
		};
		if (event.kind === "voice_toggle") {
			event.voice_capture = {
				request_id: event.request_id,
				binding_id: event.binding_id,
				generation: `press-${event.seq}`,
			};
		}
		pendingEvents.push(event);
		flushPolls();
		return event;
	};

	const companionServer = createServer((req, res) => {
		const chunks = [];
		req.on("data", (c) => chunks.push(c));
		req.on("end", () => {
			const raw = Buffer.concat(chunks).toString("utf8");
			const env = raw ? JSON.parse(raw) : {};
			const params = env.params ?? {};
			if (req.url === "/health") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						ok: true,
						ready: true,
						proto: 1,
						instance_id: instanceId,
						platform: "darwin",
						arch: "arm64",
						app_version: "0.79.0",
						capabilities,
					}),
				);
				return;
			}
			if (req.url === "/status") {
				reply(res, env, {
					platform: "darwin",
					arch: "arm64",
					app_version: "0.79.0",
					capabilities,
					permissions: {
						accessibility: "granted",
						screen_recording: "granted",
						microphone: "granted",
						input: "granted",
					},
					frontmost_app_id: null,
					displays: [],
					active_lease: null,
					listening: true,
					capture_tier: 0,
				});
				return;
			}
			if (req.url === "/direct/events") {
				h.eventPolls.push(params);
				const answer = () => {
					parkedPolls.delete(answer);
					clearTimeout(timer);
					if (res.writableEnded || res.destroyed) return;
					const afterSeq = params.after_seq ?? 0;
					const events = pendingEvents.filter((e) => e.seq > afterSeq);
					reply(res, env, {
						events,
						latest_seq: nextSeq - 1,
						local_voice_capture:
							params.wait_ms === 0 ? h.localCapture : undefined,
					});
				};
				const timer = setTimeout(answer, Math.min(params.wait_ms ?? 0, 1500));
				res.on("close", () => {
					parkedPolls.delete(answer);
					clearTimeout(timer);
				});
				if (pendingEvents.some((e) => e.seq > (params.after_seq ?? 0))) {
					answer();
				} else {
					parkedPolls.add(answer);
				}
				return;
			}
			if (req.url === "/direct/ack") {
				h.ackCalls.push(params);
				reply(
					res,
					env,
					h.ackOverride?.(params) ?? {
						ok: h.ackOk,
						request_id: params.request_id,
						voice_claim:
							h.ackOk && params.accepted ? params.voice_capture : undefined,
					},
				);
				return;
			}
			if (req.url === "/voice/toggle") {
				h.voiceToggleCalls.push(params);
				if (h.voiceToggleOverride?.(params, res)) return;
				if (h.holdDisable && !params.enabled) {
					h.holdDisable(() => reply(res, env, { enabled: false }));
					return;
				}
				if (
					params.enabled === false &&
					h.activeStreamRes &&
					!h.activeStreamRes.writableEnded
				) {
					h.activeStreamRes.end();
					h.activeStreamRes = null;
				}
				reply(res, env, {
					enabled: Boolean(params.enabled),
					session_id: env.session_id || "desktop-ui",
				});
				return;
			}
			if (req.url === "/voice/stream") {
				h.streamRequests.push(params);
				h.order.push("capture");
				const open = () => {
					res.writeHead(200, {
						"content-type": "application/octet-stream",
						"cache-control": "no-store",
					});
					res.flushHeaders();
					h.activeStreamRes = res;
					res.on("close", () => {
						if (h.activeStreamRes === res) h.activeStreamRes = null;
					});
				};
				if (h.streamHandlerOverride) {
					const handler = h.streamHandlerOverride;
					h.streamHandlerOverride = null;
					handler(open, res);
					return;
				}
				open();
				return;
			}
			if (req.url === "/voice/cue") {
				h.cueCalls.push(params);
				h.delivery.push(params.cue);
				if (h.cueOverride) {
					const handled = h.cueOverride(params, res, env, reply);
					if (handled) return;
				}
				if (params.cue === "working" && h.holdWorking) {
					h.holdWorking((applied) => reply(res, env, { applied }));
					return;
				}
				reply(res, env, { applied: true });
				return;
			}
			if (req.url === "/hud/show") {
				h.hudShowCalls.push(params);
				reply(res, env, { visible: true });
				return;
			}
			if (req.url === "/hud/display") {
				h.hudDisplayCalls.push(params);
				h.delivery.push("answer");
				reply(res, env, { displayed: !h.rejectAnswer });
				return;
			}
			if (req.url === "/hud/hide") {
				h.hudHideCalls.push(params);
				reply(res, env, { visible: false });
				return;
			}
			reply(res, env, {});
		});
	});
	await new Promise((ok) => companionServer.listen(0, "127.0.0.1", ok));
	const companionPort = companionServer.address().port;

	const backendServer = createServer((req, res) => {
		const chunks = [];
		req.on("data", (chunk) => chunks.push(chunk));
		req.on("end", () => {
			const raw = Buffer.concat(chunks).toString("utf8");
			if (req.url?.startsWith("/v1/desktop/computer/session/resident")) {
				res.writeHead(404, { "content-type": "application/json" });
				res.end(JSON.stringify({ detail: "Not Found" }));
				return;
			}
			if (req.url === "/v1/desktop/computer/session") {
				h.ensureCalls.push({ method: req.method, raw });
				h.order.push("ensure");
			}
			if (
				replyComputerSessionEnsure(
					req,
					res,
					h.noSession ? null : "b1b2c3d4e508",
				)
			)
				return;
			if (req.method === "POST" && req.url === "/v1/desktop/voice") {
				const parsed = raw ? JSON.parse(raw) : {};
				h.voiceSlotCalls.push({
					method: req.method,
					auth: req.headers.authorization || "",
					body: parsed,
				});
				if (parsed.op === "enable") h.order.push("voice_slot_enable");
				if (parsed.op === "disable") h.order.push("voice_slot_disable");
				if (h.voiceSlotHandler) {
					h.voiceSlotHandler(parsed, req, res);
					return;
				}
				h.activeVoiceSlotSessionId =
					parsed.op === "enable" ? (parsed.session_id ?? null) : null;
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						result: {
							active: h.activeVoiceSlotSessionId
								? {
										session_id: h.activeVoiceSlotSessionId,
										enabled_at: Date.now(),
									}
								: null,
							replaced: null,
						},
					}),
				);
				return;
			}
			if (req.url === "/v1/desktop/voice/utterance" && h.utterance)
				return h.utterance(res, raw);
			if (req.url?.endsWith("/steer")) h.steers.push(JSON.parse(raw));
			if (req.method === "GET" && req.url === "/v1/desktop/voice" && h.probe)
				return h.probe(res);
			if (req.url?.endsWith("/events") && h.holdAnswer) {
				res.writeHead(200, { "content-type": "text/event-stream" });
				res.flushHeaders();
				h.holdAnswer(res);
				return;
			}
			res.writeHead(200, { "content-type": "application/json" });
			if (req.method === "GET" && req.url === "/v1/desktop/voice") {
				h.voiceProbeCount += 1;
				res.end(
					JSON.stringify({
						result: {
							active: h.activeVoiceSlotSessionId
								? {
										session_id: h.activeVoiceSlotSessionId,
										enabled_at: Date.now(),
									}
								: null,
							settings: { max_spoken_chars: 1200 },
							voice_lock_live_supported: h.liveSupported,
						},
					}),
				);
				return;
			}
			if (req.url?.endsWith("/stop")) h.workerStops.push(req.url);
			if (req.url?.includes("/v1/desktop/sessions/")) {
				if (req.url.endsWith("/interrupt")) h.interrupts++;
				res.end(JSON.stringify({ result: { messages: [] } }));
				return;
			}
			res.end(JSON.stringify({ result: {} }));
		});
	});
	const closeAllWs = attachFakeVoiceLiveWsServer(
		backendServer,
		`Bearer ${bearer}`,
		(conn) => {
			h.wsConnections.push(conn);
			h.order.push("ws");
			if (h.onWsConnection) {
				const handler = h.onWsConnection;
				h.onWsConnection = null;
				handler(conn);
				return;
			}
			conn.sendJson({
				type: "session.ready",
				session_id: conn.url.searchParams.get("session_id"),
				live_session_id: `vls_r2_${h.wsConnections.length}`,
				sensitivity: "standard",
				heartbeat_interval_ms: 25000,
				max_duration_secs: 3600,
				resumed: false,
			});
		},
		{
			onBeforeUpgrade: async () => {
				if (h.upgradeHoldGate) {
					const gate = h.upgradeHoldGate;
					h.upgradeHoldGate = null;
					gate.onArrived();
					await gate.releasePromise;
				}
			},
		},
	);
	await new Promise((ok) => backendServer.listen(0, "127.0.0.1", ok));
	const backendPort = backendServer.address().port;

	const configDir = join(dir, "config");
	mkdirSync(configDir, { recursive: true });
	const fakeCompPath = join(dir, "fake-vl-r2-holder.mjs");
	writeFileSync(
		fakeCompPath,
		`#!${process.execPath}
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const runDir = join(process.env.LOCAL_OPERATOR_CONFIG_DIR, "run", "computer-use");
mkdirSync(runDir, { recursive: true });
writeFileSync(join(runDir, "host.json"), JSON.stringify({
  host: "computer", proto: 1, instance_id: ${JSON.stringify(instanceId)}, pid: process.pid,
  port: ${companionPort}, session_key: ${JSON.stringify(sessionKey)},
  platform: "darwin", arch: "arm64", app_version: "0.79.0",
  bundle_id: "com.local-operator.computer", started_at: Date.now() / 1000,
  heartbeat_at: Date.now() / 1000, capabilities: ${JSON.stringify(capabilities)},
}));
const keepalive = setInterval(() => {}, 60_000);
process.on("SIGTERM", () => { clearInterval(keepalive); process.exit(0); });
`,
		"utf8",
	);
	chmodSync(fakeCompPath, 0o755);

	h.manager = new host.ComputerHostManager({
		platform: "linux",
		arch: process.arch,
		isPackaged: false,
		appRoot: REPO_ROOT,
		resourcesPath: join(REPO_ROOT, "resources"),
		appVersion: "0.79.0",
		home: dir,
		env: {
			LOCAL_OPERATOR_CONFIG_DIR: configDir,
			LOCAL_OPERATOR_COMPUTER_BIN: fakeCompPath,
		},
		getBackendRelay: () =>
			h.noRelay
				? null
				: {
						url: `http://127.0.0.1:${backendPort}`,
						token: bearer,
					},
		getActiveSessionId: () => (h.noSession ? null : "b1b2c3d4e508"),
		onCancelPlayback: () => {
			h.cancelPlaybackCalls += 1;
		},
		onVoiceLockNotice: (notice) => h.notices.push(notice),
		liveFlushDrainMs: options.liveFlushDrainMs ?? 600,
		...(options.voiceVerifyingWatchdogMs !== undefined
			? { voiceVerifyingWatchdogMs: options.voiceVerifyingWatchdogMs }
			: {}),
		...(options.voiceWatchdogScheduler !== undefined
			? { voiceWatchdogScheduler: options.voiceWatchdogScheduler }
			: {}),
		...(options.assistantReplyTimeoutMs !== undefined
			? { assistantReplyTimeoutMs: options.assistantReplyTimeoutMs }
			: {}),
		...(options.voiceLiveProbePressBudgetMs !== undefined
			? { voiceLiveProbePressBudgetMs: options.voiceLiveProbePressBudgetMs }
			: {}),
		...(options.now ? { now: options.now } : {}),
		log: {
			info: (line) => h.info.push(line),
			warn: (line) => h.warns.push(String(line)),
			error: (line) => h.warns.push(String(line)),
		},
	});
	h.reset = () => {
		for (const key of [
			"ackCalls",
			"voiceToggleCalls",
			"streamRequests",
			"cueCalls",
			"hudDisplayCalls",
			"hudHideCalls",
			"hudShowCalls",
			"ensureCalls",
			"order",
			"notices",
			"warns",
		]) {
			h[key].length = 0;
		}
		h.cancelPlaybackCalls = 0;
		h.delivery.length = 0;
	};
	/** Starts live listening the way the renderer IPC does and returns its daemon socket. */
	h.startLive = async (bindingId) => {
		const before = h.wsConnections.length;
		const res = await h.manager.toggleVoice({ enabled: true, bindingId });
		h.capture = h.streamRequests.at(-1).voice_capture;
		assert.equal(res.enabled, true, `live start for ${bindingId}`);
		assert.equal(h.wsConnections.length, before + 1);
		assert.equal(h.manager.getVoiceLockLiveState().mode, "live");
		return h.lastConn();
	};
	h.cues = () => h.cueCalls.map((c) => c.cue);
	h.lastConn = () => h.wsConnections[h.wsConnections.length - 1];
	h.flushed = (conn) =>
		conn.receivedText.some((t) => t.includes('"session.flush"'));
	h.close = async () => {
		flushPolls();
		try {
			await h.manager.stop({ force: true });
		} catch {}
		closeAllWs();
		if (h.activeStreamRes && !h.activeStreamRes.writableEnded) {
			h.activeStreamRes.end();
		}
		await closeServer(companionServer);
		await closeServer(backendServer);
	};
	return h;
}

async function withRoutedMic(run, liveSupported = true, options = {}) {
	const { host, cleanup } = await loadModules();
	try {
		await withTempDir(async (dir) => {
			const h = await startLiveRound2Harness(host, dir, "test-routed-mic", {
				...options,
				liveSupported,
			});
			try {
				assert.equal(await h.manager.start(), true);
				await waitUntil(() =>
					h.eventPolls.some((p) => p.host_voice_routing === liveSupported),
				);
				// Discard pre-declaration startup polls so post-4501 assertions wait for the real drop.
				h.eventPolls.length = 0;
				let seq = 0;
				const press = (reason = null) =>
					h.pushEvent({
						kind: "voice_toggle",
						reason,
						enabled: true,
						binding_id: "direct-round3",
						request_id: `11111111-1111-4111-8111-${String(++seq).padStart(12, "0")}`,
					});
				await run(h, press);
			} finally {
				await h.close();
			}
		});
	} finally {
		cleanup();
	}
}

const reviewText = "synthetic-review-only";
const optIn = 'name="review_draft"\r\n\r\ntrue';
const draftResponse = JSON.stringify({
	detail: { code: "voice_review_draft", review_draft: reviewText },
});

async function stageAMic(h, press) {
	let stream;
	h.holdAnswer = (sse) => {
		stream = sse;
	};
	const { binding_id, voice_capture } = press("stage_a_resume");
	await waitUntil(() => h.voiceToggleCalls.length && stream);
	stream.write(
		`data: ${JSON.stringify({ type: "event", payload: { type: "computer_worker_started", worker_id: "synthetic" } })}\n\n`,
	);
	await waitUntil(() => h.manager.sessionStream.activeWorkerId === "synthetic");
	let seq = 0;
	return (fields = {}) => {
		const request_id = `aaaaaaaa-aaaa-4aaa-8aaa-${String(++seq).padStart(12, "0")}`;
		h.pushEvent({
			kind: "voice_utterance",
			binding_id,
			voice_capture,
			request_id,
			audio_b64: "AAAAAA==",
			sample_rate: 16000,
			...fields,
		});
		return () => h.ackCalls.find((a) => a.request_id === request_id);
	};
}

for (const code of ["voice_not_enabled", "voice_capture_stale"]) {
	test(`Stage A passive: ${code} on an owned slot never re-enables or replays the take`, async () => {
		await withRoutedMic(async (h, press) => {
			const send = await stageAMic(h, press);
			const enables = () =>
				h.voiceSlotCalls.filter((c) => c.body.op === "enable").length;
			assert.equal(enables(), 1);
			let posts = 0;
			h.utterance = (res) => {
				if (++posts === 1) {
					h.activeVoiceSlotSessionId = null;
					res.writeHead(409);
					res.end(JSON.stringify({ detail: { code } }));
				} else {
					res.end(
						JSON.stringify({
							result: { text: "stale", admission: { status: "admitted" } },
						}),
					);
				}
			};
			const ack = send({ text: "stale" });
			await waitUntil(ack);
			assert.deepEqual([enables(), posts], [1, 1]);
			assert.equal(ack().accepted, false);
			assert.equal(ack().partial_transcript, null);
			assert.deepEqual(h.steers, []);
			assert.deepEqual(h.hudDisplayCalls, []);
		}, false);
	});
}

test("Stage A passive: ambient and empty audio settle cleanly; text steers only after admission", async () => {
	await withRoutedMic(async (h, press) => {
		const send = await stageAMic(h, press);
		const forms = [];
		for (const code of [
			"computer_ambient",
			"empty_transcript",
			"voice_lock_filtered",
			"voice_lock_insufficient_audio",
			"approval_pending",
			"voice_review_draft",
		]) {
			h.utterance = (res, form) => {
				forms.push(form);
				res.writeHead(code === "approval_pending" ? 409 : 422);
				res.end(JSON.stringify({ detail: { code, review_draft: reviewText } }));
			};
			const ack = send(
				code === "approval_pending" ? { text: "not approved" } : {},
			);
			await waitUntil(ack);
			assert.equal(
				ack().accepted,
				!["approval_pending", "voice_review_draft"].includes(code),
				code,
			);
			assert.equal(ack().review_draft, undefined);
			assert.equal(ack().partial_transcript, null);
		}
		assert.ok(
			forms.every((form) => !form.includes(optIn)),
			"no capability, no opt-in",
		);
		assert.deepEqual(h.hudDisplayCalls, []);
		assert.deepEqual(h.notices, []);
		assert.deepEqual(h.steers, []);
		// A 2xx without an admission, or an explicitly negative admission,
		// cannot promote a raw native transcript to a worker instruction.
		for (const admission of [
			undefined,
			{},
			{ admitted: false },
			{ admitted: "yes" },
			{ status: "unexpected" },
			{ status: "refused", admitted: true },
			{ status: "queued", admitted: false },
			{ status: "failed", assistant_reply: "No" },
		]) {
			h.utterance = (res) =>
				res.end(
					JSON.stringify({ result: { text: "not admitted", admission } }),
				);
			const refused = send({ text: "not admitted" });
			await waitUntil(refused);
			assert.equal(refused().accepted, false);
			assert.deepEqual(h.steers, []);
		}
		let pending;
		h.utterance = (res) => {
			pending = res;
		};
		const accepted = send({ text: "open calendar" });
		await waitUntil(() => pending);
		assert.deepEqual(h.steers, [], "no speculative steer during admission");
		pending.end(
			JSON.stringify({
				result: {
					text: "open calendar",
					admission: { admitted: true, assistant_reply: "Done" },
				},
			}),
		);
		await waitUntil(() => accepted() && h.steers.length);
		assert.deepEqual(h.steers, [
			{
				command: "instruct",
				instruction: "open calendar",
				steer_id: accepted().request_id,
			},
		]);
	}, false);
});

test("Stage A passive: review draft is an opt-in, native-only ACK, never a turn or renderer result", async () => {
	await withRoutedMic(
		async (h, press) => {
			const send = await stageAMic(h, press);
			const forms = [];
			h.utterance = (res, raw) => {
				forms.push(raw);
				res.writeHead(422);
				res.end(draftResponse);
			};
			const ack = send();
			await waitUntil(ack);
			assert.ok(forms[0].includes(optIn));
			assert.deepEqual(ack(), {
				request_id: "aaaaaaaa-aaaa-4aaa-8aaa-000000000001",
				accepted: true,
				review_draft: reviewText,
			});
			const textAck = send({ text: "non-audio" });
			await waitUntil(textAck);
			assert.equal(textAck().accepted, false);
			assert.equal(textAck().review_draft, undefined);
			// A synthesized relay UUID cannot identify a native editor receipt.
			const previous = h.ackCalls.length;
			send({ request_id: null });
			await waitUntil(() => h.ackCalls.length > previous);
			assert.equal(h.ackCalls.at(-1).review_draft, undefined);
			const result = await h.manager.relayVoiceUtteranceForIpc({
				sessionId: "renderer",
				requestId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
				text: "",
				audioBase64: "AAAAAA==",
				review_draft: true,
			});
			assert.equal(result.ok, false);
			assert.equal(JSON.stringify(result).includes(reviewText), false);
			assert.equal(forms.length, 4, "one POST each; no draft retry");
			assert.ok(forms.slice(1).every((form) => !form.includes(optIn)));
			assert.deepEqual(h.steers, []);
			assert.deepEqual(h.notices, []);
			assert.deepEqual(h.hudDisplayCalls, []);
			assert.deepEqual(h.cueCalls, []);
			assert.equal(
				JSON.stringify([...h.info, ...h.warns]).includes(reviewText),
				false,
			);
		},
		false,
		{ reviewDraft: true },
	);
});

test("Stage A passive: a delayed draft cannot escape its original capture after a re-press", async () => {
	await withRoutedMic(
		async (h, press) => {
			const send = await stageAMic(h, press);
			let pending;
			h.utterance = (res) => {
				pending = res;
			};
			const ack = send();
			await waitUntil(() => pending);
			press("stage_a_resume");
			await waitUntil(() => h.voiceToggleCalls.length === 2);
			pending.writeHead(422);
			pending.end(draftResponse);
			await waitUntil(() => !h.manager.activeDirectTasks.size);
			assert.equal(ack()?.review_draft, undefined);
			assert.deepEqual(h.steers, []);
			assert.deepEqual(h.hudDisplayCalls, []);
		},
		false,
		{ reviewDraft: true },
	);
});

for (const failure of ["before 409", "during enable", "after admission"]) {
	test(`Voice resume: cold local input failure ${failure} retires only the retry slot`, async () => {
		await withRoutedMic(async (h, press) => {
			const binding_id = "direct-round3";
			const voice_capture = { binding_id, generation: "12345678" };
			const scope = { binding_id, voice_capture };
			let rejectFirst;
			let finishEnable;
			let attempts = 0;
			h.utterance = (res) => {
				if (++attempts === 1) {
					rejectFirst = () => {
						res.writeHead(409);
						res.end(JSON.stringify({ detail: { code: "voice_not_enabled" } }));
					};
					if (failure !== "before 409") rejectFirst();
					return;
				}
				res.end(
					JSON.stringify({
						result: {
							text: "synthetic",
							admission: { assistant_reply: "Done" },
						},
					}),
				);
			};
			if (failure === "during enable") {
				h.voiceSlotHandler = (body, _req, res) => {
					h.activeVoiceSlotSessionId = body.session_id;
					h.voiceSlotHandler = null;
					finishEnable = () => res.end("{}");
				};
			}
			h.pushEvent({ kind: "voice_onset", ...scope });
			h.pushEvent({
				kind: "voice_utterance",
				...scope,
				request_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
				audio_b64: "AAAAAA==",
				sample_rate: 16000,
			});
			await waitUntil(() => rejectFirst);
			if (failure === "during enable") await waitUntil(() => finishEnable);
			const lease = h.manager.sessionLease;
			const fail = (request_id, capture = voice_capture) =>
				h.pushEvent({
					kind: "voice_mute",
					reason: "input_failed",
					binding_id,
					request_id,
					voice_capture: capture,
				});
			const ack = (id) => h.ackCalls.find((a) => a.request_id === id);
			if (failure === "after admission") {
				await waitUntil(
					() => h.hudDisplayCalls.length && !h.manager.activeDirectTasks.size,
				);
				assert.equal(h.activeVoiceSlotSessionId, lease.sessionId);
				fail("wrong-generation", { ...voice_capture, generation: "12345677" });
				await waitUntil(() => ack("wrong-generation"));
				assert.equal(ack("wrong-generation").accepted, false);
				assert.equal(h.activeVoiceSlotSessionId, lease.sessionId);
			}
			fail("failure");
			if (finishEnable) {
				// Use the next event poll as a barrier: failure arrived before enable resolved.
				await waitUntil(() => h.eventPolls.some((p) => p.after_seq === 3));
				finishEnable();
			}
			await waitUntil(() => ack("failure"));
			if (failure === "before 409") rejectFirst();
			await waitUntil(() => !h.manager.activeDirectTasks.size);
			assert.equal(ack("failure").accepted, true);
			assert.equal(attempts, failure === "after admission" ? 2 : 1);
			assert.deepEqual(
				h.voiceSlotCalls.map((c) => c.body.op),
				failure === "before 409" ? [] : ["enable", "disable"],
			);
			assert.equal(h.activeVoiceSlotSessionId, null);
			assert.equal(h.manager.companionVoiceLease, null);
			assert.equal(h.manager.sessionLease, lease);
			assert.equal(h.interrupts, 0);
			assert.deepEqual(h.workerStops, []);
			assert.equal(h.wsConnections.length, 0);
			if (failure === "after admission") {
				const next = press("stage_a_resume");
				fail("retired");
				await waitUntil(
					() => ack("retired") && h.voiceToggleCalls.some((p) => p.enabled),
				);
				assert.equal(ack("retired").accepted, false);
				assert.deepEqual(
					h.voiceToggleCalls.at(-1).voice_capture,
					next.voice_capture,
				);
				assert.equal(h.activeVoiceSlotSessionId, lease.sessionId);
			}
		}, false);
	});
}

test("Voice resume: a claimed Stage A hotkey reuses the warm lease; input failure releases only its generation", async () => {
	await withRoutedMic(async (h, press) => {
		h.holdAnswer = () => {};
		const bindingId = "direct-round3";
		const bound = await h.manager.bindSessionOnce(bindingId, undefined, true);
		await waitUntil(() => h.manager.sessionStream.isConnected);
		const ensures = h.ensureCalls.length;
		const first = press("stage_a_resume");
		await waitUntil(() => h.voiceToggleCalls.length);
		assert.equal(h.ackCalls[0].accepted, true);
		assert.deepEqual(h.ackCalls[0].voice_capture, first.voice_capture);
		assert.deepEqual(h.voiceToggleCalls[0], {
			binding_id: bindingId,
			voice_capture: first.voice_capture,
			enabled: true,
			stream_mode: false,
		});
		assert.equal(h.activeVoiceSlotSessionId, bound.sessionId);
		assert.equal(h.wsConnections.length, 0);
		const fail = (request_id) =>
			h.pushEvent({
				kind: "voice_mute",
				reason: "input_failed",
				request_id,
				binding_id: bindingId,
				voice_capture: first.voice_capture,
			});
		fail("input-failed");
		await waitUntil(() =>
			h.ackCalls.some((a) => a.request_id === "input-failed"),
		);
		assert.equal(h.activeVoiceSlotSessionId, null);
		assert.equal(h.voiceToggleCalls[1].enabled, false);
		assert.deepEqual(h.voiceToggleCalls[1].voice_capture, first.voice_capture);
		const next = press("stage_a_resume");
		await waitUntil(() => h.voiceToggleCalls.length === 3);
		fail("input-failed-late");
		await waitUntil(() =>
			h.ackCalls.some((a) => a.request_id === "input-failed-late"),
		);
		assert.deepEqual(
			h.voiceToggleCalls.at(-1).voice_capture,
			next.voice_capture,
		);
		assert.equal(h.activeVoiceSlotSessionId, bound.sessionId);
		assert.equal(h.ensureCalls.length, ensures);
		assert.deepEqual(
			h.voiceSlotCalls.map((c) => c.body.op),
			["enable", "disable", "enable"],
		);
		assert.equal(h.interrupts, 0);
	}, false);
});

test("Voice resume: unclaimed or revoked presses cannot authorize Stage A, while unavailable/unknown probes fail open to Stage A", async () => {
	await withRoutedMic(async (h, press) => {
		for (const failure of ["unclaimed", "revoked"]) {
			h.reset();
			h.ackOk = failure !== "unclaimed";
			let held;
			h.probe = (res) => {
				if (failure === "revoked") {
					held = res;
					return;
				}
				res.end(JSON.stringify({ result: {} }));
			};
			const event = press("stage_a_resume");
			if (failure === "revoked") {
				await waitUntil(() => held);
				h.pushEvent({
					kind: "direct_cancel",
					binding_id: event.binding_id,
					voice_capture: event.voice_capture,
					reason: "stop_button",
				});
				await waitUntil(() => h.cancelPlaybackCalls);
				held.end(
					JSON.stringify({ result: { voice_lock_live_supported: false } }),
				);
			}
			await waitUntil(() =>
				h.ackCalls.some(
					(a) => a.request_id === event.request_id && !a.accepted,
				),
			);
			assert.equal(h.voiceSlotCalls.length, 0, failure);
			assert.equal(h.voiceToggleCalls.length, 0, failure);
			assert.equal(h.wsConnections.length, 0, failure);
		}
		h.ackOk = true;
		for (const failure of ["unavailable", "unknown"]) {
			h.reset();
			h.probe = (res) => {
				if (failure === "unavailable") res.writeHead(503);
				res.end(JSON.stringify({ result: {} }));
			};
			press("stage_a_resume");
			await waitUntil(() =>
				h.voiceToggleCalls.some(
					(c) => c.enabled === true && c.stream_mode === false,
				),
			);
			assert.equal(h.wsConnections.length, 0, failure);
			assert.deepEqual(h.notices, [], failure);
		}
	}, false);
});

test("Voice resume: live input failure while verifying discards without flush or worker interrupt", async () => {
	await withRoutedMic(async (h, press) => {
		const event = press();
		await waitUntil(() => h.manager.getVoiceLockLiveState().mode === "live");
		const conn = h.lastConn();
		conn.sendJson({ type: "status", state: "verifying", episode_id: 1 });
		await waitUntil(() => h.cues().includes("verifying"));
		h.pushEvent({
			kind: "voice_mute",
			reason: "input_failed",
			request_id: "input-failed-live",
			binding_id: event.binding_id,
			voice_capture: event.voice_capture,
		});
		await waitUntil(
			() =>
				conn.closedByClient &&
				h.ackCalls.some((a) => a.request_id === "input-failed-live"),
		);
		assert.equal(h.flushed(conn), false);
		assert.equal(h.activeVoiceSlotSessionId, null);
		assert.equal(h.interrupts, 0);
		assert.deepEqual(h.notices, []);
	});
});

test("Voice slot: mute and full off join onClosed's exact pending disable, not the next press", async () => {
	await withRoutedMic(async (h) => {
		const bindingId = "owned-slot";
		for (const mute of [true, false]) {
			await h.startLive(bindingId);
			let disable;
			h.voiceSlotHandler = (body, _req, res) => {
				if (body.op === "disable") disable = res;
			};
			let settled = false;
			const stop = (
				mute
					? h.manager.muteVoice(bindingId)
					: h.manager.toggleVoice({ bindingId, enabled: false })
			).then(() => {
				settled = true;
			});
			await waitUntil(() => disable);
			assert.equal(settled, false);
			const next = Promise.withResolvers();
			// Deliberately hold the next queued operation to catch a whole-chain drain.
			const queued = h.manager.enqueueVoiceSlotOp(() => next.promise);
			try {
				h.activeVoiceSlotSessionId = null;
				h.voiceSlotHandler = null;
				disable.end(JSON.stringify({ result: { active: null } }));
				await withTimeout(stop, 5_000, "old epoch finished before next op");
			} finally {
				next.resolve();
				await queued;
			}
		}
		assert.deepEqual(
			h.voiceSlotCalls.map((c) => c.body.op),
			["enable", "disable", "enable", "disable"],
		);
	});
});

test("Live feedback: a cold verifying-only onset stages an early ACK, then dispatches only after admission", async () => {
	await withRoutedMic(async (h) => {
		let events;
		h.holdAnswer = (res) => {
			events = res;
		};
		const conn = await h.startLive("synthetic-cold");
		conn.sendJson({ type: "status", state: "verifying", episode_id: 1 });
		await waitUntil(() => events && h.cues().includes("verifying"));
		const feed = (payload) =>
			events.write(`data: ${JSON.stringify({ type: "event", payload })}\n\n`);
		const turn = { turn_id: "cold", generation: 1 };
		feed({
			...turn,
			type: "computer_hud_display",
			source: "system1",
			state: "ack",
			text: "",
			step: "Starting",
			hud_seq: 1,
			await_settlement: true,
		});
		feed({
			...turn,
			type: "computer_hud_display",
			source: "system2",
			state: "done",
			text: "Finished",
			hud_seq: 2,
		});
		feed({ ...turn, type: "computer_turn_settled", outcome: "complete" });
		// A subsequent SSE event proves these frames arrived before WS admission.
		feed({ type: "computer_worker_started", worker_id: "barrier" });
		await waitUntil(() => h.manager.sessionStream.activeWorkerId === "barrier");
		feed({ type: "computer_worker_done", worker_id: "barrier" });
		await waitUntil(() => !h.manager.sessionStream.activeWorkerId);
		assert.equal(h.cancelPlaybackCalls, 0);
		assert.deepEqual(h.hudDisplayCalls, []);
		conn.sendJson({
			type: "transcript.admitted",
			episode_id: 1,
			segment_seq: 1,
			text: "synthetic",
			admission: { assistant_reply: "Unsettled fallback" },
		});
		await waitUntil(() =>
			h.hudDisplayCalls.some((c) => c.state !== "streaming"),
		);
		assert.deepEqual(
			h.hudDisplayCalls.map((c) => c.text),
			["", "Finished"],
		);
		assert.equal(h.cues().at(-1), "working");
	});
});

test("Live feedback: stale working never requests speech; replacement and post-terminal mute fence pending speech without stopping work", async () => {
	await withRoutedMic(async (h, press) => {
		let sse;
		h.holdAnswer = (res) => {
			sse = res;
		};
		const { binding_id: bindingId } = press();
		await waitUntil(
			() => sse && h.manager.getVoiceLockLiveState().mode === "live",
		);
		const send = (payload) =>
			sse.write(`data: ${JSON.stringify({ type: "event", payload })}\n\n`);
		const verification = Promise.withResolvers();
		const requests = [];
		const played = [];
		h.manager.onSpeakMessage = async (session, id, signal) => {
			requests.push({ session, id, signal });
			await verification.promise;
			if (!signal.aborted) played.push(id);
		};
		let release;
		h.holdWorking = (resume) => {
			release = resume;
		};
		const hint = async (generation, state) => {
			h.lastConn().sendJson({
				type: "transcript.admitted",
				episode_id: generation,
				segment_seq: generation,
				text: "synthetic prompt",
				admission: { admitted: true },
			});
			await waitUntil(
				() => h.cues().filter((c) => c === "working").length === generation,
			);
			send({
				type: "computer_hud_display",
				source: "system2",
				generation,
				hud_seq: 1,
				text: "Not the speech source",
				state,
				speak: true,
				message_id: `msg-${generation}`,
			});
			await waitUntil(
				() => h.manager.sessionStream.lastObservedHudGeneration === generation,
			);
		};
		try {
			await hint(1, "acting");
			assert.deepEqual(requests, []);
			release(false);
			h.holdWorking = null;
			await waitUntil(() => !h.manager.activeDirectTasks.size);
			assert.deepEqual(requests, []);
			assert.deepEqual(h.hudDisplayCalls, []);
			await hint(2, "acting");
			await waitUntil(() => requests.length === 1);
			assert.equal(requests[0].signal.aborted, false);
			await hint(3, "done");
			send({ type: "turn_end" });
			send({ type: "computer_worker_started", worker_id: "late-worker" });
			await waitUntil(
				() =>
					!h.manager.activeDirectTasks.size &&
					requests.length === 2 &&
					h.manager.sessionStream.activeWorkerId === "late-worker",
			);
			assert.deepEqual(
				requests.map((r) => r.id),
				["msg-2", "msg-3"],
			);
			assert.equal(requests[0].signal.aborted, true);
			assert.equal(requests[1].signal.aborted, false);
			const session = h.manager.sessionLease.sessionId;
			assert.equal(requests[1].session, session);
			await h.manager.muteVoice(bindingId);
			assert.equal(requests[1].signal.aborted, true);
			verification.resolve();
			await waitUntil(() => h.manager.pendingSpeech.size === 0);
			assert.deepEqual(played, []);
			assert.equal(h.interrupts, 0);
			assert.deepEqual(h.workerStops, []);
			// Even a second binding mapped to that same dedicated lease doesn't
			// own the acknowledged request. Neither can stop it by guessing the ID.
			await h.manager.bindSessionOnce("other-bound", undefined, true);
			for (const other of ["unknown", "other-bound", bindingId]) {
				const request_id = `stop-${other}`;
				h.pushEvent({
					kind: "direct_cancel",
					binding_id: other,
					request_id,
					reason: "stop_button",
				});
				await waitUntil(() =>
					h.ackCalls.some((a) => a.request_id === request_id),
				);
				assert.equal(h.interrupts, other === bindingId ? 1 : 0);
				assert.deepEqual(
					h.workerStops,
					other === bindingId
						? ["/v1/desktop/computer/workers/late-worker/stop"]
						: [],
				);
			}
			assert.equal(h.manager.sessionLease.sessionId, session);
			assert.deepEqual(h.hudHideCalls, []);
		} finally {
			verification.resolve();
		}
	});
});

test("Live feedback: passive hide aborts pending voice.text, queued activation and legacy unmute without interrupt", async () => {
	await withRoutedMic(async (h, press) => {
		const first = press();
		await waitUntil(() => h.manager.getVoiceLockLiveState().mode === "live");
		const conn = h.lastConn();
		const gate = Promise.withResolvers();
		let speechSignal;
		h.manager.onSpeakMessage = async (_session, _message, signal) => {
			speechSignal = signal;
			await gate.promise;
		};
		const speech = h.manager.requestServerVoiceSpeak(
			h.manager.sessionLease.sessionId,
			"synthetic",
			h.manager.sessionLease.relay,
		);
		try {
			h.pushEvent({
				kind: "direct_cancel",
				reason: "hud_hidden",
				binding_id: first.binding_id,
				voice_capture: first.voice_capture,
			});
			await waitUntil(() => conn.closedByClient);
			assert.equal(speechSignal.aborted, true);
			assert.equal(h.flushed(conn), false);
			let held;
			h.probe = (res) => {
				held = res;
			};
			const pending = press();
			await waitUntil(() => held);
			h.pushEvent({
				kind: "direct_cancel",
				reason: "hud_hidden",
				binding_id: pending.binding_id,
				voice_capture: pending.voice_capture,
			});
			await waitUntil(() => h.cancelPlaybackCalls === 2);
			h.probe = null;
			held.end(JSON.stringify({ result: { voice_lock_live_supported: true } }));
			h.pushEvent({
				kind: "voice_unmute",
				binding_id: pending.binding_id,
				request_id: "stale-unmute",
			});
			await waitUntil(() =>
				h.ackCalls.some((a) => a.request_id === "stale-unmute" && !a.accepted),
			);
			assert.equal(h.interrupts, 0);
			assert.equal(h.streamRequests.length, 1);
			assert.equal(h.manager.getVoiceLockLiveState().mode, "idle");
		} finally {
			gate.resolve();
			await speech;
		}
	});
});

test("Live feedback: admission ends checking and late verification cannot replace a task", async () => {
	await withRoutedMic(async (h) => {
		const binding = "synthetic-live";
		const conn = await h.startLive(binding);
		const send = (state) =>
			conn.sendJson({ type: "status", state, episode_id: 7 });
		send("verifying");
		conn.sendJson({
			type: "transcript.admitted",
			episode_id: 7,
			segment_seq: 1,
			text: "synthetic prompt",
			admission: { assistant_reply: "Synthetic reply" },
		});
		send("verifying");
		await waitUntil(() => h.hudDisplayCalls.length === 1);
		assert.equal(h.manager.getVoiceLockLiveState().cue, "listening");
		assert.deepEqual(h.cues(), ["verifying", "working"]);
		const prefix = "[computer] voice_flow ";
		const rows = () =>
			h.info
				.filter((line) => line.startsWith(prefix))
				.map((line) => JSON.parse(line.slice(prefix.length)));
		await waitUntil(() => rows().some((row) => row.stage === "terminal"));
		// Non-numeric and unsafe counters and arbitrary remote payloads are not telemetry.
		conn.sendJson({
			type: "transcript.refused",
			episode_id: "secret-id",
			segment_seq: 1e99,
			code: "secret-code",
			text: "secret-text",
		});
		await waitUntil(() => rows().some((row) => row.stage === "refused"));
		const digest = createHash("sha256")
			.update(h.manager.sessionLease.sessionId)
			.digest("hex");
		const trace = rows();
		assert.deepEqual(
			trace.map((r) => r.stage),
			[
				"start",
				"ready",
				"verifying",
				"admitted",
				"dispatch",
				"working_applied",
				"first_hud",
				"terminal",
				"refused",
			],
		);
		for (const row of trace) {
			assert.equal(row.computer, digest);
			assert.equal(row.stream, 1);
			for (const [key, value] of Object.entries(row)) {
				if (key === "stage" || key === "computer") continue;
				assert.ok(
					[
						"stream",
						"elapsed_ms",
						"attempt",
						"attempt_ms",
						"episode_id",
						"segment_seq",
					].includes(key),
				);
				assert.ok(Number.isSafeInteger(value) && value >= 0);
			}
		}
		assert.deepEqual(
			trace.filter((r) => r.attempt === 1).map((r) => r.episode_id),
			Array(6).fill(7),
		);
		assert.equal(trace.at(-2).segment_seq, 1);
		assert.equal(trace.at(-1).attempt, 2);
		assert.equal(trace.at(-1).segment_seq, undefined);
		assert.equal(trace.at(-1).episode_id, undefined);
		for (const needle of [
			binding,
			"synthetic prompt",
			"Synthetic reply",
			"vls_r2_",
			"secret-",
			h.manager.sessionLease.sessionId,
			h.capture.generation,
		]) {
			assert.ok(!h.info.concat(h.warns).some((line) => line.includes(needle)));
		}
	});
});

test("Live feedback: voice_flow filtered stage records exact reason for filtered_bystander and insufficient_audio", async () => {
	await withRoutedMic(async (h) => {
		const binding = "synthetic-filtered-reasons";
		const conn = await h.startLive(binding);
		const prefix = "[computer] voice_flow ";
		const rows = () =>
			h.info
				.filter((line) => line.startsWith(prefix))
				.map((line) => JSON.parse(line.slice(prefix.length)));

		conn.sendJson({ type: "status", state: "verifying", episode_id: 11 });
		conn.sendJson({
			type: "status",
			state: "filtered_bystander",
			episode_id: 11,
		});
		conn.sendJson({ type: "status", state: "verifying", episode_id: 12 });
		conn.sendJson({
			type: "status",
			state: "insufficient_audio",
			episode_id: 12,
		});

		await waitUntil(
			() => rows().filter((row) => row.stage === "filtered").length === 2,
		);

		const trace = rows();
		const filtered = trace.filter((row) => row.stage === "filtered");
		assert.deepEqual(
			filtered.map((row) => ({
				episode_id: row.episode_id,
				reason: row.reason,
			})),
			[
				{ episode_id: 11, reason: "filtered_bystander" },
				{ episode_id: 12, reason: "insufficient_audio" },
			],
		);
		for (const row of trace.filter((entry) => entry.stage !== "filtered")) {
			assert.equal("reason" in row, false);
		}
		const stats = h.manager.getVoiceLockStats();
		assert.equal(stats.filteredCount, 1);
		assert.equal(stats.insufficientAudioCount, 1);
		// A matching short-audio verdict really does settle its own verification.
		await h.manager.liveCueChain;
		assert.equal(h.manager.getVoiceLockLiveState().cue, "listening");
		assert.equal(h.manager.turnDispatcher.isBargeInPending(binding), false);
		assert.deepEqual(h.cues().slice(-2), ["verifying", "listening"]);
	});
});

test("Live voice: voice_flow traces the turn's first real activity once, and not before the turn outputs anything", async () => {
	await withRoutedMic(async (h) => {
		const binding = "synthetic-first-activity";
		const conn = await h.startLive(binding);
		const sse = [];
		h.holdAnswer = (res) => sse.push(res);
		const prefix = "[computer] voice_flow ";
		const rows = () =>
			h.info
				.filter((line) => line.startsWith(prefix))
				.map((line) => JSON.parse(line.slice(prefix.length)));
		const frame = (payload) =>
			`data: ${JSON.stringify({ type: "event", payload })}\n\n`;

		conn.sendJson({ type: "status", state: "speech_detected", episode_id: 31 });
		conn.sendJson({ type: "status", state: "verifying", episode_id: 31 });
		conn.sendJson({
			type: "transcript.admitted",
			episode_id: 31,
			segment_seq: 1,
			text: "Open Slack.",
			admission: { admitted: true },
		});
		await waitUntil(() => h.cues().includes("working"), 5_000, "working cue");
		await waitUntil(() => sse.length >= 1, 5_000, "turn SSE observer attached");
		await waitUntil(
			() => rows().some((row) => row.stage === "first_hud"),
			5_000,
			"the local Thinking… fallback frame is displayed",
		);
		assert.equal(
			rows().some((row) => row.stage === "first_activity"),
			false,
			"the local Thinking… frame is not turn activity",
		);

		// The turn's first streamed text: this is real activity from the run itself.
		const stream = sse[0];
		stream.write(
			frame({
				type: "message_update",
				message: { role: "assistant", id: "call-1", content: "Slack is open." },
				delta: "",
			}),
		);
		await waitUntil(
			() => rows().filter((row) => row.stage === "first_activity").length === 1,
			5_000,
			"first real activity traced",
		);
		stream.write(
			frame({
				type: "message_update",
				message: {
					role: "assistant",
					id: "call-1",
					content: "Slack is open. On #general.",
				},
				delta: "",
			}),
		);
		await new Promise((r) => setTimeout(r, 100));
		const activity = rows().filter((row) => row.stage === "first_activity");
		assert.equal(activity.length, 1, "traced once per attempt");
		assert.equal(activity[0].attempt, 1);
		assert.equal(activity[0].episode_id, 31);
	});
});

test("Live feedback: silent input failure discards without flushing or blaming Voice Lock", async () => {
	await withRoutedMic(async (h, press) => {
		const pressEvent = press();
		await waitUntil(() => h.manager.getVoiceLockLiveState().mode === "live");
		const conn = h.lastConn();
		const frame = (type, message) =>
			encodeVoiceStreamFrame(type, Buffer.from(JSON.stringify(message)));
		h.activeStreamRes.end(
			Buffer.concat([
				frame(0x02, {
					type: "audio.silence_gap",
					duration_ms: 500,
					pcm_offset_samples: 0,
				}),
				frame(0x03, { type: "stream.discard", reason: "input_failed" }),
			]),
		);
		await waitUntil(() => conn.closedByClient && !h.activeVoiceSlotSessionId);
		assert.equal(h.flushed(conn), false);
		assert.deepEqual(h.notices, []);
		assert.equal(h.manager.getVoiceLockLiveState().mode, "idle");
		assert.deepEqual(h.cueCalls, [
			{
				cue: "ended",
				code: "microphone_unavailable",
				binding_id: pressEvent.binding_id,
				voice_capture: pressEvent.voice_capture,
			},
		]);
		const stages = h.info
			.filter((line) => line.includes("voice_flow "))
			.map((line) => JSON.parse(line.split("voice_flow ")[1]).stage);
		assert.equal(stages.includes("first_audio"), false);
		assert.ok(stages.includes("first_gap"));
		assert.ok(stages.includes("input_failed"));
	});
});

test("Live feedback: in-band discard stops the pump without waiting for EOF or long-poll cancellation", async () => {
	await withRoutedMic(async (h) => {
		const conn = await h.startLive("synthetic-discard");
		const pcm = encodeVoiceStreamFrame(0x01, Buffer.alloc(10));
		h.activeStreamRes.write(
			Buffer.concat([
				pcm,
				encodeVoiceStreamFrame(0x03, Buffer.from('{"type":"stream.discard"}')),
				pcm,
			]),
		);
		await waitUntil(
			() => conn.closedByClient || conn.receivedBinary.length > 1,
		);
		assert.equal(conn.receivedBinary.length, 1);
		assert.equal(conn.closedByClient, true);
		assert.equal(h.flushed(conn), false);
	});
});

test("Typed dismissal: a terminal answer ends steering, not the bound worker's Stop target", async () => {
	await withRoutedMic(async (h) => {
		let sse;
		h.holdAnswer = (stream) => {
			sse = stream;
		};
		const send = (payload) =>
			sse.write(`data: ${JSON.stringify({ type: "event", payload })}\n\n`);
		const submit = async (binding_id, request_id, generation) => {
			h.pushEvent({
				kind: "direct_submit",
				binding_id,
				request_id,
				text: "Synthetic job",
			});
			await waitUntil(
				() =>
					sse &&
					h.ackCalls.some((a) => a.request_id === request_id && a.accepted),
			);
			send({
				type: "computer_worker_started",
				worker_id: `worker-${generation}`,
			});
			send({
				type: "computer_hud_display",
				source: "system2",
				generation,
				hud_seq: 1,
				text: "Done",
				state: "done",
			});
			send({ type: "turn_end" });
			await waitUntil(
				() =>
					h.hudDisplayCalls.length >= generation &&
					!h.manager.activeDirectTasks.size &&
					!h.manager.sessionStream.activeWorkerId,
			);
		};
		const stop = async (binding_id) => {
			const request_id = `stop-${h.ackCalls.length}`;
			h.pushEvent({
				kind: "direct_cancel",
				binding_id,
				request_id,
				reason: "stop_button",
			});
			await waitUntil(() =>
				h.ackCalls.some((a) => a.request_id === request_id),
			);
		};
		await submit("typed-a", "11111111-1111-4111-8111-111111111111", 1);
		const session = h.manager.sessionLease.sessionId;
		await submit("typed-b", "22222222-2222-4222-8222-222222222222", 2);
		send({ type: "computer_worker_done", worker_id: "worker-1" });
		await stop("typed-a");
		assert.equal(h.interrupts, 0);
		assert.deepEqual(h.workerStops, []);
		await stop("typed-b");
		await waitUntil(() => h.workerStops.length === 1);
		assert.equal(h.interrupts, 1);
		assert.deepEqual(h.workerStops, [
			"/v1/desktop/computer/workers/worker-2/stop",
		]);
		await submit("typed-c", "33333333-3333-4333-8333-333333333333", 3);
		assert.equal(h.manager.sessionStream.workerIdForStop, "worker-3");
		send({ type: "computer_worker_done", worker_id: "worker-3" });
		await waitUntil(() => !h.manager.sessionStream.workerIdForStop);
		await stop("typed-c");
		assert.equal(h.workerStops.length, 1);
		assert.equal(h.manager.sessionLease.sessionId, session);
	}, false);
});

test("Live feedback: stale dismissal leaves a re-press untouched, Stop discards verification", async () => {
	await withRoutedMic(async (h, press) => {
		const old = press();
		await waitUntil(() => h.manager.getVoiceLockLiveState().mode === "live");
		const first = h.lastConn();
		h.pushEvent({
			kind: "voice_mute",
			binding_id: old.binding_id,
			voice_capture: old.voice_capture,
		});
		await waitUntil(() => first.closedByClient);
		const current = press();
		await waitUntil(
			() =>
				h.manager.getVoiceLockLiveState().mode === "live" &&
				h.lastConn() !== first,
		);
		const conn = h.lastConn();
		conn.sendJson({ type: "status", state: "verifying", episode_id: 1 });
		await waitUntil(() => h.cues().includes("verifying"));
		h.reset();
		const cancel = (event, reason) =>
			h.pushEvent({
				kind: "direct_cancel",
				binding_id: event.binding_id,
				voice_capture: event.voice_capture,
				reason,
			});
		cancel(old, "hud_hidden");
		cancel({ binding_id: "retired-binding" }, "stop_button");
		// Acknowledgements are a barrier on the real direct-event channel.
		await waitUntil(() => h.cancelPlaybackCalls || h.ackCalls.length >= 2);
		assert.equal(h.cancelPlaybackCalls, 0);
		assert.equal(conn.closedByClient, false);
		assert.ok(h.activeVoiceSlotSessionId);
		cancel(current, "stop_button");
		await waitUntil(
			() =>
				conn.closedByClient &&
				h.manager.getVoiceLockLiveState().mode === "idle",
		);
		assert.equal(h.flushed(conn), false);
		assert.equal(h.manager.getVoiceLockLiveState().cue, null);
		assert.equal(h.cancelPlaybackCalls, 1);
	});
});

for (const command of ["stop", "hide"]) {
	test(`Stage B: first ${command} after 4501 and a local re-press targets that generation`, async () => {
		await withRoutedMic(async (h, press) => {
			h.onWsConnection = (conn) => {
				conn.sendJson({
					type: "session.closed",
					close_code: 4501,
					fallback: "stage_a",
				});
				conn.closeWithCode(4501, "live_transcription_disabled");
			};
			const { binding_id: bindingId } = press();
			await waitUntil(() =>
				h.eventPolls.some((p) => p.host_voice_routing === false),
			);
			assert.equal(h.voiceToggleCalls[0].enabled, true);
			h.reset();
			// The Pill stopped and restarted locally, without asking main to start it.
			h.localCapture = {
				binding_id: bindingId,
				generation: process.hrtime.bigint().toString(),
			};
			const issue = () =>
				command === "stop"
					? h.manager.toggleVoice({ bindingId, enabled: false })
					: h.manager.hideHud(bindingId);
			await issue();
			const calls = command === "stop" ? h.voiceToggleCalls : h.hudHideCalls;
			assert.equal(calls.length, 1);
			assert.deepEqual(calls[0].voice_capture, h.localCapture);

			// A delayed snapshot is not permission to adopt a press newer than the command.
			const delayed = issue();
			h.localCapture = {
				binding_id: bindingId,
				generation: process.hrtime.bigint().toString(),
			};
			await delayed;
			assert.equal(calls.length, 2);
			assert.notDeepEqual(calls[1].voice_capture, h.localCapture);
		});
	});
}

test("Stage B: a working turn survives mic off/on, but not dismissal or a newer turn", async () => {
	await withRoutedMic(async (h, press) => {
		const admit = () =>
			h.lastConn().sendJson({
				type: "transcript.admitted",
				segment_seq: 1,
				episode_id: "e1",
				text: "Check my calendar",
				path: "radient_voice_lock_live",
				admission: { admitted: true },
				speaker_isolation: {},
			});
		const finish = (res, closeStream = true) => {
			const event = {
				type: "event",
				payload: {
					type: "message_end",
					message: { role: "assistant", content: "No meetings today." },
				},
			};
			const line = `data: ${JSON.stringify(event)}\n\n`;
			if (closeStream) {
				res.end(line);
			} else {
				res.write(line);
			}
		};
		const responses = [];
		h.holdAnswer = (res) => responses.push(res);
		const { binding_id: bindingId } = press();
		await waitUntil(() => h.manager.getVoiceLockLiveState().mode === "live");
		await waitUntil(() => responses.length >= 1, 2_000, "persistent SSE open");
		for (const outcome of ["answer", "refused", "superseded", "hidden"]) {
			h.reset();
			admit();
			await waitUntil(
				() => h.cueCalls.some((c) => c.cue === "working"),
				2_000,
				`${outcome}: working cue`,
			);
			await waitUntil(
				() => responses.length >= 1,
				2_000,
				`${outcome}: SSE connected`,
			);
			const working = h.cueCalls.find((c) => c.cue === "working");
			const first = responses.shift();
			h.activeStreamRes.end(); // Pill mic off: ordinary EOF, not a dismissal.
			if (outcome === "refused")
				await waitUntil(
					() => h.manager.getVoiceLockLiveState().mode === "idle",
				);
			const next = press();
			await waitUntil(() =>
				h.streamRequests.some(
					(p) => p.voice_capture.request_id === next.request_id,
				),
			);
			await waitUntil(() => h.manager.getVoiceLockLiveState().mode === "live");
			h.rejectAnswer = outcome === "refused";
			if (outcome === "hidden") await h.manager.hideHud(bindingId);
			if (outcome === "superseded") {
				admit();
				await waitUntil(
					() => h.cueCalls.filter((c) => c.cue === "working").length >= 2,
					2_000,
					"superseded second working cue",
				);
				// Persistent SSE stays open across turns: emit turn 2's reply on the
				// same open stream, then end it to simulate turn 1's late close.
				finish(first, false);
			}
			finish(first, true);
			await waitUntil(() => h.manager.activeDirectTasks.size === 0);
			const answered = h.hudDisplayCalls
				.filter((c) => c.state !== "streaming")
				.map((c) => c.request_id);
			const settled = h.cueCalls.filter((c) => c.cue === "settled");
			assert.deepEqual(
				answered,
				outcome === "hidden"
					? []
					: [h.cueCalls.findLast((c) => c.cue === "working").request_id],
				outcome,
			);
			assert.deepEqual(
				settled.map((c) => c.request_id),
				outcome === "refused" ? [working.request_id] : [],
				outcome,
			);
		}
	});
});

test("Stage B D1: even a successful ack must explicitly claim this press and generation", async () => {
	await withRoutedMic(async (h, press) => {
		for (const mismatch of [
			"generic",
			"request_id",
			"binding_id",
			"generation",
			"envelope",
		]) {
			h.ackOverride = (p) => ({
				ok: true,
				request_id: mismatch === "envelope" ? "another" : p.request_id,
				voice_claim:
					mismatch === "generic"
						? undefined
						: { ...p.voice_capture, [mismatch]: "another" },
			});
			const event = press();
			await waitUntil(
				() =>
					h.ackCalls.some(
						(ack) => ack.request_id === event.request_id && !ack.accepted,
					) || h.streamRequests.length,
			);
			assert.equal(h.wsConnections.length, 0, mismatch);
			assert.equal(h.voiceToggleCalls.length, 0, mismatch);
		}
	});
});

test("Stage B M1: an unclaimed event cannot take ownership of a running capture", async () => {
	await withRoutedMic(async (h, press) => {
		const b = press();
		await waitUntil(() => h.manager.getVoiceLockLiveState().mode === "live");
		h.ackOk = false;
		const old = press();
		await waitUntil(() =>
			h.ackCalls.some(
				(ack) => !ack.accepted && ack.request_id === old.request_id,
			),
		);
		await h.manager.toggleVoice({ bindingId: b.binding_id, enabled: false });
		assert.deepEqual(h.voiceToggleCalls.at(-1).voice_capture, b.voice_capture);
	});
});

test("Stage B D1: unknown or unsupported live support fails open to Stage A, while missing relay/session releases the press", async () => {
	await withRoutedMic(async (h, press) => {
		for (const failure of ["unknown", "unsupported"]) {
			h.reset();
			h.probe = (res) => {
				res.end(
					JSON.stringify({
						result: {
							voice_lock_live_supported:
								failure === "unknown" ? undefined : failure !== "unsupported",
						},
					}),
				);
			};
			press();
			await waitUntil(
				() =>
					h.voiceToggleCalls.some(
						(p) => p.enabled === true && p.stream_mode === false,
					),
				5000,
				`Stage A fallback for ${failure}`,
			);
			assert.equal(h.wsConnections.length, 0, failure);
			assert.equal(
				h.manager.getVoiceLockLiveState().mode,
				"stage_a_fallback",
				failure,
			);
			assert.deepEqual(h.notices, [], failure);
		}
		h.probe = null;
		for (const failure of ["no-session", "no-relay"]) {
			h.reset();
			h.noRelay = failure === "no-relay";
			h.noSession = failure === "no-session";
			const event = press();
			const released = () =>
				h.ackCalls.some(
					(ack) => ack.request_id === event.request_id && !ack.accepted,
				);
			await waitUntil(
				() =>
					released() || h.voiceToggleCalls.length || h.streamRequests.length,
			);
			assert.equal(
				h.voiceToggleCalls.some((p) => p.enabled),
				false,
				failure,
			);
			assert.equal(h.wsConnections.length, 0, failure);
			assert.equal(released(), true, failure);
		}
		h.noRelay = false;
		h.noSession = false;
	});
});

test("Stage B D1: a routed press keeps live through a probe outage after retry, and logs the probe failure", async () => {
	await withRoutedMic(async (h, press) => {
		for (const failure of ["503", "403", "reset"]) {
			h.reset();
			h.wsConnections.length = 0;
			h.streamRequests.length = 0;
			let probeAttempts = 0;
			h.probe = (res) => {
				probeAttempts += 1;
				if (failure === "reset") return res.destroy();
				res.writeHead(Number(failure), {
					"content-type": "application/json",
				});
				res.end(
					JSON.stringify({
						detail: failure === "403" ? "peer_uid_unknown" : "peer_uid_timeout",
					}),
				);
			};
			const event = press();
			await waitUntil(
				() =>
					h.manager.getVoiceLockLiveState().mode === "live" &&
					h.wsConnections.length === 1 &&
					h.streamRequests.length === 1,
				5_000,
				`live kept after a probe outage (${failure})`,
			);
			assert.equal(probeAttempts, 2, `probe retried once on ${failure}`);
			assert.equal(
				h.voiceToggleCalls.length,
				0,
				`no Stage A downgrade on ${failure}`,
			);
			assert.ok(
				h.warns.some(
					(line) =>
						line.includes("live voice probe failed (") &&
						line.includes("keeping last known live=true"),
				),
				`probe failure is logged for ${failure}`,
			);
			await h.manager.toggleVoice({
				enabled: false,
				bindingId: event.binding_id,
			});
			await waitUntil(
				() => h.manager.getVoiceLockLiveState().mode === "idle",
				3_000,
				`idle after stopping ${failure} live session`,
			);
		}
		h.probe = null;
	});
});

test("Stage B D1: a single transient 403 loopback peer-uid refusal on the live probe retries once and opens live", async () => {
	await withRoutedMic(async (h, press) => {
		let probeAttempts = 0;
		h.probe = (res) => {
			probeAttempts += 1;
			if (probeAttempts === 1) {
				// The daemon's peer-uid check could not see our socket's owner yet.
				res.writeHead(403, { "content-type": "application/json" });
				res.end(JSON.stringify({ detail: "peer_uid_unknown" }));
				return;
			}
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ result: { voice_lock_live_supported: true } }));
		};
		const event = press();
		await waitUntil(
			() =>
				h.manager.getVoiceLockLiveState().mode === "live" &&
				h.wsConnections.length === 1 &&
				h.streamRequests.length === 1,
			5_000,
			"live recovery after a 403 peer-uid refusal",
		);
		assert.equal(probeAttempts, 2);
		assert.equal(h.voiceToggleCalls.length, 0, "no Stage A downgrade");
		assert.equal(h.streamRequests[0]?.stream_mode, true);
		await h.manager.toggleVoice({
			enabled: false,
			bindingId: event.binding_id,
		});
		await waitUntil(
			() => h.manager.getVoiceLockLiveState().mode === "idle",
			3_000,
		);
	});
});

test("Stage B D1: a routed press whose probe failed with no live reading falls back to Stage A with a warning and a retry note", async () => {
	await withRoutedMic(async (h, press) => {
		let probeAttempts = 0;
		h.probe = (res) => {
			probeAttempts += 1;
			res.writeHead(503, { "content-type": "application/json" });
			res.end(JSON.stringify({ detail: "peer_uid_timeout" }));
		};
		press();
		await waitUntil(
			() =>
				h.voiceToggleCalls.some(
					(p) => p.enabled === true && p.stream_mode === false,
				),
			5_000,
			"Stage A fallback after a probe outage with no live reading",
		);
		assert.ok(probeAttempts >= 2, "the probe retried before giving up");
		assert.equal(h.wsConnections.length, 0);
		assert.equal(h.manager.getVoiceLockLiveState().mode, "stage_a_fallback");
		assert.ok(
			h.warns.some(
				(line) =>
					line.includes("live voice probe failed (http_503)") &&
					line.includes("keeping last known live=false"),
			),
			"the probe failure is logged",
		);
		assert.ok(
			h.warns.some((line) =>
				line.includes(
					"routed voice press falling back to Stage A (live probe failed: http_503)",
				),
			),
			"the Stage A fallback decision is logged",
		);
		await waitUntil(
			() =>
				h.cueCalls.some(
					(c) => c.cue === "refused" && c.code === "live_unavailable",
				),
			3_000,
			"a retry note is posted instead of dropping the press silently",
		);
	}, false);
});

test("Stage B D1: back-to-back routed downgrade presses each post live_unavailable (not throttled)", async () => {
	await withRoutedMic(async (h, press) => {
		h.probe = (res) => {
			res.writeHead(503, { "content-type": "application/json" });
			res.end(JSON.stringify({ detail: "peer_uid_timeout" }));
		};
		const retryNotes = () =>
			h.cueCalls.filter(
				(c) => c.cue === "refused" && c.code === "live_unavailable",
			);
		const first = press();
		await waitUntil(
			() =>
				h.manager.getVoiceLockLiveState().mode === "stage_a_fallback" &&
				retryNotes().length === 1,
			5_000,
			"first downgrade press cues live_unavailable",
		);
		const firstNoteAt = h.manager.voiceOutcomeNoteAtMs;
		await h.manager.toggleVoice({
			enabled: false,
			bindingId: first.binding_id,
		});
		await waitUntil(
			() => h.manager.getVoiceLockLiveState().mode === "idle",
			3_000,
			"idle after the first downgrade press",
		);

		// A second press right away: the default 8 s note throttle would swallow its cue.
		const second = press();
		await waitUntil(
			() => retryNotes().length === 2,
			5_000,
			"a second immediate downgrade press cues live_unavailable too",
		);
		assert.ok(
			Date.now() - firstNoteAt < 8_000,
			"both notes landed inside the 8 s throttle window",
		);
		await h.manager.toggleVoice({
			enabled: false,
			bindingId: second.binding_id,
		});
		await waitUntil(
			() => h.manager.getVoiceLockLiveState().mode === "idle",
			3_000,
		);
	}, false);
});

test("Stage B D1: single transient 503 or socket reset on live probe retries once and opens Live instead of downgrading to Stage A", async () => {
	await withRoutedMic(async (h, press) => {
		for (const failure of ["503", "reset"]) {
			h.reset();
			h.wsConnections.length = 0;
			let probeAttempts = 0;
			h.probe = (res) => {
				probeAttempts += 1;
				if (probeAttempts === 1) {
					if (failure === "reset") return res.destroy();
					res.writeHead(503, { "content-type": "application/json" });
					res.end(JSON.stringify({ detail: "peer_uid_timeout" }));
					return;
				}
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						result: { voice_lock_live_supported: true },
					}),
				);
			};

			const event = press();
			await waitUntil(
				() =>
					h.manager.getVoiceLockLiveState().mode === "live" &&
					h.wsConnections.length === 1 &&
					h.streamRequests.length === 1,
				5_000,
				`Live recovery after single transient ${failure}`,
			);
			assert.equal(probeAttempts, 2, `retried once on transient ${failure}`);
			assert.equal(
				h.voiceToggleCalls.length,
				0,
				`no Stage A downgrade on ${failure}`,
			);
			assert.equal(h.streamRequests[0]?.stream_mode, true, failure);
			assert.deepEqual(h.notices, [], failure);

			// Cleanly stop live capture before the next iteration.
			await h.manager.toggleVoice({
				enabled: false,
				bindingId: event.binding_id,
			});
			await waitUntil(
				() => h.manager.getVoiceLockLiveState().mode === "idle",
				3_000,
				`idle after stopping ${failure} live session`,
			);
		}

		// Non-transient 4xx and 200 unsupported must NOT retry.
		for (const nonRetryable of ["404", "unsupported"]) {
			h.reset();
			h.wsConnections.length = 0;
			let probeAttempts = 0;
			h.probe = (res) => {
				probeAttempts += 1;
				if (nonRetryable === "404") {
					res.writeHead(404, { "content-type": "application/json" });
					res.end(JSON.stringify({ detail: "not_found" }));
					return;
				}
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						result: { voice_lock_live_supported: false },
					}),
				);
			};

			const event = press();
			await waitUntil(
				() =>
					h.voiceToggleCalls.some(
						(p) => p.enabled === true && p.stream_mode === false,
					),
				5_000,
				`Stage A fallback without retry for ${nonRetryable}`,
			);
			assert.equal(probeAttempts, 1, `must not retry on ${nonRetryable}`);
			assert.equal(h.wsConnections.length, 0, nonRetryable);

			await h.manager.toggleVoice({
				enabled: false,
				bindingId: event.binding_id,
			});
			assert.equal(
				h.manager.getVoiceLockLiveState().mode,
				"idle",
				nonRetryable,
			);
		}
		h.probe = null;
	});
});

test("Stage B D1: caller cancel/revoke during live probe or retry backoff aborts immediately without a second request or opening Stage A/Live", async () => {
	await withRoutedMic(async (h, press) => {
		// 1. Cancel while attempt 1 is in flight (even if the server resets the socket): no retry, no Stage A/Live.
		h.reset();
		h.wsConnections.length = 0;
		let inFlightAttempts = 0;
		let held = null;
		h.probe = (res) => {
			inFlightAttempts += 1;
			held = res;
		};
		const event = press();
		await waitUntil(() => Boolean(held), 3_000, "attempt 1 held");
		h.pushEvent({
			kind: "direct_cancel",
			binding_id: event.binding_id,
			voice_capture: event.voice_capture,
			reason: "stop_button",
		});
		await waitUntil(
			() =>
				h.cancelPlaybackCalls >= 1 &&
				h.ackCalls.some(
					(a) => a.request_id === event.request_id && !a.accepted,
				),
			3_000,
			"revoked press cancelled",
		);
		held.destroy();
		await new Promise((r) => setTimeout(r, 180));
		assert.equal(inFlightAttempts, 1, "must not retry after caller cancel");
		assert.equal(h.voiceSlotCalls.length, 0);
		assert.equal(h.voiceToggleCalls.length, 0);
		assert.equal(h.streamRequests.length, 0);
		assert.equal(h.wsConnections.length, 0);

		// 2. Abort during the retry backoff after a transient 503: returns immediately without attempt 2.
		let backoffAttempts = 0;
		const controller = new AbortController();
		let abortTimer = null;
		let abortedAt = 0;
		h.probe = (res) => {
			backoffAttempts += 1;
			res.writeHead(503, { "content-type": "application/json" });
			res.on("finish", () => {
				if (backoffAttempts === 1) {
					abortTimer = setTimeout(() => {
						abortedAt = performance.now();
						controller.abort();
					}, 15);
				}
			});
			res.end(JSON.stringify({ detail: "peer_uid_timeout" }));
		};
		try {
			const relay = h.manager.getBackendRelay();
			const result = await h.manager.fetchVoiceLiveSupport(
				relay,
				controller.signal,
			);
			const abortReturnMs = performance.now() - abortedAt;
			assert.deepEqual(result, {
				liveSupported: null,
				activeSlotSessionId: null,
				failure: "aborted",
				routeAbsent: false,
			});
			assert.ok(
				abortedAt > 0 && abortReturnMs < 80,
				`expected immediate abort during backoff, took ${abortReturnMs.toFixed(1)} ms`,
			);
			await new Promise((r) => setTimeout(r, 180));
			assert.equal(
				backoffAttempts,
				1,
				"must not fire attempt 2 when aborted during backoff",
			);
		} finally {
			if (abortTimer) clearTimeout(abortTimer);
			h.probe = null;
		}
	});
});

test("Stage B D1: refreshVoiceLiveSupport and enableVoice use short retry backoff instead of 60s TTL on missing relay or transient 503", async () => {
	const { host, cleanup } = await loadModules();
	try {
		await withTempDir(async (dir) => {
			let nowMs = 1_000_000;
			let probeCalls = 0;
			let probeMode = "503";
			const h = await startLiveRound2Harness(host, dir, "probe-backoff", {
				noRelay: true,
				now: () => nowMs,
			});
			try {
				h.probe = (res) => {
					probeCalls += 1;
					if (probeMode === "503") {
						res.writeHead(503, { "content-type": "application/json" });
						res.end(JSON.stringify({ detail: "peer_uid_timeout" }));
						return;
					}
					res.writeHead(200, { "content-type": "application/json" });
					res.end(
						JSON.stringify({
							result: { voice_lock_live_supported: true },
						}),
					);
				};

				// 1. Boot with missing relay: must not lock out background probe for 60s.
				assert.equal(await h.manager.start(), true);
				await waitUntil(
					() => h.eventPolls.some((p) => p.host_voice_routing === false),
					2_000,
					"initial host_voice_routing: false declaration",
				);
				assert.equal(probeCalls, 0);
				assert.equal(h.eventPolls.at(-1).host_voice_routing, false);

				// Relay becomes available; still suppressed inside the 3s retry backoff.
				h.noRelay = false;
				nowMs += 2_999;
				h.manager.refreshVoiceLiveSupport();
				assert.equal(h.manager.voiceLiveProbeInFlight, null);
				assert.equal(probeCalls, 0);

				// At +3s (well before 60s TTL), probe retries and gets 503 x2 -> liveSupported: null.
				nowMs += 1;
				h.manager.refreshVoiceLiveSupport();
				assert.ok(h.manager.voiceLiveProbeInFlight);
				await waitUntil(
					() => !h.manager.voiceLiveProbeInFlight,
					2_000,
					"503 background probe completes",
				);
				assert.equal(probeCalls, 2, "single transient retry on 503");
				assert.equal(h.eventPolls.at(-1).host_voice_routing, false);

				// 2. After null probe result (503 x2), backoff is still 3s rather than 60s.
				probeMode = "live";
				nowMs += 2_999;
				h.manager.refreshVoiceLiveSupport();
				assert.equal(h.manager.voiceLiveProbeInFlight, null);
				assert.equal(probeCalls, 2);

				nowMs += 1;
				const pollsBeforeRecovery = h.eventPolls.length;
				h.manager.refreshVoiceLiveSupport();
				await waitUntil(
					() =>
						!h.manager.voiceLiveProbeInFlight &&
						h.eventPolls
							.slice(pollsBeforeRecovery)
							.some((p) => p.host_voice_routing === true),
					2_000,
					"host_voice_routing flips to true promptly on recovery",
				);
				assert.equal(probeCalls, 3);

				// 3. Definite boolean reading (true) is trusted for the full 60s TTL.
				nowMs += 59_999;
				h.manager.refreshVoiceLiveSupport();
				assert.equal(h.manager.voiceLiveProbeInFlight, null);
				assert.equal(probeCalls, 3);

				nowMs += 1;
				h.manager.refreshVoiceLiveSupport();
				await waitUntil(
					() => !h.manager.voiceLiveProbeInFlight && probeCalls === 4,
					2_000,
					"probe re-runs after full 60s TTL",
				);

				// 4. enableVoice() with null probe result (503 x2) also uses 3s retry backoff, not 60s.
				probeMode = "503";
				const callsBeforeEnable = probeCalls;
				const res = await h.manager.toggleVoice({
					enabled: true,
					bindingId: "backoff-enable-voice",
				});
				assert.equal(res.enabled, true);
				assert.equal(probeCalls, callsBeforeEnable + 2);
				await h.manager.toggleVoice({
					enabled: false,
					bindingId: "backoff-enable-voice",
				});

				probeMode = "live";
				nowMs += 2_999;
				h.manager.refreshVoiceLiveSupport();
				assert.equal(h.manager.voiceLiveProbeInFlight, null);
				assert.equal(probeCalls, callsBeforeEnable + 2);

				nowMs += 1;
				h.manager.refreshVoiceLiveSupport();
				await waitUntil(
					() =>
						!h.manager.voiceLiveProbeInFlight &&
						probeCalls === callsBeforeEnable + 3,
					2_000,
					"background recovery runs 3s after enableVoice null probe",
				);
			} finally {
				await h.close();
			}
		});
	} finally {
		cleanup();
	}
});

test("Stage B D1: a transient 404 on the live probe keeps the last reading and short-retries instead of pinning the 60s TTL, while a press still selects Stage A", async () => {
	const { host, cleanup } = await loadModules();
	try {
		await withTempDir(async (dir) => {
			let nowMs = 2_000_000;
			let probeCalls = 0;
			let probeMode = "live";
			const h = await startLiveRound2Harness(host, dir, "probe-404", {
				now: () => nowMs,
			});
			try {
				h.probe = (res) => {
					probeCalls += 1;
					if (probeMode === "404") {
						res.writeHead(404, { "content-type": "application/json" });
						res.end(JSON.stringify({ detail: "not_found" }));
						return;
					}
					res.writeHead(200, { "content-type": "application/json" });
					res.end(
						JSON.stringify({
							result: { voice_lock_live_supported: true },
						}),
					);
				};

				assert.equal(await h.manager.start(), true);
				await waitUntil(
					() => h.eventPolls.some((p) => p.host_voice_routing === true),
					2_000,
					"initial live declaration",
				);
				assert.equal(probeCalls, 1);

				// 1. Daemon mid-restart: past the 60 s TTL the probe answers 404. Not a live verdict:
				// keep the last reading, do not flip the declaration, retry in 3 s not 60 s.
				probeMode = "404";
				nowMs += 60_000;
				const pollsBefore404 = h.eventPolls.length;
				h.manager.refreshVoiceLiveSupport();
				assert.ok(h.manager.voiceLiveProbeInFlight);
				await waitUntil(
					() => !h.manager.voiceLiveProbeInFlight && probeCalls === 2,
					2_000,
					"404 background probe completes without retrying",
				);
				assert.equal(probeCalls, 2, "404 is not retried");
				assert.equal(
					h.manager.voiceLiveSupported,
					true,
					"a 404 keeps the last known live reading",
				);
				assert.equal(
					h.manager.voiceLiveProbeNextAllowedAtMs,
					nowMs + 3_000,
					"404 uses the 3 s retry, not the 60 s TTL",
				);
				assert.equal(
					h.eventPolls
						.slice(pollsBefore404)
						.some((p) => p.host_voice_routing === false),
					false,
					"a transient 404 never flips host_voice_routing to false",
				);

				// 2. Still suppressed inside the 3 s retry window, retried right after it.
				probeMode = "live";
				nowMs += 2_999;
				h.manager.refreshVoiceLiveSupport();
				assert.equal(h.manager.voiceLiveProbeInFlight, null);
				assert.equal(probeCalls, 2);
				nowMs += 1;
				h.manager.refreshVoiceLiveSupport();
				await waitUntil(
					() => !h.manager.voiceLiveProbeInFlight && probeCalls === 3,
					2_000,
					"probe re-runs 3 s after the 404",
				);
				assert.equal(h.manager.voiceLiveSupported, true);
				assert.equal(
					h.manager.voiceLiveProbeNextAllowedAtMs,
					nowMs + 60_000,
					"a definite reading still earns the full TTL",
				);

				// 3. A routed press against a missing route still lands in Stage A: no live dial,
				// no failed-hand-off retry note, and the probe cooldown stays on the short retry.
				probeMode = "404";
				const warnsBeforePress = h.warns.length;
				const cuesBeforePress = h.cueCalls.length;
				const wsBeforePress = h.wsConnections.length;
				h.pushEvent({
					kind: "voice_toggle",
					enabled: true,
					binding_id: "probe-404-press",
					request_id: "22222222-2222-4222-8222-000000000001",
				});
				await waitUntil(
					() =>
						h.voiceToggleCalls.some(
							(p) => p.enabled === true && p.stream_mode === false,
						),
					5_000,
					"a 404 on the press probe still selects Stage A",
				);
				assert.equal(h.wsConnections.length, wsBeforePress, "no live WS dial");
				assert.ok(
					h.warns
						.slice(warnsBeforePress)
						.some((line) =>
							line.includes(
								"routed voice press falling back to Stage A (daemon has no desktop voice route)",
							),
						),
					"the missing-route fallback is logged",
				);
				assert.equal(
					h.cueCalls
						.slice(cuesBeforePress)
						.some((c) => c.cue === "refused" && c.code === "live_unavailable"),
					false,
					"a missing route is not a failed hand-off note",
				);
				assert.equal(
					h.manager.voiceLiveProbeNextAllowedAtMs,
					nowMs + 3_000,
					"the press probe result also uses the 3 s retry",
				);
				await h.manager.toggleVoice({
					enabled: false,
					bindingId: "probe-404-press",
				});
				await waitUntil(
					() => h.manager.getVoiceLockLiveState().mode === "idle",
					3_000,
				);
			} finally {
				await h.close();
			}
		});
	} finally {
		cleanup();
	}
});

test("Stage B D1: a routed press never waits out a slow live probe — the cached reading decides and the probe revalidates in the background", async () => {
	const { host, cleanup } = await loadModules();
	try {
		await withTempDir(async (dir) => {
			const nowMs = 3_000_000;
			let probeCalls = 0;
			let stalledProbe = null;
			const h = await startLiveRound2Harness(host, dir, "press-probe-budget", {
				now: () => nowMs,
				voiceLiveProbePressBudgetMs: 60,
			});
			try {
				assert.equal(await h.manager.start(), true);
				await waitUntil(
					() => h.eventPolls.some((p) => p.host_voice_routing === true),
					2_000,
					"initial live declaration",
				);
				assert.equal(h.manager.voiceLiveSupported, true);

				// The daemon stalls on the probe, as under host load where the probe ran out
				// its full 2 x 3 s timeout: the 2026-12-29 14:19 press waited 6.256 s before
				// the live stream even began. The press must not wait it out.
				h.probe = (res) => {
					probeCalls += 1;
					if (probeCalls === 1) {
						stalledProbe = res;
						return;
					}
					res.writeHead(503, { "content-type": "application/json" });
					res.end(JSON.stringify({ detail: "peer_uid_timeout" }));
				};
				const pressedAt = performance.now();
				h.pushEvent({
					kind: "voice_toggle",
					enabled: true,
					binding_id: "probe-budget-press",
					request_id: "33333333-3333-4333-8333-000000000001",
				});
				await waitUntil(
					() =>
						h.manager.getVoiceLockLiveState().mode === "live" &&
						h.wsConnections.length === 1,
					5_000,
					"live session starts on the cached reading",
				);
				const pressMs = performance.now() - pressedAt;
				assert.ok(
					pressMs < 1_500,
					`press reached the live stream in ${Math.round(pressMs)} ms, not the probe timeout`,
				);
				assert.equal(probeCalls, 1, "the stalled probe is still the same one");
				assert.equal(h.voiceToggleCalls.length, 0, "no Stage A downgrade");
				assert.ok(
					h.warns.some((line) =>
						line.includes("live voice probe still pending after"),
					),
					"the budget expiry is logged",
				);

				// The same probe still lands: its transient refusal retries once and the
				// failure keeps the last known live reading (PR #2787 invariant).
				stalledProbe.writeHead(503, { "content-type": "application/json" });
				stalledProbe.end(JSON.stringify({ detail: "peer_uid_timeout" }));
				await waitUntil(
					() =>
						h.warns.some(
							(line) =>
								line.includes("live voice probe failed (http_503)") &&
								line.includes("keeping last known live=true"),
						),
					2_000,
					"the background probe logs its failure",
				);
				assert.equal(probeCalls, 2, "the background probe still retried once");
				assert.equal(h.manager.voiceLiveSupported, true);
				assert.equal(
					h.manager.voiceLiveProbeNextAllowedAtMs,
					nowMs + 3_000,
					"the failed background probe uses the 3 s retry, not the 60 s TTL",
				);
				await h.manager.toggleVoice({
					enabled: false,
					bindingId: "probe-budget-press",
				});
				await waitUntil(
					() => h.manager.getVoiceLockLiveState().mode === "idle",
					3_000,
				);
			} finally {
				await h.close();
			}
		});
	} finally {
		cleanup();
	}
});

const transientLiveClose = {
	type: "session.closed",
	close_code: 4503,
	reason: "live_transport_unavailable",
	fallback: "stage_a",
};

test("Live transport: only paired daemon authorization switches this press to Stage A, without replay or a dark latch", async () => {
	await withRoutedMic(async (h, press) => {
		let utterances = 0;
		h.utterance = (res) => {
			utterances++;
			res.end("{}");
		};
		const fallback = (conn) => {
			conn.sendJson(transientLiveClose);
			conn.closeWithCode(4503, transientLiveClose.reason);
		};
		for (const startup of [true, false]) {
			h.reset();
			if (startup) h.onWsConnection = fallback;
			const event = press();
			if (!startup) {
				await waitUntil(
					() => h.manager.getVoiceLockLiveState().mode === "live",
				);
				fallback(h.wsConnections.at(-1));
			}
			await waitUntil(() => h.voiceToggleCalls.length);
			assert.deepEqual(h.voiceToggleCalls, [
				{
					binding_id: event.binding_id,
					voice_capture: event.voice_capture,
					enabled: true,
					stream_mode: false,
					discard_live_prefix: true,
				},
			]);
			assert.equal(h.manager.getVoiceLockLiveState().mode, "stage_a_fallback");
			assert.equal(utterances, 0);
			assert.deepEqual(h.notices, []);
			assert.deepEqual(h.hudDisplayCalls, []);
			await h.manager.toggleVoice({
				enabled: false,
				bindingId: event.binding_id,
			});
			// userVoiceScope also takes non-declaring (wait_ms: 0) snapshots.
			const declarations = h.eventPolls.filter((p) => p.wait_ms !== 0);
			assert.ok(
				declarations.length &&
					declarations.every((p) => p.host_voice_routing === true),
			);
		}
	});
});

test("Live transport: a companion without prefix discard still fails open smoothly to Stage A", async () => {
	await withRoutedMic(
		async (h, press) => {
			press();
			await waitUntil(() => h.manager.getVoiceLockLiveState().mode === "live");
			const conn = h.lastConn();
			conn.sendJson(transientLiveClose);
			conn.closeWithCode(4503, transientLiveClose.reason);
			await waitUntil(() => h.voiceToggleCalls.length);
			assert.deepEqual(
				h.voiceToggleCalls.map((c) => c.enabled),
				[true],
			);
			assert.equal(h.voiceToggleCalls[0].stream_mode, false);
			assert.equal(h.voiceToggleCalls[0].discard_live_prefix, undefined);
			assert.equal(h.manager.getVoiceLockLiveState().mode, "stage_a_fallback");
			assert.deepEqual(h.notices, []);
			assert.deepEqual(h.hudDisplayCalls, []);
		},
		true,
		{ legacyFallback: true },
	);
});

test("Live transport: bare, conflicting, malformed or Voice Lock 4503/4402 closes fail open silently to Stage A without requiring voiceprint or draft review", async () => {
	await withRoutedMic(
		async (h, press) => {
			for (const [changes, code, reason] of [
				[null],
				[{ reason: "isolation_unavailable" }],
				[{ reason: undefined }],
				[{ fallback: null }],
				[{ close_code: 4402 }],
				[{}, 4402],
				[{}, 4503, "personal_auth_required"],
				["duplicate"],
				[
					{ close_code: 4501, reason: "personal_auth_required" },
					4501,
					"live_transcription_disabled",
				],
			]) {
				h.reset();
				h.onWsConnection = (conn) => {
					if (changes === "duplicate")
						conn.sendJson({ ...transientLiveClose, fallback: null });
					if (changes) conn.sendJson({ ...transientLiveClose, ...changes });
					conn.closeWithCode(code ?? 4503, reason ?? transientLiveClose.reason);
				};
				const event = press();
				await waitUntil(() => h.voiceToggleCalls.length);
				assert.equal(h.voiceToggleCalls[0].enabled, true);
				assert.equal(h.voiceToggleCalls[0].stream_mode, false);
				assert.equal(
					h.manager.getVoiceLockLiveState().mode,
					"stage_a_fallback",
				);
				assert.deepEqual(h.notices, []);
				assert.equal(h.cues().includes("ended"), false);

				// Verify Stage A fallback utterance submits directly without require_voiceprint or review_draft!
				let capturedForm = "";
				h.utterance = (res, raw) => {
					capturedForm = raw;
					res.end(
						JSON.stringify({
							result: {
								text: "open steam",
								admission: { status: "admitted" },
							},
						}),
					);
				};
				const reqId = "cccccccc-cccc-4ccc-8ccc-000000000001";
				h.pushEvent({
					kind: "voice_utterance",
					binding_id: event.binding_id,
					voice_capture: event.voice_capture,
					request_id: reqId,
					audio_b64: "AAAAAA==",
					sample_rate: 16000,
				});
				await waitUntil(() => capturedForm.length > 0);
				assert.equal(
					capturedForm.includes('name="require_voiceprint"'),
					false,
					"Stage A fallback must NOT send require_voiceprint",
				);
				assert.equal(
					capturedForm.includes('name="review_draft"'),
					false,
					"Stage A fallback must NOT force review_draft",
				);
			}
		},
		true,
		{ reviewDraft: true },
	);
});

test("Stage B D1: a bare 4501 or conflicting close frame fails open smoothly to Stage A silently", async () => {
	await withRoutedMic(async (h, press) => {
		for (const conflicting of [false, true]) {
			h.reset();
			h.onWsConnection = (conn) => {
				if (conflicting)
					conn.sendJson({
						type: "session.closed",
						close_code: 4402,
						fallback: "stage_a",
					});
				conn.closeWithCode(4501, "live_transcription_disabled");
			};
			const event = press();
			await waitUntil(() => h.voiceToggleCalls.length > 0);
			assert.equal(h.voiceToggleCalls[0].enabled, true);
			assert.equal(h.voiceToggleCalls[0].stream_mode, false);
			assert.deepEqual(
				h.voiceToggleCalls[0].voice_capture,
				event.voice_capture,
			);
			assert.equal(h.manager.getVoiceLockLiveState().mode, "stage_a_fallback");
			assert.deepEqual(h.notices, []);
			assert.equal(h.cues().includes("ended"), false);
		}
	});
});

test("Stage B M1: hide during a claimed probe cannot install over a newer same-binding capture", async () => {
	await withRoutedMic(async (h, press) => {
		let held;
		h.probe = (res) => {
			held = res;
		};
		const a = press();
		await waitUntil(() => held);
		h.probe = null;
		await h.manager.hideHud(a.binding_id);
		const b = press();
		await waitUntil(() => h.manager.getVoiceLockLiveState().mode === "live");
		held.end(JSON.stringify({ result: { voice_lock_live_supported: true } }));
		await waitUntil(
			() =>
				h.ackCalls.some(
					(ack) => !ack.accepted && ack.request_id === a.request_id,
				) || h.streamRequests.length > 1,
		);
		assert.equal(h.wsConnections.length, 1);
		assert.deepEqual(h.streamRequests[0].voice_capture, b.voice_capture);
		assert.equal(h.voiceToggleCalls.length, 0);
		assert.equal(h.manager.getVoiceLockLiveState().mode, "live");
	});
});

test("Stage B M1: a delayed superseded disable cannot end the next capture on the same binding", async () => {
	await withRoutedMic(async (h, press) => {
		let reply;
		let closing;
		// Observe completion, not a wall-clock grace period after the HTTP response.
		const close = h.manager.handleLiveBridgeClosed.bind(h.manager);
		h.manager.handleLiveBridgeClosed = (...args) => {
			closing = close(...args);
			return closing;
		};
		h.holdDisable = (done) => {
			reply = done;
		};
		const a = press();
		await waitUntil(() => h.manager.getVoiceLockLiveState().mode === "live");
		h.lastConn().sendJson({
			type: "session.closed",
			reason: "superseded",
			close_code: 4409,
			fallback: null,
		});
		h.lastConn().closeWithCode(4409, "superseded");
		await waitUntil(() => reply);
		h.holdDisable = null;
		press();
		await waitUntil(() => h.manager.getVoiceLockLiveState().mode === "live");
		reply();
		await closing;
		assert.equal(h.cues().includes("ended"), false);
		assert.equal(h.notices.length, 0);
		assert.deepEqual(h.voiceToggleCalls[0].voice_capture, a.voice_capture);
	});
});

test("Stage B round 2 (D1): a Pill mic press is routed through main only while live mode is declared; otherwise nothing changes on the wire", async () => {
	const { host, cleanup: cleanupHost } = await loadModules();
	const harnesses = [];
	const WAIT_MS = 6000;
	try {
		await withTempDir(async (dir) => {
			const liveDir = join(dir, "live");
			mkdirSync(liveDir, { recursive: true });
			const h = await startLiveRound2Harness(host, liveDir, "unit-test-r2-a");
			harnesses.push(h);
			assert.equal(await h.manager.start(), true);

			// Main declares routing on the long-poll once the daemon reports live support.
			await waitUntil(
				() => h.eventPolls.some((p) => p.host_voice_routing === true),
				WAIT_MS,
				"main declares host_voice_routing: true",
			);
			assert.ok(h.voiceProbeCount >= 1);

			// --- Pill press -> claimed -> live bridge started (never Stage A) ---
			h.reset();
			const pressId = "11111111-1111-4111-8111-111111111101";
			const press = h.pushEvent({
				kind: "voice_toggle",
				request_id: pressId,
				binding_id: "r2-pill",
				enabled: true,
			});
			await waitUntil(
				() =>
					h.streamRequests.length === 1 &&
					h.manager.getVoiceLockLiveState().mode === "live",
				WAIT_MS,
				"Pill press starts the live bridge",
			);
			assert.deepEqual(
				h.ackCalls.filter((a) => a.request_id === pressId),
				[
					{
						request_id: pressId,
						accepted: true,
						voice_capture: press.voice_capture,
						error: null,
						partial_transcript: null,
					},
				],
				"main claims the press exactly once before starting anything",
			);
			assert.deepEqual(h.streamRequests[0], {
				binding_id: "r2-pill",
				stream_mode: true,
				voice_capture: press.voice_capture,
			});
			assert.equal(h.manager.getVoiceLockLiveState().bindingId, "r2-pill");
			assert.equal(
				h.voiceToggleCalls.some((c) => c.enabled === true),
				false,
				"a routed press must not also enable Stage A capture",
			);
			const pillConn = h.lastConn();

			// The Pill turns the mic off locally: the companion ends its stream cleanly, and
			// with no discard marker the half-finished utterance is committed (session.flush).
			h.activeStreamRes.end();
			await waitUntil(
				() =>
					pillConn.closedByClient &&
					h.manager.getVoiceLockLiveState().mode === "idle",
				WAIT_MS,
				"clean companion EOF ends the session",
			);
			assert.equal(h.flushed(pillConn), true);
			assert.equal(h.notices.length, 0);

			// --- A press main could not claim in time starts nothing ---
			h.reset();
			h.ackOk = false;
			const wsBefore = h.wsConnections.length;
			const lateId = "11111111-1111-4111-8111-111111111102";
			h.pushEvent({
				kind: "voice_toggle",
				request_id: lateId,
				binding_id: "r2-pill-late",
				enabled: true,
			});
			await waitUntil(
				() => h.ackCalls.some((a) => a.request_id === lateId),
				WAIT_MS,
				"main attempts the claim",
			);
			await new Promise((ok) => setTimeout(ok, 400));
			assert.equal(h.streamRequests.length, 0);
			assert.equal(h.voiceToggleCalls.length, 0);
			assert.equal(h.wsConnections.length, wsBefore);
			assert.equal(h.manager.getVoiceLockLiveState().mode, "idle");
			h.ackOk = true;

			// --- Starting fails on the companion: the mic is explicitly closed ---
			h.reset();
			h.streamHandlerOverride = (_open, res) => {
				res.writeHead(409, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						proto: 1,
						ok: false,
						error: {
							code: "calibration_in_progress",
							message: "Calibration sample capture is in progress.",
						},
					}),
				);
			};
			h.pushEvent({
				kind: "voice_toggle",
				request_id: "11111111-1111-4111-8111-111111111103",
				binding_id: "r2-pill-409",
				enabled: true,
			});
			await waitUntil(
				() =>
					h.voiceToggleCalls.some(
						(c) => c.enabled === false && c.binding_id === "r2-pill-409",
					),
				WAIT_MS,
				"a failed routed start posts /voice/toggle false",
			);
			assert.equal(
				h.voiceToggleCalls.some((c) => c.enabled === true),
				false,
			);

			// --- Hub has live off (4501): Stage A for this press, and routing is withdrawn ---
			h.reset();
			const pollsBefore = h.eventPolls.length;
			h.onWsConnection = (conn) => {
				conn.sendJson({
					type: "session.closed",
					reason: "live_transcription_disabled",
					close_code: 4501,
					fallback: "stage_a",
				});
				conn.closeWithCode(4501, "live_transcription_disabled");
			};
			h.pushEvent({
				kind: "voice_toggle",
				request_id: "11111111-1111-4111-8111-111111111104",
				binding_id: "r2-pill-dark",
				enabled: true,
			});
			await waitUntil(
				() =>
					h.manager.getVoiceLockLiveState().mode === "stage_a_fallback" &&
					h.voiceToggleCalls.some(
						(c) =>
							c.enabled === true &&
							c.stream_mode === false &&
							c.binding_id === "r2-pill-dark",
					),
				WAIT_MS,
				"4501 on a routed press falls back to Stage A",
			);
			assert.equal(h.notices.length, 0);
			await waitUntil(
				() =>
					h.eventPolls
						.slice(pollsBefore)
						.some((p) => p.host_voice_routing === false),
				WAIT_MS,
				"after 4501 main stops declaring routing, so the Pill goes local again",
			);
			assert.equal(
				h.eventPolls[h.eventPolls.length - 1].host_voice_routing,
				false,
			);

			// --- Daemon reports live unsupported: routing is declared false, never true ---
			const offDir = join(dir, "off");
			mkdirSync(offDir, { recursive: true });
			const off = await startLiveRound2Harness(host, offDir, "unit-test-r2-b", {
				liveSupported: false,
			});
			harnesses.push(off);
			assert.equal(await off.manager.start(), true);
			await waitUntil(
				() => off.voiceProbeCount >= 1 && off.eventPolls.length >= 3,
				WAIT_MS,
				"polls with live unsupported",
			);
			assert.equal(
				off.eventPolls.some((p) => p.host_voice_routing === false),
				true,
				"live unsupported declares false",
			);
			assert.equal(
				off.eventPolls.some((p) => p.host_voice_routing === true),
				false,
				"live unsupported must never declare true",
			);

			// --- A companion without the capability: the poll is byte-for-byte what it was ---
			const legacyDir = join(dir, "legacy");
			mkdirSync(legacyDir, { recursive: true });
			const legacy = await startLiveRound2Harness(
				host,
				legacyDir,
				"unit-test-r2-c",
				{
					capabilities: ["ax", "hud", "voice", "voice_sample", "voice_stream"],
				},
			);
			harnesses.push(legacy);
			assert.equal(await legacy.manager.start(), true);
			await waitUntil(
				() => legacy.eventPolls.length >= 3,
				WAIT_MS,
				"legacy companion polls",
			);
			for (const poll of legacy.eventPolls) {
				assert.deepEqual(
					Object.keys(poll).sort(),
					["ack_seq", "after_seq", "wait_ms"],
					"no new field may reach a companion that does not advertise voice_host_routing",
				);
			}
			assert.equal(
				legacy.voiceProbeCount,
				0,
				"no background GET /v1/desktop/voice for a companion that cannot route",
			);
			assert.equal(legacy.cueCalls.length, 0);
		});
	} finally {
		for (const h of harnesses) await h.close();
		cleanupHost();
	}
});

test("Stage B round 2 (D2/D3/D5): only server-verified speech interrupts; verifying, reconnecting, working and refused reach the HUD as cues with zero user words", async () => {
	const { host, cleanup: cleanupHost } = await loadModules();
	let h = null;
	const WAIT_MS = 6000;
	const USER_WORDS = "zebra-quartz-unverified-user-words";
	try {
		await withTempDir(async (dir) => {
			h = await startLiveRound2Harness(host, dir, "unit-test-r2-cues");
			assert.equal(await h.manager.start(), true);
			const bindingId = "r2-cues";
			let conn = await h.startLive(bindingId);
			await new Promise((ok) => setTimeout(ok, 150));
			assert.deepEqual(
				h.cues(),
				[],
				"session.ready costs no cue: /voice/stream already shows listening",
			);
			h.reset();

			// Ambient checks without an onset must not flash a retry or re-send listening.
			const statsBefore = h.manager.getVoiceLockStats();
			conn.sendJson({
				type: "status",
				state: "filtered_bystander",
				episode_id: "e1",
			});
			conn.sendJson({
				type: "status",
				state: "insufficient_audio",
				episode_id: "e2",
			});
			conn.sendJson({
				type: "status",
				state: "filtered_bystander",
				episode_id: "e3",
			});
			await waitUntil(
				() => {
					const stats = h.manager.getVoiceLockStats();
					return (
						stats.filteredCount === statsBefore.filteredCount + 2 &&
						stats.insufficientAudioCount ===
							statsBefore.insufficientAudioCount + 1
					);
				},
				WAIT_MS,
				"bystander statuses are counted",
			);
			await new Promise((ok) => setTimeout(ok, 150));
			assert.equal(
				h.cancelPlaybackCalls,
				0,
				"a bystander must not cut playback",
			);
			assert.deepEqual(h.cues(), []);
			h.reset();
			assert.equal(h.hudDisplayCalls.length, 0);
			assert.equal(h.notices.length, 0);

			// --- The enrolled user speaks: verified speech interrupts and lights the Pill ---
			conn.sendJson({
				type: "status",
				state: "speech_detected",
				episode_id: "e4",
			});
			await waitUntil(
				() => h.cues().includes("speech_detected"),
				WAIT_MS,
				"speech_detected cue",
			);
			assert.equal(
				h.cancelPlaybackCalls,
				1,
				"speech_detected runs the voice_onset interrupt path exactly once",
			);
			conn.sendJson({ type: "status", state: "verifying", episode_id: 4 });
			// A negative verdict ends verification even if the old cue arrives again.
			// A bystander verdict that ends a VISIBLE verification is a visible outcome
			// now (self-dismissing retry note), so the operator never sees a follow-up
			// utterance silently vanish (2026-12-25 live voice).
			conn.sendJson({
				type: "status",
				state: "filtered_bystander",
				episode_id: 4,
			});
			conn.sendJson({ type: "status", state: "listening", episode_id: 4 });
			conn.sendJson({ type: "status", state: "verifying", episode_id: 4 });
			await waitUntil(
				() => h.cues().length >= 3,
				WAIT_MS,
				"verifying then back to listening",
			);
			await new Promise((ok) => setTimeout(ok, 150));
			assert.deepEqual(
				h.cues(),
				["speech_detected", "verifying", "refused", "listening"],
				"cues arrive in order, the bystander note is visible, and a repeated listening is not re-sent",
			);
			const bystanderNote = h.cueCalls.find((cue) => cue.cue === "refused");
			assert.equal(bystanderNote.code, "voice_lock_bystander");
			assert.equal(h.cancelPlaybackCalls, 1);
			for (const cue of h.cueCalls) {
				assert.deepEqual(
					Object.keys(cue).sort(),
					cue.cue === "refused"
						? ["binding_id", "code", "cue", "voice_capture"]
						: ["binding_id", "cue", "voice_capture"],
				);
				assert.deepEqual(cue.voice_capture, h.capture);
				assert.equal(cue.binding_id, bindingId);
			}
			assert.equal(h.hudDisplayCalls.length, 0);
			assert.equal(h.notices.length, 0);

			// --- Reconnecting shows, and the next session.ready returns to listening ---
			h.reset();
			conn.sendJson({
				type: "session.reconnecting",
				reason: "upstream_restart",
				close_code: 1012,
				attempt: 1,
			});
			await waitUntil(
				() => h.cues().includes("reconnecting"),
				WAIT_MS,
				"reconnecting cue",
			);
			conn.sendJson({
				type: "session.ready",
				session_id: "b1b2c3d4e508",
				live_session_id: "vls_r2_resumed",
				sensitivity: "standard",
				heartbeat_interval_ms: 25000,
				max_duration_secs: 3600,
				resumed: true,
			});
			await waitUntil(
				() => h.cues().length === 2,
				WAIT_MS,
				"listening after session.ready",
			);
			assert.deepEqual(h.cues(), ["reconnecting", "listening"]);
			assert.equal(h.manager.getVoiceLockLiveState().mode, "live");
			assert.equal(h.notices.length, 0);

			// Queue a cue directly before a synchronous answer. Working must not arrive last.
			h.reset();
			conn.sendJson({ type: "status", state: "verifying", episode_id: 5 });
			conn.sendJson({
				type: "transcript.admitted",
				segment_seq: 1,
				episode_id: 5,
				text: USER_WORDS,
				path: "radient_voice_lock_live",
				admission: { admitted: true, assistant_reply: "Opened Calendar." },
				speaker_isolation: {},
			});
			conn.sendJson({ type: "status", state: "verifying", episode_id: 5 });
			await waitUntil(
				() => h.hudDisplayCalls.length === 1,
				WAIT_MS,
				"answer card after an admitted transcript",
			);
			assert.equal(h.manager.getVoiceLockLiveState().cue, "listening");
			assert.deepEqual(h.delivery, ["verifying", "working", "answer"]);
			const working = h.cueCalls.filter((c) => c.cue === "working");
			assert.equal(
				working.length,
				1,
				"working cue is sent once per admitted turn (collapsed listening+working+user_text)",
			);
			assert.equal(working[0].user_text, USER_WORDS);
			assert.match(working[0].request_id, RE_UUID_V4_LOOSE);
			assert.equal(h.hudDisplayCalls[0].text, "Opened Calendar.");
			assert.equal(h.hudDisplayCalls[0].request_id, working[0].request_id);
			await new Promise((ok) => setTimeout(ok, 150));
			assert.equal(
				h.cues().includes("settled"),
				false,
				"the answer card ends the working state by itself",
			);

			// --- Admitted with no answer yet, then the user speaks over it (barge_in) ---
			// D7: barge_in cuts playback and sets a temporary HUD hold WITHOUT prematurely
			// aborting the pending turn (so bystanders/refusals resume cleanly), and never
			// drops the live WS; an explicit user stop cancels and settles the pending turn.
			h.reset();
			conn.sendJson({
				type: "transcript.admitted",
				segment_seq: 2,
				episode_id: "e6",
				text: USER_WORDS,
				path: "radient_voice_lock_live",
				admission: { admitted: true },
				speaker_isolation: {},
			});
			await waitUntil(
				() => h.cues().includes("working"),
				WAIT_MS,
				"working cue for the pending turn",
			);
			const pendingRequestId = h.cueCalls.find(
				(c) => c.cue === "working",
			).request_id;
			// No-onset ambient noise must leave the active working HUD alone.
			const before = h.cues();
			for (const code of [
				"computer_ambient",
				"empty_transcript",
				"voice_lock_filtered",
				"voice_lock_insufficient_audio",
			]) {
				conn.sendJson({ type: "transcript.refused", code, text: USER_WORDS });
			}
			conn.sendJson({ type: "status", state: "filtered_bystander" });
			await waitUntil(
				() =>
					h.manager.getVoiceLockStats().filteredCount >
					statsBefore.filteredCount + 3,
			);
			await h.manager.liveCueChain;
			assert.deepEqual(h.cues(), before);
			assert.equal(
				h.manager.activeDirectTasks.get(bindingId)?.requestId,
				pendingRequestId,
			);
			h.pushEvent({
				kind: "direct_cancel",
				request_id: pendingRequestId,
				binding_id: bindingId,
				reason: "barge_in",
			});
			await waitUntil(
				() => h.cancelPlaybackCalls >= 1,
				WAIT_MS,
				"barge_in cuts playback",
			);
			await new Promise((ok) => setTimeout(ok, 120));
			assert.equal(
				h.cues().includes("settled"),
				false,
				"D7: barge_in holds the pending turn without prematurely aborting/settling it",
			);
			assert.equal(
				h.manager.getVoiceLockLiveState().mode,
				"live",
				"barge_in holds the turn, not the listening session",
			);
			assert.equal(conn.closedByClient, false);
			assert.equal(h.flushed(conn), false);

			// Stop now dismisses locally. No late settled cue may revive the removed HUD.
			h.pushEvent({
				kind: "direct_cancel",
				request_id: pendingRequestId,
				binding_id: bindingId,
				reason: "stop_button",
			});
			await waitUntil(
				() =>
					conn.closedByClient &&
					h.interrupts === 1 &&
					!h.manager.activeDirectTasks.size,
				WAIT_MS,
				"explicit stop discards capture and interrupts the held turn",
			);
			assert.equal(h.flushed(conn), false);
			assert.equal(h.cues().includes("settled"), false);

			// --- Refusal on a fresh press, not a late event on the abandoned socket. ---
			conn = await h.startLive(bindingId);
			h.reset();
			conn.sendJson({
				type: "transcript.refused",
				segment_seq: 3,
				episode_id: "e7",
				status: "refused",
				code: "admission_failed",
				text: "",
			});
			conn.sendJson({
				type: "transcript.refused",
				segment_seq: 4,
				episode_id: "e8",
				status: "refused",
				code: "approval_pending",
				text: "Approve or deny the pending action card directly before speaking.",
			});
			await waitUntil(
				() => h.cueCalls.filter((c) => c.cue === "refused").length === 2,
				WAIT_MS,
				"refused cues",
			);
			const refused = h.cueCalls.filter((c) => c.cue === "refused");
			assert.deepEqual(refused[0], {
				binding_id: bindingId,
				cue: "refused",
				code: "admission_failed",
				voice_capture: h.capture,
			});
			assert.equal(refused[1].code, "approval_pending");
			assert.match(refused[1].text, RE_APPROVE_OR_DENY);
			assert.equal(
				h.hudDisplayCalls.length,
				0,
				"a companion with /voice/cue never gets main's English fallback line",
			);
			assert.equal(
				h.notices.length,
				0,
				"a refused request is not a fail-closed notice",
			);
			assert.equal(h.manager.getVoiceLockLiveState().mode, "live");

			// User words NEVER appear in Response Card `/hud/display` or non-working cues (U2 invariant);
			// they travel strictly in additive `user_text` on `cue: "working"` for the Pill field.
			const nonWorkingCues = h.cueCalls.filter((c) => c.cue !== "working");
			assert.equal(
				JSON.stringify(h.hudDisplayCalls).includes(USER_WORDS),
				false,
			);
			assert.equal(JSON.stringify(nonWorkingCues).includes(USER_WORDS), false);
		});
	} finally {
		if (h) await h.close();
		cleanupHost();
	}
});

test("Stage B round 2 (D4/D6/D8 + MINOR-A/B + NIT): endings are coded and jargon-free, Esc discards without session.flush, and the mic never outlives its session", async () => {
	const { host, cleanup: cleanupHost } = await loadModules();
	let h = null;
	const WAIT_MS = 6000;
	const DRAIN_MS = 4000;
	try {
		await withTempDir(async (dir) => {
			h = await startLiveRound2Harness(host, dir, "unit-test-r2-end", {
				liveFlushDrainMs: DRAIN_MS,
			});
			assert.equal(await h.manager.start(), true);

			// --- D4: Voice Lock / live-service errors fail open silently to Stage A, while genuine
			//         non-Voice-Lock ends (superseded, voice_not_enabled) tear down silently with zero toast ---
			const failOpenEndings = [
				[4402, "insufficient_credits"],
				[4429, "stream_limit_reached"],
				[4404, "voice_profile_not_found"],
				[4409, "voice_profile_recalibration_required"],
				[4403, "personal_auth_required"],
				[4503, "upstream_error"],
				[4503, "isolation_unavailable"],
				[4408, "heartbeat_timeout"],
				[4400, "protocol_error"],
				[4401, "live_ticket_invalid"],
				[4499, "some_future_reason"],
			];
			for (const [closeCode, reason] of failOpenEndings) {
				const label = `${closeCode} (${reason})`;
				const bindingId = `r2-end-${closeCode}-${reason}`;
				const conn = await h.startLive(bindingId);
				h.reset();
				conn.sendJson({
					type: "session.closed",
					reason,
					close_code: closeCode,
					fallback: null,
				});
				conn.closeWithCode(closeCode, reason);
				await waitUntil(
					() =>
						h.manager.getVoiceLockLiveState().mode === "stage_a_fallback" &&
						h.voiceToggleCalls.some(
							(c) =>
								c.enabled === true &&
								c.stream_mode === false &&
								c.binding_id === bindingId,
						),
					WAIT_MS,
					`fail-open Stage A fallback for ${label}`,
				);
				assert.equal(
					h.cueCalls.filter((c) => c.cue === "ended").length,
					0,
					label,
				);
				assert.equal(h.hudDisplayCalls.length, 0, `${label}: no /hud/display`);
				assert.equal(h.notices.length, 0, `${label}: zero Voice Lock notice`);
				assert.equal(
					h.voiceToggleCalls.some((c) => c.enabled === false),
					false,
					`${label}: mic must NOT be stopped`,
				);
			}
			for (const [closeCode, reason] of [
				[4409, "superseded"],
				[4409, "voice_not_enabled"],
			]) {
				const label = `${closeCode} (${reason})`;
				const bindingId = `r2-end-${closeCode}-${reason}`;
				const conn = await h.startLive(bindingId);
				h.reset();
				conn.sendJson({
					type: "session.closed",
					reason,
					close_code: closeCode,
					fallback: null,
				});
				conn.closeWithCode(closeCode, reason);
				await waitUntil(
					() =>
						h.manager.getVoiceLockLiveState().mode === "idle" &&
						h.voiceToggleCalls.some(
							(c) => c.enabled === false && c.binding_id === bindingId,
						),
					WAIT_MS,
					`clean non-Voice-Lock teardown for ${label}`,
				);
				assert.equal(h.notices.length, 0, `${label}: zero Voice Lock toast`);
				assert.equal(h.hudDisplayCalls.length, 0, `${label}: zero HUD error`);
				assert.equal(
					h.cueCalls.filter((c) => c.cue === "ended").length,
					0,
					label,
				);
			}

			// --- D1 + D3: Voice Lock transcript.refused codes stay silent, and Stage A fallback clears lastRelayedLiveCue ---
			const d3Conn = await h.startLive("r2-d3-silent");
			h.reset();
			for (const code of [
				"voice_profile_not_found",
				"live_unavailable",
				"isolation_unavailable",
			]) {
				d3Conn.sendJson({
					type: "transcript.refused",
					code,
					text: "Voice Lock unavailable",
				});
			}
			d3Conn.sendJson({ type: "status", state: "verifying" });
			await waitUntil(
				() => h.cueCalls.some((c) => c.cue === "verifying"),
				WAIT_MS,
				"verifying cue relayed before fallback",
			);
			await h.manager.liveCueChain;
			assert.equal(
				h.cueCalls.some((c) => c.cue === "refused"),
				false,
				"Voice Lock transcript.refused codes must never emit refused cue",
			);
			assert.equal(
				h.hudDisplayCalls.length,
				0,
				"Voice Lock transcript.refused codes must never pop HUD display",
			);
			assert.equal(
				h.notices.length,
				0,
				"Voice Lock transcript.refused codes must never emit notice",
			);
			d3Conn.sendJson({
				type: "session.closed",
				reason: "live_unavailable",
				close_code: 4503,
				fallback: "stage_a",
			});
			d3Conn.closeWithCode(4503, "live_unavailable");
			await waitUntil(
				() =>
					h.manager.getVoiceLockLiveState().mode === "stage_a_fallback" &&
					h.voiceToggleCalls.some(
						(c) => c.enabled === true && c.stream_mode === false,
					),
				WAIT_MS,
				"Stage A fallback clears live cue dedupe state",
			);
			assert.equal(h.manager.getVoiceLockLiveState().cue, null);
			const nextLiveConn = await h.startLive("r2-d1-after-fallback");
			h.reset();
			nextLiveConn.sendJson({ type: "status", state: "verifying" });
			await waitUntil(
				() => h.cueCalls.some((c) => c.cue === "verifying"),
				WAIT_MS,
				"verifying cue is not suppressed by stale dedupe after prior fallback",
			);

			// --- D6a: Esc mid-utterance (direct_cancel esc_stop_voice) discards: no session.flush ---
			const escConn = await h.startLive("r2-esc");
			h.reset();
			h.pushEvent({
				kind: "direct_cancel",
				request_id: null,
				binding_id: "r2-esc",
				reason: "esc_stop_voice",
			});
			await waitUntil(
				() =>
					escConn.closedByClient &&
					h.manager.getVoiceLockLiveState().mode === "idle",
				WAIT_MS,
				"Esc ends the live session",
			);
			assert.equal(
				h.flushed(escConn),
				false,
				"Esc must not commit the half-spoken utterance",
			);
			assert.equal(h.notices.length, 0);
			assert.equal(h.cues().includes("ended"), false);

			// --- D6b: the companion's in-band stream.discard marker wins even if its EOF arrives first ---
			const markerConn = await h.startLive("r2-marker");
			h.reset();
			const markerStarted = Date.now();
			h.activeStreamRes.write(
				encodeVoiceStreamFrame(
					0x03,
					Buffer.from(JSON.stringify({ type: "stream.discard" }), "utf8"),
				),
			);
			h.activeStreamRes.end();
			await waitUntil(
				() =>
					markerConn.closedByClient &&
					h.manager.getVoiceLockLiveState().mode === "idle",
				WAIT_MS,
				"discard marker + EOF ends the live session",
			);
			assert.equal(h.flushed(markerConn), false);
			assert.ok(
				Date.now() - markerStarted < DRAIN_MS - 500,
				"a discard never waits out the flush drain",
			);
			assert.equal(h.notices.length, 0);

			// --- MINOR-A: an unsolicited mid-session 1000 from the daemon closes the mic, no error ---
			const quietConn = await h.startLive("r2-quiet-1000");
			h.reset();
			quietConn.sendJson({
				type: "session.closed",
				reason: "max_duration",
				close_code: 1000,
				fallback: null,
			});
			quietConn.closeWithCode(1000, "max_duration");
			await waitUntil(
				() =>
					h.manager.getVoiceLockLiveState().mode === "idle" &&
					h.voiceToggleCalls.some(
						(c) => c.enabled === false && c.binding_id === "r2-quiet-1000",
					),
				WAIT_MS,
				"daemon 1000 mid-session posts /voice/toggle false",
			);
			assert.equal(h.notices.length, 0, "a normal end is not an error");
			assert.equal(h.cueCalls.length, 0);
			assert.equal(h.hudDisplayCalls.length, 0);
			assert.equal(
				h.voiceToggleCalls.some((c) => c.enabled === true),
				false,
			);

			// --- MINOR-A: daemon 1000 while /voice/stream is still opening ---
			h.reset();
			let heldStream = null;
			h.streamHandlerOverride = (open, res) => {
				heldStream = { open, res };
			};
			const wsBeforeOpening = h.wsConnections.length;
			const openingStart = h.manager.toggleVoice({
				enabled: true,
				bindingId: "r2-opening-1000",
			});
			await waitUntil(
				() =>
					heldStream !== null && h.wsConnections.length === wsBeforeOpening + 1,
				WAIT_MS,
				"/voice/stream request is in flight",
			);
			h.lastConn().closeWithCode(1000, "normal");
			const openingRes = await withTimeout(
				openingStart,
				WAIT_MS,
				"startup 1000",
			);
			// The companion may have begun capturing by now; either way main closes it.
			if (!heldStream.res.writableEnded && !heldStream.res.destroyed) {
				heldStream.res.destroy();
			}
			assert.deepEqual(openingRes, { enabled: false, sessionId: null });
			await waitUntil(
				() =>
					h.voiceToggleCalls.some(
						(c) => c.enabled === false && c.binding_id === "r2-opening-1000",
					),
				WAIT_MS,
				"daemon 1000 during startup posts /voice/toggle false",
			);
			assert.equal(h.manager.getVoiceLockLiveState().mode, "idle");
			assert.equal(h.notices.length, 0);

			// --- MINOR-B: hideHud during a Stop drain returns at once instead of waiting it out ---
			const drainConn = await h.startLive("r2-drain");
			h.reset();
			const stopping = h.manager.toggleVoice({
				enabled: false,
				bindingId: "r2-drain",
			});
			await waitUntil(
				() => h.flushed(drainConn),
				WAIT_MS,
				"Stop sent session.flush and is draining",
			);
			const hideStarted = Date.now();
			await h.manager.hideHud("r2-drain");
			await stopping;
			const hideElapsed = Date.now() - hideStarted;
			assert.ok(
				hideElapsed < DRAIN_MS / 2,
				`hideHud + Stop must not wait out the ${DRAIN_MS} ms drain, took ${hideElapsed} ms`,
			);
			assert.equal(h.hudHideCalls.length, 1);
			assert.equal(h.manager.getVoiceLockLiveState().mode, "idle");

			// --- NIT: a user stop during the WS handshake logs no warning ---
			h.reset();
			let gateArrived = null;
			let gateRelease = null;
			const arrived = new Promise((ok) => {
				gateArrived = ok;
			});
			h.upgradeHoldGate = {
				onArrived: gateArrived,
				releasePromise: new Promise((ok) => {
					gateRelease = ok;
				}),
			};
			const handshakeStart = h.manager.toggleVoice({
				enabled: true,
				bindingId: "r2-handshake-stop",
			});
			await withTimeout(arrived, WAIT_MS, "WS upgrade parked");
			await h.manager.toggleVoice({
				enabled: false,
				bindingId: "r2-handshake-stop",
			});
			gateRelease();
			const handshakeRes = await withTimeout(handshakeStart, WAIT_MS, "start");
			assert.equal(handshakeRes.enabled, false);
			assert.deepEqual(
				h.warns,
				[],
				"a user stop during the handshake is not a warning",
			);
			assert.equal(h.notices.length, 0);
			assert.equal(h.manager.getVoiceLockLiveState().mode, "idle");
		});
	} finally {
		if (h) await h.close();
		cleanupHost();
	}
});

test("Blanket access blocklist IPC, local v2 policy file (legacy denied_apps compat, 0600 atomic write, corrupt/symlink fail-closed), backend relay, and installed+running app discovery", async () => {
	const { shared, host, cleanup: cleanupHost } = await loadModules();
	let manager = null;
	let companionServer = null;
	let backendServer = null;
	try {
		await withTempDir(async (dir) => {
			const configDir = join(dir, "blocklist-config");
			const runDir = join(configDir, "run", "computer-use");
			const appsDir = join(dir, "fake-apps");
			mkdirSync(runDir, { recursive: true });
			mkdirSync(appsDir, { recursive: true });

			const makePlistBundle = (relPath, bundleId, displayName) => {
				const contentsDir = join(appsDir, relPath, "Contents");
				mkdirSync(contentsDir, { recursive: true });
				writeFileSync(
					join(contentsDir, "Info.plist"),
					`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>CFBundleIdentifier</key>
	<string>${bundleId}</string>
	<key>CFBundleDisplayName</key>
	<string>${displayName}</string>
</dict>
</plist>
`,
					"utf8",
				);
			};

			// Installed apps: normal app, Utilities app, and two protected apps that must be searchable.
			makePlistBundle("Safari.app", "com.apple.Safari", "Safari");
			makePlistBundle(
				"Utilities/Terminal.app",
				"com.apple.Terminal",
				"Terminal",
			);
			makePlistBundle("1Password.app", "com.1password.1password", "1Password");
			makePlistBundle(
				"Utilities/Keychain Access.app",
				"com.apple.keychainaccess",
				"Keychain Access",
			);

			const instanceId = "99999999-9999-4999-8999-999999999901";
			const sessionKey = "e".repeat(64);
			companionServer = createServer((req, res) => {
				const chunks = [];
				req.on("data", (c) => chunks.push(c));
				req.on("end", () => {
					const raw = Buffer.concat(chunks).toString("utf8");
					const env = raw ? JSON.parse(raw) : {};
					if (req.url === "/health") {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								ok: true,
								ready: true,
								proto: 1,
								instance_id: instanceId,
								platform: process.platform,
								arch: process.arch,
								app_version: "0.79.3",
								capabilities: ["ax"],
							}),
						);
						return;
					}
					if (req.url === "/status") {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								proto: 1,
								instance_id: instanceId,
								request_id: env.request_id || "r",
								ok: true,
								result: {
									platform: process.platform,
									arch: process.arch,
									app_version: "0.79.3",
									capabilities: ["ax"],
									permissions: { accessibility: "granted" },
									frontmost_app_id: null,
									displays: [],
									active_lease: null,
									listening: false,
									capture_tier: 0,
								},
							}),
						);
						return;
					}
					if (req.url === "/apps") {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								proto: 1,
								instance_id: instanceId,
								request_id: env.request_id || "r",
								ok: true,
								result: {
									apps: [
										{ app_id: "com.apple.Safari", name: "com.apple.Safari" },
										{ app_id: "com.tinyspeck.slackmacgap", name: "Slack" },
										{
											app_id: "com.apple.systempreferences",
											name: "System Settings",
										},
									],
								},
							}),
						);
						return;
					}
					res.writeHead(200, { "content-type": "application/json" });
					res.end(
						JSON.stringify({
							proto: 1,
							instance_id: instanceId,
							request_id: env.request_id || "r",
							ok: true,
							result: { events: [], latest_seq: 0 },
						}),
					);
				});
			});
			await new Promise((ok) => companionServer.listen(0, "127.0.0.1", ok));
			const compPort = companionServer.address().port;

			const fakeCompPath = join(dir, "fake-blocklist-holder.mjs");
			writeFileSync(
				fakeCompPath,
				`#!${process.execPath}
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const runDir = join(process.env.LOCAL_OPERATOR_CONFIG_DIR, "run", "computer-use");
mkdirSync(runDir, { recursive: true });
writeFileSync(join(runDir, "host.json"), JSON.stringify({
  host: "computer", proto: 1, instance_id: ${JSON.stringify(instanceId)}, pid: process.pid,
  port: ${compPort}, session_key: ${JSON.stringify(sessionKey)},
  platform: process.platform, arch: process.arch, app_version: "0.79.3",
  bundle_id: "com.local-operator.computer", started_at: Date.now() / 1000,
  heartbeat_at: Date.now() / 1000, capabilities: ["ax"],
}));
const keepalive = setInterval(() => {}, 60_000);
process.on("SIGTERM", () => { clearInterval(keepalive); process.exit(0); });
`,
				"utf8",
			);
			chmodSync(fakeCompPath, 0o755);

			let relayEnabled = false;
			let backendMode = "ok";
			let backendBlocked = ["com.example.backend"];
			const backendRequests = [];
			backendServer = createServer((req, res) => {
				const chunks = [];
				req.on("data", (c) => chunks.push(c));
				req.on("end", () => {
					const raw = Buffer.concat(chunks).toString("utf8");
					const body = raw ? JSON.parse(raw) : {};
					backendRequests.push({
						method: req.method,
						url: req.url,
						auth: req.headers.authorization,
						body,
					});
					if (backendMode === "404") {
						res.writeHead(404, { "content-type": "application/json" });
						res.end(JSON.stringify({ detail: "Not Found" }));
						return;
					}
					if (backendMode === "500") {
						res.writeHead(500, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								detail: {
									code: "policy_write_failed",
									message: "Disk full",
								},
							}),
						);
						return;
					}
					if (
						req.method === "GET" &&
						req.url === "/v1/desktop/computer/blocklist"
					) {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								status: 200,
								result: {
									blocked_apps: backendBlocked,
									hard_denied_apps: ["com.apple.systempreferences"],
								},
							}),
						);
						return;
					}
					if (
						req.method === "POST" &&
						req.url === "/v1/desktop/computer/blocklist"
					) {
						const next = String(body.app_id ?? "").toLowerCase();
						if (next && !backendBlocked.includes(next)) {
							backendBlocked = [...backendBlocked, next].sort();
						}
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								status: 200,
								result: { blocked_apps: backendBlocked },
							}),
						);
						return;
					}
					if (
						req.method === "DELETE" &&
						req.url?.startsWith("/v1/desktop/computer/blocklist/")
					) {
						const target = decodeURIComponent(
							req.url.slice("/v1/desktop/computer/blocklist/".length),
						).toLowerCase();
						backendBlocked = backendBlocked.filter((id) => id !== target);
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								status: 200,
								result: { blocked_apps: backendBlocked },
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
				appVersion: "0.79.3",
				home: dir,
				env: {
					LOCAL_OPERATOR_CONFIG_DIR: configDir,
					LOCAL_OPERATOR_COMPUTER_BIN: fakeCompPath,
				},
				installedAppDirs: [appsDir],
				getBackendRelay: () =>
					relayEnabled
						? {
								url: `http://127.0.0.1:${backendPort}`,
								token: "blocklist-test-token",
							}
						: null,
				log: { info: () => {}, warn: () => {}, error: () => {} },
			});
			assert.equal(await manager.start(), true);

			const ipcHandlers = new Map();
			const unregister = host.registerComputerHostIPC({
				ipcMain: {
					handle: (ch, fn) => ipcHandlers.set(ch, fn),
					removeHandler: (ch) => ipcHandlers.delete(ch),
				},
				manager,
				isAuthorizedSender: (ev) => ev?.trusted === true,
			});

			const getHandler = ipcHandlers.get(
				shared.COMPUTER_IPC_CHANNELS.blocklistGet,
			);
			const addHandler = ipcHandlers.get(
				shared.COMPUTER_IPC_CHANNELS.blocklistAdd,
			);
			const removeHandler = ipcHandlers.get(
				shared.COMPUTER_IPC_CHANNELS.blocklistRemove,
			);
			const reset = ipcHandlers.get(
				shared.COMPUTER_IPC_CHANNELS.blocklistReset,
			);
			const folder = ipcHandlers.get(
				shared.COMPUTER_IPC_CHANNELS.blocklistFolder,
			);
			assert.ok(getHandler && addHandler && removeHandler && reset && folder);
			await assert.rejects(
				() => reset({ trusted: false }, "bad"),
				RE_NOT_AUTHORIZED,
			);
			await assert.rejects(() => folder({ trusted: false }), RE_NOT_AUTHORIZED);

			// Untrusted sender MUST be rejected for all three blocklist channels.
			await assert.rejects(
				() => getHandler({ trusted: false }),
				RE_NOT_AUTHORIZED,
			);
			await assert.rejects(
				() => addHandler({ trusted: false }, "com.apple.Safari"),
				RE_NOT_AUTHORIZED,
			);
			await assert.rejects(
				() => removeHandler({ trusted: false }, "com.apple.Safari"),
				RE_NOT_AUTHORIZED,
			);

			// 1. Standalone missing policy file -> empty blocklist + discovered running/installed apps including protected matches.
			const initial = await getHandler({ trusted: true });
			assert.deepEqual(initial.blockedApps, []);
			assert.equal(initial.error, undefined);
			assert.ok(initial.hardDeniedApps.includes("com.apple.systempreferences"));
			// Running apps sorted first; Safari upgrades fallback ID name to display name from Info.plist; Utilities Terminal included; protected apps remain visible.
			assert.deepEqual(initial.availableApps, [
				{ appId: "com.apple.Safari", name: "Safari", running: true },
				{ appId: "com.tinyspeck.slackmacgap", name: "Slack", running: true },
				{
					appId: "com.apple.systempreferences",
					name: "System Settings",
					running: true,
				},
				{ appId: "com.1password.1password", name: "1Password", running: false },
				{
					appId: "com.apple.keychainaccess",
					name: "Keychain Access",
					running: false,
				},
				{ appId: "com.apple.Terminal", name: "Terminal", running: false },
			]);

			// 2. Add blocked app writes atomic v2 JSON with mode 0600 and deduplicates case-insensitively.
			const policyPath = join(configDir, "computer-use-policy.json");
			const added1 = await addHandler({ trusted: true }, "  com.apple.Safari ");
			assert.equal(added1.ok, true);
			assert.deepEqual(added1.blockedApps, ["com.apple.safari"]);
			assert.equal(existsSync(policyPath), true);
			if (process.platform !== "win32") {
				assert.equal(statSync(policyPath).mode & 0o777, 0o600);
			}
			assert.deepEqual(JSON.parse(readFileSync(policyPath, "utf8")), {
				version: 2,
				blocked_apps: ["com.apple.safari"],
			});

			// 3. Hard-denied & invalid app IDs are rejected without mutating the policy file.
			const hardAdd = await addHandler(
				{ trusted: true },
				"com.apple.systempreferences",
			);
			assert.equal(hardAdd.ok, false);
			assert.equal(hardAdd.errorCode, "hard_denied_surface");

			const hardRemove = await removeHandler(
				{ trusted: true },
				"com.1password.1password",
			);
			assert.equal(hardRemove.ok, false);
			assert.equal(hardRemove.errorCode, "hard_denied_surface");

			const invalidAdd = await addHandler({ trusted: true }, "bad\napp");
			assert.equal(invalidAdd.ok, false);
			assert.equal(invalidAdd.errorCode, "policy_denied");

			// Malformed app_id (NUL bytes, ASCII control chars < 0x20 or 0x7F, or > 256 chars) MUST fail closed (`policy_denied`)
			// so suffixed IDs like "com.apple.securityagent\0" can never bypass hard deny-list or user blocklist.
			for (const malformed of [
				"com.apple.securityagent\0",
				"com.apple.securityagent\x7f",
				"com.apple.safari\0",
				"com.apple.safari\n",
				"a".repeat(257),
			]) {
				const addRes = await addHandler({ trusted: true }, malformed);
				assert.equal(addRes.ok, false);
				assert.equal(addRes.errorCode, "policy_denied");
				const removeRes = await removeHandler({ trusted: true }, malformed);
				assert.equal(removeRes.ok, false);
				assert.equal(removeRes.errorCode, "policy_denied");
				assert.equal(shared.isHardDeniedComputerApp(malformed), true);
				const evalRes = host.evaluateLocalComputerAppPolicy(malformed, {
					LOCAL_OPERATOR_CONFIG_DIR: configDir,
				});
				assert.equal(evalRes.allowed, false);
				assert.equal(evalRes.code, "policy_denied");
			}
			assert.deepEqual(
				host.evaluateLocalComputerAppPolicy("com.apple.Safari", {
					LOCAL_OPERATOR_CONFIG_DIR: configDir,
				}),
				{
					allowed: false,
					code: "policy_denied",
					message: "Target application is blocked by computer-use policy.",
				},
			);
			assert.deepEqual(
				host.evaluateLocalComputerAppPolicy("com.apple.Notes", {
					LOCAL_OPERATOR_CONFIG_DIR: configDir,
				}),
				{ allowed: true },
			);

			// 4. Legacy v1 policy file with denied_apps + allowed_apps + mode:
			//    denied_apps merges into blocked_apps; legacy allowed_apps/mode are ignored.
			writeFileSync(
				policyPath,
				JSON.stringify({
					mode: "allowlist",
					allowed_apps: ["com.apple.Notes"],
					denied_apps: ["com.tinyspeck.slackmacgap"],
				}),
				"utf8",
			);
			const legacyRead = await getHandler({ trusted: true });
			assert.deepEqual(legacyRead.blockedApps, ["com.tinyspeck.slackmacgap"]);

			const added2 = await addHandler({ trusted: true }, "com.apple.Safari");
			assert.equal(added2.ok, true);
			assert.deepEqual(added2.blockedApps, [
				"com.apple.safari",
				"com.tinyspeck.slackmacgap",
			]);
			assert.deepEqual(JSON.parse(readFileSync(policyPath, "utf8")), {
				version: 2,
				blocked_apps: ["com.apple.safari", "com.tinyspeck.slackmacgap"],
			});

			// 5. Remove blocked app persists cleanly.
			const removed = await removeHandler(
				{ trusted: true },
				"com.apple.SAFARI",
			);
			assert.equal(removed.ok, true);
			assert.deepEqual(removed.blockedApps, ["com.tinyspeck.slackmacgap"]);

			// 6. Corrupt JSON & symlink policy file fail closed and refuse writes.
			writeFileSync(policyPath, "{not-valid-json", "utf8");
			const corruptRead = await getHandler({ trusted: true });
			assert.equal(corruptRead.error, "policy_corrupt");
			const corruptAdd = await addHandler({ trusted: true }, "com.apple.Notes");
			assert.equal(corruptAdd.ok, false);
			assert.equal(corruptAdd.errorCode, "policy_corrupt");
			assert.ok(corruptRead.resetRevision);
			assert.equal(await reset({ trusted: true }, "wrong"), false);
			assert.equal(readFileSync(policyPath, "utf8"), "{not-valid-json");
			assert.equal(
				await reset({ trusted: true }, corruptRead.resetRevision),
				true,
			);
			const backups = readdirSync(configDir).filter((name) =>
				name.endsWith(".bak"),
			);
			assert.equal(backups.length, 1);
			assert.equal(
				readFileSync(join(configDir, backups[0]), "utf8"),
				"{not-valid-json",
			);
			if (process.platform !== "win32")
				assert.equal(statSync(join(configDir, backups[0])).mode & 0o777, 0o600);
			assert.deepEqual(JSON.parse(readFileSync(policyPath, "utf8")), {
				version: 2,
				blocked_apps: [],
			});
			assert.equal(
				await reset({ trusted: true }, corruptRead.resetRevision),
				false,
			);

			const outsideTarget = join(dir, "outside-policy.json");
			writeFileSync(outsideTarget, '{"version":2,"blocked_apps":[]}', "utf8");
			rmSync(policyPath, { force: true });
			symlinkSync(outsideTarget, policyPath);
			const symlinkRead = await getHandler({ trusted: true });
			assert.equal(symlinkRead.error, "policy_corrupt");
			assert.equal(symlinkRead.resetRevision, undefined);
			assert.equal(
				await reset({ trusted: true }, corruptRead.resetRevision),
				false,
			);
			const symlinkAdd = await addHandler({ trusted: true }, "com.apple.Notes");
			assert.equal(symlinkAdd.ok, false);
			assert.equal(symlinkAdd.errorCode, "policy_corrupt");
			rmSync(policyPath, { force: true });

			// 7. Backend relay mode (GET / POST / DELETE /v1/desktop/computer/blocklist + error passthrough + 404 GET fallback).
			relayEnabled = true;
			const relayGet = await getHandler({ trusted: true });
			assert.deepEqual(relayGet.blockedApps, ["com.example.backend"]);
			assert.deepEqual(relayGet.hardDeniedApps, [
				"com.apple.systempreferences",
			]);

			const relayAdd = await addHandler({ trusted: true }, "com.apple.Safari");
			assert.equal(relayAdd.ok, true);
			assert.deepEqual(relayAdd.blockedApps, [
				"com.apple.safari",
				"com.example.backend",
			]);

			const relayDel = await removeHandler(
				{ trusted: true },
				"com.example.backend",
			);
			assert.equal(relayDel.ok, true);
			assert.deepEqual(relayDel.blockedApps, ["com.apple.safari"]);

			backendMode = "500";
			const relayErr = await addHandler({ trusted: true }, "com.apple.Notes");
			assert.equal(relayErr.ok, false);
			assert.equal(relayErr.errorCode, "policy_write_failed");

			backendMode = "404";
			const relay404Fallback = await getHandler({ trusted: true });
			assert.deepEqual(relay404Fallback.blockedApps, []);
			assert.equal(relay404Fallback.error, undefined);

			assert.ok(
				backendRequests.some(
					(r) =>
						r.method === "POST" && r.url === "/v1/desktop/computer/blocklist",
				),
			);
			assert.ok(
				backendRequests.some(
					(r) =>
						r.method === "DELETE" &&
						r.url === "/v1/desktop/computer/blocklist/com.example.backend",
				),
			);

			unregister();
		});
	} finally {
		if (manager) await manager.stop({ force: true });
		await closeServer(companionServer);
		await closeServer(backendServer);
		cleanupHost();
	}
});

/*
 * The app-id rule is a cross-repo contract. Core (`has_forbidden_app_id_chars`
 * plus its 256 limit) reads `computer-use-policy.json` on every computer-use
 * call and treats ONE entry that breaks the rule as a corrupt file, after which
 * it refuses every app. The desktop writes that file, so its rule has to refuse
 * everything core's does. The reproduction: WhatsApp's display name on macOS is
 * "\u200eWhatsApp"; pasting it into the Block box used to store
 * "\u200ewhatsapp", and from then on Numbers and Finder were denied too.
 */
const FORBIDDEN_APP_IDS = [
	["left-to-right mark before the name (WhatsApp's)", "\u200eWhatsApp"],
	["zero width space inside", "com.foo\u200b.bar"],
	["C1 control (NEL)", "com.foo\u0085"],
	["byte order mark inside", "com.\ufefffoo"],
	["line separator", "com.foo\u2028"],
	["paragraph separator", "com.foo\u2029"],
	["NUL", "com.foo\u0000"],
	["newline", "com.foo\n"],
	["DEL", "com.foo\u007f"],
	["lone surrogate", "com.foo\ud800"],
	["257 characters", "a".repeat(257)],
	// Lowercasing "\u0130" yields two code points, and the stored form is the
	// lowercased one: 256 in, 512 on disk, which core's reader refuses.
	["256 characters that lowercase to 512", "\u0130".repeat(256)],
];
const VALID_APP_IDS = [
	"com.apple.iWork.Numbers",
	"local-operator-computer.exe",
	"net.whatsapp.WhatsApp",
	// Non-ASCII letters are legitimate in an id.
	"com.例え.app",
	"a".repeat(256),
	// Core counts code points (`len`), not UTF-16 units: 200 astral characters
	// are 400 units and still inside the limit.
	"\u{1d49c}".repeat(200),
];

test("the app-id rule refuses what core's policy reader refuses, and nothing a real id needs", async () => {
	const { shared, host, cleanup } = await loadModules();
	try {
		for (const [why, id] of FORBIDDEN_APP_IDS) {
			assert.equal(shared.isForbiddenComputerAppId(id), true, why);
			// Every caller inherits it: the deny-list fails closed on such an id,
			// and so does the local evaluation.
			assert.equal(shared.isHardDeniedComputerApp(id), true, why);
			const verdict = host.evaluateLocalComputerAppPolicy(id, {
				LOCAL_OPERATOR_CONFIG_DIR: join(tmpdir(), "lo-no-such-config-dir"),
			});
			assert.equal(verdict.allowed, false, why);
			assert.equal(verdict.code, "policy_denied", why);
		}
		for (const id of VALID_APP_IDS) {
			assert.equal(shared.isForbiddenComputerAppId(id), false, id);
			assert.equal(shared.hasComputerAppIdControlChars(id), false, id);
			// Passing the rule is not the same as being controllable: the
			// companion's own binary is well-formed and on the deny-list by name.
			assert.equal(
				shared.isHardDeniedComputerApp(id),
				id === "local-operator-computer.exe",
				id,
			);
		}
		// The character class alone, without the length rule.
		assert.equal(shared.hasComputerAppIdControlChars("\u200eWhatsApp"), true);
		assert.equal(shared.hasComputerAppIdControlChars("a".repeat(257)), false);
		// A well-formed surrogate pair is one code point, not two lone surrogates.
		assert.equal(
			shared.hasComputerAppIdControlChars("com.\u{1f600}.app"),
			false,
		);

		// The permission receipt keeps display names as they are: the rule is for
		// ids, and WhatsApp's name must not cost it its permission card.
		const receipt = (handoff) => ({
			ok: false,
			code: "permission_denied",
			permission_handoff: {
				kind: "computer_permission_required",
				reason: "os_permission_missing",
				missing_permissions: ["accessibility"],
				...handoff,
			},
		});
		const named = shared.sanitizeComputerPermissionHandoffDetails(
			receipt({ app_id: "net.whatsapp.WhatsApp", app_name: "\u200eWhatsApp" }),
		);
		assert.ok(named, "a display name with a format character is admitted");
		assert.equal(
			shared.sanitizeComputerPermissionHandoffDetails(
				receipt({ app_id: "\u200enet.whatsapp.WhatsApp" }),
			),
			null,
			"an app id with a format character is not",
		);
	} finally {
		cleanup();
	}
});

/*
 * Settings says an app is "always protected" exactly when the runtime would
 * refuse it, so the desktop's deny-list has to name the same credential apps as
 * core (`HARD_DENIED_APP_IDS`) and the Rust companion (`DENIED_APP_IDENTIFIERS`)
 * and compare ids the same way: the id, its path basename, and the basename
 * without `.exe`, for equality only. Before this, `1Password.exe` typed into the
 * Block box was stored as a user entry the runtime never consulted, and Authy,
 * KeePass and Yubico Authenticator were not on the list at all.
 */
const CREDENTIAL_PROCESS_NAMES = [
	"1password",
	"bitwarden",
	"keepassxc",
	"keepass",
	"keepass2",
	"lastpass",
	"dashlane",
	"authy",
	"authy desktop",
	"yubico authenticator",
	"yubioath-desktop",
	"authenticator",
];
const mixedCase = (value) =>
	[...value]
		.map((ch, i) => (i % 2 === 0 ? ch.toUpperCase() : ch.toLowerCase()))
		.join("");
const spellingsOf = (name) => [
	name,
	`${name}.exe`,
	mixedCase(name),
	mixedCase(`${name}.exe`),
	name.toUpperCase(),
	`${name.toUpperCase()}.EXE`,
	`  ${name}.exe  `,
	`C:\\Program Files\\Vendor\\${name}.exe`,
	`C:\\Program Files\\Vendor\\${mixedCase(`${name}.exe`)}`,
	`C:/Program Files/Vendor/${name}.exe`,
	`/usr/bin/${name}`,
	`/opt/Vendor/${mixedCase(name)}`,
	`/opt/vendor/${name}/`,
];
// Ordinary apps and near-misses of denied names: each is a way the matching
// could over-reach (substring, prefix, suffix, shared stem).
const NEVER_HARD_DENIED = [
	"notepad.exe",
	"firefox",
	"code.exe",
	"passwords-demo.exe",
	"slack",
	"slack.exe",
	"notslack.exe",
	"slackware",
	"org.mozilla.firefox",
	"com.tinyspeck.slackmacgap",
	"1password2.exe",
	"my1password.exe",
	"not1password",
	"keepass3",
	"keepassxc-proxy.exe",
	"notkeepass.exe",
	"bitwardenx",
	"lastpassword.exe",
	"dashlaner",
	"authyx.exe",
	"authenticators",
	"myauthenticator.exe",
	"yubico",
	"consentx.exe",
	"C:\\Program Files\\Notepad++\\notepad++.exe",
	"/usr/bin/gnome-terminal",
	"/opt/1password-notes/viewer",
];

test("deny-list: credential apps are protected by process name in every spelling, and nothing else is", async () => {
	const { shared, cleanup } = await loadModules();
	try {
		for (const name of CREDENTIAL_PROCESS_NAMES) {
			// The literal entries exist, so the list can be diffed against core's.
			assert.ok(
				shared.COMPUTER_HARD_DENIED_APP_IDS.includes(name),
				`${name} must be listed`,
			);
			assert.ok(
				shared.COMPUTER_HARD_DENIED_APP_IDS.includes(`${name}.exe`),
				`${name}.exe must be listed`,
			);
			for (const spelling of spellingsOf(name)) {
				assert.equal(
					shared.isHardDeniedComputerApp(spelling),
					true,
					`${JSON.stringify(spelling)} must be reported as protected`,
				);
			}
		}

		// Every entry of the list, not only the credential block: case, `.exe`
		// and path variants of each must still deny.
		for (const entry of shared.COMPUTER_HARD_DENIED_APP_IDS) {
			for (const spelling of [
				entry,
				entry.toUpperCase(),
				mixedCase(entry),
				`C:\\Windows\\System32\\${entry}`,
				`/usr/libexec/${mixedCase(entry)}`,
			]) {
				assert.equal(
					shared.isHardDeniedComputerApp(spelling),
					true,
					`${JSON.stringify(spelling)} (entry ${entry}) must be protected`,
				);
			}
		}
		// An entry written with `.exe` also covers the bare process name.
		for (const bare of ["consent", "LogonUI", "local-operator-computer"]) {
			assert.equal(shared.isHardDeniedComputerApp(bare), true, bare);
		}

		for (const id of NEVER_HARD_DENIED) {
			assert.equal(
				shared.isHardDeniedComputerApp(id),
				false,
				`${JSON.stringify(id)} must not be reported as protected`,
			);
		}

		// The three forms themselves.
		assert.deepEqual(
			shared.computerAppIdMatchForms("  C:\\Program Files\\Slack\\Slack.EXE "),
			["c:\\program files\\slack\\slack.exe", "slack.exe", "slack"],
		);
		assert.deepEqual(shared.computerAppIdMatchForms("/opt/Slack/slack"), [
			"/opt/slack/slack",
			"slack",
		]);
		assert.deepEqual(shared.computerAppIdMatchForms("Slack"), ["slack"]);
		// Only ONE trailing `.exe` is removed.
		assert.deepEqual(shared.computerAppIdMatchForms("a.exe.exe"), [
			"a.exe.exe",
			"a.exe",
		]);
		// A trailing separator cannot reduce the basename to "".
		assert.deepEqual(shared.computerAppIdMatchForms("keepassxc/"), [
			"keepassxc/",
			"keepassxc",
		]);
		assert.deepEqual(shared.computerAppIdMatchForms(".exe"), [".exe"]);
		for (const nothing of ["", "   ", "/", "\\", "/ \\ /"]) {
			assert.deepEqual(shared.computerAppIdMatchForms(nothing), [], nothing);
			assert.equal(shared.isHardDeniedComputerApp(nothing), false, nothing);
		}
	} finally {
		cleanup();
	}
});

test("block list: a credential app typed by its Windows process name is refused as protected, not stored", async () => {
	const { host, cleanup } = await loadModules();
	const configDir = mkdtempSync(join(tmpdir(), "lo-computer-deny-forms-"));
	try {
		for (const typed of [
			"1Password.exe",
			"C:\\Program Files\\1Password\\app\\8\\1Password.exe",
			"KeePass.exe",
			"Authy Desktop.exe",
			"authenticator",
			"/usr/bin/keepassxc",
		]) {
			const verdict = host.evaluateLocalComputerAppPolicy(typed, {
				LOCAL_OPERATOR_CONFIG_DIR: configDir,
			});
			assert.equal(verdict.allowed, false, typed);
			assert.equal(verdict.code, "hard_denied_surface", typed);
		}
		// Positive control: an ordinary app is still allowed.
		const ordinary = host.evaluateLocalComputerAppPolicy("notepad.exe", {
			LOCAL_OPERATOR_CONFIG_DIR: configDir,
		});
		assert.equal(ordinary.allowed, true);
	} finally {
		rmSync(configDir, { recursive: true, force: true });
		cleanup();
	}
});

test("block list: a forbidden id is never written, and a file that already holds one can be listed and repaired", async () => {
	const { host, cleanup } = await loadModules();
	let backendServer = null;
	try {
		await withTempDir(async (dir) => {
			const configDir = join(dir, "config");
			mkdirSync(configDir, { recursive: true });
			const policyPath = join(configDir, "computer-use-policy.json");
			const env = { LOCAL_OPERATOR_CONFIG_DIR: configDir };

			// A stand-in for core with a policy file it refuses: the list call
			// fails with `policy_denied`, and so does every mutation.
			const backendRequests = [];
			backendServer = createServer((req, res) => {
				backendRequests.push(`${req.method} ${req.url}`);
				req.resume();
				req.on("end", () => {
					res.writeHead(req.method === "GET" ? 500 : 400, {
						"content-type": "application/json",
					});
					res.end(
						JSON.stringify({
							detail: {
								code: "policy_denied",
								message: "computer-use policy file is corrupt",
							},
						}),
					);
				});
			});
			await new Promise((ok) => backendServer.listen(0, "127.0.0.1", ok));
			const backendPort = backendServer.address().port;

			let relayEnabled = false;
			// Never started: the block list needs no companion, and discovery
			// answers "none running" without one.
			const manager = new host.ComputerHostManager({
				isPackaged: false,
				platform: "linux",
				arch: process.arch,
				appRoot: REPO_ROOT,
				resourcesPath: join(REPO_ROOT, "resources"),
				appVersion: "0.79.3",
				home: dir,
				env,
				installedAppDirs: [],
				getBackendRelay: () =>
					relayEnabled
						? { url: `http://127.0.0.1:${backendPort}`, token: "test-token" }
						: null,
				log: { info: () => {}, warn: () => {}, error: () => {} },
			});

			// 1. Write side, no file yet: refused, and no file appears.
			for (const [why, id] of FORBIDDEN_APP_IDS) {
				const res = await manager.addBlockedApp(id);
				assert.equal(res.ok, false, why);
				assert.equal(res.errorCode, "policy_denied", why);
				assert.equal(existsSync(policyPath), false, why);
			}

			// 2. Write side, existing file: refused, and the bytes do not change.
			assert.equal((await manager.addBlockedApp("com.apple.Safari")).ok, true);
			const before = readFileSync(policyPath, "utf8");
			const pasted = await manager.addBlockedApp("\u200eWhatsApp");
			assert.equal(pasted.ok, false);
			assert.equal(pasted.errorCode, "policy_denied");
			assert.deepEqual(pasted.blockedApps, ["com.apple.safari"]);
			assert.equal(readFileSync(policyPath, "utf8"), before);

			// 3. A file written before the rule was tightened. It is listed, bad
			//    entry included, and flagged; nothing is allowed while it stands.
			const poisoned = () =>
				writeFileSync(
					policyPath,
					JSON.stringify({
						version: 2,
						blocked_apps: ["com.apple.safari", "\u200ewhatsapp"],
					}),
					"utf8",
				);
			poisoned();
			const listed = await manager.getBlocklist();
			assert.deepEqual(listed.blockedApps, [
				"com.apple.safari",
				"\u200ewhatsapp",
			]);
			assert.equal(listed.error, "policy_corrupt");
			assert.equal(
				host.evaluateLocalComputerAppPolicy("com.apple.Notes", env).allowed,
				false,
				"the local evaluation refuses everything, as core does for this file",
			);

			// A forbidden id that is NOT a stored entry is still refused.
			const stranger = await manager.removeBlockedApp("\u200esignal");
			assert.equal(stranger.ok, false);
			assert.equal(stranger.errorCode, "policy_denied");
			assert.deepEqual(
				JSON.parse(readFileSync(policyPath, "utf8")).blocked_apps,
				["com.apple.safari", "\u200ewhatsapp"],
			);

			// 4. Removing the stored entry writes a clean v2 file.
			const repaired = await manager.removeBlockedApp("\u200ewhatsapp");
			assert.equal(repaired.ok, true);
			assert.deepEqual(repaired.blockedApps, ["com.apple.safari"]);
			assert.deepEqual(JSON.parse(readFileSync(policyPath, "utf8")), {
				version: 2,
				blocked_apps: ["com.apple.safari"],
			});
			if (process.platform !== "win32") {
				assert.equal(statSync(policyPath).mode & 0o777, 0o600);
			}
			const afterRepair = await manager.getBlocklist();
			assert.deepEqual(afterRepair.blockedApps, ["com.apple.safari"]);
			assert.equal(afterRepair.error, undefined);
			assert.deepEqual(
				host.evaluateLocalComputerAppPolicy("com.apple.Notes", env),
				{ allowed: true },
			);

			// 5. The same repair with the backend up, which is how the app runs.
			//    Core refuses the file, so the list comes from the file itself and
			//    the removal is written directly: core would refuse the id too.
			poisoned();
			relayEnabled = true;
			const relayListed = await manager.getBlocklist();
			assert.deepEqual(relayListed.blockedApps, [
				"com.apple.safari",
				"\u200ewhatsapp",
			]);
			assert.equal(relayListed.error, "policy_corrupt");
			const relayRepaired = await manager.removeBlockedApp("\u200ewhatsapp");
			assert.equal(relayRepaired.ok, true);
			assert.deepEqual(relayRepaired.blockedApps, ["com.apple.safari"]);
			assert.deepEqual(JSON.parse(readFileSync(policyPath, "utf8")), {
				version: 2,
				blocked_apps: ["com.apple.safari"],
			});
			assert.deepEqual(
				backendRequests,
				["GET /v1/desktop/computer/blocklist"],
				"the repair itself is never sent to a backend that would refuse it",
			);

			// A backend failure the file does not explain keeps the backend's own
			// error and lists nothing, as before.
			const unexplained = await manager.getBlocklist();
			assert.deepEqual(unexplained.blockedApps, []);
			assert.equal(unexplained.error, "policy_denied");

			// 6. A legacy v1 `denied_apps` entry gets the same treatment, and a
			//    list that is not a list of strings is still corruption.
			relayEnabled = false;
			writeFileSync(
				policyPath,
				JSON.stringify({ denied_apps: ["com.foo\n", "com.apple.Notes"] }),
				"utf8",
			);
			const legacy = await manager.getBlocklist();
			assert.deepEqual(legacy.blockedApps, ["com.apple.notes", "com.foo\n"]);
			assert.equal(legacy.error, "policy_corrupt");
			// Mutations must not silently discard any invalid rows while offline.
			assert.equal((await manager.addBlockedApp("com.apple.Safari")).ok, false);
			assert.equal(
				(await manager.removeBlockedApp("com.apple.notes")).ok,
				false,
			);
			assert.deepEqual(
				JSON.parse(readFileSync(policyPath, "utf8")).denied_apps,
				["com.foo\n", "com.apple.Notes"],
			);
			writeFileSync(
				policyPath,
				JSON.stringify({
					blocked_apps: ["Slack.exe", "\u200ebad", "bad\u200b"],
					denied_apps: ["good"],
				}),
			);
			const one = await manager.removeBlockedApp("\u200ebad");
			assert.deepEqual(one.blockedApps, ["good", "slack.exe", "bad\u200b"]);
			assert.equal((await manager.getBlocklist()).error, "policy_corrupt");
			assert.equal((await manager.removeBlockedApp("bad\u200b")).ok, true);
			for (const app of ["slack", "C:\\x\\Slack.exe", "good.exe"])
				assert.equal(
					host.evaluateLocalComputerAppPolicy(app, env).allowed,
					false,
				);
			for (const raw of [
				'{"version":3}',
				'{"version":"2"}',
				'{"version":2.0}',
				'{"version":true}',
				'{"blocked_apps":null}',
				'{"denied_apps":null}',
			]) {
				writeFileSync(policyPath, raw);
				assert.equal(host.readLocalComputerPolicy(env).ok, false, raw);
				assert.equal((await manager.addBlockedApp("foo")).ok, false);
				assert.equal(readFileSync(policyPath, "utf8"), raw);
			}
			writeFileSync(
				policyPath,
				JSON.stringify({ version: 2, blocked_apps: ["com.apple.safari", 7] }),
				"utf8",
			);
			assert.equal((await manager.getBlocklist()).error, "policy_corrupt");
			const refused = await manager.addBlockedApp("com.apple.Notes");
			assert.equal(refused.ok, false);
			assert.equal(refused.errorCode, "policy_corrupt");
		});
	} finally {
		await closeServer(backendServer);
		cleanup();
	}
});
test("Voice slot auto-activation: enables backend desktop voice slot before live WS when active is null, suppresses duplicate BYOK mic, and releases owned slot on stop", async () => {
	const { host, cleanup: cleanupHost } = await loadModules();
	let companionServer = null;
	let backendServer = null;
	let manager = null;
	try {
		await withTempDir(async (dir) => {
			const instanceId = "unit-test-voice-slot-auto";
			const streamRequests = [];
			const cueCalls = [];
			const voiceToggleCalls = [];
			let activeSlotSessionId = null;
			const voiceSlotOps = [];
			const companionMicStates = [];
			const wsConnections = [];

			companionServer = createServer((req, res) => {
				const chunks = [];
				req.on("data", (c) => chunks.push(c));
				req.on("end", () => {
					if (req.method === "GET" && req.url === "/health") {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								proto: 1,
								instance_id: instanceId,
								ready: true,
								ok: true,
								status: "ok",
							}),
						);
						return;
					}
					const env = chunks.length
						? JSON.parse(Buffer.concat(chunks).toString("utf8"))
						: {};
					if (req.url === "/status") {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								proto: 1,
								instance_id: instanceId,
								request_id: env.request_id,
								ok: true,
								result: {
									platform: "darwin",
									arch: "arm64",
									app_version: "0.79.19",
									capabilities: [
										"ax",
										"hud",
										"voice",
										"voice_sample",
										"voice_stream",
										"voice_host_routing",
									],
									permissions: {
										accessibility: "granted",
										screen_recording: "granted",
										microphone: "granted",
										input: "granted",
									},
									listening: false,
									capture_tier: 0,
									active_lease: null,
								},
							}),
						);
						return;
					}
					if (req.url === "/voice/stream") {
						streamRequests.push(env.params);
						res.writeHead(200, {
							"content-type": "application/octet-stream",
						});
						res.flushHeaders();
						return;
					}
					if (req.url === "/voice/cue") {
						cueCalls.push(env.params);
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								proto: 1,
								instance_id: instanceId,
								request_id: env.request_id,
								ok: true,
								result: { applied: true },
							}),
						);
						return;
					}
					if (req.url === "/voice/toggle") {
						voiceToggleCalls.push(env.params);
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								proto: 1,
								instance_id: instanceId,
								request_id: env.request_id,
								ok: true,
								result: {
									enabled: Boolean(env.params?.enabled),
									binding_id: env.params?.binding_id ?? null,
								},
							}),
						);
						return;
					}
					res.writeHead(200, { "content-type": "application/json" });
					res.end(
						JSON.stringify({
							proto: 1,
							instance_id: instanceId,
							request_id: env.request_id,
							ok: true,
							result: { events: [], latest_seq: 0, ok: true },
						}),
					);
				});
			});
			await new Promise((ok) => companionServer.listen(0, "127.0.0.1", ok));
			const compPort = companionServer.address().port;

			backendServer = createServer((req, res) => {
				const chunks = [];
				req.on("data", (c) => chunks.push(c));
				req.on("end", () => {
					const raw = Buffer.concat(chunks).toString("utf8");
					let body = {};
					try {
						body = raw ? JSON.parse(raw) : {};
					} catch {}
					if (req.url?.startsWith("/v1/desktop/computer/session/resident")) {
						res.writeHead(404, { "content-type": "application/json" });
						res.end(JSON.stringify({ detail: "Not Found" }));
						return;
					}
					if (replyComputerSessionEnsure(req, res, "a1b2c3d4e501")) return;
					if (req.method === "GET" && req.url === "/v1/desktop/voice") {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								result: {
									active: activeSlotSessionId
										? {
												session_id: activeSlotSessionId,
												enabled_at: Date.now(),
											}
										: null,
									voice_lock_live_supported: true,
								},
							}),
						);
						return;
					}
					if (req.method === "POST" && req.url === "/v1/desktop/voice") {
						voiceSlotOps.push(body);
						activeSlotSessionId = body.op === "enable" ? body.session_id : null;
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								result: {
									active: activeSlotSessionId
										? {
												session_id: activeSlotSessionId,
												enabled_at: Date.now(),
											}
										: null,
								},
							}),
						);
						return;
					}
					if (
						req.method === "POST" &&
						req.url === "/v1/desktop/voice/utterance"
					) {
						if (activeSlotSessionId !== "a1b2c3d4e501") {
							res.writeHead(409, { "content-type": "application/json" });
							res.end(
								JSON.stringify({
									detail: {
										code: "voice_not_enabled",
										message: "Voice is not enabled.",
									},
								}),
							);
							return;
						}
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								result: {
									text: "hello after slot enable",
									admission: { status: "admitted" },
								},
							}),
						);
						return;
					}
					res.writeHead(200, { "content-type": "application/json" });
					res.end(JSON.stringify({ result: { messages: [] } }));
				});
			});
			await new Promise((ok) => backendServer.listen(0, "127.0.0.1", ok));
			const backendPort = backendServer.address().port;

			const configDir = join(dir, "config");
			mkdirSync(configDir, { recursive: true });
			const fakeBin = join(dir, "fake-companion.mjs");
			writeFileSync(
				fakeBin,
				`#!${process.execPath}
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const runDir = join(process.env.LOCAL_OPERATOR_CONFIG_DIR, "run", "computer-use");
mkdirSync(runDir, { recursive: true });
writeFileSync(join(runDir, "host.json"), JSON.stringify({
	proto: 1, host: "computer", port: ${compPort}, pid: process.pid,
	instance_id: ${JSON.stringify(instanceId)}, session_key: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
	platform: "darwin", arch: "arm64", app_version: "0.79.19",
	bundle_id: "com.local-operator.computer",
	capabilities: ["ax", "hud", "voice", "voice_sample", "voice_stream", "voice_host_routing"],
	started_at: Date.now() / 1000, heartbeat_at: Date.now() / 1000,
}), { mode: 0o600 });
const keepalive = setInterval(() => {}, 60_000);
process.on("SIGTERM", () => { clearInterval(keepalive); process.exit(0); });
`,
				{ mode: 0o755 },
			);

			manager = new host.ComputerHostManager({
				platform: "linux",
				arch: process.arch,
				isPackaged: false,
				resourcesPath: dir,
				appVersion: "0.79.19",
				appRoot: dir,
				home: dir,
				env: {
					...process.env,
					LOCAL_OPERATOR_CONFIG_DIR: configDir,
					LOCAL_OPERATOR_COMPUTER_BIN: fakeBin,
				},
				getBackendRelay: () => ({
					url: `http://127.0.0.1:${backendPort}`,
					token: "tok-auto-slot",
				}),
				getActiveSessionId: () => "a1b2c3d4e501",
				onCompanionVoiceActiveChange: (active, sessionId) => {
					companionMicStates.push({ active, sessionId });
				},
				createWebSocket: (url) => {
					const listeners = new Map();
					const ws = {
						readyState: 0,
						sent: [],
						addEventListener(type, fn) {
							if (!listeners.has(type)) listeners.set(type, new Set());
							listeners.get(type).add(fn);
						},
						removeEventListener(type, fn) {
							listeners.get(type)?.delete(fn);
						},
						send(data) {
							this.sent.push(data);
						},
						close(code = 1000, reason = "") {
							this.readyState = 3;
							for (const fn of listeners.get("close") ?? []) {
								fn({ code, reason });
							}
						},
					};
					wsConnections.push({
						url,
						ws,
						activeSlotAtConnect: activeSlotSessionId,
					});
					queueMicrotask(() => {
						if (activeSlotSessionId !== "a1b2c3d4e501") {
							ws.readyState = 3;
							for (const fn of listeners.get("message") ?? []) {
								fn({
									data: JSON.stringify({
										type: "session.closed",
										reason: "voice_not_enabled",
										close_code: 4409,
										fallback: null,
									}),
								});
							}
							for (const fn of listeners.get("close") ?? []) {
								fn({ code: 4409, reason: "voice_not_enabled" });
							}
							return;
						}
						ws.readyState = 1;
						for (const fn of listeners.get("open") ?? []) fn({});
						for (const fn of listeners.get("message") ?? []) {
							fn({
								data: JSON.stringify({
									type: "session.ready",
									session_id: "a1b2c3d4e501",
									live_session_id: "vls_auto_1",
									sensitivity: "standard",
									heartbeat_interval_ms: 25000,
									max_duration_secs: 3600,
								}),
							});
						}
					});
					return ws;
				},
			});

			assert.equal(await manager.start(), true);
			const enabledRes = await manager.toggleVoice({
				enabled: true,
				bindingId: "direct-auto-slot",
			});
			assert.equal(enabledRes.enabled, true);
			assert.equal(enabledRes.sessionId, "a1b2c3d4e501");
			assert.equal(wsConnections.length, 1);
			assert.equal(
				wsConnections[0].activeSlotAtConnect,
				"a1b2c3d4e501",
				"desktop voice slot must be enabled BEFORE WS /v1/desktop/voice/live connects",
			);
			assert.deepEqual(voiceSlotOps, [
				{ op: "enable", session_id: "a1b2c3d4e501" },
			]);
			assert.deepEqual(companionMicStates[0], {
				active: true,
				sessionId: "a1b2c3d4e501",
			});
			assert.equal(streamRequests.length, 1);

			await manager.toggleVoice({
				enabled: false,
				bindingId: "direct-auto-slot",
			});
			assert.deepEqual(voiceSlotOps, [
				{ op: "enable", session_id: "a1b2c3d4e501" },
				{ op: "disable", session_id: "a1b2c3d4e501" },
			]);
			assert.equal(activeSlotSessionId, null);
			assert.deepEqual(companionMicStates.at(-1), {
				active: false,
				sessionId: null,
			});

			const stageARes = await manager.relayVoiceUtterance({
				sessionId: "a1b2c3d4e501",
				requestId: "11111111-1111-4111-8111-111111111111",
				text: "open safari",
			});
			assert.equal(stageARes.ok, true);
			assert.equal(stageARes.text, "hello after slot enable");
			assert.equal(cueCalls.length, 0);
			assert.equal(voiceToggleCalls.length >= 1, true);
		});
	} finally {
		if (manager) await manager.stop().catch(() => {});
		if (companionServer) {
			companionServer.closeAllConnections?.();
			await new Promise((ok) => companionServer.close(ok));
		}
		if (backendServer) {
			backendServer.closeAllConnections?.();
			await new Promise((ok) => backendServer.close(ok));
		}
		cleanupHost();
	}
});

test("Voice slot Wave 1 regressions: companion EOF, startup 503 failure, and hideHud->re-enable serialization never leak or clobber", async () => {
	const { host, cleanup: cleanupHost } = await loadModules();
	let companionServer = null;
	let backendServer = null;
	let manager = null;
	try {
		await withTempDir(async (dir) => {
			const instanceId = "unit-test-voice-slot-regressions";
			const voiceSlotOps = [];
			const companionMicStates = [];
			let activeSlotSessionId = null;
			let failNextStream503 = false;
			let delayEnableResolve = null;
			let delayDisableResolve = null;
			let currentStreamRes = null;

			companionServer = createServer((req, res) => {
				const chunks = [];
				req.on("data", (c) => chunks.push(c));
				req.on("end", () => {
					if (req.method === "GET" && req.url === "/health") {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								proto: 1,
								instance_id: instanceId,
								ready: true,
								ok: true,
								status: "ok",
							}),
						);
						return;
					}
					const env = chunks.length
						? JSON.parse(Buffer.concat(chunks).toString("utf8"))
						: {};
					if (req.url === "/status") {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								proto: 1,
								instance_id: instanceId,
								request_id: env.request_id,
								ok: true,
								result: {
									platform: "darwin",
									arch: "arm64",
									app_version: "0.79.19",
									capabilities: [
										"ax",
										"hud",
										"voice",
										"voice_sample",
										"voice_stream",
										"voice_host_routing",
									],
									permissions: {
										accessibility: "granted",
										screen_recording: "granted",
										microphone: "granted",
										input: "granted",
									},
									listening: false,
									capture_tier: 0,
									active_lease: null,
								},
							}),
						);
						return;
					}
					if (req.url === "/voice/stream") {
						if (failNextStream503) {
							failNextStream503 = false;
							res.writeHead(503, { "content-type": "application/json" });
							res.end(
								JSON.stringify({
									ok: false,
									error: {
										code: "microphone_unavailable",
										message: "Microphone unavailable",
									},
								}),
							);
							return;
						}
						currentStreamRes = res;
						res.writeHead(200, { "content-type": "application/octet-stream" });
						res.flushHeaders();
						return;
					}
					res.writeHead(200, { "content-type": "application/json" });
					res.end(
						JSON.stringify({
							proto: 1,
							instance_id: instanceId,
							request_id: env.request_id,
							ok: true,
							result: {
								events: [],
								latest_seq: 0,
								ok: true,
								visible: req.url === "/hud/show",
								applied: true,
								enabled: Boolean(env.params?.enabled),
								binding_id: env.params?.binding_id ?? null,
							},
						}),
					);
				});
			});
			await new Promise((ok) => companionServer.listen(0, "127.0.0.1", ok));
			const compPort = companionServer.address().port;

			backendServer = createServer((req, res) => {
				const chunks = [];
				req.on("data", (c) => chunks.push(c));
				req.on("end", () => {
					const raw = Buffer.concat(chunks).toString("utf8");
					let body = {};
					try {
						body = raw ? JSON.parse(raw) : {};
					} catch {}
					if (req.url?.startsWith("/v1/desktop/computer/session/resident")) {
						res.writeHead(404, { "content-type": "application/json" });
						res.end(JSON.stringify({ detail: "Not Found" }));
						return;
					}
					if (replyComputerSessionEnsure(req, res, "a1b2c3d4e502")) return;
					if (req.method === "GET" && req.url === "/v1/desktop/voice") {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								result: {
									active: activeSlotSessionId
										? {
												session_id: activeSlotSessionId,
												enabled_at: Date.now(),
											}
										: null,
									voice_lock_live_supported: true,
								},
							}),
						);
						return;
					}
					if (req.method === "POST" && req.url === "/v1/desktop/voice") {
						const finish = () => {
							voiceSlotOps.push(body);
							activeSlotSessionId =
								body.op === "enable" ? body.session_id : null;
							res.writeHead(200, { "content-type": "application/json" });
							res.end(
								JSON.stringify({
									result: {
										active: activeSlotSessionId
											? { session_id: activeSlotSessionId }
											: null,
									},
								}),
							);
						};
						if (body.op === "enable" && delayEnableResolve === "ARMED") {
							delayEnableResolve = finish;
							return;
						}
						if (body.op === "disable" && delayDisableResolve === "ARMED") {
							delayDisableResolve = finish;
							return;
						}
						finish();
						return;
					}
					res.writeHead(200, { "content-type": "application/json" });
					res.end(JSON.stringify({ result: { messages: [] } }));
				});
			});
			await new Promise((ok) => backendServer.listen(0, "127.0.0.1", ok));
			const backendPort = backendServer.address().port;

			const configDir = join(dir, "config");
			mkdirSync(configDir, { recursive: true });
			const fakeBin = join(dir, "fake-companion-reg.mjs");
			writeFileSync(
				fakeBin,
				`#!${process.execPath}
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const runDir = join(process.env.LOCAL_OPERATOR_CONFIG_DIR, "run", "computer-use");
mkdirSync(runDir, { recursive: true });
writeFileSync(join(runDir, "host.json"), JSON.stringify({
	proto: 1, host: "computer", port: ${compPort}, pid: process.pid,
	instance_id: ${JSON.stringify(instanceId)}, session_key: "${"b".repeat(64)}",
	platform: "darwin", arch: "arm64", app_version: "0.79.19",
	bundle_id: "com.local-operator.computer",
	capabilities: ["ax", "hud", "voice", "voice_sample", "voice_stream", "voice_host_routing"],
	started_at: Date.now() / 1000, heartbeat_at: Date.now() / 1000,
}), { mode: 0o600 });
const keepalive = setInterval(() => {}, 60_000);
process.on("SIGTERM", () => { clearInterval(keepalive); process.exit(0); });
`,
				{ mode: 0o755 },
			);

			manager = new host.ComputerHostManager({
				platform: "linux",
				arch: process.arch,
				isPackaged: false,
				resourcesPath: dir,
				appVersion: "0.79.19",
				appRoot: dir,
				home: dir,
				env: {
					...process.env,
					LOCAL_OPERATOR_CONFIG_DIR: configDir,
					LOCAL_OPERATOR_COMPUTER_BIN: fakeBin,
				},
				getBackendRelay: () => ({
					url: `http://127.0.0.1:${backendPort}`,
					token: "tok-reg",
				}),
				getActiveSessionId: () => "a1b2c3d4e502",
				onCompanionVoiceActiveChange: (active, sessionId) => {
					companionMicStates.push({ active, sessionId });
				},
				createWebSocket: () => {
					const listeners = new Map();
					const ws = {
						readyState: 0,
						addEventListener(type, fn) {
							let set = listeners.get(type);
							if (!set) {
								set = new Set();
								listeners.set(type, set);
							}
							set.add(fn);
						},
						removeEventListener(type, fn) {
							listeners.get(type)?.delete(fn);
						},
						send() {},
						close(code = 1000, reason = "") {
							this.readyState = 3;
							for (const fn of listeners.get("close") ?? []) {
								fn({ code, reason });
							}
						},
					};
					queueMicrotask(() => {
						if (activeSlotSessionId !== "a1b2c3d4e502") {
							ws.readyState = 3;
							for (const fn of listeners.get("message") ?? []) {
								fn({
									data: JSON.stringify({
										type: "session.closed",
										reason: "voice_not_enabled",
										close_code: 4409,
										fallback: null,
									}),
								});
							}
							for (const fn of listeners.get("close") ?? []) {
								fn({ code: 4409, reason: "voice_not_enabled" });
							}
							return;
						}
						ws.readyState = 1;
						for (const fn of listeners.get("open") ?? []) fn({});
						for (const fn of listeners.get("message") ?? []) {
							fn({
								data: JSON.stringify({
									type: "session.ready",
									session_id: "a1b2c3d4e502",
									live_session_id: "vls_reg",
									sensitivity: "standard",
									heartbeat_interval_ms: 25000,
									max_duration_secs: 3600,
								}),
							});
						}
					});
					return ws;
				},
			});

			assert.equal(await manager.start(), true);

			// REPRO 1: Companion-initiated mic-off (clean EOF on /voice/stream) releases backend slot + companionMicActive.
			const on1 = await manager.toggleVoice({
				enabled: true,
				bindingId: "b-eof",
			});
			assert.equal(on1.enabled, true);
			assert.equal(activeSlotSessionId, "a1b2c3d4e502");
			assert.equal(companionMicStates.at(-1)?.active, true);
			currentStreamRes.end();
			await waitUntil(
				() =>
					activeSlotSessionId === null &&
					companionMicStates.at(-1)?.active === false,
				3_000,
				"companion EOF releases owned voice slot and companionMicActive",
			);

			// REPRO 2: Startup /voice/stream 503 releases backend slot + companionMicActive instead of leaking.
			failNextStream503 = true;
			await assert.rejects(
				manager.toggleVoice({ enabled: true, bindingId: "b-503" }),
				/microphone_unavailable/,
			);
			assert.equal(activeSlotSessionId, null);
			assert.equal(companionMicStates.at(-1)?.active, false);

			// REPRO 5: Fast hideHud() with delayed disable POST followed by immediate re-enable serializes cleanly.
			const on3 = await manager.toggleVoice({
				enabled: true,
				bindingId: "b-race",
			});
			assert.equal(on3.enabled, true);
			assert.equal(activeSlotSessionId, "a1b2c3d4e502");
			delayDisableResolve = "ARMED";
			await manager.hideHud("b-race");
			const reEnablePromise = manager.toggleVoice({
				enabled: true,
				bindingId: "b-race",
			});
			await waitUntil(
				() => typeof delayDisableResolve === "function",
				2_000,
				"delayed disable in flight",
			);
			const releaseDelayedDisable = delayDisableResolve;
			delayDisableResolve = null;
			releaseDelayedDisable();
			const on4 = await reEnablePromise;
			assert.equal(on4.enabled, true);
			assert.equal(activeSlotSessionId, "a1b2c3d4e502");
			assert.equal(companionMicStates.at(-1)?.active, true);
			await manager.toggleVoice({ enabled: false, bindingId: "b-race" });
			assert.equal(activeSlotSessionId, null);

			// REPRO 6 (hide-during-enable): hideHud() racing while POST /v1/desktop/voice { op: "enable" }
			// completes on the wire must still tear down the orphaned backend slot so re-enable + mic-off work cleanly.
			delayEnableResolve = "ARMED";
			const racingEnable = manager.toggleVoice({
				enabled: true,
				bindingId: "b-hide-enable",
			});
			await waitUntil(
				() => typeof delayEnableResolve === "function",
				2_000,
				"delayed enable in flight",
			);
			const releaseDelayedEnable = delayEnableResolve;
			delayEnableResolve = null;
			// Complete POST enable on the wire and immediately hideHud before the promise returns.
			releaseDelayedEnable();
			await manager.hideHud("b-hide-enable");
			const hideResult = await racingEnable;
			assert.equal(hideResult.enabled, false);
			await waitUntil(
				() =>
					activeSlotSessionId === null &&
					companionMicStates.at(-1)?.active === false,
				3_000,
				"hide-during-enable tears down orphaned backend slot",
			);
			// Re-enable and then turn mic off: backend slot must be owned and cleanly released.
			const on5 = await manager.toggleVoice({
				enabled: true,
				bindingId: "b-hide-enable",
			});
			assert.equal(on5.enabled, true);
			assert.equal(activeSlotSessionId, "a1b2c3d4e502");
			await manager.toggleVoice({
				enabled: false,
				bindingId: "b-hide-enable",
			});
			assert.equal(activeSlotSessionId, null);
			assert.equal(companionMicStates.at(-1)?.active, false);
		});
	} finally {
		if (manager) await manager.stop().catch(() => {});
		if (companionServer) {
			companionServer.closeAllConnections?.();
			await new Promise((ok) => companionServer.close(ok));
		}
		if (backendServer) {
			backendServer.closeAllConnections?.();
			await new Promise((ok) => backendServer.close(ok));
		}
		cleanupHost();
	}
});

test("dedicated Computer session ensure creates a backend-owned default binding on first use", async () => {
	const { host, cleanup } = await loadModules();
	let backendServer = null;
	try {
		await withTempDir(async (dir) => {
			const ensureRequests = [];
			backendServer = createServer((req, res) => {
				const chunks = [];
				req.on("data", (chunk) => chunks.push(chunk));
				req.on("end", () => {
					const raw = Buffer.concat(chunks).toString("utf8");
					if (
						req.method === "POST" &&
						req.url === "/v1/desktop/computer/session"
					) {
						ensureRequests.push({
							raw,
							authorization: req.headers.authorization,
						});
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								result: {
									session_id: "a1b2c3d4e501",
									binding: "default",
									root_key: TEST_ROOT_KEY,
									revision: TEST_REVISION,
									created: true,
									replayed: false,
								},
							}),
						);
						return;
					}
					if (
						req.method === "GET" &&
						req.url === "/v1/desktop/sessions/a1b2c3d4e501"
					) {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								result: {
									payload: {
										history: { entries: [] },
										frontend: {
											snapshot: {
												cwd: "/work/dedicated",
												selected_model: null,
											},
										},
									},
								},
							}),
						);
						return;
					}
					res.writeHead(404, { "content-type": "application/json" });
					res.end(JSON.stringify({ detail: "not_found" }));
				});
			});
			await new Promise((ok) => backendServer.listen(0, "127.0.0.1", ok));
			const manager = new host.ComputerHostManager({
				isPackaged: false,
				platform: "linux",
				arch: process.arch,
				appRoot: REPO_ROOT,
				resourcesPath: join(REPO_ROOT, "resources"),
				appVersion: "0.76.14",
				home: dir,
				env: { LOCAL_OPERATOR_CONFIG_DIR: join(dir, "config") },
				getBackendRelay: () => ({
					url: `http://127.0.0.1:${backendServer.address().port}`,
					token: "unit-test-bearer-value",
				}),
				getActiveSessionId: () => null,
				log: { info: () => {}, warn: () => {}, error: () => {} },
			});

			const bound = await manager.bindSessionOnce(
				"direct-first-submit",
				undefined,
				true,
			);
			assert.equal(bound?.sessionId, "a1b2c3d4e501");
			assert.equal(bound?.rootKey, TEST_ROOT_KEY);
			assert.equal(bound?.revision, TEST_REVISION);
			assert.equal(ensureRequests.length, 1);
			assert.deepEqual(JSON.parse(ensureRequests[0].raw), {
				binding: "default",
				create: true,
				cwd: "~",
			});
			assert.equal(
				ensureRequests[0].authorization,
				"Bearer unit-test-bearer-value",
			);
		});
	} finally {
		await closeServer(backendServer);
		cleanup();
	}
});

test("showHud is local immediate and does not probe session state", async () => {
	const { host, cleanup } = await loadModules();
	try {
		await withTempDir(async (dir) => {
			let fetchCalls = 0;
			let showCalls = 0;
			const manager = new host.ComputerHostManager({
				isPackaged: false,
				platform: "linux",
				arch: process.arch,
				appRoot: REPO_ROOT,
				resourcesPath: join(REPO_ROOT, "resources"),
				appVersion: "0.76.14",
				home: dir,
				env: { LOCAL_OPERATOR_CONFIG_DIR: join(dir, "config") },
				getBackendRelay: () => ({
					url: "http://127.0.0.1:1",
					token: "synthetic-token",
				}),
				fetchImpl: async () => {
					fetchCalls += 1;
					throw new Error("offline");
				},
				log: { info: () => {}, warn: () => {}, error: () => {} },
			});
			manager.postDirectControl = async (endpoint) => {
				assert.equal(endpoint, "/hud/show");
				showCalls += 1;
				return { ok: true, result: { visible: true } };
			};

			assert.deepEqual(await manager.showHud("desktop-ui"), { visible: true });
			assert.equal(showCalls, 1);
			assert.equal(fetchCalls, 0);
		});
	} finally {
		cleanup();
	}
});

test("dedicated session lease reuses generations across restart and replaces only confirmed deletion", async () => {
	const { host, cleanup } = await loadModules();
	let rig = null;
	try {
		await withTempDir(async (dir) => {
			rig = await startDedicatedSessionRig(host, dir);
			rig.state.activeId = "session-active";
			const manager = rig.makeManager();
			const first = await manager.bindSessionOnce("typed", undefined, true);
			assert.equal(first?.sessionId, "a1b2c3d4e501");
			assert.equal(first?.rootKey, TEST_ROOT_KEY);
			assert.equal(first?.revision, TEST_REVISION);
			const firstEnsure = rig.state.requests.find(
				(r) => r.url === "/v1/desktop/computer/session",
			);
			assert.deepEqual(JSON.parse(firstEnsure.raw), {
				binding: "default",
				create: true,
				cwd: "/work/session-active",
				model: {
					provider: "synthetic-provider",
					model_id: "synthetic-model",
					reasoning_effort: "high",
					fast_mode: false,
				},
			});
			const repeated = await manager.bindSessionOnce("typed", undefined, true);
			const voice = await manager.bindSessionOnce("voice", undefined, true);
			assert.equal(repeated?.sessionId, first?.sessionId);
			assert.equal(voice?.sessionId, first?.sessionId);
			assert.equal(voice?.revision, first?.revision);
			rig.state.activeId = "session-b";
			const reordered = await manager.bindSessionOnce("typed", undefined, true);
			assert.equal(reordered?.sessionId, first?.sessionId);
			assert.equal(reordered?.revision, first?.revision);
			assert.equal(
				rig.state.requests.some(
					(r) => r.url === "/v1/desktop/sessions/session-b",
				),
				false,
				"active A->B reorder must not retarget or re-read Computer identity",
			);

			const restarted = rig.makeManager();
			const probe = await restarted.bindSessionOnce(
				"desktop-ui",
				undefined,
				false,
			);
			assert.equal(probe?.sessionId, first?.sessionId);
			assert.equal(probe?.revision, first?.revision);
			assert.equal(
				JSON.parse(
					rig.state.requests
						.filter((r) => r.url === "/v1/desktop/computer/session")
						.at(-1).raw,
				).create,
				false,
				"manager recreation uses a read-only ensure",
			);
			const createsBeforeDelete = rig.state.requests.filter(
				(r) =>
					r.url === "/v1/desktop/computer/session" &&
					JSON.parse(r.raw).create === true,
			).length;
			let deletionCloseCalls = 0;
			restarted.voiceLockLiveBridge = {
				sessionId: first?.sessionId,
				bindingId: "desktop-ui",
			};
			restarted.stopVoiceLiveBridge = async () => {
				deletionCloseCalls += 1;
				restarted.voiceLockLiveBridge = null;
			};
			rig.state.sessionId = null;
			assert.equal(
				await restarted.bindSessionOnce("desktop-ui", undefined, false),
				null,
			);
			assert.equal(restarted.sessionLease, null);
			assert.equal(
				deletionCloseCalls,
				1,
				"confirmed null revokes owned capture/WS",
			);
			assert.equal(
				rig.state.requests.filter(
					(r) =>
						r.url === "/v1/desktop/computer/session" &&
						JSON.parse(r.raw).create === true,
				).length,
				createsBeforeDelete,
				"a null probe must not mint a replacement",
			);

			rig.state.sessionId = "a1b2c3d4e502";
			rig.state.revision = "2".repeat(32);
			rig.state.created = false;
			const replacement = await restarted.bindSessionOnce(
				"desktop-ui",
				undefined,
				true,
			);
			assert.equal(replacement?.sessionId, "a1b2c3d4e502");
			assert.equal(replacement?.revision, "2".repeat(32));

			let closeCalls = 0;
			restarted.voiceLockLiveBridge = {
				sessionId: "a1b2c3d4e502",
				bindingId: "desktop-ui",
			};
			restarted.stopVoiceLiveBridge = async () => {
				closeCalls += 1;
				restarted.voiceLockLiveBridge = null;
			};
			rig.state.rootKey = "b".repeat(64);
			rig.state.sessionId = "a1b2c3d4e503";
			rig.state.revision = "3".repeat(32);
			rig.state.created = false;
			const rootChanged = await restarted.bindSessionOnce(
				"desktop-ui",
				undefined,
				true,
			);
			assert.equal(rootChanged?.sessionId, "a1b2c3d4e503");
			assert.equal(rootChanged?.rootKey, "b".repeat(64));
			assert.equal(closeCalls, 1, "root/generation change revokes owned WS");
		});
	} finally {
		await rig?.close();
		cleanup();
	}
});

test("same-binding and cross-binding concurrent first ensures converge on one generation", async () => {
	const { host, cleanup } = await loadModules();
	let rig = null;
	try {
		await withTempDir(async (dir) => {
			rig = await startDedicatedSessionRig(host, dir);
			rig.state.sessionId = null;
			rig.state.revision = "";
			let creating = null;
			let createCalls = 0;
			rig.state.ensureHandler = async (record, _res, reply) => {
				const body = JSON.parse(record.raw);
				if (body.create) {
					if (!creating) {
						createCalls += 1;
						creating = new Promise((ok) =>
							setTimeout(() => {
								rig.state.sessionId = "a1b2c3d4e504";
								rig.state.revision = TEST_REVISION;
								rig.state.created = true;
								ok();
							}, 25),
						);
					}
					await creating;
				}
				reply(200, {
					result: {
						session_id: rig.state.sessionId,
						binding: "default",
						root_key: rig.state.rootKey,
						revision: rig.state.revision,
						created: false,
						replayed: false,
					},
				});
			};
			const manager = rig.makeManager();
			const settled = await Promise.allSettled([
				manager.bindSessionOnce("same", new AbortController().signal, true),
				manager.bindSessionOnce("same", new AbortController().signal, true),
			]);
			assert.deepEqual(
				settled.map((result) => result.status),
				["fulfilled", "fulfilled"],
				settled
					.map((result) =>
						result.status === "rejected" ? String(result.reason) : "",
					)
					.join("\n"),
			);
			assert.equal(settled[0].value?.sessionId, "a1b2c3d4e504");
			assert.equal(settled[1].value?.sessionId, "a1b2c3d4e504");
			assert.equal(createCalls, 1);

			rig.state.sessionId = null;
			rig.state.revision = "";
			creating = null;
			createCalls = 0;
			const left = rig.makeManager();
			const right = rig.makeManager();
			const cross = await Promise.all([
				left.bindSessionOnce("left", undefined, true),
				right.bindSessionOnce("right", undefined, true),
			]);
			assert.deepEqual(
				cross.map((bound) => bound?.sessionId),
				["a1b2c3d4e504", "a1b2c3d4e504"],
			);
			assert.equal(new Set(cross.map((bound) => bound?.revision)).size, 1);
			assert.equal(createCalls, 1);
		});
	} finally {
		await rig?.close();
		cleanup();
	}
});

test("dedicated session lease fences stale generations and retains retryable failures", async () => {
	const { host, cleanup } = await loadModules();
	let rig = null;
	try {
		await withTempDir(async (dir) => {
			rig = await startDedicatedSessionRig(host, dir);
			const manager = rig.makeManager();
			const answer = (reply, sessionId, revision = TEST_REVISION) =>
				reply(200, {
					result: {
						session_id: sessionId,
						binding: "default",
						root_key: rig.state.rootKey,
						revision,
						created: false,
						replayed: false,
					},
				});
			await manager.bindSessionOnce("stale", undefined, true);

			let releaseOld = null;
			let controlledCalls = 0;
			rig.state.ensureHandler = (_record, _res, reply) => {
				controlledCalls += 1;
				if (controlledCalls === 1) {
					return new Promise((ok) => {
						releaseOld = () => {
							answer(reply, "a1b2c3d4e501", TEST_REVISION);
							ok();
						};
					});
				}
				answer(reply, "a1b2c3d4e505", "2".repeat(32));
			};
			const oldOutcomePromise = manager
				.bindSessionOnce("stale", new AbortController().signal, true)
				.then(
					() => null,
					(error) => error,
				);
			await waitUntil(() => controlledCalls === 1, 1_000, "old ensure arrival");
			const newBound = await manager.bindSessionOnce(
				"stale",
				new AbortController().signal,
				true,
			);
			assert.equal(newBound?.sessionId, "a1b2c3d4e505");
			releaseOld();
			const oldOutcome = await oldOutcomePromise;
			assert.match(String(oldOutcome), RE_STALE_SESSION_GENERATION);
			assert.equal(manager.sessionLease?.sessionId, "a1b2c3d4e505");
			rig.state.ensureHandler = (_record, _res, reply) =>
				reply(200, {
					result: {
						session_id: null,
						binding: "default",
						root_key: rig.state.rootKey,
						revision: TEST_REVISION,
						created: false,
						replayed: false,
					},
				});
			assert.equal(
				await manager.bindSessionOnce("stale", undefined, false),
				null,
			);
			assert.equal(
				manager.sessionLease?.sessionId,
				"a1b2c3d4e505",
				"a null for an older revision cannot revoke the current generation",
			);

			for (const status of [401, 403, 503]) {
				rig.state.ensureHandler = (_record, _res, reply) =>
					reply(status, {
						detail: { code: `error_${status}`, message: `error_${status}` },
					});
				const readsBefore = rig.state.relayReads;
				await assert.rejects(
					manager.bindSessionOnce("stale", undefined, true),
					new RegExp(`error_${status}`),
				);
				assert.equal(manager.sessionLease?.sessionId, "a1b2c3d4e505");
				if (status === 401 || status === 403) {
					assert.ok(rig.state.relayReads > readsBefore, "auth is re-read");
				}
			}

			const authBodies = [];
			let authAttempts = 0;
			let rotatedToken = "";
			rig.state.ensureHandler = (record, _res, reply) => {
				authAttempts += 1;
				authBodies.push(record.raw);
				if (authAttempts === 1) {
					rotatedToken = `${record.authorization.replace(RE_BEARER_PREFIX, "")}-rotated`;
					rig.state.token = rotatedToken;
					reply(401, {
						detail: { code: "auth_expired", message: "auth_expired" },
					});
					return;
				}
				assert.equal(record.authorization, `Bearer ${rotatedToken}`);
				answer(reply, "a1b2c3d4e505", "2".repeat(32));
			};
			const refreshed = await manager.bindSessionOnce("stale", undefined, true);
			assert.equal(refreshed?.sessionId, "a1b2c3d4e505");
			assert.equal(authAttempts, 2);
			assert.equal(authBodies[0], authBodies[1]);

			rig.state.ensureHandler = (_record, _res, reply) =>
				answer(reply, "a1b2c3d4e505", "2".repeat(32));
			const retryRaw = rig.state.requests
				.filter((r) => r.url === "/v1/desktop/computer/session")
				.at(-1).raw;
			const retried = await manager.bindSessionOnce("stale", undefined, true);
			assert.equal(retried?.sessionId, "a1b2c3d4e505");
			assert.equal(
				rig.state.requests
					.filter((r) => r.url === "/v1/desktop/computer/session")
					.at(-1).raw,
				retryRaw,
				"retry repeats the same idempotent ensure body",
			);

			rig.state.sessionId = "a1b2c3d4e505";
			rig.state.revision = "2".repeat(32);
			rig.state.created = true;
			rig.state.ensureHandler = null;
			const originalFetch = manager.fetchImpl;
			let failTimeout = true;
			manager.fetchImpl = async (input, init) => {
				if (
					failTimeout &&
					String(input).endsWith("/v1/desktop/computer/session")
				) {
					const error = new Error("synthetic timeout");
					error.name = "TimeoutError";
					throw error;
				}
				return originalFetch(input, init);
			};
			const beforeTimeout = rig.state.requests
				.filter((r) => r.url === "/v1/desktop/computer/session")
				.at(-1).raw;
			await assert.rejects(
				manager.bindSessionOnce("stale", undefined, true),
				RE_BACKEND_TIMEOUT,
			);
			assert.equal(manager.sessionLease?.sessionId, "a1b2c3d4e505");
			failTimeout = false;
			const afterTimeout = await manager.bindSessionOnce(
				"stale",
				undefined,
				true,
			);
			assert.equal(afterTimeout?.sessionId, "a1b2c3d4e505");
			assert.equal(
				rig.state.requests
					.filter((r) => r.url === "/v1/desktop/computer/session")
					.at(-1).raw,
				beforeTimeout,
				"committed-create retry retains the same generation and body",
			);
		});
	} finally {
		await rig?.close();
		cleanup();
	}
});

test("a committed-create timeout replays to one session ID", async () => {
	const { host, cleanup } = await loadModules();
	let rig = null;
	try {
		await withTempDir(async (dir) => {
			rig = await startDedicatedSessionRig(host, dir);
			rig.state.sessionId = null;
			rig.state.revision = "";
			let attempts = 0;
			rig.state.ensureHandler = (_record, res, reply) => {
				attempts += 1;
				if (attempts === 1) {
					// The backend committed before the client observed a transport loss.
					rig.state.sessionId = "a1b2c3d4e506";
					rig.state.revision = TEST_REVISION;
					rig.state.created = true;
					res.socket.destroy();
					return;
				}
				reply(200, {
					result: {
						session_id: "a1b2c3d4e506",
						binding: "default",
						root_key: TEST_ROOT_KEY,
						revision: TEST_REVISION,
						created: false,
						replayed: true,
					},
				});
			};
			const manager = rig.makeManager();
			// CODE-1: bounded same-body retry automatically recovers on attempt 2 and
			// replays to the single committed session ID without minting a second session!
			const replayed = await manager.bindSessionOnce(
				"committed",
				undefined,
				true,
			);
			assert.equal(replayed?.sessionId, "a1b2c3d4e506");
			assert.equal(replayed?.revision, TEST_REVISION);
			assert.equal(attempts, 2);
			assert.equal(manager.sessionLease?.sessionId, "a1b2c3d4e506");
		});
	} finally {
		await rig?.close();
		cleanup();
	}
});

test("Voice cold start: overlap the live probe and dedicated bind, never slot or capture", async (t) => {
	await withRoutedMic(async (h) => {
		const fetchImpl = h.manager.fetchImpl;
		const pending = new Set();
		let overlap = false;
		let earlyCapture = false;
		h.manager.fetchImpl = async (url, init) => {
			const path = new URL(url).pathname;
			const probe = path === "/v1/desktop/voice" && init.method === "GET";
			const bind =
				path === "/v1/desktop/computer/session" && JSON.parse(init.body).create;
			if (probe || bind) {
				pending.add(path);
				overlap ||= pending.size === 2;
				// Equal synthetic network legs. Assert concurrent work, not wall time:
				// a loaded CI worker can legitimately exceed the diagnostic duration.
				await new Promise((resolve) => setTimeout(resolve, 80));
				const result = await fetchImpl(url, init);
				pending.delete(path);
				return result;
			}
			if (path === "/voice/stream" || path === "/v1/desktop/voice")
				earlyCapture ||= pending.size > 0;
			return fetchImpl(url, init);
		};
		const start = performance.now();
		await h.startLive("cold");
		t.diagnostic(
			`cold toggle to live (2 x 80ms simulated legs): ${Math.round(performance.now() - start)}ms`,
		);
		assert.equal(earlyCapture, false);
		assert.ok(overlap, "the probe and cold bind were serialized");
	});
});

test("Voice cold start: a failed live WS handshake fails open smoothly to Stage A without notices", async () => {
	await withRoutedMic(async (h) => {
		h.manager.createWebSocket = () => {
			throw new Error("synthetic startup transport failure");
		};
		const result = await h.manager.toggleVoice({
			enabled: true,
			bindingId: "handshake",
		});
		assert.equal(result.enabled, true);
		assert.equal(h.manager.getVoiceLockLiveState().mode, "stage_a_fallback");
		assert.deepEqual(h.notices, []);
		assert.deepEqual(h.cueCalls, []);
		assert.deepEqual(h.streamRequests, []);
		assert.equal(h.voiceToggleCalls[0]?.enabled, true);
		assert.equal(h.voiceToggleCalls[0]?.stream_mode, false);
	});
});

test("Voice cold start: unknown live support fails open smoothly to Stage A without notices", async () => {
	await withRoutedMic(async (h) => {
		h.probe = (res) => res.end(JSON.stringify({ result: {} }));
		const result = await h.manager.toggleVoice({
			enabled: true,
			bindingId: "missing-support",
		});
		assert.equal(result.enabled, true);
		assert.equal(h.voiceToggleCalls[0]?.enabled, true);
		assert.deepEqual(h.streamRequests, []);
		assert.deepEqual(h.wsConnections, []);
		assert.deepEqual(h.notices, []);
		assert.deepEqual(h.cueCalls, []);
	});
});

test("Voice cold start: a live hand-off whose Stage A fallback also fails posts a retry note instead of staying silent", async () => {
	await withRoutedMic(async (h) => {
		h.voiceToggleOverride = (params, res) => {
			if (params.enabled === false) return false;
			res.writeHead(500, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					ok: false,
					error: { code: "synthetic_refused", message: "synthetic" },
				}),
			);
			return true;
		};
		h.manager.createWebSocket = () => {
			throw new Error("synthetic startup transport failure");
		};
		const result = await h.manager.toggleVoice({
			enabled: true,
			bindingId: "handoff-failed",
		});
		assert.equal(result.enabled, false);
		await waitUntil(
			() =>
				h.cueCalls.some(
					(c) => c.cue === "refused" && c.code === "live_unavailable",
				),
			3_000,
			"retry note posted when neither live nor Stage A comes up",
		);
	});
});

test("offline HUD open, capability probe, explicit enable ordering, and upstream reconnect preserve the lease", async () => {
	const { host, cleanup } = await loadModules();
	try {
		await withTempDir(async (dir) => {
			const h = await startLiveRound2Harness(host, dir, "synthetic-reconnect");
			try {
				assert.equal(await h.manager.start(), true);
				await waitUntil(
					() => h.ensureCalls.length >= 1,
					2_000,
					"legacy 404 fallback read-only ensure after start",
				);
				assert.equal(JSON.parse(h.ensureCalls[0].raw).create, false);
				assert.equal(h.manager.getVoiceLockLiveState().mode, "idle");

				h.ensureCalls.length = 0;
				h.order.length = 0;
				h.hudShowCalls.length = 0;
				h.noRelay = true;
				assert.deepEqual(await h.manager.showHud("offline-pill"), {
					visible: true,
				});
				assert.equal(h.hudShowCalls.length, 1);
				assert.equal(h.ensureCalls.length, 0);
				assert.equal(h.streamRequests.length, 0);
				assert.equal(h.wsConnections.length, 0);

				h.noRelay = false;
				h.manager.refreshVoiceLiveSupport(true);
				await waitUntil(
					() => h.voiceProbeCount > 0 && !h.manager.voiceLiveProbeInFlight,
					2_000,
					"read-only voice capability probe",
				);
				assert.equal(h.ensureCalls.length, 0);
				assert.equal(h.streamRequests.length, 0);
				assert.equal(h.wsConnections.length, 0);

				h.order.length = 0;
				const conn = await h.startLive("explicit-enable");
				const ensureAt = h.order.indexOf("ensure");
				const wsAt = h.order.indexOf("ws");
				const captureAt = h.order.indexOf("capture");
				assert.ok(
					ensureAt >= 0 && wsAt > ensureAt && captureAt > ensureAt,
					`ensure must precede WS and capture: ${JSON.stringify(h.order)}`,
				);
				const ensureCount = h.ensureCalls.length;
				const sessionId = conn.url.searchParams.get("session_id");
				h.cueCalls.length = 0;
				conn.sendJson({
					type: "session.reconnecting",
					reason: "upstream_restart",
					close_code: 1012,
					attempt: 1,
				});
				await waitUntil(
					() => h.cues().includes("reconnecting"),
					2_000,
					"upstream reconnecting cue",
				);
				conn.sendJson({
					type: "session.ready",
					session_id: sessionId,
					live_session_id: "vls_reconnected",
					sensitivity: "standard",
					resumed: true,
				});
				await waitUntil(
					() => h.cues().at(-1) === "listening",
					2_000,
					"upstream ready cue",
				);
				assert.equal(h.ensureCalls.length, ensureCount);
				assert.equal(h.wsConnections.length, 1);
				assert.equal(conn.url.searchParams.get("session_id"), sessionId);
			} finally {
				await h.close();
			}
		});
	} finally {
		cleanup();
	}
});

test("Wave A contract: 12-hex session_id enforcement and non-retryable 409 computer_session_receipt_unsafe", async () => {
	const { host, cleanup } = await loadModules();
	let rig = null;
	try {
		await withTempDir(async (dir) => {
			rig = await startDedicatedSessionRig(host, dir);
			const manager = rig.makeManager();

			// 1. Non-12-hex session_id must be rejected with invalid_response.
			rig.state.ensureHandler = (_record, _res, reply) =>
				reply(200, {
					result: {
						session_id: "not-12-hex-id",
						binding: "default",
						root_key: TEST_ROOT_KEY,
						revision: TEST_REVISION,
						created: true,
						replayed: false,
					},
				});
			await assert.rejects(
				manager.bindSessionOnce("hex-check", undefined, true),
				RE_INVALID_RESPONSE,
			);

			// 2. 409 computer_session_receipt_unsafe must NOT retry (1 attempt only).
			let receiptAttempts = 0;
			rig.state.ensureHandler = (_record, _res, reply) => {
				receiptAttempts += 1;
				reply(409, {
					detail: {
						code: "computer_session_receipt_unsafe",
						message: "Receipt store unsafe",
						retryable: false,
					},
				});
			};
			await assert.rejects(
				manager.bindSessionOnce("receipt-unsafe", undefined, true),
				(err) =>
					err instanceof host.ComputerSessionRelayError &&
					err.status === 409 &&
					err.code === "computer_session_receipt_unsafe",
			);
			assert.equal(receiptAttempts, 1);
		});
	} finally {
		await rig?.close();
		cleanup();
	}
});

test("Wave A SEC-1: operation-scoped rotated relay flows ensure->verify->messages->events, verify 401 restarts bind once, history fallback stops on 401/403", async () => {
	const { host, cleanup } = await loadModules();
	let serverA = null;
	const serverB = null;
	let manager = null;
	try {
		await withTempDir(async (dir) => {
			const sid = "c1d2e3f4a501";
			let currentToken = "tok-old";
			const seenAuth = {
				ensure: [],
				verify: [],
				messages: [],
				events: [],
				warm: [],
				history: [],
			};
			let ensure401Once = true;
			let verify401Once = false;
			let historyStatus = 401;
			let forceNoSse = false;

			serverA = createServer((req, res) => {
				const chunks = [];
				req.on("data", (c) => chunks.push(c));
				req.on("end", () => {
					const auth = req.headers.authorization || "";
					if (
						req.method === "POST" &&
						req.url === "/v1/desktop/computer/session"
					) {
						seenAuth.ensure.push(auth);
						if (ensure401Once && auth === "Bearer tok-old") {
							ensure401Once = false;
							currentToken = "tok-rotated-1";
							res.writeHead(401, { "content-type": "application/json" });
							res.end(
								JSON.stringify({
									detail: { code: "auth_expired", message: "expired" },
								}),
							);
							return;
						}
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								result: {
									session_id: sid,
									binding: "default",
									root_key: TEST_ROOT_KEY,
									revision: TEST_REVISION,
									created: true,
									replayed: false,
								},
							}),
						);
						return;
					}
					if (
						req.method === "GET" &&
						req.url === `/v1/desktop/sessions/${sid}`
					) {
						seenAuth.verify.push(auth);
						if (verify401Once && auth !== "Bearer tok-rotated-2") {
							verify401Once = false;
							currentToken = "tok-rotated-2";
							res.writeHead(403, { "content-type": "application/json" });
							res.end(
								JSON.stringify({
									detail: { code: "auth_rotated", message: "rotated" },
								}),
							);
							return;
						}
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								result: {
									payload: {
										history: { entries: [] },
										frontend: { snapshot: { cwd: "/work", streaming: false } },
									},
								},
							}),
						);
						return;
					}
					if (
						req.method === "GET" &&
						req.url === `/v1/desktop/sessions/${sid}/events`
					) {
						seenAuth.events.push(auth);
						if (forceNoSse) {
							res.writeHead(404, { "content-type": "application/json" });
							res.end(JSON.stringify({ detail: "no_sse" }));
							return;
						}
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
									frontend: { snapshot: { streaming: false } },
								},
							})}\n\n`,
						);
						return;
					}
					if (
						req.method === "POST" &&
						req.url === `/v1/desktop/sessions/${sid}/warm`
					) {
						seenAuth.warm.push(auth);
						res.writeHead(200, { "content-type": "application/json" });
						res.end(JSON.stringify({ result: { state: "warming" } }));
						return;
					}
					if (
						req.method === "POST" &&
						req.url === `/v1/desktop/sessions/${sid}/messages`
					) {
						seenAuth.messages.push(auth);
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								result: { status: "admitted", reply: "Pinned relay worked." },
							}),
						);
						return;
					}
					if (
						req.method === "GET" &&
						req.url?.startsWith(`/v1/desktop/sessions/${sid}/history`)
					) {
						seenAuth.history.push(auth);
						res.writeHead(historyStatus, {
							"content-type": "application/json",
						});
						res.end(JSON.stringify({ detail: "unauthorized" }));
						return;
					}
					res.writeHead(404, { "content-type": "application/json" });
					res.end(JSON.stringify({ detail: "not_found" }));
				});
			});
			await new Promise((ok) => serverA.listen(0, "127.0.0.1", ok));
			const backendUrl = `http://127.0.0.1:${serverA.address().port}`;

			const acks = [];
			const displays = [];
			manager = new host.ComputerHostManager({
				isPackaged: false,
				platform: "linux",
				arch: process.arch,
				appRoot: REPO_ROOT,
				resourcesPath: join(REPO_ROOT, "resources"),
				appVersion: "0.76.14",
				home: dir,
				env: { LOCAL_OPERATOR_CONFIG_DIR: join(dir, "config") },
				getBackendRelay: () => ({ url: backendUrl, token: currentToken }),
				getActiveSessionId: () => null,
				log: { info: () => {}, warn: () => {}, error: () => {} },
			});
			manager.postDirectControl = async (endpoint, params) => {
				if (endpoint === "/direct/ack") acks.push(params);
				if (endpoint === "/hud/display") displays.push(params);
				return { ok: true, result: { ok: true, displayed: true } };
			};
			manager.ownedInstanceId = "test-owned-sec1";

			// 1. Auth rotates during ensure -> rotated token pinned across verify, SSE /events, /warm, AND /messages!
			const bound1 = await manager.bindSessionOnce("sec1-b1", undefined, true);
			assert.equal(bound1?.sessionId, sid);
			assert.equal(bound1?.relay.token, "tok-rotated-1");
			await waitUntil(() => seenAuth.warm.length >= 1, 2_000, "warm after SSE");
			assert.equal(seenAuth.ensure.at(-1), "Bearer tok-rotated-1");
			assert.equal(seenAuth.verify.at(-1), "Bearer tok-rotated-1");
			assert.equal(seenAuth.events.at(-1), "Bearer tok-rotated-1");
			assert.equal(seenAuth.warm.at(-1), "Bearer tok-rotated-1");

			// Submit through TurnDispatcher -> uses pinned rotated relay!
			manager.handleDirectEvent({
				seq: 1,
				kind: "direct_submit",
				request_id: "11111111-1111-4111-8111-111111111201",
				binding_id: "sec1-b1",
				text: "Check pinned relay",
				audio_b64: null,
				sample_rate: null,
				reason: null,
				shortcut: null,
				delivery_count: null,
				timestamp: Date.now() / 1000,
			});
			await waitUntil(
				() => displays.some((d) => d.text === "Pinned relay worked."),
				2_000,
				"pinned relay submit display",
			);
			assert.equal(seenAuth.messages.at(-1), "Bearer tok-rotated-1");

			// 2. Auth rotates during verify (403) -> restarts whole bind once with tok-rotated-2!
			verify401Once = true;
			const bound2 = await manager.bindSessionOnce("sec1-b2", undefined, true, {
				forceEnsure: true,
			});
			assert.equal(bound2?.relay.token, "tok-rotated-2");
			assert.equal(seenAuth.ensure.at(-1), "Bearer tok-rotated-2");
			assert.equal(seenAuth.verify.at(-1), "Bearer tok-rotated-2");

			// 3. History fallback terminates immediately on 401 and 403 (0 spin!).
			forceNoSse = true;
			for (const status of [401, 403]) {
				historyStatus = status;
				seenAuth.history.length = 0;
				manager.sessionStream.detach();
				const startMs = Date.now();
				const ans = await manager.sessionStream.observeTurn({
					lease: bound2.lease,
					relay: bound2.relay,
					requestId: "11111111-1111-4111-8111-111111111202",
					baselineAssistantIds: new Set(),
					signal: new AbortController().signal,
					userPrompt: "test",
				});
				const elapsedMs = Date.now() - startMs;
				assert.equal(ans, "");
				assert.equal(
					seenAuth.history.length,
					1,
					`history poll MUST terminate after 1 request on HTTP ${status}`,
				);
				assert.ok(
					elapsedMs < 300,
					`history poll must fail-fast on HTTP ${status}, took ${elapsedMs} ms`,
				);
			}
		});
	} finally {
		if (manager) await manager.stop({ force: true });
		await closeServer(serverA);
		await closeServer(serverB);
		cleanup();
	}
});

test("Wave A SEC-2: paused verification GET completing after newer ensure (same-binding & cross-binding) never marks stale lease verified", async () => {
	const { host, cleanup } = await loadModules();
	let rig = null;
	try {
		await withTempDir(async (dir) => {
			rig = await startDedicatedSessionRig(host, dir);
			const manager = rig.makeManager();

			const runCase = async (binding1, binding2, label) => {
				manager.sessionStream.detach();
				manager.leaseManager.reset();
				let releasePausedVerify = null;
				let verifyCalls = 0;
				let releaseNewerEnsure = null;
				let ensureCalls = 0;

				rig.state.ensureHandler = (_record, _res, reply) => {
					ensureCalls += 1;
					if (ensureCalls === 1) {
						reply(200, {
							result: {
								session_id: "d1d2d3d4d501",
								binding: "default",
								root_key: TEST_ROOT_KEY,
								revision: TEST_REVISION,
								created: true,
								replayed: false,
							},
						});
						return;
					}
					return new Promise((ok) => {
						releaseNewerEnsure = () => {
							reply(200, {
								result: {
									session_id: "d1d2d3d4d502",
									binding: "default",
									root_key: TEST_ROOT_KEY,
									revision: "2".repeat(32),
									created: true,
									replayed: false,
								},
							});
							ok();
						};
					});
				};
				rig.state.sessionHandler = (record, _res, reply) => {
					if (record.url?.endsWith("/events")) {
						reply(404, { detail: "no_sse" });
						return;
					}
					verifyCalls += 1;
					if (verifyCalls === 1) {
						return new Promise((ok) => {
							releasePausedVerify = () => {
								reply(200, {
									result: {
										payload: {
											history: { entries: [] },
											frontend: { snapshot: { cwd: "~" } },
										},
									},
								});
								ok();
							};
						});
					}
					reply(200, {
						result: {
							payload: {
								history: { entries: [] },
								frontend: { snapshot: { cwd: "~" } },
							},
						},
					});
				};

				const oldBindPromise = manager
					.bindSessionOnce(binding1, undefined, true)
					.then(
						(val) => ({ val }),
						(err) => ({ err }),
					);
				await waitUntil(
					() => releasePausedVerify !== null,
					2_000,
					`${label}: old verify paused`,
				);
				assert.equal(manager.sessionLease?.verified, false);

				// Start newer ensure (same or cross binding) BEFORE old verify completes!
				const newBind = manager.bindSessionOnce(binding2, undefined, true);
				await waitUntil(
					() => releaseNewerEnsure !== null,
					2_000,
					`${label}: newer ensure in flight`,
				);

				// Release old paused verify GET while newer ensure is still in flight!
				releasePausedVerify();
				const oldRes = await oldBindPromise;
				assert.equal(
					oldRes.val ?? null,
					null,
					`${label}: old paused verify must be rejected/fenced`,
				);
				assert.equal(
					manager.sessionLease?.verified,
					false,
					`${label}: stale lease MUST NOT become verified`,
				);
				assert.equal(
					manager.leaseManager.getBindingSessionId(binding1),
					null,
					`${label}: stale bindingSessions MUST NOT be populated`,
				);

				// Now let the newer ensure complete and verify cleanly.
				releaseNewerEnsure();
				const fresh = await newBind;
				assert.equal(fresh?.sessionId, "d1d2d3d4d502");
				assert.equal(manager.sessionLease?.verified, true);
				assert.equal(manager.sessionLease?.sessionId, "d1d2d3d4d502");
				manager.sessionStream.detach();
			};

			await runCase("typed", "typed", "same-binding");
			await runCase("typed", "voice", "cross-binding");
		});
	} finally {
		await rig?.close();
		cleanup();
	}
});

test("Wave A SEC-3 / D3: existing live bridge torn down cleanly on host_unowned without leaking controlKey or ensuring backend", async () => {
	const { host, cleanup } = await loadModules();
	let h = null;
	try {
		await withTempDir(async (dir) => {
			h = await startLiveRound2Harness(host, dir, "sec3-bearer");
			assert.equal(await h.manager.start(), true);
			const conn = await h.startLive("sec3-binding");
			assert.equal(h.manager.getVoiceLockLiveState().mode, "live");
			assert.equal(conn.closedByClient, false);

			const ensureBefore = h.ensureCalls.length;
			const controlCallsBefore = h.voiceToggleCalls.length;

			// Tamper host.json with an UNOWNED instance_id!
			const hostJsonPath = join(
				dir,
				"config",
				"run",
				"computer-use",
				"host.json",
			);
			const currentHost = JSON.parse(readFileSync(hostJsonPath, "utf8"));
			writeFileSync(
				hostJsonPath,
				JSON.stringify({
					...currentHost,
					instance_id: "99999999-9999-4999-8999-999999999999",
					heartbeat_at: Date.now() / 1000,
				}),
				"utf8",
			);

			await assert.rejects(
				() => h.manager.toggleVoice({ enabled: true, bindingId: "sec3-new" }),
				RE_HOST_UNOWNED,
			);
			// Existing local live WS bridge MUST be stopped cleanly!
			await waitUntil(
				() => conn.closedByClient,
				2_000,
				"prior live WS closed on ownership mismatch",
			);
			assert.equal(h.manager.getVoiceLockLiveState().mode, "idle");
			assert.equal(
				h.ensureCalls.length,
				ensureBefore,
				"must run ZERO backend ensure when unowned",
			);
			assert.equal(
				h.voiceToggleCalls.length,
				controlCallsBefore,
				"must send ZERO controlKey /voice/toggle calls to unowned host",
			);
		});
	} finally {
		if (h) await h.close();
		cleanup();
	}
});

test("Wave A CODE-1 / D1: bounded same-body retry recovers on attempt 2, exhausted retries clear reconnecting truthfully, and abort cancels backoff", async () => {
	const { host, cleanup } = await loadModules();
	let rig = null;
	try {
		await withTempDir(async (dir) => {
			rig = await startDedicatedSessionRig(host, dir);
			const cues = [];
			const makeRetryManager = (delays = [25, 45]) => {
				const m = new host.ComputerHostManager({
					isPackaged: false,
					platform: "linux",
					arch: process.arch,
					appRoot: REPO_ROOT,
					resourcesPath: join(REPO_ROOT, "resources"),
					appVersion: "0.76.14",
					home: dir,
					env: { LOCAL_OPERATOR_CONFIG_DIR: join(dir, "config") },
					getBackendRelay: () => ({
						url: `http://127.0.0.1:${rig.state.port ?? 0}`,
						token: rig.state.token,
					}),
					getActiveSessionId: () => rig.state.activeId,
					sessionRetryDelaysMs: delays,
					log: { info: () => {}, warn: () => {}, error: () => {} },
				});
				return m;
			};
			// Use rig.makeManager() directly with retryDelaysMs override on bindSessionOnce.
			const manager = rig.makeManager();

			// 1. 503 on attempt 1 -> auto-retries same body and succeeds on attempt 2!
			let attempts = 0;
			const bodies = [];
			rig.state.ensureHandler = (record, _res, reply) => {
				attempts += 1;
				bodies.push(record.raw);
				if (attempts === 1) {
					reply(503, { detail: { code: "overloaded", message: "busy" } });
					return;
				}
				reply(200, {
					result: {
						session_id: "e1e2e3e4e501",
						binding: "default",
						root_key: TEST_ROOT_KEY,
						revision: TEST_REVISION,
						created: true,
						replayed: false,
					},
				});
			};
			const retryEvents = [];
			const bound = await manager.bindSessionOnce("code1-ok", undefined, true, {
				retryDelaysMs: [20, 40],
				onRetryStateChange: (retrying) => retryEvents.push(retrying),
			});
			assert.equal(bound?.sessionId, "e1e2e3e4e501");
			assert.equal(attempts, 2);
			assert.equal(bodies[0], bodies[1], "same idempotent body retried");
			assert.deepEqual(
				retryEvents,
				[true, false],
				"reconnecting emitted ONLY while retry in flight, cleared on settle",
			);

			// 2. Exhausted retries (3 consecutive 503s) in enableVoice clear reconnecting truthfully!
			const h = await startLiveRound2Harness(host, dir, "code1-d1-bearer");
			try {
				assert.equal(await h.manager.start(), true);
				await waitUntil(
					() => h.ensureCalls.length >= 1,
					2_000,
					"startup fallback ensure settled before 503 test",
				);
				h.ensureCalls.length = 0;
				const origFetch = h.manager.fetchImpl;
				let failEnsureCount = 0;
				h.manager.fetchImpl = async (input, init) => {
					if (String(input).endsWith("/v1/desktop/computer/session")) {
						failEnsureCount += 1;
						return new Response(
							JSON.stringify({
								detail: { code: "backend_busy", message: "try later" },
							}),
							{ status: 503, headers: { "content-type": "application/json" } },
						);
					}
					return origFetch(input, init);
				};
				h.cueCalls.length = 0;
				const res = await h.manager.toggleVoice({
					enabled: true,
					bindingId: "code1-exhaust",
				});
				assert.equal(res.enabled, false);
				assert.equal(failEnsureCount, 3, "1 initial + 2 retries = 3 attempts");
				assert.equal(
					h.manager.getVoiceLockLiveState().mode,
					"idle",
					"mode MUST NOT stay dangling in reconnecting after exhaustion",
				);
				assert.equal(h.manager.getVoiceLockLiveState().cue, null);
				await waitUntil(
					() =>
						h.cues().includes("reconnecting") && h.cues().at(-1) === "ended",
					2_000,
					"reconnecting emitted during retries then cleared with ended",
				);
				assert.equal(h.cueCalls.at(-1).code, "startup_failed");
				assert.deepEqual(h.notices, []);
			} finally {
				await h.close();
			}

			// 3. Abort during retry backoff cancels immediately (<50 ms) with zero extra attempts!
			let abortAttempts = 0;
			rig.state.ensureHandler = (_record, _res, reply) => {
				abortAttempts += 1;
				reply(503, { detail: { code: "busy", message: "busy" } });
			};
			const ac = new AbortController();
			const startMs = Date.now();
			const abortPromise = manager.bindSessionOnce(
				"code1-abort",
				ac.signal,
				true,
				{ retryDelaysMs: [5_000, 5_000] },
			);
			await waitUntil(() => abortAttempts === 1, 1_000, "first 503");
			ac.abort();
			const abortedRes = await abortPromise;
			const abortElapsedMs = Date.now() - startMs;
			assert.equal(abortedRes, null);
			assert.equal(abortAttempts, 1, "abort cancels retry backoff cleanly");
			assert.ok(abortElapsedMs < 200, `abort took ${abortElapsedMs} ms`);
			void cues;
			void makeRetryManager;
		});
	} finally {
		await rig?.close();
		cleanup();
	}
});

test("Wave A CODE-2 / D2: cross-binding typed->voice after active A->B switch skips getActiveSessionId and active-B GET", async () => {
	const { host, cleanup } = await loadModules();
	let rig = null;
	try {
		await withTempDir(async (dir) => {
			rig = await startDedicatedSessionRig(host, dir);
			rig.state.activeId = "active-session-a";
			let activeIdReads = 0;
			const manager = new host.ComputerHostManager({
				isPackaged: false,
				platform: "linux",
				arch: process.arch,
				appRoot: REPO_ROOT,
				resourcesPath: join(REPO_ROOT, "resources"),
				appVersion: "0.76.14",
				home: dir,
				env: { LOCAL_OPERATOR_CONFIG_DIR: join(dir, "config") },
				getBackendRelay: () => rig.makeManager().getBackendRelay?.() ?? null,
				getActiveSessionId: () => {
					activeIdReads += 1;
					return rig.state.activeId;
				},
				log: { info: () => {}, warn: () => {}, error: () => {} },
			});
			// Wire relay directly from a sibling rig manager's closure.
			const baseMgr = rig.makeManager();
			manager.getBackendRelay = baseMgr.getBackendRelay;

			const typed = await manager.bindSessionOnce("typed", undefined, true);
			assert.equal(typed?.sessionId, "a1b2c3d4e501");
			const readsAfterTyped = activeIdReads;
			assert.equal(readsAfterTyped, 1);

			// Switch active session A -> B and make GET /sessions/active-session-b return HTTP 500!
			rig.state.activeId = "active-session-b";
			rig.state.sessionHandler = (record, _res, reply) => {
				if (record.url === "/v1/desktop/sessions/active-session-b") {
					reply(500, { detail: "unrelated_active_b_error" });
					return;
				}
				reply(200, {
					result: {
						payload: {
							history: { entries: [] },
							frontend: { snapshot: { cwd: "/work/dedicated" } },
						},
					},
				});
			};

			// Voice binding MUST reuse generation without calling getActiveSessionId or GET /sessions/active-session-b!
			const voice = await manager.bindSessionOnce("voice", undefined, true);
			assert.equal(voice?.sessionId, "a1b2c3d4e501");
			assert.equal(
				activeIdReads,
				readsAfterTyped,
				"verified lease MUST skip getActiveSessionId completely",
			);
			assert.equal(
				rig.state.requests.some(
					(r) => r.url === "/v1/desktop/sessions/active-session-b",
				),
				false,
				"cross-binding voice MUST NEVER query unrelated active-session-b",
			);
		});
	} finally {
		await rig?.close();
		cleanup();
	}
});

test("Wave A D4: raw 403 middleware detail and internal error codes never leak to /direct/ack or /hud/display", async () => {
	const { host, cleanup } = await loadModules();
	let rig = null;
	let manager = null;
	try {
		await withTempDir(async (dir) => {
			rig = await startDedicatedSessionRig(host, dir);
			manager = rig.makeManager();
			manager.ownedInstanceId = "test-owned-d4";
			const acks = [];
			const displays = [];
			manager.postDirectControl = async (endpoint, params) => {
				if (endpoint === "/direct/ack") acks.push(params);
				if (endpoint === "/hud/display") displays.push(params);
				return { ok: true, result: { ok: true, displayed: true } };
			};

			const leakedSecret =
				"Forbidden by internal middleware proxy: upstream_secret_xyz";
			rig.state.ensureHandler = (_record, _res, reply) =>
				reply(403, {
					detail: { code: "middleware_forbidden", message: leakedSecret },
				});

			manager.handleDirectEvent({
				seq: 1,
				kind: "direct_submit",
				request_id: "33333333-3333-4333-8333-333333333301",
				binding_id: "d4-binding",
				text: "Test safe error copy",
				audio_b64: null,
				sample_rate: null,
				reason: null,
				shortcut: null,
				delivery_count: null,
				timestamp: Date.now() / 1000,
			});
			await waitUntil(() => acks.length === 1, 2_000, "D4 403 ack");
			assert.equal(acks[0].accepted, false);
			assert.equal(
				acks[0].error,
				null,
				"raw 403 middleware text MUST map to null at /direct/ack",
			);
			assert.equal(JSON.stringify(acks).includes(leakedSecret), false);
			assert.equal(displays.length, 0);

			// Invalid response internal code must ALSO map to null (never "invalid_response")!
			rig.state.ensureHandler = (_record, _res, reply) =>
				reply(200, { result: { session_id: "bad-id" } });
			manager.handleDirectEvent({
				seq: 2,
				kind: "voice_utterance",
				request_id: "33333333-3333-4333-8333-333333333302",
				binding_id: "d4-binding",
				text: "Voice test",
				audio_b64: null,
				sample_rate: null,
				reason: null,
				shortcut: null,
				delivery_count: null,
				timestamp: Date.now() / 1000,
			});
			await waitUntil(
				() => acks.length === 2,
				2_000,
				"D4 invalid_response ack",
			);
			assert.equal(acks[1].accepted, false);
			assert.equal(acks[1].error, null);
			assert.equal(JSON.stringify(acks).includes("invalid_response"), false);
		});
	} finally {
		if (manager) await manager.stop({ force: true });
		await rig?.close();
		cleanup();
	}
});

test("Wave A session.ready mismatch closes WS fail-closed (4409) and scoped qwenVoice.cancelPlayback isolates sessions", async () => {
	const { host, cleanup } = await loadModules();
	let h = null;
	try {
		await withTempDir(async (dir) => {
			h = await startLiveRound2Harness(host, dir, "mismatch-bearer");
			assert.equal(await h.manager.start(), true);

			// 1. Mismatched session_id in session.ready closes the bad live WS (4409) and falls open to Stage A cleanly!
			h.onWsConnection = (conn) => {
				conn.sendJson({
					type: "session.ready",
					session_id: "ffffffffffff",
					live_session_id: "vls_wrong_session",
					sensitivity: "standard",
				});
			};
			const toggleRes = await h.manager.toggleVoice({
				enabled: true,
				bindingId: "mismatch-bind",
			});
			assert.equal(toggleRes.enabled, true);
			await waitUntil(
				() =>
					h.manager.getVoiceLockLiveState().mode === "stage_a_fallback" &&
					h.wsConnections[0]?.closedByClient,
				2_000,
				"session.ready mismatch closes bad WS 4409 and falls open to Stage A",
			);
			assert.equal(h.wsConnections[0].closeCode, 4409);
			assert.deepEqual(h.notices, []);

			// 2. Missing session_id in session.ready ALSO closes bad WS (4409) and falls open cleanly!
			h.onWsConnection = (conn) => {
				conn.sendJson({
					type: "session.ready",
					live_session_id: "vls_missing_session",
					sensitivity: "standard",
				});
			};
			const toggleRes2 = await h.manager.toggleVoice({
				enabled: true,
				bindingId: "missing-bind",
			});
			assert.equal(toggleRes2.enabled, true);
			await waitUntil(
				() =>
					h.manager.getVoiceLockLiveState().mode === "stage_a_fallback" &&
					h.wsConnections[1]?.closedByClient,
				2_000,
				"session.ready missing session_id closes bad WS 4409 and falls open to Stage A",
			);
			assert.equal(h.wsConnections[1].closeCode, 4409);
			assert.deepEqual(h.notices, []);
		});
	} finally {
		if (h) await h.close();
		cleanup();
	}

	// 3. Scoped qwenVoice.cancelPlayback(sessionId) never interrupts another session!
	const cacheBase = join(REPO_ROOT, "node_modules", ".cache");
	mkdirSync(cacheBase, { recursive: true });
	const outDir = mkdtempSync(join(cacheBase, "lo-qwen-scoped-cancel-"));
	try {
		const outFile = join(outDir, "qwen-voice.mjs");
		await esbuild.build({
			entryPoints: [join(REPO_ROOT, "src/main/voice/qwen-voice.ts")],
			outfile: outFile,
			bundle: true,
			format: "esm",
			platform: "node",
			packages: "external",
		});
		const { QwenVoice } = await import(pathToFileURL(outFile).href);
		const gatewaySent = [];
		const pageCloses = [];
		const byokCancelledWith = [];
		const voice = new QwenVoice({
			rig: false,
			toRenderer: () => true,
			gateway: {
				running: true,
				send: (msg) => gatewaySent.push(msg),
				start: async () => ({ webui_url: "http://127.0.0.1:9999/" }),
				stop: async () => {},
			},
			page: {
				open: () => {},
				close: () => pageCloses.push("close"),
				setMuted: () => {},
				setVolume: () => {},
				prepareMicrophone: async () => ({ ok: true }),
			},
			byok: {
				apply: () => {},
				setProvider: () => {},
				speak: () => ({ spoken: true }),
				retry: () => {},
				stop: () => {},
				cancelPlayback: (sid) => byokCancelledWith.push(sid),
			},
		});
		await voice.setEnabled(true);
		voice.observeFrame({
			type: "voice",
			payload: { active: { session_id: "aaaaaaaaaaaa" } },
		});
		gatewaySent.length = 0;
		pageCloses.length = 0;

		// Cancelling an unrelated Computer session ID must NOT send cancel_all or close page!
		voice.cancelPlayback("bbbbbbbbbbbb");
		assert.equal(gatewaySent.length, 0);
		assert.equal(pageCloses.length, 0);
		assert.deepEqual(byokCancelledWith, ["bbbbbbbbbbbb"]);

		// Cancelling null (unbound Pill) is a strict no-op!
		voice.cancelPlayback(null);
		assert.equal(gatewaySent.length, 0);
		assert.equal(pageCloses.length, 0);

		// Cancelling the matching session ID DOES send cancel_all!
		voice.cancelPlayback("aaaaaaaaaaaa");
		assert.deepEqual(gatewaySent, [{ type: "cancel_all" }]);
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
});

test("Wave A Streaming & <300ms local latency: persistent SSE, /warm, warm-lease 0-ensure turn 2, instant first delta, reasoning filter, >240-char limit, 180ms thinking timer, and session_deleted", async () => {
	const { host, cleanup } = await loadModules();
	let backendServer = null;
	let manager = null;
	const openSseResponses = [];
	try {
		await withTempDir(async (dir) => {
			const sid = "f1f2f3f4f501";
			let ensureCount = 0;
			let verifyCount = 0;
			let sseOpenCount = 0;
			let warmCount = 0;
			const messagesReceived = [];
			let activeSseRes = null;

			backendServer = createServer((req, res) => {
				const chunks = [];
				req.on("data", (c) => chunks.push(c));
				req.on("end", () => {
					const raw = Buffer.concat(chunks).toString("utf8");
					if (
						req.method === "POST" &&
						req.url === "/v1/desktop/computer/session"
					) {
						ensureCount += 1;
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								result: {
									session_id: sid,
									binding: "default",
									root_key: TEST_ROOT_KEY,
									revision: TEST_REVISION,
									created: ensureCount === 1,
									replayed: ensureCount > 1,
								},
							}),
						);
						return;
					}
					if (
						req.method === "GET" &&
						req.url === `/v1/desktop/sessions/${sid}`
					) {
						verifyCount += 1;
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								result: {
									payload: {
										history: { entries: [] },
										frontend: { snapshot: { cwd: "~", streaming: false } },
									},
								},
							}),
						);
						return;
					}
					if (
						req.method === "GET" &&
						req.url === `/v1/desktop/sessions/${sid}/events`
					) {
						sseOpenCount += 1;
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
									frontend: { snapshot: { streaming: false } },
								},
							})}\n\n`,
						);
						activeSseRes = res;
						openSseResponses.push(res);
						return;
					}
					if (
						req.method === "POST" &&
						req.url === `/v1/desktop/sessions/${sid}/warm`
					) {
						warmCount += 1;
						res.writeHead(200, { "content-type": "application/json" });
						res.end(JSON.stringify({ result: { state: "warming" } }));
						return;
					}
					if (
						req.method === "POST" &&
						req.url === `/v1/desktop/sessions/${sid}/messages`
					) {
						messagesReceived.push(JSON.parse(raw));
						res.writeHead(200, { "content-type": "application/json" });
						res.end(JSON.stringify({ result: { status: "admitted" } }));
						return;
					}
					res.writeHead(404, { "content-type": "application/json" });
					res.end(JSON.stringify({ detail: "not_found" }));
				});
			});
			await new Promise((ok) => backendServer.listen(0, "127.0.0.1", ok));
			const backendUrl = `http://127.0.0.1:${backendServer.address().port}`;

			const displays = [];
			manager = new host.ComputerHostManager({
				isPackaged: false,
				platform: "linux",
				arch: process.arch,
				appRoot: REPO_ROOT,
				resourcesPath: join(REPO_ROOT, "resources"),
				appVersion: "0.76.14",
				home: dir,
				env: { LOCAL_OPERATOR_CONFIG_DIR: join(dir, "config") },
				getBackendRelay: () => ({ url: backendUrl, token: "stream-tok" }),
				getActiveSessionId: () => null,
				thinkingFallbackDelayMs: 60,
				log: { info: () => {}, warn: () => {}, error: () => {} },
			});
			manager.ownedInstanceId = "test-owned-stream";
			manager.postDirectControl = async (endpoint, params) => {
				if (endpoint === "/hud/display") {
					displays.push({ ...params, at: performance.now() });
				}
				return { ok: true, result: { ok: true, displayed: true } };
			};

			// Turn 1: opens persistent SSE + fires /warm + emits instant first delta + filters reasoning + >240 chars!
			manager.handleDirectEvent({
				seq: 1,
				kind: "direct_submit",
				request_id: "44444444-4444-4444-8444-444444444401",
				binding_id: "stream-b1",
				text: "Explain streaming",
				audio_b64: null,
				sample_rate: null,
				reason: null,
				shortcut: null,
				delivery_count: null,
				timestamp: Date.now() / 1000,
			});
			await waitUntil(
				() =>
					messagesReceived.length === 1 &&
					activeSseRes !== null &&
					warmCount === 1,
				2_000,
				"Turn 1 admitted + persistent SSE + /warm",
			);
			assert.equal(ensureCount, 1);
			assert.equal(verifyCount, 1);
			assert.equal(sseOpenCount, 1);

			// Emit hidden reasoning delta (MUST be filtered out!)
			activeSseRes.write(
				`data: ${JSON.stringify({
					type: "event",
					payload: {
						type: "text_delta",
						block_type: "thinking",
						delta: "INTERNAL_REASONING_DO_NOT_SHOW",
					},
				})}\n\n`,
			);
			activeSseRes.write(
				`data: ${JSON.stringify({
					type: "event",
					payload: {
						type: "thinking_delta",
						delta: "MORE_SECRET_REASONING",
					},
				})}\n\n`,
			);

			// Emit FIRST public text_delta -> MUST reach /hud/display immediately (<25ms, state: streaming, announce: false)!
			const deltaSentAt = performance.now();
			activeSseRes.write(
				`data: ${JSON.stringify({
					type: "event",
					payload: { type: "text_delta", delta: "First live chunk " },
				})}\n\n`,
			);
			await waitUntil(
				() => displays.some((d) => d.text === "First live chunk"),
				1_000,
				"first streaming delta",
			);
			const firstDelta = displays.find((d) => d.text === "First live chunk");
			const deltaLatencyMs = firstDelta.at - deltaSentAt;
			assert.equal(firstDelta.state, "streaming");
			assert.equal(firstDelta.announce, false);
			assert.ok(
				deltaLatencyMs < 50,
				`first text_delta must hit /hud/display immediately (<50ms loopback, 0ms debounce), measured ${deltaLatencyMs.toFixed(2)}ms`,
			);

			// Emit long final answer (>300 chars, proving 240-char silent truncation is removed!)
			const longAnswer = `${"Detailed public explanation ".repeat(14)}complete.`;
			assert.ok(longAnswer.length > 300);
			activeSseRes.write(
				`data: ${JSON.stringify({
					type: "event",
					payload: {
						type: "message_end",
						message: {
							id: "asst-long-1",
							role: "assistant",
							content: [
								{ type: "thinking", text: "HIDDEN_THOUGHT" },
								{ type: "text", text: longAnswer },
							],
							tool_calls: [],
						},
					},
				})}\n\n`,
			);
			await waitUntil(
				() => displays.some((d) => d.announce === true),
				1_000,
				"final announced display",
			);
			const finalDisplay = displays.find((d) => d.announce === true);
			assert.equal(finalDisplay.message_id, firstDelta.message_id);
			assert.equal(finalDisplay.text, longAnswer);
			assert.equal(
				JSON.stringify(displays).includes("INTERNAL_REASONING"),
				false,
			);
			assert.equal(JSON.stringify(displays).includes("HIDDEN_THOUGHT"), false);
			assert.equal(
				displays.some((d) => d.step === "Thinking…"),
				false,
				"thinking timer MUST be cancelled by fast delta",
			);

			// Turn 2 on warm lease: 0 ensure, 0 verify, SAME single persistent SSE, and silent turn triggers Thinking…!
			displays.length = 0;
			manager.handleDirectEvent({
				seq: 2,
				kind: "direct_submit",
				request_id: "44444444-4444-4444-8444-444444444402",
				binding_id: "stream-b1",
				text: "Slow reasoning turn",
				audio_b64: null,
				sample_rate: null,
				reason: null,
				shortcut: null,
				delivery_count: null,
				timestamp: Date.now() / 1000,
			});
			await waitUntil(
				() => messagesReceived.length === 2,
				1_000,
				"Turn 2 admitted on warm lease",
			);
			assert.equal(ensureCount, 1, "warm turn 2 executes 0 ensure calls");
			assert.equal(verifyCount, 1, "warm turn 2 executes 0 verify calls");
			assert.equal(sseOpenCount, 1, "persistent SSE opened once across turns");
			// Wait for quiet step-only Thinking… fallback timer!
			await waitUntil(
				() => displays.some((d) => d.step === "Thinking…"),
				1_000,
				"Thinking fallback fires when silent",
			);
			const thinkingDisp = displays.find((d) => d.step === "Thinking…");
			assert.equal(thinkingDisp.state, "streaming");
			assert.equal(thinkingDisp.announce, false);
			assert.equal(thinkingDisp.text, "");

			// Emit session_deleted SSE frame -> immediately revokes lease!
			activeSseRes.write(
				`data: ${JSON.stringify({
					type: "session_deleted",
					session_id: sid,
				})}\n\n`,
			);
			await waitUntil(
				() => manager.sessionLease === null,
				1_000,
				"session_deleted revokes matching lease",
			);
		});
	} finally {
		for (const r of openSseResponses) {
			try {
				r.end();
			} catch {}
		}
		if (manager) await manager.stop({ force: true });
		await closeServer(backendServer);
		cleanup();
	}
});

test("Wave A Steering, Worker Steer, Barge-In Preservation, Passive Cancel, Mute/Unmute, and IPC Ensure Gate", async () => {
	const { host, cleanup } = await loadModules();
	let h = null;
	let backendServer = null;
	let manager = null;
	const openSse = [];
	try {
		await withTempDir(async (dir) => {
			const sid = "e5f6a7b8c901";
			const messages = [];
			const workerSteers = [];
			const interrupts = [];
			const utterances = [];
			let flip409Once = true;
			let activeSseRes = null;

			backendServer = createServer((req, res) => {
				const chunks = [];
				req.on("data", (c) => chunks.push(c));
				req.on("end", () => {
					const raw = Buffer.concat(chunks).toString("utf8");
					if (replyComputerSessionEnsure(req, res, sid)) return;
					if (
						req.method === "GET" &&
						req.url === `/v1/desktop/sessions/${sid}`
					) {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								result: {
									payload: {
										history: { entries: [] },
										frontend: { snapshot: { cwd: "~", streaming: false } },
									},
								},
							}),
						);
						return;
					}
					if (
						req.method === "GET" &&
						req.url === `/v1/desktop/sessions/${sid}/events`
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
									frontend: { snapshot: { streaming: true } },
								},
							})}\n\n`,
						);
						res.write(
							`data: ${JSON.stringify({
								type: "event",
								payload: {
									type: "computer_worker_started",
									worker_id: "cw_active_1",
								},
							})}\n\n`,
						);
						activeSseRes = res;
						openSse.push(res);
						return;
					}
					if (
						req.method === "POST" &&
						req.url === `/v1/desktop/sessions/${sid}/warm`
					) {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(JSON.stringify({ result: { state: "warming" } }));
						return;
					}
					if (
						req.method === "POST" &&
						req.url === `/v1/desktop/sessions/${sid}/messages`
					) {
						const parsed = JSON.parse(raw);
						messages.push(parsed);
						if (flip409Once && parsed.mode === "steer") {
							flip409Once = false;
							res.writeHead(409, { "content-type": "application/json" });
							res.end(
								JSON.stringify({
									detail: {
										code: "not_streaming",
										message: "Turn finished just before steer",
									},
								}),
							);
							return;
						}
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								result: { status: "admitted", reply: "Steered!" },
							}),
						);
						return;
					}
					if (
						req.method === "POST" &&
						req.url === "/v1/desktop/computer/workers/cw_active_1/steer"
					) {
						workerSteers.push(JSON.parse(raw));
						res.writeHead(200, { "content-type": "application/json" });
						res.end(JSON.stringify({ result: { steered: true } }));
						return;
					}
					if (
						req.method === "POST" &&
						req.url === `/v1/desktop/sessions/${sid}/interrupt`
					) {
						interrupts.push(raw);
						res.writeHead(200, { "content-type": "application/json" });
						res.end(JSON.stringify({ result: { status: "interrupted" } }));
						return;
					}
					if (
						req.method === "POST" &&
						req.url === "/v1/desktop/voice/utterance"
					) {
						utterances.push(raw);
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								result: {
									text: "ipc spoken",
									admission: { status: "admitted" },
								},
							}),
						);
						return;
					}
					res.writeHead(404, { "content-type": "application/json" });
					res.end(JSON.stringify({ detail: "not_found" }));
				});
			});
			await new Promise((ok) => backendServer.listen(0, "127.0.0.1", ok));
			const backendUrl = `http://127.0.0.1:${backendServer.address().port}`;

			const cancelledPlayback = [];
			manager = new host.ComputerHostManager({
				isPackaged: false,
				platform: "linux",
				arch: process.arch,
				appRoot: REPO_ROOT,
				resourcesPath: join(REPO_ROOT, "resources"),
				appVersion: "0.76.14",
				home: dir,
				env: { LOCAL_OPERATOR_CONFIG_DIR: join(dir, "config") },
				getBackendRelay: () => ({ url: backendUrl, token: "steer-tok" }),
				getActiveSessionId: () => null,
				onCancelPlayback: (s) => cancelledPlayback.push(s),
				log: { info: () => {}, warn: () => {}, error: () => {} },
			});
			manager.ownedInstanceId = "test-owned-steer";
			manager.postDirectControl = async () => ({
				ok: true,
				result: { ok: true, displayed: true },
			});

			// Bind once to open persistent SSE (which reports streaming=true & activeWorkerId=cw_active_1)
			await manager.bindSessionOnce("steer-bind", undefined, true);
			await waitUntil(
				() =>
					manager.sessionStream.isStreaming &&
					manager.sessionStream.activeWorkerId === "cw_active_1",
				2_000,
				"SSE streaming + active worker tracked",
			);

			// 1. Typed submit while streaming sends mode="steer", flips to "prompt" on 409, AND steers active worker!
			manager.handleDirectEvent({
				seq: 1,
				kind: "direct_submit",
				request_id: "55555555-5555-4555-8555-555555555501",
				binding_id: "steer-bind",
				text: "Make it dark blue instead",
				audio_b64: null,
				sample_rate: null,
				reason: null,
				shortcut: null,
				delivery_count: null,
				timestamp: Date.now() / 1000,
			});
			await waitUntil(
				() => messages.length === 2 && workerSteers.length === 1,
				2_000,
				"steer + 409 mode flip + backup worker steer",
			);
			assert.equal(messages[0].mode, "steer");
			assert.equal(messages[1].mode, "prompt");
			assert.deepEqual(workerSteers[0], {
				command: "instruct",
				instruction: "Make it dark blue instead",
				steer_id: "55555555-5555-4555-8555-555555555501",
			});
			assert.equal(
				workerSteers[0].steer_id,
				messages[0].request_id,
				"backup worker steer must share request_id as steer_id so Core deduplicates cleanly",
			);

			// 2. barge_in cuts scoped TTS without calling POST /interrupt!
			manager.handleDirectEvent({
				seq: 2,
				kind: "direct_cancel",
				request_id: "55555555-5555-4555-8555-555555555502",
				binding_id: "steer-bind",
				text: null,
				audio_b64: null,
				sample_rate: null,
				reason: "barge_in",
				shortcut: null,
				delivery_count: null,
				timestamp: Date.now() / 1000,
			});
			// 3. Passive hud_hidden with no active task MUST NOT call POST /interrupt!
			manager.handleDirectEvent({
				seq: 3,
				kind: "direct_cancel",
				request_id: "55555555-5555-4555-8555-555555555503",
				binding_id: "steer-bind",
				text: null,
				audio_b64: null,
				sample_rate: null,
				reason: "hud_hidden",
				shortcut: null,
				delivery_count: null,
				timestamp: Date.now() / 1000,
			});
			await new Promise((r) => setTimeout(r, 50));
			assert.deepEqual(cancelledPlayback, [sid, sid]);
			assert.equal(
				interrupts.length,
				0,
				"barge_in and passive hud_hidden MUST NEVER call POST /interrupt",
			);

			// 4. Renderer IPC relayVoiceUtteranceForIpc enforces dedicated session ensure (no bypass with forged sessionId)!
			const ipcRes = await manager.relayVoiceUtteranceForIpc({
				sessionId: "forged-session-id",
				requestId: "55555555-5555-4555-8555-555555555504",
				text: "ipc spoken",
			});
			assert.equal(ipcRes.ok, true);
			assert.equal(utterances.length, 1);
			assert.match(
				utterances[0],
				new RegExp(`name="session_id"[\\s\\S]*${sid}`),
			);
			assert.equal(utterances[0].includes("forged-session-id"), false);

			// 5. One-click mute stops capture/WS while keeping persistent SSE & warm lease; unmute reopens WS with 0 ensure calls!
			h = await startLiveRound2Harness(host, dir, "mute-unmute-bearer");
			const sseHolders = [];
			h.holdAnswer = (res) => {
				res.write(
					`data: ${JSON.stringify({
						type: "snapshot",
						payload: {
							history: { entries: [] },
							frontend: { snapshot: { streaming: false } },
						},
					})}\n\n`,
				);
				sseHolders.push(res);
			};
			try {
				assert.equal(await h.manager.start(), true);
				const conn1 = await h.startLive("mute-bind");
				await waitUntil(
					() => sseHolders.length >= 1,
					2_000,
					"persistent SSE open before mute",
				);
				const ensureBeforeMute = h.ensureCalls.length;
				const leaseBeforeMute = h.manager.sessionLease;

				const muted = await h.manager.muteVoice("mute-bind");
				assert.equal(muted.muted, true);
				await waitUntil(
					() => conn1.closedByClient,
					2_000,
					"mute closes live WS",
				);
				assert.equal(h.manager.getVoiceLockLiveState().muted, true);
				assert.equal(
					h.voiceSlotCalls.some(
						(c) =>
							c.body.op === "disable" &&
							c.body.session_id === leaseBeforeMute.sessionId,
					),
					true,
					"mute disables desktop voice slot for owned session_id",
				);
				assert.equal(
					h.manager.sessionLease,
					leaseBeforeMute,
					"mute MUST preserve warm dedicated session lease",
				);
				assert.equal(
					h.manager.sessionStream.isConnectedForLease(leaseBeforeMute),
					true,
					"mute MUST keep persistent SSE connected",
				);

				// Unmute -> warm-lease fast path re-enables voice slot & reopens live WS with ZERO ensure calls!
				const enablesBeforeUnmute = h.voiceSlotCalls.filter(
					(c) => c.body.op === "enable",
				).length;
				const unmuted = await h.manager.unmuteVoice("mute-bind");
				assert.equal(unmuted.enabled, true);
				assert.equal(h.manager.getVoiceLockLiveState().muted, false);
				assert.equal(h.wsConnections.length, 2);
				assert.equal(
					h.ensureCalls.length,
					ensureBeforeMute,
					"unmute on warm lease MUST execute 0 ensure calls",
				);
				assert.equal(
					h.voiceSlotCalls.filter((c) => c.body.op === "enable").length,
					enablesBeforeUnmute + 1,
					"warm unmute MUST re-enable desktop voice slot before opening live WS",
				);
			} finally {
				for (const r of sseHolders) {
					try {
						r.end();
					} catch {}
				}
				await h.close();
			}
			void activeSseRes;
		});
	} finally {
		for (const r of openSse) {
			try {
				r.end();
			} catch {}
		}
		if (manager) await manager.stop({ force: true });
		await closeServer(backendServer);
		cleanup();
	}
});

test("Wave A Voice Slot Activation: POST /v1/desktop/voice enable with pinned/rotated relay precedes WS, disable on Stop/off, 404/409 truthful recovery", async () => {
	const { host, cleanup } = await loadModules();
	let h = null;
	let rotatedServer = null;
	let rotatedComp = null;
	let rotatedManager = null;
	let closeRotatedWs = null;
	try {
		await withTempDir(async (dir) => {
			// 1. Exact ordering: ensure -> voice_slot_enable -> ws -> capture, and disable on toggleVoice(false)!
			h = await startLiveRound2Harness(host, dir, "slot-order-bearer");
			try {
				assert.equal(await h.manager.start(), true);
				await waitUntil(
					() => h.ensureCalls.length >= 1,
					2_000,
					"startup fallback ensure settled before slot ordering test",
				);
				h.order.length = 0;
				h.voiceSlotCalls.length = 0;
				const conn = await h.startLive("slot-bind");
				const sid = conn.url.searchParams.get("session_id");
				const ensureIdx = h.order.indexOf("ensure");
				const slotEnableIdx = h.order.indexOf("voice_slot_enable");
				const wsIdx = h.order.indexOf("ws");
				const captureIdx = h.order.indexOf("capture");
				assert.ok(
					ensureIdx >= 0 &&
						slotEnableIdx > ensureIdx &&
						wsIdx > slotEnableIdx &&
						captureIdx > slotEnableIdx,
					`Expected ensure < voice_slot_enable < ws & capture, got: ${JSON.stringify(h.order)}`,
				);
				assert.deepEqual(h.voiceSlotCalls[0].body, {
					op: "enable",
					session_id: sid,
				});

				// Full disable sends POST /v1/desktop/voice { op: "disable", session_id }!
				await h.manager.toggleVoice({ enabled: false, bindingId: "slot-bind" });
				assert.equal(
					h.voiceSlotCalls.some(
						(c) => c.body.op === "disable" && c.body.session_id === sid,
					),
					true,
					"full toggleVoice(false) MUST call POST /v1/desktop/voice { op: disable }",
				);

				// 409 voice_store_busy retries cleanly with bounded backoff and succeeds on attempt 2!
				let busyAttempts = 0;
				h.voiceSlotHandler = (parsed, _req, res) => {
					if (parsed.op === "enable" && busyAttempts === 0) {
						busyAttempts += 1;
						res.writeHead(409, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								detail: {
									code: "voice_store_busy",
									message: "busy",
								},
							}),
						);
						return;
					}
					res.writeHead(200, { "content-type": "application/json" });
					res.end(
						JSON.stringify({
							result: {
								active:
									parsed.op === "enable"
										? { session_id: parsed.session_id, enabled_at: Date.now() }
										: null,
								replaced: null,
							},
						}),
					);
				};
				h.manager.sessionRetryDelaysMs = [10, 20];
				const recovered = await h.manager.toggleVoice({
					enabled: true,
					bindingId: "slot-busy-bind",
				});
				assert.equal(recovered.enabled, true);
				assert.equal(busyAttempts, 1);

				// 404 unknown_session revokes stale lease and posts truthful ended cue (never opens WS)!
				const wsCountBefore404 = h.wsConnections.length;
				h.cueCalls.length = 0;
				h.voiceSlotHandler = (parsed, _req, res) => {
					if (parsed.op === "enable") {
						res.writeHead(404, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								detail: {
									code: "unknown_session",
									message: "gone",
								},
							}),
						);
						return;
					}
					res.writeHead(200, { "content-type": "application/json" });
					res.end(JSON.stringify({ result: { active: null, replaced: null } }));
				};
				const failed404 = await h.manager.toggleVoice({
					enabled: true,
					bindingId: "slot-404-bind",
				});
				assert.equal(failed404.enabled, false);
				assert.equal(h.wsConnections.length, wsCountBefore404);
				assert.equal(
					h.manager.sessionLease,
					null,
					"404 unknown_session on POST /v1/desktop/voice MUST revoke stale lease",
				);
				await waitUntil(
					() => h.cueCalls.some((c) => c.cue === "ended"),
					2_000,
					"truthful ended cue after 404 voice slot refusal",
				);
				assert.equal(h.cueCalls.at(-1).code, "startup_failed");
				h.voiceSlotHandler = null;
			} finally {
				await h.close();
				h = null;
			}

			// 2. Rotated relay token during ensure flows identically into POST /v1/desktop/voice { op: enable } AND WS!
			const sid = "ab12cd34ef56";
			let currentTok = "tok-slot-old";
			let ensure401 = true;
			const eventsLog = [];
			const wsConns = [];

			const runDir = join(dir, "rot-config", "run", "computer-use");
			mkdirSync(runDir, { recursive: true });
			rotatedComp = createServer((req, res) => {
				const chunks = [];
				req.on("data", (c) => chunks.push(c));
				req.on("end", () => {
					const env = JSON.parse(
						Buffer.concat(chunks).toString("utf8") || "{}",
					);
					if (req.url === "/voice/stream") {
						res.writeHead(200, { "content-type": "application/octet-stream" });
						res.flushHeaders();
						return;
					}
					res.writeHead(200, { "content-type": "application/json" });
					res.end(
						JSON.stringify({
							proto: 1,
							instance_id: "inst-rot-slot",
							request_id: env.request_id || "r",
							ok: true,
							result: {
								platform: "darwin",
								arch: "arm64",
								app_version: "0.79.0",
								capabilities: ["voice_stream", "voice_host_routing"],
								permissions: {
									accessibility: "granted",
									screen_recording: "granted",
									microphone: "granted",
									input: "granted",
								},
								frontmost_app_id: null,
								displays: [],
								active_lease: null,
								listening: true,
								capture_tier: 0,
							},
						}),
					);
				});
			});
			await new Promise((ok) => rotatedComp.listen(0, "127.0.0.1", ok));
			writeFileSync(
				join(runDir, "host.json"),
				JSON.stringify({
					host: "computer",
					proto: 1,
					pid: process.pid,
					port: rotatedComp.address().port,
					instance_id: "inst-rot-slot",
					session_key: "f".repeat(64),
					bundle_id: "com.local-operator.computer",
					heartbeat_at: Date.now() / 1000,
					app_version: "0.79.0",
					capabilities: ["voice_stream", "voice_host_routing"],
				}),
			);

			rotatedServer = createServer((req, res) => {
				const chunks = [];
				req.on("data", (c) => chunks.push(c));
				req.on("end", () => {
					const raw = Buffer.concat(chunks).toString("utf8");
					const auth = req.headers.authorization || "";
					if (
						req.method === "POST" &&
						req.url === "/v1/desktop/computer/session"
					) {
						eventsLog.push({ step: "ensure", auth });
						if (ensure401 && auth === "Bearer tok-slot-old") {
							ensure401 = false;
							currentTok = "tok-slot-rotated";
							res.writeHead(401, { "content-type": "application/json" });
							res.end(
								JSON.stringify({
									detail: { code: "auth_expired", message: "expired" },
								}),
							);
							return;
						}
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								result: {
									session_id: sid,
									binding: "default",
									root_key: TEST_ROOT_KEY,
									revision: TEST_REVISION,
									created: true,
									replayed: false,
								},
							}),
						);
						return;
					}
					if (
						req.method === "GET" &&
						req.url === `/v1/desktop/sessions/${sid}`
					) {
						eventsLog.push({ step: "verify", auth });
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								result: {
									payload: {
										history: { entries: [] },
										frontend: { snapshot: { cwd: "~", streaming: false } },
									},
								},
							}),
						);
						return;
					}
					if (req.method === "GET" && req.url === "/v1/desktop/voice") {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								result: {
									active: null,
									voice_lock_live_supported: true,
								},
							}),
						);
						return;
					}
					if (req.method === "POST" && req.url === "/v1/desktop/voice") {
						const parsed = JSON.parse(raw || "{}");
						eventsLog.push({
							step: `voice_${parsed.op}`,
							auth,
							session_id: parsed.session_id,
						});
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								result: {
									active:
										parsed.op === "enable"
											? {
													session_id: parsed.session_id,
													enabled_at: Date.now(),
												}
											: null,
									replaced: null,
								},
							}),
						);
						return;
					}
					if (req.url === `/v1/desktop/sessions/${sid}/events`) {
						res.writeHead(200, { "content-type": "text/event-stream" });
						res.write(
							`data: ${JSON.stringify({
								type: "snapshot",
								payload: {
									history: { entries: [] },
									frontend: { snapshot: { streaming: false } },
								},
							})}\n\n`,
						);
						return;
					}
					res.writeHead(200, { "content-type": "application/json" });
					res.end(JSON.stringify({ result: {} }));
				});
			});
			closeRotatedWs = attachFakeVoiceLiveWsServer(
				rotatedServer,
				"Bearer tok-slot-rotated",
				(conn) => {
					eventsLog.push({
						step: "ws",
						session_id: conn.url.searchParams.get("session_id"),
					});
					wsConns.push(conn);
					conn.sendJson({
						type: "session.ready",
						session_id: sid,
						live_session_id: "vls_rot_1",
						sensitivity: "standard",
					});
				},
			);
			await new Promise((ok) => rotatedServer.listen(0, "127.0.0.1", ok));
			const rotatedBackendUrl = `http://127.0.0.1:${rotatedServer.address().port}`;

			rotatedManager = new host.ComputerHostManager({
				isPackaged: false,
				platform: "darwin",
				arch: "arm64",
				appRoot: REPO_ROOT,
				resourcesPath: join(REPO_ROOT, "resources"),
				appVersion: "0.79.0",
				home: dir,
				env: { LOCAL_OPERATOR_CONFIG_DIR: join(dir, "rot-config") },
				getBackendRelay: () => ({
					url: rotatedBackendUrl,
					token: currentTok,
				}),
				sessionRetryDelaysMs: [10, 20],
				log: { info: () => {}, warn: () => {}, error: () => {} },
			});
			rotatedManager.ownedInstanceId = "inst-rot-slot";
			rotatedManager.lastStatus = {
				...rotatedManager.getStatusSnapshot(),
				running: true,
				ready: true,
				instanceId: "inst-rot-slot",
				capabilities: ["voice_stream", "voice_host_routing"],
			};

			const enabled = await rotatedManager.toggleVoice({
				enabled: true,
				bindingId: "rot-bind",
			});
			assert.equal(enabled.enabled, true);
			assert.equal(enabled.sessionId, sid);

			const slotEnableEv = eventsLog.find((e) => e.step === "voice_enable");
			const wsEv = eventsLog.find((e) => e.step === "ws");
			assert.ok(slotEnableEv, "POST /v1/desktop/voice enable must be called");
			assert.equal(
				slotEnableEv.auth,
				"Bearer tok-slot-rotated",
				"POST /v1/desktop/voice enable MUST use the pinned rotated relay token",
			);
			assert.equal(slotEnableEv.session_id, sid);
			assert.ok(
				wsEv,
				"WS /v1/desktop/voice/live must connect after slot enable",
			);
			assert.equal(wsEv.session_id, sid);
			assert.ok(
				eventsLog.indexOf(slotEnableEv) < eventsLog.indexOf(wsEv),
				`voice_enable must precede ws: ${JSON.stringify(eventsLog)}`,
			);
		});
	} finally {
		if (rotatedManager) await rotatedManager.stop({ force: true });
		closeRotatedWs?.();
		await closeServer(rotatedServer);
		await closeServer(rotatedComp);
		if (h) await h.close();
		cleanup();
	}
});

test("Wave E-1: eager POST /resident on start(), 30s health-timer renewal (2nd tick) + token rotation, DELETE /resident on stop(), and 409 fail-closed", async () => {
	const { host, cleanup } = await loadModules();
	let backendServer = null;
	let manager = null;
	const openSse = [];
	try {
		await withTempDir(async (dir) => {
			const configDir = join(dir, "config");
			mkdirSync(configDir, { recursive: true });
			const sid = "e1e2e3e4e501";
			let currentToken = "resident-tok-1";
			let residentPostCount = 0;
			let residentDeleteCount = 0;
			let ensureCalls = 0;
			let sseConnectCount = 0;
			const sseTokens = [];
			const residentPostBodies = [];
			const residentDeleteUrls = [];
			const lifecycleOrder = [];
			let force409Code = null;

			backendServer = createServer((req, res) => {
				if (req.url === `/v1/desktop/sessions/${sid}/events`) {
					sseConnectCount += 1;
					sseTokens.push(req.headers.authorization || "");
					lifecycleOrder.push(`sse_open:${req.headers.authorization || ""}`);
					res.writeHead(200, { "content-type": "text/event-stream" });
					res.write(
						`data: ${JSON.stringify({
							type: "snapshot",
							payload: {
								history: { entries: [] },
								frontend: { snapshot: { streaming: false } },
							},
						})}\n\n`,
					);
					openSse.push(res);
					req.on("close", () => {
						lifecycleOrder.push("sse_closed");
					});
					return;
				}
				const chunks = [];
				req.on("data", (chunk) => chunks.push(chunk));
				req.on("end", () => {
					const raw = Buffer.concat(chunks).toString("utf8");
					if (
						req.method === "POST" &&
						req.url === "/v1/desktop/computer/session/resident"
					) {
						residentPostCount += 1;
						residentPostBodies.push(JSON.parse(raw || "{}"));
						lifecycleOrder.push(`resident_post:${residentPostCount}`);
						if (force409Code) {
							res.writeHead(409, { "content-type": "application/json" });
							res.end(
								JSON.stringify({
									detail: {
										code: force409Code,
										message: `fail-closed ${force409Code}`,
									},
								}),
							);
							return;
						}
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								result: {
									session_id: sid,
									binding: "default",
									root_key: TEST_ROOT_KEY,
									revision: TEST_REVISION,
									created: residentPostCount === 1,
									replayed: false,
									resident: true,
									warm_state: "warm",
									lease_ttl_s: 90,
									lease_expires_at_ms: Date.now() + 90_000,
								},
							}),
						);
						return;
					}
					if (
						req.method === "DELETE" &&
						req.url?.startsWith("/v1/desktop/computer/session/resident")
					) {
						residentDeleteCount += 1;
						residentDeleteUrls.push(req.url);
						lifecycleOrder.push("resident_delete");
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								result: { released: true, session_id: sid },
							}),
						);
						return;
					}
					if (
						req.method === "POST" &&
						req.url === "/v1/desktop/computer/session"
					) {
						ensureCalls += 1;
						replyComputerSessionEnsure(req, res, sid);
						return;
					}
					if (
						req.method === "GET" &&
						req.url === `/v1/desktop/sessions/${sid}`
					) {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								result: {
									history: { entries: [] },
									frontend: { snapshot: { cwd: "~", streaming: false } },
								},
							}),
						);
						return;
					}
					res.writeHead(200, { "content-type": "application/json" });
					res.end(JSON.stringify({ result: { ok: true } }));
				});
			});
			await new Promise((ok) => backendServer.listen(0, "127.0.0.1", ok));
			const backendUrl = `http://127.0.0.1:${backendServer.address().port}`;

			const fakeCompPath = join(dir, "fake-resident-comp.mjs");
			writeFileSync(
				fakeCompPath,
				`#!${process.execPath}
import { createServer } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const runDir = join(process.env.LOCAL_OPERATOR_CONFIG_DIR, "run", "computer-use");
mkdirSync(runDir, { recursive: true });
const instanceId = "inst-resident-1";
const sessionKey = "${"e".repeat(64)}";
const server = createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, proto: 1, instance_id: instanceId, ready: true }));
      return;
    }
    const env = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
    res.writeHead(200, { "content-type": "application/json" });
    if (req.url === "/status") {
      res.end(JSON.stringify({ proto: 1, instance_id: instanceId, request_id: env.request_id || "r", ok: true, result: { ready: true, listening: false, capture_tier: 0, capabilities: ["hud", "voice"] } }));
      return;
    }
    res.end(JSON.stringify({ proto: 1, instance_id: instanceId, request_id: env.request_id || "r", ok: true, result: { events: [], ok: true } }));
  });
});
server.listen(0, "127.0.0.1", () => {
  writeFileSync(join(runDir, "host.json"), JSON.stringify({
    host: "computer", proto: 1, instance_id: instanceId, pid: process.pid,
    port: server.address().port, session_key: sessionKey,
    platform: process.platform, arch: process.arch, app_version: "0.79.0",
    bundle_id: "com.local-operator.computer", started_at: Date.now() / 1000,
    heartbeat_at: Date.now() / 1000, capabilities: ["hud", "voice"],
  }));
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
				appVersion: "0.79.0",
				home: dir,
				env: {
					LOCAL_OPERATOR_CONFIG_DIR: configDir,
					LOCAL_OPERATOR_COMPUTER_BIN: fakeCompPath,
				},
				getBackendRelay: () => ({ url: backendUrl, token: currentToken }),
				healthMonitorIntervalMs: 35,
				log: { info: () => {}, warn: () => {}, error: () => {} },
			});

			assert.equal(await manager.start(), true);
			await waitUntil(
				() =>
					residentPostCount >= 1 &&
					manager.sessionLease?.resident === true &&
					manager.sessionStream.isConnectedForLease(manager.sessionLease),
				2_000,
				"eager POST /resident attached lease + persistent SSE before first hotkey",
			);
			assert.deepEqual(residentPostBodies[0], {
				binding: "default",
				cwd: "~",
				lease_ttl_s: 90,
			});
			assert.equal(manager.sessionLease?.sessionId, sid);
			assert.equal(manager.sessionLease?.leaseTtlS, 90);
			assert.equal(manager.sessionLease?.warmState, "warm");
			assert.ok(
				typeof manager.sessionLease?.leaseExpiresAtMs === "number" &&
					manager.sessionLease.leaseExpiresAtMs > Date.now(),
			);

			// First hotkey press hits warm-lease fast path with ZERO extra /session or /resident HTTP calls!
			const postsBeforeHotkey = residentPostCount;
			const bound = await manager.bindSessionOnce(
				"hotkey-pill",
				undefined,
				true,
			);
			assert.equal(bound?.sessionId, sid);
			assert.equal(ensureCalls, 0, "0 fallback /session calls when resident");
			assert.equal(
				residentPostCount,
				postsBeforeHotkey,
				"0 redundant /resident calls on warm-lease hotkey bind",
			);

			// Rotate relay token and wait for 2nd health monitor tick (30s renewal cadence -> 2*35ms)
			// to renew POST /resident and re-attach persistent SSE with the rotated token!
			currentToken = "resident-tok-2";
			await waitUntil(
				() =>
					residentPostCount >= 2 && sseTokens.includes("Bearer resident-tok-2"),
				2_000,
				"2nd health tick renews POST /resident and re-attaches SSE on token rotation",
			);
			assert.ok(sseConnectCount >= 2);

			// Stop fires DELETE /resident?binding=default BEFORE detaching SSE & resetting lease!
			await manager.stop({ force: true });
			assert.equal(residentDeleteCount, 1);
			assert.equal(
				residentDeleteUrls[0],
				"/v1/desktop/computer/session/resident?binding=default",
			);
			assert.equal(manager.sessionLease, null);
			const deleteIdx = lifecycleOrder.indexOf("resident_delete");
			assert.ok(deleteIdx >= 0, "resident_delete recorded");
			const lastSseCloseIdx = lifecycleOrder.lastIndexOf("sse_closed");
			if (lastSseCloseIdx >= 0) {
				assert.ok(
					deleteIdx < lastSseCloseIdx,
					`DELETE /resident must precede SSE detach: ${JSON.stringify(lifecycleOrder)}`,
				);
			}

			// Fail-closed HTTP 409 (`computer_session_receipt_unsafe` & `computer_session_owner_unknown`):
			// non-retryable, never falls back to /session!
			for (const code of [
				"computer_session_receipt_unsafe",
				"computer_session_owner_unknown",
			]) {
				force409Code = code;
				const postsBefore409 = residentPostCount;
				await assert.rejects(
					() => manager.ensureResidentSession(),
					(err) =>
						err instanceof host.ComputerSessionRelayError &&
						err.status === 409 &&
						err.code === code,
				);
				assert.equal(
					residentPostCount,
					postsBefore409 + 1,
					`409 ${code} MUST NOT retry`,
				);
				assert.equal(
					ensureCalls,
					0,
					`409 ${code} MUST NOT fall back to /session`,
				);
			}
			manager = null;
		});
	} finally {
		for (const r of openSse) {
			try {
				r.end();
			} catch {}
		}
		if (manager) await manager.stop({ force: true });
		await closeServer(backendServer);
		cleanup();
	}
});

test("Wave E-2: graceful 404/405 fallback on /resident for older Core daemons with URL/generation caching and upgrade re-probe", async () => {
	const { host, cleanup } = await loadModules();
	let oldServer = null;
	let newServer = null;
	let manager = null;
	const openSse = [];
	try {
		await withTempDir(async (dir) => {
			const sidOld = "a40440440401";
			const sidNew = "a20020020002";
			let oldResidentHits = 0;
			let oldEnsureHits = 0;
			let oldDeleteHits = 0;
			let oldStatus = 404;
			const warnLogs = [];

			oldServer = createServer((req, res) => {
				const chunks = [];
				req.on("data", (c) => chunks.push(c));
				req.on("end", () => {
					const raw = Buffer.concat(chunks).toString("utf8");
					if (req.url?.startsWith("/v1/desktop/computer/session/resident")) {
						if (req.method === "DELETE") oldDeleteHits += 1;
						else oldResidentHits += 1;
						res.writeHead(oldStatus, { "content-type": "application/json" });
						res.end(JSON.stringify({ detail: "Not Found" }));
						return;
					}
					if (
						req.method === "POST" &&
						req.url === "/v1/desktop/computer/session"
					) {
						oldEnsureHits += 1;
						assert.equal(JSON.parse(raw).create, false);
						replyComputerSessionEnsure(req, res, sidOld, false);
						return;
					}
					if (
						req.method === "GET" &&
						req.url === `/v1/desktop/sessions/${sidOld}`
					) {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(JSON.stringify({ result: { messages: [] } }));
						return;
					}
					res.writeHead(404, { "content-type": "application/json" });
					res.end(JSON.stringify({ detail: "not_found" }));
				});
			});
			await new Promise((ok) => oldServer.listen(0, "127.0.0.1", ok));
			const oldUrl = `http://127.0.0.1:${oldServer.address().port}`;

			let newResidentHits = 0;
			newServer = createServer((req, res) => {
				if (req.url === `/v1/desktop/sessions/${sidNew}/events`) {
					res.writeHead(200, { "content-type": "text/event-stream" });
					res.write(
						`data: ${JSON.stringify({
							type: "snapshot",
							payload: { frontend: { snapshot: { streaming: false } } },
						})}\n\n`,
					);
					openSse.push(res);
					return;
				}
				const chunks = [];
				req.on("data", (c) => chunks.push(c));
				req.on("end", () => {
					if (
						req.method === "POST" &&
						req.url === "/v1/desktop/computer/session/resident"
					) {
						newResidentHits += 1;
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								result: {
									session_id: sidNew,
									binding: "default",
									root_key: "c".repeat(64),
									revision: "3".repeat(32),
									created: true,
									replayed: false,
									resident: true,
									lease_ttl_s: 90,
									lease_expires_at_ms: Date.now() + 90_000,
								},
							}),
						);
						return;
					}
					if (
						req.method === "GET" &&
						req.url === `/v1/desktop/sessions/${sidNew}`
					) {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(JSON.stringify({ result: { messages: [] } }));
						return;
					}
					res.writeHead(200, { "content-type": "application/json" });
					res.end(JSON.stringify({ result: { released: true } }));
				});
			});
			await new Promise((ok) => newServer.listen(0, "127.0.0.1", ok));
			const newUrl = `http://127.0.0.1:${newServer.address().port}`;

			let activeUrl = oldUrl;
			let activeToken = "old-daemon-tok";
			manager = new host.ComputerHostManager({
				isPackaged: false,
				platform: "darwin",
				arch: "arm64",
				appRoot: REPO_ROOT,
				resourcesPath: join(REPO_ROOT, "resources"),
				appVersion: "0.79.0",
				home: dir,
				env: { LOCAL_OPERATOR_CONFIG_DIR: join(dir, "cfg") },
				getBackendRelay: () => ({ url: activeUrl, token: activeToken }),
				log: {
					info: () => {},
					warn: (m) => warnLogs.push(m),
					error: () => {},
				},
			});
			manager.ownedInstanceId = "inst-404-compat";

			// 1. 404 falls back cleanly to bindSessionOnce("desktop-ui", undefined, false) with 0 warn spam!
			const bound = await manager.ensureResidentSession();
			assert.equal(bound?.sessionId, sidOld);
			assert.equal(oldResidentHits, 1);
			assert.equal(oldEnsureHits, 1);
			assert.equal(warnLogs.length, 0, "404 fallback must not spam warnings");

			// 2. Subsequent ensure/renew/release on same URL+token hit cache (0 additional 404 probes).
			await manager.ensureResidentSession();
			await manager.renewResidentSession();
			await manager.releaseResidentSession();
			assert.equal(
				oldResidentHits,
				1,
				"cached 404 must prevent repeated /resident probing",
			);
			assert.equal(
				oldDeleteHits,
				0,
				"cached 404 skips redundant DELETE /resident on unsupported daemon",
			);

			// 3. Also verify HTTP 405 Method Not Allowed on token rotation caches cleanly too.
			oldStatus = 405;
			activeToken = "old-daemon-tok-405";
			const bound405 = await manager.ensureResidentSession();
			assert.equal(bound405?.sessionId, sidOld);
			assert.equal(oldResidentHits, 2);
			await manager.renewResidentSession();
			assert.equal(oldResidentHits, 2, "405 cached cleanly too");

			// 4. Switching relay URL (or upgraded daemon onBackendConnected) resets cache and attaches resident!
			activeUrl = newUrl;
			activeToken = "new-daemon-tok";
			manager.onBackendConnected();
			await waitUntil(
				() =>
					newResidentHits >= 1 &&
					manager.sessionLease?.sessionId === sidNew &&
					manager.sessionLease?.resident === true &&
					manager.sessionStream.isConnectedForLease(manager.sessionLease),
				2_000,
				"upgraded daemon URL clears 404 cache and attaches resident SSE",
			);

			// 5. Phase 17B: onBackendStopping() closes resident SSE immediately ahead of
			//    backend SIGTERM, and onBackendConnected() re-attaches cleanly afterward.
			const sseCountBeforeStop = openSse.length;
			assert.ok(sseCountBeforeStop >= 1);
			const activeStreamRes = openSse.at(-1);
			let sseClosedOnServer = false;
			activeStreamRes.once("close", () => {
				sseClosedOnServer = true;
			});
			manager.onBackendStopping();
			assert.equal(manager.sessionStream.isConnected, false);
			assert.equal(manager.sessionLease, null);
			await waitUntil(
				() => sseClosedOnServer,
				2_000,
				"onBackendStopping() must close open resident SSE socket on server",
			);
			const hitsBeforeReconnect = newResidentHits;
			manager.onBackendConnected();
			await waitUntil(
				() =>
					newResidentHits > hitsBeforeReconnect &&
					manager.sessionLease?.sessionId === sidNew &&
					manager.sessionStream.isConnectedForLease(manager.sessionLease),
				2_000,
				"onBackendConnected() must re-attach resident SSE after onBackendStopping()",
			);
		});
	} finally {
		for (const r of openSse) {
			try {
				r.end();
			} catch {}
		}
		if (manager) await manager.stop({ force: true });
		await closeServer(oldServer);
		await closeServer(newServer);
		cleanup();
	}
});

// Use the production frame parser and Swift dispatcher, but control the exact
// reader.read() boundaries: loopback HTTP writes can silently coalesce.
async function settlementRig(t) {
	const { host } = await loadModules();
	const relay = { url: "https://fixture.invalid", token: "synthetic" };
	const sessionId = "f3f4f5f6f702";
	const lease = {
		sessionId,
		key: "test",
		relay,
		baselineAssistantIds: new Set(),
	};
	const calls = [];
	let reader;
	const manager = new host.ComputerHostManager({
		isPackaged: false,
		appRoot: REPO_ROOT,
		resourcesPath: REPO_ROOT,
		home: tmpdir(),
		getBackendRelay: () => relay,
		fetchImpl: async (url, { signal }) => {
			calls.push(url);
			if (!url.endsWith("/events")) return new Response("{}");
			return new Response(
				new ReadableStream({
					start(controller) {
						reader = controller;
						signal.addEventListener("abort", () => controller.close(), {
							once: true,
						});
					},
				}),
				{ headers: { "content-type": "text/event-stream" } },
			);
		},
	});
	const stream = manager.sessionStream;
	const dispatcher = manager.turnDispatcher;
	t.after(() => {
		dispatcher.abortAll();
		stream.detach();
	});
	stream.attachLease(lease);
	const controller = new AbortController();
	assert.equal(
		await stream.waitForInitialConnect(controller.signal),
		"connected",
	);
	const bound = { lease, sessionId, relay, baselineAssistantIds: new Set() };
	const observe = (options) =>
		stream.observeTurn({
			...bound,
			requestId: "test",
			signal: controller.signal,
			...options,
		});
	const feed = (...events) =>
		stream.drainSseBuffer(
			events
				.map((event) => {
					const frame = event.payload
						? event
						: { type: "event", payload: event };
					return `data: ${JSON.stringify(frame)}\n\n`;
				})
				.join(""),
			lease,
			(rest) => assert.equal(rest, ""),
		);
	const ack = {
		type: "computer_hud_display",
		source: "system1",
		state: "ack",
		text: "",
		step: "On it",
		generation: 1,
		hud_seq: 1,
		turn_id: "T",
		await_settlement: true,
	};
	const done = {
		type: "computer_hud_display",
		source: "system2",
		state: "done",
		text: "7 apps",
		generation: 1,
		hud_seq: 2,
		turn_id: "T",
	};
	const marker = {
		type: "computer_turn_settled",
		turn_id: "T",
		generation: 1,
		outcome: "complete",
	};
	return {
		stream,
		dispatcher,
		feed,
		observe,
		ack,
		done,
		marker,
		bound,
		controller,
		calls,
		reader,
	};
}

for (const packet of ["split", "coalesced"]) {
	test(`Computer settlement: ${packet} lifecycle frames wait for the matching host marker`, async (t) => {
		const { feed, observe, ack, done, marker, bound, stream } =
			await settlementRig(t);
		const cards = [];
		const raw = [];
		const settlements = [];
		const result = observe({
			onStreamingDelta: (text) => raw.push(text),
			onHudDisplay: (card) => cards.push(card.text),
			onTurnSettled: (s) => settlements.push(s),
		});
		const message = { role: "assistant", content: "**7** apps", id: "reply" };
		const events = [
			ack,
			{ type: "message_start", message },
			{ type: "text_delta", delta: " raw" },
			{ type: "message_end", message: { ...message, tool_calls: [{}] } },
			{ type: "turn_end" },
			{ type: "message_end", message },
			{ type: "snapshot", payload: { streaming: false } },
			{ type: "frontend.update", payload: { changes: { streaming: false } } },
			{ type: "frontend.replace", payload: { streaming: false } },
			{ type: "error", text: "private error" },
			{ type: "agent_end" },
			{ ...marker, generation: 0 },
			{ ...marker, turn_id: "wrong" },
			{ ...marker, outcome: "wrong" },
			{ type: "worker_started", worker_id: "worker" },
		];
		if (packet === "split") {
			for (const event of events) await feed(event);
		} else {
			await feed(...events);
		}
		assert.deepEqual(raw, []);
		assert.deepEqual(cards, [""]);
		assert.deepEqual(settlements, []);
		assert.equal(stream.activeWorkerId, "worker");
		assert.ok(bound.lease.baselineAssistantIds.has("reply"));
		await feed(done, marker, marker);
		assert.equal(await withTimeout(result), "7 apps");
		assert.deepEqual(cards, ["", "7 apps"]);
		assert.equal(settlements.length, 1);
		assert.equal(settlements[0].latestAssistantMessageId, "reply");
	});
}

for (const isSteer of [false, true]) {
	test(`Computer settlement: ${isSteer ? "steer" : "prompt"} burst before POST retains ACK, final and marker`, async (t) => {
		const { feed, observe, ack, done, marker, stream } = await settlementRig(t);
		if (isSteer) {
			const previous = observe();
			await feed(ack, done, marker);
			await previous;
		}
		stream.armPreObserveBuffer({ isSteer });
		const noise = Array.from({ length: 40 }, () => ({
			type: "text_delta",
			delta: "unsafe",
		}));
		await feed(...noise, { ...ack, generation: 2 }, ...noise, {
			type: "turn_end",
		});
		await feed(
			done,
			marker,
			{ ...done, generation: 2, text: "Safe" },
			{ ...marker, generation: 2 },
		);
		const cards = [];
		const result = observe({
			isSteer,
			onHudDisplay: (card) => cards.push(card.text),
		});
		assert.deepEqual(cards, ["", "Safe"]);
		assert.equal(await withTimeout(result), "Safe");
	});
}

test("Computer settlement: generation changes and a refused barge-in keep only the current terminal", async (t) => {
	const { feed, observe, ack, done, marker, stream } = await settlementRig(t);
	const cards = [];
	const result = observe({ onHudDisplay: (card) => cards.push(card.text) });
	await feed(ack, { ...ack, generation: 2, text: "Updating" });
	stream.fenceForBargeIn();
	await feed(marker, done, { ...done, generation: 2, turn_id: "wrong" });
	await feed(
		{ ...done, generation: 2, text: "Safe" },
		{ ...marker, generation: 2 },
	);
	assert.deepEqual(cards, ["", "Updating"]);
	stream.releaseBargeInFence();
	assert.equal(await withTimeout(result), "Safe");
	assert.deepEqual(cards, ["", "Updating", "Safe"]);
});

for (const reason of ["abort", "detach", "deleted", "eof", "reader error"]) {
	test(`Computer settlement: ${reason} neither replays raw text nor polls chat history`, async (t) => {
		const { feed, observe, ack, stream, controller, calls, reader } =
			await settlementRig(t);
		const result = observe();
		await feed(ack, { type: "text_delta", delta: "unsafe" });
		if (reason === "abort") controller.abort();
		if (reason === "detach") stream.detach();
		if (reason === "deleted") await feed({ type: "session_deleted" });
		if (reason === "eof") reader.close();
		if (reason === "reader error") reader.error(new Error("synthetic"));
		assert.equal(await withTimeout(result), "");
		assert.equal(
			calls.some((url) => url.includes("/history")),
			false,
		);
	});
}

test("Computer settlement: old Core and incomplete ACKs keep legacy completion", async (t) => {
	const { feed, observe, ack, marker } = await settlementRig(t);
	for (const patch of [
		{ await_settlement: undefined },
		{ await_settlement: false },
		{ turn_id: " " },
		{ state: "acting" },
	]) {
		const result = observe();
		await feed({ ...ack, ...patch }, marker);
		await feed({ type: "turn_end", response: "Legacy" });
		assert.equal(await withTimeout(result), "Legacy");
	}
});

for (const end of ["done", "error", "stopped"]) {
	test(`Computer settlement: ${end} respects direct ACK and sends Swift exactly one terminal`, async (t) => {
		const { feed, dispatcher, ack, done, marker, bound, controller } =
			await settlementRig(t);
		const calls = [];
		const task = {
			bindingId: "b",
			requestId: "r",
			sessionId: bound.sessionId,
			controller,
			submitted: true,
		};
		dispatcher.activeDirectTasks.set("b", task);
		dispatcher.deps.leaseManager.getBindingSessionId = () => bound.sessionId;
		dispatcher.deps.displayHud = async (
			_binding,
			_message,
			text,
			_request,
			state,
			_owner,
			options,
		) => {
			calls.push({ text, state, ...options });
			return { displayed: true };
		};
		const direct = Promise.withResolvers();
		const result = dispatcher.observeAndDisplayTurn({
			...task,
			bound,
			task,
			syncReply: "",
			isSteer: false,
			owner: null,
			beforeFirstDisplay: direct.promise,
		});
		await feed(ack, { ...done, state: "answering", text: "partial" });
		await feed({ type: "agent_end", response: "unsafe" });
		if (end !== "stopped")
			await feed({ ...done, hud_seq: 3, state: end, step: "ignore" });
		await feed({
			...marker,
			outcome: end === "stopped" ? "stopped" : "complete",
		});
		assert.deepEqual(calls, []);
		direct.resolve();
		await withTimeout(result);
		const terminals = calls.filter((call) => call.state !== "streaming");
		assert.deepEqual(terminals, [
			{
				text: end === "stopped" ? "" : "7 apps",
				state: end === "error" ? "error" : undefined,
				announce: end !== "stopped",
				persist: end === "error",
			},
		]);
		if (end === "stopped") assert.deepEqual(calls, terminals);
		else assert.equal(calls[0].step, "On it");
	});
}

// 2026-12-25 live voice incident: the harness emits `turn_end` after EVERY model call
// (`TurnEndEvent` in local_operator/harness/types.py), so a tool step closed its model
// call with an empty-answer `turn_end` that settled the HUD turn observer 19.5 s into
// the run and the final answer was never displayed. Only the run's own end may settle.
for (const [label, toolStepTurnEnd] of [
	[
		"tool_results",
		{ type: "turn_end", tool_results: [{ id: "t1", content: "ok" }] },
	],
	[
		"message.tool_calls",
		{
			type: "turn_end",
			message: {
				role: "assistant",
				id: "call-1",
				content: "",
				tool_calls: [{ id: "t1", name: "open_slack", arguments: {} }],
			},
		},
	],
]) {
	test(`Computer settlement: a tool-step turn_end (${label}) never settles the HUD turn; the run's end publishes the final text`, async (t) => {
		const { feed, observe, stream } = await settlementRig(t);
		const cards = [];
		const settlements = [];
		const result = observe({
			onHudDisplay: (card) => cards.push(card.text),
			onTurnSettled: (s) => settlements.push(s),
		});
		const toolMessage = {
			role: "assistant",
			id: "call-1",
			content: "",
			tool_calls: [{ id: "t1", name: "open_slack", arguments: {} }],
		};
		// Model call #1: a tool call only, closed by its tool-step turn_end.
		await feed(
			{ type: "message_start", message: toolMessage },
			{ type: "message_end", message: toolMessage },
			toolStepTurnEnd,
		);
		await new Promise((r) => setTimeout(r, 20));
		assert.deepEqual(settlements, [], "a tool step must not settle the turn");
		assert.ok(
			stream.activeTurn,
			"the turn stays observed across the tool step",
		);
		// Model call #2: the real answer, then the run's own end.
		const finalMessage = {
			role: "assistant",
			id: "call-2",
			content: "Slack is open on #general.",
		};
		await feed(
			{ type: "message_start", message: finalMessage },
			{ type: "message_end", message: finalMessage },
			{ type: "turn_end", tool_results: [] },
			{ type: "agent_end" },
		);
		assert.equal(await withTimeout(result), "Slack is open on #general.");
		assert.equal(settlements.length, 1, "exactly one settlement");
		assert.equal(settlements[0].answer, "Slack is open on #general.");
		assert.equal(settlements[0].terminalRun, true);
		assert.deepEqual(cards, []);
	});
}

test("Computer settlement: agent_end with no answer text still settles the turn (no 120 s hang)", async (t) => {
	const { feed, observe } = await settlementRig(t);
	const settlements = [];
	const result = observe({ onTurnSettled: (s) => settlements.push(s) });
	await feed({
		type: "message_start",
		message: { role: "assistant", id: "call-1", content: "" },
	});
	await feed({ type: "agent_end" });
	assert.equal(await withTimeout(result), "");
	assert.equal(settlements.length, 1);
	assert.equal(settlements[0].answer, "");
	assert.equal(settlements[0].terminalRun, true);
});

test("Computer settlement: legacy bare turn_end still settles with the text seen so far", async (t) => {
	const { feed, observe } = await settlementRig(t);
	const settlements = [];
	const result = observe({ onTurnSettled: (s) => settlements.push(s) });
	await feed(
		{ type: "message_start", message: { role: "assistant", id: "m1" } },
		{ type: "text_delta", delta: "Slack is open" },
	);
	await feed({ type: "turn_end" });
	assert.equal(await withTimeout(result), "Slack is open");
	assert.equal(settlements.length, 1);
	assert.equal(settlements[0].answer, "Slack is open");
	assert.equal(settlements[0].terminalRun, true);
});

for (const entry of ["typed", "voice", "barge", "superseded POST"]) {
	test(`Computer settlement: ${entry} consumes an early ACK and marker before admission returns`, async (t) => {
		const { feed, dispatcher, ack, done, marker, bound, observe, controller } =
			await settlementRig(t);
		const { deps } = dispatcher;
		deps.leaseManager.bindSessionOnce = async () => bound;
		deps.leaseManager.getBindingSessionId = () => bound.sessionId;
		deps.leaseManager.isLeaseStillCurrent = () => true;
		const accepted = Promise.withResolvers();
		const terminal = Promise.withResolvers();
		const calls = [];
		deps.ackDirectEvent = async (_id, ok) => {
			calls.push(ok);
			return accepted.promise;
		};
		deps.displayHud = async (_binding, _message, text, request, state) => {
			calls.push([request, text]);
			if (!state) terminal.resolve();
			return { displayed: true };
		};
		const old = Promise.withResolvers();
		const admission = async () => {
			await feed({ ...ack, generation: 2 });
			if (entry === "superseded POST") old.reject(new Error("superseded"));
			await feed({ type: "turn_end", response: "unsafe" });
			await feed({ ...done, generation: 2 }, { ...marker, generation: 2 });
			return { response: "unsafe" };
		};
		deps.getFetch = () => async (_url, init) => {
			if (JSON.parse(init.body).request_id === "old") return old.promise;
			return Response.json(await admission());
		};
		deps.relayVoiceUtterance = async () => ({
			ok: true,
			text: "Count",
			admission: await admission(),
		});
		deps.handleVoiceLockRefusal = async () => false;
		if (entry === "barge") {
			dispatcher.activeDirectTasks.set("b", {
				requestId: "old",
				sessionId: bound.sessionId,
				controller,
			});
			const previous = observe({
				onHudDisplay: (card) => calls.push(["old", card.text]),
			});
			await feed(ack);
			calls.length = 0;
			dispatcher.markBargeInPending("b");
			t.after(() => previous);
		}
		if (entry === "superseded POST") {
			dispatcher.dispatchDirectSubmit("b", "old", "id", "Before");
			await new Promise((resolve) => setImmediate(resolve));
		}
		if (entry === "typed" || entry === "superseded POST")
			dispatcher.dispatchDirectSubmit("b", "new", "id", "Count");
		else
			dispatcher.dispatchVoiceUtterance(
				"b",
				"new",
				"id",
				{ text: "Count" },
				Date.now(),
			);
		await new Promise((resolve) => setImmediate(resolve));
		assert.deepEqual(calls, [true]);
		accepted.resolve();
		await withTimeout(terminal.promise);
		assert.deepEqual(calls, [true, ["new", ""], ["new", "7 apps"]]);
	});
}

test("Computer settlement: early explicit terminal survives a full burst before the marker", async (t) => {
	const { stream, feed, ack, done, marker, observe } = await settlementRig(t);
	stream.armPreObserveBuffer();
	await feed(
		ack,
		done,
		...Array.from({ length: 40 }, () => ({ type: "turn_end" })),
		marker,
	);
	assert.equal(await withTimeout(observe()), "7 apps");
});

test("Computer settlement: a reconnect during admission cannot strand a buffered ACK", async (t) => {
	const { stream, feed, ack, reader, observe } = await settlementRig(t);
	stream.armPreObserveBuffer();
	await feed(ack, { type: "text_delta", delta: "unsafe" });
	reader.close();
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(await withTimeout(observe()), "");
});

// Exercise real SSE reads across both independent admission channels. The
// controlled promises are transport barriers, not guesses about packet timing.
const drainAdmission = () => new Promise((resolve) => setImmediate(resolve));
async function admissionRig(t) {
	const r = await settlementRig(t);
	const { dispatcher, bound, reader, ack, done, marker } = r;
	const { deps } = dispatcher;
	deps.leaseManager.bindSessionOnce = async () => bound;
	deps.leaseManager.getBindingSessionId = () => bound.sessionId;
	deps.leaseManager.isLeaseStillCurrent = () => true;
	deps.getVoiceOwner = () => ({ id: "owner" });
	deps.postVoiceCue = async () => "applied";
	deps.onMarkLiveCueConsumed = () => {};
	deps.ackDirectEvent = async () => {};
	deps.handleVoiceLockRefusal = async () => false;
	deps.getFetch = () => async () => Response.json({});
	const admitted = { ok: true, text: "Count", admission: {} };
	deps.relayVoiceUtterance = async () => admitted;
	const cards = [];
	deps.displayHud = async (
		_binding,
		_message,
		text,
		request,
		state,
		_owner,
		options,
	) => {
		cards.push([request, state ?? "idle", text, options.announce]);
		return { displayed: true };
	};
	const send = async (...events) => {
		for (const payload of events) {
			reader.enqueue(
				Buffer.from(`data: ${JSON.stringify({ type: "event", payload })}\n\n`),
			);
		}
		await drainAdmission();
	};
	const typed = async (id) => {
		dispatcher.dispatchDirectSubmit("b", id, id, "Count");
		await drainAdmission();
	};
	const voice = async (id) => {
		dispatcher.dispatchVoiceUtterance(
			"b",
			id,
			id,
			{ text: "Count" },
			Date.now(),
		);
		await drainAdmission();
	};
	const hold = () => dispatcher.markBargeInPending("b");
	const next = [ack, { ...done, text: "New" }, marker].map((e) => ({
		...e,
		turn_id: "new",
		generation: 2,
	}));
	const finished = () => {
		assert.equal(dispatcher.activeDirectTasks.size, 0);
		assert.equal(r.stream.activeTurn, null);
		assert.equal(
			r.calls.some((url) => url.includes("/history")),
			false,
		);
	};
	return {
		...r,
		deps,
		cards,
		next,
		send,
		typed,
		voice,
		hold,
		admitted,
		finished,
	};
}

for (const early of [true, false]) {
	test(`Computer admission: no transfer of the held POST's settled HUD (early successor: ${early})`, async (t) => {
		const {
			deps,
			cards,
			send,
			voice,
			hold,
			admitted,
			ack,
			done,
			marker,
			next,
			finished,
		} = await admissionRig(t);
		const companion = Promise.withResolvers();
		deps.ackDirectEvent = async (id) =>
			id === "old" ? companion.promise : undefined;
		await voice("old");
		await send(ack, done, marker);
		hold();
		const relay = Promise.withResolvers();
		deps.relayVoiceUtterance = () => relay.promise;
		await voice("new");
		if (early) await send(...next);
		relay.resolve(admitted);
		await drainAdmission();
		if (!early) await send(...next);
		companion.resolve();
		await drainAdmission();
		assert.deepEqual(cards, [
			["new", "streaming", "", false],
			["new", "idle", "New", true],
		]);
		finished();
	});

	test(`Computer admission: refusal restores the original first ACK (early terminal: ${early})`, async (t) => {
		const {
			dispatcher,
			hold,
			typed,
			send,
			ack,
			done,
			marker,
			cards,
			finished,
		} = await admissionRig(t);
		await typed("old");
		hold();
		await send(ack);
		const tail = [{ type: "turn_end", response: "**unsafe**" }, done, marker];
		if (early) await send(...tail);
		assert.deepEqual(cards, []);
		dispatcher.releaseBargeInPending("b");
		if (!early) await send(...tail);
		await drainAdmission();
		assert.deepEqual(cards.at(-1), ["old", "idle", "7 apps", true]);
		assert.equal(
			cards.some((card) => card[2].includes("unsafe")),
			false,
		);
		finished();
	});

	test(`Computer admission: idle live onset stages only admitted traffic (whole burst: ${early})`, async (t) => {
		const {
			dispatcher,
			bound,
			hold,
			send,
			ack,
			done,
			marker,
			cards,
			finished,
		} = await admissionRig(t);
		hold();
		await send(ack, { ...done, text: "discard" }, marker);
		dispatcher.releaseBargeInPending("b");
		hold();
		const tail = [
			{ type: "turn_end", response: "**unsafe**" },
			{ ...done, state: "error", text: "Erreur" },
			marker,
		];
		await send(ack);
		if (early) await send(...tail);
		assert.deepEqual(cards, []);
		dispatcher.dispatchLiveTranscriptAdmitted("b", bound, {
			text: "Count",
			admission: {},
		});
		if (!early) await send(...tail);
		await drainAdmission();
		assert.deepEqual(
			cards.map((card) => card.slice(1)),
			[
				["streaming", "", false],
				["error", "Erreur", true],
			],
		);
		finished();
	});
}

test("Computer admission: newer host ACK replaces a completed generation before POST returns", async (t) => {
	const { typed, send, deps, ack, done, marker, next, cards, finished } =
		await admissionRig(t);
	const old = Promise.withResolvers();
	const current = Promise.withResolvers();
	deps.getFetch = () => async (_url, init) =>
		JSON.parse(init.body).request_id === "old" ? old.promise : current.promise;
	await typed("old");
	await typed("new");
	await send(ack, done, marker, ...next, ack, done, marker);
	old.resolve(Response.json({}));
	current.resolve(Response.json({}));
	await drainAdmission();
	assert.deepEqual(cards, [
		["new", "streaming", "", false],
		["new", "idle", "New", true],
	]);
	finished();
});

test("Computer admission: a legacy tail during STT cannot finish the next voice request", async (t) => {
	const {
		typed,
		voice,
		send,
		deps,
		hold,
		cards,
		ack,
		next,
		admitted,
		finished,
	} = await admissionRig(t);
	await typed("old");
	await send(
		{ ...ack, await_settlement: false },
		{
			type: "message_end",
			message: { id: "old", role: "assistant", content: "Old" },
		},
	);
	finished();
	cards.length = 0;
	hold();
	const relay = Promise.withResolvers();
	deps.relayVoiceUtterance = () => relay.promise;
	await voice("new");
	await send({ type: "turn_end", response: "Old" }, { type: "agent_end" });
	relay.resolve(admitted);
	await drainAdmission();
	await send({ ...next[0], await_settlement: false }, next[1], {
		type: "turn_end",
	});
	assert.deepEqual(cards, [
		["new", "streaming", "", false],
		["new", "idle", "New", true],
	]);
	finished();
});

for (const when of ["stopped", "EOF", "already sent"]) {
	test(`Computer admission: queued terminal on ${when} does not announce stale text or duplicate`, async (t) => {
		const { typed, deps, cards, send, ack, done, marker, reader, finished } =
			await admissionRig(t);
		const companion = Promise.withResolvers();
		deps.ackDirectEvent = () => companion.promise;
		await typed("typed");
		if (when === "already sent") companion.resolve();
		await send(ack, done);
		if (when === "EOF") reader.close();
		else await send({ ...marker, outcome: "stopped" });
		await drainAdmission();
		companion.resolve();
		await drainAdmission();
		assert.deepEqual(
			cards,
			when === "already sent"
				? [
						["typed", "streaming", "", false],
						["typed", "idle", "7 apps", true],
					]
				: [["typed", "idle", "", false]],
		);
		finished();
	});
}

test("Computer admission: disconnect of a buffered voice response cannot flash after companion ACK", async (t) => {
	const { voice, deps, cards, send, ack, done, reader, finished, stream } =
		await admissionRig(t);
	const companion = Promise.withResolvers();
	deps.ackDirectEvent = () => companion.promise;
	await voice("voice");
	await send(ack, done);
	reader.close();
	await drainAdmission();
	companion.resolve();
	await drainAdmission();
	assert.deepEqual(cards, [["voice", "idle", "", false]]);
	assert.equal(stream.isStreaming, false);
	finished();
});

test("Computer admission: a stopped terminal rechecks after the last display barrier", async (t) => {
	const { dispatcher, bound, cards, send, ack, done, marker, controller } =
		await admissionRig(t);
	const gate = Promise.withResolvers();
	const task = {
		bindingId: "b",
		requestId: "live",
		sessionId: bound.sessionId,
		controller,
		submitted: true,
	};
	dispatcher.activeDirectTasks.set("b", task);
	const displayed = dispatcher.observeAndDisplayTurn({
		...task,
		task,
		bound,
		syncReply: "",
		isSteer: false,
		owner: null,
		beforeFinalDisplay: () => gate.promise,
	});
	await send(ack, done);
	await send({ ...marker, outcome: "stopped" });
	gate.resolve(true);
	await withTimeout(displayed);
	assert.deepEqual(cards, [
		["live", "streaming", "", false],
		["live", "idle", "", false],
	]);
});

test("Computer admission: refusal after the held POST unblocks restores its own pending response", async (t) => {
	const {
		voice,
		deps,
		dispatcher,
		cards,
		send,
		ack,
		done,
		marker,
		hold,
		finished,
	} = await admissionRig(t);
	const companion = Promise.withResolvers();
	deps.ackDirectEvent = () => companion.promise;
	await voice("old");
	hold();
	await send(ack, done, marker);
	companion.resolve();
	await drainAdmission();
	assert.deepEqual(cards, []);
	dispatcher.releaseBargeInPending("b");
	await drainAdmission();
	assert.deepEqual(cards.at(-1), ["old", "idle", "7 apps", true]);
	finished();
});

test("Wave E-3/E-4/E-5: computer_hud_display monotonic fencing, System-2 supremacy, append/clear/U2/D4, chatter suppression vs fallback, and mid-turn steer generation bump", async () => {
	const { host, cleanup } = await loadModules();
	let backendServer = null;
	let manager = null;
	const openSse = [];
	try {
		await withTempDir(async (dir) => {
			const sid = "f3f4f5f6f701";
			let activeSse = null;
			const pushSse = (frame) => {
				activeSse?.write(`data: ${JSON.stringify(frame)}\n\n`);
			};

			backendServer = createServer((req, res) => {
				if (req.url === `/v1/desktop/sessions/${sid}/events`) {
					res.writeHead(200, { "content-type": "text/event-stream" });
					res.write(
						`data: ${JSON.stringify({
							type: "snapshot",
							payload: {
								history: { entries: [] },
								frontend: { snapshot: { streaming: false } },
							},
						})}\n\n`,
					);
					activeSse = res;
					openSse.push(res);
					return;
				}
				if (
					replyComputerSessionEnsure(req, res, sid) ||
					req.url === `/v1/desktop/sessions/${sid}/warm`
				) {
					if (!res.writableEnded) {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(JSON.stringify({ result: { ok: true } }));
					}
					return;
				}
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ result: { messages: [] } }));
			});
			await new Promise((ok) => backendServer.listen(0, "127.0.0.1", ok));
			const backendUrl = `http://127.0.0.1:${backendServer.address().port}`;

			manager = new host.ComputerHostManager({
				isPackaged: false,
				platform: "darwin",
				arch: "arm64",
				appRoot: REPO_ROOT,
				resourcesPath: join(REPO_ROOT, "resources"),
				appVersion: "0.79.0",
				home: dir,
				env: { LOCAL_OPERATOR_CONFIG_DIR: join(dir, "cfg") },
				getBackendRelay: () => ({ url: backendUrl, token: "hud-fence-tok" }),
				log: { info: () => {}, warn: () => {}, error: () => {} },
			});

			const bound = await manager.bindSessionOnce("hud-bind", undefined, true);
			await waitUntil(
				() => activeSse !== null && manager.sessionStream.isConnected,
				2_000,
				"SSE connected",
			);

			// Turn 1: Monotonic fencing + System-2 supremacy + append/U2/D4 + chatter suppression + mid-turn steer gen 1 -> 2!
			const hudEvents = [];
			const rawDeltas = [];
			let settled1 = null;
			const ac1 = new AbortController();
			const obs1 = manager.sessionStream.observeTurn({
				lease: bound.lease,
				relay: bound.relay,
				requestId: "req-fence-1",
				baselineAssistantIds: new Set(),
				signal: ac1.signal,
				userPrompt: "Send Maya the Q4 deck",
				onStreamingDelta: (text) => rawDeltas.push(text),
				onHudDisplay: (ev) => hudEvents.push(ev),
				onTurnSettled: (s) => {
					settled1 = s;
				},
			});

			// Gen 1, seq 1: System 1 ack -> ACCEPTED
			pushSse({
				type: "event",
				payload: {
					type: "computer_hud_display",
					text: "Checking Slack\x07",
					state: "ack",
					step: "Opening Slack",
					mode: "replace",
					generation: 1,
					hud_seq: 1,
					source: "system1",
				},
			});
			// Duplicate seq 1 & regressed seq 0 -> DROPPED
			pushSse({
				type: "event",
				payload: {
					type: "computer_hud_display",
					text: "DUPLICATE_SEQ_1",
					state: "ack",
					generation: 1,
					hud_seq: 1,
					source: "system1",
				},
			});
			pushSse({
				type: "event",
				payload: {
					type: "computer_hud_display",
					text: "REGRESSED_SEQ_0",
					state: "ack",
					generation: 1,
					hud_seq: 0,
					source: "system2",
				},
			});
			// Gen 1, seq 2: System 2 claims ownership -> ACCEPTED, system2HudOwned = true
			pushSse({
				type: "event",
				payload: {
					type: "computer_hud_display",
					text: "Reading thread",
					state: "acting",
					step: "Reading thread",
					mode: "replace",
					generation: 1,
					hud_seq: 2,
					source: "system2",
				},
			});
			// Gen 1, seq 3: Late System 1 -> DROPPED (System-2 supremacy!)
			pushSse({
				type: "event",
				payload: {
					type: "computer_hud_display",
					text: "STALE_SYSTEM1_OVERWRITE",
					state: "acting",
					generation: 1,
					hud_seq: 3,
					source: "system1",
				},
			});
			// Raw text_delta while system2HudOwned === true -> SUPPRESSED (zero chatter!)
			pushSse({
				type: "event",
				payload: {
					type: "text_delta",
					message_id: "msg_chatter_1",
					delta: "Let me invoke tool_call_xyz...",
				},
			});
			// Gen 1, seq 4: System 2 append -> clean space concatenation!
			pushSse({
				type: "event",
				payload: {
					type: "computer_hud_display",
					text: "Found Q4 deck.",
					state: "answering",
					mode: "append",
					generation: 1,
					hud_seq: 4,
					source: "system2",
				},
			});
			// Gen 1, seq 5: U2 echo of userPrompt -> stripped cleanly!
			pushSse({
				type: "event",
				payload: {
					type: "computer_hud_display",
					text: "Send Maya the Q4 deck",
					state: "answering",
					mode: "replace",
					generation: 1,
					hud_seq: 5,
					source: "system2",
				},
			});
			// Mid-turn steer bumps generation 1 -> 2: fresh System 1 ack ACCEPTED & clears System-2 lock!
			pushSse({
				type: "event",
				payload: {
					type: "computer_hud_display",
					text: "Switching to Alex",
					state: "ack",
					step: "Updating\u2026",
					mode: "replace",
					generation: 2,
					hud_seq: 1,
					source: "system1",
				},
			});
			// Late Gen 1 System 2 frame (even huge seq 99) -> DROPPED (1 < 2)!
			pushSse({
				type: "event",
				payload: {
					type: "computer_hud_display",
					text: "STALE_GEN1_SYSTEM2",
					state: "done",
					generation: 1,
					hud_seq: 99,
					source: "system2",
				},
			});
			// Gen 2, seq 2: System 2 done -> ACCEPTED!
			pushSse({
				type: "event",
				payload: {
					type: "computer_hud_display",
					text: "Sent Q4 deck to Alex.",
					state: "done",
					mode: "replace",
					generation: 2,
					hud_seq: 2,
					source: "system2",
				},
			});
			pushSse({ type: "event", payload: { type: "turn_end" } });

			await obs1;
			assert.deepEqual(
				hudEvents.map((e) => ({
					gen: e.generation,
					seq: e.hudSeq,
					src: e.source,
					state: e.state,
					text: e.text,
					terminal: e.isTerminal,
				})),
				[
					{
						gen: 1,
						seq: 1,
						src: "system1",
						state: "ack",
						text: "Checking Slack",
						terminal: false,
					},
					{
						gen: 1,
						seq: 2,
						src: "system2",
						state: "acting",
						text: "Reading thread",
						terminal: false,
					},
					{
						gen: 1,
						seq: 4,
						src: "system2",
						state: "answering",
						text: "Reading thread Found Q4 deck.",
						terminal: false,
					},
					{
						gen: 1,
						seq: 5,
						src: "system2",
						state: "answering",
						text: "",
						terminal: false,
					},
					{
						gen: 2,
						seq: 1,
						src: "system1",
						state: "ack",
						text: "Switching to Alex",
						terminal: false,
					},
					{
						gen: 2,
						seq: 2,
						src: "system2",
						state: "done",
						text: "Sent Q4 deck to Alex.",
						terminal: true,
					},
				],
			);
			assert.deepEqual(
				rawDeltas,
				[],
				"text_delta chatter MUST be suppressed while system2HudOwned === true",
			);
			assert.equal(settled1?.explicitHudSeen, true);
			assert.equal(settled1?.lastHudTerminal, true);
			assert.equal(settled1?.lastHudText, "Sent Q4 deck to Alex.");

			// Turn 2: Graceful fallback when NO computer_hud_display arrives (Wave A-D behavior preserved!)
			const fallbackDeltas = [];
			let settled2 = null;
			const ac2 = new AbortController();
			const obs2 = manager.sessionStream.observeTurn({
				lease: bound.lease,
				relay: bound.relay,
				requestId: "req-fallback-2",
				baselineAssistantIds: new Set(),
				signal: ac2.signal,
				userPrompt: "What time is it?",
				onStreamingDelta: (text) => fallbackDeltas.push(text),
				onTurnSettled: (s) => {
					settled2 = s;
				},
			});
			pushSse({
				type: "event",
				payload: {
					type: "text_delta",
					message_id: "msg_plain_2",
					delta: "It is 3:15 PM.",
				},
			});
			await waitUntil(
				() => fallbackDeltas.length === 1,
				2_000,
				"plain turn streaming text_delta emitted when system2HudOwned is false",
			);
			pushSse({
				type: "event",
				payload: {
					type: "message_end",
					message: {
						id: "msg_plain_2",
						role: "assistant",
						content: "It is 3:15 PM.",
					},
				},
			});
			const ans2 = await obs2;
			assert.equal(ans2, "It is 3:15 PM.");
			assert.deepEqual(fallbackDeltas, ["It is 3:15 PM."]);
			assert.equal(settled2?.explicitHudSeen, false);
			assert.equal(settled2?.system2HudOwned, false);

			// Turn 3: Barge-in drops computer_hud_display cleanly!
			const bargeEvents = [];
			const ac3 = new AbortController();
			const obs3 = manager.sessionStream.observeTurn({
				lease: bound.lease,
				relay: bound.relay,
				requestId: "req-barge-3",
				baselineAssistantIds: new Set(),
				signal: ac3.signal,
				onHudDisplay: (ev) => bargeEvents.push(ev),
			});
			manager.sessionStream.fenceForBargeIn();
			pushSse({
				type: "event",
				payload: {
					type: "computer_hud_display",
					text: "MUST_DROP_AFTER_BARGE_IN",
					state: "answering",
					generation: 1,
					hud_seq: 1,
					source: "system2",
				},
			});
			pushSse({ type: "event", payload: { type: "turn_end" } });
			await obs3;
			assert.deepEqual(bargeEvents, []);
		});
	} finally {
		for (const r of openSse) {
			try {
				r.end();
			} catch {}
		}
		if (manager) await manager.stop({ force: true });
		await closeServer(backendServer);
		cleanup();
	}
});

test("Wave E-6/E-7: Swift /hud/display non-terminal streaming mapping (0 409 stale_request), clearThinkingTimer on first HUD event, turn_end .idle safety net, and V8 speak path", async () => {
	const { host, cleanup } = await loadModules();
	let compServer = null;
	let backendServer = null;
	let manager = null;
	const openSse = [];
	try {
		await withTempDir(async (dir) => {
			const sid = "e6e7e8e9ea01";
			let activeSse = null;
			const pushSse = (frame) => {
				activeSse?.write(`data: ${JSON.stringify(frame)}\n\n`);
			};
			const voiceTextCalls = [];
			const hudRecords = [];
			let stale409Count = 0;

			// Companion mock faithfully implementing AppDelegate.swift:1930-1987 activeDirectRequestId & .idle rules!
			let activeDirectRequestId = null;
			let directTaskState = "idle";
			compServer = createServer((req, res) => {
				const chunks = [];
				req.on("data", (c) => chunks.push(c));
				req.on("end", () => {
					const env = chunks.length
						? JSON.parse(Buffer.concat(chunks).toString("utf8"))
						: {};
					const params = env.params || {};
					if (req.url === "/direct/ack") {
						if (params.accepted) {
							activeDirectRequestId = params.request_id;
							directTaskState = "thinking";
						}
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								proto: 1,
								instance_id: "inst-e6",
								request_id: env.request_id,
								ok: true,
								result: { ok: true },
							}),
						);
						return;
					}
					if (req.url === "/hud/display") {
						if (
							params.request_id &&
							activeDirectRequestId !== null &&
							params.request_id !== activeDirectRequestId
						) {
							stale409Count += 1;
							res.writeHead(409, { "content-type": "application/json" });
							res.end(
								JSON.stringify({
									proto: 1,
									instance_id: "inst-e6",
									request_id: env.request_id,
									ok: false,
									error: { code: "stale_request", message: "stale_request" },
								}),
							);
							return;
						}
						// Exact Swift AppDelegate.swift:1954-1987 taskState & activeDirectRequestId transition:
						let nextTaskState;
						if (params.speaking === true) {
							nextTaskState = "speaking";
						} else if (params.state === "streaming") {
							nextTaskState = "thinking";
						} else if (
							typeof params.step === "string" &&
							params.step.length > 0
						) {
							nextTaskState = "thinking";
						} else if (params.state === "paused") {
							nextTaskState = "paused";
						} else {
							nextTaskState = "idle";
						}
						directTaskState = nextTaskState;
						if (nextTaskState === "idle") {
							activeDirectRequestId = null;
						}
						hudRecords.push({
							params,
							mappedTaskState: nextTaskState,
							activeReqAfter: activeDirectRequestId,
						});
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								proto: 1,
								instance_id: "inst-e6",
								request_id: env.request_id,
								ok: true,
								result: { displayed: true },
							}),
						);
						return;
					}
					res.writeHead(200, { "content-type": "application/json" });
					res.end(
						JSON.stringify({
							proto: 1,
							instance_id: "inst-e6",
							request_id: env.request_id,
							ok: true,
							result: { ok: true },
						}),
					);
				});
			});
			await new Promise((ok) => compServer.listen(0, "127.0.0.1", ok));
			const compPort = compServer.address().port;

			const configDir = join(dir, "cfg");
			const runDir = join(configDir, "run", "computer-use");
			mkdirSync(runDir, { recursive: true });
			writeFileSync(
				join(runDir, "host.json"),
				JSON.stringify({
					host: "computer",
					proto: 1,
					instance_id: "inst-e6",
					pid: process.pid,
					port: compPort,
					session_key: "f".repeat(64),
					platform: process.platform,
					arch: process.arch,
					app_version: "0.79.0",
					bundle_id: "com.local-operator.computer",
					started_at: Date.now() / 1000,
					heartbeat_at: Date.now() / 1000,
					capabilities: ["hud", "voice"],
				}),
			);

			let turnMode = "handoff";
			backendServer = createServer((req, res) => {
				if (req.url === `/v1/desktop/sessions/${sid}/events`) {
					res.writeHead(200, { "content-type": "text/event-stream" });
					res.write(
						`data: ${JSON.stringify({
							type: "snapshot",
							payload: {
								history: { entries: [] },
								frontend: { snapshot: { streaming: false } },
							},
						})}\n\n`,
					);
					activeSse = res;
					openSse.push(res);
					return;
				}
				const chunks = [];
				req.on("data", (c) => chunks.push(c));
				req.on("end", () => {
					const raw = Buffer.concat(chunks).toString("utf8");
					if (replyComputerSessionEnsure(req, res, sid)) return;
					if (req.method === "POST" && req.url === "/v1/desktop/voice/text") {
						voiceTextCalls.push(JSON.parse(raw || "{}"));
						res.writeHead(200, { "content-type": "application/json" });
						res.end(JSON.stringify({ result: { text: "Server speakable." } }));
						return;
					}
					if (
						req.method === "POST" &&
						req.url === `/v1/desktop/sessions/${sid}/messages`
					) {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(JSON.stringify({ result: { ok: true, accepted: true } }));

						if (turnMode === "handoff") {
							// Full dual-process sequence covering ack -> thinking -> acting -> delegated -> answering -> done + V8 speak!
							// Also verifies 50ms Thinking fallback timer is canceled by 10ms ack!
							setTimeout(() => {
								pushSse({
									type: "event",
									payload: {
										type: "computer_hud_display",
										text: "On it",
										state: "ack",
										generation: 1,
										hud_seq: 1,
										source: "system1",
									},
								});
								pushSse({
									type: "event",
									payload: {
										type: "computer_hud_display",
										text: "Planning steps",
										state: "thinking",
										step: "Planning",
										generation: 1,
										hud_seq: 2,
										source: "system1",
									},
								});
								pushSse({
									type: "event",
									payload: {
										type: "computer_hud_display",
										text: "Opening Calendar",
										state: "acting",
										generation: 1,
										hud_seq: 3,
										source: "system2",
									},
								});
								pushSse({
									type: "event",
									payload: {
										type: "computer_hud_display",
										text: "Asked Aida to check",
										state: "delegated",
										generation: 1,
										hud_seq: 4,
										source: "system2",
									},
								});
								pushSse({
									type: "event",
									payload: {
										type: "computer_hud_display",
										text: "Your 3pm meeting is confirmed.",
										state: "answering",
										generation: 1,
										hud_seq: 5,
										source: "system2",
									},
								});
							}, 10);
							// Hold open 110ms (> 50ms thinkingFallbackDelayMs) to prove Thinking timer was canceled!
							setTimeout(() => {
								pushSse({
									type: "event",
									payload: {
										type: "computer_hud_display",
										text: "Booked and confirmed for 3pm.",
										state: "done",
										step: "Ignored on done to guarantee Swift .idle",
										speak: true,
										message_id: "msg_asst_v8_1",
										generation: 1,
										hud_seq: 6,
										source: "system2",
									},
								});
								pushSse({ type: "event", payload: { type: "turn_end" } });
							}, 110);
						} else if (turnMode === "safety_net") {
							// System 2 emits non-terminal answering and turn_end arrives WITHOUT done!
							setTimeout(() => {
								pushSse({
									type: "event",
									payload: {
										type: "computer_hud_display",
										text: "Flight departs at 4:15 PM.",
										state: "answering",
										generation: 2,
										hud_seq: 1,
										source: "system2",
									},
								});
								setTimeout(() => {
									pushSse({ type: "event", payload: { type: "turn_end" } });
								}, 15);
							}, 10);
						}
						return;
					}
					res.writeHead(200, { "content-type": "application/json" });
					res.end(JSON.stringify({ result: { messages: [] } }));
				});
			});
			await new Promise((ok) => backendServer.listen(0, "127.0.0.1", ok));
			const backendUrl = `http://127.0.0.1:${backendServer.address().port}`;

			let voiceEnabled = true;
			manager = new host.ComputerHostManager({
				isPackaged: false,
				platform: "darwin",
				arch: "arm64",
				appRoot: REPO_ROOT,
				resourcesPath: join(REPO_ROOT, "resources"),
				appVersion: "0.79.0",
				home: dir,
				env: { LOCAL_OPERATOR_CONFIG_DIR: configDir },
				getBackendRelay: () => ({ url: backendUrl, token: "swift-map-tok" }),
				thinkingFallbackDelayMs: 50,
				isVoiceOutputEnabled: () => voiceEnabled,
				log: { info: () => {}, warn: () => {}, error: () => {} },
			});
			manager.ownedInstanceId = "inst-e6";
			const bound = await manager.bindSessionOnce("pill-e6", undefined, true);
			assert.equal(bound?.sessionId, sid);
			await waitUntil(
				() => activeSse !== null && manager.sessionStream.isConnected,
				2_000,
				"SSE connected",
			);

			// 1. Run full System-1 -> System-2 handoff turn!
			turnMode = "handoff";
			manager.turnDispatcher.dispatchDirectSubmit(
				"pill-e6",
				"req-e6-1",
				"req-e6-1",
				"Confirm my 3pm meeting",
			);
			await waitUntil(
				() =>
					!manager.activeDirectTasks.has("pill-e6") &&
					hudRecords.length >= 6 &&
					voiceTextCalls.length >= 1,
				3_000,
				"full handoff turn settled with V8 voice/text call",
			);

			assert.equal(
				stale409Count,
				0,
				"ZERO 409 stale_request across System-1 -> System-2 handoff",
			);
			assert.equal(
				hudRecords.length,
				6,
				`Expected exactly 6 structured HUD frames (no Thinking fallback flash, no duplicate turn_end), got ${hudRecords.length}`,
			);
			// Verify every single state mapping & Swift activeDirectRequestId survival:
			assert.equal(hudRecords[0].params.state, "streaming");
			assert.equal(hudRecords[0].params.step, "Thinking\u2026");
			assert.equal(hudRecords[0].params.announce, false);
			assert.equal(hudRecords[0].params.persist, true);
			assert.equal(hudRecords[0].activeReqAfter, "req-e6-1");

			assert.equal(hudRecords[1].params.state, "streaming");
			assert.equal(hudRecords[1].params.step, "Planning");
			assert.equal(hudRecords[1].activeReqAfter, "req-e6-1");

			assert.equal(hudRecords[2].params.state, "streaming");
			assert.equal(hudRecords[2].params.step, "Working\u2026");
			assert.equal(hudRecords[2].activeReqAfter, "req-e6-1");

			assert.equal(hudRecords[3].params.state, "streaming");
			assert.equal(hudRecords[3].params.step, "Working\u2026");
			assert.equal(hudRecords[3].activeReqAfter, "req-e6-1");

			assert.equal(hudRecords[4].params.state, "streaming");
			assert.equal(hudRecords[4].params.step, undefined);
			assert.equal(hudRecords[4].activeReqAfter, "req-e6-1");

			// Final "done" transitions Swift cleanly to .idle & clears activeDirectRequestId!
			assert.equal(hudRecords[5].params.state, undefined);
			assert.equal(hudRecords[5].params.step, undefined);
			assert.equal(hudRecords[5].params.announce, true);
			assert.equal(hudRecords[5].params.persist, false);
			assert.equal(hudRecords[5].mappedTaskState, "idle");
			assert.equal(hudRecords[5].activeReqAfter, null);
			assert.equal(directTaskState, "idle");

			// V8 invariant: speak=true routes ONLY source reference to /v1/desktop/voice/text (NEVER raw text!)
			assert.deepEqual(voiceTextCalls[0], {
				session_id: sid,
				source: { kind: "message", message_id: "msg_asst_v8_1" },
			});

			// 2. Run turn_end terminal .idle safety net (non-terminal answering -> turn_end with no done)!
			voiceEnabled = false;
			hudRecords.length = 0;
			turnMode = "safety_net";
			manager.turnDispatcher.dispatchDirectSubmit(
				"pill-e6",
				"req-e6-2",
				"req-e6-2",
				"When is my flight?",
			);
			await waitUntil(
				() =>
					!manager.activeDirectTasks.has("pill-e6") && hudRecords.length >= 2,
				3_000,
				"safety net emitted final .idle HUD frame on turn_end",
			);
			assert.equal(stale409Count, 0);
			assert.equal(hudRecords[0].params.state, "streaming");
			assert.equal(hudRecords[0].mappedTaskState, "thinking");
			assert.equal(hudRecords[0].activeReqAfter, "req-e6-2");
			// Safety-net final frame transitions cleanly to .idle!
			assert.equal(hudRecords[1].params.text, "Flight departs at 4:15 PM.");
			assert.equal(hudRecords[1].params.state, undefined);
			assert.equal(hudRecords[1].params.announce, true);
			assert.equal(hudRecords[1].params.persist, false);
			assert.equal(hudRecords[1].mappedTaskState, "idle");
			assert.equal(hudRecords[1].activeReqAfter, null);

			// 3. Direct unit check of error + clear mappings via mapHudDisplayToSwift:
			assert.deepEqual(
				host.mapHudDisplayToSwift({
					text: "Could not reach Slack",
					state: "error",
					step: "Failed",
					speak: false,
					mode: "replace",
					turnId: "",
					messageId: "",
					generation: 1,
					hudSeq: 1,
					source: "system2",
					isTerminal: true,
				}),
				{
					text: "Could not reach Slack",
					state: "error",
					step: undefined,
					announce: true,
					persist: true,
				},
			);
			assert.deepEqual(
				host.mapHudDisplayToSwift({
					text: "",
					state: "done",
					step: null,
					speak: false,
					mode: "clear",
					turnId: "",
					messageId: "",
					generation: 1,
					hudSeq: 2,
					source: "system2",
					isTerminal: true,
				}),
				{
					text: "",
					state: undefined,
					step: undefined,
					announce: false,
					persist: false,
				},
			);
		});
	} finally {
		for (const r of openSse) {
			try {
				r.end();
			} catch {}
		}
		if (manager) await manager.stop({ force: true });
		await closeServer(backendServer);
		await closeServer(compServer);
		cleanup();
	}
});

test("Wave E i18n: localized getHudStepLabels via main-process t() and localized/null /direct/ack error copy across locales", async () => {
	const cacheBase = join(REPO_ROOT, "node_modules", ".cache");
	mkdirSync(cacheBase, { recursive: true });
	const i18nOutDir = mkdtempSync(join(cacheBase, "lo-computer-i18n-"));
	try {
		const i18nOut = join(i18nOutDir, "i18n.mjs");
		await esbuild.build({
			stdin: {
				contents: [
					'export { setLocale, t } from "./src/i18n/index";',
					'export { ComputerSessionRelayError, resolveLocalizedHudStepLabels, safeDirectAckError, mapHudDisplayToSwift } from "./src/main/computer-host";',
				].join("\n"),
				resolveDir: REPO_ROOT,
				loader: "ts",
			},
			outfile: i18nOut,
			bundle: true,
			format: "esm",
			platform: "node",
			packages: "external",
		});
		const mod = await import(pathToFileURL(i18nOut).href);

		try {
			// English baseline: audited keys match expected labels and never echo snake_case codes.
			mod.setLocale("en");
			const enLabels = mod.resolveLocalizedHudStepLabels();
			assert.deepEqual(enLabels, {
				thinking: mod.t("ui.browser.presence.thinking"),
				working: mod.t("ui.chat.voice.working_row"),
				updating: mod.t("ui.chat.hub_update.updating"),
			});
			assert.equal(enLabels.thinking, "Thinking\u2026");
			assert.equal(enLabels.working, "Working\u2026");
			assert.equal(enLabels.updating, "Updating\u2026");

			// French locale: main-process HUD step labels and approval_pending error localize dynamically!
			mod.setLocale("fr");
			const frLabels = mod.resolveLocalizedHudStepLabels();
			assert.deepEqual(frLabels, {
				thinking: mod.t("ui.browser.presence.thinking"),
				working: mod.t("ui.chat.voice.working_row"),
				updating: mod.t("ui.chat.hub_update.updating"),
			});
			assert.notEqual(
				frLabels.thinking,
				enLabels.thinking,
				"fr thinking step label must localize via ui.browser.presence.thinking",
			);
			assert.notEqual(
				frLabels.working,
				enLabels.working,
				"fr working step label must localize via ui.chat.voice.working_row",
			);
			assert.notEqual(
				frLabels.updating,
				enLabels.updating,
				"fr updating step label must localize via ui.chat.hub_update.updating",
			);

			// mapHudDisplayToSwift uses the localized labels when ev.step is absent.
			const frMappedAck = mod.mapHudDisplayToSwift(
				{
					text: "",
					state: "ack",
					step: null,
					speak: false,
					mode: "replace",
					turnId: "",
					messageId: "",
					generation: 1,
					hudSeq: 1,
					source: "system1",
					isTerminal: false,
				},
				frLabels,
			);
			assert.equal(frMappedAck.step, frLabels.thinking);

			// /direct/ack error copy NEVER passes raw snake_case error codes to Swift!
			const frApprovalCopy = mod.safeDirectAckError("approval_pending");
			assert.equal(frApprovalCopy, mod.t("ui.chat.voice.card_pending"));
			assert.notEqual(frApprovalCopy, "approval_pending");
			assert.equal(mod.safeDirectAckError("no_active_session"), null);
			assert.equal(mod.safeDirectAckError("empty_prompt"), null);
			assert.equal(mod.safeDirectAckError("session_unavailable"), null);
			assert.equal(mod.safeDirectAckError("invalid_response"), null);
			assert.equal(
				mod.safeDirectAckError(
					new mod.ComputerSessionRelayError(
						"approval_pending",
						"raw backend text",
						409,
					),
				),
				mod.t("ui.chat.voice.card_pending"),
			);
		} finally {
			mod.setLocale("en");
		}
	} finally {
		rmSync(i18nOutDir, { recursive: true, force: true });
	}
});

test("Wave 2 (ARCH-1): delayed stale POST /resident resolving after newer foreground bind never revokes or overwrites foreground lease", async () => {
	const { host, cleanup } = await loadModules();
	let backendServer = null;
	try {
		await withTempDir(async (dir) => {
			let releaseStaleResident = null;
			let residentInFlight = false;
			let sseAttachCount = 0;
			let foregroundAttached = false;

			backendServer = createServer((req, res) => {
				const chunks = [];
				req.on("data", (c) => chunks.push(c));
				req.on("end", async () => {
					if (
						req.method === "POST" &&
						req.url === "/v1/desktop/computer/session/resident"
					) {
						residentInFlight = true;
						await new Promise((ok) => {
							releaseStaleResident = ok;
						});
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								result: {
									session_id: "aa0000000001",
									binding: "default",
									root_key: "a".repeat(64),
									revision: "1".repeat(32),
									resident: true,
									lease_ttl_s: 90,
									lease_expires_at: Date.now() / 1000 + 90,
								},
							}),
						);
						return;
					}
					if (
						req.method === "POST" &&
						req.url === "/v1/desktop/computer/session"
					) {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								result: {
									session_id: "bb0000000002",
									binding: "default",
									root_key: "b".repeat(64),
									revision: "2".repeat(32),
									created: true,
									replayed: false,
								},
							}),
						);
						return;
					}
					if (
						req.method === "GET" &&
						req.url?.startsWith("/v1/desktop/sessions/") &&
						!req.url.endsWith("/events")
					) {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								result: {
									payload: { history: { entries: [] } },
								},
							}),
						);
						return;
					}
					if (req.url?.endsWith("/events")) {
						if (req.url === "/v1/desktop/sessions/bb0000000002/events") {
							foregroundAttached = true;
						}
						sseAttachCount += 1;
						res.writeHead(200, {
							"content-type": "text/event-stream",
							"cache-control": "no-cache",
						});
						res.write(": ok\n\n");
						return;
					}
					res.writeHead(200, { "content-type": "application/json" });
					res.end(JSON.stringify({ result: {} }));
				});
			});
			await new Promise((ok) => backendServer.listen(0, "127.0.0.1", ok));
			const backendUrl = `http://127.0.0.1:${backendServer.address().port}`;

			const manager = new host.ComputerHostManager({
				isPackaged: false,
				platform: "linux",
				arch: process.arch,
				appRoot: REPO_ROOT,
				resourcesPath: join(REPO_ROOT, "resources"),
				appVersion: "0.79.21",
				home: dir,
				env: { LOCAL_OPERATOR_CONFIG_DIR: join(dir, "config") },
				getBackendRelay: () => ({ url: backendUrl, token: "arch1-tok" }),
				log: { info: () => {}, warn: () => {}, error: () => {} },
			});

			try {
				const staleResidentPromise = manager.ensureResidentSession();
				await waitUntil(
					() => residentInFlight && typeof releaseStaleResident === "function",
					3_000,
					"stale resident POST in flight",
				);

				// Foreground bind wins while stale background POST /resident is still in flight.
				const fg = await manager.bindSessionOnce("desktop-ui", undefined, true);
				assert.equal(fg?.sessionId, "bb0000000002");
				assert.equal(manager.sessionLease?.sessionId, "bb0000000002");
				// Binding returns before the async SSE GET reaches the server. Count
				// only attachments after that foreground stream actually exists.
				await waitUntil(() => foregroundAttached, 3_000, "foreground SSE");
				assert.equal(sseAttachCount, 1);
				const sseBeforeStaleResolves = sseAttachCount;

				// Now let the delayed stale POST /resident resolve!
				releaseStaleResident();
				const staleRes = await staleResidentPromise;
				assert.equal(
					staleRes,
					null,
					"stale POST /resident must abort cleanly without returning a superseded lease",
				);
				assert.equal(
					manager.sessionLease?.sessionId,
					"bb0000000002",
					"newer foreground lease MUST remain intact",
				);
				assert.equal(
					manager.sessionLease?.revision,
					"2".repeat(32),
					"foreground lease revision MUST not be overwritten",
				);
				assert.equal(
					sseAttachCount,
					sseBeforeStaleResolves,
					"stale resident resolution MUST NOT detach/reattach SSE",
				);
			} finally {
				await manager.stop().catch(() => {});
			}
		});
	} finally {
		await closeServer(backendServer);
		cleanup();
	}
});

test("Wave 2 (ARCH-3/CODE-W2-3 + D5): steered Turn-2 drops late Turn-1 done frame and mode:clear routes clean empty hide", async () => {
	const { host, cleanup } = await loadModules();
	let backendServer = null;
	try {
		await withTempDir(async (dir) => {
			const sid = "cc0000000003";
			let sseRes = null;
			const sendSse = (obj) => {
				sseRes?.write(`data: ${JSON.stringify(obj)}\n\n`);
			};
			let postCount = 0;

			backendServer = createServer((req, res) => {
				const chunks = [];
				req.on("data", (c) => chunks.push(c));
				req.on("end", () => {
					if (replyComputerSessionEnsure(req, res, sid)) return;
					if (req.url === `/v1/desktop/sessions/${sid}/events`) {
						res.writeHead(200, {
							"content-type": "text/event-stream",
							"cache-control": "no-cache",
						});
						res.flushHeaders?.();
						sseRes = res;
						res.write(": connected\n\n");
						return;
					}
					if (
						req.method === "POST" &&
						req.url === `/v1/desktop/sessions/${sid}/messages`
					) {
						postCount += 1;
						res.writeHead(200, { "content-type": "application/json" });
						res.end(JSON.stringify({ status: 200, result: { queued: true } }));
						if (postCount === 1) {
							setTimeout(() => {
								sendSse({
									type: "event",
									payload: {
										type: "computer_hud_display",
										text: "Turn 1 working...",
										state: "acting",
										generation: 1,
										hud_seq: 1,
										source: "system1",
									},
								});
							}, 15);
						} else if (postCount === 2) {
							setTimeout(() => {
								// Late stale Turn-1 terminal frame arriving AFTER Turn-2 observeTurn registered!
								sendSse({
									type: "event",
									payload: {
										type: "computer_hud_display",
										text: "Stale Turn 1 done",
										state: "done",
										generation: 1,
										hud_seq: 2,
										source: "system2",
									},
								});
								// Valid Turn-2 generation 2 clear + final answer!
								sendSse({
									type: "event",
									payload: {
										type: "computer_hud_display",
										text: "",
										state: "answering",
										mode: "clear",
										generation: 2,
										hud_seq: 1,
										source: "system2",
									},
								});
								sendSse({
									type: "event",
									payload: {
										type: "computer_hud_display",
										text: "Turn 2 steered answer!",
										state: "done",
										generation: 2,
										hud_seq: 2,
										source: "system2",
									},
								});
								sendSse({
									type: "event",
									payload: { type: "turn_end" },
								});
							}, 25);
						}
						return;
					}
					if (req.url === `/v1/desktop/sessions/${sid}`) {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								result: { payload: { history: { entries: [] } } },
							}),
						);
						return;
					}
					res.writeHead(200, { "content-type": "application/json" });
					res.end(JSON.stringify({ result: {} }));
				});
			});
			await new Promise((ok) => backendServer.listen(0, "127.0.0.1", ok));
			const backendUrl = `http://127.0.0.1:${backendServer.address().port}`;

			const hudCalls = [];
			const manager = new host.ComputerHostManager({
				isPackaged: false,
				platform: "linux",
				arch: process.arch,
				appRoot: REPO_ROOT,
				resourcesPath: join(REPO_ROOT, "resources"),
				appVersion: "0.79.21",
				home: dir,
				env: { LOCAL_OPERATOR_CONFIG_DIR: join(dir, "config") },
				getBackendRelay: () => ({ url: backendUrl, token: "arch3-tok" }),
				log: { info: () => {}, warn: () => {}, error: () => {} },
			});
			manager.postDirectControl = async (endpoint, params) => {
				if (endpoint === "/hud/display") {
					hudCalls.push(params);
					return { ok: true, result: { displayed: true } };
				}
				return { ok: true, result: { ok: true } };
			};

			try {
				const req1 = "11111111-1111-4111-8111-111111111101";
				const req2 = "22222222-2222-4222-8222-222222222202";
				manager.handleDirectEvent({
					seq: 1,
					kind: "direct_submit",
					request_id: req1,
					binding_id: "steer-gen",
					text: "Start task one",
					timestamp: Date.now() / 1000,
				});
				await waitUntil(
					() => hudCalls.some((c) => c.text === "Turn 1 working..."),
					3_000,
					"Turn 1 generation 1 frame observed",
				);

				// Steer Turn 2 while Turn 1 is still active.
				manager.handleDirectEvent({
					seq: 2,
					kind: "direct_submit",
					request_id: req2,
					binding_id: "steer-gen",
					text: "Switch to task two",
					timestamp: Date.now() / 1000,
				});
				await waitUntil(
					() => hudCalls.some((c) => c.text === "Turn 2 steered answer!"),
					3_000,
					"Turn 2 generation 2 done frame painted",
				);

				const turn2Calls = hudCalls.filter((c) => c.request_id === req2);
				assert.equal(
					turn2Calls.some((c) => c.text === "Stale Turn 1 done"),
					false,
					"ARCH-3: Turn-2 MUST drop stale pre-steer generation=1 done frame!",
				);
				// D5: mode="clear" sends empty text + no step + idle state so Swift hides cleanly.
				const clearCall = turn2Calls.find((c) => c.text === "");
				assert.ok(clearCall, "D5: mode:clear must dispatch empty clear frame");
				assert.equal(clearCall.step, undefined);
				assert.equal(clearCall.state, undefined);
				const finalCall = turn2Calls.at(-1);
				assert.equal(finalCall.text, "Turn 2 steered answer!");
				assert.equal(finalCall.state, undefined);
			} finally {
				sseRes?.end();
				await manager.stop().catch(() => {});
			}
		});
	} finally {
		await closeServer(backendServer);
		cleanup();
	}
});

test("Wave 2 (ARCH-4): Stage A enableStageAVoiceToggle throw (409/403) releases backend voice slot and resets companionMicActive", async () => {
	const { host, cleanup } = await loadModules();
	let backendServer = null;
	try {
		await withTempDir(async (dir) => {
			const sid = "dd0000000004";
			let activeSlotSessionId = null;
			let disableCalls = 0;

			backendServer = createServer((req, res) => {
				const chunks = [];
				req.on("data", (c) => chunks.push(c));
				req.on("end", () => {
					if (replyComputerSessionEnsure(req, res, sid)) return;
					if (req.url === "/v1/desktop/voice") {
						if (req.method === "GET") {
							res.writeHead(200, { "content-type": "application/json" });
							res.end(
								JSON.stringify({
									result: {
										active: activeSlotSessionId
											? { session_id: activeSlotSessionId }
											: null,
										voice_lock_live_supported: false,
									},
								}),
							);
							return;
						}
						const body = JSON.parse(
							Buffer.concat(chunks).toString("utf8") || "{}",
						);
						if (body.op === "enable") {
							activeSlotSessionId = body.session_id;
						} else if (body.op === "disable") {
							disableCalls += 1;
							if (activeSlotSessionId === body.session_id) {
								activeSlotSessionId = null;
							}
						}
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								result: {
									active: activeSlotSessionId
										? { session_id: activeSlotSessionId }
										: null,
								},
							}),
						);
						return;
					}
					if (req.url === `/v1/desktop/sessions/${sid}`) {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								result: { payload: { history: { entries: [] } } },
							}),
						);
						return;
					}
					res.writeHead(200, { "content-type": "application/json" });
					res.end(JSON.stringify({ result: {} }));
				});
			});
			await new Promise((ok) => backendServer.listen(0, "127.0.0.1", ok));
			const backendUrl = `http://127.0.0.1:${backendServer.address().port}`;

			const micStates = [];
			const manager = new host.ComputerHostManager({
				isPackaged: false,
				platform: "linux",
				arch: process.arch,
				appRoot: REPO_ROOT,
				resourcesPath: join(REPO_ROOT, "resources"),
				appVersion: "0.79.21",
				home: dir,
				env: { LOCAL_OPERATOR_CONFIG_DIR: join(dir, "config") },
				getBackendRelay: () => ({ url: backendUrl, token: "arch4-tok" }),
				onCompanionMicActiveChange: (state) => micStates.push(state),
				log: { info: () => {}, warn: () => {}, error: () => {} },
			});
			manager.ownedInstanceId = "inst-arch4";
			manager.getDiscoveryRecord = () => ({
				instance_id: "inst-arch4",
				pid: process.pid,
				port: 1,
				session_key: "0".repeat(64),
			});
			manager.lastStatus.running = true;
			manager.postDirectControl = async (endpoint) => {
				if (endpoint === "/voice/toggle") {
					throw new Error("calibration_in_progress: HTTP 409");
				}
				return { ok: true, result: {} };
			};

			try {
				await assert.rejects(
					manager.toggleVoice({ enabled: true, bindingId: "stage-a-throw" }),
					{ message: RE_CALIBRATION_IN_PROGRESS },
				);
				assert.equal(
					activeSlotSessionId,
					null,
					"ARCH-4: throwing Stage A /voice/toggle MUST release backend voice slot",
				);
				assert.ok(
					disableCalls >= 1,
					"ARCH-4: backend voice slot disable POST must have fired",
				);
				assert.equal(
					micStates.at(-1)?.active ?? false,
					false,
					"ARCH-4: companionMicActive must not leak as true on throw",
				);
			} finally {
				await manager.stop().catch(() => {});
			}
		});
	} finally {
		await closeServer(backendServer);
		cleanup();
	}
});

test("Wave 2 (CODE-W2-1): canonical stop reasons (stop_button, emergency_stop, escape_while_thinking) interrupt backend and stop active ComputerUseWorker even with null existingTask", async () => {
	const { host, cleanup } = await loadModules();
	let backendServer = null;
	try {
		await withTempDir(async (dir) => {
			const sid = "ee0000000005";
			let sseRes = null;
			const interrupts = [];
			const workerStops = [];

			backendServer = createServer((req, res) => {
				const chunks = [];
				req.on("data", (c) => chunks.push(c));
				req.on("end", () => {
					if (replyComputerSessionEnsure(req, res, sid)) return;
					if (req.url === `/v1/desktop/sessions/${sid}/events`) {
						res.writeHead(200, {
							"content-type": "text/event-stream",
							"cache-control": "no-cache",
						});
						res.flushHeaders?.();
						sseRes = res;
						res.write(": ok\n\n");
						return;
					}
					if (req.url === `/v1/desktop/sessions/${sid}/interrupt`) {
						interrupts.push(req.url);
						res.writeHead(200, { "content-type": "application/json" });
						res.end(JSON.stringify({ result: { interrupted: true } }));
						return;
					}
					if (
						req.url?.startsWith("/v1/desktop/computer/workers/") &&
						req.url.endsWith("/stop")
					) {
						workerStops.push({
							url: req.url,
							body: JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"),
						});
						res.writeHead(200, { "content-type": "application/json" });
						res.end(JSON.stringify({ result: { ok: true } }));
						return;
					}
					if (req.url === `/v1/desktop/sessions/${sid}`) {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								result: { payload: { history: { entries: [] } } },
							}),
						);
						return;
					}
					res.writeHead(200, { "content-type": "application/json" });
					res.end(JSON.stringify({ result: {} }));
				});
			});
			await new Promise((ok) => backendServer.listen(0, "127.0.0.1", ok));
			const backendUrl = `http://127.0.0.1:${backendServer.address().port}`;

			const manager = new host.ComputerHostManager({
				isPackaged: false,
				platform: "linux",
				arch: process.arch,
				appRoot: REPO_ROOT,
				resourcesPath: join(REPO_ROOT, "resources"),
				appVersion: "0.79.21",
				home: dir,
				env: { LOCAL_OPERATOR_CONFIG_DIR: join(dir, "config") },
				getBackendRelay: () => ({ url: backendUrl, token: "w2-1-tok" }),
				log: { info: () => {}, warn: () => {}, error: () => {} },
			});
			manager.postDirectControl = async () => ({
				ok: true,
				result: { ok: true },
			});

			try {
				await manager.bindSessionOnce("stop-bind", undefined, true);
				await waitUntil(() => sseRes !== null, 3_000, "SSE connected");

				const reasons = [
					"stop_button",
					"emergency_stop",
					"escape_while_thinking",
				];
				for (let i = 0; i < reasons.length; i += 1) {
					const workerId = `worker-w2-${i + 1}`;
					sseRes.write(
						`data: ${JSON.stringify({ type: "event", payload: { type: "computer_worker_started", worker_id: workerId } })}\n\n`,
					);
					await waitUntil(
						() => manager.sessionStream.activeWorkerId === workerId,
						3_000,
						`worker ${workerId} tracked`,
					);

					// Note: existingTask is intentionally NULL for stop-bind!
					manager.handleDirectEvent({
						seq: i + 1,
						kind: "direct_cancel",
						request_id: `33333333-3333-4333-8333-33333333330${i + 1}`,
						binding_id: "stop-bind",
						reason: reasons[i],
						timestamp: Date.now() / 1000,
					});

					await waitUntil(
						() => interrupts.length === i + 1 && workerStops.length === i + 1,
						3_000,
						`stop reason ${reasons[i]} interrupts backend and stops worker`,
					);
					assert.ok(workerStops[i].url.includes(`${workerId}/stop`));
				}
			} finally {
				sseRes?.end();
				await manager.stop().catch(() => {});
			}
		});
	} finally {
		await closeServer(backendServer);
		cleanup();
	}
});

test("Wave 2 (CODE-W2-2): fast Stage B computer_hud_display frame never overtakes slow POST /voice/cue(working, request_id)", async () => {
	const { host, cleanup } = await loadModules();
	let backendServer = null;
	try {
		await withTempDir(async (dir) => {
			const sid = "ff0000000006";
			let sseRes = null;
			backendServer = createServer((req, res) => {
				const chunks = [];
				req.on("data", (c) => chunks.push(c));
				req.on("end", () => {
					if (replyComputerSessionEnsure(req, res, sid)) return;
					if (req.url === `/v1/desktop/sessions/${sid}/events`) {
						res.writeHead(200, {
							"content-type": "text/event-stream",
							"cache-control": "no-cache",
						});
						res.flushHeaders?.();
						sseRes = res;
						res.write(": ok\n\n");
						return;
					}
					if (req.url === `/v1/desktop/sessions/${sid}`) {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								result: { payload: { history: { entries: [] } } },
							}),
						);
						return;
					}
					res.writeHead(200, { "content-type": "application/json" });
					res.end(JSON.stringify({ result: {} }));
				});
			});
			await new Promise((ok) => backendServer.listen(0, "127.0.0.1", ok));
			const backendUrl = `http://127.0.0.1:${backendServer.address().port}`;

			const order = [];
			let registeredRequestId = null;
			let staleErrors = 0;
			let releaseWorkingCue = null;

			const manager = new host.ComputerHostManager({
				isPackaged: false,
				platform: "linux",
				arch: process.arch,
				appRoot: REPO_ROOT,
				resourcesPath: join(REPO_ROOT, "resources"),
				appVersion: "0.79.21",
				home: dir,
				env: { LOCAL_OPERATOR_CONFIG_DIR: join(dir, "config") },
				getBackendRelay: () => ({ url: backendUrl, token: "w2-2-tok" }),
				log: { info: () => {}, warn: () => {}, error: () => {} },
			});
			manager.lastStatus.capabilities = [
				"ax",
				"hud",
				"voice",
				"voice_host_routing",
			];
			manager.postDirectControl = async (endpoint, params) => {
				if (endpoint === "/voice/cue" && params?.cue === "working") {
					order.push("working_start");
					await new Promise((ok) => {
						releaseWorkingCue = ok;
					});
					registeredRequestId = params.request_id;
					order.push("working_done");
					return { ok: true, result: { applied: true } };
				}
				if (endpoint === "/hud/display") {
					if (params.request_id !== registeredRequestId) {
						staleErrors += 1;
						throw new Error("stale_request: 409");
					}
					order.push(`hud:${params.text}`);
					return { ok: true, result: { displayed: true } };
				}
				return { ok: true, result: { applied: true } };
			};

			try {
				const bound = await manager.bindSessionOnce(
					"stage-b-order",
					undefined,
					true,
				);
				await waitUntil(() => sseRes !== null, 3_000, "SSE connected");
				manager.voiceOwner = {
					id: {
						binding_id: "stage-b-order",
						generation: 1,
						standalone: true,
					},
					controller: new AbortController(),
				};

				manager.turnDispatcher.dispatchLiveTranscriptAdmitted(
					"stage-b-order",
					bound,
					{
						type: "transcript.admitted",
						segment_seq: 1,
						episode_id: "ep-1",
						text: "Open Notes",
						path: "radient_voice_lock_live",
						admission: { admitted: true },
						speaker_isolation: {},
					},
				);

				await waitUntil(
					() => typeof releaseWorkingCue === "function",
					3_000,
					"working cue POST started",
				);

				// Fire fast System-1 ack + System-2 done BEFORE working cue returns!
				sseRes.write(
					`data: ${JSON.stringify({
						type: "event",
						payload: {
							type: "computer_hud_display",
							text: "Opening Notes...",
							state: "acting",
							generation: 1,
							hud_seq: 1,
							source: "system1",
						},
					})}\n\n`,
				);
				sseRes.write(
					`data: ${JSON.stringify({
						type: "event",
						payload: {
							type: "computer_hud_display",
							text: "Opened Notes.",
							state: "done",
							generation: 1,
							hud_seq: 2,
							source: "system2",
						},
					})}\n\n`,
				);
				sseRes.write(
					`data: ${JSON.stringify({ type: "event", payload: { type: "turn_end" } })}\n\n`,
				);

				await new Promise((ok) => setTimeout(ok, 40));
				assert.deepEqual(
					order,
					["working_start"],
					"CODE-W2-2: NO /hud/display may fire before /voice/cue(working) finishes!",
				);

				releaseWorkingCue();
				await waitUntil(
					() => order.includes("hud:Opened Notes."),
					3_000,
					"queued HUD frames flushed after working cue",
				);
				assert.equal(staleErrors, 0, "Zero 409 stale_request errors");
				assert.deepEqual(order, [
					"working_start",
					"working_done",
					"hud:Opening Notes...",
					"hud:Opened Notes.",
				]);
			} finally {
				sseRes?.end();
				await manager.stop().catch(() => {});
			}
		});
	} finally {
		await closeServer(backendServer);
		cleanup();
	}
});

test("Wave 2 (D7): barge_in followed by filtered_bystander releases HUD hold so original backend turn paints final answer", async () => {
	const { host, cleanup } = await loadModules();
	let backendServer = null;
	try {
		await withTempDir(async (dir) => {
			const sid = "a00000000007";
			let sseRes = null;
			backendServer = createServer((req, res) => {
				const chunks = [];
				req.on("data", (c) => chunks.push(c));
				req.on("end", () => {
					if (replyComputerSessionEnsure(req, res, sid)) return;
					if (req.url === `/v1/desktop/sessions/${sid}/events`) {
						res.writeHead(200, {
							"content-type": "text/event-stream",
							"cache-control": "no-cache",
						});
						res.flushHeaders?.();
						sseRes = res;
						res.write(": ok\n\n");
						return;
					}
					if (
						req.method === "POST" &&
						req.url === `/v1/desktop/sessions/${sid}/messages`
					) {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(JSON.stringify({ status: 200, result: { queued: true } }));
						return;
					}
					if (req.url === `/v1/desktop/sessions/${sid}`) {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify({
								result: { payload: { history: { entries: [] } } },
							}),
						);
						return;
					}
					res.writeHead(200, { "content-type": "application/json" });
					res.end(JSON.stringify({ result: {} }));
				});
			});
			await new Promise((ok) => backendServer.listen(0, "127.0.0.1", ok));
			const backendUrl = `http://127.0.0.1:${backendServer.address().port}`;

			const hudCalls = [];
			let cancelPlaybackCalls = 0;
			const manager = new host.ComputerHostManager({
				isPackaged: false,
				platform: "linux",
				arch: process.arch,
				appRoot: REPO_ROOT,
				resourcesPath: join(REPO_ROOT, "resources"),
				appVersion: "0.79.21",
				home: dir,
				env: { LOCAL_OPERATOR_CONFIG_DIR: join(dir, "config") },
				getBackendRelay: () => ({ url: backendUrl, token: "d7-tok" }),
				onCancelPlayback: () => {
					cancelPlaybackCalls += 1;
				},
				log: { info: () => {}, warn: () => {}, error: () => {} },
			});
			manager.postDirectControl = async (endpoint, params) => {
				if (endpoint === "/hud/display") {
					hudCalls.push(params);
					return { ok: true, result: { displayed: true } };
				}
				return { ok: true, result: { ok: true, applied: true } };
			};

			try {
				await manager.bindSessionOnce("d7-bind", undefined, true);
				await waitUntil(() => sseRes !== null, 3_000, "SSE connected");

				const req1 = "44444444-4444-4444-8444-444444444401";
				manager.handleDirectEvent({
					seq: 1,
					kind: "direct_submit",
					request_id: req1,
					binding_id: "d7-bind",
					text: "Summarize my notes",
					timestamp: Date.now() / 1000,
				});
				await waitUntil(
					() => manager.turnDispatcher.activeDirectTasks.has("d7-bind"),
					3_000,
					"original turn active",
				);

				// Interrupting speech triggers barge_in (cuts TTS, holds HUD, MUST NOT abort task!).
				manager.handleDirectEvent({
					seq: 2,
					kind: "direct_cancel",
					request_id: req1,
					binding_id: "d7-bind",
					reason: "barge_in",
					timestamp: Date.now() / 1000,
				});
				assert.equal(cancelPlaybackCalls, 1);
				assert.equal(
					manager.turnDispatcher.activeDirectTasks.get("d7-bind")?.controller
						.signal.aborted,
					false,
					"D7: barge_in MUST NOT abort existingTask",
				);

				// While held, a mid-speech streaming delta is fenced (not painted).
				sseRes.write(
					`data: ${JSON.stringify({
						type: "event",
						payload: {
							type: "message_update",
							assistantMessageEvent: {
								type: "text_delta",
								delta: "Summary: ",
							},
						},
					})}\n\n`,
				);
				await new Promise((ok) => setTimeout(ok, 60));
				assert.equal(
					hudCalls.length,
					0,
					"D7: deltas during barge-in hold are suppressed",
				);

				// Interrupting speech turns out to be a bystander -> release hold!
				manager.turnDispatcher.releaseBargeInPending("d7-bind");

				// Original backend turn completes -> MUST render final answer on HUD!
				sseRes.write(
					`data: ${JSON.stringify({
						type: "event",
						payload: {
							type: "message_end",
							message: {
								id: "msg-d7-1",
								role: "assistant",
								content: "Summary: 3 notes reviewed.",
							},
						},
					})}\n\n`,
				);
				sseRes.write(
					`data: ${JSON.stringify({ type: "event", payload: { type: "turn_end" } })}\n\n`,
				);

				await waitUntil(
					() =>
						hudCalls.some(
							(c) =>
								c.request_id === req1 &&
								c.text === "Summary: 3 notes reviewed.",
						),
					3_000,
					"D7: original task completes and paints final answer after bystander release",
				);
			} finally {
				sseRes?.end();
				await manager.stop().catch(() => {});
			}
		});
	} finally {
		await closeServer(backendServer);
		cleanup();
	}
});

test("isolated --user-data-dir and LOCAL_OPERATOR_COMPUTER_DISABLE skip companion auto-start and staging", async () => {
	const { host, cleanup } = await loadModules();
	try {
		assert.equal(host.COMPUTER_DISABLE_ENV, "LOCAL_OPERATOR_COMPUTER_DISABLE");
		assert.equal(
			host.COMPUTER_ALLOW_ISOLATED_ENV,
			"LOCAL_OPERATOR_COMPUTER_ALLOW_ISOLATED",
		);

		// Env flag truthiness checks (case-insensitive, trimmed).
		for (const truthy of ["1", "true", "TRUE", " yes ", "On"]) {
			assert.equal(
				host.isComputerHostDisabled({
					LOCAL_OPERATOR_COMPUTER_DISABLE: truthy,
				}),
				true,
				`expected disable truthy for ${JSON.stringify(truthy)}`,
			);
			assert.equal(
				host.isIsolatedComputerHostAllowed({
					LOCAL_OPERATOR_COMPUTER_ALLOW_ISOLATED: truthy,
				}),
				true,
				`expected allow-isolated truthy for ${JSON.stringify(truthy)}`,
			);
		}
		for (const falsy of [
			undefined,
			"",
			"   ",
			"0",
			"false",
			"no",
			"off",
			"2",
		]) {
			const env =
				falsy === undefined
					? {}
					: {
							LOCAL_OPERATOR_COMPUTER_DISABLE: falsy,
							LOCAL_OPERATOR_COMPUTER_ALLOW_ISOLATED: falsy,
						};
			assert.equal(host.isComputerHostDisabled(env), false);
			assert.equal(host.isIsolatedComputerHostAllowed(env), false);
		}

		// `--user-data-dir` argv detection (both `--flag=value` and `--flag value`, stopping at `--`).
		assert.equal(
			host.hasIsolatedUserDataDirArg([
				"electron",
				".",
				"--user-data-dir=/tmp/qa-profile",
			]),
			true,
		);
		assert.equal(
			host.hasIsolatedUserDataDirArg([
				"electron",
				".",
				"--window-mode=normal",
				"--user-data-dir",
				"/tmp/qa-profile",
			]),
			true,
		);
		assert.equal(host.hasIsolatedUserDataDirArg(["electron", "."]), false);
		assert.equal(
			host.hasIsolatedUserDataDirArg(["electron", ".", "--user-data-dir="]),
			false,
		);
		assert.equal(
			host.hasIsolatedUserDataDirArg(["electron", ".", "--user-data-dir=   "]),
			false,
		);
		assert.equal(
			host.hasIsolatedUserDataDirArg(["electron", ".", "--user-data-dir"]),
			false,
		);
		assert.equal(
			host.hasIsolatedUserDataDirArg([
				"electron",
				".",
				"--user-data-dir",
				"--window-mode=normal",
			]),
			false,
		);
		assert.equal(
			host.hasIsolatedUserDataDirArg([
				"electron",
				".",
				"--user-data-dir",
				"   ",
			]),
			false,
		);
		assert.equal(
			host.hasIsolatedUserDataDirArg([
				"electron",
				".",
				"--",
				"--user-data-dir=/tmp/positional",
			]),
			false,
		);
		assert.equal(
			host.hasIsolatedUserDataDirArg([
				"electron",
				".",
				"--",
				"--user-data-dir",
				"/tmp/positional",
			]),
			false,
		);

		// Combined auto-start resolver precedence.
		assert.deepEqual(
			host.resolveComputerHostAutoStart({
				hotkeysEnabled: true,
				argv: ["electron", "."],
				env: {},
			}),
			{ allow: true, reason: null },
		);
		assert.deepEqual(
			host.resolveComputerHostAutoStart({
				hotkeysEnabled: false,
				argv: ["electron", "."],
				env: {},
			}),
			{
				allow: false,
				reason: "window mode disables global companion ownership",
			},
		);
		assert.deepEqual(
			host.resolveComputerHostAutoStart({
				hotkeysEnabled: true,
				argv: ["electron", "."],
				env: { LOCAL_OPERATOR_COMPUTER_DISABLE: "1" },
			}),
			{
				allow: false,
				reason: "disabled via LOCAL_OPERATOR_COMPUTER_DISABLE",
			},
		);
		assert.deepEqual(
			host.resolveComputerHostAutoStart({
				hotkeysEnabled: true,
				argv: ["electron", ".", "--user-data-dir=/tmp/qa"],
				env: {
					LOCAL_OPERATOR_COMPUTER_DISABLE: "true",
					LOCAL_OPERATOR_COMPUTER_ALLOW_ISOLATED: "1",
				},
			}),
			{
				allow: false,
				reason: "disabled via LOCAL_OPERATOR_COMPUTER_DISABLE",
			},
		);
		assert.deepEqual(
			host.resolveComputerHostAutoStart({
				hotkeysEnabled: true,
				argv: ["electron", ".", "--user-data-dir=/tmp/qa"],
				env: {},
			}),
			{
				allow: false,
				reason: "isolated --user-data-dir profile skips companion auto-start",
			},
		);
		assert.deepEqual(
			host.resolveComputerHostAutoStart({
				hotkeysEnabled: true,
				argv: ["electron", ".", "--user-data-dir", "/tmp/qa"],
				env: {},
			}),
			{
				allow: false,
				reason: "isolated --user-data-dir profile skips companion auto-start",
			},
		);
		assert.deepEqual(
			host.resolveComputerHostAutoStart({
				hotkeysEnabled: true,
				argv: ["electron", ".", "--user-data-dir=/tmp/qa"],
				env: { LOCAL_OPERATOR_COMPUTER_ALLOW_ISOLATED: "1" },
			}),
			{ allow: true, reason: null },
		);
		assert.deepEqual(
			host.resolveComputerHostAutoStart({
				hotkeysEnabled: true,
				argv: ["electron", ".", "--", "--user-data-dir=/tmp/positional"],
				env: {},
			}),
			{ allow: true, reason: null },
		);

		// Defense-in-depth: ComputerHostManager.start() refuses to stage or spawn when disabled.
		await withTempDir(async (dir) => {
			const fakeHome = join(dir, "home");
			const configDir = join(dir, "config");
			const fakeBundle = join(dir, "Local Operator Computer.app");
			const fakeBinDir = join(fakeBundle, "Contents", "MacOS");
			mkdirSync(fakeHome, { recursive: true });
			mkdirSync(configDir, { recursive: true });
			mkdirSync(fakeBinDir, { recursive: true });
			const fakeBin = join(fakeBinDir, "LocalOperatorComputer");
			writeFileSync(fakeBin, "#!/bin/sh\nexit 0\n");
			chmodSync(fakeBin, 0o755);

			let execCalls = 0;
			let spawnCalls = 0;
			const logs = [];
			const manager = new host.ComputerHostManager({
				platform: "darwin",
				arch: "arm64",
				isPackaged: false,
				appRoot: dir,
				resourcesPath: dir,
				appVersion: "0.79.27",
				home: fakeHome,
				env: {
					LOCAL_OPERATOR_CONFIG_DIR: configDir,
					LOCAL_OPERATOR_COMPUTER_BIN: fakeBundle,
					LOCAL_OPERATOR_COMPUTER_DISABLE: "1",
				},
				log: {
					info: (line) => logs.push(line),
					warn: (line) => logs.push(line),
					error: (line) => logs.push(line),
				},
				execRunner: () => {
					execCalls += 1;
					throw new Error("execRunner must not be called when disabled");
				},
				spawnImpl: () => {
					spawnCalls += 1;
					throw new Error("spawnImpl must not be called when disabled");
				},
			});

			const started = await manager.start();
			assert.equal(started, false);
			assert.equal(execCalls, 0);
			assert.equal(spawnCalls, 0);
			assert.equal(
				existsSync(join(fakeHome, ".local", "share", "lop", "computer")),
				false,
				"disabled start() must not create staged companion directory",
			);
			const snap = manager.getStatusSnapshot();
			assert.equal(snap.running, false);
			assert.equal(snap.error, "Companion disabled");
			assert.equal(
				logs.some((line) => line.includes("LOCAL_OPERATOR_COMPUTER_DISABLE")),
				true,
			);

			manager.markOffline(
				"isolated --user-data-dir profile skips companion auto-start",
			);
			assert.equal(manager.getStatusSnapshot().running, false);
			assert.equal(
				manager.getStatusSnapshot().error,
				"isolated --user-data-dir profile skips companion auto-start",
			);
		});

		// Main entry-point wiring invariant: `computerConfigDir`, `computerHost.start()`,
		// and menu actions are all gated through `resolveComputerHostAutoStart` using
		// the pre-dotenv `launchEnv` snapshot.
		const mainSource = readFileSync(
			join(REPO_ROOT, "src/main/index.ts"),
			"utf8",
		);
		assert.match(
			mainSource,
			RE_COMPUTER_CONFIG_DIR_GATE,
			"attachWindowSurface must gate computerConfigDir with resolveComputerHostAutoStart(..., env: launchEnv)",
		);
		assert.match(
			mainSource,
			RE_COMPUTER_HOST_START_GATE,
			"main startup must gate computerHost.start() with resolveComputerHostAutoStart(..., env: launchEnv)",
		);
		const autoStartCalls = mainSource.match(RE_COMPUTER_AUTOSTART_CALL) ?? [];
		assert.ok(
			autoStartCalls.length >= 4,
			`expected at least 4 resolveComputerHostAutoStart calls in src/main/index.ts, found ${autoStartCalls.length}`,
		);
		for (const call of autoStartCalls) {
			assert.match(
				call,
				RE_ENV_LAUNCH_ENV,
				"every resolveComputerHostAutoStart call in src/main/index.ts must read pre-dotenv launchEnv",
			);
		}
	} finally {
		cleanup();
	}
});

const RE_EXTERNAL_LEASE_SESSION = /cli-agent-session-42/;
const RE_DEFERRING_LAUNCH = /deferring managed companion launch/i;
const RE_SESSION_KEY_HEADER = /^x-local-operator-computer-key$/i;
const RE_INSTANCE_ID_HEADER = /^x-local-operator-computer-instance$/i;
const RE_CONTENT_TYPE_HEADER = /^content-type$/i;
const RE_UUID_V4 =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function getHeaderCaseInsensitive(headers, pattern) {
	if (!headers) return undefined;
	for (const [key, value] of Object.entries(headers)) {
		if (pattern.test(key)) return value;
	}
	return undefined;
}

test("Stale same-configDir companion cleanup: kills same-configDir daemon/old-version, preserves other --config-dir, probes, unrelated PIDs, and external active leases", async () => {
	const { host, cleanup } = await loadModules();
	try {
		await withTempDir(async (dir) => {
			const fakeHome = join(dir, "home");
			const defaultConfigDir = join(fakeHome, ".local-operator");
			const isolatedConfigDir = join(dir, "isolated-config");
			const otherConfigDir = join(dir, "other-config");

			const psEntries = [
				{
					pid: 1001,
					command:
						"/Users/damian/.local/share/lop/computer/Local Operator Computer.app/Contents/MacOS/LocalOperatorComputer --daemon",
					env: { HOME: fakeHome },
				},
				{
					pid: 1002,
					command: `/Users/damian/.local/share/lop/computer/Local Operator Computer.app/Contents/MacOS/LocalOperatorComputer --config-dir ${defaultConfigDir} --managed`,
				},
				{
					pid: 1003,
					command: `/Users/damian/.local/share/lop/computer/Local Operator Computer.app/Contents/MacOS/LocalOperatorComputer --config-dir ${isolatedConfigDir} --managed`,
				},
				{
					pid: 1004,
					command: `/Users/damian/.local/share/lop/computer/Local Operator Computer.app/Contents/MacOS/LocalOperatorComputer --config-dir ${otherConfigDir} --daemon`,
				},
				{
					pid: 1005,
					command:
						"/Users/damian/.local/share/lop/computer/Local Operator Computer.app/Contents/MacOS/LocalOperatorComputer --lo-computer-probe",
				},
				{
					pid: 1006,
					command: `/Users/damian/.local/share/lop/computer/Local Operator Computer.app/Contents/MacOS/LocalOperatorComputer --config-dir ${isolatedConfigDir} --verify-pill-editing`,
				},
				{
					pid: 1007,
					command:
						"/bin/bash -c echo /Users/damian/LocalOperatorComputer --daemon",
				},
				{
					pid: 1008,
					command: "node /tmp/unrelated.mjs LocalOperatorComputer",
				},
			];

			// 1. Default configDir matches omitted --config-dir daemon (1001) + explicit default --config-dir (1002),
			//    never other --config-dir (1003, 1004), transient probes (1005, 1006), or unrelated processes (1007, 1008).
			const defaultMatches = host.findStaleCompanionPidsForConfigDir({
				configDir: defaultConfigDir,
				defaultConfigDir,
				home: fakeHome,
				selfPid: 9999,
				platform: "darwin",
				listProcesses: () => psEntries,
			});
			assert.deepEqual(
				defaultMatches.sort((a, b) => a - b),
				[1001, 1002],
			);

			// 2. Isolated configDir matches ONLY pid 1003 (NEVER omitted --config-dir daemon 1001 or other 1004!).
			const isolatedMatches = host.findStaleCompanionPidsForConfigDir({
				configDir: isolatedConfigDir,
				defaultConfigDir,
				home: fakeHome,
				selfPid: 9999,
				platform: "darwin",
				listProcesses: () => psEntries,
			});
			assert.deepEqual(isolatedMatches, [1003]);

			// 3. terminateStaleCompanionsForConfigDir sends SIGTERM and escalates stubborn PID to SIGKILL.
			const alive = new Set([1001, 1002]);
			const signals = [];
			const res1 = await host.terminateStaleCompanionsForConfigDir({
				configDir: defaultConfigDir,
				defaultConfigDir,
				home: fakeHome,
				selfPid: 9999,
				platform: "darwin",
				termWaitMs: 60,
				killWaitMs: 40,
				sleepMs: async () => {
					await new Promise((r) => setTimeout(r, 15));
				},
				listProcesses: () => psEntries,
				isAlive: (pid) => alive.has(pid),
				killProcess: (pid, sig) => {
					signals.push({ pid, sig });
					if (pid === 1001 && sig === "SIGTERM") {
						alive.delete(1001);
					}
					if (pid === 1002 && sig === "SIGKILL") {
						alive.delete(1002);
					}
				},
			});
			assert.deepEqual(
				res1.terminatedPids.sort((a, b) => a - b),
				[1001, 1002],
			);
			assert.deepEqual(res1.skippedLeasePids, []);
			assert.equal(
				signals.some((s) => s.pid === 1001 && s.sig === "SIGTERM"),
				true,
			);
			assert.equal(
				signals.some((s) => s.pid === 1001 && s.sig === "SIGKILL"),
				false,
				"pid 1001 exited cleanly on SIGTERM and must not receive SIGKILL",
			);
			assert.equal(
				signals.some((s) => s.pid === 1002 && s.sig === "SIGTERM"),
				true,
			);
			assert.equal(
				signals.some((s) => s.pid === 1002 && s.sig === "SIGKILL"),
				true,
				"stubborn pid 1002 escalates to SIGKILL after termWaitMs",
			);

			// 4. Same-version companion holding an active external agent_tool lease is preserved when bundleWillUpdate === false,
			//    using the real POST /status RequestEnvelope + instance/session headers protocol.
			const leaseSignals = [];
			const warnings = [];
			const statusRequests = [];
			const hostRecord = {
				host: "computer",
				proto: 1,
				instance_id: "inst-ext-lease",
				pid: 1003,
				port: 49123,
				session_key: "a".repeat(64),
				platform: "darwin",
				arch: "arm64",
				app_version: "0.79.30",
				bundle_id: "com.local-operator.computer",
				started_at: Date.now() / 1000,
				heartbeat_at: Date.now() / 1000,
				capabilities: ["ax", "hud", "voice"],
			};
			const resLeaseSkip = await host.terminateStaleCompanionsForConfigDir({
				configDir: isolatedConfigDir,
				defaultConfigDir,
				home: fakeHome,
				selfPid: 9999,
				platform: "darwin",
				hostRecord,
				appVersion: "0.79.30",
				bundleWillUpdate: false,
				listProcesses: () => psEntries,
				fetchImpl: async (url, init) => {
					statusRequests.push({ url, init });
					return new Response(
						JSON.stringify({
							proto: 1,
							instance_id: hostRecord.instance_id,
							request_id: "req-1",
							ok: true,
							result: {
								active_lease: { session_id: "cli-agent-session-42" },
							},
						}),
						{ status: 200, headers: { "content-type": "application/json" } },
					);
				},
				killProcess: (pid, sig) => leaseSignals.push({ pid, sig }),
				isAlive: () => false,
				log: {
					info: () => {},
					warn: (msg) => warnings.push(msg),
					error: () => {},
				},
			});
			assert.equal(statusRequests.length, 1);
			assert.equal(statusRequests[0].url, "http://127.0.0.1:49123/status");
			assert.equal(statusRequests[0].init.method, "POST");
			assert.equal(
				getHeaderCaseInsensitive(
					statusRequests[0].init.headers,
					RE_CONTENT_TYPE_HEADER,
				),
				"application/json",
			);
			assert.equal(
				getHeaderCaseInsensitive(
					statusRequests[0].init.headers,
					RE_SESSION_KEY_HEADER,
				),
				hostRecord.session_key,
			);
			assert.equal(
				getHeaderCaseInsensitive(
					statusRequests[0].init.headers,
					RE_INSTANCE_ID_HEADER,
				),
				hostRecord.instance_id,
			);
			const sentEnvelope = JSON.parse(statusRequests[0].init.body);
			assert.equal(sentEnvelope.proto, 1);
			assert.match(sentEnvelope.request_id, RE_UUID_V4);
			assert.equal(sentEnvelope.invocation_source, "direct_ui");
			assert.equal(sentEnvelope.session_id, "desktop-ui");
			assert.equal(sentEnvelope.turn_id, null);
			assert.equal(sentEnvelope.worker_id, null);
			assert.equal(sentEnvelope.lease_id, null);
			assert.deepEqual(sentEnvelope.params, {});
			assert.deepEqual(resLeaseSkip.terminatedPids, []);
			assert.deepEqual(resLeaseSkip.skippedLeasePids, [1003]);
			assert.equal(leaseSignals.length, 0);
			assert.equal(warnings.length, 1);
			assert.match(warnings[0], RE_EXTERNAL_LEASE_SESSION);

			// 5. Same companion IS terminated when bundleWillUpdate === true (must stop before replacing .app bundle on disk!).
			const resBundleUpdate = await host.terminateStaleCompanionsForConfigDir({
				configDir: isolatedConfigDir,
				defaultConfigDir,
				home: fakeHome,
				selfPid: 9999,
				platform: "darwin",
				hostRecord,
				appVersion: "0.79.30",
				bundleWillUpdate: true,
				listProcesses: () => psEntries,
				killProcess: (pid, sig) => leaseSignals.push({ pid, sig }),
				isAlive: () => false,
			});
			assert.deepEqual(resBundleUpdate.terminatedPids, [1003]);
			assert.deepEqual(leaseSignals, [{ pid: 1003, sig: "SIGTERM" }]);

			// 6. ComputerHostManager.start() terminates stale same-configDir companion BEFORE staging & spawning.
			const events = [];
			const bundleSrc = join(dir, "Local Operator Computer.app");
			const execDir = join(bundleSrc, "Contents", "MacOS");
			mkdirSync(execDir, { recursive: true });
			writeFileSync(join(execDir, "LocalOperatorComputer"), "#!/bin/sh\n", {
				mode: 0o755,
			});
			const mgrConfigDir = join(dir, "mgr-cfg");
			mkdirSync(join(mgrConfigDir, "run", "computer-use"), { recursive: true });
			const staleAlive = new Set([2026]);
			const manager = new host.ComputerHostManager({
				isPackaged: false,
				platform: "darwin",
				arch: "arm64",
				appRoot: REPO_ROOT,
				resourcesPath: join(REPO_ROOT, "resources"),
				appVersion: "0.79.30",
				home: fakeHome,
				env: {
					LOCAL_OPERATOR_CONFIG_DIR: mgrConfigDir,
					LOCAL_OPERATOR_COMPUTER_BIN: bundleSrc,
				},
				listProcesses: () => [
					{
						pid: 2026,
						command: `/Users/damian/.local/share/lop/computer/Local Operator Computer.app/Contents/MacOS/LocalOperatorComputer --config-dir ${mgrConfigDir} --daemon`,
					},
					{
						pid: 2027,
						command: `/Users/damian/.local/share/lop/computer/Local Operator Computer.app/Contents/MacOS/LocalOperatorComputer --config-dir ${otherConfigDir} --daemon`,
					},
				],
				killProcess: (pid, sig) => {
					events.push(`kill:${pid}:${sig}`);
					staleAlive.delete(pid);
				},
				isProcessAliveImpl: (pid) => staleAlive.has(pid),
				spawnImpl: (cmd, args) => {
					events.push(`spawn:${cmd}:${args[0]}`);
					const child = new EventEmitter();
					child.stderr = new EventEmitter();
					queueMicrotask(() => child.emit("exit", 1, null));
					return child;
				},
				log: { info: () => {}, warn: () => {}, error: () => {} },
			});
			const started = await manager.start();
			assert.equal(started, false);
			assert.deepEqual(events, ["kill:2026:SIGTERM", "spawn:/usr/bin/open:-g"]);
		});
	} finally {
		cleanup();
	}
});

test("Wave 1 BLOCKER-1 + MAJOR-2: ps comm+command matching rejects unrelated tools, matches --config-dir .../LocalOperatorComputer, and canonicalizes /tmp vs /private/tmp", async () => {
	const { host, cleanup } = await loadModules();
	try {
		await withTempDir(async (dir) => {
			const fakeHome = join(dir, "home");
			const defaultConfigDir = join(fakeHome, ".local-operator");

			// 1. Command-only fallback rejects unrelated binaries whose args mention LocalOperatorComputer.
			const unrelatedEntries = [
				{
					pid: 3001,
					command:
						"/usr/bin/codesign --verify --deep --strict /Users/damian/.local/share/lop/computer/Local Operator Computer.app/Contents/MacOS/LocalOperatorComputer",
				},
				{
					pid: 3002,
					command:
						"/usr/bin/lldb /Users/damian/.local/share/lop/computer/Local Operator Computer.app/Contents/MacOS/LocalOperatorComputer",
				},
				{
					pid: 3003,
					command:
						"/bin/sh /tmp/run.sh /Users/damian/.local/share/lop/computer/Local Operator Computer.app/Contents/MacOS/LocalOperatorComputer",
				},
				{
					pid: 3004,
					command: "/bin/cp /a/LocalOperatorComputer /b/LocalOperatorComputer",
				},
				{
					pid: 3005,
					command: "/usr/bin/file /a/LocalOperatorComputer",
				},
				{
					pid: 3006,
					command: "/usr/bin/codesign /a/LocalOperatorComputer",
				},
				{
					pid: 3007,
					command: "/bin/sh /tmp/run.sh /a/LocalOperatorComputer",
				},
			];
			assert.deepEqual(
				host.findStaleCompanionPidsForConfigDir({
					configDir: defaultConfigDir,
					defaultConfigDir,
					home: fakeHome,
					selfPid: 9999,
					platform: "darwin",
					listProcesses: () => unrelatedEntries,
				}),
				[],
				"command-only fallback must reject codesign, lldb, sh, cp, and file",
			);

			// 2. Real companions with --config-dir ending in /LocalOperatorComputer and spaces in .app path DO match.
			const cfgEndingInExec = "/tmp/foo/LocalOperatorComputer";
			const realCompanionEntries = [
				{
					pid: 3101,
					command: `/Users/damian/.local/share/lop/computer/Local Operator Computer.app/Contents/MacOS/LocalOperatorComputer --config-dir ${cfgEndingInExec} --daemon`,
				},
				{
					pid: 3102,
					command: `/Users/damian/build/LocalOperatorComputer --config-dir ${cfgEndingInExec}`,
				},
				{
					pid: 3103,
					command:
						"/Users/damian/.local/share/lop/computer/Local Operator Computer.app/Contents/MacOS/LocalOperatorComputer --daemon",
					env: { HOME: fakeHome },
				},
			];
			assert.deepEqual(
				host.findStaleCompanionPidsForConfigDir({
					configDir: cfgEndingInExec,
					defaultConfigDir,
					home: fakeHome,
					selfPid: 9999,
					platform: "darwin",
					listProcesses: () => realCompanionEntries,
				}),
				[3101, 3102],
				"must match real companions whose --config-dir ends in /LocalOperatorComputer without swallowing args",
			);
			assert.deepEqual(
				host.findStaleCompanionPidsForConfigDir({
					configDir: defaultConfigDir,
					defaultConfigDir,
					home: fakeHome,
					selfPid: 9999,
					platform: "darwin",
					listProcesses: () => realCompanionEntries,
				}),
				[3103],
				"must match real .app companion path with spaces",
			);

			// 3. Darwin production path queries BOTH `ps -ww -axo pid=,comm=` AND `ps -ww -axo pid=,command=` via `run`.
			//    Use a real temp symlink so symlink canonicalization works identically on Linux and macOS CI.
			const realRoot = join(dir, "real-root");
			const linkRoot = join(dir, "link-root");
			mkdirSync(realRoot, { recursive: true });
			symlinkSync(realRoot, linkRoot);
			const realCfgEndingInExec = join(
				realRoot,
				"foo",
				"LocalOperatorComputer",
			);
			const linkCfgEndingInExec = join(
				linkRoot,
				"foo",
				"LocalOperatorComputer",
			);
			const psCalls = [];
			const psCommandStdout = [
				" 4001 /usr/bin/codesign --verify /Users/damian/.local/share/lop/computer/Local Operator Computer.app/Contents/MacOS/LocalOperatorComputer",
				` 4002 /Users/damian/.local/share/lop/computer/Local Operator Computer.app/Contents/MacOS/LocalOperatorComputer --config-dir ${linkCfgEndingInExec} --daemon`,
				` 4003 /Users/damian/My Apps/LocalOperatorComputer --config-dir ${linkCfgEndingInExec}`,
				" 4004 /bin/cp /a/LocalOperatorComputer /b/LocalOperatorComputer",
			].join("\n");
			const psCommStdout = [
				" 4001 /usr/bin/codesign",
				" 4002 /Users/damian/.local/share/lop/computer/Local Operator Computer.app/Contents/MacOS/LocalOperatorComputer",
				" 4003 /Users/damian/My Apps/LocalOperatorComputer",
				" 4004 /bin/cp",
			].join("\n");
			const darwinRun = (cmd, args) => {
				psCalls.push([cmd, ...args]);
				if (args.includes("pid=,comm=")) {
					return { status: 0, stdout: psCommStdout, stderr: "" };
				}
				if (args.includes("pid=,command=")) {
					return { status: 0, stdout: psCommandStdout, stderr: "" };
				}
				return { status: 1, stdout: "", stderr: "unexpected" };
			};
			const darwinMatches = host.findStaleCompanionPidsForConfigDir({
				configDir: realCfgEndingInExec,
				defaultConfigDir,
				home: fakeHome,
				selfPid: 9999,
				platform: "darwin",
				run: darwinRun,
			});
			assert.deepEqual(
				darwinMatches,
				[4002, 4003],
				"darwin ps comm+command must verify basename(comm), slice args cleanly, and canonicalize symlinks",
			);
			assert.equal(
				psCalls.some((c) => c[0] === "/bin/ps" && c.includes("pid=,comm=")),
				true,
				"darwin must query ps -ww -axo pid=,comm=",
			);
			assert.equal(
				psCalls.some((c) => c[0] === "/bin/ps" && c.includes("pid=,command=")),
				true,
				"darwin must query ps -ww -axo pid=,command=",
			);

			// 3b. MINOR-A: darwin MUST fail closed (`[]`) when `ps -ww -axo pid=,comm=` exits non-zero
			//     rather than falling back to command-only regex matching.
			const failCommRun = (_cmd, args) => {
				if (args.includes("pid=,command=")) {
					return { status: 0, stdout: psCommandStdout, stderr: "" };
				}
				if (args.includes("pid=,comm=")) {
					return { status: 1, stdout: "", stderr: "ps comm unavailable" };
				}
				return { status: 1, stdout: "", stderr: "unexpected" };
			};
			assert.deepEqual(
				host.findStaleCompanionPidsForConfigDir({
					configDir: realCfgEndingInExec,
					defaultConfigDir,
					home: fakeHome,
					selfPid: 9999,
					platform: "darwin",
					run: failCommRun,
				}),
				[],
				"darwin must fail closed when ps pid=,comm= exits non-zero",
			);

			// 4. Direct commOutput + psOutput deterministic API rejects non-matching comm even on crafted command.
			assert.deepEqual(
				host.findStaleCompanionPidsForConfigDir({
					configDir: defaultConfigDir,
					defaultConfigDir,
					home: fakeHome,
					selfPid: 9999,
					platform: "darwin",
					psOutput:
						" 4101 /Users/damian/.local/share/lop/computer/Local Operator Computer.app/Contents/MacOS/LocalOperatorComputer --daemon\n",
					commOutput: " 4101 /usr/bin/lldb\n",
				}),
				[],
				"explicit non-matching comm must always reject even if argv[0] spoofs LocalOperatorComputer",
			);

			// 5. MAJOR-2: cross-platform symlink canonicalization (existing AND non-existent nested subdirs).
			const realExistingSubdir = join(realRoot, "existing", "cfg");
			const linkExistingSubdir = join(linkRoot, "existing", "cfg");
			mkdirSync(realExistingSubdir, { recursive: true });
			assert.equal(
				host.canonicalizePath(realExistingSubdir, fakeHome),
				host.canonicalizePath(linkExistingSubdir, fakeHome),
				"existing nested subdir across symlink must canonicalize identically",
			);
			assert.deepEqual(
				host.findStaleCompanionPidsForConfigDir({
					configDir: linkExistingSubdir,
					defaultConfigDir,
					home: fakeHome,
					selfPid: 9999,
					platform: "darwin",
					listProcesses: () => [
						{
							pid: 5101,
							command: `/Users/damian/.local/share/lop/computer/Local Operator Computer.app/Contents/MacOS/LocalOperatorComputer --config-dir ${realExistingSubdir} --daemon`,
						},
					],
				}),
				[5101],
				"symlinked existing configDir must match real-path --config-dir",
			);
			assert.deepEqual(
				host.findStaleCompanionPidsForConfigDir({
					configDir: realExistingSubdir,
					defaultConfigDir,
					home: fakeHome,
					selfPid: 9999,
					platform: "darwin",
					listProcesses: () => [
						{
							pid: 5102,
							command: `/Users/damian/.local/share/lop/computer/Local Operator Computer.app/Contents/MacOS/LocalOperatorComputer --config-dir ${linkExistingSubdir} --daemon`,
						},
					],
				}),
				[5102],
				"real-path existing configDir must match symlinked --config-dir",
			);

			const realMissingSubdir = join(realRoot, "missing", "nested", "dir");
			const linkMissingSubdir = join(linkRoot, "missing", "nested", "dir");
			assert.equal(
				host.canonicalizePath(realMissingSubdir, fakeHome),
				host.canonicalizePath(linkMissingSubdir, fakeHome),
				"non-existent nested subdir across symlink must canonicalize identically",
			);
			assert.deepEqual(
				host.findStaleCompanionPidsForConfigDir({
					configDir: linkMissingSubdir,
					defaultConfigDir,
					home: fakeHome,
					selfPid: 9999,
					platform: "darwin",
					listProcesses: () => [
						{
							pid: 5103,
							command: `/Users/damian/.local/share/lop/computer/Local Operator Computer.app/Contents/MacOS/LocalOperatorComputer --config-dir ${realMissingSubdir} --daemon`,
						},
					],
				}),
				[5103],
				"symlinked non-existent nested configDir must match real-path --config-dir",
			);
			assert.deepEqual(
				host.findStaleCompanionPidsForConfigDir({
					configDir: realMissingSubdir,
					defaultConfigDir,
					home: fakeHome,
					selfPid: 9999,
					platform: "darwin",
					listProcesses: () => [
						{
							pid: 5104,
							command: `/Users/damian/.local/share/lop/computer/Local Operator Computer.app/Contents/MacOS/LocalOperatorComputer --config-dir ${linkMissingSubdir} --daemon`,
						},
					],
				}),
				[5104],
				"real-path non-existent nested configDir must match symlinked --config-dir",
			);

			// Additional macOS-specific `/tmp` <-> `/private/tmp` symlink check.
			if (process.platform === "darwin") {
				const uniqueName = `lo-test-cfg-${process.pid}-${Date.now()}`;
				const tmpNonExistent = `/tmp/${uniqueName}/nested/dir`;
				const privateTmpNonExistent = `/private/tmp/${uniqueName}/nested/dir`;
				assert.equal(
					host.canonicalizePath(tmpNonExistent, fakeHome),
					host.canonicalizePath(privateTmpNonExistent, fakeHome),
				);
				assert.deepEqual(
					host.findStaleCompanionPidsForConfigDir({
						configDir: `/tmp/${uniqueName}`,
						defaultConfigDir,
						home: fakeHome,
						selfPid: 9999,
						platform: "darwin",
						listProcesses: () => [
							{
								pid: 5001,
								command: `/Users/damian/.local/share/lop/computer/Local Operator Computer.app/Contents/MacOS/LocalOperatorComputer --config-dir /private/tmp/${uniqueName} --daemon`,
							},
						],
					}),
					[5001],
					"/tmp/<cfg> must match --config-dir /private/tmp/<cfg>",
				);
				assert.deepEqual(
					host.findStaleCompanionPidsForConfigDir({
						configDir: privateTmpNonExistent,
						defaultConfigDir,
						home: fakeHome,
						selfPid: 9999,
						platform: "darwin",
						listProcesses: () => [
							{
								pid: 5002,
								command: `/Users/damian/.local/share/lop/computer/Local Operator Computer.app/Contents/MacOS/LocalOperatorComputer --config-dir ${tmpNonExistent} --daemon`,
							},
						],
					}),
					[5002],
					"non-existent subdirs under /private/tmp must match /tmp",
				);
			}
		});
	} finally {
		cleanup();
	}
});

test("Wave 1 BLOCKER-2: isolated home + empty env reads ONLY <tempHome>/.local-operator/run/computer-use/host.json and never matches os.homedir()", async () => {
	const { host, cleanup } = await loadModules();
	try {
		await withTempDir(async (dir) => {
			const isolatedHome = join(dir, "isolated-home");
			const isolatedRunDir = join(
				isolatedHome,
				".local-operator",
				"run",
				"computer-use",
			);
			mkdirSync(isolatedRunDir, { recursive: true });

			// When isolatedHome has no host.json, readHostDiscoveryRecord({}, isolatedHome) MUST return null
			// even if the real os.homedir() has a live host.json!
			assert.equal(host.readHostDiscoveryRecord({}, isolatedHome), null);

			// When isolatedHome DOES have a host.json, readHostDiscoveryRecord({}, isolatedHome) reads ONLY it.
			const nowS = Date.now() / 1000;
			const isoRecord = {
				host: "computer",
				proto: 1,
				instance_id: "inst-isolated-home",
				pid: 6060,
				port: 51234,
				session_key: "b".repeat(64),
				platform: "darwin",
				arch: "arm64",
				app_version: "0.79.30",
				bundle_id: "com.local-operator.computer",
				started_at: nowS,
				heartbeat_at: nowS,
				capabilities: ["ax", "hud", "voice"],
			};
			writeFileSync(
				join(isolatedRunDir, "host.json"),
				JSON.stringify(isoRecord),
				{ mode: 0o600 },
			);
			const loaded = host.readHostDiscoveryRecord({}, isolatedHome);
			assert.equal(loaded?.instance_id, "inst-isolated-home");
			assert.equal(loaded?.pid, 6060);

			// ComputerHostManager.start() with isolated home and NO LOCAL_OPERATOR_CONFIG_DIR
			// must NEVER read os.homedir()'s host.json or signal a live os.homedir() companion PID.
			rmSync(join(isolatedRunDir, "host.json"), { force: true });
			const bundleSrc = join(dir, "Local Operator Computer.app");
			const execDir = join(bundleSrc, "Contents", "MacOS");
			mkdirSync(execDir, { recursive: true });
			writeFileSync(join(execDir, "LocalOperatorComputer"), "#!/bin/sh\n", {
				mode: 0o755,
			});
			const realHostRecord = host.readHostDiscoveryRecord({}, homedir());
			const hostHomePid = realHostRecord?.pid ?? 77777;
			const killedPids = [];
			const manager = new host.ComputerHostManager({
				isPackaged: false,
				platform: "darwin",
				arch: "arm64",
				appRoot: REPO_ROOT,
				resourcesPath: join(REPO_ROOT, "resources"),
				appVersion: "0.79.30",
				home: isolatedHome,
				env: {
					LOCAL_OPERATOR_COMPUTER_BIN: bundleSrc,
				},
				listProcesses: () => [
					{
						pid: hostHomePid,
						comm: "/Users/damian/.local/share/lop/computer/Local Operator Computer.app/Contents/MacOS/LocalOperatorComputer",
						command: `/Users/damian/.local/share/lop/computer/Local Operator Computer.app/Contents/MacOS/LocalOperatorComputer --config-dir ${join(homedir(), ".local-operator")} --daemon`,
					},
				],
				killProcess: (pid) => {
					killedPids.push(pid);
				},
				isProcessAliveImpl: () => false,
				spawnImpl: () => {
					const child = new EventEmitter();
					child.stderr = new EventEmitter();
					queueMicrotask(() => child.emit("exit", 1, null));
					return child;
				},
				log: { info: () => {}, warn: () => {}, error: () => {} },
			});
			await manager.start();
			assert.deepEqual(
				killedPids,
				[],
				"isolated home must NEVER signal a companion running under os.homedir()",
			);
		});
	} finally {
		cleanup();
	}
});

test("Wave 1 MAJOR-1 + MINOR-2: ComputerHostManager.start() defers launch on active external lease & willMacosCompanionRestage returns false on bad source codesign", async () => {
	const { host, cleanup } = await loadModules();
	try {
		await withTempDir(async (dir) => {
			const fakeHome = join(dir, "home");
			const cfgDir = join(dir, "lease-cfg");
			const runDir = join(cfgDir, "run", "computer-use");
			mkdirSync(runDir, { recursive: true });

			const bundleSrc = join(dir, "Local Operator Computer.app");
			const execDir = join(bundleSrc, "Contents", "MacOS");
			mkdirSync(execDir, { recursive: true });
			writeFileSync(join(execDir, "LocalOperatorComputer"), "#!/bin/sh\n", {
				mode: 0o755,
			});

			// Pre-stage matching version so bundleWillUpdate === false.
			host.stageMacosCompanion({
				bundledAppPath: bundleSrc,
				appVersion: "0.79.30",
				home: fakeHome,
				requireSignature: false,
			});

			const nowS = Date.now() / 1000;
			const hostRecord = {
				host: "computer",
				proto: 1,
				instance_id: "inst-active-ext-lease",
				pid: 8081,
				port: 51881,
				session_key: "c".repeat(64),
				platform: "darwin",
				arch: "arm64",
				app_version: "0.79.30",
				bundle_id: "com.local-operator.computer",
				started_at: nowS,
				heartbeat_at: nowS,
				capabilities: ["ax", "hud", "voice"],
			};
			writeFileSync(join(runDir, "host.json"), JSON.stringify(hostRecord), {
				mode: 0o600,
			});

			const infoLogs = [];
			const killed = [];
			let spawnCalls = 0;
			const observedStatusCalls = [];

			const manager = new host.ComputerHostManager({
				isPackaged: false,
				platform: "darwin",
				arch: "arm64",
				appRoot: REPO_ROOT,
				resourcesPath: join(REPO_ROOT, "resources"),
				appVersion: "0.79.30",
				home: fakeHome,
				env: {
					LOCAL_OPERATOR_CONFIG_DIR: cfgDir,
					LOCAL_OPERATOR_COMPUTER_BIN: bundleSrc,
				},
				listProcesses: () => [
					{
						pid: 8081,
						comm: "/Users/damian/.local/share/lop/computer/Local Operator Computer.app/Contents/MacOS/LocalOperatorComputer",
						command: `/Users/damian/.local/share/lop/computer/Local Operator Computer.app/Contents/MacOS/LocalOperatorComputer --config-dir ${cfgDir} --daemon`,
					},
				],
				fetchImpl: async (url, init) => {
					observedStatusCalls.push({ url, init });
					assert.equal(init.method, "POST");
					assert.equal(
						getHeaderCaseInsensitive(init.headers, RE_INSTANCE_ID_HEADER),
						hostRecord.instance_id,
					);
					assert.equal(
						getHeaderCaseInsensitive(init.headers, RE_SESSION_KEY_HEADER),
						hostRecord.session_key,
					);
					return new Response(
						JSON.stringify({
							proto: 1,
							instance_id: hostRecord.instance_id,
							request_id: JSON.parse(init.body).request_id,
							ok: true,
							result: {
								platform: "darwin",
								arch: "arm64",
								app_version: "0.79.30",
								capabilities: ["ax", "hud", "voice"],
								permissions: {
									accessibility: "granted",
									screen_recording: "granted",
									microphone: "granted",
									input: "granted",
								},
								frontmost_app_id: "com.apple.Terminal",
								displays: [],
								active_lease: { session_id: "cli-agent-session-42" },
								listening: false,
								capture_tier: 0,
							},
						}),
						{ status: 200, headers: { "content-type": "application/json" } },
					);
				},
				killProcess: (pid, sig) => killed.push({ pid, sig }),
				isProcessAliveImpl: () => true,
				spawnImpl: () => {
					spawnCalls += 1;
					throw new Error(
						"spawnCompanion must NOT run when external lease is active",
					);
				},
				log: {
					info: (msg) => infoLogs.push(msg),
					warn: () => {},
					error: () => {},
				},
			});

			const started = await manager.start();
			assert.equal(started, false);
			assert.equal(spawnCalls, 0, "must NOT spawn replacement companion");
			assert.deepEqual(killed, [], "must NOT kill external lease holder");
			assert.equal(
				infoLogs.some((m) => RE_DEFERRING_LAUNCH.test(m)),
				true,
				"must log deferral message",
			);
			assert.equal(
				observedStatusCalls.length >= 2,
				true,
				"must query POST /status for lease check and read-only status refresh",
			);
			const snap = manager.getStatusSnapshot();
			assert.equal(snap.running, true);
			assert.equal(snap.activeLeaseSessionId, "cli-agent-session-42");
			// Preserve M6/SEC-3 strict ownership: ownedInstanceId stays null -> postDirectControl refuses host_unowned.
			const directRes = await manager.postDirectControl("/hud/dismiss", {});
			assert.equal(directRes.ok, false);
			assert.equal(directRes.code, "host_unowned");

			// MINOR-2: willMacosCompanionRestage MUST return false when source bundle fails codesign,
			// both when a staged bundle already exists and when no staged bundle exists yet.
			const failCodesign = () => ({
				status: 1,
				stdout: "",
				stderr: "code object is not signed at all",
			});
			assert.equal(
				host.willMacosCompanionRestage({
					bundledAppPath: bundleSrc,
					appVersion: "0.79.30",
					home: fakeHome,
					run: failCodesign,
					requireSignature: true,
				}),
				false,
				"willMacosCompanionRestage must return false when source codesign fails (staged bundle present)",
			);
			assert.equal(
				host.willMacosCompanionRestage({
					bundledAppPath: bundleSrc,
					appVersion: "0.79.30",
					home: join(dir, "fresh-unstaged-home"),
					run: failCodesign,
					requireSignature: true,
				}),
				false,
				"willMacosCompanionRestage must return false when source codesign fails (no staged bundle yet)",
			);
		});
	} finally {
		cleanup();
	}
});

test("Round 2 BLOCKER-2: no---config-dir live host daemon is NEVER matched/killed under isolated home + empty env (ps eww, resolveProcessEnv, unreadable env)", async () => {
	const { host, cleanup } = await loadModules();
	try {
		await withTempDir(async (dir) => {
			const isolatedHome = join(dir, "iso-home");
			const isolatedConfigDir = join(isolatedHome, ".local-operator");
			const otherConfigDir = join(dir, "other-cfg");
			mkdirSync(join(isolatedConfigDir, "run", "computer-use"), {
				recursive: true,
			});

			const daemonBin =
				"/Users/real-operator/.local/share/lop/computer/Local Operator Computer.app/Contents/MacOS/LocalOperatorComputer";
			const daemonCmd = `${daemonBin} --daemon`;

			// 1. Pure parsePsEwwEnv unit checks (including spaces in env values and failure modes).
			const ewwWithSpaces = `${daemonCmd} OSLogRateLimit=64 LO_UPDATE_INSTALLER_STATE=/Users/real-operator/Library/Application Support/Local Operator/state.plist HOME=/Users/real-operator LOCAL_OPERATOR_CONFIG_DIR=/Users/real-operator/My Config Dir/lop EMPTY_VAR= PATH=/usr/bin:/bin\n`;
			assert.deepEqual(host.parsePsEwwEnv(ewwWithSpaces, daemonCmd), {
				HOME: "/Users/real-operator",
				LOCAL_OPERATOR_CONFIG_DIR: "/Users/real-operator/My Config Dir/lop",
			});
			assert.deepEqual(
				host.parsePsEwwEnv(`${daemonCmd} PATH=/usr/bin USER=real`, daemonCmd),
				{},
				"valid env tail without HOME/LOCAL_OPERATOR_CONFIG_DIR returns empty object (non-null)",
			);
			assert.equal(
				host.parsePsEwwEnv(`${daemonCmd}\n`, daemonCmd),
				null,
				"ps eww without env tail returns null",
			);
			assert.equal(
				host.parsePsEwwEnv("", daemonCmd),
				null,
				"empty ps eww stdout returns null",
			);
			assert.equal(
				host.parsePsEwwEnv(
					"/usr/bin/other-binary --daemon HOME=/Users/real-operator",
					daemonCmd,
				),
				null,
				"mismatched command prefix (PID reuse) returns null",
			);

			// 2. Mocked `ps eww` via `run`:
			//    - PID 7001: live host daemon under HOME=/Users/real-operator (no --config-dir) -> MUST NOT match
			//    - PID 7002: unreadable env (ps eww exits 1) -> MUST fail closed and NOT match
			//    - PID 7003: unreadable env (ps eww prints command with no env tail) -> MUST fail closed and NOT match
			//    - PID 7004: daemon under HOME=<isolatedHome> -> MUST match
			//    - PID 7005: daemon under HOME=/Users/real-operator + LOCAL_OPERATOR_CONFIG_DIR=<isolatedConfigDir> -> MUST match
			//    - PID 7006: daemon under HOME=<isolatedHome> + LOCAL_OPERATOR_CONFIG_DIR=<otherConfigDir> -> MUST NOT match
			const psCommandStdout = [
				` 7001 ${daemonCmd}`,
				` 7002 ${daemonCmd}`,
				` 7003 ${daemonCmd}`,
				` 7004 ${daemonCmd}`,
				` 7005 ${daemonCmd}`,
				` 7006 ${daemonCmd}`,
			].join("\n");
			const psCommStdout = [
				` 7001 ${daemonBin}`,
				` 7002 ${daemonBin}`,
				` 7003 ${daemonBin}`,
				` 7004 ${daemonBin}`,
				` 7005 ${daemonBin}`,
				` 7006 ${daemonBin}`,
			].join("\n");
			const ewwQueries = [];
			const mockRun = (_cmd, args) => {
				if (args.includes("pid=,command=")) {
					return { status: 0, stdout: psCommandStdout, stderr: "" };
				}
				if (args.includes("pid=,comm=")) {
					return { status: 0, stdout: psCommStdout, stderr: "" };
				}
				if (args[0] === "eww" && args[1] === "-p") {
					const pid = args[2];
					ewwQueries.push(pid);
					if (pid === "7001") {
						return {
							status: 0,
							stdout: `${daemonCmd} OSLogRateLimit=64 HOME=/Users/real-operator PATH=/usr/bin\n`,
							stderr: "",
						};
					}
					if (pid === "7002") {
						return { status: 1, stdout: "", stderr: "permission denied" };
					}
					if (pid === "7003") {
						return { status: 0, stdout: `${daemonCmd}\n`, stderr: "" };
					}
					if (pid === "7004") {
						return {
							status: 0,
							stdout: `${daemonCmd} HOME=${isolatedHome} PATH=/usr/bin\n`,
							stderr: "",
						};
					}
					if (pid === "7005") {
						return {
							status: 0,
							stdout: `${daemonCmd} HOME=/Users/real-operator LOCAL_OPERATOR_CONFIG_DIR=${isolatedConfigDir}\n`,
							stderr: "",
						};
					}
					if (pid === "7006") {
						return {
							status: 0,
							stdout: `${daemonCmd} HOME=${isolatedHome} LOCAL_OPERATOR_CONFIG_DIR=${otherConfigDir}\n`,
							stderr: "",
						};
					}
				}
				return { status: 1, stdout: "", stderr: "unexpected" };
			};
			assert.deepEqual(
				host.findStaleCompanionPidsForConfigDir({
					configDir: isolatedConfigDir,
					defaultConfigDir: isolatedConfigDir,
					home: isolatedHome,
					selfPid: 9999,
					platform: "darwin",
					run: mockRun,
				}),
				[7004, 7005],
				"ps eww env verification must reject live host daemon (7001), unreadable env (7002/7003), and other LOCAL_OPERATOR_CONFIG_DIR (7006), while matching HOME/LOCAL_OPERATOR_CONFIG_DIR for isolatedConfigDir (7004/7005)",
			);
			assert.deepEqual(
				ewwQueries.sort(),
				["7001", "7002", "7003", "7004", "7005", "7006"],
				"ps eww must be queried per no---config-dir candidate PID",
			);

			// 3. `resolveProcessEnv` + synthetic `listProcesses` under isolated home:
			//    live host daemon (`HOME=/Users/real-operator`) and unreadable (`null`) return `[]`;
			//    matching `HOME` or `LOCAL_OPERATOR_CONFIG_DIR` IS matched.
			const noCfgEntries = [
				{ pid: 7101, comm: daemonBin, command: daemonCmd },
				{ pid: 7102, comm: daemonBin, command: daemonCmd },
			];
			assert.deepEqual(
				host.findStaleCompanionPidsForConfigDir({
					configDir: isolatedConfigDir,
					defaultConfigDir: isolatedConfigDir,
					home: isolatedHome,
					selfPid: 9999,
					platform: "darwin",
					listProcesses: () => noCfgEntries,
					resolveProcessEnv: (pid) =>
						pid === 7101 ? { HOME: "/Users/real-operator" } : null,
				}),
				[],
				"resolveProcessEnv must reject other-HOME daemon and fail closed on unreadable env",
			);
			assert.deepEqual(
				host.findStaleCompanionPidsForConfigDir({
					configDir: isolatedConfigDir,
					defaultConfigDir: isolatedConfigDir,
					home: isolatedHome,
					selfPid: 9999,
					platform: "darwin",
					listProcesses: () => noCfgEntries,
					resolveProcessEnv: (pid) =>
						pid === 7101
							? { HOME: isolatedHome }
							: {
									HOME: "/Users/real-operator",
									LOCAL_OPERATOR_CONFIG_DIR: isolatedConfigDir,
								},
				}),
				[7101, 7102],
				"resolveProcessEnv must match both HOME=<isoHome> and LOCAL_OPERATOR_CONFIG_DIR=<isoConfigDir>",
			);

			// 4. Real OS user default `~/.local-operator` STILL matches an unreadable-env no---config-dir daemon
			//    (preserves production cleanup if `ps eww` is unavailable for the real user's default config dir).
			const osRealHome = userInfo().homedir;
			const osDefaultConfigDir = join(osRealHome, ".local-operator");
			assert.deepEqual(
				host.findStaleCompanionPidsForConfigDir({
					configDir: osDefaultConfigDir,
					defaultConfigDir: osDefaultConfigDir,
					home: osRealHome,
					selfPid: 9999,
					platform: "darwin",
					listProcesses: () => [
						{ pid: 7201, comm: daemonBin, command: daemonCmd },
					],
					resolveProcessEnv: () => null,
				}),
				[7201],
				"real OS default configDir preserves match when candidate env is unreadable",
			);

			// 5. End-to-end ComputerHostManager.start() with isolated home + empty env (no LOCAL_OPERATOR_CONFIG_DIR)
			//    must NEVER signal a no---config-dir live host daemon (whether real-operator HOME or unreadable env).
			const bundleSrc = join(dir, "Local Operator Computer.app");
			const execDir = join(bundleSrc, "Contents", "MacOS");
			mkdirSync(execDir, { recursive: true });
			writeFileSync(join(execDir, "LocalOperatorComputer"), "#!/bin/sh\n", {
				mode: 0o755,
			});
			const killedPids = [];
			const manager = new host.ComputerHostManager({
				isPackaged: false,
				platform: "darwin",
				arch: "arm64",
				appRoot: REPO_ROOT,
				resourcesPath: join(REPO_ROOT, "resources"),
				appVersion: "0.79.30",
				home: isolatedHome,
				env: {
					LOCAL_OPERATOR_COMPUTER_BIN: bundleSrc,
				},
				listProcesses: () => [
					{ pid: 76731, comm: daemonBin, command: daemonCmd },
					{ pid: 76732, comm: daemonBin, command: daemonCmd },
				],
				resolveProcessEnv: (pid) =>
					pid === 76731 ? { HOME: "/Users/real-operator" } : null,
				killProcess: (pid) => {
					killedPids.push(pid);
				},
				isProcessAliveImpl: () => false,
				spawnImpl: () => {
					const child = new EventEmitter();
					child.stderr = new EventEmitter();
					queueMicrotask(() => child.emit("exit", 1, null));
					return child;
				},
				log: { info: () => {}, warn: () => {}, error: () => {} },
			});
			await manager.start();
			assert.deepEqual(
				killedPids,
				[],
				"ComputerHostManager.start() with isolated home + empty env must NEVER kill no---config-dir live host daemons",
			);
		});
	} finally {
		cleanup();
	}
});

test("Skydive-parity: speech-onset desktop prewarm (debounced 1.5s, 404-tolerant) and active-worker progress passes through barge-in fence", async () => {
	const { host, cleanup } = await loadModules();
	const dir = mkdtempSync(join(tmpdir(), "lop-prewarm-worker-"));
	let backendServer = null;
	let manager = null;
	try {
		const desktopPrewarms = [];
		backendServer = createServer((req, res) => {
			const chunks = [];
			req.on("data", (c) => chunks.push(c));
			req.on("end", () => {
				if (
					req.method === "POST" &&
					req.url === "/v1/desktop/computer/prewarm"
				) {
					desktopPrewarms.push({
						auth: req.headers.authorization,
						body: Buffer.concat(chunks).toString("utf8"),
					});
					// Return 404 to verify older Core builds are tolerated silently.
					res.writeHead(404, { "content-type": "application/json" });
					res.end(JSON.stringify({ detail: "Not Found" }));
					return;
				}
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ result: { ok: true } }));
			});
		});
		await new Promise((ok) => backendServer.listen(0, "127.0.0.1", ok));
		const backendUrl = `http://127.0.0.1:${backendServer.address().port}`;

		manager = new host.ComputerHostManager({
			isPackaged: false,
			platform: "linux",
			arch: process.arch,
			appRoot: REPO_ROOT,
			resourcesPath: join(REPO_ROOT, "resources"),
			appVersion: "0.79.30",
			home: dir,
			env: { LOCAL_OPERATOR_CONFIG_DIR: join(dir, "config") },
			getBackendRelay: () => ({
				url: backendUrl,
				token: "prewarm-tok",
			}),
			getActiveSessionId: () => null,
			log: { info: () => {}, warn: () => {}, error: () => {} },
		});
		manager.ownedInstanceId = "test-owned-prewarm";

		// 1. voice_onset triggers POST /v1/desktop/computer/prewarm once and debounces rapid repeats.
		manager.handleDirectEvent({
			seq: 1,
			kind: "voice_onset",
			request_id: "77777777-7777-4777-8777-777777777701",
			binding_id: "prewarm-bind",
			text: null,
			audio_b64: null,
			sample_rate: null,
			reason: null,
			shortcut: null,
			delivery_count: null,
			timestamp: Date.now() / 1000,
		});
		await waitUntil(
			() => desktopPrewarms.length === 1,
			2_000,
			"voice_onset fires POST /v1/desktop/computer/prewarm",
		);
		assert.equal(desktopPrewarms[0].auth, "Bearer prewarm-tok");

		manager.handleDirectEvent({
			seq: 2,
			kind: "voice_onset",
			request_id: "77777777-7777-4777-8777-777777777702",
			binding_id: "prewarm-bind",
			text: null,
			audio_b64: null,
			sample_rate: null,
			reason: null,
			shortcut: null,
			delivery_count: null,
			timestamp: Date.now() / 1000,
		});
		await new Promise((r) => setTimeout(r, 40));
		assert.equal(
			desktopPrewarms.length,
			1,
			"desktop prewarm must be debounced within 1.5 s window",
		);

		// Reset debounce window and verify Stage B `speech_detected` also triggers desktop prewarm.
		manager.lastDesktopPrewarmAtMs = 0;
		manager.triggerDesktopComputerPrewarm();
		await waitUntil(
			() => desktopPrewarms.length === 2,
			2_000,
			"prewarm fires again once debounce window elapses",
		);

		// 2. While a ComputerUseWorker is active, non-terminal worker HUD progress
		//    passes through the barge-in fence instead of hiding worker updates.
		const stream = manager.sessionStream;
		const receivedHuds = [];
		const ac = new AbortController();
		const relay = { url: backendUrl, token: "prewarm-tok" };
		const fakeLease = {
			key: "prewarm-lease-key",
			rootKey: "prewarm-root",
			revision: 1,
			sessionId: "sess-prewarm-worker",
			baselineAssistantIds: new Set(),
			relay,
		};
		stream.connected = true;
		stream.attachedLease = fakeLease;
		stream.attachedRelay = relay;
		const observePromise = stream.observeTurn({
			lease: fakeLease,
			relay,
			requestId: "req-prewarm-worker-1",
			baselineAssistantIds: new Set(),
			signal: ac.signal,
			userPrompt: "Edit video",
			onHudDisplay: (ev) => receivedHuds.push(ev),
		});
		const feed = async (...events) =>
			stream.drainSseBuffer(
				events
					.map(
						(payload) =>
							`data: ${JSON.stringify({ type: "event", payload })}\n\n`,
					)
					.join(""),
				fakeLease,
				(rest) => assert.equal(rest, ""),
			);
		// Start active worker + fence for barge-in speech.
		await feed({ type: "computer_worker_started", worker_id: "cw_live_1" });
		assert.equal(stream.activeWorkerId, "cw_live_1");
		stream.fenceForBargeIn();

		// Non-terminal acting update MUST display immediately during active worker barge-in.
		await feed({
			type: "computer_hud_display",
			text: "Trimming clip in CapCut",
			state: "acting",
			generation: 1,
			hud_seq: 1,
			source: "system2",
		});
		assert.equal(receivedHuds.length, 1);
		assert.equal(receivedHuds[0].text, "Trimming clip in CapCut");
		assert.equal(receivedHuds[0].state, "acting");

		// Terminal frame still respects barge-in hold until fence releases.
		await feed({
			type: "computer_hud_display",
			text: "Finished clip",
			state: "done",
			generation: 1,
			hud_seq: 2,
			source: "system2",
		});
		assert.equal(
			receivedHuds.length,
			1,
			"terminal HUD frame stays held until barge-in fence releases",
		);
		stream.releaseBargeInFence();
		assert.equal(receivedHuds.length, 2);
		assert.equal(receivedHuds[1].state, "done");

		// Cleanly finish observer.
		stream.advanceTurnSequence();
		ac.abort();
		await observePromise;
	} finally {
		await manager?.stop().catch(() => {});
		if (backendServer) {
			await new Promise((ok) => backendServer.close(ok));
		}
		rmSync(dir, { recursive: true, force: true });
		cleanup();
	}
});

test("D1 & R-MINOR-4: ComputerTurnDispatcher keeps live active-worker HUD progress visible during barge-in without TTS or stale heldHudDisplay replay, and prefers Core admission request_id for Stage B steer_id", async (t) => {
	const r = await admissionRig(t);
	const { stream, dispatcher, feed, bound } = r;
	const { deps } = dispatcher;
	const displayed = [];
	const spoken = [];
	const steerRequests = [];

	deps.displayHud = async (_bindingId, _messageId, text, _requestId, state) => {
		displayed.push({ text, state });
		return { displayed: true };
	};
	deps.requestServerVoiceSpeak = async (_relay, _sessionId, messageId) => {
		spoken.push(messageId);
	};
	deps.getFetch = () => async (url, init) => {
		const urlStr = String(url);
		if (
			urlStr.includes("/v1/desktop/computer/workers/") &&
			urlStr.endsWith("/steer")
		) {
			steerRequests.push(JSON.parse(init.body));
			return Response.json({ ok: true });
		}
		return Response.json({ request_id: "req_initial" });
	};

	// Launch a live direct turn so ComputerTurnDispatcher is actively observing SSE.
	dispatcher.dispatchDirectSubmit("b", "req_initial", "ack_1", "Edit video");
	await drainAdmission();

	// 1. Fence barge-in BEFORE worker starts and emit an older pre-worker HUD frame (populates heldHudDisplay).
	dispatcher.markBargeInPending("b");
	await feed({
		type: "computer_hud_display",
		text: "Old pre-worker step",
		state: "working",
		speak: true,
		message_id: "msg_old",
		generation: 1,
		hud_seq: 1,
		source: "system2",
	});
	await drainAdmission();
	assert.equal(
		displayed.length,
		0,
		"pre-worker HUD frame must stay held behind barge-in fence",
	);

	// 2. Worker starts while user is speaking a non-stopping steer.
	await feed({ type: "computer_worker_started", worker_id: "cw_live_steer" });
	assert.equal(stream.activeWorkerId, "cw_live_steer");

	// 3. Non-terminal active-worker HUD frame MUST pass through ComputerTurnDispatcher immediately,
	//    MUST NOT trigger TTS while barge-in is pending, and MUST clear stale heldHudDisplay.
	await feed({
		type: "computer_hud_display",
		text: "Trimming clip in CapCut",
		state: "acting",
		speak: true,
		message_id: "msg_acting",
		generation: 1,
		hud_seq: 2,
		source: "system2",
	});
	await drainAdmission();
	assert.deepEqual(displayed, [
		{ text: "Trimming clip in CapCut", state: "streaming" },
	]);
	assert.deepEqual(
		spoken,
		[],
		"TTS must remain suppressed while barge-in speech is pending",
	);

	// 4. Releasing barge-in (e.g., bystander / non-stopping) MUST NOT replay the older pre-worker held frame!
	dispatcher.releaseBargeInPending("b");
	await drainAdmission();
	assert.deepEqual(
		displayed,
		[{ text: "Trimming clip in CapCut", state: "streaming" }],
		"stale pre-worker heldHudDisplay must not overwrite newer live worker progress on releaseBargeInFence",
	);

	// 5. Re-fence barge-in and verify terminal HUD frame stays held until release, then replays!
	dispatcher.markBargeInPending("b");
	await feed({
		type: "computer_hud_display",
		text: "Finished clip",
		state: "done",
		speak: false,
		generation: 1,
		hud_seq: 3,
		source: "system2",
	});
	await drainAdmission();
	assert.equal(
		displayed.length,
		1,
		"terminal HUD frame must remain held during barge-in even with active worker",
	);
	dispatcher.releaseBargeInPending("b");
	await drainAdmission();
	assert.deepEqual(displayed, [
		{ text: "Trimming clip in CapCut", state: "streaming" },
		{ text: "Finished clip", state: undefined },
	]);

	// 6. R-MINOR-4: Stage B live transcript admitted prefers Core's admission.request_id for backup steer_id.
	dispatcher.dispatchLiveTranscriptAdmitted("b", bound, {
		type: "transcript.admitted",
		segment_seq: 1,
		text: "Keep the intro music",
		path: "live",
		admission: { request_id: "core_admitted_req_42" },
	});
	await drainAdmission();
	assert.equal(steerRequests.length, 1);
	assert.equal(steerRequests[0].steer_id, "core_admitted_req_42");
	assert.equal(steerRequests[0].instruction, "Keep the intro music");

	dispatcher.abortAll();
});

test("crash auto-recovery: unexpected companion death without restart-intent.json self-heals with bounded backoff", async () => {
	const { host, cleanup } = await loadModules();
	let manager = null;
	try {
		assert.deepEqual(
			host.CRASH_RECOVERY_BACKOFF_MS,
			[500, 1_500, 3_000],
			"Production default backoff must be 500ms -> 1500ms -> 3000ms",
		);
		assert.equal(
			host.CRASH_RECOVERY_WINDOW_MS,
			60_000,
			"Production default sliding crash window must be 60s",
		);

		await withTempDir(async (dir) => {
			const configDir = join(dir, "config");
			const runDir = join(configDir, "run", "computer-use");
			mkdirSync(runDir, { recursive: true });
			const logFile = join(dir, "crash-recovery-boots.ndjson");
			const counterFile = join(dir, "boot-count.txt");
			const warnLogs = [];

			const fakeCompPath = join(dir, "fake-crash-once-companion.mjs");
			writeFileSync(
				fakeCompPath,
				`#!${process.execPath}
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

const configDir = process.env.LOCAL_OPERATOR_CONFIG_DIR;
const runDir = join(configDir, "run", "computer-use");
mkdirSync(runDir, { recursive: true });
const controlKey = process.env.LOCAL_OPERATOR_COMPUTER_CONTROL_KEY || "";
const instanceId = randomUUID();
const sessionKey = "e".repeat(64);
const logFile = ${JSON.stringify(logFile)};
const counterFile = ${JSON.stringify(counterFile)};
const bootNum = (existsSync(counterFile) ? Number(readFileSync(counterFile, "utf8")) : 0) + 1;
writeFileSync(counterFile, String(bootNum), "utf8");
appendFileSync(logFile, JSON.stringify({ bootNum, instanceId, controlKey, ts: Date.now() }) + "\\n");

let crashArmed = false;
function scheduleSimulatedCrash() {
  if (crashArmed || bootNum !== 1) return;
  crashArmed = true;
  setTimeout(() => {
    try { rmSync(join(runDir, "host.json"), { force: true }); } catch {}
    process.exit(133);
  }, 40);
}

const server = createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const raw = Buffer.concat(chunks).toString("utf8");
    const env = raw ? JSON.parse(raw) : {};
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, ready: true, proto: 1, instance_id: instanceId, platform: process.platform, arch: process.arch, app_version: "0.80.7", capabilities: ["ax", "hud", "voice"] }));
      return;
    }
    if (req.url === "/status") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        proto: 1, instance_id: instanceId, request_id: env.request_id || "r", ok: true,
        result: {
          platform: process.platform, arch: process.arch, app_version: "0.80.7",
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
      // Trigger unexpected crash after startup finishes (no restart-intent.json!).
      scheduleSimulatedCrash();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ proto: 1, instance_id: instanceId, request_id: env.request_id || "r", ok: true, result: { ok: true } }));
  });
});

process.on("SIGTERM", () => {
  server.closeAllConnections?.();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 50).unref();
});

server.listen(0, "127.0.0.1", () => {
  writeFileSync(join(runDir, "host.json"), JSON.stringify({
    host: "computer", proto: 1, instance_id: instanceId, pid: process.pid,
    port: server.address().port, session_key: sessionKey,
    platform: process.platform, arch: process.arch, app_version: "0.80.7",
    bundle_id: "com.local-operator.computer", started_at: Date.now() / 1000,
    heartbeat_at: Date.now() / 1000, capabilities: ["ax", "hud", "voice"],
  }));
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
				appVersion: "0.80.7",
				home: dir,
				env: {
					LOCAL_OPERATOR_CONFIG_DIR: configDir,
					LOCAL_OPERATOR_COMPUTER_BIN: fakeCompPath,
				},
				crashRecoveryBackoffMs: [80, 160, 240],
				log: {
					info: () => {},
					warn: (msg) => warnLogs.push(msg),
					error: () => {},
				},
			});

			assert.equal(await manager.start(), true);
			const firstInstanceId = manager.getStatusSnapshot().instanceId;

			await waitUntil(
				() => {
					const snap = manager.getStatusSnapshot();
					return Boolean(
						snap.running &&
							snap.instanceId &&
							snap.instanceId !== firstInstanceId,
					);
				},
				5_000,
				"unexpected crash auto-recovery respawn",
			);

			const boots = readFileSync(logFile, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
			assert.equal(
				boots.length,
				2,
				"Must auto-recover with exactly one respawn",
			);
			assert.equal(
				boots[0].controlKey,
				boots[1].controlKey,
				"Auto-recovered companion must preserve private controlKey",
			);
			assert.ok(
				warnLogs.some((msg) => msg.includes("auto-recovery 1/3 in 80ms")),
				`Expected backoff recovery log, got: ${JSON.stringify(warnLogs)}`,
			);
		});
	} finally {
		if (manager) await manager.stop({ force: true });
		cleanup();
	}
});

test("crash auto-recovery: crash loop caps at 3 attempts within 60s window and stops respawning", async () => {
	const { host, cleanup } = await loadModules();
	let manager = null;
	try {
		await withTempDir(async (dir) => {
			const configDir = join(dir, "config");
			const runDir = join(configDir, "run", "computer-use");
			mkdirSync(runDir, { recursive: true });
			const logFile = join(dir, "crash-loop-boots.ndjson");
			const warnLogs = [];

			const fakeCompPath = join(dir, "fake-crash-loop-companion.mjs");
			writeFileSync(
				fakeCompPath,
				`#!${process.execPath}
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

const configDir = process.env.LOCAL_OPERATOR_CONFIG_DIR;
const runDir = join(configDir, "run", "computer-use");
mkdirSync(runDir, { recursive: true });
const instanceId = randomUUID();
const sessionKey = "f".repeat(64);
const logFile = ${JSON.stringify(logFile)};
appendFileSync(logFile, JSON.stringify({ instanceId, ts: Date.now() }) + "\\n");

let crashArmed = false;
function scheduleSimulatedCrash() {
  if (crashArmed) return;
  crashArmed = true;
  setTimeout(() => {
    try { rmSync(join(runDir, "host.json"), { force: true }); } catch {}
    process.exit(133);
  }, 40);
}

const server = createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const raw = Buffer.concat(chunks).toString("utf8");
    const env = raw ? JSON.parse(raw) : {};
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, ready: true, proto: 1, instance_id: instanceId, platform: process.platform, arch: process.arch, app_version: "0.80.7", capabilities: ["ax", "hud", "voice"] }));
      return;
    }
    if (req.url === "/status") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        proto: 1, instance_id: instanceId, request_id: env.request_id || "r", ok: true,
        result: {
          platform: process.platform, arch: process.arch, app_version: "0.80.7",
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
      // Crash deterministically once startup has reached direct event polling.
      scheduleSimulatedCrash();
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
    platform: process.platform, arch: process.arch, app_version: "0.80.7",
    bundle_id: "com.local-operator.computer", started_at: Date.now() / 1000,
    heartbeat_at: Date.now() / 1000, capabilities: ["ax", "hud", "voice"],
  }));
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
				appVersion: "0.80.7",
				home: dir,
				env: {
					LOCAL_OPERATOR_CONFIG_DIR: configDir,
					LOCAL_OPERATOR_COMPUTER_BIN: fakeCompPath,
				},
				crashRecoveryBackoffMs: [30, 60, 90],
				crashRecoveryWindowMs: 60_000,
				log: {
					info: () => {},
					warn: (msg) => warnLogs.push(msg),
					error: () => {},
				},
			});

			assert.equal(await manager.start(), true);

			await waitUntil(
				() => warnLogs.some((msg) => msg.includes("stopping auto-recovery")),
				20_000,
				"crash loop hits 3-attempt cap and stops respawning",
			);

			// Grace period proving no 5th spawn fires after the cap is hit.
			await new Promise((r) => setTimeout(r, 250));

			const boots = readFileSync(logFile, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
			assert.equal(
				boots.length,
				4,
				"Initial boot + max 3 recovery respawns = 4 total boots",
			);
			assert.equal(manager.getStatusSnapshot().running, false);
			assert.ok(
				warnLogs.some((msg) => msg.includes("auto-recovery 1/3 in 30ms")),
			);
			assert.ok(
				warnLogs.some((msg) => msg.includes("auto-recovery 2/3 in 60ms")),
			);
			assert.ok(
				warnLogs.some((msg) => msg.includes("auto-recovery 3/3 in 90ms")),
			);
			assert.ok(
				warnLogs.some((msg) => msg.includes("3/3 restarts within 60s")),
				`Expected cap warning, got: ${JSON.stringify(warnLogs)}`,
			);
		});
	} finally {
		if (manager) await manager.stop({ force: true });
		cleanup();
	}
});

test("crash auto-recovery: stop() cancels pending auto-restart timer cleanly", async () => {
	const { host, cleanup } = await loadModules();
	let manager = null;
	try {
		await withTempDir(async (dir) => {
			const configDir = join(dir, "config");
			const runDir = join(configDir, "run", "computer-use");
			mkdirSync(runDir, { recursive: true });
			const logFile = join(dir, "cancel-recovery-boots.ndjson");
			const warnLogs = [];

			const fakeCompPath = join(dir, "fake-cancel-recovery-companion.mjs");
			writeFileSync(
				fakeCompPath,
				`#!${process.execPath}
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

const configDir = process.env.LOCAL_OPERATOR_CONFIG_DIR;
const runDir = join(configDir, "run", "computer-use");
mkdirSync(runDir, { recursive: true });
const instanceId = randomUUID();
const sessionKey = "a".repeat(64);
const logFile = ${JSON.stringify(logFile)};
appendFileSync(logFile, JSON.stringify({ instanceId, ts: Date.now() }) + "\\n");

let crashArmed = false;
function scheduleSimulatedCrash() {
  if (crashArmed) return;
  crashArmed = true;
  setTimeout(() => {
    try { rmSync(join(runDir, "host.json"), { force: true }); } catch {}
    process.exit(133);
  }, 40);
}

const server = createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const raw = Buffer.concat(chunks).toString("utf8");
    const env = raw ? JSON.parse(raw) : {};
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, ready: true, proto: 1, instance_id: instanceId, platform: process.platform, arch: process.arch, app_version: "0.80.7", capabilities: ["ax", "hud", "voice"] }));
      return;
    }
    if (req.url === "/status") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        proto: 1, instance_id: instanceId, request_id: env.request_id || "r", ok: true,
        result: {
          platform: process.platform, arch: process.arch, app_version: "0.80.7",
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
      scheduleSimulatedCrash();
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
    platform: process.platform, arch: process.arch, app_version: "0.80.7",
    bundle_id: "com.local-operator.computer", started_at: Date.now() / 1000,
    heartbeat_at: Date.now() / 1000, capabilities: ["ax", "hud", "voice"],
  }));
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
				appVersion: "0.80.7",
				home: dir,
				env: {
					LOCAL_OPERATOR_CONFIG_DIR: configDir,
					LOCAL_OPERATOR_COMPUTER_BIN: fakeCompPath,
				},
				crashRecoveryBackoffMs: [400, 1_500, 3_000],
				log: {
					info: () => {},
					warn: (msg) => warnLogs.push(msg),
					error: () => {},
				},
			});

			assert.equal(await manager.start(), true);

			await waitUntil(
				() =>
					warnLogs.some((msg) => msg.includes("auto-recovery 1/3 in 400ms")),
				5_000,
				"pending crash auto-recovery timer armed",
			);

			await manager.stop({ force: true });

			// Wait well past the 400ms scheduled timer to confirm zero respawn occurs.
			await new Promise((r) => setTimeout(r, 650));

			const boots = readFileSync(logFile, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
			assert.equal(
				boots.length,
				1,
				"stop() must cancel pending crash auto-recovery timer with zero respawn",
			);
			assert.equal(manager.getStatusSnapshot().running, false);
		});
	} finally {
		if (manager) await manager.stop({ force: true });
		cleanup();
	}
});

test("crash auto-recovery: stop() during in-flight respawnAfterCrash() cancels start() and leaves zero orphan PIDs", async () => {
	const { host, cleanup } = await loadModules();
	let manager = null;
	const spawnedPids = [];
	try {
		await withTempDir(async (dir) => {
			const configDir = join(dir, "config");
			const runDir = join(configDir, "run", "computer-use");
			mkdirSync(runDir, { recursive: true });
			const logFile = join(dir, "stop-inflight-boots.ndjson");
			const warnLogs = [];

			// Boot #1 crashes after first /direct/events; boot #2 delays binding /health by 400ms
			// so stop() arrives right in the middle of respawnAfterCrash() -> start() -> waitForHealth().
			const fakeCompPath = join(dir, "fake-computer-inflight-stop.mjs");
			writeFileSync(
				fakeCompPath,
				`#!${process.execPath}
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

const configDir = process.env.LOCAL_OPERATOR_CONFIG_DIR;
const runDir = join(configDir, "run", "computer-use");
mkdirSync(runDir, { recursive: true });
const logFile = ${JSON.stringify(logFile)};
const existingBoots = existsSync(logFile)
  ? readFileSync(logFile, "utf8").trim().split("\\n").filter(Boolean).length
  : 0;
const bootNumber = existingBoots + 1;
const instanceId = randomUUID();
const sessionKey = "b".repeat(64);
appendFileSync(logFile, JSON.stringify({ boot: bootNumber, pid: process.pid, instanceId }) + "\\n");

let crashed = false;
const server = createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const raw = Buffer.concat(chunks).toString("utf8");
    const env = raw ? JSON.parse(raw) : {};
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, proto: 1, instance_id: instanceId, ready: true }));
      return;
    }
    if (req.url === "/status") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        proto: 1, instance_id: instanceId, request_id: env.request_id || "r", ok: true,
        result: {
          platform: process.platform, arch: process.arch, app_version: "0.80.12",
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
      if (bootNumber === 1 && !crashed) {
        crashed = true;
        setTimeout(() => {
          try { rmSync(join(runDir, "host.json"), { force: true }); } catch {}
          process.exit(133);
        }, 40);
      }
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ proto: 1, instance_id: instanceId, request_id: env.request_id || "r", ok: true, result: { ok: true } }));
  });
});

const startServer = () => {
  server.listen(0, "127.0.0.1", () => {
    writeFileSync(join(runDir, "host.json"), JSON.stringify({
      host: "computer", proto: 1, instance_id: instanceId, pid: process.pid,
      port: server.address().port, session_key: sessionKey,
      platform: process.platform, arch: process.arch, app_version: "0.80.12",
      bundle_id: "com.local-operator.computer", started_at: Date.now() / 1000,
      heartbeat_at: Date.now() / 1000, capabilities: ["ax", "hud", "voice"],
    }));
  });
};

if (bootNumber >= 2) {
  setTimeout(startServer, 450);
} else {
  startServer();
}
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
				appVersion: "0.80.12",
				home: dir,
				env: {
					LOCAL_OPERATOR_CONFIG_DIR: configDir,
					LOCAL_OPERATOR_COMPUTER_BIN: fakeCompPath,
				},
				crashRecoveryBackoffMs: [40, 200, 400],
				log: {
					info: () => {},
					warn: (msg) => warnLogs.push(msg),
					error: () => {},
				},
			});

			assert.equal(await manager.start(), true);

			// Wait until recovery boot #2 has actually spawned and is still waiting to bind /health.
			await waitUntil(
				() => {
					if (!existsSync(logFile)) return false;
					const lines = readFileSync(logFile, "utf8")
						.trim()
						.split("\n")
						.filter(Boolean);
					return lines.length >= 2;
				},
				5_000,
				"recovery boot #2 spawned mid-start",
			);

			const bootsBeforeStop = readFileSync(logFile, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
			for (const b of bootsBeforeStop) spawnedPids.push(b.pid);

			// Call stop() WHILE respawnAfterCrash() is in the middle of start() -> waitForHealth().
			await manager.stop({ force: true });

			// Wait past boot #2's 450ms delayed server bind to confirm it was terminated and no timers ran.
			await new Promise((r) => setTimeout(r, 650));

			assert.equal(
				manager.getStatusSnapshot().running,
				false,
				"manager must remain stopped after stop() during in-flight crash recovery",
			);
			const boot2Pid = bootsBeforeStop[1].pid;
			let boot2Alive = false;
			try {
				process.kill(boot2Pid, 0);
				boot2Alive = true;
			} catch {
				boot2Alive = false;
			}
			assert.equal(
				boot2Alive,
				false,
				`recovery boot #2 (pid=${boot2Pid}) must not survive as an orphan after stop()`,
			);
			const bootsAfterStop = readFileSync(logFile, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
			assert.equal(
				bootsAfterStop.length,
				2,
				"no further recovery boot may launch after stop()",
			);
		});
	} finally {
		if (manager) await manager.stop({ force: true });
		for (const pid of spawnedPids) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				// Already exited.
			}
		}
		cleanup();
	}
});

test("crash auto-recovery: LaunchServices pre-ready failure schedules retries 2/3 and 3/3 and stops at cap", async () => {
	const { host, cleanup } = await loadModules();
	let macManager = null;
	const launchedRealChildren = [];
	try {
		await withTempDir(async (dir) => {
			const configDir = join(dir, "config");
			const runDir = join(configDir, "run", "computer-use");
			mkdirSync(runDir, { recursive: true });
			const homeDir = join(dir, "home");
			const warnLogs = [];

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
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
if (tokenFile && existsSync(tokenFile)) {
  readFileSync(tokenFile, "utf8");
  rmSync(tokenFile, { force: true });
}
const instanceId = randomUUID();
const sessionKey = "c".repeat(64);
let crashed = false;

const server = createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const raw = Buffer.concat(chunks).toString("utf8");
    const env = raw ? JSON.parse(raw) : {};
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, proto: 1, instance_id: instanceId, ready: true }));
      return;
    }
    if (req.url === "/status") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        proto: 1, instance_id: instanceId, request_id: env.request_id || "r", ok: true,
        result: {
          platform: "darwin", arch: process.arch, app_version: "0.80.12",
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
      if (!crashed) {
        crashed = true;
        setTimeout(() => {
          try { rmSync(join(runDir, "host.json"), { force: true }); } catch {}
          process.exit(133);
        }, 40);
      }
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
    platform: "darwin", arch: process.arch, app_version: "0.80.12",
    bundle_id: "com.local-operator.computer", started_at: Date.now() / 1000,
    heartbeat_at: Date.now() / 1000, capabilities: ["ax", "hud", "voice"],
  }));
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
						stderr: "CDHash=0123456789abcdef0123456789abcdef01234567\n",
					};
				}
				return { status: 0, stdout: "", stderr: "" };
			};

			let openCallCount = 0;
			const spySpawn = (command, args, opts) => {
				if (command === "/usr/bin/open") {
					openCallCount += 1;
					// Call #1 succeeds and boots the companion; recovery calls #2/#3/#4 fail
					// pre-ready (exit 1) so child & ownedPid remain null throughout recovery.
					if (openCallCount === 1) {
						const appIdx = args.indexOf("-a");
						const bundlePath = appIdx >= 0 ? args[appIdx + 1] : "";
						const argsIdx = args.indexOf("--args");
						const appArgs = argsIdx >= 0 ? args.slice(argsIdx + 1) : [];
						const realExec = join(
							bundlePath,
							"Contents",
							"MacOS",
							"LocalOperatorComputer",
						);
						const realChild = spawn(realExec, appArgs, {
							stdio: "ignore",
							env: {
								...process.env,
								LOCAL_OPERATOR_COMPUTER_MANAGED: "1",
							},
						});
						launchedRealChildren.push(realChild);
						return spawn(process.execPath, ["-e", "process.exit(0)"], {
							stdio: ["ignore", "pipe", "pipe"],
						});
					}
					return spawn(
						process.execPath,
						[
							"-e",
							'process.stderr.write("LSOpenURLsWithRole failed"); process.exit(1)',
						],
						{ stdio: ["ignore", "pipe", "pipe"] },
					);
				}
				return spawn(command, args, opts);
			};

			macManager = new host.ComputerHostManager({
				isPackaged: true,
				platform: "darwin",
				arch: process.arch,
				appRoot: REPO_ROOT,
				resourcesPath,
				appVersion: "0.80.12",
				home: homeDir,
				env: { LOCAL_OPERATOR_CONFIG_DIR: configDir },
				execRunner: stubCodesign,
				spawnImpl: spySpawn,
				crashRecoveryBackoffMs: [30, 50, 70],
				crashRecoveryWindowMs: 60_000,
				log: {
					info: () => {},
					warn: (msg) => warnLogs.push(msg),
					error: () => {},
				},
			});

			assert.equal(await macManager.start(), true);

			await waitUntil(
				() => warnLogs.some((msg) => msg.includes("stopping auto-recovery")),
				8_000,
				"LaunchServices pre-ready recovery exhausted all 3 attempts and stopped at cap",
			);

			await new Promise((r) => setTimeout(r, 250));

			assert.equal(
				openCallCount,
				4,
				"expected 1 initial LaunchServices boot + 3 bounded pre-ready recovery attempts",
			);
			assert.ok(
				warnLogs.some((msg) => msg.includes("auto-recovery 1/3")),
				`expected attempt 1/3 log: ${warnLogs.join(" | ")}`,
			);
			assert.ok(
				warnLogs.some((msg) => msg.includes("auto-recovery 2/3")),
				`expected attempt 2/3 log: ${warnLogs.join(" | ")}`,
			);
			assert.ok(
				warnLogs.some((msg) => msg.includes("auto-recovery 3/3")),
				`expected attempt 3/3 log: ${warnLogs.join(" | ")}`,
			);
		});
	} finally {
		if (macManager) await macManager.stop({ force: true });
		for (const c of launchedRealChildren) {
			try {
				c.kill("SIGKILL");
			} catch {
				// Already exited.
			}
		}
		cleanup();
	}
});

test("Stage B cue recovery: working returning stale or HTTP failure never poisons lastRelayedLiveCue and recovers Swift out of verifying", async () => {
	await withRoutedMic(async (h) => {
		const binding = "recover-verifying-bind";
		const conn = await h.startLive(binding);

		// Part A: POST /voice/cue("working") returns { applied: false } ("stale").
		h.holdWorking = (done) => done(false);
		conn.sendJson({ type: "status", state: "verifying", episode_id: 1 });
		await waitUntil(
			() => h.cues().includes("verifying"),
			3_000,
			"verifying cue",
		);
		conn.sendJson({
			type: "transcript.admitted",
			episode_id: 1,
			segment_seq: 1,
			text: "open calendar",
			admission: { admitted: true },
		});
		await waitUntil(
			() =>
				h.cues().length >= 3 &&
				h.cues()[0] === "verifying" &&
				h.cues()[1] === "working" &&
				h.cues()[2] === "listening",
			3_000,
			"stale working triggers listening recovery cue",
		);
		assert.deepEqual(h.cues().slice(0, 3), [
			"verifying",
			"working",
			"listening",
		]);
		assert.equal(h.manager.getVoiceLockLiveState().cue, "listening");

		// Dedup must NOT be poisoned: a subsequent verifying -> listening round-trip works cleanly.
		h.holdWorking = null;
		h.reset();
		conn.sendJson({ type: "status", state: "verifying", episode_id: 2 });
		conn.sendJson({ type: "status", state: "listening", episode_id: 2 });
		await waitUntil(
			() => h.cues().length >= 2,
			3_000,
			"post-recovery round trip",
		);
		assert.deepEqual(h.cues(), ["verifying", "listening"]);

		// Part B: POST /voice/cue("working") fails with HTTP 500 ("unsupported" transport failure).
		h.reset();
		let failedOnce = false;
		h.cueOverride = (params, res) => {
			if (params.cue === "working" && !failedOnce) {
				failedOnce = true;
				res.writeHead(500, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						ok: false,
						error: { code: "internal", message: "boom" },
					}),
				);
				return true;
			}
			return false;
		};
		conn.sendJson({ type: "status", state: "verifying", episode_id: 3 });
		await waitUntil(
			() => h.cues().includes("verifying"),
			3_000,
			"verifying before 500",
		);
		conn.sendJson({
			type: "transcript.admitted",
			episode_id: 3,
			segment_seq: 2,
			text: "open notes",
			admission: { admitted: true },
		});
		await waitUntil(
			() =>
				h.cues().length >= 3 &&
				h.cues()[0] === "verifying" &&
				h.cues()[1] === "working" &&
				h.cues()[2] === "listening",
			3_000,
			"failed working triggers listening recovery cue",
		);
		assert.deepEqual(h.cues().slice(0, 3), [
			"verifying",
			"working",
			"listening",
		]);
		h.cueOverride = null;
	});
});

test("Stage B verifying watchdog expires after timeout, relays listening, and clears dedup", async () => {
	await withRoutedMic(
		async (h) => {
			const binding = "watchdog-bind";
			const conn = await h.startLive(binding);

			// 1. Stuck verifying triggers watchdog -> relays "listening" and resets state.
			conn.sendJson({ type: "status", state: "verifying", episode_id: 1 });
			await waitUntil(
				() => h.cues().includes("verifying"),
				3_000,
				"initial verifying",
			);
			await waitUntil(
				() => h.cues().length >= 2 && h.cues()[1] === "listening",
				3_000,
				"watchdog relays listening recovery",
			);
			assert.deepEqual(h.cues(), ["verifying", "listening"]);
			assert.equal(h.manager.getVoiceLockLiveState().cue, "listening");

			// 2. Subsequent verifying is NOT suppressed by stale dedup and can settle normally before timeout.
			h.reset();
			conn.sendJson({ type: "status", state: "verifying", episode_id: 2 });
			await waitUntil(
				() => h.cues().includes("verifying"),
				3_000,
				"second verifying",
			);
			conn.sendJson({
				type: "transcript.admitted",
				episode_id: 2,
				segment_seq: 1,
				text: "check reminders",
				admission: { admitted: true, assistant_reply: "All clear." },
			});
			await waitUntil(
				() => h.hudDisplayCalls.length === 1,
				3_000,
				"admitted answer",
			);
			await new Promise((r) => setTimeout(r, 220));
			assert.deepEqual(
				h.cues(),
				["verifying", "working"],
				"watchdog cancelled on transcript.admitted must not emit a spurious listening cue",
			);
		},
		true,
		{ voiceVerifyingWatchdogMs: 120 },
	);
});

test("Stage A parallel FIFO queuing: phrase #2 never aborts in-flight phrase #1 and both complete in FIFO order", async () => {
	await withRoutedMic(async (h, press) => {
		const send = await stageAMic(h, press);
		const submittedOrder = [];
		let firstAborted = false;
		let releaseFirst = null;
		let callCount = 0;

		h.utterance = (res) => {
			callCount += 1;
			const idx = callCount;
			if (idx === 1) {
				submittedOrder.push("phrase-1-start");
				res.on("close", () => {
					if (!res.writableEnded) firstAborted = true;
				});
				releaseFirst = () => {
					submittedOrder.push("phrase-1-end");
					res.writeHead(200, { "content-type": "application/json" });
					res.end(
						JSON.stringify({
							result: {
								text: "first phrase",
								admission: { status: "admitted" },
							},
						}),
					);
				};
				return;
			}
			submittedOrder.push(`phrase-${idx}-start`);
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					result: {
						text: "second phrase",
						admission: { status: "admitted" },
					},
				}),
			);
			submittedOrder.push(`phrase-${idx}-end`);
		};

		const ack1 = send({ text: "first phrase" });
		await waitUntil(() => releaseFirst !== null, 3_000, "phrase #1 in flight");

		// Phrase #2 arrives while phrase #1's POST /utterance is STILL in flight!
		const ack2 = send({ text: "second phrase" });
		await new Promise((r) => setTimeout(r, 100));

		assert.equal(
			firstAborted,
			false,
			"phrase #2 MUST NOT abort in-flight phrase #1",
		);
		assert.equal(
			callCount,
			1,
			"phrase #2 waits in FIFO queue behind phrase #1",
		);

		// Release phrase #1 -> both #1 and #2 complete in exact FIFO order!
		releaseFirst();
		await waitUntil(
			() => Boolean(ack1()) && Boolean(ack2()),
			3_000,
			"both acks landed",
		);

		assert.equal(firstAborted, false);
		assert.equal(ack1().accepted, true);
		assert.equal(ack1().partial_transcript, "first phrase");
		assert.equal(ack2().accepted, true);
		assert.equal(ack2().partial_transcript, "second phrase");
		assert.deepEqual(submittedOrder, [
			"phrase-1-start",
			"phrase-1-end",
			"phrase-2-start",
			"phrase-2-end",
		]);
		const admittedTranscripts = h.ackCalls
			.filter((a) => a.partial_transcript)
			.map((a) => a.partial_transcript);
		assert.deepEqual(admittedTranscripts, ["first phrase", "second phrase"]);
	}, false);
});

test("Stage A explicit cancel: direct_cancel stop_button aborts in-flight phrase #1 and queued phrase #2", async () => {
	await withRoutedMic(async (h, press) => {
		const send = await stageAMic(h, press);
		let firstAborted = false;
		let firstArrived = false;
		let callCount = 0;

		h.utterance = (res) => {
			callCount += 1;
			firstArrived = true;
			res.on("close", () => {
				if (!res.writableEnded) firstAborted = true;
			});
		};

		send({ text: "first phrase" });
		await waitUntil(() => firstArrived, 3_000, "phrase #1 arrived");
		send({ text: "queued phrase" });

		// Explicit user stop MUST abort both in-flight phrase #1 and prevent queued phrase #2 from posting.
		h.pushEvent({
			kind: "direct_cancel",
			binding_id: "direct-round3",
			request_id: "bbbbbbbb-bbbb-4bbb-8bbb-000000000001",
			reason: "stop_button",
		});

		await waitUntil(
			() => firstAborted,
			3_000,
			"phrase #1 aborted on explicit stop",
		);
		await new Promise((r) => setTimeout(r, 120));
		assert.equal(
			callCount,
			1,
			"queued phrase #2 must never post after explicit stop",
		);
	}, false);
});

test("Stage A remediation MAJOR #1: direct_submit cancels in-flight Stage A utterance and muteVoice aborts Stage A upload", async () => {
	// Part A: typed direct_submit cancels an in-flight Stage A utterance so it cannot overwrite the typed turn.
	await withRoutedMic(async (h, press) => {
		const send = await stageAMic(h, press);
		let voiceAborted = false;
		let voiceArrived = false;
		h.utterance = (res) => {
			voiceArrived = true;
			res.on("close", () => {
				if (!res.writableEnded) voiceAborted = true;
			});
		};

		const voiceAck = send({ text: "slow voice phrase" });
		await waitUntil(() => voiceArrived, 3_000, "Stage A utterance arrived");

		const typedReqId = "cccccccc-cccc-4ccc-8ccc-000000000001";
		h.pushEvent({
			kind: "direct_submit",
			binding_id: "direct-round3",
			request_id: typedReqId,
			text: "typed override",
		});

		await waitUntil(
			() => voiceAborted,
			3_000,
			"direct_submit aborts in-flight Stage A utterance",
		);
		await waitUntil(
			() =>
				h.ackCalls.some(
					(a) => a.request_id === typedReqId && a.accepted === true,
				),
			3_000,
			"typed direct_submit accepted",
		);
		await new Promise((r) => setTimeout(r, 100));
		assert.equal(
			voiceAck(),
			undefined,
			"aborted Stage A utterance must never emit an admission ack over the typed turn",
		);
	}, false);

	// Part B: muteVoice aborts an in-flight Stage A POST /utterance immediately via combined owner signal.
	await withRoutedMic(async (h, press) => {
		const send = await stageAMic(h, press);
		let mutedAborted = false;
		let voiceArrived = false;
		h.utterance = (res) => {
			voiceArrived = true;
			res.on("close", () => {
				if (!res.writableEnded) mutedAborted = true;
			});
		};

		send({ text: "voice before mute" });
		await waitUntil(
			() => voiceArrived,
			3_000,
			"Stage A utterance arrived before mute",
		);
		await h.manager.muteVoice("direct-round3");
		await waitUntil(
			() => mutedAborted,
			3_000,
			"muteVoice aborts in-flight Stage A POST /utterance",
		);
	}, false);
});

test("Stage B remediation MAJOR #3: back-to-back verifying episodes reset the watchdog deadline", async () => {
	await withRoutedMic(
		async (h) => {
			const binding = "watchdog-reset-bind";
			const conn = await h.startLive(binding);

			conn.sendJson({ type: "status", state: "verifying", episode_id: 1 });
			await waitUntil(
				() => h.cues().includes("verifying"),
				3_000,
				"episode 1 verifying",
			);

			// At ~300ms (before the 500ms watchdog expires), episode 2 enters verifying:
			// watchdog MUST reset for a fresh 500ms window even though lastRelayedLiveCue === "verifying".
			await new Promise((r) => setTimeout(r, 300));
			conn.sendJson({ type: "status", state: "verifying", episode_id: 2 });

			// At ~600ms total (past episode 1's 500ms deadline, inside episode 2's fresh 500ms window):
			// watchdog must NOT have fired prematurely!
			await new Promise((r) => setTimeout(r, 300));
			assert.deepEqual(
				h.cues(),
				["verifying"],
				"back-to-back verifying episode 2 must reset watchdog instead of firing at episode 1's deadline",
			);
			assert.equal(h.manager.getVoiceLockLiveState().cue, "verifying");

			// Around ~800ms total, episode 2's reset watchdog expires cleanly and relays "listening".
			await waitUntil(
				() => h.cues().length >= 2 && h.cues()[1] === "listening",
				3_000,
				"episode 2 reset watchdog eventually recovers to listening",
			);
			assert.deepEqual(h.cues(), ["verifying", "listening"]);
		},
		true,
		{ voiceVerifyingWatchdogMs: 500 },
	);
});

test("Stage B remediation MINOR #1: superseded working cue returning stale never sends listening over newer active task", async () => {
	await withRoutedMic(async (h) => {
		const binding = "superseded-working-bind";
		const conn = await h.startLive(binding);

		const workingCallbacks = [];
		h.holdWorking = (done) => {
			workingCallbacks.push(done);
		};

		conn.sendJson({ type: "status", state: "verifying", episode_id: 1 });
		await waitUntil(
			() => h.cues().includes("verifying"),
			3_000,
			"verifying cue",
		);

		// Dispatch turn 1, then immediately supersede it with turn 2 while turn 1's working POST is in flight.
		conn.sendJson({
			type: "transcript.admitted",
			episode_id: 1,
			segment_seq: 1,
			text: "first turn",
			admission: { admitted: true },
		});
		await waitUntil(
			() => workingCallbacks.length === 1,
			3_000,
			"turn 1 working POST in flight",
		);
		conn.sendJson({
			type: "transcript.admitted",
			episode_id: 2,
			segment_seq: 2,
			text: "second turn",
			admission: { admitted: true, assistant_reply: "Done second." },
		});

		// Turn 1's stale working response lands AFTER turn 2 already became the active task.
		workingCallbacks[0](false);
		await waitUntil(
			() => workingCallbacks.length === 2,
			3_000,
			"turn 2 working POST arrives",
		);
		workingCallbacks[1](true);

		await waitUntil(
			() => h.hudDisplayCalls.some((c) => c.text === "Done second."),
			3_000,
			"turn 2 answer displayed",
		);
		await new Promise((r) => setTimeout(r, 150));
		assert.equal(
			h.cues().includes("listening"),
			false,
			"superseded turn 1 stale working must NOT emit a spurious listening cue over turn 2",
		);
	});
});

test("Stage A remediation MINOR #2: unexpected throw in runQueuedUtterance acks negatively, releases bargeInPending, and allows phrase #2", async () => {
	await withRoutedMic(async (h, press) => {
		const send = await stageAMic(h, press);

		// Arm bargeInPending before phrase #1 arrives.
		h.manager.turnDispatcher.markBargeInPending("direct-round3");

		const originalRelay = h.manager.relayVoiceUtterance.bind(h.manager);
		let relayCalls = 0;
		h.manager.relayVoiceUtterance = async (...args) => {
			relayCalls += 1;
			if (relayCalls === 1) {
				throw new Error("unexpected relay crash");
			}
			return await originalRelay(...args);
		};

		h.utterance = (res) => {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					result: {
						text: "second phrase ok",
						admission: { status: "admitted" },
					},
				}),
			);
		};

		const ack1 = send({ text: "crashing phrase" });
		await waitUntil(
			ack1,
			3_000,
			"phrase #1 receives negative ack on unexpected throw",
		);
		assert.equal(ack1().accepted, false);

		// Verify bargeInPending was released after the queue drained on phrase #1's crash.
		assert.equal(
			h.manager.turnDispatcher.bargeInPendingBindings.has("direct-round3"),
			false,
			"bargeInPending must be released after unexpected throw in runQueuedUtterance",
		);

		// Subsequent phrase #2 still runs cleanly through the FIFO queue.
		const ack2 = send({ text: "second phrase ok" });
		await waitUntil(ack2, 3_000, "phrase #2 succeeds after phrase #1 throw");
		assert.equal(ack2().accepted, true);
		assert.equal(ack2().partial_transcript, "second phrase ok");
	}, false);
});

// 2026-12-25 live voice incident (lop 0.132.48 + desktop 0.80.27): "Open Slack." ran a
// tool step whose `turn_end` settled the HUD turn observer with an empty answer —
// `voice_flow` recorded `undelivered` 19.5 s after dispatch, the Pill went idle and the
// final answer at 22:42:33.188 was never displayed or spoken. This drives the real live
// path end to end: bridge transcript -> dispatcher -> SSE turn observer -> HUD.
test("Live voice multi-step turn: a tool-step turn_end neither displays nor settles; the run's end shows ONE announced answer and traces terminal", async () => {
	await withRoutedMic(async (h) => {
		const binding = "synthetic-multi-step-turn";
		const conn = await h.startLive(binding);
		const sse = [];
		h.holdAnswer = (res) => sse.push(res);
		const frame = (payload) =>
			`data: ${JSON.stringify({ type: "event", payload })}\n\n`;

		conn.sendJson({ type: "status", state: "speech_detected", episode_id: 21 });
		conn.sendJson({ type: "status", state: "verifying", episode_id: 21 });
		conn.sendJson({
			type: "transcript.admitted",
			episode_id: 21,
			segment_seq: 1,
			text: "Open Slack.",
			admission: { admitted: true },
		});
		await waitUntil(
			() => h.cues().includes("working"),
			5_000,
			"working cue for the admitted turn",
		);
		await waitUntil(() => sse.length >= 1, 5_000, "turn SSE observer attached");
		const stream = sse[0];

		// Model call #1: the tool call alone, closed by a turn_end carrying its result.
		const toolMessage = {
			role: "assistant",
			id: "call-tool-1",
			content: "",
			tool_calls: [{ id: "toolu_1", name: "open_slack", arguments: {} }],
		};
		stream.write(
			frame({ type: "message_start", message: toolMessage }) +
				frame({ type: "message_end", message: toolMessage }) +
				frame({
					type: "turn_end",
					message: toolMessage,
					tool_results: [{ tool_use_id: "toolu_1", content: "opened" }],
				}),
		);
		await new Promise((r) => setTimeout(r, 150));
		assert.deepEqual(
			h.hudDisplayCalls.filter((c) => c.state !== "streaming"),
			[],
			"a tool step must not paint a final answer card",
		);
		assert.equal(
			h.cues().includes("settled"),
			false,
			"a tool step must not settle the Pill",
		);
		assert.equal(
			h.manager.activeDirectTasks.get(binding)?.requestId !== undefined,
			true,
			"the turn stays active across the tool step",
		);

		// Model call #2: the real answer, then the run ends.
		const finalMessage = {
			role: "assistant",
			id: "call-final-2",
			content: "Slack is open on #general.",
		};
		stream.write(
			frame({ type: "message_start", message: finalMessage }) +
				frame({ type: "message_end", message: finalMessage }) +
				frame({ type: "turn_end", tool_results: [] }) +
				frame({ type: "agent_end" }),
		);
		await waitUntil(
			() =>
				h.hudDisplayCalls.some((c) => c.text === "Slack is open on #general."),
			5_000,
			"final answer displayed",
		);
		await waitUntil(
			() => !h.manager.activeDirectTasks.size,
			5_000,
			"task done",
		);
		await new Promise((r) => setTimeout(r, 150));

		const terminal = h.hudDisplayCalls.filter((c) => c.state !== "streaming");
		assert.equal(terminal.length, 1, "exactly one terminal answer card");
		assert.equal(terminal[0].text, "Slack is open on #general.");
		assert.equal(terminal[0].announce, true, "the answer is spoken");
		assert.equal(h.cues().includes("settled"), false, "no settled cue");
		const rows = h.info
			.filter((line) => line.startsWith("[computer] voice_flow "))
			.map((line) => JSON.parse(line.slice("[computer] voice_flow ".length)));
		const stages = rows.map((row) => row.stage);
		assert.equal(
			stages.includes("undelivered"),
			false,
			`voice_flow must not end undelivered: ${stages.join(",")}`,
		);
		assert.equal(stages.at(-1), "terminal");
	});
});

test("Voice HUD watchdog: Electron and Swift verifying watchdogs sit strictly above the 28 s server envelope", async () => {
	const { host, cleanup } = await loadModules();
	cleanup();
	// The daemon's live-turn envelope: 8 s turn deadline (`_LIVE_TURN_DEADLINE_S`,
	// which itself emits `status: listening` + `reason: turn_timeout`) + 20 s admission
	// bound (`_LIVE_ADMIT_TIMEOUT_S` = owner ack 15 s + 5 s) = 28 s worst case to a
	// terminal frame. Anything shorter resets the HUD mid-admission.
	assert.ok(
		host.VOICE_VERIFYING_WATCHDOG_MS > 28_000,
		`VOICE_VERIFYING_WATCHDOG_MS (${host.VOICE_VERIFYING_WATCHDOG_MS}) must exceed 28 s (8 s turn deadline + 20 s admit timeout)`,
	);
	const swiftSource = readFileSync(
		join(
			REPO_ROOT,
			"native/computer/macos/Sources/LocalOperatorComputer/AppDelegate.swift",
		),
		"utf8",
	);
	const match = swiftSource.match(
		/verifyingWatchdogTimeoutSeconds:\s*TimeInterval\s*=\s*([0-9.]+)/,
	);
	assert.ok(
		match,
		"Swift verifyingWatchdogTimeoutSeconds default is still declared",
	);
	assert.ok(
		Number(match[1]) > 28,
		`Swift verifying watchdog default (${match[1]} s) must exceed the same 28 s envelope`,
	);
});

test("Voice HUD watchdog: 15 s of silence after verifying never posts a listening cue, and transcript.admitted still lands working", async () => {
	// Drive the real default 35 s watchdog through an injected virtual scheduler
	// so the 15 s silence envelope is verified deterministically without sleeping
	// 15 s of wall clock.
	let virtualNow = 0;
	let nextId = 1;
	const scheduled = new Map();
	const voiceWatchdogScheduler = {
		setTimeout(fn, delayMs) {
			const handle = { id: nextId++, unref() {} };
			scheduled.set(handle, {
				fn,
				delayMs,
				dueAt: virtualNow + delayMs,
				cleared: false,
			});
			return handle;
		},
		clearTimeout(handle) {
			const entry = scheduled.get(handle);
			if (entry) {
				entry.cleared = true;
				scheduled.delete(handle);
			}
		},
	};
	const advanceWatchdogClock = (ms) => {
		virtualNow += ms;
		for (const [handle, entry] of [...scheduled.entries()]) {
			if (!entry.cleared && entry.dueAt <= virtualNow) {
				scheduled.delete(handle);
				entry.fn();
			}
		}
	};
	await withRoutedMic(
		async (h) => {
			const binding = "synthetic-watchdog-envelope";
			const conn = await h.startLive(binding);
			conn.sendJson({ type: "status", state: "verifying", episode_id: 31 });
			await waitUntil(
				() => h.cues().includes("verifying"),
				3_000,
				"verifying cue",
			);
			const armed = [...scheduled.values()];
			assert.equal(armed.length, 1, "verifying armed one watchdog timer");
			assert.ok(
				armed[0].delayMs > 15_000,
				`default watchdog delay (${armed[0].delayMs} ms) must exceed 15 s`,
			);
			// 15 s sits well past the old 10 s watchdog and inside the server envelope.
			advanceWatchdogClock(15_000);
			assert.deepEqual(
				h.cues(),
				["verifying"],
				"the watchdog must not reset the HUD mid-admission",
			);
			assert.equal(h.manager.getVoiceLockLiveState().cue, "verifying");
			conn.sendJson({
				type: "transcript.admitted",
				episode_id: 31,
				segment_seq: 1,
				text: "go to the general channel",
				admission: { admitted: true, assistant_reply: "Opened #general." },
			});
			await waitUntil(
				() => h.cues().includes("working"),
				5_000,
				"working cue for the admitted turn",
			);
			assert.equal(
				scheduled.size,
				0,
				"transcript.admitted cancelled the verifying watchdog timer",
			);
			assert.equal(
				h.cues().includes("listening"),
				false,
				"no listening cue was ever relayed for this press",
			);
		},
		true,
		{ voiceWatchdogScheduler },
	);
});

test("Live voice: filtered_bystander after a visible verifying cue posts the refused note with a stable code, still relays listening, and never spams", async () => {
	await withRoutedMic(async (h) => {
		const binding = "synthetic-bystander-note";
		const conn = await h.startLive(binding);
		conn.sendJson({ type: "status", state: "speech_detected", episode_id: 41 });
		conn.sendJson({ type: "status", state: "verifying", episode_id: 41 });
		await waitUntil(
			() => h.cues().includes("verifying"),
			3_000,
			"verifying cue",
		);
		conn.sendJson({
			type: "status",
			state: "filtered_bystander",
			episode_id: 41,
		});
		await waitUntil(
			() => h.cueCalls.some((c) => c.cue === "refused"),
			3_000,
			"bystander refused note",
		);
		await waitUntil(
			() => h.cues().includes("listening"),
			3_000,
			"listening still relayed",
		);
		const refused = h.cueCalls.filter((c) => c.cue === "refused");
		assert.equal(refused.length, 1);
		assert.equal(refused[0].code, "voice_lock_bystander");
		assert.equal(refused[0].binding_id, binding);
		assert.deepEqual(h.cues(), [
			"speech_detected",
			"verifying",
			"refused",
			"listening",
		]);

		// A second bystander verdict inside the throttle window shows no second note.
		conn.sendJson({ type: "status", state: "verifying", episode_id: 42 });
		await waitUntil(
			() => h.cueCalls.filter((c) => c.cue === "verifying").length === 2,
			3_000,
			"second verifying cue",
		);
		conn.sendJson({
			type: "status",
			state: "filtered_bystander",
			episode_id: 42,
		});
		await waitUntil(
			() => h.manager.getVoiceLockStats().filteredCount === 2,
			3_000,
			"second bystander counted",
		);
		await new Promise((r) => setTimeout(r, 100));
		assert.equal(
			h.cueCalls.filter((c) => c.cue === "refused").length,
			1,
			"bystander notes are rate-limited",
		);
	});
});

test("Live voice: unowned filters cannot end a numbered check or release its hold", async () => {
	await withRoutedMic(async (h) => {
		const binding = "synthetic-numbered-check";
		const conn = await h.startLive(binding);
		conn.sendJson({ type: "status", state: "speech_detected", episode_id: 7 });
		conn.sendJson({ type: "status", state: "filtered_bystander" });
		conn.sendJson({ type: "status", state: "verifying", episode_id: 7 });
		conn.sendJson({
			type: "status",
			state: "filtered_bystander",
			episode_id: 5,
		});
		conn.sendJson({ type: "status", state: "insufficient_audio" });
		conn.sendJson({
			type: "status",
			state: "insufficient_audio",
			episode_id: 6,
		});
		await waitUntil(
			() => h.manager.getVoiceLockStats().insufficientAudioCount === 2,
		);
		assert.equal(h.manager.getVoiceLockStats().filteredCount, 2);
		await h.manager.liveCueChain;
		assert.equal(h.manager.getVoiceLockLiveState().cue, "verifying");
		assert.equal(h.manager.turnDispatcher.isBargeInPending(binding), true);
		assert.deepEqual(h.cues(), ["speech_detected", "verifying"]);
		// The active episode's short-audio fallback can still resolve normally.
		conn.sendJson({
			type: "transcript.admitted",
			episode_id: 7,
			segment_seq: 1_000_001,
			text: "Synthetic prompt",
			admission: { assistant_reply: "Synthetic reply" },
		});
		await waitUntil(
			() => h.hudDisplayCalls.length === 1 && !h.manager.activeDirectTasks.size,
		);
		assert.deepEqual(h.cues(), ["speech_detected", "verifying", "working"]);
		assert.equal(h.manager.turnDispatcher.isBargeInPending(binding), false);
		const prefix = "[computer] voice_flow ";
		const rows = h.info
			.filter((line) => line.startsWith(prefix))
			.map((line) => JSON.parse(line.slice(prefix.length)));
		assert.deepEqual(
			rows
				.filter((row) => row.stage === "filtered")
				.map((row) => [row.episode_id, row.reason]),
			[
				[undefined, "filtered_bystander"],
				[5, "filtered_bystander"],
				[undefined, "insufficient_audio"],
				[6, "insufficient_audio"],
			],
		);
		const numbered = rows.filter((row) => row.episode_id === 7);
		assert.deepEqual(numbered.map((row) => row.stage).slice(0, 3), [
			"speech",
			"verifying",
			"admitted",
		]);
		assert.ok(numbered.every((row) => row.attempt === 1));
	});
});

test("Live voice: a filtered follow-up without an onset gets one inline retry, not a card or a turn", async () => {
	let now = Date.now();
	await withRoutedMic(
		async (h) => {
			const binding = "synthetic-follow-up";
			const conn = await h.startLive(binding);
			const admit = async (episode, segment) => {
				conn.sendJson({
					type: "status",
					state: "speech_detected",
					episode_id: episode,
				});
				conn.sendJson({
					type: "status",
					state: "verifying",
					episode_id: episode,
				});
				conn.sendJson({
					type: "transcript.admitted",
					episode_id: episode,
					segment_seq: segment,
					text: `Synthetic prompt ${episode}`,
					admission: { assistant_reply: `Synthetic answer ${episode}` },
				});
				await waitUntil(
					() =>
						h.hudDisplayCalls.length === episode &&
						!h.manager.activeDirectTasks.size,
				);
			};
			const filter = () =>
				conn.sendJson({ type: "status", state: "filtered_bystander" });
			await admit(1, 1_000_001);
			now += 1_670;
			filter();
			filter();
			await waitUntil(() => h.manager.getVoiceLockStats().filteredCount === 2);
			// The next verified onset is also a barrier for the ordered cue queue.
			await admit(2, 1);
			now += 30_000;
			filter();
			await waitUntil(() => h.manager.getVoiceLockStats().filteredCount === 3);
			await h.manager.liveCueChain;
			const hints = h.cueCalls.filter((c) => c.code === "voice_lock_bystander");
			assert.equal(hints.length, 1);
			assert.equal(hints[0].cue, "listening");
			assert.deepEqual(hints[0].voice_capture, h.capture);
			assert.equal(hints[0].text, undefined);
			assert.equal(hints[0].user_text, undefined);
			assert.deepEqual(h.cues(), [
				"speech_detected",
				"verifying",
				"working",
				"listening",
				"speech_detected",
				"verifying",
				"working",
			]);
			assert.equal(h.hudDisplayCalls.length, 2);
			assert.equal(h.interrupts, 0);
			assert.equal(h.streamRequests.length, 1);
		},
		true,
		{ now: () => now },
	);
});

test("Live voice: ambient filtered_bystander / insufficient_audio stay silent, and the daemon turn_timeout shows the retry note", async () => {
	await withRoutedMic(async (h) => {
		const binding = "synthetic-turn-timeout";
		const conn = await h.startLive(binding);
		// Ambient checks with no visible verifying cue stay silent.
		conn.sendJson({
			type: "status",
			state: "filtered_bystander",
			episode_id: 51,
		});
		conn.sendJson({
			type: "status",
			state: "insufficient_audio",
			episode_id: 52,
		});
		await waitUntil(
			() => {
				const stats = h.manager.getVoiceLockStats();
				return stats.filteredCount === 1 && stats.insufficientAudioCount === 1;
			},
			3_000,
			"ambient statuses counted",
		);
		await new Promise((r) => setTimeout(r, 100));
		assert.equal(
			h.cueCalls.filter((c) => c.cue === "refused").length,
			0,
			"ambient bystander/insufficient_audio checks show nothing",
		);

		// An ordinary return to listening carries no reason and shows nothing.
		conn.sendJson({ type: "status", state: "speech_detected", episode_id: 53 });
		conn.sendJson({ type: "status", state: "verifying", episode_id: 53 });
		await waitUntil(
			() => h.cues().includes("verifying"),
			3_000,
			"verifying cue",
		);
		conn.sendJson({ type: "status", state: "listening", episode_id: 53 });
		await waitUntil(
			() => h.cues().includes("listening"),
			3_000,
			"plain listening cue",
		);
		assert.equal(
			h.cueCalls.filter((c) => c.cue === "refused").length,
			0,
			"plain listening shows no note",
		);

		// The daemon's 8 s turn deadline reports listening + reason turn_timeout.
		h.info.length = 0;
		conn.sendJson({ type: "status", state: "verifying", episode_id: 54 });
		await waitUntil(
			() => h.cueCalls.filter((c) => c.cue === "verifying").length === 2,
			3_000,
			"second verifying cue",
		);
		conn.sendJson({
			type: "status",
			state: "listening",
			reason: "turn_timeout",
			episode_id: 54,
		});
		await waitUntil(
			() => h.cueCalls.some((c) => c.cue === "refused"),
			3_000,
			"turn_timeout retry note",
		);
		const refused = h.cueCalls.filter((c) => c.cue === "refused");
		assert.equal(refused.length, 1);
		assert.equal(refused[0].code, "turn_timeout");
		await waitUntil(
			() => h.cueCalls.some((c) => c.cue === "listening"),
			3_000,
			"listening relaying after timeout",
		);
	});
});

// PR #2707 round 1 B1: suppressing `listening` during a direct turn also suppressed the D7
// barge-in release cue. While the interrupting speech is evaluated Swift holds the running
// turn's request (`bargeInBlockedRequestId`) and drops every `/hud/display` frame for it
// until a `.listening` / `.refused` / `.working` / `.settled` cue clears the hold, so a
// filtered verdict with no note must still relay `listening` while the turn runs.
test("Live voice: filtered_bystander during a running turn still relays listening (barge-in release) so the held and final HUD displays land", async () => {
	await withRoutedMic(async (h) => {
		const binding = "synthetic-barge-in-release";
		const conn = await h.startLive(binding);
		const sse = [];
		h.holdAnswer = (res) => sse.push(res);
		const frame = (payload) =>
			`data: ${JSON.stringify({ type: "event", payload })}\n\n`;

		// Turn A is running: admitted, `working` cue applied, SSE turn observer attached.
		conn.sendJson({
			type: "transcript.admitted",
			episode_id: 61,
			segment_seq: 1,
			text: "Open Slack.",
			admission: { admitted: true },
		});
		await waitUntil(
			() => h.cues().includes("working"),
			5_000,
			"turn A working cue",
		);
		await waitUntil(() => sse.length >= 1, 5_000, "turn A SSE attached");
		const stream = sse[0];

		// The operator interrupts: onset, then verifying.
		conn.sendJson({ type: "status", state: "speech_detected", episode_id: 62 });
		conn.sendJson({ type: "status", state: "verifying", episode_id: 62 });
		await waitUntil(
			() => h.cues().includes("verifying"),
			5_000,
			"verifying cue",
		);
		assert.equal(
			h.manager.turnDispatcher.isBargeInPending(binding),
			true,
			"barge-in hold pending while the interrupting speech is evaluated",
		);

		// Progress produced during the hold is fenced, not painted.
		stream.write(frame({ type: "text_delta", delta: "Opening Slack…" }));
		await new Promise((r) => setTimeout(r, 150));
		assert.equal(
			h.hudDisplayCalls.some((c) => c.text === "Opening Slack…"),
			false,
			"held while interrupting speech is evaluated",
		);

		// Neither anonymous nor older filters own the numbered interruption.
		// They cannot release held output or end verification.
		conn.sendJson({ type: "status", state: "filtered_bystander" });
		conn.sendJson({ type: "status", state: "insufficient_audio" });
		conn.sendJson({
			type: "status",
			state: "insufficient_audio",
			episode_id: 60,
		});
		await waitUntil(
			() => h.manager.getVoiceLockStats().insufficientAudioCount === 2,
		);
		assert.equal(h.manager.getVoiceLockStats().filteredCount, 1);
		await h.manager.liveCueChain;
		assert.equal(h.manager.turnDispatcher.isBargeInPending(binding), true);
		assert.deepEqual(h.cues(), ["working", "speech_detected", "verifying"]);

		// The interrupting speech was a bystander: no turn for it, but the running turn
		// must get its hold released — `listening` is the cue that does it in Swift.
		conn.sendJson({
			type: "status",
			state: "filtered_bystander",
			episode_id: 62,
		});
		await waitUntil(
			() => h.cues().includes("listening"),
			5_000,
			"listening cue releases the barge-in hold",
		);
		assert.deepEqual(h.cues(), [
			"working",
			"speech_detected",
			"verifying",
			"listening",
		]);
		assert.equal(
			h.manager.turnDispatcher.isBargeInPending(binding),
			false,
			"turn dispatcher released its hold",
		);

		// The held progress replays and the running turn's final answer still lands.
		await waitUntil(
			() => h.hudDisplayCalls.some((c) => c.text === "Opening Slack…"),
			5_000,
			"held delta replayed after release",
		);
		stream.write(
			frame({
				type: "message_end",
				message: {
					role: "assistant",
					id: "reply-61",
					content: "Slack is open on #general.",
				},
			}) + frame({ type: "agent_end" }),
		);
		await waitUntil(
			() =>
				h.hudDisplayCalls.some((c) => c.text === "Slack is open on #general."),
			5_000,
			"final answer displayed",
		);
		await waitUntil(
			() => !h.manager.activeDirectTasks.size,
			5_000,
			"turn done",
		);
		await new Promise((r) => setTimeout(r, 150));
		const terminal = h.hudDisplayCalls.filter((c) => c.state !== "streaming");
		assert.equal(terminal.length, 1, "one terminal answer card");
		assert.equal(terminal[0].text, "Slack is open on #general.");
		assert.equal(terminal[0].announce, true, "the answer is spoken");
		assert.equal(
			h.cues().includes("settled"),
			false,
			"no spurious settled cue for the released turn",
		);
	});
});

// PR #2707 round 1 M2: the verifying watchdog logs "recovering HUD to listening" — it is
// the backstop for a lost terminal frame, which is exactly the barge-in-while-working
// case, so its relay must land even while a direct turn is active.
test("Voice HUD watchdog: expiry relays listening while a direct turn is running and leaves the turn untouched", async () => {
	await withRoutedMic(
		async (h) => {
			const binding = "synthetic-watchdog-during-turn";
			const conn = await h.startLive(binding);
			const sse = [];
			h.holdAnswer = (res) => sse.push(res);
			conn.sendJson({
				type: "transcript.admitted",
				episode_id: 71,
				segment_seq: 1,
				text: "Open Slack.",
				admission: { admitted: true },
			});
			await waitUntil(() => h.cues().includes("working"), 5_000, "working cue");
			await waitUntil(() => sse.length >= 1, 5_000, "SSE attached");
			conn.sendJson({
				type: "status",
				state: "speech_detected",
				episode_id: 72,
			});
			conn.sendJson({ type: "status", state: "verifying", episode_id: 72 });
			await waitUntil(
				() => h.cues().includes("verifying"),
				5_000,
				"verifying cue",
			);
			await waitUntil(
				() => h.cues().at(-1) === "listening" && h.cues().length === 4,
				5_000,
				"watchdog expiry relayed listening during the turn",
			);
			assert.deepEqual(h.cues(), [
				"working",
				"speech_detected",
				"verifying",
				"listening",
			]);
			assert.equal(
				h.manager.activeDirectTasks.has(binding),
				true,
				"the running turn is untouched by the watchdog",
			);
			assert.equal(
				h.manager.turnDispatcher.isBargeInPending(binding),
				true,
				"a timer never releases the barge-in fence",
			);
		},
		true,
		{ voiceVerifyingWatchdogMs: 150 },
	);
});

// Voice HUD residual A: a hung provider turn is silent. `ASSISTANT_REPLY_TIMEOUT_MS`
// (120 s) settles the observed turn with no answer; the Pill's working/"Thinking…"
// card simply vanished and the user never got an outcome. The reply-timeout settle
// now carries `timedOut` so the live voice path shows the same self-dismissing
// `voice_lock.refused.generic` retry note the daemon's `turn_timeout` uses.
test("Live voice: a hung turn that hits the reply timeout shows the retry note after settling instead of vanishing", async () => {
	await withRoutedMic(
		async (h) => {
			const binding = "synthetic-reply-timeout";
			const conn = await h.startLive(binding);
			const sse = [];
			h.holdAnswer = (res) => sse.push(res);
			conn.sendJson({
				type: "transcript.admitted",
				episode_id: 61,
				segment_seq: 1,
				text: "Open Slack.",
				admission: { admitted: true },
			});
			await waitUntil(() => h.cues().includes("working"), 5_000, "working cue");
			await waitUntil(() => sse.length === 1, 5_000, "held SSE response");
			// The 180 ms thinking fallback is all the provider ever gives: no delta,
			// no `computer_hud_display`, no answer.
			await waitUntil(
				() => h.hudDisplayCalls.length === 1,
				5_000,
				"thinking fallback card",
			);
			assert.equal(h.hudDisplayCalls[0].state, "streaming");
			assert.equal(h.hudDisplayCalls[0].text, "");
			await waitUntil(
				() => h.cues().includes("refused"),
				5_000,
				"reply-timeout retry note",
			);
			assert.deepEqual(
				h.cues(),
				["working", "settled", "refused"],
				"settle first, then the note — the order the daemon turn_timeout path relays",
			);
			const refused = h.cueCalls.filter((c) => c.cue === "refused");
			assert.equal(refused.length, 1);
			assert.equal(refused[0].code, "reply_timeout");
			assert.equal(refused[0].binding_id, binding);
			assert.equal(
				h.hudDisplayCalls.filter((c) => c.state !== "streaming").length,
				0,
				"there was no answer: the note is the outcome",
			);
			assert.equal(
				h.manager.activeDirectTasks.size,
				0,
				"the hung turn is over",
			);
		},
		true,
		{ assistantReplyTimeoutMs: 250 },
	);
});

// Voice HUD residual C: a follow-up admitted while an earlier turn is still running
// is queued onto that run (steer), so its answer can only arrive after the run ends.
// Its observer used to take the reply-timeout settle on its own 120 s budget: the
// Pill settled and the queued answer, arriving later, had no observer left. A queued
// follow-up now keeps its observation through the reply timeout.
const QUEUED_STEER_FRAME = (payload) =>
	`data: ${JSON.stringify({ type: "event", payload })}\n\n`;

async function startQueuedSteerBehindHungTurn(h) {
	const binding = "synthetic-queued-steer";
	const conn = await h.startLive(binding);
	const sse = [];
	h.holdAnswer = (res) => sse.push(res);
	conn.sendJson({
		type: "transcript.admitted",
		episode_id: 71,
		segment_seq: 1,
		text: "Open Slack.",
		admission: { admitted: true },
	});
	await waitUntil(() => h.cues().includes("working"), 5_000, "first working");
	await waitUntil(() => sse.length === 1, 5_000, "held SSE response");
	// The user speaks again while turn 1 is still running: admitted as a steer
	// onto the running turn.
	conn.sendJson({ type: "status", state: "speech_detected", episode_id: 72 });
	conn.sendJson({ type: "status", state: "verifying", episode_id: 72 });
	conn.sendJson({
		type: "transcript.admitted",
		episode_id: 72,
		segment_seq: 2,
		text: "go to the general channel",
		admission: { admitted: true },
	});
	await waitUntil(
		() => h.cueCalls.filter((c) => c.cue === "working").length === 2,
		5_000,
		"steer working cue",
	);
	return { binding, stream: sse[0] };
}

// Live voice incident (session b78fd6119b59, 2026-12-26 17:46 local): the first
// utterance after summon arrived as two admitted segments of ONE speech episode
// — "Can you go to…" (episode 4, segment 1000002) then "OpenTable." (episode 4,
// segment 1000003) — because the daemon's short-command fallback STT snapshots
// its rolling PCM buffer per verdict. The second admission superseded the first
// turn's task 1 ms after dispatch and its own observer settled `undelivered`,
// leaving one spoken sentence as two turns. A same-episode segment belongs to
// the turn its episode already owns.
test("Live voice first utterance: a continuation segment of the active episode joins its turn", async () => {
	await withRoutedMic(async (h) => {
		const binding = "synthetic-live-continuation";
		const conn = await h.startLive(binding);
		const sse = [];
		h.holdAnswer = (res) => sse.push(res);

		conn.sendJson({
			type: "status",
			state: "speech_detected",
			episode_id: 4,
		});
		conn.sendJson({ type: "status", state: "verifying", episode_id: 4 });
		conn.sendJson({
			type: "transcript.admitted",
			episode_id: 4,
			segment_seq: 1000002,
			text: "Can you go to...",
			admission: { admitted: true },
		});
		await waitUntil(
			() => h.cues().includes("working"),
			5_000,
			"working cue for the first segment",
		);
		await waitUntil(() => sse.length === 1, 5_000, "turn observer attached");
		const task = h.manager.activeDirectTasks.get(binding);
		assert.ok(task, "the first segment owns the live turn");

		// The pause-split rest of the same episode is admitted about 1 s later.
		conn.sendJson({
			type: "transcript.admitted",
			episode_id: 4,
			segment_seq: 1000003,
			text: "OpenTable.",
			admission: { admitted: true },
		});
		await waitUntil(
			() =>
				h.info.some((line) =>
					line.includes("joined its episode's active turn"),
				),
			5_000,
			"continuation folded into the active turn",
		);
		assert.equal(
			h.manager.activeDirectTasks.get(binding),
			task,
			"one episode owns one turn, not a second one",
		);
		assert.equal(
			task.controller.signal.aborted,
			false,
			"the active turn is not cancelled by its own continuation",
		);
		assert.equal(
			task.liveUtteranceText,
			"Can you go to... OpenTable.",
			"the utterance keeps every admitted word",
		);
		assert.equal(
			h.cueCalls.filter((c) => c.cue === "working").length,
			1,
			"one working cue for the one utterance",
		);
		assert.equal(h.cues().includes("settled"), false);

		// The one turn's observer must still deliver its answer to the HUD.
		sse[0].write(
			QUEUED_STEER_FRAME({
				type: "message_end",
				message: {
					role: "assistant",
					id: "reply-ep4",
					content: "OpenTable is open in Chrome.",
				},
			}) + QUEUED_STEER_FRAME({ type: "agent_end" }),
		);
		await waitUntil(
			() => h.manager.activeDirectTasks.size === 0,
			5_000,
			"the one turn settles on its answer",
		);
		const terminal = () =>
			h.hudDisplayCalls.filter((c) => c.state !== "streaming");
		assert.equal(
			terminal().length,
			1,
			"the answer reaches the HUD exactly once",
		);
		assert.equal(terminal()[0].text, "OpenTable is open in Chrome.");
		assert.equal(terminal()[0].announce, true);
		await new Promise((r) => setTimeout(r, 200));
		assert.equal(terminal().length, 1, "and stays exactly once");
		assert.equal(
			h.cues().includes("settled"),
			false,
			"an answered turn settles through its answer card, not a silent settle",
		);
	});
});

// The operator restates the command when the first attempt shows a provisional
// retry note: 17:46:08 "Can you go to Slack?" (episode 1) then 17:46:09 "Go to
// Slack." (episode 2). The repeat superseded the active live turn's task one
// second after dispatch and its own observer settled `undelivered`. A repeat of
// the in-flight live utterance belongs to the turn already answering it.
test("Live voice first utterance: a repeated command while its live turn is active joins that turn", async () => {
	await withRoutedMic(async (h) => {
		const binding = "synthetic-live-repeat";
		const conn = await h.startLive(binding);
		const sse = [];
		h.holdAnswer = (res) => sse.push(res);

		conn.sendJson({
			type: "transcript.admitted",
			episode_id: 1,
			segment_seq: 1,
			text: "Can you go to Slack?",
			admission: { admitted: true },
		});
		await waitUntil(
			() => h.cues().includes("working"),
			5_000,
			"working cue for the first command",
		);
		await waitUntil(() => sse.length === 1, 5_000, "turn observer attached");
		const task = h.manager.activeDirectTasks.get(binding);
		assert.ok(task, "the first command owns the live turn");

		conn.sendJson({
			type: "status",
			state: "speech_detected",
			episode_id: 2,
		});
		conn.sendJson({ type: "status", state: "verifying", episode_id: 2 });
		conn.sendJson({
			type: "transcript.admitted",
			episode_id: 2,
			segment_seq: 1000001,
			text: "Go to Slack.",
			admission: { admitted: true },
		});
		await waitUntil(
			() =>
				h.info.some((line) =>
					line.includes("repeat joined the turn already answering it"),
				),
			5_000,
			"repeat folded into the active turn",
		);
		assert.equal(
			h.manager.activeDirectTasks.get(binding),
			task,
			"the repeat is not a second turn",
		);
		assert.equal(
			task.controller.signal.aborted,
			false,
			"the repeat does not cancel the turn answering it",
		);
		assert.equal(
			h.cueCalls.filter((c) => c.cue === "working").length,
			1,
			"one working cue for the one command",
		);

		sse[0].write(
			QUEUED_STEER_FRAME({
				type: "message_end",
				message: {
					role: "assistant",
					id: "reply-ep1",
					content: "Slack is open on #general.",
				},
			}) + QUEUED_STEER_FRAME({ type: "agent_end" }),
		);
		await waitUntil(
			() => h.manager.activeDirectTasks.size === 0,
			5_000,
			"the one turn settles on its answer",
		);
		const terminal = () =>
			h.hudDisplayCalls.filter((c) => c.state !== "streaming");
		assert.equal(
			terminal().length,
			1,
			"the answer reaches the HUD exactly once",
		);
		assert.equal(terminal()[0].text, "Slack is open on #general.");
		assert.equal(
			h.cues().includes("settled"),
			false,
			"an answered turn needs no silent settle",
		);
	});
});

// The repeat fold only covers a command still being thought about: once the live
// turn has produced response output (a `computer_hud_display` event), a new
// utterance — even with the same words — is a fresh request that replaces the
// pending answer, per the live feedback contract.
test("Live voice first utterance: a repeat after the turn began responding replaces it", async () => {
	await withRoutedMic(async (h) => {
		const binding = "synthetic-live-repeat-after-response";
		const conn = await h.startLive(binding);
		const sse = [];
		h.holdAnswer = (res) => sse.push(res);

		conn.sendJson({
			type: "transcript.admitted",
			episode_id: 1,
			segment_seq: 1,
			text: "synthetic prompt",
			admission: { admitted: true },
		});
		await waitUntil(
			() => h.cues().includes("working"),
			5_000,
			"first working cue",
		);
		await waitUntil(() => sse.length === 1, 5_000, "observer attached");
		const firstTask = h.manager.activeDirectTasks.get(binding);
		assert.ok(firstTask, "the first live turn is active");

		// The turn has begun responding: a session HUD display reached the stream.
		sse[0].write(
			`data: ${JSON.stringify({
				type: "event",
				payload: {
					type: "computer_hud_display",
					source: "system2",
					generation: 1,
					hud_seq: 1,
					text: "working on it",
					state: "acting",
					speak: false,
					message_id: "msg-1",
				},
			})}\n\n`,
		);
		await waitUntil(
			() => h.hudDisplayCalls.some((c) => c.text === "working on it"),
			5_000,
			"response display observed",
		);

		conn.sendJson({
			type: "transcript.admitted",
			episode_id: 2,
			segment_seq: 2,
			text: "synthetic prompt",
			admission: { admitted: true },
		});
		await waitUntil(
			() => h.cueCalls.filter((c) => c.cue === "working").length === 2,
			5_000,
			"a repeat after the response started dispatches a new turn",
		);
		const secondTask = h.manager.activeDirectTasks.get(binding);
		assert.ok(
			secondTask && secondTask !== firstTask,
			"the new turn replaces the responding one",
		);
		assert.equal(
			firstTask.controller.signal.aborted,
			true,
			"the earlier turn is superseded",
		);
	});
});

// Guard for the fold above: a short first command admitted on its own (the
// short-utterance fallback path the operator relies on) still dispatches as its
// own turn and delivers its answer.
test("Live voice first utterance: a short command admitted alone still becomes its own turn", async () => {
	await withRoutedMic(async (h) => {
		const binding = "synthetic-live-short";
		const conn = await h.startLive(binding);
		const sse = [];
		h.holdAnswer = (res) => sse.push(res);

		conn.sendJson({
			type: "status",
			state: "speech_detected",
			episode_id: 2,
		});
		conn.sendJson({ type: "status", state: "verifying", episode_id: 2 });
		conn.sendJson({
			type: "transcript.admitted",
			episode_id: 2,
			segment_seq: 1000001,
			text: "Go to Slack.",
			admission: { admitted: true },
		});
		await waitUntil(
			() => h.cues().includes("working"),
			5_000,
			"short command dispatches",
		);
		await waitUntil(() => sse.length === 1, 5_000, "turn observer attached");
		const task = h.manager.activeDirectTasks.get(binding);
		assert.ok(task, "the short command owns a turn");
		assert.equal(task.liveUtteranceText, "Go to Slack.");

		sse[0].write(
			QUEUED_STEER_FRAME({
				type: "message_end",
				message: {
					role: "assistant",
					id: "reply-short",
					content: "Opened Slack.",
				},
			}) + QUEUED_STEER_FRAME({ type: "agent_end" }),
		);
		await waitUntil(
			() => h.manager.activeDirectTasks.size === 0,
			5_000,
			"the short command settles on its answer",
		);
		const terminal = () =>
			h.hudDisplayCalls.filter((c) => c.state !== "streaming");
		assert.equal(terminal().length, 1);
		assert.equal(terminal()[0].text, "Opened Slack.");
	});
});

test("Live voice: a follow-up steered behind a hung turn keeps its answer past the reply timeout", async () => {
	await withRoutedMic(
		async (h) => {
			const { binding, stream } = await startQueuedSteerBehindHungTurn(h);
			// The timeout window passes with no answer yet: the note (fix) or a
			// silent settle (base) marks that the queued observer reached it.
			await waitUntil(
				() => h.cues().includes("refused") || h.cues().includes("settled"),
				5_000,
				"reply timeout reached",
			);
			// The run ends and publishes the queued follow-up's answer.
			stream.write(
				QUEUED_STEER_FRAME({
					type: "message_end",
					message: {
						role: "assistant",
						id: "reply-72",
						content: "Opened #general.",
					},
				}) + QUEUED_STEER_FRAME({ type: "agent_end" }),
			);
			await waitUntil(
				() => h.manager.activeDirectTasks.size === 0,
				5_000,
				"turn settles on the queued answer",
			);
			const terminal = () =>
				h.hudDisplayCalls.filter((c) => c.state !== "streaming");
			assert.equal(
				terminal().length,
				1,
				"the follow-up answer reaches the HUD exactly once",
			);
			assert.equal(terminal()[0].text, "Opened #general.");
			assert.equal(terminal()[0].announce, true);
			assert.equal(terminal()[0].binding_id, binding);
			await new Promise((r) => setTimeout(r, 400));
			assert.equal(
				terminal().length,
				1,
				"and still exactly once after the next timeout window",
			);
			assert.equal(
				h.cueCalls.some(
					(c) => c.cue === "refused" && c.code === "reply_timeout",
				),
				true,
				"the queued follow-up's timeout shows the retry note instead of silence",
			);
			assert.equal(
				h.cues().includes("settled"),
				false,
				"the answer is the outcome: no silent settle before or after it",
			);
		},
		true,
		{ assistantReplyTimeoutMs: 250 },
	);
});

test("Live voice: a queued follow-up behind a hung turn shows the retry note once and never settles the Pill", async () => {
	await withRoutedMic(
		async (h) => {
			const { binding } = await startQueuedSteerBehindHungTurn(h);
			await waitUntil(
				() => h.cueCalls.some((c) => c.cue === "refused"),
				5_000,
				"queued follow-up retry note",
			);
			const refused = h.cueCalls.filter((c) => c.cue === "refused");
			assert.equal(refused.length, 1);
			assert.equal(refused[0].code, "reply_timeout");
			assert.equal(refused[0].binding_id, binding);
			assert.equal(
				h.cues().includes("settled"),
				false,
				"a queued follow-up's timeout must not settle the Pill",
			);
			// Several more timeout windows pass with still no answer: the note is
			// shown once and the observer stays attached.
			await new Promise((r) => setTimeout(r, 700));
			assert.equal(
				h.cueCalls.filter((c) => c.cue === "refused").length,
				1,
				"the retry note is shown once per queued turn",
			);
			assert.equal(h.cues().includes("settled"), false);
			assert.equal(h.manager.activeDirectTasks.size, 1);
		},
		true,
		{ assistantReplyTimeoutMs: 250 },
	);
});

// Live voice incident (session b78fd6119b59, 2026-12-26 09:29-09:31): the answer card
// landed while the run was still open, then the HUD click aborted the voice stream.
// The terminal display had already moved Swift to `.idle`, but the abort path posted
// no `settled` cue at all (`settled` required `!aborted && !answered`), so the Pill and
// its working card never returned to rest. An abort after an answer reached the HUD
// must now settle Swift exactly once.
test("Live voice HUD settle: a stop after the answer was displayed posts exactly one settled cue", async () => {
	await withRoutedMic(async (h) => {
		const binding = "synthetic-abort-after-answer";
		const conn = await h.startLive(binding);
		const sse = [];
		h.holdAnswer = (res) => sse.push(res);
		const frame = (payload) =>
			`data: ${JSON.stringify({ type: "event", payload })}\n\n`;

		conn.sendJson({ type: "status", state: "speech_detected", episode_id: 81 });
		conn.sendJson({ type: "status", state: "verifying", episode_id: 81 });
		conn.sendJson({
			type: "transcript.admitted",
			episode_id: 81,
			segment_seq: 1,
			text: "Open Slack.",
			admission: { admitted: true },
		});
		await waitUntil(
			() => h.cues().includes("working"),
			5_000,
			"working cue for the admitted turn",
		);
		await waitUntil(
			() => sse.length === 1,
			5_000,
			"turn SSE observer attached",
		);
		const stream = sse[0];

		// The answer card is displayed while the run is still open.
		stream.write(
			frame({
				type: "computer_hud_display",
				state: "done",
				text: "Slack is open on #general.",
				generation: 1,
				hud_seq: 1,
				source: "system2",
			}),
		);
		await waitUntil(
			() =>
				h.hudDisplayCalls.some((c) => c.text === "Slack is open on #general."),
			5_000,
			"answer card displayed",
		);
		const task = h.manager.activeDirectTasks.get(binding);
		assert.ok(task, "the turn is still open after its answer card");
		assert.equal(task.controller.signal.aborted, false);
		assert.equal(
			h.hudDisplayCalls.filter((c) => c.state !== "streaming").length,
			1,
			"exactly one answer card before the abort",
		);

		// The user stops the turn from the HUD after that answer was shown.
		h.pushEvent({
			kind: "direct_cancel",
			request_id: task.requestId,
			binding_id: binding,
			reason: "stop_button",
		});
		await waitUntil(
			() => !h.manager.activeDirectTasks.size,
			5_000,
			"aborted task cleared",
		);
		await waitUntil(
			() => h.cues().includes("settled"),
			5_000,
			"settled cue after the aborted answered turn",
		);
		await new Promise((r) => setTimeout(r, 150));
		const settled = h.cueCalls.filter((c) => c.cue === "settled");
		assert.equal(
			settled.length,
			1,
			"exactly one settled cue for the aborted answered turn",
		);
		assert.equal(settled[0].binding_id, binding);
		assert.equal(settled[0].request_id, task.requestId);
		assert.equal(
			h.hudDisplayCalls.filter((c) => c.state !== "streaming").length,
			1,
			"the abort adds no second answer card",
		);
	});
});

test("Live voice HUD settle: a normal answered turn settles once through its answer card and posts no settled cue", async () => {
	await withRoutedMic(async (h) => {
		const binding = "synthetic-answered-once";
		const conn = await h.startLive(binding);
		const sse = [];
		h.holdAnswer = (res) => sse.push(res);
		const frame = (payload) =>
			`data: ${JSON.stringify({ type: "event", payload })}\n\n`;

		conn.sendJson({ type: "status", state: "speech_detected", episode_id: 82 });
		conn.sendJson({ type: "status", state: "verifying", episode_id: 82 });
		conn.sendJson({
			type: "transcript.admitted",
			episode_id: 82,
			segment_seq: 1,
			text: "Open Slack.",
			admission: { admitted: true },
		});
		await waitUntil(
			() => h.cues().includes("working"),
			5_000,
			"working cue for the admitted turn",
		);
		await waitUntil(
			() => sse.length === 1,
			5_000,
			"turn SSE observer attached",
		);
		const stream = sse[0];

		stream.write(
			frame({
				type: "computer_hud_display",
				state: "done",
				text: "Slack is open on #general.",
				generation: 1,
				hud_seq: 1,
				source: "system2",
			}) + frame({ type: "agent_end" }),
		);
		await waitUntil(
			() =>
				h.hudDisplayCalls.some((c) => c.text === "Slack is open on #general."),
			5_000,
			"answer card displayed",
		);
		await waitUntil(
			() => !h.manager.activeDirectTasks.size,
			5_000,
			"answered turn done",
		);
		await new Promise((r) => setTimeout(r, 150));
		const terminal = h.hudDisplayCalls.filter((c) => c.state !== "streaming");
		assert.equal(terminal.length, 1, "one terminal answer card");
		assert.equal(terminal[0].text, "Slack is open on #general.");
		assert.equal(terminal[0].announce, true, "the answer is spoken");
		assert.equal(
			h.cueCalls.filter((c) => c.cue === "settled").length,
			0,
			"the answer card itself settles the Pill: no extra settled cue (no double post)",
		);
	});
});

// Live-voice incident (session b78fd6119b59, 2026-12-26 22:08 local): the second
// utterance ("go to the general channel") died mid-verification with `4503
// upstream_error`. Stage A fell back, but the words already spoken were dropped:
// the bridge had forwarded the PCM and kept nothing, so the operator saw nothing
// happen and had to say it again 36 s later. The bridge now holds the ONE
// in-flight utterance (plus a 300 ms pre-roll, memory only) and the desktop
// replays it through the Stage A `/v1/desktop/voice/utterance` door once the
// fallback is listening — the same STT + admission a companion Stage A take gets.
// A replay that cannot be admitted shows the retry note; never silence.
test("Stage B: a 4503 upstream_error while verifying replays the in-flight utterance to the Stage A utterance door", async () => {
	const { host, cleanup: cleanupHost } = await loadModules();
	let h = null;
	try {
		await withTempDir(async (dir) => {
			h = await startLiveRound2Harness(host, dir, "unit-test-live-replay");
			assert.equal(await h.manager.start(), true);

			const forms = [];
			const sse = [];
			h.holdAnswer = (res) => sse.push(res);
			h.utterance = (res, raw) => {
				forms.push(raw);
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						status: 200,
						result: {
							text: "go to the general channel",
							admission: { admitted: true, status: "admitted" },
						},
					}),
				);
			};
			// Companion Hop-1 PCM frames (8-byte sample offset + 16 kHz mono Int16 LE).
			// ASCII-filled samples so the multipart body shows exactly which audio survived.
			const pcmFrame = (offsetSamples, fill) => {
				const payload = Buffer.alloc(8 + 640, fill);
				payload.writeBigUInt64LE(BigInt(offsetSamples), 0);
				return encodeVoiceStreamFrame(0x01, payload);
			};
			const frame = (payload) =>
				`data: ${JSON.stringify({ type: "event", payload })}\n\n`;

			const binding = "direct-live-4503-replay";
			const conn = await h.startLive(binding);
			h.reset();

			// pre-roll before speech onset, then the utterance itself
			h.activeStreamRes.write(pcmFrame(0, 0x5a)); // "Z" x 640
			conn.sendJson({
				type: "status",
				state: "speech_detected",
				episode_id: 1,
			});
			await waitUntil(
				() => h.manager.getVoiceLockLiveState().cue === "speech_detected",
				2000,
				"speech cue relayed",
			);
			h.activeStreamRes.write(pcmFrame(320, 0x41)); // "A" x 640
			h.activeStreamRes.write(pcmFrame(640, 0x42)); // "B" x 640
			conn.sendJson({ type: "status", state: "verifying", episode_id: 1 });
			await waitUntil(
				() => h.manager.getVoiceLockLiveState().cue === "verifying",
				2000,
				"verifying cue relayed",
			);
			await waitUntil(
				() => conn.receivedBinary.length >= 3,
				2000,
				"pcm forwarded to the daemon",
			);

			conn.sendJson({
				type: "session.closed",
				reason: "upstream_error",
				close_code: 4503,
				fallback: "stage_a",
			});
			conn.closeWithCode(4503, "upstream_error");

			await waitUntil(
				() => forms.length === 1,
				3000,
				"the in-flight utterance replayed to the Stage A utterance door",
			);
			await waitUntil(
				() => h.manager.getVoiceLockLiveState().mode === "stage_a_fallback",
				3000,
				"Stage A fallback listening",
			);
			assert.equal(
				forms.length,
				1,
				"exactly ONE replay for the one dropped utterance",
			);
			const body = forms[0];
			assert.ok(
				body.includes('name="session_id"'),
				"replay is bound to the live session",
			);
			assert.ok(
				body.includes("b1b2c3d4e508"),
				"replay carries the bound session id",
			);
			assert.ok(
				body.includes("RIFF") && body.includes("WAVE"),
				"replay is a WAV upload (the Stage A utterance door), not a text steer",
			);
			assert.ok(
				body.includes("Z".repeat(640) + "A".repeat(640) + "B".repeat(640)),
				"replay carries the pre-roll and every PCM frame of the utterance in order",
			);
			assert.equal(
				body.includes("require_voiceprint"),
				false,
				"Stage A fallback replays without a voiceprint gate (the live check was the gate)",
			);
			assert.ok(
				h.voiceToggleCalls.some((c) => (c.params ?? c).enabled === true),
				"the replay follows the Stage A fallback enable (no timer waits on it)",
			);
			// The words still become the turn: working cue -> observed answer card.
			await waitUntil(
				() => h.cues().includes("working"),
				3000,
				"the replay shows its working card",
			);
			await waitUntil(
				() => sse.length === 1,
				3000,
				"replay turn observer attached",
			);
			sse[0].write(
				frame({
					type: "message_end",
					message: {
						role: "assistant",
						id: "reply-replay",
						content: "Opening #general.",
					},
				}) + frame({ type: "agent_end" }),
			);
			await waitUntil(
				() => h.hudDisplayCalls.some((c) => c.text === "Opening #general."),
				5000,
				"the replayed turn's answer displayed",
			);
			await waitUntil(
				() => h.manager.activeDirectTasks.size === 0,
				5000,
				"the replayed turn settled",
			);
			assert.equal(h.notices.length, 0, "no Voice Lock fail-closed notice");

			// The utterance audio is taken exactly once: the bridge handed its one window
			// over and `takeInterruptedUtteranceAudio` is the only reader. Taking it twice
			// (a real second caller, not a sleep) is pinned by the bridge window test.
			assert.equal(
				forms.length,
				1,
				"no second replay after the replayed turn settled",
			);
			await h.manager.toggleVoice({ enabled: false, bindingId: binding });

			// --- Replay refused: the working card SETTLES first, then the retry note ---
			// An unsettled `working` cue turns into Swift's persistent "Thinking…" card,
			// which would cover the note; the note must land after the settle.
			const binding2 = "direct-live-4503-replay-refused";
			const conn2 = await h.startLive(binding2);
			h.reset();
			const refusedForms = [];
			h.utterance = (res) => {
				refusedForms.push(1);
				res.writeHead(409, { "content-type": "application/json" });
				res.end(
					JSON.stringify({ detail: { code: "duplicate_different_input" } }),
				);
			};
			conn2.sendJson({
				type: "status",
				state: "speech_detected",
				episode_id: 7,
			});
			await waitUntil(
				() => h.manager.getVoiceLockLiveState().cue === "speech_detected",
				2000,
				"speech cue relayed (refusal case)",
			);
			h.activeStreamRes.write(pcmFrame(0, 0x41));
			conn2.sendJson({ type: "status", state: "verifying", episode_id: 7 });
			await waitUntil(
				() => conn2.receivedBinary.length >= 1,
				2000,
				"pcm forwarded (refusal case)",
			);
			conn2.sendJson({
				type: "session.closed",
				reason: "upstream_error",
				close_code: 4503,
				fallback: "stage_a",
			});
			conn2.closeWithCode(4503, "upstream_error");
			await waitUntil(
				() => h.cues().includes("refused"),
				3000,
				"retry note shown for the refused replay",
			);
			assert.equal(refusedForms.length, 1);
			assert.deepEqual(
				h.cues().slice(-3),
				["working", "settled", "refused"],
				"the refused replay settles its working card before the note",
			);
			const refused = h.cueCalls.filter((c) => c.cue === "refused").at(-1);
			assert.equal(refused.code, "live_replay_failed");
			assert.equal(refused.binding_id, binding2);
			assert.equal(
				h.cueCalls.filter((c) => c.cue === "settled").length,
				1,
				"exactly one settle for the refused replay",
			);

			// --- Replay refused with a pending approval: its own copy, not the retry note ---
			const binding3 = "direct-live-4503-replay-approval";
			const conn3 = await h.startLive(binding3);
			h.reset();
			h.utterance = (res) => {
				res.writeHead(409, { "content-type": "application/json" });
				res.end(JSON.stringify({ detail: { code: "approval_pending" } }));
			};
			conn3.sendJson({
				type: "status",
				state: "speech_detected",
				episode_id: 8,
			});
			await waitUntil(
				() => h.manager.getVoiceLockLiveState().cue === "speech_detected",
				2000,
				"speech cue relayed (approval case)",
			);
			h.activeStreamRes.write(pcmFrame(0, 0x41));
			conn3.sendJson({ type: "status", state: "verifying", episode_id: 8 });
			await waitUntil(
				() => conn3.receivedBinary.length >= 1,
				2000,
				"pcm forwarded (approval case)",
			);
			conn3.sendJson({
				type: "session.closed",
				reason: "upstream_error",
				close_code: 4503,
				fallback: "stage_a",
			});
			conn3.closeWithCode(4503, "upstream_error");
			await waitUntil(
				() => h.cues().includes("refused"),
				3000,
				"approval note shown for the refused replay",
			);
			assert.deepEqual(h.cues().slice(-3), ["working", "settled", "refused"]);
			assert.equal(
				h.cueCalls.filter((c) => c.cue === "refused").at(-1).code,
				"approval_pending",
				"a pending approval keeps its own copy instead of the generic retry note",
			);

			// --- Replay refused as quiet (a filtered bystander clip): silent, like a Stage A take ---
			const binding4 = "direct-live-4503-replay-quiet";
			const conn4 = await h.startLive(binding4);
			h.reset();
			const filteredBefore = h.manager.getVoiceLockStats().filteredCount;
			h.utterance = (res) => {
				res.writeHead(422, { "content-type": "application/json" });
				res.end(JSON.stringify({ detail: { code: "voice_lock_filtered" } }));
			};
			conn4.sendJson({
				type: "status",
				state: "speech_detected",
				episode_id: 9,
			});
			await waitUntil(
				() => h.manager.getVoiceLockLiveState().cue === "speech_detected",
				2000,
				"speech cue relayed (quiet case)",
			);
			h.activeStreamRes.write(pcmFrame(0, 0x41));
			conn4.sendJson({ type: "status", state: "verifying", episode_id: 9 });
			await waitUntil(
				() => conn4.receivedBinary.length >= 1,
				2000,
				"pcm forwarded (quiet case)",
			);
			conn4.sendJson({
				type: "session.closed",
				reason: "upstream_error",
				close_code: 4503,
				fallback: "stage_a",
			});
			conn4.closeWithCode(4503, "upstream_error");
			await waitUntil(
				() =>
					h.manager.getVoiceLockStats().filteredCount === filteredBefore + 1,
				3000,
				"the quiet refusal is counted like a Stage A take",
			);
			assert.deepEqual(
				h.cues().slice(-2),
				["working", "settled"],
				"a filtered replay stays quiet: no retry note",
			);
			assert.equal(
				h.cues().includes("refused"),
				false,
				"a quiet verdict never shows a note",
			);
		});
	} finally {
		if (h) await h.close();
		cleanupHost();
	}
});

// ---------------------------------------------------------------------------
// Live utterance replay (4503 mid-sentence fallback): bridge window invariants
// and the dispatcher's replay decisions.
// ---------------------------------------------------------------------------

async function loadVoiceBridgeModule() {
	if (!cachedBridgeModulePromise) {
		cachedBridgeModulePromise = (async () => {
			const cacheBase = join(REPO_ROOT, "node_modules", ".cache");
			mkdirSync(cacheBase, { recursive: true });
			const outDir = mkdtempSync(join(cacheBase, "lo-voice-bridge-build-"));
			cachedBridgeOutDir = outDir;
			const outFile = join(outDir, "voice-lock-live-bridge.mjs");
			await esbuild.build({
				entryPoints: [join(REPO_ROOT, "src/main/voice-lock-live-bridge.ts")],
				outfile: outFile,
				bundle: true,
				format: "esm",
				platform: "node",
				packages: "external",
			});
			return await import(pathToFileURL(outFile).href);
		})();
	}
	return cachedBridgeModulePromise;
}

/**
 * `count` companion Hop-1 PCM frames starting at frame `fromFrame`: 8-byte
 * sample offset + 640 ASCII-filled sample bytes, each distinguishable by
 * `fill(index)` so a replay body shows exactly which frames survived.
 */
function hop1PcmFrames(fromFrame, count, fill) {
	const frames = [];
	for (let i = 0; i < count; i += 1) {
		const index = fromFrame + i;
		const payload = Buffer.alloc(8 + 640, fill(index));
		payload.writeBigUInt64LE(BigInt(index * 320), 0);
		frames.push(encodeVoiceStreamFrame(0x01, payload));
	}
	return frames;
}

/**
 * Drives ONE VoiceLockLiveBridge against a fake daemon socket and a fake
 * companion `/voice/stream` body, so the bridge's memory-only utterance window
 * is exercised deterministically: no loopback, no sleeps, no wall clock.
 */
async function startFakeLiveBridge(bridgeMod, options = {}) {
	const sessionId = options.sessionId ?? "synthetic-live-session";
	const listeners = new Map();
	const fire = (type, event) => {
		for (const fn of [...(listeners.get(type) ?? [])]) fn(event);
	};
	const sent = [];
	const ws = {
		readyState: 0,
		send(data) {
			sent.push(data);
		},
		close(code = 1000, reason = "") {
			if (ws.readyState === 3) return;
			ws.readyState = 3;
			fire("close", { code, reason });
		},
		addEventListener(type, fn, addOptions) {
			if (!listeners.has(type)) listeners.set(type, new Set());
			const entry =
				addOptions?.once === true
					? (event) => {
							listeners.get(type)?.delete(entry);
							fn(event);
						}
					: fn;
			listeners.get(type).add(entry);
		},
	};
	let streamController = null;
	const body = new ReadableStream({
		start(controller) {
			streamController = controller;
		},
	});
	const statuses = [];
	const closed = [];
	const bridge = new bridgeMod.VoiceLockLiveBridge({
		bindingId: "fake-live-binding",
		sessionId,
		daemonBaseUrl: "http://127.0.0.1:9",
		daemonToken: "test-token",
		openCompanionStream: async () => new Response(body, { status: 200 }),
		createWebSocket: () => ws,
		flushDrainMs: 0,
		onStatus: (event) => statuses.push(event),
		onClosed: (outcome) => closed.push(outcome),
	});
	const starting = bridge.start();
	ws.readyState = 1;
	fire("open", {});
	assert.deepEqual(await starting, { ok: true }, "fake live bridge starts");
	const forwarded = () => sent.filter((d) => typeof d !== "string").length;
	const daemonSend = (message) =>
		fire("message", { data: JSON.stringify(message) });
	const push = (...frames) => {
		for (const frame of frames) streamController.enqueue(frame);
	};
	const waitForwarded = (count) =>
		waitUntil(
			() => forwarded() >= count,
			2_000,
			`${count} PCM frames forwarded to the daemon`,
		);
	/** Ends the live session the way a 4503 upstream_error does, mid-utterance. */
	const closeWith4503 = async () => {
		daemonSend({
			type: "session.closed",
			reason: "upstream_error",
			close_code: 4503,
			fallback: "stage_a",
		});
		ws.close(4503, "upstream_error");
		await waitUntil(() => closed.length === 1, 2_000, "live bridge closed");
		return closed[0];
	};
	return {
		bridge,
		ws,
		statuses,
		closed,
		daemonSend,
		push,
		waitForwarded,
		closeWith4503,
	};
}

test("Live voice bridge window: the 300 ms pre-roll is trimmed and a repeated speech_detected keeps the utterance whole", async () => {
	const mod = await loadVoiceBridgeModule();
	const live = await startFakeLiveBridge(mod);

	// 20 pre-roll frames before speech onset (12 800 bytes): the window keeps only
	// the newest 300 ms (9 600 bytes = frames 5..19), so frames 0..4 are already gone.
	live.push(...hop1PcmFrames(0, 20, (i) => 0x61 + i));
	await live.waitForwarded(20);
	live.daemonSend({ type: "status", state: "speech_detected", episode_id: 1 });
	live.push(
		...hop1PcmFrames(20, 1, () => 0x41), // "A" x 640
		...hop1PcmFrames(21, 1, () => 0x42), // "B" x 640
	);
	await live.waitForwarded(22);
	// A repeated speech_detected and the verifying cue for the same utterance must
	// not move the onset forward and drop the head of the utterance.
	live.daemonSend({ type: "status", state: "speech_detected", episode_id: 1 });
	live.daemonSend({ type: "status", state: "verifying", episode_id: 1 });
	live.push(...hop1PcmFrames(22, 1, () => 0x43)); // "C" x 640
	await live.waitForwarded(23);

	const outcome = await live.closeWith4503();
	assert.equal(outcome.fallbackToStageA, true, "4503 fails open to Stage A");
	const interrupted = live.bridge.takeInterruptedUtteranceAudio();
	assert.ok(
		interrupted,
		"the in-flight utterance is handed over on the fallback",
	);
	assert.equal(interrupted.sampleRateHz, 16_000);
	const expectedPreRoll = Array.from({ length: 15 }, (_, i) =>
		String.fromCharCode(0x61 + 5 + i).repeat(640),
	).join("");
	assert.equal(
		Buffer.from(interrupted.pcm).toString("latin1"),
		expectedPreRoll + "A".repeat(640) + "B".repeat(640) + "C".repeat(640),
		"the replay is the last 300 ms of pre-roll plus every utterance frame in order",
	);
});

test("Live voice bridge window: what is retained never exceeds 12 s, pre-roll included", async () => {
	const mod = await loadVoiceBridgeModule();
	const live = await startFakeLiveBridge(mod);
	const fill = (i) => 0x30 + (i % 10); // "0".."9"
	live.push(...hop1PcmFrames(0, 20, fill));
	await live.waitForwarded(20);
	live.daemonSend({ type: "status", state: "speech_detected", episode_id: 1 });
	// 700 utterance frames (700 * 640 = 448 000 bytes) is past the 12 s (384 000
	// byte) cap, so the window has to trim its own head while the utterance runs.
	live.push(...hop1PcmFrames(20, 700, fill));
	await live.waitForwarded(720);
	await live.closeWith4503();
	const interrupted = live.bridge.takeInterruptedUtteranceAudio();
	assert.ok(interrupted);
	const pcm = Buffer.from(interrupted.pcm);
	assert.equal(
		pcm.byteLength,
		384_000,
		"12 s of 16 kHz mono Int16 LE, no more",
	);
	const expected = [];
	for (let i = 120; i < 720; i += 1) {
		expected.push(String.fromCharCode(fill(i)).repeat(640));
	}
	assert.equal(
		pcm.toString("latin1"),
		expected.join(""),
		"the cap trims from the head: what remains is exactly the newest 12 s",
	);
});

test("Live voice bridge window: the utterance is taken exactly once — a second caller gets nothing", async () => {
	const mod = await loadVoiceBridgeModule();
	const live = await startFakeLiveBridge(mod);
	live.push(...hop1PcmFrames(0, 1, () => 0x5a));
	live.daemonSend({ type: "status", state: "speech_detected", episode_id: 6 });
	live.push(...hop1PcmFrames(1, 1, () => 0x41));
	await live.waitForwarded(2);
	await live.closeWith4503();
	const first = live.bridge.takeInterruptedUtteranceAudio();
	assert.ok(first, "the first caller gets the dropped utterance");
	assert.equal(
		Buffer.from(first.pcm).toString("latin1"),
		"Z".repeat(640) + "A".repeat(640),
	);
	assert.equal(
		live.bridge.takeInterruptedUtteranceAudio(),
		null,
		"a real second caller gets nothing: the window is scrubbed as it is handed over",
	);
});

test("Live voice bridge window: every verdict scrubs the utterance, so a later 4503 replays nothing", async () => {
	const mod = await loadVoiceBridgeModule();
	const verdicts = [
		[
			"anonymous bystander during numbered speech",
			(live) =>
				live.daemonSend({ type: "status", state: "filtered_bystander" }),
		],
		[
			"anonymous short audio during numbered speech",
			(live) =>
				live.daemonSend({ type: "status", state: "insufficient_audio" }),
		],
		[
			"status listening",
			(live) => live.daemonSend({ type: "status", state: "listening" }),
		],
		[
			"transcript.admitted",
			(live) =>
				live.daemonSend({
					type: "transcript.admitted",
					episode_id: 3,
					segment_seq: 1,
					text: "Open the PR.",
					admission: { admitted: true, status: "admitted" },
				}),
		],
		[
			"transcript.refused",
			(live) =>
				live.daemonSend({
					type: "transcript.refused",
					episode_id: 3,
					segment_seq: 1,
					status: 409,
					code: "duplicate_different_input",
				}),
		],
		["requestDiscard", (live) => live.bridge.requestDiscard()],
		[
			"a fresh session.ready",
			(live) =>
				live.daemonSend({
					type: "session.ready",
					session_id: "synthetic-live-session",
					live_session_id: "fresh",
					resumed: false,
				}),
		],
	];
	for (const [name, verdict] of verdicts) {
		const live = await startFakeLiveBridge(mod);
		live.push(...hop1PcmFrames(0, 20, () => 0x5a));
		await live.waitForwarded(20);
		live.daemonSend({
			type: "status",
			state: "speech_detected",
			episode_id: 3,
		});
		live.push(...hop1PcmFrames(20, 2, () => 0x41));
		await live.waitForwarded(22);
		verdict(live);
		const outcome = await live.closeWith4503();
		assert.equal(
			outcome.fallbackToStageA,
			true,
			`${name}: a 4503 still fails open`,
		);
		assert.equal(
			live.bridge.takeInterruptedUtteranceAudio(),
			null,
			`${name}: the finished utterance is gone — nothing is replayed`,
		);
	}

	// A close that is NOT a Stage A handoff (voice disabled) scrubs it too.
	const disabled = await startFakeLiveBridge(mod);
	disabled.push(...hop1PcmFrames(0, 1, () => 0x5a));
	disabled.daemonSend({
		type: "status",
		state: "speech_detected",
		episode_id: 4,
	});
	disabled.push(...hop1PcmFrames(1, 1, () => 0x41));
	await disabled.waitForwarded(2);
	disabled.daemonSend({
		type: "session.closed",
		reason: "voice_not_enabled",
		close_code: 1000,
		fallback: null,
	});
	disabled.ws.close(1000, "voice_not_enabled");
	await waitUntil(
		() => disabled.closed.length === 1,
		2_000,
		"non-fallback close settled",
	);
	assert.equal(
		disabled.closed[0].fallbackToStageA,
		false,
		"voice disabled is not a Stage A handoff",
	);
	assert.equal(
		disabled.bridge.takeInterruptedUtteranceAudio(),
		null,
		"a non-fallback close scrubs the window",
	);

	// stopNow (process exit) scrubs it as well.
	const stopping = await startFakeLiveBridge(mod);
	stopping.push(...hop1PcmFrames(0, 1, () => 0x5a));
	stopping.daemonSend({
		type: "status",
		state: "speech_detected",
		episode_id: 5,
	});
	stopping.push(...hop1PcmFrames(1, 1, () => 0x41));
	await stopping.waitForwarded(2);
	stopping.bridge.stopNow();
	assert.equal(
		stopping.bridge.takeInterruptedUtteranceAudio(),
		null,
		"stopNow scrubs the window",
	);
});

/**
 * Dispatcher-level replay rig: the real TurnDispatcher + SessionStreamManager
 * from a live ComputerHostManager, with the utterance door, the cue poster and
 * the note poster stubbed so one ordered `events` list shows exactly what the
 * operator would see, and in which order.
 */
async function replayRig(t) {
	const rig = await settlementRig(t);
	const { dispatcher, bound } = rig;
	const { deps } = dispatcher;
	const events = [];
	const notes = [];
	const relayCalls = [];
	const observeCalls = [];
	let relayResult = {
		ok: false,
		status: 409,
		errorCode: "duplicate_different_input",
	};
	deps.leaseManager.getBindingSessionId = () => bound.sessionId;
	deps.leaseManager.isLeaseStillCurrent = () => true;
	deps.onMarkLiveCueConsumed = () => {};
	deps.postVoiceCue = async (_bindingId, cue) => {
		events.push(`cue:${cue}`);
		return "applied";
	};
	deps.noteVoiceOutcome = (_bindingId, code) => {
		events.push(`note:${code}`);
		notes.push(code);
	};
	deps.relayVoiceUtterance = async (req) => {
		relayCalls.push(req);
		return relayResult;
	};
	deps.streamManager.observeTurn = async (options) => {
		observeCalls.push({
			isSteer: options.isSteer,
			userPrompt: options.userPrompt,
		});
		return await new Promise((resolve) => {
			if (options.signal.aborted) {
				resolve("");
				return;
			}
			options.signal.addEventListener("abort", () => resolve(""), {
				once: true,
			});
		});
	};
	const owner = { id: "owner-replay", controller: new AbortController() };
	const replay = () =>
		dispatcher.replayInterruptedLiveUtterance({
			bindingId: "b",
			bound,
			owner,
			audio: { pcm: new Uint8Array(1280).fill(0x41), sampleRateHz: 16_000 },
		});
	return {
		...rig,
		deps,
		owner,
		events,
		notes,
		relayCalls,
		observeCalls,
		replay,
		setRelayResult: (next) => {
			relayResult = next;
		},
	};
}

test("Live replay: a refused replay settles its working card BEFORE the retry note (no stranded Thinking… card)", async (t) => {
	const rig = await replayRig(t);
	rig.replay();
	await waitUntil(
		() => rig.events.includes("note:live_replay_failed"),
		2_000,
		"refusal note posted",
	);
	assert.deepEqual(
		rig.events,
		["cue:working", "cue:settled", "note:live_replay_failed"],
		"the refused replay settles the working card first, then shows the retry note",
	);
	assert.equal(rig.relayCalls.length, 1, "one replay upload");
	assert.equal(rig.observeCalls.length, 0, "a refused replay observes no turn");
});

test("Live replay: refusals follow the Stage A refusal path (approval_pending forwarded, a quiet verdict stays silent)", async (t) => {
	const rig = await replayRig(t);

	rig.setRelayResult({ ok: false, status: 409, errorCode: "approval_pending" });
	rig.replay();
	await waitUntil(
		() => rig.events.includes("note:approval_pending"),
		2_000,
		"approval note posted",
	);
	assert.deepEqual(rig.events, [
		"cue:working",
		"cue:settled",
		"note:approval_pending",
	]);

	rig.events.length = 0;
	rig.setRelayResult({
		ok: false,
		status: 422,
		errorCode: "voice_lock_filtered",
		ignoredReason: "voice_lock_filtered",
	});
	rig.replay();
	await waitUntil(
		() => rig.events.includes("note:voice_lock_filtered"),
		2_000,
		"quiet verdict recorded",
	);
	assert.deepEqual(
		rig.events,
		["cue:working", "cue:settled", "note:voice_lock_filtered"],
		"a quiet verdict forwards its own code (the host counts it and shows no note)",
	);
});

test("Live replay: a lease re-bound between the bind and the upload never receives the utterance audio", async (t) => {
	const rig = await replayRig(t);
	rig.setRelayResult({
		ok: true,
		text: "Go to Slack.",
		admission: { admitted: true, status: "admitted" },
	});
	rig.deps.leaseManager.isLeaseStillCurrent = () => false;
	rig.replay();
	await waitUntil(
		() => rig.events.includes("note:live_replay_failed"),
		2_000,
		"retry note posted",
	);
	assert.equal(
		rig.relayCalls.length,
		0,
		"no upload on a re-bound session's relay",
	);
	assert.equal(rig.observeCalls.length, 0);
	assert.deepEqual(rig.events, [
		"cue:working",
		"cue:settled",
		"note:live_replay_failed",
	]);
});

for (const bargeIn of [false, true]) {
	test(`Live replay: ${bargeIn ? "a barge-in replay derives isSteer (the still-running turn is superseded)" : "a replay with nothing running is not a steer"}`, async (t) => {
		const rig = await replayRig(t);
		rig.setRelayResult({
			ok: true,
			text: "Go to the general channel.",
			admission: { admitted: true, status: "admitted" },
		});
		const previous = new AbortController();
		if (bargeIn) {
			rig.dispatcher.activeDirectTasks.set("b", {
				bindingId: "b",
				requestId: "previous-turn",
				sessionId: rig.bound.sessionId,
				controller: previous,
				submitted: true,
			});
		}
		rig.replay();
		await waitUntil(
			() => rig.observeCalls.length === 1,
			2_000,
			"replayed turn observes",
		);
		assert.equal(
			rig.observeCalls[0].isSteer,
			bargeIn,
			"isSteer is derived before launchDirectTask, the way Path 3 does",
		);
		assert.equal(
			previous.signal.aborted,
			bargeIn,
			"a barge-in replay aborts the turn it supersedes",
		);
		assert.equal(rig.observeCalls[0].userPrompt, "Go to the general channel.");
		assert.deepEqual(rig.events, ["cue:working"]);
	});
}

test("Live voice: a 4503 after the utterance's verdict replays nothing (an admitted utterance is never admitted twice)", async () => {
	await withRoutedMic(async (h) => {
		const binding = "synthetic-live-verdict-then-4503";
		const conn = await h.startLive(binding);
		const sse = [];
		h.holdAnswer = (res) => sse.push(res);
		const forms = [];
		h.utterance = (res, raw) => {
			forms.push(raw);
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					status: 200,
					result: {
						text: "Go to Slack.",
						admission: { admitted: true, status: "admitted" },
					},
				}),
			);
		};
		h.reset();
		const pcm = (offsetSamples, fill) => {
			const payload = Buffer.alloc(8 + 640, fill);
			payload.writeBigUInt64LE(BigInt(offsetSamples), 0);
			return encodeVoiceStreamFrame(0x01, payload);
		};

		h.activeStreamRes.write(pcm(0, 0x5a));
		conn.sendJson({ type: "status", state: "speech_detected", episode_id: 1 });
		await waitUntil(
			() => h.manager.getVoiceLockLiveState().cue === "speech_detected",
			2_000,
			"speech cue relayed (verdict case)",
		);
		h.activeStreamRes.write(pcm(320, 0x41));
		conn.sendJson({ type: "status", state: "verifying", episode_id: 1 });
		await waitUntil(
			() => conn.receivedBinary.length >= 2,
			2_000,
			"pcm forwarded (verdict case)",
		);
		// The live verdict admits the utterance: the words ARE the turn.
		conn.sendJson({
			type: "transcript.admitted",
			episode_id: 1,
			segment_seq: 1,
			text: "Go to Slack.",
			admission: { admitted: true },
		});
		await waitUntil(
			() => h.cues().includes("working"),
			5_000,
			"the admitted utterance is the live turn",
		);
		await waitUntil(() => sse.length === 1, 5_000, "turn observer attached");
		const task = h.manager.activeDirectTasks.get(binding);
		assert.ok(task, "the admitted utterance owns the turn");

		// Then the live service dies: the verdict already scrubbed the window, so the
		// Stage A fallback listens but replays NOTHING — one utterance, one admission.
		conn.sendJson({
			type: "session.closed",
			reason: "upstream_error",
			close_code: 4503,
			fallback: "stage_a",
		});
		conn.closeWithCode(4503, "upstream_error");
		await waitUntil(
			() => h.manager.getVoiceLockLiveState().mode === "stage_a_fallback",
			3_000,
			"Stage A fallback listening",
		);
		assert.equal(
			forms.length,
			0,
			"a verdict-cleared utterance is never uploaded again",
		);
		assert.equal(
			h.cueCalls.filter((c) => c.cue === "working").length,
			1,
			"one working cue: no double admission",
		);
		assert.equal(
			h.manager.activeDirectTasks.get(binding),
			task,
			"the admitted turn still owns the binding",
		);
	});
});
