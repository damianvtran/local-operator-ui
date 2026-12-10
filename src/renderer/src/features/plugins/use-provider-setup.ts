import { aidaControlFailureCopy } from "@features/aida/aida-control";
import {
	aidaStatusKey,
	useAidaResolver,
	useAidaTarget,
} from "@features/aida/use-aida-target";
import { isLoopbackBackendUrl } from "@features/chat/ask-command";
import { openConversation } from "@features/chat/open-conversation";
import {
	closeSettingsDialog,
	useSettingsDialogStore,
} from "@features/settings/settings-dialog-store";
import {
	desktopFeatureEnabled,
	desktopKeys,
} from "@shared/api/local-operator/desktop-hooks";
import {
	type ServerHealthSignal,
	serverHealthQueryKey,
} from "@shared/hooks/use-connectivity-status";
import { t } from "@shared/i18n";
import {
	paneDraftKey,
	remoteOwnedId,
	useCanonicalSessionsStore,
} from "@shared/store/canonical-sessions-store";
import { useConversationInputStore } from "@shared/store/conversation-input-store";
import { getCurrentPath } from "@shared/utils/path-utils";
import { showErrorToast } from "@shared/utils/toast-manager";
import { useQueryClient } from "@tanstack/react-query";
import { useLayoutEffect, useRef, useState } from "react";
import { matchPath, useNavigate } from "react-router-dom";
import type { DesktopCapabilities } from "../../../../shared/desktop-contract";
import type {
	DesktopAidaState,
	DesktopPlugin,
} from "../../../../shared/desktop-control-contract";
import { providerSetupDraft } from "./plugins-model";

// Aida's session is minted by Core and must fit the canonical Chat route, not
// be accepted as an arbitrary segment (or an old synthetic agent target).
const SESSION_ID = /^[a-f0-9]{12}$/;
const routeEntry = () => [window.location.href, window.history.state?.key];
const sameEntry = ([href, key]: ReturnType<typeof routeEntry>) =>
	window.location.href === href && window.history.state?.key === key;

type SetupAttempt = { cancelled: boolean; opening: boolean };

function aidaDraftBusy(sessionId: string): boolean {
	const state = useCanonicalSessionsStore.getState();
	const draftKey = paneDraftKey(null, sessionId, state.drafts);
	const inputs = useConversationInputStore.getState().inputByConversation;
	// The visible box is keyed by the session; a recovered send can also have
	// payload on an associated draft row. Neither should be combined with setup.
	return [sessionId, draftKey].some((key) => {
		const input = key ? inputs[key] : undefined;
		return Boolean(
			input &&
				(input.currentInput ||
					input.attachments.length ||
					input.replies.length ||
					input.pendingText ||
					input.inFlight),
		);
	});
}

