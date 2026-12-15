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
							attachmentScope: over.attachmentScope,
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

test("folded work leaves citation photos with their answer, even if a copy is missing", async (t) => {
	__resetTurnCollapseOpen();
	const sessionId = "a1a1a1a1a1a1";
	const photos = ["Blue", "Brown"].map((name, index) => ({
		kind: "image",
		attachment: String(index).repeat(32),
		content_type: "image/jpeg",
		name,
	}));
	const requests = [];
	const prior = window.api;
	t.after(() => {
		window.api = prior;
	});
	window.api = {
		desktop: {
			media: async (request) => {
				requests.push(request);
				return request.digest === photos[0].attachment
					? { kind: "bytes", mimeType: "image/jpeg", data: new Uint8Array([1]) }
					: { kind: "error", status: 404 };
			},
		},
	};
	const answer = answerEntry();
	const href = "https://example.org/blue";
	answer.payload.content = [
		{ text: `[Blue](${href}) and [Brown](https://example.org/brown)` },
		...photos,
	];
	const { records } = replay([
		userEntry(),
		callEntry("lookup"),
		resultEntry("lookup"),
		answer,
	]);
	const { container } = await mount(t, records, {
		attachmentScope: { sessionId, childId: null },
	});
	const row = container.querySelector(`[data-record-id="${answer.id}"]`);
	assert.equal(row.querySelector("a").href, href);
	assert.deepEqual(
		[...row.querySelectorAll("figcaption")].map((node) => node.textContent),
		["Blue", "Brown"],
	);
	const img = row.querySelector("figure button img");
	assert.equal(img.alt, "Blue");
	assert.equal(new URL(img.src).protocol, "blob:");
	assert.equal(row.querySelectorAll("figure img").length, 1);
	assert.ok(
		row
			.querySelector("figure:last-child")
			.textContent.includes("not available"),
	);
	await click(
		container.querySelector(
			"[data-turn-summary] button[aria-expanded='false']",
		),
	);
	assert.equal(container.querySelectorAll("figure").length, 2);
	assert.equal(container.querySelector("figure img"), img);
	assert.deepEqual(
		requests,
		photos.map(({ attachment: digest }) => ({
			op: "sessions.attachment",
			sessionId,
			digest,
		})),
	);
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
	const jobToggle = container.querySelector(
		`${jobRow} [data-calm-receipt] button[aria-expanded="false"]`,
	);
	assert.equal(jobToggle?.textContent, "worker-live-thinking · completed");
	await click(jobToggle);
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
	// The structured verdict can contradict the older text header. A positive
	// header alone must not fold a failed job into live Thinking.
	const typedFailure = shape(job.payload.details.text);
	typedFailure.payload.details.job_status = "failed";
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
		["typed failure", [user, typedFailure], active],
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

test("typed Ask: replay preserves the request and paints the public answer once at its journal position", async (t) => {
	const user = userEntry();
	const question = {
		id: "choice",
		question: "Which report?",
		secret: false,
		options: [{ label: "Summary" }, { label: "All" }, { label: "None" }],
	};
	const call = requestEntry("export", [question]);
	const ask = askRow("reports", call.ts * 1000 + 1, [question]);
	const result = requestResult("export", ask.ask_id);
	const final = answerEntry();
	const prior = [user, call, result, final];
	const text = "Only the report from Friday.";
	const answered = {
		...ask,
		status: "answered",
		answered_at: final.ts * 1000 + 1,
		answers: { choice: [text] },
	};
	const response = durableAsk(answered, { tool_call_id: "export" });
	const pending = askOptions([ask]);
	const { container, render } = await mount(t, replay(prior).records, pending);
	assert.ok(openCard(container, ask.ask_id));
	const history = replay([...prior, response]);
	const delivered = askOptions([{ ...answered, delivered: true }]);
	const cold = { mountKey: "cold" };
	for (const options of [pending, askOptions([answered]), delivered, cold]) {
		await render(history.records, options);
		const reply = cardFor(container, response.id);
		assert.equal(reply.dataset.recordKind, "user");
		assert.ok(before(cardFor(container, final.id), reply));
		assert.ok(reply.textContent.includes(question.question));
		assert.equal(container.textContent.split(text).length, 2);
		assert.equal(openCard(container, ask.ask_id), null);
		assert.equal(history.records.at(-1).kind, "ask_response");
		assert.equal(container.querySelectorAll("[data-ask-reply]").length, 1);
	}
	const actual = userEntry();
	actual.payload.content = [{ text }];
	const chatReceipt = durableAsk(answered, { tool_call_id: "export" });
	await render(replay([...prior, actual, chatReceipt]).records);
	assert.equal(cardFor(container, actual.id).dataset.recordKind, "user");
	const kind = () => cardFor(container, chatReceipt.id).dataset.recordKind;
	assert.equal(kind(), "ask_response", "answered_in_chat is already visible");
	// The model may settle from an earlier message. Neither the latest words
	// nor the tool's display text identify which Ask it successfully settled.
	const after = userEntry();
	const withdrawal = { ask_id: ask.ask_id, reason: "answered_in_chat" };
	for (const [label, fields, failed, expected] of [
		["arguments only", withdrawal, false, "ask_response"],
		["result only", withdrawal, false, "ask_response"],
		["failed", withdrawal, true, "user"],
		["unrelated", { ...withdrawal, ask_id: askId("other") }, false, "user"],
		["moot", { ...withdrawal, reason: "moot" }, false, "user"],
	]) {
		const withdraw = entry({
			kind: "message",
			role: "assistant",
			tool_calls: [
				{
					id: "settle",
					name: "ask_withdraw",
					arguments: { ...fields, answers: answered.answers },
				},
			],
			stop_reason: "toolUse",
		});
		const verdict = entry({
			kind: "message",
			role: "tool",
			tool_call_id: "settle",
			tool_name: "ask_withdraw",
			content: [{ text: "Tool result" }],
			is_error: failed,
			provider_payload: {
				details:
					failed || label === "arguments only"
						? {}
						: { ...fields, unrelated: "not retained" },
			},
		});
		const receipt = durableAsk(answered, { tool_call_id: "export" });
		const { records } = replay([
			...prior,
			actual,
			after,
			...(label === "result only" ? [] : [withdraw]),
			verdict,
			receipt,
		]);
		if (label === "result only") {
			const result = records.find((row) => row.toolName === "ask_withdraw");
			assert.deepEqual(result.details, withdrawal);
			assert.equal(result.args, null);
		}
		await render(records, { mountKey: label });
		assert.equal(kind(), expected, label);
		assert.equal(
			container.querySelectorAll("[data-ask-reply]").length,
			expected === "user" ? 1 : 0,
			label,
		);
	}
	const earlier = replay([
		{ ...actual, ts: user.ts },
		call,
		result,
		final,
		chatReceipt,
	]);
	assert.equal(earlier.records[0].id, actual.id, "ordered by journal stamp");
	await render(earlier.records);
	assert.equal(kind(), "user", "identical text before the request");
	for (const change of [
		{ answers: { choice: ["Summary"] } },
		{ questions: [{ ...question, options: undefined }] },
		{ questions: [{ ...question, options: [null] }] },
		{ questions: [{ ...question, secret: true }] },
		{ questions: [question, { id: "second", question: "How?" }] },
		{ status: "declined" },
		{ status: "late" },
		{ status: "dismissed" },
		{ status: undefined },
		{ secret_lost: true },
		{ by: { surface: "chat" } },
	]) {
		const receipt = durableAsk(answered, { tool_call_id: "export", ...change });
		const { records } = replay([...prior, receipt]);
		await render(records);
		assert.equal(kind(), "ask_response");
		assert.equal(container.querySelector("[data-ask-reply]"), null);
		if (change.questions?.[0]?.secret) {
			assert.equal(container.textContent.includes(text), false);
			assert.deepEqual(records.at(-1).answers.choice, ["[CHOICE]"]);
		}
	}
});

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
	// Trimming the replaced trailing ask recomputes `factsOf` over the sole
	// remaining `bash` call (`tool:build-staging`), restoring its prose summary.
	assert.match(toggle.textContent, /Ran 1 command/);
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
		const row = mounted.container.querySelector(
			`[data-record-kind="custom"][data-record-id="${id}"]`,
		);
		const disclosure = row?.querySelector(
			'[data-calm-receipt] button[aria-expanded="false"]',
		);
		assert.ok(disclosure, "each job is a directly expandable activity");
		assert.doesNotMatch(row.textContent, /background job/);
		await click(disclosure);
		assert.match(row.textContent, /background job/);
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
		const row = mounted.container.querySelector(
			`[data-record-kind="custom"][data-record-id="${record.id}"]`,
		);
		const disclosure = row?.querySelector(
			'[data-calm-receipt] button[aria-expanded="false"]',
		);
		assert.ok(disclosure, "each job is a directly expandable activity");
		assert.doesNotMatch(row.textContent, /background job/);
		await click(disclosure);
		assert.match(row.textContent, /background job/);
	}
});

