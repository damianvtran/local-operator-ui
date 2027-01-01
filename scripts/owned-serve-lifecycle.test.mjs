import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { EventEmitter, once } from "node:events";
import {
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import vm from "node:vm";
import { build, transform } from "esbuild";
import { pythonChildEnv } from "./python-child-env.mjs";

// No GUI, user rc files, inherited cmux attachment, or real backend is involved.
// Only fixture ChildProcess handles may be signalled; detached fixtures shut
// themselves down over their own HTTP endpoint instead of PID rediscovery.
const home = mkdtempSync(join(tmpdir(), "owned-serve-"));
/*
 * The registry this file reads and writes is the one `serveRunDir()` resolves from
 * THIS process's environment - the manager calls it with no argument on every path
 * that touches a record - so the fixture has to move it, or the run would read (and
 * a record-writing fixture would write) the operator's own
 * `~/.local-operator/run/serve`. Every read below therefore belongs to this scratch
 * root, which is also what makes the spawn gate's record arm testable at all: an
 * empty root proves nothing is claiming an address. Scoped to this file's own
 * process, which `node --test` gives each file.
 */
process.env.LOCAL_OPERATOR_CONFIG_DIR = home;
/*
 * The environment every spawn in this file is handed, built through the shared
 * helper so the python variables are STATED rather than inherited
 * (scripts/python-child-env.mjs): the ambient `PYTHONPYCACHEPREFIX` of an agent
 * shell has pointed inside the operator's installed app, which is how a harness
 * wrote 19 `.pyc` into it. The `CMUX_*` and `LOCAL_OPERATOR_*` scrubs stay - an
 * inherited `CMUX_WORKSPACE_ID` once let a headless test rename the operator's
 * real cmux workspaces - and `PYTHONHOME` no longer needs naming here, because
 * the helper drops every `PYTHON*` variable this file did not set itself.
 */
const baseEnv = Object.fromEntries(
	Object.entries(process.env).filter(
		([key]) => !key.startsWith("CMUX_") && !key.startsWith("LOCAL_OPERATOR_"),
	),
);
const env = pythonChildEnv({
	base: baseEnv,
	extra: {
		HOME: home,
		XDG_CONFIG_HOME: home,
		/* The fixture package this suite proves is importable - the one `PYTHON*`
		 * variable a caller is entitled to set, and the reason the helper drops the
		 * rest rather than refusing the input. */
		PYTHONPATH: home,
		PATH: `${home}/bin:${baseEnv.PATH}`,
	},
});
const python = spawnSync(
	"python3",
	["-c", "import sys; print(sys.executable)"],
	{ env, encoding: "utf8" },
).stdout.trim();
/*
 * The launcher this fixture's manager spawns is NAMED by `resolveCommandPath`
 * over the process's own environment, not over `shellEnv`: the app is normally
 * started without a shell, so that search is the whole point of it, and it
 * searches the inherited PATH before the installers' directories (see
 * `commandSearchDirs`). Only the spawn is handed `m.shellEnv`. The fixture's
 * fake install therefore has to be in THIS process's PATH too - in front of
 * `~/.local/bin`, where a developer's real global install lives and would
 * otherwise answer for the fixture. Without it the resolution finds nothing (or
 * the wrong launcher) wherever the machine has no global install, which is how
 * this file failed and then hung on a runner with none.
 */
process.env.PATH = env.PATH;
/*
 * `probeLauncherFor` runs the launcher with `process.env` (plus the bytecode
 * guard), not with `shellEnv`: the fixture's fake package must be importable
 * there too or every start's launcher probe would fail on ModuleNotFoundError.
 */
process.env.PYTHONPATH = home;
/*
 * What `local-operator --version` answers; the ready-successor handoff opt-in
 * (`LOCAL_OPERATOR_RELOAD_ALLOW_PID_CHANGE`) is gated on this being at least
 * the first release that publishes `handoff_from_pid` (`0.136.30`).
 */
writeFileSync(join(home, "launcher-version.txt"), "v0.136.29");
assert.ok(python.startsWith("/"));
mkdirSync(join(home, "bin"));
mkdirSync(join(home, "local_operator"));
writeFileSync(join(home, "local_operator", "__init__.py"), "");
writeFileSync(
	join(home, "bin", "local-operator"),
	`#!${python}\nfrom local_operator.cli import main\nmain()\n`,
);
chmodSync(join(home, "bin", "local-operator"), 0o700);
writeFileSync(
	join(home, "local_operator", "cli.py"),
	`
import http.server, json, os, signal, subprocess, sys, threading, time

def main():
    if len(sys.argv) > 1 and sys.argv[1] == '--version':
        version_file = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'launcher-version.txt')
        print(open(version_file).read().strip())
        return
    assert sys.argv[1] == 'serve', sys.argv
    port = int(sys.argv[sys.argv.index('--port') + 1])
    mode = os.environ.get('FIXTURE_MODE', '')
    if mode == 'early': sys.exit(7)
    if mode == 'portbusy':
        sys.stderr.write('Traceback (most recent call last):\\n  File "server.py", line 1\\nOSError: [WinError 10048] Only one usage of each socket address (protocol/network address/port) is normally permitted\\n')
        sys.stderr.flush()
        sys.exit(1)
    if mode == 'ignore': signal.signal(signal.SIGTERM, signal.SIG_IGN)
    if mode == 'unready':
        while True: time.sleep(1)
    durable = os.environ.get('DURABLE_PORT')
    if durable:
        child_env = dict(os.environ)
        del child_env['DURABLE_PORT']
        subprocess.Popen([sys.executable, '-c', 'from local_operator.cli import main; main()', 'serve', '--port', durable], env=child_env, start_new_session=True, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            if mode == 'reload' and self.path.startswith('/v1/desktop/'):
                self.send_response(503); self.end_headers()
                self.wfile.write(b'{"detail":{"code":"serve_reloading"}}')
                return
            self.send_response(200); self.end_headers()
            self.wfile.write(json.dumps({'pid': os.getpid(), 'name': 'local-operator serve python', 'mode': mode, 'allow_pid_change': os.environ.get('LOCAL_OPERATOR_RELOAD_ALLOW_PID_CHANGE')}).encode())
            if self.path == '/quit': threading.Thread(target=self.server.shutdown).start()
            if self.path == '/die': os._exit(3)
        def log_message(self, *args): pass
    http.server.HTTPServer(('127.0.0.1', port), Handler).serve_forever()
`,
);
/** The entry every fixture bundle builds: the manager and the launch plan under
 * test, with `electron`, `logger` and `config` replaced by stubs. */
const FIXTURE_ENTRY =
	'export * from "./src/main/backend/backend-service"; export { isServerReachable } from "./src/shared/backend-status"; export * from "./src/main/backend/desktop-idle-update"; export * from "./src/main/backend/owned-serve-launch"; export * from "./src/main/quit-exit-deadline"; export { SHELL_PATH_TIMEOUT_MS, SHELL_PATH_ANSWER_GRACE_MS } from "./src/main/shell-path"; export { OWNED_RECORD_WINDOW_MS, PROBE_TIMEOUT_MS } from "./src/main/backend/discovery"; export { createHeadlessFirstRunSetup } from "./src/main/window-mode";';

/**
 * The one substitution set the whole file shares.
 *
 * `dialogStub` is the only part tests vary: most of the suite needs the error
 * box to merely not raise, while the failure-path tests read what it was shown.
 * A stub is deliberate here rather than a rendered dialog - this suite proves
 * process ownership, and no test in it claims the visual surface.
 */
const isolatedMain = (dialogStub = "()=>{}") => ({
	name: "isolated-main",
	setup(b) {
		b.onResolve({ filter: /^electron$/ }, () => ({
			path: "electron",
			namespace: "fixture",
		}));
		b.onResolve({ filter: /^\.\/(logger|config)$/ }, (a) =>
			a.importer.endsWith("backend-service.ts")
				? { path: a.path, namespace: "fixture" }
				: undefined,
		);
		b.onLoad({ filter: /.*/, namespace: "fixture" }, (a) => ({
			loader: "js",
			contents:
				a.path === "electron"
					? `export const app={getPath:()=>${JSON.stringify(home)}}; export const dialog={showErrorBox:${dialogStub}};`
					: a.path === "./logger"
						? 'export const logger={info(){},warn(){},error(){}}; export const LogFileType={BACKEND:"backend"};'
						: 'export const backendConfig={VITE_DISABLE_BACKEND_MANAGER:"false",VITE_LOCAL_OPERATOR_API_URL:"http://127.0.0.1:1111"};',
		}));
	},
});

/** Build the fixture entry with the given plugins and evaluate it in-process. */
async function buildFixture(plugins) {
	const built = await build({
		stdin: { contents: FIXTURE_ENTRY, resolveDir: process.cwd() },
		bundle: true,
		format: "cjs",
		platform: "node",
		write: false,
		plugins,
	});
	const module = { exports: {} };
	new Function("require", "module", "exports", built.outputFiles[0].text)(
		createRequire(import.meta.url),
		module,
		module.exports,
	);
	return module.exports;
}

const bundle = await buildFixture([isolatedMain()]);
const {
	BackendServiceManager,
	isServerReachable,
	DesktopIdleUpdateChannel,
	ownedServeLaunch,
	consoleInterpreter,
	windowsInterpreterCandidates,
	windowsPathInterpreterCandidates,
	INTERPRETER_RESOLUTION_WORST_MS,
	OWNED_STOP_WORST_MS,
	READINESS_POLL_INTERVAL_MS,
	LAUNCHER_PROBE_WORST_MS,
	READINESS_BUDGET_MS,
	READINESS_WALL_WORST_MS,
	SHELL_PATH_TIMEOUT_MS,
	SHELL_PATH_ANSWER_GRACE_MS,
	OWNED_RECORD_WINDOW_MS,
	PROBE_TIMEOUT_MS,
	createHeadlessFirstRunSetup,
	createQuitExitDeadline,
	quitExitDeadlineMs,
	readinessPollDelayMs,
} = bundle;
BackendServiceManager.prototype.loadShellEnvironment = async () => {};
const managers = [];
const children = [];
const detachedPorts = [];
/** Every squatter server this file opens, so none outlives a failing assertion. */
const squatters = new Set();
async function freePort() {
	const s = createServer();
	s.listen(0, "127.0.0.1");
	await once(s, "listening");
	const port = s.address().port;
	await new Promise((r) => s.close(r));
	return port;
}
async function response(port) {
	const r = await fetch(`http://127.0.0.1:${port}/health`, {
		signal: AbortSignal.timeout(1000),
	});
	assert.equal(r.status, 200);
	return r.json();
}
async function ready(port) {
	for (let i = 0; i < 100; i++) {
		try {
			return await response(port);
		} catch {
			await new Promise((r) => setTimeout(r, 20));
		}
	}
	throw Error(`fixture ${port} not ready`);
}
async function manager(mode = "") {
	const m = new BackendServiceManager();
	managers.push(m);
	m.shellEnv = { ...env, FIXTURE_MODE: mode };
	m.isDisabled = false;
	m.port = await freePort();
	m.backendUrl = `http://127.0.0.1:${m.port}`;
	// The CONFIGURED address, which the spawn gate asks about first and which the
	// fixture owns for every test that wants a fallback (see
	// `BackendServiceManager.configuredUrl`). Same reach-in as `port`/`backendUrl`:
	// the constructor reads it from the config module, and a rig cannot.
	m.configuredUrl = m.backendUrl;
	m.checkExistingBackend = async () => false;
	// Keep the real PATH resolver, console interpreter verification, spawn, health
	// HTTP requests, and exit listeners. Only suppress unrelated discovery probes.
	m.checkLocalOperatorExists = async () => true;
	return m;
}
/**
 * A backend this app does NOT own, squatting an address it was not asked about.
 *
 * The whole of the 2026-09-23 incident in one fixture: it answers `/health` 200
 * WITH an `instance_id`, so the spawn gate reads it as a Local Operator daemon it
 * holds no credential for rather than as a port it may take. That is the one
 * answer the gate refuses - a 200 with no identity is the development-fixture case
 * the app still spawns over.
 */
async function squatter(pid) {
	const port = await freePort();
	const address = `http://127.0.0.1:${port}`;
	const server = createHttpServer((request, response) => {
		if (request.url !== "/health") {
			response.writeHead(404).end();
			return;
		}
		response.writeHead(200, { "Content-Type": "application/json" });
		response.end(
			JSON.stringify({
				status: 200,
				message: "ok",
				result: {
					instance_id: `squatter-${port}`,
					pid,
					version: "0.61.4",
					prefix: "/tmp/another-install",
					install_kind: "uv-tool",
				},
			}),
		);
	});
	await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
	squatters.add(server);
	return { address, port, pid };
}

/** A live pid this file does not own, so a squatter can name one of its own. */
function livePid() {
	const child = spawn("sleep", ["60"], { stdio: "ignore" });
	children.push(child);
	return child.pid;
}
/**
 * A backend this app does NOT own - the fixture that has to survive an exit.
 *
 * Its command line deliberately carries the text the pre-fix cleanup swept on.
 * `pkill -f "local-operator serve"` matched a process's whole command line, so
 * a fixture only discriminates against that regression if its real command line
 * contains the string: the reviewer reinstated the exact pre-fix sweep and this
 * suite stayed green, because no fixture's argv carried it (review round 1, F4).
 * The marker therefore rides in an argument, which is what `ps` and `pkill -f`
 * read, and the assertion below pins the premise instead of trusting it.
 */
async function sentinel() {
	const port = await freePort();
	const plan = await ownedServeLaunch([python], port, env);
	// The marker rides in an ARGUMENT rather than argv[0]: a macOS framework
	// python rewrites its own argv[0] to the resolved interpreter path, so an
	// `exec -a` spelling is not what the process table ends up showing. `ps` and
	// `pkill -f` read the joined argument list, and this is that list.
	const child = spawn(plan.command, [...plan.args, "local-operator serve"], {
		env: plan.env,
		stdio: "ignore",
	});
	children.push(child);
	await ready(port);
	const cmdline = execFileSync(
		"ps",
		["-o", "command=", "-p", String(child.pid)],
		{ encoding: "utf8", env },
	).trim();
	assert.match(
		cmdline,
		/local-operator serve/,
		"the survivor fixture must look like a name sweep's target",
	);
	console.log(`sentinel pid=${child.pid} argv=${cmdline}`);
	return { port, child };
}
after(async () => {
	for (const m of managers) {
		try {
			await m.stop(false);
		} catch {
			m.emergencyStopOwned();
		}
	}
	for (const server of squatters) {
		await new Promise((resolve) => server.close(resolve));
	}
	for (const port of detachedPorts) {
		try {
			await fetch(`http://127.0.0.1:${port}/quit`);
		} catch {}
	}
	for (const child of children)
		if (child.exitCode === null && child.signalCode === null) {
			const exit = once(child, "exit");
			child.kill("SIGKILL");
			await exit;
		}
	rmSync(home, { recursive: true, force: true });
});

test("real owned servers: direct exec PID, external sentinel and durable runtime survive", async () => {
	const a = await manager();
	const b = await manager();
	const external = await sentinel();
	const durable = await freePort();
	detachedPorts.push(durable);
	a.shellEnv.DURABLE_PORT = String(durable);
	assert.equal(await a.start(), true);
	assert.equal(await b.start(), true);
	const aChild = a.process;
	const bChild = b.process;
	assert.equal((await response(a.port)).pid, aChild.pid);
	assert.equal((await response(b.port)).pid, bChild.pid);
	const durableIdentity = await ready(durable);
	const exit = once(aChild, "exit");
	await a.stop(false);
	const result = await exit;
	assert.equal(result[1], "SIGTERM");
	assert.equal((await response(b.port)).pid, bChild.pid);
	assert.equal((await response(external.port)).pid, external.child.pid);
	assert.equal((await response(durable)).pid, durableIdentity.pid);
	console.log(
		`HTTP 200 owned=${aChild.pid}, second=${bChild.pid}, sentinel=${external.child.pid}, durable=${durableIdentity.pid}; owned exit=${JSON.stringify(result)}; survivors HTTP 200`,
	);
	await b.stop(false);
});

test("the ready-successor reload opt-in is gated on a backend new enough to publish handoff_from_pid", async () => {
	assert.equal(bundle.supportsReadySuccessorHandoff("v0.136.30"), true);
	assert.equal(bundle.supportsReadySuccessorHandoff("0.136.30"), true);
	assert.equal(bundle.supportsReadySuccessorHandoff("v0.136.31"), true);
	assert.equal(bundle.supportsReadySuccessorHandoff("v0.136.29"), false);
	assert.equal(bundle.supportsReadySuccessorHandoff("v0.136.27"), false);
	assert.equal(bundle.supportsReadySuccessorHandoff(null), false);
	assert.equal(bundle.supportsReadySuccessorHandoff("not a version"), false);

	/*
	 * `0.136.29` was bumped before local-operator #6250 merged: a backend older
	 * than the first release that can carry `handoff_from_pid` must keep today's
	 * spawn environment (the server then refuses PID-changing handoff for a
	 * desktop-owned daemon and reloads in place via execve).
	 */
	writeFileSync(join(home, "launcher-version.txt"), "v0.136.29");
	const old = await manager();
	assert.equal(await old.start(), true);
	try {
		assert.equal(
			(await response(old.port)).allow_pid_change,
			null,
			"a backend older than 0.136.30 must not be opted into a pid-changing handoff",
		);
	} finally {
		await old.stop(false).catch(() => {});
	}

	writeFileSync(join(home, "launcher-version.txt"), "v0.136.30");
	const fresh = await manager();
	assert.equal(await fresh.start(), true);
	try {
		assert.equal(
			(await response(fresh.port)).allow_pid_change,
			"1",
			"a backend that publishes handoff_from_pid is opted into the ready-successor handoff",
		);
	} finally {
		await fresh.stop(false).catch(() => {});
	}
});

test("ignored graceful signal escalates only captured serve; normal/restart grace defaults", async () => {
	const m = await manager("ignore");
	assert.deepEqual(m.shutdownTimeoutMs, {
		restart: 10000,
		normal: 5000,
		force: 3000,
	});
	m.shutdownTimeoutMs = { normal: 40, restart: 60, force: 1000 };
	assert.equal(await m.start(), true);
	const child = m.process;
	const exit = once(child, "exit");
	await m.stop(false);
	assert.equal((await exit)[1], "SIGKILL");
	console.log(
		"ignored SIGTERM -> captured SIGKILL -> observed exit; no descendant selection",
	);
});

test("failed startup is stopped even before readiness; stopped start cannot spawn later", async () => {
	const m = await manager("unready");
	const starting = m.start();
	while (!m.process) await new Promise((r) => setTimeout(r, 10));
	const child = m.process;
	const exit = once(child, "exit");
	await m.stop(true);
	assert.equal(await starting, false);
	assert.equal((await exit)[1], "SIGTERM");
	assert.equal(m.process, null);
	const pending = await manager();
	let resolve;
	pending.checkExistingBackend = () =>
		new Promise((r) => {
			resolve = r;
		});
	const start = pending.start();
	const stop = pending.stop(false);
	resolve(false);
	await stop;
	assert.equal(await start, false);
	assert.equal(pending.process, null);
});

test("startup timeout and early exit clean actual children without claiming running", async () => {
	const early = await manager("early");
	assert.equal(await early.start(), false);
	assert.equal(early.process, null);
	const m = await manager("unready");
	// Keep real requests and children, but accelerate only the readiness polling
	// sleeps in this module (every rung `readinessPollDelayMs` can return);
	// signal grace is separately exercised above.
	const rungs = new Set([100, 250, 1000]);
	const original = globalThis.setTimeout;
	globalThis.setTimeout = (fn, ms, ...args) =>
		original(fn, rungs.has(ms) ? 1 : ms, ...args);
	try {
		assert.equal(await m.start(), false);
		assert.equal(m.process, null);
	} finally {
		globalThis.setTimeout = original;
	}
});

test("a failed start publishes its cause, exit code and stderr for the start-up panel (PostHog D2)", async () => {
	/*
	 * A real child (the python fixture) that fails the way a Windows first run
	 * does when its port is held: a Winsock traceback on stderr, exit 1. Before
	 * this record the app showed "Failed to start ... check the logs" and quit.
	 */
	const m = await manager("portbusy");
	const seen = [];
	m.onStatusChange((snapshot) => seen.push(snapshot.startup?.phase ?? null));
	assert.equal(await m.start(), false);
	const { startup, state } = m.getStatusSnapshot();
	assert.equal(startup.phase, "failed");
	assert.equal(startup.failure.category, "port_in_use");
	assert.equal(startup.failure.exitCode, 1);
	assert.match(startup.failure.stderrTail, /WinError 10048/);
	assert.equal(startup.attempt, 1);
	assert.equal(
		state,
		"detached",
		"gated surfaces stop asking a server that is not there",
	);
	assert.ok(
		seen.indexOf("starting") !== -1 &&
			seen.indexOf("starting") < seen.lastIndexOf("failed"),
		`starting was published before failed: ${seen.join(",")}`,
	);
	assert.equal(m.startupFailureReported(), true);

	const ok = await manager();
	assert.equal(await ok.start(), true);
	assert.equal(ok.getStatusSnapshot().startup.phase, "ready");
	assert.equal(ok.startupFailureReported(), false);
	await ok.stop(false);
});

async function exitAfterDesktopRead(m, updating = false) {
	const read = await m.requestDesktop({ op: "sessions.list", limit: 1 });
	assert.equal(read.status, updating ? 503 : 200);
	const before = m.getStatusSnapshot();
	assert.equal(before.pid, m.process.pid);
	assert.equal(before.owned, true);
	assert.equal(before.updating, updating);
	assert.ok(before.lastTransportAt);
	const pushed = [];
	m.onStatusChange((snapshot) => pushed.push(snapshot));
	const exit = once(m.process, "exit");
	// `/die` calls os._exit(3). Inspect the push and pull used by IPC at exit,
	// before a watchdog tick can repair a stale online or updating signal.
	await fetch(`http://127.0.0.1:${m.port}/die`, {
		signal: AbortSignal.timeout(1000),
	}).catch(() => null);
	assert.deepEqual(await exit, [3, null]);
	m.onStatusChange(null);
	assert.deepEqual(pushed, [m.getStatusSnapshot()]);
	const [snapshot] = pushed;
	assert.deepEqual(
		[snapshot.state, isServerReachable(snapshot.state), snapshot.updating],
		["detached", false, false],
	);
	assert.equal(snapshot.lastTransportAt, null);
	assert.equal(snapshot.detail, snapshot.startup.failure.message);
	assert.equal(m.serverUpdatingTimer, null);
	assert.equal(m.process, null, "the exit handler did not start a replacement");
	return snapshot.startup;
}

test("a server that dies AFTER ready is recorded as stopped, not as a failed start (UX round 1, U2)", async () => {
	const m = await manager();
	assert.equal(await m.start(), true);
	const ready = m.getStatusSnapshot().startup;
	assert.equal(ready.phase, "ready");
	assert.equal(ready.failuresInRow, 0);
	const startup = await exitAfterDesktopRead(m);
	assert.equal(startup.phase, "failed");
	assert.equal(startup.failure.afterReady, true, "flagged as after ready");
	assert.equal(startup.failure.exitCode, 3);
	assert.equal(
		startup.attempt,
		ready.attempt,
		"the ready attempt's record, not a new start",
	);
	assert.equal(startup.startedAt, ready.startedAt);
	assert.equal(
		startup.failure.stderrTail,
		"",
		"the tail was reset at ready: start-up noise is not post-ready evidence (R1)",
	);
	assert.equal(startup.failuresInRow, 0, "the stop was not a try (U9)");
	m.shellEnv = { ...m.shellEnv, FIXTURE_MODE: "early" };
	for (const failures of [1, 2]) {
		assert.equal(await m.restart(), false, `restart ${failures} failed`);
		assert.equal(
			m.getStatusSnapshot().state,
			"detached",
			"a failed retry cannot revive the previous process",
		);
		const failed = m.getStatusSnapshot().startup;
		assert.equal(failed.phase, "failed");
		assert.equal(failed.failure.afterReady, false);
		assert.equal(
			failed.failure.exitCode,
			7,
			"the launcher exited before serving",
		);
		assert.equal(failed.attempt, ready.attempt + failures);
		assert.equal(failed.failuresInRow, failures, "only failed starts count");
	}
	await m.stop(false);
});

test("a port held by a program that is not a Local Operator server is a failed start the band can name, and Restart re-probes (QA round 1, Q2)", async () => {
	/*
	 * `python3 -m http.server` on the port, as QA held it: it answers, but 404 on
	 * `/health`, which is the `silent` occupancy. Before the fix the refusal left
	 * no start-up record, so no band, cause or Restart was shown.
	 */
	const port = await freePort();
	const holder = createHttpServer((_request, reply) => {
		reply.writeHead(404).end();
	});
	await new Promise((resolve) => holder.listen(port, "127.0.0.1", resolve));
	squatters.add(holder);
	const m = await manager();
	m.configuredUrl = `http://127.0.0.1:${port}`;
	m.fallbackSpawnUrls = [];
	assert.equal(await m.start(), false, "nothing spawned over the holder");
	assert.equal(m.process, null);
	const failed = m.getStatusSnapshot();
	assert.equal(failed.startup?.phase, "failed");
	assert.equal(failed.startup.failure.category, "port_in_use");
	assert.ok(
		failed.startup.failure.message.includes(String(port)),
		`the holder sentence names the port: ${failed.startup.failure.message}`,
	);
	assert.equal(failed.startup.attempt, 1, "counted as an attempt (N1)");
	assert.equal(failed.startup.failuresInRow, 1);
	assert.notEqual(
		failed.state,
		"detached",
		"the refusal's own, more precise state is kept",
	);
	assert.equal(m.startupFailureReported(), true, "the window is kept");

	// Still held: Restart re-probes, fails again, and the streak is counted (U4).
	assert.equal(await m.restart(), false);
	assert.equal(m.getStatusSnapshot().startup.failuresInRow, 2);
	assert.equal(m.getStatusSnapshot().startup.attempt, 2);

	// Freed: Restart re-probes and starts on the configured port.
	/*
	 * Close the holder as its process exiting would, then let this process's
	 * fetch pool see it. The holder and the manager share one process here, so
	 * the probe's pooled keep-alive socket is torn down in the same tick and the
	 * first request reads ECONNRESET (an occupant, by design) - measured: an
	 * immediate fetch got ECONNRESET, one 200 ms later ECONNREFUSED. A user's
	 * Restart press comes seconds after the other program quits.
	 */
	holder.closeAllConnections();
	await new Promise((resolve) => holder.close(resolve));
	squatters.delete(holder);
	await new Promise((resolve) => setTimeout(resolve, 200));
	assert.equal(await m.restart(), true, "Restart re-probed the freed port");
	const ready = m.getStatusSnapshot().startup;
	assert.equal(ready.phase, "ready");
	assert.equal(ready.failuresInRow, 0, "ready ends the failure streak");
	assert.equal(m.port, port);
	await m.stop(false);
});

test("a confirmed exit ends the reload fence and the next health tick can recover", async () => {
	const m = await manager("reload");
	assert.equal(await m.start(), true);
	const failed = await exitAfterDesktopRead(m, true);
	assert.equal(failed.failure.afterReady, true);
	m.shellEnv.FIXTURE_MODE = "";
	await m.checkBackendHealth();
	const next = m.getStatusSnapshot();
	assert.equal(next.state, "attached");
	assert.equal(next.startup.phase, "ready");
	assert.equal(next.startup.attempt, failed.attempt + 1);
	assert.equal(next.pid, (await response(m.port)).pid);
	await m.stop(false);
});

test("readiness polls fast while a start is young, then backs off to the flat second", () => {
	/*
	 * Measured (see `readinessPollDelayMs`): an owned serve answers 1.5-2.2 s after
	 * spawn, and a flat 1 s poll reported it 310-772 ms late. The rungs are pinned
	 * here, and so is the invariant the quit failsafe depends on: no wait exceeds
	 * `READINESS_POLL_INTERVAL_MS`, the term it adds up.
	 */
	assert.equal(readinessPollDelayMs(0), 100);
	assert.equal(readinessPollDelayMs(4_999), 100);
	assert.equal(readinessPollDelayMs(5_000), 250);
	assert.equal(readinessPollDelayMs(9_999), 250);
	assert.equal(readinessPollDelayMs(10_000), READINESS_POLL_INTERVAL_MS);
	let waited = 0;
	let attempts = 1;
	while (waited < READINESS_BUDGET_MS) {
		const delay = readinessPollDelayMs(waited);
		assert.ok(delay <= READINESS_POLL_INTERVAL_MS);
		waited += delay;
		attempts += 1;
	}
	/* Same 30 s envelope as the old 30 x 1 s loop; more attempts inside it. */
	assert.equal(READINESS_BUDGET_MS, 30_000);
	assert.equal(waited, 30_000);
	assert.equal(attempts, 91);
});

test("concurrent restarts share cleanup and replacement; final quit wins", async () => {
	const m = await manager();
	assert.equal(await m.start(), true);
	const old = m.process;
	const first = m.restart();
	const second = m.restart();
	assert.equal(first, second);
	assert.equal(await first, true);
	assert.notEqual(m.process, old);
	assert.notEqual(old.signalCode, null);
	assert.equal((await response(m.port)).pid, m.process.pid);
	const restart = m.restart();
	await m.stop(false);
	assert.equal(await restart, false);
	assert.equal(m.process, null);
});

function fakeChild(pid = 99123) {
	const c = new EventEmitter();
	Object.assign(c, {
		pid,
		exitCode: null,
		signalCode: null,
		signals: [],
		kill(s) {
			this.signals.push(s);
			return true;
		},
	});
	return c;
}

function readyChild({ owned = true, pid = process.pid } = {}) {
	const m = new BackendServiceManager();
	// A live PID takes the normal watchdog path, not its dead-PID shortcut.
	const child = fakeChild(process.pid);
	const generation = m.captureServe(child);
	m.startup = { phase: "ready", attempt: 1, startedAt: Date.now() };
	if (pid !== null)
		m.attachDaemon({ url: m.backendUrl, instanceId: "test", pid }, { owned });
	return { m, child, generation };
}

test("a requested or retired child's exit cannot detach a ready server", async () => {
	for (const scenario of ["stop", "closing", "update", "retired"]) {
		const { m, child, generation } = readyChild();
		const stopping =
			scenario === "stop" ? m.stopGeneration(generation, true) : null;
		if (scenario === "closing") m.isAppClosing = true;
		if (scenario === "update") m.setAutoUpdating(true);
		if (scenario === "retired") m.captureServe(fakeChild(child.pid));
		const before = m.getStatusSnapshot();
		child.emit("exit", 1, null);
		await stopping;
		assert.deepEqual(m.getStatusSnapshot(), before, scenario);
	}
});

test("an exit cannot detach a different daemon or overrule a read without a registered PID", () => {
	for (const identity of [
		{ owned: false },
		{ pid: process.pid + 1 },
		{ pid: null },
	]) {
		const { m, child } = readyChild(identity);
		if (identity.pid === null) m.daemonState.recordTransportSuccess();
		child.emit("exit", 1, null);
		const { state, startup } = m.getStatusSnapshot();
		assert.equal(state, identity.pid === null ? "degraded" : "attached");
		assert.equal(startup.failure.afterReady, true);
	}
});

test("in-flight answers from an exited child cannot reopen its update window or reattach it", async (t) => {
	const { m, child } = readyChild();
	m.desktopToken = "synthetic";
	const late = Promise.withResolvers();
	t.mock.method(globalThis, "fetch", async (url) => {
		await late.promise;
		return String(url).endsWith("/health")
			? Response.json({ result: { instance_id: "test", pid: child.pid } })
			: Response.json({ detail: { code: "serve_reloading" } }, { status: 503 });
	});
	const tick = m.checkBackendHealth();
	const read = m.requestDesktop({ op: "sessions.list", limit: 1 });
	const media = m.requestDesktopMedia(
		{ op: "speech.create", request: { text: "test" } },
		null,
	);
	child.emit("exit", 1, null);
	late.resolve();
	await tick;
	assert.equal((await read).status, 503);
	assert.equal((await media).code, "transient.server-updating");
	const { state, updating, lastTransportAt } = m.getStatusSnapshot();
	assert.deepEqual(
		[state, updating, lastTransportAt],
		["detached", false, null],
	);
});

test("stale exit/timer and reused PID never clear or signal replacement", async () => {
	const m = await manager();
	m.shutdownTimeoutMs = { normal: 15, restart: 15, force: 15 };
	const a = fakeChild();
	const ga = m.captureServe(a);
	// The predecessor is signalled but its exit is NOT delivered yet, so the
	// replacement is captured while the predecessor's death is still
	// unconfirmed. That is the ordering the late-exit guard exists for: the
	// reviewer deleted the guard and this suite stayed green, because emitting
	// the predecessor's exit first made the second call a no-op behind `exited`
	// and the line the title names was never reached (review round 1, F2).
	const stopping = m.stopGeneration(ga, true);
	assert.deepEqual(a.signals, ["SIGTERM"]);
	const b = fakeChild(a.pid);
	const gb = m.captureServe(b);
	assert.equal(m.process, b);
	a.exitCode = 0;
	a.emit("exit", 0, null);
	assert.equal(
		m.process,
		b,
		"a retired generation's late exit is not authority",
	);
	assert.equal(
		m.ownedServe,
		gb,
		"manager ownership still names the replacement",
	);
	await stopping;
	await new Promise((r) => setTimeout(r, 40));
	assert.equal(m.process, b);
	assert.deepEqual(a.signals, ["SIGTERM"]);
	assert.deepEqual(b.signals, []);
	b.exitCode = 0;
	b.emit("exit", 0, null);
	m.emergencyStopOwned();
	assert.deepEqual(b.signals, []);
});

test("a handle the OS already reaped is never signalled, however its number is reused", async () => {
	const m = await manager();
	m.shutdownTimeoutMs = { normal: 10, restart: 10, force: 10 };
	const c = fakeChild();
	const gc = m.captureServe(c);
	// `exitCode` set with no `exit` event is what a handle looks like once the OS
	// has reaped the process: the number may already name something else and Node
	// still accepts a `kill()` on it. `canSignal` is the only thing between that
	// handle and a signal to a stranger - the reviewer reduced it to
	// `return true` and the suite stayed green (review round 1, F2), so this pins
	// it behaviourally rather than in a comment.
	c.exitCode = 0;
	await assert.rejects(
		m.stopGeneration(gc, true),
		/unconfirmed/,
		"a reaped handle cannot confirm an exit",
	);
	assert.deepEqual(
		c.signals,
		[],
		"a reaped handle is not a termination authority",
	);
	assert.equal(m.process, c, "fail-closed cleanup keeps ownership");
});

test("unconfirmed cleanup rejects and retains owner; no replacement starts", async () => {
	const m = await manager();
	m.shutdownTimeoutMs = { normal: 5, restart: 5, force: 5 };
	const c = fakeChild();
	m.captureServe(c);
	await assert.rejects(m.stop(true), /unconfirmed/);
	assert.equal(m.process, c);
	assert.equal(await m.start(), false);
	assert.equal(await m.restart(), false);
	assert.deepEqual(c.signals, ["SIGTERM", "SIGKILL"]);
	c.exitCode = 0;
	c.emit("exit", 0, null);
});

test("spawn failure, disabled, external, and never-started managers have zero kills", async () => {
	for (const flag of ["isDisabled", "isExternalBackend", null]) {
		const m = await manager();
		if (flag) m[flag] = true;
		await m.stop(false);
		m.emergencyStopOwned();
		assert.equal(m.process, null);
	}
	const m = await manager();
	const c = fakeChild(undefined);
	c.pid = undefined;
	m.captureServe(c);
	c.emit("error", new Error("ENOENT"));
	await m.stop(false);
	assert.deepEqual(c.signals, []);
});

test("healthy endpoint replacement after owned exit is not termination authority", async () => {
	const m = await manager();
	assert.equal(await m.start(), true);
	await m.stop(true);
	const plan = await ownedServeLaunch([python], m.port, env);
	const replacement = spawn(plan.command, plan.args, {
		env: plan.env,
		stdio: "ignore",
	});
	children.push(replacement);
	await ready(m.port);
	await m.stop(true);
	assert.equal((await response(m.port)).pid, replacement.pid);
});

test("opaque launcher rejected; cli:main entrypoint works without __main__", async () => {
	const opaque = join(home, "opaque");
	writeFileSync(opaque, '#!/bin/sh\nexec python3 -m local_operator "$@"\n');
	assert.throws(() => consoleInterpreter(opaque), /Cannot safely own/);
	assert.equal(consoleInterpreter(join(home, "bin", "local-operator")), python);

	/*
	 * THE /bin/sh EXEC TRICK, IN THE THREE SPELLINGS REAL WRITERS EMIT.
	 *
	 * A shebang cannot carry an interpreter path with a space, and pipx's
	 * default macOS home — `~/Library/Application Support/pipx/venvs` — always
	 * has one, so distlib's `_build_shebang` (pip 26.2.1 vendors distlib 0.4.2)
	 * falls back to a two-line /bin/sh preamble that sh execs and Python reads
	 * as a string literal. The shebang test alone rejected every one of them:
	 * the app quit at startup with "Cannot safely own this backend launcher"
	 * against the install it had itself resolved and classified as pipx
	 * (measured on a real v0.30.10 install; the same venv through a space-free
	 * symlink shebang passed).
	 *
	 * EACH LINE BELOW IS COPIED FROM A LAUNCHER A REAL WRITER EMITTED, quoting
	 * included — the three differ in exactly that quoting, which is why one
	 * chosen spelling was not enough:
	 *   - SINGLE-quoted: `pipx install` into a PIPX_HOME with a space;
	 *   - DOUBLE-quoted: `python3 -m venv '<path with a space>'` on this host
	 *     (distlib's `enquote_executable` wraps a spaced path in double quotes);
	 *   - BARE: `python3 -m venv <space-free path over the cap>` — distlib flips
	 *     to the trick when `len(executable) + len(post_interp) + 3 > 512` on
	 *     darwin, measured here as a plain shebang at a 500-character
	 *     interpreter path and the trick at a 510-character one.
	 */
	const trickPython = join(home, "App Support", "pipx", "bin", "python");
	const longPython = join(
		home,
		...Array.from({ length: 12 }, (_, i) => `${"v".repeat(40)}${i}`),
		"bin",
		"python3.14",
	);
	assert.ok(
		longPython.length + 3 > 512,
		"the bare spelling must be over darwin's cap, or it is not the spelling it claims",
	);
	for (const [name, execLine, interpreter] of [
		["single", `'''exec' '${trickPython}' "$0" "$@"`, trickPython],
		["double", `'''exec' "${trickPython}" "$0" "$@"`, trickPython],
		["bare", `'''exec' ${longPython} "$0" "$@"`, longPython],
	]) {
		const shim = join(home, `pipx-shim-${name}`);
		writeFileSync(
			shim,
			`#!/bin/sh\n${execLine}\n' '''\n# -*- coding: utf-8 -*-\nimport sys\nfrom local_operator.cli import main\nif __name__ == "__main__":\n    sys.exit(main())\n`,
		);
		assert.equal(consoleInterpreter(shim), interpreter, `${name}-quoted shim`);
	}

	// The trick's interpreter must still LOOK like an interpreter…
	const ruby = join(home, "pipx-shim-ruby");
	writeFileSync(
		ruby,
		"#!/bin/sh\n'''exec' '/usr/bin/ruby' \"$0\" \"$@\"\n' '''\nfrom local_operator.cli import main\n",
	);
	assert.throws(() => consoleInterpreter(ruby), /Cannot safely own/);

	// …the file must still import THIS app's entrypoint…
	const foreign = join(home, "pipx-shim-foreign");
	writeFileSync(
		foreign,
		`#!/bin/sh\n'''exec' '${trickPython}' "$0" "$@"\n' '''\nfrom something_else.cli import main\n`,
	);
	assert.throws(() => consoleInterpreter(foreign), /Cannot safely own/);

	// …and only distlib's exact two-line preamble is the trick: an sh wrapper
	// that merely execs a python somewhere in its body stays opaque, even when
	// a commented-out entrypoint import appears later in the file.
	const lookalike = join(home, "pipx-shim-lookalike");
	writeFileSync(
		lookalike,
		`#!/bin/sh\nexec '${trickPython}' "$0" "$@"\n# from local_operator.cli import main\n`,
	);
	assert.throws(() => consoleInterpreter(lookalike), /Cannot safely own/);

	/*
	 * PIPX'S OWN `-E`, ON A SPACE-FREE HOME. The third launcher pipx ships, and
	 * the one neither arm accepted: pipx's
	 * `_add_ignore_environment_to_python_shebang` appends ` -E` whenever the
	 * first line already names a space-free python (and skips Windows), so a
	 * space-free PIPX_HOME — the norm outside macOS, and reachable on macOS by
	 * setting PIPX_HOME — gets a plain shebang carrying that flag rather than
	 * the trick above. QA proved the app quit at startup on both base and head
	 * for exactly this file, through the app's own resolver
	 * (`resolveGlobalConsoleScript({PATH: <pipx bin>})` -> the pipx symlink ->
	 * here).
	 *
	 * The line below is pipx 1.17.5's own output, read back from the launcher
	 * `pipx install` wrote with a space-free PIPX_HOME.
	 */
	const ignoreEnvPython = join(
		home,
		"pipx-flat",
		"venvs",
		"local-operator",
		"bin",
		"python",
	);
	const ignoreEnvShim = join(home, "pipx-shim-ignore-env");
	writeFileSync(
		ignoreEnvShim,
		`#!${ignoreEnvPython} -E\n# -*- coding: utf-8 -*-\nimport sys\nfrom local_operator.cli import main\nif __name__ == "__main__":\n    sys.exit(main())\n`,
	);
	// The interpreter path is resolved from the line; the flag is pipx's own and
	// is NOT returned, because the caller spawns this interpreter directly with
	// its own `-c` payload rather than through the script's shebang.
	assert.equal(consoleInterpreter(ignoreEnvShim), ignoreEnvPython);

	// ONLY that one flag, and only when it is the whole of what follows the
	// path. Every one of these is a launcher this arm must keep refusing, so it
	// cannot decay into "tolerate whatever trails the interpreter".
	for (const [name, shebang] of [
		["interpreter-arg", `#!${ignoreEnvPython} -X utf8`],
		["inline-code", `#!${ignoreEnvPython} -c`],
		["long-flag", `#!${ignoreEnvPython} --flag`],
		["two-flags", `#!${ignoreEnvPython} -E -E`],
		["flag-and-arg", `#!${ignoreEnvPython} -E --flag`],
		["trailing-space", `#!${ignoreEnvPython} -E `],
		["bare-name", "#!python3 -E"],
		["relative", "#!./python -E"],
		["not-a-python", "#!pipx-launcher -E"],
	]) {
		const shim = join(home, `pipx-shim-refused-${name}`);
		writeFileSync(shim, `${shebang}\nfrom local_operator.cli import main\n`);
		assert.throws(
			() => consoleInterpreter(shim),
			/Cannot safely own/,
			`${name} must stay refused`,
		);
	}

	// A foreign interpreter and a foreign entrypoint are still refused WITH the
	// flag present, exactly as they are without it.
	const flaggedRuby = join(home, "pipx-shim-ignore-env-ruby");
	writeFileSync(
		flaggedRuby,
		"#!/usr/bin/ruby -E\nfrom local_operator.cli import main\n",
	);
	assert.throws(() => consoleInterpreter(flaggedRuby), /Cannot safely own/);
	const flaggedForeign = join(home, "pipx-shim-ignore-env-foreign");
	writeFileSync(
		flaggedForeign,
		`#!${ignoreEnvPython} -E\nfrom something_else.cli import main\n`,
	);
	assert.throws(() => consoleInterpreter(flaggedForeign), /Cannot safely own/);
	// The fixture intentionally has no __main__.py; every real HTTP test above
	// exercised the same console entrypoint used by the shipped launcher.
});

test("index quit preserves listeners, waits cleanup, bounds itself and exits nonzero on failure", async () => {
	const source = readFileSync("src/main/index.ts", "utf8");
	// Sliced from the first term of the derivation, so both the arithmetic and the
	// bound the handler arms are inside the code under test rather than assumed
	// from the file above them. The one line APPENDED below is a test probe, never
	// an index.ts line: it exposes the slice's own constants so the assertions can
	// tie the hard deadline (2026-10-11) to the shipped derivation over those same
	// values rather than to a literal that could drift from them.
	const start = source.indexOf("const QUIT_FAILSAFE_MARGIN_MS");
	const end = source.indexOf("// Handle before-quit", start);
	const code = (
		await transform(
			`${source.slice(start, end)}\nglobalThis.__quitSlice = { QUIT_CLEANUP_FAILSAFE_MS, QUIT_EXIT_DEADLINE_MS };`,
			{ loader: "ts" },
		)
	).code;
	for (const outcome of ["ok", "failed", "stuck", "preview", "answer"]) {
		const app = new EventEmitter();
		let quit = 0;
		let exit = null;
		let resolve;
		let reject;
		// Nothing owned to stop: only the preview, or the ask answer, holds the quit.
		const heldByOther = outcome === "preview" || outcome === "answer";
		let done = heldByOther;
		let previewPending = outcome === "preview";
		let answerPending = outcome === "answer";
		const hooks = () => {};
		app.on("before-quit", hooks);
		app.on("will-quit", hooks);
		app.quit = () => quit++;
		app.exit = (c) => {
			exit = c;
		};
		const pending = new Promise((r, j) => {
			resolve = r;
			reject = j;
		});
		let stops = 0;
		// The window-side teardown this branch adds to the same handler reads these
		// two module-scope handles, so the sandbox supplies them. They record rather
		// than assert here: what is asserted is below, beside the handler.
		const viewerEndpointStub = {
			closed: 0,
			close() {
				this.closed++;
			},
		};
		const viewerRecordStub = {
			stopped: 0,
			stop() {
				this.stopped++;
			},
		};
		/*
		 * The quit helper `scheduleReopenAtQuitTerminal` (#755) sits INSIDE this slice
		 * and reads two more module-scope handles that sit ABOVE it - main's own
		 * `activeUpdateService` and `relaunchPending` from `./relaunch-pending` - so
		 * the sandbox supplies them for the same reason it supplies the viewer pair
		 * above. Without them the slice threw `activeUpdateService is not defined`
		 * out of the helper before the handler under test ran a single line.
		 *
		 * `activeUpdateService: null` is the state this test means: no update install
		 * owns the quit, so the terminal schedules the successor. The recorder proves
		 * the helper is on the live path rather than a decorative stub (asserted
		 * below); the record's own exactly-once rule is `relaunch-pending`'s and is
		 * covered by `scripts/relaunch-during-quit-proof.test.mjs`, not restated here.
		 */
		/*
		 * The voice rig's synchronous stop, which the handler runs above the
		 * owned-cleanup guard. Counted, not merely supplied: a stub that only
		 * silenced `qwenVoice is not defined` would stay green if the call were
		 * removed, which is the regression it exists to catch.
		 */
		const qwenVoiceStub = {
			stops: 0,
			stopNow() {
				this.stops++;
			},
		};
		const relaunchPendingStub = {
			scheduled: [],
			hasPending: () => false,
			scheduleOnExit(plan) {
				this.scheduled.push(plan);
			},
		};
		const backendService = {
			isOwnedCleanupComplete: () => done,
			stop: () => {
				stops++;
				return pending;
			},
		};
		// The handler's failsafe is the only timer it arms, so a recorder is enough
		// to drive it: `stuck` is the cleanup that never settles, and the bound is
		// what stops it leaving a windowless app behind (round 1 F5, round 2 F10).
		const timers = [];
		const cleared = [];
		const errors = [];
		/*
		 * The quit's hard deadline (2026-10-11) is CONSTRUCTED inside this slice,
		 * so its two collaborators are supplied like every other binding above -
		 * the SHIPPED functions, bundled from the module `index.ts` imports, so the
		 * deadline the slice computes is the production one and not a paraphrase.
		 * The factory is wrapped to record its input: that is how the tie below
		 * reaches the value the slice actually passed.
		 */
		const deadlineConstructions = [];
		const sandbox = {
			app,
			backendService,
			viewerEndpoint: viewerEndpointStub,
			viewerRecord: viewerRecordStub,
			qwenVoice: qwenVoiceStub,
			stopHeifPreviews: () => (previewPending ? pending : null),
			askAnswers: { leaving: () => (answerPending ? pending : null) },
			activeUpdateService: null,
			relaunchPending: relaunchPendingStub,
			logger: { error: (message) => errors.push(String(message)) },
			LogFileType: { BACKEND: "backend" },
			// The derivation's terms, as the module under test imports them.
			INTERPRETER_RESOLUTION_WORST_MS,
			OWNED_STOP_WORST_MS,
			READINESS_POLL_INTERVAL_MS,
			LAUNCHER_PROBE_WORST_MS,
			/*
			 * The headless first-run deadline sits between the quit failsafe and the
			 * before-quit handler in index.ts, so the extracted slice evaluates it and
			 * the handler reads its `failed()`. Supplying the terms below is the
			 * same rule the binds above follow: the SHIPPED constants and factory,
			 * never a paraphrase of them - the slice's own arithmetic is what the
			 * assertions at the foot of this test tie to `quitExitDeadlineMs`.
			 */
			READINESS_WALL_WORST_MS,
			SHELL_PATH_TIMEOUT_MS,
			SHELL_PATH_ANSWER_GRACE_MS,
			OWNED_RECORD_WINDOW_MS,
			PROBE_TIMEOUT_MS,
			createHeadlessFirstRunSetup,
			/*
			 * The mode is a REAL member of the shipped union and the one that leaves
			 * the setup idle: `begin()` arms only on `headless`. This test is about
			 * the quit paths of a launched, windowed run, and `headless` is covered
			 * by `scripts/window-mode.test.mjs` and the first-run tests.
			 */
			windowLaunch: { mode: "normal" },
			/*
			 * Inert by construction: an idle setup never calls `onFailure`, so this
			 * closure is named at slice-evaluation time and can never run. Left as a
			 * recorder rather than a silent no-op - were it ever reached, `app.quit`
			 * would move and the `quit === 0` assertion below would say so.
			 */
			endHeadlessRun: (why) => errors.push(String(why)),
			createQuitExitDeadline: (input) => {
				deadlineConstructions.push(input);
				return createQuitExitDeadline(input);
			},
			quitExitDeadlineMs,
			setTimeout: (fn, ms) => {
				const timer = { fn, ms, unref: () => {} };
				timers.push(timer);
				return timer;
			},
			clearTimeout: (timer) => cleared.push(timer),
		};
		vm.runInNewContext(code, sandbox);
		let prevented = 0;
		app.emit("will-quit", {
			preventDefault() {
				prevented++;
			},
		});
		assert.equal(
			qwenVoiceStub.stops,
			1,
			"one will-quit pass stops the voice rig exactly once",
		);
		app.emit("will-quit", {
			preventDefault() {
				prevented++;
			},
		});
		// Once per pass, not once per quit: the handler is re-entered by design and
		// `stopNow` is idempotent, so the second pass stops it again.
		assert.equal(qwenVoiceStub.stops, 2);
		assert.equal(stops, heldByOther ? 0 : 1);
		assert.equal(quit, 0);
		assert.equal(
			exit,
			null,
			"the quit is held while the cleanup, preview or answer is pending",
		);
		assert.equal(prevented, 2);
		assert.ok(app.listeners("before-quit").includes(hooks));
		assert.ok(app.listeners("will-quit").includes(hooks));
		assert.equal(timers.length, 1, "the quit armed exactly one bound");
		/*
		 * ...AND THE HARD DEADLINE THE SLICE CONSTRUCTED IS THE SHIPPED DERIVATION
		 * (2026-10-11 incident). The object is exercised for real by
		 * `scripts/window-mode.test.mjs`; what belongs HERE is that `index.ts`
		 * builds it from the terms above - one construction, and the number it
		 * carries equals the shipped function applied to the failsafe the slice
		 * itself derived, so a literal drifting in either place fails this case.
		 */
		const quitSlice = sandbox.__quitSlice;
		assert.equal(
			deadlineConstructions.length,
			1,
			"the slice constructs the quit's hard deadline exactly once",
		);
		assert.equal(
			deadlineConstructions[0].timeoutMs,
			quitSlice.QUIT_EXIT_DEADLINE_MS,
			"the constructed deadline carries the slice's own derived value",
		);
		assert.equal(
			quitSlice.QUIT_EXIT_DEADLINE_MS,
			quitExitDeadlineMs({
				quitCleanupFailsafeMs: quitSlice.QUIT_CLEANUP_FAILSAFE_MS,
			}),
			"the deadline must be DERIVED from the bounds in front of it, not a literal",
		);
		// The branch's teardown sits ABOVE the owned-cleanup guard, so it runs on the
		// early-return path too — the case where there is no owned backend to stop and
		// the record would otherwise be left advertising a port nothing listens on.
		// Without the stubs above this path threw `viewerEndpoint is not defined`
		// (review round 4's rebase); with them it is asserted rather than assumed.
		assert.ok(
			viewerEndpointStub.closed >= 1,
			"the viewer endpoint is closed on the quit path",
		);
		assert.ok(
			viewerRecordStub.stopped >= 1,
			"the viewer record is removed on the quit path",
		);
		/*
		 * ...AND ITS PLACEMENT IS OBSERVED, NOT JUST ITS EFFECT (review round 5,
		 * R5-3). The two assertions above are satisfied wherever the teardown sits,
		 * because the two emissions before them both run it — so moving it BELOW the
		 * guard left every case green while the comment claimed otherwise. This third
		 * emission is the early-return path itself: `done` is true, so the guard
		 * returns without stopping anything (asserted by `prevented` not moving), and
		 * only a teardown placed above that return runs.
		 */
		done = true;
		previewPending = false;
		answerPending = false;
		const stoppedBeforeEarlyReturn = viewerRecordStub.stopped;
		const preventedBeforeEarlyReturn = prevented;
		app.emit("will-quit", {
			preventDefault() {
				prevented++;
			},
		});
		assert.equal(
			prevented,
			preventedBeforeEarlyReturn,
			"the owned-cleanup guard returned early, so this pass prevented nothing",
		);
		assert.ok(
			viewerRecordStub.stopped > stoppedBeforeEarlyReturn,
			"the viewer record is removed on the early-return path too, so the teardown must sit above the guard",
		);
		/*
		 * Called at least once, never counted exactly: the helper is reached on
		 * every pass, and `app.quit()` re-enters the handler, so the number of
		 * reaches is the passes' and not the record's - `relaunch-pending` is what
		 * makes the effect once. What this pins is that the stub is the path the
		 * slice really takes, not a binding supplied to stop a ReferenceError.
		 */
		assert.ok(
			relaunchPendingStub.scheduled.length >= 1,
			"the terminal completes a recorded reopen instead of stranding it (#755)",
		);
		// Pinned to the derivation, not to a literal (round 3, F12): the bound must
		// cover every step the quit waits on, and it must not be an order of
		// magnitude above them either. Asserting a bare `<= 60_000` is what forbade
		// the correct bound and let the 60 s constant survive its own arithmetic.
		const derived =
			LAUNCHER_PROBE_WORST_MS +
			INTERPRETER_RESOLUTION_WORST_MS +
			OWNED_STOP_WORST_MS +
			READINESS_POLL_INTERVAL_MS;
		assert.ok(
			timers[0].ms >= derived,
			`bound ${timers[0].ms} ms must cover the ${derived} ms it waits on`,
		);
		assert.ok(
			timers[0].ms <= derived + 15_000,
			`bound ${timers[0].ms} ms must stay within its margin of ${derived} ms`,
		);
		if (outcome === "failed") reject(Error("cleanup"));
		else if (outcome === "ok" || heldByOther) {
			done = true;
			resolve();
		}
		if (outcome === "stuck") {
			await new Promise((r) => setImmediate(r));
			assert.equal(
				exit,
				null,
				"nothing exits while the cleanup is still running",
			);
			timers[0].fn();
			assert.equal(
				exit,
				1,
				"the bound exits rather than leaving the app windowless",
			);
			assert.match(
				errors.join("\n"),
				/Owned backend cleanup did not finish within \d+ ms/,
			);
			continue;
		}
		await new Promise((r) => setImmediate(r));
		/*
		 * A COMPLETED CLEANUP EXITS UNCONDITIONALLY (review round 1, M1). The
		 * continuation used to re-`quit()`, and a re-entered `will-quit` could
		 * cancel that second quit again while its own guard returned without arming
		 * anything — the windowed first quit sitting windowless until a second one
		 * (QA round 1, Q-1). `app.exit(0)` cannot be cancelled by the re-entry, so
		 * the settled case is `exit`, not `quit`. The failed case is unchanged: the
		 * catch's own `app.exit(1)`.
		 */
		assert.equal(quit, 0);
		assert.equal(exit, outcome === "failed" ? 1 : 0);
		assert.equal(
			cleared.length,
			1,
			"a settled cleanup puts its bound out rather than leaving it to fire",
		);
	}
});

test("index will-quit hands off a pre-staged stay-closed update only at clean exit terminals", async () => {
	const source = readFileSync("src/main/index.ts", "utf8");
	const start = source.indexOf("const QUIT_FAILSAFE_MARGIN_MS");
	const end = source.indexOf("// Handle before-quit", start);
	const code = (await transform(source.slice(start, end), { loader: "ts" }))
		.code;

	const runScenario = async ({
		outcome,
		headlessFailed = false,
		reopenPending = false,
	}) => {
		const app = new EventEmitter();
		const events = [];
		let exit = null;
		let resolve;
		let reject;
		let done = outcome === "sync-clean" || outcome === "preview";
		const previewPending = outcome === "preview";
		app.quit = () => events.push("quit");
		app.exit = (c) => {
			exit = c;
			events.push(`exit:${c}`);
		};
		app.relaunch = () => events.push("relaunch");
		const pending = new Promise((r, j) => {
			resolve = r;
			reject = j;
		});
		const timers = [];
		let stayClosed = false;
		const activeUpdateService = {
			handoffs: 0,
			handoffStagedUpdateForExplicitQuit() {
				this.handoffs++;
				stayClosed = true;
				events.push("handoff-explicit-quit");
				return true;
			},
			inFlightInstallOwnsRelaunch() {
				return stayClosed;
			},
		};
		const relaunchPendingStub = {
			hasPending: () => reopenPending,
			scheduleOnExit() {
				events.push("schedule-reopen");
			},
		};
		const backendService = {
			isOwnedCleanupComplete: () => done,
			stop: (isRestart) => {
				events.push(`backend-stop:${isRestart}`);
				return pending;
			},
		};
		const sandbox = {
			app,
			backendService,
			viewerEndpoint: { close() {} },
			viewerRecord: { stop() {} },
			qwenVoice: { stopNow() {} },
			stopHeifPreviews: () => (previewPending ? pending : null),
			askAnswers: { leaving: () => null },
			activeUpdateService,
			relaunchPending: relaunchPendingStub,
			logger: {
				info: () => {},
				warn: () => {},
				error: () => {},
			},
			LogFileType: { BACKEND: "backend" },
			INTERPRETER_RESOLUTION_WORST_MS,
			OWNED_STOP_WORST_MS,
			READINESS_POLL_INTERVAL_MS,
			LAUNCHER_PROBE_WORST_MS,
			READINESS_WALL_WORST_MS,
			SHELL_PATH_TIMEOUT_MS,
			SHELL_PATH_ANSWER_GRACE_MS,
			OWNED_RECORD_WINDOW_MS,
			PROBE_TIMEOUT_MS,
			createHeadlessFirstRunSetup: () => ({
				failed: () => headlessFailed,
			}),
			windowLaunch: { mode: "normal" },
			endHeadlessRun: () => {},
			createQuitExitDeadline,
			quitExitDeadlineMs,
			setTimeout: (fn, ms) => {
				const timer = { fn, ms, unref: () => {} };
				timers.push(timer);
				return timer;
			},
			clearTimeout: () => {},
		};
		vm.runInNewContext(code, sandbox);
		app.emit("will-quit", { preventDefault() {} });
		if (outcome === "ok" || outcome === "preview") {
			done = true;
			resolve();
			await new Promise((r) => setImmediate(r));
		} else if (outcome === "failed") {
			reject(new Error("cleanup failed"));
			await new Promise((r) => setImmediate(r));
		} else if (outcome === "stuck") {
			timers[0].fn();
		}
		return { handoffs: activeUpdateService.handoffs, events, exit };
	};

	// Clean async backend stop: handoff runs ONCE after backendService.stop(false)
	// and BEFORE scheduleReopenAtQuitTerminal() (which stands down).
	const asyncOk = await runScenario({ outcome: "ok" });
	assert.equal(asyncOk.handoffs, 1);
	assert.equal(asyncOk.exit, 0);
	assert.ok(
		asyncOk.events.indexOf("backend-stop:false") <
			asyncOk.events.indexOf("handoff-explicit-quit"),
		`expected handoff after backend stop: ${JSON.stringify(asyncOk.events)}`,
	);
	assert.equal(
		asyncOk.events.lastIndexOf("schedule-reopen") <
			asyncOk.events.indexOf("handoff-explicit-quit"),
		true,
		`expected scheduleReopenAtQuitTerminal to stand down after handoff: ${JSON.stringify(asyncOk.events)}`,
	);

	// Clean async preview-only cleanup: handoff runs ONCE.
	const asyncPreview = await runScenario({ outcome: "preview" });
	assert.equal(asyncPreview.handoffs, 1);
	assert.equal(asyncPreview.exit, 0);

	// Clean sync early return: handoff runs ONCE.
	const syncClean = await runScenario({ outcome: "sync-clean" });
	assert.equal(syncClean.handoffs, 1);

	// Negative controls: NEVER hand off on failure, failsafe, failed first-run,
	// or pending user reopen.
	for (const [label, opts] of [
		["failed cleanup", { outcome: "failed" }],
		["stuck failsafe", { outcome: "stuck" }],
		["sync headless failed", { outcome: "sync-clean", headlessFailed: true }],
		["async headless failed", { outcome: "ok", headlessFailed: true }],
		["sync reopen pending", { outcome: "sync-clean", reopenPending: true }],
		["async reopen pending", { outcome: "ok", reopenPending: true }],
	]) {
		const result = await runScenario(opts);
		assert.equal(
			result.handoffs,
			0,
			`${label} must never invoke explicit-Quit handoff (${JSON.stringify(result.events)})`,
		);
	}
});

test("native update handoff awaits owned cleanup before markers/watchdog/install", async () => {
	const source = readFileSync("src/main/update-service.ts", "utf8").replace(
		/\r\n/g,
		"\n",
	);
	// The IPC lease is exercised through registered handlers in update-robustness;
	// this slice pins the ordering of effects within the native handoff itself.
	// `quit-and-install` now delegates to `prepareAppInstall` and `commitAppInstall`
	// (shared with the combined updater), so all three are compiled together into a
	// minimal class to exercise the real source end-to-end.
	const start = source.indexOf(
		'this.registerStandaloneAppOperation("quit-and-install",',
	);
	const end = source.indexOf("ipcMain.handle(", start);
	assert.ok(start !== -1 && end > start, "app install registration not found");
	const sliceMethod = (signature) => {
		const methodStart = source.indexOf(signature);
		const methodEnd = source.indexOf("\n\t}\n", methodStart);
		assert.ok(
			methodStart !== -1 && methodEnd > methodStart,
			`${signature.trim()} not found`,
		);
		return source.slice(methodStart, methodEnd + "\n\t}\n".length);
	};
	const prepareMethod = sliceMethod("\tprivate async prepareAppInstall(");
	const commitMethod = sliceMethod("\tprivate async commitAppInstall(");
	const code = (
		await transform(
			`class UpdateHandoffSlice {\n${prepareMethod}\n${commitMethod}\n\tregister() {\n${source.slice(start, end)}\n\t}\n}\nUpdateHandoffSlice;`,
			{ loader: "ts" },
		)
	).code;
	for (const failed of [false, true]) {
		const actions = [];
		const stopArgs = [];
		let resolve;
		let reject;
		const pending = new Promise((r, j) => {
			resolve = r;
			reject = j;
		});
		let handler;
		const context = {
			logger: { info() {}, error() {} },
			LogFileType: { UPDATE_SERVICE: "update" },
			/*
			 * `isPackaged` is read in this same slice by the guard that keeps an
			 * unpackaged instance out of the shared marker the packaged app reads, and
			 * this handoff only ever runs in a packaged app - so the context has to
			 * answer it, or the handler returns before the cleanup this test is about.
			 */
			app: {
				getVersion: () => "9.9.8",
				isPackaged: true,
				quit: () => actions.push("app-quit"),
			},
			/*
			 * The handler now reads the MAIN locale store when it decides whether the
			 * pending marker may carry a language. This slice is about the ORDER of the
			 * owned cleanup against the marker, watchdog and install, so the harness
			 * supplies the store's production initial state: `{ "en", "default" }`.
			 * That keeps the marker language absent (the honest pre-negotiation shape)
			 * while leaving the real locale ownership in `src/i18n/locale.ts`. The
			 * validator is the same structural contract, present so a future case that
			 * sets `source: "backend"` can exercise the branch rather than throw.
			 */
			currentLocaleState: () => ({ locale: "en", source: "default" }),
			isLanguageTag: (value) =>
				typeof value === "string" &&
				/^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/.test(value),
			writePendingInstallMarker: (_, marker) => {
				actions.push("marker");
				return marker;
			},
			clearPendingInstallMarker: () => {
				actions.push("clear-marker");
			},
			autoUpdater: {
				quitAndInstall: () => actions.push("quit-and-install"),
			},
			process: { platform: "darwin" },
		};
		const Slice = vm.runInNewContext(code, context);
		const owner = Object.assign(Object.create(Slice.prototype), {
			updateStage: "idle",
			registerStandaloneAppOperation: (_, run) => {
				handler = run;
			},
			runInstallPreflight: async () => null,
			/*
			 * The app-owned staging is a collaborator of this handler now, and this
			 * slice is about the ORDER of the owned cleanup against the handoff - so it
			 * is stubbed to refuse, which is the Squirrel path this case pins
			 * (`stageInstallerHandoff` refusing is exactly "stage it the old
			 * way"). The direct path's own ordering is pinned in
			 * `scripts/update-shipit.test.mjs`, against the shipped service rather than
			 * a slice.
			 */
			stageInstallerHandoff: async () => ({ kind: "fallback" }),
			startInstaller: () => null,
			abortInstaller: () => actions.push("abort"),
			startNativeFallback: () => actions.push("install"),
			/*
			 * The pre-quit phases are announced on the update surface (UX U5), and this
			 * slice has no renderer: what is asserted here is the ORDER of the owned
			 * cleanup against the handoff, and the phases are asserted against the
			 * shipped service in `scripts/update-shipit.test.mjs`.
			 */
			reportInstallProgress: () => {},
			sendInstallBlock: () => actions.push("block"),
			backendService: {
				stop: (preserveAutoUpdating) => {
					stopArgs.push(preserveAutoUpdating);
					actions.push("stop");
					return pending;
				},
				checkIsAutoUpdating: () => false,
				setAutoUpdating: () => {},
			},
			lastUpdateInfo: { version: "9.9.9" },
			launchWatchdog: () => {
				actions.push("watchdog");
				return null;
			},
			markerDir: () => home,
			downloadHelper: () => null,
		});
		owner.register();
		assert.equal(typeof handler, "function", "quit-and-install handler bound");
		const result = handler(() => () => {});
		await new Promise((r) => setImmediate(r));
		assert.deepEqual(actions, ["stop"]);
		assert.deepEqual(stopArgs, [false]);
		assert.equal(owner.updateStage, "installing");
		if (failed) reject(Error("unconfirmed"));
		else resolve();
		assert.equal(await result, !failed);
		assert.deepEqual(
			actions,
			failed ? ["stop"] : ["stop", "watchdog", "marker", "install"],
		);
		assert.equal(owner.updateStage, failed ? "idle" : "installing");
	}
	assert.doesNotMatch(
		source,
		/registerBackendShutdown|forceTerminateBackendProcess|removeAllListeners\("before-quit"\)/,
	);
	for (const file of [
		"src/main/index.ts",
		"src/main/backend/backend-service.ts",
		"src/main/update-service.ts",
	]) {
		assert.doesNotMatch(
			readFileSync(file, "utf8"),
			/pkill|taskkill|ps aux|pgrep|wmic process/,
		);
	}
});

/**
 * The only way this suite can hold a Windows identity: there is no Windows host
 * here, so the launch plan is asserted rather than observed. What that proves is
 * the DECISION (which interpreter, with which environment, and which refusal),
 * not the platform - that a real Windows redirector reaches serve this way is
 * reasoned from CPython's documented venv layout and remains unverified without
 * a Windows host, as the PR thread says.
 */
/**
 * The probe now runs its own child - it has to be able to escalate its kill -
 * so the seam in these fixture bundles is `spawn`, not `execFile`.
 *
 * Each queued outcome is one answer: an identity array, `{ spawnError }` for a
 * candidate that is not there, `{ exit: { code, stderr } }` for one that ran and
 * failed, or `{ hang: true }` for one that never answers - which is how the
 * ceiling, the retry and the escalation are exercised without waiting out a real
 * 30 s ceiling. A `hang` child answers SIGKILL the way a real process does, and
 * records the signals it was sent, so the escalation is asserted rather than
 * assumed.
 */
function probeChild(outcome) {
	// An exhausted queue means the probe answered nothing useful, which is a child
	// that never answers - the same shape as `hang`.
	const answer = outcome ?? { hang: true };
	const child = new EventEmitter();
	child.pid = 40000 + Math.floor(Math.random() * 1000);
	child.stdout = new EventEmitter();
	child.stderr = new EventEmitter();
	child.signals = [];
	globalThis.__probeChildren ??= [];
	globalThis.__probeChildren.push(child);
	child.kill = (signal) => {
		child.signals.push(signal);
		if (signal === "SIGKILL")
			setImmediate(() => child.emit("close", null, signal));
		return true;
	};
	setImmediate(() => {
		if (answer.hang) return;
		if (answer.spawnError) {
			const error = new Error(answer.spawnError);
			error.code = answer.spawnError;
			child.emit("error", error);
			return;
		}
		if (answer.exit) {
			if (answer.exit.stderr)
				child.stderr.emit("data", Buffer.from(answer.exit.stderr));
			child.emit("close", answer.exit.code, null);
			return;
		}
		child.stdout.emit("data", Buffer.from(JSON.stringify(answer)));
		child.emit("close", 0, null);
	});
	return child;
}
globalThis.__probeChild = probeChild;

const probeStub = {
	name: "interpreter-probe",
	setup(builder) {
		// Only `spawn` is replaced - plus `execFileSync` with a live, non-zombie
		// answer for the `ps -o state=` probe discovery spends on a quiet record -
		// and only for the modules under test: every other child_process export
		// keeps working, so the bundle stays real.
		builder.onResolve({ filter: /^node:child_process$/ }, (args) =>
			args.namespace === "probe"
				? { path: "node:child_process", external: true }
				: { path: "probe", namespace: "probe" },
		);
		builder.onLoad({ filter: /.*/, namespace: "probe" }, () => ({
			loader: "js",
			contents:
				'export { exec, execFile, spawnSync } from "node:child_process"; export function execFileSync() { return "S"; } export function spawn(command,args,options){globalThis.__probeCalls.push({command,args,options});return globalThis.__probeChild(globalThis.__probeResults.shift());}',
		}));
	},
};

test("Windows launch spawns the venv's base interpreter, and refuses one that is not direct", async () => {
	const fixture = await buildFixture([isolatedMain(), probeStub]);
	globalThis.__probeCalls = [];
	// `Scripts\python.exe` inside any venv - a `uv`/`pipx` tool env and the
	// bundled venv alike - is a redirector that starts the base interpreter as
	// its own child. Owning the redirector would not own serve, and reaching the
	// child is a process-tree sweep, so the plan must name the BASE interpreter
	// with the venv's own import paths, and prove the base reported itself
	// (review round 1, F1).
	globalThis.__probeResults = [
		[
			"/venv/Scripts/python.exe",
			"/base/python.exe",
			true,
			["/venv/Lib/site-packages"],
		],
		["/base/python.exe", "/base/python.exe", true, ["/base/Lib/site-packages"]],
	];
	const plan = await fixture.ownedServeLaunch(
		["/venv/Scripts/python.exe"],
		12345,
		env,
		"win32",
	);
	assert.equal(plan.command, "/base/python.exe");
	assert.deepEqual(plan.args, [
		"-c",
		"from local_operator.cli import main; main()",
		"serve",
		"--port",
		"12345",
	]);
	assert.match(
		globalThis.__probeCalls[0].args[1],
		/from local_operator.cli import main/,
	);
	assert.equal(globalThis.__probeCalls[1].command, "/base/python.exe");
	assert.equal(
		plan.env.PYTHONPATH,
		`/venv/Lib/site-packages;${env.PYTHONPATH}`,
		"the base is told where the venv's own packages are, before any existing path",
	);
	assert.equal(
		globalThis.__probeCalls[1].options.env.PYTHONPATH,
		plan.env.PYTHONPATH,
		"the base was probed with the environment it will be spawned with",
	);

	// An interpreter that already IS the base needs no second probe and no
	// environment change - one code path, decided from the interpreter's report.
	globalThis.__probeCalls = [];
	globalThis.__probeResults = [
		["/base/python.exe", "/base/python.exe", true, ["/base/Lib/site-packages"]],
	];
	const direct = await fixture.ownedServeLaunch(
		["/base/python.exe"],
		12345,
		env,
		"win32",
	);
	assert.equal(direct.command, "/base/python.exe");
	assert.equal(
		direct.env,
		env,
		"a direct interpreter needs no environment change",
	);
	assert.equal(globalThis.__probeCalls.length, 1);

	// The base must report ITSELF, or the PID captured would not be serve.
	globalThis.__probeResults = [
		["/venv/Scripts/python.exe", "/base/python.exe", true, ["/venv/Lib"]],
		["/other/python.exe", "/other/python.exe", true, []],
	];
	await assert.rejects(
		fixture.ownedServeLaunch(["/venv/Scripts/python.exe"], 12345, env, "win32"),
		/reported itself as \/other\/python\.exe/,
	);

	// A base that cannot import the CLI even with the venv's paths is refused in
	// the terms a user can act on, rather than the app being unusable.
	globalThis.__probeResults = [
		["/venv/Scripts/python.exe", "/base/python.exe", true, ["/venv/Lib"]],
		["/base/python.exe", "/base/python.exe", false, []],
	];
	await assert.rejects(
		fixture.ownedServeLaunch(["/venv/Scripts/python.exe"], 12345, env, "win32"),
		/cannot import local_operator\.cli even with the venv's own import paths/,
	);

	// A candidate that is not there is one rejected claim, not the end of the
	// search: the next claim gets its own probe and can win (review round 2, F8).
	globalThis.__probeCalls = [];
	globalThis.__probeResults = [
		{ spawnError: "ENOENT" },
		["/venv/Scripts/python.exe", "/base/python.exe", true, ["/venv/Lib"]],
		["/base/python.exe", "/base/python.exe", true, []],
	];
	const afterMissing = await fixture.ownedServeLaunch(
		["/gone/python.exe", "/venv/Scripts/python.exe"],
		12345,
		env,
		"win32",
	);
	assert.equal(afterMissing.command, "/base/python.exe");
	assert.deepEqual(
		globalThis.__probeCalls.map((call) => call.command),
		["/gone/python.exe", "/venv/Scripts/python.exe", "/base/python.exe"],
		"the absent candidate is probed first, rejected, and the next one takes over",
	);

	// POSIX is unchanged: the same plan shape, and the environment untouched.
	globalThis.__probeCalls = [];
	globalThis.__probeResults = [
		["/python/python", "/python/python", true, ["/python/lib"]],
	];
	const posix = await fixture.ownedServeLaunch(["/python/python"], 12345, env);
	assert.equal(posix.command, "bash");
	assert.equal(posix.env, env, "the POSIX plan passes its environment through");
	// biome-ignore lint/performance/noDelete: this teardown returns the fixture global to ABSENT, which is the state the harness's own `globalThis.__…` checks read; `= undefined` would leave the property present.
	delete globalThis.__probeResults;
	// biome-ignore lint/performance/noDelete: this teardown returns the fixture global to ABSENT, which is the state the harness's own `globalThis.__…` checks read; `= undefined` would leave the property present.
	delete globalThis.__probeCalls;
});

test("a slow first probe is retried, and a stuck interpreter is killed and reported", async () => {
	const fixture = await buildFixture([isolatedMain(), probeStub]);
	// Milliseconds, so the ceiling, the retry and the escalation are measured
	// rather than waited out; production uses the module's own defaults.
	const tight = { totalMs: 4_000, attemptMs: 300, graceMs: 60, slackMs: 60 };
	globalThis.__probeCalls = [];
	globalThis.__probeChildren = [];
	// The probe pays a cold import of the CLI. Failing closed on the first slow
	// attempt turned a loaded machine's first run into a blocking modal with no
	// retry in that launch (QA round 2, observation 2), so a timeout is retried
	// once - the attempt that timed out warmed the bytecode cache.
	globalThis.__probeResults = [
		{ hang: true },
		["/python/python", "/python/python", true, []],
	];
	const plan = await fixture.ownedServeLaunch(
		["/python/python"],
		4321,
		env,
		"darwin",
		tight,
	);
	assert.equal(globalThis.__probeCalls.length, 2, "a timeout is retried once");
	assert.deepEqual(plan.args.slice(-2), ["--port", "4321"]);

	// A stuck interpreter: the first attempt is escalated - SIGTERM, then SIGKILL
	// when it does not die - the retry is spent, and the failure names the ceiling
	// instead of hanging the start path. `execFile`'s single signal is what left
	// this promise pending for good (review round 2, F9).
	globalThis.__probeCalls = [];
	globalThis.__probeChildren = [];
	globalThis.__probeResults = [{ hang: true }, { hang: true }];
	const started = Date.now();
	await assert.rejects(
		fixture.ownedServeLaunch(["/python/python"], 4321, env, "darwin", tight),
		/did not answer an identity probe within \d+ ms/, // the effective ceiling, which the shared budget can reduce
	);
	assert.ok(
		Date.now() - started < 3_000,
		"both attempts and their escalation fit inside the budget",
	);
	assert.equal(
		globalThis.__probeCalls.length,
		2,
		"a stuck interpreter is not retried forever",
	);
	assert.deepEqual(
		globalThis.__probeChildren.map((child) => child.signals),
		[
			["SIGTERM", "SIGKILL"],
			["SIGTERM", "SIGKILL"],
		],
		"each attempt escalates past a SIGTERM the interpreter ignored",
	);
	// biome-ignore lint/performance/noDelete: this teardown returns the fixture global to ABSENT, which is the state the harness's own `globalThis.__…` checks read; `= undefined` would leave the property present.
	delete globalThis.__probeResults;
	// biome-ignore lint/performance/noDelete: this teardown returns the fixture global to ABSENT, which is the state the harness's own `globalThis.__…` checks read; `= undefined` would leave the property present.
	delete globalThis.__probeCalls;
	// biome-ignore lint/performance/noDelete: this teardown returns the fixture global to ABSENT, which is the state the harness's own `globalThis.__…` checks read; `= undefined` would leave the property present.
	delete globalThis.__probeChildren;
});

test("interpreter candidates are claims: a later one is admitted when an earlier one is not there", async () => {
	// The real probe path with real children. The first claim cannot be probed at
	// all, the second is this suite's fixture interpreter, which really does import
	// the fixture `local_operator.cli` - so a wrong guess about where an interpreter
	// lives costs one probe instead of the app (review round 2, F8).
	const missing = join(home, "not-an-interpreter", "python");
	const plan = await ownedServeLaunch([missing, python], await freePort(), env);
	assert.equal(plan.command, "bash");
	assert.equal(
		plan.args[3],
		python,
		"the plan names the candidate that proved itself, not the first one offered",
	);

	await assert.rejects(
		ownedServeLaunch(
			[missing, join(home, "also-missing-python")],
			await freePort(),
			env,
			"darwin",
			{ totalMs: 2_000, attemptMs: 500, graceMs: 60, slackMs: 60 },
		),
		/No backend interpreter could be proven[\s\S]*not-an-interpreter[\s\S]*uv tool install local-operator/,
	);

	// No claims at all is its own message rather than a probe against nothing.
	await assert.rejects(
		ownedServeLaunch([], await freePort(), env),
		/No backend interpreter was resolved/,
	);
});

test("PATH discovery is not paid when a claim above it proves out", async () => {
	// Round 3, F14: the two discovery children are start-path latency, and
	// therefore quit-path latency, so they are asked for only after every claim
	// above them has failed.
	let asked = 0;
	const plan = await ownedServeLaunch(
		[python],
		await freePort(),
		env,
		"darwin",
		{},
		async () => {
			asked++;
			return [];
		},
	);
	assert.equal(asked, 0, "an admitted claim must not pay for PATH discovery");
	assert.equal(plan.args[3], python);

	let askedWhenNeeded = 0;
	await assert.rejects(
		ownedServeLaunch(
			[join(home, "not-here", "python")],
			await freePort(),
			env,
			"darwin",
			{ totalMs: 2_000, attemptMs: 500, graceMs: 60, slackMs: 60 },
			async () => {
				askedWhenNeeded++;
				return [];
			},
		),
		/No backend interpreter could be proven/,
	);
	assert.equal(
		askedWhenNeeded,
		1,
		"the fallback claims are asked when nothing above them proved out",
	);
});

test("an interpreter that exists but is not the backend is rejected, and the next claim is admitted", async () => {
	// Round 3, F13: the branch this fix depends on most - a real system Python
	// that cannot import the CLI - was carried by a comment and by no test. A path
	// that exists is not a backend; the probe decides.
	const probeEnv = { ...env };
	// biome-ignore lint/performance/noDelete: an ABSENT `PYTHONPATH` is not an empty one here - `PYTHONPATH=""` puts the cwd on `sys.path`, which is exactly the fixture this probe must not be able to import.
	delete probeEnv.PYTHONPATH;
	const wrong = [
		"/usr/bin/python3",
		"/opt/homebrew/bin/python3",
		"/usr/local/bin/python3",
	].find(
		(candidate) =>
			existsSync(candidate) &&
			spawnSync(candidate, ["-c", "import local_operator"], { env: probeEnv })
				.status !== 0,
	);
	if (!wrong) return; // no interpreter on this host without the fixture on its path

	// A second interpreter that really is a backend, carrying the fixture package
	// in its own site-packages so one environment serves both claims.
	const venv = join(home, "second-claim-venv");
	if (!existsSync(join(venv, "bin", "python"))) {
		const made = spawnSync(python, ["-m", "venv", "--without-pip", venv], {
			env: probeEnv,
			encoding: "utf8",
		});
		assert.equal(made.status, 0, made.stderr);
		const site = spawnSync(
			join(venv, "bin", "python"),
			["-c", "import site; print(site.getsitepackages()[0])"],
			{ env: probeEnv, encoding: "utf8" },
		).stdout.trim();
		cpSync(join(home, "local_operator"), join(site, "local_operator"), {
			recursive: true,
		});
	}
	const second = join(venv, "bin", "python");
	const wide = {
		totalMs: 20_000,
		attemptMs: 10_000,
		graceMs: 200,
		slackMs: 200,
	};
	const plan = await ownedServeLaunch(
		[wrong, second],
		await freePort(),
		probeEnv,
		"darwin",
		wide,
	);
	assert.equal(
		realpathSync(plan.args[3]),
		realpathSync(second),
		"the plan names the claim that proved itself, not the one that merely exists",
	);

	// And the rejected claim's message carries the cause rather than only the
	// traceback header it starts with (round 4, Q-21).
	await assert.rejects(
		ownedServeLaunch([wrong], await freePort(), probeEnv, "darwin", wide),
		/ImportError|ModuleNotFoundError/,
	);
});

test("a start failure during a shutdown is logged, and raises no modal", async () => {
	// Round 4, Q-20: `showErrorBox` parks the main thread, and the quit's bound is
	// a timer on that thread - so a failure raised while a quit is in flight must
	// not raise one. Driven directly, because the timing inside a start is not
	// something a test can hold still.
	const { BackendServiceManager: Manager } = await buildFixture([
		isolatedMain(
			"(title,message)=>{globalThis.__dialog.push([title,message]);}",
		),
	]);
	Manager.prototype.loadShellEnvironment = async () => {};
	globalThis.__dialog = [];
	const m = new Manager();
	m.shellEnv = { ...env };
	m.isDisabled = false;
	/*
	 * The hand-built managers in this file NAME THEIR OWN ADDRESS (review round 1,
	 * R1-2): the spawn gate asks `configuredUrl`, and a manager that sets only
	 * `port`/`backendUrl` resolves whatever the fixture's config module says -
	 * `http://127.0.0.1:1111` here, which on this machine is the operator's LIVE app.
	 * That is what made one of these tests' results a property of the box it ran on.
	 */
	m.port = await freePort();
	m.backendUrl = `http://127.0.0.1:${m.port}`;
	m.configuredUrl = m.backendUrl;

	m.isAppClosing = false;
	m.reportStartFailure("Backend Error", "the backend did not start");
	assert.equal(
		globalThis.__dialog.length,
		1,
		"an ordinary start failure still tells the user",
	);
	assert.equal(m.isShuttingDown(), false);

	globalThis.__dialog = [];
	m.isAppClosing = true;
	m.reportStartFailure("Backend Error", "the backend did not start");
	assert.equal(
		globalThis.__dialog.length,
		0,
		"no modal while a quit is in flight: it would park the thread the quit needs",
	);
	assert.equal(m.isShuttingDown(), true);
	// biome-ignore lint/performance/noDelete: this teardown returns the fixture global to ABSENT, which is the state the harness's own `globalThis.__…` checks read; `= undefined` would leave the property present.
	delete globalThis.__dialog;
});

test("index's start-failure reporter consults the shutdown state, and nothing bypasses it", async () => {
	const source = readFileSync("src/main/index.ts", "utf8");
	// One call site, inside the guard: a second `showErrorBox` anywhere in this
	// file is a modal that can park a quit again. Comment mentions do not count.
	const dialogCalls = source
		.split("\n")
		.filter(
			(line) =>
				line.includes("dialog.showErrorBox") &&
				!line.trimStart().startsWith("*"),
		);
	assert.equal(
		dialogCalls.length,
		1,
		`exactly one dialog call, inside the shutdown-guarded reporter, not ${dialogCalls.length}`,
	);
	const start = source.indexOf("const reportBackendFailure");
	const end = source.indexOf("\n};\n", start);
	assert.ok(
		start > 0 && end > start,
		"the reporter is in the source where this test expects it",
	);
	const code = (await transform(source.slice(start, end + 4), { loader: "ts" }))
		.code;
	const call = (shuttingDown) => {
		const shown = [];
		const logged = [];
		vm.runInNewContext(
			`${code}\nreportBackendFailure("Backend Error: boom", "backend");`,
			{
				backendService: { isShuttingDown: () => shuttingDown },
				logger: { error: (message) => logged.push(String(message)) },
				LogFileType: { BACKEND: "backend" },
				dialog: {
					showErrorBox: (title, message) => shown.push([title, message]),
				},
			},
		);
		return { shown, logged };
	};
	const outside = call(false);
	assert.equal(
		outside.shown.length,
		1,
		"a start failure outside a shutdown is shown",
	);
	const during = call(true);
	assert.equal(
		during.shown.length,
		0,
		"a start failure during a shutdown is logged instead of parked in a modal",
	);
	assert.match(during.logged.join("\n"), /not shown; the app is shutting down/);
});

test("Windows candidates cover the layouts an installer can produce, and drop what is not there", async () => {
	const uvRoot = join(home, "uv", "tools");
	const pipxRoot = join(home, "pipx-venvs");
	const siblingDir = join(home, "windows-bin");
	mkdirSync(join(uvRoot, "local-operator", "Scripts"), { recursive: true });
	mkdirSync(join(pipxRoot, "venvs", "local-operator", "Scripts"), {
		recursive: true,
	});
	mkdirSync(siblingDir, { recursive: true });
	for (const file of [
		join(siblingDir, "python.exe"),
		join(uvRoot, "local-operator", "Scripts", "python.exe"),
		join(pipxRoot, "venvs", "local-operator", "Scripts", "python.exe"),
	])
		writeFileSync(file, "");
	const candidates = await windowsInterpreterCandidates(
		join(siblingDir, "local-operator.exe"),
		{ ...env, UV_TOOL_DIR: uvRoot, PIPX_HOME: pipxRoot },
	);
	assert.deepEqual(candidates, [
		join(siblingDir, "python.exe"),
		join(uvRoot, "local-operator", "Scripts", "python.exe"),
		join(pipxRoot, "venvs", "local-operator", "Scripts", "python.exe"),
	]);
	// `where`/`py` do not exist on this host, so the two PATH-side entries are the
	// part of this list no test here exercises - the PR thread says so rather than
	// implying coverage.
	const absent = await windowsInterpreterCandidates(
		join(home, "nothing-here", "local-operator.exe"),
		{ ...env, UV_TOOL_DIR: join(home, "no-such-tools") },
	);
	assert.deepEqual(
		absent,
		[],
		"claims that do not exist are not offered to a probe",
	);
	// The PATH-side claims are their own function now (round 3, F14), so the two
	// discovery children are only paid when nothing above them proved out. `where`
	// and `py` do not exist on this host, so this asserts the miss is handled and
	// not the Windows answer - the PR thread says so rather than implying coverage.
	assert.deepEqual(await windowsPathInterpreterCandidates(env), []);
});

test("a probe against an interpreter that ignores SIGTERM is killed and reported, not left pending", async () => {
	/*
	 * A REAL child that ignores SIGTERM - the shape `execFile`'s single signal left
	 * pending for good (review round 2, F9). The shim execs into python, so the PID
	 * it records is the interpreter the probe signalled.
	 *
	 * THE SHELL ARMS THE FIXTURE, BEFORE THE INTERPRETER IS UP, and that ordering
	 * is the point (measured 2026-10-02, when this test was red on `main`). A
	 * fixture that arms itself IN PYTHON has to finish the interpreter's own cold
	 * start inside the probe's ceiling - and did not: this exact shim reached its
	 * pid file 1,256-1,525 ms after spawn on this host, against a bare
	 * `python -c pass` at 670-720 ms and a plain `/bin/echo` spawn at 255-290 ms.
	 * The old 900 ms ceiling therefore fired while the child still had SIGTERM at
	 * its default disposition, so the probe's own SIGTERM killed it before python
	 * had written the pid file and the read below failed with ENOENT on a file the
	 * fixture never reached. That was a fixture racing the ceiling it is measured
	 * against, not a signal the product failed to send - the product's escalation
	 * bounded the probe exactly as asserted.
	 *
	 * `trap '' TERM` is inherited across `exec` (POSIX: an ignored disposition
	 * survives it), so the child ignores SIGTERM from its FIRST instruction, and
	 * the shell's `$$` is the pid the interpreter has after that exec - the file
	 * therefore exists before the ceiling can arrive, however slowly this host
	 * starts a process. The interpreter still states its own ignore, and the
	 * ceiling rejection asserted below is what proves the child really was alive
	 * and stubborn at the bound rather than dead on arrival.
	 */
	const pidFile = join(home, "stubborn.pid");
	const stubborn = join(home, "bin", "stubborn-python");
	writeFileSync(
		stubborn,
		`#!/bin/sh\ntrap '' TERM\necho $$ > "$STUBBORN_PID_FILE"\nexec ${JSON.stringify(python)} -c "import signal, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(60)" "$@"\n`,
	);
	chmodSync(stubborn, 0o700);
	const started = Date.now();
	await assert.rejects(
		ownedServeLaunch(
			[stubborn],
			1234,
			{ ...env, STUBBORN_PID_FILE: pidFile },
			"darwin",
			/*
			 * THE CEILING HAS TO CLEAR THE FIXTURE'S OWN SPAWN COST (see the shim's
			 * note above). Arming now costs ~520 ms on this host - one `/bin/sh`
			 * spawn and a builtin write - against the 900 ms this test used to allow,
			 * which leaves the same race a few hundred ms of room to be lost by
			 * again. `totalMs` is deliberately kept too small to afford a retry: the
			 * kill lands at `attemptMs + graceMs` (2,150 ms), so the loop's next
			 * `remaining` is `2,400 - 2,150 - 150 - 150 = -50` and it rethrows the
			 * first ceiling instead of spawning a second child. One interpreter is
			 * created, and the ceiling reported is the one configured.
			 */
			{ totalMs: 2_400, attemptMs: 2_000, graceMs: 150, slackMs: 150 },
		),
		/did not answer an identity probe within \d+ ms/, // the effective ceiling, not the configured one
	);
	const elapsed = Date.now() - started;
	assert.ok(
		elapsed < 5_000,
		`the escalation bounded the attempt (${elapsed} ms)`,
	);
	const pid = Number(readFileSync(pidFile, "utf8"));
	assert.ok(pid > 0, "the fixture recorded its interpreter pid");
	assert.throws(
		() => process.kill(pid, 0),
		"the interpreter that ignored SIGTERM is gone, not abandoned",
	);
});

test("the probe budget bounds the whole resolution, however many candidates there are", async () => {
	// Review round 2, F10: without a shared budget the bounds multiply per
	// candidate, and a quit that lands mid-start waits on all of them.
	const fixture = await buildFixture([isolatedMain(), probeStub]);
	globalThis.__probeCalls = [];
	globalThis.__probeChildren = [];
	globalThis.__probeResults = [];
	const started = Date.now();
	await assert.rejects(
		fixture.ownedServeLaunch(
			["/one/python", "/two/python", "/three/python", "/four/python"],
			4321,
			env,
			"darwin",
			{ totalMs: 700, attemptMs: 300, graceMs: 60, slackMs: 60 },
		),
		/No backend interpreter could be proven/,
	);
	const elapsed = Date.now() - started;
	assert.ok(
		elapsed < 4_000,
		`the resolution stayed inside its budget (${elapsed} ms)`,
	);
	assert.ok(
		globalThis.__probeCalls.length <= 4,
		"candidates are not probed past the budget",
	);
	// biome-ignore lint/performance/noDelete: this teardown returns the fixture global to ABSENT, which is the state the harness's own `globalThis.__…` checks read; `= undefined` would leave the property present.
	delete globalThis.__probeResults;
	// biome-ignore lint/performance/noDelete: this teardown returns the fixture global to ABSENT, which is the state the harness's own `globalThis.__…` checks read; `= undefined` would leave the property present.
	delete globalThis.__probeCalls;
	// biome-ignore lint/performance/noDelete: this teardown returns the fixture global to ABSENT, which is the state the harness's own `globalThis.__…` checks read; `= undefined` would leave the property present.
	delete globalThis.__probeChildren;
});

test("a start whose own cleanup cannot confirm exit reports instead of rejecting", async () => {
	// The only path on which a start fails AFTER capturing a child, and the one the
	// watchdog reaches through a void'd `setInterval`. The catch used to await the
	// memoised, already-rejected stop promise, so the rethrow skipped this
	// handler's dialog and `start()` rejected unhandled (review round 1, F3).
	const processStub = {
		name: "child-process-stub",
		setup(builder) {
			builder.onResolve({ filter: /^node:child_process$/ }, () => ({
				path: "child-process",
				namespace: "stub",
			}));
			builder.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
				loader: "js",
				contents: `
export function exec(command, options, callback) { const done = typeof options === "function" ? options : callback; done(null, { stdout: "", stderr: "" }); }
export function execFile(file, args, options, callback) { const done = typeof options === "function" ? options : callback; done(null, { stdout: "", stderr: "" }); }
export function spawn(command, args, options) { globalThis.__spawnCalls.push({ command, args, options }); if (args.includes("serve")) return globalThis.__spawned; globalThis.__probeCalls.push({ command, args, options }); return globalThis.__probeChild(globalThis.__probeResults.shift()); }
export function spawnSync() { return { status: 0, stdout: "" }; }
/* The zombie probe discovery.ts makes on macOS, and the only reason this stub
 * needs an answer for it: it asks the host's process table about a pid in order
 * to tell a wedged record from a corpse. "S" is a live, non-zombie state, which
 * is the answer the real probe gives on any doubt - so the manager's own logic
 * stays the subject here rather than this fixture's idea of a process table. */
export function execFileSync() { return "S"; }
`,
			}));
		},
	};
	const { BackendServiceManager: Manager } = await buildFixture([
		isolatedMain(
			"(title,message)=>{globalThis.__dialog.push([title,message]);}",
		),
		processStub,
	]);
	Manager.prototype.loadShellEnvironment = async () => {};
	globalThis.__dialog = [];
	globalThis.__spawnCalls = [];
	globalThis.__probeCalls = [];
	globalThis.__probeResults = [
		["/fixture/bin/python", "/fixture/bin/python", true, []],
	];
	const m = new Manager();
	m.shellEnv = { ...env };
	m.isDisabled = false;
	// Named, for the reason the manager above states (review round 1, R1-2): this
	// manager does reach the spawn gate, so a fixture default here is a real port on
	// whatever machine is running the suite.
	m.port = await freePort();
	m.backendUrl = `http://127.0.0.1:${m.port}`;
	m.configuredUrl = m.backendUrl;
	m.checkExistingBackend = async () => false;
	// No PATH console script, so this takes the bundled-venv branch: it needs no
	// launcher file and still runs the real launch plan.
	m.checkLocalOperatorExists = async () => false;
	m.checkHealth = async () => false;
	m.shutdownTimeoutMs = { normal: 10, restart: 10, force: 10 };
	const child = fakeChild();
	globalThis.__spawned = child;
	const original = globalThis.setTimeout;
	globalThis.setTimeout = (fn, ms, ...args) =>
		original(fn, ms === 1000 ? 1 : ms, ...args);
	let started;
	try {
		started = await m.start();
	} finally {
		globalThis.setTimeout = original;
	}
	assert.equal(
		started,
		false,
		"a failed cleanup is reported, not thrown at the watchdog",
	);
	/*
	 * The failure reaches the user through the start-up record the window's
	 * panel draws (PostHog D2), not a modal: the modal named no cause and was
	 * followed by a quit.
	 */
	assert.equal(
		globalThis.__dialog.length,
		0,
		"no modal for a recorded failure",
	);
	const startup = m.getStatusSnapshot().startup;
	assert.equal(startup?.phase, "failed", "the failure still reaches the user");
	assert.match(
		startup.failure.message,
		/Error starting the Local Operator backend service/,
	);
	assert.equal(m.startupFailureReported(), true);
	assert.equal(
		m.getStatusSnapshot().state,
		"detached",
		"every surface gated on the server stops asking it",
	);
	assert.deepEqual(
		child.signals,
		["SIGTERM", "SIGKILL"],
		"the failed start cleaned up its own child",
	);
	// biome-ignore lint/performance/noDelete: this teardown returns the fixture global to ABSENT, which is the state the harness's own `globalThis.__…` checks read; `= undefined` would leave the property present.
	delete globalThis.__dialog;
	// biome-ignore lint/performance/noDelete: this teardown returns the fixture global to ABSENT, which is the state the harness's own `globalThis.__…` checks read; `= undefined` would leave the property present.
	delete globalThis.__spawned;
	// biome-ignore lint/performance/noDelete: this teardown returns the fixture global to ABSENT, which is the state the harness's own `globalThis.__…` checks read; `= undefined` would leave the property present.
	delete globalThis.__probeResults;
	// biome-ignore lint/performance/noDelete: this teardown returns the fixture global to ABSENT, which is the state the harness's own `globalThis.__…` checks read; `= undefined` would leave the property present.
	delete globalThis.__probeCalls;
	// biome-ignore lint/performance/noDelete: this teardown returns the fixture global to ABSENT, which is the state the harness's own `globalThis.__…` checks read; `= undefined` would leave the property present.
	delete globalThis.__spawnCalls;
});

