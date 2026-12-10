import assert from "node:assert/strict";
import { unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

/*
 * The STATEFUL Settings import container, driven end to end against a mocked
 * desktop API. The sibling `import-settings-view.test.mjs` proves the shipped
 * presentational gates; this file proves sequencing: which IDs are reviewed
 * and written, when one approval can start a job, and how the same screen
 * recovers from stale responses, failed reads and partial cancellation.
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
					contents: `
							const mock = () => globalThis.__importMock;
							export const fetchImportSources = (...args) => mock().fetchImportSources(...args);
							export const fetchImportSessions = (...args) => mock().fetchImportSessions(...args);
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
const { ImportSettingsSection, setLocale } = await import(
	`file://${bundlePath}`
);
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
			return sources;
		},
		fetchImportSessions: async (source) => {
			calls.sessions.push(source);
			return source === "omp" ? [...sessions, secondSession] : [claudeSession];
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
	const picker = host.querySelector('[role="combobox"]');
	await act(async () => {
		picker.dispatchEvent(
			new dom.window.KeyboardEvent("keydown", {
				key: "Enter",
				bubbles: true,
				cancelable: true,
			}),
		);
	});
	const option = [...document.body.querySelectorAll('[role="option"]')].find(
		(node) => text(node).trim() === label,
	);
	assert.ok(option, `the source picker offers ${label}`);
	await act(async () => {
		option.dispatchEvent(
			new dom.window.KeyboardEvent("keydown", {
				key: "Enter",
				bubbles: true,
				cancelable: true,
			}),
		);
	});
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
		host.querySelector('[role="combobox"]').disabled,
		true,
		"writing locks the browse controls before a job ID returns",
	);
	await act(async () => start.resolve("job-1"));
	await waitFor(() => text(host).includes("Import result"), "completion");
	assert.equal(calls.start.length, 1);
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

test("a short preview cannot start; Refresh reconciles missing IDs on inactive sources", async () => {
	const { mock, calls } = makeMock();
	const read = mock.fetchImportSessions;
	let disappeared = false;
	mock.fetchImportSessions = (source) => {
		if (source !== "omp" || !disappeared) return read(source);
		calls.sessions.push(source);
		return Promise.resolve([secondSession]);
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
		host.querySelector('[role="combobox"]'),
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
