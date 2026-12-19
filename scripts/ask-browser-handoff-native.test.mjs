/**
 * Unit tests for the block runner of the hosted Ask browser-handoff proof.
 *
 * WHY A HARNESS HELPER HAS ITS OWN TEST. `scripts/ask-browser-handoff-native.mjs`
 * runs once per hosted dispatch on a macOS runner, and a dispatch is a scarce
 * resource. Its candidate leg is a long chain of claims, and `createBlockRunner`
 * is the only thing standing between "report every failing claim" and two
 * opposite failures the hosted run cannot afford:
 *
 *  - a FALSE PASS: a failed block swallowed, a skipped block counted as run, or
 *    an aggregate that does not throw, so a broken handoff would be accepted;
 *  - a LOST RUN: diagnostics or recovery that never return (a minimized window
 *    never paints, so a screenshot or a requestAnimationFrame wait can stall)
 *    until the 55 minute job cap, and the evidence upload that only follows a
 *    finished step never happens.
 *
 * Nothing here launches an app, a browser or a fixture. The module's own
 * top-level imports (`./asks-app-fixture.mjs`, `./electron-runtime-path.mjs`,
 * `./model-uncertainty-native.mjs`) are only definitions, so importing it is
 * side-effect free; were one of them to start a process, this file would stay
 * alive instead of exiting once its tests are done. Deadlines are 10-30 ms and
 * every hang is a promise that never settles.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	armMediaTripwire,
	createBlockRunner,
	describeBlockFailures,
	measureControls,
} from "./ask-browser-handoff-native.mjs";

const NEVER = () => new Promise(() => {});
const FAST = { captureMs: 20, recoverMs: 20, legMs: 60_000 };
const BOOM = /boom/;
const ONE_OF_ONE = /1 of 1 candidate blocks failed/;
const ONE_OF_TWO = /1 of 2 candidate blocks failed/;
const ONE_OF_TWO_NAMING_A = /1 of 2 candidate blocks failed:\n- a: boom/;
const THREE_OF_THREE = /3 of 3 candidate blocks failed/;
const DISK_FULL = /disk full/;
const NO_OS_MEDIA_ACCESS =
	/This synthetic proof may not request OS media access/;
const SYNTHETIC_DEVICE_REQUIRED =
	/expected a synthetic device and the original permission UI/;
const TRIPWIRE_NOT_INSTALLED = /media safety tripwire did not install/;

/** A runner whose every collaborator is observable, in the order it was called. */
function harness(overrides = {}) {
	const trace = [];
	const rows = {};
	const lines = [];
	const runner = createBlockRunner({
		capture: async (name) => {
			trace.push(`capture:${name}`);
			return overrides.capture?.(name);
		},
		recover: async (options) => {
			trace.push(`recover:${options.keep ? "keep" : "reset"}`);
			return overrides.recover ? overrides.recover(options) : [];
		},
		record: (name, data) => {
			trace.push(`record:${name}`);
			overrides.record?.(name, data);
			rows[name] = data;
		},
		log: (line) => lines.push(line),
		deadlines: { ...FAST, ...overrides.deadlines },
		...(overrides.now && { now: overrides.now }),
	});
	return { ...runner, trace, rows, lines };
}

test("every block passing records nothing and finish() is silent", async () => {
	const t = harness();
	await t.block("a", async () => {});
	await t.block("b", () => {});
	assert.equal(t.finish(), undefined);
	assert.deepEqual(t.trace, [], "nothing captured, recovered or recorded");
	assert.deepEqual(t.rows, {});
	assert.deepEqual(t.failures, []);
});

