import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { build } from "esbuild";

const bundle = await build({
	stdin: {
		contents:
			'export * from "./src/main/browser/registry"; export * from "./src/main/browser/view-presentation";',
		resolveDir: process.cwd(),
	},
	bundle: true,
	platform: "node",
	format: "esm",
	write: false,
});
const { TabRegistry, setBrowserViewPresented } = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

function parentOf(...children) {
	const calls = [];
	return {
		children,
		calls,
		addChildView(view) {
			calls.push(["add", view]);
			children.push(view);
		},
		removeChildView(view) {
			calls.push(["remove", view]);
			const i = children.indexOf(view);
			if (i >= 0) children.splice(i, 1);
		},
	};
}

test("unpresented views leave the native parent, and repeated passes never reorder siblings", () => {
	const view = { id: 1 };
	const overlay = { id: 2 };
	const parent = parentOf(view, overlay);
	setBrowserViewPresented(parent, view, true);
	assert.deepEqual(
		parent.children,
		[view, overlay],
		"presentation does not re-add an attached page over its overlay",
	);
	assert.equal(parent.calls.length, 0);
	setBrowserViewPresented(parent, view, false);
	assert.deepEqual(
		parent.children,
		[overlay],
		"hidden page cannot remain a native sibling that navigation can focus",
	);
	setBrowserViewPresented(parent, view, false);
	assert.equal(parent.calls.length, 1);
	setBrowserViewPresented(parent, view, true);
	assert.equal(
		parent.children.at(-1),
		view,
		"explicit presentation reuses the same view",
	);
	assert.equal(parent.calls.length, 2);
});

test("the shipped window callback cannot interrupt multi-tab teardown after window destruction", async () => {
	// Execute the REAL index.ts binding, not a copied callback that could stay
	// green while the production closure still reads a destroyed native object.
	const source = readFileSync("src/main/browser/index.ts", "utf8");
	const registryStart = source.indexOf("const registry = new TabRegistry(");
	const start = source.indexOf("\t\t\t(view, presented) => {", registryStart);
	// The callback's own closing brace, not the constructor's: the live composite
	// added a later argument (`onBeforeLayout`) after this one.
	const close = "\n\t\t\t},";
	const end = source.indexOf(close, start) + close.length;
	assert.ok(
		registryStart >= 0 && start > registryStart && end > start,
		"native presentation binding exists",
	);
	const callback = source.slice(start, end).trim();
	assert.equal(callback.at(-1), ",");
	const binding = await build({
		stdin: {
			contents: `export const bind=(options,setBrowserViewPresented,throttleKeeper,cdp)=>(${callback.slice(0, -1)});`,
			loader: "ts",
			resolveDir: process.cwd(),
		},
		bundle: true,
		platform: "node",
		format: "esm",
		write: false,
	});
	const { bind } = await import(
		`data:text/javascript;base64,${Buffer.from(binding.outputFiles[0].text).toString("base64")}`
	);
	const parent = parentOf();
	let destroyed = false;
	let next = 1;
	const released = [];
	const keeperCalls = [];
	const cdpCalls = [];
	const throttleKeeper = {
		setPresented: (wc, presented) => keeperCalls.push([wc.id, presented]),
	};
	const cdp = {
		reconcileFocusEmulation: (wc, presented) =>
			cdpCalls.push([wc.id, presented]),
	};
	const window = {
		isDestroyed: () => destroyed,
		get contentView() {
			if (destroyed) throw Error("Object has been destroyed");
			return parent;
		},
	};
	const registry = new TabRegistry(
		() => ({
			webContents: {
				id: next++,
				isDestroyed: () => false,
				getURL: () => "about:blank",
				getTitle: () => "",
				close() {},
			},
			setBounds() {},
			setVisible() {},
		}),
		(_id, wc) => released.push(wc),
		() => {},
		() => {},
		bind({ window }, setBrowserViewPresented, throttleKeeper, cdp),
	);
	registry.create({ owner: "user" });
	registry.create({ owner: "user" });
	registry.setContentRect({ x: 0, y: 0, width: 800, height: 600 });
	assert.ok(
		keeperCalls.length > 0,
		"callback calls throttleKeeper.setPresented",
	);
	assert.ok(cdpCalls.length > 0, "callback calls cdp.reconcileFocusEmulation");
	assert.equal(
		keeperCalls.length,
		cdpCalls.length,
		"keeper and focus-emulation reconciliation run on every presentation pass",
	);
	assert.ok(
		keeperCalls.some(([, p]) => p === true) &&
			cdpCalls.some(([, p]) => p === true),
		"presented tab passes presented=true to both keeper and cdp",
	);
	destroyed = true;
	assert.doesNotThrow(() => registry.destroyAll());
	assert.equal(registry.count(), 0);
	assert.equal(
		released.length,
		2,
		"every WebContents release survives a destroyed native window",
	);
});

