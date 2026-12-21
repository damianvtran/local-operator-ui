import assert from "node:assert/strict";
import { unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

/*
 * The STATEFUL Settings import container. Timing tests substitute the imports
 * API; compatibility tests take the real API through the preload contract to
 * a synthetic wire peer. Both drive the shipped UI, proving which IDs are
 * reviewed and written and how the screen recovers from stale responses.
 */

const ROOT = process.cwd();
const bundlePath = join(
	ROOT,
	"scripts",
	`.import-section-test-${process.pid}.mjs`,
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
		// Detached accessors are not used here.
	}
}
globalThis.window = dom.window;
globalThis.document = dom.window.document;
// Radix sends a document event from its portal; Node's Event classes belong to a different realm.
globalThis.Event = dom.window.Event;
globalThis.CustomEvent = dom.window.CustomEvent;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.CSS = { escape: (value) => String(value) };
dom.window.Element.prototype.scrollIntoView = () => {};

const bundle = await build({
	stdin: {
		contents: `
			export { ImportSettingsSection } from "./src/renderer/src/features/settings/components/import-settings-section";
			export { setLocale } from "./src/i18n/locale";
			export { desktopEndpoint, desktopRequestSchema } from "./src/shared/desktop-contract";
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
	plugins: [
		{
			name: "mock-imports-api",
			setup(buildApi) {
				buildApi.onResolve({ filter: /^\.\/imports-api$/ }, () => ({
					path: "imports-api",
					namespace: "import-mock",
				}));
				buildApi.onLoad({ filter: /.*/, namespace: "import-mock" }, () => ({
					loader: "js",
					resolveDir: ROOT,
					contents: `
							import * as actual from "./src/renderer/src/features/settings/components/imports-api";
							const mock = () => globalThis.__importMock ?? actual;
							export const IMPORT_SESSIONS_PAGE_SIZE = actual.IMPORT_SESSIONS_PAGE_SIZE;
							export const fetchImportSources = (...args) => mock().fetchImportSources(...args);
							export const fetchImportSessions = (...args) => mock().fetchImportSessions(...args);
							export const checkImportSessions = (...args) =>
								(mock().checkImportSessions ?? actual.checkImportSessions)(...args);
							export const previewImport = (...args) => mock().previewImport(...args);
							export const startImport = (...args) => mock().startImport(...args);
							export const fetchImportJob = (...args) => mock().fetchImportJob(...args);
							export const cancelImport = (...args) => mock().cancelImport(...args);
						`,
				}));
			},
		},
	],
	write: false,
});
writeFileSync(bundlePath, bundle.outputFiles[0].text);
const {
	ImportSettingsSection,
	setLocale,
	desktopEndpoint,
	desktopRequestSchema,
} = await import(`file://${bundlePath}`);
const React = await import("react");
const { act } = React;
const { createRoot } = await import("react-dom/client");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const text = (node) => node.textContent ?? "";

const sources = [
	{
		source: "omp",
		label: "omp",
		root: "/home/user/.omp/agent",
		detected: true,
		sessionCount: 1,
		availability: "full",
		detail: "sessions/**/*.jsonl",
	},
	{
		source: "claude",
		label: "Claude Code",
		root: "/home/user/.claude",
		detected: true,
		sessionCount: 1,
		availability: "full",
		detail: "projects",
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
];
const secondSession = {
	...sessions[0],
	sourceId: "omp-two",
	title: "Second conversation",
	messageCount: 4,
};
const claudeSession = {
	...sessions[0],
	source: "claude",
	title: "Claude conversation",
};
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
const result = {
	jobId: "job-1",
	state: "done",
	sessions: [
		{
			source: "omp",
			sourceId: "omp-one",
			targetSessionId: "target-one",
			outcome: "imported",
			messages: 4,
			compactions: 1,
			redactions: 0,
			skipped: 0,
			warnings: [],
		},
	],
	messages: 4,
	compactions: 1,
	memoryImported: 0,
	memorySkipped: 0,
	memoryReviewPath: "",
	instructionReviewPath: "",
	redactions: 0,
	warnings: [],
	error: "",
};
const running = {
	jobId: "job-1",
	state: "running",
	phase: "importing",
	source: "omp",
	sessionId: "omp-one",
	completed: 0,
	total: 1,
	results: [],
	warnings: [],
	error: "",
	startedAt: 0,
	updatedAt: 0,
};

const requestedCount = (request) =>
	Object.values(request.sessionIds).flat().length;
const makeMock = (overrides = {}) => {
	const calls = {
		sources: 0,
		sessions: [],
		preview: [],
		start: [],
		job: 0,
		cancel: [],
	};
	const mock = {
		fetchImportSources: async () => {
			calls.sources += 1;
			return { sources, supportsSourceScopedBatches: true };
		},
		fetchImportSessions: async (source) => {
			calls.sessions.push(source);
			return {
				sessions:
					source === "omp" ? [...sessions, secondSession] : [claudeSession],
				complete: true,
			};
		},
		previewImport: async (request) => {
			calls.preview.push(request);
			return { ...preview, totalSessions: requestedCount(request) };
		},
		startImport: async (request) => {
			calls.start.push(request);
			return "job-1";
		},
		fetchImportJob: async () => {
			calls.job += 1;
			return { ...running, state: "done", completed: 1, result };
		},
		cancelImport: async (id) => {
			calls.cancel.push(id);
		},
		...overrides,
	};
	return { mock, calls };
};

let root;
let host;
const mount = async (mock) => {
	globalThis.__importMock = mock;
	host = document.createElement("div");
	document.body.innerHTML = "";
	document.body.appendChild(host);
	root = createRoot(host);
	await act(async () => {
		root.render(React.createElement(ImportSettingsSection));
	});
};
const click = async (node) => {
	await act(async () => {
		node.dispatchEvent(
			new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }),
		);
	});
};
const waitFor = async (predicate, label, timeout = 6000) => {
	const started = Date.now();
	while (Date.now() - started < timeout) {
		await act(async () => {
			await sleep(40);
		});
		if (predicate()) return;
	}
	throw new Error(`timed out waiting for ${label}: ${text(host)}`);
};
const buttonContaining = (needle) =>
	[...host.querySelectorAll("button")].find((node) =>
		text(node).includes(needle),
	);
const unmount = async () => {
	if (root) await act(async () => root.unmount());
	root = undefined;
};

beforeEach(async () => {
	await unmount();
	Reflect.deleteProperty(dom.window, "api");
});

after(async () => {
	await unmount();
	dom.window.close();
	try {
		unlinkSync(bundlePath);
	} catch {
		// Already gone.
	}
});

const row = (id) =>
	[...host.querySelectorAll("[data-import-sessions] [role=checkbox]")].find(
		(box) =>
			document.getElementById(box.getAttribute("aria-labelledby"))
				?.textContent === id,
	);
const selectFirst = () => click(row("First conversation"));
const mounted = async (mock) => {
	await mount(mock);
	await waitFor(() => row("First conversation"), "initial sessions");
};
const importButton = () => host.querySelector("[data-import-start]");
const ready = () =>
	waitFor(() => importButton()?.disabled === false, "review ready");
const setFilter = async (value) => {
	const input = host.querySelector('input[type="search"]');
	await act(async () => {
		Object.getOwnPropertyDescriptor(
			dom.window.HTMLInputElement.prototype,
			"value",
		).set.call(input, value);
		input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
	});
};
const chooseSource = async (label) => {
	const button = [...host.querySelectorAll('[role="radio"]')].find(
		(node) => node.querySelector("bdi")?.textContent === label,
	);
	assert.ok(button, `the source switcher offers ${label}`);
	await click(button);
	assert.equal(button.getAttribute("aria-checked"), "true");
};
const jointRequest = {
	sources: ["claude", "omp"],
	sessionIds: { claude: ["omp-one"], omp: ["omp-one"] },
};

const deferred = () => {
	let resolve;
	const promise = new Promise((done) => {
		resolve = done;
	});
	return { promise, resolve };
};

test("one approval starts exactly the reviewed collection even on a double click", async () => {
	const { mock, calls } = makeMock();
	const start = deferred();
	mock.startImport = (request) => {
		calls.start.push(request);
		return start.promise;
	};
	await mounted(mock);
	assert.equal(importButton(), null);
	assert.equal(calls.preview.length, 0);
	await selectFirst();
	await ready();
	await chooseSource("Claude Code");
	await waitFor(() => row("Claude conversation"), "Claude sessions");
	assert.equal(
		calls.preview.length,
		1,
		"browsing another source kept the same preview",
	);
	assert.equal(
		row("Claude conversation").getAttribute("aria-checked"),
		"false",
	);
	await click(row("Claude conversation"));
	await ready();
	assert.deepEqual(calls.preview.at(-1), jointRequest);
	assert.ok(text(host).includes("2 sessions from Claude Code, omp"));
	assert.equal(
		host.querySelectorAll('[role="checkbox"]').length,
		1,
		"the only checkbox is selection, not approval",
	);
	const approve = importButton();
	await act(async () => {
		approve.click();
		approve.click();
	});
	assert.deepEqual(calls.start, [jointRequest]);
	assert.equal(
		host.querySelector('[role="radio"]').disabled,
		true,
		"writing locks the browse controls before a job ID returns",
	);
	await act(async () => start.resolve("job-1"));
	await waitFor(() => text(host).includes("Import result"), "completion");
	assert.equal(calls.start.length, 1);
});

const wireSessions = [...sessions, secondSession, claudeSession].map((row) => ({
	source: row.source,
	source_id: row.sourceId,
	title: row.title,
	cwd: row.cwd,
	created_ts: row.createdTs,
	updated_ts: row.updatedTs,
	message_count: row.messageCount,
	compaction_count: row.compactionCount,
	kind: row.kind,
	availability: row.availability,
	parent_source_id: row.parentSourceId,
}));
const bridgeBody = (sessionIds) => ({
	sources: Object.keys(sessionIds),
	session_ids: sessionIds,
	all: false,
	include_subagents: false,
	include_cleared_segments: false,
	include_memory: true,
	include_instructions: true,
	...(Object.keys(sessionIds).length > 1
		? { require_source_scoped_batches: true }
		: {}),
});
const ok = (result) => ({ status: 200, body: { result } });

const mountBridge = async ({ support, partial = false, descendants } = {}) => {
	const calls = { preview: [], start: [], acceptedStarts: [] };
	const capabilities = { support, startFailures: [], issueToken: true };
	const oldCoreRefuses = (body) =>
		capabilities.support !== true &&
		Object.hasOwn(body, "require_source_scoped_batches");
	const unrecognizedMarker = {
		status: 422,
		body: { detail: "Extra inputs are not permitted" },
	};
	let started = [];
	dom.window.api = {
		desktop: {
			request: async (raw) => {
				const request = desktopRequestSchema.parse(raw);
				const endpoint = desktopEndpoint(request);
				switch (request.op) {
					case "imports.sources":
						assert.equal(endpoint.method, "GET");
						assert.equal(
							endpoint.path,
							"/v1/desktop/imports/sources?presence_only=true",
						);
						return ok({
							sources: sources.map(({ sessionCount, ...source }) => ({
								...source,
								session_count: capabilities.support ? null : sessionCount,
								supports_subagent_expansion:
									source.source === "omp" && Boolean(descendants),
								availability: capabilities.support ? null : source.availability,
							})),
							...(capabilities.support === undefined
								? {}
								: { supports_source_scoped_batches: capabilities.support }),
						});
					case "imports.sessions":
						assert.equal(
							endpoint.path,
							`/v1/desktop/imports/sessions?source=${request.source}`,
						);
						return ok({
							sessions: wireSessions.filter(
								(row) => row.source === request.source,
							),
						});
					case "imports.preview":
						assert.equal(endpoint.path, "/v1/desktop/imports/preview");
						calls.preview.push(endpoint.body);
						if (oldCoreRefuses(endpoint.body)) return unrecognizedMarker;
						return ok({
							total_sessions: Object.values(endpoint.body.session_ids).flat()
								.length,
							...(endpoint.body.include_subagents && descendants
								? {
										...(capabilities.issueToken && {
											preview_token: `review-${calls.preview.length}`,
										}),
										sessions: [wireSessions[0], ...descendants],
										total_sessions: 1 + descendants.length,
									}
								: {}),
							total_messages: 4,
							message_counts_estimated: true,
							total_compactions: 1,
							total_memory_records: 3,
							projected_memory_tokens: 1250,
							projected_global_tokens: 0,
							warnings: [],
							instruction_review_paths: ["/fixture/private/instructions.md"],
						});
					case "imports.start":
						assert.equal(endpoint.method, "POST");
						assert.equal(endpoint.path, "/v1/desktop/imports/jobs");
						calls.start.push(endpoint.body);
						if (oldCoreRefuses(endpoint.body)) return unrecognizedMarker;
						if (capabilities.startFailures.length) {
							return { status: capabilities.startFailures.shift(), body: {} };
						}
						calls.acceptedStarts.push(endpoint.body);
						started = wireSessions.filter((row) =>
							endpoint.body.session_ids[row.source]?.includes(row.source_id),
						);
						return ok({ job_id: "bridge-job" });
					case "imports.status": {
						const rows = started.map((row, index) => ({
							source: row.source,
							source_id: row.source_id,
							target_session_id: index && partial ? "" : `target-${row.source}`,
							outcome: index && partial ? "failed" : "imported",
							messages: index && partial ? 0 : 4,
							compactions: 0,
							redactions: 0,
							skipped: 0,
							warnings:
								index && partial
									? ["Read failed at /fixture/private/transcript"]
									: [],
						}));
						return ok({
							job_id: "bridge-job",
							state: "done",
							phase: "done",
							source: "",
							session_id: "",
							completed: rows.length,
							total: rows.length,
							results: rows,
							warnings: [],
							error: "",
							started_at: 0,
							updated_at: 0,
							...(partial && {
								result: {
									job_id: "bridge-job",
									state: "done",
									sessions: rows,
									messages: 4,
									compactions: 0,
									memory_imported: 0,
									memory_skipped: 0,
									memory_review_path: "",
									instruction_review_path: "",
									redactions: 0,
									warnings: [],
									error: "",
								},
							}),
						});
					}
					default:
						throw new Error(`Unexpected bridge op: ${request.op}`);
				}
			},
		},
	};
	await mounted();
	return { calls, capabilities };
};

const actionText = () => text(host.querySelector("[data-import-actions]"));
const chooseClaude = async () => {
	await chooseSource("Claude Code");
	await waitFor(() => row("Claude conversation"), "Claude sessions");
};

test("expansion is per-source, opt-in and pins the previewed descendants through the real bridge", async () => {
	const descendants = Array.from({ length: 98 }, (_, index) => ({
		...wireSessions[0],
		kind: "subagent",
		source_id: `child-${index}`,
		parent_source_id: index === 0 ? "child-1" : "omp-one",
	}));
	const { calls } = await mountBridge({ support: true, descendants });
	const toggle = () => host.querySelector('[role="switch"]');
	assert.equal(toggle().getAttribute("aria-checked"), "false");
	await chooseClaude();
	assert.equal(toggle(), null, "a source that cannot expand has no switch");
	await chooseSource("omp");
	await selectFirst();
	await ready();
	const parents = bridgeBody({ omp: ["omp-one"] });
	assert.deepEqual(calls.preview, [parents]);
	await click(toggle());
	assert.equal(
		importButton().disabled,
		true,
		"an earlier approval never authorizes a larger import",
	);
	await ready();
	assert.deepEqual(calls.preview.at(-1), {
		...parents,
		include_subagents: true,
	});
	assert.ok(actionText().includes("99 sessions from omp"));
	assert.ok(toggle().closest("label").textContent.includes("(+98)"));
	assert.equal(text(importButton()), "Import 99 sessions");
	await click(importButton());
	assert.equal(calls.start.length, 1);
	const body = calls.start[0];
	assert.deepEqual(body, {
		...parents,
		include_subagents: true,
		preview_token: "review-2",
		session_ids: { omp: body.session_ids.omp },
	});
	assert.deepEqual(
		[...body.session_ids.omp].sort(),
		["omp-one", ...descendants.map((row) => row.source_id)].sort(),
	);
	assert.ok(actionText().includes("0 of 99 sessions"));
});

test("an opted-in preview needs a token even when no children were found", async () => {
	const { calls, capabilities } = await mountBridge({
		support: true,
		descendants: [],
	});
	capabilities.issueToken = false;
	await click(host.querySelector('[role="switch"]'));
	await selectFirst();
	await waitFor(() => calls.preview.length === 1, "tokenless preview");
	assert.equal(importButton().disabled, true);
	await click(importButton());
	assert.deepEqual(calls.start, []);
	capabilities.issueToken = true;
	await click(buttonContaining("Refresh"));
	await ready();
	await click(importButton());
	assert.deepEqual(calls.start, [
		{
			...bridgeBody({ omp: ["omp-one"] }),
			include_subagents: true,
			preview_token: "review-2",
		},
	]);
});

test("busy admission retains a review; stale admission requires a fresh preview and another click", async () => {
	const descendants = [];
	const { calls, capabilities } = await mountBridge({
		support: true,
		descendants,
	});
	capabilities.startFailures.push(409, 422);
	await click(host.querySelector('[role="switch"]'));
	await selectFirst();
	await ready();
	await click(importButton());
	assert.equal(importButton().disabled, false);
	assert.equal(calls.preview.length, 1);
	descendants.push({
		...wireSessions[0],
		source_id: "new-child",
		kind: "subagent",
		parent_source_id: "omp-one",
	});
	await click(importButton());
	assert.equal(importButton().disabled, true);
	await ready();
	assert.equal(text(importButton()), "Import 2 sessions");
	assert.deepEqual(
		calls.preview,
		Array(2).fill({
			...bridgeBody({ omp: ["omp-one"] }),
			include_subagents: true,
		}),
	);
	assert.deepEqual(
		calls.start.map((body) => body.preview_token),
		["review-1", "review-1"],
	);
	assert.deepEqual(calls.acceptedStarts, []);
	await click(importButton());
	assert.deepEqual(calls.acceptedStarts, [
		{
			...bridgeBody({ omp: ["omp-one", "new-child"] }),
			include_subagents: true,
			preview_token: "review-2",
		},
	]);
});

test("a disconnected child cannot authorize a write and toggling off restores the parent-only request", async () => {
	const { calls } = await mountBridge({
		support: true,
		descendants: [
			{
				...wireSessions[0],
				kind: "subagent",
				source_id: "other",
				parent_source_id: "unselected",
			},
		],
	});
	const toggle = host.querySelector('[role="switch"]');
	await click(toggle);
	await selectFirst();
	await waitFor(
		() => actionText().includes("no longer available"),
		"unsafe preview rejected",
	);
	assert.equal(importButton().disabled, true);
	assert.deepEqual(calls.start, []);
	await click(toggle);
	await ready();
	await click(importButton());
	assert.deepEqual(calls.start, [bridgeBody({ omp: ["omp-one"] })]);
});

test("older bridge never previews or starts duplicate IDs across sources", async () => {
	const { calls } = await mountBridge();
	assert.equal(host.querySelector('[role="switch"]'), null);
	await selectFirst();
	await ready();
	await chooseClaude();
	assert.equal(
		importButton(),
		null,
		"an inactive selection cannot be approved",
	);
	await click(row("Claude conversation"));
	await ready();
	assert.match(actionText(), /1 session from Claude Code/);
	assert.doesNotMatch(actionText(), /\bomp\b/);
	await chooseSource("omp");
	assert.equal(
		importButton().disabled,
		true,
		"the same ID needs a new preview for omp",
	);
	await ready();
	assert.equal(row("First conversation").getAttribute("aria-checked"), "true");
	await chooseClaude();
	await ready();
	const omp = bridgeBody({ omp: ["omp-one"] });
	const claude = bridgeBody({ claude: ["omp-one"] });
	assert.deepEqual(calls.preview, [omp, claude, omp, claude]);
	assert.deepEqual(calls.start, []);
	await click(importButton());
	await waitFor(
		() => buttonContaining("Import more conversations"),
		"legacy result",
	);
	assert.deepEqual(calls.start, [claude]);
	await click(buttonContaining("Import more conversations"));
	await waitFor(() => row("Claude conversation"), "reconciled Claude sessions");
	await chooseSource("omp");
	await ready();
	assert.equal(row("First conversation").getAttribute("aria-checked"), "true");
});

test("a modern bridge copies the reviewed duplicate IDs in one job and shows its partial outcome", async () => {
	const { calls } = await mountBridge({ support: true, partial: true });
	await selectFirst();
	await ready();
	await chooseClaude();
	assert.equal(
		importButton().disabled,
		false,
		"browsing does not change modern scope",
	);
	await click(row("Claude conversation"));
	await ready();
	assert.match(actionText(), /2 sessions from Claude Code, omp/);
	assert.match(actionText(), /3 memory records · ~1,250 tokens/);
	assert.match(actionText(), /Instructions saved for review/);
	assert.doesNotMatch(actionText(), /\/fixture\/private/);
	const body = bridgeBody(jointRequest.sessionIds);
	assert.deepEqual(calls.preview.at(-1), body);
	assert.deepEqual(calls.start, []);
	await click(importButton());
	await waitFor(
		() => buttonContaining("Import more conversations"),
		"partial result",
	);
	assert.deepEqual(calls.start, [body]);
	assert.match(actionText(), /imported: 1, failed: 1/);
	assert.ok(buttonContaining("Retry"));
	assert.doesNotMatch(actionText(), /done|\/fixture\/private/);
	assert.equal(host.querySelector("details").open, false);
	assert.match(
		text(host.querySelector("details")),
		/\/fixture\/private\/transcript/,
	);
});

test("a stale mixed approval cannot write against an older core; refresh narrows the scope", async () => {
	const { calls, capabilities } = await mountBridge({ support: true });
	await selectFirst();
	await ready();
	await chooseClaude();
	await click(row("Claude conversation"));
	await ready();
	const staleBody = bridgeBody(jointRequest.sessionIds);
	capabilities.support = "true"; // Only the JSON boolean true can enable a batch.
	await click(importButton());
	await waitFor(
		() => actionText().includes("Could not start the import"),
		"legacy rejection",
	);
	assert.deepEqual(calls.start, [staleBody]);
	assert.deepEqual(
		calls.acceptedStarts,
		[],
		"the legacy backend made no write",
	);
	const priorApproval = importButton();
	const refresh = buttonContaining("Refresh");
	await act(async () => {
		refresh.click();
		priorApproval.click();
	});
	assert.deepEqual(calls.start, [staleBody]);
	await ready();
	assert.match(actionText(), /1 session from Claude Code/);
	const body = bridgeBody({ claude: ["omp-one"] });
	assert.deepEqual(calls.preview.slice(-2), [staleBody, body]);
	await click(importButton());
	assert.deepEqual(calls.start, [staleBody, body]);
	assert.deepEqual(calls.acceptedStarts, [body]);
});

test("search, bulk select and clear affect only matches in the current source", async () => {
	const { mock, calls } = makeMock();
	await mounted(mock);
	await click(buttonContaining("Select all shown"));
	await ready();
	await chooseSource("Claude Code");
	await waitFor(() => row("Claude conversation"), "Claude sessions");
	await click(buttonContaining("Select all shown"));
	await ready();
	assert.equal(requestedCount(calls.preview.at(-1)), 3);
	await chooseSource("omp");
	await waitFor(() => row("First conversation"), "omp sessions");
	assert.equal(row("First conversation").getAttribute("aria-checked"), "true");
	await setFilter("/work/one");
	assert.match(text(host), /No sessions match/);
	await setFilter("First");
	assert.equal(row("Second conversation"), undefined);
	await click(buttonContaining("Clear shown"));
	await ready();
	assert.deepEqual(calls.preview.at(-1), {
		...jointRequest,
		sessionIds: { claude: ["omp-one"], omp: ["omp-two"] },
	});
	await click(buttonContaining("Select all shown"));
	await ready();
	assert.deepEqual(calls.preview.at(-1), {
		...jointRequest,
		sessionIds: { claude: ["omp-one"], omp: ["omp-one", "omp-two"] },
	});
});

test("selection changes synchronously invalidate even the prior rendered approval", async () => {
	const { mock, calls } = makeMock();
	const second = deferred();
	const previewRead = mock.previewImport;
	mock.previewImport = async (request) => {
		const reply = await previewRead(request);
		return reply.totalSessions === 2 ? second.promise : reply;
	};
	await mounted(mock);
	await selectFirst();
	await ready();
	const prior = importButton();
	const choice = row("Second conversation");
	await act(async () => {
		choice.click();
		prior.click();
	});
	assert.equal(
		calls.start.length,
		0,
		"the old DOM cannot approve a newly changed selection",
	);
	assert.equal(importButton().disabled, true);
	assert.match(text(host), /Building the preview/);
	await waitFor(() => calls.preview.length === 2, "new review request");
	await act(async () => second.resolve({ ...preview, totalSessions: 2 }));
	await ready();
	assert.equal(calls.start.length, 0, "a fresh review does not auto-start");
});

test("an out-of-order preview response cannot overwrite the current review", async () => {
	const { mock, calls } = makeMock();
	const first = deferred();
	const second = deferred();
	mock.previewImport = (request) => {
		calls.preview.push(request);
		return (calls.preview.length === 1 ? first : second).promise;
	};
	await mounted(mock);
	await selectFirst();
	await waitFor(() => calls.preview.length === 1, "in-flight first review");
	await click(row("Second conversation"));
	await waitFor(() => calls.preview.length === 2, "in-flight second review");
	await act(async () =>
		second.resolve({ ...preview, totalSessions: 2, totalMessages: 8 }),
	);
	await ready();
	await act(async () => first.resolve({ ...preview, totalMessages: 154 }));
	assert.match(text(host), /2 sessions from omp/);
	assert.match(text(host.querySelector("details")), /8 messages/);
	assert.doesNotMatch(text(host), /154 messages/);
	assert.equal(importButton().disabled, false);
	assert.equal(calls.preview.length, 2);
});

test("a failed review is stable and Retry rebuilds it without rescanning stores", async () => {
	const { mock, calls } = makeMock();
	const previewRead = mock.previewImport;
	mock.previewImport = async (request) => {
		const value = await previewRead(request);
		if (calls.preview.length === 1) throw new Error("preview refused");
		return value;
	};
	await mounted(mock);
	await selectFirst();
	await waitFor(
		() => text(host).includes("Could not build the preview"),
		"inline error",
	);
	assert.equal(importButton().disabled, true);
	await act(async () => sleep(320));
	assert.equal(
		calls.preview.length,
		1,
		"a settled failure does not retry on a loop",
	);
	const retry = buttonContaining("Retry");
	assert.ok(retry.closest("[data-import-actions]"));
	await click(retry);
	await ready();
	assert.equal(calls.preview.length, 2);
	assert.equal(calls.sources, 1);
	assert.doesNotMatch(text(host), /Could not build the preview/);
});

test("Refresh preserves picks on a probe failure but clears a confirmed missing store", async () => {
	const { mock, calls } = makeMock();
	await mounted(mock);
	await selectFirst();
	await ready();
	await chooseSource("Claude Code");
	await waitFor(() => row("Claude conversation"), "Claude sessions");
	await click(row("Claude conversation"));
	await ready();
	let found = sources.slice(0, 1);
	mock.fetchImportSources = async () => ({
		sources: found,
		supportsSourceScopedBatches: true,
	});
	await click(buttonContaining("Refresh"));
	await waitFor(
		() => text(host).includes("Could not read Claude Code sessions"),
		"failed probe",
	);
	assert.ok(text(host).includes("2 sessions from Claude Code, omp"));
	assert.equal(row("Claude conversation").getAttribute("aria-checked"), "true");
	assert.equal(buttonContaining("Clear shown").disabled, false);
	assert.equal(importButton().disabled, true);
	await click(importButton());
	await chooseSource("omp");
	assert.equal(
		importButton().disabled,
		true,
		"an inactive missing pick still blocks approval",
	);
	await chooseSource("Claude Code");
	assert.equal(calls.start.length, 0);
	assert.equal(calls.preview.length, 2);
	found = sources;
	await click(buttonContaining("Refresh"));
	await ready();
	assert.deepEqual(calls.preview.at(-1), jointRequest);
	found = [{ ...sources[0], detected: false }, sources[1]];
	await click(buttonContaining("Refresh"));
	await ready();
	assert.deepEqual(calls.preview.at(-1).sessionIds, { claude: ["omp-one"] });
});

test("a short listing keeps stale picks removable alongside fresh siblings until recovery", async () => {
	const { mock, calls } = makeMock();
	const original = mock.fetchImportSessions;
	await mounted(mock);
	await selectFirst();
	await ready();
	mock.fetchImportSessions = async () => ({
		sessions: [secondSession],
		complete: false,
	});
	await click(buttonContaining("Refresh"));
	await waitFor(
		() => text(host).includes("Could not read omp sessions"),
		"short list",
	);
	assert.equal(row("First conversation").getAttribute("aria-checked"), "true");
	assert.equal(importButton().disabled, true);
	await click(row("Second conversation"));
	assert.equal(importButton().disabled, true);
	await click(row("First conversation"));
	assert.equal(
		row("First conversation"),
		undefined,
		"stale row cannot be reselected",
	);
	await ready();
	assert.deepEqual(calls.preview.at(-1).sessionIds, { omp: ["omp-two"] });
	mock.fetchImportSessions = async () => {
		throw new Error("unavailable");
	};
	await click(buttonContaining("Refresh"));
	assert.equal(row("Second conversation").getAttribute("aria-checked"), "true");
	assert.equal(importButton().disabled, true);
	await click(buttonContaining("Clear shown"));
	assert.equal(importButton(), null);
	mock.fetchImportSessions = original;
	await click(buttonContaining("Refresh"));
	await waitFor(() => row("First conversation"), "recovery");
	assert.equal(
		row("Second conversation").getAttribute("aria-checked"),
		"false",
	);
	assert.equal(calls.start.length, 0);
});

test("a short preview cannot start; Refresh reconciles missing IDs on inactive sources", async () => {
	const { mock, calls } = makeMock();
	const read = mock.fetchImportSessions;
	let disappeared = false;
	mock.fetchImportSessions = (source) => {
		if (source !== "omp" || !disappeared) return read(source);
		calls.sessions.push(source);
		return Promise.resolve({ sessions: [secondSession], complete: true });
	};
	mock.previewImport = async (request) => {
		calls.preview.push(request);
		return {
			...preview,
			totalSessions:
				requestedCount(request) -
				(disappeared && request.sources.includes("omp") ? 1 : 0),
		};
	};
	await mounted(mock);
	await selectFirst();
	await ready();
	await chooseSource("Claude Code");
	await waitFor(() => row("Claude conversation"), "Claude sessions");
	disappeared = true;
	await click(row("Claude conversation"));
	await waitFor(
		() => text(host).includes("no longer available"),
		"short preview warning",
	);
	assert.equal(importButton().disabled, true);
	await click(importButton());
	assert.equal(calls.start.length, 0);
	await click(buttonContaining("Refresh"));
	await ready();
	assert.deepEqual(calls.preview.at(-1), {
		sources: ["claude"],
		sessionIds: { claude: ["omp-one"] },
	});
	assert.deepEqual(calls.sessions.slice(0, 2), ["omp", "claude"]);
	assert.deepEqual(calls.sessions.slice(2).sort(), ["claude", "omp"]);
});

test("start failure returns to the same review; only Import retries the write", async () => {
	const { mock, calls } = makeMock();
	const start = mock.startImport;
	mock.startImport = async (request) => {
		const job = await start(request);
		if (calls.start.length === 1) throw new Error("job refused");
		return job;
	};
	await mounted(mock);
	await selectFirst();
	await ready();
	await click(importButton());
	await waitFor(
		() => text(host).includes("Could not start the import"),
		"start error",
	);
	assert.equal(importButton().disabled, false);
	assert.equal(calls.preview.length, 1);
	await click(importButton());
	await waitFor(() => text(host).includes("Import result"), "retried job");
	assert.deepEqual(calls.start, [calls.preview[0], calls.preview[0]]);
});

test("a failed job read keeps the running monitor and Retry reads progress only", async () => {
	const { mock, calls } = makeMock();
	mock.fetchImportJob = async () => {
		calls.job += 1;
		if (calls.job === 1) throw new Error("transient desktop read");
		return { ...running, state: "done", result };
	};
	await mounted(mock);
	await selectFirst();
	await ready();
	await click(importButton());
	await waitFor(
		() => text(host).includes("Could not read import progress"),
		"poll error",
	);
	assert.match(text(host), /Cancel import/);
	assert.equal(
		host.querySelector('[role="radiogroup"]'),
		null,
		"browsing cannot drop the running monitor",
	);
	await click(buttonContaining("Retry"));
	await waitFor(() => text(host).includes("Import result"), "recovered result");
	assert.equal(calls.job, 2);
	assert.equal(calls.start.length, 1);
	assert.doesNotMatch(text(host), /Could not read import progress/);
});

test("cancel errors can be retried; a partial mixed-source job retains its rows and retries by review", async () => {
	const { mock, calls } = makeMock();
	let cancelled = false;
	mock.cancelImport = async (id) => {
		calls.cancel.push(id);
		if (calls.cancel.length === 1) throw new Error("cancellation unavailable");
		cancelled = true;
	};
	mock.fetchImportJob = async () =>
		cancelled
			? {
					...running,
					state: "cancelled",
					completed: 1,
					total: 2,
					results: result.sessions,
				}
			: { ...running, source: "claude", total: 2, sessionId: "omp-one" };
	await mounted(mock);
	await selectFirst();
	await ready();
	await chooseSource("Claude Code");
	await waitFor(() => row("Claude conversation"), "Claude sessions");
	await click(row("Claude conversation"));
	await ready();
	await click(importButton());
	await waitFor(
		() => text(host).includes("0 of 2 sessions · Claude Code"),
		"Claude progress",
	);
	await click(buttonContaining("Cancel import"));
	await waitFor(
		() => text(host).includes("Could not cancel the import"),
		"cancel failure",
	);
	const cancel = buttonContaining("Cancel import");
	await act(async () => {
		cancel.click();
		cancel.click();
	});
	assert.deepEqual(calls.cancel, ["job-1", "job-1"]);
	await waitFor(
		() => text(host).includes("1 of 2 sessions"),
		"partial result without nested report",
	);
	assert.match(text(host), /cancelled · 1 of 2 sessions/);
	assert.match(text(host.querySelector("details")), /omp-one/);
	await click(buttonContaining("Retry"));
	await ready();
	assert.deepEqual(calls.preview.at(-1), jointRequest);
	assert.equal(
		calls.start.length,
		1,
		"retry returns to review without a write",
	);
});

test("Refresh and language changes reload discovery without default selection", async () => {
	const { mock, calls } = makeMock();
	await mounted(mock);
	await click(buttonContaining("Refresh"));
	await waitFor(
		() => calls.sources === 2 && calls.sessions.length === 2,
		"refresh",
	);
	assert.equal(importButton(), null);
	try {
		await act(async () => setLocale("fr"));
		await waitFor(
			() => calls.sources === 3 && calls.sessions.length === 3,
			"locale reload",
		);
		assert.equal(calls.preview.length, 0);
	} finally {
		await act(async () => setLocale("en"));
	}
});

test("Import more resets the collection; selecting the same IDs requires a new review", async () => {
	const { mock, calls } = makeMock();
	await mounted(mock);
	await selectFirst();
	await ready();
	await click(importButton());
	await waitFor(() => buttonContaining("Import more conversations"), "result");
	await click(buttonContaining("Import more conversations"));
	await waitFor(() => row("First conversation"), "fresh sessions");
	assert.equal(importButton(), null);
	await selectFirst();
	await ready();
	assert.equal(calls.preview.length, 2);
	assert.deepEqual(calls.preview[0], calls.preview[1]);
});

const thirdSession = {
	...sessions[0],
	sourceId: "omp-three",
	title: "Third conversation",
	updatedTs: 1_759_900_000,
};
const fourthSession = {
	...sessions[0],
	sourceId: "omp-four",
	title: "Fourth conversation",
	updatedTs: 1_759_800_000,
};
const claudeOlder = {
	...claudeSession,
	sourceId: "claude-old",
	title: "Older Claude conversation",
	updatedTs: 1_759_700_000,
};

const page = (rows, more = false) => ({
	sessions: rows,
	complete: true,
	paginated: true,
	hasMore: more,
	nextCursor: more ? "next" : null,
	totalCount: rows.length + Number(more),
});
const paginatedDiscovery = async () => ({
	sources,
	supportsSessionPagination: true,
	supportsSourceScopedBatches: true,
});

test("search accepts typing during discovery, filters a complete page locally, and refresh invalidates it", async () => {
	const discovery = deferred();
	const reads = [];
	const { mock } = makeMock({
		fetchImportSources: () => discovery.promise,
		fetchImportSessions: async (_, options) => {
			reads.push(options);
			return page(
				reads.length === 1 ? [sessions[0], secondSession] : [sessions[0]],
			);
		},
	});
	await mount(mock);
	const input = host.querySelector('input[type="search"]');
	assert.equal(input.disabled, false);
	await setFilter("Sec");
	// No query or base page should start until the first source is known.
	assert.equal(reads.length, 0);
	await setFilter("");
	await act(async () => discovery.resolve(await paginatedDiscovery()));
	await setFilter("secON");
	assert.ok(row("Second conversation"));
	assert.equal(row("First conversation"), undefined);
	assert.equal(input.getAttribute("aria-busy"), "false");
	assert.deepEqual(reads, [{ limit: 50 }]);
	await click(buttonContaining("Refresh"));
	await waitFor(
		() => text(host).includes("No sessions match"),
		"refreshed matches",
	);
	assert.equal(input.value, "secON");
	await click(host.querySelector('[aria-label="Clear search"]'));
	assert.equal(input.value, "");
	assert.equal(document.activeElement, input);
	await act(async () => {
		input.dispatchEvent(
			new dom.window.KeyboardEvent("keydown", {
				key: "ArrowDown",
				bubbles: true,
				cancelable: true,
			}),
		);
	});
	assert.equal(document.activeElement, row("First conversation"));
	assert.equal(row("Second conversation"), undefined);
});

test("queued discovery typing follows the first source and Refresh fallback restores only its draft", async () => {
	const first = deferred();
	const refresh = deferred();
	const scans = [first, refresh];
	const queries = [];
	const { mock } = makeMock({
		fetchImportSources: () => scans.shift()?.promise ?? paginatedDiscovery(),
		fetchImportSessions: async (source, options) => {
			if (options.query) queries.push([source, options.query]);
			return page([source === "omp" ? sessions[0] : claudeSession], true);
		},
	});
	await mount(mock);
	const input = host.querySelector('input[type="search"]');
	await setFilter("rootneedle");
	assert.deepEqual(queries, []);
	await act(async () => first.resolve(await paginatedDiscovery()));
	await waitFor(() => queries.length === 1, "initial queued query");
	await chooseClaude();
	assert.equal(input.value, "");
	await setFilter("other");
	await click(buttonContaining("Refresh"));
	await setFilter("otherdraft");
	await act(async () =>
		refresh.resolve({
			...(await paginatedDiscovery()),
			sources: [sources[0]],
		}),
	);
	await waitFor(() => queries.length === 3, "fallback search");
	assert.equal(input.value, "rootneedle");
	assert.deepEqual(queries, [
		["omp", "rootneedle"],
		["claude", "other"],
		["omp", "rootneedle"],
	]);
	await click(buttonContaining("Refresh"));
	await chooseSource("Claude Code");
	assert.equal(input.value, "otherdraft");
	assert.deepEqual(queries.at(-1), ["claude", "otherdraft"]);
});

test("an off-page query is cancellable; return to a source restores only its own hits, and Refresh rereads", async () => {
	const stale = deferred();
	const switched = deferred();
	const queries = [];
	const { mock } = makeMock({
		fetchImportSources: paginatedDiscovery,
		fetchImportSessions: async (source, options) => {
			if (options.query) {
				queries.push(options.query);
				if (options.query === "abandoned") return stale.promise;
				if (options.query === "switch") return switched.promise;
				return page([{ ...fourthSession, source }]);
			}
			return page([source === "omp" ? sessions[0] : claudeSession], true);
		},
	});
	await mounted(mock);
	const input = host.querySelector('input[type="search"]');
	await setFilter("abandoned");
	assert.deepEqual(queries, ["abandoned"]);
	assert.equal(input.getAttribute("aria-busy"), "true");
	assert.ok(text(host).includes("Searching conversations"));
	await act(async () =>
		input.dispatchEvent(
			new dom.window.KeyboardEvent("keydown", {
				key: "Escape",
				bubbles: true,
				cancelable: true,
			}),
		),
	);
	assert.equal(input.value, "");
	await act(async () => stale.resolve(page([thirdSession])));
	assert.ok(row("First conversation"));
	assert.equal(row("Third conversation"), undefined);
	await setFilter("switch");
	await chooseClaude();
	await act(async () => switched.resolve(page([thirdSession])));
	assert.equal(input.value, "");
	assert.equal(row("Third conversation"), undefined);
	await setFilter("four");
	await waitFor(() => row("Fourth conversation"), "off-page partial title");
	await chooseSource("omp");
	assert.equal(input.value, "switch");
	await chooseSource("Claude Code");
	assert.equal(input.value, "four");
	assert.ok(row("Fourth conversation"));
	assert.equal(queries.filter((query) => query === "four").length, 1);
	await click(buttonContaining("Refresh"));
	await waitFor(
		() => queries.filter((query) => query === "four").length === 2,
		"refreshed server query",
	);
});

test("a rapid return reuses the first page in flight, never an old scan after refresh", async () => {
	const pending = deferred();
	let reads = 0;
	const { mock } = makeMock({
		fetchImportSources: paginatedDiscovery,
		fetchImportSessions: async (source) => {
			if (source !== "omp") return page([claudeSession]);
			reads++;
			return reads === 1 ? pending.promise : page([fourthSession]);
		},
	});
	await mount(mock);
	await chooseClaude();
	await chooseSource("omp");
	assert.equal(reads, 1);
	await click(buttonContaining("Refresh"));
	await waitFor(() => row("Fourth conversation"), "fresh first page");
	await act(async () => pending.resolve(page([thirdSession])));
	assert.ok(row("Fourth conversation"));
	assert.equal(row("Third conversation"), undefined);
});

test("paginated load fetches limit=50, appends older pages with dedupe, and recovers from load-more errors", async () => {
	const sessionCalls = [];
	let failPage2 = true;
	const { mock } = makeMock({
		fetchImportSources: async () => ({
			sources,
			supportsSourceScopedBatches: true,
			supportsSessionPagination: true,
		}),
		fetchImportSessions: async (source, options) => {
			sessionCalls.push({ source, options });
			if (source === "omp" && !options?.cursor) {
				return {
					sessions: [sessions[0], secondSession],
					complete: true,
					hasMore: true,
					nextCursor: "cur-2",
					totalCount: 4,
					paginated: true,
				};
			}
			if (source === "omp" && options?.cursor === "cur-2") {
				if (failPage2) {
					failPage2 = false;
					throw new Error("cursor read failed");
				}
				return {
					// Include secondSession again to verify boundary deduplication.
					sessions: [secondSession, thirdSession, fourthSession],
					complete: true,
					hasMore: false,
					nextCursor: null,
					totalCount: 4,
					paginated: true,
				};
			}
			return {
				sessions: [claudeSession],
				complete: true,
				hasMore: false,
				nextCursor: null,
				totalCount: 1,
				paginated: true,
			};
		},
	});
	await mounted(mock);
	assert.deepEqual(sessionCalls, [{ source: "omp", options: { limit: 50 } }]);
	assert.match(text(host), /Showing 2 of 4/);
	assert.ok(buttonContaining("Load older conversations"));

	await click(buttonContaining("Load older conversations"));
	await waitFor(
		() =>
			text(host.querySelector("[data-import-pagination]")).includes(
				"Could not read omp sessions",
			),
		"load-more error",
	);
	// Existing rows stay visible and selectable even while page 2 failed.
	assert.ok(row("First conversation"));
	await selectFirst();
	await ready();
	assert.equal(importButton().disabled, false);

	await click(
		buttonContaining("Retry") &&
			[...host.querySelectorAll("[data-import-pagination] button")].find(
				(node) => text(node).includes("Retry"),
			),
	);
	await waitFor(() => row("Fourth conversation"), "page 2 recovered");
	const titles = [
		...host.querySelectorAll('[data-import-sessions] [role="checkbox"]'),
	].map(
		(box) =>
			document.getElementById(box.getAttribute("aria-labelledby"))?.textContent,
	);
	assert.deepEqual(titles, [
		"First conversation",
		"Second conversation",
		"Third conversation",
		"Fourth conversation",
	]);
	assert.equal(buttonContaining("Load older conversations"), undefined);
	assert.doesNotMatch(text(host), /Showing 4 of 4/);
	assert.deepEqual(sessionCalls.slice(1), [
		{ source: "omp", options: { limit: 50, cursor: "cur-2" } },
		{ source: "omp", options: { limit: 50, cursor: "cur-2" } },
	]);
});

test("server-side search debounces, discards stale replies, supports search pagination, and restores browse pages with zero fetches", async () => {
	const sessionCalls = [];
	const slowOld = deferred();
	const { mock, calls } = makeMock({
		fetchImportSources: async () => ({
			sources,
			supportsSourceScopedBatches: true,
			supportsSessionPagination: true,
		}),
		fetchImportSessions: async (source, options) => {
			sessionCalls.push({ source, options });
			if (options?.query === "old") {
				return slowOld.promise;
			}
			if (options?.query === "older") {
				if (options.cursor === "search-2") {
					return {
						sessions: [fourthSession],
						complete: true,
						hasMore: false,
						nextCursor: null,
						totalCount: 2,
						paginated: true,
					};
				}
				return {
					sessions: [thirdSession],
					complete: true,
					hasMore: true,
					nextCursor: "search-2",
					totalCount: 2,
					paginated: true,
				};
			}
			if (options?.query === "none") {
				return {
					sessions: [],
					complete: true,
					hasMore: false,
					nextCursor: null,
					totalCount: 0,
					paginated: true,
				};
			}
			if (options?.cursor === "cur-2") {
				return {
					sessions: [thirdSession],
					complete: true,
					hasMore: false,
					nextCursor: null,
					totalCount: 3,
					paginated: true,
				};
			}
			return {
				sessions: [sessions[0], secondSession],
				complete: true,
				hasMore: true,
				nextCursor: "cur-2",
				totalCount: 3,
				paginated: true,
			};
		},
	});
	await mounted(mock);
	// Load page 2 of browse so we can confirm clearing search restores all 3 rows without refetching.
	await click(buttonContaining("Load older conversations"));
	await waitFor(() => row("Third conversation"), "browse page 2");
	assert.equal(sessionCalls.length, 2);

	// Rapid typing debounces before firing without collapsing the visible list (D4).
	await setFilter("o");
	assert.match(text(host), /Searching conversations/);
	assert.doesNotMatch(text(host), /No sessions match/);
	assert.ok(row("First conversation"));
	assert.equal(row("First conversation").disabled, true);
	assert.equal(buttonContaining("Select all shown").disabled, true);
	await setFilter("ol");
	await setFilter("old");
	await waitFor(
		() => sessionCalls.some((c) => c.options?.query === "old"),
		"debounced old search",
	);
	assert.equal(
		sessionCalls.filter((c) => c.options?.query).length,
		1,
		"intermediate keystrokes were debounced",
	);

	// Change query while "old" is still in flight; then resolve "old" late.
	await setFilter("older");
	await waitFor(
		() =>
			row("Third conversation") &&
			!row("Third conversation").disabled &&
			!row("First conversation"),
		"newer search result",
	);
	await act(async () =>
		slowOld.resolve({
			sessions: [sessions[0]],
			complete: true,
			hasMore: false,
			nextCursor: null,
			totalCount: 1,
			paginated: true,
		}),
	);
	assert.equal(
		row("First conversation"),
		undefined,
		"stale search response did not overwrite newer search",
	);
	assert.ok(row("Third conversation"));
	assert.match(text(host), /Showing 1 of 2/);

	// Paginate within active search.
	await click(buttonContaining("Load older conversations"));
	await waitFor(() => row("Fourth conversation"), "search page 2");
	assert.deepEqual(sessionCalls.at(-1), {
		source: "omp",
		options: { limit: 50, cursor: "search-2", query: "older" },
	});
	// Select a result found only via search, then clear search.
	await click(row("Fourth conversation"));
	await ready();
	assert.deepEqual(calls.preview.at(-1).sessionIds, { omp: ["omp-four"] });

	// Empty server search renders empty_filter (not empty_sessions).
	await setFilter("none");
	await waitFor(() => text(host).includes("No sessions match"), "empty search");
	assert.doesNotMatch(text(host), /No sessions found for omp/);

	// Clearing search restores browse pages 1+2 with zero extra fetches.
	const countBeforeClear = sessionCalls.length;
	await setFilter("");
	await waitFor(() => row("First conversation"), "restored browse");
	assert.ok(row("Second conversation"));
	assert.ok(row("Third conversation"));
	assert.equal(sessionCalls.length, countBeforeClear);
});

test("Refresh reconciles older-page active and inactive selections via imports.check in O(K)", async () => {
	const sessionCalls = [];
	const checkCalls = [];
	let checkMode = "present";
	const { mock, calls } = makeMock({
		fetchImportSources: async () => ({
			sources,
			supportsSourceScopedBatches: true,
			supportsSessionPagination: true,
		}),
		fetchImportSessions: async (source, options) => {
			sessionCalls.push({ source, options });
			if (source === "omp") {
				if (options?.cursor === "omp-p2") {
					return {
						sessions: [thirdSession],
						complete: true,
						hasMore: false,
						nextCursor: null,
						totalCount: 2,
						paginated: true,
					};
				}
				return {
					sessions: [sessions[0]],
					complete: true,
					hasMore: true,
					nextCursor: "omp-p2",
					totalCount: 2,
					paginated: true,
				};
			}
			if (options?.cursor === "claude-p2") {
				return {
					sessions: [claudeOlder],
					complete: true,
					hasMore: false,
					nextCursor: null,
					totalCount: 2,
					paginated: true,
				};
			}
			return {
				sessions: [claudeSession],
				complete: true,
				hasMore: true,
				nextCursor: "claude-p2",
				totalCount: 2,
				paginated: true,
			};
		},
		checkImportSessions: async (source, sessionIds) => {
			checkCalls.push({ source, sessionIds });
			if (checkMode === "throw" && source === "omp") {
				throw new Error("check failed");
			}
			if (checkMode === "incomplete" && source === "omp") {
				return { sessions: [], complete: false };
			}
			if (checkMode === "missing" && source === "claude") {
				return { sessions: [], complete: true };
			}
			return {
				sessions: [source === "omp" ? thirdSession : claudeOlder].filter((r) =>
					sessionIds.includes(r.sourceId),
				),
				complete: true,
			};
		},
	});
	await mounted(mock);
	// Load page 2 on omp and select older row (omp-three).
	await click(buttonContaining("Load older conversations"));
	await waitFor(() => row("Third conversation"), "omp page 2");
	await click(row("Third conversation"));
	await ready();
	// Switch to Claude, load page 2, and select older row (claude-old).
	await chooseSource("Claude Code");
	await waitFor(() => row("Claude conversation"), "claude page 1");
	await click(buttonContaining("Load older conversations"));
	await waitFor(() => row("Older Claude conversation"), "claude page 2");
	await click(row("Older Claude conversation"));
	await ready();
	// Switch back to omp so omp is active and claude is inactive.
	await chooseSource("omp");
	await waitFor(() => row("First conversation"), "back to omp");

	sessionCalls.length = 0;
	checkCalls.length = 0;

	// Refresh 1: both older-page picks verified via imports.check; claude NOT browsed!
	await click(buttonContaining("Refresh"));
	await ready();
	assert.deepEqual(sessionCalls, [{ source: "omp", options: { limit: 50 } }]);
	assert.deepEqual(
		checkCalls.sort((a, b) => a.source.localeCompare(b.source)),
		[
			{ source: "claude", sessionIds: ["claude-old"] },
			{ source: "omp", sessionIds: ["omp-three"] },
		],
	);
	assert.deepEqual(calls.preview.at(-1).sessionIds, {
		claude: ["claude-old"],
		omp: ["omp-three"],
	});

	// Switching to claude lazily loads claude page 1 (Refresh did not cache empty list).
	await chooseSource("Claude Code");
	await waitFor(() => row("Claude conversation"), "lazy claude page 1");
	assert.deepEqual(sessionCalls.at(-1), {
		source: "claude",
		options: { limit: 50 },
	});
	await chooseSource("omp");
	await waitFor(() => row("First conversation"), "omp again");

	// Refresh 2: incomplete check retains omp-three and blocks import.
	checkMode = "incomplete";
	await click(buttonContaining("Refresh"));
	await waitFor(
		() => text(host).includes("Could not read omp sessions"),
		"incomplete check notice",
	);
	assert.equal(row("Third conversation").getAttribute("aria-checked"), "true");
	assert.equal(importButton().disabled, true);

	// Refresh 3: check throws on omp -> still retained and blocked.
	checkMode = "throw";
	await click(buttonContaining("Refresh"));
	await waitFor(
		() => text(host).includes("Could not read omp sessions"),
		"thrown check notice",
	);
	assert.equal(row("Third conversation").getAttribute("aria-checked"), "true");
	assert.equal(importButton().disabled, true);

	// Refresh 4: omp recovers and claude-old is confirmed missing -> prunes claude-old only!
	checkMode = "missing";
	await click(buttonContaining("Refresh"));
	await ready();
	assert.deepEqual(calls.preview.at(-1).sessionIds, { omp: ["omp-three"] });
});

test("legacy bridge never sends pagination params or imports.check; paginated bridge wires both cleanly", async () => {
	const endpoints = [];
	let paginatedCore = false;
	dom.window.api = {
		desktop: {
			request: async (raw) => {
				const request = desktopRequestSchema.parse(raw);
				const endpoint = desktopEndpoint(request);
				endpoints.push({ op: request.op, endpoint });
				switch (request.op) {
					case "imports.sources":
						return ok({
							sources: sources.map(({ sessionCount, ...source }) => ({
								...source,
								session_count: paginatedCore ? null : sessionCount,
								availability: paginatedCore ? null : source.availability,
							})),
							supports_source_scoped_batches: true,
							...(paginatedCore ? { supports_session_pagination: true } : {}),
						});
					case "imports.sessions": {
						const all = wireSessions.filter(
							(row) => row.source === request.source,
						);
						if (!paginatedCore) {
							return ok({ sessions: all });
						}
						const filtered = request.query
							? all.filter((row) =>
									row.title.toLowerCase().includes(request.query.toLowerCase()),
								)
							: all;
						if (request.cursor === "p2") {
							return ok({
								sessions: filtered.slice(1),
								complete: true,
								has_more: false,
								next_cursor: null,
								total_count: filtered.length,
							});
						}
						return ok({
							sessions: filtered.slice(0, 1),
							complete: true,
							has_more: filtered.length > 1,
							next_cursor: filtered.length > 1 ? "p2" : null,
							total_count: filtered.length,
						});
					}
					case "imports.check":
						return ok({
							sessions: wireSessions.filter(
								(row) =>
									row.source === request.source &&
									request.sessionIds.includes(row.source_id),
							),
							complete: true,
						});
					case "imports.preview":
						return ok({
							total_sessions: Object.values(endpoint.body.session_ids).flat()
								.length,
							total_messages: 4,
							message_counts_estimated: true,
							total_compactions: 0,
							total_memory_records: 0,
							projected_memory_tokens: 0,
							projected_global_tokens: 0,
							warnings: [],
							instruction_review_paths: [],
						});
					default:
						throw new Error(`Unexpected op: ${request.op}`);
				}
			},
		},
	};
	// 1. Legacy core: bare GET, client-side filter, no imports.check.
	await mounted();
	assert.deepEqual(
		endpoints
			.filter((e) => e.op === "imports.sessions")
			.map((e) => e.endpoint.path),
		["/v1/desktop/imports/sessions?source=omp"],
	);
	await setFilter("Second");
	assert.ok(row("Second conversation"));
	assert.equal(row("First conversation"), undefined);
	assert.equal(
		endpoints.filter((e) => e.op === "imports.sessions").length,
		1,
		"legacy search stays client-side",
	);
	await click(row("Second conversation"));
	await ready();
	await click(buttonContaining("Refresh"));
	await ready();
	assert.equal(
		endpoints.some((e) => e.op === "imports.check"),
		false,
		"legacy core never receives imports.check",
	);

	// 2. Upgrade to modern paginated core on next Refresh.
	endpoints.length = 0;
	paginatedCore = true;
	await setFilter("");
	await click(buttonContaining("Refresh"));
	await ready();
	assert.deepEqual(
		endpoints
			.filter((e) => e.op === "imports.sessions")
			.map((e) => e.endpoint.path),
		["/v1/desktop/imports/sessions?source=omp&limit=50"],
	);
	assert.deepEqual(
		endpoints.filter((e) => e.op === "imports.check").map((e) => e.endpoint),
		[
			{
				path: "/v1/desktop/imports/sessions/check",
				method: "POST",
				body: {
					source: "omp",
					session_ids: ["omp-two"],
					include_subagents: false,
				},
			},
		],
	);
});

test("rapid source switches do not clobber each other; load-more dedupes concurrent triggers and handles partial page 2", async () => {
	const slowPage2 = deferred();
	const slowClaude = deferred();
	let page2Calls = 0;
	const { mock } = makeMock({
		fetchImportSources: async () => ({
			sources,
			supportsSourceScopedBatches: true,
			supportsSessionPagination: true,
		}),
		fetchImportSessions: async (source, options) => {
			if (source === "claude") return slowClaude.promise;
			if (options?.cursor === "cur-2") {
				page2Calls += 1;
				return slowPage2.promise;
			}
			return {
				sessions: [sessions[0], secondSession],
				complete: true,
				hasMore: true,
				nextCursor: "cur-2",
				totalCount: 4,
				paginated: true,
			};
		},
	});
	await mounted(mock);
	await selectFirst();
	await ready();
	// Same-frame double click on Load older conversations fires only 1 fetch.
	const more = buttonContaining("Load older conversations");
	await act(async () => {
		more.click();
		more.click();
	});
	assert.equal(page2Calls, 1);
	// Switch to Claude while omp page 2 is pending, then switch back before Claude settles.
	await chooseSource("Claude Code");
	await chooseSource("omp");
	// Resolve Claude after switching away -> ignored; resolve omp page 2 as partial (`complete: false`).
	await act(async () => {
		slowClaude.resolve({
			sessions: [claudeSession],
			complete: true,
			hasMore: false,
			nextCursor: null,
			totalCount: 1,
			paginated: true,
		});
		slowPage2.resolve({
			sessions: [thirdSession],
			complete: false,
			hasMore: false,
			nextCursor: null,
			totalCount: 3,
			paginated: true,
		});
	});
	await waitFor(() => row("Third conversation"), "partial page 2 landed");
	assert.ok(row("First conversation"));
	assert.match(text(host), /Could not read omp sessions/);
	// Verified page-1 selection stays importable despite partial page 2.
	assert.equal(importButton().disabled, false);
});

test("R1: inactive partial imports.check keeps verified sessions visible and clearable alongside unverified picks", async () => {
	const { mock, calls } = makeMock({
		fetchImportSources: async () => ({
			sources,
			supportsSourceScopedBatches: true,
			supportsSessionPagination: true,
		}),
		fetchImportSessions: async (source, options) => {
			if (source === "omp") {
				return {
					sessions: [sessions[0]],
					complete: true,
					hasMore: false,
					nextCursor: null,
					totalCount: 1,
					paginated: true,
				};
			}
			if (options?.cursor === "claude-p2") {
				return {
					sessions: [claudeOlder],
					complete: true,
					hasMore: false,
					nextCursor: null,
					totalCount: 2,
					paginated: true,
				};
			}
			return {
				sessions: [claudeSession],
				complete: true,
				hasMore: true,
				nextCursor: "claude-p2",
				totalCount: 2,
				paginated: true,
			};
		},
		checkImportSessions: async (source) => {
			if (source === "claude") {
				// Partial check: verified claudeSession (omp-one), missed claude-old.
				return { sessions: [claudeSession], complete: false };
			}
			return { sessions: [], complete: true };
		},
	});
	await mounted(mock);
	await chooseSource("Claude Code");
	await waitFor(() => row("Claude conversation"), "claude page 1");
	await click(row("Claude conversation"));
	await click(buttonContaining("Load older conversations"));
	await waitFor(() => row("Older Claude conversation"), "claude page 2");
	await click(row("Older Claude conversation"));
	await ready();
	await chooseSource("omp");
	await waitFor(() => row("First conversation"), "omp active");

	await click(buttonContaining("Refresh"));
	await waitFor(
		() => text(host).includes("Could not read Claude Code sessions"),
		"inactive partial check blocks import",
	);
	assert.equal(importButton().disabled, true);

	await chooseSource("Claude Code");
	await waitFor(() => row("Older Claude conversation"), "retained unverified");
	// R1: verified session must also remain visible and clearable!
	assert.ok(row("Claude conversation"));
	assert.equal(row("Claude conversation").getAttribute("aria-checked"), "true");
	assert.equal(row("Claude conversation").disabled, false);
	await click(row("Older Claude conversation"));
	await ready();
	assert.deepEqual(calls.preview.at(-1).sessionIds, { claude: ["omp-one"] });
	await click(row("Claude conversation"));
	assert.equal(importButton(), null);
});

test("R2: selecting a server-search match while browse page 1 is in flight preserves verification and retention when page 1 fails", async () => {
	const slowPage1 = deferred();
	const { mock } = makeMock({
		fetchImportSources: async () => ({
			sources,
			supportsSourceScopedBatches: true,
			supportsSessionPagination: true,
		}),
		fetchImportSessions: async (source, options) => {
			if (source === "omp" && options?.query === "fourth") {
				return {
					sessions: [fourthSession],
					complete: true,
					hasMore: false,
					nextCursor: null,
					totalCount: 1,
					paginated: true,
				};
			}
			if (source === "omp") return slowPage1.promise;
			return {
				sessions: [claudeSession],
				complete: true,
				hasMore: false,
				nextCursor: null,
				totalCount: 1,
				paginated: true,
			};
		},
	});
	await mount(mock);
	await waitFor(
		() => host.querySelector('input[type="search"]'),
		"search input mounted",
	);
	await setFilter("fourth");
	await waitFor(
		() => row("Fourth conversation") && !row("Fourth conversation").disabled,
		"search hit while page 1 pending",
	);
	await click(row("Fourth conversation"));
	await ready();

	// Now page 1 resolves with complete: false (missing fourthSession).
	await act(async () =>
		slowPage1.resolve({
			sessions: [sessions[0]],
			complete: false,
			hasMore: false,
			nextCursor: null,
			totalCount: 1,
			paginated: true,
		}),
	);
	// Fourth conversation was verified by server search in this revision, so Import stays enabled.
	assert.equal(importButton().disabled, false);
	// Clearing search shows Fourth conversation retained and uncheckable alongside page 1!
	await setFilter("");
	await waitFor(() => row("First conversation"), "browse page 1 revealed");
	assert.ok(row("Fourth conversation"));
	assert.equal(row("Fourth conversation").getAttribute("aria-checked"), "true");
	assert.equal(row("Fourth conversation").disabled, false);
	assert.equal(importButton().disabled, false);
	await click(row("Fourth conversation"));
	assert.equal(importButton(), null);
});

test("R3: incomplete Refresh check returning a metadata_only downgrade keeps the retained pick removable", async () => {
	const { mock } = makeMock({
		fetchImportSources: async () => ({
			sources,
			supportsSourceScopedBatches: true,
			supportsSessionPagination: true,
		}),
		fetchImportSessions: async (source, options) => {
			if (source === "omp" && options?.cursor === "omp-p2") {
				return {
					sessions: [thirdSession],
					complete: true,
					hasMore: false,
					nextCursor: null,
					totalCount: 2,
					paginated: true,
				};
			}
			return {
				sessions: [sessions[0]],
				complete: true,
				hasMore: true,
				nextCursor: "omp-p2",
				totalCount: 2,
				paginated: true,
			};
		},
		checkImportSessions: async () => ({
			sessions: [{ ...thirdSession, availability: "metadata_only" }],
			complete: false,
		}),
	});
	await mounted(mock);
	await click(buttonContaining("Load older conversations"));
	await waitFor(() => row("Third conversation"), "omp page 2");
	await click(row("Third conversation"));
	await ready();

	await click(buttonContaining("Refresh"));
	await waitFor(
		() => text(host).includes("Could not read omp sessions"),
		"incomplete downgraded check",
	);
	assert.equal(importButton().disabled, true);
	const retainedRow = row("Third conversation");
	assert.ok(retainedRow);
	assert.equal(retainedRow.getAttribute("aria-checked"), "true");
	assert.equal(
		retainedRow.disabled,
		false,
		"retained pick must remain enabled so the user can uncheck it",
	);
	await click(retainedRow);
	assert.equal(importButton(), null);
});

test("R4: background onLoadMore completion does not cancel or restart another source's in-flight page-1 fetch", async () => {
	const slowOmpPage2 = deferred();
	const slowClaudePage1 = deferred();
	let claudePage1Calls = 0;
	const { mock } = makeMock({
		fetchImportSources: async () => ({
			sources,
			supportsSourceScopedBatches: true,
			supportsSessionPagination: true,
		}),
		fetchImportSessions: async (source, options) => {
			if (source === "claude") {
				claudePage1Calls += 1;
				return slowClaudePage1.promise;
			}
			if (options?.cursor === "cur-2") return slowOmpPage2.promise;
			return {
				sessions: [sessions[0]],
				complete: true,
				hasMore: true,
				nextCursor: "cur-2",
				totalCount: 2,
				paginated: true,
			};
		},
	});
	await mounted(mock);
	await click(buttonContaining("Load older conversations"));
	await chooseSource("Claude Code");
	await waitFor(() => claudePage1Calls === 1, "claude page 1 started");

	// Resolve omp's background load-more while claude's page 1 is still pending.
	await act(async () =>
		slowOmpPage2.resolve({
			sessions: [secondSession],
			complete: true,
			hasMore: false,
			nextCursor: null,
			totalCount: 2,
			paginated: true,
		}),
	);
	assert.equal(
		claudePage1Calls,
		1,
		"background onLoadMore must not abort and restart active source page-1 fetch",
	);
	await act(async () =>
		slowClaudePage1.resolve({
			sessions: [claudeSession],
			complete: true,
			hasMore: false,
			nextCursor: null,
			totalCount: 1,
			paginated: true,
		}),
	);
	await waitFor(() => row("Claude conversation"), "claude page 1 settled");
	assert.equal(claudePage1Calls, 1);
});

test("D1: activating Load older conversations keeps focus out of document.body and advances to the first new row or Retry", async () => {
	let attempt = 0;
	let pendingPage2 = deferred();
	const { mock } = makeMock({
		fetchImportSources: async () => ({
			sources,
			supportsSourceScopedBatches: true,
			supportsSessionPagination: true,
		}),
		fetchImportSessions: async (source, options) => {
			if (source === "omp" && options?.cursor === "cur-2") {
				attempt += 1;
				return pendingPage2.promise;
			}
			return {
				sessions: [sessions[0], secondSession],
				complete: true,
				hasMore: true,
				nextCursor: "cur-2",
				totalCount: 4,
				paginated: true,
			};
		},
	});
	await mounted(mock);
	const loadMoreButton = buttonContaining("Load older conversations");
	loadMoreButton.focus();
	await click(loadMoreButton);
	// While loadingMore is active, focus stays on the pagination footer (never body).
	assert.equal(
		document.activeElement,
		host.querySelector("[data-import-pagination]"),
	);
	// Failure moves focus to Retry inside the pagination footer.
	await act(async () => {
		pendingPage2.resolve(Promise.reject(new Error("cursor expired")));
		await sleep(0);
	});
	await waitFor(
		() =>
			[...host.querySelectorAll("[data-import-pagination] button")].some(
				(node) => text(node).includes("Retry"),
			),
		"retry button shown",
	);
	const retryButton = [
		...host.querySelectorAll("[data-import-pagination] button"),
	].find((node) => text(node).includes("Retry"));
	assert.equal(document.activeElement, retryButton);

	// Retrying and succeeding moves focus to the first newly appended session checkbox.
	pendingPage2 = deferred();
	await click(retryButton);
	assert.equal(
		document.activeElement,
		host.querySelector("[data-import-pagination]"),
	);
	await act(async () =>
		pendingPage2.resolve({
			sessions: [thirdSession, fourthSession],
			complete: true,
			hasMore: false,
			nextCursor: null,
			totalCount: 4,
			paginated: true,
		}),
	);
	await waitFor(() => row("Third conversation"), "page 2 rendered");
	assert.equal(attempt, 2);
	assert.equal(document.activeElement, row("Third conversation"));
});