test("a failing block is recorded, captured, recovered and named by finish()", async () => {
	const t = harness();
	let sawOptions;
	const recovering = harness({
		recover: (options) => {
			sawOptions = options;
			return [];
		},
	});
	await recovering.block(
		"x",
		async () => {
			throw new Error("boom");
		},
		{ keep: true, resync: "marker" },
	);
	assert.equal(sawOptions.keep, true, "the block's own options reach recovery");
	assert.equal(sawOptions.resync, "marker");
	assert.deepEqual(sawOptions.progress, { gaps: [], cancelled: false });

	await t.block("a", async () => {});
	await t.block(
		"b",
		async () => {
			throw new Error("boom");
		},
		{ keep: true },
	);
	await t.block("c", async () => {
		throw new Error("bang");
	});
	assert.deepEqual(t.trace, [
		"record:block-failures",
		"capture:b",
		"recover:keep",
		"record:block-failures",
		"record:block-failures",
		"capture:c",
		"recover:reset",
		"record:block-failures",
	]);
	assert.deepEqual(
		t.failures.map((f) => [f.block, f.afterFailure, f.message]),
		[
			["b", false, "boom"],
			["c", true, "bang"],
		],
	);
	assert.match(t.failures[0].stack, BOOM);
	assert.equal(t.rows["block-failures"], t.failures);
	assert.throws(() => t.finish(), {
		message:
			"2 of 3 candidate blocks failed:\n- b: boom\n- c [after an earlier failure]: bang",
	});
});

test("a capture or recovery that throws is contained and the leg still fails", async () => {
	const t = harness({
		capture: () => {
			throw new Error("renderer gone");
		},
		recover: () => {
			throw new Error("recovery exploded");
		},
	});
	let later = false;
	await t.block("a", async () => {
		throw new Error("boom");
	});
	await t.block("b", async () => {
		later = true;
	});
	assert.equal(later, true, "the next block still runs");
	const [entry] = t.failures;
	assert.equal(entry.diagnosticUnavailable, true);
	assert.equal(entry.diagnosticTimeout, undefined, "a throw is not a timeout");
	assert.deepEqual(entry.recoveryGap, [
		{ step: "recover", message: "recovery exploded" },
	]);
	assert.deepEqual(t.rows["recovery-gap-a"], entry.recoveryGap);
	assert.throws(() => t.finish(), {
		message:
			"1 of 2 candidate blocks failed:\n- a: boom [recovery gap: recover]",
	});

	// A collaborator that throws before it ever returns a promise is contained too.
	const sync = createBlockRunner({
		capture: () => {
			throw new Error("sync capture");
		},
		recover: () => {
			throw new Error("sync recover");
		},
		record: () => {},
		deadlines: FAST,
	});
	await sync.block("s", () => {
		throw new Error("sync body");
	});
	assert.equal(sync.failures[0].diagnosticUnavailable, true);
	assert.throws(() => sync.finish(), ONE_OF_ONE);
});

test("a capture that hangs is abandoned after captureMs and the next block runs", async () => {
	const t = harness({ capture: NEVER });
	await t.block("a", async () => {
		throw new Error("boom");
	});
	let later = false;
	await t.block("b", async () => {
		later = true;
	});
	assert.equal(later, true);
	const [entry] = t.failures;
	assert.equal(entry.diagnosticUnavailable, true);
	assert.equal(entry.diagnosticTimeout, true);
	assert.equal(
		entry.recoveryGap,
		undefined,
		"recovery still ran and was clean",
	);
	assert.deepEqual(t.trace.slice(0, 3), [
		"record:block-failures",
		"capture:a",
		"recover:reset",
	]);
	assert.throws(() => t.finish(), ONE_OF_TWO_NAMING_A);
});

