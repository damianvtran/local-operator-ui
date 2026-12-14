import type { BrowserChromeState } from "@features/browser/hooks/use-browser-chrome";
import {
	browserBridge,
	readBrowserProjection,
	refreshBrowserProjection,
	subscribeBrowserProjection,
} from "@features/browser/model/browser-projection-store";
import {
	panelIdentityOfView,
	useCanonicalSessionsStore,
} from "@shared/store/canonical-sessions-store";
import {
	type CanvasBrowserHandoff,
	createBrowserCanvasTab,
	subscribeCanvasSelection,
	useCanvasStore,
} from "@shared/store/canvas-store";
import { useUiPreferencesStore } from "@shared/store/ui-preferences-store";
import { getCurrentPath } from "@shared/utils/path-utils";
import {
	type BrowserHandoff,
	type BrowserHandoffRequest,
	type BrowserHandoffReservation,
	type BrowserHandoffSlot,
	parseBrowserHandoff,
} from "../../../../shared/browser-handoff";
import type { PendingAsk } from "../../../../shared/desktop-session-contract";
import { readAskAgentPlacement } from "./ask-command-actions";

export type AskBrowserHandoffAction = {
	/** Display only: Canvas by default; `open` still owns the actual presentation. */
	presentation?: BrowserHandoffSlot;
	sessionIdOf: (ask: PendingAsk) => string | null | undefined;
	open: (ask: PendingAsk) => Promise<boolean>;
};

export function askBrowserHandoffOf(
	ask: PendingAsk | undefined,
	sessionId: string,
	now = Date.now(),
) {
	if (
		!ask ||
		ask.status !== "open" ||
		typeof ask.ask_id !== "string" ||
		!ask.ask_id ||
		(ask.session_id != null && ask.session_id !== sessionId) ||
		ask.relay ||
		!Array.isArray(ask.questions) ||
		ask.questions.length === 0 ||
		ask.questions.some((question) => question?.bridge != null) ||
		(ask.expires_at !== undefined &&
			(!Number.isFinite(ask.expires_at) || ask.expires_at <= now))
	) {
		return null;
	}
	return parseBrowserHandoff(ask.browser_handoff);
}

export function browserTabForHandoff(
	state: BrowserChromeState | null,
	sessionId: string,
	target: BrowserHandoff & { tabId: number },
) {
	return state?.tabs.find(
		(tab) =>
			tab.tabId === target.tabId &&
			tab.sessionId === sessionId &&
			tab.browserHandoff?.origin === target.origin &&
			tab.browserHandoff.key === target.key,
	);
}

function readView() {
	const { activeDraftKey, activeSessionId, drafts } =
		useCanonicalSessionsStore.getState();
	return {
		path: getCurrentPath(),
		conversationId: panelIdentityOfView(
			activeDraftKey,
			activeDraftKey ? drafts[activeDraftKey]?.sessionId : null,
			activeSessionId,
		),
	};
}

function viewOwnsHandoff(view: ReturnType<typeof readView>, sessionId: string) {
	const route = view.path.split("?", 1)[0];
	return (
		view.conversationId === sessionId &&
		(route === "/chat" || route === `/chat/${sessionId}`)
	);
}

export const askBrowserCanvasIsCurrent = (sessionId: string) =>
	useUiPreferencesStore.getState().isRightCanvasOpen &&
	viewOwnsHandoff(readView(), sessionId);