test("fatal and synchronous exit use owned manager without selecting processes", async () => {
	const source = readFileSync("src/main/index.ts", "utf8");
	const code = (
		await transform(
			source.slice(source.indexOf("// The exit event is synchronous:")),
			{ loader: "ts" },
		)
	).code;
	const processFixture = new EventEmitter();
	const calls = [];
	processFixture.exit = (code) => calls.push(["exit", code]);
	const backendService = {
		emergencyStopOwned: () => calls.push(["emergency"]),
		stop: async () => {
			calls.push(["stop"]);
			throw Error("unconfirmed");
		},
	};
	/*
	 * The slice is the file's LAST region, so the helper its crash exit calls -
	 * `scheduleReopenAtQuitTerminal`, defined above the slice - is not in it
	 * either. The region under test is the exit handler's own orchestration, not
	 * the helper's body (the quit test above owns that), so the sandbox supplies
	 * the helper as a recorder. Without the binding the handler threw
	 * `scheduleReopenAtQuitTerminal is not defined` out of its `finally` and never
	 * reached `process.exit(1)` at all.
	 */
	const reopens = [];
	vm.runInNewContext(code, {
		process: processFixture,
		backendService,
		stopHeifPreviewsNow: () => calls.push(["preview-emergency"]),
		logger: { error() {} },
		LogFileType: { BACKEND: "backend" },
		scheduleReopenAtQuitTerminal: () => reopens.push("crash"),
	});
	processFixture.emit("uncaughtException", Error("fatal"));
	await new Promise((r) => setImmediate(r));
	assert.deepEqual(calls, [["stop"], ["exit", 1]]);
	assert.equal(
		reopens.length,
		1,
		"the crash exit completes a recorded reopen before the process goes (#755)",
	);
	processFixture.emit("exit");
	// Main constructs no PostHog client any more (2026-11-24, opt-in telemetry
	// is renderer-only), so the exit path has no telemetry flush to run.
	assert.deepEqual(calls.slice(2), [["preview-emergency"], ["emergency"]]);
	assert.equal(
		reopens.length,
		1,
		"the plain exit is not a terminal for the reopen record",
	);
});

