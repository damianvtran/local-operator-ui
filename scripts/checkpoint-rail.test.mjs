import assert from "node:assert/strict";
import { unlink, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

/*
 * THE CHECKPOINT RAIL, RENDERED — dots, hit targets, passive turn previews
 * and §D5's states, driven through the shipped component.
 *
 * A static render would prove none of it: the card is a hover/focus-gated
 * Radix popover with an intent delay, so whether it opens, what it says, and
 * when it closes after leaving a mark are all EFFECTS of real
 * event dispatch and real timers. The intent window is exercised with REAL
 * milliseconds (the delays are the shipped constants, so a change to either is
 * felt here) rather than fake timers, because React's scheduler and Radix's
 * layering both schedule work of their own and a mocked clock wide enough to
 * hold both stops discriminating between the component's delay and its
 * neighbours'.
 *
 * The ported layout is jsdom's, so this file cannot see the card's position or
 * the overlap density of 267 ticks — those are the driver scenes' subject
 * (Phase 2). It can check the mounted window, accessible labels, fixed pitch,
 * and whether each preview reads the right manifest and resident records.
 */

const bundle = await build({
	stdin: {
		contents:
			'export { CheckpointRail, CHECKPOINT_CARD_OPEN_DELAY_MS, CHECKPOINT_CARD_CLOSE_DELAY_MS, checkpointRailLabel, checkpointRailWindow, checkpointRailMarkTop, checkpointRailContentHeight, checkpointRailRevealScrollTop, RAIL_PITCH_PX, RAIL_TRACK_PAD_PX, RAIL_BUILDING_MARK_PX, RAIL_PORT_MAX_PX } from "./src/renderer/src/features/chat/canonical/checkpoint-rail"; export { setLocale } from "./src/i18n";',
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	jsx: "automatic",
	// The renderer's aliases are tsconfig paths, not node resolutions; and the
	// dependency entries are resolved ESM-first, or a CJS package that
	// `require`s react (lucide-react) becomes an unbundleable dynamic require
	// with react held external.
	alias: {
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
	},
	mainFields: ["module", "main"],
	conditions: ["import"],
	external: ["react", "react-dom", "react/jsx-runtime"],
	write: false,
});
// Written beside this file rather than imported as a data: URL, for the same
// reason `warm-session.test.mjs` gives: react stays external, and a data: URL
// has no base path from which to resolve it.
const bundlePath = new URL("./_checkpoint-rail.bundle.mjs", import.meta.url);
await writeFile(bundlePath, bundle.outputFiles[0].text);
/*
 * A bootstrap DOM installed BEFORE the import, and the placement is
 * load-bearing rather than tidy. Module-level environment probes in the
 * dependency graph (`canUseDOM`-style constants, evaluated once at import
 * time) capture a browserless answer for the whole process when the bundle is
 * imported with no `window`/`document` — measured while debugging this file:
 * the popover mounted, `open` was true, and Radix portalled NOTHING, silently.
 * With the globals installed first, the same code renders. The per-case DOMs
 * below still install and restore their own globals around each mount.
 */
const bootstrap = new JSDOM("<!doctype html><div></div>", {
	url: "http://localhost/",
});
globalThis.window = bootstrap.window;
globalThis.document = bootstrap.window.document;
const {
	CheckpointRail,
	CHECKPOINT_CARD_OPEN_DELAY_MS,
	checkpointRailLabel,
	CHECKPOINT_CARD_CLOSE_DELAY_MS,
	checkpointRailWindow,
	checkpointRailMarkTop,
	checkpointRailContentHeight,
	checkpointRailRevealScrollTop,
	RAIL_PITCH_PX,
	RAIL_TRACK_PAD_PX,
	RAIL_BUILDING_MARK_PX,
	RAIL_PORT_MAX_PX,
	setLocale,
} = await import(bundlePath.href);
await unlink(bundlePath);
const { createRoot } = await import("react-dom/client");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** One checkpoint, with the fields a case is not about filled in plausibly. */
const checkpoint = (over = {}) => ({
	id: "u1",
	kind: "user",
	turn: 1,
	ts: 1780000000,
	seq: 10,
	text: "a message",
	...over,
});

const completion = (over = {}) =>
	checkpoint({
		id: "c1",
		kind: "completion",
		naming: { state: "pending", name: null, summary: null },
		...over,
	});

/**
 * A DOM for one case, with the shims the shipped component reaches for and
 * jsdom does not implement — the same rule `chat-image-expand.test.mjs` states:
 * only the ones actually touched, so a component that starts needing another
 * fails loudly here rather than silently no-oping.
 */
async function mountRail(initial) {
	const dom = new JSDOM("<!doctype html><div id='root'></div>", {
		url: "http://localhost/",
		pretendToBeVisual: true,
	});
	const { window } = dom;
	const originals = new Map();
	const shims = {
		window,
		document: window.document,
		HTMLElement: window.HTMLElement,
		HTMLButtonElement: window.HTMLButtonElement,
		Element: window.Element,
		Node: window.Node,
		Event: window.Event,
		CustomEvent: window.CustomEvent,
		MouseEvent: window.MouseEvent,
		KeyboardEvent: window.KeyboardEvent,
		requestAnimationFrame: window.requestAnimationFrame.bind(window),
		cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
		/*
		 * Radix's focus scope watches the layer for added/removed nodes and reads
		 * computed style; the popper sizes itself with a `ResizeObserver`.
		 */
		MutationObserver: window.MutationObserver,
		NodeFilter: window.NodeFilter,
		HTMLInputElement: window.HTMLInputElement,
		getComputedStyle: window.getComputedStyle.bind(window),
		ResizeObserver: class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
		localStorage: window.localStorage,
		sessionStorage: window.sessionStorage,
		IS_REACT_ACT_ENVIRONMENT: true,
		matchMedia: (query) => ({
			matches: false,
			media: query,
			onchange: null,
			addListener() {},
			removeListener() {},
			addEventListener() {},
			removeEventListener() {},
			dispatchEvent: () => false,
		}),
	};
	for (const [key, value] of Object.entries(shims)) {
		originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, {
			configurable: true,
			writable: true,
			value,
		});
	}
	Object.defineProperty(window, "matchMedia", {
		configurable: true,
		value: shims.matchMedia,
	});
	/*
	 * The top-layer pseudo-classes, answered directly.
	 *
	 * @floating-ui asks `element.matches(":modal")` (and `:popover-open`)
	 * while it computes the card's containing block, and jsdom's selector
	 * engine loops on those: `:modal` → `isFullscreen` → `matches(":fullscreen")`
	 * → the same engine again, a recursion that only stops when the stack
	 * overflows into an inner try/catch which reads it as `false`. Measured on
	 * this file: ~10s of CPU per opened card, every sample inside nwsapi. jsdom
	 * implements no top layer, so `false` is the answer the recursion always
	 * reached anyway; this is that answer with the recursion skipped, and
	 * nothing else about matching changes.
	 */
	const TOP_LAYER_QUERIES = new Set([":modal", ":fullscreen", ":popover-open"]);
	const nativeMatches = window.Element.prototype.matches;
	window.Element.prototype.matches = function matches(selector) {
		if (TOP_LAYER_QUERIES.has(selector)) return false;
		return nativeMatches.call(this, selector);
	};

	const root = createRoot(window.document.getElementById("root"));
	const calls = { jumps: [] };
	const render = async (props) => {
		act(() => {
			root.render(
				React.createElement(CheckpointRail, {
					sessionId: "s1",
					checkpoints: [],
					onJump: (id) => calls.jumps.push(id),
					...props,
				}),
			);
		});
		await act(async () => {});
	};
	const flush = async () => {
		await act(async () => {});
	};
	const api = {
		window,
		document: window.document,
		calls,
		render,
		flush,
		rail: () => window.document.querySelector("[data-lo-checkpoint-rail]"),
		ticks: () => [...window.document.querySelectorAll("[data-checkpoint-id]")],
		tick: (id) => window.document.querySelector(`[data-checkpoint-id="${id}"]`),
		dialog: () => window.document.querySelector("[role='tooltip']"),
		async close() {
			act(() => {
				root.unmount();
			});
			// Radix queues its unmount autofocus event for the next task. Drain
			// it before restoring the host's incompatible CustomEvent constructor.
			await act(async () => sleep(0));
			for (const [name, descriptor] of originals) {
				if (descriptor) Object.defineProperty(globalThis, name, descriptor);
				else Reflect.deleteProperty(globalThis, name);
			}
			dom.window.close();
		},
		/**
		 * Focus a tick the way a keyboard reader arrives at one.
		 *
		 * `blur()` first is not ceremony: a tick that is ALREADY focused fires no
		 * second `focus` event, so re-opening a card on the same button after an
		 * earlier interaction is a case `focus()` alone silently no-ops.
		 */
		focusTick: async (id) => {
			const element = window.document.querySelector(
				`[data-checkpoint-id="${id}"]`,
			);
			assert.ok(element, `no tick ${id} to focus`);
			act(() => {
				element.blur();
				element.focus();
			});
			await act(async () => {});
		},
	};
	await render(initial);
	return api;
}

/** The `pointerover`/`pointerout` pair React synthesises enter/leave from. */
const pointer = (rail, element, type) => {
	act(() => {
		element.dispatchEvent(
			new rail.window.MouseEvent(type, {
				bubbles: true,
				cancelable: true,
			}),
		);
	});
};

test("an empty manifest renders nothing, and a building one renders only its mark", async () => {
	const rail = await mountRail({ checkpoints: [], building: false });
	try {
		assert.equal(
			rail.rail(),
			null,
			"empty is nothing rendered, not an empty rail",
		);
		assert.equal(rail.ticks().length, 0);

		await rail.render({ checkpoints: [], building: true });
		assert.ok(rail.rail(), "the building state mounts the rail");
		const marks = rail.rail().querySelectorAll(".animate-pulse-visible");
		assert.equal(
			marks.length,
			1,
			"one liveness element, and it is the top mark",
		);
		assert.equal(marks[0].getAttribute("aria-hidden"), "true");
		assert.ok(
			marks[0].className.includes("mx-auto") &&
				marks[0].className.includes("size-1.5"),
			"building dot shares the centre and size of the resting marks",
		);

		await rail.render({
			checkpoints: [checkpoint({ id: "u1", seq: 10 })],
			building: true,
		});
		assert.equal(
			rail.ticks().length,
			1,
			"checkpoints that arrived during the build already paint",
		);

		await rail.render({
			checkpoints: [checkpoint({ id: "u1", seq: 10 })],
			building: false,
		});
		assert.equal(
			rail.rail().querySelectorAll(".animate-pulse-visible").length,
			0,
			"the mark leaves when the build settles",
		);
	} finally {
		await rail.close();
	}
});

const COLOR_TRANSITION = /\btransition(?:-colors|-all)?\b/;

test("one dot and one accessible location move together without a colour cross-fade", async () => {
	const checkpoints = [
		checkpoint({ id: "u1", turn: 1 }),
		checkpoint({ id: "u2", turn: 2 }),
	];
	const rail = await mountRail({ checkpoints });
	try {
		for (const activeId of ["u1", "u2", "u1"]) {
			await rail.render({ checkpoints, activeId });
			const active = rail.tick(activeId);
			assert.deepEqual(
				rail.ticks().filter((tick) => tick.dataset.markState === "active"),
				[active],
			);
			assert.deepEqual(
				rail
					.ticks()
					.filter((tick) => tick.getAttribute("aria-current") === "location"),
				[active],
			);
			for (const tick of rail.ticks()) {
				assert.doesNotMatch(
					tick.querySelector("span").className,
					COLOR_TRANSITION,
				);
			}
		}
	} finally {
		await rail.close();
	}
});

test("only user checkpoints render (completions are excluded defensively) at the compact subtle geometry", async () => {
	const checkpoints = [
		checkpoint({
			id: "u1",
			turn: 1,
			seq: 0,
			ts: new Date(2026, 8, 28, 14, 32).getTime() / 1000,
			text: "First user turn",
		}),
		completion({
			id: "c1",
			turn: 1,
			seq: 50,
			naming: {
				state: "ready",
				name: "Fix the build",
				summary: "One sentence.",
			},
		}),
		checkpoint({
			id: "u2",
			turn: 2,
			seq: 100,
			ts: 0,
			text: "Second user turn",
		}),
	];
	const rail = await mountRail({ checkpoints });
	try {
		const ticks = rail.ticks();
		assert.equal(
			ticks.length,
			2,
			"agent completion rows never render as ticks",
		);
		assert.deepEqual(
			ticks.map((tick) => tick.getAttribute("data-checkpoint-id")),
			["u1", "u2"],
			"keyboard order is user-manifest order",
		);
		assert.deepEqual(
			ticks.map((tick) => tick.getAttribute("aria-label")),
			[
				"Jump to your message in turn 1 of 2, 2:32 PM",
				"Jump to your message in turn 2 of 2",
			],
		);
		for (const tick of ticks) {
			assert.equal(tick.tagName, "BUTTON");
			assert.equal(tick.getAttribute("type"), "button");
			assert.equal(
				tick.style.height,
				`${RAIL_PITCH_PX}px`,
				"the full pitch is hittable",
			);
			assert.ok(tick.className.includes("w-6"), "and 24px wide");
			assert.ok(
				tick.className.includes("justify-center"),
				"marks share one centre in either direction",
			);
			const bar = tick.querySelector("span");
			assert.ok(
				bar.className.includes("size-1.5") &&
					bar.className.includes("rounded-full"),
				"rest is a 6px dot",
			);
			assert.ok(
				bar.className.includes("bg-ink-disabled"),
				"the rest ink is the quiet PERCEPTIBLE role",
			);
			assert.equal(bar.getAttribute("aria-hidden"), "true");
		}
		/* The pointer must reach the ticks and nothing else on the rail. */
		assert.ok(rail.rail().className.includes("pointer-events-none"));
		assert.ok(ticks[0].className.includes("pointer-events-auto"));
		/* Rail sits along the inline-start edge (left in LTR, right in RTL). */
		assert.ok(rail.rail().className.includes("start-3"));
		assert.equal(rail.rail().className.includes("end-3"), false);
		assert.equal(rail.rail().hasAttribute("data-rail-clear-overview"), false);

		const dense = Array.from({ length: 267 }, (_, index) =>
			checkpoint({
				id: `d${index}`,
				turn: index + 1,
				seq: index,
				text: `User message ${index}`,
			}),
		);
		await rail.render({ checkpoints: dense });
		const frame = rail.document.querySelector("[data-rail-frame]");
		assert.equal(frame.getAttribute("data-checkpoint-count"), "267");
		const mounted = rail.ticks();
		assert.ok(
			mounted.length < 267,
			`the dense rail is windowed: ${mounted.length} mounted`,
		);
		const indices = mounted.map((tick) =>
			Number(tick.getAttribute("data-checkpoint-id").slice(1)),
		);
		assert.deepEqual(
			indices,
			[...indices].sort((a, b) => a - b),
			"DOM order is manifest order, so the dense rail reads top to bottom",
		);
		assert.equal(indices[0], 0, "the window covers the port at the head");
		for (const [position, tick] of mounted.entries()) {
			assert.equal(tick.style.height, `${RAIL_PITCH_PX}px`);
			assert.equal(
				tick.style.top,
				`${RAIL_TRACK_PAD_PX + indices[position] * RAIL_PITCH_PX}px`,
				"each mark sits at pad + index x pitch",
			);
		}
		const track = rail.document.querySelector("[data-rail-track]");
		assert.equal(
			track.style.height,
			`${267 * RAIL_PITCH_PX + 2 * RAIL_TRACK_PAD_PX}px`,
			"the spacer keeps the full list's height",
		);
	} finally {
		await rail.close();
	}
});

test("the memoised rail repaints on a live locale change (review round 1, M3)", async () => {
	const checkpoints = [checkpoint({ id: "u1", turn: 3, ts: 0 })];
	const rail = await mountRail({ checkpoints });
	try {
		assert.equal(
			rail.tick("u1").getAttribute("aria-label"),
			"Jump to your message in turn 3 of 3",
			"the English label is the baseline this case switches away from",
		);
		await act(async () => {
			setLocale("fr");
		});
		await rail.flush();
		assert.equal(
			rail.tick("u1").getAttribute("aria-label"),
			"Aller à votre message du tour 3 sur 3",
			"the rail kept its language after the locale changed",
		);
	} finally {
		await rail.close();
		setLocale("en");
	}
});

test("hover/focus popover opens inward (right in LTR, left in RTL) with no collision flip", async () => {
	const rail = await mountRail({
		checkpoints: [
			checkpoint({ id: "u1", turn: 1, seq: 0, text: "inward preview" }),
		],
	});
	try {
		/*
		 * Give jsdom a spacious 1400x900 viewport and place the tick in the center
		 * (x=700..724) so Floating UI's flip() middleware has >600px on both sides
		 * and cannot mask a wrong `side` prop via edge-collision flipping.
		 */
		Object.defineProperty(rail.document.documentElement, "clientWidth", {
			configurable: true,
			value: 1400,
		});
		Object.defineProperty(rail.document.documentElement, "clientHeight", {
			configurable: true,
			value: 900,
		});
		const tick = rail.tick("u1");
		tick.getBoundingClientRect = () => ({
			x: 700,
			y: 400,
			top: 400,
			left: 700,
			right: 724,
			bottom: 400 + RAIL_PITCH_PX,
			width: 24,
			height: RAIL_PITCH_PX,
			toJSON() {
				return this;
			},
		});

		await rail.focusTick("u1");
		const ltrCard = rail.dialog();
		assert.ok(ltrCard, "LTR focus opens the preview tooltip");
		assert.equal(
			ltrCard.getAttribute("data-side"),
			"right",
			"LTR popover opens inward to the right of the left-edge rail",
		);

		await act(async () => {
			setLocale("ur");
		});
		await rail.flush();
		await rail.focusTick("u1");
		const rtlCard = rail.dialog();
		assert.ok(rtlCard, "RTL focus opens the preview tooltip");
		assert.equal(
			rtlCard.getAttribute("data-side"),
			"left",
			"RTL popover opens inward to the left of the right-edge rail",
		);
	} finally {
		await rail.close();
		setLocale("en");
	}
});

test("a switch seeds the inbound port while the outbound mark is still reported (design round 4)", async () => {
	const outbound = [
		checkpoint({ id: "u1", seq: 0 }),
		checkpoint({ id: "u2", turn: 2, seq: 50 }),
	];
	/*
	 * The browser clamps the seed to the track less a 420px port. The inbound
	 * mark `v230` already sits in that port, past the follow's 24px pad.
	 */
	const inbound = Array.from({ length: 240 }, (_, index) =>
		checkpoint({ id: `v${index}`, turn: index + 1, seq: index }),
	);
	const expectedHeight = checkpointRailContentHeight(inbound.length, false);
	const rail = await mountRail({ sessionId: "s1", checkpoints: outbound });
	try {
		const frame = rail.document.querySelector("[data-rail-frame]");
		assert.ok(frame, "the rail has a port to seed");
		const writes = [];
		let position = 0;
		Object.defineProperty(frame, "scrollTop", {
			configurable: true,
			get: () => position,
			set: (value) => {
				writes.push(value);
				position = Math.min(value, expectedHeight - 420);
			},
		});
		Object.defineProperty(frame, "scrollHeight", {
			configurable: true,
			get: () => {
				throw new Error("the port seed read scrollHeight (a forced layout)");
			},
		});
		Object.defineProperty(frame, "clientHeight", {
			configurable: true,
			value: 420,
		});
		Object.defineProperty(
			rail.window.Element.prototype,
			"getBoundingClientRect",
			{
				configurable: true,
				value() {
					throw new Error("the rail measured a rect on the seed/follow path");
				},
			},
		);

		/* The switch: inbound ticks, the outbound mark still reported as active. */
		await rail.render({
			activeId: "u2",
			checkpoints: inbound,
			sessionId: "s2",
		});
		assert.deepEqual(
			writes,
			[expectedHeight],
			`the commit that paints the inbound ticks seeded the port to the tail: ${JSON.stringify(writes)}`,
		);

		/* The inbound mark arrives inside the tail port: no extra scroll write. */
		writes.length = 0;
		await rail.render({
			activeId: "v230",
			checkpoints: inbound,
			sessionId: "s2",
		});
		assert.deepEqual(
			writes,
			[],
			`a mark already inside the port does not move it: ${JSON.stringify(writes)}`,
		);

		/* And a later mark-less moment (a scroll, a reveal) must not pull it back to the tail. */
		writes.length = 0;
		await rail.render({
			activeId: null,
			checkpoints: inbound,
			sessionId: "s2",
		});
		assert.deepEqual(
			writes,
			[],
			`the port stays where the follow left it: ${JSON.stringify(writes)}`,
		);
	} finally {
		await rail.close();
	}
});

test("reply previews separate the prompt from passive quotes and show only its closing answer", async () => {
	const rail = await mountRail({
		checkpoints: [
			checkpoint({ id: "u1", text: "First prompt", ts: 0 }),
			checkpoint({
				id: "u2",
				turn: 2,
				seq: 11,
				text: "<reply-to>First</reply-to> Compare <reply-to>Second</reply-to> these",
				ts: new Date(2026, 11, 8, 11, 18).getTime() / 1000,
			}),
			completion({ turn: 2, seq: 12, text: "The second is longer." }),
		],
		getResidentRecord: (id) =>
			id === "c1"
				? {
						kind: "assistant",
						text: "<reply-to>Echo</reply-to> The second is longer.",
					}
				: undefined,
	});
	try {
		await rail.focusTick("u2");
		const card = rail.dialog();
		assert.doesNotMatch(card.textContent, /<\/?reply-to>/);
		assert.equal(
			card.querySelector("[data-checkpoint-card-text]").textContent,
			"Compare these",
		);
		assert.deepEqual(
			[...card.querySelectorAll("[data-lo-quote-chip] [dir=auto]")].map(
				(chip) => chip.textContent,
			),
			["First", "Second"],
		);
		assert.equal(
			card.querySelector("button, [title]"),
			null,
			"passive chips expose no controls or unmasked quote attributes",
		);
		assert.ok(
			card.matches(".ph-sensitive.ph-mask"),
			"quotes, prompt and answer share one privacy boundary",
		);
		assert.equal(rail.tick("u2").getAttribute("aria-describedby"), card.id);
		assert.equal(
			card.querySelector("[data-checkpoint-card-answer]").textContent,
			"The second is longer.",
		);
		assert.ok(
			card
				.querySelector("[data-checkpoint-card-answer]")
				.classList.contains("line-clamp-3"),
		);
		assert.match(card.textContent, /Turn 2 of 2/);
		assert.match(
			card.querySelector("time").textContent,
			/Dec.*8.*2026.*11:18.*AM/,
		);
		await act(async () => setLocale("fr"));
		assert.match(card.textContent, /Tour 2 sur 2/);
		assert.equal(
			card.querySelector("time").textContent,
			new Intl.DateTimeFormat("fr", {
				dateStyle: "medium",
				timeStyle: "short",
			}).format(new Date(2026, 11, 8, 11, 18)),
		);
		await act(async () => setLocale("en"));
		await rail.focusTick("u1");
		assert.equal(
			rail
				.dialog()
				.querySelector(
					"[data-checkpoint-card-answer], time, [data-lo-quote-chip]",
				),
			null,
		);
		assert.match(rail.dialog().textContent, /Turn 1 of 2/);
	} finally {
		await rail.close();
		setLocale("en");
	}
});

test("a capped quote stays a chip while cold; a resident row recovers the prompt beyond it", async () => {
	const full = `<reply-to>${"First paragraph.\n".repeat(50)}</reply-to>\nWhat was missing?`;
	const clipped = full.replace(/\s+/g, " ").slice(0, 600);
	const checkpoints = [checkpoint({ text: clipped })];
	const rail = await mountRail({ checkpoints });
	try {
		await rail.focusTick("u1");
		const card = rail.dialog();
		assert.doesNotMatch(card.textContent, /reply-to/);
		assert.match(
			card.querySelector("[data-lo-quote-chip]").textContent,
			/First paragraph/,
		);
		assert.equal(
			card.querySelector("[data-checkpoint-card-text]"),
			null,
			"the quote is not the prompt",
		);
		await rail.render({
			checkpoints,
			getResidentRecord: () => ({ kind: "user", text: full }),
		});
		assert.equal(
			card.querySelector("[data-checkpoint-card-text]").textContent,
			"What was missing?",
		);
		assert.doesNotMatch(card.textContent, /reply-to/);
		assert.equal(rail.calls.jumps.length, 0);
	} finally {
		await rail.close();
	}
});

test("cold stacked replies never promote a cut delimiter to prompt or chip text", async () => {
	const rail = await mountRail({ checkpoints: [] });
	try {
		// Move the 600-code-point cut across every character of the second
		// block. Astral characters make a UTF-16 cap fail this test.
		const budget = 600 - "<reply-to></reply-to> ".length;
		const next = "Next chunk";
		const second = `<reply-to>${next}</reply-to>`;
		for (let cut = 1; cut <= second.length; cut++) {
			const first = "\u{20000}".repeat(budget - cut);
			const full = `<reply-to>${first}</reply-to>\n${second}\nUseful question.`;
			const text = Array.from(full.replace(/\s+/g, " ")).slice(0, 600).join("");
			await rail.render({ checkpoints: [checkpoint({ text })] });
			if (cut === 1) await rail.focusTick("u1");
			const card = rail.dialog();
			assert.equal(
				card.querySelector("[data-checkpoint-card-text]")?.textContent,
				undefined,
				`cut ${cut}`,
			);
			const chips = card.querySelectorAll("[data-lo-quote-chip] [dir=auto]");
			const recovered = next
				.slice(0, Math.max(0, cut - "<reply-to>".length))
				.trimEnd();
			assert.equal(chips.length, recovered ? 2 : 1, `cut ${cut}`);
			assert.equal(chips[1]?.textContent, recovered || undefined, `cut ${cut}`);
		}
	} finally {
		await rail.close();
	}
});

test("a cut first opener disappears only at the cold boundary outside code", async () => {
	const partial = "<reply-to";
	const prompt = "a".repeat(600 - partial.length - 1);
	const text = `${prompt} ${partial}`;
	const checkpoints = [checkpoint({ text })];
	const rail = await mountRail({ checkpoints });
	try {
		await rail.focusTick("u1");
		const card = rail.dialog();
		const body = () =>
			card.querySelector("[data-checkpoint-card-text]").textContent;
		assert.equal(body(), prompt);
		assert.equal(card.querySelector("[data-lo-quote-chip]"), null);
		await rail.render({
			checkpoints,
			getResidentRecord: () => ({ kind: "user", text }),
		});
		assert.equal(body(), text, "the same text in a complete row is literal");
		for (const start of ["```xml ", "Example: `"]) {
			const code = `${start.padEnd(600 - partial.length, "x")}${partial}`;
			await rail.render({ checkpoints: [checkpoint({ text: code })] });
			assert.equal(body(), code, start);
		}
		const beforeBlankQuote = "a".repeat(600 - " <reply-to> ".length);
		await rail.render({
			checkpoints: [checkpoint({ text: `${beforeBlankQuote} <reply-to> ` })],
		});
		assert.equal(body(), beforeBlankQuote);
		assert.equal(card.querySelector("[data-lo-quote-chip]"), null);
	} finally {
		await rail.close();
	}
});

test("quote-only, clipped inline, literal and code examples keep their distinct meanings", async () => {
	const code =
		"`<reply-to>code</reply-to>`\n```xml\n<reply-to>sample</reply-to>\n```";
	const checkpoints = [
		checkpoint({
			text: "<reply-to>One</reply-to> <reply-to>Two</reply-to> <reply-to>Three</reply-to>",
		}),
		checkpoint({
			id: "u2",
			turn: 2,
			text: "Review <reply-to>".padEnd(600, "x"),
		}),
		checkpoint({ id: "u3", turn: 3, text: code }),
		checkpoint({
			id: "u4",
			turn: 4,
			text: "An unmatched <reply-to> is literal",
		}),
	];
	const rail = await mountRail({ checkpoints });
	try {
		await rail.focusTick("u1");
		const card = rail.dialog();
		assert.equal(card.querySelectorAll("[data-lo-quote-chip]").length, 2);
		assert.match(card.textContent, /\+1/);
		assert.equal(card.querySelector("[data-checkpoint-card-text]"), null);
		await rail.focusTick("u2");
		assert.equal(
			card.querySelector("[data-checkpoint-card-text]").textContent,
			"Review",
		);
		assert.ok(card.querySelector("[data-lo-quote-chip]"));
		assert.doesNotMatch(card.textContent, /reply-to/);
		for (const literal of checkpoints.slice(2)) {
			await rail.focusTick(literal.id);
			assert.equal(card.querySelector("[data-lo-quote-chip]"), null);
			assert.equal(
				card.querySelector("[data-checkpoint-card-text]").textContent,
				literal.text.replaceAll("\n", " "),
			);
		}
	} finally {
		await rail.close();
	}
});

test("unverified completion fallbacks and in-flight narration never masquerade as answers", async () => {
	const text = "Private injected fallback";
	const settled = { kind: "assistant", text };
	const cases = [
		[undefined],
		[{ kind: "custom", text }],
		[{ kind: "tool", text }],
		[{ ...settled, streaming: true }],
		[{ ...settled, callsTools: true }],
		[{ ...settled, clipped: { entryId: "c1" } }],
		[{ ...settled, truncated: "prefix", text: "middle of the answer" }],
		[{ ...settled, truncated: "interrupted", text: "<reply-to>Partial echo" }],
		[settled, { turn: 2 }],
		[settled, { outcome: "open" }],
		[settled, { outcome: "interrupted" }],
		[settled, { outcome: "error" }],
	];
	const rail = await mountRail({ checkpoints: [] });
	try {
		for (const [record, overrides] of cases) {
			await rail.render({
				checkpoints: [
					checkpoint(),
					completion({ seq: 11, text, ...overrides }),
				],
				getResidentRecord: (id) => (id === "c1" ? record : undefined),
			});
			await rail.focusTick("u1");
			assert.equal(
				rail.dialog().querySelector("[data-checkpoint-card-answer]")
					?.textContent,
				undefined,
			);
			assert.ok(!rail.dialog().textContent.includes(text));
		}
	} finally {
		await rail.close();
	}
});

test("focus opens the user message preview; Escape closes it; click triggers jump", async () => {
	const rail = await mountRail({
		checkpoints: [
			checkpoint({ id: "u1", turn: 1, seq: 0, text: "what changed?" }),
			checkpoint({
				id: "u2",
				turn: 2,
				seq: 50,
				text: "please summarise the diff",
			}),
		],
	});
	try {
		await rail.focusTick("u1");
		const card = rail.dialog();
		assert.ok(card, "focus opens the same preview tooltip hover opens");
		assert.ok(card.textContent.includes("what changed?"));
		const clamped = card.querySelector("[data-checkpoint-card-text]");
		assert.ok(clamped, "the user text is the clamped preview surface");
		assert.ok(
			clamped.className.includes("line-clamp-2"),
			"clamped to its budget rather than scrollable",
		);
		assert.ok(
			clamped.closest(".ph-sensitive.ph-mask"),
			"user text preview is masked with USER_CONTENT_CLASS",
		);

		act(() => {
			rail.window.document.dispatchEvent(
				new rail.window.KeyboardEvent("keydown", {
					key: "Escape",
					bubbles: true,
					cancelable: true,
				}),
			);
		});
		await rail.flush();
		assert.equal(rail.dialog(), null, "Escape dismisses the card");

		/* The press itself is the jump; the card has said its piece by then. */
		act(() => {
			rail.tick("u2").dispatchEvent(
				new rail.window.MouseEvent("click", {
					bubbles: true,
					cancelable: true,
				}),
			);
		});
		await rail.flush();
		assert.deepEqual(rail.calls.jumps, ["u2"]);
		assert.equal(rail.dialog(), null);
	} finally {
		await rail.close();
	}
});

test("hover opens by intent after the delay and closes on the same discipline", async () => {
	const rail = await mountRail({
		checkpoints: [checkpoint({ id: "u1", seq: 10, text: "a hovered message" })],
	});
	try {
		const tick = rail.tick("u1");
		pointer(rail, tick, "pointermove");
		assert.equal(
			rail.dialog(),
			null,
			"nothing opens on the enter edge alone — the intent window has to elapse",
		);

		await act(async () => sleep(CHECKPOINT_CARD_OPEN_DELAY_MS + 80));
		await rail.flush();
		const card = rail.dialog();
		assert.ok(card, "the card opens once the intent window elapses");
		assert.ok(card.textContent.includes("a hovered message"));

		/*
		 * The card is a TOOLTIP with `pointer-events-none` (dsh): the pointer
		 * cannot enter it, so leaving the MARK is leaving the preview and the
		 * close delay is the whole discipline - there is no keep-open arm for a
		 * pointer that cannot be inside it.
		 */
		pointer(rail, tick, "pointerout");
		await act(async () => sleep(CHECKPOINT_CARD_CLOSE_DELAY_MS + 80));
		await rail.flush();
		assert.equal(
			rail.dialog(),
			null,
			"leaving the mark closes the card on the close delay",
		);
	} finally {
		await rail.close();
	}
});

/** One keydown, the way the rail's own handler receives it. */
const tickKey = (rail, element, key) => {
	act(() => {
		element.dispatchEvent(
			new rail.window.KeyboardEvent("keydown", {
				key,
				bubbles: true,
				cancelable: true,
			}),
		);
	});
};

test("the rail is ONE tab stop with roving memory (UX round 1, U1)", async () => {
	const rail = await mountRail({
		checkpoints: [
			checkpoint({ id: "u1", seq: 0, text: "first" }),
			checkpoint({ id: "c1", seq: 40, text: "second" }),
			checkpoint({ id: "u2", seq: 60, text: "third" }),
			checkpoint({ id: "c2", seq: 90, text: "fourth" }),
		],
	});
	try {
		const tabbable = () =>
			rail.ticks().filter((element) => element.tabIndex === 0);
		assert.equal(tabbable().length, 1, "exactly one tick in the tab order");
		assert.equal(
			tabbable()[0].getAttribute("data-checkpoint-id"),
			"u1",
			"and it is the FIRST tick until a reader moves",
		);
		/* Remembering the last-focused tick is what makes returning cheap. */
		await rail.focusTick("u2");
		assert.deepEqual(
			tabbable().map((element) => element.getAttribute("data-checkpoint-id")),
			["u2"],
			"focus moves the group's tab stop with it",
		);
	} finally {
		await rail.close();
	}
});

test("the arrows walk the ticks, Home and End take the ends (U1)", async () => {
	const rail = await mountRail({
		checkpoints: [
			checkpoint({ id: "u1", seq: 0, text: "first" }),
			checkpoint({ id: "c1", seq: 40, text: "second" }),
			checkpoint({ id: "u2", seq: 60, text: "third" }),
			checkpoint({ id: "c2", seq: 90, text: "fourth" }),
		],
	});
	try {
		const active = () =>
			rail.document.activeElement?.getAttribute("data-checkpoint-id") ?? null;
		await rail.focusTick("u1");
		tickKey(rail, rail.tick("u1"), "ArrowDown");
		await rail.flush();
		assert.equal(active(), "c1", "ArrowDown walks to the next tick");
		tickKey(rail, rail.tick("c1"), "ArrowDown");
		await rail.flush();
		assert.equal(active(), "u2", "and onward in DOM order");
		tickKey(rail, rail.tick("u2"), "ArrowUp");
		await rail.flush();
		assert.equal(active(), "c1", "ArrowUp returns");
		tickKey(rail, rail.tick("c1"), "End");
		await rail.flush();
		assert.equal(active(), "c2", "End takes the newest tick");
		tickKey(rail, rail.tick("c2"), "ArrowDown");
		await rail.flush();
		assert.equal(active(), "c2", "the walk clamps at the end");
		tickKey(rail, rail.tick("c2"), "Home");
		await rail.flush();
		assert.equal(active(), "u1", "Home takes the oldest tick");
		assert.equal(
			rail.ticks().filter((element) => element.tabIndex === 0).length,
			1,
			"the walk kept the group at one tab stop",
		);
	} finally {
		await rail.close();
	}
});

test("the rail names itself, as a vertical toolbar (UX round 1, U3)", async () => {
	const rail = await mountRail({
		checkpoints: [checkpoint({ id: "u1", seq: 0, text: "only" })],
	});
	try {
		const root = rail.rail();
		assert.equal(root.getAttribute("role"), "toolbar");
		assert.equal(root.getAttribute("aria-orientation"), "vertical");
		assert.equal(root.getAttribute("aria-label"), checkpointRailLabel());
		assert.equal(checkpointRailLabel(), "Turn checkpoints");
	} finally {
		await rail.close();
	}
});

/*
 * THE VIRTUALISED TRACK (conversation-first-paint P1). The window, the seed and
 * the reveal are arithmetic over the fixed pitch, so these arms pin the math at
 * the sizes the brief names (0, 1, 267, 16,000) and then drive the rendered rail
 * through the cases a window can break: a walk to an unmounted mark, a focused
 * or previewed mark scrolling out of the window, and the seed never measuring.
 */

/** A frame whose geometry is a real port: scrollTop clamped to the track. */
function fakePort(frame, contentHeight, clientHeight = RAIL_PORT_MAX_PX) {
	let position = 0;
	const writes = [];
	Object.defineProperty(frame, "scrollTop", {
		configurable: true,
		get: () => position,
		set: (value) => {
			writes.push(value);
			position = Math.max(0, Math.min(value, contentHeight - clientHeight));
		},
	});
	Object.defineProperty(frame, "clientHeight", {
		configurable: true,
		value: clientHeight,
	});
	Object.defineProperty(frame, "scrollHeight", {
		configurable: true,
		get: () => {
			throw new Error("scrollHeight read: a forced layout of the track");
		},
	});
	return writes;
}

const many = (count) =>
	Array.from({ length: count }, (_, index) =>
		checkpoint({ id: `m${index}`, turn: index + 1, seq: index }),
	);

test("the window math covers the port plus one port each side, at every size", () => {
	/* Geometry pairs the virtualiser positions with the rendered hit rows. */
	assert.equal(RAIL_PITCH_PX, 11);
	assert.equal(RAIL_TRACK_PAD_PX, 24);
	assert.equal(RAIL_BUILDING_MARK_PX, 6);
	assert.equal(RAIL_PORT_MAX_PX, 420);
	assert.deepEqual(checkpointRailWindow(0, 0, false), { start: 0, end: 0 });
	assert.deepEqual(checkpointRailWindow(0, 1, false), { start: 0, end: 1 });
	assert.deepEqual(checkpointRailWindow(500, 1, false), { start: 0, end: 1 });
	for (const count of [1, 267, 16_000]) {
		for (const building of [false, true]) {
			const height = checkpointRailContentHeight(count, building);
			assert.equal(
				height,
				(building ? RAIL_BUILDING_MARK_PX : 0) + 48 + count * RAIL_PITCH_PX,
				"the content height is the full list's",
			);
			const maxTop = Math.max(0, height - RAIL_PORT_MAX_PX);
			for (const top of [0, 1, 255, 256, 4321, maxTop / 2, maxTop]) {
				if (top > maxTop) continue;
				const { start, end } = checkpointRailWindow(top, count, building);
				assert.ok(start >= 0 && end <= count && start <= end);
				/* Every mark intersecting [top - port, top + 2 port] is mounted. */
				for (let index = 0; index < count; index += 1) {
					const markTop = checkpointRailMarkTop(index, building);
					const intersects =
						markTop + RAIL_PITCH_PX > top - RAIL_PORT_MAX_PX &&
						markTop < top + 2 * RAIL_PORT_MAX_PX;
					if (intersects) {
						assert.ok(
							index >= start && index < end,
							`N=${count} top=${top}: mark ${index} intersects the port band but is not mounted [${start}, ${end})`,
						);
					}
				}
				/* And the window is bounded: never more than a few ports of marks. */
				assert.ok(
					end - start <= (4 * RAIL_PORT_MAX_PX) / RAIL_PITCH_PX + 32 + 2,
					`N=${count}: the window is bounded (${end - start})`,
				);
			}
		}
	}
	/* Quantised: two scroll positions inside one 32-mark block yield the same window. */
	assert.deepEqual(
		checkpointRailWindow(32 * RAIL_PITCH_PX + 1, 16_000, false),
		checkpointRailWindow(64 * RAIL_PITCH_PX - 1, 16_000, false),
	);
});

test("the reveal rule is the follow's: pad 24 inside the port, null when already inside", () => {
	/* Mark 0 is already 24px clear of the top. */
	assert.equal(checkpointRailRevealScrollTop(0, false, 0, 420), null);
	/* Mark 100 at 1124..1135: below the port, lands 24px above its bottom. */
	assert.equal(
		checkpointRailRevealScrollTop(100, false, 0, 420),
		1135 - 420 + 24,
	);
	/* Above the port: lands 24px below its top. */
	assert.equal(checkpointRailRevealScrollTop(10, false, 1000, 420), 134 - 24);
	assert.equal(checkpointRailRevealScrollTop(5, false, 300, 420), 79 - 24);
});

test("a 16,000-mark rail mounts a window, seeds the tail without measuring", async () => {
	const rail = await mountRail({ checkpoints: [] });
	try {
		/* Nothing renders until the manifest answers: there is no frame to fake yet. */
		assert.equal(rail.rail(), null);
		const checkpoints = many(16_000);
		/*
		 * The first commit with marks windows at the TAIL estimate before the seed
		 * runs, so the frame can be faked only after it; the seed's write is read
		 * through jsdom's own scrollTop here, which is the same number.
		 */
		await rail.render({ checkpoints });
		const frame = rail.document.querySelector("[data-rail-frame]");
		assert.equal(frame.getAttribute("data-checkpoint-count"), "16000");
		const ids = rail
			.ticks()
			.map((tick) => tick.getAttribute("data-checkpoint-id"));
		assert.ok(ids.length < 200, `windowed: ${ids.length} marks mounted`);
		assert.ok(
			ids.includes("m15999"),
			"the tail mark is mounted at first paint",
		);
		assert.ok(
			ids.includes("m0"),
			"and the roving head mark stays mounted (the tab stop)",
		);
		assert.equal(
			rail.ticks().filter((tick) => tick.tabIndex === 0).length,
			1,
			"one tab stop, and it is mounted",
		);
		const height = checkpointRailContentHeight(16_000, false);
		assert.equal(
			rail.document.querySelector("[data-rail-track]").style.height,
			`${height}px`,
		);
	} finally {
		await rail.close();
	}
});

test("roving to an unmounted mark scrolls it into the port and focuses it", async () => {
	const rail = await mountRail({ checkpoints: [] });
	try {
		await rail.render({ checkpoints: many(16_000) });
		const frame = rail.document.querySelector("[data-rail-frame]");
		const writes = fakePort(frame, checkpointRailContentHeight(16_000, false));
		/* Start from the port at the head, as a reader who pressed Home would. */
		const active = () =>
			rail.document.activeElement?.getAttribute("data-checkpoint-id") ?? null;
		await rail.focusTick("m0");
		assert.equal(active(), "m0");
		/* End: m15999 is not mounted once the port is at the head... */
		act(() => {
			frame.scrollTop = 0;
			frame.dispatchEvent(new rail.window.Event("scroll"));
		});
		await rail.flush();
		assert.equal(
			rail.tick("m15999"),
			null,
			"the far end is not mounted at the head",
		);
		writes.length = 0;
		tickKey(rail, rail.tick("m0"), "End");
		await rail.flush();
		/* ...so the walk scrolls the port to it and focuses the mounted element. */
		assert.equal(active(), "m15999", "End lands focus on the newest mark");
		assert.deepEqual(
			writes,
			[checkpointRailMarkTop(15_999, false) + RAIL_PITCH_PX / 2 - 210],
			"the port scrolled to centre it, by arithmetic (the browser clamps to the tail)",
		);
		assert.equal(rail.tick("m15999").tabIndex, 0, "and it holds the tab stop");
		/* Home from the tail: back across 16,000 marks in one press. */
		tickKey(rail, rail.tick("m15999"), "Home");
		await rail.flush();
		assert.equal(active(), "m0", "Home lands focus on the oldest mark");
		assert.equal(frame.scrollTop, 0, "and the port is back at the head");
		/* ArrowDown walks into the window's next mark with no gap. */
		tickKey(rail, rail.tick("m0"), "ArrowDown");
		await rail.flush();
		assert.equal(active(), "m1");
	} finally {
		await rail.close();
	}
});

test("a focused mark and its open card stay mounted when the port scrolls away", async () => {
	const rail = await mountRail({ checkpoints: [] });
	try {
		await rail.render({ checkpoints: many(16_000) });
		const frame = rail.document.querySelector("[data-rail-frame]");
		fakePort(frame, checkpointRailContentHeight(16_000, false));
		await rail.focusTick("m15990");
		assert.ok(rail.dialog(), "focus opened the card");
		const focused = rail.tick("m15990");
		/* The reader scrolls the rail's own port to the head with the wheel. */
		act(() => {
			frame.scrollTop = 0;
			frame.dispatchEvent(new rail.window.Event("scroll"));
		});
		await rail.flush();
		assert.equal(
			rail.tick("m15990"),
			focused,
			"the focused mark was NOT remounted",
		);
		assert.equal(
			rail.document.activeElement,
			focused,
			"focus did not fall to <body>",
		);
		assert.ok(rail.dialog(), "and its card's anchor is still in the DOM");
		assert.ok(rail.tick("m0"), "while the head's window is now mounted");
		assert.equal(rail.tick("m8000"), null, "and the middle is not");
		/*
		 * Close the card the reader's way before teardown: the blur's close timer
		 * must fire inside this case's DOM, not after its globals are restored.
		 */
		act(() => focused.blur());
		await act(async () => sleep(CHECKPOINT_CARD_CLOSE_DELAY_MS + 40));
		await rail.flush();
	} finally {
		await rail.close();
	}
});
