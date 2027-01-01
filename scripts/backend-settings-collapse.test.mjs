import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { unlink, writeFile } from "node:fs/promises";
import { after, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

/*
 * THE READER'S OWN SEQUENCE — collapse the index, then search it — driven
 * through the SHIPPED component.
 *
 * `backend-settings-tiers.test.mjs` asserts the DECISION (`allOpenTargets`): an
 * unfiltered press leaves the filter's collapse set empty, a filtered press
 * leaves the reader's layout alone. That arm cannot see whether the component
 * still CALLS it, and the gap is not theoretical: the reviewer put the handler
 * back to its pre-fix inline form with `allOpenTargets` exported and untouched,
 * and the committed suite stayed green while the shipped defect returned —
 * `Collapse all` then `provider` leaving two matched sections collapsed under a
 * "35 results in 6 sections" line, and a cleared query ending on a query-shaped
 * layout (agent review round 3, M4). The line that was found wrong twice is the
 * CALL, so the call is what this file renders.
 *
 * What it can and cannot claim: jsdom has no layout engine, so "the row is on
 * screen" is asserted as the component's own contract — the row is rendered and
 * no ancestor is `hidden` — not as geometry. Pixel claims live in the committed
 * frames and the geometry rig, which is where they belong.
 *
 * The harness is this repository's committed one for a rendered surface:
 * esbuild bundles the shipped component against the renderer's own aliases
 * (`scripts/backend-error-surfaces.test.mjs` renders this same component), and
 * the DOM is jsdom with a real `react-dom/client` root, as
 * `scripts/composer-tip-react.test.mjs` does.
 */

// React DOM feature-detects input events at import time, so give it a document
// before loading it rather than activating its legacy IE event polyfill. The
// component's reveal effect uses `requestAnimationFrame`, which jsdom only owns
// when it is visual - the release cases at the end of this file drive that
// effect, so the flag is ON.
const bootstrapDOM = new JSDOM("<!doctype html><html><body></body></html>", {
	pretendToBeVisual: true,
});
/*
 * jsdom's window IS the DOM, but it is not the global environment the bundled
 * component runs in: Radix's select and switch primitives reference
 * `HTMLFormElement` / `HTMLSelectElement` as bare globals, which jsdom defines
 * on its window and Node does not define at all, so a mount throws
 * `ReferenceError: HTMLFormElement is not defined` from a passive effect. Every
 * property the window owns is therefore promoted, not just `window` and
 * `document`.
 */
for (const key of Object.getOwnPropertyNames(bootstrapDOM.window)) {
	if (key === "window" || key === "self" || key === "globalThis") continue;
	if (key in globalThis) continue;
	try {
		globalThis[key] = bootstrapDOM.window[key];
	} catch {
		// A few of jsdom's own accessors refuse to be read out of context; the
		// ones the components need (`HTML*Element`, `Event`, `getComputedStyle`)
		// are plain constructors and do not.
	}
}
globalThis.window = bootstrapDOM.window;
globalThis.document = bootstrapDOM.window.document;
// Match the repository's React18 DOM harnesses: act owns these updates; without
// the flag React misclassifies the environment and floods each row with warnings.
const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
/*
 * The reveal effect's two jsdom holes, stubbed the way this repo's other
 * DOM-driven suites stub them (`completion-view-ack.test.mjs`,
 * `projects-entry-scroll.test.mjs`): `Element.scrollIntoView` is not
 * implemented, and the effect builds its row selector with a BARE `CSS.escape`,
 * which needs a global jsdom does not provide.
 */
globalThis.CSS = { escape: (value) => String(value) };
bootstrapDOM.window.Element.prototype.scrollIntoView = () => {};
const { createRoot } = await import("react-dom/client");
after(() => {
	bootstrapDOM.window.close();
	globalThis.window = undefined;
	globalThis.document = undefined;
	globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
});

/*
 * The bridge has to exist before the module graph is evaluated: without
 * `window.api.desktop` the renderer takes its browser-dev HTTP branch, which is
 * not the code that ships. The two queries are seeded below, so this answers
 * only if something unexpected asks.
 */
globalThis.window.api = {
	desktop: { request: async () => ({ status: 200, body: {} }) },
};

const bundle = await build({
	stdin: {
		contents: `
			import { createElement } from "react";
			export { QueryClient, QueryClientProvider } from "@tanstack/react-query";
			export { desktopKeys } from "./src/renderer/src/shared/api/local-operator/desktop-hooks";
			export { backendSettingsKeys, BackendSettingsSection } from "./src/renderer/src/features/settings/components/backend-settings-section";
			export { createElement };
		`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	mainFields: ["module", "main"],
	conditions: ["import"],
	// The renderer's aliases are tsconfig paths, not node resolutions.
	alias: {
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
	},
	// React stays external so the bundle shares ONE copy with this file's own
	// imports: two copies give the component a different dispatcher than the one
	// `act` drives. `packages: "external"` is what keeps react-dom's own CJS
	// internals out of an ESM bundle, where its `require("react")` cannot resolve.
	external: [
		"react",
		"react-dom",
		"react/jsx-runtime",
		"@tanstack/react-query",
	],
	packages: "external",
	// Stylesheets carry no assertion here and Node cannot import them.
	loader: { ".css": "empty" },
	jsx: "automatic",
	write: false,
});

// Written to a real file rather than imported as a data: URL: modules resolved
// from a data: URL have no base path for the renderer's aliases.
const bundlePath = new URL(
	"./_backend-settings-collapse.bundle.mjs",
	import.meta.url,
);
await writeFile(bundlePath, bundle.outputFiles[0].text);
after(() => unlink(bundlePath).catch(() => {}));

const {
	QueryClient,
	QueryClientProvider,
	createElement,
	backendSettingsKeys,
	desktopKeys,
	BackendSettingsSection,
} = await import(bundlePath.href);

/** The configured fixture: the wire the surface was built against. */
const payload = JSON.parse(
	readFileSync(
		"scripts/fixtures/backend-settings-registry-configured.json",
		"utf8",
	),
);

const mount = async (t, props = {}) => {
	/*
	 * Teardown is armed FIRST, before anything this function creates exists. It is
	 * registered ON THE TEST (`t.after`, "after this test, however it ended")
	 * rather than written at the end of each test's body, because that placement
	 * only ever ran on the green path: a throw anywhere in a body leaves the rest
	 * unexecuted, and the tree this file mounted is then still live with nothing
	 * left to unmount it.
	 *
	 * Why FIRST, and not after `createRoot` (the placement this file first
	 * shipped with, one line above the render): entered there it still hangs. The
	 * two `setQueryData` seeds below are what hold the event loop, so a throw
	 * after them and before the teardown registers reproduces the original
	 * failure exactly - MEASURED with a probe throwing at the container append,
	 * `timeout 30` gave exit 124 at 30.0s with the warning stream and no summary;
	 * the same probe with the seeds removed exits 1 in 0.7s, and a teardown doing
	 * nothing but `client.clear()` exits it in 0.8s. The seeded query cache is
	 * the holder. Reachable without contrivance: `setQueryData` shape drift, a
	 * changed prop contract on `BackendSettingsSection`, or a Radix primitive
	 * jsdom does not provide all fail inside the body rather than on an
	 * assertion, and the red run then presents as a hang again.
	 *
	 * So each resource is torn down only if it exists, and the cache is cleared in
	 * a `finally` - an unmount that throws must not skip the one step that
	 * releases the loop. MEASURED on all three throw paths with this in place - a
	 * throw before `createRoot`, inside the render `act`, and after it - each
	 * exits 1 in about a second with a full summary naming the thrown error.
	 *
	 * WHY ANY OF IT MATTERS: once the mounted tree is left standing the process
	 * runs forever. The tree keeps the event loop open - Radix's popper and the
	 * reveal effect re-arm per frame and every render warns - so a bounded run
	 * produces a stream of warnings, no summary at all (node prints it only when
	 * the process is free to finish) and exit 124 under `timeout`. Wired into CI
	 * that way, a broken handler appears as a HANG rather than as a failing test,
	 * and a hang is the one result that gets retried until it looks flaky.
	 *
	 * WHICH MUTATION IS WHICH, because the first version of this comment named
	 * the wrong one. The handler reverted VERBATIM to its pre-fix inline form
	 * (from `dafc7f007^`, with `allOpenTargets` left exported and intact) fails
	 * all THREE cases - `tests 3 / pass 0 / fail 3`, summary 1.7s in (3.6s wall).
	 * The `pass 2 / fail 1` figure belongs to the LAYOUT-ONLY partial revert:
	 * pre-fix `setOpened`/`setClosed` writes with this tree's
	 * `setFilterClosed(new Set(targets.filter))` kept, which fails only the third
	 * case, summary 1.4s in. Both exit 1 within seconds with a summary, which is
	 * the property this file is for; a reader reverting to reproduce the hang will
	 * see three failures, not one.
	 */
	/* `const` record rather than `let` declarations: biome's `useConst` is right
	 * that each field is written once, and the teardown above has to be armed
	 * before any of them exists. */
	const mounted = {};
	t.after(async () => {
		await act(async () => {
			try {
				mounted.root?.unmount();
			} finally {
				// React Query arms a garbage-collection timer per cached query, and the
				// default is five minutes: without this the timers outlive the assertions
				// and hold the event loop, so three sub-second tests cost five minutes of
				// CI. (`mount` also pins `gcTime: 0`, which is what keeps a PASSING run
				// quick; this is the belt to that braces, and clearing the cache on the
				// way out is what a test wants anyway - the next mount seeds its own
				// client.)
				mounted.client?.clear();
			}
		});
		mounted.container?.remove();
	});
	mounted.client = new QueryClient({
		defaultOptions: {
			// Seeded rather than fetched: this file is about one handler's effect
			// on what renders, not about the wire.
			queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
			// `gcTime: 0` rather than the 5-minute default, and not for speed of
			// assertions: the default arms a garbage-collection timer per query that
			// holds the Node event loop open for five minutes AFTER the last
			// assertion, so three sub-second tests cost five minutes of CI. Zero
			// keeps a mounted query's data (the observers are active throughout each
			// test) and drops it the moment the tree unmounts, which is what a test
			// wants.
			gcTime: 0,
		},
	});
	mounted.client.setQueryData(desktopKeys.capabilities, {
		desktop_available: true,
		features: { settings: 1 },
	});
	mounted.client.setQueryData(backendSettingsKeys.all, payload);
	mounted.container = document.createElement("div");
	document.body.append(mounted.container);
	mounted.root = createRoot(mounted.container);
	await act(async () => {
		mounted.root.render(
			createElement(
				QueryClientProvider,
				{ client: mounted.client },
				createElement(BackendSettingsSection, props),
			),
		);
	});
	return mounted;
};

/**
 * Re-render the same root with new props: how a /settings navigation target
 * ARRIVES for an already-mounted page (the palette jump keeps the page's own
 * state, `palette-search.ts:1331`, so `focusKey` changes under a live filter).
 */
const rerender = async (mounted, props) => {
	await act(async () => {
		mounted.root.render(
			createElement(
				QueryClientProvider,
				{ client: mounted.client },
				createElement(BackendSettingsSection, props),
			),
		);
	});
};

const click = async (el) => {
	assert.ok(el, "the control this step presses must be rendered");
	await act(async () => {
		el.dispatchEvent(
			new bootstrapDOM.window.MouseEvent("click", { bubbles: true }),
		);
	});
};

const type = async (el, value) => {
	assert.ok(el, "the search field must be rendered");
	await act(async () => {
		// React's `onChange` reads the DOM property's setter, not the attribute.
		const setter = Object.getOwnPropertyDescriptor(
			bootstrapDOM.window.HTMLInputElement.prototype,
			"value",
		).set;
		setter.call(el, value);
		el.dispatchEvent(new bootstrapDOM.window.Event("input", { bubbles: true }));
	});
};

const button = (name) =>
	[...document.querySelectorAll("button")].find(
		(el) => el.textContent.trim() === name,
	);

const search = () =>
	document.querySelector(
		'input[aria-label="Filter this list by name, description or key"]',
	);

const openSections = () =>
	[...document.querySelectorAll("[data-settings-section]")].filter(
		(el) => el.getAttribute("data-open") === "true",
	).length;

/*
 * Node's runner sets NO default per-test timeout, so a body that never settles
 * parks the run instead of failing it: a test awaiting a forever-pending
 * promise never returns, reports no failure, and exits 124 under a bound. This
 * file's green run is ~2s for all three cases, so 30s is ~15x its cost and
 * turns that shape into a failure. It does NOT bound the other shape - tests
 * that finish and then leave the process unable to exit, which is the hang this
 * file's `t.after` removes; a per-test timeout cannot see a leak that outlives
 * every test, so the Desktop Tests job carries its own `timeout-minutes` for
 * that one.
 */
const TEST_TIMEOUT_MS = 30_000;

/** The component's own visibility contract: rendered, and no ancestor hidden. */
const rowShown = (key) => {
	const el = document.querySelector(`[data-setting-key="${key}"]`);
	return Boolean(el) && el.closest("[hidden]") === null;
};

const CONTROL_WHITESPACE = /\s+/g;
const MODIFIED_COUNT_SUFFIX = /^Modified\s*\d+$/;
const arrivalManifest = JSON.parse(
	readFileSync(
		"scripts/fixtures/backend-settings-arrival-manifest.json",
		"utf8",
	),
);

test(
	"the shipped Basic surface exposes the frozen header, filter and arrival identities",
	{ timeout: TEST_TIMEOUT_MS },
	async (t) => {
		const mounted = await mount(t);
		const headers = [
			...mounted.container.querySelectorAll("[data-settings-section]"),
		].map((node) => node.getAttribute("data-settings-section"));
		assert.deepEqual(headers, arrivalManifest.sectionIds);
		const rows = [...mounted.container.querySelectorAll("[data-setting-key]")]
			.filter((node) => node.closest("[hidden]") === null)
			.map((node) => node.getAttribute("data-setting-key"));
		assert.deepEqual(rows, arrivalManifest.arrivalKeys);
		const bar = search().closest(".flex.flex-wrap");
		const controls = [...bar.querySelectorAll("input, button")].map((node) =>
			(node.getAttribute("aria-label") ?? node.textContent)
				.replace(CONTROL_WHITESPACE, " ")
				.trim()
				.replace(MODIFIED_COUNT_SUFFIX, "Modified"),
		);
		assert.deepEqual(controls, arrivalManifest.filterControls);
		assert.equal(
			rowShown("retry.accountSelectionPolicy"),
			false,
			"no policy promotion into Basic",
		);
		await type(search(), "retry.accountSelectionPolicy");
		assert.equal(
			rowShown("retry.accountSelectionPolicy"),
			true,
			"search must reveal the canonical backend enum",
		);
		// jsdom binds identities/interactions, not layout or native tab geometry.
		// Approved before/after browser frames and real focus/height remain required.
	},
);

test(
	"Collapse all, then a search: the search force-opens what it matched",
	{ timeout: TEST_TIMEOUT_MS },
	async (t) => {
		await mount(t);

		await click(button("Collapse all"));
		assert.equal(
			openSections(),
			0,
			"Collapse all with no filter up collapses the index",
		);

		await type(search(), "provider");
		assert.ok(
			openSections() > 0,
			`a query force-opens the sections it matched; ${openSections()} were open`,
		);
		assert.ok(
			rowShown("hosting"),
			"the matched row is rendered and its section body is not hidden",
		);
	},
);

test(
	"Collapse all with the tier shown, then a search: same, for all 22 sections",
	{ timeout: TEST_TIMEOUT_MS },
	async (t) => {
		await mount(t);

		await click(button("Show advanced"));
		await click(button("Collapse all"));
		assert.equal(openSections(), 0, "the tier-revealed index is collapsed");

		await type(search(), "provider");
		assert.ok(
			openSections() > 0,
			`every matched section is force-opened; ${openSections()} were open`,
		);
		assert.ok(
			rowShown("hosting"),
			"the matched row is rendered rather than counted and hidden",
		);
	},
);

test(
	"Collapse all during a search stays out of the reader's own layout",
	{ timeout: TEST_TIMEOUT_MS },
	async (t) => {
		await mount(t);

		await type(search(), "provider");
		assert.ok(rowShown("hosting"), "the query shows its match to begin with");

		await click(button("Collapse all"));
		assert.equal(openSections(), 0, "the press collapses the list on screen");

		await type(search(), "");
		assert.equal(
			openSections(),
			// One per section holding an arrival key: model, composer, approvals,
			// `session`, `session_delegated`, fork, web tools and voice (its
			// `voice.summary_always` row; see ARRIVAL_FOCUSABLE_CENSUS in
			// backend-settings-tiers.test.mjs).
			8,
			"clearing the query restores the arrival layout, not a query-shaped one",
		);
		assert.ok(rowShown("hosting"), "and Model's own row is on screen again");
	},
);

test(
	"the Speech to text group owns both recording rows: Backend settings drops them only when told to",
	{ timeout: TEST_TIMEOUT_MS },
	async (t) => {
		/*
		 * `keymap.push_to_talk` is an advanced registry row, so it is found by
		 * searching its key (the same route the policy-enum case above uses).
		 * Without the promotion flag the generic editor shows it; with it, the
		 * Keyboard shortcuts group is the one editor and the list does not repeat it.
		 */
		const mounted = await mount(t);
		await type(search(), "keymap.push_to_talk");
		assert.equal(
			rowShown("keymap.push_to_talk"),
			true,
			"unpromoted, the registry row is the editor and search finds it",
		);
		await rerender(mounted, { hideSpeechShortcuts: true });
		assert.equal(
			rowShown("keymap.push_to_talk"),
			false,
			"promoted, the registry list does not repeat the row",
		);
	},
);

/*
 * ------------------------------------------------------------------ *
 * The deep link under a live filter (agent review round 1, F2)
 * ------------------------------------------------------------------ *
 * The palette's `Settings: <key>` row navigates to `/settings?setting=<key>`
 * and the route keeps the page's state (`palette-search.ts:1331`), so a jump
 * lands under whatever filter the reader had typed. The section then has two
 * decisions to agree with the ROW LIST (which folds `presentSetting`): whether
 * the filter excludes the destination (clear it; the navigation named a key),
 * and whether the destination is on screen yet. Both used to fold the raw wire
 * copy, so a filter on a word only the registry's phrasing carries ("720",
 * "48") kept its text while the row list excluded the row - the deep link
 * opened the section with its destination hidden.
 */

/** The delegated age row: the deep-link destination these cases jump to. */
const DELEGATED_AGE_KEY = "session.cleanup.delegated.max_age_hours";

/** Whether the reveal has put focus inside the named row yet. */
const focusedInto = (key) => {
	const row = document.querySelector(`[data-setting-key="${key}"]`);
	return row?.contains(document.activeElement) ?? false;
};

/** Wait for the reveal loop's rAF frames, bounded rather than assumed. */
const settleReveal = async (key) => {
	for (let i = 0; i < 20 && !focusedInto(key); i++) {
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 25));
		});
	}
};

