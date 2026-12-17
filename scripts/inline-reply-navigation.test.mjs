import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { after, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { act, createRef, createElement as h } from "react";

const { window } = new JSDOM("<!doctype html><body></body>", {
	url: "http://localhost/",
});
const frames = new Map();
let frame = 0;
Object.assign(globalThis, {
	window,
	document: window.document,
	Element: window.Element,
	HTMLElement: window.HTMLElement,
	MutationObserver: window.MutationObserver,
	getComputedStyle: window.getComputedStyle,
	IS_REACT_ACT_ENVIRONMENT: true,
	requestAnimationFrame(fn) {
		frames.set(++frame, fn);
		return frame;
	},
	cancelAnimationFrame(id) {
		frames.delete(id);
	},
	ResizeObserver: class {
		observe() {}
		disconnect() {}
	},
});
after(() => window.close());
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");
const src = `${process.cwd()}/src/renderer/src`;
const bundle = await build({
	stdin: {
		resolveDir: `${src}/features/chat/canonical`,
		contents: `
		export { InlineUiHost } from './inline-ui-host';
		export { InlineUiProvider, inlineCardSlot } from './inline-ui-context';
		export { InlineReplyNavigation } from './inline-reply-navigation';
		export { acceptInlineReply, useInlineReplyRows } from './inline-reply-delivery';
		export {
			__resetInlineCardDismissals,
			dismissInlineCards,
			forgetInlineCardDismissals,
			inlineCardFingerprint,
			isInlineCardDismissed,
			writeInlineCardDismissed,
		} from '@shared/store/inline-card-dismissals';`,
	},
	bundle: true,
	write: false,
	platform: "node",
	format: "cjs",
	jsx: "automatic",
	define: { "import.meta.env": "{}" },
	external: ["react", "react-dom"],
	alias: {
		"@shared": `${src}/shared`,
		"@features": `${src}/features`,
		"@assets": `${src}/assets`,
	},
	loader: { ".css": "empty", ".svg": "text", ".png": "dataurl" },
});
const loaded = { exports: {} };
new Function("require", "module", "exports", bundle.outputFiles[0].text)(
	createRequire(import.meta.url),
	loaded,
	loaded.exports,
);
const {
	InlineUiHost,
	InlineUiProvider,
	inlineCardSlot,
	InlineReplyNavigation,
	acceptInlineReply,
	useInlineReplyRows,
	__resetInlineCardDismissals,
	dismissInlineCards,
	forgetInlineCardDismissals,
	inlineCardFingerprint,
	isInlineCardDismissed,
	writeInlineCardDismissed,
} = loaded.exports;
const actions = {
	type: "actions",
	title: "Plan",
	items: [
		{ target: "agents", label: "Browse" },
		{ prompt: "Try A", label: "A" },
		{ target: "settings:general", label: "Settings" },
		{ prompt: "Try B", label: "B" },
	],
};
const preferences = {
	type: "preferences",
	title: "Plan",
	fields: [
		{ id: "one", kind: "single", label: "View", options: ["A", "B"] },
		{
			id: "many",
			kind: "multi",
			label: "Tags",
			options: Array.from({ length: 11 }, (_, i) => `Tag ${i}`),
		},
	],
};
const row = (id, ...values) => ({
	kind: "assistant",
	id,
	text: "",
	inlineUi: {
		text: "",
		widgets: values.map((value) => ({ offset: 0, value })),
	},
});
const rect = (top, height) => ({ top, bottom: top + height, height });
function paint() {
	for (const [id, fn] of frames) {
		frames.delete(id);
		fn();
	}
}
const key = (target, digit, options = {}) => {
	const event = new window.KeyboardEvent("keydown", {
		key: digit,
		bubbles: true,
		cancelable: true,
		...options,
	});
	act(() => {
		target.dispatchEvent(event);
	});
	return event.defaultPrevented;
};
const click = (el) => act(() => el.click());

const MARKDOWN_INLINE_BASE_RE =
	/\.lo-markdown\s*>\s*\[data-lo-inline-ui\]\s*\{[^}]*margin-block:\s*1\.5rem;/;
const FINGERPRINT_HEX_RE = /^[0-9a-f]{16}$/;
const MARKDOWN_INLINE_INTERACTIVE_RE =
	/\.lo-markdown\s*>\s*:is\(\[data-lo-inline-ui="actions"\],\s*\[data-lo-inline-ui="preferences"\]\)\s*\{[^}]*margin-block:\s*0\.75rem;/;
const MARKDOWN_INLINE_FIRST_RE =
	/\.lo-markdown\s*>\s*\[data-lo-inline-ui\]:first-child\s*\{[^}]*margin-block-start:\s*0;/;
const MARKDOWN_INLINE_LAST_RE =
	/\.lo-markdown\s*>\s*\[data-lo-inline-ui\]:last-child\s*\{[^}]*margin-block-end:\s*0;/;
const MARKDOWN_INLINE_FORBIDDEN_SECTION_RE =
	/\.lo-markdown\s*>\s*section\[data-lo-inline-ui\]\s*\{/;
const GLASS_HAIRLINE_COMPENSATION_RE =
	/html\[data-glass~="canvas"\]\s*:is\([^}]*?\[data-glass-region="canvas"\][^}]*?\[data-glass-region="canvas-content"\][^}]*?\[data-glass-region="canvas-backing"\][^}]*?\[data-glass-region="panel"\][^}]*?\)\s*:is\(\s*\[data-lo-inline-ui="actions"\],\s*\[data-lo-inline-ui="preferences"\],\s*\[data-inline-todos\],\s*\[data-inline-unanswered\]\s*\),\s*html\[data-glass~="pane"\]\s*\[data-glass-region="pane"\]\s*:is\(\s*\[data-lo-inline-ui="actions"\],\s*\[data-lo-inline-ui="preferences"\],\s*\[data-inline-todos\],\s*\[data-inline-unanswered\]\s*\)\s*\{\s*--color-hairline:\s*color-mix\(\s*in srgb,\s*var\(--lo-ink\)\s*calc\(var\(--lo-glass-control-mix\)\s*\*\s*50%\),\s*var\(--lo-hairline\)\s*\);\s*\}/;

