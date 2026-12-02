import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

/**
 * The post-action settle that replaced the fixed 1.2 s wait after `click` and
 * `press` (src/main/browser/actions/action-settle.ts): the state machine under
 * an injected clock, the wiring to a view's events, and the page program that
 * reports DOM quiet. What the built app does with real pages is
 * `browser-settle-proof.mjs`'s.
 */
const TAIL_FAILURE = /tab 1 failed: Error: view gone/;

async function moduleAt(contents) {
	const result = await build({
		stdin: { contents, resolveDir: process.cwd(), loader: "ts" },
		bundle: true,
		write: false,
		platform: "node",
		format: "esm",
		logLevel: "silent",
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString("base64")}`
	);
}

const {
	ActionSettle,
	ArmedTails,
	ACTION_SETTLE_TIMING,
	NAV_START_GRACE_MS,
	QUIET_MS,
	SETTLE_CAP_MS,
	watchAction,
	windowLeft,
	describeSettle,
	SETTLE_QUIET_PAGE_SOURCE,
} = await moduleAt(
	`export * from "./src/main/browser/actions/action-settle";
	 export * from "./src/main/browser/actions/armed-tail";
	 export { SETTLE_QUIET_PAGE_SOURCE } from "./src/main/browser/actions/page-programs.gen";`,
);

/** A clock the test moves, and a page whose DOM quiet the test decides: the
 * probe answers `quietMs` after it was armed unless a mutation is scheduled
 * inside that window, exactly as `settle-quiet.ts` does. */
function rig(timing = ACTION_SETTLE_TIMING) {
	let now = 0;
	let seq = 0;
	const timers = new Map();
	const mutations = [];
	const probes = [];
	const setTimer = (fn, ms) => {
		const id = ++seq;
		timers.set(id, { at: now + ms, fn });
		return () => timers.delete(id);
	};
	let cancelProbe = null;
	const scheduleQuiet = (quietMs) => {
		cancelProbe?.();
		cancelProbe = setTimer(() => {
			cancelProbe = null;
			machine.domQuiet();
		}, quietMs);
	};
	const machine = new ActionSettle({
		now: () => now,
		setTimer,
		armProbe: (quietMs, budgetMs) => {
			probes.push({ at: now, quietMs, budgetMs });
			scheduleQuiet(quietMs);
		},
		timing,
	});
	let outcome = null;
	machine.done.then((value) => {
		outcome = value;
	});
	const advance = async (ms) => {
		const end = now + ms;
		for (;;) {
			const due = [
				...[...timers.entries()].map(([id, t]) => ({ ...t, id })),
				...mutations.map((m) => ({ ...m, mutation: true })),
			]
				.filter((t) => t.at <= end)
				.sort((a, b) => a.at - b.at)[0];
			if (!due) break;
			now = Math.max(now, due.at);
			if (due.mutation) {
				mutations.splice(
					mutations.indexOf(mutations.find((m) => m.at === due.at)),
					1,
				);
				due.fn();
			} else {
				timers.delete(due.id);
				due.fn();
			}
			await Promise.resolve();
		}
		now = end;
		await Promise.resolve();
	};
	return {
		machine,
		probes,
		advance,
		at: (ms, fn) => mutations.push({ at: ms, fn }),
		/** A DOM mutation at `ms`: an armed probe starts its quiet window again. */
		mutateAt(ms) {
			mutations.push({
				at: ms,
				fn: () => {
					if (cancelProbe) scheduleQuiet(timing.quietMs);
				},
			});
		},
		outcome: () => outcome,
		now: () => now,
	};
}

test("the constants are the measured ones, and the cap is the old fixed wait", () => {
	assert.equal(SETTLE_CAP_MS, 1200, "worst case is never slower than before");
	assert.ok(NAV_START_GRACE_MS > 7, "above the largest navigation start seen");
	assert.ok(QUIET_MS > 54, "above the largest reaction to a response seen");
	assert.ok(QUIET_MS >= NAV_START_GRACE_MS && QUIET_MS < SETTLE_CAP_MS);
});

test("a page that does nothing answers after one quiet window, not 1.2 s", async () => {
	const r = rig();
	r.machine.start();
	await r.advance(QUIET_MS - 1);
	assert.equal(r.outcome(), null);
	await r.advance(1);
	assert.deepEqual(r.outcome(), {
		reason: "quiet",
		navigationSeen: false,
		waitedMs: QUIET_MS,
		navigationAtMs: null,
		requests: 0,
		openRequests: 0,
		probed: true,
	});
});

for (const delay of [0, 50, 100]) {
	test(`a navigation ${delay} ms after the dispatch ends the wait as a navigation`, async () => {
		const r = rig();
		r.machine.start();
		r.at(delay, () => r.machine.navigationStarted(false));
		await r.advance(SETTLE_CAP_MS);
		assert.equal(r.outcome().reason, "navigation");
		assert.equal(r.outcome().navigationSeen, true);
		assert.equal(r.outcome().navigationAtMs, delay);
		assert.equal(r.outcome().waitedMs, delay);
	});
}

for (const delay of [300, 600, 1000]) {
	test(`a bare-timer navigation at ${delay} ms is NOT attributed: the wait has already ended quiet`, async () => {
		const r = rig();
		r.machine.start();
		r.at(delay, () => r.machine.navigationStarted(false));
		await r.advance(SETTLE_CAP_MS);
		// The documented trade: nothing predicted it, so the answer was given at
		// the quiet window and says so. The next command's entry check and the
		// document epoch are what cover the document that then arrives.
		assert.equal(r.outcome().reason, "quiet");
		assert.equal(r.outcome().navigationSeen, false);
		assert.equal(r.outcome().waitedMs, QUIET_MS);
	});

	test(`a navigation ${delay} ms later that follows the action's own request IS attributed`, async () => {
		const r = rig();
		r.machine.requestStarted("1");
		r.machine.start();
		r.at(delay, () => r.machine.requestFinished("1"));
		r.at(delay + 2, () => r.machine.navigationStarted(false));
		await r.advance(SETTLE_CAP_MS);
		assert.equal(r.outcome().reason, "navigation");
		assert.equal(r.outcome().navigationAtMs, delay + 2);
		assert.equal(r.outcome().requests, 1);
	});
}

