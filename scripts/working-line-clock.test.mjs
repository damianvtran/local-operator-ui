import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { unlink, writeFile } from "node:fs/promises";
import { after, test } from "node:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

// React DOM feature-detects input events at import time. Give it a document
// before loading it, rather than activating its legacy IE event polyfill.
const bootstrapDOM = new JSDOM("<!doctype html>");
globalThis.window = bootstrapDOM.window;
globalThis.document = bootstrapDOM.window.document;
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");
after(() => {
	bootstrapDOM.window.close();
	globalThis.window = undefined;
	globalThis.document = undefined;
});

/*
 * THE RESUMED CLOCK, on both halves of the working line.
 *
 * The operator report this file exists for: resuming (or attaching to) a
 * session whose tool call is CURRENTLY RUNNING restarted every elapsed counter
 * from the moment the view loaded — "each time I resume it says it's been
 * waiting for 0s regardless of how long". Two surfaces were wrong and both are
 * run here rather than argued from their call sites:
 *
 * 1. THE LADDER (`working-line-model.ts`). `deriveWorkingLine` returned only a
 *    label and a phase, so the row it fed had no anchor at all and fell back to
 *    `Date.now()` at mount. The producer's own fold (`activity_phase` /
 *    `activity_phase_started_at`) answers the phases with no card behind them,
 *    and a running batch is dated by its own oldest card — the same division of
 *    labour the TUI makes (`tui/app.py`'s `_current_activity` and
 *    `_folded_phase_epoch`), which is why the rule is asserted here rather than
 *    left to drift from its source.
 *
 * 2. THE ROW (`working-line.tsx`). It accepts `startedAt` and seeds its clock
 *    from it, so the assertion that matters is the RENDERED LABEL: a row handed
 *    an instant a minute back reads `1m`, not `0s` — which is the difference a
 *    story cannot pin, because a story that pins the anchor already believes
 *    the fix works.
 *
 * What this file does NOT claim: anything geometric. jsdom has no layout
 * engine, so the reserved clock slot's width is a measurement on a rendered
 * frame (`pnpm storybook`), not something a DOM test can carry.
 */

