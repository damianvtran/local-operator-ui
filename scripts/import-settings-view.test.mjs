import assert from "node:assert/strict";
import { unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

/*
 * Settings -> Import conversations, rendered from the SHIPPED presentational
 * component.
 *
 * WHY THIS FILE EXISTS. The import screen's dangerous states are not the happy
 * one: an empty selection must not offer a default-all import, a changed
 * selection must invalidate the preview that authorised the copy, and a
 * metadata-only row must say why it produces no session. Those are view states,
 * so this harness bundles the real component against the renderer's aliases and
 * mounts it in jsdom, the way the repository's other rendered-surface suites
 * do. It does not drive the Electron app; live evidence is the app-driver run.
 *
 * SUBSTITUTED: the container and the backend. Callbacks are recorded in
 * `calls`, and every state arrives as a prop. The shipped component is the
 * subject, not a mock of it.
 */

const ROOT = process.cwd();
const bundlePath = join(
	ROOT,
	"scripts",
	`.import-view-test-${process.pid}.mjs`,
);

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
	pretendToBeVisual: true,
});
for (const key of Object.getOwnPropertyNames(dom.window)) {
	if (key === "window" || key === "self" || key === "globalThis") continue;
	if (key in globalThis) continue;
	try {
		globalThis[key] = dom.window[key];
	} catch {
		// jsdom accessors that refuse to be detached are not used here.
	}
}
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.CSS = { escape: (value) => String(value) };
let scrollIntoViewCalls = 0;
let scrollTopWrites = 0;
dom.window.Element.prototype.scrollIntoView = () => {
	scrollIntoViewCalls += 1;
};
/*
 * A scrollTop write is the OTHER way a component can move the frame: it sets
 * the offset on a container it does not own. Counting the writes pins "the
 * component moved nothing" and not merely "it did not call scrollIntoView".
 */
const scrollTopDescriptor = Object.getOwnPropertyDescriptor(
	dom.window.Element.prototype,
	"scrollTop",
);
if (scrollTopDescriptor?.set) {
	Object.defineProperty(dom.window.Element.prototype, "scrollTop", {
		configurable: true,
		get: scrollTopDescriptor.get,
		set(value) {
			scrollTopWrites += 1;
			scrollTopDescriptor.set.call(this, value);
		},
	});
}

const bundle = await build({
	stdin: {
		contents: `
			export { ImportSettingsView } from "./src/renderer/src/features/settings/components/import-settings-view";
			export { cleanSessionTitle, filterSessions, MAX_IMPORT_SESSIONS, selectAllWithinCap, importSelectionScope, reviewedScope, mergeSessionPages } from "./src/renderer/src/features/settings/components/imports-model";
			export { desktopEndpoint, desktopRequestSchema, desktopRequestByteBudget, IMPORT_SESSIONS_DEFAULT_LIMIT, IMPORT_SESSIONS_MAX_LIMIT, IMPORT_SEARCH_MAX_CHARS } from "./src/shared/desktop-contract";
			export { fetchImportSources, fetchImportSessions, checkImportSessions, previewImport, startImport, fetchImportJob, IMPORT_SESSIONS_PAGE_SIZE } from "./src/renderer/src/features/settings/components/imports-api";
		`,
		loader: "tsx",
		resolveDir: ROOT,
	},
	bundle: true,
	format: "esm",
	platform: "node",
	packages: "external",
	jsx: "automatic",
	alias: { "@shared": `${ROOT}/src/renderer/src/shared` },
	loader: { ".css": "empty" },
	write: false,
});
writeFileSync(bundlePath, bundle.outputFiles[0].text);
const {
	ImportSettingsView,
	cleanSessionTitle,
	filterSessions,
	MAX_IMPORT_SESSIONS,
	selectAllWithinCap,
	importSelectionScope,
	reviewedScope,
	mergeSessionPages,
	desktopEndpoint,
	desktopRequestSchema,
	desktopRequestByteBudget,
	IMPORT_SESSIONS_DEFAULT_LIMIT,
	IMPORT_SESSIONS_MAX_LIMIT,
	IMPORT_SEARCH_MAX_CHARS,
	fetchImportSources,
	fetchImportSessions,
	checkImportSessions,
	previewImport,
	startImport,
	fetchImportJob,
	IMPORT_SESSIONS_PAGE_SIZE,
} = await import(`file://${bundlePath}`);

const React = await import("react");
const { act } = React;
const { createRoot } = await import("react-dom/client");
after(() => {
	try {
		unlinkSync(bundlePath);
	} catch {
		// The test may have failed before the bundle existed.
	}
});

const sources = [
	{
		source: "omp",
		label: "omp",
		root: "/home/user/.omp/agent",
		detected: true,
		sessionCount: 2,
		availability: "full",
		detail: "sessions/**/*.jsonl",
	},
];

const sessions = [
	{
		source: "omp",
		sourceId: "omp-one",
		title: "First conversation",
		cwd: "/work/one",
		createdTs: 1_760_000_000,
		updatedTs: 1_760_100_000,
		messageCount: 4,
		compactionCount: 1,
		kind: "conversation",
		availability: "full",
		parentSourceId: null,
	},
	{
		source: "omp",
		sourceId: "omp-two",
		title: "Second conversation",
		cwd: "/work/two",
		createdTs: 1_759_000_000,
		updatedTs: 1_759_100_000,
		messageCount: null,
		compactionCount: 0,
		kind: "conversation",
		availability: "metadata_only",
		parentSourceId: null,
	},
];

const preview = {
	totalSessions: 1,
	totalMessages: 4,
	messageCountsEstimated: true,
	totalCompactions: 1,
	totalMemoryRecords: 0,
	projectedMemoryTokens: 0,
	projectedGlobalTokens: 0,
	warnings: [],
	instructionReviewPaths: [],
};

