import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

// This is a DOM lifecycle contract, not native pixel/performance evidence.
// Rects deliberately model the same chronological column in a normal flex-col parent.
const SHARED_REACT_RE = /^react(?:-dom)?(?:\/.*)?$/;
const dom = new JSDOM("<!doctype html><body></body>", {
	pretendToBeVisual: true,
	url: "http://localhost/",
});
for (const name of [
	"window",
	"document",
	"HTMLElement",
	"Element",
	"Event",
	"MutationObserver",
])
	globalThis[name] = dom.window[name];
globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.ResizeObserver = class {
	observe() {}
	disconnect() {}
};
const { createRoot } = await import("react-dom/client");
const require = createRequire(import.meta.url);
const scratch = await mkdtemp(
	join(
		process.env.LOCAL_OPERATOR_SCRATCHPAD ?? process.cwd(),
		"dom-window-contract-",
	),
);
after(async () => {
	dom.window.close();
	await rm(scratch, { recursive: true });
});
const result = await build({
	stdin: {
		contents: `
import React, { useRef } from 'react';
import { useTranscriptDomWindow } from './src/renderer/src/features/chat/canonical/use-transcript-dom-window';
export { createScrollLayoutCoordinator } from './src/renderer/src/features/chat/canonical/transcript-scroll-layout';
export function Harness({ entries, layout, requested, report, startAtTail, onCommit, sessionKey = 'synthetic', initialScrollTop = 0 }) {
 const region = useRef(null), area = useRef(null), seeded = useRef(false);
 // Stands in for the pager's pre-paint tail snap. The transcript declares the
 // pager BEFORE the window hook, so its layout effect has already put a
 // follower on the tail when the window first measures; declared first here
 // for the same reason. One-shot: later renders leave the offset to the test.
 React.useLayoutEffect(() => {
  if (seeded.current || !region.current) return;
  seeded.current = true;
  if (initialScrollTop) region.current.scrollTop = initialScrollTop;
 });
 const window = useTranscriptDomWindow({entries,layout,requested,regionRef:region,entriesRef:area,sessionKey,startAtTail});
 report(window);
 React.useLayoutEffect(() => onCommit?.(window));
 return React.createElement('div',{ref:region,'data-region':true},React.createElement('div',{ref:area,'data-area':true},window.pieces.map(piece=>piece.kind==='entry' ? React.createElement('div',{key:entries[piece.index].key,'data-lo-entry-key':entries[piece.index].key,'data-record-id':entries[piece.index].recordIds[0]}) : React.createElement('div',{key:'spacer:'+piece.start,'data-spacer':true,style:{height:piece.height}}))));
}`,
		resolveDir: process.cwd(),
		loader: "tsx",
	},
	bundle: true,
	write: false,
	platform: "node",
	format: "esm",
	plugins: [
		{
			name: "shared-react",
			setup(builder) {
				builder.onResolve({ filter: SHARED_REACT_RE }, (args) => ({
					path: require.resolve(args.path),
					external: true,
				}));
			},
		},
	],
});
const bundle = join(scratch, "harness.mjs");
await writeFile(bundle, result.outputFiles[0].text);
const { Harness, createScrollLayoutCoordinator } = await import(
	pathToFileURL(bundle).href
);
const entries = Array.from({ length: 60 }, (_, index) => ({
	key: `e${index}`,
	recordIds: [`r${index}`],
	signature: "1",
	estimate: 20,
}));
let reads = 0;
Object.defineProperty(dom.window.HTMLElement.prototype, "clientHeight", {
	configurable: true,
	get: () => 100,
});
Object.defineProperty(dom.window.HTMLElement.prototype, "scrollHeight", {
	get: () => 1200,
});
dom.window.HTMLElement.prototype.getBoundingClientRect = function () {
	reads += 1;
	const region = document.querySelector("[data-region]");
	const areaTop = -(region?.scrollTop ?? 0);
	const index = this.dataset.loEntryKey
		? Number(this.dataset.loEntryKey.slice(1))
		: null;
	const top = this.hasAttribute("data-area")
		? areaTop
		: index !== null
			? areaTop + index * 20
			: 0;
	const height =
		index !== null ? 20 : this.hasAttribute("data-area") ? 1200 : 100;
	return {
		top,
		bottom: top + height,
		left: 0,
		right: 600,
		width: 600,
		height,
		x: 0,
		y: top,
	};
};
async function mounted(
	requested,
	chosenLayout = null,
	chosenEntries = entries,
	startAtTail = false,
	initialScrollTop = 1100,
) {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	let current;
	let first;
	const layout = chosenLayout ?? {
		begin() {},
		commit() {
			return true;
		},
		following() {
			return false;
		},
		heldId() {
			return "r40";
		},
		cancel() {},
		retainNavigation() {
			return () => {};
		},
	};
	await act(async () =>
		root.render(
			React.createElement(Harness, {
				entries: chosenEntries,
				requested,
				layout,
				startAtTail,
				initialScrollTop,
				report: (value) => {
					first ??= value;
					current = value;
				},
			}),
		),
	);
	return {
		host,
		root,
		get: () => current,
		first,
		close: async () => {
			await act(async () => root.unmount());
			host.remove();
		},
	};
}