test("a recovery that resolves normally with gaps records them whether returned or pushed to progress.gaps", async () => {
	const returnedGap = [{ step: "owner-chat", message: "nav failed" }];
	const pushedGap = [{ step: "close-canvas", message: "button missing" }];
	let call = 0;
	const t = harness({
		recover: (options) => {
			call += 1;
			if (call === 1) return returnedGap;
			options.progress.gaps.push(...pushedGap);
			return undefined;
		},
	});
	await t.block("a", async () => {
		throw new Error("boom");
	});
	await t.block("b", async () => {
		throw new Error("bang");
	});
	assert.deepEqual(t.failures[0].recoveryGap, returnedGap);
	assert.deepEqual(t.rows["recovery-gap-a"], returnedGap);
	assert.deepEqual(t.failures[1].recoveryGap, pushedGap);
	assert.deepEqual(t.rows["recovery-gap-b"], pushedGap);
	assert.throws(() => t.finish(), {
		message: [
			"2 of 2 candidate blocks failed:",
			"- a: boom [recovery gap: owner-chat]",
			"- b [after an earlier failure]: bang [recovery gap: close-canvas]",
		].join("\n"),
	});
});

test("a recovery that hangs is recorded as a gap, told to stop, and the next block runs", async () => {
	let progress;
	const t = harness({
		recover: (options) => {
			progress = options.progress;
			options.progress.gaps.push({
				step: "release-holds",
				message: "mainEval failed",
			});
			return NEVER();
		},
	});
	await t.block("a", async () => {
		throw new Error("boom");
	});
	let later = false;
	await t.block("b", async () => {
		later = true;
	});
	assert.equal(later, true);
	const expected = [
		{ step: "release-holds", message: "mainEval failed" },
		{ step: "recover", message: "exceeded 20 ms" },
	];
	assert.deepEqual(t.failures[0].recoveryGap, expected);
	assert.deepEqual(t.rows["recovery-gap-a"], expected);
	assert.equal(progress.cancelled, true, "an abandoned recovery is cancelled");
	assert.throws(() => t.finish(), {
		message:
			"1 of 2 candidate blocks failed:\n- a: boom [recovery gap: release-holds, recover]",
	});

	// With nothing found yet the gap is exactly the deadline.
	const bare = harness({ recover: NEVER });
	await bare.block("a", async () => {
		throw new Error("boom");
	});
	assert.deepEqual(bare.failures[0].recoveryGap, [
		{ step: "recover", message: "exceeded 20 ms" },
	]);
});

test("the late rejection of an abandoned capture or recovery is not an unhandled rejection", async () => {
	const unhandled = [];
	const listen = (reason) => unhandled.push(reason);
	process.on("unhandledRejection", listen);
	try {
		let rejectCapture;
		let rejectRecover;
		const t = harness({
			capture: () =>
				new Promise((_, reject) => {
					rejectCapture = reject;
				}),
			recover: () =>
				new Promise((_, reject) => {
					rejectRecover = reject;
				}),
		});
		await t.block("a", async () => {
			throw new Error("boom");
		});
		assert.equal(t.failures[0].diagnosticTimeout, true);
		assert.equal(t.failures[0].recoveryGap.at(-1).message, "exceeded 20 ms");
		// Reject explicitly AFTER block() has settled so host scheduling can never
		// race the deadline.
		rejectCapture(new Error("late capture failure"));
		rejectRecover(new Error("late recovery failure"));
		await new Promise((resolve) => setImmediate(resolve));
		await new Promise((resolve) => setTimeout(resolve, 0));
		assert.deepEqual(unhandled, [], "Node would end the leg on any of these");
	} finally {
		process.off("unhandledRejection", listen);
	}
});

