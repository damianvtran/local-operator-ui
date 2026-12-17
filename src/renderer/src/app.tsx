import { BackendStartupGate } from "@shared/components/common/backend-startup-panel";
import {
	ErrorBoundary,
	ErrorFallback,
} from "@shared/components/common/error-boundary";
import { WorkspaceFrame } from "@shared/components/common/workspace-frame";
import { useI18nLocale } from "@shared/i18n/use-locale";
import type { FC } from "react";
import {
	Suspense,
	lazy,
	memo,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
} from "react";
import {
	Navigate,
	Route,
	createRoutesFromElements,
	matchRoutes,
	useLocation,
	useNavigate,
	useRoutes,
} from "react-router-dom";

import { AgentMessagesOnboarding } from "@features/agent-messages/agent-messages-onboarding";
import { useAgentMessagesBusy } from "@features/agent-messages/use-agent-messages-busy";
import {
	isAidaGreetingActive,
	isEmptyChatLanding,
} from "@features/aida/aida-control";
import {
	useAidaAutoGreetBusy,
	useAidaFirstRunAutoGreet,
	useAidaGreetingRequested,
	useAidaTarget,
} from "@features/aida/use-aida-target";
import { BrowserRoutePending } from "@features/browser/components/browser-workspace";
import { useConsentAttentionLifetime } from "@features/browser/hooks/use-consent-attention-lifetime";
import { observeBrowserHandoffRoute } from "@features/chat/ask-browser-handoff";
// ChatPage is the boot route (/ redirects to /chat), so it stays statically
// imported: lazy-loading it would put a Suspense fallback on first paint.
import { ArchiveConversationDialog } from "@features/chat/components/archive-conversation-dialog";
import { ChatPage } from "@features/chat/components/chat-page";
import { ChatWorkspace } from "@features/chat/components/chat-workspace";
import { consoleRevealMayNavigate } from "@features/chat/composer-field";
import { SessionNavigatorProvider } from "@features/chat/context/session-navigator-context";
import { useHeldDraftResolution } from "@features/chat/hooks/use-held-draft-resolution";
import {
	shouldStartNewChat,
	shouldStartTemporaryChat,
} from "@features/chat/new-chat-shortcut";
import {
	beginOpenTrace,
	openConversation,
} from "@features/chat/open-conversation";
import { PanelOutlet } from "@features/chat/pickers/panel-outlet";
import { useQueuedAskAttention } from "@features/chat/use-queued-ask-attention";
import { CommandPalette } from "@features/command-palette/components/command-palette";
import { useCommandPaletteShortcut } from "@features/command-palette/use-command-palette-shortcut";
import { useConversationRecents } from "@features/command-palette/use-conversation-recents";
import { useConsoleAttention } from "@features/console/hooks/use-console-attention";
/*
 * THE AMBIENT FEDERATED CATALOGUE (mesh §2.1's sidebar merge): mounted HERE, in
 * the shell rather than in the sidebar, because it must run per WINDOW and not
 * per route or per layout - the persisted preference can replace the dock with
 * its 56px strip at any window width, and a read whose rows the sidebar depends
 * on must not pause because that navigation subtree changed. It renders null.
 */
import { PeersCatalogueSync } from "@features/mesh/peers-catalogue";
import { OnboardingModal } from "@features/onboarding";
import { OnboardingProvider } from "@features/onboarding/components/onboarding-provider";
import { ConnectProviderDialog } from "@features/providers/connect-provider-dialog";
import { useConnectProviderStore } from "@features/providers/connect-provider-store";
import { SessionSwitcher } from "@features/session-switcher/components/session-switcher";
import { useSyncRecordingClaims } from "@features/settings/components/keyboard-shortcuts-section";
import { LanguageDialog } from "@features/settings/components/language-dialog";
import { useLanguageDialogStore } from "@features/settings/components/language-dialog-store";
import {
	openSettings,
	useSettingsDialogStore,
} from "@features/settings/settings-dialog-store";
import { TeamBridgeAuthorizeNotices } from "@features/team-bridge/team-bridge-approval-notice";
import { TeamBridgeEarlyColumn } from "@features/team-bridge/team-bridge-route-column";
import { useTeamBridgeNotificationOpen } from "@features/team-bridge/use-team-bridge-notification-open";
import { useTeamBridgeNotifications } from "@features/team-bridge/use-team-bridge-notifications";
import {
	desktopFeatureEnabled,
	desktopFeatureState,
	useDesktopCapabilities,
} from "@shared/api/local-operator/desktop-hooks";
import {
	consentClickTarget,
	noteConsentAttention,
} from "@shared/browser-consent-attention";
import { useSuppressBrowserView } from "@shared/browser-view-policy";
import { useSettingsIntentsSync } from "@shared/hooks/use-settings-intents";
import { useI18nLocaleSync } from "@shared/i18n/locale-sync";
import { useDocumentDirection } from "@shared/i18n/use-document-direction";
import { useKeymapShortcuts } from "@shared/keymap/use-keymap-shortcuts";
import { openConversationBrowserTab } from "@shared/keymap/workspace-panel-actions";
import { CONSOLE_CANVAS_TAB, useCanvasStore } from "@shared/store/canvas-store";
import { t } from "../../i18n/messages";
import { useOwnerAuditStartupScene } from "./dev-driver/owner-audit-startup";
import { SettingsDialog } from "./features/settings/components/settings-dialog";

import { GuardRequestNotice } from "@features/guard/guard-request-notice";
import { registerLibraryPagePreloader } from "@features/library/hooks/use-library-queries";
import { PhonePairingHost } from "@features/phone-pairing/pairing-popup";
import { QwenVoiceController } from "@features/voice/qwen-voice-controller";
import { useAgentAvatarLayer } from "@shared/agent-avatar/agent-avatar";
import { ChatLayout } from "@shared/components/common/chat-layout";
import { CreateAgentDialog } from "@shared/components/common/create-agent-dialog";
import { LowCreditsDialog } from "@shared/components/common/low-credits-dialog";
import { ModelsInitializer } from "@shared/components/common/models-initializer";
import { Spinner } from "@shared/components/common/spinner";
import { UpdateNotification } from "@shared/components/common/update-notification";
import { desktopHistoryKeepsFocus } from "@shared/components/navigation/desktop-navigation-focus";
import {
	SidebarNavigation,
	StripFeedKeeper,
} from "@shared/components/navigation/sidebar-navigation";
import { useCheckFirstTimeUser } from "@shared/hooks/use-check-first-time-user";
import { useLowCreditsDialog } from "@shared/hooks/use-low-credits-dialog";
import { useNavigationGestures } from "@shared/hooks/use-navigation-gestures";
import { useSettingsUrlBridge } from "@shared/hooks/use-settings-route";
import { useWindowChrome } from "@shared/hooks/use-window-chrome";
import { useAgentMessagesOnboardingStore } from "@shared/store/agent-messages-onboarding-store";
import {
	panelSessionIdOfView,
	useCanonicalSessionsStore,
} from "@shared/store/canonical-sessions-store";
import { useOnboardingStore } from "@shared/store/onboarding-store";
import { useUiPreferencesStore } from "@shared/store/ui-preferences-store";
import {
	preloadWhenIdle,
	preloadableImport,
} from "@shared/utils/preloadable-import";
import { showInfoToast, showWarningToast } from "@shared/utils/toast-manager";

// The other five routes are split out so a cold start neither downloads nor
// parses them. They export named components rather than defaults, so each
// import is remapped to the { default } shape React.lazy requires.
const AgentDetailsPage = lazy(() =>
	import("@features/agent-hub/agent-details-page").then((m) => ({
		default: m.AgentDetailsPage,
	})),
);
const AgentHubPage = lazy(() =>
	import("@features/agent-hub/agent-hub-page").then((m) => ({
		default: m.AgentHubPage,
	})),
);
const AgentsPage = lazy(() =>
	import("@features/agents/components/agents-page").then((m) => ({
		default: m.AgentsPage,
	})),
);
const SchedulesPage = lazy(() =>
	import("@features/schedules/components/schedules-page").then((m) => ({
		default: m.SchedulesPage,
	})),
);
const ProjectsPage = lazy(() =>
	import("@features/projects/components/projects-page").then((m) => ({
		default: m.ProjectsPage,
	})),
);
/*
 * The Library page. Preloadable like Team Bridge so hovering the sidebar nav
 * or idling after startup warms the chunk for a 0 ms Suspense open, while
 * remaining mounted only when the backend advertises `features.library`.
 */
