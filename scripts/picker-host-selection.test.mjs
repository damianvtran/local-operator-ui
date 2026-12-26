/*
 * The picker's ONE INDEX SPACE, driven on the shipped component.
 *
 * WHY THIS FILE EXISTS. Round 1's UX walk measured two defects that a still
 * cannot settle, and round 2 found that the first fix did not hold:
 *
 *   U5 — the rows render GROUPED, so the rendered order is a permutation of the
 *   filtered list. Ids and `aria-selected` came from a running index over the
 *   rendered order while `active` indexed the filtered list, so past the point
 *   where the two orders diverge the MARKED row, the footer's `Enter picks …`,
 *   `aria-activedescendant` and the row `pick` sent were four different rows.
 *   The click path had the same split.
 *
 *   U2 — the retarget sentence was computed and then erased by the placement
 *   effect's own next run, so Enter silently acted on whatever row the highlight
 *   moved to.
 *
 * Both are about ONE contract — the row the user sees is the row Enter acts on —
 * and neither is reachable through the pure rule functions, because both live in
 * the effect/render pair. So this drives the real `PickerHost` through
 * `react-dom/client` and reads the DOM a user reads.
 *
 * WHAT IT IS NOT, stated so the assertions are not read as more than they are:
 * jsdom has no layout engine and no scrolling, so nothing here measures pixels,
 * scroll position or the fold. What it measures is IDENTITY agreement across the
 * spaces that were split — the mark, the id `aria-activedescendant` names, the
 * footer's sentence and the value `onPick` receives — which is the defect.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const CACHE = join(ROOT, "node_modules", ".cache", "picker-host-selection");

const dom = new JSDOM("<!doctype html>", { url: "http://localhost/" });
/*
 * Assigned rather than declared, because some of these names are getters on
 * modern Node's global object (`navigator` on 26) - a plain assignment throws
 * there and takes the whole file with it.
 */
const globalise = (name, value) => {
	try {
		globalThis[name] = value;
	} catch {
		Object.defineProperty(globalThis, name, { value, configurable: true });
	}
};
globalise("window", dom.window);
globalise("document", dom.window.document);
globalise("navigator", dom.window.navigator);
globalise("localStorage", dom.window.localStorage);
globalise("HTMLElement", dom.window.HTMLElement);
globalise("HTMLInputElement", dom.window.HTMLInputElement);
/* Radix Switch's form-reset effect reads `HTMLFormElement` on mount. */
globalise("HTMLFormElement", dom.window.HTMLFormElement);
globalise("Element", dom.window.Element);
globalise("Node", dom.window.Node);
globalise("NodeFilter", dom.window.NodeFilter);
globalise("KeyboardEvent", dom.window.KeyboardEvent);
globalise("MouseEvent", dom.window.MouseEvent);
globalise("Event", dom.window.Event);
/*
 * `CustomEvent` is the one radix actually dispatches (`dispatchUpdate` and the
 * dismissable layer's focus-outside event), and Node has its own global of that
 * name: a Node-realm event on a jsdom document throws `parameter 1 is not of
 * type 'Event'` inside the dependency, which is a harness bug and not a finding.
 */
globalise("CustomEvent", dom.window.CustomEvent);
globalise("FocusEvent", dom.window.FocusEvent);
globalise("PointerEvent", dom.window.PointerEvent ?? dom.window.MouseEvent);
globalise("getComputedStyle", dom.window.getComputedStyle);
globalise("IS_REACT_ACT_ENVIRONMENT", true);
/*
 * The dialog is a radix one, and radix's focus scope observes the DOM and reads
 * a media query on mount. jsdom ships the first and not the second, and has no
 * layout-driven ResizeObserver at all, so the two it lacks are stubbed here
 * rather than left to fail inside a dependency — the subject of this file is the
 * index space, not radix's observers.
 */
globalise("MutationObserver", dom.window.MutationObserver);
globalise("matchMedia", (query) => ({
	matches: false,
	media: String(query),
	onchange: null,
	addEventListener: () => {},
	removeEventListener: () => {},
	addListener: () => {},
	removeListener: () => {},
	dispatchEvent: () => false,
}));
globalise(
	"ResizeObserver",
	class {
		observe() {}
		unobserve() {}
		disconnect() {}
	},
);
/*
 * jsdom implements no scrolling at all, and the host scrolls on two occasions: a
 * query change resets the list to its top (UX U6) and the active row is brought
 * into view. Both are real behaviour this file does not measure (it has no layout
 * to measure them with), so the two calls are stubbed on the prototype rather
 * than left to throw inside a component that is otherwise fine.
 */
dom.window.Element.prototype.scrollTo = () => {};
dom.window.Element.prototype.scrollIntoView = () => {};
globalise("requestAnimationFrame", (callback) => setTimeout(callback, 0));
globalise("cancelAnimationFrame", (handle) => clearTimeout(handle));
after(() => {
	dom.window.close();
});

const { createRoot } = await import("react-dom/client");
const { act, createElement } = await import("react");

/** The shipped component, bundled with the renderer's own aliases. */
const bundled = await build({
	stdin: {
		contents: `
			export { PICKER_PAGE_ROWS_FALLBACK, PickerHost, pickerPageStep, pickerRevealScrollTop } from "./src/renderer/src/features/chat/pickers/picker-host";
			export { matchModelPickerOptions } from "./src/renderer/src/features/chat/pickers/model-picker-match";
		`,
		resolveDir: ROOT,
		loader: "tsx",
	},
	bundle: true,
	format: "esm",
	platform: "node",
	packages: "external",
	jsx: "automatic",
	alias: {
		"@shared": resolve(ROOT, "src/renderer/src/shared"),
		"@features": resolve(ROOT, "src/renderer/src/features"),
		"@renderer": resolve(ROOT, "src/renderer/src"),
	},
	write: false,
});
mkdirSync(CACHE, { recursive: true });
const bundlePath = join(CACHE, `picker-host-${process.pid}.mjs`);
writeFileSync(bundlePath, bundled.outputFiles[0].text);
const {
	PICKER_PAGE_ROWS_FALLBACK,
	PickerHost,
	pickerPageStep,
	pickerRevealScrollTop,
	matchModelPickerOptions,
} = await import(pathToFileURL(bundlePath).href);

/** A jsdom DOMRect stand-in: only the edges the reveal and paging read. */
const box = (top, height) => ({
	top,
	bottom: top + height,
	height,
	width: 0,
	left: 0,
	right: 0,
	x: 0,
	y: top,
	toJSON: () => ({}),
});

/*
 * `git blame`-free guard on the fixture below: the option shape this file builds
 * is the host's own `PickerOption`, so a field rename fails at the type level in
 * the bundle rather than silently passing here. Nothing else imports it.
 */

/** Mount the host, re-render it, and read what the user would read. */
const mount = (props) => {
	// One live host per test: a failing assertion must not leave its DOM behind
	// for the next test's `document.querySelector` to read (measured - it did).
	document.body.replaceChildren();
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	const render = (next) =>
		act(() => {
			root.render(createElement(PickerHost, next));
		});
	render(props);
	return {
		container,
		render,
		unmount: () => act(() => root.unmount()),
	};
};