test("an exhausted leg budget records the remaining blocks as skipped failures", async () => {
	let clock = 1_000;
	const t = harness({
		now: () => clock,
		deadlines: { legMs: 100 },
	});
	const ran = [];
	await t.block("slow", async () => {
		ran.push("slow");
		clock += 100; // exactly legMs: the budget is "more than", not "at least"
	});
	await t.block("edge", async () => {
		ran.push("edge");
		clock += 1;
	});
	await t.block("late", async () => {
		ran.push("late");
	});
	await t.block("later", async () => {
		ran.push("later");
	});
	assert.deepEqual(ran, ["slow", "edge"], "skipped bodies never run");
	assert.deepEqual(t.failures, [
		{
			block: "late",
			skipped: true,
			message: "skipped: leg time budget of 100 ms exhausted before this block",
			stack: "",
			// Only passing blocks ran before this skip.
			afterFailure: false,
		},
		{
			block: "later",
			skipped: true,
			message: "skipped: leg time budget of 100 ms exhausted before this block",
			stack: "",
			afterFailure: true,
		},
	]);
	assert.deepEqual(
		t.trace,
		["record:block-failures", "record:block-failures"],
		"a skipped block is recorded but never captured or recovered",
	);
	assert.throws(() => t.finish(), {
		message: [
			"2 of 4 candidate blocks failed:",
			"- late [skipped]: leg time budget of 100 ms exhausted before this block",
			"- later [skipped]: leg time budget of 100 ms exhausted before this block",
		].join("\n"),
	});
});

test("non-Error throws are recorded, not lost", async () => {
	const t = harness();
	await t.block("string", async () => {
		throw "plain string";
	});
	await t.block("null", async () => {
		throw null;
	});
	await t.block("number", async () => {
		throw 7;
	});
	assert.deepEqual(
		t.failures.map((f) => [f.block, f.message, f.stack]),
		[
			["string", "plain string", "plain string"],
			["null", "null", "null"],
			["number", "7", "7"],
		],
	);
	assert.throws(() => t.finish(), THREE_OF_THREE);
});

test("a record() that throws propagates: results that cannot be persisted must not pass", async () => {
	// Fail only call #1 (the pre-capture persistence) to prove it propagates
	// immediately without invoking capture or recovery.
	let calls = 0;
	const t = harness({
		record: () => {
			calls += 1;
			if (calls === 1) throw new Error("disk full");
		},
	});
	await assert.rejects(
		t.block("a", async () => {
			throw new Error("boom");
		}),
		DISK_FULL,
	);
	assert.equal(calls, 1);
	assert.deepEqual(
		t.trace,
		["record:block-failures"],
		"a pre-capture persistence failure must propagate before capture or recovery",
	);
	// Passing blocks never touch record(), so a full disk cannot fail them.
	await t.block("b", async () => {});
	assert.equal(calls, 1);
});

test("heartbeat lines show progress, outcome and timing, and never fail the proof", async () => {
	let clock = 0;
	const t = harness({ now: () => clock, deadlines: { legMs: 10_000 } });
	await t.block("fine", async () => {
		clock += 7;
	});
	await t.block("broken", async () => {
		clock += 3;
		throw new Error(`first line ${"x".repeat(400)}\nsecond line`);
	});
	clock += 20_000;
	await t.block("skipped", async () => {});
	assert.deepEqual(t.lines.slice(0, 4), [
		"[ask-handoff] block fine start",
		"[ask-handoff] block fine ok 7ms",
		"[ask-handoff] block broken start",
		`[ask-handoff] block broken FAILED 3ms: first line ${"x".repeat(200 - "first line ".length)}`,
	]);
	assert.equal(
		t.lines.at(-1),
		"[ask-handoff] block skipped skipped: leg time budget of 10000 ms exhausted",
	);

	// Timeouts are visible in the log too.
	const stuck = harness({ capture: NEVER, recover: NEVER });
	await stuck.block("hung", async () => {
		throw new Error("boom");
	});
	assert.ok(
		stuck.lines.includes("[ask-handoff] block hung diagnostics exceeded 20 ms"),
	);
	assert.ok(
		stuck.lines.includes("[ask-handoff] block hung recovery exceeded 20 ms"),
	);

	// A log sink that throws loses a heartbeat, not the proof.
	const broken = createBlockRunner({
		capture: async () => {},
		recover: async () => [],
		record: () => {},
		log: () => {
			throw new Error("EPIPE");
		},
		deadlines: FAST,
	});
	await broken.block("a", async () => {});
	await broken.block("b", async () => {
		throw new Error("boom");
	});
	assert.throws(() => broken.finish(), ONE_OF_TWO);
});

