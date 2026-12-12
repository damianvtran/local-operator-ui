import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

/*
 * Verifies the exact `asks_regression` shell block from
 * `.github/workflows/full-suite.yml` against real git repositories.
 *
 * WHY THIS SUITE EXECUTES THE VERBATIM WORKFLOW `run:` BLOCK:
 * Duplicating shell logic in a test lets the workflow drift silently. Extracting
 * `jobs['native-proofs'].steps[id=asks_regression].run` directly via js-yaml and
 * running it under `bash -e` against real `file://` shallow clones proves the
 * exact command sequence GitHub Actions executes.
 */

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FULL_SUITE_PATH = join(REPO_ROOT, ".github/workflows/full-suite.yml");
const ERROR_ANNOTATION_RE = /::error::/;
const require = createRequire(import.meta.url);
const builderRequire = createRequire(
	require.resolve("electron-builder/package.json"),
);
const appRequire = createRequire(builderRequire.resolve("app-builder-lib"));
const { load } = appRequire("js-yaml");

const GIT_ENV = {
	GIT_AUTHOR_NAME: "asks control ci test",
	GIT_AUTHOR_EMAIL: "asks-control-ci@test.invalid",
	GIT_COMMITTER_NAME: "asks control ci test",
	GIT_COMMITTER_EMAIL: "asks-control-ci@test.invalid",
	// Keep host/user gitconfig, GPG signing, and macOS Keychain helpers out of
	// local test repositories.
	GIT_CONFIG_SYSTEM: "/dev/null",
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_TERMINAL_PROMPT: "0",
	GIT_ASKPASS: "/bin/false",
};

function loadAsksRegressionRunBlock() {
	const workflow = load(readFileSync(FULL_SUITE_PATH, "utf8"));
	const steps = workflow?.jobs?.["native-proofs"]?.steps;
	assert.ok(
		Array.isArray(steps),
		"full-suite.yml must define jobs['native-proofs'].steps",
	);
	const step = steps.find((entry) => entry?.id === "asks_regression");
	assert.ok(
		step && typeof step.run === "string" && step.run.trim().length > 0,
		"full-suite.yml native-proofs must define step id: asks_regression with a non-empty run block",
	);
	return step.run;
}

function git(cwd, ...args) {
	return execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		env: { ...process.env, ...GIT_ENV },
	}).trim();
}

function commitFile(cwd, name, content, message = name) {
	writeFileSync(join(cwd, name), content);
	git(cwd, "add", name);
	git(cwd, "commit", "-q", "-m", message);
	return git(cwd, "rev-parse", "HEAD");
}

function initOrigin(root) {
	const origin = join(root, "origin");
	mkdirSync(origin, { recursive: true });
	git(origin, "init", "-q", "-b", "main");
	// Match GitHub's upload-pack capability for `git fetch --depth=2 origin <sha>`.
	git(origin, "config", "uploadpack.allowReachableSHA1InWant", "true");
	return origin;
}

/**
 * Create a genuine depth-1 shallow checkout over `file://` (local bare paths
 * ignore `--depth`, so `file://` is required to reproduce GitHub Actions'
 * `actions/checkout@v4` shallow behavior).
 */
function shallowCheckout(root, name, origin, refOrSha, branchName = null) {
	const work = join(root, name);
	mkdirSync(work, { recursive: true });
	git(work, "init", "-q", "-b", "main");
	git(work, "remote", "add", "origin", `file://${origin}`);
	git(work, "fetch", "-q", "--no-tags", "--depth=1", "origin", refOrSha);
	if (branchName) {
		git(work, "checkout", "-q", "-B", branchName, "FETCH_HEAD");
	} else {
		git(work, "checkout", "-q", "--detach", "FETCH_HEAD");
	}
	assert.equal(
		git(work, "rev-parse", "--is-shallow-repository"),
		"true",
		`${name}: test fixture must start as a genuine depth-1 shallow clone`,
	);
	return work;
}