test("real registry presentation controls parent membership across tabs, overlays and route exit", () => {
	const parent = parentOf();
	let next = 1;
	const registry = new TabRegistry(
		() => {
			const view = {
				webContents: {
					id: next++,
					isDestroyed: () => false,
					getURL: () => "about:blank",
					getTitle: () => "",
					close() {},
				},
				setBounds(bounds) {
					this.bounds = bounds;
				},
				setVisible(visible) {
					this.visible = visible;
				},
			};
			// Factory's required first-size/first-hide sequence is independent of the
			// registry's later layout callback; mimic the real sized then detached view.
			parent.addChildView(view);
			view.setBounds({ x: 0, y: 0, width: 1280, height: 720 });
			view.setVisible(false);
			setBrowserViewPresented(parent, view, false);
			return view;
		},
		(_id, wc) => {
			const view = parent.children.find((v) => v.webContents.id === wc);
			if (view) setBrowserViewPresented(parent, view, false);
		},
		() => {},
		() => {},
		(view, presented) => setBrowserViewPresented(parent, view, presented),
	);
	const user = registry.create({ owner: "user" });
	registry.setContentRect({ x: 10, y: 20, width: 800, height: 600 });
	assert.deepEqual(
		parent.children,
		[user.view],
		"visible active tab attaches through shipped registry callback",
	);
	const background = registry.create({
		owner: "agent",
		sessionId: "focus-test",
	});
	assert.deepEqual(
		parent.children,
		[user.view],
		"agent creation never adds a hidden native sibling",
	);
	registry.setViewVisible(false);
	assert.deepEqual(
		parent.children,
		[],
		"an application overlay parks every page",
	);
	registry.setViewVisible(true);
	assert.deepEqual(parent.children, [user.view]);
	registry.activate(background.tabId);
	assert.deepEqual(parent.children, [background.view]);
	registry.setContentRect(null);
	assert.deepEqual(
		parent.children,
		[],
		"route exit detaches the active tab too",
	);
	assert.deepEqual(background.view.bounds, {
		x: 0,
		y: 0,
		width: 1280,
		height: 720,
	});
	registry.setContentRect({ x: 0, y: 0, width: 900, height: 700 });
	assert.deepEqual(
		parent.children,
		[background.view],
		"returning to browser reuses same view/WebContents",
	);
	registry.destroyAll();
	assert.deepEqual(parent.children, []);
});

// ---------------------------------------------------------------------------
// BackgroundThrottleKeeper (lease-based background throttling & wake pulse;
// presentation itself stays hidden + detached via setBrowserViewPresented).
// ---------------------------------------------------------------------------

const throttleKeeperBundle = await build({
	stdin: {
		contents:
			'export { BackgroundThrottleKeeper, DEFAULT_IDLE_GRACE_MS, DEFAULT_WAKE_PULSE_TIMEOUT_MS } from "./src/main/browser/view-presentation";',
		resolveDir: process.cwd(),
	},
	bundle: true,
	platform: "node",
	format: "esm",
	write: false,
});
const {
	BackgroundThrottleKeeper,
	DEFAULT_IDLE_GRACE_MS,
	DEFAULT_WAKE_PULSE_TIMEOUT_MS,
} = await import(
	`data:text/javascript;base64,${Buffer.from(throttleKeeperBundle.outputFiles[0].text).toString("base64")}`
);
const { EventEmitter } = await import("node:events");

let nextFakeThrottleId = 100;

class FakeThrottleContents extends EventEmitter {
	constructor(options = {}) {
		super();
		this.id = options.id ?? nextFakeThrottleId++;
		this.url = options.url ?? "https://app.example/";
		this.destroyed = false;
		this.throttlingCalls = [];
		this.beginFrameCalls = [];
		this.endFrameCalls = 0;
		this.frameCb = null;
		this.frameTimer = null;
		this.autoFrameMode = options.autoFrameMode ?? "async"; // "async" | "sync" | "manual" | "throw"
	}