test("the defaults are usable and leave no timer behind", async () => {
	const timers = () =>
		process.getActiveResourcesInfo().filter((kind) => kind === "Timeout")
			.length;
	const before = timers();
	const t = createBlockRunner({
		capture: async () => {},
		recover: async () => [],
		record: () => {},
	});
	await t.block("a", async () => {
		throw new Error("boom");
	});
	await t.block("b", async () => {});
	assert.equal(
		timers(),
		before,
		"the 45 s and 90 s deadline timers are cleared",
	);
	assert.equal(t.failures.length, 1);
	assert.throws(() => t.finish(), ONE_OF_TWO);
});

test("describeBlockFailures reads a multi-line assertion, caps its length and marks skips", () => {
	const message = [
		"The expression evaluated to a falsy value:",
		"",
		"  assert(",
		"    (await dom()).besideAsk",
		"  )",
		"",
	].join("\n");
	assert.equal(
		describeBlockFailures(
			[
				{ block: "fresh-layout", message, afterFailure: false },
				{
					block: "plain",
					message: "no colon here\nsecond line",
					afterFailure: true,
					recoveryGap: [{ step: "owner-chat" }, { step: "recover" }],
				},
				{
					block: "late",
					skipped: true,
					message:
						"skipped: leg time budget of 5 ms exhausted before this block",
					afterFailure: true,
				},
			],
			9,
		),
		[
			"3 of 9 candidate blocks failed:",
			"- fresh-layout: The expression evaluated to a falsy value: assert( (await dom()).besideAsk )",
			"- plain [after an earlier failure]: no colon here [recovery gap: owner-chat, recover]",
			"- late [skipped]: leg time budget of 5 ms exhausted before this block",
		].join("\n"),
	);
	const long = describeBlockFailures(
		[{ block: "x", message: `head:\n${"y".repeat(500)}` }],
		1,
	).split("\n")[1];
	assert.equal(long.length, "- x: ".length + 240);
	assert.ok(long.endsWith("..."));
});

/** Build a minimal DOM box matching DOMRect + toJSON for measureControls tests. */
function makeRect(x, y, width, height) {
	const rect = {
		x,
		y,
		left: x,
		top: y,
		width,
		height,
		right: x + width,
		bottom: y + height,
		toJSON() {
			return {
				x: rect.x,
				y: rect.y,
				left: rect.left,
				top: rect.top,
				width: rect.width,
				height: rect.height,
				right: rect.right,
				bottom: rect.bottom,
			};
		},
	};
	return rect;
}

/**
 * Run the serialized `measureControls.toString()` against a tiny synthetic DOM,
 * proving both standalone renderer evaluation and `.sr-only` vs clipped-text rules.
 */