const canonical = "src/renderer/src/features/chat/canonical/";
const trace = "src/renderer/src/features/chat/components/trace/";
const bundle = await build({
	stdin: {
		contents: `
			export { WorkingLine } from "./${trace}working-line";
			/*
			 * The ladder answers a rung plus arguments (\`WorkingActivity\`); this suite
			 * pins its ENGLISH, so it reads the state, and the two exported rungs,
			 * through the shipped resolver (\`scripts/working-line-english.ts\`). The
			 * literals below are unchanged from before the words were keyed.
			 */
			import {
				deriveWorkingLine as rawDeriveWorkingLine,
				workingLineInputFor,
				ADMITTED_SEND_ACTIVITY as ADMITTED_RUNG,
				STARTING_SESSION_ACTIVITY as STARTING_RUNG,
			} from "./${canonical}working-line-model";
			import { english, englishState } from "./scripts/working-line-english";
			export { workingLineInputFor };
			export const deriveWorkingLine = (...args) =>
				englishState(rawDeriveWorkingLine(...args));
			export const ADMITTED_SEND_ACTIVITY = english(ADMITTED_RUNG);
			export const STARTING_SESSION_ACTIVITY = english(STARTING_RUNG);
		`,
		loader: "tsx",
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	packages: "external",
	jsx: "automatic",
	alias: { "@shared": `${process.cwd()}/src/renderer/src/shared` },
	write: false,
});
const bundlePath = new URL(
	`./_working-line-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(bundlePath, bundle.outputFiles[0].text);
/*
 * Imported inside a `try`, not beside it: a bundle that fails to LOAD (a bad
 * alias, a Vite-only global the next author has not stubbed) used to leave a
 * 269k-line artefact in `scripts/`, which then rode into `pnpm lint` and
 * `lint:scripts` as a changed file and buried the real error behind `ENOBUFS`.
 * The sibling in `suggestion-stack-react.test.mjs` has the same shape; this one
 * pays for the lesson it taught.
 */
let workingLineModule;
try {
	workingLineModule = await import(bundlePath.href);
} finally {
	await unlink(bundlePath);
}
const {
	WorkingLine,
	deriveWorkingLine,
	workingLineInputFor,
	ADMITTED_SEND_ACTIVITY,
	STARTING_SESSION_ACTIVITY,
} = workingLineModule;

/*
 * A SECOND BUNDLE, and it is the point of the section below: the shipped
 * `CanonicalTranscript`, so the fold reaches the band through the component's
 * OWN call site and memo rather than through a hand-mapped argument list.
 *
 * WHY IT EXISTS. The wiring between `frontend` and `workingLineInputFor` is two
 * property lines inside a `useMemo` (`canonical-transcript.tsx`), and a test
 * that hands `foldedPhase` to the builder itself cannot see them: deleting the
 * call site, or dropping the pair from the memo's dependency array, leaves every
 * fast test in this repository green and only a Storybook story would notice.
 * That is a seam in the unit gate rather than in the fix, and it is closed here.
 *
 * The alias, loader and external set are the ones `canonical-notice.test.mjs`
 * already uses to bundle this same component for a server render; here it is
 * MOUNTED instead, because the property under test needs a SECOND render whose
 * only change is the fold.
 */
const transcriptBundle = await build({
	stdin: {
		contents: `
			export { CanonicalTranscript } from "./${canonical}canonical-transcript";
			export { EMPTY_TRANSCRIPT, applyEvent, applyLiveSeed } from "./${canonical}transcript-reducer";
			export { streamFailureNotice } from "./src/renderer/src/features/chat/canonical/session-failure-notice";
		`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	/*
	 * The externals are `canonical-notice.test.mjs`'s list plus `react-dom/client`,
	 * which this file needs because it MOUNTS. Everything else — MUI among it — is
	 * bundled, and that is not a preference: left external, `@mui/material/styles`
	 * is a BARE DIRECTORY import at runtime and node refuses it
	 * (`ERR_UNSUPPORTED_DIR_IMPORT`), where esbuild resolves it through the
	 * package's export map at bundle time.
	 */
	external: [
		"react",
		"react-dom",
		"react-dom/client",
		"react-dom/server",
		"react/jsx-runtime",
		/* One copy with the provider below; the hook inside the bundle must find
		 * the client this file mounts it under. */
		"@tanstack/react-query",
	],
	/*
	 * BOTH of these exist because the bundle runs outside Vite, and each was a
	 * hard failure rather than a warning:
	 *
	 * - `import.meta.env.DEV` is a VITE-only construct. esbuild leaves
	 *   `import.meta.env` undefined, so the pane's perf effect (`if
	 *   (!import.meta.env.DEV) return;`) throws `Cannot read properties of
	 *   undefined (reading 'DEV')`. The FIRST time an effect runs, which a server
	 *   render never does — which is why `canonical-notice.test.mjs` can bundle
	 *   this same component without defining it. `false` is the branch a
	 *   production renderer takes, and the effect it guards is a debug readout.
	 * - `process.env.NODE_ENV` is unset under `node --test`, and MUI is BUNDLED
	 *   here (left external, `@mui/material/styles` is a bare DIRECTORY import and
	 *   node refuses it: `ERR_UNSUPPORTED_DIR_IMPORT`), so its branches need the
	 *   variable present. `development` keeps every value it looks up.
	 */
	define: {
		/*
		 * The whole object, for `loadConfig` (`Object.entries(import.meta.env)` at
		 * module scope). The transcript's answer action row reads the speech
		 * credential probe, which reads `@shared/config`, so a bundle that defines
		 * only the members below still throws `Cannot convert undefined or null to
		 * object` at import time. The members stay where they are: esbuild matches
		 * the longest key first, so the cases that assert DEV/PROD still read what
		 * they always did.
		 */
		"import.meta.env": "{}",
		"import.meta.env.DEV": "false",
		"import.meta.env.PROD": "true",
		"process.env.NODE_ENV": '"development"',
	},
	jsx: "automatic",
	mainFields: ["module", "main"],
	conditions: ["import"],
	alias: {
		"@renderer": `${process.cwd()}/src/renderer/src`,
		"@shared": `${process.cwd()}/src/renderer/src/shared`,
		"@features": `${process.cwd()}/src/renderer/src/features`,
		"@assets": `${process.cwd()}/src/renderer/src/assets`,
	},
	loader: {
		".css": "empty",
		".svg": "text",
		".png": "dataurl",
		".webp": "dataurl",
	},
	write: false,
});
const transcriptBundlePath = new URL(
	`./_working-line-transcript-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(transcriptBundlePath, transcriptBundle.outputFiles[0].text);
// Unlinked in a `finally`, for the reason the first bundle's comment gives.
let transcriptModule;
try {
	transcriptModule = await import(transcriptBundlePath.href);
} finally {
	await unlink(transcriptBundlePath);
}
const {
	CanonicalTranscript,
	EMPTY_TRANSCRIPT,
	applyEvent,
	applyLiveSeed,
	streamFailureNotice,
} = transcriptModule;

const h = React.createElement;

// ------------------------------------------------------------------ the ladder

/** The producer's stamp, in the epoch SECONDS the wire states it in. */
const PHASE_STARTED_EPOCH = 1_700_000_000;

/** The press's own instant, as the draft row's `submittedAt` persists it. */
const PRESS_AT = 1_760_000_000_000;
const PHASE_STARTED_MS = PHASE_STARTED_EPOCH * 1000;

/** A running tool record, with the row's own clock where the reducer put it. */
const runningRow = (id, startedAt) => ({
	kind: "tool",
	id,
	ts: 1,
	toolCallId: id,
	toolName: "bash",
	intent: null,
	args: null,
	phase: "running",
	argumentBytes: 0,
	output: null,
	isError: false,
	durationS: null,
	startedAt,
	images: [],
	added: 0,
	removed: 0,
	diff: null,
	stopped: false,
});

const composingRow = (id) => ({
	...runningRow(id, null),
	phase: "composing",
});

const streamingRow = (id, text) => ({
	kind: "assistant",
	id,
	ts: 1,
	text,
	streaming: true,
	stopReason: null,
	error: false,
});

/** The ladder, read the way the transcript view reads it. */
const ladder = (pane) => deriveWorkingLine(workingLineInputFor(pane));

const base = (over) => ({
	waiting: true,
	compacting: false,
	starting: false,
	gate: false,
	unavailable: false,
	records: [],
	...over,
});

test("a running batch is dated by its OLDEST card, not by the folded phase edge", () => {
	/*
	 * The phase starts a new zero on every call that JOINS the batch, so the
	 * phase edge is the wrong anchor for it — a three-call batch would restart
	 * its clock three times (`frontend_state.py::_fold_activity_phase`). Every
	 * card must date itself: one unknown start poisons the zero, because the
	 * call the clock claims to measure is exactly the oldest one.
	 */
	const oldest = PHASE_STARTED_MS - 137_000;
	const derived = ladder({
		...base({}),
		records: [
			runningRow("t-new", PHASE_STARTED_MS - 2_000),
			runningRow("t-old", oldest),
		],
		// A fold that names the same phase must NOT outrank the cards.
		foldedPhase: "running",
		foldedPhaseStartedAt: PHASE_STARTED_EPOCH,
	});
	assert.equal(derived.activity, "running 2 tools");
	assert.equal(derived.phase, "running");
	assert.equal(derived.startedAt, oldest, "the oldest card's own start");

	// And one undateable card withholds the batch's zero rather than letting
	// the batch wear its sibling's age.
	const poisoned = ladder({
		...base({}),
		records: [
			runningRow("t-new", PHASE_STARTED_MS - 2_000),
			runningRow("t-undated", null),
		],
		foldedPhase: "running",
		foldedPhaseStartedAt: PHASE_STARTED_EPOCH,
	});
	assert.equal(
		poisoned.startedAt,
		undefined,
		"no stamp, so the row keeps its own local zero",
	);
});

test("a phase with no card behind it takes the producer's own zero", () => {
	/*
	 * `thinking` is the rung the operator's report names: there is no tool row
	 * behind it, so a per-call stamp cannot answer it, and before this the
	 * label a viewer resumed counted from the viewer's arrival.
	 */
	const thinking = ladder({
		...base({}),
		foldedPhase: "thinking",
		foldedPhaseStartedAt: PHASE_STARTED_EPOCH,
	});
	assert.deepEqual(thinking, {
		activity: "thinking",
		phase: "thinking",
		startedAt: PHASE_STARTED_MS,
	});

	const responding = ladder({
		...base({}),
		records: [streamingRow("a1", "Streaming")],
		foldedPhase: "responding",
		foldedPhaseStartedAt: PHASE_STARTED_EPOCH,
	});
	assert.deepEqual(responding, {
		activity: "responding",
		phase: "responding",
		startedAt: PHASE_STARTED_MS,
	});

	const composing = ladder({
		...base({}),
		records: [composingRow("t1")],
		foldedPhase: "composing",
		foldedPhaseStartedAt: PHASE_STARTED_EPOCH,
	});
	assert.deepEqual(composing, {
		activity: "composing a call",
		phase: "composing",
		startedAt: PHASE_STARTED_MS,
	});
});

test("a fold that disagrees with the derived phase is withheld, never substituted", () => {
	/*
	 * The gate is the TUI's (`OperatorApp._folded_phase_epoch`), and it is
	 * whole of the anchor's safety: the phase folded from the producer's events
	 * and the phase derived from the records are two reductions of one stream,
	 * so a disagreement means one of them missed events. Substituting a zero
	 * there is how a `retrying (attempt 2)` row once wore the age of the
	 * attempt that had just failed.
	 *
	 * AND THE ROW KEEPS NO NUMBER EITHER (agent review round 2, U10). The
	 * disagreement leaves this rung with nothing to count FROM - the row's own
	 * fallback is its mount age, which is the age of the pane and not of the
	 * phase - so the number is withheld rather than invented. This assertion used
	 * to read clock-on because the fallback was the row's documented behaviour; a
	 * cached return measured it printing `thinking 0s` at 126 ms for a turn 2.1 s
	 * old, which is why it is now `clock: false`.
	 */
	const mismatch = ladder({
		...base({}),
		foldedPhase: "running",
		foldedPhaseStartedAt: PHASE_STARTED_EPOCH,
	});
	assert.deepEqual(
		mismatch,
		{ activity: "thinking", phase: "thinking", clock: false },
		"a fold for another phase leaves the row with no anchor and no number",
	);

	// A producer that has no phase at all (`""` between turns) is the same
	// answer, and so is no fold: neither may invent an age.
	for (const absent of [
		{},
		{ foldedPhase: "" },
		{ foldedPhase: "thinking", foldedPhaseStartedAt: null },
		{ foldedPhase: "thinking", foldedPhaseStartedAt: 0 },
	]) {
		assert.deepEqual(
			ladder({ ...base({}), ...absent }),
			{ activity: "thinking", phase: "thinking" },
			`no usable stamp in ${JSON.stringify(absent)}`,
		);
	}
});

test("U10: a rung the producer's phase contradicts prints no number", async () => {
	/*
	 * The measured defect (agent review round 2, U10): a cached return whose
	 * frontend landed before its running tool rows derives `thinking` while the
	 * fold says `running`, so the producer's own `activity_phase_started_at` was
	 * discarded and the row seeded `startedAt ?? Date.now()` - `thinking 0s` at
	 * 126 ms for a turn 2.1 s old. The assertion that matters is the RENDERED
	 * label, because a state object saying `clock: false` is only a promise about
	 * what a reader sees.
	 */
	const derived = ladder({
		...base({}),
		foldedPhase: "running",
		foldedPhaseStartedAt: PHASE_STARTED_EPOCH,
	});
	assert.deepEqual(derived, {
		activity: "thinking",
		phase: "thinking",
		clock: false,
	});
	await fixture(
		{ startedAt: undefined, now: PHASE_STARTED_MS },
		async (api) => {
			await api.render({
				phase: derived.phase,
				clock: derived.clock,
				startedAt: derived.startedAt,
			});
			assert.equal(
				api.label(),
				"",
				"no number on a rung nothing can date, rather than a mount age",
			);
			await act(() => api.advance(1_000));
			assert.equal(
				api.label(),
				"",
				"and no timer runs behind it, so none appears on the next tick either",
			);
		},
	);
});

test("the admitted send is anchored on the press, and the fold cannot reach it", () => {
	/*
	 * This expression began when THIS app pressed Enter, so the app is the
	 * clock's own producer and there is nothing older to resume - and the anchor
	 * is now a FACT rather than a local zero: `submittedAt` is persisted on the
	 * draft row, which is what lets the number survive the identity flip and a
	 * switch away and back (the row outlives every pane that renders the line).
	 * Seeding it from the runtime's `thinking` edge would be a second answer to
	 * a question this branch already has the first answer to - and the two are
	 * not the same instant: the runtime's model call starts after the harness
	 * has the request.
	 */
	const admitted = ladder({
		waiting: false,
		compacting: false,
		starting: true,
		startingAfterId: "echo-1",
		startingSince: PRESS_AT,
		gate: false,
		unavailable: false,
		records: [],
		foldedPhase: "thinking",
		foldedPhaseStartedAt: PHASE_STARTED_EPOCH,
	});
	assert.deepEqual(admitted, {
		activity: ADMITTED_SEND_ACTIVITY,
		phase: "thinking",
		startedAt: PRESS_AT,
	});
});

test("the create hop and the wait are ONE clock across the label change", () => {
	/*
	 * The two rungs of one wait: `starting the session` while the create is
	 * literally in flight (there is no session yet) and `waiting for the agent`
	 * once it answers - both under `phase: "thinking"`, both anchored on the
	 * press's own instant. A separate phase for the first rung, or an anchor
	 * re-based at the label change, restarts the number the user is watching at
	 * the exact moment the app got further along; the phases being EQUAL is what
	 * makes the restart impossible, so it is asserted directly.
	 */
	const base = {
		waiting: false,
		compacting: false,
		starting: true,
		startingAfterId: "echo-1",
		startingSince: PRESS_AT,
		gate: false,
		unavailable: false,
		records: [],
	};
	const creating = ladder({ ...base, startingSession: true });
	const waiting = ladder({ ...base, startingSession: false });
	assert.deepEqual(creating, {
		activity: STARTING_SESSION_ACTIVITY,
		phase: "thinking",
		startedAt: PRESS_AT,
	});
	assert.deepEqual(waiting, {
		activity: ADMITTED_SEND_ACTIVITY,
		phase: "thinking",
		startedAt: PRESS_AT,
	});
	assert.equal(
		creating.phase,
		waiting.phase,
		"one phase: the row's clock is keyed to it and must not restart at the create's answer",
	);
	assert.equal(creating.startedAt, waiting.startedAt, "and one anchor");
});

test("a pane with no new fields derives exactly the object it always did", () => {
	/*
	 * The compatibility half, and the reason `workingLineInputFor` SPREADS the
	 * pair rather than spelling it out: a facade in tests, a legacy runtime and
	 * a session between turns all pass neither field, and an explicit
	 * `foldedPhase: undefined` would be a different object to every
	 * depth-aware comparison in `tool-row.test.mjs`.
	 */
	const withoutFold = ladder(base({}));
	assert.deepEqual(withoutFold, { activity: "thinking", phase: "thinking" });
	assert.equal(
		Object.hasOwn(withoutFold, "startedAt"),
		false,
		"the key is absent, not undefined",
	);
});

// ------------------------------------------------------------------- the row

/**
 * One mounted row, on a clock this file drives.
 *
 * `intervals` is a REGISTRY rather than faked timers for the reason the tip
 * row's harness gives: the component calls `window.setInterval`, which jsdom
 * owns and `node:test`'s `mock.timers` cannot reach, and the registry lets the
 * test advance the clock by exactly one period.
 *
 * `Date.now` is stubbed for the same reason and it is what makes the labels
 * asserted below ARITHMETIC rather than timing: the component reads the wall
 * clock at mount (to measure against its anchor) and on every tick, so a real
 * clock would make `1m` a function of how long the harness took to get there.
 * The stub is installed on the global `Date` rather than on
 * `window.Date`, because the bundle runs in node and reads node's global.
 */
async function fixture({ startedAt, now }, run) {
	const dom = new JSDOM("<div id='root'></div>", { pretendToBeVisual: true });
	const { window } = dom;
	const intervals = new Map();
	const clock = { now };
	let nextTimer = 1;
	let mounted = true;
	const originals = new Map();
	for (const [key, value] of Object.entries({
		window,
		document: window.document,
		HTMLElement: window.HTMLElement,
		IS_REACT_ACT_ENVIRONMENT: true,
	})) {
		originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, {
			configurable: true,
			writable: true,
			value,
		});
	}
	const realNow = Date.now;
	Date.now = () => clock.now;
	window.matchMedia = (query) => ({
		media: query,
		matches: false,
		addEventListener: () => {},
		removeEventListener: () => {},
		dispatchEvent: () => false,
	});
	window.setInterval = (fn, delay) => {
		const id = nextTimer++;
		intervals.set(id, { fn, delay });
		return id;
	};
	window.clearInterval = (id) => {
		intervals.delete(id);
	};

	const root = createRoot(window.document.getElementById("root"));
	const api = {
		window,
		/** Move the wall clock AND fire every live interval once. */
		advance: (ms) => {
			clock.now += ms;
			for (const entry of [...intervals.values()]) entry.fn();
		},
		/** The row's clock slot: the second of the two agent-hidden spans. */
		label: () =>
			window.document.querySelector("[data-working-elapsed]")?.textContent ??
			"",
		/**
		 * Render the row again, optionally MOVING or WITHDRAWING its anchor, or
		 * changing its PHASE.
		 *
		 * The anchor is the one prop the cases below change without changing the
		 * phase, and that is the whole situation they exist for: the running rung's
		 * anchor is a min over the live cards (`deriveWorkingLine`), so it moves
		 * inside one phase as calls join and settle. An override OBJECT rather than
		 * a bare number, because `{ startedAt: undefined }` is a state of its own -
		 * the producer taking the anchor back - and a defaulted parameter could not
		 * tell that from "no override".
		 *
		 * The PHASE is overridable for the mirror-image case: a withdrawal is a
		 * state of ONE phase, and the edge that ends that phase is where the state
		 * has to be dropped rather than latched.
		 */
		render: async (override) => {
			const anchor =
				override && "startedAt" in override ? override.startedAt : startedAt;
			const nextPhase = override?.phase ?? "running";
			/*
			 * `clock` is overridable since round 1's D4: the press window is the one
			 * state that withholds the number (`clock: false` from the stopping
			 * overlay), and the re-seed case needs the flip back driven like any
			 * other prop.
			 */
			const nextClock =
				override && "clock" in override ? override.clock : undefined;
			await act(() =>
				root.render(
					h(WorkingLine, {
						activity: { kind: "text", text: "running bash" },
						phase: nextPhase,
						...(anchor === undefined ? {} : { startedAt: anchor }),
						...(nextClock === undefined ? {} : { clock: nextClock }),
					}),
				),
			);
		},
	};
	try {
		await run(api);
	} finally {
		Date.now = realNow;
		if (mounted) {
			mounted = false;
			await act(() => root.unmount());
		}
		window.close();
		for (const [key, descriptor] of originals) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else delete globalThis[key];
		}
	}
}

