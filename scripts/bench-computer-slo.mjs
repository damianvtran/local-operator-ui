#!/usr/bin/env node
/**
 * End-to-End `<300ms` SLO & All-Actions Benchmark Harness (`Wave D`).
 *
 * Runs strictly in an isolated scratch `HOME` / `LOCAL_OPERATOR_CONFIG_DIR` / `TMPDIR`
 * against:
 * 1. A deterministic loopback Core HTTP + persistent `/events` SSE server (`127.0.0.1:0`),
 * 2. The REAL compiled Swift `LocalOperatorComputer` companion daemon (`--headless --no-hotkey`,
 *    exercising real `ComputerHTTPServer`, `DirectEventQueue`, `LeaseManager`, and `AppDelegate`
 *    over real loopback TCP with zero focus theft),
 * 3. The REAL Electron `ComputerHostManager` + `SessionLeaseManager` + `SessionStreamManager`
 *    + `TurnDispatcher` (bundled via `esbuild` from `src/main/computer-host.ts`),
 * 4. The REAL Swift `LocalOperatorComputer --benchmark-actions` runner (offscreen `.prohibited`
 *    AppKit `PillPanel`/`ResponseCardPanel`, CoreGraphics event synthesis, hardware ImageIO
 *    JPEG/PNG, and zero-copy ≤64 MB `HFRFrameRingBuffer`).
 *
 * Emits both JSON and Markdown tables (`n, min, p50, p95, max, mean, SLO, PASS/FAIL`).
 * Reaps every spawned process by exact PID even on failure.
 */

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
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
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as esbuild from "esbuild";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");

const WARMUP_ITERS = 5;
const MEASURE_ITERS = 50;
const BENCH_ROOT_KEY = "b".repeat(64);
const BENCH_REVISION = "2".repeat(32);

function parseArg(name) {
	const idx = process.argv.indexOf(name);
	if (idx === -1 || idx + 1 >= process.argv.length) return null;
	return process.argv[idx + 1];
}

function round3(v) {
	return Math.round(v * 1000) / 1000;
}

function summarize(
	name,
	category,
	executionMode,
	samplesMs,
	warmup,
	sloMs,
	notes = null,
) {
	const sorted = [...samplesMs].sort((a, b) => a - b);
	const n = sorted.length;
	const pct = (p) => {
		if (n === 0) return 0;
		const i = Math.min(n - 1, Math.max(0, Math.round((n - 1) * p)));
		return sorted[i];
	};
	const minMs = sorted[0] ?? 0;
	const maxMs = sorted[n - 1] ?? 0;
	const p50Ms = pct(0.5);
	const p95Ms = pct(0.95);
	const meanMs = n === 0 ? 0 : sorted.reduce((a, b) => a + b, 0) / n;
	const pass = sloMs == null ? true : p95Ms <= sloMs;
	return {
		name,
		category,
		execution_mode: executionMode,
		n,
		warmup,
		min_ms: round3(minMs),
		p50_ms: round3(p50Ms),
		p95_ms: round3(p95Ms),
		max_ms: round3(maxMs),
		mean_ms: round3(meanMs),
		slo_ms: sloMs,
		pass,
		notes,
	};
}

function delay(ms) {
	return new Promise((r) => setTimeout(r, ms));
}

function findSwiftBinary() {
	const candidates = [
		join(
			REPO_ROOT,
			"native/computer/macos/.build/arm64-apple-macosx/release/LocalOperatorComputer",
		),
		join(
			REPO_ROOT,
			"native/computer/macos/.build/arm64-apple-macosx/debug/LocalOperatorComputer",
		),
		join(REPO_ROOT, "native/computer/macos/.build/debug/LocalOperatorComputer"),
	];
	for (const p of candidates) {
		if (existsSync(p)) return p;
	}
	throw new Error(
		`Compiled LocalOperatorComputer binary not found. Checked:\n${candidates.join("\n")}`,
	);
}

