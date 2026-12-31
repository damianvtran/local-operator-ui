import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	cpSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	CATEGORIES,
	CHECK_HOST_JOB,
	EVIDENCE_SOURCES,
	FLAGS,
	JOB_COMMANDS,
	JOB_FLAGS,
	KNOWN_LIVE_PREFIXES,
	LOCAL_EXCLUSIONS,
	PARITY_MODEL_SOURCES,
	PARITY_SHAPE_SOURCES,
	PERMISSIVE_DEPS,
	ScopeError,
	UNGATED_JOBS,
	categoryOf,
	classify,
	flagValue,
	flagsFor,
	isNamedLivePath,
	isPermissiveDependency,
	jobMatchesFlags,
	jobPlan,
	runJobs,
} from "./ci-scope.mjs";
import { OVERRIDE_ENV } from "./desktop-test-concurrency.mjs";
import { discoverDesktopTests } from "./desktop-test-inventory.mjs";
import { gateVerdict } from "./merge-gate-verdict.mjs";

/*
 * The contract of the change-scope classifier, in the form CI and
 * `pnpm check-changed` both depend on.
 *
 * WHY THIS FILE EXISTS, AND WHY IT IS THIS LONG. The classifier decides which
 * jobs run. A defect in it does not look like a failure - it looks like a green
 * pull request with fewer checks - so nothing in a passing run would reveal it.
 * The backend repository shipped the first version of this design with its
 * repository root derived from the module's own path, and because the `changes`
 * job runs a COPY of the module from `$RUNNER_TEMP` the root resolved outside
 * the checkout, every git call failed, the fail-open branch answered "run
 * everything", and the gate never engaged on any pull request - while its own
 * run passed 17 of 17 assertions. Every assertion below therefore names the
 * DEFECT it catches and the MUTATION that must make it fail, and the ones that
 * cannot be seen in the module's values are driven against real repositories
 * and a real copy of the module instead.
 *
 * This suite rides in TWO places - the `check-types` job's release-contract step
 * and `package.json`'s `test:desktop` list - so it cannot silently stop running
 * the way the suites it guards once did.
 *
 * The workflow is read with js-yaml through the builder that already depends on
 * it, exactly as `scripts/test-publish-workflow.mjs` and
 * `scripts/check-build-env.mjs` do: a second YAML parser in `devDependencies`
 * for one script is a copy that can drift from the one the tree already runs.
 */
const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const require = createRequire(import.meta.url);
const builderRequire = createRequire(
	require.resolve("electron-builder/package.json"),
);
const appRequire = createRequire(builderRequire.resolve("app-builder-lib"));
const { load } = appRequire("js-yaml");

const CI_YML = ".github/workflows/ci.yml";
const workflow = load(readFileSync(join(repoRoot, CI_YML), "utf8"));
const jobs = workflow.jobs;
// The desktop suite's shard workers (`test`) and their aggregate
// (`desktop-tests-result`) moved VERBATIM from ci.yml to full-suite.yml when the
// unit suite left pull-request CI; every shape assertion below still binds them,
// now in the workflow that runs them.
const FULL_SUITE_YML = ".github/workflows/full-suite.yml";
const desktopJobs = load(
	readFileSync(join(repoRoot, FULL_SUITE_YML), "utf8"),
).jobs;
const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
const MODULE = "scripts/ci-scope.mjs";

const CHECK_STEP_ID = {
	"runtime-deps": "check_runtime_deps",
	lint: "check_lint",
	"i18n-coverage": "check_i18n_coverage",
	"locale-activation": "check_locale_activation",
	"condense-parity": "check_condense_parity",
	evidence: "check_evidence",
	audit: "check_audit",
	"check-types": "check_types",
	"release-contracts": "check_release_contracts",
	"rust-companion": "check_rust_companion",
	guards: "check_guards",
	"browser-owner-finish": "check_browser_owner_finish",
};
const checkStep = (check) => {
	const host = CHECK_HOST_JOB[check];
	if (host === "bytecode-build") {
		return (jobs["bytecode-build"]?.steps ?? []).find(
			(step) => step.name === "Build main with V8 bytecode",
		);
	}
	return (jobs[host]?.steps ?? []).find(
		(step) => step.id === CHECK_STEP_ID[check],
	);
};
const checkIf = (check) => String(checkStep(check)?.if ?? "");
const checkRunBlocks = (check) => {
	const step = checkStep(check);
	return step && typeof step.run === "string" ? [step.run] : [];
};
const jobIf = (job) =>
	job in CHECK_HOST_JOB ? checkIf(job) : String(jobs[job]?.if ?? "");
const jobNeeds = (job) => {
	const needs = jobs[job]?.needs;
	if (needs === undefined) return [];
	return Array.isArray(needs) ? needs : [needs];
};
/** Every `run:` body of one job or consolidated check step, in order. */
const runBlocks = (job, set = jobs) => {
	if (set === jobs && job in CHECK_HOST_JOB) return checkRunBlocks(job);
	return (set[job]?.steps ?? [])
		.map((step) => step.run)
		.filter((run) => typeof run === "string" && run.trim().length > 0);
};
const gatedJobs = Object.keys(JOB_FLAGS);

/** The checks in `ci.yml` whose `if:` reads the in-job classifier's outputs. */
const flaggedStep = (check) =>
	checkIf(check).includes("steps.classify.outputs.");

// ---------------------------------------------------------------------------
// A1 - every check is gated on flags that exist, and every job is accounted for
// ---------------------------------------------------------------------------

test("A1: every job is gated on flags that exist, or is declared ungated", () => {
	for (const [check, flags] of Object.entries(JOB_FLAGS)) {
		const host = CHECK_HOST_JOB[check];
		assert.ok(
			jobs[host],
			`${check}'s host job '${host}' is absent from ${CI_YML}`,
		);
		const step = checkStep(check);
		assert.ok(
			step,
			`${check} is in JOB_FLAGS and has no step in ${CI_YML}:${host}`,
		);
		assert.ok(flags.length > 0, `${check} is gated on an empty flag list`);
		for (const flag of flags) {
			assert.ok(
				FLAGS.includes(flag),
				`${check} is gated on '${flag}', which is not in FLAGS: the module never writes that output, so the gate can never read it`,
			);
			assert.ok(
				checkIf(check).includes(`steps.classify.outputs.${flag}`),
				`${check}'s step \`if:\` does not read steps.classify.outputs.${flag}`,
			);
		}
	}
	const declaredTopLevel = new Set([
		...Object.values(CHECK_HOST_JOB),
		...Object.keys(UNGATED_JOBS),
	]);
	for (const job of Object.keys(jobs)) {
		assert.ok(
			declaredTopLevel.has(job),
			`${job} is in ${CI_YML} and in neither CHECK_HOST_JOB nor UNGATED_JOBS: an ungated job pays full price unnoticed`,
		);
	}
	for (const job of declaredTopLevel) {
		assert.ok(jobs[job], `${job} is declared here and absent from ${CI_YML}`);
	}
	for (const [job, reason] of Object.entries(UNGATED_JOBS)) {
		assert.ok(
			reason.trim().length > 0,
			`${job} is ungated with no reason recorded`,
		);
	}
});

test("A1: the owner-finish regression follows unit scope and stays hosted-only", () => {
	const job = "browser-owner-finish";
	const planFor = (path) => jobPlan(flagsFor([categoryOf(path)], [path]));
	// Evidence enables unit without types, so this catches a wrong flag as well.
	assert.equal(planFor("docs/evidence/example.md")[job], "run");
	assert.equal(planFor("docs/README.md")[job], "skip");
	assert.match(jobIf(job), /github\.event_name == 'pull_request'/);
	assert.equal(Object.hasOwn(JOB_COMMANDS, job), false);
	assert.ok(Object.hasOwn(LOCAL_EXCLUSIONS, job));
});

// ---------------------------------------------------------------------------
// A2 - no job inherits a collateral skip, and no gate is `== 'true'`
// ---------------------------------------------------------------------------

/*
 * Defect: `needs:` skips a job whose dependency was SKIPPED, and GitHub applies
 * an implicit `success()` to any `if:` containing no status-check function. So
 * a deliberately skipped cheap gate silently skips the expensive job it guards
 * - `lint` skipped on an inert diff would skip `npx-sanity-check` - and a
 * missing `.result` clause on a FAILED dependency runs the expensive job
 * anyway.
 * Mutation: remove `!cancelled()` from a gated job; then remove a
 * `needs.<dep>.result == 'success'` clause.
 */
test("A2: consolidated jobs have zero unexpected cross-job needs and gated steps read classify outputs", () => {
	// Under Option 2B, ci.yml runs classification inside `ci-gate` and
	// `bytecode-build` with zero cross-job `needs:` edges so no job can inherit
	// a collateral skip. If any top-level job ever adds `needs:`, it must still
	// escape implicit success() with `!cancelled()` and name every dep result.
	for (const job of Object.keys(jobs)) {
		const deps = jobNeeds(job);
		assert.deepEqual(
			deps,
			[],
			`${job} declared unexpected cross-job needs (${deps.join(", ")}): consolidated ci.yml jobs must remain independent to prevent collateral skips`,
		);
	}
	assert.ok(gatedJobs.length > 0, "gatedJobs must be non-empty");
	for (const check of gatedJobs) {
		assert.ok(
			flaggedStep(check),
			`${check} is in JOB_FLAGS but its step if: does not read steps.classify.outputs.*`,
		);
	}
	for (const job of Object.keys(jobs)) {
		// `ci-gate` CONSUMES results, it starts no work over a skipped job's
		// artifacts; A18 pins its shape.
		if (job === "ci-gate") continue;
		assert.doesNotMatch(
			jobIf(job),
			/always\(\)/,
			`${job} uses always(): it would run over a skipped dependency's missing artifacts (the shape D6 pins for coverage-report)`,
		);
	}
});

// ---------------------------------------------------------------------------
// A3 - `!= 'false'`, never `== 'true'`, and no empty output is ever written
// ---------------------------------------------------------------------------

/*
 * Defect: the single highest-severity one in this design. An output that was
 * never written is EMPTY, `'' == 'true'` is false, so a classifier that died
 * would produce a fully green pull request that ran nothing.
 * Mutation: flip one gate to `== 'true'`; make `flagValue` return '' for an
 * unknown value instead of raising.
 */
test("A3: every gate reads != 'false', and the writer refuses to emit a non-decision", () => {
	for (const check of gatedJobs) {
		for (const flag of JOB_FLAGS[check]) {
			assert.ok(
				checkIf(check).includes(`steps.classify.outputs.${flag} != 'false'`),
				`${check}'s gate on '${flag}' is not written as \`!= 'false'\`, so an output that was never written would skip it`,
			);
		}
		assert.doesNotMatch(
			checkIf(check),
			/==\s*'true'/,
			`${check} compares against 'true': a crashed classifier reads as a green PR that ran nothing`,
		);
	}
	// The writer is the second half of the same guarantee, so it is driven
	// rather than read: only a real boolean may reach `$GITHUB_OUTPUT`.
	assert.equal(flagValue("lint", { lint: true }), "true");
	assert.equal(flagValue("lint", { lint: false }), "false");
	for (const bad of ["", undefined, null, 0, 1, "true"]) {
		assert.throws(
			() => flagValue("lint", { lint: bad }),
			ScopeError,
			`flagValue accepted ${JSON.stringify(bad)}; an empty or malformed output is indistinguishable from a classifier that never ran`,
		);
	}
	assert.throws(() => flagValue("typo", { lint: true }), ScopeError);
});

// ---------------------------------------------------------------------------
// A4 - D8a: a skipped dependency must not be able to skip the job it guards
// ---------------------------------------------------------------------------

/*
 * Defect: `npx-sanity-check` needs three jobs. A job whose PREDICATE does not
 * imply its dependency's can be skipped by that dependency's intentional skip,
 * which silently disarms the expensive job.
 *
 * The implication is proved over the module's own predicates, by EVALUATING
 * `flagsFor` over every subset of the categories rather than by comparing flag
 * names - `pack`, `lint` and `types` are three names for one predicate, so a
 * name-subset test would answer "not implied" and demand a permissive clause
 * where none is needed. Only the predicate can answer the question.
 *
 * Mutation: widen `pack` so it no longer implies `lint` (e.g. release_bump-style
 * narrowing); or delete the reason string on the permissive pair.
 */
test("A4: dependency clauses match the implication the module actually guarantees", () => {
	const vectors = flagVectors();
	const runs = (job, flags) => jobMatchesFlags(job, flags);
	for (const job of gatedJobs) {
		for (const dependency of jobNeeds(job)) {
			if (dependency === "changes") continue;
			const implied = vectors.every(
				(flags) => !runs(job, flags) || runs(dependency, flags),
			);
			const permissive = isPermissiveDependency(job, dependency);
			if (implied) {
				assert.ok(
					!permissive,
					`${job} -> ${dependency}: types(${job}) implies types(${dependency}) for every flag vector, so the STRICT clause is required and the pair must not be in PERMISSIVE_DEPS`,
				);
				assert.ok(
					jobIf(job).includes(`needs.${dependency}.result == 'success'`) &&
						!jobIf(job).includes(`needs.${dependency}.result == 'skipped'`),
					`${job} -> ${dependency} must be the strict \`== 'success'\` clause`,
				);
			} else {
				assert.ok(
					permissive,
					`${job} -> ${dependency}: a flag vector exists where ${job} runs and ${dependency} was deliberately skipped, so the pair must be declared in PERMISSIVE_DEPS with a reason, and it is not`,
				);
				assert.ok(
					jobIf(job).includes(
						`(needs.${dependency}.result == 'success' || needs.${dependency}.result == 'skipped')`,
					),
					`${job} -> ${dependency} is declared permissive and the workflow uses the strict clause, so a deliberately skipped ${dependency} skips ${job}`,
				);
			}
		}
	}
	for (const pair of PERMISSIVE_DEPS) {
		assert.ok(
			pair.reason.trim().length > 0,
			`the permissive pair ${pair.job} -> ${pair.dependency} carries no reason`,
		);
		assert.ok(
			gatedJobs.includes(pair.job) && gatedJobs.includes(pair.dependency),
			`PERMISSIVE_DEPS names a job that is not gated: ${pair.job} -> ${pair.dependency}`,
		);
	}
	// The declaration is load-bearing only if the vector it was written for
	// exists: a `src/**`-only diff runs the pack and not the audit. Without this
	// the pair could survive as an unexercised exception.
	assert.ok(
		vectors.some((flags) => flags.pack && !flags.audit),
		"no flag vector runs `pack` without `audit`, so the permissive pair is not the shape it claims to describe",
	);
});

// ---------------------------------------------------------------------------
// A5 - the classification itself: prose is inert, source is not
// ---------------------------------------------------------------------------

/*
 * Defect: the classification regressing in either direction - to "everything
 * always runs" (the state this change removes) or to "nothing runs" (a guard
 * that cannot fail).
 * Mutation: drop `other` from the live categories; or add `docs` to the
 * evidence branch so prose keeps the desktop suite.
 */
test("A5: a prose-only diff selects nothing, and source selects the code suite", () => {
	const docsOnly = classify(["docs/BUILD.md"]);
	for (const flag of FLAGS) {
		assert.equal(
			docsOnly[flag],
			false,
			`a docs-only diff set '${flag}': prose is the one category no job in this workflow reads`,
		);
	}
	assert.equal(docsOnly.release_bump, false);

	const withSource = classify(["docs/BUILD.md", "src/main/app.ts"]);
	for (const flag of ["lint", "types", "unit", "pack"]) {
		assert.equal(
			withSource[flag],
			true,
			`adding src/main/app.ts left '${flag}' false: a source change must keep the code suite`,
		);
	}
	// `runtime_deps` and `audit` stay false here, and that is the design rather
	// than a hole: they read `package.json` and the lockfile, neither of which
	// moved, so running them would be a check about a file this diff did not
	// touch. A9 pins the direction that cannot be traded away - an unrecognised
	// path still runs the code suite.
	assert.equal(withSource.runtime_deps, false);
	assert.equal(withSource.audit, false);

	// The motivating shape, front to back: a manifest the gates read is live, a
	// root-level markdown file is prose, and the workflow that does the gating
	// runs everything.
	const rootMarkdown = classify(["README.md"]);
	assert.equal(rootMarkdown.unit, false);
	assert.equal(rootMarkdown.lint, false);

	// D14, pinned as the WHOLE vector rather than one flag, and pinned twice
	// because it is an override rather than a category: `.github/**` sets every
	// flag in `flagsFor` BEFORE any predicate runs, so it outranks the rest of
	// the table. Only two of the six flags depend on that. `lint`, `types`, `unit`
	// and `pack` are true through the live-category path anyway, while
	// `runtime_deps` and `audit` are true ONLY by the override - so an assertion
	// that watched one flag (this one used to check `pack`) watched the override
	// be deleted in silence, and the two jobs it uniquely protects, the
	// runtime-dependency allowlist and the security audit, would have stopped
	// running on exactly the diffs that change the gating itself.
	for (const path of [".github/workflows/ci.yml", ".github/CODEOWNERS"]) {
		const flags = classify([path]);
		assert.deepEqual(
			FLAGS.map((flag) => flags[flag]),
			FLAGS.map(() => true),
			`${path} did not set every flag: D14's override is what makes \`.github/**\` outrank the table, and \`runtime_deps\`/\`audit\` are true by nothing else`,
		);
	}
});

// ---------------------------------------------------------------------------
// A8 - release_bump is the LINE PAIR, never the filename
// ---------------------------------------------------------------------------

const VERSION_BUMP_DIFF = [
	"diff --git a/package.json b/package.json",
	"--- a/package.json",
	"+++ b/package.json",
	"@@ -3,7 +3,7 @@",
	'   "private": true,',
	'-  "version": "0.26.9",',
	'+  "version": "0.27.0",',
	'   "type": "module",',
	"",
].join("\n");

const DEPENDENCY_EDIT_DIFF = [
	"diff --git a/package.json b/package.json",
	"--- a/package.json",
	"+++ b/package.json",
	"@@ -30,6 +30,7 @@",
	'   "dependencies": {',
	'+    "electron-updater": "^6.3.9",',
	'     "electron": "^31.0.0"',
	"   },",
	"",
].join("\n");

/*
 * Defect: a dependency, metadata or `scripts` edit read as a release bump,
 * which silently drops the audit, the typecheck, the whole desktop suite and
 * the pack from the pull request that changed what gets INSTALLED.
 * Mutation: match the filename rather than the line pair; or accept a diff in
 * which only SOME body lines are version lines.
 */
test("A8: only a version-line-only package.json diff is a release bump", () => {
	const bump = classify(["package.json"], VERSION_BUMP_DIFF);
	assert.equal(bump.release_bump, true);
	for (const flag of FLAGS) {
		assert.equal(
			bump[flag],
			false,
			`a version-only bump set '${flag}': the version-bump guard is the only check that can read it`,
		);
	}

	const edit = classify(["package.json"], DEPENDENCY_EDIT_DIFF);
	assert.equal(
		edit.release_bump,
		false,
		"a dependency edit was read as a release bump, which would drop the audit and the suite from the PR that changed the install",
	);
	for (const flag of FLAGS) {
		assert.equal(
			edit[flag],
			true,
			`a dependency edit left '${flag}' false; a manifest change keeps every gate a manifest change earns`,
		);
	}

	// A bump in company with any other path is not a bump either.
	assert.equal(
		classify(["package.json", "src/a.ts"], VERSION_BUMP_DIFF).release_bump,
		false,
	);
	// Same file, a version line AND a metadata line: not a bump.
	assert.equal(
		classify(["package.json"], `${VERSION_BUMP_DIFF}+  "description": "x",\n`)
			.release_bump,
		false,
		"a diff with a version line and another changed line was read as a version-only bump",
	);
	// A manifest edit with no diff at all cannot be read as a bump.
	assert.equal(classify(["package.json"], "").release_bump, false);
	assert.equal(classify(["package.json"], undefined).release_bump, false);
});

// ---------------------------------------------------------------------------
// A9 - fail open, loudly, on every path where the answer is unknown
// ---------------------------------------------------------------------------

/*
 * Defect: a silent all-false on infrastructure trouble - the "green pipeline
 * that did nothing" failure `scripts/entry-point.mjs` documents - and the
 * inverse, an unrecognised path quietly skipping the code suite.
 * Mutation: make main() return all-false in the unresolvable-base branch; drop
 * the `::warning::`.
 */
test("A9: an unknown path runs the code suite", () => {
	for (const unknown of ["foo.bar", "newdir/x", "assets/logo.svg"]) {
		const flags = classify([unknown]);
		for (const flag of ["lint", "types", "unit", "pack"]) {
			assert.equal(
				flags[flag],
				true,
				`'${unknown}' is unrecognised and did not set '${flag}': unrecognised must fail OPEN`,
			);
		}
	}
});

/*
 * Defect: an annotation that fires on the paths the table DID enumerate. `other`
 * is this table's designed live bucket - `src/**`, `bin/**`, `scripts/**` and
 * friends are `other` by the table - so keying the warning on the category alone
 * annotates essentially every real pull request, and a warning that always fires
 * is one nobody reads. That is how the annotation meaning "I did not recognise
 * this" stops being noticed, which is the failure it exists to prevent.
 * Mutation: warn on `categoryOf(path) === CAT_OTHER` alone; or add an inert path
 * to `KNOWN_LIVE_PREFIXES`, where it would hide a skip.
 */