test("a row handed a real start renders the age, and keeps counting from it", async () => {
	/*
	 * The asserted property is the LABEL, because that is what the operator read:
	 * `0s` beside a call that had been running for minutes. The clock is driven
	 * by this file rather than read from the machine, so the numbers below are
	 * arithmetic.
	 */
	await fixture(
		{ startedAt: PHASE_STARTED_MS, now: PHASE_STARTED_MS + 60_000 },
		async (api) => {
			await api.render();
			assert.equal(
				api.label(),
				"1m",
				"the FIRST frame is the age the call has, which is what the shutter used to decide",
			);
			await act(() => api.advance(60_000));
			assert.equal(
				api.label(),
				"2m",
				"and the clock keeps counting from the anchor rather than restarting",
			);
		},
	);
});

test("the fold the wire carries reaches the rendered row", async () => {
	/*
	 * The two halves joined, from the WIRE FIELD NAMES the contract declares
	 * (`activity_phase` / `activity_phase_started_at`) rather than from the
	 * internal input shape: this is what pins that the resumed pane's row is
	 * driven by the producer's fold and not by the mount, and it fails if either
	 * the model stops relying on it or the builder stops carrying it.
	 *
	 * WHAT IT DOES NOT COVER, said here because assuming it did is what left the
	 * seam: the mapping from `frontend` to these two arguments is HANDED OVER in
	 * this fixture, so the `useMemo` in `canonical-transcript.tsx` that performs
	 * it is untested by it. The case below mounts the shipped component for
	 * exactly that reason.
	 */
	const frontend = {
		activity_phase: "running",
		activity_phase_started_at: PHASE_STARTED_EPOCH,
	};
	const derived = ladder({
		...base({}),
		records: [runningRow("t1", PHASE_STARTED_MS)],
		foldedPhase: frontend.activity_phase,
		foldedPhaseStartedAt: frontend.activity_phase_started_at,
	});
	await fixture(
		{ startedAt: derived.startedAt, now: PHASE_STARTED_MS + 137_000 },
		async (api) => {
			await api.render();
			assert.equal(api.label(), "2m17s", "137s of real work, not 0s");
		},
	);
});

