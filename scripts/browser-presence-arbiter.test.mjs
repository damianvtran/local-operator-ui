import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

/**
 * The human/agent arbiter (src/main/browser/presence/arbiter.ts), host-free and
 * on a fake clock: who may act on a tab, how long an agent command waits for a
 * person, and what the agent is told afterwards. The host-level wiring - the gate
 * sitting OUTSIDE the tab lane, reads never held, the result keys - is in
 * `browser-host.test.mjs`.
 */
const bundle = await build({
	stdin: {
		contents: [
			'export * from "./src/main/browser/presence/arbiter";',
			'export * from "./src/main/browser/presence/input-feed";',
			'export * as constants from "./src/main/browser/presence/constants";',
		].join("\n"),
		resolveDir: process.cwd(),
		loader: "ts",
	},
	bundle: true,
	write: false,
	platform: "node",
	format: "esm",
	logLevel: "silent",
});
const {
	HumanArbiter,
	HoldRefused,
	ACTUATING_METHODS,
	TAKEOVER_REFUSED_METHODS,
	actuates,
	refusedUnderTakeover,
	feedMouseEvent,
	feedInputEvent,
	constants,
} = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

/** A clock the test advances by hand; timers fire in order as it passes them. */
function fakeClock() {
	let now = 1_000_000;
	let timers = [];
	return {
		now: () => now,
		setTimer(fn, ms) {
			const timer = { at: now + ms, fn };
			timers.push(timer);
			return () => {
				timers = timers.filter((t) => t !== timer);
			};
		},
		/** Advance, firing due timers and letting their continuations run. */
		async advance(ms) {
			const target = now + ms;
			for (;;) {
				const due = timers
					.filter((t) => t.at <= target)
					.sort((a, b) => a.at - b.at)[0];
				if (!due) break;
				timers = timers.filter((t) => t !== due);
				now = due.at;
				due.fn();
				await flush();
			}
			now = target;
			await flush();
		},
	};
}
const flush = async () => {
	for (let i = 0; i < 10; i += 1) await Promise.resolve();
};
/** Observe a promise without awaiting it. */
const watch = (promise) => {
	const state = { settled: false, value: undefined, error: undefined };
	promise.then(
		(value) => Object.assign(state, { settled: true, value }),
		(error) => Object.assign(state, { settled: true, error }),
	);
	return state;
};
const TAB = 7;

test("quiet is no button held and no key for 1000 ms - 999 is not enough", async () => {
	const clock = fakeClock();
	const arbiter = new HumanArbiter(clock);
	assert.equal(arbiter.quiet(TAB), true, "a tab nobody touched is quiet");
	arbiter.keyDown(TAB, false);
	await clock.advance(999);
	assert.equal(arbiter.quiet(TAB), false);
	await clock.advance(1);
	assert.equal(arbiter.quiet(TAB), true);
	arbiter.mouse(TAB, "primaryDown", false);
	await clock.advance(60_000);
	assert.equal(
		arbiter.quiet(TAB),
		false,
		"a held button has no timeout of its own",
	);
	arbiter.mouse(TAB, "primaryUp", false);
	assert.equal(arbiter.quiet(TAB), true);
	// The wheel is reported, never a reason to wait.
	arbiter.mouse(TAB, "mouseWheel", false);
	assert.equal(arbiter.quiet(TAB), true);
});

test("a command arriving 300 ms after a key holds, then proceeds by itself", async () => {
	const clock = fakeClock();
	const arbiter = new HumanArbiter(clock);
	arbiter.keyDown(TAB, false);
	await clock.advance(300);
	let shown = 0;
	const budget = arbiter.newBudget();
	const wait = watch(
		arbiter.untilQuiet(TAB, budget, () => {
			shown += 1;
		}),
	);
	await flush();
	assert.equal(wait.settled, false, "held");
	assert.equal(shown, 1, "the waiting state is shown once");
	await clock.advance(699);
	assert.equal(wait.settled, false);
	await clock.advance(1);
	assert.equal(wait.settled, true);
	assert.equal(wait.value, 700, "it reports how long it held");
	assert.equal(
		budget.remainingMs,
		constants.HUMAN_HOLD_MAX_MS - 700,
		"the budget is shared",
	);
	assert.deepEqual(arbiter.holdStats(), {
		count: 1,
		medianMs: 700,
		maxMs: 700,
	});
});