function reveal(
	sessionId: string,
	tabId: number,
	title: string,
	handoff: CanvasBrowserHandoff,
): Promise<boolean> {
	const tab = createBrowserCanvasTab(tabId, title);
	useCanvasStore.getState().openCanvasTab(sessionId, {
		...tab,
		browserHandoff: handoff,
	});
	return new Promise((resolve) => {
		const check = () => {
			const canvas = useCanvasStore.getState().conversations[sessionId];
			const active = canvas?.tabs.find((row) => row.id === canvas.activeTabId);
			const current = askBrowserCanvasIsCurrent(sessionId);
			if (
				current &&
				active?.kind === "browser" &&
				active.browserHandoff === handoff &&
				!handoff.controller.signal.aborted &&
				handoff.isEligible()
			)
				return;
			for (const unsubscribe of subscriptions) unsubscribe();
			window.removeEventListener("hashchange", check);
			handoff.controller.signal.removeEventListener("abort", check);
			// Only the Canvas's matching native acknowledgement can replace this
			// receipt with the ordinary row in a single store update.
			const presented =
				current &&
				!handoff.controller.signal.aborted &&
				active?.kind === "browser" &&
				active.id === tab.id &&
				active.browserHandoff === undefined;
			if (!presented) {
				useCanvasStore
					.getState()
					.settleBrowserHandoff(
						sessionId,
						tab.id,
						handoff,
						false,
						current && handoff.controller.signal.reason !== "selection",
					);
			}
			resolve(presented);
		};
		// Close or leave before the body even mounts: don't queue the press for
		// a later visit to this conversation.
		const subscriptions = [
			useUiPreferencesStore.subscribe(check),
			useCanonicalSessionsStore.subscribe(check),
			useCanvasStore.subscribe(check),
		];
		window.addEventListener("hashchange", check);
		handoff.controller.signal.addEventListener("abort", check, { once: true });
		check();
	});
}

export function browserHandoffAvailable() {
	const api = browserBridge();
	return Boolean(
		api?.beginHandoff &&
			api.presentHandoff &&
			api.confirmHandoff &&
			api.cancelHandoff,
	);
}

export function askWindowForeground() {
	return document.visibilityState === "visible" && document.hasFocus();
}

let sequence = 0;
let currentAttempt:
	| { controller: AbortController; automatic: boolean }
	| undefined;

export type BrowserRouteHandoff = {
	sessionId: string;
	tabId: number;
	guard: CanvasBrowserHandoff;
	settle: (presented: boolean) => boolean;
};
let routeHandoff: BrowserRouteHandoff | undefined;

/** An in-memory request bound to this exact router visit. History/refresh has no reservation to spend. */
export function readBrowserRouteHandoff(state: unknown) {
	const attempt = routeHandoff;
	return attempt &&
		state &&
		typeof state === "object" &&
		"browserHandoff" in state &&
		state.browserHandoff === attempt.guard.reservation.sequence
		? attempt
		: undefined;
}

/** The shell observes actual router visits even while the Browser chunk is still lazy. */
export function observeBrowserHandoffRoute(
	pathname: string,
	state: unknown,
): void {
	if (
		routeHandoff &&
		(pathname !== "/browser" || !readBrowserRouteHandoff(state))
	)
		routeHandoff.settle(false);
}

function revealRoute(
	sessionId: string,
	tabId: number,
	guard: CanvasBrowserHandoff,
	navigate: (sequence: number) => void,
): Promise<boolean> {
	return new Promise((resolve) => {
		const dispose = () => {
			if (routeHandoff === attempt) routeHandoff = undefined;
			guard.controller.signal.removeEventListener("abort", abort);
		};
		const abort = () => {
			dispose();
			resolve(false);
		};
		const attempt: BrowserRouteHandoff = {
			sessionId,
			tabId,
			guard,
			settle: (presented) => {
				if (routeHandoff !== attempt || guard.controller.signal.aborted)
					return false;
				const accepted = presented && guard.isEligible();
				dispose();
				resolve(accepted);
				return accepted;
			},
		};
		routeHandoff = attempt;
		guard.controller.signal.addEventListener("abort", abort, { once: true });
		navigate(guard.reservation.sequence);
	});
}

/** An Ask can beat the browser's projection. Wait for the exact allocation,
 * not a neighboring tab, until the same attempt loses its Ask or view. */
function waitForProjectedHandoff(
	sessionId: string,
	target: BrowserHandoff & { tabId: number },
	signal: AbortSignal,
) {
	return new Promise<BrowserChromeState | null>((resolve) => {
		const finish = (state: BrowserChromeState | null) => {
			stop();
			signal.removeEventListener("abort", abort);
			resolve(state);
		};
		const abort = () => finish(null);
		const read = () => {
			const { state, readError } = readBrowserProjection();
			const tab = state?.tabs.find((tab) => tab.tabId === target.tabId);
			if (signal.aborted || readError || (tab && tab.sessionId !== sessionId))
				return finish(null);
			if (browserTabForHandoff(state, sessionId, target)) finish(state);
			else if (tab?.browserHandoff) finish(null); // live, but a different allocation or origin
		};
		const stop = subscribeBrowserProjection(read);
		signal.addEventListener("abort", abort, { once: true });
		read();
	});
}

