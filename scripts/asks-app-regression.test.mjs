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
	ASK_BAR_ZOOM_FIT_BASELINE,
	CASES,
	CONTROL_BUILD_NODE_ARGS,
	CONTROL_REUSE_PARTS,
	DIAGNOSTIC_COVER_ATTR,
	DIAGNOSTIC_COVER_VALUE,
	MODERN_ASK_SCROLL_WINDOW_SIZE,
	askScrollControlClaims,
	assertControlPresent,
	assertModernAskBarFooter,
	assertModernAskScrollViewportProof,
	attachMainWindowZoomBridge,
	buildFocusedTargetReadExpression,
	caseDriverArgv,
	controlArchivePaths,
	controlElectronPlan,
	controlPredatesAskScrollFix,
	controlPredatesFixFromEnv,
	controlReusePlan,
	describeMainPreloadReuse,
	describePressRead,
	evaluateFocusedTargetPredicate,
	legHasAskBarFromEnv,
	pressWhenActionable,
	probeCommit,
	promisedFramesFor,
	railCloseAssertion,
	railCloseReading,
	resolveAsksControl,
	revisionHasAskBar,
	runModernAskScrollViewportDiagnostic,
	sanitizeDiagnosticFrameLabel,
	selectNearestZoomStep,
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
			env:
				leg === "control"
					? { ASKS_CONTROL_HAS_ASK_BAR: "0" }
					: { ASKS_CANDIDATE_HAS_ASK_BAR: "0" },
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
		const checkDrivePromises = (fn, frameTable, scopeLabel) => {
			for (const leg of legs) {
				const promised = frameTable[leg];
				assert(
					Array.isArray(promised) && promised.length > 0,
					`${scopeLabel} promises no frames for the ${leg} leg`,
				);
				for (const label of promised)
					assert.equal(
						typeof label,
						"string",
						`${scopeLabel} promises a non-string frame`,
					);
				assert(
					!promised.includes("acceptance"),
					`${scopeLabel} must not promise the acceptance row: the runner pushes it, so promising it would make the runner's own check circular`,
				);
			}
			for (const label of frameTable.control ?? [])
				assert(
					frameTable.candidate.includes(label),
					`${scopeLabel} promises the control leg a frame (${label}) the candidate does not take, so the two legs are not the same drive`,
				);
			const drive = fn
				.toString()
				.replace(/\/\*[\s\S]*?\*\//g, "")
				.replace(/^\s*\/\/.*$/gm, "");
			const captured = (text) =>
				[...text.matchAll(/frame\("([^"]+)"\)|closed\("([^"]+)"/g)].map(
					(match) => match[1] ?? match[2],
				);
			const gate = drive.indexOf('kind === "candidate"');
			const shared = gate === -1 ? drive : drive.slice(0, gate);
			for (const label of captured(shared)) {
				const missing = legs.filter((leg) => !frameTable[leg].includes(label));
				assert.equal(
					missing.length,
					0,
					`${scopeLabel}: a shared step captures ${JSON.stringify(label)} without promising it to ${missing.join(" and ")}`,
				);
			}
			if (gate !== -1)
				for (const label of captured(drive.slice(gate)))
					assert(
						frameTable.candidate.includes(label),
						`${scopeLabel} captures ${JSON.stringify(label)} in a candidate-only step without promising it`,
					);
		};
		if (scenario.modernDrive) {
			checkDrivePromises(
				scenario.drive,
				scenario.surfaceFrames
					? scenario.surfaceFrames.drawer
					: scenario.frames,
				`${name}[drawer]`,
			);
			checkDrivePromises(
				scenario.modernDrive,
				scenario.surfaceFrames
					? scenario.surfaceFrames["ask-bar"]
					: scenario.frames,
				`${name}[ask-bar]`,
			);
		} else {
			checkDrivePromises(scenario.drive, scenario.frames, name);
		}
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
		fixture.setMode("long");
		const longAggregate = await (
			await fetch(`${fixture.url}/v1/desktop/asks`, { headers })
		).json();
		assert.equal(
			longAggregate.result.asks[0]?.ask_id,
			"ci-ask-long",
			"long mode must serve ci-ask-long on GET /v1/desktop/asks consistently with SSE",
		);
		assert.equal(longAggregate.result.asks[0]?.questions.length, 4);
		const longSession = await (
			await fetch(`${fixture.url}/v1/desktop/sessions/${ASK_SESSION_IDS[0]}`, {
				headers,
			})
		).json();
		assert.equal(
			longSession.result.payload.frontend.snapshot.asks[0]?.ask_id,
			"ci-ask-long",
			"long mode must serve ci-ask-long on GET /v1/desktop/sessions/:id consistently with SSE",
		);
		assert.equal(
			(
				await fetch(
					`${fixture.url}/v1/desktop/sessions/${ASK_SESSION_IDS[0]}/answers`,
					{ method: "POST", headers },
				)
			).status,
			405,
			"answer writes stay forbidden on the read-only synthetic fixture",
		);
	} finally {
		await fixture.close();
	}
});
test("handoff fixture admits one title read and public prices via the desktop wire, never a row write or provider mutation", async (t) => {
	// Use main's real serializer: the renderer bridge object is NOT the HTTP
	// body. The distinction matters for both radient.request and read tokens.
	const { build } = await import("esbuild");
	const bundle = await build({
		entryPoints: [join(REPO, "src/shared/desktop-contract.ts")],
		bundle: true,
		platform: "node",
		format: "esm",
		write: false,
	});
	const { desktopEndpoint, desktopRequestSchema } = await import(
		`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
	);
	const endpoint = (op) => desktopEndpoint(desktopRequestSchema.parse(op));
	const root = mkdtempSync(
		join(process.env.LOCAL_OPERATOR_SCRATCHPAD || tmpdir(), "asks-handoff-"),
	);
	const token = "synthetic-handoff-token";
	const headers = { Authorization: `Bearer ${token}` };
	const fixture = await startAsksAppFixture({
		root,
		port: 0,
		token,
		handoff: true,
	});
	try {
		const ask = askFixture();
		const first = fixture.publishHandoff(ask, "live");
		const base = `${fixture.url}/v1/desktop`;
		const session = `${base}/sessions/${ask.session_id}`;
		const url = `${base}/notifications`;
		const get = async (path) => {
			const res = await fetch(path, { headers });
			assert.equal(res.status, 200);
			return (await res.json()).result;
		};
		const history = (await get(session)).payload.history;
		assert.equal(history.entries.length, 1);
		const [prior] = history.entries;
		assert.equal(prior.type, "message");
		assert.equal(prior.payload.role, "user");
		assert.equal(prior.payload.content[0].type, "text");
		assert(prior.payload.content[0].text.trim());
		assert.deepEqual(
			(await get(`${session}/history`)).entries,
			history.entries,
		);
		const listUrl =
			fixture.url +
			endpoint({
				op: "notifications.list",
				state: "unread",
				limit: 100,
				includeSessionCounts: true,
			}).path;
		const list = await get(listUrl);
		const listRequest = fixture.requests.at(-1);
		const counts = await get(`${url}/count`);
		const id = `ask:${ask.session_id}:${ask.ask_id}`;
		assert.equal(list.waiting.length, 1);
		const [row] = list.waiting;
		assert.equal(row.id, id);
		assert.equal(row.ask.status, "open");
		assert.equal(row.actions.answer, true);
		assert.equal(row.read, false);
		assert.equal(row.read_via, null);
		assert.equal(listRequest.notificationState, "unread");
		assert.deepEqual(listRequest.notificationWaiting, [
			{ id, revision: 1, read: false },
		]);
		assert.deepEqual(list.observed, [{ id, revision: row.revision }]);
		for (const snapshot of [list, counts]) {
			assert.equal(snapshot.waiting_count, 1);
			assert.equal(snapshot.waiting_unread_count, 1);
			assert.equal(snapshot.unread_count, 0);
			assert.equal(snapshot.high_water, row.seq);
		}
		const detail = await get(`${url}/${encodeURIComponent(id)}`);
		assert.deepEqual(detail.item, row);
		assert.deepEqual(detail.asks, [ask]);
		const send = (host, { path, method, body }) =>
			fetch(host.url + path, { headers, method, body: JSON.stringify(body) });
		const read = endpoint({
			op: "notifications.read",
			verb: "read",
			target: { items: list.observed },
		});
		const seen = { id, revision: 1 };
		assert.deepEqual(read.body, { op: "read", ids: [seen] });
		assert.throws(() => fixture.expectHandoffRead(ask, 2));
		fixture.expectHandoffRead(ask, row.revision);
		assert.throws(() => fixture.expectHandoffRead(ask, row.revision));
		const accepted = await send(fixture, read);
		assert.equal(accepted.status, 200);
		assert.deepEqual(fixture.requests.at(-1).acceptedHandoffDetailRead, seen);
		assert.deepEqual((await accepted.json()).result, {
			...counts,
			waiting_unread_count: 0,
			high_water: counts.high_water + 1,
			changed: [id],
			skipped: [],
		});
		assert.equal((await send(fixture, read)).status, 405);
		assert.throws(() => fixture.expectHandoffRead(ask, row.revision));
		const after = await get(`${url}/${encodeURIComponent(id)}`);
		assert.equal(after.item.read, true);
		assert.equal(after.item.read_via, "explicit");
		assert.deepEqual(after.asks, [ask]);
		assert.deepEqual((await get(listUrl)).waiting, [after.item]);
		const next = fixture.publishHandoff(null, "replace");
		assert.equal(
			next.sequence,
			first.sequence + 1,
			"PATCH broke SSE continuity",
		);
		assert.equal((await get(`${url}/count`)).waiting_count, 0);
		assert.deepEqual((await get(listUrl)).waiting, []);

		const prices = endpoint({
			op: "radient.request",
			control: { operation: "prices" },
		});
		assert.deepEqual(prices.body, { operation: "prices" });
		const publicRead = await send(fixture, prices);
		assert.equal(publicRead.status, 200);
		assert.equal(fixture.requests.at(-1).acceptedHandoffRead, "prices");
		assert.deepEqual((await publicRead.json()).result.data.result, {
			default_new_credits: 0,
			default_registration_credits: 0,
		});
		for (const body of [
			{},
			{ control: prices.body },
			{ ...prices.body, payload: {} },
			{ ...prices.body, confirmed: true },
			{ ...prices.body, request_id: "synthetic" },
			{ operation: "quota.notice" },
			{ operation: "credits", tenant_id: "fixture" },
			{ operation: "provision", request_id: "synthetic" },
			{ operation: "signup.resend", request_id: "synthetic" },
		]) {
			assert.equal((await send(fixture, { ...prices, body })).status, 405);
			assert.equal(fixture.requests.at(-1).acceptedHandoffRead, undefined);
		}
		const signedOut = await send(fixture, {
			...prices,
			body: { operation: "account" },
		});
		assert.equal(signedOut.status, 409);
		assert.equal((await signedOut.json()).detail.code, "radient_no_credential");
		assert.equal(fixture.requests.at(-1).acceptedHandoffRead, undefined);
		for (const path of [`${session}/answers`, `${url}/watch`]) {
			const res = await fetch(path, { method: "POST", headers, body: "{}" });
			assert.equal(res.status, 405);
		}
		assert(!fixture.requests.some((r) => r.acceptedHandoffAnswer));

		// A forbidden attempt closes that leg's opportunity to arm or retry.
		// Use a fresh isolated leg for each negative so the failure is specific.
		for (const [name, body] of [
			["row shortcut without title press", null],
			["wrong revision", { op: "read", ids: [{ id, revision: 2 }] }],
			["wrong notification", { op: "read", ids: [{ ...seen, id: "other" }] }],
			["extra operation", { ...read.body, confirmed: true }],
			["wrong verb", { ...read.body, op: "dismiss" }],
			["bulk", { ...read.body, ids: [seen, seen] }],
		]) {
			await t.test(name, async () => {
				const legRoot = mkdtempSync(join(root, "refusal-"));
				const leg = await startAsksAppFixture({
					root: legRoot,
					port: 0,
					token,
					handoff: true,
				});
				try {
					leg.publishHandoff(ask, "live");
					if (body) leg.expectHandoffRead(ask, row.revision);
					const rejected = await send(leg, {
						...read,
						body: body ?? read.body,
					});
					assert.equal(rejected.status, body ? 422 : 405);
					assert.throws(() => leg.expectHandoffRead(ask, row.revision));
					assert.equal((await send(leg, read)).status, 405);
					assert(!leg.requests.some((r) => r.acceptedHandoffDetailRead));
					const rows = await get(leg.url + read.path);
					assert.deepEqual(rows.waiting, [row]);
				} finally {
					await leg.close();
				}
			});
		}
	} finally {
		await fixture.close();
		rmSync(root, { recursive: true, force: true });
	}
});
test("real loopback fixture holds authenticated /v1/desktop/asks in loading, flushes on transition, suppresses loading SSE snapshots, and closes cleanly", async () => {
	const root = mkdtempSync(
		join(process.env.LOCAL_OPERATOR_SCRATCHPAD || tmpdir(), "asks-loading-"),
	);
	const token = "synthetic-loading-token";
	const headers = { Authorization: `Bearer ${token}` };
	const waitMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
	const fixture = await startAsksAppFixture({ root, port: 0, token });
	try {
		const postState = async (mode) => {
			const res = await fetch(`${fixture.url}/__fixture/state`, {
				method: "POST",
				headers: { ...headers, "Content-Type": "application/json" },
				body: JSON.stringify({ mode }),
			});
			assert.equal(res.status, 200);
		};

		// 1. Entering loading holds authenticated GET /v1/desktop/asks while unauthenticated reads (401) and forbidden writes (405) still answer immediately.
		fixture.setMode("loading");
		assert.equal(
			(await fetch(`${fixture.url}/v1/desktop/asks`)).status,
			401,
			"unauthenticated /v1/desktop/asks must still return 401 immediately during loading",
		);
		assert.equal(
			(
				await fetch(`${fixture.url}/v1/desktop/asks`, {
					method: "POST",
					headers,
				})
			).status,
			405,
			"non-GET writes must still return 405 immediately during loading",
		);

		// Open SSE stream during loading: must send `open`, NOT `snapshot`, and repeated setMode("loading") must NOT publish a snapshot.
		const sseRes = await fetch(
			`${fixture.url}/v1/desktop/sessions/${ASK_SESSION_IDS[0]}/events`,
			{ headers },
		);
		const sseReader = sseRes.body.getReader();
		const firstChunk = new TextDecoder().decode((await sseReader.read()).value);
		assert(
			firstChunk.includes('"type":"open"'),
			"SSE must still emit open during loading",
		);
		assert(
			!firstChunk.includes('"type":"snapshot"'),
			"SSE must withhold snapshot during loading",
		);
		fixture.setMode("loading");
		const nextSseRead = sseReader.read();
		const loadingSseRace = await Promise.race([
			nextSseRead.then((r) => ({
				kind: "chunk",
				text: new TextDecoder().decode(r.value),
			})),
			waitMs(120).then(() => ({ kind: "pending" })),
		]);
		assert.equal(
			loadingSseRace.kind,
			"pending",
			`setMode("loading") must not publish SSE snapshots (got ${JSON.stringify(loadingSseRace)})`,
		);

		// 2. Authenticated GET /v1/desktop/asks stays pending in loading, then flushes immediately on HTTP POST /__fixture/state -> populated.
		const pendingPopulated = fetch(`${fixture.url}/v1/desktop/asks`, {
			headers,
		});
		const stayedPending = await Promise.race([
			pendingPopulated.then(() => "resolved"),
			waitMs(120).then(() => "pending"),
		]);
		assert.equal(
			stayedPending,
			"pending",
			"GET /v1/desktop/asks must stay pending while fixture mode is loading",
		);
		await postState("populated");
		const populatedRes = await pendingPopulated;
		assert.equal(populatedRes.status, 200);
		const populatedBody = await populatedRes.json();
		assert.deepEqual(
			populatedBody.result.asks.map((row) => row.ask_id),
			["ci-ask"],
			"transitioning loading -> populated via POST /__fixture/state must flush ci-ask",
		);
		// SSE stream must also receive the snapshot after leaving loading.
		const afterPopulatedChunk = new TextDecoder().decode(
			(await nextSseRead).value,
		);
		assert(
			afterPopulatedChunk.includes('"type":"snapshot"'),
			"leaving loading must publish SSE snapshot to held streams",
		);
		await sseReader.cancel();

		// 3. Direct setMode transitions flush held requests with exact mode responses (empty, error, unsupported, long).
		for (const [nextMode, check] of [
			[
				"empty",
				async (res) => {
					assert.equal(res.status, 200);
					assert.deepEqual((await res.json()).result.asks, []);
				},
			],
			[
				"error",
				async (res) => {
					assert.equal(res.status, 503);
				},
			],
			[
				"unsupported",
				async (res) => {
					assert.equal(res.status, 404);
				},
			],
			[
				"long",
				async (res) => {
					assert.equal(res.status, 200);
					assert.deepEqual(
						(await res.json()).result.asks.map((row) => row.ask_id),
						["ci-ask-long"],
					);
				},
			],
		]) {
			await postState("loading");
			const held = fetch(`${fixture.url}/v1/desktop/asks`, { headers });
			assert.equal(
				await Promise.race([
					held.then(() => "resolved"),
					waitMs(80).then(() => "pending"),
				]),
				"pending",
				`GET /v1/desktop/asks must stay pending before loading -> ${nextMode}`,
			);
			fixture.setMode(nextMode);
			await check(await held);
		}

		// 4. Aborted client request during loading disposes cleanly via response `close` without breaking subsequent flushes.
		fixture.setMode("loading");
		const abortController = new AbortController();
		const abortedFetch = fetch(`${fixture.url}/v1/desktop/asks`, {
			headers,
			signal: abortController.signal,
		});
		const survivingFetch = fetch(`${fixture.url}/v1/desktop/asks`, { headers });
		await waitMs(60);
		abortController.abort();
		await assert.rejects(() => abortedFetch, /AbortError|aborted/i);
		await waitMs(40);
		await postState("populated");
		const survivingRes = await survivingFetch;
		assert.equal(survivingRes.status, 200);
		assert.deepEqual(
			(await survivingRes.json()).result.asks.map((row) => row.ask_id),
			["ci-ask"],
		);

		// 5. Existing `slow` mode still holds before answering and disposes cleanly on close.
		fixture.setMode("slow");
		const slowController = new AbortController();
		const slowFetch = fetch(`${fixture.url}/v1/desktop/asks`, {
			headers,
			signal: slowController.signal,
		});
		assert.equal(
			await Promise.race([
				slowFetch.then(() => "resolved"),
				waitMs(150).then(() => "pending"),
			]),
			"pending",
			"slow mode must continue delaying /v1/desktop/asks",
		);
		slowController.abort();
		await assert.rejects(() => slowFetch, /AbortError|aborted/i);

		// 6. Leaving a request held in `loading` during fixture.close() tears down promptly with no leaked sockets.
		fixture.setMode("loading");
		const dangling = fetch(`${fixture.url}/v1/desktop/asks`, { headers }).catch(
			(error) => ({ rejected: error }),
		);
		await waitMs(60);
		const closeStarted = Date.now();
		await fixture.close();
		assert(
			Date.now() - closeStarted < 2000,
			"fixture.close() must dispose held loading sockets immediately",
		);
		const danglingOutcome = await dangling;
		assert(
			danglingOutcome && "rejected" in danglingOutcome,
			"dangling loading request must terminate when fixture closes",
		);
	} finally {
		await fixture.close().catch(() => {});
		rmSync(root, { recursive: true, force: true });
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

test("revisionHasAskBar routes modern Ask Bar vs historical drawer independently of #1901", () => {
	const has = (rev) =>
		spawnSync("git", ["cat-file", "-e", `${rev}^{commit}`], { cwd: REPO })
			.status === 0;
	assert.equal(
		revisionHasAskBar("HEAD", REPO),
		true,
		"HEAD carries the modern above-composer Ask Bar (data-lo-ask-bar)",
	);
	if (has("f44200f9d0dfb686ee1acc1223bcda12c9d17a27")) {
		assert.equal(
			revisionHasAskBar("f44200f9d0dfb686ee1acc1223bcda12c9d17a27", REPO),
			true,
			"f442 control carries the modern Ask Bar",
		);
		assert.equal(
			controlPredatesAskScrollFix(
				"f44200f9d0dfb686ee1acc1223bcda12c9d17a27",
				REPO,
			),
			false,
		);
	}
	if (has("e6122214503b9fc52841e119c060eabb7650391b")) {
		assert.equal(
			revisionHasAskBar("e6122214503b9fc52841e119c060eabb7650391b", REPO),
			false,
			"#1901 merge is still the historical right-slot drawer, independent of the scroll fix",
		);
		assert.equal(
			controlPredatesAskScrollFix(
				"e6122214503b9fc52841e119c060eabb7650391b",
				REPO,
			),
			false,
		);
	}
	if (has("789b013d6220cdd65b1f9cb86c9e3a70eeb524a4")) {
		assert.equal(
			revisionHasAskBar("789b013d6220cdd65b1f9cb86c9e3a70eeb524a4", REPO),
			false,
			"pre-#1901 main is the historical drawer",
		);
		assert.equal(
			controlPredatesAskScrollFix(
				"789b013d6220cdd65b1f9cb86c9e3a70eeb524a4",
				REPO,
			),
			true,
		);
	}
	if (has(ASKS_CONTROL_PINNED)) {
		assert.equal(
			revisionHasAskBar(ASKS_CONTROL_PINNED, REPO),
			false,
			"the pinned historical control is the drawer",
		);
	}
	assert.throws(
		() => revisionHasAskBar("0000000000000000000000000000000000000000", REPO),
		/revisionHasAskBar: git grep/,
	);
	const bare = mkdtempSync(
		join(process.env.LOCAL_OPERATOR_SCRATCHPAD || tmpdir(), "asks-bar-nogit-"),
	);
	try {
		assert.throws(
			() => revisionHasAskBar("HEAD", bare),
			/exit 128.*not a git repository/s,
		);
	} finally {
		rmSync(bare, { recursive: true, force: true });
	}
	assert.equal(
		legHasAskBarFromEnv("control", { ASKS_CONTROL_HAS_ASK_BAR: "1" }),
		true,
	);
	assert.equal(
		legHasAskBarFromEnv("control", { ASKS_CONTROL_HAS_ASK_BAR: "0" }),
		false,
	);
	assert.equal(
		legHasAskBarFromEnv("candidate", { ASKS_CANDIDATE_HAS_ASK_BAR: "1" }),
		true,
	);
	assert.equal(
		legHasAskBarFromEnv("candidate", { ASKS_CANDIDATE_HAS_ASK_BAR: "0" }),
		false,
	);
	assert.throws(
		() => legHasAskBarFromEnv("control", {}),
		/ASKS_CONTROL_HAS_ASK_BAR must be "1" or "0"/,
	);
	assert.throws(
		() => legHasAskBarFromEnv("candidate", {}),
		/ASKS_CANDIDATE_HAS_ASK_BAR must be "1" or "0"/,
	);
});

function stubModernAskBarContext(
	leg,
	{
		mountBar = true,
		barInertOnMinimize = true,
		escapeFocusesComposer = true,
		askBarDisplacesBrowser = false,
		leakDraftToB = false,
		preserveMinimizedAcrossSwitch = true,
		canvasAction = "launcher",
		fleetCount = 1,
		fleetMenuPollsBeforeResolved = 0,
		step9LoadingMarkPolls = 0,
		step9ForceMinimized = false,
		step9WrongHeader = false,
		step9WrongActiveSession = false,
		connectionErrorVisible = true,
		composerBottom = 888,
	} = {},
) {
	const state = {
		session: 0,
		mode: "loading",
		barMounted: false,
		barExpanded: true,
		minimizedForSession0: false,
		browserOpen: false,
		canvasHasTabs: canvasAction === "reopen",
		canvasMenuOpen: false,
		headerMenuOpen: false,
		headerMenuPolls: 0,
		step9Active: false,
		step9Polls: 0,
		seenEmptyOnSession0: false,
		otherOpen: false,
		otherDraft: "",
		composerDraftBySession: { 0: "", 1: "" },
		activeTarget: "body",
	};
	const frames = [];
	const presses = [];
	const transitions = [];
	const env =
		leg === "control"
			? { ASKS_CONTROL_HAS_ASK_BAR: "1" }
			: { ASKS_CANDIDATE_HAS_ASK_BAR: "1" };

	const syncBarMount = () => {
		if (!mountBar) {
			state.barMounted = false;
			return;
		}
		if (state.session === 0 && state.mode === "empty") {
			// Faithful to use-ask-open-policy.ts:146-148: published empty clears minimized memory.
			state.minimizedForSession0 = false;
			state.seenEmptyOnSession0 = true;
			state.barMounted = false;
			return;
		}
		if (state.session === 0 && state.mode === "populated") {
			state.barMounted = true;
			state.barExpanded =
				!(preserveMinimizedAcrossSwitch && state.minimizedForSession0) &&
				!(state.step9Active && step9ForceMinimized);
		} else if (
			state.session === 1 ||
			state.mode === "empty" ||
			state.mode === "loading"
		) {
			state.barMounted = false;
		}
	};

	const currentFleetMenuText = () => {
		if (!state.headerMenuOpen) return null;
		if (fleetCount <= 0) return "All asks";
		if (state.headerMenuPolls <= fleetMenuPollsBeforeResolved)
			return "All asks";
		return `All asks (${fleetCount})`;
	};

	const makeMockDocument = () => {
		const fleetLabel = currentFleetMenuText();
		const menuLabels = state.headerMenuOpen
			? fleetLabel
				? ["Rename conversation", "Copy ID", fleetLabel]
				: ["Rename conversation", "Copy ID"]
			: [];
		const headerTitle =
			state.step9Active && step9WrongHeader
				? "Synthetic CI session 2"
				: `Synthetic CI session ${state.session + 1}`;
		const loadingMarkPresent =
			state.mode === "loading" ||
			(state.step9Active && state.step9Polls <= step9LoadingMarkPolls);
		return {
			querySelectorAll: (selector) => {
				if (selector === '[role="menuitem"]') {
					return menuLabels.map((label) => ({ textContent: label }));
				}
				return [];
			},
			querySelector: (selector) => {
				if (selector === '[role="menuitem"][data-header-all-asks]') {
					return fleetLabel ? { textContent: fleetLabel } : null;
				}
				if (selector === '[data-tour-tag="chat-header"]') {
					return { textContent: headerTitle };
				}
				if (selector === "[data-lo-loading-mark]") {
					return loadingMarkPresent ? {} : null;
				}
				if (
					selector ===
					'[data-tour-tag="chat-column"] textarea[aria-label="Message"]'
				) {
					return {
						value:
							state.session === 1 && leakDraftToB
								? state.composerDraftBySession[0]
								: state.composerDraftBySession[state.session],
					};
				}
				if (selector === "[data-lo-ask-bar]") {
					return state.barMounted ? {} : null;
				}
				if (selector === '[data-lo-ask-bar="expanded"]') {
					return state.barMounted && state.barExpanded ? {} : null;
				}
				if (selector === '[data-lo-ask-bar="minimized"]') {
					return state.barMounted && !state.barExpanded ? {} : null;
				}
				if (
					selector === '[data-lo-ask-bar="minimized"] [data-lo-ask-bar-expand]'
				) {
					return state.barMounted && !state.barExpanded ? {} : null;
				}
				if (selector === "[data-lo-ask-bar-collapse]") {
					return state.barMounted
						? { inert: state.barExpanded ? false : barInertOnMinimize }
						: null;
				}
				if (
					selector ===
						'[data-lo-ask-bar="expanded"] [data-lo-ask-question="environment"]' ||
					selector === '[data-lo-ask-bar="expanded"] button[data-ask-option]'
				) {
					return state.barMounted && state.barExpanded ? {} : null;
				}
				if (
					selector ===
					'[data-lo-ask-bar="expanded"] textarea[data-ask-other="environment"]'
				) {
					return state.barMounted && state.barExpanded && state.otherOpen
						? { value: state.otherDraft }
						: null;
				}
				if (
					selector ===
					"[data-workspace-canvas-menu] [data-canvas-launcher-item=browser]"
				) {
					return state.canvasMenuOpen ? {} : null;
				}
				if (selector === '[data-tour-tag="chat-column"]') {
					return {
						querySelector: (inner) => {
							if (
								inner === "[data-lo-session-failure]" &&
								connectionErrorVisible &&
								state.mode === "error"
							) {
								return {
									getBoundingClientRect: () => ({ height: 20 }),
									textContent: "Reconnecting",
								};
							}
							return null;
						},
					};
				}
				return null;
			},
		};
	};

	const facts = async () => ({
		state: {
			browserPaneOpen: state.browserOpen,
			activeSessionId:
				state.step9Active && step9WrongActiveSession
					? ASK_SESSION_IDS[1]
					: ASK_SESSION_IDS[state.session],
		},
		dom: {
			ask: false,
			askBar: state.barMounted
				? {
						mode: state.barExpanded ? "expanded" : "minimized",
						expanded: state.barExpanded,
						surfaces: state.barExpanded,
						label: "Agent questions",
						tabIndex: "-1",
						collapseAriaHidden: state.barExpanded
							? null
							: barInertOnMinimize
								? "true"
								: null,
						collapseInert: state.barExpanded ? false : barInertOnMinimize,
						expandPresent: !state.barExpanded,
						minimizePresent: true,
						rect: {
							top: 640,
							bottom: 820,
							left: 24,
							right: 834,
							width: 810,
							height: 180,
						},
						bodyRect: {
							top: 676,
							bottom: 776,
							left: 24,
							right: 834,
							width: 810,
							height: 100,
						},
						primaryRect: {
							top: 784,
							bottom: 812,
							left: 740,
							right: 822,
							width: 82,
							height: 28,
						},
						primaryText: "Submit",
						primaryDisabled: true,
						scrollWidth: 810,
						clientWidth: 810,
					}
				: null,
			browserCanvas: {
				present: state.browserOpen,
				browserActive: state.browserOpen,
				rect: state.browserOpen
					? {
							top: 0,
							bottom: 900,
							left: 860,
							right: 1380,
							width: 520,
							height: 900,
						}
					: null,
			},
			focusedConnected: true,
			panes: [],
		},
	});

	const evaluate = async (expr) => {
		if (expr.includes("data-lo-composer-rail")) {
			assert.ok(state.otherDraft && state.barExpanded && state.browserOpen);
			const box = (top, bottom) => ({ top, bottom, left: 292, right: 788 });
			return {
				viewport: { width: 1380, height: 900 },
				column: box(40, 892),
				ask: box(149.625, 417.6875),
				foot: box(composerBottom - 110, composerBottom),
				input: box(composerBottom - 72, composerBottom - 38),
				rail: box(composerBottom - 36, composerBottom),
			};
		}
		if (expr.includes("data-workspace-canvas-trigger")) {
			if (state.browserOpen) return { state: "open", action: null };
			return {
				state: "closed",
				action: state.canvasHasTabs ? "reopen" : "launcher",
			};
		}
		if (expr.includes("data-ask-other") && expr.includes(".value")) {
			return state.otherOpen ? state.otherDraft : null;
		}
		if (
			expr.includes("aria-label") &&
			expr.includes("Message") &&
			expr.includes(".value")
		) {
			if (state.session === 1 && leakDraftToB)
				return state.composerDraftBySession[0];
			return state.composerDraftBySession[state.session];
		}
		if (expr.includes("isComposer")) {
			return {
				isComposer: state.activeTarget === "composer",
				tag:
					state.activeTarget === "composer"
						? "textarea"
						: state.activeTarget === "option"
							? "button"
							: "body",
				ariaLabel: state.activeTarget === "composer" ? "Message" : null,
				connected: true,
			};
		}
		if (expr.includes("button[data-ask-option]") && expr.includes(".focus()")) {
			if (!state.barMounted || !state.barExpanded) return false;
			state.activeTarget = "option";
			return true;
		}
		if (expr.includes("data-conversation-actions")) {
			return true;
		}
		if (
			expr.includes('[role="menuitem"]') &&
			expr.includes("data-header-all-asks")
		) {
			if (!state.headerMenuOpen) return { labels: [], fleetItem: null };
			const fleetLabel = currentFleetMenuText();
			return {
				labels: fleetLabel
					? ["Rename conversation", "Copy ID", fleetLabel]
					: ["Rename conversation", "Copy ID"],
				fleetItem: fleetLabel,
			};
		}
		if (expr.includes("data-lo-session-failure")) {
			if (!connectionErrorVisible || state.mode !== "error") return null;
			return {
				selector: "[data-lo-transcript-content] p",
				text: "Reconnecting",
				height: 20,
			};
		}
		return null;
	};

	const wait = async (expr, diagnose) => {
		const isMenuWait = expr.includes("data-header-all-asks");
		const isStep9Wait =
			state.step9Active && expr.includes("Synthetic CI session 1");
		const maxPolls = isMenuWait
			? Number.isFinite(fleetMenuPollsBeforeResolved)
				? Math.max(4, fleetMenuPollsBeforeResolved + 2)
				: 4
			: isStep9Wait
				? Number.isFinite(step9LoadingMarkPolls)
					? Math.max(4, step9LoadingMarkPolls + 2)
					: 4
				: 3;
		const runPredicate = new Function("document", `return Boolean(${expr});`);
		for (let attempt = 0; attempt < maxPolls; attempt++) {
			if (isMenuWait) state.headerMenuPolls++;
			if (isStep9Wait) state.step9Polls++;
			if (runPredicate(makeMockDocument())) return;
		}
		let seen = "";
		if (diagnose) {
			try {
				seen = ` - ${new Function("document", `return (${diagnose});`)(makeMockDocument())}`;
			} catch (error) {
				seen = ` - the diagnostic read itself failed: ${error.message}`;
			}
		}
		throw new Error(`Unsettled real UI: ${expr}${seen}`);
	};

	return {
		frames,
		presses,
		transitions,
		state,
		ctx: {
			kind: leg,
			env,
			cdp: {
				evaluate,
				send: async (method, params) => {
					if (method === "Input.insertText") {
						if (state.activeTarget === "other") state.otherDraft += params.text;
						else if (state.activeTarget === "composer")
							state.composerDraftBySession[state.session] += params.text;
					}
				},
			},
			wait,
			fixtureMode: async (next) => {
				transitions.push({ op: "fixtureMode", mode: next });
				state.mode = next;
				syncBarMount();
			},
			session: async (index) => {
				transitions.push({ op: "session", index });
				if (state.session !== index) {
					// Faithful to chat-page.tsx:795 + :6209: SessionPanel remounts on switch.
					state.otherOpen = false;
					state.otherDraft = "";
				}
				state.session = index;
				if (index === 0 && state.seenEmptyOnSession0) {
					state.step9Active = true;
				}
				syncBarMount();
			},
			facts,
			pressEscape: async () => {
				presses.push("escape");
				if (state.headerMenuOpen) {
					state.headerMenuOpen = false;
					state.headerMenuPolls = 0;
					return;
				}
				if (
					state.barMounted &&
					state.barExpanded &&
					state.activeTarget === "option"
				) {
					state.barExpanded = false;
					state.minimizedForSession0 = true;
					state.activeTarget = escapeFocusesComposer ? "composer" : "body";
					if (askBarDisplacesBrowser) state.browserOpen = false;
				}
			},
			press: async (selector) => {
				presses.push(selector);
				if (selector.includes('data-workspace-canvas-action="launcher"')) {
					state.canvasMenuOpen = true;
				} else if (selector.includes('data-canvas-launcher-item="browser"')) {
					state.canvasMenuOpen = false;
					state.canvasHasTabs = true;
					state.browserOpen = true;
				} else if (selector.includes('data-workspace-canvas-action="reopen"')) {
					state.browserOpen = true;
				} else if (selector.includes("data-ask-option-other")) {
					state.otherOpen = true;
					state.activeTarget = "other";
				} else if (selector.includes("data-lo-ask-bar-minimize")) {
					state.barExpanded = false;
					state.minimizedForSession0 = true;
					if (askBarDisplacesBrowser) state.browserOpen = false;
				} else if (selector.includes("data-lo-ask-bar-expand")) {
					state.barExpanded = true;
					state.minimizedForSession0 = false;
					if (askBarDisplacesBrowser) state.browserOpen = false;
				} else if (selector.includes('textarea[aria-label="Message"]')) {
					state.activeTarget = "composer";
				} else if (selector.includes("data-ci-menu")) {
					state.headerMenuOpen = true;
					state.headerMenuPolls = 0;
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

test("modern Ask Bar drive proves collapse/expand, drafts, Escape composer focus, browser coexistence, empty/error and refuses missing bar", async () => {
	for (const leg of ["control", "candidate"]) {
		const run = stubModernAskBarContext(leg);
		await CASES.asks.drive(run.ctx);
		const promised = promisedFramesFor(CASES.asks, leg, { hasAskBar: true });
		for (const label of promised) {
			assert(
				run.frames.some((frame) => frame.label === label),
				`${leg}: promised modern frame ${JSON.stringify(label)} missing`,
			);
		}
		assert(
			!run.presses.some((selector) =>
				selector.includes("data-panel-rail-item"),
			),
			`${leg}: modern Ask Bar must never press removed rail items`,
		);
		const minFrame = run.frames.find((f) => f.label === "ask-bar-minimized");
		assert.equal(minFrame?.askBarPolicy?.surface, "ask-bar");
		assert.equal(minFrame?.askBarPolicy?.browserCoexisted, true);
		const expanded = run.frames.find(
			(f) => f.label === "ask-bar-other-expanded",
		);
		assert.equal(expanded.expandedComposer.rail.bottom, 888);
	}

	// Textarea centre still fits, but the toolbar would be clipped by the pane.
	const clipped = stubModernAskBarContext("candidate", { composerBottom: 920 });
	await assert.rejects(
		() => CASES.asks.drive(clipped.ctx),
		/clips composer foot/,
	);

	// Reopen variant of WorkspaceCanvasTrigger also works.
	const reopenRun = stubModernAskBarContext("candidate", {
		canvasAction: "reopen",
	});
	await assert.doesNotReject(() => CASES.asks.drive(reopenRun.ctx));

	// Negative runtime controls: no DOM fallback, no weakened Escape/inert/draft/coexistence checks.
	await assert.rejects(
		() =>
			CASES.asks.drive(
				stubModernAskBarContext("candidate", { mountBar: false }).ctx,
			),
		/Unsettled real UI/,
		"modern candidate must fail if Ask Bar never mounts",
	);
	await assert.rejects(
		() =>
			CASES.asks.drive(
				stubModernAskBarContext("candidate", { escapeFocusesComposer: false })
					.ctx,
			),
		/composer/i,
		"Escape leaving focus on body must fail",
	);
	await assert.rejects(
		() =>
			CASES.asks.drive(
				stubModernAskBarContext("candidate", { barInertOnMinimize: false }).ctx,
			),
		/inert|aria-hidden/i,
		"minimized bar without inert/aria-hidden must fail",
	);
	await assert.rejects(
		() =>
			CASES.asks.drive(
				stubModernAskBarContext("candidate", { askBarDisplacesBrowser: true })
					.ctx,
			),
		/browser/i,
		"Ask Bar displacing browser canvas must fail",
	);
	await assert.rejects(
		() =>
			CASES.asks.drive(
				stubModernAskBarContext("candidate", { leakDraftToB: true }).ctx,
			),
		/draft/i,
		"leaking session A composer draft into session B must fail",
	);
	await assert.rejects(
		() =>
			CASES.asks.drive(
				stubModernAskBarContext("candidate", {
					preserveMinimizedAcrossSwitch: false,
				}).ctx,
			),
		/minimized/i,
		"returning to A with the same ask set must remain minimized",
	);
	// M1 on Step 7: menu opens while fleet count is still 0 ("All asks") and transitions to "All asks (1)".
	const delayedMenuRun = stubModernAskBarContext("candidate", {
		fleetMenuPollsBeforeResolved: 2,
	});
	await assert.doesNotReject(() => CASES.asks.drive(delayedMenuRun.ctx));
	assert.equal(
		delayedMenuRun.state.headerMenuPolls,
		0,
		"Step 7 closes header menu after resolved count wait",
	);

	// M1 negative control on Step 7: permanently stuck on "All asks" (count 0) must fail.
	await assert.rejects(
		() =>
			CASES.asks.drive(
				stubModernAskBarContext("candidate", { fleetCount: 0 }).ctx,
			),
		/Unsettled real UI.*All asks/,
		"Step 7 must refuse header menu stuck at unresolved fleet count 0",
	);

	// M2 on Step 9: populated flips BEFORE selecting session A, waits for loading mark to clear, and verifies hydrated expanded bar before error.
	const step9DelayedHydration = stubModernAskBarContext("candidate", {
		step9LoadingMarkPolls: 2,
	});
	await CASES.asks.drive(step9DelayedHydration.ctx);
	assert.deepEqual(
		step9DelayedHydration.transitions.slice(-5),
		[
			{ op: "fixtureMode", mode: "empty" },
			{ op: "session", index: 1 },
			{ op: "fixtureMode", mode: "populated" },
			{ op: "session", index: 0 },
			{ op: "fixtureMode", mode: "error" },
		],
		"Step 9 must switch fixture to populated before selecting session A and before triggering error",
	);
	assert.equal(
		step9DelayedHydration.state.step9Polls,
		3,
		"Step 9 must wait past intermediate [data-lo-loading-mark] polls even when Ask Bar is already mounted from stale cache",
	);

	// M2 negative controls: stale loading mark, stale minimized bar, wrong header, or wrong active session must fail before error.
	const stuckLoading = stubModernAskBarContext("candidate", {
		step9LoadingMarkPolls: Number.POSITIVE_INFINITY,
	});
	await assert.rejects(
		() => CASES.asks.drive(stuckLoading.ctx),
		/Unsettled real UI.*data-lo-loading-mark/,
		"Step 9 must reject stale Ask Bar mount while [data-lo-loading-mark] persists",
	);
	assert(
		!stuckLoading.transitions.some(
			(entry) => entry.op === "fixtureMode" && entry.mode === "error",
		),
		"Step 9 must never flip fixture to error before positive hydration completes",
	);
	await assert.rejects(
		() =>
			CASES.asks.drive(
				stubModernAskBarContext("candidate", { step9ForceMinimized: true }).ctx,
			),
		/Unsettled real UI.*data-lo-ask-bar="expanded"/,
		"Step 9 must require an expanded Ask Bar before triggering error",
	);
	await assert.rejects(
		() =>
			CASES.asks.drive(
				stubModernAskBarContext("candidate", { step9WrongHeader: true }).ctx,
			),
		/Unsettled real UI.*Synthetic CI session 1/,
		"Step 9 must verify header is scoped to session A before triggering error",
	);
	await assert.rejects(
		() =>
			CASES.asks.drive(
				stubModernAskBarContext("candidate", { step9WrongActiveSession: true })
					.ctx,
			),
		/expected active session A/,
		"Step 9 must assert activeSessionId matches session A before triggering error",
	);

	await assert.rejects(
		() =>
			CASES.asks.drive({
				...stubModernAskBarContext("candidate").ctx,
				env: {},
			}),
		/ASKS_CANDIDATE_HAS_ASK_BAR must be "1" or "0"/,
		"missing explicit revision flag must fail closed",
	);
});

test("modern asks-scroll asserts 4-viewport body overflow, bi-directional wheels, footer outside scroll, and scoped Tab reachability", async () => {
	const makeScrollStub = (
		leg,
		{
			bodyMax = 600,
			wheelMovesDown = true,
			wheelMovesUp = true,
			footerInsideBody = false,
			footerHitTestable = true,
			tabCovered = false,
			tabScrolls = true,
			tabReachesFooter = true,
		} = {},
	) => {
		const frames = [];
		const state = {
			scrollTop: 0,
			tabIndex: -1,
			arrowCount: 0,
			height: 1024,
		};
		const tabStops = [
			{
				what: "button|Decline",
				zone: "header",
				isPrimary: false,
				isOption: false,
			},
			{
				what: "button|Minimize",
				zone: "header",
				isPrimary: false,
				isOption: false,
			},
			...Array.from({ length: 12 }, (_, idx) => ({
				what: `button|Decision 1, option ${idx + 1}`,
				zone: "body",
				isPrimary: false,
				isOption: true,
				scroll: tabScrolls ? Math.min(bodyMax, (idx + 1) * 45) : 0,
			})),
			{
				what: "button|Other",
				zone: "body",
				isPrimary: false,
				isOption: false,
				scroll: tabScrolls ? bodyMax : 0,
			},
			...(tabReachesFooter
				? [
						{
							what: "button|Next",
							zone: "footer",
							isPrimary: true,
							isOption: false,
						},
					]
				: []),
		];
		const readBody = () => {
			const bodyClient = Math.round(state.height * 0.28);
			const bodyTop = Math.max(120, state.height - bodyClient - 120);
			const bodyBottom = bodyTop + bodyClient;
			const footerTop = footerInsideBody ? bodyBottom - 20 : bodyBottom + 8;
			return {
				present: true,
				bar: {
					mode: "expanded",
					surfaces: true,
					ariaLabel: "Agent questions",
					tabIndex: "-1",
				},
				body: {
					scrollTop: state.scrollTop,
					max: bodyMax,
					client: bodyClient,
					tabIndex: null,
					contain: "contain",
					box: {
						top: bodyTop,
						bottom: bodyBottom,
						left: 24,
						right: 440,
						height: bodyClient,
						width: 416,
					},
				},
				footer: {
					present: true,
					outsideBody: !footerInsideBody,
					belowBody: footerTop >= bodyBottom - 1,
					inViewport: footerTop >= 0 && footerTop + 28 <= state.height + 1,
					hitTestable: footerHitTestable,
					hit: footerHitTestable ? "button[primary]" : "div",
					text: "Next",
					disabled: false,
					box: {
						top: footerTop,
						bottom: footerTop + 28,
						left: 372,
						right: 436,
						height: 28,
						width: 64,
					},
				},
				active:
					state.arrowCount > 0
						? {
								inBar: true,
								inBody: true,
								isOption: true,
								covered: false,
								inBodyPort: true,
								what: "button|Decision 1, option 6",
							}
						: null,
			};
		};
		return {
			frames,
			ctx: {
				kind: leg,
				pause: async () => {},
				env:
					leg === "control"
						? { ASKS_CONTROL_HAS_ASK_BAR: "1" }
						: { ASKS_CANDIDATE_HAS_ASK_BAR: "1" },
				wait: async () => {},
				press: async () => {},
				pressEscape: async () => {},
				fixtureMode: async () => {},
				session: async () => {},
				facts: async () => ({
					state: {},
					dom: { ask: false, askBar: { mode: "expanded" }, panes: [] },
				}),
				frame: async (label) => {
					const f = { label };
					frames.push(f);
					return f;
				},
				stamp: (key, value) => {
					frames.at(-1)[key] = value;
					return frames.at(-1);
				},
				cdp: {
					send: async (method, params) => {
						if (method === "Emulation.setDeviceMetricsOverride") {
							state.height = params.height;
						} else if (
							method === "Input.dispatchMouseEvent" &&
							params.type === "mouseWheel"
						) {
							if (params.deltaY > 0 && wheelMovesDown) {
								state.scrollTop = Math.min(bodyMax, state.scrollTop + 30);
							} else if (params.deltaY < 0 && wheelMovesUp) {
								state.scrollTop = Math.max(0, state.scrollTop - 30);
							}
						} else if (
							method === "Input.dispatchKeyEvent" &&
							params.type === "rawKeyDown"
						) {
							if (params.key === "ArrowDown") {
								state.arrowCount += 1;
								state.scrollTop = Math.min(bodyMax, state.scrollTop + 40);
							} else if (params.key === "Tab") {
								state.tabIndex += 1;
								const stop = tabStops[state.tabIndex];
								if (stop?.scroll !== undefined) state.scrollTop = stop.scroll;
							}
						}
					},
					evaluate: async (expr) => {
						if (expr === "window.devicePixelRatio") return 2;
						if (expr.includes("scrollTop = 0")) {
							state.scrollTop = 0;
							state.arrowCount = 0;
							state.tabIndex = -1;
							return null;
						}
						if (expr.includes("scrollHeight - b.clientHeight")) {
							state.scrollTop = bodyMax;
							return null;
						}
						if (expr.includes("scrollModernAskBarOption")) {
							state.scrollTop = Math.min(
								bodyMax,
								Math.max(200, Math.round(bodyMax / 2)),
							);
							return state.scrollTop;
						}
						if (expr.includes("pointOnModernAskBar")) {
							const isOpt = expr.includes("data-ask-option");
							return {
								x: 200,
								y: 500,
								hit: isOpt ? "button[option-row]" : "p[question]",
							};
						}
						if (
							expr.includes(".focus(); return document.activeElement === el")
						) {
							state.tabIndex = -1;
							return true;
						}
						if (expr.includes("tabWalkModernAskBar")) {
							const stop = tabStops[state.tabIndex];
							if (!stop) return { left: true, what: "textarea|Message" };
							return {
								what: stop.what,
								zone: stop.zone,
								isOption: stop.isOption,
								isPrimary: stop.isPrimary,
								covered: tabCovered && stop.zone === "body",
								under:
									tabCovered && stop.zone === "body" ? "footer" : stop.what,
								inBodyPort: true,
								inViewport: true,
								scrollTop: state.scrollTop,
							};
						}
						if (expr.includes("readModernAskBarScroll")) {
							return readBody();
						}
						return null;
					},
				},
			},
		};
	};

	for (const leg of ["control", "candidate"]) {
		const run = makeScrollStub(leg);
		await CASES["asks-scroll"].drive(run.ctx);
		for (const label of CASES["asks-scroll"].frames[leg]) {
			assert(
				run.frames.some((f) => f.label === label),
				`${leg}: missing modern asks-scroll frame ${label}`,
			);
		}
	}

	await assert.rejects(
		() =>
			CASES["asks-scroll"].drive(
				makeScrollStub("candidate", { bodyMax: 0 }).ctx,
			),
		/does not overflow/,
	);
	await assert.rejects(
		() =>
			CASES["asks-scroll"].drive(
				makeScrollStub("candidate", { wheelMovesDown: false }).ctx,
			),
		/wheel over the question text/i,
	);
	await assert.rejects(
		() =>
			CASES["asks-scroll"].drive(
				makeScrollStub("candidate", { wheelMovesUp: false }).ctx,
			),
		/wheel over the option row/i,
	);
	await assert.rejects(
		() =>
			CASES["asks-scroll"].drive(
				makeScrollStub("candidate", { footerInsideBody: true }).ctx,
			),
		/outside/i,
	);
	await assert.rejects(
		() =>
			CASES["asks-scroll"].drive(
				makeScrollStub("candidate", { footerHitTestable: false }).ctx,
			),
		/hit-test/i,
	);
	await assert.rejects(
		() =>
			CASES["asks-scroll"].drive(
				makeScrollStub("candidate", { tabCovered: true }).ctx,
			),
		/covered/i,
	);
	await assert.rejects(
		() =>
			CASES["asks-scroll"].drive(
				makeScrollStub("candidate", { tabScrolls: false }).ctx,
			),
		/never scrolled/i,
	);
	await assert.rejects(
		() =>
			CASES["asks-scroll"].drive(
				makeScrollStub("candidate", { tabReachesFooter: false }).ctx,
			),
		/footer/i,
	);
	assert.throws(
		() =>
			assertModernAskBarFooter("440x1024", "top", {
				present: true,
				outsideBody: false,
				belowBody: false,
				inViewport: true,
				hitTestable: true,
				text: "Next",
			}),
		/outside/,
	);
});

test("modern header-menu opens conversation actions explicitly and waits for resolved fleet asks count", async () => {
	const runHeaderMenu = async ({
		fleetItemSequence,
		labelsFor = (fleet) =>
			fleet
				? ["Rename conversation", "Copy ID", fleet]
				: ["Rename conversation", "Copy ID"],
		bypassWait = false,
	}) => {
		const frames = [];
		let pressedConversationActions = false;
		let menuOpen = false;
		let polls = 0;
		const currentFleet = () =>
			fleetItemSequence[Math.min(polls, fleetItemSequence.length - 1)] ?? null;
		const makeDoc = () => {
			const fleet = currentFleet();
			const labels = menuOpen ? labelsFor(fleet) : [];
			return {
				querySelectorAll: (sel) =>
					sel === '[role="menuitem"]'
						? labels.map((text) => ({ textContent: text }))
						: [],
				querySelector: (sel) =>
					sel === '[role="menuitem"][data-header-all-asks]' && menuOpen && fleet
						? { textContent: fleet }
						: null,
			};
		};
		const ctx = {
			kind: "candidate",
			env: { ASKS_CANDIDATE_HAS_ASK_BAR: "1" },
			fixtureMode: async () => {},
			session: async () => {},
			wait: async (expr, diagnose) => {
				if (bypassWait) return;
				const predicate = new Function("document", `return Boolean(${expr});`);
				const limit = Math.max(4, fleetItemSequence.length + 1);
				for (let attempt = 0; attempt < limit; attempt++) {
					if (predicate(makeDoc())) return;
					polls++;
				}
				const seen = diagnose
					? ` - ${new Function("document", `return (${diagnose});`)(makeDoc())}`
					: "";
				throw new Error(`Unsettled real UI: ${expr}${seen}`);
			},
			press: async (selector) => {
				if (selector === "[data-ci-menu]") {
					pressedConversationActions = true;
					menuOpen = true;
				}
			},
			pressEscape: async () => {
				menuOpen = false;
			},
			frame: async (label) => {
				frames.push(label);
				return {};
			},
			cdp: {
				evaluate: async (expr) => {
					if (expr.includes("[data-conversation-actions]")) return true;
					const fleet = currentFleet();
					const labels = labelsFor(fleet);
					if (expr.includes("data-header-all-asks"))
						return { labels, fleetItem: fleet };
					return labels;
				},
			},
		};
		await CASES["header-menu"].drive(ctx);
		return { frames, pressedConversationActions, polls };
	};

	const immediate = await runHeaderMenu({
		fleetItemSequence: ["All asks (1)"],
	});
	assert.equal(immediate.pressedConversationActions, true);
	assert.deepEqual(immediate.frames, ["header-menu", "header-menu-closed"]);

	// M1 transition control: intermediate count 0 ("All asks") resolves to "All asks (1)" on a later poll.
	const transitioned = await runHeaderMenu({
		fleetItemSequence: ["All asks", "All asks", "All asks (1)"],
	});
	assert.equal(transitioned.pressedConversationActions, true);
	assert.equal(
		transitioned.polls,
		2,
		'header-menu wait must hold across intermediate "All asks" (count 0) polls until count 1 resolves',
	);
	assert.deepEqual(transitioned.frames, ["header-menu", "header-menu-closed"]);

	// Negative control: permanently stuck at "All asks" (count 0) must fail wait with diagnostic copy.
	await assert.rejects(
		() => runHeaderMenu({ fleetItemSequence: ["All asks"] }),
		/Unsettled real UI.*All asks/,
	);

	// Post-wait assertion stays intact if fleet count regresses after readiness.
	await assert.rejects(
		() =>
			runHeaderMenu({
				fleetItemSequence: ["All asks"],
				bypassWait: true,
			}),
		/fleet count/i,
	);

	// Missing [data-header-all-asks] item must fail wait.
	await assert.rejects(
		() => runHeaderMenu({ fleetItemSequence: [null] }),
		/Unsettled real UI/,
	);
});

/*
 * B2 + B3 wire protocol guards on the real loopback fixture:
 * - Warm live modes (`populated`, `empty`, `long`) emit `cold: false, cold_reason: null`
 *   so canonical `/history` reconciliation proves an empty journal hydrated.
 * - Claimless modes (`claimless`, `slow`, `unsupported`) stay `cold: true, cold_reason: "no-runtime"`.
 * - Each SSE stream emits `type: "snapshot"` at most once; subsequent non-loading
 *   transitions emit `type: "frontend.replace"` with matching `epoch` and strictly
 *   advancing `seq`; `loading` stays silent; `error` ends the stream; reconnecting
 *   opens a fresh stream that receives a new `type: "snapshot"`.
 */
test("real loopback fixture emits warm live snapshots, cold claimless snapshots, single snapshot + advancing frontend.replace, silent loading, error close, and fresh reconnect snapshot", async () => {
	const root = mkdtempSync(
		join(process.env.LOCAL_OPERATOR_SCRATCHPAD || tmpdir(), "asks-b2-b3-wire-"),
	);
	const token = "synthetic-b2-b3-wire-token";
	const headers = { Authorization: `Bearer ${token}` };
	const waitMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
	const openSse = async (sessionId, query = "") => {
		const res = await fetch(
			`${fixture.url}/v1/desktop/sessions/${sessionId}/events${query}`,
			{ headers },
		);
		assert.equal(res.status, 200);
		const reader = res.body.getReader();
		const decoder = new TextDecoder();
		let buffer = "";
		const queued = [];
		let ended = false;
		let inflightRead = null;
		const pumpChunk = () => {
			if (!inflightRead) {
				inflightRead = (async () => {
					const { value, done } = await reader.read();
					if (done) {
						ended = true;
						return false;
					}
					buffer += decoder.decode(value, { stream: true });
					let idx = buffer.indexOf("\n\n");
					while (idx !== -1) {
						const raw = buffer.slice(0, idx).trim();
						buffer = buffer.slice(idx + 2);
						if (raw.startsWith("data:")) {
							queued.push(JSON.parse(raw.slice(5).trim()));
						}
						idx = buffer.indexOf("\n\n");
					}
					return true;
				})().finally(() => {
					inflightRead = null;
				});
			}
			return inflightRead;
		};
		return {
			async nextFrame(timeoutMs = 2000) {
				const deadline = Date.now() + timeoutMs;
				while (queued.length === 0 && !ended) {
					const remaining = Math.max(1, deadline - Date.now());
					const got = await Promise.race([
						pumpChunk().then((ok) => ({ ok })),
						waitMs(remaining).then(() => ({ timeout: true })),
					]);
					if (got.timeout) throw new Error("Timed out waiting for SSE frame");
				}
				return queued.shift() ?? null;
			},
			async assertSilent(ms = 120) {
				if (queued.length > 0) {
					assert.fail(`expected silent SSE, got ${JSON.stringify(queued[0])}`);
				}
				const outcome = await Promise.race([
					pumpChunk().then((ok) => (ok ? "data" : "eof")),
					waitMs(ms).then(() => "silent"),
				]);
				assert.equal(outcome, "silent", `expected silent SSE, got ${outcome}`);
			},
			async expectEnd(timeoutMs = 2000) {
				const deadline = Date.now() + timeoutMs;
				while (!ended) {
					const remaining = Math.max(1, deadline - Date.now());
					const got = await Promise.race([
						pumpChunk().then(() => ({ ok: true })),
						waitMs(remaining).then(() => ({ timeout: true })),
					]);
					if (got.timeout) throw new Error("Timed out waiting for SSE EOF");
				}
			},
			close: () => reader.cancel(),
		};
	};

	const fixture = await startAsksAppFixture({ root, port: 0, token });
	try {
		// Unit-level B2 contract on sessionSnapshot: live warm vs claimless cold.
		const warmA = sessionSnapshot(ASK_SESSION_IDS[0], askFixture(1000), 1);
		assert.equal(warmA.payload.cold, false);
		assert.equal(warmA.payload.cold_reason, null);
		const warmEmpty = sessionSnapshot(ASK_SESSION_IDS[0], null, 2);
		assert.equal(warmEmpty.payload.cold, false);
		assert.equal(warmEmpty.payload.cold_reason, null);
		const warmB = sessionSnapshot(ASK_SESSION_IDS[1], askFixture(1000), 3);
		assert.equal(warmB.payload.cold, false);
		assert.equal(warmB.payload.cold_reason, null);
		const coldClaimless = sessionSnapshot(
			ASK_SESSION_IDS[0],
			askFixture(1000),
			4,
			true,
		);
		assert.equal(coldClaimless.payload.cold, true);
		assert.equal(coldClaimless.payload.cold_reason, "no-runtime");
		assert.equal("asks" in coldClaimless.payload.frontend.snapshot, false);

		// Real loopback GET /v1/desktop/sessions/:id reflects warm vs cold modes accurately.
		for (const [mode, expectedCold, expectedReason] of [
			["populated", false, null],
			["empty", false, null],
			["long", false, null],
			["claimless", true, "no-runtime"],
			["slow", true, "no-runtime"],
			["unsupported", true, "no-runtime"],
		]) {
			fixture.setMode(mode);
			const body = await (
				await fetch(
					`${fixture.url}/v1/desktop/sessions/${ASK_SESSION_IDS[0]}`,
					{
						headers,
					},
				)
			).json();
			assert.equal(
				body.result.payload.cold,
				expectedCold,
				`GET session in ${mode} mode must report cold=${expectedCold}`,
			);
			assert.equal(
				body.result.payload.cold_reason,
				expectedReason,
				`GET session in ${mode} mode must report cold_reason=${expectedReason}`,
			);
		}

		// Real loopback SSE stream: initial snapshot once, then frontend.replace with advancing seq.
		fixture.setMode("populated");
		const stream1 = await openSse(ASK_SESSION_IDS[0]);
		const open1 = await stream1.nextFrame();
		assert.equal(open1.type, "open");
		assert.equal(open1.epoch, "ci-asks");
		assert.equal(open1.seq, 0);
		assert.equal(open1.payload.gap, false);

		const snap1 = await stream1.nextFrame();
		assert.equal(snap1.type, "snapshot");
		assert.equal(snap1.epoch, "ci-asks");
		assert.equal(snap1.payload.cold, false);
		assert.equal(snap1.payload.cold_reason, null);
		assert.equal(snap1.payload.frontend.snapshot.asks[0]?.ask_id, "ci-ask");
		assert(snap1.seq > open1.seq);

		// Transition populated -> empty -> long -> claimless -> populated: all frontend.replace with strictly increasing seq.
		const transitions = [
			[
				"empty",
				(frame) => {
					assert.equal(frame.payload.cold, false);
					assert.equal(frame.payload.attaching, false);
					assert.deepEqual(frame.payload.frontend.snapshot.asks, []);
					assert.equal(frame.payload.frontend.snapshot.asks_open, 0);
				},
			],
			[
				"long",
				(frame) => {
					assert.equal(frame.payload.cold, false);
					assert.equal(
						frame.payload.frontend.snapshot.asks[0]?.ask_id,
						"ci-ask-long",
					);
				},
			],
			[
				"claimless",
				(frame) => {
					assert.equal(frame.payload.cold, true);
					assert.equal("asks" in frame.payload.frontend.snapshot, false);
					assert.equal("asks_open" in frame.payload.frontend.snapshot, false);
				},
			],
			[
				"populated",
				(frame) => {
					assert.equal(frame.payload.cold, false);
					assert.equal(
						frame.payload.frontend.snapshot.asks[0]?.ask_id,
						"ci-ask",
					);
				},
			],
		];
		let prevSeq = snap1.seq;
		for (const [nextMode, verify] of transitions) {
			fixture.setMode(nextMode);
			const frame = await stream1.nextFrame();
			assert.equal(
				frame.type,
				"frontend.replace",
				`transition to ${nextMode} on an already-snapshotted stream must emit frontend.replace, not ${frame.type}`,
			);
			assert.equal(frame.session_id, ASK_SESSION_IDS[0]);
			assert.equal(
				frame.payload.frontend.snapshot.session_id,
				ASK_SESSION_IDS[0],
			);
			assert.equal(frame.epoch, "ci-asks");
			assert.equal(frame.payload.frontend.epoch, "ci-asks");
			assert(
				frame.seq > prevSeq,
				`frontend.replace seq (${frame.seq}) must strictly advance past ${prevSeq}`,
			);
			assert.equal(frame.payload.frontend.sequence, frame.seq);
			verify(frame);
			prevSeq = frame.seq;
		}

		// Loading stays silent on already-snapshotted stream1; a concurrent stream2 opened during loading gets open only, then its own initial snapshot when leaving loading while stream1 gets frontend.replace.
		fixture.setMode("loading");
		await stream1.assertSilent();
		const stream2 = await openSse(ASK_SESSION_IDS[0]);
		const open2 = await stream2.nextFrame();
		assert.equal(open2.type, "open");
		await stream2.assertSilent();

		fixture.setMode("empty");
		const stream1AfterLoad = await stream1.nextFrame();
		const stream2AfterLoad = await stream2.nextFrame();
		assert.equal(stream1AfterLoad.type, "frontend.replace");
		assert(stream1AfterLoad.seq > prevSeq);
		assert.equal(stream2AfterLoad.type, "snapshot");
		assert.equal(stream2AfterLoad.seq, stream1AfterLoad.seq);
		assert.equal(stream2AfterLoad.payload.cold, false);
		assert.equal(stream2AfterLoad.payload.cold_reason, null);
		prevSeq = stream1AfterLoad.seq;

		// Error ends both open streams and rejects new SSE opens with 503.
		fixture.setMode("error");
		await stream1.expectEnd();
		await stream2.expectEnd();
		assert.equal(
			(
				await fetch(
					`${fixture.url}/v1/desktop/sessions/${ASK_SESSION_IDS[0]}/events`,
					{ headers },
				)
			).status,
			503,
		);

		// Reconnect after error -> populated receives open{gap: true} + fresh snapshot, then frontend.replace on next transition.
		fixture.setMode("populated");
		const reconnected = await openSse(
			ASK_SESSION_IDS[0],
			`?epoch=ci-asks&after_seq=${prevSeq}&frontend_replace=1`,
		);
		const reopen = await reconnected.nextFrame();
		assert.equal(reopen.type, "open");
		assert.equal(reopen.payload.gap, true);
		const resnap = await reconnected.nextFrame();
		assert.equal(resnap.type, "snapshot");
		assert(resnap.seq > prevSeq);
		assert.equal(resnap.payload.cold, false);
		assert.equal(resnap.payload.cold_reason, null);
		assert.equal(resnap.payload.frontend.snapshot.asks[0]?.ask_id, "ci-ask");

		fixture.setMode("empty");
		const postReconnectReplace = await reconnected.nextFrame();
		assert.equal(postReconnectReplace.type, "frontend.replace");
		assert(postReconnectReplace.seq > resnap.seq);
		assert.deepEqual(postReconnectReplace.payload.frontend.snapshot.asks, []);
		await reconnected.close();
	} finally {
		await fixture.close().catch(() => {});
		rmSync(root, { recursive: true, force: true });
	}
});

/*
 * Real shipping-hook loopback regression proof for B2 + B3:
 * Drives the actual `useCanonicalSessionStream`, `transcriptPaneHoldsPlaceholder`,
 * and `resolveSessionAskFrame` implementations against the real loopback
 * `asks-app-fixture.mjs` HTTP/SSE server (no mocked frame parser or fake fixture).
 */
const DESKTOP_API_IMPORT_RE = /local-operator\/desktop-api$/;
const REACT_IMPORT_RE = /^react$/;
const ANY_IMPORT_RE = /.*/;

test("shipping useCanonicalSessionStream hydrates on warm fixture snapshots, preserves claimless cold, applies frontend.replace on empty/long, and recovers on reconnect", async () => {
	const root = mkdtempSync(
		join(process.env.LOCAL_OPERATOR_SCRATCHPAD || tmpdir(), "asks-b2-b3-hook-"),
	);
	const token = "synthetic-b2-b3-hook-token";
	const headers = { Authorization: `Bearer ${token}` };
	const savedGlobals = {
		localStorage: globalThis.localStorage,
		requestAnimationFrame: globalThis.requestAnimationFrame,
		cancelAnimationFrame: globalThis.cancelAnimationFrame,
		window: globalThis.window,
		__reactRuntime: globalThis.__reactRuntime,
		__asksHookRequest: globalThis.__asksHookRequest,
		__asksHookSubscribe: globalThis.__asksHookSubscribe,
	};
	const fixture = await startAsksAppFixture({ root, port: 0, token });
	const activeControllers = new Set();
	const activeStreamLoops = new Set();
	const activeRequests = new Set();
	try {
		const storage = new Map();
		globalThis.localStorage = {
			getItem: (key) => storage.get(key) ?? null,
			setItem: (key, value) => storage.set(key, value),
			removeItem: (key) => storage.delete(key),
		};
		let rafQueue = [];
		let rafSeq = 0;
		const scheduledTimers = new Map();
		let timerSeq = 0;
		globalThis.requestAnimationFrame = (cb) => {
			rafQueue.push(cb);
			rafSeq += 1;
			return rafSeq;
		};
		globalThis.cancelAnimationFrame = () => {};
		globalThis.window = {
			setTimeout: (fn, delay) => {
				const id = ++timerSeq;
				scheduledTimers.set(id, { fn, delay });
				return id;
			},
			clearTimeout: (id) => {
				scheduledTimers.delete(id);
			},
		};

		let historyRequests = 0;
		globalThis.__asksHookRequest = (request) => {
			const pending = (async () => {
				if (request.op === "sessions.history") {
					historyRequests += 1;
					const res = await fetch(
						`${fixture.url}/v1/desktop/sessions/${request.sessionId}/history`,
						{ headers },
					);
					assert.equal(res.status, 200);
					return (await res.json()).result;
				}
				if (request.op === "sessions.get") {
					const res = await fetch(
						`${fixture.url}/v1/desktop/sessions/${request.sessionId}`,
						{ headers },
					);
					assert.equal(res.status, 200);
					return (await res.json()).result;
				}
				if (request.op === "sessions.watch") {
					const res = await fetch(
						`${fixture.url}/v1/desktop/sessions/${request.sessionId}/watch`,
						{ method: "POST", headers },
					);
					assert.equal(res.status, 200);
					return (await res.json()).result;
				}
				return {};
			})();
			activeRequests.add(pending);
			pending.finally(() => activeRequests.delete(pending));
			return pending;
		};
		globalThis.__asksHookSubscribe = (args, onEvent) => {
			const controller = new AbortController();
			activeControllers.add(controller);
			const query = new URLSearchParams({ frontend_replace: "1" });
			if (args.epoch) query.set("epoch", args.epoch);
			if (args.afterSeq !== undefined)
				query.set("after_seq", String(args.afterSeq));
			if (
				args.deltaResume === true &&
				args.epoch &&
				args.afterSeq !== undefined
			)
				query.set("delta_resume", "1");
			const loop = (async () => {
				try {
					const res = await fetch(
						`${fixture.url}/v1/desktop/sessions/${args.sessionId}/events?${query.toString()}`,
						{ headers, signal: controller.signal },
					);
					if (!res.ok) {
						if (!controller.signal.aborted) {
							onEvent({
								kind: "error",
								status: res.status,
								message: `HTTP ${res.status}`,
							});
						}
						return;
					}
					const reader = res.body.getReader();
					const decoder = new TextDecoder();
					let buffer = "";
					for (;;) {
						const { value, done } = await reader.read();
						if (done) {
							if (!controller.signal.aborted) onEvent({ kind: "end" });
							return;
						}
						buffer += decoder.decode(value, { stream: true });
						let idx = buffer.indexOf("\n\n");
						while (idx !== -1) {
							const raw = buffer.slice(0, idx).trim();
							buffer = buffer.slice(idx + 2);
							if (raw.startsWith("data:") && !controller.signal.aborted) {
								onEvent({ kind: "data", data: raw.slice(5).trim() });
							}
							idx = buffer.indexOf("\n\n");
						}
					}
				} catch (error) {
					if (!controller.signal.aborted) {
						onEvent({
							kind: "error",
							message: String(error?.message ?? error),
						});
					}
				} finally {
					activeControllers.delete(controller);
				}
			})();
			activeStreamLoops.add(loop);
			loop.finally(() => activeStreamLoops.delete(loop));
			return () => {
				controller.abort();
				activeControllers.delete(controller);
			};
		};

		const reactStandIn = `const R = () => globalThis.__reactRuntime;
export const useState = (...a) => R().useState(...a);
export const useEffect = (...a) => R().useEffect(...a);
export const useLayoutEffect = (...a) => R().useLayoutEffect(...a);
export const useInsertionEffect = () => {};
export const useRef = (...a) => R().useRef(...a);
export const useCallback = (...a) => R().useCallback(...a);
export const useMemo = (...a) => R().useMemo(...a);
export const useSyncExternalStore = (...a) => R().useSyncExternalStore(...a);
export const useDebugValue = () => {};
export const createElement = () => ({});
export const Fragment = Symbol("fragment");
export default { useState, useEffect, useLayoutEffect, useInsertionEffect, useRef, useCallback, useMemo, useSyncExternalStore, useDebugValue, createElement, Fragment };`;

		const { build } = await import("esbuild");
		const bundle = await build({
			stdin: {
				contents: `
					export { useCanonicalSessionStream } from "./src/renderer/src/shared/hooks/use-canonical-session";
					export { useCanonicalSessionsStore } from "./src/renderer/src/shared/store/canonical-sessions-store";
					export { __resetPaintCache } from "./src/renderer/src/shared/store/paint-cache";
					export { transcriptPaneHoldsPlaceholder } from "./src/renderer/src/features/chat/canonical/transcript-pane";
					export { resolveSessionAskFrame } from "./src/renderer/src/features/chat/session-asks";
				`,
				resolveDir: REPO,
			},
			bundle: true,
			format: "esm",
			platform: "node",
			write: false,
			alias: {
				"@shared": "./src/renderer/src/shared",
				"@shared/i18n": "./src/i18n",
				"@features": "./src/renderer/src/features",
			},
			plugins: [
				{
					name: "asks-hook-fixture",
					setup(builder) {
						builder.onResolve({ filter: DESKTOP_API_IMPORT_RE }, () => ({
							path: "transport",
							namespace: "asks-hook-transport",
						}));
						builder.onLoad(
							{ filter: ANY_IMPORT_RE, namespace: "asks-hook-transport" },
							() => ({
								contents: `
									export const DESKTOP_REFUSAL_PLACEHOLDER =
										"This server did not answer the request for its desktop controls.";
									export class DesktopControlError extends Error {}
									export class UserFacingError extends Error {}
									export const userFacingMessage = (error) => String(error?.message ?? error);
									export const desktopResult = (request) => globalThis.__asksHookRequest(request);
									export const subscribeDesktopStream = (args, onEvent) => globalThis.__asksHookSubscribe(args, onEvent);
									/* The settled-open receipt diagnostic: a no-op in this transport fixture. */
									export const sendDesktopDiagnostics = () => {};
								`,
								loader: "js",
								resolveDir: REPO,
							}),
						);
						builder.onResolve({ filter: REACT_IMPORT_RE }, () => ({
							path: "react",
							namespace: "asks-hook-react",
						}));
						builder.onLoad(
							{ filter: ANY_IMPORT_RE, namespace: "asks-hook-react" },
							() => ({
								contents: reactStandIn,
								loader: "js",
							}),
						);
					},
				},
			],
		});
		const {
			useCanonicalSessionStream,
			useCanonicalSessionsStore,
			__resetPaintCache,
			transcriptPaneHoldsPlaceholder,
			resolveSessionAskFrame,
		} = await import(
			`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
		);

		const makeRuntime = () => {
			const cells = [];
			let cursor = 0;
			let effects = [];
			let mounted = true;
			const runtime = { render: () => null };
			const rerender = () => {
				if (!mounted) return null;
				cursor = 0;
				effects = [];
				const out = runtime.render();
				const flushed = effects;
				effects = [];
				for (const fn of flushed) fn?.();
				return out;
			};
			const unmount = () => {
				mounted = false;
				for (const cell of cells) cell?.cleanup?.();
			};
			runtime.rerender = rerender;
			runtime.unmount = unmount;
			const slot = () => {
				const index = cursor++;
				if (!cells[index]) cells[index] = {};
				return cells[index];
			};
			const unchanged = (was, next) =>
				was !== undefined &&
				next !== undefined &&
				was.length === next.length &&
				was.every((value, index) => Object.is(value, next[index]));
			globalThis.__reactRuntime = {
				useState: (init) => {
					const cell = slot();
					if (!("state" in cell))
						cell.state = typeof init === "function" ? init() : init;
					return [
						cell.state,
						(value) => {
							if (!mounted) return;
							const next =
								typeof value === "function" ? value(cell.state) : value;
							if (Object.is(next, cell.state)) return;
							cell.state = next;
							rerender();
						},
					];
				},
				useRef: (init) => {
					const cell = slot();
					if (!("ref" in cell)) cell.ref = { current: init };
					return cell.ref;
				},
				useCallback: (fn, deps) => {
					const cell = slot();
					if (!cell.fn || !unchanged(cell.deps, deps)) {
						cell.fn = fn;
						cell.deps = deps;
					}
					return cell.fn;
				},
				useMemo: (fn, deps) => {
					const cell = slot();
					if (!("value" in cell) || !unchanged(cell.deps, deps)) {
						cell.value = fn();
						cell.deps = deps;
					}
					return cell.value;
				},
				useEffect: (fn, deps) => {
					const cell = slot();
					if (unchanged(cell.deps, deps)) return;
					cell.cleanup?.();
					cell.deps = deps;
					effects.push(() => {
						cell.cleanup = fn();
					});
				},
				useLayoutEffect: (fn, deps) => {
					const cell = slot();
					if (unchanged(cell.deps, deps)) return;
					cell.cleanup?.();
					cell.deps = deps;
					effects.push(() => {
						cell.cleanup = fn();
					});
				},
				useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
			};
			return runtime;
		};

		const pump = async (predicate, label, timeoutMs = 2000) => {
			const deadline = Date.now() + timeoutMs;
			while (Date.now() < deadline) {
				while (rafQueue.length > 0) {
					const batch = rafQueue;
					rafQueue = [];
					for (const cb of batch) cb();
				}
				if (predicate()) return;
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
			throw new Error(`Timed out waiting for shipping hook state: ${label}`);
		};

		const holdsPlaceholder = (handle) =>
			transcriptPaneHoldsPlaceholder({
				status: handle.status,
				failure: handle.failure,
				awaitingHydration: handle.awaitingHydration,
				recordCount: handle.transcript.records.length,
				admittedSend: false,
				filterHeld: false,
			});

		__resetPaintCache();
		useCanonicalSessionsStore.setState({
			activeSessionId: null,
			drafts: {},
			sessions: ASK_SESSION_IDS.map((id, i) => ({
				id,
				name: `Synthetic CI session ${i + 1}`,
				asks_open: i === 0 ? 1 : 0,
			})),
		});

		// 1. Mount Session A during `loading`: placeholder MUST hold (blocking stale-cache false positives) before canonical snapshot arrives.
		fixture.setMode("loading");
		const runtimeA = makeRuntime();
		let handleA = null;
		runtimeA.render = () => {
			handleA = useCanonicalSessionStream(ASK_SESSION_IDS[0], true);
			return handleA;
		};
		runtimeA.rerender();
		await pump(() => handleA.subscriptionId === "ci-watch", "open in loading");
		assert.equal(handleA.frontend, null);
		assert.equal(handleA.hydrated, false);
		assert.equal(handleA.awaitingHydration, true);
		assert.equal(
			holdsPlaceholder(handleA),
			true,
			"loading mode must hold transcript placeholder until canonical snapshot hydrates",
		);

		// 2. B2: loading -> populated publishes warm snapshot (cold: false), `/history` reconciles, hydration clears placeholder, and Ask Bar frame resolves ci-ask.
		fixture.setMode("populated");
		await pump(
			() => handleA.status === "live" && handleA.hydrated === true,
			"Session A hydrated after warm populated snapshot",
		);
		assert.equal(handleA.cold, false);
		assert.equal(handleA.awaitingHydration, false);
		assert.equal(holdsPlaceholder(handleA), false);
		assert(historyRequests > 0, "empty warm snapshot must reconcile /history");
		const populatedFrame = resolveSessionAskFrame(
			ASK_SESSION_IDS[0],
			handleA.frontend,
			{ rows: [fixture.ask], capability: "live" },
		);
		assert.equal(populatedFrame?.asks_open, 1);
		assert.equal(populatedFrame?.asks?.[0]?.ask_id, "ci-ask");

		// 3. B3: populated -> empty on already-live Session A emits frontend.replace; canonical empty overrides even stale aggregate [ci-ask] while staying hydrated.
		fixture.setMode("empty");
		await pump(
			() => handleA.frontend?.asks_open === 0,
			"Session A frontend.replace updates asks_open to 0",
		);
		assert.equal(handleA.status, "live");
		assert.equal(handleA.hydrated, true);
		assert.equal(holdsPlaceholder(handleA), false);
		const emptyFrame = resolveSessionAskFrame(
			ASK_SESSION_IDS[0],
			handleA.frontend,
			{ rows: [fixture.ask], capability: "live" },
		);
		assert.equal(emptyFrame?.asks_open, 0);
		assert.deepEqual(emptyFrame?.asks, []);

		// 4. B3: empty -> long on same live stream updates via frontend.replace to ci-ask-long.
		fixture.setMode("long");
		await pump(
			() => handleA.frontend?.asks?.[0]?.ask_id === "ci-ask-long",
			"Session A frontend.replace updates to ci-ask-long",
		);
		assert.equal(handleA.cold, false);

		// 5. B3: error closes stream -> reconnecting; recovering to populated + reconnect gets fresh snapshot and returns live, then empty replaces again.
		scheduledTimers.clear();
		fixture.setMode("error");
		await pump(
			() => handleA.status === "reconnecting",
			"Session A transitions to reconnecting on error stream close",
		);
		const retryEntries = [...scheduledTimers.entries()].filter(
			([, entry]) => entry.delay >= 250,
		);
		assert(
			retryEntries.length > 0,
			"useCanonicalSessionStream must schedule a reconnect timer after stream end",
		);
		fixture.setMode("populated");
		for (const [id, entry] of retryEntries) {
			scheduledTimers.delete(id);
			entry.fn();
		}
		await pump(
			() =>
				handleA.status === "live" &&
				handleA.frontend?.asks?.[0]?.ask_id === "ci-ask",
			"Session A reconnects after error with fresh snapshot",
		);
		fixture.setMode("empty");
		await pump(
			() => handleA.frontend?.asks_open === 0,
			"Session A applies frontend.replace after reconnect",
		);
		runtimeA.unmount();

		// 6. B2: Empty Session B hydrates cleanly on warm snapshot so Step 5/8 waitForEmptySessionBPublished settles.
		const runtimeB = makeRuntime();
		let handleB = null;
		runtimeB.render = () => {
			handleB = useCanonicalSessionStream(ASK_SESSION_IDS[1], true);
			return handleB;
		};
		runtimeB.rerender();
		await pump(
			() => handleB.status === "live" && handleB.hydrated === true,
			"Session B hydrates cleanly on warm empty snapshot",
		);
		assert.equal(handleB.cold, false);
		assert.equal(holdsPlaceholder(handleB), false);
		const emptyBFrame = resolveSessionAskFrame(
			ASK_SESSION_IDS[1],
			handleB.frontend,
			{ rows: [], capability: "live" },
		);
		assert.equal(emptyBFrame?.asks_open, 0);
		assert.deepEqual(emptyBFrame?.asks, []);
		runtimeB.unmount();

		// 6b. Step 9 revisit: returning to Session A with its paint cache still populated holds the placeholder before the fresh snapshot lands, then hydrates cleanly once warm `populated` publishes.
		fixture.setMode("loading");
		const runtimeRevisit = makeRuntime();
		let handleRevisit = null;
		runtimeRevisit.render = () => {
			handleRevisit = useCanonicalSessionStream(ASK_SESSION_IDS[0], true);
			return handleRevisit;
		};
		runtimeRevisit.rerender();
		await pump(
			() => handleRevisit.subscriptionId === "ci-watch",
			"Session A revisit opens before snapshot",
		);
		assert.equal(handleRevisit.hydrated, false);
		assert.equal(holdsPlaceholder(handleRevisit), true);
		fixture.setMode("populated");
		await pump(
			() => handleRevisit.status === "live" && handleRevisit.hydrated === true,
			"Session A revisit hydrates after warm populated snapshot",
		);
		assert.equal(handleRevisit.cold, false);
		assert.equal(holdsPlaceholder(handleRevisit), false);
		assert.equal(handleRevisit.frontend?.asks?.[0]?.ask_id, "ci-ask");
		runtimeRevisit.unmount();

		// 7. B2 cold preservation: claimless stays cold (cold: true, hydrated: false) and resolves asks via aggregate fallback.
		__resetPaintCache();
		fixture.setMode("claimless");
		const runtimeCold = makeRuntime();
		let handleCold = null;
		runtimeCold.render = () => {
			handleCold = useCanonicalSessionStream(ASK_SESSION_IDS[0], true);
			return handleCold;
		};
		runtimeCold.rerender();
		await pump(
			() => handleCold.status === "live" && handleCold.cold === true,
			"claimless Session A publishes cold snapshot",
		);
		assert.equal(handleCold.hydrated, false);
		assert.equal(holdsPlaceholder(handleCold), true);
		assert.equal("asks" in (handleCold.frontend ?? {}), false);
		const claimlessFrame = resolveSessionAskFrame(
			ASK_SESSION_IDS[0],
			handleCold.frontend,
			{ rows: [fixture.ask], capability: "live" },
		);
		assert.equal(claimlessFrame?.asks_open, 1);
		assert.equal(claimlessFrame?.asks?.[0]?.ask_id, "ci-ask");
		runtimeCold.unmount();
	} finally {
		for (const controller of activeControllers) controller.abort();
		activeControllers.clear();
		await Promise.allSettled([...activeStreamLoops, ...activeRequests]);
		await fixture.close().catch(() => {});
		await new Promise((resolve) => setTimeout(resolve, 20));
		rmSync(root, { recursive: true, force: true });
		for (const [key, value] of Object.entries(savedGlobals)) {
			if (value === undefined) Reflect.deleteProperty(globalThis, key);
			else globalThis[key] = value;
		}
	}
});