test("remeasure accepts same-signature host movement and leaves disconnected slots inert", async (t) => {
	const control = await mounted(true);
	t.after(control.close);
	const slot = control.host.querySelector("[data-lo-entry-key]");
	assert.ok(slot, "a measured slot is mounted");
	const index = Number(slot.dataset.loEntryKey.slice(1));
	const extent = () => {
		const prefix = control.get().prefix;
		return prefix[index + 1] - prefix[index];
	};
	assert.equal(extent(), 20);
	slot.getBoundingClientRect = () => ({ width: 600, height: 35 });
	const revision = control.get().revision;
	await act(async () => control.get().remeasure(slot));
	assert.equal(extent(), 35, "height changes without a signature change");
	assert.ok(control.get().revision > revision);

	const settled = control.get().revision;
	slot.remove();
	await act(async () => control.get().remeasure(slot));
	assert.equal(
		control.get().revision,
		settled,
		"a slot that cannot remount schedules no pending work",
	);
});

test("the first tail projection skips distant mounts but keeps state leases and the latest row", async (t) => {
	const layout = {
		begin() {},
		commit: () => true,
		following: () => true,
		heldId: () => null,
	};
	const pinned = entries.map((entry, i) => ({ ...entry, unsafe: i === 0 }));
	const height = window.innerHeight;
	t.after(() => {
		window.innerHeight = height;
	});
	window.innerHeight = 100;
	const view = await mounted(true, layout, pinned, true);
	try {
		const mountedIndices = (state) =>
			state.pieces.filter((p) => p.kind === "entry").map((p) => p.index);
		// The very first projection matters: the settled DOM alone masks the
		// cost of building 60 entries and immediately throwing 49 away.
		assert.deepEqual(
			mountedIndices(view.first),
			[0, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59],
		);
		assert.deepEqual(mountedIndices(view.get()), mountedIndices(view.first));
	} finally {
		await view.close();
	}
	for (const [outer, tail, held] of [
		[0, true, null],
		[1500, true, null],
		[100, false, null],
		[100, true, "r30"],
	]) {
		window.innerHeight = outer;
		const control = await mounted(
			true,
			{ ...layout, heldId: () => held },
			entries,
			tail,
		);
		try {
			assert.equal(
				control.first.enabled,
				false,
				`outer=${outer} tail=${tail} held=${held}`,
			);
			assert.equal(control.first.pieces.length, entries.length);
			assert.equal(control.get().enabled, true, "measured pane wins on commit");
		} finally {
			await control.close();
		}
	}
});

test("a replaced leading fold proves a prepend only when the next slot advances", async (t) => {
	const fold = (index, ...hidden) => ({
		...entries[index],
		collapsed: true,
		summaryId: `r${index}`,
		recordIds: [`r${index}`, ...hidden],
	});
	const held = [];
	const layout = {
		captureMutation(prepend, survives) {
			if (!prepend) return null;
			// The previous header still belongs to the new fold, but isn't
			// mounted. Project and commit the first visible survivor instead.
			const id = ["r2", "r3"].find(survives);
			assert.equal(id, "r3");
			return {
				sample: { id, viewportOffset: 20, extent: 60 },
				commit: () => held.push(id),
			};
		},
	};
	const view = await mounted(false, layout, [fold(1), entries[3]], false, 0);
	t.after(view.close);
	const render = (next) =>
		act(async () =>
			view.root.render(
				React.createElement(Harness, {
					entries: next,
					layout,
					requested: false,
					report: () => {},
				}),
			),
		);
	await render([fold(2), entries[3], entries[4]]);
	assert.deepEqual(held, [], "a tail append is not a prepend");
	await render([entries[0], fold(1, "r2"), entries[3], entries[4]]);
	assert.deepEqual(held, ["r3"]);
});

test("a leading page projects the present passage and contiguous overscan before the first virtual refresh", async (t) => {
	const height = window.innerHeight;
	window.innerHeight = 100;
	t.after(() => {
		window.innerHeight = height;
	});
	const cuts = [];
	const layout = {
		begin() {},
		commit: () => true,
		following: () => false,
		heldId: () => null,
		captureMutation: (prepend) =>
			prepend
				? {
						sample: { id: "r40", viewportOffset: 0, extent: 480 },
						commit() {
							cuts.push(
								Array.from(
									document.querySelectorAll("[data-lo-entry-key]"),
									(el) => el.dataset.loEntryKey,
								),
							);
						},
					}
				: null,
	};
	const view = await mounted(false, layout, entries.slice(36));
	t.after(view.close);
	view.host.querySelector("[data-region]").scrollTop = 800;
	await act(async () =>
		view.root.render(
			React.createElement(Harness, {
				entries,
				layout,
				requested: true,
				startAtTail: true,
				report: () => {},
			}),
		),
	);
	// Reaching the right window only on the second commit can flash a spacer.
	assert.deepEqual(cuts, [entries.slice(35, 50).map((row) => row.key)]);
});