test("a gate that passes at once holds nothing and shows nothing", async () => {
	const arbiter = new HumanArbiter(fakeClock());
	let shown = 0;
	assert.equal(
		await arbiter.untilQuiet(TAB, arbiter.newBudget(), () => {
			shown += 1;
		}),
		0,
	);
	assert.equal(shown, 0);
	assert.equal(arbiter.holdStats().count, 0);
});

test("a person who keeps typing extends the hold; one who holds a button exhausts it", async () => {
	const clock = fakeClock();
	const arbiter = new HumanArbiter(clock);
	arbiter.keyDown(TAB, false);
	const typing = watch(arbiter.untilQuiet(TAB, arbiter.newBudget()));
	await clock.advance(900);
	arbiter.keyDown(TAB, false);
	await clock.advance(900);
	assert.equal(
		typing.settled,
		false,
		"the second key restarted the quiet window",
	);
	await clock.advance(100);
	assert.equal(typing.settled, true);
	assert.equal(typing.value, 1_900);

	arbiter.mouse(TAB, "primaryDown", false);
	const held = watch(arbiter.untilQuiet(TAB, arbiter.newBudget()));
	await clock.advance(constants.HUMAN_HOLD_MAX_MS - 1);
	assert.equal(held.settled, false);
	await clock.advance(1);
	assert.equal(held.settled, true);
	assert.ok(held.error instanceof HoldRefused);
	assert.equal(held.error.reason, "human_active");
	// The retry after release goes straight through.
	arbiter.mouse(TAB, "primaryUp", false);
	assert.equal(await arbiter.untilQuiet(TAB, arbiter.newBudget()), 0);
	assert.equal(arbiter.holdStats().maxMs, constants.HUMAN_HOLD_MAX_MS);
});

test("the two checks of one command share one budget", async () => {
	const clock = fakeClock();
	const arbiter = new HumanArbiter(clock);
	const budget = arbiter.newBudget();
	arbiter.keyDown(TAB, false);
	const first = watch(arbiter.untilQuiet(TAB, budget));
	await clock.advance(1_000);
	assert.equal(first.value, 1_000);
	// The pre-dispatch check finds a held button and has only what is left.
	arbiter.mouse(TAB, "primaryDown", false);
	const second = watch(arbiter.untilQuiet(TAB, budget));
	await clock.advance(constants.HUMAN_HOLD_MAX_MS - 1_000 - 1);
	assert.equal(second.settled, false);
	await clock.advance(1);
	assert.equal(second.error?.reason, "human_active");
	assert.equal(budget.remainingMs, 0);
});

test("the host's own input is not a person", async () => {
	const clock = fakeClock();
	const arbiter = new HumanArbiter(clock);
	arbiter.keyDown(TAB, true);
	arbiter.mouse(TAB, "primaryDown", true);
	arbiter.mouse(TAB, "mouseWheel", true);
	assert.equal(arbiter.quiet(TAB), true);
	assert.equal(arbiter.drain(TAB), null);
});

test("what a person did is reported once, as counts, and marks what happened mid-command", () => {
	const clock = fakeClock();
	const arbiter = new HumanArbiter(clock);
	arbiter.mouse(TAB, "primaryDown", false);
	arbiter.mouse(TAB, "primaryUp", false);
	arbiter.keyDown(TAB, false);
	arbiter.keyDown(TAB, false);
	assert.deepEqual(arbiter.drain(TAB), {
		clicks: 1,
		keys: 2,
		scrolled: false,
		during: false,
	});
	assert.equal(arbiter.drain(TAB), null, "drained by being reported");
	arbiter.commandStarted(TAB);
	arbiter.mouse(TAB, "mouseWheel", false);
	arbiter.commandEnded(TAB);
	assert.deepEqual(arbiter.drain(TAB), {
		clicks: 0,
		keys: 0,
		scrolled: true,
		during: true,
	});
});

