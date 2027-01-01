import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import {
	DISABLE_ENV,
	MIN_UNREF_DELAY_MS,
	isTanStackBackgroundInterval,
	isTanStackBackgroundTimeout,
} from "./test-query-timer-unref-preload.mjs";

const REPO_ROOT = process.cwd();
const PRELOAD_URL = pathToFileURL(
	join(REPO_ROOT, "scripts", "test-query-timer-unref-preload.mjs"),
).href;
const RUNNER = join(REPO_ROOT, "scripts", "run-desktop-tests.mjs");
const GC_UNREFD_PATTERN = /GC_HAS_REF=false/;
const GC_REFD_PATTERN = /GC_HAS_REF=true/;

function cleanEnv(extra = {}) {
	return {
		...Object.fromEntries(
			Object.entries(process.env).filter(([k]) => k !== "NODE_TEST_CONTEXT"),
		),
		...extra,
	};
}

test("predicates match TanStack Query background timers and ignore unrelated callbacks", () => {
	assert.equal(
		isTanStackBackgroundTimeout(() => {
			// Matches Removable.scheduleGc shape.
			return globalThis.optionalRemove?.();
		}),
		true,
	);
	assert.equal(
		isTanStackBackgroundTimeout(() => {
			if (!globalThis.isStale) {
				globalThis.updateResult?.();
			}
		}),
		true,
	);
	assert.equal(
		isTanStackBackgroundInterval(() => {
			if (globalThis.refetchIntervalInBackground) {
				globalThis.execute?.();
			}
		}),
		true,
	);
	assert.equal(
		isTanStackBackgroundTimeout(() => {}),
		false,
	);
	assert.equal(
		isTanStackBackgroundInterval(() => {}),
		false,
	);
	assert.equal(isTanStackBackgroundTimeout("not-a-function"), false);
	assert.equal(isTanStackBackgroundInterval(null), false);
});

