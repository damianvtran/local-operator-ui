import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { signedUpdateVerdict } from "./signed-update-verdict.mjs";

const script = fileURLToPath(
	new URL("./signed-update-verdict.mjs", import.meta.url),
);
const context = { trigger: "workflow_dispatch", runId: "12345" };
const unsanitized = /https?:|file:|\.[a-z]{2,}(?=\s|$)|[/\\]|second line/i;
const row = (surface, verdict, actual = "fixture diagnosis") => ({
	surface,
	verdict,
	actual,
});
const pass = row("Incumbent identity", "PASS");
const assembly = row("Delivered candidate ZIP/DMG", "PASS");
const completion = row("Candidate first and second launch", "PASS");

function fixture(t, matrix) {
	const dir = mkdtempSync(
		join(
			process.env.LOCAL_OPERATOR_SCRATCHPAD || tmpdir(),
			"signed-update-verdict-",
		),
	);
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	if (matrix !== undefined)
		writeFileSync(
			join(dir, "matrix.json"),
			typeof matrix === "string" ? matrix : JSON.stringify(matrix),
		);
	return dir;
}

// Use the same CLI and summary channel as Actions, not just the library return.
function verify(
	t,
	matrix,
	{ verdict, codes, reasonCodes = [], detail, exactUpdateResult = "success" },
) {
	const dir = fixture(t, matrix);
	const expected = signedUpdateVerdict(dir, { ...context, exactUpdateResult });
	assert.deepEqual(expected, {
		verdict,
		codes,
		reasonCodes,
		exitCode: verdict === "PASS" ? 0 : 1,
		message: `Signed update proof: ${verdict} (workflow_dispatch, run 12345) — ${detail}`,
	});
	const summary = join(dir, "summary.md");
	const run = spawnSync(process.execPath, [script, dir], {
		encoding: "utf8",
		env: {
			GITHUB_EVENT_NAME: context.trigger,
			GITHUB_RUN_ID: context.runId,
			GITHUB_STEP_SUMMARY: summary,
			EXACT_UPDATE_RESULT: exactUpdateResult,
		},
	});
	assert.ifError(run.error);
	assert.equal(run.status, expected.exitCode);
	assert.equal(run.stderr, "");
	assert.equal(run.stdout, `${expected.message}\n`);
	assert.equal(readFileSync(summary, "utf8"), `### ${expected.message}\n`);
	assert.doesNotMatch(run.stdout, unsanitized);
}

test("a pre-exercise assembly row alone is incomplete even if the job succeeded", (t) => {
	verify(t, [assembly], {
		verdict: "INCOMPLETE",
		codes: ["PASS"],
		reasonCodes: ["NATIVE_COMPLETION_MISSING"],
		detail:
			"NATIVE_COMPLETION_MISSING: matrix lacks the completed native launch checks",
	});
});

test("all rows PASS with native completion and job success produces a green proof", (t) => {
	verify(t, [pass, completion], {
		verdict: "PASS",
		codes: ["PASS"],
		detail: "all 2 matrix rows passed",
	});
});

for (const exactUpdateResult of [
	"failure",
	"cancelled",
	"skipped",
	"",
	"https://example.test/private",
]) {
	test(`native completion cannot pass without job success (${exactUpdateResult || "unset"})`, (t) => {
		verify(t, [pass, completion], {
			verdict: "INCOMPLETE",
			codes: ["PASS"],
			reasonCodes: ["EXACT_UPDATE_NOT_SUCCESSFUL"],
			detail: "EXACT_UPDATE_NOT_SUCCESSFUL: exact-update job did not succeed",
			exactUpdateResult,
		});
	});
}

test("INCUP_UPDATE_CONTROL remains blocked even with native completion", (t) => {
	verify(
		t,
		[
			completion,
			row(
				"Exact signed update",
				"BLOCKED",
				"INCUP_UPDATE_CONTROL: file:///private/scratch\nsecond line",
			),
		],
		{
			verdict: "BLOCKED",
			exactUpdateResult: "failure",
			codes: ["PASS", "BLOCKED"],
			reasonCodes: ["INCUP_UPDATE_CONTROL"],
			detail: "INCUP_UPDATE_CONTROL: Exact signed update",
		},
	);
});