test("a lost pointer is not left held", () => {
	const arbiter = new HumanArbiter(fakeClock());
	arbiter.mouse(TAB, "primaryDown", false);
	arbiter.mouse(8, "primaryDown", false);
	arbiter.pointerLost(TAB);
	assert.equal(arbiter.quiet(TAB), true);
	assert.equal(arbiter.quiet(8), false);
	arbiter.pointerLostEverywhere();
	assert.equal(arbiter.quiet(8), true);
	// mouseLeave is the page's own report of the same thing.
	arbiter.mouse(TAB, "primaryDown", false);
	arbiter.mouse(TAB, "mouseLeave", false);
	assert.equal(arbiter.quiet(TAB), true);
});

test("taking over ends a hold and a glide wait at once", async () => {
	const clock = fakeClock();
	const arbiter = new HumanArbiter(clock);
	arbiter.mouse(TAB, "primaryDown", false);
	const hold = watch(arbiter.untilQuiet(TAB, arbiter.newBudget()));
	const glide = watch(arbiter.pause(TAB, 220));
	await flush();
	arbiter.takeOver(TAB);
	await flush();
	assert.equal(hold.error?.reason, "user_takeover");
	assert.equal(glide.error?.reason, "user_takeover");
	// And both refuse immediately while it lasts.
	await assert.rejects(
		arbiter.untilQuiet(TAB, arbiter.newBudget()),
		HoldRefused,
	);
	await assert.rejects(arbiter.pause(TAB, 10), HoldRefused);
});

test("an uninterrupted glide wait simply ends", async () => {
	const clock = fakeClock();
	const arbiter = new HumanArbiter(clock);
	const glide = watch(arbiter.pause(TAB, 220));
	await clock.advance(219);
	assert.equal(glide.settled, false);
	await clock.advance(1);
	assert.equal(glide.settled, true);
	assert.equal(glide.error, undefined);
});

// ---- when a takeover ends by itself ------------------------------------------
//
// The rule (docs/design/ui-browser-tab.md 11.10 D4 in the harness repository):
// a command lifts a takeover only when its `turn` differs from the one recorded
// at the press AND its `turn_started_at` is a valid stamp strictly later than
// the press. `mark(turn, startedAt)` is what the host hands the arbiter for the
// tab's driving session; `null` is what it hands for anybody else.

const mark = (turn, startedAt) => ({ turn, startedAt });

test("a takeover lifts for a message the person wrote AFTER pressing it, and only then", async () => {
	const clock = fakeClock();
	const arbiter = new HumanArbiter(clock);
	assert.equal(arbiter.observeTurn(TAB, mark("turn-a", clock.now())), false);
	await clock.advance(50);
	arbiter.takeOver(TAB);
	const pressedAt = clock.now();
	await clock.advance(50);
	assert.equal(
		arbiter.observeTurn(TAB, mark("turn-a", clock.now())),
		true,
		"the same turn keeps the pause, whatever its stamp",
	);
	assert.equal(arbiter.observeTurn(TAB, mark(undefined, clock.now())), true);
	assert.equal(arbiter.observeTurn(TAB, mark("", clock.now())), true);
	assert.equal(
		arbiter.observeTurn(TAB, mark(42, clock.now())),
		true,
		"a malformed turn is no information",
	);
	assert.equal(
		arbiter.observeTurn(TAB, mark("x".repeat(65), clock.now())),
		true,
		"nor an oversized one",
	);
	assert.equal(
		arbiter.observeTurn(TAB, mark("turn-b", pressedAt + 1)),
		false,
		"a new turn begun one millisecond after the press lifts it",
	);
	assert.equal(arbiter.takenOver(TAB), false);
});

test("a takeover pressed after the person's message but before that run's first command stays in force", async () => {
	// The sign-in case: run A's last command; the person sends a request (run B
	// begins, the model is thinking); they press Take over to sign in first.
	// Run B's first command carries a turn the host has never seen.
	const clock = fakeClock();
	const arbiter = new HumanArbiter(clock);
	arbiter.observeTurn(TAB, mark("run-a", clock.now() - 60_000));
	const messageAt = clock.now();
	await clock.advance(400);
	arbiter.takeOver(TAB);
	await clock.advance(400);
	assert.equal(
		arbiter.turnEndsTakeover(TAB, mark("run-b", messageAt)),
		false,
		"the gate does not predict a lift",
	);
	assert.equal(
		arbiter.observeTurn(TAB, mark("run-b", messageAt)),
		true,
		"a new turn whose message came BEFORE the press does not lift it",
	);
	assert.equal(arbiter.observeTurn(TAB, mark("run-b", messageAt)), true);
	// A LATER message does: a steer into run B, or a new send.
	await clock.advance(400);
	assert.equal(
		arbiter.observeTurn(TAB, mark("run-c", clock.now())),
		false,
		"the person wrote to the agent after pressing Take over",
	);
});