test("a navigation seen BEFORE the dispatch returned still counts", async () => {
	const r = rig();
	r.machine.navigationStarted(false);
	r.machine.start();
	await r.advance(0);
	assert.equal(r.outcome().reason, "navigation");
	assert.equal(r.outcome().waitedMs, 0);
});

test("a same-document navigation is recorded and the wait carries on to DOM quiet", async () => {
	const r = rig();
	// A synchronous pushState: seen before the dispatch call returns.
	r.machine.navigationStarted(true);
	r.machine.start();
	r.mutateAt(30);
	await r.advance(30 + QUIET_MS - 1);
	assert.equal(r.outcome(), null, "the route's own render is waited for");
	await r.advance(1);
	assert.equal(r.outcome().reason, "quiet");
	assert.equal(r.outcome().navigationSeen, true);
	assert.equal(r.outcome().waitedMs, 30 + QUIET_MS);
});

test("a late mutation restarts the quiet window", async () => {
	const r = rig();
	r.machine.start();
	r.mutateAt(100);
	r.mutateAt(180);
	await r.advance(180 + QUIET_MS - 1);
	assert.equal(r.outcome(), null);
	await r.advance(1);
	assert.equal(r.outcome().reason, "quiet");
	assert.equal(r.outcome().waitedMs, 180 + QUIET_MS);
});

test("a request in flight keeps the wait open past DOM quiet, then the page gets a quiet window to react", async () => {
	const r = rig();
	r.machine.start();
	r.at(1, () => r.machine.requestStarted("7"));
	r.at(400, () => r.machine.requestFinished("7"));
	r.mutateAt(402);
	await r.advance(399);
	assert.equal(r.outcome(), null, "DOM quiet alone does not end it");
	await r.advance(3 + QUIET_MS - 1);
	assert.equal(r.outcome(), null);
	await r.advance(1);
	assert.equal(r.outcome().reason, "quiet");
	assert.equal(r.outcome().waitedMs, 402 + QUIET_MS);
	assert.equal(r.probes.length, 2, "asked again after the response");
	assert.ok(r.probes[1].budgetMs <= SETTLE_CAP_MS - 400);
});

test("a request that ends inside the quiet window still gets its own", async () => {
	const r = rig();
	r.machine.start();
	r.at(1, () => r.machine.requestStarted("7"));
	r.at(100, () => r.machine.requestFinished("7"));
	await r.advance(QUIET_MS);
	assert.equal(r.outcome(), null, "only 20 ms since the response");
	await r.advance(QUIET_MS);
	assert.equal(r.outcome().reason, "quiet");
	assert.ok(r.outcome().waitedMs >= 100 + QUIET_MS);
});