// Render the real provider, widgets and navigator. Only scroll geometry and
// the row-window reveal are supplied by the test instead of the desktop host.
function pane(t, records, initial = {}) {
	const el = document.body.appendChild(document.createElement("div"));
	const root = createRoot(el);
	const ref = createRef();
	const staged = [];
	const reveals = [];
	const landings = [];
	const shown = new Set(records.map((record) => record.id));
	const state = {
		conversation: "a",
		records,
		shown,
		onComposeReply: (reply) => {
			staged.push(reply);
			return true;
		},
		...initial,
	};
	function render() {
		const { conversation, records, onComposeReply, onReveal } = state;
		root.render(
			h(
				InlineUiProvider,
				{ conversation, onComposeReply },
				h(
					"div",
					{ ref, tabIndex: 0, "data-lo-canonical-transcript": "" },
					...records.flatMap((record) =>
						shown.has(record.id) && record.text === record.inlineUi.text
							? record.inlineUi.widgets.map(({ value }, index) => {
									const slot = inlineCardSlot(record.id, index);
									return h(InlineUiHost, { key: slot, slot, value });
								})
							: [],
					),
				),
				h(InlineReplyNavigation, {
					key: conversation,
					records,
					containerRef: ref,
					onReveal:
						onReveal ??
						(async (id) => {
							reveals.push(id);
							shown.add(id);
							flushSync(render);
						}),
				}),
			),
		);
	}
	const mount = (changes = {}) => {
		Object.assign(state, changes);
		act(render);
		paint();
	};
	mount();
	const region = ref.current;
	region.getBoundingClientRect = () => rect(0, 400);
	Object.defineProperty(region, "clientHeight", { value: 400 });
	region.addEventListener("focusin", paint);
	const query = (selector) => el.querySelector(selector);
	const all = (selector) => [...el.querySelectorAll(selector)];
	const count = () =>
		Number(query("[data-inline-unanswered]")?.dataset.inlineUnanswered ?? 0);
	window.HTMLElement.prototype.scrollIntoView = function () {
		landings.push(this.closest("[data-inline-card]").dataset.inlineCard);
	};
	let unmounted = false;
	const unmount = () => {
		if (unmounted) return;
		unmounted = true;
		act(() => root.unmount());
		el.remove();
	};
	t.after(() => {
		unmount();
		__resetInlineCardDismissals();
	});
	return {
		region,
		query,
		all,
		mount,
		unmount,
		count,
		staged,
		reveals,
		landings,
		shown,
	};
}

test("only the focused pane routes digits: visible keyboard focus > motion > center; scroll clears hover", (t) => {
	const a = pane(t, [row("a", preferences)]);
	const b = pane(t, [row("a", preferences)]);
	for (const view of [a, b]) {
		const [one, many] = view.all("[data-inline-choices]");
		one.getBoundingClientRect = () => rect(180, 40);
		many.getBoundingClientRect = () => rect(310, 70);
	}
	const [one, many] = a.all("[data-inline-choices]");
	const hover = () => {
		many.dispatchEvent(new window.MouseEvent("pointermove", { bubbles: true }));
		paint();
	};
	a.region.focus();
	paint();
	assert.equal(a.query("[data-inline-active]"), one);
	assert.equal(a.query("[aria-keyshortcuts='2']").value, "B");
	assert.equal(key(a.region, "1"), true);
	assert.equal(key(a.region, "2"), true);
	assert.deepEqual(
		a.all("input:checked").map((input) => input.value),
		["B"],
	);
	hover();
	assert.equal(a.query("[data-inline-active]"), many);
	assert.equal(a.all("[aria-keyshortcuts]").length, 10);
	assert.equal(many.querySelectorAll("kbd").length, 10);
	assert.equal(key(a.region, "0"), true);
	assert.equal(many.querySelectorAll("button")[9].ariaPressed, "true");
	key(a.region, "0");
	assert.equal(many.querySelectorAll("button")[9].ariaPressed, "false");
	assert.equal(a.staged.length, 0);
	a.region.dispatchEvent(new window.Event("scroll"));
	paint();
	assert.equal(a.query("[data-inline-active]"), one);
	const radio = a.query("input");
	radio.closest("label").getBoundingClientRect = () => rect(180, 40);
	radio.focus();
	hover();
	assert.equal(a.query("[data-inline-active]"), one);
	one.getBoundingClientRect = () => rect(-90, 40);
	a.region.dispatchEvent(new window.Event("scroll"));
	paint();
	assert.equal(document.activeElement, radio);
	assert.equal(a.query("[data-inline-active]"), many);
	key(radio, "1");
	assert.equal(many.querySelector("button").ariaPressed, "true");
	b.region.focus();
	paint();
	assert.equal(a.query("[data-inline-active]"), null);
	assert.equal(key(a.region, "1"), false);
	assert.equal(key(b.region, "1"), true);
	assert.equal(b.query("input:checked").value, "A");
});

