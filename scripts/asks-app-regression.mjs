/* Permanent assembled-app evidence producer, run by the EXISTING macOS NPX job.
 * Local source tests never invoke main(). Both cases use stock Electron/main,
 * preload, renderer, HTTP transport, ChatLayout handlers and real store writers.
 * Only the backend's synthetic HTTP data is a fixture; no injected UI/bridge.
 */
import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
	cpSync,
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
	ASK_SESSION_IDS,
	RESIDENT_RELEASE_DOOR,
	startAsksAppFixture,
} from "./asks-app-fixture.mjs";
import { isEntryPoint } from "./entry-point.mjs";
import {
	modelUncertaintyCase,
	runOwnedModelCase,
	startModelBackend,
	verifyModelBuild,
} from "./model-uncertainty-native.mjs";
const execute = promisify(execFile);
// Hosted macOS arm64 has 7 GB RAM, but Node 22 defaults this isolated builder
// to ~2 GB: run 39671897399 aborted in control-renderer chunk generation at
// that V8 limit. Bound only this serial build to 4 GiB; global NODE_OPTIONS
// would also enlarge Electron/fixture processes and defeat their own budgets.
// This is a V8 heap allowance, not a replacement for process-group ceilings.
export const CONTROL_BUILD_NODE_ARGS = [
	"--max-old-space-size=4096",
	"--input-type=module",
];
/**
 * The pristine revision the control leg renders: the BASE THE CANDIDATE WAS BUILT
 * FROM, resolved per run rather than fixed at one commit.
 *
 * WHY IT IS DERIVED. The control exists so its frames differ from the candidate's
 * for one reason only - the change under test - which requires the two legs to
 * share main, preload, the vite config and the lockfile BYTE FOR BYTE. A pinned
 * historical commit stops being able to satisfy that the moment `main` moves: the
 * pinned tree's `src/main` is then older than the merged head's, `prepareControl`'s
 * identity assertion fails, and the producer dies before it renders anything.
 * Measured on run 38916579072: `control reuse mismatch src/main`, actual
 * `adc7fdcc6` against the pinned `2461cfa3f3`.
 *
 * WHY THE MERGE-BASE IS THE RIGHT DERIVATION. In CI this job checks out GitHub's
 * RECOMPUTED `refs/pull/N/merge`, whose first parent is `main` as of that run, and
 * `git merge-base origin/main HEAD` resolves to that same commit here. The candidate
 * is a descendant of it. When this branch touches none of the four reused parts
 * (`CONTROL_REUSE_PARTS`, proved by the property test) the byte-identity assertion
 * holds and main/preload are reused. When it DOES touch main, preload or the vite
 * config, the control builds its own main/preload from its own source instead
 * (`controlReusePlan`); a differing lockfile installs the control's own dependencies
 * from its own lockfile. The identical case is not weakened - the rebuild is the
 * branch for a change that has to differ.
 *
 * WHAT IS LOST, STATED PLAINLY. A pinned commit let the control be any historical
 * revision at all, including one whose renderer predates this line of work. The
 * merge-base gives up that freedom: the control is instead "main as merged into this
 * PR", which is exactly the baseline the change must be judged against, and the one
 * a reviewer can reproduce with one git command. `ASKS_CONTROL_PINNED` keeps the
 * historical revision that the branch's own first scenes were captured against, for
 * the provenance record rather than for the boot.
 */
export const ASKS_CONTROL_PINNED = "2461cfa3f3beaa1124727a9de93dfe01c4381b0d";

/**
 * The single fetch `resolveAsksControl` may make, bounded so a stalled or slow
 * remote degrades to the pinned revision instead of hanging the producer. It is a
 * FALLBACK on a path that must also work offline, never a requirement.
 *
 * WHERE THE NUMBER COMES FROM. MEASURED: `spawnSync`'s timeout is enforced on the
 * process group, not decorative - a 1000 ms cap returned at 1003 ms with `ETIMEDOUT`
 * even with a grandchild holding the inherited stdout pipe (review round 1), so this
 * bound really does end the fetch. CHOSEN, NOT MEASURED: 20 s. One ref at depth 1 on a
 * warm runner is seconds, and an optional fallback must stay far below the step's own
 * timeout rather than consume a macOS leg; there is no distribution of real fetch
 * times behind the exact value, so it is a policy ceiling and says so.
 */
const CONTROL_FETCH_TIMEOUT_MS = 20000;

/**
 * The control revision this run will boot, derived in an EXPLICIT order where every
 * branch is named in the log - including the degraded one.
 *
 * WHY THE PROBE AND NOT A TRY/CATCH. `git()` is `execFileSync`, which throws on git's
 * non-zero exit, and the catch here used to turn that into the pin. Two consequences,
 * both measured: (1) `execFileSync` INHERITS stderr, so a shallow checkout still
 * printed `fatal: Not a valid object name origin/main` into the CI log while the run
 * went on to succeed - run 42509070327 (job 128818578250, GREEN, 18:26:05Z) and run
 * 42512944112 (job 128830450208, RED, 19:14:16Z) both carry that exact line, so it is
 * a log defect and NOT what fails a step; (2) the degraded pin was swapped in
 * SILENTLY, so nothing in the log said which baseline was compared against. Asking
 * `rev-parse --verify --quiet` makes absence an ANSWER (exit 1, no output) instead of
 * an exception, and every branch below reports itself.
 *
 * WHY THE MERGE PARENT COMES BEFORE ANY FETCH. In CI this job checks out GitHub's
 * recomputed `refs/pull/N/merge`, and THAT COMMIT'S FIRST PARENT is main as of the
 * run - the base the candidate was built from, and the one baseline a fork PR cannot
 * mislead: on a fork PR the remote's `main` is the FORK's, which is why the sibling
 * asks step in ci.yml derives `HEAD^1` rather than consulting `origin/main`. Same rule
 * here, no network.
 *
 * WHY THAT PARENT IS NOT A PROPERTY OF THE CHECKOUT, AND WHAT SUPPLIES IT. This branch
 * does NOT fire on the raw checkout. MEASURED here: a depth-1 fetch of a merge commit
 * leaves BOTH parents unresolvable (`HEAD^1` and `HEAD^2` absent, `.git/shallow`
 * naming the merge commit), which is what ci.yml:1167-1171 states - "a depth-1
 * checkout carries neither". The parent exists only because the earlier asks step in
 * the same workspace runs `git fetch --no-tags --depth=2 origin $(git rev-parse HEAD)`
 * (ci.yml:1171) and the model-case step inherits the deepened clone. So this branch is
 * correct AND it DEPENDS on that fetch: delete the `--depth=2` line and the resolver
 * silently drops to the pinned baseline. The regression test builds the real depth-1
 * shape and then deepens it, so it fails for that deletion instead of describing it.
 *
 * WHY EVERY PROVENANCE LINE IS ON STDERR. This module is a release script with a
 * contract: `scripts/entry-point.test.mjs` pins its refusal path to `stdout: /^$/`,
 * and the resolution below runs at IMPORT time (`ASKS_CONTROL`), before the permission
 * door can refuse. Printing there turned that contract red on run 42515867037 (job
 * 128838711899) with 255 bytes of the DEGRADED line on stdout. stderr is where this
 * script's other diagnostics already go, and the contract's stderr assertion is a
 * SEARCH, so the branch stays named and stdout stays silent. The tests capture the two
 * streams separately and assert the split, so a line moving back to stdout fails a
 * source test rather than a required check.
 */
export function resolveAsksControl() {
	const override = process.env.ASKS_CONTROL_OVERRIDE;
	if (override) return override;

	const onMain = probeCommit("origin/main");
	if (onMain) {
		const merged = probeMergeBase("origin/main", "HEAD");
		if (merged) {
			console.error(
				`asks-app-regression: control derived from the merge base of origin/main and HEAD (${merged})`,
			);
			return merged;
		}
		console.error(
			`asks-app-regression: origin/main (${onMain}) shares no history with HEAD; falling through to the next control source`,
		);
	}

	/*
	 * The merge ref's first parent. Only when HEAD really is a MERGE COMMIT (`HEAD^2`
	 * exists): on a developer's ordinary branch `HEAD^1` is the previous commit, not
	 * main, so accepting it there would compare the change against itself.
	 *
	 * Both parents are present only because ci.yml deepened this clone before this step
	 * ran (`git fetch --depth=2 origin $(git rev-parse HEAD)`, ci.yml:1171). The `HEAD^2`
	 * guard is what keeps that from misfiring on an ordinary branch.
	 */
	if (probeCommit("HEAD^2")) {
		const parent = probeCommit("HEAD^1");
		if (parent) {
			console.error(
				`asks-app-regression: origin/main unavailable in this clone; comparing against the merge ref's first parent ${parent}`,
			);
			return parent;
		}
	}

	/*
	 * One bounded, best-effort fetch of the remote's main into a PRIVATE ref, for a bare
	 * depth-1 branch clone that has neither `origin/main` nor a merge parent. Never
	 * mandatory: `ASKS_CONTROL_NO_FETCH` opts out, a tree with no `origin` remote skips
	 * it, and a failure falls through to the pinned revision below. Only the PRODUCER
	 * fetches - `isEntryPoint` (or an explicit `ASKS_CONTROL_ALLOW_FETCH=1`, which the
	 * tests use to drive this branch against a local remote) keeps an importing suite
	 * off the network.
	 *
	 * NON-DESTRUCTIVE BY CONSTRUCTION (review round 1, R1-4). The fetch goes to `origin`'s
	 * URL rather than the remote name, writes only the private ref (see `fetchMainOnce`),
	 * and takes a depth only where the clone is already shallow - so a developer's
	 * `origin/main`, `FETCH_HEAD` and non-shallow history all survive the run. The
	 * alternative the reviewer offered - refuse to fetch at all in a developer checkout
	 * and take the pin - was rejected: it throws away the only real base available on
	 * that path, whereas a disposable ref answers the same question without the mutation.
	 */
	if (
		(process.env.ASKS_CONTROL_ALLOW_FETCH === "1" ||
			isEntryPoint(import.meta.url)) &&
		fetchMainOnce()
	) {
		const merged = probeMergeBase(ASKS_CONTROL_FETCH_REF, "HEAD");
		if (merged) {
			console.error(
				`asks-app-regression: origin/main was absent; fetched it once into ${ASKS_CONTROL_FETCH_REF} and comparing against the merge base ${merged}`,
			);
			return merged;
		}
	}

	console.error(
		`asks-app-regression: origin/main unavailable; comparing against pinned ${ASKS_CONTROL_PINNED} (DEGRADED: this clone has no origin/main, no merge parent and no usable fetch, so the control is the historical pin rather than this PR's base)`,
	);
	return ASKS_CONTROL_PINNED;
}

/**
 * The commit `rev` names in this clone, or null when it names none.
 *
 * `--verify --quiet` exits 1 and prints NOTHING for an absent revision, so this is
 * the probe the resolution above asks its questions with: a missing ref is an answer
 * here, never an exception to be caught (see `resolveAsksControl`).
 */
export function probeCommit(rev) {
	const out = spawnSync(
		"git",
		["rev-parse", "--verify", "--quiet", `${rev}^{commit}`],
		{
			encoding: "utf8",
		},
	);
	/*
	 * A SPAWN FAILURE IS NOT AN ANSWER ABOUT THE REVISION (review NIT R1-6). If `git`
	 * itself cannot be launched, every probe would read as "absent" and the real cause
	 * would surface much later as `assertControlPresent`'s "the control revision ... is
	 * not in this clone", which is the wrong reason and sends the reader to the wrong
	 * fix. Only a NON-ZERO EXIT means absent; an unlaunchable git is an environment
	 * failure and is named as one.
	 */
	if (out.error)
		throw new Error(
			`asks-app-regression: could not run git to probe ${rev}: ${out.error.message}`,
		);
	return out.status === 0 ? out.stdout.trim() || null : null;
}

/** The merge base of two revisions, or null when they have none (unrelated history). */
function probeMergeBase(left, right) {
	const out = spawnSync("git", ["merge-base", left, right], {
		encoding: "utf8",
	});
	return out.status === 0 ? out.stdout.trim() || null : null;
}

/**
 * The branch-private ref the fallback fetch writes.
 *
 * NOT `refs/remotes/origin/main` (review round 1, R1-4): that ref is read by people
 * and by other tools, and a `--depth=1` fetch through it both MOVES it - masking the
 * developer's own `origin/main` - and shallow-marks the clone. A ref under
 * `refs/asks-control/` is disposable, shadows nothing, and `--no-write-fetch-head`
 * keeps `FETCH_HEAD` from being replaced under a concurrent `git pull`.
 */
export const ASKS_CONTROL_FETCH_REF = "refs/asks-control/main";

/** Whether this repository is ALREADY shallow, per git itself. */
function repositoryIsShallow() {
	const out = spawnSync("git", ["rev-parse", "--is-shallow-repository"], {
		encoding: "utf8",
	});
	return out.status === 0 && out.stdout.trim() === "true";
}

/** `origin`'s URL, or null when this clone has no such remote. */
function remoteOriginUrl() {
	const out = spawnSync("git", ["remote", "get-url", "origin"], {
		encoding: "utf8",
	});
	return out.status === 0 ? out.stdout.trim() || null : null;
}

/**
 * Bounded, single, best-effort fetch of `origin`'s main into a PRIVATE ref. Returns
 * the fetched commit, or null. Never throws and never hangs: a missing remote, an
 * offline tree or `ASKS_CONTROL_NO_FETCH` all answer null.
 *
 * WHY IT FETCHES BY URL AND NOT BY REMOTE NAME. Naming the remote does not confine the
 * write to the refspec given: MEASURED here, `git fetch origin +refs/heads/main:refs/asks-control/main`
 * ALSO updated `refs/remotes/origin/main`, because the clone's `remote.origin.fetch`
 * mapping is applied on top of the command-line refspec - so a private refspec alone
 * still mutates the developer's clone. Fetching the URL writes no remote-tracking ref
 * at all, because there is no remote to update.
 *
 * WHY `--depth` IS CONDITIONAL, WHICH IS THE OTHER HALF OF R1-4. `--depth=1` SHALLOWS
 * the local repository whatever ref it lands in: MEASURED here, a full clone that
 * fetched one ref at depth 1 gained a `.git/shallow` naming that tip, and the file
 * outlives the process. A depth is only meaningful, and only harmless, where the clone
 * is already shallow; a full clone gets a normal fetch, which transfers nothing it does
 * not already have and keeps its history intact.
 */
function fetchMainOnce() {
	if (process.env.ASKS_CONTROL_NO_FETCH) return null;
	const url = remoteOriginUrl();
	if (!url) return null;
	const fetched = spawnSync(
		"git",
		[
			"fetch",
			"--no-tags",
			"--no-write-fetch-head",
			...(repositoryIsShallow() ? ["--depth=1"] : []),
			url,
			`+refs/heads/main:${ASKS_CONTROL_FETCH_REF}`,
		],
		{
			encoding: "utf8",
			timeout: CONTROL_FETCH_TIMEOUT_MS,
			/*
			 * A private or expired-credential https remote would otherwise block on an
			 * interactive username/password prompt until the cap expired (review R1-5).
			 * This script only ever runs unattended - on a hosted runner, or by a developer
			 * who is not watching a background step - so no prompt may survive.
			 */
			env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
		},
	);
	return fetched.status === 0 ? probeCommit(ASKS_CONTROL_FETCH_REF) : null;
}

/**
 * Fail with the REASON when the control revision is not this clone, instead of the
 * bare `fatal: Not a valid object name <sha>` the caller would otherwise get from the
 * `rev-parse`/`archive` calls that consume `ASKS_CONTROL`. A shallow clone can hold
 * the merge base's commit object and still lack the pinned historical revision - and
 * a mis-spelled `ASKS_CONTROL_OVERRIDE` lands here too - so the message names the
 * revision and the two ways to supply it.
 */
export function assertControlPresent(control) {
	if (probeCommit(control)) return control;
	throw new Error(
		`asks-app-regression: the control revision ${control} is not in this clone, so its source cannot be read. Fetch it (git fetch --depth=1 origin ${control}) or name one with ASKS_CONTROL_OVERRIDE.`,
	);
}

const sha = (value) => createHash("sha256").update(value).digest("hex");
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const hostedAskHandoff =
	isEntryPoint(import.meta.url) &&
	process.argv[2] === "--case" &&
	process.argv[3] === "ask-browser-handoff";
// The hosted case validates its exact pin itself. It must not run the standing
// suite's import-time fallback fetch when called outside the admitted lane.
export const ASKS_CONTROL = hostedAskHandoff
	? process.env.ASKS_CONTROL_OVERRIDE
	: resolveAsksControl();

/**
 * Whether the control's renderer already carries #1901's long-ask-scroll fix
 * (`fix(asks): let a long ask scroll and keep its actions reachable`, merge
 * e6122214, first parent 789b013d = the last pre-fix main).
 *
 * WHY THIS EXISTS. The `asks-scroll` control leg asserts the DEFECT: a wheel over
 * the question text must NOT move the drawer's list. That reading is only true of a
 * build from before #1901. The control is the merge base with main, so once #1901
 * landed every PR based on main >= e6122214 got a post-fix control and the negative
 * assertion could never hold (run 43664741238 / job 132678106327, `asks-scroll`,
 * "the pre-fix build's list must NOT move from a wheel over the question text").
 * The marker is the `data-lo-ask-list` attribute (`ASK_LIST_ATTR` in
 * ask-bounds.tsx), which exists only with the fix. Detected from the control's own
 * tree, not by comparing SHAs, so it holds for any control (override, merge base,
 * fetched main, pin) without a list of commits to maintain.
 *
 * Reproduce: `git grep -c data-lo-ask-list <rev> -- src` (exit 1 = pre-fix).
 *
 * Returns true when the control is PRE-fix and the negative assertion is valid.
 * Exit 1 from `git grep` means "no match"; anything else (unknown rev) throws
 * rather than silently skipping the assertion.
 */
export function controlPredatesAskScrollFix(
	rev = ASKS_CONTROL,
	cwd = undefined,
) {
	const result = spawnSync(
		"git",
		["grep", "-q", "data-lo-ask-list", rev, "--", "src"],
		{ encoding: "utf8", cwd },
	);
	if (result.status === 0) return false;
	if (result.status === 1) return true;
	// execFileSync's own message dropped git's exit status and stderr, which is what
	// made the first CI failure unreadable (run 43673011929); name both.
	throw new Error(
		`controlPredatesAskScrollFix: git grep on ${rev} failed (exit ${result.status}, signal ${result.signal}): ${String(result.stderr).trim() || result.error?.message || "no stderr"}`,
	);
}

/**
 * The leg-side reading of the parent's verdict.
 *
 * WHY AN ENV VAR AND NOT `git grep` IN THE LEG. Each leg is a child process whose cwd
 * is the control's EXTRACTED tree (`git archive | tar -x`, no `.git`), so a `git grep`
 * there exits 128 "not a git repository" - measured: that is the CI failure of run
 * 43673011929 / job 132700258286 (the clone shape itself is fine: a depth-1 merge
 * plus a depth-2 fetch holds the parent's tree and blobs, exit 1 on a pre-fix tree).
 * Only the parent has the repository, so it decides once and hands the answer down;
 * a missing value throws instead of defaulting, so the negative assertion is never
 * silently skipped or silently run against the wrong control.
 */
export function controlPredatesFixFromEnv(env = process.env) {
	const value = env.ASKS_CONTROL_PREDATES_FIX;
	if (value === "1") return true;
	if (value === "0") return false;
	throw new Error(
		`ASKS_CONTROL_PREDATES_FIX must be "1" or "0" (set by the parent run), got ${JSON.stringify(value)}`,
	);
}

/**
 * Whether `rev` ships the above-composer Session `<AskBar>` (#2282, marker
 * `data-lo-ask-bar`), as opposed to the historical right-slot drawer + panel
 * rail (`data-panel-rail-item="ask"` / `data-ask-drawer`).
 *
 * INDEPENDENT OF #1901 (`controlPredatesAskScrollFix`). Three distinct eras
 * exist in git history:
 *   - pre-#1901 (`2461cfa3`, `789b013d`): drawer WITH the scroll defect
 *     (`hasAskBar = false`, `predatesAskScrollFix = true`);
 *   - #1901..pre-#2282 (`e6122214`): drawer WITHOUT the scroll defect
 *     (`hasAskBar = false`, `predatesAskScrollFix = false`);
 *   - #2282+ (`f44200f9`, `HEAD`): in-flow above-composer `<AskBar>` with no
 *     panel rail (`hasAskBar = true`, `predatesAskScrollFix = false`).
 *
 * Decided once in the parent from git objects and handed to each child leg via
 * env (NEVER inferred from live DOM, so a modern leg whose Ask Bar failed to
 * mount fails loudly instead of falling back to the legacy drawer path).
 */
export function revisionHasAskBar(rev = ASKS_CONTROL, cwd = undefined) {
	const result = spawnSync(
		"git",
		["grep", "-q", "data-lo-ask-bar", rev, "--", "src"],
		{
			encoding: "utf8",
			cwd,
		},
	);
	if (result.status === 0) return true;
	if (result.status === 1) return false;
	throw new Error(
		`revisionHasAskBar: git grep on ${rev} failed (exit ${result.status}, signal ${result.signal}): ${String(result.stderr).trim() || result.error?.message || "no stderr"}`,
	);
}

/**
 * Leg-side reading of the parent's explicit Ask Bar vs historical drawer
 * revision flag. Throws on a missing/invalid value so a leg never guesses or
 * silently falls back to legacy selectors.
 */
export function legHasAskBarFromEnv(kind, env = process.env) {
	assert(["control", "candidate"].includes(kind), `unknown leg ${kind}`);
	const key =
		kind === "control"
			? "ASKS_CONTROL_HAS_ASK_BAR"
			: "ASKS_CANDIDATE_HAS_ASK_BAR";
	const value = env[key];
	if (value === "1") return true;
	if (value === "0") return false;
	throw new Error(
		`${key} must be "1" or "0" (set by the parent run), got ${JSON.stringify(value)}`,
	);
}

/**
 * Resolve the frozen promised frame labels for `(scenario, kind, surface)`.
 * Scenarios that differ by Ask surface freeze BOTH `drawer` and `ask-bar`
 * lists under `surfaceFrames`; every other scenario uses `frames[kind]`.
 */
export function promisedFramesFor(scenario, kind, options = undefined) {
	assert(["control", "candidate"].includes(kind), `unknown leg ${kind}`);
	if (scenario.surfaceFrames) {
		assert.equal(
			typeof options?.hasAskBar,
			"boolean",
			`promisedFramesFor(${kind}) requires boolean hasAskBar for a surface-routed case`,
		);
		const surface = options.hasAskBar ? "ask-bar" : "drawer";
		return scenario.surfaceFrames[surface][kind];
	}
	return scenario.frames[kind];
}

/**
 * Modern Ask Bar footer CTA (`[data-lo-ask-bar-primary]`) contract at top and
 * max scroll of `[data-lo-ask-bar-body]`: rendered outside and below the
 * scroller, visibly painted inside the viewport, and hit-testable.
 */
export function assertModernAskBarFooter(size, position, footer) {
	assert(
		footer?.present === true,
		`${size} (${position}): [data-lo-ask-bar-primary] footer action is absent`,
	);
	assert.equal(
		footer.outsideBody,
		true,
		`${size} (${position}): [data-lo-ask-bar-primary] must render outside [data-lo-ask-bar-body]`,
	);
	assert.equal(
		footer.belowBody,
		true,
		`${size} (${position}): [data-lo-ask-bar-primary] must sit below [data-lo-ask-bar-body] without overlapping the scrollport`,
	);
	assert.equal(
		footer.inViewport,
		true,
		`${size} (${position}): [data-lo-ask-bar-primary] must be visibly painted inside the viewport`,
	);
	assert.equal(
		footer.hitTestable,
		true,
		`${size} (${position}): [data-lo-ask-bar-primary] must hit-test to itself (got ${JSON.stringify(footer.hit)})`,
	);
	assert(
		typeof footer.text === "string" && footer.text.length > 0,
		`${size} (${position}): [data-lo-ask-bar-primary] must carry visible copy`,
	);
	assert.equal(
		footer.disabled,
		false,
		`${size} (${position}): [data-lo-ask-bar-primary] (${JSON.stringify(footer.text)}) must be enabled on step 1 of the four-decision fixture`,
	);
}

/**
 * Which pre-fix-only claims the asks-scroll CONTROL leg may assert.
 *
 * WHY A TABLE. The control leg asserts the DEFECT, and every such claim is false
 * by construction on a control that already carries #1901 (the merge base of any
 * PR cut after e6122214). CI attempt 1 failed on the wheel claim, attempt 2 on the
 * next one (`containment.body === "contain"`), because the claims were gated one at
 * a time. They are listed here together so one verdict decides all of them:
 *   wheel      - a wheel over the question text/option/list must NOT move the list
 *   body       - the question body computes overscroll-behavior-y `contain`
 *   stickyTop  - `Send answer` is OUTSIDE the port at the top of the scroll
 *   chromeTab  - Tab from the drawer's chrome does NOT land on the list
 * A pre-fix control (pinned/override) keeps every claim; a post-fix control keeps
 * none (nothing pre-fix-specific is true of it) and the run logs the skip loudly.
 * The candidate's own assertions are a separate branch and never read this table.
 */