test("an absent stamp never lifts: an older harness, a restarted session, a run begun by a wake", async () => {
	const clock = fakeClock();
	const arbiter = new HumanArbiter(clock);
	arbiter.observeTurn(TAB, mark("turn-a", undefined));
	arbiter.takeOver(TAB);
	await clock.advance(10_000);
	for (const turn of [undefined, "turn-a", "turn-b", "turn-c"]) {
		assert.equal(
			arbiter.turnEndsTakeover(TAB, mark(turn, undefined)),
			false,
			`turn ${turn} with no stamp is not predicted to lift`,
		);
		assert.equal(
			arbiter.observeTurn(TAB, mark(turn, undefined)),
			true,
			`turn ${turn} with no stamp does not lift`,
		);
	}
	// Resume is the way out, and it always works.
	assert.equal(arbiter.resume(TAB), true);
	assert.equal(arbiter.takenOver(TAB), false);
	assert.equal(arbiter.resume(TAB), false, "nothing left to clear");
});

test("the same millisecond is not after, and a backwards or malformed stamp stays paused", async () => {
	const clock = fakeClock();
	const arbiter = new HumanArbiter(clock);
	arbiter.observeTurn(TAB, mark("turn-a", clock.now()));
	await clock.advance(1_000);
	arbiter.takeOver(TAB);
	const pressedAt = clock.now();
	await clock.advance(1_000);
	for (const [stamp, why] of [
		[pressedAt, "a tie"],
		[pressedAt - 1, "one millisecond before the press"],
		[1, "a clock stepped far backwards"],
		[0, "zero"],
		[-pressedAt, "a negative stamp"],
		[pressedAt + 0.5, "a fraction"],
		[Number.NaN, "NaN"],
		[Number.POSITIVE_INFINITY, "an infinity"],
		[Number.MAX_VALUE, "a number no clock reads"],
		[String(pressedAt + 5), "a string of digits"],
		[null, "null"],
		[true, "a boolean"],
		[{ valueOf: () => pressedAt + 5 }, "an object"],
		[[pressedAt + 5], "an array"],
	]) {
		assert.equal(
			arbiter.turnEndsTakeover(TAB, mark("turn-b", stamp)),
			false,
			`${why} is not predicted to lift`,
		);
		assert.equal(
			arbiter.observeTurn(TAB, mark("turn-b", stamp)),
			true,
			`${why} does not lift`,
		);
	}
	assert.deepEqual(
		arbiter.inspect(TAB).takeover,
		{ turn: "turn-a", at: pressedAt },
		"and none of them moved what the pause is measured from",
	);
	assert.equal(arbiter.observeTurn(TAB, mark("turn-b", pressedAt + 1)), false);
});

test("with no turn seen before the press, a stamped later message still lifts; an unstamped first turn does not", async () => {
	const clock = fakeClock();
	const arbiter = new HumanArbiter(clock);
	arbiter.takeOver(TAB);
	const pressedAt = clock.now();
	await clock.advance(10);
	// The turn that was already under way when they pressed: its message is
	// older than the press, so it is not "the person spoke again".
	assert.equal(arbiter.observeTurn(TAB, mark("turn-a", pressedAt - 5)), true);
	assert.equal(arbiter.observeTurn(TAB, mark("turn-a", undefined)), true);
	assert.equal(arbiter.observeTurn(TAB, mark("turn-b", pressedAt + 5)), false);
});

