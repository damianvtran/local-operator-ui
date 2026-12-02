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
const RELEASE_FAILURE = /tab 1 failed: Error: view gone/;
const RESULT_CHECK_FAILED = /result check failed/;
const NO_SUCH_ELEMENT = /no such element/;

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
	ArmedWindows,
	ACTION_SETTLE_TIMING,
	NAV_START_GRACE_MS,
	QUIET_MS,
	SETTLE_CAP_MS,
	watchAction,
	withOriginGate,
	describeSettle,
	SETTLE_QUIET_PAGE_SOURCE,
} = await moduleAt(
	`export * from "./src/main/browser/actions/action-settle";
	 export { withOriginGate } from "./src/main/browser/actions/gate";
	 export * from "./src/main/browser/actions/armed-window";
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

// ---- the load a navigation started, and whether anything committed -----------

/** A wait whose navigation has started: what `click` holds when it asks
 * whether the load is over. */
async function navigating() {
	const contents = fakeContents(1, null, () => new Promise(() => {}));
	const handle = watchAction(contents);
	const waiting = handle.wait();
	startNavigation(contents);
	assert.equal((await waiting).reason, "navigation");
	return { contents, handle };
}

test("load: a navigation that never commits ends when the tab stops loading, and nothing navigated", async () => {
	// A link answered 204, or a response that became a download: Electron emits
	// neither did-finish-load nor did-fail-load for a navigation that did not
	// commit, and the old wait sat out its 10 s ceiling (review round 1, M2).
	const { contents, handle } = await navigating();
	const started = performance.now();
	const loaded = handle.loaded(10_000);
	setTimeout(() => contents.emit("did-stop-loading"), 15);
	assert.equal(await loaded, "stopped");
	assert.ok(performance.now() - started < 2_000, "not the 10 s ceiling");
	assert.equal(handle.committed(), false, "navigated must not be claimed");
	handle.dispose();
	for (const event of [
		"did-start-navigation",
		"did-navigate",
		"did-finish-load",
		"did-fail-load",
		"did-stop-loading",
		"destroyed",
	])
		assert.equal(contents.listenerCount(event), 0, event);
});

test("load: a page that arrives is committed, and ends at did-finish-load", async () => {
	const { contents, handle } = await navigating();
	const loaded = handle.loaded(10_000);
	contents.emit("did-navigate", {}, "https://example.test/next", 200, "OK");
	assert.equal(handle.committed(), true);
	contents.emit("did-finish-load");
	assert.equal(await loaded, "finished");
	// The tab going idle afterwards is not a second ending.
	contents.emit("did-stop-loading");
	assert.equal(await handle.loaded(10_000), "finished");
	handle.dispose();
});

test("load: the page being LEFT finishing its own load is not the new page arriving", async () => {
	// A click on a page whose images were still loading: the old document's
	// did-finish-load lands after the navigation started and before it commits.
	const { contents, handle } = await navigating();
	let ended = null;
	handle.loaded(10_000).then((end) => {
		ended = end;
	});
	contents.emit("did-finish-load");
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(ended, null, "a finish before the commit ends nothing");
	assert.equal(handle.committed(), false);
	contents.emit("did-navigate", {}, "https://example.test/next", 200, "OK");
	contents.emit("did-finish-load");
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(ended, "finished");
	handle.dispose();
});

test("load: an abort is not an end (the page superseded one navigation with another)", async () => {
	const { contents, handle } = await navigating();
	let ended = null;
	handle.loaded(10_000).then((end) => {
		ended = end;
	});
	contents.emit(
		"did-fail-load",
		{},
		-3,
		"ERR_ABORTED",
		"https://x.test/",
		true,
	);
	// A sub-frame's failure is not the tab's either.
	contents.emit(
		"did-fail-load",
		{},
		-105,
		"ERR_NAME",
		"https://x.test/",
		false,
	);
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(ended, null);
	contents.emit("did-fail-load", {}, -105, "ERR_NAME", "https://x.test/", true);
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(ended, "failed");
	handle.dispose();
});

test("load: one that already ended is not waited for, and a hung one ends at the ceiling", async () => {
	const { contents, handle } = await navigating();
	contents.emit("did-stop-loading");
	const started = performance.now();
	assert.equal(await handle.loaded(10_000), "stopped");
	assert.ok(performance.now() - started < 500);
	// A second navigation that never ends.
	startNavigation(contents);
	assert.equal(await handle.loaded(30), "timeout");
	startNavigation(contents);
	const closing = handle.loaded(10_000);
	contents.emit("destroyed");
	assert.equal(await closing, "destroyed");
	handle.dispose();
});

test("load: with no cross-document navigation there is nothing to wait for", async () => {
	const contents = fakeContents(1, null, () =>
		Promise.resolve({ quiet: true, mutations: 0 }),
	);
	const handle = watchAction(contents);
	// A same-document route change is committed as it is announced.
	startNavigation(contents, { inPlace: true });
	await handle.wait();
	assert.equal(await handle.loaded(10_000), "none");
	assert.equal(handle.committed(), true);
	// A stray did-stop-loading with nothing pending changes nothing.
	contents.emit("did-stop-loading");
	assert.equal(await handle.loaded(10_000), "none");
	handle.dispose();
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
		"[browser] settle tab=4 action=click outcome=navigation waited_ms=305 nav_ms=305 requests=1 open=0 probed=true load=none",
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

// ---- the protection window: a property of the tab and of time -----------------

function windowsRig() {
	let now = 0;
	let seq = 0;
	const timers = new Map();
	const log = [];
	const windows = new ArmedWindows({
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
			now = Math.max(now, due[1].at);
			timers.delete(due[0]);
			due[1].fn();
			await Promise.resolve();
		}
		now = end;
		await new Promise((resolve) => setImmediate(resolve));
	};
	const setNow = (value) => {
		now = value;
	};
	return { windows, advance, setNow, timers, log };
}

test("window: a dispatch opens it for 1200 ms, and a later one can only move the deadline later", async () => {
	const { windows, advance } = windowsRig();
	const released = [];
	assert.equal(windows.open(1), false);
	assert.equal(windows.leftMs(1), 0);
	windows.extend(1, 1_200);
	assert.equal(windows.open(1), true);
	assert.equal(windows.leftMs(1), 1_200);
	assert.equal(windows.open(2), false, "per tab");
	windows.onEnd(1, "gate", () => released.push("gate"));
	// A second click 130 ms later: armedUntil = max(1200, 130 + 1200).
	await advance(130);
	windows.extend(1, 1_200);
	assert.equal(windows.leftMs(1), 1_200);
	// A shorter or empty extension never pulls it in.
	windows.extend(1, 10);
	windows.extend(1, 0);
	windows.extend(1, -5);
	assert.equal(windows.leftMs(1), 1_200);
	// The first click's own deadline passes: still armed, by the second's.
	await advance(1_070);
	assert.deepEqual(released, [], "the first deadline is not the tab's");
	assert.equal(windows.leftMs(1), 130);
	await advance(129);
	assert.deepEqual(released, []);
	await advance(1);
	assert.deepEqual(released, ["gate"]);
});

test("window: it ends exactly at its deadline even when its timer is early or late", async () => {
	const { windows, advance, setNow, timers } = windowsRig();
	const released = [];
	windows.extend(1, 1_200);
	windows.onEnd(1, "gate", () => released.push("gate"));
	// The clock says it is over although no timer has fired: nothing is open.
	setNow(1_200);
	assert.equal(windows.open(1), false);
	assert.equal(windows.leftMs(1), 0);
	assert.equal(
		windows.onEnd(1, "late", () => released.push("late")),
		false,
		"nothing can be registered on a window that is over",
	);
	// A timer that fires EARLY by the clock re-arms for the remainder.
	setNow(0);
	windows.extend(2, 1_200);
	windows.onEnd(2, "gate", () => released.push("gate-2"));
	setNow(1_199.6);
	const [id, early] = [...timers.entries()].find(([, t]) => t.at === 1_200);
	timers.delete(id);
	early.fn();
	await Promise.resolve();
	assert.equal(released.includes("gate-2"), false, "0.4 ms early is not over");
	await advance(1);
	assert.equal(released.includes("gate-2"), true);
});

test("window: Take over and the tab closing end it at once, and wait for the release", async () => {
	const { windows, advance } = windowsRig();
	const order = [];
	let finishTeardown;
	windows.extend(1, 1_200);
	windows.extend(2, 1_200);
	windows.onEnd(1, "gate", async () => {
		order.push("teardown started");
		await new Promise((resolve) => {
			finishTeardown = resolve;
		});
		order.push("teardown finished");
	});
	windows.onEnd(2, "gate", () => order.push("another tab"));
	await advance(200);
	const ended = windows.end(1).then(() => order.push("ended"));
	await Promise.resolve();
	assert.equal(windows.open(1), false);
	assert.deepEqual(order, ["teardown started"]);
	finishTeardown();
	await ended;
	assert.deepEqual(order, ["teardown started", "teardown finished", "ended"]);
	// Its timer went with it; the other tab's window is untouched.
	await advance(999);
	assert.deepEqual(order.slice(3), []);
	await advance(1);
	assert.deepEqual(order.slice(3), ["another tab"]);
	// Ending a tab with no window is nothing.
	await windows.end(9);
});

test("window: one release per key, so a gate many commands joined is released once", async () => {
	const { windows, advance } = windowsRig();
	const released = [];
	windows.extend(1, 1_200);
	assert.equal(
		windows.onEnd(1, "gate", () => released.push("first")),
		true,
	);
	windows.onEnd(1, "gate", () => released.push("second"));
	windows.onEnd(1, "clipboard", () => released.push("clipboard"));
	await advance(1_200);
	assert.deepEqual(released.sort(), ["clipboard", "second"]);
});

test("window: a verb that must not run under it waits for its end, however it ends", async () => {
	const { windows, advance } = windowsRig();
	const order = [];
	await windows.ended(1);
	windows.extend(1, 1_200);
	windows.ended(1).then(() => order.push("download starts"));
	await advance(1_199);
	assert.deepEqual(order, []);
	await advance(1);
	assert.deepEqual(order, ["download starts"]);
	// And at once when a person takes the tab over.
	windows.extend(1, 1_200);
	windows.ended(1).then(() => order.push("upload starts"));
	await windows.end(1);
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(order, ["download starts", "upload starts"]);
});

test("window: a release that throws is logged, never thrown at whoever ended it", async () => {
	const { windows, log } = windowsRig();
	windows.extend(1, 1_200);
	windows.onEnd(1, "gate", () => {
		throw new Error("view gone");
	});
	await windows.end(1);
	assert.equal(log.length, 1);
	assert.match(log[0], RELEASE_FAILURE);
});

// ---- the per-hop gate under the window: one gate per tab, no gap ---------------

const APPROVED = "https://approved.example";
const FORBIDDEN = "https://forbidden.example/landed";

/**
 * The real gate over a recorded CDP pool and the real window registry on an
 * injected clock. `hold(method)` makes that CDP command hang until released,
 * which is how a `Fetch.disable` queued behind a slow read is modelled.
 */
function gateRig() {
	const clock = windowsRig();
	const calls = [];
	const hops = new Set();
	const holds = new Map();
	const restored = [];
	const state = { token: {}, url: `${APPROVED}/page` };
	const contents = {
		id: 70,
		getURL: () => state.url,
		isDestroyed: () => false,
	};
	const ctx = {
		cdp: {
			attachmentToken: () => state.token,
			subscribe: (_id, listener) => {
				hops.add(listener);
				return () => hops.delete(listener);
			},
			send: async (_contents, method, params = {}) => {
				calls.push({ method, params });
				if (holds.has(method)) await holds.get(method).promise;
				if (method === "Page.getFrameTree")
					return { frameTree: { frame: { id: "MAIN" } } };
				return {};
			},
		},
		registry: { byWebContents: () => ({ tabId: 1 }) },
		windows: clock.windows,
		log: () => {},
	};
	const hold = (method) => {
		let release;
		const promise = new Promise((resolve) => {
			release = resolve;
		});
		holds.set(method, { promise });
		return () => {
			holds.delete(method);
			release();
		};
	};
	/** The page asks for a main-frame document; returns what the gate answered. */
	const hop = async (url, requestId) => {
		for (const listener of hops)
			listener("Fetch.requestPaused", {
				requestId,
				frameId: "MAIN",
				request: { url },
			});
		await new Promise((resolve) => setImmediate(resolve));
		const verdicts = calls.filter(
			(call) =>
				call.params.requestId === requestId &&
				(call.method === "Fetch.failRequest" ||
					call.method === "Fetch.continueRequest"),
		);
		assert.ok(verdicts.length <= 1, "a paused hop is answered once");
		if (!verdicts.length) return "unanswered";
		return verdicts[0].method === "Fetch.failRequest" ? "refused" : "continued";
	};
	const fetchCalls = () =>
		calls
			.map((call) => call.method)
			.filter(
				(method) => method === "Fetch.enable" || method === "Fetch.disable",
			);
	/** One gated acting command: `dispatch` says whether it reached the page
	 * (which is what opens the window), `body` runs after the dispatch. */
	const act = (
		requester,
		{ dispatch = true, body = async () => "ok", tail = true } = {},
	) =>
		withOriginGate(
			ctx,
			{ webContents: contents },
			requester,
			(url) => url.origin === APPROVED,
			async () => {
				if (dispatch) clock.windows.extend(1, SETTLE_CAP_MS);
				return body();
			},
			tail ? { restore: (url) => restored.push(url) } : undefined,
		);
	return {
		...clock,
		ctx,
		calls,
		hops,
		hop,
		hold,
		fetchCalls,
		act,
		restored,
		state,
	};
}

test("gate: it stays armed past the answer and refuses a late hop until 1200 ms from the dispatch", async () => {
	const { act, hop, fetchCalls, hops, advance } = gateRig();
	assert.equal(await act("session:a"), "ok");
	assert.deepEqual(fetchCalls(), ["Fetch.enable"]);
	assert.equal(await hop(FORBIDDEN, "h300"), "refused");
	assert.equal(await hop(`${APPROVED}/next`, "ok300"), "continued");
	await advance(1_199);
	assert.equal(await hop(FORBIDDEN, "h1199"), "refused");
	assert.deepEqual(fetchCalls(), ["Fetch.enable"]);
	await advance(1);
	assert.deepEqual(fetchCalls(), ["Fetch.enable", "Fetch.disable"]);
	assert.equal(hops.size, 0);
});

test("gate: a second gated command JOINS the armed gate — Fetch is never off between them (review M1)", async () => {
	const { act, hop, calls, fetchCalls, hops, advance } = gateRig();
	await act("first");
	await advance(120);
	const before = calls.length;
	// The page's timer fires at every point of the second command's life: as it
	// arrives (before anything it awaits), while it runs, and after it answers.
	let during = null;
	const second = act("second", {
		body: async () => {
			during = await hop(FORBIDDEN, "during");
			return "ok";
		},
	});
	assert.equal(hops.size, 1, "armed in the turn the second command arrived");
	assert.equal(await hop(FORBIDDEN, "arriving"), "refused");
	await second;
	assert.equal(during, "refused");
	assert.equal(await hop(FORBIDDEN, "after"), "refused");
	// THE NO-GAP PROPERTY: joining sent nothing that arms or disarms. Not one
	// Fetch.disable, Fetch.enable, Page.enable or getFrameTree since the first arm.
	assert.deepEqual(
		calls
			.slice(before)
			.map((call) => call.method)
			.filter((method) => !method.startsWith("Fetch.failRequest")),
		[],
	);
	assert.deepEqual(fetchCalls(), ["Fetch.enable"]);
	// And the deadline is the LATER dispatch's: 120 + 1200.
	await advance(1_199);
	assert.deepEqual(fetchCalls(), ["Fetch.enable"]);
	assert.equal(await hop(FORBIDDEN, "late"), "refused");
	await advance(1);
	assert.deepEqual(fetchCalls(), ["Fetch.enable", "Fetch.disable"]);
});

test("gate: a command that fails after its dispatch leaves the gate armed; one that never dispatched leaves nothing (review B1, m5)", async () => {
	const { act, hop, fetchCalls, advance } = gateRig();
	// Reached the page, then failed (a result-side check, a refused selector on
	// a LATER command): the page's timer is still pending, so is the gate.
	await assert.rejects(
		act("failed-late", {
			body: async () => {
				throw new Error("result check failed");
			},
		}),
		RESULT_CHECK_FAILED,
	);
	assert.deepEqual(fetchCalls(), ["Fetch.enable"]);
	assert.equal(await hop(FORBIDDEN, "h"), "refused");
	await advance(1_200);
	assert.deepEqual(fetchCalls(), ["Fetch.enable", "Fetch.disable"]);
	// Never reached the page: no window, so nothing lingers behind the refusal.
	await assert.rejects(
		act("failed-early", {
			dispatch: false,
			body: async () => {
				throw new Error("no such element");
			},
		}),
		NO_SUCH_ELEMENT,
	);
	assert.deepEqual(fetchCalls().slice(2), ["Fetch.enable", "Fetch.disable"]);
});

test("gate: a refused command inside another's window does not end it (review B1)", async () => {
	const { act, hop, fetchCalls } = gateRig();
	await act("click");
	await assert.rejects(
		act("click #nope", {
			dispatch: false,
			tail: true,
			body: async () => {
				throw new Error("element_not_found");
			},
		}),
	);
	assert.deepEqual(fetchCalls(), ["Fetch.enable"]);
	assert.equal(await hop(FORBIDDEN, "h"), "refused");
});

test("gate: the deadline is exact — past it nothing is refused, even with the disable still queued (review m2)", async () => {
	const { act, hop, hold, fetchCalls, setNow, advance } = gateRig();
	await act("click");
	// The clock passes the deadline while the timer is late (a slow read holds
	// the event loop's attention): the gate is still subscribed and decides
	// nothing.
	setNow(1_200);
	assert.equal(await hop(FORBIDDEN, "person-typed-url"), "continued");
	// And while the Fetch.disable itself is in flight behind a slow command.
	const releaseDisable = hold("Fetch.disable");
	await advance(1);
	assert.deepEqual(fetchCalls(), ["Fetch.enable", "Fetch.disable"]);
	assert.equal(await hop(FORBIDDEN, "during-disable"), "continued");
	releaseDisable();
});

test("gate: a command arriving while the gate is coming down waits, then arms its own", async () => {
	const { act, hop, hold, fetchCalls, advance } = gateRig();
	await act("click");
	const releaseDisable = hold("Fetch.disable");
	await advance(1_200);
	const next = act("next");
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(fetchCalls(), ["Fetch.enable", "Fetch.disable"]);
	releaseDisable();
	await next;
	assert.deepEqual(fetchCalls(), [
		"Fetch.enable",
		"Fetch.disable",
		"Fetch.enable",
	]);
	assert.equal(await hop(FORBIDDEN, "h"), "refused");
});

test("gate: Take over ends the window at once and the person's navigation is not refused (review m3)", async () => {
	const { act, hop, fetchCalls, windows, advance } = gateRig();
	await act("click");
	await advance(200);
	await windows.end(1);
	assert.deepEqual(fetchCalls(), ["Fetch.enable", "Fetch.disable"]);
	await advance(300);
	// Nothing is subscribed any more: the hop is never paused at all.
	assert.equal(await hop(FORBIDDEN, "person-link"), "unanswered");
});

test("gate: a hop refused in the tail puts the tab back on the page it was leaving, once (review m1)", async () => {
	const { act, hop, restored } = gateRig();
	await act("click");
	assert.equal(await hop(FORBIDDEN, "h1"), "refused");
	assert.deepEqual(restored, [`${APPROVED}/page`]);
	// The restore's own load is a hop like any other, and is admitted.
	assert.equal(await hop(`${APPROVED}/page`, "reload"), "continued");
	// A page that hops again as soon as it is back is refused, not reloaded
	// again: the window must not become a reload loop.
	assert.equal(await hop(FORBIDDEN, "h2"), "refused");
	assert.deepEqual(restored, [`${APPROVED}/page`]);
	// A tail whose tab is ALREADY at a URL its closure does not admit has
	// nothing to go back to.
	const other = gateRig();
	await other.act("click");
	other.state.url = "https://elsewhere.example/";
	assert.equal(await other.hop(FORBIDDEN, "h"), "refused");
	assert.deepEqual(other.restored, []);
});

test("gate: a hop refused while a command is in flight is that command's to report, and is not restored by the tail", async () => {
	const { act, hop, restored } = gateRig();
	await act("click");
	await assert.rejects(
		act("press", {
			body: async () => {
				assert.equal(await hop(FORBIDDEN, "h"), "refused");
				throw new Error("net::ERR_BLOCKED_BY_CLIENT");
			},
		}),
		{ code: "origin_not_allowed" },
	);
	assert.deepEqual(restored, []);
});

test("gate: one whose debugger attachment is gone is not joined — a new one is armed", async () => {
	const { act, hop, fetchCalls, state, hops } = gateRig();
	await act("click");
	// DevTools took the tab, or the pool re-attached: Fetch went with the session.
	state.token = {};
	await act("next");
	assert.deepEqual(fetchCalls(), ["Fetch.enable", "Fetch.enable"]);
	assert.equal(hops.size, 1);
	assert.equal(await hop(FORBIDDEN, "h"), "refused");
});