test("a row with no start keeps today's honest local zero", async () => {
	// `startedAt` absent is the shape every phase without a stamp has, and it
	// must keep reading `0s` from the mount rather than being blanked: this is
	// the behaviour the fix deliberately does not change.
	await fixture(
		{ startedAt: undefined, now: PHASE_STARTED_MS },
		async (api) => {
			await api.render();
			assert.equal(api.label(), "0s");
		},
	);
});

test("a SHED batch re-seeds onto the survivor's start, inside one phase", async () => {
	/*
	 * The convergence round found this: the anchor was re-read only at the phase
	 * edge, so when the OLDEST running call settled the line kept counting the
	 * settled call's age above a row dating the survivor - a multi-hour wait
	 * settling under a newer call left the line at hours over a row reading
	 * minutes. Nothing here changes the PHASE, which is the point: the running
	 * rung's anchor is a min over the live cards and moves within one phase.
	 */
	const oldest = PHASE_STARTED_MS - 600_000;
	const survivor = PHASE_STARTED_MS - 120_000;
	await fixture({ startedAt: oldest, now: PHASE_STARTED_MS }, async (api) => {
		await api.render();
		assert.equal(api.label(), "10m", "the batch's own oldest start");
		await api.render({ startedAt: survivor });
		assert.equal(
			api.label(),
			"2m",
			"the survivor's own start, not the settled call's",
		);
		await act(() => api.advance(60_000));
		assert.equal(api.label(), "3m", "and the clock counts from the new zero");
	});
});

test("an earlier start arriving after the phase edge LOWERS the anchor", async () => {
	/*
	 * U5's original symptom from the other side: a record whose start PREDATES
	 * the one the line is reading - a seed, a reconnect, a durable row restored
	 * under a live one - lowered the derived min and was ignored, so the line
	 * read younger than the row above it.
	 */
	const earlier = PHASE_STARTED_MS - 300_000;
	await fixture(
		{ startedAt: PHASE_STARTED_MS - 60_000, now: PHASE_STARTED_MS },
		async (api) => {
			await api.render();
			assert.equal(api.label(), "1m");
			await api.render({ startedAt: earlier });
			assert.equal(api.label(), "5m", "the older record's start wins");
		},
	);
});

test("a WITHDRAWN anchor blanks the cell rather than restarting at the arrival", async () => {
	/*
	 * The derivation is all-or-nothing: one undateable card in a running batch
	 * takes the anchor AWAY (the sibling test file pins that half). Falling back
	 * to `Date.now()` there re-based a ten-minute batch to `0s` and counted up
	 * from the reader's arrival - the invented age pointing the other way -
	 * where the TUI withholds the number for the same state (`_current_activity`'s
	 * `dateable`). A row that NEVER had an anchor is a different case and keeps
	 * its local zero (the test above), which is what scopes this one to a
	 * withdrawal rather than to an absent prop.
	 */
	await fixture(
		{ startedAt: PHASE_STARTED_MS - 600_000, now: PHASE_STARTED_MS },
		async (api) => {
			await api.render();
			assert.equal(api.label(), "10m");
			await api.render({ startedAt: undefined });
			assert.equal(api.label(), "", "the slot is reserved and empty");
			await act(() => api.advance(2_000));
			assert.equal(
				api.label(),
				"",
				"and it does not start counting from the arrival",
			);
		},
	);
});

test("a PHASE CHANGE drops a withdrawn anchor rather than latching the cell blank", async () => {
	/*
	 * The withdrawal belongs to ONE phase, and the phase edge states its own zero -
	 * the same local zero a row that never had an anchor keeps. Without the clear
	 * the cell latches blank through the next phase, so a row under a phase the
	 * producer HAS dated says nothing at all. That is the shape QA's Q-4 note names
	 * as the residual divergence's second case (a phase edge landing on an
	 * undateable batch), and it is the mutation this case exists to kill: delete
	 * the clear and this file goes red where it used to stay green.
	 */
	await fixture(
		{ startedAt: PHASE_STARTED_MS - 600_000, now: PHASE_STARTED_MS },
		async (api) => {
			await api.render();
			assert.equal(api.label(), "10m");
			await api.render({ startedAt: undefined });
			assert.equal(api.label(), "", "withdrawn while the phase holds");
			await api.render({
				phase: "composing",
				startedAt: PHASE_STARTED_MS - 120_000,
			});
			assert.equal(
				api.label(),
				"0s",
				"the new phase renders its own edge, not a latched blank",
			);
			await act(() => api.advance(1_000));
			assert.equal(
				api.label(),
				"2m1s",
				"and counts from the anchor the new phase was handed (120s + the tick)",
			);
		},
	);
});

