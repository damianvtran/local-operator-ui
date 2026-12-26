/**
 * Regression guards for daemon discovery: which serve record the app attaches
 * to, and why it refuses the rest.
 *
 * These are the rules that replaced "probe one URL and accept any 200". They run
 * against REAL loopback HTTP servers and REAL record files in a temporary config
 * root, because the failures they encode were all about a live process answering
 * something plausible:
 *
 *   - a 200 with no `instance_id` (the old bug: a dev server eleven releases
 *     behind, accepted as "the backend");
 *   - a 200 from a process that is not the one the record described;
 *   - a record whose pid is gone, and one whose heartbeat stopped;
 *   - two live daemons, where the app must prefer the install the user's CLI
 *     runs over the newest process.
 *
 * The app is never launched: this bundles the shipped TypeScript in memory and
 * drives it directly, which is what makes it a unit-level guard rather than a
 * claim about the app.
 */

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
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
import { join } from "node:path";
import { after, before, test } from "node:test";
import { build } from "esbuild";
import { pythonChildEnv } from "./python-child-env.mjs";

const bundle = await build({
	stdin: {
		contents: 'export * from "./src/main/backend/discovery";',
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
});
const discovery = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);
const {
	HEALTH_PATH,
	addressHolders,
	addressHoldsLiveRecord,
	classifyRecord,
	classifyUnreachable,
	claimDesktopPlane,
	compareVersions,
	configRoot,
	discoverDaemons,
	isZombie,
	listenerPidsOn,
	normaliseAddress,
	parseRecord,
	pidLiveness,
	probeIdentity,
	probeUnidentified,
	rankCandidates,
	reapStaleRecords,
	readDesktopAvailable,
	readRecordForPid,
	readServeRecords,
	serveRunDir,
	HEARTBEAT_TIMEOUT_MS,
} = discovery;

let configRootPath;
let runDir;
// Every server this file opens is registered here, so a failing assertion can
// never leak a listener and hang the runner on an open handle.
const openServers = new Set();

before(() => {
	configRootPath = mkdtempSync(join(tmpdir(), "lop-ui-discovery-"));
	runDir = join(configRootPath, "run", "serve");
	mkdirSync(runDir, { recursive: true });
});

after(async () => {
	for (const server of openServers) {
		await new Promise((resolve) => server.close(resolve));
	}
	rmSync(configRootPath, { recursive: true, force: true });
});

/** A real daemon: a loopback HTTP server that answers `/health` like one. */
async function startDaemon({
	instanceId,
	version,
	prefix = "/tmp/prefix",
	installKind = "uv-tool",
	pid = process.pid,
	healthStatus = 200,
	healthBody,
	claim = null,
} = {}) {
	const seen = [];
	const server = createServer(async (req, res) => {
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		seen.push({
			path: req.url,
			method: req.method,
			authorization: req.headers.authorization,
			body: Buffer.concat(chunks).toString(),
		});
		if (req.url === "/v1/desktop/claim") {
			const verdict = claim ?? { status: 200 };
			res.writeHead(verdict.status, {
				"Content-Type": "application/json",
			});
			res.end(JSON.stringify(verdict.body ?? { status: verdict.status }));
			return;
		}
		if (req.url === "/v1/capabilities") {
			res.setHeader("Content-Type", "application/json");
			res.end(
				JSON.stringify({
					status: 200,
					message: "ok",
					result: { desktop_available: false },
				}),
			);
			return;
		}
		if (req.url === "/health") {
			res.writeHead(healthStatus, { "Content-Type": "application/json" });
			if (healthBody !== undefined) {
				res.end(JSON.stringify(healthBody));
				return;
			}
			res.end(
				JSON.stringify({
					status: 200,
					message: "ok",
					result: {
						version,
						instance_id: instanceId,
						pid,
						prefix,
						install_kind: installKind,
					},
				}),
			);
			return;
		}
		res.writeHead(404).end();
	});
	openServers.add(server);
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = `http://127.0.0.1:${server.address().port}`;
	return {
		address,
		port: server.address().port,
		seen,
		close: () => new Promise((resolve) => server.close(resolve)),
	};
}

/** Write a record into the isolated run dir, or anywhere it is told to. */
function writeRecord(
	{
		pid,
		port,
		instanceId,
		version = "0.54.46",
		prefix = "/tmp/prefix",
		heartbeatAt,
		startedAt,
		claimKey = "",
		host = "127.0.0.1",
	},
	dir = runDir,
	name = null,
) {
	const now = Date.now() / 1000;
	// Keyed by pid in production; the tests name files explicitly where two
	// records must coexist for one live pid (the ranking case).
	const file = join(dir, name ?? `${pid}.json`);
	writeFileSync(
		file,
		JSON.stringify({
			pid,
			host,
			port,
			instance_id: instanceId,
			version,
			source_ref: "",
			prefix,
			install_kind: "uv-tool",
			desktop: false,
			claim_key: claimKey,
			started_at: startedAt ?? now - 10,
			heartbeat_at: heartbeatAt ?? now - 1,
		}),
		{ mode: 0o600 },
	);
	return file;
}

