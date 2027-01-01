/**
 * An app that ADOPTS a daemon at startup must keep watching it.
 *
 * WHY this file exists beside the two daemon suites that were already green.
 * `daemon-health-state.test.mjs` drives the state machine's own rules and
 * `daemon-discovery.test.mjs` drives discovery's; neither owns the ARRANGEMENT
 * between them - who arms the probe loop, and what a recovery probe's verdict
 * does to the machine - and that arrangement was wrong in two directions at
 * once (QA round 3 Q-1/Q-2, review round 3 R3-1):
 *
 *   - the loop was armed only from `startOwned()`, while `src/main/index.ts`
 *     calls `checkExistingBackend()` at startup and calls `start()` only when
 *     discovery found NOTHING - so an app that adopted the operator's daemon
 *     never probed at all. Measured: a daemon killed after startup left the app
 *     reporting `attached`, naming the dead pid, for 150 s with zero push
 *     events; nothing re-discovered a daemon started later without an app
 *     restart, and the connectivity banner (whose only entry is an unreachable
 *     state) could not appear, so the Retry that would have recovered it was
 *     unreachable.
 *   - `recoverFromDetachment()` folded its probe into the state machine only on
 *     the `identified` branch, so the one recovery verb the renderer owns -
 *     `reconnectNow()`, the banner's Retry - returned the stale `attached` it
 *     was asked to refresh, while an action against the same daemon answered
 *     503.
 *
 * The subject is the REAL `BackendServiceManager` against real loopback HTTP and
 * real record files, in a config root of its own per case. Two substitutions,
 * each of which keeps this machine safe rather than making the test easier:
 *
 *   - `./config` is replaced, because the real module parses the repository's
 *     `.env` and would point the manager at the operator's own backend;
 *   - `./logger` is replaced, because the real one appends to the operator's
 *     application-support log.
 *
 * The probe loop is RECORDED rather than scheduled (`withRecordedProbeLoop`):
 * the manager arms it with the global `setInterval`, so the recorded callback is
 * exactly the function a real 10 s tick runs, and calling it here is the tick
 * the app would have run - ten seconds early and deterministically. Nothing is
 * ever scheduled, which is also what keeps a case that fails mid-way from
 * leaving a live timer behind to hold the runner open. The real-timer
 * measurement of the same path (kill the daemon, wait out the interval, watch
 * the push) lives in `scripts/daemon-discovery-evidence.mjs`, which drives it
 * against a real `lop serve` daemon.
 */

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { build } from "esbuild";
import { pythonChildEnv } from "./python-child-env.mjs";

/*
 * The regex literals this module uses, hoisted to the top level: the
 * `useTopLevelRegex` rule charges a literal constructed inside a function,
 * and `scripts/` is outside `pnpm lint`'s path list, so this tree's own gate
 * is the only thing that would have said so.
 *
 * The `Reflect.deleteProperty` calls below are the `delete` operator spelled
 * the way the lint rule allows. It is not a style choice: assigning
 * `undefined` to a `process.env` key sets the STRING "undefined" instead of
 * unsetting it, which hands a child a different environment than the test
 * means to give it (measured: three cases in this tree failed exactly so).
 */
const RE_ANSWERED_A_REQUEST = /answered a request/;
const RE_REFUSING_SUCCESSOR_SIGNAL = /refusing to signal its pid/;
const RE_SUCCESSOR_IDENTITY_UNPROVED =
	/Owned successor exit is unconfirmed and its identity could not be re-proved; refusing replacement/;
const RE_PROBE_EVIDENCE = /(no answer to probe|probe \d+ of \d+)/;
/*
 * The sentence an UNIDENTIFIED occupant gets. The old form named the daemon it
 * could not identify ("answered without proving it is a Local Operator daemon");
 * the copy now states what the app OBSERVED, with the probe's own account in
 * parentheses, and never claims a Local Operator daemon it cannot name. The
 * assertion's subject is unchanged - state the fact, do not invent a daemon.
 */
const RE_ANSWERED_WITHOUT_PROVING_I =
	/did not answer this app's probe with anything it could use/;
const RE_CONFIG = /^\.\/config$/;
const RE_CONNECTED_TO_THE_DAEMON = /Connected to the daemon/;
const RE_ELECTRON = /^electron$/;
const RE_ELECTRON_LOGGER_FIXTURE_CO =
	/^(electron|logger-fixture|config-fixture)$/;
const RE_IT_KEEPS_PROBING_FOR_A_SER =
	/It keeps probing for a server it can open/;
const RE_LOGGER = /^\.\/logger$/;
const RE_PROCESS_IS_GONE = /process is gone/;
const RE_REFUSES_THIS_APP = /refused this app's credential/;
const RE_503 = /503/;
/*
 * The sentence for a daemon this app holds no key to. It used to be a whole clause
 * about what the app did NOT do; the copy names the holder (address, pid, install,
 * version) and the missing key, and design round 1 (D3) added the act that ends the
 * holder - `lop services reclaim <pid>` - which the round's own correction measured
 * as a command this product ships. The assertion's subject is unchanged - the copy
 * names the PATH into the state, not a generic failure.
 */
const RE_THIS_APP_WAS_NOT_GIVEN_THE =
	/is running a Local Operator daemon this app has no key for/;
/*
 * What a launcher whose package is missing answers with, whichever way the
 * interpreter words it. Top-level for the same reason as every `RE_` above: a
 * literal inside a scope is rebuilt per call and `scripts/check-scripts-lint.mjs`
 * holds every changed file in `scripts/` to biome without warnings.
 */
const RE_UNIMPORTABLE = /local_operator|ModuleNotFoundError/;
const RE_VITE_DISABLE_BACKEND_MANAG = /VITE_DISABLE_BACKEND_MANAGER/;
const RE_THE_DAEMON_IS_RUNNING = /The daemon is running/;
/*
 * The recovery attempt's own verdict line (2026-11-08): one per attempt, naming
 * the probe's outcome, the branch taken and when the next attempt may run. Hoisted
 * like every literal above, because a literal inside a scope is rebuilt per call
 * and this tree holds each changed file to biome without warnings.
 */
const RE_RECOVERY_ATTEMPT = /Recovery attempt/;
const RE_PROBE_IDENTIFIED = /probe=identified/;
const RE_NEXT_ATTEMPT = /next=/;
/*
 * The round-2 pins (review round 1, R1-2/R1-5/R1-6): a probe whose verdict is
 * `failed` must say so and name the guard that stopped it, an attempt that
 * answered on a retry must say which sample answered, and the no-identity default
 * must not appear over a probe that ran.
 */
const RE_PROBE_FAILED = /probe=failed/;
const RE_PROBE_CONTRADICTED = /probe=contradicted/;
const RE_HELD_BACK = /re-discovery was held back/;
const RE_NO_IDENTITY = /no identity and no repairable pairing/;
const RE_ANSWERED_ON_ATTEMPT = /answered on probe attempt/;
const RE_ATTEMPT_2_OF_3 = /attempt 2 of 3/;

/*
 * A pairing token in the operator's environment would let the adoption path
 * reach a daemon no record describes. Every case here goes through the record's
 * own claim key, so the ambient pairing credentials go first.
 */
Reflect.deleteProperty(process.env, "LOCAL_OPERATOR_DESKTOP_TOKEN");
Reflect.deleteProperty(process.env, "LOCAL_OPERATOR_DESKTOP_ORIGINS");

const CLAIM_KEY = "c".repeat(64);
const HOME = mkdtempSync(join(tmpdir(), "daemon-observation-"));
/** Every manager this file builds, so teardown can dispose of one whose test
 * failed before its own stop. */
const managers = new Set();