export function useProviderSetup(enabled: boolean) {
	const client = useQueryClient();
	const navigate = useNavigate();
	const status = useAidaTarget(enabled);
	const resolve = useAidaResolver();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<{ id: string; text: string } | null>(null);
	const pending = useRef<SetupAttempt | null>(null);
	useLayoutEffect(
		() => () => {
			// Settings rekeys the plugins panel on its own conversation change.
			// Before the switch, an unmount cancels; during it the canonical
			// receipt, route and Settings intent own cancellation instead.
			if (pending.current && !pending.current.opening)
				pending.current.cancelled = true;
			pending.current = null;
		},
		[],
	);

	function localBackend() {
		const caps = client.getQueryData<DesktopCapabilities>(
			desktopKeys.capabilities,
		);
		const health =
			client.getQueryData<ServerHealthSignal>(serverHealthQueryKey);
		const url = health?.snapshot?.url;
		return window.api?.desktop &&
			health?.online &&
			health.snapshot?.pairing.available &&
			isLoopbackBackendUrl(url) &&
			desktopFeatureEnabled(caps, "plugins") &&
			desktopFeatureEnabled(caps, "session_catalogue", 2) &&
			desktopFeatureEnabled(caps, "aida", 1)
			? url
			: null;
	}

	const available =
		enabled && status.isSuccess && status.data?.enabled === true;
	async function start(plugin: DesktopPlugin) {
		const draft = providerSetupDraft(plugin);
		if (!available || !draft || pending.current) return;
		const { id } = plugin;
		const initialUrl = localBackend();
		if (!initialUrl) {
			setError({ id, text: aidaControlFailureCopy(undefined) });
			return;
		}

		const attempt: SetupAttempt = { cancelled: false, opening: false };
		pending.current = attempt;
		setError(null);
		setBusy(true);
		let entry = routeEntry();
		const abort = () => {
			attempt.cancelled = true;
		};
		// The ensure IPC cannot be cancelled. Abandon its result if the operator
		// changes selection, goes Back, or leaves the Settings panel meanwhile.
		const stopSelection = useCanonicalSessionsStore.subscribe((next, prev) => {
			if (
				next.activeSessionId !== prev.activeSessionId ||
				next.activeDraftKey !== prev.activeDraftKey
			)
				abort();
		});
		const stopSettings = useSettingsDialogStore.subscribe((next, prev) => {
			if (
				next.open !== prev.open ||
				next.panel !== prev.panel ||
				next.request !== prev.request
			)
				abort();
		});
		window.addEventListener("popstate", abort);
		const current = () => !attempt.cancelled && sameEntry(entry);
		const stillLocal = () => localBackend() === initialUrl;
		const report = (text: string) => {
			if (pending.current === attempt) setError({ id, text });
			else showErrorToast(text);
		};
		const fail = (cause?: unknown) => report(aidaControlFailureCopy(cause));
		const dirty = () => report(t("ui.plugins.setup_draft_busy"));

		try {
			// The shared status cache is not keyed by daemon URL. Its answer is
			// enough to paint the button, not to address a draft after reattachment.
			const fresh = await status.refetch();
			if (!current()) return;
			if (!stillLocal() || fresh.isError || fresh.data?.enabled !== true) {
				fail(fresh.error);
				return;
			}
			// Use the resolver's no-greeting arm: the only possible write is an
			// explicit, idempotent ensure of Aida's local conversation.
			const sessionId = await resolve(fresh.data);
			if (!current()) return;
			const latest = client.getQueryData<DesktopAidaState>(aidaStatusKey);
			const remote = () => {
				const state = useCanonicalSessionsStore.getState();
				return remoteOwnedId(state.sessions, state.placementFacts, sessionId);
			};
			if (
				!stillLocal() ||
				typeof sessionId !== "string" ||
				!SESSION_ID.test(sessionId) ||
				remote() ||
				latest?.enabled !== true ||
				(latest.session_id && latest.session_id !== sessionId)
			) {
				fail();
				return;
			}
			if (aidaDraftBusy(sessionId)) {
				dirty();
				return;
			}

			// openConversation commits the selection and URL together. The chat's
			// normal stream validation still controls sending; this path never sends.
			stopSelection();
			const before = useCanonicalSessionsStore.getState();
			const movesView =
				before.activeSessionId !== sessionId || !!before.activeDraftKey;
			attempt.opening = true;
			const opening = openConversation(navigate, sessionId, "open", attempt);
			entry = routeEntry();
			const opened = await opening;
			if (attempt.cancelled) return;
			if (!opened) {
				fail();
				return;
			}
			const view = useCanonicalSessionsStore.getState();
			const route = matchPath("/chat/:sessionId", getCurrentPath());
			if (
				!current() ||
				route?.params.sessionId !== sessionId ||
				view.activeSessionId !== sessionId ||
				view.activeDraftKey ||
				(movesView && view.sessionValidationReceipt?.ticket !== attempt)
			)
				return;
			if (!stillLocal() || remote()) {
				fail();
				return;
			}
			// Recheck after navigation in case the now-visible composer changed.
			if (aidaDraftBusy(sessionId)) {
				dirty();
				return;
			}
			useConversationInputStore.getState().setComposerText(sessionId, draft);
			closeSettingsDialog();
		} catch (cause) {
			if (current()) fail(cause);
		} finally {
			stopSelection();
			stopSettings();
			window.removeEventListener("popstate", abort);
			if (pending.current === attempt) {
				pending.current = null;
				setBusy(false);
			}
		}
	}

	return { available, busy, error, start };
}