test("a caller that is not the tab's driving session is told the state and changes none of it", async () => {
	const clock = fakeClock();
	const arbiter = new HumanArbiter(clock);
	arbiter.observeTurn(TAB, mark("turn-a", clock.now()));
	arbiter.takeOver(TAB);
	await clock.advance(500);
	// `null` is the host's "not the driving session": nothing it could say counts.
	assert.equal(arbiter.turnEndsTakeover(TAB, null), false);
	assert.equal(arbiter.observeTurn(TAB, null), true);
	assert.equal(arbiter.inspect(TAB).lastTurn, "turn-a");
	arbiter.resume(TAB);
	assert.equal(arbiter.observeTurn(TAB, null), false);
	assert.equal(arbiter.inspect(TAB).lastTurn, "turn-a");
});

test("human input keeps no key or coordinate, and the owner generation never enters diagnostics", () => {
	const clock = fakeClock();
	const generation = "synthetic-private-generation";
	const arbiter = new HumanArbiter(clock, () => generation);
	// The feeds have no parameter a key identity or a position could travel in.
	assert.equal(arbiter.keyDown.length, 2, "keyDown(tabId, synthetic)");
	// (`mouse` takes one more, a boolean with a default: is the left button
	// still held.)
	assert.equal(arbiter.mouse.length, 3, "mouse(tabId, type, synthetic)");
	const finish = arbiter.beginActuation(TAB);
	arbiter.observeTurn(TAB, mark("turn-a", clock.now()));
	arbiter.keyDown(TAB, false);
	arbiter.mouse(TAB, "primaryDown", false);
	arbiter.mouse(TAB, "mouseWheel", false);
	arbiter.takeOver(TAB);
	const stored = arbiter.inspect(TAB);
	assert.ok(!JSON.stringify(stored).includes(generation));
	assert.deepEqual(Object.keys(stored).sort(), [
		"clicks",
		"during",
		"inFlight",
		"keys",
		"lastKeyAt",
		"lastTurn",
		"pointerDown",
		"scrolled",
		"takeover",
	]);
	for (const [name, value] of Object.entries(stored)) {
		if (name === "lastTurn" || name === "takeover") continue;
		assert.ok(
			["number", "boolean"].includes(typeof value),
			`${name} is ${typeof value}`,
		);
	}
	assert.deepEqual(stored.takeover, { turn: "turn-a", at: clock.now() });
	const activity = arbiter.drain(TAB);
	assert.deepEqual(activity, {
		clicks: 1,
		keys: 1,
		scrolled: true,
		during: false,
	});
	finish();
});

test("acting verbs are held and refused; close is refused under takeover but never held", () => {
	assert.deepEqual([...ACTUATING_METHODS].sort(), [
		"click",
		"download",
		"goto",
		"hover",
		"paste",
		"press",
		"scroll",
		"select",
		"setvalue",
		"type",
		"upload",
	]);
	assert.ok(TAKEOVER_REFUSED_METHODS.has("close"));
	assert.ok(TAKEOVER_REFUSED_METHODS.has("network_start"));
	assert.ok(TAKEOVER_REFUSED_METHODS.has("record_start"));
	assert.ok(!ACTUATING_METHODS.has("close"));
	assert.ok(!ACTUATING_METHODS.has("network_start"));
	assert.ok(!ACTUATING_METHODS.has("record_start"));
	for (const read of [
		"snapshot",
		"read",
		"screenshot",
		"query",
		"styles",
		"ancestors",
		"hit_test",
		"logs",
		"tabs",
		"network_read",
		"network_stop",
		"network_clear",
		"record_stop",
	])
		assert.ok(!TAKEOVER_REFUSED_METHODS.has(read), `${read} is never refused`);
});

