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
	arbiter.mouse(TAB, "mouseDown", false);
	await clock.advance(60_000);
	assert.equal(
		arbiter.quiet(TAB),
		false,
		"a held button has no timeout of its own",
	);
	arbiter.mouse(TAB, "mouseUp", false);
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

	arbiter.mouse(TAB, "mouseDown", false);
	const held = watch(arbiter.untilQuiet(TAB, arbiter.newBudget()));
	await clock.advance(constants.HUMAN_HOLD_MAX_MS - 1);
	assert.equal(held.settled, false);
	await clock.advance(1);
	assert.equal(held.settled, true);
	assert.ok(held.error instanceof HoldRefused);
	assert.equal(held.error.reason, "human_active");
	// The retry after release goes straight through.
	arbiter.mouse(TAB, "mouseUp", false);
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
	arbiter.mouse(TAB, "mouseDown", false);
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
	arbiter.mouse(TAB, "mouseDown", true);
	arbiter.mouse(TAB, "mouseWheel", true);
	assert.equal(arbiter.quiet(TAB), true);
	assert.equal(arbiter.drain(TAB), null);
});

test("what a person did is reported once, as counts, and marks what happened mid-command", () => {
	const clock = fakeClock();
	const arbiter = new HumanArbiter(clock);
	arbiter.mouse(TAB, "mouseDown", false);
	arbiter.mouse(TAB, "mouseUp", false);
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
	arbiter.mouse(TAB, "mouseDown", false);
	arbiter.mouse(8, "mouseDown", false);
	arbiter.pointerLost(TAB);
	assert.equal(arbiter.quiet(TAB), true);
	assert.equal(arbiter.quiet(8), false);
	arbiter.pointerLostEverywhere();
	assert.equal(arbiter.quiet(8), true);
	// mouseLeave is the page's own report of the same thing.
	arbiter.mouse(TAB, "mouseDown", false);
	arbiter.mouse(TAB, "mouseLeave", false);
	assert.equal(arbiter.quiet(TAB), true);
});

test("taking over ends a hold and a glide wait at once", async () => {
	const clock = fakeClock();
	const arbiter = new HumanArbiter(clock);
	arbiter.mouse(TAB, "mouseDown", false);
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

test("a takeover lifts when a new person-authored turn arrives, and only then", () => {
	const arbiter = new HumanArbiter(fakeClock());
	assert.equal(arbiter.observeTurn(TAB, "turn-a"), false);
	arbiter.takeOver(TAB);
	assert.equal(
		arbiter.observeTurn(TAB, "turn-a"),
		true,
		"the same turn keeps the pause",
	);
	assert.equal(
		arbiter.observeTurn(TAB, undefined),
		true,
		"an absent turn is no information",
	);
	assert.equal(arbiter.observeTurn(TAB, ""), true);
	assert.equal(arbiter.observeTurn(TAB, 42), true, "nor is a malformed one");
	assert.equal(
		arbiter.observeTurn(TAB, "x".repeat(65)),
		true,
		"nor an oversized one",
	);
	assert.equal(
		arbiter.observeTurn(TAB, "turn-b"),
		false,
		"a new turn lifts it",
	);
	assert.equal(arbiter.takenOver(TAB), false);
});

test("a takeover with no turn seen yet records the first one rather than treating it as new", () => {
	const arbiter = new HumanArbiter(fakeClock());
	arbiter.takeOver(TAB);
	assert.equal(arbiter.observeTurn(TAB, "turn-a"), true);
	assert.equal(arbiter.observeTurn(TAB, "turn-a"), true);
	assert.equal(arbiter.observeTurn(TAB, "turn-b"), false);
});

test("an older harness that sends no turn never lifts a takeover; Resume does", () => {
	const arbiter = new HumanArbiter(fakeClock());
	arbiter.takeOver(TAB);
	for (let i = 0; i < 5; i += 1)
		assert.equal(arbiter.observeTurn(TAB, undefined), true);
	assert.equal(arbiter.resume(TAB), true);
	assert.equal(arbiter.takenOver(TAB), false);
	assert.equal(arbiter.resume(TAB), false, "nothing left to clear");
});

test("only counts, booleans and timestamps are stored - never a key or a coordinate", () => {
	const clock = fakeClock();
	const arbiter = new HumanArbiter(clock);
	// The feeds have no parameter a key identity or a position could travel in.
	assert.equal(arbiter.keyDown.length, 2, "keyDown(tabId, synthetic)");
	assert.equal(arbiter.mouse.length, 3, "mouse(tabId, type, synthetic)");
	arbiter.observeTurn(TAB, "turn-a");
	arbiter.keyDown(TAB, false);
	arbiter.mouse(TAB, "mouseDown", false);
	arbiter.mouse(TAB, "mouseWheel", false);
	arbiter.takeOver(TAB);
	const stored = arbiter.inspect(TAB);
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
	assert.deepEqual(stored.takeover, { turn: "turn-a" });
});

test("acting verbs are held and refused; close is refused under takeover but never held", () => {
	assert.deepEqual([...ACTUATING_METHODS].sort(), [
		"click",
		"download",
		"goto",
		"hover",
		"press",
		"scroll",
		"select",
		"setvalue",
		"type",
		"upload",
	]);
	assert.ok(TAKEOVER_REFUSED_METHODS.has("close"));
	assert.ok(!ACTUATING_METHODS.has("close"));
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
	])
		assert.ok(!TAKEOVER_REFUSED_METHODS.has(read), `${read} is never refused`);
});

test("forgetting a tab wakes its waits and drops its state", async () => {
	const clock = fakeClock();
	const arbiter = new HumanArbiter(clock);
	arbiter.mouse(TAB, "mouseDown", false);
	const wait = watch(arbiter.untilQuiet(TAB, arbiter.newBudget()));
	await flush();
	arbiter.forget(TAB);
	assert.equal(arbiter.inspect(TAB), null);
	// The wait still ends on its own terms (its budget), it does not hang.
	await clock.advance(constants.HUMAN_HOLD_MAX_MS);
	assert.equal(wait.settled, true);
});

test("the gate can predict that a turn ends the takeover without recording it", async () => {
	const clock = fakeClock();
	const arbiter = new HumanArbiter(clock);
	arbiter.observeTurn(TAB, "turn-a");
	arbiter.takeOver(TAB);
	assert.equal(arbiter.turnEndsTakeover(TAB, "turn-a"), false);
	assert.equal(arbiter.turnEndsTakeover(TAB, undefined), false);
	assert.equal(arbiter.turnEndsTakeover(TAB, "turn-b"), true);
	// Predicting changed nothing: an unproven caller cannot end the pause, nor
	// move the turn it is measured from.
	assert.equal(arbiter.takenOver(TAB), true);
	assert.deepEqual(arbiter.inspect(TAB).takeover, { turn: "turn-a" });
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
	// With no turn recorded at takeover there is nothing to compare against.
	const fresh = new HumanArbiter(fakeClock());
	fresh.takeOver(TAB);
	assert.equal(fresh.turnEndsTakeover(TAB, "turn-b"), false);
});