let calls;
const render = async (overrides = {}) => {
	calls = [];
	const props = {
		sources,
		activeSource: "omp",
		sessions,
		query: "",
		selection: new Map(),
		scopeSources: [],
		selectedCount: 0,
		preview: null,
		previewChanged: false,
		previewIssue: null,
		canImport: false,
		discovering: false,
		loadingSessions: false,
		starting: false,
		sourceIssue: null,
		sessionIssue: null,
		jobIssue: null,
		progress: null,
		result: null,
		cancelling: false,
		onSelectSource: (value) => calls.push(["source", value]),
		onQueryChange: (value) => calls.push(["query", value]),
		onToggleSession: (value) => calls.push(["toggle", value]),
		onSelectAll: () => calls.push(["select-all"]),
		onClearSelection: () => calls.push(["clear"]),
		onImport: () => calls.push(["import"]),
		onCancel: () => calls.push(["cancel"]),
		onRetryPreview: () => calls.push(["retry-preview"]),
		onRetryPoll: () => calls.push(["retry-poll"]),
		onRetryImport: () => calls.push(["retry-import"]),
		onImportAnother: () => calls.push(["another"]),
		onRefresh: () => calls.push(["refresh"]),
		selectionNotice: null,
		onCopyPath: async () => true,
		...overrides,
	};
	const host = document.createElement("div");
	document.body.innerHTML = "";
	document.body.appendChild(host);
	const root = createRoot(host);
	await act(async () => {
		root.render(React.createElement(ImportSettingsView, props));
	});
	const click = async (element) => {
		await act(async () => {
			element.dispatchEvent(
				new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }),
			);
		});
	};
	return { host, click, root };
};

const buttonByText = (root, text) =>
	[...root.querySelectorAll("button")].find((node) =>
		node.textContent?.includes(text),
	);

const setInputValue = (input, value) => {
	const setter = Object.getOwnPropertyDescriptor(
		dom.window.HTMLInputElement.prototype,
		"value",
	)?.set;
	setter?.call(input, value);
	input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
};

after(() => {
	dom.window.close();
	for (const name of ["window", "document", "CSS"]) {
		Reflect.deleteProperty(globalThis, name);
	}
	Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
	try {
		unlinkSync(bundlePath);
	} catch {
		// Already removed by a failed build cleanup.
	}
});

const chosen = (source, ...ids) => ({
	selection: new Map([[source, new Set(ids)]]),
	scopeSources: [source],
	selectedCount: ids.length,
});
const rowBoxes = (host) => [
	...host.querySelectorAll('[data-import-sessions] [role="checkbox"]'),
];
const details = (host) => host.querySelector("details");

test("an empty source list explains itself and offers no import", async () => {
	const { host, click } = await render({
		sources: [],
		sessions: [],
		activeSource: null,
	});
	assert.match(host.textContent, /No conversation sources found/);
	assert.equal(buttonByText(host, "Import "), undefined);
	await click(buttonByText(host, "Refresh"));
	assert.deepEqual(calls.at(-1), ["refresh"]);
});

test("rows start unchecked and only show meaningful availability warnings", async () => {
	const { host } = await render();
	assert.equal(buttonByText(host, "Import "), undefined);
	assert.match(host.textContent, /Select sessions to import/);
	assert.match(host.textContent, /Conversation content is missing/);
	assert.doesNotMatch(host.textContent, /full|\/work\/|\/home\/user/);
	const boxes = rowBoxes(host);
	assert.equal(boxes.length, 2);
	assert.equal(boxes[0].getAttribute("aria-checked"), "false");
	assert.equal(boxes[1].disabled, true);
	assert.match(
		document.getElementById(boxes[1].getAttribute("aria-describedby"))
			.textContent,
		/content is missing/,
	);
});

test("search has a name and filters rows; bulk controls are only for shown choices", async () => {
	const { host } = await render();
	const input = host.querySelector('input[type="search"]');
	assert.equal(input.getAttribute("aria-label"), "Search conversations");
	await act(async () => setInputValue(input, "First"));
	assert.deepEqual(calls.at(-1), ["query", "First"]);
	const filtered = await render({ query: "First" });
	assert.equal(rowBoxes(filtered.host).length, 1);
	assert.doesNotMatch(filtered.host.textContent, /Second conversation/);
	await filtered.click(buttonByText(filtered.host, "Select all shown"));
	assert.deepEqual(calls.at(-1), ["select-all"]);
	const cleared = await render({ query: "First", ...chosen("omp", "omp-one") });
	await cleared.click(buttonByText(cleared.host, "Clear shown"));
	assert.deepEqual(calls.at(-1), ["clear"]);
});

test("the read-only preview enables one import action without moving the page", async () => {
	scrollIntoViewCalls = 0;
	scrollTopWrites = 0;
	const { host, click } = await render({
		...chosen("omp", "omp-one"),
		preview,
		canImport: true,
	});
	assert.equal(scrollIntoViewCalls, 0);
	assert.equal(scrollTopWrites, 0);
	assert.equal(
		host.querySelectorAll('[role="checkbox"]').length,
		rowBoxes(host).length,
		"no acknowledgement checkbox",
	);
	const gate = host.querySelector("[data-import-actions]");
	assert.match(gate.textContent, /1 session from omp/);
	const importButton = buttonByText(gate, "Import 1 session");
	assert.equal(importButton.disabled, false);
	assert.equal(details(host).open, false);
	await click(importButton);
	assert.deepEqual(calls, [["import"]]);
});

test("pending and changed previews explain why import is disabled", async () => {
	for (const [previewChanged, message] of [
		[false, /Building the preview/],
		[true, /Some selected sessions are no longer available/],
	]) {
		const { host, click } = await render({
			...chosen("omp", "omp-one"),
			previewChanged,
		});
		const gate = host.querySelector("[data-import-actions]");
		assert.match(gate.textContent, message);
		const importButton = buttonByText(gate, "Import 1 session");
		assert.equal(importButton.disabled, true);
		await click(importButton);
		assert.deepEqual(calls, []);
	}
});