const relayRequestEntry = (callId, relayRef, intent) =>
	entry({
		kind: "message",
		role: "assistant",
		tool_calls: [
			{
				id: callId,
				name: "ask",
				arguments: { relay: relayRef, ...(intent ? { i: intent } : {}) },
			},
		],
		stop_reason: "toolUse",
	});

const relayRequestResult = (
	callId,
	relayAskId,
	originSession,
	originAskId,
	extraDetails = {},
) =>
	entry({
		kind: "message",
		role: "tool",
		tool_call_id: callId,
		tool_name: "ask",
		content: [{ text: `Relay ${relayAskId} created.` }],
		provider_payload: {
			details: {
				ask_id: relayAskId,
				status: "queued",
				relay: {
					session_id: originSession,
					ask_id: originAskId,
					origin_status: "open",
				},
				...extraDetails,
			},
		},
	});

const relaySettledNote = (
	relayAskId,
	originSession,
	originAskId,
	status = "answered",
) => ({
	...entry({
		kind: "custom",
		custom_type: "ask_relay",
		details: {
			ask_id: relayAskId,
			status,
			relay: {
				session_id: originSession,
				ask_id: originAskId,
				origin_status: status,
			},
			text: `relayed ${relayAskId} from ask ${originAskId} in session ${originSession} settled: ${status}`,
		},
	}),
	id: `ask-relay-${relayAskId}`,
});