const DIAG_FRAME_LABEL_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const DIAG_HIT_OTHER_RE = /hit_owned_by_other/;
const DIAG_OWNER_NONCE_RE = /"([0-9a-f]{24})"/;
const DIAG_ORACLE_BLOCKED_RE = /BLOCKED \(oracle_controls_failed\)/;
const DIAG_CLIPPED_RE = /clipped|visibleRatio|clippedRect/i;
const DIAG_FOOTER_PRIMARY_RE = /footerPrimary/i;
const DIAG_FOCUS_VISIBLE_RE = /focus-visible/i;
const DIAG_ORACLE_PROOF_RE = /oracle/i;
const DIAG_CLEANUP_RE = /cleanup/i;
const DIAG_PANE_ROW_RE = /pane-row|chat-column|askBar/i;
const DIAG_OWNERSHIP_RE =
	/matchedWindowCount|ownerMatched|urlMatches|windowId/i;
const DIAG_SURFACES_MISSING_RE =
	/missing surfaces\.(paneRow|chatColumn|askBar)/i;
const DIAG_EMULATION_CLEARED_RE = /emulationCleared/i;

test("viewport diagnostic helpers: argv scoping, frame label compliance, nearest zoom selection, and shared predicate", () => {
	assert.deepEqual(
		caseDriverArgv("asks-scroll", "control", "/tmp/r", "/tmp/o", {
			ASKS_CONTROL_HAS_ASK_BAR: "1",
		}),
		[
			"--backend",
			"http://127.0.0.1:8080",
			"--backend-records",
			"/tmp/r",
			"--out",
			"/tmp/o",
			"--window-size",
			MODERN_ASK_SCROLL_WINDOW_SIZE,
		],
		"modern asks-scroll passes --window-size around 880 DIP",
	);
	assert.equal(
		caseDriverArgv("asks-scroll", "control", "/tmp/r", "/tmp/o", {
			ASKS_CONTROL_HAS_ASK_BAR: "0",
		}).includes("--window-size"),
		false,
		"legacy drawer asks-scroll keeps default window size",
	);
	assert.equal(
		caseDriverArgv("asks", "candidate", "/tmp/r", "/tmp/o", {
			ASKS_CANDIDATE_HAS_ASK_BAR: "1",
		}).includes("--window-size"),
		false,
		"non-asks-scroll cases keep default window size",
	);

	const label = sanitizeDiagnosticFrameLabel(
		"candidate",
		"emu440",
		2,
		"data-lo-ask-bar-minimize",
	);
	assert.match(label, DIAG_FRAME_LABEL_RE);
	assert.equal(label, "candidate-diag-emu440-s2-minimize");

	assert.equal(
		selectNearestZoomStep([
			{ step: 0, zoomFactor: 1, innerWidth: 880 },
			{ step: 9, zoomFactor: 1.9, innerWidth: 463 },
			{ step: 10, zoomFactor: 2.0, innerWidth: 440 },
		])?.step,
		10,
	);
	const nearest = selectNearestZoomStep([
		{ step: 0, zoomFactor: 1, innerWidth: 800 },
		{ step: 8, zoomFactor: 1.8, innerWidth: 444 },
		{ step: 9, zoomFactor: 1.9, innerWidth: 421 },
	]);
	assert.equal(nearest?.step, 8);
	assert.equal(nearest?.deltaPx, 4);

	const baseReading = {
		present: true,
		inAskSurface: true,
		role: "button",
		accessibleName: "Minimize",
		intersects: true,
		visibleArea: 480,
		samples: [
			{
				kind: "clipped-center",
				x: 420,
				y: 520,
				ownedByTarget: true,
				topHit: {
					summary: 'button[data-lo-ask-bar-minimize]("Minimize")',
					dataMarkers: { "data-lo-ask-bar-minimize": "" },
				},
			},
		],
		legacyProbe: { ownedByTarget: true, covered: false },
	};
	assert.equal(evaluateFocusedTargetPredicate(baseReading).pass, true);
	const occluded = evaluateFocusedTargetPredicate({
		...baseReading,
		samples: [
			{
				kind: "clipped-center",
				x: 420,
				y: 520,
				ownedByTarget: false,
				topHit: {
					summary: `div[${DIAGNOSTIC_COVER_ATTR}]`,
					dataMarkers: { [DIAGNOSTIC_COVER_ATTR]: DIAGNOSTIC_COVER_VALUE },
				},
			},
		],
		legacyProbe: { ownedByTarget: true, covered: false },
	});
	assert.equal(occluded.pass, false);
	assert.equal(occluded.legacyProbeMismatch, true);
	assert.match(occluded.reasons.join(","), DIAG_HIT_OTHER_RE);
	assert.equal(
		evaluateFocusedTargetPredicate({
			...baseReading,
			visibleArea: 0,
			intersects: false,
		}).pass,
		false,
	);
	assert.equal(
		evaluateFocusedTargetPredicate({ ...baseReading, accessibleName: "" }).pass,
		false,
	);
});