test("A9: only a path the table does not name raises the annotation", () => {
	const named = [
		...KNOWN_LIVE_PREFIXES.map((prefix) => `${prefix}example.ts`),
		"tsconfig.json",
		"tsconfig.web.json",
		"electron.vite.config.js",
		"biome.json",
	];
	for (const path of named) {
		assert.equal(
			categoryOf(path),
			"other",
			`${path} is named as live and is categorised something else, so this list could hide a skip`,
		);
		assert.ok(
			isNamedLivePath(path),
			`${path} is named as live and is not recognised as such`,
		);
	}
	for (const unknown of ["foo.bar", "newdir/x", "assets/logo.svg", "LICENSE"]) {
		assert.ok(
			!isNamedLivePath(unknown),
			`${unknown} is not named by the table and must be reported as such`,
		);
	}

	// Driven for real in a scratch repository, because this is a claim about what
	// a reviewer SEES: a path the table does not name is annotated and runs the
	// code suite, and a path it does name is silent.
	const { dir, repo, base } = scratchRepo();
	try {
		writeFileSync(join(repo, "LICENSE"), "a licence\n");
		commitAll(repo, "a root file the table does not name");
		const annotated = runClassifier(
			["--event", "pull_request", "--base", base],
			repo,
		);
		assert.equal(annotated.status, 0);
		assert.match(
			annotated.stdout,
			/::warning title=Path outside the category table::/,
		);
		assert.match(annotated.stdout, /`LICENSE` -> `other`/);
		for (const flag of ["lint", "types", "unit", "pack"]) {
			assert.match(
				annotated.stdout,
				new RegExp(`\`${flag}\` = \\*\\*true\\*\\*`),
				`'${flag}' must run for a path the table does not name`,
			);
		}

		mkdirSync(join(repo, "src"), { recursive: true });
		writeFileSync(join(repo, "src/main.ts"), "export const x = 1;\n");
		commitAll(repo, "a source file the table names");
		const quiet = runClassifier(
			["--event", "pull_request", "--base", "HEAD^1"],
			repo,
		);
		assert.equal(quiet.status, 0);
		assert.match(quiet.stdout, /`src\/main.ts` -> `other`/);
		assert.doesNotMatch(
			quiet.stdout,
			/::warning/,
			"a path the table names was annotated: that is the noise which trains people to ignore the annotation that matters",
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("A9: an unresolvable base runs every job, warns, and exits 0", () => {
	const { dir, repo, base } = scratchRepo();
	try {
		// A SHA that is not in this repository at all: `resolveBase` tries the merge
		// base and then the revision itself, and both fail.
		const run = runClassifier(
			["--event", "pull_request", "--base", "0".repeat(40)],
			repo,
		);
		assert.equal(run.status, 0, "an unresolvable base must not fail the run");
		assert.match(
			run.stdout,
			/::warning title=Change classification unavailable::/,
		);
		assert.match(run.stdout, /every job runs/);
		for (const flag of FLAGS) {
			assert.match(
				run.stdout,
				new RegExp(`\`${flag}\` = \\*\\*true\\*\\*`),
				`'${flag}' was not left true on an unresolvable base`,
			);
		}
		assert.notEqual(base, "");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("A9: no repository at all runs every job, warns, and exits 0", () => {
	// The shape the fail-open branch exists for, and the one a `git diff`
	// failure takes: nothing about the change can be read, so everything runs.
	// The module is the $RUNNER_TEMP COPY, outside the checkout, because a
	// module run from inside this repository would legitimately fall back to the
	// tree it ships in (see `defaultRoot`) - that fallback is the second of the
	// two independent fixes, and it is not the shape under test here.
	const { dir } = scratchRepo();
	try {
		const copy = copyModuleOutside(dir);
		const probe = spawnSync("git", ["rev-parse", "--show-toplevel"], {
			cwd: dir,
			encoding: "utf8",
		});
		assert.notEqual(
			probe.status,
			0,
			`${dir} is inside a repository (${tmpdir()} is not a neutral scratch location on this host), so this test would not be driving the no-repository shape`,
		);
		const run = runClassifier(
			["--event", "pull_request", "--base", "HEAD"],
			dir,
			copy,
		);
		assert.equal(run.status, 0);
		assert.match(
			run.stdout,
			/::warning title=Change classification unavailable::/,
		);
		for (const flag of FLAGS) {
			assert.match(run.stdout, new RegExp(`\`${flag}\` = \\*\\*true\\*\\*`));
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------------------
// A10 - a rename is classified on BOTH sides
// ---------------------------------------------------------------------------

/*
 * Defect: a rename OUT of the inert set classified on its destination alone, so
 * a diff that MOVED prose into source reads as a prose diff and skips the code
 * suite.
 * Mutation: classify only the new path in `parseNameStatus`.
 */
test("A10: a rename out of the inert set keeps the code suite", () => {
	const { dir, repo, base } = scratchRepo();
	try {
		mkdirSync(join(repo, "src"), { recursive: true });
		mv(join(repo, "docs/BUILD.md"), join(repo, "src/BUILD.md"), repo);
		commitAll(repo, "move the doc into src");
		const run = runClassifier(
			[
				"--event",
				"pull_request",
				"--base",
				base,
				"--summary",
				join(repo, ".summary"),
			],
			repo,
		);
		assert.equal(run.status, 0);
		assert.match(
			run.stdout,
			/`docs\/BUILD.md` -> `docs`/,
			"the rename's OLD path was not classified",
		);
		assert.match(run.stdout, /`src\/BUILD.md` -> `other`/);
		assert.match(run.stdout, /`lint` = \*\*true\*\*/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------------------
// A11 + A12 - the module, the workflow and the local command are one opinion
// ---------------------------------------------------------------------------

test("renderer-only and i18n-only signals select the complete language gate", () => {
	const renderer = classify([
		"src/renderer/src/features/chat/reviewer-probe.tsx",
	]);
	assert.equal(renderer.types, true);
	assert.equal(renderer.i18n, false);
	assert.equal(jobPlan(renderer)["i18n-coverage"], "run");

	const catalogueOnly = Object.fromEntries(
		FLAGS.map((flag) => [flag, flag === "i18n"]),
	);
	assert.equal(jobPlan(catalogueOnly)["i18n-coverage"], "run");
	assert.match(jobIf("i18n-coverage"), /\|\|/);
	assert.deepEqual(JOB_COMMANDS["i18n-coverage"], [
		"pnpm check-i18n:catalogues",
		"pnpm check-i18n:added-strings",
		"pnpm check-i18n:coverage",
	]);

	// This suite already runs in CI independently of the new guard suite, so it
	// is the durable place to prove that guard suite remains enumerated.
	// The desktop inventory is derived (desktop-test-inventory.mjs), so read
	// the derivation rather than the package.json line, which no longer lists.
	const desktop = discoverDesktopTests(repoRoot);
	assert.ok(desktop.includes("scripts/i18n/check-added-strings.test.mjs"));
});

/*
 * Defect: `pnpm check-changed` (or a job's own commands) drifting from what CI
 * runs, so the local gate is green about a different set of checks than the one
 * that gates the merge.
 * Mutation: change the module's lint command; drop a job from JOB_COMMANDS
 * without recording an exclusion.
 */
test("A11: every job's local commands exist and match the workflow's own steps", () => {
	for (const [job, commands] of Object.entries(JOB_COMMANDS)) {
		assert.ok(
			gatedJobs.includes(job),
			`JOB_COMMANDS names '${job}', which is not a gated job`,
		);
		assert.ok(
			!Object.hasOwn(LOCAL_EXCLUSIONS, job),
			`'${job}' is in JOB_COMMANDS and in LOCAL_EXCLUSIONS`,
		);
		assert.ok(
			commands.length > 0,
			`'${job}' has no local command, so it must be in LOCAL_EXCLUSIONS with a reason`,
		);
		const blocks = runBlocks(job);
		if (job === "release-contracts")
			assertCheckpointUnitParity(commands, blocks);
		for (const command of commands) {
			/*
			 * THE WHOLE COMMAND, not its first two tokens (agent review round 1,
			 * MINOR-2). Two tokens caught a command drifting to a different tool and
			 * nothing else: the locale job's ten-file `node --test` list is duplicated
			 * between `JOB_COMMANDS` and `ci.yml`, and `node --test` matched both sides
			 * while either list could gain or lose a file silently. Containment of the
			 * whole whitespace-collapsed string is the drift check, and it tolerates
			 * the one difference the local spelling is allowed to have - a PREFIX CI
			 * adds (`LINT_SINCE=... pnpm lint:scripts`) - because the command is
			 * matched inside the block rather than at its start.
			 *
			 * THE CONTINUATION CHECK closes the direction containment cannot see: a
			 * list APPENDED to in `ci.yml` still contains the local string as a
			 * prefix, so the character following the match must not be another file
			 * path. A file inserted mid-list already breaks containment.
			 */
			const collapsed = (text) => text.replace(/\s+/g, " ").trim();
			const wanted = collapsed(command);
			if (job === "test" && command === "pnpm test:desktop") {
				// The real command moved intact, not out of CI: validate the
				// supervisor's wired shell and final await before reading it.
				desktopStepBody();
				const planner = readFileSync(
					join(repoRoot, "scripts/desktop-test-shards.mjs"),
					"utf8",
				);
				assert.ok(planner.includes('pkg.scripts?.["test:desktop"]'));
				assert.ok(planner.includes("[RUNNER, ...expected.shards[index]]"));
				assert.ok(
					planner.includes('const RUNNER = "scripts/run-desktop-tests.mjs"'),
				);
				continue;
			}
			const block = blocks.map(collapsed).find((text) => text.includes(wanted));
			assert.ok(
				block !== undefined,
				`'${job}' claims the local command \`${command}\`, and no \`run:\` block of that job in ${CI_YML} contains it: the local gate and CI have drifted into two opinions`,
			);
			const rest = block.slice(block.indexOf(wanted) + wanted.length);
			assert.doesNotMatch(
				rest,
				/^\s+[\w./-]+\.(?:mjs|js|ts|tsx)\b/,
				`'${job}' claims the local command \`${command}\`, and the \`run:\` block of that job in ${CI_YML} that runs it continues with another file (\`${rest.trim().slice(0, 60)}\`): CI runs a longer list than the local gate, so the local gate is green about a subset of what gates the merge`,
			);
		}
	}
	const known = new Set([
		...Object.keys(JOB_COMMANDS),
		...Object.keys(LOCAL_EXCLUSIONS),
	]);
	for (const job of gatedJobs) {
		assert.ok(
			known.has(job),
			`'${job}' is gated and has neither a local command nor a recorded reason it cannot have one`,
		);
	}
	for (const [job, reason] of Object.entries(LOCAL_EXCLUSIONS)) {
		assert.ok(
			reason.trim().length > 0,
			`'${job}' is excluded locally with no reason recorded`,
		);
	}
});

/*
 * Defect: a second, hand-written mapping growing in the workflow or in
 * `package.json`, which is how the two answers come to disagree.
 * Mutation: add a flag to the module and not to the `changes` job's `outputs:`;
 * inline a job list in `package.json`.
 */
test("A11 wiring mutants: extracted command remains reachable once with exact local coverage", () => {
	const shell = desktopStepBody();
	for (const mutate of [
		(job) => {
			job.steps = job.steps.filter((s) => s.id !== "desktop_launch");
		},
		(job) => {
			job.steps.push(
				structuredClone(job.steps.find((s) => s.id === "desktop_launch")),
			);
		},
		(job) => {
			job.steps.find((s) => s.id === "desktop_launch").run =
				"echo scripts/desktop-suite-step.sh";
		},
		(job) => {
			job.steps.find((s) => s.id === "desktop_launch").run = job.steps
				.find((s) => s.id === "desktop_launch")
				.run.replace("scripts/desktop-suite-step.sh", "scripts/unwired.sh");
		},
		(job) => {
			job.steps = job.steps.filter((s) => s.id !== "desktop_suite");
		},
		(job) => {
			job.steps.find((s) => s.id === "desktop_suite").run = "true";
		},
		(job) => {
			job.env.DESKTOP_SHARD_INDEX = "0";
		},
	]) {
		const bad = structuredClone(desktopJobs.test);
		mutate(bad);
		assert.throws(() => desktopStepBody(bad, shell));
	}
	for (const bad of [
		shell.replace(DESKTOP_SHARD_COMMAND, ""),
		`${shell}\n${DESKTOP_SHARD_COMMAND}\n`,
		shell.replace(DESKTOP_SHARD_COMMAND, `# ${DESKTOP_SHARD_COMMAND}`),
		shell.replace(DESKTOP_SHARD_COMMAND, `echo '${DESKTOP_SHARD_COMMAND}'`),
	])
		assert.throws(() => desktopStepBody(desktopJobs.test, bad));
	const local = JOB_COMMANDS["release-contracts"];
	assertCheckpointUnitParity(local, runBlocks("release-contracts"));
	assert.throws(() =>
		assertCheckpointUnitParity(
			local.map((c) =>
				c.replace(" scripts/desktop-suite-checkpoints.test.mjs", ""),
			),
			runBlocks("release-contracts"),
		),
	);
});

test("A12: one module is named by both entry points, and FLAGS covers every scope-gated check", () => {
	for (const host of ["ci-gate", "bytecode-build"]) {
		const hostRun = (jobs[host].steps ?? []).map((s) => s.run ?? "").join("\n");
		assert.ok(
			hostRun.includes("ci-scope.mjs"),
			`the \`${host}\` job does not run ${MODULE}`,
		);
	}
	assert.ok(
		FLAGS.includes("release_contracts"),
		"FLAGS must include release_contracts for path-scoped release contract checks",
	);
	const checkChanged = String(pkg.scripts["check-changed"] ?? "");
	assert.ok(
		checkChanged.includes(MODULE),
		"`pnpm check-changed` does not name the classifier module",
	);
	assert.ok(
		checkChanged.includes("--since") && checkChanged.includes("--run"),
		"`pnpm check-changed` must classify from a base ref and run the selected gates",
	);
	assert.ok(
		checkChanged.includes("merge-base"),
		"`pnpm check-changed` must name the merge base it compares against",
	);
});

// ---------------------------------------------------------------------------
// A13 - the gates cannot be disarmed by the diff they gate, and the copied
//       module can still find the repository
// ---------------------------------------------------------------------------

/*
 * Defect (the expensive one): the `changes` job runs a COPY of the module from
 * `$RUNNER_TEMP`, outside the checkout. A module that resolves its repository
 * from its own path, or that imports a sibling the step does not copy, dies
 * before writing an output - and behind `!= 'false'` that is SILENT, presenting
 * as "every job ran" on every pull request. Nothing in a green CI run reveals
 * it: the backend repository shipped exactly this and its own run passed every
 * assertion while the gate was dead.
 * Mutations: (a) resolve the root from the module's own path; (b) drop
 * `version-bump-guard.mjs` from the step's `git show` lines; (c) run the head
 * copy instead of the base revision.
 */
test("A13: the classifier is read from the base revision, and every copied file with it", () => {
	const run = classifyStepRun();
	for (const required of [
		"git rev-parse HEAD^1",
		"git cat-file -e",
		"git show",
		"--all",
	]) {
		assert.ok(
			run.includes(required),
			`the classifier step does not contain \`${required}\`: a PR could disarm the gates that classify it`,
		);
	}

	// `--root` on the invocation that runs in STEADY STATE. The fallback carries
	// the same string, so an assertion that only asked whether the step contains
	// `--root` at all was satisfied by the fallback's copy and could not see the
	// flagged one lose it - which is the invocation that decides every ordinary
	// pull request. Continuations are joined first: that call is written across
	// lines, so a line-by-line form of this assertion reads a different string
	// than the shell does.
	const lines = continuationJoined(run);
	const healthy = lines.find((line) =>
		line.includes('node "$RUNNER_TEMP/ci-scope.mjs"'),
	);
	assert.ok(
		healthy,
		"the step no longer runs the copied classifier from $RUNNER_TEMP, so either D3 or the copy itself is gone",
	);
	assert.ok(
		healthy.includes('--root "$GITHUB_WORKSPACE"'),
		"the base-revision invocation does not pass --root: it is the one that runs on every ordinary pull request, and the module's own resolution is the thing that must not have to be trusted alone",
	);

	// ONE `git show "$base:<path>"` PER COPIED PATH, not one `git show` anywhere in
	// the step. The loose form survived the mutation that matters: replacing only
	// the module's copy with the working tree's (`cp scripts/ci-scope.mjs ...`),
	// which is the natural way D3 gets broken and the one that lets a PR ship the
	// classifier that decides its own gates.
	const closure = relativeImportClosure(MODULE);
	assert.ok(
		closure.size > 0,
		`${MODULE} imports nothing relative; expected its reuse set`,
	);
	for (const file of [MODULE, ...closure]) {
		const copied = lines.find(
			(line) =>
				line.includes(`git show "$base:${file}"`) &&
				line.includes("$RUNNER_TEMP"),
		);
		assert.ok(
			copied,
			`the step does not copy ${file} with \`git show "$base:${file}"\` into $RUNNER_TEMP: it must come from the BASE revision, so that a PR cannot ship the classifier that classifies it`,
		);
		// ...and the copy is GUARDED, because GitHub runs this block under
		// `bash -e`. An unguarded `git show` for a file the base revision does not
		// have - the ordinary state of a PR that adds an import - aborts the step
		// before it writes an output, i.e. a red `Change Scope` on a legitimate
		// PR, where the documented behaviour is warn-and-run-everything.
		assert.match(
			copied,
			/\|\|\s*\S/,
			`the copy of ${file} is unguarded: under \`bash -e\` a base revision without it aborts the step instead of taking the warn-and-run-everything path the module's header promises`,
		);
	}
});

/*
 * The step's text is all the assertions above can read, and two of its
 * properties are not visible in text at all: WHICH file it executes, and what it
 * does when the base revision is missing one of them.
 *
 * Defect (a): the step copying the working tree's classifier instead of the base
 * revision's - the whole point of D3, and the mutation that leaves the textual
 * assertion above green unless it names the path per file.
 * Defect (b): an unguarded copy aborting the step under `bash -e` (GitHub's own
 * shell for a `run:` block; this repository's job logs print
 * `shell: /usr/bin/bash -e {0}`), so a PR that adds an import gets a RED check
 * where the documented behaviour is `::warning::` plus `--all`.
 * Mutations: point the module's copy at the working tree; drop one `|| copied=false`.
 */
test("A13: the step itself executes the base copy, and fails OPEN without it", () => {
	// (a) The BASE revision's copy is what runs. The fixture's base carries a
	// stand-in for the module that prints a marker the real module cannot print, so
	// "the base copy ran" is observable rather than assumed.
	const complete = stepFixture({
		"scripts/ci-scope.mjs": BASE_COPY_STUB,
		"scripts/version-bump-guard.mjs": null,
		"scripts/entry-point.mjs": null,
	});
	const incomplete = stepFixture({ "scripts/ci-scope.mjs": null });
	// Every scratch directory this case creates - the two fixture repositories and the
	// two $RUNNER_TEMP copies - is removed on every path, INCLUDING a failed assertion: a
	// leak here is a git repository per run in $TMPDIR, on a host whose scratch direction
	// is /tmp.
	const temps = [complete.dir, incomplete.dir];
	try {
		const ran = runClassifyStep(complete.repo);
		temps.push(ran.runnerTemp);
		assert.equal(
			ran.status,
			0,
			`the classify step failed:\n${ran.stdout}\n${ran.stderr}`,
		);
		assert.match(
			ran.stdout,
			/BASE-REVISION-COPY/,
			"the step did not execute the BASE revision's copy of the classifier: it ran the working tree's, which is a pull request shipping the code that decides its own gates",
		);
		assert.doesNotMatch(ran.stdout, /::warning/);
		assert.deepEqual(
			ran.output.trim().split("\n"),
			FLAGS.map((flag) => `${flag}=false`),
			"the base revision's copy wrote something other than what it was handed to write",
		);

		// (b) A base revision missing one of the module's imports warns and runs
		// everything, with exit 0 - the branch the module's own header documents.
		const fellBack = runClassifyStep(incomplete.repo);
		temps.push(fellBack.runnerTemp);
		assert.equal(
			fellBack.status,
			0,
			`a base revision without one of the copied files must not fail the step:\n${fellBack.stdout}\n${fellBack.stderr}`,
		);
		assert.match(
			fellBack.stdout,
			/::warning title=Change classification unavailable::/,
		);
		assert.deepEqual(
			fellBack.output.trim().split("\n"),
			[...FLAGS.map((flag) => `${flag}=true`), "release_bump=false"],
			"the fallback did not write every flag true (and release_bump=false), so an unclassifiable diff would skip jobs",
		);
	} finally {
		for (const dir of temps) rmSync(dir, { recursive: true, force: true });
	}
});

test("A13: the copied module classifies from the invocation directory, not its own path", () => {
	const { dir, repo, base } = scratchRepo();
	try {
		// A prose-only change: the answer this test reads is a FALSE, because a
		// module that looked for its repository beside itself would fail every git
		// call and answer "everything runs" instead.
		append(join(repo, "docs/BUILD.md"), "more prose\n");
		commitAll(repo, "docs only");
		const copy = copyModuleOutside(dir);
		const run = runClassifier(
			["--event", "pull_request", "--base", base, "--verbose"],
			repo,
			copy,
		);
		assert.equal(run.status, 0, "the copied classifier failed to run");
		assert.match(
			run.stderr,
			new RegExp(`ci-scope: root=${escapeRegExp(repo)}`),
			"the copied module did not resolve its repository from the invocation directory: this is the exact defect that made the backend gate dead while its own run passed",
		);
		assert.match(
			run.stdout,
			/`docs\/BUILD.md` -> `docs`/,
			"the copied module classified no path, so its git calls were answered by something other than this repository",
		);
		for (const flag of FLAGS) {
			assert.match(
				run.stdout,
				new RegExp(`\`${flag}\` = \\*\\*false\\*\\*`),
				`a prose-only diff on the copied module left '${flag}' true, which is what a broken root looks like: fail-open, silently, forever`,
			);
		}
		// And the wiring the workflow adds on top resolves the same repository from a
		// cwd that is not in it at all, which is what `--root "$GITHUB_WORKSPACE"`
		// buys: the step is independent of `defaultRoot`'s cleverness.
		const elsewhere = join(dir, "elsewhere");
		mkdirSync(elsewhere, { recursive: true });
		const explicit = runClassifier(
			["--event", "pull_request", "--base", base, "--root", repo],
			elsewhere,
			copy,
		);
		assert.equal(explicit.status, 0);
		assert.match(explicit.stdout, /`docs\/BUILD.md` -> `docs`/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------------------
// A16 (UI) - committed evidence is TEST INPUT, not prose
// ---------------------------------------------------------------------------

/*
 * Defect: treating `docs/**` as one inert block, which stops running the
 * desktop suite on a change to that suite's own input - `evidence-manifest.
 * test.mjs` reads `docs/evidence/manifest.json`, `clear-search.test.mjs`,
 * `new-chat-row-evidence.test.mjs` and `evidence-run-guard.test.mjs` read their
 * proof artefacts, and `chrome-keychain.test.mjs` walks the tree. A green PR
 * that tested nothing.
 *
 * It keeps TWO jobs now, and `evidence` was added with the frame sweep for the
 * same reason: `docs/evidence/**` is exactly what the TRACKED half of evidence
 * asserts over - the manifest and the proof artefacts - and the flags that stay
 * false are the ones that would compile, build or pack a frame. A21 pins what
 * selects that second job.
 *
 * THE THIRD CATEGORY, added with the frames split: `docs/evidence-frames/**` is
 * the rig's IGNORED output. It is not committed evidence (there is nothing
 * under it for a job to read) and it is not prose an inert skip is safe for
 * (the only way it appears in a diff is a force-add, which re-materialises the
 * ~570 MB this change removes from every worktree). So it is `other`: every
 * code flag true, the unknown-path annotation raised, and `evidence` FALSE -
 * selecting the frame sweep for a tree the sweep cannot see would let a
 * force-added frame ride under a green job.
 *
 * Mutation: return `docs` for `docs/evidence/**`; or return `docs` for the
 * frames tree; or fold the frames tree into `CAT_EVIDENCE`.
 */
test("A16: docs/evidence/** keeps the suite and the evidence job, and nothing else", () => {
	const flags = classify(["docs/evidence/manifest.json"]);
	assert.equal(
		flags.unit,
		true,
		"a change to committed evidence must run the suite that reads it",
	);
	assert.equal(
		flags.evidence,
		true,
		"a change to committed evidence must run the evidence job that asserts over it",
	);
	assert.equal(flags.pack, false, "committed evidence is not built or packed");
	assert.equal(flags.lint, false);
	assert.equal(flags.types, false);
	assert.equal(flags.runtime_deps, false);
	assert.equal(flags.audit, false);
	// A frame under a *sub*directory, and the directory itself, are the same
	// category: the prefix rule is what decides, not a depth.
	assert.equal(classify(["docs/evidence/usage/01-loaded.png"]).unit, true);
	assert.equal(classify(["docs/evidence/README.md"]).unit, true);
	assert.equal(classify(["docs/evidence"]).unit, true);

	/*
	 * The ignored frames tree is neither of the two above. It is `other`, so the
	 * suite still runs (a force-add is a real change to the repository) and the
	 * unknown-path annotation fires, but the frame sweep is NOT selected: there
	 * are no committed frames there for it to read.
	 */
	for (const path of [
		"docs/evidence-frames",
		"docs/evidence-frames/live/one/dracula.webp",
	]) {
		assert.equal(
			categoryOf(path),
			"other",
			`${path} must be named as unrecognised rather than committed evidence or inert prose`,
		);
		assert.equal(
			isNamedLivePath(path),
			false,
			`${path} is not a live source path, so the unknown-path annotation must fire`,
		);
		const flags = classify([path]);
		assert.equal(
			flags.evidence,
			false,
			`${path} selected the frame sweep: nothing under the ignored tree is committed for it to read, so a green job there would be green by absence`,
		);
		assert.equal(flags.unit, true, `${path} skipped the suite`);
		assert.equal(flags.pack, true, `${path} skipped the pack`);
		// `docs/evidence` must not swallow the sibling by prefix: the two trees
		// differ by a suffix only, which is exactly how a prefix rule gets it wrong.
		assert.notEqual(categoryOf(path), "evidence");
	}
});

// ---------------------------------------------------------------------------
// A17 (UI) - the desktop suite runs ONCE per job, and the step fails closed
// ---------------------------------------------------------------------------

/*
 * Defect: the `test` job invoked `pnpm test:desktop` twice - once for its exit
 * status and again inside the count assertions - so the dominant cost of the
 * job was paid twice for no signal. `pipefail` gives the first half; the counts
 * give the second (a renamed script or a glob matching nothing still exits 0).
 * Mutation: re-add the second `pnpm test:desktop`.
 *
 * Defect, second half (2026-09-27, run 36287261534, ATTEMPT 1 - the attempt has
 * to be named, because `gh run view <run> --log` reports the run's CURRENT
 * attempt and attempt 2 of this one is green): GitHub runs a `run:` step as
 * `bash -e`, so a RED suite ended the step at its own pipeline - the count greps
 * never ran, the `desktop suite: ...` line never printed, and the job's only
 * message was the runner's `Process completed with exit code 1`. The one failing
 * test was invisible in the artefact everyone reads: the job log is 37,750,309
 * bytes and `gh run view 36287261534 --attempt 1 --log` returns 19,396,643 bytes
 * of it containing no `not ok` line at all, so a single failing test read as a
 * silent hang in a file it never touched. The step now captures the suite's
 * status and annotates the `not ok` lines, which a check-run carries outside the
 * log.
 *
 * WHAT THE PINS BELOW GUARANTEE, AND WHAT THEY DO NOT - written down because the
 * first draft advertised more than it held. The string pins say which shapes are
 * present in the step; the driven pins (A17b/A17c) say what those shapes DO.
 * Round-1 review and QA each measured a one-line edit that left every string pin
 * green while restoring the whole defect - dropping the `set +e`/`set -e` pair
 * around the capture, and moving the diagnostics BELOW the `exit 1` arms so a
 * red run emits nothing. A pin that cannot see the failure it was written for is
 * worse than no pin: it advertises protection that is not there. So the
 * guarantee is pinned by behaviour - the step body, extracted from this file, run
 * under `bash -e` with a stub `pnpm` against synthetic logs - and A17c re-runs
 * that against each named mutation and fails if any of them still satisfies it.
 *
 * WHAT IS STILL NOT PINNED HERE, so this list is not read as coverage it does
 * not have: the `PASS -lt 60` floor and the FAIL arm are string-pinned only, and
 * the step's explicit TAP-summary echo is not pinned by behaviour at all (`tee`
 * already puts the suite's own summary on the step's output, so an assertion on
 * it would pass with or without that echo). And two fail-closed holes are
 * PRE-EXISTING and out of scope for this change - a log carrying two TAP
 * summaries can read as a false red, and a pass count that is not a single
 * integer reaches `[ ... -lt 60 ]` as an arithmetic error, which evaluates false
 * and can read as a false GREEN (identical on `origin/main`; QA's Q7 records
 * both). Neither is introduced here and neither is closed here.
 */
test("A17: exactly one desktop-suite invocation, behind a failing-closed step", () => {
	const invocations = [...runBlocks("test", desktopJobs), desktopStepBody()]
		.join("\n")
		.match(/node scripts\/desktop-test-shards\.mjs run\b/g);
	assert.equal(
		invocations?.length ?? 0,
		1,
		`the 'test' job invokes \`pnpm test:desktop\` ${invocations?.length ?? 0} times; the suite is the job's dominant cost and one run plus the count assertions is the whole signal`,
	);
	const blocks = runBlocks("test", desktopJobs);
	const suite = desktopStepBody();
	assert.match(
		suite,
		/set -o pipefail/,
		"the single suite step must preserve failures in its diagnostic pipelines",
	);
	assert.match(
		suite,
		/--index "\$DESKTOP_SHARD_INDEX" > \/tmp\/desktop-tests\.log 2>&1 \|\| SUITE_RC=\$\?/,
		"capture the suite directly: streaming a multi-megabyte stack frame through tee stalled CI before the log guard could run",
	);
	// The assertions that stop a renamed script or a glob matching nothing from
	// reading as a pass have to survive the collapse.
	assert.match(suite, /-lt 60/, "the pass-count floor is gone");
	assert.match(suite, /"\$FAIL" != "0"/, "the fail-count assertion is gone");
	/*
	 * AND THE ONES THAT MAKE A RED SUITE SAY WHICH TEST WAS RED. Without them a
	 * future `bash -e` regression puts the step back to dying at its pipeline
	 * with only an exit code (the second defect above), and the diagnostics this
	 * step now writes - the rc line, the TAP summary, the annotations - are the
	 * difference between a five-minute diagnosis and a fleet-wide hunt for a
	 * hang that never existed.
	 */
	assert.match(
		suite,
		/SUITE_RC=\$\?/,
		"the step no longer captures the desktop suite's own status, so `bash -e` will swallow its counts and diagnostics again",
	);
	assert.match(
		suite,
		/::error::/,
		"the step no longer annotates the failing tests, so a truncated log hides them again",
	);
	/*
	 * The capture is only worth anything if something READS it: this arm is what
	 * turns a non-zero suite status into a red step when the summary says
	 * `fail 0` - the case the runner produces when it re-raises a signal death
	 * after a clean summary. Delete it and a suite that dies silently is green,
	 * which the round-1 review measured (step exit 0 for a suite that printed a
	 * clean summary and exited 1).
	 *
	 * Matched by the arm's OWN message, not by the `"$SUITE_RC" != "0"` test:
	 * the missing-summary arm inside the `-z "$PASS"` branch carries the same
	 * test, so the looser pin is satisfied by a body that has lost this arm
	 * entirely - which is the defect it exists to catch, one level down.
	 */
	assert.match(
		suite,
		/if \[ "\$SUITE_RC" != "0" \]; then\s*\n\s*echo "The desktop suite exited \$SUITE_RC while reporting/,
		"the arm that consumes the captured status is gone, so a suite that dies AFTER printing a clean summary leaves the step green",
	);
	assert.ok(
		blocks.some((block) => block.includes("git status --porcelain")),
		"the 'the run left the tree clean' assertion is gone",
	);
	// The suite left ci.yml, so `pnpm check-changed` runs the guard list for the
	// classified unit scope, never the whole suite.
	assert.deepEqual(JOB_COMMANDS.guards, ["pnpm test:guards"]);
	assert.equal(
		pkg.scripts["test:desktop"],
		"node scripts/desktop-test-inventory.mjs run",
	);
});

// ---------------------------------------------------------------------------
// A17b/A17c (UI) - the desktop step's guarantees, pinned by BEHAVIOUR
// ---------------------------------------------------------------------------

/*
 * A17's string pins say which shapes are IN the step; these say what those
 * shapes DO. They exist because round-1 review and QA each found a one-line edit
 * that left A17 green while restoring the whole defect - a pin that asserts the
 * PRESENCE of a string asserts nothing about the behaviour it enables - and
 * because the `set +e`/`set -e` pair this step used to carry could be dropped
 * without any pin noticing.
 *
 * So the step body is extracted from the workflow, run under `bash -e` (how
 * GitHub runs it) with a stub `pnpm`, and judged on what a reader actually gets:
 * the exit status, the line naming the suite's status, the echoed TAP summary,
 * the reason the step gave, and the annotations it emitted. A17c then applies the
 * mutations that remove the guarantee and asserts the outcome MOVES - a mutation
 * that still meets the expectation is a pin that does not hold what it claims to.
 */

/** The `test` job's desktop-suite step, exactly as the shell will read it. */
const DESKTOP_SHARD_COMMAND =
	'node scripts/desktop-test-shards.mjs run --head "$DESKTOP_REQUESTED_HEAD" --checkout "$CHECKOUT_SHA" --index "$DESKTOP_SHARD_INDEX" > /tmp/desktop-tests.log 2>&1 || SUITE_RC=$?';
function desktopStepBody(
	job = desktopJobs.test,
	shell = readFileSync(join(repoRoot, "scripts/desktop-suite-step.sh"), "utf8"),
) {
	assertCheckpointSteps(job);
	assert.equal(
		job.steps.find((step) => step.id === "desktop_launch").if,
		undefined,
		"the launch cannot become an unreachable ceremonial command",
	);
	const diagnosticPath =
		"${{ runner.temp }}/desktop-lifecycle-${{ matrix.shard }}.jsonl";
	for (const id of ["desktop_launch", "desktop_suite"])
		assert.equal(
			job.steps.find((step) => step.id === id).env
				.LOCAL_OPERATOR_UI_LANE_DIAGNOSTICS,
			diagnosticPath,
		);
	assert.equal(job.env.DESKTOP_SHARD_INDEX, "${{ matrix.shard }}");
	assert.equal(
		job.env.DESKTOP_REQUESTED_HEAD,
		"${{ github.event.pull_request.head.sha || github.sha }}",
	);
	const lines = shell.split(/\r?\n/).map((line) => line.trim());
	assert.deepEqual(
		lines.filter((line) =>
			/^node scripts\/desktop-test-shards\.mjs run\b/.test(line),
		),
		[DESKTOP_SHARD_COMMAND],
	);
	assert.deepEqual(
		lines.filter((line) => line.startsWith("CHECKOUT_SHA=")),
		["CHECKOUT_SHA=$(git rev-parse HEAD)"],
	);
	return shell;
}

function assertCheckpointUnitParity(commands, blocks) {
	const unit = "scripts/desktop-suite-checkpoints.test.mjs";
	const candidates = (values) =>
		values
			.flatMap((v) => v.split(/\r?\n/))
			.map((v) => v.trim())
			.filter(
				(v) => v.startsWith("node --test ") && v.split(/\s+/).includes(unit),
			);
	const local = candidates(commands);
	const actual = candidates(blocks);
	assert.equal(
		local.length,
		1,
		"checkpoint unit must occur in one local release-contract command",
	);
	assert.equal(
		actual.length,
		1,
		"checkpoint unit must occur in one actual workflow command, not comments/echo",
	);
	assert.equal(
		local[0],
		actual[0],
		"local checkpoint coverage must be the actual workflow command",
	);
	assert.equal(local[0].split(/\s+/).filter((v) => v === unit).length, 1);
}

/**
 * The suite step SUPERVISES the await rather than wrapping it: the await starts in
 * the background writing into the state directory, this shell owns the wall
 * clock, forwards its bytes by offset so TAP reaches the job log exactly once,
 * emits the census rows where a cancelled job can still see them, and reaps on
 * expiry. A `timeout` around a single `await` did not end this step in run
 * 124822720325 - the job was cancelled at its cap with no annotation and no
 * census - so the shape itself is the guarantee now, and these are its clauses.
 */
function assertSupervisingStep(run, state) {
	const awaitCommand =
		'node scripts/desktop-suite-checkpoints.mjs await "$state"';
	const lines = run.split("\n").map((line) => line.trim());
	const started = lines.filter((line) => line.includes(awaitCommand));
	assert.equal(started.length, 1, "exactly one desktop-suite invocation");
	assert.equal(
		run.split("desktop-suite-checkpoints.mjs await").length - 1,
		1,
		"no second await may hide anywhere in the step",
	);
	assert.ok(
		started[0].endsWith("&"),
		"the await must start in the background, or this shell has no stdout to report with",
	);
	assert.ok(
		run.includes(`state=${state}`),
		"the step must name the supervisor's state directory",
	);
	// The bound is this shell's own clock, and it must be the shipped 2400s.
	assert.ok(
		run.includes('bound="${DESKTOP_SUITE_BOUND_S:-2400}"'),
		"the step must own a 2400s bound",
	);
	assert.ok(
		/while kill -0 "\$await_pid"/u.test(run),
		"the loop must watch the await rather than block on it",
	);
	assert.ok(
		/\[ \$\(\(now - started\)\) -ge "\$bound" \]/u.test(run),
		"the loop must measure the wall clock against its own bound",
	);
	// TAP NO LONGER REACHES THE LOG BY REPLAY. A measured control withheld the
	// step's stdout reader and the supervisor still published `completed` in
	// 406ms while the shell blocked inside this forward and then exited 124 - so
	// the contract now forbids the forward rather than requiring it. A finite byte
	// count bounds quantity, not the wait for a consumer. The transcript is a file
	// the artifact step uploads; the job log carries receipts only.
	for (const forbidden of [
		"drain_await",
		"tail -c +$((offset + 1))",
		'head -c "$size" "$await_out"',
	])
		assert.ok(
			!run.includes(forbidden),
			`the step must not replay the await's transcript (${forbidden}): a reader that stops consuming must not be able to block the deadline check`,
		);
	assert.ok(
		run.includes(
			'echo "desktop suite: supervisor receipt status ${status} after',
		),
		"the console keeps one fixed-size receipt naming the verdict and where the transcript lives",
	);
	assert.ok(
		run.includes(
			'census_file="${LOCAL_OPERATOR_UI_KERNEL_CENSUS:-$state/kernel-census.jsonl}"',
		),
		"census discovery must use the path the writer was configured with: the state-directory glob found nothing, so healthy shards logged zero rows",
	);
	assert.ok(
		!run.includes('"$state"/kernel-census-'),
		"the obsolete state-directory census glob must be gone, not kept beside the real path",
	);
	assert.ok(
		run.includes("census: $row"),
		"census rows must go into the job log, where a cancelled job still has them",
	);
	// The receipt outranks the clock: expiry reaps and exits 124 only when the
	// supervisor has NOT receipted, so a run that finished as the bound fired is
	// not turned into a false failure.
	const grace = run.indexOf("for _ in 1 2 3 4 5");
	assert.ok(grace >= 0, "expiry must give the receipt a short bounded grace");
	assert.ok(
		run.indexOf('if kill -0 "$await_pid"') > grace,
		"the reaping branch must be guarded by the receipt check, not taken unconditionally",
	);
	// Expiry: reap what the launch published, stop the await, fail closed. The
	// slice ENDS at `exit 124`: a slice running to the end of the step would also
	// contain the normal path's reap and could not tell the two apart.
	const expiry = run.indexOf('if [ -n "$bound_hit" ]');
	assert.ok(expiry >= 0, "the bound must have its own branch");
	const expiryBody = run.slice(
		expiry,
		run.indexOf("exit 124") + "exit 124".length,
	);
	assert.ok(
		expiryBody.includes(
			'node scripts/desktop-suite-checkpoints.mjs reap "$state"',
		),
		"expiry must reap the recorded groups",
	);
	assert.ok(
		expiryBody.includes('kill -9 "$await_pid"'),
		"expiry must stop the await it gave up on",
	);
	assert.ok(
		expiryBody.includes("exit 124"),
		"expiry must fail the step closed",
	);
	// The verdict stays the supervisor's: the status is the awaited process's.
	assert.ok(
		run.includes('wait "$await_pid"'),
		"the verdict must come from the await, not from this loop",
	);
	assert.ok(
		run.indexOf("status=$?") > run.indexOf('wait "$await_pid"'),
		"the status must be captured after the await is waited on",
	);
	assert.equal(
		run.trimEnd().split("\n").pop().trim(),
		'exit "$status"',
		"the captured status must be the block's last statement, with nothing appended",
	);
	assert.deepEqual(
		lines.filter((line) => line.startsWith("exit ")),
		["exit 124", 'exit "$status"'],
		"the step may exit only at expiry (124) and with the verdict it was given",
	);
	return run;
}

function assertCheckpointSteps(job) {
	assert.equal(job["timeout-minutes"], 50);
	const steps = job.steps;
	const state = '"${{ runner.temp }}/desktop-supervisor-${{ matrix.shard }}"';
	const launch = steps.filter((s) => s.id === "desktop_launch");
	const final = steps.filter((s) => s.id === "desktop_suite");
	assert.equal(launch.length, 1);
	assert.equal(final.length, 1);
	assert.equal(final[0]["timeout-minutes"], 45);
	assert.equal(
		launch[0].run,
		`node scripts/desktop-suite-checkpoints.mjs launch ${state} scripts/desktop-suite-step.sh "$DESKTOP_SETUP_STARTED_MS"`,
	);
	/*
	 * The step must RETURN for the always() uploads to run, and a `timeout` around
	 * one `await` did not do that (run 124822720325 was cancelled at its cap with
	 * no annotation and no census). So the step supervises the await itself, and
	 * its guarantees are asserted on THAT text: one background invocation, a bound
	 * this shell reads off the wall clock, byte-offset TAP forwarding, the census
	 * in the log, reaping on expiry, and the verdict still the supervisor's. The
	 * mutants below prove the check rejects the defects it was written for rather
	 * than accepting anything that merely mentions the command.
	 */
	assertSupervisingStep(final[0].run, state);
	for (const mutant of [
		final[0].run.replace('bound="${DESKTOP_SUITE_BOUND_S:-2400}"', 'bound=""'),
		final[0].run.replace(
			'node scripts/desktop-suite-checkpoints.mjs await "$state"',
			'node scripts/desktop-suite-checkpoints.mjs await "$state"\nnode scripts/desktop-suite-checkpoints.mjs await "$state"',
		),
		final[0].run.replace('exit "$status"', "exit 0"),
		final[0].run.replace(
			'node scripts/desktop-suite-checkpoints.mjs reap "$state"',
			"true",
		),
		final[0].run.replace(
			'node scripts/desktop-suite-checkpoints.mjs await "$state" >"$await_out" 2>&1 &',
			'node scripts/desktop-suite-checkpoints.mjs await "$state" >"$await_out" 2>&1',
		),
		// Re-adding the replay, taking expiry unconditionally, and going back to the
		// state-directory census glob are the three regressions this step was just
		// repaired for; each must be rejected on its own.
		final[0].run.replace(
			'wait "$await_pid"',
			'head -c "$size" "$await_out"\nwait "$await_pid"',
		),
		final[0].run.replace(
			'if kill -0 "$await_pid" 2>/dev/null; then',
			"if true; then",
		),
		final[0].run.replace(
			'census_file="${LOCAL_OPERATOR_UI_KERNEL_CENSUS:-$state/kernel-census.jsonl}"',
			'for file in "$state"/kernel-census-*.jsonl; do :; done',
		),
	]) {
		assert.notEqual(
			mutant,
			final[0].run,
			"each step mutant must actually change the step",
		);
		assert.throws(
			() => assertSupervisingStep(mutant, state),
			"a step that drops the bound, doubles the await, swallows the status, stops reaping or blocks on the await must fail",
		);
	}
	const condition =
		"${{ always() && steps.desktop_launch.outcome == 'success' }}";
	assert.equal(final[0].if, condition);
	let previous = steps.indexOf(launch[0]);
	const names = new Set();
	for (const [label, ms] of [
		["early", 30000],
		["later", 180000],
	]) {
		const frozen = steps.filter(
			(s) => s.name === `Freeze ${label} desktop witness checkpoint`,
		);
		const upload = steps.filter(
			(s) => s.name === `Upload ${label} desktop witness checkpoint`,
		);
		assert.equal(frozen.length, 1);
		assert.equal(upload.length, 1);
		assert.equal(frozen[0].if, condition);
		assert.equal(upload[0].if, condition);
		const path = `\${{ runner.temp }}/desktop-checkpoint-${label}-\${{ matrix.shard }}.json`;
		assert.equal(
			frozen[0].run,
			`node scripts/desktop-suite-checkpoints.mjs checkpoint ${state} ${ms} "${path}"`,
		);
		assert.equal(upload[0].uses, "actions/upload-artifact@v4");
		assert.equal(upload[0].with.path, path);
		assert.equal(
			upload[0].with.name,
			`desktop-witness-${label}-\${{ github.run_id }}-\${{ github.run_attempt }}-shard-\${{ matrix.shard }}`,
		);
		assert.equal(upload[0].with["if-no-files-found"], "error");
		assert.ok(!names.has(upload[0].with.name));
		names.add(upload[0].with.name);
		assert.ok(steps.indexOf(frozen[0]) > previous);
		assert.ok(steps.indexOf(upload[0]) > steps.indexOf(frozen[0]));
		previous = steps.indexOf(upload[0]);
	}
	assert.ok(steps.indexOf(final[0]) > previous);
}

function assertProbeTransport(probe) {
	assert.deepEqual(Object.keys(probe.on), ["pull_request"]);
	assert.deepEqual(probe.permissions, { contents: "read" });
	assert.deepEqual(probe.on.pull_request.paths, [
		".github/workflows/desktop-checkpoint-probe.yml",
		".github/workflows/full-suite.yml",
		"scripts/desktop-suite-checkpoints*.mjs",
		"scripts/desktop-suite-step.sh",
		"scripts/desktop-test-lane-bound*.mjs",
		"scripts/run-desktop-tests.mjs",
	]);
	const job = probe.jobs.checkpoint_transport;
	assert.equal(job["timeout-minutes"], 3);
	const steps = job.steps;
	const launch = steps.find(
		(s) =>
			s.name === "Launch release-file subject with a hard original deadline",
	);
	assert.ok(launch.run.includes('while [[ ! -f "$SUBJECT_ROOT/release" ]]'));
	assert.ok(launch.run.includes("SECONDS >= 105"));
	assert.ok(launch.run.includes("durationMs: 105000"));
	const release = steps.find(
		(s) =>
			s.name ===
			"Release subject and await its verdict and exact-owned cleanup",
	);
	assert.equal(release.if, "${{ always() }}");
	assert.equal(
		release.run.trim(),
		'touch "$RUNNER_TEMP/release"\nnode scripts/desktop-suite-checkpoints.mjs await "$RUNNER_TEMP/probe"',
	);
	const uploads = steps.filter((s) => s.uses === "actions/upload-artifact@v4");
	const downloads = steps.filter(
		(s) => s.uses === "actions/download-artifact@v4",
	);
	assert.equal(uploads.length, 2);
	assert.equal(downloads.length, 2);
	for (const [i, label] of ["early", "later"].entries()) {
		const name = `witness-probe-${label}-\${{ github.run_id }}-\${{ github.run_attempt }}`;
		assert.equal(uploads[i].with.name, name);
		assert.equal(downloads[i].with.name, name);
		assert.equal(
			uploads[i].with.path,
			`\${{ runner.temp }}/probe-${label}.json`,
		);
		assert.equal(
			downloads[i].with.path,
			`\${{ runner.temp }}/downloaded-${label}`,
		);
		const proof = steps[steps.indexOf(downloads[i]) + 1];
		const lines = proof.run.trim().split("\n");
		assert.equal(
			lines[0],
			`cmp "$RUNNER_TEMP/probe-${label}.json" "$RUNNER_TEMP/downloaded-${label}/probe-${label}.json"`,
		);
		assert.equal(lines[1], 'test ! -f "$RUNNER_TEMP/probe/terminal.json"');
		assert.equal(lines[2], 'test ! -f "$RUNNER_TEMP/release"');
		assert.ok(
			proof.run.includes(
				label === "early"
					? "live.sequence"
					: "later.witness.sequence <= early.witness.sequence",
			),
		);
		assert.ok(steps.indexOf(downloads[i]) > steps.indexOf(uploads[i]));
		assert.ok(steps.indexOf(proof) < steps.indexOf(release));
	}
}

test("A17probe: PR transport proof downloads bytes while a watchdog-owned subject is blocked", () => {
	const probe = load(
		readFileSync(
			join(repoRoot, ".github/workflows/desktop-checkpoint-probe.yml"),
			"utf8",
		),
	);
	assertProbeTransport(probe);
	for (const mutate of [
		(p) => {
			p.on = { workflow_dispatch: {} };
		},
		(p) => {
			p.jobs.checkpoint_transport.steps =
				p.jobs.checkpoint_transport.steps.filter(
					(s) => s.uses !== "actions/download-artifact@v4",
				);
		},
		(p) => {
			p.jobs.checkpoint_transport.steps.find(
				(s) =>
					s.name ===
					"Compare transported early bytes and witness progress before release",
			).run = "true";
		},
		(p) => {
			p.jobs.checkpoint_transport["timeout-minutes"] = 4;
		},
		(p) => {
			const steps = p.jobs.checkpoint_transport.steps;
			const release = steps.pop();
			steps.unshift(release);
		},
	]) {
		const bad = structuredClone(probe);
		mutate(bad);
		assert.throws(() => assertProbeTransport(bad));
	}
});

test("A17e: checkpoint orchestration preserves shell bytes and fail-closed ordering", () => {
	// R13 reviewed the direct-capture convergence from main's #1572 lineage.
	// Byte proof: git diff a002e2596ee6..0cde76f4073 -- scripts/desktop-suite-step.sh
	// Only capture plus its explanatory comments changed; keep every guard pinned.
	assert.equal(
		createHash("sha256").update(desktopStepBody()).digest("hex"),
		"64523231536a4f11fb28489571435f56f5c8cb8233ebe9f27cd7eeacfa06d2a6",
	);
	assertCheckpointSteps(desktopJobs.test);
	for (const mutate of [
		(j) => {
			j.steps = j.steps.filter(
				(s) => s.name !== "Upload early desktop witness checkpoint",
			);
		},
		(j) => {
			j.steps.push(
				j.steps.find(
					(s) => s.name === "Freeze later desktop witness checkpoint",
				),
			);
		},
		(j) => {
			const i = j.steps.findIndex((s) => s.id === "desktop_suite");
			const [s] = j.steps.splice(i, 1);
			j.steps.unshift(s);
		},
		(j) => {
			j["timeout-minutes"] = 55;
		},
		(j) => {
			j.steps.find((s) => s.id === "desktop_suite").run += " || true";
		},
		(j) => {
			j.steps.find(
				(s) => s.name === "Upload early desktop witness checkpoint",
			).with.path = "/tmp/desktop-tests.log";
		},
	]) {
		const bad = structuredClone(desktopJobs.test);
		mutate(bad);
		assert.throws(() => assertCheckpointSteps(bad));
	}
});

/**
 * Run an extracted step body the way GitHub does - `bash -e` over the step's own
 * text - against a synthetic suite log, and hand back its status and output.
 *
 * The body runs UNCHANGED except for one literal: its `/tmp/desktop-tests.log`
 * (a fixed path every runner on this fleet shares) is rewritten to a file under
 * this case's scratch directory. Nothing else is edited, because asserting
 * against a hand-written paraphrase of the step is how a pin ends up testing the
 * paraphrase instead of the step.
 *
 * The stub `node` writes the synthetic log to the same output the real suite
 * writes to and exits with the status the scenario names, so direct capture
 * and status propagation are exercised rather than simulated.
 */
function runDesktopStep(body, scenario) {
	const dir = realpathSync(
		mkdtempSync(join(tmpdir(), "ci-scope-desktop-step-")),
	);
	const bin = join(dir, "bin");
	mkdirSync(bin, { recursive: true });
	const synthetic = join(dir, "synthetic.log");
	writeFileSync(synthetic, scenario.log);
	const stub = join(bin, "node");
	writeFileSync(
		stub,
		[
			"#!/usr/bin/env bash",
			// Mode-aware, because the step now starts `await` in the background and
			// calls `reap` in its failure arm. Only `await` is the subject whose
			// output stands in for the suite's; a `reap` that echoed the same log
			// would make a duplicated TAP line indistinguishable from forwarded bytes.
			'case "$2" in',
			"  reap)",
			// The step's failure arm reaps by reading the state directory; only the
			// subject prints the suite's output, so a reap can never contribute a
			// duplicated TAP line.
			"    echo '{\"receipts\":[]}'",
			"    ;;",
			"  *)",
			'    cat "$CI_SCOPE_STUB_LOG"',
			'    printf "%s" "$CI_SCOPE_STUB_STDERR" >&2',
			'    exit "$CI_SCOPE_STUB_RC"',
			"    ;;",
			"esac",
			"exit 0",
			"",
		].join("\n"),
	);
	chmodSync(stub, 0o755);
	// A17 exercises diagnostics, not Git or the planner. Exact synthetic SHA
	// prevents a real git/keychain lookup under a fixture's environment.
	const gitStub = join(bin, "git");
	writeFileSync(
		gitStub,
		"#!/bin/sh\nprintf '%s\\n' aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n",
	);
	chmodSync(gitStub, 0o755);
	const script = join(dir, "step.sh");
	const state = join(dir, "desktop-supervisor-0");
	mkdirSync(state, { recursive: true });
	writeFileSync(
		script,
		body
			.replaceAll("/tmp/desktop-tests.log", join(dir, "desktop-tests.log"))
			// The step's state directory is a real directory here, because the step
			// now redirects the await's output into it and reaps by reading it.
			.replaceAll("${{ runner.temp }}", dir)
			.replaceAll("${{ matrix.shard }}", "0"),
	);
	const result = spawnSync("bash", ["-e", script], {
		cwd: dir,
		encoding: "utf8",
		env: {
			PATH: `${bin}:${process.env.PATH}`,
			HOME: process.env.HOME,
			// Namespaced so the step cannot shadow them: bash keeps the export
			// attribute when a variable that is already in the environment is
			// reassigned, so a stub reading `SUITE_RC` would have read the step's
			// own `SUITE_RC=0` and exited green for every case.
			GITHUB_OUTPUT: join(dir, "step-output"),
			DESKTOP_REQUESTED_HEAD: "a".repeat(40),
			DESKTOP_SHARD_INDEX: "0",
			CI_SCOPE_STUB_LOG: synthetic,
			CI_SCOPE_STUB_STDERR: scenario.stderr ?? "",
			CI_SCOPE_STUB_RC: String(scenario.suiteRc),
		},
	});
	return {
		dir,
		status: result.status,
		stdout: result.stdout ?? "",
		stderr: result.stderr ?? "",
	};
}

/**
 * What the pin judges, as data rather than a chain of assertions - so the
 * MUTATION test can compare a mutated body against the same expectation the
 * shipped body has to meet, and a difference is reported as a difference.
 *
 * Only the step's OWN diagnostics are here. The TAP summary is deliberately NOT
 * one of them: `tee` already puts the suite's own summary on the step's stdout,
 * so an assertion on it would pass whether or not the step echoed it again - it
 * would advertise a guarantee it cannot see.
 */
function desktopOutcome(run) {
	const lines = run.stdout.split("\n");
	const first = (test) => lines.find(test) ?? null;
	return {
		status: run.status,
		statusLine: first((line) => line.startsWith("desktop suite: rc=")),
		notOk: first((line) => line.startsWith("desktop suite: not-ok lines=")),
		exitReason: first((line) =>
			/^(The desktop suite exited|Desktop suite reported)/.test(line),
		),
		annotations: lines.filter((line) => line.startsWith("::error::")),
	};
}

const GREEN_LOG = [
	"# tests 4597",
	"# pass 4548",
	"# fail 0",
	"# skipped 49",
	"",
].join("\n");
const PASSING_ONE = "ok 1 - a passing test";
/** Two failures, so the annotation loop repeats and the escaping is visible. */
const RED_FAILURES = [
	"not ok 1599 - the operator's report: an ADOPTED daemon that reloads in place never re-discovers",
	"not ok 1600 - a second failure whose name carries 100% of a percent sign",
];
const RED_LOG = [
	PASSING_ONE,
	...RED_FAILURES,
	"# tests 4597",
	"# pass 4547",
	"# fail 2",
	"# skipped 49",
	"",
].join("\n");
/** No TAP summary at all: the run died mid-flight, the shape that started this. */
const TRUNCATED_LOG = [PASSING_ONE, ""].join("\n");
/** More failures than the annotation surface keeps, so the cap is observable. */
const MANY_FAILURES = Array.from(
	{ length: 12 },
	(_, index) => `not ok 200${index} - failure number ${index}`,
);
const MANY_FAILURES_LOG = [
	...MANY_FAILURES,
	"# tests 4597",
	"# pass 4585",
	"# fail 12",
	"# skipped 49",
	"",
].join("\n");

/*
 * One scenario per shape the step has to survive, with the outcome a reader is
 * owed for each. The mutations in A17c name the scenario whose expectation they
 * break, because a mutation only shows in the case that exercises the arm it
 * removes - deleting the status arm, for instance, changes nothing about a run
 * whose summary already says `fail 2`.
 */
const DESKTOP_SCENARIOS = {
	green: {
		log: GREEN_LOG,
		suiteRc: 0,
		expected: {
			status: 0,
			statusLine: "desktop suite: rc=0 pass=4548 fail=0",
			notOk: "desktop suite: not-ok lines=0; annotating the first 10",
			exitReason: null,
			annotations: [],
		},
	},
	red: {
		log: RED_LOG,
		suiteRc: 1,
		expected: {
			status: 1,
			statusLine: "desktop suite: rc=1 pass=4547 fail=2",
			notOk: "desktop suite: not-ok lines=2; annotating the first 10",
			exitReason: "Desktop suite reported 2 failing tests.",
			annotations: [
				`::error::${RED_FAILURES[0]}`,
				// The runner escapes `%` in a workflow command; unescaped, this
				// annotation is malformed and the runner drops it.
				`::error::${RED_FAILURES[1].replaceAll("%", "%25")}`,
			],
		},
	},
	rcOnly: {
		log: GREEN_LOG,
		suiteRc: 1,
		expected: {
			status: 1,
			statusLine: "desktop suite: rc=1 pass=4548 fail=0",
			notOk: "desktop suite: not-ok lines=0; annotating the first 10",
			exitReason:
				"The desktop suite exited 1 while reporting pass=4548 fail=0.",
			annotations: [],
		},
	},
	truncated: {
		log: TRUNCATED_LOG,
		suiteRc: 1,
		expected: {
			status: 1,
			statusLine: "desktop suite: rc=1 pass= fail=",
			notOk: "desktop suite: not-ok lines=0; annotating the first 10",
			// Naming the missing summary, not a coverage problem: the suite EXITED
			// non-zero, so it ran - it did not lose its tests.
			exitReason: "The desktop suite exited 1 without printing a TAP summary.",
			annotations: [],
		},
	},
	manyFailures: {
		log: MANY_FAILURES_LOG,
		suiteRc: 1,
		expected: {
			status: 1,
			statusLine: "desktop suite: rc=1 pass=4585 fail=12",
			notOk: "desktop suite: not-ok lines=12; annotating the first 10",
			exitReason: "Desktop suite reported 12 failing tests.",
			// The cap and the head agree, and the count beside them names the two
			// that are NOT annotated - so an 11th failure is still traceable.
			annotations: MANY_FAILURES.slice(0, 10).map((line) => `::error::${line}`),
		},
	},
};

/**
 * The mutations that remove the guarantee. Every one of them was measured -
 * round-1 review and QA each found at least one that every string pin in A17
 * still matched - so they are re-run here rather than asserted to be caught by
 * hand: a mutation that still meets the expectation fails this test.
 */
const GUARANTEE_MUTATIONS = [
	{
		name: "the step is restored to `main`'s shape (no capture, no status arm)",
		what: "the entire original defect: a red suite dies at its pipeline with no status line, no summary and no annotation - the shape the fleet misdiagnosed as a hang",
		scenario: "red",
		apply: (body) =>
			body
				.replace("SUITE_RC=0\n", "")
				.replace("|| SUITE_RC=$?", "")
				.replace(
					/\n *if \[ "\$SUITE_RC" != "0" \]; then *\n *echo "The desktop suite exited \$SUITE_RC while reporting[\s\S]*?\n *fi/,
					"",
				),
	},
	{
		name: "the arm that consumes the captured status is deleted",
		what: "a suite that prints a clean summary and then exits non-zero reads as green",
		scenario: "rcOnly",
		// Anchored on the arm's own message, because the missing-summary arm
		// inside the `-z "$PASS"` branch carries the same `"$SUITE_RC" != "0"`
		// test - a looser pattern deletes THAT one and the mutation never lands.
		apply: (body) =>
			body.replace(
				/\n *if \[ "\$SUITE_RC" != "0" \]; then *\n *echo "The desktop suite exited \$SUITE_RC while reporting[\s\S]*?\n *fi/,
				"",
			),
	},
	{
		name: "the diagnostics are moved below the `exit 1` arms",
		what: "a red run exits before the status line, the summary or any annotation is emitted",
		scenario: "red",
		apply: moveDiagnosticsBelowTheExits,
	},
	{
		name: "the annotation echo is dropped",
		what: "the failing tests are back to being log-only, which is the defect",
		scenario: "red",
		apply: (body) => body.replace('echo "::error::$line"', 'echo "$line"'),
	},
	{
		name: "the workflow-command escaping is dropped",
		what: "a test name carrying `%` renders as a malformed annotation",
		scenario: "red",
		apply: (body) => body.replace("line=${line//%/%25}\n", ""),
	},
	{
		name: "the annotation head goes back over the platform's cap",
		what: "failures 11 and 12 are asked for and silently dropped, with nothing naming them",
		scenario: "manyFailures",
		apply: (body) => body.replace('head -n "$ANNOTATION_CAP"', "head -20"),
	},
];

/**
 * The QA mutation: everything the step SAYS about the suite moved BELOW the
 * `exit 1` arms, where a red run never reaches it. It restores the defect by a
 * different edit than deleting the emits, which is why it is run rather than
 * reasoned about.
 */
function moveDiagnosticsBelowTheExits(body) {
	const lines = body.split("\n");
	const first = lines.findIndex((line) =>
		line.startsWith('echo "desktop suite: rc='),
	);
	const last = lines.findIndex((line) => line.includes("^not ok "));
	assert.ok(
		first > 0 && last > first,
		"the step no longer emits its diagnostics where this mutation expects them",
	);
	const moved = lines.splice(first, last - first + 1);
	return [...lines, ...moved].join("\n");
}

test("A17: payload output is captured without streaming and the later guard names it", () => {
	// The measured outage involved two 14.62 MiB lines. Keep that scale here:
	// a small fixture would not exercise the failure mode that defeated tee.
	const payload = `# at data:text/javascript;base64,${"A".repeat(15 * 1024 * 1024)}`;
	const run = runDesktopStep(desktopStepBody(), {
		log: `${payload}\n# tests 60\n# pass 60\n# fail 0\n`,
		suiteRc: 0,
	});
	try {
		assert.equal(run.status, 0, run.stdout + run.stderr);
		assert.ok(run.stdout.length < 4096, "payload leaked into the Actions log");
		assert.match(run.stdout, /# pass 60/);
		const scan = spawnSync(
			process.execPath,
			[
				join(repoRoot, "scripts/ci-log-guard.mjs"),
				"check",
				join(run.dir, "desktop-tests.log"),
				"--max-line-bytes",
				"1048576",
			],
			{ encoding: "utf8", timeout: 10000 },
		);
		assert.equal(scan.status, 1, scan.stdout + scan.stderr);
		assert.match(scan.stdout + scan.stderr, /payload|line/i);
	} finally {
		rmSync(run.dir, { recursive: true, force: true });
	}
});

test("A17b: the desktop step is red, and names the red test, on every red shape", () => {
	const body = desktopStepBody();
	const scratch = [];
	try {
		for (const [name, scenario] of Object.entries(DESKTOP_SCENARIOS)) {
			const run = runDesktopStep(body, scenario);
			scratch.push(run.dir);
			assert.deepEqual(
				desktopOutcome(run),
				scenario.expected,
				`the '${name}' case: step stderr was ${JSON.stringify(run.stderr)}`,
			);
		}
	} finally {
		for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
	}
});

/**
 * The log reader can omit the middle of a large job while retaining cleanup.
 * A failing suite therefore needs its COMPLETE tee file as a separate artifact,
 * not a tail that can drop the assertion or a second execution for diagnostics.
 */
const DESKTOP_LIFECYCLE_PATH =
	"${{ runner.temp }}/desktop-lifecycle-${{ matrix.shard }}.jsonl";
/**
 * The supervisor's state directory, and the lifecycle files inside it that the
 * transcript artifact must carry. The step no longer replays that transcript into
 * the job console (the replay could block on a reader that stopped consuming and
 * turn a completed run into a 124), so these files are the WHOLE of the evidence
 * for what the supervisor saw - on a green run as much as a red one.
 */
/**
 * The supervisor's state directory, and the lifecycle files inside it that the
 * transcript artifact must carry. The step no longer replays that transcript into
 * the job console (the replay could block on a reader that stopped consuming and
 * turn a completed run into a 124), so these files are the WHOLE of the evidence
 * for what the supervisor saw - on a green run as much as a red one.
 */
const DESKTOP_SUPERVISOR_DIR =
	"${{ runner.temp }}/desktop-supervisor-${{ matrix.shard }}";
/** The only value shapes `parseOverride` honours: a whole number above zero, with
 * no leading zero and nothing after it. Module scope so the contract below cannot
 * recompile it per case (biome's `useTopLevelRegex`). */
const POSITIVE_WORKERS = /^[1-9]\d*$/;
const OVERRIDE_IGNORED = /positive whole number/;
const OVERRIDE_OFF_THE_SUITE = /never reach the suite/;
const GOVERNOR_BYPASSED = /bypasses the governor/;

/**
 * The desktop suite's worker width, and the one supported way to pin it.
 *
 * `LOCAL_OPERATOR_UI_TEST_CONCURRENCY` is the governor's OWN override, so a
 * diagnostic run can pin the pool without adding a second knob; it is OPTIONAL,
 * and absent it changes nothing. When the workflow does set one it has to be a
 * value that actually lands, because a switch that reads as set while the suite
 * runs at its default width is worse than no switch: the log looks like a
 * controlled experiment and the run is not one.
 *
 * Three shapes lose the value silently, and all three are rejected here:
 *
 *   1. it is set on `desktop_suite`, the await step. The suite is spawned by the
 *      supervisor that `desktop_launch` starts and inherits THAT step's
 *      environment; the await step's env reaches nothing that runs a test.
 *   2. the value is not a positive whole number in the spelling the governor
 *      accepts - `parseOverride` refuses `0`, `01`, `1x` and warns, then takes
 *      the governed path, so the run is uncapped by the value someone believes
 *      they set.
 *   3. the runner is handed an explicit `--test-concurrency`, in the step shell
 *      or in the shard runner that calls it. That bypasses the governor, which
 *      leaves the variable dead.
 */
function assertDesktopConcurrencyOverride(job, shell) {
	const launch = job.steps.find((step) => step.id === "desktop_launch");
	const suite = job.steps.find((step) => step.id === "desktop_suite");
	const launchValue = launch.env?.[OVERRIDE_ENV];
	// Job-level env is inherited by every step, so it is a legitimate carrier.
	const raw = launchValue ?? job.env?.[OVERRIDE_ENV];
	if (raw === undefined) {
		assert.equal(
			suite.env?.[OVERRIDE_ENV],
			undefined,
			`${OVERRIDE_ENV} on the desktop_suite step would never reach the suite, so a run that set it there would look pinned and not be`,
		);
		return;
	}
	// The governor trims and then requires the canonical spelling of a whole
	// number, so the contract has to accept exactly what it accepts - no stricter
	// (a trailing space is honoured) and no looser (a leading zero is ignored).
	assert.match(
		String(raw).trim(),
		POSITIVE_WORKERS,
		`${OVERRIDE_ENV}=${JSON.stringify(raw)} is not a positive whole number the governor honours; it is ignored rather than applied`,
	);
	assert.equal(
		suite.env?.[OVERRIDE_ENV],
		undefined,
		`${OVERRIDE_ENV} on the desktop_suite step is a no-op: only the launch step's environment reaches the suite`,
	);
	for (const [where, text] of [
		["the launch step", launch.run],
		["scripts/desktop-suite-step.sh", shell],
		[
			"scripts/desktop-test-shards.mjs",
			readFileSync(join(repoRoot, "scripts/desktop-test-shards.mjs"), "utf8"),
		],
	])
		assert.ok(
			!text.includes("--test-concurrency"),
			`${where} passes --test-concurrency explicitly, which bypasses the governor and leaves ${OVERRIDE_ENV} ignored`,
		);
}
function assertDesktopDiagnosticArtifactPaths(path) {
	assert.equal(typeof path, "string");
	// upload-artifact consumes newline-delimited paths, not substrings or a
	// shell expression. Exact list equality retains both required files and
	// rejects duplicates, wrong directories, globs, and same-line concatenation.
	const paths = path
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
	assert.deepEqual(
		paths.sort(),
		[
			"/tmp/desktop-tests.log",
			"/tmp/desktop-test-diagnostics.jsonl",
			DESKTOP_LIFECYCLE_PATH,
			`${DESKTOP_SUPERVISOR_DIR}/console.log`,
			`${DESKTOP_SUPERVISOR_DIR}/await.out`,
			`${DESKTOP_SUPERVISOR_DIR}/terminal.json`,
			`${DESKTOP_SUPERVISOR_DIR}/supervisor.log`,
		].sort(),
	);
}

test("A17d: a desktop run keeps its full transcript as an artifact, green or red", () => {
	const suite = desktopJobs.test.steps.find(
		(step) => step.id === "desktop_suite",
	);
	assert.ok(
		suite,
		"the artifact condition needs the actual suite step outcome",
	);
	const artifact = desktopJobs.test.steps.find(
		(step) => step.name === "Upload desktop suite transcript",
	);
	assert.ok(artifact, "the suite's transcript has no artifact");
	// NOT failure-only any more: the step's console replay is gone, so a GREEN
	// run's transcript exists only here - and a green run's transcript is the
	// baseline a later hang is compared against. `skipped` still excludes it,
	// because a suite that never launched has no transcript to upload and the
	// step's `if-no-files-found: error` would redden the job for it.
	assert.equal(
		artifact.if,
		"${{ always() && steps.desktop_suite.outcome != 'skipped' }}",
	);
	assert.equal(artifact.uses, "actions/upload-artifact@v4");
	assertDesktopDiagnosticArtifactPaths(artifact.with.path);
	assert.equal(
		suite.env.LOCAL_OPERATOR_UI_LANE_DIAGNOSTICS,
		DESKTOP_LIFECYCLE_PATH,
	);
	// The census reader has to look where the writer was told to write, or the
	// inline rows are empty on every healthy shard while the artifact holds them.
	assert.equal(
		suite.env.LOCAL_OPERATOR_UI_KERNEL_CENSUS,
		"${{ runner.temp }}/kernel-census-${{ matrix.shard }}.jsonl",
		"the step must be handed the same census path as the launch step",
	);
	assert.equal(
		artifact.with.path.includes(suite.env.LOCAL_OPERATOR_UI_KERNEL_CENSUS),
		false,
		"the census is collected by its own always() upload, not silently added twice",
	);
	// Mutants prove this is a structural contract over the WHOLE list, not a
	// substring check that accidentally accepts omission or a path elsewhere.
	for (const bad of [
		"/tmp/desktop-tests.log",
		DESKTOP_LIFECYCLE_PATH,
		`/tmp/wrong-desktop-tests.log\n${DESKTOP_LIFECYCLE_PATH}`,
		`/tmp/desktop-tests.log\n${DESKTOP_LIFECYCLE_PATH}`,
		`/tmp/desktop-tests.log ${DESKTOP_LIFECYCLE_PATH}`,
		`/tmp/desktop-tests.log\n${DESKTOP_LIFECYCLE_PATH}\n/tmp/desktop-tests.log`,
		`/tmp/desktop-tests.log\n${DESKTOP_LIFECYCLE_PATH}\n${DESKTOP_SUPERVISOR_DIR}/console.log`,
		artifact.with.path.replace(`${DESKTOP_SUPERVISOR_DIR}/terminal.json\n`, ""),
	])
		assert.throws(
			() => assertDesktopDiagnosticArtifactPaths(bad),
			`${JSON.stringify(bad)} must not satisfy the transcript contract`,
		);
	// Both diagnostic streams must survive convergence; the exact union above
	// rejects omitted, duplicate or wildcarded receipts from either lineage.
	assertDesktopDiagnosticArtifactPaths(artifact.with.path);
	const launch = desktopJobs.test.steps.find(
		(step) => step.id === "desktop_launch",
	);
	assert.equal(String(launch.env.DESKTOP_TEST_DEADLINE_MS), "2400000");
	assert.equal(
		launch.env.DESKTOP_TEST_DIAGNOSTICS,
		"/tmp/desktop-test-diagnostics.jsonl",
	);
	assert.equal(String(suite.env.DESKTOP_TEST_DEADLINE_MS), "2400000");
	assert.equal(
		suite.env.DESKTOP_TEST_DIAGNOSTICS,
		"/tmp/desktop-test-diagnostics.jsonl",
	);
	assert.equal(artifact.with["retention-days"], 7);
	assert.equal(artifact.with["if-no-files-found"], "error");
	assert.ok(
		desktopJobs.test.steps.indexOf(artifact) >
			desktopJobs.test.steps.indexOf(suite),
	);
	assert.match(artifact.with.name, /github\.run_id/);
	assert.match(artifact.with.name, /github\.run_attempt/);
	assert.match(artifact.with.name, /shard-\$\{\{ matrix\.shard \}\}/);
	// Exercise the unchanged REAL shell body with an intentionally failed
	// synthetic suite. Byte equality catches a tail-only or dropped stderr log.
	const scenario = {
		log: `${RED_LOG}\n${"diagnostic body\n".repeat(200)}last stdout evidence\n`,
		stderr: "last stderr evidence\n",
		suiteRc: 23,
	};
	const run = runDesktopStep(desktopStepBody(), scenario);
	try {
		assert.equal(run.status, 1);
		assert.equal(
			readFileSync(join(run.dir, "desktop-tests.log"), "utf8"),
			scenario.log + scenario.stderr,
		);
		assert.match(run.stdout, /desktop suite: rc=23 pass=4547 fail=2/);
	} finally {
		rmSync(run.dir, { recursive: true, force: true });
	}
});

test("the desktop concurrency switch is honoured where it is set, or absent", () => {
	const shell = readFileSync(
		join(repoRoot, "scripts/desktop-suite-step.sh"),
		"utf8",
	);
	// The LIVE workflow is the subject first: whatever the diagnostic experiment
	// does today has to pass its own gate.
	assertDesktopConcurrencyOverride(desktopJobs.test, shell);

	const launchEnv = (job) =>
		job.steps.find((step) => step.id === "desktop_launch").env;
	const withLaunchValue = (value) => {
		const job = structuredClone(desktopJobs.test);
		const env = launchEnv(job);
		if (value === undefined) delete env[OVERRIDE_ENV];
		else env[OVERRIDE_ENV] = value;
		return job;
	};

	// OFF is a real shape and must stay legal: the switch exists for one
	// experiment and the tree is expected to lose it again. The whitespace case is
	// here because the governor TRIMS before parsing, so ` 1` is honoured rather
	// than ignored and rejecting it would be a contract that disagrees with the
	// code it guards.
	for (const value of [undefined, "1", "3", "12", " 1"])
		assertDesktopConcurrencyOverride(withLaunchValue(value), shell);

	// Job-level env reaches the launch too, so it is a legal carrier.
	const jobLevel = withLaunchValue(undefined);
	jobLevel.env[OVERRIDE_ENV] = "1";
	assertDesktopConcurrencyOverride(jobLevel, shell);

	// Every shape whose value the governor would IGNORE, and which would
	// therefore leave a log that looks like a controlled experiment while the pool
	// ran at its default width.
	for (const value of ["", "0", "01", "1x", "0x1"])
		assert.throws(
			() => assertDesktopConcurrencyOverride(withLaunchValue(value), shell),
			OVERRIDE_IGNORED,
			`${JSON.stringify(value)} is ignored by the governor, not honoured`,
		);

	// The step that READS as set but reaches nothing that runs tests.
	const suiteOnly = withLaunchValue(undefined);
	suiteOnly.steps.find((step) => step.id === "desktop_suite").env[
		OVERRIDE_ENV
	] = "1";
	assert.throws(
		() => assertDesktopConcurrencyOverride(suiteOnly, shell),
		OVERRIDE_OFF_THE_SUITE,
	);

	// An explicit flag bypasses the governor outright, which makes the variable
	// dead rather than wrong - the silent failure this whole assertion exists for.
	for (const mutated of [
		`${shell}\n# --test-concurrency=1\n`,
		`${readFileSync(join(repoRoot, "scripts/desktop-test-shards.mjs"), "utf8")}\n// --test-concurrency=1\n`,
	])
		assert.throws(
			() => assertDesktopConcurrencyOverride(withLaunchValue("1"), mutated),
			GOVERNOR_BYPASSED,
		);
});

test("A17c: every mutation that removes the guarantee changes the outcome", () => {
	const body = desktopStepBody();
	const scratch = [];
	try {
		for (const mutation of GUARANTEE_MUTATIONS) {
			const mutated = mutation.apply(body);
			assert.notEqual(
				mutated,
				body,
				`${mutation.name}: the mutation no longer applies to the step body - fix the mutation, not this assertion`,
			);
			const scenario = DESKTOP_SCENARIOS[mutation.scenario];
			assert.ok(scenario, `unknown scenario '${mutation.scenario}'`);
			const run = runDesktopStep(mutated, scenario);
			scratch.push(run.dir);
			assert.notDeepEqual(
				desktopOutcome(run),
				scenario.expected,
				`${mutation.name} still satisfies the pin on the '${mutation.scenario}' case: it removes the guarantee (${mutation.what}) while the pin stays green`,
			);
		}
	} finally {
		for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------------------
// A18 (UI) - the local command and CI share the module, and this suite is
//             wired into BOTH of the places that run it
// ---------------------------------------------------------------------------

/*
 * Defect: this suite itself becoming a guard nothing runs - the failure mode
 * every other file in this tree names. It rides in the `check-types` job's
 * release-contract step AND in `test:desktop`, and `scripts/test-inventory.
 * test.mjs` refuses a test file that is in neither.
 * Mutation: drop it from the release-contract step; or from `test:desktop`.
 */
test("A18: this suite is wired into a CI step and the desktop list", () => {
	const contracts = runBlocks("release-contracts").join("\n");
	assert.ok(
		contracts.includes("scripts/ci-scope.test.mjs"),
		"the release-contract step does not run this suite, so nothing would notice it becoming a guard nothing runs",
	);
	assert.ok(
		discoverDesktopTests(repoRoot).includes("scripts/ci-scope.test.mjs"),
		"the derived `test:desktop` inventory does not include this suite (is it in EXEMPT?)",
	);
	assert.ok(
		contracts.includes("node scripts/check-build-env.mjs"),
		"the release-contract step lost the build-environment contract this suite reads the workflow for",
	);
	// Path-scoped fail-open verification for release_contracts:
	assert.equal(
		classify(["src/renderer/src/features/chat/chat-page.tsx"])
			.release_contracts,
		false,
		"ordinary renderer UI changes skip the 60s release-contract suite",
	);
	assert.equal(
		classify([".github/workflows/ci.yml"]).release_contracts,
		true,
		"workflow edits always run release contracts",
	);
	assert.equal(
		classify(["scripts/ci-scope.mjs"]).release_contracts,
		true,
		"classifier edits always run release contracts",
	);
	for (const lockstep of [
		"scripts/check-evidence.mjs",
		"scripts/fixtures/condense.parity.manifest.json",
	]) {
		assert.equal(
			classify([lockstep]).release_contracts,
			true,
			`${lockstep} is pinned in lockstep by ci-scope.test.mjs and must trigger release_contracts`,
		);
	}
	assert.equal(
		classify(["some-new-root-config.toml"]).release_contracts,
		true,
		"unrecognised paths fail open to run release contracts",
	);
	assert.equal(
		classify(["scripts/ci-scope.mjs"]).rust_companion,
		false,
		"non-Rust script edits skip compiling/testing the Rust companion crate",
	);
	assert.equal(
		classify(["native/computer/rust/src/main.rs"]).rust_companion,
		true,
		"Rust companion edits trigger rust_companion",
	);
	assert.equal(
		classify([".github/workflows/ci.yml"]).rust_companion,
		true,
		"workflow edits always run rust_companion",
	);
	// Defect (PR #2181 round 1, BLOCKER-1): any workflow job that uses
	// `sparse-checkout` AND runs `pnpm install` must check out every patch
	// path declared in package.json `pnpm.patchedDependencies` (pnpm reads
	// patches even under `--ignore-scripts`).
	const patchedPaths = Object.values(pkg.pnpm?.patchedDependencies ?? {});
	assert.ok(
		patchedPaths.length > 0,
		"expected patchedDependencies in package.json",
	);
	const workflowDir = join(repoRoot, ".github", "workflows");
	for (const file of readdirSync(workflowDir).filter((f) =>
		f.endsWith(".yml"),
	)) {
		const wf = load(readFileSync(join(workflowDir, file), "utf8"));
		for (const [jobName, job] of Object.entries(wf.jobs ?? {})) {
			const jobSteps = job.steps ?? [];
			const installsPnpm = jobSteps.some(
				(s) => typeof s.run === "string" && /\bpnpm\s+install\b/.test(s.run),
			);
			if (!installsPnpm) continue;
			for (const s of jobSteps) {
				const sparse = s.with?.["sparse-checkout"];
				if (typeof sparse !== "string") continue;
				const entries = sparse
					.split(/\r?\n/)
					.map((l) => l.trim().replace(/\/+$/, ""))
					.filter(Boolean);
				for (const patchPath of patchedPaths) {
					const topDir = patchPath.split("/")[0];
					assert.ok(
						entries.includes(patchPath) || entries.includes(topDir),
						`${file}:${jobName} runs pnpm install with sparse-checkout missing ${patchPath} (or ${topDir})`,
					);
				}
			}
		}
	}
});

// ---------------------------------------------------------------------------
// A19 - the local shape sees the index, the working tree and untracked files
// ---------------------------------------------------------------------------

/*
 * Defect: `pnpm check-changed` reporting on a committed diff only, so a
 * developer's own uncommitted work - the case it exists for - is invisible and
 * the local gate passes over a change CI will then fail on.
 * Mutation: drop the `git ls-files --others` half of `collectPaths`.
 */
test("A19: a local run sees untracked and uncommitted work", () => {
	const { dir, repo, base } = scratchRepo();
	try {
		mkdirSync(join(repo, "src"), { recursive: true });
		writeFileSync(join(repo, "src/untracked.ts"), "export const x = 1;\n");
		const local = runClassifier(["--since", base], repo);
		assert.equal(local.status, 0);
		assert.match(
			local.stdout,
			/`src\/untracked.ts` -> `other`/,
			"an untracked file was not classified, so a local run would report on a diff the developer has not got",
		);
		assert.match(local.stdout, /`lint` = \*\*true\*\*/);

		// The CI shape deliberately does NOT see it: `--base` names the revision the
		// checkout was built on, and an uncommitted file is not part of it.
		const ci = runClassifier(["--event", "pull_request", "--base", base], repo);
		assert.doesNotMatch(ci.stdout, /src\/untracked\.ts` -> /);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------------------
// A20 - `main(["--all"])` is the fallback the workflow depends on
// ---------------------------------------------------------------------------

/*
 * Defect: the no-classifier-at-the-base fallback quietly narrowing instead of
 * widening, so the one code path that is never exercised on a normal PR is also
 * the one nothing checks.
 * Mutation: make `--all` return false for one flag.
 */
test("A20: --all writes every flag true", () => {
	const { dir, repo } = scratchRepo();
	try {
		const output = join(repo, ".github-output");
		const run = runClassifier(
			["--all", "--github-output", output, "--summary", join(repo, ".summary")],
			repo,
		);
		assert.equal(run.status, 0);
		const written = readFileSync(output, "utf8").trim().split("\n");
		assert.deepEqual(
			written,
			[...FLAGS.map((flag) => `${flag}=true`), "release_bump=false"],
			"--all did not write every flag as true plus release_bump=false, so the fallback would skip jobs",
		);
		assert.match(readFileSync(join(repo, ".summary"), "utf8"), /### Jobs/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------------------
// A21 (UI) - the frame sweep is selected by what can move its verdict
// ---------------------------------------------------------------------------

/*
 * Defect: the evidence gate ran in NO workflow, so 20 findings sat on `main`
 * - 19 frames whose filename named no palette, and one `supplementary` entry
 * with no `why` - under a green CI. The job exists now; this pins what SELECTS
 * it, because a gate nothing sets is the same absence one level up, and a gate
 * set too widely runs evidence work on every unrelated diff.
 *
 * WHAT THE JOB CHECKS MOVED (2026-10-20): it asserts the tracked STRUCTURE, and
 * the pixel sweep it used to run is the release path's step. What selects it is
 * unchanged, and that is deliberate: a diff that moves the manifest, the rigs,
 * a palette or the install is still the diff that can invalidate the structure
 * or the grounds a release-time sweep judges against.
 *
 * Mutation: gate the job on `unit` (then every `src/**` change pays for the
 * structure walk); or drop `CAT_EVIDENCE` from the predicate (the job then never
 * runs on the diff that moves evidence, which is the shipped defect); or drop
 * the palette prefix (`palette-source.mjs` reads the grounds out of those
 * files, so moving a ground must re-judge every frame at the next release).
 */
test("A21: the evidence job runs on an evidence change and on the inputs it judges", () => {
	assert.equal(
		classify([
			"docs/evidence/chat-older-history-slot/retry-recovery/head/in-transcript-idle/in-transcript-idle--03-t2381ms-idle/localOperatorDark.webp",
		]).evidence,
		true,
		"a committed frame change must run the sweep - that is the shipped defect",
	);
	assert.equal(classify(["docs/evidence/manifest.json"]).evidence, true);
	// The sweep's own modules, its palette source, and its decoder.
	for (const path of [
		"scripts/check-evidence.mjs",
		"scripts/palette-source.mjs",
		"scripts/color.mjs",
		"src/renderer/src/shared/themes/palettes/obsidian.ts",
		"pnpm-lock.yaml",
		"package.json",
	]) {
		assert.equal(
			classify([path]).evidence,
			true,
			`${path} can move the verdict`,
		);
	}
	// Prose is inert, and a source change the sweep cannot judge keeps it off.
	assert.equal(
		classify(["docs/BUILD.md"]).evidence,
		false,
		"prose must not pay for a whole-tree decode",
	);
	assert.equal(classify(["src/main/app.ts"]).evidence, false);
});

// ---------------------------------------------------------------------------
// A22-A24 (UI) - what the frame sweep costs the LOCAL path
// ---------------------------------------------------------------------------

/*
 * Defect: the sweep's own load path drifting from what SELECTS the job. Round 1
 * of the wiring's review found `capture-evidence.mjs` missing from
 * `EVIDENCE_SOURCES` - the file whose `STORIES` literal `countsMeanFailures`
 * reads to derive `surfaces` - which is exactly the class a HAND-KEPT list of
 * "the modules that produce the verdict" loses: the modules that produce it are
 * whatever the entry point loads, and that is a fact about the code, not about
 * someone's memory of it.
 *
 * The expectation is DERIVED with the same walk the base-copy guard uses
 * (`relativeImportClosure`), so the assertion cannot drift from the tree it is
 * asserting about.
 *
 * Mutation: add an import to `check-evidence.mjs` - or to anything it loads -
 * and leave the set alone; or drop an entry from the set.
 */
test("A22: the gate's selected sources ARE its derived load path", () => {
	/*
	 * TWO entry points since the split: the structural gate CI runs
	 * (`check-evidence-structure.mjs`, which loads `check-evidence.mjs` for
	 * `stampFailures`) and the pixel sweep itself, whose closure also carries the
	 * Python admission guard behind a spawn the import walk cannot see. The union
	 * is the set: a module either entry point loads can move the job's verdict.
	 */
	const entries = [
		"scripts/check-evidence.mjs",
		"scripts/check-evidence-structure.mjs",
	];
	assert.deepEqual(
		[...EVIDENCE_SOURCES].sort(),
		[
			...new Set([
				// The entry points themselves: the walk returns what they LOAD, and
				// `check-evidence-structure.mjs` is imported by nothing (only the
				// workflow and this table name it), so it would otherwise drop out.
				...entries,
				...entries.flatMap((entry) => [
					...relativeImportClosure(entry),
					...spawnedClosure(entry),
				]),
			]),
		].sort(),
		"EVIDENCE_SOURCES has to be the closure of what the gate LOADS and SPAWNS: a hand-kept list of the modules that produce the verdict lost `capture-evidence.mjs` once already, and an import walk alone cannot see the Python admission guard the sweep forks before it reads a frame",
	);
});

/*
 * Defect: the whole-tree decode on the LOCAL path. `JOB_COMMANDS.evidence` made
 * `pnpm check-changed` pay it - 15,553 frames, about five minutes - and report
 * the sweep's lease's rc 75 DEFERRED as `!!! evidence failed`. A gate that
 * either costs five minutes or cries wolf is the thing `LOCAL_EXCLUSIONS`
 * exists to keep off that path, and the sweep stays the CI gate for the same
 * whole-tree verdict.
 *
 * Mutation: put `pnpm check-evidence` back in `JOB_COMMANDS` (the decode returns
 * to every evidence-touching local run); or delete the exclusion outright (A11
 * refuses that - a gated job needs a local command OR a recorded reason).
 */
test("A23: local runs the STRUCTURAL gate, and the pixel sweep is the release path's", () => {
	/*
	 * Defect: the evidence job's local spelling being the pixel sweep. It decodes
	 * the whole captured tree (~5 minutes) behind a machine-wide lease, so a local
	 * `check-changed` would pay it on every evidence-touching diff or be locked
	 * out of its own gate - and once the frames became rig output in an ignored
	 * tree, a fresh CI checkout has none, so that spelling cannot be CI's either.
	 *
	 * What replaces it is two halves with two homes: the structural gate locally
	 * and in CI (cheap, no pixels), and the pixel sweep at release on a captured
	 * checkout. This pins both - the local command IS the structural one, and the
	 * sweep is not reachable from `check-changed` at all.
	 */
	assert.deepEqual(
		JOB_COMMANDS.evidence,
		["node scripts/check-evidence-structure.mjs"],
		"the evidence job's local spelling drifted from the structural gate CI runs (A11 reads the workflow side of this)",
	);
	assert.ok(
		!Object.values(JOB_COMMANDS)
			.flat()
			.some((command) => /\bcheck-evidence\.mjs\b/.test(command)),
		"a local command invokes the PIXEL sweep: it is a whole-tree decode behind a machine-wide lease, and it needs a captured checkout - it belongs to the release path, not `check-changed`",
	);
	assert.ok(
		!Object.hasOwn(LOCAL_EXCLUSIONS, "evidence"),
		"`evidence` is excluded locally, so the cheap structural half never runs where a developer can see it",
	);
	/*
	 * And the release path is DOCUMENTED, not merely intended: the owner's
	 * procedure names the sweep and its verdict, which is the only record that it
	 * ran. A code comment cannot be the home for a coverage move.
	 */
	const agents = readFileSync(new URL("../AGENTS.md", import.meta.url), "utf8");
	const release = agents.slice(
		agents.indexOf("## Releasing: one owner per window"),
	);
	assert.match(
		release,
		/node scripts\/check-evidence\.mjs/,
		"the release-owner procedure does not name the pixel sweep: the check moved from every PR to release-time and must say where it went",
	);
	assert.match(
		release,
		/regenerated frames|regenerat/i,
		"the release step does not say the sweep needs a CAPTURED checkout, which is the whole reason it could not stay in CI",
	);
});

/*
 * Defect: a DEFERRED command reported as a failure - the wolf-cry, one level
 * down. The frame sweep's machine-wide lease exits 75 when another check holds
 * it, and `runJobs` reported every non-zero status as `!!! <job> failed`.
 *
 * The arm is driven with a SYNTHETIC job rather than the sweep, because the
 * real one is excluded locally and a test of the sweep would either pay five
 * minutes or need the machine-wide lease. Both arms are asserted, so this cannot
 * pass on a runner that never fails anything.
 *
 * Mutation: treat every non-zero status as a failure; or return non-zero on a
 * deferral, which blocks a push over a condition the pusher cannot fix.
 */
test("A24: a command that DEFERS (rc 75) is named, and is not a failure", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "ci-scope-deferral-"));
	writeFileSync(join(dir, "defer.mjs"), "process.exit(75);\n");
	writeFileSync(join(dir, "fail.mjs"), "process.exit(1);\n");
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	/*
	 * A table of this test's own rather than keys spliced into `JOB_COMMANDS`:
	 * `delete` is refused by this tree's own lint, and a probe key left in the
	 * shared table would be read by every later assertion over it (A11 checks each
	 * entry against the workflow's own steps, so a probe would fail the suite from
	 * a distance).
	 */
	const probes = {
		deferredProbe: ["node defer.mjs"],
		failingProbe: ["node fail.mjs"],
	};
	assert.equal(
		runJobs(["deferredProbe"], dir, probes),
		0,
		"rc 75 is the documented DEFERRED code - a busy machine is not a defect in the diff, and failing the run over it is how a gate gets routed around",
	);
	assert.equal(
		runJobs(["failingProbe"], dir, probes),
		1,
		"and a REAL failure still fails the run, or this test would pass on a runner that reports nothing at all",
	);
});

// ---------------------------------------------------------------------------
// A25 - the bytecode build check follows the MAIN bundle, not the whole repo
// ---------------------------------------------------------------------------

/*
 * Defect: the bytecode job is gated by a predicate that can go wrong in two
 * directions, and both look like an ordinary green run. Too narrow, and the
 * check skips the diffs that can reach the chunk `vite:bytecode` transforms -
 * which is the v0.35.0 failure repeating. Too wide, and every renderer-only
 * pull request pays a full build for a chunk it cannot touch, which is the cost
 * this classifier exists to remove.
 * Mutation: drop `src/main/` or `src/shared/` from `MAIN_BUNDLE_PREFIXES`; or
 * gate the job on `live` instead of on `bytecode`.
 */
test("A25: the bytecode check follows the main bundle's inputs", () => {
	for (const path of [
		"src/main/browser/host.ts",
		"src/shared/mini-view.ts",
		// `src/main` imports `src/i18n`, and `messages.ts` pulls the generated keys
		// and every locale catalogue into the main chunk - the reason this prefix
		// is here and not left to fail-open (a `src/` path is a KNOWN live path, so
		// an unrecognised-path fallback never sees it).
		"src/i18n/messages.ts",
		"src/i18n/catalogues/en/ui.agentMessages.json",
		"scripts/vite-plugins/replace-backend-config.ts",
		"electron.vite.config.js",
		"tsconfig.json",
		"tsconfig.node.json",
		"package.json",
		"pnpm-lock.yaml",
	]) {
		assert.equal(
			classify([path]).bytecode,
			true,
			`'${path}' can change the main bundle and did not select the bytecode check`,
		);
	}
	// D14: the workflow that decides this gate must run it, or this PR could
	// disarm the job it adds.
	assert.equal(classify([".github/workflows/ci.yml"]).bytecode, true);
	// A path the table does not name must fail OPEN, like every other live flag.
	assert.equal(classify(["newdir/x"]).bytecode, true);

	for (const path of [
		"src/renderer/src/App.tsx",
		"src/preload/index.ts",
		// Renderer-only TypeScript projects: they typecheck the window, and the
		// main bundle is not compiled through them.
		"tsconfig.app.json",
		"tsconfig.web.json",
		"scripts/ci-scope.mjs",
		"bin/local-operator-ui.js",
		"docs/BUILD.md",
		"docs/evidence/mini.png",
		"README.md",
	]) {
		assert.equal(
			classify([path]).bytecode,
			false,
			`'${path}' cannot change the bytecode-compiled main chunk and must not pay a full build`,
		);
	}
});

// ---------------------------------------------------------------------------
// A26 - the language-coverage gate cannot be skipped by the diff it gates
// ---------------------------------------------------------------------------

/*
 * Defect: `i18n/languages.json` promises every shipped language carries every
 * English key, but nothing ran `pnpm check-i18n` at merge time - the policy was
 * a `package.json` script and a paragraph. Adding the job to `ci.yml` is only
 * half the fix: the classifier must SELECT it for every input the gate reads.
 * The allowance is the case that matters most, because a change to it is pure
 * data and looks inert to every category-based rule.
 *
 * Mutation: drop `i18n/` from `I18N_PREFIXES`, so an allowance-only change
 * stops running the gate; or gate the job on `lint` and let a later narrowing
 * of that predicate take the coverage check with it.
 */
test("A26: the language-coverage gate is selected by every path it reads", () => {
	for (const path of [
		"src/i18n/catalogues/en/ui.demo.json",
		"src/i18n/keys.gen.ts",
		"i18n/languages.json",
		// Pure data. This is the path that would otherwise be skipped as "no code
		// changed" while being exactly the file the gate polices.
		"i18n/coverage-allowance.json",
		"scripts/i18n/check-coverage.mjs",
	]) {
		assert.equal(
			classify([path]).i18n,
			true,
			`'${path}' is an input to the coverage gate, so its job must run`,
		);
	}
	// Its own predicate, not a second name for "source changed": prose and the
	// suites that read no catalogue must not pay for it.
	for (const path of ["docs/i18n.md", "README.md", "src/main/app.ts"]) {
		assert.equal(
			classify([path]).i18n,
			false,
			`'${path}' is not an input to the coverage gate`,
		);
	}
	// Fail open where the classifier itself cannot answer, like every other flag.
	assert.equal(classify([".github/workflows/ci.yml"]).i18n, true);
	// The install is an input: `pnpm check-i18n` runs the script definitions in
	// `package.json` and its parser/compiler come from the lockfile.
	assert.equal(classify(["package.json"]).i18n, true);
	assert.equal(classify(["pnpm-lock.yaml"]).i18n, true);
	// An UNRECOGNISED path does not select it, unlike the code-suite flags: the
	// gate reads a closed, named set of trees, and a new input tree cannot appear
	// without a change under `scripts/i18n/**` - which does select it.
	assert.equal(classify(["newdir/x"]).i18n, false);
	assert.equal(classify(["newdir/x"]).lint, true);
});

// ---------------------------------------------------------------------------
// A27 - the condense parity filter covers everything the pin declares
// ---------------------------------------------------------------------------

/*
 * Defect: a filter that names yesterday's model sources - or yesterday's SHAPE
 * sources. The pin's own claims - `desktop.modelSources`, emitted by esbuild's
 * `metafile.inputs`, and `desktop.sources`, the suites `harvestShapes()` regexes
 * shape literals out of - are the only authority on which files the fixture was
 * generated from, so a hand-written filter that drifts from either SKIPS the job
 * on exactly the pull request whose change stalened the fixture. That is #1758's
 * shape: `trace-fold-model.ts` was a model source, no pull-request job read the
 * fixture, and the stale bytes reached `main`. The shape half is the same defect
 * one input class over: `turn-segments.test.mjs` supplies 63 of the 116
 * harvested shapes on its own.
 * Mutation: drop a model source from `PARITY_MODEL_SOURCES`; drop a shape source
 * from `PARITY_SHAPE_SOURCES`; add either kind to the pin without the filter
 * covering it; drop the pin files or the model directory from the predicate;
 * widen the predicate to prose.
 */
test("A27: the condense parity filter covers every source the pin declares", () => {
	const fixture = JSON.parse(
		readFileSync(
			join(repoRoot, "scripts/fixtures/condense.parity.json"),
			"utf8",
		),
	);
	/*
	 * EQUALITY, not coverage, and in BOTH directions. Coverage alone passes while
	 * the module carries a source the pin has stopped declaring (a rename leaves
	 * the old name behind) and while the pin carries one the module lacks the
	 * moment the two lists happen to agree on a subset; the reverse check is what
	 * fails when the fixture is regenerated over a NEW input. The static sets are
	 * what the predicate reads, so comparing them to the pin IS comparing the
	 * predicate to the pin.
	 */
	const sorted = (paths) => [...paths].sort();
	for (const [declared, guarded, name] of [
		[fixture.desktop.modelSources, PARITY_MODEL_SOURCES, "modelSources"],
		[fixture.desktop.sources, PARITY_SHAPE_SOURCES, "sources"],
	]) {
		assert.ok(
			Array.isArray(declared) && declared.length > 0,
			`the pin declares no \`${name}\`, so this assertion proves nothing`,
		);
		assert.deepEqual(
			sorted(guarded),
			sorted(declared),
			`\`ci-scope.mjs\` and the pin's \`desktop.${name}\` disagree: a pull request that changes a file only one of them names either skips the Condense Parity Fixture job or runs it for nothing`,
		);
		// The sets are only authoritative if the PREDICATE actually reads them, so
		// every declared path is also driven through `classify`.
		for (const path of declared) {
			assert.equal(
				classify([path]).parity,
				true,
				`'${path}' is one of the pin's ${name}, so a pull request that changes it must run the Condense Parity Fixture job`,
			);
		}
	}
	// The pin's own bytes, the generator's inputs, and a module ADDED beside the
	// model - the change that makes the fixture stale is not always a file the
	// fixture already names.
	for (const path of [
		"scripts/generate-condense-parity.mjs",
		"scripts/fixtures/condense.parity.json",
		"scripts/fixtures/condense.parity.manifest.json",
		"scripts/fixtures/record-tokens.mjs",
		"scripts/entry-point.mjs",
		"src/renderer/src/features/chat/canonical/a-model-added-tomorrow.ts",
	]) {
		assert.equal(
			classify([path]).parity,
			true,
			`'${path}' can change the fixture's bytes, so the job must run on it`,
		);
	}
	// Its own predicate, not a second name for "source changed": prose, an
	// unrelated renderer module and the catalogue COPY the pin deliberately does
	// not cover must not pay for it (the generator drops
	// `src/i18n/catalogues/**`, so a copy edit moves no decision the pin records).
	for (const path of [
		"docs/README.md",
		"src/renderer/src/features/agent-hub/agent-hub-view.tsx",
		"src/i18n/catalogues/en/ui.chat.json",
	]) {
		assert.equal(
			classify([path]).parity,
			false,
			`'${path}' is not an input to the parity pin`,
		);
	}
	// Fail open where the classifier cannot answer, like every other flag: a
	// `.github/**` change runs everything rather than narrowing the gates that
	// judge it, and the INSTALL selects it because the comparison re-runs the
	// model under the installed toolchain. An UNRECOGNISED path does not select
	// it, for the reason A26 gives for `i18n`: the pin reads a closed, named set
	// of files.
	assert.equal(classify([".github/workflows/ci.yml"]).parity, true);
	assert.equal(classify(["package.json"]).parity, true);
	assert.equal(classify(["pnpm-lock.yaml"]).parity, true);
	assert.equal(classify(["newdir/x"]).parity, false);
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const git = (args, cwd) => {
	const result = spawnSync("git", args, { cwd, encoding: "utf8" });
	assert.equal(
		result.status,
		0,
		`git ${args.join(" ")} failed in ${cwd}: ${result.stderr}`,
	);
	return result.stdout;
};

/**
 * A throwaway repository with one commit, plus the directory that contains it -
 * so a copy of the module can be placed BESIDE the checkout, which is the shape
 * `$RUNNER_TEMP` has in CI.
 */
function scratchRepo() {
	// `realpathSync` because a git top level is PHYSICAL while `tmpdir()` is not
	// on macOS (`/var/folders/...` is a symlink into `/private/var/folders/...`),
	// so an expectation written from the unresolved path would compare two
	// spellings of one directory.
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "ci-scope-")));
	const repo = join(dir, "repo");
	mkdirSync(join(repo, "docs"), { recursive: true });
	git(["init", "-q", "-b", "main"], repo);
	git(["config", "user.email", "test@example.invalid"], repo);
	git(["config", "user.name", "ci-scope test"], repo);
	git(["config", "commit.gpgsign", "false"], repo);
	writeFileSync(join(repo, "docs/BUILD.md"), "# build\n");
	git(["add", "-A"], repo);
	git(["commit", "-qm", "base"], repo);
	return { dir, repo, base: git(["rev-parse", "HEAD"], repo).trim() };
}

const append = (file, text) =>
	writeFileSync(file, readFileSync(file, "utf8") + text);

/** A path as a literal, for the assertions that match a resolved directory. */
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Every flag vector the module can produce, over every combination that can
 * change one: each subset of the categories, each of the named-script
 * witnesses, and both values of the `release_bump` refinement. `flagsFor` uses
 * `paths` only for the named-script rules, so the witnesses ARE the paths.
 */
function flagVectors() {
	// Built with loops rather than a `reduce` whose accumulator is spread, which
	// allocates the whole running list on every step; the enumeration is the
	// proof's input, so its cost is worth keeping obviously small.
	let subsets = [[]];
	for (const category of CATEGORIES) {
		subsets = subsets.concat(subsets.map((subset) => [...subset, category]));
	}
	const vectors = [];
	for (const categories of subsets) {
		for (const paths of [
			[],
			["scripts/check-runtime-deps.mjs"],
			["scripts/require-report.sh"],
		]) {
			for (const releaseBump of [false, true]) {
				vectors.push(flagsFor(categories, paths, releaseBump));
			}
		}
	}
	return vectors;
}

const commitAll = (repo, message) => {
	git(["add", "-A"], repo);
	git(["commit", "-qm", message], repo);
};

const mv = (from, to, cwd) => git(["mv", from, to], cwd);

/** The consolidated `ci-gate` job's classify step, as its own text. */
function classifyStepRun(host = "ci-gate") {
	const step = (jobs[host]?.steps ?? []).find(
		(candidate) =>
			typeof candidate.run === "string" && candidate.run.includes(MODULE),
	);
	assert.ok(step, `the \`${host}\` job has no step that runs ${MODULE}`);
	return step.run;
}

/**
 * A `run:` body with its line continuations joined, so an assertion can read the
 * command the SHELL will read: `node "$RUNNER_TEMP/ci-scope.mjs" \` and its
 * flags are one logical line, and a per-line check reads a different string.
 */
const continuationJoined = (run) =>
	run
		.replace(/\\\r?\n\s*/g, " ")
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);

/**
 * A stand-in for the classifier, committed as a fixture's BASE revision. It
 * prints a marker the real module never prints, which is what makes "the step
 * executed the base revision's copy" an observable fact rather than an
 * inference from the step's text.
 */
const BASE_COPY_STUB = [
	'import { appendFileSync } from "node:fs";',
	'process.stdout.write("BASE-REVISION-COPY\\n");',
	// Derived from FLAGS rather than spelled out, because this stub stands in for
	// "a base revision of this module" and the assertions below compare whatever it
	// wrote against the CURRENT module's flag list. A literal list here would red
	// this test on every future flag - a corpus assertion failing for a reason that
	// has nothing to do with the property under test - and the property it does
	// assert, that the step passes the base copy's output through untouched, is
	// unaffected by which names the copy writes.
	`const flags = ${JSON.stringify(FLAGS)};`,
	"appendFileSync(",
	"\tprocess.env.GITHUB_OUTPUT,",
	'\t`${flags.map((flag) => `${flag}=false`).join("\\n")}\\n`,',
	");",
	'appendFileSync(process.env.GITHUB_STEP_SUMMARY, "from the base revision copy\\n");',
	"",
].join("\n");

/**
 * A repository whose BASE revision carries exactly the files the caller names,
 * and whose working tree carries the real module and its closure - which is the
 * state a PR that adds an import is in.
 *
 * `baseFiles` maps a repo-relative path to the content the base revision holds:
 * `null` for the real file, or a string to stand in for it. Paths not named are
 * absent from the base and present in the working tree.
 */
function stepFixture(baseFiles) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "ci-scope-step-")));
	const repo = join(dir, "repo");
	mkdirSync(join(repo, "scripts"), { recursive: true });
	mkdirSync(join(repo, "docs"), { recursive: true });
	git(["init", "-q", "-b", "main"], repo);
	git(["config", "user.email", "test@example.invalid"], repo);
	git(["config", "user.name", "ci-scope test"], repo);
	git(["config", "commit.gpgsign", "false"], repo);

	// The base revision: exactly the named files, one commit.
	writeFileSync(join(repo, "docs/BUILD.md"), "# build\n");
	for (const [file, content] of Object.entries(baseFiles)) {
		writeFileSync(
			join(repo, file),
			content ?? readFileSync(join(repoRoot, file), "utf8"),
		);
	}
	git(["add", "docs/BUILD.md", ...Object.keys(baseFiles)], repo);
	git(["commit", "-qm", "the base revision"], repo);

	// A second commit, because the step reads `HEAD^1` and a single-commit
	// repository has none - that is a different branch of the step.
	append(join(repo, "docs/BUILD.md"), "\nprose\n");
	commitAll(repo, "a prose-only change");

	// The working tree, as a checkout of this branch has it: the module and every
	// file it imports, even where the base revision had a stand-in or nothing.
	for (const file of [MODULE, ...relativeImportClosure(MODULE)]) {
		cpSync(join(repoRoot, file), join(repo, file));
	}
	return { dir, repo };
}

/**
 * Drive the `changes` job's classify step the way GitHub does - `bash -e` over the
 * step's own body, with the Actions channel files in the environment - and return
 * its status, its output and the two files it wrote.
 */
function runClassifyStep(repo) {
	const script = join(repo, ".ci-classify-step.sh");
	writeFileSync(script, classifyStepRun());
	const runnerTemp = mkdtempSync(join(tmpdir(), "ci-scope-runner-temp-"));
	const output = join(runnerTemp, "github-output");
	const summary = join(runnerTemp, "step-summary");
	writeFileSync(output, "");
	writeFileSync(summary, "");
	const result = spawnSync("bash", ["-e", script], {
		cwd: repo,
		encoding: "utf8",
		env: {
			PATH: process.env.PATH,
			HOME: process.env.HOME,
			GITHUB_EVENT_NAME: "pull_request",
			GITHUB_WORKSPACE: repo,
			GITHUB_OUTPUT: output,
			GITHUB_STEP_SUMMARY: summary,
			RUNNER_TEMP: runnerTemp,
		},
	});
	return {
		status: result.status,
		stdout: result.stdout ?? "",
		stderr: result.stderr ?? "",
		output: readFileSync(output, "utf8"),
		summary: readFileSync(summary, "utf8"),
		// Handed back rather than removed here: the callers clean it up with the
		// rest of their scratch, so a failed assertion cannot leave it behind.
		runnerTemp,
	};
}

/**
 * The module's transitive relative-import closure, derived from the SOURCE
 * rather than listed here: a hardcoded list is exactly what rots when someone
 * adds an import, and the failure it causes is silent.
 */
function relativeImportClosure(entry) {
	const seen = new Set();
	const pending = [entry];
	while (pending.length) {
		const file = pending.pop();
		const source = readFileSync(join(repoRoot, file), "utf8");
		for (const match of source.matchAll(
			/^import\s[^;]*from\s+"(\.[^"]+)";?$/gm,
		)) {
			const sibling = resolve(join(repoRoot, file), "..", match[1]).slice(
				repoRoot.length + 1,
			);
			if (seen.has(sibling)) continue;
			seen.add(sibling);
			pending.push(sibling);
		}
	}
	return seen;
}

/**
 * The files a script EXECUTES, derived from the one spelling this tree uses to
 * name them (`join(ROOT, "scripts", "...")`).
 *
 * Bound beside `relativeImportClosure` because the two are the same question - "what
 * does this entry point actually run" - and a guard that answered only the import
 * half would keep passing while a spawned file changed underneath it. QA's second
 * round found exactly that: `evidence-run-guard.py` is forked before the sweep
 * reads a frame, and no import walk can see it.
 */
function spawnedClosure(entry) {
	const source = readFileSync(join(repoRoot, entry), "utf8");
	return new Set(
		[...source.matchAll(/join\(ROOT,\s*"scripts",\s*"([^"]+)"\)/g)].map(
			([, name]) => `scripts/${name}`,
		),
	);
}

/** The module plus its closure, copied to a directory OUTSIDE the checkout. */
function copyModuleOutside(dir) {
	const copy = join(dir, "ci-scope.mjs");
	cpSync(join(repoRoot, MODULE), copy);
	for (const file of relativeImportClosure(MODULE)) {
		cpSync(join(repoRoot, file), join(dir, file.slice("scripts/".length)));
	}
	return copy;
}

/**
 * Drive the CLI the way the workflow does, with an environment that cannot
 * answer for it: an inherited `GITHUB_EVENT_NAME` would decide the run's shape,
 * and an inherited Actions channel variable would redirect its output.
 */
function runClassifier(args, cwd, module = join(repoRoot, MODULE)) {
	// Built rather than inherited-and-pruned, so nothing this suite's environment
	// carries can decide the run's shape: an inherited `GITHUB_EVENT_NAME` would
	// pick the event branch for the module, an inherited Actions channel variable
	// would redirect its output, and a `CMUX_*` variable would leak this suite's
	// host into a child that must not see it.
	const DROPPED = new Set([
		"GITHUB_EVENT_NAME",
		"GITHUB_OUTPUT",
		"GITHUB_STEP_SUMMARY",
	]);
	const env = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (key.startsWith("CMUX_") || DROPPED.has(key)) continue;
		env[key] = value;
	}
	const result = spawnSync("node", [module, ...args], {
		cwd,
		env,
		encoding: "utf8",
	});
	return {
		status: result.status,
		stdout: result.stdout ?? "",
		stderr: result.stderr ?? "",
	};
}

// A17e owns the one exception to A2/A4's dependency-success admission rule:
// this job CONSUMES failures, rather than starting work that needs their artifacts.
test("A17e: four protected workers feed one exact fail-closed Desktop Tests result", () => {
	const worker = desktopJobs.test;
	const result = desktopJobs["desktop-tests-result"];
	assert.deepEqual(worker.strategy, {
		"fail-fast": false,
		// The lane list is DERIVED from the planner's SHARD_COUNT rather than listed
		// here, so a fifth lane is one edit in scripts/desktop-test-shards.mjs and
		// this matrix cannot drift from it. The assertion that keeps the derivation
		// honest lives in scripts/desktop-test-shards.test.mjs (it is in
		// GUARD_TESTS, so it runs on every pull request).
		matrix: { shard: "${{ fromJSON(needs.changes.outputs.shards) }}" },
	});
	// ...and the value it expands comes from the planner, not from a second count:
	// the `changes` job emits `shards`/`shardcount` in the planner's `matrix` mode,
	// which derives both from SHARD_COUNT. A matrix that disagreed with that
	// constant would dispatch a partial suite, which the aggregate reads as green.
	assert.equal(
		desktopJobs.changes.outputs.shards,
		"${{ steps.shards.outputs.shards }}",
	);
	assert.equal(
		desktopJobs.changes.outputs.shardcount,
		"${{ steps.shards.outputs.shardcount }}",
	);
	const emitShards = desktopJobs.changes.steps.find(
		(step) => step.id === "shards",
	);
	assert.ok(emitShards, "the changes job must emit the shard matrix");
	assert.match(
		emitShards.run,
		/desktop-test-shards\.mjs matrix --github-output/,
	);
	assert.equal(worker["timeout-minutes"], 50);
	assert.equal(result.name, "Desktop Tests");
	assert.deepEqual(result.needs, ["changes", "test"]);
	assert.equal(
		result.if.trim().replace(/\s+/g, " "),
		"always() && needs.changes.outputs.mode == 'full' && (needs.changes.outputs.unit != 'false' || needs.changes.result != 'success')",
	);
	assert.equal(result.env.CLASSIFIER_RESULT, "${{ needs.changes.result }}");
	assert.equal(result.env.WORKER_RESULT, "${{ needs.test.result }}");
	assert.equal(result.env.UNIT_SCOPE, "${{ needs.changes.outputs.unit }}");
	const reject = result.steps.find((step) =>
		step.name.startsWith("Reject unsuccessful"),
	);
	for (const variable of ["CLASSIFIER_RESULT", "WORKER_RESULT"])
		assert.ok(reject.run.includes(`test "$${variable}" = success`));
	assert.ok(reject.run.includes('test "$UNIT_SCOPE" = true'));
	assert.ok(!result.steps.some((step) => step["continue-on-error"]));
	assert.ok(
		!runBlocks("desktop-tests-result", desktopJobs).some((block) =>
			/pnpm|npm install/.test(block),
		),
	);
	assert.ok(
		runBlocks("desktop-tests-result", desktopJobs).some((block) =>
			block.includes("desktop-test-shards.mjs verify"),
		),
	);
	// Neither job is part of ci.yml's classified job set any more, so neither may
	// claim a local spelling: `pnpm check-changed` must not run the whole suite.
	for (const job of ["test", "desktop-tests-result"]) {
		assert.equal(Object.hasOwn(JOB_COMMANDS, job), false);
		assert.equal(Object.hasOwn(JOB_FLAGS, job), false);
		assert.equal(
			Object.hasOwn(jobs, job),
			false,
			`${job} is back in ${CI_YML}`,
		);
	}
	const download = result.steps.find((step) =>
		step.uses?.startsWith("actions/download-artifact@"),
	);
	assert.equal(
		download.with.pattern,
		"desktop-shard-proof-${{ github.run_id }}-${{ github.run_attempt }}-*",
	);
	assert.equal(download.with["merge-multiple"], false);
	const proof = worker.steps.find(
		(step) => step.name === "Record successful shard coverage",
	);
	assert.equal(proof.if, "${{ steps.desktop_suite.outcome == 'success' }}");
	assert.ok(proof.run.includes("desktop-test-shards.mjs receipt"));
	const upload = worker.steps.find(
		(step) => step.name === "Upload shard coverage receipt",
	);
	assert.equal(upload.if, "${{ always() }}");
	assert.equal(upload.with["if-no-files-found"], "error");
	assert.equal(
		upload.with.name,
		"desktop-shard-proof-${{ github.run_id }}-${{ github.run_attempt }}-${{ matrix.shard }}",
	);
	assert.equal(
		worker.steps.filter((step) => step.run === "pnpm test:tag-dialogs").length,
		1,
	);
	assert.equal(
		worker.steps.find((step) => step.run === "pnpm test:tag-dialogs").if,
		"${{ matrix.shard == 0 }}",
	);
	// Duplicate QA bundle build steps were removed from `full-suite.yml`'s
	// desktop test shards (Option 2B), while cached `electron-runtime` stays
	// wired for desktop-inventory tests that invoke `installedElectronBinary()`.
	for (const name of [
		"Build plain-JS bundle for isolated native QA",
		"Upload isolated native QA bundle",
	]) {
		assert.equal(
			worker.steps.find((candidate) => candidate.name === name),
			undefined,
			`${name} must not duplicate work inside full-suite.yml shards`,
		);
	}
	const runtimePhases = worker.steps
		.filter(
			(candidate) => candidate.uses === "./.github/actions/electron-runtime",
		)
		.map((candidate) => candidate.with?.phase);
	assert.deepEqual(
		runtimePhases,
		["prepare", "assert"],
		"desktop test shards must restore and assert the cached Electron runtime",
	);
	/*
	 * THE LOG-PAYLOAD GUARD: a ceiling cannot name a multi-megabyte line, so the
	 * scan is the guard and this pins what makes it a guard rather than a note.
	 * It must read the suite's own tee file, run even when the suite is red
	 * (`always()` — a red suite's log is exactly the one worth reading), stay
	 * separate from the extracted suite step, and be allowed to fail the job
	 * (`continue-on-error` would make a finding advisory).
	 */
	const payloadScan = worker.steps.find(
		(step) => step.name === "Scan the suite log for payload lines",
	);
	assert.ok(payloadScan, "the shard job has no step that scans the suite log");
	assert.match(
		payloadScan.run,
		/scripts\/ci-log-guard\.mjs check \/tmp\/desktop-tests\.log/,
	);
	assert.ok(payloadScan.if.includes("always()"));
	assert.ok(
		payloadScan.if.includes("steps.desktop_suite.outcome != 'skipped'"),
	);
	assert.equal("continue-on-error" in payloadScan, false);
	/*
	 * ...and the suite step carries its own LOWER ceiling, which is what makes the
	 * scan reachable: a job cancelled at `timeout-minutes` runs no further steps,
	 * so without a step ceiling a stall is exactly the case the scan never sees.
	 */
	const suiteStep = worker.steps.find((step) => step.id === "desktop_suite");
	/*
	 * The step's ceiling only helps if the STEP returns: a job cancelled at its
	 * own cap runs no further step, so the always() uploads after this one were
	 * skipped in exactly the hangs they exist for. The await is therefore wrapped
	 * in an external wall-clock bound, and that bound is the only addition here:
	 * one invocation, still inside the wrapper, still failing closed, still
	 * reporting the deadline as its reason.
	 */
	const asyncAwaitCommand =
		'node scripts/desktop-suite-checkpoints.mjs await "$state"';
	assert.equal(
		suiteStep.run.split(asyncAwaitCommand).length - 1,
		1,
		"exactly one desktop-suite invocation, and it is started by the step",
	);
	assert.match(
		suiteStep.run,
		/bound="\$\{DESKTOP_SUITE_BOUND_S:-2400\}"/u,
		"the step must own the external wall-clock bound",
	);
	assert.match(
		suiteStep.run,
		/status=\$\?[\s\S]*exit "\$status"/u,
		"the step must still fail closed with the inner status",
	);
	assert.match(
		suiteStep.run,
		/124/u,
		"exit 124 must be recorded as the deadline reason",
	);
	assert.equal(suiteStep["timeout-minutes"], 45);
	assert.ok(suiteStep["timeout-minutes"] < worker["timeout-minutes"]);
});

// ---------------------------------------------------------------------------
// A18 - the `CI Gate` aggregate and the full-suite safety net
// ---------------------------------------------------------------------------

/*
 * Defect: a ruleset requires check NAMES, so the stable required check is one
 * aggregate. A gate that misses a job lets that job go red unnoticed; a gate
 * without `always()` is SKIPPED when a dependency fails, and a skipped required
 * check is not a red one; a gate that counts `skipped` as failure reds every
 * diff the classifier correctly narrowed. And the suite that left PR CI must
 * still run where nothing can cancel the record of a `main` commit - it does,
 * and since 2026-11-08 it ALSO runs on pull requests at the merge gate (the
 * second test below), which is why `pull_request` is no longer absent here.
 * And the workflow files NO issue for a red `main` (the red run is the signal;
 * issues piled up as junk), so no job may hold `issues: write`.
 * Mutation: drop a job from `ci-gate.needs`; remove `always()`; set
 * `cancel-in-progress: true` in full-suite.yml; add `issues: write` or a
 * `gh issue` step back; key the concurrency group by a constant again.
 */
test("A18: consolidated 2-job Linux ci.yml preserves required checks and PR-only triggers", () => {
	const on = workflow.on ?? workflow[true];
	// No redundant `push: main` trigger: ruleset enforces CI Gate, Bytecode Build
	// Check, and Merge gate (full suite) on every PR with zero bypasses.
	assert.equal(on.push, undefined, "ci.yml must not re-run on push: main");
	assert.ok(Object.hasOwn(on, "pull_request"));
	assert.ok(Object.hasOwn(on, "workflow_dispatch"));

	const gate = jobs["ci-gate"];
	assert.equal(gate.name, "CI Gate");
	assert.equal(gate.strategy, undefined);
	assert.equal(gate["runs-on"], "ubuntu-latest");
	// Version bump guard stays event-gated on pull_request inside CI Gate so a
	// PR can never skip its own version-line check.
	const bumpStep = gate.steps.find(
		(step) => step.name === "Reject a version bump outside a release PR",
	);
	assert.ok(bumpStep, "CI Gate must run version-bump-guard on pull requests");
	assert.equal(bumpStep.if, "github.event_name == 'pull_request'");
	assert.match(bumpStep.run, /version-bump-guard\.mjs/);
	// Single `--ignore-scripts` install inside CI Gate skips Electron downloads.
	const installStep = gate.steps.find(
		(step) => step.name === "Install dependencies",
	);
	assert.equal(
		installStep.run,
		"pnpm install --frozen-lockfile --ignore-scripts",
	);

	// Concurrency cancels superseded PR synchronize runs.
	assert.match(workflow.concurrency.group, /'ci-main'/u);
	assert.match(
		workflow.concurrency.group,
		/startsWith\(github\.event\.head_commit\.message,\s*'chore\(release\)'\)/u,
	);
	assert.match(workflow.concurrency.group, /ci-main-release-\{0\}-\{1\}/u);
	assert.equal(
		workflow.concurrency["cancel-in-progress"],
		"${{ github.event_name == 'pull_request' && github.event.action == 'synchronize' }}",
	);

	// Required check `Bytecode Build Check` stays literal, matrix-free, Linux-only,
	// and compiles main-only bytecode without compiling the renderer.
	assert.equal(jobs["bytecode-build"].name, "Bytecode Build Check");
	assert.equal(jobs["bytecode-build"].strategy, undefined);
	assert.equal(jobs["bytecode-build"]["runs-on"], "ubuntu-latest");
	assert.ok(
		jobs["bytecode-build"].steps.some(
			(step) => step.run === "LOCAL_OPERATOR_UI_MAIN_ONLY=true pnpm build",
		),
	);

	// Mac bytecode, QA bundle, and music acceptance are opt-in workflow_dispatch
	// only (zero macOS runners on PR pushes).
	for (const [id, input] of [
		["qa-bundle", "inputs.qa_bundle == true"],
		["bytecode-build-macos", "inputs.bytecode_macos == true"],
		["music-acceptance", "inputs.music_acceptance_mode != 'off'"],
	]) {
		assert.ok(jobs[id], `${id} opt-in job must exist`);
		assert.match(
			String(jobs[id].if),
			/github\.event_name == 'workflow_dispatch'/,
			`${id} must be opt-in workflow_dispatch only`,
		);
		assert.ok(String(jobs[id].if).includes(input), `${id} input guard`);
	}
	// Both `ci-gate` and `bytecode-build` run base-ref classification.
	assert.ok(classifyStepRun("bytecode-build").includes("git show"));
});

test("A18: full-suite.yml runs diff-scoped on PRs, full+macOS nightly, no push:main, and files no issues", () => {
	const full = load(readFileSync(join(repoRoot, FULL_SUITE_YML), "utf8"));
	const on = full.on ?? full[true];
	assert.equal(
		on.push,
		undefined,
		"full-suite.yml must not re-run full shards on every push: main",
	);
	assert.ok(on.schedule?.length >= 1);
	assert.ok(Object.hasOwn(on, "workflow_dispatch"));
	// The merge gate's trigger, and the ONLY pull-request event this workflow
	// listens for: `opened`/`synchronize` would run the suite on every push of
	// every PR again.
	assert.deepEqual(on.pull_request, { types: ["labeled"] });
	assert.deepEqual(full.concurrency, {
		group: "full-suite-${{ github.ref }}",
		"cancel-in-progress": false,
	});
	assert.deepEqual(full.permissions, { contents: "read", actions: "read" });
	for (const [id, job] of Object.entries(full.jobs))
		assert.equal(job.permissions, undefined, `${id} widens permissions`);
	// Retired: no reporter job, no issue-filing step, no `issues: write` anywhere.
	assert.equal(full.jobs.report, undefined, "the issue reporter is retired");
	const text = readFileSync(join(repoRoot, FULL_SUITE_YML), "utf8")
		.split("\n")
		.filter((line) => !/^\s*#/u.test(line))
		.join("\n");
	assert.doesNotMatch(text, /issues:\s*write/u);
	assert.doesNotMatch(text, /gh (issue|label)\b/u);
	assert.doesNotMatch(text, /Full test suite red on main/u);
	// Option 2B: zero macOS jobs on pull_request; native-proofs runs nightly + dispatch.
	assert.doesNotMatch(
		String(full.jobs["native-proofs"].if),
		/github\.event_name == 'pull_request'/,
		"native-proofs must not fire on PR merge gates (moved to nightly + workflow_dispatch)",
	);
	assert.match(
		String(full.jobs["native-proofs"].if),
		/github\.event_name == 'schedule'/,
	);
	assert.ok(
		full.jobs["affected-tests"],
		"PR diff-scoped affected-tests job must exist",
	);
});

/*
 * Defect: the merge gate is the ONE check whose absence a merge cannot survive,
 * so every way it can report a false PASS is a way a red pipeline reaches
 * `main`. GitHub counts a `skipped` check as SATISFYING a required status
 * check, so a label-name `if:` on the gate - the obvious way to narrow
 * `pull_request: [labeled]`, which fires for EVERY label - would report
 * `skipped` on a run some other label started and let a red pull request merge.
 * A gate that does not need every suite job ignores a red one. A gate without
 * `always()` disappears when a dependency fails, and a check that never reports
 * is `Expected`, not red. An EVENT GUARD has the same hole from the other side
 * (round-1 review B1 / QA Q-1): `github.event_name == 'pull_request'` makes the
 * job SKIP on a `workflow_dispatch` of a pull request's head branch, and the
 * skipped job still publishes its check NAME on that tip - a pass. So the gate
 * runs on EVERY run of the workflow and derives its verdict from its own
 * `needs`, whatever the event. And the ritual has to keep working: a label event
 * is the only trigger, so re-arming means REMOVE then ADD - `--add-label` on a
 * label that is already present delivers no event at all, which would leave the
 * head permanently `Expected` with no way out.
 * Mutation: add `if: contains(github.event.pull_request.labels.*.name, ...)` to
 * the gate or to a shard; add `github.event.label.name == 'ready-to-merge'` or
 * `github.event.action == 'labeled'` to any `if:`; drop a job from
 * `merge-gate.needs`; replace `always()` with nothing; add any event guard to
 * the gate; delete the `--remove-label` call or
 * swap the ritual's two edits; point `pull_request` at `[opened, synchronize]`.
 */
test("A18: the merge gate always runs, needs every suite job, and no `if:` is gated on a label", () => {
	const full = load(readFileSync(join(repoRoot, FULL_SUITE_YML), "utf8"));
	const on = full.on ?? full[true];
	const suite = full.jobs;
	// `labeled` and nothing else: no `opened`, no `synchronize`, no `reopened`.
	assert.deepEqual(on.pull_request, { types: ["labeled"] });

	const gate = suite["merge-gate"];
	assert.ok(gate, "full-suite.yml must carry the required merge-gate job");
	assert.equal(gate.name, "Merge gate (full suite)");
	// The exact string pins both properties at once: it runs on a FAILED
	// dependency, and it is the SAME expression on every event - no guard that
	// could skip the job and publish `skipped` under the required name on some
	// branch tip (round-1 review B1: a dispatch on a PR head did exactly that).
	assert.equal(String(gate.if).trim(), "always()");
	assert.equal(gate["timeout-minutes"], 5);
	assert.equal(
		gate.permissions,
		undefined,
		"the gate needs contents: read only",
	);
	// Every job that produces a suite verdict (all of them but the gate itself).
	assert.deepEqual(
		[...gate.needs].sort(),
		Object.keys(suite)
			.filter((job) => job !== "merge-gate")
			.sort(),
		"a suite job missing from needs is a red suite that cannot red the gate",
	);

	// No `if:` anywhere in this file is gated on a label. The invariant is the
	// ABSENCE of a label condition, not one spelling of it: `labels.*.name`,
	// `github.event.label.name` (singular) and `github.event.action == 'labeled'`
	// are the same hole in three forms, and the first spelling alone would let the
	// other two through green (round-1 review M2 - both escaped the old pin).
	// `contains(` stays pinned as the array-membership form of the same thing.
	for (const [id, job] of Object.entries(suite))
		assert.doesNotMatch(
			String(job.if ?? ""),
			/label|contains\(/iu,
			`${id} must not be gated on a label - a skipped required check is a pass`,
		);
	// `contains(` is only hostile on a JOB (a step cannot skip its own job's
	// verdict), so the file-wide sweep pins the label half at every depth.
	const labelConditions = [];
	const sweep = (node, path) => {
		if (Array.isArray(node))
			return node.forEach((child, index) => sweep(child, `${path}[${index}]`));
		if (!node || typeof node !== "object") return undefined;
		for (const [key, value] of Object.entries(node)) {
			if (key === "if" && /label/iu.test(String(value)))
				labelConditions.push(`${path}.if = ${value}`);
			sweep(value, `${path}.${key}`);
		}
		return undefined;
	};
	sweep(suite, "jobs");
	assert.deepEqual(
		labelConditions,
		[],
		"no `if:` in this file may mention a label - a skipped required check is a pass",
	);

	// The aggregate body: fail-closed allowlist. On `pull_request` (or on-demand
	// `native_proofs=true`), a skipped or failed `native-proofs` MUST fail
	// `merge-gate` unless `needs.changes.outputs.pack` is literally `'false'`;
	// on `push` to `main` / `schedule` (and `workflow_dispatch` with
	// `native_proofs != true`), `native-proofs` legitimately skips.
	// The verdict now lives in scripts/merge-gate-verdict.mjs, so this contract
	// pins BOTH halves: the step still passes the event, the needs payload and the
	// diff-derived native scope, and the step still calls the module rather than
	// carrying its own copy of the decision.
	assert.ok(
		gate.steps.some(
			(step) =>
				step.env?.NEEDS === "${{ toJSON(needs) }}" &&
				step.env?.EVENT_NAME === "${{ github.event_name }}" &&
				step.env?.NATIVE_SCOPE === "${{ needs.changes.outputs.native }}",
		),
		"the gate step must read the diff-derived native scope, not a pack scope",
	);
	const body = gate.steps.map((step) => step.run ?? "").join("\n");
	assert.match(body, /merge-gate-verdict\.mjs/u);
	assert.match(body, /applyVerdict/u);
	// `changes` runs `--all`, so `pack` is true for every diff; a gate that still
	// read it for native selection would restore the queue-wide cost this change
	// removes.
	assert.doesNotMatch(body, /PACK_SCOPE/u);

	const runMergeGate = (
		needsPayload,
		{
			eventName = "pull_request",
			nativeScope = "true",
			nativeSkipAllowed = "",
		} = {},
	) => {
		const { bad } = gateVerdict({
			needs: needsPayload,
			eventName,
			nativeScope,
			nativeSkipAllowed,
		});
		return { status: bad.length ? 1 : 0 };
	};
	const allGreenSuite = Object.fromEntries(
		gate.needs.map((n) => [n, { result: "success" }]),
	);
	assert.equal(runMergeGate(allGreenSuite).status, 0);
	assert.equal(
		runMergeGate({
			...allGreenSuite,
			"native-proofs": { result: "skipped" },
		}).status,
		1,
		"a skipped native-proofs on pull_request when a native surface changed must fail merge-gate",
	);
	assert.equal(
		runMergeGate({
			...allGreenSuite,
			"native-proofs": { result: "failure" },
		}).status,
		1,
		"a failed native-proofs on pull_request must fail merge-gate",
	);
	assert.equal(
		runMergeGate(
			{ ...allGreenSuite, "native-proofs": { result: "skipped" } },
			{ eventName: "pull_request", nativeScope: "false" },
		).status,
		0,
		"native-proofs may skip when the diff proved it unnecessary",
	);
	assert.equal(
		runMergeGate(
			{ ...allGreenSuite, "native-proofs": { result: "skipped" } },
			{ eventName: "push", nativeScope: "true", nativeSkipAllowed: "true" },
		).status,
		0,
		"native-proofs legitimately skips on push to main",
	);
	assert.equal(
		runMergeGate(
			{ ...allGreenSuite, "native-proofs": { result: "skipped" } },
			{ eventName: "schedule", nativeScope: "true", nativeSkipAllowed: "true" },
		).status,
		0,
		"native-proofs legitimately skips on nightly schedule",
	);
	assert.equal(
		runMergeGate(
			{ ...allGreenSuite, "native-proofs": { result: "skipped" } },
			{ eventName: "workflow_dispatch", nativeScope: "true" },
		).status,
		1,
		"a skipped native-proofs on a dispatch that needs it must fail merge-gate",
	);
	// The hole this change closes, pinned so it cannot reopen: the old rule
	// keyed on `native_proofs` being REQUESTED, so a dispatch with the input
	// false certified a native-touching head with no proof behind it.
	assert.equal(
		runMergeGate(
			{ ...allGreenSuite, "native-proofs": { result: "skipped" } },
			{ eventName: "workflow_dispatch", nativeScope: "false" },
		).status,
		0,
		"a dispatch may skip only when the diff itself proved it unnecessary",
	);
	assert.equal(
		runMergeGate({
			...allGreenSuite,
			changes: { result: "skipped" },
		}).status,
		1,
		"changes must never skip in full-suite.yml",
	);

	// The ritual is the only way to EXIT the `Expected` state, so it is pinned
	// here with the workflow: both edits (remove, then add) and the label name.
	assert.equal(pkg.scripts["merge-gate"], "node scripts/merge-gate.mjs");
	const ritual = readFileSync(join(repoRoot, "scripts/merge-gate.mjs"), "utf8");
	assert.match(ritual, /ready-to-merge/u);
	assert.match(ritual, /"--remove-label"/u);
	assert.match(ritual, /"--add-label"/u);
	// ORDER, not just presence (round-1 review M3): on a label that is already
	// present the add delivers NO event, so an add-first ritual followed by the
	// remove delivers `unlabeled` - not a trigger - and leaves the head `Expected`
	// with the label gone. A stranded head is worse than an unarmed one.
	assert.ok(
		ritual.indexOf('"--remove-label"') < ritual.indexOf('"--add-label"'),
		"the ritual must remove BEFORE it adds: an add on a present label starts nothing",
	);
	assert.match(ritual, /"label",\s*"create"/u);
	assert.match(ritual, /full-suite\.yml/u);
});

/*
 * A18 - the merge gate has its verdict module ON DISK before it imports it.
 *
 * Why: the verdict moved from an inline heredoc into
 * scripts/merge-gate-verdict.mjs, but the `merge-gate` job had never had a
 * checkout (it never needed one). Full-suite run 45227197375 went green on every
 * suite job and then red on `Merge gate (full suite)` with ERR_MODULE_NOT_FOUND:
 * fail-closed, but a gate that can never pass. Four review/QA rounds ran the step
 * body from a working tree where the file existed, so only a contract on the job
 * SHAPE catches this before a runner does.
 *
 * The imported paths are derived from the step's `run` text and the module's own
 * relative imports are walked transitively (the same rule
 * scripts/test-publish-workflow.mjs applies to publish.yml's sparse lists), so
 * giving merge-gate-verdict.mjs an import without widening the sparse set fails
 * here. A bare package import is flagged too: a sparse checkout has no
 * node_modules, so the verdict must stay dependency-free.
 * Mutation: delete the checkout step; move it after the verdict step; drop
 * `scripts/merge-gate-verdict.mjs` from `sparse-checkout`; add
 * `import "./ci-scope.mjs"` to the verdict module.
 */
test("A18: the merge gate checks out every module its verdict step imports", () => {
	const gate = load(readFileSync(join(repoRoot, FULL_SUITE_YML), "utf8")).jobs[
		"merge-gate"
	];
	// Statement-anchored (line-start `import`/`export ... from`, side-effect
	// `import "x"`, and `import("x")`), so prose in comments such as
	// `from "a dispatch"` is not read as a module specifier.
	const importsOf = (text) =>
		[
			...text.matchAll(
				/^\s*(?:import|export)\s[^;]*?\bfrom\s*["']([^"']+)["']|^\s*import\s*["']([^"']+)["']|\bimport\(\s*["'`]([^"'`]+)["'`]\s*\)/gmu,
			),
		].map((match) => match[1] ?? match[2] ?? match[3]);

	const verdictAt = gate.steps.findIndex((step) =>
		importsOf(step.run ?? "").some((spec) => spec.startsWith("./scripts/")),
	);
	assert.ok(verdictAt >= 0, "the gate must import its verdict from ./scripts/");
	const checkoutAt = gate.steps.findIndex((step) =>
		/^actions\/checkout@/u.test(step.uses ?? ""),
	);
	assert.ok(
		checkoutAt >= 0 && checkoutAt < verdictAt,
		"merge-gate must check out the repository BEFORE the verdict step imports from it",
	);
	const checkout = gate.steps[checkoutAt];
	// No `continue-on-error`: a failed checkout must red the gate (fail-closed).
	assert.equal(checkout["continue-on-error"], undefined);
	assert.equal(checkout.with?.["persist-credentials"], false);

	// Transitive closure of repo-relative modules, starting from the step's run.
	const needed = new Set();
	const bare = [];
	const walk = (specs, fromDir) => {
		for (const spec of specs) {
			if (spec.startsWith("node:")) continue;
			if (!spec.startsWith(".")) {
				bare.push(spec);
				continue;
			}
			const path = join(fromDir, spec).replace(/^\.\//u, "");
			if (needed.has(path)) continue;
			needed.add(path);
			walk(
				importsOf(readFileSync(join(repoRoot, path), "utf8")),
				join(path, ".."),
			);
		}
	};
	walk(importsOf(gate.steps[verdictAt].run), ".");
	assert.ok(needed.has("scripts/merge-gate-verdict.mjs"));
	assert.deepEqual(
		bare,
		[],
		"a sparse checkout has no node_modules: the verdict must import no packages",
	);

	// No sparse list means the whole tree is checked out, which covers anything.
	const listed = checkout.with?.["sparse-checkout"];
	if (listed === undefined) return;
	assert.equal(checkout.with["sparse-checkout-cone-mode"], false);
	const sparse = new Set(
		String(listed)
			.split("\n")
			.map((line) => line.trim())
			.filter(Boolean),
	);
	assert.deepEqual(
		[...needed].filter((path) => !sparse.has(path)),
		[],
		"every module the verdict step imports must be in merge-gate's sparse checkout",
	);
});

/*
 * The ritual is a COMMAND, so the three ways it can strand a head are STATES, not
 * strings: a number that names no pull request, a pull request that is not open,
 * and a label event that starts NO run. Reported as success, each leaves the
 * operator believing a gate was armed while the head carries no verdict - and
 * `Expected` (never armed) renders exactly like `Expected` (queued), so there is
 * nothing to notice. This drives the SHIPPED script against a stub `gh` that
 * records every call, so "fails loudly" and "failed before mutating" are both
 * observed rather than read off the source - the core repository's copy of this
 * ritual shipped a silent success on the no-run path, which is exactly the class
 * of defect a source-string pin does not catch.
 * Mutation: return the no-run case to a console.log (status 0); swallow the
 * `pr view` failure; drop the `state !== "OPEN"` refusal; add before removing.
 */
test("A18: the merge-gate ritual fails loudly when nothing was armed", () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "ci-scope-merge-gate-")));
	const bin = join(dir, "bin");
	mkdirSync(bin, { recursive: true });
	const log = join(dir, "gh-calls.log");
	const stub = join(bin, "gh");
	// Records argv, then answers from the environment: the view is a fixture, the
	// run list is stamped at CALL time so it is always newer than the label event.
	writeFileSync(
		stub,
		[
			"#!/usr/bin/env bash",
			'printf "%s\\n" "$*" >> "$MERGE_GATE_STUB_LOG"',
			'case "$1 $2" in',
			"  'pr view')",
			'    if [ "$MERGE_GATE_STUB_VIEW_RC" != "0" ]; then',
			'      printf "%s\\n" "$MERGE_GATE_STUB_VIEW_STDERR" >&2',
			'      exit "$MERGE_GATE_STUB_VIEW_RC"',
			"    fi",
			'    printf "%s\\n" "$MERGE_GATE_STUB_VIEW_JSON"',
			"    ;;",
			"  'run list')",
			'    if [ "$MERGE_GATE_STUB_RUNS" = none ]; then',
			'      printf "%s\\n" "[]"',
			"    else",
			'      printf \'[{"databaseId":909001,"url":"https://example.test/runs/909001","status":"queued","conclusion":null,"createdAt":"%s"}]\\n\' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"',
			"    fi",
			"    ;;",
			"  *) exit 0 ;;",
			"esac",
			"",
		].join("\n"),
	);
	chmodSync(stub, 0o755);

	// The label is PRESENT, which is the state that needs the remove: an add on a
	// present label delivers no event, so every case below also has to show the
	// two edits in the right ORDER when they happen at all.
	const open = {
		number: 1771,
		url: "https://github.com/damianvtran/local-operator-ui/pull/1771",
		state: "OPEN",
		isDraft: false,
		headRefName: "ci/merge-gate",
		headRefOid: "c".repeat(40),
		labels: [{ name: "ready-to-merge" }],
	};
	const runRitual = (args, extra = {}) => {
		writeFileSync(log, "");
		const environment = {};
		for (const [key, value] of Object.entries(process.env)) {
			// A `CMUX_*` variable would leak this suite's host into the child, and
			// nothing in the child may answer for GitHub but the stub below.
			if (key.startsWith("CMUX_")) continue;
			environment[key] = value;
		}
		const result = spawnSync(
			"node",
			[join(repoRoot, "scripts/merge-gate.mjs"), ...args],
			{
				cwd: dir,
				encoding: "utf8",
				env: {
					...environment,
					PATH: `${bin}:${process.env.PATH}`,
					MERGE_GATE_STUB_LOG: log,
					MERGE_GATE_STUB_VIEW_JSON: JSON.stringify(open),
					MERGE_GATE_STUB_VIEW_RC: "0",
					MERGE_GATE_STUB_VIEW_STDERR: "",
					MERGE_GATE_STUB_RUNS: "one",
					// The bound is the WAIT, never the acknowledgement: one attempt
					// makes the failure path observable in a second, not half a minute.
					MERGE_GATE_POLL_ATTEMPTS: "1",
					MERGE_GATE_POLL_INTERVAL_MS: "0",
					...extra,
				},
			},
		);
		return {
			status: result.status,
			stdout: result.stdout ?? "",
			stderr: result.stderr ?? "",
			calls: readFileSync(log, "utf8"),
		};
	};

	// 1. No such pull request: loud, and nothing was mutated on the way out.
	const missing = runRitual(["4242"], {
		MERGE_GATE_STUB_VIEW_RC: "1",
		MERGE_GATE_STUB_VIEW_STDERR:
			"no pull requests found for branch ci/merge-gate",
	});
	assert.equal(
		missing.status,
		1,
		"a number that names no pull request must exit non-zero",
	);
	assert.match(missing.stderr, /no pull request #4242 to arm/u);
	assert.match(missing.stderr, /no pull requests found/u);
	assert.doesNotMatch(
		missing.calls,
		/--add-label|--remove-label|label create/u,
	);
	assert.doesNotMatch(missing.stdout, /Run \d+/u);

	// 2. Present but not OPEN: refused before any label edit.
	const closed = runRitual(["1771"], {
		MERGE_GATE_STUB_VIEW_JSON: JSON.stringify({ ...open, state: "MERGED" }),
	});
	assert.equal(closed.status, 1, "a merged pull request must exit non-zero");
	assert.match(closed.stderr, /#1771 is MERGED/u);
	assert.doesNotMatch(closed.calls, /--add-label|--remove-label|label create/u);

	// 3. The delivered event started no run: this is the defect the core copy had.
	const stranded = runRitual(["1771"], { MERGE_GATE_STUB_RUNS: "none" });
	assert.equal(
		stranded.status,
		1,
		"an armed label that starts no run must exit non-zero, not report success",
	);
	assert.match(
		stranded.stderr,
		/no `full-suite\.yml` pull_request run appeared/u,
	);
	assert.match(stranded.stderr, /is now ON #1771/u);
	assert.doesNotMatch(stranded.stdout, /Run \d+/u);

	// 4. Positive control: the same stub, with a run, still arms and reports it -
	// a stub that always failed would satisfy rows 1-3 without proving anything.
	const armed = runRitual(["1771"]);
	assert.equal(armed.status, 0, armed.stderr);
	assert.match(
		armed.stdout,
		/Run 909001 is queued: https:\/\/example\.test\/runs\/909001/u,
	);
	assert.match(armed.stdout, /Merge gate \(full suite\)/u);

	// The order the ritual actually CALLS, in both the failing and the arming
	// case: remove first, add second, label left ON.
	for (const scenario of [stranded, armed]) {
		const remove = scenario.calls.indexOf("--remove-label");
		const add = scenario.calls.indexOf("--add-label");
		assert.ok(remove >= 0, "a present label must be removed before re-adding");
		assert.ok(
			remove < add,
			"remove must come BEFORE add: an add on a present label starts nothing",
		);
	}
});