test("open is two verbs: with a tab and a url it acts like goto, otherwise it is not gated", () => {
	const TABBED = { tab: "ui:1:nonce", url: "https://example.test/next" };
	assert.equal(actuates("open", TABBED), true, "navigates an existing tab");
	assert.equal(refusedUnderTakeover("open", TABBED), true);
	for (const [params, why] of [
		[{ tab: "ui:1:nonce" }, "resumes a tab where it stands"],
		[{ tab: "ui:1:nonce", url: "" }, "an empty url is no url"],
		[{ tab: "ui:1:nonce", url: "   " }, "nor is a blank one"],
		[{ url: "https://example.test/" }, "creates a new tab"],
		[{ tab: "", url: "https://example.test/" }, "an empty tab is no tab"],
		[{ tab: 7, url: "https://example.test/" }, "nor is a non-string"],
		[{}, "nothing at all"],
	]) {
		assert.equal(actuates("open", params), false, why);
		assert.equal(refusedUnderTakeover("open", params), false, why);
	}
	// Every other method is decided by its name alone, exactly as the sets say.
	for (const method of ACTUATING_METHODS) {
		assert.equal(actuates(method, {}), true, method);
		assert.equal(refusedUnderTakeover(method, {}), true, method);
	}
	assert.equal(actuates("close", TABBED), false, "close is never held");
	assert.equal(refusedUnderTakeover("close", {}), true);
	for (const starter of ["network_start", "record_start"]) {
		assert.equal(actuates(starter, TABBED), false, `${starter} is never held`);
		assert.equal(refusedUnderTakeover(starter, {}), true, starter);
	}
	for (const read of [
		"snapshot",
		"read",
		"screenshot",
		"query",
		"tabs",
		"network_read",
		"network_stop",
		"network_clear",
		"record_stop",
	]) {
		assert.equal(actuates(read, TABBED), false, read);
		assert.equal(refusedUnderTakeover(read, TABBED), false, read);
	}
});

test("forgetting a tab wakes its waits and drops its state", async () => {
	const clock = fakeClock();
	const arbiter = new HumanArbiter(clock);
	arbiter.mouse(TAB, "primaryDown", false);
	const wait = watch(arbiter.untilQuiet(TAB, arbiter.newBudget()));
	await flush();
	arbiter.forget(TAB);
	assert.equal(arbiter.inspect(TAB), null);
	// The wait ends AT ONCE, and as quiet: nobody is using a tab that is gone,
	// so it must not run out its budget and answer `human_active` for it.
	await flush();
	assert.equal(wait.settled, true, "no time had to pass");
	assert.equal(wait.error, undefined, "and it is not a refusal");
	assert.equal(
		arbiter.inspect(TAB),
		null,
		"nor did ending it bring state back",
	);
});

test("the gate can predict that a turn ends the takeover without recording it", async () => {
	const clock = fakeClock();
	const arbiter = new HumanArbiter(clock);
	arbiter.observeTurn(TAB, mark("turn-a", clock.now()));
	arbiter.takeOver(TAB);
	const pressedAt = clock.now();
	await clock.advance(20);
	const later = clock.now();
	assert.equal(arbiter.turnEndsTakeover(TAB, mark("turn-a", later)), false);
	assert.equal(arbiter.turnEndsTakeover(TAB, mark(undefined, later)), false);
	assert.equal(arbiter.turnEndsTakeover(TAB, mark("turn-b", later)), true);
	// Predicting changed nothing: an unproven caller cannot end the pause, nor
	// move the turn or the moment it is measured from.
	assert.equal(arbiter.takenOver(TAB), true);
	assert.deepEqual(arbiter.inspect(TAB).takeover, {
		turn: "turn-a",
		at: pressedAt,
	});
	assert.equal(arbiter.inspect(TAB).lastTurn, "turn-a");
	// The predicted command still waits for a quiet tab instead of being refused.
	arbiter.keyDown(TAB, false);
	const wait = watch(
		arbiter.untilQuiet(TAB, arbiter.newBudget(), undefined, true),
	);
	await clock.advance(999);
	assert.equal(wait.settled, false);
	await clock.advance(1);
	assert.equal(wait.value, 1_000);
});

// ---- the pointer's hold: the primary button only, and never stuck -------------

test("only the primary button holds the agent; a right or middle press is a click and nothing more", async () => {
	const clock = fakeClock();
	const arbiter = new HumanArbiter(clock);
	arbiter.mouse(TAB, "otherDown", false);
	assert.equal(arbiter.quiet(TAB), true, "a right press does not hold");
	assert.equal(arbiter.inspect(TAB).pointerDown, false);
	// Its release is routinely swallowed by the menu it opens: with nothing
	// held there is nothing to be stuck, however long that takes.
	await clock.advance(60_000);
	assert.equal(arbiter.quiet(TAB), true);
	assert.deepEqual(arbiter.drain(TAB), {
		clicks: 1,
		keys: 0,
		scrolled: false,
		during: false,
	});
});