test("attachMainWindowZoomBridge enforces owned PID, hidden window ownership, strict-this mainModule.require, and MenuItem.click(event, win, webContents)", async () => {
	const makeMockEnv = ({
		actualPid = 4242,
		visible = false,
		ownerMatches = true,
		hasZoomMenu = true,
		hasRequire = true,
	} = {}) => {
		let rendererOwner = null;
		let zoom = 1;
		const menuCalls = [];
		let mainClosed = false;
		let requireReceiverChecks = 0;
		const win = {
			id: 7,
			isDestroyed: () => false,
			isVisible: () => visible,
			isFocused: () => false,
			getTitle: () => "Local Operator",
			getBounds: () => ({ x: 0, y: 0, width: 880, height: 900 }),
			getContentBounds: () => ({ x: 0, y: 0, width: 880, height: 900 }),
			webContents: {
				getURL: () => "file:///app/out/renderer/index.html#/chat",
				getZoomFactor: () => zoom,
				executeJavaScript: async () => (ownerMatches ? rendererOwner : "wrong"),
			},
		};
		const items = {
			"app-actual-size": {
				id: "app-actual-size",
				label: "Actual Size",
				accelerator: "CmdOrCtrl+0",
				enabled: true,
				click(event, targetWin, targetWc) {
					menuCalls.push({
						id: "app-actual-size",
						eventIsObject: Boolean(event && typeof event === "object"),
						targetMatchesWin: targetWin === win,
						targetMatchesWc: targetWc === win.webContents,
					});
					if (targetWin === win) zoom = 1;
				},
			},
			...(hasZoomMenu
				? {
						"app-zoom-in": {
							id: "app-zoom-in",
							label: "Zoom In",
							accelerator: "CmdOrCtrl+Plus",
							enabled: true,
							click(event, targetWin, targetWc) {
								menuCalls.push({
									id: "app-zoom-in",
									eventIsObject: Boolean(event && typeof event === "object"),
									targetMatchesWin: targetWin === win,
									targetMatchesWc: targetWc === win.webContents,
								});
								if (targetWin === win) zoom = Number((zoom + 0.1).toFixed(4));
							},
						},
					}
				: {}),
		};
		const fakeElectron = {
			BrowserWindow: {
				getAllWindows: () => [win],
				fromId: (id) => (id === win.id ? win : null),
			},
			Menu: {
				getApplicationMenu: () => ({
					getMenuItemById: (id) => items[id] ?? null,
				}),
			},
		};
		const fakeMainModule = hasRequire
			? {
					require(name) {
						if (this !== fakeMainModule) {
							throw new TypeError(
								"mainModule.require called without mainModule receiver",
							);
						}
						requireReceiverChecks += 1;
						return name === "electron" ? fakeElectron : null;
					},
				}
			: {};
		const fakeProcess = {
			pid: actualPid,
			mainModule: fakeMainModule,
		};
		const cdp = {
			evaluate: async (expr) => {
				if (expr.includes("claimDiagnosticWindowOwner")) {
					const m = expr.match(DIAG_OWNER_NONCE_RE);
					rendererOwner = m?.[1] ?? null;
					return {
						href: "file:///app/out/renderer/index.html#/chat",
						title: "Local Operator",
					};
				}
				if (expr.includes("clearDiagnosticWindowOwner")) {
					rendererOwner = null;
					return true;
				}
				return null;
			},
		};
		const attachNode = async () => ({
			evaluate: async (expr) => {
				const fn = new Function("process", `return (${expr});`);
				return await fn(fakeProcess);
			},
			close: () => {
				mainClosed = true;
			},
		});
		return {
			cdp,
			attachNode,
			menuCalls,
			state: () => ({
				rendererOwner,
				zoom,
				mainClosed,
				requireReceiverChecks,
			}),
		};
	};

	const pidMismatch = makeMockEnv({ actualPid: 9999 });
	const badPid = await attachMainWindowZoomBridge({
		app: { pid: 4242, inspectPort: 9229 },
		attachNode: pidMismatch.attachNode,
		cdp: pidMismatch.cdp,
	});
	assert.equal(badPid.ok, false);
	assert.equal(badPid.blocked, "pid_mismatch");
	assert.equal(pidMismatch.state().mainClosed, true);
	assert.equal(pidMismatch.state().rendererOwner, null);

	const noRequire = makeMockEnv({ hasRequire: false });
	const badRequire = await attachMainWindowZoomBridge({
		app: { pid: 4242, inspectPort: 9229 },
		attachNode: noRequire.attachNode,
		cdp: noRequire.cdp,
	});
	assert.equal(badRequire.ok, false);
	assert.equal(badRequire.blocked, "main_require_unavailable");
	assert.equal(noRequire.state().mainClosed, true);

	const visibleWin = makeMockEnv({ visible: true });
	const badVis = await attachMainWindowZoomBridge({
		app: { pid: 4242, inspectPort: 9229 },
		attachNode: visibleWin.attachNode,
		cdp: visibleWin.cdp,
	});
	assert.equal(badVis.ok, false);
	assert.equal(badVis.blocked, "matched_window_visible");

	const missingMenu = makeMockEnv({ hasZoomMenu: false });
	const badMenu = await attachMainWindowZoomBridge({
		app: { pid: 4242, inspectPort: 9229 },
		attachNode: missingMenu.attachNode,
		cdp: missingMenu.cdp,
	});
	assert.equal(badMenu.ok, false);
	assert.equal(badMenu.blocked, "required_view_menu_items_unavailable");

	const okEnv = makeMockEnv();
	const bound = await attachMainWindowZoomBridge({
		app: { pid: 4242, inspectPort: 9229 },
		attachNode: okEnv.attachNode,
		cdp: okEnv.cdp,
	});
	assert.equal(bound.ok, true);
	assert.equal(okEnv.state().rendererOwner, null);
	const metrics = await bound.readWindowMetrics();
	assert.equal(metrics.ok, true);
	assert.equal(metrics.zoomFactor, 1);
	const zoomed = await bound.invokeMenu("app-zoom-in");
	assert.equal(zoomed.ok, true);
	assert.equal(zoomed.beforeZoom, 1);
	assert.equal(zoomed.afterZoom, 1.1);
	assert.deepEqual(okEnv.menuCalls[0], {
		id: "app-zoom-in",
		eventIsObject: true,
		targetMatchesWin: true,
		targetMatchesWc: true,
	});
	const reset = await bound.invokeMenu("app-actual-size");
	assert.equal(reset.ok, true);
	assert.equal(reset.afterZoom, 1);
	assert.equal(
		okEnv.state().requireReceiverChecks,
		4,
		"strict-this mainModule.require receiver used in ownership, readWindowMetrics, and both invokeMenu calls",
	);
	bound.close();
	assert.equal(okEnv.state().mainClosed, true);
});