test("only selected rows get a fill; each choice has one full row control", async () => {
	const { host, click } = await render({
		...chosen("omp", "omp-one"),
		preview,
	});
	const rows = [...host.querySelectorAll("[data-import-sessions] li")];
	assert.equal(rows.length, 2);
	for (const [index, node] of rows.entries()) {
		assert.equal(node.classList.contains("bg-row-selected"), index === 0);
		assert.doesNotMatch(node.className, /border|bg-surface/);
		const box = node.querySelector("button");
		assert.equal(
			node.querySelectorAll("button, a, input, [tabindex]").length,
			1,
		);
		assert.equal(
			document.getElementById(box.getAttribute("aria-labelledby")).textContent,
			sessions[index].title,
		);
		assert.ok(
			box.classList.contains("inset-0"),
			"the painted glyph lives inside a single full row checkbox",
		);
	}
	await click(rowBoxes(host)[0]);
	assert.deepEqual(calls, [["toggle", "omp-one"]]);
});

const finishedRow = {
	source: "omp",
	sourceId: "omp-one",
	targetSessionId: "target-one",
	outcome: "imported",
	messages: 4,
	compactions: 1,
	redactions: 0,
	skipped: 0,
	warnings: [],
};
const progress = {
	jobId: "imp-test",
	state: "running",
	phase: "importing",
	source: "claude",
	sessionId: "omp-one",
	completed: 1,
	total: 2,
	results: [finishedRow],
	warnings: [],
	error: "",
	startedAt: 0,
	updatedAt: 0,
};
const result = {
	jobId: "imp-test",
	state: "done",
	sessions: [finishedRow],
	messages: 4,
	compactions: 1,
	memoryImported: 0,
	memorySkipped: 0,
	memoryReviewPath: "/example/imports/memory/omp.md",
	instructionReviewPath: "/example/imports/instructions/omp.md",
	redactions: 0,
	warnings: [],
	error: "",
};
const mixedSources = [
	...sources,
	{ ...sources[0], source: "claude", label: "Claude Code" },
];

test("mixed progress distinguishes a finished ID from the same ID running in another source", async () => {
	const { host, click } = await render({ progress, sources: mixedSources });
	assert.match(
		host.querySelector("[data-import-actions]").textContent,
		/1 of 2 sessions · Claude Code/,
	);
	assert.match(details(host).textContent, /Importing: Claude Code: omp-one/);
	assert.equal(host.querySelector('[role="radiogroup"]'), null);
	await click(buttonByText(host, "Cancel import"));
	assert.deepEqual(calls, [["cancel"]]);
});

test("mixed results label each row by source and keep paths in optional details", async () => {
	const { host } = await render({
		sources: mixedSources,
		progress,
		result: {
			...result,
			sessions: [
				finishedRow,
				{ ...finishedRow, source: "claude", targetSessionId: "target-two" },
			],
		},
	});
	const actions = host.querySelector("[data-import-actions]");
	assert.match(actions.textContent, /Import result.*imported: 2/);
	assert.doesNotMatch(actions.textContent, /\bdone\b/);
	assert.equal(buttonByText(actions, "Retry"), undefined);
	assert.equal(details(host).open, false);
	const rows = [...details(host).querySelectorAll("li")].map(
		(node) => node.textContent,
	);
	assert.equal(rows.length, 2);
	assert.match(rows[0], /omp.*omp-one.*New session target-one/);
	assert.match(rows[1], /Claude Code.*omp-one.*New session target-two/);
	assert.match(
		details(host).textContent,
		/\/example\/imports\/instructions\/omp.md/,
	);
	assert.match(details(host).textContent, /\/example\/imports\/memory\/omp.md/);
	assert.doesNotMatch(
		host.querySelector("[data-import-actions]").textContent,
		/\/example\//,
	);
});

