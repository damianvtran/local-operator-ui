/**
 * Local web links open in the APP'S OWN browser, never at the OS door.
 *
 *     node --test scripts/local-web-link.test.mjs
 *
 * WHY THIS FILE EXISTS. The operator clicked `http://localhost:3000` in a
 * transcript and got the OS-door refusal ("The app does not open links to your
 * own machine or local network"). The fix routes local web links into the
 * in-app browser instead: `localWebUrl` recognises them, `openUrlTarget` and
 * the document-level click router call `window.api.browser.openUrl`, and the
 * renderer reveals the browser surface beside the chat. This file drives the
 * SHIPPED renderer modules in jsdom and pins each link of that chain:
 *
 *   - the `localWebUrl` table (loopback/private http(s) only, no credentials);
 *   - `openUrlTarget` calling `browser.openUrl(url, sessionId)` and NEVER
 *     `openExternal` for a local link, while a public URL still goes to the OS
 *     door and a refusal still toasts;
 *   - the click router's interception and its exclusions (public links,
 *     contenteditable editors, events an earlier listener already handled,
 *     the right button on auxclick, uninstall);
 *   - a rejected `openUrl` answering false with the unwrapped error toast and
 *     no pane reveal.
 *
 * ISOLATION. No Electron, no app: jsdom supplies the document and `window`,
 * `window.api` is a stub this file owns, and the toast manager is stubbed by
 * path (the `external-open-refusal.test.mjs` pattern) so what would have been
 * said is recorded rather than rendered. `localStorage` is jsdom's, which is
 * what the persisted stores in the bundle write through.
 */
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { build } from "esbuild";
import { JSDOM, VirtualConsole } from "jsdom";

const ROOT = resolve(import.meta.dirname, "..");

const TOAST_MANAGER = /@shared\/utils\/toast-manager/;
const ANY_MODULE = /.*/;

const toasts = [];
globalThis.__localWebLinkToasts = toasts;

const virtualConsole = new VirtualConsole();
// Clicking a link the router intentionally leaves alone (a public anchor) makes
// jsdom start a real navigation it cannot perform; that expected refusal is not
// a failure of this suite, so only that message is dropped.
virtualConsole.on("jsdomError", (error) => {
	if (String(error?.message ?? "").includes("Not implemented: navigation"))
		return;
	console.error(error);
});

const bootstrap = new JSDOM("<!doctype html><body></body>", {
	url: "http://localhost/",
	virtualConsole,
});
for (const key of [
	"window",
	"document",
	"Element",
	"HTMLElement",
	"HTMLAnchorElement",
	"MouseEvent",
	"Event",
	"localStorage",
	"sessionStorage",
	"location",
]) {
	Object.defineProperty(globalThis, key, {
		configurable: true,
		writable: true,
		value: bootstrap.window[key],
	});
}

const bundle = await build({
	stdin: {
		contents: `
			export * as localHost from "./src/shared/local-host";
			export * as localWebLink from "./src/renderer/src/shared/lib/local-web-link";
			export * as linkOpen from "./src/renderer/src/features/chat/utils/link-open";
			export { useCanonicalSessionsStore } from "./src/renderer/src/shared/store/canonical-sessions-store";
			export { useCanvasStore } from "./src/renderer/src/shared/store/canvas-store";
			export { useUiPreferencesStore } from "./src/renderer/src/shared/store/ui-preferences-store";
			export { refreshBrowserProjection, readBrowserProjection } from "./src/renderer/src/features/browser/model/browser-projection-store";
			export { t as translate } from "./src/renderer/src/shared/i18n";
		`,
		resolveDir: ROOT,
	},
	bundle: true,
	format: "esm",
	platform: "node",
	jsx: "automatic",
	mainFields: ["module", "main"],
	conditions: ["import", "module", "default"],
	write: false,
	loader: { ".css": "empty" },
	define: { "import.meta.env": "__viteEnv" },
	banner: {
		js: 'const __viteEnv = { VITE_LOCAL_OPERATOR_API_URL: "http://127.0.0.1:45998" };',
	},
	alias: {
		"@assets": resolve(ROOT, "src/renderer/src/assets"),
		"@renderer": resolve(ROOT, "src/renderer/src"),
		"@shared": resolve(ROOT, "src/renderer/src/shared"),
		"@features": resolve(ROOT, "src/renderer/src/features"),
	},
	plugins: [
		{
			name: "toast-fixture",
			setup(builder) {
				builder.onResolve({ filter: TOAST_MANAGER }, () => ({
					path: "toast",
					namespace: "fixture",
				}));
				builder.onLoad({ filter: ANY_MODULE, namespace: "fixture" }, () => ({
					loader: "js",
					contents: `
						const record = (kind) => (message) => {
							(globalThis.__localWebLinkToasts ??= []).push({ kind, message });
						};
						export const showErrorToast = record("error");
						export const showSuccessToast = record("success");
						export const showInfoToast = record("info");
						export const showWarningToast = record("warning");
						export const showLoadingToast = () => 0;
						export const replaceErrorToast = () => 0;
						export const resetToastDedup = () => {};
						export const dismissToast = () => {};
					`,
				}));
			},
		},
	],
});