export function askScrollControlClaims(controlIsPreFix) {
	assert.equal(typeof controlIsPreFix, "boolean");
	return {
		wheel: controlIsPreFix,
		body: controlIsPreFix,
		stickyTop: controlIsPreFix,
		chromeTab: controlIsPreFix,
	};
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/*
 * A PRESS LANDS ONLY WHERE THE TARGET CAN RECEIVE IT (#1131's red leg).
 *
 * `press` used to wait for the target to EXIST, take its centre and dispatch one
 * mouse sequence - no hit test, no retry. That is enough while the tree is quiet and
 * silently wrong while it is not: the header-menu case switches session (the header is
 * re-keyed and re-rendered) and marks and presses almost immediately, so a press that
 * lands in that window is swallowed by an element about to be replaced, and the wait
 * for the menu that follows times out with nothing but the expression to go on.
 * Measured on run 38966398557: `header-menu/candidate` captured ZERO frames with
 * `Unsettled real UI: document.querySelectorAll('[role="menuitem"]').length > 0`,
 * while the same case's control leg - second, on a warm app - passed on identical
 * content.
 *
 * SO THE GATE IS ACTIONABILITY, NOT A RETRY OF THE PRESS: the point must hit-test to
 * the target itself or something it contains, and the target must be the same element
 * across two consecutive reads, before the ONE press is dispatched. The stability half
 * is what covers the session switch, and the claim that carries it is a JS property on
 * the node: invisible to the app and to CSS, and lost with the node it was set on,
 * which is exactly the identity question being asked.
 *
 * A press that is never deliverable FAILS NAMING THE OCCLUDER - the point, the element
 * that owns it and whether the target was still being replaced - so the next reader
 * knows it was occlusion rather than re-deriving it. Deliberately NOT a retry loop on
 * the press itself: a press delivered twice is a different bug from a press never
 * delivered, and the gate plus the stability read covers the way this one was
 * swallowed.
 */
let pressClaim = 0;

export function describePressRead(read) {
	if (!read) return "no read was taken";
	if (!read.present) return "the target left the document";
	if (!read.painted) return "the target has an empty box";
	const owner =
		read.at === "nothing"
			? "hit-tests to nothing (off-screen, or owned by a layer that paints nothing)"
			: `is covered by ${read.at}`;
	const settling = read.stable
		? ""
		: ", and the target is still being replaced (unstable across two reads)";
	return `the point (${read.x},${read.y}) ${owner}${settling}`;
}

export async function pressWhenActionable({
	selector,
	probe,
	dispatch,
	reads = 25,
	intervalMs = 60,
}) {
	let last = null;
	for (let taken = 1; taken <= reads; taken++) {
		last = await probe();
		if (last.present && last.painted && last.hit && last.stable) {
			await dispatch({ x: last.x, y: last.y });
			return { reads: taken, at: last };
		}
		if (taken < reads) await pause(intervalMs);
	}
	throw Error(
		`pointer target never became actionable after ${reads} bounded reads: ${selector} - ${describePressRead(last)}`,
	);
}

/*
 * WHAT A MENU TIMEOUT SHOULD SAY (same run): with a press that can be swallowed, "the
 * menu did not open" is ambiguous between a press that never landed and a menu that
 * never rendered, so the timeout reports where the trigger is and what owns that point.
 */
const MENU_TRIGGER_SEEN = `(()=>{const el=document.querySelector('[data-ci-menu]');if(!el)return 'the menu trigger is not in the document';const r=el.getBoundingClientRect();const x=Math.round(r.x+r.width/2);const y=Math.round(r.y+r.height/2);const at=document.elementFromPoint(x,y);const owner=at===el||el.contains(at)?'the trigger itself':(at?at.tagName.toLowerCase()+String(at.getAttribute('role')?'[role="'+at.getAttribute('role')+'"]':''):'nothing');return 'no menu items appeared; the trigger at ('+x+','+y+') hit-tests to '+owner})()`;
/*
 * Modern chat header menu (`#2282+`): `<DropdownMenuItem data-header-all-asks="">`
 * renders even while `fleetAsksCount === 0` ("All asks"), and updates to
 * "All asks (1)" once `useFleetAsks()` resolves. Gate menu readiness on both
 * presence and the resolved count `1` so neither modern site races React Query's
 * commit immediately after leaving `loading`.
 */
const MODERN_HEADER_MENU_READY = `(()=>{const items=document.querySelectorAll('[role="menuitem"]');if(items.length===0)return false;const fleet=document.querySelector('[role="menuitem"][data-header-all-asks]');const text=fleet?.textContent?.trim()??'';return Boolean(fleet)&&/asks/i.test(text)&&/\\b1\\b/.test(text)})()`;
const MODERN_HEADER_MENU_SEEN = `(()=>{const items=[...document.querySelectorAll('[role="menuitem"]')];if(items.length>0){const fleet=document.querySelector('[role="menuitem"][data-header-all-asks]')?.textContent?.trim()??null;return 'menu opened with labels='+JSON.stringify(items.map(e=>e.textContent.trim()))+' fleetItem='+JSON.stringify(fleet)+' (waiting for resolved fleet count 1)'}return (${MENU_TRIGGER_SEEN})})()`;
/*
 * WHAT THE RAIL'S CLOSE MEANS (#1079), AND WHY A CONTROL NO LONGER OWES THE
 * OPPOSITE OF IT (remediation round 1, stream A).
 *
 * The asks fix made a press on the lit rail item EMPTY the slot instead of handing
 * the borrowed pane back, so a control from before the fix restored the pane while a
 * candidate empties it - and this file used to encode exactly that as a per-leg
 * literal: `expectedRailClose("control") === true`. That literal is only true while
 * the control PREDATES the fix. The control is now DERIVED (the merge-base of
 * `origin/main` and `HEAD`), so on any head cut from a main that already carries the
 * fix - every head from 2026-10-16 on - the control empties the slot too, and the
 * literal failed a correct run. Measured on run 38951889082: the macOS leg died at
 * its FIRST case, `--case asks --leg control`, with `control rail-close wrong restore
 * policy: false !== true`, because the merge-base `a23faab0` already contains
 * `2424010d2ae4`.
 *
 * SO THE DECLARATION IS ONE VALUE, NOT ONE PER LEG: the post-state the fix promises.
 * A candidate must exhibit it, and a control that exhibits it too is a CORRECT,
 * PASSING outcome rather than a mismatch to assert against. What the control owes
 * instead is its READING, recorded in its frames beside the candidate's, so the pair
 * still shows which policy each revision has.
 */
export const ASKS_RAIL_CLOSE_POST_STATE = false;

/**
 * The policy assertion a leg owes, or `undefined` when it owes only a reading.
 *
 * Only the CANDIDATE owes the assertion: it is the revision under test, so a
 * candidate that restores the pane where it must empty the slot has to fail. The
 * control is a historical revision whose policy is whatever that revision does, so
 * asserting the literal failed every control that post-dates the fix - which, with
 * a derived control, is all of them.
 */
export function railCloseAssertion(kind) {
	assert(["control", "candidate"].includes(kind));
	return kind === "candidate" ? ASKS_RAIL_CLOSE_POST_STATE : undefined;
}

/**
 * What a leg's close actually did, in the words a reader of the artifact needs.
 *
 * BOTH BRANCHES ARE ORDINARY OUTCOMES, so this cannot be a pass/fail: a control that
 * EMPTIES the slot already carries the fix (`main` does) and a control that RESTORES
 * the pane is one from before it. Recording it is the point - the artifact says
 * which, instead of a reviewer inferring it from a frame's raw boolean.
 */
export function railCloseReading(kind, observed) {
	assert(["control", "candidate"].includes(kind));
	assert.equal(typeof observed, "boolean");
	return {
		leg: kind,
		observed,
		declaredPostState: ASKS_RAIL_CLOSE_POST_STATE,
		reading:
			observed === ASKS_RAIL_CLOSE_POST_STATE
				? "this revision EMPTIES the slot when the lit asks item closes - the #1079 policy is present"
				: "this revision RESTORES the displaced pane when the lit asks item closes - the pre-#1079 policy",
	};
}
function files(root) {
	return readdirSync(root).flatMap((name) => {
		const path = join(root, name);
		return readdirSync(root, { withFileTypes: true })
			.find((x) => x.name === name)
			.isDirectory()
			? files(path)
			: [path];
	});
}
/**
 * Whether the control may REUSE the candidate's built main + preload, or must
 * build its own.
 *
 * WHY IT IS A FUNCTION OF FOUR TREE IDS. The control leg exists so its frames differ
 * from the candidate's for ONE reason - the change under test. Reusing the
 * candidate's `out/main` and `out/preload` for the control is only honest when those
 * sources are byte-identical at both revisions; then the reuse saves a build and
 * changes nothing. A PR that changes main-process or preload code (a window option,
 * an IPC channel, a preload bridge) is exactly the PR whose frames most need a real
 * control, and used to die here with `control reuse mismatch src/main` before
 * rendering anything - so a main-touching change could not pass the one job that
 * photographs it. Now it takes the other branch: the control's main and preload are
 * BUILT from the control's own source, so the pair still differs by the change only.
 *
 * TWO PARTS ARE NOT PART OF "REUSE":
 *  - `pnpm-lock.yaml`: a differing lockfile means the control cannot share the
 *    candidate's `node_modules`; it installs its own from its own lockfile, so the
 *    comparison stays "base tree with base dependencies".
 *  - a missing tree: a revision whose source cannot be read stops dispatch.
 * The byte-identical case keeps its original assertion; only the mismatch of the
 * three build INPUTS (`src/main`, `src/preload`, `electron.vite.config.js`) is
 * redirected to a rebuild instead of a throw.
 */
export const CONTROL_REUSE_PARTS = [
	"src/main",
	"src/preload",
	"electron.vite.config.js",
	"pnpm-lock.yaml",
];
/**
 * THE END CLAIM, IN ONE PLACE (agent review round 3, m2 + m3): "End reached the
 * maximum" only means something on a list that has somewhere to go, and a failure
 * has to show both readings - the one the retry replaced and the one it settled on -
 * or a key dropped twice is indistinguishable from one short scroll. Exported so the
 * failure shape can be driven without an assembled app; `entry` is one size's
 * summary record, so the caller passes exactly what the run measured.
 */
export function assertEndReached(size, entry) {
	const { keys } = entry;
	assert(
		keys.endMax > 0,
		`${size}: the End check needs a list with somewhere to scroll (its own read: max ${keys.endMax}, client ${keys.endClient}); on a collapsed list "End reached the maximum" is true with no scroll at all`,
	);
	assert(
		Math.abs(keys.end - keys.endMax) <= 1,
		`${size}: End on the list must reach its maximum (end read scrollTop ${keys.end} of max ${keys.endMax} at client ${keys.endClient}, settled ${keys.endSettled}, quiet ${keys.endQuiet}, retry used ${keys.endRetried}; the first read was scrollTop ${keys.endFirst.scrollTop} of max ${keys.endFirst.max}; the open read was scrollTop ${entry.list.scrollTop} of max ${entry.list.max}; the 1 px slack is sub-pixel layout, not a short scroll)`,
	);
}
export function controlReusePlan(revParse, control, head) {
	const differing = CONTROL_REUSE_PARTS.filter(
		(part) => revParse(`${control}:${part}`) !== revParse(`${head}:${part}`),
	);
	return {
		reuse: differing.length === 0,
		differing,
		lockDiffers: differing.includes("pnpm-lock.yaml"),
	};
}
/** The provenance line for a plan: the manifest's `mainPreloadReuse`. */
export function describeMainPreloadReuse(plan) {
	if (plan.reuse) return "byte-identical source/config/lock";
	if (plan.lockDiffers) {
		return "rebuilt from control source (lockfile differs; control dependencies installed from its own lockfile)";
	}
	return `rebuilt from control source (main/preload differ: ${plan.differing.join(", ")})`;
}
/**
 * HOW A LOCKFILE-DIFFERING CONTROL GETS ITS ELECTRON EXECUTABLE.
 *
 * The control's own install (`prepareControl`, `lockDiffers`) runs with
 * `--ignore-scripts` so a base-revision dependency tree cannot execute arbitrary
 * lifecycle scripts on the runner. That also skips Electron's postinstall, so the
 * control's `node_modules/electron` has neither `dist/` nor `path.txt`, and the
 * control's `renderer-driver.mjs` -> `installedElectronBinary` refuses with
 * "native executable absent; proof harnesses never bootstrap Electron". Measured
 * on PR #1821 (CI run 42710783768, job 129481850011, NPX Sanity Check macOS):
 * any dependency-adding PR tripped it, while lockfile-identical PRs take the
 * symlink branch and never see it.
 *
 * Decision (pure, so it is unit-tested without launching anything):
 * - SAME Electron version on both sides: the control's JS stays "base tree with
 *   base deps", and the native runtime is the candidate's already-installed
 *   binary - byte-for-byte the runtime the control's own installer would fetch.
 *   It is handed to the control leg ONLY through that child's env
 *   (`ELECTRON_OVERRIDE_DIST_PATH`, the npm-documented override the pinned
 *   control's `installedElectronBinary` already honours), never via the global
 *   `process.env`, plus the candidate's `path.txt` marker, because the resolver
 *   needs the platform-relative executable path (`Electron.app/Contents/MacOS/
 *   Electron` on macOS) and would otherwise guess a bare `electron`.
 * - DIFFERENT versions: run ONLY Electron's own installer in the control root
 *   (CI feeds it from the restored Electron cache); every other dependency keeps
 *   `--ignore-scripts`. If that leaves no executable, fail naming both versions.
 */
export function controlElectronPlan({
	controlVersion,
	candidateVersion,
	candidateDist,
}) {
	if (controlVersion === candidateVersion) {
		return {
			action: "reuse-candidate-binary",
			env: { ELECTRON_OVERRIDE_DIST_PATH: candidateDist },
			describe: `candidate Electron ${candidateVersion} binary (same version as control)`,
		};
	}
	return {
		action: "run-electron-installer",
		installer: ["node_modules/electron/install.js"],
		env: {},
		describe: `control Electron ${controlVersion} via its own installer (candidate has ${candidateVersion})`,
	};
}
async function provisionControlElectron(root) {
	const electronDir = (base) =>
		dirname(
			createRequire(join(base, "package.json")).resolve(
				"electron/package.json",
			),
		);
	const controlDir = electronDir(root);
	const candidateDir = electronDir(process.cwd());
	const version = (dir) =>
		JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version;
	const controlVersion = version(controlDir);
	const candidateVersion = version(candidateDir);
	const plan = controlElectronPlan({
		controlVersion,
		candidateVersion,
		candidateDist: join(candidateDir, "dist"),
	});
	const marker = join(candidateDir, "path.txt");
	if (plan.action === "reuse-candidate-binary") {
		if (!existsSync(marker))
			throw new Error(
				`control Electron ${controlVersion} = candidate ${candidateVersion}, but the candidate has no installed runtime (${marker} missing)`,
			);
		// Written into the control's own scratch install only; the candidate's
		// tree and the shared store copies are never touched.
		writeFileSync(join(controlDir, "path.txt"), readFileSync(marker));
	} else {
		try {
			await execute(process.execPath, plan.installer, {
				cwd: root,
				env: { ...process.env, CI: "true" },
				timeout: 300000,
				maxBuffer: 8 * 1024 * 1024,
			});
		} catch (error) {
			throw new Error(
				`control Electron ${controlVersion} differs from candidate ${candidateVersion} and its installer failed: ${error.message}`,
			);
		}
		if (!existsSync(join(controlDir, "path.txt")))
			throw new Error(
				`control Electron ${controlVersion} differs from candidate ${candidateVersion} and its installer left no executable (${controlDir}/path.txt missing)`,
			);
	}
	return plan;
}
/** Tree paths every control revision carries; `git archive` fails on a missing one. */
const CONTROL_ARCHIVE_PATHS = [
	"src",
	"scripts",
	"resources",
	"build",
	"i18n",
	"package.json",
	"pnpm-lock.yaml",
	"pnpm-workspace.yaml",
	"electron.vite.config.js",
	"tsconfig.node.json",
	"tsconfig.app.json",
	"tsconfig.web.json",
	"tsconfig.json",
];
/*
 * Paths shipped only when the control revision has them. `patches/` holds the
 * files pnpm's `patchedDependencies` points at: when the lockfile differs the
 * control runs its own `pnpm install --frozen-lockfile`, and pnpm aborts with
 * ENOENT on a declared patch file that is not in the tree (seen on the first
 * lock-changing PR after `electron-chrome-extensions` was patched). It is
 * optional, not unconditional, because an older control revision predating
 * `patches/` would otherwise make `git archive` fail on the missing pathspec.
 */
const CONTROL_ARCHIVE_OPTIONAL_PATHS = ["patches"];
/**
 * The pathspec list `git archive` receives for the control source tree.
 * `hasPath(path)` reports whether the control revision contains `path`; it is
 * injected so the selection is testable without a repository.
 */
export function controlArchivePaths(hasPath) {
	return [
		...CONTROL_ARCHIVE_PATHS,
		...CONTROL_ARCHIVE_OPTIONAL_PATHS.filter((path) => hasPath(path)),
	];
}
/** Whether `rev` has a tree entry at `path` (`git cat-file -e rev:path`). */
function revisionHasPath(rev, path) {
	return (
		spawnSync("git", ["cat-file", "-e", `${rev}:${path}`], { stdio: "ignore" })
			.status === 0
	);
}
async function prepareControl(root, output) {
	// The control's source is read from its own revision; ask for it up front so a
	// clone that does not hold it fails with the reason instead of a bare
	// `fatal: Not a valid object name` out of the rev-parse/archive calls below.
	assertControlPresent(ASKS_CONTROL);
	// Real historical source, not a callback mutation. Main/preload are reused
	// from the candidate only when the source identities agree (`controlReusePlan`);
	// otherwise they are built from the control's own source below.
	const plan = controlReusePlan(
		(spec) => git("rev-parse", spec),
		ASKS_CONTROL,
		"HEAD",
	);
	const tar = join(output, "control-source.tar");
	execFileSync("git", [
		"archive",
		"--format=tar",
		`--output=${tar}`,
		ASKS_CONTROL,
		...controlArchivePaths((path) => revisionHasPath(ASKS_CONTROL, path)),
	]);
	mkdirSync(root);
	execFileSync("tar", ["-xf", tar, "-C", root]);
	/*
	 * A DEPENDENCY-ADDING PR IS STILL A VALID EXPERIMENT. The control normally
	 * shares the candidate's node_modules, which is only honest when the lockfile
	 * is byte-identical. When the lockfile differs, sharing would boot the control
	 * on dependencies it was not built for, so the control gets its OWN install
	 * from its own lockfile instead. That preserves the comparison (the control is
	 * the base tree with base dependencies) and lets a reviewed dependency addition
	 * run through the same gate rather than being forced to bypass it.
	 */
	if (plan.lockDiffers) {
		await execute(
			"pnpm",
			["install", "--frozen-lockfile", "--ignore-scripts"],
			{
				cwd: root,
				env: { ...process.env, CI: "true" },
				timeout: 300000,
				maxBuffer: 8 * 1024 * 1024,
			},
		);
	}
	const electron = plan.lockDiffers
		? await provisionControlElectron(root)
		: null;
	if (!plan.lockDiffers) {
		symlinkSync(resolve("node_modules"), join(root, "node_modules"), "dir");
	}
	if (plan.reuse) {
		for (const part of ["main", "preload"])
			cpSync(join("out", part), join(root, "out", part), { recursive: true });
	}
	/*
	 * Same `resolveConfig` approach as the renderer, run in the control's root so the
	 * control's own `electron.vite.config.js` and sources are what build. Main and
	 * preload are built only when they could not be reused; the renderer always is.
	 */
	const targets = plan.reuse
		? "renderer"
		: "main, c.config.preload, c.config.renderer";
	const code = `import {resolveConfig} from 'electron-vite';import {build} from 'vite';const c=await resolveConfig({},'build','production');for (const cfg of [c.config.${targets}]) await build(cfg);`;
	await execute(process.execPath, [...CONTROL_BUILD_NODE_ARGS, "-e", code], {
		cwd: root,
		env: { ...process.env, LOCAL_OPERATOR_UI_NO_BYTECODE: "true" },
		// A rebuild adds two bundles (main, preload) to the renderer build.
		timeout: plan.reuse ? 120000 : 240000,
		maxBuffer: 4 * 1024 * 1024,
	});
	return {
		commit: ASKS_CONTROL,
		srcTree: git("rev-parse", `${ASKS_CONTROL}:src`),
		mainPreloadReuse: describeMainPreloadReuse(plan),
		electronRuntime: electron?.describe ?? "shared candidate node_modules",
		// Not provenance: the control leg's child env, consumed (and removed) by main().
		legEnv: electron?.env ?? {},
		rendererOutputs: Object.fromEntries(
			files(join(root, "out/renderer")).map((p) => [
				p.slice(root.length + 1),
				sha(readFileSync(p)),
			]),
		),
	};
}
/**
 * Wait for the renderer to be READY for a verb: painted, with the dev-driver
 * bridge answering, on whichever driver tree this run imported.
 *
 * The candidate tree exports both waits and they are preferred; the pinned
 * historical control tree carries the same two functions INTERNALLY without
 * exporting them (verified at 2461cfa3: `waitForPage` at 1761, `waitForBridge`
 * at 1777, neither on the facade), so there the equivalent polls are repeated.
 * What the scene needs - a mounted page whose `__loDevDriver` answers `verbs()`
 * with `hello` - is the same requirement on both trees.
 */
async function waitForSceneReady(cdp, api, timeoutMs = 90_000) {
	if (
		typeof api?.waitForPage === "function" &&
		typeof api?.waitForBridge === "function"
	) {
		await api.waitForPage(cdp);
		await api.waitForBridge(cdp);
		return;
	}
	const started = Date.now();
	for (;;) {
		const state = await cdp
			.evaluate(
				"({ ready: document.readyState, mounted: Boolean(document.getElementById('app')?.childElementCount), verbs: typeof window.__loDevDriver?.verbs === 'function' ? window.__loDevDriver.verbs() : null })",
			)
			.catch(() => null);
		if (
			state?.ready === "complete" &&
			state.mounted &&
			Array.isArray(state.verbs) &&
			state.verbs.includes("hello")
		)
			return;
		if (Date.now() - started > timeoutMs)
			throw new Error(
				`the renderer never registered the dev driver verbs (last: ${JSON.stringify(state)})`,
			);
		await new Promise((resumed) => setTimeout(resumed, 250));
	}
}

/**
 * Wait for the app's own debugging port to ANSWER, whatever driver tree this run
 * imported.
 *
 * The candidate tree exports `waitForDevtools` on `rendererDriverApi` and is
 * preferred when present, so the shared implementation stays the one caller
 * contract. The control leg imports a pinned historical driver whose facade does
 * not carry it; there the equivalent bounded poll is repeated, because the
 * requirement is about the PORT being ready and not about which revision of the
 * driver is on disk.
 */
async function waitForDevtoolsPort(handle, api, timeoutMs = 60_000) {
	if (typeof api?.waitForDevtools === "function") {
		await api.waitForDevtools(handle, timeoutMs);
		return;
	}
	const started = Date.now();
	for (;;) {
		try {
			const response = await fetch(
				`http://127.0.0.1:${handle.port}/json/version`,
			);
			if (response.ok) return;
		} catch {
			/* not listening yet */
		}
		if (Date.now() - started > timeoutMs)
			throw new Error(
				`the app's debugging port ${handle.port} never answered in ${timeoutMs}ms`,
			);
		await new Promise((resumed) => setTimeout(resumed, 250));
	}
}

/* ------------------------------------------------------------------ *
 * MODERN #2282+ ASK BAR DRIVE FUNCTIONS
 * ------------------------------------------------------------------ */

/**
 * Modern #2282+ above-composer Session `<AskBar>` drive.
 *
 * Runs identically on both modern control (`f44200f9` / merge-base) and modern
 * candidate (`HEAD`). Fails loudly if `[data-lo-ask-bar]` does not mount; never
 * falls back to the retired drawer or panel rail.
 *
 * Product-truth note on drafts:
 * - Ask Bar `Other` drafts (`askDrafts` in `chat-page.tsx:795`) live in local
 *   React `useState` inside `SessionPanel` (`key={mountKey}` at `chat-page.tsx:6209`),
 *   so they persist across minimize <-> expand on the active session (asserted
 *   below) but are discarded when `SessionPanel` unmounts on a conversation switch.
 * - Cross-conversation draft persistence and isolation across A -> B -> A are
 *   verified on the persisted chat composer (`conversation-input-store`,
 *   `textarea[aria-label="Message"]`) alongside `askBarMinimized`'s per-session
 *   minimized-mode persistence across A -> B -> A.
 */
async function driveModernAskBarAsks(ctx) {
	const {
		kind,
		cdp,
		wait,
		press,
		pressEscape,
		waitFor,
		facts,
		frame,
		stamp,
		fixtureMode,
		session,
	} = ctx;
	const COMPOSER =
		'[data-tour-tag="chat-column"] textarea[aria-label="Message"]';
	const OTHER_DRAFT = "Synthetic other draft A";
	const COMPOSER_DRAFT_A = "Synthetic composer draft A";
	const COMPOSER_DRAFT_B = "Synthetic composer draft B";

	async function insertText(text) {
		await cdp.send("Input.insertText", { text });
	}

	async function openBrowserCanvas() {
		const initial = await facts();
		if (
			initial.state.browserPaneOpen &&
			initial.dom.browserCanvas?.browserActive
		) {
			return initial;
		}
		const trigger = await cdp.evaluate(
			`(()=>{const el=document.querySelector('[data-tour-tag="chat-header"] [data-workspace-canvas-trigger]');if(!el)return null;return{state:el.getAttribute('data-workspace-canvas-trigger'),action:el.getAttribute('data-workspace-canvas-action')}})()`,
		);
		assert(
			trigger !== null,
			`${kind}: [data-tour-tag="chat-header"] [data-workspace-canvas-trigger] is unavailable`,
		);
		if (trigger.state === "closed" && trigger.action === "launcher") {
			await press(
				'[data-tour-tag="chat-header"] [data-workspace-canvas-action="launcher"]',
			);
			await wait(
				'Boolean(document.querySelector("[data-workspace-canvas-menu] [data-canvas-launcher-item=browser]"))',
			);
			await press(
				'[data-workspace-canvas-menu] [data-canvas-launcher-item="browser"]',
			);
		} else if (trigger.state === "closed" && trigger.action === "reopen") {
			await press(
				'[data-tour-tag="chat-header"] [data-workspace-canvas-action="reopen"]',
			);
			const resumed = await waitFor(
				async () => (await facts()).state.canvasOpen === true,
				15_000,
			);
			if (!resumed.state.browserPaneOpen) {
				await press("[data-right-canvas-new-tab]");
				await wait(
					'Boolean(document.querySelector("[data-right-canvas-new-tab-menu] [data-right-canvas-launcher=browser]"))',
				);
				await press(
					'[data-right-canvas-new-tab-menu] [data-right-canvas-launcher="browser"]',
				);
			}
		} else if (trigger.state === "open") {
			await press("[data-right-canvas-new-tab]");
			await wait(
				'Boolean(document.querySelector("[data-right-canvas-new-tab-menu] [data-right-canvas-launcher=browser]"))',
			);
			await press(
				'[data-right-canvas-new-tab-menu] [data-right-canvas-launcher="browser"]',
			);
		} else {
			throw new Error(
				`${kind}: unrecognised workspace canvas trigger state ${JSON.stringify(trigger)}`,
			);
		}
		const opened = await waitFor(async () => {
			const snap = await facts();
			return (
				snap.state.browserPaneOpen === true &&
				snap.dom.browserCanvas?.browserActive === true
			);
		}, 15_000);
		assert.equal(
			opened.state.browserPaneOpen,
			true,
			`${kind}: browser canvas did not open within 15s (state=${JSON.stringify(opened.state)})`,
		);
		assert.equal(
			opened.dom.browserCanvas?.browserActive,
			true,
			`${kind}: browser canvas DOM body did not mount alongside Ask Bar`,
		);
		return opened;
	}

	async function waitForEmptySessionBPublished() {
		await wait(
			`Boolean(document.querySelector('[data-tour-tag="chat-header"]')?.textContent?.includes('Synthetic CI session 2')) && !document.querySelector('[data-lo-loading-mark]') && Boolean(document.querySelector(${JSON.stringify(COMPOSER)}))`,
		);
		const snap = await facts();
		assert.equal(
			snap.dom.askBar,
			null,
			`${kind}: session B has no open asks and must not mount [data-lo-ask-bar] after hydration`,
		);
		return snap;
	}

	/* 1. Session loading: snapshot withheld -> no Ask Bar mounted yet. */
	await session(0);
	const loadingFacts = await facts();
	assert.equal(
		loadingFacts.dom.askBar,
		null,
		`${kind}: Ask Bar must not mount while session queue is still loading`,
	);
	await frame("session-loading");

	/* 2. Populated readiness: modern candidate/control MUST mount Ask Bar (no fallback). */
	await fixtureMode("populated");
	await wait(
		'Boolean(document.querySelector(\'[data-lo-ask-bar="expanded"]\')) && Boolean(document.querySelector(\'[data-lo-ask-bar="expanded"] [data-lo-ask-question="environment"]\')) && Boolean(document.querySelector(\'[data-lo-ask-bar="expanded"] button[data-ask-option]\'))',
	);
	const beforeBrowser = await frame("before-browser");
	assert.equal(
		beforeBrowser.dom.ask,
		false,
		`${kind}: retired session [data-ask-drawer] must not mount on modern Ask Bar builds`,
	);
	assert.equal(beforeBrowser.dom.askBar?.mode, "expanded");
	assert.equal(beforeBrowser.dom.askBar?.surfaces, true);
	assert.equal(beforeBrowser.dom.askBar?.collapseInert, false);

	/* 3. Browser canvas coexistence via real header launcher. */
	await openBrowserCanvas();
	const populated = await frame("populated-asks");
	assert.equal(
		populated.state.browserPaneOpen,
		true,
		`${kind}: browser canvas must remain open alongside expanded Ask Bar`,
	);
	assert.equal(
		populated.dom.askBar?.mode,
		"expanded",
		`${kind}: opening the browser canvas must not collapse or unmount the Ask Bar`,
	);

	/* 4. Enter a real Other draft on A, minimize Ask Bar, verify inert + browser coexistence, then re-expand and verify draft persisted. */
	await press('[data-lo-ask-bar="expanded"] [data-ask-option-other]');
	await wait(
		'Boolean(document.querySelector(\'[data-lo-ask-bar="expanded"] textarea[data-ask-other="environment"]\'))',
	);
	const otherFocused = await cdp.evaluate(
		`document.activeElement === document.querySelector('[data-lo-ask-bar="expanded"] textarea[data-ask-other="environment"]')`,
	);
	if (!otherFocused)
		await press(
			'[data-lo-ask-bar="expanded"] textarea[data-ask-other="environment"]',
		);
	await insertText(OTHER_DRAFT);
	await wait(
		`document.querySelector('[data-lo-ask-bar="expanded"] textarea[data-ask-other="environment"]')?.value === ${JSON.stringify(OTHER_DRAFT)}`,
	);

	await press('[data-lo-ask-bar="expanded"] [data-lo-ask-bar-minimize]');
	await wait(
		"Boolean(document.querySelector('[data-lo-ask-bar=\"minimized\"]')) && Boolean(document.querySelector('[data-lo-ask-bar=\"minimized\"] [data-lo-ask-bar-expand]'))",
	);
	const minimized = await frame("ask-bar-minimized");
	assert.equal(minimized.dom.askBar?.mode, "minimized");
	assert.equal(minimized.dom.askBar?.surfaces, false);
	assert.equal(
		minimized.dom.askBar?.collapseAriaHidden,
		"true",
		`${kind}: minimized Ask Bar collapse wrapper must carry aria-hidden="true"`,
	);
	assert.equal(
		minimized.dom.askBar?.collapseInert,
		true,
		`${kind}: minimized Ask Bar collapse wrapper must be inert`,
	);
	assert.equal(minimized.dom.askBar?.expandPresent, true);
	assert.equal(
		minimized.state.browserPaneOpen,
		true,
		`${kind}: minimizing Ask Bar must not displace the open browser canvas`,
	);
	assert.equal(minimized.dom.focusedConnected, true);
	stamp("askBarPolicy", {
		leg: kind,
		surface: "ask-bar",
		mode: minimized.dom.askBar.mode,
		collapseInert: minimized.dom.askBar.collapseInert,
		browserCoexisted: minimized.state.browserPaneOpen,
	});

	await press('[data-lo-ask-bar="minimized"] [data-lo-ask-bar-expand]');
	await wait(
		"Boolean(document.querySelector('[data-lo-ask-bar=\"expanded\"]')) && document.querySelector('[data-lo-ask-bar-collapse]')?.inert === false",
	);
	const persistedOther = await cdp.evaluate(
		`document.querySelector('[data-lo-ask-bar="expanded"] textarea[data-ask-other="environment"]')?.value ?? null`,
	);
	assert.equal(
		persistedOther,
		OTHER_DRAFT,
		`${kind}: Ask Bar Other draft must survive minimize -> expand on session A`,
	);
	assert.equal(
		(await facts()).state.browserPaneOpen,
		true,
		`${kind}: expanding Ask Bar must not displace the open browser canvas`,
	);

	// Capture both legs before the same real press. A reachable textarea centre
	// alone missed a clipped action row on the three-row control. Measure the
	// entire dock against the visible chat column, not just the window height.
	await frame("ask-bar-other-expanded");
	const dock = await cdp.evaluate(`(() => {
		const input = document.querySelector(${JSON.stringify(COMPOSER)});
		const foot = input.closest("[data-lo-composer-foot]");
		const column = input.closest('[data-tour-tag="chat-column"]');
		const box = el => {
			const { top, bottom, left, right } = el.getBoundingClientRect();
			return { top, bottom, left, right };
		};
		const bounds = box(column);
		return {
			viewport: {width: innerWidth, height: innerHeight}, column: bounds,
			ask: box(column.querySelector('[data-lo-ask-bar="expanded"]')),
			foot: box(foot), input: box(input), rail: box(foot.querySelector("[data-lo-composer-rail]")),
		};
	})()`);
	stamp("expandedComposer", dock);

	/* 5. Cross-conversation draft persistence/isolation + A->B->A minimized Ask Bar retention. */
	await press(COMPOSER);
	if (kind === "candidate") {
		for (const part of ["foot", "input", "rail"]) {
			const rect = dock[part];
			assert(
				rect.bottom > rect.top &&
					rect.right > rect.left &&
					rect.top >= Math.max(0, dock.column.top, dock.ask.bottom) &&
					rect.bottom <= Math.min(dock.viewport.height, dock.column.bottom) &&
					rect.left >= Math.max(0, dock.column.left) &&
					rect.right <= Math.min(dock.viewport.width, dock.column.right),
				`expanded Other draft clips composer ${part}: ${JSON.stringify(dock)}`,
			);
		}
	}
	await insertText(COMPOSER_DRAFT_A);
	await wait(
		`document.querySelector(${JSON.stringify(COMPOSER)})?.value === ${JSON.stringify(COMPOSER_DRAFT_A)}`,
	);
	await press('[data-lo-ask-bar="expanded"] [data-lo-ask-bar-minimize]');
	await wait(
		"Boolean(document.querySelector('[data-lo-ask-bar=\"minimized\"]'))",
	);

	await session(1);
	await waitForEmptySessionBPublished();
	const composerOnB = await cdp.evaluate(
		`document.querySelector(${JSON.stringify(COMPOSER)})?.value ?? null`,
	);
	assert.equal(
		composerOnB,
		"",
		`${kind}: session A's composer draft must not leak into session B (got ${JSON.stringify(composerOnB)})`,
	);
	await press(COMPOSER);
	await insertText(COMPOSER_DRAFT_B);
	await wait(
		`document.querySelector(${JSON.stringify(COMPOSER)})?.value === ${JSON.stringify(COMPOSER_DRAFT_B)}`,
	);

	await session(0);
	await wait('Boolean(document.querySelector("[data-lo-ask-bar]"))');
	const afterSwitch = await frame("session-a-b-a");
	assert.equal(
		afterSwitch.dom.askBar?.mode,
		"minimized",
		`${kind}: returning A->B->A for the same ask set must keep Ask Bar minimized`,
	);
	assert.equal(
		afterSwitch.dom.askBar?.collapseInert,
		true,
		`${kind}: returned minimized Ask Bar must keep its collapse branch inert`,
	);
	const composerBackOnA = await cdp.evaluate(
		`document.querySelector(${JSON.stringify(COMPOSER)})?.value ?? null`,
	);
	assert.equal(
		composerBackOnA,
		COMPOSER_DRAFT_A,
		`${kind}: session A's composer draft must persist across A->B->A without leaking session B's draft (got ${JSON.stringify(composerBackOnA)})`,
	);

	/* 6. Escape from a focused control inside expanded Ask Bar focuses the active composer while bar becomes inert and browser canvas stays open. */
	await press('[data-lo-ask-bar="minimized"] [data-lo-ask-bar-expand]');
	await wait(
		"Boolean(document.querySelector('[data-lo-ask-bar=\"expanded\"] button[data-ask-option]'))",
	);
	await openBrowserCanvas();
	const focusedInBar = await cdp.evaluate(
		`(()=>{const el=document.querySelector('[data-lo-ask-bar="expanded"] button[data-ask-option]');if(!el)return false;el.focus();return document.activeElement===el&&Boolean(el.closest('[data-lo-ask-bar="expanded"]'))})()`,
	);
	assert.equal(
		focusedInBar,
		true,
		`${kind}: failed to focus a live control inside the expanded Ask Bar before Escape`,
	);
	await pressEscape();
	await wait(
		"Boolean(document.querySelector('[data-lo-ask-bar=\"minimized\"]'))",
	);
	const escapeCheck = await cdp.evaluate(
		`(()=>{const active=document.activeElement;const composer=document.querySelector(${JSON.stringify(COMPOSER)});return{isComposer:Boolean(composer&&active===composer),tag:active?.tagName?.toLowerCase()??null,ariaLabel:active?.getAttribute?.('aria-label')??null,connected:Boolean(active?.isConnected)}})()`,
	);
	const afterEscape = await frame("escape-to-composer");
	assert.equal(afterEscape.dom.askBar?.mode, "minimized");
	assert.equal(
		afterEscape.dom.askBar?.collapseAriaHidden,
		"true",
		`${kind}: Escape must mark collapsed Ask Bar aria-hidden="true"`,
	);
	assert.equal(
		afterEscape.dom.askBar?.collapseInert,
		true,
		`${kind}: Escape must mark collapsed Ask Bar inert`,
	);
	assert.equal(
		escapeCheck?.isComposer,
		true,
		`${kind}: Escape inside Ask Bar must hand focus to the active composer (${COMPOSER}), not ${JSON.stringify(escapeCheck)}`,
	);
	assert.equal(escapeCheck?.connected, true);
	assert.equal(
		afterEscape.state.browserPaneOpen,
		true,
		`${kind}: Escape inside Ask Bar must not displace the open browser canvas`,
	);

	/* 7. Right header conversation menu (explicit [data-conversation-actions]) + resolved fleet asks item. */
	await cdp.evaluate(
		`(()=>{const e=document.querySelector('[data-tour-tag="chat-header"] [data-conversation-actions]');if(!e)throw Error('real header conversation actions trigger unavailable');e.setAttribute('data-ci-menu','')})()`,
	);
	await press("[data-ci-menu]");
	await wait(MODERN_HEADER_MENU_READY, MODERN_HEADER_MENU_SEEN);
	const headerMenu = await cdp.evaluate(
		`({labels:[...document.querySelectorAll('[role="menuitem"]')].map(e=>e.textContent.trim()),fleetItem:document.querySelector('[role="menuitem"][data-header-all-asks]')?.textContent?.trim() ?? null})`,
	);
	assert(
		(headerMenu?.labels?.length ?? 0) > 0 &&
			headerMenu.labels.every((label) => label.length > 0),
		`${kind}: header conversation menu rendered empty or missing rows: ${JSON.stringify(headerMenu)}`,
	);
	assert(
		typeof headerMenu?.fleetItem === "string" &&
			/asks/i.test(headerMenu.fleetItem) &&
			/\b1\b/.test(headerMenu.fleetItem),
		`${kind}: header conversation menu [data-header-all-asks] must reflect resolved fleet count 1, got ${JSON.stringify(headerMenu?.fleetItem)}`,
	);
	await frame("header-menu");
	await pressEscape();
	await wait(`document.querySelectorAll('[role="menuitem"]').length === 0`);

	/* 8. Empty queue after positive publication (A transitions populated -> empty, plus hydrated empty B). */
	assert.notEqual(
		(await facts()).dom.askBar,
		null,
		`${kind}: session A must have a mounted Ask Bar before testing empty publication`,
	);
	await fixtureMode("empty");
	await wait('!document.querySelector("[data-lo-ask-bar]")');
	assert.equal(
		(await facts()).dom.askBar,
		null,
		`${kind}: Ask Bar must unmount once empty snapshot publishes on session A`,
	);
	await session(1);
	await waitForEmptySessionBPublished();
	await frame("empty-session-queue");

	/* 9. Connection error after positive publication on active session A (scoped to chat column, not body-wide). */
	await fixtureMode("populated");
	await session(0);
	/*
	 * Flip fixture mode to `populated` BEFORE re-entering session A so the
	 * session stream never races an `empty` snapshot, then require positive
	 * proof that session A itself is hydrated (header scoped to session 1, no
	 * `[data-lo-loading-mark]`, expanded Ask Bar with `environment` question)
	 * rather than resolving from a stale `useFleetAsks()` cache entry.
	 */
	await wait(
		`Boolean(document.querySelector('[data-tour-tag="chat-header"]')?.textContent?.includes('Synthetic CI session 1')) && !document.querySelector('[data-lo-loading-mark]') && Boolean(document.querySelector('[data-lo-ask-bar="expanded"]')) && Boolean(document.querySelector('[data-lo-ask-bar="expanded"] [data-lo-ask-question="environment"]'))`,
	);
	const populatedBeforeError = await facts();
	assert.equal(
		populatedBeforeError.state.activeSessionId,
		ASK_SESSION_IDS[0],
		`${kind}: expected active session A (${ASK_SESSION_IDS[0]}) before triggering connection error, got ${JSON.stringify(populatedBeforeError.state.activeSessionId)}`,
	);
	assert.equal(
		populatedBeforeError.dom.askBar?.mode,
		"expanded",
		`${kind}: expected hydrated expanded Ask Bar on session A before triggering connection error, got ${JSON.stringify(populatedBeforeError.dom.askBar)}`,
	);
	assert.equal(
		populatedBeforeError.dom.askBar?.collapseInert,
		false,
		`${kind}: hydrated expanded Ask Bar on session A must not be inert before triggering connection error`,
	);
	await fixtureMode("error");
	const CONNECTION_ERROR_READ = `(()=>{const col=document.querySelector('[data-tour-tag="chat-column"]');if(!col)return null;const failure=col.querySelector('[data-lo-session-failure]');if(failure&&failure.getBoundingClientRect().height>0)return{source:'session-failure',text:(failure.textContent??'').trim()};const strip=col.querySelector('[data-lo-status-strip]');if(strip&&strip.getBoundingClientRect().height>0)return{source:'status-strip',text:(strip.textContent??'').trim()};const transcript=col.querySelector('[data-lo-transcript-content]');const line=transcript?[...transcript.querySelectorAll('p')].find((p)=>p.getBoundingClientRect().height>0&&/^(reconnecting\\b|.*(reconnect|connection|unavailable|could not))/i.test((p.textContent??'').trim())):null;if(line)return{source:'transcript-reconnecting',text:(line.textContent??'').trim()};return null})()`;
	await wait(`Boolean(${CONNECTION_ERROR_READ})`);
	const errorNode = await cdp.evaluate(CONNECTION_ERROR_READ);
	assert(
		errorNode &&
			typeof errorNode.text === "string" &&
			errorNode.text.length > 0,
		`${kind}: expected a live connection/reconnecting status node inside [data-tour-tag="chat-column"], got ${JSON.stringify(errorNode)}`,
	);
	await frame("connection-error");
	stamp("connectionErrorNode", errorNode);
}

/**
 * Real DIP window requested for modern `asks-scroll` diagnostic runs via the
 * existing driver `--window-size` flag (`WINDOW_MIN_WIDTH = 800`,
 * `WINDOW_MIN_HEIGHT = 600`; default `1380x900`). At 880 DIP wide, 10 real
 * View -> Zoom In (`+0.1`) steps reach 2.0x = 440 CSS px without exceeding the
 * default height or dipping below the 800x600 window floor.
 */
export const MODERN_ASK_SCROLL_WINDOW_SIZE = "880x900";
export const MODERN_ASK_SCROLL_TARGET_WIDTH = 440;
export const MODERN_ASK_SCROLL_MAX_ZOOM_STEPS = 20;
export const DIAGNOSTIC_COVER_ATTR = "data-lo-diag-cover";
export const DIAGNOSTIC_COVER_VALUE = "synthetic-occlusion-control";

/**
 * Recorded pre-#2336 Ask Bar zoom-clipping negative provenance.
 *
 * Distinct from both the historical pre-#1901 drawer defect
 * (`controlPredatesAskScrollFix` / `askScrollControlClaims`) and post-#2336
 * `main` (`d12cefe9ec62`+), where `ChatContent` applies
 * `maxInlineSize: paneRowWidth` on the inline Ask Bar wrapper while preserving
 * the 480px `chat-column` floor and `pane-row` `overflow: clip`.
 *
 * Pre-#2336 native runs observed `Minimize questions`
 * (`data-lo-ask-bar-minimize`) clipped horizontally by
 * `[data-tour-tag="pane-row"]` (`overflow-x: clip`) to an 8x28 sliver
 * (`visibleRatio: 0.2857`, raw 28x28). Because a clipped sliver still has
 * positive `visibleArea` (`224 > 0`) and a hit-testable clipped center,
 * `assertModernAskScrollViewportProof` enforces full unclipped geometry
 * (`visibleRatio >= 0.99`, zero clipping ancestors, full `clippedRect` match)
 * with no skip or waiver.
 */
export const ASK_BAR_ZOOM_FIT_BASELINE = Object.freeze({
	fixPr: 2336,
	fixedMainCommit: "d12cefe9ec62",
	defect: "ask-bar-zoom-clipping",
	clippedControlMarker: "data-lo-ask-bar-minimize",
	clippedControlName: "Minimize questions",
	clippingAncestor: '[data-tour-tag="pane-row"]',
	recordedRawSize: Object.freeze({ width: 28, height: 28 }),
	recordedClippedSize: Object.freeze({ width: 8, height: 28 }),
	recordedVisibleArea: 224,
	recordedVisibleRatio: 0.2857,
	recordedNegativeRuns: Object.freeze([
		Object.freeze({ runId: "48659866834", commit: "7ceaf773623d" }),
		Object.freeze({ runId: "48676952074", commit: "3c39306e0850" }),
	]),
});

const DIAGNOSTIC_FILENAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const DIAGNOSTIC_FRAME_LABEL_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const DIAGNOSTIC_SLUG_NON_ALNUM_RE = /[^a-z0-9_-]+/g;
const DIAGNOSTIC_SLUG_EDGE_DASH_RE = /^-+|-+$/g;
const DIAGNOSTIC_PREFIX_ASK_BAR_RE = /^data-lo-ask-bar-/;
const DIAGNOSTIC_PREFIX_DATA_RE = /^data-(?:lo-|ask-)?/;
const DIAGNOSTIC_ZOOM_EPSILON = 0.005;

/**
 * CLI flags appended to `process.argv` before `runCase` dynamically imports
 * `scripts/renderer-driver.mjs` (which parses `--window-size` at import time).
 * Only modern Ask Bar `asks-scroll` requests the 880x900 DIP window; legacy
 * drawer legs and every other case keep the untouched default window size.
 */
export function caseDriverArgv(
	scenarioName,
	kind,
	records,
	output,
	env = process.env,
) {
	const argv = [
		"--backend",
		"http://127.0.0.1:8080",
		"--backend-records",
		records,
		"--out",
		output,
	];
	if (scenarioName === "asks-scroll" && legHasAskBarFromEnv(kind, env)) {
		argv.push("--window-size", MODERN_ASK_SCROLL_WINDOW_SIZE);
	}
	return argv;
}

/**
 * Produce a strict `dev-driver-ipc.ts` `FRAME_LABEL`-valid label
 * (`/^[a-z0-9][a-z0-9_-]{0,63}$/`) for diagnostic focused-control captures.
 */
export function sanitizeDiagnosticFrameLabel(kind, mode, stepIndex, marker) {
	const rawSlug = String(marker ?? "el")
		.toLowerCase()
		.replace(DIAGNOSTIC_PREFIX_ASK_BAR_RE, "")
		.replace(DIAGNOSTIC_PREFIX_DATA_RE, "")
		.replace(DIAGNOSTIC_SLUG_NON_ALNUM_RE, "-")
		.replace(DIAGNOSTIC_SLUG_EDGE_DASH_RE, "")
		.slice(0, 20);
	const slug = rawSlug || "el";
	const raw = `${String(kind).toLowerCase()}-diag-${String(mode).toLowerCase()}-s${stepIndex}-${slug}`;
	const cleaned = raw
		.replace(DIAGNOSTIC_SLUG_NON_ALNUM_RE, "-")
		.replace(DIAGNOSTIC_SLUG_EDGE_DASH_RE, "")
		.slice(0, 64);
	assert(
		DIAGNOSTIC_FRAME_LABEL_RE.test(cleaned),
		`invalid diagnostic frame label derived from (${kind}, ${mode}, ${stepIndex}, ${marker}): ${cleaned}`,
	);
	return cleaned;
}

/**
 * Choose the observed real-zoom step nearest to `targetWidth` CSS px without
 * inventing exact equality. Ties prefer the step at or below `targetWidth`.
 */
export function selectNearestZoomStep(
	steps,
	targetWidth = MODERN_ASK_SCROLL_TARGET_WIDTH,
) {
	const valid = (steps ?? []).filter(
		(entry) =>
			entry &&
			typeof entry.innerWidth === "number" &&
			Number.isFinite(entry.innerWidth) &&
			entry.innerWidth > 0 &&
			typeof entry.zoomFactor === "number" &&
			Number.isFinite(entry.zoomFactor) &&
			entry.zoomFactor > 0,
	);
	if (valid.length === 0) return null;
	let best = valid[0];
	let bestDistance = Math.abs(best.innerWidth - targetWidth);
	for (const candidate of valid.slice(1)) {
		const distance = Math.abs(candidate.innerWidth - targetWidth);
		const tiePreferNarrow =
			distance === bestDistance &&
			candidate.innerWidth <= targetWidth &&
			best.innerWidth > targetWidth;
		if (distance < bestDistance || tiePreferNarrow) {
			best = candidate;
			bestDistance = distance;
		}
	}
	return {
		...best,
		targetWidth,
		deltaPx: best.innerWidth - targetWidth,
		absDeltaPx: bestDistance,
	};
}

/**
 * Single shared visibility + hit-ownership predicate for diagnostic Tab stops
 * AND the positive / synthetic-cover-negative / recovery oracle controls.
 *
 * Requires a named, role-identified control on `[data-lo-ask-surfaces]` with a
 * positive clipped intersection (viewport + body when applicable + real clip
 * ancestors) whose clipped center hit-tests to itself or a descendant.
 */
export function evaluateFocusedTargetPredicate(reading) {
	const reasons = [];
	if (!reading || reading.present !== true) {
		return {
			pass: false,
			reasons: ["no_focused_element"],
			centerPoint: null,
			topHit: null,
			legacyProbeMismatch: false,
		};
	}
	if (reading.inAskSurface !== true) {
		reasons.push("outside_ask_surface");
	}
	if (
		typeof reading.accessibleName !== "string" ||
		reading.accessibleName.trim().length === 0
	) {
		reasons.push("unnamed_target");
	}
	if (typeof reading.role !== "string" || reading.role.trim().length === 0) {
		reasons.push("missing_role");
	}
	if (
		reading.intersects !== true ||
		typeof reading.visibleArea !== "number" ||
		!(reading.visibleArea > 0)
	) {
		reasons.push("zero_clipped_intersection");
	}
	const centerSample = Array.isArray(reading.samples)
		? (reading.samples.find((entry) => entry.kind === "clipped-center") ?? null)
		: null;
	if (!centerSample) {
		reasons.push("no_sampled_point");
	} else if (centerSample.ownedByTarget !== true) {
		reasons.push(
			`hit_owned_by_other:${centerSample.topHit?.summary ?? "nothing"}`,
		);
	}
	const legacyProbeMismatch = Boolean(
		centerSample &&
			reading.legacyProbe &&
			typeof reading.legacyProbe.ownedByTarget === "boolean" &&
			reading.legacyProbe.ownedByTarget !== centerSample.ownedByTarget,
	);
	return {
		pass: reasons.length === 0,
		reasons,
		centerPoint: centerSample ? { x: centerSample.x, y: centerSample.y } : null,
		topHit: centerSample?.topHit ?? null,
		legacyProbeMismatch,
	};
}

export function buildFocusedTargetReadExpression() {
	return `(() => {
		/* readFocusedAskTargetDiagnostic */
		const round2 = (n) => Math.round(n * 100) / 100;
		const rectOf = (r) => ({
			left: round2(r.left),
			top: round2(r.top),
			right: round2(r.right),
			bottom: round2(r.bottom),
			width: round2(r.width),
			height: round2(r.height),
		});
		const intersect = (a, b) => {
			const left = Math.max(a.left, b.left);
			const top = Math.max(a.top, b.top);
			const right = Math.min(a.right, b.right);
			const bottom = Math.min(a.bottom, b.bottom);
			return {
				left: round2(left),
				top: round2(top),
				right: round2(right),
				bottom: round2(bottom),
				width: round2(Math.max(0, right - left)),
				height: round2(Math.max(0, bottom - top)),
			};
		};
		const dataMarkersOf = (node) => {
			const out = {};
			if (!node?.attributes) return out;
			for (const attr of node.attributes) {
				if (
					attr.name.startsWith("data-lo-") ||
					attr.name.startsWith("data-ask-") ||
					attr.name === "data-tour-tag" ||
					attr.name === "data-testid" ||
					attr.name.startsWith("data-ci-")
				) {
					out[attr.name] = attr.value;
				}
			}
			return out;
		};
		const primaryMarkerOf = (markers) => {
			const keys = Object.keys(markers);
			return (
				keys.find(
					(k) => k.startsWith("data-lo-ask-bar-") && k !== "data-lo-ask-bar-collapse",
				) ??
				keys.find((k) => k.startsWith("data-ask-option")) ??
				keys.find((k) => k.startsWith("data-lo-")) ??
				keys.find((k) => k === "data-tour-tag") ??
				keys[0] ??
				null
			);
		};
		const closestSurfaceOf = (node) => {
			if (!node || typeof node.closest !== "function") return null;
			const surface = node.closest(
				"[${DIAGNOSTIC_COVER_ATTR}], [data-lo-ask-bar-primary], [data-lo-ask-bar-body], [data-lo-ask-bar], [data-tour-tag], [data-right-canvas], [data-panel-rail-item]",
			);
			if (!surface) return null;
			const markers = dataMarkersOf(surface);
			const marker =
				(surface.hasAttribute("${DIAGNOSTIC_COVER_ATTR}")
					? "${DIAGNOSTIC_COVER_ATTR}"
					: null) ??
				primaryMarkerOf(markers);
			return {
				tag: surface.tagName.toLowerCase(),
				marker,
				value: marker ? (surface.getAttribute(marker) ?? "") : null,
			};
		};
		const describeNode = (node, targetEl) => {
			if (!node) return { present: false, ownedByTarget: false, summary: "nothing" };
			const tag = node.tagName.toLowerCase();
			const id = node.id || null;
			const role = node.getAttribute("role");
			const ariaLabel = node.getAttribute("aria-label");
			const dataMarkers = dataMarkersOf(node);
			const closestSurface = closestSurfaceOf(node);
			const ownedByTarget = node === targetEl || targetEl.contains(node);
			const textSnippet = (node.textContent ?? "")
				.trim()
				.replace(/\\s+/g, " ")
				.slice(0, 40);
			const primaryKey =
				(Object.hasOwn(dataMarkers, "${DIAGNOSTIC_COVER_ATTR}")
					? "${DIAGNOSTIC_COVER_ATTR}=" + dataMarkers["${DIAGNOSTIC_COVER_ATTR}"]
					: null) ??
				primaryMarkerOf(dataMarkers) ??
				(closestSurface?.marker
					? closestSurface.marker +
						(closestSurface.value ? "=" + closestSurface.value : "")
					: null);
			const labelPart = ariaLabel
				? '("' + ariaLabel.slice(0, 24) + '")'
				: textSnippet
					? '("' + textSnippet.slice(0, 24) + '")'
					: "";
			return {
				present: true,
				tag,
				id,
				role,
				ariaLabel,
				dataMarkers,
				closestSurface,
				ownedByTarget,
				textSnippet,
				summary: tag + (primaryKey ? "[" + primaryKey + "]" : "") + labelPart,
			};
		};
		const surfaceBox = (selector) => {
			const node = document.querySelector(selector);
			if (!node) return null;
			const cs = getComputedStyle(node);
			return {
				box: rectOf(node.getBoundingClientRect()),
				overflowX: cs.overflowX,
				overflowY: cs.overflowY,
				scrollLeft: Math.round(node.scrollLeft),
				scrollTop: Math.round(node.scrollTop),
				scrollWidth: node.scrollWidth,
				clientWidth: node.clientWidth,
			};
		};
		const bar = document.querySelector('[data-lo-ask-bar="expanded"]');
		const body = document.querySelector(
			'[data-lo-ask-bar="expanded"] [data-lo-ask-bar-body]',
		);
		const el = document.activeElement;
		const surfaces = {
			paneRow: surfaceBox('[data-tour-tag="pane-row"]'),
			chatColumn: surfaceBox('[data-tour-tag="chat-column"]'),
			askBar: surfaceBox('[data-lo-ask-bar="expanded"]'),
			askBody: surfaceBox('[data-lo-ask-bar="expanded"] [data-lo-ask-bar-body]'),
		};
		if (!el || el === document.body) {
			return {
				present: false,
				activeTag: el ? el.tagName.toLowerCase() : null,
				surfaces,
			};
		}
		const tag = el.tagName.toLowerCase();
		const inAskSurface = Boolean(el.closest("[data-lo-ask-surfaces]"));
		const inBar = Boolean(bar && bar.contains(el));
		const inBody = Boolean(body && body.contains(el));
		const isPrimary = el.matches("[data-lo-ask-bar-primary]");
		const isOption = el.matches(
			"button[data-ask-option], button[data-ask-option-other]",
		);
		const raw = el.getBoundingClientRect();
		const bodyRect = body ? body.getBoundingClientRect() : null;
		const zone = !inAskSurface
			? "outside"
			: inBody
				? "body"
				: (bodyRect && raw.top >= bodyRect.bottom - 1) || isPrimary
					? "footer"
					: "header";
		const ownMarkers = dataMarkersOf(el);
		const primaryMarker = primaryMarkerOf(ownMarkers);
		const explicitRole = el.getAttribute("role");
		const implicitRole =
			tag === "button"
				? "button"
				: tag === "a" && el.hasAttribute("href")
					? "link"
					: tag === "textarea"
						? "textbox"
						: tag === "select"
							? "combobox"
							: tag === "input"
								? el.type === "checkbox"
									? "checkbox"
									: el.type === "radio"
										? "radio"
										: el.type === "button" || el.type === "submit"
											? "button"
											: "textbox"
								: null;
		const ariaLabel = (el.getAttribute("aria-label") ?? "").trim();
		const labelledByText = (el.getAttribute("aria-labelledby") ?? "")
			.trim()
			.split(/\\s+/)
			.filter(Boolean)
			.map((id) => (document.getElementById(id)?.textContent ?? "").trim())
			.filter(Boolean)
			.join(" ");
		const title = (el.getAttribute("title") ?? "").trim();
		const textContent = (el.textContent ?? "").trim().replace(/\\s+/g, " ");
		const domResolvedName = ariaLabel || labelledByText || textContent || title;
		const csEl = getComputedStyle(el);
		const viewportBox = {
			left: 0,
			top: 0,
			right: window.innerWidth,
			bottom: window.innerHeight,
		};
		let viewportClipped = intersect(raw, viewportBox);
		if (inBody && bodyRect) {
			viewportClipped = intersect(viewportClipped, bodyRect);
		}
		let clipped = { ...viewportClipped };
		const clipAncestors = [];
		let cur = el.parentElement;
		while (cur && cur !== document.documentElement) {
			const cs = getComputedStyle(cur);
			const clipsAxisX = cs.overflowX !== "visible";
			const clipsAxisY = cs.overflowY !== "visible";
			const hasClipPath = Boolean(cs.clipPath && cs.clipPath !== "none");
			const isKeySurface = cur.matches(
				'[data-tour-tag="pane-row"], [data-tour-tag="chat-column"], [data-lo-ask-bar], [data-lo-ask-bar-collapse], [data-lo-ask-bar-body]',
			);
			if (clipsAxisX || clipsAxisY || hasClipPath || isKeySurface) {
				const ar = cur.getBoundingClientRect();
				const clipsElementX =
					clipsAxisX && (raw.left < ar.left - 0.5 || raw.right > ar.right + 0.5);
				const clipsElementY =
					clipsAxisY && (raw.top < ar.top - 0.5 || raw.bottom > ar.bottom + 0.5);
				if (clipsAxisX) {
					clipped = intersect(clipped, {
						left: ar.left,
						top: -1e9,
						right: ar.right,
						bottom: 1e9,
					});
				}
				if (clipsAxisY) {
					clipped = intersect(clipped, {
						left: -1e9,
						top: ar.top,
						right: 1e9,
						bottom: ar.bottom,
					});
				}
				clipAncestors.push({
					tag: cur.tagName.toLowerCase(),
					markers: dataMarkersOf(cur),
					overflowX: cs.overflowX,
					overflowY: cs.overflowY,
					clipPath: cs.clipPath,
					scrollLeft: Math.round(cur.scrollLeft),
					scrollTop: Math.round(cur.scrollTop),
					scrollWidth: cur.scrollWidth,
					clientWidth: cur.clientWidth,
					box: rectOf(ar),
					clipsElementX,
					clipsElementY,
				});
			}
			cur = cur.parentElement;
		}
		const rawArea = round2(Math.max(0, raw.width) * Math.max(0, raw.height));
		const visibleArea = round2(
			Math.max(0, clipped.width) * Math.max(0, clipped.height),
		);
		const visibleRatio =
			rawArea > 0 ? Math.round((visibleArea / rawArea) * 10000) / 10000 : 0;
		const intersects = clipped.width > 0 && clipped.height > 0;
		const samplePoint = (kind, rawX, rawY) => {
			const maxX = Math.max(0, window.innerWidth - 0.5);
			const maxY = Math.max(0, window.innerHeight - 0.5);
			const x = round2(Math.min(Math.max(0, rawX), maxX));
			const y = round2(Math.min(Math.max(0, rawY), maxY));
			const at = document.elementFromPoint(x, y);
			const stack = document.elementsFromPoint(x, y).slice(0, 6);
			return {
				kind,
				x,
				y,
				ownedByTarget: Boolean(at && (at === el || el.contains(at))),
				topHit: describeNode(at, el),
				hitStack: stack.map((node) => describeNode(node, el)),
			};
		};
		const samples = [];
		if (intersects) {
			samples.push(
				samplePoint(
					"clipped-center",
					(clipped.left + clipped.right) / 2,
					(clipped.top + clipped.bottom) / 2,
				),
			);
			if (clipped.width >= 6 && clipped.height >= 6) {
				const dx = Math.min(2, clipped.width / 4);
				const dy = Math.min(2, clipped.height / 4);
				samples.push(
					samplePoint("clipped-tl", clipped.left + dx, clipped.top + dy),
					samplePoint("clipped-tr", clipped.right - dx, clipped.top + dy),
					samplePoint("clipped-bl", clipped.left + dx, clipped.bottom - dy),
					samplePoint("clipped-br", clipped.right - dx, clipped.bottom - dy),
				);
			}
		}
		const legacyLeft = Math.max(
			raw.left,
			inBody && bodyRect ? Math.max(bodyRect.left, 0) : 0,
		);
		const legacyRight = Math.min(
			raw.right,
			inBody && bodyRect
				? Math.min(bodyRect.right, window.innerWidth)
				: window.innerWidth,
		);
		const legacyX = Math.round((legacyLeft + legacyRight) / 2);
		const legacyY = Math.round(raw.top + raw.height / 2);
		const legacyValid = legacyRight > legacyLeft && raw.height > 0;
		const legacyAt = legacyValid
			? document.elementFromPoint(legacyX, legacyY)
			: null;
		return {
			present: true,
			tag,
			inAskSurface,
			inBar,
			inBody,
			isPrimary,
			isOption,
			zone,
			markers: {
				own: ownMarkers,
				primary: primaryMarker,
				closestSurface: closestSurfaceOf(el),
			},
			domRole: explicitRole || implicitRole,
			domName: {
				ariaLabel,
				labelledByText,
				title,
				textContent: textContent.slice(0, 80),
				resolved: domResolvedName,
			},
			focusVisible: Boolean(el.matches(":focus-visible")),
			focusStyle: {
				outlineStyle: csEl.outlineStyle,
				outlineWidth: csEl.outlineWidth,
				outlineColor: csEl.outlineColor,
				boxShadow: csEl.boxShadow,
			},
			rawRect: rectOf(raw),
			viewportClippedRect: viewportClipped,
			clippedRect: clipped,
			rawArea,
			visibleArea,
			visibleRatio,
			intersects,
			clipAncestors,
			samples,
			legacyProbe: {
				x: legacyX,
				y: legacyY,
				valid: legacyValid,
				ownedByTarget: Boolean(
					legacyAt && (legacyAt === el || el.contains(legacyAt)),
				),
				covered: !(legacyAt === el || el.contains(legacyAt)),
				topHit: describeNode(legacyAt, el),
			},
			surfaces,
			scrollTop: body ? Math.round(body.scrollTop) : null,
		};
	})()`;
}

async function readFocusedAxNode(cdp) {
	let objectId = null;
	try {
		await cdp.send("Accessibility.enable").catch(() => null);
		const evalReply = await cdp.send("Runtime.evaluate", {
			expression: "document.activeElement",
			returnByValue: false,
		});
		objectId = evalReply?.result?.result?.objectId ?? null;
		if (!objectId) {
			return {
				source: "dom-fallback",
				role: null,
				name: null,
				ignored: null,
				error: "activeElement returned no objectId",
			};
		}
		let axReply = await cdp.send("Accessibility.getPartialAXTree", {
			objectId,
			fetchRelatives: false,
		});
		if (axReply?.error) {
			const described = await cdp
				.send("DOM.describeNode", { objectId })
				.catch(() => null);
			const backendNodeId = described?.result?.node?.backendNodeId;
			if (backendNodeId) {
				axReply = await cdp.send("Accessibility.getPartialAXTree", {
					backendNodeId,
					fetchRelatives: false,
				});
			}
		}
		if (axReply?.error) {
			return {
				source: "dom-fallback",
				role: null,
				name: null,
				ignored: null,
				error: axReply.error.message ?? String(axReply.error),
			};
		}
		const nodes = axReply?.result?.nodes ?? [];
		const node = nodes.find((entry) => !entry.ignored) ?? nodes[0] ?? null;
		if (!node) {
			return {
				source: "dom-fallback",
				role: null,
				name: null,
				ignored: null,
				error: "empty partial AX tree",
			};
		}
		return {
			source: "cdp-ax",
			role: typeof node.role?.value === "string" ? node.role.value : null,
			name: typeof node.name?.value === "string" ? node.name.value : null,
			ignored: Boolean(node.ignored),
			error: null,
		};
	} catch (error) {
		return {
			source: "dom-fallback",
			role: null,
			name: null,
			ignored: null,
			error: error?.message ?? String(error),
		};
	} finally {
		if (objectId) {
			await cdp.send("Runtime.releaseObject", { objectId }).catch(() => null);
		}
	}
}

/**
 * Bind the owned Electron main process via `CdpClient.attachNode(app.inspectPort)`,
 * verify exact PID + single hidden renderer window ownership + installed View
 * menu actions (`app-actual-size`, `app-zoom-in`), and return safe menu/readback
 * helpers. Never substitutes direct `setZoomFactor` or CSS scale; fails closed
 * with `BLOCKED` if ownership or menus cannot be proved.
 */
export async function attachMainWindowZoomBridge({ app, attachNode, cdp }) {
	if (
		!app ||
		!Number.isInteger(app.pid) ||
		app.pid <= 0 ||
		!Number.isInteger(app.inspectPort) ||
		app.inspectPort <= 0
	) {
		return {
			ok: false,
			blocked: "missing_owned_app_inspector_metadata",
			detail: { pid: app?.pid ?? null, inspectPort: app?.inspectPort ?? null },
		};
	}
	if (typeof attachNode !== "function") {
		return {
			ok: false,
			blocked: "attach_node_unavailable",
			detail: { pid: app.pid, inspectPort: app.inspectPort },
		};
	}
	let mainCdp = null;
	const ownerNonce = randomBytes(12).toString("hex");
	try {
		const rendererTarget = await cdp.evaluate(`(() => {
			/* claimDiagnosticWindowOwner */
			globalThis.__loDiagWindowOwner = ${JSON.stringify(ownerNonce)};
			return {
				href: typeof window.location?.href === "string" ? window.location.href : "",
				title: document.title ?? "",
			};
		})()`);
		const rendererHref = rendererTarget?.href ?? "";
		if (!rendererHref.includes("out/renderer/index.html")) {
			return {
				ok: false,
				blocked: "renderer_target_not_main_index",
				detail: { rendererHref },
			};
		}
		const rendererBaseUrl = rendererHref.split("#")[0];
		mainCdp = await attachNode(app.inspectPort);
		const ownership = await mainCdp.evaluate(`(async () => {
			/* verifyOwnedMainWindowAndMenus */
			if (process.pid !== ${JSON.stringify(app.pid)}) {
				return {
					ok: false,
					blocked: "pid_mismatch",
					actualPid: process.pid,
					expectedPid: ${JSON.stringify(app.pid)},
				};
			}
			if (
				typeof process.mainModule?.require !== "function" &&
				typeof globalThis.require !== "function"
			) {
				return { ok: false, blocked: "main_require_unavailable", pid: process.pid };
			}
			const electron =
				(typeof process.mainModule?.require === "function"
					? process.mainModule.require("electron")
					: null) ??
				(typeof globalThis.require === "function"
					? globalThis.require("electron")
					: null) ??
				null;
			const BrowserWindow = electron?.BrowserWindow;
			const Menu = electron?.Menu;
			if (!BrowserWindow || !Menu) {
				return { ok: false, blocked: "electron_apis_unavailable", pid: process.pid };
			}
			const all = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed());
			const windows = [];
			const matched = [];
			for (const w of all) {
				const url = w.webContents.getURL() || "";
				const baseUrl = url.split("#")[0];
				const urlMatches =
					baseUrl === ${JSON.stringify(rendererBaseUrl)} &&
					url.includes("out/renderer/index.html");
				let ownerToken = null;
				let tokenError = null;
				if (urlMatches) {
					try {
						ownerToken = await w.webContents.executeJavaScript(
							"globalThis.__loDiagWindowOwner ?? null",
							true,
						);
					} catch (error) {
						tokenError = error?.message ?? String(error);
					}
				}
				const entry = {
					id: w.id,
					title: w.getTitle(),
					url,
					visible: w.isVisible(),
					focused: w.isFocused(),
					bounds: w.getBounds(),
					contentBounds: w.getContentBounds(),
					zoomFactor: w.webContents.getZoomFactor(),
					urlMatches,
					ownerMatched: ownerToken === ${JSON.stringify(ownerNonce)},
					tokenError,
				};
				windows.push(entry);
				if (entry.urlMatches && entry.ownerMatched) matched.push(entry);
			}
			if (matched.length !== 1) {
				return {
					ok: false,
					blocked:
						matched.length === 0
							? "matching_main_window_not_found"
							: "matching_main_window_ambiguous",
					pid: process.pid,
					matchedCount: matched.length,
					windows,
				};
			}
			const target = matched[0];
			if (target.visible !== false) {
				return {
					ok: false,
					blocked: "matched_window_visible",
					pid: process.pid,
					window: target,
				};
			}
			const appMenu = Menu.getApplicationMenu();
			if (!appMenu) {
				return {
					ok: false,
					blocked: "application_menu_missing",
					pid: process.pid,
					window: target,
				};
			}
			const inspectItem = (id) => {
				const item = appMenu.getMenuItemById(id);
				if (!item) return { id, present: false };
				return {
					id: item.id,
					present: true,
					label: item.label ?? null,
					accelerator: item.accelerator ?? null,
					enabled: item.enabled !== false,
					clickable: typeof item.click === "function",
				};
			};
			const actualSize = inspectItem("app-actual-size");
			const zoomIn = inspectItem("app-zoom-in");
			if (
				!actualSize.present ||
				!actualSize.clickable ||
				!actualSize.enabled ||
				!zoomIn.present ||
				!zoomIn.clickable ||
				!zoomIn.enabled
			) {
				return {
					ok: false,
					blocked: "required_view_menu_items_unavailable",
					pid: process.pid,
					window: target,
					menu: { actualSize, zoomIn },
				};
			}
			return {
				ok: true,
				pid: process.pid,
				windowId: target.id,
				window: target,
				windows,
				menu: { actualSize, zoomIn },
			};
		})()`);
		if (!ownership?.ok) {
			mainCdp.close();
			return {
				ok: false,
				blocked: ownership?.blocked ?? "ownership_verification_failed",
				detail: ownership,
			};
		}
		const windowId = ownership.windowId;
		const readWindowMetrics = () =>
			mainCdp.evaluate(`(() => {
				/* readOwnedMainWindowMetrics */
				if (process.pid !== ${JSON.stringify(app.pid)}) {
					return { ok: false, blocked: "pid_mismatch", actualPid: process.pid };
				}
				const electron =
					(typeof process.mainModule?.require === "function"
						? process.mainModule.require("electron")
						: null) ??
					(typeof globalThis.require === "function"
						? globalThis.require("electron")
						: null) ??
					null;
				const win = electron?.BrowserWindow?.fromId(${JSON.stringify(windowId)});
				if (!win || win.isDestroyed()) {
					return { ok: false, blocked: "matched_window_destroyed", windowId: ${JSON.stringify(windowId)} };
				}
				if (win.isVisible() !== false) {
					return { ok: false, blocked: "matched_window_became_visible", windowId: win.id };
				}
				const url = win.webContents.getURL() || "";
				if (url.split("#")[0] !== ${JSON.stringify(rendererBaseUrl)}) {
					return { ok: false, blocked: "matched_window_url_drifted", url };
				}
				return {
					ok: true,
					pid: process.pid,
					windowId: win.id,
					visible: win.isVisible(),
					focused: win.isFocused(),
					bounds: win.getBounds(),
					contentBounds: win.getContentBounds(),
					zoomFactor: win.webContents.getZoomFactor(),
				};
			})()`);
		const invokeMenu = (actionId) =>
			mainCdp.evaluate(`(() => {
				/* invokeOwnedViewMenuAction */
				if (process.pid !== ${JSON.stringify(app.pid)}) {
					return { ok: false, blocked: "pid_mismatch", actualPid: process.pid };
				}
				const electron =
					(typeof process.mainModule?.require === "function"
						? process.mainModule.require("electron")
						: null) ??
					(typeof globalThis.require === "function"
						? globalThis.require("electron")
						: null) ??
					null;
				const win = electron?.BrowserWindow?.fromId(${JSON.stringify(windowId)});
				if (!win || win.isDestroyed()) {
					return { ok: false, blocked: "matched_window_destroyed", windowId: ${JSON.stringify(windowId)} };
				}
				if (win.isVisible() !== false) {
					return { ok: false, blocked: "matched_window_became_visible", windowId: win.id };
				}
				const url = win.webContents.getURL() || "";
				if (url.split("#")[0] !== ${JSON.stringify(rendererBaseUrl)}) {
					return { ok: false, blocked: "matched_window_url_drifted", url };
				}
				const appMenu = electron.Menu.getApplicationMenu();
				const item = appMenu?.getMenuItemById(${JSON.stringify(actionId)});
				if (!item || typeof item.click !== "function" || item.enabled === false) {
					return {
						ok: false,
						blocked: "menu_item_unavailable",
						actionId: ${JSON.stringify(actionId)},
					};
				}
				const beforeZoom = win.webContents.getZoomFactor();
				// Electron MenuItem.prototype.click(event, focusedWindow, focusedWebContents)
				// invokes ClickThunk -> CallClick(item, focusedWindow, event), reaching
				// src/main/index.ts's View click(_item, target) handler directly.
				item.click({}, win, win.webContents);
				const afterZoom = win.webContents.getZoomFactor();
				return {
					ok: true,
					actionId: ${JSON.stringify(actionId)},
					itemId: item.id,
					label: item.label ?? null,
					beforeZoom,
					afterZoom,
					windowId: win.id,
					visible: win.isVisible(),
					focused: win.isFocused(),
					bounds: win.getBounds(),
					contentBounds: win.getContentBounds(),
				};
			})()`);
		return {
			ok: true,
			identity: ownership,
			readWindowMetrics,
			invokeMenu,
			close: () => mainCdp?.close(),
		};
	} catch (error) {
		mainCdp?.close();
		return {
			ok: false,
			blocked: "inspector_attach_or_verify_error",
			detail: error?.message ?? String(error),
		};
	} finally {
		await cdp
			.evaluate(
				"(() => { /* clearDiagnosticWindowOwner */ Reflect.deleteProperty(globalThis, '__loDiagWindowOwner'); return true; })()",
			)
			.catch(() => null);
	}
}

/**
 * Diagnostics-only viewport discriminator for modern `asks-scroll` (Desktop #2295).
 *
 * Compares the exact same synthetic long-Ask header Tab walk across:
 *   (A) Actual Size (zoom=1, real DIP window ~880x900, no CDP metrics override)
 *   (B) Real app menu zoom (`app-zoom-in` steps on the matched hidden window to
 *       the nearest reachable ~440 CSS px, no CDP metrics override)
 *   (C) Reset to Actual Size, then CDP emulated 440x1024 reported separately
 *
 * Includes positive / synthetic-cover-negative / recovery oracle controls using
 * the exact same predicate before accepting measurements, persists receipts and
 * focused PNG frames even if the subsequent natural 440x1024 case fails, and
 * restores menu zoom + clears emulation + closes the Node inspector in `finally`.
 */
export async function runModernAskScrollViewportDiagnostic(ctx, helpers) {
	const { kind, cdp, app, api, writeDiagnostic, captureDiagnostic } = ctx;
	const { waitMs, resetScroll, focusOn, keyPress } = helpers;
	const persist = (receipt) => {
		try {
			writeDiagnostic?.("viewport-diagnostic.json", receipt);
		} catch {
			/* best-effort diagnostic receipt durability */
		}
	};
	const capturesExpected = typeof captureDiagnostic === "function";
	const receipt = {
		format: 1,
		kind,
		status: "IN_PROGRESS",
		blockedReason: null,
		capturesExpected,
		requestedWindowSizeDip: MODERN_ASK_SCROLL_WINDOW_SIZE,
		targetWidthCss: MODERN_ASK_SCROLL_TARGET_WIDTH,
		ownership: null,
		zoomMemo: null,
		oracleControls: null,
		modes: {
			actual_size: null,
			app_zoom: null,
			emulated_440x1024: null,
		},
		comparison: null,
		cleanup: {
			coverRemoved: false,
			emulationCleared: false,
			zoomRestored: false,
			zoomAfterRestore: null,
			inspectorClosed: false,
			errors: [],
		},
	};
	const failBlocked = (reason, detail = null) => {
		receipt.status = "BLOCKED";
		receipt.blockedReason = reason;
		if (detail !== null) receipt.blockedDetail = detail;
		persist(receipt);
		throw new Error(
			`asks-scroll ${kind}: viewport diagnostic BLOCKED (${reason})${detail ? `: ${JSON.stringify(detail)}` : ""}`,
		);
	};
	const readRendererViewport = () =>
		cdp.evaluate(`(() => {
			/* readDiagnosticRendererViewport */
			const vv = window.visualViewport;
			return {
				innerWidth: window.innerWidth,
				innerHeight: window.innerHeight,
				outerWidth: window.outerWidth,
				outerHeight: window.outerHeight,
				devicePixelRatio: window.devicePixelRatio,
				visualViewport: vv
					? {
							width: Math.round(vv.width * 100) / 100,
							height: Math.round(vv.height * 100) / 100,
							scale: vv.scale,
						}
					: null,
				scrollWidth: document.documentElement?.scrollWidth ?? null,
				clientWidth: document.documentElement?.clientWidth ?? null,
			};
		})()`);
	const settleFrames = async (delayMs = 80) => {
		await cdp
			.evaluate(
				"typeof requestAnimationFrame === 'function' ? new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))) : true",
			)
			.catch(() => null);
		if (delayMs > 0) await waitMs(delayMs);
	};
	const settleZoomViewport = async (contentWidthDip, zoomFactor) => {
		const expectedCssWidth =
			typeof contentWidthDip === "number" &&
			contentWidthDip > 0 &&
			typeof zoomFactor === "number" &&
			zoomFactor > 0
				? contentWidthDip / zoomFactor
				: null;
		let last = await readRendererViewport();
		let steady = 0;
		for (let poll = 0; poll < 16; poll += 1) {
			if (
				expectedCssWidth !== null &&
				Math.abs(last.innerWidth - expectedCssWidth) <= 4
			) {
				await settleFrames(60);
				return { ...(await readRendererViewport()), settled: true };
			}
			await waitMs(50);
			const next = await readRendererViewport();
			if (
				next.innerWidth === last.innerWidth &&
				next.innerHeight === last.innerHeight &&
				next.devicePixelRatio === last.devicePixelRatio
			) {
				steady += 1;
				if (steady >= 2 && expectedCssWidth === null) {
					await settleFrames(40);
					return { ...next, settled: true };
				}
			} else {
				steady = 0;
			}
			last = next;
		}
		await settleFrames(60);
		return {
			...(await readRendererViewport()),
			settled:
				expectedCssWidth === null ||
				Math.abs(last.innerWidth - expectedCssWidth) <= 4,
		};
	};
	const removeCover = () =>
		cdp.evaluate(`(() => {
			/* removeDiagnosticOcclusionCover */
			const nodes = [...document.querySelectorAll('[${DIAGNOSTIC_COVER_ATTR}]')];
			for (const node of nodes) node.remove();
			return {
				removed: nodes.length,
				remaining: document.querySelectorAll('[${DIAGNOSTIC_COVER_ATTR}]').length,
			};
		})()`);
	const readDetailedFocusedTarget = async () => {
		const dom = await cdp.evaluate(buildFocusedTargetReadExpression());
		const ax = dom?.present ? await readFocusedAxNode(cdp) : null;
		const role = ax?.role || dom?.domRole || null;
		const accessibleName = ax?.name || dom?.domName?.resolved || "";
		const reading = {
			...dom,
			ax,
			role,
			accessibleName,
		};
		const predicate = evaluateFocusedTargetPredicate(reading);
		return { reading, predicate };
	};
	const captureStepFrame = async (label) => {
		if (typeof captureDiagnostic !== "function") return null;
		try {
			return await captureDiagnostic(label);
		} catch (error) {
			return { label, error: error?.message ?? String(error) };
		}
	};

	let bridge = null;
	try {
		await cdp.send("Emulation.clearDeviceMetricsOverride").catch(() => null);
		await removeCover().catch(() => null);
		await resetScroll();
		await settleFrames(80);

		const attachNode =
			ctx.attachNode ??
			(typeof api?.CdpClient?.attachNode === "function"
				? (port) => api.CdpClient.attachNode(port)
				: null);
		const bound = await attachMainWindowZoomBridge({ app, attachNode, cdp });
		if (!bound.ok) {
			failBlocked(bound.blocked, bound.detail);
		}
		bridge = bound;
		receipt.ownership = {
			pid: bridge.identity.pid,
			windowId: bridge.identity.windowId,
			window: bridge.identity.window,
			menu: bridge.identity.menu,
			windowCount: bridge.identity.windows?.length ?? 1,
			matchedWindowCount: 1,
		};
		persist(receipt);

		const ensureActualSize = async () => {
			const invoked = await bridge.invokeMenu("app-actual-size");
			if (!invoked?.ok) {
				failBlocked(invoked?.blocked ?? "actual_size_invoke_failed", invoked);
			}
			if (Math.abs(invoked.afterZoom - 1) >= DIAGNOSTIC_ZOOM_EPSILON) {
				failBlocked("actual_size_zoom_mismatch", invoked);
			}
			const renderer = await settleZoomViewport(
				invoked.contentBounds?.width,
				invoked.afterZoom,
			);
			const main = await bridge.readWindowMetrics();
			if (!main?.ok) {
				failBlocked(main?.blocked ?? "main_metrics_read_failed", main);
			}
			return { invoked, main, renderer };
		};

		const measureMode = async ({ modeKey, modeShort, label, emulated }) => {
			await resetScroll();
			await cdp.evaluate(
				"(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); })()",
			);
			await settleFrames(80);
			const main = await bridge.readWindowMetrics();
			if (!main?.ok) {
				failBlocked(main?.blocked ?? "main_metrics_read_failed", {
					modeKey,
					main,
				});
			}
			const renderer = await readRendererViewport();
			const seedSelector =
				'[data-lo-ask-bar="expanded"] [data-lo-ask-bar-next]';
			const seedFocused = await focusOn(seedSelector);
			if (!seedFocused) {
				failBlocked("seed_focus_failed", { modeKey, seedSelector });
			}
			await settleFrames(80);
			const steps = [];
			const captureStep = async (stepIndex, via) => {
				const { reading, predicate } = await readDetailedFocusedTarget();
				const markerSlug =
					reading.markers?.primary ?? reading.zone ?? reading.tag ?? "el";
				const frameLabel = sanitizeDiagnosticFrameLabel(
					kind,
					modeShort,
					stepIndex,
					markerSlug,
				);
				const captured = await captureStepFrame(frameLabel);
				const entry = {
					stepIndex,
					via,
					frameLabel,
					captured,
					reading,
					predicate,
				};
				steps.push(entry);
				return entry;
			};
			await captureStep(0, "seed-focus");
			for (let i = 1; i <= 12; i += 1) {
				await keyPress(["Tab"]);
				await settleFrames(80);
				const entry = await captureStep(i, "cdp-tab");
				if (entry.reading.zone !== "header") {
					/* Capture the immediately adjacent non-header Tab stop (first body control) and stop. */
					break;
				}
			}
			const headerSteps = steps.filter((s) => s.reading.zone === "header");
			const adjacentSteps = steps.filter((s) => s.reading.zone !== "header");
			return {
				modeKey,
				label,
				emulated,
				seedSelector,
				seedFocused,
				main,
				renderer,
				surfaces: steps[0]?.reading?.surfaces ?? null,
				steps,
				summary: {
					zoomFactor: main.zoomFactor,
					windowBoundsDip: main.bounds,
					contentBoundsDip: main.contentBounds,
					innerWidth: renderer.innerWidth,
					innerHeight: renderer.innerHeight,
					devicePixelRatio: renderer.devicePixelRatio,
					totalStepsRecorded: steps.length,
					headerStepsRecorded: headerSteps.length,
					adjacentStepsRecorded: adjacentSteps.length,
					headerPassedCount: headerSteps.filter((s) => s.predicate.pass).length,
					headerFailedCount: headerSteps.filter((s) => !s.predicate.pass)
						.length,
					headerLegacyCoveredCount: headerSteps.filter(
						(s) => s.reading.legacyProbe?.covered === true,
					).length,
					legacyProbeMismatchCount: steps.filter(
						(s) => s.predicate.legacyProbeMismatch === true,
					).length,
					headerStops: headerSteps.map((s) => ({
						stepIndex: s.stepIndex,
						via: s.via,
						marker: s.reading.markers?.primary ?? null,
						role: s.reading.role,
						accessibleName: s.reading.accessibleName,
						axSource: s.reading.ax?.source ?? null,
						focusVisible: s.reading.focusVisible,
						visibleArea: s.reading.visibleArea,
						visibleRatio: s.reading.visibleRatio,
						intersects: s.reading.intersects,
						predicatePass: s.predicate.pass,
						predicateReasons: s.predicate.reasons,
						topHit: s.predicate.topHit?.summary ?? null,
						legacyCovered: s.reading.legacyProbe?.covered ?? null,
						legacyHit: s.reading.legacyProbe?.topHit?.summary ?? null,
						legacyProbeMismatch: s.predicate.legacyProbeMismatch,
						frameLabel: s.frameLabel,
					})),
				},
			};
		};

		/* (A) Actual Size, zoom = 1.0, real DIP window, no CDP metrics override. */
		await ensureActualSize();
		receipt.modes.actual_size = await measureMode({
			modeKey: "actual_size",
			modeShort: "actual",
			label: "Actual Size (zoom=1, real DIP window, no emulation)",
			emulated: false,
		});
		persist(receipt);

		/*
		 * Oracle controls (positive / synthetic-cover-negative / recovery) using the
		 * exact same predicate on a named passing header target at Actual Size.
		 * Cover is strictly isolated to this test renderer and removed in `finally`.
		 */
		const passingHeaderSteps = receipt.modes.actual_size.steps.filter(
			(s) =>
				s.reading.zone === "header" &&
				s.predicate.pass === true &&
				typeof s.reading.markers?.primary === "string",
		);
		if (passingHeaderSteps.length === 0) {
			failBlocked("oracle_positive_target_unavailable_at_actual_size", {
				headerStops: receipt.modes.actual_size.summary.headerStops,
			});
		}
		const controlStep = passingHeaderSteps.at(-1);
		const controlMarker = controlStep.reading.markers.primary;
		const controlSelector = `[data-lo-ask-bar="expanded"] [${controlMarker}]`;
		await resetScroll();
		const reSeeded = await focusOn(
			'[data-lo-ask-bar="expanded"] [data-lo-ask-bar-next]',
		);
		if (!reSeeded) {
			failBlocked("oracle_control_seed_focus_failed", { controlSelector });
		}
		for (let t = 0; t < controlStep.stepIndex; t += 1) {
			await keyPress(["Tab"]);
		}
		await settleFrames(80);
		const positiveControl = await readDetailedFocusedTarget();
		if (
			!positiveControl.predicate.pass ||
			!positiveControl.predicate.centerPoint ||
			positiveControl.reading.markers?.primary !== controlMarker
		) {
			failBlocked("oracle_positive_control_failed", {
				controlSelector,
				expectedMarker: controlMarker,
				actualMarker: positiveControl.reading.markers?.primary ?? null,
				predicate: positiveControl.predicate,
			});
		}
		const { x: coverX, y: coverY } = positiveControl.predicate.centerPoint;
		let coverMount = null;
		let coverNegative = null;
		let coverFrame = null;
		let coverCleanup = null;
		try {
			coverMount = await cdp.evaluate(`(() => {
				/* injectDiagnosticOcclusionCover */
				for (const existing of document.querySelectorAll('[${DIAGNOSTIC_COVER_ATTR}]')) {
					existing.remove();
				}
				const cover = document.createElement("div");
				cover.setAttribute(${JSON.stringify(DIAGNOSTIC_COVER_ATTR)}, ${JSON.stringify(DIAGNOSTIC_COVER_VALUE)});
				cover.setAttribute("role", "presentation");
				cover.setAttribute("aria-hidden", "true");
				cover.style.position = "fixed";
				cover.style.left = ${JSON.stringify(`${Math.max(0, Math.round(coverX) - 12)}px`)};
				cover.style.top = ${JSON.stringify(`${Math.max(0, Math.round(coverY) - 12)}px`)};
				cover.style.width = "24px";
				cover.style.height = "24px";
				cover.style.zIndex = "2147483647";
				cover.style.pointerEvents = "auto";
				cover.style.background = "rgba(255, 0, 0, 0.01)";
				document.body.appendChild(cover);
				const r = cover.getBoundingClientRect();
				return {
					mounted: cover.isConnected,
					box: {
						left: Math.round(r.left),
						top: Math.round(r.top),
						right: Math.round(r.right),
						bottom: Math.round(r.bottom),
						width: Math.round(r.width),
						height: Math.round(r.height),
					},
				};
			})()`);
			await settleFrames(60);
			coverNegative = await readDetailedFocusedTarget();
			const coverFrameLabel = sanitizeDiagnosticFrameLabel(
				kind,
				"ctrl",
				controlStep.stepIndex,
				"cover",
			);
			coverFrame = await captureStepFrame(coverFrameLabel);
		} finally {
			coverCleanup = await removeCover().catch((error) => ({
				removed: 0,
				remaining: -1,
				error: error?.message ?? String(error),
			}));
		}
		await settleFrames(60);
		const recoveryControl = await readDetailedFocusedTarget();
		const negativeSawCover =
			coverNegative?.predicate?.pass === false &&
			coverNegative?.predicate?.topHit?.dataMarkers?.[DIAGNOSTIC_COVER_ATTR] ===
				DIAGNOSTIC_COVER_VALUE;
		const coverRemovedCleanly = coverCleanup?.remaining === 0;
		const recoveryPassed =
			recoveryControl?.predicate?.pass === true &&
			recoveryControl?.reading?.markers?.primary === controlMarker;
		receipt.oracleControls = {
			isolatedSyntheticNegative: true,
			countedAsProductFailure: false,
			targetSelector: controlSelector,
			targetMarker: controlMarker,
			targetStepIndex: controlStep.stepIndex,
			positive: {
				pass: positiveControl.predicate.pass,
				role: positiveControl.reading.role,
				accessibleName: positiveControl.reading.accessibleName,
				focusVisible: positiveControl.reading.focusVisible,
				visibleArea: positiveControl.reading.visibleArea,
				centerPoint: positiveControl.predicate.centerPoint,
				topHit: positiveControl.predicate.topHit,
			},
			coverNegative: {
				mount: coverMount,
				pass: coverNegative?.predicate?.pass ?? null,
				reasons: coverNegative?.predicate?.reasons ?? [],
				topHit: coverNegative?.predicate?.topHit ?? null,
				sawSyntheticCoverOwner: negativeSawCover,
				frame: coverFrame,
			},
			cleanup: coverCleanup,
			recovery: {
				pass: recoveryControl?.predicate?.pass ?? null,
				reasons: recoveryControl?.predicate?.reasons ?? [],
				topHit: recoveryControl?.predicate?.topHit ?? null,
			},
			ok:
				positiveControl.predicate.pass === true &&
				negativeSawCover === true &&
				coverRemovedCleanly === true &&
				recoveryPassed === true,
		};
		persist(receipt);
		if (!receipt.oracleControls.ok) {
			failBlocked("oracle_controls_failed", receipt.oracleControls);
		}

		/* (B) Verified real app menu zoom steps toward nearest reachable ~440 CSS px. */
		const actualBaseline = await ensureActualSize();
		const zoomSteps = [
			{
				step: 0,
				action: "app-actual-size",
				beforeZoom: actualBaseline.invoked.beforeZoom,
				zoomFactor: actualBaseline.main.zoomFactor,
				bounds: actualBaseline.main.bounds,
				contentBounds: actualBaseline.main.contentBounds,
				innerWidth: actualBaseline.renderer.innerWidth,
				innerHeight: actualBaseline.renderer.innerHeight,
				devicePixelRatio: actualBaseline.renderer.devicePixelRatio,
				settled: actualBaseline.renderer.settled,
			},
		];
		for (let step = 1; step <= MODERN_ASK_SCROLL_MAX_ZOOM_STEPS; step += 1) {
			const lastStep = zoomSteps.at(-1);
			if (lastStep.innerWidth <= MODERN_ASK_SCROLL_TARGET_WIDTH) break;
			const clicked = await bridge.invokeMenu("app-zoom-in");
			if (!clicked?.ok) {
				failBlocked(clicked?.blocked ?? "zoom_in_invoke_failed", {
					step,
					clicked,
				});
			}
			const renderer = await settleZoomViewport(
				clicked.contentBounds?.width,
				clicked.afterZoom,
			);
			const main = await bridge.readWindowMetrics();
			if (!main?.ok) {
				failBlocked(main?.blocked ?? "main_metrics_read_failed", {
					step,
					main,
				});
			}
			zoomSteps.push({
				step,
				action: "app-zoom-in",
				beforeZoom: clicked.beforeZoom,
				zoomFactor: main.zoomFactor,
				bounds: main.bounds,
				contentBounds: main.contentBounds,
				innerWidth: renderer.innerWidth,
				innerHeight: renderer.innerHeight,
				devicePixelRatio: renderer.devicePixelRatio,
				settled: renderer.settled,
			});
			if (clicked.afterZoom <= clicked.beforeZoom + DIAGNOSTIC_ZOOM_EPSILON) {
				break;
			}
			if (renderer.innerWidth <= MODERN_ASK_SCROLL_TARGET_WIDTH) {
				break;
			}
		}
		const maxObservedZoom = zoomSteps.reduce(
			(max, entry) => Math.max(max, entry.zoomFactor),
			0,
		);
		if (zoomSteps.length <= 1 || maxObservedZoom <= 1.05) {
			failBlocked("app_zoom_in_did_not_increase_zoom", { zoomSteps });
		}
		const selectedZoom = selectNearestZoomStep(
			zoomSteps,
			MODERN_ASK_SCROLL_TARGET_WIDTH,
		);
		if (!selectedZoom || selectedZoom.step === 0) {
			failBlocked("app_zoom_nearest_step_invalid", { zoomSteps, selectedZoom });
		}
		let replayedToNearest = false;
		if (selectedZoom.step !== zoomSteps.at(-1).step) {
			/* Previous step was closer to 440 CSS px than the overshoot step: replay exact menu steps. */
			await ensureActualSize();
			for (let s = 1; s <= selectedZoom.step; s += 1) {
				const clicked = await bridge.invokeMenu("app-zoom-in");
				if (!clicked?.ok) {
					failBlocked(clicked?.blocked ?? "zoom_replay_failed", { s, clicked });
				}
				await settleZoomViewport(
					clicked.contentBounds?.width,
					clicked.afterZoom,
				);
			}
			replayedToNearest = true;
		}
		const zoomLiveMain = await bridge.readWindowMetrics();
		if (!zoomLiveMain?.ok) {
			failBlocked(
				zoomLiveMain?.blocked ?? "main_metrics_read_failed",
				zoomLiveMain,
			);
		}
		const zoomLiveRenderer = await readRendererViewport();
		receipt.zoomMemo = {
			targetWidthCss: MODERN_ASK_SCROLL_TARGET_WIDTH,
			maxSteps: MODERN_ASK_SCROLL_MAX_ZOOM_STEPS,
			selectedStep: selectedZoom.step,
			replayedToNearest,
			measuredZoomFactor: zoomLiveMain.zoomFactor,
			measuredInnerWidth: zoomLiveRenderer.innerWidth,
			measuredInnerHeight: zoomLiveRenderer.innerHeight,
			deltaFromTargetPx:
				zoomLiveRenderer.innerWidth - MODERN_ASK_SCROLL_TARGET_WIDTH,
			windowBoundsDip: zoomLiveMain.bounds,
			contentBoundsDip: zoomLiveMain.contentBounds,
			steps: zoomSteps,
		};
		receipt.modes.app_zoom = await measureMode({
			modeKey: "app_zoom",
			modeShort: "zoom",
			label: `Real app menu zoom (step ${selectedZoom.step}, measured ${zoomLiveRenderer.innerWidth}x${zoomLiveRenderer.innerHeight} CSS px, no emulation)`,
			emulated: false,
		});
		const footerPrimarySelector =
			'[data-lo-ask-bar="expanded"] [data-lo-ask-bar-primary]:not(:disabled):not([aria-disabled="true"])';
		const measureFooterPrimaryAtAppZoom = async () => {
			let state = null;
			let focused = false;
			let reading = null;
			let predicate = null;
			let frameLabel = null;
			let captured = null;
			try {
				state = await cdp.evaluate(`(() => {
					/* readDiagnosticFooterPrimaryState */
					const el = document.querySelector(
						'[data-lo-ask-bar="expanded"] [data-lo-ask-bar-primary]',
					);
					const body = document.querySelector(
						'[data-lo-ask-bar="expanded"] [data-lo-ask-bar-body]',
					);
					if (!el) {
						return {
							present: false,
							disabled: false,
							ariaDisabled: null,
							enabled: false,
							outsideBody: false,
							belowBody: false,
							text: "",
						};
					}
					const disabled = Boolean(el.disabled);
					const ariaDisabled = el.getAttribute("aria-disabled");
					const enabled = !disabled && ariaDisabled !== "true";
					const r = el.getBoundingClientRect();
					const br = body ? body.getBoundingClientRect() : null;
					const outsideBody = Boolean(body && !body.contains(el));
					const belowBody = Boolean(body && br && r.top >= br.bottom - 1);
					const text = (el.textContent ?? "").trim().replace(/\\s+/g, " ");
					return {
						present: true,
						disabled,
						ariaDisabled,
						enabled,
						outsideBody,
						belowBody,
						text,
					};
				})()`);
				const present = state?.present === true;
				const disabled = Boolean(state?.disabled);
				const ariaDisabled = state?.ariaDisabled ?? null;
				const enabled =
					present &&
					!disabled &&
					ariaDisabled !== "true" &&
					state?.enabled !== false;
				const outsideBody = Boolean(state?.outsideBody);
				const belowBody = Boolean(state?.belowBody);
				const text = typeof state?.text === "string" ? state.text : "";
				let status = "missing";
				if (!present) {
					status = "missing";
				} else if (!enabled) {
					status = "disabled";
				} else {
					focused = Boolean(await focusOn(footerPrimarySelector));
					if (!focused) {
						status = "focus_failed";
					} else {
						await settleFrames(80);
						const detailed = await readDetailedFocusedTarget();
						reading = detailed.reading;
						predicate = detailed.predicate;
						frameLabel = sanitizeDiagnosticFrameLabel(
							kind,
							"zoom",
							0,
							"footer-primary",
						);
						captured = await captureStepFrame(frameLabel);
						if (!(reading?.isPrimary && reading?.inBar)) {
							status = "focus_lost";
						} else if (capturesExpected && !(captured && !captured.error)) {
							status = "frame_unavailable";
						} else {
							status = "recorded";
						}
					}
				}
				return {
					status,
					via: "direct-focus",
					enabled,
					disabled,
					ariaDisabled,
					outsideBody,
					belowBody,
					text,
					focused,
					reading,
					predicate,
					frameLabel,
					captured,
				};
			} catch (error) {
				return {
					status: "observation_error",
					via: "direct-focus",
					enabled: Boolean(state?.enabled),
					disabled: Boolean(state?.disabled),
					ariaDisabled: state?.ariaDisabled ?? null,
					outsideBody: Boolean(state?.outsideBody),
					belowBody: Boolean(state?.belowBody),
					text: typeof state?.text === "string" ? state.text : "",
					focused,
					reading,
					predicate,
					frameLabel,
					captured,
					error: error?.message ?? String(error),
				};
			}
		};
		const appZoomFooterPrimary = await measureFooterPrimaryAtAppZoom();
		receipt.modes.app_zoom.footerPrimary = appZoomFooterPrimary;
		receipt.modes.app_zoom.summary.footerPrimary = {
			status: appZoomFooterPrimary.status,
			via: appZoomFooterPrimary.via,
			enabled: appZoomFooterPrimary.enabled,
			disabled: appZoomFooterPrimary.disabled,
			ariaDisabled: appZoomFooterPrimary.ariaDisabled,
			outsideBody: appZoomFooterPrimary.outsideBody,
			belowBody: appZoomFooterPrimary.belowBody,
			text: appZoomFooterPrimary.text,
			focused: appZoomFooterPrimary.focused,
			role: appZoomFooterPrimary.reading?.role ?? null,
			accessibleName: appZoomFooterPrimary.reading?.accessibleName ?? null,
			focusVisible: appZoomFooterPrimary.reading?.focusVisible ?? null,
			visibleArea: appZoomFooterPrimary.reading?.visibleArea ?? null,
			visibleRatio: appZoomFooterPrimary.reading?.visibleRatio ?? null,
			intersects: appZoomFooterPrimary.reading?.intersects ?? null,
			predicatePass: appZoomFooterPrimary.predicate?.pass ?? null,
			predicateReasons: appZoomFooterPrimary.predicate?.reasons ?? [],
			topHit: appZoomFooterPrimary.predicate?.topHit?.summary ?? null,
			legacyCovered: appZoomFooterPrimary.reading?.legacyProbe?.covered ?? null,
			legacyHit:
				appZoomFooterPrimary.reading?.legacyProbe?.topHit?.summary ?? null,
			legacyProbeMismatch:
				appZoomFooterPrimary.predicate?.legacyProbeMismatch ?? null,
			frameLabel: appZoomFooterPrimary.frameLabel,
			captured: appZoomFooterPrimary.captured
				? {
						label:
							appZoomFooterPrimary.captured.label ??
							appZoomFooterPrimary.frameLabel,
						error: appZoomFooterPrimary.captured.error ?? null,
					}
				: null,
		};
		persist(receipt);

		/* (C) Reset to Actual Size, then re-enter prior 440x1024 CDP emulation separately. */
		const resetForEmulation = await ensureActualSize();
		const nativeDpr = resetForEmulation.renderer.devicePixelRatio;
		const emuReply = await cdp
			.send("Emulation.setDeviceMetricsOverride", {
				width: 440,
				height: 1024,
				deviceScaleFactor: nativeDpr,
				mobile: false,
			})
			.catch((error) => ({ error: error?.message ?? String(error) }));
		await waitMs(400);
		await settleFrames(80);
		receipt.modes.emulated_440x1024 = await measureMode({
			modeKey: "emulated_440x1024",
			modeShort: "emu440",
			label: "Reset to Actual Size + CDP Emulation 440x1024",
			emulated: true,
		});
		receipt.modes.emulated_440x1024.emulationOverride = {
			requested: { width: 440, height: 1024, deviceScaleFactor: nativeDpr },
			applied: !emuReply?.error,
			error: emuReply?.error ?? null,
			matchedRequestedCssViewport:
				receipt.modes.emulated_440x1024.renderer.innerWidth === 440 &&
				receipt.modes.emulated_440x1024.renderer.innerHeight === 1024,
		};

		receipt.comparison = {
			actual_size: receipt.modes.actual_size.summary,
			app_zoom: receipt.modes.app_zoom.summary,
			emulated_440x1024: receipt.modes.emulated_440x1024.summary,
		};
		receipt.status = "COMPLETE";
		persist(receipt);
		return receipt;
	} finally {
		try {
			const cleanCover = await removeCover();
			receipt.cleanup.coverRemoved = cleanCover?.remaining === 0;
		} catch (error) {
			receipt.cleanup.errors.push(`removeCover: ${error?.message ?? error}`);
		}
		await cdp
			.evaluate(
				"(() => { Reflect.deleteProperty(globalThis, '__loDiagWindowOwner'); return true; })()",
			)
			.catch(() => null);
		try {
			await cdp.send("Emulation.clearDeviceMetricsOverride");
			receipt.cleanup.emulationCleared = true;
		} catch (error) {
			receipt.cleanup.errors.push(
				`clearDeviceMetricsOverride: ${error?.message ?? error}`,
			);
		}
		if (bridge) {
			try {
				const restored = await bridge.invokeMenu("app-actual-size");
				if (restored?.ok) {
					await settleZoomViewport(
						restored.contentBounds?.width,
						restored.afterZoom,
					);
					receipt.cleanup.zoomAfterRestore = restored.afterZoom;
					receipt.cleanup.zoomRestored =
						Math.abs(restored.afterZoom - 1) < DIAGNOSTIC_ZOOM_EPSILON;
				} else {
					receipt.cleanup.errors.push(
						`restoreZoom: ${JSON.stringify(restored)}`,
					);
				}
			} catch (error) {
				receipt.cleanup.errors.push(`restoreZoom: ${error?.message ?? error}`);
			} finally {
				try {
					bridge.close();
					receipt.cleanup.inspectorClosed = true;
				} catch (error) {
					receipt.cleanup.errors.push(
						`closeInspector: ${error?.message ?? error}`,
					);
				}
			}
		} else {
			receipt.cleanup.inspectorClosed = true;
		}
		persist(receipt);
		console.error(
			`asks-app-regression: viewport-diagnostic (${kind}) ${JSON.stringify({
				status: receipt.status,
				blockedReason: receipt.blockedReason,
				oracleControlsOk: receipt.oracleControls?.ok ?? null,
				zoomMemo: receipt.zoomMemo
					? {
							selectedStep: receipt.zoomMemo.selectedStep,
							zoomFactor: receipt.zoomMemo.measuredZoomFactor,
							innerWidth: receipt.zoomMemo.measuredInnerWidth,
							innerHeight: receipt.zoomMemo.measuredInnerHeight,
							boundsDip: receipt.zoomMemo.windowBoundsDip,
						}
					: null,
				comparison: receipt.comparison,
				cleanup: receipt.cleanup,
			})}`,
		);
	}
}

/**
 * Shared unclipped & hit-owned control check used across every mode's header
 * Tab stops and the real-zoom footer primary CTA.
 *
 * CRITICAL: `evaluateFocusedTargetPredicate` alone permits a clipped sliver
 * whose remaining intersection still has `visibleArea > 0` and a hit-testable
 * center (the exact pre-#2336 defect where `Minimize questions` was clipped by
 * `pane-row` to 8x28, `visibleRatio: 0.2857`). This helper closes that gap by
 * demanding >= 99% visibility, full `clippedRect` match within 0.5px, zero
 * clipping ancestors, all hit samples target-owned, and an unoccluded legacy
 * probe.
 */
function assertUnclippedHitOwnedControl(label, reading, predicate) {
	assert(
		reading && typeof reading === "object",
		`${label}: missing focused target reading`,
	);
	assert.equal(
		predicate?.pass,
		true,
		`${label}: focused target predicate failed (reasons=${JSON.stringify(predicate?.reasons ?? [])})`,
	);
	assert(
		typeof reading.visibleRatio === "number" &&
			Number.isFinite(reading.visibleRatio) &&
			reading.visibleRatio >= 0.99,
		`${label}: control is clipped (visibleRatio=${JSON.stringify(reading.visibleRatio)}, expected >= 0.99; rawRect=${JSON.stringify(reading.rawRect)}, clippedRect=${JSON.stringify(reading.clippedRect)})`,
	);
	assert(
		reading.rawRect &&
			reading.clippedRect &&
			typeof reading.rawRect.width === "number" &&
			typeof reading.rawRect.height === "number" &&
			typeof reading.clippedRect.width === "number" &&
			typeof reading.clippedRect.height === "number" &&
			reading.clippedRect.width >= reading.rawRect.width - 0.5 &&
			reading.clippedRect.height >= reading.rawRect.height - 0.5,
		`${label}: clippedRect must match rawRect within 0.5px (rawRect=${JSON.stringify(reading.rawRect)}, clippedRect=${JSON.stringify(reading.clippedRect)})`,
	);
	assert(
		Array.isArray(reading.clipAncestors),
		`${label}: missing clipAncestors reading`,
	);
	const clippingAncestors = reading.clipAncestors.filter(
		(anc) => anc?.clipsElementX === true || anc?.clipsElementY === true,
	);
	assert.equal(
		clippingAncestors.length,
		0,
		`${label}: control clipped by ancestor(s): ${JSON.stringify(clippingAncestors)}`,
	);
	assert(
		Array.isArray(reading.samples) &&
			reading.samples.length >= 1 &&
			reading.samples.every((sample) => sample?.ownedByTarget === true),
		`${label}: every hit-test sample must be owned by target (samples=${JSON.stringify(reading.samples)})`,
	);
	assert.equal(
		reading.legacyProbe?.covered,
		false,
		`${label}: legacyProbe reported covered=${JSON.stringify(reading.legacyProbe?.covered)} (topHit=${JSON.stringify(reading.legacyProbe?.topHit?.summary ?? null)})`,
	);
	assert.equal(
		reading.legacyProbe?.ownedByTarget,
		true,
		`${label}: legacyProbe must be ownedByTarget (got ${JSON.stringify(reading.legacyProbe?.ownedByTarget)}, topHit=${JSON.stringify(reading.legacyProbe?.topHit?.summary ?? null)})`,
	);
}

function assertModeHeaderViewportProof(
	modeLabel,
	mode,
	{ requireMinimizeCapture = false } = {},
) {
	assert(mode && typeof mode === "object", `${modeLabel}: missing mode record`);
	assert(
		typeof mode.summary?.headerStepsRecorded === "number" &&
			mode.summary.headerStepsRecorded >= 3,
		`${modeLabel}: expected >= 3 header steps recorded, got ${JSON.stringify(mode.summary?.headerStepsRecorded)}`,
	);
	assert.equal(
		mode.summary?.headerFailedCount,
		0,
		`${modeLabel}: expected headerFailedCount === 0, got ${JSON.stringify(mode.summary?.headerFailedCount)}`,
	);
	assert.equal(
		mode.summary?.headerLegacyCoveredCount,
		0,
		`${modeLabel}: expected headerLegacyCoveredCount === 0, got ${JSON.stringify(mode.summary?.headerLegacyCoveredCount)}`,
	);
	assert.equal(
		mode.summary?.legacyProbeMismatchCount,
		0,
		`${modeLabel}: expected legacyProbeMismatchCount === 0, got ${JSON.stringify(mode.summary?.legacyProbeMismatchCount)}`,
	);
	assert(Array.isArray(mode.steps), `${modeLabel}: missing steps array`);
	const headerSteps = mode.steps.filter((s) => s?.reading?.zone === "header");
	assert(
		headerSteps.length >= 3,
		`${modeLabel}: expected >= 3 header steps in steps[], got ${headerSteps.length}`,
	);
	for (const step of headerSteps) {
		assertUnclippedHitOwnedControl(
			`${modeLabel} header step ${step.stepIndex} (${step.reading?.markers?.primary ?? "unknown"})`,
			step.reading,
			step.predicate,
		);
	}
	const minimize = headerSteps.find(
		(s) => s?.reading?.markers?.primary === "data-lo-ask-bar-minimize",
	);
	assert(
		minimize,
		`${modeLabel}: data-lo-ask-bar-minimize was not reached during the header Tab walk`,
	);
	assert.equal(
		minimize.via,
		"cdp-tab",
		`${modeLabel}: data-lo-ask-bar-minimize must be reached via "cdp-tab" (got ${JSON.stringify(minimize.via)})`,
	);
	assert.equal(
		minimize.reading?.role,
		"button",
		`${modeLabel}: data-lo-ask-bar-minimize must expose role "button" (got ${JSON.stringify(minimize.reading?.role)})`,
	);
	assert(
		typeof minimize.reading?.accessibleName === "string" &&
			minimize.reading.accessibleName.trim().length > 0,
		`${modeLabel}: data-lo-ask-bar-minimize must expose a non-empty accessibleName`,
	);
	assert.equal(
		minimize.reading?.focusVisible,
		true,
		`${modeLabel}: Tab-reached data-lo-ask-bar-minimize must match :focus-visible`,
	);
	assert(
		typeof minimize.reading?.rawRect?.width === "number" &&
			typeof minimize.reading?.rawRect?.height === "number" &&
			minimize.reading.rawRect.width >= 24 &&
			minimize.reading.rawRect.height >= 24,
		`${modeLabel}: data-lo-ask-bar-minimize rawRect must be >= 24x24 (got ${JSON.stringify(minimize.reading?.rawRect)})`,
	);
	if (requireMinimizeCapture) {
		assert(
			Boolean(minimize.captured) && !minimize.captured.error,
			`${modeLabel}: data-lo-ask-bar-minimize must have a captured diagnostic frame without error (got ${JSON.stringify(minimize.captured)})`,
		);
	}
}

/**
 * Pure executable proof assertions over the receipt returned by
 * `runModernAskScrollViewportDiagnostic` (called after its `finally` block has
 * populated `receipt.cleanup`). Fails closed on any clipped Ask Bar control,
 * missing/disabled/clipped footer primary CTA at real 2x zoom, broken pane-row
 * clip / chat-column floor invariant, failed oracle control, or incomplete
 * teardown.
 */
export function assertModernAskScrollViewportProof(receipt, kind) {
	const leg = kind ?? receipt?.kind ?? "unknown";
	const prefix = `asks-scroll ${leg} viewport proof`;
	assert(
		receipt && typeof receipt === "object",
		`${prefix}: missing viewport diagnostic receipt`,
	);
	assert.equal(
		receipt.status,
		"COMPLETE",
		`${prefix}: expected status "COMPLETE", got ${JSON.stringify(receipt.status)} (blockedReason=${JSON.stringify(receipt.blockedReason)})`,
	);
	assert.equal(
		receipt.blockedReason,
		null,
		`${prefix}: expected blockedReason === null, got ${JSON.stringify(receipt.blockedReason)}`,
	);
	const capturesExpected = receipt.capturesExpected === true;

	/* Ownership & View menu actions */
	const ownership = receipt.ownership;
	assert(
		ownership && typeof ownership === "object",
		`${prefix}: missing ownership record`,
	);
	assert(
		Number.isInteger(ownership.windowCount) && ownership.windowCount >= 1,
		`${prefix}: expected positive integer ownership.windowCount, got ${JSON.stringify(ownership.windowCount)}`,
	);
	assert.equal(
		ownership.matchedWindowCount,
		1,
		`${prefix}: expected ownership.matchedWindowCount === 1, got ${JSON.stringify(ownership.matchedWindowCount)}`,
	);
	assert(
		Number.isInteger(ownership.pid) && ownership.pid > 0,
		`${prefix}: expected integer ownership.pid, got ${JSON.stringify(ownership.pid)}`,
	);
	assert(
		Number.isInteger(ownership.windowId) &&
			ownership.windowId === ownership.window?.id,
		`${prefix}: expected integer ownership.windowId matching ownership.window.id (windowId=${JSON.stringify(ownership.windowId)}, window.id=${JSON.stringify(ownership.window?.id)})`,
	);
	assert.equal(
		ownership.window?.urlMatches,
		true,
		`${prefix}: owned main window must satisfy urlMatches === true`,
	);
	assert.equal(
		ownership.window?.ownerMatched,
		true,
		`${prefix}: owned main window must satisfy ownerMatched === true`,
	);
	assert.equal(
		ownership.window?.visible,
		false,
		`${prefix}: owned main window must stay hidden (visible === false)`,
	);
	for (const menuKey of ["actualSize", "zoomIn"]) {
		const item = ownership.menu?.[menuKey];
		assert.equal(
			item?.present,
			true,
			`${prefix}: View menu item ${menuKey} must be present`,
		);
		assert.equal(
			item?.enabled,
			true,
			`${prefix}: View menu item ${menuKey} must be enabled`,
		);
		assert.equal(
			item?.clickable,
			true,
			`${prefix}: View menu item ${menuKey} must be clickable`,
		);
	}

	/* Oracle controls: positive / synthetic-cover-negative / cleanup / recovery */
	const oracle = receipt.oracleControls;
	assert(
		oracle && typeof oracle === "object",
		`${prefix}: missing oracleControls record`,
	);
	assert.equal(oracle.ok, true, `${prefix}: oracleControls.ok must be true`);
	assert.equal(
		oracle.isolatedSyntheticNegative,
		true,
		`${prefix}: oracleControls.isolatedSyntheticNegative must be true`,
	);
	assert.equal(
		oracle.countedAsProductFailure,
		false,
		`${prefix}: oracleControls.countedAsProductFailure must be false`,
	);
	assert.equal(
		oracle.positive?.pass,
		true,
		`${prefix}: oracle positive control must pass`,
	);
	assert.equal(
		oracle.coverNegative?.pass,
		false,
		`${prefix}: oracle synthetic cover negative control must fail predicate (pass === false)`,
	);
	assert.equal(
		oracle.coverNegative?.sawSyntheticCoverOwner,
		true,
		`${prefix}: oracle synthetic cover negative control must observe synthetic cover owner`,
	);
	assert.equal(
		oracle.coverNegative?.topHit?.dataMarkers?.[DIAGNOSTIC_COVER_ATTR],
		DIAGNOSTIC_COVER_VALUE,
		`${prefix}: oracle cover negative topHit must carry ${DIAGNOSTIC_COVER_ATTR}=${DIAGNOSTIC_COVER_VALUE}`,
	);
	assert.equal(
		oracle.cleanup?.remaining,
		0,
		`${prefix}: oracle synthetic cover cleanup must leave 0 remaining nodes (got ${JSON.stringify(oracle.cleanup?.remaining)})`,
	);
	assert.equal(
		oracle.recovery?.pass,
		true,
		`${prefix}: oracle recovery control must pass after cover removal`,
	);
	if (capturesExpected) {
		assert(
			Boolean(oracle.coverNegative?.frame) && !oracle.coverNegative.frame.error,
			`${prefix}: expected oracle coverNegative frame without error (got ${JSON.stringify(oracle.coverNegative?.frame)})`,
		);
	}

	/* Teardown (`finally` block invariants) */
	const cleanup = receipt.cleanup;
	assert(
		cleanup && typeof cleanup === "object",
		`${prefix}: missing cleanup teardown record`,
	);
	assert.equal(
		cleanup.coverRemoved,
		true,
		`${prefix}: cleanup.coverRemoved must be true`,
	);
	assert.equal(
		cleanup.emulationCleared,
		true,
		`${prefix}: cleanup.emulationCleared must be true`,
	);
	assert.equal(
		cleanup.zoomRestored,
		true,
		`${prefix}: cleanup.zoomRestored must be true`,
	);
	assert(
		typeof cleanup.zoomAfterRestore === "number" &&
			Number.isFinite(cleanup.zoomAfterRestore) &&
			Math.abs(cleanup.zoomAfterRestore - 1) < DIAGNOSTIC_ZOOM_EPSILON,
		`${prefix}: cleanup.zoomAfterRestore must return to 1.0 within ${DIAGNOSTIC_ZOOM_EPSILON} (got ${JSON.stringify(cleanup.zoomAfterRestore)})`,
	);
	assert.equal(
		cleanup.inspectorClosed,
		true,
		`${prefix}: cleanup.inspectorClosed must be true`,
	);
	assert(
		Array.isArray(cleanup.errors) && cleanup.errors.length === 0,
		`${prefix}: cleanup.errors must be empty (got ${JSON.stringify(cleanup.errors)})`,
	);

	/* Mode A: Actual Size (zoom=1, no emulation) */
	const actual = receipt.modes?.actual_size;
	assert(
		actual && typeof actual === "object",
		`${prefix}: missing modes.actual_size`,
	);
	assert.equal(
		actual.emulated,
		false,
		`${prefix} actual_size: emulated must be false`,
	);
	assert(
		typeof actual.summary?.zoomFactor === "number" &&
			Math.abs(actual.summary.zoomFactor - 1) < DIAGNOSTIC_ZOOM_EPSILON,
		`${prefix} actual_size: zoomFactor must be 1.0 within ${DIAGNOSTIC_ZOOM_EPSILON} (got ${JSON.stringify(actual.summary?.zoomFactor)})`,
	);
	assertModeHeaderViewportProof(`${prefix} actual_size`, actual, {
		requireMinimizeCapture: false,
	});

	/* Mode B: Real app 2x menu zoom (no emulation) */
	const appZoom = receipt.modes?.app_zoom;
	assert(
		appZoom && typeof appZoom === "object",
		`${prefix}: missing modes.app_zoom`,
	);
	assert.equal(
		appZoom.emulated,
		false,
		`${prefix} app_zoom: emulated must be false`,
	);
	const zoomMemo = receipt.zoomMemo;
	assert(
		zoomMemo && typeof zoomMemo === "object",
		`${prefix} app_zoom: missing zoomMemo`,
	);
	assert(
		typeof zoomMemo.selectedStep === "number" && zoomMemo.selectedStep >= 1,
		`${prefix} app_zoom: zoomMemo.selectedStep must be >= 1 (got ${JSON.stringify(zoomMemo.selectedStep)})`,
	);
	assert(
		typeof zoomMemo.measuredZoomFactor === "number" &&
			zoomMemo.measuredZoomFactor >= 1.9 &&
			zoomMemo.measuredZoomFactor <= 2.1,
		`${prefix} app_zoom: measuredZoomFactor must be within [1.9, 2.1] (got ${JSON.stringify(zoomMemo.measuredZoomFactor)})`,
	);
	assert(
		typeof zoomMemo.measuredInnerWidth === "number" &&
			Math.abs(zoomMemo.measuredInnerWidth - MODERN_ASK_SCROLL_TARGET_WIDTH) <=
				4,
		`${prefix} app_zoom: measuredInnerWidth must be within 4px of ${MODERN_ASK_SCROLL_TARGET_WIDTH} (got ${JSON.stringify(zoomMemo.measuredInnerWidth)})`,
	);
	assert(
		typeof zoomMemo.contentBoundsDip?.width === "number" &&
			zoomMemo.contentBoundsDip.width >= 800,
		`${prefix} app_zoom: contentBoundsDip.width must be >= 800 (got ${JSON.stringify(zoomMemo.contentBoundsDip)})`,
	);
	const surfaces = appZoom.surfaces;
	assert(
		surfaces?.paneRow && typeof surfaces.paneRow === "object",
		`${prefix} app_zoom: missing surfaces.paneRow measurement`,
	);
	assert(
		surfaces?.chatColumn && typeof surfaces.chatColumn === "object",
		`${prefix} app_zoom: missing surfaces.chatColumn measurement`,
	);
	assert(
		surfaces?.askBar && typeof surfaces.askBar === "object",
		`${prefix} app_zoom: missing surfaces.askBar measurement`,
	);
	assert.equal(
		surfaces.paneRow.overflowX,
		"clip",
		`${prefix} app_zoom: pane-row must preserve overflow-x: clip (got ${JSON.stringify(surfaces.paneRow.overflowX)})`,
	);
	assert.equal(
		surfaces.paneRow.scrollLeft,
		0,
		`${prefix} app_zoom: pane-row must keep scrollLeft === 0 (got ${JSON.stringify(surfaces.paneRow.scrollLeft)})`,
	);
	assert(
		typeof surfaces.chatColumn.box?.width === "number" &&
			surfaces.chatColumn.box.width >= 479,
		`${prefix} app_zoom: chat-column must preserve >= 479px floor (got ${JSON.stringify(surfaces.chatColumn.box)})`,
	);
	assert(
		typeof surfaces.paneRow.box?.left === "number" &&
			typeof surfaces.paneRow.box?.right === "number" &&
			typeof surfaces.askBar.box?.left === "number" &&
			typeof surfaces.askBar.box?.right === "number" &&
			surfaces.askBar.box.left >= surfaces.paneRow.box.left - 0.5 &&
			surfaces.askBar.box.right <= surfaces.paneRow.box.right + 0.5,
		`${prefix} app_zoom: askBar must fit horizontally inside pane-row (askBar=${JSON.stringify(surfaces.askBar.box)}, paneRow=${JSON.stringify(surfaces.paneRow.box)})`,
	);
	assertModeHeaderViewportProof(`${prefix} app_zoom`, appZoom, {
		requireMinimizeCapture: capturesExpected,
	});

	const footerPrimary = appZoom.footerPrimary;
	assert(
		footerPrimary && typeof footerPrimary === "object",
		`${prefix} app_zoom: missing footerPrimary measurement`,
	);
	assert.equal(
		footerPrimary.status,
		"recorded",
		`${prefix} app_zoom footerPrimary: expected status "recorded", got ${JSON.stringify(footerPrimary.status)}`,
	);
	assert.equal(
		footerPrimary.enabled,
		true,
		`${prefix} app_zoom footerPrimary: must be enabled`,
	);
	assert.equal(
		footerPrimary.disabled,
		false,
		`${prefix} app_zoom footerPrimary: must not be disabled`,
	);
	assert.notEqual(
		footerPrimary.ariaDisabled,
		"true",
		`${prefix} app_zoom footerPrimary: ariaDisabled must not be "true"`,
	);
	assert.equal(
		footerPrimary.outsideBody,
		true,
		`${prefix} app_zoom footerPrimary: must render outside [data-lo-ask-bar-body]`,
	);
	assert.equal(
		footerPrimary.belowBody,
		true,
		`${prefix} app_zoom footerPrimary: must sit below [data-lo-ask-bar-body]`,
	);
	assert(
		typeof footerPrimary.text === "string" &&
			footerPrimary.text.trim().length > 0,
		`${prefix} app_zoom footerPrimary: must have non-empty visible copy`,
	);
	assert.equal(
		footerPrimary.reading?.isPrimary,
		true,
		`${prefix} app_zoom footerPrimary: focused reading must have isPrimary === true`,
	);
	assert.equal(
		footerPrimary.reading?.inBar,
		true,
		`${prefix} app_zoom footerPrimary: focused reading must have inBar === true`,
	);
	assert.equal(
		footerPrimary.reading?.inAskSurface,
		true,
		`${prefix} app_zoom footerPrimary: focused reading must have inAskSurface === true`,
	);
	assert.equal(
		footerPrimary.reading?.role,
		"button",
		`${prefix} app_zoom footerPrimary: focused reading must expose role "button" (got ${JSON.stringify(footerPrimary.reading?.role)})`,
	);
	assert(
		typeof footerPrimary.reading?.accessibleName === "string" &&
			footerPrimary.reading.accessibleName.trim().length > 0,
		`${prefix} app_zoom footerPrimary: focused reading must expose non-empty accessibleName`,
	);
	assertUnclippedHitOwnedControl(
		`${prefix} app_zoom footerPrimary`,
		footerPrimary.reading,
		footerPrimary.predicate,
	);
	if (capturesExpected) {
		assert(
			Boolean(footerPrimary.captured) && !footerPrimary.captured.error,
			`${prefix} app_zoom footerPrimary: expected captured frame without error (got ${JSON.stringify(footerPrimary.captured)})`,
		);
	}

	/* Mode C: Reset to Actual Size + CDP emulated 440x1024 */
	const emu = receipt.modes?.emulated_440x1024;
	assert(
		emu && typeof emu === "object",
		`${prefix}: missing modes.emulated_440x1024`,
	);
	assert.equal(
		emu.emulated,
		true,
		`${prefix} emulated_440x1024: emulated must be true`,
	);
	assert.equal(
		emu.emulationOverride?.applied,
		true,
		`${prefix} emulated_440x1024: emulationOverride.applied must be true`,
	);
	assert.equal(
		emu.emulationOverride?.matchedRequestedCssViewport,
		true,
		`${prefix} emulated_440x1024: emulationOverride.matchedRequestedCssViewport must be true`,
	);
	assertModeHeaderViewportProof(`${prefix} emulated_440x1024`, emu, {
		requireMinimizeCapture: false,
	});
}

/**
 * Modern #2282+ long-ask scroll drive on `[data-lo-ask-bar-body]` (28vh
 * `overflow-y-auto overscroll-contain` body with compact `AskQuestionField` and
 * external footer `[data-lo-ask-bar-primary]`).
 *
 * Runs at all four 440px viewports (`440x1024`, `440x700`, `440x1400`, `440x600`)
 * on both modern control and modern candidate legs.
 */
async function driveModernAskBarScroll(ctx) {
	const { kind, cdp, wait, frame, fixtureMode, session, stamp } = ctx;
	const waitMs =
		ctx.pause ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
	const BAR = `document.querySelector('[data-lo-ask-bar="expanded"]')`;
	const BODY = `document.querySelector('[data-lo-ask-bar="expanded"] [data-lo-ask-bar-body]')`;
	const READ = `(() => {
		/* readModernAskBarScroll */
		const bar = ${BAR};
		const body = ${BODY};
		if (!bar || !body) return { present: false };
		const box = (el) => { const r = el.getBoundingClientRect(); return { top: Math.round(r.top), bottom: Math.round(r.bottom), left: Math.round(r.left), right: Math.round(r.right), width: Math.round(r.width), height: Math.round(r.height) }; };
		const bodyBox = box(body);
		const primary = bar.querySelector("[data-lo-ask-bar-primary]");
		const primaryRead = (() => {
			if (!primary) return { present: false };
			const r = primary.getBoundingClientRect();
			const b = box(primary);
			const visLeft = Math.max(r.left, 0);
			const visRight = Math.min(r.right, window.innerWidth);
			const visWidth = visRight - visLeft;
			const inViewport = r.height > 0 && r.width > 0 && r.top >= -1 && r.bottom <= window.innerHeight + 1 && visWidth >= 16;
			const x = Math.round((visLeft + visRight) / 2);
			const y = Math.round(r.top + r.height / 2);
			const at = inViewport ? document.elementFromPoint(x, y) : null;
			return {
				present: true,
				outsideBody: !body.contains(primary),
				belowBody: b.top >= bodyBox.bottom - 1,
				inViewport,
				hitTestable: Boolean(at && (at === primary || primary.contains(at))),
				hit: at ? at.tagName.toLowerCase() + (at.closest("[data-lo-ask-bar-primary]") ? "[primary]" : "") : "nothing",
				text: (primary.textContent ?? "").trim(),
				disabled: Boolean(primary.disabled),
				box: b,
			};
		})();
		const active = document.activeElement;
		const activeRead = (() => {
			if (!active || active === document.body) return null;
			const r = active.getBoundingClientRect();
			const inBody = body.contains(active);
			const visLeft = Math.max(r.left, inBody ? Math.max(bodyBox.left, 0) : 0);
			const visRight = Math.min(r.right, inBody ? Math.min(bodyBox.right, window.innerWidth) : window.innerWidth);
			const x = Math.round((visLeft + visRight) / 2);
			const y = Math.round(r.top + r.height / 2);
			const at = visRight > visLeft && r.height > 0 ? document.elementFromPoint(x, y) : null;
			return {
				inBar: Boolean(active.closest("[data-lo-ask-surfaces]")),
				inBody,
				isOption: active.matches("button[data-ask-option], button[data-ask-option-other]"),
				isPrimary: active.matches("[data-lo-ask-bar-primary]"),
				covered: !(at === active || active.contains(at)),
				inBodyPort: inBody ? r.top >= bodyBox.top - 1 && r.bottom <= bodyBox.bottom + 1 : true,
				what: active.tagName.toLowerCase() + "|" + (active.textContent ?? "").trim().slice(0, 24),
				box: box(active),
			};
		})();
		return {
			present: true,
			bar: {
				mode: bar.getAttribute("data-lo-ask-bar"),
				surfaces: bar.hasAttribute("data-lo-ask-surfaces"),
				tabIndex: bar.getAttribute("tabindex"),
				ariaLabel: bar.getAttribute("aria-label"),
				box: box(bar),
			},
			body: {
				scrollTop: Math.round(body.scrollTop),
				max: body.scrollHeight - body.clientHeight,
				client: body.clientHeight,
				tabIndex: body.getAttribute("tabindex"),
				contain: getComputedStyle(body).overscrollBehaviorY,
				box: bodyBox,
			},
			footer: primaryRead,
			active: activeRead,
		};
	})()`;
	const read = () => cdp.evaluate(READ);
	const resetScroll = () =>
		cdp.evaluate(
			`(() => { /* resetModernAskBarScroll */ const b = ${BODY}; if (b) b.scrollTop = 0; })()`,
		);
	const scrollToOption = () =>
		cdp.evaluate(`(() => {
			/* scrollModernAskBarOption */
			const body = ${BODY};
			const opt = body?.querySelector("button[data-ask-option]");
			if (!body || !opt) return null;
			const br = body.getBoundingClientRect();
			const or = opt.getBoundingClientRect();
			const optionOffset = body.scrollTop + (or.top - br.top);
			const max = body.scrollHeight - body.clientHeight;
			const target = Math.max(80, Math.min(max, Math.round(optionOffset - body.clientHeight / 3)));
			body.scrollTop = target;
			return Math.round(body.scrollTop);
		})()`);
	const focusOn = (selector) =>
		cdp.evaluate(
			`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.focus(); return document.activeElement === el; })()`,
		);
	const pointOn = (selector) =>
		cdp.evaluate(`(() => {
			/* pointOnModernAskBar */
			const body = ${BODY};
			const el = body?.querySelector(${JSON.stringify(selector)});
			if (!el || !body) return null;
			const r = el.getBoundingClientRect();
			const b = body.getBoundingClientRect();
			const top = Math.max(r.top, b.top + 8);
			const bottom = Math.min(r.bottom, b.bottom - 8);
			const left = Math.max(r.left, b.left, 0);
			const right = Math.min(r.right, b.right, window.innerWidth);
			if (bottom - top < 8 || right - left < 8) return null;
			const x = Math.round((left + right) / 2);
			const y = Math.round((top + bottom) / 2);
			const hit = document.elementFromPoint(x, y);
			return {
				x,
				y,
				hit: hit
					? hit.tagName.toLowerCase() +
						(hit.closest("[data-ask-option]") ? "[option-row]" : "") +
						(hit.closest("[data-lo-ask-bar-primary]") ? "[primary]" : "")
					: "nothing",
			};
		})()`);
	const WHEEL_DELTA = 240;
	const WHEEL_NOTCHES = 12;
	const wheelOver = async ({ target, selector, setup, deltaY }) => {
		const setupScrollTop = await setup();
		await waitMs(200);
		const before = await read();
		const point = await pointOn(selector);
		if (point === null)
			throw Error(
				`${target}: ${selector} is not visible inside [data-lo-ask-bar-body]`,
			);
		for (let i = 0; i < WHEEL_NOTCHES; i += 1)
			await cdp.send("Input.dispatchMouseEvent", {
				type: "mouseWheel",
				x: point.x,
				y: point.y,
				deltaX: 0,
				deltaY,
			});
		await waitMs(250);
		return {
			target,
			direction: deltaY > 0 ? "down" : "up",
			setupScrollTop,
			point,
			before,
			after: await read(),
		};
	};
	const KEYS = {
		Tab: { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 },
		ArrowDown: {
			key: "ArrowDown",
			code: "ArrowDown",
			windowsVirtualKeyCode: 40,
		},
	};
	const keyPress = async (names) => {
		for (const name of names) {
			await cdp.send("Input.dispatchKeyEvent", {
				type: "rawKeyDown",
				...KEYS[name],
			});
			await cdp.send("Input.dispatchKeyEvent", {
				type: "keyUp",
				...KEYS[name],
			});
			await waitMs(120);
		}
	};
	const tabStepRead = () =>
		cdp.evaluate(`(() => {
			/* tabWalkModernAskBar */
			const el = document.activeElement;
			const bar = ${BAR};
			const body = ${BODY};
			if (!el || el === document.body || !bar || !body) return null;
			if (!el.closest("[data-lo-ask-surfaces]"))
				return {
					left: true,
					what:
						el.tagName.toLowerCase() +
						"|" +
						(el.textContent ?? "").trim().slice(0, 40),
				};
			const r = el.getBoundingClientRect();
			const b = body.getBoundingClientRect();
			const inBody = body.contains(el);
			const isPrimary = el.matches("[data-lo-ask-bar-primary]");
			const zone = inBody ? "body" : r.top >= b.bottom - 1 || isPrimary ? "footer" : "header";
			const visLeft = Math.max(r.left, inBody ? Math.max(b.left, 0) : 0);
			const visRight = Math.min(r.right, inBody ? Math.min(b.right, window.innerWidth) : window.innerWidth);
			const x = Math.round((visLeft + visRight) / 2);
			const y = Math.round(r.top + r.height / 2);
			const at = visRight > visLeft && r.height > 0 ? document.elementFromPoint(x, y) : null;
			return {
				what: el.tagName.toLowerCase() + "|" + (el.textContent ?? "").trim().slice(0, 24),
				zone,
				isOption: el.matches("button[data-ask-option], button[data-ask-option-other]"),
				isPrimary,
				covered: !(at === el || el.contains(at)),
				under: at ? at.tagName.toLowerCase() : "nothing",
				inBodyPort: inBody ? r.top >= b.top - 1 && r.bottom <= b.bottom + 1 : true,
				inViewport: r.top >= -1 && r.bottom <= window.innerHeight + 1 && visRight - visLeft >= 8,
				scrollTop: Math.round(body.scrollTop),
			};
		})()`);

	const readings = {};
	await fixtureMode("long");
	await session(0);
	await wait(
		'Boolean(document.querySelector(\'[data-lo-ask-bar="expanded"] [data-lo-ask-bar-body]\')) && Boolean(document.querySelector(\'[data-lo-ask-bar="expanded"] [data-lo-ask-question="decision-1"]\')) && Boolean(document.querySelector(\'[data-lo-ask-bar="expanded"] button[data-ask-option]\'))',
	);
	let viewportDiagnostic = null;
	if (ctx.requireViewportDiagnostic || ctx.app || ctx.attachNode) {
		viewportDiagnostic = await runModernAskScrollViewportDiagnostic(ctx, {
			waitMs,
			resetScroll,
			focusOn,
			keyPress,
		});
		assertModernAskScrollViewportProof(viewportDiagnostic, kind);
	}
	const dpr = await cdp.evaluate("window.devicePixelRatio");
	for (const [width, height] of [
		[440, 1024],
		[440, 700],
		[440, 1400],
		[440, 600],
	]) {
		const size = `${width}x${height}`;
		await cdp
			.send("Emulation.setDeviceMetricsOverride", {
				width,
				height,
				deviceScaleFactor: dpr,
				mobile: false,
			})
			.catch(() => null);
		await waitMs(400);
		await wait(
			'Boolean(document.querySelector(\'[data-lo-ask-bar="expanded"] [data-lo-ask-question="decision-1"]\'))',
		);
		await cdp.evaluate(
			"(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); })()",
		);
		await resetScroll();
		await waitMs(250);
		await frame(`long-ask-${size}`);
		if (viewportDiagnostic && size === "440x1024") {
			stamp("viewportDiagnostic", viewportDiagnostic);
		}
		const open = await read();
		if (!open.present)
			throw Error(
				`${size}: modern Ask Bar or [data-lo-ask-bar-body] is absent`,
			);
		if (!(open.body.max > 0))
			throw Error(
				`${size}: [data-lo-ask-bar-body] does not overflow (max ${open.body.max}, client ${open.body.client}), so this case would prove nothing`,
			);

		/* Real CDP wheels in opposite directions with distinct setup offsets (setup write is never evidence). */
		const wheelQuestion = await wheelOver({
			target: "question text",
			selector: '[data-lo-ask-question="decision-1"] > div',
			setup: async () => {
				await resetScroll();
				return 0;
			},
			deltaY: WHEEL_DELTA,
		});
		const wheelOption = await wheelOver({
			target: "option row",
			selector: "button[data-ask-option]",
			setup: scrollToOption,
			deltaY: -WHEEL_DELTA,
		});

		/* Footer CTA outside body at both top and max scroll. */
		await resetScroll();
		await waitMs(200);
		const footerTop = await read();
		await cdp.evaluate(
			`(() => { /* scrollModernAskBarMax */ const b = ${BODY}; b.scrollTop = b.scrollHeight - b.clientHeight; })()`,
		);
		await waitMs(250);
		const footerMax = await read();
		if (kind === "candidate" && size === "440x1024")
			await frame("long-ask-max-scroll-440x1024");

		/* Keyboard ArrowDown traversal from Ask Bar chrome into body choices. */
		await resetScroll();
		await waitMs(150);
		const arrowStartFocus = await focusOn(
			'[data-lo-ask-bar="expanded"] [data-lo-ask-bar-minimize]',
		);
		await keyPress(["ArrowDown", "ArrowDown", "ArrowDown", "ArrowDown"]);
		await waitMs(150);
		const afterArrowDown = await read();

		/* Scoped Tab walk across header chrome, body choices, and footer CTA. */
		await resetScroll();
		await waitMs(150);
		const chromeFocus = await focusOn(
			'[data-lo-ask-bar="expanded"] [data-lo-ask-bar-next]',
		);
		const tabPath = [];
		let tabLeft = null;
		for (let i = 0; i < 40; i += 1) {
			await keyPress(["Tab"]);
			if (i === 0 && kind === "candidate" && size === "440x1024")
				await frame("long-ask-focused-440x1024");
			const step = await tabStepRead();
			if (step === null) break;
			if (step.left) {
				tabLeft = step;
				break;
			}
			tabPath.push(step);
		}
		readings[size] = {
			open,
			wheels: [wheelQuestion, wheelOption],
			footerTop,
			footerMax,
			arrowStartFocus,
			afterArrowDown,
			chromeFocus,
			tab: { path: tabPath, left: tabLeft },
		};
	}
	await cdp.send("Emulation.clearDeviceMetricsOverride").catch(() => null);
	const summary = Object.fromEntries(
		Object.entries(readings).map(([size, entry]) => [
			size,
			{
				surface: "ask-bar",
				bar: entry.open.bar,
				body: entry.open.body,
				wheels: entry.wheels.map((wheel) => ({
					target: wheel.target,
					direction: wheel.direction,
					setupScrollTop: wheel.setupScrollTop,
					hit: wheel.point.hit,
					body: [wheel.before.body.scrollTop, wheel.after.body.scrollTop],
				})),
				footer: {
					top: entry.footerTop.footer,
					max: entry.footerMax.footer,
				},
				arrowNav: {
					startFocus: entry.arrowStartFocus,
					scrollTop: entry.afterArrowDown.body.scrollTop,
					active: entry.afterArrowDown.active,
				},
				tabWalk: {
					chromeFocus: entry.chromeFocus,
					steps: entry.tab.path.length,
					headerSteps: entry.tab.path.filter((step) => step.zone === "header")
						.length,
					bodySteps: entry.tab.path.filter((step) => step.zone === "body")
						.length,
					optionSteps: entry.tab.path.filter((step) => step.isOption).length,
					footerReached: entry.tab.path.some((step) => step.isPrimary),
					covered: entry.tab.path.filter((step) => step.covered).length,
					bodyOutsidePort: entry.tab.path.filter(
						(step) => step.zone === "body" && !step.inBodyPort,
					).length,
					chromeOutsideViewport: entry.tab.path.filter(
						(step) => step.zone !== "body" && !step.inViewport,
					).length,
					maxScroll: entry.tab.path.reduce(
						(max, step) => Math.max(max, step.scrollTop ?? 0),
						0,
					),
					sample: entry.tab.path.slice(0, 4),
					tail: entry.tab.path.slice(-4),
					leftAfter: entry.tab.left,
				},
			},
		]),
	);
	stamp("longAskScroll", summary);

	for (const [size, entry] of Object.entries(summary)) {
		assert.equal(
			entry.bar.mode,
			"expanded",
			`${size}: Ask Bar must stay expanded throughout long-ask measurement`,
		);
		assert.equal(
			entry.bar.surfaces,
			true,
			`${size}: expanded Ask Bar must carry [data-lo-ask-surfaces]`,
		);
		assert.equal(
			entry.bar.tabIndex,
			"-1",
			`${size}: Ask Bar section must keep tabIndex="-1"`,
		);
		assert(
			typeof entry.bar.ariaLabel === "string" && entry.bar.ariaLabel.length > 0,
			`${size}: Ask Bar section must carry a non-empty aria-label`,
		);
		assert.equal(
			entry.body.tabIndex,
			null,
			`${size}: [data-lo-ask-bar-body] is not a Tab stop (no tabindex attribute)`,
		);
		assert.equal(
			entry.body.contain,
			"contain",
			`${size}: [data-lo-ask-bar-body] must own overscroll-behavior-y: contain`,
		);
		const [qWheel, oWheel] = entry.wheels;
		assert(
			qWheel.body[1] > qWheel.body[0],
			`${size}: a downward wheel over the question text must scroll [data-lo-ask-bar-body] (was ${qWheel.body[0]}, now ${qWheel.body[1]}; hit ${qWheel.hit})`,
		);
		assert(
			oWheel.hit.includes("[option-row]"),
			`${size}: option-row wheel target must hit-test to a visible [data-ask-option] (got ${oWheel.hit})`,
		);
		assert(
			oWheel.body[0] > 0 && oWheel.body[1] < oWheel.body[0],
			`${size}: an upward wheel over the option row must scroll [data-lo-ask-bar-body] back up from its settled setup offset (was ${oWheel.body[0]}, now ${oWheel.body[1]}; hit ${oWheel.hit})`,
		);
		assertModernAskBarFooter(size, "top", entry.footer.top);
		assertModernAskBarFooter(size, "max", entry.footer.max);
		assert.equal(
			entry.arrowNav.startFocus,
			true,
			`${size}: failed to focus [data-lo-ask-bar-minimize] before ArrowDown traversal`,
		);
		assert.equal(
			entry.arrowNav.active?.isOption,
			true,
			`${size}: ArrowDown inside Ask Bar must focus a body option row (got ${JSON.stringify(entry.arrowNav.active)})`,
		);
		assert(
			entry.arrowNav.scrollTop > 0,
			`${size}: ArrowDown traversal into body options must scroll [data-lo-ask-bar-body]`,
		);
		assert.equal(
			entry.arrowNav.active?.covered,
			false,
			`${size}: ArrowDown-focused option must not be covered`,
		);
		assert.equal(
			entry.arrowNav.active?.inBodyPort,
			true,
			`${size}: ArrowDown-focused option must be wholly inside [data-lo-ask-bar-body]`,
		);
		assert.equal(
			entry.tabWalk.chromeFocus,
			true,
			`${size}: failed to focus Ask Bar header chrome ([data-lo-ask-bar-next]) before Tab walk`,
		);
		assert(
			entry.tabWalk.headerSteps >= 1,
			`${size}: Tab walk must traverse Ask Bar header chrome controls`,
		);
		assert(
			entry.tabWalk.optionSteps >= 12,
			`${size}: Tab walk must reach the body option controls (reached ${entry.tabWalk.optionSteps})`,
		);
		assert.equal(
			entry.tabWalk.footerReached,
			true,
			`${size}: Tab walk must reach the footer primary action [data-lo-ask-bar-primary]`,
		);
		assert(
			entry.tabWalk.maxScroll > 0,
			`${size}: Tab walk never scrolled [data-lo-ask-bar-body], so it never carried focus past the fold`,
		);
		assert.equal(
			entry.tabWalk.covered,
			0,
			`${size}: ${entry.tabWalk.covered} focused control(s) in the Tab walk were covered`,
		);
		assert.equal(
			entry.tabWalk.bodyOutsidePort,
			0,
			`${size}: ${entry.tabWalk.bodyOutsidePort} body control(s) in the Tab walk fell outside [data-lo-ask-bar-body]`,
		);
		assert.equal(
			entry.tabWalk.chromeOutsideViewport,
			0,
			`${size}: ${entry.tabWalk.chromeOutsideViewport} chrome/footer control(s) in the Tab walk fell outside the viewport`,
		);
	}
}

/* ------------------------------------------------------------------ *
 * THE CASE TABLE
 * ------------------------------------------------------------------ */
/**
 * Every assembled-app frame case this producer can run, keyed by the name
 * `--case` takes.
 *
 * WHY A TABLE RATHER THAN ANOTHER SCENE SCRIPT. The UI programme's design and UX
 * rounds are gated on frames of the REAL assembled app, and the asks scenario
 * proved the shape of that evidence: a candidate leg plus a control leg built
 * from a real historical revision, real pointer presses, state read back through
 * the dev driver, and PNGs a reviewer can look at. What differs from one UI head
 * to the next is only WHICH steps are driven, WHICH states must hold and WHICH
 * frames are worth capturing, so those are what a case declares and the runner
 * (launch, attach, control derivation, reaping, manifest) is shared rather than
 * copied per head.
 *
 * `purpose` is prose for the reviewer, not executed. `frames` IS a contract: the
 * runner asserts every promised label was captured, so a case that stops halfway
 * fails rather than publishing an artifact thinner than it claims. A case that
 * cannot run refuses loudly - `--case`/`--leg` outside this table, or missing
 * environment names, exit 1 before any artifact root exists or any Electron
 * binary is resolved.
 */
export const CASES = {
	"model-uncertainty": modelUncertaintyCase,
	asks: {
		purpose:
			"The asks rail's open/close policy, driven through every door the user has (rail item, drawer X, Escape, header menu, composer chip) with the browser pane underneath it. The first case, and the one the 1107 rounds were reviewed against.",
		route: "/chat",
		/*
		 * PER LEG, NOT ONE LIST, because the legs are not the same drive: the
		 * candidate runs the closers the change is about (the drawer's X, Escape,
		 * the header menu, the composer chip, the emptied queue, the connection
		 * error) while the control - a real historical revision that predates them -
		 * stops after the shared steps. One list would promise the control leg frames
		 * it cannot take, which is a red run for a correct case.
		 */
		frames: {
			control: [
				"session-loading",
				"before-browser",
				"populated-asks",
				"rail-close",
				"session-a-b-a",
			],
			candidate: [
				"session-loading",
				"before-browser",
				"populated-asks",
				"rail-close",
				"session-a-b-a",
				"header-menu",
				"x-close",
				"escape-give-back",
				"menu-close",
				"chip-close",
				"empty-session-queue",
				"connection-error",
			],
		},
		coverage:
			"real assembled app renderer/handlers/store; not native WCV compositor pixels or macOS z-order",
		/*
		 * THE LEGACY OUTPUT LAYOUT IS KEPT FOR THIS CASE ON PURPOSE: its frames sit
		 * at `<output>/control` and `<output>/candidate`, which is where the QA howto
		 * for the asks work points and where the review threads' artifact paths
		 * resolve. Moving every case to one `<case>/<leg>` scheme is mechanical and
		 * has its own blast radius (artifacts, docs, recorded howtos), so this slice
		 * deliberately does not do it.
		 */
		surfaceFrames: {
			drawer: {
				control: [
					"session-loading",
					"before-browser",
					"populated-asks",
					"rail-close",
					"session-a-b-a",
				],
				candidate: [
					"session-loading",
					"before-browser",
					"populated-asks",
					"rail-close",
					"session-a-b-a",
					"header-menu",
					"x-close",
					"escape-give-back",
					"menu-close",
					"chip-close",
					"empty-session-queue",
					"connection-error",
				],
			},
			"ask-bar": {
				control: [
					"session-loading",
					"before-browser",
					"populated-asks",
					"ask-bar-minimized",
					"ask-bar-other-expanded",
					"session-a-b-a",
					"escape-to-composer",
					"header-menu",
					"empty-session-queue",
					"connection-error",
				],
				candidate: [
					"session-loading",
					"before-browser",
					"populated-asks",
					"ask-bar-minimized",
					"ask-bar-other-expanded",
					"session-a-b-a",
					"escape-to-composer",
					"header-menu",
					"empty-session-queue",
					"connection-error",
				],
			},
		},
		modernDrive: driveModernAskBarAsks,
		legacyOutputLayout: true,
		drive: async (ctx) => {
			if (legHasAskBarFromEnv(ctx.kind, ctx.env)) {
				await driveModernAskBarAsks(ctx);
				return;
			}
			const {
				kind,
				cdp,
				wait,
				press,
				pressEscape,
				waitFor,
				facts,
				frame,
				stamp,
				fixtureMode,
				session,
			} = ctx;
			/*
			 * OPEN THE BROWSER DOOR, AND WAIT FOR THE PANE RATHER THAN SAMPLING IT ONCE.
			 *
			 * The press is a real pointer press on the real rail item, and the store's
			 * `browser` arm sets `isBrowserPaneOpen` in one step with no gate
			 * (`panel-rail-actions.ts`), so the flag does follow the press - what is NOT
			 * synchronous is React's commit of it. Reading `facts()` once, immediately after
			 * the pointer events, samples the store at whatever moment the round trip lands
			 * on, and under load that moment can still be the pre-commit one: measured on run
			 * 38929174267, candidate leg, `Expected values to be strictly equal: false !== true`
			 * at the assertion below, with the pane not yet committed.
			 *
			 * WHY A BOUNDED POLL AND NOT A LONGER PAUSE. What is being waited FOR is a state
			 * change, so the same expression that reads it is the one that has to retry - the
			 * shape this file already uses for every other readiness wait (`wait`, and the
			 * two port/bridge polls above). The timeout keeps the failure mode honest: a door
			 * that never opens still fails, and the message carries the whole state plus what
			 * the press reported, so a genuine regression cannot be mistaken for slowness.
			 *
			 * THE PRESS'S OWN ANSWER IS KEPT. `press` returns nothing today, so the state is
			 * read back instead; if the item were absent or refused the flag would never
			 * settle and the refusal below names it with the state in hand.
			 */
			async function browser() {
				if ((await facts()).dom.ask) await pressEscape();
				if (!(await facts()).state.browserPaneOpen)
					await press('[data-panel-rail-item="browser"]');
				const opened = await waitFor(
					async () => (await facts()).state.browserPaneOpen === true,
					15_000,
				);
				assert.equal(
					opened.state.browserPaneOpen,
					true,
					`the browser door did not open its pane within 15s: browserPaneOpen=${opened.state.browserPaneOpen} state=${JSON.stringify(opened.state)}`,
				);
			}
			async function asks() {
				await press('[data-panel-rail-item="ask"]');
				await wait('!!document.querySelector("[data-ask-drawer]")');
			}
			async function closed(label, expected) {
				await wait('!document.querySelector("[data-ask-drawer]")');
				const x = await frame(label);
				/*
				 * NO POLICY IS OWED ON A CONTROL LEG (`railCloseAssertion`): the drawer being
				 * shut and the focus still connected are asserted either way, and the pane's
				 * state is left to the frame's `railClosePolicy` reading.
				 */
				if (expected !== undefined)
					assert.equal(
						x.state.browserPaneOpen,
						expected,
						`${kind} ${label} wrong restore policy`,
					);
				assert.equal(x.dom.focusedConnected, true);
				return x;
			}
			/*
			 * The conversation is opened by PRESSING THE ROW, not by a disclosure press
			 * first. `[data-tour-tag="chat-all-chats"]` was pressed here unguarded and
			 * that selector has NO home in `src/` at either this head or the pinned
			 * control one (the shared driver's own comment at its `--backend` scene says
			 * so, and `git grep` over `src` in both trees finds nothing), so the press
			 * waited fifteen seconds for an element the app never draws and the whole
			 * case died with `Unsettled real UI: Boolean(document.querySelector(
			 * "[data-tour-tag=\"chat-all-chats\"]"))` - measured on run 38846903646.
			 *
			 * `session()` below is the shape the driver's own scenes use instead: wait
			 * for the seeded row, mark it, press that. The rail this scene is about is
			 * on every route and needs no conversation at all.
			 */
			await session(0);
			await frame("session-loading");
			await fixtureMode("populated");
			await wait(
				'Boolean(document.querySelector("[data-panel-rail-item=ask]"))',
			);
			if ((await facts()).dom.ask) await pressEscape();
			await browser();
			await frame("before-browser");
			await asks();
			await frame("populated-asks");
			await press('[data-panel-rail-item="ask"]');
			/*
			 * THE CLOSE, WITH THE LEG'S OWN OBLIGATION: the candidate must empty the slot;
			 * the control is READ, not asserted, because a control that already carries the
			 * fix is a correct outcome. Its reading goes on the frame below, so the pair
			 * still records which policy each revision has.
			 */
			const railClose = await closed("rail-close", railCloseAssertion(kind));
			stamp(
				"railClosePolicy",
				railCloseReading(kind, railClose.state.browserPaneOpen),
			);
			await session(1);
			await session(0);
			/*
			 * A->B->A, AGAINST THIS RUN'S OWN CLOSE RATHER THAN A LITERAL (round 1, stream
			 * A). The pane's state after the sessions switch must equal what the close left:
			 * a revision that empties the slot must NOT bring the pane back when the
			 * conversation is re-entered (that is the memory the fix retracts), and a
			 * pre-fix revision that restored it must restore it again. Comparing against
			 * the observation keeps that a real gate on BOTH legs - a candidate whose close
			 * empties the slot but whose memory still restores it fails here - without
			 * hard-coding one revision's policy.
			 */
			assert.equal(
				(await facts()).state.browserPaneOpen,
				railClose.state.browserPaneOpen,
				`${kind}: the pane after A->B->A must equal what the rail's close left (${railClose.state.browserPaneOpen})`,
			);
			await frame("session-a-b-a");
			if (kind === "candidate") {
				await browser();
				await asks();
				await press('[data-tour-tag="close-asks-button"]');
				await closed("x-close", false);
				await browser();
				await asks();
				await pressEscape();
				await closed("escape-give-back", true);
				await asks();
				await cdp.evaluate(
					`(()=>{const h=document.querySelector('[data-tour-tag="chat-header"]');const e=[...h.querySelectorAll('button')].find(e=>e.getAttribute('aria-haspopup')==='menu');if(!e)throw Error('real header menu unavailable');e.setAttribute('data-ci-menu','')})()`,
				);
				await press("[data-ci-menu]");
				await cdp.evaluate(
					`(()=>{const e=[...document.querySelectorAll('[role="menuitem"]')].find(e=>e.textContent.trim()==='Close asks');if(!e)throw Error('real Close asks menu item absent');e.setAttribute('data-ci-close-asks','')})()`,
				);
				await frame("header-menu");
				await press("[data-ci-close-asks]");
				await closed("menu-close", false);
				await browser();
				await asks();
				await press('[data-status-asks][aria-expanded="true"]');
				await closed("chip-close", false);
				await session(1);
				await frame("empty-session-queue");
				await session(0);
				await fixtureMode("error");
				await wait(
					"/reconnect|connection|retry|unavailable|could not/i.test(document.body.innerText)",
				);
				await frame("connection-error");
			}
		},
	},
	/*
	 * THE LONG-ASK SCROLL CASE: the wheel, the page keys and Tab, on a four-decision
	 * ask whose every scroller overflows.
	 *
	 * WHAT IT IS FOR. A card taller than the drawer's scrollport did not scroll from a
	 * wheel over its own text: the question body and the option list carried
	 * `overscroll-behavior: contain`, and Chromium 156 stops the chain at such a box
	 * even when it has nothing left to scroll - so the drawer's LIST, the only thing
	 * that owns the scroll, never moved, and `Send answer` sat below the fold with
	 * nothing pinned to reach it from.
	 *
	 * THE LEGS ARE THE EVIDENCE PAIR, which is why the assertions are per-leg: the
	 * control leg IS this repository's derived pre-fix build, so asserting THERE that
	 * the list does not move and that `Send answer` is outside the port is the negative
	 * control running in CI forever; the candidate leg asserts the remedy. One fixture,
	 * one case, two revisions - no hand-run comparison that can go stale.
	 */
	"asks-scroll": {
		purpose:
			"A four-decision ask whose bodies and option lists all overflow: a wheel over the question text, an option row and the option list, and PageDown/Home/End/Space, have to move the drawer's LIST; each card's action row has to stay inside that list's port at the top of the scroll and at its maximum; and a Tab walk through the card must never leave a focused control covered by that pinned row. Wheel and key events go through Chromium's own input pipeline (CDP), never scrollIntoView.",
		route: "/chat",
		frames: {
			control: [
				"long-ask-440x1024",
				"long-ask-440x700",
				"long-ask-440x1400",
				"long-ask-440x600",
			],
			candidate: [
				"long-ask-440x1024",
				"long-ask-440x700",
				"long-ask-440x1400",
				"long-ask-440x600",
				/* The D4 frame: at the maximum, where the band's bottom edge is readable. */
				"long-ask-max-scroll-440x1024",
				/* The m3 frame: the region's ring, focused by the keyboard, inside its port. */
				"long-ask-focused-440x1024",
			],
		},
		coverage:
			"real assembled app renderer/handlers/store; wheel and key events through Chromium's input pipeline, not scrollIntoView",
		modernDrive: driveModernAskBarScroll,
		drive: async (ctx) => {
			if (legHasAskBarFromEnv(ctx.kind, ctx.env)) {
				await driveModernAskBarScroll(ctx);
				return;
			}
			const {
				kind,
				cdp,
				wait,
				press,
				pressEscape,
				facts,
				frame,
				fixtureMode,
				session,
				stamp,
			} = ctx;
			/*
			 * THE LIST, FOUND THE SAME WAY ON BOTH LEGS. The candidate marks the drawer's
			 * scroller (`data-lo-ask-list`, the contract the pinned row publishes its height
			 * to), and the control build predates the mark - so the control leg reads the same
			 * element by what it IS: inside the drawer, the first `overflow-y: auto` box whose
			 * content actually overflows. That is the list and not a card's body, because the
			 * list precedes every card in DOM order.
			 */
			const LIST = `(document.querySelector("[data-lo-ask-list]") ?? [...document.querySelectorAll("[data-ask-drawer] div")].find((el) => /^(auto|scroll)$/.test(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight))`;
			const READ = `(() => {
				const list = ${LIST};
				if (!list) return { present: false };
				const box = (el) => { const r = el.getBoundingClientRect(); return { top: Math.round(r.top), bottom: Math.round(r.bottom), left: Math.round(r.left), right: Math.round(r.right), height: Math.round(r.height) }; };
				const listBox = box(list);
				const body = document.querySelector("[data-lo-ask-scroll]");
				const opts = document.querySelector("[data-lo-ask-options-scroll]");
				const send = [...document.querySelectorAll("[data-lo-ask-row] button")].find((b) => /^(Send answer|Update answer)$/.test((b.textContent ?? "").trim())) ?? null;
				const active = document.activeElement;
				const labelled = list.getAttribute("aria-labelledby");
				return {
					present: true,
					list: {
						scrollTop: Math.round(list.scrollTop),
						max: list.scrollHeight - list.clientHeight,
						client: list.clientHeight,
						box: listBox,
						tabIndex: list.getAttribute("tabindex"),
						role: list.getAttribute("role"),
						ariaLabel: list.getAttribute("aria-label"),
						/* The EFFECTIVE name: aria-label on the candidate, aria-labelledby before it. */
						name:
							list.getAttribute("aria-label") ??
							(labelled
								? (document.getElementById(labelled)?.textContent ?? "").trim()
								: null),
						/*
						 * THE VISIBLE SCOPE LINE: innerText rather than textContent is what makes it
						 * visible. The bar draws two registers of the same sentence (the whole phrase
						 * at 520px and up, the clause alone below it), so the text content holds both
						 * and only the rendered one is what a reader sees.
						 */
						scope:
							(document.querySelector("[data-ask-scope]")?.innerText ?? "").trim() ||
							null,
						padding: getComputedStyle(list).scrollPaddingBottom,
						actionsVar: list.style.getPropertyValue("--lo-ask-actions-h"),
					},
					body: body ? { scrollTop: Math.round(body.scrollTop), max: body.scrollHeight - body.clientHeight, contain: getComputedStyle(body).overscrollBehaviorY } : null,
					options: opts ? { scrollTop: Math.round(opts.scrollTop), max: opts.scrollHeight - opts.clientHeight, contain: getComputedStyle(opts).overscrollBehaviorY } : null,
					pinned: document.querySelector("[data-lo-ask-actions]") ? box(document.querySelector("[data-lo-ask-actions]")) : null,
					send: send ? (() => { const b = box(send); return { box: b, disabled: send.disabled, inPort: b.top >= listBox.top - 1 && b.bottom <= listBox.bottom + 1 }; })() : null,
					active: active === null ? null : {
						isList: active === list,
						isBody: active === body,
						inDrawer: !!active.closest("[data-lo-ask-surfaces]"),
						what: active.tagName.toLowerCase() + "|" + (active.textContent ?? "").trim().slice(0, 24),
						box: active.getBoundingClientRect ? box(active) : null,
					},
				};
			})()`;
			const read = () => cdp.evaluate(READ);
			const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
			const resetScroll = () =>
				cdp.evaluate(
					`(() => { const l = ${LIST}; if (l) l.scrollTop = 0; const b = document.querySelector("[data-lo-ask-scroll]"); if (b) b.scrollTop = 0; const o = document.querySelector("[data-lo-ask-options-scroll]"); if (o) o.scrollTop = 0; })()`,
				);
			const focusOn = (selector) =>
				cdp.evaluate(
					`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.focus(); return document.activeElement === el; })()`,
				);
			/* The list is an EXPRESSION, not a selector (see `LIST`), so it focuses itself. */
			const focusList = () =>
				cdp.evaluate(
					`(() => { const el = ${LIST}; if (!el) return false; el.focus(); return document.activeElement === el; })()`,
				);
			/*
			 * A POINT INSIDE THE TARGET'S VISIBLE PART OF THE PORT. `getBoundingClientRect`
			 * of a target that runs past the port is clipped to the port, so the wheel lands
			 * on a part of the target a reader can actually see - and the hit test is
			 * recorded, because a wheel aimed at "the question text" that really landed on
			 * the pinned bar would be measuring the wrong door.
			 */
			const pointOn = (selector) =>
				cdp.evaluate(`(() => {
					const el = document.querySelector(${JSON.stringify(selector)});
					const list = ${LIST};
					if (!el || !list) return null;
					const r = el.getBoundingClientRect();
					const l = list.getBoundingClientRect();
					const top = Math.max(r.top, l.top + 10);
					const bottom = Math.min(r.bottom, l.bottom - 10);
					if (bottom - top < 8) return null;
					const x = Math.round(Math.max(r.left, l.left) + Math.min(r.width, l.width) / 2);
					const y = Math.round((top + bottom) / 2);
					const hit = document.elementFromPoint(x, y);
					return { x, y, hit: hit ? hit.tagName.toLowerCase() + (hit.closest("[data-ask-option]") ? "[option-row]" : "") + (hit.closest("[data-lo-ask-actions]") ? "[pinned]" : "") : "nothing" };
				})()`);
			const WHEEL_DELTA = 240;
			const WHEEL_NOTCHES = 12;
			const wheelOver = async (target, selector) => {
				await resetScroll();
				await pause(150);
				const before = await read();
				const point = await pointOn(selector);
				if (point === null)
					throw Error(
						`${target}: ${selector} is not visible inside the drawer's port`,
					);
				for (let i = 0; i < WHEEL_NOTCHES; i += 1)
					await cdp.send("Input.dispatchMouseEvent", {
						type: "mouseWheel",
						x: point.x,
						y: point.y,
						deltaX: 0,
						deltaY: WHEEL_DELTA,
					});
				await pause(250);
				return { target, point, before, after: await read() };
			};
			const KEYS = {
				PageDown: {
					key: "PageDown",
					code: "PageDown",
					windowsVirtualKeyCode: 34,
				},
				End: { key: "End", code: "End", windowsVirtualKeyCode: 35 },
				Home: { key: "Home", code: "Home", windowsVirtualKeyCode: 36 },
				Tab: { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 },
				Space: { key: " ", code: "Space", windowsVirtualKeyCode: 32 },
				/*
				 * SHIFT+SPACE IS THE UPSIDE-DOWN SPACE (agent review round 1, m2). `modifiers: 8`
				 * is Shift in the DevTools protocol's bitmask, so the key arrives with
				 * `shiftKey` true and the region has to page BACK rather than forward.
				 */
				ShiftSpace: {
					key: " ",
					code: "Space",
					windowsVirtualKeyCode: 32,
					modifiers: 8,
				},
			};
			/*
			 * A KEY'S READING, POLLED UNTIL IT SETTLES. Chromium animates keyboard scrolling
			 * on macOS even without `scroll-behavior: smooth` in the CSS, so a reading taken
			 * 180 ms after `Home` caught the tail of a 2220 px jump at 6 px (measured). The
			 * assertions are about where the key lands, not how fast the animation is, so
			 * each one polls its own destination and reports the settled numbers.
			 */
			const settle = async (predicate, timeoutMs = 2500) => {
				const deadline = Date.now() + timeoutMs;
				let state = await read();
				while (!predicate(state)) {
					/*
					 * THE BOUND IS REPORTED, NOT HIDDEN (review round 2, finding 3): returning the
					 * last reading silently made a key that never arrived indistinguishable from
					 * one that settled, so the failing assertion blamed the product without saying
					 * the measurement itself had given up.
					 */
					if (Date.now() > deadline) return { ...state, settled: false };
					await pause(120);
					state = await read();
				}
				return { ...state, settled: true };
			};
			/*
			 * THE NEXT KEY IS PRESSED ON A STILL SCROLLER. Chromium animates keyboard scrolling
			 * (measured), and a key delivered while that animation is in flight is DROPPED rather
			 * than queued: `End` after a PageDown landed short of the maximum on 1 of 24 measured
			 * runs at 440x700, on the base build too, and re-pressing on a still scroller landed it
			 * every time. Waiting for the list's reading (and the card's own scrollers') to hold
			 * still across two polls bounds that race; it cannot mask a real shortfall, because a
			 * key that lands short once everything is still fails exactly as before.
			 */
			const QUIET_POLLS = 2;
			const QUIET_WINDOW_MS = 700;
			const awaitQuiet = async (timeoutMs = QUIET_WINDOW_MS) => {
				const deadline = Date.now() + timeoutMs;
				let last = await read();
				let steady = 0;
				while (Date.now() < deadline) {
					await pause(120);
					const next = await read();
					if (!next.list) return { ...next, quiet: false };
					/*
					 * A PREVIOUS READ WITH NO LIST CANNOT PROVE STILLNESS (agent review round 3, m5):
					 * the first read can land before the card's own scroller mounts, and indexing
					 * `last.list` there threw a TypeError out of a wait that exists to measure
					 * stillness. An absent baseline counts as movement, so the next pair is what
					 * gets to hold still.
					 */
					const moved =
						!last.list ||
						next.list.scrollTop !== last.list.scrollTop ||
						(next.body?.scrollTop ?? 0) !== (last.body?.scrollTop ?? 0) ||
						(next.options?.scrollTop ?? 0) !== (last.options?.scrollTop ?? 0);
					last = next;
					steady = moved ? 0 : steady + 1;
					if (steady >= QUIET_POLLS) return { ...last, quiet: true };
				}
				return { ...last, quiet: false };
			};
			const pressAndSettle = async (names, predicate) => {
				await keyPress(names);
				/*
				 * THE STILLNESS IS CARRIED OUT OF `awaitQuiet` (agent review round 3, m4): it was
				 * awaited for its side effect only, so a scroller that never went still before the
				 * key was pressed reported a plain "not settled" and hid the fact that the
				 * measurement itself was still moving.
				 */
				const still = await awaitQuiet();
				const state = await settle(predicate);
				return { ...state, quiet: still.quiet === true };
			};
			const keyPress = async (names) => {
				for (const [index, name] of names.entries()) {
					await cdp.send("Input.dispatchKeyEvent", {
						type: "rawKeyDown",
						...KEYS[name],
					});
					await cdp.send("Input.dispatchKeyEvent", {
						type: "keyUp",
						...KEYS[name],
					});
					await pause(180);
					/* BETWEEN SEVERAL PRESSES OF ONE GESTURE, EACH ONE HAS TO LAND. */
					if (index < names.length - 1) await awaitQuiet();
				}
			};
			/*
			 * THE WALK'S OWN READING: what the browser scrolled to (the focus scroll
			 * honours `scroll-padding-bottom`), whether the focused control is still covered by
			 * the pinned row (a hit test at its centre - the claim, not the geometry that
			 * could agree with a covered control), and whether it ended up wholly inside the
			 * port.
			 */
			const tabWalk = async (limit) => {
				const path = [];
				let left = null;
				for (let i = 0; i < limit; i += 1) {
					await keyPress(["Tab"]);
					const step = await cdp.evaluate(`(() => {
						const el = document.activeElement;
						const list = ${LIST};
						if (!el || el === document.body || !list) return null;
						if (!el.closest("[data-lo-ask-surfaces]"))
							return {
								left: true,
								what:
									el.tagName.toLowerCase() +
									"|" +
									(el.textContent ?? "").trim().slice(0, 40),
							};
						const r = el.getBoundingClientRect();
						const l = list.getBoundingClientRect();
						const x = Math.round(r.left + Math.min(r.width / 2, 16));
						const y = Math.round(r.top + r.height / 2);
						const at = document.elementFromPoint(x, y);
						return {
							what: el.tagName.toLowerCase() + "|" + (el.textContent ?? "").trim().slice(0, 24),
							covered: !(at === el || el.contains(at)),
							under: at ? at.tagName.toLowerCase() + (at.closest("[data-lo-ask-actions]") ? "[pinned]" : "") : "nothing",
							inside: r.top >= l.top - 1 && r.bottom <= l.bottom + 1,
							top: Math.round(r.top),
							bottom: Math.round(r.bottom),
							portTop: Math.round(l.top),
							portBottom: Math.round(l.bottom),
							scrollTop: Math.round(list.scrollTop),
						};
					})()`);
					if (step === null) break;
					if (step.left) {
						left = step;
						break;
					}
					path.push(step);
				}
				return { path, left };
			};
			const readings = {};
			await fixtureMode("long");
			await session(0);
			await wait(
				'Boolean(document.querySelector("[data-panel-rail-item=ask]"))',
			);
			if ((await facts()).dom.ask) {
				await pressEscape();
				await wait('!document.querySelector("[data-ask-drawer]")');
			}
			const dpr = await cdp.evaluate("window.devicePixelRatio");
			/*
			 * FOUR VIEWPORTS. 440 is the width the operator's own report came from - below the
			 * family's dock breakpoint the drawer is a right-anchored sheet - and 600 is the
			 * app's WINDOW FLOOR, the shortest a sheet can ever be. 700/1024/1400 are the
			 * short, laptop and tall ends the same question has to work at. The device scale
			 * factor is the window's own, so a frame's pixels and its `viewport` reading
			 * agree.
			 */
			for (const [width, height] of [
				[440, 1024],
				[440, 700],
				[440, 1400],
				/* THE APP'S WINDOW FLOOR (800x600): a sheet can never be shorter than this. */
				[440, 600],
			]) {
				const size = `${width}x${height}`;
				await cdp
					.send("Emulation.setDeviceMetricsOverride", {
						width,
						height,
						deviceScaleFactor: dpr,
						mobile: false,
					})
					.catch(() => null);
				await pause(400);
				if (!(await facts()).dom.ask)
					await press('[data-panel-rail-item="ask"]');
				await wait('Boolean(document.querySelector("[data-lo-ask-row]"))');
				/*
				 * THE FRAME IS OF THE UNTOUCHED SCROLL POSITION: the previous size's Tab walk
				 * leaves the keyboard (and the browser's focus scroll) deep inside the card, and
				 * a frame taken there shows the middle of a question rather than the state the
				 * pair is about - the top of the list, where the actions are out of the port on
				 * one revision and pinned inside it on the other.
				 */
				await cdp.evaluate(
					"(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); })()",
				);
				await resetScroll();
				await pause(250);
				await frame(`long-ask-${size}`);
				const open = await read();
				if (!open.present) throw Error(`${size}: the drawer's list is absent`);
				if (!(open.list.max > 0))
					throw Error(
						`${size}: the drawer's list does not overflow (scrollHeight ${open.list.client} vs client ${open.list.client}), so this case would prove nothing`,
					);
				const wheels = [
					await wheelOver("question text", "[data-lo-ask-scroll]"),
					await wheelOver("option row", "[data-ask-option]"),
					await wheelOver("option list", "[data-lo-ask-options-scroll]"),
				];
				/* The action row, at both ends of the scroll. */
				await resetScroll();
				await pause(200);
				const stickyTop = await read();
				await cdp.evaluate(
					`(() => { const l = ${LIST}; l.scrollTop = l.scrollHeight - l.clientHeight; })()`,
				);
				await pause(250);
				const stickyMax = await read();
				/*
				 * THE MAX-SCROLL FRAME (design round 1, D4), captured at the one scroll
				 * position the D3 reading is about: the card's own bottom is the port's, so a
				 * band that bleeds to the card's edge is flush with the port and one that does
				 * not leaves a strip. CANDIDATE ONLY - the control draws no pinned row at all
				 * (its `Send answer` sits ~2200 px down the card), so a "before" frame here
				 * would photograph an absence.
				 */
				if (kind === "candidate" && size === "440x1024")
					await frame("long-ask-max-scroll-440x1024");
				/*
				 * THE PAGE KEYS, from the LIST first - the stop the keyboard lands on - and then
				 * from the QUESTION BODY, which is where a reader who tabbed into the card
				 * actually is.
				 */
				await resetScroll();
				await pause(150);
				const listFocus = await focusList();
				const beforeKeys = await read();
				const afterPageDown = await pressAndSettle(
					["PageDown", "PageDown"],
					(state) => state.list.scrollTop > 0,
				);
				/*
				 * END IS READ AGAINST THE MAXIMUM FROM ITS OWN READING, and on the candidate leg a
				 * short landing gets ONE re-press that is recorded in the summary
				 * (`keys.endRetried`), never hidden. Both exist because the assertion used to compare
				 * this reading with the maximum taken before any key was pressed: the list's
				 * scrollable height is not constant across a run (a reflow changes it), so that pair
				 * could disagree even when End had reached the maximum of its own reading - and a key
				 * pressed while the previous scroll was still animating could be dropped. A retry
				 * that still falls short fails the assertion below, and the control leg has no End
				 * claim to retry for: its list is not a keyboard stop at all.
				 */
				const atListEnd = (state) =>
					Math.abs(state.list.scrollTop - state.list.max) <= 1;
				const afterEndFirst = await pressAndSettle(["End"], atListEnd);
				const afterEndRetry =
					kind === "candidate" && afterEndFirst.settled === false
						? { ...(await pressAndSettle(["End"], atListEnd)), retried: true }
						: { ...afterEndFirst, retried: false };
				/*
				 * THE RETRY KEEPS THE READING IT REPLACED (agent review round 3, m2): it used to
				 * overwrite the short first read, so a failure showed only the second landing and
				 * could not say whether End was dropped once or twice. `first` is always recorded,
				 * so a non-retried run reads as first == final rather than as a missing field.
				 */
				const afterEnd = {
					...afterEndRetry,
					first: {
						scrollTop: afterEndFirst.list.scrollTop,
						max: afterEndFirst.list.max,
						settled: afterEndFirst.settled === true,
						quiet: afterEndFirst.quiet === true,
					},
				};
				const afterHome = await pressAndSettle(
					["Home"],
					(state) => state.list.scrollTop === 0,
				);
				const afterSpace = await pressAndSettle(
					["Space"],
					(state) => state.list.scrollTop > 0,
				);
				/*
				 * AND BACK UP WITH SHIFT (agent review round 1, m2): the region answered Space
				 * with a forward page whatever the modifiers were, so the platform's
				 * page-up gesture did nothing here. The reading is taken from where Space
				 * settled, not from the top, so it cannot pass on a no-op.
				 */
				const afterShiftSpace = await pressAndSettle(
					["ShiftSpace"],
					(state) => state.list.scrollTop < afterSpace.list.scrollTop,
				);
				const bodyFocus = await focusOn("[data-lo-ask-scroll]");
				await resetScroll();
				await pause(150);
				/*
				 * SIX PRESSES, not three: a page key chains to the list only once the body is
				 * ALREADY at its end when the key is pressed, so the count has to cover the
				 * body's own pages (measured: three reached its end at 440x700 and chained
				 * nothing, 878 px at 440x1024 where the body is shorter than their reach).
				 */
				const afterBodyPageDown = await pressAndSettle(
					[
						"PageDown",
						"PageDown",
						"PageDown",
						"PageDown",
						"PageDown",
						"PageDown",
					],
					(state) => state.list.scrollTop > 0,
				);
				const afterBodyEnd = await pressAndSettle(
					["End"],
					(state) =>
						Math.abs(state.list.scrollTop - state.list.max) <= 1 ||
						(state.active?.isBody === false && state.list.scrollTop > 0),
				);
				/* And the walk: Tab from the drawer's own chrome, then through the card. */
				await resetScroll();
				await pause(150);
				const chromeFocus = await focusOn(
					'[data-tour-tag="close-asks-button"]',
				);
				await keyPress(["Tab"]);
				const afterChromeTab = await read();
				/*
				 * THE FOCUSED FRAME (m3 = UX's U2), taken on the keyboard path: Tab from the
				 * drawer's chrome lands on the list, so `:focus-visible` is what put the ring
				 * on it (a programmatic `focus()` after a wheel does not always match). The
				 * ring is drawn INSET by its own width and offset now, and the claim the frame
				 * is here to make is geometric: all four of its edges paint inside the
				 * scrollport, where the outset ring lost two pixels a side to the clip.
				 * CANDIDATE ONLY: the control leg's ring IS the outset one, so its clipped
				 * corners are the defect rather than evidence of the fix.
				 */
				if (kind === "candidate" && size === "440x1024")
					await frame("long-ask-focused-440x1024");
				const tab = await tabWalk(40);
				readings[size] = {
					open,
					wheels,
					stickyTop,
					stickyMax,
					keys: {
						listFocus,
						bodyFocus,
						chromeFocus,
						beforeKeys,
						afterPageDown,
						afterEnd,
						afterHome,
						afterSpace,
						afterShiftSpace,
						afterBodyPageDown,
						afterBodyEnd,
					},
					afterChromeTab,
					tab,
				};
			}
			await cdp.send("Emulation.clearDeviceMetricsOverride").catch(() => null);
			const summary = Object.fromEntries(
				Object.entries(readings).map(([size, entry]) => [
					size,
					{
						list: {
							client: entry.open.list.client,
							max: entry.open.list.max,
							scrollTop: entry.open.list.scrollTop,
							tabIndex: entry.open.list.tabIndex,
							role: entry.open.list.role,
							name: entry.open.list.name,
							ariaLabel: entry.open.list.ariaLabel,
							scope: entry.open.list.scope,
							padding: entry.open.list.padding,
							actionsVar: entry.open.list.actionsVar,
						},
						containment: {
							body: entry.open.body?.contain,
							options: entry.open.options?.contain,
						},
						wheels: entry.wheels.map((wheel) => ({
							target: wheel.target,
							hit: wheel.point.hit,
							list: [wheel.before.list.scrollTop, wheel.after.list.scrollTop],
							body: [
								wheel.before.body?.scrollTop ?? null,
								wheel.after.body?.scrollTop ?? null,
							],
							options: [
								wheel.before.options?.scrollTop ?? null,
								wheel.after.options?.scrollTop ?? null,
							],
						})),
						sticky: {
							top: entry.stickyTop.send,
							max: entry.stickyMax.send,
							pinnedTop: entry.stickyTop.pinned,
							pinnedMax: entry.stickyMax.pinned,
							port: entry.stickyTop.list.box,
							portMax: entry.stickyMax.list.box,
						},
						keys: {
							listFocus: entry.keys.listFocus,
							bodyFocus: entry.keys.bodyFocus,
							pageDown: entry.keys.afterPageDown.list.scrollTop,
							end: entry.keys.afterEnd.list.scrollTop,
							/* THE SAME READ AS `end`, so the pair cannot disagree about the height. */
							endMax: entry.keys.afterEnd.list.max,
							endClient: entry.keys.afterEnd.list.client,
							endSettled: entry.keys.afterEnd.settled === true,
							/* BESIDE `settled`: a key pressed on a still-moving scroller is a dropped key. */
							endQuiet: entry.keys.afterEnd.quiet === true,
							endRetried: entry.keys.afterEnd.retried === true,
							endFirst: entry.keys.afterEnd.first,
							home: entry.keys.afterHome.list.scrollTop,
							space: entry.keys.afterSpace.list.scrollTop,
							shiftSpace: entry.keys.afterShiftSpace.list.scrollTop,
							bodyPageDown: entry.keys.afterBodyPageDown.list.scrollTop,
							bodyEnd: entry.keys.afterBodyEnd.list.scrollTop,
						},
						chromeTab: {
							focus: entry.keys.chromeFocus,
							landedOnList: entry.afterChromeTab.active?.isList === true,
							landedOn: entry.afterChromeTab.active?.what ?? null,
						},
						tabWalk: {
							steps: entry.tab.path.length,
							covered: entry.tab.path.filter((step) => step.covered).length,
							outsidePort: entry.tab.path.filter((step) => !step.inside).length,
							sample: entry.tab.path.slice(0, 4),
							tail: entry.tab.path.slice(-4),
							/*
							 * THE FOCUS SCROLL ITSELF: the deepest scrollTop the walk reached, which
							 * is the list moving to bring a focused control into view (a walk that
							 * never moved it proves only that the card happened to fit).
							 */
							maxScroll: entry.tab.path.reduce(
								(max, step) => Math.max(max, step.scrollTop ?? 0),
								0,
							),
							leftAfter: entry.tab.left,
						},
					},
				]),
			);
			stamp("longAskScroll", summary);
			/*
			 * THE ASSERTIONS, per leg. The candidate has to show the remedy on every door; the
			 * control has to show the defect, or the pair has stopped proving anything.
			 */
			/*
			 * The control's negative wheel reading is valid only for a PRE-#1901 control
			 * (`controlPredatesAskScrollFix`). A post-fix control is skipped LOUDLY and
			 * recorded in the summary; the candidate assertions are never relaxed.
			 */
			const controlIsPreFix =
				kind === "candidate" || controlPredatesFixFromEnv();
			const controlClaims = askScrollControlClaims(controlIsPreFix);
			if (!controlIsPreFix)
				console.warn(
					`asks-scroll/control: SKIPPING ALL pre-fix negative assertions (wheel, body containment, Send-answer clipping, chrome Tab) - control ${ASKS_CONTROL} already carries #1901 (data-lo-ask-list); candidate assertions still run`,
				);
			for (const [size, entry] of Object.entries(summary)) {
				for (const wheel of entry.wheels) {
					const [before, after] = wheel.list;
					if (kind === "control" && !controlClaims.wheel) continue;
					if (kind === "candidate")
						assert(
							after > before,
							`${size}: a wheel over the ${wheel.target} must move the drawer's list (was ${before}, now ${after}; the nearest box is ${wheel.hit})`,
						);
					else
						assert.equal(
							after,
							before,
							`${size}: the pre-fix build's list must NOT move from a wheel over the ${wheel.target} - this reading is the defect the case exists for`,
						);
				}
				if (kind === "candidate") {
					assert.equal(
						entry.containment.body,
						"auto",
						`${size}: the question body must hand the gesture up (computed overscroll-behavior-y auto)`,
					);
					assert.equal(
						entry.containment.options,
						"auto",
						`${size}: the option list must hand the gesture up`,
					);
					assert.equal(
						entry.list.tabIndex,
						"0",
						`${size}: the drawer's list must be in the Tab walk while it overflows`,
					);
					assert.equal(
						entry.list.role,
						"region",
						`${size}: the stop must be a region`,
					);
					assert(
						entry.list.name !== null && entry.list.name.length > 0,
						`${size}: the stop must carry an accessible name`,
					);
					/*
					 * THE NAME IS THE CONTENT'S, NOT THE STATUS LINE (agent review round 1, U3):
					 * naming the region from the bar made it announce "1 question waiting" as if
					 * that were the box. It now reads the rail door's register, so it differs
					 * from the bar's own line above it and agrees with the control that opened
					 * the pane.
					 */
					assert.notEqual(
						entry.list.name,
						entry.list.scope,
						`${size}: the region's name must not be the status line (both read ${JSON.stringify(entry.list.name)})`,
					);
					assert(
						Number.parseFloat(entry.list.padding) > 0,
						`${size}: the list needs a scroll-padding-bottom that clears the pinned row (got ${entry.list.padding})`,
					);
					assert.equal(
						entry.sticky.top?.inPort,
						true,
						`${size}: Send answer must be inside the port at the top of the scroll`,
					);
					assert.equal(
						entry.sticky.max?.inPort,
						true,
						`${size}: Send answer must be inside the port at the maximum`,
					);
					/*
					 * FLUSH AT THE MAXIMUM (design round 1, D3): the card's own bottom IS the
					 * port's at that scroll position, so the band must reach it. `-my-2 py-2`
					 * stopped 4 px short and left a strip of question text under the bar; the
					 * 1 px slack is sub-pixel rounding, not the defect.
					 */
					assert(
						Math.abs(
							entry.sticky.pinnedMax.bottom - entry.sticky.portMax.bottom,
						) <= 1,
						`${size}: the pinned row must be flush with the port's bottom at the maximum (row bottom ${entry.sticky.pinnedMax.bottom}, port bottom ${entry.sticky.portMax.bottom})`,
					);
					assert(
						entry.keys.pageDown > 0,
						`${size}: PageDown on the list must scroll it (got ${entry.keys.pageDown})`,
					);
					assertEndReached(size, entry);
					assert.equal(
						entry.keys.home,
						0,
						`${size}: Home on the list must return to its top`,
					);
					assert(
						entry.keys.space > entry.keys.home,
						`${size}: Space on the list must page it down`,
					);
					assert(
						entry.keys.shiftSpace < entry.keys.space,
						`${size}: Shift+Space on the list must page it back up (Space settled at ${entry.keys.space}, Shift+Space at ${entry.keys.shiftSpace})`,
					);
					assert(
						entry.keys.bodyPageDown > 0,
						`${size}: PageDown from the question body must reach the drawer's list (got ${entry.keys.bodyPageDown})`,
					);
					assert(
						entry.chromeTab.landedOnList,
						`${size}: Tab from the drawer's chrome must land on the list region (landed on ${entry.chromeTab.landedOn})`,
					);
					assert(
						entry.tabWalk.steps > 8,
						`${size}: the Tab walk left the card after ${entry.tabWalk.steps} stops, so it proved nothing`,
					);
					assert(
						entry.tabWalk.maxScroll > 0,
						`${size}: the Tab walk never scrolled the list, so it never carried focus past the fold`,
					);
					assert.equal(
						entry.tabWalk.covered,
						0,
						`${size}: ${entry.tabWalk.covered} focused control(s) ended up under the pinned row`,
					);
					assert.equal(
						entry.tabWalk.outsidePort,
						0,
						`${size}: ${entry.tabWalk.outsidePort} focused control(s) were not scrolled wholly into the port`,
					);
				} else if (kind === "control") {
					/* Pre-fix claims only (see askScrollControlClaims); none hold post-fix. */
					if (controlClaims.body)
						assert.equal(
							entry.containment.body,
							"contain",
							`${size}: the pre-fix build's question body must still contain the gesture`,
						);
					if (controlClaims.stickyTop)
						assert.equal(
							entry.sticky.top?.inPort,
							false,
							`${size}: the pre-fix build cannot have Send answer inside the port at the top - that is the clipping this case exists for`,
						);
					if (controlClaims.chromeTab)
						assert.equal(
							entry.chromeTab.landedOnList,
							false,
							`${size}: the pre-fix list is not a Tab stop`,
						);
				}
			}
		},
	},
	palette: {
		purpose:
			"The command palette: an INTERACTIVE surface with a real state, opened from its own sidebar row and closed with Escape, with commandPaletteOpen read from the store at each end so the pair shows one state reached and one left.",
		route: "/chat",
		frames: {
			control: ["palette-open", "palette-closed"],
			candidate: ["palette-open", "palette-closed"],
		},
		coverage:
			"real assembled app renderer/handlers/store; not native WCV compositor pixels or macOS z-order",
		drive: async (ctx) => {
			const {
				wait,
				press,
				pressEscape,
				waitFor,
				facts,
				frame,
				fixtureMode,
				session,
			} = ctx;
			await fixtureMode("populated");
			await session(0);
			/*
			 * THE SIDEBAR ROW IS THE DOOR THE SHARED DRIVER'S OWN PALETTE SCENES USE
			 * (`renderer-driver.mjs` presses `[data-command-palette-trigger]` and then
			 * asserts the dialog and the focused field), so this case drives the same
			 * control rather than inventing a second way in.
			 */
			await press("[data-command-palette-trigger]");
			const opened = await waitFor(
				async () => (await facts()).state.commandPaletteOpen === true,
				15_000,
			);
			assert.equal(
				opened.state.commandPaletteOpen,
				true,
				`the command palette never opened: commandPaletteOpen=${opened.state.commandPaletteOpen} state=${JSON.stringify(opened.state)}`,
			);
			await wait(
				'Boolean(document.querySelector("[data-tour-tag=command-palette-dialog]"))',
			);
			await frame("palette-open");
			/*
			 * ESCAPE IS THE PALETTE'S OWN CLOSE PATH (the dialog's `onOpenChange`
			 * writes `closeCommandPalette`), so the pair is a real open and a real
			 * close rather than a state poked from the driver.
			 */
			await pressEscape();
			const shut = await waitFor(
				async () => (await facts()).state.commandPaletteOpen === false,
				15_000,
			);
			assert.equal(
				shut.state.commandPaletteOpen,
				false,
				`the command palette never closed on Escape: commandPaletteOpen=${shut.state.commandPaletteOpen} state=${JSON.stringify(shut.state)}`,
			);
			await frame("palette-closed");
		},
	},
	"header-menu": {
		purpose:
			"The chat header's real menu: a COPY-ONLY surface. Its rows are still LITERAL English on this head - the chat-header extraction belongs to #1070's held scope - so this case does not claim extracted copy: it asserts that every row renders with copy at all (rather than a screenshot of an empty popup) and that the asks row is present, which is the 'the surface still renders' half of the i18n evidence pair.",
		route: "/chat",
		frames: {
			control: ["header-menu", "header-menu-closed"],
			candidate: ["header-menu", "header-menu-closed"],
		},
		coverage:
			"real assembled app renderer/handlers/store; not native WCV compositor pixels or macOS z-order",
		drive: async (ctx) => {
			const {
				kind,
				cdp,
				wait,
				press,
				pressEscape,
				frame,
				fixtureMode,
				session,
			} = ctx;
			const hasAskBar = legHasAskBarFromEnv(kind, ctx.env);
			await fixtureMode("populated");
			await session(0);
			if (hasAskBar) {
				/*
				 * MODERN CHAT HEADER (#2282+): the header carries BOTH the conversation
				 * actions overflow menu (`[data-conversation-actions]`) and the workspace
				 * canvas launcher menu (`[data-workspace-canvas-action="launcher"]`), so
				 * selecting the first `aria-haspopup="menu"` button can hit the wrong
				 * menu. Address `[data-conversation-actions]` explicitly and require
				 * `[data-header-all-asks]` once the fixture's fleet asks count resolves.
				 */
				await cdp.evaluate(
					`(()=>{const e=document.querySelector('[data-tour-tag="chat-header"] [data-conversation-actions]');if(!e)throw Error('real header conversation actions trigger unavailable');e.setAttribute('data-ci-menu','')})()`,
				);
				await press("[data-ci-menu]");
				await wait(MODERN_HEADER_MENU_READY, MODERN_HEADER_MENU_SEEN);
				const menu = await cdp.evaluate(
					`({labels:[...document.querySelectorAll('[role="menuitem"]')].map(e=>e.textContent.trim()),fleetItem:document.querySelector('[role="menuitem"][data-header-all-asks]')?.textContent?.trim() ?? null})`,
				);
				const labels = menu?.labels ?? [];
				assert(labels.length > 0, "the header menu rendered no rows");
				assert(
					labels.every((label) => label.length > 0),
					`a header menu row rendered empty copy: ${JSON.stringify(labels)}`,
				);
				assert(
					typeof menu?.fleetItem === "string" &&
						/asks/i.test(menu.fleetItem) &&
						/\b1\b/.test(menu.fleetItem),
					`the modern header menu [data-header-all-asks] item must carry the resolved fleet count (1), got ${JSON.stringify(menu?.fleetItem)} in ${JSON.stringify(labels)}`,
				);
				await frame("header-menu");
				await pressEscape();
				await wait(
					`document.querySelectorAll('[role="menuitem"]').length === 0`,
				);
				await frame("header-menu-closed");
				return;
			}
			/*
			 * HISTORICAL HEADER MENU (pre-#2282): the header's own `aria-haspopup`
			 * control, marked so the press can address it.
			 */
			await cdp.evaluate(
				`(()=>{const h=document.querySelector('[data-tour-tag="chat-header"]');const e=[...h.querySelectorAll('button')].find(e=>e.getAttribute('aria-haspopup')==='menu');if(!e)throw Error('real header menu unavailable');e.setAttribute('data-ci-menu','')})()`,
			);
			await press("[data-ci-menu]");
			await wait(
				`document.querySelectorAll('[role="menuitem"]').length > 0`,
				MENU_TRIGGER_SEEN,
			);
			const labels = await cdp.evaluate(
				`[...document.querySelectorAll('[role="menuitem"]')].map(e=>e.textContent.trim())`,
			);
			assert(labels.length > 0, "the header menu rendered no rows");
			assert(
				labels.every((label) => label.length > 0),
				`a header menu row rendered empty copy: ${JSON.stringify(labels)}`,
			);
			/*
			 * THE ASKS ROW IS THE ONE ROW THIS CASE CAN NAME WITHOUT PINNING A
			 * DIRECTION: it reads "Open asks" or "Close asks" depending on whether the
			 * drawer is up, and the case does not open it. So what is asserted is that
			 * the row is there and that every row carries copy.
			 */
			assert(
				labels.some((label) => /asks/i.test(label)),
				`the header menu lost its asks row: ${JSON.stringify(labels)}`,
			);
			await frame("header-menu");
			await pressEscape();
			await wait(`document.querySelectorAll('[role="menuitem"]').length === 0`);
			await frame("header-menu-closed");
		},
	},
};

/**
 * Run one case's one leg, in its own process.
 *
 * The runner owns what every case needs and no case should re-implement: the
 * working directory the app launches from, the driver import (so a control leg
 * imports the HISTORICAL tree's driver), the launch and CDP attach, the
 * onboarding-script reload, the readiness waits, the frame/measurement store, and
 * a finally that reaps exactly the app this run started.
 */
async function runCase(
	scenarioName,
	kind,
	root,
	output,
	records,
	realBackend = null,
	verifiedElectronBinary = undefined,
) {
	process.chdir(root);
	process.argv.push(...caseDriverArgv(scenarioName, kind, records, output));
	const { rendererDriverApi: api } = await import(
		pathToFileURL(join(root, "scripts/renderer-driver.mjs"))
	);
	/*
	 * THE CASE IS RESOLVED BEFORE ANYTHING IS LAUNCHED, so a name outside the table
	 * cannot get as far as an artifact root, a fixture or an Electron binary.
	 */
	const scenario = CASES[scenarioName];
	assert(scenario, `unknown case ${scenarioName}`);
	let cdp;
	let rc = 1;
	const frames = [];
	const failures = [];
	let appDrain;
	const drainModelApp = (why) => {
		if (!appDrain)
			appDrain = (async () => {
				const receipt = await api.drainLiveBoots({ why });
				assert.equal(
					receipt.clean,
					true,
					"owned app exit/descendants not settled",
				);
				writeFileSync(
					join(output, "owned-app-exit.json"),
					JSON.stringify(receipt),
				);
			})();
		return appDrain;
	};
	for (const name of ["SIGTERM", "SIGINT"])
		process.once(name, () => {
			if (!realBackend) {
				void api.reapLiveBoots({ code: 143, why: `CI ${name}` });
				return;
			}
			void (async () => {
				try {
					try {
						try {
							cdp?.close();
						} finally {
							await drainModelApp(`CI ${name}`);
						}
					} finally {
						await realBackend.close();
					}
				} catch (error) {
					console.error("owned model case interruption cleanup failed", error);
				} finally {
					process.exit(143);
				}
			})();
		});
	const save = () =>
		writeFileSync(
			join(output, "measurements.json"),
			JSON.stringify({ case: scenarioName, kind, frames, failures }, null, 2),
		);
	/**
	 * Wait for a condition, and ON TIMEOUT SAY WHAT WAS SEEN (#1131). The bare expression
	 * is not enough to tell a press that never landed from a menu that never rendered, so
	 * a caller can pass a second expression read only on the failure path; a diagnostic
	 * that itself fails is reported as such rather than replacing the timeout.
	 */
	async function wait(expression, diagnose) {
		for (let i = 0; i < 150; i++) {
			if (await cdp.evaluate(expression)) return;
			await pause(100);
		}
		let seen = "";
		if (diagnose) {
			try {
				seen = ` - ${await cdp.evaluate(diagnose)}`;
			} catch (error) {
				seen = ` - the diagnostic read itself failed: ${error.message}`;
			}
		}
		throw Error(`Unsettled real UI: ${expression}${seen}`);
	}
	async function press(selector) {
		const target = JSON.stringify(selector);
		await wait(`Boolean(document.querySelector(${target}))`);
		const claim = JSON.stringify(`press-${++pressClaim}`);
		await pressWhenActionable({
			selector,
			/*
			 * The reading is taken IN THE PAGE, because the box, the hit test and the
			 * identity claim all live there. `stable` compares the claim this press set on
			 * the previous read: one press = one unique claim, so the first read is always
			 * unstable and the press waits for a read that sees its own claim still there.
			 */
			probe: async () =>
				cdp.evaluate(
					`(()=>{const el=document.querySelector(${target});if(!el)return{present:false};const r=el.getBoundingClientRect();const label=(n)=>n?[n.tagName.toLowerCase(),n.getAttribute("data-tour-tag")?'[data-tour-tag="'+n.getAttribute("data-tour-tag")+'"]':"",n.getAttribute("role")?'[role="'+n.getAttribute("role")+'"]':"",n.getAttribute("aria-label")?'[aria-label="'+n.getAttribute("aria-label")+'"]':""].join(""):"nothing";if(r.width<=0||r.height<=0)return{present:true,painted:false,at:label(el)};const x=r.x+r.width/2,y=r.y+r.height/2,at=document.elementFromPoint(x,y);const stable=el.__lopPressClaim===${claim};el.__lopPressClaim=${claim};return{present:true,painted:true,hit:at===el||el.contains(at),at:label(at),stable,x:Math.round(x),y:Math.round(y)}})()`,
				),
			dispatch: async (point) => {
				for (const type of ["mouseMoved", "mousePressed", "mouseReleased"])
					await cdp.send("Input.dispatchMouseEvent", {
						type,
						button: type === "mouseMoved" ? "none" : "left",
						clickCount: 1,
						...point,
					});
			},
		});
	}
	/**
	 * Poll `probe` until it answers true, and hand back the LAST state read.
	 *
	 * It does not raise: the caller's own assertion is the gate, so the requirement
	 * has exactly one failure path and that path can carry the diagnostics. On a
	 * timeout it simply returns what it last saw, which the caller reports.
	 */
	async function waitFor(probe, timeoutMs) {
		const started = Date.now();
		for (;;) {
			if (await probe()) return await facts();
			if (Date.now() - started > timeoutMs) return await facts();
			await pause(250);
		}
	}
	async function pressEscape() {
		for (const type of ["keyDown", "keyUp"])
			await cdp.send("Input.dispatchKeyEvent", {
				type,
				key: "Escape",
				code: "Escape",
				windowsVirtualKeyCode: 27,
			});
	}
	async function facts() {
		return {
			state: await api.verb(cdp, "state"),
			dom: await cdp.evaluate(
				`(()=>{const rectOf=(el)=>el?el.getBoundingClientRect().toJSON():null;const bar=document.querySelector('[data-lo-ask-bar]');const collapse=bar?.querySelector('[data-lo-ask-bar-collapse]')??null;const body=bar?.querySelector('[data-lo-ask-bar-body]')??null;const primary=bar?.querySelector('[data-lo-ask-bar-primary]')??null;const canvas=document.querySelector('[data-right-canvas]');const browserBody=document.querySelector('[data-right-canvas-body="browser"]');const browserPane=document.querySelector('[data-tour-tag="browser-pane"]');return{ask:!!document.querySelector('[data-ask-drawer]'),askBar:bar?{mode:bar.getAttribute('data-lo-ask-bar'),expanded:bar.getAttribute('data-lo-ask-bar')==='expanded',surfaces:bar.hasAttribute('data-lo-ask-surfaces'),label:bar.getAttribute('aria-label'),tabIndex:bar.getAttribute('tabindex'),collapseAriaHidden:collapse?collapse.getAttribute('aria-hidden'):null,collapseInert:collapse?collapse.inert===true:null,expandPresent:Boolean(bar.querySelector('[data-lo-ask-bar-expand]')),minimizePresent:Boolean(bar.querySelector('[data-lo-ask-bar-minimize]')),rect:rectOf(bar),bodyRect:rectOf(body),primaryRect:rectOf(primary),primaryText:primary?(primary.textContent??'').trim():null,primaryDisabled:primary?Boolean(primary.disabled):null,scrollWidth:bar.scrollWidth,clientWidth:bar.clientWidth}:null,browserCanvas:{present:Boolean(canvas),browserActive:Boolean(browserBody||browserPane),rect:rectOf(canvas)},focus:document.activeElement?.outerHTML.slice(0,400),focusedConnected:!!document.activeElement?.isConnected,panes:[...document.querySelectorAll('[data-ask-drawer],[data-tour-tag="browser-pane"]')].map(e=>({ask:e.hasAttribute('data-ask-drawer'),rect:e.getBoundingClientRect().toJSON(),scrollWidth:e.scrollWidth,clientWidth:e.clientWidth})),text:document.body.innerText.slice(-1800)}})()`,
			),
		};
	}
	async function frame(label) {
		const first = await api.capture(cdp, `${kind}-${label}-first`, {
			assertPalette: false,
		});
		const firstFacts = await facts();
		await pause(180);
		const settled = await api.capture(cdp, `${kind}-${label}-settled`, {
			assertPalette: false,
		});
		const measured = await facts();
		for (const pane of measured.dom.panes)
			assert(
				pane.scrollWidth <= pane.clientWidth + 1,
				`${label} horizontal overflow`,
			);
		frames.push({ label, first, settled, firstFacts, ...measured });
		save();
		return measured;
	}
	/**
	 * Record a reading on the case's most recent frame - THE RUNNER'S OWN DOOR, because
	 * the frame store is this function's local and a case cannot reach it (round 2,
	 * Q-4).
	 *
	 * A case stamping `frames.at(-1).something = ...` itself compiles, reads as an
	 * ordinary mutation and dies only where `frames` does not exist: measured on run
	 * 38955215215 as `ReferenceError: frames is not defined at Object.drive
	 * (asks-app-regression.mjs:455:4)`, on the FIRST leg, before either new case had
	 * ever run. So the stamp goes through here, and the guard beside this file drives a
	 * real case against stub helpers so the same slip fails locally.
	 */
	function stamp(key, value) {
		assert(frames.length > 0, `stamp(${key}) with no frame captured yet`);
		frames.at(-1)[key] = value;
		save();
		return frames.at(-1);
	}
	async function fixtureMode(mode) {
		const response = await fetch("http://127.0.0.1:8080/__fixture/state", {
			method: "POST",
			headers: {
				Authorization: `Bearer ${process.env.LOCAL_OPERATOR_DESKTOP_TOKEN}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({ mode }),
		});
		assert.equal(response.status, 200);
	}
	async function session(index) {
		await wait(
			'document.querySelectorAll("[data-tour-tag=chat-session-row]").length===2',
		);
		await cdp.evaluate(
			`(()=>{const e=[...document.querySelectorAll('[data-tour-tag="chat-session-row"]')].find(e=>e.textContent.includes('Synthetic CI session ${index + 1}'));if(!e)throw Error('seeded session row missing');e.setAttribute('data-ci-session','${index}')})()`,
		);
		await press(`[data-ci-session="${index}"]`);
		/*
		 * The open is confirmed by READING the state through the driver, from Node,
		 * in a bounded poll. Calling `window.__loDevDriver.call('state')` inside a
		 * page expression and awaiting its `.then` does NOT work: the verb's return
		 * is not a page promise, so the expression threw
		 * `TypeError: window.__loDevDriver.call(...).then is not a function` (run
		 * 38849663528) and took the case down before any frame. `verb()` already
		 * resolves the answer over CDP - that is the documented door, and it is how
		 * the shared driver's own scenes read this exact field.
		 */
		const wanted = ASK_SESSION_IDS[index];
		const deadline = Date.now() + 20_000;
		for (;;) {
			const live = await api.verb(cdp, "state");
			if (live.activeSessionId === wanted) return;
			if (Date.now() > deadline)
				throw Error(
					`session ${index} never became active (active=${JSON.stringify(live.activeSessionId)})`,
				);
			await pause(250);
		}
	}
	/*
	 * WHAT A CASE DRIVES WITH: the generic helpers only. The asks-only doors
	 * (`browser`, `asks`, `closed`) live inside the asks case, because putting a
	 * case-specific door on a shared context is how a framework starts growing.
	 */
	let app;
	function writeDiagnostic(filename, payload) {
		assert(
			typeof filename === "string" && DIAGNOSTIC_FILENAME_RE.test(filename),
			`invalid diagnostic filename: ${filename}`,
		);
		const targetPath = join(output, filename);
		writeFileSync(targetPath, JSON.stringify(payload, null, 2));
		return targetPath;
	}
	async function captureDiagnostic(label) {
		assert(
			typeof label === "string" && DIAGNOSTIC_FRAME_LABEL_RE.test(label),
			`invalid diagnostic frame label: ${label}`,
		);
		return api.capture(cdp, label, { assertPalette: false });
	}
	const ctx = {
		kind,
		api,
		realBackend,
		get app() {
			return app;
		},
		get cdp() {
			return cdp;
		},
		requireViewportDiagnostic: scenarioName === "asks-scroll",
		wait,
		press,
		waitFor,
		pressEscape,
		facts,
		frame,
		stamp,
		captureDiagnostic,
		writeDiagnostic,
		fixtureMode,
		session,
	};
	try {
		if (realBackend)
			assert.equal(
				typeof api.drainLiveBoots,
				"function",
				"real-core case requires a non-exiting owned app drain",
			);
		if (realBackend)
			assert(
				verifiedElectronBinary,
				"model launch needs the preflight-verified executable",
			);
		api.prepareDriverContext({ apiUrl: "http://127.0.0.1:8080" });
		app = await api.launchApp({
			armed: true,
			apiUrl: "http://127.0.0.1:8080",
			tag: `asks-ci-${kind}`,
			verifiedElectronBinary,
		});
		writeFileSync(
			join(output, "owned-app.json"),
			JSON.stringify({ pid: app.pid, inspector: app.inspectPort }),
		);
		/*
		 * The debugging endpoint answers `/json/version` before the app has a
		 * window, and `CdpClient.attach` then waits for the page TARGET - so the
		 * endpoint wait comes first, as it does at every other caller in the shared
		 * driver. Attaching straight after `launchApp` is the defect CI caught: the
		 * port was not listening yet, `fetch` REJECTED, and the rejection escaped
		 * the attach loop as a bare `TypeError: fetch failed`.
		 *
		 * WHY THIS IS NOT JUST `api.waitForDevtools`. This case runs against TWO
		 * driver trees: the candidate one from the checkout, and - in the control
		 * leg - the PINNED HISTORICAL tree unpacked from `control-source.tar`,
		 * which is imported from `root/scripts/renderer-driver.mjs` below. That
		 * historical facade exports six keys and no wait (2461cfa3), so calling
		 * the newer surface directly would make the control leg throw for a reason
		 * unrelated to the app. The wait is therefore resolved through the api when
		 * the tree offers it and otherwise repeated here, and what the control leg
		 * needs - a port that is listening before anybody attaches - holds either
		 * way. Same bounded poll, same 60s ceiling, same message.
		 */
		await waitForDevtoolsPort(app, api);
		cdp = await api.CdpClient.attach(app.port, "out/renderer/index.html");
		await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
			source:
				'localStorage.setItem("onboarding-storage",JSON.stringify({state:{isModalComplete:true,isTourComplete:true,currentStep:"create_agent"},version:0}));',
		});
		await cdp.send("Page.reload", { ignoreCache: false });
		/*
		 * The page paint and the bridge registration, in the order every scene in
		 * the shared driver uses them. Waiting on `Boolean(window.__loDevDriver)`
		 * instead - which is what this did - is satisfied the moment the object
		 * EXISTS, before it has registered a single verb, and the first
		 * `api.verb(cdp, "navigate", …)` then failed with "no dev driver verb
		 * navigate (have: none yet)". Both waits go through the same api-else-poll
		 * resolution as the port wait above, because the control leg imports the
		 * pinned historical facade, which does not export them either.
		 */
		await waitForSceneReady(cdp, api);
		const windowFacts = await cdp.evaluate("window.__loDevDriver.facts()");
		assert.equal(windowFacts.visible, false);
		assert.equal(windowFacts.focused, false);
		await api.verb(cdp, "navigate", scenario.route);
		await scenario.drive(ctx);
		/*
		 * THE PROMISED FRAMES ARE A CONTRACT, not a wish: a case that stops early or
		 * loses a capture fails here rather than publishing an artifact thinner than
		 * it declares. The acceptance row is pushed after this check, so it cannot
		 * stand in for a missing frame.
		 */
		const promised = promisedFramesFor(
			scenario,
			kind,
			scenario.surfaceFrames
				? { hasAskBar: legHasAskBarFromEnv(kind) }
				: undefined,
		);
		assert(
			Array.isArray(promised) && promised.length > 0,
			`${scenarioName}: no frames promised for the ${kind} leg`,
		);
		for (const label of promised)
			assert(
				frames.some((entry) => entry.label === label),
				`${scenarioName} ${kind}: promised frame ${JSON.stringify(label)} was not captured (have ${JSON.stringify(frames.map((entry) => entry.label))})`,
			);
		if (!realBackend)
			frames.push({
				label: "acceptance",
				verdict: "PASS",
				coverage: scenario.coverage,
			});
		save();
		rc = 0;
	} catch (error) {
		/*
		 * THE STACK GOES TO THE LOG AS WELL AS THE ARTIFACT. `rc` stays 1 here, so
		 * this catch is the only place a failing case can say why, and it used to
		 * say nothing: the stacks went into `measurements.json`, the process exited
		 * 1 from `reapLiveBoots`, and CI kept only whatever the caller printed. For
		 * the model-uncertainty case that caller is `runOwnedModelCase`, which
		 * re-throws the exit status as a bare `model case failed (1)`
		 * (`scripts/model-uncertainty-native.mjs:57-63`), so the real cause - an
		 * `AssertionError: required genuine carrier not captured` - had to be
		 * recovered by downloading the artifact and diffing two runs. Reading it
		 * off the CI log is the whole point of this line.
		 *
		 * STDERR, NEVER STDOUT. `scripts/entry-point.test.mjs` pins `stdout: /^$/`
		 * for this script's refusal, and stdout is the channel a case's own
		 * acceptance reading could be mistaken for. The artifact keeps the stacks
		 * unchanged: it is the durable evidence, and this only makes the log
		 * self-sufficient. Nothing parses this script's stderr - `ci.yml` runs it
		 * with no redirection - so the emission cannot move a verdict elsewhere.
		 */
		const stack = error?.stack ?? String(error);
		// Before `save()`: a failing artifact write must not swallow the reason.
		console.error(
			`asks-app-regression: runCase ${scenarioName} ${kind} failed; the stack below is also saved in ${join(output, "measurements.json")}\n${stack}`,
		);
		failures.push(stack);
		save();
	} finally {
		const why = `CI ${scenarioName} ${kind} case complete`;
		if (realBackend) {
			try {
				cdp?.close();
			} finally {
				await drainModelApp(why);
			}
		} else {
			cdp?.close();
			await api.reapLiveBoots({ code: rc, why });
		}
	}
	return rc;
}

async function main() {
	// The foreground case owns its fixtures, normal window and evidence schema.
	// It is deliberately not part of the default headless case table/runner.
	if (hostedAskHandoff) {
		assert.equal(process.argv[4], "--leg");
		assert.equal(process.argv.length, 6);
		const { runHostedAskHandoff } = await import(
			"./ask-browser-handoff-native.mjs"
		);
		return runHostedAskHandoff({
			leg: process.argv[5],
			entry: fileURLToPath(import.meta.url),
			prepareControl,
		});
	}
	// This explicit opt-in never starts/widens the read-only asks fixture.
	if (
		process.argv[process.argv.indexOf("--case") + 1] === "model-uncertainty"
	) {
		assert.equal(
			process.argv[process.argv.indexOf("--leg") + 1],
			"candidate",
			"model case currently admits the reviewed candidate leg only",
		);
		assert(
			process.env.CI && process.platform === "darwin",
			"existing macOS native producer owns model-case execution",
		);
		const root = process.env.ASKS_APP_ROOT;
		const output = process.env.ASKS_OUTPUT;
		assert(root && output, "model case needs its frozen app root/output");
		// Carry the strict preflight's actual executable through to spawn. Merely
		// scrubbing the child env cannot constrain the parent's Electron resolver.
		const verifiedElectronBinary = verifyModelBuild(
			root,
			process.env.MODEL_CASE_BUILD_RECEIPT,
		);
		mkdirSync(output, { recursive: true });
		const backend = await startModelBackend({
			output,
			scratchParent: tmpdir(),
		});
		process.env.LOCAL_OPERATOR_DESKTOP_TOKEN = backend.token;
		return runOwnedModelCase({
			backend,
			run: async () => {
				writeFileSync(
					join(output, "provenance.json"),
					JSON.stringify(
						{
							build: JSON.parse(
								readFileSync(process.env.MODEL_CASE_BUILD_RECEIPT),
							),
							core: (await backend.state()).identity,
							expectedPublishedTarget:
								"a8c96c2ac1d71b776f40ed68ae5a2322bbe3c1ed",
							coverage:
								"candidate compiled app with published real core; no historical native control or WCV compositor claim",
						},
						null,
						2,
					),
				);
				return await runCase(
					"model-uncertainty",
					"candidate",
					root,
					output,
					backend.records,
					backend,
					verifiedElectronBinary,
				);
			},
			accept: async () => {
				const receipt = JSON.parse(
					readFileSync(join(output, "owned-core-exit.json")),
				);
				assert.equal(
					receipt.clean,
					true,
					"required joined backend exit receipt missing",
				);
				const appExit = JSON.parse(
					readFileSync(join(output, "owned-app-exit.json")),
				);
				assert.equal(appExit.clean, true);
				assert.equal(appExit.stopped, 1, "single native app was not joined");
				const path = join(output, "measurements.json");
				const measurement = JSON.parse(readFileSync(path));
				measurement.frames.push({
					label: "acceptance",
					verdict: "PASS",
					coverage: modelUncertaintyCase.coverage,
					cleanup: receipt,
				});
				writeFileSync(path, JSON.stringify(measurement, null, 2));
			},
		});
	}
	if (process.argv.includes("--case")) {
		const i = process.argv.indexOf("--case");
		const scenario = process.argv[i + 1];
		const j = process.argv.indexOf("--leg");
		const kind = j >= 0 ? process.argv[j + 1] : undefined;
		const needed = ["ASKS_APP_ROOT", "ASKS_OUTPUT", "ASKS_RECORDS"];
		const missing = needed.filter((name) => !process.env[name]);
		if (
			!Object.hasOwn(CASES, scenario) ||
			!["control", "candidate"].includes(kind) ||
			missing.length > 0
		) {
			console.error(
				`asks-app-regression: --case needs <scenario> from ${Object.keys(CASES).join("|")} --leg control|candidate and ${needed.join(", ")} (missing ${missing.join(", ") || "none"})`,
			);
			process.exitCode = 1;
			return;
		}
		return runCase(
			scenario,
			kind,
			process.env.ASKS_APP_ROOT,
			process.env.ASKS_OUTPUT,
			process.env.ASKS_RECORDS,
		);
	}
	assert.equal(
		process.platform,
		"darwin",
		"Existing macOS NPX leg owns native execution; no Linux sandbox waiver",
	);
	assert(
		process.env.CI,
		"Native regression producer runs in normal CI only; source unit tests import exports",
	);
	const output = resolve("artifacts/asks-app");
	mkdirSync(output, { recursive: true });
	const scratch = join(tmpdir(), `asks-app-ci-${process.pid}`);
	mkdirSync(scratch);
	const token = randomBytes(24).toString("hex");
	const fixture = await startAsksAppFixture({ root: scratch, token });
	for (const entry of [
		"out/main/index.js",
		"out/preload/index.js",
		"out/renderer/index.html",
	])
		assert(existsSync(entry), `Production build missing ${entry}`);
	const manifest = {
		format: 1,
		requestedHead: process.env.QA_REQUESTED_HEAD,
		checkout: git("rev-parse", "HEAD"),
		sourceTree: git("rev-parse", "HEAD:src"),
		scriptsTree: git("rev-parse", "HEAD:scripts"),
		productionOutputs: Object.fromEntries(
			files(resolve("out")).map((p) => [
				p.slice(resolve("out").length + 1),
				sha(readFileSync(p)),
			]),
		),
		control: ASKS_CONTROL,
		cases: Object.keys(CASES).filter((name) => !CASES[name].optInOnly),
		captures: [],
		physical1106:
			"NOT COVERED: capturePage excludes sibling native WebContentsView/compositor",
		fixture: "owned loopback HTTP; no bridge or UI replacements",
	};
	let primaryError = null;
	try {
		const { legEnv: controlLegEnv, ...controlIdentity } = await prepareControl(
			join(scratch, "control-app"),
			output,
		);
		const controlPredates = controlPredatesAskScrollFix(ASKS_CONTROL);
		const controlHasAskBar = revisionHasAskBar(ASKS_CONTROL);
		const candidateHasAskBar = revisionHasAskBar("HEAD");
		manifest.controlIdentity = controlIdentity;
		manifest.controlPredatesAskScrollFix = controlPredates;
		manifest.askSurface = {
			control: controlHasAskBar ? "ask-bar" : "drawer",
			candidate: candidateHasAskBar ? "ask-bar" : "drawer",
		};
		const controlArchive = join(output, "control-source.tar");
		manifest.controlSourceArchive = {
			path: "control-source.tar",
			sha256: sha(readFileSync(controlArchive)),
		};
		for (const [scenarioName, scenario] of Object.entries(CASES).filter(
			([, entry]) => !entry.optInOnly,
		)) {
			for (const kind of ["control", "candidate"]) {
				fixture.setMode("loading");
				const root =
					kind === "control" ? join(scratch, "control-app") : process.cwd();
				/*
				 * THE ASKS CASE KEEPS `<output>/control|candidate` (see its
				 * `legacyOutputLayout` note); every other case gets its own directory,
				 * so two cases cannot overwrite each other's measurements.
				 */
				const dir = scenario.legacyOutputLayout
					? join(output, kind)
					: join(output, scenarioName, kind);
				mkdirSync(dir, { recursive: true });
				await execute(
					process.execPath,
					[
						fileURLToPath(import.meta.url),
						"--case",
						scenarioName,
						"--leg",
						kind,
					],
					{
						cwd: root,
						env: {
							...process.env,
							LOCAL_OPERATOR_DESKTOP_TOKEN: token,
							LOCAL_OPERATOR_CONFIG_DIR: scratch,
							LOCAL_OPERATOR_NO_NOTIFICATIONS: "1",
							LOCAL_OPERATOR_UI_TELEMETRY: "off",
							ASKS_APP_ROOT: root,
							// Decided here, where the repository is; see controlPredatesFixFromEnv
							// and legHasAskBarFromEnv (never guessed from live DOM).
							ASKS_CONTROL_PREDATES_FIX: controlPredates ? "1" : "0",
							ASKS_CONTROL_HAS_ASK_BAR: controlHasAskBar ? "1" : "0",
							ASKS_CANDIDATE_HAS_ASK_BAR: candidateHasAskBar ? "1" : "0",
							ASKS_OUTPUT: dir,
							ASKS_RECORDS: fixture.records,
							// Only the control leg gets its Electron runtime override.
							...(kind === "control" ? controlLegEnv : {}),
						},
						/*
						 * 210 s PER LEG, up from 150 s (agent review round 3, m1): the long-ask
						 * control leg measures ~120 s (115, 120 and 122 s on three runs) and round 3's
						 * awaitQuiet waits add ~16 s of polling, so 150 s left about 9% margin and a
						 * slow runner would have failed on the ceiling rather than on the product.
						 * The step runs four cases x two legs, so 8 x 210 s = 1680 s is MORE than its
						 * own timeout-minutes: 15 (900 s in ci.yml, "Exercise assembled asks and
						 * capture regression frames"). That is deliberate: the per-leg ceiling makes a
						 * hung leg fail under its own name instead of the step being killed opaquely,
						 * and the step bound stays the outer stop. It is a ceiling, not a wait - the
						 * three measured runs took 271-294 s for all eight legs.
						 */
						timeout: 210000,
						maxBuffer: 4 * 1024 * 1024,
					},
				);
				const measured = JSON.parse(
					readFileSync(join(dir, "measurements.json"), "utf8"),
				);
				assert(measured.frames.some((x) => x.verdict === "PASS"));
				/*
				 * A CASE'S RECORDED READINGS ARE LIFTED INTO THE MANIFEST, so a reviewer
				 * skimming `manifest.json` sees the evidence pair without unpacking every
				 * leg's `measurements.json`: the asks case records which close policy each
				 * revision has here, control beside candidate (remediation round 1, stream A).
				 */
				const readings = Object.fromEntries(
					measured.frames
						.filter((frame) => frame.railClosePolicy || frame.askBarPolicy)
						.map((frame) => [
							frame.label,
							frame.railClosePolicy ?? frame.askBarPolicy,
						]),
				);
				manifest.captures.push({
					case: scenarioName,
					kind,
					...(Object.keys(readings).length > 0 ? { readings } : {}),
					files: files(dir).map((p) => ({
						path: p.slice(output.length + 1),
						sha256: sha(readFileSync(p)),
					})),
				});
			}
		}
	} catch (error) {
		primaryError = error;
		throw error;
	} finally {
		manifest.requests = fixture.requests;
		writeFileSync(
			join(output, "manifest.json"),
			JSON.stringify(manifest, null, 2),
		);
		/*
		 * THE CLOSE COMES BEFORE THE TRAFFIC ASSERTIONS, and that ordering is the
		 * fix for a measured hang rather than a tidiness preference. The assertions
		 * used to sit ahead of it, so the first one that threw skipped
		 * `fixture.close()` entirely: the fixture's HTTP listener stayed open, the
		 * child producer was left holding it, and the CI step ran on with nothing
		 * to do until GitHub killed it at its own 8-minute ceiling (measured on run
		 * 38844071896: the assertion failed at 03:30:46, the step was killed at
		 * 03:37:55, and `node` was then reaped as an orphan). A failed assertion is
		 * a verdict; a leaked listener is an outage that hides it.
		 *
		 * The assertions also do not run over a run that ALREADY failed: a second
		 * message about traffic says nothing the first failure did not, and burying
		 * a real failure under a derived one is the pattern this suite exists to
		 * remove.
		 */
		await fixture.close();
		if (primaryError === null) assertTrafficAllowed(fixture.requests);
	}
}

/**
 * releaseResidentSession() can run more than once during shutdown: even the
 * interrupted control recorded two authenticated DELETEs. The fixture has no
 * resident pin and still replies 405 (unsupported relay in session-lease.ts).
 * Admit only that exact request, not an arbitrary release or another binding.
 */
function isResidentRelease(request) {
	return (
		request.method === RESIDENT_RELEASE_DOOR.method &&
		request.path === RESIDENT_RELEASE_DOOR.path &&
		// The fixture's own classification of the exact `?binding=default` query;
		// a record that never carried it (or carried `false`) is not this door.
		request.residentRelease === true &&
		request.authenticated === true
	);
}

/**
 * Every request this run made of the fixture, against what the fixture is
 * allowed to have served.
 *
 * Reads only, plus the two modelled POSTs: `/watch`, the push subscription the
 * fixture answers, and `/__fixture/state`, its own control door. The Radient
 * proxy (`POST /v1/desktop/radient`) is a POST the app legitimately makes for its
 * quota notice and the fixture answers for the READ operations only, so it is
 * admitted here as a read door - the forbidden-write pattern below is what keeps
 * the turn and answer routes shut, and it is checked first. Shutdown releases must
 * match `RESIDENT_RELEASE_DOOR` above.
 */
export function assertTrafficAllowed(requests) {
	const forbidden =
		/\/(send|answer|answers|interrupt|steer|messages|turns)(\/|$|\?)/;
	for (const request of requests) {
		assert(
			!forbidden.test(request.path),
			`fixture traffic reached a forbidden write: ${request.method} ${request.path}`,
		);
		const allowedPost =
			request.method === "POST" &&
			["/watch", "/__fixture/state", "/v1/desktop/radient"].some((suffix) =>
				request.path.endsWith(suffix),
			);
		assert(
			request.method === "GET" || allowedPost || isResidentRelease(request),
			`fixture traffic used an unmodelled method: ${request.method} ${request.path}`,
		);
		/*
		 * THE PROPERTY IS "NO UNAUTHENTICATED WRITE", NOT "EVERY READ CARRIES A
		 * BEARER", and the difference is measured rather than assumed. The app's
		 * desktop transport attaches `Authorization` only when it holds a token
		 * (`desktop-transport.ts`: the header is spread in `...(token ? … : {})`, and
		 * `request.op !== "capabilities" && !token` is an explicit no-token path), so
		 * a read issued before the app has resolved one is ordinary app behaviour -
		 * measured here as 7 unauthenticated requests out of 153 in run 38852393821,
		 * of them `/v1/credentials` (3) beside `/health` (4). The fixture answers
		 * those 401, so nothing unauthenticated is ever served.
		 *
		 * What the scene must refuse is an unauthenticated request that is not a
		 * READ, and that is what is asserted: a bare read is the app asking a
		 * question, while a bare write would be this fixture's door left open.
		 */
		assert(
			request.authenticated || request.method === "GET",
			`fixture traffic was an unauthenticated non-read: ${request.method} ${request.path}`,
		);
	}
}
if (isEntryPoint(import.meta.url))
	main().catch((error) => {
		console.error(error);
		process.exitCode = 1;
	});