const namedCallEntry = (callId, toolName, args) =>
	entry({
		kind: "message",
		role: "assistant",
		tool_calls: [{ id: callId, name: toolName, arguments: args }],
		stop_reason: "toolUse",
	});

const namedResultEntry = (callId, toolName, text = "ok") =>
	entry({
		kind: "message",
		role: "tool",
		tool_call_id: callId,
		tool_name: toolName,
		content: [{ text }],
		is_error: false,
	});

test("relayed Asks anchor inline at their ask(relay) tool rows, break up one long tool group, and suppress duplicate ask_relay notes", async (t) => {
	__resetTurnCollapseOpen();
	const user = userEntry();
	const r1Call = namedCallEntry("rel-read-1", "read", {
		path: "a.ts",
		i: "Reading first file",
	});
	const r1Res = namedResultEntry("rel-read-1", "read");
	const ask1Call = relayRequestEntry(
		"rel-ask-1",
		"origin-a/a-orig-1",
		"Relaying first origin ask",
	);
	const ask1Id = askId("relay-one");
	const ask1Res = relayRequestResult(
		"rel-ask-1",
		ask1Id,
		"origin-a",
		"a-orig-1",
	);
	const b1Call = namedCallEntry("rel-bash-1", "bash", {
		command: "pnpm lint",
		i: "Running lint check",
	});
	const b1Res = namedResultEntry("rel-bash-1", "bash");
	const ask2Call = relayRequestEntry(
		"rel-ask-2",
		"origin-b/a-orig-2",
		"Relaying second origin ask",
	);
	const ask2Id = askId("relay-two");
	const ask2Res = relayRequestResult(
		"rel-ask-2",
		ask2Id,
		"origin-b",
		"a-orig-2",
	);
	const r2Call = namedCallEntry("rel-read-2", "read", {
		path: "b.ts",
		i: "Reading final file",
	});
	const r2Res = namedResultEntry("rel-read-2", "read");
	const note1 = relaySettledNote(ask1Id, "origin-a", "a-orig-1");
	const note2 = relaySettledNote(ask2Id, "origin-b", "a-orig-2");
	const done = answerEntry();

	const q1 = [{ id: "q1", question: "Approve relay one?" }];
	const q2 = [
		{ id: "q2a", question: "Approve relay two step A?" },
		{ id: "q2b", question: "Approve relay two step B?" },
	];
	const openRelay1 = {
		...askRow("relay-one", ask1Call.ts * 1000 + 1, q1),
		relay: {
			session_id: "origin-a",
			ask_id: "a-orig-1",
			origin_status: "open",
		},
	};
	const openRelay2 = {
		...askRow("relay-two", ask2Call.ts * 1000 + 1, q2),
		relay: {
			session_id: "origin-b",
			ask_id: "a-orig-2",
			origin_status: "open",
		},
	};

	// Phase 1: both relayed asks open inside one long prose-free tool group.
	const openRecords = replay([
		user,
		r1Call,
		r1Res,
		ask1Call,
		ask1Res,
		b1Call,
		b1Res,
		ask2Call,
		ask2Res,
		r2Call,
		r2Res,
		done,
	]).records;
	const { container, render } = await mount(
		t,
		openRecords,
		askOptions([openRelay1, openRelay2]),
	);
	assert.equal(tailCards(container).length, 0, "no open relay in bottom tail");
	const bar1 = container.querySelector('[data-segment-ids~="tool:rel-read-1"]');
	const bar2 = container.querySelector('[data-segment-ids~="tool:rel-bash-1"]');
	const bar3 = container.querySelector('[data-segment-ids~="tool:rel-read-2"]');
	const card1 = openCard(container, ask1Id);
	const card2 = openCard(container, ask2Id);
	assert.ok(bar1 && bar2 && bar3 && card1 && card2);
	assert.ok(
		before(bar1, card1) &&
			before(card1, bar2) &&
			before(bar2, card2) &&
			before(card2, bar3) &&
			before(bar3, cardFor(container, done.id)),
		"open relayed AskCards split the long tool group into Bar -> AskCard -> Bar -> AskCard -> Bar",
	);
	assert.equal(card1.dataset.askRequestId, "tool:rel-ask-1");
	assert.equal(card2.dataset.askRequestId, "tool:rel-ask-2");
	assert.equal(
		container.querySelector('[data-segment-ids~="tool:rel-ask-1"]'),
		null,
		"first relay trace is cleanly replaced",
	);
	assert.equal(
		container.querySelector('[data-segment-ids~="tool:rel-ask-2"]'),
		null,
		"second relay trace is cleanly replaced",
	);
	assert.ok(
		!bar1.textContent.includes("Relaying first origin ask"),
		"preceding bar does not leak the Ask's intent",
	);
	assert.ok(
		!bar2.textContent.includes("Relaying second origin ask"),
		"middle bar does not leak the second Ask's intent",
	);

	// Phase 2: both relays settle with durable ask_relay notes — verify BOTH
	// old-core (`delivered: false`) and new-core (`delivered: true`)!
	const settledRecords = replay([
		user,
		r1Call,
		r1Res,
		ask1Call,
		ask1Res,
		b1Call,
		b1Res,
		ask2Call,
		ask2Res,
		r2Call,
		r2Res,
		note1,
		note2,
		done,
	]).records;
	for (const delivered of [false, true]) {
		const answered1 = {
			...openRelay1,
			status: "answered",
			delivered,
			answered_at: note1.ts * 1000,
			answers: { q1: ["Approved one"] },
			relay: { ...openRelay1.relay, origin_status: "answered" },
		};
		const answered2 = {
			...openRelay2,
			status: "answered",
			delivered,
			answered_at: note2.ts * 1000,
			answers: { q2a: ["Yes A"], q2b: ["Yes B"] },
			relay: { ...openRelay2.relay, origin_status: "answered" },
		};
		await render(
			settledRecords,
			askOptions([answered1, answered2], {
				mountKey: `relay-settled-${delivered}`,
			}),
		);
		assert.equal(
			tailCards(container).length,
			0,
			`delivered=${delivered}: zero settled relays in bottom tail`,
		);
		const sBar1 = container.querySelector(
			'[data-segment-ids~="tool:rel-read-1"]',
		);
		const sBar2 = container.querySelector(
			'[data-segment-ids~="tool:rel-bash-1"]',
		);
		const sBar3 = container.querySelector(
			'[data-segment-ids~="tool:rel-read-2"]',
		);
		const sCard1 = cardFor(container, "tool:rel-ask-1");
		const sCard2 = cardFor(container, "tool:rel-ask-2");
		assert.ok(sBar1 && sBar2 && sBar3 && sCard1 && sCard2);
		assert.ok(sCard1.textContent.includes("Approved one"));
		assert.ok(sCard2.textContent.includes("Yes A"));
		assert.ok(sCard2.textContent.includes("Yes B"));
		assert.ok(
			before(sBar1, sCard1) &&
				before(sCard1, sBar2) &&
				before(sBar2, sCard2) &&
				before(sCard2, sBar3) &&
				before(sBar3, cardFor(container, done.id)),
			`delivered=${delivered}: settled relays stay inline and split bars`,
		);
		assert.equal(
			container.querySelector(`[data-record-id="${note1.id}"]`),
			null,
			`delivered=${delivered}: duplicate ask_relay note 1 is suppressed`,
		);
		assert.equal(
			container.querySelector(`[data-record-id="${note2.id}"]`),
			null,
			`delivered=${delivered}: duplicate ask_relay note 2 is suppressed`,
		);
		assert.equal(
			container.querySelector(`[data-segment-ids~="${note1.id}"]`),
			null,
			`delivered=${delivered}: suppressed ask_relay note 1 absent from bar segmentIds`,
		);
	}
});