/** A pid that is definitely gone: a child we waited out. */
async function deadPid() {
	const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
	const pid = child.pid;
	await new Promise((resolve) => child.on("exit", resolve));
	return pid;
}

/**
 * A pid that is a ZOMBIE: exited, and not reaped by its parent.
 *
 * Python is the instrument because the state only exists while a parent
 * declines to reap, and Node's event loop reaps every child it spawns. Returns
 * null where no interpreter is available, so the case is skipped rather than
 * silently passing.
 */
async function zombiePid() {
	const child = spawn(
		"python3",
		[
			"-c",
			"import os, time\npid = os.fork()\nif pid == 0:\n    os._exit(0)\nprint(pid, flush=True)\ntime.sleep(120)\n",
		],
		// A real interpreter, so its environment is stated rather than inherited
		// (scripts/python-child-env.mjs): an ambient `PYTHONPYCACHEPREFIX` pointing
		// inside an installed `.app` is how a harness wrote a cache into one.
		{ env: pythonChildEnv(), stdio: ["ignore", "pipe", "ignore"] },
	);
	const pid = await new Promise((resolve) => {
		const timer = setTimeout(() => resolve(null), 10_000);
		child.on("error", () => {
			clearTimeout(timer);
			resolve(null);
		});
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk) => {
			const match = chunk.match(/\d+/);
			if (match) {
				clearTimeout(timer);
				resolve(Number(match[0]));
			}
		});
	});
	if (pid === null) {
		child.kill("SIGKILL");
		return null;
	}
	/*
	 * Wait for the exit to have LANDED, not merely for the pid to be known.
	 *
	 * The parent prints the pid as soon as it has forked, and the child exits in
	 * its own scheduler slice after that, so a probe that runs between the two
	 * sees a live child: `pidLiveness` (signal 0) already answers "alive" while
	 * `isZombie` answers false. CI hit exactly that pair - the case failed on
	 * `isZombie === true` after signal 0 had passed - which is the fixture
	 * racing the kernel rather than discovery misreading a corpse. Polling here
	 * is what makes the fixture describe the state the case is about.
	 */
	const deadline = Date.now() + 10_000;
	while (!isZombie(pid) && Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	if (!isZombie(pid)) {
		child.kill("SIGKILL");
		throw new Error(
			`pid ${pid} never became a zombie within 10s; an unreaped child is what this fixture exists to hold`,
		);
	}
	return { pid, child };
}

const env = () => ({ LOCAL_OPERATOR_CONFIG_DIR: configRootPath });

const silence = () => {};

test("the config root honours LOCAL_OPERATOR_CONFIG_DIR over the home default", () => {
	assert.equal(
		configRoot({ LOCAL_OPERATOR_CONFIG_DIR: "/tmp/isolated" }),
		"/tmp/isolated",
	);
	assert.equal(
		serveRunDir({ LOCAL_OPERATOR_CONFIG_DIR: "/tmp/isolated" }),
		"/tmp/isolated/run/serve",
	);
	assert.match(configRoot({}), /\.local-operator$/);
	assert.match(serveRunDir({}), /\.local-operator\/run\/serve$/);
});

test("a live daemon with a matching instance_id is discovered and identified", async () => {
	const daemon = await startDaemon({
		instanceId: "instance-live-1",
		version: "0.54.46",
		prefix: "/Users/x/.local/share/uv/tools/local-operator",
	});
	const file = writeRecord({
		pid: process.pid,
		port: daemon.port,
		instanceId: "instance-live-1",
	});
	const lines = [];
	const result = await discoverDaemons({
		env: env(),
		configuredUrl: daemon.address,
		log: (line) => lines.push(line),
	});
	assert.equal(result.candidates.length, 1);
	assert.equal(result.picked.record.instance_id, "instance-live-1");
	assert.equal(result.picked.identity.version, "0.54.46");
	// The configured URL does not ELEVATE: an address it names ranks last.
	assert.equal(result.picked.source, "configured");
	assert.equal(result.noRecordsAtAll, false);
	assert.ok(
		lines.some((line) => line.includes("candidate")),
		"every candidate is logged so a wrong pick is diagnosable",
	);
	await daemon.close();
	rmSync(file, { force: true });
});

test("a listener that answers 200 without an instance_id is REJECTED (the old bug)", async () => {
	// :8080 in the operator's report: a live server, answering health, that is
	// not the daemon the record described. A bare 200 used to be enough.
	const stranger = await startDaemon({
		healthBody: { hello: "world" },
	});
	const result = await discoverDaemons({
		env: env(),
		configuredUrl: stranger.address,
		log: silence,
	});
	assert.equal(result.picked, null);
	assert.equal(result.candidates.length, 0);
	const rejection = result.rejected.find((r) => r.subject === stranger.address);
	assert.ok(
		rejection,
		"the configured address is reported, not silently skipped",
	);
	assert.equal(rejection.reason, "not-a-daemon");
	await stranger.close();
});

