import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import vm from "node:vm";
import { parse } from "yaml";

const LINE_ENDING_RE = /\r?\n/g;

const read = (path) =>
	readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const action = parse(read(".github/actions/electron-runtime/action.yml"));
const steps = action.runs.steps;
const assertion = steps.find((step) => step.if === "inputs.phase == 'assert'");
const source = assertion.run
	.replace(/^node <<'NODE'\n/, "")
	.replace(/\nNODE\n?$/, "");

// Exercise the exact embedded watchdog without downloading Electron or waiting
// three minutes. A controlled clock also checks the orphan/grandchild case.
function watchdog() {
	const child = Object.assign(new EventEmitter(), { pid: 12345 });
	const timers = [];
	const errors = [];
	const kills = [];
	const exits = [];
	const process = {
		execPath: "/synthetic/node",
		kill: (...args) => kills.push(args),
		exit: (code) => exits.push(code),
	};
	vm.runInNewContext(source, {
		require: () => ({
			spawn: (exe, args, options) => {
				assert.equal(exe, process.execPath);
				assert.equal(args[0], "bin/ensure-electron.js");
				assert.equal(options.detached, true);
				return child;
			},
		}),
		process,
		console: { error: (message) => errors.push(message) },
		setTimeout: (callback, delay) => {
			const timer = { callback, delay, cleared: false };
			timers.push(timer);
			return timer;
		},
		clearTimeout: (timer) => {
			timer.cleared = true;
		},
	});
	return { child, timers, errors, kills, exits, process };
}

test("every pinned consumer job restores before install and asserts before building", () => {
	const consumers = [];
	for (const path of [
		".github/workflows/ci.yml",
		".github/workflows/full-suite.yml",
		".github/workflows/publish.yml",
		".github/workflows/cache-maintenance.yml",
	]) {
		const workflow = parse(read(path));
		for (const [id, job] of Object.entries(workflow.jobs)) {
			const steps = job.steps ?? [];
			const prepare = steps.findIndex(
				(step) =>
					step.uses === "./.github/actions/electron-runtime" &&
					step.with.phase === "prepare",
			);
			if (prepare < 0) continue;
			assert.equal(steps[prepare + 1].run, "pnpm install --frozen-lockfile");
			assert.equal(
				steps[prepare + 2].uses,
				"./.github/actions/electron-runtime",
			);
			assert.equal(steps[prepare + 2].with.phase, "assert");
			if (path === ".github/workflows/publish.yml") {
				assert.equal(
					String(steps[prepare].with["read-only"]),
					"true",
					`publish.yml:${id} must pass read-only: 'true' so workflow_dispatch from main never writes a partial Electron cache`,
				);
			}
			consumers.push(`${path.split("/").pop()}:${id}`);
		}
	}
	// Each consumer must restore the cached Electron download archive before
	// `pnpm install` and run the bounded, fail-closed runtime assertion before
	// building or testing. Desktop test jobs (`full-suite.yml:affected-tests`
	// and `full-suite.yml:test`) restore the cached binary (~4s hit) for tests
	// that invoke `installedElectronBinary()`; macOS `npx` smoke lives in
	// `full-suite.yml:native-proofs`; release builders in `publish.yml` reuse
	// the same cache action. Pinning the jobs by name makes a new or lost
	// consumer fail here naming the job. Update this list deliberately.
	assert.deepEqual(consumers, [
		"ci.yml:bytecode-build",
		"ci.yml:bytecode-build-macos",
		"ci.yml:music-acceptance",
		"full-suite.yml:affected-tests",
		"full-suite.yml:test",
		"full-suite.yml:native-proofs",
		"publish.yml:build-macos-arm64",
		"publish.yml:build-macos-x64",
		"publish.yml:build-windows",
		"publish.yml:build-linux",
		"cache-maintenance.yml:warm-macos",
		"cache-maintenance.yml:warm-windows",
		"cache-maintenance.yml:warm-linux",
	]);
});