test("published metadata absence from run 45071898265 is a red proof", (t) => {
	verify(
		t,
		[
			row(
				"Exact signed update",
				"BLOCKED",
				"The exact incumbent release has no published macOS metadata",
			),
		],
		{
			verdict: "BLOCKED",
			codes: ["BLOCKED"],
			reasonCodes: ["METADATA_RESOLUTION"],
			detail: "METADATA_RESOLUTION: Exact signed update",
		},
	);
});

test("hosted GUI absence is reported without including raw diagnostics", (t) => {
	verify(
		t,
		[
			row(
				"Exact signed update",
				"BLOCKED",
				"The hosted runner lacks a native GUI launchd session; log at /Users/fixture/probe",
			),
		],
		{
			verdict: "BLOCKED",
			codes: ["BLOCKED"],
			reasonCodes: ["GUI_SESSION_ABSENT"],
			detail: "GUI_SESSION_ABSENT: Exact signed update",
		},
	);
});

test("blocked classification does not consult subsequent lines", (t) => {
	verify(
		t,
		[
			row(
				"Exact signed update",
				"BLOCKED",
				"unknown refusal\nINCUP_UPDATE_CONTROL",
			),
		],
		{
			verdict: "BLOCKED",
			codes: ["BLOCKED"],
			reasonCodes: ["UNCLASSIFIED_BLOCK"],
			detail: "UNCLASSIFIED_BLOCK: Exact signed update",
		},
	);
});

test("FAIL outranks BLOCKED and names only sanitized failed surfaces", (t) => {
	verify(
		t,
		[
			pass,
			row("Exact signed update", "BLOCKED"),
			row(
				"Candidate relaunch https://example.test/u /private/tmp/matrix C:\\Users\\fixture fixture.test\nsecond line",
				"FAIL",
				"unpublished detail at https://example.test/secret",
			),
			row("Candidate signature", "FAIL"),
		],
		{
			verdict: "FAIL",
			codes: ["PASS", "BLOCKED", "FAIL"],
			detail: "failed surfaces: Candidate relaunch, Candidate signature",
		},
	);
});

for (const [reason, matrix] of [
	["absent file", undefined],
	["empty file", ""],
	["malformed JSON", '{"path":"/private/tmp/matrix"'],
	["empty matrix", []],
	["non-array matrix", { rows: [pass] }],
	[
		"unrecognized row among PASS rows",
		[pass, row("Candidate signature", "SKIPPED")],
	],
]) {
	test(`${reason} means no proof artifact`, (t) => {
		verify(t, matrix, {
			verdict: "BLOCKED",
			codes: [],
			reasonCodes: ["NO_PROOF_ARTIFACT"],
			detail:
				"NO_PROOF_ARTIFACT: no proof artifact with a valid, nonempty matrix",
		});
	});
}

test("no downloaded directory and malformed run context produce only typed fallbacks", () => {
	const result = signedUpdateVerdict("", {
		trigger: "https://example.test",
		runId: "/private/tmp/run",
	});
	assert.equal(result.exitCode, 1);
	assert.equal(
		result.message,
		"Signed update proof: BLOCKED (unknown trigger, unknown run) — NO_PROOF_ARTIFACT: no proof artifact with a valid, nonempty matrix",
	);
});