test("a daemon answering with a DIFFERENT instance_id is rejected", async () => {
	const daemon = await startDaemon({
		instanceId: "instance-actual",
		version: "0.54.46",
	});
	// A record that names the same address but a different process: the pid
	// reuse / port reuse case the identity check exists for.
	const file = writeRecord({
		pid: process.pid,
		port: daemon.port,
		instanceId: "instance-recorded",
	});
	const result = await discoverDaemons({ env: env(), log: silence });
	assert.equal(result.picked, null);
	assert.equal(result.rejected[0].reason, "identity-mismatch");
	assert.match(result.rejected[0].detail, /instance-recorded/);
	await daemon.close();
	rmSync(file, { force: true });
});

test("a record whose pid is gone is rejected as stale and offered for reaping", async () => {
	const pid = await deadPid();
	const file = writeRecord({
		pid,
		port: 65533,
		instanceId: "instance-dead",
		heartbeatAt: Date.now() / 1000 - (HEARTBEAT_TIMEOUT_MS + 5_000) / 1000,
	});
	const before = readServeRecords(runDir).files.length;
	const result = await discoverDaemons({ env: env(), log: silence });
	assert.equal(result.picked, null);
	const rejection = result.rejected.find((r) => r.subject === file);
	assert.equal(rejection.reason, "pid-dead");
	assert.deepEqual(result.reapable, [file]);
	assert.equal(
		readServeRecords(runDir).files.length,
		before,
		"discovery itself does not delete",
	);
	assert.deepEqual(reapStaleRecords(result.reapable), [file]);
	assert.ok(!readServeRecords(runDir).files.some((f) => f.file === file));
	/*
	 * And it was MOVED, not deleted. The backend's own reaper keeps a
	 * proven-dead record in `<run dir>/reaped/<pid>.json` so the attention
	 * classifier can still answer "why did this run die"; an unlink here turned a
	 * diagnosable death into the no-evidence case that mechanism exists to
	 * prevent.
	 */
	const sidecar = join(runDir, "reaped", `${pid}.json`);
	assert.ok(existsSync(sidecar), "the dead record is kept as evidence");
	assert.equal(
		JSON.parse(readFileSync(sidecar, "utf8")).instance_id,
		"instance-dead",
		"the evidence is the record itself, unchanged",
	);
});

test("a ZOMBIE pid is dead, so its record neither wedges the app nor blocks spawning", async (t) => {
	const zombie = await zombiePid();
	if (!zombie) {
		t.skip("python3 is not available to hold an unreaped pid");
		return;
	}
	t.after(() => zombie.child.kill("SIGKILL"));
	/*
	 * Signal 0 succeeds against an exited-but-unreaped process, which is how a
	 * corpse kept its record classified `wedged` - and a wedged record forbids
	 * spawning. The app could then neither attach to the daemon nor start its own,
	 * for as long as the zombie's parent declined to reap it.
	 */
	assert.equal(pidLiveness(zombie.pid), "alive");
	assert.equal(discovery.isZombie(zombie.pid), true);
	assert.equal(pidLiveness(zombie.pid, { checkZombie: true }), "dead");
	const file = writeRecord({
		pid: zombie.pid,
		port: 65532,
		instanceId: "instance-zombie",
		heartbeatAt: Date.now() / 1000 - (HEARTBEAT_TIMEOUT_MS + 5_000) / 1000,
	});
	const result = await discoverDaemons({ env: env(), log: silence });
	assert.equal(
		result.rejected.find((r) => r.subject === file)?.reason,
		"pid-dead",
		"a zombie is dead, not wedged",
	);
	assert.equal(
		result.blocksSpawn,
		false,
		"a corpse must not keep the app from starting its own daemon",
	);
	assert.deepEqual(reapStaleRecords(result.reapable), [file]);
	rmSync(file, { force: true });
});

test("a WEDGED record (live pid, stopped heartbeat) is reported, not attached to, not reaped", async () => {
	const file = writeRecord({
		pid: process.pid,
		port: 65534,
		instanceId: "instance-wedged",
		heartbeatAt: Date.now() / 1000 - (HEARTBEAT_TIMEOUT_MS + 5_000) / 1000,
	});
	const result = await discoverDaemons({ env: env(), log: silence });
	const rejection = result.rejected.find((r) => r.subject === file);
	assert.equal(rejection.reason, "wedged");
	assert.equal(result.picked, null);
	assert.deepEqual(result.reapable, [], "a live process keeps its record");
	/*
	 * Reported as its own fact, not merely as "blocked": a surface told only
	 * `blocksSpawn` rendered a daemon that is RUNNING as an outage, which is the
	 * remaining way this app told a user their server was offline while a process
	 * was still there.
	 */
	assert.deepEqual(result.wedged, [{ file, pid: process.pid, alive: true }]);
	assert.equal(result.blocksSpawn, true);
	rmSync(file, { force: true });
});