test(
	"a palette jump under a filter the presented copy does not match clears the filter and shows the row (agent review round 1, F2)",
	{ timeout: TEST_TIMEOUT_MS },
	async (t) => {
		const mounted = await mount(t, { initialFilter: "720" });
		/*
		 * The defect's precondition: "720" lives only in the registry's raw help
		 * ("2 to 720"), and the row list folds the desktop's copy - so the age row
		 * is filtered OUT while the filter sits in the box.
		 */
		assert.equal(
			rowShown(DELEGATED_AGE_KEY),
			false,
			"the raw-only word excludes the destination from the list",
		);
		await rerender(mounted, { focusKey: DELEGATED_AGE_KEY });
		/*
		 * The jump's contract: a filter the destination does not match is cleared
		 * (the navigation named a key, and a key that cannot be seen is not a
		 * destination), and the named row is on screen.
		 */
		assert.equal(
			search().value,
			"",
			"the filter the destination cannot match is cleared",
		);
		assert.ok(rowShown(DELEGATED_AGE_KEY), "the named row is rendered");
		await settleReveal(DELEGATED_AGE_KEY);
		assert.ok(
			focusedInto(DELEGATED_AGE_KEY),
			"the reveal focuses the row the deep link named",
		);
	},
);

test(
	"a palette jump under a filter the presented copy DOES match keeps the reader's filter (agent review round 1, F2)",
	{ timeout: TEST_TIMEOUT_MS },
	async (t) => {
		const mounted = await mount(t, { initialFilter: "retention" });
		// "retention" is in the age row's PRESENTED help - the copy the row list
		// and its search fold - so the row is on screen to begin with, and the
		// reader's filter must survive the jump rather than being cleared because
		// the raw copy never says the word.
		assert.ok(
			rowShown(DELEGATED_AGE_KEY),
			"the presented help's word admits the row",
		);
		await rerender(mounted, { focusKey: DELEGATED_AGE_KEY });
		assert.equal(
			search().value,
			"retention",
			"a filter the destination matches is kept",
		);
		assert.ok(
			rowShown(DELEGATED_AGE_KEY),
			"and the named row is still on screen",
		);
	},
);

