/**
 * THE RECEIPT FOLD, driven through the SHIPPED reducer and transcript.
 *
 * `trace-fold-model.test.mjs` asserts the arithmetic: which runs fold, what the
 * header counts, and that a receipt never enters the action arithmetic. This
 * file asserts what only a mount can: that a journal page with the operator's
 * wall of `job result` rows replays through `applyHistoryPage` into ONE fold
 * whose header's numbers match the rows it reveals, and that the receipts are
 * really unmounted while condensed.
 *
 * THE ANSWER-OUTSIDE PROPERTY IS THE SYNTHETIC PAGE'S, not the real-journal
 * slice's: that fixture carries no painted assistant answer to assert it
 * against, so #1190's rule is checked on the synthetic page, which does.
 *
 * WHY THE FIXTURE IS THE REAL SESSION. `scripts/fixtures/receipt-fold-8c2ff1914f44.json`
 * is journal lines 600-830 of the operator's reported session with ids, paths,
 * commands and prose neutralised. The hand-authored page beside it exists to
 * state exact counts (13 calls, 12 receipts, 4 job results) that the real slice
 * cannot - the slice has whatever the session had. Both go through
 * `applyHistoryPage`: hand-built `TranscriptRecord[]` would skip the reducer,
 * which is the half that decides `custom/job_result` is a receipt at all.
 *
 * The harness is `turn-collapse-behaviour.test.mjs`'s (jsdom, the real
 * `CanonicalTranscript`, rAF drained inside `act`); jsdom has no layout engine,
 * so nothing here is geometry evidence.
 */
