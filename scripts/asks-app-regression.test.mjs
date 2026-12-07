/* Cheap fixture/oracle controls. Native UI acceptance is ONLY the CI app run;
 * this suite never launches Electron or claims rendered evidence. */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The checkout this suite ships in, for reading the pinned control revision. */
const REPO = dirname(
	dirname(fileURLToPath(new URL("./asks-app-regression.mjs", import.meta.url))),
);
import { test } from "node:test";
import {
	ASK_SESSION_IDS,
	askFixture,
	sessionSnapshot,
	startAsksAppFixture,
} from "./asks-app-fixture.mjs";
import {
	ASKS_CONTROL,
	ASKS_CONTROL_FETCH_REF,
	ASKS_CONTROL_PINNED,
	ASKS_RAIL_CLOSE_POST_STATE,
	CASES,
	CONTROL_BUILD_NODE_ARGS,
	CONTROL_REUSE_PARTS,
	askScrollControlClaims,
	assertControlPresent,
	controlArchivePaths,
	controlElectronPlan,
	controlPredatesAskScrollFix,
	controlPredatesFixFromEnv,
	controlReusePlan,
	describeMainPreloadReuse,
	describePressRead,
	pressWhenActionable,
	probeCommit,
	railCloseAssertion,
	railCloseReading,
	resolveAsksControl,
} from "./asks-app-regression.mjs";
import { categoryOf, flagsFor } from "./ci-scope.mjs";

/*
 * THE PRESS GATE (#1131's red leg, hardened here). `press` must not dispatch input at a
 * point where the target cannot receive it, and it must not wait forever for a target
 * that is being replaced. These drive the exported gate directly with scripted readings
 * - the same technique as the stub-context guard below, one level down - so the failure
 * mode that cost a macOS run (a swallowed press, then a bare timeout) fails here at
 * unit cost.
 */
test("the press gate waits for actionability, presses once, and names what blocked it", async () => {
	/*
	 * NEVER HIT-TESTABLE: the gate must stop at its read bound rather than pressing, and
	 * the failure must NAME the occluder - the reader of a red CI log should not have to
	 * guess which element owned the point.
	 */
	let occludedReads = 0;
	await assert.rejects(
		() =>
			pressWhenActionable({
				selector: "[data-ci-menu]",
				probe: async () => {
					occludedReads++;
					return {
						present: true,
						painted: true,
						hit: false,
						at: '[role="menu"]',
						stable: true,
						x: 10,
						y: 20,
					};
				},
				dispatch: () => assert.fail("an occluded target must never be pressed"),
				reads: 3,
				intervalMs: 1,
			}),
		(error) => {
			assert.match(
				error.message,
				/never became actionable after 3 bounded reads/,
			);
			assert.match(error.message, /\[data-ci-menu\]/);
			assert.match(error.message, /\(10,20\) is covered by \[role="menu"\]/);
			return true;
		},
	);
	assert.equal(
		occludedReads,
		3,
		"the gate reads a bounded number of times and stops",
	);

	/*
	 * THE POINT THAT IS NOT THE TARGET (a portal painted over it, or a point that is
	 * nobody's): named as such rather than as a generic timeout.
	 */
	assert.match(
		describePressRead({
			present: true,
			painted: true,
			hit: false,
			at: "nothing",
			stable: true,
			x: 1,
			y: 2,
		}),
		/hit-tests to nothing/,
	);
	assert.match(
		describePressRead({ present: true, painted: false, at: "div" }),
		/empty box/,
	);
	assert.match(describePressRead({ present: false }), /left the document/);

	/*
	 * ACTIONABLE ON THE THIRD READ: exactly one dispatch, at the point the gate
	 * validated - not at a point read earlier, and not twice.
	 */
	let reads = 0;
	const dispatched = [];
	const verdict = await pressWhenActionable({
		selector: "[data-ci-menu]",
		probe: async () => {
			reads++;
			return reads < 3
				? {
						present: true,
						painted: true,
						hit: false,
						at: "div",
						stable: true,
						x: 1,
						y: 1,
					}
				: {
						present: true,
						painted: true,
						hit: true,
						at: "button",
						stable: true,
						x: 42,
						y: 24,
					};
		},
		dispatch: async (point) => dispatched.push(point),
		reads: 5,
		intervalMs: 1,
	});
	assert.equal(
		verdict.reads,
		3,
		"the gate must report how many reads it needed",
	);
	assert.deepEqual(
		dispatched,
		[{ x: 42, y: 24 }],
		"the press must be dispatched exactly once, at the validated point",
	);

	/*
	 * HIT-TESTABLE BUT STILL BEING REPLACED: not pressed. This is the session-switch
	 * window the header-menu case died in - the element answers the hit test and is gone
	 * a commit later, which is how a press gets swallowed.
	 */
	const settling = [];
	await assert.rejects(
		() =>
			pressWhenActionable({
				selector: "[data-ci-menu]",
				probe: async () => ({
					present: true,
					painted: true,
					hit: true,
					at: "button",
					stable: false,
					x: 5,
					y: 5,
				}),
				dispatch: async (point) => settling.push(point),
				reads: 2,
				intervalMs: 1,
			}),
		/unstable across two reads/,
	);
	assert.deepEqual(settling, [], "a target being replaced must not be pressed");
});

/*
 * THE DRIVE'S OWN SCOPE, GUARDED LOCALLY (round 2, Q-4). A case's `drive(ctx)` may
 * only touch what the runner hands it; reaching for a runner local compiles, reads as
 * an ordinary mutation, and dies only where that name does not exist - measured on
 * run 38955215215, where `frames.at(-1).railClosePolicy = ...` killed the FIRST leg
 * in CI (`ReferenceError: frames is not defined`) with no source test able to see it.
 *
 * SO A REAL CASE IS DRIVEN HERE against stub helpers: the asks case runs end to end
 * on BOTH legs and the reading it stamps must land on its OWN rail-close frame. The
 * stub is a scripted stand-in - not an app, and no native proof - and its job is
 * narrow: a scope slip, a wrong stamp target or a broken leg obligation fails in this
 * suite instead of on a thirty-five minute macOS run.
 */
function stubDriveContext(leg, { restoreOnRailClose = false } = {}) {
	const script = { browserOpen: false, askDrawer: false };
	const frames = [];
	const presses = [];
	const facts = async () => ({
		state: { browserPaneOpen: script.browserOpen },
		dom: { ask: script.askDrawer, focusedConnected: true, panes: [] },
	});
	return {
		frames,
		presses,
		ctx: {
			kind: leg,
			cdp: { evaluate: async () => null },
			wait: async () => {},
			fixtureMode: async () => {},
			session: async () => {},
			facts,
			/*
			 * Escape is the WITHDRAWAL while the drawer is up: it closes the drawer and
			 * gives the displaced pane back (UX round 1, U6) - the branch the candidate's
			 * `escape-give-back` frame exists to photograph.
			 */
			pressEscape: async () => {
				presses.push("escape");
				if (script.askDrawer) {
					script.askDrawer = false;
					script.browserOpen = true;
				}
			},
			press: async (selector) => {
				presses.push(selector);
				if (selector.includes('data-panel-rail-item="browser"')) {
					script.browserOpen = true;
				} else if (selector.includes('data-panel-rail-item="ask"')) {
					if (script.askDrawer) {
						/*
						 * THE LIT ITEM'S CLOSE EMPTIES THE SLOT (#1079) - unless the caller asked
						 * for the pre-fix policy, which is how the discrimination below is driven.
						 */
						script.askDrawer = false;
						script.browserOpen = restoreOnRailClose;
					} else {
						script.askDrawer = true;
					}
				} else if (
					selector.includes("close-asks-button") ||
					selector.includes("data-ci-close-asks") ||
					selector.includes("status-asks")
				) {
					script.askDrawer = false;
					script.browserOpen = false;
				}
			},
			waitFor: async (probe) => {
				await probe();
				return await facts();
			},
			frame: async (label) => {
				const measured = await facts();
				frames.push({ label, ...measured });
				return measured;
			},
			stamp: (key, value) => {
				frames.at(-1)[key] = value;
				return frames.at(-1);
			},
		},
	};
}