test("a held button whose release was lost is cleared by the next event that shows it up", async () => {
	const clock = fakeClock();
	const arbiter = new HumanArbiter(clock);
	arbiter.mouse(TAB, "primaryDown", false, true);
	const wait = watch(arbiter.untilQuiet(TAB, arbiter.newBudget()));
	await flush();
	// A real drag: every move still reports the button down, so it holds.
	for (let i = 0; i < 5; i += 1) arbiter.mouse(TAB, "move", false, true);
	await clock.advance(1_000);
	assert.equal(wait.settled, false, "moves with the button held keep it held");
	assert.equal(arbiter.quiet(TAB), false);
	// The release never arrived (a native drag or a menu took it). The first
	// later event whose modifiers show the left button up ends the hold.
	arbiter.mouse(TAB, "move", false, false);
	await flush();
	assert.equal(wait.settled, true, "the wait ended with that move");
	assert.equal(wait.error, undefined);
	assert.equal(arbiter.quiet(TAB), true);
	// A move is not something a person DID: it is not counted or reported.
	assert.deepEqual(arbiter.drain(TAB), {
		clicks: 1,
		keys: 0,
		scrolled: false,
		during: false,
	});
	// The other events that can show it: another button's press, the wheel.
	for (const type of ["otherDown", "mouseWheel"]) {
		arbiter.mouse(TAB, "primaryDown", false, true);
		arbiter.mouse(TAB, type, false, true);
		assert.equal(arbiter.quiet(TAB), false, `${type} with left held holds`);
		arbiter.mouse(TAB, type, false, false);
		assert.equal(arbiter.quiet(TAB), true, `${type} with left up clears it`);
	}
	// The host's own input never clears a person's hold, whatever it reports.
	arbiter.mouse(TAB, "primaryDown", false, true);
	arbiter.mouse(TAB, "move", true, false);
	arbiter.mouse(TAB, "primaryUp", true, false);
	assert.equal(arbiter.quiet(TAB), false);
	// And a move on a tab nobody pressed creates no state at all.
	arbiter.mouse(99, "move", false, false);
	arbiter.mouse(99, "mouseLeave", false, false);
	assert.equal(arbiter.inspect(99), null);
});

// ---- the feed: Electron's events, reduced to what the arbiter may keep --------

test("button edges are read from before-mouse-event: left holds, right does not, and a move says nothing", () => {
	const arbiter = new HumanArbiter(fakeClock());
	// The events as Electron 45.1.0 delivers them: a mouse event has a type
	// and a button and NO modifier list at all.
	feedMouseEvent(arbiter, TAB, { type: "mouseDown", button: "right" }, false);
	assert.equal(arbiter.quiet(TAB), true, "a right press never holds");
	feedMouseEvent(arbiter, TAB, { type: "mouseUp", button: "right" }, false);
	feedMouseEvent(arbiter, TAB, { type: "mouseDown", button: "left" }, false);
	assert.equal(arbiter.quiet(TAB), false);
	// A move (Electron reports `button: "left"` on every move, held or not)
	// carries no list, so it can neither confirm nor clear the hold.
	feedMouseEvent(arbiter, TAB, { type: "mouseMove", button: "left" }, false);
	assert.equal(arbiter.quiet(TAB), false, "missing data never clears a hold");
	// A right press and release while the left is down are not its release.
	feedMouseEvent(arbiter, TAB, { type: "mouseDown", button: "right" }, false);
	feedMouseEvent(arbiter, TAB, { type: "mouseUp", button: "right" }, false);
	assert.equal(arbiter.quiet(TAB), false);
	feedMouseEvent(arbiter, TAB, { type: "mouseUp", button: "left" }, false);
	assert.equal(arbiter.quiet(TAB), true);
	assert.deepEqual(arbiter.drain(TAB), {
		clicks: 3,
		keys: 0,
		scrolled: false,
		during: false,
	});
	// Should a mouse event ever carry the list, it is believed: held stays
	// held, and one that shows no left button clears a lost release.
	feedMouseEvent(arbiter, TAB, { type: "mouseDown", button: "left" }, false);
	feedMouseEvent(
		arbiter,
		TAB,
		{ type: "mouseMove", modifiers: ["shift", "leftbuttondown"] },
		false,
	);
	feedMouseEvent(
		arbiter,
		TAB,
		{ type: "mouseMove", modifiers: ["leftButtonDown"] },
		false,
	);
	assert.equal(arbiter.quiet(TAB), false, "either spelling of the flag");
	feedMouseEvent(arbiter, TAB, { type: "mouseMove", modifiers: [] }, false);
	assert.equal(arbiter.quiet(TAB), true);
	arbiter.drain(TAB);
	// The wheel is NOT read from this event (Electron never raises it here), so
	// one arriving anyway is not counted twice with the input-event feed.
	feedMouseEvent(arbiter, TAB, { type: "mouseWheel", modifiers: [] }, false);
	assert.equal(arbiter.drain(TAB), null);
});

