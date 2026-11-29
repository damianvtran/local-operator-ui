import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { build } from "esbuild";

const ELECTRON = /^electron$/;
const CONFIG = /^\.\/config$/;
const FIXTURE = /^(electron|config)$/;
const BACKEND_DEBUG = /^\[[^\]]+\] \[debug\] /;
const RUNBOOK_SHELL = /```sh\n([\s\S]+?)\n {3}```/;
const RUNBOOK_INDENT = /^ {3}/gm;
const RUNBOOK_HEREDOC = /<<'PY'\n([\s\S]+?)\nPY/;

const root = mkdtempSync(join(tmpdir(), "desktop-capability-receipt-"));
after(() => rmSync(root, { recursive: true, force: true }));
process.env.LOCAL_OPERATOR_LOG_DIR = join(root, "logs");
process.env.HOME = root;
process.env.LOCAL_OPERATOR_CONFIG_DIR = join(root, "config");
const bundlePath = join(root, "main-receipt.cjs");
const bundle = await build({
	stdin: {
		contents: [
			'export { BackendServiceManager } from "./src/main/backend/backend-service.ts";',
			'export { logger, LogFileType } from "./src/main/backend/logger.ts";',
			'export { DAEMON_PAIRED, DAEMON_UNPAIRED } from "./src/shared/backend-status.ts";',
		].join("\n"),
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "cjs",
	platform: "node",
	write: false,
	plugins: [
		{
			name: "electron-and-config-fixture",
			setup(builder) {
				builder.onResolve({ filter: ELECTRON }, () => ({
					path: "electron",
					namespace: "fixture",
				}));
				builder.onResolve({ filter: CONFIG }, (args) =>
					args.importer.endsWith("main/backend/backend-service.ts")
						? { path: "config", namespace: "fixture" }
						: undefined,
				);
				builder.onLoad({ filter: FIXTURE, namespace: "fixture" }, (args) => ({
					contents:
						args.path === "electron"
							? `
						export const app = { name: "receipt-fixture", getVersion: () => "0.0.0",
							getPath: (name) => name === "home" ? process.env.HOME : ${JSON.stringify(join(root, "profile"))} };
						export const dialog = {};
					`
							: `export const backendConfig = { VITE_LOCAL_OPERATOR_API_URL: "http://127.0.0.1:1" };`,
				}));
			},
		},
	],
});
writeFileSync(bundlePath, bundle.outputFiles[0].text);
const {
	BackendServiceManager,
	logger,
	LogFileType,
	DAEMON_PAIRED,
	DAEMON_UNPAIRED,
} = (await import(bundlePath)).default;
// Use the real file transport, not a mocked logger. Keep unrelated attach logs
// out of TAP output (assertions below read only this diagnostic's marker).
const backendLogger = logger.getLogger(LogFileType.BACKEND);
backendLogger.transports.console.level = false;
const marker = "[desktop-team-bridge-capabilities] ";
const removal = "team_bridge_endpoint_member_removal";
const leave = "team_bridge_leave_withdraws_agent";
const token = "synthetic-bearer-canary";
const canary = "synthetic-unapproved-field-canary";
const request = { op: "capabilities" };
const flags = { [removal]: 1, [leave]: 1 };
const body = (features, extras = {}) => ({
	status: 200,
	message: canary,
	account_id: canary,
	result: {
		desktop_contract: 1,
		desktop_available: true,
		desktop_auth: "bearer",
		features,
		backend_version: canary,
		...extras,
	},
});
const row = (backendVersion, removalValue = 1, leaveValue = 1) => ({
	backendVersion,
	[removal]: removalValue,
	[leave]: leaveValue,
});
const records = (file = "backend-service.log") =>
	readFileSync(join(root, "logs", file), "utf8")
		.split("\n")
		.filter((line) => BACKEND_DEBUG.test(line) && line.includes(marker))
		.map((line) =>
			JSON.parse(line.slice(line.indexOf(marker) + marker.length)),
		);

async function listener(t, version = "1.2.3") {
	const identity = {
		instance_id: "synthetic-instance",
		pid: process.pid,
		version,
	};
	const calls = [];
	let admittedBearer = token;
	let health = () => ({ status: 200, body: { result: identity } });
	let next = () => ({ status: 200, body: body(flags) });
	const server = createServer(async (req, res) => {
		const authenticated =
			req.headers.authorization === `Bearer ${admittedBearer}`;
		calls.push([req.method, req.url, authenticated]);
		let reply;
		if (req.method === "GET" && req.url === "/health") reply = await health();
		else if (req.method === "GET" && req.url === "/v1/desktop/sessions?limit=1")
			reply = { status: authenticated ? 200 : 401, body: {} };
		else if (req.method === "GET" && req.url === "/v1/capabilities")
			reply = await next();
		else reply = { status: 405, body: { unexpected: true } };
		res.sendDate = reply.sendDate ?? true;
		res.writeHead(reply.status, {
			"content-type": "application/json",
			"x-canary": canary,
			...reply.headers,
		});
		res.end(JSON.stringify(reply.body));
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(
		() =>
			new Promise((resolve) => {
				server.close(resolve);
				server.closeAllConnections();
			}),
	);
	return {
		url: `http://127.0.0.1:${server.address().port}`,
		calls,
		identity,
		admit: (bearer) => {
			admittedBearer = bearer;
		},
		health: (respond) => {
			health = respond;
		},
		respond: (respond) => {
			next = respond;
		},
		answer: (body, status = 200) => {
			next = () => ({ status, body });
		},
	};
}

const attach = async (manager, server) => {
	manager.desktopToken = token;
	assert.equal(await manager.attachToConfiguredBackend(server.url), true);
};
const deferred = () => Promise.withResolvers();

// Core's public capability endpoint can still answer an obsolete bearer. The
// first ordinary health tick after that answer must deny the old attribution.
test("same-address replacement cannot attest the previous Core version", async (t) => {
	const server = await listener(t);
	const service = new BackendServiceManager();
	await attach(service, server);
	const baseline = records().length;
	Object.assign(server.identity, {
		instance_id: "successor",
		version: "1.2.4",
	});
	server.admit("successor-bearer");
	const response = await service.requestDesktop(request);
	assert.deepEqual(response, { status: 200, body: body(flags) });
	const beforeTick = records().slice(baseline);
	await service.checkBackendHealth();
	assert.deepEqual(server.calls.slice(2), [
		["GET", "/v1/capabilities", false],
		["GET", "/health", false],
		// The existing successor recovery rechecks health and tries pairing.
		["GET", "/health", false],
		["GET", "/health", false],
		["GET", "/v1/desktop/sessions?limit=1", false],
	]);
	assert.deepEqual(beforeTick, []);
	assert.deepEqual(records().slice(baseline), []);
	assert.equal(service.daemonState.snapshot().pairing.available, false);
	t.diagnostic(
		"same address, stale bearer: capabilities 200, conflicting health 200, no old-version receipt",
	);
	// After normal attachment to the new instance, the new version can qualify.
	server.admit(token);
	await attach(service, server);
	assert.deepEqual(await service.requestDesktop(request), response);
	await service.checkBackendHealth();
	assert.deepEqual(records().slice(baseline), [row("1.2.4")]);
	t.diagnostic(JSON.stringify(records().at(-1)));
});

test("uses only a fresh exact sample that started after the latest answer", async (t) => {
	const server = await listener(t);
	const service = new BackendServiceManager();
	await attach(service, server);
	const baseline = records().length;
	const seen = deferred();
	const release = deferred();
	const exact = () => ({ status: 200, body: { result: server.identity } });
	server.health(() => {
		seen.resolve();
		return release.promise;
	});
	const oldTick = service.checkBackendHealth();
	await seen.promise;
	assert.deepEqual(await service.requestDesktop(request), {
		status: 200,
		body: body(flags),
	});
	release.resolve(exact());
	await oldTick;
	assert.equal(records().length, baseline);
	// Core's Uvicorn caches its Date for a server tick, without caching the body.
	const instant = Date.now();
	const clock = t.mock.method(Date, "now", () => instant);
	try {
		server.health(() => ({
			...exact(),
			headers: { date: new Date(instant - 1_000).toUTCString() },
		}));
		await service.checkBackendHealth();
	} finally {
		clock.mock.restore();
	}
	assert.deepEqual(records().slice(baseline), [row("1.2.3")]);

	const loopStart = server.calls.length;
	const unsafeSamples = [
		{ ...exact(), headers: { age: "0" } },
		{ ...exact(), headers: { date: "Sun, 29 Nov 2020 12:00:00 GMT" } },
		{ ...exact(), sendDate: false },
		{ ...exact(), body: { result: { ...server.identity, version: "1.2.4" } } },
	];
	for (const sample of unsafeSamples) {
		server.answer(body({}));
		await service.requestDesktop(request);
		server.health(() => sample);
		await service.checkBackendHealth();
		assert.equal(service.daemonState.snapshot().pairing.available, true);
		assert.equal(records().length, baseline + 1);
		server.health(exact);
		await service.checkBackendHealth(); // failed proof was consumed
		assert.equal(records().length, baseline + 1);
	}
	assert.deepEqual(
		server.calls.slice(loopStart),
		unsafeSamples.flatMap(() => [
			["GET", "/v1/capabilities", true],
			["GET", "/health", false],
			["GET", "/health", false],
		]),
	);
	const superseded = deferred();
	const seenSuperseded = deferred();
	server.health(() => {
		seenSuperseded.resolve();
		return superseded.promise;
	});
	await service.requestDesktop(request); // missing is pending
	const nowOldTick = service.checkBackendHealth();
	await seenSuperseded.promise;
	server.answer(body({ [removal]: false, [leave]: false }));
	await service.requestDesktop(request); // newer unsupported, needs its own tick
	superseded.resolve(exact());
	await nowOldTick;
	assert.equal(records().length, baseline + 1);
	server.health(exact);
	await service.checkBackendHealth();
	assert.deepEqual(records().slice(baseline), [
		row("1.2.3"),
		row("1.2.3", "unsupported", "unsupported"),
	]);
	t.diagnostic(
		"pre-answer tick and superseded tick: no receipt; cached, old, undated and wrong-version health: no receipt on either tick",
	);
});

test("consumes no-identity, failed and updating health proof without changing health", async (t) => {
	const server = await listener(t);
	const service = new BackendServiceManager();
	await attach(service, server);
	const baseline = records().length;
	const exact = () => ({ status: 200, body: { result: server.identity } });
	await service.requestDesktop(request);
	server.health(() => ({ status: 503, body: {} }));
	await service.checkBackendHealth();
	server.health(exact);
	await service.checkBackendHealth();
	assert.equal(records().length, baseline);

	// Legacy health accepts a bare 200 as liveness, not a process identity.
	service.daemonState.attach(
		{ url: server.url, pid: process.pid, instanceId: "", version: "1.2.3" },
		{ owned: false },
	);
	server.health(() => ({ status: 200, body: {} }));
	await service.requestDesktop(request);
	await service.checkBackendHealth();
	assert.equal(service.daemonState.snapshot().state, "attached");
	assert.equal(records().length, baseline);

	server.health(exact);
	await attach(service, server);
	await service.requestDesktop(request);
	const seen = deferred();
	const release = deferred();
	server.health(() => {
		seen.resolve();
		return release.promise;
	});
	const tick = service.checkBackendHealth();
	await seen.promise;
	service.noteFenceAnswer();
	// An ordinary admitted answer can end the observed window before health returns.
	service.daemonState.recordTransportSuccess();
	assert.equal(service.daemonState.snapshot().updating, false);
	release.resolve(exact());
	await tick;
	server.health(exact);
	await service.checkBackendHealth();
	assert.equal(records().length, baseline);
	await service.requestDesktop(request);
	service.process = { pid: process.pid, exitCode: null, signalCode: null };
	Object.assign(server.identity, {
		instance_id: "exec-reload",
		version: "1.2.4",
	});
	await service.checkBackendHealth();
	assert.equal(service.daemonState.snapshot().version, "1.2.4");
	assert.equal(service.daemonState.snapshot().pairing.available, true);
	await service.checkBackendHealth();
	assert.equal(records().length, baseline);
	t.diagnostic(
		"503, identity-less 200, update fence and same-PID reanchor: no receipt, including after a later exact 200",
	);
});

// One loopback GET per existing caller, same response, real logger destination.
test("logs only normalized authenticated capability results on the ordinary read", async (t) => {
	const server = await listener(t);
	const service = new BackendServiceManager();
	service.backendUrl = server.url;
	service.desktopToken = token;
	const baseline = records().length;
	const positive = body({ ...flags, unapproved_feature: canary });
	const reply = async (responseBody, status = 200) => {
		server.answer(responseBody, status);
		assert.deepEqual(await service.requestDesktop(request), {
			status,
			body: responseBody,
		});
		if (service.daemonState.snapshot().pairing.available)
			await service.checkBackendHealth();
	};
	// Even a completed, bearer-authenticated capabilities request is not pairing.
	await reply(positive);
	assert.equal(service.daemonState.snapshot().pairing.available, false);
	assert.equal(records().length, baseline);

	await attach(service, server);
	await reply(positive);
	await reply(positive);
	await reply(body({}));
	await reply(body({ [removal]: "1", [leave]: true }));
	await reply(body({ [removal]: canary, [leave]: 1.5 })); // same normalized state
	await reply(body({ [removal]: null, [leave]: 3 }));
	await reply(body(flags, { desktop_available: false }));
	await reply(body(flags, { desktop_auth: "other" }));
	await reply(body(flags, { desktop_contract: 2 }));
	await reply(body(null));
	await reply({ ...positive, status: 403 });
	await reply({ status: positive.status, result: positive.result });
	await reply(positive, 201);
	// An observer (including a throwing logger) cannot change responses or pairing.
	const writer = logger.backendFileDebug;
	logger.backendFileDebug = () => {
		throw new Error(canary);
	};
	try {
		await reply(positive);
	} finally {
		logger.backendFileDebug = writer;
	}
	await reply(positive);
	assert.deepEqual(records().slice(baseline), [
		row("1.2.3"),
		row("1.2.3", "missing", "missing"),
		row("1.2.3", "unsupported", "unsupported"),
		row("1.2.3"),
	]);
	const calls = server.calls;
	assert.deepEqual(calls.slice(0, 3), [
		["GET", "/v1/capabilities", true],
		["GET", "/health", false],
		["GET", "/v1/desktop/sessions?limit=1", true],
	]);
	assert.deepEqual(
		calls.slice(3),
		Array.from({ length: 15 }, () => [
			["GET", "/v1/capabilities", true],
			["GET", "/health", false],
		]).flat(),
	);
	service.desktopToken = null;
	server.answer(positive);
	assert.deepEqual(await service.requestDesktop(request), {
		status: 200,
		body: {
			...positive,
			result: { ...positive.result, desktop_available: false },
		},
	});
	assert.deepEqual(calls.at(-1), ["GET", "/v1/capabilities", false]);
	assert.equal(records().length, baseline + 4);
});

test("does not replay delayed replies across attachment, pairing or newer reads", async (t) => {
	const first = await listener(t, "1.2.3");
	const second = await listener(t, "1.2.4");
	const garbage = await listener(t, `1.2.4\n${canary}`);
	const service = new BackendServiceManager();
	await attach(service, first);
	const baseline = records().length;
	const delay = async (server) => {
		const seen = deferred();
		const release = deferred();
		server.respond(() => {
			seen.resolve();
			return release.promise;
		});
		const old = service.requestDesktop(request);
		await seen.promise;
		return async () => {
			release.resolve({ status: 200, body: body(flags) });
			assert.deepEqual(await old, { status: 200, body: body(flags) });
		};
	};
	const finishFirst = await delay(first);
	await attach(service, second);
	await service.requestDesktop(request);
	await finishFirst();
	await service.checkBackendHealth();

	const finishStalePaired = await delay(second);
	service.daemonState.setPairing(DAEMON_UNPAIRED);
	service.daemonState.setPairing(DAEMON_PAIRED);
	await finishStalePaired();
	await service.checkBackendHealth();
	assert.equal(records().length, baseline + 1);

	const finishOlder = await delay(second);
	second.answer(body({}));
	await service.requestDesktop(request);
	await finishOlder();
	await service.checkBackendHealth();
	assert.deepEqual(records().slice(baseline), [
		row("1.2.4"),
		row("1.2.4", "missing", "missing"),
	]);
	second.answer(body(flags));
	await service.requestDesktop(request);
	await service.checkBackendHealth();
	await attach(service, second); // A re-attach with the same address/version is fresh evidence.
	await service.requestDesktop(request);
	await service.checkBackendHealth();
	const finishOldCore = await delay(second);
	service.daemonState.observe({
		kind: "reanchored",
		identity: {
			url: second.url,
			pid: process.pid,
			instanceId: "synthetic-exec",
			version: "1.2.5",
		},
		detail: "synthetic in-place reload",
	});
	await finishOldCore();
	assert.equal(records().length, baseline + 4);
	Object.assign(second.identity, {
		instance_id: "synthetic-exec",
		version: "1.2.5",
	});
	second.answer(body(flags));
	await service.requestDesktop(request);
	await service.checkBackendHealth();
	await attach(service, garbage);
	await service.requestDesktop(request);
	await service.checkBackendHealth();
	assert.deepEqual(records().slice(baseline + 2), [
		row("1.2.4"),
		row("1.2.4"),
		row("1.2.5"),
		row("unknown"),
	]);
});

test("uses the existing rotation and repeats an unchanged positive on a fresh launch", async (t) => {
	const server = await listener(t);
	const previousLaunch = new BackendServiceManager();
	await attach(previousLaunch, server);
	await previousLaunch.requestDesktop(request);
	await previousLaunch.checkBackendHealth();
	const file = backendLogger.transports.file;
	const maxSize = file.maxSize;
	try {
		// Trigger the real transport's rotation without writing a 10 MiB fixture.
		file.maxSize = 1;
		logger.info("synthetic rotation", LogFileType.BACKEND);
	} finally {
		file.maxSize = maxSize;
	}
	assert.deepEqual(records("backend-service.old.log").at(-1), row("1.2.3"));
	await previousLaunch.requestDesktop(request);
	await previousLaunch.checkBackendHealth();
	assert.deepEqual(records(), []);
	const newLaunch = new BackendServiceManager();
	await attach(newLaunch, server);
	assert.deepEqual(records(), []);
	await newLaunch.requestDesktop(request);
	assert.deepEqual(records(), []);
	await newLaunch.checkBackendHealth();
	assert.deepEqual(records(), [row("1.2.3")]);
});

test("literal runbook uses stable append positions, not log wall time", (t) => {
	const doc = readFileSync(
		new URL(
			"../docs/desktop-team-bridge-capability-receipt.md",
			import.meta.url,
		),
		"utf8",
	);
	const [, block] = doc.match(RUNBOOK_SHELL) ?? [];
	assert.ok(block, "capture shell block must exist");
	const shell = block.replace(RUNBOOK_INDENT, "");
	const [, script] = shell.match(RUNBOOK_HEREDOC) ?? [];
	assert.ok(script, "literal Python heredoc must exist");
	const output = spawnSync(
		"python3",
		[
			"-c",
			String.raw`
from contextlib import redirect_stdout
from io import StringIO
import os
from pathlib import Path
import sys
from unittest.mock import patch

program = compile(sys.stdin.read(), '<documented extractor>', 'exec')
logs = Path.home() / 'Library/Application Support/Local Operator/logs'
logs.mkdir(parents=True)
archive, active = [logs / n for n in ('backend-service.old.log', 'backend-service.log')]
none = 'No fresh receipt; inconclusive.'

def run(*args):
    buffer = StringIO()
    with patch.object(sys, 'argv', ['-', *args]), redirect_stdout(buffer):
        exec(program, {})
    return buffer.getvalue().strip()

def line(time, flag):
    data = ('{"backendVersion":"1.2.3","team_bridge_endpoint_member_removal":'
            + flag + ',"team_bridge_leave_withdraws_agent":' + flag + '}')
    return f'[{time}] [debug] [desktop-team-bridge-capabilities] {data}\n', f'{time} {data}'

def append(path, contents):
    with path.open('a') as logfile:
        logfile.write(contents)

stale, _ = line('2026-11-29 13:00:00.000', '1')
positive, positive_out = line('2026-11-29 10:00:01.000', '1')
negative, negative_out = line('2026-11-29 09:00:02.000', '"missing"')
archive.write_text(stale)
active.write_text(stale)
with patch.object(os, 'open', side_effect=AssertionError('baseline opened a log')):
    baseline = run('baseline')
assert run('scan', baseline) == none  # stale positive's wall clock looks newer
print('unchanged legacy positives: ' + none)
append(active, positive)
assert run('scan', baseline) == positive_out
print('fresh positive: ' + positive_out)
active.replace(archive)
active.write_text(negative + positive.replace('1.2.3', 'not-a-version-canary'))
assert run('scan', baseline) == negative_out
print('older wall time after one rotation: ' + negative_out)

# Race the exact descriptor opens. The pre-open view had a positive archive
# and a fresher negative active; the old scanner would silently miss the latter.
original_open = os.open
raced = []
def rotate_on_active_open(path, *args):
    if path == active:
        active.replace(archive)
        active.write_text('fixture log line after second rotation\n')
        raced.append(True)
    return original_open(path, *args)
with patch.object(os, 'open', rotate_on_active_open):
    assert run('scan', baseline) == none
assert raced == [True]
assert run('scan', baseline) == none
print('rotation between opens / lost baseline generation: ' + none)

baseline = run('baseline')
append(active, positive)
original_fstat = os.fstat
stats = []
def append_after_first_descriptor_pass(fd):
    info = original_fstat(fd)
    stats.append(fd)
    if len(stats) == 3:  # first descriptor check after reading candidates
        append(active, negative)
    return info
with patch.object(os, 'fstat', append_after_first_descriptor_pass):
    assert run('scan', baseline) == none
assert len(stats) >= 3
assert run('scan', baseline) == negative_out
print('append during scan: ' + none)

baseline = run('baseline')
active.write_text(positive)  # shorter on the same inode
assert run('scan', baseline) == none
print('truncation: ' + none)
active.write_text(positive[:-1])
baseline = run('baseline')
append(active, '\n')
assert run('scan', baseline) == none  # cannot complete a pre-baseline row
print('pre-baseline partial line completed later: ' + none)
baseline = run('baseline')
active.write_text('[log cropped]\n' + positive * 3)  # same inode, regrown past old offset
assert run('scan', baseline) == none
print('in-place crop with regrowth: ' + none)
`,
		],
		{
			input: script,
			encoding: "utf8",
			env: { ...process.env, HOME: join(root, "extractor") },
		},
	);
	assert.ifError(output.error);
	assert.equal(output.status, 0, output.stderr);
	assert.equal(output.stderr, "");
	for (const line of output.stdout.trim().split("\n")) t.diagnostic(line);
	const smoke = spawnSync(
		"bash",
		["-c", `${shell}\nh4_receipt scan "$H4_BASELINE"`],
		{
			encoding: "utf8",
			env: { ...process.env, HOME: join(root, "no-log-yet") },
		},
	);
	assert.ifError(smoke.error);
	assert.equal(smoke.status, 0, smoke.stderr);
	assert.equal(smoke.stderr, "");
	assert.equal(smoke.stdout, "No fresh receipt; inconclusive.\n");
});