/*
 * THE APP MUST NOT LOSE ITS BACKEND TO AN ADDRESS IT DOES NOT OWN (2026-09-23).
 *
 * Measured on the operator's machine: the configured address was held by a
 * DIFFERENT local-operator install's stray `lop serve`. The app refused it by
 * identity and refused to spawn its own over it - both correct - and then QUIT,
 * leaving no app for twelve minutes while a backend the operator did not own held
 * their port. These two tests are the two halves of the repair, over the real
 * spawn path: a real child is started, on a real loopback port, and the squatter is
 * a real HTTP server answering `/health` the way that daemon did.
 */
test("a squatter on the configured address moves the spawn to the fallback address", async () => {
	const occupied = await squatter(livePid());
	const fallbackPort = await freePort();
	const m = await manager();
	m.configuredUrl = occupied.address;
	// Injected rather than the shipped 8080: proving this path must not require a
	// rig to bind a fixed port somebody else on the machine may be using.
	m.fallbackSpawnUrls = [`http://127.0.0.1:${fallbackPort}`];

	assert.equal(await m.start(), true);
	assert.ok(m.process, "a daemon was started despite the occupied address");
	assert.equal(
		m.port,
		fallbackPort,
		"the child was started on the fallback address, not the occupied one",
	);
	assert.equal((await response(fallbackPort)).pid, m.process.pid);
	assert.equal(
		m.isStartBlockedByOccupiedAddress(),
		false,
		"a fallback spawn is a success, not a blocked start",
	);
	const snapshot = m.getStatusSnapshot();
	assert.equal(snapshot.state, "attached");
	assert.equal(
		snapshot.url,
		`http://127.0.0.1:${fallbackPort}`,
		"the renderer is moved to the address the daemon is actually on",
	);
	/*
	 * AND IT IS VISIBLE (design round 1, D1). The design round measured the "attached
	 * on the fallback" and "attached on the configured address" frames as
	 * byte-identical, so an operator serving on the fallback had nothing in the app
	 * saying so; this is the fact the band renders, and it is asserted here rather than
	 * only in a story so the wiring and the copy are pinned by the same act of starting
	 * a daemon on the wrong address.
	 */
	const substitution = snapshot.addressSubstitution;
	assert.equal(
		substitution?.kind,
		"substituted",
		"a launch that serves on another address says which one and why",
	);
	assert.equal(substitution.configured, occupied.address);
	assert.equal(substitution.serving, `http://127.0.0.1:${fallbackPort}`);
	assert.match(
		substitution.holder,
		new RegExp(`pid ${occupied.pid}`),
		"the holder clause is main's own, so the band and the log cannot disagree",
	);
	assert.equal(
		(await response(occupied.port)).result.instance_id,
		`squatter-${occupied.port}`,
		"the daemon this app did not start is still serving and was not signalled",
	);
	console.log(
		`occupied ${occupied.address} (pid ${occupied.pid}) -> spawned on ${snapshot.url} (pid ${m.process.pid}); squatter still answering`,
	);
	await m.stop(false);
});

