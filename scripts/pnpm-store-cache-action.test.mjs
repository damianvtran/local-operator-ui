import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parse } from "yaml";

const ROOT_URL = new URL("..", import.meta.url);
const PNPM_INSTALL_RE = /\bpnpm\s+install\b/;
const LINE_SPLIT_RE = /\r?\n/;
const PURGE_NODE_CACHE_RE = /--purge-prefix\s+node-cache-/;
const readRepoFile = (relPath) =>
	readFileSync(new URL(relPath, ROOT_URL), "utf8");

const action = parse(
	readRepoFile(".github/actions/pnpm-store-cache/action.yml"),
);
const actionSteps = action.runs.steps;

test("pnpm-store-cache composite action writes only on main and restores read-only elsewhere", () => {
	assert.equal(action.runs.using, "composite");

	const saveSteps = actionSteps.filter((s) => s.uses === "actions/cache@v4");
	const restoreSteps = actionSteps.filter(
		(s) => s.uses === "actions/cache/restore@v4",
	);
	assert.equal(saveSteps.length, 1);
	assert.equal(restoreSteps.length, 1);

	assert.equal(saveSteps[0].if, "github.ref == 'refs/heads/main'");
	assert.equal(restoreSteps[0].if, "github.ref != 'refs/heads/main'");

	const expectedKey =
		"pnpm-store-v1-${{ runner.os }}-${{ runner.arch }}-${{ hashFiles('pnpm-lock.yaml') }}";
	const expectedRestorePrefix =
		"pnpm-store-v1-${{ runner.os }}-${{ runner.arch }}-";
	for (const step of [saveSteps[0], restoreSteps[0]]) {
		assert.equal(step.with.path, "${{ steps.pnpm_store.outputs.dir }}");
		assert.equal(step.with.key, expectedKey);
		assert.equal(
			String(step.with["restore-keys"]).trim(),
			expectedRestorePrefix,
		);
	}
});

test("Locate pnpm store step preserves Windows backslashes, strips CR/whitespace, and fails closed on empty output", () => {
	const locate = actionSteps.find((s) => s.id === "pnpm_store");
	assert.ok(locate, "Locate pnpm store step must exist");
	assert.equal(locate.shell, "bash");

	const dir = mkdtempSync(join(tmpdir(), "pnpm-store-cache-test-"));
	try {
		const outFile = join(dir, "github_output");
		const stubPath = join(dir, "pnpm");
		writeFileSync(outFile, "", "utf8");
		// Stub returning a Windows-style path with backslashes and CRLF.
		writeFileSync(
			stubPath,
			"#!/usr/bin/env bash\nprintf '  C:\\\\Users\\\\runneradmin\\\\AppData\\\\Local\\\\pnpm\\\\store\\\\v10  \\r\\n'\n",
			"utf8",
		);
		chmodSync(stubPath, 0o755);

		const ok = spawnSync("bash", ["-c", locate.run], {
			env: {
				...process.env,
				PATH: `${dir}:${process.env.PATH || ""}`,
				GITHUB_OUTPUT: outFile,
			},
			encoding: "utf8",
		});
		assert.equal(ok.status, 0, ok.stderr);
		assert.equal(
			readFileSync(outFile, "utf8"),
			"dir=C:\\Users\\runneradmin\\AppData\\Local\\pnpm\\store\\v10\n",
		);

		// Empty output must fail closed rather than passing an empty cache path.
		writeFileSync(
			stubPath,
			"#!/usr/bin/env bash\nprintf '   \\r\\n'\n",
			"utf8",
		);
		chmodSync(stubPath, 0o755);
		writeFileSync(outFile, "", "utf8");
		const fail = spawnSync("bash", ["-c", locate.run], {
			env: {
				...process.env,
				PATH: `${dir}:${process.env.PATH || ""}`,
				GITHUB_OUTPUT: outFile,
			},
			encoding: "utf8",
		});
		assert.notEqual(fail.status, 0, "empty pnpm store path must fail closed");
		assert.equal(readFileSync(outFile, "utf8"), "");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("no workflow uses built-in setup-node cache: pnpm and every pnpm-store-cache consumer orders steps safely", () => {
	const wfDir = new URL(".github/workflows/", ROOT_URL);
	const files = readdirSync(wfDir).filter(
		(f) => f.endsWith(".yml") || f.endsWith(".yaml"),
	);
	assert.ok(files.length > 0);

	const consumers = [];
	for (const file of files) {
		const wf = parse(readRepoFile(`.github/workflows/${file}`));
		for (const [jobId, job] of Object.entries(wf.jobs ?? {})) {
			const steps = job.steps ?? [];
			for (const step of steps) {
				if (step.uses?.startsWith("actions/setup-node")) {
					assert.notEqual(
						String(step.with?.cache || "").toLowerCase(),
						"pnpm",
						`${file}:${jobId} must use ./.github/actions/pnpm-store-cache instead of setup-node cache: pnpm`,
					);
				}
			}

			const cacheIdx = steps.findIndex(
				(s) => s.uses === "./.github/actions/pnpm-store-cache",
			);
			if (cacheIdx === -1) continue;
			consumers.push(`${file}:${jobId}`);

			const pnpmSetupIdx = steps.findIndex((s) =>
				s.uses?.startsWith("pnpm/action-setup"),
			);
			assert.ok(
				pnpmSetupIdx !== -1 && pnpmSetupIdx < cacheIdx,
				`${file}:${jobId} must run pnpm/action-setup before ./.github/actions/pnpm-store-cache`,
			);

			const installIdx = steps.findIndex(
				(s) => typeof s.run === "string" && PNPM_INSTALL_RE.test(s.run),
			);
			assert.ok(
				installIdx > cacheIdx,
				`${file}:${jobId} must restore pnpm store cache before pnpm install`,
			);

			const setupCond = steps[pnpmSetupIdx].if ?? null;
			const cacheCond = steps[cacheIdx].if ?? null;
			assert.equal(
				cacheCond,
				setupCond,
				`${file}:${jobId} pnpm-store-cache step condition must match pnpm/action-setup`,
			);

			const checkout = steps.find((s) =>
				s.uses?.startsWith("actions/checkout"),
			);
			if (checkout?.with?.["sparse-checkout"]) {
				const sparsePaths = String(checkout.with["sparse-checkout"])
					.split(LINE_SPLIT_RE)
					.map((line) => line.trim())
					.filter(Boolean);
				assert.ok(
					sparsePaths.includes(".github/actions/pnpm-store-cache"),
					`${file}:${jobId} sparse-checkout must include .github/actions/pnpm-store-cache`,
				);
			}
		}
	}

	assert.ok(
		consumers.length >= 14,
		`expected at least 14 pnpm-store-cache consumer jobs across workflows, found ${consumers.length}: ${consumers.join(", ")}`,
	);
});

test("cache-maintenance.yml purges superseded node-cache- duplicates", () => {
	const wf = parse(readRepoFile(".github/workflows/cache-maintenance.yml"));
	const pruneStep = wf.jobs["prune-caches"].steps.find((s) =>
		s.run?.includes("prune-actions-caches.mjs"),
	);
	assert.ok(pruneStep, "prune-caches step must exist");
	assert.match(
		pruneStep.run,
		PURGE_NODE_CACHE_RE,
		"cache-maintenance.yml must purge superseded node-cache- entries",
	);
});
