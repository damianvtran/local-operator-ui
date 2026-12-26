import assert from "node:assert/strict";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { after, test } from "node:test";
import { build, transform } from "esbuild";
import { JSDOM } from "jsdom";

/*
 * Slash picks driven through the shipped `MessageInput` in an isolated DOM.
 * Approval cases count composer dispatches. Rename also mounts the real
 * dispatcher, picker outlet and header; only the owner's transport is fake.
 *
 * The world is built BEFORE the bundle is imported, because the stores
 * (`zustand/persist`) read `localStorage` at module scope. The rig is cloned
 * from `credential-composer.test.mjs`'s harness, trimmed to what this file
 * needs: jsdom globals, the fetch stub, the bundle and the mount.
 */

const dom = new JSDOM("<!doctype html><div id='root'></div>", {
	url: "http://localhost/",
});
const { window } = dom;
const originals = new Map();
const liveTimers = [];
const realSetTimeout = globalThis.setTimeout;
const realSetInterval = globalThis.setInterval;

const tracked =
	(real) =>
	(...args) => {
		const id = real(...args);
		liveTimers.push(id);
		return id;
	};
globalThis.setTimeout = tracked(realSetTimeout);
globalThis.setInterval = tracked(realSetInterval);

for (const [key, value] of Object.entries({
	window,
	document: window.document,
	localStorage: window.localStorage,
	sessionStorage: window.sessionStorage,
	HTMLElement: window.HTMLElement,
	HTMLTextAreaElement: window.HTMLTextAreaElement,
	HTMLInputElement: window.HTMLInputElement,
	HTMLButtonElement: window.HTMLButtonElement,
	Element: window.Element,
	Node: window.Node,
	NodeFilter: window.NodeFilter,
	Event: window.Event,
	CustomEvent: window.CustomEvent,
	FocusEvent: window.FocusEvent,
	KeyboardEvent: window.KeyboardEvent,
	InputEvent: window.InputEvent,
	MouseEvent: window.MouseEvent,
	ClipboardEvent: window.ClipboardEvent,
	getComputedStyle: window.getComputedStyle.bind(window),
	IS_REACT_ACT_ENVIRONMENT: true,
	ResizeObserver: class {
		observe() {}
		unobserve() {}
		disconnect() {}
	},
	MutationObserver: window.MutationObserver,
	requestAnimationFrame: (callback) => realSetTimeout(() => callback(0), 0),
	cancelAnimationFrame: (id) => clearTimeout(id),
})) {
	originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
	Object.defineProperty(globalThis, key, {
		configurable: true,
		writable: true,
		value,
	});
}

Object.defineProperty(window.document, "visibilityState", { value: "hidden" });
Object.defineProperty(window.document, "hidden", { value: true });

window.setTimeout = tracked(realSetTimeout);
window.setInterval = tracked(realSetInterval);

const mediaQueries = new Map();
window.matchMedia = (query) => {
	const key = String(query);
	if (!mediaQueries.has(key)) {
		mediaQueries.set(key, {
			matches: false,
			media: key,
			onchange: null,
			addListener: () => {},
			removeListener: () => {},
			addEventListener: () => {},
			removeEventListener: () => {},
			dispatchEvent: () => false,
		});
	}
	return mediaQueries.get(key);
};

window.electron = {
	ipcRenderer: {
		on: () => () => {},
		removeListener: () => {},
		send: () => {},
		invoke: async (channel) =>
			channel === "get-platform-info"
				? { platform: "darwin" }
				: { canceled: true, filePaths: [] },
	},
};

/*
 * `/approvals` from the desktop popup, driven through the production composer:
 * a CLICK on a value row must dispatch exactly what typing the value and
 * pressing Enter dispatches (operator report 2026-11-24: clicking "auto" did
 * not apply; typing it + Enter applied and then "bugged out").
 */
const SESSION = "abcdef123456";
const COMMANDS = [
	{
		name: "btw",
		description: "Side conversation",
		aliases: ["bytheway"],
		arguments: "none",
		argument_shape: "any",
		echo: false,
		consumes_prompt: true,
		prefixes_text: true,
		destination: "session.aside",
		execution: "native",
	},
	{
		name: "usage",
		description: "Show provider usage quota",
		aliases: [],
		arguments: "optional",
		echo: false,
		consumes_prompt: false,
		destination: "usage",
		execution: "local",
	},
	{
		name: "approvals",
		description: "Tool approval mode",
		aliases: [],
		arguments: "optional",
		echo: false,
		consumes_prompt: false,
		destination: "session.approvals",
		execution: "owner",
	},
	{
		name: "rename",
		description: "Rename the conversation",
		aliases: ["title"],
		arguments: "optional",
		argument_shape: "any",
		echo: false,
		consumes_prompt: false,
		destination: "session.rename",
		execution: "owner",
	},
	{
		name: "resume",
		description: "Resume a conversation",
		aliases: [],
		arguments: "optional",
		echo: false,
		consumes_prompt: false,
		destination: "sessions.resume",
		execution: "owner",
	},
];
let ownerCommand;