test("the clock re-seeds when the press window closes rather than showing a stale second (round 1's D4/U3)", async () => {
	/*
	 * The measured sequence across a fired bound on the real app: `stopping the
	 * turn` -> `running bash 3s` for ~0.8 s -> `running bash 19s`. The mechanism
	 * is the one this row's own notes state as a guarantee ("the label changes,
	 * the clock cell goes empty rather than restarting"): with the clock
	 * withheld the interval stops, so `elapsed` holds the PRE-press number, and
	 * the first frame after the window closes rendered that number until the
	 * next tick corrected it. The fix is a re-seed on the flip - gated on the
	 * phase holding, because a phase change has its own edge rule (the case
	 * above) - and the property asserted here is what the operator named: the
	 * FIRST frame after the resume, with no tick, states the true age, and it is
	 * never a fresh `0s`.
	 */
	await fixture({ startedAt: 0, now: 30_000 }, async (api) => {
		// 30 s of work, then a press withholds the clock for 5 s...
		await api.render();
		assert.equal(api.label(), "30s");
		await api.render({ clock: false });
		assert.equal(api.label(), "", "the withheld clock renders the slot empty");
		await act(() => api.advance(5_000));
		assert.equal(api.label(), "", "and no number moves while it is withheld");
		// ...and the frame the window closes on states the age NOW - not the
		// stale reading, not a restart.
		await api.render({ clock: true });
		assert.equal(
			api.label(),
			"35s",
			"the resumed frame states the true age at once, not the pre-press number",
		);
		assert.notEqual(api.label(), "0s", "and never restarts the zero");
		await act(() => api.advance(1_000));
		assert.equal(api.label(), "36s", "and keeps counting from the same anchor");
	});
});

/*
 * ------------------------------------------------- the call site, mounted
 *
 * The wiring between the reader's `frontend` and the rung's anchor, run through
 * the SHIPPED `CanonicalTranscript` rather than handed over as an argument.
 */

/**
 * The pane's transcript: one user row, which is the honest shape of the state
 * this defect was reported in (a resumed conversation has a history, and a row
 * keeps the pane out of its row-less `h-0` collapse).
 */
const paneTranscript = {
	...EMPTY_TRANSCRIPT,
	records: [
		{
			kind: "user",
			id: "u-resume",
			ts: 1,
			text: "Re-run the transport suite against the resumed clock.",
			images: [],
		},
	],
	index: new Map([["u-resume", 0]]),
};

/**
 * The pane's props, held by IDENTITY between the two renders below.
 *
 * Load-bearing rather than tidy: the assertion is that a changed `frontend`
 * alone re-derives the rung, so every other prop — and therefore every other
 * dependency of the memo — has to be the same object on both renders, or the
 * memo would recompute for a reason that has nothing to do with the fold.
 */
const paneProps = {
	transcript: paneTranscript,
	gate: null,
	waiting: true,
	starting: false,
	startingAfterId: null,
	loadingOlder: false,
	onLoadOlder: async () => true,
	containerRef: { current: null },
	isSmallView: false,
	status: "live",
	failure: null,
	awaitingHydration: false,
	onReconnect: () => {},
};

/**
 * One mounted pane, on a clock this file drives.
 *
 * The `Date` stub is the reason the numbers asserted below are arithmetic: the
 * band reads the wall clock against its anchor, so a real clock would make `1m32s`
 * a function of how long the harness took to get there.
 */
async function paneFixture(initialNow, run) {
	let now = initialNow;
	const dom = new JSDOM("<div id='root'></div>", { pretendToBeVisual: true });
	const { window } = dom;
	const intervals = new Map();
	let nextTimer = 1;
	const originals = new Map();
	for (const [key, value] of Object.entries({
		window,
		document: window.document,
		HTMLElement: window.HTMLElement,
		IS_REACT_ACT_ENVIRONMENT: true,
		/*
		 * jsdom implements neither, and the pane reaches for
		 * `requestAnimationFrame` from a layout effect on mount. Timers rather than
		 * `window` members: the bundle reads them off the global, the way it would
		 * in a renderer.
		 */
		requestAnimationFrame: (callback) => setTimeout(() => callback(now), 0),
		cancelAnimationFrame: (id) => clearTimeout(id),
		/* jsdom implements no `ResizeObserver` either, and the pane measures with
		   one; nothing here is a measurement, so the stub observes nothing. */
		ResizeObserver: class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
	})) {
		originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, {
			configurable: true,
			writable: true,
			value,
		});
	}
	const realNow = Date.now;
	Date.now = () => now;
	window.matchMedia = (query) => ({
		media: query,
		matches: false,
		addEventListener: () => {},
		removeEventListener: () => {},
		dispatchEvent: () => false,
	});
	window.setInterval = (fn, delay) => {
		const id = nextTimer++;
		intervals.set(id, { fn, delay, due: now + delay });
		return id;
	};
	window.clearInterval = (id) => {
		intervals.delete(id);
	};

	const root = createRoot(window.document.getElementById("root"));
	/*
	 * The transcript's cross-session hook reads react-query, so this mount needs
	 * a client. Nothing seeds it, which is the fail-closed path this band renders
	 * under here: no capabilities answer, so the hook answers false and nothing
	 * is hidden.
	 */
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	let clockTicks = 0;
	const renderPane = (frontend, over) =>
		root.render(
			h(
				QueryClientProvider,
				{ client: queryClient },
				h(CanonicalTranscript, { ...paneProps, ...over, frontend }),
			),
		);
	const api = {
		/** The band's clock slot: the second of its two agent-hidden spans. */
		label: () =>
			window.document.querySelector("[data-working-elapsed]")?.textContent ??
			"",
		/** The working line itself, when the pane claims one. */
		line: () => window.document.querySelector("[data-lo-working-line]"),
		bar: () => window.document.querySelector("[data-segment-active='true']"),
		clockIds: () =>
			[...intervals]
				.filter(([, { delay }]) => delay === 1_000)
				.map(([id]) => id),
		clockTicks: () => clockTicks,
		// A frame can arrive between two ticks, including just before one.
		elapse: (ms) => {
			now += ms;
		},
		// One event-loop turn inside act. A delayed tick can run late, but a
		// replacement interval must never inherit the cancelled one's deadline.
		advance: (ms) => {
			now += ms;
			for (const [id, entry] of [...intervals]) {
				if (!intervals.has(id) || now < entry.due) continue;
				entry.due += entry.delay;
				if (entry.delay === 1_000) clockTicks++;
				entry.fn();
			}
		},
		render: async (frontend, over) => {
			await act(() => renderPane(frontend, over));
		},
		renderSync: (frontend, over) => flushSync(() => renderPane(frontend, over)),
	};
	try {
		await run(api);
	} finally {
		Date.now = realNow;
		await act(() => root.unmount());
		queryClient.clear();
		window.close();
		for (const [key, descriptor] of originals) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else delete globalThis[key];
		}
	}
}

const message = { id: "ack", role: "assistant", content: [] };
const start = { type: "message_start", message };
const update = (delta, extra) => ({
	type: "message_update",
	message,
	delta,
	...extra,
});
const cursor = (seq) => ({ epoch: "ack-epoch", seq });
const live = (state, seq, event) =>
	applyEvent(state, event, PHASE_STARTED_MS, { frame: cursor(seq) });

const seed = (state, seq, event) =>
	applyLiveSeed(
		state,
		{
			epoch: "ack-epoch",
			generation: 1,
			streaming: true,
			live_events: [start, event],
		},
		PHASE_STARTED_MS,
		cursor(seq),
	);
// The runtime's sync payload can carry the whole accumulated text
// in message.content and an empty delta, even after prose resumes.
const snapshot = (text, extra) =>
	update("", {
		message: { ...message, content: [{ type: "text", text }] },
		...extra,
	});

const respondingHeading = /^responding/i;
const thinkingHeading = /^Thinking/;
const ackText =
	"I will check the three examples and compare their results before making any changes to the original application.";
const acknowledgement = live(
	live(paneTranscript, 1, start),
	2,
	update(ackText),
);
const respondingFold = {
	activity_phase: "responding",
	activity_phase_started_at: PHASE_STARTED_EPOCH,
};