test("a measured hidden pane drops the provisional tail until resize or a new session", async (t) => {
	let hidden = true;
	const proto = window.HTMLElement.prototype;
	const rect = proto.getBoundingClientRect;
	t.mock.getter(proto, "clientHeight", () => (hidden ? 0 : 100));
	t.mock.method(proto, "getBoundingClientRect", function () {
		return hidden ? new window.DOMRect() : rect.call(this);
	});
	let notify;
	t.mock.method(
		globalThis,
		"ResizeObserver",
		class extends ResizeObserver {
			constructor(callback) {
				super();
				notify = callback;
			}
		},
	);
	let frame;
	globalThis.requestAnimationFrame = (callback) => {
		frame = callback;
		return 1;
	};
	const outer = window.innerHeight;
	window.innerHeight = 100;
	t.after(() => {
		window.innerHeight = outer;
		Reflect.deleteProperty(globalThis, "requestAnimationFrame");
	});
	const counts = [];
	const layout = {
		begin() {},
		cancel() {},
		commit() {
			counts.push(document.querySelectorAll("[data-lo-entry-key]").length);
			return true;
		},
		following: () => true,
		heldId: () => null,
	};
	const view = await mounted(true, layout, entries, true);
	t.after(view.close);
	const region = view.host.querySelector("[data-region]");
	const resize = () =>
		act(async () => {
			frame = null;
			notify([{ target: region }]);
			frame();
		});
	// The first commit is bounded, but an actual 0x0 box cannot locate a slice.
	assert.deepEqual(counts, [10, 60]);
	await resize();
	assert.deepEqual(counts, [10, 60], "identical hidden samples do not commit");
	counts.length = 0;
	await act(async () =>
		view.root.render(
			React.createElement(Harness, {
				entries,
				requested: true,
				startAtTail: true,
				sessionKey: "next",
				layout,
				report() {},
			}),
		),
	);
	assert.deepEqual(counts, [10, 60], "the next session gets its own estimate");
	hidden = false;
	await resize();
	assert.equal(counts.at(-1), 10);
	assert.ok(region.querySelector('[data-record-id="r59"]'));
	assert.equal(region.querySelector('[data-record-id="r0"]'), null);
	// A previously measured tail inset must not turn a hidden sample into
	// a synthetic viewport that needs correcting on every notification.
	counts.length = 0;
	hidden = true;
	await resize();
	await resize();
	assert.deepEqual(counts, [60]);
});

async function mountedKeyWindow(t, rows = entries) {
	const frames = new Map();
	let id = 0;
	globalThis.requestAnimationFrame = (callback) => {
		frames.set(++id, callback);
		return id;
	};
	globalThis.cancelAnimationFrame = (key) => frames.delete(key);
	let active = true;
	let pinned = true;
	const layout = {
		begin() {},
		commit: () => true,
		following: () => pinned,
		heldId: () => null,
		nativeKeyActive: () => active,
	};
	const view = await mounted(true, layout, rows);
	t.after(async () => {
		await view.close();
		Reflect.deleteProperty(globalThis, "requestAnimationFrame");
		Reflect.deleteProperty(globalThis, "cancelAnimationFrame");
	});
	const region = view.host.querySelector("[data-region]");
	const flush = () =>
		act(async () => {
			for (const [key, callback] of [...frames]) {
				frames.delete(key);
				callback();
			}
		});
	return {
		region,
		view,
		frames,
		flush,
		land: () => {
			active = false;
		},
		scroll: (top) => {
			pinned = top >= 1100;
			region.scrollTop = top;
			region.dispatchEvent(new Event("scroll"));
			return flush();
		},
	};
}

test("a covered native key keeps the mounted slice until the pager confirms landing", async (t) => {
	const { view, region, scroll, flush, land } = await mountedKeyWindow(t);
	const rows = () => [...region.querySelectorAll("[data-lo-entry-key]")];
	const initial = view.get();
	const before = rows();
	assert.equal(before.length, 10);
	// At the tail (scrollTop = 1100) the 100px of existing overscan already covers this whole page.
	await scroll(1095);
	assert.equal(rows().length, 10, "no recut on departure from the tail");
	region.dispatchEvent(new Event("scrollend")); // stale end from a prior key
	await flush();
	await scroll(1005);
	assert.equal(view.get(), initial, "no per-frame render while covered");
	assert.deepEqual(rows(), before);
	region.dispatchEvent(new Event("scrollend"));
	land(); // pager's listener can run after the window's listener
	await flush();
	assert.equal(rows()[0].dataset.loEntryKey, "e45", "refill at rest");
	assert.equal(region.scrollTop, 1005);
});

test("repeated keys recut as soon as either edge leaves contiguous coverage, ignoring leased islands", async (t) => {
	const pins = entries.map((row, i) => ({
		...row,
		unsafe: i === 0 || i === 59,
	}));
	const { view, region, scroll } = await mountedKeyWindow(t, pins);
	const row = (i) => region.querySelector(`[data-lo-entry-key="e${i}"]`);
	const initial = view.get();
	await scroll(1040);
	await scroll(1000);
	assert.equal(view.get(), initial);
	assert.equal(row(49), null);
	await scroll(999.5);
	assert.ok(row(49), "a fractional step past the edge needs real rows");
	await scroll(500); // a jump into the spacer, between the two pins
	const middle = view.get();
	assert.equal(middle.enabled, true);
	assert.ok(row(0) && row(25) && row(59));
	assert.equal(row(35), null);
	await scroll(600);
	assert.equal(view.get(), middle, "covered in the other direction too");
	await scroll(600.5);
	assert.ok(row(35));
});