test("never owns typing, overlays, gates, modifiers, repeats, composition or read-only views", (t) => {
	const p = pane(t, [row("r", actions)]);
	const group = p.query("[data-inline-choices]");
	group.getBoundingClientRect = () => rect(90, 100);
	p.region.focus();
	for (const option of [
		"repeat",
		"isComposing",
		"metaKey",
		"shiftKey",
		"ctrlKey",
		"altKey",
	])
		assert.equal(key(p.region, "1", { [option]: true }), false);
	for (const invalid of ["3", "0", "12", "F1"])
		assert.equal(key(p.region, invalid), false);
	for (const markup of [
		"<input>",
		"<textarea></textarea>",
		"<select></select>",
		'<div contenteditable="true"></div>',
		'<div role="textbox"></div>',
		'<button role="dialog"></button>',
		"<button data-lo-ask-bar></button>",
		"<button data-inline-ask></button>",
		"<button data-approval-escape></button>",
	]) {
		const wrapper = p.region.appendChild(document.createElement("div"));
		wrapper.innerHTML = markup;
		const field = wrapper.firstElementChild;
		field.tabIndex = 0;
		field.focus();
		group.dispatchEvent(
			new window.MouseEvent("pointermove", { bubbles: true }),
		);
		paint();
		assert.equal(key(field, "1"), false, markup);
		wrapper.remove();
	}
	p.region.focus();
	const modal = document.body.appendChild(document.createElement("aside"));
	modal.setAttribute("role", "dialog");
	modal.dataset.state = "open";
	assert.equal(key(p.region, "1"), false);
	modal.remove();
	p.region.setAttribute("inert", "");
	assert.equal(key(p.region, "1"), false);
	p.region.removeAttribute("inert");
	p.mount({ onComposeReply: undefined });
	assert.equal(key(p.region, "1"), false);
	assert.equal(p.count(), 0);
	assert.equal(p.staged.length, 0);
});

test("prompt digits skip navigation and Settings, stage without sending and retire only after acceptance", (t) => {
	const p = pane(t, [row("r", actions)]);
	p.query("[data-inline-choices]").getBoundingClientRect = () => rect(150, 100);
	p.region.focus();
	paint();
	assert.deepEqual(
		p
			.all("[data-inline-action-kind]")
			.map((el) => el.getAttribute("aria-keyshortcuts")),
		[null, "1", null, "2"],
	);
	assert.equal(key(p.region, "2"), true);
	const [reply] = p.staged;
	assert.equal(reply.kind, "prompt");
	assert.equal(reply.text, "Try B");
	assert.equal(p.count(), 1);
	assert.equal(p.query("[data-inline-action-sent]"), null);
	act(() => reply.sheet.setState({ sending: true }));
	assert.ok(p.query("[data-inline-dismiss]").disabled);
	assert.equal(key(p.region, "1"), false);
	act(() => {
		reply.sheet.setState({ sending: false });
		reply.onAccepted();
	});
	assert.equal(p.count(), 0);
	assert.equal(key(p.region, "1"), false);
	p.shown.clear();
	p.mount();
	p.shown.add("r");
	p.mount();
	assert.ok(p.query("[data-inline-action-sent]").textContent.includes("B"));
	assert.equal(p.count(), 0);
});

test("card count, dismissal and selections survive virtual remounts, not another session or replacement payload", (t) => {
	const records = [
		row("same", preferences, preferences),
		row("route", { ...actions, items: [actions.items[0]] }),
		{ ...row("stale", preferences), text: "corrected" },
	];
	const p = pane(t, records);
	assert.equal(p.count(), 2);
	click(p.query("input"));
	click(p.query("[data-inline-preferences-review]"));
	const [reply] = p.staged;
	p.mount({ onComposeReply: () => false });
	click(p.query("[data-inline-dismiss]"));
	assert.equal(p.count(), 2);
	p.mount({
		onComposeReply: (next) => {
			p.staged.push(next);
			return true;
		},
	});
	click(p.query("[data-inline-dismiss]"));
	assert.deepEqual(p.staged.at(-1), { kind: "cancel", source: reply.source });
	assert.equal(p.count(), 1);
	assert.equal(document.activeElement, p.query("[data-inline-reopen]"));
	p.shown.clear();
	p.mount();
	assert.equal(p.count(), 1);
	p.shown.add("same");
	p.mount({ conversation: "b" });
	assert.equal(p.count(), 2);
	assert.equal(p.query("input:checked"), null);
	p.mount({ conversation: "a", records: structuredClone(records) });
	click(p.query("[data-inline-reopen]"));
	assert.equal(p.count(), 2);
	assert.equal(p.all("input:checked").length, 1);
	assert.equal(p.query("input").checked, true);
	act(() => reply.sheet.setState({ sent: true }));
	assert.equal(p.count(), 1);
	p.mount({
		records: [row("same", { ...preferences, title: "Revised" }, preferences)],
	});
	assert.equal(p.count(), 2);
	assert.equal(p.query("input:checked"), null);
});

test("remounts keep a staged prompt; replacing its payload cancels only the old source", (t) => {
	const p = pane(t, [row("card", actions)]);
	click(p.query('[data-inline-action-kind="prompt"]'));
	const [reply] = p.staged;
	p.shown.clear();
	p.mount({ records: [row("card", structuredClone(actions))] });
	assert.equal(p.staged.length, 1);
	p.shown.add("card");
	p.mount({ records: [row("card", preferences)] });
	assert.deepEqual(p.staged.at(-1), { kind: "cancel", source: reply.source });
	act(() => reply.onAccepted());
	assert.equal(p.count(), 1);
});

test("next/previous wrap and reveal the exact widget, including equal offsets in a windowed row", async (t) => {
	const p = pane(t, [
		row("old", preferences, actions),
		row("new", preferences),
	]);
	p.shown.delete("old");
	p.mount();
	assert.equal(p.count(), 3);
	for (const direction of [1, 1, -1, -1, 1])
		await act(async () => {
			p.query(`[data-inline-jump="${direction}"]`).click();
		});
	assert.deepEqual(p.reveals, ["old"]);
	assert.deepEqual(
		p.landings,
		[
			["old", 0],
			["old", 1],
			["old", 0],
			["new", 0],
			["old", 0],
		].map((args) => inlineCardSlot(...args)),
	);
	assert.equal(p.staged.length, 0);
});