/*
 * THE RETURN IS A TRANSITION, NOT SILENCE (design round 1, D1). The design round
 * found nothing rendering the move back to the configured address once it frees, so a
 * launch that had served on the fallback saw the band (and the fact) simply vanish.
 * `recordAddressSubstitution` keeps the last substitution so the next attempt that
 * lands on the configured address reports `returned` instead.
 */
test("a launch that returns to the configured address says so", async () => {
	const occupied = await squatter(livePid());
	const fallbackPort = await freePort();
	const m = await manager();
	/*
	 * The address this manager was configured for BEFORE the squatter took it, and one
	 * nothing ever binds: `manager()` picks it with `freePort()`. Pointing the
	 * configuration back at it is the state a squatter's exit leaves, without waiting
	 * on a server close this file does in its own teardown.
	 */
	const freed = m.backendUrl;
	m.configuredUrl = occupied.address;
	m.fallbackSpawnUrls = [`http://127.0.0.1:${fallbackPort}`];

	assert.equal(await m.start(), true);
	assert.equal(
		m.getStatusSnapshot().addressSubstitution?.kind,
		"substituted",
		"the first launch is on the fallback address",
	);
	/*
	 * The daemon dies ON ITS OWN, which is the state the app's own recovery tick
	 * exists for. `stop(false)` could not stand in for it: a terminal stop is
	 * `isAppClosing` by design (`start()` returns false from then on), so a manager
	 * that had been stopped could never observe a second launch at all - which is what
	 * measuring it rather than assuming it found.
	 */
	const first = m.process;
	assert.ok(first, "the fallback spawn produced a child");
	process.kill(first.pid, "SIGKILL");
	await once(first, "exit");

	m.configuredUrl = freed;
	assert.equal(
		await m.start({ quiet: true }),
		true,
		`the configured address is free now: ${m.getStatusSnapshot().detail}`,
	);
	const snapshot = m.getStatusSnapshot();
	assert.equal(snapshot.url, freed);
	assert.equal(
		snapshot.addressSubstitution?.kind,
		"returned",
		"the move back to the configured address is reported rather than left as silence",
	);
	assert.equal(snapshot.addressSubstitution.configured, freed);
	assert.equal(
		snapshot.addressSubstitution.serving,
		`http://127.0.0.1:${fallbackPort}`,
		"and it names the address the app was serving on until it moved back",
	);
	console.log(`returned to ${freed} from http://127.0.0.1:${fallbackPort}`);
	await m.stop(false);
});