function runMeasureControlsScene({
	buttonRect,
	nodes,
	hitForPoint,
	key = "cue",
	zoom = 1,
}) {
	const visibleStyle = {
		visibility: "visible",
		opacity: "1",
		display: "flex",
		position: "relative",
		overflowX: "visible",
		overflowY: "visible",
		clipPath: "none",
		clip: "auto",
	};

	const bdis = [];
	const textNodes = [];

	const button = {
		tagName: "BUTTON",
		parentElement: null,
		innerText: "",
		style: visibleStyle,
		rect: buttonRect,
		getBoundingClientRect: () => buttonRect,
		matches: () => false,
		closest: () => null,
		contains: (target) => target === button || target?._root === button,
		querySelectorAll: (sel) => (sel === "bdi" ? bdis : []),
	};

	const attach = (parent, spec) => {
		if (typeof spec.text === "string") {
			const node = {
				textContent: spec.text,
				parentElement: parent,
				_rects: spec.rects,
			};
			textNodes.push(node);
			return;
		}
		const el = {
			tagName: spec.tagName ?? "SPAN",
			parentElement: parent,
			_root: button,
			style: { ...visibleStyle, ...spec.style },
			rect: spec.rect ?? buttonRect,
			innerText: spec.innerText ?? "",
			getBoundingClientRect: () => el.rect,
		};
		if (el.tagName === "BDI") bdis.push(el);
		for (const child of spec.children ?? []) attach(el, child);
	};

	for (const spec of nodes) attach(button, spec);
	button.innerText = textNodes.map((n) => n.textContent).join(" ");

	const saved = {
		document: globalThis.document,
		NodeFilter: globalThis.NodeFilter,
		getComputedStyle: globalThis.getComputedStyle,
		innerWidth: globalThis.innerWidth,
		innerHeight: globalThis.innerHeight,
	};
	globalThis.NodeFilter = { SHOW_TEXT: 4 };
	globalThis.innerWidth = 1280;
	globalThis.innerHeight = 800;
	globalThis.getComputedStyle = (el) => el.style;
	globalThis.document = {
		activeElement: null,
		hasFocus: () => true,
		querySelector: (selector) =>
			selector === "[data-lo-ask-browser-handoff]" ? button : null,
		elementFromPoint: (x, y) =>
			hitForPoint ? hitForPoint(x, y, button) : button,
		createTreeWalker: () => {
			let index = 0;
			return {
				nextNode: () => (index < textNodes.length ? textNodes[index++] : null),
			};
		},
		createRange: () => {
			let current = null;
			return {
				selectNodeContents: (node) => {
					current = node;
				},
				getClientRects: () => current?._rects ?? [],
			};
		},
	};
	try {
		// Evaluate via `.toString()` just like the Electron renderer injection does.
		const serialized = new Function(`return (${measureControls.toString()})`)();
		return serialized({ [key]: "[data-lo-ask-browser-handoff]" }, [], zoom);
	} finally {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete globalThis[key];
			else globalThis[key] = value;
		}
	}
}