test("interactive cards share the transparent hairline frame and collapsed spacing while data figures stay unframed", (t) => {
	const dataFigures = [
		{ type: "bar", title: "Regional sales", data: [["North", 7]] },
		{
			type: "line",
			title: "Daily trend",
			data: [
				["Mon", 3],
				["Tue", 5],
			],
		},
		{
			type: "histogram",
			title: "Latency buckets",
			data: [
				["0-10ms", 4],
				["10-20ms", 9],
			],
		},
		{
			type: "pie",
			title: "Traffic share",
			data: [
				["Direct", 6],
				["Search", 4],
			],
		},
		{
			type: "scatter",
			title: "Latency vs load",
			xLabel: "Load",
			yLabel: "Latency",
			data: [
				[1, 2],
				[3, 4],
			],
		},
		{
			type: "series",
			title: "Quarterly",
			mode: "grouped",
			labels: ["Q1", "Q2"],
			series: [
				{ label: "A", values: [4, 7] },
				{ label: "B", values: [2, 5] },
			],
		},
		{
			type: "heatmap",
			title: "Activity",
			columns: ["Mon", "Tue"],
			rowLabels: ["AM", "PM"],
			rows: [
				[1, 2],
				[3, 4],
			],
		},
		{
			type: "table",
			title: "Exact totals",
			columns: ["Region", "Count"],
			rows: [["North", "7"]],
		},
		{
			type: "spreadsheet",
			title: "Budget",
			columns: ["Item", "Cost"],
			rows: [["Hosting", 42]],
		},
	];
	const p = pane(t, [row("cards", actions, preferences, ...dataFigures)]);

	const assertTransparentFrame = (card, expectedTokens) => {
		assert.ok(card);
		assert.equal(card.hasAttribute("data-glass-panel"), false);
		for (const token of expectedTokens) {
			assert.ok(
				card.classList.contains(token),
				`Expected ${card.dataset.loInlineUi} card to wear ${token}`,
			);
		}
		for (const forbidden of ["bg-surface", "bg-canvas", "rounded-xl"]) {
			assert.equal(
				card.classList.contains(forbidden),
				false,
				`Expected ${card.dataset.loInlineUi} card root not to wear ${forbidden}`,
			);
		}
	};

	const actionsCard = p.query('section[data-lo-inline-ui="actions"]');
	const prefsCard = p.query('section[data-lo-inline-ui="preferences"]');
	assertTransparentFrame(actionsCard, [
		"rounded-md",
		"border",
		"border-hairline",
		"px-3",
		"pt-3",
		"pb-1",
	]);
	assertTransparentFrame(prefsCard, [
		"rounded-md",
		"border",
		"border-hairline",
		"p-3",
	]);

	for (const chip of [
		prefsCard.querySelector("label"),
		prefsCard.querySelector("button[aria-pressed]"),
	]) {
		assert.ok(chip);
		assert.ok(chip.classList.contains("bg-transparent"));
		assert.ok(chip.classList.contains("hover:bg-row-hover-surface"));
		assert.equal(chip.classList.contains("bg-canvas"), false);
	}

	// Busy alert below choices keeps pb-2 so pb-2 + pb-1 preserves 12px optical inset.
	p.mount({ onComposeReply: () => false });
	click(actionsCard.querySelector('[data-inline-action-kind="prompt"]'));
	const alert = actionsCard.querySelector('[role="alert"]');
	assert.ok(alert);
	assert.ok(alert.classList.contains("pb-2"));
	p.mount({
		onComposeReply: (next) => {
			p.staged.push(next);
			return true;
		},
	});

	// Dismissing either card renders the framed reopen bar with its inline-ui type
	// and an !important inset focus ring that beats the unlayered 2px outward reset.
	for (const type of ["actions", "preferences"]) {
		click(
			p.query(`section[data-lo-inline-ui="${type}"] [data-inline-dismiss]`),
		);
		const reopen = p.query(
			`button[data-inline-reopen][data-lo-inline-ui="${type}"]`,
		);
		assert.ok(reopen, `Expected collapsed reopen button for ${type}`);
		for (const token of [
			"rounded-md",
			"border",
			"border-hairline",
			"px-3",
			"py-1.5",
			"focus-visible:-outline-offset-2!",
		]) {
			assert.ok(
				reopen.classList.contains(token),
				`Expected collapsed ${type} reopen button to wear ${token}`,
			);
		}
	}

	// Reopen preferences and verify disabled (read-only) and submitted states
	// keep the transparent hairline frame.
	click(p.query('button[data-inline-reopen][data-lo-inline-ui="preferences"]'));
	p.mount({ onComposeReply: undefined });
	const disabledPrefs = p.query('section[data-lo-inline-ui="preferences"]');
	assert.equal(
		disabledPrefs.querySelector("[data-inline-preferences-review]").disabled,
		true,
	);
	assertTransparentFrame(disabledPrefs, [
		"rounded-md",
		"border",
		"border-hairline",
		"p-3",
	]);

	p.mount({
		onComposeReply: (next) => {
			p.staged.push(next);
			return true;
		},
	});
	const activePrefs = p.query('section[data-lo-inline-ui="preferences"]');
	click(activePrefs.querySelector("input"));
	click(activePrefs.querySelector("[data-inline-preferences-review]"));
	const stagedPrefs = p.staged.at(-1);
	assert.equal(stagedPrefs.kind, "preferences");
	act(() => stagedPrefs.sheet.setState({ sent: true }));
	const submittedPrefs = p.query('section[data-lo-inline-ui="preferences"]');
	assert.equal(submittedPrefs.dataset.inlinePreferencesState, "sent");
	assertTransparentFrame(submittedPrefs, [
		"rounded-md",
		"border",
		"border-hairline",
		"p-3",
	]);

	// All 9 data figures remain unframed; spacing alone sets them off from prose.
	for (const { type: figureType } of dataFigures) {
		const figure = p.query(`figure[data-lo-inline-ui="${figureType}"]`);
		assert.ok(figure, `Expected figure for ${figureType}`);
		for (const forbidden of [
			"border",
			"border-hairline",
			"rounded-md",
			"p-3",
			"px-3",
		]) {
			assert.equal(
				figure.classList.contains(forbidden),
				false,
				`Expected ${figureType} figure to stay unframed (found ${forbidden})`,
			);
		}
	}

	// Markdown flow spacing applies 0.75rem to open AND collapsed interactive
	// cards without beating the higher-specificity first/last edge exemptions.
	const css = readFileSync(
		`${src}/features/chat/components/markdown.css`,
		"utf8",
	);
	assert.doesNotMatch(css, MARKDOWN_INLINE_FORBIDDEN_SECTION_RE);
	const baseMatch = css.match(MARKDOWN_INLINE_BASE_RE);
	const interactiveMatch = css.match(MARKDOWN_INLINE_INTERACTIVE_RE);
	const firstMatch = css.match(MARKDOWN_INLINE_FIRST_RE);
	const lastMatch = css.match(MARKDOWN_INLINE_LAST_RE);
	assert.ok(baseMatch, "Expected base inline-ui margin-block: 1.5rem rule");
	assert.ok(
		interactiveMatch,
		"Expected interactive :is(actions, preferences) margin-block: 0.75rem rule",
	);
	assert.ok(firstMatch, "Expected :first-child margin-block-start: 0 rule");
	assert.ok(lastMatch, "Expected :last-child margin-block-end: 0 rule");
	assert.ok(baseMatch.index < interactiveMatch.index);
	assert.ok(interactiveMatch.index < firstMatch.index);
	assert.ok(interactiveMatch.index < lastMatch.index);

	// Glass canvas/pane hairline compensation keeps framed inline cards and
	// todos legible on translucent glass without changing `glass: off`.
	const indexCss = readFileSync(`${src}/styles/index.css`, "utf8");
	assert.match(
		indexCss,
		GLASS_HAIRLINE_COMPENSATION_RE,
		"Expected glass canvas/pane --color-hairline compensation rule targeting actions, preferences, inline todos, and unanswered bar at 50% of --lo-glass-control-mix",
	);
});