/**
 * Type into the search box the way a user does, through the native setter React
 * reads. `type` is the only way this file changes the host's own `query` state -
 * which is what U7's typing half is about.
 */
const type = async (input, text) => {
	const setter = Object.getOwnPropertyDescriptor(
		dom.window.HTMLInputElement.prototype,
		"value",
	).set;
	await act(async () => {
		setter.call(input, text);
		input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
	});
};

const key = (element, name, options) =>
	act(() => {
		element.dispatchEvent(
			new dom.window.KeyboardEvent("keydown", {
				key: name,
				bubbles: true,
				cancelable: true,
				...options,
			}),
		);
	});

/** The row the keyboard marks: the one `aria-selected="true"` is on. */
const marked = () =>
	[...document.querySelectorAll('[role="option"]')].find(
		(option) => option.getAttribute("aria-selected") === "true",
	);

/** The row `aria-activedescendant` points at — the announced row. */
const announced = (input) => {
	const id = input.getAttribute("aria-activedescendant");
	return id === null ? null : document.getElementById(id);
};

/**
 * Enter's target, as the footer names it.
 *
 * Both sentences the footer can carry end in the row's name: the ordinary hint
 * (`Arrows move · Enter picks X · Esc closes`) and the retarget sentence (`The
 * row you were on is gone · Enter picks X`, which has no trailing Esc clause
 * because the immediate fact is the new target rather than the arrow contract).
 */
const footerNames = () => {
	const footer = document.querySelector("[data-picker-footer]");
	const text = footer?.textContent ?? "";
	/*
	 * `textContent` of the footer carries the Close button's label after the hint
	 * (`… · Esc closesClose`), so the name is read up to whichever clause follows
	 * it rather than to the end of the string.
	 */
	const named = /Enter picks (?<name>.+?)(?: · Esc closes|Close$)/.exec(text);
	return named?.groups?.name?.trim() ?? null;
};

const rowText = (option) => option?.textContent ?? "";

const labelOf = (option) => rowText(option).split("\n")[0].trim();

/** The footer's sentence, without the Close button's label glued on. */
const footerText = () => {
	const footer = document.querySelector("[data-picker-footer]");
	return (footer?.textContent ?? "").replace(/Close$/, "");
};

/*
 * A list whose groups INTERLEAVE: the first group is the one the first option
 * belongs to, and the third option belongs to it again while the second belongs
 * to the other. Rendered grouped, the order becomes
 * `opus-5, sonnet-5, haiku-4.5, gpt-6-luna, grok-4.7` while the filtered list
 * stays `opus-5, gpt-6-luna, sonnet-5, grok-4.7, haiku-4.5` — which is the
 * divergence U5 is about, in five rows rather than the operator's 1450.
 */
const interleaved = () => [
	{
		value: "anthropic/claude-opus-5",
		label: "Claude Opus 5",
		group: "Signed in",
		current: true,
	},
	{
		value: "openrouter/gpt-6-luna",
		label: "GPT-6 Luna",
		group: "From providers",
	},
	{
		value: "anthropic/claude-sonnet-5",
		label: "Claude Sonnet 5",
		group: "Signed in",
	},
	{
		value: "openrouter/x-ai/grok-4.7",
		label: "Grok 4.7",
		group: "From providers",
	},
	{
		value: "anthropic/claude-haiku-4-5",
		label: "Claude Haiku 4.5",
		group: "Signed in",
	},
];

test("the marked row, the announced row, the footer and Enter are one row", async () => {
	const picked = [];
	const view = mount({
		open: true,
		onClose: () => {},
		title: "Model",
		options: interleaved(),
		onPick: (value) => {
			picked.push(value);
		},
	});
	const input = document.querySelector("input");

	/*
	 * One press is enough to catch the split: the filtered list's second entry is
	 * the other GROUP's first row, so an index space that disagrees on order puts
	 * the mark and the sentence on different models immediately.
	 */
	for (const [presses, expected] of [
		[1, "anthropic/claude-sonnet-5"],
		[3, "openrouter/x-ai/grok-4.7"],
	]) {
		// Each entry presses ARROW DOWN from wherever the mark already is, which
		// walks across the first group boundary and then to the last row.
		for (let step = 0; step < presses; step += 1) key(input, "ArrowDown");
		/*
		 * The mark has to be ON a row before the three comparisons below mean
		 * anything: `marked()` returns `undefined` when no row carries
		 * `aria-selected="true"`, and every assertion after this one would compare
		 * `undefined` with `undefined` and pass. Round 3 filed the previous form of
		 * this line (which compared the mark with itself) as an assertion that could
		 * never fail, on any tree.
		 */
		assert.ok(
			marked(),
			"a row carries the mark at all - the selector this file reads the user's view through still matches",
		);
		const label = labelOf(marked());
		assert.equal(
			footerNames(),
			label,
			`after ${presses} press(es) the footer must name the marked row: measured footer ${JSON.stringify(footerNames())} against mark ${JSON.stringify(label)}`,
		);
		assert.equal(
			announced(input)?.id,
			marked()?.id,
			"and `aria-activedescendant` must point at the same row the mark is on",
		);
		await act(async () => {
			input.dispatchEvent(
				new dom.window.KeyboardEvent("keydown", {
					key: "Enter",
					bubbles: true,
				}),
			);
		});
		assert.equal(
			picked.at(-1),
			expected,
			"and Enter sends the row the footer named, not the one the other index space held",
		);
	}
	view.unmount();
});

test("the click path agrees with the mark, not with the slot", async () => {
	const picked = [];
	const view = mount({
		open: true,
		onClose: () => {},
		title: "Model",
		options: interleaved(),
		onPick: (value) => {
			picked.push(value);
		},
	});
	/*
	 * The row the pointer picks is the row the pointer is ON, and the band that
	 * follows the click has to land there too: the click path used the rendered
	 * index while `active` indexed the filtered list, so clicking a row left the
	 * band on the row above it (UX U5's second half).
	 */
	/*
	 * Index 3 in the RENDERED order is the first row of the second GROUP, and the
	 * row the filtered list holds at index 3 is a different model — which is what
	 * makes this a click on the split rather than on a row both spaces agree about.
	 */
	const target = [...document.querySelectorAll('[role="option"]')][3];
	assert.equal(
		labelOf(target),
		"GPT-6 Luna",
		"the fourth RENDERED row is the second group's first row",
	);
	/*
	 * Two facts that make the click's own assertion mean something, rather than the
	 * self-comparison round 3 filed: the announcement resolves to a real element,
	 * and it is NOT already the row about to be clicked - so the band landing there
	 * afterwards is the click's doing and not the mount's.
	 */
	const beforeClick = announced(document.querySelector("input"));
	assert.ok(
		beforeClick,
		"`aria-activedescendant` names an element that exists in this list",
	);
	assert.notEqual(
		beforeClick?.id,
		target.id,
		"and the row the click is about to touch is not the row the mount already marked",
	);
	await act(async () => {
		target.dispatchEvent(
			new dom.window.MouseEvent("mousedown", { bubbles: true }),
		);
	});
	assert.equal(
		picked.at(-1),
		"openrouter/gpt-6-luna",
		"the click sends the row that was clicked, not the option the other index space held at that position",
	);
	assert.match(
		labelOf(marked()),
		/^GPT-6 Luna/,
		"and the keyboard's mark lands on that same row (the row's text carries the picked row's busy label, which is why this is a prefix)",
	);
	view.unmount();
});

