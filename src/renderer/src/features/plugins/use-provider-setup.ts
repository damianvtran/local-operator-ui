import { aidaControlFailureCopy } from "@features/aida/aida-control";
import {
	aidaStatusKey,
	useAidaResolver,
	useAidaTarget,
} from "@features/aida/use-aida-target";
import { isLoopbackBackendUrl } from "@features/chat/ask-command";
import { openConversation } from "@features/chat/open-conversation";
import { OPEN_TRACE_TIMEOUT_MS } from "@features/chat/open-trace";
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
	useServerHealth,
} from "@shared/hooks/use-connectivity-status";
import { t } from "@shared/i18n";
import { localizeAidaDefaultName } from "@shared/i18n/aida-name";
import { useI18nLocale } from "@shared/i18n/use-locale";
import {
	paneDraftKey,
	remoteOwnedId,
	useCanonicalSessionsStore,
} from "@shared/store/canonical-sessions-store";
import { useConversationInputStore } from "@shared/store/conversation-input-store";
import { getCurrentPath } from "@shared/utils/path-utils";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useLayoutEffect, useRef, useState } from "react";
import { matchPath, useLocation, useNavigate } from "react-router-dom";
import type { DesktopCapabilities } from "../../../../shared/desktop-contract";
import type {
	DesktopAidaState,
	DesktopPlugin,
} from "../../../../shared/desktop-control-contract";
import { pluginChatDraft, providerSetupDraft } from "./plugins-model";

// Aida's session is minted by Core and must fit the canonical Chat route, not
// be accepted as an arbitrary segment (or an old synthetic agent target).
const SESSION_ID = /^[a-f0-9]{12}$/;
const historyKey = () => (window.history.state?.key as string) ?? "default";
const routeEntry = () => ({ href: window.location.href, key: historyKey() });
const sameEntry = ({ href, key }: ReturnType<typeof routeEntry>) =>
	window.location.href === href && historyKey() === key;

type SetupAttempt = {
	cancel: () => void;
	entry: ReturnType<typeof routeEntry>;
};
type RefreshAida = ReturnType<typeof useAidaTarget>["refetch"];

function localBackend(client: QueryClient) {
	const caps = client.getQueryData<DesktopCapabilities>(
		desktopKeys.capabilities,
	);
	const health = client.getQueryData<ServerHealthSignal>(serverHealthQueryKey);
	const snapshot = health?.snapshot;
	return window.api?.desktop &&
		health?.online &&
		snapshot?.pairing.available &&
		snapshot.instanceId &&
		isLoopbackBackendUrl(snapshot.url) &&
		desktopFeatureEnabled(caps, "plugins") &&
		desktopFeatureEnabled(caps, "session_catalogue", 2) &&
		desktopFeatureEnabled(caps, "aida", 1)
		? snapshot
		: null;
}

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