/** A row whose control is gated OFF in the fixture: its input renders `disabled`. */
const GATED_KEY = "session.cleanup.max_sessions";

test(
	"a deep link to a gated row lands focus on the row, because its disabled control cannot take it (design review round 1, D5)",
	{ timeout: TEST_TIMEOUT_MS },
	async (t) => {
		const mounted = await mount(t);
		await rerender(mounted, { focusKey: GATED_KEY });
		assert.ok(rowShown(GATED_KEY), "the named row is rendered");
		const row = document.querySelector(`[data-setting-key="${GATED_KEY}"]`);
		const control = row.querySelector("[data-setting-control] input");
		assert.ok(
			control?.disabled,
			"precondition: the gate is off, so the control is disabled",
		);
		await settleReveal(GATED_KEY);
		/*
		 * `focus()` on a `:disabled` input is a silent no-op, so a reveal that
		 * asked the control alone left focus wherever the dialog had put it (the
		 * plate) while painting the row as "arrived". The row is the landing.
		 */
		assert.equal(
			document.activeElement,
			row,
			"focus is on the row itself, not left where it was",
		);
		assert.equal(
			row.tabIndex,
			-1,
			"the row was made focusable without joining the tab order",
		);
	},
);

test("registry saves preserve failed rows and submit each edit only once", async (t) => {
	const calls = [];
	const server = structuredClone(payload);
	const previous = window.api.desktop.request;
	t.after(() => {
		window.api.desktop.request = previous;
	});
	window.api.desktop.request = async (request) => {
		calls.push(request.op);
		if (request.op === "settings.list")
			return { status: 200, body: { result: structuredClone(server) } };
		if (request.key === "display.reasoning")
			return { status: 422, body: { detail: "Refused by daemon" } };
		const row = server.settings.find((s) => s.key === request.key);
		row.value = request.value;
		return { status: 200, body: { result: structuredClone(row) } };
	};
	const { container } = await mount(t, { initialFilter: "display" });
	for (const key of ["display.shimmer", "display.reasoning", "display.rail"]) {
		await click(
			container.querySelector(`[data-setting-key="${key}"] [role=switch]`),
		);
	}
	await click(button("Save all"));

	assert.deepEqual(calls, [
		"settings.edit",
		"settings.edit",
		"settings.edit",
		"settings.list",
	]);
	assert.ok(container.textContent.includes("Refused by daemon"));
	assert.equal(container.querySelectorAll('[role="alert"]').length, 1);
	assert.ok(
		container.querySelector(
			'[data-setting-key="display.reasoning"] [role="alert"]',
		),
	);
	assert.equal(
		container
			.querySelector('[data-setting-key="display.shimmer"] [role=switch]')
			.getAttribute("aria-checked"),
		"false",
	);
});