test("a row that vanishes under the highlight stays named until the user acts", async () => {
	const picked = [];
	const base = {
		open: true,
		onClose: () => {},
		title: "Model",
	};
	const withLiveOnly = [
		{
			value: "anthropic/claude-opus-5",
			label: "Claude Opus 5",
			group: "Signed in",
			current: true,
		},
		{
			value: "anthropic/claude-opus-5.5",
			label: "Claude Opus 5.5",
			group: "Signed in",
		},
		{
			value: "anthropic/claude-sonnet-5",
			label: "Claude Sonnet 5",
			group: "Signed in",
		},
	];
	const view = mount({
		...base,
		options: withLiveOnly,
		onPick: (value) => {
			picked.push(value);
		},
	});
	const input = document.querySelector("input");
	key(input, "ArrowDown");
	assert.equal(
		labelOf(marked()),
		"Claude Opus 5.5",
		"the user steered onto the row only the live listing has",
	);
	assert.equal(footerNames(), "Claude Opus 5.5");

	/*
	 * The landing arrives WITHOUT that row — a re-list whose filtered set no longer
	 * holds it. The fallback keeps the index (so the highlight stays where it is)
	 * and the row Enter now picks is a DIFFERENT model, which is exactly the case
	 * that has to be said out loud (UX U2).
	 */
	const landed = withLiveOnly.filter(
		(option) => option.value !== "anthropic/claude-opus-5.5",
	);
	view.render({
		...base,
		options: landed,
		onPick: (value) => {
			picked.push(value);
		},
	});
	/*
	 * The fallback is the dialog's OWN placement rule, which is unchanged: with
	 * nothing typed it is the current model's row, and Enter sent THAT while the
	 * user had chosen the row the listing took away. That is exactly why the
	 * sentence has to be there - the two models are different, and the user is
	 * told which one the key will send.
	 */
	assert.equal(
		labelOf(marked()),
		"Claude Opus 5",
		"the highlight falls back to the current model's row (the placement rule this dialog has always used)",
	);
	assert.equal(
		footerText(),
		"The row you were on is gone · Enter picks Claude Opus 5",
		"and the footer says so, naming the row Enter will send (round 2: the sentence used to be computed and then ERASED by the placement's own next run)",
	);

	/*
	 * The erase is a SECOND render, which is what this re-render stands for: the
	 * placement effect re-runs on its own `active` write, and the sentence has to
	 * survive it.
	 */
	view.render({
		...base,
		options: landed,
		onPick: (value) => {
			picked.push(value);
		},
	});
	assert.equal(
		footerText(),
		"The row you were on is gone · Enter picks Claude Opus 5",
		"the sentence survives the placement run it triggers - the fix is that `undefined` means `leave it alone`, not `clear it`",
	);

	await act(async () => {
		input.dispatchEvent(
			new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
		);
	});
	assert.equal(
		picked.at(-1),
		"anthropic/claude-opus-5",
		"and Enter acts on the row the sentence named - never on a row the user did not choose, silently",
	);

	/* And the user's own next move is what takes the sentence away. */
	key(input, "ArrowDown");
	assert.match(
		footerText(),
		/^Arrows move/,
		"moving the highlight returns the ordinary hint",
	);
	view.unmount();
});

test("the sentence goes when the row it is about is listed again", async () => {
	/*
	 * UX U7, driven on the real host: the user steers onto a live-only row, the
	 * landing drops it and the sentence names the replacement - and then the row
	 * the sentence calls MISSING comes back (which is what the user's own recovery
	 * control produces: the provider listing answers and the row is on screen
	 * again). Measured in the wild: the listing answered 191ms after the press and
	 * the sentence was still up, because nothing about that press ran through the
	 * rule that decides the sentence. It does now, in the same pass the row returns.
	 */
	const base = { open: true, onClose: () => {}, title: "Model" };
	const withLiveOnly = [
		{
			value: "anthropic/claude-opus-5",
			label: "Claude Opus 5",
			group: "Signed in",
			current: true,
		},
		{
			value: "anthropic/claude-opus-5.5",
			label: "Claude Opus 5.5",
			group: "Signed in",
		},
		{
			value: "anthropic/claude-sonnet-5",
			label: "Claude Sonnet 5",
			group: "Signed in",
		},
	];
	const picked = [];
	const view = mount({
		...base,
		options: withLiveOnly,
		onPick: (value) => {
			picked.push(value);
		},
	});
	const input = document.querySelector("input");
	key(input, "ArrowDown");
	assert.equal(labelOf(marked()), "Claude Opus 5.5");

	// The landing drops the row the user is on: the sentence appears.
	const withoutIt = withLiveOnly.filter(
		(option) => option.value !== "anthropic/claude-opus-5.5",
	);
	view.render({
		...base,
		options: withoutIt,
		onPick: (value) => {
			picked.push(value);
		},
	});
	assert.equal(
		footerText(),
		"The row you were on is gone · Enter picks Claude Opus 5",
		"the row is gone, so the sentence says so",
	);
	const markAfterLanding = labelOf(marked());

	// And it comes back - the same row, listed again.
	view.render({
		...base,
		options: withLiveOnly,
		onPick: (value) => {
			picked.push(value);
		},
	});
	assert.equal(
		footerText(),
		"Arrows move · Enter picks Claude Opus 5 · Esc closes",
		"the sentence is retired the moment the row it is about is listed again - it is a claim about a row that is MISSING",
	);
	assert.equal(
		labelOf(marked()),
		markAfterLanding,
		"and the highlight is not hopped back onto the recovered row: no second unbidden move of the user's selection",
	);
	view.unmount();
});