test("measureControls skips intentional .sr-only text while still flagging clipped, overflowing, or absent visible text", () => {
	const buttonRect = makeRect(20, 40, 260, 28);
	const srOnlyV4 = {
		position: "absolute",
		overflowX: "hidden",
		overflowY: "hidden",
		clipPath: "inset(50%)",
		clip: "auto",
	};
	const srOnlyLegacy = {
		position: "absolute",
		overflowX: "hidden",
		overflowY: "hidden",
		clipPath: "none",
		clip: "rect(0px, 0px, 0px, 0px)",
	};
	const srRect = makeRect(20, 40, 1, 1);

	// Intentional `.sr-only` text (Tailwind v4 direct + nested `<bdi>` + legacy clip)
	// is skipped even when its text range extends past the 1x1 box, while visible text passes.
	const clean = runMeasureControlsScene({
		buttonRect,
		nodes: [
			{
				tagName: "SPAN",
				style: srOnlyV4,
				rect: srRect,
				children: [
					{ text: "Open in browser", rects: [makeRect(20, 40, 110, 16)] },
				],
			},
			{
				tagName: "SPAN",
				style: srOnlyV4,
				rect: srRect,
				children: [
					{
						tagName: "BDI",
						innerText: "fixture.test",
						rect: srRect,
						children: [
							{ text: "fixture.test", rects: [makeRect(20, 40, 90, 16)] },
						],
					},
				],
			},
			{
				tagName: "SPAN",
				style: srOnlyLegacy,
				rect: srRect,
				children: [{ text: "Legacy sr", rects: [makeRect(20, 40, 80, 16)] }],
			},
			{
				tagName: "SPAN",
				rect: makeRect(48, 44, 150, 20),
				children: [
					{ text: "Demo sign-in", rects: [makeRect(48, 46, 110, 16)] },
				],
			},
			{
				tagName: "BDI",
				innerText: "#2",
				rect: makeRect(204, 44, 24, 20),
				children: [{ text: "#2", rects: [makeRect(204, 46, 18, 16)] }],
			},
		],
	});
	assert.deepEqual(clean.issues, []);
	assert.equal(clean.boxes.cue.lines.length, 2);
	assert.deepEqual(clean.boxes.cue.identity, ["fixture.test", "#2"]);

	// A cue whose ONLY text is `.sr-only` still fails the visible-text guard.
	const noVisible = runMeasureControlsScene({
		buttonRect,
		nodes: [
			{
				tagName: "SPAN",
				style: srOnlyV4,
				rect: srRect,
				children: [
					{ text: "Open in browser", rects: [makeRect(20, 40, 110, 16)] },
				],
			},
		],
	});
	assert.ok(noVisible.issues.includes("cue: no visible text"));

	// Genuinely clipped visible text in a regular `overflow: hidden` wrapper is still flagged.
	const clipped = runMeasureControlsScene({
		buttonRect,
		nodes: [
			{
				tagName: "SPAN",
				style: { position: "static", overflowX: "hidden", overflowY: "hidden" },
				rect: makeRect(48, 44, 60, 20),
				children: [
					{
						text: "Very long clipped title",
						rects: [makeRect(48, 46, 160, 16)],
					},
				],
			},
		],
	});
	assert.ok(clipped.issues.includes("cue: hidden or clipped by SPAN"));

	// An accidentally collapsed 1x1 absolute box WITHOUT `.sr-only` clip-path/clip is still flagged.
	const accidentalCollapse = runMeasureControlsScene({
		buttonRect,
		nodes: [
			{
				tagName: "SPAN",
				style: {
					position: "absolute",
					overflowX: "hidden",
					overflowY: "hidden",
					clipPath: "none",
					clip: "auto",
				},
				rect: srRect,
				children: [{ text: "Broken label", rects: [makeRect(20, 40, 80, 16)] }],
			},
		],
	});
	assert.ok(
		accidentalCollapse.issues.includes("cue: hidden or clipped by SPAN"),
	);

	// Visible text overflowing the button bounds is still flagged.
	const overflowing = runMeasureControlsScene({
		buttonRect,
		nodes: [
			{
				tagName: "SPAN",
				rect: makeRect(200, 44, 120, 20),
				children: [
					{ text: "Overflows right", rects: [makeRect(200, 46, 120, 16)] },
				],
			},
		],
	});
	assert.ok(overflowing.issues.includes("cue: text overflows control"));
});

test("measureControls allows 1-devpx vertical Range quantization at zoom < 1 while staying strict otherwise", () => {
	const markerRect = makeRect(200, 12.55859375, 24, 16);
	const markerScene = (lineRect, zoom) =>
		runMeasureControlsScene({
			buttonRect: markerRect,
			key: "marker",
			zoom,
			nodes: [
				{
					tagName: "BDI",
					innerText: "#2",
					rect: markerRect,
					children: [{ text: "#2", rects: [lineRect] }],
				},
			],
		});

	// (a) At zoom = 0.8 (1 devpx = 1.25 CSS px), a 1.25px vertical Range ascent
	// (or descent) snap on `marker` produces zero issues.
	const ascentAt08 = markerScene(makeRect(200, 11.30859375, 24, 16), 0.8);
	assert.deepEqual(ascentAt08.issues, []);
	const descentAt08 = markerScene(makeRect(200, 13.80859375, 24, 16), 0.8);
	assert.deepEqual(descentAt08.issues, []);

	// (b) At zoom = 0.8, a 2.0px vertical overflow OR a 1.0px horizontal overflow
	// still reports `"marker: text overflows control"`.
	const verticalOverflowTop = markerScene(
		makeRect(200, 10.55859375, 24, 16),
		0.8,
	);
	assert.ok(
		verticalOverflowTop.issues.includes("marker: text overflows control"),
	);
	const verticalOverflowBottom = markerScene(
		makeRect(200, 14.55859375, 24, 16),
		0.8,
	);
	assert.ok(
		verticalOverflowBottom.issues.includes("marker: text overflows control"),
	);
	const horizontalOverflowRight = markerScene(
		makeRect(200, 12.55859375, 25, 16),
		0.8,
	);
	assert.ok(
		horizontalOverflowRight.issues.includes("marker: text overflows control"),
	);
	const horizontalOverflowLeft = markerScene(
		makeRect(199, 12.55859375, 24, 16),
		0.8,
	);
	assert.ok(
		horizontalOverflowLeft.issues.includes("marker: text overflows control"),
	);

	// (c) At zoom = 1, vertical slack is 0 so a 1.25px vertical difference still
	// reports `"marker: text overflows control"`.
	const ascentAt1 = markerScene(makeRect(200, 11.30859375, 24, 16), 1);
	assert.ok(ascentAt1.issues.includes("marker: text overflows control"));
});