test("a dead pid with a FRESH heartbeat is wedged too, and the report does not call it alive", async () => {
	const gone = await deadPid();
	/*
	 * `classifyRecord` refuses to call this `stale` - the heartbeat has not aged
	 * past the timeout, so the record is too fresh to reap - and it is wedged for
	 * the opposite reason from the case above: the process is GONE. QA round 1
	 * (Q-N1) caught the report saying "pid N is alive" here, which is a claim the
	 * check never made, so the two reasons are now carried apart.
	 */
	const file = writeRecord({
		pid: gone,
		port: 65531,
		instanceId: "instance-dead-but-fresh",
	});
	const result = await discoverDaemons({ env: env(), log: silence });
	const rejection = result.rejected.find((r) => r.subject === file);
	assert.equal(rejection.reason, "wedged");
	assert.doesNotMatch(rejection.detail, /is alive/);
	assert.match(rejection.detail, /is gone and its heartbeat is only/);
	assert.deepEqual(result.wedged, [{ file, pid: gone, alive: false }]);
	rmSync(file, { force: true });
});

test("a record from the future is ignored rather than trusted for ordering", async () => {
	const file = writeRecord({
		pid: process.pid,
		port: 65535,
		instanceId: "instance-future",
		startedAt: Date.now() / 1000 + 3600,
	});
	const result = await discoverDaemons({ env: env(), log: silence });
	assert.equal(
		result.rejected.find((r) => r.subject === file).reason,
		"clock-skew",
	);
	rmSync(file, { force: true });
});

test("ranking prefers the install the user's CLI runs over the newest process", async () => {
	const pinnedPrefix = "/tmp/uv-tools/local-operator";
	const older = await startDaemon({
		instanceId: "instance-cli",
		version: "0.54.46",
		prefix: pinnedPrefix,
	});
	const newer = await startDaemon({
		instanceId: "instance-newest",
		version: "0.99.0",
		prefix: "/tmp/bundled-venv",
	});
	const olderFile = writeRecord(
		{
			pid: process.pid,
			port: older.port,
			instanceId: "instance-cli",
			version: "0.54.46",
			prefix: pinnedPrefix,
		},
		runDir,
		"cli-install.json",
	);
	const newerFile = writeRecord(
		{
			pid: process.pid,
			port: newer.port,
			instanceId: "instance-newest",
			version: "0.99.0",
			prefix: "/tmp/bundled-venv",
		},
		runDir,
		"bundled-venv.json",
	);

	const result = await discoverDaemons({
		env: env(),
		preferredPrefix: pinnedPrefix,
		log: silence,
	});
	assert.equal(result.candidates.length, 2);
	assert.equal(result.picked.record.prefix, pinnedPrefix);

	// Without a named preferred install, the NEWER build wins instead.
	const unpinned = await discoverDaemons({ env: env(), log: silence });
	assert.equal(unpinned.picked.record.version, "0.99.0");

	await older.close();
	await newer.close();
	rmSync(olderFile, { force: true });
	rmSync(newerFile, { force: true });
});

test("ranking compares versions numerically, and treats the configured URL as last", () => {
	const candidate = (version, source, startedAt = 0, prefix = "/p") => ({
		address: `http://${version}:1`,
		record: { version, source_ref: "", started_at: startedAt, prefix },
		file: "f",
		health: "live",
		source,
		identity: {},
	});
	assert.ok(
		compareVersions("0.54.46", "0.54.9") > 0,
		"the patch component is numeric, not lexicographic",
	);
	assert.equal(compareVersions("0.55.0", "0.54.99"), 1);
	assert.equal(compareVersions("1.0.0", "1.0.0-rc1"), 0);
	const ranked = rankCandidates(
		[candidate("9.9.9", "configured"), candidate("0.1.0", "record")],
		null,
	);
	assert.equal(
		ranked[0].record.version,
		"0.1.0",
		"a configured address never outranks a found daemon",
	);
	const byVersion = rankCandidates(
		[candidate("0.1.0", "record", 999), candidate("0.2.0", "record")],
		null,
	);
	assert.equal(byVersion[0].record.version, "0.2.0");
});

test("a daemon with no records at all is reported, so the caller knows to use the legacy probe", async () => {
	const emptyRoot = mkdtempSync(join(tmpdir(), "lop-ui-discovery-empty-"));
	const result = await discoverDaemons({
		env: { LOCAL_OPERATOR_CONFIG_DIR: emptyRoot },
		log: silence,
	});
	assert.equal(result.noRecordsAtAll, true);
	assert.equal(result.picked, null);
	rmSync(emptyRoot, { recursive: true, force: true });
});

test("pid liveness follows the backend's own rule: ESRCH is gone, EPERM is alive", async () => {
	assert.equal(pidLiveness(process.pid), "alive");
	assert.equal(pidLiveness(await deadPid()), "dead");
	// PID 1 is alive but not ours: EPERM means alive for this question.
	assert.equal(pidLiveness(1), "alive");
});