// Settings rekeys its catalogue by conversation. Keep the attempt, health
// subscription and error above that key so our own switch doesn't drop them.
export function useProviderSetupController() {
	const client = useQueryClient();
	const { key } = useLocation();
	const navigate = useNavigate();
	const { data: health } = useServerHealth();
	const resolve = useAidaResolver();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<{ id: string; text: string } | null>(null);
	const pending = useRef<SetupAttempt | null>(null);
	useLayoutEffect(() => () => pending.current?.cancel(), []);
	useLayoutEffect(() => {
		const attempt = pending.current;
		// A router render can lag the synchronous address write of our switch.
		if (attempt && key === historyKey() && !sameEntry(attempt.entry))
			attempt.cancel();
	}, [key]);

	async function start(plugin: DesktopPlugin, refresh: RefreshAida) {
		const caps = client.getQueryData<DesktopCapabilities>(
			desktopKeys.capabilities,
		);
		const draft =
			providerSetupDraft(plugin) ??
			pluginChatDraft(plugin, {
				outlook: desktopFeatureEnabled(caps, "native_plugins"),
				gcloud: desktopFeatureEnabled(caps, "gcloud_chat_setup"),
			});
		if (!draft || pending.current) return;
		const { id } = plugin;
		const daemon = localBackend(client);
		if (!daemon) {
			setError({ id, text: aidaControlFailureCopy(undefined) });
			return;
		}

		const { url, instanceId } = daemon;
		const abort = new AbortController();
		const stopped = new Promise<null>((done) => {
			abort.signal.addEventListener("abort", () => done(null), { once: true });
		});
		const cancel = () => abort.abort();
		const attempt: SetupAttempt = { cancel, entry: routeEntry() };
		pending.current = attempt;
		setError(null);
		setBusy(true);
		const current = () => !abort.signal.aborted && sameEntry(attempt.entry);
		const stillLocal = () => {
			const now = localBackend(client);
			return now?.url === url && now?.instanceId === instanceId;
		};
		const fail = (cause?: unknown) =>
			setError({ id, text: aidaControlFailureCopy(cause) });
		const refuse = () => {
			if (current()) fail();
			cancel();
		};
		const dirty = () =>
			setError({ id, text: t("ui.plugins.setup_draft_busy") });
		const store = useCanonicalSessionsStore;
		let target: string | undefined;
		let awaitingPublication = false;
		const stillTargets = () => {
			if (!target) return true;
			const latest = client.getQueryData<DesktopAidaState>(aidaStatusKey);
			if (latest?.enabled !== true) return false;
			if (latest.session_id === target) {
				awaitingPublication = false;
				return true;
			}
			// Only a newly ensured id may still have a null before its status
			// invalidation answers; null cannot replace a published destination.
			return awaitingPublication && latest.session_id === null;
		};
		const stopCache = client.getQueryCache().subscribe((event) => {
			if (
				(event.type === "updated" || event.type === "removed") &&
				(!stillLocal() || !stillTargets())
			)
				refuse();
		});
		// IPC may still answer after cancellation. Release the controls now,
		// and never act on its result once the owning intent changed.
		const stopSelection = store.subscribe((next, prev) => {
			if (
				next.activeSessionId !== prev.activeSessionId ||
				next.activeDraftKey !== prev.activeDraftKey
			)
				cancel();
		});
		const stopSettings = useSettingsDialogStore.subscribe((next, prev) => {
			if (
				next.open !== prev.open ||
				next.panel !== prev.panel ||
				next.request !== prev.request
			)
				cancel();
		});
		window.addEventListener("popstate", cancel);
		let stopValidation: (() => void) | undefined;
		// Reuse the chat-open bound as a backstop: a pane might never mount,
		// or a retrying status query might be paused while the app is offline.
		const deadline = window.setTimeout(refuse, OPEN_TRACE_TIMEOUT_MS);

		try {
			// The shared status cache is not keyed by daemon. Refetch for this
			// press and abandon the answer even if a replacement reused the URL.
			const fresh = await Promise.race([refresh(), stopped]);
			if (!fresh || !current()) return;
			if (!stillLocal() || fresh.isError || fresh.data?.enabled !== true) {
				fail(fresh.error);
				return;
			}
			// Use the resolver's no-greeting arm: the only possible write is an
			// explicit, idempotent ensure of Aida's local conversation.
			const sessionId = await Promise.race([resolve(fresh.data), stopped]);
			if (!current()) return;
			if (typeof sessionId !== "string" || !SESSION_ID.test(sessionId)) {
				fail();
				return;
			}
			target = sessionId;
			awaitingPublication = fresh.data.session_id === null;
			const remote = ({ sessions, placementFacts } = store.getState()) =>
				remoteOwnedId(sessions, placementFacts, sessionId);
			if (!stillLocal() || remote() || !stillTargets()) {
				fail();
				return;
			}
			if (aidaDraftBusy(sessionId)) {
				dirty();
				return;
			}

			// A committed route is not proof. Even the already-active pane has to
			// report its stream's result on this attempt's receipt.
			stopSelection();
			const opening = openConversation(navigate, sessionId, "open", attempt);
			attempt.entry = routeEntry();
			const validation = new Promise<true>((confirmed) => {
				const inspect = (view: ReturnType<typeof store.getState>) => {
					const receipt = view.sessionValidationReceipt;
					if (
						view.activeSessionId !== sessionId ||
						view.activeDraftKey ||
						receipt?.ticket !== attempt
					) {
						cancel();
					} else if (remote(view) || receipt.status === "refused") {
						refuse();
					} else if (receipt.status === "confirmed") {
						confirmed(true);
					}
				};
				stopValidation = store.subscribe(inspect);
				inspect(store.getState());
			});
			const validated = await Promise.race([
				opening.then((opened) => opened && validation),
				stopped,
			]);
			if (!current()) return;
			const receipt = store.getState().sessionValidationReceipt;
			const route = matchPath("/chat/:sessionId", getCurrentPath());
			if (
				!validated ||
				receipt?.ticket !== attempt ||
				receipt.status !== "confirmed" ||
				route?.params.sessionId !== sessionId ||
				!stillLocal() ||
				!stillTargets() ||
				remote()
			) {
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
			stopCache();
			stopValidation?.();
			window.clearTimeout(deadline);
			window.removeEventListener("popstate", cancel);
			cancel();
			store.getState().endSessionValidation(attempt, "released");
			pending.current = null;
			setBusy(false);
		}
	}

	return {
		busy,
		error,
		health,
		start,
		cancel: () => pending.current?.cancel(),
	};
}

export type ProviderSetupController = ReturnType<
	typeof useProviderSetupController
>;

export function useProviderSetup(
	enabled: boolean,
	controller: ProviderSetupController,
) {
	const locale = useI18nLocale();
	const status = useAidaTarget(enabled);
	const available =
		enabled && status.isSuccess && status.data?.enabled === true;
	return {
		available,
		busy: controller.busy,
		error: controller.error,
		// Display-only: consumed solely as {name} in ui.plugins.* button labels.
		name: localizeAidaDefaultName(status.data?.name, locale),
		start: (plugin: DesktopPlugin) => {
			if (available) return controller.start(plugin, status.refetch);
		},
	};
}