/*
 * A CLAIM ABOUT AN ADDRESS THE APP NEVER REACHED (agent round 2, R2-2).
 *
 * The record was written when the gate had chosen a target - before the spawn and
 * before the readiness loop - and neither failure arm touched it. So a failed start on
 * the configured address left the DISMISSIBLE "Back on <configured> ... it is on the
 * address it was told to use again" over a dead backend, and a failed FALLBACK spawn
 * left "Serving on <fallback> ... The app uses <fallback> while that holds" over one.
 * Both are impossible now because the claim is derived from the address the app is
 * attached to, and these two arms measure that instead of arguing it.
 */
test("a start that never lands claims no address, on either arm (R2-2)", async () => {
	const occupied = await squatter(livePid());
	const fallbackPort = await freePort();

	/* Arm 1: the FALLBACK spawn never answers, so no landing ever happens. */
	const failedFallback = await manager("unready");
	failedFallback.configuredUrl = occupied.address;
	failedFallback.fallbackSpawnUrls = [`http://127.0.0.1:${fallbackPort}`];
	const rungs = new Set([100, 250, 1000]);
	const original = globalThis.setTimeout;
	globalThis.setTimeout = (fn, ms, ...args) =>
		original(fn, rungs.has(ms) ? 1 : ms, ...args);
	try {
		assert.equal(
			await failedFallback.start(),
			false,
			"the fallback daemon never answers its readiness probe",
		);
	} finally {
		globalThis.setTimeout = original;
	}
	assert.equal(
		failedFallback.getStatusSnapshot().addressSubstitution,
		null,
		"a start that failed claims no address: this app is serving nowhere",
	);

	/* Arm 2: a start on the CONFIGURED address, after a launch that served elsewhere. */
	const m = await manager();
	const freed = m.backendUrl;
	m.configuredUrl = occupied.address;
	m.fallbackSpawnUrls = [`http://127.0.0.1:${fallbackPort}`];
	assert.equal(await m.start(), true, "the first launch takes the fallback");
	assert.equal(
		m.getStatusSnapshot().addressSubstitution?.kind,
		"substituted",
		"and says so while it is on that address",
	);
	const first = m.process;
	process.kill(first.pid, "SIGKILL");
	await once(first, "exit");
	m.configuredUrl = freed;
	/*
	 * The second start FAILS: the fixture launcher exits before it serves. That is the
	 * arm the old record could not survive - it had already written `returned` for the
	 * target it was about to try, so the band announced a return over a backend that
	 * never came up.
	 */
	m.shellEnv = { ...m.shellEnv, FIXTURE_MODE: "early" };
	assert.equal(await m.start({ quiet: true }), false, "the second start fails");
	const failed = m.getStatusSnapshot();
	/*
	 * THE TRANSITION THE APP NEVER MADE. The old record wrote `returned` for the target
	 * it was ABOUT to try, so this same moment carried `returned` beside a snapshot whose
	 * own `url` was still the fallback address - the app announcing it was back on the
	 * configured address while it was not, and while nothing was serving either one. The
	 * derived claim cannot say that, and this is the assertion that pins it.
	 */
	assert.notEqual(
		failed.addressSubstitution?.kind,
		"returned",
		"a failed start does not claim a return the app never made",
	);
	if (failed.addressSubstitution?.kind === "substituted") {
		assert.equal(
			failed.addressSubstitution.serving,
			failed.url,
			"and while the app still reports that address as its own, the claim names it rather than the one that failed",
		);
	} else {
		assert.equal(
			failed.addressSubstitution,
			null,
			"or the app claims no address at all",
		);
	}
	await m.stop(false);
});