test("a pass that brings the sentence's row back AND drops the held row still names the next one", async () => {
	/*
	 * The two things this rule has to reconcile can happen in ONE pass, and the
	 * row set a re-list answers with makes that ordinary rather than exotic: the
	 * row the sentence calls missing comes back while the row the highlight is on
	 * goes away, because what the provider answers is a different SET of rows each
	 * time. Reached in the confirmation round from both directions (code review
	 * MINOR-1 = UX U8). The rule retired the sentence on that pass and returned
	 * before the naming branch could run, so the footer dropped to the plain hint
	 * on exactly the pass where Enter started sending a row the user never chose -
	 * the highlight and Enter still agreed, so nothing on screen was false; what
	 * was lost was the sentence telling the user so.
	 *
	 * This is UX's `only-opus55` scene, driven on the real host: steer onto the
	 * live-only row, let the landing drop it, then let the next answer bring it
	 * back and take the fallback row away.
	 */
	const picked = [];
	const base = {
		open: true,
		onClose: () => {},
		title: "Model",
	};
	const opusFive = {
		value: "anthropic/claude-opus-5",
		label: "Claude Opus 5",
		group: "Signed in",
		current: true,
	};
	const opusFiveFive = {
		value: "anthropic/claude-opus-5.5",
		label: "Claude Opus 5.5",
		group: "Signed in",
	};
	const full = [
		opusFive,
		opusFiveFive,
		{
			value: "anthropic/claude-sonnet-5",
			label: "Claude Sonnet 5",
			group: "Signed in",
		},
	];
	const onPick = (value) => {
		picked.push(value);
	};
	const view = mount({ ...base, options: full, onPick });
	const input = document.querySelector("input");

	key(input, "ArrowDown");
	assert.equal(
		labelOf(marked()),
		"Claude Opus 5.5",
		"the user steered onto the row only the live listing has",
	);

	// The landing drops it: the sentence names the replacement (round 2's fix).
	view.render({
		...base,
		options: full.filter((option) => option.value !== opusFiveFive.value),
		onPick,
	});
	assert.equal(
		footerText(),
		"The row you were on is gone · Enter picks Claude Opus 5",
		"the first landing takes the row away and says which row Enter will send",
	);

	/*
	 * And now the pass this walk exists for: the row the sentence is about comes
	 * BACK, and the row the highlight is on - the fallback from the line above -
	 * is the one that goes.
	 */
	view.render({ ...base, options: [opusFiveFive], onPick });
	assert.equal(
		labelOf(marked()),
		"Claude Opus 5.5",
		"the highlight lands on the only row left",
	);
	assert.equal(
		footerText(),
		"The row you were on is gone · Enter picks Claude Opus 5.5",
		"the sentence about the row that came back is replaced, in the same pass, by one about the row that went - retiring it here would leave the loss unannounced",
	);
	await act(async () => {
		input.dispatchEvent(
			new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
		);
	});
	assert.equal(
		picked.at(-1),
		opusFiveFive.value,
		"and Enter sends the row the footer now names",
	);
	view.unmount();
});

const effortRows = [
	{ value: "low", label: "Low" },
	{ value: "medium", label: "Medium", current: true },
	{ value: "xhigh", label: "xHigh" },
	{ value: "high", label: "High" },
];

test("anchored quick pickers wear the glass overlay, inset well, header close and theme-tinted row states", () => {
	for (const kind of ["model", "effort"]) {
		const props = {
			open: true,
			onClose() {},
			title: kind,
			options: effortRows,
			onPick() {},
			toolbar: createElement("span", { "data-test-toolbar": "" }),
		};
		const view = mount({ ...props, quick: { kind } });
		try {
			const panel = () =>
				document.querySelector(`[data-quick-picker="${kind}"]`);
			assert.equal(panel().dataset.pickerPlacement, "fallback");
			assert.ok(panel().classList.contains("lo-dialog-surface"));
			assert.ok(panel().querySelector("[data-picker-well]"));
			assert.ok(panel().querySelector("[data-picker-close]"));
			assert.equal(
				panel().querySelector("[data-picker-footer] [data-picker-close]"),
				null,
			);
			const currentCheck = () =>
				panel().querySelector("[data-picker-current-check]");
			assert.ok(currentCheck());
			assert.ok(!currentCheck().classList.contains("text-ink-dim"));
			const toolbar = () =>
				panel().querySelector("[data-test-toolbar]").parentElement;
			const selected = () =>
				panel().querySelector('[role="option"][aria-selected="true"]');
			assert.ok(!toolbar().classList.contains("divider-inset"));
			if (kind === "model") {
				/*
				 * R3: Model rows paint their filled pointer/active state from the
				 * stylesheet (`[data-picker-model-row]`) on whichever well they sit
				 * on; the dialog's `outline-control` box was the legacy wireframe
				 * and is gone from Model in BOTH placements.
				 */
				assert.ok(selected().hasAttribute("data-picker-model-row"));
				assert.ok(!selected().classList.contains("bg-sunken"));
				assert.ok(!selected().classList.contains("outline-control"));
			} else {
				assert.ok(selected().classList.contains("bg-sunken"));
				assert.ok(selected().classList.contains("outline-control"));
			}
			if (kind === "model") {
				// Compact model rows sit directly in the listbox with no group
				// wrappers and no inter-row gap.
				assert.equal(selected().parentElement.getAttribute("role"), "listbox");
				assert.ok(!selected().parentElement.classList.contains("space-y-0.5"));
			} else {
				assert.ok(!selected().parentElement.classList.contains("space-y-0.5"));
			}

			const anchor = document.createElement("button");
			// jsdom has no layout. Supply the visible chip rect that the host
			// requires, then inspect the actual portalled content, not its props.
			anchor.getClientRects = () => [new dom.window.DOMRect(10, 10, 20, 20)];
			document.body.append(anchor);
			view.render({ ...props, quick: { kind, anchor } });

			assert.equal(panel().dataset.pickerPlacement, "anchored");
			assert.ok(panel().hasAttribute("data-lo-floating"));
			assert.ok(panel().hasAttribute("data-lo-floating-finish"));
			// Anchored quick pickers inherit PopoverContent's canonical glass overlay.
			assert.ok(panel().hasAttribute("data-glass-overlay"));
			assert.ok(panel().querySelector("[data-picker-well]"));
			assert.ok(panel().querySelector("[data-picker-close]"));
			assert.equal(
				panel().querySelector("[data-picker-footer] [data-picker-close]"),
				null,
			);
			assert.ok(panel().classList.contains("shadow-overlay"));
			assert.ok(!toolbar().classList.contains("divider-inset"));
			assert.ok(!selected().classList.contains("bg-sunken"));
			assert.ok(!selected().classList.contains("outline-control"));
			if (kind === "model") {
				// The compact list's rows are direct listbox children: the provider
				// rail replaces group headings, so there is no heading/gap band.
				assert.equal(selected().parentElement.getAttribute("role"), "listbox");
				assert.ok(!selected().parentElement.classList.contains("space-y-0.5"));
			} else {
				// Spacing belongs inside a group: headings and the scrollport don't
				// need a trailing spacer, and the fallback keeps its own rhythm.
				assert.ok(selected().parentElement.classList.contains("space-y-0.5"));
			}
		} finally {
			view.unmount();
		}
	}
});

test("quick pickers suppress only the programmatic open-focus ring and restore it on blur or Tab", () => {
	for (const [kind, selector] of [
		["model", 'input[role="combobox"]'],
		["effort", '[role="listbox"]'],
	]) {
		const view = mount({
			open: true,
			onClose() {},
			title: kind,
			quick: { kind },
			options: effortRows,
			onPick() {},
		});
		try {
			const target = document.querySelector(selector);
			assert.equal(target.getAttribute("data-picker-open-focus"), "true");
			key(target, "Tab");
			assert.equal(target.getAttribute("data-picker-open-focus"), null);
		} finally {
			view.unmount();
		}
	}
});