test("classification needs BOTH a dead pid and an aged heartbeat to call a record stale", async () => {
	const now = Date.now();
	const gone = await deadPid();
	const record = (pid, heartbeatAgeMs) => ({
		pid,
		host: "127.0.0.1",
		port: 1111,
		instance_id: "i",
		version: "0.54.46",
		source_ref: "",
		prefix: "",
		install_kind: "",
		desktop: false,
		claim_key: "",
		started_at: 0,
		heartbeat_at: (now - heartbeatAgeMs) / 1000,
	});
	assert.equal(classifyRecord(record(process.pid, 1_000), now), "live");
	assert.equal(
		classifyRecord(record(gone, 1_000), now),
		"wedged",
		"a fresh heartbeat on a dead pid is not yet stale",
	);
	assert.equal(
		classifyRecord(record(gone, HEARTBEAT_TIMEOUT_MS + 1_000), now),
		"stale",
	);
	assert.equal(
		classifyRecord(record(process.pid, HEARTBEAT_TIMEOUT_MS + 1_000), now),
		"wedged",
		"a live process is never stale",
	);
});

test("record parsing refuses a record with no dialable address rather than guessing", () => {
	assert.equal(
		parseRecord({ pid: 1, host: "127.0.0.1", port: 0, instance_id: "i" }, "f")
			.problem,
		"malformed",
	);
	assert.equal(
		parseRecord({ host: "127.0.0.1", port: 1, instance_id: "i" }, "f").problem,
		"malformed",
	);
	assert.equal(
		parseRecord({ pid: 1, host: "127.0.0.1", port: 1 }, "f").problem,
		"malformed",
	);
	assert.equal(parseRecord([], "f").problem, "malformed");
	const ok = parseRecord(
		{ pid: 1, host: "::1", port: 1111, instance_id: "i" },
		"f",
	);
	assert.equal(ok.problem, undefined);
	assert.equal(discovery.recordAddress(ok.record), "http://[::1]:1111");
});

test("the claim handshake sends the record's key as the bearer, never null or a wildcard", async () => {
	const claimed = await startDaemon({
		instanceId: "instance-claim",
		version: "0.54.46",
		claim: {
			status: 200,
			body: { claimed: true, instance_id: "instance-claim" },
		},
	});
	const outcome = await claimDesktopPlane(
		claimed.address,
		"key-from-the-record",
		{
			origins: [
				"http://localhost:5173",
				"null",
				"*",
				"file:///x",
				"not-an-origin",
			],
		},
	);
	assert.deepEqual(outcome, {
		outcome: "claimed",
		origins: ["http://localhost:5173"],
	});
	const request = claimed.seen.find((r) => r.path === "/v1/desktop/claim");
	assert.equal(request.method, "POST");
	assert.equal(request.authorization, "Bearer key-from-the-record");
	assert.deepEqual(JSON.parse(request.body), {
		origins: ["http://localhost:5173"],
	});
	await claimed.close();

	// A native caller (no renderer origin to declare) sends an empty object.
	const native = await startDaemon({
		instanceId: "instance-native",
		version: "0.54.46",
		claim: { status: 200, body: { claimed: true } },
	});
	await claimDesktopPlane(native.address, "another-key", { origins: ["null"] });
	const nativeClaim = native.seen.find((r) => r.path === "/v1/desktop/claim");
	assert.deepEqual(JSON.parse(nativeClaim.body), {});
	await native.close();
});

test("the claim latch's 409 and a wrong key's 401 are distinct, named outcomes", async () => {
	const latched = await startDaemon({
		instanceId: "instance-latched",
		version: "0.54.46",
		claim: {
			status: 409,
			body: { detail: "This desktop plane is already controlled." },
		},
	});
	assert.deepEqual(await claimDesktopPlane(latched.address, "key", {}), {
		outcome: "already-claimed",
		status: 409,
	});
	await latched.close();

	const wrongKey = await startDaemon({
		instanceId: "instance-wrongkey",
		version: "0.54.46",
		claim: {
			status: 401,
			body: { detail: "Desktop claim authorization is required." },
		},
	});
	assert.deepEqual(await claimDesktopPlane(wrongKey.address, "stale-key", {}), {
		outcome: "wrong-key",
		status: 401,
	});
	await wrongKey.close();

	const refused = await startDaemon({
		instanceId: "instance-refused",
		version: "0.54.46",
		claim: {
			status: 503,
			body: { detail: "This backend published no desktop claim key." },
		},
	});
	assert.deepEqual(await claimDesktopPlane(refused.address, "key", {}), {
		outcome: "refused",
		status: 503,
		detail: "claim refused with 503",
	});
	await refused.close();
});