test("a case's drive touches only what the runner hands it, and stamps its own frame", async () => {
	for (const leg of ["control", "candidate"]) {
		const { ctx, frames, presses } = stubDriveContext(leg);
		await CASES.asks.drive(ctx);
		const railClose = frames.find((frame) => frame.label === "rail-close");
		assert(railClose, `${leg}: the drive captured no rail-close frame`);
		assert(
			railClose.railClosePolicy,
			`${leg}: the rail-close frame carries no reading - the stamp must land on the frame the runner owns`,
		);
		assert.equal(railClose.railClosePolicy.leg, leg);
		assert.equal(
			railClose.railClosePolicy.observed,
			false,
			`${leg}: this stub empties the slot, so the reading must say so`,
		);
		for (const label of CASES.asks.frames[leg])
			assert(
				frames.some((frame) => frame.label === label),
				`${leg}: promised frame ${JSON.stringify(label)} was not captured by the drive`,
			);
		assert(presses.length > 0, `${leg}: the drive pressed nothing`);
	}

	/*
	 * AND THE CANDIDATE'S OBLIGATION IS REAL, not decoration: the same drive against a
	 * stub whose lit-item close RESTORES the pane - the pre-fix policy - must FAIL on
	 * the candidate leg and PASS on the control leg, which only records. That pair is
	 * the discrimination the macOS leg makes, executed here at unit cost.
	 */
	const restoringCandidate = stubDriveContext("candidate", {
		restoreOnRailClose: true,
	});
	await assert.rejects(
		() => CASES.asks.drive(restoringCandidate.ctx),
		/candidate rail-close wrong restore policy/,
	);
	const restoringControl = stubDriveContext("control", {
		restoreOnRailClose: true,
	});
	await assert.doesNotReject(() => CASES.asks.drive(restoringControl.ctx));
	assert.match(
		restoringControl.frames.find((frame) => frame.label === "rail-close")
			.railClosePolicy.reading,
		/RESTORES the displaced pane/,
		"a pre-fix control must be recorded as pre-fix rather than failing",
	);
});

/*
 * THE TABLE IS A CONTRACT, so it is held to one here rather than trusted. A case
 * that declares no drive, no route, no readable purpose or no frames is a case
 * whose artifact a reviewer cannot read; a case that promises `acceptance` is
 * claiming a row the RUNNER pushes, which would make the runner's own verification
 * of "every promised frame was captured" circular.
 */
