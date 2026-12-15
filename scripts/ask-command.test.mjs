import assert from "node:assert/strict";
import { unlink, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

/*
 * THE ASK CARD'S SUGGESTED COMMAND: the rules, the store's one-shot intent, the
 * delivery procedure, and the shipped panel's Insert / Run… doors.
 *
 * The rules are pure (`features/chat/ask-command.ts`) and get a table each: the
 * core's validation re-applied (`askCommandOf`), the placement predicate that
 * decides whether the agent works on THIS computer (`askAgentPlacement`), and the
 * gate that offers Run only on the device a command is meant for
 * (`askCommandRunnable`). The panel half drives the real `AskPanel` in jsdom:
 * Insert is one press with no dialog, Run… opens a confirmation whose default
 * focus is Cancel and whose confirm is the only way to `submit: true`.
 *
 * Companions: `console-pane-render.test.mjs` pins the pane's half (fresh surface,
 * paste, Enter only for submit, own conversation, once per press) and
 * `console-host.test.mjs` the IPC's `paste` option.
 */

const bootstrap = new JSDOM("<!doctype html><div id='root'></div>", {
	url: "http://localhost/",
});
globalThis.window = bootstrap.window;
globalThis.document = bootstrap.window.document;
globalThis.localStorage = bootstrap.window.localStorage;
for (const name of [
	"Node",
	"Element",
	"HTMLElement",
	"SVGElement",
	"Event",
	"CustomEvent",
	"KeyboardEvent",
	"MouseEvent",
	"PointerEvent",
	"FocusEvent",
	"InputEvent",
	"DOMRect",
	"DocumentFragment",
	"MutationObserver",
	"HTMLButtonElement",
	"NodeFilter",
	"HTMLInputElement",
	"HTMLTextAreaElement",
]) {
	if (bootstrap.window[name] !== undefined)
		globalThis[name] = bootstrap.window[name];
}
for (const name of [
	"getComputedStyle",
	"requestAnimationFrame",
	"cancelAnimationFrame",
]) {
	if (typeof bootstrap.window[name] === "function")
		globalThis[name] = bootstrap.window[name].bind(bootstrap.window);
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
bootstrap.window.HTMLCanvasElement.prototype.getContext = () => null;
// Radix measures its content; jsdom has no layout engine.
globalThis.ResizeObserver = class {
	observe() {}
	unobserve() {}
	disconnect() {}
};

const { createRoot } = await import("react-dom/client");

const bundle = await build({
	stdin: {
		contents: [
			'export { AskPanel } from "./src/renderer/src/features/chat/components/asks/ask-panel";',
			'export { askBrowserHandoffOf, openAskBrowserHandoff } from "./src/renderer/src/features/chat/ask-browser-handoff";',
			'export { askQueueView } from "./src/renderer/src/features/chat/ask-queue";',
			'export { ASK_COMMAND_MAX_CHARS, askCommandOf, askAgentPlacement, askApprovalIsRemote, askCommandRunnable, askCommandNotice, askCommandDialogDevice, isLoopbackBackendUrl } from "./src/renderer/src/features/chat/ask-command";',
			'export { deliverConsoleCommand, waitForConsoleReady, CONSOLE_COMMAND_READY_CAP_MS, CONSOLE_COMMAND_QUIET_MS } from "./src/renderer/src/features/console/model/console-command";',
			'export { useUiPreferencesStore, persistedUiPreferences } from "./src/renderer/src/shared/store/ui-preferences-store";',
			'export { fileAskCommand, fileFleetAskCommand, dropConsoleCommandOnLeave, askCommandStillRunnable } from "./src/renderer/src/features/chat/ask-command-actions";',
			'export { useCanonicalSessionsStore } from "./src/renderer/src/shared/store/canonical-sessions-store";',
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
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
	},
	loader: { ".css": "empty" },
	jsx: "automatic",
	define: { "import.meta.env": "{}" },
	external: [
		"react",
		"react-dom",
		"react-dom/client",
		"react/jsx-runtime",
		"@tanstack/react-query",
	],
});

const bundlePath = new URL("./_ask-command.bundle.mjs", import.meta.url);
await writeFile(bundlePath, bundle.outputFiles[0].text);
const lib = await import(bundlePath.href);
await unlink(bundlePath);
const {
	AskPanel,
	askBrowserHandoffOf,
	openAskBrowserHandoff,
	askQueueView,
	ASK_COMMAND_MAX_CHARS,
	askCommandOf,
	askAgentPlacement,
	askApprovalIsRemote,
	askCommandRunnable,
	askCommandNotice,
	askCommandDialogDevice,
	isLoopbackBackendUrl,
	deliverConsoleCommand,
	waitForConsoleReady,
	CONSOLE_COMMAND_READY_CAP_MS,
	CONSOLE_COMMAND_QUIET_MS,
	useUiPreferencesStore,
	persistedUiPreferences,
	fileAskCommand,
	fileFleetAskCommand,
	dropConsoleCommandOnLeave,
	askCommandStillRunnable,
	useCanonicalSessionsStore,
} = lib;

/* ------------------------------------------------------------ askCommandOf */

test("askCommandOf accepts a stripped one-line command and reads its target", () => {
	assert.deepEqual(askCommandOf({ command: "glab auth login" }), {
		command: "glab auth login",
		target: "unknown",
	});
	assert.deepEqual(
		askCommandOf({ command: "cd ~/repo && make", command_target: "agent" }),
		{ command: "cd ~/repo && make", target: "agent" },
	);
	assert.deepEqual(askCommandOf({ command: "ls", command_target: "user" }), {
		command: "ls",
		target: "user",
	});
	// Anything but the two spellings is UNKNOWN, never a guess.
	for (const target of ["Agent", "both", "", 1, null]) {
		assert.equal(
			askCommandOf({ command: "ls", command_target: target }).target,
			"unknown",
			JSON.stringify(target),
		);
	}
	// Non-ASCII printable text is fine: a path or a message can carry it.
	assert.equal(
		askCommandOf({ command: "echo café 日本" }).command,
		"echo café 日本",
	);
});

test("askCommandOf refuses empty, unstripped, non-string and absent commands", () => {
	for (const command of [
		undefined,
		null,
		42,
		{},
		"",
		" ",
		" ls",
		"ls ",
		"\u00a0ls",
	]) {
		assert.equal(askCommandOf({ command }), null, JSON.stringify(command));
	}
	assert.equal(askCommandOf(null), null);
	assert.equal(askCommandOf({}), null);
});

test("askCommandOf counts code points, as Python's len does, up to 500", () => {
	assert.equal(ASK_COMMAND_MAX_CHARS, 500);
	assert.ok(askCommandOf({ command: "a".repeat(500) }));
	assert.equal(askCommandOf({ command: "a".repeat(501) }), null);
	// 500 emoji are 1000 UTF-16 units but 500 characters: allowed.
	assert.ok(askCommandOf({ command: "😀".repeat(500) }));
	assert.equal(askCommandOf({ command: "😀".repeat(501) }), null);
});

test("askCommandOf refuses every Cc, Cf, Zl and Zp character, anywhere", () => {
	const refused = {
		newline: "\n",
		carriage_return: "\r",
		tab: "\t",
		escape: "\u001b",
		nul: "\u0000",
		delete: "\u007f",
		c1_next_line: "\u0085",
		c1_csi: "\u009b",
		bidi_override: "\u202e",
		bidi_isolate: "\u2066",
		zero_width_space: "\u200b",
		zero_width_joiner: "\u200d",
		bom: "\ufeff",
		soft_hyphen: "\u00ad",
		line_separator: "\u2028",
		paragraph_separator: "\u2029",
	};
	for (const [name, character] of Object.entries(refused)) {
		assert.equal(
			askCommandOf({ command: `echo a${character}b` }),
			null,
			`${name} in the middle`,
		);
	}
	// The bracketed-paste terminator cannot ride in: ESC is refused.
	assert.equal(askCommandOf({ command: "x\u001b[201~; rm -rf ~" }), null);
});

test("askCommandOf refuses every Zs space but U+0020, as core does (agent review m1)", () => {
	// Core PR #3926 (`ask_command_problem`): a no-break or wide space LOOKS like a
	// separator on the card but is one word to the shell.
	for (const [name, character] of Object.entries({
		no_break_space: "\u00a0",
		em_space: "\u2003",
		ideographic_space: "\u3000",
		en_quad: "\u2000",
		narrow_no_break_space: "\u202f",
		medium_mathematical_space: "\u205f",
		ogham_space_mark: "\u1680",
	})) {
		assert.equal(askCommandOf({ command: `echo${character}hi` }), null, name);
	}
	// The ordinary space is the one that stays.
	assert.deepEqual(askCommandOf({ command: "echo hi there" }), {
		command: "echo hi there",
		target: "unknown",
	});
});

/* ------------------------------------------------------- the placement rule */

test("isLoopbackBackendUrl: only this computer's own addresses", () => {
	for (const url of [
		"http://127.0.0.1:4711",
		"http://localhost:1111",
		"http://[::1]:8080",
	]) {
		assert.equal(isLoopbackBackendUrl(url), true, url);
	}
	for (const url of [
		"http://10.0.0.5:4711",
		"https://mac-mini.local:4711",
		"http://127.0.0.1.example.com",
		"http://localhost.:1111",
		"http://127.0.0.2:1111",
		"not a url",
		"",
		null,
		undefined,
	]) {
		assert.equal(isLoopbackBackendUrl(url), false, String(url));
	}
});

const LOCAL_URL = "http://127.0.0.1:4711";

test("askAgentPlacement: every branch of the predicate", () => {
	const sessions = [
		{ session_id: "plain" },
		{ session_id: "local", locality: "local", owner_device: "" },
		{
			session_id: "peer",
			locality: "remote",
			owner_device: "dev-0123456789abcdef",
			owner_device_name: "Damian's Mac mini",
		},
		{ session_id: "peer-unnamed", locality: "remote", owner_device: "" },
		{ session_id: "moved" },
	];
	const placementFacts = {
		moved: { locality: "remote", owner_device: "dev-aaaabbbbcccc1234" },
	};
	const read = (sessionId, backendUrl = LOCAL_URL) =>
		askAgentPlacement({ sessionId, backendUrl, sessions, placementFacts });

	// (3) a row from a plain listing of a loopback backend is this computer's.
	assert.deepEqual(read("plain"), { kind: "here" });
	assert.deepEqual(read("local"), { kind: "here" });
	// (2) the row's own locality, named by its device.
	assert.deepEqual(read("peer"), {
		kind: "elsewhere",
		device: "Damian's Mac mini",
	});
	assert.deepEqual(read("peer-unnamed"), { kind: "elsewhere", device: null });
	// (2) a placement fact outranks a row that carries no locality (a move).
	assert.deepEqual(read("moved"), { kind: "elsewhere", device: "cccc1234" });
	// (3) an id the catalogue does not hold proves nothing.
	assert.deepEqual(read("never-listed"), { kind: "unknown" });
	assert.deepEqual(read(null), { kind: "unknown" });
	// (1) a backend on another host: every conversation's agent is there.
	assert.deepEqual(read("plain", "http://10.0.0.5:4711"), {
		kind: "elsewhere",
		device: null,
	});
	assert.deepEqual(read("plain", null), { kind: "elsewhere", device: null });
});

test("approval disclosure needs positive remote placement, not Run's fail-closed result", () => {
	const sessions = [
		{ session_id: "local", locality: "local" },
		{
			session_id: "named",
			locality: "remote",
			owner_device_name: "Fixture peer",
		},
		{ session_id: "unnamed", locality: "remote" },
		{ session_id: "returned", locality: "remote" },
	];
	const placementFacts = {
		moved: { locality: "remote" },
		returned: { locality: "local" },
	};
	for (const [sessionId, backendUrl, expected] of [
		["named", LOCAL_URL, true],
		["unnamed", LOCAL_URL, true],
		["moved", null, true],
		["returned", LOCAL_URL, false],
		["local", LOCAL_URL, false],
		["not-listed", LOCAL_URL, false],
		["not-listed", "https://fixture.invalid:8443", true],
		["local", "http://localhost.:1111", false],
		["local", "https://LOCALHOST.:1111", false],
		["local", "http://demo.localhost.:1111", false],
		["local", "http://127.0.0.2:1111", false],
		["not-listed", "http://127.1:1111", false],
		["not-listed", "http://127.0.0.2:1111", false],
		["not-listed", "http://[0:0:0:0:0:0:0:1]:4711", false],
		["not-listed", "http://[::1]:4711", false],
		["not-listed", "http://[::ffff:127.0.0.2]:4711", false],
		["not-listed", "http://[::ffff:128.0.0.2]:4711", true],
		["not-listed", "http://0.0.0.0:4711", false],
		["not-listed", "http://[::]:4711", false],
		["local", "http://localhost.example.invalid:1111", true],
		["local", "http://127.0.0.2.example.invalid:1111", true],
		["moved", "http://127.0.0.2:1111", true],
		["local", "not a URL", false],
		["local", "file://fixture.invalid/", false],
		["local", "", false],
		["local", undefined, false],
		[null, "https://fixture.invalid", false],
	]) {
		assert.equal(
			askApprovalIsRemote({ sessionId, backendUrl, sessions, placementFacts }),
			expected,
			`${sessionId} / ${backendUrl}`,
		);
	}
});

test("Run is offered only where the command will run on its intended device", () => {
	const here = { kind: "here" };
	const elsewhere = { kind: "elsewhere", device: "Mac mini" };
	const unknown = { kind: "unknown" };
	const hint = (target) => ({ command: "ls", target });
	const table = [
		["user", here, true],
		["user", elsewhere, true],
		["user", unknown, true],
		["agent", here, true],
		["agent", elsewhere, false],
		["agent", unknown, false],
		["unknown", here, false],
		["unknown", elsewhere, false],
		["unknown", unknown, false],
	];
	for (const [target, placement, expected] of table) {
		assert.equal(
			askCommandRunnable(hint(target), placement),
			expected,
			`${target} @ ${placement.kind}`,
		);
		// A runnable command carries no notice; a withheld one always says why.
		assert.equal(
			askCommandNotice(hint(target), placement) === null,
			expected,
			`${target} @ ${placement.kind} notice`,
		);
	}
	assert.deepEqual(askCommandNotice(hint("agent"), elsewhere), {
		kind: "elsewhere",
		device: "Mac mini",
	});
	assert.deepEqual(
		askCommandNotice(hint("agent"), { kind: "elsewhere", device: null }),
		{ kind: "elsewhere_unnamed" },
	);
	assert.deepEqual(askCommandNotice(hint("agent"), unknown), {
		kind: "unplaced",
	});
	assert.deepEqual(askCommandNotice(hint("unknown"), here), {
		kind: "target_unknown",
	});
	assert.deepEqual(askCommandDialogDevice(here), { kind: "local" });
	assert.deepEqual(askCommandDialogDevice(unknown), { kind: "local" });
	assert.deepEqual(askCommandDialogDevice(elsewhere), {
		kind: "remote_user",
		device: "Mac mini",
	});
});

/* ------------------------------------------------------------ the intent */

test("the intent is one-shot: a fresh nonce per press, cleared only by its own nonce, never persisted", () => {
	const store = useUiPreferencesStore.getState();
	store.requestConsoleCommand({
		sessionId: "s-1",
		command: "ls",
		submit: false,
	});
	const first = useUiPreferencesStore.getState().consoleCommandIntent;
	assert.equal(first.sessionId, "s-1");
	assert.equal(first.submit, false);
	store.requestConsoleCommand({
		sessionId: "s-1",
		command: "ls",
		submit: true,
	});
	const second = useUiPreferencesStore.getState().consoleCommandIntent;
	assert.notEqual(second.nonce, first.nonce, "two presses are two intents");
	// A late clear for the FIRST press must not wipe the second one.
	store.clearConsoleCommandIntent(first.nonce);
	assert.equal(
		useUiPreferencesStore.getState().consoleCommandIntent?.nonce,
		second.nonce,
	);
	assert.equal(
		"consoleCommandIntent" in
			persistedUiPreferences(useUiPreferencesStore.getState()),
		false,
		"a relaunch cannot replay — or re-run — a command",
	);
	store.clearConsoleCommandIntent(second.nonce);
	assert.equal(useUiPreferencesStore.getState().consoleCommandIntent, null);
});

/* ------------------------------------------------------------ the delivery */

const fakeClock = () => {
	let now = 0;
	return {
		now: () => now,
		sleep: async (ms) => {
			now += ms;
		},
		advance: (ms) => {
			now += ms;
		},
	};
};

test("delivery waits for output plus a quiet window, then pastes; Enter only for submit", async () => {
	const clock = fakeClock();
	const writes = [];
	const api = {
		input: async (surface, text, options) =>
			writes.push(["input", surface, text, options]),
		keys: async (surface, keys) => writes.push(["keys", surface, keys]),
	};
	let outputAt = null;
	// The prompt arrives 40 ms in.
	const lastOutputAt = () => {
		if (outputAt === null && clock.now() >= 40) outputAt = 40;
		return outputAt;
	};
	const readiness = await deliverConsoleCommand(
		api,
		{ surface: "con:1", command: "ls -la", submit: false, lastOutputAt },
		clock,
	);
	assert.equal(readiness, "ready");
	assert.ok(clock.now() >= 40 + CONSOLE_COMMAND_QUIET_MS);
	assert.ok(clock.now() < CONSOLE_COMMAND_READY_CAP_MS);
	assert.deepEqual(writes, [["input", "con:1", "ls -la", { paste: true }]]);

	writes.length = 0;
	await deliverConsoleCommand(
		api,
		{ surface: "con:2", command: "ls", submit: true, lastOutputAt: () => 0 },
		fakeClock(),
	);
	assert.deepEqual(writes, [
		["input", "con:2", "ls", { paste: true }],
		["keys", "con:2", ["enter"]],
	]);
});

test("a shell that never prints is written to at the cap — the pty buffers typeahead", async () => {
	const clock = fakeClock();
	assert.equal(await waitForConsoleReady(() => null, clock), "capped");
	assert.ok(clock.now() >= CONSOLE_COMMAND_READY_CAP_MS);
	// A shell that keeps printing never goes quiet: the cap still bounds it.
	const busy = fakeClock();
	assert.equal(await waitForConsoleReady(() => busy.now(), busy), "capped");
});

/* ------------------------------------------------------------ the panel */

/* The English copy these assertions read, hoisted (biome `useTopLevelRegex`). */
const DIALOG_TITLE = /Run this command\?/;
const NOTICE_ELSEWHERE =
	/The agent works on Mac mini\. This runs here, not there\./;
const DEVICE_REMOTE_USER = /not on Mac mini, where the agent works/;
// Round 1 remediation (D1, D3, U3, U4/U5).
const SCROLL_CAP = /max-h-|overflow-y-auto/;
const WIDE_PANEL = /w-\[35rem\]/;
const FULL_INK = /text-ink/;
const CAUTION =
	/Agent commands can be wrong or unsafe\. Read this one before you run it\./;
const INSERT_HINT = /Type it into a new terminal without running it/;
const COPY_LABEL = /Copy/;
const RUN_HINT = /Type it into a new terminal and run it, after you confirm/;

const { createElement } = React;
const NOW = 1_700_000_000_000;

const commandAsk = (overrides = {}, question = {}) => ({
	ask_id: "ask-1",
	created_at: NOW - 60_000,
	expires_at: NOW + 600_000,
	timeout_s: 900,
	urgent: false,
	status: "open",
	delivered: false,
	questions: [
		{
			id: "q1",
			question: "glab is signed out. Sign in, then tell me when it's done.",
			options: [{ label: "Done" }],
			command: "glab auth login",
			command_target: "agent",
			...question,
		},
	],
	...overrides,
});

const panelElement = (asks, extra = {}) =>
	createElement(AskPanel, {
		view: askQueueView({
			asks,
			asks_open: asks.filter((ask) => ask.status === "open").length,
		}),
		nowMs: NOW,
		answering: false,
		drafts: {},
		onDraftChange: () => undefined,
		onAnswer: () => undefined,
		onDecline: () => undefined,
		...extra,
	});

async function mount(element) {
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	const render = async (next) => {
		await act(async () => root.render(next));
	};
	await render(element);
	return {
		container,
		render,
		async unmount() {
			await act(async () => root.unmount());
			container.remove();
		},
	};
}

const click = async (node) => {
	await act(async () => {
		node.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
	});
};
const dialog = () => document.body.querySelector('[role="dialog"]');
const here = () => ({ kind: "here" });

const handoffOwner = "a110000001";
const handoff = {
	surface: "ui:7",
	origin: "https://fixture.example.test",
	key: "a".repeat(64),
};
const handoffAsk = (changes = {}) => ({
	ask_id: "a-browser",
	session_id: handoffOwner,
	status: "open",
	created_at: 1_760_000_000_000,
	expires_at: Date.now() + 60000,
	questions: [{ id: "done", question: "Synthetic browser step" }],
	browser_handoff: handoff,
	...changes,
});
const handoffTab = (changes = {}) => ({
	tabId: 7,
	sessionId: handoffOwner,
	title: "Exact synthetic tab",
	browserHandoff: { origin: handoff.origin, key: handoff.key },
	...changes,
});

function handoffPress() {
	const ask = handoffAsk();
	const calls = [];
	const owner = { path: `/chat/${handoffOwner}`, conversationId: handoffOwner };
	const current = {
		ask,
		owner,
		view: owner,
		tab: handoffTab(),
		placement: here(),
		activeTabId: 1,
	};
	const request = { sessionId: handoffOwner, ask, readAsk: () => current.ask };
	const services = {
		view: () => current.view,
		placement: () => current.placement,
		refreshChatAsk: async () => ({ ...ask }),
		refresh: async () => ({
			activeTabId: current.activeTabId,
			handoffSelection: 0,
			handoffLayoutFence: 0,
			tabs: current.tab ? [current.tab] : [],
		}),
		begin: async ({ sequence, slot }) => ({
			sequence,
			slot,
			nonce: "test-main-reservation",
		}),
		cancel: () => {},
		reveal: async (...args) => {
			calls.push(["reveal", ...args]);
			return true;
		},
	};
	return { request, services, calls, current };
}

test("Ask browser handoff requires an explicit, canonical embedded identity on a waiting local Ask", () => {
	assert.deepEqual(askBrowserHandoffOf(handoffAsk(), handoffOwner), {
		...handoff,
		tabId: 7,
	});
	for (const changes of [
		{
			browser_handoff: undefined,
			questions: [{ id: "done", command: "git status" }],
		},
		{ status: "answered" },
		{ status: "timed_out" },
		{ expires_at: Date.now() - 1 },
		{ expires_at: Number.NaN },
		{ relay: { session_id: "other" } },
		{ questions: [{ id: "bridge", bridge: { kind: "bridge" } }] },
		{ session_id: "other" },
	])
		assert.equal(
			askBrowserHandoffOf(handoffAsk(changes), handoffOwner),
			null,
			JSON.stringify(changes),
		);
	for (const changes of [
		...[
			"ui:0",
			"ui:07",
			"ui:+7",
			"ui:7:nonce",
			"ui:9007199254740992",
			"bridge:7",
			"ui:7\n",
		].map((surface) => ({ surface })),
		...[
			`${handoff.origin}/`,
			`${handoff.origin}?foo=1`,
			`${handoff.origin}#x`,
			"https://fixture.example.test:443",
			"https://FIXTURE.example.test",
			"https://foo@fixture.example.test",
			"file:///login",
			"blob:https://fixture.example.test/id",
		].map((origin) => ({ origin })),
		{ key: "A".repeat(64) },
		{ key: `${"a".repeat(63)}\n` },
	])
		assert.equal(
			askBrowserHandoffOf(
				handoffAsk({ browser_handoff: { ...handoff, ...changes } }),
				handoffOwner,
			),
			null,
			JSON.stringify(changes),
		);
});

test("Ask browser handoff stages one exact Canvas target without a selection IPC and awaits its result", async () => {
	const { request, services, current, calls } = handoffPress();
	const { promise: result, resolve: settle } = Promise.withResolvers();
	const { promise: staged, resolve: markStaged } = Promise.withResolvers();
	services.reveal = (...args) => {
		calls.push(["reveal", ...args]);
		markStaged();
		return result;
	};
	assert.equal(askBrowserHandoffOf(request.ask, handoffOwner).tabId, 7);
	assert.deepEqual(calls, []);
	const open = openAskBrowserHandoff(request, services);
	await staged;
	assert.equal(calls.length, 1);
	assert.deepEqual(calls[0].slice(0, 4), [
		"reveal",
		handoffOwner,
		7,
		current.tab.title,
	]);
	const receipt = calls[0][4];
	assert.deepEqual(receipt.proof, handoff);
	assert.equal(receipt.isEligible(), true);
	assert.equal(receipt.controller.signal.aborted, false);
	assert.equal(current.activeTabId, 1, "staging did not select a native tab");
	settle(true);
	assert.equal(await open, true);
});

test("Ask browser handoff refuses unknown/remote owners, replaced tabs, and stale context before native activation", async () => {
	for (const compile of [
		(current) => {
			current.placement = { kind: "elsewhere" };
		},
		(current) => {
			current.placement = { kind: "unknown" };
		},
		(current) => {
			current.ask = handoffAsk({ status: "answered" });
		},
		(current) => {
			current.ask = handoffAsk({ created_at: 10 });
		},
		(current) => {
			current.ask = { ...current.ask, created_at: undefined };
		},
		(current) => {
			current.view = { path: "/browser", conversationId: handoffOwner };
		},
		(current) => {
			current.tab = null;
		},
		(current) => {
			current.tab = handoffTab({ sessionId: "other" });
		},
		(current) => {
			current.tab = handoffTab({ browserHandoff: undefined });
		},
		(current) => {
			current.tab = handoffTab({
				browserHandoff: { origin: handoff.origin, key: "b".repeat(64) },
			});
		},
		(current) => {
			current.tab = handoffTab({
				browserHandoff: {
					origin: "https://other.example.test",
					key: handoff.key,
				},
			});
		},
	]) {
		const { request, services, current, calls } = handoffPress();
		compile(current);
		assert.equal(
			await openAskBrowserHandoff(request, services),
			false,
			compile.toString(),
		);
		assert.deepEqual(calls, []);
	}
});

test("manual chat shortcut validates the painted Ask after projection and before native begin", async () => {
	for (const mode of [
		"withdrawn",
		"unstamped",
		"superseded",
		"rebound",
		"owner offline",
		"left during read",
		"settled during read",
		"current",
	]) {
		const { request, services, current, calls } = handoffPress();
		if (mode === "unstamped") request.ask.created_at = undefined;
		const refresh = services.refresh;
		services.refresh = async () => {
			const projection = await refresh();
			calls.push("projected");
			return projection;
		};
		services.refreshChatAsk = async (owner, id) => {
			calls.push([owner, id]);
			const fresh = { ...request.ask };
			if (mode === "withdrawn") return undefined;
			if (mode === "superseded") fresh.created_at += 1;
			if (mode === "rebound")
				fresh.browser_handoff = { ...handoff, key: "b".repeat(64) };
			if (mode === "owner offline") throw new Error("unavailable");
			if (mode === "left during read")
				current.view = { path: "/chat/other", conversationId: "other" };
			if (mode === "settled during read") current.ask = undefined;
			return fresh;
		};
		const begin = services.begin;
		services.begin = (reservation) => {
			calls.push("begin");
			return begin(reservation);
		};
		services.reveal = async () => {
			calls.push("reveal");
			return true;
		};
		assert.equal(
			await openAskBrowserHandoff(request, services),
			mode === "current",
			mode,
		);
		const expected =
			mode === "unstamped"
				? []
				: ["projected", [handoffOwner, request.ask.ask_id]];
		if (mode === "current") expected.push("begin", "reveal");
		assert.deepEqual(calls, expected, mode);
	}
});

test("fleet Ask browser handoff rechecks the target Ask and viewed conversation after switching", async () => {
	for (const result of [
		"ok",
		"failed",
		"left",
		"closed",
		"settled",
		"expired",
		"backend-ended",
	]) {
		const { request, services, current, calls } = handoffPress();
		current.view = { path: "/chat/other", conversationId: "other" };
		let drawerOpen = true;
		let opening = false;
		request.fleet = {
			isOpen: () => drawerOpen,
			openConversation: async () => {
				opening = true;
				if (result !== "left") current.view = current.owner;
				if (result === "closed") drawerOpen = false;
				return result !== "failed";
			},
			refreshAsk: async () => {
				if (opening && result === "settled")
					return handoffAsk({ status: "answered" });
				if (opening && result === "expired")
					return handoffAsk({ expires_at: 1 });
				if (opening && result === "backend-ended") return undefined;
				return current.ask;
			},
		};
		assert.equal(
			await openAskBrowserHandoff(request, services),
			result === "ok",
			result,
		);
		assert.deepEqual(
			calls.map(([call]) => call),
			result === "ok" ? ["reveal"] : [],
			result,
		);
	}
});

test("fleet Ask browser handoff admits the owner on the source URL only during the synchronous switch", async (t) => {
	const store = useCanonicalSessionsStore;
	const { activeSessionId } = store.getState();
	t.after(() => store.setState({ activeSessionId }));
	for (const mode of ["ok", "wrong-owner", "wrong-path", "late", "replay"]) {
		const { request, services, current, calls } = handoffPress();
		const source = "/chat/other";
		let path = source;
		store.setState({ activeSessionId: "other" });
		services.view = () => ({
			path,
			conversationId: store.getState().activeSessionId,
		});
		const begin = services.begin;
		services.begin = (request) => {
			calls.push(["begin"]);
			return begin(request);
		};
		request.fleet = {
			isOpen: () => true,
			openConversation: async () => {
				// Like openConversation, publish the store before writing the URL.
				// Every case ends on the owner: a final-state-only check would pass.
				if (mode === "wrong-owner")
					store.setState({ activeSessionId: "third" });
				if (mode === "wrong-path") path = "/settings";
				store.setState({ activeSessionId: handoffOwner });
				if (mode === "late") await Promise.resolve();
				path = current.owner.path;
				return true;
			},
			refreshAsk: async () => {
				if (mode === "replay" && path === current.owner.path) {
					path = source;
					window.dispatchEvent(new window.Event("hashchange"));
					path = current.owner.path;
				}
				return current.ask;
			},
		};
		assert.equal(
			await openAskBrowserHandoff(request, services),
			mode === "ok",
			mode,
		);
		assert.deepEqual(
			calls.map(([call]) => call),
			mode === "ok" ? ["begin", "reveal"] : [],
			mode,
		);
	}
});

test("Ask browser handoff surfaces failure if the staged attempt is refused or cannot complete", async () => {
	for (const reveal of [
		async () => false,
		async () => {
			throw new Error("old host");
		},
	]) {
		const { request, services, current } = handoffPress();
		assert.equal(
			await openAskBrowserHandoff(request, { ...services, reveal }),
			false,
		);
		assert.equal(current.activeTabId, 1);
	}
});

test("the row shows the command verbatim; Insert files it with no dialog and no Enter", async () => {
	const calls = [];
	const rig = await mount(
		panelElement([commandAsk()], {
			onCommand: ({ ask, questionId, command, submit }) => {
				calls.push([ask.ask_id, questionId, command, submit]);
				return true;
			},
			commandPlacementOf: here,
		}),
	);
	try {
		const row = rig.container.querySelector("[data-ask-command]");
		assert.ok(row, "the row is drawn for an answerable ask");
		assert.equal(
			row.querySelector("[data-ask-command-text]").textContent,
			"glab auth login",
		);
		await click(row.querySelector("[data-ask-command-insert]"));
		assert.deepEqual(calls, [["ask-1", "q1", "glab auth login", false]]);
		assert.equal(dialog(), null, "Insert opens no dialog");
	} finally {
		await rig.unmount();
	}
});

test("Run… needs the confirm: Cancel holds the focus, and only the confirm submits", async () => {
	const calls = [];
	const rig = await mount(
		panelElement([commandAsk()], {
			onCommand: ({ ask, questionId, command, submit }) => {
				calls.push([ask.ask_id, questionId, command, submit]);
				return true;
			},
			commandPlacementOf: here,
		}),
	);
	try {
		const run = rig.container.querySelector("[data-ask-command-run]");
		assert.ok(run, "Run… is offered: agent command, agent on this computer");
		await click(run);
		const open = dialog();
		assert.ok(open, "the press opens the confirmation");
		assert.deepEqual(calls, [], "nothing is typed before the confirm");
		assert.match(open.textContent, DIALOG_TITLE);
		assert.equal(
			open.querySelector("[data-ask-command-text]").textContent,
			"glab auth login",
			"the exact command, verbatim",
		);
		assert.equal(
			open.querySelector("[data-ask-command-device]").dataset.askCommandDevice,
			"local",
		);
		await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
		assert.ok(
			document.activeElement?.hasAttribute("data-cancel-action"),
			`Cancel takes the focus by default (focused: ${document.activeElement?.outerHTML?.slice(0, 80)})`,
		);
		// Cancel submits nothing.
		await click(open.querySelector("[data-cancel-action]"));
		assert.deepEqual(calls, []);
		assert.equal(dialog(), null);
		// Confirm is the only way to submit.
		await click(rig.container.querySelector("[data-ask-command-run]"));
		await click(dialog().querySelector("[data-confirm-action]"));
		assert.deepEqual(calls, [["ask-1", "q1", "glab auth login", true]]);
	} finally {
		await rig.unmount();
	}
});

test("an agent command in a conversation whose agent is elsewhere offers Insert only, and says why", async () => {
	const rig = await mount(
		panelElement([commandAsk()], {
			onCommand: () => true,
			commandPlacementOf: () => ({ kind: "elsewhere", device: "Mac mini" }),
		}),
	);
	try {
		const row = rig.container.querySelector("[data-ask-command]");
		assert.equal(row.querySelector("[data-ask-command-run]"), null);
		assert.ok(row.querySelector("[data-ask-command-insert]"));
		assert.match(
			row.querySelector("[data-ask-command-notice]").textContent,
			NOTICE_ELSEWHERE,
		);
	} finally {
		await rig.unmount();
	}
});

test("a user command in a remote conversation runs here, and the dialog says not there", async () => {
	const rig = await mount(
		panelElement([commandAsk({}, { command_target: "user" })], {
			onCommand: () => true,
			commandPlacementOf: () => ({ kind: "elsewhere", device: "Mac mini" }),
		}),
	);
	try {
		await click(rig.container.querySelector("[data-ask-command-run]"));
		const line = dialog().querySelector("[data-ask-command-device]");
		assert.equal(line.dataset.askCommandDevice, "remote_user");
		assert.match(line.textContent, DEVICE_REMOTE_USER);
	} finally {
		await rig.unmount();
	}
});

test("no placement supplied, or no target on the row, fails closed to Insert only", async () => {
	for (const [label, ask, extra] of [
		["no placement", commandAsk(), {}],
		[
			"no target",
			commandAsk({}, { command_target: undefined }),
			{ commandPlacementOf: here },
		],
	]) {
		const rig = await mount(
			panelElement([ask], { onCommand: () => true, ...extra }),
		);
		try {
			const row = rig.container.querySelector("[data-ask-command]");
			assert.equal(row.querySelector("[data-ask-command-run]"), null, label);
			assert.ok(row.querySelector("[data-ask-command-notice]"), label);
		} finally {
			await rig.unmount();
		}
	}
});

test("a forged command, a settled ask, or a read-only mount draws no terminal door", async () => {
	const forged = await mount(
		panelElement([commandAsk({}, { command: "ls\nrm -rf ~" })], {
			onCommand: () => true,
			commandPlacementOf: here,
		}),
	);
	try {
		assert.equal(forged.container.querySelector("[data-ask-command]"), null);
	} finally {
		await forged.unmount();
	}
	const readOnly = await mount(
		panelElement([commandAsk()], { commandPlacementOf: here }),
	);
	try {
		const row = readOnly.container.querySelector("[data-ask-command]");
		assert.ok(row, "the command is still shown, with Copy");
		assert.equal(row.querySelector("[data-ask-command-insert]"), null);
		assert.equal(row.querySelector("[data-ask-command-run]"), null);
	} finally {
		await readOnly.unmount();
	}
	const settled = await mount(
		panelElement(
			[
				commandAsk({
					status: "answered",
					answers: { q1: ["Done"] },
					delivered: true,
				}),
			],
			{ onCommand: () => true, commandPlacementOf: here },
		),
	);
	try {
		assert.equal(settled.container.querySelector("[data-ask-command]"), null);
	} finally {
		await settled.unmount();
	}
});

test("an ask that closes under the open dialog withholds the confirm, with a note", async () => {
	const calls = [];
	const props = {
		onCommand: (_ask, _command, submit) => calls.push(submit),
		commandPlacementOf: here,
	};
	const rig = await mount(panelElement([commandAsk()], props));
	try {
		await click(rig.container.querySelector("[data-ask-command-run]"));
		assert.ok(dialog());
		await rig.render(
			panelElement(
				[
					commandAsk({
						status: "answered",
						answers: { q1: ["Done"] },
						delivered: true,
					}),
				],
				props,
			),
		);
		const open = dialog();
		assert.ok(
			open,
			"the dialog stays up rather than vanishing under the reader",
		);
		assert.ok(open.querySelector("[data-ask-command-closed]"));
		const confirm = open.querySelector("[data-confirm-action]");
		assert.equal(confirm.disabled, true);
		assert.equal(
			open.querySelector("[data-cancel-action]").disabled,
			false,
			"the way out stays live",
		);
		await click(confirm);
		assert.deepEqual(calls, []);
	} finally {
		await rig.unmount();
	}
});

test("fileAskCommand files only the ask's own validated command, and refuses a submit Run would not offer", () => {
	const store = useUiPreferencesStore.getState();
	const reset = () => {
		const pending = useUiPreferencesStore.getState().consoleCommandIntent;
		if (pending) store.clearConsoleCommandIntent(pending.nonce);
		useUiPreferencesStore.getState().setRightCanvasOpen(false);
	};
	const ask = commandAsk();
	reset();
	assert.equal(
		fileAskCommand({
			sessionId: "s-1",
			ask,
			questionId: "q1",
			command: "rm -rf ~",
			submit: false,
		}),
		false,
		"a string that is not the ask's own command is refused",
	);
	assert.equal(useUiPreferencesStore.getState().consoleCommandIntent, null);
	// An unknown conversation is not provably here, so an agent command's submit fails closed.
	assert.equal(
		fileAskCommand({
			sessionId: "s-unknown",
			ask,
			questionId: "q1",
			command: "glab auth login",
			submit: true,
		}),
		false,
	);
	assert.equal(useUiPreferencesStore.getState().consoleCommandIntent, null);
	// Insert is always allowed for a valid command.
	assert.equal(
		fileAskCommand({
			sessionId: "s-unknown",
			ask,
			questionId: "q1",
			command: "glab auth login",
			submit: false,
		}),
		true,
	);
	const filed = useUiPreferencesStore.getState().consoleCommandIntent;
	assert.equal(filed?.sessionId, "s-unknown");
	assert.equal(filed?.submit, false);
	reset();
	// A user-target command may submit wherever the agent is.
	const userAsk = commandAsk({}, { command_target: "user" });
	assert.equal(
		fileAskCommand({
			sessionId: "s-unknown",
			ask: userAsk,
			questionId: "q1",
			command: "glab auth login",
			submit: true,
		}),
		true,
	);
	assert.equal(
		useUiPreferencesStore.getState().consoleCommandIntent?.submit,
		true,
	);
	reset();
	assert.ok(
		useCanonicalSessionsStore,
		"the placement read is the real store's",
	);
});

test("the fleet press waves the ask off BEFORE opening its conversation, then files", () => {
	// Regression (measured in the built app): opening the conversation first let the
	// ask-open policy re-open the session drawer over the console, so nothing was typed.
	const order = [];
	const navigate = () => undefined;
	const ask = commandAsk();
	const filed = fileFleetAskCommand(
		{
			sessionId: "s-9",
			ask,
			questionId: "q1",
			command: "glab auth login",
			submit: false,
			navigate,
		},
		{
			dismissals: {
				record: (id, reading) => order.push(["record", id, reading]),
			},
			open: (nav, id) => order.push(["open", id, nav === navigate]),
			file: (request) => {
				order.push([
					"file",
					request.sessionId,
					request.questionId,
					request.command,
					request.submit,
				]);
				return true;
			},
		},
	);
	assert.equal(filed, true);
	assert.deepEqual(order, [
		["record", "s-9", { outstandingIds: ["ask-1"], listComplete: true }],
		["open", "s-9", true],
		["file", "s-9", "q1", "glab auth login", false],
	]);
});

/* ------------------------------------------------ round 1 remediation */

const settleTicks = () =>
	act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
const pressEscape = async () => {
	await act(async () => {
		(document.activeElement ?? document.body).dispatchEvent(
			new window.KeyboardEvent("keydown", {
				key: "Escape",
				bubbles: true,
				cancelable: true,
			}),
		);
	});
	await settleTicks();
};

test("closing the Run dialog returns focus to Run… — Cancel and Escape (UX U1)", async () => {
	const rig = await mount(
		panelElement([commandAsk()], {
			onCommand: () => true,
			commandPlacementOf: here,
		}),
	);
	try {
		for (const [label, close] of [
			["Cancel", () => click(dialog().querySelector("[data-cancel-action]"))],
			["Escape", pressEscape],
		]) {
			const run = rig.container.querySelector("[data-ask-command-run]");
			run.focus();
			await click(run);
			await settleTicks();
			assert.ok(dialog(), `${label}: the dialog is open`);
			assert.ok(
				dialog().contains(document.activeElement),
				`${label}: focus is in the dialog while it is up`,
			);
			await close();
			await settleTicks();
			assert.equal(dialog(), null, `${label}: the dialog closed`);
			assert.equal(
				document.activeElement,
				rig.container.querySelector("[data-ask-command-run]"),
				`${label}: focus is back on Run… (was ${document.activeElement?.tagName})`,
			);
		}
	} finally {
		await rig.unmount();
	}
});

test("a confirm the press-time re-check refuses keeps the dialog up, confirm withheld, with a reason (m3)", async () => {
	const calls = [];
	const rig = await mount(
		panelElement([commandAsk()], {
			onCommand: (request) => {
				calls.push(request.submit);
				return false;
			},
			commandPlacementOf: here,
		}),
	);
	try {
		await click(rig.container.querySelector("[data-ask-command-run]"));
		await click(dialog().querySelector("[data-confirm-action]"));
		assert.deepEqual(calls, [true], "the confirm was attempted once");
		const open = dialog();
		assert.ok(open, "the dialog did not silently close");
		assert.ok(open.querySelector("[data-ask-command-refused]"));
		assert.equal(open.querySelector("[data-confirm-action]").disabled, true);
		assert.equal(open.querySelector("[data-cancel-action]").disabled, false);
		await click(open.querySelector("[data-confirm-action]"));
		assert.deepEqual(calls, [true], "a withheld confirm files nothing more");
		// A fresh press starts clean.
		await click(open.querySelector("[data-cancel-action]"));
		await click(rig.container.querySelector("[data-ask-command-run]"));
		assert.equal(dialog().querySelector("[data-ask-command-refused]"), null);
	} finally {
		await rig.unmount();
	}
});

test("the dialog shows the whole command: no scroll cap, a wider panel, and the caution in full ink (D1, D3)", async () => {
	const long = `echo ${"a".repeat(494)}`;
	const rig = await mount(
		panelElement([commandAsk({}, { command: long })], {
			onCommand: () => true,
			commandPlacementOf: here,
		}),
	);
	try {
		await click(rig.container.querySelector("[data-ask-command-run]"));
		const open = dialog();
		const text = open.querySelector("[data-ask-command-text]");
		assert.equal(text.textContent, long, "verbatim, never truncated");
		// Up to the message root: the dialog primitive's own body scroller (its
		// guard for windows too small for any dialog) is not this box.
		const message = open.querySelector("[data-ask-command-dialog]");
		for (let node = text; node && node !== message; node = node.parentElement) {
			assert.doesNotMatch(
				node.className ?? "",
				SCROLL_CAP,
				"nothing between the command and the message caps or scrolls it",
			);
		}
		assert.match(open.className, WIDE_PANEL, "the panel is ~560px wide");
		const caution = open.querySelector("[data-ask-command-caution]");
		assert.match(caution.className, FULL_INK);
		assert.ok(
			caution.querySelector("svg.text-warning"),
			"the existing warning glyph and tone",
		);
		assert.match(caution.textContent, CAUTION);
	} finally {
		await rig.unmount();
	}
});

test("on a remote conversation the device notice describes every button (UX U3); labels are the round-1 ones", async () => {
	const rig = await mount(
		panelElement([commandAsk()], {
			onCommand: () => true,
			commandPlacementOf: () => ({ kind: "elsewhere", device: "Mac mini" }),
		}),
	);
	try {
		const row = rig.container.querySelector("[data-ask-command]");
		const notice = row.querySelector("[data-ask-command-notice]");
		assert.ok(notice.id, "the notice can be referenced");
		const describedText = (node) =>
			(node.getAttribute("aria-describedby") ?? "")
				.split(" ")
				.filter(Boolean)
				.map((id) => document.getElementById(id)?.textContent ?? "")
				.join(" | ");
		const insert = row.querySelector("[data-ask-command-insert]");
		assert.equal(insert.textContent, "Open in terminal");
		assert.match(describedText(insert), NOTICE_ELSEWHERE);
		assert.match(
			describedText(insert),
			INSERT_HINT,
			"its own hint survives beside the notice",
		);
		const copy = [...row.querySelectorAll("button")].find((node) =>
			COPY_LABEL.test(node.textContent),
		);
		assert.match(describedText(copy), NOTICE_ELSEWHERE);
		assert.match(describedText(row), NOTICE_ELSEWHERE, "and the group");
	} finally {
		await rig.unmount();
	}
	const local = await mount(
		panelElement([commandAsk()], {
			onCommand: () => true,
			commandPlacementOf: here,
		}),
	);
	try {
		const row = local.container.querySelector("[data-ask-command]");
		const run = row.querySelector("[data-ask-command-run]");
		assert.equal(run.textContent, "Run…");
		assert.match(
			document.getElementById(run.getAttribute("aria-describedby")).textContent,
			RUN_HINT,
		);
		assert.equal(row.getAttribute("aria-describedby"), null, "no notice, none");
	} finally {
		await local.unmount();
	}
});

test("fileAskCommand matches the QUESTION ID, not the command text (n2)", () => {
	const reset = () => {
		const pending = useUiPreferencesStore.getState().consoleCommandIntent;
		if (pending)
			useUiPreferencesStore.getState().clearConsoleCommandIntent(pending.nonce);
	};
	reset();
	const twin = commandAsk();
	twin.questions = [
		{ ...twin.questions[0], id: "q-agent", command_target: "agent" },
		{ ...twin.questions[0], id: "q-user", command_target: "user" },
	];
	// The conversation is not provably here: the agent twin may not submit, the
	// user twin may. A match on the text found the agent twin first and refused.
	assert.equal(
		fileAskCommand({
			sessionId: "s-unknown",
			ask: twin,
			questionId: "q-user",
			command: "glab auth login",
			submit: true,
		}),
		true,
	);
	const filed = useUiPreferencesStore.getState().consoleCommandIntent;
	assert.equal(filed?.questionId, "q-user");
	assert.equal(filed?.askId, "ask-1");
	reset();
	assert.equal(
		fileAskCommand({
			sessionId: "s-unknown",
			ask: twin,
			questionId: "q-agent",
			command: "glab auth login",
			submit: true,
		}),
		false,
	);
	assert.equal(
		fileAskCommand({
			sessionId: "s-unknown",
			ask: twin,
			questionId: "q-missing",
			command: "glab auth login",
			submit: false,
		}),
		false,
		"an unknown question files nothing",
	);
	reset();
});

test("a filed press is dropped when the user leaves its conversation before pickup (Q1, m2b)", () => {
	const canonical = useCanonicalSessionsStore;
	const ui = useUiPreferencesStore;
	const reset = () => {
		const pending = ui.getState().consoleCommandIntent;
		if (pending) ui.getState().clearConsoleCommandIntent(pending.nonce);
	};
	const before = canonical.getState();
	const view = (activeSessionId, activeDraftKey = null, drafts = {}) =>
		canonical.setState({ activeSessionId, activeDraftKey, drafts });
	const userAsk = commandAsk({}, { command_target: "user" });
	try {
		// Leaving for another conversation drops it.
		view("s-1");
		reset();
		assert.equal(
			fileAskCommand({
				sessionId: "s-1",
				ask: userAsk,
				questionId: "q1",
				command: "glab auth login",
				submit: true,
			}),
			true,
		);
		const filed = ui.getState().consoleCommandIntent;
		canonical.setState({ sessions: before.sessions }); // an unrelated write
		assert.equal(
			ui.getState().consoleCommandIntent?.nonce,
			filed.nonce,
			"staying put keeps it",
		);
		view("s-2");
		assert.equal(ui.getState().consoleCommandIntent, null, "leaving drops it");
		view("s-1");
		assert.equal(
			ui.getState().consoleCommandIntent,
			null,
			"coming back does not revive it",
		);
		// A fresh New-chat draft is leaving too; an admitted draft of THIS
		// conversation is not.
		fileAskCommand({
			sessionId: "s-1",
			ask: userAsk,
			questionId: "q1",
			command: "glab auth login",
			submit: false,
		});
		view("s-1", "draft-a", { "draft-a": { sessionId: "s-1" } });
		assert.ok(ui.getState().consoleCommandIntent, "admitted draft: still here");
		view("s-1", "draft-b", { "draft-b": {} });
		assert.equal(ui.getState().consoleCommandIntent, null, "fresh draft: left");
		// A press that was picked up stops watching: a later switch clears nothing.
		view("s-1");
		fileAskCommand({
			sessionId: "s-1",
			ask: userAsk,
			questionId: "q1",
			command: "glab auth login",
			submit: false,
		});
		const taken = ui.getState().consoleCommandIntent;
		ui.getState().clearConsoleCommandIntent(taken.nonce);
		const next = ui.getState().requestConsoleCommand({
			sessionId: "s-2",
			command: "ls",
			submit: false,
		});
		view("s-2");
		assert.equal(
			ui.getState().consoleCommandIntent?.nonce,
			next.nonce,
			"the old watch does not touch a later press",
		);
	} finally {
		reset();
		canonical.setState({
			activeSessionId: before.activeSessionId,
			activeDraftKey: before.activeDraftKey,
			drafts: before.drafts,
		});
		ui.getState().setRightCanvasOpen(false);
	}
	assert.equal(typeof dropConsoleCommandOnLeave, "function");
});

test("askCommandStillRunnable: the pane's pickup guard, every refusal", () => {
	const rows = (ask) => askQueueView({ asks: [ask], asks_open: 1 }).rows;
	const intent = {
		askId: "ask-1",
		questionId: "q1",
		command: "glab auth login",
	};
	const open = rows(commandAsk());
	assert.equal(
		askCommandStillRunnable({ rows: open, intent, placement: here() }),
		true,
	);
	for (const [label, reading] of [
		[
			"answered",
			{
				rows: rows(
					commandAsk({ status: "answered", answers: { q1: ["Done"] } }),
				),
				intent,
				placement: here(),
			},
		],
		[
			"expired",
			{
				rows: rows(commandAsk({ status: "expired" })),
				intent,
				placement: here(),
			},
		],
		["gone", { rows: [], intent, placement: here() }],
		[
			"command changed",
			{
				rows: rows(commandAsk({}, { command: "gh auth login" })),
				intent,
				placement: here(),
			},
		],
		[
			"agent moved to a peer",
			{
				rows: open,
				intent,
				placement: { kind: "elsewhere", device: "Mac mini" },
			},
		],
		[
			"no ask id",
			{
				rows: open,
				intent: { ...intent, askId: undefined },
				placement: here(),
			},
		],
		[
			"other question",
			{
				rows: open,
				intent: { ...intent, questionId: "q9" },
				placement: here(),
			},
		],
	]) {
		assert.equal(askCommandStillRunnable(reading), false, label);
	}
});

test("fresh automatic Ask and browser proof may arrive in either order; later choices cancel", async () => {
	const restoreVisibility = Object.getOwnPropertyDescriptor(
		document,
		"visibilityState",
	);
	const restoreFocus = document.hasFocus;
	Object.defineProperty(document, "visibilityState", {
		configurable: true,
		value: "visible",
	});
	document.hasFocus = () => true;
	try {
		for (const mode of [
			"proof-first",
			"ask-first",
			"background",
			"later-selection",
			"cancel-after-begin",
		]) {
			const { request, services, current, calls } = handoffPress();
			let paneCurrent = mode !== "background";
			let invalidate;
			const cancels = [];
			request.automatic = {
				isCurrent: () => paneCurrent,
				subscribe: (fn) => {
					invalidate = fn;
					return () => {};
				},
			};
			// A fresh frame is already fenced by its live reader. A delayed
			// aggregate must not prevent it from revealing the exact tab.
			services.refreshChatAsk = async () => {
				calls.push(["unexpected aggregate read"]);
				return undefined;
			};
			services.cancel = (...args) => cancels.push(args);
			if (mode === "ask-first" || mode === "later-selection") {
				current.tab = null;
				services.wait = async (_session, _proof, signal) => {
					if (mode === "later-selection") {
						paneCurrent = false;
						invalidate();
					}
					assert.equal(signal.aborted, mode === "later-selection");
					current.tab = handoffTab();
					return services.refresh();
				};
			}
			if (mode === "cancel-after-begin")
				services.begin = async ({ sequence, slot }) => {
					paneCurrent = false;
					invalidate();
					return { sequence, slot, nonce: "late-reservation" };
				};
			const expected = mode === "proof-first" || mode === "ask-first";
			assert.equal(
				await openAskBrowserHandoff(request, services),
				expected,
				mode,
			);
			assert.equal(calls.length, Number(expected), mode);
			assert.equal(cancels.length, Number(mode === "cancel-after-begin"), mode);
		}
	} finally {
		document.hasFocus = restoreFocus;
		if (restoreVisibility)
			Object.defineProperty(document, "visibilityState", restoreVisibility);
		else
			assert.equal(Reflect.deleteProperty(document, "visibilityState"), true);
	}
});