test("without scrollend the next non-key movement refreshes from the actual mounted slice", async (t) => {
	const { region, scroll, land } = await mountedKeyWindow(t);
	const first = () =>
		region.querySelector("[data-lo-entry-key]").dataset.loEntryKey;
	await scroll(1015);
	assert.equal(first(), "e50");
	land();
	await scroll(1014);
	assert.equal(first(), "e45");
	await scroll(1035);
	assert.equal(first(), "e46", "ordinary scrolling keeps its normal overscan");
});

test("a resize bypasses key deferral and teardown cancels a pending landing frame", async (t) => {
	const { region, scroll, frames, view } = await mountedKeyWindow(t);
	const initial = view.get();
	await scroll(1060);
	assert.equal(view.get(), initial);
	Object.defineProperty(region, "clientHeight", { value: 120 });
	await scroll(1059);
	assert.notEqual(view.get(), initial);
	assert.ok(region.querySelector('[data-lo-entry-key="e47"]'));
	await scroll(1058);
	region.dispatchEvent(new Event("scrollend"));
	assert.equal(frames.size, 1);
	await act(async () => view.root.render(null));
	assert.equal(frames.size, 0);
	region.dispatchEvent(new Event("scrollend"));
	assert.equal(frames.size, 0, "detached scroller no longer has a listener");
});

test("a pinned answer commits its exact endpoint once unless the range or lease changes", async (t) => {
	// 100px pane + 100px overscan, with 8px below the entries. The first
	// 8px wrap stays inside the slice; the next one crosses a slot boundary.
	let height = 20;
	let pinned = true;
	const proto = dom.window.HTMLElement.prototype;
	const rect = proto.getBoundingClientRect;
	t.mock.method(proto, "getBoundingClientRect", function () {
		const box = rect.call(this);
		if (this.hasAttribute("data-area")) {
			const extent = 59 * 20 + height;
			return { ...box, height: extent, top: 100 - extent - 8, bottom: 92 };
		}
		return this.dataset.loEntryKey === "e59" ? { ...box, height } : box;
	});
	const layout = {
		begin() {},
		commit: () => true,
		following: () => pinned,
		heldId: () => null,
		retainNavigation: () => () => {},
	};
	const tail = {
		...entries.at(-1),
		active: true,
		estimateType: "assistant",
		estimateKind: "answer",
	};
	const history = entries.slice(0, -1);
	const view = await mounted(true, layout, [...history, tail], true);
	t.after(view.close);
	const region = view.host.querySelector("[data-region]");
	const cues = [];
	const first = () =>
		region.querySelector("[data-lo-entry-key]").dataset.loEntryKey;
	region.addEventListener("lo:transcript-layout", () => cues.push(first()));
	const commits = [];
	let current;
	const render = async (rows) => {
		commits.length = 0;
		cues.length = 0;
		await act(async () =>
			view.root.render(
				React.createElement(Harness, {
					entries: rows,
					requested: true,
					startAtTail: true,
					layout,
					report: (state) => {
						current = state;
					},
					onCommit: (state) => {
						commits.push(state.committedPrefix.current.at(-1));
					},
				}),
			),
		);
		assert.equal(commits.at(-1), 59 * 20 + height);
	};
	const initial = view.get();
	const row = region.querySelector('[data-lo-entry-key="e59"]');
	height = 28;
	const wrapped = [...history, { ...tail, signature: "wrap" }];
	await render(wrapped);
	assert.deepEqual(commits, [1208]);
	assert.deepEqual(cues, ["e50"]);
	assert.equal(initial.prefix.at(-1), 1200, "published prefix stays immutable");
	await render(wrapped);
	assert.equal(
		current.prefix.at(-1),
		1208,
		"unrelated render retains committed height",
	);
	assert.deepEqual(cues, []);
	height = 36;
	await render([...history, { ...tail, signature: "cross" }]);
	assert.equal(first(), "e51");
	assert.equal(current.pieces[0].height, 1020);
	assert.deepEqual(cues, ["e51"], "only the corrected range is announced");
	assert.equal(current.revision, initial.revision);
	assert.equal(region.querySelector('[data-lo-entry-key="e59"]'), row);
	// A fractional departure is a reader position, not a pinned stream.
	pinned = false;
	region.scrollTop = 1099.5;
	height = 40;
	await render([...history, { ...tail, signature: "away" }]);
	assert.ok(current.revision > initial.revision);
	const away = current.revision;
	pinned = true;
	region.scrollTop = 1100;
	height = 24;
	await render([...history, { ...tail, signature: "shrink" }]);
	assert.ok(current.revision > away);
	const shrunk = current.revision;
	height = 28;
	await render([...history, { ...tail, active: false, signature: "settled" }]);
	assert.ok(current.revision > shrunk);
});