const {
	localHost,
	localWebLink,
	linkOpen,
	useCanonicalSessionsStore,
	useCanvasStore,
	useUiPreferencesStore,
	refreshBrowserProjection,
	readBrowserProjection,
	translate,
} = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

const { localWebUrl } = localHost;
const { openLocalWebLink, installLocalWebLinkRouter, activeConversationId } =
	localWebLink;
const { openUrlTarget } = linkOpen;

/** A neutral projection: no hand-off in flight, nothing presented. */
const NEUTRAL_PROJECTION = {
	tabs: [],
	activeTabId: null,
	url: "",
	title: "",
	loading: false,
	canGoBack: false,
	canGoForward: false,
	pendingConsent: [],
	approvals: [],
	navFailure: null,
	handoffPending: false,
	presentation: null,
	pendingUrl: null,
};

/**
 * The stub bridge: records what each door was asked to open. `state` answers the
 * browser projection read (`refreshBrowserProjection` publishes it, the real
 * read path), neutral unless the caller supplies one.
 */
function stubBridge({ openUrl, openExternal, state } = {}) {
	const calls = { openUrl: [], openExternal: [] };
	bootstrap.window.api = {
		browser: {
			state: async () => state ?? { ...NEUTRAL_PROJECTION },
			openUrl: async (url, sessionId, presentation) => {
				calls.openUrl.push([url, sessionId]);
				return openUrl ? openUrl(url, sessionId, presentation) : {};
			},
		},
		openExternal: async (url) => {
			calls.openExternal.push(url);
			return openExternal ? openExternal(url) : { ok: true };
		},
	};
	return calls;
}

/** Publish a projection through the renderer's own read (`browser.state()`). */
async function publishProjection() {
	await refreshBrowserProjection();
	return readBrowserProjection().state;
}

/** Put the displayed conversation (and its right-slot key) on the view. */
function showConversation(sessionId) {
	useCanonicalSessionsStore.setState({
		activeDraftKey: null,
		activeSessionId: sessionId,
	});
	useCanvasStore.setState({ conversations: {} });
	useUiPreferencesStore.setState({ isRightCanvasOpen: false });
}

test("localWebUrl: local http(s) links only, normalized, never credentialed", () => {
	const local = [
		["http://localhost:3000", "http://localhost:3000/"],
		["http://localhost:3000/preview?x=1", "http://localhost:3000/preview?x=1"],
		["http://127.0.0.1:8080", "http://127.0.0.1:8080/"],
		["http://[::1]:3000", "http://[::1]:3000/"],
		["http://10.0.0.5/x", "http://10.0.0.5/x"],
		["http://192.168.1.20:5173", "http://192.168.1.20:5173/"],
		["https://localhost:3443", "https://localhost:3443/"],
		["http://localhost.", "http://localhost./"],
	];
	for (const [raw, expected] of local) {
		assert.equal(localWebUrl(raw), expected, `${raw} is a local web link`);
	}
	const notLocal = [
		"https://example.com",
		"http://example.com/localhost",
		"smb://host/share",
		"file:///tmp/x",
		"mailto:a@b.c",
		"http://user:pw@localhost:3000",
		"javascript:alert(1)",
		"",
		null,
		undefined,
		"not a url",
	];
	for (const raw of notLocal) {
		assert.equal(
			localWebUrl(raw),
			null,
			`${String(raw)} is not a local web link`,
		);
	}
});

test("openUrlTarget: a local web link opens in the app browser, never the OS door", async () => {
	const calls = stubBridge();
	showConversation("conv-1");
	bootstrap.window.location.hash = "#/chat";
	toasts.length = 0;

	assert.equal(await openUrlTarget("http://localhost:3000"), true);
	assert.deepEqual(calls.openUrl, [["http://localhost:3000/", "conv-1"]]);
	assert.deepEqual(
		calls.openExternal,
		[],
		"a local link never reaches openExternal",
	);
	assert.equal(
		useUiPreferencesStore.getState().isRightCanvasOpen,
		true,
		"the chat route reveals the browser pane beside the chat",
	);
	const tabs = useCanvasStore.getState().conversations["conv-1"]?.tabs ?? [];
	assert.ok(
		tabs.some((tab) => tab.kind === "browser"),
		"the conversation's browser canvas tab is opened",
	);
	assert.deepEqual(toasts, []);
});