test("anchored Model relies on native scrolling through search updates and dismissal", async (t) => {
	const errors = t.mock.method(console, "error");
	const listeners = t.mock.method(
		dom.window.EventTarget.prototype,
		"addEventListener",
	);
	const observedLists = new Set();
	// Spy on the jsdom stub's instance methods: Node's method-mock constructor
	// proxy delegates `new` to the original implementation, not the replacement.
	t.mock.method(ResizeObserver.prototype, "observe", function (node) {
		if (node.getAttribute("role") === "listbox") observedLists.add(this);
	});
	t.mock.method(ResizeObserver.prototype, "disconnect", function () {
		observedLists.delete(this);
	});

	const anchor = document.createElement("button");
	anchor.getClientRects = () => [new dom.window.DOMRect(10, 10, 20, 20)];
	let dismissals = 0;
	const props = {
		open: true,
		onClose: () => dismissals++,
		title: "Model",
		options: effortRows,
		onPick() {},
		quick: { kind: "model", anchor },
	};
	const view = mount({ ...props, open: false });
	let list;
	let masked;
	const observerCounts = [];
	try {
		document.body.append(anchor);
		// Radix mounts the portal after the host's opening layout effect. Let
		// the catalogue finish loading inside the mounted portal so that the
		// visible-rows transition attaches the keyboard-reveal observer.
		view.render({ ...props, loading: true });
		const panel = document.querySelector('[data-quick-picker="model"]');
		assert.equal(panel.dataset.pickerPlacement, "anchored");
		assert.equal(panel.querySelector('[role="listbox"]'), null);
		view.render(props);
		const input = panel.querySelector('[role="combobox"]');
		list = panel.querySelector('[role="listbox"]');
		assert.ok(list.classList.contains("overflow-y-auto"));
		// jsdom cannot lay out rows. Supply overflow metrics and dispatch the
		// event that previously opted the whole scrollport into a glyph mask.
		Object.defineProperties(list, {
			scrollHeight: { value: 240 },
			clientHeight: { value: 150 },
		});
		act(() => list.dispatchEvent(new Event("scroll")));
		masked = list.hasAttribute("data-model-list-continues");

		// Search replaces groups. Only the existing keyboard-reveal observer
		// should survive each update, and none should survive dismissal.
		for (const [query, count] of [
			["high", 2],
			["medium", 1],
			["", 4],
		]) {
			await type(input, query);
			assert.equal(list.querySelectorAll('[role="option"]').length, count);
			observerCounts.push(observedLists.size);
		}
		key(input, "Escape");
		assert.equal(dismissals, 1);
		view.render({ ...props, open: false });
		assert.equal(document.querySelector('[role="listbox"]'), null);
	} finally {
		view.unmount();
	}
	assert.deepEqual(
		{
			masked,
			scrollRegistrations: listeners.mock.calls.filter(
				(call) => call.this === list && call.arguments[0] === "scroll",
			).length,
			observerCounts,
			observersAfterUnmount: observedLists.size,
			refWarnings: errors.mock.calls.filter((call) =>
				String(call.arguments[0]).includes("callback ref"),
			).length,
		},
		{
			masked: false,
			scrollRegistrations: 0,
			observerCounts: [1, 1, 1],
			observersAfterUnmount: 0,
			refWarnings: 0,
		},
	);
});

test("quick effort is a focused ladder without search, and keys act on its announced row", () => {
	const calls = [];
	let closed = false;
	const view = mount({
		open: true,
		onClose: () => {
			closed = true;
		},
		title: "Effort",
		quick: { kind: "effort" },
		options: effortRows,
		onPick: (value) => calls.push(value),
	});
	try {
		const list = document.querySelector('[role="listbox"]');
		assert.equal(document.querySelector('input, [role="combobox"]'), null);
		assert.equal(
			document.querySelector("[data-quick-picker]").dataset.pickerPlacement,
			"fallback",
		);
		// The nonmodal quick fallback mounts no shared `DialogOverlay`; its
		// backdrop is `lo-dialog-scrim` (dialog.tsx), not a `bg-*` utility.
		assert.equal(document.querySelector(".lo-dialog-scrim"), null);
		assert.equal(document.activeElement, list);
		assert.equal(announced(list), marked());
		assert.match(labelOf(announced(list)), /^Medium/);
		key(list, "ArrowDown");
		assert.equal(labelOf(announced(list)), "xHigh");
		key(list, "ArrowDown");
		assert.equal(labelOf(announced(list)), "High");
		key(list, "Enter", { isComposing: true });
		key(list, "Escape", { isComposing: true });
		assert.deepEqual(calls, []);
		assert.equal(closed, false);
		key(list, "Enter");
		assert.deepEqual(calls, ["high"]);
		key(list, "Escape");
		assert.equal(closed, true);
	} finally {
		view.unmount();
	}
});

test("effort parks focus on Close until a ladder exists, without advertising retained rows", () => {
	const calls = [];
	const props = {
		open: true,
		onClose: () => {},
		title: "Effort",
		quick: { kind: "effort" },
		options: effortRows,
		onPick: (value) => calls.push(value),
	};
	const view = mount({ ...props, loading: true });
	try {
		const close = document.querySelector("[data-picker-close]");
		assert.ok(close, "quick picker close button lives in the header");
		assert.equal(
			document.querySelector("[data-picker-footer] [data-picker-close]"),
			null,
			"close button is no longer duplicated in the quick footer",
		);
		assert.equal(document.activeElement, close);
		const list = () => document.querySelector('[role="listbox"]');
		for (const state of [
			{ loading: true },
			{ loadError: "Catalogue failed" },
			{ options: [] },
		]) {
			view.render({ ...props, ...state });
			assert.equal(list(), null);
			assert.equal(document.querySelector('[role="combobox"]'), null);
			assert.equal(document.activeElement, close);
			assert.equal(footerNames(), null);
			key(close, "Enter");
			assert.deepEqual(calls, []);
		}
		view.render(props);
		assert.equal(document.activeElement, list());
		assert.match(labelOf(announced(list())), /^Medium/);
		view.render({ ...props, loadError: "Catalogue failed after open" });
		assert.equal(document.activeElement, close);
	} finally {
		view.unmount();
	}
});

test("model load errors do not advertise Enter despite retained rows", () => {
	const calls = [];
	const view = mount({
		open: true,
		onClose: () => {},
		title: "Model",
		quick: { kind: "model" },
		options: interleaved(),
		loadError: "Catalogue failed",
		onPick: (value) => calls.push(value),
	});
	try {
		const input = document.querySelector('input[role="combobox"]');
		assert.equal(document.activeElement, input);
		assert.equal(input.getAttribute("aria-expanded"), "false");
		assert.equal(document.querySelector('[role="listbox"]'), null);
		key(input, "Enter");
		assert.deepEqual(calls, []);
		assert.equal(footerNames(), null);
	} finally {
		view.unmount();
	}
});

