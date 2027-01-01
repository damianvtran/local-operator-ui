#!/usr/bin/env node
/**
 * Every release script must reach its own entry point, whatever spelling the
 * caller used. One table, one invocation per script, driven through BOTH
 * spellings.
 *
 * WHY THIS FILE EXISTS. `release-push-guard.mjs` compared
 * `import.meta.url === pathToFileURL(process.argv[1]).href`, and through a
 * symlinked directory those two disagree — silently: the module loads, `main()`
 * never runs, nothing is printed and the process exits 0. That was fixed in the
 * guard alone (review round 2-3 of #204, R2-2) and left in the eight scripts
 * beside it in the same workflow steps, `derive-release.mjs` — the very next
 * command in that `run:` block — among them. The consequence there was not a
 * crash but an ANSWER: the workflow's `jq -r .release derivation.json` read the
 * empty file as `""`, took the "no release" branch, wrote `### No release` with
 * an empty reason and exited 0. A push carrying content was skipped behind a
 * green run.
 *
 * WHY A TABLE AND NOT ONE TEST. The defect was in nine files because it was
 * written once per file; a fix proven in one of them is what left the other
 * eight broken. `scripts/entry-point.mjs` is now the single implementation, and
 * this suite pins that every script goes through it, by exercising each script's
 * real CLI.
 *
 * WHY THE PHYSICAL HALF IS ASSERTED TOO. A test that only compared the two
 * spellings would pass if BOTH were silent no-ops — the same "passes for the
 * wrong reason" shape review round 3 caught in `release-push-guard.test.mjs`.
 * Each case therefore pins what the physical invocation actually does (its exit
 * status, and the line only that script prints), and then requires the symlinked
 * invocation to agree with it exactly.
 *
 * THE ENVIRONMENT IS HERMETIC. `gh` is stubbed on `PATH` with a fixed release
 * list and no network, the token variables are removed so no case can quietly
 * reach the API, and every case runs in a throwaway directory. Nothing here
 * reads, writes or dispatches anything.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
	chmodSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

/** The shipped directory, resolved to the module loader's own (physical) URL. */
const SCRIPTS = dirname(
	fileURLToPath(new URL("./entry-point.mjs", import.meta.url)),
);

// Invalid mode is rejected before plan(), file IO or runner launch. The CLI
// must refuse identically via physical and symlink spellings, never silent0.
const desktopShardRefusal = {
	script: "desktop-test-shards.mjs",
	args: ["invalid-mode"],
	status: 1,
	stdout: /^$/,
	stderr:
		/Desktop shard proof failed: Expected explicit plan \(metadata-only\), run, receipt or verify mode/,
};