test("flag off mounts all entries without window measurement or coordinator transactions", async () => {
	reads = 0;
	const calls = [];
	const offEntries = entries.map((entry) =>
		entry.key === "e40"
			? { ...entry, collapsed: true, recordIds: ["parent", "r40"] }
			: entry,
	);
	const view = await mounted(
		false,
		{
			begin: () => calls.push("begin"),
			commit: () => {
				calls.push("commit");
				document.querySelector("[data-region]").scrollTop = 5;
				calls.push("write");
				return true;
			},
			following: () => false,
			heldId: () => "r40",
			retarget: () => calls.push("retarget"),
			cancel() {},
		},
		offEntries,
		false,
		0,
	);
	try {
		assert.equal(view.host.querySelectorAll("[data-lo-entry-key]").length, 60);
		assert.equal(reads, 0);
		assert.equal(view.get().enabled, false);
		assert.deepEqual(calls, []);
		assert.equal(view.host.querySelector("[data-region]").scrollTop, 0);
	} finally {
		await view.close();
	}
});

test("a successful later commit recovers a transient missing-held-node fallback", async () => {
	let healthy = false;
	const layout = {
		begin() {},
		commit: () => healthy,
		following: () => true,
		heldId: () => null,
		cancel() {},
	};
	const view = await mounted(true, layout);
	try {
		assert.equal(view.get().reason, "missing-held-node");
		healthy = true;
		await act(async () =>
			view.root.render(
				React.createElement(Harness, {
					entries: [...entries],
					requested: true,
					layout,
					report: () => {},
				}),
			),
		);
		assert.equal(
			view.host.querySelectorAll("[data-lo-entry-key]").length < 60,
			true,
		);
	} finally {
		await view.close();
	}
});

test("late font loadingdone preserves omitted prefix extents while remeasuring mounted entries", async () => {
	const fonts = new dom.window.EventTarget();
	Object.defineProperty(document, "fonts", {
		configurable: true,
		value: fonts,
	});
	const view = await mounted(
		true,
		null,
		entries.map((entry) => ({ ...entry, estimate: 13 })),
	);
	try {
		assert.equal(view.get().enabled, true);
		assert.equal(view.host.querySelector('[data-lo-entry-key="e0"]'), null);
		const before = [...view.get().prefix];
		assert.equal(before[1], 20);
		await act(async () =>
			fonts.dispatchEvent(new dom.window.Event("loadingdone")),
		);
		assert.deepEqual(
			view.get().prefix,
			before,
			"font exactness invalidation must not cold-estimate unmounted history",
		);
		assert.equal(view.get().reason, "windowed");
	} finally {
		await view.close();
		Reflect.deleteProperty(document, "fonts");
	}
});

test("a newly captured non-pager transaction anchor is included before DOM projection", async () => {
	const sample = { id: "r0", viewportOffset: 0, extent: 1200 };
	const layout = createScrollLayoutCoordinator({
		held: () => null,
		sample: () => sample,
		measure: () =>
			document.querySelector('[data-record-id="r0"]') ? sample : null,
		inputRevision: () => 1,
		following: () => false,
		write() {},
	});
	const view = await mounted(true, layout);
	try {
		assert.equal(
			view.get().enabled,
			true,
			"a lost lease fallback is not a virtualization pass",
		);
		assert.ok(view.host.querySelector('[data-record-id="r0"]'));
		assert.ok(view.host.querySelectorAll("[data-lo-entry-key]").length < 20);
	} finally {
		await view.close();
	}
});

test("viewport plus held/navigation leases stay disjoint; model-held target mounts locally", async () => {
	const view = await mounted(true);
	try {
		assert.equal(view.get().enabled, true);
		assert.ok(view.host.querySelectorAll("[data-lo-entry-key]").length < 20);
		assert.ok(
			view.host.querySelector('[data-record-id="r40"]'),
			"held paging node must never be removed",
		);
		assert.equal(view.host.querySelector('[data-record-id="r0"]'), null);
		let release;
		await act(async () => {
			release = view.get().acquire("r0");
		});
		assert.ok(
			view.host.querySelector('[data-record-id="r0"]'),
			"navigation mount must precede DOM reachability/history decisions",
		);
		assert.ok(
			view.host.querySelectorAll("[data-lo-entry-key]").length < 20,
			"distant lease must not mount its whole intervening history",
		);
		await act(async () => release());
		assert.equal(view.host.querySelector('[data-record-id="r0"]'), null);
	} finally {
		await view.close();
	}
});

test("one incompatible code/media/open entry leases an island rather than disabling the viewport", async () => {
	const view = await mounted(
		true,
		null,
		entries.map((entry, index) => ({ ...entry, unsafe: index < 2 })),
	);
	try {
		assert.equal(view.get().reason, "windowed");
		assert.ok(view.host.querySelector('[data-lo-entry-key="e0"]'));
		assert.ok(view.host.querySelector('[data-lo-entry-key="e1"]'));
		assert.ok(view.host.querySelectorAll("[data-lo-entry-key]").length < 20);
	} finally {
		await view.close();
	}
});

