import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { after, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

/*
 * The "Mark all N read" control's KEYBOARD behaviour, driven on the shipped
 * sidebar in a real DOM.
 *
 * Why this file exists. Agent review round 1 (R2) found that the control joined
 * the ↑/↓ walk `keyDown` performs over `[data-chat-row]` — a behaviour change no
 * test described — and UX round 1 (U2) walked the same flow with real key events
 * and found two dead ends at the end of it: activating the control dropped focus
 * to `<body>` for the length of the request (a `disabled` button is blurred by
 * the browser), and clearing the last mark unmounted the control under the
 * reader's cursor with focus following it out of the list. Source text cannot
 * answer any of that: the questions are "which element does the ring land on",
 * "where is focus while the request is open", and "where is it afterwards".
 *
 * What is faked, and only that: the four hook modules the sidebar reads for the
 * data of other surfaces (capabilities, the feed, profiles/teams, search), the
 * router hook, the compatibility banner, and the transport below the store. The
 * SIDEBAR, the STORE, the HEADING ROW, the `Button` primitive, `ChatSessionStatus`
 * and `cn` are the shipped ones, so the walk order and the focus behaviour under
 * test are the ones the app ships.
 *
 * What it is NOT: evidence about pixels. jsdom has no layout engine, so nothing
 * here says the label fits, that the row sticks, or that the shed fires — those
 * are the frames' job (`docs/evidence/chat-sidebar-status-feed/`, captured at the
 * app's own 240/280/360 clamps).
 */

// React DOM feature-detects at import time, so the document exists first.
const DOM = new JSDOM("<!doctype html><html><body></body></html>", {
	url: "http://localhost/chats",
});
/*
 * jsdom's own constructors are FORCED onto the global — Node 26 defines `Event`
 * and `CustomEvent` itself, and a React tree whose events are built from Node's
 * classes fails inside the commit phase with an error that reads like a
 * component bug. The recipe is `typed-row-call-sites.test.mjs`'s.
 */
const FORCE_FROM_JSDOM = [
	"Event",
	"CustomEvent",
	"UIEvent",
	"MouseEvent",
	"PointerEvent",
	"KeyboardEvent",
	"FocusEvent",
	"InputEvent",
	"CompositionEvent",
	"HTMLElement",
	"Element",
	"Node",
	"DocumentFragment",
	"Range",
	"Selection",
	"DOMRect",
	"DOMRectReadOnly",
	"getComputedStyle",
	"requestAnimationFrame",
	"cancelAnimationFrame",
];
for (const key of Object.getOwnPropertyNames(DOM.window)) {
	if (key === "window" || key === "self" || key === "globalThis") continue;
	if (key in globalThis && !FORCE_FROM_JSDOM.includes(key)) continue;
	try {
		globalThis[key] = DOM.window[key];
	} catch {
		// jsdom's own accessors refuse to be read out of scope.
	}
}
globalThis.window = DOM.window;
globalThis.document = DOM.window.document;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
// jsdom lacks CSS.escape; fixture conversation IDs are all hex.
globalThis.CSS ??= { escape: String };
/*
 * THE FRAME LOOP THIS HARNESS OWNS, AND WHY IT QUEUES RATHER THAN RUNS.
 *
 * `toast.dismiss` does not remove a toast by itself: sonner's observer notifies its
 * subscribers from a `requestAnimationFrame`, and jsdom without `pretendToBeVisual`
 * has no frame at all - the globals promotion above assigns `undefined`, so the
 * receipt's own retirement threw `ReferenceError: requestAnimationFrame is not
 * defined` from inside a commit phase. jsdom's VISUAL frame is deliberately not
 * used: it is a real loop, and floating-ui's `autoUpdate` keeps one running for as
 * long as a tooltip trigger is mounted, which leaves the process holding a pending
 * frame so `node:test` never exits. The callbacks are QUEUED and a test asks for a
 * frame (`frame()`, inside `settleFrames`), which is `composer-tabs.test.mjs`'s own
 * answer to the same two facts.
 */
const queuedFrames = [];
globalThis.requestAnimationFrame = (callback) => {
	queuedFrames.push(callback);
	return queuedFrames.length;
};
globalThis.cancelAnimationFrame = () => {};
const frame = () => {
	for (const callback of queuedFrames.splice(0)) callback(0);
};
/**
 * One frame, three times over: the two state hops a dismissal takes - the store's
 * notify and the Toaster's render - plus the removal mark itself.
 */
const settleFrames = async () => {
	for (let round = 0; round < 3; round += 1) {
		await act(async () => {});
		await act(async () => frame());
	}
};
// jsdom implements no layout, so no scrolling: the panel's own effects would
// throw on the first render otherwise.
DOM.window.Element.prototype.scrollIntoView = () => {};
/*
 * jsdom ships no `ResizeObserver`, and the sidebar now needs one on every mount:
 * it measures its own column to derive the split's capacity, and the list region
 * is only sometimes mounted, so the observer is rebuilt when the layout changes
 * shape. A no-op is the honest stub here rather than a recording one - jsdom
 * computes no layout, so a case that wanted the capacity would be asserting
 * against zeroes it invented. The classes below are about the bulk-read
 * control, which never reads a height.
 */
globalThis.ResizeObserver = class {
	observe() {}
	unobserve() {}
	disconnect() {}
};
/*
 * `useMediaQuery` is a `useSyncExternalStore` over `window.matchMedia`, and jsdom
 * implements none. The row's title now reads `prefers-reduced-motion` at mount
 * (the pan it gates is javascript rather than a stylesheet, so it has to ask),
 * which puts a media query on every row this fixture renders. Nothing matches -
 * the honest answer for a DOM with no such API, and this machine's own default
 * for that query - and the pan itself is never exercised here, because jsdom
 * dispatches no pointer. The stub is set on the jsdom window rather than on
 * `globalThis` for the reason the hooks read it there.
 */
DOM.window.matchMedia = (query) => ({
	media: query,
	matches: false,
	addEventListener: () => {},
	removeEventListener: () => {},
	dispatchEvent: () => false,
});

/** The store's persistence needs this, and the transport is the only fake. */
const values = new Map();
globalThis.localStorage = {
	getItem: (key) => values.get(key) ?? null,
	setItem: (key, value) => values.set(key, value),
	removeItem: (key) => values.delete(key),
};

const SESSION = "a1b2c3d4e5f6";
const OTHER = "b2c3d4e5f6a7";
const TOKEN = "9f2c4a1e-6b3d-4c8a-9f10-1a2b3c4d5e6f";

/** One catalogue row, unread unless a case says otherwise. */
const unread = (sessionId, over = {}) => ({
	conversation_id: `session/${sessionId}`,
	completion_token: TOKEN,
	anchor_id: "result-1",
	kind: "complete",
	unseen: true,
	revision: [4, 3],
	human_unread:
		over.unseen === false || over.completion_token === null
			? null
			: {
					sequence: 4,
					completion_token: TOKEN,
					anchor_id: "result-1",
					kind: "complete",
					at_ms: 100,
				},
	...over,
});

/** Status and the reply receipt are independent on the wire. */
const COMPLETE = { code: "complete", label: "Unseen completion" };

/**
 * The two derived pairs a row that is NOT drawing a mark carries here, spelled the
 * way `CatalogEntry.status_code` publishes them: live state and a parked gate each
 * outrank an unread completion, so a row that is busy or waiting on the reader never
 * carries `complete`, however unread it is.
 */
const BUSY = { code: "busy", label: "Working" };
const APPROVAL = { code: "approval", label: "Approval needed" };

/**
 * The receipts each case stages, plus the request log the assertions read.
 *
 * `held` is a promise the case resolves by hand, which is how the in-flight
 * state is entered deterministically rather than by racing a timer.
 */
let held = null;
let requests = [];
const defaultAck = async (request) => {
	requests.push(request);
	return { read: [], superseded: [], unknown: [] };
};
const serve = (receipt) => {
	requests = [];
	globalThis.__ack = async (request) => {
		requests.push(request);
		return receipt;
	};
};
globalThis.__ack = defaultAck;

/*
 * The modules replaced wholesale, and the patterns the plugin matches them by.
 *
 * Built at module level rather than inside `setup` because biome's
 * `useTopLevelRegex` is right that a `RegExp` per registration is a per-call
 * allocation for no reason, which is why this file's other patterns are consts.
 */
const STUB_PATHS = [
	"@features/notifications/notifications-api",
	"@shared/api/local-operator/desktop-hooks",
	"@shared/api/local-operator/profile-hooks",
	"@shared/api/local-operator/session-search",
	"@shared/hooks/use-desktop-feed",
	"@shared/api/local-operator/backend-error",
	"react-router-dom",
	"@shared/hooks/use-canonical-session",
	"@shared/api/local-operator/desktop-api",
	"@shared/hooks/use-connectivity-status",
	/*
	 * The theme registry barrel, stubbed to the ONE constant the bundled graph
	 * reads from it.
	 *
	 * WHY THIS IS HERE AT ALL: the sidebar persists its split in
	 * `ui-preferences-store`, whose `DEFAULT_THEME` comes from the barrel, and the
	 * barrel imports every palette plus `base-theme`/`theme-provider`, which
	 * import `@mui/material/styles`. `packages: "external"` leaves that to Node,
	 * and Node refuses a directory import - `ERR_UNSUPPORTED_DIR_IMPORT` on
	 * `node_modules/@mui/material/styles` - so bundling the sidebar at all
	 * requires the barrel to be answered by this harness rather than by MUI. The
	 * constant is a default theme NAME and nothing here asserts on it: the real
	 * default is `localOperatorDark` in `shared/themes/index.ts`, and this keeps
	 * the store itself real rather than faking the thing under test.
	 */
	"@shared/themes",
];
const STUB_FILTERS = STUB_PATHS.map((path) => new RegExp(`^${path}$`));
const ROUTER_MODULE = /^react-router-dom$/;

/**
 * What each stub exports.
 *
 * `desktop-api` is the load-bearing one and the only place this file fakes the
 * network: `desktopResult` is replaced with the case's own answer, while the
 * error classes and `userFacingMessage` are the SHIPPED ones, because the
 * store's error copy and the failure receipt both read them.
 */
const STUB_CONTENTS = {
	"@shared/api/local-operator/desktop-api": `export {DESKTOP_REFUSAL_PLACEHOLDER, DesktopControlError, UserFacingError, userFacingMessage, isRemoteReceiptDeferral, isForegroundRequired, mediaError, discardHoverPrewarmedStream, discardPrewarmedStream, prewarmSessionStream, prewarmedSessionStreamId} from ${JSON.stringify(
		`${process.cwd()}/src/renderer/src/shared/api/local-operator/desktop-api.ts`,
	)}
/*
 * The header's voice marker (chat-sidebar -> voice-indicator) imports
 * subscribeDesktopStream through qwen-voice-controller and voice-stream.
 * Re-exported as the SHIPPED one, like the names above, so the bundle links;
 * nothing here presses the marker, so it is never called. desktopMedia and
 * mediaError, which the marker also imports, are exported once, above and below.
 */
export {subscribeDesktopStream} from ${JSON.stringify(
		`${process.cwd()}/src/renderer/src/shared/api/local-operator/desktop-api.ts`,
	)}
/*
 * The REAL transport, under a second name, for the one case that has to drive a
 * refusal through it: the classification this file's last case asserts lives
 * inside it (desktopRequest), so a case that used the stub for that step would
 * be asserting the caller against an answer the caller never receives from the
 * app. Everything else here uses the stub, because the store's own error copy is
 * not what those cases are about.
 */
export {desktopResult as realDesktopResult} from ${JSON.stringify(
		`${process.cwd()}/src/renderer/src/shared/api/local-operator/desktop-api.ts`,
	)}
export {DESKTOP_FOREGROUND_REQUIRED_CODE, DESKTOP_FOREGROUND_REQUIRED_MESSAGE} from ${JSON.stringify(
		`${process.cwd()}/src/shared/desktop-contract.ts`,
	)}
export const desktopResult = request => globalThis.__ack(request);
/*
 * Agent pictures: the shipped sidebar/status graph now imports the avatar
 * hooks, which read the roster through desktopControlResponse and picture
 * bytes through desktopMedia. This fixture is not about pictures, so both
 * answer without IO (an empty roster means no picture, so no byte read is
 * attempted) and stay off the case's own request seam, which keeps the request
 * log about the control under test. mediaError is the shipped, pure one.
 */
export const desktopControlResponse = async () => new Response(JSON.stringify({ result: { agents: [] } }), { status: 200, headers: { "Content-Type": "application/json" } });
export const desktopMedia = async () => ({ status: 404, kind: "error", detail: "no media in this fixture" });
export const desktopRequest = async () => ({ status: 503, body: { error: { code: "fixture_offline", message: "cloud BFF not in this fixture" } } });`,
	/*
	 * Capabilities: the one the CONTROL's own gate reads, so its key is present at
	 * 1 — the absent-capability state is a frame of its own rather than a case
	 * here. `desktopFeatureEnabled` is re-exported from the shipped module rather
	 * than re-implemented, so the gate under test is the app's own.
	 */
	// The view menu imports the renderer i18n barrel, whose language-write seam
	// uses real query keys. Re-export those keys too: keep this partial hook
	// fixture compatible without inventing fake keys or suppressing link errors.
	"@shared/api/local-operator/desktop-hooks": `export {desktopFeatureEnabled, desktopFeatureState, desktopKeys} from ${JSON.stringify(
		`${process.cwd()}/src/renderer/src/shared/api/local-operator/desktop-hooks.ts`,
	)}
export const useDesktopCapabilities = () => ({
	data: { desktop_available: true, features: { completion_ack_bulk: 1, session_catalogue: 2, ...globalThis.__sidebarFeatures } },
	error: null,
	isLoading: false,
	refetch: async () => undefined,
});`,
	// The other surfaces' data. None of it is what this file is about.
	"@shared/api/local-operator/profile-hooks": `export const useProfiles = () => ({ data: [], error: null, isLoading: false, refetch: async () => undefined });
export const useTeams = () => ({ data: globalThis.__sidebarTeams ?? [], error: null, isLoading: false, refetch: async () => undefined });`,
	"@shared/api/local-operator/session-search":
		"export const useChatSearch = () => ({ data: undefined, refused: false, isError: false, refetch: async () => undefined });",
	"@features/notifications/notifications-api": `import { sidebarAgentNotices } from "@features/notifications/notifications-model";
		export const useUnreadAgentNotices = () => sidebarAgentNotices({agent_unread_at_ms:globalThis.__agentNotices,agent_urgent_at_ms:globalThis.__urgentNotices,items:globalThis.__noticeItems});`,
	"@shared/hooks/use-desktop-feed":
		"export const useDesktopFeed = () => ({ available: false, connected: true, catalogueRevision: 0 });",
	/*
	 * The sidebar's status read is stubbed like the rest of the surfaces' data - it
	 * is where main's pairing record arrives (`DaemonStatusSnapshot.pairing`), and
	 * these cases are about the control's own copy, not about the record. Without
	 * this stub the graph pulls the real hook, and with it the renderer's config
	 * module and a `backend-error` export the stub below does not carry: measured as
	 * a build failure rather than a failing assertion.
	 */
	"@shared/hooks/use-connectivity-status":
		"const __health = { online: true, snapshot: null }; export const useServerHealth = () => ({ data: __health }); export const useServerHealthSelector = (select) => select(__health); export const useServerOffline = () => false; export const useServerUpdating = () => false; export const useServerPairingCause = () => null;",
	/*
	 * `backendLoadErrorMessage` joined this list with the sidebar's remote rows:
	 * their hover sentence resolves the network name through
	 * `features/mesh/mesh-store`, whose error path composes with the real
	 * helper - and a stub missing an export fails the BUNDLE, not an assertion
	 * (the same shape the R2-1 note above records).
	 */
	"@shared/api/local-operator/backend-error":
		"export const compatibilityBannerShown = () => false;\nexport const retryDesktopQuery = () => false;\nexport const retryDesktopMutation = () => false;\nexport const backendLoadErrorMessage = (lead) => lead;",
	// `Link` as well as `useNavigate`: the hub mark draws the sign-in sentence as a
	// link, and a stub that exports only the hook fails the BUNDLE rather than an
	// assertion (agent review round 2, R2-1). `useLocation` for the same reason:
	// the row menu's Fork item reads the route to decide whether to navigate to
	// `/chat` (#739), and a missing export fails the bundle, not an assertion.
	"react-router-dom":
		'import { createContext } from "react";\nexport const UNSAFE_NavigationContext = createContext(null);\nexport const useNavigate = () => (path) => globalThis.__sidebarNavigate?.(path);\nexport const useLocation = () => ({ pathname: "/chat" });\nexport const Link = ({ children }) => children;',
	"@shared/themes": `export const DEFAULT_THEME = "localOperatorDark";
export const isThemeName = (id) => id === "localOperatorDark";`,
	"@shared/hooks/use-canonical-session": `export const echoPendingUser = () => undefined;
export const retractPendingUser = () => undefined;
export const retractLocalEcho = () => "retracted";
export const peekLocalEcho = () => "unseen";
export const paintPendingSend = () => undefined;
export const settlePendingSend = () => undefined;
export const hasPendingSend = () => false;
export const movePendingSendIdentity = () => undefined;
export const replacePendingSendText = () => undefined;
export const discardPendingSends = () => undefined;
export const pendingSendForView = () => null;
export const discardPendingEchoes = () => undefined;
// voice-stream's reconnect schedule; the voice marker imports it and opens no stream here.
export const streamRetryDelayMs = () => 1000;`,
};

const bundle = await build({
	stdin: {
		contents:
			'export { ChatSidebar } from "./src/renderer/src/features/chat/components/chat-sidebar";' +
			' export { openConversation } from "./src/renderer/src/features/chat/open-conversation";' +
			' export { DesktopNavigationRouter } from "./src/renderer/src/shared/components/navigation/desktop-navigation-router";' +
			' export { useCompletionView } from "./src/renderer/src/shared/hooks/use-completion-view";' +
			' export { FLEET_ASKS_QUERY_KEY } from "./src/renderer/src/features/chat/fleet-asks";' +
			' export { profileProposalKeys } from "./src/renderer/src/shared/api/local-operator/profile-proposal-hooks";' +
			' export { useSidebarCalloutVisit } from "./src/renderer/src/features/chat/use-sidebar-callout-visit";' +
			' export { useCanonicalSessionsStore } from "./src/renderer/src/shared/store/canonical-sessions-store";' +
			' export { useUiPreferencesStore } from "./src/renderer/src/shared/store/ui-preferences-store";' +
			/*
			 * The container that PAINTS a toast, for the one case about the sentence a
			 * reader gets: the control composes the copy but the app's own container is
			 * what renders it, so reading the sentence off the rendered toast is the
			 * whole chain rather than the half of it this harness stubs.
			 */
			' export { ThemedToastContainer } from "./src/renderer/src/shared/components/common/themed-toast-container";' +
			/*
			 * THE ALWAYS-MOUNTED RAISING SURFACE (agent review round 2, B2 = QA round 2,
			 * Q3): the bulk deferral's raise lives here now, so this harness mounts it
			 * beside the container exactly as `main.tsx` does - otherwise the case would
			 * assert against a watcher the app mounts and this harness did not.
			 */
			' export { UndoToasts } from "./src/renderer/src/features/chat/components/undo-toasts";' +
			' export { realDesktopResult, DESKTOP_FOREGROUND_REQUIRED_CODE, DESKTOP_FOREGROUND_REQUIRED_MESSAGE } from "@shared/api/local-operator/desktop-api";' +
			/*
			 * THE WORDS THEMSELVES, from the module that owns them, the REFUSAL CLASS the
			 * receipt's sentence is keyed on, and SONNER's own `toast` object: the
			 * receipt's announcement is asserted where it is COMPOSED and where it is
			 * REQUESTED, not only where it is painted (QA round 2's Q2-2 - sonner's paint
			 * in jsdom is asynchronous, so a case that reads it straight after the publish
			 * passes on ordering rather than on the fact).
			 */
			' export { readAckNoticeSentence, READ_ACK_NOTICE_CLAUSE, READ_ACK_NOTICE_DESCRIPTION } from "./src/renderer/src/features/chat/read-ack-notice";' +
			' export { DesktopControlError } from "@shared/api/local-operator/desktop-api";' +
			' export { toast as sonnerToast } from "sonner";' +
			/*
			 * The query client, EXPORTED FROM THIS BUNDLE rather than imported by the
			 * harness on the side: the provider the harness renders has to be the same
			 * module instance as the one the sidebar's own tree reads, or React sees a
			 * different context and the provider may as well not be there.
			 *
			 * The harness needs one because the sidebar's agents section now mounts
			 * `InstallBuiltinAgents` in EVERY state, including the empty one this fixture
			 * is (no profiles, no built-ins to offer): the summary that component owns has
			 * to outlive the refresh that swaps which state is on screen, so it cannot be
			 * rendered conditionally. The app supplies the provider app-wide; a harness
			 * that mounts the shipped sidebar bare has to supply it itself.
			 */
			' export { QueryClient, QueryClientProvider, notifyManager } from "@tanstack/react-query";' +
			' export { registerCatalogue, setLocale } from "./src/i18n";' +
			' export { markAllReadShedWidth } from "./src/renderer/src/features/chat/mark-all-read";',
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	mainFields: ["module", "main"],
	conditions: ["import"],
	alias: {
		"@shared": `${process.cwd()}/src/renderer/src/shared`,
		"@features": `${process.cwd()}/src/renderer/src/features`,
	},
	external: ["react", "react-dom", "react/jsx-runtime"],
	packages: "external",
	jsx: "automatic",
	plugins: [
		{
			name: "sidebar-fixture",
			setup(builder) {
				// The sidebar's isolated links still use the navigation spy. The
				// history adapter must share the real HashRouter's context.
				builder.onResolve({ filter: ROUTER_MODULE }, ({ importer, path }) =>
					importer.endsWith("desktop-navigation-router.tsx")
						? { path, external: true }
						: undefined,
				);
				for (const [index, path] of STUB_PATHS.entries()) {
					builder.onResolve({ filter: STUB_FILTERS[index] }, () => ({
						path,
						namespace: "sidebar-fixture",
					}));
				}
				builder.onLoad(
					{ filter: /.*/, namespace: "sidebar-fixture" },
					(args) => {
						const contents = STUB_CONTENTS[args.path];
						return contents === undefined
							? undefined
							: { contents, loader: "js", resolveDir: process.cwd() };
					},
				);
			},
		},
	],
});
const bundlePath = new URL(
	"._mark-all-read-control.bundle.mjs",
	import.meta.url,
);
await writeFile(bundlePath, bundle.outputFiles[0].text);
after(() => unlink(bundlePath).catch(() => {}));
const {
	ChatSidebar,
	DesktopNavigationRouter,
	openConversation,
	useCompletionView,
	useSidebarCalloutVisit,
	FLEET_ASKS_QUERY_KEY,
	profileProposalKeys,
	useCanonicalSessionsStore: store,
	useUiPreferencesStore: preferences,
	ThemedToastContainer,
	UndoToasts,
	realDesktopResult,
	readAckNoticeSentence,
	READ_ACK_NOTICE_DESCRIPTION,
	DesktopControlError,
	sonnerToast,
	DESKTOP_FOREGROUND_REQUIRED_CODE,
	DESKTOP_FOREGROUND_REQUIRED_MESSAGE,
	QueryClient,
	QueryClientProvider,
	notifyManager,
	registerCatalogue,
	setLocale,
	markAllReadShedWidth,
} = await import(bundlePath.href);
const { createRoot } = await import("react-dom/client");

/*
 * WHAT THE LANE WAS ASKED TO SAY, rather than what it has finished painting.
 *
 * Sonner paints through its own portal on its own schedule - in this jsdom harness
 * a message read immediately after the publish was absent in three runs of four -
 * so a case that only reads the DOM is asserting a race it happens to win. These
 * record the CALLS the panel makes on the shipped `toast` object (a monkey patch on
 * the object the app's own `showWarningToast`/`dismissToast` hold, which is the
 * same module instance this bundle resolved), and the cases assert BOTH halves: the
 * call, synchronously, and the paint, by waiting for the sentence to arrive or
 * leave. QA round 2, Q2-2 named exactly this shape.
 */
const toastCalls = { warnings: [], infos: [], dismissals: [] };
const originalWarning = sonnerToast.warning;
const originalInfo = sonnerToast.info;
const originalDismiss = sonnerToast.dismiss;
sonnerToast.warning = (message, options) => {
	const id = originalWarning.call(sonnerToast, message, options);
	toastCalls.warnings.push({ id, message, options });
	return id;
};
sonnerToast.info = (message, options) => {
	const id = originalInfo.call(sonnerToast, message, options);
	toastCalls.infos.push({ id, message, options });
	return id;
};
sonnerToast.dismiss = (id) => {
	toastCalls.dismissals.push(id);
	return originalDismiss.call(sonnerToast, id);
};

/**
 * Wait until a sentence is in the lane, bounded by the EVENT and not by a sleep.
 *
 * The bound is generous because the host this runs on carries a fleet: what it may
 * not be is a fixed sleep, which would pass on a quiet machine and fail on a busy
 * one - the shape QA round 1's Q1 recorded against `flyoutLines`. A toast that has
 * been retired is still IN the document with `data-removed="true"` until sonner's
 * exit animation ends, and jsdom runs no animations, so the lane is read as the
 * toasts that are still LIVE - `composer-tabs.test.mjs`'s own rule for the same
 * channel.
 */
const liveToasts = () =>
	[...document.querySelectorAll("[data-sonner-toast]")].filter(
		(node) => node.getAttribute("data-removed") !== "true",
	);
const laneText = () =>
	liveToasts()
		.map((node) => node.textContent ?? "")
		.join(" ");
const waitForSentence = async (message) => {
	for (let attempt = 0; attempt < 20; attempt += 1) {
		if (laneText().includes(message)) return true;
		await settleFrames();
	}
	return false;
};

/** The same wait, for a sentence that has been retired and must leave the lane. */
const waitForGone = async (message) => {
	for (let attempt = 0; attempt < 20; attempt += 1) {
		if (!laneText().includes(message)) return true;
		await settleFrames();
	}
	return false;
};

/**
 * The row's FLYOUT, read from the mounted row - the pointer channel, since the
 * row-space change deleted the native `title` attribute it used to be (design D7).
 *
 * The facts are the app's own `Tooltip` content now, and Radix mounts that in a
 * portal only while it is OPEN, so the read opens it the way a keyboard user does:
 * focus the row, let the primitive commit, then read the two lines it draws - the
 * title (with its binding) and the status line whose tail these cases are about.
 * Read as LINES rather than as one string because the flyout draws two `block`
 * spans: their textContent concatenates with no separator between them, and a
 * single-string read would compare `ledgerUnseen` against `ledger Unseen`.
 *
 * IT WAITS FOR THE EVENT RATHER THAN FOR THE CLOCK, and it reads the tooltip BY NAME.
 * It used to do neither: a fixed 40 ms sleep, then the FIRST `[role="tooltip"]` in the
 * document - which on a busy host is the PREVIOUS row's tooltip, because the primitive
 * keeps an open tooltip's content mounted while it opens the next one. Measured over
 * 152 CI suite executions (2026-09-26 to 09-27) that read failed 4 of them, every time
 * byte-identically: `expected 'Quarterly revenue model | Working'`, `actual
 * 'Reconcile the supplier ledger | Unseen completion, unread'`. A LONGER SLEEP IS NOT
 * THE FIX - it is the shape that produced the flake, and on a host carrying a fleet it
 * only moves which run loses. So: close what is open, then wait for the tooltip whose
 * own text names the row, bounded so a change that stops it opening fails here rather
 * than hanging. This is the `receiptFlyout` shape below, adopted rather than invented.
 */
async function flyoutLines(button, title) {
	if (!button) return null;
	button.dispatchEvent(
		new DOM.window.FocusEvent("focusout", { bubbles: true }),
	);
	await new Promise((resolve) => setTimeout(resolve, 60));
	for (let attempt = 0; attempt < 40; attempt += 1) {
		button.dispatchEvent(
			new DOM.window.FocusEvent("focusin", { bubbles: true }),
		);
		await new Promise((resolve) => setTimeout(resolve, 50));
		const tip = [...document.querySelectorAll('[role="tooltip"]')].find(
			(element) => element.textContent?.includes(title),
		);
		if (tip) {
			return [...tip.children].map((line) => line.textContent?.trim() ?? "");
		}
	}
	return null;
}

/**
 * The ring, named for a failure message. A bare count ("2 !== 0") says neither
 * which stops preceded the control nor that the count moved with a change
 * somewhere else in the sidebar, so a red run here prints what the walk held:
 * each stop's hook - its tour tag, section key, draft key or session id - or a
 * slice of its text for anything with no hook at all.
 */
const describeRing = (ring) =>
	ring
		.map((element, index) => {
			const hook =
				element.getAttribute("data-tour-tag") ??
				element.getAttribute("data-chat-section") ??
				element.getAttribute("data-draft-row") ??
				element
					.closest("[data-session-row]")
					?.getAttribute("data-session-row") ??
				element.textContent?.trim().slice(0, 24) ??
				element.tagName.toLowerCase();
			return `${index}:${hook}`;
		})
		.join(", ");

/** Mount the shipped sidebar and return the handles a case drives it with. */
const mount = async (
	rows,
	onSelectConversation = () => undefined,
	{ proposals, onStageDraft = () => undefined, selectedConversation } = {},
) => {
	store.setState({ sessions: rows, loading: false, error: null });
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	/** One client per mount, and no retries: nothing here presses a query's control. */
	const queryClient = new QueryClient({
		// Removing a mutation from the cache does not cancel its GC timer;
		// this mount owns no cache history worth keeping after unmount.
		defaultOptions: {
			queries: { retry: false, gcTime: 0 },
			mutations: { gcTime: 0 },
		},
	});
	if (proposals) queryClient.setQueryData(profileProposalKeys.list, proposals);
	await act(async () => {
		root.render(
			React.createElement(
				QueryClientProvider,
				{ client: queryClient },
				React.createElement(ChatSidebar, {
					selectedConversation,
					onSelectConversation,
					onStageDraft,
				}),
			),
		);
	});
	const walkTo = (element) =>
		document.querySelector(`[data-tour-tag="${element}"]`);
	return {
		container,
		queryClient,
		/** The control, by the hook the driver and the frames use too. */
		control: () => walkTo("mark-all-read"),
		/**
		 * The section's LABEL row — the element above the control in the panel.
		 *
		 * It is not a disclosure any more (§C1; design round 1, D1/U22: a heading a
		 * press can collapse is the accident the operator reported), so it is not a
		 * `[data-chat-row]` stop and it cannot be focused. What is left of the old
		 * pair is the control's place in the ring, which is what the test below
		 * asserts against the rows themselves.
		 */
		sectionLabelRow: () =>
			document.querySelector("[data-chat-section] > div") ?? null,
		/**
		 * The control's own section's FIRST conversation row - the stop the walk
		 * boundary is about.
		 *
		 * Read from the control's `[data-chat-section]` rather than from the ring's
		 * index 1, which was the old spelling: index 1 is the walk's second stop
		 * OVERALL, and it stops being this row the moment any other region of the
		 * sidebar contributes a stop above the list (it currently contributes two -
		 * the Agents and Teams entity disclosures). The first `[data-chat-row]` in
		 * the section after the control is the row the boundary is made of,
		 * wherever the walk's earlier stops move to.
		 */
		sectionFirstRow: () => {
			const control = walkTo("mark-all-read");
			const section = control?.closest("[data-chat-section]");
			if (!section) return null;
			return (
				[...section.querySelectorAll("[data-chat-row]")].find(
					(row) => row !== control,
				) ?? null
			);
		},
		/** The ring itself, in the order `keyDown` walks it. */
		ring: () => [...document.querySelectorAll("[data-chat-row]")],
		/** ArrowDown/ArrowUp as the panel's own handler takes them. */
		press: async (key) => {
			const target = document.activeElement ?? document.body;
			await act(async () => {
				target.dispatchEvent(
					new DOM.window.KeyboardEvent("keydown", {
						key,
						bubbles: true,
					}),
				);
			});
		},
		click: async (element) => {
			await act(async () => {
				element.dispatchEvent(
					new DOM.window.MouseEvent("click", { bubbles: true }),
				);
			});
		},
		unmount: async () => {
			await act(async () => root.unmount());
			// Unsubscribe arms five-minute query GC timers. Release this mount's
			// cache now; retaining it pins both the worker and its bundled UI in RAM.
			queryClient.clear();
			container.remove();
		},
	};
};

const PILE = [
	{
		session_id: SESSION,
		title: "Reconcile the supplier ledger",
		active: true,
		status: COMPLETE,
		attention: unread(SESSION),
		/*
		 * WHERE THE MARK LIVES, when the wire carried it: the remote class's clause
		 * substitutes this name, and every other channel ignores it - so it is a
		 * fixture fact for the quiet-clause case, not a state any other case reads.
		 */
		owner_device_name: "cloud-node-1",
	},
	{
		session_id: OTHER,
		title: "Quarterly revenue model",
		active: true,
		status: COMPLETE,
		attention: unread(OTHER),
	},
];

test("unread conversations do not turn the team total into a call to action", async () => {
	const name = "pergamondev";
	globalThis.__sidebarFeatures = { team_catalogue: 1 };
	globalThis.__sidebarTeams = [{ name, label: "Pergamon Development" }];
	const harness = await mount(
		PILE.map((row) => ({ ...row, binding: { team: name } })),
	);
	try {
		const team = harness.container.querySelector(
			`[data-entity-row="team:${name}"]`,
		);
		assert.ok(team);
		assert.equal(team.querySelectorAll("[data-attention-badge]").length, 0);
		assert.equal(team.querySelector("[data-entity-rest-cue]").textContent, "2");
		assert.equal(
			team.querySelector("[data-disclosure]").ariaLabel,
			"Expand Pergamon Development chats",
		);
		assert.equal(
			harness.container.querySelectorAll("[data-unread-dot]").length,
			2,
		);
	} finally {
		await harness.unmount();
		globalThis.__sidebarTeams = undefined;
		globalThis.__sidebarFeatures = undefined;
	}
});

test("only reviewable team proposals badge the row and open the newest match, not a draft", async () => {
	const name = "pergamondev";
	const team = { kind: "team", name };
	const routes = [];
	const drafts = [];
	const priorState = store.getState();
	globalThis.__sidebarFeatures = { team_catalogue: 1, profile_proposals: 1 };
	globalThis.__sidebarTeams = [
		{ name, label: "Pergamon Development" },
		{ name: "other" },
	];
	globalThis.__sidebarNavigate = (path) => routes.push(path);
	const harness = await mount(
		[{ ...PILE[0], binding: { team: name } }],
		undefined,
		{
			onStageDraft: (target) => {
				drafts.push(target);
				store.getState().stageDraft(target);
			},
			proposals: {
				counts: { team: { [name]: 0, other: 7 } },
				proposals: [
					{ ...team, id: "old", state: "stale", created_at: 1 },
					{ ...team, id: "new", state: "pending", created_at: 2 },
					{ ...team, id: "done", state: "accepted", created_at: 3 },
					{ kind: "agent", name, id: "agent", state: "pending", created_at: 4 },
				],
			},
		},
	);
	try {
		const row = harness.container.querySelector(
			`[data-entity-row="team:${name}"]`,
		);
		const other = harness.container.querySelector(
			'[data-entity-row="team:other"]',
		);
		assert.ok(other);
		assert.equal(
			other.querySelectorAll("[data-proposal-badge], [data-attention-badge]")
				.length,
			0,
			"a count without a review is not actionable",
		);
		assert.equal(
			row.querySelectorAll("[data-entity-exception], button button").length,
			0,
		);
		assert.equal(row.querySelector("[data-entity-rest-cue]").textContent, "1");
		const badge = row.querySelector("[data-attention-badge]");
		assert.equal(badge?.textContent, "2");
		const review = badge.closest("button");
		assert.equal(review.tabIndex, 0);
		assert.ok(review.classList.contains("focus-visible:outline-accent"));
		assert.ok(review.ariaLabel.includes("Pergamon Development"));
		assert.ok(review.ariaLabel.includes("2 proposed changes"));
		const disclosure = row.querySelector("[data-disclosure]");
		await harness.click(disclosure);
		assert.equal(disclosure.getAttribute("aria-expanded"), "true");
		assert.ok(badge.isConnected, "review remains available when expanded");
		await harness.click(disclosure);
		await harness.click(badge);
		assert.deepEqual(routes, [
			"/agents?kind=team&name=pergamondev&proposal=new",
		]);
		assert.deepEqual(drafts, []);
		await harness.click(row.querySelector("[data-entity-name]"));
		assert.deepEqual(drafts, [team]);
		// The wrapper owns hover even over the review column. An independent
		// fill here would cover the dedicated draft's selection under the pointer.
		assert.ok(row.hasAttribute("data-entity-staged"));
		assert.ok(row.classList.contains("bg-row-selected"));
		const stagedReview = row.querySelector("[data-proposal-badge]");
		assert.ok(!stagedReview.classList.contains("hover:bg-row-hover"));
		assert.ok(stagedReview.classList.contains("focus-visible:outline-accent"));
	} finally {
		await harness.unmount();
		store.setState(priorState);
		globalThis.__sidebarTeams = undefined;
		globalThis.__sidebarFeatures = undefined;
		globalThis.__sidebarNavigate = undefined;
	}
});

test("ordinary and held sidebar rows localize empty titles without writing them into state", async () => {
	const ordinaryId = "111111111111";
	const heldId = "333333333333";
	registerCatalogue("fr", { "ui.chat.canonical.untitled": "fixture untitled" });
	store.setState({
		pinFacts: {
			[heldId]: {
				pinned: true,
				title: "",
				updated_at: "2026-01-01T00:00:00Z",
			},
		},
	});
	const rows = [
		{
			session_id: ordinaryId,
			title: "",
			updated_at: "2026-01-01T00:00:00Z",
		},
	];
	const previousAck = globalThis.__ack;
	globalThis.__ack = (request) =>
		request.op === "sessions.list"
			? Promise.resolve({
					status: 200,
					body: { result: { sessions: rows, truncated: false } },
				})
			: Promise.resolve({ read: [], superseded: [], unknown: [] });
	const harness = await mount(rows);
	const assertRenderedTitles = (expected, locale) => {
		const text = harness.container.textContent;
		assert.equal(
			text.split(expected).length - 1,
			2,
			`ordinary and held rows did not both present ${expected} in ${locale}: ${text}`,
		);
	};
	try {
		for (const [locale, expected] of [
			["en", "Untitled chat"],
			["fr", "fixture untitled"],
			["en", "Untitled chat"],
		]) {
			await act(async () => {
				setLocale(locale);
			});
			assertRenderedTitles(expected, locale);
		}
		assert.equal(store.getState().sessions[0].title, "");
		assert.equal(store.getState().pinFacts[heldId].title, "");
	} finally {
		await act(async () => {
			setLocale("en");
		});
		store.setState({ pinFacts: {} });
		globalThis.__ack = previousAck;
		harness.unmount();
	}
});

const routeWriter = (t) => {
	const initial = window.location.href;
	t.after(() => window.history.replaceState(null, "", initial));
	return (path) => window.history.replaceState(null, "", `#${path}`);
};

test("reopening the selected row reads its retained reply, not the ambient turn or a notice", async (t) => {
	const navigate = routeWriter(t);
	const retained = unread(SESSION, {
		completion_token: "wake",
		revision: [5, 3],
	});
	const rows = [
		{ ...PILE[0], status: BUSY, attention: retained },
		{ ...PILE[1], attention: unread(OTHER, { human_unread: undefined }) },
	];
	globalThis.__sidebarFeatures = { notifications: 1 };
	globalThis.__agentNotices = { [SESSION]: Date.now() };
	store.setState({
		activeSessionId: SESSION,
		activeDraftKey: null,
		readAckNotice: { sessionId: OTHER, kind: "remote", revision: 1 },
	});
	const routes = [];
	const harness = await mount(rows, (id, token, callout) =>
		openConversation(
			(path) => {
				navigate(path);
				routes.push(path);
			},
			id,
			"sidebar",
			undefined,
			token,
			callout,
		),
	);
	const button = (id) =>
		harness.container.querySelector(`[data-session-row-button="${id}"]`);
	const reader = createRoot(document.createElement("div"));
	// jsdom has no foreground window. Use one timer implementation for
	// window.setInterval and the global clearInterval used by the hook.
	t.mock.getter(
		DOM.window.Document.prototype,
		"visibilityState",
		() => "visible",
	);
	t.mock.method(document, "hasFocus", () => true);
	t.mock.method(window, "setInterval", setInterval);
	const container = { current: null };
	function LiveView() {
		useSidebarCalloutVisit(
			SESSION,
			{
				status: "live",
				frontend: { session_id: SESSION, attention: retained },
			},
			harness.queryClient,
		);
		useCompletionView(
			{
				session_id: SESSION,
				attention: { ...retained, supported: true },
				streaming: true,
			},
			true,
			container,
			true,
		);
		return null;
	}
	try {
		assert.ok(button(SESSION).querySelector("[data-unread-dot]"));
		assert.ok(button(SESSION).classList.contains("gap-2"));
		assert.ok(!button(OTHER).querySelector("[data-unread-dot]"));
		assert.doesNotMatch(
			button(OTHER).getAttribute("aria-describedby") ?? "",
			/read-ack/,
		);
		await harness.click(button(SESSION));
		assert.deepEqual(routes, [`/chat/${SESSION}`]);
		serve({ ...retained, human_unread: null, revision: [5, 4] });
		await act(async () => reader.render(React.createElement(LiveView)));
		await settleFrames();
		assert.deepEqual(
			requests.filter(({ op }) => op === "sessions.seen"),
			[
				{
					op: "sessions.seen",
					sessionId: SESSION,
					completionToken: TOKEN,
					human: true,
				},
			],
		);
		assert.ok(
			store
				.getState()
				.visitedCallouts.bySession.get(SESSION)
				.has(globalThis.__agentNotices[SESSION]),
		);
		assert.ok(!button(SESSION).querySelector("[data-unread-dot]"));
		assert.ok(!button(SESSION).classList.contains("gap-2"));
		assert.doesNotMatch(button(SESSION).textContent, /, unread/);
		assert.ok(button(SESSION).querySelector(".lucide-loader-circle"));
		assert.equal(harness.control(), null);
		assert.ok(
			button(SESSION).getAttribute("aria-describedby"),
			"the notification route remains",
		);
	} finally {
		await act(async () => reader.unmount());

		await harness.unmount();
		store.setState({
			activeSessionId: null,
			readAckNotice: null,
			readAckRearm: null,
			visitedCallouts: null,
		});
		globalThis.__sidebarFeatures = undefined;
		globalThis.__agentNotices = undefined;
		globalThis.__ack = defaultAck;
	}
});

test("Back after leaving a connecting chat cannot spend its sidebar press", async (t) => {
	const { HashRouter, useLocation, useNavigate } = await import(
		"react-router-dom"
	);
	const initial = window.location.href;
	window.history.replaceState({ idx: 0 }, "", `#/chat/${OTHER}`);
	store.setState({ activeSessionId: OTHER, activeDraftKey: null });
	t.mock.getter(
		DOM.window.Document.prototype,
		"visibilityState",
		() => "visible",
	);
	t.mock.method(document, "hasFocus", () => true);
	t.mock.method(window, "setInterval", setInterval);
	t.mock.method(window, "clearInterval", clearInterval);
	let navigate;
	let live = false;
	const pane = { current: null };
	function Reader() {
		// No frontend until the first live frame, and no visible reply on
		// return. A cleanup tied to the receipt loop would never run here.
		useCompletionView(
			live
				? {
						session_id: SESSION,
						attention: { ...unread(SESSION), supported: true },
					}
				: null,
			live,
			pane,
		);
		return null;
	}
	function Route() {
		navigate = useNavigate();
		return useLocation().pathname === `/chat/${SESSION}`
			? React.createElement(Reader)
			: null;
	}
	const root = createRoot(document.createElement("div"));
	globalThis.__sidebarFeatures = { notifications: 1 };
	globalThis.__agentNotices = { [SESSION]: 121 };
	const sidebar = await mount(PILE, (id, token, callout) =>
		openConversation(navigate, id, "sidebar", undefined, token, callout),
	);
	const row = () =>
		sidebar.container.querySelector(`[data-session-row-button="${SESSION}"]`);
	const writes = () => requests.filter(({ op }) => op === "sessions.seen");
	serve(unread(SESSION, { unseen: false, revision: [4, 4] }));
	try {
		await act(async () =>
			root.render(
				React.createElement(
					HashRouter,
					{ future: { v7_startTransition: true, v7_relativeSplatPath: true } },
					React.createElement(
						DesktopNavigationRouter,
						null,
						React.createElement(Route),
					),
				),
			),
		);
		await sidebar.click(row());
		assert.equal(store.getState().readAckRearm?.replyToken, TOKEN);
		assert.equal(store.getState().readAckRearm?.callout.atMs, 121);
		await act(async () => navigate("/projects"));
		assert.equal(window.location.hash, "#/projects");
		live = true;
		await act(async () => {
			// Same POP bound as desktop-navigation-router.test.mjs: a failed
			// traversal must not strand a mounted sidebar with live intervals.
			const back = once(window, "popstate", {
				signal: AbortSignal.timeout(500),
			});
			navigate(-1);
			await back;
		});
		await settleFrames();
		assert.equal(window.location.hash, `#/chat/${SESSION}`);
		assert.equal(writes().length, 0, "Back is not a second press");
		assert.equal(store.getState().readAckRearm?.callout, undefined);
		assert.ok(row().querySelector("[data-unread-dot]"));
		await sidebar.click(row());
		await act(async () => window.dispatchEvent(new Event("focus")));
		await settleFrames();
		assert.equal(writes().length, 1);
		assert.equal(writes()[0].completionToken, TOKEN);
		assert.ok(!row().querySelector("[data-unread-dot]"));
	} finally {
		await act(async () => root.unmount());
		await sidebar.unmount();
		window.history.replaceState(null, "", initial);
		store.getState().setActiveSession(null);
		store.setState({ readAckRearm: null });
		globalThis.__sidebarFeatures = undefined;
		globalThis.__agentNotices = undefined;
		globalThis.__ack = defaultAck;
	}
});

test("a deliberate live visit retires only the pressed sidebar callout, without a reply or an Inbox write", async (t) => {
	const navigate = routeWriter(t);
	globalThis.__sidebarFeatures = { notifications: 1 };
	globalThis.__agentNotices = { [SESSION]: 123 };
	const row = {
		...PILE[0],
		updated_at: Date.now() / 1000,
		attention: undefined,
	};
	store.setState({ activeSessionId: OTHER, activeDraftKey: null });
	const harness = await mount([row], (id, token, notice) =>
		openConversation(navigate, id, "sidebar", undefined, token, notice),
	);
	const reader = createRoot(document.createElement("div"));
	const pane = { current: null };
	function Reader({ live }) {
		const frontend = live ? { session_id: SESSION } : null;
		useCompletionView(frontend, live, pane);
		useSidebarCalloutVisit(
			SESSION,
			{ frontend, status: live ? "live" : "connecting" },
			harness.queryClient,
		);
		return null;
	}
	const render = (live) =>
		act(async () => {
			reader.render(React.createElement(Reader, { live }));
		});
	const button = () =>
		harness.container.querySelector(`[data-session-row-button="${SESSION}"]`);
	const section = () =>
		button().closest("[data-chat-section]").dataset.chatSection;
	try {
		requests = [];
		await harness.click(button());
		await render(false);
		assert.equal(section(), "unread");
		await render(true);
		assert.equal(section(), "today");
		assert.ok(
			button().getAttribute("aria-describedby"),
			"Inbox link stays available",
		);
		assert.equal(globalThis.__agentNotices[SESSION], 123);
		globalThis.__agentNotices = { [SESSION]: 124 };
		await act(async () => store.setState({ sessions: [{ ...row }] }));
		assert.equal(
			section(),
			"unread",
			"new callout re-promotes during a passive view",
		);
		await harness.click(button());
		assert.equal(section(), "today", "selected-row re-press");
		// Reading only the newest notice in Inbox exposes the previous maximum.
		const refresh = async (atMs) => {
			globalThis.__agentNotices = { [SESSION]: atMs };
			await act(async () => store.setState({ sessions: [{ ...row }] }));
		};
		const older = {
			id: "n_old",
			source: "notify",
			session: { id: SESSION },
			revision: 1,
			updated_at: 125,
			read: false,
			dismissed: false,
		};
		const other = { ...older, id: "n_other", priority: "low" };
		globalThis.__noticeItems = [older];
		await refresh(125);
		await harness.click(button());
		assert.equal(section(), "today");
		globalThis.__noticeItems = [];
		await refresh(125);
		assert.equal(section(), "today", "page eviction is not a new notice");
		globalThis.__noticeItems = [older, other];
		await refresh(125);
		assert.equal(
			section(),
			"unread",
			"a distinct low-priority notice in the same millisecond promotes",
		);
		await render(false);
		await harness.click(button());
		globalThis.__noticeItems = [older, { ...other, revision: 2 }];
		await refresh(125);
		await render(true);
		assert.equal(
			section(),
			"unread",
			"the press cannot spend a newer revision during navigation",
		);
		await harness.click(button());
		assert.equal(section(), "today");
		globalThis.__noticeItems = [
			older,
			{ ...other, revision: 2, read: true },
			{ ...other, id: "foreign", session: { id: OTHER } },
			{ ...other, id: "ask", source: "ask" },
		];
		await refresh(125);
		assert.equal(
			section(),
			"today",
			"reading one item does not resurface another",
		);
		await refresh(123);
		assert.equal(section(), "today", "a visited older notice stays retired");
		await refresh(122);
		assert.equal(section(), "unread", "an unvisited older notice must promote");
		assert.deepEqual(
			requests.filter(
				({ op }) => op === "sessions.seen" || op.startsWith("notifications."),
			),
			[],
		);
	} finally {
		await act(async () => reader.unmount());
		await harness.unmount();
		store.setState({
			activeSessionId: null,
			readAckRearm: null,
			validatingSessionId: null,
			visitedCallouts: null,
		});
		globalThis.__sidebarFeatures = undefined;
		globalThis.__agentNotices = undefined;
		globalThis.__noticeItems = undefined;
	}
});

test("an abandoned or refused visit cannot consume a callout, even after a later good snapshot", async (t) => {
	const navigate = routeWriter(t);
	globalThis.__sidebarFeatures = { notifications: 1 };
	globalThis.__agentNotices = { [SESSION]: 211 };
	const row = {
		...PILE[0],
		attention: unread(SESSION, { human_unread: null }),
	};
	const harness = await mount([row], (id, token, notice) =>
		openConversation(navigate, id, "sidebar", undefined, token, notice),
	);
	const reader = createRoot(document.createElement("div"));
	const live = {
		status: "live",
		frontend: { session_id: SESSION, attention: row.attention },
	};
	function Reader({ view }) {
		useSidebarCalloutVisit(SESSION, view, harness.queryClient);
		return null;
	}
	const paint = (view) =>
		act(async () => {
			reader.render(React.createElement(Reader, { view }));
		});
	const button = () =>
		harness.container.querySelector(`[data-session-row-button="${SESSION}"]`);
	const promoted = () => !!button().closest('[data-chat-section="unread"]');
	const select = async () => {
		await paint({ status: "connecting", frontend: null });
		await harness.click(button());
		assert.equal(store.getState().readAckRearm.callout.atMs, 211);
	};
	try {
		for (const refused of [
			{ ...live, missing: true },
			{ status: "unavailable", frontend: null },
			{ ...live, frontend: { session_id: OTHER } },
			{ ...live, verifiedSessionId: OTHER },
		]) {
			await select();
			await paint(refused);
			await paint(live);
			assert.ok(promoted(), JSON.stringify(refused));
		}
		await select();
		navigate("/projects");
		await paint(live);
		assert.ok(
			promoted(),
			"a retained selection behind another page is not a visit",
		);
		await select();
		await paint({ ...live, stale: true });
		assert.ok(promoted(), "cached paint is not a visit");
		await act(async () => {
			store.getState().setActiveSession(OTHER);
			store.getState().setActiveSession(SESSION);
		});
		await paint(live);
		assert.ok(
			promoted(),
			"a native switch and return is not the original press",
		);
		await select();
		// The app's account query stays mounted. This fixture only has the
		// observer, so keep the synthetic account until the harness clears it.
		harness.queryClient.setQueryDefaults(["radient-user", "user"], {
			gcTime: Number.POSITIVE_INFINITY,
		});
		await act(async () =>
			harness.queryClient.setQueryData(["radient-user", "user"], {
				account: { id: "other-account" },
			}),
		);
		assert.equal(
			harness.queryClient.getQueryData(["radient-user", "user"])?.account.id,
			"other-account",
		);
		await paint(live);
		assert.ok(promoted(), "another account cannot use the gesture");
		await select();
		globalThis.__agentNotices = { [SESSION]: 212 };
		await act(async () => store.setState({ sessions: [{ ...row }] }));
		await paint(live);
		assert.ok(promoted(), "a new notice landed during navigation");
		assert.ok(
			store.getState().visitedCallouts?.bySession.get(SESSION).has(211),
			"the fresh press belonged to the new account",
		);
		await harness.click(button());
		assert.equal(
			promoted(),
			false,
			"a finished ambient-only chat needs no receipt",
		);
		await act(async () =>
			harness.queryClient.setQueryData(["radient-user", "user"], {
				account: { id: "third-account" },
			}),
		);
		assert.ok(promoted(), "visits are scoped to the account");
	} finally {
		await act(async () => reader.unmount());
		await harness.unmount();
		store.setState({
			activeSessionId: null,
			readAckRearm: null,
			validatingSessionId: null,
			visitedCallouts: null,
		});
		globalThis.__sidebarFeatures = undefined;
		globalThis.__agentNotices = undefined;
	}
});

const refreshQuestions = async (harness, rows) => {
	await act(async () => {
		harness.queryClient.setQueryData(
			FLEET_ASKS_QUERY_KEY,
			rows.map(({ session_id }, index) => ({
				ask_id: `q${index}`,
				session_id,
				status: "open",
			})),
		);
		await new Promise((resolve) => notifyManager.schedule(resolve));
	});
	await settleFrames();
};

for (const pinned of [true, false]) {
	test(`the last ask returns focus to a folded ${pinned ? "Pinned" : "Running"} tag disclosure`, async () => {
		const { chatSidebarView: view, setChatSidebarView } =
			preferences.getState();
		const savedDisclosures = localStorage.getItem("chat-sidebar-disclosures");
		const tag = { id: "work", name: "Work", order: 0, conversations: 2 };
		globalThis.__ack = async (request) =>
			request.op === "tags.list" ? { tags: [tag] } : defaultAck(request);
		globalThis.__sidebarFeatures = { session_pins: 1, session_tags: 1 };
		setChatSidebarView({
			...view,
			tagsEnabled: true,
			pins: pinned ? [OTHER, SESSION] : [],
		});
		const rows = PILE.map((row) => ({
			...row,
			status: BUSY,
			attention: undefined,
			pinned,
			tags: [tag],
			primary: tag.id,
		}));
		const harness = await mount([
			...rows,
			{
				session_id: "c3d4e5f6a7b8",
				title: "Next",
				updated_at: Date.now() / 1000,
			},
		]);
		const toggle = () =>
			harness.container.querySelector(
				`[data-chat-section="${pinned ? "pinned" : "running"}"] [data-chat-tag-toggle="work"]`,
			);
		const button = () =>
			harness.container.querySelector(`[data-session-row-button="${SESSION}"]`);
		try {
			await refreshQuestions(harness, [rows[0]]);
			await harness.click(toggle());
			await act(async () => button().focus());
			assert.ok(document.activeElement === button());
			await refreshQuestions(harness, []);
			assert.ok(
				!button(),
				`unexpected row in ${button()?.closest("[data-chat-section]")?.dataset.chatSection}`,
			);
			assert.equal(toggle().getAttribute("aria-expanded"), "false");
			assert.ok(
				document.activeElement === toggle(),
				`focus landed on ${document.activeElement.tagName}`,
			);
			await harness.press("ArrowDown");
			assert.ok(document.activeElement.hasAttribute("data-chat-tag-header"));
		} finally {
			await harness.unmount();
			globalThis.__ack = defaultAck;
			globalThis.__sidebarFeatures = undefined;
			setChatSidebarView(view);
			if (savedDisclosures === null)
				localStorage.removeItem("chat-sidebar-disclosures");
			else localStorage.setItem("chat-sidebar-disclosures", savedDisclosures);
		}
	});
}

for (const mixed of [true, false]) {
	test(`one Show more press reveals a chat past ${mixed ? "a promoted pin, notices and live rows" : "two rungs of idle questions"}`, async () => {
		const { chatSidebarView: view, setChatSidebarView } =
			preferences.getState();
		const now = Date.now();
		const rows = Array.from({ length: mixed ? 26 : 51 }, (_, index) => ({
			session_id: (0xa00000000000 + index).toString(16),
			title: `Report ${index}`,
			updated_at: (now - index * 500) / 1000,
			pinned: mixed && index === 0,
			status: mixed && index >= 10 && index < 25 ? BUSY : COMPLETE,
		}));
		globalThis.__sidebarFeatures = { session_pins: 1, notifications: 1 };
		globalThis.__agentNotices = mixed
			? Object.fromEntries(
					rows.slice(1, 10).map((row, i) => [row.session_id, 40 + i]),
				)
			: {};
		setChatSidebarView({
			...view,
			loads: 0,
			pins: mixed ? [rows[0].session_id] : [],
		});
		const harness = await mount(rows);
		const more = () =>
			harness.container.querySelector("[data-sidebar-page-more]");
		const count = () =>
			harness.container.querySelectorAll("[data-session-row-button]").length;
		try {
			await refreshQuestions(harness, rows.slice(0, mixed ? 1 : -1));
			assert.equal(count(), rows.length - 1);
			assert.equal(more().textContent.trim(), "Show 1 more chat");
			await harness.click(more());
			assert.equal(count(), rows.length);
			assert.ok(!more());
		} finally {
			await harness.unmount();
			setChatSidebarView(view);
			globalThis.__sidebarFeatures = undefined;
			globalThis.__agentNotices = undefined;
		}
	});
}

test("fleet questions elevate to Needs you above Pinned; hiding Needs you or resolving them restores work and original pin order", async () => {
	const { chatSidebarView: view, setChatSidebarView } = preferences.getState();
	const reply = "c3d4e5f6a7b8";
	const secondPin = "d4e5f6a7b8c9";
	const pins = [secondPin, SESSION];
	const tag = { id: "work", name: "Work", order: 0, conversations: 1 };
	globalThis.__ack = async (request) =>
		request.op === "tags.list" ? { tags: [tag] } : defaultAck(request);
	setChatSidebarView({ ...view, pins });
	globalThis.__sidebarFeatures = { session_pins: 1, session_tags: 1 };
	const harness = await mount([
		{ ...PILE[0], pinned: true, status: BUSY, attention: undefined },
		{ ...PILE[1], status: BUSY, attention: undefined },
		{
			session_id: reply,
			title: "Response",
			attention: unread(reply),
			tags: [tag],
			primary: tag.id,
		},
		{ session_id: secondPin, title: "Pin", pinned: true },
	]);
	const ids = (section) =>
		[
			...harness.container.querySelectorAll(
				`[data-chat-section="${section}"] [data-session-row-button]`,
			),
		].map((button) => button.dataset.sessionRowButton);
	const refresh = async (first, last) => {
		await act(async () => {
			harness.queryClient.setQueryData(FLEET_ASKS_QUERY_KEY, [
				{ ask_id: "q1", session_id: SESSION, status: first },
				{ ask_id: "q2", session_id: SESSION, status: last },
				{ ask_id: "q3", session_id: OTHER, status: last },
			]);
			// Wait for the observer batch that carries this fleet refresh to React.
			await new Promise((resolve) => notifyManager.schedule(resolve));
		});
		await settleFrames();
	};
	try {
		await refresh("open", "open");
		assert.deepEqual(ids("needs_you"), [SESSION, OTHER]);
		assert.deepEqual(ids("pinned"), [secondPin]);
		assert.deepEqual(ids("unread"), [reply]);
		assert.deepEqual(ids("running"), []);
		assert.deepEqual(
			[...harness.container.querySelectorAll("[data-chat-section]")].map(
				(node) => node.dataset.chatSection,
			),
			["needs_you", "pinned", "unread"],
		);
		assert.ok(
			harness.container.querySelector(
				`[data-chat-section="needs_you"] [data-session-row-button="${SESSION}"] [data-session-elevated-pin]`,
			),
			"elevated pinned row in Needs you draws the quiet 11px Pin cue",
		);
		assert.equal(
			harness.container.querySelectorAll("[data-unread-dot]").length,
			1,
		);
		assert.equal(
			harness.container.querySelectorAll(
				'[data-chat-section="needs_you"] .lucide-loader-circle',
			).length,
			2,
		);
		await refresh("answered", "open");
		await act(async () =>
			setChatSidebarView({ ...view, pins, tagsEnabled: true }),
		);
		assert.ok(
			harness.container.querySelector(
				'[data-chat-section="unread"] [data-chat-tag-group="work"]',
			),
		);
		assert.deepEqual(ids("needs_you"), [SESSION, OTHER]);
		assert.deepEqual(ids("unread"), [reply]);
		await act(async () =>
			setChatSidebarView({ ...view, groupBy: "tag", pins }),
		);
		assert.deepEqual(
			new Set(ids("tag")),
			new Set([SESSION, OTHER, reply, secondPin]),
		);
		assert.equal(
			harness.container.querySelector("[data-session-elevated-pin]"),
			null,
			"Tag-mode pinned rows do not wear data-session-elevated-pin",
		);
		assert.ok(
			harness.container.querySelector("[data-session-tag-pin]"),
			"Tag-mode pinned rows keep data-session-tag-pin",
		);
		assert.deepEqual(ids("needs_you"), []);
		assert.deepEqual(ids("unread"), []);
		// Hiding Needs you disables elevation gracefully without losing any row.
		await act(async () =>
			setChatSidebarView({ ...view, pins, hidden: ["needs_you"] }),
		);
		assert.deepEqual(ids("needs_you"), []);
		assert.deepEqual(ids("pinned"), pins);
		assert.deepEqual(ids("unread"), [OTHER, reply]);
		// Hiding both Needs you and Unread falls busy ask back to Running.
		await act(async () =>
			setChatSidebarView({ ...view, pins, hidden: ["needs_you", "unread"] }),
		);
		assert.deepEqual(ids("pinned"), pins);
		assert.deepEqual(ids("running"), [OTHER]);
		await act(async () => setChatSidebarView({ ...view, pins }));
		await refresh("answered", "timed_out");
		assert.deepEqual(ids("needs_you"), []);
		assert.deepEqual(ids("pinned"), pins);
		assert.deepEqual(ids("unread"), [reply]);
		assert.deepEqual(ids("running"), [OTHER]);
	} finally {
		await harness.unmount();
		globalThis.__ack = defaultAck;
		setChatSidebarView(view);
		globalThis.__sidebarFeatures = undefined;
	}
});

test("an inbox callout survives pinning and never invents a completion receipt", async () => {
	globalThis.__sidebarFeatures = { session_pins: 1, notifications: 1 };
	globalThis.__agentNotices = { [SESSION]: Date.now() };
	const pinned = { ...PILE[0], pinned: true, attention: undefined };
	const harness = await mount([
		pinned,
		{ ...PILE[1], attention: unread(OTHER, { human_unread: null }) },
	]);
	try {
		assert.ok(
			harness.container.querySelector(
				'[data-chat-section="pinned"] [data-session-row-button]',
			),
		);
		assert.ok(!harness.container.querySelector("[data-unread-dot]"));
		assert.equal(harness.control(), null);
		assert.equal(
			harness.container.querySelector('[data-chat-section="unread"]'),
			null,
		);
		globalThis.__agentNotices = {};
		await act(async () => store.setState({ sessions: [pinned] }));
		assert.equal(
			harness.container.querySelectorAll("[data-unread-dot]").length,
			0,
		);
	} finally {
		globalThis.__sidebarFeatures = undefined;
		globalThis.__agentNotices = undefined;
		await harness.unmount();
	}
});

test("hiding Unread restores dates while a pinned working failure keeps both cues", async () => {
	const { chatSidebarView: view, setChatSidebarView } = preferences.getState();
	globalThis.__sidebarFeatures = { session_pins: 1 };
	const now = Date.now();
	const reply = {
		sequence: 4,
		completion_token: TOKEN,
		anchor_id: "result-1",
		kind: "complete",
		at_ms: now,
	};
	const harness = await mount([
		{
			...PILE[0],
			pinned: true,
			status: BUSY,
			attention: unread(SESSION, {
				completion_token: "wake",
				revision: [5, 3],
				human_unread: { ...reply, kind: "error" },
			}),
		},
		{
			...PILE[1],
			updated_at: now / 1000,
			attention: unread(OTHER, { human_unread: reply }),
		},
	]);
	const section = (id) =>
		harness.container.querySelector(`[data-chat-section="${id}"]`);
	try {
		assert.ok(section("unread"));
		await act(async () => setChatSidebarView({ ...view, hidden: ["unread"] }));
		assert.equal(section("unread"), null);
		assert.ok(
			section("today").querySelector(
				`[data-session-row-button="${OTHER}"] [data-unread-dot]`,
			),
		);
		assert.ok(section("pinned").querySelector(".lucide-loader-circle"));
		assert.ok(section("pinned").querySelector("[data-unread-dot]"));
		assert.equal(
			harness.container.querySelectorAll("[data-session-row-button]").length,
			2,
		);
	} finally {
		await harness.unmount();
		setChatSidebarView(view);
		globalThis.__sidebarFeatures = undefined;
	}
});

test("a notice on an off-page pin still explains the catalogue read scope", async () => {
	globalThis.__sidebarFeatures = { session_pins: 1, notifications: 1 };
	globalThis.__agentNotices = { [OTHER]: Date.now() };
	store.setState({
		pinFacts: {
			[OTHER]: {
				pinned: true,
				title: "Held pin",
				updated_at: "2026-01-01T00:00:00Z",
			},
		},
	});
	const harness = await mount([PILE[0]]);
	try {
		assert.ok(
			!harness.container.querySelector(
				'[data-chat-section="pinned"] [data-unread-dot]',
			),
		);
		assert.equal(harness.control().textContent, "Mark all 1 read");
		assert.ok(
			harness.control().title.endsWith("Read agent updates in Notifications."),
		);
	} finally {
		await harness.unmount();
		store.setState({ pinFacts: {} });
		globalThis.__sidebarFeatures = undefined;
		globalThis.__agentNotices = undefined;
	}
});

test("a notice-only row opens Notifications without a dot or a completion write", async () => {
	globalThis.__sidebarFeatures = { notifications: 1 };
	globalThis.__agentNotices = { [SESSION]: Date.now() };
	const navigations = [];
	globalThis.__sidebarNavigate = (path) => navigations.push(path);
	serve({ read: [], unknown: [], superseded: [] });
	const harness = await mount([{ ...PILE[0], attention: undefined }]);
	try {
		// Bulk can retire the sidebar promotion, but there is still no reply to acknowledge.
		assert.equal(harness.control().textContent, "Mark all 1 read");
		const button = harness.container.querySelector(
			`[data-session-row-button="${SESSION}"]`,
		);
		assert.ok(!button.querySelector("[data-unread-dot]"));
		assert.doesNotMatch(button.textContent, /, unread/);
		const description = button
			.getAttribute("aria-describedby")
			.split(" ")
			.map((id) => document.getElementById(id)?.textContent)
			.join(" ");
		assert.match(description, /Read agent updates in Notifications\./);
		const tip = await flyoutLines(button, PILE[0].title);
		assert.match(tip?.join(" "), /Read agent updates in Notifications\./);
		await act(async () => {
			button.focus();
			button.dispatchEvent(
				new DOM.window.KeyboardEvent("keydown", {
					key: "F10",
					shiftKey: true,
					bubbles: true,
				}),
			);
		});
		const items = [...document.querySelectorAll('[role="menuitem"]')];
		assert.ok(!items.some((item) => item.textContent.includes("Mark as read")));
		const updates = items.find((item) =>
			item.textContent.includes("Open in Notifications"),
		);
		assert.ok(updates, items.map((item) => item.textContent).join(" | "));
		await harness.click(updates);
		assert.deepEqual(navigations, [`/notifications?from=${SESSION}`]);
		assert.equal(
			requests.filter(
				({ op }) => op === "sessions.seen" || op === "attention.seen",
			).length,
			0,
		);
	} finally {
		globalThis.__sidebarFeatures = undefined;
		globalThis.__agentNotices = undefined;
		globalThis.__sidebarNavigate = undefined;
		globalThis.__ack = defaultAck;
		await harness.unmount();
	}
});

test("a local notice and a running peer reply clear together without a local receipt or an Inbox write", async () => {
	globalThis.__sidebarFeatures = { notifications: 1 };
	globalThis.__agentNotices = { [SESSION]: 211 };
	const peer = unread(OTHER, { completion_token: "wake", revision: [5, 3] });
	const rows = [
		{ ...PILE[0], updated_at: Date.now() / 1000, attention: undefined },
		{ ...PILE[1], locality: "remote", status: BUSY, attention: peer },
	];
	const writes = [];
	globalThis.__ack = async (request) => {
		if (request.op === "sessions.list")
			return {
				sessions: rows.map((row) => ({
					...row,
					id: row.session_id,
					name: row.title,
					mtime: row.updated_at,
					live_state: "attached",
				})),
			};
		if (request.op === "asks.list") return { asks: [] };
		writes.push(request);
		if (request.op === "sessions.seen")
			return { ...peer, human_unread: null, revision: [5, 4] };
		return { read: [], superseded: [], unknown: [OTHER] };
	};
	const harness = await mount(rows);
	const section = (id) =>
		harness.container
			.querySelector(`[data-session-row-button="${id}"]`)
			.closest("[data-chat-section]").dataset.chatSection;
	try {
		assert.equal(section(SESSION), "unread");
		assert.equal(section(OTHER), "running");
		assert.equal(harness.control().textContent, "Mark all 2 read");
		toastCalls.warnings.length = 0;
		await harness.click(harness.control());
		assert.deepEqual(writes, [
			{
				op: "sessions.seen",
				sessionId: OTHER,
				completionToken: TOKEN,
				human: true,
			},
		]);
		assert.equal(section(SESSION), "today");
		assert.equal(section(OTHER), "running");
		assert.equal(harness.control(), null);
		assert.equal(harness.container.querySelector("[data-unread-dot]"), null);
		assert.deepEqual(toastCalls.warnings, []);
		assert.ok(store.getState().visitedCallouts.bySession.get(SESSION).has(211));
		// An unseen revision at the same timestamp promotes the chat again.
		globalThis.__noticeItems = [
			{
				source: "notify",
				id: "update",
				revision: 2,
				session: { id: SESSION },
				updated_at: 211,
				priority: "normal",
			},
		];
		await act(async () =>
			store.setState({ sessions: [...store.getState().sessions] }),
		);
		assert.equal(section(SESSION), "unread");
		assert.equal(harness.control().textContent, "Mark all 1 read");
		await harness.click(harness.control());
		assert.equal(section(SESSION), "today");
		assert.equal(writes.length, 1);
	} finally {
		await harness.unmount();
		store.setState({ visitedCallouts: null });
		globalThis.__sidebarFeatures = undefined;
		globalThis.__agentNotices = undefined;
		globalThis.__noticeItems = undefined;
		globalThis.__ack = defaultAck;
	}
});

test("the default sidebar spells out a cross-section action, not a count beside Unread", async () => {
	globalThis.__sidebarFeatures = { notifications: 1, session_pins: 1 };
	globalThis.__agentNotices = { [SESSION]: Date.now() };
	// Four results and one notice in Unread, three more results in Pinned.
	const reply = {
		sequence: 4,
		at_ms: Date.now(),
		completion_token: TOKEN,
		anchor_id: "result-1",
		kind: "complete",
	};
	const rows = Array.from({ length: 7 }, (_, index) => {
		const id = (index + 1).toString(16).padStart(12, "0");
		return {
			...PILE[1],
			session_id: id,
			pinned: index >= 4,
			attention: unread(id, { human_unread: reply }),
		};
	});
	const harness = await mount([{ ...PILE[0], attention: undefined }, ...rows]);
	try {
		const control = harness.control();
		const section = control.closest('[data-chat-section="unread"]');
		assert.equal(
			section.querySelectorAll("[data-session-row-button]").length,
			5,
		);
		// At the 260px default, spell out the action. Below its threshold
		// shed to the icon, never a bare 8 that could be a section count.
		const label = control.querySelector("span.truncate");
		assert.equal(label.textContent, "Mark all 8 read");
		assert.ok(label.className.includes("@max-[200px]/chatheading:sr-only"));
		assert.equal(control.textContent, label.textContent);
		assert.equal(control.getAttribute("aria-label"), null);
	} finally {
		globalThis.__sidebarFeatures = undefined;
		globalThis.__agentNotices = undefined;
		await harness.unmount();
	}
});

test("mixed replies and notices count promoted chats but leave the Inbox alone", async () => {
	globalThis.__sidebarFeatures = { notifications: 1 };
	globalThis.__agentNotices = { [SESSION]: Date.now() };
	const rows = Array.from({ length: 12 }, (_, index) => {
		const id = (index + 1).toString(16).padStart(12, "0");
		return { ...PILE[1], session_id: id, attention: unread(id) };
	});
	serve({
		read: rows.map(({ attention }) => ({
			...attention,
			human_unread: null,
			unseen: false,
			revision: [4, 4],
		})),
		unknown: [],
		superseded: [],
	});
	const harness = await mount([{ ...PILE[0], attention: undefined }, ...rows]);
	try {
		const control = harness.control();
		assert.equal(control.textContent, "Mark all 13 read");
		assert.match(control.title, /Read agent updates in Notifications\./);
		assert.equal(
			control.getAttribute("aria-description"),
			"Read agent updates in Notifications.",
		);
		registerCatalogue(
			"ru",
			JSON.parse(
				await readFile(
					new URL(
						"../src/i18n/catalogues/ru/ui.chat.sidebar.json",
						import.meta.url,
					),
					"utf8",
				),
			),
		);
		await act(async () => setLocale("ru"));
		const label = control.querySelector("span.truncate");
		assert.equal(label.textContent, "Отметить прочитанными: 13");
		assert.ok(label.className.includes("@max-[268px]/chatheading:sr-only"));
		assert.equal(control.textContent, label.textContent);
		assert.ok(control.className.includes("max-w-[calc(100cqi-74px)]"));
		await act(async () => setLocale("en"));
		await harness.click(control);
		const sent = requests.find(({ op }) => op === "attention.seen");
		assert.equal(sent.items.length, 12);
		assert.ok(store.getState().visitedCallouts.bySession.has(SESSION));
		assert.ok(!harness.container.querySelector('[data-chat-section="unread"]'));
		assert.ok(!sent.items.some(({ sessionId }) => sessionId === SESSION));
		assert.equal(harness.control(), null);
		assert.ok(!harness.container.querySelector("[data-unread-dot]"));
	} finally {
		await act(async () => setLocale("en"));
		store.setState({ visitedCallouts: null });
		globalThis.__sidebarFeatures = undefined;
		globalThis.__agentNotices = undefined;
		globalThis.__ack = defaultAck;
		await harness.unmount();
	}
});

test("a full-page promotion retains both the hovered tail and keyboard target through a clamped refresh", async () => {
	const now = Date.now();
	const rows = Array.from({ length: 12 }, (_, i) => ({
		session_id: (i + 1).toString(16).padStart(12, "0"),
		title: `Row ${i}`,
		updated_at: now / 1000 - i,
	}));
	const harness = await mount(rows);
	try {
		const list = harness.container.querySelector(
			'[data-sidebar-region="scroller"]',
		);
		const button = (i) =>
			list.querySelector(`[data-session-row-button="${rows[i].session_id}"]`);
		const hovered = button(9);
		const focused = button(8);
		assert.ok(hovered && focused && !button(10));
		let top = 180;
		let scroll = 80;
		Object.defineProperties(list, {
			clientHeight: { value: 160 },
			scrollTop: {
				get: () => scroll,
				set: (value) => {
					scroll = Math.min(
						value,
						80 +
							(Number.parseFloat(
								list.style.getPropertyValue("--chat-anchor-space"),
							) || 0),
					);
				},
			},
		});
		hovered.getBoundingClientRect = () => ({
			top: top - scroll,
			bottom: top - scroll + 32,
			height: 32,
		});
		await act(async () => focused.focus());
		hovered.dispatchEvent(
			new DOM.window.MouseEvent("pointermove", { bubbles: true }),
		);
		top += 44;
		globalThis.__agentNotices = {
			[rows[10].session_id]: now,
			[rows[11].session_id]: now,
		};
		await act(async () => store.setState({ sessions: [...rows] }));
		assert.equal(button(9), hovered);
		assert.equal(document.activeElement, focused);
		assert.equal(button(8), focused);
		assert.equal(list.querySelectorAll("[data-session-row-button]").length, 12);
		assert.equal(hovered.getBoundingClientRect().top, 100);
		assert.equal(list.style.getPropertyValue("--chat-anchor-space"), "44px");
		list.dispatchEvent(new DOM.window.WheelEvent("wheel", { bubbles: true }));
		assert.equal(list.style.getPropertyValue("--chat-anchor-space"), "");
	} finally {
		globalThis.__agentNotices = undefined;
		await harness.unmount();
	}
});

test("a stationary pointer holds a live row across an incidental refile", async () => {
	const harness = await mount([PILE[0], { ...PILE[1], status: BUSY }]);
	try {
		const list = harness.container.querySelector(
			'[data-sidebar-region="scroller"]',
		);
		const button = harness.container.querySelector(
			`[data-session-row-button="${OTHER}"]`,
		);
		let top = 140;
		button.getBoundingClientRect = () => ({
			top: top - list.scrollTop,
			bottom: top - list.scrollTop + 32,
			height: 32,
		});
		list.scrollTop = 70;
		button.dispatchEvent(
			new DOM.window.MouseEvent("pointermove", { bubbles: true }),
		);
		top -= 32;
		await act(async () =>
			store
				.getState()
				.applyAttention(
					SESSION,
					unread(SESSION, { unseen: false, revision: [4, 4] }),
				),
		);
		assert.equal(button.getBoundingClientRect().top, 70);
		assert.equal(list.scrollTop, 38);
	} finally {
		await harness.unmount();
	}
});

test("Unread precedes Running and focus follows a direct reply into Today", async () => {
	const now = Date.now();
	const reply = {
		sequence: 4,
		at_ms: now,
		completion_token: TOKEN,
		anchor_id: "result-1",
		kind: "complete",
	};
	const direct = {
		...PILE[0],
		updated_at: now / 1000,
		attention: unread(SESSION, { human_unread: reply }),
	};
	const busy = {
		...PILE[1],
		status: BUSY,
		attention: unread(OTHER, { human_unread: reply }),
	};
	const idle = {
		...PILE[1],
		session_id: "444444444444",
		updated_at: now / 1000,
		attention: unread("444444444444", { human_unread: null }),
	};
	const rows = [busy, idle, direct];
	const harness = await mount(rows);
	const sections = () =>
		[...harness.container.querySelectorAll("[data-chat-section]")].map(
			(el) => el.dataset.chatSection,
		);
	const button = () =>
		harness.container.querySelector(`[data-session-row-button="${SESSION}"]`);
	try {
		assert.deepEqual(sections(), ["unread", "running", "today"]);
		assert.equal(
			harness.container.querySelectorAll("[data-unread-dot]").length,
			2,
		);
		assert.equal(
			harness.container.querySelectorAll("[data-session-row-button]").length,
			3,
		);
		assert.ok(
			harness.container.querySelector(
				'[data-chat-section="running"] .lucide-loader-circle',
			),
		);
		const previous = button();
		previous.focus();
		await act(async () =>
			store.getState().applyAttention(
				SESSION,
				unread(SESSION, {
					human_unread: null,
					unseen: false,
					revision: [4, 4],
				}),
			),
		);
		assert.deepEqual(sections(), ["running", "today"]);
		assert.ok(
			button() !== previous && document.activeElement === button(),
			"the new row keeps keyboard focus",
		);
		assert.equal(button().tabIndex, 0);
		assert.equal(
			harness.container.querySelectorAll("[data-unread-dot]").length,
			1,
		);
	} finally {
		await harness.unmount();
	}
});

test("the control is a stop in the ↑/↓ walk, before the section's first row", async () => {
	/*
	 * THE CONTRACT IS ABOUT THE WALK, NOT ABOUT A COUNT. The tight form this
	 * replaces (`indexOf(control) === 0`) measured the stops OTHER regions of the
	 * sidebar put in front of the list: it fails on plain `origin/main` (control
	 * at 5), and the same count moved under our own section-header work - each
	 * time reading as a failure of this control rather than of the layout above
	 * it. What the finding (agent review R2, UX round 1 U2) is about: the control
	 * IS a stop in the ↑/↓ walk, and it precedes the section's own first
	 * conversation row, which one ArrowDown from it lands on. Presence plus
	 * order, so a walk re-based around the control fails HERE by name while a
	 * stop added elsewhere in the sidebar cannot.
	 *
	 * OPEN QUESTION, RECORDED RATHER THAN ACTED ON: whether the entity
	 * disclosures above the list - which are what puts the control at 2 rather
	 * than at 0 today - belong in this ring at all (they are destinations, not
	 * chat rows). Moving them is a walk-wide decision with its own review to
	 * run, so it is recorded and not taken here.
	 */
	const harness = await mount(PILE);
	try {
		assert.ok(harness.sectionLabelRow(), "the section label is missing");
		const ring = harness.ring();
		const control = harness.control();
		const controlIndex = ring.indexOf(control);
		assert.ok(
			controlIndex >= 0,
			`the control is not a stop in the ↑/↓ walk at all - it carries no \`data-chat-row\`, so no arrow press can land on it. The ring was ${describeRing(ring)}`,
		);
		const firstRow = harness.sectionFirstRow();
		assert.ok(
			firstRow,
			"the ring holds no conversation row in the control's own section, so the walk below proves nothing",
		);
		const firstRowIndex = ring.indexOf(firstRow);
		assert.ok(
			controlIndex < firstRowIndex,
			`the control does not precede its section's first row (control at ${controlIndex}, first row at ${firstRowIndex}). The ring was ${describeRing(ring)}`,
		);
		// And ArrowDown really moves there rather than only the DOM order saying so.
		control.focus();
		await harness.press("ArrowDown");
		assert.equal(
			document.activeElement,
			firstRow,
			"ArrowDown from the control did not reach the first conversation row",
		);
	} finally {
		await harness.unmount();
	}
});

test("the control keeps focus and its ring stop for the whole request", async () => {
	/*
	 * UX round 1 (U2) measured the defect this pins: with `disabled` on the button,
	 * pressing Enter blurred it to `<body>` for the length of the request and the
	 * next Tab restarted from the top of the panel. The shipped control is
	 * `aria-disabled` with an ignored re-entry instead, so focus never moves and the
	 * ring is never shorter than the DOM being walked.
	 */
	const harness = await mount(PILE);
	let resolveAck;
	let heldAck;
	try {
		globalThis.__ack = (request) => {
			requests.push(request);
			heldAck = new Promise((resolve) => {
				resolveAck = resolve;
			});
			held = heldAck;
			return heldAck;
		};
		requests = [];
		const control = harness.control();
		control.focus();
		await harness.click(control);
		assert.equal(
			document.activeElement,
			harness.control(),
			"focus left the control while the request was open",
		);
		assert.equal(
			harness.control()?.getAttribute("aria-disabled"),
			"true",
			"the in-flight control does not announce itself as unavailable",
		);
		assert.equal(
			harness.control()?.hasAttribute("disabled"),
			false,
			"`disabled` would blur the focused control and leave the ring a stop short",
		);
		assert.ok(
			harness.ring().includes(harness.control()),
			"the control is not a ring stop while the request is open",
		);
		assert.equal(requests.length, 1, "the click did not send the batch");
		// A second activation while the promise is open is ignored rather than
		// queued: one gesture, one request.
		await harness.click(harness.control());
		assert.equal(requests.length, 1, "a re-entry sent a second request");
		await act(async () => {
			resolveAck({ read: [], superseded: [SESSION, OTHER], unknown: [] });
			/*
			 * The held transport is one-shot. Restore a resolving responder before its
			 * completion can trigger a coalesced catalogue read, so that read cannot join
			 * another never-resolving copy of this mock.
			 */
			globalThis.__ack = defaultAck;
			await heldAck;
		});
		assert.equal(
			store.getState().sessions.filter((row) => row.attention?.unseen).length,
			2,
			"the refused batch cleared marks",
		);
	} finally {
		// Also release the one-shot request if an assertion failed before its normal completion.
		globalThis.__ack = defaultAck;
		if (resolveAck && heldAck) {
			resolveAck({ read: [], superseded: [], unknown: [] });
			await heldAck;
		}
		held = null;
		await harness.unmount();
	}
});

test("clearing the last mark hands focus to the list, not to <body>", async () => {
	/*
	 * The other half of U2: when the count reaches zero the control unmounts, and a
	 * focused element that unmounts drops focus to `<body>` — the next Tab then
	 * restarts at the top of the document, outside the list. The reader who just
	 * cleared the pile is handed to the list's first row instead, which is the stop
	 * the control sat in front of.
	 */
	const harness = await mount(PILE);
	try {
		serve({
			read: PILE.map((row) => ({
				...unread(row.session_id),
				human_unread: null,
				unseen: false,
				revision: [4, 4],
			})),
			superseded: [],
			unknown: [],
		});
		// Clearing Unread can remove the entire section. Its first conversation
		// remounts under a date; compare identities, not detached React nodes.
		const firstRow = harness.sectionFirstRow();
		assert.ok(firstRow, "the list's first conversation row is missing");
		const control = harness.control();
		control.focus();
		const before = sonnerToast.getHistory().length;
		await harness.click(control);
		assert.equal(
			sonnerToast.getHistory().length,
			before,
			"the cleared badges need no toast",
		);
		// The receipt is applied synchronously enough that the control is already
		// gone; the effect that moves focus runs on the commit that removes it.
		assert.equal(
			harness.control(),
			null,
			"the control is still rendered with nothing left to clear",
		);
		const firstVisible = harness.container.querySelector(
			'[data-sidebar-region="chats"] [data-session-row-button]',
		);
		assert.ok(
			firstVisible && document.activeElement === firstVisible,
			"focus did not land on the list's first live row",
		);
		assert.equal(
			firstVisible.dataset.sessionRowButton,
			firstRow.dataset.sessionRowButton,
		);
		assert.equal(
			harness.container.querySelector('[data-chat-section="unread"]'),
			null,
		);
	} finally {
		await harness.unmount();
	}
});

test("a foreground refusal reads as a refusal, not as an unreachable backend", async () => {
	/*
	 * QA round 1 (Q2), measured in the built app: a click from a window main will
	 * not accept — the operator's own rule, and the reason that pass could not
	 * click this control at all — came back to the reader as "Desktop controls
	 * could not reach the backend process." That is a false sentence about a
	 * backend that was answering, and it names the wrong next move: there is
	 * nothing to retry, the window is what has to come forward.
	 *
	 * The chain driven here is the app's, with only the preload bridge standing in
	 * for Electron's: a rejection carrying main's refusal (wrapped the way Electron
	 * wraps it, so the classifier is handed the shape it really meets) → the
	 * shipped transport's classification → the shipped control's receipt → the
	 * app's own toast container, read off the DOM. The transport step is the REAL
	 * one under a second name (`realDesktopResult`), because the stub the other
	 * cases use would answer with an error the app never produced — and therefore
	 * would not test the classification at all.
	 *
	 * The second half of the case is what makes the first half mean something: a
	 * genuine transport failure still reads as one, so the two are distinguishable
	 * rather than one sentence having replaced the other.
	 */
	const harness = await mount(PILE);
	const toastHost = document.createElement("div");
	document.body.append(toastHost);
	const toastRoot = createRoot(toastHost);
	await act(async () => {
		toastRoot.render(React.createElement(ThemedToastContainer));
	});
	/** Every sentence on screen, so the assertion does not depend on the DOM
	 *  shape sonner happens to use. */
	const notices = () => document.body.textContent ?? "";
	try {
		globalThis.__ack = (request) => realDesktopResult(request);
		/*
		 * Only the RECEIPT is refused, so the sidebar keeps the populated state the
		 * control lives in: a stub that refused everything would photograph this
		 * case's copy over the catalogue read's own error panel instead.
		 */
		window.api = {
			desktop: {
				request: (request) =>
					request.op === "attention.seen"
						? Promise.reject(
								new Error(
									`Error invoking remote method 'desktop-request': Error: ${DESKTOP_FOREGROUND_REQUIRED_MESSAGE}`,
								),
							)
						: Promise.resolve({
								status: 200,
								body: { result: { sessions: PILE, truncated: false } },
							}),
			},
		};
		await harness.click(harness.control());
		assert.match(notices(), /foreground/, "the refusal was not named");
		assert.doesNotMatch(
			notices(),
			/could not reach the backend process/,
			"a reachable backend was reported as unreachable",
		);
		assert.equal(
			store.getState().sessions.filter((row) => row.attention?.unseen).length,
			PILE.length,
			"a refused batch cleared marks",
		);

		// The distinction, on the same control: a real transport failure keeps the
		// sentence that is true of it, so the refusal's copy did not simply replace
		// this one.
		window.api = {
			desktop: {
				request: (request) =>
					request.op === "attention.seen"
						? Promise.reject(
								new Error(
									"Error invoking remote method 'desktop-request': Error: net::ERR_CONNECTION_REFUSED",
								),
							)
						: Promise.resolve({
								status: 200,
								body: { result: { sessions: PILE, truncated: false } },
							}),
			},
		};
		await harness.click(harness.control());
		assert.match(
			notices(),
			/could not reach the backend process/,
			"a transport failure lost its own sentence",
		);
	} finally {
		await act(async () => toastRoot.unmount());
		toastHost.remove();
		await harness.unmount();
	}
});

test("the row tooltip's `, unread` tail follows the mark the row draws, not `unseen`", async () => {
	/*
	 * THE THIRD VISIBLE SURFACE: the row's own flyout. It was a native `title`
	 * attribute when this test was written and the row-space change deleted that
	 * attribute (design D7), so the read now opens the app's tooltip - see
	 * `flyoutLines` - and the tail it composes is unchanged: `chat-sidebar.tsx`
	 * derives it from `unreadMarkKind`, so a row that is busy or parked on a gate —
	 * carrying `unseen` and a token, with nothing drawn — must not claim ", unread".
	 * That is a REMOVAL of copy from the channel the operator's own report reaches by
	 * hovering, which is exactly the kind of edit a reviewer should be able to run
	 * rather than take on trust (design D2).
	 *
	 * One roster, three rows, the same attention state, differing only in the derived
	 * pair the backend published: the pair is what decides, so the mark row and the
	 * two no-mark rows are asserted together.
	 */
	const NESTED = "c3d4e5f6a7b8";
	/*
	 * THE ROSTER IS STAGED THROUGH THE APP'S OWN READ as well as the store. The
	 * sidebar issues a `sessions.list` on mount, and the stub answers EVERY op with
	 * the bulk receipt by default — so a case that only calls `mount` gets its roster
	 * REPLACED by one junk row (measured: `session_id null`, `title null`) before a
	 * title can be read. Answering the read with the same rows is what every other
	 * case here that reads rendered row text does.
	 */
	const rows = [
		{
			session_id: SESSION,
			title: "Reconcile the supplier ledger",
			active: true,
			status: COMPLETE,
			attention: unread(SESSION),
		},
		{
			session_id: OTHER,
			title: "Quarterly revenue model",
			active: true,
			status: BUSY,
			attention: unread(OTHER, { human_unread: undefined }),
		},
		{
			session_id: NESTED,
			title: "Migrate the deploy script",
			active: true,
			status: APPROVAL,
			attention: unread(NESTED, { human_unread: null }),
		},
	];
	globalThis.__ack = (request) =>
		request.op === "sessions.list"
			? Promise.resolve({
					status: 200,
					body: { result: { sessions: rows, truncated: false } },
				})
			: Promise.resolve({ read: [], superseded: [], unknown: [] });
	const harness = await mount(rows);
	try {
		const titleOf = async (name) =>
			(
				await flyoutLines(
					harness.ring().find((row) => row.textContent?.includes(name)),
					name,
				)
			)?.join(" | ") ?? null;
		// The mark: the level is named, because the row is drawing it.
		assert.equal(
			await titleOf("Reconcile the supplier ledger"),
			"Reconcile the supplier ledger | Unseen completion, unread",
		);
		// The spinner and the gate: `unseen` is true on both, and neither says it.
		assert.equal(
			await titleOf("Quarterly revenue model"),
			"Quarterly revenue model | Working",
		);
		assert.equal(
			await titleOf("Migrate the deploy script"),
			"Migrate the deploy script | Approval needed",
		);
	} finally {
		await harness.unmount();
	}
});

/*
 * THE STORE'S OWN ERROR VALUE, which is where the daemon's prose used to become
 * this app's diagnosis (review round 2 U1/D14, and round 3's note that the fix was
 * credited to a test that does not cover it).
 *
 * The window measured in the built app was 18.3 s, and its shape was: a re-pair
 * replaces the daemon, the app's catalogue read is refused with the NEW daemon's
 * 503 prose, and the sidebar and the pane render the stored `error` verbatim. So
 * the assertion is on the VALUE the store stores - not on a frame, and not on the
 * transport in isolation.
 */
test("the store composes the refusal's own sentence instead of storing the server's", async () => {
	try {
		const prose =
			"Desktop controls require a backend started by the desktop app.";
		window.api = {
			desktop: {
				/*
				 * A DesktopControlError, because that is what the transport throws for a
				 * refusal: the store keeps the message of anything else (its own "Unknown
				 * session." is not a refusal), so a plain Error here would test the wrong
				 * branch.
				 */
				request: () => Promise.reject(new DesktopControlError(503, prose)),
			},
		};
		await store.getState().fetchSessions({ silent: true });
		const stored = store.getState().error;
		assert.ok(stored, "a refused catalogue read must store an error");
		assert.doesNotMatch(
			String(stored),
			/started by the desktop app/,
			"the server's own sentence about itself is not this app's diagnosis",
		);
		assert.doesNotMatch(String(stored), /503|request failed/);
		/*
		 * THE OTHER HALF LIVES IN `session-switch`, and deliberately: a rejection at
		 * the BRIDGE is turned into a transport error by the client before the store
		 * ever sees it, so a domain error cannot be produced from here. What proves
		 * the distinction is the pair of suites together - a `DesktopControlError`
		 * composed into our sentence here, and a domain error keeping its own
		 * ("Unknown session.") in `session-switch`'s three cases, which failed when
		 * `storeErrorMessage` was not there.
		 */
	} finally {
		window.api = undefined;
	}
});

test("a not-answering row's remedy is reachable by focus, and only on that row", async () => {
	const SILENT = "d4e5f6a7b8c9";
	const FAILED = "e5f6a7b8c9d0";
	/*
	 * THE ROW'S TITLE IS NAMED ONCE, and both readers below ask for the same thing the
	 * fixture declares. The tooltip helper matches on `textContent.includes(title)`, so a
	 * second copy of the literal turns a fixture rename into a null-versus-regex
	 * assertion failure after the helper's ~2 s bound - the symptom, not the rename.
	 */
	const SILENT_TITLE = "Quiet owner (stale beat)";
	const rows = [
		{
			session_id: SILENT,
			title: SILENT_TITLE,
			active: true,
			status: {
				code: "wedged",
				label: "Not answering · process alive (last heartbeat 4m ago)",
			},
		},
		{
			session_id: FAILED,
			title: "Failed turn",
			active: true,
			status: { code: "error", label: "Failed" },
		},
	];
	/*
	 * Staged through the app's own read as well as the store: the sidebar issues
	 * `sessions.list` on mount and the stub answers every other op with the bulk
	 * receipt, so a case that only calls `mount` gets its roster replaced by one
	 * junk row before an attribute can be read.
	 */
	globalThis.__ack = (request) =>
		request.op === "sessions.list"
			? Promise.resolve({
					status: 200,
					body: { result: { sessions: rows, truncated: false } },
				})
			: Promise.resolve({ read: [], superseded: [], unknown: [] });
	const harness = await mount(rows);
	try {
		const row = (name) =>
			harness.ring().find((element) => element.textContent?.includes(name));
		const silent = row(SILENT_TITLE);
		const failed = row("Failed turn");
		assert.ok(silent, "the not-answering row did not render");
		assert.ok(failed, "the failed row did not render");
		// The pointer channel: the composed flyout ends with the clause, so the row
		// itself still carries it where a pointer lands.
		assert.match(
			(await flyoutLines(silent, SILENT_TITLE))?.at(-1) ?? "",
			/· \/stop if it stays silent\.$/,
		);
		// The keyboard channel: the row POINTS at the sentence, which is what
		// makes it announced on focus when the name is read.
		const id = silent.getAttribute("aria-describedby");
		assert.ok(id, "the not-answering row points at no remedy");
		const clause = document.getElementById(id);
		assert.ok(
			clause,
			`aria-describedby names "${id}", which rendered nothing — a description that resolves to nothing is worse than none`,
		);
		assert.equal(clause.textContent, "/stop if it stays silent.");
		assert.ok(
			clause.textContent && !clause.textContent.includes("·"),
			"the description kept the tooltip's separator, which is read aloud as punctuation",
		);
		/*
		 * AND THE TARGET IS OUTSIDE THE ROW, which is the half that decides whether the
		 * clause is ALSO in the accessible name (review round 2's MAJOR 2, measured in
		 * Chromium's tree by all four roles). A button takes its name from its contents,
		 * so an `sr-only` span inside it is collected into the name as well as pointed at
		 * by the description — the reader heard the advice twice, and the name stopped
		 * being the state's sentence. This harness has no accessibility tree, so it
		 * asserts the STRUCTURAL fact the property rests on rather than the property:
		 * the named element is not a descendant of the named element's owner. The tree
		 * reading itself is in the round's evidence, and `directory-indicator.tsx` places
		 * its own sentence the same way.
		 */
		assert.equal(
			silent.querySelector(`#${id}`),
			null,
			"the remedy is inside the row button, so name-from-content collects it into the accessible name as well",
		);
		assert.ok(
			silent.parentElement?.querySelector(`#${id}`),
			"the remedy is not beside the row either — `aria-describedby` resolves by id, so it has to render somewhere",
		);
		// The control: the state next door offers no stop.
		assert.equal(failed.getAttribute("aria-describedby"), null);
		assert.doesNotMatch(failed.getAttribute("title") ?? "", /\/stop/);
	} finally {
		globalThis.__ack = undefined;
		await harness.unmount();
	}
});

test("the give-up sentence is this app's own, keyed on the class of refusal", () => {
	/*
	 * DESIGN ROUND 1's D1 (UX round 2's U3 reached the same defect from the code
	 * path), asserted at the composer rather than in a frame - this is the half a
	 * frame cannot check, because a frame shows one arm and this is the rule all of
	 * them follow.
	 *
	 * The sentence used to open with the refusal painted verbatim through
	 * `userFacingMessage`, and the refusal is the store ladder's copy, written for
	 * whichever caller the store serves: the contention arm ends "Try again in a
	 * moment", and the full-volume arm is an instruction about a volume (the receipt
	 * route composes its own, `receipts_refusal` in the sibling's
	 * `desktop_sessions.py`) beside this app's own instruction. Rendered: two
	 * instructions per toast, up to 248 characters and six lines.
	 *
	 * WHAT REPLACES IT SAYS WHICH CLASS OF REFUSAL THE APP MET, and the classes are
	 * the transport's - not the prose's (agent review round 3, MAJOR 1). The
	 * refusals below are the BACKEND's own recorded literals for the store arms
	 * (`scripts/store-refusal-copy.mjs` pins the send path's, which is the same
	 * classifier the receipt route keys on) and the app's OWN sentences for the two
	 * arms where no store was reached: a dead preload bridge and a backend that has
	 * no `sessions.seen` both raise a `DesktopControlError` of the same shape, and
	 * filing either as a store refusal made this panel state a cause it never met.
	 */
	const sentence = (reason) =>
		readAckNoticeSentence({
			sessionId: SESSION,
			kind: "unsettled",
			revision: 1,
			reason,
		});
	const busy = sentence(
		new DesktopControlError(
			503,
			"Read state is busy right now, so nothing was written. Try again in a moment.",
			undefined,
			"store_busy",
		),
	);
	const outOfSpace = sentence(
		new DesktopControlError(
			507,
			"This computer is out of disk space, so nothing was written. Free some space on the volume holding /Users/example/Library/Application Support/local-operator, then try again.",
			undefined,
			"store_out_of_space",
		),
	);
	const unavailable = sentence(
		new DesktopControlError(
			500,
			"The session store could not be read or written.",
			undefined,
			"store_unavailable",
		),
	);
	// THE TRANSPORT'S OWN REFUSALS, with no store code and no store reached. Both
	// shapes are the app's own copy, taken from the sites that raise them
	// (`desktop-api.ts`): the IPC/fetch/deadline arm carries no status, and an
	// incompatible backend carries one.
	const unreachable = sentence(
		new DesktopControlError(
			null,
			"Desktop controls could not reach the backend process.",
		),
	);
	const incompatible = sentence(
		new DesktopControlError(
			400,
			"Desktop controls need a compatible backend connection.",
		),
	);
	// The hook's own arm: a 200 whose body did not settle the completion reaches
	// `unresolved` with a reason no transport produced.
	const unreported = sentence(
		new Error("answer did not settle the rendered completion"),
	);
	/*
	 * THE QUIET CLASS (operator report, 2026-10-05). Its sentence is never what a
	 * toast says on a live path - the loop publishes the class as the `remote`
	 * KIND, and the sidebar's announcement arm speaks for `unsettled` alone - but
	 * the table is total by design, so the words exist and this pins them: the
	 * rollout's own two facts (where the mark lives, what clears it), never the
	 * unreachable arm's failure composition, and never the refusal's prose.
	 */
	const remoteSkew = sentence(
		new DesktopControlError(
			409,
			"The unread mark for abcdef123456 lives on cloud-node-1, and it could not be cleared there right now: cloud-node-1 runs an older build, and the mark clears when that device updates.",
			undefined,
			"session_is_remote",
			undefined,
			{ code: "session_is_remote", cause: "owner_build_behind" },
		),
	);
	assert.equal(
		busy,
		"The read state is busy, so the unread mark was not cleared. Click the chat to try again.",
	);
	assert.equal(
		outOfSpace,
		"The read state could not be written, so the unread mark was not cleared. Click the chat to try again.",
	);
	assert.equal(unavailable, outOfSpace);
	assert.equal(
		unreachable,
		"Desktop controls could not reach the backend process. The unread mark was not cleared. Click the chat to try again.",
	);
	assert.equal(
		incompatible,
		"Desktop controls need a compatible backend connection. The unread mark was not cleared. Click the chat to try again.",
	);
	assert.equal(
		unreported,
		"The unread mark was not cleared. Click the chat to try again.",
	);
	assert.equal(
		remoteSkew,
		"The unread mark lives on another device. It clears when that device updates.",
	);
	assert.doesNotMatch(
		remoteSkew,
		/try again/i,
		"the quiet class offered a remedy that is not the reader's",
	);
	assert.doesNotMatch(
		remoteSkew,
		/not cleared|older build|not an operation/i,
		"the quiet class echoed the refusal's prose",
	);
	/*
	 * THE RULE MAJOR 1 FILED: a refusal the store never saw may not be drawn as the
	 * store refusing. This is the assertion that fails on the classification that
	 * gated `refused` on "not `store_busy`" - the transport raises both of these by
	 * construction, and a stalled backend or an old one ends in that toast with the
	 * unread completion's mark still on the row.
	 */
	for (const one of [unreachable, incompatible]) {
		assert.doesNotMatch(
			one,
			/read state could not be written/i,
			`a refusal the store never saw was drawn as the store refusing: ${one}`,
		);
	}
	/*
	 * And the properties every arm shares: ONE instruction, the state named once,
	 * and not one word of the store ladder's copy - which is what the store arms and
	 * the unreported arm must also be free of, including the word "backend", since
	 * none of them can see one.
	 */
	for (const one of [busy, outOfSpace, unreported]) {
		assert.equal(
			(one.match(/try again/gi) ?? []).length,
			1,
			`more than one instruction in: ${one}`,
		);
		assert.match(one, /unread mark was not cleared\./);
		assert.doesNotMatch(
			one,
			/It will catch up on its own|Try again in a moment|send it again|disk space|the message|backend|Free some space/i,
			`the refusal's own words were re-emitted: ${one}`,
		);
	}
	for (const one of [unreachable, incompatible]) {
		assert.equal(
			(one.match(/try again/gi) ?? []).length,
			1,
			`more than one instruction in: ${one}`,
		);
		assert.match(one, /unread mark was not cleared\./);
		assert.doesNotMatch(
			one,
			/read state|Free some space|disk space|the message/i,
			`a store's words reached a refusal the store never saw: ${one}`,
		);
	}
});
test("the receipt's own state is drawn on its own row, and the give-up arm is announced once", async () => {
	/*
	 * UX round 1's U1 and U2, on the PANEL's half of the fix. The loop that knows
	 * what the receipt is doing lives in the transcript
	 * (`useCompletionView`, asserted in `scripts/completion-view-ack.test.mjs`);
	 * what this case drives is where the operator meets it - the row's flyout
	 * clause, the `sr-only` sentence its `aria-describedby` names (the keyboard
	 * channel, and the one the receipt's copy did not have at all), and the single
	 * announcement the give-up arm makes in the app's own toast container.
	 *
	 * Read through the SHIPPED row and the SHIPPED toast container: the states are
	 * staged the way the loop stages them (`readAckNotice` is one record on the
	 * store), so what is asserted is the rendering the app ships for them.
	 */
	globalThis.__ack = (request) =>
		request.op === "sessions.list"
			? Promise.resolve({
					status: 200,
					body: { result: { sessions: PILE, truncated: false } },
				})
			: Promise.resolve({ read: [], superseded: [], unknown: [] });
	const harness = await mount(PILE);
	const toastHost = document.createElement("div");
	document.body.append(toastHost);
	const toastRoot = createRoot(toastHost);
	await act(async () => {
		toastRoot.render(React.createElement(ThemedToastContainer));
	});
	/*
	 * THIS CASE'S OWN CALLS, cleared so the earlier cases' toasts cannot be counted
	 * here: the recorder is module-level because the patch is on the shipped `toast`
	 * object, and every case in this file that raises one clears it first.
	 */
	toastCalls.warnings.length = 0;
	toastCalls.dismissals.length = 0;
	const warnings = toastCalls.warnings;
	const dismissals = toastCalls.dismissals;
	/** The state the loop publishes, staged exactly as it publishes it. */
	const publish = async (kind, revision, reason) => {
		await act(async () => {
			store.setState({
				readAckNotice: { sessionId: SESSION, kind, revision, reason },
			});
		});
	};
	try {
		/**
		 * The row's flyout lines for the CURRENT state.
		 *
		 * `flyoutLines` sleeps a fixed 40 ms and reads the first `[role="tooltip"]` in
		 * the document, which on a busy host is the previous row's tooltip - the flake
		 * QA round 1 recorded against it, and the reason this case reads one row three
		 * times with the flyout CLOSED in between (the primitive keeps any other open
		 * tooltip's content mounted while it opens a new one, so a second read without
		 * this would compare the previous state's sentence). It waits for the event
		 * rather than for the clock: the tooltip whose own text names the row.
		 */
		const receiptFlyout = async (button, title) => {
			button.dispatchEvent(
				new DOM.window.FocusEvent("focusout", { bubbles: true }),
			);
			await new Promise((resolve) => setTimeout(resolve, 60));
			for (let attempt = 0; attempt < 40; attempt += 1) {
				button.dispatchEvent(
					new DOM.window.FocusEvent("focusin", { bubbles: true }),
				);
				await new Promise((resolve) => setTimeout(resolve, 50));
				const tip = [...document.querySelectorAll('[role="tooltip"]')].find(
					(element) => element.textContent?.includes(title),
				);
				if (tip) {
					return [...tip.children].map(
						(line) => line.textContent?.trim() ?? "",
					);
				}
			}
			return null;
		};

		const row = harness
			.ring()
			.find((element) =>
				element.textContent?.includes("Reconcile the supplier ledger"),
			);
		const other = harness
			.ring()
			.find((element) =>
				element.textContent?.includes("Quarterly revenue model"),
			);
		assert.ok(row && other, "the rows did not render");

		// IN FLIGHT: the mark stays and the clause says the receipt is being tried.
		await publish("pending", 1);
		assert.match(
			(await receiptFlyout(row, "Reconcile the supplier ledger"))?.at(-1) ?? "",
			/marking read$/,
			"the in-flight cue is not on the row",
		);
		// The other conversation is told nothing at all: no clause on its flyout,
		// and nothing for its description to name.
		assert.equal(
			other.getAttribute("aria-describedby"),
			null,
			"another conversation was handed this receipt's clause",
		);
		assert.equal(
			warnings.length,
			0,
			"an in-flight receipt was announced as a failure",
		);

		// THE PRESS THAT CANNOT SUCCEED: the reason, and the move that works.
		await publish("offscreen", 2);
		assert.match(
			(await receiptFlyout(row, "Reconcile the supplier ledger"))?.at(-1) ?? "",
			/· scroll to the result to mark this chat read$/,
			"the off-screen refusal is not named on the row",
		);
		const id = row.getAttribute("aria-describedby");
		assert.ok(id, "the row points at no receipt clause");
		const clause = document.getElementById(id);
		assert.ok(
			clause,
			`aria-describedby names "${id}", which rendered nothing - a description that resolves to nothing is worse than none`,
		);
		assert.equal(
			clause.textContent,
			"Scroll to the result to mark this chat read.",
		);
		assert.ok(
			row.parentElement?.querySelector(`#${id}`),
			"the clause is not rendered outside the row, so it is collected into its name",
		);

		/*
		 * THE GIVE-UP ARM.
		 *
		 * The row's clause is the REMEDY ALONE (design round 1, D2). The state is on
		 * the same line four words earlier - the mark glyph and the `, unread` tail
		 * are both drawn from `unreadMarkKind` - so a clause spelling "not marked
		 * read" beside it is the same fact twice, and `SILENT_REMEDY`, the clause
		 * this one is shaped after, carries the remedy and nothing else.
		 *
		 * The description is a SENTENCE OF ITS OWN (D4): `aria-describedby` may name
		 * two elements and the browser joins them with a single space, so the clause
		 * form read as one utterance when a wedged row's remedy came first.
		 */
		await publish("unsettled", 3, new Error("the store refused"));
		assert.match(
			(await receiptFlyout(row, "Reconcile the supplier ledger"))?.at(-1) ?? "",
			/· click the chat to try again$/,
			"the deferred state is not named on the row",
		);
		assert.doesNotMatch(
			(await receiptFlyout(row, "Reconcile the supplier ledger"))?.at(-1) ?? "",
			/not marked read/,
			"the clause restates the row's own `, unread` flag instead of naming the remedy",
		);
		const deferredId = row.getAttribute("aria-describedby");
		assert.ok(deferredId, "the row points at no receipt clause");
		assert.equal(
			document.getElementById(deferredId)?.textContent,
			"Not marked read. Click the chat to try again.",
			"the description is not a sentence of its own, so a composed description runs on",
		);
		for (const description of Object.values(READ_ACK_NOTICE_DESCRIPTION)) {
			assert.match(
				description,
				/^[A-Z].*\.$/,
				`a description that is not a sentence: ${description}`,
			);
		}

		/*
		 * THE ANNOUNCEMENT, ASSERTED WHERE IT IS REQUESTED (QA round 2, Q2-2: sonner's
		 * jsdom paint is asynchronous, so reading the lane immediately after the
		 * publish passes on ordering rather than on the fact).
		 *
		 * One warning call, carrying the sentence this app COMPOSED for the state -
		 * read back off the module rather than spelled out here, so a rewording cannot
		 * leave the case asserting yesterday's words - and carrying this lane's own
		 * lifetime rather than sonner's four-second default (design round 1, D3: the
		 * longest sentence in the panel had the shortest life of anything in its lane,
		 * while the archive offers one control away already arm eight and ten seconds
		 * for exactly this shape).
		 */
		assert.equal(
			warnings.length,
			1,
			"the give-up arm was not announced exactly once",
		);
		assert.equal(
			warnings[0].message,
			readAckNoticeSentence({
				sessionId: SESSION,
				kind: "unsettled",
				revision: 3,
				reason: new Error("the store refused"),
			}),
			"the announcement is not the sentence this app composes for an unreported refusal",
		);
		assert.equal(
			warnings[0].options?.duration,
			10_000,
			"the give-up announcement did not take the lane's own lifetime",
		);
		// AND IT PAINTS: the half that goes through sonner, read by waiting for the
		// sentence rather than by reading straight after the publish.
		assert.ok(
			await waitForSentence(warnings[0].message),
			"the composed sentence never reached the lane",
		);
		// The same statement seen again - a re-render, or the loop's next tick - is
		// not a second event.
		await act(async () => {
			store.setState({ sessions: [...store.getState().sessions] });
		});
		assert.equal(
			warnings.length,
			1,
			"the same receipt statement was announced twice",
		);

		/*
		 * AND THE SENTENCE GOES WHEN THE FACT DOES (UX round 2, U4).
		 *
		 * The reader presses the row this sentence names; the receipt lands on the next
		 * tick; `clearNotice` retires the row's clause and the mark clears - and the
		 * announcement, which said the mark was NOT cleared, went on saying it. The
		 * retirement is asserted at the call (the id the warning returned) AND in the
		 * lane, because those are two different failures: a sentence dismissed but
		 * never painted, and one painted but never dismissed.
		 */
		await act(async () => {
			store.setState({ readAckNotice: null });
		});
		// The lane's id, and it is the LAST dismissal: the effect dismisses this
		// id on every pass that finds no standing sentence, because the id is the
		// lane's rather than this instance's and dismissing an id nothing is using
		// is a no-op (round 3's MINOR 1 is the shape that made that necessary).
		assert.equal(
			dismissals.at(-1),
			warnings[0].id,
			"the give-up announcement was not retired when the receipt landed",
		);
		assert.ok(
			await waitForGone(warnings[0].message),
			"the retired sentence is still in the lane",
		);
		assert.equal(
			row.getAttribute("aria-describedby"),
			null,
			"the row still describes a receipt that has landed",
		);

		/*
		 * THE QUIET CLASS, on the same row (operator report, 2026-10-05): the
		 * pairing's skew deferral. Its clause says where the mark lives and what
		 * clears it, its description is a sentence of its own, and NOTHING IS
		 * ANNOUNCED - a mixed-version mesh is normal during a rollout, so a toast
		 * here would be exactly the error the change removes. The row's own device
		 * name substitutes into the clause (this row carries one); the row without a
		 * name falls back to the unnamed form.
		 */
		const skew = new DesktopControlError(
			409,
			"The unread mark for abcdef123456 lives on cloud-node-1, and it could not be cleared there right now: cloud-node-1 runs an older build, and the mark clears when that device updates.",
			undefined,
			"session_is_remote",
			undefined,
			{ code: "session_is_remote", cause: "owner_build_behind" },
		);
		await publish("remote", 4, skew);
		assert.match(
			(await receiptFlyout(row, "Reconcile the supplier ledger"))?.at(-1) ?? "",
			/· lives on cloud-node-1, and it clears when that device updates$/,
			"the quiet clause does not name the device the mark lives on",
		);
		const quietId = row.getAttribute("aria-describedby");
		assert.ok(quietId, "the quiet row points at no receipt clause");
		assert.equal(
			document.getElementById(quietId)?.textContent,
			"The unread mark lives on cloud-node-1. It clears when that device updates.",
			"the quiet description is not the sentence this app composes for the class",
		);
		assert.equal(
			warnings.length,
			1,
			"the quiet class was announced as trouble",
		);
		await act(async () => {
			store.setState({
				readAckNotice: {
					sessionId: OTHER,
					kind: "remote",
					revision: 5,
					reason: skew,
				},
			});
		});
		assert.match(
			(await receiptFlyout(other, "Quarterly revenue model"))?.at(-1) ?? "",
			/· lives on another device, and it clears when that device updates$/,
			"a row that knows no device name did not use the unnamed clause",
		);
		assert.equal(
			warnings.length,
			1,
			"the unnamed quiet row was announced as trouble",
		);
	} finally {
		globalThis.__ack = undefined;
		await act(async () => toastRoot.unmount());
		toastHost.remove();
		await harness.unmount();
	}
});

test("only an owner compatibility refusal earns the update deferral", async () => {
	const REMOTE_ROW = "aaaa11112222";
	const pile = [
		{
			session_id: SESSION,
			title: "Reconcile the supplier ledger",
			active: true,
			status: COMPLETE,
			attention: unread(SESSION),
		},
		{
			session_id: REMOTE_ROW,
			title: "Ledger on the node",
			active: true,
			status: COMPLETE,
			// The row's own wire fields, exactly as a peers-inclusive listing carries
			// them (#735): these are the facts `remoteOwnedIds` reads.
			locality: "remote",
			owner_device: "d_peer0000000000",
			owner_device_name: "cloud-node-1",
			attention: unread(REMOTE_ROW),
		},
	];
	globalThis.__ack = (request) =>
		request.op === "sessions.list"
			? Promise.resolve({
					status: 200,
					body: { result: { sessions: pile, truncated: false } },
				})
			: request.op === "sessions.seen"
				? Promise.reject(
						new DesktopControlError(
							409,
							"old owner",
							undefined,
							"session_is_remote",
							undefined,
							{ cause: "owner_build_behind" },
						),
					)
				: Promise.resolve({ read: [], superseded: [SESSION], unknown: [] });
	const harness = await mount(pile);
	const toastHost = document.createElement("div");
	document.body.append(toastHost);
	const toastRoot = createRoot(toastHost);
	await act(async () => {
		toastRoot.render(React.createElement(ThemedToastContainer));
	});
	toastCalls.warnings.length = 0;
	const warnings = toastCalls.warnings;
	try {
		await harness.click(harness.control());
		assert.equal(
			warnings.length,
			1,
			"the bulk receipt announced nothing about a deferred batch",
		);
		assert.match(
			warnings[0].message,
			/1 lives on another device and clears when that device updates\.$/,
			"the deferral was not counted out of the failure sentence",
		);
		assert.doesNotMatch(
			warnings[0].message,
			/could not be cleared/,
			"a deferral was reported as a failure",
		);
		const deferred = store
			.getState()
			.sessions.find((row) => row.session_id === REMOTE_ROW);
		assert.equal(
			deferred?.attention?.unseen,
			true,
			"a deferred mark was cleared by an answer that never read it",
		);
	} finally {
		globalThis.__ack = undefined;
		await act(async () => toastRoot.unmount());
		toastHost.remove();
		await harness.unmount();
	}
});

test("a whole-call skew refusal reads as a deferral, not as a failure", async () => {
	/*
	 * THE CLASS AT THE CATCH (operator report, 2026-10-05), driven through the
	 * REAL transport (`realDesktopResult`): the answer is the backend's own 409
	 * body with `cause` beside `code`, so this case also pins the threading the
	 * sidebar's classification reads (`DesktopControlError.detail`). The sentence
	 * that goes out is the deferral's, never the transport's failure composition -
	 * nothing was cleared, and the marks clear when that device updates. Its
	 * REGISTER is the info one: the whole call is a deferral, not a failure, so
	 * the amber warning glyph must stay untouched (design round 1, D2).
	 */
	const harness = await mount(PILE);
	const toastHost = document.createElement("div");
	document.body.append(toastHost);
	const toastRoot = createRoot(toastHost);
	await act(async () => {
		/*
		 * BOTH HALVES OF THE APP'S TOAST PATH, exactly as `main.tsx` mounts them: the
		 * container that paints, and the always-mounted surface that raises (the
		 * deferral's raise moved there in this round - a harness that mounted only the
		 * container would assert against nothing).
		 */
		toastRoot.render(
			React.createElement(
				React.Fragment,
				null,
				React.createElement(ThemedToastContainer),
				React.createElement(UndoToasts),
			),
		);
	});
	toastCalls.warnings.length = 0;
	toastCalls.infos.length = 0;
	const infos = toastCalls.infos;
	const warnings = toastCalls.warnings;
	try {
		globalThis.__ack = (request) => realDesktopResult(request);
		window.api = {
			desktop: {
				request: (request) =>
					request.op === "attention.seen"
						? Promise.resolve({
								status: 409,
								body: {
									detail: {
										code: "session_is_remote",
										cause: "owner_build_behind",
										message:
											"The unread mark for abcdef123456 lives on cloud-node-1, and it could not be cleared there right now: cloud-node-1 runs an older build, and the mark clears when that device updates.",
									},
								},
							})
						: Promise.resolve({
								status: 200,
								body: { result: { sessions: PILE, truncated: false } },
							}),
			},
		};
		await harness.click(harness.control());
		/*
		 * ONE FLUSH FOR THE SURFACE HOP: the press writes the store slot, the surface's
		 * subscription re-renders, and its effect raises the info - so the assertion
		 * waits for that chain rather than for the handler alone.
		 */
		await act(async () => {});
		assert.equal(infos.length, 1, "the refusal announced nothing at all");
		assert.equal(
			warnings.length,
			0,
			"the deferral wore the amber failure register (design round 1, D2)",
		);
		assert.match(
			infos[0].message,
			/2 live on other devices and clear when those devices update\.$/,
			"the whole-call skew refusal did not read as a deferral",
		);
		assert.doesNotMatch(
			infos[0].message,
			/could not be cleared|not an operation|older build/,
			"the deferral imported the refusal's own prose",
		);
		assert.equal(
			store.getState().sessions.filter((row) => row.attention?.unseen).length,
			PILE.length,
			"a refused batch cleared marks",
		);
	} finally {
		globalThis.__ack = undefined;
		window.api = undefined;
		await act(async () => toastRoot.unmount());
		toastHost.remove();
		await harness.unmount();
	}
});

test("a remount cannot leave the receipt's sentence standing", async () => {
	/*
	 * UX round 3's U7, which is agent review round 3's MINOR 1 seen from the flow:
	 * the give-up sentence lives in the app-level container and outlives any one panel
	 * mount, and the id it was raised under used to live in a component ref. A route
	 * change off `/chat` and back (or a remount by the region controls) gave the panel
	 * a fresh ref while the sentence stood, and the fresh instance's "the fact has
	 * gone" branch was a no-op - so nothing left in the app could retire a sentence
	 * that says the mark was not cleared, after the mark cleared.
	 *
	 * The id is an app-level constant now (one constant, `READ_ACK_TOAST_ID`, the shape
	 * the archive's own id uses in `undo-toasts.tsx`), so the dismissal needs no handle
	 * and any instance can make it. What this case asserts is the CALL and the id it
	 * carries, which is exactly what the ref shape could not produce - no dismissal
	 * call at all after a remount. The pixels for the raise-and-retire path are
	 * asserted in the case above, where the container that receives the toast is the
	 * one this file mounted; this case deliberately owns no container, because a later
	 * case cannot rely on being the container sonner routes to.
	 */
	globalThis.__ack = (request) =>
		request.op === "sessions.list"
			? Promise.resolve({
					status: 200,
					body: { result: { sessions: PILE, truncated: false } },
				})
			: Promise.resolve({ read: [], superseded: [], unknown: [] });
	toastCalls.warnings.length = 0;
	toastCalls.dismissals.length = 0;
	const warnings = toastCalls.warnings;
	const dismissals = toastCalls.dismissals;
	const first = await mount(PILE);
	const second = { unmount: async () => undefined };
	try {
		// The give-up arm, raised on the first instance - the notice is cleared first,
		// because the store's publish is identity-preserving on an unchanged
		// (session, kind) pair and a case earlier in this file can leave that pair
		// standing.
		await act(async () => {
			store.setState({ readAckNotice: null });
		});
		await act(async () => {
			store.setState({
				readAckNotice: {
					sessionId: SESSION,
					kind: "unsettled",
					revision: 1,
					reason: new Error("the store refused"),
				},
			});
		});
		assert.equal(warnings.length, 1, "the give-up arm was not announced");
		// THE ROUTE CHANGE: the panel unmounts and comes back with the sentence still
		// standing, which is the state a ref-shaped id cannot reach.
		await first.unmount();
		second.unmount = (await mount(PILE)).unmount;
		assert.equal(
			warnings.length,
			1,
			"the remount re-announced a sentence the reader has already been given",
		);
		// And the receipt lands while the SECOND instance is the mounted one.
		await act(async () => {
			store.setState({ readAckNotice: null });
		});
		assert.ok(
			dismissals.includes(warnings[0].id),
			`a remount left the sentence with nothing able to retire it (dismissals: ${JSON.stringify(dismissals)})`,
		);
	} finally {
		globalThis.__ack = undefined;
		await second.unmount();
	}
});

test("the label sheds on the section-heading row the control is actually drawn in", async () => {
	/*
	 * WHY THIS TEST EXISTS (PR #1827, rendered evidence at the 220px sidebar floor).
	 * The shed class keys on a CONTAINER named `chatheading`, and for a long time
	 * only `heading()` declared it while the control is drawn through
	 * `sectionLabel()` - so the query matched nothing, the label never shed in ANY
	 * language, and a longer translated label (fr, vi) took its width from the
	 * section name, which vanished. jsdom has no layout, so this asserts the WIRING
	 * (the label span sits inside a `chatheading` container and carries a
	 * `chatheading` shed class) plus the arithmetic that picks the class; the
	 * rendered check is the MarkAllReadNarrowMinimum story frame.
	 *
	 * The two numeric facts below are measured, not guessed: the row's content box
	 * is the panel minus 56px (frame at 220: text starts at x=20 and the action's
	 * right padding edge is x=184, so 164 = 220 - 56), the sidebar range is
	 * 220..320 with 260 as the default (`chat-sidebar-layout.ts`), and the shortest
	 * English two-digit label ("Mark all 12 read", 16 chars) must still be spelled
	 * at the default while every label must shed at the floor.
	 */
	const CONTENT_OFFSET = 56;
	const FLOOR = 220 - CONTENT_OFFSET;
	const DEFAULT = 260 - CONTENT_OFFSET;
	assert.ok(
		markAllReadShedWidth("Mark all 12 read") <= DEFAULT,
		"English two-digit label must be spelled at the default width",
	);
	assert.ok(markAllReadShedWidth("Mark all 1 read") > 0);
	for (const len of [3, 16, 26, 40]) {
		assert.ok(
			markAllReadShedWidth("x".repeat(len)) > FLOOR,
			`a ${len}-char label must shed at the 220px floor`,
		);
	}
	assert.ok(
		markAllReadShedWidth("x".repeat(26)) > markAllReadShedWidth("x".repeat(16)),
		"a longer label needs a wider row before it may be spelled",
	);
	const harness = await mount(PILE);
	try {
		for (const locale of ["en", "fr", "vi"]) {
			await act(async () => {
				setLocale(locale);
			});
			const control = harness.control();
			assert.ok(control, `[${locale}] control missing`);
			const span = [...control.querySelectorAll("span")].find((node) =>
				node.className.includes("truncate"),
			);
			assert.ok(span, `[${locale}] label span missing`);
			const shed = span.className.match(
				/@max-\[(\d+)px\]\/chatheading:sr-only/,
			);
			assert.ok(
				shed,
				`[${locale}] the label carries no chatheading shed class: ${span.className}`,
			);
			assert.equal(
				Number(shed[1]),
				markAllReadShedWidth(span.textContent ?? ""),
				`[${locale}] the shed width must follow the label actually drawn`,
			);
			const row = control.parentElement;
			assert.ok(
				row.className.includes("@container/chatheading"),
				`[${locale}] the row the control is drawn in does not declare the chatheading container, so the shed can never fire: ${row.className}`,
			);
			const heading = row.querySelector("h3");
			assert.ok(
				heading?.textContent?.trim(),
				`[${locale}] the section heading text node is missing`,
			);
		}
	} finally {
		await act(async () => {
			setLocale("en");
		});
		await harness.unmount();
	}
});

test("Needs you renders above Pinned with standard muted header styling and no count, keeps bulk Mark all read on Unread excluding errors and Needs you, and allows single-row error read", async () => {
	const { chatSidebarView: view, setChatSidebarView } = preferences.getState();
	const errorId = "e1e2e3e4e5e6";
	const replyId = "f1f2f3f4f5f6";
	const pinId = "a9b8c7d6e5f4";
	const sent = [];
	globalThis.__ack = async (request) => {
		sent.push(request);
		return defaultAck(request);
	};
	globalThis.__sidebarFeatures = { session_pins: 1, notifications: 1 };
	const errorAttention = unread(errorId, {
		kind: "error",
		human_unread: {
			sequence: 5,
			at_ms: Date.now() - 1_000,
			completion_token: `tok-${errorId}`,
			anchor_id: `msg-${errorId}`,
			kind: "error",
		},
	});
	const harness = await mount([
		{
			...PILE[0],
			status: { code: "approval", label: "Approval needed" },
			attention: unread(SESSION),
		},
		{
			session_id: errorId,
			title: "Failed build",
			status: { code: "complete", label: "Done" },
			attention: errorAttention,
		},
		{
			session_id: pinId,
			title: "Pinned chat",
			pinned: true,
			status: { code: "idle", label: "Idle" },
		},
		{
			session_id: replyId,
			title: "Calm reply",
			status: { code: "complete", label: "Done" },
			attention: unread(replyId),
		},
	]);
	const ids = (section) =>
		[
			...harness.container.querySelectorAll(
				`[data-chat-section="${section}"] [data-session-row-button]`,
			),
		].map((button) => button.dataset.sessionRowButton);
	try {
		assert.deepEqual(ids("needs_you"), [SESSION, errorId]);
		assert.deepEqual(ids("pinned"), [pinId]);
		assert.deepEqual(ids("unread"), [replyId]);
		// Needs you heading matches standard muted section headers with no inline count.
		const heading = harness.container.querySelector(
			'[data-chat-section="needs_you"] h3',
		);
		const unreadHeading = harness.container.querySelector(
			'[data-chat-section="unread"] h3',
		);
		assert.equal(heading?.textContent?.trim(), "Needs you");
		assert.equal(heading?.getAttribute("aria-label"), null);
		assert.equal(
			harness.container.querySelector(
				'[data-chat-section="needs_you"] [data-section-count]',
			),
			null,
			"Needs you heading renders no inline count",
		);
		assert.equal(
			heading?.className,
			unreadHeading?.className,
			"Needs you heading uses the exact same muted class list as Unread",
		);
		assert.doesNotMatch(heading?.className ?? "", /font-medium|text-ink-muted/);
		// Mark all read sits on Unread (NEVER Needs you), counts only calm replyId,
		// and explains that Needs you items stay until handled.
		const control = harness.control();
		assert.ok(control);
		assert.equal(
			control.closest("[data-chat-section]")?.dataset.chatSection,
			"unread",
		);
		assert.equal(
			harness.container.querySelector(
				'[data-chat-section="needs_you"] [data-mark-all-read]',
			),
			null,
		);
		assert.match(control.textContent ?? "", /Mark all 1 read/);
		assert.match(
			control.getAttribute("title") ?? "",
			/Items in Needs you stay until handled\./,
		);
		assert.match(
			control.getAttribute("aria-description") ?? "",
			/Items in Needs you stay until handled\./,
		);
		// Clicking Mark all read sends ONLY replyId (excluding both approval SESSION and unread error errorId).
		await harness.click(control);
		const bulk = sent.find((req) => req.op === "attention.seen");
		assert.ok(bulk, "bulk attention.seen request sent");
		assert.deepEqual(
			bulk.items.map((item) => item.sessionId),
			[replyId],
		);
		// Individual row-level markSessionRead still works on unread errors.
		sent.length = 0;
		await act(async () => {
			await store.getState().markSessionRead(errorId);
		});
		const single = sent.find((req) => req.op === "attention.seen");
		assert.ok(single, "single-row markSessionRead sent for error row");
		assert.deepEqual(
			single.items.map((item) => item.sessionId),
			[errorId],
		);
		// Hiding Unread while a calm unread row exists attaches Mark all read to the
		// first passive section below Pinned, never to Needs you.
		await act(async () => {
			store.setState({
				sessions: [
					{
						...PILE[0],
						status: { code: "approval", label: "Approval needed" },
						attention: undefined,
					},
					{
						session_id: pinId,
						title: "Pinned chat",
						pinned: true,
						status: { code: "idle", label: "Idle" },
					},
					{
						session_id: replyId,
						title: "Calm reply",
						updated_at: Date.now() / 1000,
						status: { code: "complete", label: "Done" },
						attention: unread(replyId),
					},
				],
			});
			setChatSidebarView({ ...view, hidden: ["unread"] });
		});
		assert.equal(
			harness.control()?.closest("[data-chat-section]")?.dataset.chatSection,
			"today",
		);
		// Flat mode leads Needs you -> Pinned -> rest.
		await act(async () => {
			setChatSidebarView({ ...view, groupBy: "flat" });
		});
		assert.deepEqual(ids("all"), [SESSION, pinId, replyId]);
		// Hiding Needs you disables elevation gracefully (approval falls back to Running, zero rows lost).
		await act(async () => {
			setChatSidebarView({ ...view, hidden: ["needs_you"] });
		});
		assert.deepEqual(ids("needs_you"), []);
		assert.deepEqual(ids("pinned"), [pinId]);
		assert.deepEqual(ids("unread"), [replyId]);
		assert.deepEqual(ids("running"), [SESSION]);
	} finally {
		await harness.unmount();
		globalThis.__ack = defaultAck;
		globalThis.__sidebarFeatures = undefined;
		setChatSidebarView(view);
	}
});

test("high-priority notify elevates into Needs you, clears on visit independently, and re-elevates on a newer revision", async (t) => {
	const navigate = routeWriter(t);
	globalThis.__sidebarFeatures = { notifications: 1 };
	globalThis.__urgentNotices = { [SESSION]: 510 };
	globalThis.__noticeItems = [
		{
			id: "n-urgent",
			source: "notify",
			priority: "high",
			updated_at: 510,
			revision: 1,
			read: false,
			dismissed: false,
			session: { id: SESSION },
		},
	];
	const row = {
		...PILE[0],
		attention: unread(SESSION, { human_unread: null }),
	};
	const harness = await mount([row], (id, token, notice) =>
		openConversation(navigate, id, "sidebar", undefined, token, notice),
	);
	const reader = createRoot(document.createElement("div"));
	function Reader({ view }) {
		useSidebarCalloutVisit(SESSION, view, harness.queryClient);
		return null;
	}
	const paint = (view) =>
		act(async () => {
			reader.render(React.createElement(Reader, { view }));
		});
	const button = () =>
		harness.container.querySelector(`[data-session-row-button="${SESSION}"]`);
	const inNeedsYou = () =>
		!!button()?.closest('[data-chat-section="needs_you"]');
	try {
		assert.equal(inNeedsYou(), true);
		assert.ok(
			harness.container.querySelector(
				'[data-chat-section="needs_you"] [data-urgent-notice]',
			),
			"high-priority notify renders PriorityBars in Needs you",
		);
		await paint({ status: "connecting", frontend: null });
		await harness.click(button());
		assert.equal(store.getState().readAckRearm.callout?.urgentAtMs, 510);
		await paint({
			status: "live",
			frontend: { session_id: SESSION, attention: row.attention },
		});
		assert.equal(
			inNeedsYou(),
			false,
			"visiting clears the current high-priority notice from Needs you",
		);
		assert.ok(
			store.getState().visitedCallouts?.urgentBySession?.get(SESSION)?.has(510),
		);
		// A newer high-priority revision at the same ms re-elevates.
		globalThis.__noticeItems = [
			{
				id: "n-urgent",
				source: "notify",
				priority: "high",
				updated_at: 510,
				revision: 2,
				read: false,
				dismissed: false,
				session: { id: SESSION },
			},
		];
		await act(async () => store.setState({ sessions: [{ ...row }] }));
		assert.equal(
			inNeedsYou(),
			true,
			"a newer high-priority revision re-elevates the conversation",
		);
	} finally {
		await act(async () => reader.unmount());
		await harness.unmount();
		globalThis.__sidebarFeatures = undefined;
		globalThis.__urgentNotices = undefined;
		globalThis.__noticeItems = undefined;
	}
});

test("View Options popover renders Needs you first above Pinned with live count, checkbox toggle, and no reorder arrows", async () => {
	const { chatSidebarView: view, setChatSidebarView } = preferences.getState();
	globalThis.__sidebarFeatures = { session_pins: 1 };
	const harness = await mount([
		{
			...PILE[0],
			status: { code: "approval", label: "Approval needed" },
			attention: undefined,
		},
		{
			...PILE[1],
			pinned: true,
			status: { code: "idle", label: "Idle" },
			attention: undefined,
		},
	]);
	try {
		const trigger = harness.container.querySelector(
			'button[aria-label="View options"]',
		);
		assert.ok(trigger, "View options trigger present");
		await harness.click(trigger);
		const sectionButtons = [
			...document.querySelectorAll("[data-sidebar-view-section]"),
		];
		assert.equal(sectionButtons[0]?.dataset.sidebarViewSection, "needs_you");
		assert.equal(sectionButtons[1]?.dataset.sidebarViewSection, "pinned");
		assert.equal(sectionButtons[0]?.getAttribute("aria-checked"), "true");
		assert.match(sectionButtons[0]?.textContent ?? "", /Needs you.*1/);
		assert.equal(
			document.querySelector('[data-sidebar-view-move="needs_you:up"]'),
			null,
			"Needs you has no up reorder arrow",
		);
		assert.equal(
			document.querySelector('[data-sidebar-view-move="needs_you:down"]'),
			null,
			"Needs you has no down reorder arrow",
		);
		// Toggling Needs you hides the section cleanly.
		await harness.click(sectionButtons[0]);
		assert.equal(
			harness.container.querySelector('[data-chat-section="needs_you"]'),
			null,
		);
	} finally {
		await harness.unmount();
		globalThis.__sidebarFeatures = undefined;
		setChatSidebarView(view);
	}
});

test("pin-reorder chord stays silent on a pinned row elevated in Needs you while still answering on unpinned rows", async () => {
	globalThis.__sidebarFeatures = { session_pins: 1 };
	const elevatedPinned = {
		...PILE[0],
		title: "Elevated pin",
		pinned: true,
		status: APPROVAL,
		attention: undefined,
	};
	const unpinned = {
		...PILE[1],
		title: "Plain chat",
		pinned: false,
		status: { code: "idle", label: "Idle" },
		attention: undefined,
	};
	const harness = await mount([elevatedPinned, unpinned]);
	try {
		const elevatedBtn = harness.container.querySelector(
			`[data-chat-section="needs_you"] [data-session-row-button="${SESSION}"]`,
		);
		const unpinnedBtn = harness.container.querySelector(
			`[data-session-row-button="${OTHER}"]`,
		);
		const live = () =>
			harness.container.querySelector("[data-sidebar-pin-order-announcement]")
				?.textContent ?? "";
		assert.ok(elevatedBtn, "pinned approval row sits in Needs you");
		assert.ok(unpinnedBtn, "unpinned row is mounted");

		await act(async () => {
			elevatedBtn.focus();
			elevatedBtn.dispatchEvent(
				new DOM.window.KeyboardEvent("keydown", {
					key: "ArrowUp",
					metaKey: true,
					shiftKey: true,
					bubbles: true,
				}),
			);
		});
		await settleFrames();
		assert.equal(
			live(),
			"",
			"elevated pinned row must not announce 'is not pinned' on Cmd+Shift+Up",
		);

		await act(async () => {
			unpinnedBtn.focus();
			unpinnedBtn.dispatchEvent(
				new DOM.window.KeyboardEvent("keydown", {
					key: "ArrowUp",
					metaKey: true,
					shiftKey: true,
					bubbles: true,
				}),
			);
		});
		await settleFrames();
		assert.match(
			live(),
			/Plain chat.*is not pinned\./,
			"unpinned row still announces untargeted pin-reorder note",
		);
	} finally {
		await harness.unmount();
		globalThis.__sidebarFeatures = undefined;
	}
});

test("bulk mark-all-read counts and submits a stale wire answer/asks_open row once fleet asks clear it", async () => {
	const staleAsked = {
		...PILE[0],
		title: "Cleared ask reply",
		status: { code: "answer", label: "Answer needed" },
		asks_open: 1,
		live_state: "idle",
		attention: unread(SESSION),
	};
	const harness = await mount([staleAsked]);
	try {
		await act(async () => {
			harness.queryClient.setQueryData(FLEET_ASKS_QUERY_KEY, []);
			await new Promise((resolve) => notifyManager.schedule(resolve));
		});
		await settleFrames();
		assert.equal(
			harness.container.querySelector('[data-chat-section="needs_you"]'),
			null,
			"cleared ask row left Needs you before catalogue refresh",
		);
		assert.ok(
			harness.container.querySelector(
				`[data-chat-section="unread"] [data-session-row-button="${SESSION}"]`,
			),
			"row moved into Unread with its unread completion",
		);
		const control = harness.control();
		assert.ok(control, "Mark all 1 read is offered without undercounting");
		assert.match(control.textContent ?? "", /Mark all 1 read/);
		serve({
			read: [
				{
					...staleAsked.attention,
					unseen: false,
					human_unread: null,
					revision: [4, 4],
				},
			],
			superseded: [],
			unknown: [],
		});
		await harness.click(control);
		assert.deepEqual(
			requests[0]?.items.map((item) => item.sessionId),
			[SESSION],
			"bulk mark-all-read submits the cleared-ask row",
		);
	} finally {
		await harness.unmount();
		globalThis.__ack = defaultAck;
	}
});

test("idle high-priority notification row includes High-priority notification in flyout tooltip and keeps notice scope when atMs is zero", async () => {
	globalThis.__sidebarFeatures = { notifications: 1 };
	globalThis.__agentNotices = { [SESSION]: 0 };
	globalThis.__urgentNotices = { [SESSION]: 510 };
	globalThis.__noticeItems = [
		{
			id: "n-urgent-tip",
			source: "notify",
			priority: "high",
			updated_at: 510,
			revision: 1,
			read: false,
			dismissed: false,
			session: { id: SESSION },
		},
	];
	const urgentRow = {
		...PILE[0],
		title: "Urgent idle row",
		status: { code: "idle", label: "Idle" },
		attention: unread(SESSION, { human_unread: null }),
	};
	const replyRow = {
		...PILE[1],
		title: "Ordinary unread reply",
		status: COMPLETE,
		attention: unread(OTHER),
	};
	const harness = await mount([urgentRow, replyRow]);
	try {
		const button = harness.container.querySelector(
			`[data-chat-section="needs_you"] [data-session-row-button="${SESSION}"]`,
		);
		assert.ok(button, "idle urgent row sits in Needs you");
		const lines = await flyoutLines(button, "Urgent idle row");
		assert.ok(lines, "flyout tooltip rendered");
		assert.match(
			lines[1] ?? "",
			/High-priority notification/,
			"flyout tooltip names High-priority notification on idle urgent row",
		);
		assert.match(
			lines[1] ?? "",
			/Notifications/,
			"zero atMs does not mask urgentAtMs in noticeHint",
		);
		const control = harness.control();
		assert.ok(control, "Mark all 1 read is mounted for the ordinary reply");
		assert.match(
			control.getAttribute("title") ?? "",
			/Notifications/,
			"noticeScope still notices urgentAtMs when atMs is 0",
		);
	} finally {
		await harness.unmount();
		globalThis.__sidebarFeatures = undefined;
		globalThis.__agentNotices = undefined;
		globalThis.__urgentNotices = undefined;
		globalThis.__noticeItems = undefined;
	}
});

test("wedged sessions stay in Running or Pinned (even with a stale unread error), keep their amber wedged mark, and still elevate on open asks", async () => {
	const { chatSidebarView: view, setChatSidebarView } = preferences.getState();
	globalThis.__sidebarFeatures = { session_pins: 1 };
	const wedgedStatus = {
		code: "wedged",
		label: "Not answering · process alive",
	};
	const staleDirectError = (sessionId) => ({
		conversation_id: `session/${sessionId}`,
		completion_token: "tok-stale-err",
		anchor_id: "err-1",
		kind: "error",
		unseen: true,
		revision: [4, 3],
		human_unread: {
			sequence: 4,
			completion_token: "tok-stale-err",
			anchor_id: "err-1",
			kind: "error",
			at_ms: 100,
		},
	});
	const pinnedFirst = "c3d4e5f6a7b8";
	const pinnedWedged = "d4e5f6a7b8c9";
	const pinnedThird = "e5f6a7b8c9d0";
	const wedgedStaleErr = "f6a7b8c9d0e1";
	const wedgedWithAsk = "112233445566";
	const pins = [pinnedFirst, pinnedWedged, pinnedThird];
	setChatSidebarView({ ...view, pins });
	const harness = await mount([
		{
			...PILE[0],
			title: "Unpinned wedged",
			status: wedgedStatus,
			attention: undefined,
		},
		{
			session_id: pinnedFirst,
			title: "Pin one",
			pinned: true,
			status: { code: "idle", label: "Idle" },
			attention: undefined,
		},
		{
			session_id: pinnedWedged,
			title: "Pinned wedged",
			pinned: true,
			status: wedgedStatus,
			attention: undefined,
		},
		{
			session_id: pinnedThird,
			title: "Pin three",
			pinned: true,
			status: { code: "idle", label: "Idle" },
			attention: undefined,
		},
		{
			session_id: wedgedStaleErr,
			title: "Wedged with stale error",
			status: wedgedStatus,
			attention: staleDirectError(wedgedStaleErr),
		},
		{
			session_id: wedgedWithAsk,
			title: "Wedged with open ask",
			status: wedgedStatus,
			attention: undefined,
		},
	]);
	const ids = (section) =>
		[
			...harness.container.querySelectorAll(
				`[data-chat-section="${section}"] [data-session-row-button]`,
			),
		].map((button) => button.dataset.sessionRowButton);
	try {
		await act(async () => {
			harness.queryClient.setQueryData(FLEET_ASKS_QUERY_KEY, [
				{ ask_id: "q-wedged", session_id: wedgedWithAsk, status: "open" },
			]);
			await new Promise((resolve) => notifyManager.schedule(resolve));
		});
		await settleFrames();

		// Only the wedged row with an independent open queued ask elevates into Needs you.
		assert.deepEqual(ids("needs_you"), [wedgedWithAsk]);
		// Pinned wedged stays in Pinned in its exact manual pin slot.
		assert.deepEqual(ids("pinned"), pins);
		// Unpinned wedged and wedged-with-stale-error both stay in Running.
		assert.deepEqual(
			new Set(ids("running")),
			new Set([SESSION, wedgedStaleErr]),
		);

		// Unpinned wedged row keeps its amber `≈` mark, no spinner, no spurious unread dot, and its tooltip + remedy.
		const unpinnedRow = harness.container.querySelector(
			`[data-chat-section="running"] [data-session-row-button="${SESSION}"]`,
		);
		assert.ok(unpinnedRow, "unpinned wedged row mounted in Running");
		assert.ok(
			unpinnedRow.querySelector(".lucide-equal-approximately.text-warning"),
			"unpinned wedged row renders amber wedged mark",
		);
		assert.equal(
			unpinnedRow.querySelector(".lucide-loader-circle"),
			null,
			"wedged row draws no spinner",
		);
		assert.equal(
			unpinnedRow.querySelector("[data-unread-dot]"),
			null,
			"wedged row without unread reply draws no spurious unread dot",
		);
		const lines = await flyoutLines(unpinnedRow, "Unpinned wedged");
		assert.ok(lines, "wedged flyout tooltip renders");
		assert.match(
			lines[1] ?? "",
			/Not answering · process alive/,
			"wedged tooltip keeps backend label",
		);

		// Pinned wedged row also keeps its amber `≈` mark in Pinned.
		const pinnedRow = harness.container.querySelector(
			`[data-chat-section="pinned"] [data-session-row-button="${pinnedWedged}"]`,
		);
		assert.ok(pinnedRow, "pinned wedged row mounted in Pinned");
		assert.ok(
			pinnedRow.querySelector(".lucide-equal-approximately.text-warning"),
			"pinned wedged row renders amber wedged mark",
		);
		assert.equal(
			pinnedRow.querySelector("[data-unread-dot]"),
			null,
			"pinned wedged row draws no spurious unread dot",
		);
	} finally {
		await harness.unmount();
		globalThis.__sidebarFeatures = undefined;
		setChatSidebarView(view);
	}
});

test("sticky sidebar headers wire sticky edge cues and NeedsYouJumpPill appears when scrolled past Needs you", async () => {
	const { chatSidebarView: view, setChatSidebarView } = preferences.getState();
	const originalMatchMedia = DOM.window.matchMedia;
	const tag = { id: "work", name: "Work", order: 0, conversations: 1 };
	globalThis.__ack = async (request) =>
		request.op === "tags.list" ? { tags: [tag] } : defaultAck(request);
	globalThis.__sidebarFeatures = { session_tags: 1 };
	let reducedMotion = false;
	DOM.window.matchMedia = (query) => ({
		media: query,
		matches:
			query === "(prefers-reduced-motion: reduce)" ? reducedMotion : false,
		addEventListener: () => {},
		removeEventListener: () => {},
		dispatchEvent: () => false,
	});
	const harness = await mount([
		{
			...PILE[0],
			title: "Approval blocker",
			status: APPROVAL,
			attention: undefined,
		},
		{
			...PILE[1],
			title: "Calm today chat",
			status: COMPLETE,
			attention: undefined,
			tags: [tag],
			primary: tag.id,
		},
	]);
	try {
		const scroller = harness.container.querySelector(
			'[data-sidebar-region="scroller"]',
		);
		const needsYouSection = harness.container.querySelector(
			'[data-chat-section="needs_you"]',
		);
		assert.ok(scroller, "sidebar scroller mounted");
		assert.ok(needsYouSection, "Needs you section mounted");
		assert.equal(
			scroller.getAttribute("data-lo-sidebar-edge-cues"),
			"sticky",
			"scroller opts into sticky edge cues",
		);
		assert.equal(
			scroller.style.getPropertyValue("--lo-sidebar-sticky-h"),
			"24px",
			"section mode exposes 24px sticky header height",
		);
		assert.ok(
			needsYouSection.querySelector("[data-sidebar-sticky-heading]"),
			"Needs you heading carries sticky marker",
		);
		assert.equal(
			harness.container.querySelector("[data-sidebar-needs-you-jump]"),
			null,
			"jump pill is unmounted at rest when Needs you is visible",
		);

		// Simulate scrolling past the Needs you section.
		const scrollerTop = 40;
		let sectionTop = -120;
		let sectionBottom = -20;
		scroller.getBoundingClientRect = () => ({
			top: scrollerTop,
			bottom: 400,
			left: 0,
			right: 260,
			width: 260,
			height: 360,
			x: 0,
			y: scrollerTop,
			toJSON: () => {},
		});
		needsYouSection.getBoundingClientRect = () => ({
			top: sectionTop,
			bottom: sectionBottom,
			left: 0,
			right: 260,
			width: 260,
			height: sectionBottom - sectionTop,
			x: 0,
			y: sectionTop,
			toJSON: () => {},
		});
		const scrollCalls = [];
		scroller.scrollTo = (options) => {
			scrollCalls.push(options);
		};

		await act(async () => {
			scroller.scrollTop = 180;
			scroller.dispatchEvent(new DOM.window.Event("scroll"));
		});
		const jumpButton = harness.container.querySelector(
			"[data-sidebar-needs-you-jump]",
		);
		assert.ok(jumpButton, "jump pill mounts once Needs you scrolls above fold");
		assert.equal(
			jumpButton.getAttribute("aria-label"),
			"Scroll up to Needs you, 1 chat",
		);

		// Pointer click scrolls smoothly to the Needs you section top.
		await act(async () => {
			jumpButton.dispatchEvent(
				new DOM.window.MouseEvent("click", { bubbles: true, detail: 1 }),
			);
		});
		assert.deepEqual(scrollCalls[0], { top: 20, behavior: "smooth" });

		// Reduced-motion keyboard activation uses behavior: "auto" and hands focus
		// to the first row inside Needs you so focus never drops to <body>.
		reducedMotion = true;
		await act(async () => {
			jumpButton.focus();
			jumpButton.dispatchEvent(
				new DOM.window.MouseEvent("click", { bubbles: true, detail: 0 }),
			);
		});
		assert.deepEqual(scrollCalls[1], { top: 20, behavior: "auto" });
		assert.equal(
			document.activeElement,
			needsYouSection.querySelector("[data-chat-row]"),
			"keyboard activation hands focus to the first Needs-you row",
		);

		// Scrolling back up unmounts the jump pill cleanly.
		sectionTop = 40;
		sectionBottom = 140;
		await act(async () => {
			scroller.scrollTop = 0;
			scroller.dispatchEvent(new DOM.window.Event("scroll"));
		});
		assert.equal(
			harness.container.querySelector("[data-sidebar-needs-you-jump]"),
			null,
			"jump pill unmounts once scrolled back to Needs you",
		);

		// Nested tag sub-headers inside Time sections stay non-sticky.
		await act(async () => {
			setChatSidebarView({ ...view, groupBy: "section", tagsEnabled: true });
		});
		assert.equal(
			harness.container.querySelector(
				'[data-chat-tag-group="work"] [data-sidebar-sticky-heading]',
			),
			null,
			"nested Time-section tag sub-headers stay non-sticky",
		);

		// Tag mode updates --lo-sidebar-sticky-h to 28px and marks top-level tag headers sticky.
		await act(async () => {
			setChatSidebarView({ ...view, groupBy: "tag" });
		});
		assert.equal(
			scroller.style.getPropertyValue("--lo-sidebar-sticky-h"),
			"28px",
			"Tag mode exposes 28px sticky header height",
		);
		assert.ok(
			harness.container.querySelector(
				'[data-chat-section="tag"] [data-chat-tag-group="work"] [data-sidebar-sticky-heading]',
			),
			"top-level Tag-mode group header carries sticky marker",
		);

		// Pure flat mode with no sticky entity/temporary/current headings restores
		// the classic top+bottom scroller fade mask (`data-lo-sidebar-edge-cues=""`),
		// whereas flat mode with visible Agents/Teams keeps `sticky`.
		await act(async () => {
			setChatSidebarView({ ...view, groupBy: "flat", hidden: [] });
		});
		assert.equal(
			scroller.getAttribute("data-lo-sidebar-edge-cues"),
			"sticky",
			"flat mode with sticky entity sections keeps sticky edge cues",
		);
		await act(async () => {
			setChatSidebarView({
				...view,
				groupBy: "flat",
				hidden: ["agents", "teams"],
			});
		});
		assert.equal(
			scroller.getAttribute("data-lo-sidebar-edge-cues"),
			"",
			"pure flat mode without sticky sections restores classic edge cues",
		);
	} finally {
		DOM.window.matchMedia = originalMatchMedia;
		globalThis.__ack = defaultAck;
		globalThis.__sidebarFeatures = undefined;
		await harness.unmount();
		setChatSidebarView(view);
	}
});

test("expanded Team lifted Current chat sub-label stays non-sticky inside launcher section (M1)", async () => {
	const teamName = "pergamondev";
	globalThis.__sidebarFeatures = { team_catalogue: 1 };
	globalThis.__sidebarTeams = [{ name: teamName, label: "Pergamon Dev" }];
	const baseSec = Math.floor(Date.parse("2026-12-15T00:00:00Z") / 1000);
	const teamRows = Array.from({ length: 12 }, (_, idx) => {
		const sessionId = `aa00000000${String(idx).padStart(2, "0")}`;
		const ts = baseSec - idx * 60;
		return {
			...PILE[0],
			session_id: sessionId,
			title: `Team thread ${idx + 1}`,
			active: false,
			attention: undefined,
			created_at: ts,
			updated_at: ts,
			status: COMPLETE,
			binding: { team: teamName },
		};
	});
	// Select the oldest thread (past the 10-row entity & list page cap) so
	// `page.lifted` renders the nested "Current chat" heading inside the
	// expanded team while top-level `[data-chat-section="current"]` stays sticky.
	const oldestId = teamRows[teamRows.length - 1].session_id;
	const harness = await mount(teamRows, undefined, {
		selectedConversation: oldestId,
	});
	try {
		const disclosure = harness.container.querySelector(
			`[data-entity-row="team:${teamName}"] [data-disclosure]`,
		);
		assert.ok(disclosure, "team disclosure button mounted");
		await act(async () => {
			disclosure.click();
		});
		const launcherSections = [
			...harness.container.querySelectorAll(
				"[data-workspace-launcher] > section",
			),
		];
		assert.ok(launcherSections.length > 0, "launcher sections mounted");
		const headingsInTeams = [
			...harness.container.querySelectorAll(
				"[data-workspace-launcher] > section [data-sidebar-section-heading]",
			),
		];
		const liftedHeading = headingsInTeams.find((el) =>
			el.textContent?.includes("Current chat"),
		);
		assert.ok(
			liftedHeading,
			"page.lifted renders the Current chat heading inside the expanded team",
		);
		assert.equal(
			liftedHeading.hasAttribute("data-sidebar-sticky-heading"),
			false,
			"nested Current chat sub-label inside an expanded Team stays non-sticky",
		);
		for (const section of launcherSections) {
			const stickyHeadings = section.querySelectorAll(
				"[data-sidebar-sticky-heading]",
			);
			assert.ok(
				stickyHeadings.length <= 1,
				`expected at most 1 sticky heading inside each launcher section, found ${stickyHeadings.length}`,
			);
		}
		assert.ok(
			harness.container.querySelector(
				'[data-chat-section="current"] [data-sidebar-sticky-heading]',
			),
			"top-level Current chat section keeps its sticky heading",
		);
	} finally {
		await harness.unmount();
		globalThis.__sidebarTeams = undefined;
		globalThis.__sidebarFeatures = undefined;
	}
});
