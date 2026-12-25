/**
 * Local web links open in the APP'S OWN browser, not the OS one.
 *
 * WHY THIS EXISTS. The OS hand-off door (`externalUrlVerdict` in
 * `src/main/window-guards.ts`) refuses loopback and private-network hosts on
 * purpose: a renderer-side link must never make the user's own browser issue
 * requests at the loopback daemon, a router console or a dev server with the
 * browser's cookies. That refusal is unchanged. But an operator clicking a
 * preview link in a transcript (a dev server on `http://localhost:3000`) then
 * hit a dead end - "The app does not open links to your own machine or local
 * network." The operator asked for local web links to open in the in-app
 * browser so previews can be reviewed side by side with the chat.
 *
 * SO THE RENDERER ROUTES THEM: `localWebUrl` (`src/shared/local-host.ts`)
 * recognises an http(s) link whose host is loopback/private, the main process
 * opens it in a new USER-OWNED tab (`browser-open-url` -> `BrowserHost.openUserUrl`)
 * attributed to the conversation on screen, and this module reveals the browser
 * surface: the conversation's browser tab in the chat's right slot (a pending
 * canvas tab opened BEFORE the open, so the right canvas cannot flip main back
 * to an older tab - see `prepareSurfaceReveal`), or the `/browser` route
 * elsewhere. Only the renderer knows which conversation is displayed, which is
 * why the attribution is decided here.
 *
 * CALLERS, ONE RULE: `openUrlTarget` (the transcript link toolbar's Open, the
 * canvas WYSIWYG editor's click handler, the no-canvas host's double-click,
 * the selection bubble's and the text-selection control's Open, attachment
 * web-URL clicks), and the document-level click router installed from `main.tsx`,
 * which catches plain anchor clicks in every renderer (transcript anchors,
 * project markdown, team-bridge markdown) without editing each one.
 */
import { readBrowserProjection } from "@features/browser/model/browser-projection-store";
import { t } from "@shared/i18n";
import {
	panelIdentityOfView,
	panelSessionIdOfView,
	useCanonicalSessionsStore,
} from "@shared/store/canonical-sessions-store";
import {
	createBrowserCanvasTab,
	useCanvasStore,
} from "@shared/store/canvas-store";
import { unwrapIpcErrorMessage } from "@shared/utils/ipc-error-message";
import { showErrorToast } from "@shared/utils/toast-manager";
import { localWebUrl } from "../../../../shared/local-host";
import { stripErrorPrefixes } from "../../../../shared/transport-failure";

/**
 * The conversation the app is DISPLAYING - `panelSessionIdOfView`, the same
 * expression `app.tsx` reads for `displayedSessionId` - or null on a draft that
 * has no session yet. This is the id main attributes the tab to, because it is
 * the field the conversation pane's "This conversation" scope filter reads.
 */
export function activeConversationId(): string | null {
	const state = useCanonicalSessionsStore.getState();
	const draft = state.activeDraftKey
		? state.drafts[state.activeDraftKey]
		: undefined;
	return (
		panelSessionIdOfView(
			state.activeDraftKey,
			draft?.sessionId,
			state.activeSessionId,
		) ?? null
	);
}

/**
 * The right slot / canvas store key for the view on screen: the session id when
 * the view has one, else its draft key (`panelIdentityOfView`, the same key
 * `right-slot-follower.ts` binds the slot to). Null on a route with neither.
 */
function activePanelKey(): string | null {
	const state = useCanonicalSessionsStore.getState();
	const draft = state.activeDraftKey
		? state.drafts[state.activeDraftKey]
		: undefined;
	return (
		panelIdentityOfView(
			state.activeDraftKey,
			draft?.sessionId,
			state.activeSessionId,
		) ?? null
	);
}