for (const fold of [
	respondingFold,
	null,
	{ ...respondingFold, activity_phase: "thinking" },
]) {
	test(`silent open reply reads Thinking before three calls, without a boundary (fold: ${fold?.activity_phase ?? "absent"})`, async (t) => {
		await paneFixture(PHASE_STARTED_MS, async (api) => {
			await api.render(fold, { transcript: acknowledgement });
			const frames = [api.line().textContent];
			// No more wire events, fold changes or parent renders for six seconds.
			for (let second = 1; second <= 6; second++) {
				await act(() => api.advance(1_000));
				frames.push(api.line().textContent);
			}
			t.diagnostic(JSON.stringify(frames));
			assert.match(frames[0], respondingHeading);
			for (const frame of frames.slice(1)) assert.match(frame, thinkingHeading);
			assert.equal(
				api.label(),
				fold?.activity_phase === "thinking" ? "" : "5s",
			);
			assert.equal(acknowledgement.records.at(-1).streaming, true);
			assert.equal(acknowledgement.records.at(-1).text, ackText);
			let calls = acknowledgement;
			for (let i = 0; i < 3; i++) {
				calls = live(calls, 3 + i, {
					type: "tool_execution_start",
					tool_call_id: `call-${i}`,
					tool_name: "read",
				});
			}
			await api.render(fold, { transcript: calls });
			assert.equal(
				ladder(base({ records: calls.records })).activity,
				"running 3 tools",
			);
			assert.ok(api.bar(), "the active tool bar takes over");
			assert.equal(api.line(), null, "no duplicate footer under the bar");
		});
	});
}

test("the first live prose after a cached paint inherits the producer clock", async (t) => {
	await paneFixture(PHASE_STARTED_MS + 9_000, async (api) => {
		await api.render(null, {
			status: "connecting",
			paintRunning: true,
			stale: true,
			waiting: false,
		});
		const line = api.line();
		assert.ok(line);
		assert.equal(api.label(), "");
		let transcript = seed(paneTranscript, 1, snapshot(ackText));
		await api.render(respondingFold, { transcript });
		assert.equal(api.line(), line, "attach on the same mounted footer");
		assert.match(line.textContent, respondingHeading);
		assert.equal(api.label(), "0s");
		// Keep growing across both ticks. Neither the cached placeholder nor
		// the producer withdrawing its timestamp ends this burst.
		api.elapse(999);
		transcript = live(transcript, 2, update(" More."));
		await api.render(respondingFold, { transcript });
		await act(() => api.advance(1));
		assert.match(line.textContent, respondingHeading);
		const ages = [api.label()];
		await api.render({ activity_phase: "responding" }, { transcript });
		ages.push(api.label());
		await api.render(respondingFold, { transcript });
		ages.push(api.label());
		api.elapse(999);
		transcript = live(transcript, 3, update(" Still going."));
		await api.render(respondingFold, { transcript });
		await act(() => api.advance(1));
		assert.match(line.textContent, respondingHeading);
		ages.push(api.label());
		t.diagnostic(JSON.stringify(ages));
		assert.deepEqual(ages, ["10s", "", "10s", "11s"]);
	});
});

test("a pending Thinking tick cannot age a synchronously resumed reply", async (t) => {
	await paneFixture(PHASE_STARTED_MS + 9_000, async (api) => {
		let transcript = seed(paneTranscript, 1, snapshot(ackText));
		await api.render(respondingFold, { transcript });
		assert.equal(api.label(), "9s");
		for (let second = 1; second <= 7; second++) {
			await act(() => api.advance(1_000));
		}
		assert.match(api.line().textContent, thinkingHeading);
		assert.equal(api.label(), "6s");
		assert.equal(api.clockIds().length, 1);
		const ages = [];
		const sample = () => {
			assert.match(api.line().textContent, respondingHeading);
			ages.push(api.label());
		};
		transcript = live(transcript, 2, update(" The answer is"));
		await act(() => {
			// The delayed +8s tick queues Thinking 7s, but the parent commits
			// new text before React flushes that lower-priority update.
			api.advance(1_501);
			assert.equal(api.clockTicks(), 8);
			assert.equal(api.label(), "6s", "the tick is still pending");
			api.renderSync(respondingFold, { transcript });
			sample();
			api.elapse(4);
		});
		sample(); // +8505: after the pending update drains, not just at commit
		api.elapse(877);
		transcript = live(transcript, 3, update(" ready."));
		await api.render(respondingFold, { transcript });
		sample();
		await act(() => api.advance(369)); // +9751: resumed clock has ticked
		sample();
		t.diagnostic(JSON.stringify(ages));
		assert.deepEqual(ages, ["0s", "0s", "0s", "1s"]);
		await act(() => api.advance(757));
		assert.match(api.line().textContent, thinkingHeading);
		assert.equal(api.label(), "0s");
	});
});

test("new prose just before each tick keeps one clock, then resumes from its own zero", async () => {
	await paneFixture(PHASE_STARTED_MS + 9_000, async (api) => {
		let transcript = acknowledgement;
		await api.render(respondingFold, { transcript });
		assert.equal(api.label(), "9s", "preserve a resumed phase's folded start");
		const clocks = api.clockIds();
		assert.equal(clocks.length, 1);
		for (let i = 0; i < 3; i++) {
			api.elapse(999);
			transcript = live(transcript, 3 + i, update(" next"));
			await api.render(respondingFold, { transcript });
			await act(() => api.advance(1));
			assert.match(api.line().textContent, respondingHeading);
			assert.equal(api.label(), `${10 + i}s`);
			assert.deepEqual(api.clockIds(), clocks, "no timer per token");
		}
		await act(() => api.advance(1_000));
		assert.match(api.line().textContent, thinkingHeading);
		assert.equal(api.label(), "0s");
		transcript = live(transcript, 6, update(" more"));
		await api.render(respondingFold, { transcript });
		assert.match(api.line().textContent, respondingHeading);
		assert.equal(api.label(), "0s");
		api.elapse(500);
		transcript = live(transcript, 7, update(" prose"));
		await api.render(respondingFold, { transcript });
		await act(() => api.advance(500));
		assert.equal(api.label(), "1s", "the old fold cannot date this burst");
	});
});

test("a reconnect only resumes on visible growth; the observation is per row and session", async () => {
	const fold = { ...respondingFold, session_id: "synthetic-ack" };
	await paneFixture(PHASE_STARTED_MS, async (api) => {
		await api.render(fold, { transcript: acknowledgement });
		const original = api.clockIds();
		assert.equal(original.length, 1);
		api.elapse(900);
		await api.render(null, {
			status: "reconnecting",
			transcript: acknowledgement,
		});
		const replacement = api.clockIds();
		assert.equal(replacement.length, 1);
		assert.notDeepEqual(replacement, original);
		await act(() => api.advance(100)); // +1000: cancelled timer's deadline
		assert.match(api.line().textContent, respondingHeading);
		await act(() => api.advance(899));
		assert.match(api.line().textContent, respondingHeading);
		assert.equal(api.clockTicks(), 0);
		await act(() => api.advance(1)); // +1900: first reconnect observation
		assert.equal(api.clockTicks(), 1);
		assert.match(api.line().textContent, thinkingHeading);
		assert.equal(api.label(), "0s", "silence starts a new local phase");
		assert.equal(api.clockIds().length, 1);
		const same = seed(acknowledgement, 3, snapshot(ackText));
		await api.render(fold, { transcript: same });
		assert.match(api.line().textContent, thinkingHeading);
		assert.equal(api.label(), "0s", "identical replay keeps the local clock");
		const grown = seed(same, 4, snapshot(`${ackText} Done.`));
		await api.render(fold, { transcript: grown });
		assert.match(api.line().textContent, respondingHeading);
		assert.equal(api.label(), "0s");
		await act(() => api.advance(1_000));
		assert.match(api.line().textContent, thinkingHeading);
		const next = { ...fold, session_id: "synthetic-other" };
		await api.render(next, { transcript: grown });
		assert.match(api.line().textContent, respondingHeading);
		await act(() => api.advance(1_000));
		assert.match(api.line().textContent, thinkingHeading);
		const other = live(
			paneTranscript,
			5,
			update(`${ackText} Done.`, { message: { ...message, id: "next" } }),
		);
		await api.render(next, { transcript: other });
		assert.match(api.line().textContent, respondingHeading);
		api.elapse(999);
		const more = live(
			other,
			6,
			update(" More.", { message: { ...message, id: "next" } }),
		);
		await api.render(next, { transcript: more });
		await act(() => api.advance(1));
		assert.match(api.line().textContent, respondingHeading);
		assert.equal(
			api.label(),
			"1s",
			"a different reply cannot inherit the old fold",
		);
	});
});