test("the cap ends a page that never goes quiet, at the old 1200 ms", async () => {
	const r = rig();
	r.machine.start();
	for (let at = 40; at < 1400; at += 40) r.mutateAt(at);
	await r.advance(SETTLE_CAP_MS - 1);
	assert.equal(r.outcome(), null);
	await r.advance(1);
	assert.equal(r.outcome().reason, "cap");
	assert.equal(r.outcome().waitedMs, SETTLE_CAP_MS);
});

test("the cap ends a request that never finishes, and says one was open", async () => {
	const r = rig();
	r.machine.start();
	r.at(2, () => r.machine.requestStarted("stream"));
	await r.advance(SETTLE_CAP_MS);
	assert.equal(r.outcome().reason, "cap");
	assert.equal(r.outcome().openRequests, 1);
});

test("with no DOM signal only a navigation or the cap ends the wait", async () => {
	for (const navigateAt of [null, 700]) {
		let now = 0;
		const timers = [];
		const machine = new ActionSettle({
			now: () => now,
			setTimer: (fn, ms) => {
				const timer = { at: now + ms, fn, live: true };
				timers.push(timer);
				return () => {
					timer.live = false;
				};
			},
			armProbe: () => machine.probeUnavailable(),
		});
		let outcome = null;
		machine.done.then((value) => {
			outcome = value;
		});
		machine.start();
		if (navigateAt !== null) {
			now = navigateAt;
			machine.navigationStarted(false);
		} else {
			now = SETTLE_CAP_MS;
			for (const timer of timers) if (timer.live) timer.fn();
		}
		await Promise.resolve();
		assert.equal(outcome.probed, false);
		assert.equal(outcome.reason, navigateAt === null ? "cap" : "navigation");
		assert.equal(outcome.waitedMs, navigateAt ?? SETTLE_CAP_MS);
	}
});

test("the floor holds even under a shorter quiet window", async () => {
	const r = rig({ navGraceMs: 50, quietMs: 10, capMs: 1200 });
	r.machine.start();
	await r.advance(49);
	assert.equal(r.outcome(), null);
	await r.advance(1);
	assert.equal(r.outcome().reason, "quiet");
	assert.equal(r.outcome().waitedMs, 50);
});

test("events after the outcome change nothing", async () => {
	const r = rig();
	r.machine.start();
	await r.advance(QUIET_MS);
	const first = r.outcome();
	r.machine.navigationStarted(false);
	r.machine.requestStarted("late");
	r.machine.domQuiet();
	await r.advance(SETTLE_CAP_MS);
	assert.equal(r.outcome(), first);
	assert.equal(first.navigationSeen, false);
});

// ---- the wiring -------------------------------------------------------------

class FakeWebRequest {
	listeners = { onSendHeaders: null, onCompleted: null, onErrorOccurred: null };
	installs = [];
	onSendHeaders(fn) {
		this.set("onSendHeaders", fn);
	}
	onCompleted(fn) {
		this.set("onCompleted", fn);
	}
	onErrorOccurred(fn) {
		this.set("onErrorOccurred", fn);
	}
	set(name, fn) {
		this.listeners[name] = fn;
		this.installs.push(`${name}:${fn ? "on" : "off"}`);
	}
	get installed() {
		return Object.values(this.listeners).filter(Boolean).length;
	}
}

function fakeContents(id, webRequest, answer) {
	const contents = new EventEmitter();
	contents.id = id;
	contents.session = webRequest ? { webRequest } : undefined;
	contents.asked = [];
	contents.executeJavaScriptInIsolatedWorld = (worldId, scripts) => {
		contents.asked.push({ worldId, code: scripts[0].code });
		return answer(contents);
	};
	return contents;
}

/** Electron's `did-start-navigation` argument list: (details, url, isInPlace,
 * isMainFrame, frameProcessId, frameRoutingId). */
const startNavigation = (
	contents,
	{ inPlace = false, mainFrame = true } = {},
) =>
	contents.emit(
		"did-start-navigation",
		{},
		"https://example.test/next",
		inPlace,
		mainFrame,
		1,
		2,
	);

test("a cross-document main-frame navigation is read from the FOURTH argument", async () => {
	const contents = fakeContents(1, null, () => new Promise(() => {}));
	const handle = watchAction(contents);
	const waiting = handle.wait();
	// A sub-frame navigation is not the tab navigating.
	startNavigation(contents, { mainFrame: false });
	startNavigation(contents, { inPlace: true, mainFrame: false });
	let outcome = null;
	waiting.then((value) => {
		outcome = value;
	});
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(outcome, null, "sub-frame navigations do not end the wait");
	startNavigation(contents);
	outcome = await waiting;
	assert.equal(outcome.reason, "navigation");
	assert.equal(outcome.navigationSeen, true);
	handle.dispose();
	handle.dispose();
	assert.equal(contents.listenerCount("did-start-navigation"), 0);
});