/** The query or fragment that ends a hash path (`#/chat/x?y` -> `/chat/x`). */
const HASH_PATH_END = /[?#]/;

/** The HashRouter path the window is on (`#/chat/abc` -> `/chat/abc`). */
function currentHashPath(): string {
	const hash = window.location.hash;
	const path = hash.startsWith("#") ? hash.slice(1) : hash;
	return path.split(HASH_PATH_END)[0] || "/";
}

/**
 * Prepare the browser surface for a local link clicked on the CURRENT route,
 * BEFORE `browser.openUrl` is called, and return the action to run once it
 * succeeds (the reveal is done when it returns).
 *
 * THE CHAT ROUTE OPENS A PENDING BROWSER CANVAS TAB FIRST, for the reason the
 * app's own New tab button does (`right-canvas-tab-strip.tsx`,
 * `handleOpenNewBrowserTab`): the host's new tab arrives ACTIVE, and the right
 * canvas's browser body activates whichever canvas tab it shows when that
 * differs from the host's active tab (`right-canvas.tsx`). Opening the URL
 * first and only then focusing an existing conversation browser tab would make
 * that effect flip main BACK to the old tab and background the link the user
 * just clicked. A `browser:pending` tab (`browserTabId: null`) early-returns
 * from that effect, and `syncBrowserTabs` promotes it to the new live tab (the
 * active one) when the state event lands. If the open then fails, the pending
 * tab stays as the browser's own unavailable state - the same outcome pressing
 * New tab has when the browser is unavailable - beside the error toast.
 *
 * On `/browser` the surface is already showing every tab; on any other route
 * the open lands first and then the click goes to `#/browser`, which shows the
 * new tab (the route surface shows all tabs).
 */
function prepareSurfaceReveal(): () => void {
	if (typeof window === "undefined") return () => {};
	const path = currentHashPath();
	if (path.startsWith("/browser")) return () => {};
	if (path === "/" || path.startsWith("/chat")) {
		const key = activePanelKey();
		if (key !== null) {
			useCanvasStore
				.getState()
				.openCanvasTab(key, createBrowserCanvasTab(null));
			return () => {};
		}
	}
	return () => {
		window.location.hash = "#/browser";
	};
}

/**
 * Open a local web link in the app's own browser and reveal it.
 *
 * Answers whether the open succeeded; a refusal or failure is toasted so the
 * press cannot look broken. The main process's own message is shown for a thrown
 * invoke (`unwrapIpcErrorMessage`); a refusal main answered as `false` or a
 * pending hand-off is toasted with the generic failure sentence. `true` outside
 * Electron (no bridge): there is nothing to open with.
 *
 * THE HAND-OFF FENCE, twice. A browser hand-off in progress reserves the surface
 * and refuses new browser intents, so the shared projection is read FIRST: while
 * `handoffPending` is true nothing is prepared and nothing is opened. Main fences
 * `browser-open-url` the same way (`acceptsBrowserAction`, with the projection's
 * `presentation` stamp), and an invoke that answers exactly `false` is that
 * refusal - toasted, no reveal. (The fence can still flip between the read and
 * the invoke: main refuses, and the pending canvas tab prepared below stays as
 * the browser's own unavailable state, the same end state a failed open leaves.)
 */
export async function openLocalWebLink(url: string): Promise<boolean> {
	const open = window.api?.browser?.openUrl;
	if (typeof open !== "function") return true;
	const projection = readBrowserProjection().state;
	if (projection?.handoffPending === true) {
		showErrorToast(t("ui.notices.links.open_failed"));
		return false;
	}
	const reveal = prepareSurfaceReveal();
	try {
		const outcome = await open(
			url,
			activeConversationId(),
			projection?.presentation ?? undefined,
		);
		if (outcome === false) {
			showErrorToast(t("ui.notices.links.open_failed"));
			return false;
		}
	} catch (error) {
		// The invoke envelope AND the caught error's own `Error: ` prefix are the
		// wire's framing, not a sentence for a person (`ipc-error-message.ts`).
		showErrorToast(
			stripErrorPrefixes(unwrapIpcErrorMessage(error)) ||
				t("ui.notices.links.open_failed"),
		);
		return false;
	}
	reveal();
	return true;
}

/**
 * The anchor a click landed on, or null.
 *
 * `composedPath()` FIRST, because `event.target` is retargeted to the shadow HOST
 * for a click inside a shadow root: the anchor the person clicked is only named
 * by the event's own path. `closest("a[href]")` on the target stays as the
 * fallback for events without a composed path.
 */
function anchorOf(event: MouseEvent): HTMLAnchorElement | null {
	for (const node of event.composedPath?.() ?? []) {
		if (node instanceof HTMLAnchorElement && node.hasAttribute("href"))
			return node;
	}
	const target = event.target;
	const anchor = target instanceof Element ? target.closest("a[href]") : null;
	return anchor instanceof HTMLAnchorElement ? anchor : null;
}

/**
 * Install the document-level click router for local web links, returning the
 * uninstall. Bubble phase on purpose: React handlers (the canvas WYSIWYG
 * editor, the file-anchor handler) run first and own the event; anything they
 * already `preventDefault`ed, or an anchor inside a `contenteditable="true"`
 * editor (which has its own click semantics: click opens, Option/Alt+click
 * edits), is left to them. Public links keep their existing `target="_blank"`
 * -> `window.open` -> OS browser path untouched.
 */
export function installLocalWebLinkRouter(): () => void {
	if (typeof document === "undefined") return () => {};
	const route = (event: MouseEvent): void => {
		if (event.defaultPrevented) return;
		const anchor = anchorOf(event);
		if (!anchor) return;
		if (
			anchor.closest('[contenteditable="true"]') ||
			anchor.isContentEditable === true
		)
			return;
		const local = localWebUrl(anchor.getAttribute("href"));
		if (local === null) return;
		event.preventDefault();
		void openLocalWebLink(local);
	};
	const onClick = (event: MouseEvent): void => {
		if (event.button !== 0) return;
		route(event);
	};
	const onAuxClick = (event: MouseEvent): void => {
		if (event.button !== 1) return;
		route(event);
	};
	document.addEventListener("click", onClick);
	document.addEventListener("auxclick", onAuxClick);
	return () => {
		document.removeEventListener("click", onClick);
		document.removeEventListener("auxclick", onAuxClick);
	};
}