test("a majority of unmigrated state degrades explicitly instead of promising a bounded DOM", async () => {
	const view = await mounted(
		true,
		null,
		entries.map((entry, index) => ({ ...entry, unsafe: index < 40 })),
	);
	try {
		assert.equal(view.get().enabled, false);
		assert.equal(view.get().reason, "pinned-state-density");
		assert.equal(view.host.querySelectorAll("[data-lo-entry-key]").length, 60);
	} finally {
		await view.close();
	}
});

test("layout.begin() and layout.commit() stay 1:1 balanced across non-entry re-renders", async () => {
	let openTransactions = 0;
	let beginCount = 0;
	let commitCount = 0;
	const layout = {
		begin() {
			beginCount += 1;
			openTransactions += 1;
		},
		commit() {
			commitCount += 1;
			openTransactions = 0;
			return true;
		},
		following: () => false,
		heldId: () => "r40",
		cancel() {
			openTransactions = 0;
		},
		retainNavigation() {
			return () => {};
		},
	};
	const view = await mounted(true, layout, entries);
	try {
		assert.equal(
			openTransactions,
			0,
			"initial mount must leave no open scroll-anchor transaction",
		);
		const beginsBefore = beginCount;
		const commitsBefore = commitCount;
		const readsBefore = reads;
		// Re-render 5 times with the exact same `entries`, `requested`, `layout`,
		// and `sessionKey` (simulating unrelated parent state re-renders where
		// the 16-dep measurement effect skips).
		for (let step = 0; step < 5; step += 1) {
			await act(async () =>
				view.root.render(
					React.createElement(Harness, {
						entries,
						requested: true,
						layout,
						report: () => {},
					}),
				),
			);
			assert.equal(
				openTransactions,
				0,
				`non-entry re-render ${step} must balance layout.begin() with layout.commit()`,
			);
		}
		assert.equal(
			beginCount - beginsBefore,
			5,
			"each non-entry re-render opens one layout transaction",
		);
		assert.equal(
			commitCount - commitsBefore,
			5,
			"each non-entry re-render commits its layout transaction 1:1",
		);
		assert.equal(
			reads,
			readsBefore,
			"dep-scoped DOM measurement effect stays skipped on non-entry re-renders",
		);
	} finally {
		await view.close();
	}
});

