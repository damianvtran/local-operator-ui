import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { unlink, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

/*
 * THE OPEN POLICY, DRIVEN THROUGH THE SHIPPED HOOK, STORES, `<AskBar>` AND `<AskDrawer>`.
 *
 * `ask-open-policy.test.mjs` pins the pure decision rules. This file pins the
 * React shell (`use-ask-open-policy.ts`) wired to the real Zustand stores, the
 * real above-composer `<AskBar>` (for session asks), and the real `<AskDrawer>`
 * (retained for Fleet Asks and claimless/inline drawer coverage):
 * - Auto-expands `<AskBar>` when answerable asks arrive without stealing focus
 *   from the composer, and speaks the polite `<output>` announcement once.
 * - Remembers minimized ask sets across re-renders, refreshes, and conversation
 *   switches; automatically re-expands when a NEW ask ID arrives.
 * - Escape inside `<AskBar>` minimizes and returns focus to the composer.
 * - Never displaces `isRightCanvasOpen` or `isAskDrawerOpen` (Fleet Asks).
 * - Preserves inline-reveal focus precision and claimless resumed-checkpoint copy.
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
	"HTMLButtonElement",
	"HTMLInputElement",
	"HTMLTextAreaElement",
	"SVGElement",
	"Event",
	"CustomEvent",
	"KeyboardEvent",
	"MouseEvent",
	"PointerEvent",
	"FocusEvent",
	"InputEvent",
	"DOMRect",
]) {
	if (bootstrap.window[name] !== undefined)
		globalThis[name] = bootstrap.window[name];
}
for (const name of [
	"getComputedStyle",
	"requestAnimationFrame",
	"cancelAnimationFrame",
]) {
	if (typeof bootstrap.window[name] === "function") {
		globalThis[name] = bootstrap.window[name].bind(bootstrap.window);
	}
}
globalThis.ResizeObserver = class {
	observe() {}
	unobserve() {}
	disconnect() {}
};
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
bootstrap.window.HTMLCanvasElement.prototype.getContext = () => null;

const React = (await import("react")).default;
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");

const bundle = await build({
	stdin: {
		contents: `
			export { AskBar } from "./src/renderer/src/features/chat/components/asks/ask-bar";
			export { buildAskSteps } from "./src/renderer/src/features/chat/components/asks/ask-bar-model";
			export { AskDrawer } from "./src/renderer/src/features/chat/components/asks/ask-drawer";
			export { useAskOpenPolicy } from "./src/renderer/src/features/chat/use-ask-open-policy";
			export { askBarMinimized } from "./src/renderer/src/features/chat/ask-open-policy";
			export { resolveSessionAskFrame } from "./src/renderer/src/features/chat/session-asks";
			export { askQueueView, askClaimsEscape } from "./src/renderer/src/features/chat/ask-queue";
			export { projectInlineAsks, inlineAsks } from "./src/renderer/src/features/chat/canonical/inline-asks";
			export { registerComposerFocus } from "./src/renderer/src/features/chat/composer-field";
			export { useUiPreferencesStore } from "./src/renderer/src/shared/store/ui-preferences-store";
			export { useConversationInputStore } from "./src/renderer/src/shared/store/conversation-input-store";
			export { registerCatalogue, setLocale } from "./src/renderer/src/shared/i18n";
		`,
		loader: "tsx",
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	jsx: "automatic",
	external: [
		"react",
		"react-dom",
		"react-dom/client",
		"react/jsx-runtime",
		"react/jsx-dev-runtime",
	],
	define: { "import.meta.env": "{}" },
	banner: {
		js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
	},
	loader: { ".css": "empty" },
	alias: {
		"@shared": `${process.cwd()}/src/renderer/src/shared`,
		"@features": `${process.cwd()}/src/renderer/src/features`,
	},
	write: false,
	logLevel: "silent",
});
const bundlePath = new URL(
	`./_ask-open-render-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(bundlePath, bundle.outputFiles[0].text);
let mod;
try {
	mod = await import(bundlePath.href);
} finally {
	await unlink(bundlePath).catch(() => {});
}
const {
	AskBar,
	AskDrawer,
	askBarMinimized,
	askQueueView,
	buildAskSteps,
	inlineAsks,
	projectInlineAsks,
	registerCatalogue,
	registerComposerFocus,
	resolveSessionAskFrame,
	setLocale,
	useAskOpenPolicy,
	useConversationInputStore,
	useUiPreferencesStore,
} = mod;

for (const file of [
	"src/i18n/catalogues/en/ui.chat.ask_bar.json",
	"src/i18n/catalogues/en/ui.chat.ask_panel.json",
	"src/i18n/catalogues/en/ui.chat.ask_command.json",
	"src/i18n/catalogues/en/ui.chat.ask_queue.json",
	"src/i18n/catalogues/en/ui.chat.asks.json",
	"src/i18n/catalogues/en/ui.common.actions.json",
]) {
	registerCatalogue("en", JSON.parse(readFileSync(file, "utf8")));
}
setLocale("en");

const h = React.createElement;

const HOOK_CALL =
	/useAskOpenPolicy\(\{\s*sessionId,\s*composerId: conversationId,\s*view: sessionAsksView,/;
const HOOK_IMPORT =
	/import \{ useAskOpenPolicy \} from "\.\.\/use-ask-open-policy";/;
const HOOK_RETURN =
	/const \{\s*mode: askBarMode,\s*setMode: setAskBarMode,\s*announcement: asksAnnouncement,\s*\} = useAskOpenPolicy\(/;
const RE_READING_ASKS = /Reading the asks…/;
const RE_UNSUPPORTED_COPY =
	/don't support queued asks|doesn't support queued asks/;
const RE_ASKS_UNAVAILABLE = /Asks unavailable/;
const RE_WHICH_ENV = /Which environment\?/;

/* ------------------------------------------------------------- the wire ---- */

let counter = 0;
const NOW = () => Date.now();
const ask = (status = "open", extra = {}) => {
	counter += 1;
	return {
		ask_id: `ask-${counter}`,
		created_at: NOW() - 60_000 + counter,
		expires_at: NOW() + 3_600_000,
		timeout_s: 3600,
		status,
		delivered: status !== "open" && status !== "timed_out",
		questions: [
			{
				id: "target",
				question: "Which environment?",
				options: [{ label: "staging" }],
			},
		],
		...extra,
	};
};
const OUTSTANDING = new Set(["open", "timed_out"]);
const withRows = (rows) => ({
	asks: rows,
	asks_open: rows.filter((row) => OUTSTANDING.has(row.status)).length,
	asks_truncated: null,
});
const liveEmpty = () => ({ asks: null, asks_open: 0 });
const answered = (row) => ({ ...row, status: "answered", delivered: true });

/* ------------------------------------------------------------ the harness ---- */

/** `ChatContent`'s session-ask slice: `useAskOpenPolicy`, live region, composer, and `<AskBar>`. */
const Pane = ({ sessionId, frontend }) => {
	const view = React.useMemo(() => askQueueView(frontend), [frontend]);
	const openRows = React.useMemo(
		() => view.rows.filter((row) => row.canAnswer),
		[view.rows],
	);
	const stepsCount = React.useMemo(
		() => buildAskSteps(openRows).length,
		[openRows],
	);
	const { mode, setMode, announcement } = useAskOpenPolicy({
		sessionId,
		composerId: sessionId,
		view,
	});
	const focusIntent = useUiPreferencesStore((s) => s.askBarFocusIntent);
	const clearFocusIntent = useUiPreferencesStore(
		(s) => s.clearAskBarFocusIntent,
	);
	const [drafts, setDrafts] = React.useState({});
	const composerRef = React.useRef(null);
	React.useEffect(() => {
		const unregisterPrimary = registerComposerFocus(
			() => composerRef.current?.focus(),
			() => composerRef.current,
		);
		const unregisterScoped = sessionId
			? registerComposerFocus(
					() => composerRef.current?.focus(),
					() => composerRef.current,
					sessionId,
				)
			: undefined;
		return () => {
			unregisterPrimary();
			unregisterScoped?.();
		};
	}, [sessionId]);
	return h(
		"div",
		null,
		h("output", { className: "sr-only", "aria-live": "polite" }, announcement),
		sessionId && view.published && stepsCount > 0
			? h(AskBar, {
					sessionId,
					openRows,
					expanded: mode === "expanded",
					onSetExpanded: (next) => setMode(next ? "expanded" : "minimized"),
					drafts,
					onDraftChange: (askId, next) =>
						setDrafts((cur) => ({ ...cur, [askId]: next })),
					focusIntent,
					onConsumeFocusIntent: clearFocusIntent,
				})
			: null,
		h("textarea", {
			"aria-label": "Message",
			id: "composer",
			ref: composerRef,
		}),
	);
};

const rig = async (t, { strict = false } = {}) => {
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	const wrap = (el) => (strict ? h(React.StrictMode, null, el) : el);
	const api = {
		container,
		async show(sessionId, frontend) {
			await act(async () => {
				root.render(
					wrap(h(Pane, { key: sessionId ?? "draft", sessionId, frontend })),
				);
			});
		},
		bar: () => container.querySelector("[data-lo-ask-bar]"),
		mode: () =>
			container
				.querySelector("[data-lo-ask-bar]")
				?.getAttribute("data-lo-ask-bar") ?? null,
		announcement: () => container.querySelector("output")?.textContent ?? "",
		composer: () => container.querySelector("#composer"),
		async minimize() {
			const button = container.querySelector("[data-lo-ask-bar-minimize]");
			assert.ok(button, "minimize control exists");
			await act(async () => {
				button.dispatchEvent(
					new window.MouseEvent("click", { bubbles: true, cancelable: true }),
				);
			});
		},
		async expand() {
			const button = container.querySelector("[data-lo-ask-bar-expand]");
			assert.ok(button, "expand strip exists");
			await act(async () => {
				button.dispatchEvent(
					new window.MouseEvent("click", { bubbles: true, cancelable: true }),
				);
			});
		},
	};
	t.after(async () => {
		await act(async () => root.unmount());
		container.remove();
	});
	return api;
};

const reset = () => {
	askBarMinimized.clear();
	useUiPreferencesStore.setState({
		isAskDrawerOpen: false,
		askDrawerScope: "fleet",
		isRightCanvasOpen: false,
		askBarModeBySession: {},
		askBarFocusIntent: null,
	});
	useConversationInputStore.setState({ inputByConversation: {} });
	document.body.focus();
};
test.beforeEach(reset);

/* ------------------------------------------- Session AskBar open policy ---- */

test("no asks on open mounts nothing; an arriving open ask auto-expands AskBar without stealing composer focus", async (t) => {
	const view = await rig(t);
	await view.show("c-a", liveEmpty());
	assert.equal(view.bar(), null);
	assert.equal(view.announcement(), "");

	view.composer().focus();
	assert.equal(document.activeElement, view.composer());

	await view.show("c-a", withRows([ask("open")]));
	assert.equal(view.mode(), "expanded");
	assert.equal(
		document.activeElement,
		view.composer(),
		"auto-expand never steals focus from the composer",
	);
	assert.equal(
		view.announcement(),
		"Opened your questions: 1 question waiting.",
	);
});

test("settled or lapsed asks never mount AskBar; draft routes never mount AskBar", async (t) => {
	const view = await rig(t);
	await view.show("c-a", withRows([ask("answered"), ask("timed_out")]));
	assert.equal(view.bar(), null);
	assert.equal(view.announcement(), "");

	await view.show(undefined, withRows([ask("open")]));
	assert.equal(view.bar(), null);
	assert.equal(view.announcement(), "");
});

test("minimizing AskBar remembers the exact ask set across refreshes and switches, then auto-expands on a new ask ID", async (t) => {
	const view = await rig(t);
	const a1 = ask("open");
	await view.show("c-a", withRows([a1]));
	assert.equal(view.mode(), "expanded");

	await view.minimize();
	assert.equal(view.mode(), "minimized");
	assert.equal(view.announcement(), "");

	// Refresh with same ask set -> stays minimized.
	await view.show("c-a", withRows([{ ...a1 }]));
	assert.equal(view.mode(), "minimized");

	// Switch away and back with same ask set -> stays minimized.
	await view.show("c-b", liveEmpty());
	await view.show("c-a", withRows([a1]));
	assert.equal(view.mode(), "minimized");

	// A NEW ask ID arrives -> automatically forgets minimized record and re-expands!
	const a2 = ask("open");
	view.composer().focus();
	await view.show("c-a", withRows([a1, a2]));
	assert.equal(view.mode(), "expanded");
	assert.equal(document.activeElement, view.composer());
	assert.equal(
		view.announcement(),
		"Opened your questions: 2 questions waiting.",
	);
});

test("Escape inside AskBar minimizes it, sets defaultPrevented, and hands focus cleanly back to the composer", async (t) => {
	const view = await rig(t);
	await view.show("c-a", withRows([ask("open")]));
	const option = view.container.querySelector("[data-ask-option]");
	assert.ok(option);
	option.focus();
	assert.equal(document.activeElement, option);

	const event = new window.KeyboardEvent("keydown", {
		key: "Escape",
		bubbles: true,
		cancelable: true,
	});
	await act(async () => {
		option.dispatchEvent(event);
	});
	assert.equal(event.defaultPrevented, true);
	assert.equal(view.mode(), "minimized");
	assert.equal(
		document.activeElement,
		view.composer(),
		"Escape returns keyboard focus to the composer",
	);
});

test("settling all asks speaks the settled announcement and clears minimized memory for future asks", async (t) => {
	const view = await rig(t);
	const a1 = ask("open");
	await view.show("c-a", withRows([a1]));
	assert.equal(
		view.announcement(),
		"Opened your questions: 1 question waiting.",
	);

	await view.show("c-a", liveEmpty());
	assert.equal(view.bar(), null);
	assert.equal(view.announcement(), "All asks settled.");
	assert.equal(askBarMinimized.isMinimizedFor("c-a", [a1.ask_id]), false);
});

test("Session AskBar never closes Right Canvas or Fleet Asks drawer", async (t) => {
	const view = await rig(t);
	await act(async () => {
		useUiPreferencesStore.getState().setRightCanvasOpen(true);
	});
	await view.show("c-a", withRows([ask("open")]));
	assert.equal(view.mode(), "expanded");
	assert.equal(
		useUiPreferencesStore.getState().isRightCanvasOpen,
		true,
		"in-flow AskBar leaves Right Canvas open",
	);

	await act(async () => {
		useUiPreferencesStore.getState().setAskDrawerOpen(true, "fleet");
	});
	await view.show("c-a", withRows([ask("open"), ask("open")]));
	assert.equal(view.mode(), "expanded");
	assert.equal(
		useUiPreferencesStore.getState().isAskDrawerOpen,
		true,
		"in-flow AskBar leaves Fleet Asks drawer open",
	);
	assert.equal(useUiPreferencesStore.getState().askDrawerScope, "fleet");
});

test("StrictMode double-effect pass expands cleanly and speaks once", async (t) => {
	const view = await rig(t, { strict: true });
	await view.show("c-strict", withRows([ask("open")]));
	assert.equal(view.mode(), "expanded");
	assert.equal(
		view.announcement(),
		"Opened your questions: 1 question waiting.",
	);
});

test("focusIntent jumps AskBar directly to the requested ask and focuses its control", async (t) => {
	const view = await rig(t);
	const first = ask("open", {
		questions: [{ id: "q1", question: "First?", options: [{ label: "A" }] }],
	});
	const second = ask("open", {
		questions: [{ id: "q2", question: "Secret?", secret: true }],
	});
	await view.show("c-jump", withRows([first, second]));
	await view.minimize();
	assert.equal(view.mode(), "minimized");

	await act(async () => {
		askBarMinimized.forget("c-jump");
		useUiPreferencesStore.getState().setAskBarMode("c-jump", "expanded");
		useUiPreferencesStore.getState().requestAskBarFocus({
			sessionId: "c-jump",
			askId: second.ask_id,
			secret: true,
			focus: true,
		});
	});
	await view.show("c-jump", withRows([first, second]));
	assert.equal(view.mode(), "expanded");
	assert.equal(
		document.activeElement?.getAttribute("data-ask-secret"),
		"q2",
		"focusIntent jumped to ask 2 and focused its masked secret input",
	);
});

/* ------------------------- AskDrawer inline reveal & claimless regression ---- */

test("the inline press reveals and focuses the exact pending form in AskDrawer, not the head or a reused id", async (t) => {
	reset();
	const sessionId = "fixture-session";
	const first = ask();
	const target = ask("open", {
		questions: [
			{
				id: "target",
				question: "See the [release guide](https://example.com/releases).",
				options: [{ label: "staging" }],
			},
		],
	});
	const other = ask("open", { session_id: "other-session" });
	const settled = ask("answered");
	const frontend = withRows([first, target, other, settled]);
	const projected = inlineAsks(sessionId, askQueueView(frontend).rows);
	assert.equal(
		projected.find((item) => item.target.askId === settled.ask_id)?.delivered,
		true,
	);
	const cards = projectInlineAsks(projected, []).fallback.map((card) => {
		assert.ok("ask" in card);
		return card.ask;
	});
	assert.deepEqual(
		new Set(cards.map((card) => card.target.askId)),
		new Set([first.ask_id, target.ask_id]),
	);
	const pending = cards.find((card) => card.target.askId === target.ask_id);
	assert.ok(pending);
	const origin = document.createElement("button");
	const container = document.createElement("div");
	document.body.append(origin, container);
	const root = createRoot(container);
	t.after(async () => {
		await act(async () => root.unmount());
		origin.remove();
		container.remove();
	});
	const listSelector = "[data-lo-ask-list]";
	const actionsSelector = "[data-lo-ask-actions]";
	const element = window.Element.prototype;
	const originalRect = element.getBoundingClientRect;
	const originalHeight = Object.getOwnPropertyDescriptor(
		element,
		"clientHeight",
	).get;
	const optionInTarget = (node) =>
		node.matches("[data-ask-option]") &&
		node.closest("[data-lo-ask-row]")?.dataset.loAskRow === target.ask_id;
	let listHeight = 540;
	t.mock.getter(element, "clientHeight", function () {
		return container.contains(this) && this.matches(listSelector)
			? listHeight
			: originalHeight.call(this);
	});
	t.mock.method(element, "getBoundingClientRect", function () {
		if (container.contains(this)) {
			if (this.matches(listSelector))
				return new window.DOMRect(0, 72, 400, listHeight);
			if (this.matches(actionsSelector))
				return new window.DOMRect(0, 529, 400, 83);
			if (optionInTarget(this)) {
				const list = this.closest(listSelector);
				return new window.DOMRect(16, 520.68 - list.scrollTop, 350, 31.5);
			}
		}
		return originalRect.call(this);
	});
	const nativeFocus = window.HTMLElement.prototype.focus;
	t.mock.method(window.HTMLElement.prototype, "focus", function (options) {
		if (container.contains(this) && optionInTarget(this)) {
			assert.equal(options?.preventScroll, true);
		}
		return nativeFocus.call(this, options);
	});
	let submits = 0;
	let handled = 0;
	const renderDrawer = async (reveal, frame = frontend) => {
		await act(async () =>
			root.render(
				h(AskDrawer, {
					frontend: frame,
					scope: "session",
					onAnswer: () => submits++,
					onClose: () => {},
					inlineAnswer: reveal && {
						sessionId,
						request: { target: reveal, origin },
						handled: () => handled++,
					},
				}),
			),
		);
	};
	await renderDrawer(pending.target);
	const list = container.querySelector(listSelector);
	const guide = list.querySelector('a[href="https://example.com/releases"]');
	assert.equal(guide.tabIndex, 0);
	assert.ok(optionInTarget(document.activeElement));
	assert.equal(list.scrollTop, 28);
	await renderDrawer(null);
	const settledFilter = [
		...container.querySelectorAll("[data-lo-ask-filter] button"),
	].find((el) => el.textContent.includes("Settled"));
	assert.ok(settledFilter);
	await act(async () => settledFilter.click());
	list.scrollTop = 0;
	await renderDrawer(pending.target);
	assert.equal(
		document.activeElement.closest("[data-lo-ask-row]")?.dataset.loAskRow,
		target.ask_id,
	);
	assert.equal(submits, 0);
	listHeight = 590;
	list.scrollTop = 0;
	await renderDrawer(pending.target);
	assert.equal(list.scrollTop, 0);
	await renderDrawer({ ...pending.target, sessionId: "other-session" });
	assert.equal(document.activeElement.closest("[data-lo-ask-row]"), null);
	await renderDrawer(
		pending.target,
		withRows([first, { ...target, created_at: target.created_at + 1_000 }]),
	);
	assert.equal(document.activeElement.closest("[data-lo-ask-row]"), null);
	await renderDrawer(pending.target, withRows([first, answered(target)]));
	assert.equal(document.activeElement.closest("[data-lo-ask-row]"), null);
	assert.equal(handled, 6);
	assert.equal(submits, 0);
});

const mountDrawerFor = async (t, frontend) => {
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	await act(async () => {
		root.render(
			h(AskDrawer, {
				frontend,
				scope: "fleet",
				onClose: () => {},
			}),
		);
	});
	t.after(async () => {
		await act(async () => root.unmount());
		container.remove();
	});
	return container;
};

test("a claimless frame whose aggregate is still in flight reads 'Reading the asks…', never 'doesn't support queued asks'", async (t) => {
	const claimless = { asks: null, asks_open: null, asks_truncated: null };
	const frame = resolveSessionAskFrame("fa1107000001", claimless, {
		rows: null,
		capability: "unknown",
	});
	assert.equal(frame, null);

	const container = await mountDrawerFor(t, frame);
	assert.match(container.textContent, RE_READING_ASKS);
	assert.doesNotMatch(container.textContent, RE_UNSUPPORTED_COPY);
	assert.doesNotMatch(container.textContent, RE_ASKS_UNAVAILABLE);
});

test("the same claimless frame resolves to the aggregate's rows and renders the question", async (t) => {
	const claimless = { asks: null, asks_open: null, asks_truncated: null };
	const entry = {
		ask_id: "a-1",
		session_id: "fa1107000001",
		created_at: Date.now() - 60_000,
		expires_at: Date.now() + 3_600_000,
		timeout_s: 3600,
		urgent: false,
		status: "open",
		delivered: false,
		questions: [
			{
				id: "environment",
				question: "Which environment?",
				options: [{ label: "staging" }],
			},
		],
	};
	const frame = resolveSessionAskFrame("fa1107000001", claimless, {
		rows: [entry],
		capability: "live",
	});
	assert.notEqual(frame, null);

	const container = await mountDrawerFor(t, frame);
	assert.match(container.textContent, RE_WHICH_ENV);
	assert.doesNotMatch(container.textContent, RE_READING_ASKS);
	assert.doesNotMatch(container.textContent, RE_UNSUPPORTED_COPY);
});

/* ============================================ the call site, pinned by source ==== */

test("D1 - the live region lives in chat-content before AskBar, not inside AskBar or AskDrawer", () => {
	const content = readFileSync(
		"src/renderer/src/features/chat/components/chat-content.tsx",
		"utf8",
	);
	const region = content.indexOf('aria-live="polite"');
	const askBarMount = content.indexOf("openAskStepsCount > 0 && (");
	assert.ok(region !== -1, "the live region is mounted in chat-content");
	assert.ok(
		askBarMount !== -1 && region < askBarMount,
		"the live region mounts unconditionally before AskBar",
	);
	assert.match(content, HOOK_RETURN);
	const drawer = readFileSync(
		"src/renderer/src/features/chat/components/asks/ask-drawer.tsx",
		"utf8",
	);
	const bar = readFileSync(
		"src/renderer/src/features/chat/components/asks/ask-bar.tsx",
		"utf8",
	);
	assert.ok(!drawer.includes("aria-live"));
	assert.ok(!bar.includes("aria-live"));
});

test("ChatContent calls useAskOpenPolicy after sessionAsksView and leaves composer routing untouched", () => {
	const source = readFileSync(
		"src/renderer/src/features/chat/components/chat-content.tsx",
		"utf8",
	);
	assert.match(source, HOOK_CALL);
	assert.match(source, HOOK_IMPORT);
	const wired = source.indexOf("useAskOpenPolicy({");
	const viewDecl = source.indexOf("const sessionAsksView = useMemo(");
	assert.ok(viewDecl !== -1 && wired > viewDecl);

	const hook = readFileSync(
		"src/renderer/src/features/chat/use-ask-open-policy.ts",
		"utf8",
	);
	for (const forbidden of [
		"sendToAsk",
		"askAnswering",
		"askComposerPlaceholder",
		"freeForm",
		"setComposerText",
	]) {
		assert.ok(
			!hook.includes(forbidden),
			`the open policy must not touch the composer's routing (${forbidden})`,
		);
	}
});