test("a same-document navigation is `navigated` without waiting for a load that never comes", async () => {
	// The regression: the old code read `isInPlace` as `isMainFrame`, treated a
	// pushState as a load to wait for, and waited the whole 10 s load ceiling.
	const contents = fakeContents(1, null, () =>
		Promise.resolve({ quiet: true, mutations: 0 }),
	);
	const handle = watchAction(contents);
	startNavigation(contents, { inPlace: true });
	const started = performance.now();
	const outcome = await handle.wait();
	handle.dispose();
	assert.equal(outcome.reason, "quiet");
	assert.equal(outcome.navigationSeen, true);
	assert.ok(performance.now() - started < 1_000);
});

test("the probe is the generated page program, in the isolated world, with numbers only", async () => {
	const contents = fakeContents(1, null, () =>
		Promise.resolve({ quiet: true, mutations: 0 }),
	);
	const handle = watchAction(contents);
	await handle.wait();
	handle.dispose();
	assert.equal(contents.asked.length, 1);
	assert.equal(contents.asked[0].worldId, 999);
	assert.equal(
		contents.asked[0].code,
		`(${SETTLE_QUIET_PAGE_SOURCE})(${QUIET_MS}, ${SETTLE_CAP_MS})`,
	);
});

test("only the program's own answer is DOM quiet: anything else waits for the cap", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	for (const answer of [
		() => Promise.resolve(undefined),
		() => Promise.resolve({ quiet: false, mutations: 9 }),
		() => Promise.resolve("quiet"),
		() => Promise.reject(new Error("Execution context was destroyed")),
		() => {
			throw new Error("no isolated world on this view");
		},
	]) {
		const contents = fakeContents(1, null, answer);
		const handle = watchAction(contents);
		let outcome = null;
		handle.wait().then((value) => {
			outcome = value;
		});
		await new Promise((resolve) => setImmediate(resolve));
		t.mock.timers.tick(SETTLE_CAP_MS - 1);
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(outcome, null);
		t.mock.timers.tick(1);
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(outcome.reason, "cap");
		assert.equal(outcome.probed, false);
		handle.dispose();
	}
});

test("request observers are per tab, shared per session, and removed with the last wait", async () => {
	const webRequest = new FakeWebRequest();
	const never = () => new Promise(() => {});
	const a = fakeContents(1, webRequest, never);
	const b = fakeContents(2, webRequest, never);
	const first = watchAction(a);
	assert.equal(webRequest.installed, 3);
	const second = watchAction(b);
	assert.equal(webRequest.installs.length, 3, "installed once per session");
	const waitA = first.wait();
	const waitB = second.wait();
	// Tab 1's own fetch, an image (not tracked), and another tab's request.
	webRequest.listeners.onSendHeaders({
		id: 5,
		webContentsId: 1,
		resourceType: "xhr",
	});
	webRequest.listeners.onSendHeaders({
		id: 6,
		webContentsId: 1,
		resourceType: "image",
	});
	webRequest.listeners.onSendHeaders({
		id: 7,
		webContentsId: 3,
		resourceType: "xhr",
	});
	webRequest.listeners.onSendHeaders({ id: 8, resourceType: "xhr" });
	webRequest.listeners.onErrorOccurred({
		id: 5,
		webContentsId: 1,
		resourceType: "xhr",
	});
	webRequest.listeners.onSendHeaders({
		id: 9,
		webContentsId: 2,
		resourceType: "script",
	});
	startNavigation(a);
	startNavigation(b);
	const [outA, outB] = await Promise.all([waitA, waitB]);
	assert.deepEqual([outA.requests, outA.openRequests], [1, 0]);
	assert.deepEqual([outB.requests, outB.openRequests], [1, 1]);
	first.dispose();
	assert.equal(
		webRequest.installed,
		3,
		"the other tab's wait is still running",
	);
	second.dispose();
	assert.equal(webRequest.installed, 0);
	assert.deepEqual(webRequest.installs.slice(3), [
		"onSendHeaders:off",
		"onCompleted:off",
		"onErrorOccurred:off",
	]);
});