test("a plain message_end retires fallback Thinking before agent_end, but not a continuation", async () => {
	const finish = (extra = {}) =>
		live(acknowledgement, 3, {
			type: "message_end",
			message: {
				...message,
				content: [{ text: "All done." }],
				stop_reason: "stop",
				...extra,
			},
		});
	const fold = {
		activity_phase: "thinking",
		activity_phase_started_at: PHASE_STARTED_EPOCH - 1,
	};
	await paneFixture(PHASE_STARTED_MS, async (api) => {
		const transcript = finish();
		await api.render(fold, { transcript: acknowledgement });
		assert.match(api.line().textContent, respondingHeading);
		await api.render(fold, { transcript });
		assert.equal(api.line()?.textContent ?? null, null);
		assert.equal(api.clockIds().length, 0);
		await api.render(fold, { transcript, stopping: true });
		assert.match(api.line().textContent, /^stopping/i);
		await api.render(
			{ ...fold, activity_phase_started_at: PHASE_STARTED_EPOCH + 1 },
			{ transcript },
		);
		assert.match(api.line().textContent, thinkingHeading);
		await api.render(fold, {
			transcript: finish({ tool_calls: [{ id: "next" }] }),
		});
		assert.match(api.line().textContent, thinkingHeading);
		await api.render(fold, {
			transcript: live(transcript, 4, {
				type: "message_start",
				message: { ...message, id: "next" },
			}),
		});
		assert.match(api.line().textContent, thinkingHeading);
	});
});

test("withheld clocks still observe progress, release their timer, and leave overrides alone", async () => {
	await paneFixture(PHASE_STARTED_MS, async (api) => {
		const props = { transcript: acknowledgement, idleDisputed: true };
		await api.render(null, props);
		assert.equal(api.label(), "");
		assert.equal(api.clockIds().length, 1);
		await act(() => api.advance(1_000));
		assert.match(api.line().textContent, thinkingHeading);
		assert.equal(api.label(), "");
		assert.equal(api.clockIds().length, 0);
		await api.render(null, { ...props, stopping: true });
		assert.ok(api.line().textContent.startsWith("stopping the turn"));
		const workingLine = {
			phase: "responding",
			activity: { kind: "responding" },
			clock: false,
		};
		await api.render(null, { ...props, workingLine });
		await act(() => api.advance(6_000));
		assert.match(api.line().textContent, respondingHeading);
		assert.equal(api.clockIds().length, 0);
		await api.render(null, props);
		assert.equal(api.clockIds().length, 1);
		await api.render(null, {
			transcript: live(acknowledgement, 3, { type: "agent_end" }),
			waiting: false,
		});
		assert.equal(api.line(), null);
		assert.equal(api.clockIds().length, 0);
	});
});

test("a prose boundary changes the mounted line without settling or splitting the reply", async () => {
	const opened = live(paneTranscript, 1, start);
	const ack = live(opened, 2, update("Checking."));
	const paused = live(ack, 4, update("", { prose_ended: true }));
	const reply = live(paused, 6, update(" Here it is."));
	const fold = {
		activity_phase: "thinking",
		activity_phase_started_at: PHASE_STARTED_EPOCH - 9,
	};
	// Hold the fold fixed: it can date the pause but cannot prove a pause or
	// overrule fresh prose. The same row's boundary wins before any tick.
	await paneFixture(PHASE_STARTED_MS, async (api) => {
		await api.render(fold, { transcript: ack });
		assert.ok(api.line().textContent.toLowerCase().startsWith("responding"));
		await api.render(fold, { transcript: paused });
		assert.ok(api.line().textContent.startsWith("Thinking"));
		assert.equal(api.label(), "0s", "a phase change renders its own edge");
		await act(() => api.advance(1_000));
		assert.equal(api.label(), "10s", "the next tick uses the folded anchor");
		await api.render(fold, { transcript: reply });
		assert.ok(api.line().textContent.toLowerCase().startsWith("responding"));
	});
	assert.equal(paused.records.at(-1).text, "Checking.");
	assert.equal(paused.records.at(-1).streaming, true);
	assert.equal(reply.records.length, 2);
	assert.equal(reply.records.at(-1).text, "Checking. Here it is.");
	assert.equal(live(paused, 3, update(" stale")), paused);
	assert.equal(live(reply, 5, update("", { prose_ended: true })), reply);
	assert.equal(live(reply, 7, update("", { prose_ended: "true" })), reply);
	assert.equal(live(paused, 5, update("")), paused);
	assert.equal(
		ladder(base({ records: [runningRow("t", 1), ...paused.records] })).phase,
		"running",
	);
});

test("coalesced prose and the newest reconnect update carry the same activity edge", () => {
	const boundary = update("Checking.", { prose_ended: true });
	const phase = ({ records }) => ladder(base({ records })).phase;
	const joined = seed(
		EMPTY_TRANSCRIPT,
		4,
		snapshot("Checking.", { prose_ended: true }),
	);
	assert.equal(phase(joined), "thinking");
	assert.equal(phase(seed(joined, 5, snapshot("Checking."))), "thinking");
	const stale = seed(joined, 3, snapshot("Checking. Stale."));
	assert.equal(stale.records[0].text, "Checking.");
	assert.equal(phase(stale), "thinking");
	const continued = seed(joined, 6, snapshot("Checking. Done."));
	assert.equal(continued.records[0].text, "Checking. Done.");
	assert.equal(phase(continued), "responding");
	const ack = live(live(EMPTY_TRANSCRIPT, 1, start), 2, update("Checking."));
	for (const paused of [
		live(EMPTY_TRANSCRIPT, 3, boundary),
		live(ack, 3, update(" One moment.", { prose_ended: true })),
		seed(EMPTY_TRANSCRIPT, 3, boundary),
		seed(ack, 3, boundary),
		seed(
			ack,
			3,
			update(".", {
				message: { ...message, content: [{ type: "text", text: "Checking" }] },
				prose_ended: true,
			}),
		),
		seed(ack, 3, {
			...boundary,
			inline_ui: {
				version: 1,
				messages: { ack: { version: 1, text: boundary.delta, widgets: [] } },
			},
		}),
		seed(ack, 3, update("", { prose_ended: true })),
	]) {
		assert.equal(phase(paused), "thinking");
		assert.equal(paused.records.length, 1);
		assert.equal(paused.records[0].streaming, true);
		assert.equal(phase(live(paused, 4, update(" Answer."))), "responding");
	}
	const held = seed(ack, 4, boundary);
	assert.equal(held.records[0].text, "Checking.");
	assert.equal(phase(seed(held, 3, update(" stale"))), "thinking");
	const resumed = seed(held, 6, update(" Answer."));
	assert.equal(phase(resumed), "responding");
	assert.equal(phase(seed(resumed, 5, boundary)), "responding");
});