test("openUrlTarget: a draft without a session attributes the tab to null", async () => {
	const calls = stubBridge();
	useCanonicalSessionsStore.setState({
		activeDraftKey: null,
		activeSessionId: null,
	});
	assert.equal(activeConversationId(), null);
	assert.equal(await openUrlTarget("http://localhost:3000/"), true);
	assert.deepEqual(calls.openUrl, [["http://localhost:3000/", null]]);
});

test("openUrlTarget: public URLs still go to the OS door and a refusal still toasts", async () => {
	const calls = stubBridge({
		openExternal: async (url) =>
			url === "https://refused.example/x"
				? { ok: false, reason: "the OS could not open the URL: no handler" }
				: { ok: true },
	});
	showConversation("conv-1");
	toasts.length = 0;

	assert.equal(await openUrlTarget("https://example.com/x"), true);
	assert.deepEqual(calls.openExternal, ["https://example.com/x"]);
	assert.deepEqual(
		calls.openUrl,
		[],
		"a public URL never opens in the app browser",
	);

	assert.equal(await openUrlTarget("https://refused.example/x"), false);
	assert.equal(toasts.length, 1, "the refusal is shown, not swallowed");

	// A local URL prefix does not smuggle a public host into the app browser.
	assert.equal(await openUrlTarget("https://example.com/localhost"), true);
	assert.deepEqual(calls.openUrl, []);
});

test("openUrlTarget: a rejected openUrl answers false, toasts the unwrapped message, keeps the pending tab", async () => {
	const calls = stubBridge({
		openUrl: async () => {
			throw new Error(
				"Error invoking remote method 'browser-open-url': Error: only http:// and https:// can be opened",
			);
		},
	});
	showConversation("conv-1");
	bootstrap.window.location.hash = "#/chat";
	toasts.length = 0;

	assert.equal(await openUrlTarget("http://localhost:3000/"), false);
	assert.equal(calls.openUrl.length, 1);
	assert.deepEqual(toasts, [
		{
			kind: "error",
			message: "only http:// and https:// can be opened",
		},
	]);
	// The pending browser canvas tab was opened BEFORE the call (the New tab
	// button's flow) and stays as the browser's own unavailable state beside the
	// toast, exactly as pressing New tab with the browser unavailable does.
	const canvas = useCanvasStore.getState().conversations["conv-1"];
	assert.equal(canvas?.activeTabId, "browser:pending");
	assert.equal(useUiPreferencesStore.getState().isRightCanvasOpen, true);
});

test("openUrlTarget: an existing conversation browser tab is never activated back over the new link tab", async () => {
	// The regression scenario: the conversation already shows browser tab 7 (the
	// active canvas tab, matching the host's activeTabId 7). The new link tab
	// arrives ACTIVE from main; the pending canvas tab must be active BEFORE the
	// open so the right canvas's browser body cannot flip main back to tab 7
	// (`right-canvas.tsx`), and the state sync then promotes pending to the new
	// tab (browser:8), which stays selected.
	let release;
	const pending = new Promise((resolve) => {
		release = resolve;
	});
	const calls = stubBridge({ openUrl: () => pending });
	showConversation("conv-1");
	bootstrap.window.location.hash = "#/chat";
	useCanvasStore.setState({
		conversations: {
			"conv-1": {
				isOpen: true,
				tabs: [
					{
						id: "browser:7",
						kind: "browser",
						browserTabId: 7,
						title: "Old preview",
					},
				],
				activeTabId: "browser:7",
			},
		},
	});
	useUiPreferencesStore.setState({ isRightCanvasOpen: true });
	toasts.length = 0;

	const outcome = openUrlTarget("http://localhost:3000/");
	// In flight: the pending tab is already the active canvas tab, not browser:7.
	assert.equal(calls.openUrl.length, 1);
	assert.deepEqual(calls.openUrl, [["http://localhost:3000/", "conv-1"]]);
	const inFlight = useCanvasStore.getState().conversations["conv-1"];
	assert.equal(
		inFlight?.activeTabId,
		"browser:pending",
		"the pending browser tab is selected while the open is in flight",
	);
	assert.equal(useUiPreferencesStore.getState().isRightCanvasOpen, true);

	release({});
	assert.equal(await outcome, true);
	const afterOpen = useCanvasStore.getState().conversations["conv-1"];
	assert.notEqual(
		afterOpen?.activeTabId,
		"browser:7",
		"the old conversation tab is never selected back over the new link tab",
	);
	assert.equal(afterOpen?.activeTabId, "browser:pending");
	assert.equal(useUiPreferencesStore.getState().isRightCanvasOpen, true);

	// The state event main sends after creating the tab: the pending canvas tab
	// is promoted to the new live tab (8, the host's active one) and stays active.
	useCanvasStore.getState().syncBrowserTabs(
		"conv-1",
		[
			{ tabId: 7, url: "http://localhost:3000/old", title: "Old preview" },
			{ tabId: 8, url: "http://localhost:3000/", title: "New preview" },
		],
		8,
	);
	const synced = useCanvasStore.getState().conversations["conv-1"];
	assert.equal(
		synced?.activeTabId,
		"browser:8",
		"the new link tab is the active canvas tab after the state sync",
	);
	assert.ok(
		synced?.tabs.some((tab) => tab.id === "browser:7"),
		"the old tab is kept beside it",
	);
	assert.equal(
		synced?.tabs.some((tab) => tab.id === "browser:pending"),
		false,
		"and the pending placeholder is gone",
	);
});