const libraryPageChunk = preloadableImport(
	() => import("@features/library/components/library-page"),
);
registerLibraryPagePreloader(() => {
	void libraryPageChunk.preload().catch(() => undefined);
});
const LibraryPage = lazy(() =>
	libraryPageChunk.load().then((m) => ({
		default: m.LibraryPage,
	})),
);
/*
 * The Notifications page, gated on `features.notifications` exactly as the
 * Library is: the sidebar row hides on the same predicate, and below it a
 * hand-typed `/notifications` falls to the catch-all.
 */
const NotificationsPage = lazy(() =>
	import("@features/notifications/components/notifications-page").then((m) => ({
		default: m.NotificationsPage,
	})),
);
/* Preloadable (PR #1869 Q1): the shell downloads this chunk at idle once the
   backend advertises Team Bridge, so the first open after launch does not pay
   for it. `load` resolves synchronously once downloaded (see
   `preloadable-import.ts`), so `lazy` never shows its fallback for it then. */
const teamBridgePageChunk = preloadableImport(
	() => import("@features/team-bridge/team-bridge-page"),
);
const TeamBridgePage = lazy(() =>
	teamBridgePageChunk.load().then((m) => ({
		default: m.TeamBridgePage,
	})),
);
const BrowserPage = lazy(() =>
	import("@features/browser/components/browser-page").then((m) => ({
		default: m.BrowserPage,
	})),
);
/*
 * The Mesh tab. Lazy like every other page, and ROUTED ONLY WHEN the backend
 * advertises `features.peers` (see the gate below): a machine in no network never
 * loads its chunk at all, which is the half of "ships dark" a chunk boundary can
 * carry.
 */
const MeshPage = lazy(() =>
	import("@features/mesh/mesh-page").then((m) => ({
		default: m.MeshPage,
	})),
);
/*
 * The passkey chooser is NOT route-lazily loaded, and deliberately not a route
 * component either: a passkey request arrives while the user may be anywhere, and
 * a request that only exists on one route is the defect this component was moved
 * out of the surface to fix (agent review round 1, finding 1). It is small, and
 * the shell mounts it once.
 */
const BrowserWebauthnPrompt = lazy(() =>
	import("@features/browser/components/browser-webauthn-prompt").then((m) => ({
		default: m.BrowserWebauthnPrompt,
	})),
);

// Leaf null-rendering hosts isolate feed, attention, and busy-rule subscriptions
// so their updates never re-render the entire <App /> router subtree.
const I18nLocaleSyncHost: FC = memo(() => {
	useI18nLocaleSync();
	return null;
});

const SettingsIntentsSyncHost: FC = memo(() => {
	useSettingsIntentsSync();
	return null;
});

const QueuedAskAttentionHost: FC = memo(() => {
	useQueuedAskAttention();
	return null;
});

const AgentMessagesOnboardingHost: FC<{
	displayedSessionId: string | undefined;
	archiveEnabled: boolean;
	baseBlocked: boolean;
	sessionId: string | null;
}> = memo(({ displayedSessionId, archiveEnabled, baseBlocked, sessionId }) => {
	/*
	 * The §5.3 busy rule (staged draft, unsent composer text, turn in flight,
	 * archive confirmation, passkey chooser) lives in the feature's own hook so
	 * its terms and their tests stay in one place. The hook only reports the
	 * fact; WHEN the on-ramp may present is the model's boundary-latched
	 * decision (`armBoundary`).
	 */
	const agentMessagesBusy = useAgentMessagesBusy({
		displayedSessionId,
		archiveEnabled,
	});
	return (
		<AgentMessagesOnboarding
			blocked={baseBlocked || agentMessagesBusy}
			sessionId={sessionId}
		/>
	);
});

const AidaFirstRunAutoGreetHost: FC<{
	aidaCapable: boolean;
	aidaState: ReturnType<typeof useAidaTarget>["data"];
	statusUpdatedAt: number;
	onboardingSettled: boolean;
	onboardingActive: boolean;
	baseModalOpen: boolean;
	pathname: string;
	displayedSessionId: string | undefined;
	archiveEnabled: boolean;
	navigate: ReturnType<typeof useNavigate>;
}> = memo(
	({
		aidaCapable,
		aidaState,
		statusUpdatedAt,
		onboardingSettled,
		onboardingActive,
		baseModalOpen,
		pathname,
		displayedSessionId,
		archiveEnabled,
		navigate,
	}) => {
		const connectDialogOpen = useConnectProviderStore((state) => state.open);
		const settingsDialogOpen = useSettingsDialogStore((state) => state.open);
		const languageDialogOpen = useLanguageDialogStore((state) => state.open);
		const agentMessagesDialogOpen = useAgentMessagesOnboardingStore(
			(state) => state.isDialogOpen,
		);
		const declinedMeetAida = useOnboardingStore(
			(state) => state.declinedMeetAida,
		);
		/*
		 * Proactively hand a fresh install over to Aida once a provider/subscription/
		 * Radient/API key is available, first-time-user onboarding has settled as
		 * `"returning"`, and setup/overlay dialogs are closed. Uses
		 * `useAidaAutoGreetBusy` (which allows an untouched launch-seeded empty draft
		 * while blocking on actual typed input, active turns, archive confirmation,
		 * or WebAuthn prompts) and `isEmptyChatLanding` (`displayedSessionId == null`
		 * handles `undefined` from `panelSessionIdOfView`).
		 */
		const aidaAutoGreetBusy = useAidaAutoGreetBusy({
			displayedSessionId,
			archiveEnabled,
		});
		useAidaFirstRunAutoGreet({
			aidaCapable,
			aidaState,
			statusUpdatedAt,
			onboardingSettled,
			onboardingActive,
			connectDialogOpen,
			settingsDialogOpen,
			otherModalOpen:
				baseModalOpen || languageDialogOpen || agentMessagesDialogOpen,
			declinedInSession: declinedMeetAida,
			onEmptyChatLanding: isEmptyChatLanding({
				pathname,
				displayedSessionId,
				aidaSessionId: aidaState?.session_id,
			}),
			busy: aidaAutoGreetBusy,
			navigate,
		});
		return null;
	},
);

/**
 * Main application component
 *
 * Handles routing and layout for the entire application
 */