const answer = (request) => {
	if (request.op === "config.get")
		return { values: { hosting: "local", model_name: "mock" } };
	if (request.op === "capabilities")
		return { desktop_available: true, features: { commands: 1 } };
	if (request.op === "commands.list") return { commands: COMMANDS };
	if (request.op === "usage.get")
		return { reports: [], source: "cached", fetched_at: 0 };
	if (request.op === "commands.entities")
		return { entities: [{ value: "auto" }, { value: "ask" }], current: "ask" };
	return {};
};
globalThis.fetch = async (_url, init) => {
	let request = {};
	try {
		request = JSON.parse(init?.body ?? "{}");
	} catch {
		request = {};
	}
	const result =
		request.op === "sessions.command"
			? await ownerCommand(request)
			: answer(request);
	return {
		ok: true,
		status: 200,
		json: async () =>
			result?.result?.fixtureRefusal ?? { status: 200, body: { result } },
	};
};
const bundle = await build({
	stdin: {
		contents: `
			export { subscriptionSpend } from "./src/renderer/src/features/chat/session-status/spend-basis-fixtures";
			export { TOOLTIP_DELAY_MS } from "./src/renderer/src/shared/components/ui/tooltip";
			export { MessageInput } from "./src/renderer/src/shared/components/composer/message-input.tsx";
			export { ChatHeader } from "./src/renderer/src/features/chat/components/chat-header";
			export { useSlashDispatch } from "./src/renderer/src/features/chat/components/slash-dispatch";
			export { PickerOutlet } from "./src/renderer/src/features/chat/pickers/picker-registry";
			export { useConversationInputStore } from "./src/renderer/src/shared/store/conversation-input-store";
			export { t } from "./src/i18n/messages";
			export { QueryClient, QueryClientProvider } from "@tanstack/react-query";
			export { MemoryRouter } from "react-router-dom";
			export { Toaster } from "sonner";
			export { resetToastDedup, showErrorToast, showWarningToast, replaceActionErrorToast } from "@shared/utils/toast-manager";
		`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime"],
	jsx: "automatic",
	alias: {
		"@shared": `${process.cwd()}/src/renderer/src/shared`,
		"@features": `${process.cwd()}/src/renderer/src/features`,
		"@assets": `${process.cwd()}/src/renderer/src/assets`,
	},
	loader: {
		".css": "empty",
		".svg": "text",
		".png": "dataurl",
		".webp": "dataurl",
	},
	define: { "import.meta.env": "{}" },
	banner: {
		js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
	},
	write: false,
});
const bundlePath = new URL(
	`./_approvals-pick-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(bundlePath, bundle.outputFiles[0].text);
const {
	subscriptionSpend,
	TOOLTIP_DELAY_MS,
	MessageInput,
	ChatHeader,
	useSlashDispatch,
	PickerOutlet,
	useConversationInputStore,
	t,
	QueryClient,
	QueryClientProvider,
	MemoryRouter,
	Toaster,
	resetToastDedup,
	showErrorToast,
	showWarningToast,
	replaceActionErrorToast,
} = await import(bundlePath.href);
await unlink(bundlePath);
const React = await import("react");
const { createRoot } = await import("react-dom/client");
const { act } = React;
const h = React.createElement;
const client = new QueryClient({
	defaultOptions: {
		queries: { gcTime: 0, retry: false, refetchOnWindowFocus: false },
	},
});
let root;
after(async () => {
	await act(async () => root?.unmount());
	client.clear();
	for (const id of liveTimers) {
		clearTimeout(id);
		clearInterval(id);
	}
	dom.window.close();
});
const settle = async () => {
	for (let pass = 0; pass < 12; pass++) {
		await act(async () => {
			await new Promise((resolve) => realSetTimeout(resolve, 0));
			await new Promise((resolve) => setImmediate(resolve));
		});
	}
};
async function mount(sessionStatus, receipt, conversationId = SESSION) {
	const dispatched = [];
	const sent = [];
	await act(async () => root?.unmount());
	root = createRoot(window.document.getElementById("root"));
	await act(async () => {
		root.render(
			h(
				QueryClientProvider,
				{ client },
				h(MessageInput, {
					isLoading: false,
					messages: [{ id: "m", role: "system", timestamp: new Date(0) }],
					conversationId,
					sessionStatus,
					onSendMessage: async (...args) => {
						sent.push(args);
						return true;
					},
					onSlashCommand: async (invocation) => {
						dispatched.push({ name: invocation.name, args: invocation.args });
						return receipt ?? "consumed";
					},
					onCredentialsStored: () => {},
					paneHasSession: true,
				}),
			),
		);
	});
	await settle();
	return { dispatched, sent };
}
const field = () => window.document.querySelector("textarea");
const writeValue = (f, next, caret) => {
	const setter = Object.getOwnPropertyDescriptor(
		window.HTMLTextAreaElement.prototype,
		"value",
	)?.set;
	setter.call(f, next);
	if (caret !== undefined) f.setSelectionRange(caret, caret);
	f.dispatchEvent(new window.Event("input", { bubbles: true }));
};
const type = async (text) => {
	for (const char of text) {
		const f = field();
		const at = f.selectionStart ?? f.value.length;
		await act(async () => {
			writeValue(f, f.value.slice(0, at) + char + f.value.slice(at), at + 1);
		});
		await settle();
	}
};
const press = async (key, options = {}) => {
	await act(async () => {
		field().dispatchEvent(
			new window.KeyboardEvent("keydown", {
				key,
				bubbles: true,
				cancelable: true,
				...options,
			}),
		);
	});
	await settle();
};
/* Hoisted: the scripts ratchet refuses a regex literal built per call. */
const WHITESPACE = /\s+/;
const optionNamed = (word) =>
	[...window.document.querySelectorAll('[role="option"]')].find(
		(node) => node.textContent?.trim().split(WHITESPACE)[0] === word,
	);
const click = async (node) => {
	await act(async () => {
		node.dispatchEvent(
			new window.MouseEvent("mousedown", { bubbles: true, cancelable: true }),
		);
		node.dispatchEvent(
			new window.MouseEvent("click", { bubbles: true, cancelable: true }),
		);
	});
	await settle();
};
const popupOpen = () =>
	window.document.querySelectorAll('[role="option"]').length > 0;
const slashOption = (id) =>
	document.querySelector(`[role="option"][id$="-${id}"]`);

for (const word of ["btw", "bytheway"]) {
	for (const edit of [false, true]) {
		test(`bare /${word} consumes only its own completion; later edit: ${edit}`, async () => {
			const pending = Promise.withResolvers();
			// Drafts survive unmounts; this deliberately abandoned edit must not
			// become the next fixture's initial composer text.
			const { dispatched, sent } = await mount(
				undefined,
				pending.promise,
				`side-${word}-${edit}`,
			);
			await writeDraft(`/${word}`);
			await press("Enter");
			assert.equal(dispatched.length, 1);
			assert.equal(dispatched[0].args, "");
			assert.ok(["btw", "bytheway"].includes(dispatched[0].name));
			assert.equal(field().value.endsWith(" "), true);
			if (edit) await writeDraft("new words");
			await act(async () => pending.resolve("consumed"));
			await settle();
			assert.equal(field().value, edit ? "new words" : "");
			assert.deepEqual(sent, []);
		});
	}
}

test("typing `/approvals auto` + Enter dispatches approvals auto once and clears the box", async () => {
	const { dispatched, sent } = await mount();
	await type("/approvals auto");
	await press("Enter");
	assert.deepEqual(dispatched, [{ name: "approvals", args: "auto" }]);
	assert.equal(sent.length, 0, "nothing is sent as a message");
	assert.equal(field().value, "", "the consumed command leaves the box empty");
	assert.equal(popupOpen(), false, "no list is left open over the empty box");
});

test("clicking the `auto` row dispatches exactly what typing it + Enter does", async () => {
	const { dispatched, sent } = await mount();
	await type("/approvals ");
	const row = optionNamed("auto");
	assert.ok(row, "the approvals list offers an auto row");
	await click(row);
	assert.deepEqual(dispatched, [{ name: "approvals", args: "auto" }]);
	assert.equal(sent.length, 0);
	assert.equal(field().value, "");
	assert.equal(popupOpen(), false);
});

const RENAME_SESSION = "deca10000001";
const OTHER_SESSION = "deca10000002";
const TITLE = "Initial title";
const receipt = (text, style = "info") => ({
	kind: "notice",
	text,
	style,
	data: {},
});
const renameRequests = (requests) =>
	requests.map(({ command, args, sessionId }) => [command, args, sessionId]);
const ownerRename = async ({ args }) =>
	args
		? receipt(`Renamed to ${args}`)
		: {
				kind: "native_action",
				destination: "session.rename",
				session_id: RENAME_SESSION,
				args: "",
				fields: [],
				data: {},
			};

function RenameHarness({ canonical, sent, active, switchable }) {
	const { dispatch, dispatchFromControl, picker } = useSlashDispatch({
		sessionId: active,
		canonical,
		addMessage: () => {},
		rebind: () => {},
	});
	return h(
		React.Fragment,
		null,
		h(ChatHeader, {
			agentName: active === RENAME_SESSION ? TITLE : "Other title",
			renameSessionId: active,
		}),
		!switchable &&
			h(ChatHeader, {
				agentName: "Other title",
				renameSessionId: OTHER_SESSION,
			}),
		!switchable && h(ChatHeader, { agentName: "Draft" }),
		h(MessageInput, {
			key: active,
			isLoading: false,
			messages: [{ id: "m", role: "system", timestamp: new Date(0) }],
			conversationId: active,
			sessionStatus: canonical.frontend.spend_channels && {
				frontend: canonical.frontend,
				costChannels: true,
				onCommand: dispatchFromControl,
			},
			paneHasSession: true,
			onSendMessage: async (text) => {
				sent.push(text);
				return true;
			},
			onSlashCommand: dispatch,
		}),
		h(PickerOutlet, { context: picker }),
		h(Toaster, { toastOptions: { closeButton: true } }),
	);
}

async function mountRename(
	respond = ownerRename,
	{ switchable = false, spendChannels } = {},
) {
	const requests = [];
	const notes = [];
	const sent = [];
	// The shared error-toast cooldown/outstanding map survives unmounting <Toaster>;
	// clear it per mount so repeating one refusal fixture still renders its toast.
	resetToastDedup();
	ownerCommand = async (request) => {
		requests.push(request);
		return { command: request.command, result: await respond(request) };
	};
	await act(async () => root?.unmount());
	const store = useConversationInputStore.getState();
	for (const id of [RENAME_SESSION, OTHER_SESSION]) {
		store.setCurrentInput(id, "");
		store.clearAttachments(id);
	}
	const canonical = {
		status: "live",
		frontend: {
			conversation_title: TITLE,
			spend_channels: spendChannels,
		},
		addNote: (text, tone) => notes.push({ text, tone }),
	};
	root = createRoot(window.document.getElementById("root"));
	const switchSession = async (active) => {
		await act(async () => {
			root.render(
				h(
					QueryClientProvider,
					{ client },
					h(
						MemoryRouter,
						{
							future: { v7_startTransition: true, v7_relativeSplatPath: true },
						},
						h(RenameHarness, { canonical, sent, active, switchable }),
					),
				),
			);
		});
		await settle();
	};
	await switchSession(RENAME_SESSION);
	return { requests, notes, sent, switchSession };
}

async function writeDraft(text, caret = text.length) {
	await act(async () => {
		field().focus();
		writeValue(field(), text, caret);
	});
	await settle();
}

const dialog = () => document.querySelector('[role="dialog"]');
const costTrigger = () => document.querySelector(".composer-dock-cost");
const costPanel = () =>
	document.querySelector('[role="dialog"][data-lo-floating]');
const pointer = async (target, type, relatedTarget = null) => {
	await act(async () => {
		target.dispatchEvent(
			new window.MouseEvent(type, { bubbles: true, relatedTarget }),
		);
	});
	await settle();
};

// The DOM harness forwards window timers to Node. Keep the pointer dwell on
// a deterministic clock; React's settle() still uses the original scheduler.
function hoverClock({ mock }) {
	mock.timers.enable({ apis: ["setTimeout"] });
	mock.method(window, "setTimeout", globalThis.setTimeout);
	mock.method(window, "clearTimeout", globalThis.clearTimeout);
	return async (ms = TOOLTIP_DELAY_MS) => {
		await act(async () => mock.timers.tick(ms));
		await settle();
	};
}

test("sweeping over cost never opens it; an explicit click bypasses and cancels the wait", async (ctx) => {
	await mount({
		frontend: { cumulative_parent_cost: 3, cost_knowledge: "exact" },
	});
	const advance = hoverClock(ctx);
	const button = costTrigger();
	// A sweep can leave before React commits the enter event's state change.
	await act(async () => {
		button.dispatchEvent(
			new window.MouseEvent("pointerover", { bubbles: true }),
		);
		button.dispatchEvent(
			new window.MouseEvent("pointerout", {
				bubbles: true,
				relatedTarget: field(),
			}),
		);
	});
	await advance();
	assert.equal(
		Boolean(costPanel()),
		false,
		"no delayed fly-by after a batched enter and leave",
	);
	await pointer(button, "pointerover");
	assert.equal(costPanel(), null);
	await advance(TOOLTIP_DELAY_MS - 1);
	assert.equal(costPanel(), null);
	await pointer(button, "pointerout", field());
	await advance();
	assert.equal(costPanel(), null);
	await pointer(button, "pointerover");
	await click(button);
	assert.ok(costPanel());
	await click(button);
	await advance();
	assert.equal(costPanel(), null);
});

test("draft usage opens the standard breakdown and sessionless machine panel without a Send", async (ctx) => {
	const ops = [];
	const fetch = globalThis.fetch;
	ctx.mock.method(globalThis, "fetch", (url, init) => {
		ops.push(JSON.parse(init?.body ?? "{}").op);
		return fetch(url, init);
	});
	const take = {
		recordId: "billed",
		provider: "elevenlabs",
		model: "scribe",
		seconds: 2,
		micro: 5744,
		funding: "usage_based",
		estimated: false,
	};
	const takes = [
		take,
		{
			...take,
			recordId: "plan",
			provider: "groq",
			model: "whisper",
			funding: "subscription",
			micro: 341,
		},
		{
			...take,
			recordId: "estimate",
			funding: "api_key",
			estimated: true,
			micro: 1,
		},
		{ ...take, recordId: "unknown", funding: "api_key", micro: null },
	];
	const sent = [];
	function Draft() {
		const { dispatchFromControl, picker } = useSlashDispatch({
			canonical: { status: "unavailable" },
			addMessage: () => {},
			rebind: () => {},
		});
		return h(
			React.Fragment,
			null,
			h(MessageInput, {
				conversationId: "draft:sample",
				messages: [],
				isLoading: false,
				chatDictation: { available: true, takes },
				sessionStatus: { frontend: null, draft: true },
				onSlashCommand: dispatchFromControl,
				onSendMessage: async (text) => sent.push(text),
			}),
			h(PickerOutlet, { context: picker }),
		);
	}
	await act(async () => root?.unmount());
	root = createRoot(window.document.getElementById("root"));
	await act(async () =>
		root.render(
			h(
				QueryClientProvider,
				{ client },
				h(
					MemoryRouter,
					{
						future: { v7_startTransition: true, v7_relativeSplatPath: true },
					},
					h(Draft),
				),
			),
		),
	);
	await settle();
	await writeDraft("Keep this transcript");
	const button = costTrigger();
	assert.equal(button.textContent, "≥$0.005744");
	await click(button);
	const panel = costPanel();
	assert.equal(panel.getAttribute("aria-label"), "Estimated usage value");
	for (const label of [
		"Covered by subscription",
		"No extra charge",
		"Usage-based billing",
		"Some usage couldn’t be priced.",
	]) {
		assert.ok(panel.textContent.includes(label), label);
	}
	assert.ok(!panel.textContent.includes("ElevenLabs"));
	assert.ok(!panel.textContent.includes("Model usage only"));
	const disclosure = panel.querySelector("button[aria-expanded]");
	assert.equal(disclosure.textContent, "Breakdown");
	await click(disclosure);
	const details = panel.querySelector("section").textContent;
	for (const label of [
		"ElevenLabs · scribe · 2 sec",
		"Groq · whisper",
		"(API-equivalent)",
		"$0.000341",
		"$0.000001",
		"Estimated cost",
		"Price unavailable",
	]) {
		assert.ok(details.includes(label), `${label} in ${details}`);
	}
	const action = panel.querySelector("button:not([aria-expanded])");
	assert.equal(action.textContent, "View usage");
	await click(action);
	assert.ok(dialog().textContent.includes("Provider usage"));
	assert.equal(field().value, "Keep this transcript");
	assert.deepEqual(sent, []);
	assert.ok(
		!ops.includes("sessions.create") && !ops.includes("sessions.command"),
	);
});

test("cost hover → breakdown → View usage opens the real machine panel without sending or changing the draft", async (ctx) => {
	const { requests, sent } = await mountRename(ownerRename, {
		spendChannels: {
			...subscriptionSpend,
			knowledge: "partial",
			by_funding: {
				subscription: 11_620_000,
				extra_credits: 499_999,
				api_key: 200_000,
				usage_based: 90_001,
			},
			tools: { amount_micro: 790_000, knowledge: "partial" },
			breakdown: {
				by_agent: [
					{ id: "parent", label: "Parent", amount_micro: 790_000 },
					{ id: "subagents", label: "Subagents", amount_micro: 11_620_000 },
				],
				by_source: [
					{ id: "image", label: "Images", amount_micro: 590_000 },
					{ id: "search", label: "Search", amount_micro: 200_000 },
					{ id: "inference", label: "Inference", amount_micro: 11_620_000 },
				],
			},
		},
	});
	await writeDraft("Keep this unsent draft");
	const button = costTrigger();
	assert.equal(button.textContent, "≥$12.41");
	const advance = hoverClock(ctx);
	await pointer(button, "pointerover");
	await advance();
	assert.equal(document.activeElement, field(), "hover does not take focus");
	const panel = costPanel();
	assert.ok(panel && !panel.classList.contains("pointer-events-none"));
	assert.ok(panel.classList.contains("overscroll-contain"));
	const segments = [...panel.querySelectorAll("span[style*='flex-grow']")];
	assert.deepEqual(
		segments.map((segment) => Number(segment.style.flexGrow)),
		[11_620_000, 499_999, 200_000, 90_001],
	);
	assert.equal(
		new Set(segments.map((segment) => segment.parentElement)).size,
		1,
	);
	assert.equal(segments[0].parentElement.getAttribute("aria-hidden"), "true");
	assert.equal(
		panel.textContent.split("Includes ≥$0.790 in tools and services").length -
			1,
		1,
	);
	for (const detail of ["Search", "Images"])
		assert.ok(!panel.textContent.includes(detail));
	for (const text of [
		"Covered by subscriptionNo extra charge$11.62",
		"Extra credits used$0.500",
		"Billed via API key$0.200",
		"Usage-based billing$0.090",
		"Some usage couldn’t be priced",
	])
		assert.ok(panel.textContent.includes(text), text);
	assert.ok(!panel.textContent.includes("Subagents"));
	await pointer(button, "pointerout", panel);
	assert.equal(costPanel(), panel, "crossing to a portal keeps it open");
	await click(panel.querySelector("button[aria-expanded]"));
	const groups = [...panel.querySelectorAll("section")];
	assert.deepEqual(
		groups.map((section) => section.querySelector("h3").textContent),
		["By agent", "By activity", "By model and service"],
	);
	assert.ok(groups[0].textContent.includes("Parent$0.790Subagents$11.62"));
	assert.ok(
		groups[1].textContent.includes("Images$0.590Search$0.200Inference$11.62"),
	);
	assert.ok(groups[2].textContent.includes("$0.790"));
	assert.ok(!panel.textContent.includes("API-equivalent"));
	const action = panel.querySelector("button:not([aria-expanded])");
	assert.equal(action.textContent, "View usage");
	await pointer(panel, "pointerout", action);
	await click(action);
	assert.ok(!panel.isConnected);
	assert.ok(dialog().textContent.includes("Provider usage"));
	assert.equal(field().value, "Keep this unsent draft");
	assert.deepEqual(sent, []);
	assert.deepEqual(requests, [], "no sessions.command POST");
});

test("a single funding source keeps the estimate and coverage without repeating the total or inventing tools", async () => {
	await mount({
		frontend: {
			spend_channels: {
				...subscriptionSpend,
				by_funding: { subscription: subscriptionSpend.total_micro },
				tools: { amount_micro: 0, knowledge: "exact" },
				rows: [],
			},
		},
		costChannels: true,
	});
	await click(costTrigger());
	const panel = costPanel();
	assert.ok(
		panel.textContent.includes(
			"Estimated usage value$12.41Covered by subscriptionNo extra charge",
		),
	);
	assert.equal(panel.textContent.split("$12.41").length - 1, 1);
	assert.ok(!panel.textContent.toLowerCase().includes("tools and services"));
	assert.equal(panel.querySelector("span[style*='flex-grow']"), null);
});

test("a recovered tool subtotal is not model-only, even before the tracking marker", async () => {
	await mount({
		frontend: {
			spend_channels: {
				...subscriptionSpend,
				tracked: false,
				knowledge: "partial",
				tools: { amount_micro: 790_000, knowledge: "exact" },
			},
		},
		costChannels: true,
	});
	await click(costTrigger());
	const text = costPanel().textContent;
	assert.ok(text.includes("Includes $0.790 in tools and services"));
	assert.ok(!text.includes("Model usage only"));
	assert.ok(text.includes("Some usage couldn’t be priced"));
});

test("unpriced tool use alone is not an empty session or free usage", async () => {
	await mount({
		frontend: {
			spend_channels: {
				...subscriptionSpend,
				total_micro: 0,
				knowledge: "unknown",
				by_basis: {},
				children: { total_micro: 0, knowledge: "exact" },
				rows: [],
				tools: { amount_micro: null, knowledge: "unknown" },
			},
		},
		costChannels: true,
	});
	assert.equal(costTrigger().textContent, "$—");
	await click(costTrigger());
	const text = costPanel().textContent;
	assert.ok(text.includes("Tools and services: price unavailable"));
	assert.equal(text.toLowerCase().split("price unavailable").length - 1, 1);
	assert.ok(!text.includes("$0") && !text.includes("No extra charge"));
});

test("legacy cost works without commands; keyboard activation, Escape and pointer exit dismiss locally", async (ctx) => {
	await mount({
		frontend: { cumulative_parent_cost: 3, cost_knowledge: "exact" },
	});
	const button = costTrigger();
	await act(async () => button.focus());
	// Native buttons dispatch a zero-detail click for a keyboard activation.
	await click(button);
	assert.ok(costPanel().textContent.includes("Payment source unknown"));
	for (const label of ["View usage", "subscription", "API key"]) {
		assert.ok(!costPanel().textContent.includes(label), label);
	}
	await act(async () => {
		document.activeElement.dispatchEvent(
			new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
		);
	});
	await settle();
	assert.equal(costPanel(), null);
	assert.equal(document.activeElement, button);
	const advance = hoverClock(ctx);
	await pointer(button, "pointerover");
	await advance();
	assert.ok(costPanel());
	await pointer(button, "pointerout", field());
	assert.equal(costPanel(), null);
});

test("a channel producer with no funding split keeps unqualified billing and child details", async () => {
	await mount({
		frontend: { spend_channels: subscriptionSpend },
		costChannels: true,
	});
	await click(costTrigger());
	const panel = costPanel();
	assert.ok(!panel.textContent.toLowerCase().includes("tools and services"));
	assert.ok(panel.textContent.includes("Billed$0.790"));
	assert.ok(!panel.textContent.includes("API key"));
	await click(panel.querySelector("button[aria-expanded]"));
	assert.ok(panel.textContent.includes("Subagents$11.62"));
	assert.ok(!panel.textContent.includes("API-equivalent"));
});

test("a diagonal off a short cost can enter the panel without leaking wheel input", async (ctx) => {
	const commands = [];
	await mount({
		frontend: { cumulative_parent_cost: 1.2, cost_knowledge: "exact" },
		onCommand: (command) => commands.push(command),
	});
	const button = costTrigger();
	const advance = hoverClock(ctx);
	await pointer(button, "pointerover");
	await advance();
	const panel = costPanel();
	// jsdom has no layout. These are the Electron short-value repro rects:
	// aimed straight at View usage, the pointer exited the right edge one
	// pixel before reaching the panel, over a different DOM target.
	button.getBoundingClientRect = () => new window.DOMRect(774, 547, 48, 24);
	panel.getBoundingClientRect = () => new window.DOMRect(622, 429, 320, 118);
	await act(async () => {
		button.dispatchEvent(
			new window.MouseEvent("pointerout", {
				bubbles: true,
				relatedTarget: document.body,
				clientX: 822,
				clientY: 548,
			}),
		);
	});
	assert.equal(costPanel(), panel);
	await pointer(panel, "pointerover");
	let wheels = 0;
	const record = () => wheels++;
	document.addEventListener("wheel", record);
	try {
		panel.dispatchEvent(
			new window.WheelEvent("wheel", { bubbles: true, deltaY: 20 }),
		);
		assert.equal(wheels, 0, "the panel owns its wheel");
		field().dispatchEvent(
			new window.WheelEvent("wheel", { bubbles: true, deltaY: 20 }),
		);
		assert.equal(wheels, 1, "the rest of the page still receives wheel events");
	} finally {
		document.removeEventListener("wheel", record);
	}
	await pointer(panel, "pointerout", field());
	assert.equal(costPanel(), null);
	await act(async () => button.focus());
	await click(button);
	assert.equal(document.activeElement.textContent, "View usage");
	await click(document.activeElement);
	assert.deepEqual(commands, [{ name: "usage", args: "" }]);
	assert.equal(costPanel(), null);
});

const refreshButtons = () => [
	...document.querySelectorAll("[data-header-rename-automatic]"),
];
const refreshRequest = ["rename", "--refresh", RENAME_SESSION];
const nativeRequest = ["rename", "", RENAME_SESSION];

for (const [label, accept] of [
	["Enter", () => press("Enter")],
	["click", () => click(slashOption("cmd-rename"))],
]) {
	test(`bare rename ${label} consumes one token and opens the manual form in one gesture`, async () => {
		const { requests, sent } = await mountRename();
		await writeDraft("/rename Keep these notes", "/rename".length);
		assert.ok(slashOption("cmd-rename"));
		await accept();
		assert.deepEqual(renameRequests(requests), [nativeRequest]);
		assert.equal(dialog()?.querySelector("label input")?.value, TITLE);
		assert.equal(field().value, "Keep these notes");
		assert.equal(popupOpen(), false);
		assert.deepEqual(sent, []);
	});
}

test("rename preserves the /title alias and literal titles", async () => {
	const alias = await mountRename();
	await writeDraft("/title");
	await press("Enter");
	assert.deepEqual(renameRequests(alias.requests), [nativeRequest]);
	assert.ok(dialog());
	const explicit = await mountRename();
	await writeDraft("/rename My title");
	await press("Enter");
	assert.deepEqual(renameRequests(explicit.requests), [
		["rename", "My title", RENAME_SESSION],
	]);
	assert.equal(dialog(), null);
	assert.equal(field().value, "");
	assert.deepEqual(explicit.sent, []);
});

test("rename row does not run on ambiguous Enter, IME Enter, or Tab", async () => {
	const { requests, sent } = await mountRename();
	await writeDraft("/re");
	assert.ok(slashOption("cmd-rename") && slashOption("cmd-resume"));
	await press("Enter");
	assert.equal(field().value, "/re");
	await writeDraft("/rename");
	await press("Enter", { isComposing: true });
	assert.equal(field().value, "/rename");
	await press("Tab");
	assert.equal(field().value, "/rename ");
	assert.deepEqual(requests, []);
	assert.deepEqual(sent, []);
	assert.equal(dialog(), null);
});

test("refresh by pointer clears only the flag token before an owner reply", async () => {
	const pending = Promise.withResolvers();
	const { requests, notes, sent } = await mountRename(() => pending.promise);
	const chip = {
		id: "draft-chip",
		path: "file:///fixture.png",
		name: "fixture.png",
		mimeType: "image/png",
	};
	await act(async () =>
		useConversationInputStore.getState().addAttachment(RENAME_SESSION, chip),
	);
	await writeDraft("/title --\nPrepare the notes", "/title --".length);
	const flag = slashOption("arg---refresh");
	assert.ok(flag);
	try {
		await click(flag);
		assert.deepEqual(renameRequests(requests), [refreshRequest]);
		assert.equal(field().value, "Prepare the notes");
		assert.equal(popupOpen(), false);
		assert.deepEqual(notes, [], "refresh shows no interim transcript note");
		const [current, other] = refreshButtons();
		assert.equal(refreshButtons().length, 2, "the draft has no rename control");
		assert.equal(current.getAttribute("aria-busy"), "true");
		assert.equal(other.hasAttribute("aria-busy"), false);
		await click(current);
		assert.equal(
			requests.length,
			1,
			"the header cannot duplicate the composer request",
		);
		await writeDraft("New draft text");
	} finally {
		await act(async () =>
			pending.resolve(receipt("Title refreshed: Generated title")),
		);
	}
	assert.equal(field().value, "New draft text");
	assert.equal(refreshButtons()[0].hasAttribute("aria-busy"), false);
	await settle();
	assert.deepEqual(
		notes,
		[],
		"rename refresh success leaves no transcript note",
	);
	assert.equal(
		[...document.querySelectorAll("[data-sonner-toast]")].filter((el) =>
			el.textContent.includes("Title refreshed: Generated title"),
		).length,
		0,
		"rename refresh success raises no toast",
	);
	assert.deepEqual(
		useConversationInputStore.getState().inputByConversation[RENAME_SESSION]
			.attachments,
		[chip],
	);
	assert.equal(dialog(), null);
	assert.deepEqual(sent, []);
});

for (const editDuringRequest of [false, true]) {
	test(`Enter on the flag reports refusal and ${editDuringRequest ? "keeps new text" : "restores the untouched command"}`, async () => {
		const pending = Promise.withResolvers();
		const { requests, notes } = await mountRename(() => pending.promise);
		await writeDraft("/rename --refresh");
		try {
			await press("Enter");
			assert.deepEqual(renameRequests(requests), [refreshRequest]);
			assert.equal(field().value, "");
			assert.equal(popupOpen(), false);
			if (editDuringRequest) await writeDraft("Keep my new draft");
		} finally {
			await act(async () =>
				pending.resolve(receipt("The session is still starting…", "warning")),
			);
		}
		await settle();
		assert.deepEqual(
			notes,
			[],
			"refresh refusal goes to a warning toast, not a transcript note",
		);
		assert.ok(
			[...document.querySelectorAll("[data-sonner-toast]")].some(
				(el) =>
					el.getAttribute("data-type") === "warning" &&
					el.textContent.includes("The session is still starting…"),
			),
			"refresh refusal shows a warning toast carrying the reason",
		);
		assert.equal(
			field().value,
			editDuringRequest ? "Keep my new draft" : "/rename --refresh",
		);
		assert.equal(refreshButtons()[0].hasAttribute("aria-busy"), false);
	});
}

test("header refresh keeps focus, de-duplicates same-tick presses and shows an owner error", async () => {
	const pending = Promise.withResolvers();
	const { requests } = await mountRename(() => pending.promise);
	const [button] = refreshButtons();
	try {
		await act(async () => {
			button.focus();
			button.click();
			button.click();
		});
		assert.deepEqual(renameRequests(requests), [refreshRequest]);
		assert.equal(document.activeElement, button);
		assert.equal(button.getAttribute("aria-busy"), "true");
		assert.equal(
			button.getAttribute("aria-label"),
			t("ui.chat.slash.dispatch.refreshing_title"),
		);
	} finally {
		await act(async () =>
			pending.resolve(receipt("Owner refused title refresh.", "error")),
		);
	}
	await settle();
	assert.equal(button.hasAttribute("aria-busy"), false);
	assert.equal(document.activeElement, button);
	assert.equal(
		button.getAttribute("aria-label"),
		t("ui.chat.header.rename_automatically"),
	);
	assert.ok(document.body.textContent.includes("Owner refused title refresh."));
	assert.ok(
		document.querySelector("[data-header-title]").textContent.includes(TITLE),
	);
});

test("a confirmed rename refusal restores only the untouched originating draft after switching", async () => {
	const command = "/rename Quarterly research notebook";
	const chip = {
		id: "new-chip",
		path: "file:///notes.png",
		mimeType: "image/png",
	};
	const row = (id) =>
		useConversationInputStore.getState().inputByConversation[id];
	for (const edit of [
		"away",
		"returned",
		"prose",
		"attachment",
		"unconfirmed",
	]) {
		const pending = Promise.withResolvers();
		const { requests, notes, sent, switchSession } = await mountRename(
			() => pending.promise,
			{ switchable: true },
		);
		// A retained nonempty suffix tests the store's authoritative write, not
		// just seeding an empty field on mount.
		const remaining = edit === "away" ? "" : "Keep the surrounding prose";
		const original = remaining ? `${command}\n${remaining}` : command;
		await writeDraft(original, command.length);
		const oldField = field();
		try {
			await press("Enter");
			assert.equal(field().value, remaining);
			await switchSession(OTHER_SESSION);
			assert.equal(oldField.isConnected, false);
			await writeDraft("Second conversation's draft");
			if (edit !== "away") await switchSession(RENAME_SESSION);
			if (edit === "prose") await writeDraft("New prose on return");
			if (edit === "attachment") {
				await act(async () =>
					useConversationInputStore
						.getState()
						.addAttachment(RENAME_SESSION, chip),
				);
			}
		} finally {
			const activeElement = document.activeElement;
			await act(async () =>
				pending.resolve({
					fixtureRefusal: {
						status: edit === "unconfirmed" ? 503 : 422,
						body: { detail: "Fixture: owner refused the rename." },
					},
				}),
			);
			assert.equal(document.activeElement, activeElement);
		}
		assert.equal(
			row(OTHER_SESSION).currentInput,
			"Second conversation's draft",
		);
		if (edit === "away") {
			assert.equal(field().value, "Second conversation's draft");
			await switchSession(RENAME_SESSION);
		}
		const expected =
			edit === "away" || edit === "returned"
				? original
				: edit === "prose"
					? "New prose on return"
					: remaining;
		assert.equal(row(RENAME_SESSION).currentInput, expected, edit);
		assert.equal(field().value, expected, edit);
		assert.deepEqual(
			row(RENAME_SESSION).attachments,
			edit === "attachment" ? [chip] : [],
		);
		await settle();
		assert.deepEqual(notes, [], "rename failure uses a toast, not a note");
		const toastTexts = [
			...document.querySelectorAll("[data-sonner-toast]"),
		].map((el) => el.textContent);
		assert.ok(
			toastTexts.some((text) =>
				edit === "unconfirmed"
					? text.includes(
							t(
								"ui.projects.use_request_update.the_request_could_not_be_confirmed",
							),
						)
					: text.includes("Fixture: owner refused the rename."),
			),
			`failure toast states why the rename failed (${edit}): ${JSON.stringify(toastTexts)}`,
		);
		assert.deepEqual(renameRequests(requests), [
			["rename", "Quarterly research notebook", RENAME_SESSION],
		]);
		assert.deepEqual(sent, []);
	}
});

test("header refresh failure toasts once with its reason even after switching away", async () => {
	for (const returnBeforeReply of [true, false]) {
		const pending = Promise.withResolvers();
		const { requests, switchSession } = await mountRename(
			() => pending.promise,
			{ switchable: true },
		);
		const [trigger] = refreshButtons();
		const warning = returnBeforeReply
			? "Fixture: current session declined generation."
			: "Fixture: offscreen session declined generation.";
		const notices = () =>
			[...document.querySelectorAll("[data-sonner-toast]")].filter((toast) =>
				toast.textContent.includes(warning),
			);
		try {
			await click(trigger);
			assert.equal(trigger.getAttribute("aria-busy"), "true");
			await switchSession(OTHER_SESSION);
			assert.equal(trigger.isConnected, false);
			assert.equal(refreshButtons()[0].hasAttribute("aria-busy"), false);
			if (returnBeforeReply) {
				await switchSession(RENAME_SESSION);
				assert.equal(refreshButtons()[0].getAttribute("aria-busy"), "true");
			}
		} finally {
			await act(async () => pending.resolve(receipt(warning, "warning")));
		}
		await settle();
		assert.equal(refreshButtons()[0].hasAttribute("aria-busy"), false);
		assert.deepEqual(renameRequests(requests), [refreshRequest]);
		assert.equal(
			notices().length,
			1,
			"failure toast fires even when the originating header unmounted",
		);
		if (!returnBeforeReply) await switchSession(RENAME_SESSION);
		assert.equal(notices().length, 1, "do not replay a settled receipt");
	}
});

test("typed /rename <words> is silent on success and toasts failures with reason", async () => {
	const success = await mountRename(async ({ args }) =>
		receipt(`Renamed to ${args}`),
	);
	await writeDraft("/rename Winter seeds");
	await press("Enter");
	await settle();
	assert.deepEqual(
		success.notes,
		[],
		"manual rename success has no transcript note",
	);
	assert.equal(
		[...document.querySelectorAll("[data-sonner-toast]")].filter((el) =>
			el.textContent.includes("Renamed to Winter seeds"),
		).length,
		0,
		"manual rename success has no toast",
	);
	assert.equal(field().value, "", "successful rename consumes the draft");

	const warning = await mountRename(async () =>
		receipt("Title unchanged: nothing to condense", "warning"),
	);
	await writeDraft("/rename Winter seeds");
	await press("Enter");
	await settle();
	assert.deepEqual(warning.notes, [], "warning rename uses toast only");
	assert.ok(
		[...document.querySelectorAll("[data-sonner-toast]")].some((el) =>
			el.textContent.includes("Title unchanged: nothing to condense"),
		),
		"warning reason reaches the toast",
	);
});

const visibleToasts = () =>
	[...document.querySelectorAll("[data-sonner-toast]")].filter(
		(el) => el.getAttribute("data-removed") !== "true" && el.isConnected,
	);
const toastsWith = (text, type) =>
	visibleToasts().filter(
		(el) =>
			el.textContent.includes(text) &&
			(type === undefined || el.getAttribute("data-type") === type),
	);

async function closeToast(el) {
	const close = el?.querySelector("[data-close-button]");
	assert.ok(close, "toast renders a close button");
	await act(async () => {
		close.dispatchEvent(
			new window.MouseEvent("click", { bubbles: true, cancelable: true }),
		);
	});
	// Deliberately NO 200 ms exit-animation wait: the next press happens right
	// inside sonner's removal window, where same-id merges used to stay hidden.
}

test("toast manager: rename error replacement and warning bypass real 5s dedupe and exit window", async () => {
	await act(async () => root?.unmount());
	root = createRoot(window.document.getElementById("root"));
	await act(async () => {
		root.render(h(Toaster, { toastOptions: { closeButton: true } }));
	});
	resetToastDedup();
	await settle();

	// Negative control on the REAL toast-manager module: ordinary error dedupe
	// still suppresses the second identical refusal inside 5 seconds.
	const controlFirst = showErrorToast("Control dedupe probe");
	const controlSecond = showErrorToast("Control dedupe probe");
	assert.notEqual(controlFirst, null);
	assert.equal(
		controlSecond,
		null,
		"real showErrorToast 5s cooldown is active in this module instance",
	);
	await settle();
	await closeToast(toastsWith("Control dedupe probe", "error")[0]);

	// Error: every call publishes, never returns null, survives immediate
	// close-then-retry inside the exit window, and never stacks.
	const errorText = "Rename refused by owner (unit)";
	const firstId = replaceActionErrorToast(errorText, "rename:unit-session");
	assert.notEqual(firstId, null);
	await settle();
	assert.equal(toastsWith(errorText, "error").length, 1);

	const secondId = replaceActionErrorToast(errorText, "rename:unit-session");
	assert.notEqual(secondId, null, "second call within 5s is not suppressed");
	await new Promise((resolve) => realSetTimeout(resolve, 250));
	await settle();
	assert.equal(
		toastsWith(errorText, "error").length,
		1,
		"repeating without dismiss replaces rather than stacking",
	);

	await closeToast(toastsWith(errorText, "error")[0]);
	const thirdId = replaceActionErrorToast(errorText, "rename:unit-session");
	assert.notEqual(thirdId, null, "call right after dismiss is not suppressed");
	await settle();
	const afterDismiss = toastsWith(errorText, "error");
	assert.equal(
		afterDismiss.length,
		1,
		"error is visible immediately after close-then-retry inside 200ms exit window",
	);

	// Warning: plain warning channel has no cooldown and keeps warning tone.
	const warningText = "Title unchanged: still condensing (unit)";
	showWarningToast(warningText);
	await settle();
	const warning1 = toastsWith(warningText, "warning");
	assert.equal(warning1.length, 1);
	assert.equal(toastsWith(warningText, "error").length, 0);
	await closeToast(warning1[0]);
	showWarningToast(warningText);
	await settle();
	const warning2 = toastsWith(warningText, "warning");
	assert.equal(warning2.length, 1, "second warning within 5s is visible");
	assert.notEqual(warning2[0], warning1[0], "second warning is a fresh card");
	assert.equal(toastsWith(warningText, "error").length, 0);
});

test("typed /rename warning refusal toasts warning on every repeat after dismissal with no notes", async () => {
	const reason = "Title unchanged: nothing to condense";
	const { notes, requests, sent } = await mountRename(async () =>
		receipt(reason, "warning"),
	);
	try {
		await writeDraft("/rename Winter seeds");
		await press("Enter");
		await settle();
		const firstWarning = toastsWith(reason, "warning");
		assert.equal(firstWarning.length, 1, "attempt 1 shows a warning toast");
		assert.equal(toastsWith(reason, "error").length, 0, "warning is not error");

		// Close the toast via its real X button and retry the exact same command
		// immediately, WITHOUT resetToastDedup or waiting out the 5s cooldown.
		await closeToast(firstWarning[0]);
		await writeDraft("/rename Winter seeds");
		await press("Enter");
		await settle();
		const secondWarning = toastsWith(reason, "warning");
		assert.equal(
			secondWarning.length,
			1,
			"attempt 2 also shows a warning toast",
		);
		assert.equal(toastsWith(reason, "error").length, 0, "repeat stays warning");
		assert.deepEqual(notes, [], "0 transcript notes across both refusals");
		assert.deepEqual(sent, [], "0 chat messages sent");
		assert.deepEqual(
			renameRequests(requests),
			[
				["rename", "Winter seeds", RENAME_SESSION],
				["rename", "Winter seeds", RENAME_SESSION],
			],
			"both attempts reached the owner",
		);
		assert.equal(
			visibleToasts().filter((el) => el.getAttribute("data-type") === "success")
				.length,
			0,
			"0 success toasts on failed rename",
		);
	} finally {
		await settle();
	}
});

test("typed /rename and /rename --refresh error refusals repeat inside 5s without stacking", async () => {
	const reason = "Owner refused the rename outright";
	for (const command of ["/rename Winter seeds", "/rename --refresh"]) {
		const { notes, requests } = await mountRename(async () => ({
			kind: "error",
			style: "error",
			text: reason,
			data: {},
		}));
		try {
			for (let attempt = 1; attempt <= 2; attempt += 1) {
				await writeDraft(command);
				await press("Enter");
				await settle();
				const visible = toastsWith(reason, "error");
				assert.equal(
					visible.length,
					1,
					`${command} attempt ${attempt} shows one error toast`,
				);
			}
			// Let exit timers from replaced cards finish; still only one card.
			await new Promise((resolve) => realSetTimeout(resolve, 250));
			await settle();
			assert.equal(toastsWith(reason, "error").length, 1);
			assert.deepEqual(notes, [], "error refusal uses toast, not note");
			assert.equal(renameRequests(requests).length, 2, "both attempts ran");
		} finally {
			await settle();
		}
	}
});

test("header sparkles rename error and warning refusals repeat with matching tone and no notes", async () => {
	let nextText = "Header refused title refresh";
	let nextStyle = "error";
	const { notes, requests } = await mountRename(
		async () => receipt(nextText, nextStyle),
		{ switchable: true },
	);
	try {
		const trigger = refreshButtons()[0];
		await click(trigger);
		await settle();
		assert.equal(toastsWith(nextText, "error").length, 1);

		// Second press within 5s without dismissing the first card.
		await click(trigger);
		await settle();
		await new Promise((resolve) => realSetTimeout(resolve, 250));
		await settle();
		assert.equal(toastsWith(nextText, "error").length, 1);

		// Third press immediately after dismissing the card via its close button.
		await closeToast(toastsWith(nextText, "error")[0]);
		await click(trigger);
		await settle();
		assert.equal(
			toastsWith(nextText, "error").length,
			1,
			"header error repeat after dismiss is visible inside cooldown",
		);

		// Warning tone stays warning, never error.
		nextStyle = "warning";
		nextText = "Header warning about title refresh";
		await click(trigger);
		await settle();
		assert.equal(toastsWith(nextText, "warning").length, 1);
		assert.equal(toastsWith(nextText, "error").length, 0);
		assert.deepEqual(notes, [], "header refresh failures never post notes");
		assert.equal(renameRequests(requests).length, 4);
	} finally {
		await settle();
	}
});

/*
 * The `/approvals` DIALOG (ApprovalsPicker) must refresh the mode after a
 * session-scope pick, exactly as the typed path does via slash-dispatch.
 * Measured 2026-11-24 on a live isolated backend: the POST succeeded but the
 * dialog's row marker and the composer chip kept the old mode, so a click read
 * as a no-op. Source-pinned because the dialog needs the full picker host.
 */
test("ApprovalsPicker invalidates the approvals mode after a session pick", async () => {
	const src = await readFile(
		new URL(
			"../src/renderer/src/features/chat/pickers/destination-pickers.tsx",
			import.meta.url,
		),
		"utf8",
	);
	// Let esbuild normalize TSX, quotes, and whitespace. Its indentation scopes
	// the check to direct statements of onPick's session branch: comments,
	// nested callbacks, and the default branch cannot satisfy it.
	const { code } = await transform(src, {
		loader: "tsx",
		legalComments: "none",
	});
	const picker = code.match(
		/^export const ApprovalsPicker = [\s\S]*?^};/m,
	)?.[0];
	const onPick = picker?.match(
		/^ {2}const onPick = useCallback\([\s\S]*?^ {2}\);/m,
	)?.[0];
	const session = onPick?.match(
		/^ {6}if \(scope === "session"\) \{\n([\s\S]*?)^ {6}}/m,
	)?.[1];
	assert.ok(session, "session pick branch");
	// Only the first two arguments are the dispatch contract; options may follow.
	const run = session.search(
		/^ {8}await command\.run\(\s*"approvals"\s*,\s*value\s*[,)]/m,
	);
	const invalidate = session.search(
		/^ {8}invalidateApprovalMode\(queryClient, sessionId\);$/m,
	);
	const returned = session.search(/^ {8}return\b/m);
	assert.ok(
		run >= 0,
		"session branch awaits approvals dispatch with the picked value",
	);
	assert.ok(invalidate > run, "invalidate follows the awaited session run");
	assert.ok(
		returned > invalidate,
		"invalidate precedes the session branch return",
	);
});