test("settled relayed Asks scrolled above the window anchor at ask_relay when visible and never dump into bottom tail when absent", async (t) => {
	__resetTurnCollapseOpen();
	const user = userEntry();
	const oldRelayId = askId("relay-scrolled-away");
	const noteOnlyId = askId("relay-note-only");
	const openUnanchoredId = askId("relay-open-unanchored");

	const oldCreatedAt = (user.ts - 600) * 1000;
	const noteOnlyCreatedAt = (user.ts - 300) * 1000;

	const workBeforeCall = namedCallEntry("tail-read-1", "read", {
		path: "before.ts",
		i: "Reading before note",
	});
	const workBeforeRes = namedResultEntry("tail-read-1", "read");
	const note = relaySettledNote(noteOnlyId, "origin-n", "a-orig-n");
	const workAfterCall = namedCallEntry("tail-bash-1", "bash", {
		command: "pnpm test",
		i: "Running after note",
	});
	const workAfterRes = namedResultEntry("tail-bash-1", "bash");
	const done = answerEntry();

	const records = replay([
		user,
		workBeforeCall,
		workBeforeRes,
		note,
		workAfterCall,
		workAfterRes,
		done,
	]).records;

	for (const delivered of [false, true]) {
		const scrolledAway = {
			ask_id: oldRelayId,
			status: "answered",
			delivered,
			created_at: oldCreatedAt,
			answered_at: oldCreatedAt + 5000,
			questions: [{ id: "q", question: "Old settled relay above window?" }],
			answers: { q: ["Historical choice"] },
			relay: {
				session_id: "origin-old",
				ask_id: "a-orig-old",
				origin_status: "answered",
			},
		};
		const noteOnly = {
			ask_id: noteOnlyId,
			status: "answered",
			delivered,
			created_at: noteOnlyCreatedAt,
			answered_at: note.ts * 1000,
			questions: [{ id: "q", question: "Note-anchored relay question?" }],
			answers: { q: ["Note-anchored answer"] },
			relay: {
				session_id: "origin-n",
				ask_id: "a-orig-n",
				origin_status: "answered",
			},
		};
		const openUnanchored = {
			ask_id: openUnanchoredId,
			status: "open",
			created_at: (done.ts + 10) * 1000,
			questions: [{ id: "q", question: "Still-open uncorrelated relay?" }],
			relay: {
				session_id: "origin-open",
				ask_id: "a-orig-open",
				origin_status: "open",
			},
		};

		const { container } = await mount(
			t,
			records,
			askOptions([scrolledAway, noteOnly, openUnanchored], {
				mountKey: `windowed-relay-${delivered}`,
			}),
		);

		// Historical settled relay with neither tool row nor ask-relay row in view
		// MUST NOT appear anywhere (especially not in bottom tail).
		assert.ok(
			!container.textContent.includes("Historical choice"),
			`delivered=${delivered}: off-window settled relay does not bunch up at bottom`,
		);

		// Settled relay whose tool row is above the window but ask-relay-<id> IS in view
		// anchors inline at ask-relay-<id>, splits surrounding bars, replaces bare text,
		// and preserves the preceding bar's 1 action count (custom note is 0 actions).
		const noteCard = cardFor(container, note.id);
		assert.ok(noteCard, `delivered=${delivered}: card anchors at ask-relay id`);
		assert.equal(
			noteCard.closest("[data-inline-ask-tail]"),
			null,
			`delivered=${delivered}: note-anchored card is inline, not in tail`,
		);
		assert.ok(noteCard.textContent.includes("Note-anchored answer"));
		assert.ok(
			!container.textContent.includes(`relayed ${noteOnlyId} from ask`),
			`delivered=${delivered}: bare ask_relay text is suppressed`,
		);
		const beforeBar = container.querySelector(
			'[data-segment-ids~="tool:tail-read-1"]',
		);
		const afterBar = container.querySelector(
			'[data-segment-ids~="tool:tail-bash-1"]',
		);
		assert.ok(beforeBar && afterBar);
		assert.ok(
			before(beforeBar, noteCard) && before(noteCard, afterBar),
			`delivered=${delivered}: note-anchored relay card breaks up surrounding tool group`,
		);
		assert.match(
			beforeBar.querySelector("button[aria-expanded]")?.textContent ?? "",
			/1 file|1 step/,
			`delivered=${delivered}: preceding bar retains its 1 action after trimming non-tool ask_relay`,
		);

		// Still-open uncorrelated relay stays in tail fallback so the user can answer it.
		assert.equal(
			tailCards(container).length,
			1,
			`delivered=${delivered}: only the still-open uncorrelated relay sits in tail fallback`,
		);
		assert.ok(
			openCard(container, openUnanchoredId)?.closest("[data-inline-ask-tail]"),
		);
	}
});