const App: FC = () => {
	useI18nLocale();
	useSyncRecordingClaims();
	/*
	 * The window chrome's live half: which sides the OS put its controls on, and the
	 * full-screen fact. Mounted once, here, because it writes attributes on the
	 * document element and two mounts would be two subscribers for one fact. It
	 * renders nothing.
	 */
	useWindowChrome();
	/*
	 * SETTINGS IS A DIALOG, NOT A ROUTE. The shell renders its routes over this
	 * BACKGROUND location: the real one, except on a stale `/settings` URL, which
	 * the bridge turns into `openSettings(...)` plus a replace back to the last
	 * outside route (see `use-settings-route.ts`). Everything below that decides
	 * the frame or renders routes reads the background, so the view underneath
	 * the dialog never changes and never remounts.
	 */
	const backgroundLocation = useSettingsUrlBridge();
	/*
	 * The document root's `dir`/`lang`, derived from the locale manifest and
	 * re-written whenever the store moves. Mounted here, once, for the same
	 * reason as the writer above: one document has one direction, and a second
	 * mount would be a second subscriber competing to write it.
	 */
	useDocumentDirection();
	const { pathname, search } = backgroundLocation;

	// Check if this is a first-time user
	const { isOnboardingActive, onboardingDecision } = useCheckFirstTimeUser();
	const {
		isLowCreditsDialogOpen,
		openRadientConsole,
		onLowCreditsDialogClose,
	} = useLowCreditsDialog();
	// Atomic selectors so unrelated preference updates (e.g. sidebar resize,
	// tab switches, pane widths) never re-render the root <App /> shell.
	const isCommandPaletteOpen = useUiPreferencesStore(
		(state) => state.isCommandPaletteOpen,
	);
	const isCreateAgentDialogOpen = useUiPreferencesStore(
		(state) => state.isCreateAgentDialogOpen,
	);
	const isSidebarCollapsed = useUiPreferencesStore(
		(state) => state.isSidebarCollapsed,
	);
	const closeCreateAgentDialog = useUiPreferencesStore(
		(state) => state.closeCreateAgentDialog,
	);

	/*
	 * The browser view's overlay policy (design 11.3), registered where the
	 * overlays actually live.
	 *
	 * A native `WebContentsView` paints above ALL DOM, so every one of these is
	 * invisible over the browser surface unless the view itself is hidden. The
	 * policy is one boolean, and this is where the app-level half of it is
	 * declared: the store flags below already decide whether each overlay is up.
	 *
	 * THE TWO FULL-BLEED BANDS ARE DELIBERATELY ABSENT, and the reason is geometry
	 * rather than taste: they are this shell's FIRST CHILDREN now, in flow above the
	 * route's own chrome, so they take their height out of the app's region instead
	 * of painting over it - and the page rectangle this renderer hands main
	 * (`use-browser-chrome`, whose `ResizeObserver` on the content element reports
	 * it) moves with the region. Hiding the page every time a connectivity banner
	 * appeared would take the page away for as long as the backend was down, which
	 * is worse than a banner. The content rect either side of that report is recorded
	 * on the `/browser` route with no band, with one and with both
	 * (`docs/evidence/band-occlusion/after/after-browser-*.png` and the rects in
	 * `after-geometry.json`), so this is a measured claim rather than a reasoned one.
	 *
	 * `ModelsInitializer` renders nothing, so it has nothing to register.
	 */
	useSuppressBrowserView(isCommandPaletteOpen, "command-palette");
	useSuppressBrowserView(isCreateAgentDialogOpen, "dialog", "create-agent");
	useSuppressBrowserView(isOnboardingActive, "onboarding");
	useSuppressBrowserView(isLowCreditsDialogOpen, "dialog", "low-credits");
	const navigate = useNavigate(); // For onAgentCreated
	// Keep the session-mention navigator referentially stable across route
	// changes so memoized markdown rows never re-render when navigating.
	const navigateRef = useRef(navigate);
	navigateRef.current = navigate;
	const navigateToSession = useCallback((sessionId: string) => {
		void openConversation(navigateRef.current, sessionId);
	}, []);

	/*
	 * Whether the session catalogue is usable, which is the gate the shortcut's
	 * own row keeps.
	 *
	 * `chat-sidebar.tsx` disables the New chat row on exactly this capability,
	 * with the reason beside it: "staging a draft needs the session catalogue".
	 * A chord that outranked that gate would stage a draft in a state where the
	 * visible control refuses — a backend older than `session_catalogue` v2, or
	 * none at all — and would be claiming a capability the app has just said it
	 * does not have. `capabilities.data` is `undefined` until the answer arrives,
	 * which is the same closed state the row reads.
	 */
	const capabilities = useDesktopCapabilities();
	const catalogueReady = desktopFeatureEnabled(
		capabilities.data,
		"session_catalogue",
		2,
	);
	const archiveEnabled = desktopFeatureEnabled(
		capabilities.data,
		"session_archive",
	);
	/*
	 * The temporary-chats capability, published into the sessions store from the
	 * shell because the store builds the requests it gates (`include_temporary` on
	 * the list, `temporary` on create) and the shell is mounted on every route.
	 * Unanswered reads as off, so nothing new is ever sent to an older core.
	 */
	const temporaryChats = desktopFeatureEnabled(
		capabilities.data,
		"temporary_chats",
	);
	// Child passive effects run before the shell's. Publish this flag during
	// layout so the very first catalogue read includes temporary chats too.
	useLayoutEffect(() => {
		useCanonicalSessionsStore.getState().setTemporaryChats(temporaryChats);
	}, [temporaryChats]);
	/*
	 * A STAGED ARCHIVE QUESTION NEVER OUTLIVES ITS ROUTE (UX round 1, U1). The dialog
	 * is modal, so a navigation while it is open is rare - a chord the modal does not
	 * trap, a deep link, a main-process route - but a candidate that survived one would
	 * be a question about a press the reader has stopped looking at, answered by an
	 * Archive button that hides a conversation. Clearing on the PATH is the whole rule;
	 * it is a no-op while nothing is staged, which is every render but one.
	 */
	// biome-ignore lint/correctness/useExhaustiveDependencies: `pathname` is the TRIGGER and not a value the body reads - the effect must re-run when the route changes, which is the whole rule.
	useEffect(() => {
		useCanonicalSessionsStore.getState().requestArchiveConfirm(null);
	}, [pathname]);
	/*
	 * The Mesh tab's gate, read as the TRI-STATE and not as the boolean.
	 *
	 * `desktopFeatureEnabled` is this function's `=== "enabled"` projection, so the two
	 * agree about what may mount - and that agreement is the point of reading the
	 * tri-state at the site that decides it: `unpaired` (this app holds no credential
	 * for the daemon), `below-version` (the daemon predates `peers`) and `unknown` (no
	 * answer yet) are three different reasons a route is absent, and collapsing them
	 * before the decision is how a surface comes to guess a cause it cannot see. The
	 * route is mounted for `enabled` ONLY, which is `session_pins`' rule rather than a
	 * convenience: a reserved destination that renders for a feature the user does not
	 * have advertises something that cannot work, and a mesh the user has not joined
	 * must leave this app's chrome exactly as it found it.
	 *
	 * THE ROUTE STAYS ON THE CAPABILITY AND THE RAIL ROW DOES NOT - a deliberate split,
	 * not an oversight (review round 1, R1-1). MEMBERSHIP gates the row, because a rail
	 * item is an invitation and one for a mesh the user is not in is a dead end. The
	 * route stays mounted for every daemon that can serve it, for two reasons: a user who
	 * leaves their last network WHILE ON THIS PAGE must not be ejected out from under
	 * their pointer by a poll (they get the empty state, which is the honest answer, and
	 * the row disappears on the next render), and mounting it on membership would make
	 * the empty and the relay-unavailable states unreachable - the two states this tab
	 * most needs to be able to say.
	 */
	const meshState = desktopFeatureState(capabilities.data, "peers");
	const libraryState = desktopFeatureState(capabilities.data, "library");
	const notificationsState = desktopFeatureState(
		capabilities.data,
		"notifications",
	);
	/* The conversation surface rides the bridge capability: with the backend
	   dark or older, `/team-bridge` falls through to the catch-all like any
	   unknown path instead of rendering a page whose every read would 503. */
	const bridgeState = desktopFeatureState(
		capabilities.data,
		"team_bridge_conversations",
	);
	/* Warm the Library chunk at idle once the backend advertises it. */
	useEffect(
		() =>
			libraryState === "enabled"
				? preloadWhenIdle(libraryPageChunk.preload)
				: undefined,
		[libraryState],
	);
	/* Warm the Team Bridge chunk at idle, only for a backend that serves the
	   route (the same predicate that mounts it): nobody else downloads it. */
	useEffect(
		() =>
			bridgeState === "enabled"
				? preloadWhenIdle(teamBridgePageChunk.preload)
				: undefined,
		[bridgeState],
	);

	const notificationsEnabled = notificationsState === "enabled";
	const libraryEnabled = libraryState === "enabled";
	const bridgeEnabled = bridgeState === "enabled";
	const meshEnabled = meshState === "enabled";
	const routes = useMemo(
		() =>
			createRoutesFromElements(
				<>
					<Route
						path="/"
						handle="redirect"
						element={<Navigate to="/chat" replace />}
					/>
					<Route path="/chat" handle="chat" element={<ChatPage />} />
					<Route path="/chat/:agentId" handle="chat" element={<ChatPage />} />
					<Route path="/agents" handle="full-height" element={<AgentsPage />} />
					<Route
						path="/agents/:agentId"
						handle="full-height"
						element={<AgentsPage />}
					/>
					<Route path="/agent-hub" element={<AgentHubPage />} />
					<Route path="/agent-hub/:agentId" element={<AgentDetailsPage />} />
					<Route path="/schedules" element={<SchedulesPage />} />
					<Route path="/projects" element={<ProjectsPage />} />
					<Route path="/projects/:projectId" element={<ProjectsPage />} />
					<Route path="/browser" handle="chrome" element={<BrowserPage />} />
					{/* Mounted only with `features.library`: without it `/library`
				    falls through to the catch-all, like any unknown path. */}
					{/* `features.notifications`: below it `/notifications`
				    falls through to the catch-all, like `/library`. */}
					{notificationsEnabled && (
						<>
							<Route path="/notifications" element={<NotificationsPage />} />
							<Route
								path="/notifications/:notificationId"
								element={<NotificationsPage />}
							/>
						</>
					)}
					{libraryEnabled && (
						<>
							<Route path="/library" element={<LibraryPage />} />
							<Route
								path="/library/assets/:assetId"
								element={<LibraryPage />}
							/>
						</>
					)}
					{/* The Team Bridge page. The SIDEBAR row is the Library lane's
				    overflow group (one nav file, one owner); this route makes the
				    page reachable by URL and by that row the moment it lands.
				    Mounted only with `features.team_bridge_conversations`:
				    `team_bridge` alone is the pair lane, whose backends do
				    not have these routes. */}
					{bridgeEnabled && (
						<Route
							path="/team-bridge"
							handle="bridge"
							element={<TeamBridgePage />}
						/>
					)}
					{/* Mounted only with `features.peers`: without it `/mesh` falls through
				    to the catch-all like any unknown path, rather than rendering a tab
				    for a feature this backend does not have. */}
					{meshEnabled && <Route path="/mesh" element={<MeshPage />} />}
					<Route
						path="*"
						handle="redirect"
						element={<Navigate to="/chat" replace />}
					/>
				</>,
			),
		[notificationsEnabled, libraryEnabled, bridgeEnabled, meshEnabled],
	);
	// Use the enabled router table itself for frame placement. Prefixes like
	// /browser-old or an unmatched detail must take the real redirect, not a
	// special layout that this route will never actually mount.
	const placement = matchRoutes(routes, pathname)?.at(-1)?.route.handle;
	// The boot and catch-all redirects already use Chat's shell geometry.
	const chatOwnsBody = placement === "chat" || placement === "redirect";
	const routeHasOwnChromeRow = chatOwnsBody || placement === "chrome";
	/*
	 * TEAM BRIDGE TAKES THE LEFT COLUMN (operator, 2026-11-03: "the left sidebar
	 * becomes the team bridge view" - two sidebars side by side were unpopular).
	 * The shell keeps the column and hosts the bridge rail in it instead of the app
	 * navigation; `left-sidebar-host.tsx` states the mechanics. Keyed on the same
	 * capability state as the route itself, so while capabilities load (the route
	 * is not mounted yet) the shell keeps the navigation and never shows an empty
	 * host.
	 */
	const routeOwnsSidebar = placement === "bridge";
	// A frame can separate the shell rails even when the route, not the
	// outlet, mounts it. Team Bridge only takes the shell's left column.
	const browserOwnsBody = placement === "chrome";
	const outletFullHeight = placement === "full-height";
	// Full-height split routes (Agents) mount `<WorkspaceFrame
	// variant="full-height">` around their content column so their secondary
	// sidebar stays full-height on `surface` beside an evenly inset canvas frame.
	const outletWrapsRoute = !routeHasOwnChromeRow && !outletFullHeight;
	/*
	 * ALWAYS with a location argument, even when the background is the real
	 * location: React Router wraps the tree in a `LocationContext.Provider` only
	 * when this argument is truthy, so toggling it would change the tree's shape
	 * and remount the current view under the settings dialog.
	 */
	const routeContent = useRoutes(routes, backgroundLocation);
	// Observe visits only to retract an outstanding handoff, even while the
	// Browser route is lazy. A Settings visit must dismiss it before the shim
	// replaces the URL; the view underneath still renders from the background.
	const actualLocation = useLocation();
	useLayoutEffect(() => {
		observeBrowserHandoffRoute(actualLocation.pathname, actualLocation.state);
	}, [actualLocation]);
	/*
	 * Team Bridge banners, watched in the SHELL because the page is the one place
	 * a banner is not needed. The capability gate is the same one the route and
	 * the rail row read; a backend without the conversation surface is never
	 * polled for a route it does not have.
	 */
	useTeamBridgeNotifications(
		desktopFeatureEnabled(capabilities.data, "team_bridge_conversations"),
		navigate,
	);

	const handleAgentCreated = (agent: { id: string; name: string }) => {
		/*
		 * THE CREATED AGENT'S CHAT IS A DRAFT, NOT AN ADDRESS (issue #844). This
		 * landing used to write `/chat/<agent id>`, a route whose only non-session
		 * fallback (`sessionByAgent`) was never written by anything - so creating an
		 * agent and landing on its chat read as a broken legacy link every time.
		 *
		 * `stageDraft({ kind: "agent", name })` then `/chat` is the door the sidebar's
		 * "New chat with <name>" rows and the agent page's own New chat use, so the
		 * created agent's chat is the same row all three would produce (and pressing
		 * again resumes it rather than clearing it).
		 */
		useCanonicalSessionsStore
			.getState()
			.stageDraft({ kind: "agent", name: agent.name });
		navigate("/chat");
		closeCreateAgentDialog();
	};

	/*
	 * The palette's keyboard doors (Cmd/Ctrl+K here, Cmd/Ctrl+P over IPC).
	 *
	 * Mounted here rather than inside `CommandPalette`, which returns null while
	 * it is closed: the listeners have to exist for the gesture that opens it.
	 * Both live in that hook so the two halves cannot drift — main's Cmd/Ctrl+P
	 * hook keeps sending whichever subscription the renderer has, so a dropped
	 * one is a chord that does nothing and says nothing.
	 */
	useCommandPaletteShortcut();

	/*
	 * The user-assignable shortcuts (issue #928): one bubble-phase router that
	 * answers the registry's effective chords — the panel rail's six actions
	 * today — mounted here for the palette hook's own reason, the listeners have
	 * to exist for whatever surface the window is showing. Its precedence rules
	 * (editors claim first, overlays own their keys, a door-less action does not
	 * swallow the press) are `use-keymap-shortcuts.ts`'s.
	 */
	useKeymapShortcuts();

	/*
	 * The palette's Recents memory: every conversation that becomes the displayed
	 * one is recorded, from the one value that every way of switching moves. Mounted
	 * here for the same reason as the shortcut above - the palette is unmounted
	 * while closed, and the ring has to be filling while it is.
	 */
	useConversationRecents();

	/*
	 * The agent pictures' layer: reads the avatar map once for the whole app so the
	 * #1517 localStorage migration runs whichever page opens first (QA round 1, Q-2).
	 */
	useAgentAvatarLayer();

	/*
	 * The navigation gestures (issue #675): Cmd/Ctrl+[ and Cmd/Ctrl+] move the
	 * router, and the mouse's back/forward buttons with them. Mounted here for
	 * the same reason the palette's hook is — the listeners have to exist for
	 * whatever surface the window is showing, not only for the route that
	 * happened to paint first. The driven browser pane's own history is a
	 * second, separate owner for the events that never reach this DOM (see
	 * `@shared/navigation-gesture`).
	 */
	useNavigationGestures();

	/*
	 * Local Operator Computer menu actions (Settings › Shortcuts reachable from
	 * the app menu even when no global shortcut is opted in — U1) and fail-closed
	 * Voice Lock notices with a 1-click jump to Settings › Speech.
	 */
	useEffect(() => {
		const unsubscribeMenu = window.api?.computer?.onMenuAction?.((action) => {
			if (action === "shortcuts") {
				openSettings({ panel: "shortcuts" });
			} else if (action === "permissions") {
				openSettings({ panel: "computer" });
			} else if (action === "voice-lock") {
				openSettings({ panel: "voice" });
			}
		});
		const unsubscribeVoiceLock = window.api?.computer?.onVoiceLockNotice?.(
			(notice) => {
				const message = (() => {
					switch (notice.code) {
						case "voice_profile_not_found":
						case "voice_profile_recalibration_required":
							return t("ui.common.speech.voice_lock.error_profile_needed");
						case "personal_auth_required":
							return t("ui.common.speech.voice_lock.error_personal_auth");
						case "consent_required":
						case "consent_version_stale":
							return t("ui.common.speech.voice_lock.error_consent_needed");
						case "isolation_unavailable":
							return t("ui.common.speech.voice_lock.error_unavailable");
						case "isolation_unacknowledged":
							return t("ui.common.speech.voice_lock.error_unacknowledged");
						case "speaker_isolation_unsupported_provider":
						case "speaker_isolation_unsupported_model":
							return t(
								"ui.common.speech.voice_lock.error_unsupported_provider",
							);
						// Always-on listening (Voice Lock live) endings. Each has its own
						// sentence: what happened and what to do next. None reuses the
						// dictation copy above, which talks about text that was "not
						// inserted"; here nothing is inserted, the microphone was turned off.
						case "insufficient_credits":
							return t("ui.common.speech.voice_lock.live_out_of_credits");
						case "stream_limit_reached":
							return t("ui.common.speech.voice_lock.live_too_many");
						case "superseded":
							return t("ui.common.speech.voice_lock.live_moved");
						case "voice_not_enabled":
							return t("ui.chat.voice.not_enabled");
						case "live_unavailable":
							return t("ui.common.speech.voice_lock.live_unavailable");
						default:
							return (
								notice.message ||
								t("ui.common.speech.voice_lock.error_unavailable")
							);
					}
				})();
				// The action goes where the fix is: out of credits opens Account (where
				// credits are added), not Speech voicing. Notices that predate
				// `settingsPanel` keep opening Speech voicing when `canOpenSettings` is set.
				const panel =
					notice.settingsPanel !== undefined
						? notice.settingsPanel
						: notice.canOpenSettings
							? "voice"
							: null;
				const action =
					panel === "account"
						? {
								label: t("ui.common.speech.voice_lock.add_credits"),
								onClick: () => openSettings({ panel: "account" }),
							}
						: panel === "voice"
							? {
									label: t("ui.common.speech.voice_lock.open_settings"),
									onClick: () => openSettings({ panel: "voice" }),
								}
							: undefined;
				// ONE slot for every Voice Lock notice. With a per-code id, two different
				// endings in a row stacked as two toasts; now the newer one replaces the
				// older in place. `action` is always passed, even as `undefined`: Sonner
				// merges an update into the toast it replaces, so an omitted key would
				// leave the previous notice's button on a notice that has none.
				const show =
					notice.severity === "info" ? showInfoToast : showWarningToast;
				show(message, { id: "computer-voice-lock", action });
			},
		);
		return () => {
			unsubscribeMenu?.();
			unsubscribeVoiceLock?.();
		};
	}, []);

	/*
	 * The console's blip, watched where the WINDOW is (design 12.2). R14's whole case
	 * is a command finishing while the pane is closed, and the pane is unmounted then
	 * - so the watcher cannot live inside it. It writes one thing: the marks the
	 * header's dot and the pane's rows paint.
	 */
	useConsoleAttention();

	// A notification click names a canonical conversation; opening it is the
	// whole effect. Any pending gate stays pending until an explicit in-app
	// answer, so a stray click can never approve anything.
	//
	// `setActiveSession` and nothing else: deliberately NO validating
	// `sessions.get` round trip here. `openSession` does that for a sidebar row,
	// where ~1.5 s against a click the user already committed to is the right
	// trade; on the notification path it is latency in front of the only thing
	// the user asked for, and the panel's own paint cache plus the stream's
	// snapshot answer the same questions. A conversation that turns out not to
	// exist lands on the transcript's named state instead (M6).
	const setActiveSession = useCanonicalSessionsStore(
		(state) => state.setActiveSession,
	);

	/*
	 * The conversation the app is DISPLAYING, which is not the same question as
	 * "which session is active" while a draft is staged: `stageDraft` leaves
	 * `activeSessionId` at the session the reader came from, so a reviewer that
	 * read only that field would answer with the old id on both sides of a draft
	 * and an agent's `reveal: "session"` would claim a pane over a draft.
	 * `panelSessionIdOfView` is the app's own answer to this question and is read
	 * here rather than re-derived (design §10.4's "the pane opens only if the app
	 * is displaying that session").
	 */
	// Reuse `capabilities` read above rather than mounting a second observer.
	const aidaCapable = desktopFeatureEnabled(capabilities.data, "aida", 1);
	const durableAida = useAidaTarget(aidaCapable);
	const aidaGreetingRequested = useAidaGreetingRequested(
		durableAida.data?.session_id,
	);
	const displayedSessionId = useCanonicalSessionsStore((state) => {
		const draft = state.activeDraftKey
			? state.drafts[state.activeDraftKey]
			: undefined;
		return panelSessionIdOfView(
			state.activeDraftKey,
			draft?.sessionId,
			state.activeSessionId,
		);
	});
	const setConsoleActiveSurface = useUiPreferencesStore(
		(state) => state.setConsoleActiveSurface,
	);
	useEffect(() => {
		const unsubscribe = window.api?.desktop?.onOpenConversation?.(
			(sessionId, surface) => {
				/*
				 * The START of the latency trace the design asks to report rather than
				 * to describe: the sibling mark is at the first painted transcript row
				 * (`canonical-transcript.tsx`), and the measure between them is the
				 * click-to-visible number. Marked HERE rather than in the transcript
				 * because this is the process's first knowledge of the click, which is
				 * the only honest beginning: everything after it is ours to lose.
				 *
				 * Only a click that NAMES a conversation starts a trace: a burst
				 * digest's click opens the catalogue (R1-2), which has no
				 * conversation row to paint, and a mark for it would sit there until
				 * some later open measured a row against it.
				 */
				if (sessionId !== null) {
					performance.mark("lop:open:requested");
					// The same click starts the logged per-switch trace. This entrance
					// switches through `setActiveSession`, not `openConversation`, so
					// it is marked here and only here - never twice for one click.
					beginOpenTrace(sessionId, "native");
				}
				// `null` is the catalogue: the store models "no active session" as
				// exactly this, so a digest click lands where all the burst's
				// conversations are listed rather than on one arbitrary member.
				setActiveSession(sessionId);
				//
				// A CONSOLE BANNER'S CLICK ALSO NAMES ITS SURFACE (design 12.3). Claiming the
				// unified Right Canvas for the Console tab and selecting that surface lands
				// the click on the terminal that finished rather than on whichever tab the
				// user left open. A surface that no longer exists (the app restarted) selects
				// the tab anyway: `pickActiveSurface` falls back to the session's own most
				// recent surface, which for a retained one is its recorded history with the
				// "ended" state - an honest landing rather than a no-op (§7.3).
				if (surface !== undefined && sessionId !== null) {
					setConsoleActiveSurface(surface);
					useCanvasStore
						.getState()
						.openCanvasTab(sessionId, CONSOLE_CANVAS_TAB);
				}
				navigate(sessionId === null ? "/chat" : `/chat/${sessionId}`);
			},
		);
		return () => unsubscribe?.();
	}, [navigate, setActiveSession, setConsoleActiveSurface]);

	/*
	 * A Team Bridge banner's click names an ORGANIZATION and a CONVERSATION. The
	 * target is HELD until the capability gate has answered: the route is mounted
	 * only for `team_bridge_conversations`, so navigating during the first
	 * capability read would fall through the catch-all and lose the click. Once
	 * the gate is open the route is the app's existing navigation path; the page
	 * consumes the two parameters once and clears them.
	 *
	 * THE WAKE-UP CARRIES NO PAYLOAD. Main parks the target and sends a signal;
	 * this effect PULLS the target, on mount and on every signal. That is what
	 * makes a click into a loading or reloading renderer survive: if the signal is
	 * dropped, the target is still in main, and the mount pull claims it. The pull
	 * is one-shot, so a normal launch pays one cheap IPC call and nothing else.
	 */
	useTeamBridgeNotificationOpen(bridgeState === "enabled", navigate);
	useOwnerAuditStartupScene(bridgeState === "enabled", navigate);

	/*
	 * AN AGENT'S `reveal`, handled in the shell because the shell is what knows
	 * which conversation is on screen (design §10.4).
	 *
	 * The push exists in main and had no client: `console_create {reveal:"session"}`
	 * answered `{revealed:true}` and the pane stayed closed, which is a lie the
	 * caller cannot see through. Two modes, and the difference is the whole of
	 * §10.4's focus-intent allowlist:
	 *
	 *   - `"session"` claims the pane ONLY when that session is the one being
	 *     displayed, so an agent cannot yank the user's viewport to another
	 *     conversation. It does not navigate, and that is the point of the mode.
	 *   - `"open"` was downgraded by main to `"none"` unless the app's window was
	 *     already focused — main owns that half because focus is a fact only it can
	 *     read — so what arrives here is an open request the app may honour. It
	 *     selects the conversation it names, for the same reason the banner's click
	 *     does: a pane claimed for a conversation the user is not looking at would
	 *     be a claim they cannot see.
	 *
	 * NEITHER MODE RAISES A WINDOW: `show`/`showInactive`/`focus` live in
	 * `window-raise.ts` alone, and the focus rule was already applied in main.
	 */
	useEffect(() => {
		const unsubscribe = window.api?.console?.onReveal?.((payload) => {
			if (payload.mode === "none") return;
			if (
				payload.mode === "session" &&
				payload.session_id !== displayedSessionId
			)
				return;
			if (payload.mode === "open") {
				// Typing: degrade to the `session` reveal, which does nothing for a
				// conversation that is not on screen.
				if (
					!consoleRevealMayNavigate({
						targetSessionId: payload.session_id,
						displayedSessionId,
						activeElement: document.activeElement,
						commandPaletteOpen: isCommandPaletteOpen,
					})
				)
					return;
				setActiveSession(payload.session_id);
				navigate(`/chat/${payload.session_id}`);
			}
			setConsoleActiveSurface(payload.surface);
			useCanvasStore
				.getState()
				.openCanvasTab(payload.session_id, CONSOLE_CANVAS_TAB);
		});
		return () => unsubscribe?.();
	}, [
		displayedSessionId,
		isCommandPaletteOpen,
		navigate,
		setActiveSession,
		setConsoleActiveSurface,
	]);

	// A consent banner's click, handled where the ROUTES are.
	//
	// A native banner is raised for a request the user cannot see (design 9.2), so its
	// click has to reach them wherever they are — and the browser surface's own
	// subscriber is unmounted on every other route, which is precisely the case the
	// banner exists for (review round 1, R8). The shell therefore owns the two halves
	// that only the shell can do: remember which request was named, and land the user
	// on it.
	//
	// WHERE IT LANDS is `consentClickTarget`'s rule and not this effect's (see that
	// function: the asking conversation when it is one the app can show, the browser
	// route otherwise), so the shell does the two things only it can — remember which
	// request was named, and navigate.
	//
	// The pane and not just the conversation: the named request has to be VISIBLE
	// when the window comes up, and the pane's tray is the surface that shows it
	// (`browser-surface.tsx` selects the named entry). `setActiveSession` is the same
	// one call the notification path makes, for the same reason: the store's own paint
	// cache and the stream's snapshot answer the questions a validating round trip
	// would, and a conversation that turns out not to exist lands on the transcript's
	// named state.
	//
	// THE RAISE IS NOT THIS EFFECT'S. Navigating a route is renderer work; no window is
	// shown, focused or activated here, and `src/main/window-raise.ts` stays the only
	// module that decides whether a window comes forward (design 11.4). The raise THIS
	// click makes happens in main, where the click actually arrives (`consent-click.ts`,
	// trigger `banner-click`), so this half is only ever "remember which request was
	// named, and land on it" — the change that made the click come forward at all did
	// not put a window call in the renderer.
	useConsentAttentionLifetime();
	/*
	 * The held sends a reader has walked away from are settled once at launch
	 * (`draft-resolution.ts` carries the why); the hook is idempotent per
	 * process.
	 */
	useHeldDraftResolution();

	useEffect(() => {
		const unsubscribe = window.api?.browser?.onConsentAttention?.((payload) => {
			// Read through `getState()` rather than a selector: this listener must not be
			// re-registered every time the session list changes.
			const target = consentClickTarget(
				payload.requesterSessionId,
				useCanonicalSessionsStore.getState().sessions,
			);
			noteConsentAttention(payload.entryId);
			if (target.kind === "browser") {
				navigate("/browser");
				return;
			}
			setActiveSession(target.sessionId);
			openConversationBrowserTab(target.sessionId);
			navigate(`/chat/${target.sessionId}`);
		});
		return () => unsubscribe?.();
	}, [navigate, setActiveSession]);

	/*
	 * `⌘N` / `Ctrl+N` starts a new chat, from wherever the user is — the other
	 * half of the promise the sidebar's New chat row prints as a key cap.
	 *
	 * ON THE DOCUMENT, and on the SHELL, for the reason the two halves have:
	 * `document` is where a press lands whatever has focus, including the
	 * composer, and the shell is the only component mounted on every route, so a
	 * cap that advertises "New chat" is not a claim about the chat page while
	 * the user is somewhere else. Which presses are NOT this shortcut's — the
	 * canvas's own `⌘N`, an open dialog or menu — is decided in
	 * `features/chat/new-chat-shortcut.ts`, so the rule is assertable without a
	 * DOM and the canvas's half of it shares one source with this one.
	 *
	 * `stageDraft(undefined, true)` and `navigate("/chat")`: exactly the two steps
	 * the sidebar row performs through the chat page's `stage`, and the same
	 * pair the agents page stages an entity chat with. Read through
	 * `getState()` rather than a selector so this listener is not re-registered
	 * by a re-render it has no use for.
	 *
	 * IT TAKES THE ROW'S OWN GATE, which is what makes "the two steps the row
	 * performs" true rather than nearly true: `catalogueReady` above is the same
	 * capability bit the row is disabled on. Without it the chord would stage a
	 * draft in the one state where the visible control refuses — no backend, or a
	 * backend older than `session_catalogue` v2 — and the shortcut would be
	 * claiming a capability the app has just said it does not have.
	 */
	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			/*
			 * The first-run wizard owns the window until it is answered, and it is a
			 * modal whose focus lands on its first control one frame after it opens.
			 * A press in that frame has `<body>` for a target, so the rule's own
			 * modal check cannot see it — and a draft staged behind a wizard the
			 * user has not finished would be waiting when they closed it.
			 */
			if (isOnboardingActive) return;
			if (!catalogueReady) return;
			// The temporary chord only where the core can create one: without the
			// capability the press is left unclaimed, as it was before.
			if (temporaryChats && shouldStartTemporaryChat(event)) {
				event.preventDefault();
				const store = useCanonicalSessionsStore.getState();
				store.setDraftTemporary(store.stageDraft(undefined, true), true);
				navigate("/chat");
				return;
			}
			if (!shouldStartNewChat(event)) return;
			event.preventDefault();
			// New Chat is an explicit handoff to the draft composer, not a
			// continuation of Back/Forward. Release the persistent control before
			// staging, including when the draft opens at the same /chat address.
			const previousFocus = document.activeElement;
			if (
				previousFocus instanceof HTMLElement &&
				desktopHistoryKeepsFocus(previousFocus)
			)
				previousFocus.blur();
			useCanonicalSessionsStore.getState().stageDraft(undefined, true);
			navigate("/chat");
		};
		document.addEventListener("keydown", onKeyDown);
		return () => document.removeEventListener("keydown", onKeyDown);
	}, [catalogueReady, isOnboardingActive, navigate, temporaryChats]);

	// Keep the startup telemetry mounted across placement changes. The
	// lazy chunk's fallback uses the same body boundary as its destination.
	const routePending = (
		<div
			data-workspace-route-pending=""
			data-workspace-safe-content={outletFullHeight ? "" : undefined}
			className="flex min-h-0 flex-1 items-center justify-center"
		>
			<Spinner size="lg" label={t("ui.common.loading.page")} />
		</div>
	);
	const routeBody = (
		<>
			<BackendStartupGate />
			<Suspense
				fallback={
					<>
						{/*
						 * The lazy Team Bridge chunk is still loading, but the shell has
						 * already swapped the navigation out: draw Back in the column
						 * now (round 1, m2) rather than an empty slab with no way out.
						 */}
						{routeOwnsSidebar && <TeamBridgeEarlyColumn />}
						{chatOwnsBody ? (
							<ChatWorkspace>{routePending}</ChatWorkspace>
						) : browserOwnsBody ? (
							<BrowserRoutePending>{routePending}</BrowserRoutePending>
						) : outletFullHeight ? (
							<WorkspaceFrame variant="full-height">
								{routePending}
							</WorkspaceFrame>
						) : (
							routePending
						)}
					</>
				}
			>
				{outletFullHeight ? (
					// Keep a failed split route in the same evenly padded inset frame as
					// pending and content. Navigation or the existing Retry can reset it.
					<ErrorBoundary
						resetKeys={[pathname, search]}
						fallbackRender={(props) => (
							<WorkspaceFrame variant="full-height">
								<div
									data-workspace-route-error=""
									data-workspace-safe-content=""
									className="min-h-0 flex-1 overflow-hidden"
								>
									<ErrorFallback {...props} />
								</div>
							</WorkspaceFrame>
						)}
					>
						{routeContent}
					</ErrorBoundary>
				) : (
					routeContent
				)}
			</Suspense>
		</>
	);

	return (
		<OnboardingProvider>
			<SessionNavigatorProvider navigate={navigateToSession}>
				{/*
				 * Isolated null-rendering sync hosts: keep desktop-feed, queued-ask
				 * attention, and auto-greet busy hooks from re-rendering <App />.
				 */}
				<I18nLocaleSyncHost />
				<SettingsIntentsSyncHost />
				<QueuedAskAttentionHost />
				<AidaFirstRunAutoGreetHost
					aidaCapable={aidaCapable}
					aidaState={durableAida.data}
					statusUpdatedAt={durableAida.dataUpdatedAt}
					onboardingSettled={onboardingDecision === "returning"}
					onboardingActive={isOnboardingActive}
					baseModalOpen={
						isCommandPaletteOpen ||
						isCreateAgentDialogOpen ||
						isLowCreditsDialogOpen
					}
					pathname={pathname}
					displayedSessionId={displayedSessionId}
					archiveEnabled={archiveEnabled}
					navigate={navigate}
				/>
				{/*
				 * SESSION VOICE'S CONTROLLER, at the root rather than in the chat page, so
				 * an exchange survives navigation: words sent from one route are answered
				 * aloud on any other. It renders nothing (`features/voice`).
				 */}
				<QwenVoiceController />
				{/*
				 * `relative` is load-bearing, not decoration.
				 *
				 * This root already declared `h-screen overflow-hidden`, which reads as
				 * a promise that nothing can scroll the document. It was not one: an
				 * `overflow` clip only applies to a descendant whose CONTAINING BLOCK is
				 * that element, and every ancestor here was `position: static`, so the
				 * absolutely positioned `sr-only` labels the app scatters through its
				 * lists resolved against the initial containing block and escaped the
				 * clip entirely. Their offsets are real layout positions, so a long
				 * sidebar pushed them past the viewport and stretched <html> behind an
				 * app that looks bounded.
				 *
				 * Measured in the running app: `documentElement.scrollHeight -
				 * clientHeight` was 308px with 20 escaping labels; making this element a
				 * containing block takes it to 0, and reverting restores 308. Fixing it
				 * here rather than at each label keeps one rule instead of one per
				 * `sr-only` call site.
				 *
				 * There is one more thing this element now does: the two full-bleed bands are
				 * its first children, in flow (D9), so it is a flex COLUMN whose first
				 * children may or may not be there and whose region keeps the rest of the
				 * window. The `relative` above is still exactly the job it was.
				 *
				 * The app's `position: fixed` elements are otherwise unaffected, and the
				 * reason is the rule rather than a count: `position: relative` establishes a
				 * containing block for `absolute` descendants only. `fixed` resolves against
				 * the viewport unless an ancestor carries `transform`, `filter`,
				 * `perspective`, `backdrop-filter`, `contain` or `will-change` of one of
				 * those - none of which is added here - so the floating alert, the update
				 * notification, the dialogs, the sheets and the command palette keep
				 * covering the window exactly as before. The two bands have LEFT that set: each
				 * one's own root `div` is a child of this column now rather than a `fixed`
				 * strip, which is the whole point of the change. Measured on the chat route in
				 * the
				 * running app (`docs/evidence/band-occlusion/`): two `fixed` elements with
				 * no band up, four with both bands up before this change - and the two bands
				 * are the difference. An earlier draft of this comment claimed there was one
				 * such element; there were eight, and the guarantee does not depend on how
				 * many.
				 *
				 * The `sr-only` utility itself is NOT at fault and must not be "fixed":
				 * its computed style matches the canonical definition exactly (absolute,
				 * 1x1, `overflow: hidden`, `clip-path: inset(50%)`, `margin: -1px`). It
				 * has no `top`/`left`, which is the point - the label stays at its static
				 * position so it reads in document order. That is only bounded if some
				 * ancestor is a containing block, which is the job this line does. The
				 * labels stay 1x1 and rendered afterwards, so screen readers still
				 * announce them; nothing is hidden, it is merely contained.
				 */}
				<div
					className="relative flex h-screen flex-col overflow-hidden"
					/*
					 * THE CHROME GATES MOVED TO `<html>` (this PR), and this element keeps only
					 * the fact the CSS cannot get anywhere else. They used to live here as
					 * `data-titlebar-platform`, computed from `navigator.platform` - which could
					 * not express the native-frame fallback (it knows the OS, not the mode),
					 * could not know where a Linux WM put its buttons, and did not exist until
					 * React mounted. `main.tsx` writes `data-chrome-platform|mode|fullscreen` on
					 * the document element before the first render, from main's own fact
					 * (`--lo-window-chrome`), and `useWindowChrome` keeps the live ones current.
					 * Root-level also lets the attribute rules reach PORTALED elements, which the
					 * command palette's Radix dialog is.
					 */
					/*
					 * A route-owned column is always docked (`ChatLayout`), whatever the
					 * preference says, so the titlebar must lay out for a docked column there.
					 */
					data-titlebar-sidebar-collapsed={
						isSidebarCollapsed && !routeOwnsSidebar ? "true" : "false"
					}
				>
					{/*
					 * THE TWO FULL-BLEED BANDS ARE THE SHELL'S FIRST CHILDREN, and this
					 * container is a COLUMN for exactly that reason (D9).
					 *
					 * They used to be `fixed inset-x-0 top-0`, rendered in here like every
					 * other child and painted OVER the layout. A fixed band does not displace
					 * the rows it covers - it makes them ABSENT - and the rows it covered were
					 * not decoration: measured on `main` with the compatibility band up, the
					 * pane's own first row (device y 29-68 for a 1380x868 viewport, dpr 2) and
					 * the sidebar search control's top rows (device y 96-106 of its 96-160)
					 * were band paint, and with the daemon-absent copy up the band covered
					 * device y 0-136 of the same window.
					 *
					 * A RESERVING INSET WAS THE OTHER CANDIDATE and lost on measurement rather
					 * than taste: the band's height follows its COPY (53 CSS px with one line
					 * against 68 with two, in the same window), so an inset would have to be
					 * measured from the band rather than chosen, and TWO bands can be up at
					 * once - both at the top of the window, both `fixed`, so the inset would
					 * have to sum 68 + 53 = 121 CSS px for the case
					 * `docs/evidence/band-occlusion/before/before-two-bands.png` photographs.
					 * In flow, a band takes its height out of this container instead: nothing
					 * can be covered at any band height, by construction, and the region below
					 * keeps the rest of the window.
					 *
					 * The trade-off, accepted knowingly: an in-flow band shifts the app down at
					 * the moment it appears, which is the moment the app is already announcing a
					 * state change. What that buys is that the band can never be the reason a
					 * row is missing.
					 *
					 * The frames and the rects behind every number above are in
					 * `docs/evidence/band-occlusion/`; the rig that takes them is
					 * `scripts/band-occlusion-evidence.mjs`.
					 */}
					{/*
					 * THE SHELL ROOT HAS NO STATUS SURFACE ANY MORE (§F2, D3).
					 *
					 * A connectivity band and a compatibility band used to mount here, above
					 * the window's own region: they took their height out of the shell at the
					 * top of the screen, over the sidebar rail and under the traffic lights,
					 * and each carried its own Retry for the same fact. §F2 moves both into
					 * the conversation pane - `chat-content.tsx` mounts the strip and the
					 * compatibility band under its top row - so the chrome above the app
					 * belongs to the window and nothing else, and one live region states the
					 * connection instead of two.
					 *
					 * The region below keeps `flex-1 min-h-0 overflow-hidden`, which was
					 * written for the case where a band above it took height; with no band it
					 * is simply the shell's body, and the rule still holds for any surface a
					 * pane adds inside it.
					 */}
					{/*
					 * The app itself, in the space the bands leave. `flex-1 min-h-0` rather
					 * than `h-screen`: this element's height is the window MINUS whatever the
					 * bands above it took, and `min-h-0` is what lets it be smaller than its
					 * own content instead of pushing the shell past the window.
					 */}
					<div className="flex min-h-0 flex-1 overflow-hidden">
						{isCommandPaletteOpen && <CommandPalette />}
						{/*
						 * The Ctrl+Tab recent-session switcher. Mounted UNCONDITIONALLY beside the
						 * palette rather than gated on its own open state: the keyboard listener is what
						 * opens it, so a component that unmounted while closed would have nothing to
						 * listen with (the palette's own hook lives out here for the same reason). It
						 * renders null until a run paints, and answers to every route the window can
						 * show.
						 */}
						<SessionSwitcher />

						{/*
						 * The shell's presenter for the machine panels, so `/info`, `/usage` and
						 * `/analytics` are readable from any page: the chat pane presents them
						 * whenever it is mounted (it is the claimant), and this is the host for
						 * every route the pane does not own. Mounted here rather than inside the
						 * chat route because that is the whole point — a panel that needs no
						 * conversation must not need a pane either.
						 *
						 * It lives in the REGION rather than in the column above it, because the
						 * thing it presents is app content and not a band: it renders `null`
						 * with no panel up, and with one up it renders a Radix `Dialog`, which
						 * portals to `document.body` — so the region's `overflow-hidden` cannot
						 * clip it. What the placement does have to preserve is that this host
						 * mounts BEFORE `<main>`: effects fire child-first in tree order, and
						 * the ordering is what keeps a panel request from being decided before
						 * the pane's own claim runs (see `panel-outlet.tsx`).
						 */}
						<PanelOutlet />

						<ModelsInitializer />

						{/* The one ambient observer of the peers-inclusive catalogue: it keeps
					    the canonical store's remote rows current while this device is in a
					    network, and every mesh surface reads the same cache entry with
					    `poll: false`. Gated on the capability; the mount itself no-ops in
					    every other state. */}
						<PeersCatalogueSync enabled={meshState === "enabled"} />

						<OnboardingModal open={isOnboardingActive} />

						{/* The one "connect a model provider" dialog every surface opens
					    through `useConnectProviderStore` (empty chat, composer line,
					    the no-provider notice, the palette). Mounted once, here. */}
						<ConnectProviderDialog />

						{/* The one "change the interface language" dialog (i18n slice
					    B2): the palette asks `useLanguageDialogStore`, and the
					    settings row stays the canonical editor. Mounted once, here,
					    like the connect dialog above and for the same reason. */}
						<LanguageDialog />

						{/* Settings, as a dialog over whatever view is underneath. Every
					    entry point opens it through `useSettingsDialogStore`; mounted
					    once, here, like the dialogs above. */}
						<SettingsDialog />

						{/*
						 * THE ARCHIVE CONFIRMATION, mounted here and not in the chat pane (UX round
						 * 1, U1). Its doors are the sidebar row's control and menu item, `⌘⇧A`, a
						 * typed `/archive` and the pane header's item, and the first three work on
						 * EVERY route because the sidebar does: a dialog that only the chat pane
						 * hosted left a press from Settings staged with nothing to draw it, and the
						 * question then appeared, unprompted, on the next visit to `/chat` - a
						 * regression against the one-press write this act used to be. It renders
						 * nothing while no candidate is staged.
						 *
						 * GATED ON THE CAPABILITY like every other reader of the archive store: a
						 * backend without `session_archive` has no door that can stage a candidate,
						 * so the component would be dead code there.
						 */}
						{archiveEnabled && <ArchiveConversationDialog />}

						<UpdateNotification />

						{/*
						 * A phone asking to pair must be answerable from ANY route (pairing
						 * design v2 §4.2, decision 5): mounted here, above the router outlet,
						 * not inside the Mesh tray. Non-modal and focus-neutral; renders
						 * nothing, and reads nothing, without `features.phone_pairing`.
						 */}
						<PhonePairingHost />
						<GuardRequestNotice
							blocked={
								onboardingDecision !== "returning" ||
								isOnboardingActive ||
								isCommandPaletteOpen ||
								isCreateAgentDialogOpen ||
								isLowCreditsDialogOpen ||
								(aidaCapable &&
									(isAidaGreetingActive(durableAida.data) ||
										aidaGreetingRequested))
							}
						/>

						{/*
						 * A `navigator.credentials.get()` matching several passkeys has to be
						 * answerable from ANY route: the request arrives without the user's
						 * action, it expires in a minute, and the previous version rendered its
						 * chooser inside `BrowserSurface` — which is exactly the component that
						 * is NOT mounted when the user is somewhere else (agent review round 1,
						 * finding 1; UX round 1, U2). The consent band's attention handler above
						 * is the same decision made for the same reason.
						 */}
						<Suspense fallback={null}>
							<BrowserWebauthnPrompt />
						</Suspense>

						{/* Existing prompts own priority; this on-ramp never stacks with
					    onboarding, credits, palette or agent-creation consent, and it
					    waits while the displayed conversation is streaming or a composer
					    draft is staged (§5.3's busy rule). */}
						<AgentMessagesOnboardingHost
							displayedSessionId={displayedSessionId}
							archiveEnabled={archiveEnabled}
							baseBlocked={
								isOnboardingActive ||
								isLowCreditsDialogOpen ||
								isCommandPaletteOpen ||
								isCreateAgentDialogOpen ||
								(aidaCapable &&
									(isAidaGreetingActive(durableAida.data) ||
										aidaGreetingRequested))
							}
							sessionId={durableAida.data?.session_id ?? null}
						/>

						<LowCreditsDialog
							open={isLowCreditsDialogOpen}
							onClose={onLowCreditsDialogClose}
							onGoToConsole={openRadientConsole}
						/>

						<CreateAgentDialog
							open={isCreateAgentDialogOpen}
							onClose={closeCreateAgentDialog}
							onAgentCreated={handleAgentCreated}
						/>

						<ChatLayout
							sidebar={<SidebarNavigation />}
							insetRouteBody
							showDesktopNavigation
							/*
							 * `StripFeedKeeper` replaces the navigation's catalogue feed while it is
							 * unmounted, so the chat list and Aida's marks are current the moment
							 * the reader goes back (its own note says what it keeps alive).
							 */
							routeSidebar={
								routeOwnsSidebar && {
									keeper: <StripFeedKeeper />,
									label: t("ui.teamBridge.page.title"),
								}
							}
							content={
								<main
									data-workspace-outlet=""
									data-workspace-full-height={outletFullHeight ? "" : undefined}
									// Chat's legacy nested glass corrections still key on this scope.
									// The outlet itself never paints a backing under glass.
									data-glass-region={
										chatOwnsBody ? "canvas-backing" : undefined
									}
									className="panel-top-pad flex grow flex-col overflow-hidden"
								>
									{/*
									 * THE BAND ABOVE AN ORDINARY INSET IS PAINTED IN THE GUTTER ROLE
									 * (design round 7, D2). Under glass the outlet is transparent, so
									 * the 32px clearance above the frame showed bare window material
									 * while the side and bottom gutters (`.workspace-frame-shell::before`)
									 * carried the sidebar's surface - a hole along one edge only. This
									 * in-flow element takes back exactly the outlet's own pad (its CSS
									 * cancels it with a negative margin), so the frame stays at y32;
									 * it is a real element rather than a pseudo so the route-tops probe
									 * can read its paint. Only where the outlet draws the inset: Chat's
									 * tabs and Browser's chrome already fill the band, and full-height
									 * split routes start their panes at y0. It declares no app-region,
									 * so the lane's (or the route band's) drag surface is unchanged.
									 */}
									{outletWrapsRoute ? (
										<div data-workspace-top-band="" aria-hidden="true" />
									) : null}
									{/* Trailing caption buttons use this drag band on Windows/Linux.
								    It stays in flow on ordinary pages and overlays split paint.
								    macOS and leading WCO use ChatLayout's lane instead. */}
									{routeHasOwnChromeRow ? null : (
										<div data-chrome-route-band="" />
									)}
									<WorkspaceFrame inset={outletWrapsRoute}>
										{routeBody}
									</WorkspaceFrame>
								</main>
							}
						/>
					</div>
					{/* What a Team Bridge Touch ID prompt is confirming (local-operator
				    #4099, S-6). App-wide rather than on the Team Bridge page: any
				    local process can raise the prompt, so the person must see what
				    it is for - and that it was not started here - wherever they
				    are. Renders nothing while no prompt is up; a backend without
				    the frame never publishes one. Mounted unconditionally (security
				    S-5): the authorize route is gated by a different flag than the
				    Team Bridge page, and an idle host costs nothing. */}
					<TeamBridgeAuthorizeNotices />
				</div>
			</SessionNavigatorProvider>
		</OnboardingProvider>
	);
};

export default App;