test("runModernAskScrollViewportDiagnostic produces executable viewport proof with enabled real-2x footer primary CTA, realistic surfaces, oracle controls, and bounded teardown", async () => {
	const makeDiagHarness = ({
		coverBreaksNegative = false,
		includeSecondaryWindow = false,
	} = {}) => {
		const state = {
			zoom: 1,
			emulated: null,
			coverMounted: false,
			stepIndex: -1,
			focusedFooterPrimary: false,
			mainClosed: false,
			emulationClearCount: 0,
			capturedLabels: [],
			written: {},
		};
		const stops = [
			{
				marker: "data-lo-ask-bar-next",
				zone: "header",
				role: "button",
				name: "Next question",
			},
			{
				marker: "data-lo-ask-bar-dismiss",
				zone: "header",
				role: "button",
				name: "Dismiss options",
			},
			{
				marker: "data-lo-ask-bar-minimize",
				zone: "header",
				role: "button",
				name: "Minimize questions",
			},
			{
				marker: "data-ask-option",
				zone: "body",
				role: "button",
				name: "Decision 1, option 1",
			},
		];
		const cssWidth = () =>
			state.emulated ? state.emulated.width : Math.round(880 / state.zoom);
		const cssHeight = () =>
			state.emulated ? state.emulated.height : Math.round(900 / state.zoom);
		const realisticSurfaces = () => {
			const width = cssWidth();
			const paneRight = width;
			const paneLeft = width <= 460 ? 16 : 16;
			const paneWidth = paneRight - paneLeft;
			const chatWidth = Math.max(480, paneWidth);
			const askWidth = width <= 460 ? 376 : 720;
			const askLeft = paneLeft + 24;
			const askRight = askLeft + askWidth;
			return {
				paneRow: {
					box: {
						left: paneLeft,
						top: 0,
						right: paneRight,
						bottom: cssHeight(),
						width: paneWidth,
						height: cssHeight(),
					},
					overflowX: "clip",
					overflowY: "clip",
					scrollLeft: 0,
					scrollTop: 0,
					scrollWidth: chatWidth,
					clientWidth: paneWidth,
				},
				chatColumn: {
					box: {
						left: paneLeft,
						top: 0,
						right: paneLeft + chatWidth,
						bottom: cssHeight(),
						width: chatWidth,
						height: cssHeight(),
					},
					overflowX: "visible",
					overflowY: "visible",
					scrollLeft: 0,
					scrollTop: 0,
					scrollWidth: chatWidth,
					clientWidth: chatWidth,
				},
				askBar: {
					box: {
						left: askLeft,
						top: 490,
						right: askRight,
						bottom: 790,
						width: askWidth,
						height: 300,
					},
					overflowX: "visible",
					overflowY: "visible",
					scrollLeft: 0,
					scrollTop: 0,
					scrollWidth: askWidth,
					clientWidth: askWidth,
				},
				askBody: {
					box: {
						left: askLeft,
						top: 540,
						right: askRight,
						bottom: 740,
						width: askWidth,
						height: 200,
					},
					overflowX: "hidden",
					overflowY: "auto",
					scrollLeft: 0,
					scrollTop: 0,
					scrollWidth: askWidth,
					clientWidth: askWidth,
				},
			};
		};
		let rendererOwner = null;
		const win = {
			id: 11,
			isDestroyed: () => false,
			isVisible: () => false,
			isFocused: () => false,
			getTitle: () => "Local Operator",
			getBounds: () => ({ x: 0, y: 0, width: 880, height: 900 }),
			getContentBounds: () => ({ x: 0, y: 0, width: 880, height: 900 }),
			webContents: {
				getURL: () => "file:///app/out/renderer/index.html#/chat",
				getZoomFactor: () => state.zoom,
				executeJavaScript: async () => rendererOwner,
			},
		};
		const secondaryWin = {
			id: 1,
			isDestroyed: () => false,
			isVisible: () => false,
			isFocused: () => false,
			getTitle: () => "Splash",
			getBounds: () => ({ x: 0, y: 0, width: 420, height: 320 }),
			getContentBounds: () => ({ x: 0, y: 0, width: 420, height: 320 }),
			webContents: {
				getURL: () => "about:blank",
				getZoomFactor: () => 1,
				executeJavaScript: async () => null,
			},
		};
		const fakeElectron = {
			BrowserWindow: {
				getAllWindows: () =>
					includeSecondaryWindow ? [secondaryWin, win] : [win],
				fromId: (id) =>
					id === win.id
						? win
						: includeSecondaryWindow && id === secondaryWin.id
							? secondaryWin
							: null,
			},
			Menu: {
				getApplicationMenu: () => ({
					getMenuItemById: (id) =>
						id === "app-actual-size"
							? {
									id,
									label: "Actual Size",
									enabled: true,
									click: (_e, w) => {
										if (w === win) state.zoom = 1;
									},
								}
							: id === "app-zoom-in"
								? {
										id,
										label: "Zoom In",
										enabled: true,
										click: (_e, w) => {
											if (w === win)
												state.zoom = Number((state.zoom + 0.1).toFixed(4));
										},
									}
								: null,
				}),
			},
		};
		const fakeMainModule = {
			require(name) {
				if (this !== fakeMainModule) {
					throw new TypeError(
						"mainModule.require called without mainModule receiver",
					);
				}
				return name === "electron" ? fakeElectron : null;
			},
		};
		const fakeProcess = {
			pid: 5150,
			mainModule: fakeMainModule,
		};
		const cdp = {
			send: async (method, params) => {
				if (method === "Emulation.setDeviceMetricsOverride") {
					state.emulated = { width: params.width, height: params.height };
					return { result: {} };
				}
				if (method === "Emulation.clearDeviceMetricsOverride") {
					state.emulated = null;
					state.emulationClearCount += 1;
					return { result: {} };
				}
				if (method === "Runtime.evaluate") {
					return { result: { result: { objectId: "obj-1" } } };
				}
				if (method === "Accessibility.getPartialAXTree") {
					if (state.focusedFooterPrimary) {
						return {
							result: {
								nodes: [
									{
										ignored: false,
										role: { value: "button" },
										name: { value: "Next" },
									},
								],
							},
						};
					}
					const stop = stops[state.stepIndex] ?? stops[0];
					return {
						result: {
							nodes: [
								{
									ignored: false,
									role: { value: stop.role },
									name: { value: stop.name },
								},
							],
						},
					};
				}
				return { result: {} };
			},
			evaluate: async (expr) => {
				if (expr.includes("claimDiagnosticWindowOwner")) {
					const m = expr.match(DIAG_OWNER_NONCE_RE);
					rendererOwner = m?.[1] ?? null;
					return {
						href: "file:///app/out/renderer/index.html#/chat",
						title: "Local Operator",
					};
				}
				if (
					expr.includes("clearDiagnosticWindowOwner") ||
					expr.includes(
						"Reflect.deleteProperty(globalThis, '__loDiagWindowOwner'",
					)
				) {
					rendererOwner = null;
					return true;
				}
				if (expr.includes("readDiagnosticRendererViewport")) {
					return {
						innerWidth: cssWidth(),
						innerHeight: cssHeight(),
						outerWidth: 880,
						outerHeight: 900,
						devicePixelRatio: 2,
						visualViewport: {
							width: cssWidth(),
							height: cssHeight(),
							scale: 1,
						},
						scrollWidth: cssWidth(),
						clientWidth: cssWidth(),
					};
				}
				if (expr.includes("readDiagnosticFooterPrimaryState")) {
					return {
						present: true,
						disabled: false,
						ariaDisabled: null,
						enabled: true,
						outsideBody: true,
						belowBody: true,
						text: "Next",
					};
				}
				if (expr.includes("injectDiagnosticOcclusionCover")) {
					state.coverMounted = true;
					return {
						mounted: true,
						box: { left: 382, top: 488, width: 24, height: 24 },
					};
				}
				if (expr.includes("removeDiagnosticOcclusionCover")) {
					const had = state.coverMounted ? 1 : 0;
					state.coverMounted = false;
					return { removed: had, remaining: 0 };
				}
				if (expr.includes("readFocusedAskTargetDiagnostic")) {
					const surfaces = realisticSurfaces();
					if (state.focusedFooterPrimary) {
						const primaryHit = {
							summary: 'button[data-lo-ask-bar-primary]("Next")',
							dataMarkers: { "data-lo-ask-bar-primary": "" },
							closestSurface: {
								tag: "button",
								marker: "data-lo-ask-bar-primary",
								value: "",
							},
						};
						return {
							present: true,
							tag: "button",
							inAskSurface: true,
							inBar: true,
							inBody: false,
							isPrimary: true,
							isOption: false,
							zone: "footer",
							markers: {
								own: { "data-lo-ask-bar-primary": "" },
								primary: "data-lo-ask-bar-primary",
							},
							domRole: "button",
							domName: { resolved: "Next" },
							focusVisible: false,
							rawRect: {
								left: 344,
								top: 752,
								right: 408,
								bottom: 780,
								width: 64,
								height: 28,
							},
							clippedRect: {
								left: 344,
								top: 752,
								right: 408,
								bottom: 780,
								width: 64,
								height: 28,
							},
							rawArea: 1792,
							visibleArea: 1792,
							visibleRatio: 1,
							intersects: true,
							clipAncestors: [
								{
									tag: "div",
									markers: { "data-tour-tag": "pane-row" },
									overflowX: "clip",
									overflowY: "clip",
									clipsElementX: false,
									clipsElementY: false,
								},
							],
							samples: [
								{
									kind: "clipped-center",
									x: 376,
									y: 766,
									ownedByTarget: true,
									topHit: primaryHit,
									hitStack: [primaryHit],
								},
								{
									kind: "clipped-tl",
									x: 346,
									y: 754,
									ownedByTarget: true,
									topHit: primaryHit,
									hitStack: [primaryHit],
								},
								{
									kind: "clipped-br",
									x: 406,
									y: 778,
									ownedByTarget: true,
									topHit: primaryHit,
									hitStack: [primaryHit],
								},
							],
							legacyProbe: {
								x: 376,
								y: 766,
								valid: true,
								ownedByTarget: true,
								covered: false,
								topHit: primaryHit,
							},
							surfaces,
							scrollTop: 0,
						};
					}
					const stop = stops[state.stepIndex] ?? stops[0];
					const coveredBySynthetic = state.coverMounted && !coverBreaksNegative;
					const owned = !coveredBySynthetic;
					const topHit = coveredBySynthetic
						? {
								summary: `div[${DIAGNOSTIC_COVER_ATTR}]`,
								dataMarkers: {
									[DIAGNOSTIC_COVER_ATTR]: DIAGNOSTIC_COVER_VALUE,
								},
								closestSurface: {
									tag: "div",
									marker: DIAGNOSTIC_COVER_ATTR,
									value: DIAGNOSTIC_COVER_VALUE,
								},
							}
						: {
								summary: `button[${stop.marker}]("${stop.name}")`,
								dataMarkers: { [stop.marker]: "" },
								closestSurface: {
									tag: "section",
									marker: "data-lo-ask-bar",
									value: "expanded",
								},
							};
					return {
						present: true,
						tag: "button",
						inAskSurface: true,
						inBar: true,
						inBody: stop.zone === "body",
						isPrimary: false,
						isOption: stop.zone === "body",
						zone: stop.zone,
						markers: { own: { [stop.marker]: "" }, primary: stop.marker },
						domRole: stop.role,
						domName: { resolved: stop.name },
						focusVisible: state.stepIndex > 0,
						rawRect: {
							left: 380,
							top: 500,
							right: 408,
							bottom: 528,
							width: 28,
							height: 28,
						},
						clippedRect: {
							left: 380,
							top: 500,
							right: 408,
							bottom: 528,
							width: 28,
							height: 28,
						},
						rawArea: 784,
						visibleArea: 784,
						visibleRatio: 1,
						intersects: true,
						clipAncestors: [
							{
								tag: "div",
								markers: { "data-tour-tag": "pane-row" },
								overflowX: "clip",
								overflowY: "clip",
								clipsElementX: false,
								clipsElementY: false,
							},
						],
						samples: [
							{
								kind: "clipped-center",
								x: 394,
								y: 514,
								ownedByTarget: owned,
								topHit,
								hitStack: [topHit],
							},
							{
								kind: "clipped-tl",
								x: 382,
								y: 502,
								ownedByTarget: owned,
								topHit,
								hitStack: [topHit],
							},
							{
								kind: "clipped-br",
								x: 406,
								y: 526,
								ownedByTarget: owned,
								topHit,
								hitStack: [topHit],
							},
						],
						legacyProbe: {
							x: 394,
							y: 514,
							valid: true,
							ownedByTarget: owned,
							covered: !owned,
							topHit,
						},
						surfaces,
						scrollTop: 0,
					};
				}
				return true;
			},
		};
		const ctx = {
			kind: "control",
			cdp,
			app: { pid: 5150, inspectPort: 9229 },
			attachNode: async () => ({
				evaluate: async (expr) => {
					const fn = new Function("process", `return (${expr});`);
					return await fn(fakeProcess);
				},
				close: () => {
					state.mainClosed = true;
				},
			}),
			captureDiagnostic: async (label) => {
				state.capturedLabels.push(label);
				return { label };
			},
			writeDiagnostic: (filename, payload) => {
				state.written[filename] = structuredClone(payload);
				return `/tmp/${filename}`;
			},
		};
		const helpers = {
			waitMs: async () => {},
			resetScroll: async () => {},
			focusOn: async (selector) => {
				if (
					typeof selector === "string" &&
					selector.includes("data-lo-ask-bar-primary")
				) {
					state.focusedFooterPrimary = true;
					return true;
				}
				state.focusedFooterPrimary = false;
				state.stepIndex = 0;
				return true;
			},
			keyPress: async () => {
				state.focusedFooterPrimary = false;
				state.stepIndex += 1;
			},
		};
		return { ctx, helpers, state };
	};

	const good = makeDiagHarness();
	const receipt = await runModernAskScrollViewportDiagnostic(
		good.ctx,
		good.helpers,
	);
	assert.equal(receipt.status, "COMPLETE");
	assert.equal(receipt.capturesExpected, true);
	assert.equal(receipt.oracleControls.ok, true);
	assert.equal(receipt.oracleControls.countedAsProductFailure, false);
	assert.equal(
		receipt.oracleControls.coverNegative.sawSyntheticCoverOwner,
		true,
	);
	assert.equal(receipt.oracleControls.recovery.pass, true);
	assert.equal(receipt.zoomMemo.selectedStep, 10);
	assert.equal(receipt.zoomMemo.measuredInnerWidth, 440);
	assert.equal(receipt.modes.actual_size.summary.headerFailedCount, 0);
	assert.equal(receipt.modes.app_zoom.summary.headerFailedCount, 0);
	assert.equal(receipt.modes.app_zoom.surfaces.paneRow.box.width, 424);
	assert.equal(receipt.modes.app_zoom.surfaces.chatColumn.box.width, 480);
	assert.equal(receipt.modes.app_zoom.surfaces.askBar.box.width, 376);
	assert.equal(receipt.modes.app_zoom.footerPrimary.status, "recorded");
	assert.equal(receipt.modes.app_zoom.footerPrimary.via, "direct-focus");
	assert.equal(receipt.comparison.app_zoom.footerPrimary.status, "recorded");
	assert.equal(receipt.modes.emulated_440x1024.summary.headerFailedCount, 0);
	assert.equal(good.state.coverMounted, false, "cover removed in finally");
	assert.equal(good.state.zoom, 1, "zoom restored to Actual Size in finally");
	assert.equal(good.state.emulated, null, "emulation cleared in finally");
	assert.equal(good.state.mainClosed, true, "inspector closed in finally");
	assert(
		good.state.written["viewport-diagnostic.json"]?.status === "COMPLETE",
		"receipt persisted to output directory",
	);
	assert(
		good.state.capturedLabels.includes("control-diag-zoom-s0-footer-primary"),
		"footer primary frame captured at real app 2x zoom",
	);
	assert(
		good.state.capturedLabels.length >= 11,
		"focused diagnostic frames persisted across all three modes and footer primary",
	);
	assert.doesNotThrow(() =>
		assertModernAskScrollViewportProof(receipt, "control"),
	);

	/* Recorded pre-#2336 baseline provenance stays exported and immutable. */
	assert.equal(ASK_BAR_ZOOM_FIT_BASELINE.fixPr, 2336);
	assert.equal(ASK_BAR_ZOOM_FIT_BASELINE.fixedMainCommit, "d12cefe9ec62");
	assert.equal(ASK_BAR_ZOOM_FIT_BASELINE.recordedVisibleRatio, 0.2857);
	assert.deepEqual(
		ASK_BAR_ZOOM_FIT_BASELINE.recordedNegativeRuns.map((r) => r.runId),
		["48659866834", "48676952074"],
	);

	const brokenNeg = makeDiagHarness({ coverBreaksNegative: true });
	await assert.rejects(
		() =>
			runModernAskScrollViewportDiagnostic(brokenNeg.ctx, brokenNeg.helpers),
		DIAG_ORACLE_BLOCKED_RE,
	);
	assert.equal(
		brokenNeg.state.written["viewport-diagnostic.json"]?.status,
		"BLOCKED",
	);
	assert.equal(brokenNeg.state.coverMounted, false);
	assert.equal(brokenNeg.state.zoom, 1);
	assert.equal(brokenNeg.state.mainClosed, true);

	/* Explicit negative proofs for assertModernAskScrollViewportProof (no false greens). */
	const cloneAndMutate = (mutate) => {
		const copy = structuredClone(receipt);
		mutate(copy);
		return copy;
	};
	const findAppZoomMinimize = (r) =>
		r.modes.app_zoom.steps.find(
			(s) => s.reading?.markers?.primary === "data-lo-ask-bar-minimize",
		);

	/* 1) Exact recorded pre-#2336 clipped Minimize questions sliver (8x28, visibleRatio 0.2857, predicate.pass: true) MUST FAIL. */
	assert.throws(
		() =>
			assertModernAskScrollViewportProof(
				cloneAndMutate((r) => {
					const min = findAppZoomMinimize(r);
					min.predicate = { ...min.predicate, pass: true };
					min.reading.rawRect = {
						left: 416,
						top: 500,
						right: 444,
						bottom: 528,
						width: 28,
						height: 28,
					};
					min.reading.clippedRect = {
						left: 416,
						top: 500,
						right: 424,
						bottom: 528,
						width: 8,
						height: 28,
					};
					min.reading.rawArea = 784;
					min.reading.visibleArea = 224;
					min.reading.visibleRatio = 0.2857;
					min.reading.intersects = true;
					min.reading.clipAncestors = [
						{
							tag: "div",
							markers: { "data-tour-tag": "pane-row" },
							overflowX: "clip",
							overflowY: "clip",
							clipsElementX: true,
							clipsElementY: false,
						},
					];
				}),
				"control",
			),
		DIAG_CLIPPED_RE,
		"recorded pre-#2336 8x28 visibleRatio=0.2857 clipped Minimize sliver must fail even with predicate.pass=true",
	);

	/* 2) Missing / disabled / clipped / not-outsideBody / not-belowBody footerPrimary at real 2x MUST FAIL. */
	assert.throws(
		() =>
			assertModernAskScrollViewportProof(
				cloneAndMutate((r) => {
					r.modes.app_zoom.footerPrimary = null;
				}),
				"control",
			),
		DIAG_FOOTER_PRIMARY_RE,
	);
	assert.throws(
		() =>
			assertModernAskScrollViewportProof(
				cloneAndMutate((r) => {
					r.modes.app_zoom.footerPrimary.status = "disabled";
					r.modes.app_zoom.footerPrimary.enabled = false;
					r.modes.app_zoom.footerPrimary.disabled = true;
				}),
				"control",
			),
		DIAG_FOOTER_PRIMARY_RE,
	);
	assert.throws(
		() =>
			assertModernAskScrollViewportProof(
				cloneAndMutate((r) => {
					r.modes.app_zoom.footerPrimary.ariaDisabled = "true";
				}),
				"control",
			),
		DIAG_FOOTER_PRIMARY_RE,
	);
	assert.throws(
		() =>
			assertModernAskScrollViewportProof(
				cloneAndMutate((r) => {
					r.modes.app_zoom.footerPrimary.reading.clippedRect = {
						left: 344,
						top: 752,
						right: 376,
						bottom: 780,
						width: 32,
						height: 28,
					};
					r.modes.app_zoom.footerPrimary.reading.visibleRatio = 0.5;
					r.modes.app_zoom.footerPrimary.reading.clipAncestors[0].clipsElementX = true;
				}),
				"control",
			),
		DIAG_CLIPPED_RE,
	);
	assert.throws(
		() =>
			assertModernAskScrollViewportProof(
				cloneAndMutate((r) => {
					r.modes.app_zoom.footerPrimary.outsideBody = false;
				}),
				"control",
			),
		DIAG_FOOTER_PRIMARY_RE,
	);
	assert.throws(
		() =>
			assertModernAskScrollViewportProof(
				cloneAndMutate((r) => {
					r.modes.app_zoom.footerPrimary.belowBody = false;
				}),
				"control",
			),
		DIAG_FOOTER_PRIMARY_RE,
	);

	/* 3) focusVisible: false on Tab-reached Minimize questions at real 2x MUST FAIL. */
	assert.throws(
		() =>
			assertModernAskScrollViewportProof(
				cloneAndMutate((r) => {
					findAppZoomMinimize(r).reading.focusVisible = false;
				}),
				"control",
			),
		DIAG_FOCUS_VISIBLE_RE,
	);

	/* 4) Broken cover negative, uncleaned cover, and teardown failures MUST FAIL. */
	assert.throws(
		() =>
			assertModernAskScrollViewportProof(
				cloneAndMutate((r) => {
					r.oracleControls.coverNegative.pass = true;
				}),
				"control",
			),
		DIAG_ORACLE_PROOF_RE,
	);
	assert.throws(
		() =>
			assertModernAskScrollViewportProof(
				cloneAndMutate((r) => {
					r.oracleControls.cleanup.remaining = 1;
				}),
				"control",
			),
		DIAG_ORACLE_PROOF_RE,
	);
	assert.throws(
		() =>
			assertModernAskScrollViewportProof(
				cloneAndMutate((r) => {
					r.cleanup.coverRemoved = false;
				}),
				"control",
			),
		DIAG_CLEANUP_RE,
	);
	assert.throws(
		() =>
			assertModernAskScrollViewportProof(
				cloneAndMutate((r) => {
					r.cleanup.errors = ["restoreZoom: timeout"];
				}),
				"control",
			),
		DIAG_CLEANUP_RE,
	);
	assert.throws(
		() =>
			assertModernAskScrollViewportProof(
				cloneAndMutate((r) => {
					r.cleanup.zoomRestored = false;
				}),
				"control",
			),
		DIAG_CLEANUP_RE,
	);
	assert.throws(
		() =>
			assertModernAskScrollViewportProof(
				cloneAndMutate((r) => {
					r.cleanup.emulationCleared = false;
				}),
				"control",
			),
		DIAG_CLEANUP_RE,
	);
	assert.throws(
		() =>
			assertModernAskScrollViewportProof(
				cloneAndMutate((r) => {
					r.cleanup.inspectorClosed = false;
				}),
				"control",
			),
		DIAG_CLEANUP_RE,
	);

	/* 5) Broken pane-row clip, collapsed chatColumn floor, askBar overflow, or missing surfaces MUST FAIL. */
	assert.throws(
		() =>
			assertModernAskScrollViewportProof(
				cloneAndMutate((r) => {
					r.modes.app_zoom.surfaces = null;
				}),
				"control",
			),
		DIAG_SURFACES_MISSING_RE,
	);
	assert.throws(
		() =>
			assertModernAskScrollViewportProof(
				cloneAndMutate((r) => {
					r.modes.app_zoom.surfaces.paneRow = null;
				}),
				"control",
			),
		DIAG_SURFACES_MISSING_RE,
	);
	assert.throws(
		() =>
			assertModernAskScrollViewportProof(
				cloneAndMutate((r) => {
					r.modes.app_zoom.surfaces.chatColumn = null;
				}),
				"control",
			),
		DIAG_SURFACES_MISSING_RE,
	);
	assert.throws(
		() =>
			assertModernAskScrollViewportProof(
				cloneAndMutate((r) => {
					r.modes.app_zoom.surfaces.askBar = null;
				}),
				"control",
			),
		DIAG_SURFACES_MISSING_RE,
	);
	assert.throws(
		() =>
			assertModernAskScrollViewportProof(
				cloneAndMutate((r) => {
					r.modes.app_zoom.surfaces.paneRow.overflowX = "visible";
				}),
				"control",
			),
		DIAG_PANE_ROW_RE,
	);
	assert.throws(
		() =>
			assertModernAskScrollViewportProof(
				cloneAndMutate((r) => {
					r.modes.app_zoom.surfaces.paneRow.scrollLeft = 12;
				}),
				"control",
			),
		DIAG_PANE_ROW_RE,
	);
	assert.throws(
		() =>
			assertModernAskScrollViewportProof(
				cloneAndMutate((r) => {
					r.modes.app_zoom.surfaces.chatColumn.box.width = 424;
				}),
				"control",
			),
		DIAG_PANE_ROW_RE,
	);
	assert.throws(
		() =>
			assertModernAskScrollViewportProof(
				cloneAndMutate((r) => {
					r.modes.app_zoom.surfaces.askBar.box.right = 456;
				}),
				"control",
			),
		DIAG_PANE_ROW_RE,
	);

	/*
	 * 6) Real macOS Electron ownership (run 48676952074): windowCount: 2 with a
	 * single matched hidden renderer (matchedWindowCount: 1) MUST PASS, while
	 * mismatched matchedWindowCount / ownerMatched / urlMatches / windowId MUST FAIL.
	 */
	assert.equal(receipt.ownership.matchedWindowCount, 1);
	const twoWin = makeDiagHarness({ includeSecondaryWindow: true });
	const twoWinReceipt = await runModernAskScrollViewportDiagnostic(
		twoWin.ctx,
		twoWin.helpers,
	);
	assert.equal(twoWinReceipt.ownership.windowCount, 2);
	assert.equal(twoWinReceipt.ownership.matchedWindowCount, 1);
	assert.doesNotThrow(() =>
		assertModernAskScrollViewportProof(twoWinReceipt, "candidate"),
	);
	assert.doesNotThrow(() =>
		assertModernAskScrollViewportProof(
			cloneAndMutate((r) => {
				r.ownership.windowCount = 2;
				r.ownership.matchedWindowCount = 1;
				r.ownership.windowId = 2;
				r.ownership.window.id = 2;
			}),
			"candidate",
		),
	);
	assert.throws(
		() =>
			assertModernAskScrollViewportProof(
				cloneAndMutate((r) => {
					r.ownership.matchedWindowCount = 2;
				}),
				"candidate",
			),
		DIAG_OWNERSHIP_RE,
	);
	assert.throws(
		() =>
			assertModernAskScrollViewportProof(
				cloneAndMutate((r) => {
					r.ownership.matchedWindowCount = 0;
				}),
				"candidate",
			),
		DIAG_OWNERSHIP_RE,
	);
	assert.throws(
		() =>
			assertModernAskScrollViewportProof(
				cloneAndMutate((r) => {
					r.ownership.window.ownerMatched = false;
				}),
				"candidate",
			),
		DIAG_OWNERSHIP_RE,
	);
	assert.throws(
		() =>
			assertModernAskScrollViewportProof(
				cloneAndMutate((r) => {
					r.ownership.window.urlMatches = false;
				}),
				"candidate",
			),
		DIAG_OWNERSHIP_RE,
	);
	assert.throws(
		() =>
			assertModernAskScrollViewportProof(
				cloneAndMutate((r) => {
					r.ownership.windowId = 999;
				}),
				"candidate",
			),
		DIAG_OWNERSHIP_RE,
	);
});