test("a claim route that is ABSENT is its own outcome, not one more refusal", async () => {
	/*
	 * WHY 404 gets its own outcome. It is the one refusal a status names
	 * unambiguously: the daemon's own contract for `/v1/desktop/claim` lists
	 * 403/400/409/503/401 and never 404, so a 404 can only mean the ROUTE does not
	 * exist - the install predates the handshake. Lumped into `refused` it was
	 * indistinguishable from "this daemon refused my credential", which is a
	 * different sentence with a different remedy (design § 1.6, § 2 S3).
	 *
	 * The three sibling statuses are asserted beside it so the distinction cannot
	 * quietly collapse: 409 is the latch, 401 a key the record got wrong, 403 a
	 * refusal, and none of them may become `no-handshake`.
	 */
	const absent = await startDaemon({
		instanceId: "instance-no-route",
		version: "0.54.39",
		claim: { status: 404, body: { detail: "Not Found" } },
	});
	assert.deepEqual(await claimDesktopPlane(absent.address, "key", {}), {
		outcome: "no-handshake",
		status: 404,
	});
	await absent.close();

	for (const [status, expected] of [
		[409, "already-claimed"],
		[401, "wrong-key"],
		[403, "refused"],
	]) {
		const daemon = await startDaemon({
			instanceId: `instance-${status}`,
			version: "0.54.46",
			claim: { status, body: { detail: `refused ${status}` } },
		});
		const outcome = await claimDesktopPlane(daemon.address, "key", {});
		assert.equal(
			outcome.outcome,
			expected,
			`${status} must stay its own outcome rather than reading as an absent route`,
		);
		await daemon.close();
	}
});

test("a capability refusal is read as a capability, never as liveness", async () => {
	const gated = await startDaemon({
		instanceId: "instance-gated",
		version: "0.54.46",
	});
	const reported = await readDesktopAvailable(gated.address);
	assert.equal(
		reported.available,
		false,
		"desktop_available false before a claim",
	);
	assert.equal(reported.status, 200);
	await gated.close();

	// A daemon that is not there answers nothing - a null, not a "false".
	const gone = await readDesktopAvailable("http://127.0.0.1:1");
	assert.equal(gone.available, null);
	assert.equal(gone.status, null);
});

test("a probe with a 2 s budget does not wait out a hung listener", async () => {
	const hung = createServer(() => {
		/* never answers */
	});
	await new Promise((resolve) => hung.listen(0, "127.0.0.1", resolve));
	const address = `http://127.0.0.1:${hung.address().port}`;
	const started = Date.now();
	const probe = await probeIdentity(address, "whatever", { timeoutMs: 500 });
	assert.equal(probe.outcome, "unreachable");
	assert.ok(Date.now() - started < 5_000);
	await new Promise((resolve) => hung.close(resolve));
});

test("addresses are normalised so an address comparison is exact", () => {
	assert.equal(
		normaliseAddress("http://127.0.0.1:1111/"),
		"http://127.0.0.1:1111",
	);
	/*
	 * ONE SPELLING PER LISTENER (review round 1, R1-4). `localhost` is what a
	 * configuration or the CSP may say and `127.0.0.1` is what this app's own serve
	 * records say; before the fold, the record gate compared the two as strings, did
	 * not find the record its own daemon had written, and fell through to the
	 * occupancy probe for an address the registry already described.
	 */
	assert.equal(
		normaliseAddress("http://localhost:1111"),
		"http://127.0.0.1:1111",
		"a configuration naming `localhost` names the address its own records describe",
	);
	assert.equal(
		normaliseAddress("http://LocalHost:1111"),
		"http://127.0.0.1:1111",
		"the host is folded case-insensitively, as DNS names are",
	);
	/*
	 * THE FULLY QUALIFIED SPELLING OF THE SAME NAME (agent round 2, N1). `localhost.` is
	 * `localhost` to a resolver and `new URL` keeps the dot, so the fold still had one
	 * spelling of one listener that compared unequal to its own record.
	 */
	assert.equal(
		normaliseAddress("http://localhost.:1111"),
		"http://127.0.0.1:1111",
		"a trailing dot is the qualified spelling of the same host",
	);
	/*
	 * A SCHEMELESS `host:port` IS NOT AN ADDRESS (agent round 2, N2). `new URL` reads it
	 * as a scheme with an empty host, and the first version of this function returned
	 * that - `localhost://:80` - as a non-null address the record comparison then
	 * trusted. No hostname means no address.
	 */
	assert.equal(
		normaliseAddress("localhost:1111"),
		null,
		"a schemeless host:port is refused rather than invented into an address",
	);
	assert.equal(normaliseAddress("127.0.0.1:1111"), null);
	/*
	 * IPv6 loopback keeps its own identity - a daemon bound to `::1` alone is not
	 * reachable at `127.0.0.1` - but its own two spellings are folded to the one the
	 * URL parser hands back, because a serve record stores the host bare.
	 */
	assert.equal(normaliseAddress("http://[::1]:1111"), "http://[::1]:1111");
	assert.equal(
		normaliseAddress("http://[0:0:0:0:0:0:0:1]:1111"),
		"http://[::1]:1111",
		"the expanded and the compressed IPv6 loopback are one address",
	);
	assert.equal(normaliseAddress("not a url"), null);
	assert.equal(normaliseAddress(""), null);
	assert.equal(normaliseAddress(null), null);
});

