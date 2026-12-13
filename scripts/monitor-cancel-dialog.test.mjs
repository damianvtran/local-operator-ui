import assert from "node:assert/strict";
import { unlink, writeFile } from "node:fs/promises";
import { after, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

// Drive the real Overview section above its list gate; only the writer is
// stubbed. Schedules' companion tests cover the actual request envelope.

// React DOM feature-detects at import time, so the document exists first.
const DOM = new JSDOM("<!doctype html><html><body></body></html>", {
	url: "http://localhost/chats",
});
/*
 * jsdom's own constructors are FORCED onto the global - Node 26 defines `Event`
 * and `CustomEvent` itself, and a React tree whose events are built from Node's
 * classes fails inside the commit phase with an error that reads like a
 * component bug. The recipe is `agents-offer-dismiss.test.mjs`'s.
 */
const FORCE_FROM_JSDOM = [
	"Event",
	"CustomEvent",
	"UIEvent",
	"MouseEvent",
	"PointerEvent",
	"KeyboardEvent",
	"FocusEvent",
	"InputEvent",
	"CompositionEvent",
	"HTMLElement",
	"Element",
	"Node",
	"DocumentFragment",
	"Range",
	"Selection",
	"DOMRect",
	"DOMRectReadOnly",
	"getComputedStyle",
	"requestAnimationFrame",
	"cancelAnimationFrame",
];
for (const key of Object.getOwnPropertyNames(DOM.window)) {
	if (key === "window" || key === "self" || key === "globalThis") continue;
	if (key in globalThis && !FORCE_FROM_JSDOM.includes(key)) continue;
	try {
		globalThis[key] = DOM.window[key];
	} catch {
		// jsdom's own accessors refuse to be read out of scope.
	}
}
globalThis.window = DOM.window;
globalThis.document = DOM.window.document;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

DOM.window.Element.prototype.scrollIntoView = () => {};
globalThis.ResizeObserver = class {
	observe() {}
	unobserve() {}
	disconnect() {}
};
DOM.window.matchMedia = (query) => ({
	media: query,
	matches: false,
	addEventListener: () => {},
	removeEventListener: () => {},
	dispatchEvent: () => false,
});
const values = new Map();
globalThis.localStorage = {
	getItem: (key) => values.get(key) ?? null,
	setItem: (key, value) => values.set(key, value),
	removeItem: (key) => values.delete(key),
};

/* ------------------------------------------------------------------ bundle */

const bundle = await build({
	stdin: {
		contents: [
			'export { useScheduleWriter } from "./src/renderer/src/features/chat/components/run-details/use-schedule-cancel";',
			'export { OverviewMonitorsSection } from "./src/renderer/src/features/chat/components/overview/overview-run-sections";',
			'export { deriveRunDetails } from "./src/renderer/src/features/chat/components/run-details/run-detail-model";',
		].join("\n"),
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	mainFields: ["module", "main"],
	conditions: ["import"],
	alias: {
		"@shared": `${process.cwd()}/src/renderer/src/shared`,
		"@features": `${process.cwd()}/src/renderer/src/features`,
	},
	external: ["react", "react-dom", "react/jsx-runtime"],
	packages: "external",
	jsx: "automatic",
});
const bundlePath = new URL(
	"._monitor-cancel-dialog.bundle.mjs",
	import.meta.url,
);
await writeFile(bundlePath, bundle.outputFiles[0].text);
after(() => unlink(bundlePath).catch(() => undefined));
const { useScheduleWriter, OverviewMonitorsSection, deriveRunDetails } =
	await import(bundlePath.href);
const { createRoot } = await import("react-dom/client");

/* ------------------------------------------------------------------ fixtures */

const NOW_MS = 1_700_000_000_000;

/**
 * The route's owner-present refusal, verbatim (`local_operator/monitors/
 * arm.py::OWNER_ANSWERED_MESSAGE`), so the sentence under test is the wire's
 * rather than a paraphrase.
 */
const OWNER_REFUSAL =
	"This conversation is open in a running session, which owns its monitors. Nothing was written. Retry in a moment, or change them from that session.";

/** One armed monitor in `MonitorState`'s shape (the composer-tabs helper's). */
const wireMonitor = (id, name) => ({
	id,
	name,
	tool: "bash",
	arguments: {},
	every_ms: 60_000,
	until_at: null,
	description: "",
	created_at: NOW_MS - 60_000,
	next_due_at: NOW_MS + 30_000,
	last_check_at: NOW_MS - 30_000,
	checks: 1,
	deliveries: 0,
	consecutive_failures: 0,
	disabled: false,
	disabled_reason: "",
});

const monitorsOf = (monitors) =>
	deriveRunDetails({ jobs: [], todos: [], wakes: [], monitors, nowMs: NOW_MS });

/* ------------------------------------------------------------------ harness */

/**
 * Mount the shipped pane body with a stub write and hand back the handles a
 * case drives it with. `rerender` replaces props on the SAME root - which is
 * what the canonical re-read's churn is: the same pane, a new `details`.
 */
const mount = async (initial) => {
	let props = initial;
	const Card = () => {
		const details = monitorsOf(props.monitors);
		const writer = useScheduleWriter(props.sessionId, details.monitors, {
			cancel: props.cancel,
		});
		return React.createElement(OverviewMonitorsSection, {
			enabled: true,
			details,
			writer,
			sessionId: props.sessionId,
		});
	};
	const element = () => React.createElement(Card);
	const container = document.createElement("aside");
	container.dataset.overviewCard = "expanded";
	container.tabIndex = -1;
	document.body.append(container);
	const root = createRoot(container);
	await act(async () => {
		root.render(element());
	});
	// Monitors starts collapsed by default; expand so row cancel controls mount
	// without disturbing `document.activeElement`.
	const toggle = container.querySelector('button[aria-expanded="false"]');
	if (toggle) {
		await act(async () => {
			toggle.dispatchEvent(
				new DOM.window.MouseEvent("click", { bubbles: true }),
			);
		});
	}
	return {
		rerender: async (updates) => {
			props = { ...props, ...updates };
			await act(async () => {
				root.render(element());
			});
		},
		unmount: async () => {
			await act(async () => root.unmount());
			container.remove();
		},
	};
};

const control = (id) => document.querySelector(`[data-monitor-cancel="${id}"]`);
const clearAll = () =>
	document.querySelector('button[aria-label="Clear all monitors"]');
const toggle = () =>
	document.querySelector(
		'[data-overview-section="monitors"] button[aria-expanded]',
	);
const refusal = () =>
	document.querySelector('[data-monitor-cancel-state="refused"]');
const dialog = () => document.querySelector('dialog[open], [role="dialog"]');

const press = async (element) => {
	element.focus();
	await act(async () => {
		element.dispatchEvent(
			new DOM.window.MouseEvent("click", { bubbles: true }),
		);
	});
};

/** A promise the case resolves by hand, so the in-flight window is a state. */
const deferred = () => {
	let resolve;
	const promise = new Promise((res) => {
		resolve = res;
	});
	return { promise, resolve };
};

/* -------------------------------------------------------------------- cases */

test("one press writes immediately; an inline refusal survives churn and clears on retry", async (t) => {
	const monitors = [
		wireMonitor("m1", "deploy queue"),
		wireMonitor("m2", "check CI"),
	];
	const calls = [];
	const gate = deferred();
	const p = await mount({
		monitors,
		sessionId: "s1",
		cancel: async (id) => {
			calls.push(id);
			return calls.length === 1
				? { ok: false, detail: OWNER_REFUSAL }
				: gate.promise;
		},
	});
	t.after(p.unmount);
	await press(control("m1"));
	assert.deepEqual(calls, ["m1"]);
	assert.equal(dialog(), null);
	assert.equal(document.activeElement, control("m1"));
	assert.equal(refusal().textContent, OWNER_REFUSAL);
	assert.equal(refusal().closest("li"), control("m1").closest("li"));
	await p.rerender({ monitors: [] });
	assert.equal(control("m1"), null);
	const card = document.querySelector('[data-overview-card="expanded"]');
	assert.equal(document.activeElement, card);
	await p.rerender({ monitors });
	assert.equal(document.activeElement, card);
	assert.equal(refusal().textContent, OWNER_REFUSAL);
	await press(control("m1"));
	assert.equal(refusal(), null);
	assert.equal(control("m1").textContent, "Stopping…");
	assert.equal(control("m1").getAttribute("aria-busy"), "true");
	assert.ok(control("m1").disabled && clearAll().disabled);
	await press(control("m1"));
	await press(clearAll());
	assert.deepEqual(calls, ["m1", "m1"]);
	await act(async () => gate.resolve({ ok: true }));
	assert.equal(control("m1").textContent, "Cancelled");
	assert.ok(control("m1").disabled);
	assert.equal(document.activeElement, control("m2"));
	assert.equal(clearAll(), null, "settling watches cannot be cleared again");
	await p.rerender({ monitors: [{ ...monitors[0], created_at: NOW_MS }] });
	assert.equal(
		control("m1").disabled,
		false,
		"a replacement watch is actionable",
	);
	assert.equal(clearAll(), null);
});

test("Clear all takes the whole snapshot once, including overflow, and keeps failures retryable", async (t) => {
	const monitors = Array.from({ length: 9 }, (_, i) =>
		wireMonitor(`m${i + 1}`, `queue ${i}`),
	);
	const calls = [];
	const gate = deferred();
	const p = await mount({
		monitors,
		sessionId: "s1",
		cancel: async (id) => {
			calls.push(id);
			if (id === "m1") return gate.promise;
			return id === "m2" ? { ok: false, detail: OWNER_REFUSAL } : { ok: true };
		},
	});
	t.after(p.unmount);
	assert.equal(control("m9"), null, "last row is beyond the cap");
	const header = toggle();
	assert.equal(clearAll().textContent, "Clear all");
	assert.equal(header.contains(clearAll()), false);
	await press(header);
	assert.equal(clearAll(), null);
	await press(header);
	assert.equal(toggle(), header);
	await press(clearAll());
	assert.equal(header.getAttribute("aria-expanded"), "true");
	assert.equal(dialog(), null);
	assert.ok(clearAll().disabled && control("m2").disabled);
	await press(clearAll());
	await press(control("m2"));
	await p.rerender({
		monitors: [...monitors, wireMonitor("m10", "new arrival")],
	});
	await act(async () => gate.resolve({ ok: true }));
	assert.deepEqual(
		calls,
		monitors.map((row) => row.id),
	);
	assert.equal(control("m1").textContent, "Cancelled");
	assert.equal(control("m2").disabled, false);
	assert.equal(refusal().textContent, OWNER_REFUSAL);
	assert.equal(control("m3").textContent, "Cancelled");
	assert.ok(clearAll(), "one refusal and one new arrival remain");
	await press(clearAll());
	assert.deepEqual(calls.slice(monitors.length), ["m2", "m10"]);
	assert.equal(clearAll(), null);
});

test("bulk success lands on the card before the last list disappears; an intentional move wins", async (t) => {
	const monitors = [wireMonitor("m1", "deploy"), wireMonitor("m2", "check")];
	const p = await mount({
		monitors,
		sessionId: "s1",
		cancel: async () => ({ ok: true }),
	});
	t.after(p.unmount);
	const card = document.querySelector('[data-overview-card="expanded"]');
	await press(clearAll());
	assert.equal(document.activeElement, card);
	await p.rerender({ monitors: [] });
	assert.equal(document.activeElement, card);
	const gate = deferred();
	await p.rerender({
		monitors: monitors.map((m) => ({ ...m, created_at: NOW_MS })),
		cancel: () => gate.promise,
	});
	await press(control("m1"));
	const composer = document.createElement("textarea");
	document.body.append(composer);
	t.after(() => composer.remove());
	composer.focus();
	await act(async () => gate.resolve({ ok: false, detail: OWNER_REFUSAL }));
	assert.equal(document.activeElement, composer);
	await p.rerender({ monitors: [] });
	assert.equal(document.activeElement, composer);
});

test("a queued monitor cannot follow a recycled handle through navigation", async (t) => {
	const monitors = [
		wireMonitor("m1", "deploy"),
		wireMonitor("m2", "check"),
		wireMonitor("m3", "logs"),
	];
	const calls = [];
	const gate = deferred();
	const p = await mount({
		monitors,
		sessionId: "s1",
		cancel: async (id) => {
			calls.push(id);
			return gate.promise;
		},
	});
	t.after(p.unmount);
	await press(clearAll());
	await p.rerender({
		monitors: [
			monitors[0],
			{ ...monitors[1], created_at: NOW_MS },
			monitors[2],
		],
	});
	await p.rerender({ monitors: [] });
	await p.rerender({ sessionId: "s2", monitors });
	await act(async () => gate.resolve({ ok: true }));
	assert.deepEqual(calls, ["m1", "m3"]);
	await press(toggle());
	assert.equal(control("m2").disabled, false);
});

test("navigation during a batch does not send old targets or outcomes into the new session", async (t) => {
	const monitors = [wireMonitor("m1", "deploy"), wireMonitor("m2", "check")];
	const oldCalls = [];
	const calls = [];
	const old = deferred();
	const current = deferred();
	const p = await mount({
		monitors,
		sessionId: "s1",
		cancel: async (id) => {
			oldCalls.push(id);
			return old.promise;
		},
	});
	t.after(p.unmount);
	await press(clearAll());
	await p.rerender({
		sessionId: "s2",
		cancel: async (id) => {
			calls.push(id);
			return current.promise;
		},
	});
	assert.equal(clearAll(), null, "the new session starts collapsed");
	await press(toggle());
	await press(control("m1"));
	await act(async () => old.resolve({ ok: false, detail: OWNER_REFUSAL }));
	assert.deepEqual(oldCalls, ["m1", "m2"]);
	assert.deepEqual(calls, ["m1"]);
	assert.equal(refusal(), null);
	assert.equal(control("m1").getAttribute("aria-busy"), "true");
	await act(async () => current.resolve({ ok: true }));
	assert.equal(control("m1").textContent, "Cancelled");
	assert.equal(control("m2").disabled, false);
});
