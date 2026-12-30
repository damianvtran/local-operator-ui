import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, sep } from "node:path";
import { test } from "node:test";
import { build } from "esbuild";
import { blankComments } from "./chrome-keychain.mjs";

/**
 * Contract checks for the launch-window policy.
 *
 * Why these cases: this app is driven by agents on the operator's desktop, and
 * every agent-driven run used to end at `ready-to-show` with `show()`, which
 * activates the app and takes the operator's keyboard focus. The mode switch
 * that removes the grab is only worth anything if it is exact — a mode that
 * half-applies (window hidden but still focusable, page throttled in a run
 * that is measuring rendering) or a size request that silently comes out
 * different from the one an evidence frame is labelled with would each make a
 * headless run quietly unfaithful, which is the failure this file is here to
 * catch.
 *
 * The module is bundled in memory from the shipped TypeScript, the same way
 * `update-robustness.test.mjs` does, so these stay tests of the code that ships.
 */
const bundle = await build({
	stdin: {
		contents: 'export * from "./src/main/window-mode";',
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
});
const {
	DEFAULT_WINDOW_HEIGHT,
	DEFAULT_WINDOW_WIDTH,
	LAUNCHER_KEEP_ALIVE_ENV,
	WINDOW_INTENT_KEY,
	WINDOW_MAX_EDGE,
	WINDOW_MIN_HEIGHT,
	WINDOW_MIN_WIDTH,
	WINDOW_MODE_ENV,
	WINDOW_SIZE_ENV,
	createHeadlessFirstRunSetup,
	describeWindowLaunch,
	hotkeysAllowed,
	parseWindowMode,
	parseWindowSize,
	readWindowIntent,
	resolveHeadlessWindowClose,
	resolveLauncherWatchPlan,
	resolveSecondLaunchShow,
	resolveWindowLaunchPlan,
	windowIntentPayload,
} = await import(
	`data:text/javascript;base64,${Buffer.from(
		bundle.outputFiles[0].text,
	).toString("base64")}`
);

test("only a windowless headless first run defers its last-window close", () => {
	for (const mode of ["normal", "inactive", "headless"]) {
		for (const windowsRemaining of [false, true]) {
			for (const firstRunSetupInFlight of [false, true]) {
				const expected =
					mode !== "headless" || windowsRemaining
						? "ignore"
						: firstRunSetupInFlight
							? "defer"
							: "end";
				assert.equal(
					resolveHeadlessWindowClose({
						mode,
						windowsRemaining,
						firstRunSetupInFlight,
					}),
					expected,
					`${mode}/${windowsRemaining}/${firstRunSetupInFlight}`,
				);
			}
		}
	}
});

function firstRunSetup(t, mode = "headless") {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const events = [];
	const setup = createHeadlessFirstRunSetup({
		mode,
		timeoutMs: 100,
		onDeferred: () => events.push("deferred"),
		onFailure: (reason) => events.push(reason),
	});
	return { setup, events, tick: (ms) => t.mock.timers.tick(ms) };
}

test("installer finally can close before start succeeds; serving close still ends", (t) => {
	const { setup, events, tick } = firstRunSetup(t);
	setup.begin();
	assert.equal(setup.windowClosed(true, false), "ignore");
	tick(100);
	assert.deepEqual(events, [], "no deadline while a window is still present");
	assert.equal(setup.windowClosed(false, false), "defer");
	tick(99);
	assert.equal(setup.settle("reachable"), false);
	assert.equal(setup.failed(), false);
	tick(100);
	assert.deepEqual(events, ["deferred"], "readiness disarms the deadline");
	assert.equal(setup.windowClosed(false, false), "end");
});

test("the first deferred close owns the deadline, even if closes repeat", (t) => {
	const { setup, events, tick } = firstRunSetup(t);
	setup.begin();
	assert.equal(setup.windowClosed(false, false), "defer");
	tick(99);
	assert.equal(setup.windowClosed(false, false), "defer");
	assert.deepEqual(events, ["deferred"]);
	tick(1);
	assert.deepEqual(events, ["deferred", "deadline"]);
	assert.equal(setup.failed(), true);
	assert.equal(
		setup.settle("start-failed"),
		false,
		"a late start failure cannot quit twice",
	);
	tick(100);
	assert.deepEqual(events, ["deferred", "deadline"]);
});

for (const outcome of ["install-failed", "start-failed"]) {
	test(`windowless headless ${outcome} terminates before the deadline`, (t) => {
		const { setup, events, tick } = firstRunSetup(t);
		setup.begin();
		assert.equal(setup.windowClosed(false, false), "defer");
		assert.equal(setup.settle(outcome), true);
		assert.equal(setup.failed(), true);
		tick(100);
		assert.deepEqual(events, ["deferred", outcome]);
	});
}

test("a quit disarms the deadline and its own close cannot rearm it", (t) => {
	const { setup, events, tick } = firstRunSetup(t);
	setup.begin();
	assert.equal(setup.windowClosed(false, false), "defer");
	setup.clearDeadline();
	assert.equal(setup.windowClosed(false, true), "defer");
	tick(100);
	assert.deepEqual(events, ["deferred"]);
});

test("a headless run with a window keeps the existing start-failure policy", (t) => {
	const { setup, events, tick } = firstRunSetup(t);
	setup.begin();
	assert.equal(setup.settle("start-failed", true), false);
	assert.equal(setup.windowClosed(false, false), "end");
	tick(100);
	assert.deepEqual(events, []);
});

for (const mode of ["normal", "inactive"]) {
	test(`${mode} first-run lifecycle never takes over quit`, (t) => {
		const { setup, events, tick } = firstRunSetup(t, mode);
		setup.begin();
		assert.equal(setup.windowClosed(false, false), "ignore");
		assert.equal(setup.settle("install-failed"), false);
		tick(100);
		assert.deepEqual(events, []);
	});
}

const raise = await import(
	`data:text/javascript;base64,${Buffer.from(
		(
			await build({
				stdin: {
					contents: 'export * from "./src/main/window-raise";',
					resolveDir: process.cwd(),
				},
				bundle: true,
				format: "esm",
				platform: "node",
				write: false,
			})
		).outputFiles[0].text,
	).toString("base64")}`
);
const {
	OPERATOR_SHOW,
	applySecondLaunch,
	canCreateWindowFor,
	canRetargetWindow,
	presentPopupWindow,
	presentWindow,
	raiseWindow,
	readSecondLaunchRequest,
	reportParked,
	reportParkedDelivered,
	reportParkedEvicted,
	reportParkedLeftWaiting,
	reportParksAtQuit,
	reportSkippedWhileQuitting,
} = raise;

/*
 * The quit state, bundled the same way — the object the app's refusal is read
 * from. Its transitions (set at `before-quit`, released by the installer's
 * declined dialog) are the round-1 F-1 contract, so the tests below drive the
 * SHIPPED object rather than describing it.
 */
const quitStateModule = await import(
	`data:text/javascript;base64,${Buffer.from(
		(
			await build({
				stdin: {
					contents: 'export * from "./src/main/quit-state";',
					resolveDir: process.cwd(),
				},
				bundle: true,
				format: "esm",
				platform: "node",
				write: false,
			})
		).outputFiles[0].text,
	).toString("base64")}`
);
const { createQuitState } = quitStateModule;

/*
 * The quit's hard deadline (2026-10-11), bundled the same way — the object that
 * gives the phase between `before-quit`'s synchronous return and `will-quit` a
 * terminal. Its contract (armed once, moved by the quit's own stages, released
 * ONLY by the quit's one cancellation) is what the tests below drive on the
 * SHIPPED object; the wiring in `index.ts` is pinned at the source further down.
 */
const quitDeadlineModule = await import(
	`data:text/javascript;base64,${Buffer.from(
		(
			await build({
				stdin: {
					contents: [
						'export * from "./src/main/quit-exit-deadline";',
						'export { SESSION_COOKIE_QUIT_BUDGET_MS } from "./src/main/browser/session-cookie-quit-hold";',
					].join("\n"),
					resolveDir: process.cwd(),
				},
				bundle: true,
				format: "esm",
				platform: "node",
				write: false,
			})
		).outputFiles[0].text,
	).toString("base64")}`
);
const {
	QUIT_EXIT_DEADLINE_MARGIN_MS,
	SESSION_COOKIE_QUIT_BUDGET_MS,
	createQuitExitDeadline,
	quitExitDeadlineMs,
} = quitDeadlineModule;

/*
 * The refused-reopen record, bundled the same way (#755): the object the two
 * refusals write and the quit's terminal spends. Its transitions (record at a
 * refusal, clear at a cancelled quit, at-most-one schedule at the terminal) are
 * the #755 contract, so the tests below drive the SHIPPED object rather than
 * describing it — the same discipline as the quit state just above.
 */
const relaunchPendingModule = await import(
	`data:text/javascript;base64,${Buffer.from(
		(
			await build({
				stdin: {
					contents: 'export * from "./src/main/relaunch-pending";',
					resolveDir: process.cwd(),
				},
				bundle: true,
				format: "esm",
				platform: "node",
				write: false,
			})
		).outputFiles[0].text,
	).toString("base64")}`
);
const { createRelaunchPending } = relaunchPendingModule;

/*
 * The dev-driver arming decision, bundled the same way. It is here rather than
 * in `dev-driver-gate.test.mjs` because what is being asserted is the
 * COMPOSITION the driven shape makes reachable — a launch nobody told anything
 * now resolves `headless`, and a `headless` plan is what turns an opt-in from a
 * refusal into an armed bridge — so the case needs the resolver and the arming
 * decision in one process.
 */
const devDriver = await import(
	`data:text/javascript;base64,${Buffer.from(
		(
			await build({
				stdin: {
					contents: 'export * from "./src/main/dev-driver";',
					resolveDir: process.cwd(),
				},
				bundle: true,
				format: "esm",
				platform: "node",
				write: false,
			})
		).outputFiles[0].text,
	).toString("base64")}`
);
const { DEV_DRIVER_ENV, DEV_DRIVER_OUT_ENV, resolveDevDriverArming } =
	devDriver;

const plan = (input) => resolveWindowLaunchPlan(input);

/*
 * The launch shape a tool-spawned run has, pinned to the platform this rule was
 * MEASURED on rather than left to the ambient `process.platform`.
 *
 * Without this, every shape case below would assert `headless` on macOS and
 * Linux CI and silently assert nothing on a Windows host, where the same input
 * resolves `normal` by design — so the file would pass on a platform whose
 * behaviour it does not describe. Passing the platform makes each case a
 * statement about the rule rather than about the machine running it.
 */
const DRIVEN = {
	packaged: false,
	stdinIsTTY: undefined,
	stdoutIsTTY: undefined,
	platform: "darwin",
};

test("no input is the shipped behaviour: a focused 1380x900 window", () => {
	// The default must stay exactly what the released app does today, because
	// this switch exists to change agent-driven runs and nothing else.
	const resolved = plan();
	assert.equal(resolved.mode, "normal");
	assert.equal(resolved.show, "focus");
	assert.equal(resolved.focusable, true);
	assert.equal(resolved.backgroundThrottling, true);
	assert.equal(resolved.width, DEFAULT_WINDOW_WIDTH);
	assert.equal(resolved.height, DEFAULT_WINDOW_HEIGHT);
	// The shipped app is a window somebody starts and finds in the Dock.
	assert.equal(resolved.hideDock, false);
	assert.deepEqual(resolved.problems, []);
});

test("headless creates the window and never shows it, unfocusable and unthrottled", () => {
	// Each of the three is load-bearing. `never` is what stops the focus grab;
	// `focusable: false` means a stray `show()` cannot cause one later; and
	// unthrottled is what keeps a headless run measuring the app users get
	// rather than a page Chromium decided nobody was watching.
	const resolved = plan({ env: { [WINDOW_MODE_ENV]: "headless" } });
	assert.equal(resolved.mode, "headless");
	assert.equal(resolved.show, "never");
	assert.equal(resolved.focusable, false);
	assert.equal(resolved.backgroundThrottling, false);
	/*
	 * And no Dock tile. A headless run is the one mode this app is launched in
	 * tens of times over on one machine, and every tile is an icon that leads
	 * nowhere: the operator's Dock is where the accumulation was noticed.
	 */
	assert.equal(resolved.hideDock, true);
});

test("inactive shows the window without activating the app", () => {
	const resolved = plan({ env: { [WINDOW_MODE_ENV]: "inactive" } });
	assert.equal(resolved.mode, "inactive");
	assert.equal(resolved.show, "inactive");
	// Still focusable: this mode exists for a run a person may want to click
	// into, so refusing focus permanently would be the wrong half-measure.
	assert.equal(resolved.focusable, true);
	assert.equal(resolved.backgroundThrottling, false);
	// Visible on purpose, so it keeps the tile that makes it findable.
	assert.equal(resolved.hideDock, false);
});

test("the mode is read case- and whitespace-insensitively", () => {
	assert.equal(parseWindowMode("  HEADLESS "), "headless");
	assert.equal(
		plan({ env: { [WINDOW_MODE_ENV]: " Inactive\t" } }).mode,
		"inactive",
	);
});

test("the argument wins over the environment, in both spellings", () => {
	// A rig's own spawn call is more specific than whatever the shell exported,
	// and `--window-mode headless` is what someone types by hand.
	const env = { [WINDOW_MODE_ENV]: "normal" };
	assert.equal(
		plan({ env, argv: ["--window-mode=headless"] }).mode,
		"headless",
	);
	assert.equal(
		plan({ env, argv: ["--window-mode", "headless"] }).mode,
		"headless",
	);
});

test("an appended flag overrides the value the command line already carried", () => {
	/*
	 * `pnpm app:headless` names `--window-mode=headless` on its own command line,
	 * and `pnpm app:headless -- --window-mode=inactive` APPENDS to it. Last-wins is
	 * what keeps that an override rather than a silently ignored request — the same
	 * rule `shared/open-session.ts` states for its own flag.
	 */
	assert.equal(
		plan({ argv: ["--window-mode=headless", "--window-mode=inactive"] }).mode,
		"inactive",
	);
	assert.equal(
		plan({ argv: ["--window-mode=headless", "--window-mode", "normal"] }).mode,
		"normal",
	);
	// The size flag follows the same rule.
	assert.equal(
		plan({ argv: ["--window-size=1380x900", "--window-size=1024x768"] }).width,
		1024,
	);
});

test("a valueless flag never clears a value that was given", () => {
	/*
	 * `--window-mode=headless --window-mode` under plain last-wins resolved to
	 * `normal` — a window where the caller asked for none, which is the same silent
	 * downgrade the last-wins rule exists to prevent (review round 1). The
	 * valueless occurrence is IGNORED and still reported, so it cannot be mistaken
	 * for silence or for a deliberate choice.
	 *
	 * AN EMPTY VALUE IS NOT A VALUELESS OCCURRENCE, and that distinction is
	 * deliberate: `--window-mode=` is a caller saying "tell me what I did wrong" and
	 * keeps the documented `normal` fallback with its own report, while a flag with
	 * nothing after it is not a value at all.
	 */
	const trailing = plan({ argv: ["--window-mode=headless", "--window-mode"] });
	assert.equal(trailing.mode, "headless");
	assert.equal(trailing.problems.length, 1);
	assert.match(trailing.problems[0], /no value/);
	assert.match(trailing.problems[0], /headless/);

	// A valueless flag on its own still needs a value: nothing was named, so the
	// outcome is `normal` and the caller is told, exactly as before.
	const alone = plan({ argv: ["--window-mode"] });
	assert.equal(alone.mode, "normal");
	assert.equal(alone.problems.length, 1);
	assert.match(alone.problems[0], /needs a value/);

	// A following flag is not the value either, and the value before it survives.
	const beforeFlag = plan({
		argv: ["--window-mode=headless", "--window-mode", "--window-size=1024x768"],
	});
	assert.equal(beforeFlag.mode, "headless");
	assert.equal(beforeFlag.width, 1024);

	// The size flag shares the reader, so it follows the same rule.
	const size = plan({ argv: ["--window-size=1024x768", "--window-size"] });
	assert.equal(size.width, 1024);
	assert.equal(size.problems.length, 1);
	assert.match(size.problems[0], /no value/);
});

test("a request that must not be shown may not CREATE a window, so its conversation waits", () => {
	/*
	 * The convergence-round decision on review round 1's MAJOR. Threading the
	 * requester's `never` through the create path stops the raise but leaves a
	 * window that is INVISIBLE AND REAL: macOS keeps the app alive with the renderer
	 * warm, `app.on("activate")` only creates a window when there are none, so the
	 * operator's Dock icon then activates an app that shows nothing while a
	 * conversation sits in a screen they cannot reach.
	 *
	 * So the plan is the thing that decides, before any window exists, and the
	 * decision is a truth table rather than a call-site judgement.
	 */
	assert.deepEqual(
		["focus", "inactive", "never"].map((show) => [
			show,
			canCreateWindowFor(show),
		]),
		[
			["focus", true],
			["inactive", true],
			["never", false],
		],
	);
});

test("a parked request is reported, and the operator's own request can show", () => {
	/*
	 * U5 (UX round 2): the winner creates no window and raises nothing for a
	 * `headless` request, so without this line a request that is WAITING has no
	 * account anywhere — and the losing launch was told its conversation would be
	 * delivered. The line has to say the conversation, so a reader can answer "what
	 * happened to what I asked for" with the id it asked about.
	 */
	const lines = [];
	reportParked("b1c2d3e4f5a6", {
		trigger: "second-instance",
		requester: { pid: 42, cwd: "/tmp/x" },
		report: (line) => lines.push(line),
	});
	assert.deepEqual(lines, [
		"trigger=second-instance mode=headless requested=never parked=b1c2d3e4f5a6 pid=42 cwd=/tmp/x applied=parked",
	]);

	// A reporter is optional, and a park with none is silent rather than a crash.
	reportParked("b1c2d3e4f5a6", { trigger: "second-instance" });

	/*
	 * U6 (UX round 2): the Dock click is the OPERATOR asking, so the plan it
	 * presents under must be able to show — a `headless`-plan process answering it
	 * with `never` would leave a real, invisible window holding the parked
	 * conversation, with the queue emptied into it. `canCreateWindowFor` is the same
	 * property read from the other end.
	 */
	assert.equal(OPERATOR_SHOW, "focus");
	assert.equal(canCreateWindowFor(OPERATOR_SHOW), true);
});

test("every way a parked conversation can end is a line", () => {
	/*
	 * U2 (UX round 3): a park was announced and its end was not, so the log could not
	 * answer "did the conversation I parked ever arrive?". Each state is a line now,
	 * in one shape — `applied=` is the token a reader greps for the state — and the
	 * two limits of the queue are among them, so an evicted or quit-lost park is
	 * visible rather than the same silence as a delivery (review round 3, NIT-3).
	 */
	const lines = [];
	const context = {
		trigger: "second-instance",
		requester: { pid: 7, cwd: "/tmp/y" },
		report: (line) => lines.push(line),
	};
	reportParkedDelivered("b1c2d3e4f5a6", context);
	reportParkedEvicted("b1c2d3e4f5a6", context);
	reportParkedLeftWaiting(["c2d3e4f5a6b1"], context);
	reportParkedLeftWaiting(["b1c2d3e4f5a6", "c2d3e4f5a6b1"], context);
	reportParksAtQuit(["b1c2d3e4f5a6"], (line) => lines.push(line));
	assert.deepEqual(lines, [
		"trigger=second-instance mode=headless requested=never parked=b1c2d3e4f5a6 pid=7 cwd=/tmp/y applied=delivered",
		"trigger=second-instance mode=headless requested=never parked=b1c2d3e4f5a6 pid=7 cwd=/tmp/y applied=evicted",
		"trigger=second-instance mode=headless requested=never parked=c2d3e4f5a6b1 pid=7 cwd=/tmp/y applied=left+waiting",
		"trigger=second-instance mode=headless requested=never parked=b1c2d3e4f5a6,c2d3e4f5a6b1 pid=7 cwd=/tmp/y applied=left+waiting",
		"trigger=app-quit mode=headless requested=never parked=b1c2d3e4f5a6 applied=dropped+quit",
	]);
	// A reporter is optional on all of them, as on the park itself.
	reportParkedDelivered("b1c2d3e4f5a6", { trigger: "second-instance" });
	reportParkedLeftWaiting(["b1c2d3e4f5a6"], { trigger: "second-instance" });
});

test("a window created for a request is presented under THAT request's plan", () => {
	/*
	 * THE REVIEW-ROUND-1 MAJOR, pinned where it actually lives. The policy in
	 * `window-raise.ts` cannot pin this on its own: the bug was that `index.ts`'s
	 * CREATE branch — the one taken when the app holds the lock with no window open
	 * (`mainWindow = null` on `closed`, macOS keeps the process alive) — presented
	 * the window it made with THIS process's plan, so a `headless` request that
	 * named a conversation created a window and SHOWED it.
	 *
	 * The real-app measurement for the same case is in the PR thread; this guards
	 * the wiring so a future edit cannot quietly reintroduce it, in the shape the
	 * "only window-raise.ts may raise" test already uses. The source is flattened
	 * first (comments stripped, whitespace collapsed) so the assertions describe
	 * the call graph rather than the formatting.
	 */
	const flat = readFileSync(join("src/main", "index.ts"), "utf8")
		.replace(/\/\*[\s\S]*?\*\//g, " ")
		.replace(/\/\/[^\n]*/g, " ")
		.replace(/\s+/g, " ");

	/*
	 * No present site may reach for the process's own launch plan. THE PROPERTY, NOT A
	 * SPELLING (review round 2, NIT-1): the previous form matched
	 * `presentWindow(...windowLaunch.show` literally, which a reach under another
	 * name — `ownLaunchRequest().show`, a local alias — satisfies while
	 * reintroducing round 1's MAJOR. So every call's ARGUMENTS are extracted and
	 * what a raise may be given is stated as an ALLOW-LIST, which is the shape that
	 * catches a rename: an identifier-based `doesNotMatch` for the old names said
	 * "by any name" while only ever checking those two spellings, and the
	 * allow-list below it already subsumed it (review round 3, NIT-1). The live
	 * evidence in the PR thread is what holds the behaviour; this holds the shape
	 * that produced it.
	 */
	const callArgs = (name) => {
		const found = [];
		let at = flat.indexOf(`${name}(`);
		while (at !== -1) {
			let depth = 0;
			for (let i = at + name.length; i < flat.length; i += 1) {
				if (flat[i] === "(") depth += 1;
				else if (flat[i] === ")") {
					depth -= 1;
					if (depth === 0) {
						found.push(flat.slice(at + name.length + 1, i));
						break;
					}
				}
			}
			at = flat.indexOf(`${name}(`, at + 1);
		}
		return found;
	};
	/*
	 * THE PROPERTY IS ABOUT PRESENT SITES (windows this process CREATES), which is
	 * where round 1's MAJOR lived. A `raiseWindow` site may legitimately use this
	 * process's own plan — the banner click and the viewer's `focus_window` are
	 * requests this process made to itself — so the assertion is not spread over
	 * both functions; a window that is CREATED must be presented as far as its
	 * REQUEST asked, and never as far as this process's launch plan does.
	 */
	const presentSites = callArgs("presentWindow");
	assert.ok(
		presentSites.length >= 2,
		`found ${presentSites.length} present sites`,
	);
	// Each present site says one of two things and nothing else: the plan of the
	// REQUEST that caused the window (an identifier of its own, whatever it is
	// called), or a literal plan where the operator's own request set it. A reach
	// for this process's launch plan is neither, whatever identifier it uses.
	for (const args of presentSites.filter((a) => !a.includes("show:"))) {
		assert.match(
			args,
			/(request\.show|held\.request\.show)/,
			`a present site is missing the request's plan: ${args.slice(0, 90)}`,
		);
	}
	// The delivery path's raise is the request's too: that is the second-instance
	// branch, where a `headless` plan must not raise.
	const deliveryRaises = callArgs("raiseWindow").filter((a) =>
		a.includes("request.show"),
	);
	assert.ok(
		deliveryRaises.length >= 1,
		`expected the request's plan on the delivery path, found ${deliveryRaises.length}`,
	);

	// And the request travels all the way from the second-instance branch to those
	// two sites: into the create call, into `createWindow`, and into the hold.
	assert.match(
		flat,
		/setupMainWindowWithUpdateService\( ?sessionId, sessionId === null, request,? ?\)/,
	);
	assert.match(
		flat,
		/mainWindow = createWindow\( ?parked\?\.session \?\? initialSession, openCatalogue, request,? ?\)/,
	);
	assert.match(
		flat,
		/holdPresentUntilConversation\( ?mainWindow, initialSession, request,? ?\)/,
	);
	assert.match(flat, /request: RaiseRequest = ownLaunchRequest\(\)/);

	/*
	 * AND THE CREATE CALL IS UNREACHABLE FOR A REQUEST THAT MUST NOT BE SHOWN. The
	 * park branch has to come first inside `openSessionInWindow`, and the parked
	 * conversation has to be consumed by the window that comes next — otherwise the
	 * fix is a hidden window, or a conversation that was never delivered at all.
	 */
	const open = flat.slice(
		flat.indexOf("function openSessionInWindow("),
		flat.indexOf("openConversationInWindow = openSessionInWindow"),
	);
	assert.ok(
		open.length > 0,
		"openSessionInWindow not found in src/main/index.ts",
	);
	assert.match(open, /if \(!canCreateWindowFor\(request\.show\)\) \{/);
	// The park goes through `parkLaunch`, which is where the queue's bound lives and
	// where the parked/evicted lines are written (review round 3, NIT-3).
	assert.match(open, /parkLaunch\(sessionId, request\)/);
	/*
	 * AND THE QUEUE IS A QUEUE. The single slot this replaced (`queuedLaunch`)
	 * overwrote silently, which is MAJOR-1 of round 2 — so the assertion is that the
	 * identifier is GONE (an overwrite cannot come back unnoticed) and that the
	 * drain takes every entry rather than one.
	 */
	assert.doesNotMatch(flat, /queuedLaunch/);
	/*
	 * AND AN ENTRY LEAVES THE QUEUE WHEN ITS SEND HAPPENS, NOT WHEN THE WINDOW IS
	 * CREATED (review round 3, MINOR-1 / QA round 3, Q-1). The up-front splice this
	 * asserts ABSENT emptied the queue into one `did-finish-load` callback, so a
	 * window that died first took every claimed conversation with it: no line, no
	 * re-park, nothing for the next window. The per-entry removal and the `closed`
	 * report are what make that impossible now, and the live evidence for the race
	 * itself is in the PR thread.
	 */
	assert.doesNotMatch(
		flat,
		/parkedLaunches\.splice\(0, parkedLaunches\.length\)/,
		"the drain must not empty the queue before the deliveries happen",
	);
	/*
	 * AND THE INITIAL-SESSION ENTRY IS ON THE SAME RULE (review round 4, MAJOR-1).
	 * `parkedLaunches.shift()` at window creation took the oldest park out of the
	 * queue BEFORE the window existed, so a window that died before its first paint
	 * destroyed that conversation: not delivered, not re-queued, no state line, and
	 * nothing left for the quit line to report, the queue being empty already. The
	 * entry is CLAIMED (`parkedLaunches[0]`) and leaves the queue on the rule every
	 * other entry follows — when the window that paints it has actually loaded. The
	 * old spelling is asserted ABSENT, which is what stops this path regressing while
	 * the splice assertion above stays green.
	 */
	assert.equal(
		(flat.match(/parkedLaunches\.shift\(\)/g) ?? []).length,
		1,
		"the only `shift` left is the bound's eviction; the initial-session entry must be claimed, not taken",
	);
	assert.match(flat, /const evicted = parkedLaunches\.shift\(\);/);
	assert.match(flat, /\? parkedLaunches\[0\]/);
	assert.match(flat, /painted\?: ParkedLaunch,/);
	/*
	 * AND THE DELIVERED LINE FOLLOWS THE DELIVERY (QA round 1, Q-1 / review round 1,
	 * MAJOR-2). It used to be reported BEFORE `deliver` ran, which was sound only while
	 * `deliver` could not refuse: it can — the drain hands entries back to the gated
	 * `openSessionInWindow` — and the log then asserted `applied=delivered` for the same
	 * id it re-parked one line later, with zero sends. The `continue` this replaces is
	 * what let the painted entry's report jump ahead of the sends; there is now one
	 * report statement, after the send, for every entry.
	 */
	assert.match(
		flat,
		/if \(queued !== painted\) deliver\(queued\.session, queued\.request\);/,
	);
	assert.ok(
		flat.search(/deliver\(queued\.session, queued\.request\)/) <
			flat.search(/reportParkedDelivered\( ?queued\.session,/),
		"the `delivered` line is written after the send it names",
	);
	assert.match(
		flat,
		/claimParkedFor\(\s*mainWindow,\s*\(session, request\) => openSessionInWindow\(session, request, \{ fromPark: true \}\),\s*parked,\s*\)/,
		"the drained delivery is exempt from the gate it already answered once (QA round 1, Q-1)",
	);
	assert.match(flat, /claimParkedFor\(\s*mainWindow,/);
	assert.match(flat, /window\.once\( ?"closed", \(\) => \{/);
	assert.match(flat, /for \(const queued of claimed\) \{/);
	assert.match(flat, /parkedLaunches\.splice\( ?at, 1\)/);
	assert.match(flat, /reportParkedDelivered\( ?queued\.session, ?\{/);
	/*
	 * PER ENTRY, EACH WITH ITS OWN REQUESTER (review round 4, NIT): the line used to
	 * borrow `left[0]`'s trigger for every conversation on it, and "who asked for this
	 * one" is the question the line exists to answer.
	 */
	assert.doesNotMatch(flat, /left\[0\]\.request\.trigger/);
	assert.match(
		flat,
		/reportParkedLeftWaiting\( ?\[queued\.session\], ?\{\s*trigger: queued\.request\.trigger,/,
	);
	/*
	 * AND THE QUEUE IS BOUNDED, AND ITS BOUND IS AUDIBLE (review round 3, NIT-3).
	 * An unbounded in-memory queue is a leak, and a park dropped silently is the same
	 * class of silence the park line exists to remove; the quit path is where a
	 * conversation that dies with the process is accounted for.
	 */
	assert.match(flat, /const PARKED_LAUNCH_LIMIT = \d+;/);
	assert.match(
		flat,
		/if \(parkedLaunches\.length <= PARKED_LAUNCH_LIMIT\) return;/,
	);
	assert.match(flat, /reportParkedEvicted\( ?evicted\.session, ?\{/);
	assert.match(
		flat,
		/reportParksAtQuit\(\s*parkedLaunches\.map\(\(parked\) => parked\.session\),\s*reportRaise,?\s*\)/,
	);
	/*
	 * AND THE LOSING LAUNCH NAMES THE CONVERSATION IT HANDED OVER (UX round 3, U4):
	 * the id is the only thing that ties its sentence to a conversation, and a
	 * launch that named none says so rather than reading like an id the line forgot.
	 */
	assert.match(
		flat,
		/readSecondLaunchRequest\(\{ commandLine: process\.argv \}\)\.session/,
	);
	// The id is built once and reused, so the guard follows the two halves it is
	// written as rather than one joined string that no longer exists.
	assert.match(
		flat,
		/session === null \? null : `the conversation it named \(\$\{session\}\)`/,
	);
	assert.match(flat, /rides with it/);
	assert.match(flat, /it named no conversation/);
	/*
	 * AND THE SESSION-LESS ARM PROMISES NOTHING IT CANNOT DO (review round 4, MINOR):
	 * no conversation is waiting, so the sentence says that instead of "the app will
	 * open it", and the queue's bound belongs to the arm where a conversation can
	 * actually be dropped.
	 */
	assert.match(
		flat,
		/nothing is waiting to be opened, and it will not raise a window in the meantime/,
	);
	assert.equal(
		(flat.match(/up to \$\{PARKED_LAUNCH_LIMIT\} conversations wait/g) ?? [])
			.length,
		1,
		"the queue bound belongs only to the arm that parks a conversation",
	);
	/*
	 * One present per window (both review streams measured two identical
	 * `[window-raise]` lines for one window, the `ready-to-show` handler having
	 * fired twice), and the Dock click presents under a plan that can show (U6).
	 */
	assert.match(flat, /let presentHandled = false;/);
	assert.ok(
		flat.indexOf("let presentHandled = false;") <
			flat.indexOf("presentWindow(mainWindow, request.show,"),
		"the one-shot guard must be in place before the present it guards",
	);
	assert.match(
		flat,
		/setupMainWindowWithUpdateService\(null, false, \{ show: OPERATOR_SHOW,/,
	);
	assert.ok(
		open.indexOf("canCreateWindowFor(request.show)") <
			open.indexOf(
				"setupMainWindowWithUpdateService(sessionId, sessionId === null, request)",
			),
		"the park branch must be tested before the window is created",
	);
	assert.match(flat, /parked\?\.session \?\? initialSession/);
	assert.match(flat, /once\("did-finish-load"/);
});

test("an unrecognised mode falls back to normal and is reported", () => {
	// Falling back to `headless` would be the worse failure: a typo in
	// `normal` would give someone a window they cannot find, and a release
	// that renders nothing. The report is what makes the typo findable.
	const resolved = plan({ env: { [WINDOW_MODE_ENV]: "headles" } });
	assert.equal(resolved.mode, "normal");
	assert.equal(resolved.problems.length, 1);
	assert.match(resolved.problems[0], /headles/);
	assert.match(resolved.problems[0], /normal/);
});

test("a mode argument with no value is missing, not the next flag", () => {
	const resolved = plan({
		argv: ["--window-mode", "--remote-debugging-port=9451"],
	});
	// The flag was reached for and misused, so the report is the answer — and
	// the debug port beside it must not turn that mistake into a silent
	// headless default.
	assert.equal(resolved.mode, "normal");
	assert.equal(resolved.problems.length, 1);
	assert.equal(resolved.assumed, null);
});

test("a launch that names a scratch profile and no mode is assumed headless", () => {
	// The rig-shaped launch: an isolated profile so it cannot touch the
	// operator's, and no mode named. This is the shape that took their focus
	// repeatedly on this machine, one window per run, so the silence has to
	// resolve to the mode that cannot grab it.
	const resolved = plan({
		argv: [
			".",
			"--remote-debugging-port=9451",
			"--user-data-dir=/tmp/rig/profile",
		],
	});
	assert.equal(resolved.mode, "headless");
	assert.equal(resolved.show, "never");
	assert.equal(resolved.focusable, false);
	assert.equal(resolved.backgroundThrottling, false);
	assert.deepEqual(resolved.problems, []);
	assert.match(resolved.assumed ?? "", /user-data-dir/);
});

test("either agent switch is enough, and both spellings are read", () => {
	// A rig that only opens a devtools port is as much a run as one with its
	// own profile, and `--user-data-dir /tmp/x` is how a shell script writes it.
	assert.equal(plan({ argv: ["--user-data-dir=/tmp/rig"] }).mode, "headless");
	assert.equal(
		plan({ argv: ["--user-data-dir", "/tmp/rig"] }).mode,
		"headless",
	);
	const portOnly = plan({ argv: ["--remote-debugging-port=9451"] });
	assert.equal(portOnly.mode, "headless");
	assert.match(portOnly.assumed ?? "", /remote-debugging-port/);
	// A section heading is not a value: `--user-data-dir --remote-debugging-
	// port=9451` is still a profile switch, and still a run.
	assert.equal(
		plan({ argv: ["--user-data-dir", "--remote-debugging-port=9451"] }).mode,
		"headless",
	);
});

test("a named mode wins over the agent switches, from either source", () => {
	// The escape hatch has to stay exact, or a person debugging with a scratch
	// profile could not get a real window at all.
	for (const mode of ["normal", "inactive", "headless"]) {
		const fromFlag = plan({
			argv: [`--window-mode=${mode}`, "--user-data-dir=/tmp/rig"],
		});
		assert.equal(fromFlag.mode, mode, `${mode} from the flag`);
		assert.equal(
			fromFlag.assumed,
			null,
			`${mode} from the flag is not assumed`,
		);
		const fromEnv = plan({
			env: { [WINDOW_MODE_ENV]: mode },
			argv: ["--user-data-dir=/tmp/rig"],
		});
		assert.equal(fromEnv.mode, mode, `${mode} from the environment`);
		assert.equal(
			fromEnv.assumed,
			null,
			`${mode} from the environment is not assumed`,
		);
	}
});

test("a mistyped mode beside an agent switch still reports rather than assumes", () => {
	// `headles` must not be read as silence and quietly become headless: the
	// typo is the whole problem, and the person who made it can only fix a
	// window they can see named in the report.
	const resolved = plan({
		env: { [WINDOW_MODE_ENV]: "headles" },
		argv: ["--user-data-dir=/tmp/rig"],
	});
	assert.equal(resolved.mode, "normal");
	assert.equal(resolved.assumed, null);
	assert.equal(resolved.problems.length, 1);
	assert.match(resolved.problems[0], /headles/);
});

test("an empty or blank mode value names nothing, so a rig launch is still headless", () => {
	// `env LOCAL_OPERATOR_UI_WINDOW_MODE="$MODE" …` with `MODE` unset, and a
	// harness env block with an empty default, are both ordinary — and both
	// spelled a value that names nothing. Reading that as "somebody chose
	// normal" is the focus grab this change removes, through a spelling no
	// reader would recognise as a choice.
	for (const empty of ["", "   ", "\t"]) {
		const resolved = plan({
			env: { [WINDOW_MODE_ENV]: empty },
			argv: ["--user-data-dir=/tmp/rig"],
		});
		assert.equal(resolved.mode, "headless", JSON.stringify(empty));
		assert.equal(resolved.show, "never", JSON.stringify(empty));
		assert.match(resolved.assumed ?? "", /user-data-dir/);
		// Reported, but with no claim about `normal` that this path does not honour.
		assert.equal(resolved.problems.length, 1, JSON.stringify(empty));
		assert.match(resolved.problems[0], /names no mode/);
		assert.doesNotMatch(resolved.problems[0], /using normal/);
	}
});

test("an empty mode value with no rig switch is still the operator's window, and says why", () => {
	// The other half: nothing about an empty value makes a launch a rig. It is
	// still the operator's app, and the report states the outcome too, because
	// there is no assumption here to explain the silence.
	const resolved = plan({ env: { [WINDOW_MODE_ENV]: "" } });
	assert.equal(resolved.mode, "normal");
	assert.equal(resolved.assumed, null);
	assert.equal(resolved.problems.length, 1);
	assert.match(resolved.problems[0], /names no mode/);
	assert.match(resolved.problems[0], /using normal/);
});

test("the flag given an empty value is a caller asking to be told, not a default", () => {
	// Reaching for `--window-mode` and handing it nothing is the same mistake as
	// reaching for it and handing it no value at all, so it keeps the report and
	// the historical fallback rather than being read as silence.
	const resolved = plan({
		argv: ["--window-mode=", "--user-data-dir=/tmp/rig"],
	});
	assert.equal(resolved.mode, "normal");
	assert.equal(resolved.assumed, null);
	assert.equal(resolved.problems.length, 1);
});

test("silence with no agent switch is still the operator's focused window", () => {
	// The shipped behaviour, asserted again next to the assumption so a future
	// edit cannot widen "is a rig" into "is any launch with arguments".
	assert.equal(plan().mode, "normal");
	assert.equal(plan().assumed, null);
	assert.equal(plan({ argv: [".", "--window-size=1024x673"] }).mode, "normal");
});

test("a launch with no terminal on either stream is a driven run, and resolves headless", () => {
	// The shape the agent switches could not see, and the one that was STILL
	// taking the operator's focus after the switch-based assumption shipped: a
	// tool booting the app straight out of a checkout with no switch at all.
	// A tool spawns it with pipes, so neither stream is a terminal, and a
	// checkout is not a packaged app — together those two facts say this is a
	// run rather than the operator using the app.
	const resolved = plan(DRIVEN);
	assert.equal(resolved.mode, "headless");
	assert.equal(resolved.show, "never");
	assert.equal(resolved.focusable, false);
	assert.equal(resolved.backgroundThrottling, false);
	assert.deepEqual(resolved.problems, []);
	assert.match(resolved.assumed ?? "", /no terminal/);
});

test("a terminal on either stream is a person, and keeps the focused window", () => {
	// A person runs `pnpm dev` in a terminal, and a person who redirects the log
	// (`local-operator-ui > app.log &`) still has stdin ON the terminal — the
	// pair is what makes this safe to pair with `packaged: false`, so each half
	// is asserted on its own.
	for (const streams of [
		{ stdinIsTTY: true, stdoutIsTTY: true },
		{ stdinIsTTY: true, stdoutIsTTY: undefined },
		{ stdinIsTTY: undefined, stdoutIsTTY: true },
	]) {
		const resolved = plan({ ...DRIVEN, ...streams });
		assert.equal(resolved.mode, "normal", JSON.stringify(streams));
		assert.equal(resolved.assumed, null, JSON.stringify(streams));
	}
});

test("the packaged app is never assumed headless, however it was started", () => {
	// A double-clicked `.app` has no terminal either, so `packaged` is the whole
	// reason a person's own app cannot be hidden by the rule above. This is the
	// assertion that keeps the shipped release rendering a window.
	const resolved = plan({
		packaged: true,
		stdinIsTTY: undefined,
		stdoutIsTTY: undefined,
	});
	assert.equal(resolved.mode, "normal");
	assert.equal(resolved.assumed, null);
});

test("a caller that cannot say whether it is packaged stays on the historical normal", () => {
	// `packaged` is optional, and only an explicit `false` takes part: a caller
	// that says nothing must keep the behaviour it had before this rule existed.
	assert.equal(
		plan({ stdinIsTTY: undefined, stdoutIsTTY: undefined, platform: "darwin" })
			.mode,
		"normal",
	);
});

test("a named mode still wins on a launch with no terminal", () => {
	// The escape hatch, on the new path: a person who launches the checkout from
	// a non-terminal launcher keeps `normal` by naming it.
	for (const mode of ["normal", "inactive", "headless"]) {
		const resolved = plan({ ...DRIVEN, argv: [`--window-mode=${mode}`] });
		assert.equal(resolved.mode, mode);
		assert.equal(
			resolved.assumed,
			null,
			`${mode} from the flag is not assumed`,
		);
	}
});

test("an agent switch is the stronger reason and is what the line names", () => {
	// Both signals can be true at once, and the line has to name the specific
	// one: "a rig passed --user-data-dir" is what a reader can act on.
	const both = plan({ ...DRIVEN, argv: ["--user-data-dir=/tmp/rig"] });
	assert.equal(both.mode, "headless");
	assert.match(both.assumed ?? "", /user-data-dir/);
	assert.doesNotMatch(both.assumed ?? "", /no terminal/);
});

test("a mistyped or empty mode beside a terminal-less launch still reports rather than assumes", () => {
	// Reaching for the mode is asking to be told. A typo keeps the report and
	// the `normal` fallback; an empty value names nothing and takes the new
	// assumption exactly as it takes the switch-based one.
	const typo = plan({ ...DRIVEN, env: { [WINDOW_MODE_ENV]: "headles" } });
	assert.equal(typo.mode, "normal");
	assert.equal(typo.assumed, null);
	assert.match(typo.problems[0], /headles/);

	const blank = plan({ ...DRIVEN, env: { [WINDOW_MODE_ENV]: "" } });
	assert.equal(blank.mode, "headless");
	assert.match(blank.assumed ?? "", /no terminal/);
	assert.doesNotMatch(blank.problems[0], /using normal/);
});

test("a person who detaches BOTH streams is hidden, deliberately and asserted", () => {
	// The trade this rule makes, pinned here so it cannot drift into an untested
	// gap: `pnpm dev < /dev/null > /tmp/dev.log 2>&1 &` is indistinguishable from
	// the tool spawns the rule exists to stop. It is announced on the launch's own
	// stdout line and one flag restores the window, which is why the rule is
	// preferred over the focus grab it prevents — but a person CAN meet it.
	const detached = plan(DRIVEN);
	assert.equal(detached.mode, "headless");
	assert.match(detached.assumed ?? "", /no terminal/);
});

test("Windows keeps the historical normal: the shape signal was not measured there", () => {
	// Electron takes a Windows GUI process's stdio through `AttachConsole`, not an
	// inherited handle, so `isTTY` there is not the terminal fact it is on macOS
	// (the platform this rule was measured on). Rather than hide a window on a
	// signal nobody has measured, the rule does not fire on win32 and rigs there
	// name the mode — which is what they had to do before it existed anyway.
	for (const platform of ["win32"]) {
		const resolved = plan({
			packaged: false,
			stdinIsTTY: undefined,
			stdoutIsTTY: undefined,
			platform,
		});
		assert.equal(resolved.mode, "normal", platform);
		assert.equal(resolved.assumed, null, platform);
	}
	// The switch-based assumption is platform-independent and still fires there.
	const withSwitch = plan({
		...DRIVEN,
		argv: ["--user-data-dir=/tmp/rig"],
		platform: "win32",
	});
	assert.equal(withSwitch.mode, "headless");
	assert.match(withSwitch.assumed ?? "", /user-data-dir/);
});

test("the dev driver arms on the plan a driven launch resolves", () => {
	// The composition this change makes reachable, asserted end to end rather
	// than in two halves: before it, a flagless rig that set the opt-in met the
	// refusal at the arming decision because its mode was `normal`. Now the same
	// launch resolves `headless`, and `headless` is what arms.
	const driven = plan(DRIVEN);
	assert.equal(driven.mode, "headless");
	const arming = resolveDevDriverArming({
		env: {
			[DEV_DRIVER_ENV]: "1",
			[DEV_DRIVER_OUT_ENV]: "/tmp/lo-dev-driver-frames",
		},
		windowMode: driven.mode,
	});
	assert.equal(arming.armed, true);
	// And the same opt-in in the operator's own window is still refused, so the
	// composition did not widen who may arm.
	const person = resolveDevDriverArming({
		env: {
			[DEV_DRIVER_ENV]: "1",
			[DEV_DRIVER_OUT_ENV]: "/tmp/lo-dev-driver-frames",
		},
		windowMode: "normal",
	});
	assert.equal(person.armed, false);
});

test("the startup line says the mode was assumed, and why", () => {
	// This line is what a rig greps and what a person reads after a window did
	// not appear. "headless" with no reason would be indistinguishable from a
	// caller that asked for it.
	const line = describeWindowLaunch(
		plan({ argv: ["--user-data-dir=/tmp/rig"] }),
	);
	assert.match(line, /window mode headless/);
	assert.match(line, /assumed/);
	assert.match(line, /user-data-dir/);
	assert.match(line, /never shown/);
	assert.doesNotMatch(
		describeWindowLaunch(plan({ env: { [WINDOW_MODE_ENV]: "headless" } })),
		/assumed/,
	);
});

test("the size comes from the environment, and the argument wins over it", () => {
	const env = { [WINDOW_SIZE_ENV]: "1024x768" };
	assert.deepEqual([plan({ env }).width, plan({ env }).height], [1024, 768]);
	const overridden = plan({ env, argv: ["--window-size=800x600"] });
	assert.deepEqual([overridden.width, overridden.height], [800, 600]);
});

test("a size below the verified floor is clamped, and the plan says so", () => {
	// Electron clamps to `minWidth`/`minHeight` regardless. Reporting the
	// clamp means an evidence frame cannot be labelled with a size the window
	// never had, which is the whole reason the plan carries the clamp.
	const resolved = plan({ env: { [WINDOW_SIZE_ENV]: "400x300" } });
	assert.deepEqual(
		[resolved.width, resolved.height],
		[WINDOW_MIN_WIDTH, WINDOW_MIN_HEIGHT],
	);
	assert.equal(resolved.problems.length, 1);
	assert.match(resolved.problems[0], /400x300/);
	assert.match(resolved.problems[0], /800x600/);
});

test("a size above the ceiling is clamped to what Chromium will build", () => {
	const resolved = plan({ env: { [WINDOW_SIZE_ENV]: "40000x900" } });
	assert.deepEqual([resolved.width, resolved.height], [WINDOW_MAX_EDGE, 900]);
	assert.equal(resolved.problems.length, 1);
});

test("an unparsable size falls back to the default and is reported", () => {
	for (const bad of ["1380*900", "1380", "x900", "0x900", "wide"]) {
		assert.equal(parseWindowSize(bad), null, bad);
		const resolved = plan({ env: { [WINDOW_SIZE_ENV]: bad } });
		assert.equal(resolved.width, DEFAULT_WINDOW_WIDTH, bad);
		assert.equal(resolved.height, DEFAULT_WINDOW_HEIGHT, bad);
		assert.equal(resolved.problems.length, 1, bad);
	}
	assert.deepEqual(parseWindowSize(" 1600×1000 "), {
		width: 1600,
		height: 1000,
	});
});

test("the startup line cannot describe the wrong behaviour", () => {
	// Rigs read this line to prove a run was headless. A line that printed
	// "focused" for a headless plan would be worse than no line at all.
	const headless = describeWindowLaunch(
		plan({ env: { [WINDOW_MODE_ENV]: "headless" } }),
		"darwin",
	);
	assert.match(headless, /never shown/);
	assert.match(headless, /1380x900/);
	assert.match(headless, /throttling off/);
	assert.match(headless, /no Dock tile/);
	/*
	 * And nothing about the launcher. `headless` can be opted out of the watch or
	 * already detached, so a mode line claiming "quits when its launcher goes"
	 * would contradict the policy line printed straight after it in exactly the
	 * cases where a run does NOT leave by itself — the first line being the one a
	 * rig greps. The lifetime sentence belongs to `resolveLauncherWatchPlan`'s
	 * `reason`, which knows the answer.
	 */
	assert.doesNotMatch(headless, /launcher/i);
	const inactive = describeWindowLaunch(
		plan({ env: { [WINDOW_MODE_ENV]: "inactive" } }),
		"darwin",
	);
	assert.match(inactive, /without activating/);
	assert.doesNotMatch(inactive, /no Dock tile/);
	assert.doesNotMatch(inactive, /launcher/i);
	assert.match(describeWindowLaunch(plan(), "darwin"), /shown and focused/);
	// The Dock is a macOS object, so the claim is mac-only: a Linux or Windows
	// rig naming a Dock tile would be describing something that platform has not.
	assert.doesNotMatch(
		describeWindowLaunch(
			plan({ env: { [WINDOW_MODE_ENV]: "headless" } }),
			"linux",
		),
		/no Dock tile/,
	);
	// The mac line names the tile; asserted as the whole sentence, because an
	// alternation with a word the renderer never emits cannot fail on its own
	// (round 2, N8).
	assert.equal(
		describeWindowLaunch(
			plan({ env: { [WINDOW_MODE_ENV]: "headless" } }),
			"darwin",
		),
		"window mode headless: 1380x900, window created and never shown, page throttling off, no Dock tile",
	);
});

test("the assumed line and the Dock clause are one sentence, on the platform that has a Dock", () => {
	/*
	 * The sync onto main put two suffixes on this line: main's assumption clause
	 * (WHICH signal said this launch is a run rather than a person) and this
	 * branch's Dock clause (what the mac window does about the tile). Each half has
	 * its own assertion above, and the two never meet: the assumption test asserts
	 * fragments, and the whole-sentence test above passes a NAMED mode, which by
	 * construction carries no assumption at all. The platform was left to the
	 * default too, so on CI — `Desktop Tests` runs on ubuntu-latest, where
	 * `process.platform` is not darwin — the composed mac line was never rendered
	 * by any assertion (round 4, R11).
	 *
	 * Both spellings are pinned as whole sentences, because the join is the part the
	 * sync introduced and the Linux one is where the mac-only clause must not be.
	 * The aside trails the sentence since design round 4's D18 measured where an
	 * infix put the mode's colon and the facts a wrapped row starts with.
	 */
	assert.equal(
		describeWindowLaunch(
			plan({ argv: ["--user-data-dir=/tmp/rig"] }),
			"darwin",
		),
		"window mode headless: 1380x900, window created and never shown, page throttling off, no Dock tile (mode assumed: --user-data-dir marks an agent-driven launch, and no window mode was named)",
	);
	assert.equal(
		describeWindowLaunch(plan({ argv: ["--user-data-dir=/tmp/rig"] }), "linux"),
		"window mode headless: 1380x900, window created and never shown, page throttling off (mode assumed: --user-data-dir marks an agent-driven launch, and no window mode was named)",
	);
});

test("only a headless run with a launcher watches that launcher", () => {
	const watch = (input) => resolveLauncherWatchPlan(input);

	// The default: an app a person started, in the Dock, closed by them.
	const normal = watch({ mode: "normal", launcherPid: 4242 });
	assert.equal(normal.watch, false);
	assert.equal(normal.launcherPid, null);
	assert.match(normal.reason, /not launcher-bound/);

	// `inactive` is a run somebody may be watching, so it is not bound either.
	assert.equal(watch({ mode: "inactive", launcherPid: 4242 }).watch, false);

	// The case this exists for: a harness booted the app and may go away.
	const headless = watch({ mode: "headless", launcherPid: 4242 });
	assert.equal(headless.watch, true);
	assert.equal(headless.launcherPid, 4242);
	assert.match(headless.reason, /pid 4242/);

	// A run that detached on purpose has no launcher to watch, and is not
	// guessed at: `ppid 1` is the launcher being absent, not a launcher that
	// died, and only the second one is a leak.
	for (const pid of [0, 1, -1, 4242.5, Number.NaN]) {
		const detached = watch({ mode: "headless", launcherPid: pid });
		assert.equal(detached.watch, false, `pid ${pid}`);
		assert.equal(detached.launcherPid, null, `pid ${pid}`);
		assert.match(detached.reason, /already detached/, `pid ${pid}`);
	}
});

test("S3: the bounded visible probe is the one visible run that watches its launcher", () => {
	const probe = (pid, overrides = {}) =>
		resolveLauncherWatchPlan({
			mode: "inactive",
			launcherPid: pid,
			boundedVisibleProbe: true,
			...overrides,
		});

	// Every pre-S3 input is untouched: the flag defaults to false and the false
	// branch is the same code path, asserted by identity of the whole answer.
	for (const mode of ["normal", "inactive", "headless"]) {
		for (const pid of [4242, 1, 0, 4242.5]) {
			assert.deepEqual(
				resolveLauncherWatchPlan({
					mode,
					launcherPid: pid,
					boundedVisibleProbe: false,
				}),
				resolveLauncherWatchPlan({ mode, launcherPid: pid }),
				`${mode}/${pid}`,
			);
		}
	}

	const watched = probe(4242);
	assert.equal(watched.watch, true);
	assert.equal(watched.launcherPid, 4242);
	assert.match(watched.reason, /capped/);

	// The flag never widens the rule to another visible mode: only `inactive`.
	assert.equal(
		resolveLauncherWatchPlan({
			mode: "normal",
			launcherPid: 4242,
			boundedVisibleProbe: true,
		}).watch,
		false,
	);

	// A detached probe has no launcher; the 120 s cap is the lifetime then.
	for (const pid of [0, 1, -1, 4242.5, Number.NaN]) {
		const detached = probe(pid);
		assert.equal(detached.watch, false, `pid ${pid}`);
		assert.equal(detached.launcherPid, null, `pid ${pid}`);
		assert.match(detached.reason, /already detached/, `pid ${pid}`);
	}

	// An explicit keep-alive still wins: it is the operator's own opt-out.
	const opted = probe(4242, {
		env: { [LAUNCHER_KEEP_ALIVE_ENV]: "1" },
	});
	assert.equal(opted.watch, false);
	assert.match(opted.reason, /outlives its launcher/);
});

test("the keep-alive opt-out is read tightly, and only for headless runs", () => {
	const withEnv = (value) =>
		resolveLauncherWatchPlan({
			mode: "headless",
			launcherPid: 4242,
			env: { [LAUNCHER_KEEP_ALIVE_ENV]: value },
		});
	for (const value of ["1", "true", "TRUE", " yes ", "On"]) {
		const opted = withEnv(value);
		assert.equal(opted.watch, false, value);
		assert.match(opted.reason, /outlives its launcher/, value);
	}
	// Anything else — including a value that merely looks like a falsy one —
	// leaves the default in place, because the default is the one that does not
	// accumulate instances and a typo must not choose the leaky branch.
	for (const value of ["0", "false", "", "  ", "no", "maybe"]) {
		assert.equal(withEnv(value).watch, true, value);
	}
	assert.equal(
		resolveLauncherWatchPlan({ mode: "headless", launcherPid: 4242 }).watch,
		true,
	);
});

test("the raise policy is the only thing that decides how a window comes forward", () => {
	// Exhaustive over the three modes and both operations, with a fake window
	// that records the calls, because these two functions are the whole of the
	// policy: everything else in the app asks them.
	const presented = [];
	for (const show of ["focus", "inactive", "never"]) {
		const window = fakeWindow();
		presentWindow(window, show, { trigger: "initial-present" });
		presented.push([show, window.calls]);
	}
	assert.deepEqual(presented, [
		// A person's launch: show() and nothing else, exactly what shipped.
		["focus", ["show"]],
		["inactive", ["showInactive"]],
		["never", []],
	]);

	const raised = [];
	for (const show of ["focus", "inactive", "never"]) {
		const window = fakeWindow();
		raiseWindow(window, show, { trigger: "second-instance" });
		raised.push([show, window.calls]);
	}
	assert.deepEqual(raised, [
		["focus", ["show", "focus"]],
		["inactive", ["showInactive"]],
		["never", []],
	]);

	/*
	 * A minimised window is restored only for a FOCUS-class request (UX review
	 * U3): `restore()` takes a window back out of the Dock, and an `inactive`
	 * request is precisely the one that must not do that -- AND IT MAY NOT DO IT BY
	 * ORDERING EITHER. macOS deminiaturises a window as part of ordering it, so
	 * `showInactive()` on a Dock-ed window brought it back even after the explicit
	 * `restore()` was removed; measured, the window's own state went
	 * `minimized: true` -> `false` with `applied=showInactive`. So a minimised
	 * window is left alone and an `inactive` request only orders one that is
	 * already on screen.
	 */
	const restored = [];
	for (const show of ["focus", "inactive", "never"]) {
		const window = fakeWindow({ minimized: true });
		raiseWindow(window, show, { trigger: "second-instance" });
		restored.push([show, window.calls]);
	}
	assert.deepEqual(restored, [
		["focus", ["restore", "show", "focus"]],
		["inactive", []],
		["never", []],
	]);

	/*
	 * AND THE DECLINED REQUEST IS REPORTED (review round 2, MINOR-1). Returning
	 * silently made a request that was declined indistinguishable from one that
	 * never arrived — while the losing launch had been told the running app "may
	 * order its window forward". `never` stays silent: that is the documented
	 * promise of a mode that raises nothing, and there is no declined request in it.
	 */
	const declined = [];
	raiseWindow(fakeWindow({ minimized: true }), "inactive", {
		trigger: "second-instance",
		requester: { pid: 7, cwd: "/tmp/x" },
		report: (line) => declined.push(line),
	});
	assert.deepEqual(declined, [
		"trigger=second-instance mode=inactive requested=inactive pid=7 cwd=/tmp/x applied=skipped+minimised",
	]);

	// The `never` promise, re-asserted beside it so the two cannot drift.
	const silentNever = [];
	raiseWindow(fakeWindow({ minimized: true }), "never", {
		trigger: "second-instance",
		report: (line) => silentNever.push(line),
	});
	assert.deepEqual(silentNever, []);
});

/**
 * The RAISE TRIGGERS, as a list, so a name cannot be added to the union without
 * a line to go with it.
 */
const RAISE_TRIGGERS = [
	"initial-present",
	"second-instance",
	// The Dock click, named by #636's gate: a person asking for a windowless app is
	// not this process's own launch, and the request carries ONE name — on the
	// window it presents and on the refusal a quitting process answers it with.
	"activate",
	"banner-click",
	"viewer-focus",
	"viewer-resume",
	// A driven page's popup (docs/design/browser-oauth-popups.md 2.4): the trigger
	// `presentPopupWindow` reports under, so the popup cannot be added to the
	// union without the line-format test below covering it.
	"popup-open",
	// A held agent popup the user presented by clicking its sidebar row
	// (`browser/user-attention.ts`): the only browser-host presentation left that
	// is not a driven page's own popup, and it follows a person's click.
	"popup-attention-open",
];

/** A window that records what a raise did to it. */
const fakeWindow = ({ minimized = false } = {}) => {
	const calls = [];
	return {
		calls,
		show: () => calls.push("show"),
		showInactive: () => calls.push("showInactive"),
		focus: () => calls.push("focus"),
		isMinimized: () => minimized,
		restore: () => calls.push("restore"),
	};
};

/**
 * A session id the open-session parser accepts: twelve hex characters is the
 * shape a launch may name, and anything else counts as absent.
 */
const LAUNCHED_SESSION = "a1b2c3d4e5f6";

test("a raise names its trigger, the mode, the requester and what it did", () => {
	/*
	 * Why this is asserted rather than left to the comments: `window-raise.ts`
	 * logged nothing at all before this change, which is exactly why the
	 * operator's report ("the app steals my focus whenever a chat completes")
	 * could not be answered on the machine where it happened. Every call site
	 * raises a window from a different cause, and the line has to say which.
	 *
	 * The MODE token is asserted separately from `requested` (review round 1): the
	 * line used to print only the show token, so `requested=normal` — the value a
	 * reader greps for to find the ordinary launch — did not exist anywhere.
	 */
	const lines = [];
	for (const trigger of RAISE_TRIGGERS) {
		raiseWindow(fakeWindow(), "focus", {
			trigger,
			report: (line) => lines.push(line),
		});
	}
	assert.deepEqual(
		lines,
		RAISE_TRIGGERS.map(
			(trigger) =>
				`trigger=${trigger} mode=normal requested=focus applied=show+focus`,
		),
	);

	// `applied` is read off the calls, not derived from `requested`: that is what
	// lets the operator match a line against the focus they just lost.
	const inactive = [];
	raiseWindow(fakeWindow(), "inactive", {
		trigger: "second-instance",
		report: (line) => inactive.push(line),
	});
	assert.deepEqual(inactive, [
		"trigger=second-instance mode=inactive requested=inactive applied=showInactive",
	]);

	const minimized = [];
	raiseWindow(fakeWindow({ minimized: true }), "focus", {
		trigger: "banner-click",
		report: (line) => minimized.push(line),
	});
	assert.deepEqual(minimized, [
		"trigger=banner-click mode=normal requested=focus applied=restore+show+focus",
	]);

	const presented = [];
	presentWindow(fakeWindow(), "inactive", {
		trigger: "initial-present",
		report: (line) => presented.push(line),
	});
	assert.deepEqual(presented, [
		"trigger=initial-present mode=inactive requested=inactive applied=showInactive",
	]);

	// WHO ASKED, when the requester could say (UX review U2): a pid and a cwd make
	// the line actionable on a machine where several agents launch this app, and a
	// line without them means this process asked itself.
	const byRequester = [];
	raiseWindow(fakeWindow(), "focus", {
		trigger: "second-instance",
		requester: { pid: 9182, cwd: "/Users/someone/project" },
		report: (line) => byRequester.push(line),
	});
	assert.deepEqual(byRequester, [
		"trigger=second-instance mode=normal requested=focus pid=9182 cwd=/Users/someone/project applied=show+focus",
	]);

	// A requester that declared only half of it prints only that half: an empty
	// `cwd=` would read as a declaration of the empty string rather than as the
	// absence it is.
	const pidOnly = [];
	raiseWindow(fakeWindow(), "focus", {
		trigger: "second-instance",
		requester: { pid: 1 },
		report: (line) => pidOnly.push(line),
	});
	assert.deepEqual(pidOnly, [
		"trigger=second-instance mode=normal requested=focus pid=1 applied=show+focus",
	]);

	// SILENT WHEN NOTHING IS RAISED. A headless run's whole value is that it
	// leaves no trace, its logs included, and the two functions are the only
	// place that rule can be enforced for both of them.
	const silent = [];
	const report = (line) => silent.push(line);
	raiseWindow(fakeWindow(), "never", { trigger: "second-instance", report });
	presentWindow(fakeWindow(), "never", { trigger: "initial-present", report });
	assert.deepEqual(silent, []);

	// A reporter is optional; a raise with none is silent rather than a crash.
	raiseWindow(fakeWindow(), "focus", { trigger: "viewer-focus" });
	presentWindow(fakeWindow(), "focus", { trigger: "initial-present" });
});

test("a popup presents only under the mode gate, and the never plan hides one that came up visible", () => {
	/*
	 * `presentPopupWindow` is a popup's ONE presentation path (docs/design/
	 * browser-oauth-popups.md 2.4). This case drives the two halves the e2e proof
	 * cannot falsify in isolation: the effective show it is GIVEN is what it
	 * applies (focus → show, inactive → showInactive, never → silence), and the
	 * `never` fallback — a popup that reads visible under a plan that promised
	 * nobody would see it — hides the window and reports loudly, because a fired
	 * fallback is a bug to fix rather than a feature to keep.
	 */
	const popupWindow = ({ visible = false } = {}) => {
		const calls = [];
		return {
			calls,
			show: () => calls.push("show"),
			showInactive: () => calls.push("showInactive"),
			focus: () => calls.push("focus"),
			isMinimized: () => false,
			restore: () => calls.push("restore"),
			isDestroyed: () => false,
			isVisible: () => visible,
			hide: () => calls.push("hide"),
		};
	};

	const focused = popupWindow();
	const focusLines = [];
	presentPopupWindow(focused, "focus", {
		trigger: "popup-open",
		report: (line) => focusLines.push(line),
	});
	// `show()`, and deliberately NOT an added `focus()`: that is what
	// `presentWindow` ships for a first presentation, and on macOS `show()` already
	// activates and focuses the window.
	assert.deepEqual(focused.calls, ["show"]);
	assert.deepEqual(focusLines, [
		"trigger=popup-open mode=normal requested=focus applied=show",
	]);

	const inactive = popupWindow();
	const inactiveLines = [];
	presentPopupWindow(inactive, "inactive", {
		trigger: "popup-open",
		report: (line) => inactiveLines.push(line),
	});
	assert.deepEqual(inactive.calls, ["showInactive"]);
	assert.deepEqual(inactiveLines, [
		"trigger=popup-open mode=inactive requested=inactive applied=showInactive",
	]);

	// The `never` plan is silent and touches nothing — the mode's whole promise,
	// which a popup under headless shares with every other presentation.
	const hidden = popupWindow();
	const hiddenLines = [];
	presentPopupWindow(hidden, "never", {
		trigger: "popup-open",
		report: (line) => hiddenLines.push(line),
	});
	assert.deepEqual(hidden.calls, []);
	assert.deepEqual(hiddenLines, []);

	// The fallback. A window that reads visible despite `show:false` is hidden and
	// the line is loud: `fallback=fired` is the only reading a headless run
	// leaves of a bug that would otherwise flash a window nobody was meant to
	// see, and the e2e proof asserts the token never appears there.
	const leaked = popupWindow({ visible: true });
	const leakedLines = [];
	presentPopupWindow(leaked, "never", {
		trigger: "popup-open",
		report: (line) => leakedLines.push(line),
	});
	assert.deepEqual(leaked.calls, ["hide"]);
	assert.deepEqual(leakedLines, [
		"trigger=popup-open mode=headless requested=never applied=hide fallback=fired",
	]);
});

test("a second launch's intent travels on the request that lost the lock, and the fallback is focus", () => {
	/*
	 * The defect this pins: `second-instance` is delivered to the process that
	 * WON the lock, and the losing process's environment is not part of what it
	 * receives. The documented agent launches put the mode in exactly that
	 * environment (`pnpm app:headless` is
	 * `LOCAL_OPERATOR_UI_WINDOW_MODE=headless electron .`), so before this the
	 * winner answered with its OWN plan — `show()` + `focus()` for the ordinary
	 * app — and an agent's deliberately invisible run yanked the operator's
	 * window to the front. Measured before the change: frontmost went from the
	 * operator's app to the agent's, on every sample.
	 */
	assert.deepEqual(windowIntentPayload("headless"), {
		[WINDOW_INTENT_KEY]: { mode: "headless" },
	});
	// The requester's identity rides along for the log line only (UX review U2),
	// and half of it is printed only when it was given.
	assert.deepEqual(windowIntentPayload("headless", { pid: 7 }), {
		[WINDOW_INTENT_KEY]: { mode: "headless", pid: 7 },
	});
	assert.deepEqual(windowIntentPayload("inactive", { cwd: "/tmp/x" }), {
		[WINDOW_INTENT_KEY]: { mode: "inactive", cwd: "/tmp/x" },
	});
	assert.deepEqual(
		readWindowIntent(
			windowIntentPayload("headless", { pid: 7, cwd: "/tmp/x" }),
		),
		{ mode: "headless", pid: 7, cwd: "/tmp/x" },
	);
	/*
	 * A BARE MODE STRING IS STILL READ. That is what the first cut of this
	 * channel sent; a build that predates the object form must keep its mode
	 * honoured rather than be silently downgraded to `focus`.
	 */
	assert.deepEqual(readWindowIntent({ [WINDOW_INTENT_KEY]: "inactive" }), {
		mode: "inactive",
	});
	assert.equal(
		resolveSecondLaunchShow({
			argv: ["electron", "."],
			additionalData: windowIntentPayload("headless"),
		}),
		"never",
	);
	assert.equal(
		resolveSecondLaunchShow({
			argv: ["electron", "."],
			additionalData: windowIntentPayload("inactive"),
		}),
		"inactive",
	);

	// The command line is the fallback, for a launch that reaches the window
	// server through a path which drops the environment (`open --args`).
	assert.equal(
		resolveSecondLaunchShow({
			argv: ["electron", ".", "--window-mode=headless"],
		}),
		"never",
	);
	assert.equal(
		resolveSecondLaunchShow({
			argv: ["electron", ".", "--window-mode", "inactive"],
		}),
		"inactive",
	);

	// UNDECLARED KEEPS TODAY'S BEHAVIOUR: this is a person double-clicking the
	// app while it runs, and it must still come to the front.
	assert.equal(resolveSecondLaunchShow({ argv: ["electron", "."] }), "focus");
	assert.equal(resolveSecondLaunchShow({}), "focus");

	// Anything this build does not model is ABSENT rather than guessed at: an
	// older release on either side of the boundary attaches nothing, and a
	// payload is data from another process, so it degrades to the undeclared
	// behaviour instead of throwing or being believed.
	for (const unrecognised of [
		undefined,
		null,
		"headless",
		42,
		{},
		{ [WINDOW_INTENT_KEY]: "hedless" },
		{ [WINDOW_INTENT_KEY]: 7 },
		{ [WINDOW_INTENT_KEY]: "" },
		{ [WINDOW_INTENT_KEY]: { mode: "hedless" } },
		{ [WINDOW_INTENT_KEY]: { mode: 7 } },
		{ [WINDOW_INTENT_KEY]: {} },
	]) {
		assert.equal(readWindowIntent(unrecognised), null, String(unrecognised));
		assert.equal(
			resolveSecondLaunchShow({
				argv: ["electron", "."],
				additionalData: unrecognised,
			}),
			"focus",
			String(unrecognised),
		);
	}
});

test("the requester's identity is read for the log and cannot become a decision", () => {
	// `readSecondLaunchRequest` is where the two payload halves meet the argv: the
	// conversation is argv-only, the mode is payload-then-argv, and the pid/cwd fall
	// back to what Electron reports about the second instance (which always has the
	// working directory, and never has the pid).
	const request = readSecondLaunchRequest({
		commandLine: ["electron", ".", `--open-session=${LAUNCHED_SESSION}`],
		additionalData: windowIntentPayload("headless", {
			pid: 4242,
			cwd: "/tmp/elsewhere",
		}),
		workingDirectory: "/tmp/from-electron",
	});
	assert.deepEqual(request, {
		session: LAUNCHED_SESSION,
		show: "never",
		requester: { pid: 4242, cwd: "/tmp/elsewhere" },
	});

	/*
	 * A DECLARED FIELD IS A LINE-ORIENTED LOG'S INPUT (review round 2, NIT-2): a
	 * `cwd` is legal on POSIX with a newline in it, and printing it verbatim forges
	 * a second `[window-raise]` line. Control characters become spaces and the value
	 * is capped; an all-control value is absence, not an empty field.
	 */
	assert.deepEqual(
		readWindowIntent(
			windowIntentPayload("headless", {
				cwd: "/tmp/one\n[window-raise] forged",
			}),
		),
		{ mode: "headless", cwd: "/tmp/one [window-raise] forged" },
	);
	// Each control character becomes a space, so the forged line break cannot
	// survive whatever it is spelled with (CR, LF, BEL, DEL, the C0 run).
	assert.deepEqual(
		readWindowIntent(
			windowIntentPayload("headless", { cwd: "/tmp/\u0007bell\r\nx" }),
		),
		{ mode: "headless", cwd: "/tmp/ bell  x" },
	);
	assert.deepEqual(
		readWindowIntent(windowIntentPayload("headless", { cwd: "\n\n" })),
		{ mode: "headless" },
	);
	/*
	 * AND NOT ONLY THE ASCII CONTROLS (review round 3, NIT-2): the claim was "control
	 * characters", the code flattened C0 and DEL, and C1 (where NEL `\u0085` — a line
	 * break to a terminal that honours it — lives) plus the Unicode line and
	 * paragraph separators passed through. Every class that can break a line is
	 * flattened now, because a claim the code does not keep is worse than the gap it
	 * describes.
	 */
	assert.deepEqual(
		readWindowIntent(
			windowIntentPayload("headless", {
				cwd: "/tmp/c1\u0085nel\u2028sep\u2029par\u009fdone",
			}),
		),
		{ mode: "headless", cwd: "/tmp/c1 nel sep par done" },
	);
	const long = "a".repeat(400);
	const capped = readWindowIntent(
		windowIntentPayload("headless", { cwd: long }),
	)?.cwd;
	assert.ok(
		capped?.startsWith("a".repeat(200)) && capped.length <= 204,
		`cwd not capped to 200 characters plus a marker: ${capped?.length}`,
	);
	// A pid that is not a safe integer is not a pid.
	assert.deepEqual(
		readWindowIntent(
			windowIntentPayload("headless", { pid: Number.MAX_VALUE }),
		),
		{ mode: "headless" },
	);
	assert.deepEqual(
		readWindowIntent(windowIntentPayload("headless", { pid: 1.5 })),
		{ mode: "headless" },
	);

	// An older launch attaches nothing: the working directory Electron reports is
	// still worth printing, and no pid is invented for it.
	assert.deepEqual(
		readSecondLaunchRequest({
			commandLine: ["electron", "."],
			workingDirectory: "/tmp/from-electron",
		}),
		{ session: null, show: "focus", requester: { cwd: "/tmp/from-electron" } },
	);

	// Nothing to say at all: null rather than an empty object, so the line prints
	// no `pid=`/`cwd=` fields instead of empty ones.
	assert.deepEqual(
		readSecondLaunchRequest({ commandLine: ["electron", "."] }),
		{
			session: null,
			show: "focus",
			requester: null,
		},
	);
});

test("a second launch raises the window only as far as it asked", () => {
	// The three cases the operator's report needs, end to end through the policy:
	// a headless request raises NOTHING, an inactive request orders the window
	// without activating the app, and an undeclared request is the person's own
	// second launch, unchanged.
	const raised = [];
	for (const argv of [
		["electron", ".", "--window-mode=headless"],
		["electron", ".", "--window-mode=inactive"],
		["electron", "."],
	]) {
		const window = fakeWindow();
		raiseWindow(window, resolveSecondLaunchShow({ argv }), {
			trigger: "second-instance",
		});
		raised.push([argv.at(-1), window.calls]);
	}
	assert.deepEqual(raised, [
		["--window-mode=headless", []],
		["--window-mode=inactive", ["showInactive"]],
		[".", ["show", "focus"]],
	]);

	// And the same three through the channel the documented scripts actually use,
	// where the command line carries no mode at all.
	for (const [mode, expected] of [
		["headless", []],
		["inactive", ["showInactive"]],
		["normal", ["show", "focus"]],
	]) {
		const window = fakeWindow();
		raiseWindow(
			window,
			resolveSecondLaunchShow({
				argv: ["electron", "."],
				additionalData: windowIntentPayload(mode),
			}),
			{ trigger: "second-instance" },
		);
		assert.deepEqual(window.calls, expected, `carried ${mode}`);
	}
});

test("a headless-declared second launch still names the conversation", () => {
	/*
	 * The delivery and the raise are different promises, and this is the test that
	 * keeps a click from becoming a silent no-op: the window's CONTENT moves to
	 * the conversation the launch named while the window itself stays where the
	 * mode says. Both halves are asserted here because a fix that answered the
	 * raise by dropping the conversation would pass every test about focus.
	 */
	const request = readSecondLaunchRequest({
		commandLine: ["electron", ".", `--open-session=${LAUNCHED_SESSION}`],
		additionalData: windowIntentPayload("headless"),
	});
	assert.deepEqual(request, {
		session: LAUNCHED_SESSION,
		show: "never",
		requester: null,
	});

	const window = fakeWindow();
	const applied = [];
	applySecondLaunch(request, {
		window,
		// `index.ts` owns delivery, so this mirrors what its window path does:
		// send the conversation, then come forward only as far as the request
		// allows. WHAT THIS DOES NOT PIN: that `index.ts` really does it in that
		// order — see the seam note in the PR thread.
		openConversation: (sessionId, delivered) => {
			applied.push([sessionId, delivered.show]);
			raiseWindow(window, delivered.show, {
				trigger: "second-instance",
				requester: delivered.requester ?? undefined,
			});
		},
		queue: () => {
			throw new Error("a deliverable conversation must not be queued");
		},
	});
	assert.deepEqual(applied, [[LAUNCHED_SESSION, "never"]]);
	assert.deepEqual(
		window.calls,
		[],
		"a headless request must not raise the window on the delivery path either",
	);

	// The control for that pair, so the assertion above cannot pass because the
	// delivery path never raises anything in any mode.
	const focused = fakeWindow();
	applySecondLaunch(
		readSecondLaunchRequest({
			commandLine: ["electron", ".", `--open-session=${LAUNCHED_SESSION}`],
		}),
		{
			window: focused,
			openConversation: (sessionId, delivered) => {
				raiseWindow(focused, delivered.show, { trigger: "second-instance" });
			},
			queue: () => {},
		},
	);
	assert.deepEqual(focused.calls, ["show", "focus"]);
});

test("a second launch with no conversation raises by its own mode, and a parked one keeps it", () => {
	const cases = [
		[undefined, ["show", "focus"]],
		[windowIntentPayload("headless"), []],
		[windowIntentPayload("inactive"), ["showInactive"]],
	];
	for (const [additionalData, expected] of cases) {
		const window = fakeWindow();
		applySecondLaunch(
			readSecondLaunchRequest({
				commandLine: ["electron", "."],
				additionalData,
			}),
			{ window, openConversation: () => {}, queue: () => {} },
		);
		assert.deepEqual(
			window.calls,
			expected,
			`intent ${JSON.stringify(additionalData)}`,
		);
	}

	// A launch that arrives before there is a window to send to is PARKED with its
	// mode rather than dropped: by the time the queue flushes, the argv and the
	// payload it arrived with are gone, and re-deriving them is how a headless
	// request becomes a raise.
	const parked = [];
	applySecondLaunch(
		readSecondLaunchRequest({
			commandLine: ["electron", ".", `--open-session=${LAUNCHED_SESSION}`],
			additionalData: windowIntentPayload("headless", { pid: 31 }),
		}),
		{
			window: null,
			openConversation: null,
			queue: (sessionId, queued) =>
				parked.push([sessionId, queued.show, queued.requester]),
		},
	);
	assert.deepEqual(parked, [[LAUNCHED_SESSION, "never", { pid: 31 }]]);

	/*
	 * NO WINDOW, NO CONVERSATION: the request opens the app's own window.
	 *
	 * It used to do nothing at all, which is why a windowless app ignored the
	 * operator launching it again (nothing appeared) and why a conversation parked
	 * by a `headless` request had no launch to open it. `headless` still opens
	 * nothing: that is the whole of the mode's promise, and the parked conversation
	 * waits for the window that comes next.
	 */
	for (const [additionalData, expected] of [
		[undefined, ["focus"]],
		[windowIntentPayload("inactive"), ["inactive"]],
		[windowIntentPayload("headless"), []],
	]) {
		const opened = [];
		applySecondLaunch(
			readSecondLaunchRequest({
				commandLine: ["electron", "."],
				additionalData,
			}),
			{
				window: null,
				openConversation: null,
				queue: () => {},
				openWindow: (request) => opened.push(request.show),
			},
		);
		assert.deepEqual(
			opened,
			expected,
			`a windowless app with ${JSON.stringify(additionalData)}`,
		);
	}

	// With a window there is nothing to open: the raise is the whole answer, and a
	// target that never opens a window must not be required to provide one.
	applySecondLaunch(
		readSecondLaunchRequest({ commandLine: ["electron", "."] }),
		{
			window: fakeWindow(),
			openConversation: null,
			queue: () => {},
			openWindow: () => {
				throw new Error("a request with a window must not open another");
			},
		},
	);
});

test("a second launch arriving while the process is quitting is refused, and says so", () => {
	/*
	 * THE OPERATOR'S REPORT (#636). Cmd+Q closes the window while the process
	 * keeps tearing down — the session-cookie hold, then the owned-backend stop,
	 * seconds of it — with the single-instance lock still held. A relaunch inside
	 * that window used to be answered by the dying process with a window that
	 * died with the shutdown: "the relaunched app opens onto the app still
	 * shutting down". The refusal is whole (nothing created, nothing raised,
	 * nothing parked) and it is a LINE, because the losing launch was told the
	 * app would raise its window — silence is the one answer a reader cannot
	 * check.
	 */
	const handle = (extra = {}) => {
		const calls = [];
		const lines = [];
		return {
			calls,
			lines,
			target: {
				window: null,
				openConversation: (sessionId) =>
					calls.push(["openConversation", sessionId]),
				queue: (sessionId) => calls.push(["queue", sessionId]),
				openWindow: (request) => calls.push(["openWindow", request.show]),
				quitting: true,
				report: (line) => lines.push(line),
				...extra,
			},
		};
	};

	// A windowless app and a person's undeclared launch: the request that used to
	// create a window gets the line and nothing else.
	const plain = handle();
	applySecondLaunch(
		readSecondLaunchRequest({ commandLine: ["electron", "."] }),
		plain.target,
	);
	assert.deepEqual(plain.calls, []);
	assert.deepEqual(plain.lines, [
		"trigger=second-instance mode=normal requested=focus applied=skipped+quitting",
	]);

	// A named conversation is neither delivered nor parked: the delivery would
	// land in a dying window, and a park's own line would promise a next window
	// this process will never create.
	const named = handle();
	applySecondLaunch(
		readSecondLaunchRequest({
			commandLine: ["electron", ".", `--open-session=${LAUNCHED_SESSION}`],
			additionalData: windowIntentPayload("headless", {
				pid: 55,
				cwd: "/tmp/l",
			}),
		}),
		named.target,
	);
	assert.deepEqual(named.calls, []);
	assert.deepEqual(named.lines, [
		"trigger=second-instance mode=headless requested=never pid=55 cwd=/tmp/l applied=skipped+quitting",
	]);

	// ...and the same refusal while a window is still up — the session-cookie
	// hold's window, where the request would otherwise raise it one last time:
	// nothing raised, nothing delivered, one line.
	const open = handle({ window: fakeWindow() });
	applySecondLaunch(
		readSecondLaunchRequest({ commandLine: ["electron", "."] }),
		open.target,
	);
	assert.deepEqual(open.target.window.calls, []);
	assert.deepEqual(open.lines, [
		"trigger=second-instance mode=normal requested=focus applied=skipped+quitting",
	]);

	/*
	 * THE CONTROL: the same request against the same target shape without
	 * `quitting` behaves exactly as it did before — the gate, not the shape, is
	 * what changed. Without this, the refusals above would also pass if the
	 * requests had simply stopped being answered at all.
	 */
	const control = handle({ quitting: undefined });
	applySecondLaunch(
		readSecondLaunchRequest({ commandLine: ["electron", "."] }),
		control.target,
	);
	assert.deepEqual(control.calls, [["openWindow", "focus"]]);
	assert.deepEqual(control.lines, []);
});

test("the Dock click's refusal carries the name its window would present under", () => {
	/*
	 * The trigger is the log's vocabulary of REQUESTS, so the Dock click has one
	 * name: `activate` on the window its handler creates (`index.ts` passes it)
	 * and on the refusal a quitting process answers the same click with. The
	 * refusal must not be parkable either — there is no delivery in a Dock click
	 * to refuse — which is the row this asserts against the gate directly.
	 */
	const lines = [];
	reportSkippedWhileQuitting(
		{ trigger: "activate", report: (line) => lines.push(line) },
		OPERATOR_SHOW,
	);
	assert.deepEqual(lines, [
		"trigger=activate mode=normal requested=focus applied=skipped+quitting",
	]);
	assert.equal(
		canRetargetWindow({ trigger: "activate", show: "never" }, true),
		true,
		"a Dock click is the operator's own act whatever plan this process runs under",
	);
});

test("a cancelled quit lets go of the state, so the next request is answered normally", () => {
	/*
	 * ROUND-1 FINDING F-1, driven on the shipped object. `quitInProgress` had no
	 * release, and a quit CAN be cancelled after `before-quit`: the setup
	 * window's close interception during an install asks "Quit without setup?",
	 * and "Keep setting up" (the default and the cancel answer) leaves the run
	 * exactly where it was. Left set, the state refused every later second
	 * launch and Dock click for the process's life although the app was running
	 * normally. This walks the real sequence — begin, refuse, cancel, answer —
	 * through the same `applySecondLaunch` target the app builds, fed by
	 * `state.isQuitting()` exactly as `index.ts` feeds it per request, and
	 * asserts the answers a cancelled quit owes. The Dock-click half is the same
	 * read, pinned at the source in the test below.
	 */
	const state = createQuitState();
	assert.equal(state.isQuitting(), false, "a process that never began a quit");

	state.begin();
	assert.equal(
		state.isQuitting(),
		true,
		"the first before-quit entry claims the process",
	);
	const during = { calls: [], lines: [] };
	applySecondLaunch(
		readSecondLaunchRequest({ commandLine: ["electron", "."] }),
		{
			window: null,
			openConversation: (session) =>
				during.calls.push(["openConversation", session]),
			queue: (session) => during.calls.push(["queue", session]),
			openWindow: (request) => during.calls.push(["openWindow", request.show]),
			quitting: state.isQuitting(),
			report: (line) => during.lines.push(line),
		},
	);
	assert.deepEqual(
		during.calls,
		[],
		"mid-quit, the request is refused whole — nothing created, raised or parked",
	);
	assert.deepEqual(during.lines, [
		"trigger=second-instance mode=normal requested=focus applied=skipped+quitting",
	]);

	state.cancel();
	assert.equal(
		state.isQuitting(),
		false,
		"the installer's declined dialog releases the state beside its own cancellation",
	);
	const after = { calls: [], lines: [] };
	applySecondLaunch(
		readSecondLaunchRequest({ commandLine: ["electron", "."] }),
		{
			window: null,
			openConversation: (session) =>
				after.calls.push(["openConversation", session]),
			queue: (session) => after.calls.push(["queue", session]),
			openWindow: (request) => after.calls.push(["openWindow", request.show]),
			quitting: state.isQuitting(),
			report: (line) => after.lines.push(line),
		},
	);
	assert.deepEqual(
		after.calls,
		[["openWindow", "focus"]],
		"after a cancelled quit, the next request opens normally again",
	);
	assert.deepEqual(after.lines, [], "and nothing is refused");

	// A release is not a spent token: the app can quit again — a Cmd+Q after the
	// declined dialog — and that quit claims the process just the same.
	state.begin();
	assert.equal(
		state.isQuitting(),
		true,
		"a second quit is claimable after a cancellation",
	);
});

test("the quit state has one setter and one release, and the release is the installer's declined dialog", () => {
	/*
	 * The state lives in `src/main/quit-state.ts` and the test above drives it;
	 * the WIRING lives in `src/main/index.ts`, which no test here can boot, so it
	 * is pinned at the source — the way this repository pins the call shapes it
	 * cannot execute. FOUR facts, each asserted against the BODY it must live in
	 * (round-1 review, F-1 and its second note: the previous spelling asserted
	 * substrings over the whole file, so the wiring could drift into another
	 * handler and stay green while the real one went dead):
	 *
	 *  - `before-quit`'s first entry SETS the state, once, BEFORE the hold that
	 *    can wait on the session-cookie budget;
	 *  - the app's ONE release is the `onQuitCancelled` callback handed to
	 *    `BackendInstaller` — and on the installer's side it is called from the
	 *    DECLINED "Quit without setup?" answer, never from the accepted one, so
	 *    a quit that proceeds keeps claiming the process;
	 *  - the `second-instance` target carries the state, per request;
	 *  - the Dock click consults it before creating a window.
	 */
	const index = readFileSync(join("src", "main", "index.ts"), "utf8");

	const beforeQuitAt = index.indexOf('app.on("before-quit"');
	assert.ok(beforeQuitAt > 0, "the before-quit handler is still there");
	const beforeQuit = index.slice(
		beforeQuitAt,
		index.indexOf("\n// The exit event is synchronous", beforeQuitAt),
	);
	assert.equal(
		index.split("quitState.begin();").length - 1,
		1,
		"exactly one site sets the quit state in the file",
	);
	assert.equal(
		beforeQuit.split("quitState.begin();").length - 1,
		1,
		"and it is inside before-quit's own body",
	);
	assert.ok(
		beforeQuit.indexOf("quitState.begin();") <
			beforeQuit.indexOf("holdQuitForSessionCookieSnapshot(event)"),
		"the quit state must be set before the session-cookie hold can wait",
	);

	assert.equal(
		index.split("quitState.cancel()").length - 1,
		1,
		"exactly one site releases the quit state in the file",
	);
	const constructionAt = index.indexOf("new BackendInstaller(");
	assert.ok(
		constructionAt > 0,
		"the installer is still constructed in index.ts",
	);
	const construction = index.slice(
		constructionAt,
		index.indexOf("});", constructionAt),
	);
	assert.match(
		construction,
		/onQuitCancelled:\s*\(\)\s*=>\s*\{/,
		"the release is the installer's onQuitCancelled callback — a cancelled quit lets go of the state beside its own cancellation",
	);
	const cancellation = construction.slice(
		construction.indexOf("onQuitCancelled:"),
		construction.indexOf("\t},", construction.indexOf("onQuitCancelled:")),
	);
	assert.ok(
		cancellation.includes("quitState.cancel();"),
		"the callback releases the quit state",
	);
	assert.ok(
		cancellation.includes("relaunchPending.clear();"),
		"and clears a refused reopen's record beside the release (#755): a cancelled quit must not leak a spawn into some later, unrelated exit",
	);
	const installer = readFileSync(
		join("src", "main", "backend", "backend-installer.ts"),
		"utf8",
	);
	assert.equal(
		installer.split("this.onQuitCancelled?.();").length - 1,
		1,
		"the installer calls the release exactly once",
	);
	const decline = installer.slice(
		installer.indexOf("if (response !== 1) {"),
		installer.indexOf("this.attemptCancelled = inFlight;"),
	);
	assert.ok(
		decline.includes("this.onQuitCancelled?.();"),
		"and it is the DECLINED branch: a quit that proceeds must keep the state set, not clear it",
	);

	const secondInstanceAt = index.indexOf('"second-instance",');
	assert.ok(secondInstanceAt > 0, "the second-instance handler is still there");
	const secondInstance = index.slice(
		secondInstanceAt,
		index.indexOf("void commandLine;", secondInstanceAt),
	);
	assert.equal(
		secondInstance.split("quitting: quitState.isQuitting(),").length - 1,
		1,
		"the second-instance target carries the state, read per request",
	);

	const activateAt = index.indexOf('app.on("activate"');
	assert.ok(activateAt > 0, "the activate handler is still there");
	const activate = index.slice(
		activateAt,
		index.indexOf("\n\t\t});", activateAt),
	);
	assert.match(
		activate,
		/if \(quitState\.isQuitting\(\)\) \{/,
		"the Dock click must consult the quit state before it creates a window",
	);
	assert.match(
		activate,
		/trigger: "activate",/,
		"and the window it does create now presents under its own name",
	);
});

/**
 * The quit's hard deadline, DRIVEN on the shipped object (2026-10-11).
 *
 * The object lives in `src/main/quit-exit-deadline.ts`; what a post-mortem needs
 * from it is that it fires ONCE, with the phase the quit actually reached, and
 * that its one release cancels it instead of letting a stale timer kill a
 * healthy process. Real timers, driven with short bounds — the same shape the
 * session-cookie hold's budget override uses.
 */
test("the quit deadline fires once, with its phase, and one release cancels it", async () => {
	const fires = [];
	const deadline = createQuitExitDeadline({
		timeoutMs: 20,
		onFire: (firedInStage) => fires.push(firedInStage),
	});
	deadline.arm("before the session-cookie hold");
	deadline.phase("awaiting the window close");
	// A re-entrant before-quit (the hold's re-quit, the window-close path) must
	// not restart the clock or lose the stage...
	deadline.arm("before the session-cookie hold");
	await new Promise((resolve) => setTimeout(resolve, 250));
	assert.deepEqual(fires, ["awaiting the window close"]);
	// ...and the deadline is spent after firing: no second fire without a new arm
	// (which only a new quit can reach in the app).
	deadline.phase("will-quit");
	await new Promise((resolve) => setTimeout(resolve, 150));
	assert.deepEqual(fires, ["awaiting the window close"]);

	// The ONE release: a cancelled quit's deadline is cancelled with it...
	const later = [];
	const second = createQuitExitDeadline({
		timeoutMs: 20,
		onFire: (stage) => later.push(stage),
	});
	second.arm("will-quit");
	second.release();
	await new Promise((resolve) => setTimeout(resolve, 250));
	assert.deepEqual(later, [], "a released deadline must not fire");
	// ...and the NEXT quit gets a fresh one (release is not a poisoned state).
	second.arm("before the session-cookie hold");
	await new Promise((resolve) => setTimeout(resolve, 250));
	assert.deepEqual(later, ["before the session-cookie hold"]);
});

/**
 * The deadline's WIRING in `index.ts`, pinned at the source — armed before the
 * hold can wait, moved by the quit's own stages, released only by the quit's
 * one cancellation, and never cleared by the ordinary teardown it exists to
 * bound (2026-10-11).
 *
 * `index.ts` cannot be booted here, so the wiring is pinned the same way this
 * file pins the quit-state sites above: asserted against the BODY each site
 * must live in, so the wiring cannot drift into another handler and stay green.
 * The NUMERIC half — that the duration is its exported terms and not a restated
 * number — is tied in `scripts/update-shipit.test.mjs` beside the Electron-stub
 * bundling that can read the backend terms as shipped values.
 */
test("the quit deadline is armed before the hold, moved by the quit's stages, and released only by the cancellation", () => {
	const index = readFileSync(join("src", "main", "index.ts"), "utf8");

	// The deadline is constructed from the derived sum, not a literal.
	assert.match(
		index,
		/const QUIT_EXIT_DEADLINE_MS = quitExitDeadlineMs\(\{\n\tquitCleanupFailsafeMs: QUIT_CLEANUP_FAILSAFE_MS,\n\}\);/,
		"the deadline's duration must be derived from QUIT_CLEANUP_FAILSAFE_MS",
	);

	// Armed ONCE, inside before-quit's own body, before the hold can wait.
	const beforeQuitAt = index.indexOf('app.on("before-quit"');
	assert.ok(beforeQuitAt > 0, "the before-quit handler is still there");
	const beforeQuit = index.slice(
		beforeQuitAt,
		index.indexOf("\n// The exit event is synchronous", beforeQuitAt),
	);
	assert.equal(
		index.split("quitExitDeadline.arm(").length - 1,
		1,
		"exactly one site arms the deadline in the file",
	);
	assert.equal(
		beforeQuit.split("quitExitDeadline.arm(").length - 1,
		1,
		"and it is inside before-quit's own body",
	);
	assert.ok(
		beforeQuit.indexOf("quitExitDeadline.arm(") <
			beforeQuit.indexOf("holdQuitForSessionCookieSnapshot(event)"),
		"the deadline must be armed before the session-cookie hold can wait",
	);

	// The phase marker is moved by the quit's own stages, so the fired line can
	// name the stage the quit stopped in.
	assert.ok(
		index.includes('quitExitDeadline.phase("after the session-cookie hold")'),
		"the hold's release is a stage",
	);
	assert.ok(
		index.includes('quitExitDeadline.phase("awaiting the window close")'),
		"the synchronous tail is a stage",
	);
	const willQuitAt = index.indexOf('app.on("will-quit"');
	assert.ok(willQuitAt > 0, "the will-quit handler is still there");
	const willQuit = index.slice(
		willQuitAt,
		index.indexOf('app.on("before-quit"', willQuitAt),
	);
	assert.ok(
		willQuit.includes('quitExitDeadline.phase("will-quit")'),
		"will-quit's entry is the last stage the marker can name",
	);
	/*
	 * AND WILL-QUIT MUST NOT RELEASE IT. A continuation that reassures the
	 * deadline is the 2026-10-11 shape read backwards — the completion it
	 * reports is the one that never arrived — so the release lives only beside
	 * the quit's true cancellation, the setup dialog's declined answer.
	 */
	assert.equal(
		willQuit.includes("quitExitDeadline.release"),
		false,
		"the ordinary teardown must never clear the deadline",
	);
	assert.equal(
		index.split("quitExitDeadline.release();").length - 1,
		1,
		"exactly one site releases the deadline in the file",
	);
	const cancellation = index.slice(
		index.indexOf("onQuitCancelled:"),
		index.indexOf("\t},", index.indexOf("onQuitCancelled:")),
	);
	assert.ok(
		cancellation.includes("quitExitDeadline.release();"),
		"the one release is the cancelled quit's — beside quitState.cancel()",
	);

	// The fire body: names the phase in the log, completes the exit obligations,
	// and leaves with FAILURE rather than sitting alive with no window.
	const onFireAt = index.indexOf("onFire: (firedInStage) => {");
	assert.ok(onFireAt > 0, "the deadline's fire body is still there");
	const onFire = index.slice(onFireAt, index.indexOf("\n\t},", onFireAt));
	assert.match(onFire, /logger\.error\(/, "the fire is logged as an error");
	assert.ok(onFire.includes("firedInStage"), "and the line names the phase");
	assert.ok(
		onFire.includes("scheduleReopenAtQuitTerminal();"),
		"the fire completes a recorded reopen through the one terminal",
	);
	assert.ok(onFire.includes("app.exit(1);"), "and exits with failure");

	// The duration's arithmetic is a module contract, not an inline number: a
	// spot check with values that cannot coincide with the shipped ones.
	assert.equal(
		quitExitDeadlineMs({ quitCleanupFailsafeMs: 1000 }),
		1000 + QUIT_EXIT_DEADLINE_MARGIN_MS + SESSION_COOKIE_QUIT_BUDGET_MS,
	);
});

test("a refused reopen is recorded — and ONE successor at the quit terminal completes it (#755)", () => {
	/*
	 * THE #755 SHAPE, DRIVEN ON THE SHIPPED OBJECT. A reopen refused during
	 * teardown is recorded (newest wins); the quit's terminal — reached only
	 * where the quit can no longer be cancelled — spends the record as exactly
	 * ONE `app.relaunch` call, so the successor starts after this process exits
	 * under the recorded plan. The exactly-once half is load-bearing rather than
	 * tidiness: `app.relaunch` starts one instance per CALL (the #755 spike
	 * measured two calls spawning two successors).
	 */
	const pending = createRelaunchPending();
	const calls = [];
	const schedule = () =>
		pending.scheduleOnExit({ relaunch: (args) => calls.push(args) });

	// An empty terminal call must NOT latch: the common sequence is will-quit's
	// sync part running BEFORE the refusal lands, and the continuation after it
	// completing the refusal that arrived mid-teardown.
	schedule();
	assert.deepEqual(calls, [], "no record yet — nothing to complete");
	assert.equal(
		pending.hasPending(),
		false,
		"and nothing is pending before any refusal",
	);

	assert.equal(
		pending.record({
			kind: "second-instance",
			show: "inactive",
			argv: ["electron", "/app", "--user-data-dir=/scratch"],
		}),
		true,
		"an `inactive` request is recordable",
	);
	assert.equal(
		pending.hasPending(),
		true,
		"a recorded refusal is pending until a terminal spends it (review F3's gate)",
	);
	schedule();
	assert.deepEqual(
		calls,
		[["/app", "--user-data-dir=/scratch", "--window-mode=inactive"]],
		"the successor replays the command line minus argv[0] and pins the recorded plan",
	);

	// Four terminal sites, one call: every later schedule call in the same quit
	// is a no-op.
	schedule();
	schedule();
	assert.equal(
		calls.length,
		1,
		"one reopen means one instance however many terminals run",
	);

	// The command line wins when it already names a mode — no pin is appended,
	// including the space spelling the app's own parser reads.
	const named = createRelaunchPending();
	const namedCalls = [];
	named.record({
		kind: "second-instance",
		show: "focus",
		argv: ["electron", "/app", "--window-mode", "headless"],
	});
	named.scheduleOnExit({ relaunch: (args) => namedCalls.push(args) });
	assert.deepEqual(
		namedCalls,
		[["/app", "--window-mode", "headless"]],
		"an argv that names a mode is replayed verbatim",
	);

	// The pin's mapping is the SAME one the raise line prints: focus -> normal.
	const pinned = createRelaunchPending();
	const pinnedCalls = [];
	pinned.record({
		kind: "second-instance",
		show: "focus",
		argv: ["electron", "/three"],
	});
	pinned.scheduleOnExit({ relaunch: (args) => pinnedCalls.push(args) });
	assert.deepEqual(
		pinnedCalls,
		[["/three", "--window-mode=normal"]],
		"`focus` pins `normal`",
	);

	// A Dock click names nothing to replay, and what "a plain launch" then means
	// is the SHAPE's question (review F1): packaged — the default facts, which is
	// what any non-Electron test process reads as — completes with `[]`, because
	// macOS starts the bundle exactly as the user's own launch did.
	const plain = createRelaunchPending();
	const plainCalls = [];
	plain.record({ kind: "activate", show: "focus", argv: null });
	plain.scheduleOnExit({ relaunch: (args) => plainCalls.push(args) });
	assert.deepEqual(
		plainCalls,
		[[]],
		"a packaged activate completes as a plain reopen",
	);

	// …but a DEV-SHAPED process (`process.defaultApp`) must replay its own
	// command line: `[]` builds `[execPath]` alone, which is bare Electron with
	// NO app path — the default-app window on the machine-default profile. The
	// app path AND the launch's enclosure travel, under the same pin rule as the
	// second-instance replay.
	const devPlain = createRelaunchPending({
		facts: () => ({
			defaultApp: true,
			argv: [
				"/Electron",
				"--user-data-dir=/scratch",
				"--window-mode=headless",
				"--inspect=9229",
				"/app",
			],
		}),
	});
	const devPlainCalls = [];
	devPlain.record({ kind: "activate", show: "focus", argv: null });
	devPlain.scheduleOnExit({ relaunch: (args) => devPlainCalls.push(args) });
	assert.deepEqual(
		devPlainCalls,
		[
			[
				"--user-data-dir=/scratch",
				"--window-mode=headless",
				"--inspect=9229",
				"/app",
			],
		],
		"a dev-shaped activate replays its own command line so the app path and the enclosure travel",
	);

	// The pin rule reaches this replay too: a dev command line that names no mode
	// gets the recorded plan's token (focus -> normal), so the successor's policy
	// comes from the record rather than from a re-resolution.
	const devPinned = createRelaunchPending({
		facts: () => ({ defaultApp: true, argv: ["/Electron", "/app"] }),
	});
	const devPinnedCalls = [];
	devPinned.record({ kind: "activate", show: "focus", argv: null });
	devPinned.scheduleOnExit({ relaunch: (args) => devPinnedCalls.push(args) });
	assert.deepEqual(
		devPinnedCalls,
		[["/app", "--window-mode=normal"]],
		"a mode-less dev command line is pinned to the recorded plan",
	);

	// `never` is never recorded — a successor for it would be an invisible
	// instance nobody asked to keep — so its refusal stays a refusal-with-a-line.
	const headless = createRelaunchPending();
	const headlessCalls = [];
	assert.equal(
		headless.record({ kind: "second-instance", show: "never", argv: ["/app"] }),
		false,
		"a `never` request is refused the record too",
	);
	headless.scheduleOnExit({ relaunch: (args) => headlessCalls.push(args) });
	assert.deepEqual(headlessCalls, [], "and no successor exists to spawn");

	// Newest wins: the later refusal is the more recent statement of the request.
	const newest = createRelaunchPending();
	const newestCalls = [];
	newest.record({
		kind: "second-instance",
		show: "focus",
		argv: ["electron", "/one"],
	});
	newest.record({
		kind: "second-instance",
		show: "inactive",
		argv: ["electron", "/two", "--window-mode=inactive"],
	});
	newest.scheduleOnExit({ relaunch: (args) => newestCalls.push(args) });
	assert.deepEqual(
		newestCalls,
		[["/two", "--window-mode=inactive"]],
		"the later refusal is the request that stands",
	);

	// A cancelled quit clears it: nothing may spawn into a later, unrelated exit.
	const cancelled = createRelaunchPending();
	const cancelledCalls = [];
	cancelled.record({ kind: "activate", show: "focus", argv: null });
	cancelled.clear();
	cancelled.scheduleOnExit({ relaunch: (args) => cancelledCalls.push(args) });
	assert.deepEqual(
		cancelledCalls,
		[],
		"a cancelled quit leaves nothing behind",
	);
});

test("the refusal's completion token is the recorder's own answer (#755)", () => {
	/*
	 * The record and the line move together: `reopen=deferred` appears exactly
	 * when the recorder took the record, so a refusal a successor will complete
	 * and the line saying so cannot drift — and a request the recorder declines
	 * (a `never` shape) claims no completion it will not get. Without a recorder
	 * (every pre-#755 caller, most tests) the line is unchanged.
	 */
	const state = createQuitState();
	state.begin();

	const completed = { requests: [], lines: [] };
	applySecondLaunch(
		readSecondLaunchRequest({ commandLine: ["electron", "."] }),
		{
			window: null,
			openConversation: null,
			queue: () => {},
			quitting: state.isQuitting(),
			onRefusedWhileQuitting: (request) => {
				completed.requests.push(request);
				return true;
			},
			report: (line) => completed.lines.push(line),
		},
	);
	assert.equal(
		completed.requests.length,
		1,
		"the recorder is invoked beside the refusal, with the request",
	);
	assert.deepEqual(completed.lines, [
		"trigger=second-instance mode=normal requested=focus applied=skipped+quitting reopen=deferred",
	]);

	const declined = { lines: [] };
	applySecondLaunch(
		readSecondLaunchRequest({ commandLine: ["electron", "."] }),
		{
			window: null,
			openConversation: null,
			queue: () => {},
			quitting: state.isQuitting(),
			onRefusedWhileQuitting: () => false,
			report: (line) => declined.lines.push(line),
		},
	);
	assert.deepEqual(declined.lines, [
		"trigger=second-instance mode=normal requested=focus applied=skipped+quitting",
	]);

	// The create-gate refusals are NOT completed and claim nothing: driven on the
	// shipped reporter, the same call the gate sites make.
	const gate = [];
	reportSkippedWhileQuitting(
		{ trigger: "banner-click", report: (line) => gate.push(line) },
		"focus",
	);
	assert.deepEqual(gate, [
		"trigger=banner-click mode=normal requested=focus applied=skipped+quitting",
	]);
});

test("#755's wiring: one relaunch call at the terminal, a record per request kind, one clear", () => {
	/*
	 * `index.ts` cannot be booted here, so the wiring is pinned at the source,
	 * the same discipline as the quit-state setter/release pins above. The
	 * load-bearing facts:
	 *
	 *  - `app.relaunch` is called from EXACTLY ONE place, the terminal helper,
	 *    and never at a refusal site. That is the stale-spawn guard: a spawn
	 *    arranged when the refusal was TAKEN would leak into some later,
	 *    unrelated exit of a quit that got cancelled — scheduling at the
	 *    terminal is what makes that impossible.
	 *  - the two refusals that mean "the user asked for the app" record — and
	 *    the second-instance one records THIS request's own command line, so the
	 *    replay cannot drift from the refusal it belongs to;
	 *  - the record is cleared beside the ONE quit cancellation;
	 *  - all four quit terminals call the one idempotent helper, the first
	 *    before `will-quit`'s early return (a refusal from the close phase) and
	 *    the rest at the exits the continuation, the failsafe and the catch
	 *    reach (a refusal that landed mid-teardown — the common case).
	 */
	const index = readFileSync(join("src", "main", "index.ts"), "utf8");
	const code = blankComments(index);

	assert.equal(
		code.split("app.relaunch(").length - 1,
		1,
		"exactly one app.relaunch call in the file",
	);
	const scheduleAt = code.indexOf("const scheduleReopenAtQuitTerminal");
	assert.ok(scheduleAt > 0, "the terminal helper is still there");
	const helper = code.slice(
		scheduleAt,
		code.indexOf('app.on("will-quit"', scheduleAt),
	);
	assert.ok(
		helper.includes("app.relaunch({") &&
			helper.includes("relaunchPending.scheduleOnExit("),
		"and the one call is inside it, reached only through the idempotent schedule",
	);
	assert.ok(
		helper.includes("inFlightInstallOwnsRelaunch()"),
		"the install guard stands the successor down when the update lane owns this quit's return",
	);

	const secondInstanceAt = code.indexOf('"second-instance",');
	assert.ok(secondInstanceAt > 0, "the second-instance handler is still there");
	const secondInstance = code.slice(
		secondInstanceAt,
		code.indexOf("void commandLine;", secondInstanceAt),
	);
	assert.equal(
		secondInstance.split("onRefusedWhileQuitting:").length - 1,
		1,
		"the second-instance target carries the recorder",
	);
	assert.ok(
		secondInstance.includes('kind: "second-instance"') &&
			secondInstance.includes("argv: commandLine,"),
		"and it records THIS request's own command line",
	);
	assert.ok(
		!secondInstance.includes("app.relaunch"),
		"nothing spawns at refusal time (the negative pin)",
	);

	const activateAt = code.indexOf('app.on("activate"');
	assert.ok(activateAt > 0, "the activate handler is still there");
	const activate = code.slice(
		activateAt,
		code.indexOf("\n\t\t});", activateAt),
	);
	assert.ok(
		activate.includes("relaunchPending.record({") &&
			activate.includes('kind: "activate"') &&
			activate.includes("deferredReopen"),
		"the Dock-click refusal records, and its line reports the recorder's answer",
	);
	assert.ok(
		!activate.includes("app.relaunch"),
		"nothing spawns at the Dock-click refusal either (the negative pin)",
	);

	const constructionAt = code.indexOf("new BackendInstaller(");
	const construction = code.slice(
		constructionAt,
		code.indexOf("});", constructionAt),
	);
	assert.ok(
		construction.includes("relaunchPending.clear();"),
		"the one cancelled quit clears the record beside its own cancellation",
	);

	assert.equal(
		code.split("scheduleReopenAtQuitTerminal();").length - 1,
		8,
		"every quit terminal calls the one helper: the four will-quit sites, the headless exit deadline, the crash exit, and - since 2026-10-11 - the quit's own hard deadline fire and the quit-gated SIGTERM exit",
	);
	const willQuitAt = code.indexOf('app.on("will-quit"');
	const willQuit = code.slice(
		willQuitAt,
		code.indexOf('app.on("before-quit"', willQuitAt),
	);
	assert.equal(
		willQuit.split("scheduleReopenAtQuitTerminal();").length - 1,
		4,
		"four of the six are inside the will-quit pass (the other two are the exits outside it)",
	);
	assert.ok(
		willQuit.indexOf("scheduleReopenAtQuitTerminal();") <
			willQuit.indexOf("isOwnedCleanupComplete()"),
		"the first runs before the early return, so a refusal from the close phase is caught",
	);
	const thenBody = willQuit.slice(
		willQuit.indexOf(".then(() => {"),
		willQuit.indexOf(".catch((error) => {"),
	);
	assert.ok(
		thenBody.includes("scheduleReopenAtQuitTerminal();") &&
			thenBody.includes("app.exit(0)"),
		"the continuation schedules before the clean exit",
	);
	const catchBody = willQuit.slice(willQuit.indexOf(".catch((error) => {"));
	assert.ok(
		catchBody.includes("scheduleReopenAtQuitTerminal();") &&
			catchBody.includes("app.exit(1)"),
		"the catch schedules before the failed exit",
	);
	const failsafeBody = willQuit.slice(
		willQuit.indexOf("const failsafe = setTimeout"),
		willQuit.indexOf("failsafe.unref()"),
	);
	assert.ok(
		failsafeBody.includes("scheduleReopenAtQuitTerminal();") &&
			failsafeBody.includes("app.exit(1)"),
		"and the failsafe schedules before its own failed exit",
	);

	/**
	 * REVIEW F2/F3, extended 2026-10-11. The four exits OUTSIDE the will-quit pass
	 * that can still strand a record call the same idempotent helper before they
	 * go — the headless exit deadline (whose forced exit used to drop a record the
	 * refusal line had already called deferred), the `uncaughtException` crash
	 * exit, and the two the updater-stall change added: the quit's hard deadline
	 * firing (a quit that never reaches `will-quit`) and the quit-gated SIGTERM
	 * exit (the installer's escalator asking a wedged app to go) — and the install
	 * guard's stand-down reports only a RECORDED reopen, once.
	 */
	const deadlineAt = code.indexOf("function armHeadlessExitDeadline");
	assert.ok(deadlineAt > 0, "the headless exit deadline is still there");
	const deadlineEndAt = code.indexOf(
		"}, LAUNCHER_EXIT_DEADLINE_MS);",
		deadlineAt,
	);
	assert.ok(deadlineEndAt > deadlineAt, "the hard timer body is still there");
	const deadline = code.slice(deadlineAt, deadlineEndAt);
	const deadlineCallAt = deadline.indexOf("scheduleReopenAtQuitTerminal();");
	const deadlineExitAt = deadline.indexOf("app.exit(");
	assert.ok(
		deadlineCallAt > 0 && deadlineExitAt > deadlineCallAt,
		"the headless exit deadline completes a recorded reopen before its forced exit (review F2)",
	);
	const crashAt = code.indexOf('process.on("uncaughtException"');
	assert.ok(crashAt > 0, "the crash handler is still there");
	const crashCallAt = code.indexOf("scheduleReopenAtQuitTerminal();", crashAt);
	const crashExitAt = code.indexOf("process.exit(1)", crashAt);
	assert.ok(
		crashCallAt > crashAt && crashExitAt > crashAt && crashCallAt < crashExitAt,
		"and the crash exit does too, before process.exit(1) (review F2)",
	);
	assert.ok(
		helper.includes("relaunchPending.hasPending()") &&
			helper.includes("relaunchStandDownLogged"),
		"the install stand-down reports only a RECORDED reopen, and once (review F3)",
	);

	assert.ok(
		code.indexOf(
			"scheduleReopenAtQuitTerminal();",
			code.indexOf("onFire: (firedInStage) => {"),
		) <
			code.indexOf("app.exit(1);", code.indexOf("onFire: (firedInStage) => {")),
		"the quit's hard deadline schedules the reopen before its failed exit",
	);
	assert.ok(
		code.indexOf(
			"scheduleReopenAtQuitTerminal();",
			code.indexOf("const onSigtermDuringQuit"),
		) < code.indexOf("app.exit(0);", code.indexOf("const onSigtermDuringQuit")),
		"and the quit-gated SIGTERM exit does too, before its clean exit",
	);
	const raiseSource = readFileSync(
		join("src", "main", "window-raise.ts"),
		"utf8",
	);
	const refusalAt = raiseSource.indexOf("if (target.quitting) {");
	assert.ok(refusalAt > 0, "the second-instance refusal is still there");
	const refusal = raiseSource.slice(
		refusalAt,
		raiseSource.indexOf("return;", refusalAt),
	);
	assert.ok(
		refusal.indexOf("onRefusedWhileQuitting") <
			refusal.indexOf("reportSkippedWhileQuitting("),
		"the recorder is asked first; the line's token is its answer",
	);
});

test("a request that would create a window during the quit is refused whole, under its own trigger", () => {
	/*
	 * ROUND-1 FINDINGS F-2/F-3. The refusal used to sit only at the two answer
	 * sites, and the window-CREATE path itself was ungated: a delivered
	 * completion banner's click, the consent toast's reopen, and the viewer's
	 * recreate verbs all reached `setupMainWindowWithUpdateService` during
	 * teardown and opened a window the shutdown took down — the #636 symptom
	 * from a click instead of a launch. The gate now sits where a request would
	 * create the window: in `setupMainWindowWithUpdateService` (the one function
	 * every creation goes through, so the direct callers are covered) and ahead
	 * of the PARK decision in `openSessionInWindow` (a park promises a next
	 * window this process will never make). `index.ts` cannot be booted here, so
	 * the wiring is scanned — ORDERED over the function bodies, so comments or
	 * unrelated edits nearby do not fail it while an inverted order does — and
	 * the refusal LINE's shapes are driven on the shipped reporter.
	 */
	const index = readFileSync(join("src", "main", "index.ts"), "utf8");
	const normalized = (text) => text.replace(/\s+/g, " ");
	const terminal =
		/^if \(quitState\.isQuitting\(\)\) \{ reportSkippedWhileQuitting\(request, request\.show\); return; \}/;

	const setupAt = index.indexOf("function setupMainWindowWithUpdateService(");
	assert.ok(setupAt > 0, "the one creation function is still there");
	const setup = index.slice(
		setupAt,
		index.indexOf("function openSessionInWindow(", setupAt),
	);
	const setupGate = setup.indexOf("if (quitState.isQuitting()) {");
	const setupCreate = setup.indexOf("mainWindow = createWindow(");
	const setupClaim = setup.indexOf("claimParkedFor(");
	assert.ok(setupGate > 0, "the creation function consults the quit state");
	assert.ok(
		setupCreate > setupGate && setupClaim > setupGate,
		"before it creates a window or claims a parked conversation",
	);
	assert.match(
		normalized(setup.slice(setupGate, setupCreate)),
		terminal,
		"the refusal is whole — reported under the caller's own trigger, then terminal",
	);

	const openAt = index.indexOf("function openSessionInWindow(");
	assert.ok(
		openAt > 0,
		"the one function that opens a conversation is still there",
	);
	const createAt = index.indexOf("if (!canCreateWindowFor(", openAt);
	assert.ok(createAt > openAt, "its create branch is still there");
	const openBody = index.slice(openAt, createAt);
	const sendAt = openBody.indexOf(
		'webContents.send("desktop-open-conversation"',
	);
	const openGate = openBody.indexOf("if (quitState.isQuitting()) {");
	assert.ok(
		sendAt > 0 && openGate > sendAt,
		"the gate is in the no-window branch, after the existing-window branch's delivery",
	);
	assert.match(
		normalized(openBody.slice(openGate, createAt)),
		terminal,
		"and it is TERMINAL and ahead of the park: a park would promise a next window this process will never make",
	);

	assert.ok(
		normalized(index).includes(
			'setupMainWindowWithUpdateService(null, false, { show: windowLaunch.show, trigger: "viewer-focus", });',
		),
		"the viewer's focusWindow recreate names its own trigger, so its window presents — and is refused — as viewer-focus (F-3)",
	);

	// The LINE each source gets, on the shipped reporter: the create path passes
	// the request it was handed, so whoever asked is who the line names.
	const banner = [];
	reportSkippedWhileQuitting(
		{ trigger: "banner-click", report: (line) => banner.push(line) },
		OPERATOR_SHOW,
	);
	assert.deepEqual(banner, [
		"trigger=banner-click mode=normal requested=focus applied=skipped+quitting",
	]);
	const viewer = [];
	reportSkippedWhileQuitting(
		{ trigger: "viewer-focus", report: (line) => viewer.push(line) },
		"inactive",
	);
	assert.deepEqual(viewer, [
		"trigger=viewer-focus mode=inactive requested=inactive applied=skipped+quitting",
	]);
});

test("no file but window-raise.ts raises or focuses a window", () => {
	/*
	 * The source-level guard, because the defect this change removes was one
	 * unconditional `mainWindow.show()` and the guard has to be wider than the
	 * file that had it. It scans every module under `src/main/` RECURSIVELY
	 * (`src/main/backend/` is where most of them live: a non-recursive readdir
	 * left seven files unscanned, and a raise added to one of them passed this
	 * test), and it
	 * includes `focus()`: on macOS `show()` activates the app for any non-panel
	 * window whatever `focusable` says (measured), so a stray `focus()` on a
	 * window that is already up is a lesser version of the same mistake. A
	 * mutation that deletes the mode gate from any of these call sites fails
	 * here rather than in production.
	 *
	 * `notification.show()` is Electron's own banner API on a `Notification`,
	 * not a window, so it is named here rather than skipped by a filename: the
	 * allow-list is one line, and anything else that raises a window has to go
	 * through `window-raise.ts`.
	 */
	/*
	 * `maximize` IS IN THE SAME FAMILY, and it is not an obvious member: it reads as a
	 * geometry call. Electron's own documentation settles it - `win.maximize()` "will
	 * also show (but not focus) the window if it isn't shown already" - so a
	 * `headless` run that reached for it would put a window on the operator's screen,
	 * which is the exact outcome this whole file exists to prevent. The chrome work
	 * needs to KNOW whether a window is maximized (`isMaximized()`, a read, allowed)
	 * and must never ask for it, so the pattern is widened here rather than left to a
	 * reviewer's memory. `restore()` is deliberately NOT in the pattern: it is a
	 * `window-raise.ts` call for a MINIMIZED window and it is not a way to show a
	 * hidden one.
	 */
	const RAISE_PATTERN = /\.(show|showInactive|focus|maximize)\(\)/;
	const ALLOWED = /notification\.show\(\)/;
	/*
	 * AND ONE DOCK-POLICY LINE IS NOT A WINDOW RAISE. `app.dock.show()` asserts
	 * the app's Dock participation, which `windowLaunch.hideDock` already decides —
	 * it raises no window, so the mode gate this scan protects does not apply to
	 * it. The allow is LINE-NARROW on purpose: it matches the STATEMENT alone, not
	 * the file or the pattern, so a line that both asserted the dock and raised a
	 * window would still fail here. The why-comment lives beside the call in
	 * `src/main/index.ts`, which keeps the exemption auditable.
	 */
	const DOCK_POLICY_LINE = /^\s*app\.dock\.show\(\);\s*$/;
	const offSite = [];
	const scanned = [];
	for (const file of readdirSync("src/main", { recursive: true }).filter(
		(name) => name.endsWith(".ts"),
	)) {
		scanned.push(file);
		if (file === "window-raise.ts") continue;
		readFileSync(join("src/main", file), "utf8")
			.split("\n")
			.forEach((line, index) => {
				if (
					!RAISE_PATTERN.test(line) ||
					ALLOWED.test(line) ||
					DOCK_POLICY_LINE.test(line)
				)
					return;
				offSite.push(`src/main/${file}:${index + 1}: ${line.trim()}`);
			});
	}
	assert.deepEqual(
		offSite,
		[],
		"these lines raise or focus a window outside window-raise.ts, where no mode gate can be checked",
	);
	// Pins the recursion itself: the guard is only as wide as its scan, and a
	// flat readdir silently narrows it to the handful of files at the top.
	assert.ok(
		scanned.some((file) => file.includes(sep)),
		`the scan reached subdirectories (scanned ${scanned.length} modules)`,
	);
});

test("the mini view's window module raises nothing on its own", () => {
	/*
	 * THE NAMED REGRESSION TARGET for the scan above, written as its own case
	 * rather than left to the recursive walk (quick-send design §D.5): the scan
	 * covers `src/main` by construction, and this file is the one the design's
	 * D7 hand-review asks about by name. Two assertions, because two different
	 * deletions would satisfy each alone: the module contains no raise-family
	 * call, AND it still presents — through `presentMiniView`, the one function
	 * in `window-raise.ts` whose gate refuses unless the launch resolved
	 * `focus`. A module that had simply lost its summon path would pass a
	 * scan-only check.
	 */
	const source = readFileSync("src/main/mini-view.ts", "utf8");
	const offSite = source
		.split("\n")
		.map((line, index) => ({ line, number: index + 1 }))
		.filter(({ line }) =>
			/\.(show|showInactive|focus|maximize)\(\)/.test(line),
		);
	assert.deepEqual(
		offSite,
		[],
		"mini-view.ts must reach presentation only through window-raise.ts, where the launch mode's gate lives",
	);
	assert.ok(
		blankComments(source).includes("presentMiniView("),
		"mini-view.ts presents through the `presentMiniView(...)` call; without the call the module has no way to show the window and the assertion above would be vacuous",
	);
});

test("a non-headless launch asserts the Dock tile, and a headless one hides it", () => {
	/*
	 * THE REGRESSION TARGET for the operator's 2026-09-30 report: a running app
	 * with no Dock tile while its window was on screen, `window mode normal` in
	 * its own log. A `normal` launch is not launcher-bound, so it MUST participate
	 * in the Dock, and the assertion is made where the mode is already known. Both
	 * branches are pinned because the risk is symmetric: dropping
	 * `app.dock.show()` restores the defect, and moving it into the headless branch
	 * would put a tile on a run nobody is watching. The source is flattened the way
	 * the wiring test above flattens it, so the assertion describes the branch
	 * shape rather than the formatting.
	 */
	const flat = readFileSync(join("src/main", "index.ts"), "utf8")
		.replace(/\/\*[\s\S]*?\*\//g, " ")
		.replace(/\/\/[^\n]*/g, " ")
		.replace(/\s+/g, " ");
	assert.match(
		flat,
		/app\.dock\.hide\(\)/,
		"the headless branch hides the dock",
	);
	assert.match(
		flat,
		/app\.dock\.show\(\)/,
		"a non-headless launch asserts the Dock tile",
	);
	const hideAt = flat.indexOf("if (windowLaunch.hideDock)");
	assert.ok(
		hideAt !== -1,
		"the hideDock conditional was not found in index.ts",
	);
	const hideBlock = flat.slice(
		flat.indexOf("{", hideAt) + 1,
		flat.indexOf("}", hideAt),
	);
	assert.match(
		hideBlock,
		/app\.dock\.hide\(\)/,
		"the headless branch must hide the dock",
	);
	assert.doesNotMatch(
		hideBlock,
		/app\.dock\.show\(\)/,
		"a headless run must not assert a Dock tile",
	);
	/*
	 * AND THE MID-LIFE RE-ASSERT KEEPS THE SAME GUARD. A detach that happens after
	 * launch is healed by `reassertDockParticipation` on the activate handler, and
	 * the one thing that must stay impossible is a headless run gaining a tile from
	 * it — so the helper is pinned to read the SAME `windowLaunch.hideDock` fact the
	 * startup branch does, and the activate handler is pinned to call it.
	 */
	const helperAt = flat.indexOf("function reassertDockParticipation");
	assert.ok(
		helperAt !== -1,
		"the mid-life dock re-assert helper was not found",
	);
	/*
	 * The slice is the helper's own body, found by brace matching, not a fixed
	 * character window: a 260-char slice ends wherever the preceding text happens
	 * to land, so any insertion above the guard failed this spuriously (review
	 * round 1, n2). Brace counting is exact for this shape and has no radius.
	 */
	const helperBody = (() => {
		let depth = 0;
		for (let i = helperAt; i < flat.length; i++) {
			if (flat[i] === "{") depth++;
			else if (flat[i] === "}" && --depth === 0)
				return flat.slice(helperAt, i + 1);
		}
		return flat.slice(helperAt);
	})();
	assert.match(
		helperBody,
		/if \(windowLaunch\.hideDock\) return;/,
		"the mid-life re-assert must keep the hideDock guard",
	);
	assert.match(
		flat,
		/app\.on\("activate", \(\) => \{ reassertDockParticipation\(\);/,
		"the activate handler must re-assert the dock policy",
	);
});

test("the popup windows' module raises nothing on its own", () => {
	/*
	 * THE NAMED REGRESSION TARGET for the scan above, for the driven pages' popup
	 * (docs/design/browser-oauth-popups.md 5.1.2): the module that builds and
	 * configures a popup must reach presentation only through
	 * `presentPopupWindow`, the one function in `window-raise.ts` whose gate keeps
	 * a `never` plan from showing anything — and hides a window that came up
	 * visible anyway. Two assertions, because two different deletions would
	 * satisfy each alone: the module contains no raise-family call, AND it still
	 * presents — through `presentPopupWindow`. A module that had simply lost its
	 * presentation path would pass a scan-only check.
	 */
	const source = readFileSync("src/main/browser/index.ts", "utf8");
	const offSite = source
		.split("\n")
		.map((line, index) => ({ line, number: index + 1 }))
		.filter(({ line }) =>
			/\.(show|showInactive|focus|maximize)\(\)/.test(line),
		);
	assert.deepEqual(
		offSite,
		[],
		"browser/index.ts must reach presentation only through window-raise.ts, where the launch mode's gate lives",
	);
	assert.ok(
		blankComments(source).includes("presentPopupWindow("),
		"browser/index.ts presents popups through the `presentPopupWindow(...)` call; without the call the module has no way to show one and the assertion above would be vacuous",
	);
});

test("hotkeys are registered only by a normal launch", () => {
	/*
	 * The one comparison the quick-send feature rests on (design §D.5/§C.4):
	 * "an agent run never answers the operator's global hotkey" is
	 * `hotkeysAllowed(windowLaunch.mode)`, and the negative arms are the point —
	 * `headless` renders a run nobody watches and `inactive` promises never to
	 * activate, while a global shortcut's handler activates the app by design.
	 */
	assert.equal(hotkeysAllowed("normal"), true);
	assert.equal(hotkeysAllowed("inactive"), false);
	assert.equal(hotkeysAllowed("headless"), false);
});

test("the mini view is created only for a normal launch or the headless dev-driver exerciser", () => {
	/*
	 * THE EXERCISER'S GATE AT THE CALL SITE (M-B1). The window may be created for
	 * a normal launch (the feature) or for the armed dev driver in a headless run
	 * (the rigs' exerciser, so a scene can drive a window the app OWNS — the
	 * desktop plane admits by frame, `desktop-ipc.ts`), and for nothing else.
	 *
	 * The REGISTRATION half is not this condition's and is asserted above: it
	 * stays `hotkeysAllowed`'s alone, so a rig run may hold a hidden window and
	 * still answer no keyboard. The helper's own arms are driven in
	 * `dev-driver-gate.test.mjs`; what this case pins is that `index.ts` uses
	 * it, alongside nothing else, and that exactly one registrar exists.
	 */
	const source = readFileSync("src/main/index.ts", "utf8");
	assert.match(
		source,
		/hotkeysAllowed\(windowLaunch\.mode\) \|\| miniViewExerciser/,
		"the mini view's creation condition must be `hotkeysAllowed(...) || miniViewExerciser`",
	);
	assert.match(
		source,
		/const miniViewExerciser = headlessExerciserAllowed\(\{\s*arming: devDriverArming,\s*windowMode: windowLaunch\.mode,\s*\}\)/,
		"the exerciser must be the dev-driver helper, so its headless-only truth has one definition",
	);
	assert.equal(
		source.split("createRegistrar(").length - 1,
		1,
		"one registrar, under the normal-only gate; a second would be a second opinion on the chord",
	);
});

test("no rig script asks the operating system for window focus", () => {
	/*
	 * The RIG-side half of the scan above, and the half that was missing while
	 * the operator's focus was still being taken with the mode policy holding.
	 *
	 * Measured on the operator's machine (2026-09-19): 46 app instances launched
	 * by rigs, 227 window samples, ZERO windows — the mode policy working exactly
	 * as documented — and one of those windowless, unfocusable instances was
	 * still the FRONTMOST APPLICATION for about eight seconds. "Never shown" and
	 * "cannot take the operator's focus" are different properties: the launch
	 * decides the first one, and the requests the rig makes afterwards decide the
	 * second. The `src/main` scan cannot see a request made from the renderer
	 * side, and that is precisely where a rig reaches the operating system.
	 *
	 * The calls named here are the ones that leave the page: `window.focus()`
	 * asks macOS to order the window and activate the app, and
	 * `Page.bringToFront` / `Target.activateTarget` are the CDP spellings of the
	 * same request. Element focus (`input.focus()`, `document.body.focus()`) is
	 * deliberately NOT matched — moving a caret inside the page is the supported
	 * way to arrange a focus assertion, and `Emulation.setFocusEmulationEnabled`
	 * is the supported way to make a page that is not on screen read as focused.
	 * Between them they cover what a rig needs, which is why this is a ban on the
	 * three calls that leave the page rather than on focus assertions.
	 *
	 * THE RECEIVER IS A FAMILY, NOT A NAME (review round 1 on #406, MINOR R1-1).
	 * `self` IS `window` in a renderer, and `top`, `parent`, `defaultView` and
	 * `frames[n]` are the same WindowProxy under their own spellings — measured
	 * on `d109863e2`: with `self.focus()`, `top.focus()`, `parent.focus()`,
	 * `document.defaultView.focus()` and `frames[0].focus()` appended to a rig,
	 * the literal-`window.` version of this pattern passed, so the ban closed at
	 * one spelling and reopened at the next.
	 *
	 * THE NEAR-SPELLINGS TOO (review round 2, MINOR R2-1), because a guard that
	 * misses them undercuts the class it exists to close: optional chaining
	 * (`window?.focus()` — the defensive style this codebase already writes for
	 * element focus) and bracket access (`window["focus"]()`) are the same call,
	 * and both passed the widened pattern before this round.
	 *
	 * WHAT A RED SCAN MIGHT BE INSTEAD (review round 2, NIT R2-2): the receiver
	 * alternation matches by NAME, so it also matches a Node-side local that
	 * happens to be called `self`, `top`, `parent` or `frames[n]` —
	 * `const parent = node.parentElement; parent.focus()` fails closed, and no
	 * such use exists under the scanned trees today (the reviewer's grep, re-run
	 * here). A red line from this test may therefore be a name collision rather
	 * than an activation, which is worth knowing before one is diagnosed.
	 *
	 * AND WHAT IT STILL CANNOT BOUND: a name it never sees — an ALIAS
	 * (`const w = window; w.focus()`) or a COMPUTED key
	 * (`window["fo" + "cus"]()`). Both are review's business rather than this
	 * test's; the alternation's job is to leave no cheap spelling of the call open.
	 *
	 * WHAT THIS TEST DOES NOT CLAIM: that a rig caused the activation measured
	 * above. The mechanism was never identified, and the instance that took the
	 * front ran a driver whose only focus calls were element-level. The rule
	 * stands on its own terms — a rig has no business asking the operating system
	 * for the keyboard, whatever mode the run declared — so the scan exists to
	 * keep that request out of the tree, not to explain that afternoon.
	 */
	const LEAVES_THE_PAGE =
		/window\??\.focus\(\)|\b(window|self|top|parent|defaultView|frames\s*\[\s*\d+\s*\])\s*(?:\??\.\s*focus\s*\(|\[\s*["']focus["']\s*\]\s*\()|Page\.bringToFront|Target\.activateTarget/;
	/*
	 * COMMENTS ARE BLANKED, NOT FILTERED BY PREFIX (review round 1, F2). The first
	 * version skipped any line whose leading characters looked like a comment, and
	 * that also skipped a real call that followed one: a line whose leading
	 * characters were a block-comment opener and closer and then the CDP call, a
	 * line led by a comment terminator, and a line led by a bare asterisk all left
	 * this suite green while carrying the call. `blankComments` is this repository's own helper (scripts/chrome-keychain.mjs,
	 * the one the keychain rigs use): it preserves line structure, so a finding
	 * still reports the line it came from, and it copies template CONTENT through
	 * rather than blanking it, so a call inside a template literal — the shape
	 * these rigs actually use — is still seen.
	 */
	const SCANNED_TREES = [
		{
			/*
			 * Every executable a driver in this tree is written in today: `.mjs` and
			 * `.js` for the proofs, `.cjs` for the Electron scenario driver, `.ts` for
			 * the vite plugins, `.tsx` for the evidence components that speak CDP,
			 * `.html` for the viewports whose inline scripts click and focus. The
			 * `.mjs`-only filter let four real driver shapes through (round 1, F3).
			 */
			root: "scripts",
			extensions: /\.(mjs|js|cjs|ts|tsx|html)$/,
			include: () => true,
		},
		{
			/*
			 * The CDP harnesses that live beside the evidence they produced. They are
			 * the other half of "a rig" in this repository, and leaving them out is
			 * how the ban would hold for the proofs and not for the harnesses (F3).
			 */
			root: "docs/evidence",
			extensions: /\.(mjs|js|cjs)$/,
			include: (name) => name.split(sep).includes("harness"),
		},
		{ root: "bin", extensions: /\.(mjs|js|cjs)$/, include: () => true },
	];
	/*
	 * This file is skipped, the same way the scan above skips `window-raise.ts`:
	 * its subject matter is these three call sites, so it necessarily contains
	 * them, and a scan that flagged its own pattern list would only teach the
	 * next author to obfuscate the pattern.
	 */
	const SELF = "window-mode.test.mjs";
	/*
	 * HTML IS NOT JAVASCRIPT, and blanking it as if it were is wrong in both
	 * directions (review round 2, R2-1): an HTML comment that merely MENTIONS the
	 * call became a finding, and a real call sharing a line with an unquoted `//`
	 * — a URL in markup — was blanked away. HTML comments are stripped here with
	 * line structure preserved, and the rest is read verbatim, so both the markup
	 * and the inline script are seen without either artefact.
	 */
	const blankHtmlComments = (source) =>
		source.replace(/<!--[\s\S]*?-->/g, (hit) => hit.replace(/[^\n]/g, " "));
	const offSite = [];
	const scanned = [];
	/*
	 * The name RELATIVE to its tree is what the recursion pin reads, and the count
	 * is kept PER TREE so a walked root that silently vanished fails instead of
	 * passing on the strength of the others (review round 2, R1-F4: the first
	 * version pinned the `scanned` entries, which are `${root}/${file}` and
	 * therefore contain a separator whether or not the walk descended, so a flat
	 * readdir passed both pins).
	 */
	const relativeNames = [];
	const perTree = new Map();
	for (const tree of SCANNED_TREES) {
		let reached = 0;
		if (existsSync(tree.root)) {
			for (const file of readdirSync(tree.root, { recursive: true }).filter(
				(name) => tree.extensions.test(name) && tree.include(name),
			)) {
				reached += 1;
				scanned.push(`${tree.root}/${file}`);
				relativeNames.push(file);
				if (file.endsWith(SELF)) continue;
				const source = readFileSync(join(tree.root, file), "utf8");
				(file.endsWith(".html")
					? blankHtmlComments(source)
					: blankComments(source)
				)
					.split("\n")
					.forEach((line, index) => {
						if (!LEAVES_THE_PAGE.test(line)) return;
						offSite.push(`${tree.root}/${file}:${index + 1}: ${line.trim()}`);
					});
			}
		}
		perTree.set(tree.root, reached);
	}
	assert.deepEqual(
		offSite,
		[],
		"these lines ask the operating system to bring a window forward, which takes the operator's focus whatever window mode the run declared",
	);
	/*
	 * And the pattern FIRES on every spelling it names. A widened alternation that
	 * quietly stopped matching would leave the ban green while covering nothing —
	 * the one failure a green scan cannot show by itself — so each spelling is
	 * asserted against the pattern directly rather than left to a rig in this
	 * tree happening to contain one.
	 */
	const SPELLINGS = [
		"window.focus()",
		"window?.focus()",
		'window["focus"]()',
		"self.focus()",
		"self?.focus()",
		"self['focus']()",
		"top.focus()",
		"parent.focus()",
		"document.defaultView.focus()",
		"document.defaultView?.focus()",
		"frames[0].focus()",
		"Page.bringToFront",
		"Target.activateTarget",
	];
	assert.deepEqual(
		SPELLINGS.filter((spelling) => !LEAVES_THE_PAGE.test(spelling)),
		[],
		"the pattern must fire on every spelling of the request this ban names",
	);
	// Pins the width of the scan the way its `src/main` sibling does, and pins the
	// three ways it can silently narrow: too few files at all, a walk that stopped
	// descending, and a tree that stopped contributing anything.
	assert.ok(
		scanned.length > 20,
		`the scan reached the rig trees (scanned ${scanned.length} files)`,
	);
	assert.ok(
		relativeNames.some((name) => name.includes(sep)),
		`the walk descended into subdirectories (${relativeNames.length} files scanned)`,
	);
	for (const tree of SCANNED_TREES) {
		assert.ok(
			(perTree.get(tree.root) ?? 0) > 0,
			`the scan reached ${tree.root}`,
		);
	}
});

test("before-quit stops overnight checks, onQuitCancelled resumes them, and window-all-closed never hands off explicit-Quit", () => {
	const index = readFileSync(join("src", "main", "index.ts"), "utf8");

	const beforeQuitAt = index.indexOf('app.on("before-quit"');
	assert.ok(beforeQuitAt > 0);
	const beforeQuit = index.slice(
		beforeQuitAt,
		index.indexOf("\n// The exit event is synchronous", beforeQuitAt),
	);
	assert.ok(
		beforeQuit.includes("activeUpdateService?.stopOvernightChecks();"),
		"before-quit must stop overnight checks and preserve staged explicit-Quit bundle",
	);
	assert.ok(
		beforeQuit.indexOf("activeUpdateService?.stopOvernightChecks();") <
			beforeQuit.indexOf("holdQuitForSessionCookieSnapshot(event)"),
		"stopOvernightChecks must run synchronously before the session-cookie hold",
	);

	const cancellationAt = index.indexOf("onQuitCancelled:");
	assert.ok(cancellationAt > 0);
	const cancellation = index.slice(
		cancellationAt,
		index.indexOf("\t},", cancellationAt),
	);
	assert.ok(
		cancellation.includes("activeUpdateService?.resumeAfterCancelledQuit();"),
		"a declined quit must resume automatic update scheduling beside quitState.cancel()",
	);

	const windowAllClosedAt = index.indexOf('app.on("window-all-closed"');
	assert.ok(windowAllClosedAt > 0);
	const windowAllClosed = index.slice(
		windowAllClosedAt,
		index.indexOf("\n});", windowAllClosedAt) + 4,
	);
	assert.equal(
		windowAllClosed.includes("handoffStagedUpdateForExplicitQuit"),
		false,
		"window-all-closed (Cmd+W) must never invoke explicit-Quit handoff",
	);
	assert.equal(
		windowAllClosed.includes("handoffStagedUpdateOnCleanQuit"),
		false,
		"window-all-closed (Cmd+W) must never invoke clean-quit staged handoff",
	);
});