test("submitting twice cannot double-write or erase a new edit during reconciliation", async (t) => {
	const server = structuredClone(payload);
	const previous = window.api.desktop.request;
	t.after(() => {
		window.api.desktop.request = previous;
	});
	const patch = Promise.withResolvers();
	const refresh = Promise.withResolvers();
	const calls = [];
	window.api.desktop.request = async (request) => {
		calls.push(request.op);
		if (request.op === "settings.list") return refresh.promise;
		return patch.promise;
	};
	const { container } = await mount(t, { initialFilter: "display.shimmer" });
	const toggle = () =>
		container.querySelector(
			'[data-setting-key="display.shimmer"] [role=switch]',
		);
	await click(toggle());
	await click(button("Save all"));
	assert.equal(toggle().disabled, true);
	const busy = [...container.querySelectorAll("button")].find(
		(b) => b.disabled && b.textContent.includes("Saving"),
	);
	assert.ok(busy);
	await click(busy);
	assert.deepEqual(calls, ["settings.edit"]);
	const row = server.settings.find((s) => s.key === "display.shimmer");
	row.value = false;
	row.is_default = false;
	await act(async () => {
		patch.resolve({ status: 200, body: { result: structuredClone(row) } });
		await new Promise((r) => setTimeout(r, 5));
	});
	assert.equal(toggle().disabled, false);
	assert.equal(toggle().getAttribute("aria-checked"), "false");
	assert.equal(button("Save all"), undefined);
	await click(toggle());
	await act(async () => {
		refresh.resolve({ status: 200, body: { result: server } });
		await new Promise((r) => setTimeout(r, 5));
	});
	assert.deepEqual(calls, ["settings.edit", "settings.list"]);
	assert.equal(toggle().getAttribute("aria-checked"), "true");
	assert.ok(button("Save all"));
});