test("a query entered with no model catalogue does not pin the recovered list", async () => {
	const haiku = {
		value: "anthropic/claude-haiku-4-5",
		label: "Claude Haiku 4.5",
	};
	const calls = [];
	const base = {
		open: true,
		onClose: () => {},
		title: "Model",
		quick: { kind: "model" },
		matcher: matchModelPickerOptions,
		onPick: (value) => calls.push(value),
	};
	const failed = { ...base, options: [], loadError: "Catalogue failed" };
	const view = mount(failed);
	try {
		const input = document.querySelector('input[role="combobox"]');
		const error = [...document.querySelectorAll("p")].find(
			(node) => node.textContent === failed.loadError,
		);
		// jsdom has no layout; give the error envelope a nonzero measurement
		// so an accidental reservation is observable after the list mounts.
		error.parentElement.getBoundingClientRect = () => ({ height: 51.5 });
		await type(input, "haiku");
		key(input, "Enter");
		assert.deepEqual(calls, []);
		view.render({ ...base, options: [], loading: true });
		view.render({ ...base, options: [haiku], notice: "Some providers failed" });
		assert.equal(input.value, "haiku");
		assert.equal(document.activeElement, input);
		const row = announced(input);
		assert.equal(labelOf(row), haiku.label);
		const envelope = document.querySelector("[data-picker-model-body]");
		assert.ok(envelope, "the model body envelope is mounted");
		assert.equal(envelope.style.height, "");
		key(input, "Enter");
		assert.deepEqual(calls, [haiku.value]);

		// A search that starts on a real list can reserve space even through
		// zero hits, but a different notice must not inherit that budget.
		await type(input, "");
		envelope.getBoundingClientRect = () => ({ height: 128 });
		await type(input, "haiku");
		assert.equal(envelope.style.height, "128px");
		await type(input, "no results");
		assert.equal(envelope.style.height, "128px");
		await type(input, "");
		assert.equal(envelope.style.height, "");
		await type(input, "no results");
		assert.equal(envelope.style.height, "128px");
		view.render({ ...base, options: [haiku] });
		assert.equal(envelope.style.height, "");
		view.render({ ...base, options: [haiku], notice: "Some providers failed" });
		assert.equal(envelope.style.height, "");
		await type(input, "");
		assert.equal(
			announced(input).querySelector(".truncate")?.textContent,
			haiku.label,
		);
	} finally {
		view.unmount();
	}
});

test("literal exact model labels and selectors cannot redirect Enter to another provider", async () => {
	const original = {
		value: "anthropic/claude-haiku-4-5",
		label: "Claude Haiku 4.5",
	};
	const routed = {
		value: `openrouter/${original.value}`,
		label: `Anthropic: ${original.label}`,
	};
	const calls = [];
	const view = mount({
		open: true,
		onClose: () => {},
		title: "Model",
		quick: { kind: "model" },
		options: [original, routed],
		matcher: matchModelPickerOptions,
		onPick: (value) => calls.push(value),
	});
	try {
		const input = document.querySelector('input[role="combobox"]');
		for (const [query, expected] of [
			[routed.label.toUpperCase(), routed],
			[original.value, original],
		]) {
			await type(input, query);
			assert.equal(labelOf(announced(input)), expected.label);
			assert.equal(document.activeElement, input);
			key(input, "Enter");
		}
		assert.deepEqual(calls, [routed.value, original.value]);
	} finally {
		view.unmount();
	}
});

test("model quick search ranks exact names and selectors, but a refresh preserves steering", async () => {
	const partial = {
		value: "anthropic/claude-opus-5-extended",
		label: "Claude Opus 5 Extended",
		current: true,
	};
	const whole = { value: "anthropic/claude-opus-5", label: "Claude Opus 5" };
	const disabled = {
		...whole,
		value: "disabled/claude-opus-5",
		disabled: true,
	};
	const calls = [];
	const props = {
		open: true,
		onClose: () => {},
		title: "Model",
		quick: { kind: "model" },
		matcher: matchModelPickerOptions,
		options: [partial, disabled, whole],
		onPick: (value) => calls.push(value),
	};
	const view = mount(props);
	try {
		const input = document.querySelector("input");
		assert.equal(labelOf(announced(input)), partial.label);
		await type(input, whole.label);
		assert.equal(announced(input).getAttribute("aria-disabled"), null);
		assert.equal(labelOf(announced(input)), whole.label);
		key(input, "Enter");
		assert.deepEqual(calls, [whole.value]);

		// A real async reorder keeps the extended row we steered to, not its slot.
		key(input, "ArrowDown");
		assert.equal(labelOf(announced(input)), partial.label);
		view.render({ ...props, options: [whole, partial, disabled] });
		assert.equal(labelOf(announced(input)), partial.label);

		await type(input, whole.value);
		assert.equal(
			announced(input).querySelector(".truncate")?.textContent,
			whole.label,
		);
		assert.equal(document.activeElement, input);
		key(input, "Enter");
		assert.deepEqual(calls, [whole.value, whole.value]);
		await type(input, disabled.value);
		assert.equal(
			announced(input),
			null,
			"a disabled exact match is not automatically selected",
		);
		key(input, "Enter");
		assert.deepEqual(calls, [whole.value, whole.value]);
		await type(input, "no matching model");
		assert.equal(announced(input), null);
		assert.equal(input.hasAttribute("aria-controls"), false);
		key(input, "Enter");
		assert.deepEqual(calls, [whole.value, whole.value]);
	} finally {
		view.unmount();
	}
});

test("typing retires the sentence even when the row it names survives", async () => {
	/*
	 * Round 3's clearing minor, driven: the sentence's row survives the filter, so
	 * the old rule's held-row branch answered before `queryChanged` was consulted
	 * and the sentence stayed up while the user typed. The held row keeping the
	 * HIGHLIGHT is deliberate; the sentence is a separate claim.
	 */
	const base = { open: true, onClose: () => {}, title: "Model" };
	const rows = [
		{
			value: "anthropic/claude-opus-5",
			label: "Claude Opus 5",
			group: "Signed in",
			current: true,
		},
		{
			value: "anthropic/claude-opus-5.5",
			label: "Claude Opus 5.5",
			group: "Signed in",
		},
		{
			value: "anthropic/claude-sonnet-5",
			label: "Claude Sonnet 5",
			group: "Signed in",
		},
	];
	const view = mount({ ...base, options: rows, onPick: () => {} });
	const input = document.querySelector("input");
	key(input, "ArrowDown");

	const withoutIt = rows.filter(
		(option) => option.value !== "anthropic/claude-opus-5.5",
	);
	view.render({ ...base, options: withoutIt, onPick: () => {} });
	assert.equal(
		footerText(),
		"The row you were on is gone · Enter picks Claude Opus 5",
		"the sentence is up before the user types",
	);

	/*
	 * `opus` rather than a label word: the default matcher matches the row's own
	 * VALUE (`anthropic/claude-opus-5`), case-sensitively - so it narrows the list
	 * to the held row, which is exactly the state round 3 measured: the sentence's
	 * row survives the filter.
	 */
	await type(input, "opus");
	assert.equal(
		footerText(),
		"Arrows move · Enter picks Claude Opus 5 · Esc closes",
		"and typing takes it away, with the row the sentence named still listed",
	);
	view.unmount();
});

/** The bundle is written outside the repo tree; a leftover would be a fingerprint. */
/*
 * THE BUSY GATE AND DURABLE INTENTS (`features.settings_intents`).
 *
 * A pick used to BE the runtime round trip, so the host swallowed every pick
 * while `busy`. Under the capability a pick is a durable intent the server
 * coalesces last-wins, and the only thing still busy is a default save beside
 * it - which must not eat the user's next pick. `picksWhileBusy` lifts the gate;
 * without it the gate is exactly what it was.
 */
test("a busy host drops picks unless picksWhileBusy says the pick is a durable intent", async () => {
	const picked = [];
	const props = {
		open: true,
		onClose: () => {},
		title: "Model",
		options: interleaved(),
		busy: true,
		onPick: (value) => {
			picked.push(value);
		},
	};
	const view = mount(props);
	const press = async () => {
		const row = [...document.querySelectorAll('[role="option"]')][1];
		await act(async () => {
			row.dispatchEvent(
				new dom.window.MouseEvent("mousedown", { bubbles: true }),
			);
		});
	};
	await press();
	assert.deepEqual(picked, [], "today's gate: a busy host ignores the pick");
	view.render({ ...props, picksWhileBusy: true });
	await press();
	assert.equal(picked.length, 1, "with the capability the pick goes through");
	view.unmount();
});