test("single-card dismiss persists across provider unmount/remount without storing drafts or prose, and reopen clears it", (t) => {
	const secretPref = {
		...preferences,
		title: "Sensitive Questionnaire Title",
	};
	const first = pane(t, [row("r1", secretPref)], { conversation: "conv-1" });
	assert.equal(first.count(), 1);
	// Draft an answer, then dismiss with X: only dismissal persists, never the draft.
	click(first.query("input"));
	assert.equal(first.query("input").checked, true);
	click(first.query("[data-inline-dismiss]"));
	assert.equal(first.count(), 0);
	assert.ok(first.query("[data-inline-reopen]"));

	const rawStored = window.localStorage.getItem("lo-inline-card-dismissals");
	assert.ok(rawStored, "Expected persisted dismissal payload in localStorage");
	assert.equal(rawStored.includes("Sensitive Questionnaire Title"), false);
	assert.equal(rawStored.includes("Tag 0"), false);
	const parsed = JSON.parse(rawStored);
	assert.equal(parsed.v, 1);
	const slot = inlineCardSlot("r1", 0);
	assert.match(parsed.byConversation["conv-1"][slot], FINGERPRINT_HEX_RE);
	assert.equal(
		parsed.byConversation["conv-1"][slot],
		inlineCardFingerprint(secretPref),
	);

	// Full provider unmount + fresh mount renders dismissed on first paint.
	first.unmount();
	const second = pane(t, [row("r1", structuredClone(secretPref))], {
		conversation: "conv-1",
	});
	assert.equal(second.count(), 0);
	assert.equal(second.query("[data-inline-unanswered]"), null);
	assert.ok(second.query("[data-inline-reopen]"));

	// Another conversation with the same record/slot is unaffected.
	const other = pane(t, [row("r1", structuredClone(secretPref))], {
		conversation: "conv-2",
	});
	assert.equal(other.count(), 1);
	other.unmount();

	// Reopening clears persistence and does not restore the old in-memory draft.
	click(second.query("[data-inline-reopen]"));
	assert.equal(second.count(), 1);
	assert.equal(second.query("input:checked"), null);
	assert.equal(window.localStorage.getItem("lo-inline-card-dismissals"), null);

	second.unmount();
	const third = pane(t, [row("r1", structuredClone(secretPref))], {
		conversation: "conv-1",
	});
	assert.equal(third.count(), 1);
	assert.equal(third.query("[data-inline-reopen]"), null);
});

test("replaced payload at the same (conversation, slot) does not inherit an old dismissal", (t) => {
	const first = pane(t, [row("slot-row", preferences)], {
		conversation: "conv-replace",
	});
	click(first.query("[data-inline-dismiss]"));
	assert.equal(first.count(), 0);
	first.unmount();

	// Revised card at the same slot after remount renders active.
	const revised = { ...preferences, title: "Updated Plan" };
	const second = pane(t, [row("slot-row", revised)], {
		conversation: "conv-replace",
	});
	assert.equal(second.count(), 1);
	assert.equal(second.query("[data-inline-reopen]"), null);
	second.unmount();

	// Replacing a dismissed card while mounted clears its stale persisted dismissal.
	const third = pane(t, [row("slot-row", preferences)], {
		conversation: "conv-replace",
	});
	assert.equal(third.count(), 0);
	third.mount({ records: [row("slot-row", revised)] });
	assert.equal(third.count(), 1);
	third.unmount();
	// Even if the original payload appears later, the cleared dismissal stays cleared.
	const fourth = pane(t, [row("slot-row", preferences)], {
		conversation: "conv-replace",
	});
	assert.equal(fourth.count(), 1);
});