// Off-tail streaming growth (operator: "scroll jitter when scrolling up").
// A 100px pane with 8px below the entries; e59 is the streaming answer. The
// reader parks 150px above the tail, so e59 is mounted only by its active
// lease and its height can move no spacer. `coordinator: "real"` wires the
// real coordinator the way the pager does: a standing reader hold (sampled
// once the gesture settled), the first visible row as the transaction sample,
// `following` at the tail offset and drift written back to the scroller.
async function offTailStream(
	t,
	{
		coordinator = "stub",
		heldId = () => null,
		standingRow = null,
		park = 958,
	} = {},
) {
	const proto = dom.window.HTMLElement.prototype;
	let tailHeight = 20;
	let width = 600;
	const tailTop = () => 59 * 20 + tailHeight + 8 - 100;
	let scrollTop = tailTop();
	let unanchoredShift = 0;
	const heights = new Map();
	const rowHeight = (key) =>
		key === "e59" ? tailHeight : (heights.get(key) ?? 20);
	t.mock.method(proto, "getBoundingClientRect", function () {
		const extent = 59 * 20 + tailHeight;
		const areaTop = -scrollTop - unanchoredShift;
		const box = (top, height) => ({
			top,
			bottom: top + height,
			left: 0,
			right: width,
			width,
			height,
			x: 0,
			y: top,
		});
		if (this.hasAttribute("data-region")) return box(0, 100);
		if (this.hasAttribute("data-area")) return box(areaTop, extent);
		const key = this.dataset.loEntryKey;
		if (!key) return box(0, 0);
		const index = Number(key.slice(1));
		let top = areaTop;
		for (let i = 0; i < index; i += 1) top += rowHeight(`e${i}`);
		return box(top, rowHeight(key));
	});
	const frames = new Map();
	let frameId = 0;
	globalThis.requestAnimationFrame = (callback) => {
		frames.set(++frameId, callback);
		return frameId;
	};
	globalThis.cancelAnimationFrame = (key) => frames.delete(key);
	t.after(() => {
		Reflect.deleteProperty(globalThis, "requestAnimationFrame");
		Reflect.deleteProperty(globalThis, "cancelAnimationFrame");
	});
	const counts = { begin: 0, commit: 0 };
	let input = 0;
	let standing = null;
	const rowSample = (el) => ({
		id: el.dataset.recordId,
		viewportOffset: el.getBoundingClientRect().top,
		extent: 0,
	});
	const visible = () => {
		for (const el of document.querySelectorAll("[data-record-id]")) {
			const { top, bottom } = el.getBoundingClientRect();
			if (bottom > 0 && top < 100) return rowSample(el);
		}
		return null;
	};
	const inner =
		coordinator === "real"
			? createScrollLayoutCoordinator({
					held: () => standing,
					sample: visible,
					measure: (id) => {
						const el = document.querySelector(`[data-record-id="${id}"]`);
						return el ? rowSample(el) : null;
					},
					inputRevision: () => input,
					following: () => scrollTop === tailTop(),
					write: (drift) => {
						scrollTop = drift === "tail" ? tailTop() : scrollTop + drift;
					},
				})
			: {
					begin() {},
					commit: () => true,
					following: () => scrollTop === tailTop(),
					heldId,
					retarget() {},
					retireMissing: () => false,
					cancel() {},
					retainNavigation: () => () => {},
				};
	const layout = {
		...inner,
		begin() {
			counts.begin += 1;
			inner.begin();
		},
		commit(retain) {
			counts.commit += 1;
			return inner.commit(retain);
		},
	};
	const tail = {
		...entries.at(-1),
		active: true,
		estimateType: "assistant",
		estimateKind: "answer",
	};
	const history = entries.slice(0, -1);
	const view = await mounted(true, layout, [...history, tail], true, scrollTop);
	t.after(view.close);
	const region = view.host.querySelector("[data-region]");
	Object.defineProperty(region, "scrollTop", {
		configurable: true,
		get: () => scrollTop,
		set: (value) => {
			scrollTop = value;
		},
	});
	let cues = 0;
	region.addEventListener("lo:transcript-layout", () => {
		cues += 1;
	});
	const flush = () =>
		act(async () => {
			for (const [key, callback] of [...frames]) {
				frames.delete(key);
				callback();
			}
		});
	const mountedKeys = () =>
		[...region.querySelectorAll("[data-lo-entry-key]")]
			.map((el) => el.dataset.loEntryKey)
			.join(",");
	let current = view.get();
	let commits = 0;
	let committedEnd = null;
	const render = async (rows) => {
		await act(async () =>
			view.root.render(
				React.createElement(Harness, {
					entries: rows,
					requested: true,
					startAtTail: true,
					layout,
					report: (state) => {
						current = state;
					},
					onCommit: (state) => {
						commits += 1;
						committedEnd = state.committedPrefix.current.at(-1);
					},
				}),
			),
		);
	};
	let step = 0;
	const stream = {
		region,
		tail,
		history,
		counts,
		tailTop,
		get current() {
			return current;
		},
		get scrollTop() {
			return scrollTop;
		},
		mountedKeys,
		flush,
		setWidth: (value) => {
			width = value;
		},
		setHeight: (key, value) => {
			heights.set(key, value);
		},
		get tailHeight() {
			return tailHeight;
		},
		/** A settled reader gesture: real travel, a frame, then the standing hold. */
		scroll: async (top) => {
			input += 1;
			standing = null;
			scrollTop = top;
			region.dispatchEvent(new Event("scroll"));
			await flush();
			if (coordinator === "real") {
				const row = standingRow
					? document.querySelector(`[data-record-id="${standingRow}"]`)
					: null;
				standing = row ? rowSample(row) : visible();
			}
		},
		/**
		 * One streaming flush. On normal top-down `flex-col`, growth at the bottom
		 * does not shift `scrollTop` for a parked reader; `anchor: false` models an
		 * external unanchored shift pushing the viewport past its slice edge.
		 */
		grow: async ({
			to = tailHeight + 8,
			anchor = true,
			row = {},
			rows = (earlier) => earlier,
			before = () => {},
		} = {}) => {
			const keys = mountedKeys();
			const revision = current.revision;
			const begins = counts.begin;
			const commitCalls = counts.commit;
			commits = 0;
			cues = 0;
			if (!anchor) unanchoredShift += to - tailHeight;
			tailHeight = to;
			step += 1;
			before();
			await render([
				...rows(history),
				{ ...tail, signature: `grow-${step}`, ...row },
			]);
			return {
				commits,
				cues,
				begins: counts.begin - begins,
				commitCalls: counts.commit - commitCalls,
				revisionBumps: current.revision - revision,
				recut: mountedKeys() !== keys,
				committedEnd,
			};
		},
	};
	// Settle the tail-pinned mount, then park the reader off the tail.
	await render([...history, tail]);
	await stream.scroll(park);
	return stream;
}

/** The row at the pane's top edge must be mounted (coverage, not a spacer). */
function assertCovered(stream, label) {
	for (const el of stream.region.querySelectorAll("[data-lo-entry-key]")) {
		const { top, bottom } = el.getBoundingClientRect();
		if (top <= 0 && bottom > 0) return;
	}
	assert.fail(`${label}: no mounted row covers the top of the pane`);
}

