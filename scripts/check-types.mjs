#!/usr/bin/env node
/**
 * Run main (`tsconfig.node.json`) and renderer (`tsconfig.app.json`) TypeScript
 * typechecks concurrently with strict exit-code propagation.
 *
 * The two tsconfigs write separate incremental build-info files
 * (`.cache/typecheck/node.tsbuildinfo` and `.cache/typecheck/app.tsbuildinfo`),
 * so running them in parallel has zero cache contention and cuts wall-clock
 * typecheck latency to max(main, renderer) instead of main + renderer.
 */
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const TSC_BIN = join(
	dirname(require.resolve("typescript/package.json")),
	"bin",
	"tsc",
);

const PROJECTS = [
	{ name: "main", tsconfig: "tsconfig.node.json" },
	{ name: "renderer", tsconfig: "tsconfig.app.json" },
];

function runTsc(project) {
	return new Promise((resolveExit) => {
		const child = spawn(
			process.execPath,
			[TSC_BIN, "--noEmit", "-p", project.tsconfig],
			{ cwd: ROOT, stdio: "inherit" },
		);
		child.on("error", (err) => {
			console.error(
				`check-types (${project.name}) spawn failed: ${err.message}`,
			);
			resolveExit({ name: project.name, code: 1 });
		});
		child.on("close", (code, signal) => {
			if (signal) {
				console.error(`check-types (${project.name}) killed by ${signal}`);
				resolveExit({ name: project.name, code: 1 });
				return;
			}
			resolveExit({ name: project.name, code: code ?? 1 });
		});
	});
}

const results = await Promise.all(PROJECTS.map(runTsc));
const failed = results.filter((r) => r.code !== 0);
if (failed.length > 0) {
	process.exitCode = failed[0].code || 1;
}