test("null conversation isolation, corrupt storage tolerance, forget scoping, storage sync, quota resilience and LRU caps", (t) => {
	t.after(() => __resetInlineCardDismissals());

	// Storybook/unattached panes (`conversation: null`) never write or read localStorage.
	let nullStorageTouches = 0;
	const origGetItem = window.Storage.prototype.getItem;
	const origSetItemForNull = window.Storage.prototype.setItem;
	window.Storage.prototype.getItem = function (...args) {
		nullStorageTouches += 1;
		return origGetItem.apply(this, args);
	};
	window.Storage.prototype.setItem = function (...args) {
		nullStorageTouches += 1;
		return origSetItemForNull.apply(this, args);
	};
	let storyPane;
	try {
		storyPane = pane(t, [row("story", actions)], { conversation: null });
		click(storyPane.query("[data-inline-dismiss]"));
		assert.equal(storyPane.count(), 0);
	} finally {
		window.Storage.prototype.getItem = origGetItem;
		window.Storage.prototype.setItem = origSetItemForNull;
	}
	assert.equal(nullStorageTouches, 0);
	assert.equal(window.localStorage.getItem("lo-inline-card-dismissals"), null);
	storyPane.unmount();
	const storyRemount = pane(t, [row("story", actions)], { conversation: null });
	assert.equal(storyRemount.count(), 1);
	storyRemount.unmount();

	// Corrupt or unexpected JSON fails closed without throwing.
	for (const bad of [
		"{not-valid-json",
		"null",
		"[]",
		JSON.stringify({ v: 2, byConversation: { a: { s: "0123456789abcdef" } } }),
		JSON.stringify({ v: 1, byConversation: "bad" }),
		JSON.stringify({ v: 1, byConversation: { a: { s: "not-hex!" } } }),
	]) {
		__resetInlineCardDismissals();
		window.localStorage.setItem("lo-inline-card-dismissals", bad);
		assert.equal(isInlineCardDismissed("a", "s", actions), false);
	}
	__resetInlineCardDismissals();

	// forgetInlineCardDismissals removes only the target conversation.
	const slotA = inlineCardSlot("r1", 0);
	writeInlineCardDismissed("conv-a", slotA, actions, true);
	writeInlineCardDismissed("conv-b", slotA, actions, true);
	assert.equal(isInlineCardDismissed("conv-a", slotA, actions), true);
	assert.equal(isInlineCardDismissed("conv-b", slotA, actions), true);
	forgetInlineCardDismissals("conv-a");
	assert.equal(isInlineCardDismissed("conv-a", slotA, actions), false);
	assert.equal(isInlineCardDismissed("conv-b", slotA, actions), true);
	forgetInlineCardDismissals("conv-b");
	assert.equal(window.localStorage.getItem("lo-inline-card-dismissals"), null);

	// Cross-window storage event invalidates cache.
	writeInlineCardDismissed("conv-sync", slotA, actions, true);
	assert.equal(isInlineCardDismissed("conv-sync", slotA, actions), true);
	window.localStorage.removeItem("lo-inline-card-dismissals");
	window.dispatchEvent(
		new window.StorageEvent("storage", { key: "lo-inline-card-dismissals" }),
	);
	assert.equal(isInlineCardDismissed("conv-sync", slotA, actions), false);

	// QuotaExceededError on setItem never throws and keeps dismissals in memory.
	let quotaHits = 0;
	const originalSetItem = window.Storage.prototype.setItem;
	window.Storage.prototype.setItem = () => {
		quotaHits += 1;
		throw new window.DOMException("Quota exceeded", "QuotaExceededError");
	};
	try {
		writeInlineCardDismissed("conv-quota", slotA, preferences, true);
		assert.equal(isInlineCardDismissed("conv-quota", slotA, preferences), true);
	} finally {
		window.Storage.prototype.setItem = originalSetItem;
	}
	assert.equal(quotaHits, 1);
	assert.equal(window.localStorage.getItem("lo-inline-card-dismissals"), null);

	// LRU bounds: 64 slots per conversation and 256 conversations total.
	__resetInlineCardDismissals();
	const manySlots = Array.from({ length: 70 }, (_, i) => ({
		slot: inlineCardSlot("r", i),
		card: { ...actions, title: `Card ${i}` },
	}));
	dismissInlineCards("conv-lru-slots", manySlots);
	assert.equal(
		isInlineCardDismissed(
			"conv-lru-slots",
			manySlots[0].slot,
			manySlots[0].card,
		),
		false,
	);
	assert.equal(
		isInlineCardDismissed(
			"conv-lru-slots",
			manySlots[5].slot,
			manySlots[5].card,
		),
		false,
	);
	assert.equal(
		isInlineCardDismissed(
			"conv-lru-slots",
			manySlots[6].slot,
			manySlots[6].card,
		),
		true,
	);
	assert.equal(
		isInlineCardDismissed(
			"conv-lru-slots",
			manySlots[69].slot,
			manySlots[69].card,
		),
		true,
	);

	__resetInlineCardDismissals();
	for (let i = 0; i < 260; i += 1) {
		writeInlineCardDismissed(`conv-${i}`, slotA, actions, true);
	}
	assert.equal(isInlineCardDismissed("conv-0", slotA, actions), false);
	assert.equal(isInlineCardDismissed("conv-3", slotA, actions), false);
	assert.equal(isInlineCardDismissed("conv-4", slotA, actions), true);
	assert.equal(isInlineCardDismissed("conv-259", slotA, actions), true);
});