test("CASES['asks-scroll'].drive with requireViewportDiagnostic proves real 2x zoom + all 4 stress viewports and rejects clipped 2x Minimize or teardown failure", async () => {
	const makeEndToEndStub = (
		leg,
		{ clipMinimizeAtAppZoom = false, failTeardownEmulation = false } = {},
	) => {
		const frames = [];
		const bodyMax = 600;
		const state = {
			zoom: 1,
			emulated: null,
			seenEmulated440: false,
			coverMounted: false,
			diagStepIndex: -1,
			focusedFooterPrimary: false,
			mainClosed: false,
			capturedLabels: [],
			written: {},
			scrollTop: 0,
			tabIndex: -1,
			arrowCount: 0,
			height: 1024,
		};
		const diagStops = [
			{
				marker: "data-lo-ask-bar-next",
				zone: "header",
				role: "button",
				name: "Next question",
			},
			{
				marker: "data-lo-ask-bar-dismiss",
				zone: "header",
				role: "button",
				name: "Dismiss options",
			},
			{
				marker: "data-lo-ask-bar-minimize",
				zone: "header",
				role: "button",
				name: "Minimize questions",
			},
			{
				marker: "data-ask-option",
				zone: "body",
				role: "button",
				name: "Decision 1, option 1",
			},
		];
		const tabStops = [
			{
				what: "button|Decline",
				zone: "header",
				isPrimary: false,
				isOption: false,
			},
			{
				what: "button|Minimize",
				zone: "header",
				isPrimary: false,
				isOption: false,
			},
			...Array.from({ length: 12 }, (_, idx) => ({
				what: `button|Decision 1, option ${idx + 1}`,
				zone: "body",
				isPrimary: false,
				isOption: true,
				scroll: Math.min(bodyMax, (idx + 1) * 45),
			})),
			{
				what: "button|Other",
				zone: "body",
				isPrimary: false,
				isOption: false,
				scroll: bodyMax,
			},
			{
				what: "button|Next",
				zone: "footer",
				isPrimary: true,
				isOption: false,
			},
		];
		const cssWidth = () =>
			state.emulated ? state.emulated.width : Math.round(880 / state.zoom);
		const cssHeight = () =>
			state.emulated ? state.emulated.height : Math.round(900 / state.zoom);
		let rendererOwner = null;
		const win = {
			id: 21,
			isDestroyed: () => false,
			isVisible: () => false,
			isFocused: () => false,
			getTitle: () => "Local Operator",
			getBounds: () => ({ x: 0, y: 0, width: 880, height: 900 }),
			getContentBounds: () => ({ x: 0, y: 0, width: 880, height: 900 }),
			webContents: {
				getURL: () => "file:///app/out/renderer/index.html#/chat",
				getZoomFactor: () => state.zoom,
				executeJavaScript: async () => rendererOwner,
			},
		};
		const fakeElectron = {
			BrowserWindow: {
				getAllWindows: () => [win],
				fromId: (id) => (id === win.id ? win : null),
			},
			Menu: {
				getApplicationMenu: () => ({
					getMenuItemById: (id) =>
						id === "app-actual-size"
							? {
									id,
									label: "Actual Size",
									enabled: true,
									click: (_e, w) => {
										if (w === win) state.zoom = 1;
									},
								}
							: id === "app-zoom-in"
								? {
										id,
										label: "Zoom In",
										enabled: true,
										click: (_e, w) => {
											if (w === win)
												state.zoom = Number((state.zoom + 0.1).toFixed(4));
										},
									}
								: null,
				}),
			},
		};
		const fakeMainModule = {
			require(name) {
				if (this !== fakeMainModule) {
					throw new TypeError(
						"mainModule.require called without mainModule receiver",
					);
				}
				return name === "electron" ? fakeElectron : null;
			},
		};
		const fakeProcess = { pid: 6160, mainModule: fakeMainModule };
		const readBody = () => {
			const bodyClient = Math.round(state.height * 0.28);
			const bodyTop = Math.max(120, state.height - bodyClient - 120);
			const bodyBottom = bodyTop + bodyClient;
			const footerTop = bodyBottom + 8;
			return {
				present: true,
				bar: {
					mode: "expanded",
					surfaces: true,
					ariaLabel: "Agent questions",
					tabIndex: "-1",
				},
				body: {
					scrollTop: state.scrollTop,
					max: bodyMax,
					client: bodyClient,
					tabIndex: null,
					contain: "contain",
					box: {
						top: bodyTop,
						bottom: bodyBottom,
						left: 24,
						right: 440,
						height: bodyClient,
						width: 416,
					},
				},
				footer: {
					present: true,
					outsideBody: true,
					belowBody: true,
					inViewport: footerTop >= 0 && footerTop + 28 <= state.height + 1,
					hitTestable: true,
					hit: "button[primary]",
					text: "Next",
					disabled: false,
					box: {
						top: footerTop,
						bottom: footerTop + 28,
						left: 372,
						right: 436,
						height: 28,
						width: 64,
					},
				},
				active:
					state.arrowCount > 0
						? {
								inBar: true,
								inBody: true,
								isOption: true,
								covered: false,
								inBodyPort: true,
								what: "button|Decision 1, option 6",
							}
						: null,
			};
		};
		return {
			frames,
			state,
			ctx: {
				kind: leg,
				requireViewportDiagnostic: true,
				app: { pid: 6160, inspectPort: 9229 },
				attachNode: async () => ({
					evaluate: async (expr) => {
						const fn = new Function("process", `return (${expr});`);
						return await fn(fakeProcess);
					},
					close: () => {
						state.mainClosed = true;
					},
				}),
				captureDiagnostic: async (label) => {
					state.capturedLabels.push(label);
					return { label };
				},
				writeDiagnostic: (filename, payload) => {
					state.written[filename] = structuredClone(payload);
					return `/tmp/${filename}`;
				},
				pause: async () => {},
				env:
					leg === "control"
						? { ASKS_CONTROL_HAS_ASK_BAR: "1" }
						: { ASKS_CANDIDATE_HAS_ASK_BAR: "1" },
				wait: async () => {},
				press: async () => {},
				pressEscape: async () => {},
				fixtureMode: async () => {},
				session: async () => {},
				facts: async () => ({
					state: {},
					dom: { ask: false, askBar: { mode: "expanded" }, panes: [] },
				}),
				frame: async (label) => {
					const f = { label };
					frames.push(f);
					return f;
				},
				stamp: (key, value) => {
					frames.at(-1)[key] = value;
					return frames.at(-1);
				},
				cdp: {
					send: async (method, params) => {
						if (method === "Emulation.setDeviceMetricsOverride") {
							state.emulated = { width: params.width, height: params.height };
							state.height = params.height;
							if (params.width === 440 && params.height === 1024) {
								state.seenEmulated440 = true;
							}
							return { result: {} };
						}
						if (method === "Emulation.clearDeviceMetricsOverride") {
							if (failTeardownEmulation && state.seenEmulated440) {
								throw new Error("simulated clearDeviceMetricsOverride failure");
							}
							state.emulated = null;
							return { result: {} };
						}
						if (method === "Runtime.evaluate") {
							return { result: { result: { objectId: "obj-e2e" } } };
						}
						if (method === "Accessibility.getPartialAXTree") {
							if (state.focusedFooterPrimary) {
								return {
									result: {
										nodes: [
											{
												ignored: false,
												role: { value: "button" },
												name: { value: "Next" },
											},
										],
									},
								};
							}
							const stop = diagStops[state.diagStepIndex] ?? diagStops[0];
							return {
								result: {
									nodes: [
										{
											ignored: false,
											role: { value: stop.role },
											name: { value: stop.name },
										},
									],
								},
							};
						}
						if (
							method === "Input.dispatchMouseEvent" &&
							params.type === "mouseWheel"
						) {
							if (params.deltaY > 0) {
								state.scrollTop = Math.min(bodyMax, state.scrollTop + 30);
							} else if (params.deltaY < 0) {
								state.scrollTop = Math.max(0, state.scrollTop - 30);
							}
						} else if (
							method === "Input.dispatchKeyEvent" &&
							params.type === "rawKeyDown"
						) {
							if (params.key === "ArrowDown") {
								state.arrowCount += 1;
								state.scrollTop = Math.min(bodyMax, state.scrollTop + 40);
							} else if (params.key === "Tab") {
								state.focusedFooterPrimary = false;
								state.diagStepIndex += 1;
								state.tabIndex += 1;
								const stop = tabStops[state.tabIndex];
								if (stop?.scroll !== undefined) state.scrollTop = stop.scroll;
							}
						}
						return { result: {} };
					},
					evaluate: async (expr) => {
						if (expr === "window.devicePixelRatio") return 2;
						if (expr.includes("claimDiagnosticWindowOwner")) {
							const m = expr.match(DIAG_OWNER_NONCE_RE);
							rendererOwner = m?.[1] ?? null;
							return {
								href: "file:///app/out/renderer/index.html#/chat",
								title: "Local Operator",
							};
						}
						if (
							expr.includes("clearDiagnosticWindowOwner") ||
							expr.includes(
								"Reflect.deleteProperty(globalThis, '__loDiagWindowOwner'",
							)
						) {
							rendererOwner = null;
							return true;
						}
						if (expr.includes("readDiagnosticRendererViewport")) {
							return {
								innerWidth: cssWidth(),
								innerHeight: cssHeight(),
								outerWidth: 880,
								outerHeight: 900,
								devicePixelRatio: 2,
								visualViewport: {
									width: cssWidth(),
									height: cssHeight(),
									scale: 1,
								},
								scrollWidth: cssWidth(),
								clientWidth: cssWidth(),
							};
						}
						if (expr.includes("readDiagnosticFooterPrimaryState")) {
							return {
								present: true,
								disabled: false,
								ariaDisabled: null,
								enabled: true,
								outsideBody: true,
								belowBody: true,
								text: "Next",
							};
						}
						if (expr.includes("injectDiagnosticOcclusionCover")) {
							state.coverMounted = true;
							return {
								mounted: true,
								box: { left: 382, top: 488, width: 24, height: 24 },
							};
						}
						if (expr.includes("removeDiagnosticOcclusionCover")) {
							const had = state.coverMounted ? 1 : 0;
							state.coverMounted = false;
							return { removed: had, remaining: 0 };
						}
						if (expr.includes("readFocusedAskTargetDiagnostic")) {
							const width = cssWidth();
							const paneWidth = width - 16;
							const chatWidth = Math.max(480, paneWidth);
							const askWidth = width <= 460 ? 376 : 720;
							const surfaces = {
								paneRow: {
									box: {
										left: 16,
										top: 0,
										right: width,
										bottom: cssHeight(),
										width: paneWidth,
										height: cssHeight(),
									},
									overflowX: "clip",
									overflowY: "clip",
									scrollLeft: 0,
									scrollTop: 0,
									scrollWidth: chatWidth,
									clientWidth: paneWidth,
								},
								chatColumn: {
									box: {
										left: 16,
										top: 0,
										right: 16 + chatWidth,
										bottom: cssHeight(),
										width: chatWidth,
										height: cssHeight(),
									},
									overflowX: "visible",
									overflowY: "visible",
									scrollLeft: 0,
									scrollTop: 0,
									scrollWidth: chatWidth,
									clientWidth: chatWidth,
								},
								askBar: {
									box: {
										left: 40,
										top: 490,
										right: 40 + askWidth,
										bottom: 790,
										width: askWidth,
										height: 300,
									},
									overflowX: "visible",
									overflowY: "visible",
									scrollLeft: 0,
									scrollTop: 0,
									scrollWidth: askWidth,
									clientWidth: askWidth,
								},
							};
							if (state.focusedFooterPrimary) {
								const primaryHit = {
									summary: 'button[data-lo-ask-bar-primary]("Next")',
									dataMarkers: { "data-lo-ask-bar-primary": "" },
								};
								return {
									present: true,
									tag: "button",
									inAskSurface: true,
									inBar: true,
									inBody: false,
									isPrimary: true,
									isOption: false,
									zone: "footer",
									markers: {
										own: { "data-lo-ask-bar-primary": "" },
										primary: "data-lo-ask-bar-primary",
									},
									domRole: "button",
									domName: { resolved: "Next" },
									focusVisible: false,
									rawRect: {
										left: 344,
										top: 752,
										right: 408,
										bottom: 780,
										width: 64,
										height: 28,
									},
									clippedRect: {
										left: 344,
										top: 752,
										right: 408,
										bottom: 780,
										width: 64,
										height: 28,
									},
									rawArea: 1792,
									visibleArea: 1792,
									visibleRatio: 1,
									intersects: true,
									clipAncestors: [
										{
											tag: "div",
											markers: { "data-tour-tag": "pane-row" },
											overflowX: "clip",
											overflowY: "clip",
											clipsElementX: false,
											clipsElementY: false,
										},
									],
									samples: [
										{
											kind: "clipped-center",
											x: 376,
											y: 766,
											ownedByTarget: true,
											topHit: primaryHit,
											hitStack: [primaryHit],
										},
									],
									legacyProbe: {
										x: 376,
										y: 766,
										valid: true,
										ownedByTarget: true,
										covered: false,
										topHit: primaryHit,
									},
									surfaces,
									scrollTop: 0,
								};
							}
							const stop = diagStops[state.diagStepIndex] ?? diagStops[0];
							const isAppZoomClippedMinimize =
								clipMinimizeAtAppZoom &&
								!state.emulated &&
								state.zoom >= 1.9 &&
								stop.marker === "data-lo-ask-bar-minimize";
							const owned = !state.coverMounted;
							const topHit = state.coverMounted
								? {
										summary: `div[${DIAGNOSTIC_COVER_ATTR}]`,
										dataMarkers: {
											[DIAGNOSTIC_COVER_ATTR]: DIAGNOSTIC_COVER_VALUE,
										},
									}
								: {
										summary: `button[${stop.marker}]("${stop.name}")`,
										dataMarkers: { [stop.marker]: "" },
									};
							return {
								present: true,
								tag: "button",
								inAskSurface: true,
								inBar: true,
								inBody: stop.zone === "body",
								isPrimary: false,
								isOption: stop.zone === "body",
								zone: stop.zone,
								markers: { own: { [stop.marker]: "" }, primary: stop.marker },
								domRole: stop.role,
								domName: { resolved: stop.name },
								focusVisible: state.diagStepIndex > 0,
								rawRect: {
									left: isAppZoomClippedMinimize ? 416 : 380,
									top: 500,
									right: isAppZoomClippedMinimize ? 444 : 408,
									bottom: 528,
									width: 28,
									height: 28,
								},
								clippedRect: isAppZoomClippedMinimize
									? {
											left: 416,
											top: 500,
											right: 424,
											bottom: 528,
											width: 8,
											height: 28,
										}
									: {
											left: 380,
											top: 500,
											right: 408,
											bottom: 528,
											width: 28,
											height: 28,
										},
								rawArea: 784,
								visibleArea: isAppZoomClippedMinimize ? 224 : 784,
								visibleRatio: isAppZoomClippedMinimize ? 0.2857 : 1,
								intersects: true,
								clipAncestors: [
									{
										tag: "div",
										markers: { "data-tour-tag": "pane-row" },
										overflowX: "clip",
										overflowY: "clip",
										clipsElementX: isAppZoomClippedMinimize,
										clipsElementY: false,
									},
								],
								samples: [
									{
										kind: "clipped-center",
										x: isAppZoomClippedMinimize ? 420 : 394,
										y: 514,
										ownedByTarget: owned,
										topHit,
										hitStack: [topHit],
									},
								],
								legacyProbe: {
									x: isAppZoomClippedMinimize ? 420 : 394,
									y: 514,
									valid: true,
									ownedByTarget: owned,
									covered: !owned,
									topHit,
								},
								surfaces,
								scrollTop: 0,
							};
						}
						if (expr.includes("scrollTop = 0")) {
							state.scrollTop = 0;
							state.arrowCount = 0;
							state.tabIndex = -1;
							return null;
						}
						if (expr.includes("scrollHeight - b.clientHeight")) {
							state.scrollTop = bodyMax;
							return null;
						}
						if (expr.includes("scrollModernAskBarOption")) {
							state.scrollTop = Math.min(
								bodyMax,
								Math.max(200, Math.round(bodyMax / 2)),
							);
							return state.scrollTop;
						}
						if (expr.includes("pointOnModernAskBar")) {
							const isOpt = expr.includes("data-ask-option");
							return {
								x: 200,
								y: 500,
								hit: isOpt ? "button[option-row]" : "p[question]",
							};
						}
						if (
							expr.includes(".focus(); return document.activeElement === el")
						) {
							if (expr.includes("data-lo-ask-bar-primary")) {
								state.focusedFooterPrimary = true;
								return true;
							}
							state.focusedFooterPrimary = false;
							state.diagStepIndex = 0;
							state.tabIndex = -1;
							return true;
						}
						if (expr.includes("tabWalkModernAskBar")) {
							const stop = tabStops[state.tabIndex];
							if (!stop) return { left: true, what: "textarea|Message" };
							return {
								what: stop.what,
								zone: stop.zone,
								isOption: stop.isOption,
								isPrimary: stop.isPrimary,
								covered: false,
								under: stop.what,
								inBodyPort: true,
								inViewport: true,
								scrollTop: state.scrollTop,
							};
						}
						if (expr.includes("readModernAskBarScroll")) {
							return readBody();
						}
						return true;
					},
				},
			},
		};
	};

	for (const leg of ["control", "candidate"]) {
		const healthy = makeEndToEndStub(leg);
		await CASES["asks-scroll"].drive(healthy.ctx);
		for (const label of CASES["asks-scroll"].frames[leg]) {
			assert(
				healthy.frames.some((f) => f.label === label),
				`${leg}: missing modern asks-scroll frame ${label}`,
			);
		}
		const stamped = healthy.frames.find((f) => f.label === "long-ask-440x1024");
		assert.equal(stamped?.viewportDiagnostic?.status, "COMPLETE");
		assert.equal(
			stamped?.viewportDiagnostic?.modes?.app_zoom?.footerPrimary?.status,
			"recorded",
		);
		assert.equal(healthy.state.mainClosed, true);
		assert.equal(healthy.state.zoom, 1);
	}

	const clipped2x = makeEndToEndStub("candidate", {
		clipMinimizeAtAppZoom: true,
	});
	await assert.rejects(
		() => CASES["asks-scroll"].drive(clipped2x.ctx),
		DIAG_CLIPPED_RE,
	);
	assert.equal(
		clipped2x.state.written["viewport-diagnostic.json"]?.status,
		"COMPLETE",
		"diagnostic receipt still persisted before proof rejection",
	);
	assert.equal(clipped2x.state.zoom, 1, "zoom restored before proof rejection");
	assert.equal(clipped2x.state.mainClosed, true);

	const badTeardown = makeEndToEndStub("candidate", {
		failTeardownEmulation: true,
	});
	await assert.rejects(
		() => CASES["asks-scroll"].drive(badTeardown.ctx),
		DIAG_EMULATION_CLEARED_RE,
	);
	assert.equal(
		badTeardown.state.written["viewport-diagnostic.json"]?.cleanup
			?.emulationCleared,
		false,
	);
	assert.equal(badTeardown.state.mainClosed, true);
});

