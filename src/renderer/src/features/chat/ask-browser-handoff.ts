import type { BrowserChromeState } from "@features/browser/hooks/use-browser-chrome";
import { refreshBrowserProjection } from "@features/browser/model/browser-projection-store";
import {
	panelIdentityOfView,
	useCanonicalSessionsStore,
} from "@shared/store/canonical-sessions-store";
import {
	createBrowserCanvasTab,
	resolveActiveRightCanvasTab,
	useCanvasStore,
} from "@shared/store/canvas-store";
import { useUiPreferencesStore } from "@shared/store/ui-preferences-store";
import { getCurrentPath } from "@shared/utils/path-utils";
import {
	type BrowserHandoff,
	parseBrowserHandoff,
} from "../../../../shared/browser-handoff";
import type { PendingAsk } from "../../../../shared/desktop-session-contract";
import { readAskAgentPlacement } from "./ask-command-actions";

export type AskBrowserHandoffAction = {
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
		(ask.session_id != null && ask.session_id !== sessionId) ||
		ask.relay ||
		!Array.isArray(ask.questions) ||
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
	handoff: BrowserHandoff,
): Promise<boolean> {
	const tab = createBrowserCanvasTab(tabId, title);
	useCanvasStore.getState().openCanvasTab(sessionId, {
		...tab,
		browserHandoff: handoff,
	});
	return new Promise((resolve) => {
		const check = () => {
			const active = resolveActiveRightCanvasTab(
				useCanvasStore.getState().conversations[sessionId],
			);
			const current = askBrowserCanvasIsCurrent(sessionId);
			if (
				current &&
				active?.kind === "browser" &&
				active.browserHandoff === handoff
			)
				return;
			for (const unsubscribe of subscriptions) unsubscribe();
			window.removeEventListener("hashchange", check);
			// Only the Canvas's matching native acknowledgement can replace this
			// receipt with the ordinary row in a single store update.
			const presented =
				current &&
				active?.kind === "browser" &&
				active.id === tab.id &&
				active.browserHandoff === undefined;
			if (!presented) {
				useCanvasStore
					.getState()
					.settleBrowserHandoff(sessionId, tab.id, handoff, false);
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
		check();
	});
}

const deps = {
	view: readView,
	placement: readAskAgentPlacement,
	refresh: refreshBrowserProjection,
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
		fleet?: {
			isOpen: () => boolean;
			openConversation: () => Promise<boolean>;
			refreshAsk: () => Promise<PendingAsk | undefined>;
		};
	},
	services = deps,
): Promise<boolean> {
	const { sessionId, ask, readAsk, fleet } = request;
	const target = askBrowserHandoffOf(ask, sessionId);
	if (!target) return false;
	const matchesAsk = (current: PendingAsk | undefined) => {
		if (current?.ask_id !== ask.ask_id || current.created_at !== ask.created_at)
			return false;
		const currentTarget = askBrowserHandoffOf(current, sessionId);
		return (
			currentTarget?.surface === target.surface &&
			currentTarget.origin === target.origin &&
			currentTarget.key === target.key
		);
	};
	const stillValid = () =>
		services.placement(sessionId).kind === "here" &&
		(!fleet || fleet.isOpen()) &&
		matchesAsk(readAsk());
	const inOwnerChat = () => viewOwnsHandoff(services.view(), sessionId);
	const source = services.view();
	const inSource = () => {
		const current = services.view();
		return (
			current.path === source.path &&
			current.conversationId === source.conversationId
		);
	};
	if (!stillValid() || (!fleet && !inOwnerChat())) return false;
	try {
		const [chrome, fresh] = await Promise.all([
			services.refresh(),
			fleet ? fleet.refreshAsk() : Promise.resolve(ask),
		]);
		if (
			!inSource() ||
			!stillValid() ||
			!matchesAsk(fresh) ||
			!browserTabForHandoff(chrome, sessionId, target)
		)
			return false;

		if (fleet && !inOwnerChat()) {
			if (!(await fleet.openConversation()) || !inOwnerChat() || !stillValid())
				return false;
			if (!matchesAsk(await fleet.refreshAsk())) return false;
		}
		if (!inOwnerChat() || !stillValid()) return false;
		const tab = browserTabForHandoff(chrome, sessionId, target);
		if (!tab) return false;
		// Staging opens the slot, not the native tab. Geometry is the only place
		// allowed to present it, and it must carry this proof, not just its id.
		return await services.reveal(sessionId, tab.tabId, tab.title, {
			surface: target.surface,
			origin: target.origin,
			key: target.key,
		});
	} catch {
		// Missing or retired IPC and failed server reads cannot reveal a tab.
		return false;
	}
}