async function bundleHostModules() {
	const cacheBase = join(REPO_ROOT, "node_modules", ".cache");
	mkdirSync(cacheBase, { recursive: true });
	const outDir = mkdtempSync(join(cacheBase, "lo-bench-computer-slo-"));
	const hostOut = join(outDir, "computer-host.mjs");
	await esbuild.build({
		entryPoints: [join(REPO_ROOT, "src/main/computer-host.ts")],
		outfile: hostOut,
		bundle: true,
		format: "esm",
		platform: "node",
		packages: "external",
	});
	const mod = await import(pathToFileURL(hostOut).href);
	return {
		mod,
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

async function runSwiftBenchmarks(swiftBin, scratchDir) {
	const outPath = join(scratchDir, "swift-bench-actions.json");
	await new Promise((resolveRun, rejectRun) => {
		const child = spawn(
			swiftBin,
			["--benchmark-actions", "--output-json", outPath],
			{
				env: {
					...process.env,
					HOME: scratchDir,
					LOCAL_OPERATOR_CONFIG_DIR: join(scratchDir, "config-swift-bench"),
					TMPDIR: scratchDir,
				},
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
		let stderr = "";
		child.stderr.on("data", (chunk) => {
			stderr += chunk.toString();
		});
		child.on("error", rejectRun);
		child.on("exit", (code) => {
			if (code === 0) resolveRun();
			else
				rejectRun(
					new Error(
						`LocalOperatorComputer --benchmark-actions exited ${code}: ${stderr}`,
					),
				);
		});
	});
	return JSON.parse(readFileSync(outPath, "utf8"));
}

async function startCompanionDaemon(swiftBin, scratchDir, controlKey) {
	const configDir = join(scratchDir, "config-daemon");
	mkdirSync(configDir, { recursive: true });
	const child = spawn(
		swiftBin,
		[
			"--headless",
			"--no-hotkey",
			"--managed",
			"--config-dir",
			configDir,
			"--control-key",
			controlKey,
		],
		{
			env: {
				...process.env,
				HOME: scratchDir,
				LOCAL_OPERATOR_CONFIG_DIR: configDir,
				TMPDIR: scratchDir,
			},
			stdio: ["ignore", "pipe", "pipe"],
		},
	);
	let stderr = "";
	child.stderr.on("data", (chunk) => {
		stderr += chunk.toString();
	});

	const hostJsonPath = join(configDir, "run", "computer-use", "host.json");
	const deadline = performance.now() + 15_000;
	let record = null;
	while (performance.now() < deadline) {
		if (child.exitCode !== null) {
			throw new Error(
				`Companion daemon exited early (${child.exitCode}): ${stderr}`,
			);
		}
		if (existsSync(hostJsonPath)) {
			try {
				const parsed = JSON.parse(readFileSync(hostJsonPath, "utf8"));
				if (parsed && parsed.port > 0 && parsed.session_key) {
					record = parsed;
					break;
				}
			} catch {
				// Partial write; retry shortly.
			}
		}
		await delay(25);
	}
	if (!record) {
		try {
			child.kill("SIGKILL");
		} catch {
			// Ignore
		}
		throw new Error(`Timed out waiting for companion host.json: ${stderr}`);
	}

	const stop = async () => {
		if (child.exitCode !== null) return;
		await new Promise((done) => {
			const timer = setTimeout(() => {
				try {
					child.kill("SIGKILL");
				} catch {
					// Ignore
				}
				done();
			}, 3000);
			child.once("exit", () => {
				clearTimeout(timer);
				done();
			});
			try {
				child.kill("SIGTERM");
			} catch {
				clearTimeout(timer);
				done();
			}
		});
	};

	return { child, configDir, record, stop };
}

async function startSyntheticCoreServer() {
	const sessionId = "1234567890ab";
	const sseClients = new Set();
	let nextMsgIdx = 0;
	let mode = "fast"; // "fast" | "slow_thinking" | "worker_active"
	const received = {
		ensures: 0,
		residentEnsures: 0,
		residentReleases: 0,
		warms: 0,
		messages: [],
		workerSteers: [],
		interrupts: 0,
	};

	function pushSse(eventObj) {
		const payload = `data: ${JSON.stringify(eventObj)}\n\n`;
		for (const res of sseClients) {
			try {
				res.write(payload);
			} catch {
				sseClients.delete(res);
			}
		}
	}

	const server = createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		const pathname = url.pathname;

		if (
			req.method === "GET" &&
			pathname === `/v1/desktop/sessions/${sessionId}/events`
		) {
			res.writeHead(200, {
				"Content-Type": "text/event-stream",
				"Cache-Control": "no-cache",
				Connection: "keep-alive",
			});
			sseClients.add(res);
			res.write(
				`data: ${JSON.stringify({
					type: "snapshot",
					payload: { frontend: { streaming: false } },
				})}\n\n`,
			);
			req.on("close", () => {
				sseClients.delete(res);
			});
			return;
		}

		const chunks = [];
		req.on("data", (c) => chunks.push(c));
		req.on("end", () => {
			const rawBody = Buffer.concat(chunks).toString("utf8");
			let parsed = {};
			if (rawBody) {
				try {
					parsed = JSON.parse(rawBody);
				} catch {
					parsed = {};
				}
			}

			if (
				req.method === "POST" &&
				pathname === "/v1/desktop/computer/session/resident"
			) {
				received.residentEnsures += 1;
				const ttlS =
					typeof parsed.lease_ttl_s === "number" ? parsed.lease_ttl_s : 90;
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						result: {
							session_id: sessionId,
							binding: parsed.binding ?? "default",
							created: received.residentEnsures === 1 && received.ensures === 0,
							replayed: false,
							root_key: BENCH_ROOT_KEY,
							revision: BENCH_REVISION,
							resident: true,
							warm_state: "warm",
							lease_ttl_s: ttlS,
							lease_expires_at_ms: Date.now() + ttlS * 1000,
						},
					}),
				);
				return;
			}

			if (
				req.method === "DELETE" &&
				pathname === "/v1/desktop/computer/session/resident"
			) {
				received.residentReleases += 1;
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						result: { released: true, session_id: sessionId },
					}),
				);
				return;
			}

			if (
				req.method === "POST" &&
				(pathname === "/v1/desktop/computer/session" ||
					pathname === "/v1/desktop/computer/session/ensure")
			) {
				received.ensures += 1;
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						session_id: sessionId,
						binding: "default",
						created: received.ensures === 1,
						replayed: received.ensures > 1,
						name: "Computer",
						root_key: BENCH_ROOT_KEY,
						revision: BENCH_REVISION,
					}),
				);
				return;
			}

			if (
				req.method === "GET" &&
				pathname === `/v1/desktop/sessions/${sessionId}`
			) {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						id: sessionId,
						name: "Computer",
						streaming: false,
						messages: [],
					}),
				);
				return;
			}

			if (
				req.method === "POST" &&
				pathname === `/v1/desktop/sessions/${sessionId}/warm`
			) {
				received.warms += 1;
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ ok: true }));
				return;
			}

			if (
				req.method === "POST" &&
				pathname === `/v1/desktop/sessions/${sessionId}/interrupt`
			) {
				received.interrupts += 1;
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ ok: true }));
				return;
			}

			if (
				req.method === "POST" &&
				pathname.startsWith("/v1/desktop/computer/workers/") &&
				pathname.endsWith("/steer")
			) {
				received.workerSteers.push({
					path: pathname,
					body: parsed,
					at: performance.now(),
				});
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ ok: true, steered: true }));
				return;
			}

			if (
				req.method === "POST" &&
				pathname === `/v1/desktop/sessions/${sessionId}/messages`
			) {
				nextMsgIdx += 1;
				const msgId = `msg_asst_${nextMsgIdx}`;
				received.messages.push({ body: parsed, at: performance.now() });
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						ok: true,
						accepted: true,
						mode: parsed.mode ?? "prompt",
						message_id: msgId,
					}),
				);

				if (mode === "fast") {
					// Emit realistic immediate SSE streaming first delta + final message_end.
					setImmediate(() => {
						pushSse({
							type: "frontend.update",
							payload: { changes: { streaming: true } },
						});
						const msgSnippet = String(
							parsed.text ?? parsed.content ?? "",
						).slice(0, 48);
						pushSse({
							type: "event",
							payload: {
								type: "text_delta",
								message_id: msgId,
								delta: `Confirmed: ${msgSnippet}`,
							},
						});
						setTimeout(() => {
							pushSse({
								type: "event",
								payload: {
									type: "message_end",
									message: {
										id: msgId,
										role: "assistant",
										content: `Confirmed: ${msgSnippet}`,
									},
								},
							});
							pushSse({
								type: "event",
								payload: { type: "turn_end" },
							});
							pushSse({
								type: "frontend.update",
								payload: { changes: { streaming: false } },
							});
						}, 6);
					});
				} else if (mode === "slow_thinking") {
					// Delay delta past 180ms so Thinking fallback triggers cleanly, then resolve.
					setImmediate(() => {
						pushSse({
							type: "frontend.update",
							payload: { changes: { streaming: true } },
						});
					});
					setTimeout(() => {
						pushSse({
							type: "event",
							payload: {
								type: "text_delta",
								message_id: msgId,
								delta: "Finished checking.",
							},
						});
						pushSse({
							type: "event",
							payload: {
								type: "message_end",
								message: {
									id: msgId,
									role: "assistant",
									content: "Finished checking.",
								},
							},
						});
						pushSse({
							type: "event",
							payload: { type: "turn_end" },
						});
						pushSse({
							type: "frontend.update",
							payload: { changes: { streaming: false } },
						});
					}, 235);
				} else if (mode === "worker_active") {
					setImmediate(() => {
						pushSse({
							type: "event",
							payload: {
								type: "text_delta",
								message_id: msgId,
								delta: "Steered active desktop worker cleanly.",
							},
						});
						setTimeout(() => {
							pushSse({
								type: "event",
								payload: {
									type: "message_end",
									message: {
										id: msgId,
										role: "assistant",
										content: "Steered active desktop worker cleanly.",
									},
								},
							});
							pushSse({
								type: "event",
								payload: { type: "turn_end" },
							});
							pushSse({
								type: "frontend.update",
								payload: { changes: { streaming: false } },
							});
						}, 6);
					});
				} else if (mode === "dual_process_hud") {
					const gen = nextMsgIdx;
					const msgSnippet = String(parsed.text ?? parsed.content ?? "").slice(
						0,
						48,
					);
					setImmediate(() => {
						pushSse({
							type: "event",
							payload: {
								type: "computer_hud_display",
								text: `On it: ${msgSnippet}`,
								state: "ack",
								step: "Checking\u2026",
								mode: "replace",
								generation: gen,
								hud_seq: 1,
								source: "system1",
							},
						});
						pushSse({
							type: "event",
							payload: {
								type: "computer_hud_display",
								text: `Running action: ${msgSnippet}`,
								state: "acting",
								step: "Working\u2026",
								mode: "replace",
								generation: gen,
								hud_seq: 2,
								source: "system1",
							},
						});
						setTimeout(() => {
							pushSse({
								type: "event",
								payload: {
									type: "computer_hud_display",
									text: `Drafting result: ${msgSnippet}`,
									state: "answering",
									mode: "replace",
									generation: gen,
									hud_seq: 3,
									source: "system2",
								},
							});
							// Stale System-1 frame + raw chatter delta MUST be dropped/suppressed!
							pushSse({
								type: "event",
								payload: {
									type: "computer_hud_display",
									text: "STALE_S1_DROPPED",
									state: "acting",
									mode: "replace",
									generation: gen,
									hud_seq: 4,
									source: "system1",
								},
							});
							pushSse({
								type: "event",
								payload: {
									type: "text_delta",
									message_id: msgId,
									delta: "RAW_CHATTER_SUPPRESSED",
								},
							});
							setTimeout(() => {
								pushSse({
									type: "event",
									payload: {
										type: "computer_hud_display",
										text: `Completed: ${msgSnippet}`,
										state: "done",
										mode: "replace",
										generation: gen,
										hud_seq: 5,
										source: "system2",
									},
								});
								pushSse({
									type: "event",
									payload: { type: "turn_end" },
								});
								pushSse({
									type: "frontend.update",
									payload: { changes: { streaming: false } },
								});
							}, 4);
						}, 3);
					});
				}
				return;
			}

			res.writeHead(404, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ detail: "not_found" }));
		});
	});

	await new Promise((resolveListen) => {
		server.listen(0, "127.0.0.1", resolveListen);
	});
	const addr = server.address();
	const port = typeof addr === "object" && addr ? addr.port : 0;

	return {
		sessionId,
		url: `http://127.0.0.1:${port}`,
		received,
		setMode: (nextMode) => {
			mode = nextMode;
		},
		pushSse,
		close: async () => {
			for (const res of sseClients) {
				try {
					res.end();
				} catch {
					// Ignore
				}
			}
			sseClients.clear();
			await new Promise((done) => server.close(() => done()));
		},
	};
}