test("dismiss-all dismisses mounted and windowed cards in one batched write, cancels staged replies and in-flight reveals, skips sending cards, and restores focus", async (t) => {
	// 1. Batched dismiss of mounted + windowed cards, staged cancel, in-flight reveal cancel, focus return.
	let resolveReveal;
	const revealStarted = new Promise((resolve) => {
		resolveReveal = resolve;
	});
	let finishReveal;
	const revealGate = new Promise((resolve) => {
		finishReveal = resolve;
	});
	const records = [row("old", preferences, actions), row("new", preferences)];
	const p = pane(t, records, {
		conversation: "conv-all",
		onReveal: async (id) => {
			p.reveals.push(id);
			resolveReveal();
			await revealGate;
			p.shown.add(id);
			p.mount();
		},
	});
	p.shown.delete("old");
	p.mount();
	assert.equal(p.count(), 3);

	const dismissAllBtn = p.query("[data-inline-dismiss-all]");
	assert.ok(dismissAllBtn);
	assert.equal(dismissAllBtn.disabled, false);
	assert.equal(
		dismissAllBtn.getAttribute("aria-label"),
		"Dismiss all unanswered cards",
	);
	assert.equal(
		dismissAllBtn.getAttribute("title"),
		"Dismiss all unanswered cards",
	);

	// Stage a reply on the visible card before dismissing all.
	click(p.query("input"));
	click(p.query("[data-inline-preferences-review]"));
	const stagedReply = p.staged.at(-1);
	assert.equal(stagedReply.kind, "preferences");

	// Kick off an async reveal to the windowed `old` row, then cancel it by clicking dismiss-all.
	const jumpNext = p.query('[data-inline-jump="1"]');
	jumpNext.focus();
	act(() => {
		jumpNext.click();
	});
	await revealStarted;

	let setItemCalls = 0;
	const originalSetItem = window.Storage.prototype.setItem;
	window.Storage.prototype.setItem = function (...args) {
		setItemCalls += 1;
		return originalSetItem.apply(this, args);
	};
	try {
		dismissAllBtn.focus();
		click(dismissAllBtn);
	} finally {
		window.Storage.prototype.setItem = originalSetItem;
	}

	assert.equal(setItemCalls, 1, "Expected one batched localStorage write");
	assert.equal(p.count(), 0);
	assert.equal(p.query("[data-inline-unanswered]"), null);
	assert.equal(
		document.activeElement,
		p.region,
		"Expected focus to return to transcript region when bar unmounts",
	);
	assert.ok(
		p.staged.some(
			(item) => item.kind === "cancel" && item.source === stagedReply.source,
		),
		"Expected staged reply to be cancelled",
	);

	// Resolving the stale reveal after dismiss-all must NOT scroll or steal focus.
	finishReveal();
	await act(async () => {
		await Promise.resolve();
		await Promise.resolve();
	});
	assert.deepEqual(p.landings, []);
	assert.equal(document.activeElement, p.region);

	// Unmount and remount: all 3 cards (including previously windowed `old`) stay dismissed.
	p.unmount();
	const remounted = pane(t, structuredClone(records), {
		conversation: "conv-all",
	});
	assert.equal(remounted.count(), 0);
	assert.equal(remounted.all("[data-inline-reopen]").length, 3);
	remounted.unmount();

	// 2. Skipping in-flight sending cards, disabling dismiss-all, and restoring focus when button disables.
	const p2 = pane(t, [row("pair", actions, preferences)], {
		conversation: "conv-sending",
	});
	assert.equal(p2.count(), 2);
	click(p2.query('[data-inline-action-kind="prompt"]'));
	const sendingReply = p2.staged.at(-1);
	act(() => sendingReply.sheet.setState({ sending: true }));
	const btn2 = p2.query("[data-inline-dismiss-all]");
	assert.equal(btn2.disabled, false);

	btn2.focus();
	click(btn2);
	// Only the non-sending preferences card was dismissed; the sending card remains unanswered.
	assert.equal(p2.count(), 1);
	assert.equal(p2.all("[data-inline-reopen]").length, 1);
	// With only the sending card left, dismiss-all is disabled and still uses the dismiss_all label.
	const btn2After = p2.query("[data-inline-dismiss-all]");
	assert.ok(btn2After);
	assert.equal(btn2After.disabled, true);
	assert.equal(
		btn2After.getAttribute("aria-label"),
		"Dismiss all unanswered cards",
	);
	assert.equal(
		document.activeElement,
		p2.region,
		"Expected focus to return to transcript region when dismiss-all becomes disabled",
	);

	// Once sending finishes without acceptance, dismiss-all re-enables immediately.
	act(() => sendingReply.sheet.setState({ sending: false }));
	assert.equal(p2.query("[data-inline-dismiss-all]").disabled, false);
	p2.unmount();
});