const bundle = await build({
	stdin: {
		contents:
			'export { BackendServiceManager } from "./src/main/backend/backend-service.ts"; export { PROBE_INTERVAL_MS, DEGRADED_AFTER_FAILURES, UNANSWERED_BEFORE_DETACHED } from "./src/main/backend/daemon-status.ts"; export { probeGlobalLauncher } from "./src/main/backend/owned-serve-launch.ts";',
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	plugins: [
		{
			name: "main-process-fixtures",
			setup(builder) {
				builder.onResolve({ filter: RE_ELECTRON }, () => ({
					path: "electron",
					namespace: "fixture",
				}));
				// Resolved by IMPORTER as well as specifier: `./config` and
				// `./logger` exist in other directories, and substituting the wrong
				// one would leave the real logger writing to the operator's log.
				for (const [filter, name] of [
					[RE_LOGGER, "logger-fixture"],
					[RE_CONFIG, "config-fixture"],
				]) {
					builder.onResolve({ filter }, (args) =>
						args.importer.endsWith("main/backend/backend-service.ts")
							? { path: name, namespace: "fixture" }
							: undefined,
					);
				}
				builder.onLoad(
					{
						filter: RE_ELECTRON_LOGGER_FIXTURE_CO,
						namespace: "fixture",
					},
					(args) => {
						const sources = {
							electron: `
								export const app = {
									getPath: (name) => name === "home" ? ${JSON.stringify(HOME)} : ${JSON.stringify(join(HOME, "userData"))},
									whenReady: async () => {},
									on: () => {},
									quit: () => {},
								};
								export const dialog = { showErrorBox: () => {}, showOpenDialog: async () => ({ canceled: true, filePaths: [] }) };
								export default { app, dialog };
							`,
							"logger-fixture": `
								export const LogFileType = { INSTALLER: "installer", BACKEND: "backend", UPDATE_SERVICE: "update", OAUTH: "oauth" };
								/*
								 * RECORD rather than discard, so a case can assert what MAIN SAID.
								 *
								 * The recovery path's own verdict used to be invisible: a failed attempt
								 * logged nothing at all, which is why an all-evening detach loop could not
								 * be diagnosed from the operator's log. A no-op logger makes that defect
								 * untestable, so the fixture keeps every BACKEND line it is handed and a
								 * case reads them back (2026-11-08).
								 */
								const record = (level) => (message) => {
									if (typeof message !== "string") return;
									(globalThis.__testBackendLog ??= []).push({ level, message });
								};
								export const logger = { info: record("info"), warn: record("warn"), error: record("error"), debug: record("debug"), verbose: record("verbose") };
							`,
							/*
							 * The URL is a GETTER: every case points a fresh manager at the
							 * daemon it started, and `backendUrl` is derived from this value
							 * in the constructor. A frozen property would silently reuse
							 * the previous case's daemon.
							 */
							"config-fixture": `
								export const backendConfig = {
									get VITE_LOCAL_OPERATOR_API_URL() { return globalThis.__testConfiguredUrl; },
									get VITE_DISABLE_BACKEND_MANAGER() { return globalThis.__testDisableBackendManager ?? "false"; },
								};
							`,
						};
						return { contents: sources[args.path], loader: "js" };
					},
				);
			},
		},
	],
});

const {
	BackendServiceManager,
	PROBE_INTERVAL_MS,
	DEGRADED_AFTER_FAILURES,
	UNANSWERED_BEFORE_DETACHED,
	probeGlobalLauncher,
} = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

after(async () => {
	/*
	 * A TERMINAL stop (not `stop(true)`, the restart), and then once more after a
	 * settle.
	 *
	 * A restart deliberately keeps observing, so a tick whose recovery was still
	 * in flight can arm the loop again after the stop - correct in the app, where
	 * the manager is going to keep running, and fatal to a test process, whose
	 * only other handle is the runner. `stop(false)` sets the shutting-down flag
	 * that a later `discoverAndAttach()` bails on, which is what closes that
	 * window; the settle and the second stop are the net under a test that failed
	 * before reaching its own stop at all.
	 */
	for (const manager of managers) await manager.stop(false).catch(() => {});
	await new Promise((resolve) => setTimeout(resolve, 2_500));
	for (const manager of managers) await manager.stop(false).catch(() => {});
	rmSync(HOME, { recursive: true, force: true });
});

/** Wait for `check`, or fail with what was seen rather than hang the run. */
async function waitFor(check, describe) {
	const deadline = Date.now() + 5000;
	for (;;) {
		const value = check();
		if (value) return value;
		if (Date.now() > deadline)
			throw new Error(`timed out waiting for ${describe}`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

/** Whether `pid` is still in the process table (signal 0, ESRCH = gone). */
function processAlive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error.code !== "ESRCH";
	}
}

/**
 * How long ONE tick may take before this file calls it WEDGED.
 *
 * A backstop, not the assertion, and the distinction is the whole point of
 * `driveTick` below: the tick's own promise is what these cases assert, and it
 * resolves when that tick's work is done. A minute is a catastrophe budget
 * rather than a latency budget - a healthy tick of this rig is a loopback
 * request - so a tick that trips it is wedged, and the run fails with this
 * file's own message instead of hanging until CI's job timeout.
 */
const TICK_BACKSTOP_MS = 60_000;

/**
 * Run ONE tick of the armed probe loop and return when that tick's own work is
 * done - the gates evaluated, the probe sent and answered, the answer's
 * bookkeeping applied.
 *
 * THE EVENT, NOT A CLOCK, and this file paid for the difference. `loop.fn()` is
 * `startHealthCheck()`'s callback, which returns `checkBackendHealth()`'s
 * promise; awaiting it is what makes a case wait for its own work instead of
 * for a clock to say the work is late. On 2026-09-27 the Desktop Tests job on
 * `main` failed on the budget the sites below used to poll instead:
 *
 *   not ok 1599 - the operator's report: an ADOPTED daemon that reloads in place
 *   never re-discovers while admitted traffic keeps clearing the count (2026-09-21)
 *     error: "timed out waiting for the tick's probe to be folded"
 *     duration_ms: 5055.130211
 *
 * That is a 5000 ms budget and a tick that took 5055 ms on a loaded runner - a
 * bet on machine load, lost, on a probe round trip that does happen (the same
 * job's log shows the suite completing, `# fail 1`, so nothing was wedged: the
 * clock was). The same test failed on `fdff0d84d6`, before this file's
 * neighbours changed at all. See AGENTS.md's "Wait on the event, never on the
 * clock".
 *
 * @param loop one recorded entry from `withRecordedProbeLoop`, i.e. the manager's
 *   own interval callback, which must hand back the tick's promise.
 * @param describe the state this wait is waiting for, named in the backstop's
 *   failure message.
 *
 * WHAT THE AWAITED TICK PROVES, and why nothing here is compared against a
 * clock. The promise resolves when the tick's own work is done: the gates
 * evaluated, the probe sent and answered, the answer's fold applied. That is
 * strictly stronger than the poll it replaces, which any unrelated admitted
 * answer could satisfy. The case's own proof of the fold is the sequence it
 * drives, not a stamp on the snapshot.
 *
 * THE ASSERTIONS THAT USED TO FOLLOW THIS CALL ARE GONE, and the reason lives
 * here so nobody re-adds one: they read
 * `getStatusSnapshot().updatedAt > clockBefore`, and `updatedAt` is stamped from
 * `Date.now()` (`daemon-status.ts` stamps it at 441 and 542 through `now()`), so
 * BOTH SIDES OF THAT `>` WERE MILLISECOND WALL-CLOCK VALUES. When the probe's
 * answer is admitted in the SAME MILLISECOND as the pre-tick read the predicate
 * is false and cannot become true before the next tick - measured on PR #556's
 * QA round 1 (Q-1): `updated_delta=0 tick_ms=0 seen_delta=1 admission_stamps=2`,
 * i.e. two admissions applied to the stamp while the assert claimed none. That
 * is a FALSE ALARM about a correct implementation, with ZERO margin rather than
 * a small one, and it is what `main`'s red on 2026-09-27 actually was: the
 * pre-fix poll burned its whole budget on a tie (reproduced here from a pinned
 * clock: `5124.6 ms` with the CI's own error string; QA round 1 measured
 * `5156.7 ms` from the same construction), while the CI job's timeline shows the
 * probe landing in the first ~55 ms of the case. `await`ing the tick removes the
 * WAIT, not that granularity; only removing the comparison does.
 *
 * What a case may assert then is what is observable without a clock: that the
 * daemon SAW the probe (`seen`/`healthCount`), and that the tick finished its
 * own work (`this` promise). The cases below do exactly that.
 */
async function driveTick(loop, describe = "the tick's own work to settle") {
	const tick = loop.fn();
	/*
	 * A TICK THAT HANDS BACK NOTHING CANNOT BE AWAITED, and the failure would be
	 * the silent one: `await undefined` resolves at once, so every assertion after
	 * it would pass against work that has not happened yet. Refuse the instrument
	 * rather than take the reading - the manager returns this promise for exactly
	 * this reason, and this line is what keeps that true.
	 */
	assert.equal(
		typeof tick?.then,
		"function",
		"the probe loop's tick must return its work's promise, so a case can await the fold instead of polling a clock",
	);
	let backstop;
	const wedged = new Promise((_, reject) => {
		backstop = setTimeout(
			() =>
				reject(
					new Error(`timed out waiting for ${describe} (the tick is wedged)`),
				),
			TICK_BACKSTOP_MS,
		);
	});
	/*
	 * The losing arm is OBSERVED rather than left to node's unhandled-rejection
	 * handler: when the backstop fires, the tick's own later failure would
	 * otherwise arrive as a second, unexplained crash of the test process - and a
	 * dead instrument's reading is what this file is careful about everywhere
	 * else.
	 */
	tick.catch(() => {});
	try {
		await Promise.race([tick, wedged]);
	} finally {
		clearTimeout(backstop);
	}
}

/**
 * One case's world: its own config root (so no other case's record is a
 * candidate), a real loopback daemon answering like one, and the live process
 * its record names - so `pidLiveness` has a real process to lose.
 */
async function daemonScene({
	instanceId,
	version = "0.55.2",
	publishRecord = true,
	/** The bearer this daemon accepts; `claimKey: ""` is an env-governed one. */
	acceptedBearer = CLAIM_KEY,
	claimKey = CLAIM_KEY,
	/**
	 * The status `/health` answers. Not 200 models a daemon that is starting up,
	 * unhealthy or shutting down - and, from the spawn gate's side, ANY listener
	 * holding the socket, because a status is not an identity but it is an
	 * occupant (review round 1, F-2).
	 */
	healthStatus = 200,
	/**
	 * The status `/v1/desktop/sessions` answers for a bearer it DOES accept.
	 * Not 200 models the daemon #1170 makes possible: alive, serving, and unable
	 * to read its session store, which it reports as a 503 rather than as an empty
	 * listing the client cannot tell from a genuinely empty store.
	 */
	sessionsStatus = 200,
	layoutStatus = 404,
	layout = { visible: ["future-destination"], more: [] },
	desktopFeed = false,
	/**
	 * The status `/v1/desktop/claim` answers. `404` models an install that predates
	 * the handshake, whose claim ROUTE does not exist - the one refusal a status
	 * names unambiguously, because the daemon's own contract for this route never
	 * answers 404 (design § 1.6, § 2 S3).
	 */
	claimStatus = 200,
	/**
	 * Whether the record publishes a GOVERNED plane: `desktop: true` with
	 * `claim_key: ""`, which is what the daemon writes when SOMEBODY ELSE claimed the
	 * plane or its spawner governed it through the environment (`registry.py`). It is
	 * the discriminator between "another program has this" and "the plane is simply
	 * unclaimed", and nothing read it before this change (design § 1.5).
	 */
	recordGoverned = false,
}) {
	const root = mkdtempSync(join(tmpdir(), `daemon-observation-${instanceId}-`));
	const runDir = join(root, "run", "serve");
	mkdirSync(runDir, { recursive: true });
	process.env.LOCAL_OPERATOR_CONFIG_DIR = root;

	/*
	 * What the daemon at this port answers RIGHT NOW, as a value a case can change.
	 *
	 * The parameters above are the daemon this app adopts; `replaceUnderApp` below
	 * is the same address after a `lop` build swap, which is the shape the
	 * 2026-09-18 report had. Mutable state rather than a second scene because the
	 * ADDRESS and the process answering it are the same throughout - only the
	 * identity, the plane and the credential change, and those are exactly what a
	 * successor swaps.
	 */
	const live = {
		instanceId,
		acceptedBearer,
		healthStatus,
		sessionsStatus,
		claimStatus,
		/** Wall-clock deadline of a simulated event-loop stall on `/health`. */
		healthStalledUntil: 0,
		/** Whether the NEXT `/health` request dies with its socket (one shot). */
		resetHealthOnce: false,
	};

	const child = spawn(
		process.execPath,
		["-e", "setInterval(() => {}, 1000);"],
		{
			stdio: "ignore",
		},
	);
	const seen = [];
	const server = createServer((req, res) => {
		const path = (req.url ?? "").split("?")[0];
		seen.push({ path, method: req.method });
		const json = (status, body) => {
			res.writeHead(status, { "Content-Type": "application/json" });
			res.end(JSON.stringify(body));
		};
		const answerHealth = () => {
			if (live.healthStatus !== 200) {
				// No identity: the real daemon answers a status without one while it is
				// not ready, which is exactly what makes this case invisible to an
				// identity check.
				json(live.healthStatus, { detail: "not ready" });
				return;
			}
			json(200, {
				status: 200,
				message: "ok",
				result: {
					version,
					instance_id: live.instanceId,
					pid: child.pid,
					prefix: "/tmp/observation-prefix",
					install_kind: "uv-tool",
				},
			});
		};
		if (path === "/health") {
			/*
			 * A STARVED DAEMON ANSWERS LATE rather than not at all. That is a real shape -
			 * a host that is swapping takes seconds to reach a request it has already
			 * ACCEPTED - and it is what the retry is for, but it is NOT what the operator's
			 * access log recorded: `/health` costs this daemon ~1.3 ms of its own time, this
			 * app's per-tick sample of it reached 3982 ms while the host swapped 12.3 GB of
			 * 13.3 GB at load 132, and the log contains no `/health` completion inside any
			 * pre-detach window (8,765 access lines, 19 detach events; it served nothing for
			 * 25-1021 s before each detach). The request is ACCEPTED and the status line
			 * written after the stall - by which time a 2 s client budget has already given
			 * up - so modelling a stall as a dead socket would test a different failure.
			 *
			 * `live.healthStalledUntil` is a deadline rather than a per-request delay:
			 * the stall is the PROCESS being blocked, so every sample that arrives
			 * inside the window waits for the same window to end, which is what makes a
			 * retry inside the window answer before the window's own end.
			 */
			// A ONE-SHOT RESET, for the transient the retry exists for but a stall cannot
			// model: the socket dies mid-request, which classifies as `other` (a reset)
			// rather than as a refusal or an expired budget. See `resetNextHealth` below.
			if (live.resetHealthOnce) {
				live.resetHealthOnce = false;
				req.destroy();
				return;
			}
			const stalledFor = live.healthStalledUntil - Date.now();
			if (stalledFor > 0) {
				setTimeout(() => {
					try {
						answerHealth();
					} catch {
						// The client gave up and closed the socket: expected, and it is
						// precisely the case this models.
					}
				}, stalledFor);
				return;
			}
			answerHealth();
			return;
		}
		if (path === "/v1/capabilities") {
			json(200, {
				status: 200,
				result: {
					desktop_available: true,
					...(desktopFeed ? { features: { desktop_feed: 1 } } : {}),
				},
			});
			return;
		}
		if (desktopFeed && path === "/v1/desktop/events") {
			res.writeHead(200, {
				"Content-Type": "text/event-stream",
				"Cache-Control": "no-cache",
				Connection: "keep-alive",
			});
			res.write(
				'data: {"type":"open","payload":{"subscription_id":"sub-adopted","heartbeat_seconds":15}}\n\n',
			);
			return;
		}
		if (desktopFeed && path === "/v1/desktop/sessions/presence") {
			json(200, { status: 200, result: { ok: true } });
			return;
		}
		if (path === "/v1/desktop/claim") {
			if (live.claimStatus === 404) {
				json(404, { detail: "Not Found" });
				return;
			}
			json(200, { status: 200 });
			return;
		}
		if (path === "/v1/desktop/sidebar-layout") {
			if (
				layoutStatus === 200 &&
				req.headers.authorization !== `Bearer ${live.acceptedBearer}`
			) {
				json(401, { detail: "Unauthorized" });
				return;
			}
			json(layoutStatus, { result: { layout } });
			return;
		}
		if (path === "/v1/desktop/sessions") {
			const presented = (req.headers.authorization ?? "").replace(
				"Bearer ",
				"",
			);
			/*
			 * The PLANE first, the credential second - the order the daemon's own
			 * `require_desktop` decides them in, and the order that separates the two
			 * refusals a case here has to tell apart: a `503` says the plane is shut
			 * (nothing is admitted, whatever is presented), while a `401` says the plane
			 * is open and this credential is not the one it accepts.
			 */
			if (live.sessionsStatus !== 200) {
				json(live.sessionsStatus, {
					detail:
						"Desktop controls require a backend started by the desktop app.",
				});
				return;
			}
			// The bearer this daemon accepts: the record's own claim key for a
			// key-governed daemon, and the token its spawner passed in the environment
			// for one governed that way (`claim_key: ""`). A 200 here is what makes
			// this daemon adoptable at all (an unauthenticated 200 is not).
			if (presented !== live.acceptedBearer) {
				json(401, { detail: "Unauthorized" });
				return;
			}
			json(200, { result: { sessions: [], truncated: false, limit: 1 } });
			return;
		}
		if (path.endsWith("/events")) {
			res.writeHead(200, { "Content-Type": "text/event-stream" });
			res.end();
			return;
		}
		res.writeHead(404, { "Content-Type": "application/json" });
		res.end("{}");
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = server.address().port;

	/*
	 * `publishRecord: false` is the operator's own 09:17 shape: a daemon is
	 * serving the configured address, and the record directory holds nothing
	 * describing it (`[discovery] no valid daemon among 0 record(s)`). Discovery
	 * therefore reports "nothing to attach to", which is exactly the answer that
	 * used to be read as "the port is free".
	 */
	const publishRecordFile = (
		recordInstanceId,
		recordClaimKey,
		desktop = recordGoverned,
	) => {
		// The record the daemon itself publishes: staged-once, 0600, keyed by pid, with
		// the heartbeat the reader's liveness classification is made from.
		const now = Date.now() / 1000;
		writeFileSync(
			join(runDir, `${child.pid}.json`),
			JSON.stringify({
				pid: child.pid,
				host: "127.0.0.1",
				port,
				instance_id: recordInstanceId,
				version,
				source_ref: "",
				prefix: "/tmp/observation-prefix",
				install_kind: "uv-tool",
				desktop,
				claim_key: recordClaimKey,
				started_at: now - 10,
				heartbeat_at: now,
			}),
			{ mode: 0o600 },
		);
	};
	if (publishRecord) publishRecordFile(instanceId, claimKey);

	const stopChild = async () => {
		if (child.exitCode !== null || child.signalCode !== null) return;
		const exited = new Promise((resolve) => child.on("exit", resolve));
		child.kill("SIGKILL");
		await exited;
	};
	const closeServer = async () => {
		if (!server.listening) return;
		server.closeAllConnections?.();
		await new Promise((resolve) => server.close(resolve));
	};

	return {
		root,
		port,
		address: `http://127.0.0.1:${port}`,
		pid: child.pid,
		seen,
		/**
		 * The daemon stops accepting connections while its PROCESS stays alive.
		 *
		 * This is the shape the transport-evidence rule exists for, and the only one
		 * that isolates it: a refused socket on a live pid is the ordinary evidence of
		 * absence, so the state machine is allowed to act on three of them - unless
		 * this app's own request was answered recently. `die()` cannot test that,
		 * because it kills the pid too and a gone pid bypasses the gate deliberately.
		 */
		async fallSilent() {
			await closeServer();
		},
		/**
		 * The same process, the same port, the same identity - accepting again.
		 *
		 * The other half of `fallSilent`, and the only way to drive the question a
		 * detached connection asks: the app has been told (correctly) that nothing
		 * answers, and now something does. Only this app's own traffic can say so.
		 */
		async acceptAgain() {
			if (server.listening) return;
			await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
		},
		/**
		 * The daemon's event loop is blocked until `ms` from now: `/health` requests
		 * arriving inside the window are answered after it, and nothing else is
		 * delayed (a blocked loop is not a dead process, and the desktop plane's own
		 * queue is what a probe budget never sees).
		 */
		stallHealth(ms) {
			live.healthStalledUntil = Date.now() + ms;
		},
		/**
		 * The NEXT `/health` request dies with its socket and the one after it answers
		 * normally: a reset (`ECONNRESET`, classified `other`) is a transient the retry
		 * exists for that a stall cannot model, so one sample must be spent on it and the
		 * next must find the daemon serving.
		 */
		resetNextHealth() {
			live.resetHealthOnce = true;
		},
		/**
		 * The daemon dies the way it died in the report: its process is gone and
		 * nothing answers on its port any more. Both halves matter - the pid is
		 * the evidence the state machine acts on, and the closed port is what any
		 * later probe (and the pre-record fallback) must fail against.
		 */
		async die() {
			await closeServer();
			await stopChild();
		},
		async replaceUnderApp({
			instanceId: nextInstanceId,
			acceptedBearer: nextBearer = live.acceptedBearer,
			sessionsStatus: nextSessions = live.sessionsStatus,
			/**
			 * Whether the successor has published ITS record yet. False models the
			 * seconds between the new process binding the port and its own record
			 * landing: `/health` already names it while the record directory still
			 * describes the process it replaced.
			 */
			publishRecord: publishSuccessorRecord = true,
		}) {
			live.instanceId = nextInstanceId;
			live.acceptedBearer = nextBearer;
			live.sessionsStatus = nextSessions;
			if (publishSuccessorRecord) publishRecordFile(nextInstanceId, nextBearer);
		},
		async dispose() {
			await closeServer();
			await stopChild();
			rmSync(root, { recursive: true, force: true });
		},
		/**
		 * The daemon RELOADS IN PLACE: same process, same pid, same listener, same
		 * accepted bearer - a NEW `instance_id`, and its record republished under it.
		 *
		 * Distinct from `replaceUnderApp` on purpose, because the two are different
		 * events: that one is a successor (a different process that refuses the
		 * credential this app holds), and this one is `os.execve`
		 * (`local_operator/server/reload.py`), whose whole point is that nothing but
		 * the process IMAGE changes. `desktop: true` with `claim_key: ""` is what
		 * such a reload republishes when the plane is governed through the
		 * environment - the shape a daemon spawned by the app always has.
		 */
		async reloadInPlace({
			instanceId: nextInstanceId,
			acceptedBearer: nextBearer = live.acceptedBearer,
			/**
			 * What the reloaded process republishes as its claim key. `""` is the
			 * env-governed shape (the spawner's token is the only credential that opens
			 * the plane); a fresh key models a reload that lost the in-memory claim
			 * latch and republished one - both are things `execve` can produce, and the
			 * adopted daemon's recovery differs between them.
			 */
			claimKey = "",
			desktop = true,
		}) {
			live.instanceId = nextInstanceId;
			live.acceptedBearer = nextBearer;
			publishRecordFile(nextInstanceId, claimKey, desktop);
			return nextInstanceId;
		},
	};
}

/**
 * Drive `body` with the loop's timer RECORDED instead of scheduled.
 *
 * `startHealthCheck()` arms the loop with the global `setInterval`, so the
 * recorded callback is the function a real tick runs.
 */
async function withRecordedProbeLoop(body) {
	const realSetInterval = globalThis.setInterval;
	const realClearInterval = globalThis.clearInterval;
	const intervals = [];
	globalThis.setInterval = (fn, ms) => {
		const token = { recorded: true };
		intervals.push({ fn, ms, token });
		return token;
	};
	globalThis.clearInterval = () => {};
	try {
		return { intervals, value: await body() };
	} finally {
		globalThis.setInterval = realSetInterval;
		globalThis.clearInterval = realClearInterval;
	}
}

/** Adopt the running daemon exactly as `src/main/index.ts` does at startup. */
async function adoptAtStartup(scene) {
	globalThis.__testConfiguredUrl = scene.address;
	const { intervals, value } = await withRecordedProbeLoop(async () => {
		const manager = new BackendServiceManager();
		managers.add(manager);
		const adopted = await manager.checkExistingBackend();
		return { manager, adopted };
	});
	return { ...value, intervals };
}

test("startup proves the bearer on the small private layout route; only missing routes fall back", async () => {
	for (const [status, expected, legacy, malformed] of [
		[200, true, false],
		[404, true, true],
		[405, true, true],
		[401, false, false],
		[403, false, false],
		[503, false, false],
		[200, false, false, true],
	]) {
		const scene = await daemonScene({
			instanceId: `instance-layout-${status}`,
			layoutStatus: status,
			layout: malformed ? {} : undefined,
		});
		try {
			const { manager, adopted } = await adoptAtStartup(scene);
			assert.equal(
				adopted,
				expected,
				`layout ${status}, malformed=${!!malformed}`,
			);
			assert.ok(
				scene.seen.some(({ path }) => path === "/v1/desktop/sidebar-layout"),
			);
			assert.equal(
				scene.seen.some(({ path }) => path === "/v1/desktop/sessions"),
				legacy,
			);
			if (status === 401 || status === 403) {
				assert.equal(
					manager.getStatusSnapshot().pairing.cause,
					"credential-refused",
				);
			}
			await manager.stop(false);
		} finally {
			await scene.dispose();
		}
	}
});

test("an adopted daemon arms the probe loop (Q-1)", async () => {
	const scene = await daemonScene({ instanceId: "instance-adopted-loop" });
	try {
		const { manager, adopted, intervals } = await adoptAtStartup(scene);
		assert.equal(adopted, true, "the running daemon must be adopted");
		assert.equal(manager.getStatusSnapshot().state, "attached");
		assert.equal(
			intervals.length,
			1,
			"the startup adoption path must arm the loop exactly once: `index.ts` calls `checkExistingBackend()` and never `start()` when a daemon was found, so an unarmed loop left the app on `attached` for a daemon that had been dead for minutes",
		);
		assert.equal(
			intervals[0].ms,
			PROBE_INTERVAL_MS,
			"and at the probe cadence the owned path uses",
		);
		await manager.stop(false);
	} finally {
		await scene.dispose();
	}
});

test("a daemon killed after startup is noticed by the tick adoption armed (Q-1)", async () => {
	const scene = await daemonScene({ instanceId: "instance-killed-after" });
	try {
		const { manager, intervals } = await adoptAtStartup(scene);
		const pushes = [];
		manager.onStatusChange((snapshot) => pushes.push(snapshot));

		await scene.die();
		assert.equal(
			pushes.length,
			0,
			"nothing has ticked yet: the snapshot is still what adoption published",
		);

		// The armed loop's own callback - the same function a real 10 s tick runs,
		// not a probe this test makes by hand. It is fire-and-forget by design,
		// so the correction is awaited rather than read off the callback.
		intervals[0].fn();
		const snapshot = await waitFor(
			() =>
				manager.getStatusSnapshot().state === "attached"
					? null
					: manager.getStatusSnapshot(),
			"the armed tick to record the daemon's death",
		);

		assert.equal(
			snapshot.state,
			"detached",
			"the dead daemon must not stay `attached`",
		);
		assert.doesNotMatch(
			snapshot.detail,
			RE_CONNECTED_TO_THE_DAEMON,
			"and the row must stop describing a dead process as the daemon it is connected to",
		);
		assert.equal(snapshot.failures, DEGRADED_AFTER_FAILURES);
		assert.match(snapshot.detail, RE_PROCESS_IS_GONE);
		assert.ok(
			pushes.some((pushed) => pushed.state === "detached"),
			"the renderer has to be PUSHED the correction: a state that only moves in main is still a stale row",
		);
		assert.equal(
			manager.getOwnedPid(),
			null,
			"a daemon this app did not start is never replaced by one it starts",
		);
		await manager.stop(false);
	} finally {
		await scene.dispose();
	}
});

test("the banner's Retry corrects a stale attachment instead of returning it (Q-2)", async () => {
	const scene = await daemonScene({ instanceId: "instance-stale-retry" });
	try {
		const { manager } = await adoptAtStartup(scene);
		assert.equal(manager.getStatusSnapshot().state, "attached");
		await scene.die();

		const pushes = [];
		manager.onStatusChange((snapshot) => pushes.push(snapshot));
		// Exactly what `src/main/index.ts`'s BACKEND_RECONNECT_CHANNEL runs for the
		// banner's Retry, with no tick in between - the state QA drove a real
		// renderer action against, where the verb answered `attached` while
		// `sessions.list` answered 503.
		const snapshot = await manager.reconnectNow();

		assert.notEqual(
			snapshot.state,
			"attached",
			"a Retry that answers `attached` for a daemon whose process is gone is the row claiming online while every action fails",
		);
		assert.equal(snapshot.state, "detached");
		assert.match(snapshot.detail, RE_PROCESS_IS_GONE);
		assert.equal(
			snapshot.failures,
			DEGRADED_AFTER_FAILURES,
			"the probe's verdict is recorded with the weight the tick gives it, not as a single degraded sample",
		);
		assert.ok(
			pushes.some((pushed) => pushed.state === "detached"),
			"and the corrected state is pushed, so a renderer that called the verb renders what main observed",
		);
		await manager.stop(false);
	} finally {
		await scene.dispose();
	}
});

/*
 * The operator's 09:17 sequence: a daemon serving the configured address, no
 * record describing it, and an app that answered by starting another one.
 *
 *   [discovery] rejected http://127.0.0.1:1111: identity-mismatch (...)
 *   [discovery] no valid daemon among 0 record(s)
 *   Backend stderr: Error: cannot bind http://127.0.0.1:1111: [Errno 48] Address already in use
 *
 * Every child of that storm died with EADDRINUSE and was left an orphan, and
 * the pair repeated every ~10 s while the daemon on that port answered the
 * app's own reads. Discovery's answer ("nothing I may attach to") was being
 * read as the spawner's question ("this port is free"), and they are not the
 * same question.
 */

test("a daemon answering 503 is not a credential refusal, and is not spawned over", async () => {
	const scene = await daemonScene({
		instanceId: "instance-unreadable-store",
		sessionsStatus: 503,
	});
	/*
	 * THE CONFIGURED ADDRESS IS NAMED HERE, as every other case in this file names
	 * it. These two were reading whatever the case above left in the global, so
	 * which address the gate asked about depended on the order the file ran in -
	 * and when the case above had disposed its daemon, the address they asked about
	 * was a CLOSED port, which is the one answer that proves it free. Measured while
	 * changing the gate: `started` came back TRUE and a real backend was started on
	 * a stale port. Nothing about the subject changes; the case simply says which
	 * address it is about.
	 */
	globalThis.__testConfiguredUrl = scene.address;
	const manager = new BackendServiceManager();
	managers.add(manager);
	/*
	 * THE FALLBACK BUDGET IS EMPTIED FOR THIS CASE, and the reason is its
	 * subject: this test is about the OCCUPANT gate, while the shipped default
	 * (`FALLBACK_SPAWN_URL`, the second origin the renderer's policy trusts)
	 * would have the manager start a daemon somewhere else - which, in a rig,
	 * means whatever `local-operator` PATH resolves, on a fixed port. These two
	 * facts are not in tension: the app refuses to spawn ON the occupant either
	 * way, and the fallback itself is proved over the real spawn path in
	 * `scripts/owned-serve-lifecycle.test.mjs`, against a fake install and a
	 * port the kernel picked.
	 */
	manager.fallbackSpawnUrls = [];
	try {
		const started = await manager.start({ quiet: true });
		assert.equal(
			started,
			false,
			"nothing was adopted, so nothing may be reported as serving this app",
		);
		assert.equal(
			manager.getOwnedPid(),
			null,
			"a daemon is answering on that port: spawning a replacement could only die with EADDRINUSE, and it lands on a daemon that is alive",
		);
		const snapshot = manager.getStatusSnapshot();
		assert.equal(
			snapshot.capabilityStatus,
			null,
			"a 503 is not a credential refusal: recording one is the false verdict that declined the candidate and reached the spawn path",
		);
		assert.doesNotMatch(
			snapshot.detail,
			RE_REFUSES_THIS_APP,
			"the sentence may not tell the operator their credential was refused when the daemon simply could not read its store",
		);
		assert.equal(
			snapshot.state,
			"wedged",
			"a daemon IS running and this app is not attached to it, which is not `detached` (the banner renders that as offline)",
		);
		assert.match(
			snapshot.detail,
			RE_503,
			"the copy names the evidence the state came from",
		);
	} finally {
		await manager.stop(false);
		await scene.dispose();
	}
});

test("a daemon answering the configured origin is never spawned over (EADDRINUSE storm)", async () => {
	const scene = await daemonScene({
		instanceId: "instance-occupied-port",
		publishRecord: false,
	});
	globalThis.__testConfiguredUrl = scene.address;
	const manager = new BackendServiceManager();
	managers.add(manager);
	/*
	 * THE FALLBACK BUDGET IS EMPTIED FOR THIS CASE, and the reason is its
	 * subject: this test is about the OCCUPANT gate, while the shipped default
	 * (`FALLBACK_SPAWN_URL`, the second origin the renderer's policy trusts)
	 * would have the manager start a daemon somewhere else - which, in a rig,
	 * means whatever `local-operator` PATH resolves, on a fixed port. These two
	 * facts are not in tension: the app refuses to spawn ON the occupant either
	 * way, and the fallback itself is proved over the real spawn path in
	 * `scripts/owned-serve-lifecycle.test.mjs`, against a fake install and a
	 * port the kernel picked.
	 */
	manager.fallbackSpawnUrls = [];
	try {
		const started = await manager.start({ quiet: true });
		assert.equal(
			started,
			false,
			"this app may not claim a daemon it holds no credential for, and it may not start a second one on that port",
		);
		assert.equal(
			manager.getOwnedPid(),
			null,
			"no child was spawned: the port answers, so a spawn could only die with EADDRINUSE",
		);
		const snapshot = manager.getStatusSnapshot();
		assert.equal(
			snapshot.state,
			"wedged",
			"a daemon IS running: this is not `detached`, which is what the banner renders as offline",
		);
		assert.match(
			snapshot.detail,
			RE_THIS_APP_WAS_NOT_GIVEN_THE,
			"the copy names the path into the state, not a generic failure",
		);
		assert.match(
			snapshot.detail,
			RE_IT_KEEPS_PROBING_FOR_A_SER,
			"and the one future this app can actually reach",
		);
		/*
		 * Design round 1, D7 asked for these three to be set in machine voice
		 * instead of prose. Whether the snapshot exposes them AT ALL for this state
		 * is the question that half hangs on - `url`/`pid`/`version` come from
		 * `identity`, which the unattachable path does not set - so it is measured
		 * here rather than assumed. Printed on a verification run; the assertion
		 * below is what the measurement produced.
		 */
		console.log(
			"IDENTITY",
			JSON.stringify({
				url: snapshot.url,
				pid: snapshot.pid,
				version: snapshot.version,
			}),
		);
		assert.doesNotMatch(snapshot.detail, RE_VITE_DISABLE_BACKEND_MANAG);
		assert.equal(
			manager.isUsingExternalBackend(),
			false,
			"nothing was adopted, so nothing is pretending to be the backend",
		);
	} finally {
		await manager.stop(false);
		await scene.dispose();
	}
});

test("an address that answers a status other than 200 is OCCUPIED, not free (F-2)", async () => {
	const scene = await daemonScene({
		instanceId: "instance-unready-port",
		publishRecord: false,
		healthStatus: 503,
	});
	/*
	 * THE CONFIGURED ADDRESS IS NAMED HERE, as every other case in this file names
	 * it. These two were reading whatever the case above left in the global, so
	 * which address the gate asked about depended on the order the file ran in -
	 * and when the case above had disposed its daemon, the address they asked about
	 * was a CLOSED port, which is the one answer that proves it free. Measured while
	 * changing the gate: `started` came back TRUE and a real backend was started on
	 * a stale port. Nothing about the subject changes; the case simply says which
	 * address it is about.
	 */
	globalThis.__testConfiguredUrl = scene.address;
	const manager = new BackendServiceManager();
	managers.add(manager);
	try {
		const started = await manager.start({ quiet: true });
		assert.equal(
			started,
			false,
			"a listener that answers 503 holds the socket, so a child started there could only die with EADDRINUSE - and the token minted before the spawn would already have overwritten the credential for whatever is serving",
		);
		assert.equal(
			manager.getOwnedPid(),
			null,
			"nothing was started over that answer",
		);
		const snapshot = manager.getStatusSnapshot();
		assert.match(
			snapshot.detail,
			RE_ANSWERED_WITHOUT_PROVING_I,
			"the copy states the fact it observed rather than naming a daemon it could not identify",
		);
		assert.match(
			snapshot.detail,
			RE_IT_KEEPS_PROBING_FOR_A_SER,
			"and the one step this app actually takes about it (design round 1, D7)",
		);
		assert.match(snapshot.detail, new RegExp(scene.address));
		/*
		 * `degraded`, not `detached`: an address that answered is not evidence of
		 * absence either, so this is the usable state and never the banner.
		 */
		assert.equal(snapshot.state, "degraded");
	} finally {
		await manager.stop(false);
		await scene.dispose();
	}
});

test("an unanswered desktop call is not evidence the daemon answered (F-1)", async () => {
	/*
	 * The pair, measured at the CALL SITE rather than at the state machine: three
	 * refused probes against a live pid are the ordinary evidence of absence, and
	 * whether the app may act on them is decided by whether one of its own
	 * requests was answered recently.
	 *
	 * The failing arm uses a call the transport refuses BEFORE it opens a socket
	 * (an unknown op fails the schema), which is the shape the review reproduced:
	 * `requestDesktop` RESOLVES for that, so a `.then()` alone - the old call site -
	 * counted a request the daemon never saw as "the daemon answered a request 0s
	 * ago", which held the state at `degraded`. `checkBackendHealth` only recovers
	 * from `detached`/`wedged`, so that was also the state nothing recovers from.
	 */
	const failing = await daemonScene({ instanceId: "instance-unanswered-call" });
	globalThis.__testConfiguredUrl = failing.address;
	const first = await adoptAtStartup(failing);
	try {
		assert.equal(first.manager.getStatusSnapshot().state, "attached");
		const refused = await first.manager.requestDesktop({});
		assert.equal(
			refused.status,
			422,
			"the fixture for this arm is a call the transport refuses locally",
		);
		await failing.fallSilent();
		for (let i = 0; i < DEGRADED_AFTER_FAILURES; i++) {
			await first.manager.checkBackendHealth();
		}
		const settled = first.manager.getStatusSnapshot();
		/*
		 * The finding's own property, asserted where it is decidable: a request that
		 * never reached the daemon leaves NO transport evidence, which is what
		 * `lastTransportAt` records.
		 *
		 * The STATE is a different question, and it is not wall-clock stable: a probe
		 * that expires its 2s budget is the `unanswered` class by design (`nine`
		 * consecutive misses before it may detach, because a daemon in the middle of
		 * a long turn answers nothing for seconds at a time). Measured on a loaded CI
		 * runner, three probes each expired their budget and left the state at
		 * `degraded` - legitimately, for the budget's own reason - while the same
		 * three were refused on a quiet one and detached. So the state is allowed to
		 * be either here and the SENTENCE has to name which, while the evidence that
		 * outranks both may not move at all.
		 */
		assert.equal(
			settled.lastTransportAt,
			null,
			"a request that was never sent is not an answer, so no transport evidence may be stamped from it",
		);
		if (settled.state === "degraded") {
			/*
			 * Either arm is legitimate on a loaded runner, and both name their own
			 * evidence: a probe that was refused below the detach threshold reads
			 * "(probe 2 of 3)", and one that expired its budget reads "no answer to
			 * probe N". Neither may read as an answer, which is what the assertion
			 * below this one holds.
			 */
			assert.match(
				settled.detail,
				RE_PROBE_EVIDENCE,
				"a degraded state has to name the evidence that produced it rather than an answer",
			);
		} else {
			assert.equal(
				settled.state,
				"detached",
				"a request that was never sent may not hold the connection open against three refused probes",
			);
		}
		assert.doesNotMatch(
			settled.detail,
			RE_ANSWERED_A_REQUEST,
			"and the sentence must not claim a daemon answered a request it never saw",
		);
	} finally {
		await first.manager.stop(false);
		await failing.dispose();
	}

	/* The control: the same three probes, with one ANSWERED call before them. */
	const answering = await daemonScene({ instanceId: "instance-answered-call" });
	globalThis.__testConfiguredUrl = answering.address;
	const second = await adoptAtStartup(answering);
	try {
		const answered = await second.manager.requestDesktop({
			op: "capabilities",
		});
		assert.equal(answered.status, 200, "the fixture answers this one");
		await answering.fallSilent();
		for (let i = 0; i < DEGRADED_AFTER_FAILURES; i++) {
			await second.manager.checkBackendHealth();
		}
		const held = second.manager.getStatusSnapshot();
		assert.equal(
			held.state,
			"degraded",
			"a daemon that answered a request seconds ago is serving, whatever the probes could not read",
		);
		assert.match(held.detail, RE_ANSWERED_A_REQUEST);
	} finally {
		await second.manager.stop(false);
		await answering.dispose();
	}
});

test("a launch re-attaches to the daemon the previous run left running, via the persisted credential", async () => {
	const token = "a".repeat(64);
	const tokenFile = join(HOME, "userData", "desktop-token");
	// The daemon the previous run spawned: env-governed from birth, so its record
	// publishes NO claim key and the spawner's token is the only credential that
	// can ever open it.
	const scene = await daemonScene({
		instanceId: "instance-reattach",
		claimKey: "",
		acceptedBearer: token,
	});
	globalThis.__testConfiguredUrl = scene.address;
	rmSync(tokenFile, { force: true });
	const withoutToken = new BackendServiceManager();
	managers.add(withoutToken);
	let reattaching;
	try {
		/*
		 * The BEFORE half: no persisted credential, which is what every launch had
		 * before this change. The daemon answers, the record names it, and the app
		 * still declines it - so `src/main/index.ts` starts a second one.
		 */
		assert.equal(
			await withoutToken.checkExistingBackend(),
			false,
			"with no token there is nothing this app can open an env-governed daemon with",
		);
		assert.equal(
			withoutToken.getStatusSnapshot().state,
			"connecting",
			"and a capability refusal moves no state: the daemon is running",
		);

		// The AFTER half: the credential the previous run persisted. The token is read
		// at CONSTRUCTION, which is the whole point - `src/main/index.ts` asks whether
		// there is a daemon to adopt before it ever considers starting one.
		mkdirSync(join(HOME, "userData"), { recursive: true });
		writeFileSync(tokenFile, token, { mode: 0o600 });
		reattaching = new BackendServiceManager();
		managers.add(reattaching);
		assert.equal(
			await reattaching.checkExistingBackend(),
			true,
			"the daemon this app spawned and left running must be adopted on the next launch",
		);
		assert.equal(reattaching.getStatusSnapshot().state, "attached");
		assert.equal(
			reattaching.getStatusSnapshot().owned,
			false,
			"a re-attached daemon is discovered, not a child of this process",
		);
		assert.equal(
			reattaching.getOwnedPid(),
			null,
			"and nothing was spawned onto its port",
		);
		assert.ok(
			scene.seen.filter((entry) => entry.path === "/v1/desktop/sessions")
				.length > 0,
			"the daemon was read through, not merely probed",
		);
	} finally {
		rmSync(tokenFile, { force: true });
		await withoutToken.stop(false);
		await reattaching?.stop(false).catch(() => {});
		await scene.dispose();
	}
});

/*
 * WHERE THIS APP IS SERVING IS DERIVED, NOT REMEMBERED (agent round 2, R2-1).
 *
 * The field that carries this fact had exactly one producer - the spawn gate - and
 * that produced two wrong answers in opposite directions, both in this file's own
 * territory:
 *
 *   (a) the launch that ADOPTS a daemon on another address never runs the gate, so the
 *       snapshot said nothing at all while the app was on 8080 rather than on the
 *       address it is configured for. That is the second launch of the 2026-09-23
 *       incident, one launch after the fallback was taken, and it was byte-for-byte
 *       the invisibility the presentation exists to remove.
 *   (b) a substitution was never retracted: once `discoverAndAttach` moved the app
 *       back to the configured address, the snapshot still carried `serving: <the old
 *       address>` beside a `url` that was the configured one, and the act it offered
 *       named a pid that may by then be the daemon the operator is using.
 *
 * Both halves are exercised over the REAL discovery path, because that is the path
 * both the second launch and the recovery take. The config root is assembled by hand
 * so exactly one daemon has published a record at a time - that is what makes it
 * deterministic rather than a race between two live candidates.
 */
test("an adopted daemon on another address is reported, and a landing on the configured address retracts it (R2-1)", async () => {
	const configured = await daemonScene({ instanceId: "instance-configured" });
	const elsewhere = await daemonScene({ instanceId: "instance-elsewhere" });
	/*
	 * The configured address is read by the CONSTRUCTOR - it is what the app is told to
	 * serve on - so the hook has to be set before the manager exists, not after.
	 */
	globalThis.__testConfiguredUrl = configured.address;
	const manager = new BackendServiceManager();
	managers.add(manager);
	const root = mkdtempSync(join(tmpdir(), "daemon-observation-swap-"));
	const runDir = join(root, "run", "serve");
	mkdirSync(runDir, { recursive: true });
	const recordsOf = (scene) => join(scene.root, "run", "serve");
	const showRecords = (scene) => {
		for (const file of readdirSync(recordsOf(scene))) {
			copyFileSync(join(recordsOf(scene), file), join(runDir, file));
		}
	};
	const hideRecords = (scene) => {
		for (const file of readdirSync(recordsOf(scene))) {
			rmSync(join(runDir, file), { force: true });
		}
	};
	try {
		/* Only the OTHER daemon has a record, so this launch adopts it. */
		showRecords(elsewhere);
		process.env.LOCAL_OPERATOR_CONFIG_DIR = root;
		assert.equal(
			await manager.checkExistingBackend(),
			true,
			"the daemon another launch left running is adopted",
		);
		const adopted = manager.getStatusSnapshot();
		assert.equal(adopted.url, elsewhere.address);
		const swap = adopted.addressSubstitution;
		assert.equal(
			swap?.kind,
			"substituted",
			"and the app says which address it is on instead of the one it is configured for",
		);
		assert.equal(swap.configured, configured.address);
		assert.equal(swap.serving, elsewhere.address);
		assert.equal(
			swap.holder,
			null,
			"with no holder: no gate ran, so no address was refused",
		);
		assert.equal(
			swap.reclaim,
			null,
			"and no act is invented for a holder nobody observed",
		);

		/*
		 * THE RECOVERY LANDS ON THE CONFIGURED ADDRESS: the daemon the app was using is
		 * gone, and the operator's own is now serving the address the app is configured
		 * for - the act the band's own copy instructs. `discoverAndAttach` is the entry
		 * both the startup adoption and the recovery use.
		 */
		await elsewhere.die();
		hideRecords(elsewhere);
		showRecords(configured);
		assert.equal(
			await manager.discoverAndAttach(),
			true,
			"the daemon on the configured address is found and attached",
		);
		const returned = manager.getStatusSnapshot();
		assert.equal(returned.url, configured.address);
		assert.equal(
			returned.addressSubstitution?.kind,
			"returned",
			"the move back is reported, not left as a substitution the app has already left",
		);
		assert.equal(returned.addressSubstitution.configured, configured.address);
		assert.equal(
			returned.addressSubstitution.serving,
			elsewhere.address,
			"and it names the address the app was on until it moved back",
		);
		console.log(
			`adopted ${elsewhere.address} while configured for ${configured.address}; recovery moved the app back`,
		);
	} finally {
		await manager.stop(false);
		await elsewhere.dispose();
		await configured.dispose();
		rmSync(root, { recursive: true, force: true });
	}
});

/*
 * Which install the app runs, and where that answer comes from.
 *
 * The DECISION (`checkLocalOperatorExists`) and the SPAWN
 * (`resolveGlobalConsole`) have to name the same install, and both have to be
 * able to name it from a launchd-shaped environment: the app is started by
 * LaunchServices, whose PATH is `/usr/bin:/bin:/usr/sbin:/sbin`, and
 * `~/.local/bin` - where uv and pipx link their console scripts, and where
 * `lop-update` installs - is not on it. The shell probe this pair used to share
 * answered "not found globally" for exactly that reason, so the app fell through
 * to its own bundled environment and ran a backend the operator never updates
 * (measured 2026-09-16: bundled 0.55.9 against the installed 0.55.10).
 *
 * The shell probe is kept IN this case rather than described, because its empty
 * answer is the bug: if a later change reinstates it, the assertion that has to
 * fail is the one about the decision, not a sentence in a comment.
 */
const LAUNCHD_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
const ENTRY_POINT = "from local_operator.cli import main";
/**
 * A console script, as uv writes one: an interpreter shebang, the entry point on
 * its own line, and the call - the LAST line is what makes the launcher print
 * anything when the decision runs it, so a fixture without it answers with an
 * empty string and proves nothing about which install the app is on.
 */
const consoleScript = (interpreter) =>
	`#!${interpreter}\nimport sys\n${ENTRY_POINT}\nsys.exit(main())\n`;
/*
 * A STAND-IN BACKEND THAT ACTUALLY RUNS, and the fixture this decision now needs.
 *
 * The decision used to be an existence check, so a launcher whose shebang named
 * `process.execPath` was enough here. It is not any more: the decision RUNS the
 * launcher (`probeGlobalLauncher`), because a launcher can exist and still not be
 * an install - its interpreter can be gone, or the package uninstalled under it -
 * and a launcher in either state must not suppress provisioning.
 *
 * WHAT IT IS, deliberately: a faithful console script (an absolute interpreter
 * shebang, the entry point on line two) whose interpreter is the machine's REAL
 * `python3`, plus the `local_operator` package a launcher that works would find on
 * its path. Nothing here stands in for an interpreter: a shell script used as a
 * shebang interpreter is a second shebang for the kernel to resolve, and that
 * shape fails with ENOEXEC before any of the code under test sees it (measured -
 * it is why this is a real interpreter and a real package rather than a stub).
 *
 * The interpreter is taken from `sys.executable` rather than from PATH, so what
 * the kernel execs is the binary and not a version manager's shim (pyenv's is
 * itself a script, which is the same nesting problem one level down).
 */
const fixtureInterpreter = spawnSync(
	"python3",
	["-c", "import sys; print(sys.executable)"],
	/*
	 * `pythonChildEnv()`, not the ambient environment: this is a real interpreter,
	 * and the harness contract is that a real interpreter inherits none of this
	 * shell's python variables (`scripts/python-child-env.mjs` - an inherited
	 * `PYTHONPYCACHEPREFIX` once mirrored 19 `.pyc` into the operator's installed
	 * app). The site is registered in `scripts/python-bytecode-cache.test.mjs`.
	 */
	{ encoding: "utf8", env: pythonChildEnv() },
).stdout.trim();
/** Writes the package and returns the directory to put on `PYTHONPATH`. */
const standInBackend = (dir) => {
	const pkg = join(dir, "fixture-python");
	mkdirSync(join(pkg, "local_operator"), { recursive: true });
	writeFileSync(join(pkg, "local_operator", "__init__.py"), "");
	writeFileSync(
		join(pkg, "local_operator", "cli.py"),
		'def main():\n    print("v9.9.9")\n',
	);
	return pkg;
};
/*
 * AND THE LAUNCHER HAS TO BE EXECUTABLE, which nothing here needed while the
 * decision was an existence check: `resolveCommandPath` searches with `existsSync`,
 * so a 0o644 file resolves and then fails at the kernel. A real console script is
 * always 0o755 (pip, uv and pipx all chmod theirs), so this is the fixture
 * catching up with the shipping shape rather than a rule invented for the test.
 */
const writeLauncher = (path, interpreter) =>
	writeFileSync(path, consoleScript(interpreter), { mode: 0o755 });

test("the install is named without a shell, and the decision agrees with the spawn", async () => {
	const savedPath = process.env.PATH;
	const savedHome = process.env.HOME;
	const savedPythonPath = process.env.PYTHONPATH;
	/*
	 * The PATH a GUI-launched app is given, and the home the electron stub hands
	 * `app.getPath("home")` - the same one `homedir()` must answer, so an install
	 * written under the fixture home is both searched for and eligible for the
	 * legacy-environment refusal.
	 */
	process.env.PATH = LAUNCHD_PATH;
	process.env.HOME = HOME;
	const binDir = join(HOME, ".local", "bin");
	const shim = join(binDir, "local-operator");
	const lopShim = join(binDir, "lop");
	const manager = new BackendServiceManager();
	managers.add(manager);
	try {
		mkdirSync(binDir, { recursive: true });
		const interpreter = fixtureInterpreter;
		process.env.PYTHONPATH = standInBackend(binDir);
		writeLauncher(shim, interpreter);

		assert.equal(
			spawnSync("/bin/sh", ["-c", "command -v local-operator"], {
				env: process.env,
				encoding: "utf8",
			}).stdout.trim(),
			"",
			"the shell probe must find nothing here: that empty answer is the bug this case exists for",
		);
		assert.equal(
			await manager.checkLocalOperatorExists(),
			true,
			"the install is on this machine's disk, and the decision has to reach it without a shell",
		);
		assert.equal(
			await manager.resolveGlobalConsole(),
			shim,
			"and the spawn has to name the same script the decision counted",
		);
		/*
		 * AND THE DECISION HAS TO HAVE RUN IT. The verdict is what makes the answer
		 * above mean "this install works" rather than "a file is here", and it is the
		 * first half of the fix this case now guards: the second half is the
		 * missing-interpreter case below, where the same launcher must NOT suppress
		 * provisioning.
		 */
		const verdict = await probeGlobalLauncher(shim, process.env);
		assert.equal(verdict.usable, true);
		assert.equal(
			verdict.version,
			"v9.9.9",
			"the version the launcher printed is what the app's log names, so a user can tell which install the app is on",
		);
		assert.equal(verdict.interpreter, interpreter);
		/*
		 * AND THE SAME LAUNCHER WITH THE PACKAGE NOT INSTALLED, which is the other
		 * half of the same defect and the one a `--version` probe exists to catch: the
		 * interpreter runs, the entry point does not import, and every spawn after
		 * this would fail. `PYTHONPATH` is emptied rather than the file edited, so the
		 * launcher stays exactly the one that answered a moment ago.
		 */
		const unimportable = await probeGlobalLauncher(shim, {
			...process.env,
			PYTHONPATH: "",
		});
		assert.equal(
			unimportable.usable,
			false,
			"an install whose package is not there is not an install either",
		);
		assert.match(unimportable.reason, RE_UNIMPORTABLE);

		/*
		 * THE LAUNCHER THAT EXISTS AND CANNOT RUN, which is the defect this change
		 * fixes. A shim left behind by a removed tool environment resolves as a file
		 * and fails on every spawn after it - and because the decision skipped
		 * provisioning on that file's existence alone, the app died with "Failed to
		 * start the Local Operator backend service. Please restart the application." on
		 * a machine that could have installed its own backend instead.
		 */
		writeLauncher(shim, join(binDir, "gone", "python3"));
		assert.equal(
			await manager.checkLocalOperatorExists(),
			false,
			"a launcher whose interpreter is gone is not an install, and must not stop the app preparing its own backend",
		);
		writeLauncher(shim, interpreter);

		/*
		 * The fallback name, for an install whose older console script is gone. The
		 * exact path is asserted only where nothing else on the machine can answer to
		 * `local-operator` first: a Homebrew or /usr/local copy would win the search
		 * ahead of this synthetic `lop`, and the assertion would then be about the
		 * machine rather than about the rule.
		 */
		rmSync(shim, { force: true });
		writeLauncher(lopShim, interpreter);
		const anotherInstall = ["/opt/homebrew/bin", "/usr/local/bin"].some((dir) =>
			existsSync(join(dir, "local-operator")),
		);
		assert.equal(
			await manager.checkLocalOperatorExists(),
			true,
			"`lop` alone is still the operator's install, not a reason to use the bundled environment",
		);
		if (!anotherInstall) {
			assert.equal(
				await manager.resolveGlobalConsole(),
				lopShim,
				"and the fallback name is the one that gets spawned",
			);
		}

		/*
		 * A launcher whose shebang points into the app's own PRE-SPLIT environment is
		 * not the operator's install: it is the environment the app replaced, and the
		 * app prepares a split one instead of adopting what it left behind. Asserted
		 * on macOS alone, because that is where the refusal is applied - the directory
		 * it names is the macOS application-support one.
		 */
		if (process.platform === "darwin") {
			writeFileSync(
				shim,
				consoleScript(
					join(
						HOME,
						"Library",
						"Application Support",
						"Local Operator",
						"local-operator-venv",
						"bin",
						"python3",
					),
				),
			);
			assert.equal(
				await manager.checkLocalOperatorExists(),
				false,
				"a launcher inside the app's own former environment must not be adopted as the operator's install",
			);
		}
	} finally {
		process.env.PATH = savedPath;
		process.env.HOME = savedHome;
		if (savedPythonPath === undefined) {
			Reflect.deleteProperty(process.env, "PYTHONPATH");
		} else {
			process.env.PYTHONPATH = savedPythonPath;
		}
		rmSync(binDir, { recursive: true, force: true });
		await manager.stop(false).catch(() => {});
	}
});

/*
 * THE PROBE'S TWO FAILURE DIRECTIONS, driven against the real module: the retry
 * that keeps a loaded machine from reading as a broken install, and the release
 * that keeps ONE bad reading from deciding both of the startup's call sites for
 * the session.
 *
 * Both are the review round's R1-1; the reason a doubled timeout carries is its
 * R1-4.
 */

/**
 * A backend whose `--version` run is slow the way a loaded machine makes one
 * slow, so the retry can be driven without a loaded machine.
 *
 * `sleepingRuns` is the number of invocations that sleep before answering: 1
 * makes the FIRST attempt time out and the RETRY answer - the case the retry
 * exists for - and a large number keeps every attempt at its ceiling, which is
 * the case the bound exists for. Every invocation appends a line to `attemptLog`
 * BEFORE it sleeps, so the log's line count is the number of runs: evidence
 * about the probe rather than about the clock.
 */
const slowLauncherBackend = (dir, attemptLog, sleepingRuns) => {
	const pkg = join(dir, "fixture-slow-launcher");
	mkdirSync(join(pkg, "local_operator"), { recursive: true });
	writeFileSync(join(pkg, "local_operator", "__init__.py"), "");
	writeFileSync(
		join(pkg, "local_operator", "cli.py"),
		[
			"import os, time",
			"def main():",
			`    log = ${JSON.stringify(attemptLog)}`,
			"    ran = len(open(log).readlines()) if os.path.exists(log) else 0",
			'    open(log, "a").write("ran\\n")',
			`    if ran < ${sleepingRuns}:`,
			"        time.sleep(30)",
			'    print("v9.9.9")',
			"",
		].join("\n"),
	);
	return pkg;
};

test("a launcher probe that times out is retried once, and the retry can answer (R1-1)", async () => {
	const root = mkdtempSync(join(tmpdir(), "launcher-probe-retry-"));
	try {
		const attemptLog = join(root, "attempts.log");
		const pkg = slowLauncherBackend(root, attemptLog, 1);
		const shim = join(root, "local-operator");
		writeLauncher(shim, fixtureInterpreter);
		const verdict = await probeGlobalLauncher(
			shim,
			pythonChildEnv({ extra: { PYTHONPATH: pkg } }),
			process.platform,
			5000,
		);
		assert.equal(
			verdict.usable,
			true,
			"the second attempt answered: one timeout on a loaded machine is not a verdict",
		);
		assert.equal(verdict.version, "v9.9.9");
		assert.equal(
			readFileSync(attemptLog, "utf8").trim().split("\n").length,
			2,
			"the launcher ran exactly twice - the timeout and its single retry, not a loop",
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a launcher that never answers is reported after its one retry, naming the run that did not answer (R1-1, R1-4)", async () => {
	const root = mkdtempSync(join(tmpdir(), "launcher-probe-bound-"));
	try {
		const attemptLog = join(root, "attempts.log");
		const pkg = slowLauncherBackend(root, attemptLog, 1_000_000);
		const shim = join(root, "local-operator");
		writeLauncher(shim, fixtureInterpreter);
		const verdict = await probeGlobalLauncher(
			shim,
			pythonChildEnv({ extra: { PYTHONPATH: pkg } }),
			process.platform,
			2000,
		);
		assert.equal(verdict.usable, false);
		assert.match(
			verdict.reason,
			/did not answer a --version probe within 2000 ms/,
			"the reason names the operation that actually ran - a --version run - not the serve path's identity probe",
		);
		assert.doesNotMatch(verdict.reason, /identity probe/);
		assert.equal(
			readFileSync(attemptLog, "utf8").trim().split("\n").length,
			2,
			"a second timeout is the verdict: the retry is one attempt, not a loop",
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a negative launcher verdict does not outlive the moment it measured (R1-1)", async () => {
	const savedPath = process.env.PATH;
	const savedHome = process.env.HOME;
	const savedPythonPath = process.env.PYTHONPATH;
	process.env.PATH = LAUNCHD_PATH;
	process.env.HOME = HOME;
	const binDir = join(HOME, ".local", "bin");
	const shim = join(binDir, "local-operator");
	const manager = new BackendServiceManager();
	managers.add(manager);
	try {
		mkdirSync(binDir, { recursive: true });
		writeLauncher(shim, fixtureInterpreter);
		/*
		 * The launcher's own bytes do not change across the two checks - the shim
		 * is written once and never touched again - so a verdict reused across
		 * them can only be the CACHED negative. That is the state the review asks
		 * to remove: it is what serves "can not be used" to both call sites for
		 * the whole session off one bad moment.
		 */
		process.env.PYTHONPATH = join(binDir, "fixture-not-installed-yet");
		assert.equal(
			await manager.checkLocalOperatorExists(),
			false,
			"a launcher whose package cannot import is not an install",
		);
		process.env.PYTHONPATH = standInBackend(binDir);
		assert.equal(
			await manager.checkLocalOperatorExists(),
			true,
			"the same launcher, a moment later, must be probed again - a negative held for the session is how a working install sits unused",
		);
	} finally {
		process.env.PATH = savedPath;
		process.env.HOME = savedHome;
		if (savedPythonPath === undefined) {
			Reflect.deleteProperty(process.env, "PYTHONPATH");
		} else {
			process.env.PYTHONPATH = savedPythonPath;
		}
		rmSync(binDir, { recursive: true, force: true });
		await manager.stop(false).catch(() => {});
	}
});

/**
 * The report of 2026-09-18, end to end: a daemon replaced under a running app.
 *
 * `lop`'s build swap starts a successor on the SAME port with a fresh claim key
 * and a desktop plane that is shut until an app claims it. The app, which was
 * paired with the process that just went away, holds the credential of a process
 * that no longer exists - so every gated call it makes is refused, while
 * `/health` and the public capability op keep answering. That traffic was the
 * trap: each refusal was stamped as a successful request, which cleared the
 * identity-failure count, so the app never detached, never re-discovered and
 * never re-claimed, and it reported "This app is not paired with the running
 * Local Operator server" until the app itself was restarted. The state machine's
 * own guards are `daemon-health-state.test.mjs`'s; these two drive the CALL SITE
 * - the manager, against real HTTP - because that is where the refusal was
 * counted as a pairing.
 */
test("a daemon replaced under the app is re-paired without a restart (2026-09-18)", async () => {
	const scene = await daemonScene({
		instanceId: "instance-0.59.0",
		acceptedBearer: "old-claim-key",
		claimKey: "old-claim-key",
	});
	try {
		const { manager } = await adoptAtStartup(scene);
		const attached = manager.getStatusSnapshot();
		assert.equal(attached.state, "attached");
		assert.equal(attached.instanceId, "instance-0.59.0");

		// The successor: same address, new identity, its own record and claim key,
		// and a plane that refuses the credential this app is still holding.
		await scene.replaceUnderApp({
			instanceId: "instance-0.59.4",
			acceptedBearer: "successor-claim-key",
		});

		// The successor refuses the credential this app holds for the process it
		// replaced - the pre-condition of this case, asserted once.
		const refused = await manager.requestDesktop({
			op: "sessions.list",
			limit: 1,
		});
		assert.equal(
			refused.status,
			401,
			"the successor refuses the credential this app holds for the process it replaced",
		);
		// and the renderer's capability poll, which the plane answers without
		// admitting anyone - liveness, never a pairing
		const capabilities = await manager.requestDesktop({ op: "capabilities" });
		assert.equal(capabilities.status, 200);
		/*
		 * ONE tick is enough now, and that is the point of the 2026-09-21 change.
		 *
		 * Before it, the app had to accumulate three consecutive answered
		 * contradictions before it detached, and only `detached` reached
		 * re-discovery - so this case drove `DEGRADED_AFTER_FAILURES` of them. The
		 * pairing record says the pairing is broken on the FIRST answered
		 * contradiction (`probeAttachedDaemon` sets `cause: "successor"` there), and
		 * `checkBackendHealth` now consults it, so re-discovery runs at once - which
		 * is also what makes the band's Retry do something the moment a user presses
		 * it rather than waiting out three probes (design § 6.2).
		 */
		await manager.checkBackendHealth();

		const healed = await waitFor(() => {
			const snapshot = manager.getStatusSnapshot();
			return snapshot.state === "attached" &&
				snapshot.instanceId === "instance-0.59.4"
				? snapshot
				: null;
		}, "the app to re-discover the successor, claim its plane and re-attach");
		assert.equal(healed.pid, scene.pid);
		assert.ok(
			scene.seen.some((request) => request.path === "/v1/desktop/claim"),
			"re-pairing IS the claim handshake, so the successor must have been asked for it - before this fix the app never detached, so it never asked",
		);
		await manager.stop(false);
	} finally {
		await scene.dispose();
	}
});

test("a successor whose plane is SHUT detaches the app rather than holding it attached", async () => {
	const scene = await daemonScene({
		instanceId: "instance-0.59.0",
		acceptedBearer: "old-claim-key",
		claimKey: "old-claim-key",
	});
	try {
		const { manager } = await adoptAtStartup(scene);
		assert.equal(manager.getStatusSnapshot().state, "attached");
		/*
		 * The same swap, caught in the window before the successor's own record
		 * lands (`publishRecord: false`), so discovery has nothing it may attach
		 * to yet and the app's only correct answer is `detached` - the state that
		 * re-discovers. What it may NOT do is stay `attached` to a pid that is gone
		 * on the strength of the refusals it keeps collecting.
		 */
		await scene.replaceUnderApp({
			instanceId: "instance-0.59.4",
			acceptedBearer: "successor-claim-key",
			sessionsStatus: 503,
			publishRecord: false,
		});
		for (let i = 0; i < DEGRADED_AFTER_FAILURES; i++) {
			const refused = await manager.requestDesktop({
				op: "sessions.list",
				limit: 1,
			});
			assert.equal(
				refused.status,
				503,
				"a shut plane refuses every gated route, whatever credential is presented",
			);
			await manager.requestDesktop({ op: "capabilities" });
			await manager.checkBackendHealth();
		}
		const settled = manager.getStatusSnapshot();
		assert.equal(
			settled.state,
			"detached",
			"three answered contradictions detach, which is what re-discovery and a fresh claim are reached from",
		);
		assert.equal(settled.failures, DEGRADED_AFTER_FAILURES);
		assert.doesNotMatch(
			settled.detail,
			RE_CONNECTED_TO_THE_DAEMON,
			"and the row may no longer describe the replaced process as the daemon this app is connected to",
		);
		await manager.stop(false);
	} finally {
		await scene.dispose();
	}
});

/*
 * The three pairing causes this change introduced, produced by real loopback
 * daemons rather than by a hand-built status (design § 7). Each is a DIFFERENT
 * fact with a different sentence, and telling them apart is the whole point: they
 * reached the operator as one sentence about restarting the app so it could manage
 * its own server.
 */
test("S2: a plane another program governs reports `governed-elsewhere`", async () => {
	const scene = await daemonScene({
		instanceId: "instance-governed",
		// The record a governed plane leaves: no key for us, and `desktop: true`.
		claimKey: "",
		recordGoverned: true,
	});
	try {
		const { manager, adopted } = await adoptAtStartup(scene);
		assert.equal(
			adopted,
			false,
			"this app may not drive another program's plane",
		);
		const snapshot = manager.getStatusSnapshot();
		assert.deepEqual(
			snapshot.pairing,
			{ available: false, cause: "governed-elsewhere" },
			"the record's own `desktop: true` with no key is the governed discriminator",
		);
		assert.equal(
			snapshot.desktopAvailable,
			false,
			"the derived boolean is the record's, so the two cannot disagree",
		);
	} finally {
		await scene.die();
	}
});

test("S3: a claim route that does not exist reports `pre-handshake`", async () => {
	const scene = await daemonScene({
		instanceId: "instance-pre-handshake",
		claimStatus: 404,
	});
	try {
		const { manager, adopted } = await adoptAtStartup(scene);
		assert.equal(adopted, false);
		assert.deepEqual(
			manager.getStatusSnapshot().pairing,
			{ available: false, cause: "pre-handshake" },
			"a missing claim route names an INSTALL older than the handshake",
		);
	} finally {
		await scene.die();
	}
});

test("S4: a plane that refuses this app's bearer reports `credential-refused`", async () => {
	const scene = await daemonScene({
		instanceId: "instance-refused-bearer",
		// The plane is open and answers; the key this record publishes is not the one it
		// accepts, which is what a refusal of OUR credential looks like.
		acceptedBearer: "f".repeat(64),
	});
	try {
		const { manager, adopted } = await adoptAtStartup(scene);
		assert.equal(adopted, false);
		assert.deepEqual(
			manager.getStatusSnapshot().pairing,
			{ available: false, cause: "credential-refused" },
			"a refusal is a pairing cause, and re-claiming is the repair",
		);
	} finally {
		await scene.die();
	}
});

test("S4b: a refusal is an ANSWER - the state is `wedged` while the daemon runs, and a tick does not retire it (QA round 2, Q-1)", async () => {
	/*
	 * THE LIVE RIG'S OWN CONSTRUCTION (QA round 2, run `refused-r2`): the daemon
	 * answers `/health` 200 and refuses this app's credential, and the app is
	 * configured not to spawn (`VITE_DISABLE_BACKEND_MANAGER=true`), which is the
	 * startup shape the committed live frames use. What this pins is main's half
	 * of the display contract: the renderer's refused row is gated on `cause +
	 * not detached` (`chat-status.ts`), and before this pass the pipeline settled
	 * `detached` - measured live as the band saying "Can't reach the Local
	 * Operator server" over its own detail line "...The daemon is running."
	 */
	const scene = await daemonScene({
		instanceId: "instance-refused-wedged",
		acceptedBearer: "f".repeat(64),
	});
	try {
		globalThis.__testDisableBackendManager = "true";
		globalThis.__testConfiguredUrl = scene.address;
		const manager = new BackendServiceManager();
		managers.add(manager);
		const started = await manager.start({ quiet: true });
		assert.equal(
			started,
			false,
			"this app may not claim a plane whose key the daemon refuses",
		);
		const snapshot = manager.getStatusSnapshot();
		assert.deepEqual(snapshot.pairing, {
			available: false,
			cause: "credential-refused",
		});
		assert.equal(
			snapshot.state,
			"wedged",
			"a daemon that answered and refused is running and not attached - `detached` here is the sentence QA round 2 measured as false",
		);
		assert.match(
			snapshot.detail,
			/refused this app's (claim|credential)/,
			"the detail names the refusal's own path",
		);
		/*
		 * AND A TICK KEEPS IT. The recovery re-discovery runs while the state is
		 * `wedged`, re-probes the address, and hears the refusal again - that
		 * observation must re-publish the same state, not fall through to
		 * `no-candidate`'s detach every interval.
		 */
		await manager.checkBackendHealth();
		const ticked = manager.getStatusSnapshot();
		assert.equal(ticked.state, "wedged");
		assert.deepEqual(ticked.pairing, {
			available: false,
			cause: "credential-refused",
		});
		await manager.stop(false);
	} finally {
		Reflect.deleteProperty(globalThis, "__testDisableBackendManager");
		await scene.dispose();
	}
});

test("S4c: the death of a refused daemon reaches the snapshot - state and detail move, and the renderer is pushed (QA round 2, Q-2)", async () => {
	/*
	 * THREE MINUTES AFTER THE KILL the band still said "The daemon is running."
	 * (QA round 2, `kill-expanded`: 76 samples, every one the same snapshot),
	 * because the refused shape's recovery had no path that republished the
	 * reading: an app that never attached has no pid to read, and a
	 * `VITE_DISABLE_BACKEND_MANAGER=true` app returns before every spawn. The
	 * sweep IS the witness (it re-reads the record and re-probes the address),
	 * and this pins that its verdict reaches the state, the detail - and the
	 * renderer.
	 */
	const scene = await daemonScene({
		instanceId: "instance-refused-dies",
		acceptedBearer: "f".repeat(64),
	});
	try {
		globalThis.__testDisableBackendManager = "true";
		globalThis.__testConfiguredUrl = scene.address;
		const manager = new BackendServiceManager();
		managers.add(manager);
		const started = await manager.start({ quiet: true });
		assert.equal(started, false);
		assert.equal(manager.getStatusSnapshot().state, "wedged");
		const pushes = [];
		manager.onStatusChange((snapshot) => pushes.push(snapshot));

		await scene.die();
		await manager.checkBackendHealth();
		const after = manager.getStatusSnapshot();
		assert.equal(
			after.state,
			"detached",
			"nothing is attachable any more, and the state may not stay `wedged` about a daemon that is gone",
		);
		/*
		 * THE CAUSE IS KEPT, DELIBERATELY: the strip's row 4 fires on exactly
		 * `detached + a cause that is not banner-owned`, so clearing it would
		 * silence the strip and hand the death to the banner - contradicting the
		 * acceptance this test serves ("move to the unreachable row, its own copy,
		 * main's detail as the second line"). What moves at the strip is the KIND
		 * (refused -> unreachable), which is also what re-arms a dismissal.
		 */
		assert.deepEqual(after.pairing, {
			available: false,
			cause: "credential-refused",
		});
		assert.doesNotMatch(
			after.detail,
			RE_THE_DAEMON_IS_RUNNING,
			"the sentence may no longer assert a daemon that is gone is running",
		);
		assert.match(
			after.detail,
			/no longer running|No Local Operator daemon was found/,
			"the new detail states the absence the sweep found",
		);
		assert.ok(
			pushes.some((pushed) => pushed.state === "detached"),
			"the renderer has to be PUSHED the correction: a state that only moves in main is still a stale band",
		);
		await manager.stop(false);
	} finally {
		Reflect.deleteProperty(globalThis, "__testDisableBackendManager");
		await scene.dispose();
	}
});

/*
 * ===========================================================================
 * A RELOAD IS NOT A REPLACEMENT (2026-09-20)
 * ===========================================================================
 *
 * `lop-update` moves the daemon it serves onto the new build with `os.execve`:
 * the pid, the listener fd, the working directory and the ENVIRONMENT all
 * survive, the successor re-runs the ASGI lifespan - where `instance_id` is
 * minted again (`server/app.py`) - and it republishes its serve record under the
 * new id (`server/registry.py`). On the operator's machine that daemon was this
 * app's OWN CHILD (app pid 1968, child pid 2082, spawned with
 * `LOCAL_OPERATOR_DESKTOP_TOKEN`, logged at 12:27 as "Registered this app's own
 * daemon"), and `lop-update` moved it in place twice that afternoon.
 *
 * The app read the new instance id as a successor. It published
 * `pairing: { available: false, cause: "successor" }`, which renders as "The
 * Local Operator server was replaced while this app was running. Pairing with
 * the new one." - a band that sat on screen for hours over a connection that was
 * still authenticated to that same process, with every gated route answering
 * 200. Recovery could not clear it either: `recoverFromDetachment` returns at its
 * live owned-child guard (deliberately - that guard is what stops a second daemon
 * being spawned over a live child), so the band's Retry (`reconnectNow()`) was
 * inert and only an app restart cleared it.
 *
 * These cases drive the REAL manager, over real loopback HTTP and real record
 * files, against a daemon it SPAWNED ITSELF - `startOwned()` through a fixture
 * launch plan, so `this.process` is a live ChildProcess handle for the pid the
 * record names, which is the whole of what the re-anchor rests on. The daemon it
 * merely ADOPTS is A3, and that case is there to keep the reasoning honest rather
 * than because it is broken.
 *
 * The fixture daemon is a real process - a node script the manager spawns, the
 * same way it spawns `lop serve` - and its "reload" is the event in the one place
 * the app can tell them apart: the same pid, port, listener and accepted bearer,
 * with a new instance id and a republished record. What it cannot reproduce is
 * the `execve` itself; the evidence script
 * `scripts/reload-reanchor-evidence.mjs` runs that against a real `lop serve`.
 */
const RE_OWNED_SERVE_LAUNCH = /^\.\/owned-serve-launch$/;
const RE_OWNED_FIXTURE_SOURCES =
	/^(electron|logger-fixture|config-fixture|owned-launch-fixture)$/;

/**
 * The daemon `lop serve` would have been, as one real child process.
 *
 * It publishes a serve record, answers the routes this app reads, and can be
 * told to reload in place over `/fixture/reload`. The route list is deliberately
 * the narrow set the app's own paths touch - `/health` for identity,
 * `/v1/desktop/sessions` for the gated read whose 200 is what "still paired"
 * means, `/v1/capabilities` for the poll the renderer runs while a plane is shut
 * - plus `/fixture/state`, which is the TEST's window (health-request count and
 * the identity in force) and not something the app ever asks for.
 */
const OWNED_DAEMON_FIXTURE = `
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";

const port = Number(process.env.FIXTURE_PORT);
const runDir = join(process.env.FIXTURE_CONFIG_ROOT, "run", "serve");
const eventLogPath = join(process.env.FIXTURE_CONFIG_ROOT, "fixture-events.log");
const openSseSockets = new Set();
let sigtermWaitingForSseDrain = false;
const logEvent = (line) => {
	try {
		appendFileSync(eventLogPath, line + "\\n");
	} catch {}
};
const role = process.env.FIXTURE_ROLE || "predecessor";
const handoffFrom = process.env.FIXTURE_HANDOFF_FROM
	? Number(process.env.FIXTURE_HANDOFF_FROM)
	: null;
/*
 * The bearer this app spawned the daemon with. A reload preserves the
 * environment, so it stays the accepted one across it - which is the point: the
 * same process keeps serving the same plane, and the record it republishes says
 * so (desktop: true, claim_key: "").
 */
const bearer = process.env.LOCAL_OPERATOR_DESKTOP_TOKEN || "";
const version = process.env.FIXTURE_VERSION || "0.61.1";
let instanceId = process.env.FIXTURE_INSTANCE || "instance-before-reload";
let startedAt = Date.now() / 1000;
let healthCount = 0;
let healthPid = process.pid;
/*
 * Withheld identity, set by the /fixture/not-a-daemon route. The app reads a
 * /health answer with no instance_id as "not-a-daemon", which is one of the
 * shapes that STILL contradicts: the residue the observation suite pins below,
 * where a live child this app spawned is declined by the discovery guard.
 */
let identityWithheld = false;
mkdirSync(runDir, { recursive: true });

const publish = () => {
	const record = {
		pid: process.pid,
		host: "127.0.0.1",
		port,
		instance_id: instanceId,
		version,
		source_ref: "",
		prefix: "/tmp/owned-fixture-prefix",
		install_kind: "uv-tool",
		desktop: true,
		claim_key: "",
		reloadable: true,
		started_at: startedAt,
		heartbeat_at: Date.now() / 1000,
	};
	// A ready-successor record (local-operator #6250); an old daemon's record
	// has no such field at all, which the unsigned handoff route reproduces.
	if (handoffFrom !== null) record.handoff_from_pid = handoffFrom;
	writeFileSync(join(runDir, process.pid + ".json"), JSON.stringify(record), {
		mode: 0o600,
	});
};

const json = (res, status, body) => {
	res.writeHead(status, { "Content-Type": "application/json" });
	res.end(JSON.stringify(body));
};

const server = createServer((req, res) => {
	const path = (req.url || "").split("?")[0];
	if (path === "/health") {
		healthCount += 1;
		json(res, 200, {
			status: 200,
			message: "ok",
			result: identityWithheld
				? {}
				: {
						version,
						instance_id: instanceId,
						pid: healthPid,
						prefix: "/tmp/owned-fixture-prefix",
						install_kind: "uv-tool",
					},
		});
		return;
	}
	if (path === "/v1/capabilities") {
		json(res, 200, {
			status: 200,
			result: { desktop_available: true, features: { desktop_feed: 1 } },
		});
		return;
	}
	if (
		path === "/v1/desktop/events" ||
		(path.startsWith("/v1/desktop/sessions/") && path.endsWith("/events"))
	) {
		res.writeHead(200, {
			"Content-Type": "text/event-stream",
			"Cache-Control": "no-cache",
			Connection: "keep-alive",
		});
		res.write(
			'data: {"type":"open","payload":{"subscription_id":"sub-fixture","heartbeat_seconds":15}}\\n\\n',
		);
		openSseSockets.add(res);
		logEvent("sse-open:" + path);
		const onClose = () => {
			if (!openSseSockets.delete(res)) return;
			logEvent("sse-close:" + path);
			if (sigtermWaitingForSseDrain && openSseSockets.size === 0) {
				logEvent("sse-drain-exit");
				process.exit(0);
			}
		};
		req.on("close", onClose);
		res.on("close", onClose);
		return;
	}
	if (path === "/v1/desktop/sessions/presence") {
		json(res, 200, { status: 200, result: { ok: true } });
		return;
	}
	if (path === "/fixture/trap-sigterm-close-http") {
		// Reproduce uvicorn's SIGTERM behavior: immediately stop accepting /health
		// connections while remaining alive (stuck drain) until SIGKILL arrives.
		process.on("SIGTERM", () => {
			logEvent("sigterm-trapped-close-http");
			server.close();
			server.closeAllConnections?.();
		});
		setInterval(() => {}, 1000);
		json(res, 200, { trapped: true });
		return;
	}
	if (path === "/fixture/drain-sse-on-sigterm") {
		// Reproduce uvicorn's "Waiting for connections to close": on SIGTERM,
		// close the listener and only exit once all open SSE sockets close.
		process.on("SIGTERM", () => {
			logEvent("sigterm:openSse=" + openSseSockets.size);
			server.close();
			if (openSseSockets.size === 0) {
				logEvent("sse-drain-exit");
				process.exit(0);
			} else {
				sigtermWaitingForSseDrain = true;
			}
		});
		json(res, 200, { armed: true, openSse: openSseSockets.size });
		return;
	}
	if (path === "/v1/desktop/claim") {
		json(res, 200, { status: 200 });
		return;
	}
	if (path === "/fixture/state") {
		json(res, 200, { pid: process.pid, instanceId, healthCount });
		return;
	}
	if (path === "/fixture/not-a-daemon") {
		identityWithheld = true;
		json(res, 200, { withheld: true });
		return;
	}
	if (path === "/fixture/handoff" || path === "/fixture/handoff-unsigned") {
		/*
		 * READY-SUCCESSOR HANDOFF (local-operator #6219/#6250): warm a successor on
		 * the same port and environment, let it publish its own record (with
		 * handoff_from_pid only on the signed route), then retire this process
		 * with exit code 0 as the daemon's incumbent does after ACK.
		 *
		 * '?successor-delay=<ms>' delays the successor's boot (its record + /health)
		 * so a test can act inside the bounded re-anchor window; '?drain=<ms>'
		 * makes the retiring predecessor ignore SIGTERM and exit 0 after that long,
		 * modelling the drain already-accepted requests get after the successor
		 * ACK'd the listener.
		 */
		const params = new URL(req.url || "/", "http://fixture").searchParams;
		const successorDelay = Number(params.get("successor-delay") || 0);
		const drainMs = Number(params.get("drain") || 0);
		const successorInstance =
			params.get("instance") || "instance-after-handoff";
		const successorEnv = {
			...process.env,
			FIXTURE_ROLE: "successor",
			FIXTURE_INSTANCE: successorInstance,
			FIXTURE_BOOT_DELAY_MS: String(successorDelay),
		};
		if (path === "/fixture/handoff") {
			successorEnv.FIXTURE_HANDOFF_FROM = String(process.pid);
		} else {
			delete successorEnv.FIXTURE_HANDOFF_FROM;
		}
		const child = spawn(process.execPath, [process.argv[1]], {
			env: successorEnv,
			detached: true,
			stdio: "ignore",
		});
		child.unref();
		json(res, 200, { pid: process.pid, successorPid: child.pid });
		if (drainMs > 0) process.on("SIGTERM", () => {});
		setTimeout(() => {
			server.close();
			process.exit(0);
		}, drainMs > 0 ? drainMs : 50);
		return;
	}
	if (path === "/fixture/wrong-pid") {
		/* /health answers as a DIFFERENT pid: no longer the process this app owns. */
		healthPid = process.pid + 1;
		json(res, 200, { pid: healthPid });
		return;
	}
	if (path === "/fixture/restore-pid") {
		healthPid = process.pid;
		json(res, 200, { pid: healthPid });
		return;
	}
	if (path === "/fixture/reload") {
		/*
		 * IN PLACE. The process, the port, the listener and the environment are all
		 * untouched; the identity is minted again and the record is republished,
		 * which is what the far side of an execve produces for this app to read.
		 */
		instanceId = randomUUID();
		startedAt = Date.now() / 1000;
		publish();
		json(res, 200, { instanceId });
		return;
	}
	if (path === "/v1/desktop/sessions") {
		const presented = String(req.headers.authorization || "").replace(
			"Bearer ",
			"",
		);
		if (presented !== bearer) {
			json(res, 401, { detail: "Unauthorized" });
			return;
		}
		json(res, 200, {
			status: 200,
			result: { sessions: [], truncated: false, limit: 1 },
		});
		return;
	}
	json(res, 404, { detail: "Not Found" });
});
/*
 * A successor binds the SAME port after the predecessor closes its listener, so
 * a rebind can race the predecessor's exit by a few milliseconds: retry
 * EADDRINUSE instead of dying. (A predecessor's own bind error still throws.)
 */
server.on("error", (error) => {
	if (error.code === "EADDRINUSE") {
		setTimeout(() => server.listen(port, "127.0.0.1"), 25);
		return;
	}
	throw error;
});
/*
 * A delayed successor (FIXTURE_BOOT_DELAY_MS) publishes its record and binds
 * only after the delay, which is the slow-proof window a test can act inside.
 */
const bootDelayMs = Number(process.env.FIXTURE_BOOT_DELAY_MS || 0);
const boot = () => {
	publish();
	setInterval(publish, 2000);
	server.listen(port, "127.0.0.1");
};
if (bootDelayMs > 0) setTimeout(boot, bootDelayMs);
else boot();
/*
 * A successor outlives the predecessor by design: bound its life so a failed
 * case can never leak it past the suite.
 */
if (role === "successor") setTimeout(() => process.exit(0), 30000);
`;

/**
 * The same manager, with the SPAWN it makes in `startOwned()` handed a fixture
 * daemon instead of an installed `lop`.
 *
 * Three substitutions, each of which keeps a real thing out of the run:
 * `./config` and `./logger` for the reasons the file's header gives, and
 * `./owned-serve-launch` because the alternative is spawning the operator's own
 * installed build onto a port of this test's choosing. The substitution replaces
 * the LAUNCH PLAN only: everything downstream of it - the real `spawn`, the real
 * readiness poll, `captureServe`, `registerOwnedDaemon`, the armed probe loop -
 * is the shipping code, which is what makes the owned-child handle in these cases
 * mean what it means in the app.
 */
const ownedBundle = await build({
	stdin: {
		contents:
			'export { BackendServiceManager } from "./src/main/backend/backend-service.ts";',
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	plugins: [
		{
			name: "owned-daemon-fixtures",
			setup(builder) {
				builder.onResolve({ filter: RE_ELECTRON }, () => ({
					path: "electron",
					namespace: "owned-fixture",
				}));
				for (const [filter, name] of [
					[RE_LOGGER, "logger-fixture"],
					[RE_CONFIG, "config-fixture"],
					[RE_OWNED_SERVE_LAUNCH, "owned-launch-fixture"],
				]) {
					builder.onResolve({ filter }, (args) =>
						args.importer.endsWith("main/backend/backend-service.ts")
							? { path: name, namespace: "owned-fixture" }
							: undefined,
					);
				}
				builder.onLoad(
					{
						filter: RE_OWNED_FIXTURE_SOURCES,
						namespace: "owned-fixture",
					},
					(args) => {
						const sources = {
							electron: `
								export const app = {
									getPath: (name) => name === "home" ? ${JSON.stringify(HOME)} : ${JSON.stringify(join(HOME, "userData"))},
									whenReady: async () => {},
									on: () => {},
									quit: () => {},
								};
								export const dialog = { showErrorBox: () => {}, showOpenDialog: async () => ({ canceled: true, filePaths: [] }) };
								export default { app, dialog };
							`,
							"logger-fixture": `
								export const LogFileType = { INSTALLER: "installer", BACKEND: "backend", UPDATE_SERVICE: "update", OAUTH: "oauth" };
								/*
								 * RECORD rather than discard, so a case can assert what MAIN SAID.
								 *
								 * The recovery path's own verdict used to be invisible: a failed attempt
								 * logged nothing at all, which is why an all-evening detach loop could not
								 * be diagnosed from the operator's log. A no-op logger makes that defect
								 * untestable, so the fixture keeps every BACKEND line it is handed and a
								 * case reads them back (2026-11-08).
								 */
								const record = (level) => (message) => {
									if (typeof message !== "string") return;
									(globalThis.__testBackendLog ??= []).push({ level, message });
								};
								export const logger = { info: record("info"), warn: record("warn"), error: record("error"), debug: record("debug"), verbose: record("verbose") };
							`,
							"config-fixture": `
								export const backendConfig = {
									get VITE_LOCAL_OPERATOR_API_URL() { return globalThis.__testConfiguredUrl; },
									VITE_DISABLE_BACKEND_MANAGER: "false",
								};
							`,
							/*
							 * The plan only. `interpreters` is ignored on purpose: the app's
							 * own-venv branch is what `checkLocalOperatorExists = false`
							 * selects, and this case is not about which interpreter a real
							 * install would name (`scripts/owned-serve-lifecycle.test.mjs`).
							 *
							 * The `CMUX_*` scrub is not decoration: an inherited
							 * `CMUX_WORKSPACE_ID` once let a headless test rename the
							 * operator's real cmux workspaces, and this spawn inherits this
							 * process's environment.
							 */
							"owned-launch-fixture": `
								export const consoleInterpreter = () => process.execPath;
								export const windowsInterpreterCandidates = async () => [];
								export const windowsPathInterpreterCandidates = async () => [];
								/*
								 * The launcher-usability verdict, stubbed for the same reason the plan
								 * above is: these cases are about the owned child, not about which
								 * global install a machine has, and no case in this bundle asks the
								 * question (checkLocalOperatorExists is stubbed wherever it would
								 * matter). The negative answer is the honest stub for a fixture home
								 * with no install in it.
								 */
								export const probeGlobalLauncher = async () => ({ usable: false, interpreter: null, reason: "this bundle stubs the launch plan" });
								export const ownedServeLaunch = async (interpreters, port, env) => {
									const childEnv = { ...env, FIXTURE_PORT: String(port), FIXTURE_CONFIG_ROOT: globalThis.__ownedFixtureRoot };
									for (const key of Object.keys(childEnv)) {
										if (key.startsWith("CMUX_")) Reflect.deleteProperty(childEnv, key);
									}
									return { command: process.execPath, args: [globalThis.__ownedFixtureScript], env: childEnv };
								};
							`,
						};
						return { contents: sources[args.path], loader: "js" };
					},
				);
			},
		},
	],
});

const { BackendServiceManager: OwnedBackendServiceManager } = await import(
	`data:text/javascript;base64,${Buffer.from(ownedBundle.outputFiles[0].text).toString("base64")}`
);

/*
 * The real loader starts a login shell to read the operator's rc files. Nothing
 * here needs that answer - the environment this child gets is stated by the case
 * that spawns it - and a test may not go looking through the operator's shell
 * configuration to find one.
 */
OwnedBackendServiceManager.prototype.loadShellEnvironment = async () => {};

/** An ephemeral port, released for the child that will bind it. */
async function freePort() {
	const probe = createNetServer();
	await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
	const { port } = probe.address();
	await new Promise((resolve) => probe.close(resolve));
	return port;
}

/**
 * A daemon this app SPAWNS, so `this.process` is a live ChildProcess handle for
 * the pid its record names - the fact the re-anchor rests on.
 *
 * Everything in the run is the shipping path except the launch plan: the spawn,
 * the readiness poll, the registration against the record the child published,
 * and the armed probe loop are all real.
 */
async function ownedDaemonScene({
	version = "0.61.1",
	instanceId = "instance-before-reload",
} = {}) {
	const root = mkdtempSync(join(tmpdir(), "daemon-observation-owned-"));
	// One root for both halves: the record the child publishes is the record the
	// manager reads, and no other case's record is a candidate.
	process.env.LOCAL_OPERATOR_CONFIG_DIR = root;
	globalThis.__ownedFixtureRoot = root;
	globalThis.__ownedFixtureScript = join(root, "owned-daemon-fixture.mjs");
	writeFileSync(globalThis.__ownedFixtureScript, OWNED_DAEMON_FIXTURE);
	/*
	 * The selected backend reports 0.136.30 - the first release whose serve
	 * record publishes `handoff_from_pid`. Without a readable version the spawn
	 * gate is fail-closed and the desktop-owned path never opts into the
	 * PID-changing handoff at all (`supportsReadySuccessorHandoff`).
	 */
	const venvRoot =
		process.platform === "darwin"
			? join(
					HOME,
					"Library",
					"Application Support",
					"Local Operator",
					"managed-python",
					"dev",
					"no-environment-selected",
				)
			: process.platform === "win32"
				? join(HOME, "userData", "local-operator-venv-dev")
				: join(HOME, ".config", "local-operator", "local-operator-venv-dev");
	for (const sitePackages of [
		join(venvRoot, "lib", "python3.14", "site-packages"),
		join(venvRoot, "Lib", "site-packages"),
	])
		mkdirSync(join(sitePackages, "local_operator-0.136.30.dist-info"), {
			recursive: true,
		});

	const address = `http://127.0.0.1:${await freePort()}`;
	globalThis.__testConfiguredUrl = address;

	const { intervals, value: manager } = await withRecordedProbeLoop(
		async () => {
			const started = new OwnedBackendServiceManager();
			managers.add(started);
			started.shellEnv = {
				...process.env,
				LOCAL_OPERATOR_CONFIG_DIR: root,
				FIXTURE_CONFIG_ROOT: root,
				FIXTURE_VERSION: version,
				FIXTURE_INSTANCE: instanceId,
			};
			/*
			 * The install DECISION is not the subject and must not name the operator's
			 * real `lop` install. `false` selects the app's own-venv branch, and the
			 * substituted launch plan ignores the interpreter that branch names - so
			 * this rig never reads, spawns or writes anything of the operator's.
			 */
			started.checkLocalOperatorExists = async () => false;
			assert.equal(
				await started.start({ quiet: true }),
				true,
				"the rig has to end up OWNING a daemon: every case below is about the process this app spawned",
			);
			return started;
		},
	);

	return {
		root,
		address,
		manager,
		intervals,
		async state() {
			const response = await fetch(`${address}/fixture/state`);
			return response.json();
		},
		/** Reload in place. Returns the identity the same process mints for it. */
		async reloadInPlace() {
			const response = await fetch(`${address}/fixture/reload`);
			const body = await response.json();
			return body.instanceId;
		},
		/**
		 * Hand the listener to a ready successor on the same port and exit 0.
		 * `signed` publishes `handoff_from_pid` on the successor's record; unsigned
		 * is an old daemon's record that cannot prove who it descends from.
		 */
		async handoff(signed = true, options = {}) {
			const query = new URLSearchParams();
			if (options.successorDelay)
				query.set("successor-delay", String(options.successorDelay));
			if (options.drain) query.set("drain", String(options.drain));
			if (options.instance) query.set("instance", String(options.instance));
			const suffix = query.toString() ? `?${query}` : "";
			const response = await fetch(
				`${address}/fixture/handoff${signed ? "" : "-unsigned"}${suffix}`,
			);
			return response.json();
		},
		/** Make the live fixture answer /health under a different pid. */
		async answerWithWrongPid() {
			const response = await fetch(`${address}/fixture/wrong-pid`);
			return response.json();
		},
		/** Restore /health pid answer to the live fixture's real pid. */
		async restoreRealPid() {
			const response = await fetch(`${address}/fixture/restore-pid`);
			return response.json();
		},
		/**
		 * Make the SAME live process answer `/health` without an identity, which the
		 * app reads as `not-a-daemon`. Deliberately not a reload: this is the residue
		 * that must keep contradicting.
		 */
		async answerAsNonDaemon() {
			const response = await fetch(`${address}/fixture/not-a-daemon`);
			return response.json();
		},
		/** Make the live process trap SIGTERM, close HTTP (killing /health), and stay alive until SIGKILL. */
		async trapSigtermCloseHttp() {
			const response = await fetch(
				`${address}/fixture/trap-sigterm-close-http`,
			);
			return response.json();
		},
		/** Make the live process wait for open SSE sockets to close before exiting on SIGTERM. */
		async drainSseOnSigterm() {
			const response = await fetch(`${address}/fixture/drain-sse-on-sigterm`);
			return response.json();
		},
		readEventLog() {
			const logPath = join(root, "fixture-events.log");
			if (!existsSync(logPath)) return [];
			return readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean);
		},
		async dispose() {
			await manager.stop(false).catch(() => {});
			rmSync(root, { recursive: true, force: true });
		},
	};
}

/**
 * Run ONE armed tick, the way the app's own 10 s interval does.
 *
 * The recorded callback IS the function a real tick runs, so calling it here is
 * the tick the app would have run, ten seconds early and deterministically. The
 * settle is measured rather than guessed: the child's own health-request count
 * first (the probe reached the daemon), then the state machine's `updatedAt`,
 * which every `observe()` writes (the verdict was folded).
 *
 * @returns whether a probe was made at all. A tick can make none - the app
 * spends it PACED, returning from `recoverFromDetachment()` while the reattach
 * backoff holds - and that is the app's own behaviour rather than a rig failure,
 * so it is reported and left to the case's own assertions to judge. A rig that
 * threw here instead would report "the tick never reached the daemon" for a
 * connection that is broken in the way the case exists to describe.
 */
async function tickArmedProbe(scene) {
	const counterBefore = (await scene.state()).healthCount;
	const loop = scene.intervals.find((entry) => entry.ms === PROBE_INTERVAL_MS);
	assert.ok(loop, "startOwned() must have armed the probe loop");
	/*
	 * The tick's own promise, not a poll: by the time it resolves the probe has
	 * been answered and its answer folded, so the daemon's count below is READ
	 * rather than watched. A tick that made no probe is still reported as such -
	 * a connection broken in the way a case exists to describe must not be
	 * reported as a rig fault.
	 */
	await driveTick(loop);
	return (await scene.state()).healthCount > counterBefore;
}

test("a reload in place of the daemon this app spawned keeps the app attached and paired (2026-09-20)", async () => {
	const scene = await ownedDaemonScene();
	try {
		const { manager } = scene;
		const pushes = [];
		manager.onStatusChange((snapshot) => pushes.push(snapshot));

		const before = manager.getStatusSnapshot();
		assert.equal(
			before.state,
			"attached",
			"the rig must start from a live, owned attachment",
		);
		assert.equal(before.owned, true);
		assert.equal(before.pid, manager.getOwnedPid());
		assert.equal(before.pairing.available, true);
		assert.equal(
			(await scene.state()).pid,
			manager.getOwnedPid(),
			"and the process the record names is the one this app spawned",
		);

		const reloadedInstanceId = await scene.reloadInPlace();
		assert.notEqual(
			reloadedInstanceId,
			before.instanceId,
			"the reload must be visible as a new instance id, or this case tests nothing",
		);
		assert.equal(
			(await scene.state()).pid,
			manager.getOwnedPid(),
			"and it is the SAME process that answers after it: that is what makes a reload a reload",
		);

		const sequence = [];
		for (let tick = 1; tick <= 5; tick++) {
			const probed = await tickArmedProbe(scene);
			const snapshot = manager.getStatusSnapshot();
			sequence.push({
				tick,
				state: snapshot.state,
				pairing: snapshot.pairing.available
					? "paired"
					: `cause: ${snapshot.pairing.cause}`,
				instanceId: snapshot.instanceId,
				probed,
			});
		}

		const after = manager.getStatusSnapshot();
		assert.equal(
			after.state,
			"attached",
			`the app is still talking to the process it started, so it must stay attached. Observed: ${JSON.stringify(sequence)}`,
		);
		assert.equal(
			after.pairing.available,
			true,
			`a reload is not a replacement: the same process still holds this app's credential. Observed: ${JSON.stringify(sequence)}`,
		);
		assert.equal(
			after.instanceId,
			reloadedInstanceId,
			`and the app must adopt the identity the reload minted, or every later probe contradicts it again. Observed: ${JSON.stringify(sequence)}`,
		);
		assert.equal(after.pid, manager.getOwnedPid());
		assert.equal(after.owned, true);
		assert.equal(
			pushes.filter((snapshot) => snapshot.pairing.cause === "successor")
				.length,
			0,
			`no successor pairing may reach the renderer: that state is the band the operator photographed. Observed: ${JSON.stringify(pushes.map((snapshot) => [snapshot.state, snapshot.pairing.cause]))}`,
		);
		assert.equal(
			pushes.filter(
				(snapshot) =>
					snapshot.state === "detached" || snapshot.state === "degraded",
			).length,
			0,
			"and the connection never even left `attached`, because nothing was ever lost",
		);
	} finally {
		await scene.dispose();
	}
});

test("the live evening, reproduced: an admitted read between probes is why the app's log held no detach line (2026-09-20)", async () => {
	/*
	 * The app did not sit still while it was telling the operator its server had
	 * been replaced: it was listing sessions and streaming a transcript, and it
	 * logged NO "Backend detached:" line all afternoon.
	 *
	 * This case is that sequence, and it settles the question the log could not.
	 * The suspects were the transport-evidence gate and `observeUnanswered` - and
	 * neither is it. The probe ANSWERED every time (an identity-mismatch is an
	 * answer, so no unanswered miss was ever counted), and the gate never got a
	 * chance to matter, because the count is cleared by something stronger: the
	 * app's OWN request, admitted by the same plane, runs
	 * `recordTransportSuccess()` -> which a `degraded` machine answers by zeroing
	 * the failure count and returning to `attached`
	 * (`daemon-health-state.test.mjs`, "an ADMITTED request still clears the count,
	 * which is what a pairing is"). So the three CONSECUTIVE contradictions that
	 * `DEGRADED_AFTER_FAILURES` requires were never reached: the state oscillated
	 * between one contradiction and a cleared count, `checkBackendHealth` never
	 * saw `detached`, and `recoverFromDetachment` - the only path that could have
	 * repaired the pairing - was never entered at all. The band stayed up and its
	 * Retry had nothing to trigger, which is exactly what the operator saw.
	 *
	 * Before the fix, the failure message on this case carries that sequence: the
	 * state walks `degraded` -> `attached` -> `degraded` and the pairing reads
	 * `successor` from the first tick on.
	 */
	const scene = await ownedDaemonScene();
	try {
		const { manager } = scene;
		const pushes = [];
		manager.onStatusChange((snapshot) => pushes.push(snapshot));
		await scene.reloadInPlace();

		const sequence = [];
		for (let tick = 1; tick <= 4; tick++) {
			const probed = await tickArmedProbe(scene);
			/*
			 * The renderer's own traffic between probes. It is admitted because the
			 * token is the same process's - the load-bearing fact of this whole
			 * change - and the fixture refuses anything else with a 401.
			 */
			const read = await manager.requestDesktop({
				op: "sessions.list",
				limit: 1,
			});
			assert.equal(
				read.status,
				200,
				"the daemon this app spawned still admits this app's credential across a reload, which is why the band was false as well as stuck",
			);
			const snapshot = manager.getStatusSnapshot();
			sequence.push({
				tick,
				state: snapshot.state,
				failures: snapshot.failures,
				pairing: snapshot.pairing.available
					? "paired"
					: `cause: ${snapshot.pairing.cause}`,
				probed,
			});
		}

		const after = manager.getStatusSnapshot();
		assert.equal(
			after.state,
			"attached",
			`the live state was never detached, and with the fix it is never even degraded. Observed: ${JSON.stringify(sequence)}`,
		);
		assert.equal(after.failures, 0);
		assert.equal(
			after.pairing.available,
			true,
			`the pairing the renderer reads must stay the true one. Observed: ${JSON.stringify(sequence)}`,
		);
		assert.equal(
			pushes.filter((snapshot) => snapshot.state === "detached").length,
			0,
			"no detach, so no `Backend detached:` line: this is the reproduced explanation for the empty log the report could not account for",
		);
		assert.equal(
			pushes.filter((snapshot) => snapshot.pairing.cause === "successor")
				.length,
			0,
		);
	} finally {
		await scene.dispose();
	}
});

test("the banner's Retry clears a stuck successor pairing on an owned child (2026-09-20)", async () => {
	const scene = await ownedDaemonScene();
	try {
		const { manager } = scene;
		const reloadedInstanceId = await scene.reloadInPlace();

		/*
		 * The state the operator's app was found in, built from the machine's OWN
		 * vocabulary rather than from a hand-written snapshot: the answered
		 * contradiction published the successor pairing (`probeAttachedDaemon`), and
		 * the three contradictions a machine with no admitted traffic between probes
		 * reaches detached it. The pairing is seeded here because a fix that no
		 * longer produces it cannot produce it for a test either; everything the
		 * repair then does is the fixing code's own.
		 */
		manager.daemonState.setPairing({
			available: false,
			cause: "successor",
		});
		for (let i = 0; i < DEGRADED_AFTER_FAILURES; i++) {
			manager.daemonState.observe({
				kind: "contradicted",
				detail: `Another process is answering at ${scene.address}`,
			});
		}
		const stuck = manager.getStatusSnapshot();
		assert.equal(
			stuck.state,
			"detached",
			"the rig must start from the reported state",
		);
		assert.equal(stuck.pairing.cause, "successor");

		const pushes = [];
		manager.onStatusChange((snapshot) => pushes.push(snapshot));
		// The renderer's verb, exactly: this is what the band's Retry runs.
		const healed = await manager.reconnectNow();

		assert.equal(
			healed.state,
			"attached",
			"the Retry has to clear the state it was offered for",
		);
		assert.equal(
			healed.pairing.available,
			true,
			"and the pairing with it: the same process is still the one holding this app's credential",
		);
		assert.equal(
			healed.instanceId,
			reloadedInstanceId,
			"the app adopts the identity the reload minted",
		);
		assert.equal(healed.pid, manager.getOwnedPid());
		assert.ok(
			pushes.some(
				(snapshot) =>
					snapshot.state === "attached" && snapshot.pairing.available,
			),
			"and the renderer is TOLD, rather than the repair living only in main",
		);
	} finally {
		await scene.dispose();
	}
});

test("the residue: an owned child that answers as a non-daemon still reaches the guard, and the Retry cannot clear it (2026-09-20)", async () => {
	const scene = await ownedDaemonScene();
	try {
		const { manager } = scene;
		const ownedPid = manager.getOwnedPid();
		const before = manager.getStatusSnapshot();

		await scene.answerAsNonDaemon();
		const probed = await tickArmedProbe(scene);

		/*
		 * THE RESIDUE, PINNED RATHER THAN ONLY DESCRIBED. The re-anchor covers the
		 * shape where the SAME process answers under a new `instance_id`. A live owned
		 * child that answers without an identity (`not-a-daemon`), or one that names a
		 * different pid, still contradicts, still reaches the contradiction arm in
		 * `recoverFromDetachment()`, and still returns at that method's live owned-child
		 * guard - because `discoverAndAttach()` below it can answer `false` and fall
		 * through to `start({ quiet: true })`, spawning a second daemon over a child
		 * that is demonstrably still serving. So the band's Retry is inert for this
		 * shape too and only an app restart clears it. That limit is deliberate and is
		 * asserted here so a later reader finds it as a case rather than as a claim.
		 */
		const contradicted = manager.getStatusSnapshot();
		assert.equal(
			probed,
			true,
			"the probe has to answer and reach the state machine, or this case tests nothing",
		);
		assert.equal(
			contradicted.pairing.available,
			false,
			"a live child answering as a non-daemon is a contradiction, so the band is up",
		);
		assert.equal(contradicted.pairing.cause, "successor");

		const healthBefore = (await scene.state()).healthCount;
		const pushes = [];
		manager.onStatusChange((snapshot) => pushes.push(snapshot));
		// The renderer's verb, exactly: this is what the band's Retry runs.
		const after = await manager.reconnectNow();

		assert.equal(
			after.pairing.available,
			false,
			"the Retry cannot clear this shape: nothing is adopted, so the band stays",
		);
		assert.equal(after.pairing.cause, "successor");
		assert.equal(
			after.instanceId,
			before.instanceId,
			"and it stays on the identity it had, rather than adopting an answer that is not one",
		);
		assert.equal(
			manager.getOwnedPid(),
			ownedPid,
			"the point of the guard: no second daemon is spawned over the live child",
		);
		assert.equal(
			(await scene.state()).pid,
			ownedPid,
			"and the child this app spawned is still the process serving",
		);
		assert.ok(
			(await scene.state()).healthCount > healthBefore,
			"the Retry did probe the live child rather than returning without looking",
		);
		assert.equal(
			pushes.filter((snapshot) => snapshot.pairing.available).length,
			0,
			"nothing in the sequence claims a pairing, so the band is the honest rendering",
		);
	} finally {
		await scene.dispose();
	}
});

test("an owned clean exit with a proven handoff_from_pid successor re-anchors without detaching (local-operator #6250)", async () => {
	const scene = await ownedDaemonScene();
	const { manager } = scene;
	let successorPid = null;
	try {
		const pushes = [];
		manager.onStatusChange((snapshot) => pushes.push(snapshot));
		const before = manager.getStatusSnapshot();
		assert.equal(before.state, "attached");
		assert.equal(before.owned, true);
		const predecessorPid = manager.getOwnedPid();
		assert.equal(before.pid, predecessorPid);

		const handed = await scene.handoff(true);
		successorPid = handed.successorPid;
		assert.notEqual(successorPid, predecessorPid);

		await waitFor(
			() => manager.getOwnedPid() === successorPid,
			"the owned generation to re-anchor onto the successor pid",
		);
		const after = manager.getStatusSnapshot();
		assert.equal(after.state, "attached");
		assert.equal(
			after.owned,
			true,
			"the successor continues the owned generation",
		);
		assert.equal(after.pid, successorPid);
		assert.equal(after.instanceId, "instance-after-handoff");
		assert.equal(manager.holdsServingGeneration(), true);
		assert.equal(manager.servingInstall().owned.owned, true);

		await tickArmedProbe(scene);
		const ticked = manager.getStatusSnapshot();
		assert.equal(ticked.state, "attached");
		assert.equal(ticked.pid, successorPid);
		assert.equal(ticked.owned, true);
		assert.equal(ticked.pairing.available, true);
		assert.equal(
			pushes.filter((snapshot) => snapshot.pairing.cause === "successor")
				.length,
			0,
			"no successor pairing banner may be published for a proven handoff",
		);
		assert.equal(
			pushes.filter(
				(snapshot) =>
					snapshot.state === "detached" || snapshot.state === "degraded",
			).length,
			0,
			"the connection never left attached across the handoff",
		);
	} finally {
		await scene.dispose();
		if (successorPid) {
			try {
				process.kill(successorPid, "SIGKILL");
			} catch {}
		}
	}
});

test("an owned clean exit whose successor record does not name it falls through to today's retirement (fail-closed)", async () => {
	const scene = await ownedDaemonScene();
	const { manager } = scene;
	let successorPid = null;
	try {
		const handed = await scene.handoff(false);
		successorPid = handed.successorPid;
		/*
		 * The re-anchor probe is bounded (2 s) and then falls through to the
		 * pre-existing retirement: ownership is dropped even though a daemon now
		 * answers on the address, because its record cannot prove it descends
		 * from the child this app spawned.
		 */
		await waitFor(
			() => !manager.holdsServingGeneration() && manager.getOwnedPid() === null,
			"the unsigned handoff to be refused and the owned generation retired",
		);
		assert.equal(manager.servingInstall().owned.owned, false);
		assert.equal(manager.getOwnedPid(), null);
		// The successor is alive and serving the same address: no proof, no re-anchor.
		const answer = await fetch(`${scene.address}/health`);
		assert.equal(answer.status, 200);
		const payload = await answer.json();
		assert.equal(payload.result.pid, successorPid);
	} finally {
		await scene.dispose();
		if (successorPid) {
			try {
				process.kill(successorPid, "SIGKILL");
			} catch {}
		}
	}
});

test("stopping an owned successor refuses when /health no longer proves the re-anchored identity", async () => {
	const scene = await ownedDaemonScene();
	const { manager } = scene;
	let successorPid = null;
	try {
		const handed = await scene.handoff(true);
		successorPid = handed.successorPid;
		await waitFor(
			() => manager.getOwnedPid() === successorPid,
			"the owned generation to re-anchor onto the successor pid",
		);
		// /health now answers under a DIFFERENT pid: it is no longer the process
		// this app re-anchored onto (unlike an in-place reload, same pid + new id).
		await scene.answerWithWrongPid();
		await assert.rejects(
			() => manager.stop(true),
			RE_REFUSING_SUCCESSOR_SIGNAL,
			"a pid that no longer answers as the re-anchored successor must not be signalled",
		);
		assert.equal(
			manager.holdsServingGeneration(),
			true,
			"fail-closed: the generation is retained when its identity cannot be re-proved",
		);
		assert.equal(
			processAlive(successorPid),
			true,
			"the successor process was not killed",
		);
	} finally {
		await scene.dispose();
		if (successorPid) {
			try {
				process.kill(successorPid, "SIGKILL");
			} catch {}
		}
	}
});

test("a successor that reloads in place stays stoppable: stop(true) resolves and its pid dies (MAJOR-1)", async () => {
	const scene = await ownedDaemonScene();
	const { manager } = scene;
	let successorPid = null;
	try {
		const handed = await scene.handoff(true);
		successorPid = handed.successorPid;
		await waitFor(
			() => manager.getOwnedPid() === successorPid,
			"the owned generation to re-anchor onto the successor pid",
		);
		const newInstance = await scene.reloadInPlace();
		assert.notEqual(newInstance, "instance-after-handoff");
		// Same pid, new instance id: an in-place reload of the process this app
		// re-anchored onto. stop(true) must adopt the minted id and end it.
		await manager.stop(true);
		await waitFor(
			() => !processAlive(successorPid),
			"the reloaded successor pid to be gone after stop(true)",
		);
		assert.equal(manager.holdsServingGeneration(), false);
	} finally {
		await scene.dispose();
		if (successorPid) {
			try {
				process.kill(successorPid, "SIGKILL");
			} catch {}
		}
	}
});

test("a probe re-anchor refreshes the owned successor identity for emergencyStopOwned (MAJOR-1)", async () => {
	const scene = await ownedDaemonScene();
	const { manager } = scene;
	let successorPid = null;
	try {
		const handed = await scene.handoff(true);
		successorPid = handed.successorPid;
		await waitFor(
			() => manager.getOwnedPid() === successorPid,
			"the owned generation to re-anchor onto the successor pid",
		);
		const newInstance = await scene.reloadInPlace();
		assert.notEqual(newInstance, "instance-after-handoff");
		// The probe tick re-anchors the in-place reload (same pid, new identity):
		// the owned generation must adopt that identity, or emergencyStopOwned's
		// record check (instance_id) would refuse the synchronous kill.
		await tickArmedProbe(scene);
		assert.equal(manager.getStatusSnapshot().instanceId, newInstance);
		assert.equal(manager.getStatusSnapshot().owned, true);
		manager.emergencyStopOwned();
		await waitFor(
			() => !processAlive(successorPid),
			"the reloaded successor pid to die from emergencyStopOwned",
		);
	} finally {
		await scene.dispose();
		if (successorPid) {
			try {
				process.kill(successorPid, "SIGKILL");
			} catch {}
		}
	}
});

test("a quit inside the re-anchor window adopts the proven successor so stop ends it, never orphans it (MAJOR-2a)", async () => {
	const scene = await ownedDaemonScene();
	const { manager } = scene;
	let successorPid = null;
	try {
		// The successor boots late, so the bounded re-anchor is still in flight
		// when the quit lands.
		const handed = await scene.handoff(true, { successorDelay: 400 });
		successorPid = handed.successorPid;
		await waitFor(
			() => manager.reanchorAttempt !== null,
			"the bounded re-anchor to be in flight",
		);
		await manager.stop(false);
		await waitFor(
			() => !processAlive(successorPid),
			"the proven successor to be stopped by the quit",
		);
		assert.equal(manager.holdsServingGeneration(), false);
		assert.equal(manager.isOwnedCleanupComplete(), true);
	} finally {
		await scene.dispose();
		if (successorPid) {
			try {
				process.kill(successorPid, "SIGKILL");
			} catch {}
		}
	}
});

test("a requested stop landing while the predecessor drains after handoff still ends the successor (MAJOR-2b)", async () => {
	const scene = await ownedDaemonScene();
	const { manager } = scene;
	let successorPid = null;
	try {
		// The predecessor ignores SIGTERM and exits 0 after its drain, as a
		// ready-successor incumbent does after ACK; stop(true) lands inside it.
		const handed = await scene.handoff(true, { drain: 400 });
		successorPid = handed.successorPid;
		await manager.stop(true);
		await waitFor(
			() => !processAlive(successorPid),
			"the successor to be stopped by the requested stop",
		);
		assert.equal(manager.holdsServingGeneration(), false);
	} finally {
		await scene.dispose();
		if (successorPid) {
			try {
				process.kill(successorPid, "SIGKILL");
			} catch {}
		}
	}
});

test("the owned-successor proof rejects every record and /health mismatch (MINOR-4)", async () => {
	const scene = await ownedDaemonScene();
	const { manager } = scene;
	const recordPath = join(scene.root, "run", "serve", "crafted-successor.json");
	try {
		const live = await scene.state();
		const predecessorPid = 424242;
		const writeRecord = (overrides) =>
			writeFileSync(
				recordPath,
				JSON.stringify({
					pid: live.pid,
					host: "127.0.0.1",
					port: manager.getPort(),
					instance_id: live.instanceId,
					version: "0.136.30",
					source_ref: "",
					prefix: "/tmp/owned-fixture-prefix",
					install_kind: "uv-tool",
					desktop: true,
					claim_key: "",
					started_at: Date.now() / 1000,
					heartbeat_at: Date.now() / 1000,
					handoff_from_pid: predecessorPid,
					...overrides,
				}),
				{ mode: 0o600 },
			);
		// Positive control: the crafted record names the live fixture daemon.
		writeRecord({});
		const proved = await manager.proveHandedOffSuccessor(predecessorPid);
		assert.ok(
			proved,
			"the positive control must prove the live fixture daemon",
		);
		assert.equal(proved.pid, live.pid);
		assert.equal(proved.instanceId, live.instanceId);

		writeRecord({ port: manager.getPort() + 1 });
		assert.equal(
			await manager.proveHandedOffSuccessor(predecessorPid),
			null,
			"a record on another port is not this app's listener",
		);

		writeRecord({ desktop: false });
		assert.equal(
			await manager.proveHandedOffSuccessor(predecessorPid),
			null,
			"a record whose plane is not desktop-governed is not this app's daemon",
		);

		const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
		writeRecord({ pid: deadPid });
		assert.equal(
			await manager.proveHandedOffSuccessor(predecessorPid),
			null,
			"a dead pid is not a successor",
		);

		writeRecord({ instance_id: "instance-not-answering" });
		assert.equal(
			await manager.proveHandedOffSuccessor(predecessorPid),
			null,
			"/health must answer under the record's own instance id",
		);

		writeRecord({ pid: process.pid });
		assert.equal(
			await manager.proveHandedOffSuccessor(predecessorPid),
			null,
			"/health must answer with the record's pid",
		);
	} finally {
		rmSync(recordPath, { force: true });
		await scene.dispose();
	}
});

test("no discovery and no second spawn run over a live re-anchored successor", async () => {
	const scene = await ownedDaemonScene();
	const { manager } = scene;
	let successorPid = null;
	try {
		const handed = await scene.handoff(true);
		successorPid = handed.successorPid;
		await waitFor(
			() => manager.getOwnedPid() === successorPid,
			"the owned generation to re-anchor onto the successor pid",
		);
		// Make the successor answer /health without an identity, which is the shape
		// that pushes the connection through degraded/detached and into recovery.
		await scene.answerAsNonDaemon();
		const loop = scene.intervals.find(
			(entry) => entry.ms === PROBE_INTERVAL_MS,
		);
		assert.ok(loop, "startOwned() must have armed the probe loop");
		for (let tick = 0; tick < 6; tick++) await driveTick(loop);
		// Whatever the probe says, the owned generation is alive: no discovery and
		// no replacement may run over a successor this app owns.
		assert.equal(manager.holdsServingGeneration(), true);
		assert.equal(manager.holdsOwnedGeneration(), true);
		assert.equal(manager.getOwnedPid(), successorPid);
		assert.equal(manager.servingInstall().owned.owned, true);
		assert.equal(
			(await scene.state()).pid,
			successorPid,
			"no replacement process may be spawned over the live successor",
		);
	} finally {
		await scene.dispose();
		if (successorPid) {
			try {
				process.kill(successorPid, "SIGKILL");
			} catch {}
		}
	}
});

test("A3: an ADOPTED daemon that reloads in place recovers without a restart, by re-discovery", async () => {
	/*
	 * A guard on the reasoning rather than a requirement of the fix: the claim is
	 * that the adopted shape ALREADY recovers, so the re-anchor correctly stays
	 * owned-only and the pid-recycling hole that an adopted daemon could open in
	 * the weaker rule is never opened at all.
	 *
	 * Both halves of the claim are driven here, because "the reload republishes a
	 * record the app can open" is two different facts:
	 *
	 *   - the plane stays env-governed (`claim_key: ""`, `desktop: true`) and this
	 *     app holds the credential an earlier run persisted, so the re-discovery
	 *     pass opens it with that token;
	 *   - the reload loses the in-memory claim latch and republishes a NEW key, so
	 *     the app re-claims the plane with it.
	 */
	const token = "a".repeat(64);
	const reMintedKey = "b".repeat(64);
	const tokenFile = join(HOME, "userData", "desktop-token");

	for (const [label, { claimKey, acceptedBearer }] of [
		["the plane stays env-governed", { claimKey: "", acceptedBearer: token }],
		[
			"the reload republishes a claim key",
			{ claimKey: reMintedKey, acceptedBearer: reMintedKey },
		],
	]) {
		const scene = await daemonScene({
			instanceId: "instance-adopted-before-reload",
			claimKey: "",
			acceptedBearer: token,
		});
		globalThis.__testConfiguredUrl = scene.address;
		mkdirSync(join(HOME, "userData"), { recursive: true });
		writeFileSync(tokenFile, token, { mode: 0o600 });
		const { manager, intervals } = await adoptAtStartup(scene);
		try {
			assert.equal(
				manager.getStatusSnapshot().state,
				"attached",
				`the rig must start adopted and attached (${label})`,
			);
			assert.equal(manager.getStatusSnapshot().owned, false);

			const reloadedInstanceId = "instance-adopted-after-reload";
			await scene.reloadInPlace({
				instanceId: reloadedInstanceId,
				claimKey,
				acceptedBearer,
			});

			/*
			 * No admitted read between these probes: this is the ordinary adopted
			 * shape, where three answered contradictions are what a machine with no
			 * traffic of its own reaches.
			 */
			for (let i = 0; i < DEGRADED_AFTER_FAILURES; i++) {
				const loop = intervals.find((entry) => entry.ms === PROBE_INTERVAL_MS);
				assert.ok(loop, "adoption must have armed the probe loop");
				const seenBefore = scene.seen.length;
				await driveTick(loop);
				assert.ok(
					scene.seen.length > seenBefore,
					"the tick's probe must reach the daemon",
				);
			}

			const healed = await waitFor(() => {
				const snapshot = manager.getStatusSnapshot();
				return snapshot.state === "attached" &&
					snapshot.instanceId === reloadedInstanceId
					? snapshot
					: null;
			}, `the adopted daemon's reload to be re-attached (${label})`);

			assert.equal(healed.pairing.available, true, label);
			assert.equal(
				manager.getOwnedPid(),
				null,
				`nothing may be spawned over a daemon this app does not own (${label})`,
			);
			assert.equal(healed.pid, scene.pid, label);
		} finally {
			rmSync(tokenFile, { force: true });
			await manager.stop(false).catch(() => {});
			await scene.dispose();
		}
	}
});

test("the operator's report: an ADOPTED daemon that reloads in place never re-discovers while admitted traffic keeps clearing the count (2026-09-21)", async () => {
	/*
	 * THE LIVE EVENING OF 2026-09-21, in the shape the operator's own
	 * `backend-service.log` records: this app ADOPTED a daemon it did NOT spawn
	 * (pid 1276, owned:false), that daemon reloaded IN PLACE (`lop-update`,
	 * `os.execve` - same pid, same port, new instance_id, republished record), and
	 * every gate route kept admitting this app's credential.
	 *
	 * The band "The Local Operator server was replaced while this app was running.
	 * Pairing with the new one." sat from ~20:08 to 21:20:31, and the log holds NO
	 * "Backend detached:" line in that window - which is the whole clue. The
	 * probe answers `identity-mismatch` (an ANSWER, not a miss), so exactly ONE
	 * `contradicted` observation is folded per tick; but this app is also reading
	 * from the same daemon (the renderer's presence beat and session reads), and
	 * each ADMITTED answer runs `recordTransportSuccess()`, which clears the
	 * failure count and revives `degraded` -> `attached`. The three CONSECUTIVE
	 * contradictions `DEGRADED_AFTER_FAILURES` requires are therefore never
	 * reached, `checkBackendHealth` never sees `detached`, and
	 * `recoverFromDetachment` - the only path that re-discovers and re-pairs - is
	 * never entered. The pairing cause stays `successor` for as long as the app is
	 * left open.
	 *
	 * A3 (above) drives the same reload WITHOUT the interleaved admitted traffic,
	 * which is exactly why A3 passes today: its three contradictions accumulate
	 * and detach. This case is the operator's shape, and it is the one that was
	 * broken.
	 */
	const token = "d".repeat(64);
	const tokenFile = join(HOME, "userData", "desktop-token");
	mkdirSync(join(HOME, "userData"), { recursive: true });
	writeFileSync(tokenFile, token, { mode: 0o600 });

	const scene = await daemonScene({
		instanceId: "instance-adopted-before",
		claimKey: "",
		acceptedBearer: token,
	});
	globalThis.__testConfiguredUrl = scene.address;
	const { manager, intervals } = await adoptAtStartup(scene);
	try {
		const adopted = manager.getStatusSnapshot();
		assert.equal(
			adopted.state,
			"attached",
			"the rig must start adopted and attached",
		);
		assert.equal(
			adopted.owned,
			false,
			"adopted, not spawned: this is the operator's shape",
		);

		const reloadedInstanceId = "instance-adopted-after";
		await scene.reloadInPlace({
			instanceId: reloadedInstanceId,
			claimKey: "",
			acceptedBearer: token,
		});

		const loop = intervals.find((entry) => entry.ms === PROBE_INTERVAL_MS);
		assert.ok(loop, "adoption must have armed the probe loop");

		const sequence = [];
		for (let tick = 1; tick <= 5; tick++) {
			const seenBefore = scene.seen.length;
			await driveTick(loop);
			assert.ok(
				scene.seen.length > seenBefore,
				"the tick's probe must reach the daemon",
			);
			/*
			 * The renderer's own traffic between probes - the presence beat and a
			 * session read - which the SAME plane admits (the reload preserved this
			 * app's credential). This is the load-bearing detail of the report: it
			 * is what clears the contradiction count and keeps the app `attached`.
			 */
			const read = await manager.requestDesktop({
				op: "sessions.list",
				limit: 1,
			});
			assert.equal(
				read.status,
				200,
				"the reloaded daemon still admits this app's credential: the pairing is real even though main reports it broken",
			);
			const snapshot = manager.getStatusSnapshot();
			sequence.push({
				tick,
				state: snapshot.state,
				failures: snapshot.failures,
				pairing: snapshot.pairing.available
					? "paired"
					: `cause: ${snapshot.pairing.cause}`,
				instanceId: snapshot.instanceId,
			});
		}

		const settled = manager.getStatusSnapshot();
		assert.equal(
			settled.state,
			"attached",
			`admitted traffic keeps reviving the connection, so it never detaches. Observed: ${JSON.stringify(sequence)}`,
		);
		assert.equal(
			settled.instanceId,
			reloadedInstanceId,
			`left alone, the app must re-discover the reloaded daemon and adopt its new identity without a restart. Observed: ${JSON.stringify(sequence)}`,
		);
		assert.equal(
			settled.pairing.available,
			true,
			`and the pairing it reports must be the true one. Observed: ${JSON.stringify(sequence)}`,
		);
		assert.equal(
			manager.getOwnedPid(),
			null,
			"nothing may be spawned over a daemon this app does not own",
		);

		/* The Retry half, which pins the delta: the operator's manual press DOES
		 * clear it, by running `recoverFromDetachment()` directly. */
		const healed = await manager.reconnectNow();
		assert.equal(healed.state, "attached");
		assert.equal(healed.pairing.available, true);
		assert.equal(healed.instanceId, reloadedInstanceId);
	} finally {
		rmSync(tokenFile, { force: true });
		await manager.stop(false).catch(() => {});
		await scene.dispose();
	}
});

/*
 * THE OPERATOR'S REPORT OF 2026-11-08, in two cases.
 *
 * The banner was `ui.chat.status.unreachable` - "Can't reach the Local Operator
 * server." - with main's detail `http://127.0.0.1:1111 did not answer (The
 * operation was aborted due to timeout)`, painted repeatedly over a daemon that
 * answered every other request with 200 and that the operator was CHATTING
 * through. The two facts below are the two halves of how that happened, and each
 * is asserted here against the real manager over real loopback HTTP.
 *
 * The numbers both cases turn on are measured, not chosen: `/health` costs the
 * daemon (python, v0.101.30, up 4h48m) ~1.3 ms of its own time to serve, and yet
 * this app's per-tick sample of it reached a 3982 ms MAX over that evening while the
 * host was swapping 12.3 GB of 13.3 GB at load 132. The daemon's timestamped access
 * log (8,765 access lines, 19 detach events) contains no `/health` completion inside
 * any pre-detach window - it served nothing for 25-1021 s before each detach - so
 * the app was right that no answer arrived, and wrong only in treating ONE 2 s
 * sample as the whole answer. A budget of 2000 ms with ONE
 * sample per observation therefore folds a stall as silence - and, once the
 * connection is detached, the same single sample is what every five-minute
 * recovery attempt spends.
 */

test("a stall past ONE probe budget does not leave the connection degraded, because a tick samples more than once (2026-11-08)", async () => {
	const scene = await daemonScene({ instanceId: "instance-stalled-health" });
	globalThis.__testConfiguredUrl = scene.address;
	const { manager, intervals } = await adoptAtStartup(scene);
	try {
		const loop = intervals.find((entry) => entry.ms === PROBE_INTERVAL_MS);
		assert.ok(loop, "adoption must have armed the probe loop");
		assert.equal(
			manager.getStatusSnapshot().state,
			"attached",
			"the rig must start attached",
		);

		/*
		 * The daemon's event loop blocks for 4 s: longer than ONE 2 s probe budget
		 * and shorter than the window one observation is allowed to span. Nothing
		 * about the daemon is wrong - it answers, late - which is the whole point:
		 * the app's only fault here is asking once.
		 */
		const healthBefore = scene.seen.filter((r) => r.path === "/health").length;
		scene.stallHealth(4_000);
		await driveTick(loop);

		const samples = scene.seen.filter((r) => r.path === "/health").length;
		const snapshot = manager.getStatusSnapshot();
		assert.ok(
			samples - healthBefore >= 2,
			`one folded observation must sample the daemon more than once, so a single stalled sample is corroborated rather than believed. Samples inside the tick: ${samples - healthBefore}`,
		);
		assert.equal(
			snapshot.state,
			"attached",
			`a stall the daemon survives must not move the connection: the app was still reading from it. Observed state ${snapshot.state}, detail "${snapshot.detail}"`,
		);
		assert.equal(
			snapshot.unanswered,
			0,
			`and no miss may be counted for it. unanswered=${snapshot.unanswered}`,
		);
	} finally {
		await manager.stop(false).catch(() => {});
		await scene.dispose();
	}
});

test("a daemon that answers this app's own request clears a detached connection itself, with no Retry (2026-11-08)", async () => {
	const scene = await daemonScene({ instanceId: "instance-detached-heals" });
	globalThis.__testConfiguredUrl = scene.address;
	const { manager, intervals } = await adoptAtStartup(scene);
	try {
		const loop = intervals.find((entry) => entry.ms === PROBE_INTERVAL_MS);
		assert.ok(loop, "adoption must have armed the probe loop");

		/*
		 * The daemon stops accepting connections while its PROCESS stays alive, so
		 * the app detaches on the evidence it is entitled to act on: three refused
		 * sockets, the fast path (`DEGRADED_AFTER_FAILURES`), not nine timeouts.
		 * Nothing here is a fabrication - this is the state the operator's log
		 * recorded six times in one evening.
		 */
		await scene.fallSilent();
		/*
		 * A REFUSED SOCKET IS NOT RETRIED (change 1's other half, pinned here rather
		 * than assumed): the extra samples exist for a TRANSIENT failure - an expired
		 * budget, an unresolved name, a reset - and re-asking a refusal would turn the
		 * fast path that reports a gone daemon into a retry storm. The REQUEST COUNT is
		 * not the instrument for it here (the stub's own handler cannot count a request
		 * that never arrives, because the socket is already closed); the clock below is.
		 */
		/*
		 * The instrument is the CLOCK here, and only because the two answers are an
		 * order of magnitude apart: a refused socket costs one immediate failure
		 * (~1 ms, and the stub's own handler cannot count it - the socket is closed
		 * before any request reaches it), while ONE retried attempt would cost 2 s of
		 * budget. One second sits between them with 2x margin on each side.
		 */
		const silentStartedAt = Date.now();
		await driveTick(loop);
		const silentTickMs = Date.now() - silentStartedAt;
		assert.ok(
			silentTickMs < 1_000,
			`a refused socket must stay on the fast path, not be retried: the tick took ${silentTickMs}ms (a retried one cannot finish under 2000ms)`,
		);
		/*
		 * Ticks until the machine calls it: a closed socket mid-flight classifies as
		 * `other` rather than `refused` (`discovery.ts::classifyUnreachable`), and that
		 * one counts as a miss (`unanswered`) rather than as evidence, so the number of
		 * ticks is not exactly `DEGRADED_AFTER_FAILURES`. Bounded, so a rig that never
		 * detaches fails on the assertion instead of looping.
		 */
		for (
			let tick = 0;
			tick < UNANSWERED_BEFORE_DETACHED + DEGRADED_AFTER_FAILURES &&
			manager.getStatusSnapshot().state !== "detached";
			tick++
		) {
			await driveTick(loop);
		}
		const detached = manager.getStatusSnapshot();
		assert.equal(
			detached.state,
			"detached",
			`the rig must reach the state the banner renders. Observed: ${detached.state} / ${detached.detail}`,
		);

		/*
		 * It comes back, and NOTHING tells the app: the probe loop is on its
		 * reattach backoff (30 s, then doubling to 300 s), and the operator's log
		 * shows exactly that - `No daemon at http://127.0.0.1:1111 for over 90s`
		 * every five minutes for two and a half hours, while every request the app
		 * made was answered.
		 */
		await scene.acceptAgain();
		globalThis.__testBackendLog = [];
		/*
		 * WHAT MAIN PUBLISHES, because the renderer can only paint what it is told.
		 * A recovery that moved main's state and announced nothing would leave the
		 * strip standing over an attached connection - the third candidate this
		 * reproduction had to rule out - and the pushed snapshot is the only thing
		 * the renderer reads (`useServerHealth` invalidates on exactly this event).
		 */
		const pushes = [];
		manager.onStatusChange((snapshot) =>
			pushes.push({ state: snapshot.state }),
		);

		/*
		 * The app's OWN request - the renderer's presence beat, a session list -
		 * which the plane admits. This is proof the daemon is there, and it is the
		 * only proof the app gets: no user, no click, no Retry.
		 */
		const read = await manager.requestDesktop({
			op: "sessions.list",
			limit: 1,
		});
		assert.equal(
			read.status,
			200,
			"the daemon answers this app's own request: that is attachment evidence, not silence",
		);

		/*
		 * The recovery this triggers is not awaited by the response path - a probe
		 * must never delay the user's own read - so the assertion waits on the
		 * EVENT it causes (the state moving), which is what this case is about.
		 * The budget is generous on purpose: the recovery is one loopback probe.
		 */
		const healed = await waitFor(
			() =>
				manager.getStatusSnapshot().state === "attached"
					? manager.getStatusSnapshot()
					: null,
			"the connection to clear itself after an answered request",
		);
		assert.equal(
			healed.state,
			"attached",
			"an answered request must lift `detached` without the operator pressing Retry",
		);
		assert.equal(
			healed.pairing.available,
			true,
			"and the pairing it reports must be the true one again",
		);
		assert.ok(
			pushes.some((entry) => entry.state === "attached"),
			`main must ANNOUNCE the recovery, or the renderer keeps painting the strip it was last told about. Pushed states: ${JSON.stringify(pushes)}`,
		);
		assert.equal(
			manager.getOwnedPid(),
			null,
			"nothing may be spawned over a daemon this app does not own",
		);

		/*
		 * The verdict main published for the attempt, which used to be no line at
		 * all: one line per attempt naming the probe's outcome, the cause, the
		 * branch taken, whether the app's own traffic was fresh, and the next
		 * backoff. Without it an all-evening detach loop is undiagnosable from the
		 * operator's own log.
		 */
		const lines = (globalThis.__testBackendLog ?? []).filter((entry) =>
			RE_RECOVERY_ATTEMPT.test(entry.message),
		);
		assert.equal(
			lines.length,
			1,
			`exactly one verdict line per attempt, no per-request noise. Saw: ${JSON.stringify(lines)}`,
		);
		assert.match(
			lines[0].message,
			RE_PROBE_IDENTIFIED,
			`the line must name the verdict. Saw: ${lines[0].message}`,
		);
		assert.match(lines[0].message, RE_NEXT_ATTEMPT);

		/* And the next tick does not undo it. */
		await driveTick(loop);
		assert.equal(manager.getStatusSnapshot().state, "attached");
	} finally {
		await manager.stop(false).catch(() => {});
		await scene.dispose();
	}
});

/*
 * ROUND 2'S TWO PINS ON THE SAMPLING RULE (review round 1, R1-2 and R1-5/R1-6).
 *
 * R1-2: the retry's gate used to be `cause === "timeout"`, so a RESET - the
 * `other` arm `discovery.ts::classifyUnreachable` files WITH the timeouts - got no
 * second sample at all, and `EAI_AGAIN`/`ECONNRESET` are exactly the transients the
 * change exists for. A reset is one-shot here, so the answered retry is
 * observable: the request count proves the second sample happened and the log line
 * proves WHICH sample answered.
 *
 * R1-6: the held-back arm's verdict was unasserted - deleting its `verdict =` left
 * this file green - and R1-5: the line's DEFAULT spelled out a sweep, which an
 * arm that never swept then appended to. Both are read off the real attempt here.
 */
test("a reset is a transient, so it spends a second sample and the answered retry is logged (2026-11-08, R1-2)", async () => {
	const scene = await daemonScene({ instanceId: "instance-reset-transient" });
	globalThis.__testConfiguredUrl = scene.address;
	const { manager, intervals } = await adoptAtStartup(scene);
	try {
		const loop = intervals.find((entry) => entry.ms === PROBE_INTERVAL_MS);
		assert.ok(loop, "adoption must have armed the probe loop");
		const healthBefore = scene.seen.filter((r) => r.path === "/health").length;
		globalThis.__testBackendLog = [];
		scene.resetNextHealth();
		await driveTick(loop);

		const samples = scene.seen.filter((r) => r.path === "/health").length;
		assert.ok(
			samples - healthBefore >= 2,
			`a reset is a transient, so the observation must sample again instead of concluding from it. Samples inside the tick: ${samples - healthBefore}`,
		);
		assert.equal(
			manager.getStatusSnapshot().state,
			"attached",
			`one reset is not a missing daemon. Observed: ${manager.getStatusSnapshot().state} / ${manager.getStatusSnapshot().detail}`,
		);
		const retried = (globalThis.__testBackendLog ?? []).filter((entry) =>
			RE_ANSWERED_ON_ATTEMPT.test(entry.message),
		);
		assert.equal(
			retried.length,
			1,
			`the retry that answered must say so, exactly once - it is the only line that tells a reader the daemon was serving all along. Saw: ${JSON.stringify(retried)}`,
		);
		assert.match(
			retried[0].message,
			RE_ATTEMPT_2_OF_3,
			`and it must name the sample that answered. Saw: ${retried[0].message}`,
		);
	} finally {
		await manager.stop(false).catch(() => {});
		await scene.dispose();
	}
});

test("a failed probe on a live daemon names its own verdict instead of claiming a sweep (2026-11-08, R1-5/R1-6)", async () => {
	const scene = await daemonScene({
		instanceId: "instance-failed-probe-verdict",
	});
	globalThis.__testConfiguredUrl = scene.address;
	const { manager } = await adoptAtStartup(scene);
	try {
		assert.equal(manager.getStatusSnapshot().state, "attached");
		/*
		 * The daemon stops accepting while its PROCESS stays alive, so the probe ANSWERS
		 * with a refusal: `failed`, not a stall, on a live pid - exactly the arm that
		 * holds re-discovery back (`recoverFromDetachment`). Driven through the banner's
		 * own entry point, `reconnectNow()`, which is the path a renderer can reach.
		 */
		await scene.fallSilent();
		globalThis.__testBackendLog = [];
		await manager.reconnectNow();

		const lines = (globalThis.__testBackendLog ?? []).filter((entry) =>
			RE_RECOVERY_ATTEMPT.test(entry.message),
		);
		assert.equal(
			lines.length,
			1,
			`exactly one verdict line per attempt. Saw: ${JSON.stringify(lines)}`,
		);
		assert.match(
			lines[0].message,
			RE_PROBE_FAILED,
			`the line must name the probe's own verdict: without this, the default's sentence about a sweep is all a reader gets. Saw: ${lines[0].message}`,
		);
		assert.match(
			lines[0].message,
			RE_HELD_BACK,
			`and the branch it took, which was the live-process guard's: deleting its verdict leaves the line describing only the probe. Saw: ${lines[0].message}`,
		);
		assert.doesNotMatch(
			lines[0].message,
			RE_NO_IDENTITY,
			`the no-identity default is FALSE on a probed attempt - no arm may inherit it. Saw: ${lines[0].message}`,
		);
		/*
		 * AND THE SAME, ON AN ARM THAT APPENDS. The arm above writes its own probe
		 * clause, so it cannot show what a SWEEPING arm inherits: those append their
		 * sentence to whatever the verdict already holds, and the default spelling out
		 * "no identity and no repairable pairing" would ride along under a probe that
		 * had just answered. This is that shape - the same live process answers under a
		 * new `instance_id`, so the probe CONTRADICTS and the attempt sweeps.
		 */
		await scene.acceptAgain();
		scene.replaceUnderApp({ instanceId: "instance-verdict-successor" });
		globalThis.__testBackendLog = [];
		await manager.reconnectNow();
		const swept = (globalThis.__testBackendLog ?? []).filter((entry) =>
			RE_RECOVERY_ATTEMPT.test(entry.message),
		);
		assert.equal(
			swept.length,
			1,
			`one verdict line for the second attempt too. Saw: ${JSON.stringify(swept)}`,
		);
		assert.match(
			swept[0].message,
			RE_PROBE_CONTRADICTED,
			`the sweeping arm must carry the probe's own reading. Saw: ${swept[0].message}`,
		);
		assert.doesNotMatch(
			swept[0].message,
			RE_NO_IDENTITY,
			`and no appending arm may inherit the no-identity default. Saw: ${swept[0].message}`,
		);
	} finally {
		await manager.stop(false).catch(() => {});
		await scene.dispose();
	}
});

/*
 * D1: A PRESS DURING AN ATTEMPT THAT IS ALREADY RUNNING (design review round 1).
 *
 * `recoverFromDetachment` used to DROP a caller while `recoveryInFlight` was set,
 * and `reconnectNow()` renders whatever snapshot it gets back - so a press could be
 * told "Still unreachable" over an attempt that was at that moment re-attaching.
 * This change makes that collision ordinary (recovery now starts on the next
 * admitted request), so the press JOINS the running attempt instead. The pin is the
 * second press's own return: it must read the attempt's result, not the snapshot it
 * found on arrival.
 */
test("a Retry pressed while an attempt is running reads that attempt's result (design round 1, D1)", async () => {
	const scene = await daemonScene({ instanceId: "instance-retry-joins" });
	globalThis.__testConfiguredUrl = scene.address;
	const { manager, intervals } = await adoptAtStartup(scene);
	try {
		const loop = intervals.find((entry) => entry.ms === PROBE_INTERVAL_MS);
		assert.ok(loop, "adoption must have armed the probe loop");
		await scene.fallSilent();
		for (
			let tick = 0;
			tick < UNANSWERED_BEFORE_DETACHED + DEGRADED_AFTER_FAILURES &&
			manager.getStatusSnapshot().state !== "detached";
			tick++
		) {
			await driveTick(loop);
		}
		assert.equal(
			manager.getStatusSnapshot().state,
			"detached",
			"the rig must reach the state the banner renders before the press means anything",
		);
		await scene.acceptAgain();
		/*
		 * Both presses are started before either is awaited, so the second one arrives
		 * while the first one's probe is in flight - the exact window a reader's second
		 * click lands in.
		 */
		const first = manager.reconnectNow();
		const second = manager.reconnectNow();
		const [a, b] = await Promise.all([first, second]);
		assert.equal(
			a.state,
			"attached",
			`the press must attach. Saw: ${a.state} / ${a.detail}`,
		);
		assert.equal(
			b.state,
			"attached",
			`the second press must read the attempt that was running, not answer with the snapshot it found - a press told "Still unreachable" while a heal is in flight is the false reachability statement this change exists to remove. Saw: ${b.state} / ${b.detail}`,
		);
	} finally {
		await manager.stop(false).catch(() => {});
		await scene.dispose();
	}
});

test("stop() disposes feedRelay and runs onBeforeStop hooks before SIGTERM so SSE drain exits cleanly (Phase 17B)", async () => {
	const scene = await ownedDaemonScene();
	const { manager } = scene;
	const computerSseController = new AbortController();
	let unregisterThrow = null;
	let unregisterComputer = null;
	try {
		// 1. Open Desktop's own machine-wide feed relay (GET /v1/desktop/events).
		const feedRelay = manager.getDesktopFeedRelay();
		await feedRelay.start();
		await waitFor(
			() =>
				feedRelay.isConnected &&
				scene.readEventLog().includes("sse-open:/v1/desktop/events"),
			"DesktopFeedRelay SSE connection to open",
		);

		// 2. Open a second main-process SSE connection (Computer's resident session stream)
		//    and wire its teardown via onBeforeStop (plus a throwing hook to verify isolation).
		const computerRes = await fetch(
			`${scene.address}/v1/desktop/sessions/fixture-computer/events`,
			{
				headers: { Accept: "text/event-stream" },
				signal: computerSseController.signal,
			},
		);
		assert.equal(computerRes.status, 200);
		await waitFor(
			() =>
				scene
					.readEventLog()
					.includes("sse-open:/v1/desktop/sessions/fixture-computer/events"),
			"Computer session SSE connection to open",
		);

		const hookOrder = [];
		unregisterThrow = manager.onBeforeStop(() => {
			hookOrder.push("throwing-hook");
			throw new Error("simulated hook error");
		});
		unregisterComputer = manager.onBeforeStop(() => {
			hookOrder.push("computer-detach");
			computerSseController.abort();
			void computerRes.body?.cancel().catch(() => {});
		});

		// 3. Arm uvicorn-style SSE drain on SIGTERM: the server refuses to exit on
		//    SIGTERM while any SSE socket remains open.
		const armed = await scene.drainSseOnSigterm();
		assert.equal(armed.openSse, 2);

		const childPid = manager.getOwnedPid();
		manager.shutdownTimeoutMs = { normal: 1500, restart: 1500, force: 1000 };
		await manager.stop(true);

		assert.deepEqual(hookOrder, ["throwing-hook", "computer-detach"]);
		assert.equal(feedRelay.isConnected, false);
		assert.equal(manager.feedRelay, null);
		assert.equal(
			processAlive(childPid),
			false,
			"backend must exit cleanly on SIGTERM once SSE sockets close",
		);
		const events = scene.readEventLog();
		assert.ok(
			events.includes("sse-close:/v1/desktop/events"),
			`expected feed SSE to close: ${JSON.stringify(events)}`,
		);
		assert.ok(
			events.includes("sse-close:/v1/desktop/sessions/fixture-computer/events"),
			`expected Computer SSE to close: ${JSON.stringify(events)}`,
		);
		assert.ok(
			events.includes("sse-drain-exit"),
			`expected clean SIGTERM drain exit (not SIGKILL): ${JSON.stringify(events)}`,
		);

		// 4. After stop(true), getDesktopFeedRelay() builds a fresh relay cleanly.
		const nextRelay = manager.getDesktopFeedRelay();
		assert.notEqual(nextRelay, feedRelay);
	} finally {
		unregisterThrow?.();
		unregisterComputer?.();
		computerSseController.abort();
		await scene.dispose();
	}
});

test("stopSuccessorGeneration() escalates a stuck successor whose /health closes on SIGTERM to SIGKILL via matching birth stamp (Phase 17B)", async () => {
	const scene = await ownedDaemonScene();
	const { manager } = scene;
	let successorPid = null;
	try {
		const handed = await scene.handoff(true);
		successorPid = handed.successorPid;
		await waitFor(
			() => manager.getOwnedPid() === successorPid,
			"the owned generation to re-anchor onto the successor pid",
		);
		assert.equal(manager.ownedServe?.kind, "successor");
		assert.equal(
			typeof manager.ownedServe?.birthStamp,
			"string",
			"real kernel birth stamp (ps -o lstart=) must be captured on re-anchor",
		);

		// Trap SIGTERM and immediately close HTTP so /health becomes unreachable,
		// reproducing uvicorn's shutdown Catch-22.
		await scene.trapSigtermCloseHttp();
		manager.shutdownTimeoutMs = { normal: 300, restart: 300, force: 2000 };

		await manager.stop(false);
		assert.equal(
			processAlive(successorPid),
			false,
			"stuck successor must be terminated via SIGKILL escalation",
		);
		assert.equal(manager.holdsServingGeneration(), false);
		assert.equal(manager.isOwnedCleanupComplete(), true);
	} finally {
		await scene.dispose();
		if (successorPid) {
			try {
				process.kill(successorPid, "SIGKILL");
			} catch {}
		}
	}
});

test("stopSuccessorGeneration() refuses SIGKILL (fail-closed) on birth-stamp mismatch and restores closing state on reversible stop (Phase 17B)", async () => {
	const scene = await ownedDaemonScene();
	const { manager } = scene;
	let successorPid = null;
	try {
		const handed = await scene.handoff(true);
		successorPid = handed.successorPid;
		await waitFor(
			() => manager.getOwnedPid() === successorPid,
			"the owned generation to re-anchor onto the successor pid",
		);
		await scene.trapSigtermCloseHttp();

		// Simulate PID reuse between SIGTERM and SIGKILL escalation check.
		let calls = 0;
		manager.readProcessStartStamp = () => {
			calls += 1;
			return calls === 1
				? "Mon Jan  1 10:00:00 2027"
				: "Mon Jan  1 10:00:05 2027";
		};
		manager.shutdownTimeoutMs = { normal: 200, restart: 200, force: 500 };
		assert.notEqual(
			manager.healthCheckInterval,
			null,
			"health check must be armed before stop",
		);

		await assert.rejects(
			() => manager.stop(false, { restoreClosingOnFailure: true }),
			RE_SUCCESSOR_IDENTITY_UNPROVED,
		);
		assert.equal(
			processAlive(successorPid),
			true,
			"fail-closed: a PID whose birth stamp changed must NEVER receive SIGKILL",
		);
		assert.equal(manager.holdsServingGeneration(), true);
		assert.equal(
			manager.isShuttingDown(),
			false,
			"reversible stop refusal must NOT leave isAppClosing stuck true",
		);
		assert.notEqual(
			manager.healthCheckInterval,
			null,
			"reversible stop refusal must restore health check monitoring",
		);
	} finally {
		await scene.dispose();
		if (successorPid) {
			try {
				process.kill(successorPid, "SIGKILL");
			} catch {}
		}
	}
});

test("stopSuccessorGeneration() refuses SIGKILL (fail-closed) when readProcessStartStamp returns null (Phase 17B)", async () => {
	const scene = await ownedDaemonScene();
	const { manager } = scene;
	let successorPid = null;
	try {
		const handed = await scene.handoff(true);
		successorPid = handed.successorPid;
		await waitFor(
			() => manager.getOwnedPid() === successorPid,
			"the owned generation to re-anchor onto the successor pid",
		);
		await scene.trapSigtermCloseHttp();

		// Simulate Windows / unavailable ps returning null.
		manager.readProcessStartStamp = () => null;
		manager.shutdownTimeoutMs = { normal: 200, restart: 200, force: 500 };

		await assert.rejects(
			() => manager.stop(false, { restoreClosingOnFailure: true }),
			RE_SUCCESSOR_IDENTITY_UNPROVED,
		);
		assert.equal(
			processAlive(successorPid),
			true,
			"fail-closed: unreadable birth stamp must NEVER escalate to SIGKILL",
		);
		assert.equal(manager.holdsServingGeneration(), true);
		assert.equal(manager.isShuttingDown(), false);
		assert.notEqual(manager.healthCheckInterval, null);
	} finally {
		await scene.dispose();
		if (successorPid) {
			try {
				process.kill(successorPid, "SIGKILL");
			} catch {}
		}
	}
});

test("refused reversible stop() on a successor retires cleanly once it dies and allows live retry (Phase 17B R1 MAJOR-1)", async () => {
	// Part A: Refused stop -> successor stays alive (start() stays refused), then
	// successor dies -> health tick retires it and recovers cleanly.
	{
		const scene = await ownedDaemonScene();
		const { manager } = scene;
		let successorPid = null;
		try {
			const handed = await scene.handoff(true);
			successorPid = handed.successorPid;
			await waitFor(
				() => manager.getOwnedPid() === successorPid,
				"re-anchor onto successor pid",
			);
			await scene.trapSigtermCloseHttp();
			manager.readProcessStartStamp = () => null;
			manager.shutdownTimeoutMs = { normal: 200, restart: 200, force: 500 };

			await assert.rejects(
				() => manager.stop(false, { restoreClosingOnFailure: true }),
				RE_SUCCESSOR_IDENTITY_UNPROVED,
			);
			assert.equal(manager.isShuttingDown(), false);
			assert.equal(manager.ownedServe?.stopInFlight, false);
			assert.equal(manager.ownedServe?.stopAttempted, true);
			// While still alive, start() must refuse spawning a second daemon.
			assert.equal(await manager.start({ quiet: true }), false);

			// Once the refused successor exits, a health tick must retire it and
			// recover cleanly instead of wedging ownedServe forever.
			process.kill(successorPid, "SIGKILL");
			await waitFor(
				() => !processAlive(successorPid),
				"killed successor pid to exit",
			);
			await manager.checkBackendHealth();
			assert.notEqual(
				manager.getOwnedPid(),
				successorPid,
				"dead refused successor must be retired by runHealthCheck()",
			);
			assert.equal(
				manager.getStatusSnapshot().state,
				"attached",
				"recovery must spawn and attach to a fresh daemon after retiring dead successor",
			);
			assert.notEqual(manager.getOwnedPid(), null);
		} finally {
			await scene.dispose();
			if (successorPid) {
				try {
					process.kill(successorPid, "SIGKILL");
				} catch {}
			}
		}
	}

	// Part B: Refused stop -> successor dies -> direct follow-up stop(false)
	// (retry or app.quit before any health tick) resolves cleanly instead of
	// re-throwing the stale rejection.
	{
		const scene = await ownedDaemonScene();
		const { manager } = scene;
		let successorPid = null;
		try {
			const handed = await scene.handoff(true);
			successorPid = handed.successorPid;
			await waitFor(
				() => manager.getOwnedPid() === successorPid,
				"re-anchor onto successor pid",
			);
			await scene.trapSigtermCloseHttp();
			manager.readProcessStartStamp = () => null;
			manager.shutdownTimeoutMs = { normal: 200, restart: 200, force: 500 };

			await assert.rejects(
				() => manager.stop(false, { restoreClosingOnFailure: true }),
				RE_SUCCESSOR_IDENTITY_UNPROVED,
			);
			process.kill(successorPid, "SIGKILL");
			await waitFor(
				() => !processAlive(successorPid),
				"killed successor pid to exit",
			);

			await manager.stop(false);
			assert.equal(manager.holdsServingGeneration(), false);
			assert.equal(manager.isOwnedCleanupComplete(), true);
		} finally {
			await scene.dispose();
			if (successorPid) {
				try {
					process.kill(successorPid, "SIGKILL");
				} catch {}
			}
		}
	}

	// Part C: Transient refusal before SIGTERM -> /health recovers -> retrying
	// stop(false) cleanly terminates the live successor instead of re-throwing.
	{
		const scene = await ownedDaemonScene();
		const { manager } = scene;
		let successorPid = null;
		try {
			const handed = await scene.handoff(true);
			successorPid = handed.successorPid;
			await waitFor(
				() => manager.getOwnedPid() === successorPid,
				"re-anchor onto successor pid",
			);
			await scene.answerWithWrongPid();
			await assert.rejects(
				() => manager.stop(false, { restoreClosingOnFailure: true }),
				RE_REFUSING_SUCCESSOR_SIGNAL,
			);
			assert.equal(processAlive(successorPid), true);
			await scene.restoreRealPid();

			await manager.stop(false);
			await waitFor(
				() => !processAlive(successorPid),
				"live successor to stop on retry after /health recovers",
			);
			assert.equal(manager.holdsServingGeneration(), false);
			assert.equal(manager.isOwnedCleanupComplete(), true);
		} finally {
			await scene.dispose();
			if (successorPid) {
				try {
					process.kill(successorPid, "SIGKILL");
				} catch {}
			}
		}
	}
});

test("refused reversible stop() and cancelClosing() on a still-attached backend re-notify ready observers so feedRelay reconnects (Phase 17B R1 MAJOR-2)", async () => {
	// Part A: Refused reversible stop() on a live owned successor re-notifies
	// onBackendReady so feedRelay restarts and reconnects.
	{
		const scene = await ownedDaemonScene();
		const { manager } = scene;
		let successorPid = null;
		try {
			const handed = await scene.handoff(true);
			successorPid = handed.successorPid;
			await waitFor(
				() => manager.getOwnedPid() === successorPid,
				"re-anchor onto successor pid",
			);
			let readyCount = 0;
			manager.onBackendReady(() => {
				readyCount += 1;
				void manager.getDesktopFeedRelay().start();
			});
			const initialRelay = manager.getDesktopFeedRelay();
			await initialRelay.start();
			await waitFor(
				() => initialRelay.isConnected,
				"initial feedRelay to connect",
			);

			await scene.answerWithWrongPid();
			await assert.rejects(
				() => manager.stop(false, { restoreClosingOnFailure: true }),
				RE_REFUSING_SUCCESSOR_SIGNAL,
			);
			assert.equal(readyCount, 1, "refused reversible stop must notify ready");
			assert.notEqual(manager.feedRelay, null);
			assert.notEqual(manager.feedRelay, initialRelay);
			await waitFor(
				() => manager.feedRelay?.isConnected === true,
				"feedRelay to reconnect after refused reversible stop",
			);
		} finally {
			await scene.dispose();
			if (successorPid) {
				try {
					process.kill(successorPid, "SIGKILL");
				} catch {}
			}
		}
	}

	// Part B: Adopted external daemon where stop(false, { restoreClosingOnFailure: true })
	// succeeds without killing the external server, then cancelClosing() runs ->
	// re-notifies onBackendReady so feedRelay reconnects (even though isRunning is false).
	{
		const scene = await daemonScene({
			instanceId: "instance-adopted-feed-recovery",
			desktopFeed: true,
		});
		globalThis.__testConfiguredUrl = scene.address;
		const { manager } = await adoptAtStartup(scene);
		try {
			let readyCount = 0;
			manager.onBackendReady(() => {
				readyCount += 1;
				void manager.getDesktopFeedRelay().start();
			});
			const initialRelay = manager.getDesktopFeedRelay();
			await initialRelay.start();
			await waitFor(
				() => initialRelay.isConnected,
				"adopted daemon feedRelay to connect",
			);

			await manager.stop(false, { restoreClosingOnFailure: true });
			assert.equal(manager.feedRelay, null);
			assert.equal(manager.isShuttingDown(), true);

			manager.cancelClosing();
			assert.equal(manager.isShuttingDown(), false);
			assert.equal(
				readyCount,
				1,
				"cancelClosing() on still-attached adopted daemon must notify ready",
			);
			await waitFor(
				() => manager.feedRelay?.isConnected === true,
				"feedRelay to reconnect after cancelClosing() on adopted daemon",
			);
		} finally {
			await manager.stop(false).catch(() => {});
			await scene.dispose();
		}
	}

	// Part C (negative control): When stop(false, { restoreClosingOnFailure: true })
	// actually terminated an owned daemon, cancelClosing() must NOT spuriously
	// call onBackendReady while the owned daemon is dead.
	{
		const scene = await ownedDaemonScene();
		const { manager } = scene;
		try {
			let readyCount = 0;
			manager.onBackendReady(() => {
				readyCount += 1;
			});
			await manager.stop(false, { restoreClosingOnFailure: true });
			assert.equal(manager.ownedServe, null);
			manager.cancelClosing();
			assert.equal(
				readyCount,
				0,
				"cancelClosing() after stopping an owned daemon must not fire ready until replacement starts",
			);
		} finally {
			await scene.dispose();
		}
	}
});

test("emergencyStopOwned() enforces birth-stamp contradiction guard and unlinked-record fallback for successors (Phase 17B R1 MINOR-1)", async () => {
	const scene = await ownedDaemonScene();
	const { manager } = scene;
	let successorPid = null;
	try {
		const handed = await scene.handoff(true);
		successorPid = handed.successorPid;
		await waitFor(
			() => manager.getOwnedPid() === successorPid,
			"re-anchor onto successor pid",
		);
		const realReadStamp = manager.readProcessStartStamp;
		const recordPath = join(scene.root, "run", "serve", `${successorPid}.json`);
		assert.equal(existsSync(recordPath), true, "successor record must exist");

		// 1. Matching serve record + contradicting birth stamp -> fail-closed.
		manager.readProcessStartStamp = () => "Tue Jan  2 12:34:56 2027";
		manager.emergencyStopOwned();
		assert.equal(
			processAlive(successorPid),
			true,
			"contradicting birth stamp must block SIGKILL even when serve record matches",
		);

		// Unlink the serve record (simulating lop serve unlinking on SIGTERM).
		rmSync(recordPath, { force: true });

		// 2. Unlinked record + stopAttempted === false -> fail-closed.
		manager.readProcessStartStamp = realReadStamp;
		manager.emergencyStopOwned();
		assert.equal(
			processAlive(successorPid),
			true,
			"unlinked record without stopAttempted must stay fail-closed",
		);

		// 3. Unlinked record + stopAttempted === true + mismatched stamp -> fail-closed.
		manager.ownedServe.stopAttempted = true;
		manager.readProcessStartStamp = () => "Tue Jan  2 12:34:56 2027";
		manager.emergencyStopOwned();
		assert.equal(
			processAlive(successorPid),
			true,
			"unlinked record with mismatched birth stamp must stay fail-closed",
		);

		// 4. Unlinked record + stopAttempted === true + null stamp -> fail-closed.
		manager.readProcessStartStamp = () => null;
		manager.emergencyStopOwned();
		assert.equal(
			processAlive(successorPid),
			true,
			"unlinked record with unreadable birth stamp must stay fail-closed",
		);

		// 5. Unlinked record + stopAttempted === true + matching real birth stamp -> SIGKILL.
		manager.readProcessStartStamp = realReadStamp;
		manager.emergencyStopOwned();
		await waitFor(
			() => !processAlive(successorPid),
			"unlinked record with matching birth stamp after stopAttempted must send SIGKILL",
		);
	} finally {
		await scene.dispose();
		if (successorPid) {
			try {
				process.kill(successorPid, "SIGKILL");
			} catch {}
		}
	}
});

test("reconcileOwnedServeAfterRollover awaits in-flight re-anchor, re-anchors chained successor->successor rollovers without a health tick, and stays fail-closed on unsigned replacements (Phase 18B R1 MAJOR-1)", async () => {
	// Part A: Chained rollover (child -> successor1 -> successor2) + fail-closed
	// unsigned third handoff, reconciled immediately without ticking health probes.
	{
		const scene = await ownedDaemonScene();
		const { manager } = scene;
		const spawnedPids = [];
		try {
			const first = await scene.handoff(true, {
				instance: "instance-successor-1",
			});
			spawnedPids.push(first.successorPid);
			await waitFor(
				() => manager.getOwnedPid() === first.successorPid,
				"first re-anchor onto successor 1",
			);
			assert.equal(manager.ownedServe?.kind, "successor");
			assert.equal(manager.servingInstall().owned.owned, true);
			assert.equal(
				manager.servingInstall().readings.instanceId,
				"instance-successor-1",
			);

			// Second rollover from ownedServe.kind === "successor" (no Node ChildProcess
			// exit event arrives for successor 1). Do NOT tick the periodic health loop.
			const second = await scene.handoff(true, {
				instance: "instance-successor-2",
			});
			spawnedPids.push(second.successorPid);
			await waitFor(
				() => !processAlive(first.successorPid),
				"successor 1 to retire after handing off to successor 2",
			);
			assert.equal(
				manager.getOwnedPid(),
				first.successorPid,
				"without periodic health tick, ownedServe still points at retired successor 1 before reconcile",
			);

			await manager.reconcileOwnedServeAfterRollover();
			assert.equal(
				manager.getOwnedPid(),
				second.successorPid,
				"reconcileOwnedServeAfterRollover must re-anchor onto chained successor 2",
			);
			assert.equal(manager.ownedServe?.kind, "successor");
			assert.equal(manager.isUsingExternalBackend(), false);
			assert.equal(manager.servingInstall().owned.owned, true);
			assert.equal(
				manager.servingInstall().readings.instanceId,
				"instance-successor-2",
			);

			// Unsigned handoff from successor 2 must fail closed (never adopt ownership).
			const unsigned = await scene.handoff(false, {
				instance: "instance-unsigned-3",
			});
			spawnedPids.push(unsigned.successorPid);
			await waitFor(
				() => !processAlive(second.successorPid),
				"successor 2 to retire before unsigned handoff check",
			);
			await manager.reconcileOwnedServeAfterRollover();
			assert.notEqual(
				manager.getOwnedPid(),
				unsigned.successorPid,
				"unsigned replacement without handoff_from_pid must remain fail-closed",
			);
		} finally {
			await scene.dispose();
			for (const pid of spawnedPids) {
				try {
					process.kill(pid, "SIGKILL");
				} catch {}
			}
		}
	}

	// Part B: Child generation with an async re-anchor already in flight —
	// reconcileOwnedServeAfterRollover awaits the in-flight attempt so callers
	// reading servingInstall() immediately afterward see the new successor.
	{
		const scene = await ownedDaemonScene();
		const { manager } = scene;
		let successorPid = null;
		try {
			const delayed = await scene.handoff(true, {
				successorDelay: 200,
				instance: "instance-delayed-successor",
			});
			successorPid = delayed.successorPid;
			await waitFor(
				() => manager.reanchorAttempt !== null,
				"child exit to launch async reanchorAttempt",
			);
			await manager.reconcileOwnedServeAfterRollover();
			assert.equal(
				manager.getOwnedPid(),
				successorPid,
				"reconcileOwnedServeAfterRollover must wait for in-flight child reanchor",
			);
			assert.equal(manager.servingInstall().owned.owned, true);
			assert.equal(
				manager.servingInstall().readings.instanceId,
				"instance-delayed-successor",
			);
		} finally {
			await scene.dispose();
			if (successorPid) {
				try {
					process.kill(successorPid, "SIGKILL");
				} catch {}
			}
		}
	}
});
