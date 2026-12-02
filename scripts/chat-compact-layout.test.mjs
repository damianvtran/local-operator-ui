import assert from "node:assert/strict";
import { after, test } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement, createRef, useEffect } from "react";
import { useIsSmallChatView } from "../src/renderer/src/features/chat/hooks/use-is-small-chat-view.ts";

const dom = new JSDOM("<!doctype html><body></body>");
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const { createRoot } = await import("react-dom/client");
after(() => dom.window.close());

async function mount(t, { width, paddingRight }) {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const column = createRef();
	let passiveMount = false;
	let measuredBeforePassive = false;
	let observed;
	let deliver;
	const originalObserver = globalThis.ResizeObserver;
	globalThis.ResizeObserver = class {
		constructor(callback) {
			deliver = callback;
		}
		observe(node) {
			observed = node;
		}
		disconnect() {
			observed = undefined;
		}
	};
	function setColumn(node) {
		column.current = node;
		if (node) {
			// JSDOM resolves padding but does not lay out the flex column.
			node.getBoundingClientRect = () => {
				if (!passiveMount) measuredBeforePassive = true;
				return { width };
			};
		}
	}
	function Probe() {
		// Register before the production hook so a passive measurement cannot pass.
		useEffect(() => {
			passiveMount = true;
		}, []);
		const compact = useIsSmallChatView(column);
		return createElement("div", {
			ref: setColumn,
			style: { paddingRight },
			"data-layout": compact ? "compact" : "regular",
		});
	}
	t.after(async () => {
		await act(() => root.unmount());
		host.remove();
		globalThis.ResizeObserver = originalObserver;
	});
	await act(() => root.render(createElement(Probe)));
	assert.equal(observed, column.current);
	return {
		measuredBeforePassive,
		layout: () => host.firstElementChild.dataset.layout,
		resize: (width) => act(() => deliver([{ contentRect: { width } }])),
	};
}

test("a docked chat mounts compact before passive effects or any resize delivery", async (t) => {
	const chat = await mount(t, { width: 557.5, paddingRight: "8px" });
	assert.equal(chat.layout(), "compact", "549.5px of content, not 557.5px");
	assert.equal(chat.measuredBeforePassive, true);
});

test("550px stays regular on mount, and live content-box resizes cross both ways", async (t) => {
	const chat = await mount(t, { width: 558, paddingRight: "8px" });
	assert.equal(chat.layout(), "regular");
	await chat.resize(549.5);
	assert.equal(chat.layout(), "compact");
	await chat.resize(550);
	assert.equal(chat.layout(), "regular");
});

test("a hidden chat does not interpret zero as compact, then responds when shown", async (t) => {
	const chat = await mount(t, { width: 0 });
	assert.equal(chat.layout(), "regular");
	await chat.resize(0);
	assert.equal(chat.layout(), "regular");
	await chat.resize(500);
	assert.equal(chat.layout(), "compact");
});
