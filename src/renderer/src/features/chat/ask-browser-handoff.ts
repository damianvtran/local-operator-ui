import type { BrowserChromeState } from "@features/browser/hooks/use-browser-chrome";
import {
	browserBridge,
	readBrowserProjection,
	refreshBrowserProjection,
	subscribeBrowserProjection,
} from "@features/browser/model/browser-projection-store";
import { readConsoleSnapshot } from "@features/console/model/console-surfaces";
import { desktopResult } from "@shared/api/local-operator/desktop-api";
import {
	panelIdentityOfView,
	useCanonicalSessionsStore,
} from "@shared/store/canonical-sessions-store";
import {
	CONSOLE_CANVAS_TAB,
	type CanvasBrowserHandoff,
	type RightCanvasTab,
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
import { fleetAskRows } from "./fleet-asks";

/** Lifetime of one accepted live frame or one deliberate Ask Bar gesture.
 * Both go through the focus-preserving native path, never ordinary navigation. */
export type AskBrowserActivation = {
	selection?: boolean;
	isCurrent: () => boolean;
	subscribe: (check: () => void) => () => void;
};

export type AskBrowserHandoffAction = {
	/** Display only: Canvas by default; `open` still owns the actual presentation. */
	presentation?: BrowserHandoffSlot;
	sessionIdOf: (ask: PendingAsk) => string | null | undefined;
	open: (
		ask: PendingAsk,
		activation?: AskBrowserActivation,
	) => Promise<boolean>;
};

function eligibleAsk(
	ask: PendingAsk | undefined,
	sessionId: string,
	now: number,
): ask is PendingAsk {
	if (
		!ask ||
		ask.status !== "open" ||
		ask.delivered === true ||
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
		return false;
	}
	return true;
}

export function askBrowserHandoffOf(
	ask: PendingAsk | undefined,
	sessionId: string,
	now = Date.now(),
) {
	return eligibleAsk(ask, sessionId, now) && ask.console_handoff === undefined
		? parseBrowserHandoff(ask.browser_handoff)
		: null;
}

const CONSOLE_DIGEST = /^sha256:[a-f0-9]{64}$/;
export function askConsoleHandoffOf(
	ask: PendingAsk | undefined,
	sessionId: string,
	now = Date.now(),
) {
	if (
		!eligibleAsk(ask, sessionId, now) ||
		ask.browser_handoff !== undefined ||
		typeof ask.console_handoff !== "string" ||
		!CONSOLE_DIGEST.test(ask.console_handoff) ||
		ask.questions.length !== 1
	)
		return null;
	const q = ask.questions[0];
	return q &&
		!q.secret &&
		!q.multi &&
		!q.command &&
		Array.isArray(q.options) &&
		q.options.length >= 2 &&
		q.options.every(
			(option) => typeof option?.label === "string" && option.label.trim(),
		)
		? ask.console_handoff
		: null;
}

// A public Ask carries only a fingerprint. Resolve against this host's live,
// owner-scoped listing, never by title, position or the last active terminal.
async function consoleSurfaceForAsk(sessionId: string, digest: string) {
	const state = readConsoleSnapshot(
		await window.api?.console?.state(sessionId),
	);
	if (!state.available) return null;
	const candidates = state.surfaces.filter(
		(row) => row.sessionId === sessionId && row.running && row.live,
	);
	const matches = await Promise.all(
		candidates.map(async ({ surface }) => {
			const hash = await crypto.subtle.digest(
				"SHA-256",
				new TextEncoder().encode(surface),
			);
			const hex = Array.from(new Uint8Array(hash), (byte) =>
				byte.toString(16).padStart(2, "0"),
			).join("");
			return `sha256:${hex}` === digest ? surface : null;
		}),
	);
	const found = matches.filter(Boolean);
	return found.length === 1 ? found[0] : null;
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

/** The one compact-layout exception: the active Canvas tab belongs to a live
 * Ask. The pending receipt is consumed on acknowledgement; from then on require
 * the same allocation and owner in the live projection, not just the tab ID. */
export function isAskBrowserCanvas(
	sessionId: string,
	ask: PendingAsk,
	tab: RightCanvasTab | null | undefined,
	state: BrowserChromeState | null,
) {
	const target = askBrowserHandoffOf(ask, sessionId);
	if (!target || tab?.kind !== "browser" || tab.browserTabId !== target.tabId)
		return false;
	const pending = tab.browserHandoff;
	if (pending)
		return (
			!pending.controller.signal.aborted &&
			pending.proof.surface === target.surface &&
			pending.proof.origin === target.origin &&
			pending.proof.key === target.key
		);
	return (
		state?.activeTabId === target.tabId &&
		!!browserTabForHandoff(state, sessionId, target)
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
	| { controller: AbortController; automatic: boolean; canvasOwner?: string }
	| undefined;

// The live fold may be queued before a click and delivered after it. Invalidate
// both halves, even when the newer choice has no browser tab of its own.
let askSelection = 0;
export const askSelectionRevision = () => askSelection;
export function selectAskInChat(sessionId: string) {
	askSelection += 1;
	if (currentAttempt?.canvasOwner === sessionId)
		currentAttempt.controller.abort();
}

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
	refreshChatAsk: async (
		sessionId: string,
		askId: string,
		signal: AbortSignal,
	) => {
		// The painted queue can retain a paused canonical array even after a
		// newer aggregate has withdrawn it. Read the owner directly, not either
		// cache. An absent or ambiguous address is not a pending Ask.
		const rows = fleetAskRows(
			await desktopResult({ op: "asks.list" }, { signal }),
		);
		const owned = rows.filter(
			(row) => row.session_id === sessionId && row.ask_id === askId,
		);
		return owned.length === 1 ? owned[0] : undefined;
	},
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

/** A live frame, a chat gesture, Fleet and Notifications each have their own
 * source of truth, but share the same compare/open/compare. Only a Fleet click
 * may switch conversations; nothing is queued for a later visit. */
export async function openAskBrowserHandoff(
	request: {
		sessionId: string;
		ask: PendingAsk;
		readAsk: () => PendingAsk | undefined;
		automatic?: AskBrowserActivation;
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
	const digest = askConsoleHandoffOf(ask, sessionId);
	if (ask.console_handoff !== undefined && (!digest || route)) return false;
	let target = askBrowserHandoffOf(ask, sessionId);
	// A rendered question may precede its metadata. Only a positive gesture can
	// wait on that same Ask; invalid, paired or foreign hints are terminal.
	if (
		!digest &&
		!target &&
		!(
			automatic?.selection &&
			ask.browser_handoff === undefined &&
			eligibleAsk(ask, sessionId, Date.now())
		)
	)
		return false;
	const stamp = ask.created_at;
	const hasStamp =
		typeof stamp === "number" && Number.isFinite(stamp) && stamp > 0;
	// A received live frame has a generation- and connection-fenced reader.
	// Neither an explicit step selection nor the manual shortcut has that
	// authority; both need a stamped match across an independent read.
	const chatGesture = !route && !fleet && (!automatic || automatic.selection);
	if ((!target || chatGesture) && !hasStamp) return false;
	const matchesAsk = (current: PendingAsk | undefined) => {
		// An unstamped legacy row cannot prove it is the same Ask across a read.
		if (
			current?.ask_id !== ask.ask_id ||
			current.created_at !== stamp ||
			(!hasStamp && current !== ask)
		)
			return false;
		if (digest) return askConsoleHandoffOf(current, sessionId) === digest;
		const currentTarget = askBrowserHandoffOf(current, sessionId);
		if (!target)
			return (
				!!currentTarget ||
				(current.browser_handoff === undefined &&
					eligibleAsk(current, sessionId, Date.now()))
			);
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
	const nativeSelection = automatic?.selection
		? readBrowserProjection().state?.handoffSelection
		: undefined;
	const inForeground = () =>
		!automatic ||
		(automatic.isCurrent() &&
			askWindowForeground() &&
			(nativeSelection === undefined ||
				readBrowserProjection().state?.handoffSelection === nativeSelection));
	const stillValid = () => (!fleet || fleet.isOpen()) && isEligible();
	const source = services.view();
	const inOwnerChat = (allowSourcePath = false) => {
		const current = services.view();
		return (
			viewOwnsHandoff(current, sessionId) ||
			(allowSourcePath &&
				current.conversationId === sessionId &&
				current.path === source.path)
		);
	};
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
		!inForeground()
	)
		return false;

	if (
		automatic &&
		currentAttempt &&
		!currentAttempt.automatic &&
		!currentAttempt.controller.signal.aborted
	)
		return false;
	// A manual cue also outranks a live frame captured before the click.
	if (!automatic && !route) askSelection += 1;
	currentAttempt?.controller.abort();
	const controller = new AbortController();
	const { signal } = controller;
	currentAttempt = {
		controller,
		automatic: Boolean(automatic),
		canvasOwner: route ? undefined : sessionId,
	};
	const attempt = ++sequence;
	const slot: BrowserHandoffSlot = route ? "route" : "canvas";
	let beginFence: number | undefined;
	let entered = false;
	let committingOwner = false;
	let previousCanvasOpen = useUiPreferencesStore.getState().isRightCanvasOpen;
	const abortNative = () => {
		if (beginFence !== undefined) services.cancel(attempt, slot, beginFence);
	};
	signal.addEventListener("abort", abortNative, { once: true });
	let metadataReady: (() => void) | undefined;
	const check = () => {
		const open = useUiPreferencesStore.getState().isRightCanvasOpen;
		const canvasClosed = !route && previousCanvasOpen && !open;
		previousCanvasOpen = open;
		if (
			canvasClosed ||
			!isEligible() ||
			!inForeground() ||
			(route && !entered && !route.isSourceCurrent()) ||
			(route &&
				entered &&
				services.view().path.split("?", 1)[0] !== "/browser" &&
				!inSource()) ||
			(!route && (entered ? !inOwnerChat(committingOwner) : !inSource()))
		)
			controller.abort();
		else if (!target && metadataReady) {
			// Pin the first valid hint synchronously. A second update before the
			// awaiting continuation runs must be checked against it, not replace it.
			target = askBrowserHandoffOf(readAsk(), sessionId);
			if (target) metadataReady();
		}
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
	// The blur event itself revokes a gesture, even if hasFocus() has not
	// caught up yet (or focus returns before a pending projection resolves).
	const blur = () => (automatic ? controller.abort() : check());
	window.addEventListener("blur", blur);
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
		if (digest) {
			// Opening a prompt must not create a new shell, deliver input or move the
			// keyboard. A user's subsequent surface choice always wins the async read.
			const before = useUiPreferencesStore.getState();
			const canReveal = () => {
				const ui = useUiPreferencesStore.getState();
				return (
					!signal.aborted &&
					stillValid() &&
					inForeground() &&
					ui.consoleAskTarget === before.consoleAskTarget &&
					ui.consoleActiveSurface === before.consoleActiveSurface &&
					!ui.consoleOpenIntent &&
					!ui.consoleCommandIntent &&
					!(
						automatic &&
						document.activeElement?.closest(
							'[data-right-canvas], [role="dialog"]',
						)
					)
				);
			};
			const [surface, fresh] = await Promise.all([
				consoleSurfaceForAsk(sessionId, digest),
				fleet?.refreshAsk() ??
					(chatGesture
						? services.refreshChatAsk(sessionId, ask.ask_id, signal)
						: undefined),
			]);
			if (
				!surface ||
				!canReveal() ||
				!inSource() ||
				((fleet || chatGesture) && !matchesAsk(fresh))
			)
				return false;
			if (fleet && !inOwnerChat()) {
				entered = true;
				committingOwner = true;
				const opened = fleet.openConversation();
				committingOwner = false;
				if (
					!(await opened) ||
					!canReveal() ||
					!inOwnerChat() ||
					!matchesAsk(await fleet.refreshAsk())
				)
					return false;
			}
			if (!canReveal() || !inOwnerChat()) return false;
			useUiPreferencesStore.setState({
				consoleAskTarget: { sessionId, surface, digest },
			});
			useCanvasStore.getState().openCanvasTab(sessionId, CONSOLE_CANVAS_TAB);
			return true;
		}
		if (!target) {
			target = await new Promise<ReturnType<typeof askBrowserHandoffOf>>(
				(resolve) => {
					metadataReady = () => resolve(target);
					if (signal.aborted) resolve(null);
					else {
						signal.addEventListener("abort", metadataReady, { once: true });
						check();
					}
				},
			);
			if (metadataReady) signal.removeEventListener("abort", metadataReady);
			if (signal.aborted || !target || !stillValid()) return false;
		}
		let [chrome, fresh] = await Promise.all([
			services.refresh(),
			route?.refreshAsk() ?? fleet?.refreshAsk(),
		]);
		check();
		if (
			signal.aborted ||
			!inSource() ||
			!stillValid() ||
			((route || fleet) && !matchesAsk(fresh))
		)
			return false;
		const confirmChatAsk = async () =>
			matchesAsk(await services.refreshChatAsk(sessionId, ask.ask_id, signal));
		if (automatic && !browserTabForHandoff(chrome, sessionId, target)) {
			// Don't park a known-withdrawn gesture on the projection subscription.
			if (chatGesture && (!(await confirmChatAsk()) || signal.aborted))
				return false;
			chrome = await services.wait(sessionId, target, signal);
		}
		if (
			fleet &&
			!inOwnerChat() &&
			!signal.aborted &&
			browserTabForHandoff(chrome, sessionId, target)
		) {
			// openConversation publishes the owner synchronously, then writes its
			// hash. Only its own call stack may see the owner on the source URL.
			entered = true;
			committingOwner = true;
			const opened = fleet.openConversation();
			committingOwner = false;
			check();
			if (!(await opened) || signal.aborted || !inOwnerChat() || !stillValid())
				return false;
			if (!matchesAsk(await fleet.refreshAsk())) return false;
		}
		const eligibleForBegin = () =>
			!signal.aborted &&
			stillValid() &&
			(route ? route.isSourceCurrent() : inOwnerChat()) &&
			inForeground();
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
		// Either the initial projection read or its subscription can arrive late.
		// Only an owner read *after* the exact tab arrives can authorize begin.
		if (chatGesture && (!(await confirmChatAsk()) || !eligibleForBegin()))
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
			isEligible: () => !signal.aborted && isEligible() && inForeground(),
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
		window.removeEventListener("blur", blur);
		document.removeEventListener("visibilitychange", check);
	}
}