/*
 * THE PUSH THAT CARRIES A CLAIM IS THE ONE THAT HAS THE REASON (agent round 3, R3-1).
 *
 * `registerOwnedDaemon` LANDS the app, and a landing clears the reason - it has to,
 * because a landing may be on a different address altogether - so the snapshot IT pushed
 * described a fallback spawn with `holder: null`: the ADOPTED arm's sentence ("the daemon
 * this app is using was already running, so it did not start one") about a daemon this
 * app had just started, and with the reclaim act withheld for one IPC round trip. The
 * push after `recordSubstitutionReason` is the fix, and this case asserts it over EVERY
 * push the launch makes rather than over the final read, which was always correct.
 */
test("every claim pushed at a fallback spawn names the holder and the act (R3-1)", async () => {
	const occupied = await squatter(livePid());
	const fallbackPort = await freePort();
	const m = await manager();
	m.configuredUrl = occupied.address;
	m.fallbackSpawnUrls = [`http://127.0.0.1:${fallbackPort}`];
	const pushed = [];
	m.onStatusChange((snapshot) => pushed.push(snapshot));
	assert.equal(await m.start(), true, "the launch takes the fallback");
	const claimed = pushed.filter(
		(snapshot) => snapshot.addressSubstitution?.kind === "substituted",
	);
	assert.ok(
		claimed.length > 0,
		"the fallback launch published the claim at least once",
	);
	for (const snapshot of claimed) {
		assert.notEqual(
			snapshot.addressSubstitution.holder,
			null,
			`a claim about a daemon this app started names its holder (pushed for ${snapshot.url})`,
		);
		assert.match(
			String(snapshot.addressSubstitution.reclaim),
			/lop services reclaim/,
			"and carries the act, which is the whole of what an operator can do from here",
		);
	}
	await m.stop(false);
});

