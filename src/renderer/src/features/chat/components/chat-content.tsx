import { BrowserPane } from "@features/browser/components/browser-pane";
import { CodeRequestsProvider } from "@features/code-review/code-requests-context";
import { CodeReviewPane } from "@features/code-review/components/code-review-pane";
import {
	summarizeCodeRequests,
	useCodeRequests,
} from "@features/code-review/hooks/use-code-requests";
import { ConsolePane } from "@features/console/components/console-pane";
import { useGuardSessionWorkControl } from "@features/guard/guard-session-work-bar";
import {
	DrawerAllConversations,
	DrawerBackToTop,
	DrawerTabs,
	DrawerUpdates,
	defaultDrawerTab,
	useSessionUnreadUpdates,
} from "@features/notifications/components/drawer-updates";
import { useNotificationDrawerTab } from "@features/notifications/drawer-tab-store";
import { useNotificationsEnabled } from "@features/notifications/notifications-api";
import { useProviderStatus } from "@features/providers/use-provider-status";
import { sessionAgentTarget } from "@shared/agent-avatar/agent-avatar-meta";
import type { AvatarMark } from "@shared/agent-avatar/avatar-presence";
import {
	desktopFeatureEnabled,
	desktopFeatureState,
	desktopKeys,
	useDesktopCapabilities,
} from "@shared/api/local-operator/desktop-hooks";
import type { AgentDetails } from "@shared/api/local-operator/types";
import { BackendCompatibilityBanner } from "@shared/components/common/backend-compatibility-banner";
import { PaneSlot } from "@shared/components/common/pane-slot";
import { ResizableDivider } from "@shared/components/common/resizable-divider";
import { SlotPaneNotice } from "@shared/components/common/slot-pane-notice";
import {
	type ComposerSendError,
	MessageInput,
	type MessageInputHandle,
} from "@shared/components/composer/message-input";
import { TabPanel } from "@shared/components/ui";
import type { CanonicalSessionHandle } from "@shared/hooks/use-canonical-session";
import { useServerOffline } from "@shared/hooks/use-connectivity-status";
import { useRadientCredentialProbe } from "@shared/hooks/use-credentials";
import type { SendOutcome } from "@shared/hooks/use-message-input";
import { usePairingCause } from "@shared/hooks/use-pairing-cause";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
/*
 * The mode-dependent classes on the canvas's wrapper below are the first
 * conditional class list in this file: every other one is a literal. `cn` rather
 * than a duplicated literal prefix, because the two modes share seven of their
 * eight classes and a copy is what drifts when one of them changes.
 */