test("every case declares what it drives and the frames it promises", () => {
	const cases = Object.entries(CASES);
	assert(
		cases.length >= 3,
		`the table carries the asks case plus new ones, got ${cases.length}`,
	);
	for (const [name, scenario] of cases) {
		const legs = scenario.legs ?? ["control", "candidate"];
		if (scenario.legs) {
			// A real-core opt-in has no claimed historical binary compatibility.
			// Existing default cases continue to owe BOTH historical legs.
			assert.equal(scenario.backendMode, "real-core");
			assert.equal(scenario.optInOnly, true);
			assert.deepEqual(legs, ["candidate"]);
		}
		assert.equal(
			typeof scenario.drive,
			"function",
			`${name} declares no drive`,
		);
		assert.match(scenario.route, /^\//, `${name} declares no route`);
		assert(
			typeof scenario.purpose === "string" && scenario.purpose.length > 60,
			`${name} declares no purpose a reviewer could read`,
		);
		/*
		 * THE PROMISE IS PER LEG, and the control leg's list is a SUBSET of the
		 * candidate's: a control is a real historical revision, so a case whose
		 * candidate-only steps photograph closers that revision predates would be
		 * promising the control frames it cannot take - a red run for a correct case.
		 */
		for (const leg of legs) {
			const promised = scenario.frames[leg];
			assert(
				Array.isArray(promised) && promised.length > 0,
				`${name} promises no frames for the ${leg} leg`,
			);
			for (const label of promised)
				assert.equal(
					typeof label,
					"string",
					`${name} promises a non-string frame`,
				);
			assert(
				!promised.includes("acceptance"),
				`${name} must not promise the acceptance row: the runner pushes it, so promising it would make the runner's own check circular`,
			);
		}
		for (const label of scenario.frames.control ?? [])
			assert(
				scenario.frames.candidate.includes(label),
				`${name} promises the control leg a frame (${label}) the candidate does not take, so the two legs are not the same drive`,
			);
		/*
		 * AND EVERY LABEL A DRIVE CAPTURES IS PROMISED, PER LEG. A label nobody promised
		 * means the promise list has drifted from the drive - the failure mode the
		 * runner's own check cannot see, because it only asks whether the promised labels
		 * appeared. Comments are stripped first: a prose line naming `frame("...")` is not
		 * a capture, and reading them made this scan answer about the file's commentary
		 * instead of its steps (round 1, N2).
		 */
		const drive = scenario.drive
			.toString()
			.replace(/\/\*[\s\S]*?\*\//g, "")
			.replace(/^\s*\/\/.*$/gm, "");
		const captured = (text) =>
			[...text.matchAll(/frame\("([^"]+)"\)|closed\("([^"]+)"/g)].map(
				(match) => match[1] ?? match[2],
			);
		/*
		 * A LEG'S OBLIGATION IS WHAT IT PROMISES: the shared steps run on BOTH legs, so
		 * every label they capture must be promised by both, while the candidate-only
		 * block runs on one leg and needs the candidate's list alone (round 1, Q-2).
		 * Splitting on the drive's own gate keeps this about the steps rather than about
		 * a second copy of the drive.
		 */
		const gate = drive.indexOf('kind === "candidate"');
		const shared = gate === -1 ? drive : drive.slice(0, gate);
		/*
		 * ONE ASSERTION PER LABEL, NAMING THE LEGS THAT LACK IT (round 2, Q-5). The
		 * nested loop this replaces carried a candidate-side arm that could never fire:
		 * the subset check above pins control ⊆ candidate, so a shared label missing from
		 * control is the only case the loop can reach, and by the time it reaches the
		 * candidate it has already established the label is there. Computing the missing
		 * legs keeps the direction enforced without an arm that is dead by construction.
		 */
		for (const label of captured(shared)) {
			const missing = legs.filter(
				(leg) => !scenario.frames[leg].includes(label),
			);
			assert.equal(
				missing.length,
				0,
				`${name}: a shared step captures ${JSON.stringify(label)} without promising it to ${missing.join(" and ")}`,
			);
		}
		if (gate !== -1)
			for (const label of captured(drive.slice(gate)))
				assert(
					scenario.frames.candidate.includes(label),
					`${name} captures ${JSON.stringify(label)} in a candidate-only step without promising it`,
				);
	}
	/*
	 * The asks case's frames stay where the QA howto and the review threads point
	 * (`<output>/control|candidate`); every other case gets its own directory. Pinned
	 * here because moving it silently would break paths outside this repository.
	 */
	assert.equal(
		CASES.asks.legacyOutputLayout,
		true,
		"the asks case must keep <output>/control|candidate, where its recorded howto points",
	);
	assert.equal(
		CASES.palette.legacyOutputLayout,
		undefined,
		"a new case must not claim the asks case's output layout",
	);
});

/*
 * THE REFUSAL IS DRIVEN, NOT READ. A case name outside the table must exit 1 with
 * the refusal on stderr and leave no artifact root behind - that is the property
 * "a case that cannot run refuses loudly, never silently skips" rests on, and it is
 * cheap to execute because it happens before any fixture, artifact root or Electron
 * binary is resolved.
 */
test("a case name outside the table refuses before any artifact root exists", () => {
	const root = mkdtempSync(join(tmpdir(), "asks-case-refusal-"));
	const out = join(root, "out");
	const result = spawnSync(
		process.execPath,
		[
			fileURLToPath(new URL("./asks-app-regression.mjs", import.meta.url)),
			"--case",
			"no-such-case",
			"--leg",
			"candidate",
		],
		{
			encoding: "utf8",
			env: {
				...process.env,
				ASKS_APP_ROOT: root,
				ASKS_OUTPUT: out,
				ASKS_RECORDS: join(root, "records"),
			},
			timeout: 30_000,
		},
	);
	assert.equal(
		result.status,
		1,
		`expected a refusal, got status ${result.status}`,
	);
	assert.match(
		result.stderr,
		/asks-app-regression: --case needs <scenario> from .+ --leg control\|candidate/,
	);
	assert(
		!existsSync(out),
		"the refusal must come before the artifact root exists, not after it",
	);
	rmSync(root, { recursive: true, force: true });
});

test("the rail's close declares ONE post-state, and only the candidate owes it", () => {
	assert.equal(ASKS_RAIL_CLOSE_POST_STATE, false);
	assert.equal(railCloseAssertion("candidate"), ASKS_RAIL_CLOSE_POST_STATE);
	/*
	 * A CONTROL OWES A READING, NOT THE LITERAL. The control is derived (the
	 * merge-base of `origin/main` and `HEAD`), so on every head cut from a main that
	 * carries the asks fix its close empties the slot too - and the old per-leg
	 * literal (`control` restores) failed a correct run. Run 38951889082 is the
	 * measurement: the macOS leg died at its FIRST case on `false !== true`, because
	 * the merge-base `a23faab0` already contains `2424010d2ae4`.
	 */
	assert.equal(
		railCloseAssertion("control"),
		undefined,
		"a control leg must not carry the pre-fix literal: with a derived control it post-dates the fix",
	);
	assert.throws(() => railCloseAssertion("invented"));

	/*
	 * AND THE GATE SURVIVES: a candidate that RESTORES the pane where it must empty
	 * the slot fails the case's own assertion. Driven as the same expression the drive
	 * uses - the discrimination the macOS leg makes, at unit cost.
	 */
	const restoredInstead = true;
	assert.throws(
		() => assert.equal(restoredInstead, railCloseAssertion("candidate")),
		"a candidate that restores the pane on the rail's close must fail the case",
	);
	assert.doesNotThrow(() =>
		assert.equal(false, railCloseAssertion("candidate")),
	);

	/*
	 * A POST-FIX CONTROL IS AN ORDINARY, PASSING OUTCOME, and its reading says which
	 * policy it has rather than throwing: both branches are correct answers, which is
	 * why the recording is the evidence and not a pass/fail.
	 */
	const postFix = railCloseReading("control", false);
	assert.equal(postFix.observed, false);
	assert.equal(postFix.declaredPostState, ASKS_RAIL_CLOSE_POST_STATE);
	assert.match(postFix.reading, /EMPTIES the slot/);
	const preFix = railCloseReading("control", true);
	assert.match(preFix.reading, /RESTORES the displaced pane/);
	assert.throws(() => railCloseReading("control", "nope"));
	// The PINNED historical revision is the provenance record; it is no longer
	// what boots (see the rule below), so this asserts the record held rather
	// than that the run uses it.
	assert.equal(ASKS_CONTROL_PINNED, "2461cfa3f3beaa1124727a9de93dfe01c4381b0d");
});

test("the control revision is DERIVED, and satisfies the reuse assertion by construction", () => {
	/*
	 * The rule that keeps the producer alive as `main` moves: the control is the
	 * base the candidate was built from, not a pinned historical commit. A pin
	 * cannot satisfy `prepareControl`'s byte-identity requirement once main has
	 * moved past it, which is exactly how run 38916579072 died
	 * (`control reuse mismatch src/main`).
	 *
	 * Driven against the real repository, not described: whatever
	 * `resolveAsksControl()` returns must be a revision whose four reused parts
	 * are byte-identical to this HEAD's. That is the same assertion the producer
	 * makes at boot, so this test fails for the same reason the producer would.
	 */
	// ASKS_CONTROL, not the resolver: the boot uses the CONSTANT, so asserting on
	// the function would let a caller swap in the pin and keep this green - which
	// is exactly the defect the test exists to catch (mutation-checked by pointing
	// ASKS_CONTROL at ASKS_CONTROL_PINNED, which fails it).
	assert.equal(
		ASKS_CONTROL,
		resolveAsksControl(),
		"the booted control must be the derived one, not a constant that bypasses the derivation",
	);
	const base = ASKS_CONTROL;
	assert.match(
		base,
		/^[0-9a-f]{40}$/,
		`the control must resolve to a full commit sha, got ${JSON.stringify(base)}`,
	);
	/*
	 * THE COMPARISON NEEDS BOTH TREES, AND A SHALLOW CLONE MAY NOT HAVE THE
	 * CONTROL'S. `pnpm test:desktop` runs under `actions/checkout`, whose default
	 * is a depth-1 (or depth-2) fetch: the control commit object is there - it is
	 * the merge base - but its TREE is not, so `git rev-parse <sha>:src/main` dies
	 * with `fatal: path 'src/main' exists on disk, but not in <sha>` and the test
	 * throws instead of reporting what it can. That is a property of the clone,
	 * not of the change: the same test is the real assertion in a full checkout
	 * (a developer's tree, or CI's own npX leg which fetches the control), and it
	 * is still worth running there.
	 *
	 * So the trees are PROBED first, and an unreadable one is reported as skipped
	 * with the reason rather than thrown. The probe is deliberately narrow: a
	 * clone that HAS both trees runs every assertion below unchanged, and the
	 * mutation check for this guard is what proves it still catches a genuine
	 * disagreement (see the PR discussion: pointing ASKS_CONTROL at a revision
	 * whose tree IS present fails it).
	 */
	const readable = [base, "HEAD"].every(
		(rev) =>
			spawnSync("git", ["cat-file", "-e", `${rev}^{tree}`], { cwd: REPO })
				.status === 0,
	);
	if (!readable) {
		console.log(
			`asks-app-regression: the control ${base} or HEAD has no readable tree in this clone (shallow checkout); the byte-identity assertion is skipped here and runs in a full checkout`,
		);
		return;
	}
	/*
	 * THE PLAN THE PRODUCER WILL TAKE, derived from the real trees with the same
	 * function it boots with. Two outcomes are both legitimate:
	 *  - reuse: the four parts are byte-identical, so the candidate's main/preload
	 *    ARE the control's and the producer copies them (the original assertion,
	 *    unchanged for this case);
	 *  - rebuild: this branch changes main, preload or the vite config (a window
	 *    option, an IPC channel), so the control builds its own from its own source.
	 * A differing lockfile is legitimate for a reviewed dependency addition: the
	 * control installs its own dependencies from its own lockfile instead of
	 * sharing the candidate's node_modules. The plan must still REPORT it so the
	 * manifest records which control experiment ran.
	 */
	const plan = controlReusePlan(
		(spec) =>
			execFileSync("git", ["rev-parse", spec], {
				encoding: "utf8",
				cwd: REPO,
			}).trim(),
		base,
		"HEAD",
	);
	const touched = execFileSync(
		"git",
		["diff", "--name-only", base, "HEAD", "--", ...CONTROL_REUSE_PARTS],
		{ encoding: "utf8", cwd: REPO },
	).trim();
	/* The plan and the diff are two spellings of one fact; they must agree. */
	assert.equal(
		plan.lockDiffers,
		touched.split("\n").includes("pnpm-lock.yaml"),
		`the lockfile plan (${plan.lockDiffers}) disagrees with the diff (${JSON.stringify(touched)})`,
	);
	assert.equal(
		plan.reuse,
		touched === "",
		`the reuse plan (${plan.reuse ? "reuse" : `rebuild: ${plan.differing.join(", ")}`}) disagrees with the diff of the reused parts (${JSON.stringify(touched)})`,
	);
});

test("the isolated control builder has a bounded heap without changing global NODE_OPTIONS", () => {
	assert.deepEqual(CONTROL_BUILD_NODE_ARGS, [
		"--max-old-space-size=4096",
		"--input-type=module",
	]);
	const source = readFileSync(
		new URL("./asks-app-regression.mjs", import.meta.url),
		"utf8",
	);
	assert.ok(
		source.includes(
			'await execute(process.execPath, [...CONTROL_BUILD_NODE_ARGS, "-e", code]',
		),
	);
	const inherited = process.env.NODE_OPTIONS;
	const env = { ...process.env, NODE_OPTIONS: "--max-old-space-size=128" };
	const code = `import v8 from 'node:v8';console.log(JSON.stringify({heap:v8.getHeapStatistics().heap_size_limit,options:process.env.NODE_OPTIONS}));`;
	const run = (args) => {
		const child = spawnSync(process.execPath, [...args, "-e", code], {
			encoding: "utf8",
			env,
			timeout: 15000,
		});
		assert.equal(child.status, 0, child.stderr);
		return JSON.parse(child.stdout);
	};
	// A real low-heap control proves the explicit builder flag takes effect;
	// reading V8's configured limit allocates no multi-gigabyte test heap.
	const low = run(["--input-type=module"]);
	const bounded = run(CONTROL_BUILD_NODE_ARGS);
	assert.ok(low.heap < 256 * 1024 ** 2, JSON.stringify(low));
	assert.ok(bounded.heap >= 4 * 1024 ** 3, JSON.stringify(bounded));
	assert.ok(bounded.heap < 4.25 * 1024 ** 3, JSON.stringify(bounded));
	assert.equal(bounded.options, env.NODE_OPTIONS);
	assert.equal(process.env.NODE_OPTIONS, inherited);
});

test("controlReusePlan: identical trees reuse; a main/preload/config change rebuilds; a lockfile change installs control dependencies", () => {
	const same = (spec) => `tree:${spec.split(":")[1]}`;
	const plan0 = controlReusePlan(same, "ctl", "HEAD");
	assert.deepEqual(plan0, { reuse: true, differing: [], lockDiffers: false });
	const changedMain = (spec) =>
		spec.startsWith("ctl:") && spec.endsWith(":src/main")
			? "other"
			: same(spec);

	/* A change in each BUILD INPUT is a rebuild, and names what differed. */
	for (const part of ["src/main", "src/preload", "electron.vite.config.js"]) {
		const changed = (spec) =>
			spec.startsWith("ctl:") && spec.endsWith(`:${part}`)
				? "other"
				: same(spec);
		const p = controlReusePlan(changed, "ctl", "HEAD");
		assert.equal(p.reuse, false, `${part} differing must not reuse`);
		assert.deepEqual(p.differing, [part]);
		assert.equal(p.lockDiffers, false, `${part} is a rebuild, not a refusal`);
	}

	/* A lockfile change rebuilds the control and installs its own dependencies. */
	const lock = (spec) =>
		spec.startsWith("ctl:") && spec.endsWith(":pnpm-lock.yaml")
			? "other"
			: same(spec);
	const l = controlReusePlan(lock, "ctl", "HEAD");
	assert.equal(l.reuse, false);
	assert.equal(l.lockDiffers, true);

	/*
	 * The provenance string is a function of the plan, so it is asserted through
	 * the producer's own export rather than by reading its source (review R7).
	 */
	assert.equal(
		describeMainPreloadReuse(plan0),
		"byte-identical source/config/lock",
	);
	assert.equal(
		describeMainPreloadReuse(controlReusePlan(changedMain, "ctl", "HEAD")),
		"rebuilt from control source (main/preload differ: src/main)",
	);
});
test("synthetic canonical snapshot is open, bounded and session-scoped", () => {
	const ask = askFixture(1000000000000);
	assert.equal(ask.expires_at - ask.created_at, 3600000);
	const a = sessionSnapshot(ASK_SESSION_IDS[0], ask);
	assert.equal(a.payload.frontend.state_version, 1);
	assert.equal(a.payload.frontend.snapshot.asks[0].status, "open");
	assert.equal(
		sessionSnapshot(ASK_SESSION_IDS[1], ask).payload.frontend.snapshot.asks
			.length,
		0,
	);
});
test("real loopback fixture refuses credentials and writes and serves canonical reads", async () => {
	const root = mkdtempSync(
		join(process.env.LOCAL_OPERATOR_SCRATCHPAD || tmpdir(), "asks-contract-"),
	);
	const fixture = await startAsksAppFixture({
		root,
		port: 0,
		token: "synthetic-local-only",
	});
	try {
		assert.equal(
			(await fetch(`${fixture.url}/v1/desktop/sessions`)).status,
			401,
		);
		const headers = { Authorization: "Bearer synthetic-local-only" };
		const sessions = await (
			await fetch(`${fixture.url}/v1/desktop/sessions`, { headers })
		).json();
		assert.deepEqual(
			sessions.result.sessions.map((x) => x.id),
			ASK_SESSION_IDS,
		);
		assert.equal(
			(
				await fetch(
					`${fixture.url}/v1/desktop/sessions/${ASK_SESSION_IDS[0]}/send`,
					{ method: "POST", headers },
				)
			).status,
			405,
		);
		const response = await fetch(
			`${fixture.url}/v1/desktop/sessions/${ASK_SESSION_IDS[0]}/events`,
			{ headers },
		);
		const reader = response.body.getReader();
		let wire = "";
		for (let i = 0; i < 4 && !wire.includes('"type":"snapshot"'); i++) {
			const { value, done } = await reader.read();
			if (done) break;
			wire += new TextDecoder().decode(value);
		}
		await reader.cancel();
		assert(wire.includes('"type":"snapshot"'));
		fixture.setMode("empty");
		assert.deepEqual(
			(
				await (
					await fetch(`${fixture.url}/v1/desktop/asks`, { headers })
				).json()
			).result.asks,
			[],
		);
		fixture.setMode("error");
		assert.equal(
			(await fetch(`${fixture.url}/v1/desktop/asks`, { headers })).status,
			503,
		);
	} finally {
		await fixture.close();
	}
});
test("future asks production and fixture-only deltas select the existing native job", () => {
	for (const path of [
		"src/renderer/src/features/chat/components/asks/ask-drawer.tsx",
		"src/renderer/src/shared/components/common/chat-layout.tsx",
		"src/renderer/src/shared/store/ui-preferences-store.ts",
		"scripts/asks-app-fixture.mjs",
		"scripts/asks-app-regression.mjs",
		"scripts/asks-app-regression.test.mjs",
	]) {
		const flags = flagsFor([categoryOf(path)], [path], false);
		assert.equal(flags.pack, true, `${path} must run native app regression`);
		assert.equal(flags.lint, true);
		assert.equal(flags.types, true);
	}
	const workflow = readFileSync(
		new URL("../.github/workflows/ci.yml", import.meta.url),
		"utf8",
	);
	// Option 2B consolidates PR static gates into `ci-gate` (steps gated by
	// `steps.classify.outputs.* != 'false'`) and moves macOS native proofs +
	// `npx` smoke to `full-suite.yml`.
	assert(workflow.includes("steps.classify.outputs.lint != 'false'"));
	assert(workflow.includes("steps.classify.outputs.types != 'false'"));
	assert(workflow.includes("steps.classify.outputs.audit != 'false'"));
	const fullSuite = readFileSync(
		new URL("../.github/workflows/full-suite.yml", import.meta.url),
		"utf8",
	);
	// The gate's native selection is DIFF-derived, not `--all`-derived: `pack` is
	// true for every diff on this path, and gating on it charged every backend PR
	// a macOS slot. Pinned by the output name the classifier emits.
	assert(
		fullSuite.includes("needs.changes.outputs.native != 'false'"),
		"native-proofs must be selected by the diff-derived scope, not by pack",
	);
	assert(
		fullSuite.includes("native: ${{ steps.native.outputs.native }}"),
		"the changes job must publish the native scope output",
	);
	assert(
		fullSuite.includes("needs: [changes, build-renderer-for-native]"),
		"native-proofs must depend on changes and the prebuilt Linux renderer",
	);
});
test("merge-gate native-proofs job performs real native capture and always uploads measurements", () => {
	const workflow = readFileSync(
		new URL("../.github/workflows/full-suite.yml", import.meta.url),
		"utf8",
	);
	assert(workflow.includes("node scripts/asks-app-regression.mjs"));
	assert(
		workflow.includes(
			"asks-app-regression-${{ github.event.pull_request.number || 'dispatch' }}-${{ github.run_id }}",
		),
	);
	const source = readFileSync(
		new URL("./asks-app-regression.mjs", import.meta.url),
		"utf8",
	);
	assert(source.includes("api.launchApp"));
	assert(source.includes("api.capture"));
	assert(!source.includes("window.api ="));
	/*
	 * The order CI caught: attach straight after launch, before the debugging
	 * port was listening. `fetch` then rejected and the rejection escaped the
	 * attach loop as a bare `TypeError: fetch failed`. What is pinned here is the
	 * ORDER - the endpoint wait is called before any attach - and that the wait
	 * does not depend on which driver tree was imported, because the control leg
	 * loads a pinned historical facade that does not export one.
	 */
	/*
	 * The ordering that cost CI seven minutes: the traffic assertions sat AHEAD of
	 * `fixture.close()`, so the first one that threw left the fixture's HTTP
	 * listener open and the step ran on with nothing to do until GitHub killed it.
	 * The close must come first, and the assertions must not run at all over a run
	 * that already failed.
	 */
	const closeAt = source.indexOf(
		"await fixture.close();\n\t\tif (primaryError === null)",
	);
	assert(
		closeAt > 0,
		"the fixture must be closed before the traffic assertions",
	);
	const trafficCallAt = source.indexOf(
		"assertTrafficAllowed(fixture.requests)",
	);
	assert(
		trafficCallAt > closeAt,
		"the traffic assertions must follow the close, or a failure leaks the listener",
	);
	assert(
		source.includes("primaryError = error") &&
			source.includes("primaryError === null"),
		"traffic assertions must be skipped over a run that already failed",
	);
	/*
	 * The auth invariant is "no unauthenticated WRITE", not "every read carries a
	 * bearer": the app's transport omits the header when it holds no token, so a bare
	 * read is ordinary (measured: 7 of 153 requests, `/v1/credentials` and `/health`),
	 * and the fixture answers each 401. Pinned so the guard cannot be tightened back
	 * into a false failure or loosened into admitting a bare write.
	 */
	assert(
		source.includes('request.authenticated || request.method === "GET"'),
		"the auth guard must forbid unauthenticated WRITES, not unauthenticated reads",
	);
	// The Radient proxy is a POST this scene reaches; the fixture models its read
	// operations and the guard admits the route while the turn/answer pattern stays shut.
	assert(
		source.includes("/v1/desktop/radient"),
		"the traffic guard must admit the modelled radient read door",
	);
	const fixtureSource = readFileSync(
		new URL("./asks-app-fixture.mjs", import.meta.url),
		"utf8",
	);
	assert(
		fixtureSource.includes("READ_RADIENT_OPERATIONS") &&
			fixtureSource.includes("Fixture models no radient operation"),
		"the fixture must model the radient reads and refuse the rest by name",
	);

	/*
	 * EVERY `data-tour-tag` THIS PRODUCER PRESSES MUST EXIST IN `src/`. The press
	 * that cost run 38846903646 was `[data-tour-tag="chat-all-chats"]`, a selector
	 * the app has never drawn - `git grep` finds it in the shared driver's own
	 * comments and in NO source file, at this head or the pinned control one - so
	 * the scene waited fifteen seconds for an element that could not appear and the
	 * case died with `Unsettled real UI`. A scene that presses a tag the renderer
	 * does not carry is not a failing app, it is a wrong assertion, and it is
	 * decidable statically: the tags are in the source and the presses are here.
	 */
	// Comments are stripped first: this file describes the defect in prose (the
	// error string the page produced), and a scan that reads its own explanation as
	// an offence is a scan nobody can act on.
	const codeOnly = source
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.replace(/^\s*\/\/.*$/gm, "");

	const pressedTags = [
		...codeOnly.matchAll(/press\(\s*'\[data-tour-tag="([^"]+)"\]/g),
	].map((match) => match[1]);
	assert(
		pressedTags.length > 0,
		"the scan must find the producer's tag presses, or it proves nothing",
	);
	for (const tag of pressedTags) {
		const hits = execFileSync(
			"git",
			["grep", "-l", `data-tour-tag="${tag}"`, "--", "src"],
			{ encoding: "utf8", cwd: REPO, maxBuffer: 32 * 1024 * 1024 },
		).trim();
		assert(
			hits.length > 0,
			`the producer presses [data-tour-tag="${tag}"], which no file under src/ carries`,
		);
	}

	/*
	 * THE BROWSER DOOR IS WAITED FOR, NOT SAMPLED ONCE. Run 38929174267 failed with
	 * `Expected values to be strictly equal: false !== true` on the wing's
	 * `browser()`: the press is synchronous to the store but React's commit of it is
	 * not, so a single immediate read can land on the pre-commit moment - and under
	 * load it did. The wait is bounded and the assertion remains the one gate, so a
	 * door that never opens still fails.
	 */
	const browserFn = source.slice(
		source.indexOf("async function browser()"),
		source.indexOf("async function asks()"),
	);
	assert(
		browserFn.includes("await waitFor("),
		"browser() must WAIT for the pane rather than read it once after the press",
	);
	assert(
		/press\('\[data-panel-rail-item="browser"\]'\)\s*;?\s*\n\s*const opened = await waitFor\(/.test(
			browserFn,
		),
		"the wait must follow the press, so the pane is waited FOR rather than assumed",
	);
	assert(
		browserFn.includes("assert.equal("),
		"the assertion stays the single gate, so a door that never opens still fails",
	);

	/*
	 * NO PAGE-SIDE `window.__loDevDriver.call(...)` WAIT. The verb's return is not a
	 * page promise, so awaiting `.then` inside an expression throws
	 * `TypeError: window.__loDevDriver.call(...).then is not a function` and takes
	 * the case down before any frame - measured on run 38849663528, at the session
	 * helper. State is read through `api.verb`/`cdp.evaluate` from Node, which is the
	 * documented door and what the shared driver's own scenes use.
	 */
	assert(
		!/__loDevDriver\.call\([^)]*\)\.then/.test(codeOnly),
		"a page-side .then on a driver verb is not a promise and throws; read state through the api instead",
	);

	const waitAt = codeOnly.indexOf("await waitForDevtoolsPort(app, api)");
	const attachAt = source.indexOf(
		'api.CdpClient.attach(app.port, "out/renderer/index.html")',
	);
	assert(waitAt > 0, "the producer must wait for the debugging port");
	assert(attachAt > waitAt, "the wait must precede the attach");
	assert(
		source.includes('typeof api?.waitForDevtools === "function"'),
		"the wait must fall back for the pinned historical driver the control leg imports",
	);
	assert(
		!source.includes('CdpClient.attach(app.port, "index.html")'),
		"the target must be the built renderer path the other callers use",
	);
	/*
	 * THE QUESTION IS ASKED OF THE PIN, NOT OF THE DERIVED CONTROL, and the
	 * difference is not cosmetic. The control became DERIVED (`resolveAsksControl`:
	 * the merge-base of `origin/main` and `HEAD`, the pin only when that cannot be
	 * resolved), so in a full clone the tree a leg boots is usually a RECENT one -
	 * at main it is main itself - and main's driver DOES export the wait. Asserting
	 * the absence on the derived control therefore asked about a revision the
	 * fallback does not serve. The pin is the tree the fallback exists for: it is
	 * what a shallow or detached clone degrades to, and it genuinely lacks the
	 * export, so the assertion still proves the fallback is exercised rather than
	 * dead code.
	 *
	 * Whether that revision is IN this clone is a property of the clone and not of
	 * the change: `pnpm test:desktop` runs under `actions/checkout`'s default
	 * depth-1, where 2461cfa3 is a commit this clone has never seen. Read it when it
	 * is here (a developer's tree), say so plainly when it is not, and never turn a
	 * shallow clone into a red test.
	 *
	 * maxBuffer, because the shared driver is a 45k-line file and the default
	 * 1 MiB ceiling turns reading it into an ENOBUFS that reads like a git fault.
	 */
	const present = spawnSync(
		"git",
		["cat-file", "-e", `${ASKS_CONTROL_PINNED}^{commit}`],
		{ cwd: REPO },
	).status;
	if (present === 0) {
		const historical = execFileSync(
			"git",
			["show", `${ASKS_CONTROL_PINNED}:scripts/renderer-driver.mjs`],
			{ encoding: "utf8", cwd: REPO, maxBuffer: 32 * 1024 * 1024 },
		);
		assert(
			!historical.includes("waitForDevtools,\n"),
			"the pinned control tree must really lack the exported wait, or the fallback above is untested",
		);
	} else {
		console.log(
			"asks-app-regression: pinned control commit not in this clone (shallow checkout); the fallback is asserted from source only",
		);
	}
});

/*
 * THE LOG MUST CARRY THE REASON. `rc` stays 1 unless a case passes end to end,
 * so `runCase`'s catch is the only place a failure can say anything - and it
 * said nothing: CI reported just `model case failed (1)`, re-thrown by
 * `runOwnedModelCase` from that exit status, while the actual cause
 * (`AssertionError: required genuine carrier not captured`) sat in
 * `measurements.json` and cost an artifact download plus a two-run diff to read.
 *
 * Only the source is asserted here: reaching that catch needs a compiled app, a
 * fixture and Electron, none of which this suite launches. What is pinned is the
 * CHANNEL - stderr - because `entry-point.test.mjs` holds `stdout: /^$/` for this
 * script, and a diagnostic written to stdout has already red-ed a required check
 * in a sibling change.
 */
test("a failing case narrates its stack on stderr, not only into the artifact", () => {
	const source = readFileSync(
		new URL("./asks-app-regression.mjs", import.meta.url),
		"utf8",
	);
	const pushAt = source.indexOf("failures.push(stack);");
	assert(pushAt > 0, "the failing case must still record its stack");
	const catchBlock = source.slice(
		source.lastIndexOf("} catch (error) {", pushAt),
		pushAt,
	);
	assert(
		catchBlock.includes("console.error("),
		"the stack must reach the CI log on stderr",
	);
	assert(
		catchBlock.includes(
			"asks-app-regression: runCase ${scenarioName} ${kind} failed",
		),
		"the log line must name runCase and the case under test it failed",
	);
	assert(
		catchBlock.includes("error?.stack ?? String(error)"),
		"a non-Error throw must still print something diagnostic",
	);
	assert(
		!catchBlock.includes("console.log(") &&
			!catchBlock.includes("process.stdout"),
		"stdout is contract-pinned (entry-point.test.mjs): the narration belongs on stderr",
	);
});

/*
 * THE CONTROL RESOLVER ASKS THE REPOSITORY, AND NAMES THE ANSWER IT TOOK.
 *
 * `resolveAsksControl` used to ask with `execFileSync`, which THROWS on git's exit
 * 128 and also INHERITS stderr: a clone with no `origin/main` therefore printed
 * `fatal: Not a valid object name origin/main` into the CI log while the catch
 * swapped in the pinned revision, saying nothing about it. Both halves were measured
 * on real runs - 42509070327 (job 128818578250, GREEN) and 42512944112 (job
 * 128830450208, RED) carry the identical `fatal:` line, so it is a log defect and a
 * SILENT degraded baseline, not what fails a step.
 *
 * Driven against repositories built here, so the shapes cannot pass by stub: a
 * depth-1 PR checkout (merge commit, no `origin/main`) BOTH before and after the
 * `--depth=2` fetch ci.yml:1171 runs - so deleting that line fails here - a branch
 * clone that can fetch the ref, a developer clone that has it, an offline tree that
 * must degrade LOUDLY to the pin, and the OVERRIDE branch, which is the only one this
 * workflow actually executes (ci.yml:1179). `ASKS_CONTROL_NO_FETCH` is set throughout
 * except in the fetch case: a unit test has no business talking to a remote, and the
 * fetch branch is driven against a local one, which also proves that fetch writes a
 * private ref and leaves the clone unshallow.
 *
 * AND THE TWO STREAMS ARE ASSERTED APART (round 1, R1-1). The provenance lines are on
 * stderr because a release contract pins this script's stdout EMPTY on its refusal
 * path, and they are emitted at IMPORT time, before any door can refuse. Every shape
 * below therefore asserts `stdout === ""` instead of leaving the next reader to work
 * out which stream a new line belongs on.
 */
const controlGitEnv = {
	...process.env,
	GIT_AUTHOR_NAME: "asks control test",
	GIT_AUTHOR_EMAIL: "asks-control@test.invalid",
	GIT_COMMITTER_NAME: "asks control test",
	GIT_COMMITTER_EMAIL: "asks-control@test.invalid",
	// No credential helper from this machine's system config, and no prompt: the
	// repositories below are local files, but the system gitconfig's osxkeychain
	// helper would still be consulted for anything that looks like a URL.
	GIT_CONFIG_SYSTEM: "/dev/null",
	GIT_TERMINAL_PROMPT: "0",
};
const controlGit = (cwd, ...args) =>
	execFileSync("git", args, {
		encoding: "utf8",
		cwd,
		env: controlGitEnv,
	}).trim();

/** A "remote" and a clone of it, shaped per case; returns the expected base too. */
function buildControlRepo(
	root,
	{ merge = false, keepOriginMain = false } = {},
) {
	const origin = join(root, "origin");
	const work = join(root, "work");
	execFileSync("git", ["init", "-q", "-b", "main", origin], {
		env: controlGitEnv,
	});
	const write = (dir, name, body) => {
		writeFileSync(join(dir, name), body);
		controlGit(dir, "add", ".");
		controlGit(dir, "commit", "-qm", name);
	};
	write(origin, "a.txt", "a");
	write(origin, "b.txt", "b");
	controlGit(root, "clone", "-q", origin, work);
	if (merge) {
		controlGit(work, "checkout", "-q", "-b", "feat");
		write(work, "f.txt", "f");
		controlGit(work, "checkout", "-q", "main");
		controlGit(work, "merge", "-q", "--no-ff", "feat", "-m", "merge ref");
	}
	if (!keepOriginMain)
		controlGit(work, "update-ref", "-d", "refs/remotes/origin/main");
	return { work, origin };
}

/** Git's answer in `cwd`, or "" when git refuses - a probe that never throws. */
function tryGit(cwd, ...args) {
	const out = spawnSync("git", args, {
		cwd,
		encoding: "utf8",
		env: controlGitEnv,
	});
	return out.status === 0 ? out.stdout.trim() : "";
}

/**
 * THE RELEASE CONTRACT'S OWN RULE (round 1, R1-1), asserted for every shape: the
 * resolver's provenance goes to stderr and stdout stays EMPTY. `entry-point.test.mjs`
 * pins `stdout: /^$/` for a refusing invocation of this script, and the resolution
 * runs at IMPORT time - so a line drifting back to stdout must fail HERE, at unit
 * cost, rather than on a required check forty minutes later.
 */
function assertQuietStdout(label, run) {
	assert.equal(
		run.stdout,
		"",
		`${label}: the resolver must keep stdout empty (a release contract pins stdout: /^$/), got ${JSON.stringify(run.stdout)}`,
	);
}

/**
 * THE SHAPE ci.yml ACTUALLY CHECKS OUT, built for real: a depth-1 fetch of the merge
 * commit into an empty repository. MEASURED: such a checkout carries NEITHER parent
 * (`HEAD^1` and `HEAD^2` both absent), and only the `--depth=2` re-fetch of HEAD that
 * ci.yml:1171 runs supplies them - so this case fails if that fetch is deleted, which
 * the full-clone merge case cannot see (round 1, R1-3).
 */
function buildDepthOneMergeCheckout(root, remote, mergeSha) {
	const dir = join(root, "depth-one");
	mkdirSync(dir, { recursive: true });
	controlGit(dir, "init", "-q", "-b", "merge");
	controlGit(dir, "remote", "add", "origin", remote);
	controlGit(dir, "fetch", "-q", "--no-tags", "--depth=1", "origin", mergeSha);
	controlGit(dir, "update-ref", "refs/heads/merge", "FETCH_HEAD");
	return dir;
}

/** `resolveAsksControl()` asked IN `dir`, with its provenance lines captured. */
function resolveControlIn(dir, env = {}) {
	const saved = {
		cwd: process.cwd(),
		override: process.env.ASKS_CONTROL_OVERRIDE,
		noFetch: process.env.ASKS_CONTROL_NO_FETCH,
		allowFetch: process.env.ASKS_CONTROL_ALLOW_FETCH,
		log: console.log,
		error: console.error,
	};
	const stdout = [];
	const stderr = [];
	console.log = (...args) => stdout.push(args.join(" "));
	console.error = (...args) => stderr.push(args.join(" "));
	try {
		Reflect.deleteProperty(process.env, "ASKS_CONTROL_OVERRIDE");
		process.env.ASKS_CONTROL_NO_FETCH = "1";
		Reflect.deleteProperty(process.env, "ASKS_CONTROL_ALLOW_FETCH");
		// An explicit `undefined` means "unset": assigning it would store the string
		// "undefined", which is truthy and would silently disable the fetch branch.
		for (const [key, value] of Object.entries(env)) {
			if (value === undefined) Reflect.deleteProperty(process.env, key);
			else process.env[key] = value;
		}
		process.chdir(dir);
		const value = resolveAsksControl();
		return {
			value,
			stdout: stdout.join("\n"),
			stderr: stderr.join("\n"),
			logs: [...stdout, ...stderr],
		};
	} finally {
		console.log = saved.log;
		console.error = saved.error;
		process.chdir(saved.cwd);
		for (const [key, value] of [
			["ASKS_CONTROL_OVERRIDE", saved.override],
			["ASKS_CONTROL_NO_FETCH", saved.noFetch],
			["ASKS_CONTROL_ALLOW_FETCH", saved.allowFetch],
		]) {
			if (value === undefined) Reflect.deleteProperty(process.env, key);
			else process.env[key] = value;
		}
	}
}

test("the control resolver probes, fetches once, and names the branch it took", () => {
	const root = mkdtempSync(
		join(process.env.LOCAL_OPERATOR_SCRATCHPAD || tmpdir(), "asks-control-"),
	);
	try {
		/*
		 * 1. THE SHAPE CI ACTUALLY CHECKS OUT: GitHub's merge ref at depth 1. The
		 * first parent IS main as of that run, so that - not a fetch, and certainly
		 * not `origin/main` on a fork PR's remote - is the base it must use.
		 */
		const merged = buildControlRepo(join(root, "merge"), { merge: true });
		const expectedParent = controlGit(merged.work, "rev-parse", "HEAD^1");
		const fromMergeRef = resolveControlIn(merged.work);
		assert.equal(fromMergeRef.value, expectedParent);
		assert.match(
			fromMergeRef.stderr,
			new RegExp(`merge ref's first parent ${expectedParent}`),
		);
		assertQuietStdout("merge-ref checkout", fromMergeRef);

		/*
		 * 1b. THE SAME SHAPE AS THE DEPTH-1 CHECKOUT CI REALLY MAKES: `HEAD^1` is
		 * absent, so the resolver must NOT invent a base - it degrades to the pin and
		 * says so. Without this case the merge-parent assertion above proves only that
		 * a full clone can read its own parent, which is not the property CI relies on.
		 */
		const depthOne = buildDepthOneMergeCheckout(
			root,
			merged.work,
			controlGit(merged.work, "rev-parse", "HEAD"),
		);
		assert.equal(
			tryGit(depthOne, "rev-parse", "--verify", "--quiet", "HEAD^1^{commit}"),
			"",
			"the depth-1 shape must really lack HEAD^1, or the case below proves nothing",
		);
		const dampened = resolveControlIn(depthOne);
		assert.equal(dampened.value, ASKS_CONTROL_PINNED);
		assert.match(dampened.stderr, /DEGRADED/);
		assertQuietStdout("depth-1 merge-ref checkout", dampened);

		/*
		 * 1c. AND THE `--depth=2` FETCH ci.yml RUNS IS WHAT MAKES THE BRANCH WORK: delete
		 * that line from the workflow and the assertion below is the one that fails.
		 */
		controlGit(
			depthOne,
			"fetch",
			"-q",
			"--no-tags",
			"--depth=2",
			"origin",
			controlGit(depthOne, "rev-parse", "HEAD"),
		);
		const deepened = resolveControlIn(depthOne);
		assert.equal(deepened.value, expectedParent);
		assert.match(deepened.stderr, /merge ref's first parent/);
		assertQuietStdout("deepened merge-ref checkout", deepened);

		/* 2. A developer clone that HAS the ref keeps the merge-base answer. */
		const full = buildControlRepo(join(root, "full"), { keepOriginMain: true });
		const expectedBase = controlGit(full.work, "rev-parse", "origin/main");
		const fromFull = resolveControlIn(full.work);
		assert.equal(fromFull.value, expectedBase);
		assert.match(
			fromFull.stderr,
			new RegExp(`merge base of origin/main and HEAD \\(${expectedBase}\\)`),
		);
		assertQuietStdout("developer clone", fromFull);

		/*
		 * 3. OFFLINE AND UNDEGRADED BY DEFAULT: no `origin/main`, no merge parent, no
		 * fetch allowed. It must still answer, and it must SAY it degraded - the
		 * silence is the defect this test exists for.
		 */
		const offline = buildControlRepo(join(root, "offline"));
		const degraded = resolveControlIn(offline.work);
		assert.equal(degraded.value, ASKS_CONTROL_PINNED);
		assert.match(degraded.stderr, /DEGRADED/);
		assert.ok(
			degraded.stderr.includes(ASKS_CONTROL_PINNED),
			"the degraded line must name the revision it is comparing against",
		);
		assertQuietStdout("offline tree", degraded);

		/*
		 * 4. ONE BOUNDED FETCH MAKES THE COMPARISON REAL when the ref is absent but
		 * reachable - and it must leave the repository as it found it. Asked against a
		 * local remote, so no test reaches the network.
		 */
		const fetchable = buildControlRepo(join(root, "fetchable"));
		/* A sentinel proves `--no-write-fetch-head`: a real fetch would replace it. */
		const fetchHead = join(fetchable.work, ".git", "FETCH_HEAD");
		writeFileSync(fetchHead, "sentinel\n");
		const fetched = resolveControlIn(fetchable.work, {
			ASKS_CONTROL_ALLOW_FETCH: "1",
			ASKS_CONTROL_NO_FETCH: undefined,
		});
		assert.equal(
			fetched.value,
			controlGit(fetchable.work, "rev-parse", ASKS_CONTROL_FETCH_REF),
		);
		assert.match(fetched.stderr, /fetched it once/);
		assertQuietStdout("fetch branch", fetched);
		/*
		 * THE FETCH MUST NOT TOUCH WHAT A DEVELOPER READS (round 1, R1-4): no
		 * remote-tracking ref written, no `FETCH_HEAD` replaced, and NO SHALLOW MARK -
		 * `--depth=1` into a full clone writes `.git/shallow`, and that file outlives
		 * the run, which is the mutation the private ref alone does not fix.
		 */
		assert.equal(
			tryGit(
				fetchable.work,
				"rev-parse",
				"--verify",
				"--quiet",
				"refs/remotes/origin/main",
			),
			"",
			"the fallback fetch must not write the developer's remote-tracking ref",
		);
		assert.equal(readFileSync(fetchHead, "utf8"), "sentinel\n");
		assert.equal(
			existsSync(join(fetchable.work, ".git", "shallow")),
			false,
			"a full clone must not be shallow-marked by the fallback fetch",
		);

		/*
		 * 5. THE BRANCH THIS WORKFLOW ACTUALLY TAKES (round 1, R1-2). ci.yml:1179 always
		 * passes `ASKS_CONTROL_OVERRIDE` after refusing outright when `HEAD^1` is
		 * missing, so on the model-case step the override - not the merge parent - is
		 * what a real run resolves, and no test drove it. It must be returned VERBATIM
		 * and BEFORE any probe: this clone HAS `origin/main`, so a resolver that probed
		 * first would answer the merge base, and a value git cannot resolve proves no
		 * validation rewrote it on the way out.
		 */
		const overridden = resolveControlIn(full.work, {
			ASKS_CONTROL_OVERRIDE: "refs/heads/never-probed-by-the-resolver",
		});
		assert.equal(overridden.value, "refs/heads/never-probed-by-the-resolver");
		assertQuietStdout("override branch", overridden);
		assert.doesNotMatch(
			overridden.logs.join("\n"),
			/merge base of origin\/main/,
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a control revision that is not in the clone fails with the reason, not with git's fatal", () => {
	const root = mkdtempSync(
		join(
			process.env.LOCAL_OPERATOR_SCRATCHPAD || tmpdir(),
			"asks-control-missing-",
		),
	);
	const saved = process.cwd();
	try {
		const { work } = buildControlRepo(root);
		process.chdir(work);
		// The probe answers ABSENCE as a value: exit 1, no output, no exception.
		assert.equal(probeCommit("1111111111111111111111111111111111111111"), null);
		assert.match(probeCommit("HEAD") || "", /^[0-9a-f]{40}$/);
		assert.equal(assertControlPresent("HEAD"), "HEAD");
		assert.throws(
			() => assertControlPresent(ASKS_CONTROL_PINNED),
			/asks-app-regression: the control revision 2461cfa3.* is not in this clone.*ASKS_CONTROL_OVERRIDE/s,
		);
	} finally {
		process.chdir(saved);
		rmSync(root, { recursive: true, force: true });
	}
});

/*
 * A `git` THAT CANNOT BE LAUNCHED IS NOT AN ABSENT REVISION (review NIT R1-6). Every
 * answer this resolver gives comes from git, so before this the spawn failure read as
 * "this clone has none of these refs": the degraded line blamed the clone's refs, and
 * `assertControlPresent` would have blamed the control revision. Both send a reader to
 * the wrong fix. Driven with an empty PATH so the failure is the real one, not a stub.
 */
test("a git that cannot be launched is named, not reported as an absent revision", () => {
	const root = mkdtempSync(
		join(
			process.env.LOCAL_OPERATOR_SCRATCHPAD || tmpdir(),
			"asks-control-no-git-",
		),
	);
	try {
		const emptyBin = join(root, "empty-bin");
		mkdirSync(emptyBin);
		const child = spawnSync(
			process.execPath,
			[
				"--input-type=module",
				"-e",
				`const module = ${JSON.stringify(new URL("./asks-app-regression.mjs", import.meta.url).href)};
try {
	const imported = await import(module);
	try {
		imported.probeCommit("HEAD");
		console.log("PROBED");
	} catch (error) {
		console.log("PROBE:" + error.message);
	}
} catch (error) {
	console.log("IMPORT:" + error.message);
}`,
			],
			{
				cwd: root,
				encoding: "utf8",
				env: {
					...process.env,
					PATH: emptyBin,
					GIT_CONFIG_SYSTEM: "/dev/null",
					GIT_TERMINAL_PROMPT: "0",
				},
			},
		);
		assert.equal(child.status, 0, child.stderr);
		assert.doesNotMatch(
			child.stdout,
			/PROBED/,
			"an unlaunchable git must never answer as if the revision were absent",
		);
		assert.match(
			child.stdout,
			/could not run git to probe (origin\/main|HEAD)/,
			`the failure must name git, got ${JSON.stringify(child.stdout)}`,
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("controlElectronPlan: a lockfile-differing control reuses the same-version candidate binary, else runs only Electron's installer", () => {
	/*
	 * PR #1821 (CI run 42710783768): the control's `--ignore-scripts` install left
	 * Electron without dist/path.txt. Same version -> the candidate's binary via
	 * the control leg's own env; different -> Electron's installer, nothing else.
	 */
	const same = controlElectronPlan({
		controlVersion: "45.1.0",
		candidateVersion: "45.1.0",
		candidateDist: "/cand/node_modules/electron/dist",
	});
	assert.equal(same.action, "reuse-candidate-binary");
	assert.deepEqual(same.env, {
		ELECTRON_OVERRIDE_DIST_PATH: "/cand/node_modules/electron/dist",
	});
	assert.equal(
		same.installer,
		undefined,
		"same version never runs an installer",
	);

	const differ = controlElectronPlan({
		controlVersion: "44.3.0",
		candidateVersion: "45.1.0",
		candidateDist: "/cand/node_modules/electron/dist",
	});
	assert.equal(differ.action, "run-electron-installer");
	assert.deepEqual(differ.installer, ["node_modules/electron/install.js"]);
	assert.deepEqual(
		differ.env,
		{},
		"a differing control never borrows the candidate binary",
	);
	assert.ok(
		differ.describe.includes("44.3.0") && differ.describe.includes("45.1.0"),
		differ.describe,
	);
});

test("control archive ships patches/ only when the control revision has it", () => {
	// A lock-changing PR installs the control from its own lockfile, and pnpm
	// aborts on a patchedDependencies file missing from the archived tree.
	const withPatches = controlArchivePaths((path) => path === "patches");
	assert.ok(withPatches.includes("patches"));
	assert.ok(withPatches.includes("pnpm-lock.yaml"));
	// A revision predating patches/ must not pass it, or `git archive` fails.
	const without = controlArchivePaths(() => false);
	assert.ok(!without.includes("patches"));
	assert.deepEqual(
		withPatches.filter((path) => path !== "patches"),
		without,
	);
});

test("the asks-scroll control's negative wheel reading is gated on a pre-#1901 control", () => {
	/*
	 * #1901 (merge e6122214, first parent 789b013d) put the fix on main, so the
	 * merge-base control of any later PR is post-fix and cannot show the defect.
	 * Driven against real git history: the last pre-fix main is pre-fix, the merge is not.
	 */
	const has = (rev) =>
		spawnSync("git", ["cat-file", "-e", `${rev}^{commit}`]).status === 0;
	if (!has("e6122214503b9fc52841e119c060eabb7650391b")) return; // shallow clone
	assert.equal(
		controlPredatesAskScrollFix("e6122214503b9fc52841e119c060eabb7650391b"),
		false,
		"the #1901 merge carries the fix",
	);
	if (has("789b013d6220cdd65b1f9cb86c9e3a70eeb524a4"))
		assert.equal(
			controlPredatesAskScrollFix("789b013d6220cdd65b1f9cb86c9e3a70eeb524a4"),
			true,
			"main before #1901 is the defect the control must show",
		);
	assert.throws(
		() =>
			controlPredatesAskScrollFix("0000000000000000000000000000000000000000"),
		"an unknown revision must fail, not silently skip the assertion",
	);
});

test("the pre-#1901 verdict survives a leg with no repository (CI failure of run 43673011929)", () => {
	/*
	 * The legs run in the control's extracted tree, which has no .git: asking git
	 * there exits 128. RED shape = the old in-leg `git grep`; GREEN = parent decides,
	 * leg reads env. The repo is built here in CI's clone shape (depth-1 fetch of a
	 * merge commit, then depth-2 fetch) so the parent-side predicate is exercised too.
	 */
	const root = mkdtempSync(join(tmpdir(), "asks-clone-shape-"));
	const run = (cwd, ...args) =>
		execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
	try {
		const up = join(root, "up");
		mkdirSync(join(up, "src"), { recursive: true });
		run(up, "init", "-q");
		run(up, "config", "user.email", "a@b");
		run(up, "config", "user.name", "a");
		run(up, "config", "uploadpack.allowAnySHA1InWant", "true");
		writeFileSync(join(up, "src/a"), "plain");
		run(up, "add", ".");
		run(up, "commit", "-qm", "base");
		run(up, "checkout", "-qb", "pr");
		writeFileSync(join(up, "src/b"), "data-lo-ask-list");
		run(up, "add", ".");
		run(up, "commit", "-qm", "pr");
		run(up, "checkout", "-q", "-");
		writeFileSync(join(up, "src/c"), "main moves");
		run(up, "add", ".");
		run(up, "commit", "-qm", "main2");
		run(up, "merge", "-q", "--no-ff", "pr", "-m", "merge");
		const merge = run(up, "rev-parse", "HEAD");
		const clone = join(root, "clone");
		mkdirSync(clone);
		run(clone, "init", "-q");
		run(clone, "remote", "add", "origin", `file://${up}`);
		run(clone, "fetch", "-q", "--no-tags", "--depth=1", "origin", merge);
		run(clone, "checkout", "-q", "FETCH_HEAD");
		run(clone, "fetch", "-q", "--no-tags", "--depth=2", "origin", merge);
		const control = run(clone, "rev-parse", "HEAD^1");
		// Parent side: works in the CI clone shape (main2 has no marker = pre-fix).
		assert.equal(controlPredatesAskScrollFix(control, clone), true);
		assert.equal(controlPredatesAskScrollFix(merge, clone), false);
		// A leg's cwd has no repository: the old in-leg predicate must name git's failure...
		const bare = join(root, "extracted");
		mkdirSync(bare);
		assert.throws(
			() => controlPredatesAskScrollFix(control, bare),
			/exit 128.*not a git repository/s,
		);
		// ...and the leg reads the parent's verdict instead.
		assert.equal(
			controlPredatesFixFromEnv({ ASKS_CONTROL_PREDATES_FIX: "1" }),
			true,
		);
		assert.equal(
			controlPredatesFixFromEnv({ ASKS_CONTROL_PREDATES_FIX: "0" }),
			false,
		);
		assert.throws(() => controlPredatesFixFromEnv({}), /must be "1" or "0"/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("asks-scroll control claims: a pre-fix control keeps every defect claim, a post-fix control none (CI attempt 2, run 43679800429)", () => {
	/* RED shape = gating only the wheel claim: body/stickyTop/chromeTab still ran post-fix. */
	assert.deepEqual(askScrollControlClaims(true), {
		wheel: true,
		body: true,
		stickyTop: true,
		chromeTab: true,
	});
	assert.deepEqual(askScrollControlClaims(false), {
		wheel: false,
		body: false,
		stickyTop: false,
		chromeTab: false,
	});
	assert.throws(() => askScrollControlClaims(undefined));
	/* The verdict block must route every control assertion through the table. */
	const src = readFileSync(
		new URL("./asks-app-regression.mjs", import.meta.url),
		"utf8",
	);
	const block = src.slice(src.indexOf('} else if (kind === "control")'));
	for (const claim of ["body", "stickyTop", "chromeTab"])
		assert(
			block.includes(`if (controlClaims.${claim})`),
			`control claim ${claim} is not gated`,
		);
});