test("openUrlTarget: outside Electron there is no bridge and the press counts as done", async () => {
	bootstrap.window.api = undefined;
	assert.equal(await openUrlTarget("http://localhost:3000/"), true);
});

test("click router: local anchors are intercepted, public anchors are left to the page", async () => {
	const calls = stubBridge();
	showConversation("conv-1");
	bootstrap.window.location.hash = "#/chat";
	const uninstall = installLocalWebLinkRouter();
	try {
		const click = (html, init = {}) => {
			bootstrap.window.document.body.innerHTML = html;
			const target = bootstrap.window.document.body.firstElementChild;
			const event = new bootstrap.window.MouseEvent("click", {
				bubbles: true,
				cancelable: true,
				button: 0,
				...init,
			});
			target.dispatchEvent(event);
			return event;
		};

		const localEvent = click('<a href="http://localhost:3000">preview</a>');
		assert.equal(localEvent.defaultPrevented, true, "the click is taken over");
		assert.deepEqual(calls.openUrl, [["http://localhost:3000/", "conv-1"]]);

		calls.openUrl.length = 0;
		const externalEvent = click('<a href="https://example.com">docs</a>');
		assert.equal(externalEvent.defaultPrevented, false);
		assert.deepEqual(calls.openUrl, []);

		// The WYSIWYG markdown editor owns its own click semantics.
		const editableEvent = click(
			'<div contenteditable="true"><a href="http://localhost:3000">edit</a></div>',
		);
		assert.equal(editableEvent.defaultPrevented, false);
		assert.deepEqual(calls.openUrl, []);

		// A click with no anchor is not ours (no throw).
		const plainEvent = click("<p>text</p>");
		assert.equal(plainEvent.defaultPrevented, false);
	} finally {
		uninstall();
	}
});

test("click router: an event an earlier listener already handled is left to that listener", async () => {
	const calls = stubBridge();
	showConversation("conv-1");
	bootstrap.window.location.hash = "#/chat";
	bootstrap.window.document.body.innerHTML =
		'<a href="http://localhost:3000">preview</a>';
	const anchor = bootstrap.window.document.querySelector("a");
	// Registered BEFORE the router, as a React handler on the bubble path is.
	const absorb = (event) => event.preventDefault();
	bootstrap.window.document.addEventListener("click", absorb);
	const uninstall = installLocalWebLinkRouter();
	try {
		const handledEvent = new bootstrap.window.MouseEvent("click", {
			bubbles: true,
			cancelable: true,
			button: 0,
		});
		anchor.dispatchEvent(handledEvent);
		assert.equal(handledEvent.defaultPrevented, true);
		assert.deepEqual(
			calls.openUrl,
			[],
			"already handled: the router does not also open it",
		);
	} finally {
		uninstall();
		bootstrap.window.document.removeEventListener("click", absorb);
	}
});