test("both addresses held: nothing is started, both holders are named, no child to quit over", async () => {
	const configured = await squatter(livePid());
	const fallback = await squatter(process.pid);
	const m = await manager();
	m.configuredUrl = configured.address;
	m.fallbackSpawnUrls = [fallback.address];

	assert.equal(await m.start(), false, "nowhere free to start a daemon");
	assert.equal(m.process, null, "nothing was spawned over either holder");
	assert.equal(
		m.isStartBlockedByOccupiedAddress(),
		true,
		"index.ts reads this to decide whether a failed start is a reason to quit",
	);
	const snapshot = m.getStatusSnapshot();
	/*
	 * `wedged`, never `detached`: a Local Operator daemon IS running on this
	 * machine and this app did not attach to it, so no surface may render "your
	 * server is offline".
	 */
	assert.equal(snapshot.state, "wedged");
	for (const holder of [configured, fallback]) {
		assert.match(snapshot.detail, new RegExp(`pid ${holder.pid}`));
		assert.ok(
			snapshot.detail.includes(holder.address),
			`the holder's address is named: ${holder.address}`,
		);
	}
	assert.match(snapshot.detail, /uv-tool/);
	assert.equal(snapshot.url, null);
	console.log(`both held, nothing started: ${snapshot.detail}`);
	await m.stop(false);
});

/*
 * AN UNREADABLE REGISTRY IS NOT A HOLDER (review round 1, R1-3). `addressHoldsLiveRecord`
 * is deliberately conservative - a directory it cannot read forbids a spawn on every
 * address - but the REPORT used to describe that refusal from `records` alone, which is
 * EMPTY here, and told the operator a serve record named their port and that the process
 * was still running. Both halves of that sentence are claims the app cannot support: it
 * read no record and knows of no process.
 *
 * The registry this fixture moves is `<scratch>/run/serve`, which is the one the manager
 * resolves from this process's own environment (see the file's setup), so making it
 * unreadable is a fact about THIS test's root and no other.
 */
test("an unreadable registry is reported as such, not as a holder", async () => {
	const registry = join(home, "run", "serve");
	mkdirSync(registry, { recursive: true });
	chmodSync(registry, 0o000);
	const m = await manager();
	try {
		assert.equal(
			await m.start(),
			false,
			"a directory this app cannot read forbids a spawn on every address, as it did",
		);
		const snapshot = m.getStatusSnapshot();
		assert.match(
			snapshot.detail,
			/records could not be read/,
			"the report carries the fact that was established",
		);
		assert.doesNotMatch(
			snapshot.detail,
			/is listed as still running in this app's own records/,
			"and not the record arm's sentence: there was no record to read",
		);
		assert.equal(
			snapshot.state,
			"detached",
			"`wedged` claims a Local Operator server is running, which is the one thing an unreadable registry cannot establish",
		);
		console.log(`unreadable registry -> ${snapshot.state}: ${snapshot.detail}`);
	} finally {
		// Restored before anything else in this file reads the root: the mode is a
		// fixture of this one test, not a property of the scratch root.
		chmodSync(registry, 0o700);
		await m.stop(false);
	}
});

/*
 * THE QUIT SITES THEMSELVES, over the shipped source, WITH THE REAL ANSWER.
 *
 * Two things are being proved. (1) `index.ts` acts on "an address I do not own is
 * blocking me" instead of taking the app down, and every OTHER failed start still
 * reports and quits - a branch narrowed too far is a second, quieter incident. (2) The
 * SAME disposition is taken by the POST-INSTALL arm (review round 1, R1-1), which is
 * reachable on a first launch (or an app whose managed venv was invalidated) with both
 * addresses held, and which used to quit for exactly this class.
 *
 * WHY THE POSITIVE HALF IS A REAL MANAGER AND NOT A STUB (review round 1, R1-8). The
 * flag used to be handed to this VM context as a boolean, so the test passed with
 * `isStartBlockedByOccupiedAddress()` mutated to `return false` - the wiring it claims
 * to prove was proved by the stub's own value, and only the neighbouring both-held
 * test caught the mutation. The branch below now reads the flag off the manager that
 * `resolveSpawnTarget` actually set it on, so a mutation of the flag fails HERE.
 */

/**
 * One start branch of `src/main/index.ts`, slice to module, ready for the VM.
 *
 * Balanced-brace, so the assertion cannot drift with the block's length, and wrapped
 * so the `return` the branch uses to skip window creation is legal: esbuild transforms
 * a bare slice as a module, where a top-level `return` is an error rather than a
 * mirror of the site being read.
 */
async function startBranchCode({
	marker,
	branch = marker,
	backward = false,
	prefix = "",
}) {
	const source = readFileSync("src/main/index.ts", "utf8");
	const at = source.indexOf(marker);
	assert.ok(at > 0, `the site this test reads is still here: ${marker}`);
	/*
	 * FORWARD from the marker by default, and BACKWARD for the one arm whose opener
	 * appears twice inside the block it belongs to: the post-install arm's
	 * `if (!backendStarted)` is also the retry loop's own, so that case names the log
	 * line the arm guards and takes the opening brace at or before it.
	 */
	const start = backward ? source.lastIndexOf(branch, at) : at;
	assert.ok(
		start >= 0 && start <= at,
		`the branch this test reads is still here: ${branch}`,
	);
	const branchStart =
		backward || branch === marker ? start : source.indexOf(branch, start);
	assert.ok(
		branchStart >= 0,
		`the branch this test reads is still here: ${branch}`,
	);
	let depth = 0;
	let end = -1;
	for (let i = source.indexOf("{", branchStart); i < source.length; i++) {
		if (source[i] === "{") depth += 1;
		else if (source[i] === "}") {
			depth -= 1;
			if (depth === 0) {
				end = i;
				break;
			}
		}
	}
	assert.ok(end > branchStart, "the branch's closing brace was found");
	return (
		await transform(
			`(async () => {\n${prefix}${source.slice(start, end + 1)}\n})()`,
			{ loader: "ts" },
		)
	).code;
}

/**
 * Run one branch against a `backendService`, returning what it did.
 *
 * `service` is the REAL manager in the positive half and a stub in the negative one:
 * the negative half's subject is the OTHER reason a start fails, and a real manager
 * cannot be made to fail for an unrelated reason without a fixture that lies about
 * something else.
 */
async function runStartBranch(code, service, logTypes) {
	const calls = [];
	await vm.runInNewContext(code, {
		backendService: service,
		logger: { error: (message) => calls.push(["log", String(message)]) },
		reportBackendFailure: (message) => calls.push(["dialog", message]),
		app: { quit: () => calls.push(["quit"]) },
		LogFileType: logTypes,
	});
	return calls;
}

test("a failed start on an address this app does not own does not quit, and every other one still does", async () => {
	const code = await startBranchCode({
		marker:
			"const backendStarted = await backendService.start({\n\t\t\t\t\treuseDiscovery: true,\n\t\t\t\t});",
		branch: "\n\t\t\t\tif (!backendStarted) {",
	});
	/*
	 * The REAL blocked state: two holders this app does not own, one on each address
	 * it may serve on. This manager is handed to the branch, so the flag the branch
	 * reads is the one its own spawn gate set - and the copy it published is the same
	 * snapshot an operator's banner renders.
	 */
	const configured = await squatter(livePid());
	const fallback = await squatter(process.pid);
	const m = await manager();
	m.configuredUrl = configured.address;
	m.fallbackSpawnUrls = [fallback.address];

	const occupied = await runStartBranch(code, m, { BACKEND: "backend" });
	assert.deepEqual(
		occupied.filter(([kind]) => kind === "quit"),
		[],
		"an occupied address must not quit the app - the operator keeps the window, the banner names the holder, and the probe loop keeps trying",
	);
	assert.deepEqual(
		occupied.filter(([kind]) => kind === "dialog"),
		[],
		"and it raises no modal: this is a state the status surface already reports",
	);
	assert.match(
		occupied.map(([, message]) => message).join("\n"),
		/held by something it does not own/,
		"the log names what happened",
	);
	assert.equal(
		m.isStartBlockedByOccupiedAddress(),
		true,
		"and that is the flag the branch read, off the manager that set it (R1-8)",
	);
	console.log(
		`both held -> index.ts kept the app: ${m.getStatusSnapshot().detail}`,
	);
	await m.stop(false);

	const other = await runStartBranch(
		code,
		{
			start: async () => false,
			isStartBlockedByOccupiedAddress: () => false,
			startupFailureReported: () => false,
		},
		{ BACKEND: "backend" },
	);
	assert.deepEqual(
		other.map(([kind]) => kind),
		["log", "dialog", "quit"],
		"a failed start for any other reason still reports and quits, as it did",
	);
	/*
	 * PostHog D2: a failed start the manager RECORDED (exit code, stderr, spawn
	 * errno) keeps the window - its start-up panel reports the cause with
	 * Restart and Copy diagnostics - so it neither raises a modal nor quits.
	 */
	const recorded = await runStartBranch(
		code,
		{
			start: async () => false,
			isStartBlockedByOccupiedAddress: () => false,
			startupFailureReported: () => true,
		},
		{ BACKEND: "backend" },
	);
	assert.deepEqual(
		recorded.map(([kind]) => kind),
		["log"],
		"a recorded start failure keeps the app and its window, with no modal",
	);
});