/*
 * A probe that did not ANSWER is not a probe that was REFUSED.
 *
 * WHY these two cases exist side by side. The app's liveness rule counts failed
 * probes, and before the cause was carried this far both of the cases below
 * arrived at the state machine as the same observation - so a daemon in the
 * middle of one long turn, which is the operator's ordinary condition, was
 * reported offline after three probes while it answered every real request.
 * Only one of these two facts justifies saying a server is gone.
 */

test("a health deadline during the body is silence, not proof of a different server", async () => {
	const address = "http://127.0.0.1:23456";
	for (const probe of [
		(options) => probeIdentity(address, "expected", options),
		(options) => probeUnidentified(address, options),
	]) {
		const result = await probe({
			fetchImpl: async () => ({
				status: 200,
				json: async () => {
					throw new DOMException("body deadline", "TimeoutError");
				},
			}),
		});
		assert.equal(result.outcome ?? result.reason, "unreachable");
		assert.equal(result.cause, "timeout");
		const malformed = await probe({ fetchImpl: async () => new Response("{") });
		assert.equal(malformed.outcome ?? malformed.reason, "not-a-daemon");
	}
});

test("a listener that cannot answer in budget is `timeout`, never `refused`", async () => {
	const hung = createServer(() => {
		/* accepts the connection and never replies */
	});
	await new Promise((resolve) => hung.listen(0, "127.0.0.1", resolve));
	const address = `http://127.0.0.1:${hung.address().port}`;
	const probe = await probeIdentity(address, "whatever", { timeoutMs: 500 });
	assert.equal(probe.outcome, "unreachable");
	assert.equal(
		probe.cause,
		"timeout",
		"something IS listening; the budget is what expired",
	);
	assert.equal(
		classifyUnreachable({ name: "TimeoutError" }),
		"timeout",
		"an AbortSignal.timeout rejection classifies by its own name",
	);
	await new Promise((resolve) => hung.close(resolve));
});

test("a closed port is `refused`: that IS evidence of absence", async () => {
	/*
	 * Bind and immediately close, so the port is one nothing is listening on -
	 * the same shape as a daemon that has exited.
	 */
	const closed = createServer(() => {});
	await new Promise((resolve) => closed.listen(0, "127.0.0.1", resolve));
	const port = closed.address().port;
	await new Promise((resolve) => closed.close(resolve));
	const probe = await probeIdentity(`http://127.0.0.1:${port}`, "whatever", {
		timeoutMs: 2_000,
	});
	assert.equal(probe.outcome, "unreachable");
	assert.equal(
		probe.cause,
		"refused",
		"the OS refused the connection: nothing is accepting on that port",
	);
	assert.equal(
		classifyUnreachable({ cause: { code: "ECONNREFUSED" } }),
		"refused",
		"undici nests the errno on the cause, so both spellings are read",
	);
	assert.equal(classifyUnreachable({ code: "ENOTFOUND" }), "unresolved");
	assert.equal(classifyUnreachable(new Error("something else")), "other");
});

test("a daemon answering an address no record describes is reported WITH its identity", async () => {
	const daemon = createServer((request, response) => {
		if (request.url !== HEALTH_PATH) {
			response.writeHead(404).end();
			return;
		}
		response.writeHead(200, { "Content-Type": "application/json" });
		response.end(
			JSON.stringify({
				result: {
					instance_id: "identity-from-the-answer",
					pid: 42411,
					version: "0.55.6",
					prefix: "/Users/x/.local/share/uv/tools/local-operator",
					install_kind: "uv-tool",
				},
			}),
		);
	});
	await new Promise((resolve) => daemon.listen(0, "127.0.0.1", resolve));
	const address = `http://127.0.0.1:${daemon.address().port}`;
	const probe = await probeUnidentified(address, { timeoutMs: 2_000 });
	assert.equal(probe.reason, "identity-mismatch");
	/*
	 * The spawn gate is the caller, and it has to NAME what it found: the copy it
	 * produces carries the pid, and probing a second time to learn it would be a
	 * second chance to disagree with the first answer.
	 */
	assert.equal(probe.identity?.pid, 42411);
	assert.equal(probe.identity?.version, "0.55.6");
	await new Promise((resolve) => daemon.close(resolve));
});

/*
 * THE SPAWN GATE'S RECORD ARM IS SCOPED TO AN ADDRESS, NOT TO THE ROOT
 * (2026-09-23). It used to be "any record in this config root has a non-dead
 * pid", which forbade the spawn onto the address this app was configured for
 * because something else in the root had a live record - the app then had no
 * daemon and no way to get one, and quit. The same predicate now answers for each
 * address the app may spawn on, so a record for one address cannot veto another.
 */
