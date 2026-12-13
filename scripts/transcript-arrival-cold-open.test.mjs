/**
 * Arrival is a live-tail event, never a history landing (PR #1872 agent review
 * round 2, R2-1).
 *
 * Every pane starts with no session id, and the transcript keeps the null
 * pane's key when it learns its first stated id (Q1, `foldIdentityFor`) so a
 * new chat's echo keeps its node. The arrival ledger is keyed the same way, so
 * without a re-seed at that learn, a cold open of a conversation that is
 * mid-turn - whose first snapshot lands the id and the whole history in one
 * commit - classed every history row as arriving and every user row rose.
 *
 * WHAT IS REAL: the whole `CanonicalTranscript` over reducer-built records; the
 * harness is `agent-turn-head-dom.test.mjs`'s.
 */
import assert from "node:assert/strict";
import { unlink, writeFile } from "node:fs/promises";
import { after, test } from "node:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { createElement as h } from "react";

const bootstrapDOM = new JSDOM("<!doctype html>", {
	url: "http://localhost/",
	pretendToBeVisual: true,
});
const { window } = bootstrapDOM;
const originals = new Map();
const rafQueue = [];
const shims = {
	window,
	document: window.document,
	HTMLElement: window.HTMLElement,
	Node: window.Node,
	Element: window.Element,
	// The child scope enables checkpoint lookup. All fixture IDs are selector-safe.
	CSS: globalThis.CSS ?? { escape: String },
	SVGElement: window.SVGElement,
	MouseEvent: window.MouseEvent,
	KeyboardEvent: window.KeyboardEvent,
	FocusEvent: window.FocusEvent,
	Event: window.Event,
	CustomEvent: window.CustomEvent,
	localStorage: window.localStorage,
	navigator: window.navigator,
	getComputedStyle: window.getComputedStyle.bind(window),
	requestAnimationFrame: (callback) => {
		rafQueue.push(callback);
		return rafQueue.length;
	},
	cancelAnimationFrame: () => {},
	IS_REACT_ACT_ENVIRONMENT: true,
	ResizeObserver: class {
		observe() {}
		unobserve() {}
		disconnect() {}
	},
	MutationObserver: window.MutationObserver,
	NodeFilter: window.NodeFilter,
	HTMLInputElement: window.HTMLInputElement,
	IntersectionObserver: class {
		observe() {}
		unobserve() {}
		disconnect() {}
		takeRecords() {
			return [];
		}
	},
	matchMedia: (query) => ({
		matches: false,
		media: query,
		onchange: null,
		addEventListener() {},
		removeEventListener() {},
		addListener() {},
		removeListener() {},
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
window.matchMedia ??= shims.matchMedia;
window.requestAnimationFrame = shims.requestAnimationFrame;
window.cancelAnimationFrame = shims.cancelAnimationFrame;
window.Element.prototype.scrollIntoView = function scrollIntoView() {};
const { createRoot } = await import("react-dom/client");
const { act } = await import("react");
after(() => {
	bootstrapDOM.window.close();
	for (const [key, descriptor] of originals) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else delete globalThis[key];
	}
});

const bundle = await build({
	stdin: {
		contents: [
			'export { applyEvent, applyHistoryPage, EMPTY_TRANSCRIPT } from "./src/renderer/src/features/chat/canonical/transcript-reducer";',
			'export { paintPendingSend, useCanonicalSessionStream } from "./src/renderer/src/shared/hooks/use-canonical-session";',
			'export { CanonicalTranscript } from "./src/renderer/src/features/chat/canonical/canonical-transcript";',
			'export { SideConversationPane } from "./src/renderer/src/features/chat/components/canvas/side-conversation-pane";',
			'export { sendSideMessage } from "./src/renderer/src/features/chat/side-conversations";',
			'export { desktopKeys } from "./src/renderer/src/shared/api/local-operator/desktop-hooks";',
			'export { MemoryRouter } from "react-router-dom";',
		].join("\n"),
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	mainFields: ["module", "main"],
	conditions: ["import"],
	jsx: "automatic",
	define: { "import.meta.env": "{}" },
	alias: {
		"@renderer": "./src/renderer/src",
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
		"@assets": "./src/renderer/src/assets",
	},
	loader: {
		".css": "empty",
		".svg": "text",
		".png": "dataurl",
		".webp": "dataurl",
	},
	external: [
		"react",
		"react-dom",
		"react-dom/client",
		"react/jsx-runtime",
		"@tanstack/react-query",
	],
});
const bundlePath = new URL(
	`./_transcript-arrival-cold-open-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(bundlePath, bundle.outputFiles[0].text);
const {
	applyEvent,
	applyHistoryPage,
	EMPTY_TRANSCRIPT,
	CanonicalTranscript,
	SideConversationPane,
	sendSideMessage,
	desktopKeys,
	MemoryRouter,
	paintPendingSend,
	useCanonicalSessionStream,
} = await import(bundlePath.href);
await unlink(bundlePath);

/* ------------------------------- fixtures ------------------------------- */

const TS = 1_792_000_000;
let sequence = 0;
const entry = (payload) => {
	sequence += 1;
	return {
		id: `entry-${sequence}`,
		ts: TS + sequence,
		type: "message",
		payload,
	};
};
const user = (text) =>
	entry({ kind: "message", role: "user", content: [{ text }] });
const answer = (text) =>
	entry({
		kind: "message",
		role: "assistant",
		content: [{ text }],
		stop_reason: "stop",
	});
const recordsOf = (entries) =>
	applyHistoryPage(EMPTY_TRANSCRIPT, {
		entries,
		has_more: false,
		cursor_missing: false,
	}).records;
const transcriptOf = (list) => ({
	records: list,
	index: new Map(list.map((record, position) => [record.id, position])),
	generation: 1,
	oldestId: null,
	hasMore: false,
	argsByCall: new Map(),
	viewEpoch: 0,
});
const FRONTEND = { session_id: "abc123def456", cwd: "/tmp", epoch: 1 };
// `waiting: true` is `canonical.turnAlive`: the turn is live, so the pane is.
const props = (frontend, list) => ({
	frontend,
	attachmentScope: undefined,
	transcript: transcriptOf(list),
	openFrame: undefined,
	gate: null,
	waiting: true,
	loadingOlder: false,
	onLoadOlder: async () => true,
	containerRef: { current: null },
	isSmallView: false,
	status: "live",
	failure: null,
	awaitingHydration: false,
	onReconnect: () => {},
	agentMark: null,
	agentName: "coder",
});

const flush = async () => {
	for (let depth = 0; depth < 4 && rafQueue.length; depth++) {
		const queued = rafQueue.splice(0);
		await act(async () => {
			for (const callback of queued) callback(0);
		});
	}
};

const mount = async (t, Pane = CanonicalTranscript) => {
	const container = document.createElement("div");
	document.body.appendChild(container);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, gcTime: 0 } },
	});
	const root = createRoot(container);
	t.after(async () => {
		await act(async () => root.unmount());
		container.remove();
	});
	return {
		container,
		client,
		render: async (next) => {
			await act(async () =>
				root.render(h(QueryClientProvider, { client }, h(Pane, next))),
			);
			await flush();
		},
	};
};

const ARRIVAL = ".lo-transcript-arrival-rise, .lo-transcript-arrival";
/** The row element carrying `text`, found by its arrival-classable wrapper. */
const rowWith = (container, text) =>
	[...container.querySelectorAll("[data-record-id], .group")].find((node) =>
		node.textContent.includes(text),
	) ?? null;
const arrivingTexts = (container) =>
	[...container.querySelectorAll(ARRIVAL)].map((node) => node.textContent);

/* --------------------------------- tests -------------------------------- */

test("a cold side pane keeps one pending bubble and the parent's sole watch lease", async (t) => {
	const sessionId = "abc123def789";
	const tab = {
		kind: "side",
		id: `side:${sessionId}`,
		sessionId,
		parentId: FRONTEND.session_id,
		cutEntryId: "hidden",
		firstChildSeq: 3,
	};
	function Side({ open }) {
		return h(
			MemoryRouter,
			null,
			open && h(SideConversationPane, { rootId: tab.parentId, tab }),
		);
	}
	const { container, client, render } = await mount(t, Side);
	const capabilities = {
		desktop_available: true,
		features: { side_conversations: 1, journal_order: 1 },
	};
	client.setQueryData(desktopKeys.capabilities, capabilities);
	const post = Promise.withResolvers();
	const leases = [];
	const inherited = { ...answer("Inherited answer"), journal_seq: 1 };
	const snapshot = (sequence, childRows = []) => ({
		frontend: {
			epoch: "owner",
			sequence,
			snapshot: {
				...FRONTEND,
				session_id: sessionId,
				epoch: "owner",
				sequence,
				live_events: [],
				streaming: false,
			},
		},
		history: {
			entries: [inherited, ...childRows],
			journal_generation: "side",
			journal_order_state: "ready",
			has_more: false,
			cursor_missing: false,
		},
	});
	const ok = (result) => ({ status: 200, body: { result } });
	let id;
	let receive;
	window.api = {
		desktop: {
			request: async (request) => {
				if (request.op === "capabilities") return ok(capabilities);
				if (request.op === "sessions.message") {
					id = request.requestId;
					return post.promise;
				}
				if (request.op === "config.get") return ok({ values: {} });
				if (request.op === "sessions.checkpoints")
					return ok({ index: { state: "ready" }, checkpoints: [] });
				if (request.op === "sessions.get")
					return ok({ type: "snapshot", payload: snapshot(2) });
				if (request.op === "sessions.history") return ok(snapshot(2).history);
				return ok({});
			},
			watchHeartbeat: (beat) => leases.push(beat),
			releaseWatchHeartbeat: (beat) => leases.push(beat),
			stream: {
				subscribe: (_args, onEvent) => {
					receive = onEvent;
					return { dispose() {} };
				},
			},
		},
	};
	t.after(() => {
		post.resolve(ok({}));
		Reflect.deleteProperty(window, "api");
	});
	const text = "Cold side question";
	const sent = sendSideMessage(sessionId, text);
	await render({ open: true });
	const frame = (seq, type, payload) =>
		receive({
			kind: "data",
			data: JSON.stringify({
				session_id: sessionId,
				epoch: "bridge",
				seq,
				type,
				payload,
			}),
		});
	const assertPending = () => {
		assert.equal(container.querySelector("textarea").value, "");
		assert.equal(
			container.querySelectorAll(`[data-record-id="${id}"]`).length,
			1,
		);
		assert.ok(container.textContent.includes(text));
		assert.ok(container.querySelector("[data-lo-working-line]"));
		assert.ok(!container.textContent.includes("Inherited answer"));
	};
	assertPending();
	await act(async () => {
		frame(1, "open", { subscription_id: "a".repeat(32), gap: false });
		frame(2, "snapshot", snapshot(2));
		post.resolve(ok({}));
		await sent;
	});
	await flush();
	assertPending();
	await act(async () =>
		frame(3, "event", {
			type: "message_start",
			message: { id, role: "user", content: [{ text }] },
		}),
	);
	await flush();
	assert.equal(
		container.querySelectorAll(`[data-record-id="${id}"]`).length,
		1,
	);
	await act(async () => {
		frame(4, "open", { subscription_id: "b".repeat(32), gap: true });
		frame(
			5,
			"snapshot",
			snapshot(5, [
				{ ...user(text), id, journal_seq: 3 },
				{ ...answer("Side-only result"), journal_seq: 4 },
			]),
		);
	});
	await flush();
	assert.ok(
		container.textContent.includes("Side-only result"),
		container.textContent,
	);
	assert.ok(!container.textContent.includes("Inherited answer"));
	assert.equal(
		container.querySelectorAll(`[data-record-id="${id}"]`).length,
		1,
	);
	await render({ open: false });
	assert.deepEqual(leases, []);
});

test("an existing conversation paints a sent row before and through the owner's acknowledgment", async (t) => {
	let view;
	function Session() {
		view = useCanonicalSessionStream(
			FRONTEND.session_id,
			true,
			true,
			FRONTEND.session_id,
			{ journalOrder: true },
		);
		return h(CanonicalTranscript, {
			...props(view.frontend ?? view.heldFrontend, []),
			transcript: view.transcript,
			status: view.status,
			waiting:
				view.frontend?.streaming ?? view.heldFrontend?.streaming ?? false,
		});
	}
	const { container, render } = await mount(t, Session);
	// jsdom has no layout; model the real reverse-flex tail with a viewport and
	// slot heights. Spacers participate so the production DOM window stays on.
	const height = 400;
	const rect = (y, h) => new window.DOMRect(0, y, 800, h);
	const nodeHeight = (node) =>
		node.hasAttribute("data-lo-transcript-spacer")
			? Number.parseFloat(node.style.height)
			: 72;
	const prototype = window.HTMLElement.prototype;
	const realRect = prototype.getBoundingClientRect;
	const realHeight = Object.getOwnPropertyDescriptor(
		window.Element.prototype,
		"clientHeight",
	).get;
	const geometry = t.mock.method(
		prototype,
		"getBoundingClientRect",
		function () {
			if (this.hasAttribute("data-lo-canonical-transcript"))
				return rect(0, height);
			if (this.hasAttribute("data-lo-transcript-entries")) {
				const h = Array.from(this.children).reduce(
					(sum, child) => sum + nodeHeight(child),
					0,
				);
				return rect(height - h - 36, h);
			}
			if (this.hasAttribute("data-lo-entry-key")) {
				let y = this.parentElement.getBoundingClientRect().top;
				for (
					let node = this.previousElementSibling;
					node;
					node = node.previousElementSibling
				)
					y += nodeHeight(node);
				return rect(y, nodeHeight(this));
			}
			return realRect.call(this);
		},
	);
	Object.defineProperty(prototype, "clientHeight", {
		configurable: true,
		get() {
			return this.hasAttribute("data-lo-canonical-transcript")
				? height
				: realHeight.call(this);
		},
	});
	t.after(() => {
		geometry.mock.restore();
		Reflect.deleteProperty(prototype, "clientHeight");
	});
	const id = "00000000-0000-4000-8000-000000000001";
	const text = "Synthetic just-sent message.";
	const generation = "synthetic-generation";
	const entries = Array.from({ length: 50 }, (_, i) => [
		user(`Synthetic message ${i}`),
		answer(`Synthetic final answer ${i}`),
	]).flat();
	const durableText = `${text} Confirmed fixture body.`;
	const durable = { ...user(durableText), id, journal_seq: entries.length + 1 };
	const frame = (seq, type, payload) => ({
		session_id: FRONTEND.session_id,
		epoch: "bridge",
		seq,
		type,
		payload,
	});
	const snapshot = (seq, entries, streaming, state = "ready") =>
		frame(seq, "snapshot", {
			frontend: {
				epoch: "owner",
				sequence: seq,
				snapshot: {
					...FRONTEND,
					epoch: "owner",
					sequence: seq,
					live_events: [],
					streaming,
				},
			},
			history: {
				entries,
				has_more: false,
				cursor_missing: false,
				journal_generation: generation,
				journal_order_state: state,
			},
		});
	const ok = (result) => ({ status: 200, body: { result } });
	const repair = Promise.withResolvers();
	let sought = 0;
	let receive;
	window.api = {
		desktop: {
			request: async (request) => {
				if (request.op === "config.get") return ok({ values: {} });
				if (request.op === "sessions.checkpoints")
					return ok({ index: { state: "ready" }, checkpoints: [] });
				if (request.op === "sessions.history")
					return ok(snapshot(2, [], false, "building").payload.history);
				if (request.op !== "sessions.get") return ok({});
				if (!request.orderIds?.includes(id))
					return ok(snapshot(2, [], false, "building"));
				sought += 1;
				return ok(await repair.promise);
			},
			stream: {
				subscribe: (_args, onEvent) => {
					receive = onEvent;
					return { dispose() {} };
				},
			},
		},
	};
	t.after(() => {
		repair.resolve(snapshot(2, [], false, "building"));
		Reflect.deleteProperty(window, "api");
	});
	const deliver = async (...frames) => {
		await act(async () => {
			for (const f of frames)
				receive({ kind: "data", data: JSON.stringify(f) });
		});
		await flush();
	};
	const sentRows = () => container.querySelectorAll(`[data-record-id="${id}"]`);
	const thinking = () => container.querySelector("[data-lo-working-line]");
	await render({});
	await deliver(
		frame(1, "open", { subscription_id: "initial", gap: false }),
		snapshot(2, entries, false, "building"),
	);
	assert.equal(
		container.querySelector("[data-lo-dom-window]").dataset.loDomWindow,
		"on",
	);
	assert.equal(sentRows().length, 0);
	assert.equal(thinking(), null);

	await act(async () =>
		paintPendingSend(FRONTEND.session_id, { id, text, images: [] }),
	);
	await flush();
	assert.equal(sentRows().length, 1, "the echo paints before owner status");
	const row = sentRows()[0];
	assert.ok(row.textContent.includes(text));
	assert.equal(view.transcript.records.at(-1).id, id);
	assert.equal(
		sought,
		1,
		"the actual renderer GET requests the echo's ordinal",
	);

	await deliver(
		frame(3, "event", {
			type: "message_start",
			message: { id, role: "user", content: [{ text }] },
		}),
		frame(4, "frontend.update", {
			epoch: "owner",
			sequence: 4,
			changes: { streaming: true },
			job_trajectory_appends: {},
			job_trajectory_replacements: [],
		}),
	);
	assert.ok(thinking()?.textContent.includes("Thinking"));
	assert.equal(sentRows().length, 1);
	assert.equal(
		sentRows()[0],
		row,
		"owner start uses the same node as the echo",
	);

	await act(async () => repair.resolve(snapshot(4, [durable], true)));
	await flush();
	assert.equal(
		view.transcript.records[view.transcript.index.get(id)].journalSeq,
		durable.journal_seq,
	);
	assert.ok(thinking()?.textContent.includes("Thinking"));
	assert.equal(
		sentRows().length,
		1,
		"an order-only acknowledgment must not displace the sent row from the window",
	);
	assert.equal(view.transcript.records.at(-1).id, id);
	assert.ok(
		!row.textContent.includes(durableText),
		"the repair was facts only",
	);

	await deliver(
		frame(5, "open", { subscription_id: "reconnect", gap: true }),
		snapshot(6, [durable], true),
	);
	assert.equal(sentRows().length, 1);
	assert.equal(
		sentRows()[0],
		row,
		"the reconnect's durable body keeps the already visible row",
	);
	assert.ok(row.textContent.includes(durableText));

	await deliver(
		frame(7, "event", {
			type: "journal_order_ready",
			journal_generation: generation,
			rows: entries.map(({ id }, index) => ({ id, journal_seq: index + 1 })),
		}),
	);
	assert.deepEqual(
		view.transcript.records.map(({ id }) => id),
		[...entries, durable].map(({ id }) => id),
	);
	assert.equal(sentRows().length, 1);

	await t.test(
		"a local note cannot hold a later send ahead of queued catch-up",
		async () => {
			const sent = {
				...user("Sent after the local note."),
				id: "00000000-0000-4000-8000-000000000002",
				journal_seq: durable.journal_seq + 2,
			};
			const queued = {
				...user("Earlier queued delivery."),
				id: "00000000-0000-4000-8000-000000000003",
				journal_seq: durable.journal_seq + 1,
			};
			await act(async () => view.addNote("Synthetic move receipt."));
			await flush();
			assert.ok(rowWith(container, "Synthetic move receipt."));
			await act(async () =>
				paintPendingSend(FRONTEND.session_id, {
					id: sent.id,
					text: "Sent after the local note.",
					images: [],
				}),
			);
			await flush();
			await deliver(
				frame(8, "open", { subscription_id: "sent-only", gap: true }),
				snapshot(9, [sent], true),
			);
			await deliver(
				frame(10, "open", { subscription_id: "incl-queued", gap: true }),
				snapshot(11, [queued, sent], true),
				frame(12, "event", {
					type: "journal_order_ready",
					journal_generation: generation,
					rows: [queued, sent].map(({ id, journal_seq }) => ({
						id,
						journal_seq,
					})),
				}),
			);
			const painted = container.querySelectorAll(
				`[data-record-id="${sent.id}"], [data-record-id="${queued.id}"]`,
			);
			assert.deepEqual(
				Array.from(painted, (node) => node.dataset.recordId),
				[queued.id, sent.id],
			);
		},
	);
});

test("a cold-opened mid-turn conversation's history does not arrive when its id lands with it", async (t) => {
	const { container, render } = await mount(t);
	// The stream before its first snapshot: no id, no rows.
	await render(props(null, []));
	// The first snapshot names the session and lands the history in one commit.
	const history = recordsOf([
		user("Question 0"),
		answer("Answer 0"),
		user("Question 1"),
		answer("Answer 1"),
		user("Question 2"),
	]);
	await render(props(FRONTEND, history));
	assert.match(container.textContent, /Question 2/);
	assert.deepEqual(arrivingTexts(container), []);
});

test("a new chat's echo keeps its node and its arrival through the id being learned", async (t) => {
	const { container, render } = await mount(t);
	await render(props(null, []));
	// The press paints the echo before the owner has named the session.
	const echo = recordsOf([user("Hello there")]);
	await render(props(null, echo));
	const before = rowWith(container, "Hello there");
	assert.ok(before, "the echo is painted");
	assert.equal(
		container.querySelectorAll(".lo-transcript-arrival-rise").length,
		1,
	);
	// The first snapshot names the session and carries the same row.
	await render(props(FRONTEND, echo));
	const risen = container.querySelectorAll(".lo-transcript-arrival-rise");
	assert.equal(risen.length, 1, "the echo is still arrival-classed");
	assert.ok(risen[0].textContent.includes("Hello there"));
	assert.ok(risen[0].isConnected);
	assert.equal(
		rowWith(container, "Hello there"),
		before,
		"the echo keeps its DOM node",
	);
});

test("a genuinely new row after the id is learned still arrives", async (t) => {
	const { container, render } = await mount(t);
	await render(props(null, []));
	const entries = [user("Question 0"), answer("Answer 0")];
	await render(props(FRONTEND, recordsOf(entries)));
	assert.deepEqual(arrivingTexts(container), []);
	const live = recordsOf([...entries, user("A brand new message")]);
	await render(props(FRONTEND, live));
	const texts = arrivingTexts(container);
	assert.equal(texts.length, 1);
	assert.match(texts[0], /A brand new message/);
});

test("a live tool row fades in without inheriting the user's rise", async (t) => {
	const { container, render } = await mount(t);
	const prior = recordsOf([user("Make some music")]);
	await render(props(FRONTEND, prior));
	// A pending music call stays inline rather than folding into the action
	// summary, so this checks the actual tool row's class, not the fold's.
	const live = applyEvent(EMPTY_TRANSCRIPT, {
		type: "tool_execution_start",
		tool_call_id: "call-1",
		tool_name: "generate_music",
		args: { prompt: "A short piano loop" },
	});
	await render(props(FRONTEND, [...prior, ...live.records]));
	const tool = container.querySelector('[data-record-kind="tool"]');
	assert.ok(tool, "the live tool is painted");
	assert.ok(tool.matches(".lo-transcript-arrival"), "the tool fades in");
	assert.ok(
		!tool.matches(".lo-transcript-arrival-rise"),
		"the tool never rises",
	);
});

test("reconnect catch-up does not animate, but a subsequent live append does", async (t) => {
	const { container, render } = await mount(t);
	const first = recordsOf([user("Original question")]);
	const recovered = recordsOf([
		user("Catch-up question"),
		answer("Catch-up answer"),
	]);
	await render(props(FRONTEND, first));
	await render({ ...props(FRONTEND, first), status: "reconnecting" });
	await render(props(FRONTEND, [...first, ...recovered]));
	assert.ok(container.textContent.includes("Catch-up question"));
	assert.deepEqual(arrivingTexts(container), []);

	const record = recordsOf([answer("First live text")])[0];
	const live = { ...record, complete: false, streaming: true };
	await render(props(FRONTEND, [...first, ...recovered, live]));
	const painted = container.querySelector(".lo-stream-ink");
	assert.equal(painted?.textContent, "First live text");
	assert.deepEqual(
		arrivingTexts(container),
		[],
		"the answer itself never gets a parent entrance",
	);

	// A later flush must not restart the first ink's animation or fade its
	// parent. Only newly appended text gets a new ink span.
	const row = painted.closest('[data-record-kind="assistant"]');
	assert.ok(row, "the first ink belongs to an assistant row");
	await render(
		props(FRONTEND, [
			...first,
			...recovered,
			{ ...live, text: `${live.text} plus fresh ink` },
		]),
	);
	const [previous, ...fresh] = container.querySelectorAll(".lo-stream-ink");
	assert.equal(previous, painted, "already painted ink keeps its node");
	assert.equal(previous.textContent, "First live text");
	assert.deepEqual(
		fresh.map((span) => span.textContent),
		[" plus fresh ink"],
	);
	assert.ok(row.isConnected);
	assert.ok(!row.matches(ARRIVAL), "the painted assistant parent stays static");

	await render(
		props(FRONTEND, [
			...first,
			...recovered,
			{ ...record, text: "End uses final text" },
		]),
	);
	assert.ok(container.textContent.includes("End uses final text"));
	assert.equal(container.querySelector(".lo-stream-ink"), null);
});

test("a 300-character delta is on screen in the commit it arrives in and starts fading immediately", async (t) => {
	// Regression for the paced reveal (removed): it painted ~48 chars of a burst
	// and drained the rest over ~0.25 s, then kept ~140 ms of backlog for the
	// rest of the stream. Every received character must be in the DOM at once.
	const { container, render } = await mount(t);
	const first = recordsOf([user("Write it")]);
	await render(props(FRONTEND, first));
	const record = recordsOf([answer("Opening")])[0];
	const live = { ...record, complete: false, streaming: true };
	await render(props(FRONTEND, [...first, live]));
	const burst = Array.from({ length: 50 }, (_, i) => `burst${i}`).join(" ");
	assert.ok(burst.length >= 300);
	await render(
		props(FRONTEND, [...first, { ...live, text: `Opening ${burst}` }]),
	);
	const row = container.querySelector('[data-record-kind="assistant"]');
	assert.equal(
		row.textContent.replace(/\s+/g, " ").includes(`Opening ${burst}`),
		true,
		"the whole burst is in the DOM in its own commit",
	);
	const starts = [...row.querySelectorAll(".lo-stream-ink")].map((span) => [
		span.textContent,
		Number.parseFloat(span.style.animationDelay || "0"),
	]);
	assert.deepEqual(starts, [
		["Opening", 0],
		[` ${burst}`, 0],
	]);
	// The settle is the authoritative static render: no ink left.
	await render(
		props(FRONTEND, [...first, { ...record, text: `Opening ${burst}` }]),
	);
	assert.equal(container.querySelector(".lo-stream-ink"), null);
	assert.ok(container.textContent.includes(burst));
});