test("cache identity is exact, non-main refs restore read-only, and the resolver reads the actual lockfile", () => {
	const mainCache = steps.find((step) => step.uses === "actions/cache@v4");
	const roCache = steps.find(
		(step) => step.uses === "actions/cache/restore@v4",
	);
	assert.ok(mainCache, "main branch must save the shared Electron cache");
	assert.ok(
		roCache,
		"non-main refs (PRs and release tags) must restore read-only to avoid duplicate copies",
	);
	assert.equal(
		action.inputs["read-only"]?.default,
		"false",
		"read-only input must default to 'false' so main warm/CI jobs keep saving",
	);
	assert.equal(
		mainCache.if,
		"inputs.phase == 'prepare' && github.ref == 'refs/heads/main' && inputs.read-only != 'true'",
	);
	assert.equal(
		roCache.if,
		"inputs.phase == 'prepare' && (github.ref != 'refs/heads/main' || inputs.read-only == 'true')",
	);
	for (const cache of [mainCache, roCache]) {
		assert.equal(
			cache.with.key,
			"electron-runtime-${{ runner.os }}-${{ runner.arch }}-${{ steps.electron_runtime.outputs.version }}${{ inputs.key-suffix }}",
		);
		assert.equal(
			cache.with.path,
			"${{ runner.temp }}/electron-runtime-downloads",
		);
		assert.equal(cache.with["restore-keys"], undefined);
	}
	const resolver = steps.find((step) => step.id === "electron_runtime");
	const command = `${resolver.run.slice(0, resolver.run.indexOf('echo "version='))}printf "%s" "$version"`;
	const result = spawnSync("bash", ["-c", command], { encoding: "utf8" });
	assert.equal(result.status, 0, result.stderr);
	const lock = parse(read("pnpm-lock.yaml"));
	assert.equal(
		result.stdout,
		String(lock.importers["."].optionalDependencies.electron.version),
	);
});

test("resolver reads Electron version from a CRLF pnpm-lock.yaml without trailing CR", () => {
	const resolver = steps.find((step) => step.id === "electron_runtime");
	const command = `${resolver.run.slice(0, resolver.run.indexOf('echo "version='))}printf "%s" "$version"`;
	const rawLock = read("pnpm-lock.yaml");
	const crlfLock = rawLock.replace(LINE_ENDING_RE, "\r\n");
	assert.ok(crlfLock.includes("\r\n"), "fixture lockfile must use CRLF");
	const dir = mkdtempSync(join(tmpdir(), "electron-runtime-crlf-"));
	try {
		writeFileSync(join(dir, "pnpm-lock.yaml"), crlfLock, "utf8");
		const result = spawnSync("bash", ["-c", command], {
			cwd: dir,
			encoding: "utf8",
		});
		assert.equal(result.status, 0, result.stderr);
		const lock = parse(rawLock);
		const expected = String(
			lock.importers["."].optionalDependencies.electron.version,
		);
		assert.equal(result.stdout, expected);
		assert.equal(result.stdout.includes("\r"), false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("healthy runtime clears the clock without failing", () => {
	const run = watchdog();
	run.child.emit("exit", 0, null);
	assert.equal(run.timers[0].cleared, true);
	assert.equal(run.errors.length, 0);
	assert.equal(run.process.exitCode, undefined);
});

test("fetch failure and spawn errors fail closed with the runtime and bound named", () => {
	for (const event of ["exit", "error"]) {
		const run = watchdog();
		if (event === "exit") run.child.emit(event, 7, null);
		else run.child.emit(event, new Error("fixture spawn failure"));
		assert.equal(run.process.exitCode, event === "exit" ? 7 : 1);
		assert.match(run.errors[0], /Electron runtime.*180s/);
		assert.equal(run.timers[0].cleared, true);
	}
});

test("180-second timeout names the fetch and reaps descendants even after parent exits", () => {
	const run = watchdog();
	assert.equal(run.timers[0].delay, 180000);
	run.timers[0].callback();
	assert.match(run.errors[0], /Electron runtime fetch timed out after 180s/);
	assert.deepEqual(run.kills[0], [-12345, "SIGTERM"]);
	run.child.emit("exit", null, "SIGTERM");
	assert.equal(run.timers[1].delay, 10000);
	assert.equal(run.timers[1].cleared, false);
	run.timers[1].callback();
	assert.deepEqual(run.kills[1], [-12345, "SIGKILL"]);
	assert.deepEqual(run.exits, [124]);
});