test("what is left of the window: the rest of 1200 ms after an early answer, nothing after the cap", () => {
	const outcome = (reason) => ({
		reason,
		navigationSeen: false,
		waitedMs: 0,
		navigationAtMs: null,
		requests: 0,
		openRequests: 0,
		probed: true,
	});
	const dispatchedAt = performance.now() - 130;
	const left = windowLeft(outcome("quiet"), dispatchedAt);
	assert.ok(left > 1_000 && left <= 1_070, `about 1070 ms left, got ${left}`);
	assert.ok(windowLeft(outcome("navigation"), dispatchedAt) > 1_000);
	// A wait that ran to the cap held the whole window inside the command. Its
	// timer can fire a fraction of a millisecond early by this clock; that
	// fraction must not become a tail (it made the gate's teardown land AFTER
	// the answer of a command that had nothing early about it).
	assert.equal(windowLeft(outcome("cap"), performance.now() - 1_199.6), 0);
	assert.equal(windowLeft(outcome("quiet"), performance.now() - 5_000), 0);
});

test("the log line carries durations and counts, never a URL", () => {
	const line = describeSettle("click", 4, {
		reason: "navigation",
		navigationSeen: true,
		waitedMs: 305.4,
		navigationAtMs: 304.6,
		requests: 1,
		openRequests: 0,
		probed: true,
	});
	assert.equal(
		line,
		"[browser] settle tab=4 action=click outcome=navigation waited_ms=305 nav_ms=305 requests=1 open=0 probed=true",
	);
});

// ---- the page program --------------------------------------------------------

function page() {
	const dom = new JSDOM(
		"<!doctype html><html><body><p id=out>x</p></body></html>",
		{
			runScripts: "outside-only",
		},
	);
	const run = (quietMs, budgetMs) =>
		dom.window.eval(`(${SETTLE_QUIET_PAGE_SOURCE})(${quietMs}, ${budgetMs})`);
	return { dom, run, document: dom.window.document };
}
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("page: a still document is quiet after quietMs", async () => {
	const { run } = page();
	const started = performance.now();
	// Spread: the answer is an object of the page's realm, not this one.
	assert.deepEqual({ ...(await run(40, 1000)) }, { quiet: true, mutations: 0 });
	assert.ok(performance.now() - started >= 35);
});

test("page: a mutation restarts the window, and text and attribute changes count", async () => {
	const { run, document } = page();
	const started = performance.now();
	const asked = run(80, 2000);
	await pause(40);
	document.getElementById("out").firstChild.data = "y";
	await pause(40);
	document.getElementById("out").setAttribute("data-state", "busy");
	const answer = await asked;
	assert.equal(answer.quiet, true);
	assert.equal(answer.mutations, 2);
	assert.ok(
		performance.now() - started >= 150,
		"two restarts of an 80 ms window",
	);
});

test("page: a document that never goes quiet answers at its budget, not quiet", async () => {
	const { run, document } = page();
	const ticker = setInterval(() => {
		document.body.appendChild(document.createElement("i"));
	}, 10);
	try {
		const answer = await run(60, 200);
		assert.equal(answer.quiet, false);
		assert.ok(answer.mutations > 5);
	} finally {
		clearInterval(ticker);
	}
});

test("page: the agent pointer's own host node arriving on <html> is not page activity", async () => {
	const { run, document } = page();
	const asked = run(80, 2000);
	await pause(40);
	// What `presence.ts` attaches: an empty, aria-hidden manual popover.
	const host = document.createElement("div");
	host.setAttribute("aria-hidden", "true");
	host.setAttribute("popover", "manual");
	document.documentElement.appendChild(host);
	host.setAttribute("popover", "manual");
	const answer = await asked;
	assert.deepEqual({ ...answer }, { quiet: true, mutations: 0 });
	// `mutations: 0` IS the claim: the program restarts its window only for a
	// record it counts. (No wall-clock bound: 25 sessions share this machine.)
	// A page node added to <html> the same way IS activity.
	const again = run(40, 2000);
	await pause(10);
	document.documentElement.appendChild(document.createElement("div"));
	assert.equal((await again).mutations, 1);
});

// ---- what an action leaves armed after it answers ----------------------------