test("blocksSpawn names the configured address, not the record root", async () => {
	const daemon = await startDaemon({
		instanceId: "holder-1",
		version: "0.61.4",
	});
	const file = writeRecord({
		pid: process.pid,
		port: daemon.port,
		instanceId: "holder-1",
		version: "0.61.4",
	});

	// A record for a DIFFERENT address, with a live pid, must not stop a spawn on
	// the address this app is configured for.
	const elsewhere = await discoverDaemons({
		env: env(),
		configuredUrl: "http://127.0.0.1:1",
		log: silence,
	});
	assert.equal(
		elsewhere.blocksSpawn,
		false,
		"a live record for another address is not a reason to refuse this one",
	);

	// The same root and the same record, asked about the address it NAMES.
	const same = await discoverDaemons({
		env: env(),
		configuredUrl: daemon.address,
		log: silence,
	});
	assert.equal(same.blocksSpawn, true);

	// And the helper the per-address gate uses answers the same question the same
	// way - one predicate, so discovery's verdict and the gate cannot disagree.
	assert.equal(addressHoldsLiveRecord(daemon.address, { env: env() }), true);
	/*
	 * AND THE SAME RECORD IS FOUND THROUGH THE OTHER SPELLING OF ITS LISTENER
	 * (review round 1, R1-4). A configuration may name `localhost` - the CSP and the
	 * manager's own local-host list both accept it - while the record this app wrote
	 * for the same listener says `127.0.0.1`. Before the fold the gate answered "no
	 * record" for it and fell through to the occupancy probe, so the app could spawn
	 * over a daemon its own records described.
	 */
	assert.equal(
		addressHoldsLiveRecord(`http://localhost:${daemon.port}`, { env: env() }),
		true,
		"`localhost` and `127.0.0.1` are one listener, so the record for one answers for the other",
	);
	assert.equal(
		addressHoldsLiveRecord("http://127.0.0.1:1", { env: env() }),
		false,
	);
	assert.deepEqual(
		addressHolders(daemon.address, { env: env() }).records.map((r) => r.pid),
		[process.pid],
		"the holder's own record is what the refusal is named from",
	);

	await daemon.close();
	rmSync(file, { force: true });
});

test("a pid read off the listening socket names a holder /health could not", async (t) => {
	const listener = createServer(() => {});
	// Register before any await/assert: a failed PID check must not leave this
	// listener alive and turn an assertion failure into a hung CI shard.
	t.after(async () => {
		if (listener.listening) {
			await new Promise((resolve) => listener.close(resolve));
		}
	});
	await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve));
	const port = listener.address().port;
	const lookupStarted = performance.now();
	const pids = listenerPidsOn(port);
	const lookupElapsedMs = performance.now() - lookupStarted;
	if (pids.length !== 1 || pids[0] !== process.pid) {
		// Duration alone cannot establish a timeout. This independent query records
		// command evidence only; it never replaces/retries the original assertion.
		const args = ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"];
		const diagnosticStarted = performance.now();
		const commandResult = spawnSync("lsof", args, {
			encoding: "utf8",
			timeout: 2_000,
			stdio: ["ignore", "pipe", "pipe"],
		});
		t.diagnostic(
			JSON.stringify({
				command: ["lsof", ...args],
				expectedPid: process.pid,
				pids,
				lookupElapsedMs,
				diagnosticElapsedMs: performance.now() - diagnosticStarted,
				status: commandResult.status,
				signal: commandResult.signal,
				code: commandResult.error?.code ?? null,
				error: commandResult.error?.message ?? null,
				stdout: commandResult.stdout,
				stderr: commandResult.stderr,
			}),
		);
	}
	assert.deepEqual(
		pids,
		[process.pid],
		"the kernel's own table is the source when nothing answered",
	);
	await new Promise((resolve) => listener.close(resolve));
	assert.deepEqual(listenerPidsOn(port), [], "a closed port names nobody");
	// Fails closed rather than throwing: a bad port, or a machine with no `lsof`.
	assert.deepEqual(listenerPidsOn(0), []);
	assert.deepEqual(listenerPidsOn(Number.NaN), []);
});

test("a record is readable by the pid that wrote it, and only by that pid", async () => {
	const daemon = await startDaemon({ instanceId: "holder-2" });
	const startedAt = Date.now() / 1000 - 120;
	const file = writeRecord({
		pid: process.pid,
		port: daemon.port,
		instanceId: "holder-2",
		version: "0.61.4",
		startedAt,
	});
	const record = readRecordForPid(process.pid, env());
	assert.equal(record?.instance_id, "holder-2");
	assert.equal(record?.started_at, startedAt);
	// Keyed by pid, so a record for another pid is not this pid's answer.
	assert.equal(readRecordForPid(process.pid + 1, env()), null);
	assert.equal(readRecordForPid(0, env()), null);
	await daemon.close();
	rmSync(file, { force: true });
});
