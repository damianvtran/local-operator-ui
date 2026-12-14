import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { after, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { act, createElement as h, useLayoutEffect } from "react";

const { window } = new JSDOM('<div id="root"></div>');
Object.assign(globalThis, {
	window,
	document: window.document,
	IS_REACT_ACT_ENVIRONMENT: true,
});
after(() => window.close());
const { createRoot } = await import("react-dom/client");
const bundle = await build({
	entryPoints: ["src/renderer/src/features/chat/components/chat-row-title.tsx"],
	alias: { "@shared": resolve("src/renderer/src/shared") },
	bundle: true,
	packages: "external",
	platform: "node",
	format: "cjs",
	jsx: "automatic",
	write: false,
});
const output = { exports: {} };
new Function("module", "require", bundle.outputFiles[0].text)(
	output,
	createRequire(import.meta.url),
);
const { ChatRowTitle } = output.exports;

// jsdom supplies the DOM, not layout or paint. Drive the real row listeners,
// dwell, measurement and animation separately, with one outstanding job at a time.
const long = `turn 0: ${"q".repeat(64)}`;
function mount(t, reduced = false) {
	const root = createRoot(document.getElementById("root"));
	t.after(() => act(() => root.unmount()));
	window.matchMedia = () =>
		Object.assign(new window.EventTarget(), { matches: reduced });
	t.mock.method(performance, "now", () => 0);
	const jobs = new Map();
	let id = 0;
	window.setTimeout = window.requestAnimationFrame = (run, delay) => {
		jobs.set(++id, { run, delay });
		return id;
	};
	window.clearTimeout = window.cancelAnimationFrame = (key) => jobs.delete(key);
	function advance(time, delay) {
		assert.equal(jobs.size, 1);
		const [[key, job]] = jobs;
		assert.equal(job.delay, delay);
		jobs.delete(key);
		act(() => job.run(time));
	}
	const inner = () => document.querySelector("[data-session-title-text]");
	let offsetAtLayout;
	function Row(props) {
		// A passive reset can look correct after act() but miss the first paint.
		useLayoutEffect(() => {
			offsetAtLayout = inner()?.style.transform ?? "";
		});
		return h(
			"button",
			{ type: "button", "data-chat-row": "" },
			h(ChatRowTitle, props),
		);
	}
	const render = (text, className) =>
		act(() => root.render(h(Row, { text, className })));
	render(long);
	const button = document.querySelector("button");
	const box = button.querySelector("[data-session-title]");
	Object.defineProperties(box, {
		clientWidth: { value: 184 },
		scrollWidth: { get: () => (box.textContent === "bench" ? 184 : 496) },
	});
	button.focus();
	const pointer = (type) =>
		act(() => {
			button.dispatchEvent(new window.Event(type));
		});
	function dwell() {
		advance(0, 400);
		inner().getBoundingClientRect = () => ({ width: 496 });
	}
	function rest(text) {
		assert.equal(offsetAtLayout, "");
		assert.equal(jobs.size, 0);
		assert.equal(document.activeElement, button);
		assert.equal(box.textContent, text);
		assert.equal(inner(), null);
		assert.ok(box.classList.contains("truncate"));
		assert.equal(box.style.getPropertyValue("mask-image"), "");
		assert.equal(box.style.getPropertyValue("-webkit-mask-image"), "");
	}
	return { render, pointer, advance, dwell, rest, inner, box, jobs, root };
}

for (const [phase, time, offset] of [
	["moving", 4000, -156],
	["held", 8000, -312],
]) {
	test(`rename clears a ${phase} title before paint, not on unrelated row updates`, (t) => {
		const row = mount(t);
		row.rest(long);
		row.pointer("pointerenter");
		row.dwell();
		row.advance(0);
		row.advance(time);
		row.render(long, "font-medium");
		assert.equal(row.inner().style.transform, `translateX(${offset}px)`);
		assert.ok(row.box.style.getPropertyValue("mask-image"));
		assert.equal(row.jobs.size, phase === "moving" ? 1 : 0);
		row.render("bench");
		row.rest("bench");
		row.pointer("pointerleave");
		row.pointer("pointerenter");
		row.advance(0, 400);
		row.rest("bench");
	});
}

for (const phase of ["dwell", "measurement"]) {
	test(`rename cancels pending ${phase} until a new hover; unmount stops the loop`, (t) => {
		const row = mount(t);
		row.pointer("pointerenter");
		if (phase === "measurement") row.dwell();
		row.render(`${long} updated`);
		row.rest(`${long} updated`);
		row.pointer("pointerleave");
		row.pointer("pointerenter");
		row.dwell();
		row.advance(0);
		row.advance(1000);
		assert.equal(row.inner().style.transform, "translateX(-39px)");
		act(() => row.root.render(null));
		assert.equal(row.jobs.size, 0);
	});
}

test("leaving during dwell or motion restores the focused title", (t) => {
	const row = mount(t);
	row.pointer("pointerenter");
	row.pointer("pointerleave");
	row.rest(long);
	row.pointer("pointerenter");
	row.dwell();
	row.advance(0);
	row.advance(1000);
	row.pointer("pointerleave");
	row.rest(long);
});

test("reduced motion skips even the dwell", (t) => {
	const quiet = mount(t, true);
	quiet.pointer("pointerenter");
	quiet.rest(long);
});