function buildMarkdownReport(report) {
	const lines = [
		"# Desktop & Native Computer `<300ms` SLO & All-Actions Benchmark Report",
		"",
		`- **Timestamp:** ${report.timestamp}`,
		`- **Platform / Arch:** ${report.platform} / ${report.arch}`,
		`- **TCC Accessibility (scratch binary):** ${report.tcc_accessibility}`,
		`- **TCC Screen Recording (scratch binary):** ${report.tcc_screen_recording}`,
		`- **Swift RSS Start / End:** ${report.swift_rss_start_mb} MB / ${report.swift_rss_end_mb} MB`,
		`- **Node RSS Peak:** ${report.node_rss_peak_mb} MB`,
		`- **Overall SLO Verdict:** **${report.all_slos_passed ? "PASS" : "FAIL"}**`,
		"",
		"## Latency & Action Benchmarks",
		"",
		"| Category | Benchmark | Mode | n | min (ms) | p50 (ms) | p95 (ms) | max (ms) | SLO (ms) | Result |",
		"|---|---|---|---:|---:|---:|---:|---:|---:|---|",
	];
	for (const b of report.benchmarks) {
		const sloCell = b.slo_ms == null ? "-" : `<=${b.slo_ms}`;
		const resCell = b.pass ? "PASS" : "FAIL";
		lines.push(
			`| ${b.category} | \`${b.name}\` | ${b.execution_mode} | ${b.n} | ${b.min_ms.toFixed(3)} | ${b.p50_ms.toFixed(3)} | ${b.p95_ms.toFixed(3)} | ${b.max_ms.toFixed(3)} | ${sloCell} | **${resCell}** |`,
		);
	}
	lines.push(
		"",
		"## HFR Zero-Copy Video Ring Buffer Telemetry",
		"",
		"| Target FPS | Delivered FPS | Frames | Ring Overwrite Drops | Secure Input Drops | Peak Ring (MB) | RSS Before (MB) | RSS Peak (MB) | RSS Delta (MB) |",
		"|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
	);
	for (const h of [report.hfr_15fps, report.hfr_30fps]) {
		lines.push(
			`| ${h.target_fps} | ${h.delivered_fps.toFixed(2)} | ${h.frames_pushed} | ${h.dropped_ring_overwrite} | ${h.dropped_secure_input} | ${(h.peak_ring_bytes / (1024 * 1024)).toFixed(2)} | ${h.rss_before_mb.toFixed(2)} | ${h.rss_peak_mb.toFixed(2)} | ${h.rss_delta_mb.toFixed(2)} |`,
		);
	}
	lines.push("", "## Notes & Execution Provenance", "");
	for (const b of report.benchmarks) {
		if (b.notes) {
			lines.push(`- \`${b.name}\`: ${b.notes}`);
		}
	}
	lines.push("");
	return lines.join("\n");
}