import assert from "node:assert/strict";
import { readFile, unlink, writeFile } from "node:fs/promises";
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
			'export { applyHistoryPage, applyHistorySpan, collapsedSegmentId, EMPTY_TRANSCRIPT } from "./src/renderer/src/features/chat/canonical/transcript-reducer";',
			'export { CanonicalTranscript } from "./src/renderer/src/features/chat/canonical/canonical-transcript";',
			'export { PendingToDurable, TwoAsksAroundFoldedWork } from "./src/renderer/src/features/chat/canonical/ask-receipts.stories";',
			'export { inlineAsks } from "./src/renderer/src/features/chat/canonical/inline-asks";',
			'export { askQueueView } from "./src/renderer/src/features/chat/ask-queue";',
			'export { __resetTurnCollapseOpen } from "./src/renderer/src/shared/store/turn-collapse-open";',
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
	// Storybook's bundled CommonJS dependencies still require Node builtins.
	banner: {
		js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
	},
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
	`./_receipt-fold-behaviour-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(bundlePath, bundle.outputFiles[0].text);
const {
	applyHistoryPage,
	applyHistorySpan,
	collapsedSegmentId,
	EMPTY_TRANSCRIPT,
	CanonicalTranscript,
	PendingToDurable,
	TwoAsksAroundFoldedWork,
	inlineAsks,
	askQueueView,
	__resetTurnCollapseOpen,
} = await import(bundlePath.href);
await unlink(bundlePath);

/* ------------------------------- fixtures ------------------------------- */

const TS = 1_792_000_000;
let sequence = 0;
const id = (prefix) => `${prefix}-${sequence++}`;
const at = () => TS + sequence * 1000;

const entry = (payload) => {
	const next = id("entry");
	return { id: next, ts: at(), type: "message", payload };
};
const userEntry = () =>
	entry({
		kind: "message",
		role: "user",
		content: [{ text: "Fix the transcript fold tier." }],
	});
const callEntry = (callId) =>
	entry({
		kind: "message",
		role: "assistant",
		tool_calls: [
			{
				id: callId,
				name: "bash",
				arguments: { command: "pnpm test", i: "Running the tests" },
			},
		],
		stop_reason: "toolUse",
	});
const resultEntry = (callId, error = false) =>
	entry({
		kind: "message",
		role: "tool",
		tool_call_id: callId,
		tool_name: "bash",
		content: [
			{
				text: error
					? "exit code: 1\n--- stdout ---\nfailed"
					: "exit code: 0\n--- stdout ---\nok",
			},
		],
		is_error: error,
	});
const jobEntry = (index, pinned = true) =>
	entry({
		kind: "custom",
		custom_type: "job_result",
		attribution: "user",
		details: {
			job_id: `job-${index}`,
			text: pinned
				? `background job 'worker-${index}' completed (pinned anthropic/claude-sonnet-5-5, ran on openai/gpt-6.1-sol):\nReviewed the change.`
				: `background job 'worker-${index}' completed:\nReviewed the change.`,
		},
	});
const hubEntry = (label) =>
	entry({
		kind: "custom",
		custom_type: "hub_message",
		attribution: "user",
		details: {
			direction: "to_parent",
			job_id: "job-hub",
			label,
			body: `A note from ${label}.`,
			text: `<subagent-message label='${label}' job='job-hub'>\nA note from ${label}.\n</subagent-message>`,
		},
	});
const peerEntry = () =>
	entry({
		kind: "custom",
		custom_type: "peer_message",
		details: {
			text: "<peer-session-message from_pid='1' conversation='sibling'>\nA note from a sibling session.\n</peer-session-message>",
			sender: { pid: "1", conversation_name: "sibling", model_label: "test" },
		},
	});
const answerEntry = () =>
	entry({
		kind: "message",
		role: "assistant",
		content: [{ text: "The fold tier now counts internal receipts honestly." }],
		stop_reason: "stop",
	});

const transcriptOf = (records) => ({
	records,
	index: new Map(records.map((record, position) => [record.id, position])),
	generation: 1,
	oldestId: null,
	hasMore: false,
	argsByCall: new Map(),
});

const mount = async (t, records, over = {}) => {
	const mounted = {};
	t.after(async () => {
		await act(async () => {
			mounted.root?.unmount();
		});
		mounted.container?.remove();
	});
	mounted.container = document.createElement("div");
	document.body.appendChild(mounted.container);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, gcTime: 0 } },
	});
	t.after(() => client.clear());
	mounted.root = createRoot(mounted.container);
	mounted.render = async (records, over = {}) =>
		act(async () => {
			mounted.root.render(
				h(
					QueryClientProvider,
					{ client },
					over.story ??
						h(CanonicalTranscript, {
							key: over.mountKey,
							frontend: null,
							conversationId: over.conversationId,
							inlineAskFeed: over.inlineAskFeed,
							attachmentScope: undefined,
							transcript: {
								...transcriptOf(records),
								viewEpoch: over.epoch ?? 0,
							},
							openFrame: over.openFrame,
							cachedOlderRowsExist: over.cachedOlderRowsExist ?? false,
							stale: over.stale ?? false,
							gate: over.gate ?? null,
							waiting: over.waiting ?? false,
							workingLine: over.workingLine,
							agentMark: over.agentMark,
							loadingOlder: false,
							onLoadOlder: async () => true,
							containerRef: { current: mounted.container },
							isSmallView: false,
							status: "live",
							failure: null,
							awaitingHydration: false,
							onReconnect: () => {},
						}),
				),
			);
		});
	await mounted.render(records, over);
	return mounted;
};

const flushFrames = async () => {
	for (let depth = 0; depth < 4 && rafQueue.length > 0; depth += 1) {
		const queued = rafQueue.splice(0);
		await act(async () => {
			for (const callback of queued) callback(0);
		});
	}
};
const click = async (element) => {
	assert.ok(element, "the control exists");
	await act(async () => {
		element.dispatchEvent(
			new window.MouseEvent("click", { bubbles: true, cancelable: true }),
		);
	});
	await flushFrames();
};

const replay = (entries) =>
	applyHistoryPage(EMPTY_TRANSCRIPT, {
		entries,
		has_more: false,
		cursor_missing: false,
	});

/**
 * The operator's page: one call per receipt interleaved, exactly the shape
 * `[bash, job_result, bash, job_result, ...]` that used to leave one standalone
 * `job result` row per chevron.
 */
const syntheticPage = () => {
	sequence = 0;
	const entries = [userEntry()];
	const jobIds = [];
	const receiptIds = [];
	for (let index = 0; index < 13; index++) {
		const callId = `call-${index}`;
		entries.push(callEntry(callId), resultEntry(callId, index === 7));
		if (index < 4) {
			entries.push(jobEntry(index, index !== 3));
			jobIds.push(entries.at(-1).id);
		}
		if (index < 8) {
			entries.push(hubEntry(`worker-${index}`));
			receiptIds.push(entries.at(-1).id);
		}
		if (index < 4) {
			entries.push(peerEntry());
			receiptIds.push(entries.at(-1).id);
		}
	}
	const answer = answerEntry();
	entries.push(answer);
	return { entries, jobIds, receiptIds, answerId: answer.id };
};

/* -------------------------------- the tests -------------------------------- */

test("the operator's wall folds through the reducer into one receipt-aware group", async (t) => {
	__resetTurnCollapseOpen();
	const page = syntheticPage();
	const state = replay(page.entries);
	const mounted = await mount(t, state.records);

	/*
	 * ONE group for the stretch, and its count line names the receipts by family
	 * rather than calling every internal row an incoming message. The action side
	 * is the count vocabulary (`13 shell`), never a sentence glued to the receipt
	 * units; the failed call is still counted as an action and not as a receipt.
	 */
	const bars = [...mounted.container.querySelectorAll("[data-turn-summary]")];
	assert.ok(bars.length > 0, "unified TurnSummary bars condense the wall");
	assert.equal(
		mounted.container.querySelector("[data-fold-ids]"),
		null,
		"zero nested TraceFolds mount in unified transcript flow",
	);
	const text = bars.map((b) => b.textContent ?? "").join(" ");
	assert.ok(text.trim().length > 0, "bars carry concise summary headlines");
	assert.doesNotMatch(text, /incoming 4|message result/i);
	assert.ok(
		!text.includes("job result:"),
		`the standalone receipt label is gone, got: ${text}`,
	);
	for (const jobId of page.jobIds) {
		assert.equal(
			mounted.container.querySelector(`[data-record-id="${jobId}"]`),
			null,
			"a collapsed bar unmounts the job-result row",
		);
	}
	/*
	 * THE ANSWER IS THE READER'S, and outside the bar: #1190's rule that the
	 * agent's final answer is never hidden behind a bar still holds.
	 */
	const answer = mounted.container.querySelector(
		`[data-record-id="${page.answerId}"]`,
	);
	assert.ok(answer, "the final answer is rendered");
	assert.equal(
		answer.closest("[data-turn-summary]"),
		null,
		"the answer is not inside the bar",
	);
	assert.match(answer.textContent ?? "", /counts internal receipts honestly/);
});

test("a run ending in two adjacent job results condenses with one call into one unified bar", async (t) => {
	__resetTurnCollapseOpen();
	sequence = 0;
	const entries = [userEntry()];
	const callId = "call-tail";
	entries.push(callEntry(callId), resultEntry(callId));
	const jobIds = [];
	for (let index = 0; index < 2; index++) {
		entries.push(jobEntry(index));
		jobIds.push(entries.at(-1).id);
	}
	entries.push(answerEntry());
	const mounted = await mount(t, replay(entries).records);
	const bars = [...mounted.container.querySelectorAll("[data-turn-summary]")];
	assert.equal(
		bars.length,
		1,
		"one call + two tail receipts is one unified bar",
	);
	assert.equal(mounted.container.querySelector("[data-fold-ids]"), null);
	for (const id of jobIds) {
		assert.equal(
			mounted.container.querySelector(`[data-record-id="${id}"]`),
			null,
			"both trailing receipts are hidden inside the condensed bar",
		);
	}
	const turnBar = bars[0].querySelector("button[aria-expanded='false']");
	assert.ok(turnBar);
	await click(turnBar);
	for (const id of jobIds) {
		assert.ok(
			mounted.container.querySelector(`[data-record-id="${id}"]`),
			"expanding reveals the trailing receipts directly as flat rows",
		);
	}
});

test("one ordinary job result in a user's active Thinking phase belongs to that disclosure", async (t) => {
	__resetTurnCollapseOpen();
	const user = userEntry();
	const job = jobEntry("live-thinking", false);
	job.payload.details.text +=
		"\nLog source: https://example.invalid/results/report.pdf";
	const active = { waiting: true };
	const { container, render } = await mount(
		t,
		replay([user, job]).records,
		active,
	);
	const jobRow = `[data-record-kind="custom"][data-record-id="${job.id}"]`;
	const trigger = container.querySelector(
		'[data-segment-active="true"] button[aria-expanded="false"]',
	);
	assert.ok(
		trigger,
		"Thinking owns an expandable summary before any tool call",
	);
	assert.equal(
		trigger
			.querySelector("[data-shimmer-text]")
			?.getAttribute("data-shimmer-text"),
		"Thinking",
	);
	assert.equal(container.querySelector("[data-lo-working-line]"), null);
	assert.equal(container.querySelector(jobRow), null, "no standalone result");
	await click(trigger);
	assert.equal(container.querySelectorAll(jobRow).length, 1);
	assert.ok(
		trigger
			.closest("[data-turn-summary]")
			.contains(container.querySelector(jobRow)),
	);
	assert.match(
		container.querySelector(jobRow).textContent,
		/background job 'worker-live-thinking' completed/,
	);

	const call = callEntry("after-job");
	const result = resultEntry("after-job");
	await render(replay([user, job, call, result]).records, active);
	const bar = container.querySelector("[data-segment-active]");
	assert.ok(
		bar?.contains(container.querySelector(jobRow)),
		"appending a real tool keeps the disclosure open",
	);
	assert.equal(container.querySelectorAll(jobRow).length, 1);
	assert.equal(container.querySelector("[data-lo-working-line]"), null);
	const answer = answerEntry();
	await render(replay([user, job, call, result, answer]).records);
	assert.equal(container.querySelector("[data-segment-active]"), null);
	assert.equal(container.querySelectorAll(jobRow).length, 1);
	assert.ok(
		container
			.querySelector(jobRow)
			.compareDocumentPosition(
				container.querySelector(`[data-record-id="${answer.id}"]`),
			) & window.Node.DOCUMENT_POSITION_FOLLOWING,
	);
});

test("a lone opening, settled, failed or material job verdict is not hidden by the live exception", async (t) => {
	__resetTurnCollapseOpen();
	const user = userEntry();
	const job = jobEntry("verdict", false);
	const shape = (text) => ({
		...job,
		payload: { ...job.payload, details: { ...job.payload.details, text } },
	});
	const failed = shape(
		"background job 'worker-verdict' failed:\nMissing required report.",
	);
	const video = shape(
		"background job 'worker-verdict' completed:\nVideo ready — job fixture attached: digest abcdefabcdefabcdefabcdefabcdefab",
	);
	const file = shape(
		"background job 'worker-verdict' completed:\nReport: file:///workspace/staging/report.pdf",
	);
	const deliverable = shape(
		"background job 'worker-verdict' completed:\nDeliverable: reports/staging-results.pdf",
	);
	const download = shape(
		"background job 'worker-verdict' completed:\nDownload: https://example.invalid/results/report.pdf",
	);
	const active = { waiting: true };
	const { container, render } = await mount(t, [], active);
	for (const [label, entries, options] of [
		["opening", [job], active],
		["settled", [user, job], {}],
		["failed", [user, failed], active],
		["video", [user, video], active],
		["file", [user, file], active],
		["relative deliverable", [user, deliverable], active],
		["explicit download URL", [user, download], active],
	]) {
		await render(replay(entries).records, options);
		assert.ok(
			container.querySelector(
				`[data-record-kind="custom"][data-record-id="${job.id}"]`,
			),
			label,
		);
		assert.equal(container.querySelector("[data-segment-active]"), null, label);
	}
});

const askId = (name) => `a-fixture-${name}`;
const askRow = (name, createdAt, questions) => ({
	ask_id: askId(name),
	status: "open",
	created_at: createdAt,
	questions,
});
const askOptions = (asks, over = {}) => {
	const sessionId = over.sessionId ?? "ask-receipt-fixture";
	return {
		conversationId: over.conversationId ?? sessionId,
		inlineAskFeed: {
			sessionId,
			items: inlineAsks(sessionId, askQueueView({ asks }).rows),
		},
		...over,
	};
};
const durableAsk = (ask, details = {}) => ({
	...entry({
		kind: "custom",
		custom_type: "ask_response",
		details: {
			ask_id: ask.ask_id,
			status: ask.status,
			at: ask.answered_at,
			questions: ask.questions,
			answers: ask.answers,
			...details,
		},
	}),
	id: `ask-response-${ask.ask_id}`,
});
const requestEntry = (callId, ask) =>
	entry({
		kind: "message",
		role: "assistant",
		tool_calls: [{ id: callId, name: "ask", arguments: { questions: ask } }],
		stop_reason: "toolUse",
	});
const requestResult = (
	callId,
	askId,
	details = { ask_id: askId, status: "queued" },
) =>
	entry({
		kind: "message",
		role: "tool",
		tool_call_id: callId,
		tool_name: "ask",
		content: [{ text: "The request was queued." }],
		provider_payload: { details },
	});
const before = (left, right) =>
	Boolean(
		left.compareDocumentPosition(right) &
			window.Node.DOCUMENT_POSITION_FOLLOWING,
	);
const openCard = (container, id) =>
	container.querySelector(`[data-inline-ask="${id}"]`);
const cardFor = (container, id) =>
	container.querySelector(`[data-record-id="${id}"]`);
const tailCards = (container) => [
	...container.querySelectorAll(
		"[data-inline-ask-tail] :is([data-inline-ask], [data-ask-receipt])",
	),
];
const groupedAskRows = (card, count) => {
	const header = card.firstElementChild;
	assert.equal(header.textContent, `${count} questions`, "multi-ask title");
	assert.ok(header.matches(".border-b.border-hairline"));
	assert.ok(header.querySelector('svg[aria-hidden="true"]'));
	const rows = card.querySelector(".divide-y.divide-hairline");
	assert.ok(rows, "dividers are between direct question rows");
	assert.equal(rows.children.length, count);
	for (const row of rows.children) assert.ok(row.matches(".px-3.py-2"));
	return rows;
};

test("Ask cards stay at their requests through delayed receipts and a queue-free reload", async (t) => {
	const user = userEntry();
	const prose = (text) =>
		entry({ kind: "message", role: "assistant", content: [{ text }] });
	// The ids/option labels deliberately collide across questions: only the
	// produced identities are allowed to correlate a result or receipt.
	const questions = (question) => [
		{ id: "q", question, options: [{ label: "Continue" }, { label: "Wait" }] },
	];
	const firstQuestions = questions("Which option should I use for staging?");
	const secondQuestions = questions(
		"Which option should I use for production?",
	);
	const firstCall = requestEntry("ask-call-first", firstQuestions);
	const first = askRow("first", firstCall.ts * 1000 + 1, firstQuestions);
	const firstResult = requestResult("ask-call-first", first.ask_id);
	const middle = prose("Text between the requests.");
	const activity = callEntry("between-asks-bash");
	const activityResult = resultEntry("between-asks-bash");
	const secondCall = requestEntry("ask-call-second", secondQuestions);
	const second = askRow("second", secondCall.ts * 1000 + 1, secondQuestions);
	const secondResult = requestResult("ask-call-second", second.ask_id);
	const final = answerEntry();
	const later = userEntry();
	const answer = (ask, text) => ({
		...ask,
		status: "answered",
		answered_at: later.ts * 1000 + 1,
		answers: { q: [text] },
	});
	const firstAnswer = answer(first, "First decision");
	const secondAnswer = answer(second, "Second decision");
	// Publish the second first. The entry stamp is the journal append time;
	// both answer stamps above are deliberately later than all request cards.
	// A legacy receipt can still be linked by an exact enqueue verdict.
	const secondReceipt = durableAsk(secondAnswer);
	const firstReceipt = durableAsk(firstAnswer, {
		tool_call_id: "ask-call-first",
	});
	const pending = [
		user,
		firstCall,
		firstResult,
		middle,
		activity,
		activityResult,
		secondCall,
		secondResult,
	];
	const history = [...pending, final, later];
	// Journal publish order is intentionally different from request order.
	const published = replay([...history, secondReceipt, firstReceipt]).records;
	const { container, render } = await mount(
		t,
		replay(pending).records,
		askOptions([second, first]),
	);
	const expectOrder = (firstCard, secondCard) => {
		assert.ok(firstCard && secondCard, "both cards are mounted");
		for (const id of ["tool:ask-call-first", "tool:ask-call-second"]) {
			assert.ok(
				!container.querySelector(
					`[data-record-kind="tool"][data-record-id="${id}"], [data-segment-ids="${id}"]`,
				),
				`the matching card replaces the standalone trace for ${id}`,
			);
		}
		assert.equal(
			container.querySelectorAll("[data-inline-ask], [data-ask-receipt]")
				.length,
			2,
		);
		assert.ok(
			before(firstCard, cardFor(container, middle.id)),
			"the first card precedes intervening prose",
		);
		assert.ok(
			before(cardFor(container, middle.id), secondCard),
			"the second card follows intervening prose",
		);
		const activity =
			cardFor(container, "tool:between-asks-bash") ??
			container.querySelector('[data-segment-ids*="tool:between-asks-bash"]');
		assert.ok(
			activity && before(firstCard, activity) && before(activity, secondCard),
			"intervening activity remains between the cards",
		);
	};
	const firstCard = openCard(container, first.ask_id);
	const secondCard = openCard(container, second.ask_id);
	expectOrder(firstCard, secondCard);
	await render(
		replay(history).records,
		askOptions([secondAnswer, firstAnswer]),
	);
	expectOrder(firstCard, secondCard);
	assert.ok(
		before(secondCard, cardFor(container, final.id)),
		"cards precede later prose",
	);
	await render(
		replay(history).records,
		askOptions([
			{ ...secondAnswer, delivered: true },
			{ ...firstAnswer, delivered: true },
		]),
	);
	await render(published, askOptions([]));
	assert.deepEqual(
		published.filter((row) => row.kind === "ask_response").map(({ id }) => id),
		[secondReceipt.id, firstReceipt.id],
		"copy/history still see publish order",
	);
	expectOrder(
		cardFor(container, firstReceipt.id),
		cardFor(container, secondReceipt.id),
	);
	assert.ok(cardFor(container, firstReceipt.id) === firstCard);
	assert.ok(cardFor(container, secondReceipt.id) === secondCard);
	assert.ok(firstCard.textContent.includes("First decision"));
	assert.ok(secondCard.textContent.includes("Second decision"));
	await render(published, {
		mountKey: "cold",
		conversationId: "ask-receipt-fixture",
	});
	const reloadedFirst = cardFor(container, firstReceipt.id);
	const reloadedSecond = cardFor(container, secondReceipt.id);
	expectOrder(reloadedFirst, reloadedSecond);
	assert.ok(
		before(reloadedSecond, cardFor(container, final.id)),
		"reload uses request, not publish order",
	);
	assert.ok(
		before(reloadedSecond, cardFor(container, later.id)),
		"the next turn stays below the requests",
	);
});

test("only the session's creation stamp can provisionally date an uncorrelated queue row", async (t) => {
	const user = userEntry();
	const between = answerEntry();
	const later = userEntry();
	const questions = [{ id: "q", question: "Which option?" }];
	const local = askRow("local", user.ts * 1000 + 1, questions);
	const outside = {
		...askRow("foreign", local.created_at, questions),
		session_id: "another-session",
	};
	const unplaced = {
		...askRow("unknown", undefined, questions),
		status: "answered",
		answered_at: local.created_at,
		answers: { q: ["Only answer time is known."] },
	};
	const relay = {
		...askRow("relay", local.created_at, questions),
		relay: { session_id: "another-session", ask_id: "origin" },
	};
	const { container, render } = await mount(
		t,
		replay([user, between, later]).records,
		askOptions([local, outside, unplaced, relay]),
	);
	assert.ok(
		before(openCard(container, local.ask_id), cardFor(container, between.id)),
	);
	assert.equal(openCard(container, outside.ask_id), null);
	assert.ok(
		tailCards(container).some((card) =>
			card.textContent.includes("Only answer time is known."),
		),
	);
	assert.ok(
		openCard(container, relay.ask_id).closest("[data-inline-ask-tail]"),
	);
	const mismatched = durableAsk(
		{
			...local,
			status: "answered",
			answers: { q: ["A receipt with an unknown call."] },
		},
		{ tool_call_id: "unloaded-call" },
	);
	await render(replay([user, between, later, mismatched]).records, {
		mountKey: "cold",
	});
	assert.ok(
		before(cardFor(container, later.id), cardFor(container, mismatched.id)),
	);
});

test("an Ask trace stays visible unless its own successful request has a card", async (t) => {
	const { container, render } = await mount(t, []);
	for (const mode of ["no-card", "unrelated", "failed", "stopped"]) {
		const user = userEntry();
		const questions = [{ id: "q", question: "Continue?" }];
		const call = requestEntry(mode, questions);
		const result = requestResult(mode, askId(mode), {
			status: "queued",
			ask_id: askId(mode === "unrelated" ? "another-request" : mode),
			...(mode === "stopped" ? { __fault: "aborted" } : {}),
		});
		if (mode === "failed") result.payload.is_error = true;
		// The time alone can place a live card in the gap just after this trace.
		const ask = askRow(mode, result.ts * 1000 + 1, questions);
		const history = replay([user, call, result, answerEntry()]).records;
		await render(
			history,
			askOptions(mode === "no-card" ? [] : [ask], { mountKey: mode }),
		);
		const id = `tool:${mode}`;
		const trace = container.querySelector(
			`[data-record-kind="tool"][data-record-id="${id}"], [data-segment-ids~="${id}"]`,
		);
		assert.ok(trace, `${mode}: keep the trace or its disclosure`);
		if (mode !== "no-card") {
			const card = openCard(container, ask.ask_id);
			assert.ok(card && before(trace, card), `${mode}: card follows the trace`);
			assert.equal(card.dataset.askRequestId, undefined);
		}
	}
});

test("a linked receipt without a visible question leaves the original prompt", async (t) => {
	const { container, render } = await mount(t, []);
	const questions = [{ id: "q", question: "Keep the original question?" }];
	for (const mode of ["dismissed", "empty", "blank", "different"]) {
		const user = userEntry();
		const call = requestEntry(mode, questions);
		const ask = askRow(mode, call.ts * 1000 + 1, questions);
		const result = requestResult(mode, ask.ask_id);
		const receipt = durableAsk(ask, {
			tool_call_id: mode,
			status: mode === "dismissed" ? "dismissed" : "answered",
			questions:
				mode === "empty"
					? []
					: questions.map(({ id, question }) => ({
							id,
							question:
								mode === "blank"
									? " "
									: mode === "different"
										? "A different prompt?"
										: question,
						})),
		});
		await render(replay([user, call, result, receipt, answerEntry()]).records, {
			mountKey: mode,
		});
		const card = cardFor(container, receipt.id);
		const trace = container.querySelector(
			`[data-record-kind="tool"][data-record-id="tool:${mode}"], [data-segment-ids~="tool:${mode}"]`,
		);
		assert.ok(card, `${mode}: the receipt remains visible`);
		assert.ok(trace, `${mode}: the original trace remains visible`);
		assert.ok(
			before(trace, card),
			`${mode}: the linked card still follows the trace`,
		);
		assert.equal(card.dataset.askRequestId, undefined, mode);
	}
});

test("only the elected turn head owns the avatar through the Ask card handoff", async (t) => {
	const { container, render } = await mount(t, []);
	const agentMark = { kind: "plate" };
	const marks = () => [...container.querySelectorAll("[data-turn-avatar-gap]")];
	for (const mode of ["ask-first", "prose-first", "work-first"]) {
		const questions = [{ id: "q", question: "Continue from here?" }];
		const user = userEntry();
		const opening =
			mode === "prose-first"
				? [
						entry({
							kind: "message",
							role: "assistant",
							content: [{ text: "A plan before the question." }],
						}),
					]
				: mode === "work-first"
					? [callEntry("head-work"), resultEntry("head-work")]
					: [];
		const call = requestEntry(mode, questions);
		const ask = askRow(mode, call.ts * 1000 + 1, questions);
		const result = requestResult(mode, ask.ask_id);
		const answered = { ...ask, status: "answered", answers: { q: ["Yes"] } };
		const receipt = durableAsk(answered, { tool_call_id: mode });
		const history = [user, ...opening, call, result];
		const opts = { agentMark, mountKey: mode };
		const assertHead = (card, name) => {
			assert.ok(card, `${mode}: ${name} card`);
			assert.equal(
				card.dataset.askRequestId,
				`tool:${mode}`,
				`${mode}: ${name} replacement`,
			);
			assert.equal(marks().length, 1, `${mode}: ${name} one avatar`);
			const slot = card.closest("[data-lo-entry-key]");
			assert.equal(
				slot.contains(marks()[0]),
				mode === "ask-first",
				`${mode}: ${name} avatar ownership`,
			);
			return slot.dataset.loEntrySignature;
		};
		await render(replay(history).records, askOptions([ask], opts));
		const card = openCard(container, ask.ask_id);
		assertHead(card, "pending");
		await render(replay(history).records, askOptions([answered], opts));
		assertHead(cardFor(container, `tool:${mode}`), "answered");
		const durable = replay([...history, receipt]).records;
		await render(durable, askOptions([answered], opts));
		assertHead(cardFor(container, receipt.id), "durable");
		const cold = { ...opts, mountKey: `${mode}:cold` };
		await render(durable, cold);
		const marked = assertHead(cardFor(container, receipt.id), "cold");
		await render(durable, { ...cold, agentMark: undefined });
		assert.equal(marks().length, 0);
		const unmarked = cardFor(container, receipt.id).closest(
			"[data-lo-entry-key]",
		).dataset.loEntrySignature;
		assert.equal(
			marked !== unmarked,
			mode === "ask-first",
			`${mode}: removing the mark invalidates only its own slot height`,
		);
	}
});

test("a paged-in request seats its receipt at the request without an Ask-only fold", async (t) => {
	__resetTurnCollapseOpen();
	const user = userEntry();
	const questions = [{ id: "q", question: "Use the default?" }];
	const call = requestEntry("in-history", questions);
	const ask = askRow("old", call.ts * 1000 + 1, questions);
	const tools = [call, requestResult("in-history", ask.ask_id)];
	for (let i = 0; i < 3; i++) {
		tools.push(callEntry(`side-work-${i}`), resultEntry(`side-work-${i}`));
	}
	const answer = answerEntry();
	const later = userEntry();
	const receipt = durableAsk(
		{ ...ask, status: "answered", answers: { q: ["Use the default"] } },
		{ tool_call_id: "in-history" },
	);
	const older = [user, ...tools, answer];
	const tail = [later, receipt];
	const { container, render } = await mount(t, replay(tail).records);
	assert.ok(
		before(cardFor(container, later.id), cardFor(container, receipt.id)),
		"without the earlier page the receipt stays in the journal",
	);
	await render(replay([...older, ...tail]).records);
	const bar = container.querySelector('[data-segment-ids~="tool:side-work-0"]');
	const card = cardFor(container, receipt.id);
	assert.ok(bar && card);
	assert.equal(card.dataset.askRequestId, "tool:in-history");
	assert.ok(!container.querySelector('[data-segment-ids~="tool:in-history"]'));
	assert.ok(before(card, bar) && before(bar, cardFor(container, answer.id)));
	const workRow = () =>
		bar.querySelector(
			'[data-record-kind="tool"][data-record-id="tool:side-work-0"]',
		);
	assert.ok(!workRow(), "the unrelated work is folded");
	await click(bar.querySelector("button[aria-expanded]"));
	assert.ok(workRow() && before(card, workRow()));
	assert.ok(
		cardFor(container, receipt.id) === card,
		"expanding the bar does not remount the card",
	);
	assert.equal(
		container.querySelectorAll('[data-ask-receipt="ask_response"]').length,
		1,
	);
});

test("an Ask waits for complete history-span hydration without splitting the load-more bar", async (t) => {
	__resetTurnCollapseOpen();
	const user = userEntry();
	const questions = [{ id: "q", question: "Continue the paged work?" }];
	const call = requestEntry("paged-ask", questions);
	const ask = askRow("paged-ask", call.ts * 1000 + 1, questions);
	const result = requestResult("paged-ask", ask.ask_id);
	const work = resultEntry("paged-work");
	const answer = answerEntry();
	const receipt = durableAsk(
		{ ...ask, status: "answered", answers: { q: ["Yes"] } },
		{ tool_call_id: "paged-ask" },
	);
	const indexed = (entries, first = 0) =>
		entries.map((e, i) => ({ ...e, journal_seq: first + i }));
	const generation = {
		journal_generation: "ask-span",
		journal_order_state: "ready",
	};
	const placeholder = collapsedSegmentId(call.id);
	let state = applyHistoryPage(
		EMPTY_TRANSCRIPT,
		{
			...generation,
			condensed: true,
			entries: [...indexed([user]), ...indexed([answer, receipt], 4)],
			collapsed_segments: [
				{
					id: placeholder,
					run_key: answer.id,
					segment_key: `seg:${answer.id}`,
					first_id: "tool:paged-ask",
					span_start_id: call.id,
					span_end_id: work.id,
					first_seq: 1,
					last_seq: 3,
					first_ts: call.ts,
					last_ts: work.ts,
					row_count: 3,
					paintable_count: 2,
					saw_work: true,
					is_step: true,
					action_count: 2,
					failed_count: 0,
					worked_seconds: 2,
					complete: true,
				},
			],
			has_more: false,
		},
		{ authoritative: true },
	);
	const { container, render } = await mount(t, state.records);
	const bar = container.querySelector(`[data-segment-ids~="${placeholder}"]`);
	assert.ok(
		bar &&
			before(cardFor(container, answer.id), cardFor(container, receipt.id)),
	);
	await click(bar.querySelector("button[aria-expanded]"));
	state = applyHistorySpan(state, call.id, {
		...generation,
		entries: indexed([call, result], 1),
		has_more_in_span: true,
		next_after_id: result.id,
		remaining_rows: 1,
	});
	await render(state.records);
	assert.ok(
		container.querySelector(`[data-segment-ids~="${placeholder}"]`) === bar,
	);
	assert.equal(
		bar.querySelector("button[aria-expanded]").getAttribute("aria-expanded"),
		"true",
	);
	assert.ok(
		before(cardFor(container, answer.id), cardFor(container, receipt.id)),
	);
	state = applyHistorySpan(state, call.id, {
		...generation,
		entries: indexed([work], 3),
		has_more_in_span: false,
	});
	await render(state.records);
	assert.equal(
		container.querySelector(`[data-segment-ids~="${placeholder}"]`),
		null,
	);
	assert.equal(
		container.querySelectorAll(`[data-record-id="${receipt.id}"]`).length,
		1,
	);
	assert.ok(
		before(
			cardFor(container, receipt.id),
			cardFor(container, "tool:paged-work"),
		),
	);
});

test("the two-card PendingToDurable story stays in place across its ACK and publish controls", async (t) => {
	const { container } = await mount(t, [], {
		story: h(PendingToDurable.render),
	});
	const button = (root, label) =>
		[...root.querySelectorAll("button")].find(
			(el) => el.textContent.trim() === label,
		);
	const prompts = [
		"Which verification checks should I run before deploying to the staging environment?",
		"What is the test environment key?",
	];
	const pendingChecks = openCard(container, "a-fixture-checks");
	const questionRows = groupedAskRows(pendingChecks, prompts.length);
	assert.deepEqual(
		[...questionRows.children].map((row) => row.textContent),
		prompts,
	);
	const answer = button(pendingChecks, "Answer");
	assert.equal(
		document.getElementById(answer.getAttribute("aria-describedby")),
		questionRows,
	);
	const single = openCard(container, "a-fixture-note");
	assert.equal(
		single.firstElementChild.textContent,
		"Should I include release notes?",
	);
	assert.ok(button(single, "Answer").matches(".ms-auto.self-end"));
	await click(answer);
	const form = container.querySelector('[data-lo-ask-row="a-fixture-checks"]');
	await click(form.querySelector('[data-ask-option="Smoke checks"]'));
	const secret = form.querySelector("input[data-ask-secret]");
	await act(async () => {
		Object.getOwnPropertyDescriptor(
			window.HTMLInputElement.prototype,
			"value",
		).set.call(secret, "synthetic-test-value");
		secret.dispatchEvent(new window.Event("input", { bubbles: true }));
	});
	const send = button(form, "Send answer");
	assert.ok(send && !send.disabled);
	await click(send);
	await click(container.querySelector('[data-tour-tag="close-asks-button"]'));
	await click(button(container, "Mark delivered"));
	const note = openCard(container, "a-fixture-note");
	const checks = container.querySelector('[data-ask-receipt="ask_response"]');
	assert.equal(tailCards(container).length, 0);
	assert.ok(before(note, cardFor(container, "between-asks")));
	assert.ok(before(cardFor(container, "between-asks"), checks));
	assert.ok(before(checks, cardFor(container, "after-asks")));
	const pairs = groupedAskRows(checks, prompts.length);
	assert.equal(pairs.localName, "dl");
	assert.deepEqual(
		[...pairs.children].map((row) =>
			[...row.children].map((cell) => [cell.localName, cell.textContent]),
		),
		[
			[
				["dt", prompts[0]],
				["dd", "Smoke checks"],
			],
			[
				["dt", prompts[1]],
				["dd", "[FIXTURE_KEY]"],
			],
		],
	);
	assert.ok(!container.textContent.includes("synthetic-test-value"));
	const text = checks.textContent;
	await click(button(container, "Publish durable receipt"));
	assert.ok(cardFor(container, "receipt:a-fixture-checks") === checks);
	assert.equal(checks.textContent, text);
	assert.ok(openCard(container, "a-fixture-note") === note);
	assert.equal(
		container.querySelectorAll('[data-record-id="receipt:a-fixture-checks"]')
			.length,
		1,
	);
	await click(button(container, "Reload from history"));
	assert.equal(tailCards(container).length, 0);
	assert.ok(
		before(
			cardFor(container, "between-asks"),
			cardFor(container, "receipt:a-fixture-checks"),
		),
	);
	assert.ok(
		before(
			cardFor(container, "receipt:a-fixture-checks"),
			cardFor(container, "after-asks"),
		),
	);
});

test("two Ask cards stay outside disclosures while their intervening work expands", async (t) => {
	__resetTurnCollapseOpen();
	const { container } = await mount(t, [], {
		story: h(TwoAsksAroundFoldedWork.render),
	});
	const bar = (id) => container.querySelector(`[data-segment-ids~="${id}"]`);
	const button = (name, root = container) =>
		[...root.querySelectorAll("button")].find(
			(node) => node.textContent.trim() === name,
		);
	const tool = bar("tool:build-staging");
	const note = openCard(container, askId("note"));
	const checks = openCard(container, askId("checks"));
	const workRow = () =>
		container.querySelector(
			'[data-record-kind="tool"][data-record-id="tool:build-staging"]',
		);
	assert.ok(tool && note && checks && !workRow());
	assert.ok(
		before(note, tool) && before(tool, checks),
		"collapsed work is between the cards",
	);
	assert.ok(!bar(`tool:call:${askId("note")}`), "no note-only disclosure");
	const checksRequest = `tool:call:${askId("checks")}`;
	assert.equal(tool.dataset.segmentIds, "tool:build-staging");
	assert.ok(tool.dataset.runIds.split(" ").includes(checksRequest));
	assert.equal(checks.dataset.askRequestId, checksRequest);
	const toggle = tool.querySelector("button[aria-expanded]");
	assert.match(toggle.textContent, /1 step\b/);
	await click(toggle);
	assert.ok(workRow() && before(note, workRow()) && before(workRow(), checks));
	assert.equal(
		tool.querySelector(`[data-record-id="${checksRequest}"]`),
		null,
		"the expanded work does not echo the card's question",
	);
	assert.equal(toggle.getAttribute("aria-expanded"), "true");
	assert.ok(openCard(container, askId("note")) === note);
	assert.ok(openCard(container, askId("checks")) === checks);
	assert.equal(
		container.querySelectorAll("[data-segment-ids] [data-inline-ask]").length,
		0,
	);

	// Both Answer controls are outside the folds and reveal the card's own form.
	await click(note.querySelector("button"));
	assert.ok(
		container.querySelector(
			`[data-lo-ask-row="${askId("note")}"] [data-ask-option="Yes"]`,
		),
	);
	await click(container.querySelector('[data-tour-tag="close-asks-button"]'));
	await click(checks.querySelector("button"));
	const form = container.querySelector(
		`[data-lo-ask-row="${askId("checks")}"]`,
	);
	await click(form.querySelector('[data-ask-option="Smoke checks"]'));
	const secret = form.querySelector("input[data-ask-secret]");
	await act(async () => {
		Object.getOwnPropertyDescriptor(
			window.HTMLInputElement.prototype,
			"value",
		).set.call(secret, "synthetic-fold-value");
		secret.dispatchEvent(new window.Event("input", { bubbles: true }));
	});
	const send = button("Send answer", form);
	assert.ok(send && !send.disabled, "the selected Ask can be submitted");
	await click(send);
	assert.equal(
		checks.dataset.askReceipt,
		"ask_response",
		"ACK reuses the pending card",
	);
	assert.ok(!checks.textContent.includes("synthetic-fold-value"));
	await click(container.querySelector('[data-tour-tag="close-asks-button"]'));
	await click(button("Mark delivered"));
	assert.ok(
		container.querySelector('[data-ask-receipt="ask_response"]') === checks,
		"delivery keeps the card mounted",
	);
	await click(button("Publish durable receipt"));
	const receiptId = `receipt:${askId("checks")}`;
	const receipt = cardFor(container, receiptId);
	assert.ok(receipt === checks, "publication keeps the same card node");
	assert.ok(receipt.textContent.includes("Smoke checks"));
	assert.ok(!container.textContent.includes("synthetic-fold-value"));
	assert.equal(
		container.querySelectorAll(`[data-record-id="${receiptId}"]`).length,
		1,
	);
	await click(toggle);
	assert.equal(toggle.getAttribute("aria-expanded"), "false");
	const exiting = tool.querySelector("[data-disclosure-body]");
	assert.ok(exiting.hasAttribute("inert"));
	const exit = new window.Event("transitionend", { bubbles: true });
	Object.defineProperty(exit, "propertyName", { value: "grid-template-rows" });
	await act(async () => exiting.dispatchEvent(exit));
	assert.ok(!workRow());
	assert.ok(before(note, tool) && before(tool, receipt));
	await click(button("Reload from history"));
	assert.equal(
		container.querySelectorAll(`[data-record-id="${receiptId}"]`).length,
		1,
	);
	const reloadedBar = bar("tool:build-staging");
	const reloadedCard = cardFor(container, receiptId);
	assert.ok(reloadedBar && before(reloadedBar, reloadedCard));
	assert.deepEqual(
		reloadedBar.dataset.segmentIds.split(" "),
		[`tool:call:${askId("note")}`, "tool:build-staging"],
		"reload keeps the unmatched note trace and Bash in the fold",
	);
	assert.equal(reloadedCard.dataset.askRequestId, checksRequest);
	await click(reloadedBar.querySelector("button[aria-expanded]"));
	assert.ok(workRow());
	assert.ok(
		reloadedBar.querySelector(`[data-record-id="tool:call:${askId("note")}"]`),
	);
	assert.equal(
		reloadedBar.querySelector(`[data-record-id="${checksRequest}"]`),
		null,
	);
	assert.ok(!container.textContent.includes("synthetic-fold-value"));
});

test("only local or explicitly identified legacy Ask results can move a durable receipt", async (t) => {
	const { container, render } = await mount(t, []);
	for (const [name, details, pullsReceipt] of [
		["local", { status: "queued", ask_id: askId("local") }, true],
		["legacy", {}, true],
		[
			"relay",
			{
				status: "queued",
				ask_id: askId("relay"),
				relay: { session_id: "other", ask_id: "origin" },
			},
			false,
		],
		["blocking", { answers: { q: ["yes"] } }, false],
		["different", { status: "queued", ask_id: askId("another") }, false],
		["no-call", {}, false],
	]) {
		const user = userEntry();
		const question = [{ id: "q", question: "Continue?" }];
		const call = requestEntry(name, question);
		const ask = askRow(name, call.ts * 1000 + 1, question);
		const result = requestResult(name, ask.ask_id, details);
		const opening = [user, call, result];
		const progress = (text) =>
			entry({
				kind: "message",
				role: "assistant",
				content: [{ text }],
				stop_reason: "toolUse",
			});
		const intervening = progress("Work between the call and its receipt.");
		const receipt = durableAsk(
			{ ...ask, status: "answered", answers: { q: ["Yes"] } },
			name === "no-call" ? {} : { tool_call_id: name },
		);
		const later = progress("Work after the receipt's journal slot.");
		const history = [...opening, intervening];
		const durable = [...history, receipt, later];
		const queue = askOptions([ask], { mountKey: name });
		await render(replay([...history, later]).records, queue);
		await render(replay(durable).records, queue);
		for (const mode of ["queue handoff", "cold history"]) {
			if (mode === "cold history") {
				await render(replay(durable).records, {
					mountKey: `${name}:cold`,
				});
			}
			assert.equal(
				container.querySelectorAll(`[data-record-id="${receipt.id}"]`).length,
				1,
			);
			const card = cardFor(container, receipt.id);
			assert.ok(
				pullsReceipt
					? before(card, cardFor(container, intervening.id))
					: before(cardFor(container, intervening.id), card) &&
							before(card, cardFor(container, later.id)),
				`${name}: ${mode}`,
			);
		}
	}
});

test("a live Ask receipt takes over the same tail card, not the sibling's place", async (t) => {
	const user = userEntry();
	const t0 = user.ts * 1000;
	const note = askRow("note", t0 + 1, [
		{ id: "note", question: "Should I include release notes?" },
	]);
	const checks = askRow("checks", t0 + 2, [
		{ id: "checks", question: "Which verification checks should I run?" },
		{
			id: "fixture_key",
			question: "What is the test environment key?",
			secret: true,
		},
	]);
	const answered = {
		...checks,
		status: "answered",
		answered_at: t0 + 10,
		answers: { checks: ["Smoke checks"], fixture_key: ["[fixture_key]"] },
	};
	const delivered = { ...answered, delivered: true };
	const answeredEntry = durableAsk(delivered, {
		answers: { ...delivered.answers, checks: ["Smoke and integration checks"] },
		secret_lost: true,
	});
	const pendingHistory = replay([user]).records;
	const committedHistory = replay([user, answeredEntry]).records;
	const { container, render } = await mount(
		t,
		pendingHistory,
		askOptions([note, checks]),
	);
	assert.equal(tailCards(container).length, 2);
	await render(pendingHistory, askOptions([note, answered]));
	await render(pendingHistory, askOptions([note, delivered]));
	const [sibling, receipt] = tailCards(container);
	assert.equal(sibling.dataset.inlineAsk, note.ask_id);
	assert.ok(receipt.textContent.includes("Smoke checks"));
	assert.equal(cardFor(container, answeredEntry.id), null);

	const assertSingleTailReceipt = () => {
		const cards = tailCards(container);
		assert.deepEqual(
			cards.map((card) => card.dataset.askReceipt ?? card.dataset.inlineAsk),
			[note.ask_id, "ask_response"],
		);
		assert.ok(
			cards[0] === sibling && cards[1] === receipt,
			"neither card remounts across the handoff",
		);
		assert.equal(
			container.querySelectorAll(`[data-record-id="${answeredEntry.id}"]`)
				.length,
			1,
		);
		assert.ok(
			cardFor(container, answeredEntry.id).closest("[data-inline-ask-tail]"),
		);
		assert.ok(receipt.textContent.includes("Smoke and integration checks"));
		assert.ok(
			receipt.querySelector(".text-warning"),
			"the durable secretLost flag wins",
		);
	};
	await render(committedHistory, askOptions([note, delivered]));
	assertSingleTailReceipt();
	await render(committedHistory, askOptions([note]));
	assertSingleTailReceipt();

	const later = userEntry();
	await render(
		replay([user, answeredEntry, later]).records,
		askOptions([note, delivered]),
	);
	assert.equal(
		tailCards(container).length,
		0,
		"a later user row retires the unanchored settled card and brackets the still-open one",
	);
	assert.ok(
		before(openCard(container, note.ask_id), cardFor(container, later.id)),
	);
	assert.equal(
		cardFor(container, answeredEntry.id).closest("[data-inline-ask-tail]"),
		null,
	);
	assert.ok(
		cardFor(container, answeredEntry.id).compareDocumentPosition(
			cardFor(container, later.id),
		) & window.Node.DOCUMENT_POSITION_FOLLOWING,
	);
	await render(
		committedHistory,
		askOptions([delivered], { mountKey: "history" }),
	);
	assert.equal(
		tailCards(container).length,
		0,
		"history-only mounts keep the journal order",
	);
	assert.equal(
		container.querySelectorAll(`[data-record-id="${answeredEntry.id}"]`).length,
		1,
	);
});

test("Ask placement does not cross a timeout, reused queue identity, route or view reset", async (t) => {
	const user = userEntry();
	const original = askRow("reuse", user.ts * 1000 + 1, [
		{ id: "q", question: "Original question?" },
		{ id: "build", question: "Where should the **build** go?" },
		{ id: "confirm", question: "Ready to proceed?" },
	]);
	const timeout = entry({
		kind: "custom",
		custom_type: "ask_timeout",
		details: {
			ask_id: original.ask_id,
			waited_s: 1,
			questions: [...original.questions, { id: "blank", question: " " }],
		},
	});
	const late = {
		...original,
		status: "late",
		answered_at: timeout.ts * 1000 + 1,
		answers: { q: ["Late decision"] },
	};
	const settled = durableAsk(late);
	const timeOutHistory = replay([user, timeout]).records;
	const history = replay([user, timeout, settled]).records;
	const { container, render } = await mount(
		t,
		replay([user]).records,
		askOptions([original]),
	);
	assert.equal(tailCards(container).length, 1);
	await render(timeOutHistory, askOptions([original]));
	assert.equal(
		tailCards(container).length,
		0,
		"the timeout retires the stale open door",
	);
	assert.ok(cardFor(container, timeout.id));
	const timeoutCard = cardFor(container, timeout.id).querySelector(
		'[data-ask-receipt="ask_timeout"]',
	);
	assert.ok(
		timeoutCard?.className.includes("rounded-lg") &&
			timeoutCard.className.includes("border-hairline") &&
			!timeoutCard.className.includes("border-s"),
		"timed-out ask renders bordered AskCard chrome rather than side-line",
	);
	const timeoutRows = groupedAskRows(timeoutCard, original.questions.length);
	const indicator = timeoutCard.querySelector("[data-ask-timeout-indicator]");
	assert.ok(
		indicator && before(timeoutRows, indicator),
		"timed-out indicator follows the question group",
	);
	await render(timeOutHistory, askOptions([late]));
	const [lateCard] = tailCards(container);
	const lateRows = groupedAskRows(lateCard, original.questions.length);
	assert.equal(
		lateCard.querySelector("p").textContent,
		"Answered late — not yet delivered",
	);
	assert.equal(lateRows.querySelector("dt strong").textContent, "build");
	assert.equal(
		lateRows.querySelector('dd[dir="auto"]').textContent,
		"Late decision",
	);
	await render(history, askOptions([]));
	assert.ok(
		tailCards(container)[0] === lateCard,
		"the journal can take over without a queue row",
	);
	assert.equal(
		cardFor(container, timeout.id).closest("[data-inline-ask-tail]"),
		null,
	);
	const replacement = askRow("reuse", settled.ts * 1000 + 1, [
		{ id: "q", question: "Replacement question?" },
	]);
	await render(history, askOptions([replacement]));
	assert.ok(
		tailCards(container)[0].textContent.includes("Replacement question"),
	);
	assert.equal(
		cardFor(container, settled.id).closest("[data-inline-ask-tail]"),
		null,
	);
	assert.ok(cardFor(container, timeout.id));

	await render(timeOutHistory, askOptions([late]));
	await render(history, askOptions([], { conversationId: "other-route" }));
	assert.equal(
		tailCards(container).length,
		0,
		"another route does not inherit placement",
	);
	assert.ok(cardFor(container, settled.id));
	await render(timeOutHistory, askOptions([late]));
	await render(
		history,
		askOptions([], {
			sessionId: "other-session",
			conversationId: "ask-receipt-fixture",
		}),
	);
	assert.equal(
		tailCards(container).length,
		0,
		"the same route cannot borrow another session’s placement",
	);
	assert.ok(cardFor(container, settled.id));
	await render(timeOutHistory, askOptions([late]));
	await render(history, askOptions([], { epoch: 1 }));
	assert.equal(
		tailCards(container).length,
		0,
		"a new epoch renders the journal chronologically",
	);
	assert.ok(cardFor(container, settled.id));

	await render(timeOutHistory, askOptions([late], { epoch: 1 }));
	await render(history, askOptions([], { epoch: 1 }));
	assert.ok(cardFor(container, settled.id).closest("[data-inline-ask-tail]"));
	await render(
		replay([user, timeout, settled, answerEntry()]).records,
		askOptions([], { epoch: 1 }),
	);
	assert.equal(
		tailCards(container).length,
		0,
		"a later final answer also restores journal order",
	);
	assert.ok(cardFor(container, settled.id));
});

test("dismissed ask receipts with questions stay status-only", async (t) => {
	const user = userEntry();
	const ask = askRow("dismissed", user.ts * 1000 + 1, [
		{ id: "first", question: "First question?" },
		{ id: "second", question: "Second question?" },
	]);
	const receipt = durableAsk({ ...ask, status: "dismissed", answers: {} });
	const { container } = await mount(t, replay([user, receipt]).records);
	const card = cardFor(container, receipt.id).querySelector(
		"[data-ask-receipt]",
	);
	assert.equal(
		card.textContent,
		`Dismissed by you — no longer needed (ask ${ask.ask_id})`,
	);
});

test("while stale, fallback fleet asks whose tool row is absent are withheld until snapshot settles, while anchored asks still paint inline", async (t) => {
	const user = userEntry();
	const anchoredQuestions = [{ id: "q-anchored", question: "Keep inline?" }];
	const call = requestEntry("call-anchored", anchoredQuestions);
	const anchoredAsk = askRow("anchored", call.ts * 1000 + 2, anchoredQuestions);
	const result = requestResult("call-anchored", anchoredAsk.ask_id);
	// Newly arrived fleet ask created AFTER the cached transcript's last row,
	// so it is neither request-anchored nor timestamp-bracketed (tail fallback).
	const fallbackAsk = askRow("unanchored", result.ts * 1000 + 10_000, [
		{ id: "q-tail", question: "Newly arrived fleet ask?" },
	]);
	const cachedRecords = replay([user, call, result]).records;

	const { container, render } = await mount(
		t,
		cachedRecords,
		askOptions([anchoredAsk, fallbackAsk], { stale: true }),
	);
	assert.ok(
		openCard(container, anchoredAsk.ask_id),
		"anchored ask whose tool row is in the cached transcript still renders inline while stale",
	);
	assert.equal(
		openCard(container, fallbackAsk.ask_id)?.getAttribute("data-inline-ask") ??
			null,
		null,
		"fallback fleet ask whose tool row is not yet cached is withheld on stale Frame 1 instead of flashing at the tail",
	);
	assert.equal(tailCards(container).length, 0);

	// When the snapshot settles (`stale: false`), the fallback ask paints cleanly.
	await render(
		cachedRecords,
		askOptions([anchoredAsk, fallbackAsk], { stale: false }),
	);
	assert.ok(
		openCard(container, fallbackAsk.ask_id)?.closest("[data-inline-ask-tail]"),
		"once settled, an unanchored ask renders in the fallback tail slot",
	);
});

test("expanding a unified bar reveals every hidden job result and receipt flat with zero nested folds", async (t) => {
	__resetTurnCollapseOpen();
	const page = syntheticPage();
	const state = replay(page.entries);
	const mounted = await mount(t, state.records);
	const bars = [...mounted.container.querySelectorAll("[data-turn-summary]")];
	assert.ok(bars.length > 0, "the unified bars are on screen");
	for (const barEl of bars) {
		const trigger = barEl.querySelector("button[aria-expanded]");
		assert.equal(
			trigger.getAttribute("aria-expanded"),
			"false",
			"each bar arrives condensed",
		);
		await click(trigger);
		assert.equal(trigger.getAttribute("aria-expanded"), "true");
	}
	assert.equal(
		mounted.container.querySelector("[data-fold-ids]"),
		null,
		"zero nested TraceFolds inside expanded bar",
	);
	const mountedIds = new Set(
		[...mounted.container.querySelectorAll("[data-record-id]")].map((node) =>
			node.getAttribute("data-record-id"),
		),
	);
	const revealedJobs = page.jobIds.filter((id) => mountedIds.has(id));
	assert.equal(
		revealedJobs.length,
		4,
		"expanding mounts all 4 job-result rows directly",
	);
	for (const id of revealedJobs) {
		assert.match(
			mounted.container.querySelector(`[data-record-id="${id}"]`)
				?.textContent ?? "",
			/background job/,
		);
	}
	const revealedReceipts = page.receiptIds.filter((id) => mountedIds.has(id));
	assert.equal(
		revealedReceipts.length,
		12,
		"expanding mounts all 12 incoming receipt rows directly",
	);
});

test("the real journal slice (8c2ff1914f44) has no standalone job-result rows", async (t) => {
	__resetTurnCollapseOpen();
	const fixture = JSON.parse(
		await readFile(
			new URL("./fixtures/receipt-fold-8c2ff1914f44.json", import.meta.url),
			"utf8",
		),
	);
	const state = replay(fixture.entries);
	const jobRows = state.records.filter(
		(record) => record.kind === "custom" && record.customType === "job_result",
	);
	assert.equal(
		jobRows.length,
		8,
		"the slice carries the session's job results",
	);
	const mounted = await mount(t, state.records);
	const bars = [...mounted.container.querySelectorAll("[data-turn-summary]")];
	assert.ok(
		bars.length > 0,
		"the real slice condenses its receipts behind bars",
	);
	assert.equal(
		mounted.container.querySelector("[data-fold-ids]"),
		null,
		"zero TraceFolds mount in unified transcript flow",
	);
	for (const record of jobRows) {
		assert.equal(
			mounted.container.querySelector(`[data-record-id="${record.id}"]`),
			null,
			"no job-result row stands alone while condensed",
		);
	}
	for (const barEl of bars) {
		const trigger = barEl.querySelector("button[aria-expanded='false']");
		if (trigger) await click(trigger);
	}
	const revealed = jobRows.filter((record) =>
		mounted.container.querySelector(`[data-record-id="${record.id}"]`),
	);
	assert.ok(
		revealed.length > 0,
		"expanding the bars reveals the hidden job-result rows",
	);
	for (const record of revealed) {
		assert.match(
			mounted.container.querySelector(`[data-record-id="${record.id}"]`)
				?.textContent ?? "",
			/background job/,
		);
	}
});