	isDestroyed() {
		return this.destroyed;
	}

	getURL() {
		return this.url;
	}

	setBackgroundThrottling(throttling) {
		this.throttlingCalls.push(throttling);
	}

	beginFrameSubscription(onlyDirty, cb) {
		this.beginFrameCalls.push(onlyDirty);
		if (this.autoFrameMode === "throw") {
			throw new Error("beginFrameSubscription unavailable");
		}
		this.frameCb = cb;
		if (this.autoFrameMode === "sync") {
			cb({ isEmpty: () => false });
		} else if (this.autoFrameMode === "async") {
			if (this.frameTimer !== null) clearTimeout(this.frameTimer);
			this.frameTimer = setTimeout(() => {
				this.frameTimer = null;
				if (this.frameCb === cb) cb({ isEmpty: () => false });
			}, 5);
		}
	}

	endFrameSubscription() {
		this.endFrameCalls += 1;
		if (this.frameTimer !== null) {
			clearTimeout(this.frameTimer);
			this.frameTimer = null;
		}
		this.frameCb = null;
	}

	deliverFrame() {
		this.frameCb?.({ isEmpty: () => false });
	}

	destroy() {
		this.destroyed = true;
		this.emit("destroyed");
	}
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tickMacrotask = () => sleep(15);

test("BackgroundThrottleKeeper exports expected default grace and wake pulse timeouts", () => {
	assert.equal(DEFAULT_IDLE_GRACE_MS, 15_000);
	assert.equal(DEFAULT_WAKE_PULSE_TIMEOUT_MS, 150);
});

test("BackgroundThrottleKeeper keeps user/restored (ineligible) tabs background-dead, never toggles throttling, and ignores acquire, touch, poke, and navigation", async () => {
	const wakes = [];
	const keeper = new BackgroundThrottleKeeper({
		defaultBackgroundThrottling: true,
		idleGraceMs: 30,
		onWake: (wc) => {
			wakes.push(wc.id);
			return true;
		},
	});
	const contents = new FakeThrottleContents();
	keeper.attach(contents, { eligible: false });
	keeper.setPresented(contents, false);
	assert.deepEqual(
		contents.throttlingCalls,
		[false],
		"unpresented views stay non-throttled so Page Visibility never flips to hidden",
	);
	assert.equal(keeper.isBackgroundLive(contents), false);
	assert.equal(keeper.isBackgroundLiveById(contents.id), false);

	// acquire and touch are no-ops on ineligible tabs.
	contents.throttlingCalls.length = 0;
	const release = await keeper.acquire(contents);
	assert.equal(typeof release, "function");
	release();
	keeper.touch(contents);
	keeper.poke(contents);
	for (const event of [
		"did-finish-load",
		"did-navigate",
		"did-navigate-in-page",
	]) {
		contents.emit(event);
	}
	await tickMacrotask();
	assert.deepEqual(
		contents.throttlingCalls,
		[],
		"user/restored tab never unthrottles while unpresented",
	);
	assert.deepEqual(wakes, []);
	assert.equal(contents.beginFrameCalls.length, 0);
	keeper.dispose();
});

test("BackgroundThrottleKeeper lease wakes eligible agent tab, serves hot path within grace, quiesces on idle, and revives on next acquire", async () => {
	const events = [];
	const keeper = new BackgroundThrottleKeeper({
		defaultBackgroundThrottling: true,
		idleGraceMs: 40,
		wakePulseTimeoutMs: 60,
		onWake: async (wc) => {
			events.push(`wake:${wc.id}`);
			await sleep(10);
			return true;
		},
		onQuiesce: (wc) => {
			events.push(`quiesce:${wc.id}`);
			// Quiescing must NEVER re-enable throttling: that would flip Page
			// Visibility to hidden and fire visibilitychange on the page.
			assert.equal(
				wc.throttlingCalls.at(-1),
				false,
				"quiesce leaves backgroundThrottling false",
			);
		},
	});
	const contents = new FakeThrottleContents();
	keeper.attach(contents, { eligible: true });
	keeper.setPresented(contents, false);
	assert.deepEqual(contents.throttlingCalls, [false]);
	assert.equal(keeper.isBackgroundLive(contents), false);

	// Concurrent acquires coalesce onto a single wake + single wake pulse.
	contents.throttlingCalls.length = 0;
	const [relA, relB] = await Promise.all([
		keeper.acquire(contents),
		keeper.acquire(contents),
	]);
	assert.deepEqual(contents.throttlingCalls, [false]);
	assert.deepEqual(events, [`wake:${contents.id}`]);
	assert.deepEqual(contents.beginFrameCalls, [true]);
	assert.equal(contents.endFrameCalls, 1);
	assert.equal(keeper.isBackgroundLive(contents), true);
	assert.equal(keeper.isBackgroundLiveById(contents.id), true);

	// Releasing only one of two holds keeps tab live past idleGraceMs.
	relA();
	relA(); // idempotent
	await sleep(60);
	assert.equal(
		keeper.isBackgroundLive(contents),
		true,
		"remaining active hold blocks idle quiesce",
	);

	// Releasing final hold enters grace window; a hot acquire within grace costs
	// no new wake or frame pulse.
	relB();
	await sleep(15);
	assert.equal(keeper.isBackgroundLive(contents), true);
	const relC = await keeper.acquire(contents);
	assert.deepEqual(events, [`wake:${contents.id}`]);
	assert.equal(contents.beginFrameCalls.length, 1);
	relC();

	// Wait out idleGraceMs -> quiesces with onQuiesce before throttling=true.
	await sleep(75);
	assert.equal(keeper.isBackgroundLive(contents), false);
	assert.equal(keeper.isBackgroundLiveById(contents.id), false);
	assert.deepEqual(events, [`wake:${contents.id}`, `quiesce:${contents.id}`]);
	assert.equal(
		contents.throttlingCalls.at(-1),
		false,
		"quiesce keeps non-throttled Page Visibility",
	);

	// Next acquire revives cleanly with fresh onWake + 1-shot pulse.
	const relD = await keeper.acquire(contents);
	assert.equal(keeper.isBackgroundLive(contents), true);
	assert.deepEqual(events, [
		`wake:${contents.id}`,
		`quiesce:${contents.id}`,
		`wake:${contents.id}`,
	]);
	assert.equal(contents.beginFrameCalls.length, 2);
	assert.equal(contents.endFrameCalls, 2);
	relD();
	keeper.dispose();
});

test("BackgroundThrottleKeeper defers navigation pokes only while background-live and ignores navigation on quiesced tabs", async () => {
	const keeper = new BackgroundThrottleKeeper({
		defaultBackgroundThrottling: true,
		idleGraceMs: 40,
	});
	const contents = new FakeThrottleContents({ autoFrameMode: "sync" });
	keeper.attach(contents, { eligible: true });
	keeper.setPresented(contents, false);
	assert.deepEqual(contents.throttlingCalls, [false]);

	// Quiesced tab: navigation events and poke() must NOT unthrottle.
	contents.throttlingCalls.length = 0;
	for (const event of [
		"did-finish-load",
		"did-navigate",
		"did-navigate-in-page",
	]) {
		contents.emit(event);
	}
	keeper.poke(contents);
	await tickMacrotask();
	assert.deepEqual(
		contents.throttlingCalls,
		[],
		"navigation on a quiesced tab makes no throttling call",
	);

	// Acquire lease -> now background-live: navigation events defer re-apply.
	const release = await keeper.acquire(contents);
	for (const event of [
		"did-finish-load",
		"did-navigate",
		"did-navigate-in-page",
	]) {
		contents.throttlingCalls.length = 0;
		contents.emit(event);
		assert.deepEqual(
			contents.throttlingCalls,
			[],
			`${event} must defer past Chromium's throttle reset (not synchronous)`,
		);
		await tickMacrotask();
		assert.deepEqual(
			contents.throttlingCalls,
			[false],
			`${event} re-applies non-throttling in deferred macrotask while background-live`,
		);
	}

	// Burst coalesces into one deferred poke.
	contents.throttlingCalls.length = 0;
	contents.emit("did-finish-load");
	contents.emit("did-navigate");
	contents.emit("did-navigate-in-page");
	keeper.poke(contents);
	await tickMacrotask();
	assert.deepEqual(contents.throttlingCalls, [false]);

	release();
	await sleep(70);
	assert.equal(keeper.isBackgroundLive(contents), false);
	contents.throttlingCalls.length = 0;
	contents.emit("did-navigate-in-page");
	await tickMacrotask();
	assert.deepEqual(
		contents.throttlingCalls,
		[],
		"post-quiesce navigation makes no throttling call (state stays non-throttled)",
	);
	keeper.dispose();
});

test("BackgroundThrottleKeeper never re-enables throttling on present or unpresent and handles activeHolds across presentation changes", async () => {
	for (const defaultBackgroundThrottling of [true, false]) {
		const keeper = new BackgroundThrottleKeeper({
			defaultBackgroundThrottling,
			idleGraceMs: 40,
		});
		const contents = new FakeThrottleContents({ autoFrameMode: "sync" });
		keeper.attach(contents, { eligible: true });
		keeper.setPresented(contents, false);

		// Present keeps throttling false and cancels pending pokes.
		const rel = await keeper.acquire(contents);
		contents.throttlingCalls.length = 0;
		contents.emit("did-navigate-in-page");
		keeper.setPresented(contents, true);
		await tickMacrotask();
		assert.deepEqual(contents.throttlingCalls, [false]);
		assert.equal(keeper.isBackgroundLive(contents), false);
		rel();

		// Presenting then switching away WITHOUT active holds immediately quiesces.
		contents.throttlingCalls.length = 0;
		keeper.setPresented(contents, false);
		assert.deepEqual(contents.throttlingCalls, [false]);
		assert.equal(keeper.isBackgroundLive(contents), false);

		// Presenting, acquiring a hold (0 ms, no wake/pulse), then switching away
		// WITH activeHolds > 0 seamlessly transitions to background-live without pulse.
		keeper.setPresented(contents, true);
		contents.throttlingCalls.length = 0;
		const midActionRelease = await keeper.acquire(contents);
		assert.deepEqual(contents.throttlingCalls, []);
		const pulsesBefore = contents.beginFrameCalls.length;
		keeper.setPresented(contents, false);
		assert.equal(keeper.isBackgroundLive(contents), true);
		assert.equal(contents.beginFrameCalls.length, pulsesBefore);
		assert.deepEqual(contents.throttlingCalls, [false]);
		await tickMacrotask();
		assert.deepEqual(
			contents.throttlingCalls,
			[false, false],
			"deferred poke ran after switching away mid-hold",
		);

		// Redundant setPresented(false) from an unrelated layout pass while
		// already unpresented & live must not disrupt active hold or grace timer.
		contents.throttlingCalls.length = 0;
		keeper.setPresented(contents, false);
		assert.equal(keeper.isBackgroundLive(contents), true);
		assert.deepEqual(contents.throttlingCalls, []);

		midActionRelease();
		// Redundant setPresented(false) during grace window must also preserve grace.
		keeper.setPresented(contents, false);
		assert.equal(keeper.isBackgroundLive(contents), true);
		await sleep(70);
		assert.equal(keeper.isBackgroundLive(contents), false);
		assert.equal(
			contents.throttlingCalls.includes(true),
			false,
			"quiesce never re-enables throttling",
		);
		keeper.dispose();
	}
});

test("BackgroundThrottleKeeper setEligible(false) immediately quiesces and setEligible(true) stays quiesced until next lease", async () => {
	const quiesced = [];
	const woken = [];
	const keeper = new BackgroundThrottleKeeper({
		defaultBackgroundThrottling: true,
		idleGraceMs: 200,
		onWake: (wc) => {
			woken.push(wc.id);
			return true;
		},
		onQuiesce: (wc) => quiesced.push(wc.id),
	});
	const contents = new FakeThrottleContents({ autoFrameMode: "sync" });
	keeper.attach(contents, { eligible: true });
	keeper.setPresented(contents, false);

	const rel = await keeper.acquire(contents);
	assert.equal(keeper.isBackgroundLive(contents), true);
	contents.throttlingCalls.length = 0;

	keeper.setEligible(contents, false);
	assert.equal(keeper.isBackgroundLive(contents), false);
	assert.deepEqual(quiesced, [contents.id]);
	assert.deepEqual(contents.throttlingCalls, []);
	rel();

	// Re-enabling eligibility does not eagerly wake.
	contents.throttlingCalls.length = 0;
	keeper.setEligible(contents, true);
	assert.equal(keeper.isBackgroundLive(contents), false);
	assert.deepEqual(contents.throttlingCalls, []);
	assert.equal(woken.length, 1);

	// Touch wakes for one grace window.
	keeper.touch(contents);
	await tickMacrotask();
	assert.equal(keeper.isBackgroundLive(contents), true);
	assert.equal(woken.length, 2);
	keeper.dispose();
});

test("BackgroundThrottleKeeper respects CompositeBridge non-clobber guard before and mid-pulse", async () => {
	let composited = true;
	const keeper = new BackgroundThrottleKeeper({
		defaultBackgroundThrottling: true,
		idleGraceMs: 100,
		wakePulseTimeoutMs: 40,
		isComposited: () => composited,
	});
	const contents = new FakeThrottleContents({ autoFrameMode: "manual" });
	keeper.attach(contents, { eligible: true });
	keeper.setPresented(contents, false);

	// Already composited before wake -> never starts or ends a frame subscription.
	const rel1 = await keeper.acquire(contents);
	assert.equal(contents.beginFrameCalls.length, 0);
	assert.equal(contents.endFrameCalls, 0);
	rel1();
	keeper.setEligible(contents, false);
	keeper.setEligible(contents, true);

	// Not composited at wake start, then CompositeBridge takes over mid-pulse ->
	// pulse completion/timeout/cancel MUST NOT call endFrameSubscription.
	composited = false;
	const acquirePromise = keeper.acquire(contents);
	await sleep(5);
	assert.equal(contents.beginFrameCalls.length, 1);
	composited = true;
	contents.deliverFrame();
	const rel2 = await acquirePromise;
	assert.equal(
		contents.endFrameCalls,
		0,
		"must not end CompositeBridge's subscription when composited became true mid-pulse",
	);
	rel2();
	keeper.dispose();
});

test("BackgroundThrottleKeeper skips wake pulse for blank URL or unarmed focus and completes via pulseIfNeededById", async () => {
	let focusArmed = false;
	const keeper = new BackgroundThrottleKeeper({
		defaultBackgroundThrottling: true,
		idleGraceMs: 200,
		wakePulseTimeoutMs: 60,
		onWake: () => focusArmed,
	});
	const contents = new FakeThrottleContents({
		url: "",
		autoFrameMode: "sync",
	});
	keeper.attach(contents, { eligible: true });
	keeper.setPresented(contents, false);

	// Lazy attach: onWake returns false AND url is "" -> no pulse yet.
	const rel = await keeper.acquire(contents);
	assert.equal(keeper.isBackgroundLive(contents), true);
	assert.equal(contents.beginFrameCalls.length, 0);

	// Even if pulseIfNeeded runs while url is still "", it skips and preserves needsWakePulse.
	await keeper.pulseIfNeededById(contents.id);
	assert.equal(contents.beginFrameCalls.length, 0);

	// Once cdp.attach loads about:blank and arms focus emulation, pulseIfNeededById pulses once.
	contents.url = "about:blank";
	focusArmed = true;
	await keeper.pulseIfNeededById(contents.id);
	assert.deepEqual(contents.beginFrameCalls, [true]);
	assert.equal(contents.endFrameCalls, 1);

	// Second call is a no-op since needsWakePulse is now false.
	await keeper.pulseIfNeededById(contents.id);
	assert.equal(contents.beginFrameCalls.length, 1);

	// Quiesced or presented tab ignores pulseIfNeeded.
	keeper.setPresented(contents, true);
	await keeper.pulseIfNeeded(contents);
	assert.equal(contents.beginFrameCalls.length, 1);
	rel();
	keeper.dispose();
});

test("BackgroundThrottleKeeper wake pulse handles timeout, beginFrameSubscription throw, and mid-pulse cancel/dispose cleanly", async () => {
	// 1. Timeout clears subscription cleanly and marks pulsed so later pulseIfNeeded is a no-op.
	const keeper = new BackgroundThrottleKeeper({
		defaultBackgroundThrottling: true,
		idleGraceMs: 200,
		wakePulseTimeoutMs: 25,
	});
	const stalled = new FakeThrottleContents({ autoFrameMode: "manual" });
	keeper.attach(stalled, { eligible: true });
	keeper.setPresented(stalled, false);
	// `wakePulseTimeoutMs` is intentionally unref'd so production teardown never
	// hangs on a stalled pulse; hold a bounded ref'd timer in this unit test so
	// Node's event loop stays open long enough to observe the unref'd timeout.
	const keepAlive = setTimeout(() => {}, 250);
	let relStalled;
	try {
		relStalled = await keeper.acquire(stalled);
	} finally {
		clearTimeout(keepAlive);
	}
	assert.equal(stalled.beginFrameCalls.length, 1);
	assert.equal(stalled.endFrameCalls, 1);
	await keeper.pulseIfNeeded(stalled);
	assert.equal(stalled.beginFrameCalls.length, 1);
	relStalled();

	// 2. Throwing beginFrameSubscription resolves cleanly without calling endFrameSubscription.
	const throwing = new FakeThrottleContents({ autoFrameMode: "throw" });
	keeper.attach(throwing, { eligible: true });
	keeper.setPresented(throwing, false);
	const relThrow = await keeper.acquire(throwing);
	assert.equal(throwing.beginFrameCalls.length, 1);
	assert.equal(throwing.endFrameCalls, 0);
	relThrow();

	// 3. Mid-pulse dispose cancels timer and ends subscription without hanging acquire().
	const cancelling = new FakeThrottleContents({ autoFrameMode: "manual" });
	keeper.attach(cancelling, { eligible: true });
	keeper.setPresented(cancelling, false);
	const pending = keeper.acquire(cancelling);
	await sleep(5);
	assert.equal(cancelling.beginFrameCalls.length, 1);
	keeper.dispose();
	const relCancelled = await pending;
	assert.equal(cancelling.endFrameCalls, 1);
	relCancelled();
});

test("BackgroundThrottleKeeper attach is idempotent and forget/dispose clean listeners, timers, and destroyed views", async () => {
	const keeper = new BackgroundThrottleKeeper({
		defaultBackgroundThrottling: true,
		idleGraceMs: 40,
	});
	const first = new FakeThrottleContents({ autoFrameMode: "sync" });
	keeper.attach(first, { eligible: true });
	keeper.attach(first);
	keeper.attach(first, { eligible: true });
	for (const ev of [
		"did-finish-load",
		"did-navigate",
		"did-navigate-in-page",
	]) {
		assert.equal(first.listenerCount(ev), 1, `${ev} listener count`);
	}

	keeper.setPresented(first, false);
	const rel = await keeper.acquire(first);
	first.emit("did-navigate-in-page");
	keeper.forget(first);
	keeper.forget(first); // idempotent
	rel();
	assert.equal(keeper.isBackgroundLiveById(first.id), false);
	for (const ev of [
		"did-finish-load",
		"did-navigate",
		"did-navigate-in-page",
	]) {
		assert.equal(first.listenerCount(ev), 0);
	}
	first.throttlingCalls.length = 0;
	first.emit("did-finish-load");
	await tickMacrotask();
	assert.deepEqual(first.throttlingCalls, []);

	// Destroyed contents never get setBackgroundThrottling calls.
	const dead = new FakeThrottleContents();
	keeper.attach(dead, { eligible: true });
	keeper.setPresented(dead, false);
	dead.throttlingCalls.length = 0;
	dead.destroy();
	keeper.setPresented(dead, false);
	keeper.setPresented(dead, true);
	const deadRel = await keeper.acquire(dead);
	deadRel();
	dead.emit("did-finish-load");
	keeper.poke(dead);
	await tickMacrotask();
	assert.deepEqual(dead.throttlingCalls, []);
	assert.doesNotThrow(() => keeper.forget(dead));

	// Even without removeListener, internal membership guard keeps forgotten view inert.
	const noRemove = new FakeThrottleContents({ autoFrameMode: "sync" });
	noRemove.removeListener = undefined;
	keeper.attach(noRemove, { eligible: true });
	keeper.setPresented(noRemove, false);
	const noRemRel = await keeper.acquire(noRemove);
	keeper.poke(noRemove);
	keeper.forget(noRemove);
	noRemRel();
	noRemove.throttlingCalls.length = 0;
	noRemove.emit("did-finish-load");
	await tickMacrotask();
	assert.deepEqual(noRemove.throttlingCalls, []);
	keeper.dispose();
});