/**
 * Execute the verbatim workflow `run:` block under `bash -e` with a stub `node`
 * binary on PATH that records `ASKS_CONTROL_OVERRIDE` and CLI args without
 * booting Electron.
 */
function runAsksStep(root, cwd, { eventName, extraEnv = {} }) {
	const runBlock = loadAsksRegressionRunBlock();
	const stubDir = join(root, "stub-bin");
	mkdirSync(stubDir, { recursive: true });
	const nodeStub = join(stubDir, "node");
	writeFileSync(
		nodeStub,
		[
			"#!/bin/sh",
			"set -eu",
			'printf \'ASKS_CONTROL_OVERRIDE=%s\\n\' "${ASKS_CONTROL_OVERRIDE-}" > "$ASKS_STUB_CAPTURE_FILE"',
			'printf \'ARGS=%s\\n\' "$*" >> "$ASKS_STUB_CAPTURE_FILE"',
			"",
		].join("\n"),
	);
	chmodSync(nodeStub, 0o755);

	const captureFile = join(
		root,
		`capture-${Math.random().toString(36).slice(2)}.txt`,
	);

	const env = {
		...process.env,
		...GIT_ENV,
		PATH: `${stubDir}:${process.env.PATH ?? ""}`,
		ASKS_STUB_CAPTURE_FILE: captureFile,
	};
	// Never inherit the outer runner's GitHub event or override env.
	Reflect.deleteProperty(env, "GITHUB_EVENT_NAME");
	Reflect.deleteProperty(env, "ASKS_CONTROL_OVERRIDE");
	Reflect.deleteProperty(env, "CONTROL");
	if (eventName !== undefined) {
		env.GITHUB_EVENT_NAME = eventName;
	}
	Object.assign(env, extraEnv);

	const result = spawnSync("bash", ["-e", "-c", runBlock], {
		cwd,
		encoding: "utf8",
		env,
	});

	let captured = null;
	if (existsSync(captureFile)) {
		const lines = readFileSync(captureFile, "utf8").trim().split("\n");
		captured = Object.fromEntries(
			lines.map((line) => {
				const idx = line.indexOf("=");
				return [line.slice(0, idx), line.slice(idx + 1)];
			}),
		);
	}

	return {
		status: result.status,
		signal: result.signal,
		stdout: result.stdout ?? "",
		stderr: result.stderr ?? "",
		captured,
	};
}

