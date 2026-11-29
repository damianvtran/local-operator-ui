import assert from "node:assert/strict";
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
	let next = () => ({ status: 200, body: body(flags) });
	const server = createServer(async (req, res) => {
		const authenticated = req.headers.authorization === `Bearer ${token}`;
		calls.push([req.method, req.url, authenticated]);
		let reply;
		if (req.method === "GET" && req.url === "/health")
			reply = { status: 200, body: { result: identity } };
		else if (req.method === "GET" && req.url === "/v1/desktop/sessions?limit=1")
			reply = { status: authenticated ? 200 : 401, body: {} };
		else if (req.method === "GET" && req.url === "/v1/capabilities")
			reply = await next();
		else reply = { status: 405, body: { unexpected: true } };
		res.writeHead(reply.status, {
			"content-type": "application/json",
			"x-canary": canary,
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
		Array.from({ length: 15 }, () => ["GET", "/v1/capabilities", true]),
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

	const finishStalePaired = await delay(second);
	service.daemonState.setPairing(DAEMON_UNPAIRED);
	service.daemonState.setPairing(DAEMON_PAIRED);
	await finishStalePaired();
	assert.equal(records().length, baseline + 1);

	const finishOlder = await delay(second);
	second.answer(body({}));
	await service.requestDesktop(request);
	await finishOlder();
	assert.deepEqual(records().slice(baseline), [
		row("1.2.4"),
		row("1.2.4", "missing", "missing"),
	]);
	second.answer(body(flags));
	await service.requestDesktop(request);
	await attach(service, second); // A re-attach with the same address/version is fresh evidence.
	await service.requestDesktop(request);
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
	second.answer(body(flags));
	await service.requestDesktop(request);
	await attach(service, garbage);
	await service.requestDesktop(request);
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
	assert.deepEqual(records(), []);
	const newLaunch = new BackendServiceManager();
	await attach(newLaunch, server);
	await newLaunch.requestDesktop(request);
	assert.deepEqual(records(), [row("1.2.3")]);
});
