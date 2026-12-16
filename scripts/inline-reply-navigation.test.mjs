import assert from "node:assert/strict";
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
		export { InlineReplyNavigation } from './inline-reply-navigation';`,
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

// Render the real provider, widgets and navigator. Only scroll geometry and
// the row-window reveal are supplied by the test instead of the desktop host.
function pane(t, records) {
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
	};
	function render() {
		const { conversation, records, onComposeReply } = state;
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
					onReveal: async (id) => {
						reveals.push(id);
						shown.add(id);
						flushSync(render);
					},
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
	t.after(() => {
		act(() => root.unmount());
		el.remove();
	});
	return { region, query, all, mount, count, staged, reveals, landings, shown };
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