for (const coordinator of ["stub", "real"]) {
	test(`off-tail streaming growth at a parked position commits once without a revision (${coordinator} coordinator)`, async (t) => {
		const stream = await offTailStream(t, { coordinator });
		const parked = stream.mountedKeys();
		assert.ok(parked.includes("e59"), "the active answer stays leased");
		assert.ok(!parked.includes("e58"), "a spacer sits between slice and tail");
		for (let i = 1; i <= 5; i += 1) {
			const result = await stream.grow();
			assert.equal(result.commits, 1, `growth ${i}: one commit`);
			assert.equal(result.revisionBumps, 0, `growth ${i}: no revision`);
			assert.equal(result.begins, 1, `growth ${i}: one layout transaction`);
			assert.equal(result.commitCalls, 1);
			assert.equal(result.recut, false, `growth ${i}: slice unchanged`);
			assert.equal(result.committedEnd, 59 * 20 + stream.tailHeight);
			assert.equal(result.cues, 1, "the layout cue carries the new endpoint");
			assertCovered(stream, `growth ${i}`);
		}
		assert.equal(stream.mountedKeys(), parked);
		assert.equal(
			stream.scrollTop,
			958,
			"the reader's scrollTop stayed pinned to their passage",
		);
	});

	test(`continued native motion still recuts real slice moves between off-tail growths (${coordinator} coordinator)`, async (t) => {
		const stream = await offTailStream(t, { coordinator });
		const seen = new Set([stream.mountedKeys()]);
		for (let i = 1; i <= 6; i += 1) {
			await stream.scroll(stream.scrollTop - 40);
			assertCovered(stream, `scroll ${i}`);
			seen.add(stream.mountedKeys());
			const result = await stream.grow();
			assert.equal(result.commits, 1, `growth ${i}: one commit`);
			assert.equal(result.revisionBumps, 0, `growth ${i}: no revision`);
			assertCovered(stream, `growth ${i}`);
		}
		assert.ok(seen.size > 2, "native travel moved the slice several times");
	});
}

test("off-tail growth that leaves its slice recuts it through refresh (stub, no anchoring)", async (t) => {
	const stream = await offTailStream(t);
	const parked = stream.mountedKeys();
	let recut = false;
	for (let i = 0; i < 4 && !recut; i += 1) {
		const result = await stream.grow({
			to: stream.tailHeight + 24,
			anchor: false,
		});
		assertCovered(stream, `unanchored growth ${i}`);
		assert.equal(result.committedEnd, 59 * 20 + stream.tailHeight);
		recut = result.recut;
	}
	assert.ok(recut, "the viewport moved out of its slice and was recut");
	assert.notEqual(stream.mountedKeys(), parked);
});

test("off-tail growth keeps the full re-projection for every other change", async (t) => {
	const revised = (result, label) => {
		assert.ok(result.revisionBumps > 0, `${label}: revision path`);
		assert.equal(result.commits, 2, `${label}: second commit kept`);
	};
	await t.test(
		"a fresh fractional departure still carries the tail inset",
		async (t) => {
			const stream = await offTailStream(t);
			await stream.scroll(stream.tailTop());
			stream.region.scrollTop = stream.tailTop() - 0.5; // no scroll frame has re-measured it
			revised(await stream.grow({ anchor: false }), "departure");
		},
	);
	await t.test("a pager hold inside the growing answer", async (t) => {
		revised(
			await (await offTailStream(t, { heldId: () => "r59" })).grow(),
			"stub hold on r59",
		);
		const real = await offTailStream(t, {
			coordinator: "real",
			standingRow: "r59",
		});
		const result = await real.grow();
		assert.ok(result.revisionBumps > 0, "real hold on r59: revision path");
	});
	await t.test("a width change", async (t) => {
		const stream = await offTailStream(t);
		stream.setWidth(580);
		revised(await stream.grow(), "width");
	});
	await t.test("an active selection", async (t) => {
		const stream = await offTailStream(t);
		const slot = stream.region.querySelector('[data-lo-entry-key="e50"]');
		slot.append(document.createTextNode("selected words"));
		await act(async () => {
			window.getSelection().selectAllChildren(slot);
			document.dispatchEvent(new Event("selectionchange"));
		});
		revised(await stream.grow(), "selection");
		window.getSelection().removeAllRanges();
	});
	await t.test("a disclosure toggled in the same flush", async (t) => {
		const stream = await offTailStream(t);
		const slot = stream.region.querySelector('[data-lo-entry-key="e50"]');
		const trigger = document.createElement("button");
		trigger.setAttribute("data-lo-uncontrolled-disclosure", "");
		slot.append(trigger);
		const result = await stream.grow({
			before: () =>
				trigger.dispatchEvent(new Event("click", { bubbles: true })),
		});
		assert.ok(result.revisionBumps >= 2, "toggle plus re-projection");
		assert.ok(result.begins >= 2, "a second layout transaction");
	});
	await t.test("a shrinking answer", async (t) => {
		const stream = await offTailStream(t);
		revised(await stream.grow({ to: 12 }), "shrink");
	});
	await t.test("a settled answer growing", async (t) => {
		// Parked near enough that the settled answer stays in the slice (an
		// unleased answer outside it is not measured at all, as today).
		const stream = await offTailStream(t, { park: 1058 });
		assert.ok(stream.mountedKeys().includes("e59"));
		revised(await stream.grow({ row: { active: false } }), "settled");
	});
	await t.test("a second entry changing with the answer", async (t) => {
		const stream = await offTailStream(t);
		// A real re-measure needs a new signature; ResizeObserver covers the rest.
		const result = await stream.grow({
			before: () => stream.setHeight("e50", 30),
			rows: (earlier) =>
				earlier.map((row) =>
					row.key === "e50" ? { ...row, signature: "taller" } : row,
				),
		});
		assert.ok(result.revisionBumps > 0, "two entries: revision path");
	});
});