const deps = {
	view: readView,
	placement: readAskAgentPlacement,
	refresh: refreshBrowserProjection,
	wait: waitForProjectedHandoff,
	begin: (request: BrowserHandoffRequest) => {
		const api = browserBridge();
		return browserHandoffAvailable() && api?.beginHandoff
			? api.beginHandoff(request)
			: Promise.resolve(null);
	},
	cancel: (request: number, slot: BrowserHandoffSlot, fence: number) => {
		void browserBridge()
			?.cancelHandoff?.(request, slot, fence)
			.catch(() => {});
	},
	reveal,
};

/** The two Ask mounts provide their own authoritative rows, but share the exact
 * same compare/open/compare. A fleet click may switch conversations; no other
 * state is queued to run on a later canvas mount or a different tab. */
export async function openAskBrowserHandoff(
	request: {
		sessionId: string;
		ask: PendingAsk;
		readAsk: () => PendingAsk | undefined;
		/** Captured at accepted live-frame ingress by the actual chat pane only. */
		automatic?: {
			isCurrent: () => boolean;
			subscribe: (check: () => void) => () => void;
		};
		route?: {
			isSourceCurrent: () => boolean;
			refreshAsk: () => Promise<PendingAsk | undefined>;
			navigate: (sequence: number) => void;
		};
		fleet?: {
			isOpen: () => boolean;
			openConversation: () => Promise<boolean>;
			refreshAsk: () => Promise<PendingAsk | undefined>;
		};
	},
	services = deps,
): Promise<boolean> {
	const { sessionId, ask, readAsk, fleet, route, automatic } = request;
	const target = askBrowserHandoffOf(ask, sessionId);
	if (!target) return false;
	const stamp = ask.created_at;
	const hasStamp =
		typeof stamp === "number" && Number.isFinite(stamp) && stamp > 0;
	const matchesAsk = (current: PendingAsk | undefined) => {
		// An unstamped legacy row cannot prove it is the same Ask across a read.
		if (
			current?.ask_id !== ask.ask_id ||
			current.created_at !== stamp ||
			(!hasStamp && current !== ask)
		)
			return false;
		const currentTarget = askBrowserHandoffOf(current, sessionId);
		return (
			currentTarget?.surface === target.surface &&
			currentTarget.origin === target.origin &&
			currentTarget.key === target.key
		);
	};
	const isEligible = () => {
		try {
			return (
				services.placement(sessionId).kind === "here" && matchesAsk(readAsk())
			);
		} catch {
			return false;
		}
	};
	const stillValid = () => (!fleet || fleet.isOpen()) && isEligible();
	const inOwnerChat = () => viewOwnsHandoff(services.view(), sessionId);
	const source = services.view();
	const inSource = () => {
		const current = services.view();
		return (
			current.path === source.path &&
			current.conversationId === source.conversationId
		);
	};
	if (
		!stillValid() ||
		(route ? !route.isSourceCurrent() : !fleet && !inOwnerChat()) ||
		(automatic && (!automatic.isCurrent() || !askWindowForeground()))
	)
		return false;

	if (automatic && currentAttempt && !currentAttempt.automatic) return false;
	currentAttempt?.controller.abort();
	const controller = new AbortController();
	const { signal } = controller;
	currentAttempt = { controller, automatic: Boolean(automatic) };
	const attempt = ++sequence;
	const slot: BrowserHandoffSlot = route ? "route" : "canvas";
	let beginFence: number | undefined;
	let entered = false;
	let hopping = false;
	let previousCanvasOpen = useUiPreferencesStore.getState().isRightCanvasOpen;
	const abortNative = () => {
		if (beginFence !== undefined) services.cancel(attempt, slot, beginFence);
	};
	signal.addEventListener("abort", abortNative, { once: true });
	const check = () => {
		const open = useUiPreferencesStore.getState().isRightCanvasOpen;
		const canvasClosed = !route && previousCanvasOpen && !open;
		previousCanvasOpen = open;
		if (
			canvasClosed ||
			!isEligible() ||
			(automatic && (!automatic.isCurrent() || !askWindowForeground())) ||
			(route && !entered && !route.isSourceCurrent()) ||
			(route &&
				entered &&
				services.view().path.split("?", 1)[0] !== "/browser" &&
				!inSource()) ||
			(!route &&
				(entered ? !inOwnerChat() : !inSource() && !(hopping && inOwnerChat())))
		)
			controller.abort();
	};
	const unsubscribe = [
		useCanonicalSessionsStore.subscribe(check),
		useUiPreferencesStore.subscribe(check),
		subscribeCanvasSelection((id) => {
			if (!route && id === sessionId) controller.abort("selection");
		}),
		automatic?.subscribe(check),
	];
	window.addEventListener("hashchange", check);
	window.addEventListener("blur", check);
	document.addEventListener("visibilitychange", check);
	// Use the Ask's own deadline, not a speculative browser-start timer.
	let expiry: ReturnType<typeof setTimeout> | undefined;
	const armExpiry = () => {
		if (ask.expires_at === undefined) return;
		const remaining = ask.expires_at - Date.now();
		if (remaining <= 0) controller.abort();
		else expiry = setTimeout(armExpiry, Math.min(remaining, 2 ** 31 - 1));
	};
	armExpiry();
	let presented = false;
	try {
		let [chrome, fresh] = await Promise.all([
			services.refresh(),
			route
				? route.refreshAsk()
				: fleet
					? fleet.refreshAsk()
					: Promise.resolve(ask),
		]);
		check();
		if (signal.aborted || !inSource() || !stillValid() || !matchesAsk(fresh))
			return false;
		if (automatic && !browserTabForHandoff(chrome, sessionId, target))
			chrome = await services.wait(sessionId, target, signal);
		if (
			fleet &&
			!inOwnerChat() &&
			!signal.aborted &&
			browserTabForHandoff(chrome, sessionId, target)
		) {
			hopping = true;
			if (!(await fleet.openConversation()) || !inOwnerChat() || !stillValid())
				return false;
			if (!matchesAsk(await fleet.refreshAsk())) return false;
		}
		const eligibleForBegin = () =>
			!signal.aborted &&
			stillValid() &&
			(route ? route.isSourceCurrent() : inOwnerChat()) &&
			(!automatic || (automatic.isCurrent() && askWindowForeground()));
		const tab = browserTabForHandoff(chrome, sessionId, target);
		const expectedSelection = chrome?.handoffSelection;
		const expectedFence = chrome?.handoffLayoutFence;
		if (
			!tab ||
			expectedSelection === undefined ||
			expectedFence === undefined ||
			!eligibleForBegin()
		)
			return false;
		const proof = {
			surface: target.surface,
			origin: target.origin,
			key: target.key,
		};
		beginFence = expectedFence;
		const reservation: BrowserHandoffReservation | null = await services.begin({
			sequence: attempt,
			slot,
			sessionId,
			proof,
			automatic: Boolean(automatic),
			expectedSelection,
			expectedFence,
			expiresAt: ask.expires_at,
		});
		if (
			!reservation ||
			reservation.sequence !== attempt ||
			reservation.slot !== slot ||
			!eligibleForBegin()
		)
			return false;
		entered = true;
		// Claiming Canvas intentionally closes the Fleet drawer. The exact Ask
		// and receiving view, not the old drawer, now own the remaining work.
		const guard: CanvasBrowserHandoff = {
			proof,
			reservation,
			cancel: abortNative,
			isEligible: () =>
				!signal.aborted &&
				isEligible() &&
				(!automatic || (automatic.isCurrent() && askWindowForeground())),
			controller,
		};
		presented = route
			? await revealRoute(sessionId, tab.tabId, guard, route.navigate)
			: await services.reveal(sessionId, tab.tabId, tab.title, guard);
		return presented;
	} catch {
		// Missing or retired IPC and failed server reads cannot reveal a tab.
		return false;
	} finally {
		if (!presented) controller.abort();
		if (currentAttempt?.controller === controller) currentAttempt = undefined;
		if (expiry !== undefined) clearTimeout(expiry);
		signal.removeEventListener("abort", abortNative);
		for (const stop of unsubscribe) stop?.();
		window.removeEventListener("hashchange", check);
		window.removeEventListener("blur", check);
		document.removeEventListener("visibilitychange", check);
	}
}
