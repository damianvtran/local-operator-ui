import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

/**
 * The presence controller (src/main/browser/presence/controller.ts) on a fake
 * clock and a fake page: what it decides that the pure modules cannot - who may
 * end a person's pause, what a capture hides, and what is left behind when a tab
 * closes under a command. The arbiter's own rules are in
 * `browser-presence-arbiter.test.mjs`; where the host calls these is in
 * `browser-host.test.mjs`.
 */
const bundle = await build({
	stdin: {
		contents: [
			'export { HumanArbiter } from "./src/main/browser/presence/arbiter";',
			'export { PresenceController } from "./src/main/browser/presence/controller";',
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
const { HumanArbiter, PresenceController } = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

const flush = async () => {
	for (let i = 0; i < 20; i += 1) await Promise.resolve();
};

/** A controller over one agent tab, with every push to the page recorded. */
function rig({ onActuation } = {}) {
	let now = 2_000_000;
	let timers = [];
	const clock = {
		now: () => now,
		setTimer(fn, ms) {
			const timer = { at: now + ms, fn };
			timers.push(timer);
			return () => {
				timers = timers.filter((t) => t !== timer);
			};
		},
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
	const tab = { tabId: 7, owner: "agent", handedTo: null, nonce: "n1" };
	const tabs = new Map([[tab.tabId, tab]]);
	/** Every state the page was sent, in order. */
	const pushes = [];
	let rendering = true;
	let changed = 0;
	const arbiter = new HumanArbiter(clock, (id) => tabs.get(id)?.nonce ?? null);
	const controller = new PresenceController({
		arbiter,
		now: clock.now,
		setTimer: clock.setTimer,
		rendering: () => rendering,
		zoomOf: () => 1,
		run: async (_tab, code) => {
			const start = code.indexOf(".apply(") + ".apply(".length;
			const json = code.slice(start, code.lastIndexOf(")"));
			// The short form is `(installed ? installed.apply(DATA) : "install")`.
			const data = json.endsWith(') : "install"')
				? json.slice(0, -') : "install"'.length)
				: json;
			pushes.push(JSON.parse(data));
			return { ok: true, reduced: false, scheme: "light" };
		},
		tab: (tabId) => tabs.get(tabId) ?? null,
		texts: () => ({
			locale: "en",
			label: "",
			labelId: "",
			thinking: "",
			thinkingElapsed: [],
			workingElapsed: [],
			intentElapsed: [],
		}),
		program: { source: "function(){}", config: "{}" },
		onChanged: () => {
			changed += 1;
		},
		onActuation,
		debug: () => {},
	});
	return {
		clock,
		tab,
		tabs,
		pushes,
		arbiter,
		controller,
		setRendering(value) {
			rendering = value;
		},
		changes: () => changed,
	};
}

const refusedWith = (reason) => (error) =>
	error.code === "busy" && error.data?.reason === reason;

// ---- who may end a person's pause --------------------------------------------

test("only the driving session's stamped later message ends a takeover; any other caller is refused", async () => {
	const { clock, tab, controller } = rig();
	controller.authorized(
		tab,
		"click",
		{ turn: "run-a", turn_started_at: clock.now() },
		true,
	);
	await clock.advance(100);
	assert.equal(controller.takeOver(tab), true);
	const pressedAt = clock.now();
	await clock.advance(100);
	const later = { turn: "run-b", turn_started_at: pressedAt + 1 };
	// A caller that is not the tab's driving session names a new turn and a
	// later time. It is treated as carrying neither.
	assert.throws(
		() => controller.authorized(tab, "click", later, false),
		refusedWith("user_takeover"),
	);
	assert.equal(controller.control(tab), "user", "the pause stands");
	// Its READ is answered, and still lifts nothing.
	controller.authorized(tab, "snapshot", later, false);
	assert.equal(controller.control(tab), "user");
	// The driving session with the same params: lifted, by a read or an action.
	controller.authorized(tab, "snapshot", later, true);
	assert.equal(controller.control(tab), "agent");
});

test("a run that began before the press does not end the takeover, with or without a stamp", async () => {
	const { clock, tab, controller } = rig();
	controller.authorized(
		tab,
		"click",
		{ turn: "run-a", turn_started_at: clock.now() - 5_000 },
		true,
	);
	const messageAt = clock.now();
	await clock.advance(300);
	controller.takeOver(tab);
	await clock.advance(300);
	for (const params of [
		{ turn: "run-b", turn_started_at: messageAt },
		{ turn: "run-b" },
		{ turn: "run-b", turn_started_at: "soon" },
		{},
	]) {
		await assert.rejects(
			controller.admit(tab, "click", params),
			refusedWith("user_takeover"),
			"refused at the gate",
		);
		assert.throws(
			() => controller.authorized(tab, "click", params, true),
			refusedWith("user_takeover"),
			"and again once authorized",
		);
	}
	assert.equal(controller.control(tab), "user");
	// The person writes to the agent again: the gate lets that command through
	// to be authorized, and authorizing it ends the pause.
	const steer = { turn: "run-c", turn_started_at: clock.now() };
	await controller.admit(tab, "click", steer);
	controller.authorized(tab, "click", steer, true);
	assert.equal(controller.control(tab), "agent");
});

// ---- `open` on an existing tab ------------------------------------------------

test("open with a tab and a url is gated like goto; a url-less resume is a read", async () => {
	const { clock, tab, controller, arbiter } = rig();
	const navigate = { tab: "ui:7:n1", url: "https://example.test/next" };
	const resume = { tab: "ui:7:n1" };
	// Held while a person has the button down, then refused when they keep it.
	arbiter.mouse(tab.tabId, "primaryDown", false);
	let outcome = "pending";
	controller.admit(tab, "open", navigate).then(
		() => {
			outcome = "admitted";
		},
		(error) => {
			outcome = error.data?.reason;
		},
	);
	await clock.advance(4_999);
	assert.equal(outcome, "pending", "held, not run");
	await clock.advance(1);
	assert.equal(outcome, "human_active");
	// The resume is not held at all.
	await controller.admit(tab, "open", resume);
	arbiter.mouse(tab.tabId, "primaryUp", false);
	// Under takeover: the navigation is refused at both checks, the resume is
	// not.
	controller.takeOver(tab);
	await assert.rejects(
		controller.admit(tab, "open", navigate),
		refusedWith("user_takeover"),
	);
	assert.throws(
		() => controller.authorized(tab, "open", navigate, true),
		refusedWith("user_takeover"),
	);
	await controller.admit(tab, "open", resume);
	controller.authorized(tab, "open", resume, true);
	assert.equal(controller.control(tab), "user");
});

// ---- reads do not re-raise the node -------------------------------------------

test("three reads leave raiseSeq alone; a command that acts moves it once", async () => {
	const { tab, controller, pushes } = rig();
	controller.begin(tab, "click", {});
	controller.end(tab);
	await flush();
	const raised = pushes.at(-1).raiseSeq;
	for (const read of ["snapshot", "read", "screenshot"]) {
		assert.equal(controller.begin(tab, read, {}), true);
		controller.end(tab);
	}
	// A url-less `open` is a read too.
	controller.begin(tab, "open", { tab: "ui:7:n1" });
	controller.end(tab);
	await flush();
	assert.deepEqual(
		[...new Set(pushes.map((push) => push.raiseSeq))],
		[raised],
		"no push asked the page to re-raise",
	);
	for (const [method, params] of [
		["type", {}],
		["goto", { url: "https://example.test/" }],
		["open", { tab: "ui:7:n1", url: "https://example.test/" }],
	]) {
		const before = pushes.at(-1).raiseSeq;
		controller.begin(tab, method, params);
		controller.end(tab);
		await flush();
		assert.equal(pushes.at(-1).raiseSeq, before + 1, method);
	}
});

// ---- the capture hide is a latch ----------------------------------------------

test("a push made during a capture cannot un-hide the overlay", async () => {
	const { tab, controller, pushes, arbiter, clock } = rig();
	controller.begin(tab, "click", {});
	controller.end(tab);
	await flush();
	pushes.length = 0;
	let during = [];
	const result = await controller.withHidden(tab, async () => {
		assert.equal(pushes.at(-1).hidden, true, "hidden before the capture runs");
		assert.equal(controller.inspect(tab.tabId).hides, 1);
		const mark = pushes.length;
		// Everything that pushes while the shot is being taken: a hold starting
		// for a person, a new document re-installing the overlay, a layout
		// change, and a Take over.
		arbiter.mouse(tab.tabId, "primaryDown", false);
		const held = controller.recheck(tab, {}).catch(() => {});
		await flush();
		controller.documentChanged(tab.tabId);
		controller.renderingChanged();
		controller.takeOver(tab);
		await held;
		await flush();
		during = pushes.slice(mark);
		return "the shot";
	});
	assert.equal(result, "the shot");
	assert.ok(during.length >= 3, `pushes during the capture: ${during.length}`);
	assert.deepEqual(
		[...new Set(during.map((push) => push.hidden))],
		[true],
		"every one of them still said hidden",
	);
	await flush();
	assert.equal(pushes.at(-1).hidden, false, "shown again afterwards");
	assert.equal(controller.inspect(tab.tabId).hides, 0);
	void clock;
});

test("two overlapping captures: the first to finish does not un-hide the second", async () => {
	const { tab, controller, pushes } = rig();
	controller.begin(tab, "click", {});
	controller.end(tab);
	await flush();
	let releaseSecond;
	const second = controller.withHidden(
		tab,
		() =>
			new Promise((resolve) => {
				releaseSecond = resolve;
			}),
	);
	await flush();
	await controller.withHidden(tab, async () => {});
	await flush();
	assert.equal(controller.inspect(tab.tabId).hides, 1);
	assert.equal(pushes.at(-1).hidden, true, "still hidden for the second");
	releaseSecond();
	await second;
	await flush();
	assert.equal(pushes.at(-1).hidden, false);
});

test("a capture that throws still releases the latch, and a tab with no pointer is not pushed to", async () => {
	const { tab, controller, pushes } = rig();
	// Nothing has ever been shown on this tab: the capture costs no push.
	await controller.withHidden(tab, async () => {});
	assert.equal(pushes.length, 0);
	controller.begin(tab, "click", {});
	controller.end(tab);
	await flush();
	await assert.rejects(
		controller.withHidden(tab, async () => {
			throw new Error("capture failed");
		}),
		/capture failed/,
	);
	await flush();
	assert.equal(controller.inspect(tab.tabId).hides, 0);
	assert.equal(pushes.at(-1).hidden, false);
});

// ---- a tab that closes under a command ----------------------------------------

test("a tab closed while a command waits leaves no record behind and is not answered human_active", async () => {
	const { clock, tab, tabs, controller, arbiter, pushes } = rig();
	arbiter.mouse(tab.tabId, "primaryDown", false);
	let outcome = "pending";
	controller.admit(tab, "click", {}).then(
		() => {
			outcome = "admitted";
		},
		(error) => {
			outcome = error.data?.reason ?? String(error);
		},
	);
	await flush();
	assert.equal(outcome, "pending");
	assert.ok(controller.inspect(tab.tabId), "the wait is showing on the tab");
	// The tab closes: the registry drops it, then the host forgets it.
	tabs.delete(tab.tabId);
	controller.forget(tab.tabId);
	await flush();
	assert.equal(
		outcome,
		"admitted",
		"the wait ended at once; the command fails on the missing tab itself",
	);
	assert.equal(controller.inspect(tab.tabId), null, "no record came back");
	assert.equal(arbiter.inspect(tab.tabId), null, "nor the arbiter's");
	// Everything the command still does with the record it resolved earlier.
	pushes.length = 0;
	assert.equal(controller.begin(tab, "click", {}), false);
	await controller.moveTo(tab, { x: 10, y: 10 });
	controller.arrive(tab);
	controller.burst(tab);
	await controller.recheck(tab, {});
	await controller.withHidden(tab, async () => {});
	controller.end(tab);
	assert.equal(controller.takeOver(tab), false, "nothing to take over");
	await clock.advance(20_000);
	assert.equal(controller.inspect(tab.tabId), null);
	assert.equal(arbiter.inspect(tab.tabId), null);
	assert.equal(pushes.length, 0, "and nothing was sent to a page that is gone");
});

// ---- whose press it was, decided at the dispatch -----------------------------

test("only the send edge after the quiet recheck marks an agent's press", async () => {
	const { tab, arbiter, controller } = rig();
	const params = { selector: "#go" };
	// Admitted, then the command resolves its target and glides.
	await controller.admit(tab, "click", params);
	controller.authorized(tab, "click", params, true);
	// A person presses and releases meanwhile: at this instant theirs is the
	// last press, and anything the page opened NOW would be theirs.
	arbiter.mouse(tab.tabId, "primaryDown", false);
	arbiter.mouse(tab.tabId, "primaryUp", false);
	assert.equal(arbiter.personActedLast(tab.tabId), true);
	// The dispatch is about to happen: from here the press is the agent's, and
	// what its click opens is reported (agent review round 1, F1).
	await controller.recheck(tab, params);
	assert.equal(
		arbiter.personActedLast(tab.tabId),
		true,
		"recheck is not a dispatch",
	);
	controller.markActuation(tab, params);
	assert.equal(arbiter.personActedLast(tab.tabId), false);
	// The post-dispatch routing window prefers the pending agent dispatch.
	arbiter.mouse(tab.tabId, "primaryDown", false);
	arbiter.mouse(tab.tabId, "primaryUp", false);
	assert.equal(controller.personActedLast(tab), false);
	controller.finishActuation(params);
	assert.equal(controller.personActedLast(tab), true);
});

test("a recheck for a command that was never admitted claims nothing, and one that is refused does not mark", async () => {
	const { clock, tab, arbiter, controller } = rig();
	arbiter.mouse(tab.tabId, "primaryDown", false);
	arbiter.mouse(tab.tabId, "primaryUp", false);
	// Admitted to the quiet gate is not yet an authorized dispatch.
	const unproven = { selector: "#go" };
	await controller.admit(tab, "click", unproven);
	await controller.recheck(tab, unproven);
	controller.markActuation(tab, unproven);
	await controller.recheck(tab, { selector: "#go" });
	assert.equal(arbiter.personActedLast(tab.tabId), true);
	// Admitted, but the person is holding the button when the dispatch comes
	// and keeps holding it past the budget: the command is refused, the press
	// never happens, and the last press is still theirs.
	const params = { selector: "#go" };
	await controller.admit(tab, "click", params);
	controller.authorized(tab, "click", params, true);
	arbiter.mouse(tab.tabId, "primaryDown", false);
	const refused = controller.recheck(tab, params).then(
		() => null,
		(error) => error,
	);
	await clock.advance(60_000);
	assert.ok(refusedWith("human_active")(await refused));
	assert.equal(arbiter.personActedLast(tab.tabId), true);
});

test("a recheck released after handover cannot mark the same record under its new owner", async () => {
	const { tab, arbiter, controller } = rig();
	const old = { selector: "#go" };
	await controller.admit(tab, "click", old);
	controller.authorized(tab, "click", old, true);
	arbiter.mouse(tab.tabId, "primaryDown", false);
	const rechecking = controller.recheck(tab, old);
	// Registry hand-over remints on the SAME object; the old hold can still
	// finish, but only its captured generation could have leased attribution.
	tab.nonce = "receiving-generation";
	arbiter.mouse(tab.tabId, "primaryDown", false);
	arbiter.mouse(tab.tabId, "primaryUp", false);
	await rechecking;
	assert.equal(controller.personActedLast(tab), true);
	controller.markActuation(tab, old);
	assert.equal(
		controller.personActedLast(tab),
		true,
		"the old send edge cannot mark either",
	);
	const current = { selector: "#go" };
	await controller.admit(tab, "click", current);
	controller.authorized(tab, "click", current, true);
	await controller.recheck(tab, current);
	controller.markActuation(tab, current);
	arbiter.mouse(tab.tabId, "primaryDown", false);
	arbiter.mouse(tab.tabId, "primaryUp", false);
	controller.finishActuation(old);
	assert.equal(
		controller.personActedLast(tab),
		false,
		"new dispatch still covers routing",
	);
	controller.finishActuation(current);
	assert.equal(controller.personActedLast(tab), true);
});

test("a split human click releasing an old recheck after handover stays the person's until the new driver acts", async () => {
	const { tab, arbiter, controller } = rig();
	const old = { selector: "#go" };
	await controller.admit(tab, "click", old);
	controller.authorized(tab, "click", old, true);
	// Person presses down under the old owner; old command blocks at recheck.
	arbiter.mouse(tab.tabId, "primaryDown", false);
	const rechecking = controller.recheck(tab, old);
	// Hand-over happens while the mouse button is still physically held down.
	tab.nonce = "receiving-generation";
	// Only the release arrives under the new owner (no second primaryDown).
	arbiter.mouse(tab.tabId, "primaryUp", false);
	await rechecking;
	controller.markActuation(tab, old);
	controller.finishActuation(old);
	assert.equal(
		controller.personActedLast(tab),
		true,
		"DOM click on release belongs to the person, not the receiving driver",
	);
	// Control: once the receiving driver dispatches its own action, it owns opens again.
	const current = { selector: "#go" };
	await controller.admit(tab, "click", current);
	controller.authorized(tab, "click", current, true);
	await controller.recheck(tab, current);
	controller.markActuation(tab, current);
	assert.equal(controller.personActedLast(tab), false);
	controller.finishActuation(current);
	assert.equal(controller.personActedLast(tab), false);
});

test("Take over outranks a pending dispatch but cannot outlive its authority", async () => {
	const { tab, arbiter, controller } = rig();
	const params = { selector: "#go" };
	await controller.admit(tab, "click", params);
	controller.authorized(tab, "click", params, true);
	await controller.recheck(tab, params);
	controller.markActuation(tab, params);
	assert.equal(controller.personActedLast(tab), false);
	controller.takeOver(tab);
	assert.equal(controller.personActedLast(tab), true);
	controller.resume(tab);
	assert.equal(controller.personActedLast(tab), false);
	controller.takeOver(tab);
	tab.nonce = "receiving-generation";
	assert.equal(controller.personActedLast(tab), false);
	assert.equal(
		arbiter.takenOver(tab.tabId),
		true,
		"an attribution read does not release a hold",
	);
	controller.finishActuation(params);
});

test("R1-2 & S1-3: takeover refuses network_start and record_start at both admit and authorized gates", async () => {
	const { tab, controller } = rig();
	controller.takeOver(tab);
	for (const method of ["network_start", "record_start"]) {
		await assert.rejects(
			controller.admit(tab, method, {}),
			refusedWith("user_takeover"),
			`admit refuses ${method}`,
		);
		assert.throws(
			() => controller.authorized(tab, method, {}, true),
			refusedWith("user_takeover"),
			`authorized refuses ${method}`,
		);
	}
	// Read-only / stop counterparts remain admitted.
	for (const method of [
		"network_read",
		"network_stop",
		"network_clear",
		"record_stop",
	]) {
		await controller.admit(tab, method, {});
		controller.authorized(tab, method, {}, true);
	}
});

test("D4: isActuating and onActuation cover driving and proof-less callers without firing on taken-over or stale tabs", async () => {
	const actuated = [];
	const { tab, arbiter, controller } = rig({
		onActuation: (tabId) => actuated.push(tabId),
	});
	// Normal driving command: sets both arbiter.isActuating and controller.isActuating and fires onActuation.
	const drivingParams = { selector: "#email" };
	await controller.admit(tab, "click", drivingParams);
	controller.authorized(tab, "click", drivingParams, true);
	assert.equal(controller.isActuating(tab.tabId), false);
	controller.markActuation(tab, drivingParams);
	assert.equal(arbiter.isActuating(tab.tabId), true);
	assert.equal(controller.isActuating(tab.tabId), true);
	assert.deepEqual(actuated, [tab.tabId]);
	controller.finishActuation(drivingParams);
	assert.equal(arbiter.isActuating(tab.tabId), false);
	assert.equal(controller.isActuating(tab.tabId), false);

	// Proof-less authorized caller (`driving: false`): fires onActuation and sets controller.isActuating
	// without disturbing arbiter.personActedLast.
	arbiter.mouse(tab.tabId, "primaryDown", false);
	arbiter.mouse(tab.tabId, "primaryUp", false);
	assert.equal(arbiter.personActedLast(tab.tabId), true);
	const proofless = { selector: "#email" };
	controller.authorized(tab, "click", proofless, false);
	controller.markActuation(tab, proofless);
	assert.equal(controller.isActuating(tab.tabId), true);
	assert.equal(arbiter.personActedLast(tab.tabId), true);
	assert.deepEqual(actuated, [tab.tabId, tab.tabId]);
	controller.finishActuation(proofless);
	assert.equal(controller.isActuating(tab.tabId), false);

	// Direct markActuation without authorized record still signals onActuation.
	controller.markActuation(tab, { selector: "#direct" });
	assert.deepEqual(actuated, [tab.tabId, tab.tabId, tab.tabId]);

	// Taken-over tab: markActuation does NOT fire onActuation or set isActuating.
	controller.takeOver(tab);
	controller.markActuation(tab, { selector: "#blocked" });
	assert.deepEqual(actuated, [tab.tabId, tab.tabId, tab.tabId]);
	assert.equal(controller.isActuating(tab.tabId), false);
	controller.resume(tab);

	// Stale generation after handover: does NOT fire onActuation or set isActuating.
	const stale = { selector: "#stale" };
	await controller.admit(tab, "click", stale);
	controller.authorized(tab, "click", stale, true);
	tab.nonce = "receiving-generation";
	controller.markActuation(tab, stale);
	assert.deepEqual(actuated, [tab.tabId, tab.tabId, tab.tabId]);
	assert.equal(controller.isActuating(tab.tabId), false);
});