test("the pane's own call site hands the fold's zero to the band", async () => {
	/*
	 * M3, the half a rendered pane CAN answer. `waiting` IS `frontend.streaming`
	 * (`chat-page.tsx`), so a resumed pane cannot paint the band before the state
	 * carrying the fold is present: the mount below is the production sequence,
	 * and `WorkingLine`'s phase-change-only re-anchor therefore adopts the resumed
	 * anchor on this first frame.
	 *
	 * What it pins: the two property lines in `canonical-transcript.tsx` that
	 * carry `activity_phase` and `activity_phase_started_at` into
	 * `workingLineInputFor`. Remove either and the band mounts at its own zero.
	 * The test in the section after this one covers the memo's dependency array,
	 * which a single mount cannot see.
	 */
	await paneFixture(PHASE_STARTED_MS, async (api) => {
		await api.render({
			activity_phase: "thinking",
			activity_phase_started_at: PHASE_STARTED_EPOCH - 92,
		});
		assert.equal(
			api.label(),
			"1m32s",
			"the resumed snapshot's own phase zero reaches the band through the pane",
		);
		const line = api.line();
		assert.ok(line.textContent.startsWith("Thinking "));
		assert.equal(
			line.querySelectorAll(".lo-intent-shimmer-wave[data-run]").length,
			1,
		);
		assert.equal(line.querySelector("[data-chevron], svg, button"), null);
		assert.equal(
			line.querySelector("[data-working-elapsed]").getAttribute("aria-hidden"),
			"true",
		);
	});
});

test("a pane whose fold states nothing keeps the local zero", async () => {
	// The control for the case above, and the behaviour this change deliberately
	// does not move: no phase, no stamp, so the band counts from its own mount.
	await paneFixture(PHASE_STARTED_MS, async (api) => {
		await api.render({ activity_phase: "", activity_phase_started_at: null });
		assert.equal(api.label(), "0s");
	});
});

test("a paint's running claim wears no invented clock", async () => {
	/*
	 * DESIGN ROUND 1, D1. The paint carries one bit - a turn was running - and no
	 * start instant, so a clock counted from this mount is a fabricated age:
	 * `thinking 0s` ticking up, then jumping to `1h4m` when the snapshot landed.
	 * The label stands and the number is withheld until the snapshot replaces
	 * the claim with the turn's own state (`paintRunning && stale`).
	 */
	await paneFixture(PHASE_STARTED_MS, async (api) => {
		await api.render(
			{ activity_phase: "", activity_phase_started_at: null },
			{ waiting: false, paintRunning: true, stale: true },
		);
		assert.ok(api.line(), "the claim still paints the working line");
		assert.equal(
			api.label(),
			"",
			"and no number: this pane cannot date a turn it did not see start",
		);
	});
});

test("a reconnecting pane keeps its working line, and a terminal statement takes it", async () => {
	/*
	 * The call site's half of the operator incident (2026-10-07), through the
	 * SHIPPED pane rather than the model: `waiting` carries the pair's reading
	 * (the held `streaming` survives the gap - `chat-page.tsx`'s `turnAlive`)
	 * and `status` is the gap's own. Two facts:
	 *
	 * - reconnecting: the in-flight claim stays up. It blanked here on every
	 *   ~1.5-4 s reconnect, which is the defect; the frame this is about is
	 *   `reconnect-gap.stories.tsx`'s `RestoredRunning`.
	 * - terminal (`unavailable` with a failure): the pane renders its own failure
	 *   instead of the conversation, so the rung stands down even though the last
	 *   reading still says `streaming` - the same split the composer's hint reads
	 *   (`canonicalTranscriptTerminal`).
	 */
	await paneFixture(PHASE_STARTED_MS, async (api) => {
		await api.render(null, { status: "reconnecting" });
		assert.ok(
			api.line(),
			"a reconnecting pane with a streaming last reading keeps its working line",
		);
		assert.equal(
			api.line().querySelector(".lo-intent-shimmer-base")?.textContent,
			"Thinking",
		);
		assert.equal(
			api.line().querySelectorAll(".lo-intent-shimmer-wave[data-run]").length,
			1,
		);
		await api.render(null, {
			status: "unavailable",
			failure: streamFailureNotice(null),
		});
		assert.ok(!api.line(), "a terminal statement stands the line down");
	});
});

/*
 * --------------------------------------------------- the memo's dependency array
 *
 * The half a MOUNT cannot answer, and the reason it needs its own case rather
 * than a second render.
 *
 * A `useMemo` whose dependency array lost the fold pair returns the rung it
 * cached, and the only consumer of that rung is `WorkingLine`, whose anchor is
 * re-read on a PHASE change alone (design round 2's D3). A phase change is always
 * accompanied by a change to `transcript.records` — the derived phase is a
 * function of those records and of nothing else — and `records` is itself a
 * dependency, so a stale memo is not reachable through the rendered clock. The
 * array is therefore asserted where it lives, in the source, in the shape
 * `canonical-chat.test.mjs` already uses for a call site it cannot render.
 *
 * If a THIRD reader of this memo ever appears, this case fails loudly and its
 * count is what the author updates; that is the intended behaviour, because the
 * count is the contract.
 */
const PANE_SOURCE =
	"src/renderer/src/features/chat/canonical/canonical-transcript.tsx";

/** The pane's source with its comments removed, the way the sibling guards read it. */
const paneSource = readFileSync(PANE_SOURCE, "utf8")
	.replace(/\/\*[\s\S]*?\*\//g, "")
	.replace(/(^|[^:])\/\/[^\n]*/g, "$1");

const paneLines = paneSource.split("\n").map((line) => line.trim());

test("the pane's rung memo READS the fold and DEPENDS on it", () => {
	// Read, at the builder's call site: the pair is taken off `frontend` rather
	// than reached for through its index signature or defaulted to a literal.
	assert.match(
		paneSource,
		/foldedPhase:\s*frontend\?\.activity_phase,/,
		"the builder is handed the producer's phase",
	);
	assert.match(
		paneSource,
		/foldedPhaseStartedAt:\s*frontend\?\.activity_phase_started_at,/,
		"and the instant that phase began",
	);

	// Depended on, as a bare entry in some dependency array. A bare entry is the
	// only spelling that distinguishes a dependency from an argument: at the call
	// site both fields sit behind a `foldedPhase...:` prefix, so a line that is
	// exactly `frontend?.activity_phase,` can only be an array member.
	for (const field of [
		"frontend?.activity_phase,",
		"frontend?.activity_phase_started_at,",
	]) {
		assert.equal(
			paneLines.filter((line) => line === field).length,
			1,
			`${field} is exactly one entry of exactly one dependency array`,
		);
	}
});

test("R2-5: the wait clock's anchor survives a remount, through the retained entry", () => {
	/*
	 * The per-mount latch was the only holder after a switch-away inside the
	 * receipt-to-owner gap (the receipt deletes the draft row), so the remounted
	 * pane blanked the seconds - measured as the residual on agent review round
	 * 2's R2-5. The press's `submittedAt` now rides the registry entry, and the
	 * pane's read names it between the row and the latch. Both are read at the
	 * call site, the shape this suite already uses for call-site facts.
	 */
	const chatPage = readFileSync(
		"src/renderer/src/features/chat/components/chat-page.tsx",
		"utf8",
	)
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.replace(/(^|[^:])\/\/[^\n]*/g, "$1");
	// Hoisted to `const startingSince = ...` right above memoized `canonicalProp`.
	assert.match(
		chatPage,
		/(?:startingSince:|const startingSince =)\s*\n\s*draft\?\.submittedAt \?\?\s*\n\s*pendingNow\?\.submittedAt \?\?\s*\n\s*admitted\.current\?\.submittedAt \?\?\s*\n\s*null[,;]/,
		"the pane reads the entry before the per-mount latch",
	);
	assert.match(
		chatPage,
		/\bstartingSince,/,
		"the memoized canonical prop forwards startingSince",
	);
	assert.match(
		chatPage,
		/submittedAt: pendingNow\.submittedAt \?\? draft\?\.submittedAt,/,
		"and the latch's own snapshot prefers the entry's copy",
	);
});