test("uncleaned external QueryClient exits promptly under run-desktop-tests instead of hanging 300s", () => {
	const scratch = mkdtempSync(join(tmpdir(), "lo-query-unref-ext-"));
	try {
		const fixture = join(scratch, "uncleaned-query.test.mjs");
		writeFileSync(
			fixture,
			`
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";

// Simulate JSDOM so TanStack Query sets isServer = false and arms 300s gcTime.
globalThis.window = globalThis;

const req = createRequire(${JSON.stringify(join(REPO_ROOT, "package.json"))});
const { QueryClient, QueryObserver } = req("@tanstack/react-query");

test("seeds query, stale timer, and refetchInterval without clearing", async () => {
	const client = new QueryClient({
		defaultOptions: {
			queries: {
				retry: false,
				staleTime: 60_000,
				refetchInterval: 30_000,
			},
		},
	});
	// Arms default 300_000 ms scheduleGc + 60_001 ms staleTimeout + 30_000 ms refetchInterval.
	const observer = new QueryObserver(client, {
		queryKey: ["unref-ext-probe"],
		queryFn: async () => "ok",
		staleTime: 60_000,
		refetchInterval: 30_000,
	});
	const unsub = observer.subscribe(() => {});
	const data = await client.fetchQuery({
		queryKey: ["unref-ext-probe"],
		queryFn: async () => "ok",
		staleTime: 60_000,
	});
	assert.equal(data, "ok");
	// Deliberately leave both observer and client uncleaned.
	void unsub;
});
`,
		);

		const start = Date.now();
		const run = spawnSync(
			process.execPath,
			[RUNNER, "--test-concurrency=1", fixture],
			{
				cwd: REPO_ROOT,
				encoding: "utf8",
				env: cleanEnv({
					LO_DISABLE_I18N_PRELOAD: "1",
					LOCAL_OPERATOR_UI_TEST_MEMORY_BUDGET_MB: "off",
					LOCAL_OPERATOR_UI_LANE_BOUND_MS: "off",
				}),
				timeout: 15_000,
			},
		);
		const elapsed = Date.now() - start;
		assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
		assert.ok(
			elapsed < 15_000,
			`expected prompt exit under preload, took ${elapsed}ms`,
		);

		// Contrast: with opt-out env var set, the exact same QueryClient arms a
		// ref'd 300_000 ms timeout that WOULD hold the worker open. Check directly
		// in a fast probe so we do not sleep 300 s in this test.
		const refProbe = `
import assert from "node:assert/strict";
import { createRequire } from "node:module";
globalThis.window = globalThis;
const req = createRequire(${JSON.stringify(join(REPO_ROOT, "package.json"))});
const { QueryClient } = req("@tanstack/react-query");
const orig = globalThis.setTimeout;
let gcHandle = null;
globalThis.setTimeout = function(fn, delay, ...rest) {
	const h = orig.call(this, fn, delay, ...rest);
	if (delay === 300_000 && String(fn).includes("optionalRemove")) gcHandle = h;
	return h;
};
const client = new QueryClient();
client.setQueryData(["probe"], 1);
assert.ok(gcHandle, "expected QueryClient to arm a 300_000 ms GC timer");
const hadRef = gcHandle.hasRef();
client.clear();
console.log("GC_HAS_REF=" + hadRef);
`;
		const enabledProbe = spawnSync(
			process.execPath,
			[`--import=${PRELOAD_URL}`, "--input-type=module", "-e", refProbe],
			{
				cwd: REPO_ROOT,
				encoding: "utf8",
				env: cleanEnv(),
			},
		);
		assert.equal(
			enabledProbe.status,
			0,
			`${enabledProbe.stdout}\n${enabledProbe.stderr}`,
		);
		assert.match(enabledProbe.stdout, GC_UNREFD_PATTERN);

		const disabledProbe = spawnSync(
			process.execPath,
			[`--import=${PRELOAD_URL}`, "--input-type=module", "-e", refProbe],
			{
				cwd: REPO_ROOT,
				encoding: "utf8",
				env: cleanEnv({ [DISABLE_ENV]: "1" }),
			},
		);
		assert.equal(
			disabledProbe.status,
			0,
			`${disabledProbe.stdout}\n${disabledProbe.stderr}`,
		);
		assert.match(disabledProbe.stdout, GC_REFD_PATTERN);
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
});

test("uncleaned esbuild-bundled QueryClient exits promptly under preload", async () => {
	const scratch = mkdtempSync(join(tmpdir(), "lo-query-unref-bundle-"));
	try {
		const bundled = await build({
			stdin: {
				contents: 'export { QueryClient } from "@tanstack/react-query";',
				resolveDir: REPO_ROOT,
			},
			bundle: true,
			format: "esm",
			platform: "browser",
			write: false,
		});
		const bundleFile = join(scratch, "bundled-query.mjs");
		writeFileSync(bundleFile, bundled.outputFiles[0].text);
		const fixture = join(scratch, "bundled-query.test.mjs");
		writeFileSync(
			fixture,
			`
import assert from "node:assert/strict";
import { test } from "node:test";
globalThis.window = globalThis;
const { QueryClient } = await import(${JSON.stringify(pathToFileURL(bundleFile).href)});
test("bundled QueryClient exits without hanging 300s", () => {
	const client = new QueryClient();
	client.setQueryData(["bundled-key"], { ready: true });
	assert.deepEqual(client.getQueryData(["bundled-key"]), { ready: true });
});
`,
		);

		const start = Date.now();
		const run = spawnSync(
			process.execPath,
			[`--import=${PRELOAD_URL}`, "--test", fixture],
			{
				cwd: REPO_ROOT,
				encoding: "utf8",
				env: cleanEnv(),
				timeout: 15_000,
			},
		);
		const elapsed = Date.now() - start;
		assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
		assert.ok(
			elapsed < 15_000,
			`expected bundled QueryClient test to exit promptly, took ${elapsed}ms`,
		);
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
});

test("short timers, non-TanStack long timers, promisify, and mock.timers stay completely unaffected", () => {
	const probe = `
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { promisify } from "node:util";

globalThis.window = globalThis;
const req = createRequire(${JSON.stringify(join(REPO_ROOT, "package.json"))});
const { QueryClient } = req("@tanstack/react-query");

test("normal short setTimeout keeps async test alive and util.promisify works", async () => {
	let fired = false;
	await new Promise((resolve) => {
		setTimeout(() => {
			fired = true;
			resolve();
		}, 25);
	});
	assert.equal(fired, true);
	await promisify(setTimeout)(10);
});

test("non-TanStack long timers remain ref'd (protects watchdog fixtures)", () => {
	const t = setTimeout(() => {}, 60_000);
	const iv = setInterval(() => {}, 60_000);
	try {
		assert.equal(t.hasRef(), true, "non-TanStack setTimeout must stay ref'd");
		assert.equal(iv.hasRef(), true, "non-TanStack setInterval must stay ref'd");
	} finally {
		clearTimeout(t);
		clearInterval(iv);
	}
});

test("short TanStack gcTime (< MIN_UNREF_DELAY_MS) stays ref'd and fires on schedule", async () => {
	const client = new QueryClient({
		defaultOptions: { queries: { gcTime: 30 } },
	});
	await new Promise((resolve) => {
		const unsub = client.getQueryCache().subscribe((event) => {
			if (event.type === "removed") {
				unsub();
				resolve();
			}
		});
		client.setQueryData(["short-gc"], "value");
	});
	assert.equal(client.getQueryData(["short-gc"]), undefined);
});

test("node:test mock.timers enable, tick, setTime, and reset work identically", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_000 });
	let count = 0;
	setTimeout(() => { count += 1; }, 5_000);
	const iv = setInterval(() => { count += 10; }, 1_000);
	assert.equal(Date.now(), 1_000);
	t.mock.timers.tick(5_000);
	clearInterval(iv);
	assert.equal(Date.now(), 6_000);
	assert.equal(count, 51);
	t.mock.timers.reset();
	assert.ok(Date.now() > 1_000_000);

	// After reset, the preload wrapper is restored and still unrefs 300s GC timers.
	const orig = globalThis.setTimeout;
	let gcHandle = null;
	globalThis.setTimeout = function(fn, delay, ...rest) {
		const h = orig.call(this, fn, delay, ...rest);
		if (delay === 300_000 && String(fn).includes("optionalRemove")) gcHandle = h;
		return h;
	};
	try {
		const client = new QueryClient();
		client.setQueryData(["after-mock-reset"], 1);
		assert.ok(gcHandle, "expected GC timer after mock.timers.reset");
		assert.equal(gcHandle.hasRef(), false, "GC timer must still be unref'd after reset");
		client.clear();
	} finally {
		globalThis.setTimeout = orig;
	}
});
`;
	const scratch = mkdtempSync(join(tmpdir(), "lo-query-unref-compat-"));
	try {
		const fixture = join(scratch, "compat.test.mjs");
		writeFileSync(fixture, probe);
		const run = spawnSync(
			process.execPath,
			[`--import=${PRELOAD_URL}`, "--test", fixture],
			{
				cwd: REPO_ROOT,
				encoding: "utf8",
				env: cleanEnv(),
				timeout: 15_000,
			},
		);
		assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
		assert.equal(MIN_UNREF_DELAY_MS, 10_000);
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
});