test("click router: auxclick button 1 is intercepted, button 0 is not; uninstall removes both", async () => {
	const calls = stubBridge();
	showConversation("conv-1");
	bootstrap.window.location.hash = "#/chat";
	const uninstall = installLocalWebLinkRouter();
	bootstrap.window.document.body.innerHTML =
		'<a href="http://localhost:3000">preview</a>';
	const anchor = bootstrap.window.document.querySelector("a");
	const aux = (button) => {
		const event = new bootstrap.window.MouseEvent("auxclick", {
			bubbles: true,
			cancelable: true,
			button,
		});
		anchor.dispatchEvent(event);
		return event;
	};

	const middle = aux(1);
	assert.equal(middle.defaultPrevented, true);
	assert.deepEqual(calls.openUrl, [["http://localhost:3000/", "conv-1"]]);

	calls.openUrl.length = 0;
	const left = aux(0);
	assert.equal(left.defaultPrevented, false);
	assert.deepEqual(calls.openUrl, []);

	uninstall();
	const after = aux(1);
	assert.equal(after.defaultPrevented, false);
	assert.deepEqual(calls.openUrl, [], "no listener remains after uninstall");
});

test("openLocalWebLink: with no browser bridge it is a no-op that succeeds", async () => {
	bootstrap.window.api = {};
	assert.equal(await openLocalWebLink("http://localhost:3000/"), true);
});

test("openLocalWebLink: a pending browser hand-off refuses the link before anything is prepared", async () => {
	const calls = stubBridge({
		state: { ...NEUTRAL_PROJECTION, handoffPending: true },
	});
	showConversation("conv-1");
	bootstrap.window.location.hash = "#/chat";
	useCanvasStore.setState({ conversations: {} });
	useUiPreferencesStore.setState({ isRightCanvasOpen: false });
	toasts.length = 0;
	const published = await publishProjection();
	assert.equal(
		published?.handoffPending,
		true,
		"the shared projection reports the hand-off in progress",
	);

	assert.equal(await openUrlTarget("http://localhost:3000/"), false);
	assert.deepEqual(
		calls.openUrl,
		[],
		"no browser intent is sent during a hand-off",
	);
	assert.deepEqual(calls.openExternal, []);
	assert.deepEqual(toasts, [
		{
			kind: "error",
			message: translate("ui.notices.links.open_failed"),
		},
	]);
	assert.notEqual(
		toasts[0].message,
		"ui.notices.links.open_failed",
		"the catalogue answered the key, not the raw key",
	);
	assert.equal(
		useCanvasStore.getState().conversations["conv-1"],
		undefined,
		"no pending canvas tab was prepared",
	);
	assert.equal(
		useUiPreferencesStore.getState().isRightCanvasOpen,
		false,
		"nothing was revealed",
	);

	// Reset for the tests after this one: a neutral bridge and a fresh read.
	stubBridge();
	await publishProjection();
});

test("openLocalWebLink: main answering false (fence flipped) toasts, does not reveal, returns false", async () => {
	const calls = stubBridge({ openUrl: async () => false });
	showConversation("conv-1");
	bootstrap.window.location.hash = "#/settings";
	toasts.length = 0;
	await publishProjection();

	assert.equal(await openUrlTarget("http://localhost:3000/"), false);
	assert.deepEqual(
		calls.openUrl,
		[["http://localhost:3000/", "conv-1"]],
		"the intent reached main",
	);
	assert.deepEqual(calls.openExternal, []);
	assert.deepEqual(toasts, [
		{
			kind: "error",
			message: translate("ui.notices.links.open_failed"),
		},
	]);
	assert.equal(
		bootstrap.window.location.hash,
		"#/settings",
		"a refused open does not navigate to the browser route",
	);
});

test("click router: an anchor inside a shadow root is found through the event's composed path", async () => {
	const calls = stubBridge();
	showConversation("conv-1");
	bootstrap.window.location.hash = "#/chat";
	useCanvasStore.setState({ conversations: {} });
	useUiPreferencesStore.setState({ isRightCanvasOpen: false });
	toasts.length = 0;
	await publishProjection();
	const uninstall = installLocalWebLinkRouter();
	try {
		const host = bootstrap.window.document.createElement("div");
		const root = host.attachShadow({ mode: "open" });
		root.innerHTML = '<a href="http://localhost:3000/shadow">in shadow</a>';
		bootstrap.window.document.body.innerHTML = "";
		bootstrap.window.document.body.appendChild(host);
		const anchor = root.querySelector("a");
		const event = new bootstrap.window.MouseEvent("click", {
			bubbles: true,
			cancelable: true,
			composed: true,
			button: 0,
		});
		// jsdom retargets `event.target` to the shadow HOST here; only the composed
		// path still names the anchor.
		anchor.dispatchEvent(event);
		assert.equal(event.defaultPrevented, true, "the click is taken over");
		assert.deepEqual(calls.openUrl, [
			["http://localhost:3000/shadow", "conv-1"],
		]);
	} finally {
		uninstall();
	}
});