async function main() {
	const defaultScratch = process.env.LOCAL_OPERATOR_SCRATCHPAD || tmpdir();
	const jsonOut =
		parseArg("--json-out") ||
		join(defaultScratch, "bench-desktop-native-results.json");
	const mdOut =
		parseArg("--md-out") ||
		join(defaultScratch, "bench-desktop-native-results.md");

	const swiftBin = findSwiftBinary();
	const scratchDir = mkdtempSync(join(defaultScratch, "bench-computer-slo-"));
	const controlKey = randomBytes(32).toString("hex");

	let bundled = null;
	let core = null;
	let daemon = null;
	let hostManager = null;
	let nodeRssPeak = process.memoryUsage().rss / (1024 * 1024);

	const sampleNodeRss = () => {
		const mb = process.memoryUsage().rss / (1024 * 1024);
		if (mb > nodeRssPeak) nodeRssPeak = mb;
	};

	try {
		// 1. Run Swift native benchmarks (SLO 1 native + all 24 hardware actions).
		const swiftReport = await runSwiftBenchmarks(swiftBin, scratchDir);
		sampleNodeRss();

		// 2. Start synthetic loopback Core + real Swift companion daemon + real Electron ComputerHostManager.
		bundled = await bundleHostModules();
		core = await startSyntheticCoreServer();
		daemon = await startCompanionDaemon(swiftBin, scratchDir, controlKey);

		const hudDisplayEvents = [];
		const voiceCueEvents = [];
		const ttsCancels = [];

		// Wrap fetch ONLY to observe exact arrival timestamps of companion RPCs without altering transport!
		const wrappedFetch = async (input, init) => {
			const urlStr =
				typeof input === "string" ? input : String(input.url ?? input);
			const resp = await fetch(input, init);
			const now = performance.now();
			if (urlStr.endsWith("/hud/display")) {
				try {
					const parsed = JSON.parse(String(init?.body ?? "{}"));
					hudDisplayEvents.push({
						at: now,
						status: resp.status,
						params: parsed.params ?? {},
					});
				} catch {
					// Ignore
				}
			} else if (urlStr.endsWith("/voice/cue")) {
				try {
					const parsed = JSON.parse(String(init?.body ?? "{}"));
					voiceCueEvents.push({ at: now, params: parsed.params ?? {} });
				} catch {
					// Ignore
				}
			}
			return resp;
		};

		const { ComputerHostManager } = bundled.mod;
		hostManager = new ComputerHostManager({
			platform: "darwin",
			env: {
				...process.env,
				HOME: scratchDir,
				LOCAL_OPERATOR_CONFIG_DIR: daemon.configDir,
				TMPDIR: scratchDir,
			},
			fetchImpl: wrappedFetch,
			getBackendRelay: () => ({ url: core.url, token: "bench-token" }),
			onCancelPlayback: (sid) => {
				ttsCancels.push({ sessionId: sid, at: performance.now() });
			},
			log: {
				info: () => {},
				warn: () => {},
				error: () => {},
			},
		});

		// Adopt our already-spawned real Swift daemon cleanly as the owned companion.
		hostManager.controlKey = controlKey;
		hostManager.ownedInstanceId = daemon.record.instance_id;
		hostManager.ownedChild = daemon.child;
		hostManager.cachedDiscoveryRecord = daemon.record;
		hostManager.lastStatus = {
			capabilities: [
				"ax",
				"ax_diff",
				"window_screenshot",
				"input",
				"background_ax",
				"batch",
				"lease",
				"hud",
				"voice",
				"voice_stream",
				"voice_host_routing",
				"cursor",
				"key_phases",
				"drag_waypoints",
				"hfr_stream",
				"visual_triggers",
				"lease_update",
				"user_pointer",
			],
		};

		const bindingId = "bench-binding-1";
		// Show HUD once and warm the dedicated session lease + persistent SSE connection.
		await hostManager.showHud(bindingId);
		const boundSession = await hostManager.bindSessionOnce(
			bindingId,
			undefined,
			true,
		);
		if (!boundSession) {
			throw new Error("Initial bindSessionOnce returned null");
		}
		hostManager.voiceOwner = {
			id: {
				binding_id: bindingId,
				request_id: "bench-voice-owner",
				generation: "1",
				standalone: true,
			},
			controller: new AbortController(),
		};
		await delay(40); // Let persistent SSE snapshot settle.
		const benchmarks = [...swiftReport.benchmarks];

		async function waitForTaskIdle(timeoutMs = 2000) {
			const deadline = performance.now() + timeoutMs;
			while (
				hostManager.activeDirectTasks.has(bindingId) &&
				performance.now() < deadline
			) {
				await delay(1);
			}
		}

		// 3. SLO 1d: electron_show_hud_rpc (W = 5, N = 50: real ComputerHostManager.showHud -> loopback POST /hud/show -> Swift ack)
		const showHudSamples = [];
		for (let i = 0; i < WARMUP_ITERS + MEASURE_ITERS; i++) {
			const t0 = performance.now();
			const res = await hostManager.showHud(bindingId);
			const t1 = performance.now();
			if (!res || res.visible !== true) {
				throw new Error(
					`showHud returned unexpected result: ${JSON.stringify(res)}`,
				);
			}
			if (i >= WARMUP_ITERS) showHudSamples.push(t1 - t0);
		}
		benchmarks.push(
			summarize(
				"electron_show_hud_rpc",
				"slo_1_hotkey_open",
				"real_electron_to_swift_loopback",
				showHudSamples,
				WARMUP_ITERS,
				300.0,
				"ComputerHostManager.showHud -> cached DiscoveryRecord -> loopback POST /hud/show -> Swift companion ack",
			),
		);

		// Helper to wait for a matching HUD display event after `minIdx`.
		async function waitForHudDisplay(minIdx, predicate, timeoutMs = 2000) {
			const deadline = performance.now() + timeoutMs;
			while (performance.now() < deadline) {
				for (let j = minIdx; j < hudDisplayEvents.length; j++) {
					if (predicate(hudDisplayEvents[j])) {
						return hudDisplayEvents[j];
					}
				}
				await delay(1);
			}
			throw new Error("Timed out waiting for /hud/display event");
		}

		async function waitForVoiceCue(minIdx, predicate, timeoutMs = 2000) {
			const deadline = performance.now() + timeoutMs;
			while (performance.now() < deadline) {
				for (let j = minIdx; j < voiceCueEvents.length; j++) {
					if (predicate(voiceCueEvents[j])) {
						return voiceCueEvents[j];
					}
				}
				await delay(1);
			}
			throw new Error("Timed out waiting for /voice/cue event");
		}

		// 4. SLO 2a & 2b: voice_cmd_ack + voice_cmd_first_delta_loopback (W = 5, N = 50)
		//    Real Stage B `dispatchLiveTranscriptAdmitted` -> POST /voice/cue(working, user_text) +
		//    Core SSE first text_delta -> real loopback POST /hud/display(state: "streaming") -> Swift ack!
		core.setMode("fast");
		const voiceAckSamples = [];
		const voiceFirstDeltaSamples = [];
		for (let i = 0; i < WARMUP_ITERS + MEASURE_ITERS; i++) {
			const cueIdx = voiceCueEvents.length;
			const hudIdx = hudDisplayEvents.length;
			const text = `Open slide deck item ${i}`;
			const t0 = performance.now();
			hostManager.turnDispatcher.dispatchLiveTranscriptAdmitted(
				bindingId,
				boundSession,
				{
					text,
					admission: { ok: true, mode: "prompt" },
				},
			);
			// Simulate Core emitting first delta right after admission (as Voice Lock live WS admits directly into Core).
			setImmediate(() => {
				core.pushSse({
					type: "frontend.update",
					payload: { changes: { streaming: true } },
				});
				core.pushSse({
					type: "event",
					payload: {
						type: "text_delta",
						message_id: `live_msg_${i}`,
						delta: `Done with slide ${i}.`,
					},
				});
				setTimeout(() => {
					core.pushSse({
						type: "event",
						payload: {
							type: "message_end",
							message: {
								id: `live_msg_${i}`,
								role: "assistant",
								content: `Done with slide ${i}.`,
							},
						},
					});
					core.pushSse({
						type: "event",
						payload: { type: "turn_end" },
					});
					core.pushSse({
						type: "frontend.update",
						payload: { changes: { streaming: false } },
					});
				}, 5);
			});

			const [cueEv, firstDeltaEv] = await Promise.all([
				waitForVoiceCue(
					cueIdx,
					(e) => e.params.cue === "working" && e.params.user_text === text,
				),
				waitForHudDisplay(
					hudIdx,
					(e) =>
						typeof e.params.text === "string" &&
						e.params.text.includes(`Done with slide ${i}.`),
				),
			]);
			await waitForTaskIdle();

			if (i >= WARMUP_ITERS) {
				voiceAckSamples.push(cueEv.at - t0);
				voiceFirstDeltaSamples.push(firstDeltaEv.at - t0);
			}
		}
		benchmarks.push(
			summarize(
				"voice_cmd_ack",
				"slo_2_voice_response",
				"real_electron_to_swift_loopback",
				voiceAckSamples,
				WARMUP_ITERS,
				300.0,
				"transcript.admitted -> TurnDispatcher -> real loopback POST /voice/cue(working, user_text) -> Swift ack",
			),
		);
		benchmarks.push(
			summarize(
				"voice_cmd_first_delta_loopback",
				"slo_2_voice_response",
				"real_electron_to_swift_loopback",
				voiceFirstDeltaSamples,
				WARMUP_ITERS,
				300.0,
				"Finalized transcript -> persistent SSE first text_delta -> real loopback POST /hud/display(streaming) -> Swift ack",
			),
		);

		// 5. SLO 2c: voice_cmd_thinking_card (N = 5 slow turns verifying intentional ~180ms Thinking fallback)
		core.setMode("slow_thinking");
		const thinkingSamples = [];
		for (let i = 0; i < 5; i++) {
			const hudIdx = hudDisplayEvents.length;
			const t0 = performance.now();
			hostManager.turnDispatcher.dispatchDirectSubmit(
				bindingId,
				`bench-think-${i}`,
				`bench-think-${i}`,
				`Analyze report ${i}`,
			);
			const thinkEv = await waitForHudDisplay(
				hudIdx,
				(e) =>
					e.params.state === "streaming" &&
					e.params.announce === false &&
					typeof e.params.step === "string" &&
					e.params.step.length > 0,
			);
			await waitForTaskIdle();
			thinkingSamples.push(thinkEv.at - t0);
		}
		benchmarks.push(
			summarize(
				"voice_cmd_thinking_card",
				"slo_2_voice_response",
				"real_electron_to_swift_loopback",
				thinkingSamples,
				0,
				300.0,
				"Intentional 180ms Thinking... fallback threshold (expected ~180-220ms, <300ms SLO)",
			),
		);

		// 6. SLO 2d & 2e: one_click_mute & warm_lease_unmute (W = 5, N = 50)
		core.setMode("fast");
		const ensuresBeforeMute = core.received.ensures;
		const muteSamples = [];
		const unmuteSamples = [];
		for (let i = 0; i < WARMUP_ITERS + MEASURE_ITERS; i++) {
			const tMute0 = performance.now();
			await hostManager.muteVoice(bindingId);
			const tMute1 = performance.now();

			const tUnmute0 = performance.now();
			const bound = await hostManager.bindSessionOnce(
				bindingId,
				undefined,
				true,
			);
			await hostManager.postVoiceCue(bindingId, "listening");
			const tUnmute1 = performance.now();
			if (!bound || bound.sessionId !== core.sessionId) {
				throw new Error("Warm lease unmute did not reuse session");
			}
			if (i >= WARMUP_ITERS) {
				muteSamples.push(tMute1 - tMute0);
				unmuteSamples.push(tUnmute1 - tUnmute0);
			}
		}
		if (core.received.ensures !== ensuresBeforeMute) {
			throw new Error(
				`Warm lease unmute triggered redundant ensure calls (${core.received.ensures - ensuresBeforeMute})`,
			);
		}
		benchmarks.push(
			summarize(
				"one_click_mute",
				"slo_2_voice_response",
				"real_electron_to_swift_loopback",
				muteSamples,
				WARMUP_ITERS,
				300.0,
				"1-click muteVoice -> stops capture while preserving warm session lease, persistent SSE, and active tasks (target <20ms)",
			),
		);
		benchmarks.push(
			summarize(
				"warm_lease_unmute",
				"slo_2_voice_response",
				"real_electron_to_swift_loopback",
				unmuteSamples,
				WARMUP_ITERS,
				300.0,
				"1-click unmute -> 0 redundant ensure/verify HTTP calls on warm lease + real loopback /voice/cue(listening) (target <150ms)",
			),
		);

		// 7. SLO 3a: barge_in_tts_cut (W = 5, N = 50: direct_cancel(reason: "barge_in") cuts ONLY scoped TTS, 0 POST /interrupt!)
		const interruptsBeforeBarge = core.received.interrupts;
		const bargeSamples = [];
		for (let i = 0; i < WARMUP_ITERS + MEASURE_ITERS; i++) {
			const prevCancels = ttsCancels.length;
			const t0 = performance.now();
			await hostManager.handleDirectEvent({
				seq: 500 + i,
				kind: "direct_cancel",
				binding_id: bindingId,
				request_id: `barge-${i}`,
				reason: "barge_in",
				timestamp: Date.now() / 1000,
			});
			const t1 = performance.now();
			if (ttsCancels.length !== prevCancels + 1) {
				throw new Error("barge_in did not cut scoped TTS playback");
			}
			if (i >= WARMUP_ITERS) bargeSamples.push(t1 - t0);
		}
		if (core.received.interrupts !== interruptsBeforeBarge) {
			throw new Error(
				"Non-destructive barge_in must NEVER call POST /interrupt!",
			);
		}
		benchmarks.push(
			summarize(
				"barge_in_tts_cut",
				"slo_3_voice_steering",
				"real_electron_to_swift_loopback",
				bargeSamples,
				WARMUP_ITERS,
				300.0,
				"Non-destructive barge_in cuts scoped TTS & fences HUD generation with 0 POST /interrupt calls (target <15ms)",
			),
		);

		// 8. SLO 3b & 3c & 3d: voice_steer_first_delta_loopback, steer_during_active_worker, typed_steer_while_streaming (W = 5, N = 50)
		core.setMode("fast");
		const voiceSteerSamples = [];
		for (let i = 0; i < WARMUP_ITERS + MEASURE_ITERS; i++) {
			const hudIdx = hudDisplayEvents.length;
			hostManager.voiceOwner = {
				id: {
					binding_id: bindingId,
					request_id: `bench-vsteer-${i}`,
					generation: String(100 + i),
					standalone: true,
				},
				controller: new AbortController(),
			};
			const t0 = performance.now();
			hostManager.turnDispatcher.dispatchLiveTranscriptAdmitted(
				bindingId,
				boundSession,
				{
					text: `Make it dark blue ${i}`,
					admission: { ok: true, mode: "steer" },
				},
			);
			setImmediate(() => {
				core.pushSse({
					type: "event",
					payload: {
						type: "text_delta",
						message_id: `steer_msg_${i}`,
						delta: `Steered to dark blue ${i}.`,
					},
				});
				setTimeout(() => {
					core.pushSse({
						type: "event",
						payload: {
							type: "message_end",
							message: {
								id: `steer_msg_${i}`,
								role: "assistant",
								content: `Steered to dark blue ${i}.`,
							},
						},
					});
					core.pushSse({
						type: "event",
						payload: { type: "turn_end" },
					});
					core.pushSse({
						type: "frontend.update",
						payload: { changes: { streaming: false } },
					});
				}, 5);
			});
			const deltaEv = await waitForHudDisplay(
				hudIdx,
				(e) =>
					typeof e.params.text === "string" &&
					e.params.text.includes(`Steered to dark blue ${i}.`),
			);
			await waitForTaskIdle();
			if (i >= WARMUP_ITERS) voiceSteerSamples.push(deltaEv.at - t0);
		}
		benchmarks.push(
			summarize(
				"voice_steer_first_delta_loopback",
				"slo_3_voice_steering",
				"real_electron_to_swift_loopback",
				voiceSteerSamples,
				WARMUP_ITERS,
				300.0,
				"Finalized voice steer -> TurnDispatcher -> persistent SSE first steered delta -> Swift POST /hud/display",
			),
		);

		// 3c. steer_during_active_worker (W = 5, N = 50: SSE marks worker_id active -> steer forwards POST /workers/{id}/steer + SSE delta)
		core.setMode("worker_active");
		const workerSteerSamples = [];
		for (let i = 0; i < WARMUP_ITERS + MEASURE_ITERS; i++) {
			const workerId = `worker_bench_${i}`;
			core.pushSse({
				type: "event",
				payload: { type: "computer_worker_started", worker_id: workerId },
			});
			const readyDeadline = performance.now() + 2000;
			while (
				hostManager.sessionStream.activeWorkerId !== workerId &&
				performance.now() < readyDeadline
			) {
				await delay(1);
			}
			const prevSteers = core.received.workerSteers.length;
			const t0 = performance.now();
			hostManager.turnDispatcher.dispatchDirectSubmit(
				bindingId,
				`bench-wsteer-${i}`,
				`bench-wsteer-${i}`,
				`Skip step 2 and export ${i}`,
			);
			// Wait until worker steer HTTP POST hits Core.
			const waitDeadline = performance.now() + 2000;
			while (
				core.received.workerSteers.length <= prevSteers &&
				performance.now() < waitDeadline
			) {
				await delay(1);
			}
			const steerHit = core.received.workerSteers[prevSteers];
			await waitForTaskIdle();
			core.pushSse({
				type: "event",
				payload: { type: "computer_worker_done", worker_id: workerId },
			});
			if (!steerHit) {
				throw new Error("Active ComputerUseWorker did not receive /steer POST");
			}
			if (i >= WARMUP_ITERS) workerSteerSamples.push(steerHit.at - t0);
		}
		benchmarks.push(
			summarize(
				"steer_during_active_worker",
				"slo_3_voice_steering",
				"real_electron_to_swift_loopback",
				workerSteerSamples,
				WARMUP_ITERS,
				300.0,
				"Mid-flight steer forwarded directly to active ComputerUseWorker via POST /v1/desktop/computer/workers/{id}/steer",
			),
		);

		// 3d. typed_steer_while_streaming (W = 5, N = 50: stream marked active -> direct_submit automatically sends mode: "steer" -> first delta!)
		core.setMode("fast");
		const typedSteerSamples = [];
		for (let i = 0; i < WARMUP_ITERS + MEASURE_ITERS; i++) {
			core.pushSse({
				type: "frontend.update",
				payload: { changes: { streaming: true } },
			});
			const streamReadyDeadline = performance.now() + 2000;
			while (
				!hostManager.sessionStream.isStreaming &&
				performance.now() < streamReadyDeadline
			) {
				await delay(1);
			}
			const msgCountBefore = core.received.messages.length;
			const hudIdx = hudDisplayEvents.length;
			const t0 = performance.now();
			hostManager.turnDispatcher.dispatchDirectSubmit(
				bindingId,
				`bench-tsteer-${i}`,
				`bench-tsteer-${i}`,
				`Use concise bullets ${i}`,
			);
			const deltaEv = await waitForHudDisplay(
				hudIdx,
				(e) =>
					typeof e.params.text === "string" &&
					e.params.text.includes(`Use concise bullets ${i}`),
			);
			await waitForTaskIdle();
			const sent = core.received.messages[msgCountBefore]?.body;
			if (sent?.mode !== "steer") {
				throw new Error(
					`Expected typed steer while streaming to send mode="steer", got ${JSON.stringify(sent)}`,
				);
			}
			if (i >= WARMUP_ITERS) typedSteerSamples.push(deltaEv.at - t0);
		}
		benchmarks.push(
			summarize(
				"typed_steer_while_streaming",
				"slo_3_voice_steering",
				"real_electron_to_swift_loopback",
				typedSteerSamples,
				WARMUP_ITERS,
				300.0,
				"Typed direct_submit while streaming -> automatic mode='steer' -> Core SSE first delta -> Swift POST /hud/display",
			),
		);

		// 9. SLO 4a: resident_warm_zero_spinup (W = 5, N = 50: eager POST /resident attach -> hotkey + command with 0 bind/SSE overhead!)
		core.setMode("fast");
		const residentBound = await hostManager.ensureResidentSession();
		if (!residentBound || !hostManager.sessionLease?.resident) {
			throw new Error("ensureResidentSession did not attach resident lease");
		}
		await delay(20);
		const ensuresBeforeResident = core.received.ensures;
		const residentPostsBeforeBench = core.received.residentEnsures;
		const residentWarmSamples = [];
		for (let i = 0; i < WARMUP_ITERS + MEASURE_ITERS; i++) {
			const hudIdx = hudDisplayEvents.length;
			const t0 = performance.now();
			const showRes = await hostManager.showHud(bindingId);
			if (!showRes || showRes.visible !== true) {
				throw new Error("showHud failed during resident_warm_zero_spinup");
			}
			hostManager.turnDispatcher.dispatchDirectSubmit(
				bindingId,
				`bench-res-${i}`,
				`bench-res-${i}`,
				`Resident command ${i}`,
			);
			const deltaEv = await waitForHudDisplay(
				hudIdx,
				(e) =>
					typeof e.params.text === "string" &&
					e.params.text.includes(`Resident command ${i}`),
			);
			await waitForTaskIdle();
			if (i >= WARMUP_ITERS) residentWarmSamples.push(deltaEv.at - t0);
		}
		if (
			core.received.ensures !== ensuresBeforeResident ||
			core.received.residentEnsures !== residentPostsBeforeBench
		) {
			throw new Error(
				`resident_warm_zero_spinup triggered redundant bind calls (ensures=${core.received.ensures - ensuresBeforeResident}, resident=${core.received.residentEnsures - residentPostsBeforeBench})`,
			);
		}
		benchmarks.push(
			summarize(
				"resident_warm_zero_spinup",
				"slo_4_dual_process",
				"real_electron_to_swift_loopback",
				residentWarmSamples,
				WARMUP_ITERS,
				300.0,
				"Eager POST /resident attach -> hotkey showHud + direct_submit executes with 0 bind/SSE overhead -> Swift POST /hud/display",
			),
		);

		// 10. SLO 4b: dual_process_hud_handoff (W = 5, N = 50: real Electron -> live Swift companion loopback:
		//     System-1 ack/acting -> System-2 answering -> done, verifying 0 409 stale_request & <300ms first HUD paint!)
		core.setMode("dual_process_hud");
		const dualProcessHudSamples = [];
		let stale409Errors = 0;
		for (let i = 0; i < WARMUP_ITERS + MEASURE_ITERS; i++) {
			const hudIdx = hudDisplayEvents.length;
			const reqId = `bench-dual-${i}`;
			const t0 = performance.now();
			hostManager.turnDispatcher.dispatchDirectSubmit(
				bindingId,
				reqId,
				reqId,
				`Dual handoff task ${i}`,
			);
			const firstHudEv = await waitForHudDisplay(
				hudIdx,
				(e) =>
					e.params.state === "streaming" &&
					typeof e.params.text === "string" &&
					e.params.text.includes(`On it: Dual handoff task ${i}`),
			);
			await waitForHudDisplay(
				hudIdx,
				(e) =>
					e.params.state === undefined &&
					e.params.announce === true &&
					typeof e.params.text === "string" &&
					e.params.text.includes(`Completed: Dual handoff task ${i}`),
			);
			await waitForTaskIdle();
			const slice = hudDisplayEvents.slice(hudIdx);
			for (const ev of slice) {
				if (ev.status === 409) stale409Errors += 1;
				if (
					typeof ev.params.text === "string" &&
					(ev.params.text.includes("STALE_S1_DROPPED") ||
						ev.params.text.includes("RAW_CHATTER_SUPPRESSED"))
				) {
					throw new Error(
						`Fencing violation in dual_process_hud_handoff: ${ev.params.text}`,
					);
				}
			}
			if (i >= WARMUP_ITERS) dualProcessHudSamples.push(firstHudEv.at - t0);
		}
		if (stale409Errors > 0) {
			throw new Error(
				`dual_process_hud_handoff observed ${stale409Errors} HTTP 409 stale_request errors from Swift`,
			);
		}
		benchmarks.push(
			summarize(
				"dual_process_hud_handoff",
				"slo_4_dual_process",
				"real_electron_to_swift_loopback",
				dualProcessHudSamples,
				WARMUP_ITERS,
				300.0,
				"Real Electron -> live Swift companion loopback: System-1 ack/acting -> System-2 answering -> done (0 HTTP 409 stale_request, 0 stale S1/chatter leaks)",
			),
		);

		sampleNodeRss();

		const allSlosPassed = benchmarks.every((b) => b.pass);
		const fullReport = {
			timestamp: new Date().toISOString(),
			platform: swiftReport.platform,
			arch: swiftReport.arch,
			tcc_accessibility: swiftReport.tcc_accessibility,
			tcc_screen_recording: swiftReport.tcc_screen_recording,
			swift_rss_start_mb: swiftReport.rss_start_mb,
			swift_rss_end_mb: swiftReport.rss_end_mb,
			node_rss_peak_mb: round3(nodeRssPeak),
			all_slos_passed: allSlosPassed,
			benchmarks,
			hfr_15fps: swiftReport.hfr_15fps,
			hfr_30fps: swiftReport.hfr_30fps,
		};

		mkdirSync(dirname(jsonOut), { recursive: true });
		mkdirSync(dirname(mdOut), { recursive: true });
		writeFileSync(jsonOut, `${JSON.stringify(fullReport, null, 2)}\n`, "utf8");
		writeFileSync(mdOut, `${buildMarkdownReport(fullReport)}\n`, "utf8");

		console.log(`BENCH_JSON=${jsonOut}`);
		console.log(`BENCH_MD=${mdOut}`);
		console.log(
			`BENCH_SUMMARY total=${benchmarks.length} passed=${benchmarks.filter((b) => b.pass).length} failed=${benchmarks.filter((b) => !b.pass).length}`,
		);
		if (!allSlosPassed) {
			const failed = benchmarks.filter((b) => !b.pass);
			console.error(
				`FAILED_SLOS=${failed.map((f) => `${f.name}(p95=${f.p95_ms}ms>${f.slo_ms}ms)`).join(",")}`,
			);
			process.exitCode = 1;
		}
	} finally {
		if (hostManager) {
			try {
				hostManager.sessionStreamManager?.close();
			} catch {
				// Ignore
			}
		}
		if (daemon) {
			await daemon.stop();
		}
		if (core) {
			await core.close();
		}
		if (bundled) {
			bundled.cleanup();
		}
		rmSync(scratchDir, { recursive: true, force: true });
	}
}

await main();