function tailsRig() {
	let now = 0;
	let seq = 0;
	const timers = new Map();
	const log = [];
	const tails = new ArmedTails({
		now: () => now,
		setTimer: (fn, ms) => {
			const id = ++seq;
			timers.set(id, { at: now + ms, fn });
			return () => timers.delete(id);
		},
		log: (line) => log.push(line),
	});
	const advance = async (ms) => {
		const end = now + ms;
		for (;;) {
			const due = [...timers.entries()]
				.filter(([, timer]) => timer.at <= end)
				.sort((a, b) => a[1].at - b[1].at)[0];
			if (!due) break;
			now = due[1].at;
			timers.delete(due[0]);
			due[1].fn();
			await Promise.resolve();
		}
		now = end;
		await new Promise((resolve) => setImmediate(resolve));
	};
	return { tails, advance, log };
}

test("tail: what an action armed stays armed past its answer, until the deadline", async () => {
	const { tails, advance } = tailsRig();
	const released = [];
	await tails.keep(1, 1_070, () => released.push("gate"));
	assert.equal(tails.armed(1), true);
	await advance(1_069);
	assert.deepEqual(released, [], "not a millisecond early");
	await advance(1);
	assert.deepEqual(released, ["gate"]);
	assert.equal(tails.armed(1), false);
});

test("tail: with no time left the release runs now", async () => {
	const { tails } = tailsRig();
	const released = [];
	await tails.keep(1, 0, () => released.push("gate"));
	assert.deepEqual(released, ["gate"]);
	assert.equal(tails.armed(1), false);
});

test("tail: the next acting command takes the tab over and waits for the teardown", async () => {
	const { tails, advance } = tailsRig();
	const order = [];
	let finishTeardown;
	await tails.keep(1, 1_000, async () => {
		order.push("teardown started");
		await new Promise((resolve) => {
			finishTeardown = resolve;
		});
		order.push("teardown finished");
	});
	await tails.keep(2, 1_000, () => order.push("another tab"));
	const taken = tails.takeOver(1).then(() => order.push("next command runs"));
	await Promise.resolve();
	assert.deepEqual(order, ["teardown started"]);
	finishTeardown();
	await taken;
	assert.deepEqual(order, [
		"teardown started",
		"teardown finished",
		"next command runs",
	]);
	// Its timer is gone with it, and another tab's tail is untouched.
	await advance(999);
	assert.deepEqual(order.slice(3), []);
	await advance(1);
	assert.deepEqual(order.slice(3), ["another tab"]);
});

test("tail: a take-over waits for a teardown the deadline already started", async () => {
	const { tails, advance } = tailsRig();
	const order = [];
	let finishTeardown;
	await tails.keep(1, 100, async () => {
		await new Promise((resolve) => {
			finishTeardown = resolve;
		});
		order.push("teardown finished");
	});
	await advance(100);
	const taken = tails.takeOver(1).then(() => order.push("next command runs"));
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(order, [], "still waiting on the teardown in flight");
	finishTeardown();
	await taken;
	assert.deepEqual(order, ["teardown finished", "next command runs"]);
});

test("tail: a reading command neither ends the window nor has a teardown land inside it", async () => {
	const { tails, advance } = tailsRig();
	const released = [];
	await tails.keep(1, 500, () => released.push("gate"));
	// A read that ends before the deadline: still armed, and the deadline holds.
	tails.enter(1);
	await advance(100);
	await tails.leave(1);
	assert.equal(tails.armed(1), true);
	// A read the deadline falls inside: held back until it leaves.
	tails.enter(1);
	await advance(600);
	assert.deepEqual(released, [], "no teardown in the middle of the read");
	await tails.leave(1);
	assert.deepEqual(released, ["gate"]);
	assert.equal(tails.armed(1), false);
});

test("tail: linger counts down for the gate to read and is one-shot", async () => {
	const { tails, advance } = tailsRig();
	assert.equal(tails.lingerMs(1), 0);
	tails.linger(1, 1_070);
	await advance(70);
	assert.equal(tails.lingerMs(1), 1_000);
	assert.equal(tails.lingerMs(2), 0, "per tab");
	await tails.takeOver(1);
	assert.equal(tails.lingerMs(1), 0, "the next command does not inherit it");
	tails.linger(1, 50);
	await advance(80);
	assert.equal(tails.lingerMs(1), 0);
	tails.linger(1, 100);
	tails.linger(1, -5);
	assert.equal(tails.lingerMs(1), 0);
});

test("tail: a teardown that throws is logged, never thrown at the command taking over", async () => {
	const { tails, log } = tailsRig();
	await tails.keep(1, 100, () => {
		throw new Error("view gone");
	});
	await tails.takeOver(1);
	assert.equal(log.length, 1);
	assert.match(log[0], TAIL_FAILURE);
});