function withScratchRoot(fn) {
	const base = process.env.LOCAL_OPERATOR_SCRATCHPAD || tmpdir();
	mkdirSync(base, { recursive: true });
	const root = mkdtempSync(join(base, "asks-control-ci-"));
	try {
		return fn(root);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

test("workflow_dispatch on a 2-parent git merge origin/main tip selects main merge-base M, not HEAD^1 or newer M2", () => {
	withScratchRoot((root) => {
		const origin = initOrigin(root);
		const a = commitFile(origin, "base.txt", "base", "base");
		const m = commitFile(origin, "main1.txt", "main1", "main M");

		// PR branch forked before M, made a pre-fix feature commit, then merged M
		// (`git merge origin/main`): ^1 = pre-fix feature commit, ^2 = M.
		git(origin, "checkout", "-q", "-b", "feat", a);
		const oldFeature = commitFile(
			origin,
			"feat.txt",
			"old feature",
			"old feature commit",
		);
		git(origin, "merge", "-q", "--no-ff", m, "-m", "Merge origin/main");
		const mergeTip = git(origin, "rev-parse", "HEAD");
		assert.equal(git(origin, "rev-parse", `${mergeTip}^1`), oldFeature);
		assert.equal(git(origin, "rev-parse", `${mergeTip}^2`), m);

		// Advance origin/main one commit past M to prove merge-base picks M, not M2.
		git(origin, "checkout", "-q", "main");
		const m2 = commitFile(origin, "main2.txt", "main2", "main M2");

		const work = shallowCheckout(
			root,
			"work",
			origin,
			"refs/heads/feat",
			"feat",
		);
		const res = runAsksStep(root, work, { eventName: "workflow_dispatch" });

		assert.equal(
			res.status,
			0,
			`step failed (status=${res.status}):\nstdout=${res.stdout}\nstderr=${res.stderr}`,
		);
		assert.ok(res.captured, "stub node must be invoked");
		assert.equal(res.captured.ARGS, "scripts/asks-app-regression.mjs");
		assert.notEqual(
			res.captured.ASKS_CONTROL_OVERRIDE,
			oldFeature,
			"workflow_dispatch must not pick HEAD^1 (old pre-merge feature commit)",
		);
		assert.notEqual(
			res.captured.ASKS_CONTROL_OVERRIDE,
			m2,
			"workflow_dispatch must pick merge-base M rather than newer origin/main tip M2",
		);
		assert.equal(res.captured.ASKS_CONTROL_OVERRIDE, m);
		assert.ok(
			res.stdout.includes(
				`asks regression control (merge base of this run): ${m}`,
			),
			`stdout must log selected control SHA ${m}`,
		);
		assert.equal(
			git(work, "rev-parse", "--is-shallow-repository"),
			"true",
			"2-parent merge tip with M at HEAD^2 should resolve on the --depth=2 fast path without unshallowing",
		);
	});
});

test("workflow_dispatch on a 2-parent main-first merge tip (^1=M, ^2=feature) selects M", () => {
	withScratchRoot((root) => {
		const origin = initOrigin(root);
		const a = commitFile(origin, "base.txt", "base", "base");
		const m = commitFile(origin, "main1.txt", "main1", "main M");

		git(origin, "checkout", "-q", "-b", "feat-src", a);
		const oldFeature = commitFile(origin, "feat.txt", "feat", "feature commit");

		// Main-first merge commit on branch `candidate`: ^1 = M, ^2 = oldFeature.
		git(origin, "checkout", "-q", "-b", "candidate", m);
		git(origin, "merge", "-q", "--no-ff", oldFeature, "-m", "Merge feat");
		const mergeTip = git(origin, "rev-parse", "HEAD");
		assert.equal(git(origin, "rev-parse", `${mergeTip}^1`), m);
		assert.equal(git(origin, "rev-parse", `${mergeTip}^2`), oldFeature);

		// Move origin/main ahead to M2.
		git(origin, "checkout", "-q", "main");
		const m2 = commitFile(origin, "main2.txt", "main2", "main M2");

		const work = shallowCheckout(
			root,
			"work",
			origin,
			"refs/heads/candidate",
			"candidate",
		);
		const res = runAsksStep(root, work, { eventName: "workflow_dispatch" });

		assert.equal(
			res.status,
			0,
			`step failed (status=${res.status}):\nstdout=${res.stdout}\nstderr=${res.stderr}`,
		);
		assert.ok(res.captured, "stub node must be invoked");
		assert.equal(res.captured.ASKS_CONTROL_OVERRIDE, m);
		assert.notEqual(res.captured.ASKS_CONTROL_OVERRIDE, m2);
	});
});

test("workflow_dispatch on a linear branch 3 commits ahead of M unshallows to find exact merge-base M", () => {
	withScratchRoot((root) => {
		const origin = initOrigin(root);
		commitFile(origin, "base.txt", "base", "base");
		const m = commitFile(origin, "main1.txt", "main1", "main M");

		git(origin, "checkout", "-q", "-b", "linear", m);
		commitFile(origin, "f1.txt", "1", "feat 1");
		const f2 = commitFile(origin, "f2.txt", "2", "feat 2");
		commitFile(origin, "f3.txt", "3", "feat 3");

		// Advance origin/main to M2 while the feature branch is 3 commits ahead of M.
		git(origin, "checkout", "-q", "main");
		const m2 = commitFile(origin, "main2.txt", "main2", "main M2");

		const work = shallowCheckout(
			root,
			"work",
			origin,
			"refs/heads/linear",
			"linear",
		);
		const res = runAsksStep(root, work, { eventName: "workflow_dispatch" });

		assert.equal(
			res.status,
			0,
			`step failed (status=${res.status}):\nstdout=${res.stdout}\nstderr=${res.stderr}`,
		);
		assert.ok(res.captured, "stub node must be invoked");
		assert.notEqual(
			res.captured.ASKS_CONTROL_OVERRIDE,
			m2,
			"shallow clone >1 commit ahead of M must unshallow to M rather than falling back to M2",
		);
		assert.notEqual(
			res.captured.ASKS_CONTROL_OVERRIDE,
			f2,
			"must never select HEAD^1 on a linear branch",
		);
		assert.equal(res.captured.ASKS_CONTROL_OVERRIDE, m);
		assert.equal(
			git(work, "rev-parse", "--is-shallow-repository"),
			"false",
			"linear branch >1 commit ahead of M must unshallow to reach exact merge-base",
		);
	});
});

test("pull_request event on GitHub synthetic merge ref (^1=M, ^2=pr-head) selects HEAD^1", () => {
	withScratchRoot((root) => {
		const origin = initOrigin(root);
		commitFile(origin, "base.txt", "base", "base");
		const m = commitFile(origin, "main1.txt", "main1", "main M");

		git(origin, "checkout", "-q", "-b", "pr-head", m);
		const prHead = commitFile(origin, "pr.txt", "pr", "pr change");

		// Simulate GitHub's synthetic refs/pull/42/merge (^1 = M, ^2 = prHead).
		git(origin, "checkout", "-q", "--detach", m);
		git(
			origin,
			"merge",
			"-q",
			"--no-ff",
			prHead,
			"-m",
			"Merge pr-head into main",
		);
		const synthMerge = git(origin, "rev-parse", "HEAD");
		git(origin, "update-ref", "refs/pull/42/merge", synthMerge);

		// Move origin/main ahead to M2 so we prove pull_request uses HEAD^1 (M)
		// rather than fetching main's newer tip M2.
		git(origin, "checkout", "-q", "main");
		const m2 = commitFile(origin, "main2.txt", "main2", "main M2");

		const work = shallowCheckout(root, "work", origin, "refs/pull/42/merge");
		const res = runAsksStep(root, work, { eventName: "pull_request" });

		assert.equal(
			res.status,
			0,
			`step failed (status=${res.status}):\nstdout=${res.stdout}\nstderr=${res.stderr}`,
		);
		assert.ok(res.captured, "stub node must be invoked");
		assert.equal(res.captured.ARGS, "scripts/asks-app-regression.mjs");
		assert.equal(res.captured.ASKS_CONTROL_OVERRIDE, m);
		assert.notEqual(res.captured.ASKS_CONTROL_OVERRIDE, m2);
		// Verify pull_request took HEAD^1 directly rather than falling through to
		// fetch refs/asks-control/main.
		const refProbe = spawnSync(
			"git",
			["rev-parse", "--verify", "--quiet", "refs/asks-control/main"],
			{ cwd: work, encoding: "utf8", env: { ...process.env, ...GIT_ENV } },
		);
		assert.notEqual(
			refProbe.status,
			0,
			"pull_request with HEAD^2 present must take HEAD^1 without fetching refs/asks-control/main",
		);
	});
});

test("schedule and workflow_dispatch on refs/heads/main select HEAD for both 1-parent squash and 2-parent merge tips", () => {
	for (const tipShape of ["squash", "merge"]) {
		for (const eventName of ["schedule", "workflow_dispatch"]) {
			withScratchRoot((root) => {
				const origin = initOrigin(root);
				const prevMain = commitFile(origin, "base.txt", "base", "prior main");

				let mainTip;
				if (tipShape === "squash") {
					mainTip = commitFile(origin, "sq.txt", "squash", "feat: squash (#1)");
				} else {
					git(origin, "checkout", "-q", "-b", "pr-branch", prevMain);
					const prCommit = commitFile(origin, "pr.txt", "pr", "pr commit");
					git(origin, "checkout", "-q", "main");
					git(
						origin,
						"merge",
						"-q",
						"--no-ff",
						prCommit,
						"-m",
						"Merge pull request #2336 from org/pr-branch",
					);
					mainTip = git(origin, "rev-parse", "HEAD");
					assert.equal(git(origin, "rev-parse", `${mainTip}^1`), prevMain);
				}

				const work = shallowCheckout(
					root,
					"work",
					origin,
					"refs/heads/main",
					"main",
				);
				const res = runAsksStep(root, work, { eventName });

				assert.equal(
					res.status,
					0,
					`${eventName}/${tipShape} failed (status=${res.status}):\nstdout=${res.stdout}\nstderr=${res.stderr}`,
				);
				assert.ok(res.captured, `${eventName}/${tipShape}: stub node invoked`);
				assert.notEqual(
					res.captured.ASKS_CONTROL_OVERRIDE,
					prevMain,
					`${eventName}/${tipShape}: must select tested main tip HEAD, not prior HEAD^1`,
				);
				assert.equal(
					res.captured.ASKS_CONTROL_OVERRIDE,
					mainTip,
					`${eventName}/${tipShape}: control must equal HEAD on main`,
				);
			});
		}
	}
});

test("fail-closed: unreachable origin exits non-zero with ::error:: and never invokes node", () => {
	// Case A: workflow_dispatch on a local 2-parent merge commit with no
	// reachable origin (must NOT fall back to HEAD^1!).
	withScratchRoot((root) => {
		const work = join(root, "work-merge");
		mkdirSync(work, { recursive: true });
		git(work, "init", "-q", "-b", "main");
		const a = commitFile(work, "a.txt", "a", "a");
		git(work, "checkout", "-q", "-b", "feat", a);
		commitFile(work, "f.txt", "f", "f");
		git(work, "checkout", "-q", "main");
		const m = commitFile(work, "m.txt", "m", "m");
		git(work, "checkout", "-q", "feat");
		git(work, "merge", "-q", "--no-ff", m, "-m", "Merge main");
		git(
			work,
			"remote",
			"add",
			"origin",
			`file://${join(root, "does-not-exist")}`,
		);

		const res = runAsksStep(root, work, {
			eventName: "workflow_dispatch",
			// Also confirm an ambient CONTROL env var cannot bypass derivation.
			extraEnv: { CONTROL: "0000000000000000000000000000000000000000" },
		});
		assert.notEqual(
			res.status,
			0,
			"workflow_dispatch with unreachable origin must fail closed",
		);
		assert.match(res.stdout, ERROR_ANNOTATION_RE);
		assert.equal(
			res.captured,
			null,
			"stub node must never be invoked when control derivation fails",
		);
	});

	// Case B: pull_request on a 1-parent commit (no HEAD^2) with broken origin.
	withScratchRoot((root) => {
		const work = join(root, "work-pr-linear");
		mkdirSync(work, { recursive: true });
		git(work, "init", "-q", "-b", "main");
		commitFile(work, "a.txt", "a", "a");
		commitFile(work, "b.txt", "b", "b");
		git(
			work,
			"remote",
			"add",
			"origin",
			`file://${join(root, "does-not-exist")}`,
		);

		const res = runAsksStep(root, work, { eventName: "pull_request" });
		assert.notEqual(
			res.status,
			0,
			"pull_request with no HEAD^2 and unreachable origin must fail closed",
		);
		assert.match(res.stdout, ERROR_ANNOTATION_RE);
		assert.equal(
			res.captured,
			null,
			"stub node must never be invoked when control derivation fails",
		);
	});
});