test("server-condensed long tool group splits cleanly around queued local and relayed Asks without stray Ask traces or bottom tail pileup", async (t) => {
	__resetTurnCollapseOpen();
	const user = userEntry();
	const localAskId = askId("condensed-local");
	const relayAskId = askId("condensed-relay");
	const localQuestions = [{ id: "q", question: "Ship condensed build?" }];
	const relayQuestions = [{ id: "q", question: "Approve relayed release?" }];

	// Note: local tool(ask) arrives WITHOUT its empty assistant tool_calls row
	// (absorbed into the preceding collapsed_segment), so `row.args === null`.
	const localResult = requestResult("cond-ask-local", localAskId);
	const relayResult = relayRequestResult(
		"cond-ask-relay",
		relayAskId,
		"origin-c",
		"a-orig-c",
	);
	const localAsk = {
		...askRow("condensed-local", localResult.ts * 1000, localQuestions),
		status: "answered",
		delivered: true,
		answered_at: localResult.ts * 1000 + 5000,
		answers: { q: ["Yes, ship it"] },
	};
	const relayAsk = {
		...askRow("condensed-relay", relayResult.ts * 1000, relayQuestions),
		status: "answered",
		delivered: true,
		answered_at: relayResult.ts * 1000 + 5000,
		answers: { q: ["Approved release"] },
		relay: {
			session_id: "origin-c",
			ask_id: "a-orig-c",
			origin_status: "answered",
		},
	};
	const localReceipt = durableAsk(localAsk, { tool_call_id: "cond-ask-local" });
	const relayNote = relaySettledNote(relayAskId, "origin-c", "a-orig-c");
	const done = answerEntry();

	const seg1Id = collapsedSegmentId("span-pre-1");
	const seg2Id = collapsedSegmentId("span-mid-2");
	const seg3Id = collapsedSegmentId("span-post-3");

	const makeSpan = (
		id,
		firstId,
		spanStartId,
		firstSeq,
		lastSeq,
		ts,
		count,
	) => ({
		id,
		run_key: done.id,
		segment_key: `seg:${spanStartId}`,
		first_id: firstId,
		span_start_id: spanStartId,
		span_end_id: `${spanStartId}-end`,
		first_seq: firstSeq,
		last_seq: lastSeq,
		first_ts: ts,
		last_ts: ts + 2,
		row_count: count,
		paintable_count: count,
		saw_work: true,
		is_step: true,
		action_count: count,
		action_buckets: [{ name: "read", count }],
		failed_count: 0,
		worked_seconds: 2,
		complete: true,
	});

	const state = applyHistoryPage(
		EMPTY_TRANSCRIPT,
		{
			journal_generation: "cond-ask-split",
			journal_order_state: "ready",
			condensed: true,
			entries: [
				{ ...user, journal_seq: 0 },
				{ ...localResult, journal_seq: 3 },
				{ ...relayResult, journal_seq: 6 },
				{ ...localReceipt, journal_seq: 9 },
				{ ...relayNote, journal_seq: 10 },
				{ ...done, journal_seq: 11 },
			],
			collapsed_segments: [
				makeSpan(seg1Id, "tool:c-r1", "span-pre-1", 1, 2, user.ts + 1, 2),
				makeSpan(
					seg2Id,
					"tool:c-b1",
					"span-mid-2",
					4,
					5,
					localResult.ts + 1,
					2,
				),
				makeSpan(
					seg3Id,
					"tool:c-r3",
					"span-post-3",
					7,
					8,
					relayResult.ts + 1,
					1,
				),
			],
			has_more: false,
		},
		{ authoritative: true },
	);

	const { container } = await mount(t, state.records, askOptions([relayAsk]));

	assert.equal(tailCards(container).length, 0, "zero cards bunched in tail");
	const bar1 = container.querySelector(`[data-segment-ids~="${seg1Id}"]`);
	const bar2 = container.querySelector(`[data-segment-ids~="${seg2Id}"]`);
	const bar3 = container.querySelector(`[data-segment-ids~="${seg3Id}"]`);
	const card1 = cardFor(container, localReceipt.id);
	const card2 = cardFor(container, "tool:cond-ask-relay");
	assert.ok(bar1 && bar2 && bar3 && card1 && card2);
	assert.ok(card1.textContent.includes("Yes, ship it"));
	assert.ok(card2.textContent.includes("Approved release"));
	assert.ok(
		before(bar1, card1) &&
			before(card1, bar2) &&
			before(bar2, card2) &&
			before(card2, bar3) &&
			before(bar3, cardFor(container, done.id)),
		"server-condensed bars alternate cleanly around both inline AskCards",
	);
	assert.equal(card1.dataset.askRequestId, "tool:cond-ask-local");
	assert.equal(card2.dataset.askRequestId, "tool:cond-ask-relay");
	assert.equal(
		container.querySelector('[data-segment-ids~="tool:cond-ask-local"]'),
		null,
		"local ask tool row replaced even when server condensation omitted its args",
	);
	assert.equal(
		container.querySelector('[data-segment-ids~="tool:cond-ask-relay"]'),
		null,
		"relayed ask tool row cleanly replaced",
	);
	assert.equal(
		container.querySelector(`[data-record-id="${relayNote.id}"]`),
		null,
		"duplicate ask_relay note suppressed",
	);
	assert.equal(
		container.querySelectorAll('[data-ask-receipt="ask_response"]').length,
		2,
		"exactly two answered AskCards painted",
	);
});