test("terminal status keeps each source's review artifacts copyable in collapsed Details", async (t) => {
	const instructions = {
		omp: result.instructionReviewPath,
		claude: "/example/imports/instructions/claude.md",
	};
	const memory = {
		omp: result.memoryReviewPath,
		claude: "/example/imports/memory/claude.jsonl",
	};
	const legacy = {
		instruction_review_path: instructions.omp,
		memory_review_path: memory.claude,
	};
	const maps = {
		instruction_review_paths: instructions,
		memory_review_paths: memory,
	};
	const allPaths = [...Object.values(instructions), ...Object.values(memory)];
	const allSources = ["omp", "Claude Code", "omp", "Claude Code"];
	const jobId = "imp-artifacts";
	const terminal = {
		job_id: jobId,
		state: "done",
		phase: "done",
		source: "",
		session_id: "",
		completed: 0,
		total: 0,
		results: [],
		warnings: [],
		error: "",
		started_at: 1,
		updated_at: 2,
		result: {
			job_id: jobId,
			state: "done",
			sessions: [],
			messages: 0,
			compactions: 0,
			memory_imported: 0,
			memory_skipped: 0,
			redactions: 0,
			warnings: [],
			error: "",
		},
	};
	for (const [name, fields, paths, sourceNames] of [
		[
			"source maps supersede their aliases",
			{ ...legacy, ...maps },
			allPaths,
			allSources,
		],
		["maps alone warrant Details", maps, allPaths, allSources],
		["old cores keep both aliases", legacy, Object.values(legacy), ["", ""]],
		[
			"invalid entries are ignored and an unusable map falls back independently",
			{
				...legacy,
				instruction_review_paths: {
					bad: null,
					empty: " ",
					claude: instructions.claude,
				},
				memory_review_paths: [memory.omp],
			},
			[instructions.claude, memory.claude],
			["Claude Code", ""],
		],
	]) {
		await t.test(name, async (t) => {
			window.api = {
				desktop: {
					request: async (request) => {
						assert.deepEqual(request, { op: "imports.status", jobId });
						return {
							status: 200,
							body: {
								result: {
									...terminal,
									result: { ...terminal.result, ...fields },
								},
							},
						};
					},
				},
			};
			t.after(() => Reflect.deleteProperty(window, "api"));
			const progress = await fetchImportJob(jobId);
			const copied = [];
			const { host, click, root } = await render({
				sources: mixedSources,
				result: progress.result,
				onCopyPath: async (path) => {
					copied.push(path);
					return true;
				},
			});
			t.after(() => act(() => root.unmount()));
			const disclosure = details(host);
			assert.ok(disclosure);
			assert.equal(disclosure.open, false);
			const actions = host.querySelector("[data-import-actions]");
			assert.equal(actions.textContent.includes("/example/"), false);
			await click(disclosure.querySelector("summary"));
			assert.equal(disclosure.open, true);
			assert.deepEqual(
				[...disclosure.querySelectorAll('p[dir="ltr"]')].map(
					(node) => node.textContent,
				),
				paths,
			);
			const controls = [...disclosure.querySelectorAll("button")];
			assert.equal(controls.length, paths.length);
			for (const [index, button] of controls.entries()) {
				const description = document.getElementById(
					button.getAttribute("aria-describedby"),
				);
				const label = paths[index].includes("/instructions/")
					? "Instructions saved for review"
					: "Unattached memory saved for review";
				const source = sourceNames[index];
				assert.equal(
					description.textContent,
					source ? `${label} · ${source}` : label,
				);
				assert.equal(button.textContent, "Copy path");
				await click(button);
				assert.equal(button.textContent, "Copied");
			}
			assert.deepEqual(copied, paths);
		});
	}
});

test("partial cancellation labels the interrupted row and hides its empty target", async () => {
	const { host } = await render({
		progress: { ...progress, state: "cancelled", total: 5 },
		result: {
			...result,
			state: "cancelled",
			sessions: [
				{
					...finishedRow,
					outcome: "failed",
					messages: 0,
					targetSessionId: "empty-target",
					warnings: ["import cancelled"],
				},
			],
		},
	});
	assert.match(
		host.querySelector("[data-import-actions]").textContent,
		/cancelled · 1 of 5 sessions/,
	);
	assert.match(details(host).textContent, /cancelled/);
	assert.doesNotMatch(
		details(host).textContent,
		/failed|New session empty-target/,
	);
});

test("a skipped row still shows its existing target", async () => {
	const { host } = await render({
		result: {
			...result,
			sessions: [
				{
					...finishedRow,
					outcome: "skipped_already_imported",
					messages: 0,
					targetSessionId: "existing-target",
				},
			],
		},
	});
	assert.match(
		details(host).textContent,
		/already imported.*New session existing-target/,
	);
	const actions = host.querySelector("[data-import-actions]");
	assert.match(actions.textContent, /already imported: 1/);
	assert.doesNotMatch(actions.textContent, /\bdone\b/);
	assert.equal(buttonByText(actions, "Retry"), undefined);
});