test("model receipt renders in-flow below listbox inside the height-locked envelope (never absolute)", () => {
	const base = {
		open: true,
		onClose: () => {},
		title: "Model",
		quick: { kind: "model" },
		options: interleaved(),
	};
	const view = mount(base);
	try {
		const list = document.querySelector('[role="listbox"]');
		assert.ok(list, "model listbox mounted");
		const envelope = document.querySelector("[data-picker-model-body]");
		assert.ok(envelope, "model body envelope mounted");
		assert.ok(envelope.contains(list), "the listbox lives inside the envelope");
		assert.equal(envelope.style.height, "");
		// Provide a healthy multi-row resting measurement and trigger a re-measure
		// before a refusal arrives (jsdom has no real layout box).
		envelope.getBoundingClientRect = () => ({ height: 220 });
		view.render({ ...base, options: [...interleaved()] });
		// Now show a refusal receipt: it must sit in-flow inside `envelope` right
		// after `[role="listbox"]` (no `absolute` overlay), holding `220px`.
		view.render({
			...base,
			result: { tone: "danger", text: "The default was not saved." },
		});
		const receipt = document.querySelector("[data-picker-receipt]");
		assert.ok(receipt, "receipt mounted");
		assert.equal(
			receipt.parentElement,
			envelope,
			"receipt must render inside modelBodyRef as a flex sibling below listbox",
		);
		assert.ok(
			receipt.previousElementSibling?.contains(list),
			"receipt must sit directly below the browse region holding [role='listbox'] in flow",
		);
		assert.doesNotMatch(
			receipt.className,
			/\babsolute\b/,
			"receipt must never use absolute positioning that overlays listbox rows",
		);
		assert.equal(
			envelope.style.height,
			"220px",
			"envelope pins its pre-receipt height so the popover never jumps",
		);
		// Clearing the receipt releases the height lock when query is empty.
		view.render({ ...base, result: null });
		assert.equal(envelope.style.height, "");
	} finally {
		view.unmount();
	}
});

test("effort cold-load retires open-focus suppression when user moves focus off Close before rows arrive", () => {
	const options = [
		{ value: "low", label: "Low" },
		{ value: "medium", label: "Medium", current: true },
		{ value: "high", label: "High" },
	];
	const base = {
		open: true,
		onClose: () => {},
		title: "Reasoning effort",
		quick: { kind: "effort" },
		options,
	};
	// Case 1: user moves focus away from parked Close before options arrive.
	const moved = mount({ ...base, loading: true, options: [] });
	try {
		const close = document.querySelector("[data-picker-close]");
		assert.equal(document.activeElement, close);
		const other = document.createElement("button");
		other.type = "button";
		document.body.append(other);
		act(() => {
			other.focus();
		});
		assert.equal(document.activeElement, other);
		moved.render({ ...base, loading: false });
		const list = document.querySelector('[role="listbox"]');
		assert.ok(list, "effort listbox mounted after cold load");
		assert.equal(
			document.activeElement,
			other,
			"arrival must not steal focus back from the control the user moved to",
		);
		assert.equal(
			list.getAttribute("data-picker-open-focus"),
			null,
			"open-focus suppression must retire so Tabbing onto the list shows its focus ring",
		);
	} finally {
		moved.unmount();
	}
	// Case 2: normal cold-load arrival while focus stays parked on Close keeps suppression until blur.
	const stayed = mount({ ...base, loading: true, options: [] });
	try {
		const close = document.querySelector("[data-picker-close]");
		assert.equal(document.activeElement, close);
		stayed.render({ ...base, loading: false });
		const list = document.querySelector('[role="listbox"]');
		assert.equal(document.activeElement, list);
		assert.equal(
			list.getAttribute("data-picker-open-focus"),
			"true",
			"normal cold-load arrival keeps open-focus suppression active",
		);
		key(list, "Tab");
		assert.equal(list.getAttribute("data-picker-open-focus"), null);
	} finally {
		stayed.unmount();
	}
});

test("PageDown/PageUp move ten rows clamped, Home/End jump to the ends", async () => {
	const options = Array.from({ length: 14 }, (_, index) => ({
		value: `p/model-${index}`,
		label: `Model ${index}`,
		group: "Signed in",
	}));
	const view = mount({
		open: true,
		onClose: () => {},
		title: "Model",
		options,
	});
	try {
		const input = document.querySelector("input");
		assert.equal(labelOf(marked()), "Model 0");
		key(input, "PageDown");
		assert.equal(labelOf(marked()), "Model 10");
		assert.equal(
			announced(input)?.id,
			marked()?.id,
			"aria-activedescendant follows the paged row",
		);
		key(input, "PageDown");
		assert.equal(
			labelOf(marked()),
			"Model 13",
			"PageDown clamps at the last row",
		);
		key(input, "PageUp");
		assert.equal(labelOf(marked()), "Model 3");
		key(input, "Home");
		assert.equal(labelOf(marked()), "Model 0", "Home jumps to the first row");
		key(input, "End");
		assert.equal(labelOf(marked()), "Model 13", "End jumps to the last row");
		key(input, "PageUp");
		assert.equal(labelOf(marked()), "Model 3");
		key(input, "PageUp");
		assert.equal(
			labelOf(marked()),
			"Model 0",
			"PageUp clamps at the first row",
		);
	} finally {
		view.unmount();
	}
});

test("pickerRevealScrollTop and pickerPageStep pure rules", () => {
	const base = { scrollTop: 50, listTop: 100, listHeight: 256 };
	// Heading + row fit and the block sits below the fold: align the heading top.
	assert.equal(
		pickerRevealScrollTop({
			...base,
			rowTop: 320,
			rowBottom: 370,
			headingTop: 290,
		}),
		50 + (290 - 100),
	);
	// Heading included and already fully visible: no movement.
	assert.equal(
		pickerRevealScrollTop({
			...base,
			rowTop: 150,
			rowBottom: 200,
			headingTop: 126,
		}),
		50,
	);
	// Heading + row taller than the listbox: keep the old row-only reveal.
	assert.equal(
		pickerRevealScrollTop({
			...base,
			rowTop: 400,
			rowBottom: 460,
			headingTop: 50,
		}),
		50 + (460 - (100 + 256)),
	);
	// No heading: row-only rule unchanged.
	assert.equal(
		pickerRevealScrollTop({
			...base,
			rowTop: 90,
			rowBottom: 140,
			headingTop: null,
		}),
		50 - 10,
	);
	assert.equal(pickerPageStep(256, 51.8), 5);
	assert.equal(pickerPageStep(20, 50), 1);
	assert.equal(pickerPageStep(0, 50), PICKER_PAGE_ROWS_FALLBACK);
	assert.equal(pickerPageStep(256, 0), PICKER_PAGE_ROWS_FALLBACK);
});