test("the post-install start does not quit either, on the same answer (review round 1, R1-1)", async () => {
	/*
	 * Sliced from the `if (!backendStarted)` branch alone, with `backendStarted` declared
	 * false in front of it: the installer arm's surrounding loop SPAWNS a backend, and a
	 * test that runs it would be a test of the fixture rather than of the branch.
	 */
	const code = await startBranchCode({
		marker: "Failed to start backend after installation, quitting app",
		branch: "if (!backendStarted) {",
		backward: true,
		prefix: "let backendStarted = false;\n",
	});
	assert.match(
		code,
		/after installation, quitting app/,
		"the slice is the POST-INSTALL arm and not the existing-installation one",
	);

	const configured = await squatter(livePid());
	const fallback = await squatter(process.pid);
	const m = await manager();
	m.configuredUrl = configured.address;
	m.fallbackSpawnUrls = [fallback.address];
	assert.equal(await m.start(), false, "nowhere free to start a daemon");

	const occupied = await runStartBranch(code, m, { INSTALLER: "installer" });
	assert.deepEqual(
		occupied.filter(([kind]) => kind === "quit"),
		[],
		"a first launch whose addresses are both held must not quit either: it is the same class of failure, one arm down",
	);
	assert.deepEqual(
		occupied.filter(([kind]) => kind === "dialog"),
		[],
		"and no modal: the status surface already names the holders",
	);
	assert.match(
		occupied.map(([, message]) => message).join("\n"),
		/held by something it does not own/,
		"the log says why the app is staying up",
	);
	console.log(
		`post-install arm, both held -> no quit: ${m.getStatusSnapshot().detail}`,
	);
	await m.stop(false);

	const other = await runStartBranch(
		code,
		{
			start: async () => false,
			isStartBlockedByOccupiedAddress: () => false,
			startupFailureReported: () => false,
		},
		{ INSTALLER: "installer" },
	);
	assert.deepEqual(
		other.map(([kind]) => kind),
		["log", "dialog", "quit"],
		"an installed-but-unstartable backend for any other reason still reports and quits",
	);
	/*
	 * PostHog D2: a failed start the manager RECORDED (exit code, stderr, spawn
	 * errno) keeps the window - its start-up panel reports the cause with
	 * Restart and Copy diagnostics - so it neither raises a modal nor quits.
	 */
	const recorded = await runStartBranch(
		code,
		{
			start: async () => false,
			isStartBlockedByOccupiedAddress: () => false,
			startupFailureReported: () => true,
		},
		{ INSTALLER: "installer" },
	);
	assert.deepEqual(
		recorded.map(([kind]) => kind),
		["log"],
		"a recorded start failure keeps the app and its window, with no modal",
	);
});

test("stopForOvernightUpdate unavailable/deferred settlement preserves restart, stop, cleanup, and emergency stop", async () => {
	const instanceId = "A".repeat(43);

	const spawnIdleDaemon = async ({ replyMode, port }) => {
		const prefix = join(home, `idle-prefix-${port}`);
		mkdirSync(prefix, { recursive: true });
		const script = `
const http = require("node:http");
const net = require("node:net");
const instance = process.env.TEST_INSTANCE;
const prefix = process.env.TEST_PREFIX;
const mode = process.env.TEST_MODE;
const port = Number(process.env.TEST_PORT);
const fd3 = new net.Socket({ fd: 3, readable: true, writable: true });
fd3.write(\`desktop-idle-update-v1 \${process.pid} \${instance}\\n\`);
let buf = "";
fd3.on("data", (chunk) => {
	buf += chunk.toString("utf8");
	const nl = buf.indexOf("\\n");
	if (nl < 0) return;
	buf = buf.slice(nl + 1);
	process.stdout.write("STOP_RECEIVED\\n");
	if (mode === "fault") {
		fd3.write("protocol-fault\\n");
	} else if (mode === "delayed-deferred") {
		setTimeout(() => fd3.write("deferred busy\\n"), 120);
	}
});
const server = http.createServer((_req, res) => {
	res.writeHead(200, { "content-type": "application/json" });
	res.end(JSON.stringify({
		result: {
			status: "ok",
			pid: process.pid,
			instance_id: instance,
			prefix,
			version: "0.68.6",
		},
	}));
});
server.listen(port, "127.0.0.1", () => {
	process.stdout.write("READY\\n");
});
`;
		const child = spawn(process.execPath, ["-e", script], {
			stdio: ["pipe", "pipe", "pipe", "pipe"],
			env: {
				...baseEnv,
				TEST_INSTANCE: instanceId,
				TEST_PREFIX: prefix,
				TEST_PORT: String(port),
				TEST_MODE: replyMode,
			},
		});
		children.push(child);
		const channel = DesktopIdleUpdateChannel.from(child);
		assert.ok(channel, "FD 3 idle-update channel must attach to spawned child");
		let stdout = "";
		await new Promise((resolve, reject) => {
			child.stdout.on("data", (chunk) => {
				stdout += chunk.toString("utf8");
				if (stdout.includes("READY")) resolve();
			});
			child.once("exit", (code, sig) =>
				reject(new Error(`fixture exited early: ${code}/${sig}`)),
			);
		});
		for (let i = 0; i < 40 && !channel.matches(instanceId); i++) {
			await new Promise((r) => setTimeout(r, 15));
		}
		assert.equal(channel.matches(instanceId), true);
		return {
			child,
			channel,
			prefix,
			sawStop: () => stdout.includes("STOP_RECEIVED"),
		};
	};

	const bindToManager = (m, { child, channel, prefix }) => {
		m.venvPath = prefix;
		m.isRunning = true;
		m.servingRecord = () => ({
			prefix,
			pid: child.pid,
			instance_id: instanceId,
		});
		const generation = m.captureServe(child, channel);
		m.startHealthCheck();
		return generation;
	};

	// 1. Settled "unavailable" on a still-live daemon -> restart() actually replaces
	//    the live child and restores healthCheckInterval.
	{
		const m = await manager();
		m.shutdownTimeoutMs = { normal: 2000, restart: 2000, force: 500 };
		const daemon = await spawnIdleDaemon({ replyMode: "fault", port: m.port });
		const gen = bindToManager(m, daemon);
		const oldPid = daemon.child.pid;
		assert.equal(m.overnightUpdateInstance(), instanceId);
		const result = await m.stopForOvernightUpdate(instanceId, () => true);
		assert.equal(result, "unavailable");
		assert.equal(
			daemon.sawStop(),
			true,
			"stopForOvernightUpdate must actually reach FD 3 channel.stop()",
		);
		assert.equal(gen.idleStopInFlight, null);
		assert.equal(daemon.child.exitCode, null);
		assert.equal(daemon.child.signalCode, null);
		assert.equal(m.isOwnedCleanupComplete(), false);

		assert.equal(await m.restart(), true);
		assert.ok(
			daemon.child.exitCode !== null || daemon.child.signalCode !== null,
			"restart() must terminate the live child after an unavailable idle-stop",
		);
		assert.notEqual(m.process?.pid, oldPid);
		assert.notEqual(
			m.healthCheckInterval,
			null,
			"restart() must restore periodic health checks",
		);
		await m.stop(false);
		assert.equal(m.isOwnedCleanupComplete(), true);
	}

	// 2. Settled "unavailable" -> stop(false) terminates live child and flips
	//    isOwnedCleanupComplete() from false to true only after exit.
	{
		const m = await manager();
		m.shutdownTimeoutMs = { normal: 2000, restart: 2000, force: 500 };
		const daemon = await spawnIdleDaemon({ replyMode: "fault", port: m.port });
		bindToManager(m, daemon);
		assert.equal(
			await m.stopForOvernightUpdate(instanceId, () => true),
			"unavailable",
		);
		assert.equal(daemon.sawStop(), true);
		m.isAppClosing = true;
		assert.equal(
			m.isOwnedCleanupComplete(),
			false,
			"a live child after unavailable idle-stop is NOT clean for ShipIt handoff",
		);
		await m.stop(false);
		assert.ok(
			daemon.child.exitCode !== null || daemon.child.signalCode !== null,
			"stop(false) must terminate the live child after unavailable idle-stop",
		);
		assert.equal(m.ownedServe, null);
		assert.equal(m.isOwnedCleanupComplete(), true);
	}

	// 3. Settled "unavailable" -> emergencyStopOwned() sends SIGKILL to live child.
	{
		const m = await manager();
		const daemon = await spawnIdleDaemon({ replyMode: "fault", port: m.port });
		bindToManager(m, daemon);
		assert.equal(
			await m.stopForOvernightUpdate(instanceId, () => true),
			"unavailable",
		);
		assert.equal(daemon.sawStop(), true);
		const exited = once(daemon.child, "exit");
		m.emergencyStopOwned();
		const [, signal] = await exited;
		assert.equal(signal, "SIGKILL");
	}

	// 4. In-flight stopForOvernightUpdate -> isOwnedCleanupComplete() stays false,
	//    and stop(false) awaits the handshake then stops the live child on deferral.
	{
		const m = await manager();
		m.shutdownTimeoutMs = { normal: 2000, restart: 2000, force: 500 };
		const daemon = await spawnIdleDaemon({
			replyMode: "delayed-deferred",
			port: m.port,
		});
		const gen = bindToManager(m, daemon);
		const pendingIdleStop = m.stopForOvernightUpdate(instanceId, () => true);
		for (let i = 0; i < 40 && !gen.idleStopInFlight; i++) {
			await new Promise((r) => setTimeout(r, 10));
		}
		assert.ok(
			gen.idleStopInFlight,
			"idleStopInFlight must be set while pending",
		);
		m.isAppClosing = true;
		assert.equal(
			m.isOwnedCleanupComplete(),
			false,
			"in-flight idle stop over a live child must never report cleanup complete",
		);
		const stopPromise = m.stop(false);
		assert.equal(await pendingIdleStop, "deferred");
		assert.equal(daemon.sawStop(), true);
		await stopPromise;
		assert.ok(
			daemon.child.exitCode !== null || daemon.child.signalCode !== null,
			"stop(false) must terminate the child after an in-flight handshake defers",
		);
		assert.equal(m.ownedServe, null);
		assert.equal(m.isOwnedCleanupComplete(), true);
	}
});

test("refused commitAppInstall / reversible stop(false) does not wedge isAppClosing, while terminal stop stays closing (Phase 17B)", async () => {
	// 1. Reversible stop(false, { restoreClosingOnFailure: true }) on an unconfirmed
	//    child restores isAppClosing = false and health checks; terminal stop(false)
	//    stays closing and ignores cancelClosing().
	{
		const m = await manager();
		m.shutdownTimeoutMs = { normal: 10, restart: 10, force: 10 };
		const c = fakeChild();
		m.captureServe(c);
		m.startHealthCheck();
		assert.notEqual(m.healthCheckInterval, null);

		const order = [];
		let feedStopped = false;
		m.feedRelay = {
			stop: () => {
				feedStopped = true;
				order.push("feed-stop");
			},
		};
		const origKill = c.kill.bind(c);
		c.kill = (sig) => {
			order.push(`signal:${sig}`);
			return origKill(sig);
		};
		const unsub = m.onBeforeStop(() => order.push("before-stop-hook"));

		await assert.rejects(
			m.stop(false, { restoreClosingOnFailure: true }),
			/unconfirmed/,
		);
		unsub();
		assert.equal(feedStopped, true, "stop() must dispose feedRelay");
		assert.equal(m.feedRelay, null);
		assert.equal(
			order.indexOf("feed-stop") < order.indexOf("signal:SIGTERM"),
			true,
			`feedRelay.stop() must precede SIGTERM: ${JSON.stringify(order)}`,
		);
		assert.equal(
			order.indexOf("before-stop-hook") < order.indexOf("signal:SIGTERM"),
			true,
			`onBeforeStop hook must precede SIGTERM: ${JSON.stringify(order)}`,
		);
		assert.equal(
			m.isShuttingDown(),
			false,
			"failed reversible stop(false) must NOT leave isAppClosing stuck true",
		);
		assert.notEqual(
			m.healthCheckInterval,
			null,
			"failed reversible stop(false) must restore health check loop",
		);

		// Release the stuck child and verify genuine terminal stop(false) DOES stay
		// closing even if rejected, and blocks cancelClosing().
		c.exitCode = 0;
		c.emit("exit", 0, null);
		const stuck = fakeChild();
		m.captureServe(stuck);
		await assert.rejects(m.stop(false), /unconfirmed/);
		assert.equal(
			m.isShuttingDown(),
			true,
			"terminal stop(false) must stay closing on failure",
		);
		assert.equal(m.healthCheckInterval, null);
		m.cancelClosing();
		assert.equal(
			m.isShuttingDown(),
			true,
			"cancelClosing() must never revert a genuine terminal quit",
		);
		stuck.exitCode = 0;
		stuck.emit("exit", 0, null);
	}

	// 2. Real commitAppInstall slice wired to real BackendServiceManager:
	//    (a) refused stop restores isAppClosing = false + health checks;
	//    (b) marker-write throw after successful stop(false) calls cancelClosing()
	//        so the still-open app is never wedged in isAppClosing = true.
	const source = readFileSync("src/main/update-service.ts", "utf8").replace(
		/\r\n/g,
		"\n",
	);
	const methodStart = source.indexOf("\tprivate async commitAppInstall(");
	const methodEnd = source.indexOf("\n\t}\n", methodStart);
	assert.ok(
		methodStart !== -1 && methodEnd > methodStart,
		"commitAppInstall not found",
	);
	const commitMethod = source.slice(methodStart, methodEnd + "\n\t}\n".length);
	const code = (
		await transform(`class CommitSlice {\n${commitMethod}\n}\nCommitSlice;`, {
			loader: "ts",
		})
	).code;

	// (a) stop() rejects -> commitAppInstall returns false and manager is un-wedged.
	{
		const m = await manager();
		m.shutdownTimeoutMs = { normal: 10, restart: 10, force: 10 };
		const c = fakeChild();
		m.captureServe(c);
		m.startHealthCheck();
		const Slice = vm.runInNewContext(code, {
			logger: { info() {}, error() {} },
			LogFileType: { UPDATE_SERVICE: "update" },
			app: { quit() {} },
			currentLocaleState: () => ({ locale: "en", source: "default" }),
			isLanguageTag: () => true,
			writePendingInstallMarker: () => {
				throw new Error("should not reach marker");
			},
			clearPendingInstallMarker: () => {},
			autoUpdater: { quitAndInstall() {} },
			process: { platform: "darwin" },
		});
		const owner = Object.assign(Object.create(Slice.prototype), {
			updateStage: "installing",
			backendService: m,
			reportInstallProgress: () => {},
			startInstaller: () => null,
			abortInstaller: () => {},
			launchWatchdog: () => null,
			markerDir: () => home,
			downloadHelper: () => null,
		});
		const ok = await owner.commitAppInstall({
			intent: "reopen",
			targetVersion: "9.9.9",
			handoff: null,
		});
		assert.equal(ok, false);
		assert.equal(owner.updateStage, "idle");
		assert.equal(
			m.isShuttingDown(),
			false,
			"refused commitAppInstall must not leave backendService.isAppClosing stuck true",
		);
		assert.notEqual(m.healthCheckInterval, null);
		c.exitCode = 0;
		c.emit("exit", 0, null);
		await m.stop(false);
	}

	// (b) stop(false) succeeds, then marker write throws -> abortHandoff calls
	//     cancelClosing() so isAppClosing returns to false.
	{
		const m = await manager();
		const Slice = vm.runInNewContext(code, {
			logger: { info() {}, error() {} },
			LogFileType: { UPDATE_SERVICE: "update" },
			app: { quit() {} },
			currentLocaleState: () => ({ locale: "en", source: "default" }),
			isLanguageTag: () => true,
			writePendingInstallMarker: () => {
				throw new Error("ENOSPC");
			},
			clearPendingInstallMarker: () => {},
			autoUpdater: { quitAndInstall() {} },
			process: { platform: "darwin" },
		});
		const owner = Object.assign(Object.create(Slice.prototype), {
			updateStage: "installing",
			backendService: m,
			reportInstallProgress: () => {},
			startInstaller: () => null,
			abortInstaller: () => {},
			launchWatchdog: () => null,
			markerDir: () => home,
			downloadHelper: () => null,
		});
		await assert.rejects(
			() =>
				owner.commitAppInstall({
					intent: "reopen",
					targetVersion: "9.9.9",
					handoff: null,
				}),
			/ENOSPC/,
		);
		assert.equal(owner.updateStage, "idle");
		assert.equal(
			m.isShuttingDown(),
			false,
			"aborted commitAppInstall after stop(false) must clear isAppClosing",
		);
		assert.notEqual(m.healthCheckInterval, null);
		await m.stop(false);
	}
});