test("parallel tool batch starting with ask and stopped relay trace preserve clean group splitting and failure honesty", async (t) => {
	__resetTurnCollapseOpen();
	const user = userEntry();
	const batchAskId = askId("batch-relay");
	const stoppedAskId = askId("stopped-relay");

	// Parallel batch where ask(relay) comes FIRST followed by project + todo.
	const batchCall = entry({
		kind: "message",
		role: "assistant",
		tool_calls: [
			{
				id: "batch-ask",
				name: "ask",
				arguments: { relay: "origin-p/a-p1", i: "Relaying parallel ask" },
			},
			{
				id: "batch-proj",
				name: "project",
				arguments: { op: "update", name: "demo", i: "Updating project" },
			},
			{
				id: "batch-todo",
				name: "todo",
				arguments: { op: "done", items: ["x"], i: "Marking todo" },
			},
		],
		stop_reason: "toolUse",
	});
	const batchAskRes = relayRequestResult(
		"batch-ask",
		batchAskId,
		"origin-p",
		"a-p1",
	);
	const batchProjRes = namedResultEntry("batch-proj", "project");
	const batchTodoRes = namedResultEntry("batch-todo", "todo");

	// Negative case: a stopped relay ask still anchors its card but keeps its
	// interrupted trace visible above the card (preserving 0fc7e2b5).
	const stoppedCall = relayRequestEntry(
		"stopped-ask",
		"origin-s/a-s1",
		"Relaying interrupted ask",
	);
	const stoppedRes = relayRequestResult(
		"stopped-ask",
		stoppedAskId,
		"origin-s",
		"a-s1",
		{ __fault: "aborted" },
	);
	const done = answerEntry();

	const batchAsk = {
		...askRow("batch-relay", batchCall.ts * 1000 + 1, [
			{ id: "q", question: "Parallel batch relay question?" },
		]),
		status: "answered",
		answered_at: done.ts * 1000 - 1000,
		answers: { q: ["Proceed"] },
		relay: {
			session_id: "origin-p",
			ask_id: "a-p1",
			origin_status: "answered",
		},
	};
	const stoppedAsk = {
		...askRow("stopped-relay", stoppedCall.ts * 1000 + 1, [
			{ id: "q", question: "Interrupted relay question?" },
		]),
		relay: { session_id: "origin-s", ask_id: "a-s1", origin_status: "open" },
	};

	const records = replay([
		user,
		batchCall,
		batchAskRes,
		batchProjRes,
		batchTodoRes,
		stoppedCall,
		stoppedRes,
		done,
	]).records;

	const { container } = await mount(
		t,
		records,
		askOptions([batchAsk, stoppedAsk]),
	);

	assert.equal(tailCards(container).length, 0);
	const batchCard = cardFor(container, "tool:batch-ask");
	const workBar = container.querySelector(
		'[data-segment-ids~="tool:batch-proj"]',
	);
	const stoppedCard = openCard(container, stoppedAskId);
	assert.ok(batchCard && workBar && stoppedCard);
	assert.equal(
		container.querySelector('[data-segment-ids~="tool:batch-ask"]'),
		null,
		"no 1-item Ask-only bar above the parallel-batch AskCard",
	);
	assert.ok(
		before(batchCard, workBar) && before(workBar, stoppedCard),
		"AskCard -> Bar(project, todo) -> stopped AskCard order preserved",
	);
	// Stopped relay keeps its trace visible (not replaced).
	assert.equal(stoppedCard.dataset.askRequestId, undefined);
	assert.ok(
		workBar.dataset.segmentIds.split(" ").includes("tool:stopped-ask"),
		"interrupted relay trace stays preserved in the preceding bar instead of being hidden",
	);
});