test("delivery-driven reopens (`useInlineReplyRows.edit` and `acceptInlineReply`) clear persisted dismissals so remount stays active (R1-1)", (t) => {
	t.after(() => __resetInlineCardDismissals());

	// 1. Real `useInlineReplyRows.edit()` flow: failed optimistic send holds
	// `rowOwned: true`, user dismisses the card (persisting to localStorage),
	// then clicks Edit on the failed row (`rowOwned: false, dismissed: false`).
	const editEl = document.body.appendChild(document.createElement("div"));
	const editRoot = createRoot(editEl);
	t.after(() => {
		act(() => editRoot.unmount());
		editEl.remove();
	});
	let rowsApi;
	function RowsHarness() {
		rowsApi = useInlineReplyRows("conv-r1-edit", "echo-1", false, false);
		return null;
	}
	act(() => editRoot.render(h(RowsHarness)));

	const editPane = pane(t, [row("r1", preferences)], {
		conversation: "conv-r1-edit",
	});
	click(editPane.query("input"));
	click(editPane.query("[data-inline-preferences-review]"));
	const stagedEdit = editPane.staged.at(-1);
	assert.equal(stagedEdit.kind, "preferences");
	rowsApi.endpoint.current = () => true;
	act(() => {
		stagedEdit.sheet.setState({ rowOwned: true });
		rowsApi.hold("echo-1", stagedEdit);
	});
	click(editPane.query("[data-inline-dismiss]"));
	const slot = inlineCardSlot("r1", 0);
	assert.equal(editPane.count(), 0);
	assert.equal(isInlineCardDismissed("conv-r1-edit", slot, preferences), true);
	assert.ok(window.localStorage.getItem("lo-inline-card-dismissals"));

	let edited = false;
	act(() => {
		edited = rowsApi.edit();
	});
	assert.equal(edited, true);
	assert.equal(editPane.count(), 1);
	assert.equal(isInlineCardDismissed("conv-r1-edit", slot, preferences), false);
	assert.equal(window.localStorage.getItem("lo-inline-card-dismissals"), null);

	// Full provider unmount + remount must keep the card active, not re-collapsed.
	editPane.unmount();
	const editRemount = pane(t, [row("r1", structuredClone(preferences))], {
		conversation: "conv-r1-edit",
	});
	assert.equal(editRemount.count(), 1);
	assert.equal(editRemount.query("[data-inline-reopen]"), null);
	editRemount.unmount();

	// 2. Real `acceptInlineReply()` flow: card is dismissed while `rowOwned: true`,
	// then reconnect or retry accepts the reply (`sent: true, dismissed: false`).
	const acceptPane = pane(t, [row("r1", preferences)], {
		conversation: "conv-r1-accept",
	});
	click(acceptPane.query("input"));
	click(acceptPane.query("[data-inline-preferences-review]"));
	const stagedAccept = acceptPane.staged.at(-1);
	act(() => stagedAccept.sheet.setState({ rowOwned: true }));
	click(acceptPane.query("[data-inline-dismiss]"));
	assert.equal(
		isInlineCardDismissed("conv-r1-accept", slot, preferences),
		true,
	);
	assert.ok(window.localStorage.getItem("lo-inline-card-dismissals"));

	act(() => acceptInlineReply(stagedAccept));
	assert.equal(
		isInlineCardDismissed("conv-r1-accept", slot, preferences),
		false,
	);
	assert.equal(window.localStorage.getItem("lo-inline-card-dismissals"), null);

	acceptPane.unmount();
	const acceptRemount = pane(t, [row("r1", structuredClone(preferences))], {
		conversation: "conv-r1-accept",
	});
	assert.equal(acceptRemount.count(), 1);
	assert.equal(acceptRemount.query("[data-inline-reopen]"), null);
	acceptRemount.unmount();
});

test("clearing an older payload never deletes a newer card's persisted dismissal at the same slot (R1-3)", (t) => {
	t.after(() => __resetInlineCardDismissals());

	const cardA = preferences;
	const cardB = { ...preferences, title: "Revised Plan B" };
	const slot = inlineCardSlot("r-slot", 0);

	// 1. Direct store guard: clearing `cardA` leaves `cardB`'s dismissal intact.
	writeInlineCardDismissed("conv-r13", slot, cardB, true);
	writeInlineCardDismissed("conv-r13", slot, cardA, false);
	assert.equal(isInlineCardDismissed("conv-r13", slot, cardB), true);
	const stored = JSON.parse(
		window.localStorage.getItem("lo-inline-card-dismissals"),
	);
	assert.equal(
		stored.byConversation["conv-r13"][slot],
		inlineCardFingerprint(cardB),
	);

	// 2. Registry replacement with cross-window sync: window is mounted on
	// `cardA` while another window has already persisted `cardB`'s dismissal;
	// replacing `cardA -> cardB` must keep `cardB` dismissed.
	__resetInlineCardDismissals();
	const p = pane(t, [row("r-slot", cardA)], { conversation: "conv-r13-sync" });
	assert.equal(p.count(), 1);
	window.localStorage.setItem(
		"lo-inline-card-dismissals",
		JSON.stringify({
			v: 1,
			byConversation: {
				"conv-r13-sync": {
					[slot]: inlineCardFingerprint(cardB),
				},
			},
		}),
	);
	window.dispatchEvent(
		new window.StorageEvent("storage", { key: "lo-inline-card-dismissals" }),
	);
	p.mount({ records: [row("r-slot", cardB)] });
	assert.equal(p.count(), 0);
	assert.ok(p.query("[data-inline-reopen]"));
	assert.equal(isInlineCardDismissed("conv-r13-sync", slot, cardB), true);
	p.unmount();
});

test("malformed or non-16-hex fingerprints in localStorage are rejected and never re-persisted (R1-4)", (t) => {
	t.after(() => __resetInlineCardDismissals());

	const validSlot = inlineCardSlot("valid", 0);
	const validFp = inlineCardFingerprint(actions);
	window.localStorage.setItem(
		"lo-inline-card-dismissals",
		JSON.stringify({
			v: 1,
			byConversation: {
				"conv-bad-hex": {
					short: "deadbeef",
					len15: "0123456789abcde",
					len17: "0123456789abcdef0",
					oversized: "a".repeat(256),
					uppercase: "0123456789ABCDEF",
					[validSlot]: validFp,
				},
			},
		}),
	);

	// Reading parses only the exact 16-lowercase-hex entry.
	assert.equal(isInlineCardDismissed("conv-bad-hex", validSlot, actions), true);
	// A subsequent write flushes the sanitized cache back to localStorage,
	// proving none of the malformed/oversized hex entries are re-persisted.
	const otherSlot = inlineCardSlot("other", 0);
	writeInlineCardDismissed("conv-bad-hex", otherSlot, preferences, true);
	const persisted = JSON.parse(
		window.localStorage.getItem("lo-inline-card-dismissals"),
	);
	assert.deepEqual(Object.keys(persisted.byConversation["conv-bad-hex"]), [
		validSlot,
		otherSlot,
	]);
});