test("an empty report or failed job is not a completed copy", async () => {
	for (const state of ["done", "failed"]) {
		const { host, click } = await render({
			...chosen("omp", "omp-one"),
			result: {
				...result,
				state,
				sessions: [],
				messages: 0,
				error: "/example/read-error",
			},
		});
		const actions = host.querySelector("[data-import-actions]");
		assert.match(actions.textContent, /imported: 0/);
		assert.match(actions.textContent, /0 of 1 session/);
		assert.doesNotMatch(actions.textContent, /\bdone\b|\/example\//);
		assert.equal(actions.textContent.includes("failed"), state === "failed");
		await click(buttonByText(actions, "Retry"));
		assert.deepEqual(calls, [["retry-import"]]);
	}
});

test("source and preview failures keep diagnostic text collapsed and Retry in context", async () => {
	const sourceIssue = await render({
		sourceIssue: {
			message: "Could not read the source stores.",
			detail: "/diagnostic/source",
		},
	});
	assert.equal(details(sourceIssue.host).open, false);
	await sourceIssue.click(buttonByText(sourceIssue.host, "Refresh"));
	assert.deepEqual(calls.at(-1), ["refresh"]);
	const { host, click } = await render({
		...chosen("omp", "omp-one"),
		previewIssue: {
			message: "Could not build the preview.",
			detail: "/diagnostic/preview",
		},
	});
	const gate = host.querySelector("[data-import-actions]");
	assert.match(gate.textContent, /Could not build the preview/);
	assert.doesNotMatch(gate.textContent, /Building the preview|\/diagnostic\//);
	assert.equal(buttonByText(gate, "Import 1 session").disabled, true);
	await click(buttonByText(gate, "Retry"));
	assert.deepEqual(calls.at(-1), ["retry-preview"]);
});

test("preview authorization rejects missing, duplicate, cross-source and disconnected children", () => {
	const root = sessions[0];
	const scope = importSelectionScope(
		new Map([[root.source, new Set([root.sourceId])]]),
		null,
		true,
		true,
	);
	const child = {
		...root,
		kind: "subagent",
		sourceId: "child",
		parentSourceId: root.sourceId,
	};
	const check = (rows, count = rows?.length ?? 1) =>
		reviewedScope(
			scope,
			{
				...preview,
				sessions: rows,
				totalSessions: count,
				previewToken: "review",
			},
			new Set([root.source]),
		);
	for (const rows of [
		undefined,
		[child],
		[root, child, child],
		[root, { ...child, source: "claude" }],
		[root, { ...child, kind: "conversation" }],
		[root, { ...child, parentSourceId: "child" }],
		[
			root,
			{ ...child, parentSourceId: "other" },
			{ ...child, sourceId: "other", parentSourceId: "child" },
		],
	]) {
		assert.equal(check(rows), null);
	}
	assert.equal(check([root, child], 1), null);
	const plain = importSelectionScope(
		new Map([[root.source, new Set([root.sourceId])]]),
		null,
		true,
	);
	assert.equal(
		reviewedScope(
			plain,
			{ ...preview, sessions: [child] },
			new Set([root.source]),
		),
		null,
		"same count cannot substitute a different session",
	);
	assert.deepEqual(check([child, root]).request, {
		...scope.request,
		sessionIds: { omp: [root.sourceId, child.sourceId] },
		previewToken: "review",
	});
});

test("large reports defer diagnostics and group exact repeats without losing session context", async () => {
	const repeated = {
		source: "omp",
		sessionId: "first",
		code: "partial",
		message: "Tool result missing",
	};
	const { host, click } = await render({
		result: {
			...result,
			warnings: [
				...Array(662).fill(repeated),
				{ ...repeated, sessionId: "second" },
			],
		},
	});
	const disclosure = details(host);
	assert.ok(
		disclosure.querySelector("summary").textContent.includes("663 warnings"),
	);
	assert.equal(disclosure.textContent.includes(repeated.message), false);
	await click(disclosure.querySelector("summary"));
	await act(async () => {
		disclosure.dispatchEvent(new dom.window.Event("toggle"));
	});
	assert.ok(disclosure.textContent.includes("first: Tool result missing×662"));
	assert.ok(disclosure.textContent.includes("second: Tool result missing"));
});

test("private-use title glyphs are stripped at the display boundary", () => {
	assert.equal(
		cleanSessionTitle("\u{F0016} OMPUI: Find alternate versions"),
		"OMPUI: Find alternate versions",
	);
	assert.equal(cleanSessionTitle("  normal\u0007 title  "), "normal title");
});

test("the filter matches displayed titles or fallback IDs, not hidden paths or IDs", () => {
	assert.deepEqual(
		filterSessions(sessions, "second").map((row) => row.sourceId),
		["omp-two"],
	);
	assert.deepEqual(filterSessions(sessions, "/work"), []);
	assert.deepEqual(filterSessions(sessions, "omp-two"), []);
	assert.deepEqual(
		filterSessions([{ ...sessions[1], title: "\u{F0016}" }], "omp-two").map(
			(row) => row.sourceId,
		),
		["omp-two"],
	);
});

test("canonical scope preserves both source and ID, and Select all honors the remaining cap", () => {
	const picks = new Map([
		["omp", new Set(["b", "a"])],
		["claude", new Set(["a"])],
	]);
	const all = importSelectionScope(picks, "omp", true);
	const reversed = new Map([
		["claude", new Set(["a"])],
		["omp", new Set(["a", "b"])],
		["codex", new Set()],
	]);
	assert.equal(
		all.signature,
		importSelectionScope(reversed, "claude", true).signature,
	);
	const legacyOmp = importSelectionScope(picks, "omp", false);
	assert.deepEqual(legacyOmp.request, {
		sources: ["omp"],
		sessionIds: { omp: ["a", "b"] },
	});
	assert.notEqual(
		legacyOmp.signature,
		importSelectionScope(picks, "claude", false).signature,
	);
	const modernOmp = importSelectionScope(
		new Map([["omp", picks.get("omp")]]),
		"omp",
		true,
	);
	assert.deepEqual(legacyOmp.request, modernOmp.request);
	assert.notEqual(
		legacyOmp.signature,
		modernOmp.signature,
		"capability is part of approval",
	);
	assert.deepEqual(all.request, {
		sources: ["claude", "omp"],
		sessionIds: { claude: ["a"], omp: ["a", "b"] },
	});
	assert.equal(all.count, 3);
	const many = Array.from({ length: MAX_IMPORT_SESSIONS + 1 }, (_, index) => ({
		...sessions[0],
		sourceId: `row-${index}`,
	}));
	const capped = selectAllWithinCap(
		many,
		"",
		new Set(),
		MAX_IMPORT_SESSIONS - 1,
	);
	assert.equal(capped.selected.size, MAX_IMPORT_SESSIONS - 1);
	assert.equal(capped.capped, true);
	assert.deepEqual(
		[...selectAllWithinCap(sessions, "", new Set()).selected],
		["omp-one"],
	);
});

test("the control-plane endpoints map to the desktop import routes", () => {
	assert.deepEqual(desktopEndpoint({ op: "imports.sources" }), {
		path: "/v1/desktop/imports/sources?presence_only=true",
		method: "GET",
	});
	assert.deepEqual(desktopEndpoint({ op: "imports.sessions", source: "omp" }), {
		path: "/v1/desktop/imports/sessions?source=omp",
		method: "GET",
	});
	const preview = desktopEndpoint({
		op: "imports.preview",
		sources: ["claude", "omp"],
		sessionIds: { claude: ["a"], omp: ["a"] },
		requireSourceScopedBatches: true,
	});
	assert.equal(preview.path, "/v1/desktop/imports/preview");
	assert.equal(preview.method, "POST");
	assert.deepEqual(preview.body, {
		sources: ["claude", "omp"],
		session_ids: { claude: ["a"], omp: ["a"] },
		all: false,
		include_subagents: false,
		include_cleared_segments: false,
		include_memory: true,
		include_instructions: true,
		require_source_scoped_batches: true,
	});
	assert.equal(
		desktopEndpoint({ op: "imports.status", jobId: "a/b" }).path,
		"/v1/desktop/imports/jobs/a%2Fb",
	);
});

test("desktop import validation permits a new discovered token and caps the whole job", () => {
	assert.equal(
		desktopRequestSchema.safeParse({
			op: "imports.sessions",
			source: "new-adapter",
		}).success,
		true,
	);
	assert.equal(
		desktopRequestSchema.safeParse({
			op: "imports.sessions",
			source: "invalid/source",
		}).success,
		false,
	);
	const request = {
		op: "imports.start",
		sources: ["claude", "codex", "new-adapter", "omp"],
		sessionIds: {
			claude: Array(MAX_IMPORT_SESSIONS - 1).fill("a"),
			"new-adapter": ["a"],
		},
	};
	assert.equal(desktopRequestSchema.safeParse(request).success, true);
	request.sessionIds.omp = ["a"];
	assert.equal(desktopRequestSchema.safeParse(request).success, false);
});

test("only opted-in jobs accept a preview token and require explicit IDs", () => {
	const preview = {
		op: "imports.preview",
		sources: ["omp"],
		sessionIds: { omp: ["parent"] },
		includeSubagents: true,
	};
	const job = {
		...preview,
		op: "imports.start",
		sessionIds: { omp: ["parent", "child"] },
		previewToken: "opaque-review_1",
	};
	assert.equal(desktopRequestSchema.safeParse(preview).success, true);
	assert.deepEqual(desktopEndpoint(desktopRequestSchema.parse(job)).body, {
		...desktopEndpoint(preview).body,
		session_ids: job.sessionIds,
		preview_token: job.previewToken,
	});
	for (const bad of [
		{ ...preview, previewToken: job.previewToken },
		{ ...preview, op: "imports.start" },
		{ ...job, previewToken: "   " },
		{ ...job, previewToken: 42 },
		{ ...job, previewToken: "x".repeat(513) },
		{ ...job, includeSubagents: false },
		{ ...job, sources: ["pi"] },
		{ ...job, sources: ["omp", "omp"] },
		{ ...job, sessionIds: {} },
		{ ...job, sessionIds: { omp: [] } },
		{ ...job, all: true },
	]) {
		assert.equal(desktopRequestSchema.safeParse(bad).success, false);
	}
});

test("the API client maps the control-plane envelope and keeps the request explicit", async () => {
	const requests = [];
	globalThis.window.api = {
		desktop: {
			request: async (request) => {
				requests.push(request);
				if (request.op === "imports.sources") {
					return {
						status: 200,
						body: {
							result: {
								sources: [
									{
										source: "claude",
										label: "Claude Code",
										root: "/home/user/.claude",
										detected: true,
										session_count: 2,
										availability: "full",
										detail: "",
									},
								],
							},
						},
					};
				}
				if (request.op === "imports.preview") {
					return {
						status: 200,
						body: {
							result: {
								total_sessions: 2,
								total_messages: 4,
								message_counts_estimated: true,
								total_compactions: 0,
								total_memory_records: 0,
								projected_memory_tokens: 0,
								projected_global_tokens: 0,
								warnings: [],
								instruction_review_paths: [],
							},
						},
					};
				}
				if (request.op === "imports.start") {
					return { status: 200, body: { result: { job_id: "imp-1" } } };
				}
				return {
					status: 200,
					body: {
						result: {
							job_id: "imp-1",
							state: "done",
							phase: "done",
							source: "claude",
							session_id: "",
							completed: 1,
							total: 1,
							results: [],
							warnings: [
								{
									source: "claude",
									session_id: "a",
									code: "preview_counts_estimated",
									message: "Preview counts are estimates.",
								},
							],
							error: "",
							started_at: 0,
							updated_at: 0,
						},
					},
				};
			},
		},
	};
	const discovery = await fetchImportSources();
	assert.equal(discovery.supportsSourceScopedBatches, false);
	assert.deepEqual(discovery.sources[0], {
		source: "claude",
		label: "Claude Code",
		root: "/home/user/.claude",
		detected: true,
		sessionCount: 2,
		availability: "full",
		detail: "",
	});
	const selection = {
		sources: ["claude", "new-adapter"],
		sessionIds: { claude: ["a"], "new-adapter": ["a"] },
	};
	const preview = await previewImport(selection);
	assert.equal(preview.totalSessions, 2);
	assert.equal(preview.messageCountsEstimated, true);
	assert.equal(await startImport(selection), "imp-1");
	const progress = await fetchImportJob("imp-1");
	assert.equal(progress.state, "done");
	assert.equal(progress.warnings[0].code, "preview_counts_estimated");
	assert.deepEqual(
		requests.map((request) => request.op),
		["imports.sources", "imports.preview", "imports.start", "imports.status"],
	);
	assert.deepEqual(requests[1].sessionIds, selection.sessionIds);
	assert.deepEqual(requests[2].sessionIds, requests[1].sessionIds);
	assert.equal(requests[1].requireSourceScopedBatches, true);
	assert.equal(requests[2].requireSourceScopedBatches, true);
	Reflect.deleteProperty(globalThis.window, "api");
});

test("mergeSessionPages appends older rows and deduplicates boundary overlaps", () => {
	const page1 = [sessions[0], sessions[1]];
	const older = { ...sessions[0], sourceId: "omp-three", title: "Older chat" };
	const merged = mergeSessionPages(page1, [sessions[1], older, older]);
	assert.deepEqual(
		merged.map((row) => row.sourceId),
		["omp-one", "omp-two", "omp-three"],
	);
	assert.equal(mergeSessionPages(page1, [sessions[0]]), page1);
	assert.equal(mergeSessionPages(page1, []), page1);
	assert.deepEqual(
		mergeSessionPages([], [older, older]).map((row) => row.sourceId),
		["omp-three"],
	);
});

test("desktop contract validates and serializes paginated imports.sessions and imports.check", () => {
	assert.equal(IMPORT_SESSIONS_DEFAULT_LIMIT, IMPORT_SESSIONS_PAGE_SIZE);
	assert.equal(
		desktopRequestByteBudget("imports.check"),
		desktopRequestByteBudget("imports.start"),
	);
	assert.ok(
		desktopRequestByteBudget("imports.check") >
			desktopRequestByteBudget("imports.sessions"),
	);
	assert.deepEqual(
		desktopEndpoint({
			op: "imports.sessions",
			source: "omp",
			limit: 50,
			cursor: "cur_123",
			query: "  hello world  ",
			includeSubagents: true,
		}),
		{
			path: "/v1/desktop/imports/sessions?source=omp&include_subagents=true&limit=50&cursor=cur_123&query=hello+world",
			method: "GET",
		},
	);
	assert.deepEqual(
		desktopEndpoint({
			op: "imports.sessions",
			source: "omp",
			query: "   ",
		}),
		{
			path: "/v1/desktop/imports/sessions?source=omp",
			method: "GET",
		},
	);
	assert.deepEqual(
		desktopEndpoint({
			op: "imports.check",
			source: "claude",
			sessionIds: ["s1", "s2"],
		}),
		{
			path: "/v1/desktop/imports/sessions/check",
			method: "POST",
			body: {
				source: "claude",
				session_ids: ["s1", "s2"],
				include_subagents: false,
			},
		},
	);
	assert.equal(
		desktopRequestSchema.safeParse({
			op: "imports.sessions",
			source: "omp",
			limit: IMPORT_SESSIONS_MAX_LIMIT,
			cursor: "c".repeat(512),
			query: "q".repeat(IMPORT_SEARCH_MAX_CHARS),
		}).success,
		true,
	);
	assert.equal(
		desktopRequestSchema.safeParse({
			op: "imports.sessions",
			source: "omp",
			limit: IMPORT_SESSIONS_MAX_LIMIT + 1,
		}).success,
		false,
	);
	assert.equal(
		desktopRequestSchema.safeParse({
			op: "imports.sessions",
			source: "omp",
			limit: 0,
		}).success,
		false,
	);
	assert.equal(
		desktopRequestSchema.safeParse({
			op: "imports.sessions",
			source: "omp",
			cursor: "",
		}).success,
		false,
	);
	assert.equal(
		desktopRequestSchema.safeParse({
			op: "imports.sessions",
			source: "omp",
			query: "q".repeat(IMPORT_SEARCH_MAX_CHARS + 1),
		}).success,
		false,
	);
	assert.equal(
		desktopRequestSchema.safeParse({
			op: "imports.check",
			source: "omp",
			sessionIds: ["a"],
		}).success,
		true,
	);
	assert.equal(
		desktopRequestSchema.safeParse({
			op: "imports.check",
			source: "omp",
			sessionIds: [],
		}).success,
		false,
	);
	assert.equal(
		desktopRequestSchema.safeParse({
			op: "imports.check",
			source: "omp",
			sessionIds: Array(MAX_IMPORT_SESSIONS + 1).fill("a"),
		}).success,
		false,
	);
});

test("imports API parses pagination metadata, supports legacy boolean arg, and maps imports.check", async () => {
	const requests = [];
	globalThis.window.api = {
		desktop: {
			request: async (request) => {
				requests.push(request);
				if (request.op === "imports.sources") {
					return {
						status: 200,
						body: {
							result: {
								sources: [],
								supports_source_scoped_batches: true,
								supports_session_pagination: true,
							},
						},
					};
				}
				if (request.op === "imports.sessions") {
					if (request.includeSubagents) {
						return {
							status: 200,
							body: {
								result: {
									sessions: [],
								},
							},
						};
					}
					return {
						status: 200,
						body: {
							result: {
								sessions: [
									{
										source: "omp",
										source_id: "omp-1",
										title: "Recent",
										cwd: "/work",
										created_ts: 100,
										updated_ts: 200,
										message_count: 3,
										compaction_count: 0,
										kind: "conversation",
										availability: "full",
										parent_source_id: null,
									},
								],
								complete: true,
								has_more: true,
								next_cursor: "cur-2",
								total_count: 90,
							},
						},
					};
				}
				return {
					status: 200,
					body: {
						result: {
							sessions: [
								{
									source: "omp",
									source_id: "omp-99",
									title: "Old",
									cwd: null,
									created_ts: 10,
									updated_ts: 20,
									message_count: null,
									compaction_count: 0,
									kind: "conversation",
									availability: "full",
									parent_source_id: null,
								},
							],
							complete: true,
						},
					},
				};
			},
		},
	};
	try {
		const discovery = await fetchImportSources();
		assert.equal(discovery.supportsSessionPagination, true);
		const page = await fetchImportSessions("omp", {
			limit: 50,
			cursor: "cur-1",
			query: "  recent ",
		});
		assert.equal(page.paginated, true);
		assert.equal(page.hasMore, true);
		assert.equal(page.nextCursor, "cur-2");
		assert.equal(page.totalCount, 90);
		assert.equal(page.sessions[0].sourceId, "omp-1");
		const legacy = await fetchImportSessions("omp", true);
		assert.equal(legacy.paginated, false);
		assert.equal(legacy.hasMore, false);
		assert.equal(legacy.nextCursor, null);
		assert.equal(legacy.totalCount, null);
		const checked = await checkImportSessions("omp", ["omp-99"]);
		assert.equal(checked.complete, true);
		assert.equal(checked.sessions[0].sourceId, "omp-99");
		assert.deepEqual(requests[1], {
			op: "imports.sessions",
			source: "omp",
			includeSubagents: false,
			limit: 50,
			cursor: "cur-1",
			query: "recent",
		});
		assert.deepEqual(requests[2], {
			op: "imports.sessions",
			source: "omp",
			includeSubagents: true,
		});
		assert.deepEqual(requests[3], {
			op: "imports.check",
			source: "omp",
			sessionIds: ["omp-99"],
			includeSubagents: false,
		});
	} finally {
		Reflect.deleteProperty(globalThis.window, "api");
	}
});

test("view renders pagination controls, shown count, searching state, load-more errors, and auto-loads on intersection", async () => {
	const observers = [];
	const originalIO = globalThis.IntersectionObserver;
	globalThis.IntersectionObserver = class FakeIntersectionObserver {
		constructor(callback, options) {
			this.callback = callback;
			this.options = options;
			this.targets = [];
			this.disconnected = false;
			observers.push(this);
		}
		observe(target) {
			this.targets.push(target);
		}
		disconnect() {
			this.disconnected = true;
		}
	};
	try {
		scrollIntoViewCalls = 0;
		scrollTopWrites = 0;
		const loadMoreCalls = [];
		const { host, click, root } = await render({
			hasMore: true,
			totalCount: 120,
			onLoadMore: () => loadMoreCalls.push("load-more"),
		});
		assert.equal(
			host.querySelector('input[type="search"]').getAttribute("maxlength"),
			"256",
		);
		assert.match(host.textContent, /Showing 2 of 120/);
		assert.equal(observers.length, 1);
		assert.equal(observers[0].options.rootMargin, "240px 0px");
		await act(async () => {
			observers[0].callback([{ isIntersecting: true }]);
		});
		assert.equal(loadMoreCalls.length, 1);
		await click(buttonByText(host, "Load older conversations"));
		assert.equal(loadMoreCalls.length, 2);
		assert.equal(scrollIntoViewCalls, 0);
		assert.equal(scrollTopWrites, 0);
		await act(async () => root.unmount());
		assert.equal(observers[0].disconnected, true);

		const loadingFrame = await render({
			hasMore: true,
			loadingMore: true,
			totalCount: 120,
			onLoadMore: () => loadMoreCalls.push("ignored"),
		});
		assert.match(loadingFrame.host.textContent, /Loading older conversations/);
		assert.equal(
			buttonByText(loadingFrame.host, "Load older conversations"),
			undefined,
		);

		const errorFrame = await render({
			hasMore: true,
			totalCount: 120,
			loadMoreIssue: {
				message: "Could not read omp sessions.",
				detail: "cursor expired",
			},
			onLoadMore: () => loadMoreCalls.push("retry"),
		});
		assert.equal(rowBoxes(errorFrame.host).length, 2);
		assert.match(errorFrame.host.textContent, /Could not read omp sessions/);
		await errorFrame.click(
			buttonByText(
				errorFrame.host.querySelector("[data-import-pagination]"),
				"Retry",
			),
		);
		assert.equal(loadMoreCalls.at(-1), "retry");

		const searchingFrame = await render({
			query: "abc",
			searching: true,
			serverFiltered: true,
			totalCount: 120,
			hasMore: true,
		});
		assert.match(searchingFrame.host.textContent, /Searching conversations/);
		assert.doesNotMatch(searchingFrame.host.textContent, /No sessions match/);
		assert.doesNotMatch(searchingFrame.host.textContent, /Showing 2 of 120/);
		// An unmatched draft never claims the previous results or flashes an
		// empty state. Matching cached rows are provisional until confirmed.
		assert.equal(rowBoxes(searchingFrame.host).length, 0);
		const partial = await render({
			query: "First",
			searching: true,
			serverFiltered: true,
		});
		assert.equal(rowBoxes(partial.host).length, 1);
		assert.equal(rowBoxes(partial.host)[0].disabled, true);
		assert.equal(
			searchingFrame.host.querySelector("[data-import-pagination]"),
			null,
		);
		assert.equal(
			buttonByText(searchingFrame.host, "Select all shown").disabled,
			true,
		);
		assert.equal(
			buttonByText(searchingFrame.host, "Clear shown").disabled,
			true,
		);

		const emptySearchingFrame = await render({
			sessions: [],
			query: "abc",
			searching: true,
			serverFiltered: true,
		});
		assert.match(
			emptySearchingFrame.host.textContent,
			/Searching conversations/,
		);
		assert.doesNotMatch(
			emptySearchingFrame.host.textContent,
			/No sessions match/,
		);

		// R5: never render impossible "Showing 2 of 1" when totalCount is stale.
		const staleTotalFrame = await render({
			hasMore: true,
			totalCount: 1,
			onLoadMore: () => undefined,
		});
		assert.doesNotMatch(staleTotalFrame.host.textContent, /Showing 2 of/);

		// D5: load-more Retry respects browseLocked (starting/discovering).
		const lockedErrorFrame = await render({
			hasMore: true,
			starting: true,
			loadMoreIssue: { message: "Could not read omp sessions." },
			onLoadMore: () => undefined,
		});
		assert.equal(
			buttonByText(
				lockedErrorFrame.host.querySelector("[data-import-pagination]"),
				"Retry",
			).disabled,
			true,
		);

		const emptySearchFrame = await render({
			sessions: [],
			query: "missing",
			serverFiltered: true,
		});
		assert.match(emptySearchFrame.host.textContent, /No sessions match/);
		assert.doesNotMatch(
			emptySearchFrame.host.textContent,
			/No sessions found for omp/,
		);

		const failedSearchFrame = await render({
			sessions: [],
			query: "boom",
			serverFiltered: true,
			sessionIssue: { message: "Could not read omp sessions." },
		});
		assert.equal(
			failedSearchFrame.host.querySelector('input[type="search"]').disabled,
			false,
			"search input stays editable when a server search fails",
		);
	} finally {
		if (originalIO === undefined) {
			Reflect.deleteProperty(globalThis, "IntersectionObserver");
		} else {
			globalThis.IntersectionObserver = originalIO;
		}
	}
});