/** `pnpm test:desktop`'s derived-inventory entry: a bad mode must refuse aloud. */
const desktopInventoryRefusal = {
	script: "desktop-test-inventory.mjs",
	args: ["invalid-mode"],
	status: 1,
	stdout: /^$/,
	stderr: /Desktop test inventory failed: Expected `list` or `run/,
};

// Refuse before git/build IO: this case must run even through a symlink.
const musicEvidenceRefusal = {
	script: "music-storybook-evidence.mjs",
	args: ["invalid-mode"],
	status: 1,
	stdout: /^$/,
	stderr: /Expected scope or manifest <static-output>/,
};

/** A `package.json` shaped like this repository's: tab-indented, one version line. */
const packageJson = (version) =>
	`{\n\t"name": "local-operator-ui",\n\t"version": "${version}",\n\t"private": true\n}\n`;

/** The release list `gh` answers with. `v0.24.0` is the newest plain release and
 * carries an arm64 archive, so it is both the version anchor (what has been
 * spent) and the incumbent (what a user could be running). */
const RELEASES = [
	{
		tag_name: "v0.24.0",
		prerelease: false,
		draft: false,
		published_at: "2026-09-15T00:00:00Z",
		assets: [
			{ name: "local-operator-ui-0.24.0-arm64.zip" },
			{ name: "local-operator-ui-0.24.0-x64.zip" },
		],
	},
];

/**
 * A stub `gh` that answers the releases page and FAILS everything else.
 *
 * Failing rather than returning an empty list is deliberate: a case that reached
 * an endpoint this stub does not model would otherwise be tested against a
 * silently empty answer, which is the defect class this whole file is about.
 */
function stubBin(root) {
	const bin = join(root, "stub-bin");
	mkdirSync(bin, { recursive: true });
	const gh = join(bin, "gh");
	writeFileSync(
		gh,
		[
			"#!/bin/sh",
			'case "$*" in',
			`  *repos/*/releases*) printf '%s' '${JSON.stringify(RELEASES)}' ;;`,
			'  *) echo "stub gh: unmodelled call: gh $*" >&2; exit 1 ;;',
			"esac",
			"",
		].join("\n"),
	);
	chmodSync(gh, 0o755);
	return bin;
}

/**
 * The environment every case runs in: this process's environment minus the
 * variables that would let a script reach a forge, with the stub `gh` first on
 * `PATH`. `GIT_*` is pinned so the operator's own git config cannot change what
 * these scratch repositories look like.
 */
function caseEnv(bin, extra = {}) {
	const env = {
		PATH: `${bin}:${process.env.PATH}`,
		HOME: process.env.HOME,
		TMPDIR: process.env.TMPDIR,
		LANG: process.env.LANG,
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_SYSTEM: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_AUTHOR_NAME: "Entry Point Test",
		GIT_AUTHOR_EMAIL: "entry-point@example.invalid",
		GIT_COMMITTER_NAME: "Entry Point Test",
		GIT_COMMITTER_EMAIL: "entry-point@example.invalid",
		GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
		GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
		...extra,
	};
	return env;
}

/**
 * The scripts this file drives, and for each: an invocation that decides something
 * without a forge or a network, and what the PHYSICAL run of it does.
 *
 * The invocation matters as much as the assertion. Every one of these either
 * succeeds with a line only that script prints, or refuses in its own words —
 * both of which prove the script RAN, rather than merely that a process exited.
 *
 * The last four are the gates a WORKFLOW runs with nothing but an exit status to
 * read, which is why they are here rather than only in the release tables: QA
 * reproduced a genuinely failing gate becoming a passing one by reaching
 * `check-packaged-closure.mjs` and `verify-macos-artifacts.mjs` through a symlinked
 * spelling, and `ci.yml`'s Runtime Dependencies job read `check-runtime-deps.mjs`'s
 * silence the same way. `scripts/require-report.sh` now refuses that shape in the
 * steps themselves; this table is what proves the scripts can no longer produce it.
 */
function cases(root) {
	const plain = join(root, "plain");
	mkdirSync(plain, { recursive: true });
	writeFileSync(join(plain, "package.json"), packageJson("0.24.1"));
	// An empty build output: what a gate sees when the packaging step that should
	// have filled `dist` did not run. Each of the three build gates below must refuse
	// it rather than report success over an artifact set that is not there.
	const emptyDist = join(root, "empty-dist");
	mkdirSync(emptyDist, { recursive: true });
	/*
	 * A directory with no `python3` in it, for the one case that drives the frame
	 * sweep's CLI: the sweep's own answer is a whole-tree decode of every committed
	 * frame (minutes long, so `evidence-run-guard.test.mjs` drives THAT with
	 * synthetic evidence), while what this table can pin is the refusal path - and
	 * the refusal is the property the whole file exists for.
	 */
	const noPython = join(root, "no-python");
	mkdirSync(noPython, { recursive: true });
	const scriptsScope = scriptsScopeRepo(root);
	const classifier = classifierRepo(root);
	/*
	 * The payload scan's two answers, built from the shapes it exists for rather
	 * than a paraphrase of them: an ordinary long line, which is a log a reader
	 * can still read, and the multi-megabyte `data:` frame that stalled shard 2/3
	 * at its 50-minute cap. The second is 8 MB of base64 on ONE line, which is
	 * what the incident measured (8,264,707 bytes).
	 */
	const quietLog = join(root, "quiet-suite.log");
	writeFileSync(
		quietLog,
		["# Subtest: an ordinary reading", `ok 1 - ${"x".repeat(64_000)}`, ""].join(
			"\n",
		),
	);
	const payloadLog = join(root, "payload-suite.log");
	writeFileSync(
		payloadLog,
		[
			"# Subtest: a superseded refusal ends the loop",
			`#     at desktopResult (data:text/javascript;base64,${"QUJD".repeat(2_000_000)}:50450:21)`,
			"",
		].join("\n"),
	);
	return [
		{ ...desktopShardRefusal, cwd: plain, env: {} },
		{ ...desktopInventoryRefusal, cwd: plain, env: {} },
		{ ...musicEvidenceRefusal, cwd: plain, env: {} },
		{
			// `full-suite.yml`'s native-scope step. The refusal path is what this table
			// can pin without a checkout: an unknown argument must stop the step rather
			// than exit 0 with no output file, which the workflow would read as unset
			// scope - and unset scope runs the lane, so a silent pass here would be a
			// gate that cannot be narrowed AND cannot be trusted.
			script: "native-scope.mjs",
			args: ["--nope"],
			cwd: plain,
			env: {},
			status: 2,
			stdout: /^$/,
			stderr: /^native-scope: unknown argument: --nope\n$/,
		},
		{
			// Technical help exercises the real shared entry door without sealing
			// outputs or loading Python/core/native/network/keychain prerequisites.
			script: "model-uncertainty-native.mjs",
			args: ["--help"],
			cwd: plain,
			env: {},
			status: 0,
			stdout: /^model-uncertainty-native: --write-build-receipt <path>\n$/,
			stderr: /^$/,
		},
		{
			script: "desktop-suite-checkpoints.mjs",
			args: ["invalid-mode", "unused-state"],
			cwd: plain,
			env: {},
			status: 1,
			stdout: /^$/,
			stderr: /Desktop checkpoint supervision failed: Usage:/,
		},
		{
			// ci.yml consumes the real installed identity, not an import-only
			// module. Drive its successful answer from this installed checkout so
			// both spellings must resolve jsdom/nwsapi and hash the actual locks.
			script: "desktop-test-lane-bound.mjs",
			args: ["--identity", join(SCRIPTS, "onboarding-stage.test.mjs")],
			cwd: join(SCRIPTS, ".."),
			env: {},
			status: 0,
			stdout: /"nwsapi":\{"path":"[^"]+","version":"[^"]+"\}/,
			stderr: /^$/,
		},
		{
			// Reject the SHA before any Linux/compiler/dependency control can start.
			// This is the diagnostic's own CLI verdict, not a blanket exemption.
			script: "onboarding-desktop-diagnostic.mjs",
			args: ["not-a-commit", join(root, "unused-diagnostic-output")],
			cwd: plain,
			env: {},
			status: 1,
			stdout: /^$/,
			stderr: /onboarding diagnostic: Expected a full lowercase commit SHA/,
		},
		{
			// The only case that MUTATES its working directory: each spelling gets its
			// own, or the second would be tested against the first's edit.
			script: "apply-release-bump.mjs",
			args: ["--version", "9.9.9"],
			cwd: null,
			env: {},
			status: 0,
			stdout: /^package\.json version -> 9\.9\.9 \(one line changed\)$/m,
			stderr: /^$/,
		},
		{
			// The WebAuthn entitlement renderer: the refusal a release job must fail on
			// rather than render a group nothing can authorize. This case pins the first
			// check (a missing destination), which happens before any secret is read,
			// so it needs no environment and reaches no keychain.
			script: "render-mac-entitlements.mjs",
			args: [],
			cwd: plain,
			env: {},
			status: 1,
			stdout: /^$/,
			stderr: /--out <path> is required/,
		},
		{
			// And the render itself, over the COMMITTED plist with NO profile: this is the
			// shipped default since the 0.29.6 incident, and the half a test can drive
			// without a signing identity or a Developer ID profile. It writes the plist
			// unchanged (no restricted claim, so the app launches) and says what that
			// means for passkeys. The destination is inside the throwaway root, so the two
			// spellings of the invocation cannot collide.
			script: "render-mac-entitlements.mjs",
			args: [
				"--out",
				join(plain, "rendered-entitlements.plist"),
				"--team-id",
				"AB12CD34EF",
			],
			cwd: plain,
			env: {},
			status: 0,
			stdout:
				/^render-mac-entitlements: wrote the committed entitlements \(no keychain access group, no provisioning profile\) to .*passkeys stay inert$/m,
			stderr: /^$/,
		},
		{
			/*
			 * The CI assembled-app frame producer, driven on its PERMISSION DOOR rather
			 * than its happy path: `--case` naming a scenario and `--leg` a side, and with
			 * neither a scenario in its table nor the three environment names its parent
			 * supplies, refuses on stderr and exits 1 BEFORE any artifact root is created,
			 * any fixture starts or any Electron binary is resolved - so this case costs a
			 * process spawn and touches nothing native. Its real work needs macOS
			 * Electron, a compiled app and a fixture daemon, which is why the cases
			 * themselves are exercised only inside `ci.yml`'s macOS NPX leg and never here.
			 */
			script: "asks-app-regression.mjs",
			args: ["--case", ""],
			cwd: plain,
			env: {},
			status: 1,
			stdout: /^$/,
			stderr:
				/asks-app-regression: --case needs <scenario> from .+ --leg control\|candidate and ASKS_APP_ROOT, ASKS_OUTPUT, ASKS_RECORDS/,
		},
		{
			/*
			 * The notifications native scene (`ci.yml`'s ephemeral GitHub-hosted macOS
			 * leg), driven on its REFUSAL rather than its run: with none of the
			 * sanctioning environment it names every missing condition on stderr and
			 * exits 1 before the driver is imported, any backend is spawned or any
			 * window could be shown. That refusal is the scene's whole safety
			 * property - it must never take a person's foreground - so it is the half
			 * worth pinning through both spellings; the run itself needs a compiled
			 * app, a pinned core and a hosted runner, and exists only in that leg.
			 */
			script: "notifications-app-scene.mjs",
			args: [],
			cwd: plain,
			env: {},
			status: 1,
			stdout: /^$/,
			stderr:
				/^notifications native scene refused: this environment cannot honestly own a foreground desktop\. Missing LOCAL_OPERATOR_UI_NATIVE_SCENE=notifications, CI=true, GITHUB_ACTIONS=true, RUNNER_ENVIRONMENT=github-hosted, .*LOCAL_OPERATOR_CORE_BIN, LOCAL_OPERATOR_CORE_PYTHON, LOCAL_OPERATOR_CORE_REF\. No headless fallback is taken/,
		},
		{
			// Refusal must precede Electron resolution through either entry spelling.
			script: "app-icon-badge-scene.mjs",
			args: [],
			cwd: plain,
			env: {},
			status: 1,
			stdout: /^$/,
			stderr:
				/native badge scene refused: CI=true, GITHUB_ACTIONS=true, GitHub-hosted runner/,
		},
		{
			// The group, asked for WITHOUT the profile that authorizes it: the door stays
			// shut, and it shuts on an exit status rather than on a warning. This is the
			// half-open state that produced the unlaunchable 0.29.6 bundle.
			script: "render-mac-entitlements.mjs",
			args: [
				"--out",
				join(plain, "never-rendered.plist"),
				"--team-id",
				"AB12CD34EF",
				"--profile",
				join(plain, "absent.provisionprofile"),
			],
			cwd: plain,
			env: {},
			status: 1,
			stdout: /^$/,
			stderr: /does not name a readable provisioning profile/,
		},
		{
			script: "release-baseline.mjs",
			args: ["--json"],
			cwd: plain,
			env: {},
			status: 0,
			stdout: /"tag": "v0\.24\.0"/,
			stderr: /^$/,
		},
		{
			// No token: the script refuses before it reaches the API, which is the
			// refusal the signed-update workflow depends on.
			script: "release-candidate.mjs",
			args: ["--release-tag", "v0.24.0"],
			cwd: plain,
			env: {},
			status: 1,
			stdout: /^$/,
			stderr: /GH_TOKEN is required to resolve the tag/,
		},
		{
			// The workflow passes an empty directory argument after a failed download.
			// Pin the typed refusal so skipping the guarded CLI cannot look green.
			script: "signed-update-verdict.mjs",
			args: [""],
			cwd: plain,
			env: { GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_RUN_ID: "12345" },
			status: 1,
			stdout:
				/^Signed update proof: BLOCKED \(workflow_dispatch, run 12345\) — NO_PROOF_ARTIFACT:/,
			stderr: /^$/,
		},
		{
			script: "release-state.mjs",
			args: ["open"],
			cwd: plain,
			env: {},
			status: 1,
			stdout: /^$/,
			stderr: /RELEASE_TAG must match vX\.Y\.Z/,
		},
		{
			script: "upload-release.mjs",
			args: [],
			cwd: plain,
			env: {},
			status: 1,
			stdout: /^$/,
			stderr: /RELEASE_TAG must match vX\.Y\.Z/,
		},
		{
			script: "verify-computer-companion.mjs",
			args: ["--help"],
			cwd: plain,
			env: {},
			status: 0,
			stdout: /^verify-computer-companion: --dist <dir>/,
			stderr: /^$/,
		},
		{
			script: "validate-release.mjs",
			args: [],
			cwd: plain,
			env: {},
			status: 1,
			stdout: /^$/,
			stderr: /RELEASE_TAG must match vX\.Y\.Z/,
		},
		{
			// The guard the version-bump workflow runs. Its verdict lines go to stdout
			// and an unset title is refused on stderr, which is why the workflow can
			// tell "answered" from "said nothing".
			script: "version-bump-guard.mjs",
			args: [],
			cwd: plain,
			env: {},
			status: 1,
			stdout: /^$/,
			stderr: /PR_TITLE is not set/,
		},
		{
			// `publish.yml` runs this three times and `signed-update-candidate.yml`
			// once, over the artifact set the build produced; an empty `dist` is the
			// refusal every one of those steps must see rather than a silent pass.
			script: "check-packaged-closure.mjs",
			args: ["--dist", emptyDist],
			cwd: plain,
			env: {},
			status: 1,
			stdout: /^$/,
			stderr: /no app\.asar under/,
		},
		{
			// The same gate over the same empty output: `publish.yml` and
			// `signed-update-candidate.yml` both call it through `pnpm
			// verify-macos-artifacts`, whose consumer is the exit status.
			script: "verify-macos-artifacts.mjs",
			args: ["--dist", emptyDist],
			cwd: plain,
			env: {},
			status: 1,
			stdout: /No packaged app found under/,
			stderr: /^$/,
		},
		{
			// `publish.yml` runs this in both non-macOS build jobs over the unpacked
			// app electron-builder leaves behind. An empty `dist` is the refusal those
			// steps must see rather than a pass over nothing: the check cannot pass
			// on a directory tree it found nothing in.
			script: "verify-bundled-uv.mjs",
			args: ["--dist", emptyDist, "--platform", "win32"],
			cwd: plain,
			env: {},
			status: 1,
			stdout: /^$/,
			stderr: /no win-\*-unpacked directory/,
		},
		{
			// `publish.yml`'s Linux build: the update information is embedded into
			// the AppImage toolset before the build, and the built AppImage is
			// asserted (with its `.zsync` written) after it. Driven with an empty
			// dist - the shape the step sees when packaging did not run - so its
			// refusal is pinned rather than assumed: a finalize that exited 0 over
			// a directory holding no AppImage would ship an un-updatable release
			// behind a green step.
			script: "appimage-update-info.mjs",
			args: ["finalize", "--dist", emptyDist],
			cwd: plain,
			env: {},
			status: 1,
			stdout: /^$/,
			stderr: /Expected exactly one \*\.AppImage under .*found 0/,
		},
		{
			// `pnpm notarize-dmg` in both release workflows. On a macOS runner with no
			// `NOTARIZE=true` and no `.env.build` it skips loudly, which is the line
			// that keeps `require-report.sh` from reading a skip as a silence; on the
			// Linux runner this file's contract step uses, it skips for not being macOS.
			// Either way it ANSWERS, which is the property this table is about.
			script: "notarize-artifacts.mjs",
			args: ["--dist", emptyDist],
			cwd: plain,
			env: {},
			status: 0,
			stdout: /Skipping disk image notarization/,
			stderr: /^$/,
		},
		{
			// `publish.yml`'s macOS feed merge, the step that keeps the OTHER
			// architecture's entries alive across the second `electron-builder` pass.
			// Driven with a dist that holds no feed: `--merge` must then REFUSE
			// rather than exit 0 having done nothing, because a silent no-op here
			// publishes a feed that offers updates to one architecture only — the
			// exact class of silence this file exists to rule out.
			script: "merge-update-feed.mjs",
			args: ["--merge", "--dist", emptyDist, "--state", emptyDist],
			cwd: plain,
			env: {},
			status: 1,
			stdout: /^$/,
			stderr: /No macOS update feed was merged/,
		},
		{
			// `ci.yml`'s Runtime Dependencies job. Reads this repository's own manifest
			// through an absolute path derived from its module URL, so the answer is the
			// allowlist summary whatever the working directory is.
			script: "check-runtime-deps.mjs",
			args: [],
			cwd: plain,
			env: {},
			status: 0,
			stdout: /production dependencies, all on the runtime allowlist/,
			stderr: /^$/,
		},
		{
			// `ci.yml`'s Guards job, through `pnpm test:guards`. `--json` lists rather
			// than runs, and the guard list is checked against the inventory it derives
			// from its own module URL, so a plain cwd still answers about THIS tree.
			script: "affected-tests.mjs",
			args: ["--guards", "--json"],
			cwd: plain,
			env: {},
			status: 0,
			stdout: /"guards": \[\n\s+"scripts\/affected-tests\.test\.mjs"/,
			stderr: /^$/,
		},
		{
			// `ci.yml`'s release contracts step. Derives the workflows directory, the
			// plugin's guard list and the script table from its own module URL, so the
			// answer is the same summary whatever the working directory is.
			script: "check-build-env.mjs",
			args: [],
			cwd: plain,
			env: {},
			status: 0,
			stdout: /build steps carry all \d+ variables/,
			stderr: /^$/,
		},
		{
			// The structural evidence gate CI runs: its checkout and its git reads
			// come from its own module URL, so a run from a plain cwd answers about
			// THIS tree - the verdict line names the tracked file count, which is
			// the thing a silent no-op would leave missing.
			script: "check-evidence-structure.mjs",
			args: [],
			cwd: plain,
			env: {},
			status: 0,
			stdout:
				/Evidence structure holds: \d+ tracked files under docs\/evidence\//,
			stderr: /^$/,
		},
		{
			// `ci.yml`'s Condense Parity Fixture job, which reads an exit status and
			// nothing else. The comparison is derived from the module's own URL (the
			// generator pins `absWorkingDir: ROOT` because a cwd-relative one wrote
			// `../../../Users/...` into the committed fixture), so a run from a plain
			// cwd still compares THIS tree - and the verdict line names the case count
			// and the fixture's digest, which is exactly what a run that resolved
			// nothing would leave missing.
			script: "generate-condense-parity.mjs",
			args: ["--check"],
			cwd: plain,
			env: {},
			status: 0,
			stdout:
				/condense parity fixture is current: \d+ cases, sha256 [0-9a-f]{12}/,
			stderr: /^$/,
		},
		{
			// `ci.yml`'s Lint job, on a scratch repository whose `main` is HEAD: the whole
			// verdict path runs (base resolution, merge base, changed-file scan) and
			// answers in its own words, with no biome invocation to depend on and nothing
			// to clean up. A gate that exits 0 without printing is the shape
			// `require-report.sh` refuses in the step, and this is what proves this script
			// cannot produce it.
			script: "check-scripts-lint.mjs",
			args: [],
			cwd: scriptsScope,
			env: {},
			status: 0,
			stdout: /check-scripts-lint: no file under scripts\/ changed since main/,
			stderr: /^$/,
		},
		{
			// `ci.yml`'s payload-scan step, on the shape it must NOT complain about:
			// an ordinary long line is not a payload, and a gate that fires on one is a
			// gate the next reader routes around.
			script: "ci-log-guard.mjs",
			args: ["check", quietLog],
			cwd: plain,
			env: {},
			status: 0,
			stdout: /ci-log-guard: clean/,
			stderr: /^$/,
		},
		{
			// ...and on the shape it exists for: the 8 MB `data:` frame from the
			// incident, named by rule, frame and the file it came from, in a finding
			// short enough that a reader can act on it.
			script: "ci-log-guard.mjs",
			args: ["check", payloadLog],
			cwd: plain,
			env: {},
			status: 1,
			stdout:
				/::error::ci-log-guard \[data-uri\][\s\S]*desktopResult[\s\S]*data-uri=1, oversized-line=1/,
			stderr: /^$/,
		},
		{
			// `ci.yml`'s Change Scope job, which runs the classifier from a COPY placed
			// outside the checkout. That copy is the whole reason this module resolves its
			// repository from the INVOCATION directory instead of from its own path, and a
			// workflow-invoked script has to answer through both spellings or a silent
			// no-op hides in one of them: a copy whose git calls all failed answers "run
			// everything" while its log says it classified something, which is the shape
			// the backend repository shipped and only noticed under review. The diff here
			// is prose-only, so the answer this case pins is the one where every flag is
			// FALSE - and a broken root would answer true for all of them.
			// WHAT MAKES THIS DISCRIMINATE IS THE FIXTURE'S OWN BASE SHA, and it is the one
			// thing here a module resolving the WRONG repository cannot produce: the
			// fixture is a fresh `mkdtemp` repository, so its commit id is one the checkout
			// running this test can never have. Its parsed PATHS (`docs/BUILD.md` ->
			// `docs`) and its flags are not enough on their own, because a host-resolving
			// module prints exactly those whenever the host's own `HEAD^1..HEAD` happens
			// to be a prose-only `docs/BUILD.md` change too - measured, and the reason
			// this case used to stay green under the very mutation its comment names. The
			// paths stay in the pattern as well: they pin WHICH paths were read, and the
			// SHA pins WHOSE repository they came from.
			script: "ci-scope.mjs",
			args: ["--event", "pull_request", "--base", "HEAD^1"],
			cwd: classifier.dir,
			env: {},
			status: 0,
			stdout: new RegExp(
				// A template literal rather than a regex literal: the assertion has to carry a
				// value from outside it, and a literal cannot interpolate.
				`- diff base: \`HEAD\\^1\` \\(\`${classifier.base}\`\\)[\\s\\S]*\`docs/BUILD\\.md\` -> \`docs\`[\\s\\S]*\`lint\` = \\*\\*false\\*\\*[\\s\\S]*\`pack\` = \\*\\*false\\*\\*`,
			),
			stderr: /^$/,
		},
		{
			/*
			 * The frame sweep's CLI, and the half of it a table like this CAN drive.
			 *
			 * `check-evidence.mjs`'s answer is a decode of every committed frame - an
			 * eleven-minute sweep on CI - so it is not a case this table can run to
			 * completion, and its success path is driven where synthetic evidence is
			 * cheap (`scripts/evidence-run-guard.test.mjs`). What IS pinned here is the
			 * property this whole file exists for: reached with no `python3` on `PATH`,
			 * the guard that owns the machine-wide lease cannot start, and the script has
			 * to say so and exit non-zero rather than exit 0 having checked nothing.
			 *
			 * It is a real test of the entry-point comparison rather than a formality:
			 * this message is printed from INSIDE the `isEntryPoint(import.meta.url)`
			 * branch, so a broken comparison - or a symlinked spelling that defeats it -
			 * leaves both invocations exiting 0 with no output, which is the silent-zero
			 * shape, and this case fails on the status.
			 */
			script: "check-evidence.mjs",
			args: [],
			cwd: plain,
			env: { PATH: noPython },
			status: 1,
			stdout: /^$/,
			stderr: /^Evidence check BLOCKED: guarded worker failed/,
		},
		{
			script: "prune-actions-caches.mjs",
			args: ["--keep-main-per-family", "0"],
			cwd: plain,
			env: {},
			status: 2,
			stdout: /^$/,
			stderr: /^prune-actions-caches: Invalid --keep-main-per-family/,
		},
	];
}

/**
 * The second case in this table that needs a git checkout, and it needs one for
 * the opposite reason to `scriptsScopeRepo`: the change-scope classifier diffs a
 * BASE revision against HEAD, so it needs history rather than a single commit.
 *
 * `HEAD^1` is a prose-only change, which is the interesting answer - every flag
 * false, the version guard and the classifier as the whole run - and it is the
 * same answer whatever the working directory is, because the module resolves the
 * repository from its invocation directory and this case passes no `--root`.
 */
function classifierRepo(root) {
	const dir = join(root, "change-scope");
	mkdirSync(join(dir, "docs"), { recursive: true });
	writeFileSync(join(dir, "package.json"), packageJson("0.24.1"));
	writeFileSync(join(dir, "docs", "BUILD.md"), "# build\n");
	const git = (...args) =>
		execFileSync("git", args, {
			cwd: dir,
			encoding: "utf8",
			env: caseEnv(join(root, "unused")),
		});
	git("init", "--quiet", "-b", "main");
	git("add", "-A");
	git("commit", "--quiet", "-m", "the base revision");
	// The base revision's own commit id, returned because it is the one assertion a
	// case can make that no other repository can satisfy: see the `ci-scope.mjs` case,
	// which needs a module resolving the WRONG repository to fail it for its own
	// reason rather than pass on a coincidence.
	const base = git("rev-parse", "HEAD").trim();
	writeFileSync(join(dir, "docs", "BUILD.md"), "# build\n\nmore prose\n");
	git("add", "-A");
	git("commit", "--quiet", "-m", "a prose-only change");
	return { dir, base };
}

/**
 * The one case in this table that needs a git checkout rather than a directory.
 *
 * `check-scripts-lint.mjs` resolves the repository root with `git rev-parse
 * --show-toplevel` and compares against a base branch, so a plain folder cannot
 * drive it at all. Here `main` IS `HEAD`, which is what makes the case free: the
 * gate's whole verdict path runs - base resolution, merge base, changed-file scan
 * over a tree that has one committed file under `scripts/` - and it answers in its
 * own words, so the assertion is that this script cannot be a silent zero rather
 * than that biome happened to agree about something.
 */
function scriptsScopeRepo(root) {
	const dir = join(root, "scripts-scope");
	mkdirSync(join(dir, "scripts"), { recursive: true });
	writeFileSync(join(dir, "package.json"), packageJson("0.24.1"));
	writeFileSync(join(dir, "scripts", "clean.mjs"), "export const value = 1;\n");
	const git = (...args) =>
		execFileSync("git", args, {
			cwd: dir,
			encoding: "utf8",
			env: caseEnv(join(root, "unused")),
		});
	git("init", "--quiet", "-b", "main");
	git("add", "-A");
	git(
		"commit",
		"--quiet",
		"-m",
		"a checkout the scope gate can read a base from",
	);
	return dir;
}

/** A directory holding one `package.json`, made fresh for a single invocation. */
function freshPackageDir(root) {
	const dir = mkdtempSync(join(root, "package-"));
	writeFileSync(join(dir, "package.json"), packageJson("0.24.1"));
	return dir;
}

/** Run one case's script, spelled either physically or through the symlinked
 * directory, and report everything a caller could act on. A case with no `cwd`
 * gets a fresh one, because it writes to it. */
function run(spelling, kase, bin, root) {
	let status = 0;
	let stdout = "";
	let stderr = "";
	try {
		stdout = execFileSync(process.execPath, [spelling, ...kase.args], {
			cwd: kase.cwd ?? freshPackageDir(root),
			encoding: "utf8",
			env: caseEnv(bin, kase.env),
			stdio: ["ignore", "pipe", "pipe"],
		});
	} catch (error) {
		status = error.status;
		stdout = error.stdout ?? "";
		stderr = error.stderr ?? "";
	}
	return { status, stdout, stderr };
}

test("every release script runs when it is reached through a symlinked path", () => {
	const root = mkdtempSync(join(tmpdir(), "release-entry-point-"));
	try {
		const bin = stubBin(root);
		const link = join(root, "linked-scripts");
		// The property the whole file rests on, asserted rather than assumed: the
		// spelling the process is handed is NOT the physical path. A real directory
		// here would make every case below exercise nothing while still passing.
		symlinkSync(SCRIPTS, link);
		assert.notEqual(
			realpathSync(link),
			link,
			"the symlinked spelling must differ from the physical path",
		);

		for (const kase of cases(root)) {
			const physical = run(join(SCRIPTS, kase.script), kase, bin, root);
			// The physical half first: without it, two silent no-ops would compare equal.
			assert.equal(
				physical.status,
				kase.status,
				`${kase.script}: physical invocation exited ${physical.status}, expected ${kase.status}\n${physical.stderr}`,
			);
			assert.match(physical.stdout, kase.stdout, kase.script);
			assert.match(physical.stderr, kase.stderr, kase.script);

			const linked = run(join(link, kase.script), kase, bin, root);
			assert.equal(
				linked.status,
				physical.status,
				`${kase.script} through a symlinked path exited ${linked.status} where the physical path exited ${physical.status}`,
			);
			assert.equal(linked.stdout, physical.stdout, kase.script);
			// The symlinked run's message is the same script refusing for the same
			// reason; only the paths inside it may differ, and none of these print one.
			assert.equal(linked.stderr, physical.stderr, kase.script);
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("music evidence CLI refuses through physical and symlinked paths", () => {
	const root = mkdtempSync(join(tmpdir(), "music-entry-point-"));
	try {
		const bin = stubBin(root);
		const link = join(root, "linked-scripts");
		symlinkSync(SCRIPTS, link);
		assert.notEqual(realpathSync(link), link);
		const kase = { ...musicEvidenceRefusal, cwd: root, env: {} };
		const physical = run(join(SCRIPTS, kase.script), kase, bin, root);
		assert.equal(physical.status, kase.status);
		assert.match(physical.stdout, kase.stdout);
		assert.match(physical.stderr, kase.stderr);
		const linked = run(join(link, kase.script), kase, bin, root);
		assert.deepEqual(linked, physical);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("checkpoint supervisor CLI refuses through physical and symlinked paths", () => {
	const root = mkdtempSync(
		join(
			process.env.LOCAL_OPERATOR_SCRATCHPAD ?? tmpdir(),
			"checkpoint-entry-point-",
		),
	);
	try {
		const bin = stubBin(root);
		const kase = cases(root).find(
			(entry) => entry.script === "desktop-suite-checkpoints.mjs",
		);
		assert.ok(kase);
		const alias = join(root, "linked-scripts");
		symlinkSync(SCRIPTS, alias);
		const direct = run(join(SCRIPTS, kase.script), kase, bin, root);
		const linked = run(join(alias, kase.script), kase, bin, root);
		assert.equal(direct.status, 1);
		assert.match(direct.stderr, kase.stderr);
		assert.equal(direct.stdout, "");
		assert.deepEqual(linked, direct);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("desktop diagnostic identity CLI answers identically through direct and symlinked paths", () => {
	const root = mkdtempSync(
		join(
			process.env.LOCAL_OPERATOR_SCRATCHPAD ?? tmpdir(),
			"diagnostic-entry-point-",
		),
	);
	try {
		const bin = stubBin(root);
		const kase = cases(root).find(
			(entry) => entry.script === "desktop-test-lane-bound.mjs",
		);
		assert.ok(kase, "workflow identity CLI must be in the driven table");
		const alias = join(root, "linked-scripts");
		symlinkSync(SCRIPTS, alias);
		assert.notEqual(realpathSync(alias), alias);
		const direct = run(join(SCRIPTS, kase.script), kase, bin, root);
		const linked = run(join(alias, kase.script), kase, bin, root);
		assert.equal(direct.status, 0, direct.stderr);
		assert.match(direct.stdout, kase.stdout);
		assert.equal(direct.stderr, "");
		assert.equal(linked.status, 0, linked.stderr);
		assert.equal(
			linked.stdout,
			direct.stdout,
			"a symlinked CLI must not silently do nothing",
		);
		assert.equal(linked.stderr, direct.stderr);
		const identity = JSON.parse(direct.stdout);
		assert.equal(identity.node, process.version);
		assert.equal(identity.checkoutSha.length, 40);
		assert.equal(identity.installedLockSha256.length, 64);
		assert.equal(identity.checkoutLockSha256.length, 64);
		assert.ok(identity.jsdom.path);
		assert.ok(identity.jsdom.version);
		assert.ok(identity.nwsapi.path);
		assert.ok(identity.nwsapi.version);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a script reached through a symlinked NAME answers too, not just a symlinked directory", () => {
	// The other spelling of the same defect, and the one the table above does not
	// cover: `ln -s scripts/check-runtime-deps.mjs /tmp/alias.mjs && node
	// /tmp/alias.mjs`. Node loads the module through its REAL path while
	// `process.argv[1]` is the alias, so a lexical comparison disagrees for the same
	// reason a symlinked directory makes it disagree — measured on the commit this
	// branch starts from: exit 0, no output, against 610 bytes of allowlist summary
	// when the same script is reached by its own name.
	const root = mkdtempSync(join(tmpdir(), "release-entry-point-alias-"));
	try {
		const bin = stubBin(root);
		const target = join(SCRIPTS, "check-runtime-deps.mjs");
		const alias = join(root, "aliased-check-runtime-deps.mjs");
		symlinkSync(target, alias);
		assert.equal(
			lstatSync(alias).isSymbolicLink(),
			true,
			"the fixture has to be a symlink, or this case exercises nothing",
		);
		const kase = {
			script: "check-runtime-deps.mjs",
			args: [],
			cwd: root,
			env: {},
		};
		const byName = run(target, kase, bin, root);
		const byAlias = run(alias, kase, bin, root);
		assert.match(
			byAlias.stdout,
			/production dependencies, all on the runtime allowlist/,
			"the aliased invocation has to produce the script's own answer",
		);
		assert.equal(byAlias.status, byName.status);
		assert.equal(byAlias.stdout, byName.stdout);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a script this file drives produces its answer, not a silent zero", () => {
	// The defect's signature is exit 0 with NO output, and the table above is only
	// meaningful while that signature remains impossible for a script that ran. So
	// the property is asserted directly as well: for a case whose physical run
	// succeeds, the answer is non-empty. A future edit that made one of these
	// scripts no-op while still exiting 0 — the shape nine of these files had — fails
	// here as well as in the table, on the half that does not depend on a symlink.
	const root = mkdtempSync(join(tmpdir(), "release-entry-point-signature-"));
	try {
		const bin = stubBin(root);
		for (const kase of cases(root)) {
			const physical = run(join(SCRIPTS, kase.script), kase, bin, root);
			assert.ok(
				physical.status !== 0 ||
					physical.stdout !== "" ||
					physical.stderr !== "",
				`${kase.script} exited 0 and said nothing, which is indistinguishable from not having run`,
			);
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("onboarding diagnostic distinguishes driven CLI from import through physical and symlinked paths", () => {
	const root = mkdtempSync(join(tmpdir(), "onboarding-entry-point-"));
	try {
		const bin = stubBin(root);
		const kase = cases(root).find(
			(candidate) => candidate.script === "onboarding-desktop-diagnostic.mjs",
		);
		assert.ok(kase, "the workflow driver must be in the real driven registry");
		const link = join(root, "linked-scripts");
		symlinkSync(SCRIPTS, link);
		for (const spelling of [
			join(SCRIPTS, kase.script),
			join(link, kase.script),
		]) {
			const cli = run(spelling, kase, bin, root);
			assert.equal(cli.status, kase.status, cli.stderr);
			assert.match(cli.stdout, kase.stdout);
			assert.match(cli.stderr, kase.stderr);
			// A real importer has its OWN entry point. Supplying the same bad
			// CLI arguments must not make an imported diagnostic run its main.
			const importer = join(root, "importer.mjs");
			writeFileSync(
				importer,
				`await import(${JSON.stringify(pathToFileURL(spelling).href)}); console.log("DIAGNOSTIC_IMPORTED");`,
			);
			const stdout = execFileSync(process.execPath, [importer, ...kase.args], {
				cwd: kase.cwd,
				env: caseEnv(bin),
				encoding: "utf8",
				timeout: 10_000,
			});
			assert.equal(stdout, "DIAGNOSTIC_IMPORTED\n");
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------------------
// The class, rather than the instances
// ---------------------------------------------------------------------------

/** A script's lines with its comment-only lines dropped.
 *
 * WHY SUITES AND COMMENTS ARE OUT OF SCOPE. A `*.test.mjs` file is not a gate: no
 * consumer reads its exit status as a verdict, and a suite has to be able to NAME
 * the comparison it is about (this is the second one that does). So the scan covers
 * the scripts a consumer runs, and, inside those, only code: the suites that
 * describe this defect quote the old comparison in prose, and so does
 * `entry-point.mjs` itself (`WHY NOT \`import.meta.url === pathToFileURL(process.argv[1]).href\``)
 * along with the two scripts whose guards now name the spelling they moved away
 * from. A rule that could not tell a quotation from a comparison would be turned
 * off the first time somebody wrote about it; the cost is that a comment naming the
 * comparison has to sit on its own line, which is where the prose in these files
 * keeps it. */
function codeLines(source) {
	return source
		.split("\n")
		.map((line) => line.trim())
		.filter(
			(line) =>
				line !== "" &&
				!line.startsWith("//") &&
				!line.startsWith("*") &&
				!line.startsWith("/*"),
		);
}

/** Every `scripts/*.mjs` a checked-in workflow invokes... */
const INVOCATION = /\bnode\s+(?:[\w./-]*\/)?scripts\/([\w.-]+\.m?js)/g;
const WORKFLOWS = join(SCRIPTS, "..", ".github", "workflows");

/**
 * The scripts the workflows actually run, direct or one hop away.
 *
 * WHY ONE HOP. `publish.yml` runs `pnpm verify-macos-artifacts` and
 * `pnpm notarize-dmg`, which are `node scripts/...` in `package.json` — a scan of
 * the workflow text alone would not see the two scripts that carry the release's
 * artifact gate, which is exactly the pair QA reproduced a failing-to-passing flip
 * in. WHY A TEXT SCAN AND NOT A YAML PARSE. The property being asserted is "this
 * name is here and the script behind it is covered"; a parse would be the better
 * tool if the list were the product, and it is not (see
 * `scripts/verify-signed-update.mjs`, which the checked-out payload supplies).
 */
function workflowInvokedScripts() {
	const scripts = new Set();
	const pnpmScripts = new Set();
	for (const file of readdirSync(WORKFLOWS).sort()) {
		if (!/\.ya?ml$/.test(file)) continue;
		const text = readFileSync(join(WORKFLOWS, file), "utf8");
		for (const match of text.matchAll(INVOCATION)) scripts.add(match[1]);
		for (const match of text.matchAll(/\bpnpm\s+([\w:.-]+)/g))
			pnpmScripts.add(match[1]);
	}
	const pkg = JSON.parse(
		readFileSync(join(SCRIPTS, "..", "package.json"), "utf8"),
	);
	for (const name of pnpmScripts) {
		const body = pkg.scripts?.[name];
		if (typeof body !== "string") continue;
		for (const match of body.matchAll(INVOCATION)) scripts.add(match[1]);
	}
	return [...scripts].sort();
}

/**
 * A workflow-invoked script that carries no entry-point comparison at all, and
 * therefore cannot take the silent-zero shape: it runs at import. Every entry is
 * asserted below to be exactly that, so this list cannot become a place to hide.
 */
const NO_ENTRY_POINT_COMPARISON = {
	"check-edit-diffs.mjs":
		"`pnpm check-edit-diffs`; runs at import, and exits on its own result",
	"check-types.mjs":
		"`pnpm check-types`; runs at import, and exits on the combined tsc result",
	"npx-smoke-test.mjs": "`ci.yml`'s npx smoke test; runs at import",
	"check-named-test.mjs":
		"`ci.yml`'s owner-finish check; runs at import, and its exit code is the verdict",
	"run-desktop-tests.mjs": "`pnpm test:desktop`'s runner; runs at import",
	"verify-signed-update.mjs": "`signed-update-candidate.yml`; runs at import",
};

test("no script anywhere resolves its own entry point by anything but the shared helper", () => {
	// The rule that would have caught this class in one pass instead of one script
	// per round: the comparison lives in `entry-point.mjs` or nowhere. A script whose
	// top level runs unconditionally is fine — it has no comparison to get wrong —
	// and this says nothing about it; a script that compares `process.argv[1]`
	// itself, in any of the four spellings this repository has now written, fails
	// here. That is how `release-push-guard.mjs`, then the eight beside it, then
	// three more, then four more were each found separately.
	const offenders = readdirSync(SCRIPTS)
		.sort()
		.filter((name) => /\.m?js$/.test(name) && name !== "entry-point.mjs")
		.filter((name) => !name.endsWith(".test.mjs") && !name.startsWith("test-"))
		.filter((name) =>
			codeLines(readFileSync(join(SCRIPTS, name), "utf8")).some((line) =>
				line.includes("process.argv[1]"),
			),
		);
	assert.deepEqual(
		offenders,
		[],
		`these scripts resolve their own entry point instead of using scripts/entry-point.mjs: ${offenders.join(", ")}`,
	);
});

test("every script a workflow invokes is driven here, or says why it needs no entry-point", () => {
	// The enumeration that used to have to be rebuilt by hand every round, asserted
	// rather than described: a workflow-invoked script is either one of the cases
	// above (driven through BOTH spellings, with its physical answer pinned) or named
	// in `NO_ENTRY_POINT_COMPARISON` with a reason. A new workflow that reaches a new
	// script fails here until somebody answers that question for it — which is the
	// point, because "found one script at a time for three rounds" is the history this
	// file exists to end.
	const root = mkdtempSync(join(tmpdir(), "release-entry-point-roster-"));
	const driven = new Set();
	const covered = [];
	const unaccounted = [];
	try {
		for (const kase of cases(root)) driven.add(kase.script);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
	for (const script of workflowInvokedScripts()) {
		// A `node --test` file is a suite, not a gate: it has no CLI to resolve and
		// no verdict to print, and the rule above already covers its source.
		const isSuite = script.endsWith(".test.mjs") || script.startsWith("test-");
		if (driven.has(script) || isSuite) covered.push(script);
		else if (script in NO_ENTRY_POINT_COMPARISON) covered.push(script);
		else unaccounted.push(script);
	}
	assert.ok(
		covered.length >= 10,
		`only ${covered.length} workflow-invoked scripts found; the scan has stopped seeing them`,
	);
	assert.deepEqual(
		unaccounted,
		[],
		`workflow-invoked, not driven by this file's table and not a script that runs at import: ${unaccounted.join(", ")} — add a case above, or an entry in NO_ENTRY_POINT_COMPARISON with the reason`,
	);
	// The exemption list is only an exemption while it is true: each named script
	// must genuinely carry no entry-point comparison of its own.
	for (const name of Object.keys(NO_ENTRY_POINT_COMPARISON)) {
		assert.ok(
			readdirSync(SCRIPTS).includes(name),
			`${name} is exempt in this file but no longer exists`,
		);
		assert.ok(
			!codeLines(readFileSync(join(SCRIPTS, name), "utf8")).some((line) =>
				line.includes("process.argv[1]"),
			),
			`${name} is exempt here as a script with nothing to resolve, but it compares process.argv[1] itself`,
		);
	}
});

test("model producer help is driven through physical/symlink paths and inert URL import", () => {
	const root = mkdtempSync(join(tmpdir(), "model-help-entry-"));
	try {
		const kase = cases(root).find(
			(row) => row.script === "model-uncertainty-native.mjs",
		);
		assert(kase);
		const bin = stubBin(root);
		const link = join(root, "linked-scripts");
		symlinkSync(SCRIPTS, link);
		for (const script of [
			join(SCRIPTS, kase.script),
			join(link, kase.script),
		]) {
			const cli = run(script, kase, bin, root);
			assert.equal(cli.status, 0, cli.stderr);
			assert.match(cli.stdout, kase.stdout);
			assert.match(cli.stderr, kase.stderr);
			const imported = spawnSync(
				process.execPath,
				[
					"--input-type=module",
					"-e",
					`await import(${JSON.stringify(pathToFileURL(script).href)})`,
				],
				{ cwd: kase.cwd, env: caseEnv(bin), encoding: "utf8", timeout: 15000 },
			);
			assert.equal(imported.status, 0, imported.stderr);
			assert.equal(imported.stdout, "");
			assert.equal(imported.stderr, "");
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("desktop shard invalid-mode CLI refuses through physical and symlink paths", () => {
	const root = mkdtempSync(join(tmpdir(), "desktop-shard-entry-"));
	try {
		const link = join(root, "scripts-link");
		symlinkSync(SCRIPTS, link);
		for (const base of [SCRIPTS, link]) {
			let result;
			try {
				execFileSync(
					process.execPath,
					[join(base, desktopShardRefusal.script), ...desktopShardRefusal.args],
					{
						encoding: "utf8",
						timeout: 2000,
						maxBuffer: 16384,
						stdio: ["ignore", "pipe", "pipe"],
					},
				);
				result = { status: 0, stdout: "", stderr: "" };
			} catch (error) {
				result = error;
			}
			assert.equal(
				result.status,
				desktopShardRefusal.status,
				"invalid CLI must execute, not silently exit0",
			);
			assert.match(result.stdout, desktopShardRefusal.stdout);
			assert.match(result.stderr, desktopShardRefusal.stderr);
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("desktop shard import stays neutral through physical and symlink paths", () => {
	const root = mkdtempSync(join(tmpdir(), "desktop-shard-import-"));
	try {
		const link = join(root, "scripts-link");
		symlinkSync(SCRIPTS, link);
		for (const base of [SCRIPTS, link]) {
			const output = spawnSync(
				process.execPath,
				[
					"--input-type=module",
					"-e",
					`await import(${JSON.stringify(pathToFileURL(join(base, desktopShardRefusal.script)).href)})`,
				],
				{
					encoding: "utf8",
					timeout: 2000,
					maxBuffer: 16384,
					stdio: ["ignore", "pipe", "pipe"],
				},
			);
			assert.equal(output.status, 0, "import must settle successfully");
			assert.equal(
				output.stdout,
				"",
				"import must not emit execution proof or run a suite",
			);
			assert.equal(output.stderr, "", "import must remain silent");
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