test("a person's wheel is reported as scrolled; the agent's own input and non-scroll input are not", () => {
	const arbiter = new HumanArbiter(fakeClock());
	// The host's own CDP wheel reaches the same event and is fenced out.
	feedInputEvent(arbiter, TAB, { type: "mouseWheel", modifiers: [] }, true);
	feedInputEvent(
		arbiter,
		TAB,
		{ type: "gestureScrollBegin", modifiers: [] },
		true,
	);
	assert.equal(arbiter.drain(TAB), null, "a synthetic wheel is not a person");
	// Everything that is not scrolling is ignored here: the buttons and keys
	// are counted by their own feeds, and counting them twice would be wrong.
	for (const type of [
		"mouseDown",
		"mouseUp",
		"mouseMove",
		"keyDown",
		"rawKeyDown",
		"char",
		"gestureScrollEnd",
		"touchStart",
	])
		feedInputEvent(arbiter, TAB, { type, button: "left" }, false);
	assert.equal(arbiter.drain(TAB), null);
	for (const type of [
		"mouseWheel",
		"gestureScrollBegin",
		"gestureScrollUpdate",
	]) {
		feedInputEvent(arbiter, TAB, { type, modifiers: [] }, false);
		assert.deepEqual(
			arbiter.drain(TAB),
			{ clicks: 0, keys: 0, scrolled: true, during: false },
			type,
		);
	}
	// The wheel is reported and never a reason to wait.
	feedInputEvent(arbiter, TAB, { type: "mouseWheel", modifiers: [] }, false);
	assert.equal(arbiter.quiet(TAB), true);
});

test("the wheel is the one event that can clear a lost release; a scroll gesture's empty list is not believed", () => {
	// Measured on Electron 45.1.0: a wheel sent while the left button is down
	// reports `modifiers: ["leftbuttondown"]`, and the gestureScrollBegin /
	// gestureScrollUpdate it produces report `modifiers: []` all the same.
	// Reading the gesture's list would end a real drag-and-scroll's hold.
	const arbiter = new HumanArbiter(fakeClock());
	feedMouseEvent(arbiter, TAB, { type: "mouseDown", button: "left" }, false);
	for (const input of [
		{ type: "mouseWheel", modifiers: ["leftbuttondown"] },
		{ type: "gestureScrollBegin", modifiers: [] },
		{ type: "gestureScrollUpdate", modifiers: [] },
		{ type: "mouseWheel", modifiers: ["leftbuttondown"] },
		{ type: "gestureScrollEnd", modifiers: [] },
		{ type: "mouseWheel" },
	]) {
		feedInputEvent(arbiter, TAB, input, false);
		assert.equal(
			arbiter.quiet(TAB),
			false,
			`still held after ${input.type} ${JSON.stringify(input.modifiers)}`,
		);
	}
	// The host's own wheel says nothing about a person's button either.
	feedInputEvent(arbiter, TAB, { type: "mouseWheel", modifiers: [] }, true);
	assert.equal(arbiter.quiet(TAB), false);
	// The release was lost (a native drag took it). The person's next scroll
	// reports no left button, and the agent is no longer held for it.
	feedInputEvent(
		arbiter,
		TAB,
		{ type: "mouseWheel", modifiers: ["shift"] },
		false,
	);
	assert.equal(arbiter.quiet(TAB), true);
	assert.equal(arbiter.drain(TAB).scrolled, true);
});