test("buildFocusedTargetReadExpression parses cleanly and computes clip ancestors, intersection, and hit owner", () => {
	const expr = buildFocusedTargetReadExpression();
	const fn = new Function(
		"document",
		"window",
		"getComputedStyle",
		`return (${expr});`,
	);
	const paneRow = {
		tagName: "DIV",
		id: "",
		attributes: [{ name: "data-tour-tag", value: "pane-row" }],
		scrollLeft: 0,
		scrollTop: 0,
		scrollWidth: 480,
		clientWidth: 440,
		parentElement: null,
		textContent: "",
		getAttribute: (name) => (name === "data-tour-tag" ? "pane-row" : null),
		hasAttribute: (name) => name === "data-tour-tag",
		matches: (sel) => sel.includes('data-tour-tag="pane-row"'),
		contains: () => true,
		closest: () => paneRow,
		getBoundingClientRect: () => ({
			left: 0,
			top: 0,
			right: 440,
			bottom: 900,
			width: 440,
			height: 900,
		}),
	};
	const body = {
		tagName: "DIV",
		id: "",
		attributes: [{ name: "data-lo-ask-bar-body", value: "" }],
		scrollLeft: 0,
		scrollTop: 0,
		scrollWidth: 460,
		clientWidth: 460,
		parentElement: paneRow,
		textContent: "",
		getAttribute: () => null,
		hasAttribute: (name) => name === "data-lo-ask-bar-body",
		matches: (sel) => sel.includes("data-lo-ask-bar-body"),
		contains: () => false,
		closest: () => bar,
		getBoundingClientRect: () => ({
			left: 16,
			top: 560,
			right: 464,
			bottom: 760,
			width: 448,
			height: 200,
		}),
	};
	const bar = {
		tagName: "SECTION",
		id: "",
		attributes: [
			{ name: "data-lo-ask-bar", value: "expanded" },
			{ name: "data-lo-ask-surfaces", value: "" },
		],
		scrollLeft: 0,
		scrollTop: 0,
		scrollWidth: 464,
		clientWidth: 464,
		parentElement: paneRow,
		textContent: "",
		getAttribute: (name) => (name === "data-lo-ask-bar" ? "expanded" : null),
		hasAttribute: (name) =>
			name === "data-lo-ask-bar" || name === "data-lo-ask-surfaces",
		matches: (sel) => sel.includes("data-lo-ask-bar"),
		contains: (node) => node === btn || node === body || node === bar,
		closest: () => bar,
		getBoundingClientRect: () => ({
			left: 16,
			top: 510,
			right: 464,
			bottom: 810,
			width: 448,
			height: 300,
		}),
	};
	const btn = {
		tagName: "BUTTON",
		id: "",
		attributes: [
			{ name: "data-lo-ask-bar-minimize", value: "" },
			{ name: "aria-label", value: "Minimize" },
		],
		parentElement: bar,
		textContent: "",
		getAttribute: (name) =>
			name === "aria-label"
				? "Minimize"
				: name === "data-lo-ask-bar-minimize"
					? ""
					: null,
		hasAttribute: (name) =>
			name === "data-lo-ask-bar-minimize" || name === "aria-label",
		matches: (sel) => sel === ":focus-visible",
		contains: (node) => node === btn,
		closest: (sel) =>
			sel.includes("data-lo-ask-surfaces") || sel.includes("data-lo-ask-bar")
				? bar
				: null,
		getBoundingClientRect: () => ({
			left: 428,
			top: 518,
			right: 456,
			bottom: 546,
			width: 28,
			height: 28,
		}),
	};
	const doc = {
		body: {},
		documentElement: {},
		activeElement: btn,
		getElementById: () => null,
		querySelector: (sel) => {
			if (sel === '[data-tour-tag="pane-row"]') return paneRow;
			if (sel === '[data-lo-ask-bar="expanded"]') return bar;
			if (sel === '[data-lo-ask-bar="expanded"] [data-lo-ask-bar-body]')
				return body;
			return null;
		},
		elementFromPoint: (x) => (x < 440 ? btn : paneRow),
		elementsFromPoint: (x) => (x < 440 ? [btn, bar, paneRow] : [paneRow]),
	};
	const win = { innerWidth: 440, innerHeight: 900, devicePixelRatio: 2 };
	const gcs = (node) =>
		node === paneRow
			? { overflowX: "clip", overflowY: "clip", clipPath: "none" }
			: {
					overflowX: "visible",
					overflowY: "visible",
					clipPath: "none",
					outlineStyle: "solid",
					outlineWidth: "2px",
					outlineColor: "rgb(0, 0, 0)",
					boxShadow: "none",
				};

	const result = fn(doc, win, gcs);
	assert.equal(result.present, true);
	assert.equal(result.zone, "header");
	assert.equal(result.markers.primary, "data-lo-ask-bar-minimize");
	assert.equal(result.domRole, "button");
	assert.equal(result.domName.resolved, "Minimize");
	assert.equal(result.focusVisible, true);
	assert.equal(result.clippedRect.left, 428);
	assert.equal(result.clippedRect.right, 440);
	assert.equal(result.visibleArea, 336);
	assert.equal(
		result.clipAncestors.some(
			(anc) => anc.overflowX === "clip" && anc.clipsElementX === true,
		),
		true,
	);
	assert.equal(result.samples[0].ownedByTarget, true);
	assert.equal(
		evaluateFocusedTargetPredicate({
			...result,
			role: result.domRole,
			accessibleName: result.domName.resolved,
		}).pass,
		true,
	);
});