test("signed-update-candidate.yml fails closed when provenance fails even with use_release_assets=true", () => {
	// Defect (PR #2181 round 1, BLOCKER-3): when `provenance` failed, `build`
	// became `skipped`; without `provenance` in `needs` and `needs.provenance
	// .result == 'success'` in `if:`, `use_release_assets == 'true' &&
	// needs.build.result == 'skipped'` evaluated true and ran `exact-update`
	// and `proof-gate` against an unverified candidate SHA.
	const require = createRequire(import.meta.url);
	const builderRequire = createRequire(
		require.resolve("electron-builder/package.json"),
	);
	const { load } = createRequire(builderRequire.resolve("app-builder-lib"))(
		"js-yaml",
	);
	const workflow = load(
		readFileSync(
			new URL(
				"../.github/workflows/signed-update-candidate.yml",
				import.meta.url,
			),
			"utf8",
		),
	);
	const exactUpdate = workflow.jobs["exact-update"];
	const proofGate = workflow.jobs["proof-gate"];
	assert.ok(
		[].concat(exactUpdate.needs).includes("provenance"),
		"exact-update must declare provenance in needs",
	);
	assert.ok(
		[].concat(proofGate.needs).includes("provenance"),
		"proof-gate must declare provenance in needs",
	);

	const evalIf = (
		expr,
		{ provenance, buildArm64, buildX64, useReleaseAssets },
	) => {
		const code = String(expr)
			.replace(/!cancelled\(\)/g, "true")
			.replace(/always\(\)/g, "true")
			.replace(/needs\.([\w-]+)\.result/g, 'needs["$1"].result')
			.replace(
				/needs\.([\w-]+)\.outputs\.([\w-]+)/g,
				'needs["$1"].outputs["$2"]',
			);
		return Boolean(
			Function(
				"github",
				"needs",
				`return (${code})`,
			)(
				{ event_name: "repository_dispatch", ref: "refs/heads/main" },
				{
					derive: { outputs: { use_release_assets: useReleaseAssets } },
					provenance: { result: provenance },
					"build-arm64": { result: buildArm64 },
					"build-x64": { result: buildX64 },
				},
			),
		);
	};

	// Negative controls: any non-success provenance MUST block both jobs even
	// when `use_release_assets == 'true'` causes both build jobs to be `skipped`.
	for (const provenance of ["failure", "skipped", "cancelled"]) {
		const state = {
			provenance,
			buildArm64: "skipped",
			buildX64: "skipped",
			useReleaseAssets: "true",
		};
		assert.equal(
			evalIf(exactUpdate.if, state),
			false,
			`exact-update must not run when provenance=${provenance}`,
		);
		assert.equal(
			evalIf(proofGate.if, state),
			false,
			`proof-gate must not run when provenance=${provenance}`,
		);
	}

	// Positive controls: release-asset reuse and manual built candidate paths.
	for (const state of [
		{
			provenance: "success",
			buildArm64: "skipped",
			buildX64: "skipped",
			useReleaseAssets: "true",
		},
		{
			provenance: "success",
			buildArm64: "success",
			buildX64: "success",
			useReleaseAssets: "false",
		},
	]) {
		assert.equal(evalIf(exactUpdate.if, state), true, JSON.stringify(state));
		assert.equal(evalIf(proofGate.if, state), true, JSON.stringify(state));
	}

	// Any failed manual build leg must block both jobs.
	for (const failedBuild of [
		{
			provenance: "success",
			buildArm64: "failure",
			buildX64: "success",
			useReleaseAssets: "false",
		},
		{
			provenance: "success",
			buildArm64: "success",
			buildX64: "failure",
			useReleaseAssets: "false",
		},
	]) {
		assert.equal(evalIf(exactUpdate.if, failedBuild), false);
		assert.equal(evalIf(proofGate.if, failedBuild), false);
	}

	// Candidate code must NEVER write caches into `refs/heads/main`'s scope:
	// every cache action in signed-update-candidate.yml must be read-only.
	for (const [jobId, job] of Object.entries(workflow.jobs)) {
		for (const s of job.steps ?? []) {
			assert.notEqual(
				s.uses,
				"actions/cache@v4",
				`${jobId} step '${s.name}' must never write caches from candidate code`,
			);
			assert.notEqual(
				s.uses,
				"./.github/actions/electron-runtime",
				`${jobId} must use actions/cache/restore@v4 instead of electron-runtime composite (which writes on main)`,
			);
			if (s.uses?.startsWith("actions/setup-node")) {
				assert.equal(
					s.with?.cache,
					undefined,
					`${jobId} setup-node must not use built-in cache: pnpm`,
				);
			}
		}
	}
});