import { openWorkspaceCanvasView } from "@shared/keymap/workspace-panel-actions";
import { cn } from "@shared/lib/utils";
import { useAsideStore } from "@shared/store/aside-store";
import { useCanonicalSessionsStore } from "@shared/store/canonical-sessions-store";
import { useCanvasStore } from "@shared/store/canvas-store";
import {
	type AskDrawerCloseOptions,
	BROWSER_PANEL_MIN_PX,
	CONSOLE_PANEL_MIN_PX,
	type ConsoleCommandIntent,
	EMPTY_RIGHT_SLOT_ROUTE,
	RUN_PANEL_MIN_PX,
	resolveRightSlotWidth,
	rightSlotPaneWidth,
	useUiPreferencesStore,
} from "@shared/store/ui-preferences-store";
import { isDevelopmentMode } from "@shared/utils/env-utils";
import { showErrorToast } from "@shared/utils/toast-manager";
import { useQueryClient } from "@tanstack/react-query";
import React, {
	type FC,
	type MutableRefObject,
	type ReactNode,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import {
	DRAFT_CONSOLE_OWNER,
	isDraftConsoleOwner,
} from "../../../../../shared/console-owner";
import type { DesktopCodeRequestRow } from "../../../../../shared/desktop-contract";
import {
	type CanonicalFrontendState,
	type CanonicalModel,
	goalCapability,
	goalPresent,
} from "../../../../../shared/desktop-session-contract";
import {
	linkedProjectTotal,
	useProjectReadsTurnRefresh,
	useSessionProjects,
} from "../../projects/hooks/use-projects-queries";
import { DelegatedCleanupNoticeBand } from "../../settings/components/delegated-cleanup-notice";
import { settleQueuedAdoption } from "../aside";
import { gateIsSecret } from "../ask-answer";
import {
	askApprovalPlacement,
	askCommandStillRunnable,
	fileAskCommand,
	readAskAgentPlacement,
} from "../ask-command-actions";
import type {
	AskAnswerAttempt,
	AskDismissReason,
	AskDraft,
	AskOutcome,
	AskScope,
} from "../ask-queue";
import {
	askAttentionCount,
	askComposerHoldsSecret,
	askQueueView,
	askSecretField,
	effectiveGate,
	fillSecretField,
} from "../ask-queue";
import { CanonicalTranscript } from "../canonical/canonical-transcript";
import type { UndeliveredTurn } from "../canonical/canonical-transcript";
import {
	type InlineAskReveal,
	inlineAsks,
	matchesInlineAsk,
} from "../canonical/inline-asks";
import { LiveUpdatesPausedBanner } from "../canonical/live-updates-paused-banner";
import {
	type MusicJobsLive,
	MusicJobsLiveContext,
	musicJobsLiveRowsOf,
} from "../canonical/music-generating-model";
import { openFrameFacts } from "../canonical/open-frame";
import { type SessionFile, indexedDocument } from "../canonical/session-files";
import {
	canonicalTranscriptSpeaks,
	canonicalTranscriptTerminal,
} from "../canonical/transcript-pane";
import { useMentionedFiles } from "../canonical/use-mentioned-files";
import { useSessionFiles } from "../canonical/use-session-files";
import { useUserAttachments } from "../canonical/use-user-attachments";
import { attachmentRefusals } from "../canonical/user-attachments";
import {
	workingLineClaimed,
	workingLineInputFor,
} from "../canonical/working-line-model";
import {
	CHAT_COLUMN_CONTAINER,
	CHAT_COLUMN_INSET,
	CHAT_MEASURE,
} from "../chat-measure";
import {
	CANVAS_PANE_MIN_PX,
	CHAT_PANE_MIN_PX,
	CHAT_SEAM_INSET_PX,
	RIGHT_SLOT_MAX_PX,
	askPanePresentation,
	canvasDockWidth,
	canvasPaneMode,
	rightSlotDividerContract,
} from "../chat-sidebar-layout";
import { temporaryDraftPlaceholderKey, temporaryInfo } from "../chat-temporary";
import type { DeliveryMode as ComposerDeliveryMode } from "../composer-send-key";
import type {
	DraftPickerDestination,
	DraftResolution,
} from "../draft-selection";
import { useFleetAsks } from "../fleet-asks";
import { useIsSmallChatView } from "../hooks/use-is-small-chat-view";
import { codeReviewPaneNotice, runPaneNotice } from "../right-slot-notices";
import type { SessionAskFrame } from "../session-asks";
import type { SettingsIntentsBand } from "../session-status/settings-intent-chips";
import type { Message } from "../types/message";
import { useAskOpenPolicy } from "../use-ask-open-policy";
import { openPathInCanvas } from "../utils/open-in-canvas";
import { AskDrawer } from "./asks/ask-drawer";
import type { AskCommandRequest } from "./asks/ask-panel";
import { Canvas } from "./canvas";
import { combinedFileCount } from "./canvas/attachment-items";
import { documentsForCanvas } from "./canvas/document-buffers";
import { tabFollowingClose } from "./canvas/tab-selection";
import { ChatHeader } from "./chat-header";
import type { HeaderIdentityData } from "./chat-header-identity";
import { ChatOptionsSidebar } from "./chat-options-sidebar";
import { ChatStatusStrip } from "./chat-status-strip";
import {
	CHAT_TAB_IDS,
	CHAT_TAB_PANEL_IDS,
	type ChatTabValue,
	ChatTabs,
} from "./chat-tabs";
import { ChatWorkspace } from "./chat-workspace";
import { DEFAULT_MESSAGE_SUGGESTIONS } from "./composer-suggestions";
import { DeleteConversationDialog } from "./delete-conversation-dialog";
import type { DirectoryWritePath } from "./directory-indicator";
import { MakeTemporaryDialog } from "./make-temporary-dialog";
import {
	OverviewCard,
	type OverviewCardTier,
	isOverviewSectionEnabled,
	resolveOverviewCardTier,
	useGoalStallObserver,
	useWireGoalUndoGuard,
} from "./overview";
import { RawInfoView } from "./raw-info-view";
import { type McpServerRow, type RunDetails, RunPanel } from "./run-details";
import { JobCancelPopover } from "./run-details/job-cancel-popover";
import { useJobCancel } from "./run-details/use-job-cancel";
import type { JobControls } from "./run-details/use-job-controls";
import type { McpRemedyControls } from "./run-details/use-mcp-remedy";
import type { MonitorControls } from "./run-details/use-monitor-controls";
import type { WakeControls } from "./run-details/use-wake-controls";
import type { AidaWakeIdentity } from "./run-details/wake-controls-model";
import type { SlashDispatchOutcome } from "./slash-dispatch";
import type { SlashCommandInvocation } from "./slash-submit";
import { QuestionDock } from "./trace/question-dock";

/**
 * Stable empty array fallback for `codeRequestsQuery.data?.rows` so
 * `<CodeRequestsProvider rows={codeRows}>` preserves memoized context identity
 * across streaming deltas on drafts, older backends, and initial load.
 */
const EMPTY_CODE_ROWS: readonly DesktopCodeRequestRow[] = [];

/**
 * Props for the ChatContent component
 */
type ChatContentProps = {
	workspaceNotice?: ReactNode;
	activeTab: "chat" | "raw";
	onTabChange: (tab: "chat" | "raw") => void;
	agentName: string;
	description: string;
	/** Held, not filled, until some source names the identity; see `ChatHeaderProps`. */
	descriptionPending?: boolean;
	/**
	 * The live session's identity for the header's two switchers; see
	 * `ChatHeaderProps.identity`. Passed straight through from the page (which
	 * owns the gate and the canonical stream), so this component never derives
	 * an identity question it cannot answer.
	 */
	identity?: HeaderIdentityData | null;
	/**
	 * The chat header's device control, composed by the page that owns the session
	 * and the draft; see `ChatHeaderProps.deviceSlot`, which explains why the header
	 * takes a node rather than the facts behind it.
	 */
	deviceSlot?: React.ReactNode;
	/**
	 * The New chat header's agent/team chip, composed by the page for a draft
	 * pane only; see `ChatHeaderProps.draftTargetSlot`.
	 */
	draftTargetSlot?: React.ReactNode;
	/**
	 * What the last move did, in the row under the header's band.
	 *
	 * A SEPARATE SLOT BECAUSE IT IS A SEPARATE PLACE: the chip answers "where does
	 * this run" in the title block, and the outcome of one move is a line under the
	 * header, where the transcript begins. Both are composed from ONE store keyed by
	 * this pane, so the two cannot disagree about what happened.
	 */
	deviceNotice?: React.ReactNode;
	/**
	 * Remote runs this conversation started, above the transcript.
	 *
	 * A THIRD SLOT BESIDE `deviceNotice` rather than part of it, because they report
	 * different requests: the notice is the outcome of a move, this is a run that keeps
	 * spending after the picker that started it closed. Both are composed from their own
	 * store keyed by this pane, so a surface never has to ask the other one what
	 * happened.
	 */
	remoteRuns?: React.ReactNode;
	/**
	 * The composer's hold during a move (§2.4), composed by the page from the same
	 * store as `deviceNotice`: the notice says what the move is doing under the
	 * header, the hold says it in the one place a user is about to type.
	 */
	deviceHold?: React.ReactNode;
	/**
	 * The session the header's inline rename writes to; see
	 * `ChatHeaderProps.renameSessionId`. Passed straight through from the page
	 * (which owns the `commands` capability gate), so this component never
	 * answers a capability question it cannot see.
	 */
	renameSessionId?: string;
	/** `ChatHeaderProps.renameSlotReserved`, passed straight through. */
	renameSlotReserved?: boolean;
	/**
	 * This pane created the conversation it shows (it mounted on a session-less
	 * draft and the mount held through the send). Its history is therefore proven
	 * empty before the first row from the press on (design round 1, D2): the
	 * older-history line says "Start of conversation" from its first frame rather
	 * than "Earlier history not loaded · Try again" until the first snapshot.
	 */
	createdHere?: boolean;
	onOpenOptions: () => void;
	/**
	 * The missing notice's way out, threaded from the page that owns `navigate`
	 * (agent review round 1 / QA round 1, Q1). The transcript stages the fresh
	 * draft through the store; this moves the ADDRESS with it. Optional because the
	 * transcript also renders on surfaces with no route (stories, the run panel's
	 * child reader), where there is nothing to navigate.
	 */
	onStartNewChat?: () => void;
	/** Creates a canonical session from the current draft for Guard work binding. */
	onCreateWorkSession?: () => Promise<string | null>;
	/** Navigates to a newly created and Guard-bound work session. */
	onOpenWorkSession?: (sessionId: string) => void;
	isOptionsSidebarOpen: boolean;
	onCloseOptions: () => void;
	agentId: string;
	/**
	 * The conversation agent's picture, or null when it has none; see
	 * `CanonicalTranscriptProps.agentAvatar` for why the page resolves it and this
	 * pane only forwards it.
	 */
	agentAvatar?: AvatarMark | null;
	/**
	 * The speaking agent's name, beside its picture, for the transcript mark's
	 * accessible name. NOT this pane's `agentName`, which is the conversation's
	 * title (the archive dialog and the header read it): a team chat's speaker is
	 * the team's manager, and a title is not a speaker.
	 */
	agentSpeakerName?: string | null;
	messages: Message[];
	isLoading: boolean;
	isLoadingMessages: boolean;
	isFarFromBottom: boolean;
	hasNewActivity?: boolean;
	messagesContainerRef: React.RefObject<HTMLDivElement>;
	scrollToBottom: () => void;
	rawInfoContent: string;
	onSendMessage: (
		content: string,
		attachments: string[],
		/** See `MessageInputProps.onSendMessage` - the echo seam's paint callback. */
		onEchoPainted?: () => void,
		/*
		 * Passed straight through to the page's `send`. See `MessageInputProps`
		 * for why the typed text travels beside the composed payload: the gate
		 * answer path must resolve an option ordinal against what the user typed,
		 * not against a payload a staged reply has already wrapped.
		 */
		typed?: string,
		/**
		 * See `MessageInputProps.onSendMessage` - the seam between the session
		 * being created and the message being admitted, which is where a
		 * credential handed over in a conversation's first message is stored.
		 */
		beforeAdmission?: (sessionId: string) => Promise<string | undefined>,
		/**
		 * See `MessageInputProps.onSendMessage`: how the box produced the message
		 * (`typed` / `dictated` / `mixed`). Forwarded verbatim to the page's
		 * `send`, which gates it behind `features.input_mode`.
		 */
		inputMode?: "typed" | "dictated" | "mixed",
		/**
		 * See `MessageInputProps.onSendMessage`: the per-call options of a send
		 * that is not the user's press in this pane (`originBound`). The SEVENTH
		 * argument, so the delivery mode below must follow it.
		 */
		options?: { originBound?: boolean },
		/**
		 * See `MessageInputProps.onSendMessage`: which delivery mode the press
		 * selected (`null` for plain Enter). Forwarded verbatim to the page's
		 * `send`, which resolves it against the settings default.
		 */
		delivery?: ComposerDeliveryMode | null,
	) => SendOutcome | Promise<SendOutcome>;
	/**
	 * Whether the page that owns `onSendMessage` APPLIES the seam it is handed
	 * (`MessageInputProps.admissionSeamHonoured`). True only for the chat pane,
	 * whose `send` forwards the seam to `admitChatDraft` and composes an aside's
	 * text through it; every other `ChatContent` caller leaves it false and keeps
	 * the composer's pre-seam behaviour.
	 */
	admissionSeamHonoured?: boolean;
	/**
	 * Whether the page that owns `onSendMessage` honours the SEVENTH argument's
	 * `originBound` (`MessageInputProps.dictatedAwayDelivery`). True only for the
	 * chat pane, whose `send` can post to a conversation that is not the one on
	 * screen; every other caller leaves it false and keeps the composer's
	 * mount-bound dictation byte for byte.
	 */
	dictatedAwayDelivery?: boolean;
	currentJobId: string | null;
	onCancelJob: (jobId: string) => void;
	agentData?: AgentDetails | null;
	messageInputRef?: React.Ref<MessageInputHandle>;
	/**
	 * The user has begun composing. Forwarded verbatim to the composer, which
	 * calls it on the textarea's own onChange; the POLICY of what that triggers
	 * (at most one speculative runtime warm per session) lives in
	 * `useWarmSession`, not here.
	 */
	onComposerInput?: () => void;
	/** Working directory for this conversation, shown on the composer's chip. */
	cwd?: string;
	/**
	 * The canonical session this pane is showing, or undefined for a draft.
	 *
	 * Threaded, not derived: the canvas's `conversationId` is its store key (the
	 * draft key before the session exists), while the code-memory panel needs
	 * the identity a backend route can resolve. See `CanvasProps.sessionId`.
	 */
	sessionId?: string;
	/**
	 * The CONSOLE this pane is showing — a conversation's id, or the pending
	 * local draft's owner (`DRAFT_CONSOLE_OWNER`) while the pane is still a
	 * draft view.
	 *
	 * A SEPARATE PROP FROM `sessionId` BECAUSE THEY STOP AGREEING MID-SEND (QA
	 * round 1's Q1, UX round 1's U1): the draft's first send patches the created
	 * session id onto the draft row before the message is admitted, so `sessionId`
	 * names a conversation the pane has not been adopted into yet. The transcript
	 * half of this component must follow that id (it is where the message will
	 * land), while the console pane must keep reading and creating under the
	 * pending owner — the surfaces are still there, and main moves them only on an
	 * accepted message. Read as `sessionId ?? DRAFT_CONSOLE_OWNER`, the pane would
	 * have switched to the new conversation's empty console on the create's
	 * answer, and a REFUSED first send left the user with “no console” while both
	 * of their shells were running. Derived once by the page
	 * (`consoleOwnerForView`) so every console reading below — the listing, the
	 * open request, liveness, the unseen marks — asks about one owner.
	 *
	 * Absent means “derive it from `sessionId`”, the legacy reading, for callers
	 * that have no draft (the Storybook panes).
	 */
	consoleOwner?: string | null;
	/**
	 * How many turns the canonical stream has seen end, forwarded to the canvas
	 * so the code-memory panel can re-read when a cell finishes; see
	 * `CanvasProps.turnTerminal`. Undefined on the legacy path, where there is no
	 * canonical stream to take the signal from.
	 */
	turnTerminal?: number;
	/**
	 * How many top-level runs (`agent_end`) the canonical stream has finished.
	 * Used by per-run refreshes (`useUserAttachments`, `useProjectReadsTurnRefresh`)
	 * so multi-step tool rounds do not refetch on every intermediate `turn_end`.
	 */
	runsEnded?: number;
	/** Present only while the session is a draft; see `MessageInputProps`. */
	/** How the chip's commit is applied; see `MessageInputProps.cwdWritePath`. */
	cwdWritePath?: DirectoryWritePath;
	/**
	 * A working-directory move is in flight for this session; see
	 * `MessageInputProps.cwdPending`.
	 *
	 * Threaded through here rather than read from a store because this component
	 * is a pure pass-through for the composer's props: the value belongs to the
	 * session pane that owns the move, and a second reader of it would be a second
	 * answer to "is this session's chip settled".
	 */
	cwdPending?: boolean;
	/**
	 * Whether the backend has accepted the move in flight; see
	 * `MessageInputProps.cwdPendingAccepted`.
	 */
	cwdPendingAccepted?: boolean;
	/** Why the chip is read-only here, per cause; see `MessageInputProps`. */
	cwdReadOnlyReason?: string;
	/** A failed send, rendered against the composer; see `ComposerSendError`. */
	sendError?: ComposerSendError;
	/**
	 * The pane's stop question, rendered in the composer's band beside the
	 * control that raises it.
	 *
	 * It used to be the pane column's FIRST child - above the header, the
	 * transcript and the composer - so pressing Stop (or Escape) inserted a
	 * ~120px block at the opposite end of a full-height pane, shifting the
	 * conversation down and moving focus hundreds of pixels from the press
	 * (design D6, UX U7). A question about the composer's own Stop belongs
	 * where a failed send already renders: in the band directly above the box.
	 *
	 * An element rather than a boolean because the owner of the gate
	 * (`useSoundStopGate` in `chat-page.tsx`) already builds it; this pane only
	 * forwards it. Memoised at the source, so the composer's memo boundary sees
	 * one identity across stream flushes.
	 */
	soundStopConfirmation?: React.ReactNode;
	/**
	 * The session's readings and the dispatcher that opens their pickers.
	 * Forwarded verbatim to the composer; see `MessageInputProps`.
	 */
	sessionStatus?: {
		frontend: CanonicalFrontendState | null;
		/**
		 * The ask lane's resolved frame (see `canonical.asks`); forwarded to the
		 * composer so its chip reads the same queue as the drawer beside it.
		 */
		asks?: SessionAskFrame | null;
		/** Catalogue source locality; absence is not proof of local serving. */
		servingLocality?: "local" | "remote";
		onCommand?: (
			invocation: SlashCommandInvocation,
			anchor?: HTMLElement,
		) => void;
		/** The rungs `/effort` accepts; see `SessionStatusStripProps`. */
		effortEntities?: readonly unknown[];
		/** A chosen model the owner has not confirmed; see `SessionStatusStripProps`. */
		pendingModel?: CanonicalModel | null;
		/** Durable settings-intent chips (`features.settings_intents`); see `MessageInputProps`. */
		settingsIntents?: SettingsIntentsBand;
		/** A draft pane's readings, which have no session behind them. */
		draft?: boolean;
		/**
		 * Whether this DRAFT pane's model is resolved (UX round 1, U1).
		 *
		 * `true` exactly when the pane is a draft and its `sessions.preview` answer
		 * has arrived; `false` while that answer is pending or failed; absent for a
		 * pane with a session behind it, where there is nothing to resolve.
		 */
		draftResolved?: boolean;
		/**
		 * Open a model or effort picker for this DRAFT pane's own selection.
		 *
		 * Forwards to `SessionStatusStripProps["onOpenDraftPicker"]`, and is absent
		 * unless the backend advertises the capability — which is what leaves the two
		 * readings inert with today's copy on a backend that cannot honour a pick.
		 */
		onOpenDraftPicker?: (
			destination: DraftPickerDestination,
			anchor?: HTMLElement,
		) => void;
		/**
		 * Where a draft's resolution IS, while it has no reading yet; see
		 * `SessionStatusStripProps["draftResolution"]`.
		 */
		draftResolution?: DraftResolution;
		/**
		 * The readings are the last ones the session reported, held across a
		 * transient stream gap. Forwarded verbatim to the composer; see
		 * `SessionStatusStripProps["held"]`.
		 */
		held?: boolean;
		/**
		 * The readings are Frame-1 cached metadata from the in-memory paint cache
		 * while the live snapshot is still in flight (round 4, D2b). Forwarded
		 * verbatim to the composer beside `held`.
		 */
		cached?: boolean;
		/**
		 * The readings were DROPPED at a spent retry budget rather than never
		 * painted. Forwarded verbatim to the composer; see
		 * `SessionStatusStripProps["readingsDropped"]` (task-17, U4).
		 */
		readingsDropped?: boolean;
		/**
		 * Whether the backend advertises `features.cost_channels`; forwarded to
		 * `SessionStatusStripProps["costChannels"]`, which owns the rules. Read by
		 * the pane (`useDesktopCapabilities`) and told to the strip for the same
		 * reason `held` is told: the strip calls no query hooks itself.
		 */
		costChannels?: boolean;
	};
	/**
	 * The command dispatcher the composer splices an inline command into, with
	 * its outcome handed back. Forwarded verbatim; see
	 * `MessageInputProps.onSlashCommand` for why the outcome matters.
	 */
	onSlashCommand?: (
		invocation: SlashCommandInvocation,
	) => Promise<SlashDispatchOutcome>;
	/**
	 * Whether this pane can address a session — the dispatcher's own question,
	 * forwarded verbatim to the composer. See `MessageInputProps.paneHasSession`.
	 */
	paneHasSession?: boolean;
	/** See `MessageInputProps.reserveConversationChrome`. */
	reserveConversationChrome?: boolean;
	/**
	 * The dispatcher's own note surface, borrowed by the composer so a staged
	 * reassembly and an unanswerable name list can say what happened. Forwarded
	 * verbatim; see `MessageInputProps.onSlashNote`.
	 */
	onSlashNote?: (text: string) => void;
	/**
	 * §F3's per-message failure state, computed by the page that owns the draft
	 * (it is the page that also owns the `send` door and the composer handle the
	 * two controls use).
	 *
	 * THIS PANE, NOT THE PAGE, decides whether the line is drawn: the address is
	 * a transcript record id, and only this component holds the transcript. The
	 * rule is the record's presence - a line addressed to a row that is not on
	 * screen is a claim about a message the reader cannot see, which is exactly
	 * the register §F3 exists to end.
	 */
	undelivered?: UndeliveredTurn | null;
	/**
	 * The canonical session this pane paints from. Required, not optional: the
	 * legacy job/message list went with the socket transport, so there is no
	 * second transcript a pane could fall back to. `chat-page.tsx` supplies it
	 * for every mount, live conversation or draft alike.
	 */
	canonical: {
		view: CanonicalSessionHandle;
		/**
		 * THE SESSION'S ASK FRAME, resolved ONCE by the page from the two reads that
		 * can answer for it (`session-asks.ts`): the canonical snapshot when it
		 * carries a claim, and the index-backed aggregate while a resumed
		 * conversation's checkpoint is still claimless.
		 *
		 * `null` means the read is still in flight, which the drawer words as
		 * "Reading the asks…" - never as the unsupported-runtime sentence. All four
		 * ask surfaces in this pane read this field (and no longer re-derive the
		 * queue from `view.frontend`), so they cannot disagree about whether the
		 * queue is readable.
		 *
		 * Undefined only for a caller that owns no page (a story/rig); the pane then
		 * falls back to `view.frontend`, which is the pre-fix reading and is why the
		 * field is optional rather than a break for every mount.
		 */
		asks?: SessionAskFrame | null;
		/**
		 * Whether the owner's turn is still ALIVE - read through the hold:
		 * `(frontend ?? heldFrontend)?.streaming`, defined once in the page that
		 * owns the prop (`chat-page.tsx`).
		 *
		 * WHY THE PAIR, and who reads it: a receipt gap nulls `frontend` and keeps
		 * the last reading in `heldFrontend` (both gap arms in
		 * `use-canonical-session.ts`), and for a busy session that recurs every
		 * ~1.5-4 s - so reading the raw field blanked the in-flight claim on every
		 * reconnect, and for the whole stretch of a flapping link, while the work
		 * on the far side ran the entire time (operator report, 2026-10-07).
		 * Round 1 measured where the split it shipped kept biting: through a gap
		 * the line claimed a running turn while Stop was absent, Esc sent nothing
		 * (three presses, zero `/interrupt` requests on the wire), and Enter sent
		 * the wire shape that PARKS a message sent during a live turn - so the
		 * claims, the controls and the send mode all read this one pair now, and
		 * the page's own note carries the worst case that accepts.
		 *
		 * The readers here: the transcript's working line and the composer's hint
		 * (the claims), the Stop control the composer draws from
		 * `canonicalStop.active`, the aside adopt gate, and the skew line on a
		 * backend that cannot interrupt.
		 */
		turnAlive: boolean;
		/**
		 * The resolved default busy-send mode (`delivery.busy_default`), read at
		 * render from the shared settings query. The composer's busy placeholder
		 * and send hint name what Enter does, and they must name the mode the page
		 * will resolve, not a hard-coded steer.
		 */
		busyDefaultMode?: ComposerDeliveryMode;
		/**
		 * The Stop press's own window: `"pending"` from the press until its
		 * receipt or its bound; `"awaiting-end"` once a receipt confirmed the
		 * cancel but the stream has not yet shown the turn ending (the rung must
		 * not fall back to narrating `running bash` mid-teardown - design round
		 * 1's D1); `"unconfirmed"` when the press ended with no answer at all
		 * (the bound fired and the outcome is unknown); null otherwise.
		 *
		 * ONE fact with three phases rather than two booleans, because "pending
		 * and unconfirmed" is not a state: a receipt resolves the press, and only
		 * a lost answer leaves it unknown. The page owns the state machine
		 * (`chat-page.tsx`); the readers here are the working line's `stopping`
		 * rung and the stopped band's gate - a band must not claim a stopped turn
		 * from a press whose outcome was never confirmed.
		 */
		stopOutcome?: "pending" | "awaiting-end" | "unconfirmed" | null;
		/**
		 * True while the sentence standing in the composer is the DISPUTED idle
		 * one (UX round 2, U9): an `idle` receipt arrived while the pane's held
		 * claim still said a turn was alive, so the claim stays - the work may be
		 * real - but the rung withholds its clock for exactly as long as the pane
		 * is admitting it cannot vouch for a duration. The page folds this from
		 * the notice's own kind (`chat-page.tsx`), so the sentence and the
		 * withheld clock are one fact with one lifetime.
		 */
		idleDisputed?: boolean;
		admitting?: boolean;
		/**
		 * A send this conversation has admitted and that has produced nothing yet.
		 *
		 * Distinct from `admitting`, which is the composer-side window in which a
		 * send is being issued and the text is still the user's. This one spans the
		 * whole wait, from the send until the owner paints something, so it covers
		 * the cold engage the user actually waits through — and it is what the
		 * transcript's working line, the pane's own emptiness and the composer's
		 * placeholder all read. See `working-line-model.ts` for the copy rule.
		 */
		starting?: boolean;
		/**
		 * The record this send painted, which every clear measures from. Null only
		 * when no send is admitted.
		 */
		startingAfterId?: string | null;
		/**
		 * Whether the admitted send is still in its CREATE hop (no session yet), and
		 * when the claim began - the two facts the wait line's label and clock read.
		 * See `WorkingLineInput.startingSession`/`startingSince`; passed through
		 * untouched, because both readers below derive their state from one input
		 * builder and must not be handed different facts.
		 */
		startingSession?: boolean;
		startingSince?: number | null;
		onStop: () => void;
		/** Only the media card, after its charge warning was accepted. */
		onConfirmedStop?: () => void;
		/**
		 * Whether this backend can interrupt a turn (`session_interrupt`), as
		 * opposed to ending the session.
		 *
		 * Here rather than read from the capabilities hook again: the page that owns
		 * `onStop` owns the gate, and this pane's only job is to decide whether the
		 * control exists at all. FALSE means no Stop control and no Escape
		 * accelerator - never a fallback to the session-stop route, which kills the
		 * session the button does not promise to kill.
		 */
		stopAvailable: boolean;
		/**
		 * What the last interrupt left running, or null.
		 *
		 * Passed through untouched: the sentence is authored where the request and
		 * its receipt are (`chat-page.tsx` via `interrupt-turn.ts`), and re-deriving
		 * it here would be a second copy of the same wording.
		 */
		stopNotice: string | null;
		/**
		 * Answer the pending `ask` gate with an option's label.
		 *
		 * Travels beside `onStop` because it is the same kind of thing: a session
		 * action the transcript can trigger but does not own. `SessionPanel` holds
		 * the send lock and the error surface, so the answer has to be raised to
		 * it rather than posted from the row that was clicked.
		 */
		onAnswer?: (label: string) => void;
		/**
		 * Answer the pending `secret` gate with the dock's typed value.
		 *
		 * The secret field's sibling of `onAnswer`, raised to the same panel for
		 * the same reason: `SessionPanel` holds the send lock and the error
		 * surface, so the value has to reach it rather than post from the field.
		 * Absent where the surface cannot address an owner — the dock then
		 * renders the field disabled.
		 */
		onAnswerSecret?: (value: string) => void;
		/**
		 * What `SessionPanel` knows about the gate it just answered. Passed through
		 * untouched: the card's hold and its refusal sentence are decided where the
		 * request and its failure are, not re-derived here.
		 */
		answer?: { sending: boolean; refused: string | null } | null;
		/**
		 * Answer a QUEUED ask from a completed whole-ask draft (design §4/§5.2).
		 *
		 * The sibling of `onAnswer`, raised to `SessionPanel` for the same reason:
		 * the lock and the error surface live there, so the answer has to reach it
		 * rather than be posted from the panel that was clicked. It is a SEPARATE
		 * prop from `onAnswer` because the two bodies are different shapes on the
		 * wire - a gate answers one question by index + label, a queued ask answers
		 * the whole ask by id - and folding them would leave this pane deciding which
		 * machinery a payload belongs to from the ask it happens to render.
		 */
		onAnswerAsk?: (askId: string, answers: Record<string, string[]>) => void;
		/**
		 * THE COMPOSER'S "Put in secret field" DOOR, and the one difference from
		 * `onAnswerAsk` is its return value: the composer has to know what happened
		 * before it clears the box (or keeps the user's text and says why). The
		 * payload is the same, the lock is the same, the report is the same — a
		 * promise around the same call rather than a second route — and the mapping
		 * from this attempt to the confirm's outcome lives in `fillSecretField`
		 * (ask-queue.ts; agent review round 1, m3).
		 */
		onFillSecretAnswer?: (
			askId: string,
			answers: Record<string, string[]>,
		) => Promise<AskAnswerAttempt>;
		/** "No answer — decide yourself" for a queued ask. */
		onDeclineAsk?: (taskId: string) => void;
		/**
		 * CHANGE a recorded-but-undelivered answer (design §10, #1936).
		 *
		 * Raised to `SessionPanel` beside its two siblings, and for their reason: the
		 * shared lock and the refusal surface live there, so a revision has to reach
		 * it rather than be posted from the card that was clicked. Its body is the
		 * whole ask map like `onAnswerAsk` — the wire takes the same payload for both
		 * doors, plus the intent — so a per-question shape here would be the amend post
		 * §10 rules out.
		 */
		onReviseAsk?: (askId: string, answers: Record<string, string[]>) => void;
		/**
		 * Send an answer AS THE OPERATOR after main's native confirmation sheet
		 * (`AskPanelProps.onConfirm`); `revise` from the change form.
		 */
		onConfirmAsk?: (
			askId: string,
			answers: Record<string, string[]>,
			revise: boolean,
		) => void;
		/**
		 * PUT AN OPEN ASK AWAY without answering it (harness PR #2833, SA-D5).
		 *
		 * Raised to `SessionPanel` beside its three siblings for their reason: the
		 * shared lock and the refusal surface live there. ABSENT where the backend
		 * does not advertise `features.ask_dismiss` — the page gates it, and the panel
		 * then draws no button.
		 */
		onDismissAsk?: (askId: string, reason: AskDismissReason) => void;
		/**
		 * What `SessionPanel` knows about each queued ask it just answered, keyed by
		 * ask id: the sentence the owner refused with, or `null` while it is live - and,
		 * on a revision, whether one LANDED (`AskOutcome`'s own note: the wire cannot
		 * mark an accepted change, so the receipt is this surface's own record). The
		 * record also carries whether a refusal is the OWNER's verdict, which is what may
		 * shut §10's change door; a transport failure leaves that false and the door open
		 * (`AskOutcome.refusedByOwner`).
		 *
		 * Keyed rather than a single slot because a refusal belongs to ONE ask - a
		 * single slot would put the previous ask's sentence on the next one, which is
		 * the same defect the gate's per-question hold exists to avoid.
		 */
		askOutcomes?: Record<string, AskOutcome | undefined>;
		/*
		 * THE ASKS DRAWER'S LANE. `askExpanded` is the one flag the status-row chip, the
		 * asks door and the drawer all read, and the page owns it rather than the ask
		 * surfaces so they cannot disagree about whether the drawer is open. It says
		 * nothing about the composer: the main box is an ordinary conversation box
		 * whether the drawer is open or not (the reversal of design §5.0, R7), so
		 * there is no sentence or mode to pass it. `askDrafts` is the panel's own draft.
		 */
		askExpanded?: boolean;
		/**
		 * The toggle, CARRYING WHICH KIND OF CLOSE IT IS (#1079): the chip's own close asks
		 * for an empty slot, the page's Escape withdrawal does not. Forwarded to the
		 * status row's item untouched. See `AskDrawerCloseOptions`.
		 */
		onAskToggle?: (next: boolean, options?: AskDrawerCloseOptions) => void;
		askDrafts?: Record<string, AskDraft>;
		onAskDraftChange?: (askId: string, next: AskDraft) => void;
	};
	/**
	 * The session's derived subagent and to-do view model (`run-details.md` § 8),
	 * derived by the page that owns the canonical stream and handed down here for
	 * the run pane, the panel rail and the composer's status row. `null` on a
	 * draft and while the conversation's frame has not been read; it gates no
	 * door (the always-visible rail, D1) - the run pane opens either way, and with
	 * no model it draws a notice saying why (`runPaneNotice`).
	 */
	runDetails?: RunDetails | null;
	/**
	 * The session's configured MCP servers, for the panel's MCP section and the
	 * trigger's attention dot.
	 *
	 * Read by the page (`useRunPanelMcpServers`) rather than by either consumer,
	 * because the dot and the section must answer from ONE list: a trigger with
	 * its own copy could acknowledge a row the panel never drew. Empty when the
	 * capability is absent or nothing is configured, which is also what makes the
	 * section render as absence.
	 */
	mcpServers?: readonly McpServerRow[];
	/**
	 * Whether the read carries an operation that is still running.
	 *
	 * Threaded from the page (`use-mcp-servers.ts`) so the section can disable every
	 * other row's control while the backend's one grant runs. It comes off the
	 * document's `operations` rather than off the folded rows on purpose: a row
	 * exists only where the read carries a server, so an operation for a server that
	 * was removed or renamed still holds the lock while no row would show it (code
	 * review round 1, finding 5).
	 */
	mcpGrantRunning?: boolean;
	/**
	 * The panel's MCP remedy controls (`use-mcp-remedy.ts`).
	 *
	 * Read by the page, like the server list itself, and threaded down rather than
	 * taken inside the section: the controls address the ACTIVE session and write
	 * into the one query the trigger and the panel both read, so the page is the
	 * level that owns both facts.
	 */
	mcpRemedy: McpRemedyControls;
	/**
	 * The pane's monitor write controls (`use-monitor-controls.ts`), the same
	 * threading as `mcpRemedy`: the Monitors section's confirmation and refusal
	 * live in the section, and the write belongs to the level that owns the
	 * session identity.
	 */
	monitorControls: MonitorControls;
	/**
	 * The pane's wake write controls (`use-wake-controls.ts`), threaded exactly as
	 * `monitorControls` is: the wakes' confirmation and every record an attempt
	 * leaves live in the pane body, and the write belongs to the level that owns
	 * the session identity.
	 */
	wakeControls: WakeControls;
	/**
	 * The pane's JOB write controls (`use-job-controls.ts`), threaded exactly as
	 * the other two are: the video row family's cancel — its confirmation and the
	 * write's in-flight window — lives in the pane body, and the write belongs to
	 * the level that owns the session identity.
	 */
	jobControls: JobControls;
	/**
	 * What the pane knows about the chief of staff for the wakes guard
	 * (`wake-controls-model.ts`): her resolved session id, her display name,
	 * whether the capability negotiated, and whether the status read answered.
	 */
	wakeAida: AidaWakeIdentity;
	/**
	 * Whether a child's row can be opened: the `subagent_transcript` capability
	 * (`§ 10.2`). False leaves the roster visible and quiet rather than lit and
	 * inert.
	 */
	childrenOpenable?: boolean;
	/**
	 * Whether a child can be MESSAGED from its reader: the `subagent_messaging`
	 * capability (`docs/SUBAGENT_COMPOSER.md` § 5). Read by the page beside
	 * `childrenOpenable` and threaded the same way; false keeps the reader's
	 * read-only foot.
	 */
	childrenMessageable?: boolean;
	/**
	 * The composer's `@` affordance, folded by the page that owns both halves of
	 * the question (the harness's `references` capability and whether the next send
	 * is a steer) and forwarded verbatim to the composer. See
	 * `MessageInputProps.mentionsEnabled` for why it fails closed.
	 */
	mentionsEnabled?: boolean;
	/**
	 * Whether the connected harness is the reason the `@` affordance is absent, as
	 * opposed to a turn in flight — the two false states of the flag above.
	 *
	 * Forwarded verbatim to the composer, which is the only surface that can say it:
	 * see `MessageInputProps.mentionsUnsupported` for why the distinction has to come
	 * from the page that owns the capability answer (UX round 2, U12).
	 */
	mentionsUnsupported?: boolean;
	/**
	 * Per-child `subagent_*` pulse counters, from the canonical stream, for the
	 * reader's refresh cadence (`§ 5.3`).
	 */
	pulses?: Readonly<Record<string, number>>;
	/**
	 * Last measured pane dimensions carried across unkeyed `ChatPage` switches so
	 * freshly mounted conversation panels start on Render 1 with the exact
	 * `paneRowWidth` and `isSmallView` (no pre-paint `useLayoutEffect` double
	 * render or narrow-window `canvasDocked` flash).
	 */
	paneLayoutRef?: MutableRefObject<ChatPaneLayout>;
};

export type ChatPaneLayout = {
	paneRowWidth: number;
	isSmallView: boolean;
};

/**
 * ChatContent Component
 *
 * Displays the main chat content area with tabs, messages, and input
 */
// The composer only reads `messages.length` (to decide whether to show the
// first-run suggestions), so the canonical path hands it a stable sentinel
// rather than re-mapping every record into a legacy Message per token.
const EMPTY_MESSAGES: Message[] = [];
const CANONICAL_NONEMPTY: Message[] = [
	{ id: "canonical", role: "system", timestamp: new Date(0) },
];
/** One shared empty map, so an absent pulse prop costs no render churn. */
const EMPTY_PULSES: Readonly<Record<string, number>> = {};
const EMPTY_DIGESTS: readonly (string | null)[] = [];
/**
 * The composer band's only question is whether anything is painted ABOVE it,
 * and a readable failure notice counts: while the transcript is saying why it
 * cannot be read (and offering a way back), letting the band grow would take the
 * free height for a greeting the app has no business showing, and would put the
 * notice and the composer in competition for the same space.
 *
 * The SAME predicate drives the transcript's own collapse stand-down, so the
 * pane and the band cannot disagree about whether the pane has something to
 * say (design round 1, D3 added the reconnecting window to it: during the whole
 * retry budget the pane was 0px tall and the "Reconnecting" line was clipped,
 * while the band was free to paint the greeting over a conversation nobody had
 * read).
 */
const canonicalSpeaking = (
	canonical?: ChatContentProps["canonical"],
	/*
	 * Whether the pane's conversation is one THIS WINDOW no longer has - the state
	 * a confirmed delete puts it in before any read can answer, which the band has
	 * the same business in as the transport states above (a greeting offered over a
	 * conversation the user just deleted is the same mistake the cached and
	 * vanished cases were).
	 */
	gone = false,
): boolean =>
	Boolean(
		canonical &&
			canonicalTranscriptSpeaks({
				status: canonical.view.status,
				failure: canonical.view.failure,
				// The two states a click can paint, which are the band's business for
				// the same reason they are the pane's: a cached or vanished conversation
				// must not have the greeting offered over it. The rest of the pane's view
				// is not this predicate's question, so it is not handed over.
				stale: canonical.view.stale,
				missing: canonical.view.missing || gone,
			}),
	);

/**
 * The same question asked for the WORKING CLAIM: is the pane's statement one
 * that ENDS a claim (a state the stream cannot revise), rather than the
 * reconnecting window, which does not?
 *
 * The composer's hint and the transcript's rung must yield to the SAME
 * statements (review round 2, R2-3 asked for exactly that agreement), so both
 * read `canonicalTranscriptTerminal` and neither re-derives the exclusion; see
 * its doc for why a reconnect is deliberately not among the states that stand
 * the claim down (operator incident, 2026-10-07).
 */
const canonicalTerminal = (
	canonical?: ChatContentProps["canonical"],
	gone = false,
): boolean =>
	Boolean(
		canonical &&
			canonicalTranscriptTerminal({
				status: canonical.view.status,
				failure: canonical.view.failure,
				stale: canonical.view.stale,
				missing: canonical.view.missing || gone,
			}),
	);

const defaultCanvasState = {
	isOpen: false,
	openTabs: [],
	selectedTabId: null,
	files: [],
	// Read by the panel head, the view switcher and the canvas button, so the
	// fallback has to carry the field rather than lean on `undefined`.
	mentionedFiles: [],
};

/**
 * The run pane's own contract floor, in pixels: the design's range
 * (`docs/run-sidebar.md` § 8) starts at 320 (it used to carry a 420 default
 * between the floor and the ceiling; the slot's one default is 640 now).
 *
 * ONE home for that number, because it is the floor of THREE different things:
 * the width the divider lets the user DRAG the pane's preference down to, the
 * width flex may SHRINK the rendered pane down to when the row cannot host the
 * preference, and — since the #677 review round (D2) — the floor the slot's
 * RESOLVER holds the shared width to for this pane. The home is the STORE's
 * (`RUN_PANEL_MIN_PX`, beside `resolveRightSlotWidth`), because the resolver
 * needs it and the resolver cannot import this file; two literals would drift the
 * moment either moves, and the second thing above is the whole of the fix below:
 * a preference pinned as a floor is not a floor, it is a promise the row cannot
 * keep.
 *
 * THE OTHER END OF THE RANGE IS NOT THIS PANE'S ANY MORE: every right-slot pane
 * shares one ceiling (`RIGHT_SLOT_MAX_PX`, `chat-sidebar-layout.ts`), read at the
 * separators below and in the resolver, so a drag stored in this pane is a width
 * the browser, the console and the canvas can draw too.
 */

/**
 * The chat column's own floor, in pixels, as a fallback for the measured one.
 *
 * The column declares it as `min-w-[480px]` on the element beside the pane (§B1's
 * chat-pane minimum, and the first of §I's three yielding steps), and the
 * measurement below reads it back from that element's computed style rather than
 * trusting this number — the floor is what tells the pane's own divider how much
 * room the ROW can give it, and a constant here that drifted from the class would
 * silently re-open the divergence the divider fix closes. This is the fallback for a
 * computed style that cannot be parsed, not a second source.
 *
 * IT WAS 220 UNTIL §I, and the difference is visible: at 220 the canvas could dock
 * in a row that left the transcript 320px wide, which is the window width the
 * redesign's audit measured the pane at. `chat-sidebar-layout.ts`'s own 880 comment
 * has done the arithmetic with 480 since the spec was written; this is the commit
 * that makes the class agree with it.
 */
const CHAT_COLUMN_MIN_PX = CHAT_PANE_MIN_PX;

export const ChatContent: FC<ChatContentProps> = React.memo(
	({
		workspaceNotice,
		activeTab,
		onTabChange,
		agentName,
		identity,
		deviceSlot,
		draftTargetSlot,
		deviceNotice,
		remoteRuns,
		deviceHold,
		renameSessionId,
		renameSlotReserved,
		createdHere = false,
		onOpenOptions,
		onStartNewChat,
		onCreateWorkSession,
		onOpenWorkSession,
		isOptionsSidebarOpen,
		onCloseOptions,
		agentId,
		agentAvatar = null,
		agentSpeakerName = null,
		messages,
		isLoading,
		isLoadingMessages,
		isFarFromBottom,
		hasNewActivity = false,
		messagesContainerRef,
		scrollToBottom,
		rawInfoContent,
		onSendMessage,
		admissionSeamHonoured = false,
		dictatedAwayDelivery = false,
		currentJobId,
		onCancelJob,
		onComposerInput,
		agentData,
		messageInputRef,
		cwd,
		sessionId,
		consoleOwner: consoleOwnerProp,
		turnTerminal,
		runsEnded,
		cwdWritePath,
		cwdPending,
		cwdPendingAccepted,
		cwdReadOnlyReason,
		sendError,
		soundStopConfirmation,
		sessionStatus,
		onSlashCommand,
		onSlashNote,
		paneHasSession,
		reserveConversationChrome,
		canonical,
		undelivered = null,
		runDetails,
		mcpServers = [],
		mcpGrantRunning = false,
		mcpRemedy,
		monitorControls,
		wakeControls,
		jobControls,
		wakeAida,
		childrenOpenable = false,
		childrenMessageable = false,
		/*
		 * The composer's `@` affordance, folded by the page that owns both halves of
		 * the question (the harness's capability and the turn's own state) and
		 * forwarded verbatim. Absent means the composer offers no picker and paints no
		 * chip, which is the fail-closed reading of a caller that did not ask.
		 */
		mentionsEnabled = false,
		mentionsUnsupported = false,
		pulses,
		paneLayoutRef,
	}) => {
		// Copy stays live across a backend locale change without touching tab state.
		useI18nLocale();
		/*
		 * Hoisted always-mounted goal side effects (`redesign-spec.md` §3.5):
		 * MUST stay mounted unconditionally in `ChatContent` rather than inside
		 * `<OverviewCard>` so closing or minimizing Overview never drops
		 * stalled-goal transcript notes or allows a stale Clear-Goal Undo toast
		 * to overwrite a newer goal on the wire.
		 */
		useGoalStallObserver({
			sessionId,
			frontend: sessionStatus?.frontend ?? canonical?.view.frontend,
			onNote: onSlashNote,
		});
		useWireGoalUndoGuard({
			sessionId,
			frontend: sessionStatus?.frontend ?? canonical?.view.frontend,
		});
		/*
		 * The in-chat music generating card's live half (operator decision
		 * a-69e7): the SAME job rows the Jobs panel paints, keyed by job id, and
		 * the chat's own instance of the panel's confirm flow. A second
		 * `useJobCancel` rather than a reach into the panel's: the panel may be
		 * closed (its section is gated on open jobs and its own mount), and each
		 * instance confirms exactly the row it was handed, so a press on one
		 * card can only ever cancel that card's job.
		 */
		const musicJobCancel = useJobCancel({
			sessionId: sessionId ?? null,
			controls: jobControls,
			// Escape after a card's Cancel returns to that card's control (R15-3).
			controlAttribute: "data-music-cancel",
		});
		const musicJobCancelRequest = musicJobCancel.section.request;
		const runDetailJobs = runDetails?.jobs;
		const musicJobsLive = useMemo<MusicJobsLive>(
			() => ({
				// Successor observer rows (a cancel Core carried on) are indexed by
				// the music job they carry, so a card follows its paid outcome.
				...musicJobsLiveRowsOf(runDetailJobs ?? []),
				request: musicJobCancelRequest,
				loaded: runDetailJobs !== undefined,
			}),
			[runDetailJobs, musicJobCancelRequest],
		);
		/*
		 * THE COMPOSER'S TWO HOST SEAMS (the shared-composer lift). The credential
		 * probe and the credentials-cache invalidation used to live INSIDE
		 * `MessageInput`, as react-query reads - which made a provider a mount
		 * requirement for every document, and the shared composer must mount in
		 * the mini view's document, which carries none. The shell is the host for
		 * both: this component is always inside the app's provider, and the
		 * composer rendered below takes the answers as props, so a providerless
		 * consumer supplies its own instead.
		 */
		const recordingProbe = useRadientCredentialProbe();
		const queryClient = useQueryClient();
		const invalidateStoredCredentials = useCallback(
			(sessionId: string) =>
				queryClient.invalidateQueries({
					queryKey: desktopKeys.credentials(sessionId),
				}),
			[queryClient],
		);
		const chatContainerRef = useRef<HTMLDivElement>(null);
		const canvasContainerRef = useRef<HTMLDivElement>(null);
		/*
		 * WHETHER §F3's LINE IS ON SCREEN, which is one decision with two readers:
		 * the transcript (which draws it on the row it names) and the composer (which
		 * stands its own held paragraph down while the line speaks for the same
		 * failure). Computed once, here, because "the row exists" is a fact about
		 * this transcript and computing it twice is how the two surfaces drift.
		 */
		/*
		 * THE ONE GATE READING (agent review round 1, F3): with the legacy-mirror rule
		 * applied in ONE place, every reader below - the dock, the composer's two
		 * terms and the working line - sees the same value, so a mirrored ask cannot
		 * be drawn once, named as a gate, and answered by index all at the same time.
		 */
		const gate = effectiveGate(canonical?.view.frontend);
		const undeliveredOnScreen =
			undelivered !== null &&
			canonical.view.transcript.records.some(
				(record) =>
					record.kind === "user" && record.id === undelivered.recordId,
			)
				? undelivered
				: null;
		/*
		 * The conversation's own archive state, and the two capabilities that decide
		 * whether any of it is offered at all.
		 *
		 * Read HERE - the component that renders both the header and the dialog -
		 * rather than inside either of them, for the reason the header takes
		 * `fileCount` as a prop: the header is rendered by stories with fixtures and by
		 * the legacy path with nothing, and the store read has exactly one honest
		 * answer per session. `sessionId` is undefined on a draft, and a draft has no
		 * conversation to archive or delete, so every one of these is inert there.
		 */
		const capabilities = useDesktopCapabilities();
		// Whether to tell the user to connect a provider before they type; see
		// `useProviderStatus` for why this is false whenever it is not KNOWN.
		/*
		 * Both states, from the one rule: nothing connected at all, and a provider
		 * connected that this app cannot name a model for (UX round 5, U21).
		 */
		const { needsProvider, needsModel } = useProviderStatus();
		/*
		 * The composer's third "cannot send" fact (D4): the background service is
		 * not answering. A passive read of the query `ChatStatusStrip` polls; see
		 * `useServerOffline` for why it is one boolean and not the snapshot.
		 */
		const serverOffline = useServerOffline();
		const archiveEnabled = desktopFeatureEnabled(
			capabilities.data,
			"session_archive",
		);
		const deleteEnabled = desktopFeatureEnabled(
			capabilities.data,
			"session_delete",
		);
		const temporaryEnabled = desktopFeatureEnabled(
			capabilities.data,
			"temporary_chats",
		);
		/*
		 * THE RAIL'S LINKED-PROJECTS TOTAL: the same query (same key) the canvas's
		 * Projects view reads, so the door's number and the list cannot disagree
		 * and react-query serves both from one request. Gated like the view:
		 * an older backend, or a draft, is 0 and sends nothing.
		 */
		const projectsBySession = desktopFeatureEnabled(
			capabilities.data,
			"projects_by_session",
		);
		const runEndSignal = runsEnded ?? turnTerminal;
		/* The run-end refresh lives beside the read it keeps current (R1-3).
		 * Triggered on `runsEnded` (`agent_end`) so intermediate tool rounds stay
		 * quiet; invalidates this session's link list plus active project
		 * list/detail views while keeping other sessions' caches warm. */
		useProjectReadsTurnRefresh(
			runEndSignal,
			projectsBySession && Boolean(sessionId),
			sessionId,
		);
		/*
		 * WHETHER THE OWNER QUEUES AN ADOPT PRESSED MID-TURN (`aside_adopt_queue`,
		 * backend D4/D5). Read here, beside `turnAlive`, because this component hands
		 * the composer both halves of the adopt gate; without the key the panel keeps
		 * its idle-only rule exactly.
		 */
		const asideAdoptQueue = desktopFeatureEnabled(
			capabilities.data,
			"aside_adopt_queue",
		);
		/*
		 * A QUEUED ADOPT IS RETIRED BY WHAT THIS TRANSCRIPT SHOWS: the pair's rows
		 * arriving (the owner's history delta folds them by id) detaches it; a turn
		 * that ends without them starts the wait-then-re-read fallback, which says
		 * the aside was not added if they never come (`settleQueuedAdoption`). Here
		 * rather than in the composer because this component already re-renders on
		 * every transcript change and the memoised composer must not. Subscribed to
		 * a number (-1 when nothing is queued, else how many of the pair's ids are
		 * known), so a session with no queued adopt pays one primitive, and the ids
		 * arriving after the queued answer re-run the check.
		 */
		const asideQueued = useAsideStore((state) =>
			sessionId
				? (state.attached[sessionId]?.queued?.messageIds.length ?? -1)
				: -1,
		);
		const transcriptIndex = canonical.view.transcript.index;
		useEffect(() => {
			if (asideQueued < 0 || !sessionId) return;
			settleQueuedAdoption(
				sessionId,
				(id) => transcriptIndex.has(id),
				canonical.turnAlive,
			);
		}, [asideQueued, sessionId, transcriptIndex, canonical.turnAlive]);
		/*
		 * THE CODE REVIEW SURFACE'S CAPABILITY (`features.code_requests`, the
		 * design record §D.6's own key). Read here because this component is where
		 * the session's identity lives and the pane's mount must agree with the
		 * ledger's own query gate (`useCodeRequests` reads the same capability).
		 * Absent ⇒ the pane's slot shows a notice in place of `CodeReviewPane` (the
		 * rail's door is always present, D3), so the pane's polling query is never
		 * mounted: a read fired before the capability arrives would 404 against an
		 * older backend, the fail-closed rule the whole desktop plane follows. The
		 * STATE, not the boolean, because the notice words a pairing cause
		 * differently from a version gap.
		 */
		const codeReviewState = desktopFeatureState(
			capabilities.data,
			"code_requests",
		);
		/*
		 * THE PANE'S NOTICE when `CodeReviewPane` may not mount (D3), from the same
		 * state. The pairing cause and the read's error are only read to WORD it;
		 * neither gates anything here.
		 */
		const pairingCause = usePairingCause();
		const codeSlot = codeReviewPaneNotice({
			sessionId,
			state: codeReviewState,
			cause: pairingCause ?? null,
			loadError: capabilities.data ? null : capabilities.error,
		});
		const archived = useCanonicalSessionsStore((state) =>
			sessionId
				? (state.archiveFacts[sessionId]?.archived ??
						(state.sessionsById
							? state.sessionsById[sessionId]
							: state.sessions?.find((row) => row.session_id === sessionId)
						)?.archived) === true
				: false,
		);
		/*
		 * THE CONVERSATION THIS WINDOW HAS DELETED, read here rather than waited for
		 * from the wire.
		 *
		 * The pane's missing-session state used to arrive only as a 404 on the
		 * conversation's own stream, and a delete this window performed does not wait
		 * for one: the store knows (`forgotten`), and the pane therefore landed on an
		 * empty draft bound to an id that no longer exists - the header over `Untitled
		 * chat`, an enabled composer accepting a message that can only fail, and no
		 * statement anywhere that the conversation was deleted (UX round 1, U1). The
		 * state it lands on now is the ONE that already exists for this
		 * (`MISSING_SESSION_NOTICE_ID`), not a second one.
		 */
		const sessionGone = useCanonicalSessionsStore((state) =>
			sessionId ? state.forgotten[sessionId] !== undefined : false,
		);
		/*
		 * AND A CONVERSATION THE CATALOGUE CARRIES AGAIN IS NOT GONE, whatever an
		 * earlier read said (QA round 3, Q12).
		 *
		 * `canonical.view.missing` is a TRANSPORT state: it is raised by a 404 on this
		 * conversation's own stream and nothing on the wire takes it back - a resurrected
		 * conversation is not re-announced on the stream the 404 killed, because that
		 * stream is gone. So after a tombstone self-heals (the row comes back, which
		 * `forgotten` and the row's own presence both say) the pane the reader is
		 * ALREADY on kept drawing "This conversation is no longer on this machine" for
		 * as long as they stayed - QA measured it holding for 16s of samples and across
		 * a click on the row the route already names, and only the route change or a
		 * cold start cleared it.
		 *
		 * The catalogue's membership is this client's freshest claim about whether the
		 * conversation EXISTS, and it is the claim the row itself is drawn from: a row
		 * on screen beside a notice saying it is not on this machine is the app
		 * contradicting itself. Read here rather than folded into the view, because the
		 * view is about the TRANSPORT and this is about membership.
		 */
		const listedNow = useCanonicalSessionsStore((state) =>
			sessionId
				? (state.sessionsById
						? state.sessionsById[sessionId]
						: state.sessions?.find((row) => row.session_id === sessionId)) !==
					undefined
				: false,
		);
		/*
		 * THIS CONVERSATION'S AGENT PICTURE, for the header's mark (agent profile
		 * pictures, 2026-10-30). Primitive reads rather than one row read: the row
		 * object is stable, but subscribing to the whole catalogue here would
		 * repaint the header on every other conversation's status tick.
		 *
		 * OWNERSHIP IS THE ROW'S OWN ANSWER, through the one function the chat
		 * sidebar's pencil also reads (agent review round 1, M2). This used to be a
		 * literal `owned: true`, which offered an edit on a REMOTE row that the
		 * sidebar withheld - and whose href carried another device's agent id into
		 * this machine's `/agents` page. `sessionPictureEditable` answers it once,
		 * from `locality` (a remote conversation's agent belongs to the device that
		 * owns it, where this window cannot write) and a resolvable `agent_id`.
		 */
		/*
		 * PRIMITIVE SELECTORS, as the three it replaces were: a selector that returned
		 * the row (or the target object) would re-render this large component on every
		 * status tick of the row, where the picture's four inputs change rarely. Each
		 * reads `sessionAvatarTarget` for ITS field, so the values still come from the
		 * one reader the sidebar's pencil uses.
		 *
		 * THE AGENT IS THE ROW'S BOUND AGENT, NOT THE CHAT TITLE (QA round 1, Q-1).
		 * `agentName` above is what the header SHOWS (the conversation's title); the
		 * editor link needs the agent's own name, which the Agents page selects its
		 * pane by, so the two placements build the same href by construction.
		 */
		const avatarTarget = (
			state: ReturnType<typeof useCanonicalSessionsStore.getState>,
		) =>
			sessionId
				? sessionAgentTarget(
						state.sessionsById
							? state.sessionsById[sessionId]
							: state.sessions?.find((row) => row.session_id === sessionId),
					)
				: null;
		const avatarAgentId = useCanonicalSessionsStore(
			(state) => avatarTarget(state)?.agentId ?? null,
		);
		const avatarAgentName = useCanonicalSessionsStore(
			(state) => avatarTarget(state)?.agentName ?? null,
		);
		const agentAvatarSha = useCanonicalSessionsStore(
			(state) => avatarTarget(state)?.sha256 ?? null,
		);
		const agentAvatarOwned = useCanonicalSessionsStore(
			(state) => avatarTarget(state)?.owned ?? false,
		);
		/*
		 * TWO PREDICATES, BECAUSE THE TWO CONSUMERS WANT DIFFERENT ONES (agent review
		 * round 4, R4-2). The notice is about EXISTENCE and takes the catalogue's
		 * membership with it. The composer's refusal is about the STREAM: it exists to
		 * refuse a message that can only 404, so it keeps `view.missing` - the transport
		 * state - and the tombstone, and must not be cleared by a catalogue page that
		 * still lists an id whose own stream has 404'd.
		 */
		const gone =
			sessionGone || (canonical?.view.missing === true && !listedNow);
		const conversationUnavailable =
			sessionGone || canonical?.view.missing === true;
		/*
		 * A MEMOISED STOP, for the reason the credential probe above is memoised at
		 * its source: this object is handed to the composer, whose memo boundary
		 * compares props shallowly, and it used to be rebuilt inline on every
		 * render of this component - which is once per stream flush. Frozen on the
		 * values it is made of, so it is rebuilt exactly when one of them moves:
		 * `onStop` is the page's `stop` callback, stable since its own `useCallback`
		 * fix. It sits here, below `gone`, because one of its terms is the SAME
		 * terminal predicate the rung and the hint read (`canonicalTerminal`),
		 * which takes the membership half with it.
		 *
		 * THREE TERMS, each answering a round-1 finding: `stopAvailable` is the
		 * capability (absent means no control at all); `!terminalPane` is U6 - on
		 * a terminal pane (the failure notice, a conversation this machine no
		 * longer has, a cached page) the red square stayed an armed control that
		 * could only answer `nothing was running`, because the raw field kept
		 * painting while the frontend did - so the same
		 * `canonicalTranscriptTerminal` the rung and the hint yield to retires the
		 * control too; and `active` reads `turnAlive`, the pair (D2), so a gap
		 * no longer hides the control while the line claims the turn. `stopping`
		 * rides along for the composer's pressed-step placeholder (D6).
		 */
		const stoppingTurn =
			canonical?.stopOutcome === "pending" ||
			canonical?.stopOutcome === "awaiting-end";
		/*
		 * U10: the composer's `Stopping the turn` and the square's pressed hold
		 * yield the moment the FEED shows the turn over, not only at the receipt
		 * or the bound. Measured: with the receipt withheld, the line went and the
		 * band came up at +116 ms while the box kept saying `Stopping the turn`
		 * for the full 15 s - two surfaces in one viewport disagreeing, with the
		 * band's `Retry` directly above a box that claimed to still be stopping.
		 * The rung needs no such term (its overlay sits on a live state, and a
		 * live state cannot outlive the pair's fall); the placeholder has no live
		 * state of its own, so it takes the pair's own reading explicitly.
		 */
		const stoppingShown = stoppingTurn && canonical?.turnAlive === true;
		const terminalPane = canonicalTerminal(canonical, gone);
		/*
		 * THE OPEN FRAME'S FACTS, read off the page this pane's stream holds (see
		 * `open-frame.ts`). Memoised on the PAGE rather than derived at the JSX, so
		 * the transcript's collapse inputs move when the facts move and not once per
		 * render - the difference between one re-plan when the facts land and a
		 * fresh inputs object on every keystroke in the composer beside it.
		 *
		 * `null` (an old backend, a `building` answer, a peer's conversation) is the
		 * same value as "no facts" everywhere it is read, and the pane keeps today's
		 * condensation, align walk included.
		 */
		const openFrameForPane = useMemo(
			() =>
				openFrameFacts(canonical?.view.history) ??
				canonical?.view.cachedOpenFrame ??
				null,
			[canonical?.view.history, canonical?.view.cachedOpenFrame],
		);
		const canonicalStop = useMemo(
			() =>
				canonical?.stopAvailable && !terminalPane
					? {
							active: canonical.turnAlive,
							stopping: stoppingShown,
							onStop: canonical.onStop,
							onConfirmedStop: canonical.onConfirmedStop,
						}
					: undefined,
			[
				canonical?.stopAvailable,
				terminalPane,
				canonical?.turnAlive,
				stoppingShown,
				canonical?.onStop,
				canonical?.onConfirmedStop,
			],
		);
		const setSessionArchived = useCanonicalSessionsStore(
			(state) => state.setSessionArchived,
		);
		const requestArchiveConfirm = useCanonicalSessionsStore(
			(state) => state.requestArchiveConfirm,
		);
		/*
		 * The header's archive press, in the same register as the other routes
		 * (UX round 1, U2): the pane's menu item, the row's control and a typed
		 * `/archive` are ONE act. The pane stays open either way - archiving hides, it
		 * does not close - and the Undo all three offer is raised by the STORE, in the
		 * update that settles the write (design round 8, D27): raising it here instead
		 * put the accepted departure and the band that answers it in two commits, and the
		 * commit between them is where the list's extent dips below the reader's position.
		 *
		 * AND THE ACT GAINED A QUESTION (2026-09-30, D1): the header's item STAGES the
		 * candidate now instead of writing, exactly as `/delete` stages one, so all five
		 * doors end in the pane's one `ArchiveConversationDialog`. The two halves of this
		 * callback are therefore different acts rather than one write with a flag: the
		 * RESTORE still writes straight through - unarchive never confirms, on this
		 * surface or any other - while the ARCHIVE only asks. `fromRow: false` is what
		 * says the reader was not standing in the list, so the caret goes back to the
		 * menu that shut rather than to a successor row.
		 */
		const archiveFromHeader = useCallback(
			(next: boolean) => {
				if (!sessionId) return;
				if (!next) {
					void setSessionArchived(sessionId, false, agentName);
					return;
				}
				requestArchiveConfirm({
					sessionId,
					fromRow: false,
					fromHeader: true,
					title: agentName,
				});
			},
			[sessionId, agentName, setSessionArchived, requestArchiveConfirm],
		);
		/*
		 * TEMPORARY CHATS (`features.temporary_chats`). The row's `temporary` is the
		 * core's answer; on a DRAFT (no session yet) the switch lives on the draft row
		 * the pane is keyed on (`agentId` is the draft key there), and the create
		 * carries it. Every read is gated, so an older core renders nothing new.
		 */
		const temporaryRow = useCanonicalSessionsStore((state) =>
			temporaryEnabled && sessionId
				? ((state.sessionsById
						? state.sessionsById[sessionId]
						: state.sessions?.find((row) => row.session_id === sessionId)
					)?.temporary ?? null)
				: null,
		);
		const temporaryInfoNow = temporaryInfo(
			{ temporary: temporaryRow },
			temporaryEnabled,
		);
		const draftTemporary = useCanonicalSessionsStore((state) =>
			temporaryEnabled && !sessionId
				? state.drafts[agentId] === undefined
					? undefined
					: state.drafts[agentId]?.temporary === true
				: undefined,
		);
		// A draft aimed at a peer cannot be temporary (contract §8 deferred: the
		// core answers 422), so the switch is shown off and disabled there.
		const draftPeer = useCanonicalSessionsStore((state) =>
			temporaryEnabled && !sessionId
				? Boolean(state.drafts[agentId]?.peer)
				: false,
		);
		const temporaryPlaceholderKey = temporaryDraftPlaceholderKey(
			draftTemporary === true && !draftPeer,
		);
		const setDraftTemporary = useCanonicalSessionsStore(
			(state) => state.setDraftTemporary,
		);
		const setSessionTemporary = useCanonicalSessionsStore(
			(state) => state.setSessionTemporary,
		);
		const [makeTemporaryOpen, setMakeTemporaryOpen] = useState(false);
		const writeTemporary = useCallback(
			async (next: boolean) => {
				if (!sessionId) return;
				const result = await setSessionTemporary(sessionId, next);
				// The core's own keyed sentence names the refusal (pinned, in a
				// project); a bare failure falls back to the app's generic line.
				if (!result.ok)
					showErrorToast(
						result.detail || t("ui.common.errors.desktop_refusal_placeholder"),
					);
			},
			[sessionId, setSessionTemporary],
		);
		const requestSessionDelete = useCanonicalSessionsStore(
			(state) => state.requestSessionDelete,
		);
		const hasDraftPeer = useCanonicalSessionsStore((state) =>
			!sessionId ? Boolean(state.drafts[agentId]?.peer) : false,
		);
		const isTemporarySession =
			temporaryEnabled &&
			(temporaryInfoNow !== null || (draftTemporary === true && !draftPeer));
		const isFreshSession =
			!hasDraftPeer &&
			(!sessionId ||
				(canonical
					? canonical.view.transcript.records.length === 0 &&
						!canonical.view.awaitingHydration &&
						!canonical.starting
					: messages.length === 0));
		const handleContinueInNewUnsharedSession = useCallback(() => {
			// Fresh unshared session without carrying history or draft text from the sealed work session.
			useCanonicalSessionsStore.getState().startNewChat();
			onStartNewChat?.();
		}, [onStartNewChat]);
		const guardWork = useGuardSessionWorkControl({
			sessionId,
			isFreshSession,
			isTemporary: isTemporarySession,
			onCreateWorkSession,
			onOpenWorkSession,
			onContinueInNewSession: handleContinueInNewUnsharedSession,
		});

		const isSmallView = useIsSmallChatView(
			chatContainerRef,
			paneLayoutRef?.current.isSmallView ?? false,
		);
		useLayoutEffect(() => {
			if (paneLayoutRef) paneLayoutRef.current.isSmallView = isSmallView;
		}, [paneLayoutRef, isSmallView]);

		/*
		 * THE RIGHT SLOT'S ONE WIDTH (#677), declared here because this is the
		 * first of the six panes to read it and every later cluster below reads
		 * the same value: one column, one width, whichever pane is on screen.
		 * `rightSlotWidth` in the store carries the rule (0 = unset, and unset opens
		 * every pane at the one `DEFAULT_RIGHT_SLOT_WIDTH`), and `rightSlotPaneWidth`
		 * is what holds that width to each pane's floor and the slot's one ceiling
		 * wherever this component draws it or hands it to a separator.
		 */
		const rightSlotWidth = useUiPreferencesStore((s) => s.rightSlotWidth);
		const setRightSlotWidth = useUiPreferencesStore((s) => s.setRightSlotWidth);
		const restoreDefaultRightSlotWidth = useUiPreferencesStore(
			(s) => s.restoreDefaultRightSlotWidth,
		);

		// Get canvas state for the current conversation
		const conversationId = agentId; // assuming agentId is the conversation ID

		/*
		 * THE TURN THE USER STOPPED (UX round 2, U7; spec §G3).
		 *
		 * `Esc` leaves one line where the turn ended — `Stopped`, at `text-meta`/`ink-dim`,
		 * with a retry — and never a failure-red row. The row-level half of that is the
		 * reducer's (`transcript-reducer.ts` reclassifies the call the interrupt killed, so
		 * the ledger's own row reads `interrupted` rather than `failed`); this is the
		 * sentence at the turn's end, which is what tells the reader the turn is over and
		 * gives them the one control that acts on it.
		 *
		 * THE FACT IS THE STORE'S and not this component's, because the press happens in
		 * `chat-page`'s interrupt handler and the receipt that confirms it is that
		 * handler's answer — see `stoppedTurns` for why the client has to record it at all
		 * and how long it lives.
		 */
		const stoppedTurnAt = useCanonicalSessionsStore((state) =>
			conversationId ? (state.stoppedTurns[conversationId] ?? null) : null,
		);
		/*
		 * WHAT A RETRY WOULD RE-SEND: the newest user turn on screen, or null when there
		 * is none.
		 *
		 * Read from the transcript rather than remembered at the press, because the press
		 * knows nothing the transcript does not: the turn being stopped is defined by the
		 * message that started it, and that message is a row. A turn stopped before any
		 * user row exists (an approval, a resume) therefore offers no retry rather than a
		 * retry that could send nothing — the honest half of §G3's control, and the same
		 * rule the rest of this pane applies to controls that would have no effect.
		 */
		const canonicalRecords = canonical?.view.transcript.records ?? null;
		const stoppedRetryText = useMemo(() => {
			if (guardWork.readOnly || stoppedTurnAt === null || !canonicalRecords) {
				return null;
			}
			for (let at = canonicalRecords.length - 1; at >= 0; at -= 1) {
				const record = canonicalRecords[at];
				if (record.kind === "user") return record.text;
			}
			return null;
		}, [guardWork.readOnly, stoppedTurnAt, canonicalRecords]);
		const showComposer =
			!guardWork.readOnly &&
			(Boolean(canonical) || !(isLoadingMessages && messages.length === 0));

		/*
		 * The Files panel's producer, called exactly once and here because this is
		 * the only component that holds BOTH halves it needs: the canonical
		 * transcript (`records`, the full loaded list rather than the painted
		 * window) and the canvas-store key (`conversationId`, which is `agentId`
		 * for a live session and the draft key for a draft - they differ).
		 *
		 * `cwd` comes off the canonical frontend, read the same way the working
		 * directory chip reads it, and is what lets a relative path in a tool
		 * argument be resolved against the session rather than guessed at.
		 */
		const canvasState = useCanvasStore((s) => s.conversations[conversationId]);
		const isCanvasOpen = useUiPreferencesStore((s) => s.isCanvasOpen);
		// The Files view is the only thing that drives the completeness scan: paging
		// the reader's own transcript is a visible side effect, and it happens
		// because the user asked to see every file rather than because a
		// conversation is mounted.
		const filesViewOpen =
			isCanvasOpen && (canvasState?.viewMode ?? "documents") === "files";

		/*
		 * The scan request, memoised on purpose. The hook's effect compares its
		 * dependencies by identity, and a fresh object literal per render (this
		 * component re-renders on every transcript delta) would re-run the scan
		 * effect on each of them.
		 */
		const hasCanonical = Boolean(canonical);
		const canonicalHasMore = canonical?.view.transcript.hasMore ?? false;
		const canonicalOldestId = canonical?.view.transcript.oldestId ?? null;
		const canonicalLoadOlder = canonical?.view.loadOlder;
		const canonicalLoadingOlder = canonical?.view.loadingOlder ?? false;
		const scanRequest = useMemo(
			() =>
				filesViewOpen && hasCanonical && canonicalLoadOlder
					? {
							active: true,
							hasMore: canonicalHasMore,
							oldestId: canonicalOldestId,
							loadOlder: canonicalLoadOlder,
							/*
							 * The reader's own paging state, passed through so the scan can tell
							 * its own page request apart from theirs: `loadOlder` answers both
							 * with the same `false`, and only one of them means the history is
							 * exhausted (round 2, R2-5).
							 */
							blocked: canonicalLoadingOlder,
						}
					: null,
			[
				filesViewOpen,
				hasCanonical,
				canonicalHasMore,
				canonicalOldestId,
				canonicalLoadOlder,
				canonicalLoadingOlder,
			],
		);

		// A capable backend owns membership: even an unsupported/error page is not
		// permission for a local scanner to probe a remote path. Wait for negotiation.
		// O(1) lookup via `sessionsById` instead of scanning `state.sessions`.
		const remoteFiles = useCanonicalSessionsStore((state) =>
			sessionId
				? state.placementFacts[sessionId]?.locality === "remote" ||
					(state.sessionsById
						? state.sessionsById[sessionId]
						: state.sessions?.find((row) => row.session_id === sessionId)
					)?.locality === "remote"
				: false,
		);
		const allowLegacyFiles =
			capabilities.data !== undefined &&
			!desktopFeatureEnabled(capabilities.data, "session_files") &&
			!remoteFiles;
		const filesScan = useMentionedFiles({
			conversationId,
			records: canonical?.view.transcript.records ?? null,
			cwd: canonical?.view.frontend?.cwd,
			// Generated media is fetched by (session, digest); a draft has no session
			// and so files no artifact tiles.
			sessionId,
			enabled: Boolean(
				canonical?.view.frontend &&
					!canonical.view.awaitingHydration &&
					agentId &&
					allowLegacyFiles,
			),
			scan: scanRequest,
		});
		const setOpenTabs = useCanvasStore((s) => s.setOpenTabs);
		const setSelectedTab = useCanvasStore((s) => s.setSelectedTab);
		const setFiles = useCanvasStore((s) => s.setFiles);

		/*
		 * `isCanvasOpen` is read once, above, by the Files view's own predicate; the run
		 * pane reads the same store field, so the rebase's duplicate of that line is
		 * dropped here rather than shadowing it (both sides had added the declaration
		 * for their own reason, which is what a union of the two sides has to settle).
		 */
		const isRunPanelOpen = useUiPreferencesStore((s) => s.isRunPanelOpen);
		const setRunPanelOpen = useUiPreferencesStore((s) => s.setRunPanelOpen);
		/*
		 * The pane's VIEW state — which of its two views is showing — and the reason it
		 * lives HERE rather than inside `RunPanel` (`§ 3.4`).
		 *
		 * The trigger's attention dot has to know whether the list is on screen, because
		 * a reader replaces the panel's body wholesale: acknowledging on "the panel is
		 * open" alone would mark a failure or a dropped MCP server as seen the moment it
		 * landed behind a reader the user was reading. This component renders BOTH the
		 * header (and therefore the trigger) and the pane, so it is the lowest point
		 * that can answer the question once for both.
		 */
		const [readerChildId, setReaderChildId] = useState<string | null>(null);
		/*
		 * THE READER'S PRESENCE, PUBLISHED TO THE LAYOUT STORE
		 * (`docs/SUBAGENT_COMPOSER.md` § 5): the "Split evenly" preset is a term in
		 * `resolveRightSlotWidth`, which cannot read this component's state, and
		 * the lane above the row resolves the same width from the store alone. One
		 * writer (here, where `readerChildId` lives), cleared on unmount so a
		 * conversation switch cannot leave the slot split over a roster.
		 */
		const setRunReaderOpen = useUiPreferencesStore(
			(state) => state.setRunReaderOpen,
		);
		const readerOpen = isRunPanelOpen && readerChildId !== null;
		useEffect(() => {
			setRunReaderOpen(readerOpen);
			return () => setRunReaderOpen(false);
		}, [readerOpen, setRunReaderOpen]);
		const rightSlotSplit = useUiPreferencesStore(
			(state) => state.rightSlotSplit,
		);
		const setRightSlotSplit = useUiPreferencesStore(
			(state) => state.setRightSlotSplit,
		);
		const readerSplit = useMemo(
			() => ({
				on: rightSlotSplit,
				onToggle: () => setRightSlotSplit(!rightSlotSplit),
			}),
			[rightSlotSplit, setRightSlotSplit],
		);
		/*
		 * Closing the pane drops the reader: the child belongs to one session's lineage,
		 * and a reader left set would acknowledge its row while nothing is on screen.
		 */
		useEffect(() => {
			if (!isRunPanelOpen) setReaderChildId(null);
		}, [isRunPanelOpen]);
		const openTabs = (canvasState ?? defaultCanvasState).openTabs;
		const selectedTabId = (canvasState ?? defaultCanvasState).selectedTabId;
		const files = (canvasState ?? defaultCanvasState).files;
		const overviewCardOpen = useUiPreferencesStore((s) => s.overviewCardOpen);
		const overviewCardMinimized = useUiPreferencesStore(
			(s) => s.overviewCardMinimized,
		);
		const overviewCardSections = useUiPreferencesStore(
			(s) => s.overviewCardSections,
		);
		const setOverviewCardMinimized = useUiPreferencesStore(
			(s) => s.setOverviewCardMinimized,
		);
		const overviewVisible = overviewCardOpen && !overviewCardMinimized;
		const overviewFilesEnabled = isOverviewSectionEnabled(
			overviewCardSections,
			"files",
		);
		// Gate backend file-index pagination on Canvas OR an expanded Overview
		// with its Files section enabled so cold opens skip eager `/files` scans
		// when neither surface shows files (`redesign-spec.md` §6.1).
		const indexedFiles = useSessionFiles(
			sessionId,
			isCanvasOpen || (overviewVisible && overviewFilesEnabled),
			turnTerminal,
		);
		/*
		 * The person's attachments, read ONCE here beside the file index.
		 * `enableWhenAttached` scans `canonicalRecords` once inside the hook
		 * instead of duplicating `attachmentsFromRecords` here, and `runEndSignal`
		 * refreshes per finished run rather than per intermediate tool step.
		 */
		const userAttachments = useUserAttachments(
			sessionId,
			canonicalRecords,
			runEndSignal,
			isCanvasOpen,
			{ enableWhenAttached: true },
		);
		/*
		 * What the inventory refused to copy out (Q1), for the transcript's
		 * sent-file cards and pictures - painted from loaded records, which carry
		 * no verdict of their own; keyed beyond the digest because an inline file
		 * has none (QA R5 Q2). Memoised so the memoised rows compare equal.
		 */
		const attachmentItems = userAttachments.items;
		// `verdicts` carries "not judged yet" (QA R6 Q3): no listing yet, or a
		// send the listing has not seen, withholds every path action.
		const attachmentVerdicts = userAttachments.verdicts;
		const refusedAttachments = useMemo(
			() =>
				attachmentRefusals({
					items: attachmentItems,
					verdicts: attachmentVerdicts,
				}),
			[attachmentItems, attachmentVerdicts],
		);
		const canvasMentionedCount = (canvasState ?? defaultCanvasState)
			.mentionedFiles.length;
		const indexedMode = indexedFiles.mode;
		const indexedTotal = indexedFiles.total;
		const indexedRows = indexedFiles.rows;
		const mentionedFileCount = useMemo(
			() =>
				combinedFileCount(
					indexedMode === "index" ? indexedTotal : canvasMentionedCount,
					indexedMode === "index"
						? indexedRows.map((row) =>
								row.ref.type === "artifact" ? row.ref.digest : null,
							)
						: EMPTY_DIGESTS,
					userAttachments,
				),
			[
				indexedMode,
				indexedTotal,
				indexedRows,
				canvasMentionedCount,
				userAttachments,
			],
		);

		const canvasFileCount =
			indexedFiles.mode === "negotiating" ||
			(indexedFiles.mode === "index" &&
				indexedFiles.state !== "ready" &&
				indexedFiles.total === 0)
				? null
				: mentionedFileCount;

		// The slot's ONE default while nothing has been dragged
		// (`DEFAULT_RIGHT_SLOT_WIDTH`, #872 follow-up): the run panel opens at the
		// same width as every other pane, so switching panes does not re-size the
		// slot. Once any pane has been dragged, the shared width is what every
		// pane renders — that is #677 — and `rightSlotPaneWidth` holds it to this
		// pane's floor (a width dragged from a smaller pane can never draw this one
		// under its own contract range, review round 1, D2) and to the slot's one
		// ceiling, so the drawn width and the separator's maximum are the same
		// band. `resolveRightSlotWidth` reads the same family for the canvas and
		// for the lane above the row.
		const effectiveRunPanelWidth = rightSlotPaneWidth(
			RUN_PANEL_MIN_PX,
			rightSlotWidth,
		);

		/*
		 * The browser pane: the third occupant of the same slot
		 * (`docs/design/browser-approval-ux.md` 7.3).
		 *
		 * Read here, beside `isRunPanelOpen`, because this component is what renders the
		 * slot and the header's Globe trigger has to answer "is the pane up" from the
		 * same field the slot renders from — a second source would let the trigger and
		 * the pane disagree about what is on screen.
		 */
		const isBrowserPaneOpen = useUiPreferencesStore((s) => s.isBrowserPaneOpen);
		const setBrowserPaneOpen = useUiPreferencesStore(
			(s) => s.setBrowserPaneOpen,
		);
		// Same shape as the run panel's above, and the same one default — held to
		// this pane's 480 floor: a shared width dragged down from the run pane's
		// 320 must never draw a page as a mobile column again (review round 1, D2),
		// and the separator below announces the same 480.
		const effectiveBrowserPanelWidth = rightSlotPaneWidth(
			BROWSER_PANEL_MIN_PX,
			rightSlotWidth,
		);

		/*
		 * The console pane: the FOURTH occupant of the same slot (design 6.1), read
		 * here for the reason the browser pane's block above states — the header's
		 * trigger and the pane must answer "is it up" from ONE field, or the trigger
		 * and what is on screen can disagree.
		 *
		 * The default is that same shape and the same number: the slot's one 640
		 * (`DEFAULT_RIGHT_SLOT_WIDTH`), which at the shipped face is exactly 80
		 * columns of the console's grid. The design's 100-column default (796) is
		 * gone: it drew only at windows past ~1580px, where a row had the room, and
		 * a dragged width, once there is one, is the shared one every pane renders
		 * (#677) - so the user can still reach 100 columns by dragging.
		 */
		const isConsolePaneOpen = useUiPreferencesStore((s) => s.isConsolePaneOpen);
		const isCodeReviewPaneOpen = useUiPreferencesStore(
			(s) => s.isCodeReviewPaneOpen,
		);
		/*
		 * THE ASKS DRAWER, the right slot's FIFTH occupant, read here for the reason the
		 * browser pane's block above states: the store owns the flag (the composer chip
		 * opens it, the composer's own routing reads it - see `chat-page.tsx`), and this
		 * component is what renders the slot it opens into. Reading it from the store
		 * rather than from the page's props is also what makes the slot's exclusion a
		 * construction: `setAskDrawerOpen` closes the canvas, this term closes the
		 * drawer when the canvas opens.
		 */
		const isAskDrawerOpen = useUiPreferencesStore((s) => s.isAskDrawerOpen);
		/*
		 * WHICH QUEUE THIS ROUTE'S DRAWER SHOWS. The route renders the SESSION scope
		 * only: the fleet scope is the SHELL's (see `chat-layout.tsx`), because it spans
		 * conversations and its entry point is drawn on every route. One flag, two
		 * homes, and the scope is what decides which home paints — so exactly one
		 * drawer can ever be on screen, by construction rather than by a guard.
		 */
		const askDrawerScope = useUiPreferencesStore((s) => s.askDrawerScope);
		/*
		 * `sessionId` IS PART OF THE MOUNT, NOT ONLY OF THE SCOPE (remediation round 1,
		 * U1). This mount is the CONVERSATION's own, and a draft has no conversation: with
		 * the store flag alone the session pane followed the user onto `New chat` (\u2318N)
		 * and parked there, painting the slot over a page with no subject, naming a
		 * scope it is not in and reading `Not read yet` forever - there is no frame on a
		 * draft to resolve, so nothing ever clears it. The flag is deliberately left
		 * alone: the drawer still follows the user back INTO a conversation, which is the
		 * behaviour the lane claims. A route with no session simply has no session pane to
		 * paint, and the shell's fleet mount is what a draft can show - which is the scope
		 * the draft's own door already opens.
		 */
		const sessionAsksOpen =
			isAskDrawerOpen && askDrawerScope === "session" && Boolean(sessionId);
		const setAskDrawerOpen = useUiPreferencesStore((s) => s.setAskDrawerOpen);
		const requestAskOpen = useUiPreferencesStore((s) => s.requestAskOpen);

		/*
		 * THE ASKS DOOR: the entry point the sidebar's `All asks` row used to be.
		 * #820/#835 moved it into this conversation's header, and #896 moved it again,
		 * onto the panel rail beside the four panel doors that open the same right
		 * slot - the rail item below and the header's `...` menu row are the two
		 * controls these derivations describe.
		 *
		 * THE SCOPE IS THE OPERATOR'S OWN SPLIT: inside a conversation the door and its
		 * count are THAT conversation's; at the top level - a draft, with no
		 * `sessionId` - they are the whole fleet's. The two readings are one expression
		 * so the count and the queue the press opens can never disagree about which set
		 * they describe, and the scope rides the SAME store seam the drawer already
		 * reads (`setAskDrawerOpen(open, scope)`) rather than a second scope written for
		 * the door.
		 *
		 * THE SESSION COUNT IS THE DRAWER'S OWN VIEW (`askQueueView`), not a second
		 * tally: a badge counting one set over a pane drawing another is the
		 * two-numbers-for-one-payload class the chip and the drawer already had to fix.
		 * `published` IS THE DOOR'S GATE, AND `asks !== null` IS NOT (remediation round 1,
		 * R3/Q1). The old read is the one the WIRE FIX retired: `askQueuePublished` says
		 * the capability is the presence of `asks` OR `asks_open`, so a live-but-EMPTY
		 * queue (`asks` absent, `asks_open: 0`) is an engine this runtime runs and its door
		 * must be offered - without it, the very frame the drawer's empty state documents
		 * had no entry point at all, and the two scopes disagreed about whether an empty
		 * queue gets a door (the fleet half beside it is offered at zero by design).
		 * Reading this lane's own field here, rather than re-deriving the rule, is what
		 * makes `askQueuePublished` the ONE vocabulary point it claims to be.
		 */
		/*
		 * THE SESSION'S ASK FRAME, RESOLVED ONCE BY THE PAGE (`session-asks.ts`).
		 * The fallback is only for a caller with no page (a story/rig): in the app
		 * this field is always supplied, and it is what keeps a claimless resumed
		 * snapshot from reading as a runtime that cannot queue asks.
		 */
		const askFrame =
			canonical.asks === undefined
				? (canonical?.view.frontend ?? null)
				: canonical.asks;
		const sessionAsksView = useMemo(() => askQueueView(askFrame), [askFrame]);
		/*
		 * THE CONSOLE'S SUBMIT GUARD for a suggested command's confirmed Run (QA
		 * round 1, Q1): the console pane beside this conversation asks it at
		 * pickup, and it answers from THIS conversation's ask view as it is at that
		 * moment — read through a ref so the guard stays one stable function and
		 * still sees the newest frame. The pane is scoped to this same
		 * `sessionId`, so this view is the one its intent's ask belongs to.
		 */
		const sessionAsksViewRef = useRef(sessionAsksView);
		sessionAsksViewRef.current = sessionAsksView;
		const allowCommandSubmit = useCallback(
			(intent: ConsoleCommandIntent) =>
				intent.sessionId === sessionId &&
				askCommandStillRunnable({
					rows: sessionAsksViewRef.current.rows,
					intent,
					placement: readAskAgentPlacement(sessionId),
				}),
			[sessionId],
		);
		/*
		 * THE ROW'S OWN WIDTH, which the canvas's mode, the ask sheet's geometry and the
		 * open policy's `covers-conversation` fact are all decided from (§I).
		 *
		 * Measured rather than computed from `window.innerWidth`: the row is the work area
		 * AFTER the sidebar has taken its width, and the sidebar is 0, 56 or 260 of those
		 * pixels depending on the band (`resolveSidebarLayout`) - so a window-width
		 * calculation here would re-derive a decision another module already owns, and
		 * would be wrong in exactly the two bands §I's order of yielding is about. The
		 * same idiom as the run panel's capacity above, for the same reason.
		 *
		 * It is measured whether or not a pane is open: a resize while the pane is closed
		 * has to be accounted for by the time it opens, and the observer is one element.
		 *
		 * IT LIVES HERE, ABOVE THE OPEN POLICY, because that policy takes the row's
		 * PRESENTATION as a fact (an auto-open below the dock breakpoint would cover and
		 * inert the conversation). The ref carries the same number to code that runs
		 * outside a render: the policy's decision runs in an effect, and a cached frame can
		 * take the view's one decision in the commit that first measures it, so a
		 * render-time value would answer with the pre-measurement row (0, i.e. docked)
		 * exactly where the answer matters.
		 */
		const runPanelRowRef = useRef<HTMLDivElement | null>(null);
		const chatColumnRef = useRef<HTMLDivElement | null>(null);
		const initialPaneRowWidth = paneLayoutRef?.current.paneRowWidth ?? 0;
		const [paneRowWidth, setPaneRowWidth] = useState(initialPaneRowWidth);
		const paneRowWidthRef = useRef(initialPaneRowWidth);
		const [overviewTier, setOverviewTier] = useState<OverviewCardTier>(() =>
			initialPaneRowWidth > 0
				? resolveOverviewCardTier(initialPaneRowWidth, null)
				: "sibling",
		);
		const overviewTierRef = useRef<OverviewCardTier>(overviewTier);
		overviewTierRef.current = overviewTier;
		const anyRightPaneOpen =
			isCanvasOpen ||
			isRunPanelOpen ||
			isBrowserPaneOpen ||
			isConsolePaneOpen ||
			isCodeReviewPaneOpen ||
			sessionAsksOpen;
		const prevRightPaneOpenRef = useRef(anyRightPaneOpen);
		const pendingOverlayAutoMinimizeRef = useRef(false);
		useLayoutEffect(() => {
			const wasOpen = prevRightPaneOpenRef.current;
			prevRightPaneOpenRef.current = anyRightPaneOpen;
			if (!anyRightPaneOpen) {
				pendingOverlayAutoMinimizeRef.current = false;
				return;
			}
			if (!wasOpen) {
				if (overviewTierRef.current === "overlay") {
					const prefs = useUiPreferencesStore.getState();
					if (prefs.overviewCardOpen && !prefs.overviewCardMinimized) {
						setOverviewCardMinimized(true);
					}
					pendingOverlayAutoMinimizeRef.current = false;
				} else {
					pendingOverlayAutoMinimizeRef.current = true;
				}
			}
		}, [anyRightPaneOpen, setOverviewCardMinimized]);
		useLayoutEffect(() => {
			const row = runPanelRowRef.current;
			const column = chatColumnRef.current;
			if (!row && !column) return;
			const measure = () => {
				if (row) {
					const width = row.getBoundingClientRect().width;
					const prev = paneRowWidthRef.current;
					paneRowWidthRef.current = width;
					if (paneLayoutRef) paneLayoutRef.current.paneRowWidth = width;
					if (width !== prev) setPaneRowWidth(width);
				}
				if (column) {
					// Observe `chatColumnRef` (the OUTER column container — NEVER the
					// inner transcript subcolumn) so entering `sibling` never shrinks
					// the observed element and cannot oscillate with `overlay`.
					const colWidth = column.getBoundingClientRect().width;
					if (colWidth > 0) {
						const nextTier = resolveOverviewCardTier(
							colWidth,
							overviewTierRef.current,
						);
						if (nextTier !== overviewTierRef.current) {
							overviewTierRef.current = nextTier;
							setOverviewTier(nextTier);
						}
						if (pendingOverlayAutoMinimizeRef.current) {
							pendingOverlayAutoMinimizeRef.current = false;
							if (nextTier === "overlay") {
								const prefs = useUiPreferencesStore.getState();
								if (prefs.overviewCardOpen && !prefs.overviewCardMinimized) {
									setOverviewCardMinimized(true);
								}
							}
						}
					}
				}
			};
			measure();
			const observer = new ResizeObserver(measure);
			if (row) observer.observe(row);
			if (column) observer.observe(column);
			return () => observer.disconnect();
		}, [paneLayoutRef, setOverviewCardMinimized]);
		/*
		 * THE PRESENTATION FACT, read live rather than at render: the row's first
		 * measurement is a layout effect, and a decision can run in the commit that
		 * first measures it, so a render-time boolean would answer the
		 * pre-measurement question (row 0, i.e. docked) exactly where it matters.
		 * `canvasPaneMode` is the one predicate, here read for its mode.
		 */
		const inOverlayPresentation = useCallback(
			() =>
				canvasPaneMode(paneRowWidthRef.current || Number.MAX_SAFE_INTEGER) ===
				"overlay",
			[],
		);

		/*
		 * THE QUEUED SECRET ASK'S COMPOSER HOOKUP (the operator's ask, `a-9e0c`).
		 *
		 * The composer used to REFUSE ALL TYPING while a secret-only ask waited, on
		 * the reading that an open box there is where a typed credential becomes a
		 * chat message. The operator overruled that: the secret is entered in the
		 * asks panel, and the chat should stay usable meanwhile. What replaces the
		 * lock is this pair — a sentence that says where the secret goes, and a
		 * confirm on a password-shaped send — because the hazard is real and the
		 * refusal was the wrong shape for it. `ask-queue.ts`'s
		 * `askComposerHoldsSecret` carries the decision itself.
		 *
		 * `onOpen` is the header asks control's own two calls, so the notice's door
		 * lands on the surface the header's does rather than on a second notion of
		 * "open the asks". The request is written as a CHORD (`via: "chord"`), which
		 * is the rail's spelling: the drawer latches the open as the user's and moves
		 * the keyboard into the card, the same entry move the header chip gets (UX
		 * round 1, U4). The `focus: false` arm exists for the paths that open the
		 * drawer as a RESULT rather than as a press - a refused "Put in secret field"
		 * must leave the caret in the box, not take it into the panel (QA round 1, Q3).
		 *
		 * THE THREE KINDS OF OPEN, and the sheet changes only the middle one (agent
		 * review round 2, M2-r2):
		 *
		 *  - A PRESS (`options` absent): a user pressed a control whose label says it
		 *    opens the panel - the notice's "Open asks", the multi-secret confirm's
		 *    "Open asks panel". It opens, and the request moves the keyboard into the
		 *    card in BOTH presentations: a labelled door that does nothing below the
		 *    breakpoint is a dead control.
		 *  - A QUIET RESULT (`focus: false, openInSheet: false`): a fill landed, the
		 *    composer already said so, and the act is DONE. Docked it opens beside the
		 *    box without taking the caret; under the sheet it does NOT open at all -
		 *    covering the conversation after a completed action is noise.
		 *  - A REFUSED RESULT (`focus: false`): the reason lives on the card and the
		 *    composer still shows its sentence. Docked, the panel opens and the caret
		 *    stays in the box. Under the sheet the box is `inert`, so the caret CANNOT
		 *    stay: the sheet opens and takes it, which is also what keeps
		 *    `secret_fill_refused` ("the asks panel shows why") true. Leaving it shut
		 *    would strand the keyboard on `<body>` and point at a panel nothing opened.
		 *
		 * IT RETURNS WHETHER THE OPEN TOOK THE KEYBOARD, so the composer knows whether
		 * to hand the caret back (`message-input.tsx`). A caller cannot know the
		 * presentation; this is the one place that does.
		 */
		const openAsksForSecret = useCallback(
			(options?: { focus?: boolean; openInSheet?: boolean }): boolean => {
				const sheet = inOverlayPresentation();
				if (sheet && options?.focus === false && options.openInSheet === false)
					return false;
				const takesFocus = options?.focus !== false || sheet;
				setAskDrawerOpen(true, "session");
				if (takesFocus) requestAskOpen("session", "chord");
				return takesFocus;
			},
			[setAskDrawerOpen, requestAskOpen, inOverlayPresentation],
		);

		const secretAsk = useMemo(() => {
			const head = sessionAsksView.head;
			if (!askComposerHoldsSecret(sessionAsksView) || head === null)
				return null;
			const field = askSecretField(head.ask);
			return {
				/*
				 * THE BINDING (agent review round 1, m1; QA round 1, Q2). The confirm records
				 * this key when it arms and hands it back on the press; `fillSecretField`
				 * refuses a mismatch, so a value typed for one ask cannot be posted to a
				 * different one that became the head meanwhile.
				 */
				key: field.key,
				/*
				 * ONLY A SINGLE-QUESTION SECRET ASK CAN BE FILLED BY THIS GESTURE. With more
				 * than one secret question the value names no question, so the door degrades
				 * to opening the panel and keeps the draft — posting it to an arbitrary
				 * question would be a guess about what the user meant, and the label says so
				 * (design round 1, D2).
				 */
				fillable: field.questionId !== null,
				onOpen: openAsksForSecret,
				onFill: (value: string, key: string) =>
					fillSecretField(
						head,
						key,
						value,
						canonical?.onFillSecretAnswer ??
							(async () => ({ status: "unavailable" as const })),
					).then((outcome) => {
						/*
						 * A LANDED VALUE OPENS THE DRAWER ONLY WHERE IT CAN DO SO WITHOUT
						 * TAKING THE CARET (`openInSheet: false`): in the overlay the sheet
						 * would cover the box the value just left, for a result the user
						 * already sees. The refusal path is the opposite case and lives in
						 * `message-input.tsx` (see `openAsksForSecret`).
						 */
						if (outcome === "sent")
							openAsksForSecret({ focus: false, openInSheet: false });
						return outcome;
					}),
			};
		}, [sessionAsksView, canonical?.onFillSecretAnswer, openAsksForSecret]);
		/*
		 * OPEN BY DEFAULT over pending asks (the open policy; `ask-open-policy.ts` states
		 * the six-rule contract it shares with the TUI, the relay and the native app).
		 *
		 * HERE, AND NOT IN `chat-page.tsx`, because this is the one mount that owns the
		 * drawer's lifetime: `sessionAsksOpen` below is what draws it, `handleCloseAskDrawer`
		 * is its close door, and this component is keyed by conversation (`SessionPanel
		 * key={mountKey}`, `panelMountKeyFor`: one mount per conversation, held through
		 * its own draft's admission), so a mount IS a "view" and coming back to a
		 * conversation is a new one. `chat-page.tsx` owns the composer's answer-mode routing, which this does
		 * not touch: the hook writes the same store flag a press on the chip writes, through
		 * the same writer, and nothing else. IT ALSO RETURNS the one sentence a policy open
		 * speaks to assistive tech (design review round 1, D1), rendered by the `<output>`
		 * the row mounts below - the hook owns both edges of it, so the region here is
		 * mounted before it ever has text and only its CONTENT changes.
		 */
		const asksAnnouncement = useAskOpenPolicy({
			sessionId,
			composerId: conversationId,
			view: sessionAsksView,
			/*
			 * THE PRESENTATION FACT (design 2026-11-03, D5): below the dock breakpoint the
			 * drawer is a sheet OVER the row and the covered content goes `inert`, so an
			 * auto-open there would cover and disable what the user is reading.
			 */
			overlayPresentation: inOverlayPresentation,
		});
		/*
		 * The same `FLEET_ASKS_QUERY_KEY` read the sidebar and the sessions list already
		 * make (react-query dedupes it), so the top-level count adds no second poll.
		 */
		const fleetAsks = useFleetAsks();
		const headerAsksSession = Boolean(sessionId);
		const headerAsksScope: AskScope = headerAsksSession ? "session" : "fleet";
		/*
		 * Both scopes count ANSWERABLE asks, so a lapsed one pulls no attention (D10, D11):
		 * the session read falls back to the tally only when its list is incomplete.
		 */
		/*
		 * THE DOOR COUNTS LIVE ASKS PLUS THIS CONVERSATION'S UNREAD UPDATES when the
		 * backend serves the reel (design § 18, contract § 6.5): one door answers
		 * "what does this conversation need from me?". Without the capability the
		 * second term is zero and the count is exactly today's.
		 */
		const notificationsEnabled = useNotificationsEnabled();
		const sessionUnreadUpdates = useSessionUnreadUpdates(
			sessionId ?? null,
			notificationsEnabled,
		);
		const drawerTab = useNotificationDrawerTab((state) => state.tab);
		const setDrawerTab = useNotificationDrawerTab((state) => state.setTab);
		const [inlineAskReveal, setInlineAskReveal] =
			useState<InlineAskReveal | null>(null);
		const handleInlineAskReveal = useCallback(
			(request: InlineAskReveal) => {
				// The question may have closed or the route changed between paint and press.
				// Never turn a stale press into the ordinary drawer's head-card intent.
				if (
					!canonical.onAnswerAsk ||
					!sessionAsksViewRef.current.rows.some(
						(row) =>
							row.canAnswer &&
							matchesInlineAsk(request.target, sessionId, row.ask),
					)
				)
					return;
				setDrawerTab("asks");
				setInlineAskReveal(request);
				setAskDrawerOpen(true, "session");
			},
			[canonical.onAnswerAsk, sessionId, setAskDrawerOpen, setDrawerTab],
		);
		const inlineAskItems = useMemo(
			() =>
				inlineAsks(
					sessionId,
					askQueueView(askFrame, canonical.askOutcomes, sessionId).rows,
				),
			[askFrame, canonical.askOutcomes, sessionId],
		);
		const inlineAskFeed = useMemo(
			() => ({
				sessionId: sessionId ?? null,
				items: inlineAskItems,
				onAnswer: canonical.onAnswerAsk ? handleInlineAskReveal : undefined,
			}),
			[canonical.onAnswerAsk, handleInlineAskReveal, inlineAskItems, sessionId],
		);
		const clearInlineAskReveal = useCallback((request: InlineAskReveal) => {
			setInlineAskReveal((current) => (current === request ? null : current));
		}, []);
		// An unconsumed landing belongs to this open, not a later visit to the route.
		useEffect(() => {
			if (
				inlineAskReveal &&
				(!sessionAsksOpen || inlineAskReveal.target.sessionId !== sessionId)
			) {
				clearInlineAskReveal(inlineAskReveal);
			}
		}, [clearInlineAskReveal, inlineAskReveal, sessionAsksOpen, sessionId]);
		const headerAsksCount = headerAsksSession
			? askAttentionCount(sessionAsksView)
			: fleetAsks.outstanding;
		const headerAsksOpen =
			isAskDrawerOpen && askDrawerScope === headerAsksScope;
		const fleetAsksOpen = isAskDrawerOpen && askDrawerScope === "fleet";
		/*
		 * THE ROUTE'S HALF OF THE SLOT'S TRUTH (#868): every gate this component
		 * mounts a right-slot pane behind, published once so the store's derivation
		 * (the lane's stop, the column's width, the header's reservation) answers
		 * from what THIS route can actually draw rather than from a flag that
		 * outlived its route.
		 *
		 * `mounted` is this effect's own act of being here; `session` is read from
		 * the same value the session drawer's own mount condition reads
		 * (`Boolean(sessionId)`), so the fact and the mount cannot drift. Every other
		 * pane mounts on any chat route - a pane that cannot act there mounts a
		 * notice instead (the always-visible rail, D2) - so `mounted` is the whole of
		 * their condition, and of every rail door's (`panelRailDoorPresent`).
		 *
		 * IT IS A LAYOUT EFFECT because the readers are in OTHER components (the
		 * chrome lane belongs to the SHELL, above this one): a passive effect would
		 * paint one frame of the previous route's answer - the stale band this issue
		 * is about - before correcting it, and a layout effect's synchronous
		 * re-render lands before the frame.
		 *
		 * The layout effect's ordering relative to its neighbours is not
		 * load-bearing - every reader is in another component, and a child's layout
		 * effects run before the parent's either way.
		 */
		const setRightSlotRoute = useUiPreferencesStore((s) => s.setRightSlotRoute);
		/* A boolean, not the id, is the effect's key: it only changes when the
		   answer does. */
		const hasSession = Boolean(sessionId);
		useLayoutEffect(() => {
			setRightSlotRoute({ mounted: true, session: hasSession });
		}, [setRightSlotRoute, hasSession]);
		/*
		 * The unmount reset: a route with no chat surface draws none of the five.
		 *
		 * IT RESETS UNCONDITIONALLY, which assumes ONE ChatContent per window
		 * (`SessionPanel key={mountKey}` is the only mount, and React runs the old
		 * tree's layout cleanup before the new tree's publish, so a swap ends
		 * published). A second concurrent instance would have to compare the store's
		 * facts with its own before resetting, or its unmount would release the slot
		 * under the other one.
		 */
		useLayoutEffect(
			() => () => setRightSlotRoute(EMPTY_RIGHT_SLOT_ROUTE),
			[setRightSlotRoute],
		);
		const setConsolePaneOpen = useUiPreferencesStore(
			(s) => s.setConsolePaneOpen,
		);
		const requestConsoleOpen = useUiPreferencesStore(
			(s) => s.requestConsoleOpen,
		);
		const effectiveConsolePanelWidth = rightSlotPaneWidth(
			CONSOLE_PANEL_MIN_PX,
			rightSlotWidth,
		);
		const setCodeReviewPaneOpen = useUiPreferencesStore(
			(s) => s.setCodeReviewPaneOpen,
		);
		/*
		 * THE CODE REVIEW PANE WEARS THE RUN PANEL'S FLOOR, deliberately (design §9
		 * gave the two one ladder): the pane draws the same kind of prose-and-figures
		 * rows the run panel does, so one floor is one number to keep true rather
		 * than two that can drift. `RUN_PANEL_MIN_PX` is the width the resolver's own
		 * `case "code"` uses, and the ceiling is the slot's one
		 * (`RIGHT_SLOT_MAX_PX`), so the divider's range and the drawn width agree by
		 * construction.
		 */
		const effectiveCodePanelWidth = rightSlotPaneWidth(
			RUN_PANEL_MIN_PX,
			rightSlotWidth,
		);

		/*
		 * How much THIS conversation's console has finished unseen, for the header's
		 * blip (design 12.2). Filtered by session because the trigger is in one
		 * conversation's header: a completion in another conversation's console must not
		 * light this one up.
		 *
		 * Read here rather than inside `ChatHeader` for the reason `browserAttentionCount`
		 * is: the marks are window state scoped to a conversation, and this component is
		 * where the conversation's identity lives.
		 */
		const consoleOwner = consoleOwnerProp ?? sessionId ?? DRAFT_CONSOLE_OWNER;

		const codeRequestsQuery = useCodeRequests(sessionId ?? null, {
			visible: false,
			sessionLive: false,
			summaryOnly: !isCodeReviewPaneOpen,
		});
		const codeRequestsData = codeRequestsQuery.data;
		const codeRows = codeRequestsData?.rows ?? EMPTY_CODE_ROWS;
		const codeSummary = useMemo(
			() => summarizeCodeRequests(codeRequestsData),
			[codeRequestsData],
		);
		const linkedProjectsQuery = useSessionProjects(
			sessionId,
			projectsBySession && Boolean(sessionId) && overviewVisible,
		);
		const linkedProjectsCount = linkedProjectTotal(
			projectsBySession && Boolean(sessionId),
			linkedProjectsQuery.data,
		);
		/*
		 * The run pane's RENDERED width, which is not always its preference.
		 *
		 * The wrapper below takes the preference as its `width` and NO floor, so flex
		 * shrinks it into the space the row actually has — the same rule the canvas
		 * dock follows one slot up, where a floor pinned at the dock's preferred width
		 * is what made the grid's fourth column unreachable. The pane's width-DERIVED
		 * layout (`tallyBudget`, and the section grammar the record measures from 320
		 * upward) has to be budgeted against the box it is drawn in: handed the
		 * preference, a shrunk pane sheds for a width it does not have and truncates at
		 * the width it does, which is the class of failure `tallyBudget`'s own docblock
		 * exists to prevent.
		 *
		 * Measured rather than derived: the pane's available width is what the ROW
		 * leaves it, and that depends on the rail, the chat list and the column's own
		 * 480px floor — three inputs this component does not compute. A `ResizeObserver`
		 * on the wrapper reports the box as it really is, including a drag of the
		 * divider, and a sub-pixel change is ignored so the pane cannot re-render in a
		 * loop against its own measurement.
		 */
		const runPanelRef = useRef<HTMLDivElement | null>(null);
		const [renderedRunPanelWidth, setRenderedRunPanelWidth] = useState(
			effectiveRunPanelWidth,
		);
		/*
		 * How wide the pane COULD be drawn, as opposed to how wide it is.
		 *
		 * `renderedRunPanelWidth` says what the pane got; this says what the ROW can
		 * still give it, which is the row's width minus the chat column's own floor.
		 * The divider needs both, and the reason is round 2's U6: with the wrapper's
		 * floor gone, the pane's width is `min(preference, this)`, so a preference
		 * above this renders as this — the separator was announcing and accepting a
		 * number the pane was not drawn at, and a drag in a row that could not host it
		 * stored a width that only appeared later, out of context, when the rail or
		 * the window changed.
		 *
		 * The column's floor is READ from the element rather than assumed: it is a
		 * Tailwind class on the column beside the pane, and the one number this
		 * component must agree with is the one the browser actually applies.
		 */
		const [runPanelCapacity, setRunPanelCapacity] = useState(
			effectiveRunPanelWidth,
		);
		/*
		 * `useLayoutEffect`, not `useEffect`: the measured width FEEDS the pane's own
		 * budgets, so a passive effect would let the pane's first commit hand
		 * `tallyBudget` the 420px preference while the box on screen is 303px or 79px
		 * — the failure that budget exists to prevent, for one render. A non-discrete
		 * open (a reveal request consumed in an effect, a pane restored open on a
		 * session switch) does not get React's pre-paint passive flush, so this is the
		 * phase the measurement belongs in. `use-scroll-paging.ts` makes the same
		 * argument for the same reason.
		 */
		useLayoutEffect(() => {
			if (!isRunPanelOpen) return;
			const element = runPanelRef.current;
			if (!element) return;
			const measure = () => {
				const width = element.getBoundingClientRect().width;
				if (width <= 0) return;
				setRenderedRunPanelWidth((current) =>
					Math.abs(current - width) < 1 ? current : width,
				);
				const row = runPanelRowRef.current;
				const column = chatColumnRef.current;
				if (!row || !column) return;
				const columnFloor =
					Number.parseFloat(getComputedStyle(column).minWidth) ||
					CHAT_COLUMN_MIN_PX;
				const capacity = row.getBoundingClientRect().width - columnFloor;
				setRunPanelCapacity((current) =>
					Math.abs(current - capacity) < 1 ? current : capacity,
				);
			};
			measure();
			const observer = new ResizeObserver(measure);
			observer.observe(element);
			if (runPanelRowRef.current) observer.observe(runPanelRowRef.current);
			if (chatColumnRef.current) observer.observe(chatColumnRef.current);
			return () => observer.disconnect();
		}, [isRunPanelOpen]);
		/*
		 * §I's canvas rule, from the one measured number: the pane DOCKED takes the
		 * row's leftover - `min(RIGHT_SLOT_MAX_PX, available - 480)`, the same
		 * subtraction every pane's capacity is - and where that leaves less than the
		 * pane's own 400px floor it stops docking and draws at the leftover
		 * (`canvasPaneMode` states what the `overlay` literal draws today).
		 * `canvasDocked`
		 * is the mode (the divider and `data-canvas-mode` read it); the WIDTH is the
		 * slot resolver's own answer (`resolveRightSlotWidth`, `ui-preferences-store`),
		 * which is also what the chrome lane above the row calls — one number for the
		 * pane's leading edge rather than two that can disagree. The resolver's note
		 * carries the arithmetic, the stopped-dock case and the unmeasured frame, all
		 * three of which used to be restated here.
		 */
		const canvasDocked =
			canvasPaneMode(paneRowWidth || Number.MAX_SAFE_INTEGER) === "docked";
		/*
		 * THE ASK DRAWER'S PRESENTATION (2026-11-03), from the same measured row and the
		 * slot's own preference: docked at the family's width where the row can host it,
		 * otherwise a right-anchored sheet over the row with a scrim and an opaque ground
		 * (`askPanePresentation` carries the arithmetic). The WIDTH is drawn, not
		 * resolved: the store's answer below the breakpoint is the row's leftover
		 * (`row - 480`), which is the zero-width dock this change replaces.
		 *
		 * `askPreferredWidth` IS THE PREFERENCE, read through the ONE resolver with a row
		 * that constrains nothing: there `canvasDockWidth` is capped at
		 * `RIGHT_SLOT_MAX_PX`, so `resolveRightSlotWidth` returns `rightSlotPaneWidth`'s
		 * answer unchanged. It is deliberately not a fifth `rightSlotPaneWidth` call in
		 * this file: `chat-pane-floors.test.mjs` pins that there are exactly four (the
		 * drawn panes) and that no pane re-derives the shared width itself.
		 *
		 * Nothing about the uniform-side-panels width rules changes here: the docked arm
		 * is `min(preferred, canvasDockWidth(row))`, the resolver's own expression for
		 * the ask pane, and `right-slot-width.test.mjs` and `chat-pane-floors.test.mjs`
		 * stay green unedited.
		 */
		const askPreferredWidth = useUiPreferencesStore((state) =>
			resolveRightSlotWidth(Number.MAX_SAFE_INTEGER, state),
		);
		const askPresentation = askPanePresentation(
			paneRowWidth || Number.MAX_SAFE_INTEGER,
			askPreferredWidth,
		);
		/*
		 * THE COVERED CONTENT IS INERT UNDER THE SHEET (design 2026-11-03, D4). The sheet
		 * is modal over the ROW rather than the window: the sidebar and the panel rail
		 * stay reachable (the rail's asks item is how the sheet is closed or reopened),
		 * and the conversation behind the scrim must not be tabbable or reachable by a
		 * screen reader. `inert` is the native attribute, set from a LAYOUT effect so it
		 * lands before the browser paints; it cannot be a React prop (this React's types
		 * have no `inert`), and it must not be folded into the column's class string -
		 * `chat-pane-floors.test.mjs` and `lane-leading.test.mjs` read that string.
		 *
		 * ORDERING, stated because it looks inverted: this component is the drawer's
		 * PARENT, and React flushes a child's layout effects before its parent's. So
		 * `AskDrawer`'s entry read (`ask-drawer.tsx`) runs while the chip still holds
		 * focus - it sees the door - and only then does this effect inert the column,
		 * which is what blurs that chip to `<body>`. The door read must come first or
		 * the press would be invisible to the drawer; the drawer latches the door for
		 * the unread-frame wait rather than re-reading focus afterwards (see the latch
		 * there), and the close clears `inert` in a layout effect before the microtask
		 * that returns focus.
		 *
		 * And no `role="dialog"` anywhere on the sheet, deliberately: `pressLandsOnOverlay`
		 * (`keyboard-scopes.ts`) treats a dialog as a layer ABOVE the drawer, which would
		 * make `askClaimsEscape` stand down and silently drop the chat-page Escape claim.
		 */
		useLayoutEffect(() => {
			const column = chatColumnRef.current;
			if (!column) return;
			column.inert = sessionAsksOpen && askPresentation.mode === "overlay";
		}, [sessionAsksOpen, askPresentation.mode]);
		/*
		 * IS A SEPARATOR DRAWN ON THIS COLUMN'S RIGHT EDGE? Read from the SAME
		 * open-flags and mode pairs the row's own `{... && (` blocks use, which is why
		 * the two canvas families carry `canvasDocked` as well: the canvas and the ask
		 * drawer draw their divider only while they DOCK, so `canvasDocked` alone -
		 * "the row is wide enough to dock" - is true with no pane open at all, and
		 * gating the inset on it alone insets every chat on a wide window.
		 *
		 * THE LIST IS HAND-KEPT, and a sixth occupant has to be added here beside its
		 * `{... && (` block; `scripts/chat-pane-floors.test.mjs` pins the canvas half,
		 * which is the one that was missing.
		 */
		const rightPaneDocked =
			(isCanvasOpen && canvasDocked) ||
			(sessionAsksOpen && canvasDocked) ||
			isRunPanelOpen ||
			isBrowserPaneOpen ||
			isConsolePaneOpen ||
			isCodeReviewPaneOpen;
		const canvasWidth = useUiPreferencesStore((state) =>
			resolveRightSlotWidth(paneRowWidth, state),
		);
		/*
		 * THE DIVIDER'S CONTRACT, the shared one now (`rightSlotDividerContract`,
		 * `chat-sidebar-layout.ts`): what the separator announces and accepts is what
		 * the pane renders. The browser and console read the same function - they
		 * derive their capacity from the measured row where this pane measures it from
		 * its own elements - and their call sites record the defect it fixes there.
		 *
		 * `runDivider.resizable` is false when the row cannot host even the pane's own
		 * 320px contract floor — at 1024x673 with the rail expanded the row is 524px
		 * and the column's 480px floor leaves the pane 44px, so no width in the
		 * control's range (320..1200) could render as itself. Resizing is
		 * then not a no-op that lies, it is not offered: the value is the drawn
		 * width, the range collapses onto it, and a write is refused so the user's
		 * stored preference survives intact for a window that can honour it.
		 * Otherwise the range ends at the capacity, which is what makes the stored
		 * preference and the drawn width the same number after any drag.
		 */
		const runDivider = rightSlotDividerContract({
			capacity: runPanelCapacity,
			min: RUN_PANEL_MIN_PX,
			max: RIGHT_SLOT_MAX_PX,
			drawn: renderedRunPanelWidth,
		});
		const handleRunPanelWidthChange = useCallback(
			(width: number) => {
				if (!runDivider.resizable) return;
				setRightSlotWidth(width);
			},
			[runDivider.resizable, setRightSlotWidth],
		);
		/*
		 * A RESET IS A DRAG, to the shared width's UNSET state — the separator's
		 * double-click, and its Enter, both land here — so it goes through the SAME
		 * clamped write a drag does. Since #677 the reset means "forget the shared
		 * width": every pane goes back to opening at the slot's one default, which is the
		 * only reading of "this pane back to how it opens" that does not hand this
		 * pane's default to its three siblings. The store's own reset writes the
		 * preference directly and knows nothing about the row, which is round 2's
		 * U6 on a different gesture: at 1024x673 with the rail expanded a direct
		 * write would unset the width while the pane went on rendering 304 and the
		 * number the control hands back would be one the pane does not use. Routing
		 * UNSET through the clamp leaves the stored preference alone in that state —
		 * the same refusal a drag gets — and forgets it wherever the row can host
		 * the pane's default.
		 */
		const handleRunPanelWidthReset = useCallback(() => {
			handleRunPanelWidthChange(0);
		}, [handleRunPanelWidthChange]);

		/*
		 * THE BROWSER'S AND CONSOLE'S SEPARATORS (D4), on the same contract as the
		 * block above. THE DEFECT THIS REPLACES: both separators were handed the
		 * PREFERENCE (`effectiveBrowserPanelWidth`) with `minWidth={480}
		 * maxWidth={1200}`, so at rows that cannot host the pane's floor - windows
		 * ~800-1024 once the panel rail takes its 44px - the separator announced
		 * aria-valuenow=640 / min 480 / max 1200 while the pane was drawn at 220.
		 * That is the round-2 U6 class the run panel fixed for itself; the contract
		 * hands over the DRAWN width and a range the row can honour, and the write
		 * (a drag or the reset) is refused where it cannot.
		 *
		 * The capacity is derived from the already-measured `paneRowWidth` - the same
		 * subtraction the run panel measures from its elements (row minus the
		 * conversation's floor) - and before the row's first measurement the pane's
		 * preference stands, the run panel's own convention (its capacity state
		 * starts there and the first measurement corrects it).
		 */
		const browserSlotCapacity =
			paneRowWidth > 0
				? Math.max(0, paneRowWidth - CHAT_PANE_MIN_PX)
				: effectiveBrowserPanelWidth;
		const browserDivider = rightSlotDividerContract({
			capacity: browserSlotCapacity,
			min: BROWSER_PANEL_MIN_PX,
			max: RIGHT_SLOT_MAX_PX,
			drawn: Math.min(effectiveBrowserPanelWidth, browserSlotCapacity),
		});
		const handleBrowserPanelWidthChange = useCallback(
			(width: number) => {
				if (!browserDivider.resizable) return;
				setRightSlotWidth(width);
			},
			[browserDivider.resizable, setRightSlotWidth],
		);
		const handleBrowserPanelWidthReset = useCallback(() => {
			handleBrowserPanelWidthChange(0);
		}, [handleBrowserPanelWidthChange]);

		const consoleSlotCapacity =
			paneRowWidth > 0
				? Math.max(0, paneRowWidth - CHAT_PANE_MIN_PX)
				: effectiveConsolePanelWidth;
		const consoleDivider = rightSlotDividerContract({
			capacity: consoleSlotCapacity,
			min: CONSOLE_PANEL_MIN_PX,
			max: RIGHT_SLOT_MAX_PX,
			drawn: Math.min(effectiveConsolePanelWidth, consoleSlotCapacity),
		});
		const handleConsolePanelWidthChange = useCallback(
			(width: number) => {
				if (!consoleDivider.resizable) return;
				setRightSlotWidth(width);
			},
			[consoleDivider.resizable, setRightSlotWidth],
		);
		const handleConsolePanelWidthReset = useCallback(() => {
			handleConsolePanelWidthChange(0);
		}, [handleConsolePanelWidthChange]);

		const codeSlotCapacity =
			paneRowWidth > 0
				? Math.max(0, paneRowWidth - CHAT_PANE_MIN_PX)
				: effectiveCodePanelWidth;
		const codeDivider = rightSlotDividerContract({
			capacity: codeSlotCapacity,
			min: RUN_PANEL_MIN_PX,
			max: RIGHT_SLOT_MAX_PX,
			drawn: Math.min(effectiveCodePanelWidth, codeSlotCapacity),
		});
		const handleCodePanelWidthChange = useCallback(
			(width: number) => {
				if (!codeDivider.resizable) return;
				setRightSlotWidth(width);
			},
			[codeDivider.resizable, setRightSlotWidth],
		);
		const handleCodePanelWidthReset = useCallback(() => {
			handleCodePanelWidthChange(0);
		}, [handleCodePanelWidthChange]);

		const handleChangeActiveDocument = useCallback(
			(documentId: string) => setSelectedTab(conversationId, documentId),
			[conversationId, setSelectedTab],
		);

		const handleCloseCanvas = useCallback(() => {
			useUiPreferencesStore.getState().setCanvasOpen(false);
		}, []);

		/*
		 * The drawer's own dismiss door, and it FORWARDS WHICH KIND OF CLOSE IT IS (#1079).
		 * The drawer's X passes `dismissSlot` - the user asked for the slot to be EMPTY -
		 * while the two closes the user did NOT ask for pass nothing and keep the give-back
		 * (the queue emptying under the surface, and Escape inside it, which reads as
		 * dismissing an overlay). The X and Escape write the same flag through this one call,
		 * which is why the kind has to travel as an argument rather than as a second door.
		 *
		 * It reports to the store rather than to local state because the flag it clears is
		 * the ask lane's one flag (the chip reads it, the composer's routing reads it), so
		 * closing by the X cannot be a private write.
		 */
		const handleCloseAskDrawer = useCallback(
			(options?: AskDrawerCloseOptions) => {
				setAskDrawerOpen(false, "session", options);
			},
			[setAskDrawerOpen],
		);

		const handleCloseDocument = useCallback(
			(docId: string) => {
				// Remove from openTabs and files, update selectedTabId if needed
				const newTabs = openTabs.filter((tab) => tab.id !== docId);
				const newFiles = files.filter((file) => file.id !== docId);
				setOpenTabs(conversationId, newTabs);
				setFiles(conversationId, newFiles);
				if (selectedTabId === docId) {
					/*
					 * THE NEIGHBOUR, NOT THE OLDEST TAB (design review round 1, D1). This
					 * used to select `newTabs[0]`, so every close of a selected tab dropped
					 * the reader on the first document they ever opened - which breaks the
					 * repeated gesture the close is, and, because the strip scrolls the
					 * selection into view, slides the whole row back to the left under the
					 * pointer. The rule - following tab, or the preceding one when it was last
					 * - is `tabFollowingClose`, shared with the pane's own handler and with the
					 * strip's focus move so the three cannot disagree.
					 *
					 * Read off `files` rather than `openTabs` on purpose: `files` is the list
					 * the strip and the pane are drawn from, so its order - not `openTabs`' -
					 * is the one the reader sees and the one "neighbour" means.
					 */
					setSelectedTab(
						conversationId,
						tabFollowingClose(files, docId)?.id ?? null,
					);
				}
			},
			[
				conversationId,
				files,
				openTabs,
				selectedTabId,
				setFiles,
				setOpenTabs,
				setSelectedTab,
			],
		);

		// The tab strip is a development-only affordance, so the views only carry
		// tab semantics when it is on screen: in production there is no tablist,
		// and a `tabpanel` labelled by a tab that was never rendered is worse for
		// a screen reader than a plain region. Only the selected view is mounted,
		// which is why the strip puts `aria-controls` on the selected tab alone.
		const showTabs = isDevelopmentMode();
		const asTabPanel = (tab: ChatTabValue, view: ReactNode): ReactNode =>
			showTabs ? (
				<TabPanel id={CHAT_TAB_PANEL_IDS[tab]} labelledBy={CHAT_TAB_IDS[tab]}>
					{view}
				</TabPanel>
			) : (
				view
			);

		const headerAgentAvatar = useMemo(
			() =>
				avatarAgentId
					? {
							agentId: avatarAgentId,
							agentName: avatarAgentName,
							sha256: agentAvatarSha,
							owned: agentAvatarOwned,
						}
					: null,
			[avatarAgentId, avatarAgentName, agentAvatarSha, agentAvatarOwned],
		);
		const handleToggleBrowser = useCallback(
			() =>
				setBrowserPaneOpen(!useUiPreferencesStore.getState().isBrowserPaneOpen),
			[setBrowserPaneOpen],
		);
		const handleToggleAsks = useCallback(() => {
			/*
			 * THE MENU ROW IS A TOGGLE IN THIS CONVERSATION'S SCOPE, and its
			 * OPEN is where the request is written (round-1 Q1).
			 * AND THE CLOSE IS THE KIND THE USER ASKED FOR (#1079).
			 */
			if (headerAsksOpen) {
				setAskDrawerOpen(false, headerAsksScope, {
					dismissSlot: true,
				});
				return;
			}
			setAskDrawerOpen(true, headerAsksScope);
			requestAskOpen(headerAsksScope);
		}, [headerAsksOpen, headerAsksScope, setAskDrawerOpen, requestAskOpen]);
		const handleToggleFleetAsks = useCallback(() => {
			if (fleetAsksOpen) {
				setAskDrawerOpen(false, "fleet", {
					dismissSlot: true,
				});
				return;
			}
			setAskDrawerOpen(true, "fleet");
			requestAskOpen("fleet");
		}, [fleetAsksOpen, setAskDrawerOpen, requestAskOpen]);
		const headerTemporaryDraft = useMemo(
			() =>
				draftTemporary === undefined
					? undefined
					: {
							on: draftTemporary && !draftPeer,
							peerDestination: draftPeer,
							onToggle: (on: boolean) => setDraftTemporary(agentId, on),
						},
			[draftTemporary, draftPeer, setDraftTemporary, agentId],
		);
		const handleKeepTemporary = useCallback(
			() => void writeTemporary(false),
			[writeTemporary],
		);
		const handleMakeTemporary = useCallback(
			() => setMakeTemporaryOpen(true),
			[],
		);
		const handleRequestDelete = useCallback(() => {
			if (sessionId) requestSessionDelete(sessionId);
		}, [sessionId, requestSessionDelete]);
		const handleOpenConsole = useCallback(() => {
			if (!sessionId && useUiPreferencesStore.getState().isConsolePaneOpen) {
				setConsolePaneOpen(false);
				return;
			}
			setConsolePaneOpen(true);
			requestConsoleOpen(consoleOwner);
		}, [sessionId, setConsolePaneOpen, requestConsoleOpen, consoleOwner]);
		const handleOpenCodeReview = useCallback(
			() =>
				setCodeReviewPaneOpen(
					!useUiPreferencesStore.getState().isCodeReviewPaneOpen,
				),
			[setCodeReviewPaneOpen],
		);
		const handleOverviewOpenBrowser = useCallback(
			() => setBrowserPaneOpen(true),
			[setBrowserPaneOpen],
		);
		const handleOverviewOpenConsole = useCallback(() => {
			setConsolePaneOpen(true);
			requestConsoleOpen(consoleOwner);
		}, [setConsolePaneOpen, requestConsoleOpen, consoleOwner]);
		const handleOverviewOpenFiles = useCallback(
			() => openWorkspaceCanvasView("files", conversationId),
			[conversationId],
		);
		const handleOverviewOpenIndexedFile = useCallback(
			(row: SessionFile) => {
				if (row.ref.type === "path" && !row.remote) {
					void openPathInCanvas(conversationId, row.ref.path).then((opened) => {
						if (!opened) openWorkspaceCanvasView("files", conversationId);
					});
					return;
				}
				const doc = indexedDocument(row, sessionId ?? "");
				useUiPreferencesStore.getState().setCanvasOpen(true);
				useCanvasStore.getState().addFileAndSelect(conversationId, doc);
			},
			[conversationId, sessionId],
		);
		const handleOverviewOpenCodeReview = useCallback(
			() => setCodeReviewPaneOpen(true),
			[setCodeReviewPaneOpen],
		);
		const handleOverviewOpenProjects = useCallback(
			() => openWorkspaceCanvasView("projects", conversationId),
			[conversationId],
		);
		const handleOverviewOpenProject = useCallback(
			(projectId: string) => {
				useCanvasStore
					.getState()
					.setSelectedProject(conversationId, projectId, sessionId);
				openWorkspaceCanvasView("projects", conversationId);
			},
			[conversationId, sessionId],
		);
		const handleOverviewOpenGoalsHistory = useCallback(
			() => openWorkspaceCanvasView("goals", conversationId),
			[conversationId],
		);
		const handleOverviewOpenSubagent = useCallback(
			(childId: string) => {
				setReaderChildId(childId);
				setRunPanelOpen(true);
			},
			[setRunPanelOpen],
		);
		const handleOverviewToggleAsks = useCallback(() => {
			if (canonical?.onAskToggle) {
				const next = !canonical.askExpanded;
				canonical.onAskToggle(next, next ? undefined : { dismissSlot: true });
				return;
			}
			handleToggleAsks();
		}, [canonical, handleToggleAsks]);
		const handleOverviewOpenUpdates = useCallback(() => {
			setDrawerTab("updates");
			setAskDrawerOpen(true, "session");
			requestAskOpen("session");
		}, [setDrawerTab, setAskDrawerOpen, requestAskOpen]);
		const handleCloseRunPanel = useCallback(
			() => setRunPanelOpen(false),
			[setRunPanelOpen],
		);
		const handleCloseBrowserPane = useCallback(
			() => setBrowserPaneOpen(false),
			[setBrowserPaneOpen],
		);
		const handleCloseConsolePane = useCallback(
			() => setConsolePaneOpen(false),
			[setConsolePaneOpen],
		);
		const handleCloseCodeReviewPane = useCallback(
			() => setCodeReviewPaneOpen(false),
			[setCodeReviewPaneOpen],
		);
		const consoleDraftProp = useMemo(
			() => (isDraftConsoleOwner(consoleOwner) ? { cwd } : null),
			[consoleOwner, cwd],
		);
		const askInlineAnswer = useMemo(
			() =>
				sessionId && inlineAskReveal?.target.sessionId === sessionId
					? {
							sessionId,
							request: inlineAskReveal,
							handled: clearInlineAskReveal,
						}
					: undefined,
			[sessionId, inlineAskReveal, clearInlineAskReveal],
		);
		const handleCloseAskDrawerWithTab = useCallback(
			(options?: AskDrawerCloseOptions) => {
				setDrawerTab(null);
				handleCloseAskDrawer(options);
			},
			[handleCloseAskDrawer, setDrawerTab],
		);
		const handleAskCommand = useCallback(
			(request: AskCommandRequest): boolean =>
				sessionId ? fileAskCommand({ sessionId, ...request }) : false,
			[sessionId],
		);

		const workspaceHeader = (
			<ChatHeader
				startWorkMenu={guardWork.startWorkMenu}
				canvasConversationId={conversationId}
				consoleOwner={consoleOwner}
				agentName={agentName}
				agentAvatar={headerAgentAvatar}
				renameSessionId={renameSessionId}
				renameSlotReserved={renameSlotReserved}
				/*
				 * THE COPY-SESSION-ID READ (#893): the same canonical id this component already
				 * carries as its own `sessionId` prop, passed on unchanged so the header's
				 * overflow menu copies what the pane is showing. Undefined on a draft, where
				 * the item is simply not drawn.
				 */
				sessionId={sessionId}
				onOpenOptions={onOpenOptions}
				onToggleBrowser={handleToggleBrowser}
				onToggleAsks={handleToggleAsks}
				onToggleFleetAsks={handleToggleFleetAsks}
				asksScope={headerAsksScope}
				asksOpen={headerAsksOpen}
				fleetAsksCount={fleetAsks.outstanding}
				openAsksCount={headerAsksSession ? headerAsksCount : 0}
				runDetails={runDetails ?? null}
				mcpServers={mcpServers}
				readerChildId={readerOpen ? readerChildId : null}
				archiveEnabled={archiveEnabled}
				archived={archived}
				onSetArchived={sessionId ? archiveFromHeader : undefined}
				temporaryEnabled={temporaryEnabled}
				temporary={temporaryInfoNow}
				temporaryDraft={headerTemporaryDraft}
				onKeepTemporary={sessionId ? handleKeepTemporary : undefined}
				onMakeTemporary={sessionId ? handleMakeTemporary : undefined}
				deleteEnabled={deleteEnabled}
				onRequestDelete={sessionId ? handleRequestDelete : undefined}
				onOpenConsole={handleOpenConsole}
				onOpenCodeReview={handleOpenCodeReview}
			/>
		);

		const paneRow = (
			/*
			 * The chat column's height chain, stated once so it cannot drift back.
			 *
			 * A flex column only bounds its children if it can shrink below their
			 * content: `min-h-0` defeats the `min-height: auto` that flex items get
			 * by default, and `overflow-hidden` is what makes overflow CONTAINED
			 * rather than merely clipped several ancestors further up. Without both,
			 * the three children below over-declare their bases (84 + H + C against a
			 * container of H), the deficit is shared out by base size, and the header
			 * silently renders shorter than it declares - by a margin that MOVES with
			 * composer content. Measured in the running app before this fix: a header
			 * declaring 84px rendered 46.5px at 1380x872 and 61.4px at 1000x800.
			 *
			 * `w-0` on the column rather than `min-w-0`: the column must not be
			 * sized by its content (that is what lets a pinned-width canvas panel or
			 * a long unbroken token push it wider than its track), but it also keeps
			 * a deliberate 480px floor. `min-w-0` would fight `min-w-[480px]` for the
			 * same property and `cn` drops one of them silently, so the base size is
			 * zeroed instead and `flex-1` grows it back from there - the floor
			 * survives and the content no longer votes on the width.
			 */
			<div
				ref={runPanelRowRef}
				/*
				 * THE THREE BOXES §I IS WRITTEN ABOUT, addressable by name rather than by a
				 * scan: this row, the chat column inside it, and whichever pane occupies the
				 * slot beside it. The capture meter found the chat column by walking every
				 * element and matching its classes, which is how it missed the commit that
				 * HALVED the column and moved it to the right-hand third of the window (`x 900
				 * w 480`) while all of its other assertions passed; a named element is what the
				 * driver's `metrics` verb and that meter both read, and what a later rename
				 * cannot silently invalidate.
				 */
				data-tour-tag="pane-row"
				/*
				 * `overflow-clip`, NOT `overflow-hidden` (design review round 2, D8). Both
				 * paint the same, but `hidden` is still a SCROLL CONTAINER: it takes
				 * `scrollLeft` and `scrollIntoView` will move it, while `clip` is not one at
				 * all. This row always has horizontal overflow to clip - the conversation
				 * column keeps its 480 px floor inside a 456 px row at 200 % zoom, which is
				 * 24 px - and the overlay pane is a descendant, so a scroll of this row
				 * translates the pane toward the inline start and out of the window (measured
				 * in RTL: pane `x 68 w 456` in a 500-wide viewport, 107 device rows with ink
				 * in the last four columns). A box whose whole job is to bound an overlay
				 * must not be able to move its contents; nothing here ever needed to scroll
				 * this row, and the scene now asserts `scrollLeft === 0` on it in every frame.
				 */
				className="relative flex min-h-0 w-full flex-1 flex-row overflow-clip"
			>
				{/*
				 * THE OPEN POLICY'S LIVE REGION (design review round 1, D1), and it is
				 * mounted HERE, on every commit of this pane, NOT inside `AskDrawer`: a
				 * region that mounts together with its content is frequently not
				 * announced, so the element exists with EMPTY text from the pane's first
				 * paint and only its CONTENT changes when the policy opens the drawer.
				 * The hook owns both edges (`useAskOpenPolicy`'s return): it writes one
				 * sentence on a policy open and clears it on close; a press on the chip
				 * or the asks door - the reader's own act - writes neither, and a
				 * queue refresh is not an appearance. `sr-only`, so the visual surface
				 * is unchanged. On a draft (no `sessionId`) the hook waits forever and
				 * the sentence stays empty, which is correct: there is no conversation
				 * whose asks could open.
				 *
				 * `data-ask-open-announcer` NAMES THIS REGION FOR RIGS, the same way
				 * `data-condense-announcement` names the transcript's (its comment states
				 * the rule): `output[aria-live="polite"]` matches several regions on this
				 * route, so a rig reading "the first one" reads whichever happens to
				 * precede it and says nothing about this region (remediation round 1, D1).
				 */}
				<output
					data-ask-open-announcer=""
					className="sr-only"
					aria-live="polite"
				>
					{asksAnnouncement}
				</output>
				<div
					ref={chatColumnRef}
					data-tour-tag="chat-column"
					className="relative h-full w-0 min-w-[480px] flex-1"
				>
					{/*
					 * The working surface takes the PAGE ground, `canvas`, not the panel
					 * ground.
					 *
					 * The depth model this app is built on reads the planes left to
					 * right as CHROME and then the thing you are working on: the icon
					 * rail and the list panel beside it are both `surface`, and the
					 * working surface is `canvas`. The rail used to be the recessed
					 * `sunken` step; it stands on `surface` now, and its boundary is the
					 * tonal step plus one 1px `PanelEdge` seam on the edge it shares with
					 * this column (`panel-edge.tsx`, 2026-10-30; the seam is the
					 * `hairline` role at 75%, asserted in `scripts/contrast-contract.mjs`).
					 * This column was the one main area in the app
					 * painted `surface`, and `surface` is exactly what the list panel
					 * next to it uses - measured in the running app, the boundary
					 * between them was ΔE00 0 in every sampled theme, so the two read as
					 * one slab with nothing between them: no rule (the divider is
					 * `w-0`), no border, no step. Settings and agents already root their
					 * main area at `canvas`; chat was contradicting the model, not
					 * extending it.
					 *
					 * The step this creates is the SLIGHT one of the two, and it is the
					 * boundary between list panel and working surface together with the
					 * seam above it - the tone step alone is ΔE00 2.0-3, which is why the
					 * seam exists at all. `check-themes` asserts `canvas`/`surface` as an
					 * adjacent ground pair: across every palette it measures ΔE00 2.05
					 * (`sage`, the fleet's tightest) to 6.76 (`radient`).
					 *
					 * Everything inside this column that paints a ground of its own was
					 * sized against a `surface` column; the composer band and the legacy
					 * transcript scroller now inherit rather than name one, and the
					 * canonical user bubble carries a note. Each is annotated where it
					 * sits.
					 *
					 * The frame starts below the titlebar and owns the canvas paint.
					 * This column keeps only its scroll box and its semantic role.
					 *
					 * `data-notification-owner` sits on this surface so in-view
					 * notification auto-read (`in-view-read.ts` § 6.4 c) encloses BOTH
					 * `<CanonicalTranscript>` and `<MessageInput>` — typing or clicking
					 * in the composer qualifies as engagement with visible flag lines,
					 * while the sidebar, header chrome, right ask/updates drawer, and
					 * portaled modals stay outside. (Comment stays above `<div` because
					 * `scripts/chat-pane-floors.test.mjs` slices the opening tag to its
					 * first `>`.)
					 */}
					<div
						ref={chatContainerRef}
						data-glass-region="canvas"
						data-notification-owner={
							sessionId ?? canonical?.view.frontend?.session_id ?? undefined
						}
						/*
						 * THE SEAM INSET: 8px given back while a separator is drawn on this
						 * column's inline-end edge, and it is a SCROLLBAR clearance rather than
						 * spacing. `CHAT_SEAM_INSET_PX` carries the numbers and the reasoning
						 * (the separator reaches 6px in, the bar is 8px wide and sat flush).
						 *
						 * It sits on this inner surface rather than on the column itself so the
						 * column's own box - the width the right pane's capacity is measured
						 * against, and the element `chat-pane-floors.test.mjs` reads its floor
						 * from - is untouched.
						 */
						style={
							rightPaneDocked
								? { paddingInlineEnd: CHAT_SEAM_INSET_PX }
								: undefined
						}
						className="flex h-full min-h-0 grow flex-col overflow-hidden rounded-none bg-canvas"
					>
						<div className="relative flex min-h-0 flex-1 flex-row overflow-hidden">
							<div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
								{/* Chat header */}
								{/*
								 * The conversation's own actions, offered only where they can act: a draft
								 * (`sessionId` undefined) has no conversation to archive and no route to
								 * delete with, so the menu and the pill are absent rather than disabled.
								 * `onSetArchived` is the row's own act reached from the header's door - one
								 * store path for both (see `archiveFromHeader`), so the header and the row
								 * cannot drift about what a press means - and since 2026-09-30 that path
								 * ASKS first for the archive half and writes straight through for the
								 * restore.
								 */}

								{temporaryEnabled && sessionId && (
									<MakeTemporaryDialog
										open={makeTemporaryOpen}
										onCancel={() => setMakeTemporaryOpen(false)}
										onConfirm={() => {
											setMakeTemporaryOpen(false);
											void writeTemporary(true);
										}}
									/>
								)}
								{/*
								 * WHAT THE LAST MOVE DID, directly under the header that issued it: the notice
								 * is about a request this pane made, so it belongs in the pane, above the
								 * transcript - not over the window's chrome, which belongs to the app.
								 */}
								{deviceNotice}
								{/* The runs this pane bought: a fact that changes on its own, so it sits
								 * where the transcript begins rather than inside it. */}
								{remoteRuns}
								{/*
								 * THE STATUS STRIP AND THE COMPATIBILITY BAND, IN THE PANE (§F2, D3).
								 *
								 * Both used to mount in the SHELL ROOT, above the window: the bands sat
								 * over the sidebar rail and under the traffic lights, spanning chrome
								 * that belongs to the app rather than to this conversation, and the
								 * same screen could state one connection fact twice. §F2's contract is
								 * that the strip lives INSIDE the conversation pane, under the top
								 * row, at most two lines, never spanning the sidebar.
								 *
								 * THE UPDATE FLOW KEEPS ITS OWN SURFACE, and this is the decision §F2
								 * leaves open rather than a quiet drop. `BackendCompatibilityBanner`
								 * owns a different fact - this backend's version, a pairing this app
								 * cannot make, and the UPDATE action that fixes it - and none of the
								 * four connection states in the strip has an update remedy. Folding it
								 * into the strip would either give the strip two root causes at once
								 * (the thing D3 is about) or lose the update control entirely. It is
								 * moved here instead: same component, same copy, same actions, now
								 * inside the pane beside the strip, so the pane owns every message
								 * about this conversation's backend and the window chrome owns none.
								 *
								 * The strip renders first, so a connection fault (which can stop a send)
								 * is above a setup fact (which cannot).
								 */}
								<ChatStatusStrip />
								<BackendCompatibilityBanner />
								{/* The server's one-time "delegated sessions were cleaned up" news;
						    renders nothing until it arrives and until dismissed. */}
								<DelegatedCleanupNoticeBand />
								{/*
								 * The one delete confirmation, rendered here because this component owns
								 * the conversation it asks about (`title`) and the run details whose
								 * children the copy has to mention. It renders nothing at all while no
								 * candidate is staged in the store, and BOTH callers - the header's menu
								 * and a typed `/delete` - reach it by staging one.
								 */}
								{deleteEnabled && (
									<DeleteConversationDialog
										title={agentName}
										hasSubagentRuns={(runDetails?.lineage.length ?? 0) > 0}
									/>
								)}
								{/*
								 * THE ARCHIVE CONFIRMATION IS NOT RENDERED HERE (UX round 1, U1). The
								 * row's control and `⌘⇧A` work on every route - the sidebar is on all of
								 * them - and this component exists only on `/chat`, so a dialog mounted
								 * here left a press from Settings staged with no host and then asked the
								 * question on the next visit to the chat. It is mounted once in
								 * `app.tsx`, beside the other app-wide dialogs; the two doors that start
								 * from this pane pass the pane's title on the candidate instead of as a
								 * prop.
								 */}
								{/* Chat Options Sidebar */}
								{!canonical && (
									<ChatOptionsSidebar
										open={isOptionsSidebarOpen}
										onClose={onCloseOptions}
										agentId={agentId}
									/>
								)}
								{/* Tabs for chat and raw - only shown in development mode */}
								{showTabs && (
									<ChatTabs activeTab={activeTab} onChange={onTabChange} />
								)}
								{/* In production, always show chat view. In development, respect the active tab */}
								{!showTabs || activeTab === "chat"
									? asTabPanel(
											"chat",
											/* Messages container: the canonical transcript is the only
											 * one there is. The legacy job/message list was reachable only
											 * through the socket transport, and the transport is gone. */
											<MusicJobsLiveContext.Provider value={musicJobsLive}>
												<CanonicalTranscript
													pagingSessionId={sessionId ?? null}
													pagingNewSession={createdHere}
													frontend={canonical.view.frontend}
													transcript={canonical.view.transcript}
													inlineAskFeed={inlineAskFeed}
													openFrame={openFrameForPane}
													cachedOlderRowsExist={canonical.view.cachedHasMore}
													agentMark={agentAvatar}
													agentName={agentSpeakerName}
													undelivered={undeliveredOnScreen}
													/*
													 * THE ONE DERIVATION, here too (agent review
													 * round 2, N-1). This feeds the transcript's OWN
													 * working line and its liveness term, so reading
													 * the raw field left the one surface that DRAWS
													 * "the agent is parked on you" answering from the
													 * mirrored ask while the composer's term
													 * answered from `gate`.
													 */
													gate={gate}
													/*
													 * THE IN-FLIGHT CLAIM SURVIVES A RECEIPT GAP (operator
													 * incident, 2026-10-07): read through the pair, so the
													 * reconnects a busy session answers with do not blank the
													 * line - the same pair the controls and the send mode now
													 * read (round 1's D2; the prop's own note carries the
													 * decision).
													 */
													waiting={canonical.turnAlive}
													starting={canonical.starting === true}
													startingAfterId={canonical.startingAfterId ?? null}
													startingSession={canonical.startingSession === true}
													startingSince={canonical.startingSince ?? null}
													stopping={stoppingTurn}
													/*
													 * The image-gen card's Cancel, offered on the SAME two
													 * terms the composer's Stop is: `canonicalStop`
													 * exists only when the backend advertises
													 * `session_interrupt` and the pane is not terminal, so
													 * the card never draws a control whose press could
													 * only 401 or answer "nothing was running". One
													 * callback (`canonical.onStop`, stable since the
													 * page's own useCallback fix), so the transcript's
													 * memoised rows compare one reference and a press
													 * takes the same write path as the composer's.
													 */
													/*
													 * `onConfirmedStop` ALONE, never a fallback to `onStop`.
													 * The card asks its own identical question before
													 * dispatching, so handing it the pane's gated `onStop`
													 * would ask twice (card, then gate) for an embedder
													 * that supplied only that prop. Absent
													 * `onConfirmedStop` therefore draws no cancel control,
													 * which is the fail-closed reading: a card that cannot
													 * skip the ask does not offer the press.
													 */
													onInterruptTurn={canonicalStop?.onConfirmedStop}
													/*
													 * The disputed idle withholds the rung's clock (U9): the
													 * label stands - the work may be real - but the ticking
													 * number asserts a duration the pane just admitted it
													 * cannot vouch for. One fact with the sentence; see
													 * `idleDisputed` on the handle type.
													 */
													idleDisputed={canonical.idleDisputed === true}
													loadingOlder={canonical.view.loadingOlder}
													onLoadOlder={canonical.view.loadOlder}
													onLoadOlderOutcome={canonical.view.loadOlderDetailed}
													onExpandSpan={canonical.view.expandSpan}
													onLoadAround={canonical.view.loadAround}
													olderFailed={canonical.view.olderFailed}
													containerRef={messagesContainerRef}
													isSmallView={isSmallView}
													status={canonical.view.status}
													failure={canonical.view.failure}
													/*
													 * The reader's own question, and the same value the band
													 * below reads as `isHydrating`: the pane's hold and the
													 * band's claim are one decision with two readers, so
													 * they are handed one value rather than deriving it
													 * twice. `hydrated` is deliberately NOT that value: it
													 * answers "has a page been applied", which is false
													 * forever for a session-less draft - the pane held
													 * `Loading conversation…` over the splash that way.
													 */
													awaitingHydration={canonical.view.awaitingHydration}
													/*
													 * The end claim's PROOF, the sibling fact to the one above and
													 * needed beside it (remote-load-hydration): `awaitingHydration`
													 * ends the pane's wait, but `has_more: false` still needs a read
													 * that could SEE the conversation before "Start of conversation"
													 * is honest — a stored remote session's cold open answers from
													 * a facade with no owner, and the session hook refuses to count
													 * that answer as proof. `hydrated` is exactly that proof (a page
													 * has been applied) and stays false until one is; without it
													 * the slot renders "not loaded" and the retry below instead
													 * of the end copy.
													 */
													hydrationProven={
														canonical.view.hydrated || createdHere
													}
													/*
													 * And whether a read is OUT right now (remote-load-hydration, UX
													 * round 1 U1): the retry arm's press must be acknowledged, so
													 * while the walk it fired is in flight the slot paints the
													 * pending row instead of repainting the identical "not loaded"
													 * row — and the session hook refuses a second walk while one
													 * is out, so a held press cannot stack reads either.
													 */
													historyReadPending={canonical.view.historyReadPending}
													/*
													 * And the retry that arm offers: the same history read the cold
													 * open fires, re-asked on the session handle — deliberately
													 * NOT the stream's `retry`, a heavier repair than this
													 * question needs (see `CanonicalSessionHandle.rehydrate`).
													 */
													onRetryHydration={canonical.view.rehydrate}
													/*
													 * The identity the composer BELOW is given as its
													 * `conversationId`, and deliberately the same local
													 * const rather than a second spelling of it: the
													 * conversation input store files a staged quote under
													 * this key and the composer reads its replies back out
													 * of it, so two derivations of "which conversation is
													 * this" is how a Quote press becomes a no-op that looks
													 * like a broken button (see the transcript's own note).
													 * That is why the composer's own `conversationId` and
													 * this one are both this const and not `agentId`
													 * written twice - they are equal today, and the point
													 * is that they cannot drift apart.
													 */
													conversationId={conversationId}
													labelPending={canonical.view.labelPending}
													labelHoldLate={canonical.view.labelHoldLate}
													labelMarked={canonical.view.labelMarked}
													refusedAttachments={refusedAttachments}
													onReconnect={canonical.view.retry}
													onStartNewChat={onStartNewChat}
													// The two states a notification click paints before the
													// owner answers: the rows may be this window's memory of
													// the conversation rather than the owner's, or the
													// conversation may not be on this machine at all.
													stale={canonical.view.stale}
													/*
													 * A peer's conversation: the pane's loading indicator says
													 * it is syncing from the other device rather than loading
													 * (operator 2026-11-11). The same `remoteOwnedId` answer the
													 * files lane already reads above, so the two cannot disagree
													 * about whose conversation this is.
													 */
													remote={remoteFiles}
													missing={gone}
													missingTemporary={
														temporaryEnabled &&
														canonical.view.temporaryDeleted === true
													}
													/*
													 * The cached paint's own THREE facts, beside the rows it seeded: where
													 * the reader was, whether a turn was running when this window
													 * last showed the conversation, and whether those rows were all of it.
													 * These are not live state. The snapshot retires scroll and liveness;
													 * only usable history can take over the cached rows' coverage.
													 */
													restoredScroll={canonical.view.paintScroll}
													paintRunning={canonical.view.paintBusy}
													/*
													 * A cached fragment keeps its anchor until usable history arrives.
													 */
													paintComplete={canonical.view.paintComplete}
												/>
												<JobCancelPopover {...musicJobCancel.popover} />
											</MusicJobsLiveContext.Provider>,
										)
									: asTabPanel(
											"raw",
											/* Raw information tab - only accessible in development mode */
											<RawInfoView content={rawInfoContent} />,
										)}
								{/*
								 * THE AGENT'S QUESTION, DOCKED at the composer's top edge (§F1).
								 * Outside the transcript's scroller on purpose: a card at the end of
								 * a long turn is off-screen, and the question is the one thing the
								 * agent is blocked on. It sits on the composer band's own inset and
								 * measure, so its edges are the composer's edges.
								 */}
								{/*
								 * THE QUEUED ASKS ARE NO LONGER MOUNTED HERE (design note §2: the side
								 * canvas). They used to be a column on this band, above the composer, with
								 * no chrome, no dismiss and no scroller of its own (D1/D2) - the panel is
								 * now the right slot's fifth occupant, below, where it shares the canvas
								 * family's chrome bar, scroller and width arithmetic. The BLOCKING dock
								 * stays on the band: it is a gate, not a queue, and §F1's argument for
								 * docking it at the composer's top edge still holds for it alone.
								 */}
								{/*
								 * THE PAUSED LIVE STREAM, directly above the composer (agent report:
								 * a long-lived session froze with no affordance after a frame over
								 * the backend's socket cap was replaced by a passive notice). It
								 * sits on the composer band rather than inside the transcript's
								 * scroller because it must stay visible while the reader scrolls:
								 * the claim is about the view as a whole, and the control repaints
								 * the view as a whole. `canonical` gates it exactly as it gates the
								 * box below - a legacy path has no live stream to be paused.
								 */}
								{/*
								 * THE SAME COLUMN CONTRACT AS THE DOCK AND THE COMPOSER, and the
								 * SAME NESTING the dock uses: the host carries the 24px gutter, the
								 * BAND carries the 810px measure. Putting both on one element made
								 * the measure pay for the inset (810 - 48 = 762px), so the band sat
								 * 24px inside the composer on each side at every wide column (design
								 * round 2, D1; code M5 residual). The root carries no horizontal
								 * padding of its own.
								 *
								 * HIDDEN FOR A MISSING SESSION: the transcript replaces itself with
								 * "this conversation is no longer on this machine", and a paused
								 * warning over a conversation that does not exist would be a claim
								 * about nothing.
								 */}
								{canonical?.view.liveUpdatesPaused &&
									!canonical.view.missing && (
										<div
											className={cn(
												CHAT_COLUMN_CONTAINER,
												CHAT_COLUMN_INSET,
												"w-full shrink-0 pt-2",
											)}
										>
											<LiveUpdatesPausedBanner
												className={CHAT_MEASURE}
												paused={canonical.view.liveUpdatesPaused}
												reloading={canonical.view.liveUpdatesReloading}
												reloadFailed={canonical.view.liveUpdatesReloadFailed}
												onReload={canonical.view.reloadFromHistory}
											/>
										</div>
									)}
								{guardWork.bar ? (
									<div
										className={cn(
											CHAT_COLUMN_CONTAINER,
											CHAT_COLUMN_INSET,
											guardWork.readOnly
												? "w-full shrink-0 py-3"
												: "w-full shrink-0 pt-2",
										)}
									>
										<div className={CHAT_MEASURE}>{guardWork.bar}</div>
									</div>
								) : null}
								{/*
								 * THE BLOCKING DOCK, and the one rule a reader of both must know: once the
								 * queue is on the wire, an ask-shaped `pending_gate` is the backend's
								 * LEGACY MIRROR of an ask already in `asks[]`, so drawing it would show the
								 * same question twice (design §4, client rule N3). Approvals keep the
								 * single slot untouched - they have no queue to appear in.
								 */}
								{gate !== null && !guardWork.readOnly && (
									<div
										/*
										 * SHRINKABLE, NOT `shrink-0` (design D1): the ask card used to be
										 * a fixed-height sibling capped at 70vh, so at 1024x600 it took
										 * 420 px and pushed the composer (`shrink-0`) past the column's
										 * `overflow-hidden` bottom, send row and all. As a `min-h-0`
										 * flex item it takes only what the column has left after the
										 * composer, and `max-h-[70%]` (of the column) is its upper
										 * bound. Round 2 used 50%, which at 1024x600 gave a 208 px card
										 * beside 120 px of transcript - too short for a proposal's pair,
										 * so Deny fell out of the card (QA round 2, Q1). The answer
										 * outranks the transcript while the agent is blocked on it, so
										 * the cap is 70% and the transcript keeps only its own floor
										 * (`min-h-16` on the transcript root, `canonical-transcript.tsx`),
										 * which is what stops the dock taking the column whole. If the
										 * percentage cannot resolve the shrink alone still keeps the
										 * composer on screen. The card inside shrinks with it.
										 */
										className={cn(
											CHAT_COLUMN_CONTAINER,
											CHAT_COLUMN_INSET,
											"flex max-h-[70%] min-h-0 w-full flex-col pt-2",
										)}
									>
										<QuestionDock
											key={gate.request_id}
											className={CHAT_MEASURE}
											gate={gate}
											sessionId={sessionId}
											onAnswer={canonical.onAnswer}
											/*
											 * The secret field's own door, forwarded untouched like `onAnswer`:
											 * the dock decides WHEN a secret is answered from its field, and the
											 * panel owns the lock, the request and the report behind it.
											 */
											onAnswerSecret={canonical.onAnswerSecret}
											// The composer's own in-flight flag, reused: one answer per
											// question, whichever surface starts it.
											answering={Boolean(canonical.admitting)}
											// This panel's own record of the gate it pressed, so the card
											// holds itself disabled after an answer instead of coming back
											// live against a gate the owner already took.
											answer={canonical.answer ?? null}
										/>
									</div>
								)}
								{/*
								 * THE STOPPED TURN'S OWN LINE (§G3). Above the composer and below the transcript's
								 * own dock, which is where a turn that has ENDED can say so without being part of
								 * the conversation it ended: the transcript is the record of what was said, and
								 * this is the pane's statement about the run.
								 *
								 * IT TAKES THE CONVERSATION'S SHARED MEASURE, and the wrapper is what declares
								 * it: `CHAT_MEASURE`'s cap and centring are keyed to the named chatcol container
								 * (`@min-[750px]/chatcol`), so a row with no named container anywhere above it
								 * matches NEITHER variant - the line keeps `w-full` and paints at the column's
								 * 24px inset while every surface that does declare one centres into the measure.
								 * That is the operator's report of 2026-09-27: at a 1120px column the line sat at
								 * x=284 (column + inset) against the composer box's x=370 (column + 110), 86px
								 * apart. The dock above and the composer band below already declare the container
								 * for the same reason; this row is a third consumer and declares it the same way.
								 *
								 * The retry RE-SENDS THE TURN through the same door the composer uses
								 * (`onSendMessage` is the page's own `send`), so it carries the same admission,
								 * the same echo and the same failure handling as a press on Enter — a second send
								 * path would be the defect, not the fix.
								 */}
								{/*
								 * WHAT THE BAND IS GATED ON, and why each term is here (operator
								 * incident, 2026-10-07; the sibling trace's fix 1):
								 *
								 * - `stoppedTurnAt !== null` is the fact the press wrote, which
								 *   survives until the next turn so the reducer can classify a killed
								 *   call's end event (see `stoppedTurns`).
								 * - `!canonical.turnAlive` is the guarantee this band exists for:
								 *   "Stopped · Retry" says a turn ENDED, so it must not render while
								 *   the turn is still running. It reads the SAME pair the working
								 *   line reads, because during a receipt gap the raw reading is false
								 *   while the last reading still says "streaming" - the live-turn
								 *   case, not the ended one.
								 * - `canonical.stopOutcome !== "unconfirmed"` is the answer's own
								 *   end: a press whose response was lost leaves the fact standing
								 *   for classification but must not PAINT a stopped turn - nothing
								 *   ever confirmed this turn stopped, and the composer carries the
								 *   sentence saying so.
								 */}
								{stoppedTurnAt !== null &&
									!canonical.turnAlive &&
									canonical.stopOutcome !== "unconfirmed" && (
										<div
											className={cn(
												CHAT_COLUMN_CONTAINER,
												CHAT_COLUMN_INSET,
												"w-full shrink-0 pt-2",
											)}
										>
											<p
												data-stopped-turn
												className={cn(
													"flex items-center gap-2 text-ink-dim text-meta",
													CHAT_MEASURE,
												)}
											>
												<span>{t("ui.chat.action.stopped")}</span>
												{stoppedRetryText !== null && (
													<>
														<span aria-hidden="true">·</span>
														<button
															type="button"
															data-stopped-retry
															onClick={() =>
																void onSendMessage(stoppedRetryText, [])
															}
															className="rounded-sm text-ink-muted underline-offset-2 transition-colors duration-fast ease-out-quart hover:text-ink hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2"
														>
															{t("ui.common.actions.retry")}
														</button>
													</>
												)}
											</p>
										</div>
									)}
								{/* Message input */}
								{showComposer && (
									<MessageInput
										ref={messageInputRef}
										onSendMessage={onSendMessage}
										admissionSeamHonoured={admissionSeamHonoured}
										dictatedAwayDelivery={dictatedAwayDelivery}
										onComposerInput={onComposerInput}
										initialSuggestions={DEFAULT_MESSAGE_SUGGESTIONS}
										noProvider={needsProvider}
										noModel={needsModel}
										serverOffline={serverOffline}
										deviceHold={deviceHold}
										/*
										 * A TEMPORARY DRAFT SAYS SO IN THE BOX (design round 1, D1): the
										 * invitation slot only, so every state sentence still outranks it.
										 * This is the mini view's seam, not the retired ask-mode routing the
										 * note below forbids.
										 */
										placeholderOverride={
											temporaryPlaceholderKey
												? t(temporaryPlaceholderKey)
												: undefined
										}
										/*
										 * THE WAY BACK TO THE FAILED ROW'S CONTROLS (UX round 1, U3): the
										 * line is on screen in this transcript, and the composer names it for
										 * the reader whose focus is in the box. Read from the SAME
										 * `undeliveredOnScreen` the transcript and the composer's own
										 * stand-down read, so the hint cannot outlive the line.
										 */
										deliveryRemediesReachable={undeliveredOnScreen !== null}
										/*
										 * The two host seams, straight from the reads above: the
										 * credential probe's answer and the callback that invalidates
										 * the credentials key the picker reads after a store. See
										 * `MessageInputProps.onCredentialsStored`/`recordingProbe`
										 * for why they live out here now.
										 */
										onCredentialsStored={invalidateStoredCredentials}
										recordingProbe={recordingProbe}
										isLoading={
											canonical
												? Boolean(canonical.admitting || canonical.starting)
												: isLoading
										}
										/*
										 * `isLoading` IS THE ONLY SEND FACT THIS COMPONENT PASSES. Whether a
										 * send for this conversation is still going out is NOT threaded from
										 * here: the composer derives it from the STORE's own row
										 * (`sendUnsettledForSession`), and review round 2's R2-1 is why. This
										 * component is mounted BY the panel the New-chat identity flip
										 * replaces, so a value it had to hand down would be as absent on the
										 * replacement as the panel's own state was - while the row is state of
										 * the conversation and every mount reads it.
										 */
										/*
										 * Derived from the same expression the transcript's own line is, so
										 * the two surfaces cannot disagree about whether work is being
										 * claimed: a pending question and a TERMINAL transport statement
										 * both retire this hint with the line (review round 2, R2-3;
										 * design round 2, D5) - and, like the transcript's rung, NOT a
										 * reconnect (operator incident, 2026-10-07: read raw, the hint
										 * went dark on every ~1.5-4 s gap while the turn ran). Reading
										 * the latch directly is what let the composer keep saying
										 * "Waiting for the agent" 46px below a pane that had withdrawn
										 * exactly that claim.
										 */
										awaitingReply={Boolean(
											canonical &&
												workingLineClaimed(
													workingLineInputFor({
														waiting: canonical.turnAlive,
														// The compacting pass is claimed from the same transcript the line
														// below reads, so the hint and the rung cannot disagree.
														compacting:
															canonical.view.transcript.compacting === true,
														compactingSince:
															canonical.view.transcript.compactingSince,
														starting: canonical.starting === true,
														startingAfterId: canonical.startingAfterId ?? null,
														startingSession: canonical.startingSession === true,
														startingSince: canonical.startingSince ?? null,
														// The same press window the rung reads (one expression, see
														// `stoppingTurn`), so a Stop press turns the hint into the
														// cancel statement (and never a restarting clock - the
														// rung's own test carries that rule).
														stopping: stoppingTurn,
														gate,
														unavailable: canonicalTerminal(canonical, gone),
														records: canonical.view.transcript.records,
													}),
												),
										)}
										busyDefaultMode={canonical?.busyDefaultMode}
										conversationId={conversationId}
										messages={
											canonical
												? /*
													 * A send this pane has admitted counts as content here, and that is
													 * a correction rather than a nicety: with zero records the
													 * greeting's branch renders into the column and the transcript is
													 * left no height at all (`canonical-transcript.tsx`'s `collapsed`),
													 * so the rung existed in the DOM through the whole cold engage and
													 * never painted a pixel — the operator's dead-air window, unchanged
													 * (QA round 1, Q1). The pane is not empty once a message is on its
													 * way: "What can I help you with today?" and the suggestion chips
													 * are claims about a conversation that has already started.
													 *
													 * `canonicalSpeaking` is the other half of the same question, for
													 * the states where the pane speaks for itself (a failure notice, a
													 * reconnect) rather than answering anybody.
													 */
													canonical.view.transcript.records.length > 0 ||
													canonicalSpeaking(canonical, gone) ||
													canonical.starting
													? CANONICAL_NONEMPTY
													: messages.length > 0
														? messages
														: EMPTY_MESSAGES
												: messages
										}
										// A cold session's history is still being fetched while the
										// canonical stream is "connecting", and an empty record
										// list is indistinguishable from a settled empty
										// conversation -- so the app asserted "no messages yet"
										// before it knew, then repainted when history arrived
										// (design D7's hydration note). Passing the real state
										// lets the composer wait instead of guessing.
										//
										// The rule is NOT "the stream is connecting" any more. That
										// asked the transport a question the reader was asking about
										// the CONVERSATION: a stream that failed, or one whose
										// history read did, is not "connecting", so the composer
										// asserted the empty-conversation greeting over rows that
										// had existed the whole time.
										//
										// `awaitingHydration` is the reader's actual question -- is a
										// page for THIS session still owed -- so the loading state
										// holds until the app genuinely knows, whether that takes a
										// retry or not. It is composed by the canonical session
										// handle (see its docstring) rather than from `hydrated`
										// alone, because "no page has been applied" is equally true
										// of a New chat's draft, which has no session and therefore
										// no page to wait for -- the stuck skeleton this band showed
										// instead of the greeting and its suggestion chips.
										//
										// The statement term the pane's own hold grew alongside this
										// one (a pane already saying what went wrong is not "still
										// hydrating") is deliberately not repeated: it guards a state
										// this band cannot reach, because a speaking pane is handed
										// `CANONICAL_NONEMPTY` above, so the greeting is withheld
										// before this prop is read - and the refusal it stands down
										// for is a state in which a page IS owed, which is exactly
										// the claim this band makes.
										isHydrating={
											canonical ? canonical.view.awaitingHydration : false
										}
										/*
										 * U8: a pending question is answered in this box, so the box
										 * says so instead of inviting a message. The card above owns the
										 * question and the reply it expects; this only stops the
										 * composer reading "Ask me for help" over a turn that is waiting
										 * on the user (UX round 2, U8).
										 */
										awaitingAnswer={gate !== null}
										/*
										 * AND WHETHER THAT QUESTION TAKES A SECRET: the composer refuses
										 * input while one waits (`message-input.tsx` reads this as
										 * `secretAnswer`), because a credential must never be typed into a
										 * surface that cannot mask it — the answer belongs to the dock's own
										 * field. Through `gateIsSecret`, the ONE predicate every consumer of
										 * that reading shares (agent review round 1, NIT-1): the field arm,
										 * the page's send refusal and the answer door read it too, so a
										 * value the wire means as secret cannot be masked on one surface
										 * while this one stays open — the mix that re-opened the exposure.
										 */
										/*
										 * BLOCKING GATES ONLY. A queued ask no longer closes this box
										 * (the operator's ask, `a-9e0c`); it gets the notice and the
										 * send confirm through `secretAsk` below. The refusal stays for
										 * the blocking gate because there a send becomes a steer the
										 * parked turn cannot read (backend `session/session.py`), which
										 * no confirm can make safe.
										 *
										 * THE SECRET-ONLY-ASK HALF THAT USED TO SIT HERE IS GONE, not
										 * hidden: it said a secret-only ask "simply must not leave an
										 * open box beside it", and the operator overruled exactly that
										 * for the queued lane (agent review round 1, m4). What replaces
										 * it is `secretAsk` — a sentence, a door, and a confirm before a
										 * password-shaped line leaves as a chat message.
										 */
										secretAnswer={gateIsSecret(gate)}
										secretAsk={secretAsk}
										// A conversation the backend says is gone is a KNOWN
										// answer, so the composer refuses input rather than
										// accepting a message that can only 404. The pane above
										// carries the sentence and the way out (M6); this only
										// refuses the keystroke.
										unavailable={conversationUnavailable}
										currentJobId={canonical ? null : currentJobId}
										onCancelJob={onCancelJob}
										canonicalStop={canonicalStop}
										/*
										 * The aside panel's two reads, handed down as the two facts they are rather
										 * than as a handle to re-derive them from: the SESSION the panel is keyed by
										 * (`sessionId` is the identity a backend route resolves, which is what
										 * `sessions.aside` addresses) and whether that session is mid-turn — the
										 * second term of the adopt gate, read from the same `canonical.turnAlive` the
										 * Stop control beside it uses so the two cannot disagree (both read the pair
										 * since round 1's D2). Undefined on a pane with no session, where no aside
										 * can be attached at all.
										 */
										asideSessionId={sessionId}
										asideStreaming={canonical.turnAlive}
										asideAdoptQueue={asideAdoptQueue}
										interruptNotice={canonical?.stopNotice ?? null}
										isFarFromBottom={isFarFromBottom}
										hasNewActivity={hasNewActivity}
										scrollToBottom={scrollToBottom}
										agentData={agentData}
										cwd={cwd}
										mentionsEnabled={mentionsEnabled}
										mentionsUnsupported={mentionsUnsupported}
										cwdWritePath={cwdWritePath}
										cwdPending={cwdPending}
										cwdPendingAccepted={cwdPendingAccepted}
										cwdReadOnlyReason={cwdReadOnlyReason}
										sendError={sendError}
										stopConfirmation={soundStopConfirmation}
										sessionStatus={sessionStatus}
										onSlashCommand={onSlashCommand}
										onSlashNote={onSlashNote}
										/*
										 * The pane's own answer, forwarded untouched: whether a command can address
										 * a session here is the dispatcher's question and only the page that built
										 * it can answer — the composer's `sessionStatus` and `conversationId` are
										 * both present on a draft pane (UX U1).
										 */
										paneHasSession={paneHasSession}
										reserveConversationChrome={reserveConversationChrome}
										isSmallView={isSmallView}
										draftTargetSlot={draftTargetSlot}
									/>
								)}
							</div>
							<OverviewCard
								tier={overviewTier}
								conversationId={conversationId}
								sessionId={sessionId}
								cwd={cwd}
								consoleOwner={consoleOwner}
								identity={identity}
								frontend={sessionStatus?.frontend ?? canonical?.view.frontend}
								runDetails={runDetails ?? null}
								mcpServers={mcpServers}
								mcpGrantRunning={mcpGrantRunning}
								mcpRemedy={mcpRemedy}
								monitorControls={monitorControls}
								wakeControls={wakeControls}
								jobControls={jobControls}
								wakeAida={wakeAida}
								childrenOpenable={childrenOpenable}
								askView={sessionAsksView}
								askExpanded={Boolean(canonical?.askExpanded ?? sessionAsksOpen)}
								sessionUnreadUpdates={
									notificationsEnabled ? sessionUnreadUpdates : 0
								}
								fleetAsksOutstanding={fleetAsks.outstanding}
								indexedFiles={indexedFiles}
								userAttachments={userAttachments}
								canvasFileCount={canvasFileCount}
								codeRows={codeRows}
								codeTotal={codeSummary.total}
								codeNeedsAttention={codeSummary.cause !== null}
								projectsCapable={projectsBySession}
								linkedProjectsCount={linkedProjectsCount}
								onOpenBrowser={handleOverviewOpenBrowser}
								onOpenConsole={handleOverviewOpenConsole}
								onOpenFiles={handleOverviewOpenFiles}
								onOpenIndexedFile={handleOverviewOpenIndexedFile}
								onOpenCodeReview={handleOverviewOpenCodeReview}
								onOpenProjects={handleOverviewOpenProjects}
								onOpenProject={handleOverviewOpenProject}
								onOpenGoalsHistory={handleOverviewOpenGoalsHistory}
								onOpenSubagent={handleOverviewOpenSubagent}
								onToggleAsks={handleOverviewToggleAsks}
								onOpenUpdates={
									sessionId && notificationsEnabled
										? handleOverviewOpenUpdates
										: undefined
								}
								onOpenFleetAsks={handleToggleFleetAsks}
							/>
						</div>
					</div>
				</div>

				{isCanvasOpen && (
					<>
						{/*
						 * THE DIVIDER EXISTS ONLY WHILE THE CANVAS DOCKS (§I). In the overlay mode
						 * there is nothing drawing a flow boundary to drag: the pane has stopped
						 * docking and draws at the slot's leftover (`canvasPaneMode` carries the
						 * mode's note), so a separator here would be a control for a layout that is
						 * not on screen.
						 */}
						{canvasDocked && (
							<ResizableDivider
								sidebarWidth={canvasWidth}
								onSidebarWidthChange={setRightSlotWidth}
								minWidth={CANVAS_PANE_MIN_PX}
								/*
								 * THE RANGE IS WHAT THE PANE RENDERS (review round 1, U2): the
								 * canvas draws `min(preference, the row's leftover)`, so a divider
								 * accepting up to 1200 used to let one drag store 660/760/960/1200
								 * while the canvas stayed at its old 560 dock cap — numbers the
								 * BROWSER pane then rendered, i.e. a drag that moved a pane that
								 * was not on screen. The range is now the same function the pane's
								 * own width is resolved by (`canvasDockWidth`, whose ceiling is the
								 * slot's one `RIGHT_SLOT_MAX_PX`), so what the drag accepts and
								 * what the pane draws are one number's two ends. Before the row is
								 * measured the range collapses onto the floor until a row exists,
								 * the run divider's own shape.
								 */
								maxWidth={Math.max(
									CANVAS_PANE_MIN_PX,
									canvasDockWidth(paneRowWidth),
								)}
								side="left"
								onDoubleClick={restoreDefaultRightSlotWidth}
								label={t(
									"ui.common.layout.chat_layout.resize_canvas_double_click_resets_the_shared_pane_width",
								)}
							/>
						)}
						<PaneSlot
							ref={canvasContainerRef}
							width={canvasWidth}
							tourTag="canvas-dock"
							/*
							 * THE MODE AS A FACT ON THE ELEMENT, rather than something a reader has to
							 * infer from a width. §I's two shapes - docked beside the chat, or stopped
							 * docking once the row cannot give it 400 - are what the driver scene and
							 * the capture meter assert against, and a mode reverse-engineered from a
							 * number is a mode a test gets subtly wrong.
							 */
							data-canvas-mode={canvasDocked ? "docked" : "overlay"}
						>
							<Canvas
								activeDocumentId={selectedTabId}
								/*
								 * THE BUFFER OWNER'S WORDS, WHERE IT STILL HAS SOME (this change's fix for
								 * the close). `files` is the list of OPEN documents and stays that list -
								 * this is a projection over it, not a second one: a document whose buffer
								 * holds words the write gate refused (the file moved on disk under the
								 * reader) is handed to the canvas as those words, at the mtime they were
								 * read, instead of as the file's bytes. Without it a close would drop them:
								 * closing a tab takes the document out of `files`, opening it again goes
								 * through the files grid and re-reads the FILE, and the editor mounts from
								 * whatever document it is handed. See `documentsForCanvas` for the promise
								 * (in-session, and why).
								 */
								initialDocuments={documentsForCanvas(files)}
								conversationId={conversationId}
								agentId={agentId}
								sessionId={sessionId}
								filesSourceReady={
									Boolean(!sessionId || canonical?.view.frontend) &&
									!canonical?.view.awaitingHydration
								}
								turnTerminal={turnTerminal}
								currentWorkingDirectory={cwd}
								fileCount={canvasFileCount}
								fileIndex={indexedFiles}
								attachments={userAttachments}
								scan={filesScan}
								/*
								 * The pane's goals come off the SAME canonical frontend the composer
								 * row reads, so the chip and the pane cannot describe one session's
								 * history differently.
								 *
								 * AND THE SAME PRESENCE CHECK, READ ONCE, HERE (UX round 1, U4):
								 * `goalCapability` is the chip's own gate — `typeof goal_status ===
								 * "string"` — called on the same snapshot and handed down as one
								 * boolean, so the pane's fourth segment cannot exist on a backend whose
								 * goal controls the chip refuses to render. An older backend publishes
								 * neither field, and the defaults below are then what a view this build
								 * does not offer would have read.
								 */
								goalCapable={goalCapability(canonical?.view.frontend)}
								/*
								 * The empty state's description is gated on whether a goal EXISTS at all,
								 * not on whether one has settled (design review round 2, D2): read off the
								 * same snapshot as the capability above, so the pane cannot tell a user to
								 * set a goal the chip two panes over is already showing.
								 */
								goalPresent={goalPresent(canonical?.view.frontend)}
								goalHistory={canonical?.view.frontend?.goal_history}
								goalHistoryTruncated={
									canonical?.view.frontend?.goal_history_truncated === true
								}
								onChangeActiveDocument={handleChangeActiveDocument}
								onClose={handleCloseCanvas}
								onCloseDocument={handleCloseDocument}
							/>
						</PaneSlot>
					</>
				)}

				{/*
				 * THE ASKS DRAWER (design note §2): the SAME slot as the canvas, and the same
				 * three pieces, because the container decision is that the ask queue must be a
				 * member of the canvas family rather than a second drawer idiom. What it fixes
				 * is structural rather than cosmetic: a 40px chrome bar with its own dismiss, a
				 * scroller of its own (D1 - the panel had none, so a long queue's last card was
				 * unreachable), and a width that is the family's arithmetic, so the card can no
				 * longer be the widest thing on the screen (D5) without a width rule of its own.
				 *
				 * ONE RIGHT PANE AT A TIME: `setAskDrawerOpen` closes the canvas and
				 * `setCanvasOpen` closes this, through the store's `claimRightSlot`, so only one
				 * of these blocks can ever be mounted and neither needs a guard against the
				 * other.
				 */}
				{sessionAsksOpen && (
					<>
						{/*
						 * THE SCRIM (2026-11-03): the strip of conversation the sheet leaves uncovered,
						 * and the press that puts the sheet away. It covers this ROW only - the sidebar
						 * and the panel rail are outside it, so the rail's asks item stays a working
						 * toggle - and it is drawn only where `askPanePresentation` says a strip remains
						 * (the sheet fills the row at or below the 416px scrim threshold - the 400px
						 * floor plus the 16px minimum - where a sliver would not be a target).
						 * Pointer-only by design: Escape is the keyboard door and the
						 * drawer already claims it (`ask-drawer.tsx`), so a second focusable surface here
						 * would be a stop with no action of its own. The close is a WITHDRAWAL (no
						 * options), the same kind as Escape: it returns a displaced pane.
						 */}
						{askPresentation.scrimmed && (
							<div
								aria-hidden="true"
								data-ask-scrim=""
								className="absolute inset-0 z-30 bg-scrim"
								onPointerDown={() => handleCloseAskDrawer()}
							/>
						)}
						{/*
						 * The divider exists only while the drawer DOCKS, for the reason the canvas's
						 * own divider states: in the overlay mode there is no flow boundary to drag.
						 * Its range is the same `canvasDockWidth` the resolver caps the width at, so
						 * a drag cannot store a number the pane does not render.
						 */}
						{canvasDocked && (
							<ResizableDivider
								sidebarWidth={canvasWidth}
								onSidebarWidthChange={setRightSlotWidth}
								minWidth={CANVAS_PANE_MIN_PX}
								maxWidth={Math.max(
									CANVAS_PANE_MIN_PX,
									canvasDockWidth(paneRowWidth),
								)}
								side="left"
								onDoubleClick={restoreDefaultRightSlotWidth}
								label={t(
									"ui.common.layout.chat_layout.resize_asks_double_click_resets_the_shared_pane_width",
								)}
							/>
						)}
						{/*
						 * THE ASK SHEET, in the two presentations `askPanePresentation` decides
						 * (2026-11-03). DOCKED it is the family's flex pane at the resolved width;
						 * below the dock breakpoint it is a right-anchored sheet over the row -
						 * `absolute inset-y-0 end-0`, so it never takes (or measures) flow space and the
						 * row's width cannot feed back into the breakpoint that chose it. `max-w-full`
						 * resolves against the row at paint time, so the inline width cannot overrun a
						 * row number one reflow old (the over-constrained `inset-0` + width case
						 * `pane-slot.tsx`'s `width` note records: it kept the trailing inset and pushed
						 * the leading edge out of the window in RTL).
						 *
						 * WHY A SHEET AND NOT THE 0-WIDE DOCK IT REPLACES. MEASURED at a 500x338 CSS-px
						 * RTL viewport (200 % zoom): the rail takes 44 (`PANEL_RAIL_WIDTH_PX`), the
						 * content column is 456 and `canvasDockWidth(row)` is `max(0, min(1200, row -
						 * 480))` = 0, so the drawer's section measured clientWidth 0 with scrollWidth
						 * 144, its Read segment sat at x -1.23..43.97 under the rail and could not be
						 * pressed. The previous fix pinned it to `inset-0`, which covered the whole row
						 * with no seam, no scrim and no focus handling - the operator's report. The sheet
						 * keeps the conversation's leading edge visible (48px where the row can spare it)
						 * and gives the covered half a press target that closes it.
						 *
						 * The box cannot leave the row, and the row is inside the content column the rail
						 * is a sibling AFTER, so nothing the drawer draws can reach the rail. In a row
						 * running 44..500 the Unread | Read group (144px: 84.5 + 45.2 plus the group's own
						 * p-0.5) sits at 408..500, some 304px clear of the rail's inner edge at 44, where
						 * before it landed at -1.23..43.97. In the docked mode nothing changes: same
						 * width, no extra class.
						 */}
						<PaneSlot
							width={askPresentation.width}
							data-lo-floating={
								askPresentation.mode === "docked" ? undefined : ""
							}
							className={
								askPresentation.mode === "docked"
									? undefined
									: "absolute inset-y-0 end-0 z-40 max-w-full shadow-overlay"
							}
							tourTag="ask-drawer-slot"
							/*
							 * THE MODE THE PRESENTATION RESOLVED FOR THIS DRAWER - `docked` beside the
							 * conversation, `overlay` when the row cannot host it - written for a rig to
							 * read, mirroring the canvas dock's own `data-canvas-mode` (read by
							 * `scripts/renderer-driver.mjs`'s canvas-dock probe). Its reader is
							 * `scripts/pane-slot-ground.test.mjs`, which pins both values on this call
							 * site; the frames are the visual half.
							 */
							data-ask-mode={askPresentation.mode}
						>
							<AskDrawer
								frontend={askFrame}
								/*
								 * AN OPAQUE GROUND OVER THE CONVERSATION (2026-11-03): the glass token is
								 * a translucent window-glass ground for a pane docked over window material,
								 * and over a transcript it lets the text show through. The sheet drops the
								 * `data-glass-region="pane"` marker so `bg-elevated` is opaque.
								 */
								ground={askPresentation.mode === "docked" ? "glass" : "solid"}
								presentation={askPresentation.mode}
								/*
								 * SESSION-SCOPED, because this mount is the conversation's own: its rows
								 * arrive on this session's frame and its answers go to this session.
								 * The fleet scope is the other half and lives in the SHELL
								 * (`chat-layout.tsx`) - it spans conversations, and its entry point
								 * (the panel rail's asks item at the top level; the conversation header's
								 * trigger before #896) is drawn wherever the chat surface is, so a
								 * mount here
								 * would leave that door opening nothing wherever the user happened to
								 * be. One container, two homes, one flag: the scope is what picks,
								 * which is why this block is gated on it above.
								 */
								scope="session"
								inlineAnswer={askInlineAnswer}
								tabs={
									notificationsEnabled && sessionId
										? (() => {
												/*
												 * Tab state is per drawer open (design § 18): `null`
												 * resolves to the default every time it reopens.
												 */
												const tab =
													drawerTab ??
													defaultDrawerTab(
														"session",
														askAttentionCount(sessionAsksView),
													);
												return {
													strip: (
														<DrawerTabs
															tab={tab}
															asks={askAttentionCount(sessionAsksView)}
															unreadUpdates={sessionUnreadUpdates}
															sessionless={false}
															onTab={(next) => {
																if (next === "all") {
																	/* The fleet scope IS this tab: the
																	   shell's mount takes the slot. */
																	setDrawerTab(null);
																	setAskDrawerOpen(true, "fleet");
																	return;
																}
																setDrawerTab(next);
															}}
														/>
													),
													body:
														tab === "updates" ? (
															<DrawerUpdates sessionId={sessionId} />
														) : null,
													action: (
														<>
															{/*
															 * THE ALL-CONVERSATIONS DOOR, IN THE BAR (design spec S4): the strip's
															 * first row used to carry it and cost the list 28px of height at
															 * every width. Quiet link beside the scope it widens, and it asks for
															 * the fleet scope exactly as the old tab did.
															 */}
															<DrawerAllConversations
																onSelect={() => {
																	setDrawerTab(null);
																	setAskDrawerOpen(true, "fleet");
																}}
															/>
															<DrawerBackToTop tab={tab} />
														</>
													),
												};
											})()
										: undefined
								}
								onClose={handleCloseAskDrawerWithTab}
								onAnswer={canonical?.onAnswerAsk}
								onDecline={canonical?.onDeclineAsk}
								onRevise={canonical?.onReviseAsk}
								onConfirm={canonical?.onConfirmAsk}
								onDismiss={canonical?.onDismissAsk}
								answering={Boolean(canonical?.admitting)}
								outcomes={canonical?.askOutcomes}
								drafts={canonical?.askDrafts}
								onDraftChange={canonical?.onAskDraftChange}
								/*
								 * THE SUGGESTED COMMAND lands in THIS conversation's terminal: the
								 * drawer is the conversation's own, so the intent names `sessionId`
								 * and the console pane that opens beside it answers it. Absent
								 * without a conversation (nothing to type into).
								 */
								onCommand={sessionId ? handleAskCommand : undefined}
								commandPlacementOf={() => readAskAgentPlacement(sessionId)}
								approvalSessionIdOf={() => sessionId}
								approvalPlacement={askApprovalPlacement}
							/>
						</PaneSlot>
					</>
				)}

				{/*
				 * The run panel: the SAME slot, mutually exclusive with the canvas by
				 * construction (`setRunPanelOpen`/`setCanvasOpen` each clear the other), so
				 * only one of these two blocks can ever be mounted and neither needs a
				 * guard against the other. It reuses the canvas's own three pieces — the
				 * divider, the shrinkable wrapper with the `border-l` seam, and a root
				 * element — because the pane mechanics are the slot's rather than either
				 * occupant's. The divider takes its own label: two separators named
				 * "Resize canvas" 8px apart are indistinguishable to a screen reader.
				 *
				 * The width range is the slot's (320..1200, opening at the slot's one
				 * default, `RIGHT_SLOT_MAX_PX` over `RUN_PANEL_MIN_PX`), the same range
				 * every pane offers — one column, so one band, and the pane does NOT
				 * auto-hide at narrow widths: the operator asked for persistence, and a
				 * pane that disappears below a breakpoint is the defect this replaces in a
				 * new costume.
				 */}
				{/*
				 * THE PANE OPENS WITH OR WITHOUT A MODEL (the always-visible rail, D1):
				 * the rail's Run details door is present on every chat route, so the slot
				 * answers its press with the real panel when there is a model and with a
				 * notice saying why there is none otherwise (`runPaneNotice`). The ref
				 * stays on the slot, so the width measurement reads the same box either
				 * way. The trigger's focus-return guard needs no marker on the notice: its
				 * close control unmounts with it, and focus on `<body>` is the signature
				 * the guard already answers.
				 */}
				{isRunPanelOpen && (
					<>
						<ResizableDivider
							sidebarWidth={runDivider.value}
							onSidebarWidthChange={handleRunPanelWidthChange}
							minWidth={runDivider.minWidth}
							maxWidth={runDivider.maxWidth}
							side="left"
							onDoubleClick={handleRunPanelWidthReset}
							label={t(
								"ui.common.layout.chat_layout.resize_run_details_double_click_resets_the_shared_pane_width",
							)}
						/>
						<PaneSlot
							ref={runPanelRef}
							width={effectiveRunPanelWidth}
							tourTag="run-panel-dock"
						>
							{runDetails ? (
								<RunPanel
									details={runDetails}
									mcpServers={mcpServers}
									mcpGrantRunning={mcpGrantRunning}
									mcpRemedy={mcpRemedy}
									monitorControls={monitorControls}
									wakeControls={wakeControls}
									jobControls={jobControls}
									wakeAida={wakeAida}
									/*
									 * THE COMPONENT'S OWN `sessionId`, not the frame's (agent review m2):
									 * the pane is held through a reconnect gap (`runDetails` reads the
									 * hold), but `view.frontend` is null for the gap, and `RunPanel`
									 * resets its open child reader whenever this prop changes - so the
									 * frame's id sent the reader back to the roster on every gap while
									 * the pane around it looked stable.
									 */
									sessionId={sessionId ?? null}
									pulses={pulses ?? EMPTY_PULSES}
									childrenOpenable={childrenOpenable}
									/*
									 * The reader's composer (§ 5): the page's capability answer, the
									 * SAME busy default the parent composer resolves its chords by, and
									 * the split preset the header toggles.
									 */
									messagingEnabled={childrenMessageable}
									busyDefault={canonical?.busyDefaultMode ?? "steer"}
									split={readerSplit}
									/*
									 * The session's own transport truth, and the SAME predicate the
									 * transcript above hands its own slot (`status !== "live"`). The
									 * child reader's page is a read-only GET with no stream of its
									 * own, so its older-history row can only know this by being told,
									 * and one transport must not be read two ways in one window
									 * (design round 1, D2). A window with no canonical session has
									 * no stream to be down — no child reader can be open in it —
									 * and reads as live.
									 */
									olderTransportDown={
										(canonical?.view.status ?? "live") !== "live"
									}
									/*
									 * The pane's own width, in pixels: the box it is actually drawn in
									 * (`renderedRunPanelWidth`, measured on the wrapper above), not the
									 * preference the wrapper asks for. The two differ whenever the row
									 * cannot host the preference — a narrow window, or a wide rail — and
									 * only the measured one is a width this pane has. The pane owns its
									 * width; the sections whose tallies are budgeted against it (`§ 8`)
									 * receive it rather than measuring themselves, so a section can
									 * never disagree with the pane it is drawn in at the window floor.
									 */
									paneWidth={renderedRunPanelWidth}
									readerChildId={readerChildId}
									onReaderChildChange={setReaderChildId}
									onClose={handleCloseRunPanel}
								/>
							) : (
								<SlotPaneNotice
									label={t("ui.chat.run_details.pane_label")}
									closeLabel={t("ui.chat.run_details.close_label")}
									onClose={handleCloseRunPanel}
									labelInk="dim"
									labelInset
									{...runPaneNotice({
										sessionId,
										status: canonical.view.status,
										missing: canonical.view.missing,
										failure: canonical.view.failure,
									})}
								/>
							)}
						</PaneSlot>
					</>
				)}

				{/*
				 * The conversation's browser: the THIRD occupant of this slot, mutually
				 * exclusive with the other two by construction (`claimRightSlot` clears the
				 * losing sides), so only one of the three blocks can ever be mounted and
				 * none needs a guard against another. It reuses the canvas's three pieces —
				 * the divider, the pinned-width wrapper with the `border-l` seam, and a root
				 * element — because the pane mechanics are the slot's rather than either
				 * occupant's.
				 *
				 * THE DIVIDER'S FLOOR IS 480 AND NOTHING ELSE ENFORCES IT: `maxWidth` is the
				 * slot's one ceiling (`RIGHT_SLOT_MAX_PX`), so the browser offers the same
				 * range as every sibling, and the floor is the DRAG limit rather than a `minWidth` on this wrapper —
				 * the canvas's own note records what a pinned floor costs (it made a column
				 * unreachable at the app's default window, because a floor larger than the
				 * space available is clipped by the row and no scroll container in between can
				 * reach it). A page narrower than 480px is a mobile column with its layout
				 * broken, which is why the drag stops there rather than why the flex row must.
				 *
				 * NO AUTO-HIDE AT NARROW WIDTHS, for the reason the run panel states: the
				 * operator asked for persistence, and a pane that disappears below a
				 * breakpoint is the defect this replaces in a new costume.
				 */}
				{isBrowserPaneOpen && (
					<>
						<ResizableDivider
							sidebarWidth={browserDivider.value}
							onSidebarWidthChange={handleBrowserPanelWidthChange}
							minWidth={browserDivider.minWidth}
							maxWidth={browserDivider.maxWidth}
							side="left"
							onDoubleClick={handleBrowserPanelWidthReset}
							label={t(
								"ui.common.layout.chat_layout.resize_browser_double_click_resets_the_shared_pane_width",
							)}
						/>
						<PaneSlot
							width={effectiveBrowserPanelWidth}
							tourTag="browser-pane-slot"
						>
							{/*
							 * The session id as a SCOPE rather than as a page: the pane renders the
							 * same surface the route does, scoped to this conversation (spec 7.1).
							 * `null` on a draft, where there is no set to scope to — the pane then
							 * shows All tabs with the conversation side disabled
							 * (`browser-pane.tsx` states why that is the honest reading).
							 */}
							<BrowserPane
								sessionId={sessionId ?? null}
								onClose={handleCloseBrowserPane}
							/>
						</PaneSlot>
					</>
				)}
				{/*
				 * The console: the FOURTH occupant of this slot (§6.1), mutually exclusive
				 * with the other three by construction (`claimRightSlot`), and built from
				 * the same three pieces the browser pane reuses — the divider, the wrapper
				 * with the `border-l` seam, and a root element — because those mechanics
				 * belong to the slot rather than to any occupant.
				 *
				 * THE DIVIDER'S FLOOR IS 480, the browser pane's own (§6.1 asks for it by
				 * that number): a terminal pane narrower than its grid rows start wrapping
				 * into a soup, and the surface's 40-column floor is MAIN's, not this drag's
				 * (§8.5) — the pane crops horizontally rather than shrinking the grid below
				 * what a program can use.
				 */}
				{isConsolePaneOpen && (
					<>
						<ResizableDivider
							sidebarWidth={consoleDivider.value}
							onSidebarWidthChange={handleConsolePanelWidthChange}
							minWidth={consoleDivider.minWidth}
							maxWidth={consoleDivider.maxWidth}
							side="left"
							onDoubleClick={handleConsolePanelWidthReset}
							label={t(
								"ui.common.layout.chat_layout.resize_console_double_click_resets_the_shared_pane_width",
							)}
						/>
						<PaneSlot
							width={effectiveConsolePanelWidth}
							tourTag="console-pane-slot"
						>
							<ConsolePane
								/*
								 * THE PANE'S API IS `null` FOR A DRAFT, which is what arms its
								 * Escape rule and its draft copy; the owner itself is the pending
								 * constant, so a draft view is passed as “no session”. See
								 * `consoleOwner`: it is the pending owner even after the draft's
								 * create answered, which is the state this split exists for.
								 */
								sessionId={
									isDraftConsoleOwner(consoleOwner) ? null : consoleOwner
								}
								draft={consoleDraftProp}
								onClose={handleCloseConsolePane}
								allowCommandSubmit={allowCommandSubmit}
							/>
						</PaneSlot>
					</>
				)}
				{/*
				 * THE CODE REVIEW PANE. `CodeReviewPane` - and the ledger's query with it -
				 * mounts only where it has a SUBJECT (a conversation) and the backend
				 * serves its feature (`codeSlot.notice` is null): on a draft there is no ledger,
				 * and against an older backend the routes it reads do not exist. Anywhere
				 * else the slot still opens, because the rail's door is always present
				 * (D3), and it shows a notice naming which of those is missing
				 * (`codeReviewPaneNotice`).
				 */}
				{isCodeReviewPaneOpen && (
					<>
						<ResizableDivider
							sidebarWidth={codeDivider.value}
							onSidebarWidthChange={handleCodePanelWidthChange}
							minWidth={codeDivider.minWidth}
							maxWidth={codeDivider.maxWidth}
							side="left"
							onDoubleClick={handleCodePanelWidthReset}
							label={t(
								"ui.common.layout.chat_layout.resize_code_review_double_click_resets_the_shared_pane_width",
							)}
						/>
						<PaneSlot
							width={effectiveCodePanelWidth}
							tourTag="code-review-pane-slot"
						>
							{codeSlot.notice !== null ? (
								<SlotPaneNotice
									label={t("ui.code_review.code_review_pane.code_review")}
									closeLabel={t(
										"ui.code_review.code_review_pane.close_code_review",
									)}
									onClose={handleCloseCodeReviewPane}
									labelInk="muted"
									{...codeSlot.notice}
								/>
							) : (
								<CodeReviewPane
									sessionId={codeSlot.sessionId}
									/*
									 * THE POLL GATE'S "live", the Stop control's own reading (`turnAlive`, the
									 * frontend's `streaming` flag through the held frame): a turn is RUNNING.
									 * The transport-attached reading this replaced was true for every open
									 * window, so an idle conversation with the pane open polled forever (QA
									 * round 1, Q-2 / review F5).
									 */
									sessionLive={canonical?.turnAlive === true}
									onClose={handleCloseCodeReviewPane}
								/>
							)}
						</PaneSlot>
					</>
				)}
				{/* Keep the live session's device picker & move dialog mounted for the `...` menu until Slice 3 moves it into OverviewCard. */}
				{deviceSlot}
			</div>
		);
		return (
			<CodeRequestsProvider rows={codeRows}>
				<ChatWorkspace header={workspaceHeader}>
					{workspaceNotice}
					{paneRow}
				</ChatWorkspace>
			</CodeRequestsProvider>
		);
	},
);
