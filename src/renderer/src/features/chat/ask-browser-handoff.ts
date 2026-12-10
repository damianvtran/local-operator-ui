import type { BrowserChromeState } from "@features/browser/hooks/use-browser-chrome";
import {
	browserBridge,
	refreshBrowserProjection,
} from "@features/browser/model/browser-projection-store";
import {
	panelIdentityOfView,
	useCanonicalSessionsStore,
} from "@shared/store/canonical-sessions-store";
import {
	createBrowserCanvasTab,
	useCanvasStore,
} from "@shared/store/canvas-store";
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

// A Canvas already on another browser tab would otherwise respond to the
// host's active-tab push and reselect its old tab before the Ask can reveal
// the verified one. This is only a hold on passive selection, not a queued open.
let selectingHandoffFor: string | null = null;
export const askBrowserHandoffSelecting = (conversationId: string): boolean =>
	selectingHandoffFor === conversationId;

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

const deps = {
	view: readView,
	placement: readAskAgentPlacement,
	refresh: refreshBrowserProjection,
	activate: async (sessionId: string, handoff: BrowserHandoff) =>
		(await browserBridge()?.activateHandoff?.(sessionId, handoff)) === true,
	reveal: (
		sessionId: string,
		tabId: number,
		title: string,
		handoff: BrowserHandoff,
	) =>
		useCanvasStore.getState().openCanvasTab(sessionId, {
			...createBrowserCanvasTab(tabId, title),
			browserHandoff: handoff,
		}),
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
	const inOwnerChat = () => {
		const view = services.view();
		const route = view.path.split("?", 1)[0];
		return (
			view.conversationId === sessionId &&
			(route === "/chat" || route === `/chat/${sessionId}`)
		);
	};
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
		if (!inOwnerChat() || !stillValid() || selectingHandoffFor !== null)
			return false;
		selectingHandoffFor = sessionId;
		// Only the native registry can compare and select in one synchronous step.
		// Never fall back to activateTab(id) if this bridge/host is too old.
		const handoff: BrowserHandoff = {
			surface: target.surface,
			origin: target.origin,
			key: target.key,
		};
		try {
			if (!(await services.activate(sessionId, handoff))) return false;
			if (!inOwnerChat() || !stillValid()) return false;
			const afterActivation = await services.refresh();
			const tab = browserTabForHandoff(afterActivation, sessionId, target);
			if (
				afterActivation?.activeTabId !== target.tabId ||
				!tab ||
				!inOwnerChat() ||
				!stillValid()
			)
				return false;
			services.reveal(sessionId, tab.tabId, tab.title, handoff);
			return true;
		} finally {
			selectingHandoffFor = null;
		}
	} catch {
		// Missing or retired IPC and failed server reads cannot reveal a tab.
		return false;
	}
}