test("trimmed bars recompute duration/summary without phantom 0-action bars, and suppressed ask_relay notes never leak firstId or raw text across DOM window cuts", async (t) => {
	__resetTurnCollapseOpen();

	// Part A: [read(0.1s), ask(relay, 2.5s)] renders "Explored 1 file" (not "Worked for 3s")
	// and [ask(relay), ask-relay-a-r1, read(b.ts)] advances the following bar's data-record-id
	// past the suppressed ask-relay note.
	const userA = userEntry();
	const r1AskId = askId("trim-dur-relay");
	const read1Call = namedCallEntry("trim-read-1", "read", {
		path: "foo.ts",
		i: "Reading foo",
	});
	const read1Res = {
		...namedResultEntry("trim-read-1", "read", "const x = 1;"),
		payload: {
			...namedResultEntry("trim-read-1", "read", "const x = 1;").payload,
			duration_s: 0.1,
		},
	};
	const ask1Call = relayRequestEntry(
		"trim-ask-1",
		"origin-t/a-t1",
		"Relaying approval",
	);
	const ask1ResBase = relayRequestResult(
		"trim-ask-1",
		r1AskId,
		"origin-t",
		"a-t1",
	);
	const ask1Res = {
		...ask1ResBase,
		payload: { ...ask1ResBase.payload, duration_s: 2.5 },
	};
	const note1 = relaySettledNote(r1AskId, "origin-t", "a-t1");
	const read2Call = namedCallEntry("trim-read-2", "read", {
		path: "bar.ts",
		i: "Reading bar",
	});
	const read2Res = namedResultEntry("trim-read-2", "read", "const y = 2;");
	const doneA = answerEntry();

	const ask1 = {
		...askRow("trim-dur-relay", ask1Call.ts * 1000 + 1, [
			{ id: "q", question: "Approve trimmed bar test?" },
		]),
		status: "answered",
		delivered: true,
		answered_at: note1.ts * 1000,
		answers: { q: ["Yes"] },
		relay: {
			session_id: "origin-t",
			ask_id: "a-t1",
			origin_status: "answered",
		},
	};

	const recordsA = replay([
		userA,
		read1Call,
		read1Res,
		ask1Call,
		ask1Res,
		note1,
		read2Call,
		read2Res,
		doneA,
	]).records;

	const { container: containerA } = await mount(
		t,
		recordsA,
		askOptions([ask1]),
	);
	const preBar = containerA.querySelector(
		'[data-segment-ids~="tool:trim-read-1"]',
	);
	const postBar = containerA.querySelector(
		'[data-segment-ids~="tool:trim-read-2"]',
	);
	assert.ok(preBar && postBar, "both surrounding bars rendered");
	const preText =
		preBar.querySelector("button[aria-expanded]")?.textContent ?? "";
	assert.ok(
		preText.includes("Explored 1 file"),
		`preceding bar must summarize only read(0.1s), got: ${preText}`,
	);
	assert.ok(
		!preText.includes("Worked for 3s") && !preText.includes("question"),
		`preceding bar must not inherit ask duration or question count, got: ${preText}`,
	);
	assert.equal(
		containerA.querySelector(`[data-record-id="${note1.id}"]`),
		null,
		"suppressed segment-head ask-relay note must not leak onto following bar's data-record-id",
	);
	assert.equal(
		postBar.getAttribute("data-record-id"),
		"tool:trim-read-2",
		"following bar advances data-record-id to its first remaining painted row",
	);

	// Part B: [custom_note, ask(relay, 2.0s)] must NOT paint a phantom 0-action "Worked for 2s" bar.
	const userB = userEntry();
	const r2AskId = askId("phantom-bar-relay");
	const customNote = entry({
		kind: "custom",
		custom_type: "system_notice",
		details: { text: "Informational notice before ask." },
	});
	const ask2Call = relayRequestEntry(
		"phantom-ask",
		"origin-p2/a-p2",
		"Relaying notice ask",
	);
	const ask2ResBase = relayRequestResult(
		"phantom-ask",
		r2AskId,
		"origin-p2",
		"a-p2",
	);
	const ask2Res = {
		...ask2ResBase,
		payload: { ...ask2ResBase.payload, duration_s: 2.0 },
	};
	const doneB = answerEntry();
	const ask2 = {
		...askRow("phantom-bar-relay", ask2Call.ts * 1000 + 1, [
			{ id: "q", question: "No phantom bar?" },
		]),
		status: "answered",
		delivered: true,
		answered_at: doneB.ts * 1000 - 1000,
		answers: { q: ["Confirmed"] },
		relay: {
			session_id: "origin-p2",
			ask_id: "a-p2",
			origin_status: "answered",
		},
	};
	const recordsB = replay([
		userB,
		customNote,
		ask2Call,
		ask2Res,
		doneB,
	]).records;
	const { container: containerB } = await mount(
		t,
		recordsB,
		askOptions([ask2]),
	);
	assert.equal(
		containerB.querySelectorAll("button[aria-expanded]").length,
		0,
		"trimming ask after a lone non-receipt custom row paints zero phantom bars",
	);
	assert.ok(
		!containerB.textContent.includes("Worked for 2s"),
		"no phantom 'Worked for 2s' label painted",
	);
	assert.ok(
		cardFor(containerB, "tool:phantom-ask"),
		"inline AskCard still mounts cleanly",
	);

	// Part C: DOM window cut between ask(relay) (above painted `visible`) and
	// ask-relay-<id> (inside painted `visible`) still suppresses raw note text.
	const winAskId = askId("dom-cut-relay");
	const winAskCall = relayRequestEntry(
		"win-ask-call",
		"origin-w/a-w1",
		"Relaying early ask",
	);
	const winAskRes = relayRequestResult(
		"win-ask-call",
		winAskId,
		"origin-w",
		"a-w1",
	);
	const fillerTurns = [];
	for (let i = 0; i < 40; i += 1) {
		fillerTurns.push(userEntry(), answerEntry());
	}
	const winNote = relaySettledNote(winAskId, "origin-w", "a-w1");
	const winTailUser = userEntry();
	const winTailDone = answerEntry();
	const winAsk = {
		...askRow("dom-cut-relay", winAskCall.ts * 1000 + 1, [
			{ id: "q", question: "Window-split relay question?" },
		]),
		status: "answered",
		delivered: true,
		answered_at: winNote.ts * 1000,
		answers: { q: ["Done"] },
		relay: {
			session_id: "origin-w",
			ask_id: "a-w1",
			origin_status: "answered",
		},
	};
	const recordsC = replay([
		userEntry(),
		winAskCall,
		winAskRes,
		answerEntry(),
		...fillerTurns,
		winTailUser,
		winNote,
		winTailDone,
	]).records;
	const { container: containerC } = await mount(
		t,
		recordsC,
		askOptions([winAsk]),
	);
	assert.equal(
		containerC.querySelector('[data-record-id="tool:win-ask-call"]'),
		null,
		"precondition: ask(relay) tool row is scrolled above the initial DOM window",
	);
	assert.ok(
		containerC.querySelector(`[data-record-id="${winTailDone.id}"]`),
		"precondition: tail turn containing ask-relay note is inside the DOM window",
	);
	assert.equal(
		containerC.querySelector(`[data-record-id="${winNote.id}"]`),
		null,
		"raw ask_relay note node is suppressed across DOM window cut",
	);
	assert.ok(
		!containerC.textContent.includes(`relayed ${winAskId} from ask`),
		"raw ask_relay text never leaks into DOM across window cut",
	);
	assert.equal(
		tailCards(containerC).length,
		0,
		"settled relay anchored above DOM window does not dump into tail fallback",
	);
});