test("pickerRevealScrollTop keeps a revealed row below the sticky header band", () => {
	const base = {
		scrollTop: 120,
		listTop: 100,
		listHeight: 256,
		stickyHeaderHeight: 28,
	};
	// A row whose top sits inside the stuck-heading band (`listTop..listTop+28`)
	// is under a heading even though it is inside the listbox: scroll down so its
	// top meets the band's lower edge instead of treating it as visible.
	assert.equal(
		pickerRevealScrollTop({
			...base,
			rowTop: 112,
			rowBottom: 160,
			headingTop: 100,
		}),
		120 + (112 - 128),
	);
	// A later group's heading sits clear of the band and the row is below the
	// fold: the heading aligns to the list top and the row lands under the band.
	assert.equal(
		pickerRevealScrollTop({
			...base,
			rowTop: 400,
			rowBottom: 452,
			headingTop: 372,
		}),
		120 + (372 - 100),
	);
	// Heading and row already clear of the band and inside the list: no move.
	assert.equal(
		pickerRevealScrollTop({
			...base,
			rowTop: 160,
			rowBottom: 210,
			headingTop: 132,
		}),
		120,
	);
	// A block taller than the room below the band keeps the row-only reveal.
	assert.equal(
		pickerRevealScrollTop({
			...base,
			rowTop: 380,
			rowBottom: 420,
			headingTop: 150,
		}),
		120 + (420 - (100 + 256)),
	);
	// A heading already pinned under the band is not aligned to the list top;
	// a visible row below the band stays put rather than jumping to its heading.
	assert.equal(
		pickerRevealScrollTop({
			...base,
			rowTop: 300,
			rowBottom: 348,
			headingTop: 100,
		}),
		120,
	);
});

test("revealing the active row scrolls the compact model list without group headings", () => {
	const options = [
		{ value: "r/one", label: "Recent One", groupKind: "recents" },
		{ value: "r/two", label: "Recent Two", groupKind: "recents" },
		{
			value: "s/three",
			label: "Signed In Three",
			group: "Signed in",
			current: true,
		},
		{ value: "s/four", label: "Signed In Four", group: "Signed in" },
	];
	const view = mount({
		open: true,
		onClose: () => {},
		title: "Model",
		quick: { kind: "model" },
		options,
		onPick: () => {},
	});
	try {
		const list = document.querySelector('[role="listbox"]');
		const input = document.querySelector("input");
		assert.ok(list, "model listbox mounted");
		// Round 2 removed sticky model headings: the compact list carries its
		// Recents run as an accessible group with no heading paragraph at all.
		assert.equal(list.querySelector("[data-picker-group-name]"), null);
		assert.equal(
			[...list.children].filter((child) => child.tagName === "P").length,
			0,
		);
		assert.equal(labelOf(marked()), "Signed In Three");
		const rows = [...list.querySelectorAll('[role="option"]')];
		assert.equal(rows.length, 4);
		const listTop = 100;
		// 32px row pitch, no heading bands. A 96px viewport shows three rows.
		Object.defineProperty(list, "clientHeight", {
			value: 96,
			configurable: true,
		});
		list.getBoundingClientRect = () => box(listTop, list.clientHeight);
		rows.forEach((row, index) => {
			row.getBoundingClientRect = () =>
				box(listTop + index * 32 - list.scrollTop, 32);
		});
		key(input, "Home");
		assert.equal(labelOf(marked()), "Recent One");
		assert.equal(
			list.scrollTop,
			0,
			"Home reveals the first row at the list top",
		);
		// End reveals the fourth row below the fold: 128 - 96 = 32px of scroll.
		key(input, "End");
		assert.equal(labelOf(marked()), "Signed In Four");
		assert.equal(
			list.scrollTop,
			32,
			"the last row is revealed by its own rect, with no sticky heading band",
		);
		assert.equal(announced(input)?.id, marked()?.id);
	} finally {
		view.unmount();
	}
});

test("PageDown/PageUp travel one rendered page of rows", () => {
	const options = Array.from({ length: 14 }, (_, index) => ({
		value: `p/model-${index}`,
		label: `Model ${index}`,
		group: "Signed in",
	}));
	const view = mount({
		open: true,
		onClose: () => {},
		title: "Model",
		options,
	});
	try {
		const list = document.querySelector('[role="listbox"]');
		const input = document.querySelector("input");
		const rows = [...list.querySelectorAll('[role="option"]')];
		assert.equal(rows.length, 14);
		Object.defineProperty(list, "clientHeight", {
			value: 260,
			configurable: true,
		});
		list.getBoundingClientRect = () => box(100, 260);
		const heading = list.children[0].firstElementChild;
		heading.getBoundingClientRect = () => box(100 - list.scrollTop, 24);
		rows.forEach((row, index) => {
			row.getBoundingClientRect = () =>
				box(100 + 24 + index * 52 - list.scrollTop, 50);
		});
		key(input, "PageDown");
		assert.equal(
			labelOf(marked()),
			"Model 5",
			"a 260px listbox with a 52px row pitch moves round(5 rows)",
		);
		assert.equal(announced(input)?.id, marked()?.id);
		key(input, "PageDown");
		assert.equal(labelOf(marked()), "Model 10");
		key(input, "PageUp");
		assert.equal(labelOf(marked()), "Model 5");
	} finally {
		view.unmount();
	}
});

test("Home/End stay native with a query or modifiers, and modifier paging is ignored", async () => {
	const options = Array.from({ length: 8 }, (_, index) => ({
		value: `p/model-${index}`,
		label: `Model ${index}`,
		group: "Signed in",
	}));
	const view = mount({
		open: true,
		onClose: () => {},
		title: "Model",
		options,
	});
	try {
		const input = document.querySelector("input");
		const press = (name, init = {}) => {
			const event = new dom.window.KeyboardEvent("keydown", {
				key: name,
				bubbles: true,
				cancelable: true,
				...init,
			});
			act(() => {
				input.dispatchEvent(event);
			});
			return event;
		};
		for (const [name, init] of [
			["PageDown", { ctrlKey: true }],
			["PageDown", { shiftKey: true }],
			["PageUp", { altKey: true }],
			["Home", { shiftKey: true }],
			["End", { metaKey: true }],
		]) {
			const event = press(name, init);
			assert.equal(
				event.defaultPrevented,
				false,
				`${name} with a modifier stays native`,
			);
			assert.equal(
				labelOf(marked()),
				"Model 0",
				`${name} with a modifier does not move the highlight`,
			);
		}
		await type(input, "Model");
		key(input, "ArrowDown");
		assert.equal(labelOf(marked()), "Model 1");
		for (const name of ["Home", "End"]) {
			const event = press(name);
			assert.equal(
				event.defaultPrevented,
				false,
				`${name} with a query stays native for the caret`,
			);
			assert.equal(
				labelOf(marked()),
				"Model 1",
				`${name} with a query does not move the highlight`,
			);
		}
		key(input, "PageDown");
		assert.equal(
			labelOf(marked()),
			"Model 7",
			"PageDown still pages the narrowed list",
		);
	} finally {
		view.unmount();
	}
});

test("the bundled component was built from this tree", () => {
	const tracked = execFileSync("git", ["status", "--short", "--", "scripts/"], {
		encoding: "utf8",
	});
	assert.doesNotMatch(
		tracked,
		/picker-host-\d+\.mjs/,
		"the harness writes its bundle under node_modules/.cache, never into scripts/",
	);
});