test("armMediaTripwire traps preexisting runner camera grants and OS media prompts when serialized", () => {
	const savedNative = globalThis.__askNative;
	globalThis.__askNative = { mediaOSAttempts: [] };
	try {
		const originalAskCalls = [];
		const makeElectron = ({
			fakeDevice = true,
			fakeUi = false,
			cameraStatus = "granted",
			micStatus = "denied",
			writableStatus = true,
		} = {}) => {
			const systemPreferences = {
				askForMediaAccess(device) {
					originalAskCalls.push(device);
					return Promise.resolve(true);
				},
			};
			Object.defineProperty(systemPreferences, "getMediaAccessStatus", {
				value(device) {
					assert.equal(
						this,
						systemPreferences,
						"delegated calls must stay bound to systemPreferences",
					);
					return device === "camera" ? cameraStatus : micStatus;
				},
				writable: writableStatus,
				configurable: true,
			});
			return {
				app: {
					commandLine: {
						hasSwitch: (flag) =>
							(flag === "use-fake-device-for-media-stream" && fakeDevice) ||
							(flag === "use-fake-ui-for-media-stream" && fakeUi),
					},
				},
				systemPreferences,
			};
		};

		// Evaluate through the exact `mainEval` wrapper with zero arguments.
		const runInMainEval = new Function(
			"process",
			`const E=process.mainModule.require("electron");return (${armMediaTripwire.toString()})();`,
		);
		const stub = makeElectron();
		const receipt = runInMainEval({
			mainModule: {
				require(id) {
					assert.equal(id, "electron");
					return stub;
				},
			},
		});

		assert.deepEqual(receipt, {
			cameraStatus: "granted",
			trappedCameraStatus: "not-determined",
			syntheticDevice: true,
			fakePermissionUi: false,
		});
		assert.equal(
			stub.systemPreferences.getMediaAccessStatus("camera"),
			"not-determined",
		);
		assert.equal(
			stub.systemPreferences.getMediaAccessStatus("microphone"),
			"denied",
		);
		assert.throws(
			() => stub.systemPreferences.askForMediaAccess("camera"),
			NO_OS_MEDIA_ACCESS,
		);
		assert.deepEqual(globalThis.__askNative.mediaOSAttempts, ["camera"]);
		assert.deepEqual(originalAskCalls, []);

		// Missing synthetic device switch or enabling fake permission UI still fails closed.
		assert.throws(
			() => armMediaTripwire(makeElectron({ fakeDevice: false })),
			SYNTHETIC_DEVICE_REQUIRED,
		);
		assert.throws(
			() => armMediaTripwire(makeElectron({ fakeUi: true })),
			SYNTHETIC_DEVICE_REQUIRED,
		);

		// A non-writable `getMediaAccessStatus` fails the post-install check in sloppy `mainEval`.
		const locked = makeElectron({ writableStatus: false });
		assert.throws(
			() =>
				runInMainEval({
					mainModule: { require: () => locked },
				}),
			TRIPWIRE_NOT_INSTALLED,
		);
	} finally {
		if (savedNative === undefined) {
			Reflect.deleteProperty(globalThis, "__askNative");
		} else {
			globalThis.__askNative = savedNative;
		}
	}
});
